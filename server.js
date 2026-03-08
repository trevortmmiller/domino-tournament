/* server.js - Dominoes (Straight chain, NO L turn / NO row wrap)
   Fixes "stuck" permanently by adding:
   ✅ Resume tokens (rejoin mid-game after refresh/disconnect)
   ✅ Turn never stuck on offline player (skip offline + safety sweep)
   ✅ Blocked round rule (boneyard empty + everyone passes => round ends)
   ✅ Scoring: winner gets +1 point (win). First to 6 wins match.
*/
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const WIN_TARGET = 6;

const DISCONNECT_TTL_MS = 10 * 60 * 1000; // keep seat for 10 mins
const SWEEP_INTERVAL_MS = 1000; // 1s sweep prevents deadlocks

const app = express();
app.use(express.static(path.join(__dirname, "public")));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  transports: ["websocket", "polling"],
});

server.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));

/* -------------------- Helpers -------------------- */
function makeCode(len = 5) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
function makeToken(len = 22) {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
function makeSetDoubleSix() {
  const tiles = [];
  for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++)
    tiles.push({ a, b, id: `${a}-${b}-${Math.random().toString(16).slice(2)}` });
  return tiles;
}
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
function hasDoubleSix(hand) {
  return hand.some((t) => t.a === 6 && t.b === 6);
}
function handPips(hand = []) {
  let s = 0;
  for (const t of hand) s += (t.a + t.b);
  return s;
}
function dealOnce(players, handSize) {
  const deck = shuffle(makeSetDoubleSix());
  const hands = {};
  for (const pid of players) hands[pid] = deck.splice(0, handSize);
  return { hands, deck };
}

function ensureDoubleSixDeal(players, handSize) {
  let tries = 0;
  while (tries++ < 1000) {
    const deck = shuffle(makeSetDoubleSix());
    const hands = {};
    for (const pid of players) hands[pid] = deck.splice(0, handSize);
    const holder = players.find((pid) => hasDoubleSix(hands[pid]));
    if (holder) return { hands, deck, holder };
  }
  const deck = shuffle(makeSetDoubleSix());
  const hands = {};
  for (const pid of players) hands[pid] = deck.splice(0, handSize);
  return { hands, deck, holder: players[0] };
}
function socketAlive(id) {
  return io.sockets.sockets.has(id);
}

/* -------------------- Room State -------------------- */
function makeRoomState({ hostId, mode, playersWanted }) {
  return {
    code: makeCode(),
    createdAt: Date.now(),
    hostId,
    mode: mode === "teams" ? "teams" : "classic",
    playersWanted: Math.max(2, Math.min(4, Number(playersWanted) || 2)),

    // players: {id,name,seat,team,sessionToken,disconnectedAt}
    players: [],
    started: false,

    paused: false,
hands: {}, // socketId -> tile[]
    boneyard: [],
    chain: [],
    ends: { left: null, right: null },
    turn: null,
    leaderId: null, // who leads the next hand
    mustStartWithDoubleSix: true,

    passStreak: 0, // ✅ for blocked rounds

    round: 1,
    scores: { A: 0, B: 0, byPlayer: {} }, // ✅ wins (points)
    winTarget: WIN_TARGET,
    matchOver: false,
    matchWinner: null,

    lastAction: "",
  };
}

const rooms = new Map();

/* -------------------- Core utilities -------------------- */
function assignSeats(room) {
  const used = new Set(room.players.map((p) => p.seat).filter((x) => x != null));
  const order = [0, 1, 2, 3];

  for (const p of room.players) {
    if (p.seat == null) {
      const seat = order.find((s) => !used.has(s));
      p.seat = seat == null ? 0 : seat;
      used.add(p.seat);
    }
  }

  const seen = new Set();
  for (const p of room.players) {
    if (seen.has(p.seat)) {
      const seat = order.find((s) => !seen.has(s));
      p.seat = seat == null ? 0 : seat;
    }
    seen.add(p.seat);
  }
}

function defaultTeams(room) {
  if (room.mode !== "teams") return;
  const bySeat = [...room.players].sort((a, b) => a.seat - b.seat);
  bySeat.forEach((p, idx) => (p.team = idx % 2 === 0 ? "A" : "B"));
}

function pruneDisconnected(room) {
  const now = Date.now();
  const before = room.players.length;

  const keepDisconnected = !!room.started; // only hold seats mid-game

  room.players = room.players.filter((p) => {
    if (!p.disconnectedAt) return true;
    if (socketAlive(p.id)) {
      p.disconnectedAt = null;
      return true;
    }
    if (!keepDisconnected) return false; // lobby: free seat immediately
    return now - p.disconnectedAt < DISCONNECT_TTL_MS;
  });

  const aliveIds = new Set(room.players.map((p) => p.id));

  for (const id of Object.keys(room.hands)) if (!aliveIds.has(id)) delete room.hands[id];
  for (const id of Object.keys(room.scores.byPlayer || {})) if (!aliveIds.has(id)) delete room.scores.byPlayer[id];

  if (room.hostId && !aliveIds.has(room.hostId)) room.hostId = room.players[0]?.id || null;

  if (before !== room.players.length) {
    assignSeats(room);
    if (!room.started) defaultTeams(room);
  }
  return before !== room.players.length;
}


function onlinePlayerIds(room) {
  return room.players.map((p) => p.id).filter((id) => socketAlive(id));
}

function fixTurnIfNeeded(room) {
  let changed = false;
  if (pruneDisconnected(room)) changed = true;

  // ✅ If a game is in progress and we drop below 2 online players, PAUSE (do NOT end the game).
  // Keeping room.started=true prevents "resume" players from losing state, and avoids stuck turn=null.
  if (room.started) {
    const online = onlinePlayerIds(room).length;
    if (online < 2) {
      if (!room.paused) {
        room.paused = true;
        room.lastAction = "Waiting for players to resume…";
      }
      // keep a valid turn pointing at someone still online (if any)
      const idsNow = room.players.map((p) => p.id);
      if (!room.turn || !idsNow.includes(room.turn) || !socketAlive(room.turn)) {
        room.turn = idsNow.find((id) => socketAlive(id)) || idsNow[0] || null;
      }
      return true;
    } else if (room.paused) {
      room.paused = false;
      room.lastAction = "All players reconnected. Resuming…";
      changed = true;
    }
  }

  if (!room.started) return changed;

  const ids = room.players.map((p) => p.id);
  if (!ids.length) {
    if (room.turn !== null) { room.turn = null; changed = true; }
    return changed;
  }

  if (!room.turn || !ids.includes(room.turn) || !socketAlive(room.turn)) {
    const next = ids.find((id) => socketAlive(id)) || ids[0];
    if (room.turn !== next) { room.turn = next; changed = true; }
  }
  return changed;
}

function nextTurn(room) {
  pruneDisconnected(room);
  const ids = room.players.map((p) => p.id);
  if (!ids.length) { room.turn = null; return; }

  let idx = ids.indexOf(room.turn);
  if (idx < 0) idx = 0;

  for (let step = 1; step <= ids.length; step++) {
    const cand = ids[(idx + step) % ids.length];
    if (socketAlive(cand)) { room.turn = cand; return; }
  }
  room.turn = ids[0];
}

function validateTeamsReady(room) {
  if (room.mode !== "teams") return true;
  const teams = room.players.map((p) => p.team);
  if (teams.some((t) => t !== "A" && t !== "B")) return false;
  return teams.includes("A") && teams.includes("B");
}


function resetMatch(room) {
  // Reset match-wide state but keep players/teams.
  room.round = 1;
  room.matchOver = false;
  room.matchWinner = null;
  room.leaderId = null;
  room.mustStartWithDoubleSix = true;
  room.paused = false;
  room.started = false; // lobby state until host presses Start

  room.chain = [];
  room.ends = { left: null, right: null };
  room.turn = null;
  room.passStreak = 0;

  room.scores = { A: 0, B: 0, byPlayer: {} };
  for (const p of room.players) room.scores.byPlayer[p.id] = 0;

  room.hands = {};
  room.boneyard = [];

  clearRevealHands(room);
}

function startRound(room) {
  pruneDisconnected(room);
  const onlineIds = onlinePlayerIds(room);
  if (onlineIds.length < 2) {
    room.started = false;
    room.lastAction = "Need at least 2 online players to start.";
    return;
  }

  for (const p of room.players) {
    if (room.scores.byPlayer[p.id] == null) room.scores.byPlayer[p.id] = 0;
  }

  // Clear any previous end-of-hand reveal
  clearRevealHands(room);

  room.chain = [];
  room.ends = { left: null, right: null };
  room.passStreak = 0;

  const handSize = 7;

  // ✅ FIRST HAND of the MATCH
  // - Teams: keep classic rule (force [6|6])
  // - 1v1 / free-for-all: highest tile starts (highest double, else highest sum)
  const isFirstHandOfMatch = room.round === 1;

  let hands, deck, doubleSixHolder;

  if (isFirstHandOfMatch) {
    if (room.mode === "teams") {
      const dealt = ensureDoubleSixDeal(onlineIds, handSize);
      hands = dealt.hands;
      deck = dealt.deck;
      doubleSixHolder = dealt.holder;
      room.mustStartWithDoubleSix = true;
      room.leaderId = doubleSixHolder; // leader starts (and must play [6|6])
      room.turn = doubleSixHolder;

      const starterName = room.players.find((p) => p.id === room.turn)?.name || "Player";
      room.lastAction = `Round ${room.round}: ${starterName} starts with [6|6]`;
    } else {
      // 1v1: highest tile starts (not forced [6|6])
      const dealt = dealOnce(onlineIds, handSize);
      hands = dealt.hands;
      deck = dealt.deck;
      room.mustStartWithDoubleSix = false;

      function tileRank(t) {
        const a = Number(t.a), b = Number(t.b);
        const hi = Math.max(a, b);
        const sum = a + b;
        const isD = a === b ? 1 : 0;
        // Highest double first; then higher double pip; then sum; then hi
        return isD * 1000 + hi * 50 + sum * 5 + hi;
      }

      let best = { id: onlineIds[0], rank: -1, tile: null };
      for (const pid of onlineIds) {
        const h = hands[pid] || [];
        for (const t of h) {
          const r = tileRank(t);
          if (r > best.rank) best = { id: pid, rank: r, tile: t };
        }
      }

      room.leaderId = best.id;
      room.turn = best.id;
      const starterName = room.players.find((p) => p.id === room.turn)?.name || "Player";
      const t = best.tile ? `[${best.tile.a}|${best.tile.b}]` : "(highest tile)";
      room.lastAction = `Round ${room.round}: ${starterName} starts (${t})`;
    }
  } else {
    // ✅ Subsequent hands:
    // - Teams: previous hand winner leads
    // - 1v1: previous hand winner leads (user rule)
    const dealt = dealOnce(onlineIds, handSize);
    hands = dealt.hands;
    deck = dealt.deck;
    room.mustStartWithDoubleSix = false;

    // winner leads (all non-first hands)
    const preferred = room.leaderId && onlineIds.includes(room.leaderId) ? room.leaderId : onlineIds[0];
    room.leaderId = preferred;
    room.turn = preferred;
    const starterName = room.players.find((p) => p.id === room.turn)?.name || "Player";
    room.lastAction = `Round ${room.round}: ${starterName} starts`;
  }

  room.hands = hands;
  room.boneyard = deck;
  room.paused = false;
  room.started = true;
}


function awardWin(room, winnerSocketId, reason = "") {
  if (room.mode === "teams") {
    const winnerTeam = room.players.find((p) => p.id === winnerSocketId)?.team || "A";
    room.scores[winnerTeam] = (room.scores[winnerTeam] || 0) + 1;
    room.lastAction = `Round won by Team ${winnerTeam} (+1)${reason ? " • " + reason : ""}`;

    if (room.scores[winnerTeam] >= WIN_TARGET) {
      room.matchOver = true;
      room.matchWinner = { type: "team", team: winnerTeam, name: `Team ${winnerTeam}` };
      room.lastAction = `🏆 Team ${winnerTeam} wins the match (${WIN_TARGET})`;
	      // Freeze the match until Rematch / Return to Lobby.
	      room.started = false;
    }

    // Reveal remaining tiles to everyone at the end of the hand
    emitRevealHands(room);
  } else {
    room.scores.byPlayer[winnerSocketId] = (room.scores.byPlayer[winnerSocketId] || 0) + 1;
    const winnerName = room.players.find((p) => p.id === winnerSocketId)?.name || "Player";
    room.lastAction = `Round won by ${winnerName} (+1)${reason ? " • " + reason : ""}`;

    if (room.scores.byPlayer[winnerSocketId] >= WIN_TARGET) {
      room.matchOver = true;
      room.matchWinner = { type: "player", playerId: winnerSocketId, name: winnerName };
      room.lastAction = `🏆 ${winnerName} wins the match (${WIN_TARGET})`;
	      // ✅ Make the match winner the host so they can always trigger Rematch.
	      // This prevents "rematch stuck" when the original host loses.
	      room.hostId = winnerSocketId;
	      // Freeze the match until Rematch / Return to Lobby.
	      room.started = false;
    }

    // Reveal remaining tiles to everyone at the end of the hand
    emitRevealHands(room);
  }
}

function finishBlockedRound(room) {
  // ✅ Blocked hand: boneyard empty + everyone passes consecutively
  // Winner is LOWEST pip sum. Tie => NO point, and SAME leader starts next hand.

  if (room.mode === "teams") {
    let sumA = 0, sumB = 0;
    for (const p of room.players) {
      const s = handPips(room.hands[p.id] || []);
      if (p.team === "A") sumA += s;
      else if (p.team === "B") sumB += s;
    }

    if (sumA === sumB) {
      room.lastAction = `Blocked hand: tie (A:${sumA} B:${sumB}) • no point`;
      // leader stays the same
    } else {
      const winnerTeam = sumA < sumB ? "A" : "B";
      const winner =
        room.players.find((p) => p.team === winnerTeam && socketAlive(p.id)) ||
        room.players.find((p) => p.team === winnerTeam) ||
        room.players[0];

      awardWin(room, winner.id, `Blocked • Team pips A:${sumA} B:${sumB}`);
      room.leaderId = winner.id; // winning team leader (representative) starts next hand
    }
  } else {
    let bestSum = Infinity;
    let bestIds = [];
    for (const p of room.players) {
      const s = handPips(room.hands[p.id] || []);
      if (s < bestSum) {
        bestSum = s;
        bestIds = [p.id];
      } else if (s === bestSum) {
        bestIds.push(p.id);
      }
    }

    if (bestIds.length !== 1) {
      room.lastAction = `Blocked hand: tie at ${bestSum} • no point`;
      // leader stays the same
    } else {
      const winnerId = bestIds[0];
      awardWin(room, winnerId, `Blocked • Lowest pips ${bestSum}`);
      room.leaderId = winnerId; // winner leads next hand
    }
  }

  room.round += 1;
  room.started = false; // host can start next hand
  // Reveal all remaining tiles at end of the hand/match
  emitRevealHands(room);
}


function emitRevealHands(room) {
  try {
    // Send EVERY player's remaining tiles (end-of-hand reveal)
    // Authoritative hands live on room.hands (keyed by socket id).
    const payload = (room.players || []).map(p => ({
      id: p.id,
      name: p.name,
      hand: ((room.hands && room.hands[p.id]) ? room.hands[p.id] : []).map(t => ({ a: t.a, b: t.b })),
    }));
    io.to(room.code).emit("reveal:hands", { hands: payload });
  } catch (e) {
    console.error("[reveal:hands] error", e);
  }
}
function clearRevealHands(room) {
  try { io.to(room.code).emit("reveal:clear"); } catch(e) {}
}function publicRoomState(room, viewerId) {
  return {
    code: room.code,
    hostId: room.hostId,
    mode: room.mode,
    playersWanted: room.playersWanted,
    started: room.started,
    paused: !!room.paused,
    round: room.round,

    scores: room.scores,
    winTarget: WIN_TARGET,
    matchOver: room.matchOver,
    matchWinner: room.matchWinner,

    lastAction: room.lastAction,
    ends: room.ends,
    chainLen: room.chain.length,
    turn: room.turn,
    leaderId: room.leaderId,
    mustStartWithDoubleSix: room.mustStartWithDoubleSix,

    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      seat: p.seat,
      team: p.team,
      tilesCount: (room.hands[p.id] || []).length,
      isMe: p.id === viewerId,
      isHost: p.id === room.hostId,
      isOnline: socketAlive(p.id),
      // wins/points for display beside name
      wins:
        room.mode === "teams"
          ? (p.team === "A" ? room.scores.A : p.team === "B" ? room.scores.B : 0)
          : (room.scores.byPlayer[p.id] || 0),
    })),

    myHand: room.hands[viewerId] || [],
    boneyardCount: room.boneyard.length,
    chain: room.chain,
  };
}

function broadcastRoom(room) {
  fixTurnIfNeeded(room);
  for (const p of room.players) {
    io.to(p.id).emit("room:update", publicRoomState(room, p.id));
  }
}

/* ---- RESUME: swap player socket id in-place using sessionToken ---- */
function resumePlayer(room, newSocket, sessionToken) {
  const p = room.players.find((x) => x.sessionToken === sessionToken);
  if (!p) return { ok: false, message: "Session not found in that room." };

  const oldId = p.id;
  const newId = newSocket.id;

  newSocket.join(room.code);
  newSocket.data.roomCode = room.code;
  newSocket.data.sessionToken = sessionToken;

  p.disconnectedAt = null;

  if (oldId === newId) return { ok: true, oldId, newId };

  if (room.hands[oldId]) {
    room.hands[newId] = room.hands[oldId];
    delete room.hands[oldId];
  } else {
    room.hands[newId] = room.hands[newId] || [];
  }

  if (room.scores.byPlayer && room.scores.byPlayer[oldId] != null) {
    room.scores.byPlayer[newId] = room.scores.byPlayer[oldId];
    delete room.scores.byPlayer[oldId];
  } else if (room.scores.byPlayer) {
    room.scores.byPlayer[newId] = room.scores.byPlayer[newId] || 0;
  }

  if (room.hostId === oldId) room.hostId = newId;
  if (room.turn === oldId) room.turn = newId;

  p.id = newId;
  return { ok: true, oldId, newId };
}

/* -------------------- SAFETY SWEEP -------------------- */
setInterval(() => {
  for (const room of rooms.values()) {
    const hadPlayers = room.players.length;
    const prevTurn = room.turn;

    const changed = fixTurnIfNeeded(room);

    if (room.players.length === 0) {
      rooms.delete(room.code);
      continue;
    }

    // If game is running and boneyard empty and everyone has passed once (passStreak check happens on pass)
    // sweep just ensures turn is online.
    if (changed || room.turn !== prevTurn || room.players.length !== hadPlayers) {
      broadcastRoom(room);
    }
  }
}, SWEEP_INTERVAL_MS);

/* -------------------- Socket -------------------- */
io.on("connection", (socket) => {
  socket.emit("hello", { ok: true });

  socket.on("room:create", ({ name, mode, playersWanted } = {}) => {
    const room = makeRoomState({ hostId: socket.id, mode, playersWanted });
    rooms.set(room.code, room);

    const sessionToken = makeToken();
    socket.data.sessionToken = sessionToken;

    room.players.push({
      id: socket.id,
      name: String(name || "Host").slice(0, 24),
      seat: 0,
      team: room.mode === "teams" ? "A" : null,
      sessionToken,
      disconnectedAt: null,
    });

    socket.join(room.code);
    socket.data.roomCode = room.code;

    assignSeats(room);
    if (room.mode === "teams") defaultTeams(room);

    resetMatch(room);

    socket.emit("room:session", { roomCode: room.code, sessionToken });
    broadcastRoom(room);
  });

  socket.on("room:join", ({ roomCode, name } = {}) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return socket.emit("room:error", { message: "Room not found.", code: "ROOM_NOT_FOUND" });

    pruneDisconnected(room);

    if (room.players.length >= room.playersWanted) return socket.emit("room:error", { message: "Room is full.", code: "ROOM_FULL" });
    if (room.started) return socket.emit("room:error", { message: "Game already started. Use resume.", code: "ROOM_STARTED" });

    const sessionToken = makeToken();
    socket.data.sessionToken = sessionToken;

    room.players.push({
      id: socket.id,
      name: String(name || "Player").slice(0, 24),
      seat: null,
      team: room.mode === "teams" ? null : null,
      sessionToken,
      disconnectedAt: null,
    });

    socket.join(code);
    socket.data.roomCode = code;

    assignSeats(room);
    if (room.mode === "teams") defaultTeams(room);

    room.scores.byPlayer[socket.id] = room.scores.byPlayer[socket.id] || 0;

    socket.emit("room:session", { roomCode: code, sessionToken });
    broadcastRoom(room);
  });

  socket.on("room:resume", ({ roomCode, sessionToken } = {}) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const token = String(sessionToken || "").trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("room:error", { message: "Room not found.", code: "ROOM_NOT_FOUND" });
    if (!token) return socket.emit("room:error", { message: "Missing session token.", code: "NO_TOKEN" });

    const res = resumePlayer(room, socket, token);
    if (!res.ok) return socket.emit("room:error", { message: res.message, code: "RESUME_FAILED" });

    // WebRTC peers: if socket id changed, tell others to drop the old peer and add the new one
    if (res.oldId && res.newId && res.oldId !== res.newId) {
      socket.to(room.code).emit("rtc:peer-left", { id: res.oldId });
      const me = room.players.find((p) => p.id === res.newId);
      socket.to(room.code).emit("rtc:peer-joined", { id: res.newId, name: me ? me.name : "Player" });
    }

    room.lastAction = "Player reconnected.";
    broadcastRoom(room);
  });

  socket.on("room:setTeam", ({ team } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    if (room.started) return;
    if (room.mode !== "teams") return;

    const t = team === "A" ? "A" : team === "B" ? "B" : null;
    const me = room.players.find((p) => p.id === socket.id);
    if (!me) return;

    me.team = t;
    room.lastAction = `${me.name} joined Team ${t || "?"}`;
    broadcastRoom(room);
  });

  socket.on("game:start", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    // ✅ Allow any seated player to start the next round (prevents "winner isn't host" dead-end).
    // Room still enforces online count + team readiness below.

    pruneDisconnected(room);

    if (room.matchOver) resetMatch(room);

    const onlineCount = onlinePlayerIds(room).length;
    // ✅ Do NOT allow starting until the room has the requested number of players.
    // This prevents accidental starts when someone is alone (or when a ghost/extra tab exists).
    const required = Math.max(2, Number(room.playersWanted) || 2);
    if (onlineCount < required) {
      return socket.emit("room:error", {
        message: `Waiting for players. Need ${required} online to start (currently ${onlineCount}).`,
        code: "NEED_PLAYERS",
        required,
        onlineCount,
      });
    }
    if (!validateTeamsReady(room)) return socket.emit("room:error", { message: "Teams not ready. Assign players to A/B.", code: "TEAMS_NOT_READY" });

    startRound(room);
    broadcastRoom(room);
  });

  socket.on("game:draw", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;

    fixTurnIfNeeded(room);
    if (!room.started || room.paused || room.turn !== socket.id) return;
    if (room.matchOver) return;

    if (room.boneyard.length === 0) {
      room.lastAction = "Boneyard empty.";
      return broadcastRoom(room);
    }

    const tile = room.boneyard.pop();
    room.hands[socket.id].push(tile);

    room.passStreak = 0; // reset block tracker
    const me = room.players.find((p) => p.id === socket.id);
    room.lastAction = `${me?.name || "Player"} drew 1 tile`;
    broadcastRoom(room);
  });

  socket.on("game:pass", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;

    fixTurnIfNeeded(room);
    if (!room.started || room.turn !== socket.id) return;
    if (room.matchOver) return;

    const me = room.players.find((p) => p.id === socket.id);
    room.lastAction = `${me?.name || "Player"} passed`;
    room.passStreak = (room.passStreak || 0) + 1;

    const onlineCount = onlinePlayerIds(room).length || room.players.length;

    // ✅ blocked round condition: boneyard empty AND everyone passed consecutively
    if (room.boneyard.length === 0 && room.passStreak >= onlineCount) {
      finishBlockedRound(room);
      broadcastRoom(room);
      return;
    }

    nextTurn(room);
    broadcastRoom(room);
  });
  socket.on("game:rematch", ({ roomCode } = {}) => {
    const code = String(roomCode || socket.data.roomCode || "").toUpperCase();
    const room = rooms.get(code);
    if (!room) return;
    if (room.hostId !== socket.id) return; // host only

    clearRevealHands(room);
    resetMatch(room);
    startRound(room);
    room.lastAction = "Rematch started.";
    broadcastRoom(room);
  });

  // Return everyone to the lobby view (room stays alive, match resets).
  socket.on("game:returnToLobby", ({ roomCode } = {}) => {
    const code = String(roomCode || socket.data.roomCode || "").toUpperCase();
    const room = rooms.get(code);
    if (!room) return;
    if (room.hostId !== socket.id) return; // host only

    clearRevealHands(room);
    resetMatch(room);
    room.lastAction = "Returned to lobby.";
    broadcastRoom(room);

    // Ask all clients to open the lobby modal.
    io.to(code).emit("ui:lobby");
  });

  socket.on("room:leave", ({ roomCode } = {}) => {
    const code = String(roomCode || socket.data.roomCode || "").toUpperCase();
    const room = rooms.get(code);
    if (!room) return;

    // remove player immediately
    const idx = room.players.findIndex((p) => p.id === socket.id);
    if (idx !== -1) room.players.splice(idx, 1);

    delete room.hands[socket.id];
    delete room.scores.byPlayer[socket.id];
    delete room.sessionsBySocket?.[socket.id];

    if (room.sessionsByToken) {
      for (const [tok, sid] of Object.entries(room.sessionsByToken)) {
        if (sid === socket.id) delete room.sessionsByToken[tok];
      }
    }

    // host handoff
    if (room.hostId === socket.id) {
      pruneDisconnected(room);
      const online = onlinePlayerIds(room);
      room.hostId = online[0] || room.players[0]?.id || null;
    }

    try { socket.leave(code); } catch (e) {}
    socket.data.roomCode = null;

    // if match was in progress, PAUSE if player count drops (keep state for resume)
    pruneDisconnected(room);
    const onlineCount = onlinePlayerIds(room).length;
    if (room.started && (onlineCount < 2 || room.players.length < room.playersWanted)) {
      room.paused = true;
      room.lastAction = "Waiting for players to resume…";
      // hide any reveal overlay state so reconnect doesn't get stuck
      clearRevealHands(room);
    }

    // delete empty room
    if (!room.players.length) {
      rooms.delete(code);
      return;
    }

    assignSeats(room);
    if (room.mode === "teams") defaultTeams(room);

    broadcastRoom(room);
  });
  socket.on("game:play", ({ tileId, end } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;

    fixTurnIfNeeded(room);
    if (!room.started || room.turn !== socket.id) return;
    if (room.matchOver) return;

    const playEnd = end === "left" ? "left" : "right";
    const hand = room.hands[socket.id] || [];
    const idx = hand.findIndex((t) => t.id === tileId);
    if (idx < 0) return;

    const tile = hand[idx];
    const me = room.players.find((p) => p.id === socket.id);
    const isDouble = tile.a === tile.b;

    // First move must be [6|6]
    if (room.mustStartWithDoubleSix) {
      if (!(tile.a === 6 && tile.b === 6) || room.chain.length !== 0) {
        return socket.emit("room:error", { message: "First move must be [6|6].", code: "NEED_66" });
      }

      hand.splice(idx, 1);
      room.chain.push({
        a: tile.a,
        b: tile.b,
        fromId: socket.id,
        playEnd: "right",
        placedA: tile.a,
        placedB: tile.b,
        isDouble: true,
      });

      room.ends.left = 6;
      room.ends.right = 6;
      room.mustStartWithDoubleSix = false;
      room.passStreak = 0;

      room.lastAction = `${me?.name || "Player"} played [6|6]`;
      nextTurn(room);
      return broadcastRoom(room);
    }

    // ✅ Subsequent hands: first move can be ANY tile.
    // If the chain is empty, there is no "needed" value yet. Accept the tile and initialize ends.
    if (room.chain.length === 0) {
      hand.splice(idx, 1);

      room.chain.push({
        a: tile.a,
        b: tile.b,
        fromId: socket.id,
        playEnd: "right",
        placedA: tile.a,
        placedB: tile.b,
        isDouble,
      });

      room.ends.left = tile.a;
      room.ends.right = tile.b;
      room.passStreak = 0;

      room.lastAction = `${me?.name || "Player"} led with [${tile.a}|${tile.b}]`;

      // Win by empty hand
      if ((room.hands[socket.id] || []).length === 0) {
        awardWin(room, socket.id, "Domino!");
        room.leaderId = socket.id; // winner leads next hand
        room.round += 1;
        room.started = false;
        return broadcastRoom(room);
      }

      nextTurn(room);
      return broadcastRoom(room);
    }

    const needed = room.ends[playEnd];
    if (needed == null) return socket.emit("room:error", { message: "Invalid end.", code: "BAD_END" });

    if (!(tile.a === needed || tile.b === needed)) {
      return socket.emit("room:error", { message: `Tile must match ${needed} on the ${playEnd} end.`, code: "NO_MATCH" });
    }

    let placedA = tile.a;
    let placedB = tile.b;

    if (playEnd === "left") {
      if (placedB !== needed) [placedA, placedB] = [placedB, placedA];
      room.ends.left = placedA;
      room.chain.unshift({ a: tile.a, b: tile.b, fromId: socket.id, playEnd, placedA, placedB, isDouble });
    } else {
      if (placedA !== needed) [placedA, placedB] = [placedB, placedA];
      room.ends.right = placedB;
      room.chain.push({ a: tile.a, b: tile.b, fromId: socket.id, playEnd, placedA, placedB, isDouble });
    }

    hand.splice(idx, 1);
    room.passStreak = 0;

    room.lastAction = `${me?.name || "Player"} played [${tile.a}|${tile.b}] to ${playEnd}`;

    // Win by empty hand
    if ((room.hands[socket.id] || []).length === 0) {
      awardWin(room, socket.id, "Domino!");
      room.leaderId = socket.id; // winner leads next hand
      room.round += 1;
      room.started = false;
      // Reveal all remaining tiles at end of the hand/match
      emitRevealHands(room);
      return broadcastRoom(room);
    }

    nextTurn(room);
    broadcastRoom(room);
  });

  
  // -------- WebRTC signaling (Audio/Video) --------
  // NOTE: Signaling is scoped to an EXISTING game room.
  // We do NOT change room membership here; the normal room join/resume flow owns that.
  socket.on("rtc:ready", ({ roomCode } = {}) => {
    const code = String(socket.data.roomCode || roomCode || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return;

    // Only allow signaling if this socket is currently a player in the room
    const me = room.players.find((p) => p.id === socket.id && !p.disconnectedAt);
    if (!me) return;

    // Ensure I'm in the socket.io room (should already be true, but harmless)
    socket.join(code);

    // Send list of current online peers (excluding me)
    const peers = room.players
      .filter((p) => p.id && p.id !== socket.id && !p.disconnectedAt)
      .map((p) => ({ id: p.id, name: p.name, seat: p.seat }));

    socket.emit("rtc:peers", { peers });
    socket.to(code).emit("rtc:peer-joined", { id: socket.id, name: me.name });
  });

  socket.on("rtc:offer", ({ to, sdp } = {}) => {
    if (!to || !sdp) return;
    io.to(String(to)).emit("rtc:offer", { from: socket.id, sdp });
  });

  socket.on("rtc:answer", ({ to, sdp } = {}) => {
    if (!to || !sdp) return;
    io.to(String(to)).emit("rtc:answer", { from: socket.id, sdp });
  });

  socket.on("rtc:ice", ({ to, candidate } = {}) => {
    if (!to || !candidate) return;
    io.to(String(to)).emit("rtc:ice", { from: socket.id, candidate });
  });

  socket.on("disconnect", () => {
    const _rc = socket.data.roomCode;
    if (_rc) {
      const _room = rooms.get(_rc);
      if (_room) {
        const _me = _room.players.find((p) => p.id === socket.id);
        if (_me) socket.to(_rc).emit("rtc:peer-left", { id: socket.id });
      }
    }

    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const p = room.players.find((x) => x.id === socket.id);
    if (p) p.disconnectedAt = Date.now();

    // If it was their turn, advance immediately
    if (room.started && room.turn === socket.id) nextTurn(room);

    room.lastAction = "A player disconnected (turn advanced; can resume).";
    broadcastRoom(room);
  });
});