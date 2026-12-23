(() => {
  // =========================================================
  // 🔧 EDIT THIS LINE ONCE WHEN YOU GET YOUR wss:// SERVER URL
  // (e.g., 'wss://your-tunnel-name.trycloudflare.com')
  // =========================================================
  const DEFAULT_REMOTE_SERVER_URL = 'https://pull-invest-intelligence-shannon.trycloudflare.com ';

  const MOVE_EMOJI = {
    rock: '🪨',
    paper: '📄',
    scissors: '✂️',
    none: '⏰'
  };

  const MOVE_LABEL = {
    rock: '🪨 Rock',
    paper: '📄 Paper',
    scissors: '✂️ Scissors'
  };

  const BEATS = {
    rock: 'scissors',
    paper: 'rock',
    scissors: 'paper'
  };

  const STORE = {
    serial: 'rps_serial',
    token: 'rps_token',
    name: 'rps_name',
    roomCode: 'rps_room_code',
    serverUrl: 'rps_server_url',
    sound: 'rps_sound',
    cpuScore: 'rps_cpu_score'
  };

  // =========================================================
  // STATE
  // =========================================================
  let ws = null;
  let connected = false;
  let serverOffset = 0; // serverNow - Date.now()
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let manualDisconnect = false;

  let mySerial = localStorage.getItem(STORE.serial) || '';
  let myToken = localStorage.getItem(STORE.token) || '';
  let myName = localStorage.getItem(STORE.name) || '';
  let savedRoomCode = localStorage.getItem(STORE.roomCode) || '';
  let soundOn = localStorage.getItem(STORE.sound) !== 'off';

  let activeRoom = null;
  let lastCelebratedRound = 0;
  let currentInvite = null;
  let myCurrentPick = null;

  // VS Computer local state (works even when server is offline!)
  let cpuScores = (() => {
    try {
      return JSON.parse(localStorage.getItem(STORE.cpuScore)) || { you: 0, cpu: 0 };
    } catch {
      return { you: 0, cpu: 0 };
    }
  })();
  let cpuPhase = 'lobby'; // lobby | countdown | picking | results
  let cpuPhaseEndsAt = 0;
  let cpuChoice = null;
  let cpuBotChoice = null;

  // =========================================================
  // DOM ELEMENTS
  // =========================================================
  const el = (id) => document.getElementById(id);

  const screens = {
    home: el('screen-home'),
    cpu: el('screen-cpu'),
    room: el('screen-room')
  };

  // =========================================================
  // SOUND EFFECTS (Web Audio API - zero external files!)
  // =========================================================
  let audioCtx = null;
  function playTone(freq, duration = 0.12, type = 'sine', vol = 0.12, delay = 0) {
    if (!soundOn) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.value = vol;
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      const t = audioCtx.currentTime + delay;
      osc.start(t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + duration);
      osc.stop(t + duration);
    } catch {}
  }

  const sfx = {
    pop: () => playTone(520, 0.08, 'triangle', 0.1),
    tick: () => playTone(660, 0.06, 'sine', 0.07),
    invite: () => { playTone(587, 0.12, 'triangle', 0.12, 0); playTone(880, 0.18, 'triangle', 0.12, 0.12); },
    win: () => {
      playTone(523, 0.14, 'triangle', 0.14, 0);
      playTone(659, 0.14, 'triangle', 0.14, 0.12);
      playTone(784, 0.25, 'triangle', 0.14, 0.24);
    },
    tie: () => { playTone(440, 0.14, 'sine', 0.1, 0); playTone(440, 0.18, 'sine', 0.1, 0.16); },
    lose: () => { playTone(360, 0.16, 'sawtooth', 0.06, 0); playTone(280, 0.24, 'sawtooth', 0.06, 0.15); }
  };

  // =========================================================
  // HELPERS
  // =========================================================
  function showScreen(name) {
    Object.values(screens).forEach((s) => s.classList.remove('active'));
    screens[name].classList.add('active');
  }

  function myDisplayName() {
    if (myName) return myName;
    if (mySerial) return `#${mySerial}`;
    return 'You';
  }

  function updateIdentityUI() {
    el('my-serial-display').textContent = mySerial || '----';
    el('modal-serial-preview').textContent = mySerial || '----';
    el('modal-my-code').textContent = mySerial || '----';
    el('profile-label').textContent = myName ? `😊 ${myName}` : (mySerial ? `✏️ #${mySerial}` : 'Set Name');
    el('cpu-you-name').textContent = myName ? myName : 'You';
  }

  function setStatus(isOnline, text) {
    connected = isOnline;
    const dot = el('status-dot');
    dot.classList.toggle('online', isOnline);
    dot.classList.toggle('offline', !isOnline);
    el('status-text').textContent = text;
    el('conn-banner').classList.toggle('hidden', isOnline);
  }

  function showToast(message, level = 'info', ttl = 6500) {
    const stack = el('toast-stack');
    const div = document.createElement('div');
    div.className = `toast ${level}`;
    const span = document.createElement('span');
    span.textContent = message;
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✖';
    closeBtn.onclick = () => div.remove();
    div.appendChild(span);
    div.appendChild(closeBtn);
    stack.appendChild(div);
    setTimeout(() => {
      if (div.parentNode) div.remove();
    }, ttl);
  }

  function launchConfetti() {
    const layer = el('confetti-layer');
    const items = ['🎉', '⭐', '🌟', '🎊', '✨', '🎈'];
    for (let i = 0; i < 22; i++) {
      const span = document.createElement('span');
      span.className = 'confetti-piece';
      span.textContent = items[Math.floor(Math.random() * items.length)];
      span.style.left = `${Math.random() * 100}vw`;
      span.style.animationDuration = `${1.6 + Math.random() * 1.2}s`;
      span.style.animationDelay = `${Math.random() * 0.35}s`;
      layer.appendChild(span);
      setTimeout(() => span.remove(), 3200);
    }
  }

  function openModal(id) {
    el(id).classList.remove('hidden');
  }
  function closeModal(id) {
    el(id).classList.add('hidden');
  }

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });

  // =========================================================
  // SERVER URL + ROBUST AUTO-RECONNECTING WEBSOCKET
  // =========================================================
  function getDefaultServerUrl() {
    const host = window.location.hostname;
    if (!host || host === 'localhost' || host === '127.0.0.1') {
      return 'ws://localhost:8080';
    }
    return DEFAULT_REMOTE_SERVER_URL;
  }

  function getServerUrl() {
    const saved = (localStorage.getItem(STORE.serverUrl) || '').trim();
    return saved || getDefaultServerUrl();
  }

  function send(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showToast('😴 Server is reconnecting... try again in a second!', 'error', 5000);
      return false;
    }
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function connect() {
    clearTimeout(reconnectTimer);
    const url = getServerUrl();

    if (!url) {
      setStatus(false, 'Set Server URL ⚙️');
      el('conn-banner-text').textContent =
        'Tap ⚙️ (top right) to paste your server address for multiplayer! (VS Computer works right now!)';
      return;
    }

    el('conn-banner-text').textContent = '😴 Server is taking a quick nap... reconnecting!';
    setStatus(false, 'Connecting...');

    try {
      if (ws) {
        manualDisconnect = true;
        try { ws.close(); } catch {}
        manualDisconnect = false;
      }
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      reconnectAttempts = 0;
      setStatus(true, 'Online!');
      // Always re-send HELLO with saved localStorage identity so server restores us!
      ws.send(
        JSON.stringify({
          type: 'HELLO',
          serial: mySerial,
          token: myToken,
          name: myName,
          roomCode: savedRoomCode
        })
      );
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof msg.serverNow === 'number') {
        serverOffset = msg.serverNow - Date.now();
      }
      handleServerMessage(msg);
    };

    ws.onclose = () => {
      setStatus(false, 'Reconnecting...');
      if (!manualDisconnect) scheduleReconnect();
    };

    ws.onerror = () => {
      try { ws.close(); } catch {}
    };
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectAttempts += 1;
    const delay = Math.min(5000, 800 * Math.pow(1.4, Math.min(reconnectAttempts, 5)));
    reconnectTimer = setTimeout(connect, delay);
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'WELCOME':
        mySerial = msg.serial;
        myToken = msg.token;
        localStorage.setItem(STORE.serial, mySerial);
        localStorage.setItem(STORE.token, myToken);
        if (msg.name && !myName) {
          myName = msg.name;
          localStorage.setItem(STORE.name, myName);
        }
        updateIdentityUI();
        setStatus(true, `Online`);
        if (msg.isNew) {
          showToast(`🎉 Welcome! Your Friend Code is #${mySerial}. Tap your name button to pick a nickname!`, 'success', 8000);
          setTimeout(() => {
            if (!myName) {
              el('input-name').value = '';
              openModal('modal-name');
            }
          }, 500);
        }
        break;

      case 'SERVER_STATS':
        if (connected) {
          el('status-text').textContent = `${msg.onlineCount} online`;
        }
        break;

      case 'NAME_UPDATED':
        myName = msg.name || '';
        localStorage.setItem(STORE.name, myName);
        updateIdentityUI();
        showToast(myName ? `🌟 Awesome! You are now known as ${myName}!` : `Name cleared. Showing #${mySerial}.`, 'success', 5500);
        break;

      case 'NOTICE':
        showToast(msg.message, msg.level || 'info', msg.ttl || 6500);
        if (msg.level === 'success') sfx.pop();
        break;

      case 'INCOMING_INVITE':
        showInviteBanner(msg.invite);
        break;

      case 'ROOM_STATE':
        activeRoom = msg.room;
        savedRoomCode = activeRoom.code;
        localStorage.setItem(STORE.roomCode, savedRoomCode);
        showScreen('room');
        renderRoom();
        break;

      case 'ROOM_CLEARED':
        activeRoom = null;
        savedRoomCode = '';
        localStorage.removeItem(STORE.roomCode);
        myCurrentPick = null;
        showScreen('home');
        break;

      case 'KICKED':
        activeRoom = null;
        savedRoomCode = '';
        localStorage.removeItem(STORE.roomCode);
        myCurrentPick = null;
        showScreen('home');
        showToast(msg.message, 'error', msg.ttl || 8000);
        sfx.lose();
        break;

      case 'ERROR':
        showToast(msg.message, 'error', 6500);
        break;
    }
  }

  // =========================================================
  // INVITE BANNER
  // =========================================================
  function showInviteBanner(invite) {
    currentInvite = invite;
    el('invite-title').textContent = `💌 ${invite.fromName} invited you to play!`;
    el('invite-sub').textContent = invite.roomCode
      ? `Tap Accept to join Room ${invite.roomCode}!`
      : 'A room with a code will be created when you tap Accept!';
    el('invite-banner').classList.remove('hidden');
    sfx.invite();
  }

  function hideInviteBanner() {
    currentInvite = null;
    el('invite-banner').classList.add('hidden');
  }

  el('btn-invite-accept').addEventListener('click', () => {
    if (!currentInvite) return;
    send({ type: 'RESPOND_INVITE', inviteId: currentInvite.id, accept: true });
    hideInviteBanner();
  });

  el('btn-invite-decline').addEventListener('click', () => {
    if (!currentInvite) return;
    send({ type: 'RESPOND_INVITE', inviteId: currentInvite.id, accept: false });
    hideInviteBanner();
  });

  // =========================================================
  // MULTIPLAYER ROOM RENDER
  // =========================================================
  function renderRoom() {
    const room = activeRoom;
    if (!room) return;

    const amLeader = room.leaderSerial === mySerial;
    const youPlayer = room.players.find((p) => p.isYou);

    el('room-code-text').textContent = room.code;
    el('room-count-text').textContent = `${room.players.length}/${room.maxPlayers} Players`;
    el('room-round-text').textContent = `Round ${room.round || 0}`;

    // Only leader can invite into existing room when under max 4
    el('btn-room-add').classList.toggle('hidden', !amLeader || room.players.length >= room.maxPlayers);

    // Render 4 cozy player slots
    const seatsEl = el('room-seats');
    seatsEl.innerHTML = '';

    for (let i = 0; i < room.maxPlayers; i++) {
      const p = room.players[i];
      const div = document.createElement('div');
      if (!p) {
        div.className = 'seat';
        const plus = document.createElement('div');
        plus.style.fontSize = '2rem';
        plus.textContent = '🪑';
        const lbl = document.createElement('div');
        lbl.className = 'seat-status';
        lbl.textContent = 'Empty Seat';
        div.appendChild(plus);
        div.appendChild(lbl);
        seatsEl.appendChild(div);
        continue;
      }

      const isWinner = room.phase === 'results' && room.lastResult && room.lastResult.winnerSerials.includes(p.serial);
      div.className = 'seat occupied';
      if (p.isYou) div.classList.add('active-you');
      if (isWinner) div.classList.add('winner');
      if (!p.connected) div.classList.add('offline-seat');

      if (p.isLeader) {
        const crown = document.createElement('div');
        crown.className = 'seat-crown';
        crown.textContent = '👑';
        div.appendChild(crown);
      }

      if (amLeader && !p.isYou) {
        const kick = document.createElement('button');
        kick.className = 'kick-btn';
        kick.title = `Remove ${p.displayName}`;
        kick.textContent = '✖';
        kick.onclick = () => {
          send({ type: 'KICK_PLAYER', targetSerial: p.serial });
        };
        div.appendChild(kick);
      }

      const nameDiv = document.createElement('div');
      nameDiv.className = 'seat-name';
      nameDiv.textContent = p.displayName + (p.isYou ? ' (You)' : '');
      div.appendChild(nameDiv);

      const moveDiv = document.createElement('div');
      moveDiv.className = 'seat-move';
      if (room.phase === 'results') {
        moveDiv.textContent = MOVE_EMOJI[p.choice] || '⏰';
      } else if (room.phase === 'picking') {
        if (p.isYou && p.choice) moveDiv.textContent = MOVE_EMOJI[p.choice];
        else if (p.lockedIn) moveDiv.textContent = '✅';
        else moveDiv.textContent = '🤔';
      } else if (room.phase === 'countdown') {
        moveDiv.textContent = '⏳';
      } else {
        moveDiv.textContent = p.connected ? '😊' : '😴';
      }
      div.appendChild(moveDiv);

      const stars = document.createElement('div');
      stars.className = 'seat-stars';
      stars.textContent = `⭐ ${p.score}`;
      div.appendChild(stars);

      const status = document.createElement('div');
      status.className = 'seat-status';
      if (!p.connected) status.textContent = 'Reconnecting...';
      else if (room.phase === 'picking') status.textContent = p.lockedIn ? 'Ready!' : 'Thinking...';
      else if (room.phase === 'results' && isWinner) status.textContent = 'Winner! 🎉';
      else if (room.phase === 'results' && p.choice === 'none') status.textContent = 'Time up!';
      else status.textContent = p.isLeader ? 'Leader' : 'Ready';
      div.appendChild(status);

      seatsEl.appendChild(div);
    }

    // Phase UI
    const headline = el('room-headline');
    const sub = el('room-sub');
    const picker = el('room-picker');
    const timerTrack = el('room-timer-track');
    const countdownNum = el('room-countdown-num');
    const startBtn = el('btn-room-start');
    const waitLeader = el('room-wait-leader');

    if (room.phase === 'lobby') {
      myCurrentPick = null;
      picker.classList.add('hidden');
      timerTrack.classList.add('hidden');
      countdownNum.classList.add('hidden');
      if (room.players.length < 2) {
        headline.textContent = 'Invite a friend to begin! 😊';
        sub.textContent = `Share Room Code ${room.code} or tap ➕ Invite.`;
      } else {
        headline.textContent = 'Everyone is ready! 🎉';
        sub.textContent = amLeader ? 'Tap Start Round when ready!' : 'Get ready for a 5-second match!';
      }
      startBtn.classList.toggle('hidden', !amLeader);
      startBtn.disabled = room.players.length < 2;
      startBtn.textContent = room.round > 0 ? 'Next Round! 🚀' : 'Start Round! 🚀';
      waitLeader.classList.toggle('hidden', amLeader);
    } else if (room.phase === 'countdown') {
      myCurrentPick = null;
      picker.classList.add('hidden');
      timerTrack.classList.remove('hidden');
      countdownNum.classList.remove('hidden');
      startBtn.classList.add('hidden');
      waitLeader.classList.add('hidden');
      headline.textContent = 'Get Ready! ✨';
      sub.textContent = 'Pick Rock, Paper, or Scissors next!';
    } else if (room.phase === 'picking') {
      picker.classList.remove('hidden');
      timerTrack.classList.remove('hidden');
      countdownNum.classList.remove('hidden');
      startBtn.classList.add('hidden');
      waitLeader.classList.add('hidden');
      const picked = youPlayer ? youPlayer.choice : myCurrentPick;
      headline.textContent = picked ? 'Nice pick! Waiting for friends... 😊' : 'Pick your move NOW! ⚡';
      sub.textContent = 'You have 5 seconds!';
      document.querySelectorAll('#room-picker .rps-btn').forEach((btn) => {
        btn.classList.toggle('selected', btn.dataset.choice === picked);
      });
    } else if (room.phase === 'results') {
      picker.classList.add('hidden');
      timerTrack.classList.remove('hidden');
      countdownNum.classList.add('hidden');
      startBtn.classList.add('hidden');
      waitLeader.classList.add('hidden');
      const res = room.lastResult;
      if (res) {
        headline.textContent = res.headline;
        sub.textContent = res.explanation;
        if (lastCelebratedRound !== res.round) {
          lastCelebratedRound = res.round;
          if (res.winnerSerials.includes(mySerial)) {
            sfx.win();
            launchConfetti();
          } else if (res.winnerSerials.length === 0) {
            sfx.tie();
          } else {
            sfx.lose();
          }
        }
      }
    }
  }

  // Multiplayer picker buttons
  document.querySelectorAll('#room-picker .rps-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!activeRoom || activeRoom.phase !== 'picking') return;
      const choice = btn.dataset.choice;
      myCurrentPick = choice;
      sfx.pop();
      document.querySelectorAll('#room-picker .rps-btn').forEach((b) => {
        b.classList.toggle('selected', b.dataset.choice === choice);
      });
      send({ type: 'MAKE_CHOICE', choice });
    });
  });

  // =========================================================
  // VS COMPUTER MODE (OFFLINE-SAFE!)
  // =========================================================
  function updateCpuScoreUI() {
    el('cpu-you-score').textContent = cpuScores.you;
    el('cpu-bot-score').textContent = cpuScores.cpu;
    el('cpu-score-pill').textContent = `⭐ ${cpuScores.you} - ${cpuScores.cpu}`;
  }

  function startCpuRound() {
    cpuPhase = 'countdown';
    cpuPhaseEndsAt = Date.now() + 2500;
    cpuChoice = null;
    cpuBotChoice = null;
    el('cpu-you-move').textContent = '⏳';
    el('cpu-bot-move').textContent = '⏳';
    el('cpu-headline').textContent = 'Get Ready! 🤖';
    el('cpu-sub').textContent = 'Robo-Bot is warming up...';
    el('cpu-picker').classList.add('hidden');
    el('cpu-timer-track').classList.remove('hidden');
    el('cpu-countdown-num').classList.remove('hidden');
    el('btn-cpu-start').classList.add('hidden');
    document.querySelectorAll('#cpu-picker .rps-btn').forEach((b) => b.classList.remove('selected'));
    sfx.pop();
  }

  function startCpuPicking() {
    cpuPhase = 'picking';
    cpuPhaseEndsAt = Date.now() + 5000;
    el('cpu-you-move').textContent = '🤔';
    el('cpu-bot-move').textContent = '🤔';
    el('cpu-headline').textContent = 'Pick your move NOW! ⚡';
    el('cpu-sub').textContent = 'You have 5 seconds!';
    el('cpu-picker').classList.remove('hidden');
  }

  function resolveCpuRound() {
    cpuPhase = 'results';
    cpuPhaseEndsAt = Date.now() + 6000; // 6-second result TTL!
    const choices = ['rock', 'paper', 'scissors'];
    cpuBotChoice = choices[Math.floor(Math.random() * 3)];

    el('cpu-picker').classList.add('hidden');
    el('cpu-countdown-num').classList.add('hidden');
    el('cpu-you-move').textContent = cpuChoice ? MOVE_EMOJI[cpuChoice] : '⏰';
    el('cpu-bot-move').textContent = MOVE_EMOJI[cpuBotChoice];

    const youLabel = myName || 'You';
    if (!cpuChoice) {
      cpuScores.cpu += 1;
      el('cpu-headline').textContent = '⏰ Time Up! Robo-Bot Wins!';
      el('cpu-sub').textContent = 'Tap faster before the 5-second timer ends!';
      sfx.lose();
    } else if (cpuChoice === cpuBotChoice) {
      el('cpu-headline').textContent = '🤝 It’s a Tie!';
      el('cpu-sub').textContent = `You both picked ${MOVE_LABEL[cpuChoice]}!`;
      sfx.tie();
    } else if (BEATS[cpuChoice] === cpuBotChoice) {
      cpuScores.you += 1;
      el('cpu-headline').textContent = `🎉 ${youLabel} Wins!`;
      el('cpu-sub').textContent = `${MOVE_LABEL[cpuChoice]} beats ${MOVE_LABEL[cpuBotChoice]}!`;
      sfx.win();
      launchConfetti();
    } else {
      cpuScores.cpu += 1;
      el('cpu-headline').textContent = '🤖 Robo-Bot Wins!';
      el('cpu-sub').textContent = `${MOVE_LABEL[cpuBotChoice]} beats ${MOVE_LABEL[cpuChoice]}!`;
      sfx.lose();
    }

    localStorage.setItem(STORE.cpuScore, JSON.stringify(cpuScores));
    updateCpuScoreUI();
  }

  document.querySelectorAll('#cpu-picker .rps-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (cpuPhase !== 'picking') return;
      cpuChoice = btn.dataset.cpuChoice;
      el('cpu-you-move').textContent = MOVE_EMOJI[cpuChoice];
      sfx.pop();
      resolveCpuRound();
    });
  });

  // =========================================================
  // SMOOTH TIMER LOOP (100ms)
  // =========================================================
  let lastBeepSec = -1;
  setInterval(() => {
    const nowServer = Date.now() + serverOffset;

    // Invite countdown bar
    if (currentInvite) {
      const rem = currentInvite.expiresAt - nowServer;
      if (rem <= 0) {
        hideInviteBanner();
      } else {
        el('invite-timer-fill').style.width = `${Math.max(0, Math.min(100, (rem / 25000) * 100))}%`;
      }
    }

    // Multiplayer room timer bar
    if (activeRoom && screens.room.classList.contains('active')) {
      const phase = activeRoom.phase;
      if (phase === 'countdown' || phase === 'picking' || phase === 'results') {
        const total = phase === 'countdown' ? 3000 : phase === 'picking' ? 5000 : 6000;
        const rem = Math.max(0, activeRoom.phaseEndsAt - nowServer);
        el('room-timer-fill').style.width = `${Math.min(100, (rem / total) * 100)}%`;

        if (phase === 'countdown' || phase === 'picking') {
          const sec = Math.max(0, Math.ceil(rem / 1000));
          el('room-countdown-num').textContent = sec > 0 ? String(sec) : 'Go!';
          if (sec !== lastBeepSec && sec >= 1 && sec <= 3) {
            lastBeepSec = sec;
            sfx.tick();
          }
        }
      }
    }

    // VS Computer local timer
    if (screens.cpu.classList.contains('active') && cpuPhase !== 'lobby') {
      const rem = Math.max(0, cpuPhaseEndsAt - Date.now());
      const total = cpuPhase === 'countdown' ? 2500 : cpuPhase === 'picking' ? 5000 : 6000;
      el('cpu-timer-fill').style.width = `${Math.min(100, (rem / total) * 100)}%`;

      if (cpuPhase === 'countdown' || cpuPhase === 'picking') {
        const sec = Math.max(0, Math.ceil(rem / 1000));
        el('cpu-countdown-num').textContent = sec > 0 ? String(sec) : 'Go!';
      }

      if (rem <= 0) {
        if (cpuPhase === 'countdown') startCpuPicking();
        else if (cpuPhase === 'picking') resolveCpuRound();
        else if (cpuPhase === 'results') {
          cpuPhase = 'lobby';
          el('cpu-timer-track').classList.add('hidden');
          el('cpu-countdown-num').classList.add('hidden');
          el('btn-cpu-start').classList.remove('hidden');
          el('btn-cpu-start').textContent = 'Play Again! 🚀';
        }
      }
    }
  }, 100);

  // =========================================================
  // BUTTON EVENTS
  // =========================================================
  el('btn-home').addEventListener('click', () => {
    if (activeRoom) {
      showScreen('room');
    } else {
      showScreen('home');
    }
  });

  el('btn-sound').addEventListener('click', () => {
    soundOn = !soundOn;
    localStorage.setItem(STORE.sound, soundOn ? 'on' : 'off');
    el('btn-sound').textContent = soundOn ? '🔊' : '🔇';
    if (soundOn) sfx.pop();
  });

  el('btn-profile').addEventListener('click', () => {
    el('input-name').value = myName;
    openModal('modal-name');
    setTimeout(() => el('input-name').focus(), 80);
  });

  el('btn-save-name').addEventListener('click', () => {
    const val = el('input-name').value.trim().slice(0, 16);
    myName = val;
    localStorage.setItem(STORE.name, myName);
    updateIdentityUI();
    closeModal('modal-name');
    if (connected) {
      send({ type: 'SET_NAME', name: myName });
    } else {
      showToast(myName ? `Saved name: ${myName}!` : 'Name cleared!', 'success', 4500);
    }
  });

  el('btn-server-settings').addEventListener('click', () => {
    el('input-server-url').value = getServerUrl();
    openModal('modal-server');
  });

  el('btn-save-server').addEventListener('click', () => {
    const url = el('input-server-url').value.trim();
    if (!url || (!url.startsWith('ws://') && !url.startsWith('wss://'))) {
      showToast('URL must start with ws:// or wss://', 'error', 6000);
      return;
    }
    localStorage.setItem(STORE.serverUrl, url);
    closeModal('modal-server');
    showToast('Connecting to new server...', 'info', 4000);
    connect();
  });

  el('btn-reset-server').addEventListener('click', () => {
    localStorage.removeItem(STORE.serverUrl);
    el('input-server-url').value = getDefaultServerUrl();
    closeModal('modal-server');
    connect();
  });

  el('btn-vs-cpu').addEventListener('click', () => {
    updateCpuScoreUI();
    updateIdentityUI();
    cpuPhase = 'lobby';
    el('cpu-timer-track').classList.add('hidden');
    el('cpu-countdown-num').classList.add('hidden');
    el('cpu-picker').classList.add('hidden');
    el('btn-cpu-start').classList.remove('hidden');
    el('btn-cpu-start').textContent = 'Play Round! 🚀';
    el('cpu-headline').textContent = 'Ready to play?';
    el('cpu-sub').textContent = 'Tap Play Round to start a 5-second match!';
    el('cpu-you-move').textContent = '❓';
    el('cpu-bot-move').textContent = '❓';
    showScreen('cpu');
  });

  el('btn-cpu-back').addEventListener('click', () => {
    cpuPhase = 'lobby';
    showScreen('home');
  });

  el('btn-cpu-start').addEventListener('click', startCpuRound);

  el('btn-open-add').addEventListener('click', () => {
    el('input-friend-serial').value = '';
    openModal('modal-add');
    setTimeout(() => el('input-friend-serial').focus(), 80);
  });

  el('btn-room-add').addEventListener('click', () => {
    el('input-friend-serial').value = '';
    openModal('modal-add');
    setTimeout(() => el('input-friend-serial').focus(), 80);
  });

  el('btn-send-invite').addEventListener('click', () => {
    const target = el('input-friend-serial').value.trim();
    if (!target) {
      showToast('Type your friend’s number first (like 0005)!', 'error', 5000);
      return;
    }
    if (send({ type: 'SEND_INVITE', targetSerial: target })) {
      closeModal('modal-add');
    }
  });

  el('btn-create-room').addEventListener('click', () => {
    send({ type: 'CREATE_ROOM' });
  });

  el('btn-open-join').addEventListener('click', () => {
    el('input-room-code').value = '';
    openModal('modal-join');
    setTimeout(() => el('input-room-code').focus(), 80);
  });

  el('btn-join-room').addEventListener('click', () => {
    const code = el('input-room-code').value.trim().toUpperCase();
    if (!code) {
      showToast('Type a room code first!', 'error', 5000);
      return;
    }
    if (send({ type: 'JOIN_ROOM', code })) {
      closeModal('modal-join');
    }
  });

  el('btn-copy-code').addEventListener('click', async () => {
    if (!activeRoom) return;
    try {
      await navigator.clipboard.writeText(activeRoom.code);
      showToast(`📋 Copied Room Code: ${activeRoom.code}`, 'success', 4000);
    } catch {
      showToast(`Room Code: ${activeRoom.code}`, 'info', 5000);
    }
  });

  el('btn-room-start').addEventListener('click', () => {
    send({ type: 'START_ROUND' });
  });

  el('btn-room-leave').addEventListener('click', () => {
    send({ type: 'LEAVE_ROOM' });
  });

  // Enter-key shortcuts in modals
  el('input-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') el('btn-save-name').click(); });
  el('input-friend-serial').addEventListener('keydown', (e) => { if (e.key === 'Enter') el('btn-send-invite').click(); });
  el('input-room-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') el('btn-join-room').click(); });

  // =========================================================
  // BOOT
  // =========================================================
  el('btn-sound').textContent = soundOn ? '🔊' : '🔇';
  updateIdentityUI();
  updateCpuScoreUI();
  connect();
})();
