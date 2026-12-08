#!/usr/bin/env node
/**
 * probe70 — the OPPOSITE-FAILURE bench. Adversarial companion to probe68.
 *
 * probe68 asks "is the car hard to spin and hard to push wide?" and answers yes.
 * That question has a trivial degenerate solution — a car glued to the road that
 * ignores the driver — and probe68 cannot see it, because every metric it prints
 * gets BETTER as the car gets more inert. This file measures the other side:
 *
 *   G  ESC INTERVENTION AUDIT. Assists that fire when the car is not actually
 *      misbehaving are the machine driving, not the player. Counts the steps in
 *      which ESC applied a yaw moment or a corrective brake while the driver was
 *      asking for neither, during honest steady cornering. Motivated by a
 *      specific suspicion: the ESC reference yaw rate is capped at
 *      `MU_Y·G·1.05/v`, a CONSTANT that does not know about `gripBoost` — the
 *      same class of bug the understeer limit's `aMax` was fixed for.
 *   I  DELIBERATE SLIDE. Handbrake, and handbrake plus power, at two speeds.
 *      If a beginner who yanks the handbrake cannot get the car sideways, the
 *      level is not forgiving, it is inert.
 *   J  STEERING GAIN CURVE. Steady lateral g against steer input, 0.1 → 1.0 at
 *      30 m/s. A numb car saturates: more input, no more cornering, no more
 *      slip angle to feel. Reports the marginal gain over the top third of
 *      travel as a fraction of the gain over the bottom third.
 *   K  SURFACE HONESTY. The same steady corner on wet tarmac and on grass.
 *      `gripFloor` and `gripBoost` MULTIPLY, so this is where an assist level
 *      can quietly become better off-road than another level is on tarmac.
 *   L  CATCHABILITY. Provoke a real slide, then hand it back to the driver with
 *      countersteer and see whether the car recovers, and how fast. A car that
 *      cannot be caught is as bad as one that cannot be slid.
 *
 * DISCIPLINE — identical to probe68, and for the same reasons. The game loop is
 * paused and `physics.step(dt, in)` is called synchronously at a fixed dt; the
 * context is swapped for a flat unbounded skidpad with no road, props, traffic,
 * env or race; `reset()` runs between every trial; every condition is measured
 * `--repeats` times with the level order reversed on odd repeats and the car
 * deliberately wrecked in between. Spread is printed, never hidden.
 *
 *   node tools/probe70.mjs
 *   node tools/probe70.mjs --levels=novice,casual,sport --repeats=3
 *   node tools/probe70.mjs --set=novice.gripBoost=1.18,novice.gripBiasR=0
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const arg = (k, d) => {
  const a = process.argv.find((v) => v.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const LEVELS = arg('levels', 'novice,casual').split(',');
const REPEATS = Number(arg('repeats', '2'));
const SET = arg('set', '');
const OUT = 'shots/assist';
mkdirSync(OUT, { recursive: true });

const b = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const p = await b.newPage({ viewport: { width: 900, height: 520 } });
p.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });

const res = await p.evaluate(
  async ({ LEVELS, REPEATS, SET }) => {
    const ctx = window.__game;
    const ph = ctx.physics;
    if (!ph.setAssistLevel) return { error: 'setAssistLevel missing' };

    const DT = 1 / 120;
    const wasPaused = ctx.paused;
    const realCtx = ph.ctx;
    const startLevel = ph.assistLevel;

    // ── the skidpad, with a settable surface ─────────────────────────────
    const surf = { grip: 1, wetness: 0, type: 0 };
    const flatTerrain = {
      extent: 20000,
      sampleHeight: () => 0,
      sampleNormal: (x, z, out) => out.set(0, 1, 0),
      sampleSurface: (x, z, out) => {
        out.height = 0;
        out.normal.set(0, 1, 0);
        out.surface = surf.type;
        out.grip = surf.grip;
        out.drag = 1;
        out.roughness = 0;
        out.wetness = surf.wetness;
        return out;
      },
    };
    const rig = Object.create(Object.getPrototypeOf(realCtx));
    Object.assign(rig, realCtx);
    rig.terrain = flatTerrain;
    rig.road = null;
    rig.props = null;
    rig.traffic = null;
    rig.env = null;
    rig.race = null;
    ctx.paused = true;
    ph.ctx = rig;
    const dry = () => { surf.grip = 1; surf.wetness = 0; surf.type = 0; };

    const tweaks = [];
    if (SET) {
      for (const kv of SET.split(',')) {
        const [lhs, rhs] = kv.split('=');
        const [lvl, field] = lhs.split('.');
        tweaks.push({ lvl, field, value: Number(rhs) });
      }
    }
    const applyTweaks = (lvl) => {
      ph.setAssistLevel(lvl);
      let n = 0;
      for (const t of tweaks) {
        if (t.lvl !== lvl) continue;
        ph.A[t.field] = t.value;
        n++;
      }
      if (n) ph.applyPresetTyres();
      return n;
    };

    const IN = {
      steer: 0, throttle: 0, brake: 0, handbrake: 0,
      gearUp: false, gearDown: false, clutch: 0, resetCar: false,
      changeCamera: false, toggleUI: false, lookBack: false, horn: false,
      usingGamepad: false,
    };
    const zeroIn = () => { IN.steer = 0; IN.throttle = 0; IN.brake = 0; IN.handbrake = 0; };
    const spd = () => ph.telemetry.speedAbs;
    const step = () => ph.step(DT, IN);
    const run = (secs) => { const n = Math.round(secs / DT); for (let i = 0; i < n; i++) step(); };
    const holdSpeed = (v) => {
      const e = v - spd();
      IN.throttle = Math.max(0, Math.min(1, e * 0.35));
      IN.brake = Math.max(0, Math.min(1, -e * 0.35));
    };
    const spawn = () => {
      const pos = ph.position.clone().set(0, 0, 0);
      zeroIn();
      ph.reset(pos, 0);
      run(0.25);
    };
    const spoolTo = (v) => {
      zeroIn();
      IN.throttle = 1;
      for (let i = 0; i < 4000; i++) {
        if (spd() >= v) { IN.throttle = 0; return true; }
        step();
      }
      return false;
    };
    const wreck = () => {
      dry();
      spoolTo(30);
      IN.steer = 1; IN.throttle = 1; IN.handbrake = 1;
      run(3);
      zeroIn();
      run(1);
    };
    const deg = (r) => (r * 180) / Math.PI;

    // ── handedness, measured not derived ─────────────────────────────────
    const handedness = () => {
      dry(); spawn(); spoolTo(15);
      const f = ph.position.clone().set(0, 0, 1);
      const u = ph.position.clone().set(0, 1, 0);
      const right = f.clone().cross(u).normalize();
      const p0 = ph.position.clone();
      IN.steer = 0.4;
      for (let i = 0; i < Math.round(1.5 / DT); i++) { holdSpeed(15); step(); }
      const d = ph.position.clone().sub(p0);
      zeroIn();
      return {
        rightAxis: `${right.x.toFixed(0)},${right.y.toFixed(0)},${right.z.toFixed(0)}`,
        lateralM: +d.dot(right).toFixed(3),
      };
    };

    /**
     * ── G: ESC intervention audit ────────────────────────────────────────
     * Settle in a steady corner, then watch. The driver is holding a constant
     * steer and a speed-hold throttle; they are not braking and not sliding.
     * Anything ESC does here is the car overruling a driver who is doing
     * nothing wrong. `escYaw` is zeroed at the top of every brake update, so
     * sampling it after step() is that step's value; `brakeT` on a front wheel
     * with no brake input and no handbrake can only be ESC.
     */
    const escAudit = (v, s) => {
      dry(); spawn(); spoolTo(v);
      IN.steer = s;
      for (let i = 0; i < Math.round(2.5 / DT); i++) { holdSpeed(v); step(); }
      let nYaw = 0, nBrake = 0, maxYaw = 0, maxBrake = 0, m = 0, gSum = 0;
      // SIGN, because "ESC is active" means two opposite things. `escYaw` is a
      // torque about +Y; the car's own yaw rate is `angularVelocity.y`. Same
      // sign = the assist is adding rotation INTO the corner, i.e. steering for
      // the player. Opposite sign = it is stabilising, which is its job.
      let signed = 0, nInto = 0, maxInto = 0;
      const at = {};
      const n = Math.round(4 / DT);
      for (let i = 0; i < n; i++) {
        holdSpeed(v);
        step();
        // Only count steps in which the driver asked for no brake at all.
        if (IN.brake < 0.01 && IN.handbrake < 0.01) {
          const e = ph.escYaw;
          const y = Math.abs(e);
          if (y > 1e-9) {
            nYaw++;
            if (y > maxYaw) {
              maxYaw = y;
              at.v = +ph.telemetry.speedAbs.toFixed(2);
              at.yaw = +ph.angularVelocity.y.toFixed(3);
              at.steerDeg = +deg(ph.telemetry.steerAngle).toFixed(2);
              at.driftDeg = +deg(ph.telemetry.driftAngle).toFixed(2);
              at.gLat = +Math.abs(ph.telemetry.gLat).toFixed(3);
              at.drift01 = +ph.driftIntent.toFixed(3);
            }
            const into = e * Math.sign(ph.angularVelocity.y) > 0;
            signed += into ? 1 : -1;
            if (into) { nInto++; if (y > maxInto) maxInto = y; }
          }
          const bt = Math.max(ph.brakeT[0], ph.brakeT[1]);
          if (bt > 1) { nBrake++; if (bt > maxBrake) maxBrake = bt; }
        }
        gSum += Math.abs(ph.telemetry.gLat); m++;
      }
      zeroIn();
      return {
        pctYaw: +((100 * nYaw) / n).toFixed(1),
        pctBrake: +((100 * nBrake) / n).toFixed(1),
        maxYawNm: Math.round(maxYaw),
        maxBrakeNm: Math.round(maxBrake),
        pctInto: +((100 * nInto) / n).toFixed(1),
        maxIntoNm: Math.round(maxInto),
        dir: signed > 0 ? 'INTO' : signed < 0 ? 'stabilising' : '-',
        at,
        latG: +(gSum / m).toFixed(3),
      };
    };

    /**
     * ── I: deliberate slide ──────────────────────────────────────────────
     * The player WANTS the car sideways and does the most obvious thing. If
     * this cannot produce a slide the level is inert, not forgiving.
     */
    const provoke = (v, mode) => {
      dry(); spawn(); spoolTo(v);
      IN.steer = 0.7;
      for (let i = 0; i < Math.round(1.5 / DT); i++) { holdSpeed(v); step(); }
      const d0 = Math.abs(ph.telemetry.driftAngle);
      IN.steer = mode === 'hb+power' ? 1 : 0.9;
      IN.handbrake = 1;
      IN.throttle = mode === 'hb+power' ? 1 : 0;
      IN.brake = 0;
      let peak = 0;
      for (let i = 0; i < Math.round(2 / DT); i++) {
        step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peak) peak = a;
      }
      // Release the handbrake, keep the throttle: does the slide survive?
      IN.handbrake = 0;
      if (mode === 'hb+power') IN.throttle = 1;
      let held = 0;
      for (let i = 0; i < Math.round(2 / DT); i++) {
        step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peak) peak = a;
        if (a > 0.175) held++;   // 10 deg
      }
      const endDeg = Math.abs(ph.telemetry.driftAngle);
      zeroIn();
      return {
        settledDeg: +deg(d0).toFixed(2),
        peakDeg: +deg(peak).toFixed(2),
        heldS: +(held * DT).toFixed(2),
        endDeg: +deg(endDeg).toFixed(2),
        endKmh: Math.round(spd() * 3.6),
      };
    };

    /**
     * ── J: steering gain curve ───────────────────────────────────────────
     * Steady lateral g against steer input at a fixed speed. Numbness is
     * saturation: the last third of the driver's travel buying nothing.
     */
    const gainCurve = (v) => {
      const pts = [];
      for (const s of [0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1.0]) {
        dry(); spawn(); spoolTo(v);
        IN.steer = s;
        const n = Math.round(4 / DT);
        const tail = Math.round(1.5 / DT);
        let g = 0, dr = 0, sa = 0, m = 0;
        for (let i = 0; i < n; i++) {
          holdSpeed(v);
          step();
          if (i >= n - tail) {
            g += Math.abs(ph.telemetry.gLat);
            dr += Math.abs(ph.telemetry.driftAngle);
            sa += Math.abs(ph.telemetry.steerAngle);
            m++;
          }
        }
        zeroIn();
        pts.push({ s, g: +(g / m).toFixed(3), drift: +deg(dr / m).toFixed(2), steerDeg: +deg(sa / m).toFixed(2) });
      }
      const gAt = (i) => pts[i].g;
      const lo = (gAt(2) - gAt(0)) / (pts[2].s - pts[0].s);   // 0.15 → 0.45
      const hi = (gAt(6) - gAt(4)) / (pts[6].s - pts[4].s);   // 0.75 → 1.0
      return {
        pts,
        gainLo: +lo.toFixed(3),
        gainHi: +hi.toFixed(3),
        // 1 = perfectly linear, 0 = the top of the travel does nothing at all.
        linearity: +(hi / Math.max(lo, 1e-6)).toFixed(3),
        gSpan: +(gAt(6) - gAt(0)).toFixed(3),
        steerSpan: +(pts[6].steerDeg - pts[0].steerDeg).toFixed(2),
      };
    };

    /** ── K: surface honesty ───────────────────────────────────────────── */
    const onSurface = (grip, wetness, type, v, s) => {
      dry();
      spawn(); spoolTo(v);
      surf.grip = grip; surf.wetness = wetness; surf.type = type;
      IN.steer = s;
      const n = Math.round(5 / DT);
      const tail = Math.round(1.5 / DT);
      let g = 0, dr = 0, m = 0, peak = 0;
      for (let i = 0; i < n; i++) {
        holdSpeed(v);
        step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peak) peak = a;
        if (i >= n - tail) { g += Math.abs(ph.telemetry.gLat); dr += a; m++; }
      }
      zeroIn(); dry();
      return { latG: +(g / m).toFixed(3), driftDeg: +deg(dr / m).toFixed(2), peakDeg: +deg(peak).toFixed(2) };
    };

    /**
     * ── L: catchability ──────────────────────────────────────────────────
     * Provoke a genuine slide with the handbrake, then drive out of it the way
     * a player would — countersteer into the slide, throttle off. Time to get
     * back under 5 deg. 99 means it never did.
     */
    const catchIt = (v) => {
      dry(); spawn(); spoolTo(v);
      IN.steer = 0.8;
      for (let i = 0; i < Math.round(1.2 / DT); i++) { holdSpeed(v); step(); }
      IN.handbrake = 1; IN.throttle = 0; IN.brake = 0;
      let peak = 0;
      for (let i = 0; i < Math.round(1.2 / DT); i++) {
        step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peak) peak = a;
      }
      IN.handbrake = 0;
      // Countersteer: oppose the slide, which is the sign of driftAngle.
      const sign = Math.sign(ph.telemetry.driftAngle) || 1;
      let tCaught = 99;
      const n = Math.round(3 / DT);
      for (let i = 0; i < n; i++) {
        IN.steer = sign * 0.9;
        IN.throttle = 0.15;
        step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peak) peak = a;
        if (tCaught === 99 && a < 0.0873 && i > 12) tCaught = (i + 1) * DT;  // 5 deg
      }
      zeroIn();
      return { peakDeg: +deg(peak).toFixed(2), tCaughtS: +tCaught.toFixed(3), endKmh: Math.round(spd() * 3.6) };
    };

    const rows = [];
    let hand = null;
    for (let rep = 0; rep < REPEATS; rep++) {
      const order = rep % 2 === 0 ? LEVELS : [...LEVELS].reverse();
      for (const lvl of order) {
        const nTweak = applyTweaks(lvl);
        if (rep > 0) wreck();
        if (!hand) hand = handedness();
        rows.push({
          rep, lvl, nTweak,
          G20: escAudit(20, 1), G30: escAudit(30, 0.8), G14: escAudit(14, 1),
          I15: provoke(15, 'hb'), I15p: provoke(15, 'hb+power'), I30: provoke(30, 'hb'),
          J: gainCurve(30),
          Kwet: onSurface(1, 0.9, 0, 30, 0.8),
          Kgrass: onSurface(0.35, 0, 2, 30, 0.8),
          L: catchIt(28),
        });
      }
    }

    ph.ctx = realCtx;
    ph.setAssistLevel(startLevel);
    ctx.paused = wasPaused;
    return { rows, hand, tweaks };
  },
  { LEVELS, REPEATS, SET },
);

if (res.error) { console.log('ERROR:', res.error); await b.close(); process.exit(1); }

const { rows, hand, tweaks } = res;
console.log(`\nhandedness: right = (${hand.rightAxis});  lateral displacement at steer +0.4 = ` +
            `${hand.lateralM} m  ${hand.lateralM > 0 ? 'OK' : '*** INVERTED ***'}`);
if (tweaks.length) console.log('overrides:', tweaks.map((t) => `${t.lvl}.${t.field}=${t.value}`).join(' '));

const levels = [...new Set(rows.map((r) => r.lvl))];
const pick = (lvl, path) => rows.filter((r) => r.lvl === lvl).map((r) => path.split('.').reduce((o, k) => o[k], r));
const fmt = (vals) => {
  const nums = vals.map(Number);
  const lo = Math.min(...nums), hi = Math.max(...nums);
  const s = String(nums[0]);
  return lo === hi ? s.padStart(9) : `${s}~${hi}`.padStart(9);
};
const table = (title, cols) => {
  console.log(`\n${title}`);
  console.log('  level      ' + cols.map((c) => c[0].padStart(9)).join(' ') + '   spread');
  for (const lvl of levels) {
    const cells = cols.map((c) => fmt(pick(lvl, c[1])));
    const spread = cols.some((c) => new Set(pick(lvl, c[1]).map(String)).size > 1) ? 'VARIES' : 'none';
    console.log(`  ${lvl.padEnd(10)} ` + cells.join(' ') + `   ${spread}`);
  }
};

table('G  ESC YAW MOMENT while the driver is doing nothing wrong (% of steps, peak N·m)', [
  ['14 %yaw', 'G14.pctYaw'], ['14 pkNm', 'G14.maxYawNm'], ['14 %into', 'G14.pctInto'], ['14 intoNm', 'G14.maxIntoNm'], ['14 latG', 'G14.latG'],
  ['20 %yaw', 'G20.pctYaw'], ['20 pkNm', 'G20.maxYawNm'], ['20 %into', 'G20.pctInto'], ['20 intoNm', 'G20.maxIntoNm'],
  ['30 %yaw', 'G30.pctYaw'], ['30 pkNm', 'G30.maxYawNm'], ['30 %into', 'G30.pctInto'], ['30 intoNm', 'G30.maxIntoNm'],
]);
console.log('   …car state at the biggest 14 m/s yaw moment:');
for (const lvl of levels) console.log(`   ${lvl.padEnd(10)}`, JSON.stringify(pick(lvl, 'G14.at')[0]));
table('I  DELIBERATE SLIDE — handbrake (peak drift deg, s held past 10 deg)', [
  ['15 peak', 'I15.peakDeg'], ['15 held', 'I15.heldS'], ['15 end', 'I15.endDeg'],
  ['15p peak', 'I15p.peakDeg'], ['15p held', 'I15p.heldS'], ['15p end', 'I15p.endDeg'],
  ['30 peak', 'I30.peakDeg'], ['30 held', 'I30.heldS'],
]);
table('J  STEERING GAIN at 30 m/s — linearity 1 = linear, 0 = top of travel is dead', [
  ['gain lo', 'J.gainLo'], ['gain hi', 'J.gainHi'], ['linearity', 'J.linearity'],
  ['g span', 'J.gSpan'], ['steer span', 'J.steerSpan'],
]);
for (const lvl of levels) {
  const pts = pick(lvl, 'J.pts')[0];
  console.log(`  ${lvl.padEnd(10)} ` + pts.map((q) => `${q.s}:${q.g}g/${q.drift}d`).join('  '));
}
table('K  SURFACE HONESTY — same corner, wet tarmac and grass (30 m/s, steer 0.8)', [
  ['wet latG', 'Kwet.latG'], ['wet drift', 'Kwet.driftDeg'], ['wet peak', 'Kwet.peakDeg'],
  ['grass g', 'Kgrass.latG'], ['grass dr', 'Kgrass.driftDeg'], ['grass pk', 'Kgrass.peakDeg'],
]);
table('L  CATCHABILITY — handbrake slide at 28 m/s, then countersteer out', [
  ['peak deg', 'L.peakDeg'], ['t caught', 'L.tCaughtS'], ['end kmh', 'L.endKmh'],
]);

console.log(`\nrepeats: ${REPEATS} per level, order reversed on odd repeats, car wrecked before`);
console.log('every trial from repeat 1 on. "spread: none" is the reproducibility proof.');
writeFileSync(`${OUT}/probe70.json`, JSON.stringify(res, null, 1));
await b.close();
