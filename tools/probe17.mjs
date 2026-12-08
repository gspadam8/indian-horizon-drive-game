#!/usr/bin/env node
/** Root-by-root ablation at a tight 1:1 crop, to find what draws the rectangles. */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
const OUT = 'shots/shadow2'; mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(5200, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  ctx.env.setTimeOfDay(16.0); ctx.env.setWeather(0.1, 0);
  const inp = ctx.input; const ov = { steer: 0, throttle: 0.55, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp); inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  for (let i = 0; i < 200; i++) await wait();
  ov.throttle = 0; ov.brake = 1; for (let i = 0; i < 120; i++) await wait(); ov.brake = 0;
  ctx.cameraRig.mode = 5;
  ctx.cameraRig.orbitParams = { distance: 7.5, height: 1.15, azimuth: Math.PI, pitch: 0.02 };
  for (let i = 0; i < 20; i++) await wait();
});
const CLIP = { x: 430, y: 330, width: 740, height: 470 };
const roots = await page.evaluate(() => window.__game.scene.children.map((c,i)=>({i,name:c.name||c.type+'#'+c.id,vis:c.visible})));
console.log('roots:', roots.map(r=>`[${r.i}]${r.name}`).join(' '));
await page.screenshot({ path: `${OUT}/0-all.png`, clip: CLIP });
for (const r of roots) {
  if (!r.vis) continue;
  await page.evaluate((i)=>{window.__game.scene.children[i].visible=false;}, r.i);
  await page.waitForTimeout(320);
  await page.screenshot({ path: `${OUT}/hide-${r.name.replace(/[^a-z0-9]/gi,'')}.png`, clip: CLIP });
  await page.evaluate((i)=>{window.__game.scene.children[i].visible=true;}, r.i);
  console.log('  wrote hide-' + r.name.replace(/[^a-z0-9]/gi,''));
}
await browser.close();
