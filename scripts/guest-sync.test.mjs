import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import '../public/net-motion.js';

const client = readFileSync(new URL('../public/maze-online-client.js', import.meta.url), 'utf8');
const block = client.slice(client.indexOf('const inbox ='), client.indexOf('function applyPose'));
assert.ok(block.includes('function queueState'));
assert.ok(block.includes('function guestStep'));

let time = 0, queued = null;
const applied = [];
const tanks = [{ x: 0, y: 0, a: 0, alive: 1 }, { x: 0, y: 0, a: 0, alive: 1 }];
const api = new Function('NetMotion', 'NET', 'tanks', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'applySnapshot',
  `${block}; return { queueState, flushState, setTarget, guestStep, inbox, stats };`)(
  globalThis.NetMotion, { active: true, slot: 0 }, tanks, { now: () => time },
  (fn) => { queued = fn; return 1; }, () => { queued = null; },
  (d) => applied.push(['snapshot', d]));

for (let i = 0; i < 100; i++) api.queueState(i);
queued();
assert.deepEqual(applied, [['snapshot', 99]]);

api.queueState('old');
api.setTarget(1, { x: 50, y: 0, a: 0 });
api.setTarget(1, { x: 10, y: 0, a: 0 }, api.inbox.seq);
assert.equal(api.inbox.targets[1].x, 50);
api.flushState();

let previous = 0, frozen = 0, maxStep = 0;
for (let frame = 0; frame < 120; frame++) {
  time = frame * 1000 / 60;
  if (frame % 3 === 0) api.setTarget(0, { x: 175 * time / 1000, y: 0, a: 0, vx: 175, vy: 0 });
  api.guestStep(1 / 60);
  if (frame > 20) {
    if (tanks[0].x - previous < 0.5) frozen++;
    maxStep = Math.max(maxStep, tanks[0].x - previous);
  }
  previous = tanks[0].x;
}
assert.equal(frozen, 0);
assert.ok(maxStep < 4, `max step ${maxStep}`);

time += 3000;
for (let i = 0; i < 60; i++) api.guestStep(1 / 60);
assert.ok(tanks[0].x < 175 * 2 + 20);
console.log('guest sync tests passed (simulation, not a two-device test)');
