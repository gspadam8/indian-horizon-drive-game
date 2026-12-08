#!/usr/bin/env node
/**
 * Camera-handedness test. If the chase camera sits in FRONT of the car looking
 * back, then steering that is correct in world space appears reversed on screen,
 * and every sign in the world reads mirrored. That is exactly what a player
 * reports as "left turns right".
 *
 * Test: project the car's world-space RIGHT vector into screen space. Its screen
 * x-component must be POSITIVE (car's right appears on the right of frame).
 */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

const rows = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const v3 = () => ctx.physics.position.clone();

  // Seat on a straight and roll forward so the chase rig settles properly.
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(1500, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));

  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };

  const out = [];
  for (const mode of [0, 1, 2, 3]) {
    ctx.cameraRig.mode = mode;
    for (let i = 0; i < 150; i++) await wait();      // let it settle & get speed

    const cam = ctx.camera;
    const p = ctx.physics.position;
    const q = ctx.physics.quaternion;

    // World-space basis of the car.
    const right = v3().set(1, 0, 0).applyQuaternion(q);
    const fwd = v3().set(0, 0, 1).applyQuaternion(q);

    // Project car origin and car-origin+right into NDC.
    const a = p.clone().project(cam);
    const b = p.clone().addScaledVector(right, 2).project(cam);
    const f = p.clone().addScaledVector(fwd, 2).project(cam);

    // Is the camera behind the car? (negative = behind, along car forward)
    const camRel = cam.position.clone().sub(p);
    const behind = camRel.dot(fwd);
    const camSide = camRel.dot(right);

    // Where is the camera actually LOOKING?
    const camFwd = v3().set(0, 0, -1).applyQuaternion(cam.quaternion);
    out.push({
      mode,
      ndc: [+a.x.toFixed(3), +a.y.toFixed(3), +a.z.toFixed(3)],
      carInFront: a.z > -1 && a.z < 1 && Math.abs(a.x) < 1.5,
      camFwdDotCarFwd: +camFwd.dot(fwd).toFixed(3),
      camFwdDotToCar: +camFwd.dot(p.clone().sub(cam.position).normalize()).toFixed(3),
      screenRightDx: +(b.x - a.x).toFixed(4),   // must be POSITIVE
      screenFwdDy: +(f.y - a.y).toFixed(4),
      camDotForward: +behind.toFixed(2),        // negative = camera behind car (correct for chase)
      camDotRight: +camSide.toFixed(2),
      camHeight: +(cam.position.y - p.y).toFixed(2),
      kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
      fov: +cam.fov.toFixed(1),
      upY: +cam.up.y.toFixed(2),
      scaleX: +cam.scale.x.toFixed(2),
      matDet: (() => {
        const e = cam.matrixWorld.elements;
        // 3x3 determinant of the rotation part; negative means a mirrored basis.
        const d =
          e[0] * (e[5] * e[10] - e[6] * e[9]) -
          e[4] * (e[1] * e[10] - e[2] * e[9]) +
          e[8] * (e[1] * e[6] - e[2] * e[5]);
        return +d.toFixed(3);
      })(),
    });
  }
  return out;
});

for (const r of rows) {
  console.log(`mode ${r.mode}: carNDC=[${r.ndc.join(', ')}] inFront=${r.carInFront}`);
  console.log(`         screenRightDx=${r.screenRightDx}  camFwd.carFwd=${r.camFwdDotCarFwd}  camFwd.toCar=${r.camFwdDotToCar}`);
  console.log(`         camBehindBy=${-r.camDotForward}m  camH=${r.camHeight}m  ${r.kmh}km/h  fov=${r.fov}  det=${r.matDet}`);
}
console.log('\n=== VERDICT ===');
for (const r of rows) {
  const problems = [];
  if (!r.carInFront) problems.push('car is NOT inside the frustum, so the projection test is meaningless here');
  else if (r.screenRightDx < 0) problems.push("car's RIGHT projects to the LEFT of frame (view is mirrored or reversed)");
  if (r.camFwdDotCarFwd < 0.3 && r.mode !== 4 && r.mode !== 5) problems.push(`camera is NOT looking along the car's forward axis (dot=${r.camFwdDotCarFwd})`);
  if (r.camFwdDotToCar < 0.5) problems.push(`camera is not pointing AT the car (dot=${r.camFwdDotToCar})`);
  if (r.mode === 0 && r.camDotForward > 0) problems.push('chase camera is IN FRONT of the car, not behind it');
  if (r.matDet < 0) problems.push('camera world matrix has a NEGATIVE determinant (mirrored basis)');
  if (r.scaleX < 0) problems.push('camera scale.x is negative (mirrored)');
  console.log(`  mode ${r.mode}: ${problems.length ? problems.join('; ') : 'orientation OK'}`);
}
await browser.close();
