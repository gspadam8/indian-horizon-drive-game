#!/usr/bin/env node
/** Render-cost ablation. Toggles one thing at a time and measures fps to find what costs 49ms/frame. */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));

  const measure = async (frames = 60) => {
    for (let i = 0; i < 12; i++) await wait();           // settle
    const f0 = ctx.frame, t0 = performance.now();
    for (let i = 0; i < frames; i++) await wait();
    return Math.round(((ctx.frame - f0) / (performance.now() - t0)) * 1000);
  };

  // Index the scene so we can toggle whole subsystems by their root group.
  const roots = {};
  ctx.scene.traverse(() => {});
  for (const c of ctx.scene.children) {
    let tri = 0, meshes = 0;
    c.traverse((o) => {
      if (o.isMesh || o.isInstancedMesh) {
        meshes++;
        const g = o.geometry;
        const n = g && g.index ? g.index.count / 3 : (g && g.attributes.position ? g.attributes.position.count / 3 : 0);
        tri += n * (o.isInstancedMesh ? o.count : 1);
      }
    });
    const key = c.name || c.type + '#' + c.id;
    roots[key] = { obj: c, tri: Math.round(tri), meshes };
  }

  const inventory = Object.entries(roots).map(([k, v]) => ({ name: k, tris: v.tri, meshes: v.meshes }))
    .sort((a, b) => b.tris - a.tris);

  const results = [];
  results.push({ label: 'baseline (everything on)', fps: await measure() });

  // Shadows off
  const shadowWas = ctx.renderer.shadowMap.enabled;
  ctx.renderer.shadowMap.enabled = false;
  ctx.scene.traverse((o) => { if (o.isLight) o.castShadow = false; });
  results.push({ label: 'shadows OFF', fps: await measure() });
  ctx.renderer.shadowMap.enabled = shadowWas;
  ctx.scene.traverse((o) => { if (o.isDirectionalLight) o.castShadow = true; });
  results.push({ label: 'shadows back ON', fps: await measure() });

  // Each top-level group hidden in turn
  for (const [k, v] of Object.entries(roots)) {
    if (!v.obj.visible) continue;
    v.obj.visible = false;
    results.push({ label: `hide ${k} (${v.tri} tris, ${v.meshes} meshes)`, fps: await measure(40) });
    v.obj.visible = true;
  }

  // Resolution scale
  const pr = ctx.renderer.getPixelRatio();
  ctx.renderer.setPixelRatio(pr * 0.5);
  results.push({ label: `half resolution (pr ${pr} -> ${pr * 0.5})`, fps: await measure(40) });
  ctx.renderer.setPixelRatio(pr);

  return {
    inventory,
    results,
    info: {
      calls: ctx.renderer.info.render.calls,
      tris: ctx.renderer.info.render.triangles,
      programs: ctx.renderer.info.programs.length,
      textures: ctx.renderer.info.memory.textures,
      geometries: ctx.renderer.info.memory.geometries,
      pixelRatio: ctx.renderer.getPixelRatio(),
      shadowType: ctx.renderer.shadowMap.type,
      lights: (() => { let n = 0; ctx.scene.traverse((o) => { if (o.isLight) n++; }); return n; })(),
      shadowCasters: (() => { let n = 0; ctx.scene.traverse((o) => { if (o.isLight && o.castShadow) n++; }); return n; })(),
    },
  };
});

console.log('=== SCENE INVENTORY (top-level groups) ===');
for (const i of out.inventory) console.log(`  ${String(i.tris).padStart(9)} tris  ${String(i.meshes).padStart(4)} meshes  ${i.name}`);
console.log('\n=== RENDERER ===');
console.log(JSON.stringify(out.info, null, 2));
console.log('\n=== ABLATION ===');
// REPORT MILLISECONDS, NOT FPS. Frame RATE is reciprocal, so an fps delta is
// meaningless without its baseline: +8 fps at a 9 fps baseline is 52 ms saved
// (half the frame), while +8 fps at 50 fps is 2.7 ms. Reading an fps table cost
// me a whole misdiagnosis on this project -- I concluded the frame was not
// fill-bound when halving the resolution was in fact the single largest win in
// the table.
const baseMs = 1000 / out.results[0].fps;
console.log(`  baseline ${baseMs.toFixed(1)} ms/frame (${out.results[0].fps} fps)\n`);
console.log('    ms/frame   saved     % of frame   label');
for (const r of out.results) {
  const ms = 1000 / r.fps;
  const saved = baseMs - ms;
  const pct = (saved / baseMs) * 100;
  console.log(
    `  ${ms.toFixed(1).padStart(9)} ${(saved >= 0 ? '-' : '+') + Math.abs(saved).toFixed(1).padStart(5)} ms ` +
    `${pct.toFixed(0).padStart(11)}%   ${r.label}`,
  );
}
console.log('\nNOTE: these ablations are measured sequentially in one process and are');
console.log('CONTENDED -- GPU state, shader warm-up and thermal drift all move between');
console.log('rows. If the saved-ms column sums to far more than the frame, treat the');
console.log('ordering as the artefact and re-measure the interesting rows in isolation.');
await browser.close();
