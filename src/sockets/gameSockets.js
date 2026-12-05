const { Chess } = require("chess.js");
const crypto = require("crypto");

// ================= DATA (stored in memory) =================
const games = new Map();          // gameId -> { chess, white, black }
const userGame = new Map();       // userId -> gameId
const onlineUsers = new Map();    // userId -> socketId
const challenges = new Map();     // challengeId -> { from, to }
const allPlayingPlayers = new Set(); // userIds who are playing

let waitingSocket = null; // socket waiting for a random opponent

// ================= HELPER FUNCTIONS =================

// make the game data that we send to the frontend
function buildState(chess) {
  const isCheckmate = chess.isCheckmate();
  return {
    fen: chess.fen(),
    turn: chess.turn(), // "w" or "b"
    isGameOver: chess.isGameOver(),
    isDraw: chess.isDraw(),
    winner: isCheckmate ? (chess.turn() === "w" ? "black" : "white") : null,
    moves: chess.history({ verbose: true }),
  };
}

function broadcastOnlineUsers(io) {
  io.emit("onlineUsersUpdate", [...onlineUsers.keys()]);
}

function broadcastPlaying(io) {
  io.emit("playingPlayerList", [...allPlayingPlayers]);
}

// create a new game and save it. white and black are { userId, username }
function createGame(white, black) {
  const gameId = crypto.randomUUID();

  games.set(gameId, { chess: new Chess(), white, black });
  userGame.set(white.userId, gameId);
  userGame.set(black.userId, gameId);
  allPlayingPlayers.add(white.userId);
  allPlayingPlayers.add(black.userId);

  return gameId;
}

// delete the game and free both players
function removeGame(gameId) {
  const game = games.get(gameId);
  if (!game) return;

  userGame.delete(game.white.userId);
  userGame.delete(game.black.userId);
  allPlayingPlayers.delete(game.white.userId);
  allPlayingPlayers.delete(game.black.userId);
  games.delete(gameId);
}

// put the socket in the game room and send the game info to it
function sendGameToSocket(socket, gameId) {
  const game = games.get(gameId);
  const isWhite = game.white.userId === socket.data.userId;
  const opponent = isWhite ? game.black : game.white;

  socket.join(gameId);
  socket.emit("matched", {
    gameId,
    color: isWhite ? "white" : "black",
    opponentUsername: opponent.username,
    opponentUserId: opponent.userId,
  });
  socket.emit("gameState", buildState(game.chess));
}

// ================= SOCKET EVENTS =================
module.exports = (io) => {
  io.on("connection", (socket) => {
    const { userId, username } = socket.data;
    console.log("Socket connected:", socket.id, username);

    onlineUsers.set(userId, socket.id);
    broadcastOnlineUsers(io);
    socket.join(`user:${userId}`); // personal room, used to send events to this user

    // if user is already in a game (refresh / reconnect), send the board again
    const activeGameId = userGame.get(userId);
    if (activeGameId) {
      socket.join(activeGameId);
      socket.emit("gameState", buildState(games.get(activeGameId).chess));
    }

    // ---------- PLAYING LIST ----------
    socket.on("getPlayingPlayers", () => {
      socket.emit("playingPlayerList", [...allPlayingPlayers]);
    });

    // ---------- SEND CHALLENGE ----------
    socket.on("sendChallenge", ({ friendUserId }, callback) => {
      const reply = typeof callback === "function" ? callback : () => {};

      // do not allow two challenges to the same friend
      const alreadyExists = [...challenges.values()].some(
        (c) => c.to === friendUserId
      );
      if (alreadyExists) {
        return reply({ message: "Challenge already exists" });
      }

      const challengeId = crypto.randomUUID();
      challenges.set(challengeId, { from: userId, to: friendUserId });

      io.to(`user:${friendUserId}`).emit("gotChallenge", {
        challengeId,
        from: userId,
        username,
        message: `You got a challenge from ${username}`,
      });

      reply({ message: "Challenge sent" });
    });

    // ---------- ACCEPT CHALLENGE ----------
    socket.on("acceptChallenge", ({ challengeId }, callback) => {
      const reply = typeof callback === "function" ? callback : () => {};

      const challenge = challenges.get(challengeId);
      if (!challenge) {
        return reply({ success: false, message: "Challenge expired" });
      }

      // only the friend who got the challenge can accept it
      if (challenge.to !== userId) {
        return reply({ success: false, message: "This challenge is not for you" });
      }

      // challenge is used now, so remove it
      challenges.delete(challengeId);

      // challenger must be online
      const challengerSocket = io.sockets.sockets.get(
        onlineUsers.get(challenge.from)
      );
      if (!challengerSocket) {
        return reply({ success: false, message: "Challenger is offline" });
      }

      // nobody should already be in a game
      if (userGame.has(challenge.from) || userGame.has(userId)) {
        return reply({ success: false, message: "Someone is already in a game" });
      }

      // challenger = white, accepter = black
      const white = { userId: challenge.from, username: challengerSocket.data.username };
      const black = { userId, username };
      createGame(white, black);
      broadcastPlaying(io);

      // tell both players to open the game page
      io.to(`user:${white.userId}`).emit("challengeStarted");
      io.to(`user:${black.userId}`).emit("challengeStarted");

      reply({ success: true });
    });

    // ---------- REJECT CHALLENGE ----------
    socket.on("rejectChallenge", ({ challengeId }) => {
      challenges.delete(challengeId);
    });

    // ---------- FIND RANDOM MATCH ----------
    socket.on("findMatch", () => {
      console.log("finding match", username);

      allPlayingPlayers.add(userId);
      broadcastPlaying(io);

      // 1. already in a game (refresh or challenge): just send the game again
      const existingGameId = userGame.get(userId);
      if (existingGameId) {
        sendGameToSocket(socket, existingGameId);
        return;
      }

      // 2. forget the waiting player if he is gone
      if (waitingSocket && !waitingSocket.connected) waitingSocket = null;

      // 3. nobody is waiting, or the same player clicked twice: wait
      if (!waitingSocket || waitingSocket.data.userId === userId) {
        waitingSocket = socket;
        socket.emit("waitingForOpponent");
        return;
      }

      // 4. someone is waiting: start the game (first player = white)
      const whiteSocket = waitingSocket;
      waitingSocket = null;

      const white = { userId: whiteSocket.data.userId, username: whiteSocket.data.username };
      const black = { userId, username };
      const gameId = createGame(white, black);

      sendGameToSocket(whiteSocket, gameId);
      sendGameToSocket(socket, gameId);
    });

    // ---------- MOVE ----------
    socket.on("gameMove", ({ from, to }, callback) => {
      const reply = typeof callback === "function" ? callback : () => {};

      const gameId = userGame.get(userId);
      const game = games.get(gameId);
      if (!game) {
        return reply({ valid: false, reason: "No active game" });
      }

      // check turn
      const { chess } = game;
      const myColor = game.white.userId === userId ? "w" : "b";
      if (chess.turn() !== myColor) {
        return reply({ valid: false, reason: "Not your turn" });
      }

      // try the move
      let move;
      try {
        move = chess.move({ from, to, promotion: "q" });
      } catch (e) {
        return reply({ valid: false, reason: "Illegal move" });
      }

      const state = buildState(chess);

      reply({
        valid: true,
        fen: state.fen,
        turn: state.turn,
        isCheckmate: chess.isCheckmate(),
        check: chess.inCheck(),
        captured: !!move.captured,
      });

      io.to(gameId).emit("gameState", state);

      // game finished: clean up
      if (state.isGameOver) {
        removeGame(gameId);
        broadcastPlaying(io);
      }
    });

    // ---------- DISCONNECT ----------
    socket.on("disconnect", (reason) => {
      console.log("Socket disconnected:", socket.id, username, reason);

      // is this the latest socket of the user?
      const isLatestSocket = onlineUsers.get(userId) === socket.id;
      if (isLatestSocket) {
        onlineUsers.delete(userId);
        broadcastOnlineUsers(io);
      }

      if (waitingSocket && waitingSocket.id === socket.id) waitingSocket = null;

      // old socket, user is already connected with a new one (refresh).
      // so do not touch his game
      if (!isLatestSocket && onlineUsers.has(userId)) return;

      // user really left: end his game
      const gameId = userGame.get(userId);
      if (gameId) {
        io.to(gameId).emit("opponentLeft");
        removeGame(gameId);
      }
      allPlayingPlayers.delete(userId);
      broadcastPlaying(io);
    });
  });
};

module.exports.onlineUsers = onlineUsers;