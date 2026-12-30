// Visual effects for the online guest.
// The host's update() creates every effect while it simulates; the guest never
// runs it. This module rebuilds those effects from the difference between two
// authoritative snapshots. Nothing here damages, moves or spawns game objects,
// and nothing extra is sent over the network.
(function (root) {
  const GAP_MS = 1000; // after a longer hole, start again silently (no stale burst)
  const QUIET_SPECIALS = ['heavy', 'mine', 'ray']; // their new shot already shows them
  let prev = null;
  const stages = [0, 0];
  const velocity = [null, null];

  function reset() {
    prev = null;
    stages.fill(0);
    velocity.fill(null);
  }

  const byId = (list) => new Map((list || []).filter((o) => Number.isInteger(o.id)).map((o) => [o.id, o]));
  const wallKey = (w) => w.slice(0, 4).join('|');
  const heading = (s) => Math.atan2(s.vy, s.vx);
  const turned = (a, b) => Math.abs(Math.atan2(Math.sin(heading(b) - heading(a)), Math.cos(heading(b) - heading(a))));

  // Pure: which visible things happened between two snapshots.
  function diff(a, b) {
    const out = [];
    const oldShots = byId(a.shots), newShots = byId(b.shots);
    const gone = [...oldShots.values()].filter((s) => !newShots.has(s.id));
    const hurt = [];

    b.tanks.forEach((n, i) => {
      const o = a.tanks[i];
      if (!o || !n || !o.alive) return;
      if (n.hp < o.hp) {
        const near = gone.concat([...oldShots.values()])
          .map((s) => [s, Math.hypot(s.x - n.x, s.y - n.y)])
          .filter(([s, l]) => l < 120 && (s.vx || s.vy))
          .sort((x, y) => x[1] - y[1])[0];
        const s = near && near[0];
        hurt.push(n);
        out.push({ k: 'hit', i, dmg: Math.round(o.hp - n.hp), dead: !n.alive, vx: s ? s.vx * 0.4 : 0, vy: s ? s.vy * 0.4 : 0, rico: !!s?.rico, w: s?.w });
      }
      if (!n.alive) return;
      // A shield that ran out by itself has no break effect.
      if (o.sh && !n.sh && !(o.shT > 0 && o.shT < 0.25)) out.push({ k: 'shieldBreak', i });
      if (n.cd > (o.cd || 0) + 0.5) out.push({ k: 'special', i, from: { x: o.x, y: o.y } });
      if (o.cd > 0 && n.cd <= 0) out.push({ k: 'ready', i });
      if (n.ice > 0 && !(o.ice > 0)) out.push({ k: 'freeze', i });
      if (o.ice > 0 && !(n.ice > 0)) out.push({ k: 'shatter', i });
      if (n.warped && !o.warped) out.push({ k: 'warp', i });
      if (o.elix && !n.elix && n.hp > o.hp) out.push({ k: 'elixir', i });
    });

    const fired = new Set();
    for (const s of newShots.values()) {
      if (oldShots.has(s.id) || s.fan) continue;
      const key = `${s.i}:${s.w || ''}`;
      if (fired.has(key) || !b.tanks[s.i]) continue;
      fired.add(key);
      out.push({ k: 'fire', i: s.i, w: s.w || '' });
    }

    for (const s of newShots.values()) {
      const o = oldShots.get(s.id);
      if (!o || s.w === 'mine') continue;
      const shell = !s.w || s.w === 'heavy';
      if (Math.hypot(o.vx, o.vy) > 20 && Math.hypot(s.vx, s.vy) > 20 && turned(o, s) > (s.w === 'rocket' ? 1.2 : 0.12)) {
        out.push({ k: 'bounce', shell, x: s.x, y: s.y, z: s.z, vx: s.vx, vy: s.vy, ox: o.vx, oy: o.vy });
      }
      if (shell && o.vz < -45 && s.vz > 0) out.push({ k: 'skip', x: s.x, y: s.y });
    }
    for (const s of gone) {
      if (s.w === 'mine' && hurt.some((t) => Math.hypot(t.x - s.x, t.y - s.y) < 70)) out.push({ k: 'mineBlast', x: s.x, y: s.y });
    }

    const barrels = byId(b.barrels);
    for (const o of byId(a.barrels).values()) if (!barrels.has(o.id)) out.push({ k: 'barrel', x: o.x, y: o.y });

    const meteors = byId(b.meteors), oldMeteors = byId(a.meteors);
    for (const o of oldMeteors.values()) if (!meteors.has(o.id) && !(b.over > 0)) out.push({ k: 'impact', x: o.x, y: o.y });
    for (const m of meteors.values()) if (!oldMeteors.has(m.id)) out.push({ k: 'fall', x: m.x });
    if (b.warned && !a.warned) out.push({ k: 'siren' });

    const items = byId(b.items);
    for (const o of byId(a.items).values()) {
      const n = items.get(o.id);
      if (!(o.out > 0) && (!n || n.out > 0)) out.push({ k: 'pickup', kind: o.k, c: o.c, x: o.x, y: o.y });
    }

    const walls = new Map((b.walls || []).map((w) => [wallKey(w), w]));
    for (const o of a.walls || []) {
      if (!o[4]) continue;
      const n = walls.get(wallKey(o));
      const x = o[0] + o[2] / 2, y = o[1] + o[3] / 2;
      if (!n) out.push({ k: 'crumble', x, y });
      else if (n[4] < o[4]) out.push({ k: 'crack', x });
    }

    if (a.ev && b.ev) {
      if (b.ev.warn && !a.ev.warn) out.push({ k: 'eventWarn' });
      if (b.ev.on > 0 && !(a.ev.on > 0)) out.push({ k: 'eventStart' });
    }
    if (b.msg && !a.msg && b.over > 1.5) {
      out.push({ k: 'roundEnd', sound: b.champ >= 0 ? 'champ' : b.tanks.some((t) => t.alive) ? 'win' : 'draw' });
    }
    return out;
  }

  const smokeRing = (n, at, o) => { for (let q = 0; q < n; q++) puff(smoke, ...at(q), o); };

  const PLAY = {
    hit(e, t) {
      const freeze = stopT, jolt = shake;
      popNum(t, '−' + fa(e.dmg), '#fff');
      hitFx(t, e.vx, e.vy, e.dmg);
      stopT = Math.max(stopT, freeze); // keep the stronger death effect
      shake = Math.max(shake, jolt);
      if (e.dead) { endBy = { rico: e.rico, w: e.w }; return; }
      boom(t.x, t.y, t.p.c, 16);
      sfx('hit', t.x);
      navigator.vibrate && navigator.vibrate(30);
    },
    shieldBreak(e, t) { sfx('shieldhit', t.x); shake = Math.max(shake, 6); boom(t.x, t.y, '#6ab8ff', 18); },
    fire(e, t) {
      const c = Math.cos(t.a), s = Math.sin(t.a), heavy = e.w === 'heavy';
      if (!e.w || heavy) bit(t.x + c * 4, t.y + s * 4, '#c9a04e', heavy ? 3.4 : 2.3, 90, 170, 1.3, 1);
      if (e.w !== 'mine') {
        t.rec = 1;
        const mz = t.spec.mz[0] * t.spec.sc[0];
        boom(t.x + c * mz, t.y + s * mz, t.p.c, 6);
        for (let i = 1; i <= (heavy ? 5 : 2); i++) puff(smoke, t.x + c * (mz + i * 7), 25, t.y + s * (mz + i * 7), { s: 8 + i, g: 34, l: 0.5 + i * 0.08, c: '#cfc8bc', a: 0.4, up: 14, v: 16 });
      }
      sfx(e.w || 'shot_' + t.spec.id, t.x);
    },
    special(e, t) {
      const k = t.spec.sp, c = Math.cos(t.a), s = Math.sin(t.a);
      if (QUIET_SPECIALS.includes(k)) return;
      if (k === 'dash') { smokeRing(6, (q) => [t.x - c * (20 + q * 6), 8, t.y - s * (20 + q * 6)], { s: 12, g: 36, l: 0.6, c: '#ffcf8a', a: 0.55, up: 16, v: 30 }); sfx('dash', t.x); }
      else if (k === 'shield') { wave(t.x, t.y, '#6ab8ff'); shake = Math.max(shake, 8); sfx('shield', t.x); }
      else if (k === 'cloak') { smokeRing(14, () => [t.x + rnd(-20, 20), 16, t.y + rnd(-20, 20)], { s: 18, g: 30, l: 0.8, c: '#9fb8d8', a: 0.6, up: 24, v: 30 }); sfx('dash', t.x); }
      else if (k === 'frost') { ringWave(t.x, t.y, '#c9f4ff', 10, 150, 0.5); sfx('shield', t.x); }
      else if (k === 'blink') {
        for (const p of [e.from, t]) { boom(p.x, p.y, '#c08cff', 18); ringWave(p.x, p.y, '#c08cff', 10, 60, 0.4); }
        sfx('dash', t.x);
      } else if (k === 'quake') { ringWave(t.x, t.y, '#ffb02a', 10, 160, 0.5); ringWave(t.x, t.y, '#ffe7a3', 10, 110, 0.35); shake = Math.max(shake, 16); sfx('impact', t.x); }
      else if (k === 'nova') { ringWave(t.x, t.y, '#ffcf5a', 10, 90, 0.5); sfx('fan', t.x); }
      else {
        for (let q = 0; q < 10; q++) {
          const o = t.a + rnd(-0.5, 0.5), d = rnd(34, 80);
          puff(fire_, t.x + Math.cos(o) * d, 27, t.y + Math.sin(o) * d, { s: 16, g: 34, l: rnd(0.2, 0.4), c: '#ffd27a', to: '#d8340a', a: 0.9, v: 30 });
        }
        sfx('fan', t.x);
      }
    },
    ready(e, t) { sfx('ready', t.x); },
    freeze(e, t) { sfx('crumble', t.x); },
    shatter(e, t) { shatter(t); },
    warp(e, t) { sfx('spawn', t.x); },
    elixir(e, t) { popNum(t, 'نوش‌دارو', '#7dff6a'); },
    bounce(e) {
      if (e.shell) ricochet({ x: e.x, y: e.y, z: e.z === undefined ? 25 : e.z, vx: e.vx, vy: e.vy }, e.ox, e.oy);
      else boom(e.x, e.y, '#ffd9a0', 3);
    },
    skip(e) { boom(e.x, e.y, '#c9b79a', 1); sfx('bounce', e.x); },
    mineBlast(e) { boom(e.x, e.y, '#ffe14a', 40); },
    barrel(e) { sfx('barrel', e.x); boom(e.x, e.y, '#ff7a2a', 45); wave(e.x, e.y, '#ff7a2a'); scorch(e.x, e.y); shake = Math.max(shake, 13); },
    // The visual half of impact() + blast() in index.html, without their damage.
    impact({ x, y }) {
      boom(x, y, '#ff8a3a', 45); wave(x, y, '#ff8a3a'); glowFloor(x, y); flash(x, y, '#ffd9a0', 210); shake = Math.max(shake, 17); sfx('impact', x);
      for (let i = 0; i < (lite ? 8 : 20); i++) {
        const a = Math.random() * 7, v = rnd(60, 260);
        if (bits.length < BN) bits.push({ x, y: 8, z: y, c: hex(i % 3 ? '#4a342a' : '#ff7a2a'), s: rnd(2, 6), r: a, vx: Math.cos(a) * v, vz: Math.sin(a) * v, vy: rnd(120, 340), l: rnd(0.6, 1.3), d: 1 });
      }
      for (let i = 0; i < (lite ? 4 : 10); i++) {
        puff(fire_, x + rnd(-16, 16), 12, y + rnd(-16, 16), { s: 20, g: 55, l: rnd(0.25, 0.6), c: '#ffd36a', to: '#b8260a', a: 0.8, up: rnd(30, 100), v: 80 });
        puff(smoke, x + rnd(-20, 20), 10, y + rnd(-20, 20), { s: 18, g: 70, l: rnd(1.2, 2.4), c: '#5a4638', to: '#2a2624', a: 0.55, up: rnd(30, 80), v: 50, wait: i * 0.025 });
      }
      crater(x, y);
      embers.push({ x, y, a: 0, em: 0, m: disc(x, y, 70, '#ff6a10', 0.9, 1) });
    },
    fall(e) { sfx('fall', e.x); },
    siren() { sfx('siren'); },
    pickup(e) {
      const t = tanks.filter((o) => o.alive).sort((p, q) => Math.hypot(p.x - e.x, p.y - e.y) - Math.hypot(q.x - e.x, q.y - e.y))[0];
      if (t && ITEM[e.kind]) toast(e.kind, e.c, t);
      sfx('pickup', e.x);
    },
    crack(e) { sfx('crack', e.x); },
    crumble(e) { sfx('crumble', e.x); boom(e.x, e.y, '#c98545', 18); },
    eventWarn() {
      const k = THEMES.indexOf(T), cx = W / 2, cy = H / 2;
      sfx('count');
      banner('⚠ ' + EVS[k][0], k === 4 ? '#ff6a2a' : '#ffd45e');
      if (k === 4) for (const [x, y] of ev.marks) { ringWave(x, y, '#ff3a1a', 55, 10, 1.8); ringWave(x, y, '#ffd23a', 55, 54, 1.8); }
      if (k === 0 || k === 5) ringWave(cx, cy, k ? '#22e0ff' : '#7fd8ff', 60, 10, 1.8);
    },
    eventStart() {
      const k = THEMES.indexOf(T), cx = W / 2, cy = H / 2;
      sfx('crumble', cx);
      if (k === 0) {
        ringWave(cx, cy, '#bfefff', 10, 260, 0.9);
        for (let i = 0; i < (lite ? 16 : 36); i++) {
          bit(cx, cy, i % 2 ? '#bfefff' : '#4ab8e8', 2 + Math.random() * 3, 190, 330, 0.9);
          puff(smoke, cx, 10, cy, { s: 14, g: 30, l: 0.8, c: '#d8f6ff', a: 0.5, up: rnd(30, 120), v: 70 });
        }
      } else if (k === 4) {
        shake = Math.max(shake, 14);
        for (const [x, y] of ev.marks) { boom(x, y, '#ff6a1a', 26); ringWave(x, y, '#ffb02a', 10, 70, 0.5); }
      } else if (k === 5) {
        ringWave(cx, cy, '#22e0ff', 10, Math.max(W, H), 0.8); ringWave(cx, cy, '#ff3fb4', 10, Math.max(W, H), 1.1);
        for (const t of tanks) if (t.alive && t.jam > 0) for (let i = 0; i < 10; i++) bit(t.x, t.y, '#7ff4ff', 1.4, 160, 180, 0.35);
      }
    },
    roundEnd(e) { sfx(e.sound); },
  };

  // Called right after a snapshot was applied to the guest's world.
  function observe(data) {
    if (!Array.isArray(data?.tanks)) return [];
    const last = prev;
    if (last && data.t <= last.t && last.t - data.t < GAP_MS) return []; // repeated or out of order
    prev = data;
    if (!last || last.round !== data.round || last.mapSeed !== data.mapSeed || Math.abs(data.t - last.t) > GAP_MS) {
      // First view of a round, reconnect or late join: nothing to replay.
      data.tanks.forEach((t, i) => { stages[i] = stageOf(t); });
      return [];
    }
    const events = diff(last, data);
    for (const e of events) {
      const t = e.i === undefined ? undefined : tanks[e.i];
      if (e.i !== undefined && !t) continue;
      PLAY[e.k](e, t);
    }
    return events;
  }

  const stageOf = (t) => { const r = t.hp / t.max; return r > 0.7 ? 0 : r > 0.45 ? 1 : r > 0.22 ? 2 : 3; };

  // Per-tank trails that update() emits every frame on the host.
  function trails(t, i, d) {
    const c = Math.cos(t.a), s = Math.sin(t.a), f = (t.vx || 0) * c + (t.vy || 0) * s;
    const chance = (n) => Math.random() < d * n;
    t.rec = Math.max(0, (t.rec || 0) - d * 6);
    if (t.ice > 0 && chance(9)) puff(smoke, t.x + rnd(-20, 20), 12, t.y + rnd(-20, 20), { s: 9, g: 10, l: 0.6, c: '#dff8ff', a: 0.55, up: 10, v: 10 });
    if (!(t.cloak > 0) && Math.abs(f) > 55 && chance(lite ? 5 : 13)) {
      const z = Math.random() < 0.5 ? -15 : 15;
      puff(smoke, t.x - c * 24 * Math.sign(f) - s * z, 6, t.y - s * 24 * Math.sign(f) + c * z, { s: 8, g: 26, l: 0.55 + Math.random() * 0.4, c: T.dust, a: 0.3, up: 12, v: 14 });
    }
    if (chance((Math.abs(f) > 30 ? 9 : 2) * (lite ? 0.4 : 1))) puff(smoke, t.x - c * 27, 18, t.y - s * 27, { s: 5, g: 16, l: 0.6, c: '#3b3835', a: Math.abs(f) > 30 ? 0.34 : 0.18, up: 22, v: 6 });
    if (t.dash > 0) puff(fire_, t.x - c * 24, 14, t.y - s * 24, { s: 18, g: -6, l: 0.2, c: '#ffb45a', a: 0.8 });
    if (Math.abs(f) > 20 && chance(18) && sands.some(([x, y]) => Math.hypot(t.x - x, t.y - y) < S * 0.55)) puff(smoke, t.x - c * 20, 5, t.y - s * 20, { s: 12, g: 34, l: 0.8, c: '#d9b27c', a: 0.55, up: 24, v: 30 });

    // Wall bump: a sudden change of velocity right next to a wall.
    const before = velocity[i];
    velocity[i] = [t.vx || 0, t.vy || 0];
    if (before) {
      const jx = velocity[i][0] - before[0], jy = velocity[i][1] - before[1], j = Math.hypot(jx, jy);
      if (j > 70 && !(t.rec > 0.5) && !(t.dash > 0) && walls.some((w) => near(t.x, t.y, w).l < 28)) {
        shake = Math.max(shake, Math.min(7, j * 0.035));
        sfx('bump', t.x);
        for (let q = 0; q < (lite ? 2 : 5); q++) puff(smoke, t.x - (jx / j) * 22, 10, t.y - (jy / j) * 22, { s: 9, g: 28, l: 0.55, c: T.dust, a: 0.5, up: 20, v: 45 });
      }
    }

    // damageFx() bursts and darkens the hull when the damage stage rises. The
    // host's stage arrives in snapshots, so the guest keeps its own.
    if (!(t.cloak > 0)) { t.stage = stages[i]; damageFx(t, d); stages[i] = t.stage; }
  }

  // Ring waves and the running map event (the rest of mapLife()).
  function mapEffects(d) {
    ev.waves = ev.waves.filter((w) => {
      w.a += d / w.life;
      w.o.scale.setScalar(w.from + (w.to - w.from) * Math.min(1, w.a));
      w.o.material.opacity = Math.max(0, 1 - w.a);
      if (w.a < 1) return true;
      level.remove(w.o); w.o.material.dispose();
      return false;
    });
    if (over > 0 || !(ev.on > 0)) return;
    ev.on = Math.max(0, ev.on - d);
    const k = THEMES.indexOf(T), cx = W / 2, cy = H / 2;
    if (k === 1 || k === 3) {
      const wx = Math.cos(ev.a), wy = Math.sin(ev.a);
      for (let i = 0; i < (lite ? 1 : 3); i++) {
        const [x, y] = anywhere();
        puff(k === 1 ? smoke : fire_, x - wx * 60, rnd(8, 45), y - wy * 60, { s: k === 1 ? 22 : 6, g: k === 1 ? 18 : -3, l: 0.7, c: k === 1 ? '#d8b078' : '#ffffff', a: k === 1 ? 0.45 : 0.9, up: 4, v: 8 });
        bit(x, y, k === 1 ? '#c9a06a' : '#ffffff', 1.5, 200, 30, 0.4);
      }
    } else if (k === 2) {
      shake = Math.max(shake, 7);
      const [x, y] = anywhere();
      puff(smoke, x, 3, y, { s: 12, g: 26, l: 0.8, c: T.dust, a: 0.5, up: 30, v: 10 });
    } else if (k === 6) {
      if ((ev.ring = (ev.ring || 0) - d) < 0) { ev.ring = 0.35; ringWave(cx, cy, '#b58cff', 150, 8, 0.9); }
      const a = Math.random() * 6.28;
      puff(fire_, cx + Math.cos(a) * 80, 18, cy + Math.sin(a) * 80, { s: 9, g: -8, l: 0.5, c: '#d9c8ff', a: 0.9, up: 4, v: 4 });
    } else if (k === 7) {
      for (let i = 0; i < 3; i++) { const [x, y] = anywhere(); puff(fire_, x, rnd(45, 80), y, { s: 5, g: -2, l: 0.7, c: '#a8ffc8', a: 0.85, up: -70, v: 4 }); }
    }
  }

  // Meteor trails, falling sparks and cooling craters (the visual part of rain()).
  function meteorEffects(d) {
    for (const m of meteors) {
      if ((m.em = (m.em || 0) + d) <= 0.025) continue;
      m.em = 0;
      const p = m.rock.position;
      puff(fire_, p.x, p.y, p.z, { s: m.size * 2, g: -m.size, l: 0.3, c: '#ffd36a', to: '#d8300a', a: 0.85, v: 14 });
      puff(smoke, p.x, p.y, p.z, { s: m.size, g: 34, l: 0.9, c: '#6a5448', a: 0.4, v: 10, wait: 0.08 });
    }
    if (age - rainAt >= 0 && !over && Math.random() < d * 14) puff(fire_, rnd(0, W), rnd(120, 240), rnd(0, H), { s: 4, g: 2, l: 1.2, c: '#ffb04a', a: 0.8, up: -90, v: 30 });
    embers = embers.filter((e) => {
      e.a += d;
      const k = 1 - e.a / 5;
      e.m.material.opacity = Math.max(0, k) * (0.7 + 0.3 * Math.sin(e.a * 11));
      if ((e.em += d) > 0.18 && k > 0.2) { e.em = 0; puff(smoke, e.x + rnd(-14, 14), 6, e.y + rnd(-14, 14), { s: 9, g: 30, l: 1.8, c: '#4a403a', a: 0.35 * k, up: 38, v: 8 }); }
      if (k > 0) return true;
      level.remove(e.m); e.m.material.dispose();
      return false;
    });
  }

  // Called once per rendered frame on the guest.
  function step(d) {
    if (cine) return;
    if (over < 0.5) record(d); // the final-blow replay needs the guest's own history
    tanks.forEach((t, i) => { if (t.alive) trails(t, i, d); });
    mapEffects(d);
    meteorEffects(d);
  }

  root.GuestFx = { reset, diff, observe, step };
})(globalThis);
