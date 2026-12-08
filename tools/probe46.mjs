#!/usr/bin/env node
/**
 * Is the crack network Catmull-Rom RINGING from the erosion-grid upsample?
 *
 * buildHeightfield erodes at BASE = RES>>1 and then resamples to RES with
 * `bicubicGrid` (Catmull-Rom). Catmull-Rom has negative lobes, so it OVERSHOOTS
 * at any C1 discontinuity — and the erosion stack manufactures those by
 * construction: thermalErode enforces a hard talus threshold (a kink wherever
 * the limit binds) and hydraulicErode clamps its incision to `maxDrop * 0.55`.
 * probe45's high-pass view shows exactly the expected signature: bundles of
 * tight parallel oscillating fringes hugging edges.
 *
 * THE DISCRIMINATING TEST. The resample maps fine texel i to coarse coordinate
 * gx = i * (BASE-1)/(RES-1) ~= i/2. Where frac(gx) ~ 0, the fine texel lands ON
 * a coarse sample and Catmull-Rom returns it EXACTLY — no overshoot possible.
 * Where frac(gx) ~ 0.5, the kernel is at its most negative and overshoot is
 * maximal. So:
 *
 *   ringing         -> |residual| depends strongly on frac(gx), peaking at 0.5
 *   genuine detail  -> `detailHeight` and `strata` are added AFTER the upsample
 *                      as continuous functions of world position, so they are
 *                      phase-INDEPENDENT and give a flat curve.
 *
 * This bins the 2-4 cell residual by distance-from-a-coarse-sample and reports
 * the curve. It is the same "read the answer rather than infer it" move that
 * found the shader-program bug: the phase is directly measurable.
 *
 *   node tools/probe46.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 800, height: 450 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 120', null, { timeout: 60000 });

const res = await page.evaluate(async () => {
  const ctx = window.__game;
  const terrain = ctx.terrain;
  const H = terrain.heights;
  const D = terrain.dataTex.image.data;
  const RES = terrain.res;
  const BASE = RES >> 1;
  const ratio = (BASE - 1) / (RES - 1);

  // 2-4 cell residual: H minus a 5x5 binomial smooth.
  const S = Float32Array.from(H);
  const T = new Float32Array(RES * RES);
  for (let p = 0; p < 2; p++) {
    T.set(S);
    for (let j = 1; j < RES - 1; j++) {
      const row = j * RES;
      for (let i = 1; i < RES - 1; i++) {
        const k = row + i;
        S[k] = (T[k - RES - 1] + 2 * T[k - RES] + T[k - RES + 1] +
                2 * T[k - 1] + 4 * T[k] + 2 * T[k + 1] +
                T[k + RES - 1] + 2 * T[k + RES] + T[k + RES + 1]) * 0.0625;
      }
    }
  }

  // Bin by phase = distance from the nearest coarse sample, in coarse cells,
  // combined over both axes as the max (overshoot needs only one axis off-node).
  const NB = 10;
  const sum = new Float64Array(NB), cnt = new Float64Array(NB);
  // Also split by slope, since the artifact is reported on steep ground.
  const sumSteep = new Float64Array(NB), cntSteep = new Float64Array(NB);
  const cellM = terrain.cell;

  for (let j = 2; j < RES - 2; j++) {
    const pz = j * ratio;
    const fz = Math.abs(pz - Math.round(pz));       // 0 .. 0.5
    const row = j * RES;
    for (let i = 2; i < RES - 2; i++) {
      const k = row + i;
      if (D[k * 4 + 3] > 8) continue;               // skip the road corridor
      const px = i * ratio;
      const fx = Math.abs(px - Math.round(px));
      const phase = Math.max(fx, fz);               // 0 = on a coarse node
      const b = Math.min(NB - 1, Math.floor((phase / 0.5) * NB));
      const r = Math.abs(H[k] - S[k]);
      sum[b] += r; cnt[b] += 1;
      const gx = (H[k + 1] - H[k - 1]) / (2 * cellM);
      const gz = (H[k + RES] - H[k - RES]) / (2 * cellM);
      if (Math.hypot(gx, gz) > 0.7) { sumSteep[b] += r; cntSteep[b] += 1; }
    }
  }

  const rows = [];
  for (let b = 0; b < NB; b++) {
    rows.push({
      phase: +(((b + 0.5) / NB) * 0.5).toFixed(3),
      all: cnt[b] > 500 ? +(sum[b] / cnt[b]).toFixed(4) : null,
      steep: cntSteep[b] > 500 ? +(sumSteep[b] / cntSteep[b]).toFixed(4) : null,
      n: cnt[b],
    });
  }
  return { rows, RES, BASE, ratio: +ratio.toFixed(6) };
});

console.log(`heightfield ${res.RES}, erosion grid ${res.BASE}, resample ratio ${res.ratio} (~1/2)\n`);
console.log('mean |2-4 cell residual| vs distance from a coarse-grid node');
console.log('phase 0.00 = fine texel sits ON a coarse sample (Catmull-Rom is exact there)');
console.log('phase 0.50 = exactly half way (kernel most negative, overshoot maximal)\n');
console.log('  phase    all(m)   steep(m)      texels   steep bar');
for (const r of res.rows) {
  if (r.all === null) continue;
  const bar = '#'.repeat(Math.round((r.steep ?? 0) * 400));
  console.log(
    `  ${String(r.phase).padStart(5)} ${String(r.all).padStart(9)} ${String(r.steep ?? '-').padStart(10)}` +
    ` ${String(r.n).padStart(11)}   ${bar}`,
  );
}
const ok = res.rows.filter((r) => r.all !== null);
const lo = ok[0], hi = ok[ok.length - 1];
console.log(`\nphase ${lo.phase} -> ${hi.phase}:  all ${lo.all} -> ${hi.all}` +
            `  (x${(hi.all / lo.all).toFixed(2)});  steep ${lo.steep} -> ${hi.steep}` +
            `  (x${(hi.steep / lo.steep).toFixed(2)})`);
console.log('\nA large ratio proves the residual is created BY the interpolation.');
console.log('A ratio near 1.0 means the detail is genuine and added after the upsample.');
writeFileSync(`${OUT}/ringing-phase.json`, JSON.stringify(res, null, 1));
await browser.close();
