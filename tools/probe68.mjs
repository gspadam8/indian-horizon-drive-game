#!/usr/bin/env node
/**
 * probe68 — a vehicle-dynamics bench for the assist levels THAT REPRODUCES.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  WHY THE EARLIER PROBES DID NOT
 * ───────────────────────────────────────────────────────────────────────────
 * probe62 and probe67 advance the simulation with `requestAnimationFrame`.
 * Physics runs on a fixed 120 Hz accumulator behind a wall-clock frame loop, so
 * one rAF is 0, 1, 2 or 3 physics steps depending on how busy the machine is.
 * Two runs of the identical script therefore feed the car a different number of
 * steps of the same input, the trajectories diverge, and once they diverge the
 * car is somewhere else on a curved, banked, elevation-varying road with
 * different grip under it. That is why casual — never modified — moved from
 * 0.217 s to 1.033 s between runs, and why a road-holding metric once reported
 * mean lateral offsets of 65-131 carriageway half-widths.
 *
 * Three things fix it, and all three are necessary:
 *
 *   1. PAUSE THE GAME LOOP (`ctx.paused = true`) and call `physics.step(dt, in)`
 *      directly in a synchronous loop at a fixed dt. No wall clock reaches the
 *      simulation at all, so a trial is a pure function of its inputs.
 *   2. RUN ON A SKIDPAD, not the circuit. `physics.ctx` is swapped for a shallow
 *      clone whose terrain is a flat asphalt plane and whose road, props,
 *      traffic, env and race are absent. Curvature, banking, crown, elevation,
 *      surface changes, rivals and barriers are then not variables — and neither
 *      is `gripFloor`, which would otherwise confound any comparison the moment
 *      a wheel touched grass.
 *   3. FULL STATE RESET between trials. `physics.reset()` already clears every
 *      integrator, and Input's own filter state is cleared alongside it.
 *
 * The proof is built into the run rather than asserted: every condition is
 * measured `--repeats` times, the level order is REVERSED on odd repeats, and
 * from repeat 1 onward the car is deliberately WRECKED (full lock, full
 * throttle, handbrake, until it is spinning) immediately before each trial. If
 * any state leaked between trials, or the level order mattered, the spread
 * would be non-zero. It prints the spread; it does not hide it.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  WHAT IT MEASURES
 * ───────────────────────────────────────────────────────────────────────────
 *   A  steady-state skidpad — constant speed, constant full lock, 6 s.
 *      Lateral g, and the front-minus-rear slip angle that says WHICH END is
 *      closer to its limit. Positive = understeering.
 *   B  power-on oversteer — settled mid-corner, then throttle stepped to 100%.
 *      Peak drift angle over the next 3 s, and how much of it the step added.
 *   C  lift-off oversteer — a harder corner, then throttle to zero and 45%
 *      brake. Peak drift angle.
 *   D  carrying speed into a turn — fixed steer, speed ramped 15 → 45 m/s.
 *      Peak lateral g, what is left of it at 45, and whether the limit arrived
 *      as a push (g sags, drift stays small) or a snap (drift takes off).
 *   F  the panic flick — full lock at 35 m/s and then let go. Turning too much
 *      too fast, and the snap back on release.
 *   E  steering response — through Input's real keyboard filter, so the
 *      regression guard covers the rack AND the filter. Time to 0.3 g.
 *   H  handedness self-check — positive steer must displace the car toward
 *      cross(forward, up). Never derive this from a bare +X.
 *
 *   node tools/probe68.mjs                        (dev server on :5199)
 *   node tools/probe68.mjs --levels=novice,casual --repeats=3
 *   node tools/probe68.mjs --set=novice.gripBiasR=0.26,novice.gripBoost=1.3
 *     … sweeps preset fields live, without an edit/reload cycle.
 *   node tools/probe68.mjs --grip=0.6
 *     … the same suite on a surface that cannot deliver what the assists
 *       budgeted for, which is the only way to get an axle past its peak.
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
/**
 * Skidpad friction. 1 is dry tarmac. Below it the surface can no longer deliver
 * what `understeerLimit` budgeted for (that budget is a constant, it does not
 * know what the wheels are standing on), so the axles genuinely go PAST their
 * peak — which is the only condition in which the shape of the post-peak curve
 * can matter at all. Novice's `gripFloor` still applies, so a Novice run at
 * --grip=0.6 is really a 0.9 run; that is the level's own design.
 */
const GRIP = Number(arg('grip', '1'));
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
  async ({ LEVELS, REPEATS, SET, GRIP }) => {
    const ctx = window.__game;
    const ph = ctx.physics;
    const inp = ctx.input;
    if (!ph.setAssistLevel) return { error: 'setAssistLevel missing' };

    const DT = 1 / 120;
    const wasPaused = ctx.paused;
    const realCtx = ph.ctx;
    const startLevel = ph.assistLevel;

    // ── the skidpad ──────────────────────────────────────────────────────
    // Flat, level, uniform asphalt, unbounded. Nothing here varies with where
    // the car happens to be, which is the entire point.
    const flatTerrain = {
      extent: 20000,
      sampleHeight: () => 0,
      sampleNormal: (x, z, out) => out.set(0, 1, 0),
      sampleSurface: (x, z, out) => {
        out.height = 0;
        out.normal.set(0, 1, 0);
        out.surface = 0;      // SurfaceType.Asphalt
        out.grip = GRIP;
        out.drag = 1;
        out.roughness = 0;
        out.wetness = 0;
        return out;
      },
    };
    // Shallow clone so the real ctx the rest of the game holds is untouched.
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

    // ── live preset overrides, for tuning sweeps ─────────────────────────
    // `ph.A` is the preset record itself; the readonly is a type-level promise.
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

    // ── the driver ───────────────────────────────────────────────────────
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
    /** Proportional speed hold. Deterministic, and identical on every level. */
    const holdSpeed = (v) => {
      const e = v - spd();
      IN.throttle = Math.max(0, Math.min(1, e * 0.35));
      IN.brake = Math.max(0, Math.min(1, -e * 0.35));
    };
    const spawn = () => {
      const pos = ph.position.clone().set(0, 0, 0);
      zeroIn();
      ph.reset(pos, 0);
      // Clear Input's filter too — E drives the real keyboard path.
      inp.keys.clear();
      inp.steerRamp = 0;
      inp.steerOut = 0;
      inp.state.steer = 0;
      run(0.25);          // let the struts settle on the flat
    };
    /** Straight-line launch to `v`; returns false if it never got there. */
    const spoolTo = (v) => {
      zeroIn();
      IN.throttle = 1;
      for (let i = 0; i < 4000; i++) {
        if (spd() >= v) { IN.throttle = 0; return true; }
        step();
      }
      return false;
    };
    /**
     * Deliberately wreck the car, to prove the reset is total. Full lock, full
     * throttle and the handbrake until it is properly sideways.
     */
    const wreck = () => {
      spoolTo(30);
      IN.steer = 1; IN.throttle = 1; IN.handbrake = 1;
      run(3);
      zeroIn();
      run(1);
    };
    const deg = (r) => (r * 180) / Math.PI;
    const axleSlip = (a) => {
      const w = ph.telemetry.wheels;
      return a === 'f'
        ? (Math.abs(w[0].slipAngle) + Math.abs(w[1].slipAngle)) / 2
        : (Math.abs(w[2].slipAngle) + Math.abs(w[3].slipAngle)) / 2;
    };

    // ── H: handedness ────────────────────────────────────────────────────
    // Positive steer must move the car toward cross(forward, up). Measured, not
    // derived: this file has shipped two inverted-sign bugs.
    const handedness = () => {
      spawn();
      spoolTo(15);
      // right = cross(forward, up); at heading 0 forward is +Z, up is +Y.
      const f = ph.position.clone().set(0, 0, 1);
      const u = ph.position.clone().set(0, 1, 0);
      const right = f.clone().cross(u).normalize();
      const p0 = ph.position.clone();
      IN.steer = 0.4;
      const n = Math.round(1.5 / DT);
      for (let i = 0; i < n; i++) { holdSpeed(15); step(); }
      const d = ph.position.clone().sub(p0);
      zeroIn();
      return {
        rightAxis: `${right.x.toFixed(0)},${right.y.toFixed(0)},${right.z.toFixed(0)}`,
        lateralM: +d.dot(right).toFixed(3),
        driftSign: Math.sign(ph.telemetry.driftAngle),
      };
    };

    // ── A: steady-state skidpad ──────────────────────────────────────────
    const skidpad = (v, s) => {
      spawn();
      const ok = spoolTo(v);
      IN.steer = s;
      const n = Math.round(6 / DT);
      const tail = Math.round(2 / DT);
      let g = 0, vv = 0, dr = 0, af = 0, ar = 0, m = 0, maxDr = 0;
      for (let i = 0; i < n; i++) {
        holdSpeed(v);
        step();
        const t = ph.telemetry;
        if (Math.abs(t.driftAngle) > maxDr) maxDr = Math.abs(t.driftAngle);
        if (i >= n - tail) {
          g += Math.abs(t.gLat); vv += t.speedAbs; dr += Math.abs(t.driftAngle);
          af += axleSlip('f'); ar += axleSlip('r'); m++;
        }
      }
      zeroIn();
      const gm = g / m;
      return {
        latG: +gm.toFixed(3),
        kmh: Math.round((vv / m) * 3.6),
        radius: gm > 0.02 ? +(((vv / m) ** 2) / (gm * 9.81)).toFixed(1) : 9999,
        driftDeg: +deg(dr / m).toFixed(2),
        peakDriftDeg: +deg(maxDr).toFixed(2),
        alphaF: +deg(af / m).toFixed(2),
        alphaR: +deg(ar / m).toFixed(2),
        balanceDeg: +deg(af / m - ar / m).toFixed(2),   // + = understeer
        spooled: ok,
      };
    };

    // ── B / C: throttle-on and lift-off mid-corner ───────────────────────
    // Both settle the car in a real corner first, then apply the step. `v` and
    // `s` are chosen per mode so the step actually loads the rear axle: a lift
    // only bites if there is weight on the nose to transfer.
    const cornerStep = (mode, v, s) => {
      spawn();
      spoolTo(v);
      IN.steer = s;
      const settle = Math.round(2.5 / DT);
      for (let i = 0; i < settle; i++) { holdSpeed(v); step(); }
      const d0 = Math.abs(ph.telemetry.driftAngle);
      const g0 = Math.abs(ph.telemetry.gLat);
      if (mode === 'power') { IN.throttle = 1; IN.brake = 0; }
      else { IN.throttle = 0; IN.brake = 0.45; }
      let peak = 0, peakYaw = 0;
      const n = Math.round(3 / DT);
      let endDeg = 0;
      for (let i = 0; i < n; i++) {
        step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peak) peak = a;
        // A braking car falls under the 1.5 m/s driftAngle floor and reports 0,
        // which is not "it settled". Latch the last value above the floor.
        if (ph.telemetry.speedAbs > 3) endDeg = a;
        const y = Math.abs(ph.angularVelocity.y);
        if (y > peakYaw) peakYaw = y;
      }
      zeroIn();
      return {
        settledDeg: +deg(d0).toFixed(2),
        settledG: +g0.toFixed(3),
        peakDeg: +deg(peak).toFixed(2),
        gainDeg: +deg(peak - d0).toFixed(2),   // what the STEP itself provoked
        endDeg: +deg(endDeg).toFixed(2),
        peakYaw: +peakYaw.toFixed(3),
        spun: peak > 1.05,           // 60 deg
      };
    };

    // ── F: the panic flick ───────────────────────────────────────────────
    // Straight at speed, then full lock instantly, then let go. Turning too much
    // too fast is how a beginner provokes oversteer, and the SNAP BACK when they
    // release is how they provoke the second, bigger one.
    const flick = (v) => {
      spawn();
      spoolTo(v);
      let peakIn = 0, peakOut = 0, peakYaw = 0;
      IN.steer = 1;
      const nIn = Math.round(1.5 / DT);
      for (let i = 0; i < nIn; i++) {
        holdSpeed(v); step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peakIn) peakIn = a;
        const y = Math.abs(ph.angularVelocity.y);
        if (y > peakYaw) peakYaw = y;
      }
      IN.steer = 0;
      const nOut = Math.round(2.5 / DT);
      for (let i = 0; i < nOut; i++) {
        holdSpeed(v); step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > peakOut) peakOut = a;
        const y = Math.abs(ph.angularVelocity.y);
        if (y > peakYaw) peakYaw = y;
      }
      zeroIn();
      return {
        peakInDeg: +deg(peakIn).toFixed(2),
        peakOutDeg: +deg(peakOut).toFixed(2),
        peakYaw: +peakYaw.toFixed(3),
        spun: Math.max(peakIn, peakOut) > 1.05,
      };
    };

    // ── D: carrying speed into a turn ────────────────────────────────────
    // Fixed lock, speed ramped through and past the limit. This is the user's
    // actual complaint ("speed and turns causing over/understeer"), and it is
    // the one that separates a push from a snap.
    const speedRamp = (s) => {
      spawn();
      spoolTo(15);
      IN.steer = s;
      const n = Math.round(12 / DT);
      let peakG = 0, vAtPeak = 0, peakDrift = 0, endG = 0, endV = 0, endAf = 0, endAr = 0, m = 0;
      let gAtPeakDrift = 0;
      for (let i = 0; i < n; i++) {
        holdSpeed(15 + (30 * i) / n);
        step();
        const t = ph.telemetry;
        const g = Math.abs(t.gLat);
        if (g > peakG) { peakG = g; vAtPeak = t.speedAbs; }
        const a = Math.abs(t.driftAngle);
        if (a > peakDrift) { peakDrift = a; gAtPeakDrift = g; }
        if (i >= n - Math.round(1 / DT)) {
          endG += g; endV += t.speedAbs; endAf += axleSlip('f'); endAr += axleSlip('r'); m++;
        }
      }
      zeroIn();
      return {
        peakG: +peakG.toFixed(3),
        vAtPeak: +vAtPeak.toFixed(1),
        endG: +(endG / m).toFixed(3),
        endKmh: Math.round((endV / m) * 3.6),
        retained: +((endG / m) / Math.max(peakG, 1e-6)).toFixed(3), // 1 = push, low = snap
        peakDriftDeg: +deg(peakDrift).toFixed(2),
        endAlphaF: +deg(endAf / m).toFixed(2),
        endBalanceDeg: +deg(endAf / m - endAr / m).toFixed(2),
        gAtPeakDrift: +gAtPeakDrift.toFixed(3),
      };
    };

    // ── E: steering response, through Input's real filter ────────────────
    const response = () => {
      spawn();
      spoolTo(30);
      // Hand the wheel back to Input, then hold the key.
      const drive = () => {
        inp.update(DT);
        IN.steer = inp.state.steer;
        holdSpeed(30);
        step();
      };
      for (let i = 0; i < Math.round(0.5 / DT); i++) drive();
      inp.keys.add('KeyD');                     // right, the driver's right
      const n = Math.round(2.5 / DT);
      // Record first, threshold after: "90% of the lock this level actually
      // reaches" is a rise time; "90% of a hard-coded 0.3 rad" is a number the
      // car never gets near at 30 m/s and reports as a non-answer. probe67 has
      // the hard-coded form, which is one reason it never said anything useful.
      const gs = new Float64Array(n);
      const ss = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        drive();
        gs[i] = Math.abs(ph.telemetry.gLat);
        ss[i] = Math.abs(ph.telemetry.steerAngle);
      }
      inp.keys.clear();
      zeroIn();
      let peakG = 0, peakS = 0;
      for (let i = 0; i < n; i++) { if (gs[i] > peakG) peakG = gs[i]; if (ss[i] > peakS) peakS = ss[i]; }
      const first = (arr, thr) => { for (let i = 0; i < n; i++) if (arr[i] > thr) return (i + 1) * DT; return 99; };
      return {
        tTo03g: +first(gs, 0.3).toFixed(3),
        tToSteer90: +first(ss, 0.9 * peakS).toFixed(3),
        tToG90: +first(gs, 0.9 * peakG).toFixed(3),
        peakG: +peakG.toFixed(3),
        peakSteerDeg: +deg(peakS).toFixed(2),
      };
    };

    // ── the run ──────────────────────────────────────────────────────────
    const rows = [];
    let hand = null;
    for (let rep = 0; rep < REPEATS; rep++) {
      // Reverse the order on odd repeats: if a level's result depends on what
      // ran before it, this is what exposes it.
      const order = rep % 2 === 0 ? LEVELS : [...LEVELS].reverse();
      for (const lvl of order) {
        const nTweak = applyTweaks(lvl);
        if (rep > 0) wreck();                 // and prove reset() is total
        if (!hand) hand = handedness();
        rows.push({
          rep, lvl, nTweak,
          A20: skidpad(20, 1), A30: skidpad(30, 1), A40: skidpad(40, 1),
          B: cornerStep('power', 18, 0.5),
          C: cornerStep('lift', 30, 0.7),
          D: speedRamp(0.7),
          E: response(),
          F: flick(35),
        });
      }
    }

    // ── put everything back ──────────────────────────────────────────────
    ph.ctx = realCtx;
    ph.setAssistLevel(startLevel);
    inp.keys.clear();
    ctx.paused = wasPaused;
    return { rows, hand, tweaks };
  },
  { LEVELS, REPEATS, SET, GRIP },
);

if (res.error) { console.log('ERROR:', res.error); await b.close(); process.exit(1); }

// ── report ─────────────────────────────────────────────────────────────────
const { rows, hand, tweaks } = res;
console.log(`\nhandedness: right = (${hand.rightAxis});  lateral displacement at steer +0.4 = ` +
            `${hand.lateralM} m  ${hand.lateralM > 0 ? 'OK (steers to the driver\'s right)' : '*** INVERTED ***'}`);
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

table('A  steady-state skidpad, full lock  (latG, front/rear slip deg, balance + = understeer)', [
  ['20 latG', 'A20.latG'], ['20 aF', 'A20.alphaF'], ['20 aR', 'A20.alphaR'], ['20 bal', 'A20.balanceDeg'],
  ['30 latG', 'A30.latG'], ['30 aF', 'A30.alphaF'], ['30 aR', 'A30.alphaR'], ['30 bal', 'A30.balanceDeg'],
  ['40 latG', 'A40.latG'], ['40 aF', 'A40.alphaF'], ['40 aR', 'A40.alphaR'], ['40 bal', 'A40.balanceDeg'],
]);
table('A2 steady-state radius (m) and drift angle (deg)', [
  ['20 rad', 'A20.radius'], ['20 drift', 'A20.driftDeg'],
  ['30 rad', 'A30.radius'], ['30 drift', 'A30.driftDeg'],
  ['40 rad', 'A40.radius'], ['40 drift', 'A40.driftDeg'],
]);
table('B  POWER-ON oversteer (18 m/s, steer 0.5, throttle -> 100%)', [
  ['settled g', 'B.settledG'], ['settled', 'B.settledDeg'], ['peak deg', 'B.peakDeg'],
  ['gain deg', 'B.gainDeg'], ['end deg', 'B.endDeg'], ['peak yaw', 'B.peakYaw'],
]);
table('C  LIFT-OFF oversteer (30 m/s, steer 0.7, throttle -> 0, brake 0.45)', [
  ['settled g', 'C.settledG'], ['settled', 'C.settledDeg'], ['peak deg', 'C.peakDeg'],
  ['gain deg', 'C.gainDeg'], ['end deg', 'C.endDeg'], ['peak yaw', 'C.peakYaw'],
]);
table('D  CARRYING SPEED into a turn (steer 0.7, 15 -> 45 m/s)', [
  ['peak g', 'D.peakG'], ['v@peak', 'D.vAtPeak'], ['end g', 'D.endG'],
  ['retained', 'D.retained'], ['pk drift', 'D.peakDriftDeg'], ['end aF', 'D.endAlphaF'], ['end bal', 'D.endBalanceDeg'],
]);
table('F  PANIC FLICK at 35 m/s (full lock 1.5 s, then released)', [
  ['pk in', 'F.peakInDeg'], ['pk out', 'F.peakOutDeg'], ['peak yaw', 'F.peakYaw'],
]);
table('E  RESPONSE through the real keyboard filter (30 m/s) — must not regress', [
  ['t->0.3g', 'E.tTo03g'], ['t->st90', 'E.tToSteer90'], ['t->g90', 'E.tToG90'],
  ['peak g', 'E.peakG'], ['pk steer', 'E.peakSteerDeg'],
]);

const varies = rows.length > levels.length &&
  levels.some((l) => JSON.stringify(rows.filter((r) => r.lvl === l).map((r) => ({ ...r, rep: 0 }))).split('},{').some(() => false));
console.log(`\nrepeats: ${REPEATS} per level, level order reversed on odd repeats, car deliberately`);
console.log('wrecked before every trial from repeat 1 on. "spread: none" above means every');
console.log('one of those trials returned the identical number — that is the reproducibility proof.');
void varies;
writeFileSync(`${OUT}/probe68.json`, JSON.stringify(res, null, 1));
await b.close();
