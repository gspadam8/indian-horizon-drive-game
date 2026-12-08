#!/usr/bin/env node
/**
 * The picture I still lack: a large, clean hillshade of the RAW heightfield
 * over genuinely steep ground, far from the road.
 *
 * Every earlier dump either straddled the road corridor (whose carve dominates
 * everything) or was too small to show a 5-20 m cell network. This one
 * searches the whole heightfield for the steepest window that contains no
 * corridor, then renders it three ways at 2x:
 *
 *   raw    central-difference hillshade of terrain.heights — the geometry as
 *          rebuildDerived sees it when it bakes the normals
 *   enc    the same, from the decoded 8-bit bytes actually in tTerrainData
 *   hi     raw with the smooth (5x5 binomial) component removed, so only the
 *          2-4 cell band is left — the band the artifact lives in
 *
 *   node tools/probe45.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });
const PW = 400;      // texels per side (~780 m)

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 800, height: 450 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 120', null, { timeout: 60000 });

const res = await page.evaluate(async (args) => {
  const { PW } = args;
  const ctx = window.__game;
  const terrain = ctx.terrain;
  const H = terrain.heights;
  const D = terrain.dataTex.image.data;
  const RES = terrain.res;
  const cell = terrain.cell;

  // ── find the steepest corridor-free window ──────────────────────────────
  // D[k*4+3] is the road-corridor mask, written only by flattenCorridor.
  const STEP = 40;
  let best = null;
  for (let j0 = 2; j0 + PW < RES - 2; j0 += STEP) {
    for (let i0 = 2; i0 + PW < RES - 2; i0 += STEP) {
      let sSum = 0, n = 0, corridor = 0;
      for (let j = 0; j < PW; j += 7) {
        for (let i = 0; i < PW; i += 7) {
          const k = (j0 + j) * RES + (i0 + i);
          if (D[k * 4 + 3] > 8) corridor++;
          const gx = (H[k + 1] - H[k - 1]) / (2 * cell);
          const gz = (H[k + RES] - H[k - RES]) / (2 * cell);
          sSum += Math.hypot(gx, gz);
          n++;
        }
      }
      if (corridor > 0) continue;
      const mean = sSum / n;
      if (!best || mean > best.mean) best = { i0, j0, mean };
    }
  }
  if (!best) return { error: 'no corridor-free window found' };

  const { i0, j0 } = best;

  // smooth copy for the high-pass view
  const S = new Float32Array(PW * PW);
  const get = (i, j) => H[(j0 + j) * RES + (i0 + i)];
  for (let j = 0; j < PW; j++) {
    for (let i = 0; i < PW; i++) {
      let acc = 0, wt = 0;
      for (let dj = -2; dj <= 2; dj++) {
        for (let di = -2; di <= 2; di++) {
          const jj = Math.max(0, Math.min(PW - 1, j + dj));
          const ii = Math.max(0, Math.min(PW - 1, i + di));
          const w = (3 - Math.abs(dj)) * (3 - Math.abs(di));
          acc += get(ii, jj) * w; wt += w;
        }
      }
      S[j * PW + i] = acc / wt;
    }
  }

  const cv = document.createElement('canvas');
  cv.width = PW * 2; cv.height = PW * 2;
  const c2d = cv.getContext('2d');
  const small = document.createElement('canvas');
  small.width = PW; small.height = PW;
  const s2d = small.getContext('2d');
  const SUN = { x: -0.80, y: 0.28, z: -0.53 };
  const render = (heightAt) => {
    const id = s2d.createImageData(PW, PW);
    const d = id.data;
    for (let j = 1; j < PW - 1; j++) {
      for (let i = 1; i < PW - 1; i++) {
        const gx = (heightAt(i + 1, j) - heightAt(i - 1, j)) / (2 * cell);
        const gz = (heightAt(i, j + 1) - heightAt(i, j - 1)) / (2 * cell);
        const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
        const v = Math.max(0, -gx * inv * SUN.x + inv * SUN.y + -gz * inv * SUN.z);
        const p = ((PW - 1 - j) * PW + i) * 4;
        const c = Math.min(255, 10 + v * 340);
        d[p] = d[p + 1] = d[p + 2] = c; d[p + 3] = 255;
      }
    }
    s2d.putImageData(id, 0, 0);
    c2d.imageSmoothingEnabled = false;
    c2d.drawImage(small, 0, 0, PW, PW, 0, 0, PW * 2, PW * 2);
    return cv.toDataURL('image/png');
  };

  const raw = render((i, j) => get(i, j));
  const hi = render((i, j) => (get(i, j) - S[j * PW + i]) * 6);

  // decoded-byte normals, shaded the same way
  const idE = s2d.createImageData(PW, PW);
  for (let j = 0; j < PW; j++) {
    for (let i = 0; i < PW; i++) {
      const k4 = ((j0 + j) * RES + (i0 + i)) * 4;
      const nx = (D[k4] / 255) * 2 - 1;
      const nz = (D[k4 + 1] / 255) * 2 - 1;
      const ny = Math.sqrt(Math.max(1 - nx * nx - nz * nz, 4e-4));
      const v = Math.max(0, nx * SUN.x + ny * SUN.y + nz * SUN.z);
      const p = ((PW - 1 - j) * PW + i) * 4;
      const c = Math.min(255, 10 + v * 340);
      idE.data[p] = idE.data[p + 1] = idE.data[p + 2] = c; idE.data[p + 3] = 255;
    }
  }
  s2d.putImageData(idE, 0, 0);
  c2d.imageSmoothingEnabled = false;
  c2d.drawImage(small, 0, 0, PW, PW, 0, 0, PW * 2, PW * 2);
  const enc = cv.toDataURL('image/png');

  return {
    window: { i0, j0, meanSlope: +best.mean.toFixed(3), spanM: +(PW * cell).toFixed(0) },
    worldX: +(-terrain.extent + i0 * cell).toFixed(0),
    worldZ: +(-terrain.extent + j0 * cell).toFixed(0),
    raw, enc, hi,
  };
}, { PW });

if (res.error) { console.log('ERROR:', res.error); await browser.close(); process.exit(1); }
console.log('steepest corridor-free window:', JSON.stringify(res.window),
            `at world (${res.worldX}, ${res.worldZ})`);
for (const k of ['raw', 'enc', 'hi']) {
  writeFileSync(`${OUT}/hf2-${k}.png`, Buffer.from(res[k].split(',')[1], 'base64'));
}
console.log(`wrote ${OUT}/hf2-{raw,enc,hi}.png`);
await browser.close();
