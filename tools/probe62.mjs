#!/usr/bin/env node
/**
 * ⚠ DO NOT TRUST THE NUMBERS THIS PRINTS. Superseded by tools/probe68.mjs.
 *
 * This probe advances the simulation with requestAnimationFrame. Physics runs on
 * a fixed 120 Hz accumulator behind a wall-clock frame loop, so one rAF is 0, 1,
 * 2 or 3 physics steps depending on machine load — the car is fed a different
 * number of steps of the same input on every run, the trajectory diverges, and
 * the measurement is of the machine, not the car. Demonstrated: two consecutive
 * runs of this file, with no code change between them, reported sport's steer
 * rise time as 0.167 s and 0.233 s and its peak steer angle as 47.6 deg and
 * 23.8 deg. Casual has been seen to move from 0.217 s to 1.033 s the same way.
 *
 * probe68 pauses the game loop and calls physics.step() itself at a fixed dt on
 * a flat skidpad, and returns the identical number across separate browser
 * sessions. Use that. Kept only because the input scripts here are a useful
 * record of what was tried.
 */
/**
 * Does the Novice assist level actually answer the two complaints?
 *
 *   "understeers at high velocity"   -> STEADY-STATE CORNERING TEST
 *      From 40 m/s, hold full lock. Measure the steady lateral acceleration and
 *      the radius the car actually achieves. Higher lateral g / tighter radius =
 *      less understeer. This is the number the player feels as "it turns".
 *
 *   "oversteers when accelerating too fast" -> POWER-ON SLIDE TEST
 *      From 12 m/s in a steady turn, apply full throttle. Measure the PEAK slip
 *      angle and whether it diverges (spin) or settles. Lower peak = less power
 *      oversteer.
 *
 *   plus a KEEP-IT-ON-THE-ROAD test: the spline autopilot is deliberately
 *      detuned to drive badly (coarse, late, jerky — a stand-in for a beginner),
 *      and we count how far it gets before leaving the tarmac.
 *
 * Every level is run through the identical script, so the comparison is fair.
 *
 *   node tools/probe62.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const OUT = 'shots/assist'; mkdirSync(OUT, { recursive: true });
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const p = await b.newPage({ viewport: { width: 900, height: 520 } });
p.on('console', (m) => { if (m.type()==='error') console.log('  [page]', m.text()); });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });

const res = await p.evaluate(async () => {
  const ctx = window.__game, ph = ctx.physics, inp = ctx.input;
  const wf = (n) => new Promise((r) => { let i=0; const f=()=>(++i>=n?r():requestAnimationFrame(f)); requestAnimationFrame(f); });
  if (!ph.setAssistLevel) return { error: 'setAssistLevel missing' };

  const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); inp.state.steer = ov.steer; inp.state.throttle = ov.throttle;
                         inp.state.brake = ov.brake; inp.state.handbrake = ov.handbrake; };
  const v3 = () => ph.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  const reset = async (s) => {
    ctx.road.sampleAt(s, smp);
    ph.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    ov.steer = 0; ov.throttle = 0; ov.brake = 0; ov.handbrake = 0;
    await wf(60);
  };
  /** Drive to a target speed; returns false if the car never got there. */
  const spoolTo = async (target) => {
    ov.throttle = 1; ov.brake = 0;
    for (let i = 0; i < 3000; i++) {
      if (spd() >= target) return true;
      await wf(1);
    }
    return false;
  };
  const spd = () => ph.telemetry.speedAbs;

  // ---- A: steady-state cornering at speed (understeer) -------------------
  const corner = async () => {
    await reset(200);
    const okA = await spoolTo(40);
    // Full lock at 144 km/h on a public road, not a skidpad: hold it long and
    // the car simply leaves the tarmac and the measurement becomes a crash
    // (measured: speed collapsed to 11 km/h). So take the TURN-IN response —
    // peak lateral g in the first second — which is exactly what a player means
    // by "it does not turn at speed", and is over before the road runs out.
    ov.throttle = 0.32; ov.steer = 1;
    let peakG = 0, vAt = 0;
    for (let i = 0; i < 60; i++) {
      const t = ph.telemetry;
      const g = Math.abs(t.gLat);
      if (g > peakG) { peakG = g; vAt = t.speedAbs; }
      await wf(1);
    }
    const ay = peakG * 9.81;
    return { latG: +peakG.toFixed(3), radius: ay > 0.05 ? +((vAt * vAt) / ay).toFixed(1) : 9999,
             kmh: Math.round(vAt * 3.6), spooled: okA };
  };

  // ---- B: power-on slide (oversteer) -------------------------------------
  const powerOn = async () => {
    await reset(200);
    await spoolTo(12);
    ov.throttle = 0.25; ov.steer = 0.55;
    await wf(70);
    ov.throttle = 1;                                 // boot it mid-corner
    let peak = 0;
    for (let i = 0; i < 200; i++) {
      const t = ph.telemetry;
      const sa = Math.abs(t.driftAngle);
      if (sa > peak) peak = sa;
      await wf(1);
    }
    return { peakSlipDeg: +((peak * 180) / Math.PI).toFixed(1) };
  };

  // ---- C: clumsy-driver road holding ------------------------------------
  const clumsy = async () => {
    await reset(60);
    let off = 0, dist = 0, guard = 0, latSum = 0, latN = 0, latMax = 0;
    let steerHold = 0, holdFor = 0;
    const start = ctx.road.projectPoint(ph.position.x, ph.position.z).s;
    while (guard++ < 3000) {
      const pr = ctx.road.projectPoint(ph.position.x, ph.position.z);
      ctx.road.sampleAt(pr.s, smp);
      const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
      const rel = Math.abs(pr.lateral) / hw;
      latSum += rel; latN++; if (rel > latMax) latMax = rel;
      if (Math.abs(pr.lateral) > hw) { off++; if (off > 20) break; } else off = 0;
      dist = pr.s - start;
      // a beginner: coarse, late, held-too-long inputs refreshed only ~4x/s
      if (--holdFor <= 0) {
        ctx.road.sampleAt(pr.s + 26, smp);
        const fwd = v3().set(0,0,1).applyQuaternion(ph.quaternion);
        const dx = smp.position.x - ph.position.x, dz = smp.position.z - ph.position.z;
        const L = Math.hypot(dx, dz) || 1;
        const right = ((dx/L) * -fwd.z + (dz/L) * fwd.x);
        steerHold = right > 0.05 ? 1 : right < -0.05 ? -1 : 0;   // full lock or nothing
        holdFor = 30;
        ov.throttle = 1; ov.brake = 0;               // never lifts
      }
      ov.steer = steerHold;
      await wf(1);
    }
    return { metres: Math.round(Math.max(0, dist)),
             meanLat: +(latSum / Math.max(latN, 1)).toFixed(3),
             maxLat: +latMax.toFixed(2) };
  };

  const out = [];
  for (const lvl of ['novice', 'casual', 'sport']) {
    ph.setAssistLevel(lvl);
    await wf(10);
    const a = await corner();
    const c = await powerOn();
    const d = await clumsy();
    out.push({ lvl, ...a, ...c, ...d });
  }
  ph.setAssistLevel('novice');
  return { out };
});
if (res.error) { console.log('ERROR:', res.error); await b.close(); process.exit(1); }
console.log('  level       corner latG  radius(m)  kmh  ok    peakDrift(deg)   clumsy m   meanLat  maxLat');
for (const r of res.out) {
  console.log(`  ${r.lvl.padEnd(11)} ${String(r.latG).padStart(10)} ${String(r.radius).padStart(10)} ${String(r.kmh).padStart(5)}` +
              ` ${String(r.spooled).padStart(5)} ${String(r.peakSlipDeg).padStart(14)} ${String(r.metres).padStart(10)} ${String(r.meanLat).padStart(9)} ${String(r.maxLat).padStart(7)}`);
}
console.log('\nwant novice: HIGHER latG / SMALLER radius (turns better at speed),');
console.log('             LOWER peak slip (less power oversteer), MORE metres before going off.');
writeFileSync(`${OUT}/assist-levels.json`, JSON.stringify(res.out, null, 1));
await b.close();
