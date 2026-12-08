#!/usr/bin/env node
/**
 * Decisive fork for the hillside hatch/crack artifact: shading or geometry?
 *
 * probe34 ablated each material term SINGLY and the strokes survived every one,
 * but it never turned them all off together, so an interaction was still open.
 * probe35's crease statistic was contaminated by the road corridor — a
 * perfectly straight north-south carve that dominated the orientation
 * histogram, which is why it read 76% of crease energy in one bucket.
 *
 * This fixes both.
 *
 * PART A — "material fully flat": every layer tile at 10 km (so each layer
 * array fetch returns one constant colour), both detail octaves off, macro /
 * meso / mid / strata / wash off, height proxy off, blend depth wide, triplanar
 * off, anti-tile warp off, geomorph off. Nothing is left that can paint a
 * pattern. Whatever survives is the GEOMETRY or the baked normal texture.
 * Captured as a 1:1 crop next to baseline.
 *
 * PART B — heightfield crease orientation, with the road corridor MASKED OUT
 * (any sample within `ROAD_MASK` m of the centreline is dropped), sampled at
 * 0.5 m so structure down to the 1.95 m heightfield texel is resolved.
 *
 * PART C — the control that makes B trustworthy. The identical statistic is run
 * over a synthetic ISOTROPIC field (smoothed white noise) of the same size. If
 * the estimator is sound the control comes out flat near 2.78% per bucket; if
 * the control also spikes, the anisotropy is my measurement, not the terrain.
 * This project has already shipped one acceptance test that passed on a broken
 * input, so the control is not optional.
 *
 *   node tools/probe36.mjs            (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });

const STATION = 120;
const HALF = 200;
const STEP = 0.5;
const ROAD_MASK = 45;      // metres either side of the centreline to discard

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

const res = await page.evaluate(async (args) => {
  const { STATION, HALF, STEP, ROAD_MASK } = args;
  const ctx = window.__game;
  const terrain = ctx.terrain;
  const U = terrain.material.u;
  const waitFrames = (n) => new Promise((r) => {
    let i = 0;
    const f = () => (++i >= n ? r() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });

  // ── park + freeze ───────────────────────────────────────────────────────
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(STATION, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await waitFrames(40);
  ctx.paused = true;
  const cam = ctx.camera;
  ctx.road.sampleAt(STATION, smp);
  cam.position.set(smp.position.x, smp.position.y + 2.0, smp.position.z);
  cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true },
    Math.atan2(smp.tangent.x, smp.tangent.z));
  cam.updateMatrixWorld();
  terrain.update(0.016, cam);
  await waitFrames(26);

  // ── PART A: material fully flat ─────────────────────────────────────────
  const N = 256;
  const crop = document.createElement('canvas');
  crop.width = N; crop.height = N;
  const c2d = crop.getContext('2d', { willReadFrequently: true });
  const src = ctx.renderer.domElement;
  const shot = () => {
    const w = src.width, h = src.height;
    c2d.drawImage(src, Math.floor(w * 0.56), Math.floor(h * 0.18),
                  Math.floor(h * 0.34), Math.floor(h * 0.34), 0, 0, N, N);
    return crop.toDataURL('image/png');
  };

  const shots = {};
  shots.baseline = shot();

  const tiles0 = U.uLayerTile.value.slice();
  for (let i = 0; i < U.uLayerTile.value.length; i++) U.uLayerTile.value[i] = 10000;
  U.uTerrainFeat.value.y = 0;                       // both detail octaves
  U.uTerrainFeat.value.x = 0;                       // triplanar
  U.uTerrainMacro.value.z = 0; U.uTerrainMacro.value.w = 0;
  U.uTerrainMid.value.x = 0; U.uTerrainMid.value.z = 0;
  U.uTerrainVar.value.x = 0; U.uTerrainVar.value.y = 0;   // wash, strata
  U.uTerrainAnti.value.x = 0; U.uTerrainAnti.value.z = 0; U.uTerrainAnti.value.w = 0;
  U.uTerrainDetail.value.w = 3.0;                   // blend depth wide
  terrain.morphEnabled = false;
  terrain.update(0.016, cam);
  await waitFrames(26);
  shots.materialFullyFlat = shot();

  // ── PART B: heightfield creases, road masked ────────────────────────────
  const cx = smp.position.x, cz = smp.position.z;
  const M = Math.floor((2 * HALF) / STEP);
  const Hf = new Float32Array(M * M);
  const keep = new Uint8Array(M * M);
  for (let j = 0; j < M; j++) {
    const z = cz - HALF + j * STEP;
    for (let i = 0; i < M; i++) {
      const x = cx - HALF + i * STEP;
      Hf[j * M + i] = terrain.sampleHeight(x, z);
      const pr = ctx.road.projectPoint(x, z);
      keep[j * M + i] = Math.abs(pr.lateral) > ROAD_MASK ? 1 : 0;
    }
  }

  const creaseHist = (F, W, mask) => {
    const lap = new Float32Array(W * W);
    for (let j = 1; j < W - 1; j++) {
      for (let i = 1; i < W - 1; i++) {
        const k = j * W + i;
        lap[k] = F[k - 1] + F[k + 1] + F[k - W] + F[k + W] - 4 * F[k];
      }
    }
    let s = 0, s2 = 0, c = 0;
    for (let k = 0; k < W * W; k++) {
      if (mask && !mask[k]) continue;
      s += lap[k]; s2 += lap[k] * lap[k]; c++;
    }
    const mean = s / c, sd = Math.sqrt(Math.max(0, s2 / c - mean * mean));
    const HB = 36;
    const hist = new Float64Array(HB);
    let n = 0;
    for (let j = 2; j < W - 2; j++) {
      for (let i = 2; i < W - 2; i++) {
        const k = j * W + i;
        if (mask && !mask[k]) continue;
        if (lap[k] > mean - 2 * sd) continue;
        const dx = lap[k + 1] - lap[k - 1];
        const dz = lap[k + W] - lap[k - W];
        const m = Math.hypot(dx, dz);
        if (m < 1e-9) continue;
        let a = Math.atan2(dx, -dz);
        if (a < 0) a += Math.PI;
        if (a >= Math.PI) a -= Math.PI;
        hist[Math.min(HB - 1, Math.floor((a / Math.PI) * HB))] += m;
        n++;
      }
    }
    let sum = 0;
    for (let b = 0; b < HB; b++) sum += hist[b];
    return {
      pct: Array.from(hist, (v) => +((100 * v) / Math.max(sum, 1e-12)).toFixed(2)),
      n, sd: +sd.toFixed(5),
    };
  };

  const terrainHist = creaseHist(Hf, M, keep);

  // ── PART C: isotropic control, same estimator ───────────────────────────
  // Smoothed white noise: isotropic by construction. Same size, same code.
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const ctrl = new Float32Array(M * M);
  for (let k = 0; k < M * M; k++) ctrl[k] = rnd();
  const tmp = new Float32Array(M * M);
  for (let p = 0; p < 6; p++) {            // blur to give it terrain-like scale
    tmp.set(ctrl);
    for (let j = 1; j < M - 1; j++) {
      for (let i = 1; i < M - 1; i++) {
        const k = j * M + i;
        ctrl[k] = (tmp[k - M - 1] + 2 * tmp[k - M] + tmp[k - M + 1] +
                   2 * tmp[k - 1] + 4 * tmp[k] + 2 * tmp[k + 1] +
                   tmp[k + M - 1] + 2 * tmp[k + M] + tmp[k + M + 1]) * 0.0625;
      }
    }
  }
  const controlHist = creaseHist(ctrl, M, null);

  return { shots, terrainHist, controlHist, M, centre: { x: +cx.toFixed(1), z: +cz.toFixed(1) } };
}, { STATION, HALF, STEP, ROAD_MASK });

for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/flat-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}

const show = (label, h) => {
  const uniform = 100 / 36;
  const peaks = h.pct.map((v, b) => ({ deg: b * 5, v })).sort((a, b) => b.v - a.v).slice(0, 5);
  const top4 = peaks.slice(0, 4).reduce((s, p) => s + p.v, 0);
  console.log(`\n${label}  (samples ${h.n}, laplacian sd ${h.sd})`);
  console.log('  pct: ' + h.pct.map((v) => String(v).padStart(5)).join(''));
  console.log('  top: ' + peaks.map((p) => `${p.deg}deg=${p.v}%`).join('  '));
  console.log(`  energy in top 4 buckets: ${top4.toFixed(1)}%  (isotropic would be ${(4 * uniform).toFixed(1)}%)`);
  console.log(`  peak/uniform: ${(peaks[0].v / uniform).toFixed(2)}x`);
};

console.log(`sampled ${res.M}x${res.M} at ${STEP} m around (${res.centre.x}, ${res.centre.z}), road masked +/-${ROAD_MASK} m`);
show('TERRAIN heightfield', res.terrainHist);
show('CONTROL isotropic field (same estimator)', res.controlHist);
console.log(`\nwrote ${OUT}/flat-baseline.png and ${OUT}/flat-materialFullyFlat.png`);
await browser.close();
