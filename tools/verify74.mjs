#!/usr/bin/env node
/**
 * verify74 — an INDEPENDENT check on the Novice commanded-yaw layer.
 *
 * This is deliberately not probe73 with different numbers. It shares the two
 * things that are not opinions (pause the loop, step at a fixed 1/120 s) and
 * disagrees with it everywhere else, so that agreement between the two means
 * something:
 *
 *   · a DIFFERENT DRIVER. probe73's aims a look-ahead vector and quantises its
 *     bearing. This one is a cross-track + heading-error PD law whose demand is
 *     delivered by PULSE WIDTH on binary keys — a tap for a nudge, a held key
 *     for a real correction. It is run over eight places on the circuit AND six
 *     driver qualities, because a single driver tuning that happens to favour
 *     one car is exactly how a drivability metric lies.
 *   · a PROJECTION-FREE off-road metric. "Any wheel not on tarmac or kerb" is
 *     read from the per-wheel surface the tyre model itself used, and summed
 *     over the car's OWN path length. No centreline, no arc-length tracker, so
 *     none of the failure modes of one.
 *   · a GEOMETRIC radius. probe73 derives radius from yaw rate and from lateral
 *     g. This one least-squares-fits a CIRCLE to the car's XZ trajectory. If a
 *     layer produced yaw that the path did not follow, the fit would disagree
 *     with both of the others.
 *   · an INERTNESS PROOF for the other three levels that does not trust the
 *     preset table: `applyArcadeYaw` is replaced with a no-op on the prototype
 *     and the full integrator fingerprint is compared. Novice must DIFFER (or
 *     the patch is not doing anything and the test is vacuous); casual, sport
 *     and simulation must be identical to the last bit.
 *
 * Reproducibility is proven, not asserted, and proven in the way that catches
 * the leak probe73 found the hard way: DET measures every condition twice from
 * TWO DIFFERENT track positions with the car deliberately wrecked in between,
 * so a leak across the reset shows up as a first-trial disagreement. Re-running
 * the whole file in a second process and diffing the output is the other half.
 *
 * The three conditions everywhere below are `novice`, `novice-off` (the same
 * level with only `arcadeYaw` zeroed, so the delta is the LAYER and nothing
 * else) and `casual`.
 *
 *   node tools/verify74.mjs --tests=DET       reproducibility
 *   node tools/verify74.mjs --tests=SWEEP     the lap metric, 8 places × 6 drivers
 *   node tools/verify74.mjs --tests=RADIUS    circle-fit radius, grass and rain
 *   node tools/verify74.mjs --tests=RAIL      is it still a car, and parking pace
 *   node tools/verify74.mjs --tests=ESC       does the layer fight the ESC
 *   node tools/verify74.mjs --tests=INERT     the other three levels, bit for bit
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const a = process.argv.find((v) => v.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const TESTS = arg('tests', 'DET,SWEEP,RADIUS,RAIL,INERT').split(',');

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
    p.on('pageerror', (e) => console.log('  [page] UNCAUGHT', e.message));
    await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded', timeout: 120000 });
    await p.waitForFunction('!!window.__game', null, { timeout: 300000, polling: 250 });
    await p.waitForFunction('window.__game.frame > 150', null, { timeout: 180000 });
    break;
  } catch (e) {
    console.log(`  [boot] attempt ${attempt}: ${String(e).split('\n')[0]}`);
    if (b) { try { await b.close(); } catch { /* gone */ } }
    b = null; p = null;
    if (attempt === 4) { console.log('ERROR: no boot'); process.exit(1); }
  }
}

const res = await p.evaluate(async ({ TESTS }) => {
  const ctx = window.__game;
  const ph = ctx.physics;
  const inp = ctx.input;
  const road = ctx.road;
  const proto = Object.getPrototypeOf(ph);
  const DT = 1 / 120;
  const wasPaused = ctx.paused;
  const realCtx = ph.ctx;
  const startLevel = ph.assistLevel;
  ctx.paused = true;

  // ── rigs ───────────────────────────────────────────────────────────────
  const circuitRig = Object.create(Object.getPrototypeOf(realCtx));
  Object.assign(circuitRig, realCtx);
  circuitRig.race = null; circuitRig.traffic = null; circuitRig.env = null;

  const mkPad = (grip, surface) => ({
    extent: 20000,
    sampleHeight: () => 0,
    sampleNormal: (x, z, out) => out.set(0, 1, 0),
    sampleSurface: (x, z, out) => {
      out.height = 0; out.normal.set(0, 1, 0);
      out.surface = surface; out.grip = grip; out.drag = 1;
      out.roughness = 0; out.wetness = 0;
      return out;
    },
  });
  const padRig = Object.create(Object.getPrototypeOf(realCtx));
  Object.assign(padRig, realCtx);
  padRig.terrain = mkPad(1, 0);
  padRig.road = null; padRig.props = null; padRig.traffic = null;
  padRig.env = null; padRig.race = null;
  // Same pad, low grip. The layer scales its authority by the RAW surface grip,
  // so this is where "does it still know it is on grass" is answerable.
  const grassRig = Object.create(Object.getPrototypeOf(realCtx));
  Object.assign(grassRig, padRig);
  grassRig.terrain = mkPad(0.45, 2);
  // Full rain on dry asphalt. `applyArcadeYaw` stands its authority down on the
  // raw SURFACE grip, and rain is not part of that number — it is applied later,
  // inside `applyTyreForces`. So this is the test of whether the layer knows it
  // is raining, and it is a test rather than a code-reading.
  const wetRig = Object.create(Object.getPrototypeOf(realCtx));
  Object.assign(wetRig, padRig);
  wetRig.env = { state: { rain: 1 } };

  // ── hands ──────────────────────────────────────────────────────────────
  const IN = {
    steer: 0, throttle: 0, brake: 0, handbrake: 0,
    gearUp: false, gearDown: false, clutch: 0, resetCar: false,
    changeCamera: false, toggleUI: false, lookBack: false, horn: false,
    usingGamepad: false,
  };
  const zeroIn = () => { IN.steer = 0; IN.throttle = 0; IN.brake = 0; IN.handbrake = 0; };
  const step = () => ph.step(DT, IN);
  const run = (s) => { const n = Math.round(s / DT); for (let i = 0; i < n; i++) step(); };
  const spd = () => ph.telemetry.speedAbs;
  const clearInput = () => {
    inp.keys.clear();
    inp.steerRamp = 0; inp.steerOut = 0;
    inp.throttleVal = 0; inp.brakeVal = 0; inp.handbrakeVal = 0;
    inp.now = 0;
    inp.padActive = false; inp.padIdle = 2.5;
    inp.padSteer = 0; inp.padThrottle = 0; inp.padBrake = 0; inp.padHandbrake = 0;
    inp.touchSteer = 0; inp.touchThrottle = false; inp.touchBrake = false; inp.touchHandbrake = false;
    inp.state.steer = 0; inp.state.throttle = 0; inp.state.brake = 0; inp.state.handbrake = 0;
  };
  const key = (c, d) => { if (d) inp.keys.add(c); else inp.keys.delete(c); };
  const pump = () => {
    inp.update(DT);
    IN.steer = inp.state.steer; IN.throttle = inp.state.throttle;
    IN.brake = inp.state.brake; IN.handbrake = inp.state.handbrake;
  };

  const _t = ph.position.clone();
  const _f = ph.position.clone();
  const _r = ph.position.clone();
  const mkS = () => ({
    position: ph.position.clone(), tangent: ph.position.clone(), right: ph.position.clone(),
    halfWidth: 6, banking: 0, curvature: 0, distance: 0,
  });
  const _smp = mkS(); const _aim = mkS(); const _scan = mkS();

  const LEN = road.length;
  const wrapS = (s) => ((s % LEN) + LEN) % LEN;

  const spawnPad = (rig) => {
    ph.ctx = rig || padRig;
    zeroIn(); clearInput();
    _t.set(0, 0, 0);
    ph.reset(_t, 0);
    run(0.25);
  };
  const spoolTo = (v) => {
    zeroIn(); IN.throttle = 1;
    for (let i = 0; i < 8000; i++) { if (spd() >= v) { IN.throttle = 0; return true; } step(); }
    IN.throttle = 0; return false;
  };
  const pinSpeed = (v) => {
    const s = Math.hypot(ph.velocity.x, ph.velocity.z);
    if (s > 0.05) { const k = v / s; ph.velocity.x *= k; ph.velocity.z *= k; }
  };
  const wreck = () => {
    ph.ctx = padRig;
    spawnPad(padRig);
    spoolTo(30);
    IN.steer = 1; IN.throttle = 1; IN.handbrake = 1;
    run(3);
    zeroIn(); run(1);
  };

  const fingerprint = () => {
    const f = [];
    const q = (v) => f.push(+Number(v).toFixed(6));
    q(ph.position.x); q(ph.position.y); q(ph.position.z);
    q(ph.quaternion.x); q(ph.quaternion.y); q(ph.quaternion.z); q(ph.quaternion.w);
    q(ph.velocity.x); q(ph.velocity.y); q(ph.velocity.z);
    q(ph.angularVelocity.x); q(ph.angularVelocity.y); q(ph.angularVelocity.z);
    const t = ph.telemetry;
    q(t.rpm); q(t.gear); q(t.speedAbs); q(t.steerAngle); q(t.driftAngle); q(t.gLat);
    for (let i = 0; i < 4; i++) {
      const w = t.wheels[i];
      q(w.compression); q(w.spin); q(w.load); q(w.slipAngle); q(w.slipRatio); q(w.surface);
    }
    return f.join(',');
  };

  // ── track follower (used ONLY to give the driver something to aim at and to
  //    report a centreline offset; the pass/fail metric below does not use it) ─
  let trackS = 0;
  const seed = (s) => { trackS = wrapS(s); road.sampleAt(trackS, _smp); };
  const advance = (px, pz) => {
    let best = trackS, bestD = Infinity;
    for (let o = -6; o <= 12; o += 1.5) {
      const s = wrapS(trackS + o);
      road.sampleAt(s, _scan);
      const d = (px - _scan.position.x) ** 2 + (pz - _scan.position.z) ** 2;
      if (d < bestD) { bestD = d; best = s; }
    }
    for (let o = -1.4; o <= 1.4; o += 0.2) {
      const s = wrapS(best + o);
      road.sampleAt(s, _scan);
      const d = (px - _scan.position.x) ** 2 + (pz - _scan.position.z) ** 2;
      if (d < bestD) { bestD = d; best = s; }
    }
    trackS = best;
    road.sampleAt(trackS, _smp);
    const dx = px - _smp.position.x, dz = pz - _smp.position.z;
    return dx * _smp.right.x + dz * _smp.right.z;
  };

  const onTarmac = () => {
    const w = ph.telemetry.wheels;
    for (let i = 0; i < 4; i++) if (w[i].surface !== 0 && w[i].surface !== 6) return false;
    return true;
  };

  // ═══════════════════════════════════════════════ the PD driver (mine)
  //
  // Cross-track error and heading error summed into one demand, decided at 4 Hz
  // and acted on LAG seconds later — a different control law from probe73's
  // look-ahead bearing quantiser, run against the same car.
  //
  // The keys are binary, as a keyboard's are, but the demand is delivered by
  // PULSE WIDTH: a small correction is a tap, a large one is a held key, and the
  // hold length inside each 0.25 s decision window is proportional to the
  // demand. That is both more like a real player than pure bang-bang and, more
  // importantly, STABLE: measured, a bang-bang version of this same law
  // limit-cycled itself off the road at 190 km/h on every level, which
  // saturates the metric and makes the cars indistinguishable. A driver has to
  // be able to complete a lap on a good car for "how much of the lap is clean"
  // to mean anything.
  const qS = new Int8Array(128), qP = new Int8Array(128);

  const drive = (cfg, startS, cap) => {
    ph.ctx = circuitRig;
    zeroIn(); clearInput();
    seed(startS);
    _t.copy(_smp.position);
    ph.reset(_t, Math.atan2(_smp.tangent.x, _smp.tangent.z));
    seed(startS);
    qS.fill(0); qP.fill(0);
    let qi = 0;
    run(0.3);
    const fp0 = fingerprint();

    const LATE = Math.round(cfg.lag / DT);
    const DEC = Math.round(0.25 / DT);
    const p0x = ph.position.x, p0z = ph.position.z;

    let pathM = 0, offM = 0;          // car's own path length, and how much of it off tarmac
    let sPrev = trackS, along = 0;    // centreline progress (cross-check only)
    let offRunS = 0, worstRunS = 0, offEvents = 0, offHold = 0, wasOff = false;
    let edgeMax = 0, edgeSum = 0, edgeN = 0, latMax = 0;
    let cornerM = 0, cornerOff = 0;
    let hold = 0, kS = 0, kP = 0, simT = 0, ended = 'cap';
    let holdSteps = 0, winPos = 0;
    let lastX = ph.position.x, lastZ = ph.position.z;
    let stallT = 0, stallD = 0;
    let closedLoop = false;
    const MAX = Math.round(cap / DT);

    for (let i = 0; i < MAX; i++) {
      const px = ph.position.x, pz = ph.position.z;
      const dPath = Math.hypot(px - lastX, pz - lastZ);
      lastX = px; lastZ = pz;
      const lat = advance(px, pz);
      let ds = trackS - sPrev;
      if (ds > LEN * 0.5) ds -= LEN; else if (ds < -LEN * 0.5) ds += LEN;
      sPrev = trackS;
      if (ds > 0 && ds < 3) along += ds;

      const clean = onTarmac();
      const inCorner = Math.abs(_smp.curvature) > 1 / 300;
      if (dPath < 1) {
        pathM += dPath;
        if (!clean) offM += dPath;
        if (inCorner) { cornerM += dPath; if (!clean) cornerOff += dPath; }
      }
      if (!clean) {
        offHold++; offRunS += DT;
        if (offHold > Math.round(0.15 / DT) && !wasOff) { offEvents++; wasOff = true; }
      } else {
        if (offRunS > worstRunS) worstRunS = offRunS;
        offRunS = 0; offHold = 0; wasOff = false;
      }
      const hw = _smp.halfWidth > 0.5 ? _smp.halfWidth : 4;
      const a = Math.abs(lat);
      if (a > latMax) latMax = a;
      const edge = Math.max(0, a - hw);       // how far PAST the tarmac edge
      edgeSum += edge; edgeN++;
      if (edge > edgeMax) edgeMax = edge;

      simT += DT; stallT += DT; stallD += dPath < 1 ? dPath : 0;
      if (stallT > 6) { if (stallD < 5) { ended = 'stalled'; break; } stallT = 0; stallD = 0; }
      // Two independent lap-close tests, and they are meant to agree: one is
      // geometric (enough of the car's OWN path covered and back within 40 m of
      // where it started), one is the arc-length tracker. `closeBy` records
      // which fired, so a disagreement is visible rather than silent.
      if (pathM > LEN * 0.85 && along > LEN * 0.85 && Math.hypot(px - p0x, pz - p0z) < 40) {
        closedLoop = true; ended = 'lap'; break;
      }
      if (along >= LEN) { ended = 'lap'; break; }

      if (--hold <= 0) {
        hold = DEC;
        const aimD = Math.max(15, spd() * cfg.ahead);
        road.sampleAt(wrapS(trackS + aimD), _aim);
        _f.set(0, 0, 1).applyQuaternion(ph.quaternion);
        // heading error: signed angle from car forward to the aim tangent,
        // expressed in the RIGHT-positive sense (cross(forward,up) = -X).
        const tx = _aim.tangent.x, tz = _aim.tangent.z;
        const psi = Math.atan2(tx * _f.z - tz * _f.x, tx * _f.x + tz * _f.z);
        // cross-track: the car's offset from the centreline, right-positive,
        // normalised by half-width. `lat` is already along road.right.
        const e = lat / (_smp.halfWidth > 0.5 ? _smp.halfWidth : 4);
        // Steering demand, RIGHT-positive: pull the car back toward the line
        // and align with the tangent. `psi` is +Y-ish, so it enters negated.
        const want = -cfg.kp * e - cfg.kd * psi;
        const mag = Math.abs(want);
        kS = mag <= cfg.hyst ? 0 : want > 0 ? 1 : -1;
        // Pulse width: a tap for a nudge, a held key for a real correction.
        holdSteps = kS === 0 ? 0 : Math.round(DEC * Math.min(1, mag / cfg.full));
        winPos = 0;
        let kMax = 1e-5;
        for (let o = 12; o <= cfg.scan; o += 14) {
          road.sampleAt(wrapS(trackS + o), _scan);
          const kk = Math.abs(_scan.curvature);
          if (kk > kMax) kMax = kk;
        }
        const vT = Math.max(13, Math.min(cfg.vcap, Math.sqrt((cfg.opt * 9.81) / kMax)));
        const v = spd();
        kP = v < vT - 2 ? 1 : v > vT + 2 ? -1 : 0;
      }
      qS[qi] = winPos < holdSteps ? kS : 0;
      qP[qi] = kP;
      winPos++;
      const rd = (qi - LATE + 128) % 128;
      const uS = qS[rd], uP = qP[rd];
      qi = (qi + 1) % 128;
      key('ArrowRight', uS > 0); key('ArrowLeft', uS < 0);
      key('ArrowUp', uP > 0); key('ArrowDown', uP < 0);
      pump();
      step();
    }
    key('ArrowRight', false); key('ArrowLeft', false);
    key('ArrowUp', false); key('ArrowDown', false);
    clearInput(); zeroIn();
    return {
      onRoadPct: +(100 * (1 - offM / Math.max(1, pathM))).toFixed(1),
      cornerOnRoadPct: +(100 * (1 - cornerOff / Math.max(1, cornerM))).toFixed(1),
      lapPct: +((100 * pathM) / LEN).toFixed(1),
      offEvents,
      worstOffS: +Math.max(worstRunS, offRunS).toFixed(2),
      edgeMaxM: +edgeMax.toFixed(2),
      edgeMeanM: +(edgeSum / Math.max(1, edgeN)).toFixed(3),
      latMaxM: +latMax.toFixed(1),
      simS: Math.round(simT),
      ended, closedLoop, fp0,
    };
  };

  // ═══════════════════════════════════════════════ geometric radius
  /**
   * Least-squares circle fit (Kåsa) on the XZ trajectory. Independent of yaw
   * rate, of gLat and of the telemetry entirely: if the car rotated without
   * going round, this radius would be the one that says so.
   */
  const XS = new Float64Array(4096), ZS = new Float64Array(4096);
  const fitCircle = (n) => {
    let sx = 0, sz = 0;
    for (let i = 0; i < n; i++) { sx += XS[i]; sz += ZS[i]; }
    sx /= n; sz /= n;
    let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
    for (let i = 0; i < n; i++) {
      const u = XS[i] - sx, v = ZS[i] - sz;
      suu += u * u; svv += v * v; suv += u * v;
      suuu += u * u * u; svvv += v * v * v;
      suvv += u * v * v; svuu += v * u * u;
    }
    const d = 2 * (suu * svv - suv * suv);
    if (Math.abs(d) < 1e-9) return 9999;
    const uc = (svv * (suuu + suvv) - suv * (svvv + svuu)) / d;
    const vc = (suu * (svvv + svuu) - suv * (suuu + suvv)) / d;
    const R = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
    return R;
  };

  const radiusAt = (v, rig, throttleHold) => {
    spawnPad(rig || padRig);
    const ok = spoolTo(v);
    clearInput();
    key('ArrowRight', true);
    const n = Math.round(8 / DT);
    const tail = Math.round(3 / DT);
    let g = 0, vv = 0, w = 0, dr = 0, m = 0, af = 0, ar = 0, dlt = 0, rl = 0, fit = 0;
    let headTurn = 0, courseTurn = 0, hPrev = 0, cPrev = 0, first = true;
    for (let i = 0; i < n; i++) {
      pump();
      if (throttleHold !== undefined) { IN.throttle = throttleHold; IN.brake = 0; }
      else { IN.throttle = 0; IN.brake = 0; }
      pinSpeed(v);
      step();
      if (i >= n - tail) {
        const t = ph.telemetry;
        g += Math.abs(t.gLat); vv += t.speedAbs; w += Math.abs(ph.angularVelocity.y);
        dr += Math.abs(t.driftAngle);
        af += (Math.abs(t.wheels[0].slipAngle) + Math.abs(t.wheels[1].slipAngle)) / 2;
        ar += (Math.abs(t.wheels[2].slipAngle) + Math.abs(t.wheels[3].slipAngle)) / 2;
        dlt += Math.abs(t.steerAngle);
        _f.set(1, 0, 0).applyQuaternion(ph.quaternion);
        rl += Math.abs(Math.asin(Math.max(-1, Math.min(1, _f.y))));
        if (fit < 4096) { XS[fit] = ph.position.x; ZS[fit] = ph.position.z; fit++; }
        // Heading (where the nose points) vs course (where it actually goes).
        _f.set(0, 0, 1).applyQuaternion(ph.quaternion);
        const h = Math.atan2(_f.x, _f.z);
        const c = Math.atan2(ph.velocity.x, ph.velocity.z);
        if (!first) {
          let dh = h - hPrev; if (dh > Math.PI) dh -= 2 * Math.PI; else if (dh < -Math.PI) dh += 2 * Math.PI;
          let dc = c - cPrev; if (dc > Math.PI) dc -= 2 * Math.PI; else if (dc < -Math.PI) dc += 2 * Math.PI;
          headTurn += dh; courseTurn += dc;
        }
        hPrev = h; cPrev = c; first = false;
        m++;
      }
    }
    key('ArrowRight', false); clearInput(); zeroIn();
    const gm = g / m, vm = vv / m, wm = w / m;
    return {
      kmh: Math.round(vm * 3.6),
      rFit: +fitCircle(fit).toFixed(1),
      rYaw: wm > 1e-3 ? +(vm / wm).toFixed(1) : 9999,
      rG: gm > 0.02 ? +((vm * vm) / (gm * 9.81)).toFixed(1) : 9999,
      latG: +gm.toFixed(3),
      /** Heading turned per unit of COURSE turned. 1.00 = the path follows the
       *  nose. Much greater than 1 would be a car spinning on the spot. */
      noseVsPath: Math.abs(courseTurn) > 1e-4 ? +(headTurn / courseTurn).toFixed(3) : 9999,
      slipDeg: +(((dr / m) * 180) / Math.PI).toFixed(2),
      alphaF: +(((af / m) * 180) / Math.PI).toFixed(2),
      alphaR: +(((ar / m) * 180) / Math.PI).toFixed(2),
      deltaDeg: +(((dlt / m) * 180) / Math.PI).toFixed(2),
      rollDeg: +(((rl / m) * 180) / Math.PI).toFixed(2),
      spooled: ok,
    };
  };

  // ═══════════════════════════════════════════════ "is it a car" battery
  const rollNow = () => {
    _f.set(1, 0, 0).applyQuaternion(ph.quaternion);
    return Math.abs(Math.asin(Math.max(-1, Math.min(1, _f.y))));
  };
  const pitchNow = () => {
    _f.set(0, 0, 1).applyQuaternion(ph.quaternion);
    return Math.asin(Math.max(-1, Math.min(1, _f.y)));
  };
  const deg = (r) => +((r * 180) / Math.PI).toFixed(2);

  const rail = () => {
    // (a) throttle sensitivity of the cornering line — a rail ignores the pedal
    const rLift = radiusAt(25, padRig, 0).rFit;
    const rPart = radiusAt(25, padRig, 0.45).rFit;
    const rPow = radiusAt(25, padRig, 1).rFit;

    // (b) pitch under braking, roll rate per g
    spawnPad(padRig); spoolTo(40); clearInput();
    const pitch0 = pitchNow();
    key('ArrowDown', true);
    let pitchMin = 0, brakeT = 0, bDist = 0;
    for (let i = 0; i < Math.round(9 / DT); i++) {
      pump(); step(); brakeT += DT; bDist += spd() * DT;
      const q = pitchNow() - pitch0;
      if (q < pitchMin) pitchMin = q;
      if (spd() < 5) break;
    }
    key('ArrowDown', false); clearInput(); zeroIn();

    // (c) a provoked slide, and how long it lasts — a car that snaps straight
    //     the instant the handbrake is released has no slide to speak of.
    spawnPad(padRig); spoolTo(28); clearInput();
    key('ArrowRight', true);
    for (let i = 0; i < Math.round(2 / DT); i++) { pump(); IN.throttle = 0.3; step(); }
    let peak = 0, heldS = 0;
    for (let i = 0; i < Math.round(1.4 / DT); i++) {
      pump(); IN.throttle = 0.9; IN.handbrake = 1; step();
      const a = Math.abs(ph.telemetry.driftAngle);
      if (a > peak) peak = a;
      if (a > 12 * Math.PI / 180) heldS += DT;
    }
    // release the handbrake, keep steering and throttle: a real car carries it
    for (let i = 0; i < Math.round(2.5 / DT); i++) {
      pump(); IN.throttle = 0.85; IN.handbrake = 0; step();
      const a = Math.abs(ph.telemetry.driftAngle);
      if (a > peak) peak = a;
      if (a > 12 * Math.PI / 180) heldS += DT;
    }
    key('ArrowRight', false); clearInput(); zeroIn();

    // (d) lateral disturbance rejection — inject 6 m/s of sideways velocity at
    //     30 m/s with NO input and watch how it decays. A rail kills it in one
    //     frame; a car takes a few tenths and overshoots a little.
    spawnPad(padRig); spoolTo(30); clearInput();
    _r.set(1, 0, 0).applyQuaternion(ph.quaternion);
    ph.velocity.addScaledVector(_r, 6);
    let decay = -1, peakYaw = 0;
    for (let i = 0; i < Math.round(3 / DT); i++) {
      pump(); IN.throttle = 0; step();
      _r.set(1, 0, 0).applyQuaternion(ph.quaternion);
      const vl = Math.abs(ph.velocity.dot(_r));
      const wy = Math.abs(ph.angularVelocity.y);
      if (wy > peakYaw) peakYaw = wy;
      if (decay < 0 && vl < 6 / Math.E) decay = i * DT;
    }
    clearInput(); zeroIn();

    // (e) straight-line stability: 25 s at 60 m/s with no steering input at all
    spawnPad(padRig); spoolTo(60); clearInput();
    const sx = ph.position.x, sz = ph.position.z;
    _f.set(0, 0, 1).applyQuaternion(ph.quaternion);
    const fx = _f.x, fz = _f.z;
    let drift = 0;
    for (let i = 0; i < Math.round(12 / DT); i++) {
      pump(); IN.throttle = 0.35; step();
      const dx = ph.position.x - sx, dz = ph.position.z - sz;
      const off = Math.abs(dx * -fz + dz * fx);
      if (off > drift) drift = off;
    }
    clearInput(); zeroIn();

    return {
      rLiftM: +rLift.toFixed(1), rPartM: +rPart.toFixed(1), rPowM: +rPow.toFixed(1),
      throttleSpreadPct: +(100 * (Math.max(rLift, rPart, rPow) - Math.min(rLift, rPart, rPow)) / rLift).toFixed(1),
      brakeDiveDeg: deg(pitchMin),
      brake40to5s: +brakeT.toFixed(3),
      brake40to5m: +bDist.toFixed(1),
      slidePeakDeg: deg(peak),
      slideHeldS: +heldS.toFixed(2),
      kickDecayS: +decay.toFixed(3),
      kickPeakYaw: +peakYaw.toFixed(3),
      straightDriftM: +drift.toFixed(2),
    };
  };

  // ═══════════════════════════════════════════════ ESC interaction
  /**
   * Does the layer end up FIGHTING the stability control?
   *
   * ESC's reference yaw is clamped by `gripCap = MU_Y·G·1.05 / v`. The whole
   * point of the commanded-yaw layer is to beat that cap — so in any corner
   * where it succeeds, ESC sees a car yawing faster than it believes possible,
   * takes the `oversteer` branch and BRAKES THE OUTER FRONT WHEEL. That is the
   * exact failure the ESC block's own comment warns about, arrived at from the
   * other side, and it would be invisible in every metric probe73 reports.
   *
   * Measured directly off `escYaw` and `brakeT`, which is what actually reaches
   * the wheels, at a pinned steady-state speed and full lock.
   */
  const escProbe = (v) => {
    spawnPad(padRig);
    spoolTo(v);
    clearInput();
    key('ArrowRight', true);
    const n = Math.round(7 / DT);
    const tail = Math.round(2.5 / DT);
    let m = 0, firing = 0, yawTq = 0, bMax = 0, bSum = 0, wIdx = -1, yaw = 0, cap = 0;
    for (let i = 0; i < n; i++) {
      pump();
      IN.throttle = 0; IN.brake = 0;
      pinSpeed(v);
      step();
      if (i >= n - tail) {
        const ey = Math.abs(ph.escYaw || 0);
        yawTq += ey;
        if (ey > 1) firing++;
        // The ESC brake torque is added on top of the pedal, and the pedal is
        // zero here, so anything non-zero in `brakeT` is stability control.
        let big = 0, bi = -1;
        for (let k = 0; k < 4; k++) {
          const t = ph.brakeT[k];
          if (t > big) { big = t; bi = k; }
        }
        bSum += big;
        if (big > bMax) { bMax = big; wIdx = bi; }
        yaw += Math.abs(ph.angularVelocity.y);
        m++;
      }
    }
    key('ArrowRight', false); clearInput(); zeroIn();
    cap = (1.33 * 9.81 * 1.05) / v;
    return {
      kmh: Math.round(v * 3.6),
      yawRate: +(yaw / m).toFixed(3),
      gripCap: +cap.toFixed(3),
      overCapPct: +((100 * (yaw / m - cap)) / cap).toFixed(0),
      escFiringPct: Math.round((100 * firing) / m),
      escYawNm: Math.round(yawTq / m),
      escBrakeNm: Math.round(bSum / m),
      escBrakePeakNm: Math.round(bMax),
      // 0 = front −X (the driver's right), 1 = front +X, 2/3 = rears.
      wheel: wIdx,
    };
  };

  /**
   * The number a player actually feels: with the throttle BURIED and full lock,
   * what speed does the car settle at, and what radius does it hold there? The
   * pinned skidpad above deliberately idealises this away — and in doing so it
   * hides every newton of drag the assists are spending, which is exactly where
   * an ESC that is braking the outer front wheel goes to hide.
   */
  const settle = () => {
    spawnPad(padRig);
    spoolTo(45);
    clearInput();
    key('ArrowRight', true); key('ArrowUp', true);
    const n = Math.round(14 / DT);
    const tail = Math.round(3 / DT);
    let v = 0, w = 0, m = 0, br = 0;
    for (let i = 0; i < n; i++) {
      pump(); step();
      if (i >= n - tail) {
        v += ph.telemetry.speedAbs;
        w += Math.abs(ph.angularVelocity.y);
        let big = 0;
        for (let k = 0; k < 4; k++) if (ph.brakeT[k] > big) big = ph.brakeT[k];
        br += big;
        m++;
      }
    }
    key('ArrowRight', false); key('ArrowUp', false);
    clearInput(); zeroIn();
    const vm = v / m, wm = w / m;
    return {
      settledKmh: +(vm * 3.6).toFixed(1),
      radiusM: wm > 1e-3 ? +(vm / wm).toFixed(1) : 9999,
      escBrakeNm: Math.round(br / m),
    };
  };

  /**
   * PARKING PACE. `applyArcadeYaw` fades out only the DAMPING half of its
   * moment below 14 m/s; a demand that REVERSES an existing rotation gets the
   * full gain at any speed above the 2 m/s gate. So the thing to look for is a
   * car that snaps round at walking pace — "turns unnaturally on the spot",
   * which is the feel-failure a commanded-yaw layer is most likely to produce.
   *
   * Full lock one way at ~3 m/s, then full lock the other way. Reported as peak
   * yaw ACCELERATION, because that is what a snap is.
   */
  const park = (v) => {
    spawnPad(padRig);
    spoolTo(v);
    clearInput();
    key('ArrowRight', true);
    let prev = 0, peakAcc = 0, peakYaw = 0, headTurn = 0, pathM = 0;
    let lx = ph.position.x, lz = ph.position.z;
    const tick = () => {
      const wy = ph.angularVelocity.y;
      const acc = Math.abs(wy - prev) / DT;
      if (acc > peakAcc) peakAcc = acc;
      if (Math.abs(wy) > peakYaw) peakYaw = Math.abs(wy);
      prev = wy;
      headTurn += Math.abs(wy) * DT;
      pathM += Math.hypot(ph.position.x - lx, ph.position.z - lz);
      lx = ph.position.x; lz = ph.position.z;
    };
    for (let i = 0; i < Math.round(2 / DT); i++) { pump(); pinSpeed(v); step(); }
    prev = ph.angularVelocity.y;
    // …now reverse the lock. This is the branch that is NOT faded at low speed.
    key('ArrowRight', false); key('ArrowLeft', true);
    for (let i = 0; i < Math.round(2 / DT); i++) { pump(); pinSpeed(v); step(); tick(); }
    key('ArrowLeft', false); clearInput(); zeroIn();
    return {
      ms: v,
      peakYawAcc: +peakAcc.toFixed(2),
      peakYaw: +peakYaw.toFixed(3),
      // How many degrees the nose swept per metre of ground covered. A car that
      // rotates without going anywhere shows up here and nowhere else.
      degPerM: +(((headTurn * 180) / Math.PI) / Math.max(0.01, pathM)).toFixed(2),
    };
  };

  // ═══════════════════════════════════════════════ inertness proof
  /**
   * Replace `applyArcadeYaw` with a no-op and re-run an identical, demanding
   * manoeuvre. Novice must move; the other three must not move a bit.
   */
  const inertTrial = () => {
    spawnPad(padRig);
    spoolTo(30);
    clearInput();
    key('ArrowRight', true); key('ArrowUp', true);
    for (let i = 0; i < Math.round(6 / DT); i++) { pump(); step(); }
    key('ArrowLeft', true); key('ArrowRight', false);
    for (let i = 0; i < Math.round(3 / DT); i++) { pump(); step(); }
    key('ArrowLeft', false); key('ArrowUp', false);
    clearInput(); zeroIn();
    return fingerprint();
  };
  const inert = () => {
    const rows = [];
    const orig = proto.applyArcadeYaw;
    for (const lvl of ['novice', 'casual', 'sport', 'simulation']) {
      ph.setAssistLevel(lvl);
      proto.applyArcadeYaw = orig;
      const on = inertTrial();
      wreck();
      proto.applyArcadeYaw = function () { /* no-op */ };
      const off = inertTrial();
      wreck();
      proto.applyArcadeYaw = orig;
      rows.push({ lvl, arcadeYaw: ph.A.arcadeYaw, identical: on === off, on: on.slice(0, 60) });
    }
    proto.applyArcadeYaw = orig;
    return rows;
  };

  // ═══════════════════════════════════════════════ run
  const out = { det: [], sweep: [], radius: [], rail: [], inert: [], grass: [], esc: [], settle: [], park: [] };
  const has = (n) => TESTS.includes(n);

  // warm-up, discarded
  ph.setAssistLevel('novice');
  ph.ctx = circuitRig;
  clearInput();
  seed(60);
  _t.copy(_smp.position);
  ph.reset(_t, Math.atan2(_smp.tangent.x, _smp.tangent.z));
  IN.throttle = 0.5; run(20); zeroIn();
  wreck();

  /**
   * The reference driver. Deliberately mediocre — three key states, four
   * decisions a second, every one of them 0.20 s late — but not so lazy that it
   * cannot finish a lap on ANY car, which would saturate the metric and make
   * every level look the same. `hyst` is the width of the do-nothing band on
   * the PD output; at 0.06 the driver reacts to about 2° of heading error,
   * which is roughly where probe73's bearing quantiser sits, reached by a
   * different route.
   */
  /**
   * `vcap` is the speed a first-time player actually holds, and it is 150 km/h
   * rather than the car's 300. That is not a kindness to the car — it is what
   * makes the test about the complaint. Measured: with the cap at 200 km/h this
   * driver arrives at the circuit's 263 m bend at 191 km/h, which needs 1.09 g
   * from a car that has 1.19 g on Casual, and EVERY level then leaves the road
   * at the same place and the metric saturates. The complaint is "at every turn
   * I am out of the road" at ordinary speeds, not "I cannot take a 263 m bend
   * flat out".
   */
  const D_BASE = {
    lag: 0.20, ahead: 1.0, opt: 1.20, vcap: 150 / 3.6,
    kp: 1.6, kd: 1.8, hyst: 0.06, full: 0.55, scan: 120,
  };

  if (has('DET')) {
    // Same condition, two start positions, twice each, wrecked between.
    for (const startS of [60, 6000]) {
      for (let rep = 0; rep < 2; rep++) {
        for (const lvl of ['novice', 'casual']) {
          ph.setAssistLevel(lvl);
          wreck();
          out.det.push({ lvl, startS, rep, ...drive(D_BASE, startS, 240) });
        }
      }
    }
  }

  /**
   * Conditions. `novice-off` is the SAME level with only `arcadeYaw` zeroed, so
   * the difference between it and `novice` is the layer and nothing else —
   * grip, the rear grip bias, TC and the faster rack are all still in it.
   * `casual` is the level the layer's author is claiming to beat.
   */
  const useCond = (cond, origY) => {
    if (cond === 'casual') { ph.setAssistLevel('casual'); return; }
    ph.setAssistLevel('novice');
    ph.A.arcadeYaw = cond === 'novice' ? origY : 0;
  };
  const CONDS = ['novice', 'novice-off', 'casual'];

  if (has('SWEEP')) {
    /**
     * EIGHT SEGMENTS AROUND THE WHOLE CIRCUIT rather than one lap.
     *
     * A single lap is dominated by whichever hazard stops the car first — and
     * measured, this circuit has one at about s = 2400 that a 0.20 s-late driver
     * hits on every level, after which the number is "how far did it get before
     * that" and nothing else. Eight 90-second segments spread evenly round the
     * lap sample every part of the road, and the SPREAD across them is reported,
     * so one bad place cannot masquerade as a property of the car.
     */
    const starts = [60, 1300, 2500, 3700, 5000, 6200, 7500, 8800];
    ph.setAssistLevel('novice');
    const origY = ph.A.arcadeYaw;
    for (const s0 of starts) {
      for (const cond of CONDS) {
        useCond(cond, origY);
        wreck();
        out.sweep.push({ cfg: `s${s0}`, cond, ...drive(D_BASE, s0, 90) });
      }
    }
    // …and a driver-quality sweep at one place, to show the ranking is not an
    // artefact of one set of driver gains.
    const cfgs = [
      { n: 'lag.10', ...D_BASE, lag: 0.10 },
      { n: 'lag.30', ...D_BASE, lag: 0.30 },
      { n: 'ahead.7', ...D_BASE, ahead: 0.7 },
      { n: 'opt1.5', ...D_BASE, opt: 1.5 },
      { n: 'lazy', ...D_BASE, lag: 0.28, hyst: 0.22, kp: 0.9, kd: 1.1, full: 0.8 },
      { n: 'fast', ...D_BASE, vcap: 200 / 3.6 },
    ];
    for (const c of cfgs) {
      for (const cond of CONDS) {
        useCond(cond, origY);
        wreck();
        out.sweep.push({ cfg: c.n, cond, ...drive(c, 1300, 90) });
      }
    }
    ph.setAssistLevel('novice'); ph.A.arcadeYaw = origY;
  }

  if (has('RADIUS')) {
    ph.setAssistLevel('novice');
    const origY = ph.A.arcadeYaw;
    for (const cond of ['novice', 'novice-off', 'casual']) {
      if (cond === 'casual') ph.setAssistLevel('casual');
      else { ph.setAssistLevel('novice'); ph.A.arcadeYaw = cond === 'novice' ? origY : 0; }
      for (const v of [30 / 3.6, 80 / 3.6, 140 / 3.6, 200 / 3.6]) {
        out.radius.push({ cond, want: Math.round(v * 3.6), ...radiusAt(v, padRig) });
      }
      // and the same on a low-grip pad: does the layer still know it is grass?
      out.grass.push({ cond, surf: 'grass 0.45', want: 80, ...radiusAt(80 / 3.6, grassRig) });
      out.grass.push({ cond, surf: 'asphalt, rain 1', want: 80, ...radiusAt(80 / 3.6, wetRig) });
      ph.setAssistLevel('novice'); ph.A.arcadeYaw = origY;
    }
    ph.setAssistLevel('novice'); ph.A.arcadeYaw = origY;
  }

  if (has('RAIL')) {
    ph.setAssistLevel('novice');
    const origY = ph.A.arcadeYaw;
    for (const cond of ['novice', 'novice-off', 'casual']) {
      if (cond === 'casual') ph.setAssistLevel('casual');
      else { ph.setAssistLevel('novice'); ph.A.arcadeYaw = cond === 'novice' ? origY : 0; }
      out.rail.push({ cond, ...rail() });
      for (const v of [3, 6, 12]) out.park.push({ cond, ...park(v) });
      ph.setAssistLevel('novice'); ph.A.arcadeYaw = origY;
    }
    ph.setAssistLevel('novice'); ph.A.arcadeYaw = origY;
  }

  if (has('ESC')) {
    ph.setAssistLevel('novice');
    const origY = ph.A.arcadeYaw;
    for (const cond of CONDS) {
      useCond(cond, origY);
      for (const v of [80 / 3.6, 140 / 3.6, 200 / 3.6]) out.esc.push({ cond, ...escProbe(v) });
      out.settle.push({ cond, ...settle() });
    }
    ph.setAssistLevel('novice'); ph.A.arcadeYaw = origY;
  }

  if (has('INERT')) out.inert = inert();

  ph.ctx = realCtx;
  ph.setAssistLevel(startLevel);
  clearInput();
  ctx.paused = wasPaused;
  return out;
}, { TESTS });

// ── report ────────────────────────────────────────────────────────────────
const pad = (v, n) => String(v).padStart(n);
const padr = (v, n) => String(v).padEnd(n);

if (res.det.length) {
  console.log('\n  DET  reproducibility — same condition, two start points, twice each, car wrecked between');
  console.log('       lvl      startS  rep   onRoad%  corner%  lap%  off  worstOffS  edgeMax  ended');
  for (const r of res.det) {
    console.log(`       ${padr(r.lvl, 8)} ${pad(r.startS, 6)} ${pad(r.rep, 4)}  ${pad(r.onRoadPct, 7)}  ${pad(r.cornerOnRoadPct, 7)} ${pad(r.lapPct, 5)} ${pad(r.offEvents, 4)}  ${pad(r.worstOffS, 9)}  ${pad(r.edgeMaxM, 7)}  ${r.ended}`);
  }
  const groups = {};
  for (const r of res.det) {
    const k = `${r.lvl}@${r.startS}`;
    (groups[k] ||= []).push([r.onRoadPct, r.cornerOnRoadPct, r.lapPct, r.offEvents, r.worstOffS, r.edgeMaxM, r.edgeMeanM, r.ended, r.fp0].join('|'));
  }
  let allSame = true;
  for (const [k, v] of Object.entries(groups)) {
    const same = new Set(v).size === 1;
    if (!same) allSame = false;
    console.log(`       ${padr(k, 18)} ${same ? 'IDENTICAL across repeats' : 'DIVERGED  ' + v.join('  ≠  ')}`);
  }
  console.log(`       => ${allSame ? 'the harness reproduces' : 'THE HARNESS DOES NOT REPRODUCE — nothing below is trustworthy'}`);
}

if (res.sweep.length) {
  const conds = [...new Set(res.sweep.map((r) => r.cond))];
  const cfgs = [...new Set(res.sweep.map((r) => r.cfg))];
  console.log('\n  SWEEP  PD cross-track driver (a different control law from probe73\'s), 90 s per trial.');
  console.log('         onRoad% = % of the car\'s OWN PATH with all four wheels on tarmac. No centreline is');
  console.log('         involved in it at all — it is read off the surface the tyre model itself used.');
  const w = 13;
  console.log(`         ${padr('trial', 9)}${conds.map((c) => padr(c + ' onRd/cnr', w)).join('')}`);
  for (const cfg of cfgs) {
    let line = `         ${padr(cfg, 9)}`;
    for (const c of conds) {
      const r = res.sweep.find((x) => x.cfg === cfg && x.cond === c);
      line += padr(r ? `${r.onRoadPct}/${r.cornerOnRoadPct}` : '-', w);
    }
    console.log(line);
  }
  const seg = res.sweep.filter((r) => r.cfg.startsWith('s'));
  const drv = res.sweep.filter((r) => !r.cfg.startsWith('s'));
  const stat = (rs, k) => {
    const v = rs.map((r) => r[k]).sort((a, b) => a - b);
    const mean = v.reduce((a, x) => a + x, 0) / v.length;
    return `${mean.toFixed(1)} [${v[0].toFixed(1)}…${v[v.length - 1].toFixed(1)}]`;
  };
  for (const [label, rows] of [['eight segments around the circuit', seg], ['six driver qualities at s=1300', drv]]) {
    if (!rows.length) continue;
    console.log(`\n         mean [min…max] over ${label}:`);
    for (const c of conds) {
      const rs = rows.filter((r) => r.cond === c);
      console.log(`         ${padr(c, 12)} onRoad ${padr(stat(rs, 'onRoadPct'), 22)} corner ${padr(stat(rs, 'cornerOnRoadPct'), 22)} off ${padr(stat(rs, 'offEvents'), 16)} edgeMax ${stat(rs, 'edgeMaxM')}`);
    }
    const wins = {};
    for (const c of conds) wins[c] = 0;
    for (const cfg of [...new Set(rows.map((r) => r.cfg))]) {
      const rs = rows.filter((r) => r.cfg === cfg);
      const best = rs.reduce((a, r) => (r.onRoadPct > a.onRoadPct ? r : a));
      wins[best.cond]++;
    }
    console.log(`         best onRoad% per trial: ${Object.entries(wins).map(([k, v]) => `${k} ${v}/${[...new Set(rows.map((r) => r.cfg))].length}`).join('   ')}`);
  }
}

if (res.radius.length) {
  console.log('\n  RADIUS  steady state, full lock, flat pad. rFit = LEAST-SQUARES CIRCLE ON THE ACTUAL PATH');
  console.log('          cond          km/h   rFit m   rYaw m   rG m   ref   latG   nose/path   slip°   aF°    aR°    δ°    roll°');
  for (const r of res.radius) {
    const ref = { 30: 8, 80: 21, 140: 47, 200: 85 }[r.want];
    console.log(`          ${padr(r.cond, 12)} ${pad(r.want, 5)}  ${pad(r.rFit, 7)}  ${pad(r.rYaw, 7)} ${pad(r.rG, 6)} ${pad(ref, 5)}  ${pad(r.latG, 5)}   ${pad(r.noseVsPath, 9)}  ${pad(r.slipDeg, 6)} ${pad(r.alphaF, 5)}  ${pad(r.alphaR, 5)} ${pad(r.deltaDeg, 5)} ${pad(r.rollDeg, 6)}`);
  }
}
if (res.grass.length) {
  console.log('\n  LOW GRIP  the same 80 km/h skidpad on grass, and in full rain — does the layer know?');
  console.log('          cond          surface           rFit m   rYaw m   latG   slip°');
  for (const r of res.grass) {
    console.log(`          ${padr(r.cond, 12)}  ${padr(r.surf, 16)} ${pad(r.rFit, 6)}  ${pad(r.rYaw, 7)} ${pad(r.latG, 5)}  ${pad(r.slipDeg, 6)}`);
  }
}

if (res.rail.length) {
  console.log('\n  RAIL   is it still a car? (a rail ignores the throttle, does not dive, cannot be slid, and kills a kick instantly)');
  console.log('         cond          R@lift  R@part  R@power  spread%  dive°  brake40→5  slide peak°  slide held s  kick τ s  straight drift m');
  for (const r of res.rail) {
    console.log(`         ${padr(r.cond, 12)} ${pad(r.rLiftM, 6)}  ${pad(r.rPartM, 6)}  ${pad(r.rPowM, 7)}  ${pad(r.throttleSpreadPct, 7)}  ${pad(r.brakeDiveDeg, 5)}  ${pad(r.brake40to5s + 's/' + r.brake40to5m + 'm', 12)}  ${pad(r.slidePeakDeg, 11)}  ${pad(r.slideHeldS, 12)}  ${pad(r.kickDecayS, 8)}  ${pad(r.straightDriftM, 6)}`);
  }
}

if (res.esc.length) {
  console.log('\n  ESC   does the layer end up FIGHTING the stability control? ESC\'s reference yaw is capped by grip,');
  console.log('        and beating that cap is the layer\'s whole purpose — so ESC sees a car it thinks is oversteering.');
  console.log('        cond          km/h   yaw r/s   gripCap   over cap   ESC firing   ESC yaw N·m   brake N·m (peak)   wheel');
  for (const r of res.esc) {
    console.log(`        ${padr(r.cond, 12)} ${pad(r.kmh, 5)}  ${pad(r.yawRate, 8)}  ${pad(r.gripCap, 8)}  ${pad(r.overCapPct + '%', 9)}  ${pad(r.escFiringPct + '%', 11)}  ${pad(r.escYawNm, 12)}  ${pad(r.escBrakeNm + ' (' + r.escBrakePeakNm + ')', 17)}  ${r.wheel < 0 ? '-' : r.wheel === 0 ? 'front R (outer)' : r.wheel === 1 ? 'front L' : r.wheel === 2 ? 'rear R' : 'rear L'}`);
  }
  console.log('        wheel index 0 is the front −X wheel, which is the DRIVER\'S RIGHT — the outside of a right-hand turn.');
}
if (res.settle.length) {
  console.log('\n  SETTLE  full lock and the throttle buried, NOT pinned — the speed and radius a player actually gets,');
  console.log('          and the ESC brake torque the pinned skidpad hides.');
  console.log('          cond          settled km/h   radius m   ESC brake N·m');
  for (const r of res.settle) {
    console.log(`          ${padr(r.cond, 12)} ${pad(r.settledKmh, 12)}   ${pad(r.radiusM, 8)}   ${pad(r.escBrakeNm, 13)}`);
  }
}

if (res.park.length) {
  console.log('\n  PARK   full lock, then full lock the OTHER way, at parking pace. The yaw moment\'s direction-reversal');
  console.log('         branch is not faded at low speed, so this is where "it turns on the spot" would show.');
  console.log('         cond          m/s   peak yaw acc rad/s²   peak yaw rad/s   deg of nose per metre travelled');
  for (const r of res.park) {
    console.log(`         ${padr(r.cond, 12)} ${pad(r.ms, 3)}   ${pad(r.peakYawAcc, 19)}   ${pad(r.peakYaw, 14)}   ${pad(r.degPerM, 20)}`);
  }
}

if (res.inert.length) {
  console.log('\n  INERT  `applyArcadeYaw` replaced with a no-op on the prototype, identical manoeuvre, full state compared');
  for (const r of res.inert) {
    const want = r.lvl === 'novice' ? false : true;
    const ok = r.identical === want;
    console.log(`         ${padr(r.lvl, 12)} arcadeYaw=${r.arcadeYaw}   with/without the layer: ${r.identical ? 'IDENTICAL' : 'DIFFERENT'}   ${ok ? 'as required' : '*** UNEXPECTED ***'}`);
  }
  console.log('         novice must DIFFER (else the patch is not doing anything and the other rows prove nothing).');
}

await b.close();
