#!/usr/bin/env node
/**
 * Visual confirmation of the steering direction, using real key events and real
 * screenshots. Algebra about handedness is easy to get wrong twice; a picture of
 * the car leaning into a turn is not.
 *
 * Writes shots/steer/{straight,left,right}.png plus a measured on-screen
 * displacement of the car between the two turns.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = 'shots/steer';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

// Hide the HUD so nothing occludes the car.
await page.evaluate('document.getElementById("ui").style.display = "none"');

async function run(key, label) {
  await page.evaluate(async () => {
    const ctx = window.__game;
    const v3 = () => ctx.physics.position.clone();
    const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
    ctx.road.sampleAt(1500, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    ctx.cameraRig.mode = 0;
    await new Promise((r) => requestAnimationFrame(r));
  });
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(2600);            // build speed on the straight

  // Snapshot the frame of reference the PLAYER has at the instant they press the
  // key: the camera's own right vector. Measuring the car's screen position is
  // useless here because the chase camera tracks the car, so it stays near frame
  // centre whichever way it turns. What matters is whether the car departs
  // toward the right of the view the player was looking at.
  await page.evaluate(() => {
    const ctx = window.__game;
    const cam = ctx.camera;
    const r = new (ctx.physics.position.constructor)(1, 0, 0).applyQuaternion(cam.quaternion);
    window.__ref2 = { camRight: [r.x, r.y, r.z], pos: ctx.physics.position.toArray() };
  });

  if (key) await page.keyboard.down(key);
  await page.waitForTimeout(1500);            // hold the turn
  const m = await page.evaluate(() => {
    const ctx = window.__game;
    const r = window.__ref2;
    const p = ctx.physics.position;
    const dx = p.x - r.pos[0], dy = p.y - r.pos[1], dz = p.z - r.pos[2];
    // Displacement projected onto the camera-right axis as it was at key-down.
    const lateral = dx * r.camRight[0] + dy * r.camRight[1] + dz * r.camRight[2];
    return {
      camLateral: +lateral.toFixed(2),
      steer: +ctx.input.state.steer.toFixed(2),
      wheelSteer: +ctx.physics.telemetry.wheels[0].steerAngle.toFixed(3),
      kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
    };
  });
  await page.screenshot({ path: `${OUT}/${label}.png` });
  if (key) await page.keyboard.up(key);
  await page.keyboard.up('KeyW');
  console.log(
    `${label.padEnd(9)} state.steer=${String(m.steer).padStart(6)}  ` +
    `moved ${String(m.camLateral).padStart(7)} m along camera-right  ${m.kmh} km/h`,
  );
  return m;
}

console.log('Metric: car displacement projected onto the CAMERA-RIGHT axis as it was');
console.log('at the instant the key went down. Positive = went right on screen.\n');
const s = await run(null, 'straight');
const l = await run('ArrowLeft', 'left');
const r = await run('ArrowRight', 'right');

console.log('\n=== VERDICT ===');
console.log(`baseline (no steer) drifted ${s.camLateral} m  (should be near 0)`);
console.log(`ArrowLeft  moved ${l.camLateral} m along camera-right  (want NEGATIVE)`);
console.log(`ArrowRight moved ${r.camLateral} m along camera-right  (want POSITIVE)`);
const leftGoesRight = l.camLateral > 0.5;
const rightGoesLeft = r.camLateral < -0.5;
if (leftGoesRight || rightGoesLeft) {
  console.log('>>> STEERING IS REVERSED ON SCREEN.');
  if (leftGoesRight) console.log('    ArrowLeft moves the car to the RIGHT of frame.');
  if (rightGoesLeft) console.log('    ArrowRight moves the car to the LEFT of frame.');
} else if (l.camLateral < -0.5 && r.camLateral > 0.5) {
  console.log('>>> STEERING IS CORRECT: left goes left, right goes right.');
} else {
  console.log('>>> INCONCLUSIVE - the car barely deviated. Check speed and hold time.');
}
console.log(`\nWrote ${OUT}/straight.png, ${OUT}/left.png, ${OUT}/right.png`);
await browser.close();
