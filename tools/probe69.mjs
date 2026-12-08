#!/usr/bin/env node
/**
 * probe69 — the same discipline as probe68, but on the REAL CIRCUIT.
 *
 * probe68 measures the car on a flat skidpad with the road, terrain, props,
 * traffic and weather removed, which is what makes it a clean instrument and
 * also what makes it incomplete: it cannot see banking, crown, elevation, kerbs,
 * a wheel dropping onto grass, or a guardrail. This one keeps the reproducibility
 * machinery — game loop paused, `physics.step()` driven synchronously at a fixed
 * 120 Hz dt, full `reset()` between trials — and puts the car back on the track.
 *
 * The driver is a deliberately BAD one, because a good one never finds the
 * handling limit: it looks a fixed distance ahead, chooses full lock or nothing,
 * refreshes that choice only four times a second, and never lifts. That is a
 * fair caricature of a beginner on a keyboard, and it is identical on every
 * level, so the comparison is of the cars.
 *
 * Reported per level: metres of centreline covered before it left the road (or
 * the cap), mean and worst lateral offset in carriageway half-widths, time spent
 * with a wheel off the tarmac, and the worst slip angle it reached.
 *
 * The old road-holding harness reported mean offsets of 65-131 half-widths,
 * which is not a number a car on a road can produce. Two things caused it and
 * both are fixed here: the projection is REJECTED when it lands implausibly far
 * from the car (a self-crossing circuit lets `projectPoint` lock on to the wrong
 * branch), and the run STOPS the moment the car is properly off, instead of
 * averaging in thousands of samples taken while it was lost in a field.
 *
 *   node tools/probe69.mjs                       (dev server on :5199)
 *   node tools/probe69.mjs --levels=novice,casual --repeats=3 --start=60
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const a = process.argv.find((v) => v.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const LEVELS = arg('levels', 'novice,casual').split(',');
const REPEATS = Number(arg('repeats', '3'));
const START = Number(arg('start', '60'));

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
  async ({ LEVELS, REPEATS, START }) => {
    const ctx = window.__game;
    const ph = ctx.physics;
    const road = ctx.road;
    if (!ph.setAssistLevel || !road) return { error: 'physics or road missing' };

    const DT = 1 / 120;
    const wasPaused = ctx.paused;
    const realCtx = ph.ctx;
    const startLevel = ph.assistLevel;
    ctx.paused = true;
    // The REAL terrain, road and props — that is the whole point of this probe —
    // but physics gets a shallow clone with three subsystems removed:
    //
    //   race    while the loop is paused `race.update` never runs, so the phase
    //           stays 'countdown' and physics HOLDS THE CAR ON THE GRID. Full
    //           throttle for five seconds moved it exactly 0.00 m before this
    //           line existed, which is the guarantee working as designed.
    //   traffic rivals are frozen where they were parked, so they would be
    //           static obstacles on the racing line rather than traffic.
    //   env     `env.state.rain` is frozen at whatever it was at boot; nulling
    //           it pins rain at 0 so two sessions cannot disagree about it.
    const rig = Object.create(Object.getPrototypeOf(realCtx));
    Object.assign(rig, realCtx);
    rig.race = null;
    rig.traffic = null;
    rig.env = null;
    ph.ctx = rig;

    const IN = {
      steer: 0, throttle: 0, brake: 0, handbrake: 0,
      gearUp: false, gearDown: false, clutch: 0, resetCar: false,
      changeCamera: false, toggleUI: false, lookBack: false, horn: false,
      usingGamepad: false,
    };
    const smp = {
      position: ph.position.clone(), tangent: ph.position.clone(), right: ph.position.clone(),
      halfWidth: 6, banking: 0, curvature: 0, distance: 0,
    };
    const ahead = {
      position: ph.position.clone(), tangent: ph.position.clone(), right: ph.position.clone(),
      halfWidth: 6, banking: 0, curvature: 0, distance: 0,
    };
    const fwd = ph.position.clone();

    const lap = (s0) => {
      road.sampleAt(s0, smp);
      IN.steer = 0; IN.throttle = 0; IN.brake = 0; IN.handbrake = 0;
      ph.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
      for (let i = 0; i < 30; i++) ph.step(DT, IN);

      let latSum = 0, latN = 0, latMax = 0, offSteps = 0, worstSlip = 0;
      let hold = 0, steerHold = 0, offRun = 0, dist = 0;
      let sPrev = road.projectPoint(ph.position.x, ph.position.z).s;
      const sStart = sPrev;
      const MAX = Math.round(75 / DT);          // 75 s of simulated driving
      for (let i = 0; i < MAX; i++) {
        const pr = road.projectPoint(ph.position.x, ph.position.z);
        const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
        // Reject an implausible projection instead of averaging it in: on a
        // circuit that crosses itself, a planar search can lock on to the other
        // branch, and that is where "mean offset 131 half-widths" came from.
        const plausible = Math.abs(pr.lateral) < hw + 40;
        if (plausible) {
          const rel = Math.abs(pr.lateral) / hw;
          latSum += rel; latN++;
          if (rel > latMax) latMax = rel;
          if (rel > 1) { offSteps++; offRun++; } else offRun = 0;
          // Arc length is monotone forward; a step backwards means the
          // projection jumped branches, so it is not counted as progress.
          const ds = pr.s - sPrev;
          if (ds > 0 && ds < 5) dist += ds;
          sPrev = pr.s;
        } else {
          offRun += 1;
        }
        if (offRun > Math.round(1.5 / DT)) break;   // properly off. Stop.

        const sa = Math.abs(ph.telemetry.driftAngle);
        if (sa > worstSlip) worstSlip = sa;

        if (--hold <= 0) {
          road.sampleAt(pr.s, smp);
          road.sampleAt(pr.s + 26, ahead);
          fwd.set(0, 0, 1).applyQuaternion(ph.quaternion);
          const dx = ahead.position.x - ph.position.x;
          const dz = ahead.position.z - ph.position.z;
          const L = Math.hypot(dx, dz) || 1;
          // Component of the look-ahead toward cross(forward, up) = the driver's
          // right, which is the sign `InputState.steer` is in.
          const right = (dx / L) * -fwd.z + (dz / L) * fwd.x;
          steerHold = right > 0.05 ? 1 : right < -0.05 ? -1 : 0;
          hold = 30;                            // ~4 decisions a second
          IN.throttle = 1; IN.brake = 0;        // and never lifts
        }
        IN.steer = steerHold;
        ph.step(DT, IN);
      }
      IN.steer = 0; IN.throttle = 0;
      return {
        metres: Math.round(dist),
        finished: dist > 0 && sPrev - sStart !== 0,
        meanLat: +(latSum / Math.max(latN, 1)).toFixed(3),
        maxLat: +latMax.toFixed(2),
        offFrac: +(offSteps / Math.max(latN, 1)).toFixed(3),
        worstSlipDeg: +((worstSlip * 180) / Math.PI).toFixed(1),
        kmh: Math.round(ph.telemetry.speedAbs * 3.6),
      };
    };

    const rows = [];
    for (let rep = 0; rep < REPEATS; rep++) {
      const order = rep % 2 === 0 ? LEVELS : [...LEVELS].reverse();
      for (const lvl of order) {
        ph.setAssistLevel(lvl);
        rows.push({ rep, lvl, ...lap(START) });
      }
    }
    ph.ctx = realCtx;
    ph.setAssistLevel(startLevel);
    ctx.paused = wasPaused;
    return { rows };
  },
  { LEVELS, REPEATS, START },
);

if (res.error) { console.log('ERROR:', res.error); await b.close(); process.exit(1); }
const levels = [...new Set(res.rows.map((r) => r.lvl))];
console.log('\n  clumsy-driver road holding on the real circuit — 75 s, full throttle throughout');
console.log('  level        metres   meanLat   maxLat   off%   worst slip   end km/h   spread');
for (const lvl of levels) {
  const rs = res.rows.filter((r) => r.lvl === lvl);
  const col = (k) => {
    const v = rs.map((r) => r[k]);
    const uniq = [...new Set(v.map(String))];
    return uniq.length === 1 ? String(v[0]) : `${Math.min(...v)}~${Math.max(...v)}`;
  };
  const same = ['metres', 'meanLat', 'maxLat', 'offFrac', 'worstSlipDeg']
    .every((k) => new Set(rs.map((r) => String(r[k]))).size === 1);
  console.log(`  ${lvl.padEnd(10)} ${col('metres').padStart(8)} ${col('meanLat').padStart(9)}` +
              ` ${col('maxLat').padStart(8)} ${col('offFrac').padStart(6)} ${col('worstSlipDeg').padStart(12)}` +
              ` ${col('kmh').padStart(10)}   ${same ? 'none' : 'VARIES'}`);
}
console.log('\n  more metres and a smaller meanLat is better. mean/max lateral are in carriageway');
console.log('  half-widths, so 1.0 means the car is exactly on the painted edge.');
await b.close();
