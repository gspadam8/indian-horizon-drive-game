#!/usr/bin/env node
/**
 * Does the chase camera cross IN FRONT of the car at high speed?
 *
 * The rig leads the car's velocity direction by a time constant, and closes the
 * boom as speed rises. If lead*speed ever exceeds the boom length, the camera
 * ends up ahead of the car looking back down at it — which is what the user
 * photographed at 204 km/h.
 *
 * behind > 0 means the camera is BEHIND the car (correct).
 * behind < 0 means it has crossed in FRONT of the car (the bug).
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1100, height: 520 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const rows = await page.evaluate(async () => {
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

  // Long straight-line acceleration run; sample continuously as speed climbs.
  ctx.road.sampleAt(1500, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  const out = [];
  let lastBucket = -1;
  for (let i = 0; i < 2600; i++) {
    await wait();
    const t = ctx.physics.telemetry;
    const kmh = t.speedAbs * 3.6;
    const bucket = Math.floor(kmh / 20);
    if (bucket === lastBucket || kmh < 5) continue;
    lastBucket = bucket;
    const p = ctx.physics.position;
    const cam = ctx.camera;
    const fwd = new V(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
    const rel = cam.position.clone().sub(p);
    const camFwd = new V(0, 0, -1).applyQuaternion(cam.quaternion);
    const ndc = p.clone().project(cam);
    out.push({
      kmh: Math.round(kmh),
      behind: +(-rel.dot(fwd)).toFixed(2),
      above: +(cam.position.y - p.y).toFixed(2),
      pitchDeg: +(Math.asin(Math.max(-1, Math.min(1, -camFwd.y))) * 180 / Math.PI).toFixed(1),
      carNdcY: +ndc.y.toFixed(2),
      fov: +cam.fov.toFixed(1),
    });
    if (out.length > 16) break;
  }
  return out;
});

console.log('kmh    behind(m)  above(m)  camPitchDown(deg)  carNdcY   fov');
console.log('(behind < 0 = camera is IN FRONT of the car; carNdcY > 0 = car is ABOVE frame centre)\n');
for (const r of rows) {
  const flag = r.behind < 0 ? '   <-- CAMERA IS IN FRONT OF THE CAR' : '';
  console.log(
    `${String(r.kmh).padEnd(6)} ${String(r.behind).padStart(9)} ${String(r.above).padStart(9)} ` +
    `${String(r.pitchDeg).padStart(17)} ${String(r.carNdcY).padStart(8)} ${String(r.fov).padStart(5)}${flag}`,
  );
}
const bad = rows.filter((r) => r.behind < 0);
console.log(`\nspeeds where the camera crossed in front: ${bad.length ? bad.map((r) => r.kmh + ' km/h').join(', ') : 'none'}`);
await browser.close();
