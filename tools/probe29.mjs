#!/usr/bin/env node
/**
 * Zero-parallax LOD-pop test for the terrain geomorph.
 *
 * The render camera never moves (world paused, main.ts keeps rendering), while
 * a CLONED camera is advanced along the view direction and handed to
 * `terrain.update()` — so tile selection and the geomorph uniform sweep
 * through their LOD boundaries exactly as they would while driving, but every
 * pixel change in the frame is LOD behaviour and nothing else.
 *
 * Two sweeps over identical camera positions:
 *   morph-off — setLod(origin, 1e6, grid): the morph band starts at infinity,
 *               m == 0 everywhere, i.e. the pre-fix hard swaps
 *   morph-on  — the shipped lodK
 *
 * Expect: morph-off shows diff spikes at each swap; morph-on shows a smooth
 * low series with no spikes. ROI is the upper 60% (the mountain); the bottom
 * is excluded because tiles behind the advancing fake camera fall out of
 * selection and would register as false spikes.
 *
 * Usage: node tools/probe29.mjs   (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker';
mkdirSync(OUT, { recursive: true });

// 5 m steps cross real swap boundaries within the sweep. The per-TILE morph
// slides vertices a fixed ΔM·cell = STEP_M/(K·N) ≈ 0.16 m per step at any
// tile size — subpixel at distance — so unlike the per-vertex variants this
// cadence does not alias creep into false pops.
const STEPS = 120;
const STEP_M = 5;
// TAA needs ~20 frames to fully reconverge after the surface moves; a shorter
// settle measures TAA history rejection, not the LOD pop (learned the hard way:
// at 6 frames the morph-on sweep scored WORSE than hard swaps).
const SETTLE = 24;

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const res = await page.evaluate(
  async ({ STEPS, STEP_M, SETTLE }) => {
    const ctx = window.__game;
    const terrain = ctx.terrain;
    const trueK = terrain.lodK;
    if (!(trueK > 0)) return { error: 'terrain.lodK not reachable' };

    const waitFrames = (n) => new Promise((res) => {
      let i = 0;
      const f = () => (++i >= n ? res() : requestAnimationFrame(f));
      requestAnimationFrame(f);
    });

    // Park on the start straight, let the world settle, then freeze it.
    const v3 = () => ctx.physics.position.clone();
    const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
    ctx.road.sampleAt(30, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    await waitFrames(30);
    ctx.paused = true;
    await waitFrames(10);

    // Terrain only: hide every other mesh so the diff cannot be polluted by
    // gantry/vegetation/car TAA shimmer. Restored before unpausing.
    const hidden = [];
    ctx.scene.traverse((o) => {
      if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite)) return;
      if (o.name === 'terrainTile' || !o.visible) return;
      o.visible = false;
      hidden.push(o);
    });

    const cam2 = ctx.camera.clone();
    cam2.matrixAutoUpdate = true;
    const dir = smp.tangent.clone().normalize();

    const W = 640, H = 360;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c2d = cv.getContext('2d', { willReadFrequently: true });
    const src = ctx.renderer.domElement;
    const grab = () => {
      c2d.drawImage(src, 0, 0, W, H);
      const d = c2d.getImageData(0, 0, W, H).data;
      const L = new Float32Array(W * H);
      for (let i = 0, j = 0; j < W * H; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
      return L;
    };
    // Whole frame: only terrain tiles are visible.
    const y1 = H;
    const roiN = y1 * W;

    const sweep = async (k) => {
      terrain.morphEnabled = k;
      cam2.position.copy(ctx.camera.position);
      cam2.quaternion.copy(ctx.camera.quaternion);
      cam2.updateMatrixWorld();
      terrain.update(0.016, cam2);
      await waitFrames(SETTLE + 4);
      let prev = grab();
      const series = [];
      let worst = { v: -1, step: -1, img: null, prevImg: null };
      for (let s = 0; s < STEPS; s++) {
        cam2.position.addScaledVector(dir, STEP_M);
        cam2.updateMatrixWorld();
        terrain.update(0.016, cam2);
        await waitFrames(SETTLE);
        const cur = grab();
        let big = 0;
        for (let j = 0; j < roiN; j++) if (Math.abs(cur[j] - prev[j]) > 15) big++;
        const pct = +((100 * big) / roiN).toFixed(3);
        series.push(pct);
        if (pct > worst.v) worst = { v: pct, step: s, img: cur, prevImg: prev };
        prev = cur;
      }
      // Render the worst pair's diff for the record.
      const id = c2d.createImageData(W, H);
      for (let j = 0, i = 0; j < W * H; j++, i += 4) {
        const df = worst.img ? Math.min(255, Math.abs(worst.img[j] - worst.prevImg[j]) * 5) : 0;
        id.data[i] = df; id.data[i + 1] = 0; id.data[i + 2] = 0; id.data[i + 3] = 255;
      }
      c2d.putImageData(id, 0, 0);
      return { series, worstStep: worst.step, worstPct: worst.v, diffURL: cv.toDataURL('image/png') };
    };

    const off = await sweep(false);
    const on = await sweep(true);
    terrain.morphEnabled = true;
    for (const o of hidden) o.visible = true;
    ctx.paused = false;
    return { off, on, trueK };
  },
  { STEPS, STEP_M, SETTLE },
);

if (res.error) { console.log('ERROR:', res.error); await browser.close(); process.exit(1); }
const stat = (a) => {
  const sorted = [...a].sort((x, y) => x - y);
  const mean = a.reduce((s, v) => s + v, 0) / a.length;
  return { mean: +mean.toFixed(3), p95: sorted[Math.floor(a.length * 0.95)], max: Math.max(...a) };
};
console.log('morph-OFF (pre-fix behaviour):', JSON.stringify(stat(res.off.series)));
console.log('  series:', res.off.series.join(' '));
console.log('morph-ON  (lodK=' + res.trueK + '):', JSON.stringify(stat(res.on.series)));
console.log('  series:', res.on.series.join(' '));
writeFileSync(`${OUT}/lodpop-off-worst.png`, Buffer.from(res.off.diffURL.split(',')[1], 'base64'));
writeFileSync(`${OUT}/lodpop-on-worst.png`, Buffer.from(res.on.diffURL.split(',')[1], 'base64'));
writeFileSync(`${OUT}/lodpop.json`, JSON.stringify(res, (k, v) => (k === 'diffURL' ? undefined : v), 1));
console.log(`wrote ${OUT}/lodpop-{off,on}-worst.png`);
await browser.close();
