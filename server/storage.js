import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

const DATA_DIR = resolve(process.env.DATA_DIR || 'data');
export const DB_PATH = resolve(process.env.DB_PATH || `${DATA_DIR}/maze.sqlite`);
const ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};
await mkdir(DATA_DIR, { recursive: true });
await mkdir(resolve(DB_PATH, '..'), { recursive: true });
export const db = new DatabaseSync(DB_PATH, { timeout: 5000 });
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS players (
    room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
    slot INTEGER NOT NULL CHECK(slot IN (0,1)), token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
    PRIMARY KEY(room_id, slot)
  );
  CREATE TABLE IF NOT EXISTS room_state (
    room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
    key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(room_id, key)
  );
  CREATE TABLE IF NOT EXISTS api_rates (ip TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS rooms_expiry_idx ON rooms(expires_at);
`);
export const sql = {
  insertRoom: db.prepare('INSERT INTO rooms(room_id,code,created_at,expires_at,last_active_at) VALUES(?,?,?,?,?)'),
  getRoomByCode: db.prepare('SELECT room_id,expires_at FROM rooms WHERE code=? AND expires_at>?'),
  getRoomById: db.prepare('SELECT room_id,expires_at FROM rooms WHERE room_id=?'),
  insertPlayer: db.prepare('INSERT OR IGNORE INTO players(room_id,slot,token,created_at) VALUES(?,?,?,?)'),
  getPlayer: db.prepare('SELECT slot FROM players WHERE room_id=? AND token=?'),
  slotExists: db.prepare('SELECT 1 AS yes FROM players WHERE room_id=? AND slot=?'),
  getState: db.prepare('SELECT value FROM room_state WHERE room_id=? AND key=?'),
  setState: db.prepare('INSERT INTO room_state(room_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(room_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at'),
  profiles: db.prepare("SELECT key,value FROM room_state WHERE room_id=? AND key LIKE 'profile:%'"),
  deleteRoom: db.prepare('DELETE FROM rooms WHERE room_id=?'),
  rateGet: db.prepare('SELECT count,window_start FROM api_rates WHERE ip=?'),
  rateUpsert: db.prepare('INSERT INTO api_rates(ip,window_start,count) VALUES(?,?,1) ON CONFLICT(ip) DO UPDATE SET count=CASE WHEN excluded.window_start-api_rates.window_start>=60000 THEN 1 ELSE api_rates.count+1 END, window_start=CASE WHEN excluded.window_start-api_rates.window_start>=60000 THEN excluded.window_start ELSE api_rates.window_start END'),
};
export function createRoomTx(now) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const roomId = randomUUID();
    const code = String(1000 + randomBytes(2).readUInt16BE(0) % 9000);
    db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = sql.insertRoom.run(roomId, code, now, now + ROOM_TTL_MS, now);
      if (Number(inserted.changes) !== 1) { db.exec('ROLLBACK'); continue; }
      const token = randomBytes(32).toString('hex');
      sql.insertPlayer.run(roomId, 0, token, now);
      db.exec('COMMIT');
      return { ok: true, code, room: roomId, token, slot: 0 };
    } catch (error) {
      db.exec('ROLLBACK');
      if (String(error?.message || '').includes('UNIQUE')) continue;
      throw error;
    }
  }
  return { ok: false, error: 'ROOMS_BUSY', status: 503 };
}
export function getState(roomId, key) {
  const row = sql.getState.get(roomId, key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}
export function setState(roomId, key, value) { sql.setState.run(roomId, key, JSON.stringify(value), Date.now()); }
export function roomIsClosed(roomId) { return getState(roomId, 'closed') === true; }
function makeJson(data, status = 200, headers = {}) {
  return { status, headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(data) };
}
export function sendJson(res, data, status = 200, headers = {}) {
  const out = makeJson(data, status, headers);
  res.writeHead(out.status, out.headers);
  res.end(out.body);
}
async function readJsonBody(req, maxBytes = 4096) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > maxBytes) throw new Error('BODY_TOO_LARGE');
  let total = 0; const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
function clientIp(req) {
  // Gerdoo appends the address observed by its trusted gateway to the RIGHT
  // side of X-Forwarded-For. Never trust values supplied on the left by clients.
  // Keep proxy trust disabled by default for deployments outside that setup.
  if (process.env.TRUST_PROXY === '1') {
    const forwarded = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const trustedAddress = forwarded.at(-1);
    if (trustedAddress && trustedAddress.length <= 64) return trustedAddress;
  }
  return String(req.socket.remoteAddress || 'unknown').slice(0, 64);
}
export function handleRooms(req, res) {
  const now = Date.now();
  const ip = clientIp(req);
  sql.rateUpsert.run(ip, now);
  const rate = sql.rateGet.get(ip);
  if (rate?.count > 18) {
    return sendJson(res, { ok: false, error: 'RATE_LIMITED', retryAfter: Math.max(1, Math.ceil((60000 - (now - rate.window_start)) / 1000)) }, 429);
  }
  db.prepare('DELETE FROM rooms WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM api_rates WHERE window_start < ?').run(now - 24 * 60 * 60 * 1000);
  readJsonBody(req, 2048).then((body) => {
    if (!body || !['create', 'join'].includes(body.action)) return sendJson(res, { ok: false, error: 'INVALID_ACTION' }, 400);
    if (body.action === 'create') {
      const created = createRoomTx(now);
      return sendJson(res, created, created.status || 200);
    }
    const code = String(body.code || '').replace(/\D/g, '').slice(0, 4);
    if (!/^\d{4}$/.test(code)) return sendJson(res, { ok: false, error: 'INVALID_CODE' }, 400);
    const room = sql.getRoomByCode.get(code, now);
    if (!room) return sendJson(res, { ok: false, error: 'ROOM_NOT_FOUND' }, 404);
    if (roomIsClosed(room.room_id)) {
      sql.deleteRoom.run(room.room_id);
      return sendJson(res, { ok: false, error: 'ROOM_NOT_FOUND' }, 404);
    }
    const token = randomBytes(32).toString('hex');
    const claimed = sql.insertPlayer.run(room.room_id, 1, token, now);
    if (Number(claimed.changes) !== 1) return sendJson(res, { ok: false, error: 'ROOM_FULL' }, 409);
    return sendJson(res, { ok: true, code, room: room.room_id, token, slot: 1 });
  }).catch((error) => {
    if (!res.headersSent) sendJson(res, { ok: false, error: error.message === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'INVALID_JSON' }, 400);
  });
}
