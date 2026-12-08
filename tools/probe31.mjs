#!/usr/bin/env node
/**
 * Far-field LOD pop meter — paused world, REAL camera stepped along the road.
 *
 * The morph reference and the render view are the same camera (unlike
 * probe29's fake-camera scheme, whose diverging cameras coarsened the visible
 * foreground — an impossible state that swamped the measurement). The world is
 * paused; each 2.5 m step is followed by a long TAA settle, so the only
 * frame-to-frame differences are (a) sub-pixel far-field parallax, (b) LOD
 * selection changes and, with the morph on, its distance-driven creep.
 * ROI: top 35% of the frame, pixels non-black in both frames (terrain-only
 * render, hidden sky = black; black flips are silhouette parallax, skipped).
 *
 * Both legs run in ONE session over the IDENTICAL camera path, so the tile
 * selection sequence is the same and the series are directly comparable.
 *
 *   node tools/probe31.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker';
mkdirSync(OUT, { recursive: true });

const STEPS = 200;
const STEP_M = 2.5;
const SETTLE = 20;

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
    const gridN = terrain.material.u.uTerrainLod.value.z;

    const waitFrames = (n) => new Promise((res) => {
      let i = 0;
      const f = () => (++i >= n ? res() : requestAnimationFrame(f));
      requestAnimationFrame(f);
    });
    const v3 = () => ctx.physics.position.clone();
    const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
    ctx.road.sampleAt(30, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    await waitFrames(30);
    ctx.paused = true;
    await waitFrames(5);
    ctx.scene.traverse((o) => {
      if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite)) return;
      if (o.name === 'terrainTile') return;
      o.visible = false;
    });

    const cam = ctx.camera;
    const startPos = cam.position.clone();
    const startQuat = cam.quaternion.clone();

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
    const yLim = Math.floor(H * 0.35) * W;

    // Step along the road spline so the path matches a real drive.
    const path = [];
    for (let s = 0; s <= STEPS; s++) {
      ctx.road.sampleAt(30 + s * STEP_M, smp);
      path.push({
        x: smp.position.x, y: smp.position.y + 2.2, z: smp.position.z,
        tx: smp.tangent.x, tz: smp.tangent.z,
      });
    }

    const sweep = async (k) => {
      terrain.morphEnabled = k;
      const series = [];
      let worst = { v: -1, step: -1, diff: null };
      let prev = null;
      for (let s = 0; s <= STEPS; s++) {
        const p = path[s];
        cam.position.set(p.x, p.y, p.z);
        const yaw = Math.atan2(p.tx, p.tz);
        cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true }, yaw);
        cam.updateMatrixWorld();
        terrain.update(0.016, cam);
        await waitFrames(SETTLE);
        const cur = grab();
        if (prev) {
          let big = 0, cnt = 0;
          for (let j = 0; j < yLim; j++) {
            const a = prev[j], b = cur[j];
            if (a < 20 || b < 20) continue;
            cnt++;
            if (Math.abs(b - a) > 15) big++;
          }
          const pct = cnt > 500 ? +((100 * big) / cnt).toFixed(3) : 0;
          series.push(pct);
          if (pct > worst.v) {
            const diff = new Uint8Array(W * H);
            for (let j = 0; j < W * H; j++) diff[j] = Math.min(255, Math.abs(cur[j] - prev[j]) * 5);
            worst = { v: pct, step: s, diff };
          }
        }
        prev = cur;
      }
      const id = c2d.createImageData(W, H);
      for (let j = 0, i = 0; j < W * H; j++, i += 4) {
        id.data[i] = worst.diff ? worst.diff[j] : 0; id.data[i + 1] = 0; id.data[i + 2] = 0; id.data[i + 3] = 255;
      }
      c2d.putImageData(id, 0, 0);
      return { series, worstStep: worst.step, worstPct: worst.v, url: cv.toDataURL('image/png') };
    };

    const restore = () => {
      cam.position.copy(startPos);
      cam.quaternion.copy(startQuat);
      cam.updateMatrixWorld();
    };

    const off = await sweep(false);
    restore();
    terrain.update(0.016, cam);
    await waitFrames(SETTLE);
    const on = await sweep(true);
    terrain.morphEnabled = true;
    return { off: { series: off.series, worstStep: off.worstStep, worstPct: off.worstPct },
             on: { series: on.series, worstStep: on.worstStep, worstPct: on.worstPct },
             offURL: off.url, onURL: on.url, trueK };
  },
  { STEPS, STEP_M, SETTLE },
);

const stat = (a) => {
  const sorted = [...a].sort((x, y) => x - y);
  const mean = a.reduce((s, v) => s + v, 0) / a.length;
  const pops = a.filter((v) => v > 2).length;
  return { mean: +mean.toFixed(3), p95: sorted[Math.floor(a.length * 0.95)], max: sorted[a.length - 1], popsOver2pct: pops };
};
console.log('morph-OFF:', JSON.stringify(stat(res.off.series)), 'worst step', res.off.worstStep);
console.log('  series:', res.off.series.map((v) => v.toFixed(1)).join(' '));
console.log('morph-ON: ', JSON.stringify(stat(res.on.series)), 'worst step', res.on.worstStep);
console.log('  series:', res.on.series.map((v) => v.toFixed(1)).join(' '));
writeFileSync(`${OUT}/farpop-off-worst.png`, Buffer.from(res.offURL.split(',')[1], 'base64'));
writeFileSync(`${OUT}/farpop-on-worst.png`, Buffer.from(res.onURL.split(',')[1], 'base64'));
console.log(`wrote ${OUT}/farpop-{off,on}-worst.png`);
await browser.close();
