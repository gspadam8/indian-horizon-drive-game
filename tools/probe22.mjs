#!/usr/bin/env node
/**
 * Is the boom LAGGING its own speed-derived target during acceleration?
 *
 * If the target boom length is a function of speed and a spring chases it, the
 * steady-state lag is proportional to dv/dt. Acceleration is NOT smooth: every
 * gear shift cuts torque for ~0.14 s, so the lag steps at every shift and the
 * car appears to surge away and come back. That is a yo-yo that only happens
 * while accelerating -- exactly what the user reports.
 *
 * Logs, every frame of a full-throttle run: speed, accel, gear, actual boom,
 * and the car's apparent on-screen height (the thing the user actually sees).
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const V = ctx.physics.position.constructor;
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  ctx.cameraRig.mode = 0;

  // Long straight so nothing but acceleration is in play.
  ctx.road.sampleAt(1500, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  for (let i = 0; i < 30; i++) await wait();

  const rows = [];
  let prevSpd = ctx.physics.telemetry.speedAbs, prevT = ctx.time, prevGear = ctx.physics.telemetry.gear;
  const t0 = ctx.time;
  while (ctx.time - t0 < 16) {
    const t = ctx.physics.telemetry;
    const p = ctx.physics.position;
    const cam = ctx.camera;
    const dt = Math.max(1e-4, ctx.time - prevT);
    const accel = (t.speedAbs - prevSpd) / dt;
    const boom = cam.position.distanceTo(p);
    const a = p.clone().project(cam);
    const b = p.clone().add(new V(0, 1.24, 0)).project(cam);
    rows.push({
      t: +(ctx.time - t0).toFixed(2),
      kmh: +(t.speedAbs * 3.6).toFixed(1),
      accel: +accel.toFixed(2),
      gear: t.gear,
      shift: t.gear !== prevGear ? 1 : 0,
      boom: +boom.toFixed(3),
      fov: +cam.fov.toFixed(2),
      screenH: +Math.abs(b.y - a.y).toFixed(4),
    });
    prevSpd = t.speedAbs; prevT = ctx.time; prevGear = t.gear;
    await wait();
  }
  return rows;
});

// Persist the raw per-frame trace so the camera owner can analyse the LIVE
// behaviour -- their offline harness does not reproduce it.


// Report the boom and screenH around each shift.
const shifts = out.map((r, i) => ({ ...r, i })).filter((r) => r.shift);
console.log('=== FULL-THROTTLE RUN, straight road ===');
console.log(`${out.length} frames, ${shifts.length} gear shifts\n`);
console.log('around each shift (t, gear, kmh, accel, boom, screenH):');
for (const s of shifts) {
  const win = out.slice(Math.max(0, s.i - 6), Math.min(out.length, s.i + 14));
  const booms = win.map((w) => w.boom), sh = win.map((w) => w.screenH);
  console.log(
    `  shift -> gear ${s.gear} at t=${s.t}s ${s.kmh} km/h: ` +
    `boom ${Math.min(...booms).toFixed(3)}..${Math.max(...booms).toFixed(3)} (swing ${(Math.max(...booms)-Math.min(...booms)).toFixed(3)} m)  ` +
    `screenH swing ${((Math.max(...sh)-Math.min(...sh))/ (sh.reduce((a,b)=>a+b,0)/sh.length) * 100).toFixed(1)}%`,
  );
}
// Correlate boom against accel across the whole run.
const n = out.length;
const mean = (k) => out.reduce((a, r) => a + r[k], 0) / n;
const ma = mean('accel'), mb = mean('boom');
let cov = 0, va = 0, vb = 0;
for (const r of out) { cov += (r.accel - ma) * (r.boom - mb); va += (r.accel - ma) ** 2; vb += (r.boom - mb) ** 2; }
console.log(`\nboom vs accel correlation: ${(cov / Math.sqrt(va * vb)).toFixed(3)}`);
console.log(`boom over whole run: ${Math.min(...out.map(r=>r.boom)).toFixed(3)} .. ${Math.max(...out.map(r=>r.boom)).toFixed(3)} m`);
const shv = out.map(r=>r.screenH);
console.log(`screenH over whole run: ${Math.min(...shv).toFixed(4)} .. ${Math.max(...shv).toFixed(4)} (${((Math.max(...shv)-Math.min(...shv))/(shv.reduce((a,b)=>a+b,0)/shv.length)*100).toFixed(1)}% of mean)`);
// How many frames did the car GROW while accelerating?
let grew = 0, acc = 0;
for (let i = 1; i < n; i++) { if (out[i].accel > 0.5) { acc++; if (out[i].screenH > out[i-1].screenH * 1.0005) grew++; } }
console.log(`frames where the car GREW while accelerating: ${grew}/${acc} (${(grew/Math.max(1,acc)*100).toFixed(1)}%)`);

import('node:fs').then((fs) => {
  fs.writeFileSync('shots/camera-trace.json', JSON.stringify(out, null, 1));
  console.log('\nwrote shots/camera-trace.json (' + out.length + ' frames, per-frame boom/fov/screenH/accel/gear)');
});
await browser.close();
