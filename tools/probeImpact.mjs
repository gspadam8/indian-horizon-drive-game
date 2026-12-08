#!/usr/bin/env node
/**
 * probeImpact — does the player↔rival contact seam move BOTH cars?
 *
 * Two tests:
 *  1. UNIT: call traffic.applyImpact(0, jx, jz) directly and read the rival's
 *     published velocity and lateral state before/after — proves the Traffic
 *     half converts an impulse into a shove its own model recovers from.
 *  2. LIVE: teleport the player just behind a rival with closing speed, let
 *     the physics resolve the contact, and record both cars' velocities —
 *     proves the physics half actually calls the seam with sane numbers.
 */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/?circuit=ashcombe-gp', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game && !!window.__game.road', null, { timeout: 150000 });
await page.waitForFunction('window.__game.frame > 200', null, { timeout: 120000 });

const out = await page.evaluate(async () => {
  const g = window.__game;
  const wait = (n = 1) => new Promise((r) => {
    let k = 0; const t = () => (++k >= n ? r() : requestAnimationFrame(t));
    requestAnimationFrame(t);
  });

  // ── 1. unit: shove rival 0 sideways-ish and watch it move and recover ──
  const b0 = g.traffic.bodies[0];
  const before = { vx: b0.vx, vz: b0.vz, x: b0.x, z: b0.z };
  const mass = b0.mass;
  // 3000 N·s perpendicular to its heading — a firm door hit.
  const px = Math.cos(b0.headingY), pz = -Math.sin(b0.headingY);
  g.traffic.applyImpact(0, px * 3000, pz * 3000);
  const justAfter = { vx: b0.vx, vz: b0.vz };
  await wait(30);
  const later = { vx: b0.vx, vz: b0.vz, x: b0.x, z: b0.z };
  const dv = Math.hypot(justAfter.vx - before.vx, justAfter.vz - before.vz);

  // ── 2. live: ram a rival from behind — the AI cannot dodge a car that is
  // already at its bumper with closing speed.
  const t = g.traffic.bodies[2];
  const pos = g.physics.position;
  const fx = Math.sin(t.headingY), fz = Math.cos(t.headingY);
  const rivalV0 = Math.hypot(t.vx, t.vz);
  pos.set(
    t.x - fx * 4.8,
    g.terrain.sampleHeight(t.x - fx * 4.8, t.z - fz * 4.8) + 0.6,
    t.z - fz * 4.8,
  );
  g.physics.velocity.set(t.vx + fx * 9, 0, t.vz + fz * 9);
  let hit = null;
  for (let i = 0; i < 300; i++) {
    await wait(1);
    const rv = Math.hypot(t.vx, t.vz);
    if (rv > rivalV0 + 0.7) {
      hit = { rivalV0, rivalVAfterHit: rv, frames: i };
      break;
    }
  }
  return { unit: { mass, dvExpected: 3000 / mass, dvGot: dv, moved: later, before }, live: hit };
});

console.log(JSON.stringify(out, null, 2));
await browser.close();
