import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import '../public/net-motion.js';
const { createTimeline, createPredictor, estimateOneWayMs } = globalThis.NetMotion;

const truth = (t) => ({ x: 175 * t / 1000, y: 60 * Math.abs((t / 700) % 2 - 1), a: 0, vx: 175, vy: ((t / 700) % 2 < 1 ? -1 : 1) * 85.7 });
function run({ hz = 20, latency = 100, jitter = 0, stall = 0, fps = 60 }) {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const queue = [];
  for (let t = 0, previous = 0; t < 12000; t += 1000 / hz) {
    const held = stall && t % 2000 < stall ? stall - (t % 2000) : 0;
    previous = Math.max(previous, t + latency + random() * jitter + held);
    queue.push({ t, at: previous });
  }
  const line = createTimeline();
  const tank = { x: 0, y: 0 };
  let target = null;
  const steps = [];
  for (let now = 0; now < 11000; now += 1000 / fps) {
    while (queue.length && queue[0].at <= now) {
      const p = queue.shift();
      line.push(truth(p.t), p.t, p.at);
      target = { ...truth(p.t), recv: p.at };
    }
    if (!target) continue;
    const view = line.sample(now, 1 / fps);
    if (!view) continue;
    if (now > 3000) steps.push({ d: Math.hypot(view.x - tank.x, view.y - tank.y), back: view.x < tank.x - 0.01 });
    Object.assign(tank, view);
  }
  const mean = steps.reduce((s, v) => s + v.d, 0) / steps.length;
  return {
    unevenPct: Math.round(100 * Math.sqrt(steps.reduce((s, v) => s + (v.d - mean) ** 2, 0) / steps.length) / mean),
    frozenPct: +(100 * steps.filter((v) => v.d < mean * 0.25).length / steps.length).toFixed(1),
    backwards: steps.filter((v) => v.back).length,
  };
}

for (const [name, options] of Object.entries({
  '20Hz 20ms': { latency: 20 }, '20Hz 50ms': { latency: 50 }, '20Hz 150ms': { latency: 150 },
  '20Hz jitter 60': { jitter: 60 }, '10Hz': { hz: 10 }, '30Hz': { hz: 30 },
  'stall 200ms': { stall: 200 }, '30fps': { fps: 30 },
})) {
  const result = run(options);
  console.log(name.padEnd(16), JSON.stringify(result));
  assert.equal(result.backwards, 0, `${name}: moved backwards`);
  if (!options.stall && !options.jitter) assert.ok(result.unevenPct < 15 && result.frozenPct === 0, `${name}: uneven motion`);
}

const localLine = createTimeline();
for (let t = 0; t < 5000; t += 1000 / 30) localLine.push(truth(t), t, t + 65);
for (let now = 5065; now < 7065; now += 1000 / 60) {
  localLine.sample(now, 1 / 60, { minDelay: 10, maxDelay: 30, maxAhead: 0 });
}
assert.ok(localLine.delay <= 30.1, "local authoritative view caps interpolation delay at 30ms");
const defaultLine = createTimeline();
for (let t = 0; t < 5000; t += 50) defaultLine.push(truth(t), t, t + 65);
defaultLine.sample(5065, 1 / 60);
assert.ok(defaultLine.delay >= 60, "remote-player interpolation keeps its normal safety buffer");

const line = createTimeline();
for (let t = 0; t < 50000; t += 50) line.push(truth(t), t, t + 40);
assert.equal(line.push(truth(49000), 49000, 50100), false);
assert.ok(line.size <= 32);
assert.equal(line.push(truth(0), 0, 50200), true);
assert.equal(line.size, 1);

assert.ok(Math.abs(estimateOneWayMs(130, 1000 / 60) - 56.6667) < 0.01,
  "130ms round-trip uses an approximately one-way pose age");
assert.equal(estimateOneWayMs(10, 1000 / 60), 0, "negative one-way estimates clamp to zero");

const env = { trn: 1, spd: 1, acc: 1, turnRate: 3, push: () => {} };
const predictor = createPredictor();
predictor.confirm({ x: 0, y: 0, a: 0, vx: 0, vy: 0, om: 0 }, 0);
const firstPrediction = predictor.step({ u: true }, 1 / 60, 16, env);
assert.ok(firstPrediction.x > 0);

const reconciled = createPredictor();
reconciled.confirm({ x: 0, y: 0, a: 0, vx: 0, vy: 0, om: 0 }, 0);
reconciled.step({ u: false }, 1 / 60, 16, env);
reconciled.confirm({ x: 0, y: 0, a: 0, vx: 120, vy: 0, om: 1 }, 16);
const correctedMotion = reconciled.step({ u: false }, 1 / 60, 32, env);
assert.ok(correctedMotion.vx > 0, "authoritative velocity corrects the local predictor");
assert.ok(correctedMotion.om > 0, "authoritative angular velocity corrects local turning");
console.log('net motion tests passed (simulation, not a two-device test)');
