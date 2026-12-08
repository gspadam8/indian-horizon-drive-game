#!/usr/bin/env node
/** Does Esc actually pause the settings panel, and does closing it resume? */
import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const p = await b.newPage({ viewport: { width: 900, height: 520 } });
p.on('console', (m) => { if (m.type()==='error') console.log('  [page]', m.text()); });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
const r = await p.evaluate(async () => {
  const ctx = window.__game;
  const wf = (n) => new Promise((r) => { let i=0; const f=()=>(++i>=n?r():requestAnimationFrame(f)); requestAnimationFrame(f); });
  const key = (code) => window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true }));
  const out = {};
  out.assist = ctx.physics.assistLevel;
  out.beforeEsc = ctx.paused;
  const posA = ctx.physics.position.clone();
  key('Escape'); await wf(20);
  out.afterEsc = ctx.paused;
  const posB = ctx.physics.position.clone();
  await wf(45);
  const posC = ctx.physics.position.clone();
  out.movedWhilePaused = +posB.distanceTo(posC).toFixed(3);
  key('Escape'); await wf(20);
  out.afterClose = ctx.paused;
  const posD = ctx.physics.position.clone();
  await wf(45);
  out.movedAfterResume = +posD.distanceTo(ctx.physics.position).toFixed(3);
  return out;
});
console.log(JSON.stringify(r, null, 1));
console.log(r.afterEsc === true && r.afterClose === false && r.movedWhilePaused < 0.05
  ? '\nPASS: Esc pauses (car frozen), closing resumes.'
  : '\nFAIL: see values above.');
await b.close();
