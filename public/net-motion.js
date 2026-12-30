// Visual-only movement synchronization for the guest. The host remains authoritative.
(function (root) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const turn = (from, to) => Math.atan2(Math.sin(to - from), Math.cos(to - from));

  // A received authoritative pose is approximately one-way network latency old.
  // move→pose also includes the host's frame/pose sampling cadence.
  function estimateOneWayMs(roundTripMs, framePeriodMs = 1000 / 60) {
    const rtt = Number.isFinite(roundTripMs) ? clamp(roundTripMs, 0, 4000) : 0;
    const frame = Number.isFinite(framePeriodMs) ? clamp(framePeriodMs, 0, 100) : 1000 / 60;
    return Math.max(0, rtt * 0.5 - frame * 0.5);
  }

  function createTimeline() {
    let samples = [], offset = null, jitter = 0, interval = 50, delay = 100, lastNow = 0, lastT = 0;
    const reset = () => { samples = []; offset = null; jitter = 0; delay = 100; lastT = 0; };
    return {
      reset,
      get delay() { return delay; },
      get jitter() { return jitter; },
      get size() { return samples.length; },
      // Best estimate of the sender's clock (ms) at local time `now`.
      hostNow(now) { return offset === null ? null : now - offset; },
      push(state, t, recv) {
        const last = samples[samples.length - 1];
        if (last && t < last.t - 1000) reset();
        else if (last && t <= last.t) return false;
        const d = recv - t;
        offset = offset === null ? d : Math.min(d, offset + (recv - lastNow) * 0.01);
        jitter = Math.max(d - offset, jitter * 0.97);
        if (samples.length) interval += (clamp(t - samples[samples.length - 1].t, 1, 250) - interval) * 0.1;
        lastNow = recv;
        samples.push({ t, x: state.x, y: state.y, a: state.a, vx: state.vx || 0, vy: state.vy || 0 });
        if (samples.length > 32) samples.shift();
        return true;
      },
      sample(now, dt, options = {}) {
        if (!samples.length) return null;
        const minDelay = Number.isFinite(options.minDelay) ? clamp(options.minDelay, 0, 250, 60) : 60;
        const maxDelay = Number.isFinite(options.maxDelay) ? clamp(options.maxDelay, minDelay, 500, 250) : 250;
        const maxAhead = Number.isFinite(options.maxAhead) ? clamp(options.maxAhead, 0, 250, 80) : 80;
        const want = clamp(interval + jitter + 10, minDelay, maxDelay);
        delay += clamp(want - delay, -dt * 50, dt * 200);
        const t = lastT = Math.max(lastT, now - offset - delay);
        let i = samples.length - 1;
        while (i > 0 && samples[i - 1].t > t) i--;
        const b = samples[i], a = samples[i - 1];
        if (a && t < b.t) {
          if (Math.hypot(b.x - a.x, b.y - a.y) > 80) return a;
          const k = clamp((t - a.t) / (b.t - a.t), 0, 1);
          return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, a: a.a + turn(a.a, b.a) * k };
        }
        const ahead = clamp(t - b.t, 0, maxAhead) / 1000;
        return { x: b.x + b.vx * ahead, y: b.y + b.vy * ahead, a: b.a };
      },
    };
  }

  function drive(tank, input, dt, env) {
    let u = (input.u ? 1 : 0) - (input.d ? 0.7 : 0);
    tank.om = (tank.om || 0) + (((input.r ? 1 : 0) - (input.l ? 1 : 0)) * 3 * env.trn - (tank.om || 0)) * Math.min(1, dt * 8);
    tank.a += tank.om * dt;
    if (input.m) {
      const f = turn(tank.a, input.a), max = env.turnRate * env.trn * dt;
      tank.a += clamp(f, -max, max);
      u = input.m * Math.max(0, Math.cos(f));
    }
    const c = Math.cos(tank.a), s = Math.sin(tank.a);
    const top = u * (env.sand ? 0.52 : 1) * (env.fast ? 260 : 175) * env.spd * (1 - Math.min(0.22, Math.abs(tank.om) * 0.07));
    let f = tank.vx * c + tank.vy * s, side = tank.vy * c - tank.vx * s;
    const rate = (top * f < 0 || Math.abs(top) < Math.abs(f) ? 620 : 390) * (env.fast ? 1.35 : 1) * env.acc
      * (Math.abs(top) > Math.abs(f) ? 1.3 - 0.65 * Math.min(1, Math.abs(f) / 175) : 1) * dt;
    f += clamp(top - f, -rate, rate);
    side *= Math.exp(-dt * 10);
    tank.vx = c * f - s * side;
    tank.vy = s * f + c * side;
    for (let h = 0; h < 3; h++) { tank.x += tank.vx * dt / 3; tank.y += tank.vy * dt / 3; env.push(tank); }
  }

  function createPredictor() {
    let me = null, history = [], error = { x: 0, y: 0, a: 0 };
    const reset = () => { me = null; history = []; error = { x: 0, y: 0, a: 0 }; };
    const snap = (s) => {
      reset();
      me = {
        x: s.x, y: s.y, a: s.a,
        vx: Number(s.vx) || 0, vy: Number(s.vy) || 0, om: Number(s.om) || 0,
      };
    };
    return {
      reset,
      confirm(state, seenAt) {
        if (!me) return snap(state);
        const found = history.findIndex((h) => h.time >= seenAt);
        const index = found >= 0 ? found : history.length - 1;
        const past = index >= 0 ? history[index] : me;
        error = { x: state.x - past.x, y: state.y - past.y, a: turn(past.a, state.a) };
        if (Math.hypot(error.x, error.y) > 80) { snap(state); return; }

        // Carry authoritative velocity/angular velocity into the current
        // prediction without rewinding frames that happened after this sample.
        const dvx = Number.isFinite(state.vx) ? state.vx - (past.vx || 0) : 0;
        const dvy = Number.isFinite(state.vy) ? state.vy - (past.vy || 0) : 0;
        const dom = Number.isFinite(state.om) ? state.om - (past.om || 0) : 0;
        me.vx += dvx; me.vy += dvy; me.om += dom;
        for (let i = Math.max(0, index); i < history.length; i++) {
          history[i].vx += dvx; history[i].vy += dvy; history[i].om += dom;
        }
      },
      step(input, dt, now, env) {
        if (!me) return null;
        for (let left = Math.min(dt, 0.1); left > 1e-4; left -= 1 / 60) drive(me, input, Math.min(left, 1 / 60), env);
        // Small errors converge quickly; large errors still hard-snap above.
        const k = 1 - Math.exp(-dt * 12);
        for (const key of ['x', 'y', 'a']) {
          const fix = error[key] * k;
          me[key] += fix;
          error[key] -= fix;
          for (const h of history) h[key] += fix;
        }
        history.push({ time: now, x: me.x, y: me.y, a: me.a, vx: me.vx, vy: me.vy, om: me.om });
        while (history.length && history[0].time < now - 1500) history.shift();
        return me;
      },
    };
  }
  root.NetMotion = { createTimeline, createPredictor, drive, estimateOneWayMs };
})(globalThis);
