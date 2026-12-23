const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

// ==========================================
// CONFIGURATION
// ==========================================
const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SERIAL_LOG_FILE = path.join(DATA_DIR, 'serial.log');

const MAX_PLAYERS = 4;
const COUNTDOWN_MS = 3000;        // 3s "Get Ready!"
const PICK_MS = 5000;             // 5s decision timer
const RESULTS_MS = 6000;          // 6s longer TTL to read winner
const INVITE_TTL_MS = 25000;      // 25s to accept/decline invite
const DISCONNECT_GRACE_MS = 60000;// 60s grace so server restarts never drop players
const HEARTBEAT_MS = 10000;

const VALID_CHOICES = new Set(['rock', 'paper', 'scissors']);
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No confusing 0/O/1/I

// ==========================================
// FILESYSTEM PERSISTENCE (ATOMIC + LOGGED)
// ==========================================
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function logSerial(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.appendFileSync(SERIAL_LOG_FILE, line, 'utf8');
  } catch (err) {
    console.error('Failed to write serial.log:', err.message);
  }
  console.log(`📝 ${message}`);
}

function getHighestSerialFromLog() {
  if (!fs.existsSync(SERIAL_LOG_FILE)) return 0;
  try {
    const content = fs.readFileSync(SERIAL_LOG_FILE, 'utf8');
    let max = 0;
    const regex = /serial=(\d+)/g;
    let match;
    while ((match = regex.exec(content)) !== null) {
      const n = parseInt(match[1], 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max;
  } catch {
    return 0;
  }
}

let state = {
  lastSerial: 0,
  users: {},          // serial -> { serial, name, token, totalWins, lastSeen }
  rooms: {},          // code -> room object
  pendingInvites: {}, // inviteId -> invite object
  lastSavedAt: Date.now()
};

function loadState() {
  let loaded = null;
  if (fs.existsSync(STATE_FILE)) {
    try {
      loaded = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (err) {
      console.error('⚠️ state.json unreadable, recovering from serial.log:', err.message);
    }
  }

  const logMax = getHighestSerialFromLog();

  if (loaded && typeof loaded === 'object') {
    state.lastSerial = Math.max(Number(loaded.lastSerial) || 0, logMax);
    state.users = loaded.users || {};
    state.rooms = loaded.rooms || {};
    state.pendingInvites = loaded.pendingInvites || {};
    state.lastSavedAt = Number(loaded.lastSavedAt) || Date.now();
  } else {
    state.lastSerial = logMax;
  }

  // Also ensure lastSerial is at least as high as any stored user key
  for (const key of Object.keys(state.users)) {
    const n = parseInt(key, 10);
    if (Number.isFinite(n) && n > state.lastSerial) {
      state.lastSerial = n;
    }
  }

  // Restart recovery: give every existing room player a fresh grace window
  // and pause mid-round timers until a player reconnects.
  const now = Date.now();
  for (const room of Object.values(state.rooms)) {
    if (!Array.isArray(room.players)) room.players = [];
    for (const p of room.players) {
      p.connected = false;
      p.graceUntil = now + DISCONNECT_GRACE_MS;
    }
    if (room.phase === 'countdown' || room.phase === 'picking' || room.phase === 'results') {
      room.pausedForRestart = true;
    }
  }

  // Extend active invites slightly after restart
  for (const invite of Object.values(state.pendingInvites)) {
    if (invite.expiresAt > state.lastSavedAt) {
      invite.expiresAt = now + Math.max(10000, invite.expiresAt - state.lastSavedAt);
    }
  }

  saveState();
  console.log(
    `✅ Loaded state: lastSerial=${formatSerial(state.lastSerial)}, users=${Object.keys(state.users).length}, rooms=${Object.keys(state.rooms).length}`
  );
}

let saveTimer = null;
function saveStateNow() {
  try {
    state.lastSavedAt = Date.now();
    const tmpFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpFile, STATE_FILE);
  } catch (err) {
    console.error('⚠️ Failed to save state.json:', err.message);
  }
}

function saveState(immediate = false) {
  if (immediate) {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveStateNow();
    return;
  }
  if (!saveTimer) {
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveStateNow();
    }, 100);
  }
}

// ==========================================
// HELPERS
// ==========================================
function formatSerial(num) {
  return String(num).padStart(4, '0');
}

function normalizeSerial(input) {
  if (typeof input !== 'string' && typeof input !== 'number') return null;
  const cleaned = String(input).trim().replace(/^#/, '');
  if (!/^\d{1,8}$/.test(cleaned)) return null;
  const num = parseInt(cleaned, 10);
  if (num <= 0) return null;
  return formatSerial(num);
}

function sanitizeName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 16);
}

function displayNameOf(serial) {
  const user = state.users[serial];
  if (user && user.name) return user.name;
  return `#${serial}`;
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
    }
    if (!state.rooms[code]) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function findRoomBySerial(serial) {
  for (const room of Object.values(state.rooms)) {
    if (room.players.some((p) => p.serial === serial)) return room;
  }
  return null;
}

// Active WebSocket map: serial -> ws
const onlineSockets = new Map();

function send(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify({ ...payload, serverNow: Date.now() }));
  } catch (err) {
    console.error('Send error:', err.message);
  }
}

function sendToUser(serial, payload) {
  send(onlineSockets.get(serial), payload);
}

function serializeRoom(room, viewerSerial) {
  const showChoices = room.phase === 'results';
  return {
    code: room.code,
    leaderSerial: room.leaderSerial,
    phase: room.phase,
    round: room.round,
    phaseEndsAt: room.phaseEndsAt,
    pausedForRestart: !!room.pausedForRestart,
    maxPlayers: MAX_PLAYERS,
    lastResult: room.lastResult,
    players: room.players.map((p) => {
      const user = state.users[p.serial];
      const hasName = Boolean(user && user.name);
      return {
        serial: p.serial,
        displayName: hasName ? user.name : `#${p.serial}`,
        hasName,
        isLeader: p.serial === room.leaderSerial,
        isYou: p.serial === viewerSerial,
        score: p.score || 0,
        connected: onlineSockets.has(p.serial),
        lockedIn: Boolean(p.lockedIn),
        choice: showChoices ? (p.choice || 'none') : (p.serial === viewerSerial ? (p.choice || null) : null)
      };
    })
  };
}

function broadcastRoom(room) {
  if (!room) return;
  for (const p of room.players) {
    sendToUser(p.serial, {
      type: 'ROOM_STATE',
      room: serializeRoom(room, p.serial)
    });
  }
}

function broadcastOnlineStatus() {
  const count = onlineSockets.size;
  for (const ws of onlineSockets.values()) {
    send(ws, { type: 'SERVER_STATS', onlineCount: count, lastSerial: formatSerial(state.lastSerial) });
  }
}

// ==========================================
// ROOM & GAME LOGIC
// ==========================================
function removePlayerFromRoom(serial, reason = 'left') {
  const room = findRoomBySerial(serial);
  if (!room) return null;

  const index = room.players.findIndex((p) => p.serial === serial);
  if (index === -1) return null;

  const removedName = displayNameOf(serial);
  room.players.splice(index, 1);

  if (room.players.length === 0) {
    delete state.rooms[room.code];
    // Cancel pending invites pointing to this closed room
    for (const [id, inv] of Object.entries(state.pendingInvites)) {
      if (inv.roomCode === room.code) delete state.pendingInvites[id];
    }
    saveState();
    return null;
  }

  // Reassign leader to oldest remaining player
  if (room.leaderSerial === serial) {
    room.leaderSerial = room.players[0].serial;
    const newLeaderName = displayNameOf(room.leaderSerial);
    for (const p of room.players) {
      sendToUser(p.serial, {
        type: 'NOTICE',
        level: 'info',
        message: `👑 ${newLeaderName} is now the room leader!`,
        ttl: 6000
      });
    }
  } else if (reason === 'left' || reason === 'timeout') {
    for (const p of room.players) {
      sendToUser(p.serial, {
        type: 'NOTICE',
        level: 'info',
        message: `${removedName} left the room.`,
        ttl: 5000
      });
    }
  }

  // Check if everyone remaining already locked in during picking
  if (room.phase === 'picking' && room.players.every((p) => p.lockedIn)) {
    resolveRound(room);
  } else {
    broadcastRoom(room);
  }

  saveState();
  return room;
}

function createRoomWithLeader(leaderSerial) {
  const code = generateRoomCode();
  const room = {
    code,
    leaderSerial,
    players: [
      {
        serial: leaderSerial,
        score: 0,
        connected: onlineSockets.has(leaderSerial),
        graceUntil: Date.now() + DISCONNECT_GRACE_MS,
        choice: null,
        lockedIn: false
      }
    ],
    phase: 'lobby',
    round: 0,
    phaseEndsAt: 0,
    pausedForRestart: false,
    lastResult: null,
    createdAt: Date.now()
  };
  state.rooms[code] = room;
  saveState(true);
  return room;
}

function addPlayerToRoom(room, serial) {
  if (room.players.some((p) => p.serial === serial)) return { ok: true };
  if (room.players.length >= MAX_PLAYERS) {
    return { ok: false, error: `Room ${room.code} is full (max ${MAX_PLAYERS} players)!` };
  }
  room.players.push({
    serial,
    score: 0,
    connected: onlineSockets.has(serial),
    graceUntil: Date.now() + DISCONNECT_GRACE_MS,
    choice: null,
    lockedIn: false
  });
  saveState(true);
  return { ok: true };
}

function resumeRoomIfPaused(room) {
  if (!room || !room.pausedForRestart) return;
  room.pausedForRestart = false;
  const now = Date.now();
  if (room.phase === 'countdown') {
    room.phaseEndsAt = now + COUNTDOWN_MS;
  } else if (room.phase === 'picking') {
    // Give full fresh 5 seconds so nobody loses due to restart!
    room.phaseEndsAt = now + PICK_MS;
  } else if (room.phase === 'results') {
    room.phaseEndsAt = now + RESULTS_MS;
  }
  saveState();
}

function startCountdown(room) {
  room.round = (room.round || 0) + 1;
  room.phase = 'countdown';
  room.phaseEndsAt = Date.now() + COUNTDOWN_MS;
  room.pausedForRestart = false;
  room.lastResult = null;
  for (const p of room.players) {
    p.choice = null;
    p.lockedIn = false;
  }
  saveState();
  broadcastRoom(room);
}

function startPicking(room) {
  room.phase = 'picking';
  room.phaseEndsAt = Date.now() + PICK_MS;
  room.pausedForRestart = false;
  saveState();
  broadcastRoom(room);
}

const BEATS = {
  rock: 'scissors',
  paper: 'rock',
  scissors: 'paper'
};

const CHOICE_LABELS = {
  rock: '🪨 Rock',
  paper: '📄 Paper',
  scissors: '✂️ Scissors'
};

function resolveRound(room) {
  const entries = room.players.map((p) => ({
    serial: p.serial,
    displayName: displayNameOf(p.serial),
    choice: VALID_CHOICES.has(p.choice) ? p.choice : 'none'
  }));

  const uniqueValid = [...new Set(entries.map((e) => e.choice).filter((c) => c !== 'none'))];

  let winningChoice = null;
  let winnerSerials = [];
  let headline = '';
  let explanation = '';

  if (uniqueValid.length === 0) {
    headline = '😴 Everyone missed!';
    explanation = 'Tap Rock, Paper, or Scissors before the 5s timer ends!';
  } else if (uniqueValid.length === 3) {
    headline = '🤝 Super 3-Way Tie!';
    explanation = 'Rock, Paper, and Scissors all appeared! Nobody loses!';
  } else if (uniqueValid.length === 1) {
    const onlyChoice = uniqueValid[0];
    const missedCount = entries.filter((e) => e.choice === 'none').length;
    if (missedCount > 0) {
      winningChoice = onlyChoice;
      winnerSerials = entries.filter((e) => e.choice === onlyChoice).map((e) => e.serial);
      explanation = `${CHOICE_LABELS[onlyChoice]} beats sleeping!`;
    } else {
      headline = '🤝 It’s a Tie!';
      explanation = `Everyone picked ${CHOICE_LABELS[onlyChoice]}!`;
    }
  } else {
    // Exactly 2 unique valid choices
    const [a, b] = uniqueValid;
    winningChoice = BEATS[a] === b ? a : b;
    const losingChoice = winningChoice === a ? b : a;
    winnerSerials = entries.filter((e) => e.choice === winningChoice).map((e) => e.serial);
    explanation = `${CHOICE_LABELS[winningChoice]} beats ${CHOICE_LABELS[losingChoice]}!`;
  }

  if (winnerSerials.length > 0) {
    for (const p of room.players) {
      if (winnerSerials.includes(p.serial)) {
        p.score = (p.score || 0) + 1;
        if (state.users[p.serial]) {
          state.users[p.serial].totalWins = (state.users[p.serial].totalWins || 0) + 1;
        }
      }
    }
    const winnerNames = entries
      .filter((e) => winnerSerials.includes(e.serial))
      .map((e) => e.displayName);
    if (winnerNames.length === 1) {
      headline = `🎉 ${winnerNames[0]} Wins!`;
    } else {
      headline = `🌟 ${winnerNames.join(' & ')} Win!`;
    }
  }

  room.lastResult = {
    round: room.round,
    headline,
    explanation,
    winningChoice,
    winnerSerials,
    choices: entries
  };
  room.phase = 'results';
  room.phaseEndsAt = Date.now() + RESULTS_MS;
  room.pausedForRestart = false;
  saveState(true);
  broadcastRoom(room);
}

// ==========================================
// MESSAGE HANDLERS
// ==========================================
function assignSerialForClient(requestedSerial, requestedToken, requestedName) {
  const safeName = sanitizeName(requestedName);
  const norm = normalizeSerial(requestedSerial);

  // Case 1: Existing user known by server
  if (norm && state.users[norm]) {
    const existing = state.users[norm];
    if (!existing.token || !requestedToken || existing.token === requestedToken) {
      if (!existing.token) existing.token = crypto.randomBytes(16).toString('hex');
      if (safeName) existing.name = safeName;
      existing.lastSeen = Date.now();
      saveState();
      return { user: existing, isNew: false };
    }
    // Token mismatch -> issue a fresh serial for safety
  }

  // Case 2: Client remembers a serial that isn't in server DB (e.g., data folder was wiped)
  if (norm && !state.users[norm]) {
    const numeric = parseInt(norm, 10);
    if (numeric > state.lastSerial) state.lastSerial = numeric;
    const token =
      typeof requestedToken === 'string' && requestedToken.length >= 16
        ? requestedToken.slice(0, 64)
        : crypto.randomBytes(16).toString('hex');
    const user = {
      serial: norm,
      name: safeName,
      token,
      totalWins: 0,
      lastSeen: Date.now()
    };
    state.users[norm] = user;
    logSerial(`RESTORED serial=${norm} last_serial=${formatSerial(state.lastSerial)} name="${safeName || 'Guest'}"`);
    saveState(true);
    return { user, isNew: false };
  }

  // Case 3: Brand new user -> assign next serial number
  state.lastSerial += 1;
  const newSerial = formatSerial(state.lastSerial);
  const token = crypto.randomBytes(16).toString('hex');
  const user = {
    serial: newSerial,
    name: safeName,
    token,
    totalWins: 0,
    lastSeen: Date.now()
  };
  state.users[newSerial] = user;
  logSerial(`ASSIGNED serial=${newSerial} last_serial=${formatSerial(state.lastSerial)} name="${safeName || 'Guest'}"`);
  saveState(true);
  return { user, isNew: true };
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return;
  }
  if (!msg || typeof msg.type !== 'string') return;

  // --- HELLO (Login / Auto-Reconnect) ---
  if (msg.type === 'HELLO') {
    const { user, isNew } = assignSerialForClient(msg.serial, msg.token, msg.name);

    // Replace previous socket for same user if reconnecting quickly
    const prevSocket = onlineSockets.get(user.serial);
    if (prevSocket && prevSocket !== ws) {
      prevSocket.replaced = true;
      try { prevSocket.close(1000, 'Reconnected'); } catch {}
    }

    ws.serial = user.serial;
    ws.isAlive = true;
    onlineSockets.set(user.serial, ws);

    // Send welcome identity packet
    send(ws, {
      type: 'WELCOME',
      serial: user.serial,
      token: user.token,
      name: user.name || '',
      displayName: user.name || `#${user.serial}`,
      lastSerial: formatSerial(state.lastSerial),
      isNew
    });

    // Restore active room if user was in one
    const room = findRoomBySerial(user.serial);
    if (room) {
      const p = room.players.find((pl) => pl.serial === user.serial);
      if (p) {
        p.connected = true;
        p.graceUntil = Date.now() + DISCONNECT_GRACE_MS;
      }
      resumeRoomIfPaused(room);
      broadcastRoom(room);
    } else if (msg.roomCode && state.rooms[String(msg.roomCode).toUpperCase()]) {
      // Tell client that old room is no longer theirs
      send(ws, { type: 'ROOM_CLEARED' });
    }

    // Deliver any active pending invites addressed to this user
    const now = Date.now();
    for (const inv of Object.values(state.pendingInvites)) {
      if (inv.toSerial === user.serial && inv.expiresAt > now) {
        send(ws, {
          type: 'INCOMING_INVITE',
          invite: {
            id: inv.id,
            fromSerial: inv.fromSerial,
            fromName: displayNameOf(inv.fromSerial),
            roomCode: inv.roomCode || null,
            expiresAt: inv.expiresAt
          }
        });
      }
    }

    broadcastOnlineStatus();
    return;
  }

  // All other commands require login
  const serial = ws.serial;
  if (!serial || !state.users[serial]) {
    send(ws, { type: 'ERROR', message: 'Connecting to server, please wait a second...' });
    return;
  }

  // --- SET_NAME ---
  if (msg.type === 'SET_NAME') {
    const clean = sanitizeName(msg.name);
    state.users[serial].name = clean;
    state.users[serial].lastSeen = Date.now();
    saveState();

    send(ws, {
      type: 'NAME_UPDATED',
      name: clean,
      displayName: clean || `#${serial}`
    });

    const room = findRoomBySerial(serial);
    if (room) broadcastRoom(room);
    return;
  }

  // --- CREATE_ROOM ---
  if (msg.type === 'CREATE_ROOM') {
    const existing = findRoomBySerial(serial);
    if (existing) {
      send(ws, { type: 'ROOM_STATE', room: serializeRoom(existing, serial) });
      return;
    }
    const room = createRoomWithLeader(serial);
    send(ws, {
      type: 'NOTICE',
      level: 'success',
      message: `🏠 Room ${room.code} created! You are the leader 👑`,
      ttl: 6000
    });
    broadcastRoom(room);
    return;
  }

  // --- JOIN_ROOM ---
  if (msg.type === 'JOIN_ROOM') {
    const code = String(msg.code || '').trim().toUpperCase().slice(0, 8);
    if (!code) {
      send(ws, { type: 'NOTICE', level: 'error', message: 'Please type a room code first!', ttl: 6000 });
      return;
    }
    const targetRoom = state.rooms[code];
    if (!targetRoom) {
      send(ws, { type: 'NOTICE', level: 'error', message: `Oops! Room "${code}" was not found.`, ttl: 6000 });
      return;
    }

    const currentRoom = findRoomBySerial(serial);
    if (currentRoom && currentRoom.code === targetRoom.code) {
      broadcastRoom(targetRoom);
      return;
    }

    if (targetRoom.players.length >= MAX_PLAYERS) {
      send(ws, { type: 'NOTICE', level: 'error', message: `Room ${code} is full (max ${MAX_PLAYERS} players)!`, ttl: 6000 });
      return;
    }

    if (currentRoom) removePlayerFromRoom(serial, 'left');
    addPlayerToRoom(targetRoom, serial);

    for (const p of targetRoom.players) {
      if (p.serial !== serial) {
        sendToUser(p.serial, {
          type: 'NOTICE',
          level: 'success',
          message: `🎉 ${displayNameOf(serial)} joined the room!`,
          ttl: 5000
        });
      }
    }
    broadcastRoom(targetRoom);
    return;
  }

  // --- SEND_INVITE (creates room ONLY when accepted!) ---
  if (msg.type === 'SEND_INVITE') {
    const targetSerial = normalizeSerial(msg.targetSerial);
    if (!targetSerial) {
      send(ws, { type: 'NOTICE', level: 'error', message: 'Please enter a valid number like 0005!', ttl: 6000 });
      return;
    }
    if (targetSerial === serial) {
      send(ws, { type: 'NOTICE', level: 'error', message: 'That is your own code! Ask a friend for theirs 😊', ttl: 6000 });
      return;
    }

    // Check if friend is online
    const targetWs = onlineSockets.get(targetSerial);
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
      const label = state.users[targetSerial] && state.users[targetSerial].name
        ? state.users[targetSerial].name
        : `#${targetSerial}`;
      send(ws, {
        type: 'NOTICE',
        level: 'error',
        message: `😴 ${label} is not online right now!`,
        ttl: 7000
      });
      return;
    }

    // If sender is already in a room, only the leader can invite & room must have space
    const currentRoom = findRoomBySerial(serial);
    if (currentRoom) {
      if (currentRoom.leaderSerial !== serial) {
        send(ws, {
          type: 'NOTICE',
          level: 'error',
          message: '👑 Only the room leader can invite more friends!',
          ttl: 6000
        });
        return;
      }
      if (currentRoom.players.some((p) => p.serial === targetSerial)) {
        send(ws, {
          type: 'NOTICE',
          level: 'info',
          message: `${displayNameOf(targetSerial)} is already in your room!`,
          ttl: 5000
        });
        return;
      }
      if (currentRoom.players.length >= MAX_PLAYERS) {
        send(ws, {
          type: 'NOTICE',
          level: 'error',
          message: `Room is full (max ${MAX_PLAYERS} players)!`,
          ttl: 6000
        });
        return;
      }
    }

    // Remove duplicate pending invite between same pair
    for (const [id, inv] of Object.entries(state.pendingInvites)) {
      if (inv.fromSerial === serial && inv.toSerial === targetSerial) {
        delete state.pendingInvites[id];
      }
    }

    const inviteId = crypto.randomBytes(6).toString('hex');
    const invite = {
      id: inviteId,
      fromSerial: serial,
      toSerial: targetSerial,
      roomCode: currentRoom ? currentRoom.code : null, // null means create room ONLY on accept!
      expiresAt: Date.now() + INVITE_TTL_MS
    };
    state.pendingInvites[inviteId] = invite;
    saveState();

    send(targetWs, {
      type: 'INCOMING_INVITE',
      invite: {
        id: invite.id,
        fromSerial: serial,
        fromName: displayNameOf(serial),
        roomCode: invite.roomCode,
        expiresAt: invite.expiresAt
      }
    });

    send(ws, {
      type: 'NOTICE',
      level: 'success',
      message: `💌 Invite sent to ${displayNameOf(targetSerial)}! Room starts when they accept!`,
      ttl: 7000
    });
    return;
  }

  // --- RESPOND_INVITE (accept / decline) ---
  if (msg.type === 'RESPOND_INVITE') {
    const inviteId = String(msg.inviteId || '');
    const accept = Boolean(msg.accept);
    const invite = state.pendingInvites[inviteId];

    if (!invite || invite.toSerial !== serial) {
      send(ws, { type: 'NOTICE', level: 'error', message: 'That invite expired or was already used.', ttl: 6000 });
      return;
    }

    delete state.pendingInvites[inviteId];
    saveState();

    if (!accept) {
      sendToUser(invite.fromSerial, {
        type: 'NOTICE',
        level: 'info',
        message: `${displayNameOf(serial)} said "maybe later" to your invite.`,
        ttl: 6000
      });
      return;
    }

    // Accepted! Check if inviter already has a room or create one right now.
    let room = (invite.roomCode && state.rooms[invite.roomCode]) || findRoomBySerial(invite.fromSerial);

    if (room) {
      if (room.players.length >= MAX_PLAYERS && !room.players.some((p) => p.serial === serial)) {
        send(ws, { type: 'NOTICE', level: 'error', message: `Oops! Room ${room.code} is already full (4/4).`, ttl: 6000 });
        return;
      }
      const prevRoom = findRoomBySerial(serial);
      if (prevRoom && prevRoom.code !== room.code) {
        removePlayerFromRoom(serial, 'left');
      }
      addPlayerToRoom(room, serial);
    } else {
      // Remove invitee from any previous room first
      const prevRoom = findRoomBySerial(serial);
      if (prevRoom) removePlayerFromRoom(serial, 'left');

      // Create the brand-new room NOW, with the inviter as the Leader!
      room = createRoomWithLeader(invite.fromSerial);
      addPlayerToRoom(room, serial);
    }

    broadcastRoom(room);

    sendToUser(invite.fromSerial, {
      type: 'NOTICE',
      level: 'success',
      message: `🎉 ${displayNameOf(serial)} accepted! Welcome to Room ${room.code}!`,
      ttl: 7000
    });
    send(ws, {
      type: 'NOTICE',
      level: 'success',
      message: `🎉 Joined Room ${room.code} with ${displayNameOf(invite.fromSerial)}!`,
      ttl: 7000
    });
    return;
  }

  // --- LEAVE_ROOM ---
  if (msg.type === 'LEAVE_ROOM') {
    removePlayerFromRoom(serial, 'left');
    send(ws, { type: 'ROOM_CLEARED' });
    return;
  }

  // --- KICK_PLAYER (Leader only) ---
  if (msg.type === 'KICK_PLAYER') {
    const room = findRoomBySerial(serial);
    if (!room) return;
    if (room.leaderSerial !== serial) {
      send(ws, { type: 'NOTICE', level: 'error', message: '👑 Only the room leader can remove players!', ttl: 6000 });
      return;
    }
    const targetSerial = normalizeSerial(msg.targetSerial);
    if (!targetSerial || targetSerial === serial) return;
    if (!room.players.some((p) => p.serial === targetSerial)) return;

    const kickedName = displayNameOf(targetSerial);
    removePlayerFromRoom(targetSerial, 'kicked');

    sendToUser(targetSerial, {
      type: 'KICKED',
      message: `Oops! The leader removed you from Room ${room.code}.`,
      ttl: 8000
    });
    send(ws, {
      type: 'NOTICE',
      level: 'info',
      message: `Removed ${kickedName} from the room.`,
      ttl: 5000
    });
    return;
  }

  // --- START_ROUND (Leader only) ---
  if (msg.type === 'START_ROUND') {
    const room = findRoomBySerial(serial);
    if (!room) return;
    if (room.leaderSerial !== serial) {
      send(ws, { type: 'NOTICE', level: 'error', message: '👑 Only the room leader can start the round!', ttl: 5000 });
      return;
    }
    if (room.players.length < 2) {
      send(ws, { type: 'NOTICE', level: 'info', message: 'Invite at least 1 friend to play together! 😊', ttl: 6000 });
      return;
    }
    if (room.phase === 'countdown' || room.phase === 'picking') return;
    startCountdown(room);
    return;
  }

  // --- MAKE_CHOICE ---
  if (msg.type === 'MAKE_CHOICE') {
    const room = findRoomBySerial(serial);
    if (!room || room.phase !== 'picking') return;
    const choice = String(msg.choice || '').toLowerCase();
    if (!VALID_CHOICES.has(choice)) return;

    const player = room.players.find((p) => p.serial === serial);
    if (!player) return;
    player.choice = choice;
    player.lockedIn = true;
    saveState();

    // If everyone picked early, show results right away!
    if (room.players.every((p) => p.lockedIn)) {
      resolveRound(room);
    } else {
      broadcastRoom(room);
    }
  }
}

// ==========================================
// PERIODIC GAME TICK & CLEANUP
// ==========================================
setInterval(() => {
  const now = Date.now();
  let changed = false;

  // Expire old invites
  for (const [id, inv] of Object.entries(state.pendingInvites)) {
    if (inv.expiresAt <= now) {
      delete state.pendingInvites[id];
      changed = true;
    }
  }

  // Process rooms
  for (const room of Object.values(state.rooms)) {
    if (room.pausedForRestart) continue;

    // Remove players who stayed disconnected past grace window
    const expiredPlayers = room.players.filter(
      (p) => !onlineSockets.has(p.serial) && p.graceUntil && now > p.graceUntil
    );
    for (const ep of expiredPlayers) {
      removePlayerFromRoom(ep.serial, 'timeout');
    }

    if (!state.rooms[room.code]) continue; // room deleted

    if (room.phase === 'countdown' && now >= room.phaseEndsAt) {
      startPicking(room);
    } else if (room.phase === 'picking' && now >= room.phaseEndsAt) {
      resolveRound(room);
    } else if (room.phase === 'results' && now >= room.phaseEndsAt) {
      room.phase = 'lobby';
      room.phaseEndsAt = 0;
      for (const p of room.players) {
        p.choice = null;
        p.lockedIn = false;
      }
      broadcastRoom(room);
      changed = true;
    }
  }

  if (changed) saveState();
}, 250);

// WebSocket heartbeat
setInterval(() => {
  for (const [serial, ws] of onlineSockets.entries()) {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch {}
      onlineSockets.delete(serial);
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, HEARTBEAT_MS);

// ==========================================
// HTTP + WEBSOCKET SERVER
// ==========================================
loadState();

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200);
    res.end(
      JSON.stringify({
        ok: true,
        service: 'rps-kids-multiplayer',
        onlinePlayers: onlineSockets.size,
        activeRooms: Object.keys(state.rooms).length,
        lastSerial: formatSerial(state.lastSerial)
      })
    );
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data) => {
    try {
      handleMessage(ws, data);
    } catch (err) {
      console.error('Message handler error:', err);
    }
  });

  ws.on('close', () => {
    if (ws.replaced) return;
    const serial = ws.serial;
    if (!serial) return;
    if (onlineSockets.get(serial) === ws) {
      onlineSockets.delete(serial);
    }

    const room = findRoomBySerial(serial);
    if (room) {
      const p = room.players.find((pl) => pl.serial === serial);
      if (p) {
        p.connected = false;
        p.graceUntil = Date.now() + DISCONNECT_GRACE_MS;
      }
      broadcastRoom(room);
    }
    broadcastOnlineStatus();
  });

  ws.on('error', (err) => {
    console.error('WS error:', err.message);
  });
});

// Graceful shutdown (Ctrl+C in PowerShell saves state cleanly!)
function shutdown(signal) {
  console.log(`\n🛑 Received ${signal}. Saving game state cleanly...`);
  saveStateNow();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught exception (server kept alive):', err);
  saveStateNow();
});
process.on('unhandledRejection', (err) => {
  console.error('⚠️ Unhandled rejection (server kept alive):', err);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('===============================================');
  console.log('🎮 Rock Paper Scissors Kids Server is ONLINE!');
  console.log(`🌐 Local URL:    ws://localhost:${PORT}`);
  console.log(`❤️  Health Check: http://localhost:${PORT}/health`);
  console.log(`📂 Serial Log:   ${SERIAL_LOG_FILE}`);
  console.log(`🔢 Last Serial:  #${formatSerial(state.lastSerial)}`);
  console.log('===============================================');
});