#!/usr/bin/env node
/** Trace the autopilot + per-subsystem frame cost. Answers "why is it slow and why does it leave the road". */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().slice(0, 300)); });
page.on('pageerror', (e) => errs.push(String(e.message).slice(0, 300)));

await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));

  // ── 1. Where does frame time go? Wrap each subsystem's update. ──────────
  const timings = {};
  const wrap = (obj, method, name) => {
    if (!obj || typeof obj[method] !== 'function') return;
    const orig = obj[method].bind(obj);
    timings[name] = 0;
    obj[method] = (...a) => { const t = performance.now(); const r = orig(...a); timings[name] += performance.now() - t; return r; };
  };
  wrap(ctx.env, 'update', 'env');
  wrap(ctx.terrain, 'update', 'terrain');
  wrap(ctx.road, 'update', 'road');
  wrap(ctx.vehicleModel, 'sync', 'vehicleModel');
  wrap(ctx.traffic, 'update', 'traffic');
  wrap(ctx.race, 'update', 'race');
  wrap(ctx.cameraRig, 'update', 'cameraRig');
  wrap(ctx.audio, 'update', 'audio');
  wrap(ctx.physics, 'step', 'physics(120Hz)');

  const f0 = ctx.frame, t0 = performance.now();
  for (let i = 0; i < 90; i++) await wait();
  const wall = performance.now() - t0;
  const frames = ctx.frame - f0;
  const perFrame = {};
  for (const k of Object.keys(timings)) perFrame[k] = +(timings[k] / frames).toFixed(2);
  const accounted = Object.values(perFrame).reduce((a, b) => a + b, 0);
  const profile = { fps: Math.round((frames / wall) * 1000), msPerFrame: +(wall / frames).toFixed(2), perFrame, accountedMs: +accounted.toFixed(2) };

  // ── 2. Autopilot trace ──────────────────────────────────────────────────
  const inp = ctx.input;
  const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };

  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(0, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await wait();

  const fwd = v3(), aim = v3();
  const trace = [];
  const tStart = ctx.time;
  let steerSmooth = 0, last = -1;
  const kmh = 210;

  while (ctx.time - tStart < 24) {
    const p = ctx.physics.position;
    const spd = ctx.physics.telemetry.speedAbs;
    const proj = ctx.road.projectPoint(p.x, p.z);
    ctx.road.sampleAt(proj.s, smp);
    const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
    const latN = Math.abs(proj.lateral) / hw;
    const offRoad = latN > 1;
    const off = Math.min(1, latN);
    const look = (7 + spd * 0.72) * (1 - off * 0.55);
    ctx.road.sampleAt(proj.s + look, smp);
    const offClamped = Math.max(-hw * 0.45, Math.min(hw * 0.45, -1.5));
    aim.copy(smp.position).addScaledVector(smp.right, offRoad ? 0 : offClamped);
    fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
    const dx = aim.x - p.x, dz = aim.z - p.z;
    const len = Math.hypot(dx, dz) || 1;
    const cross = fwd.x * (dz / len) - fwd.z * (dx / len);
    const dot = fwd.x * (dx / len) + fwd.z * (dz / len);
    const err = Math.atan2(cross, dot);
    const gain = 2.4 + Math.min(1.5, latN) * 2.4;
    const raw = Math.max(-1, Math.min(1, -err * gain));
    steerSmooth += (raw - steerSmooth) * 0.45;
    ctx.road.sampleAt(proj.s + look + 40, smp);
    let curveAhead = Math.atan2(smp.tangent.x, smp.tangent.z) - Math.atan2(fwd.x, fwd.z);
    while (curveAhead > Math.PI) curveAhead -= 2 * Math.PI;
    while (curveAhead < -Math.PI) curveAhead += 2 * Math.PI;
    let target = (kmh / 3.6) * (1 - Math.min(0.6, Math.abs(curveAhead) * 0.5));
    if (offRoad) target = Math.min(target, 18);
    ov.steer = steerSmooth;
    if (spd < target * 0.97) { ov.throttle = 1; ov.brake = 0; }
    else if (spd > target * 1.06) { ov.throttle = 0; ov.brake = 0.55; }
    else { ov.throttle = 0.35; ov.brake = 0; }

    const el = ctx.time - tStart;
    if (Math.floor(el / 2) > last) {
      last = Math.floor(el / 2);
      trace.push({
        t: +el.toFixed(1), kmh: Math.round(spd * 3.6),
        tgtKmh: Math.round(target * 3.6), thr: ov.throttle, brk: ov.brake,
        stateThr: +ctx.input.state.throttle.toFixed(2),
        hw: +hw.toFixed(2), lat: +proj.lateral.toFixed(1), latN: +latN.toFixed(2),
        curve: +curveAhead.toFixed(2), err: +err.toFixed(2), steer: +steerSmooth.toFixed(2),
        gear: ctx.physics.telemetry.gear,
        gnd: ctx.physics.telemetry.wheels.map((w) => (w.grounded ? 1 : 0)).join(''),
      });
    }
    await wait();
  }
  return { profile, trace, racePhase: ctx.race.state.phase };

});

console.log('=== FRAME PROFILE ===');
console.log(`fps ${out.profile.fps}  (${out.profile.msPerFrame} ms/frame, ${out.profile.accountedMs} ms accounted by update() calls)`);
for (const [k, v] of Object.entries(out.profile.perFrame).sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(16)} ${v} ms`);
console.log('\n=== AUTOPILOT TRACE (target 185 km/h) ===');
console.log('t\tkmh\ttgt\tthr\tstThr\thw\tlat\tlatN\tcurve\terr\tsteer\tgear\tgnd');
for (const r of out.trace) {
  console.log(`${r.t}\t${r.kmh}\t${r.tgtKmh}\t${r.thr}\t${r.stateThr}\t${r.hw}\t${r.lat}\t${r.latN}\t${r.curve}\t${r.err}\t${r.steer}\t${r.gear}\t${r.gnd}`);
}
if (errs.length) console.log('\nERRORS:\n' + errs.slice(0, 5).join('\n'));
await browser.close();
