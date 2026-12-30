import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

// Stubs for the game globals that guest-fx.js calls. Every effect call is logged.
const log = [];
const spy = (name) => (...args) => { log.push([name, ...args]); };
for (const name of ['bit', 'boom', 'puff', 'wave', 'ringWave', 'popNum', 'ricochet', 'flash', 'glowFloor', 'scorch', 'crater', 'toast', 'banner', 'sfx', 'shatter', 'damageFx', 'record']) globalThis[name] = spy(name);
const tank = () => ({ x: 100, y: 100, a: 0, vx: 0, vy: 0, hp: 300, max: 300, alive: 1, cd: 0, sh: 0, p: { c: '#f00' }, spec: { id: 'panther', sp: 'heavy', mz: [40], sc: [1] } });
const material = () => ({ opacity: 1, dispose() {} });
Object.assign(globalThis, {
  tanks: [tank(), { ...tank(), x: 300 }], walls: [], sands: [], meteors: [], embers: [], bits: [], BN: 500, lite: false,
  ev: { waves: [], marks: [], on: 0, a: 0 }, over: 0, cine: null, age: 0, rainAt: 1e9, shake: 0, stopT: 0, endBy: null,
  W: 700, H: 700, S: 100, T: { dust: '#000' }, THEMES: [], EVS: [], ITEM: { sh: [] }, smoke: {}, fire_: {},
  rnd: (a) => a, hex: (c) => c, fa: String, near: () => ({ l: 999 }), anywhere: () => [0, 0],
  level: { remove: spy('remove') }, disc: () => ({ material: material() }),
  hitFx: (...args) => { log.push(['hitFx', ...args]); globalThis.stopT = 0.1; },
});

await import('../public/guest-fx.js');
const fx = globalThis.GuestFx;
const count = (name) => log.filter((c) => c[0] === name).length;
const clear = () => { log.length = 0; };

let t = 1000;
const world = (over = {}) => ({ t: (t += 100), round: 1, mapSeed: 7, over: 0, msg: '', tanks: [tank(), { ...tank(), x: 300 }], shots: [], barrels: [], meteors: [], items: [], walls: [], ...over });
const shot = (id, extra = {}) => ({ id, i: 0, x: 150, y: 100, vx: 400, vy: 0, ...extra });

// First view (also late join): silent.
fx.reset(); clear();
fx.observe(world({ shots: [shot(1)] }));
assert.equal(log.length, 0, 'the first snapshot only seeds the baseline');

// A new shot gives one muzzle effect at the barrel, even for a triple shot.
clear();
const fired = world({ shots: [shot(1), shot(2), shot(3), shot(4)] });
fx.observe(fired);
assert.equal(count('boom'), 1);
assert.deepEqual(log.find((c) => c[0] === 'boom').slice(1, 3), [140, 100], 'muzzle flash sits at the barrel tip');
assert.ok(count('sfx') === 1 && count('bit') === 1);

// The same or an older snapshot replays nothing.
clear();
fx.observe(fired);
fx.observe({ ...fired, t: fired.t - 50 });
assert.equal(log.length, 0, 'repeated and out-of-order snapshots are ignored');

// Hit: number, sparks and sound on the tank that lost health.
const hurt = world(); hurt.tanks[1].hp = 240;
clear(); fx.observe(hurt);
assert.equal(count('popNum'), 1);
assert.equal(count('hitFx'), 1);
assert.equal(log.find((c) => c[0] === 'hitFx')[1], tanks[1]);
assert.equal(log.find((c) => c[0] === 'hitFx')[4], 60);

// Several different events in one snapshot all play.
clear();
fx.observe(world({ barrels: [{ id: 5, x: 200, y: 220 }], meteors: [{ id: 9, x: 410, y: 430 }], walls: [[0, 0, 20, 20, 2]] }));
clear();
fx.observe(world({ walls: [] }));
assert.ok(count('wave') === 2 && count('scorch') === 1 && count('crater') === 1 && count('glowFloor') === 1);
assert.ok(log.some((c) => c[0] === 'boom' && c[1] === 410 && c[2] === 430), 'meteor impact at its own spot');
assert.ok(log.some((c) => c[0] === 'sfx' && c[1] === 'crumble'));
assert.equal(embers.length, 1);

// Ring waves and craters live for their duration, then are removed.
const ring = { o: { scale: { setScalar() {} }, material: material() }, from: 10, to: 100, life: 0.5, a: 0 };
ev.waves.push(ring);
const frame = 1 / 60;
for (let i = 0; i < 20; i++) fx.step(frame);
assert.equal(ev.waves.length, 1, 'still visible before its life ends');
assert.equal(embers.length, 1);
for (let i = 0; i < 20; i++) fx.step(frame);
assert.equal(ev.waves.length, 0);
for (let i = 0; i < 300; i++) fx.step(frame);
assert.equal(embers.length, 0);

// A reconnect (reset) or a long gap never replays old events.
for (const drop of [() => fx.reset(), () => { t += 5000; }]) {
  fx.observe(world());
  drop(); clear();
  const later = world({ shots: [shot(20)] }); later.tanks[1].hp = 10;
  fx.observe(later);
  assert.equal(log.length, 0, 'no stale burst after a gap');
  const next = world({ shots: [shot(20)] }); next.tanks[1].hp = 5;
  fx.observe(next);
  assert.equal(count('hitFx'), 1, 'effects work again right after');
}

// Rendering never changes the authoritative values or tank positions.
const data = world(); data.tanks[1].hp = 100;
const before = JSON.stringify(data), pos = tanks.map((o) => [o.x, o.y, o.a, o.hp]);
fx.observe(data);
assert.equal(JSON.stringify(data), before);
assert.deepEqual(tanks.map((o) => [o.x, o.y, o.a, o.hp]), pos);

// Wiring: only the guest observes, and the host's replay never leaves the host.
const client = readFileSync(new URL('../public/maze-online-client.js', import.meta.url), 'utf8');
assert.match(client, /if \(smoothWorld\) globalThis\.GuestFx\?\.observe\(data\);/);
assert.match(client, /tanks: liveTanks\(\)\.map\(pickTankState\)/);
const block = client.slice(client.indexOf('function liveTanks'), client.indexOf('function sendPose'));
const real = [{ x: 1, y: 2, a: 0, alive: 1 }, { x: 3, y: 4, a: 0, alive: 0 }];
const replay = [{ x: 9, y: 9, a: 1, alive: 1 }, { x: 8, y: 8, a: 1, alive: 1 }];
const live = new Function('cine', 'tanks', 'shots', `${block}; return [liveTanks(), liveShots()];`);
assert.deepEqual(live({ saved: real, live: ['real'] }, replay, ['ghost']), [real, ['real']]);
assert.deepEqual(live(null, replay, ['ghost']), [replay, ['ghost']]);

console.log('guest effect tests passed (stubbed game, not a two-device test)');
