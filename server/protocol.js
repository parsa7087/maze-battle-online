// Strict protocol-5 validation shared by the Iranian Node pilot.
export const MAX_WS_MESSAGE = 48_000;
function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}
function oneOf(value, values, fallback) {
  const number = Number(value);
  return values.includes(number) ? number : fallback;
}
const VALID_CONFIG = {
  h: (v) => clamp(v, 100, 995, 300), m: (v) => clamp(v, 0, 8, 0),
  w: (v) => oneOf(v, [3, 5, 7, 10], 5), r: (v) => oneOf(v, [0, 5, 10, 15], 0),
  t: (v) => clamp(v, 4, 16, 9), k: (v) => oneOf(v, [0.85, 1, 1.15], 1),
  s: (v) => oneOf(v, [0, 1, 2], 1), l: (v) => oneOf(v, [0, 1], 0),
};
export function cleanConfig(source) {
  const result = {};
  for (const [key, clean] of Object.entries(VALID_CONFIG)) result[key] = clean(source?.[key]);
  return result;
}
export function safeProfile(value) {
  const profile = value && typeof value === 'object' ? value : {};
  return { tank: clamp(profile.tank, 0, 14, 0) | 0, cfg: cleanConfig(profile.cfg), ready: profile.ready === true };
}
export function safeGameStart(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.picks) || value.picks.length !== 2 || !Number.isInteger(value.seed)) return null;
  return { picks: value.picks.map((pick) => clamp(pick, 0, 14, 0) | 0), cfg: cleanConfig(value.cfg), seed: (value.seed >>> 0) || 1 };
}
export function safeInput(value) {
  const input = value && typeof value === 'object' ? value : {};
  return { u: input.u === true, d: input.d === true, l: input.l === true, r: input.r === true,
    m: clamp(input.m, 0, 1, 0), a: clamp(input.a, -Math.PI, Math.PI, 0), f: input.f === true };
}
export function safeMoveInput(value) {
  const input = value && typeof value === 'object' ? value : {};
  return { u: input.u === true, d: input.d === true, l: input.l === true, r: input.r === true,
    m: clamp(input.m, 0, 1, 0), a: clamp(input.a, -Math.PI, Math.PI, 0) };
}
export function safePose(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.tanks) || value.tanks.length < 2) return null;
  const tanks = value.tanks.slice(0, 2).map((tank) => {
    if (!tank || typeof tank !== 'object' || Array.isArray(tank) || !['x', 'y', 'a'].every((key) => typeof tank[key] === 'number' && Number.isFinite(tank[key]))) return null;
    return { x: clamp(tank.x, -5000, 5000, 0), y: clamp(tank.y, -5000, 5000, 0),
      a: ((tank.a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI,
      vx: clamp(tank.vx, -2000, 2000, 0), vy: clamp(tank.vy, -2000, 2000, 0), om: clamp(tank.om, -30, 30, 0) };
  });
  return tanks.every(Boolean) ? { tanks, ...(Number.isFinite(value.t) && { t: value.t }),
    ...(Number.isSafeInteger(value.moveSeq) && { moveSeq: clamp(value.moveSeq, 0, 2_000_000_000, 0) }) } : null;
}
export function safeDiagnostics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isFinite(value.fps) || !Number.isFinite(value.frameAvg)) return null;
  return {
    fps: clamp(value.fps, 0, 240, 0), frameAvg: clamp(value.frameAvg, 0, 1000, 0), frameP95: clamp(value.frameP95, 0, 1000, 0),
    frameMax: clamp(value.frameMax, 0, 5000, 0), slow: Math.round(clamp(value.slow, 0, 1000, 0)),
    updateMs: clamp(value.updateMs, 0, 1000, 0), drawMs: clamp(value.drawMs, 0, 1000, 0), parseMs: clamp(value.parseMs, 0, 1000, 0),
    applyMs: clamp(value.applyMs, 0, 1000, 0), messages: Math.round(clamp(value.messages, 0, 10000, 0)),
    snapshot: Math.round(clamp(value.snapshot, 0, 1000, 0)), pose: Math.round(clamp(value.pose, 0, 1000, 0)),
    superseded: Math.round(clamp(value.superseded, 0, 10000, 0)), stale: Math.round(clamp(value.stale, 0, 10000, 0)),
    rtt: clamp(value.rtt, 0, 60000, 0), moveRtt: clamp(value.moveRtt, 0, 60000, 0), predictionAgeMs: clamp(value.predictionAgeMs, 0, 4000, 0),
    audioRunning: value.audioRunning === true, audioBaseSupported: value.audioBaseSupported === true, audioBaseMs: clamp(value.audioBaseMs, 0, 1000, 0),
    audioOutputSupported: value.audioOutputSupported === true, audioOutputMs: clamp(value.audioOutputMs, 0, 1000, 0),
    jitter: clamp(value.jitter, 0, 60000, 0), bufferMs: clamp(value.bufferMs, 0, 1000, 0), prediction: value.prediction === true,
  };
}
function scalarFields(value, fields) {
  const result = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const key of fields) {
    const item = value[key];
    if (typeof item === 'number' && Number.isFinite(item)) result[key] = item;
    else if (typeof item === 'boolean') result[key] = item;
    else if (typeof item === 'string') result[key] = item.slice(0, 48);
  }
  return result;
}
export function safeSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.tanks) || value.tanks.length < 2) return null;
  const tankFields = ['x','y','a','vx','vy','hp','max','alive','cd','cool','wp','sh','shT','tri','fast','ice','jam','cloak','rec','dash','om','pitch','pv','lean','slip','stage','auto','elix','bank','foeI','foeT','punch','pf','acc','px','py','warped','burn','last','rammed'];
  const shotFields = ['id','x','y','vx','vy','age','i','c','w','dm','tri','fan','noself','z','vz','spin','wob','life','dead','spent','safe','rico'];
  const result = { ...(Number.isFinite(value.t) && { t: value.t }), tanks: value.tanks.slice(0, 2).map((tank) => {
    const out = scalarFields(tank, tankFields);
    if (Array.isArray(tank?.rammed)) out.rammed = tank.rammed.slice(0, 2).map((n) => clamp(n, 0, 1, 0) | 0);
    return out;
  }) };
  if (Array.isArray(value.shots)) result.shots = value.shots.slice(0, 100).map((shot) => scalarFields(shot, shotFields));
  if (Array.isArray(value.barrels)) result.barrels = value.barrels.slice(0, 12).map((item) => scalarFields(item, ['id','x','y','vx','vy','fuse','dead']));
  if (Array.isArray(value.walls)) result.walls = value.walls.slice(0, 100).filter((wall) => Array.isArray(wall) && wall.length >= 5).map((wall) => wall.slice(0, 5).map((n) => clamp(n, -10000, 10000, 0)));
  if (Array.isArray(value.items)) result.items = value.items.slice(0, 4).map((item) => scalarFields(item, ['id','x','y','t','out','got','k','c']));
  if (Array.isArray(value.rotors)) result.rotors = value.rotors.slice(0, 8).map((item) => scalarFields(item, ['a','om']));
  if (Array.isArray(value.risers)) result.risers = value.risers.slice(0, 8).map((item) => scalarFields(item, ['st','u','h','locked']));
  if (Array.isArray(value.meteors)) result.meteors = value.meteors.slice(0, 12).map((item) => scalarFields(item, ['id','x','y','t','T','size']));
  if (Array.isArray(value.score)) result.score = value.score.slice(0, 3).map((n) => clamp(n, 0, 999, 0));
  if (Number.isInteger(result.champ)) result.champ = clamp(result.champ, -1, 1, -1) | 0;
  if (Array.isArray(value.wind)) result.wind = value.wind.slice(0, 2).map((n) => clamp(n, -1, 1, 0));
  for (const key of ['age','over','played','round','champ','rng','mapSeed','next','rainAt','nextM','waves','warned','slow','itemNextId','nextShotId']) if (typeof value[key] === 'number' && Number.isFinite(value[key])) result[key] = value[key];
  if (typeof value.msg === 'string') result.msg = value.msg.slice(0, 180);
  if (value.ev && typeof value.ev === 'object' && !Array.isArray(value.ev)) {
    const ev = scalarFields(value.ev, ['t','on','warn','k','a','ring']);
    if (Array.isArray(value.ev.marks)) ev.marks = value.ev.marks.slice(0, 4).filter(Array.isArray).map((mark) => mark.slice(0, 2).map((n) => clamp(n, -10000, 10000, 0)));
    result.ev = ev;
  }
  return Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_WS_MESSAGE - 512 ? result : null;
}
