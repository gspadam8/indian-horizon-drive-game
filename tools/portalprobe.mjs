#!/usr/bin/env node
/** One frame of the tunnel-entry approach, the user's reported framing. */
import { chromium } from 'playwright';
const OUT = process.argv[2] || '/tmp/portal.png';
const S = parseFloat(process.argv[3] || '2243');
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'] });
const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
await p.goto('http://127.0.0.1:5199/?circuit=monte-carlo', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game && window.__game.frame > 40', null, { timeout: 180000, polling: 250 });
await p.evaluate(async (S) => {
  const g = window.__game;
  const t0 = performance.now();
  while (g.race?.state?.phase === 'countdown' && performance.now() - t0 < 30000)
    await new Promise(r => setTimeout(r, 250));
  const V = g.physics.position.constructor;
  const smp = { position: new V(), tangent: new V(), right: new V(), halfWidth: 4, banking: 0, curvature: 0, distance: 0 };
  g.road.sampleAt(S, smp);
  const pos = smp.position.clone();
  const heading = Math.atan2(smp.tangent.x, smp.tangent.z);
  window.__pendingSpawn = { pos, heading };
  const orig = g.physics.step.bind(g.physics);
  g.physics.step = (dt, inp) => { orig(dt, inp); if (window.__pendingSpawn) { g.physics.reset(window.__pendingSpawn.pos, window.__pendingSpawn.heading); window.__pendingSpawn = null; } };
  g.cameraRig.mode = 0;
  await new Promise(r => setTimeout(r, 3000));
}, S);
await new Promise(r => setTimeout(r, 1500));
await p.screenshot({ path: OUT });
await b.close();
console.log('wrote', OUT);
