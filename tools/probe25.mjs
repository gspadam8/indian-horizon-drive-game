#!/usr/bin/env node
/**
 * Are the streaks on the road WORLD-locked or SCREEN-locked?
 *
 * World-locked => a decal or a road-material feature (skid marks, wheel-polish
 * ribbons, texture) or a real cast shadow. Screen-locked => a post effect
 * (contact AO, bloom, motion blur, lens dirt).
 *
 * Captures the same stretch of road from two camera positions offset laterally
 * by a small amount. If the pattern translates with the road it is world-locked;
 * if it stays put in frame it is screen-locked.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
const OUT = 'shots/streaks'; mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

// Park on a straight, low camera looking down the road, like the user's shot.
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(6800, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  ctx.env.setTimeOfDay(16.4); ctx.env.setWeather(0.15, 0);
  const inp = ctx.input; const ov = { steer: 0, throttle: 0, brake: 1, handbrake: 1 };
  const orig = inp.update.bind(inp); inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  for (let i = 0; i < 90; i++) await wait();
  ctx.cameraRig.mode = 5;
  ctx.cameraRig.orbitParams = { distance: 9, height: 2.0, azimuth: Math.PI, pitch: 0.06 };
  for (let i = 0; i < 20; i++) await wait();
});
const CLIP = { x: 300, y: 380, width: 1000, height: 460 };
await page.screenshot({ path: `${OUT}/a-base.png`, clip: CLIP });

// Shift the camera laterally by 2 m. Road features translate; screen effects do not.
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  ctx.cameraRig.orbitParams = { distance: 9, height: 2.0, azimuth: Math.PI + 0.22, pitch: 0.06 };
  for (let i = 0; i < 14; i++) await wait();
});
await page.screenshot({ path: `${OUT}/b-camera-moved.png`, clip: CLIP });

// Same pose as A, but with the car hidden -- removes contact AO's driver and any
// car-anchored decal, keeping the road and the sun shadow.
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  ctx.cameraRig.orbitParams = { distance: 9, height: 2.0, azimuth: Math.PI, pitch: 0.06 };
  ctx.vehicleModel.object.visible = false;
  for (let i = 0; i < 14; i++) await wait();
});
await page.screenshot({ path: `${OUT}/c-no-car.png`, clip: CLIP });

// And with the FX layer hidden too (skid marks live there).
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  for (const c of ctx.scene.children) {
    let hasPoints = false;
    c.traverse((o) => { if (o.isPoints || o.isSprite) hasPoints = true; });
    if (hasPoints) { c.userData.__wasVis = c.visible; c.visible = false; }
  }
  for (let i = 0; i < 14; i++) await wait();
});
await page.screenshot({ path: `${OUT}/d-no-car-no-fx.png`, clip: CLIP });

console.log('wrote a-base, b-camera-moved, c-no-car, d-no-car-no-fx to ' + OUT);
console.log('a vs b: if the streaks translate with the road they are WORLD-locked.');
console.log('c: removes the car (kills contact AO and car-anchored decals).');
console.log('d: also removes the particle/decal layer.');
await browser.close();
