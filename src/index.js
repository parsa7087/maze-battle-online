import { DurableObject } from "cloudflare:workers";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};
const MAX_WS_MESSAGE = 48_000;
const ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const ROOM_ALARM_MS = 5 * 60 * 1000;
const VALID_CONFIG = {
  h: (v) => clamp(v, 100, 995, 300),
  m: (v) => clamp(v, 0, 8, 0),
  w: (v) => oneOf(v, [3, 5, 7, 10], 5),
  r: (v) => oneOf(v, [0, 5, 10, 15], 0),
  t: (v) => clamp(v, 4, 16, 9),
  k: (v) => oneOf(v, [0.85, 1, 1.15], 1),
  s: (v) => oneOf(v, [0, 1, 2], 1),
  l: (v) => oneOf(v, [0, 1], 0),
};

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function oneOf(value, values, fallback) {
  const number = Number(value);
  return values.includes(number) ? number : fallback;
}

function cleanConfig(source) {
  const result = {};
  for (const [key, clean] of Object.entries(VALID_CONFIG)) {
    result[key] = clean(source?.[key]);
  }
  return result;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...CORS_HEADERS, ...extra },
  });
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validRoomId(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function readJson(request, maxBytes = 4096) {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new Error("BODY_TOO_LARGE");
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error("BODY_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(bytes) || "{}");
}

function safeProfile(value) {
  const profile = value && typeof value === "object" ? value : {};
  return {
    tank: clamp(profile.tank, 0, 14, 0) | 0,
    cfg: cleanConfig(profile.cfg),
    ready: profile.ready === true,
  };
}

function safeGameStart(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.picks) || value.picks.length !== 2) return null;
  if (!Number.isInteger(value.seed)) return null;
  return {
    picks: value.picks.map((pick) => clamp(pick, 0, 14, 0) | 0),
    cfg: cleanConfig(value.cfg),
    seed: (value.seed >>> 0) || 1,
  };
}

function safeInput(value) {
  const input = value && typeof value === "object" ? value : {};
  return {
    u: input.u === true,
    d: input.d === true,
    l: input.l === true,
    r: input.r === true,
    m: clamp(input.m, 0, 1, 0),
    a: clamp(input.a, -Math.PI, Math.PI, 0),
    f: input.f === true,
  };
}

function safeMoveInput(value) {
  const input = value && typeof value === "object" ? value : {};
  return {
    u: input.u === true,
    d: input.d === true,
    l: input.l === true,
    r: input.r === true,
    m: clamp(input.m, 0, 1, 0),
    a: clamp(input.a, -Math.PI, Math.PI, 0),
  };
}

function safePose(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.tanks) || value.tanks.length < 2) return null;
  const tanks = value.tanks.slice(0, 2).map((tank) => {
    if (!tank || typeof tank !== "object" || Array.isArray(tank)) return null;
    if (!["x", "y", "a"].every((key) => typeof tank[key] === "number" && Number.isFinite(tank[key]))) return null;
    return {
      x: clamp(tank.x, -5000, 5000, 0),
      y: clamp(tank.y, -5000, 5000, 0),
      a: ((tank.a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI,
      vx: clamp(tank.vx, -2000, 2000, 0),
      vy: clamp(tank.vy, -2000, 2000, 0),
      om: clamp(tank.om, -30, 30, 0),
    };
  });
  return tanks.every(Boolean) ? {
    tanks,
    ...(Number.isFinite(value.t) && { t: value.t }),
    ...(Number.isSafeInteger(value.moveSeq) && { moveSeq: clamp(value.moveSeq, 0, 2_000_000_000, 0) }),
  } : null;
}

function safeDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!Number.isFinite(value.fps) || !Number.isFinite(value.frameAvg)) return null;
  return {
    fps: clamp(value.fps, 0, 240, 0),
    frameAvg: clamp(value.frameAvg, 0, 1000, 0),
    frameP95: clamp(value.frameP95, 0, 1000, 0),
    frameMax: clamp(value.frameMax, 0, 5000, 0),
    slow: Math.round(clamp(value.slow, 0, 1000, 0)),
    updateMs: clamp(value.updateMs, 0, 1000, 0),
    drawMs: clamp(value.drawMs, 0, 1000, 0),
    parseMs: clamp(value.parseMs, 0, 1000, 0),
    applyMs: clamp(value.applyMs, 0, 1000, 0),
    messages: Math.round(clamp(value.messages, 0, 10000, 0)),
    snapshot: Math.round(clamp(value.snapshot, 0, 1000, 0)),
    pose: Math.round(clamp(value.pose, 0, 1000, 0)),
    superseded: Math.round(clamp(value.superseded, 0, 10000, 0)),
    stale: Math.round(clamp(value.stale, 0, 10000, 0)),
    rtt: clamp(value.rtt, 0, 60000, 0),
    moveRtt: clamp(value.moveRtt, 0, 60000, 0),
    predictionAgeMs: clamp(value.predictionAgeMs, 0, 4000, 0),
    audioRunning: value.audioRunning === true,
    audioBaseSupported: value.audioBaseSupported === true,
    audioBaseMs: clamp(value.audioBaseMs, 0, 1000, 0),
    audioOutputSupported: value.audioOutputSupported === true,
    audioOutputMs: clamp(value.audioOutputMs, 0, 1000, 0),
    jitter: clamp(value.jitter, 0, 60000, 0),
    bufferMs: clamp(value.bufferMs, 0, 1000, 0),
    prediction: value.prediction === true,
  };
}

function scalarFields(value, fields) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const key of fields) {
    const item = value[key];
    if (typeof item === "number" && Number.isFinite(item)) result[key] = item;
    else if (typeof item === "boolean") result[key] = item;
    else if (typeof item === "string") result[key] = item.slice(0, 48);
  }
  return result;
}

function safeSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.tanks) || value.tanks.length < 2) return null;
  const tankFields = [
    "x", "y", "a", "vx", "vy", "hp", "max", "alive", "cd", "cool", "wp", "sh", "shT",
    "tri", "fast", "ice", "jam", "cloak", "rec", "dash", "om", "pitch", "pv", "lean",
    "slip", "stage", "auto", "elix", "bank", "foeI", "foeT", "punch", "pf", "acc", "px", "py",
    "warped", "burn", "last", "rammed",
  ];
  const shotFields = ["id", "x", "y", "vx", "vy", "age", "i", "c", "w", "dm", "tri", "fan", "noself", "z", "vz", "spin", "wob", "life", "dead", "spent", "safe", "rico"];
  const result = {
    ...(Number.isFinite(value.t) && { t: value.t }),
    tanks: value.tanks.slice(0, 2).map((tank) => {
      const out = scalarFields(tank, tankFields);
      if (Array.isArray(tank?.rammed)) out.rammed = tank.rammed.slice(0, 2).map((n) => clamp(n, 0, 1, 0) | 0);
      return out;
    }),
  };
  if (Array.isArray(value.shots)) result.shots = value.shots.slice(0, 100).map((shot) => scalarFields(shot, shotFields));
  if (Array.isArray(value.barrels)) result.barrels = value.barrels.slice(0, 12).map((barrel) => scalarFields(barrel, ["id", "x", "y", "vx", "vy", "fuse", "dead"]));
  if (Array.isArray(value.walls)) result.walls = value.walls.slice(0, 100).filter((wall) => Array.isArray(wall) && wall.length >= 5).map((wall) => wall.slice(0, 5).map((n) => clamp(n, -10000, 10000, 0)));
  if (Array.isArray(value.items)) result.items = value.items.slice(0, 4).map((item) => scalarFields(item, ["id", "x", "y", "t", "out", "got", "k", "c"]));
  if (Array.isArray(value.rotors)) result.rotors = value.rotors.slice(0, 8).map((rotor) => scalarFields(rotor, ["a", "om"]));
  if (Array.isArray(value.risers)) result.risers = value.risers.slice(0, 8).map((riser) => scalarFields(riser, ["st", "u", "h", "locked"]));
  if (Array.isArray(value.meteors)) result.meteors = value.meteors.slice(0, 12).map((meteor) => scalarFields(meteor, ["id", "x", "y", "t", "T", "size"]));
  if (Array.isArray(value.score)) result.score = value.score.slice(0, 3).map((n) => clamp(n, 0, 999, 0));
  if (Number.isInteger(result.champ)) result.champ = clamp(result.champ, -1, 1, -1) | 0;
  if (Array.isArray(value.wind)) result.wind = value.wind.slice(0, 2).map((n) => clamp(n, -1, 1, 0));

  const numericFields = ["age", "over", "played", "round", "champ", "rng", "mapSeed", "next", "rainAt", "nextM", "waves", "warned", "slow", "itemNextId", "nextShotId"];
  for (const key of numericFields) if (typeof value[key] === "number" && Number.isFinite(value[key])) result[key] = value[key];
  if (typeof value.msg === "string") result.msg = value.msg.slice(0, 180);
  if (value.ev && typeof value.ev === "object" && !Array.isArray(value.ev)) {
    const ev = scalarFields(value.ev, ["t", "on", "warn", "k", "a", "ring"]);
    if (Array.isArray(value.ev.marks)) ev.marks = value.ev.marks.slice(0, 4).filter(Array.isArray).map((mark) => mark.slice(0, 2).map((n) => clamp(n, -10000, 10000, 0)));
    result.ev = ev;
  }

  const encoded = JSON.stringify(result);
  if (new TextEncoder().encode(encoded).byteLength > MAX_WS_MESSAGE - 512) return null;
  return result;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "maze-battle-online", protocol: 4, time: Date.now() });
    }

    if (url.pathname === "/api/rooms" && request.method === "POST") {
      let body;
      try {
        body = await readJson(request, 2048);
      } catch {
        return json({ ok: false, error: "INVALID_JSON" }, 400);
      }
      if (!body || !["create", "join"].includes(body.action)) {
        return json({ ok: false, error: "INVALID_ACTION" }, 400);
      }
      const directoryId = env.ROOM_DIRECTORY.idFromName("maze-battle-global-directory-v2");
      const directory = env.ROOM_DIRECTORY.get(directoryId, { locationHint: "me" });
      const forwarded = new Request("https://directory.internal/rooms", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": request.headers.get("cf-connecting-ip") || "unknown",
        },
        body: JSON.stringify(body),
      });
      return directory.fetch(forwarded);
    }

    if (url.pathname === "/maze-battle.html" && request.method === "GET") {
      // Keep the original Termux-era game URL working while the Worker bundle
      // stores the game entry point as public/index.html.
      const indexUrl = new URL("/", url);
      return env.ASSETS.fetch(new Request(indexUrl, {
        method: "GET",
        headers: request.headers,
        redirect: request.redirect,
      }));
    }

    if (url.pathname === "/ws" && request.method === "GET") {
      const room = url.searchParams.get("room");
      if (!validRoomId(room)) return json({ ok: false, error: "INVALID_ROOM" }, 400);
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ ok: false, error: "WEBSOCKET_REQUIRED" }, 426);
      }
      const id = env.GAME_ROOMS.idFromName(room);
      return env.GAME_ROOMS.get(id).fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};

export class RoomDirectory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        room_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS api_rates (
        ip TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL
      )
    `);
  }

  async fetch(request) {
    if (request.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
    let body;
    try {
      body = await readJson(request, 2048);
    } catch {
      return json({ ok: false, error: "INVALID_JSON" }, 400);
    }

    const now = Date.now();
    const ip = (request.headers.get("cf-connecting-ip") || "unknown").slice(0, 64);
    this.ctx.storage.sql.exec(
      "INSERT INTO api_rates (ip, window_start, count) VALUES (?, ?, 1) " +
      "ON CONFLICT(ip) DO UPDATE SET " +
      "count = CASE WHEN excluded.window_start - api_rates.window_start >= 60000 THEN 1 ELSE api_rates.count + 1 END, " +
      "window_start = CASE WHEN excluded.window_start - api_rates.window_start >= 60000 THEN excluded.window_start ELSE api_rates.window_start END",
      ip,
      now,
    );
    const rateRows = this.ctx.storage.sql.exec("SELECT count, window_start FROM api_rates WHERE ip = ?", ip).toArray();
    if (rateRows[0]?.count > 18) return json({ ok: false, error: "RATE_LIMITED", retryAfter: Math.max(1, Math.ceil((60_000 - (now - rateRows[0].window_start)) / 1000)) }, 429);

    this.ctx.storage.sql.exec("DELETE FROM rooms WHERE expires_at < ?", now);
    this.ctx.storage.sql.exec("DELETE FROM api_rates WHERE window_start < ?", now - 24 * 60 * 60 * 1000);
    if (body.action === "create") return this.createRoom(now);
    if (body.action === "join") return this.joinRoom(body.code, now);
    return json({ ok: false, error: "INVALID_ACTION" }, 400);
  }

  async createRoom(now) {
    const roomId = crypto.randomUUID();
    let code = "";
    // Reserve the short code synchronously before awaiting the room claim. This avoids
    // two concurrent creates both passing a SELECT check for the same code.
    for (let attempt = 0; attempt < 50; attempt++) {
      const random = new Uint16Array(1);
      crypto.getRandomValues(random);
      const candidate = String(1000 + (random[0] % 9000));
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO rooms (code, room_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        candidate,
        roomId,
        now,
        now + ROOM_TTL_MS,
      );
      const reserved = this.ctx.storage.sql.exec(
        "SELECT code FROM rooms WHERE code = ? AND room_id = ?",
        candidate,
        roomId,
      ).toArray();
      if (reserved.length) {
        code = candidate;
        break;
      }
    }
    if (!code) return json({ ok: false, error: "ROOMS_BUSY" }, 503);

    try {
      const roomStub = this.env.GAME_ROOMS.get(this.env.GAME_ROOMS.idFromName(roomId));
      const claimResponse = await roomStub.fetch(new Request("https://room.internal/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "host" }),
      }));
      const claim = await claimResponse.json();
      if (!claimResponse.ok || !claim.ok) throw new Error("ROOM_CREATE_FAILED");
      await this.ctx.storage.setAlarm(now + ROOM_ALARM_MS);
      return json({ ok: true, code, room: roomId, token: claim.token, slot: 0 });
    } catch {
      this.ctx.storage.sql.exec("DELETE FROM rooms WHERE room_id = ?", roomId);
      return json({ ok: false, error: "ROOM_CREATE_FAILED" }, 503);
    }
  }

  async joinRoom(rawCode, now) {
    const code = String(rawCode || "").replace(/\D/g, "").slice(0, 4);
    if (!/^\d{4}$/.test(code)) return json({ ok: false, error: "INVALID_CODE" }, 400);
    const rows = this.ctx.storage.sql.exec(
      "SELECT room_id FROM rooms WHERE code = ? AND expires_at > ?",
      code,
      now,
    ).toArray();
    if (!rows.length) return json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);

    const roomId = rows[0].room_id;
    const roomStub = this.env.GAME_ROOMS.get(this.env.GAME_ROOMS.idFromName(roomId));
    const claimResponse = await roomStub.fetch(new Request("https://room.internal/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "guest" }),
    }));
    const claim = await claimResponse.json();
    if (!claimResponse.ok || !claim.ok) {
      if (claim.error === "ROOM_FULL") return json({ ok: false, error: "ROOM_FULL" }, 409);
      if (claim.error === "ROOM_CLOSED") {
        this.ctx.storage.sql.exec("DELETE FROM rooms WHERE room_id = ?", roomId);
        return json({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      }
      return json({ ok: false, error: "ROOM_UNAVAILABLE" }, 410);
    }
    return json({ ok: true, code, room: roomId, token: claim.token, slot: 1 });
  }

  async alarm() {
    this.ctx.storage.sql.exec("DELETE FROM rooms WHERE expires_at < ?", Date.now());
    await this.ctx.storage.setAlarm(Date.now() + ROOM_ALARM_MS);
  }
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS players (
        slot INTEGER PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  }

  getState(key) {
    const rows = this.ctx.storage.sql.exec("SELECT value FROM room_state WHERE key = ?", key).toArray();
    if (!rows.length) return null;
    try { return JSON.parse(rows[0].value); } catch { return null; }
  }

  setState(key, value) {
    this.ctx.storage.sql.exec(
      "INSERT INTO room_state (key, value, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      key,
      JSON.stringify(value),
      Date.now(),
    );
  }

  isClosed() {
    return this.getState("closed") === true;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname.endsWith("/claim") && request.method === "POST") {
      let body;
      try { body = await readJson(request, 1024); }
      catch { return json({ ok: false, error: "INVALID_JSON" }, 400); }
      if (this.isClosed()) return json({ ok: false, error: "ROOM_CLOSED" }, 410);

      const slot = body.role === "host" ? 0 : body.role === "guest" ? 1 : -1;
      if (slot < 0) return json({ ok: false, error: "INVALID_ROLE" }, 400);
      const existing = this.ctx.storage.sql.exec("SELECT slot FROM players WHERE slot = ?", slot).toArray();
      if (existing.length) return json({ ok: false, error: "ROOM_FULL" }, 409);

      const token = randomToken();
      this.ctx.storage.sql.exec(
        "INSERT INTO players (slot, token, created_at) VALUES (?, ?, ?)",
        slot,
        token,
        Date.now(),
      );
      await this.ctx.storage.setAlarm(Date.now() + 3 * 60 * 60 * 1000);
      return json({ ok: true, token });
    }

    if (url.pathname.endsWith("/ws")) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ ok: false, error: "WEBSOCKET_REQUIRED" }, 426);
      }
      if (this.isClosed()) return json({ ok: false, error: "ROOM_CLOSED" }, 410);
      const token = url.searchParams.get("token") || "";
      const rows = this.ctx.storage.sql.exec("SELECT slot FROM players WHERE token = ?", token).toArray();
      if (!rows.length) return json({ ok: false, error: "UNAUTHORIZED" }, 403);
      const slot = Number(rows[0].slot);

      // A token represents one player slot. Reconnecting replaces only that slot's
      // old socket; the other player's session remains untouched.
      for (const oldSocket of this.ctx.getWebSockets(`p${slot}`)) {
        try { oldSocket.close(4001, "replaced by reconnect"); } catch {}
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.serializeAttachment({ slot, rateStart: Date.now(), rateCount: 0 });
      this.ctx.acceptWebSocket(server, [`p${slot}`]);

      this.send(server, { type: "welcome", slot, protocol: 5 });
      for (const peerSlot of [0, 1]) {
        const online = this.ctx.getWebSockets(`p${peerSlot}`).length > 0;
        this.send(server, { type: "presence", slot: peerSlot, online });
      }
      const profiles = this.ctx.storage.sql.exec("SELECT key, value FROM room_state WHERE key LIKE 'profile:%'").toArray();
      for (const profile of profiles) {
        const profileSlot = Number(String(profile.key || "").split(":")[1]);
        if (profileSlot !== 0 && profileSlot !== 1) continue;
        let parsed;
        try { parsed = JSON.parse(profile.value); } catch { continue; }
        this.send(server, { type: "profile", senderSlot: profileSlot, profile: parsed });
      }
      const start = this.getState("gameStart");
      if (start) this.send(server, { type: "gameStart", payload: start });
      const snapshot = this.getState("snapshot");
      if (snapshot) this.send(server, { type: "snapshot", data: snapshot });
      const paused = this.getState("paused");
      if (typeof paused === "boolean") this.send(server, { type: "pause", senderSlot: 0, state: paused });

      this.broadcast({ type: "presence", slot, online: true }, server);
      if (this.getState("gameStart") && [0, 1].every((peer) => this.ctx.getWebSockets(`p${peer}`).length > 0)) {
        this.setState("paused", false);
        this.broadcast({ type: "pause", senderSlot: 0, state: false });
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ ok: false, error: "NOT_FOUND" }, 404);
  }

  send(socket, value) {
    try { socket.send(JSON.stringify(value)); } catch {}
  }

  broadcast(value, except = null) {
    const text = JSON.stringify(value);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === except) continue;
      try { socket.send(text); } catch {}
    }
  }

  closeRoom(reason = "room closed") {
    this.setState("closed", true);
    this.broadcast({ type: "closed", reason });
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.close(4004, reason); } catch {}
    }
  }

  webSocketMessage(socket, message) {
    const attachment = socket.deserializeAttachment() || {};
    const slot = Number(attachment.slot);
    if (slot !== 0 && slot !== 1) {
      try { socket.close(4003, "invalid session"); } catch {}
      return;
    }
    if (typeof message !== "string" || new TextEncoder().encode(message).byteLength > MAX_WS_MESSAGE) {
      try { socket.close(4009, "message too large"); } catch {}
      return;
    }

    // Keep rate counters in the socket attachment so they survive DO hibernation.
    const now = Date.now();
    if (!Number.isFinite(attachment.rateStart) || now - attachment.rateStart >= 1_000) {
      attachment.rateStart = now;
      attachment.rateCount = 0;
    }
    attachment.rateCount = (attachment.rateCount || 0) + 1;
    socket.serializeAttachment(attachment);
    // The host normally sends ~30 msg/s (pose + snapshot); leave room for the
    // backlog a short mobile-network stall delivers all at once.
    if (attachment.rateCount > 150) {
      try { socket.close(4029, "rate limit"); } catch {}
      return;
    }

    let data;
    try { data = JSON.parse(message); } catch { return; }
    if (!data || typeof data.type !== "string" || this.isClosed()) return;

    if (data.type === "ping") {
      this.send(socket, { type: "pong", echo: Number(data.echo) || 0, serverTime: now });
      return;
    }

    if (data.type === "profile") {
      if (this.getState("gameStart")) return;
      const profile = safeProfile(data.profile);
      this.setState(`profile:${slot}`, profile);
      this.broadcast({ type: "profile", senderSlot: slot, profile, serverTime: now }, socket);
      return;
    }

    if (data.type === "move") {
      if (slot !== 1 || !this.getState("gameStart") || !Number.isSafeInteger(data.seq) || data.seq <= 0) return;
      this.broadcast({
        type: "move",
        senderSlot: slot,
        seq: Math.min(2_000_000_000, data.seq),
        data: safeMoveInput(data.data),
        serverTime: now,
      }, socket);
      return;
    }

    if (data.type === "input") {
      if (!this.getState("gameStart")) return;
      this.broadcast({ type: "input", senderSlot: slot, data: safeInput(data.data), serverTime: now }, socket);
      return;
    }

    // Only the authoritative host may publish the two tanks' visual transforms.
    // The packet intentionally contains position/orientation/velocity only.
    if (data.type === "pose") {
      if (slot !== 0 || !this.getState("gameStart")) return;
      const pose = safePose(data.data);
      if (!pose) return;
      this.broadcast({ type: "pose", senderSlot: slot, data: pose, serverTime: now }, socket);
      return;
    }

    if (data.type === "diagnostics") {
      if (!this.getState("gameStart")) return;
      const lastDiagnosticsAt = Number(attachment.lastDiagnosticsAt) || 0;
      if (now - lastDiagnosticsAt < 750) return;
      const diagnostics = safeDiagnostics(data.data);
      if (!diagnostics) return;
      attachment.lastDiagnosticsAt = now;
      socket.serializeAttachment(attachment);
      this.broadcast({ type: "diagnostics", senderSlot: slot, data: diagnostics, serverTime: now }, socket);
      return;
    }

    if (data.type === "action") {
      if (!this.getState("gameStart") || !["fire", "special"].includes(data.action)) return;
      this.broadcast({
        type: "action",
        senderSlot: slot,
        action: data.action,
        heavy: data.action === "fire" && data.heavy === true,
        serverTime: now,
      }, socket);
      return;
    }

    if (data.type === "gameStart") {
      if (slot !== 0 || this.getState("gameStart")) return;
      const profiles = [this.getState("profile:0"), this.getState("profile:1")];
      const online = [0, 1].every((peer) => this.ctx.getWebSockets(`p${peer}`).length > 0);
      if (!online) {
        this.send(socket, { type: "gameStartRejected", reason: "PEER_OFFLINE", serverTime: now });
        return;
      }
      if (profiles.some((profile) => !profile?.ready)) {
        this.send(socket, { type: "gameStartRejected", reason: "NOT_READY", serverTime: now });
        return;
      }
      const payload = safeGameStart(data.payload);
      if (!payload || payload.picks[0] !== profiles[0].tank || payload.picks[1] !== profiles[1].tank) {
        this.send(socket, { type: "gameStartRejected", reason: "INVALID_SETUP", serverTime: now });
        return;
      }
      this.setState("gameStart", payload);
      // Echo the accepted start to the host as an acknowledgement; both clients
      // begin only after the room has validated and persisted the shared setup.
      this.broadcast({ type: "gameStart", senderSlot: slot, payload, serverTime: now });
      return;
    }

    if (data.type === "snapshot") {
      if (slot !== 0) return;
      const snapshot = safeSnapshot(data.data);
      if (!snapshot) return;
      if (!this.lastSnapshotPersistAt || now - this.lastSnapshotPersistAt >= 500) {
        this.setState("snapshot", snapshot);
        this.lastSnapshotPersistAt = now;
      }
      this.broadcast({ type: "snapshot", senderSlot: slot, data: snapshot, serverTime: now }, socket);
      return;
    }

    if (data.type === "roundNext") {
      if (slot !== 0 || !this.getState("gameStart") || !Number.isInteger(data.seed)) return;
      this.broadcast({ type: "roundNext", senderSlot: slot, seed: (data.seed >>> 0) || 1, serverTime: now }, socket);
      return;
    }

    if (data.type === "pause") {
      if (!this.getState("gameStart")) return;
      const state = data.state === true;
      this.setState("paused", state);
      this.broadcast({ type: "pause", senderSlot: slot, state, serverTime: now }, socket);
      return;
    }

    if (data.type === "leave") {
      this.closeRoom(slot === 0 ? "host left" : "guest left");
      return;
    }
  }

  webSocketClose(socket, code, reason) {
    const attachment = socket.deserializeAttachment() || {};
    const slot = Number(attachment.slot);
    try { socket.close(code || 1000, reason || "closed"); } catch {}
    if (!this.isClosed() && (slot === 0 || slot === 1) && this.ctx.getWebSockets(`p${slot}`).length === 0) {
      this.broadcast({ type: "presence", slot, online: false });
    }
  }

  webSocketError(socket) {
    try { socket.close(1011, "socket error"); } catch {}
  }

  async alarm() {
    if (!this.ctx.getWebSockets().length) {
      this.ctx.storage.sql.exec("DELETE FROM players");
      this.ctx.storage.sql.exec("DELETE FROM room_state");
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + 3 * 60 * 60 * 1000);
  }
}
