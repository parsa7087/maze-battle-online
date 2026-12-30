/* Maze Battle Stage 72 — online client bridge.
 * The core game remains client-rendered. Cloudflare Durable Objects only
 * coordinate rooms and relay small input/state packets between two players.
 */
(() => {
  'use strict';

  const $id = (id) => document.getElementById(id);
  const LS_SERVER = 'mazeBattleOnlineServer';
  const DEFAULT_SERVER = (location.protocol === 'https:' || location.protocol === 'http:') ? location.origin : '';
  const NET = {
    active: false,
    connected: false,
    slot: -1,
    room: '',
    token: '',
    code: '',
    ws: null,
    profiles: [null, null],
    peerOnline: [false, false],
    gameStarted: false,
    selectionStarted: false,
    selectionReady: false,
    starting: false,
    startPending: false,
    resuming: false,
    restoring: false,
    nextShotId: 0,
    lastPongAt: 0,
    coreStart: null,
    coreNextRound: null,
    initSent: false,
    applyingRemote: false,
    suppressAction: false,
    allowRoundAdvance: false,
    intentionalClose: false,
    reconnects: 0,
    ping: null,
    pingAt: 0,
    lastInput: '',
    lastInputAt: 0,
    rngState: 1,
    roundSeed: 1,
    rngDepth: 0,
    updateAccumulator: 0,
    lastSnapshotAt: 0,
    snapshotTimer: 0,
    poseTimer: 0,
    inputTimer: 0,
    pingTimer: 0,
    profile: null,
    moveTimer: 0,
    moveSeq: 0,
    lastMoveSeq: 0,
    lastMoveInput: '',
    lastMoveSentAt: 0,
    moveRtt: 0,
    predictionAgeMs: 0,
  };

  const pendingMoveTimes = new Map();
  const offlineP0 = P[0];
  const status = (text) => {
    const out = $id('onMsg');
    if (out) out.textContent = text;
  };

  function showNetBadge(text, visible = true) {
    let badge = $id('netBadge');
    if (!badge) {
      if (!visible) return;
      badge = document.createElement('div');
      badge.id = 'netBadge';
      badge.setAttribute('role', 'status');
      badge.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top, 0px) + 4px);left:50%;transform:translateX(-50%);z-index:60;pointer-events:none;padding:2px 10px;border-radius:999px;background:rgba(10,14,28,.75);color:#fff;font:12px Tahoma,sans-serif;direction:rtl;white-space:nowrap';
      document.body.append(badge);
    }
    badge.textContent = text;
    badge.hidden = !visible;
  }

  // Optional diagnostics: append ?netdebug=1 to the game URL.
  const DEBUG = typeof location !== 'undefined' && new URLSearchParams(location.search).has('netdebug');
  function startNetDebug() {
    if (!DEBUG) return;
    const box = document.createElement('pre');
    box.id = 'netDebug';
    box.style.cssText = 'position:fixed;left:4px;bottom:4px;z-index:99;pointer-events:none;margin:0;padding:6px;background:rgba(0,0,0,.7);color:#7f7;font:11px monospace;direction:ltr';
    document.body.append(box);
    let last = performance.now(), times = [];
    const frame = (time) => { times.push(time - last); last = time; requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    const avg = (key, count) => Number((stats[key] / Math.max(1, count)).toFixed(1));
    setInterval(() => {
      const sorted = times.filter(Number.isFinite).slice().sort((x, y) => x - y);
      const sum = sorted.reduce((x, y) => x + y, 0);
      const p95 = sorted[Math.min(Math.max(0, sorted.length - 1), Math.floor(sorted.length * 0.95))] || 0;
      const frameAvg = sum / Math.max(1, sorted.length);
      const calls = typeof ren !== 'undefined' ? ren.info.render.calls : '-';
      const audioContext = typeof ac !== 'undefined' && ac ? ac : null;
      const audioBaseSupported = Number.isFinite(audioContext?.baseLatency);
      const audioOutputSupported = Number.isFinite(audioContext?.outputLatency);
      const diag = {
        fps: sorted.length * 1000 / (sum || 1), frameAvg, frameP95: p95, frameMax: sorted[sorted.length - 1] || 0,
        slow: sorted.filter((x) => x > 25).length, updateMs: avg('updateMs', stats.updates), drawMs: avg('drawMs', stats.draws),
        parseMs: avg('parseMs', stats.messages), applyMs: stats.applyMs, messages: stats.messages, snapshot: stats.snapshot,
        pose: stats.pose, superseded: stats.superseded, stale: stats.stale, rtt: Number(NET.rtt) || 0,
        moveRtt: Number(NET.moveRtt) || 0, predictionAgeMs: Number(NET.predictionAgeMs) || 0,
        audioRunning: audioContext?.state === 'running',
        audioBaseSupported,
        audioBaseMs: audioBaseSupported ? audioContext.baseLatency * 1000 : 0,
        audioOutputSupported,
        audioOutputMs: audioOutputSupported ? audioContext.outputLatency * 1000 : 0,
        jitter: networkJitter, bufferMs: Math.max(timelines[0].delay, timelines[1].delay), prediction: NET.slot === 1 && predictOn,
      };
      if (NET.active && NET.connected) send({ type: 'diagnostics', data: diag });
      const peer = remoteDiagnostics;
      const peerFresh = !!peer && Date.now() - peer.receivedAt < 3000;
      const role = NET.slot === 0 ? 'HOST' : 'GUEST';
      const peerLine = peerFresh
        ? 'PEER ' + (peer.slot === 0 ? 'HOST' : 'GUEST') + ' fps ' + Number(peer.fps).toFixed(0) + ' avg ' + Number(peer.frameAvg).toFixed(1) + ' p95 ' + Number(peer.frameP95).toFixed(1)
        : 'PEER fps -- (no recent telemetry)';
      const audioLine = 'AUDIO ' + (diag.audioRunning ? 'running' : 'suspended/unavailable')
        + ' base ' + (diag.audioBaseSupported ? diag.audioBaseMs.toFixed(1) + 'ms' : 'n/a')
        + ' output ' + (diag.audioOutputSupported ? diag.audioOutputMs.toFixed(1) + 'ms' : 'n/a');
      const peerAudioLine = peerFresh
        ? 'PEER AUDIO ' + (peer.audioRunning ? 'running' : 'suspended')
          + ' base ' + (peer.audioBaseSupported ? Number(peer.audioBaseMs).toFixed(1) + 'ms' : 'n/a')
          + ' output ' + (peer.audioOutputSupported ? Number(peer.audioOutputMs).toFixed(1) + 'ms' : 'n/a')
        : 'PEER AUDIO --';
      box.textContent = [
        role + ' fps ' + diag.fps.toFixed(0),
        peerLine,
        audioLine,
        peerAudioLine,
        'frame avg ' + diag.frameAvg.toFixed(1) + ' p95 ' + diag.frameP95.toFixed(1) + ' max ' + diag.frameMax.toFixed(1) + 'ms',
        'slow(>25ms) ' + diag.slow,
        'update ' + diag.updateMs.toFixed(1) + ' draw ' + diag.drawMs.toFixed(1) + 'ms calls ' + calls,
        'parse ' + diag.parseMs.toFixed(1) + ' apply max ' + diag.applyMs.toFixed(1) + 'ms',
        'snap/s ' + diag.snapshot + ' pose/s ' + diag.pose + ' superseded ' + diag.superseded + ' stale ' + diag.stale,
        'RTT ' + (diag.rtt ? diag.rtt.toFixed(0) : '-') + 'ms move→pose ' + (diag.moveRtt ? diag.moveRtt.toFixed(0) : '-') + 'ms',
        'predicted state age~ ' + diag.predictionAgeMs.toFixed(1) + 'ms',
        'jitter~ ' + diag.jitter.toFixed(1) + 'ms buffer ' + diag.bufferMs.toFixed(0) + 'ms',
        'prediction ' + (diag.prediction ? 'ON' : 'OFF'),
      ].join('\n');
      times = [];
      for (const key of Object.keys(stats)) stats[key] = 0;
    }, 1000);
  }

  function serverBase() {
    const field = $id('onServer');
    const raw = (field?.value || localStorage.getItem(LS_SERVER) || DEFAULT_SERVER).trim();
    if (!raw) throw new Error('آدرس سرور را وارد و ذخیره کن.');
    let url;
    try { url = new URL(raw); } catch { throw new Error('آدرس سرور معتبر نیست.'); }
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('آدرس سرور باید با https:// شروع شود.');
    if (url.protocol === 'http:' && location.protocol === 'https:') throw new Error('برای بازی روی صفحهٔ امن، سرور هم باید HTTPS باشد.');
    return url.origin.replace(/\/$/, '');
  }

  function setServerField() {
    const field = $id('onServer');
    if (!field) return;
    field.value = localStorage.getItem(LS_SERVER) || DEFAULT_SERVER;
  }

  function saveServer() {
    try {
      const base = serverBase();
      localStorage.setItem(LS_SERVER, base);
      status('نشانی سرور ذخیره شد. حالا اتاق بساز یا با کد وارد شو.');
    } catch (error) {
      status(error.message || 'نشانی سرور ذخیره نشد.');
    }
  }

  function normalizeCode(value) {
    return String(value || '')
      .replace(/[۰-۹]/g, (c) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
      .replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
      .replace(/\D/g, '')
      .slice(0, 4);
  }

  async function postRoom(action, code = '') {
    const base = serverBase();
    const response = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, code }),
      cache: 'no-store',
    });
    let data;
    try { data = await response.json(); } catch { throw new Error(`پاسخ سرور قابل‌خواندن نیست (${response.status}).`); }
    if (!response.ok || !data.ok) {
      const messages = {
        ROOM_NOT_FOUND: 'اتاقی با این کد پیدا نشد یا زمان آن تمام شده است.',
        ROOM_FULL: 'این اتاق دو بازیکن دارد و ظرفیتش تکمیل است.',
        RATE_LIMITED: 'درخواست‌های زیادی فرستاده شد؛ کمی بعد دوباره امتحان کن.',
        ROOM_UNAVAILABLE: 'این اتاق دیگر در دسترس نیست.',
      };
      throw new Error(messages[data.error] || `ساخت/ورود به اتاق ناموفق بود (${data.error || response.status}).`);
    }
    NET.room = data.room;
    NET.token = data.token;
    NET.code = data.code;
    NET.slot = data.slot;
    sessionStorage.setItem('mazeBattleLastRoom', JSON.stringify({ room: data.room, token: data.token, slot: data.slot, code: data.code }));
    return data;
  }

  function send(packet) {
    if (!NET.ws || NET.ws.readyState !== WebSocket.OPEN) return false;
    try { NET.ws.send(JSON.stringify(packet)); return true; } catch { return false; }
  }

  function cleanConfig(source) {
    const allowed = ['h', 'm', 'w', 'r', 't', 'k', 's', 'l'];
    const out = {};
    for (const key of allowed) {
      const value = Number(source?.[key]);
      if (Number.isFinite(value)) out[key] = value;
    }
    return out;
  }

  function makeProfile() {
    return {
      tank: Number.isInteger(pick?.[0]) ? pick[0] : 0,
      cfg: cleanConfig(cfg),
    };
  }

  function showCode(code) {
    const tiles = $id('onTiles');
    const input = $id('onCode');
    if (input) input.value = '';
    if (tiles) {
      tiles.classList.add('ro');
      [...tiles.querySelectorAll('b')].forEach((b, i) => {
        b.textContent = code[i] || '–';
        b.classList.toggle('on', !!code[i]);
      });
    }
  }

  function connectSocket() {
    const base = serverBase();
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const url = `${wsBase}/ws?room=${encodeURIComponent(NET.room)}&token=${encodeURIComponent(NET.token)}`;
    NET.intentionalClose = false;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      NET.ws = socket;
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { socket.close(); } catch {}
          reject(new Error('اتصال به سرور بیش از حد طول کشید.'));
        }
      }, 12000);

      socket.onopen = () => {
        if (NET.ws !== socket) return;
        NET.connected = true;
        NET.lastPongAt = Date.now();
        NET.reconnects = 0;
        if (!settled) { settled = true; clearTimeout(timeout); resolve(true); }
        if (NET.profile) send({ type: 'profile', profile: NET.profile });
        send({ type: 'ping', echo: Date.now() });
        status(NET.slot === 0 ? `اتاق ${NET.code} ساخته شد؛ منتظر بازیکن دوم…` : `به اتاق ${NET.code} وصل شدی؛ منتظر شروع مسابقه…`);
        startTimers();
      };

      socket.onmessage = (event) => {
        if (NET.ws !== socket) return;
        let packet;
        const parseStart = performance.now();
        stats.chars += typeof event.data === 'string' ? event.data.length : 0;
        try { packet = JSON.parse(event.data); } catch { return; }
        stats.parseMs += performance.now() - parseStart;
        stats.messages++;
        onPacket(packet);
      };

      socket.onerror = () => {
        if (NET.ws !== socket) return;
        if (!settled) { settled = true; clearTimeout(timeout); reject(new Error('ارتباط با سرور برقرار نشد.')); }
      };

      socket.onclose = () => {
        if (NET.ws !== socket) return;
        NET.connected = false;
        stopTimers();
        if (NET.intentionalClose) return;
        if (!settled) { settled = true; clearTimeout(timeout); reject(new Error('اتصال سرور بسته شد.')); }
        NET.startPending = false;
        if (NET.active) {
          NET.resuming = true;
          try { pause(true); } catch {}
          showNetBadge('اتصال قطع شد · تلاش برای اتصال دوباره…');
          status('اتصال قطع شد؛ در حال تلاش برای اتصال دوباره…');
        } else {
          status('ارتباط با سرور قطع شد.');
        }
        if (NET.reconnects < 8) {
          const wait = Math.min(15000, 700 * (2 ** NET.reconnects++));
          setTimeout(() => {
            if (NET.intentionalClose || !NET.room || !NET.token) return;
            connectSocket().then(() => {
              if (NET.active && NET.slot === 0) sendSnapshot();
              if (NET.active) { try { pause(false); } catch {} }
            }).catch(() => {});
          }, wait);
        }
      };
    });
  }

  function onPacket(packet) {
    observeNetworkTiming(packet);
    if (packet.type !== 'snapshot' && packet.type !== 'pose' && packet.type !== 'pong') flushState();
    if (packet.type === 'welcome') {
      if (Number(packet.slot) !== NET.slot) return;
      if (Number(packet.protocol) !== 5) {
        NET.connected = false;
        NET.intentionalClose = true;
        stopTimers();
        const go = $id('onGo');
        if (go) {
          go.disabled = false;
          go.textContent = $id('onJoinTab')?.getAttribute('aria-selected') === 'true' ? 'ورود به اتاق' : 'ساخت اتاق';
        }
        status('نسخهٔ بازی و سرور هماهنگ نیستند؛ فایل‌های بازی و سرور را با هم به‌روزرسانی کن.');
        try { NET.ws?.close(4002, 'protocol mismatch'); } catch {}
        return;
      }
      NET.connected = true;
      return;
    }
    if (packet.type === 'pong') {
      NET.ping = Math.max(0, Date.now() - Number(packet.echo || Date.now()));
      const suffix = `پینگ ${NET.ping}ms`;
      NET.rtt = NET.rtt ? NET.rtt + (NET.ping - NET.rtt) * 0.2 : NET.ping;
      NET.lastPongAt = Date.now();
      if (NET.active) showNetBadge(`آنلاین · ${suffix}`);
      if (!NET.gameStarted) status((NET.slot === 0 ? `اتاق ${NET.code} ساخته شد؛ منتظر حریف…` : `به اتاق ${NET.code} وصل شدی؛ منتظر شروع…`) + ` · ${suffix}`);
      return;
    }
    if (packet.type === 'presence') {
      const peer = Number(packet.slot);
      if (peer !== 0 && peer !== 1) return;
      NET.peerOnline[peer] = packet.online === true;
      if (peer !== NET.slot && !packet.online && NET.active) {
        NET.applyingRemote = true;
        try { pause(true); } finally { NET.applyingRemote = false; }
        showNetBadge('حریف قطع شد · منتظر اتصال مجدد');
        status('ارتباط حریف قطع شد؛ مسابقه تا اتصال دوباره متوقف شد.');
      } else if (peer !== NET.slot && !packet.online && !NET.gameStarted) {
        status('حریف هنوز متصل نیست؛ مسابقه پس از اتصال هر دو نفر شروع می‌شود.');
      } else if (peer !== NET.slot && packet.online && NET.active) {
        if (NET.slot === 0) sendSnapshot();
        NET.applyingRemote = true;
        try { pause(false); } finally { NET.applyingRemote = false; }
        showNetBadge(NET.ping == null ? 'آنلاین · متصل' : `آنلاین · پینگ ${NET.ping}ms`);
      } else if (peer !== NET.slot && packet.online && !NET.gameStarted) {
        status('هر دو بازیکن متصل شدند؛ اکنون تانک خودت را انتخاب کن.');
        maybeEnterGarage();
      }
      return;
    }
    if (packet.type === 'diagnostics') {
      const from = Number(packet.senderSlot);
      if (NET.active && (from === 0 || from === 1) && from !== NET.slot && packet.data && typeof packet.data === 'object') {
        remoteDiagnostics = { ...packet.data, slot: from, receivedAt: Date.now() };
      }
      return;
    }
    if (packet.type === 'profile') {
      const from = Number(packet.senderSlot);
      if (from !== 0 && from !== 1) return;
      NET.profiles[from] = packet.profile;
      if (from === NET.slot) {
        NET.profile = packet.profile;
        if (NET.selectionStarted) restoreLobbyProfile();
      }
      if (from !== NET.slot && NET.slot === 0 && !$id('maps')?.hidden) {
        const ready = packet.profile?.ready === true && NET.peerOnline[1];
        const go = $id('maps')?.querySelector('.go');
        if (go) { go.disabled = !ready; go.textContent = ready ? 'شروع مسابقه' : 'منتظر آماده‌شدن حریف…'; }
        const count = $id('garage')?.querySelector('.count');
        if (count) count.textContent = ready ? 'حریف آماده است؛ میدان را انتخاب کن.' : 'حریف هنوز آماده نیست.';
      }
      return;
    }
    if (packet.type === 'gameStart') {
      if (!NET.gameStarted && (NET.slot === 1 || NET.startPending || NET.resuming)) beginGame(packet.payload);
      return;
    }
    if (packet.type === 'gameStartRejected') {
      NET.startPending = false;
      NET.selectionStarted = false;
      status(packet.reason === 'PEER_OFFLINE'
        ? 'حریف از اتاق خارج یا موقتاً قطع شده است؛ بعد از اتصال دوباره شروع کن.'
        : 'شروع مسابقه تأیید نشد؛ آماده‌بودن هر دو بازیکن را دوباره بررسی کن.');
      if (NET.peerOnline[1 - NET.slot]) maybeEnterGarage();
      else { $id('online').hidden = false; $id('menu').inert = true; }
      return;
    }
    if (packet.type === 'input') {
      const from = Number(packet.senderSlot);
      if ((from === 0 || from === 1) && from !== NET.slot && NET.active) applyInput(from, packet.data);
      return;
    }
    if (packet.type === 'move') {
      const from = Number(packet.senderSlot);
      if (from === 1 && NET.slot === 0 && NET.active) applyMoveInput(from, packet.data, packet.seq);
      return;
    }
    if (packet.type === 'action') {
      const from = Number(packet.senderSlot);
      if (from === 1 && NET.slot === 0 && NET.active) {
        NET.applyingRemote = true;
        try {
          if (packet.action === 'fire') fire(from, !!packet.heavy);
          else if (packet.action === 'special') special(from);
        } finally { NET.applyingRemote = false; }
      }
      return;
    }
    if (packet.type === 'snapshot') {
      if (NET.active && NET.slot === 1 && !NET.restoring) queueState(packet.data);
      else if (NET.active && (NET.slot === 1 || NET.resuming)) applySnapshot(packet.data);
      return;
    }
    if (packet.type === 'pose') {
      if (NET.active && NET.slot === 1 && Number(packet.senderSlot) === 0) { stats.pose++; applyPose(packet.data); }
      return;
    }
    if (packet.type === 'roundNext') {
      if (NET.active && NET.slot === 1 && Number.isInteger(packet.seed)) {
        NET.rngState = (packet.seed >>> 0) || 1;
        NET.allowRoundAdvance = true;
        resetGuestView();
        NET.hudKey = '';
        try { nextRound(); } catch { NET.allowRoundAdvance = false; }
      }
      return;
    }
    if (packet.type === 'pause') {
      if (NET.active && (packet.senderSlot !== NET.slot || NET.restoring)) {
        NET.applyingRemote = true;
        try { pause(!!packet.state); } finally { NET.applyingRemote = false; }
      }
      return;
    }
    if (packet.type === 'leave' || packet.type === 'closed') {
      const wasActive = NET.active;
      NET.applyingRemote = true;
      try {
        leaveOnline();
        if (wasActive || play) menu();
      } finally { NET.applyingRemote = false; }
      status(packet.type === 'closed' ? 'اتاق بسته شد؛ بازیکن دیگر خارج شده است.' : 'بازیکن دیگر از اتاق خارج شد.');
      return;
    }
  }

  function restoreLobbyProfile() {
    const profile = NET.profiles[NET.slot];
    if (!NET.selectionStarted || !profile) return;
    if (Number.isInteger(profile.tank)) pick[0] = Math.max(0, Math.min(14, profile.tank));
    if (profile.cfg && NET.slot === 0) Object.assign(cfg, cleanConfig(profile.cfg));
    if (profile.ready && G && Array.isArray(G.ready) && !G.ready[0]) {
      G.ready[0] = true;
      NET.selectionReady = true;
      card(0);
      openMaps();
    }
  }

  function maybeEnterGarage() {
    if (!NET.connected || NET.gameStarted || NET.selectionStarted || !NET.peerOnline[1 - NET.slot]) return;
    NET.selectionStarted = true;
    if (NET.slot === 1) P[0] = { ...P[1], k: [...P[1].k] };
    $id('online').hidden = true;
    $id('menu').inert = false;
    garage(1);
    restoreLobbyProfile();
    const count = $id('garage')?.querySelector('.count');
    if (count && !$id('maps')?.hidden) count.textContent = NET.slot === 1 ? 'آماده‌ای؛ منتظر شروع میزبان…' : 'حریف هنوز آماده نیست.';
  }

  function makeProfile(ready = false) {
    return {
      tank: Number.isInteger(pick?.[0]) ? Math.max(0, Math.min(14, pick[0])) : 0,
      cfg: cleanConfig(cfg),
      ready: ready === true,
    };
  }

  function publishProfile(ready) {
    NET.profile = makeProfile(ready);
    NET.profiles[NET.slot] = NET.profile;
    if (!send({ type: 'profile', profile: NET.profile })) {
      status('اتصال به سرور برقرار نیست؛ آماده‌بودن ثبت نشد.');
      return false;
    }
    return true;
  }

  function launchPayload() {
    if (!NET.profiles[0]?.ready || !NET.profiles[1]?.ready) return null;
    const seedBytes = crypto.getRandomValues(new Uint32Array(1));
    return {
      picks: [NET.profiles[0].tank, NET.profiles[1].tank],
      cfg: cleanConfig(cfg),
      seed: (seedBytes[0] || 1) >>> 0,
    };
  }

  function beginGame(payload) {
    if (NET.gameStarted || !payload || !Array.isArray(payload.picks) || payload.picks.length !== 2) return;
    NET.gameStarted = true;
    remoteDiagnostics = null;
    networkJitter = 0;
    for (const key of Object.keys(networkTiming)) delete networkTiming[key];
    NET.hudKey = '';
    resetGuestView();
    NET.startPending = false;
    NET.active = true;
    NET.selectionStarted = false;
    NET.selectionReady = false;
    NET.starting = true;
    NET.restoring = !!NET.resuming;
    NET.updateAccumulator = 0;
    NET.nextShotId = 0;
    NET.rngState = (Number(payload.seed) >>> 0) || 1;
    try {
      P[0] = offlineP0;
      pick = payload.picks.map((n) => Math.max(0, Math.min(14, Number(n) | 0)));
      Object.assign(cfg, cleanConfig(payload.cfg));
      if (typeof look === 'function') look();
      round_ = 0;
      bots = 0;
      C = 7; R = 7; W = C * S; H = R * S;
      paused = false;
      NET.lastInput = '';
      NET.lastInputAt = 0;
      NET.moveSeq = 0;
      NET.lastMoveSeq = 0;
      NET.lastMoveInput = '';
      NET.lastMoveSentAt = 0;
      NET.moveRtt = 0;
      pendingMoveTimes.clear();
      $id('online').hidden = true;
      $id('garage').hidden = true;
      $id('maps').hidden = true;
      $id('menu').inert = false;
      NET.coreStart(2);
      showNetBadge(NET.ping == null ? 'آنلاین · متصل' : `آنلاین · پینگ ${NET.ping}ms`);
      status('مسابقه آنلاین شروع شد.');
    } catch (error) {
      NET.active = false;
      NET.gameStarted = false;
      status(`شروع مسابقه ناموفق بود: ${error.message || 'خطای ناشناخته'}`);
    } finally {
      NET.starting = false;
    }
  }

  function randomGame() {
    let x = NET.rngState >>> 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    NET.rngState = x >>> 0;
    return NET.rngState / 4294967296;
  }

  function withGameRandom(fn) {
    if (!NET.active) return fn();
    const previous = Math.random;
    if (NET.rngDepth++ === 0) Math.random = randomGame;
    try { return fn(); }
    finally {
      NET.rngDepth--;
      if (NET.rngDepth === 0) Math.random = previous;
    }
  }

  function localInput() {
    const p = P[NET.slot];
    const j = J[NET.slot] || {};
    return {
      u: !!keys[p.k[0]], d: !!keys[p.k[1]], l: !!keys[p.k[2]], r: !!keys[p.k[3]],
      m: Number(j.m) || 0,
      a: Number(j.a) || 0,
      f: !!keys[p.k[4]] || !!j.f,
    };
  }

  function sendMoveInput(force = false) {
    if (!NET.active || !NET.connected || NET.slot !== 1) return false;
    const current = localInput();
    const data = { u: current.u, d: current.d, l: current.l, r: current.r, m: current.m, a: current.a };
    const encoded = JSON.stringify(data);
    if (!force && encoded === NET.lastMoveInput) return false;
    const seq = NET.moveSeq + 1;
    const sentAt = performance.now();
    if (!send({ type: 'move', seq, data })) return false;
    NET.moveSeq = seq;
    NET.lastMoveInput = encoded;
    NET.lastMoveSentAt = sentAt;
    pendingMoveTimes.set(seq, sentAt);
    while (pendingMoveTimes.size > 64) pendingMoveTimes.delete(pendingMoveTimes.keys().next().value);
    return true;
  }

  function scheduleMoveInput(force = false) {
    if (!NET.active || !NET.connected || NET.slot !== 1) return;
    if (force) {
      if (NET.moveTimer) clearTimeout(NET.moveTimer);
      NET.moveTimer = 0;
      sendMoveInput(true);
      return;
    }
    if (NET.moveTimer) return;
    const wait = Math.max(0, (1000 / 60) - (performance.now() - NET.lastMoveSentAt));
    if (!wait) { sendMoveInput(); return; }
    NET.moveTimer = setTimeout(() => {
      NET.moveTimer = 0;
      sendMoveInput();
    }, wait);
  }

  function applyInput(slot, data) {
    if (!data || !P[slot] || !J[slot]) return;
    const p = P[slot];
    keys[p.k[4]] = data.f ? 1 : 0;
    J[slot].f = data.f ? 1 : 0;
  }

  function applyMoveInput(slot, data, seq) {
    if (!data || !P[slot] || !J[slot]) return;
    if (Number.isSafeInteger(seq) && seq <= NET.lastMoveSeq) return;
    const p = P[slot];
    keys[p.k[0]] = data.u ? 1 : 0;
    keys[p.k[1]] = data.d ? 1 : 0;
    keys[p.k[2]] = data.l ? 1 : 0;
    keys[p.k[3]] = data.r ? 1 : 0;
    J[slot].m = Math.max(0, Math.min(1, Number(data.m) || 0));
    J[slot].a = Math.max(-Math.PI, Math.min(Math.PI, Number(data.a) || 0));
    if (Number.isSafeInteger(seq)) NET.lastMoveSeq = seq;
  }

  // Guest visual sync: interpolate timestamped host movement and predict only local movement.
  const inbox = { snapshot: null, frame: 0, rx: 0, seq: 0, targets: [null, null], confirmed: 0, last: 0 };
  const now = () => performance.now();
  const stats = { snapshot: 0, pose: 0, superseded: 0, stale: 0, applyMs: 0, chars: 0, messages: 0, parseMs: 0, updates: 0, updateMs: 0, draws: 0, drawMs: 0 };
  const networkTiming = Object.create(null);
  let networkJitter = 0;
  let remoteDiagnostics = null;

  function observeNetworkTiming(packet) {
    if (!packet || !['pose', 'snapshot', 'input'].includes(packet.type) || !Number.isFinite(packet.serverTime)) return;
    const received = now();
    const previous = networkTiming[packet.type];
    if (previous) {
      const variation = Math.abs((received - previous.received) - (packet.serverTime - previous.server));
      networkJitter += (Math.min(2000, variation) - networkJitter) * 0.125;
    }
    networkTiming[packet.type] = { received, server: packet.serverTime };
  }
  const timelines = [NetMotion.createTimeline(), NetMotion.createTimeline()];
  const predictor = NetMotion.createPredictor();
  const predictOn = typeof location === 'undefined' || new URLSearchParams(location.search).get('predict') !== '0';

  function queueState(data) {
    stats.snapshot++;
    if (inbox.snapshot) stats.superseded++;
    inbox.snapshot = data;
    inbox.seq = ++inbox.rx;
    if (!inbox.frame) inbox.frame = requestAnimationFrame(flushState);
  }

  function flushState() {
    if (inbox.frame) cancelAnimationFrame(inbox.frame);
    inbox.frame = 0;
    const snapshot = inbox.snapshot;
    inbox.snapshot = null;
    if (!snapshot || !NET.active) return;
    const started = now();
    applySnapshot(snapshot, inbox.seq);
    stats.applyMs = Math.max(stats.applyMs, now() - started);
  }

  function resetGuestView() {
    if (inbox.frame) cancelAnimationFrame(inbox.frame);
    Object.assign(inbox, { snapshot: null, frame: 0, targets: [null, null], confirmed: 0, last: 0 });
    timelines.forEach((line) => line.reset());
    predictor.reset();
    globalThis.GuestWorld?.reset();
    globalThis.GuestFx?.reset();
  }

  function setTarget(index, state, seq = ++inbox.rx) {
    if (![state.x, state.y, state.a].every(Number.isFinite)) return;
    if (inbox.targets[index]?.seq > seq) return;
    const at = now();
    if (!timelines[index].push(state, Number.isFinite(state.t) ? state.t : at, at)) { stats.stale++; return; }
    inbox.targets[index] = { seq, x: state.x, y: state.y, a: state.a, vx: Number(state.vx) || 0, vy: Number(state.vy) || 0, om: Number(state.om) || 0, at };
  }

  function predictOwn(tank, target, dt, time) {
    if (!predictOn || NET.slot !== 1 || tank.ice > 0 || tank.dash > 0 || tank.slip) { predictor.reset(); return null; }
    if (target.seq !== inbox.confirmed) {
      inbox.confirmed = target.seq;
      const pathRtt = Number(NET.moveRtt) > 0 ? NET.moveRtt : Number(NET.rtt) || 0;
      NET.predictionAgeMs = NetMotion.estimateOneWayMs(pathRtt, 1000 / 60);
      predictor.confirm(target, time - NET.predictionAgeMs);
    }
    const input = localInput();
    return predictor.step(input, dt, time, {
      trn: tank.spec.trn, spd: tank.spec.spd, acc: tank.acc || 1, turnRate: cfg.t, fast: tank.fast > 0,
      sand: sands.some(([x, y]) => Math.hypot(tank.x - x, tank.y - y) < S * 0.55), push,
    });
  }

  function guestStep(delta) {
    flushState(); // apply a waiting snapshot before this frame is drawn, not after it
    const time = now();
    const dt = inbox.last ? Math.min(0.1, Math.max(0, (time - inbox.last) / 1000)) : delta;
    inbox.last = time;
    for (let index = 0; index < 2; index++) {
      const tank = tanks[index];
      const target = inbox.targets[index];
      if (!tank || !target || !tank.alive) { if (index === NET.slot) predictor.reset(); continue; }
      const localNoPrediction = index === NET.slot && !predictOn;
      const view = (index === NET.slot && predictOwn(tank, target, dt, time)) ||
        timelines[index].sample(time, dt, localNoPrediction ? { minDelay: 10, maxDelay: 30, maxAhead: 0 } : undefined);
      if (!view) continue;
      tank.x = view.x;
      tank.y = view.y;
      tank.a = view.a;
    }
    globalThis.GuestWorld?.step(timelines[0].hostNow(time));
    globalThis.GuestWorld?.effectsStep(delta);
    globalThis.GuestFx?.step(delta);
  }

  function applyPose(data) {
    if (!data || !Array.isArray(data.tanks) || data.tanks.length < 2) return;
    if (NET.slot === 1 && Number.isSafeInteger(data.moveSeq)) {
      const sentAt = pendingMoveTimes.get(data.moveSeq);
      if (sentAt !== undefined) {
        const sample = Math.max(0, performance.now() - sentAt);
        NET.moveRtt = NET.moveRtt ? NET.moveRtt + (sample - NET.moveRtt) * 0.2 : sample;
        for (const seq of pendingMoveTimes.keys()) if (seq <= data.moveSeq) pendingMoveTimes.delete(seq);
      }
    }
    for (let index = 0; index < 2; index++) {
      const state = data.tanks[index];
      const tank = tanks[index];
      if (!state || !tank) continue;
      if (Number.isFinite(state.vx)) tank.vx = state.vx;
      if (Number.isFinite(state.vy)) tank.vy = state.vy;
      state.t = data.t;
      setTarget(index, state);
    }
  }

  function startTimers() {
    stopTimers();
    NET.inputTimer = setInterval(() => {
      if (!NET.active || !NET.connected || NET.slot !== 1) return;
      const value = { f: localInput().f };
      const encoded = JSON.stringify(value);
      const now = Date.now();
      if (encoded !== NET.lastInput || now - NET.lastInputAt > 300) {
        send({ type: 'input', data: value });
        NET.lastInput = encoded;
        NET.lastInputAt = now;
      }
    }, 50);
    NET.snapshotTimer = setInterval(() => {
      if (NET.active && NET.connected && NET.slot === 0 && performance.now() - NET.lastSnapshotAt >= SHOT_SNAPSHOT_GAP_MS) sendSnapshot();
    }, 100);
    // A compact transform-only stream keeps the guest's view smooth even
    // between the larger authoritative world snapshots.
    NET.poseTimer = setInterval(() => {
      if (NET.active && NET.connected && NET.slot === 0) sendPose();
    }, 1000 / 60);
    NET.pingTimer = setInterval(() => {
      if (!NET.connected) return;
      if (NET.lastPongAt && Date.now() - NET.lastPongAt > 25_000) {
        try { NET.ws?.close(4000, 'heartbeat timeout'); } catch {}
        return;
      }
      send({ type: 'ping', echo: Date.now() });
    }, 8_000);
    if (NET.active && NET.slot === 1) sendMoveInput(true);
  }

  function stopTimers() {
    resetGuestView();
    for (const key of ['inputTimer', 'snapshotTimer', 'poseTimer', 'pingTimer']) {
      if (NET[key]) clearInterval(NET[key]);
      NET[key] = 0;
    }
    if (NET.moveTimer) clearTimeout(NET.moveTimer);
    NET.moveTimer = 0;
  }

  const TANK_FIELDS = [
    'x', 'y', 'a', 'vx', 'vy', 'hp', 'max', 'alive', 'cd', 'cool', 'wp', 'sh', 'shT',
    'tri', 'fast', 'ice', 'jam', 'cloak', 'rec', 'dash', 'om', 'pitch', 'pv', 'lean',
    'slip', 'stage', 'auto', 'elix', 'bank', 'foeI', 'foeT', 'punch', 'pf', 'acc', 'px', 'py',
  ];
  const SHOT_FIELDS = [
    'id', 'x', 'y', 'vx', 'vy', 'age', 'i', 'c', 'w', 'dm', 'tri', 'fan', 'noself', 'z',
    'vz', 'spin', 'wob', 'life', 'dead', 'spent', 'safe', 'rico',
  ];

  function pickFields(object, fields) {
    const out = {};
    for (const field of fields) {
      const value = object?.[field];
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[field] = value;
    }
    return out;
  }

  function pickTankState(tank) {
    const out = {};
    for (const [key, value] of Object.entries(tank || {})) {
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[key] = value;
    }
    if (Array.isArray(tank?.rammed)) out.rammed = tank.rammed.slice(0, 2).map(Number);
    return out;
  }

  function assignShotIds(fromIndex) {
    for (let index = fromIndex; index < shots.length; index++) {
      if (!Number.isInteger(shots[index].id)) shots[index].id = NET.nextShotId++;
    }
  }

  // During the final-blow replay the host's tanks and shots hold replayed
  // values. The guest runs its own replay, so it must receive the real ones.
  function liveTanks() {
    const saved = typeof cine !== 'undefined' && cine?.saved;
    return tanks.slice(0, 2).map((tank, index) => {
      const real = saved && saved[index];
      return real ? { ...tank, x: real.x, y: real.y, a: real.a, alive: real.alive } : tank;
    });
  }

  const liveShots = () => (typeof cine !== 'undefined' && cine?.saved ? cine.live : shots);

  function sendPose() {
    if (!NET.active || !NET.connected || NET.slot !== 0 || tanks.length < 2) return;
    const pose = {
      t: Math.round(performance.now()),
      moveSeq: Number.isSafeInteger(NET.lastMoveSeq) ? NET.lastMoveSeq : 0,
      tanks: liveTanks().map((tank) => ({
        x: Number(tank?.x),
        y: Number(tank?.y),
        a: Number(tank?.a),
        vx: Number(tank?.vx) || 0,
        vy: Number(tank?.vy) || 0,
        om: Number(tank?.om) || 0,
      })),
    };
    if (pose.tanks.every((tank) => Number.isFinite(tank.x) && Number.isFinite(tank.y) && Number.isFinite(tank.a))) {
      send({ type: 'pose', data: pose });
    }
  }

  // A shot that appears or disappears is sent at once (at most 20 snapshots/s),
  // so the guest does not see it up to 100 ms late.
  const SHOT_SNAPSHOT_GAP_MS = 50;
  let sentShots = '';
  const shotSignature = () => `${shots.length}:${NET.nextShotId}`;

  function publishShotChange() {
    if (!NET.connected || shotSignature() === sentShots) return;
    if (performance.now() - NET.lastSnapshotAt >= SHOT_SNAPSHOT_GAP_MS) sendSnapshot();
  }

  function sendSnapshot() {
    if (!NET.active || NET.slot !== 0) return;
    NET.lastSnapshotAt = performance.now();
    sentShots = shotSignature();
    const snapshot = {
      t: Math.round(performance.now()),
      tanks: liveTanks().map(pickTankState),
      shots: liveShots().slice(0, 100).map((shot) => pickFields(shot, SHOT_FIELDS)),
      nextShotId: NET.nextShotId,
      mapSeed: NET.roundSeed >>> 0,
      barrels: barrels.slice(0, 12).map((barrel) => ({ id: barrel.id, ...pickFields(barrel, ['x', 'y', 'vx', 'vy', 'fuse', 'dead']) })),
      walls: walls.filter((wall) => Array.isArray(wall[5])).map((wall) => [wall[0], wall[1], wall[2], wall[3], wall[4] || 0]),
      items: items.slice(0, 4).map((item) => ({ id: item.id, k: item.k, c: item.c, x: item.x, y: item.y, t: item.t, out: item.out, got: !!item.got })),
      itemNextId: nextItemId,
      rotors: rotors.slice(0, 8).map((rotor) => ({ a: rotor.a, om: rotor.om })),
      risers: risers.slice(0, 8).map((riser) => ({ st: riser.st, u: riser.u, h: riser.h, locked: !!riser.locked })),
      meteors: meteors.slice(0, 12).map((meteor) => ({ id: meteor.id, x: meteor.x, y: meteor.y, t: meteor.t, T: meteor.T, size: meteor.size })),
      score: [...score],
      age: Number(age) || 0,
      over: Number(over) || 0,
      msg: String(msg || '').slice(0, 180),
      played: Number(played) || 0,
      round: Number(round_) || 0,
      champ: Number.isInteger(champ?.i) ? champ.i : -1,
      rng: NET.rngState >>> 0,
      next: Number(next) || 0, rainAt: Number(rainAt) || 0, nextM: Number(nextM) || 0,
      waves: Number(waves) || 0, warned: Number(warned) || 0, slow: Number(slow) || 0, wind: Array.isArray(wind) ? wind.slice(0, 2) : [1, 0],
      ev: { t: Number(ev.t) || 0, on: Number(ev.on) || 0, warn: Number(ev.warn) || 0, k: Number(ev.k) || 0, a: Number(ev.a) || 0, ring: Number(ev.ring) || 0, marks: Array.isArray(ev.marks) ? ev.marks.slice(0, 4).map((m) => m.slice(0, 2)) : [] },
    };
    send({ type: 'snapshot', data: snapshot });
  }

  function applySnapshot(data, seq) {
    if (!data || !Array.isArray(data.tanks)) return;
    // Late snapshots of a finished round would overwrite the guest's replay.
    if (NET.slot === 1 && !NET.restoring && typeof cine !== 'undefined' && cine && data.over > 0) return;
    NET.applyingRemote = true;
    try {
      // A hard refresh recreates the current round's arena from its own map seed,
      // not the match's original seed. Then the authoritative snapshot overlays it.
      if (NET.restoring && Number.isInteger(data.mapSeed) && Number.isFinite(data.round)) {
        NET.rngState = (data.mapSeed >>> 0) || 1;
        round_ = Math.max(0, (Number(data.round) | 0) - 1);
        withGameRandom(() => round());
      }
      const previousAlive = tanks.slice(0, 2).map((tank) => !!tank?.alive);
      const previousOver = Number(over) || 0;
      const smoothWorld = NET.slot === 1 && !NET.restoring;
      if (smoothWorld) globalThis.GuestWorld?.capture();
      data.tanks.forEach((state, index) => {
        if (tanks[index] && state) {
          const tank = tanks[index];
          if (NET.slot === 1 && !NET.restoring && state.alive) {
            const { x, y, a, px, py, pa, lx, ly, ...rest } = state;
            Object.assign(tank, rest);
            state.t = data.t;
            setTarget(index, state, seq);
          } else Object.assign(tank, state);
          if (previousAlive[index] && !tank.alive && NET.slot !== 0) {
            wreck(tank);
            scorch(tank.x, tank.y);
            wave(tank.x, tank.y, tank.p.c);
            boom(tank.x, tank.y, tank.p.c, 70);
            deathFx(tank);
          }
          if (Array.isArray(state.rammed)) tanks[index].rammed = state.rammed.slice(0, 2).map(Number);
        }
      });
      if (Array.isArray(data.shots)) {
        const previousById = new Map(shots.filter((shot) => Number.isInteger(shot.id)).map((shot) => [shot.id, shot]));
        shots = data.shots.slice(0, 100).map((state) => {
          const existing = previousById.get(state.id) || {};
          if (existing.m && (existing.w !== state.w || existing.c !== state.c)) existing.m = null;
          return Object.assign(existing, state);
        });
      }
      if (Array.isArray(data.barrels)) syncOnlineBarrels(data.barrels);
      if (Array.isArray(data.walls)) syncOnlineWalls(data.walls);
      if (Array.isArray(data.items)) { syncOnlineItems(data.items); if (Number.isInteger(data.itemNextId)) nextItemId = data.itemNextId; }
      if (Array.isArray(data.rotors)) data.rotors.forEach((state, index) => { if (rotors[index]) { rotors[index].a = Number(state.a) || 0; rotors[index].om = Number(state.om) || 0; if (rotors[index].arm) rotors[index].arm.rotation.y = -rotors[index].a; } });
      if (Array.isArray(data.risers)) data.risers.forEach((state, index) => { if (risers[index]) { Object.assign(risers[index], { st: state.st, u: Number(state.u) || 0, h: Number(state.h) || 0, locked: !!state.locked }); risers[index].g.visible = risers[index].h > .005; risers[index].g.position.set(risers[index].x, -75 * (1 - risers[index].h), risers[index].y); } });
      if (Array.isArray(data.wind)) wind = data.wind.slice(0, 2).map((n) => Number(n) || 0);
      if (Array.isArray(data.meteors)) syncOnlineMeteors(data.meteors);
      if (Array.isArray(data.score)) score = data.score.slice(0, 3).map((n) => Number(n) || 0);
      if (Number.isFinite(data.age)) age = data.age;
      if (Number.isFinite(data.over)) over = data.over;
      if (Number.isFinite(data.played)) played = data.played;
      if (Number.isFinite(data.round)) round_ = data.round;
      if (Number.isInteger(data.champ)) champ = data.champ >= 0 ? (tanks.find((tank) => tank?.i === data.champ) || null) : null;
      if (Number.isInteger(data.rng)) NET.rngState = data.rng >>> 0;
      if (Number.isFinite(data.next)) next = data.next;
      if (Number.isFinite(data.rainAt)) rainAt = data.rainAt;
      if (Number.isFinite(data.nextM)) nextM = data.nextM;
      if (Number.isFinite(data.waves)) waves = data.waves;
      if (Number.isFinite(data.warned)) warned = data.warned;
      if (Number.isFinite(data.slow)) slow = data.slow;
      if (Number.isInteger(data.nextShotId)) NET.nextShotId = data.nextShotId;
      if (data.ev && typeof data.ev === 'object') { Object.assign(ev, { t: data.ev.t, on: data.ev.on, warn: data.ev.warn, k: data.ev.k, a: data.ev.a, ring: data.ev.ring, marks: data.ev.marks }); }
      if (typeof data.msg === 'string') msg = data.msg;
      if ((NET.slot === 1 || NET.restoring) && previousOver <= 1.5 && over > 1.5 && !cine) {
        const winner = tanks.find((tank) => tank?.alive) || null;
        startCine(winner);
      }
      if (smoothWorld) globalThis.GuestWorld?.reconcile(data, timelines[0].hostNow(now()));
      if (typeof syncOnlineEnvironment === 'function') syncOnlineEnvironment(0.1);
      if (smoothWorld) globalThis.GuestFx?.observe(data);
      const hudKey = JSON.stringify([score, round_, tanks.map((tank) => [tank.i, tank.wp, tank.card])]);
      if (hudKey !== NET.hudKey) { NET.hudKey = hudKey; hud(); }
      if (NET.restoring) { NET.restoring = false; NET.resuming = false; }
    } finally { NET.applyingRemote = false; }
  }

  function installGameHooks() {
    const originalStart = start;
    NET.coreStart = originalStart;
    start = function (count) {
      if (NET.room && !NET.active && NET.slot === 0 && !NET.starting) {
        if (NET.startPending) return;
        if (!NET.connected || !NET.peerOnline[1] || !NET.profile?.ready || !NET.profiles[1]?.ready) {
          status('برای شروع، هر دو بازیکن باید متصل باشند و تانک خود را انتخاب و آماده کنند.');
          return;
        }
        const payload = launchPayload();
        if (!payload) return;
        NET.startPending = true;
        if (!send({ type: 'gameStart', payload })) {
          NET.startPending = false;
          status('پیام شروع به سرور نرسید؛ اتصال را بررسی کن.');
          return;
        }
        status('در حال تأیید شروع مسابقه از سوی سرور…');
        return;
      }
      if (!NET.active) return originalStart(count);
      return withGameRandom(() => originalStart(count));
    };

    const originalDims = dims;
    dims = function (...args) {
      if (!NET.active) return originalDims.apply(this, args);
      if (typeof insets === 'function') insets();
      C = 7; R = 7; W = C * S; H = R * S;
    };

    const originalRound = round;
    round = function (...args) {
      if (!NET.active) return originalRound.apply(this, args);
      NET.nextShotId = 0;
      NET.roundSeed = NET.rngState >>> 0;
      return withGameRandom(() => originalRound.apply(this, args));
    };

    const originalFire = fire;
    fire = function (slot, heavy) {
      if (!NET.active) return originalFire(slot, heavy);
      if (NET.slot === 1 && slot === NET.slot && !NET.applyingRemote) {
        send({ type: 'action', action: 'fire', heavy: !!heavy });
        return;
      }
      const firstShot = shots.length;
      const result = withGameRandom(() => originalFire(slot, heavy));
      if (NET.slot === 0) assignShotIds(firstShot);
      return result;
    };

    const originalSpecial = special;
    special = function (slot) {
      if (!NET.active) return originalSpecial(slot);
      if (NET.slot === 1 && slot === NET.slot && !NET.applyingRemote) {
        send({ type: 'action', action: 'special' });
        return;
      }
      const firstShot = shots.length;
      const result = withGameRandom(() => originalSpecial(slot));
      if (NET.slot === 0) assignShotIds(firstShot);
      return result;
    };

    const originalUpdate = update;
    update = function (delta) {
      if (!NET.active) return originalUpdate(delta);
      // The host alone advances gameplay. The guest only renders host state.
      if (NET.slot !== 0) {
        const started = DEBUG ? performance.now() : 0;
        try { guestStep(delta); }
        finally { if (DEBUG) { stats.updates++; stats.updateMs += performance.now() - started; } }
        return;
      }
      NET.inSimulation = true;
      const started = DEBUG ? performance.now() : 0;
      try { return withGameRandom(() => originalUpdate(delta)); }
      finally { publishShotChange(); NET.inSimulation = false; if (DEBUG) { stats.updates++; stats.updateMs += performance.now() - started; } }
    };

    if (DEBUG) {
      const originalDraw = draw;
      draw = function (time) {
        const started = performance.now();
        originalDraw(time);
        stats.draws++;
        stats.drawMs += performance.now() - started;
      };
    }

    const originalNextRound = nextRound;
    NET.coreNextRound = originalNextRound;
    nextRound = function (...args) {
      if (NET.active) {
        if (NET.slot === 1 && !NET.allowRoundAdvance) return;
        if (NET.slot === 0 && !NET.applyingRemote) send({ type: 'roundNext', seed: NET.rngState >>> 0 });
        NET.allowRoundAdvance = false;
        if (champ) { score = [0, 0, 0]; played = 0; champ = null; }
        active = []; quota = []; fate = [];
        return withGameRandom(() => round());
      }
      return originalNextRound.apply(this, args);
    };

    const originalOpt = opt;
    opt = function (...args) {
      const result = originalOpt.apply(this, args);
      if (NET.room && !NET.active && NET.slot === 0 && NET.selectionReady) publishProfile(true);
      return result;
    };

    const originalOpenMaps = openMaps;
    openMaps = function (...args) {
      if (NET.room && !NET.active) {
        NET.selectionReady = true;
        publishProfile(true);
        if (NET.slot === 1) {
          originalOpenMaps.apply(this, args);
          const maps = $id('maps');
          maps?.querySelectorAll('.mgrid button,.rules button').forEach((button) => { button.disabled = true; });
          const go = maps?.querySelector('.go');
          if (go) { go.disabled = true; go.textContent = 'منتظر شروع میزبان…'; }
          const count = $id('garage')?.querySelector('.count');
          if (count) count.textContent = 'آماده‌ای؛ میزبان مسابقه را آغاز می‌کند.';
          return;
        }
        originalOpenMaps.apply(this, args);
        const go = $id('maps')?.querySelector('.go');
        const ready = !!NET.connected && !!NET.peerOnline[1] && !!NET.profiles[1]?.ready;
        if (go) { go.disabled = !ready; go.textContent = ready ? 'شروع مسابقه' : 'منتظر آماده‌شدن حریف…'; }
        return;
      }
      return originalOpenMaps.apply(this, args);
    };

    const originalBackToTanks = backToTanks;
    backToTanks = function (...args) {
      if (NET.room && !NET.active) {
        NET.selectionReady = false;
        publishProfile(false);
      }
      return originalBackToTanks.apply(this, args);
    };

    const originalGoMap = goMap;
    goMap = function (...args) {
      if (NET.room && !NET.active && NET.slot === 0 && (!NET.connected || !NET.peerOnline[1] || !NET.profiles[1]?.ready)) {
        const go = $id('maps')?.querySelector('.go');
        if (go) { go.disabled = true; go.textContent = 'منتظر آماده‌شدن حریف…'; }
        status('هنوز حریف آماده نشده است؛ بعد از آماده‌شدن او دوباره شروع را بزن.');
        return;
      }
      if (NET.room && !NET.active && NET.slot === 1) return;
      return originalGoMap.apply(this, args);
    };

    const originalCloseGarage = closeGarage;
    closeGarage = function (...args) {
      if (NET.room && !NET.active) leaveOnline();
      return originalCloseGarage.apply(this, args);
    };

    const originalPause = pause;
    pause = function (value) {
      const result = originalPause(value);
      if (NET.active && !NET.applyingRemote) send({ type: 'pause', state: !!value });
      return result;
    };

    const originalMenu = menu;
    menu = function (...args) {
      if (NET.room && !NET.applyingRemote) leaveOnline();
      return originalMenu.apply(this, args);
    };

    const originalPads = pads;
    pads = function (...args) {
      const result = originalPads.apply(this, args);
      if (NET.active) {
        const elements = [...$id('pads').children];
        elements.forEach((element, index) => {
          if (index !== NET.slot) {
            element.hidden = true;
            element.style.display = 'none';
          } else {
            element.hidden = false;
            element.style.display = '';
            element.classList.remove('p2', 'p3');
            element.classList.add('p1');
          }
        });
      }
      return result;
    };
  }

  function installKeyboardBridge() {
    window.addEventListener('keydown', (event) => {
      if (!NET.active) return;
      if (event.code === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        pause(!paused);
        return;
      }
      const control = P[NET.slot];
      if (!control) return;
      const index = control.k.indexOf(event.code);
      if (index >= 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Keep the fire key state as well as dispatching the one-shot action.
        // Tanks with an automatic-fire power depend on the held key in update().
        keys[control.k[index]] = 1;
        if (index < 4 && !event.repeat) scheduleMoveInput(true);
        if (index === 4 && !event.repeat) fire(NET.slot);
        return;
      }
      if (event.code === control.sk) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) special(NET.slot);
      }
    }, true);

    window.addEventListener('keyup', (event) => {
      if (!NET.active) return;
      const control = P[NET.slot];
      if (!control) return;
      const index = control.k.indexOf(event.code);
      if (index >= 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        keys[control.k[index]] = 0;
        if (index < 4) scheduleMoveInput(true);
      }
    }, true);

    const queuePadMove = (event) => {
      if (!NET.active || NET.slot !== 1 || !event.target?.closest?.('.zone')) return;
      scheduleMoveInput(event.type !== 'pointermove');
    };
    document.addEventListener('pointerdown', queuePadMove);
    document.addEventListener('pointermove', queuePadMove);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      document.addEventListener(type, queuePadMove);
    }
    window.addEventListener('blur', () => {
      if (!NET.active || NET.slot !== 1) return;
      if (J[1]) J[1].m = 0;
      scheduleMoveInput(true);
    });
  }

  function leaveOnline() {
    const leavingFromRemote = NET.applyingRemote;
    NET.intentionalClose = true;
    NET.active = false;
    NET.gameStarted = false;
    NET.startPending = false;
    NET.initSent = false;
    NET.connected = false;
    NET.applyingRemote = false;
    NET.allowRoundAdvance = false;
    stopTimers();
    if (!leavingFromRemote) send({ type: 'leave' });
    if (NET.ws) {
      try { NET.ws.close(1000, 'player left'); } catch {}
    }
    NET.ws = null;
    NET.room = '';
    NET.token = '';
    NET.code = '';
    NET.slot = -1;
    NET.profiles = [null, null];
    NET.peerOnline = [false, false];
    NET.selectionStarted = false;
    NET.selectionReady = false;
    NET.resuming = false;
    NET.restoring = false;
    P[0] = offlineP0;
    // Online matches carry two picks; the offline menu preview needs three.
    if (Array.isArray(pick) && pick.length < 3) pick = [pick[0] ?? 0, pick[1] ?? 1, pick[2] ?? 2];
    NET.profile = null;
    NET.reconnects = 0;
    NET.updateAccumulator = 0;
    for (const key in keys) keys[key] = 0;
    J.forEach((item) => { item.m = 0; item.f = 0; });
    sessionStorage.removeItem('mazeBattleLastRoom');
    const go = $id('onGo');
    if (go) {
      const joining = $id('onJoinTab')?.getAttribute('aria-selected') === 'true';
      go.disabled = joining && normalizeCode($id('onCode')?.value).length !== 4;
      go.textContent = joining ? 'ورود به اتاق' : 'ساخت اتاق';
    }
    showNetBadge('', false);
  }

  async function roomAction() {
    const go = $id('onGo');
    const codeField = $id('onCode');
    const isJoin = $id('onJoinTab')?.getAttribute('aria-selected') === 'true';
    const action = isJoin ? 'join' : 'create';
    const code = normalizeCode(codeField?.value);
    if (isJoin && code.length !== 4) { status('کد اتاق باید چهار رقم باشد.'); return; }
    go.disabled = true;
    const original = go.textContent;
    go.textContent = 'در حال اتصال…';
    let waitingInRoom = false;
    try {
      status('در حال ارتباط با سرور…');
      const result = await postRoom(action, code);
      showCode(result.code);
      status(action === 'create' ? `اتاق ${result.code} ساخته شد؛ منتظر اتصال بازیکن دوم…` : `کد ${result.code} پذیرفته شد؛ در حال اتصال…`);
      await connectSocket();
      waitingInRoom = true;
      go.textContent = 'منتظر حریف…';
    } catch (error) {
      status(error.message || 'خطا در اتصال به سرور.');
      if (NET.ws) { NET.intentionalClose = true; try { NET.ws.close(); } catch {} }
      NET.ws = null;
    } finally {
      go.disabled = waitingInRoom;
      if (!waitingInRoom) go.textContent = original;
    }
  }

  function installUi() {
    startNetDebug();
    setServerField();
    $id('onServerSave')?.addEventListener('click', saveServer);
    $id('onGo').onclick = roomAction;
    $id('onBack').onclick = (event) => {
      event?.preventDefault();
      event?.stopPropagation();
      const wasPlaying = NET.active;
      // Leave the room first, so menu() cannot accidentally run the wrapped
      // online-exit path twice. Then restore every underlying menu panel.
      leaveOnline();
      if (wasPlaying) menu();
      $id('online').hidden = true;
      $id('garage').hidden = true;
      $id('maps').hidden = true;
      const mainMenu = $id('menu');
      if (mainMenu) {
        mainMenu.inert = false;
        mainMenu.style.display = '';
      }
      $id('onBtn')?.focus();
      status('از بازی آنلاین خارج شدی.');
    };
    $id('onBtn')?.addEventListener('click', () => {
      if (NET.room && !NET.connected) status('اتصال قبلی فعال نیست؛ یک اتاق تازه بساز یا دوباره وارد شو.');
    });
    try {
      const saved = JSON.parse(sessionStorage.getItem('mazeBattleLastRoom') || 'null');
      if (saved && typeof saved.room === 'string' && typeof saved.token === 'string' && (saved.slot === 0 || saved.slot === 1)) {
        Object.assign(NET, { room: saved.room, token: saved.token, slot: saved.slot, code: String(saved.code || ''), intentionalClose: false, resuming: true });
        showCode(NET.code);
        $id('online').hidden = false;
        $id('menu').inert = true;
        status('در حال بازیابی اتاق قبلی…');
        connectSocket().catch((error) => status(error.message || 'بازیابی اتصال ناموفق بود.'));
      }
    } catch { sessionStorage.removeItem('mazeBattleLastRoom'); }
  }

  // Do not send "leave" during a page reload or navigation. The socket close
  // event marks the player temporarily offline; the session token in sessionStorage
  // lets the same tab reconnect. Explicit leave buttons still close the room.

  installGameHooks();
  installKeyboardBridge();
  installUi();
})();
