#!/usr/bin/env node
/**
 * Real-keyboard steering direction test.
 *
 * Sends actual key events (not the harness input override) and measures which
 * way the car goes, so a sign error anywhere in Input -> state.steer -> physics
 * shows up as a wrong-signed lateral displacement.
 *
 * Convention per src/core/types.ts: InputState.steer is -1..1, POSITIVE = RIGHT.
 * Car local forward is +Z, right is +X.
 */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 900, height: 520 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

/** Put the car on a straight, facing along it, at a moderate speed. */
async function reseat() {
  await page.evaluate(async () => {
    const ctx = window.__game;
    const v3 = () => ctx.physics.position.clone();
    const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
    ctx.road.sampleAt(1500, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    window.__ref = {
      right: [smp.right.x, smp.right.y, smp.right.z],
      fwd: [smp.tangent.x, smp.tangent.y, smp.tangent.z],
      pos: [smp.position.x, smp.position.y, smp.position.z],
    };
    await new Promise((r) => requestAnimationFrame(r));
  });
}

/** Hold throttle (+ optionally a steer key) for `ms`, then report displacement. */
async function trial(steerKey, label) {
  await reseat();
  await page.keyboard.down('KeyW');
  if (steerKey) await page.keyboard.down(steerKey);
  await page.waitForTimeout(3500);
  const out = await page.evaluate(() => {
    const ctx = window.__game;
    const r = window.__ref;
    const p = ctx.physics.position;
    const dx = p.x - r.pos[0], dz = p.z - r.pos[2];
    // Component of travel along the road's RIGHT vector: positive = moved right.
    const lateral = dx * r.right[0] + dz * r.right[2];
    const along = dx * r.fwd[0] + dz * r.fwd[2];
    return {
      stateSteer: +ctx.input.state.steer.toFixed(3),
      stateThrottle: +ctx.input.state.throttle.toFixed(2),
      telemetrySteerAngle: +ctx.physics.telemetry.steerAngle.toFixed(4),
      wheelSteer: ctx.physics.telemetry.wheels.map((w) => +w.steerAngle.toFixed(3)),
      lateral: +lateral.toFixed(2),
      along: +along.toFixed(1),
      kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
    };
  });
  if (steerKey) await page.keyboard.up(steerKey);
  await page.keyboard.up('KeyW');
  const dir = out.lateral > 1 ? 'RIGHT' : out.lateral < -1 ? 'LEFT' : 'straight';
  console.log(
    `${label.padEnd(22)} state.steer=${String(out.stateSteer).padStart(6)}  ` +
    `steerAngle=${String(out.telemetrySteerAngle).padStart(7)}  ` +
    `wheels=[${out.wheelSteer.join(',')}]  ` +
    `lateral=${String(out.lateral).padStart(7)}m  along=${String(out.along).padStart(6)}m  ` +
    `${out.kmh}km/h  -> WENT ${dir}`,
  );
  return { ...out, dir };
}

console.log('Convention: InputState.steer positive = RIGHT. Car forward +Z, right +X.\n');
const straight = await trial(null, 'throttle only');
const left = await trial('ArrowLeft', 'ArrowLeft (expect LEFT)');
const right = await trial('ArrowRight', 'ArrowRight (expect RIGHT)');
const keyA = await trial('KeyA', 'KeyA (expect LEFT)');
const keyD = await trial('KeyD', 'KeyD (expect RIGHT)');

console.log('\n=== VERDICT ===');
const bad = [];
if (left.dir === 'RIGHT') bad.push('ArrowLeft steers RIGHT');
if (right.dir === 'LEFT') bad.push('ArrowRight steers LEFT');
if (keyA.dir === 'RIGHT') bad.push('KeyA steers RIGHT');
if (keyD.dir === 'LEFT') bad.push('KeyD steers LEFT');
if (left.stateSteer > 0) bad.push(`ArrowLeft produces POSITIVE state.steer (${left.stateSteer}) but positive means right`);
if (right.stateSteer < 0) bad.push(`ArrowRight produces NEGATIVE state.steer (${right.stateSteer}) but negative means left`);
if (bad.length) { console.log('STEERING IS REVERSED:'); for (const b of bad) console.log('  - ' + b); }
else console.log('Steering direction is correct for all four keys.');

await browser.close();
