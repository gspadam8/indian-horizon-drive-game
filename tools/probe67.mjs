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
/** Steering response: time from key-down to steer angle and to actual cornering. */
import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const p = await b.newPage({ viewport: { width: 900, height: 520 } });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
const res = await p.evaluate(async () => {
  const ctx = window.__game, ph = ctx.physics, inp = ctx.input;
  const wf = (n) => new Promise((r) => { let i=0; const f=()=>(++i>=n?r():requestAnimationFrame(f)); requestAnimationFrame(f); });
  const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); inp.state.steer = ov.steer; inp.state.throttle = ov.throttle;
                         inp.state.brake = ov.brake; inp.state.handbrake = ov.handbrake; };
  const v3 = () => ph.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  const run = async (lvl) => {
    ph.setAssistLevel(lvl);
    ctx.road.sampleAt(300, smp);
    ph.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    ov.steer = 0; ov.throttle = 1; ov.brake = 0;
    for (let i = 0; i < 2500 && ph.telemetry.speedAbs < 30; i++) await wf(1);
    ov.throttle = 0.35; await wf(30);
    // NOTE: raw input goes through Input's own filter, so drive the real key path
    ov.steer = 1;
    const t0 = ctx.time;
    let tSteer = -1, tG = -1, peak = 0;
    for (let i = 0; i < 240; i++) {
      const t = ph.telemetry;
      const a = Math.abs(t.steerAngle);
      if (a > peak) peak = a;
      const el = ctx.time - t0;
      if (tSteer < 0 && a > 0.9 * 0.30) tSteer = el;      // 90% of a typical high-speed lock
      if (tG < 0 && Math.abs(t.gLat) > 0.5) tG = el;
      await wf(1);
    }
    ov.steer = 0;
    return { lvl, tToSteer90: +(tSteer >= 0 ? tSteer : 99).toFixed(3),
             tToCorner: +(tG >= 0 ? tG : 99).toFixed(3), peakSteerDeg: +(peak * 57.3).toFixed(1) };
  };
  const out = [];
  for (const l of ['novice','casual','sport']) out.push(await run(l));
  ph.setAssistLevel('novice');
  return out;
});
console.log('  level      t->steer 90% (s)   t->0.5g cornering (s)   peak steer (deg)');
for (const r of res) console.log(`  ${r.lvl.padEnd(10)} ${String(r.tToSteer90).padStart(13)} ${String(r.tToCorner).padStart(22)} ${String(r.peakSteerDeg).padStart(17)}`);
await b.close();
