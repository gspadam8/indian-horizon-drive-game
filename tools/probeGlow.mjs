#!/usr/bin/env node
/**
 * probeGlow — WHICH prop is the glowing bar at golden hour?
 * Parks the car at the shot-01 neighbourhood, sets the same env, then
 * screenshots the same framing with each candidate prop kind hidden in turn.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

mkdirSync('shots/glow', { recursive: true });
const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto('http://127.0.0.1:5199/?circuit=ashcombe-gp', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game && !!window.__game.road', null, { timeout: 150000 });
await page.waitForFunction('window.__game.frame > 90', null, { timeout: 120000 });

const KINDS = ['none', 'guidePost', 'delineator', 'railPost', 'marshalPost', 'fencePost'];
for (const kind of KINDS) {
  await page.evaluate(async (kind) => {
    const g = window.__game;
    const wait = (n) => new Promise((r) => {
      let k = 0; const t = () => (++k >= n ? r() : requestAnimationFrame(t));
      requestAnimationFrame(t);
    });
    g.env.setTimeOfDay(17.6); g.env.setWeather(0.35, 0);
    // Teleport INSIDE the fixed step — same technique as the capture harness,
    // otherwise the grid hold / authPos restore overwrites the write.
    if (!g.physics.__spawnPatched) {
      const origStep = g.physics.step.bind(g.physics);
      g.physics.step = (dt, state) => {
        const q = window.__pendingSpawn;
        if (q) { window.__pendingSpawn = null; g.physics.reset(q.pos, q.heading); }
        return origStep(dt, state);
      };
      g.physics.__spawnPatched = true;
    }
    const s = g.road.length * 0.155;
    const smp = { position: new (g.scene.position.constructor)(), tangent: new (g.scene.position.constructor)(), right: new (g.scene.position.constructor)(), curvature: 0, halfWidth: 0, banking: 0, elevation: 0 };
    g.road.sampleAt(s, smp);
    const pos = smp.position.clone().addScaledVector(smp.right, -1.5);
    pos.y += 0.4;
    window.__pendingSpawn = { pos, heading: Math.atan2(smp.tangent.x, smp.tangent.z) };
    g.scene.traverse((o) => {
      const m = /props\.i\.([A-Za-z]+)\|/.exec(o.name || '');
      if (m) o.visible = m[1] !== kind;
    });
    await wait(30);
  }, kind);
  await page.screenshot({ path: `shots/glow/${kind}.png` });
  console.log(`wrote shots/glow/${kind}.png`);
}
await browser.close();
