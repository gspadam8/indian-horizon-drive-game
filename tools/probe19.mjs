#!/usr/bin/env node
/**
 * Clean shader-program census. NO toggling of anything.
 *
 * probe4's ablation flips shadowMap.enabled and object visibility, and each flip
 * changes shader defines and forces recompiles -- so its program count is
 * inflated by its own measurement. This one only observes.
 *
 * Reports resident programs, how many are actually bound in a frame, and the
 * per-material variant histogram that identifies double compilation.
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const logs = [];
page.on('console', (m) => { const t = m.text(); if (/census|Environment|program/i.test(t)) logs.push(t.slice(0, 300)); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });

// Drive a little so every material that will ever be used has been drawn.
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  for (let i = 0; i < 420; i++) await wait();      // past frame 240 for the census log
});

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const r = ctx.renderer;
  const wait = () => new Promise((x) => requestAnimationFrame(x));

  // Which programs are actually BOUND during one frame?
  const gl = r.getContext();
  const bound = new Set();
  const origUse = gl.useProgram.bind(gl);
  gl.useProgram = (p) => { if (p) bound.add(p); return origUse(p); };
  await wait(); await wait();
  gl.useProgram = origUse;

  // Per-material variant histogram.
  const hist = {};
  let mats = 0, variants = 0, multi = 0;
  const seen = new Set();
  ctx.scene.traverse((o) => {
    const ms = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
    for (const m of ms) {
      if (!m || seen.has(m.uuid)) continue;
      seen.add(m.uuid);
      mats++;
      const props = r.properties.get(m);
      const n = props && props.programs ? props.programs.size : 0;
      variants += n;
      if (n > 1) multi++;
      hist[n] = (hist[n] || 0) + 1;
    }
  });

  return {
    residentPrograms: r.info.programs.length,
    boundInOneFrame: bound.size,
    sceneMaterials: mats,
    materialVariants: variants,
    materialsWithMoreThanOne: multi,
    histogram: hist,
    drawCalls: r.info.render.calls,
    triangles: r.info.render.triangles,
    pixelRatio: r.getPixelRatio(),
  };
});

console.log('=== CLEAN PROGRAM CENSUS (no toggling) ===');
console.log(JSON.stringify(out, null, 2));
console.log('\nvariant histogram: {programs per material: how many materials}');
console.log('a healthy scene is almost all 1s; a wall of 2s is double compilation.');
if (logs.length) { console.log('\n--- page console (census hook) ---'); logs.slice(-6).forEach((l) => console.log('  ' + l)); }
await browser.close();
