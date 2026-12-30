import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

const probe = createServer();
await new Promise((resolveListen, reject) => {
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', resolveListen);
});
const port = probe.address().port;
await new Promise((resolveClose, reject) => probe.close((error) => error ? reject(error) : resolveClose()));
const dataDir = await mkdtemp(join(tmpdir(), 'maze-iran-check-'));
const root = resolve('.');
const child = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir, PUBLIC_DIR: resolve('public'), TRUST_PROXY: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childOutput = '';
child.stdout.on('data', (chunk) => { childOutput += chunk.toString(); });
child.stderr.on('data', (chunk) => { childOutput += chunk.toString(); });
const base = `http://127.0.0.1:${port}`;
const packetQueues = new WeakMap();
function installPacketQueue(socket) {
  const queue = [];
  const waiters = new Set();
  packetQueues.set(socket, { queue, waiters });
  socket.on('message', (data) => {
    let packet;
    try { packet = JSON.parse(data.toString()); } catch { return; }
    const waiter = [...waiters].find((item) => item.predicate(packet));
    if (waiter) {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(packet);
    } else queue.push(packet);
  });
  socket.on('close', () => {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('WebSocket closed before expected packet'));
    }
    waiters.clear();
  });
}
const waitPacket = (socket, predicate, timeoutMs = 3000) => new Promise((resolvePacket, rejectPacket) => {
  const state = packetQueues.get(socket);
  if (!state) return rejectPacket(new Error('Packet queue is not installed'));
  const queuedIndex = state.queue.findIndex(predicate);
  if (queuedIndex >= 0) return resolvePacket(state.queue.splice(queuedIndex, 1)[0]);
  const waiter = { predicate, resolve: resolvePacket, reject: rejectPacket, timer: null };
  waiter.timer = setTimeout(() => {
    state.waiters.delete(waiter);
    rejectPacket(new Error('Timed out waiting for expected WebSocket packet'));
  }, timeoutMs);
  state.waiters.add(waiter);
});
const connect = (room, token) => new Promise((resolveSocket, rejectSocket) => {
  const socket = new WebSocket(`${base.replace('http:', 'ws:')}/ws?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`);
  installPacketQueue(socket);
  const timer = setTimeout(() => { socket.terminate(); rejectSocket(new Error('WebSocket connection timeout')); }, 3000);
  socket.once('open', () => { clearTimeout(timer); resolveSocket(socket); });
  socket.once('error', (error) => { clearTimeout(timer); rejectSocket(error); });
});

let hostSocket;
let guestSocket;
try {
  let healthy = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) throw new Error(`Server exited early. ${childOutput}`);
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) {
        const body = await response.json();
        assert.equal(body.protocol, 5);
        healthy = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert.ok(healthy, `Server did not become healthy. ${childOutput}`);

  const page = await fetch(`${base}/maze-battle.html`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /maze-online-client\.js/);

  const createResponse = await fetch(`${base}/api/rooms`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'create' }),
  });
  assert.equal(createResponse.status, 200);
  const created = await createResponse.json();
  assert.equal(created.ok, true);
  assert.equal(created.slot, 0);
  hostSocket = await connect(created.room, created.token);
  const hostWelcome = await waitPacket(hostSocket, (packet) => packet.type === 'welcome');
  assert.equal(hostWelcome.protocol, 5);
  assert.equal(hostWelcome.slot, 0);

  const joinResponse = await fetch(`${base}/api/rooms`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'join', code: created.code }),
  });
  assert.equal(joinResponse.status, 200);
  const joined = await joinResponse.json();
  assert.equal(joined.slot, 1);
  guestSocket = await connect(joined.room, joined.token);
  const guestWelcome = await waitPacket(guestSocket, (packet) => packet.type === 'welcome');
  assert.equal(guestWelcome.protocol, 5);
  assert.equal(guestWelcome.slot, 1);
  await waitPacket(hostSocket, (packet) => packet.type === 'presence' && packet.slot === 1 && packet.online === true);

  const hostProfile = waitPacket(hostSocket, (packet) => packet.type === 'profile' && packet.senderSlot === 1 && packet.profile.ready === true);
  const guestProfile = waitPacket(guestSocket, (packet) => packet.type === 'profile' && packet.senderSlot === 0 && packet.profile.ready === true);
  hostSocket.send(JSON.stringify({ type: 'profile', profile: { tank: 1, ready: true, cfg: {} } }));
  guestSocket.send(JSON.stringify({ type: 'profile', profile: { tank: 2, ready: true, cfg: {} } }));
  await Promise.all([hostProfile, guestProfile]);

  const hostStart = waitPacket(hostSocket, (packet) => packet.type === 'gameStart' && packet.payload.seed === 12345);
  const guestStart = waitPacket(guestSocket, (packet) => packet.type === 'gameStart' && packet.payload.seed === 12345);
  hostSocket.send(JSON.stringify({ type: 'gameStart', payload: { picks: [1, 2], cfg: {}, seed: 12345 } }));
  await Promise.all([hostStart, guestStart]);

  const hostMove = waitPacket(hostSocket, (packet) => packet.type === 'move' && packet.seq === 1);
  guestSocket.send(JSON.stringify({ type: 'move', seq: 1, data: { u: true, f: true, m: 1, a: 0.5 } }));
  const move = await hostMove;
  assert.equal(move.data.u, true);
  assert.equal(Object.hasOwn(move.data, 'f'), false, 'movement payload must stay separated from other input fields');

  const guestPose = waitPacket(guestSocket, (packet) => packet.type === 'pose');
  hostSocket.send(JSON.stringify({ type: 'pose', data: { tanks: [
    { x: 10, y: 20, a: 0, vx: 1, vy: 2, om: 0 },
    { x: 30, y: 40, a: 1, vx: 3, vy: 4, om: 0 },
  ], moveSeq: 1 } }));
  const pose = await guestPose;
  assert.equal(pose.data.tanks[1].y, 40);
  assert.equal((await fetch(`${base}/health`)).status, 200);

  console.log('Iran Node backend smoke check passed: health, static page, room create/join, protocol v5, profiles, start handshake, movement relay, pose relay.');
} finally {
  for (const socket of [hostSocket, guestSocket]) {
    try { socket?.close(); } catch {}
  }
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([new Promise((resolveExit) => child.once('exit', resolveExit)), delay(3000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  await rm(dataDir, { recursive: true, force: true });
}
