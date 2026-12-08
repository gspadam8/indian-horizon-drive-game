#!/usr/bin/env node
/**
 * probe73 — DRIVEABILITY, measured the way the player complains about it.
 *
 * The complaint this exists to answer is: "at every turn I am out of the road."
 * Every metric in this repo that tried to answer it before failed the same way —
 * it did not repeat between runs, and three wrong conclusions were drawn from
 * that. So the reproducibility machinery comes first and the numbers second.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  WHY THIS REPRODUCES
 * ───────────────────────────────────────────────────────────────────────────
 *   1. The game loop is PAUSED and `physics.step(dt, in)` is called directly in
 *      a synchronous loop at a fixed 1/120 s. No wall clock reaches the sim, so
 *      a trial is a pure function of its inputs. (rAF-driven probes feed a
 *      different number of physics steps per frame depending on machine load;
 *      that alone made an unmodified level report 0.217 s and then 1.033 s.)
 *   2. FULL RESET between trials — `physics.reset()` plus Input's own filter
 *      accumulators, which the lap driver goes through and which would
 *      otherwise carry a wound-up rack across the boundary.
 *   3. `race`, `traffic` and `env` are detached from the physics ctx only:
 *      race would hold the car on the grid while the loop is paused, frozen
 *      rivals would be static obstacles parked on the racing line, and
 *      `env.state.rain` would differ between sessions. Terrain, road and props
 *      are the REAL ones — that is the whole point of the lap test.
 *   4. From repeat 1 on, the car is deliberately WRECKED (full lock, full
 *      throttle, handbrake until it is spinning) immediately before each trial,
 *      and the level order is REVERSED on odd repeats.
 *
 * And it PROVES it rather than asserting it: `casual` is measured twice, under
 * two labels, as two independent conditions. `casual` and `casual"` must come
 * out bit-identical. If the harness cannot reproduce an unmodified level it has
 * no business reporting a change to a modified one, and the summary says so.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  WHAT IT MEASURES
 * ───────────────────────────────────────────────────────────────────────────
 *   R  road survey — the circuit's own corner-radius distribution, printed
 *      once. This is the demand side: a handling target is meaningless until
 *      you know what the road actually asks for.
 *
 *   L  THE HEADLINE. A full lap of the real circuit with a deliberately
 *      MEDIOCRE driver, identical on every level, so the comparison is of the
 *      cars. The driver is coarse (binary keys, never a partial input), LATE
 *      (every decision is applied 0.20 s after it is made), refreshes its mind
 *      only four times a second, and aims at a fixed look-ahead with an
 *      optimistic idea of how fast it can take a corner. It drives through
 *      Input's REAL keyboard filter, so the rack ramp, the dead band, the
 *      speed-sensitive travel limit and the snap-back are all in the loop.
 *
 *        cleanPct   ← the player's complaint, in one number: the percentage of
 *                     the WHOLE circuit completed with all four wheels on
 *                     tarmac. Failing to finish and going off both cost it.
 *        offEvents  distinct departures — "at EVERY turn" made countable
 *        meanOff / maxOff   distance from the centreline, metres and half-widths
 *
 *   D  achieved turn RADIUS at 30 / 80 / 140 / 200 km/h, steady state, full
 *      lock, on a flat skidpad so nothing but the car is a variable, with the
 *      speed PINNED (see `pinSpeed` — a pedal-based hold does not actually hold
 *      it). Two radii are reported and the pair is the point:
 *
 *        R_yaw = v / yawRate      the radius the car's NOSE is describing
 *        R_g   = v² / (g·gLat)    the radius its PATH is describing
 *
 *      They agree on a car that is tracking its nose. R_yaw ≪ R_g means the car
 *      is rotating without going anywhere — pointing in, sliding wide — which
 *      is exactly the failure a commanded-yaw layer can hide behind if only one
 *      of the two is reported.
 *
 *   N  travel-normalisation check. The steering command physics receives has
 *      already been through Input's speed-sensitive travel limit, so "full
 *      lock" at 200 km/h is not 1.0. This prints what a held key actually
 *      delivers at each test speed. Any arcade authority curve that claims to
 *      be authored "at full lock" has to be read against this column.
 *
 *   P  is it still a CAR? Body roll while cornering, the slip a handbrake and a
 *      panic flick can provoke, and a braking distance. A layer that commands
 *      yaw and suppresses slide can very easily produce something that corners
 *      beautifully and feels like a rail, which is the opposite failure and
 *      just as bad — so it is measured too, not left to taste.
 *
 *   H  handedness. Positive steer must displace the car toward
 *      cross(forward, up). Measured, never re-derived: this file's subject has
 *      shipped two inverted-sign bugs and the player caught both. Driven
 *      through a real held key so any commanded-yaw layer is inside the test.
 *
 *   V  reversing with the wheels turned. Yaw rate flips SIGN with the direction
 *      of travel, so this is where a commanded-yaw layer silently steers the
 *      wrong way. Asserted as "identical with the layer on and off" rather than
 *      as a direction, because a direction written from memory is exactly how
 *      the two shipped sign bugs happened.
 *
 *   node tools/probe73.mjs                              (dev server on :5199)
 *   node tools/probe73.mjs --levels=novice,casual --repeats=3
 *   node tools/probe73.mjs --set=novice.arcadeYaw=0.8 --tests=D
 *   node tools/probe73.mjs --tests=L --repeats=2 --json=shots/drive/base.json
 *
 *   # A/B INSIDE ONE PROCESS — same page, same world, interleaved and
 *   # order-reversed. A duplicate label carries its own --set:
 *   node tools/probe73.mjs --levels=novice,novice\" --set=novice\".arcadeYaw=0
 *
 *   # …and the same thing WITHOUT --set is the reproducibility proof.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const arg = (k, d) => {
  const a = process.argv.find((v) => v.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const LEVELS = arg('levels', 'novice,casual').split(',');
const REPEATS = Number(arg('repeats', '3'));
const TESTS = arg('tests', 'RLDNH');
const SET = arg('set', '');
const START = Number(arg('start', '60'));
/** Simulated-seconds cap for one lap attempt. */
const LAPCAP = Number(arg('lapcap', '420'));
const JSON_OUT = arg('json', '');

// This box is shared with another workflow whose capture runs put the load
// average into the hundreds, and at that point Chromium's own LAUNCH times out
// before a single measurement is taken. None of that touches the numbers —
// every trial is fixed-step and synchronous, so contention costs wall clock and
// nothing else — but it does cost whole runs, so boot is retried rather than
// abandoned. Do NOT respond to a slow run by shortening the trials.
let b = null;
let p = null;
for (let attempt = 1; attempt <= 4; attempt++) {
  try {
    b = await chromium.launch({
      headless: true,
      timeout: 300000,
      args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
    });
    p = await b.newPage({ viewport: { width: 900, height: 520 } });
    p.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
    p.on('pageerror', (e) => console.log('  [page] UNCAUGHT', e.message));
    await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded', timeout: 120000 });
    await p.waitForFunction('!!window.__game', null, { timeout: 300000, polling: 250 });
    await p.waitForFunction('window.__game.frame > 150', null, { timeout: 180000 });
    break;
  } catch (e) {
    console.log(`  [boot] attempt ${attempt} failed: ${String(e).split('\n')[0]}`);
    if (b) { try { await b.close(); } catch { /* already gone */ } }
    b = null; p = null;
    if (attempt === 4) { console.log('ERROR: could not boot the page in 4 attempts'); process.exit(1); }
  }
}

const res = await p.evaluate(
  async ({ LEVELS, REPEATS, TESTS, SET, START, LAPCAP }) => {
    const ctx = window.__game;
    const ph = ctx.physics;
    const inp = ctx.input;
    const road = ctx.road;
    if (!ph.setAssistLevel) return { error: 'setAssistLevel missing' };
    if (!road) return { error: 'road missing' };

    const DT = 1 / 120;
    const wasPaused = ctx.paused;
    const realCtx = ph.ctx;
    const startLevel = ph.assistLevel;
    ctx.paused = true;

    // ── two rigs ─────────────────────────────────────────────────────────
    // circuitRig: the real world minus the three subsystems that would inject
    // state a paused loop cannot maintain (see the header).
    const circuitRig = Object.create(Object.getPrototypeOf(realCtx));
    Object.assign(circuitRig, realCtx);
    circuitRig.race = null;
    circuitRig.traffic = null;
    circuitRig.env = null;

    // padRig: a flat, level, unbounded asphalt plane. Curvature, banking,
    // crown, elevation, surface changes, rivals and barriers are then not
    // variables, which is what makes a radius number mean the car.
    const flatTerrain = {
      extent: 20000,
      sampleHeight: () => 0,
      sampleNormal: (x, z, out) => out.set(0, 1, 0),
      sampleSurface: (x, z, out) => {
        out.height = 0;
        out.normal.set(0, 1, 0);
        out.surface = 0; // Asphalt
        out.grip = 1;
        out.drag = 1;
        out.roughness = 0;
        out.wetness = 0;
        return out;
      },
    };
    const padRig = Object.create(Object.getPrototypeOf(realCtx));
    Object.assign(padRig, realCtx);
    padRig.terrain = flatTerrain;
    padRig.road = null;
    padRig.props = null;
    padRig.traffic = null;
    padRig.env = null;
    padRig.race = null;

    // ── live preset overrides, for tuning sweeps without an edit/reload ──
    const tweaks = [];
    if (SET) {
      for (const kv of SET.split(',')) {
        const [lhs, rhs] = kv.split('=');
        const [lvl, field] = lhs.split('.');
        tweaks.push({ lvl, field, value: Number(rhs) });
      }
    }
    /** `lvl` may carry a trailing `"` — the duplicate-condition marker. */
    const bare = (lvl) => lvl.replace(/"+$/, '');
    /**
     * Tweaks are matched against the RAW label, quotes and all, so
     * `--set=novice".arcadeYaw=0` modifies only the duplicate condition and
     * `novice` vs `novice"` becomes a true A/B INSIDE ONE PROCESS — same page,
     * same world, same warm-up, interleaved and order-reversed. Comparing two
     * separate `node` invocations instead would put the two halves of every
     * comparison on different boots, which is exactly the class of mistake this
     * harness exists to avoid.
     *
     * `ph.A` is the shared preset record, so a tweak is a permanent mutation.
     * The originals are snapshotted once and restored on every switch, or the
     * first `--set` would silently contaminate every later condition.
     */
    // Snapshot the shipped values ONCE, before anything can overwrite them.
    const originals = new Map();
    {
      const keep = ph.assistLevel;
      for (const t of tweaks) {
        const key = `${bare(t.lvl)}.${t.field}`;
        if (originals.has(key)) continue;
        ph.setAssistLevel(bare(t.lvl));
        originals.set(key, ph.A[t.field]);
      }
      ph.setAssistLevel(keep);
    }
    /**
     * Restore EVERY tweaked field first, then apply only the tweaks whose RAW
     * label is this condition. The two passes are not a style choice.
     *
     * This used to be a single pass that wrote either the value or the original
     * depending on whether the label matched, and it was silently wrong the
     * moment TWO conditions tweaked the SAME field — which is the normal shape
     * of a sweep (`--set=novice".x=0,novice"".x=0.5,novice""".x=1`). Every
     * tweak on that field wrote to `ph.A.x` in turn, so the LAST one in the
     * list decided the value for every condition, and a four-way sweep reported
     * four bit-identical rows. It looks exactly like "the parameter has no
     * effect", which is the most expensive wrong conclusion this harness can
     * hand you, and it cost two runs before the rows being identical for
     * conditions that should have differed by construction gave it away.
     */
    const useLevel = (lvl) => {
      ph.setAssistLevel(bare(lvl));
      let n = 0;
      for (const t of tweaks) {
        if (bare(t.lvl) !== bare(lvl)) continue;
        ph.A[t.field] = originals.get(`${bare(t.lvl)}.${t.field}`);
        n++;
      }
      for (const t of tweaks) {
        if (t.lvl !== lvl) continue;
        ph.A[t.field] = t.value;
      }
      if (n && ph.applyPresetTyres) ph.applyPresetTyres();
    };

    // ── the driver's hands ───────────────────────────────────────────────
    const IN = {
      steer: 0, throttle: 0, brake: 0, handbrake: 0,
      gearUp: false, gearDown: false, clutch: 0, resetCar: false,
      changeCamera: false, toggleUI: false, lookBack: false, horn: false,
      usingGamepad: false,
    };
    const zeroIn = () => { IN.steer = 0; IN.throttle = 0; IN.brake = 0; IN.handbrake = 0; };
    const step = () => ph.step(DT, IN);
    const run = (secs) => { const n = Math.round(secs / DT); for (let i = 0; i < n; i++) step(); };
    const spd = () => ph.telemetry.speedAbs;

    /**
     * Clear EVERY one of Input's filter accumulators — the lap driver goes
     * through them, so they are as much part of the trial's initial state as
     * the integrator is.
     *
     * This list was not complete the first time and it cost a full debugging
     * cycle. `steerRamp`/`steerOut` were cleared but `throttleVal`/`brakeVal`
     * were not, and a lap ends with the throttle key held: every trial after
     * the first therefore began with the pedal filter already saturated and
     * the car launched off the line, while the first began from zero. The
     * signature was unmistakable in hindsight — the FIRST trial of a process
     * disagreed and the other five were bit-identical to each other — and the
     * state fingerprint said "post-reset identical, +5 s DIVERGED", which is
     * what pointed outside `physics.reset()` in the first place.
     */
    const clearInput = () => {
      inp.keys.clear();
      inp.steerRamp = 0;
      inp.steerOut = 0;
      inp.throttleVal = 0;
      inp.brakeVal = 0;
      inp.handbrakeVal = 0;
      inp.now = 0;
      inp.padActive = false;
      inp.padIdle = 2.5;
      inp.padSteer = 0;
      inp.padThrottle = 0;
      inp.padBrake = 0;
      inp.padHandbrake = 0;
      inp.touchSteer = 0;
      inp.touchThrottle = false;
      inp.touchBrake = false;
      inp.touchHandbrake = false;
      inp.state.steer = 0;
      inp.state.throttle = 0;
      inp.state.brake = 0;
      inp.state.handbrake = 0;
    };
    /** Drive Input for one physics step with a given key set, return its state. */
    const key = (code, down) => { if (down) inp.keys.add(code); else inp.keys.delete(code); };
    const pumpInput = () => {
      inp.update(DT);
      IN.steer = inp.state.steer;
      IN.throttle = inp.state.throttle;
      IN.brake = inp.state.brake;
      IN.handbrake = inp.state.handbrake;
    };

    const spawnPad = () => {
      zeroIn();
      clearInput();
      _tmp.set(0, 0, 0);
      ph.reset(_tmp, 0);
      run(0.25);
    };
    const spoolTo = (v) => {
      zeroIn();
      IN.throttle = 1;
      for (let i = 0; i < 6000; i++) {
        if (spd() >= v) { IN.throttle = 0; return true; }
        step();
      }
      IN.throttle = 0;
      return false;
    };
    /** Wreck the car, to prove the reset is total rather than to assert it. */
    const wreck = () => {
      spoolTo(30);
      IN.steer = 1; IN.throttle = 1; IN.handbrake = 1;
      run(3);
      zeroIn();
      run(1);
    };
    const holdSpeed = (v) => {
      const e = v - spd();
      IN.throttle = Math.max(0, Math.min(1, e * 0.35));
      IN.brake = Math.max(0, Math.min(1, -e * 0.35));
    };
    /**
     * Pin the planar speed to `v` by rescaling the horizontal velocity, leaving
     * its direction and the vertical component alone.
     *
     * A "steady-state radius at 80 km/h" has to actually be at 80 km/h, and
     * with a pedal-based hold it is not: at the lateral g this level now
     * reaches, tyre scrub takes more power than 600 hp can replace, so the car
     * settled at 62 km/h and the number in the 80 km/h row was the radius at 62.
     * Every condition gets the same idealisation — it is the rig's definition of
     * a skidpad, not a change to the car — and pedals are left at zero so the
     * drivetrain is not fighting it.
     */
    const pinSpeed = (v) => {
      const s = Math.hypot(ph.velocity.x, ph.velocity.z);
      if (s > 0.05) {
        const k = v / s;
        ph.velocity.x *= k;
        ph.velocity.z *= k;
      }
    };

    // Scratch — the probe allocates nothing inside a trial either.
    const _tmp = ph.position.clone();
    const _fwd = ph.position.clone();
    const _smp = {
      position: ph.position.clone(), tangent: ph.position.clone(), right: ph.position.clone(),
      halfWidth: 6, banking: 0, curvature: 0, distance: 0,
    };
    const _aim = {
      position: ph.position.clone(), tangent: ph.position.clone(), right: ph.position.clone(),
      halfWidth: 6, banking: 0, curvature: 0, distance: 0,
    };
    const _scan = {
      position: ph.position.clone(), tangent: ph.position.clone(), right: ph.position.clone(),
      halfWidth: 6, banking: 0, curvature: 0, distance: 0,
    };

    const LEN = road.length;
    const wrapS = (s) => ((s % LEN) + LEN) % LEN;

    /**
     * A readable signature of the ENTIRE integrator state. When two trials of
     * the same level disagree, the divergence is either already present here
     * (state leaked across the reset) or it is not (the trial itself is not
     * deterministic) — and that single bit is the difference between hunting in
     * the right place and the wrong one.
     */
    const fingerprint = () => {
      const f = [];
      const q = (v) => f.push(+Number(v).toFixed(6));
      q(ph.position.x); q(ph.position.y); q(ph.position.z);
      q(ph.quaternion.x); q(ph.quaternion.y); q(ph.quaternion.z); q(ph.quaternion.w);
      q(ph.velocity.x); q(ph.velocity.y); q(ph.velocity.z);
      q(ph.angularVelocity.x); q(ph.angularVelocity.y); q(ph.angularVelocity.z);
      const t = ph.telemetry;
      q(t.rpm); q(t.gear); q(t.speedAbs); q(t.steerAngle); q(t.driftAngle);
      for (let i = 0; i < 4; i++) {
        const w = t.wheels[i];
        q(w.compression); q(w.spin); q(w.load); q(w.slipAngle); q(w.slipRatio); q(w.surface);
      }
      return f.join(',');
    };
    /**
     * The guardrail index, which is bound off a timer and is NOT integrator
     * state. It is reported separately rather than folded into the fingerprint
     * because it legitimately differs between an early and a late trial (the
     * skidpad rig has no props, so a wreck unbinds it) while — measured — the
     * lap metrics come out identical either way. Mixing it in made a clean run
     * look like a failing one.
     */
    const railState = () => `${ph.rails ? ph.rails.length : -1}/${ph.railItems ? ph.railItems.length : -1}`;

    /**
     * Arc-length tracker that cannot jump branches.
     *
     * `road.projectPoint` does a planar nearest-point search, and on a circuit
     * that crosses itself it will happily lock on to the other branch — which
     * is where an earlier harness's "mean lateral offset 131 half-widths" came
     * from. This never searches globally: it advances `s` by the car's own
     * motion along the local tangent and then refines inside a ±8 m window.
     */
    let trackS = 0;
    const seedTrack = (s) => { trackS = wrapS(s); road.sampleAt(trackS, _smp); };
    const advanceTrack = (px, pz) => {
      // Coarse then fine local minimisation of squared planar distance.
      let best = trackS;
      let bestD = Infinity;
      for (let o = -8; o <= 10; o += 1) {
        const s = wrapS(trackS + o);
        road.sampleAt(s, _scan);
        const dx = px - _scan.position.x;
        const dz = pz - _scan.position.z;
        const d = dx * dx + dz * dz;
        if (d < bestD) { bestD = d; best = s; }
      }
      for (let o = -0.9; o <= 0.9; o += 0.1) {
        const s = wrapS(best + o);
        road.sampleAt(s, _scan);
        const dx = px - _scan.position.x;
        const dz = pz - _scan.position.z;
        const d = dx * dx + dz * dz;
        if (d < bestD) { bestD = d; best = s; }
      }
      trackS = best;
      road.sampleAt(trackS, _smp);
      // Signed offset along the road's own right vector.
      const dx = px - _smp.position.x;
      const dz = pz - _smp.position.z;
      return dx * _smp.right.x + dz * _smp.right.z;
    };

    // ═══════════════════════════════════════════════════ R: road survey
    const survey = () => {
      const radii = [];
      for (let s = 0; s < LEN; s += 5) {
        road.sampleAt(s, _scan);
        const k = Math.abs(_scan.curvature);
        radii.push(k > 1e-5 ? 1 / k : 1e6);
      }
      radii.sort((a, b) => a - b);
      const q = (f) => Math.round(radii[Math.min(radii.length - 1, Math.floor(f * radii.length))]);
      // Corner census: contiguous runs tighter than 300 m, one entry each.
      const corners = [];
      let run0 = -1;
      let tightest = 1e9;
      for (let i = 0; i < Math.ceil(LEN / 5); i++) {
        road.sampleAt(i * 5, _scan);
        const k = Math.abs(_scan.curvature);
        const r = k > 1e-5 ? 1 / k : 1e6;
        if (r < 300) {
          if (run0 < 0) { run0 = i; tightest = r; }
          else if (r < tightest) tightest = r;
        } else if (run0 >= 0) {
          corners.push(Math.round(tightest));
          run0 = -1;
        }
      }
      if (run0 >= 0) corners.push(Math.round(tightest));
      corners.sort((a, b) => a - b);
      return {
        lengthM: Math.round(LEN),
        p05: q(0.05), p25: q(0.25), median: q(0.5), p75: q(0.75),
        cornerCount: corners.length,
        tightest: corners.slice(0, 8),
      };
    };

    // ═══════════════════════════════════════════════════ H: handedness
    // Driven through a REAL HELD KEY, not by writing `IN.steer`, so whatever
    // the steering command feeds — including any commanded-yaw layer, which
    // reads the same command — is inside the test rather than beside it.
    const handedness = () => {
      ph.ctx = padRig;
      spawnPad();
      spoolTo(15);
      const f = ph.position.clone().set(0, 0, 1);
      const u = ph.position.clone().set(0, 1, 0);
      const right = f.clone().cross(u).normalize();
      const p0 = ph.position.clone();
      clearInput();
      key('ArrowRight', true);
      const n = Math.round(1.5 / DT);
      let yaw = 0;
      for (let i = 0; i < n; i++) { pumpInput(); holdSpeed(15); step(); yaw = ph.angularVelocity.y; }
      const d = ph.position.clone().sub(p0);
      key('ArrowRight', false);
      clearInput();
      zeroIn();
      return {
        rightAxis: `${right.x.toFixed(0)},${right.y.toFixed(0)},${right.z.toFixed(0)}`,
        lateralM: +d.dot(right).toFixed(3),
        // Right-hand turn ⇒ NEGATIVE +Y yaw. See the handedness block in
        // VehiclePhysics.ts; a commanded-yaw layer that got this backwards
        // would show up here as a positive number.
        yawY: +yaw.toFixed(3),
      };
    };

    // ═══════════════════════════════════════════════════ V: reverse
    /**
     * Backing up with the wheels turned. Yaw rate is `v·tan(δ)/L`, so it flips
     * SIGN with the direction of travel — any layer that derives a commanded
     * yaw from the steering command alone is backwards in reverse.
     *
     * The assertion here is deliberately NOT "the car should go this way",
     * because that is a direction written from memory and this file's subject
     * has shipped two of those. It is "reverse must be UNCHANGED by the layer":
     * run the same manoeuvre with the layer on and off and the two must agree
     * exactly. That is checkable without knowing which way is right.
     */
    const reverseCheck = () => {
      ph.ctx = padRig;
      spawnPad();
      clearInput();
      const f = ph.position.clone().set(0, 0, 1);
      const u = ph.position.clone().set(0, 1, 0);
      const right = f.clone().cross(u).normalize();
      const p0 = ph.position.clone();
      // The brake pedal doubles as reverse throttle once reverse is selected,
      // so a held ArrowDown from rest backs the car up.
      key('ArrowDown', true);
      key('ArrowRight', true);
      for (let i = 0; i < Math.round(6 / DT); i++) { pumpInput(); step(); }
      _fwd.set(0, 0, 1).applyQuaternion(ph.quaternion);
      const vf = ph.velocity.dot(_fwd);
      const d = ph.position.clone().sub(p0);
      key('ArrowDown', false);
      key('ArrowRight', false);
      clearInput();
      zeroIn();
      return {
        vFwd: +vf.toFixed(3),
        lateralM: +d.dot(right).toFixed(3),
        yawY: +ph.angularVelocity.y.toFixed(4),
      };
    };

    // ═══════════════════════════════════════════════════ P: provocation
    /**
     * Is it still a CAR? Two ways a driver deliberately unsettles one, and the
     * body roll it carries while cornering. A layer that commands yaw and
     * suppresses slide can very easily produce a car that cannot be provoked at
     * all and does not lean — which is the opposite failure, and just as bad.
     */
    const provoke = () => {
      const rollNow = () => {
        _fwd.set(1, 0, 0).applyQuaternion(ph.quaternion);
        return Math.abs(Math.asin(Math.max(-1, Math.min(1, _fwd.y))));
      };
      // (a) settled corner, then the handbrake
      ph.ctx = padRig;
      spawnPad();
      spoolTo(25);
      clearInput();
      key('ArrowRight', true);
      let roll = 0;
      for (let i = 0; i < Math.round(2.5 / DT); i++) {
        pumpInput(); holdSpeed(25); step();
        const r = rollNow();
        if (r > roll) roll = r;
      }
      const settled = Math.abs(ph.telemetry.driftAngle);
      let hbPeak = 0;
      for (let i = 0; i < Math.round(2.6 / DT); i++) {
        pumpInput();
        IN.throttle = 0; IN.brake = 0; IN.handbrake = i < Math.round(1.2 / DT) ? 1 : 0;
        step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > hbPeak) hbPeak = a;
      }
      key('ArrowRight', false);
      clearInput();
      zeroIn();

      // (b) the panic flick — full lock at 35 m/s, then let go
      spawnPad();
      spoolTo(35);
      clearInput();
      key('ArrowRight', true);
      let flick = 0;
      for (let i = 0; i < Math.round(1.1 / DT); i++) {
        pumpInput(); holdSpeed(35); step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > flick) flick = a;
      }
      key('ArrowRight', false);
      for (let i = 0; i < Math.round(2 / DT); i++) {
        pumpInput(); holdSpeed(35); step();
        const a = Math.abs(ph.telemetry.driftAngle);
        if (a > flick) flick = a;
      }
      clearInput();
      zeroIn();

      // (c) braking from 40 m/s — the layer must not touch it
      spawnPad();
      spoolTo(40);
      clearInput();
      key('ArrowDown', true);
      let brakeT = 0;
      for (let i = 0; i < Math.round(8 / DT); i++) {
        pumpInput(); step(); brakeT += DT;
        if (spd() < 5) break;
      }
      key('ArrowDown', false);
      clearInput();
      zeroIn();

      const deg = (r) => +((r * 180) / Math.PI).toFixed(2);
      return {
        rollDeg: deg(roll),
        settledSlipDeg: deg(settled),
        handbrakeSlipDeg: deg(hbPeak),
        flickSlipDeg: deg(flick),
        brake40to5s: +brakeT.toFixed(3),
      };
    };

    // ═══════════════════════════════════════════════════ N: travel check
    /**
     * What a HELD KEY actually delivers to physics at each test speed. Input's
     * speed-sensitive travel limit means it is not 1.0, and any authority curve
     * authored "at full lock" is only honest when read against this.
     */
    const travelAt = (v) => {
      ph.ctx = padRig;
      spawnPad();
      spoolTo(v);
      clearInput();
      key('ArrowRight', true);
      let s = 0;
      const n = Math.round(2.5 / DT);
      for (let i = 0; i < n; i++) {
        pumpInput();
        IN.throttle = 0;
        IN.brake = 0;
        pinSpeed(v);           // the travel limit is a function of SPEED, so pin it
        step();
        s = inp.state.steer;
      }
      key('ArrowRight', false);
      clearInput();
      zeroIn();
      return +Math.abs(s).toFixed(3);
    };

    // ═══════════════════════════════════════════════════ D: turn radius
    /**
     * Steady state, full lock, flat skidpad. Both radii, because their
     * DISAGREEMENT is the interesting signal (see the header).
     */
    const radiusAt = (v, viaKeys) => {
      ph.ctx = padRig;
      spawnPad();
      const ok = spoolTo(v);
      clearInput();
      if (viaKeys) key('ArrowRight', true);
      const n = Math.round(7 / DT);
      const tail = Math.round(2.5 / DT);
      let g = 0, vv = 0, w = 0, dr = 0, sIn = 0, m = 0, af = 0, ar = 0, rl = 0, dlt = 0;
      for (let i = 0; i < n; i++) {
        if (viaKeys) pumpInput();
        else IN.steer = 1;
        IN.throttle = 0;
        IN.brake = 0;
        // Pinned BEFORE the step, so `telemetry.speedAbs` — which `step` writes
        // at its end — reports the speed the step was actually taken at.
        pinSpeed(v);
        step();
        if (i >= n - tail) {
          const t = ph.telemetry;
          g += Math.abs(t.gLat);
          vv += t.speedAbs;
          w += Math.abs(ph.angularVelocity.y);
          dr += Math.abs(t.driftAngle);
          sIn += Math.abs(IN.steer);
          af += (Math.abs(t.wheels[0].slipAngle) + Math.abs(t.wheels[1].slipAngle)) / 2;
          ar += (Math.abs(t.wheels[2].slipAngle) + Math.abs(t.wheels[3].slipAngle)) / 2;
          dlt += Math.abs(t.steerAngle);
          _fwd.set(1, 0, 0).applyQuaternion(ph.quaternion);
          rl += Math.abs(Math.asin(Math.max(-1, Math.min(1, _fwd.y))));
          m++;
        }
      }
      if (viaKeys) key('ArrowRight', false);
      clearInput();
      zeroIn();
      const gm = g / m, vm = vv / m, wm = w / m;
      return {
        kmh: Math.round(vm * 3.6),
        rYaw: wm > 1e-3 ? +(vm / wm).toFixed(1) : 9999,
        rG: gm > 0.02 ? +((vm * vm) / (gm * 9.81)).toFixed(1) : 9999,
        latG: +gm.toFixed(3),
        yawRate: +wm.toFixed(3),
        driftDeg: +(((dr / m) * 180) / Math.PI).toFixed(2),
        steerIn: +(sIn / m).toFixed(3),
        // The front axle's peak is ~10.7°. If `alphaF` is past that the level
        // is buying its radius with real understeer, not with authority.
        alphaF: +(((af / m) * 180) / Math.PI).toFixed(2),
        alphaR: +(((ar / m) * 180) / Math.PI).toFixed(2),
        roadWheelDeg: +(((dlt / m) * 180) / Math.PI).toFixed(2),
        rollDeg: +(((rl / m) * 180) / Math.PI).toFixed(2),
        spooled: ok,
      };
    };

    // ═══════════════════════════════════════════════════ L: the lap
    /**
     * The mediocre driver. Binary keys, four decisions a second, every one of
     * them applied 0.20 s LATE, aiming at a fixed look-ahead with an optimistic
     * corner-speed rule. Identical on every level — the comparison is of cars.
     */
    const DECIDE = Math.round(0.25 / DT);   // 4 decisions a second
    const LATE = Math.round(0.20 / DT);     // …acted on 0.20 s after making them
    const AIM_T = 1.05;                     // look-ahead, seconds of travel
    const AIM_MIN = 20;                     // …never closer than this, metres
    const A_OPT = 1.30 * 9.81;              // optimistic corner grip: arrives hot
    const V_CAP = 200 / 3.6;                // a beginner does not hold it to 300
    const V_MIN = 13;
    const qSteer = new Int8Array(64);
    const qPedal = new Int8Array(64);

    const lap = () => {
      ph.ctx = circuitRig;
      zeroIn();
      clearInput();
      seedTrack(START);
      _tmp.copy(_smp.position);
      ph.reset(_tmp, Math.atan2(_smp.tangent.x, _smp.tangent.z));
      seedTrack(START);
      qSteer.fill(0);
      qPedal.fill(0);
      let qi = 0;
      run(0.3);
      const fp0 = fingerprint();
      const rails0 = railState();

      let sPrev = trackS;
      let travelled = 0;         // centreline metres covered
      let clean = 0;             // …of which with all four wheels on tarmac
      let offSum = 0, offN = 0, offMax = 0, relSum = 0, relMax = 0;
      let offEvents = 0, wasOff = false, offHold = 0;
      // "At every TURN I am out of the road" is a claim about corners, and a
      // car with more authority can trade fewer corner departures for more
      // edge-clipping on the open stuff. Those are not the same complaint, so
      // they are not the same number. A "corner" is the circuit's own
      // definition: local radius under 300 m (5 of them, 65–270 m).
      let cornerM = 0, cornerClean = 0, offCorner = 0, offOpen = 0;
      let stallDist = 0, stallT = 0;
      let hold = 0, kSteer = 0, kPedal = 0;
      let simT = 0;
      let fp1 = '';
      let ended = 'lap';
      const MAX = Math.round(LAPCAP / DT);

      for (let i = 0; i < MAX; i++) {
        const lat = advanceTrack(ph.position.x, ph.position.z);
        let ds = trackS - sPrev;
        if (ds > LEN * 0.5) ds -= LEN;
        else if (ds < -LEN * 0.5) ds += LEN;
        sPrev = trackS;
        if (ds > 0 && ds < 3) { travelled += ds; stallDist += ds; }

        const w = ph.telemetry.wheels;
        // "On the road" as the PLAYER means it: every wheel on tarmac or kerb.
        const onTarmac =
          (w[0].surface === 0 || w[0].surface === 6) &&
          (w[1].surface === 0 || w[1].surface === 6) &&
          (w[2].surface === 0 || w[2].surface === 6) &&
          (w[3].surface === 0 || w[3].surface === 6);
        const inCorner = Math.abs(_smp.curvature) > 1 / 300;
        if (ds > 0 && ds < 3) {
          if (onTarmac) clean += ds;
          if (inCorner) {
            cornerM += ds;
            if (onTarmac) cornerClean += ds;
          }
        }
        // Departures, debounced so one wheel brushing a kerb is not an event.
        if (!onTarmac) offHold++; else offHold = 0;
        if (offHold > Math.round(0.15 / DT)) {
          if (!wasOff) {
            offEvents++;
            wasOff = true;
            if (inCorner) offCorner++; else offOpen++;
          }
        } else if (onTarmac) wasOff = false;

        const a = Math.abs(lat);
        const hw = _smp.halfWidth > 0.5 ? _smp.halfWidth : 4;
        offSum += a; offN++;
        if (a > offMax) offMax = a;
        const rel = a / hw;
        relSum += rel;
        if (rel > relMax) relMax = rel;

        if (i === 600) fp1 = fingerprint();
        simT += DT;
        stallT += DT;
        if (stallT > 6) {
          if (stallDist < 5) { ended = 'stalled'; break; }
          stallT = 0; stallDist = 0;
        }
        if (travelled >= LEN) { ended = 'lap'; break; }

        // ── decide (coarse, four times a second) ─────────────────────────
        if (--hold <= 0) {
          hold = DECIDE;
          const aimD = Math.max(AIM_MIN, spd() * AIM_T);
          road.sampleAt(wrapS(trackS + aimD), _aim);
          _fwd.set(0, 0, 1).applyQuaternion(ph.quaternion);
          const dx = _aim.position.x - ph.position.x;
          const dz = _aim.position.z - ph.position.z;
          const L = Math.hypot(dx, dz) || 1;
          // Component of the aim toward cross(forward, up) — the sign
          // `InputState.steer` is in. Never a bare +X: see the handedness note.
          const right = (dx / L) * -_fwd.z + (dz / L) * _fwd.x;
          kSteer = right > 0.06 ? 1 : right < -0.06 ? -1 : 0;
          // Optimistic corner speed from the worst curvature in the next 70 m.
          let kMax = 1e-5;
          for (let o = 10; o <= 70; o += 15) {
            road.sampleAt(wrapS(trackS + o), _scan);
            const kk = Math.abs(_scan.curvature);
            if (kk > kMax) kMax = kk;
          }
          const vT = Math.max(V_MIN, Math.min(V_CAP, Math.sqrt(A_OPT / kMax)));
          const v = spd();
          kPedal = v < vT - 2 ? 1 : v > vT + 2 ? -1 : 0;
        }
        // ── …and act on it 0.20 s later ──────────────────────────────────
        qSteer[qi] = kSteer;
        qPedal[qi] = kPedal;
        const rd = (qi - LATE + 64) % 64;
        const useS = qSteer[rd];
        const useP = qPedal[rd];
        qi = (qi + 1) % 64;

        key('ArrowRight', useS > 0);
        key('ArrowLeft', useS < 0);
        key('ArrowUp', useP > 0);
        key('ArrowDown', useP < 0);
        pumpInput();
        step();
      }
      key('ArrowRight', false); key('ArrowLeft', false);
      key('ArrowUp', false); key('ArrowDown', false);
      clearInput();
      zeroIn();
      return {
        cleanPct: +((100 * clean) / LEN).toFixed(1),
        lapPct: +((100 * travelled) / LEN).toFixed(1),
        onTarmacPct: +((100 * clean) / Math.max(1, travelled)).toFixed(1),
        offEvents,
        offCorner,
        offOpen,
        cornerCleanPct: +((100 * cornerClean) / Math.max(1, cornerM)).toFixed(1),
        meanOffM: +(offSum / Math.max(1, offN)).toFixed(2),
        maxOffM: +offMax.toFixed(1),
        meanOffHW: +(relSum / Math.max(1, offN)).toFixed(3),
        maxOffHW: +relMax.toFixed(2),
        simS: Math.round(simT),
        ended,
        fp0, fp1, rails0,
      };
    };

    // ═══════════════════════════════════════════════════ warm-up
    /**
     * One discarded trial, so the first MEASURED trial is not also the one that
     * builds every lazy cache in the build. `clearInput` is what actually fixed
     * the first-trial divergence (see its note); this is belt to that braces,
     * and it is cheap. Its own result is thrown away.
     */
    const warmup = () => {
      ph.ctx = circuitRig;
      zeroIn();
      clearInput();
      seedTrack(START);
      _tmp.copy(_smp.position);
      ph.reset(_tmp, Math.atan2(_smp.tangent.x, _smp.tangent.z));
      IN.throttle = 0.6;
      for (let i = 0; i < Math.round(30 / DT); i++) {
        if (i % 60 === 0) {
          advanceTrack(ph.position.x, ph.position.z);
          road.sampleAt(wrapS(trackS + 30), _aim);
          _fwd.set(0, 0, 1).applyQuaternion(ph.quaternion);
          const dx = _aim.position.x - ph.position.x;
          const dz = _aim.position.z - ph.position.z;
          const L = Math.hypot(dx, dz) || 1;
          const right = (dx / L) * -_fwd.z + (dz / L) * _fwd.x;
          IN.steer = Math.max(-1, Math.min(1, right * 4));
        }
        step();
      }
      zeroIn();
      ph.ctx = padRig;
      wreck();
    };

    // ═══════════════════════════════════════════════════ run the suite
    const out = {
      levels: LEVELS, repeats: REPEATS,
      lap: [], radius: [], travel: [], provoke: [], reverse: [], survey: null, hand: null,
    };
    useLevel(LEVELS[0]);
    warmup();
    if (TESTS.includes('R')) out.survey = survey();
    if (TESTS.includes('H')) out.hand = handedness();

    const SPEEDS = [30 / 3.6, 80 / 3.6, 140 / 3.6, 200 / 3.6];
    if (TESTS.includes('N')) {
      useLevel(LEVELS[0]);
      for (const v of SPEEDS) out.travel.push({ kmh: Math.round(v * 3.6), steer: travelAt(v) });
    }

    for (let rep = 0; rep < REPEATS; rep++) {
      const order = rep % 2 === 0 ? LEVELS : [...LEVELS].reverse();
      for (const lvl of order) {
        useLevel(lvl);
        if (rep > 0) { ph.ctx = padRig; wreck(); }
        if (TESTS.includes('D')) {
          // Keyed by the REQUESTED speed: at full lock the car scrubs, and at
          // 30 km/h it settles nearer 12, so matching rows on the achieved
          // speed silently dropped the whole low-speed row from the table.
          for (const v of SPEEDS) out.radius.push({ rep, lvl, want: Math.round(v * 3.6), ...radiusAt(v, true) });
        }
        if (TESTS.includes('P')) out.provoke.push({ rep, lvl, ...provoke() });
        if (TESTS.includes('V')) out.reverse.push({ rep, lvl, ...reverseCheck() });
        if (TESTS.includes('L')) {
          if (rep > 0) { ph.ctx = padRig; wreck(); }
          out.lap.push({ rep, lvl, ...lap() });
        }
      }
    }

    ph.ctx = realCtx;
    ph.setAssistLevel(startLevel);
    clearInput();
    ctx.paused = wasPaused;
    return out;
  },
  { LEVELS, REPEATS, TESTS, SET, START, LAPCAP },
);

if (res.error) { console.log('ERROR:', res.error); await b.close(); process.exit(1); }

// ── reporting ──────────────────────────────────────────────────────────────
const uniq = (vs) => [...new Set(vs.map((v) => String(v)))];
const col = (rows, k) => {
  const u = uniq(rows.map((r) => r[k]));
  if (u.length === 1) return u[0];
  const n = rows.map((r) => Number(r[k])).filter((v) => Number.isFinite(v));
  return n.length === rows.length ? `${Math.min(...n)}~${Math.max(...n)}` : u.join('/');
};
const stable = (rows, keys) => keys.every((k) => uniq(rows.map((r) => r[k])).length === 1);

if (res.survey) {
  const s = res.survey;
  console.log(`\n  R  circuit: ${s.lengthM} m, ${s.cornerCount} corners tighter than 300 m`);
  console.log(`     corner radius percentiles (m):  p05 ${s.p05}   p25 ${s.p25}   median ${s.median}   p75 ${s.p75}`);
  console.log(`     the eight tightest corners (m): ${s.tightest.join(', ')}`);
}
if (res.hand) {
  const h = res.hand;
  const ok = h.lateralM > 0 && h.yawY < 0;
  console.log(`\n  H  handedness: right = (${h.rightAxis}); a held RIGHT key displaced the car ${h.lateralM} m along it` +
              ` at ${h.yawY} rad/s of +Y yaw — ${ok ? 'CORRECT' : 'INVERTED'}`);
}
if (res.travel.length) {
  console.log('\n  N  steering a HELD KEY actually delivers to physics (Input travel limit):');
  console.log(`     ${res.travel.map((t) => `${t.kmh} km/h: ${t.steer.toFixed(2)}`).join('    ')}`);
}

const lapLevels = [...new Set(res.lap.map((r) => r.lvl))];
if (lapLevels.length) {
  console.log('\n  L  MEDIOCRE DRIVER, FULL LAP OF THE REAL CIRCUIT  (coarse binary keys, 4 decisions/s, each 0.20 s late)');
  console.log('     level        cleanPct   corners%   lapPct   off:corner   off:open   meanOff m   maxOff m   sim s   ended     spread');
  for (const lvl of lapLevels) {
    const rs = res.lap.filter((r) => r.lvl === lvl);
    const same = stable(rs, ['cleanPct', 'lapPct', 'offEvents', 'meanOffM', 'maxOffM', 'meanOffHW', 'cornerCleanPct']);
    console.log(
      `     ${lvl.padEnd(10)} ${col(rs, 'cleanPct').padStart(9)} ${col(rs, 'cornerCleanPct').padStart(10)}` +
      ` ${col(rs, 'lapPct').padStart(8)} ${col(rs, 'offCorner').padStart(12)} ${col(rs, 'offOpen').padStart(10)}` +
      ` ${col(rs, 'meanOffM').padStart(11)} ${col(rs, 'maxOffM').padStart(10)}` +
      ` ${col(rs, 'simS').padStart(7)}   ${col(rs, 'ended').padEnd(8)} ${same ? 'none' : 'VARIES'}`,
    );
  }
  console.log('     cleanPct = % of the WHOLE circuit completed with all four wheels on tarmac. Higher is better.');
  console.log('     corners% is the same thing restricted to the five bends tighter than 300 m — the part the');
  console.log('     complaint is actually about. off:corner / off:open split the departures the same way.');
  // Where a divergence was born: at the reset (state leaked) or after it.
  for (const lvl of lapLevels) {
    const rs = res.lap.filter((r) => r.lvl === lvl);
    const s0 = uniq(rs.map((r) => r.fp0)).length === 1;
    const s1 = uniq(rs.map((r) => r.fp1)).length === 1;
    const rl = uniq(rs.map((r) => r.rails0));
    if (!s0 || !s1) {
      console.log(`     [state] ${lvl}: post-reset ${s0 ? 'identical' : 'DIVERGED'}, +5 s ${s1 ? 'identical' : 'DIVERGED'}`);
      if (!s0) {
        const a = rs[0].fp0.split(','), bb = rs.find((r) => r.fp0 !== rs[0].fp0).fp0.split(',');
        const names = ['px','py','pz','qx','qy','qz','qw','vx','vy','vz','wx','wy','wz','rpm','gear','spd','steer','drift'];
        const diff = [];
        for (let i = 0; i < a.length; i++) if (a[i] !== bb[i]) diff.push(`${names[i] ?? 'wheel' + i}=${a[i]}|${bb[i]}`);
        console.log(`        first-diff fields: ${diff.slice(0, 10).join('  ')}`);
      }
    }
    if (rl.length > 1) {
      console.log(`     [note]  ${lvl}: guardrail index at the line differed (${rl.join(' vs ')}) — not integrator state,`);
      console.log('             and the metrics above are identical regardless, so it is reported not asserted.');
    }
  }
}

const radLevels = [...new Set(res.radius.map((r) => r.lvl))];
if (radLevels.length) {
  const TARGET = { 30: 8, 80: 21, 140: 47, 200: 85 };
  console.log('\n  D  STEADY-STATE TURN RADIUS, full lock through the real keyboard filter, flat skidpad');
  console.log('     level        km/h  held   R_yaw m   R_g m   ref tgt   lat g   yaw r/s   aF°    aR°   δ°    roll°   spread');
  for (const lvl of radLevels) {
    for (const kmh of [30, 80, 140, 200]) {
      const rs = res.radius.filter((r) => r.lvl === lvl && r.want === kmh);
      if (!rs.length) continue;
      const same = stable(rs, ['rYaw', 'rG', 'latG', 'yawRate']);
      console.log(
        `     ${lvl.padEnd(10)} ${String(kmh).padStart(5)} ${col(rs, 'kmh').padStart(5)} ${col(rs, 'rYaw').padStart(9)} ${col(rs, 'rG').padStart(7)}` +
        ` ${String(TARGET[kmh]).padStart(9)} ${col(rs, 'latG').padStart(7)} ${col(rs, 'yawRate').padStart(9)}` +
        ` ${col(rs, 'alphaF').padStart(6)} ${col(rs, 'alphaR').padStart(6)} ${col(rs, 'roadWheelDeg').padStart(5)}` +
        ` ${col(rs, 'rollDeg').padStart(7)}   ${same ? 'none' : 'VARIES'}`,
      );
    }
  }
  console.log('     R_yaw is what the NOSE describes, R_g what the PATH describes. They agree on a car that');
  console.log('     tracks its nose; R_yaw much smaller than R_g is a car pointing in and sliding wide.');
  console.log('     "held" is the speed actually held — at full lock the car scrubs, most of all at 30.');
  console.log('     aF is the front slip angle; the axle peaks near 10.7°, so past that the radius is');
  console.log('     being bought with real understeer rather than with authority.');
}

const provLevels = [...new Set(res.provoke.map((r) => r.lvl))];
if (provLevels.length) {
  console.log('\n  P  IS IT STILL A CAR?  body roll while cornering, and two ways a driver unsettles one');
  console.log('     level        roll°   settled slip°   handbrake slip°   panic-flick slip°   40→5 m/s s   spread');
  for (const lvl of provLevels) {
    const rs = res.provoke.filter((r) => r.lvl === lvl);
    const same = stable(rs, ['rollDeg', 'handbrakeSlipDeg', 'flickSlipDeg', 'brake40to5s']);
    console.log(
      `     ${lvl.padEnd(10)} ${col(rs, 'rollDeg').padStart(6)} ${col(rs, 'settledSlipDeg').padStart(15)}` +
      ` ${col(rs, 'handbrakeSlipDeg').padStart(17)} ${col(rs, 'flickSlipDeg').padStart(19)}` +
      ` ${col(rs, 'brake40to5s').padStart(12)}   ${same ? 'none' : 'VARIES'}`,
    );
  }
  console.log('     Roll near zero, or a handbrake that cannot break traction, means the car has become a rail.');
}

const revLevels = [...new Set(res.reverse.map((r) => r.lvl))];
if (revLevels.length) {
  console.log('\n  V  REVERSING with the wheels turned — must be IDENTICAL with the layer on and off');
  console.log('     level        vFwd m/s   lateral m   yaw rad/s   spread');
  for (const lvl of revLevels) {
    const rs = res.reverse.filter((r) => r.lvl === lvl);
    const same = stable(rs, ['vFwd', 'lateralM', 'yawY']);
    console.log(
      `     ${lvl.padEnd(10)} ${col(rs, 'vFwd').padStart(9)} ${col(rs, 'lateralM').padStart(11)}` +
      ` ${col(rs, 'yawY').padStart(11)}   ${same ? 'none' : 'VARIES'}`,
    );
  }
  console.log('     Yaw rate flips sign with direction of travel, so a commanded-yaw layer that is not');
  console.log('     gated on FORWARD speed steers the wrong way here. Two rows that agree prove the gate.');
}

// ── the reproducibility proof ──────────────────────────────────────────────
const dupPairs = [];
for (const lvl of LEVELS) {
  if (!lvl.endsWith('"')) continue;
  const base = lvl.replace(/"+$/, '');
  if (LEVELS.includes(base)) dupPairs.push([base, lvl]);
}
if (dupPairs.length) {
  for (const [a, bb] of dupPairs) {
    // A duplicate label carrying its own `--set` is an A/B, not a proof: the two
    // sides are deliberately different cars and must NOT be reported as though
    // agreement were expected.
    const modified = SET.split(',').some((kv) => kv.split('=')[0].split('.')[0] === bb);
    console.log(modified
      ? `\n  ⇄  A/B — ${a} against ${bb}, which carries --set=${SET}`
      : '\n  ✓  REPRODUCIBILITY PROOF — the same unmodified level measured as two independent conditions');
    const cmp = (rows, keys, label) => {
      const A = rows.filter((r) => r.lvl === a);
      const B = rows.filter((r) => r.lvl === bb);
      if (!A.length || !B.length) return;
      // Compare the ORDERED SEQUENCE of values, canonically ordered by the
      // row's own speed key and then repeat. Requiring a single distinct value
      // per condition was wrong for any multi-row test: the radius table has
      // four rows per repeat, legitimately different from each other, so a
      // perfectly reproducing pair was reported as "4 of 4 metrics DIFFER"
      // while printing two identical lists side by side.
      const seq = (rows2, k) => rows2
        .slice()
        .sort((x, y) => (x.want ?? 0) - (y.want ?? 0) || x.rep - y.rep)
        .map((r) => String(r[k]))
        .join('/');
      const bad = keys.filter((k) => seq(A, k) !== seq(B, k));
      console.log(`     ${label.padEnd(8)} ${a} vs ${bb}: ${bad.length === 0 ? 'IDENTICAL on all ' + keys.length + ' metrics' : bad.length + ' of ' + keys.length + ' metrics differ'}`);
      for (const k of bad) console.log(`        ${k}: ${seq(A, k)}   vs   ${seq(B, k)}`);
    };
    cmp(res.lap, ['cleanPct', 'cornerCleanPct', 'lapPct', 'offEvents', 'meanOffM', 'maxOffM', 'meanOffHW', 'simS'], 'lap');
    cmp(res.radius, ['rYaw', 'rG', 'latG', 'yawRate'], 'radius');
    cmp(res.reverse, ['vFwd', 'lateralM', 'yawY'], 'reverse');
  }
}

if (JSON_OUT) {
  mkdirSync(dirname(JSON_OUT), { recursive: true });
  writeFileSync(JSON_OUT, JSON.stringify(res, null, 2));
  console.log(`\n  wrote ${JSON_OUT}`);
}
console.log('');
await b.close();
