#!/usr/bin/env node
/** Find the framing that matches the user's streak screenshots, and zoom the band. */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const OUT = 'shots/streak'; mkdirSync(OUT, { recursive: true });
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await p.evaluate('document.getElementById("ui").style.display = "none"');
const res = await p.evaluate(async () => {
  const ctx = window.__game, terrain = ctx.terrain;
  const wf = (n) => new Promise((r) => { let i=0; const f=()=>(++i>=n?r():requestAnimationFrame(f)); requestAnimationFrame(f); });
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(30, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await wf(35); ctx.paused = true;
  const cam = ctx.camera, src = ctx.renderer.domElement;
  const cv = document.createElement('canvas'), c = cv.getContext('2d');
  const out = {};
  for (const s of [30, 120, 260, 420, 600, 820]) {
    ctx.road.sampleAt(s, smp);
    cam.position.set(smp.position.x, smp.position.y + 1.7, smp.position.z);
    cam.quaternion.setFromAxisAngle({x:0,y:1,z:0,isVector3:true}, Math.atan2(smp.tangent.x, smp.tangent.z));
    cam.updateMatrixWorld(); terrain.update(0.016, cam);
    await wf(26);
    cv.width = 800; cv.height = 450; c.imageSmoothingEnabled = false;
    c.drawImage(src, 0, 0, 800, 450);
    out['full-' + s] = cv.toDataURL('image/png');
  }
  ctx.paused = false;
  return out;
});
for (const [k,u] of Object.entries(res)) writeFileSync(`${OUT}/${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log('wrote', Object.keys(res).join(', '));
await b.close();
