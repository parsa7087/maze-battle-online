import { strict as assert } from 'node:assert';

// Stubs for the game globals that guest-world.js reads.
Object.assign(globalThis, { shots: [], barrels: [], meteors: [], items: [], rotors: [], risers: [], slow: 0, wind: [1, 0], cine: null,
  bounce: (s, d) => { s.x += s.vx * d; s.y += s.vy * d; }, push: () => {}, paintItem: () => {} });
await import('../public/guest-world.js');
const world = globalThis.GuestWorld;

const shot = { id: 1, x: 0, y: 0, vx: 400, vy: 0, age: 0, w: 'rocket' };
const rotor = { a: 0, om: 1.15, arm: { rotation: { y: 0 } } };
shots.push(shot); rotors.push(rotor);
const frame = 1000 / 60;
let previous = null, minStep = Infinity, maxStep = 0;
for (let i = 0, now = 0; i < 120; i++, now += frame) {
  if (i % 6 === 0) { // authoritative snapshot every 100 ms
    world.capture();
    Object.assign(shot, { x: 400 * now / 1000, y: 0, vx: 400, vy: 0, age: now / 1000 });
    rotor.a = 1.15 * now / 1000;
    world.reconcile({ t: now, age: now / 1000 }, now);
  }
  world.step(now);
  if (previous !== null) { minStep = Math.min(minStep, shot.x - previous); maxStep = Math.max(maxStep, shot.x - previous); }
  previous = shot.x;
}
assert.ok(minStep > 6 && maxStep < 7.4, `shot steps ${minStep}..${maxStep}`);
assert.ok(Math.abs(rotor.a - 1.15 * (119 * frame) / 1000) < 0.01, 'rotor follows the host');

// A silent host: never guess more than 300 ms ahead.
const stoppedAt = shot.x;
for (let i = 120; i < 240; i++) world.step(i * frame);
assert.ok(shot.x - stoppedAt < 400 * 0.31, 'extrapolation is capped');
console.log('guest world tests passed (simulation, not a two-device test)');
