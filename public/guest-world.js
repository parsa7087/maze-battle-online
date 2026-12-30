// Visual-only motion for everything except tanks, on the online guest.
// The host stays authoritative: nothing here damages, collides with tanks,
// spawns or removes objects. Between snapshots each object is advanced on the
// host's clock; the difference from the next snapshot is blended out.
(function (root) {
  const MAX_AHEAD = 0.3;    // s: never guess further than this past a snapshot
  const SNAP_PX = 48;       // larger errors are real changes (bounce, teleport)
  const BLEND = 14;         // 1/s: how fast a correction is absorbed
  const turn = (a) => Math.atan2(Math.sin(a), Math.cos(a));

  let hostT = null;         // host time of the last applied snapshot (ms)
  let simT = null;          // host time the objects are currently shown at (ms)
  let lastAge = null;
  let rate = 1;             // host game seconds per host wall second
  const tracked = { shots: [], barrels: [], meteors: [], items: [], rotors: [], risers: [] };

  function reset() {
    hostT = simT = lastAge = null;
    rate = 1;
    for (const key in tracked) tracked[key] = [];
  }

  // Remember what is on screen before a snapshot overwrites it.
  function capture() {
    for (const s of shots) { const n = s.net; if (n) { n.px = s.x; n.py = s.y; n.pz = s.z; n.seen = true; } }
    for (const b of barrels) { const n = b.net; if (n) { n.px = b.x; n.py = b.y; n.seen = true; } }
    for (const it of items) { const n = it.net; if (n) { n.pt = it.t; n.po = it.out; n.seen = true; } }
    for (const r of rotors) { const n = r.net; if (n) { n.pa = r.a; n.seen = true; } }
    for (const m of meteors) { const n = m.net; if (n) { n.pt = m.t; n.seen = true; } }
    for (const r of risers) { const n = r.net; if (n) { n.pu = r.u; n.pst = r.st; n.seen = true; } }
  }

  function stepShot(s, d) {
    s.age += d;
    if (s.w === 'mine') return;
    if (!s.w || s.w === 'heavy') {
      let f = Math.exp(-d * (s.w ? 0.2 : 0.28));
      s.spin = (s.spin || 0) + d * 30;
      s.wob = (s.wob || 0) * Math.exp(-d * 2.5);
      if (s.z === undefined) { s.z = 25; s.vz = 0; }
      if (Math.hypot(s.vx, s.vy) < 135) {
        s.spent = 1; s.vz -= 520 * d; s.z += s.vz * d;
        if (s.z <= 4) {
          s.z = 4;
          if (s.vz < -45) { s.vz *= -0.34; f *= 0.72; } else { s.vz = 0; f *= Math.exp(-d * 5); }
        }
      }
      s.vx *= f; s.vy *= f;
    }
    const sub = Math.max(1, Math.ceil(Math.hypot(s.vx, s.vy) * d / 4));
    for (let i = 0; i < sub; i++) bounce(s, d / sub); // moves s and reflects off walls only
  }

  function stepBarrel(b, d) {
    const f = Math.exp(-d * 2.2);
    b.vx *= f; b.vy *= f;
    for (let h = 0; h < 3; h++) { b.x += b.vx * d / 3; b.y += b.vy * d / 3; push(b, 16, 1.7); }
  }

  function showMeteor(m) {
    const k = Math.max(0, m.t / m.T), h = k * k * 0.4 + k * 0.6, elapsed = m.T - m.t;
    m.rock.position.set(m.x + wind[0] * h * 300, m.size + h * 520, m.y + wind[1] * h * 300);
    m.rock.rotation.set(elapsed * 7, 0, elapsed * 4);
    m.inner.scale.setScalar(12 + 62 * k);
    m.ring.material.opacity = 0.4 + 0.4 * Math.abs(Math.sin(m.t * 12));
    m.pool.material.opacity = (1 - k) * 0.6;
  }

  // Same curves as riserStep() in index.html, without its gameplay effects.
  function showRiser(r) {
    const u = r.u;
    let h = r.h;
    if (r.st === 'idle' || r.st === 'warn') h = 0;
    else if (r.st === 'rise') {
      if (u < 0.16) h = 0.2 * Math.sin(u / 0.16 * 1.571);
      else if (u < 0.34) h = 0.2;
      else if (u < 1.12) { const p = (u - 0.34) / 0.78; h = 0.2 + 0.8 * p * p; }
      else { const q = u - 1.12; h = 1 - 0.09 * Math.abs(Math.sin(q * 13)) * Math.exp(-q * 6); }
    } else if (r.st === 'up') h = 1;
    else if (u < 0.22) h = 1 - 0.05 * Math.sin(u / 0.22 * 3.1416);
    else { const p = Math.min(1, (u - 0.22) / 1.1); h = 1 - p * p * (3 - 2 * p); }
    r.h = h;
    r.g.visible = h > 0.005;
    r.g.position.set(r.x, -75 * (1 - h), r.y);
    const warn = r.st === 'warn';
    const open = warn ? 0.12 * Math.min(1, u / 1.6) : Math.min(1, h * 5);
    r.plate.material.opacity = r.st === 'idle' ? 0 : warn ? 0.3 + 0.4 * Math.min(1, u) : 0.7 * Math.min(1, h * 4 + (r.st === 'rise'));
    r.plate.scale.setScalar(warn ? 24 + 22 * Math.min(1, u / 1.6) : 46);
    r.plate.material.color.set(warn && (u * 8 | 0) % 2 ? '#d8432f' : '#120d0a');
    for (const { h: slab, ax, az } of r.slabs) { slab.visible = r.st !== 'idle'; slab.rotation.set(-az * open * 0.55, 0, ax * open * 0.55); }
  }

  const clock = (hostNow) => Math.min(hostNow, hostT + MAX_AHEAD * 1000);
  const gameSpeed = () => rate * (slow > 0 ? 0.35 : 1);

  // Called right after a snapshot was applied: objects now hold host values at data.t.
  function reconcile(data, hostNow) {
    if (!Number.isFinite(data.t)) return;
    if (Number.isFinite(data.age)) {
      if (lastAge !== null && data.t - hostT > 20 && data.age >= lastAge) {
        const measured = Math.min(1, (data.age - lastAge) / ((data.t - hostT) / 1000));
        rate += (measured - rate) * 0.3;
      }
      lastAge = data.age;
    }
    hostT = data.t;
    // Blend at the time that is on screen now; step() then advances to this frame.
    // (Comparing with "now" instead would hold every object still for one frame.)
    const onScreen = simT !== null && data.t - simT < 100;
    simT = onScreen ? simT : Math.max(Number.isFinite(hostNow) ? clock(hostNow) : data.t, data.t);
    const ahead = (simT - data.t) / 1000 * gameSpeed();

    tracked.shots = shots.slice();
    for (const s of tracked.shots) {
      const n = s.net || (s.net = {});
      const sim = n.sim || (n.sim = {});
      sim.x = s.x; sim.y = s.y; sim.vx = s.vx; sim.vy = s.vy; sim.z = s.z; sim.vz = s.vz;
      sim.w = s.w; sim.spin = s.spin; sim.wob = s.wob; sim.age = s.age; sim.spent = s.spent;
      stepShot(sim, ahead);
      blendStart(n, sim);
      show(s, n);
    }
    tracked.barrels = barrels.slice();
    for (const b of tracked.barrels) {
      const n = b.net || (b.net = {});
      const sim = n.sim || (n.sim = {});
      sim.x = b.x; sim.y = b.y; sim.vx = b.vx; sim.vy = b.vy;
      stepBarrel(sim, ahead);
      blendStart(n, sim);
      b.x = sim.x + n.ex; b.y = sim.y + n.ey;
    }
    tracked.items = items.slice();
    for (const it of tracked.items) {
      const n = it.net || (it.net = {});
      let t = it.t + ahead;
      if (n.seen && Math.abs(n.pt - t) < 0.3) t = n.pt + (t - n.pt) * 0.1;
      it.t = t;
      if (it.out) it.out = Math.min(1, Math.max(it.out + ahead * 3, n.seen && n.po ? n.po : 0));
      paintItem(it);
    }
    tracked.rotors = rotors.slice();
    for (const r of tracked.rotors) {
      const n = r.net || (r.net = {});
      const target = r.a + r.om * ahead;
      n.ex = n.seen ? turn(n.pa - target) : 0;
      if (Math.abs(n.ex) > 0.6) n.ex = 0;
      n.base = target;
      r.a = target + n.ex;
      r.arm.rotation.y = -r.a;
    }
    tracked.meteors = meteors.slice();
    for (const m of tracked.meteors) {
      const n = m.net || (m.net = {});
      let t = Math.max(0, m.t - ahead);
      if (n.seen && Math.abs(n.pt - t) < 0.2) t = n.pt + (t - n.pt) * 0.2;
      m.t = t;
      showMeteor(m);
    }
    tracked.risers = risers.slice();
    for (const r of tracked.risers) {
      const n = r.net || (r.net = {});
      let u = r.u + ahead;
      if (n.seen && n.pst === r.st && Math.abs(n.pu - u) < 0.3) u = n.pu + (u - n.pu) * 0.1;
      r.u = u;
      showRiser(r);
    }
  }

  function blendStart(n, sim) {
    n.ex = n.seen ? n.px - sim.x : 0;
    n.ey = n.seen ? n.py - sim.y : 0;
    n.ez = n.seen && Number.isFinite(n.pz) && Number.isFinite(sim.z) ? n.pz - sim.z : 0;
    if (Math.hypot(n.ex, n.ey) > SNAP_PX) n.ex = n.ey = n.ez = 0;
  }

  function show(s, n) {
    const sim = n.sim;
    s.x = sim.x + n.ex; s.y = sim.y + n.ey;
    if (sim.z !== undefined) s.z = sim.z + n.ez;
    s.vx = sim.vx; s.vy = sim.vy; s.spin = sim.spin; s.wob = sim.wob; s.age = sim.age;
  }

  // Called once per rendered frame on the guest.
  function step(hostNow) {
    if (hostT === null || !Number.isFinite(hostNow)) return;
    const next = Math.max(simT, clock(hostNow));
    const wall = Math.min(0.1, (next - simT) / 1000);
    simT = next;
    if (!(wall > 0)) return;
    const d = wall * gameSpeed();
    const keep = Math.exp(-wall * BLEND);
    for (const s of tracked.shots) {
      const n = s.net;
      stepShot(n.sim, d);
      n.ex *= keep; n.ey *= keep; n.ez *= keep;
      show(s, n);
    }
    for (const b of tracked.barrels) {
      const n = b.net;
      stepBarrel(n.sim, d);
      n.ex *= keep; n.ey *= keep;
      b.x = n.sim.x + n.ex; b.y = n.sim.y + n.ey; b.vx = n.sim.vx; b.vy = n.sim.vy;
    }
    for (const it of tracked.items) {
      it.t += d;
      if (it.out) it.out = Math.min(1, it.out + d * 3);
      paintItem(it, d);
    }
    for (const r of tracked.rotors) {
      const n = r.net;
      n.base += r.om * d; n.ex *= keep;
      r.a = n.base + n.ex;
      r.arm.rotation.y = -r.a;
    }
    for (const m of tracked.meteors) { m.t = Math.max(0, m.t - d); showMeteor(m); }
    for (const r of tracked.risers) { r.u += d; showRiser(r); }
  }

  // Cosmetic particles that only the host's update() used to advance.
  function effectsStep(d) {
    if (cine) return;
    ambient(d);
    bitStep(d);
    wreckFx(d);
    fadeMarks();
  }

  root.GuestWorld = { reset, capture, reconcile, step, effectsStep };
})(globalThis);