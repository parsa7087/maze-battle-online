import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { MAX_WS_MESSAGE, safeInput, safeMoveInput, safePose, safeDiagnostics, safeSnapshot, safeProfile, safeGameStart } from './protocol.js';
import { db, DB_PATH, sql, getState, setState, roomIsClosed, sendJson, handleRooms } from './storage.js';

const ROOT = resolve(process.env.PUBLIC_DIR || 'public');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8080);
const ROOM_IDLE_MS = 3 * 60 * 60 * 1000;
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};
const sockets = new Map();
const socketMeta = new WeakMap();
const keyFor = (roomId, slot) => `${roomId}:${slot}`;
function sendSocket(ws, value) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(value)); } catch {}
}
function roomSockets(roomId) {
  return [sockets.get(keyFor(roomId, 0)), sockets.get(keyFor(roomId, 1))].filter(Boolean);
}
function broadcast(roomId, value, except = null) {
  for (const ws of roomSockets(roomId)) if (ws !== except) sendSocket(ws, value);
}
function closeRoom(roomId, reason = 'room closed') {
  setState(roomId, 'closed', true);
  broadcast(roomId, { type: 'closed', reason });
  for (const ws of roomSockets(roomId)) {
    try { ws.close(4004, reason); } catch {}
  }
}
function socketOnline(roomId, slot) { return sockets.has(keyFor(roomId, slot)); }
function onSocketMessage(ws, raw, isBinary) {
  const meta = socketMeta.get(ws);
  if (!meta) return;
  const { roomId, slot } = meta;
  if (isBinary) return ws.close(4009, 'text messages only');
  const text = raw.toString();
  if (Buffer.byteLength(text, 'utf8') > MAX_WS_MESSAGE) return ws.close(4009, 'message too large');
  const now = Date.now();
  if (now - meta.rateStart >= 1000) { meta.rateStart = now; meta.rateCount = 0; }
  meta.rateCount++;
  if (meta.rateCount > 150) return ws.close(4029, 'rate limit');
  let data;
  try { data = JSON.parse(text); } catch { return; }
  if (!data || typeof data.type !== 'string' || roomIsClosed(roomId)) return;
  if (now - meta.lastActivityPersistAt >= 10_000) {
    db.prepare('UPDATE rooms SET last_active_at=? WHERE room_id=?').run(now, roomId);
    meta.lastActivityPersistAt = now;
  }

  if (data.type === 'ping') return sendSocket(ws, { type: 'pong', echo: Number(data.echo) || 0, serverTime: now });
  if (data.type === 'profile') {
    if (getState(roomId, 'gameStart')) return;
    const profile = safeProfile(data.profile);
    setState(roomId, `profile:${slot}`, profile);
    return broadcast(roomId, { type: 'profile', senderSlot: slot, profile, serverTime: now }, ws);
  }
  if (data.type === 'move') {
    if (slot !== 1 || !getState(roomId, 'gameStart') || !Number.isSafeInteger(data.seq) || data.seq <= 0) return;
    return broadcast(roomId, { type: 'move', senderSlot: slot, seq: Math.min(2_000_000_000, data.seq), data: safeMoveInput(data.data), serverTime: now }, ws);
  }
  if (data.type === 'input') {
    if (!getState(roomId, 'gameStart')) return;
    return broadcast(roomId, { type: 'input', senderSlot: slot, data: safeInput(data.data), serverTime: now }, ws);
  }
  if (data.type === 'pose') {
    if (slot !== 0 || !getState(roomId, 'gameStart')) return;
    const pose = safePose(data.data);
    if (!pose) return;
    return broadcast(roomId, { type: 'pose', senderSlot: slot, data: pose, serverTime: now }, ws);
  }
  if (data.type === 'diagnostics') {
    if (!getState(roomId, 'gameStart') || now - meta.lastDiagnosticsAt < 750) return;
    const diagnostics = safeDiagnostics(data.data);
    if (!diagnostics) return;
    meta.lastDiagnosticsAt = now;
    return broadcast(roomId, { type: 'diagnostics', senderSlot: slot, data: diagnostics, serverTime: now }, ws);
  }
  if (data.type === 'action') {
    if (!getState(roomId, 'gameStart') || !['fire', 'special'].includes(data.action)) return;
    return broadcast(roomId, { type: 'action', senderSlot: slot, action: data.action, heavy: data.action === 'fire' && data.heavy === true, serverTime: now }, ws);
  }
  if (data.type === 'gameStart') {
    if (slot !== 0 || getState(roomId, 'gameStart')) return;
    const profiles = [getState(roomId, 'profile:0'), getState(roomId, 'profile:1')];
    if (![0, 1].every((peer) => socketOnline(roomId, peer))) return sendSocket(ws, { type: 'gameStartRejected', reason: 'PEER_OFFLINE', serverTime: now });
    if (profiles.some((profile) => !profile?.ready)) return sendSocket(ws, { type: 'gameStartRejected', reason: 'NOT_READY', serverTime: now });
    const payload = safeGameStart(data.payload);
    if (!payload || payload.picks[0] !== profiles[0].tank || payload.picks[1] !== profiles[1].tank) return sendSocket(ws, { type: 'gameStartRejected', reason: 'INVALID_SETUP', serverTime: now });
    setState(roomId, 'gameStart', payload);
    return broadcast(roomId, { type: 'gameStart', senderSlot: slot, payload, serverTime: now });
  }
  if (data.type === 'snapshot') {
    if (slot !== 0) return;
    const snapshot = safeSnapshot(data.data);
    if (!snapshot) return;
    if (now - meta.lastSnapshotPersistAt >= 500) {
      setState(roomId, 'snapshot', snapshot);
      meta.lastSnapshotPersistAt = now;
    }
    return broadcast(roomId, { type: 'snapshot', senderSlot: slot, data: snapshot, serverTime: now }, ws);
  }
  if (data.type === 'roundNext') {
    if (slot !== 0 || !getState(roomId, 'gameStart') || !Number.isInteger(data.seed)) return;
    return broadcast(roomId, { type: 'roundNext', senderSlot: slot, seed: (data.seed >>> 0) || 1, serverTime: now }, ws);
  }
  if (data.type === 'pause') {
    if (!getState(roomId, 'gameStart')) return;
    const state = data.state === true;
    setState(roomId, 'paused', state);
    return broadcast(roomId, { type: 'pause', senderSlot: slot, state, serverTime: now });
  }
  if (data.type === 'leave') closeRoom(roomId, slot === 0 ? 'host left' : 'guest left');
}

function attachSocket(ws, roomId, slot) {
  const key = keyFor(roomId, slot);
  const old = sockets.get(key);
  sockets.set(key, ws);
  const connectedAt = Date.now();
  const meta = { roomId, slot, rateStart: connectedAt, rateCount: 0, lastDiagnosticsAt: 0, lastSnapshotPersistAt: 0, lastActivityPersistAt: connectedAt };
  socketMeta.set(ws, meta);
  if (old && old !== ws) { try { old.close(4001, 'replaced by reconnect'); } catch {} }

  sendSocket(ws, { type: 'welcome', slot, protocol: 5 });
  for (const peerSlot of [0, 1]) sendSocket(ws, { type: 'presence', slot: peerSlot, online: socketOnline(roomId, peerSlot) });
  for (const row of sql.profiles.all(roomId)) {
    const profileSlot = Number(String(row.key || '').split(':')[1]);
    if (profileSlot !== 0 && profileSlot !== 1) continue;
    try { sendSocket(ws, { type: 'profile', senderSlot: profileSlot, profile: JSON.parse(row.value) }); } catch {}
  }
  const start = getState(roomId, 'gameStart');
  if (start) sendSocket(ws, { type: 'gameStart', payload: start });
  const snapshot = getState(roomId, 'snapshot');
  if (snapshot) sendSocket(ws, { type: 'snapshot', data: snapshot });
  const paused = getState(roomId, 'paused');
  if (typeof paused === 'boolean') sendSocket(ws, { type: 'pause', senderSlot: 0, state: paused });
  broadcast(roomId, { type: 'presence', slot, online: true }, ws);
  if (start && [0, 1].every((peer) => socketOnline(roomId, peer))) {
    setState(roomId, 'paused', false);
    broadcast(roomId, { type: 'pause', senderSlot: 0, state: false });
  }
  ws.on('message', (message, isBinary) => onSocketMessage(ws, message, isBinary));
  ws.on('close', () => {
    if (sockets.get(key) !== ws) return;
    sockets.delete(key);
    if (!roomIsClosed(roomId)) broadcast(roomId, { type: 'presence', slot, online: false });
  });
  ws.on('error', () => { try { ws.close(1011, 'socket error'); } catch {} });
}

const MIME = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png', '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg', '.webp':'image/webp', '.ico':'image/x-icon', '.woff':'font/woff', '.woff2':'font/woff2',
  '.mp3':'audio/mpeg', '.ogg':'audio/ogg', '.wav':'audio/wav', '.mp4':'video/mp4',
};
function serveStatic(req, res, pathname) {
  if (!['GET', 'HEAD'].includes(req.method)) return sendJson(res, { ok: false, error: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'GET, HEAD' });
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return sendJson(res, { ok: false, error: 'BAD_PATH' }, 400); }
  if (decoded === '/maze-battle.html' || decoded === '/') decoded = '/index.html';
  const file = resolve(ROOT, `.${decoded}`);
  if (file !== ROOT && !file.startsWith(`${ROOT}${sep}`)) return sendJson(res, { ok: false, error: 'NOT_FOUND' }, 404);
  const stream = createReadStream(file);
  stream.on('open', () => {
    const ext = extname(file).toLowerCase();
    const cache = ext === '.html' ? 'no-cache' : file.endsWith('maze-online-client.js') ? 'public, max-age=3600' : 'public, max-age=300';
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': cache, 'x-content-type-options': 'nosniff' });
    if (req.method === 'HEAD') { stream.destroy(); res.end(); } else stream.pipe(res);
  });
  stream.on('error', (error) => {
    if (res.headersSent) return res.destroy(error);
    sendJson(res, { ok: false, error: error.code === 'ENOENT' ? 'NOT_FOUND' : 'FILE_ERROR' }, error.code === 'ENOENT' ? 404 : 500);
  });
}

const httpServer = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') { res.writeHead(204, JSON_HEADERS); return res.end(); }
  if (url.pathname === '/health' && req.method === 'GET') return sendJson(res, { ok: true, service: 'maze-battle-online-node', protocol: 5, time: Date.now() });
  if (url.pathname === '/api/rooms' && req.method === 'POST') return handleRooms(req, res);
  if (url.pathname === '/api/rooms') return sendJson(res, { ok: false, error: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'POST, OPTIONS' });
  if (url.pathname === '/ws') return sendJson(res, { ok: false, error: 'WEBSOCKET_REQUIRED' }, 426);
  serveStatic(req, res, url.pathname);
});
const wsServer = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE, perMessageDeflate: false });
httpServer.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`); } catch { socket.destroy(); return; }
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const roomId = url.searchParams.get('room') || '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(roomId)) { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
  const room = sql.getRoomById.get(roomId);
  const token = url.searchParams.get('token') || '';
  const player = sql.getPlayer.get(roomId, token);
  if (!room || room.expires_at <= Date.now() || roomIsClosed(roomId)) { socket.write('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
  if (!player) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
  wsServer.handleUpgrade(req, socket, head, (ws) => attachSocket(ws, roomId, Number(player.slot)));
});

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  db.prepare('DELETE FROM rooms WHERE expires_at < ?').run(now);
  const old = db.prepare('SELECT room_id FROM rooms WHERE last_active_at < ?').all(now - ROOM_IDLE_MS);
  for (const row of old) if (!roomSockets(row.room_id).length) sql.deleteRoom.run(row.room_id);
  db.prepare('DELETE FROM api_rates WHERE window_start < ?').run(now - 24 * 60 * 60 * 1000);
}, 5 * 60 * 1000);
cleanupTimer.unref();

httpServer.listen(PORT, HOST, () => {
  console.log(`Maze Battle Node server listening on http://${HOST}:${PORT}`);
  console.log(`Static root: ${ROOT}`);
  console.log(`SQLite database: ${DB_PATH}`);
});

function shutdown(signal) {
  console.log(`${signal}: closing Maze Battle server`);
  clearInterval(cleanupTimer);
  for (const ws of sockets.values()) { try { ws.close(1012, 'server restarting'); } catch {} }
  httpServer.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
