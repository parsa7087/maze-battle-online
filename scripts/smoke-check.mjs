import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const client = await readFile(new URL('../public/maze-online-client.js', import.meta.url), 'utf8');
const worker = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
const wrangler = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
const assetHeaders = await readFile(new URL('../public/_headers', import.meta.url), 'utf8');
const readme = await readFile(new URL('../README-fa.md', import.meta.url), 'utf8');

// UI and online protocol wiring.
assert.match(wrangler, /run_worker_first\s*=\s*false/, 'static assets are served before the Worker by default');
assert.match(assetHeaders, /^\/maze-online-client\.js\s*\n\s+Cache-Control:\s*public,\s*max-age=3600/im, 'browser can reuse the versioned online client for one hour');
assert.match(html, /maze-online-client\.js\?v=\d+/, 'online client URL is versioned to avoid stale cached scripts');
const soundTick = html.slice(html.indexOf('function soundTick('), html.indexOf("for(const ev of['pointerdown','keydown'])"));
assert.match(soundTick, /e\.out\.gain\.setTargetAtTime\([^;]+,t,\.045\)/, 'engine gain responds with a shorter local audio ramp');
assert.match(soundTick, /e\.e\.playbackRate\.setTargetAtTime\([^;]+,t,\.07\)/, 'engine pitch responds with a shorter local audio ramp');
assert.match(soundTick, /e\.lp\.frequency\.setTargetAtTime\([^;]+,t,\.07\)/, 'engine tone responds with a shorter local audio ramp');
assert.match(soundTick, /e\.tr\.gain\.setTargetAtTime\([^;]+,t,\.035\)/, 'track gain responds with a shorter local audio ramp');
assert.match(soundTick, /e\.k\.playbackRate\.setTargetAtTime\([^;]+,t,\.055\)/, 'track rate responds with a shorter local audio ramp');
assert.match(soundTick, /e\.pan\.pan\.setTargetAtTime\([^;]+,t,\.05\)/, 'engine panning follows movement faster');
assert.match(html, /function fire_s\(/, 'one-shot audio synthesis remains present');
assert.match(html, /id="online"/, 'existing online room dialog is retained');
assert.match(html, /id="onServer"/, 'server URL setting exists');
assert.match(html, /maze-online-client\.js/, 'online client is loaded');
assert.match(html, /function powers\(d\)/, 'original pickup gameplay loop remains present');
assert.match(html, /function paintItem\(it/, 'pickup visuals can be updated from remote snapshots');
assert.match(html, /function syncOnlineMeteors\(states\)/, 'meteor visuals can be reconciled from snapshots');
assert.match(html, /function syncOnlineWalls\(states\)/, 'destructible walls can be reconciled from snapshots');

// Host-authoritative simulation: only slot zero runs gameplay update.
assert.ok(client.includes('update = function (delta)') && /if \(NET\.slot !== 0\) \{[\s\S]*?guestStep\(delta\);[\s\S]*?return;[\s\S]*?NET\.inSimulation = true;/.test(client), 'guest renders smoothed host movement without advancing gameplay simulation');
assert.match(client, /f: !!keys\[p\.k\[4\]\] \|\| !!j\.f/, 'held keyboard/touch fire is included in guest input');
assert.match(client, /keys\[control\.k\[index\]\] = 1/, 'online keydown preserves held key state');
assert.match(client, /keys\[control\.k\[index\]\] = 0/, 'online keyup clears held key state');
assert.match(client, /meteors: meteors\.slice/, 'host snapshots include meteor state');
assert.match(client, /champ: Number\.isInteger\(champ\?\.i\)/, 'host snapshots include match champion identity');
assert.match(client, /mapSeed: NET\.roundSeed >>> 0/, 'snapshots retain the deterministic map seed for the active round');
assert.match(client, /NET\.restoring && Number\.isInteger\(data\.mapSeed\)/, 'refresh recovery rebuilds the exact active round map');
assert.match(client, /NET\.lastPongAt = Date\.now\(\)/, 'heartbeat timeout starts counting immediately after socket open');
assert.match(client, /previousAlive\[index\] && !tank\.alive/, 'guest recreates tank destruction visuals from authoritative state');
assert.match(client, /previousOver <= 1\.5 && over > 1\.5 && !cine/, 'guest restores the round result card when receiving the end state');
assert.match(client, /type: 'roundNext', seed: NET\.rngState >>> 0/, 'round transitions carry the authoritative random seed');
assert.match(client, /NET\.rngState = \(packet\.seed >>> 0\) \|\| 1/, 'guest restores the next-round seed before map generation');
assert.match(client, /function restoreLobbyProfile\(\)/, 'same-tab lobby recovery restores the player profile');
assert.match(client, /const originalOpt = opt/, 'host map/rule changes are persisted for lobby recovery');
assert.match(client, /syncOnlineEnvironment\(0\.1\)/, 'guest updates map weather visuals from snapshots');
assert.match(client, /type: 'snapshot'/, 'host publishes snapshots');
assert.match(client, /function showNetBadge\(/, 'connection badge helper is defined (a missing definition aborts match start)');
assert.match(worker, /rateCount > 150/, 'rate limit tolerates a short network stall');
assert.match(client, /function sendPose\(\)/, 'host publishes a separate movement-transform packet');
assert.match(client, /timelines\[index\]\.sample\(time, dt, localNoPrediction \? \{ minDelay: 10, maxDelay: 30, maxAhead: 0 \} : undefined\)/, 'guest renders timestamped movement through interpolation with an optional low-latency local buffer');
assert.match(client, /function predictOwn\(tank, target, dt, time\)/, 'guest predicts only its own movement locally');
assert.match(client, /NetMotion\.estimateOneWayMs\(pathRtt, 1000 \/ 60\)/, 'guest reconciliation uses estimated one-way pose age');
assert.match(client, /om: Number\(tank\?\.om\) \|\| 0/, 'host pose includes angular velocity for local prediction');
assert.ok(client.includes('function observeNetworkTiming(packet)'), 'jitter is estimated from server-stamped packet arrivals');
assert.match(client, /if \(NET\.slot !== 0\) \{\s*const started = DEBUG \? performance\.now\(\) : 0;[\s\S]*?stats\.updates\+\+;/, 'guest interpolation time contributes to the measured update cost');
assert.ok(client.includes("send({ type: 'diagnostics', data: diag })"), 'debug mode sends a one-second telemetry sample');
assert.ok(client.includes("packet.type === 'diagnostics'"), 'client receives peer metrics');
assert.ok(client.includes('audioBaseMs: audioBaseSupported ? audioContext.baseLatency * 1000 : 0'), 'debug panel measures local AudioContext base latency');
assert.ok(client.includes('audioOutputMs: audioOutputSupported ? audioContext.outputLatency * 1000 : 0'), 'debug panel measures local audio output latency when supported');
assert.ok(client.includes('PEER AUDIO --'), 'debug panel displays peer audio telemetry separately');
assert.ok(client.includes('PEER fps -- (no recent telemetry)'), 'debug panel displays a separate peer FPS line');
assert.doesNotMatch(client, /shot\.x \+=|shot\.y \+=/, 'guest movement path does not advance projectile simulation');
assert.match(client, /NET\.poseTimer = setInterval[\s\S]*?sendPose\(\)/, 'movement transforms are sent on a dedicated timer');
assert.match(client, /packet\.type === 'pose'[\s\S]*?applyPose\(packet\.data\)/, 'guest applies host movement transforms');
assert.ok(client.includes('setTarget(index, state)') && client.includes('tank.vx = state.vx') && client.includes('tank.vy = state.vy'), 'pose application queues position targets and updates only movement velocity directly');
assert.match(client, /NET\.startPending = true/, 'host waits for server start acknowledgement');
assert.match(client, /type === 'gameStartRejected'/, 'client handles rejected start attempts');
assert.match(client, /NET\.peerOnline\[1\]/, 'host start path checks peer presence');
assert.doesNotMatch(client, /addEventListener\(['"]beforeunload['"]/, 'refresh does not send an explicit room-leave packet');
assert.doesNotMatch(client, /fixedStep\s*=\s*1\s*\/\s*30/, 'removed the unsound second fixed-step simulation');

// Server-side validation, persistence and recovery.
assert.match(worker, /class RoomDirectory extends DurableObject/, 'room directory Durable Object exists');
assert.match(worker, /class GameRoom extends DurableObject/, 'per-room Durable Object exists');
assert.match(worker, /url\.pathname === "\/maze-battle\.html"/, 'legacy game entry URL is routed to the packaged index page');
assert.match(worker, /type: "welcome", slot, protocol: 5/, 'server advertises protocol v5 for movement-only input');
assert.match(client, /Number\(packet\.protocol\) !== 5/, 'client rejects incompatible room protocol versions');
assert.match(client, /function sendMoveInput\(force = false\)/, 'guest sends movement independently from fire state');
assert.match(client, /function applyMoveInput\(slot, data, seq\)/, 'host applies validated movement-only input');
assert.match(client, /const value = \{ f: localInput\(\)\.f \}/, 'held-fire channel keeps its original polling cadence');
assert.match(client, /NET\.poseTimer = setInterval[\s\S]*?sendPose\(\);?\s*\}, 1000 \/ 60\)/, 'host publishes movement poses at display cadence');
assert.match(client, /moveRtt: Number\(NET\.moveRtt\)/, 'debug panel reports control-to-authoritative-pose RTT');
assert.match(client, /minDelay: 10, maxDelay: 30, maxAhead: 0/, 'local prediction-off view uses a short buffer without forward extrapolation');
assert.match(worker, /acceptWebSocket/, 'room server accepts hibernatable WebSockets');
assert.match(worker, /api_rates/, 'API rate limits are persisted in SQLite');
assert.match(worker, /f: input\.f === true/, 'server validates held-fire input');
assert.match(worker, /function safeMoveInput\(value\)/, 'server allowlists directional/joystick movement fields separately from fire');
assert.match(worker, /data.type === "move"[\s\S]*?slot !== 1/, 'only guest movement input is relayed to the host');
assert.match(worker, /function safePose\(value\)/, 'server has a dedicated movement-pose sanitizer');
assert.match(worker, /function safeDiagnostics\(value\)/, 'server allowlists diagnostic numeric fields');
assert.match(worker, /audioBaseMs: clamp\(value\.audioBaseMs/, 'server bounds AudioContext base-latency telemetry');
assert.match(worker, /audioOutputMs: clamp\(value\.audioOutputMs/, 'server bounds AudioContext output-latency telemetry');
assert.match(worker, /predictionAgeMs: clamp\(value\.predictionAgeMs/, 'server bounds prediction-age telemetry');
assert.match(worker, /om: clamp\(tank\.om, -30, 30, 0\)/, 'server sanitizes movement angular velocity');
assert.match(worker, /data.type === "diagnostics"[\s\S]*?lastDiagnosticsAt/, 'diagnostic relay is rate-limited per socket');
assert.match(worker, /data\.type === "pose"[\s\S]*?slot !== 0/, 'only the authoritative host can relay movement poses');
assert.match(worker, /Array\.isArray\(value\.meteors\)/, 'server sanitizes meteor snapshots');
assert.match(worker, /this\.setState\(\"paused\", false\)/, 'server resumes the room when both authenticated peers reconnect');
assert.match(worker, /lastSnapshotPersistAt >= 500/, 'snapshot recovery persistence is throttled while live relay remains frequent');
assert.match(worker, /Number\.isInteger\(data\.seed\)/, 'server validates round-transition seeds');
assert.match(worker, /"mapSeed"/, 'server snapshots preserve the active round map seed');
assert.match(worker, /seed: \(data\.seed >>> 0\) \|\| 1/, 'server relays a sanitized authoritative round seed');
assert.match(worker, /this\.send\(socket, \{ type: "gameStartRejected"/, 'server reports rejected starts to the host');
assert.match(worker, /this\.broadcast\(\{ type: "gameStart"[\s\S]*?\}\);/, 'server broadcasts accepted start to both players');
assert.match(worker, /const snapshot = this\.getState\("snapshot"\);[\s\S]*?this\.send\(server, \{ type: "snapshot"/, 'reconnecting clients receive the latest stored snapshot');
assert.match(wrangler, /new_sqlite_classes = \["RoomDirectory", "GameRoom"\]/, 'SQLite Durable Object migration is configured');
assert.match(readme, /میزبانِ بازی شبیه‌سازی مسابقه را اجرا می‌کند/, 'documentation explains the actual authority model');
assert.match(readme, /تست واقعی دو دستگاه/, 'documentation does not overstate what static checks prove');

// Parse every inline script embedded in the full game HTML, not only the online bridge.
const temp = await mkdtemp(join(tmpdir(), 'maze-battle-check-'));
try {
  const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  let checkedInlineScripts = 0;
  for (let index = 0; index < scriptMatches.length; index++) {
    const body = scriptMatches[index][2];
    if (!body.trim()) continue;
    const file = join(temp, `inline-${index}.js`);
    await writeFile(file, body, 'utf8');
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `inline HTML script ${index} parses: ${result.stderr || result.stdout}`);
    checkedInlineScripts++;
  }
  assert.ok(checkedInlineScripts >= 4, 'expected multiple inline game scripts to be checked');
} finally {
  await rm(temp, { recursive: true, force: true });
}

// Exercise the real protocol sanitizers without needing Cloudflare's runtime.
const workerForUnitTest = worker
  .replace('import { DurableObject } from "cloudflare:workers";', 'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')
  + '\nexport { safeInput, safeMoveInput, safePose, safeDiagnostics, safeSnapshot, safeProfile, safeGameStart, readJson };\n';
const workerModuleUrl = `data:text/javascript;base64,${Buffer.from(workerForUnitTest).toString('base64')}`;
const { safeInput, safeMoveInput, safePose, safeDiagnostics, safeSnapshot, safeProfile, safeGameStart, readJson } = await import(workerModuleUrl);

const cleanInput = safeInput({ u: true, d: 1, m: 4, a: 10, f: true, injected: 'ignored' });
assert.deepEqual(cleanInput, { u: true, d: false, l: false, r: false, m: 1, a: Math.PI, f: true });
const cleanMoveInput = safeMoveInput({ u: true, d: false, l: true, r: false, m: 2, a: 9, f: true, injected: "ignored" });
assert.deepEqual(cleanMoveInput, { u: true, d: false, l: true, r: false, m: 1, a: Math.PI });
assert.equal("f" in cleanMoveInput, false, "movement-only channel cannot carry fire state");

const cleanPose = safePose({
  tanks: [
    { x: 120, y: 240, a: 0.5, vx: 30, vy: -40, om: 1.5, injected: "ignored" },
    { x: -70, y: 90, a: -1, vx: 0, vy: 12, om: -0.75 },
  ],
  shots: [{ shouldNotBeForwarded: true }],
  moveSeq: 17,
});
assert.deepEqual(cleanPose, {
  tanks: [
    { x: 120, y: 240, a: 0.5, vx: 30, vy: -40, om: 1.5 },
    { x: -70, y: 90, a: -1, vx: 0, vy: 12, om: -0.75 },
  ],
  moveSeq: 17,
});
assert.equal(safePose({ tanks: [{ x: "120", y: 240, a: 0 }, {}] }), null);
const cleanDiagnostics = safeDiagnostics({
  fps: 61.5, frameAvg: 16.2, frameP95: 18.4, frameMax: 42, slow: 2,
  updateMs: 1.3, drawMs: 4.2, parseMs: 0.4, applyMs: 2.8,
  messages: 18, snapshot: 10, pose: 20, superseded: 1, stale: 0,
  rtt: 48, moveRtt: 162, predictionAgeMs: 73, audioRunning: true, audioBaseSupported: true, audioBaseMs: 12.5,
  audioOutputSupported: true, audioOutputMs: 28.5, jitter: 5.5, bufferMs: 115, prediction: true, injected: "ignored",
});
assert.deepEqual(cleanDiagnostics, {
  fps: 61.5, frameAvg: 16.2, frameP95: 18.4, frameMax: 42, slow: 2,
  updateMs: 1.3, drawMs: 4.2, parseMs: 0.4, applyMs: 2.8,
  messages: 18, snapshot: 10, pose: 20, superseded: 1, stale: 0,
  rtt: 48, moveRtt: 162, predictionAgeMs: 73, audioRunning: true, audioBaseSupported: true, audioBaseMs: 12.5,
  audioOutputSupported: true, audioOutputMs: 28.5, jitter: 5.5, bufferMs: 115, prediction: true,
});
assert.equal(safeDiagnostics({ fps: "60", frameAvg: 16 }), null);
assert.equal(safeDiagnostics({ fps: 900, frameAvg: 9000 }).fps, 240);
assert.equal(safeDiagnostics({ fps: 900, frameAvg: 9000 }).frameAvg, 1000);
const boundedPose = safePose({
  tanks: [
    { x: 9000, y: -9000, a: Math.PI * 3, vx: 9000, vy: -9000 },
    { x: 0, y: 0, a: 0 },
  ],
});
assert.deepEqual(boundedPose.tanks[0], {
  x: 5000, y: -5000, a: -Math.PI, vx: 2000, vy: -2000, om: 0,
});

const cleanProfile = safeProfile({ tank: 99, ready: true, cfg: { h: 9999, m: 7, w: 99, unknown: 1 } });
assert.equal(cleanProfile.tank, 14);
assert.equal(cleanProfile.ready, true);
assert.equal(cleanProfile.cfg.h, 995);
assert.equal(cleanProfile.cfg.m, 7);
assert.equal('unknown' in cleanProfile.cfg, false);

const start = safeGameStart({ picks: [2, 4], seed: 123, cfg: { m: 3, w: 10 } });
assert.deepEqual(start.picks, [2, 4]);
assert.equal(start.seed, 123);
assert.equal(safeGameStart({ picks: [2], seed: 123 }), null);

const snapshot = safeSnapshot({
  tanks: [{ x: 15, hp: 100, alive: true, rammed: [0, 1], injected: { bad: true } }, { x: 20, hp: 100 }],
  shots: [{ id: 8, x: 42, w: 'heavy', injected: 'bad' }],
  barrels: [{ id: 3, x: 7, y: 9, fuse: 1 }],
  walls: [[1, 2, 30, 8, 2]],
  items: [{ id: 5, k: 'hp', c: '#fff', x: 10, y: 11, t: 1 }],
  meteors: [{ id: 6, x: 30, y: 40, t: 0.8, T: 1.4, size: 12 }],
  score: [2, 1, 0], wind: [2, -2], msg: 'x'.repeat(250), champ: 1, rng: 99, mapSeed: 77,
});
assert.ok(snapshot);
assert.equal(snapshot.tanks[0].x, 15);
assert.equal('injected' in snapshot.tanks[0], false);
assert.deepEqual(snapshot.tanks[0].rammed, [0, 1]);
assert.equal(snapshot.shots[0].id, 8);
assert.equal('injected' in snapshot.shots[0], false);
assert.equal(snapshot.meteors[0].id, 6);
assert.equal(snapshot.champ, 1);
assert.equal(snapshot.mapSeed, 77);
assert.deepEqual(snapshot.wind, [1, -1]);
assert.equal(snapshot.msg.length, 180);

const manyShots = Array.from({ length: 100 }, (_, id) => ({
  id, x: 1, y: 2, vx: 3, vy: 4, age: 5, i: 0, c: 'x'.repeat(80), w: 'y'.repeat(80),
  dm: 1, tri: 1, fan: 1, noself: 1, z: 1, vz: 1, spin: 1, wob: 1, life: 1, dead: 1, spent: 1, safe: 1, rico: 1,
}));
const boundedSnapshot = safeSnapshot({ tanks: [{}, {}], shots: manyShots });
assert.ok(boundedSnapshot);
assert.ok(new TextEncoder().encode(JSON.stringify(boundedSnapshot)).byteLength < 48_000);
assert.equal(boundedSnapshot.shots[0].c.length, 48, 'snapshot strings are length-limited');

assert.deepEqual(await readJson(new Request('https://local.test', { method: 'POST', body: '{"ok":true}' })), { ok: true });
await assert.rejects(
  readJson(new Request('https://local.test', { method: 'POST', body: 'x'.repeat(5000) }), 100),
  /BODY_TOO_LARGE/,
  'streaming JSON reader rejects oversized request bodies',
);

console.log('Maze Battle online checks passed (syntax, protocol, sanitizer and HTML scripts).');
