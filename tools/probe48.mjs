#!/usr/bin/env node
/**
 * Confirm `outcrop()` as the source of the "cracked mountain" network.
 *
 * outcrop(x, z, slope) is added to the heightfield at FULL resolution, after
 * the upsample, and only where the coarse slope exceeds 0.6:
 *
 *     g   = smoothstep( 0.60, 1.00, slope )            <-- hard slope gate
 *     sel = smoothstep( 0.52, 0.80, fbm2( x*0.0045, ... ) )   ~220 m patches
 *     blk = smoothstep( 0.38, 0.66, ridge2( x*0.028, ... ) )  ~36 m and ~18 m
 *     return blk * sel * g * 4.2                       <-- up to 4.2 m
 *
 * RIDGED noise is a crease generator by construction (it folds the field about
 * zero, so its level sets are sharp veins rather than smooth blobs), and
 * putting a smoothstep across it hardens those veins into blocks with abrupt
 * shoulders. At 4.2 m of amplitude on an 18-36 m wavelength that is a large,
 * sharp, vein-shaped perturbation over every steep face — which is what reads
 * as cracked glaze / reptile scales / quilting.
 *
 * probe44 looked for a slope gate and found none, but it high-passed at 2-4
 * cells (4-8 m) — the wrong band entirely for an 18-36 m feature. This
 * measures the 15-45 m band, which is where outcrop actually lives, and bins
 * it by the same slope the gate tests.
 *
 * PREDICTION, falsifiable: relief in this band must show a STEP at slope 0.60
 * and keep climbing to 1.00, because that is literally `smoothstep(0.60,1.00)`.
 * Terrain relief unrelated to the gate rises smoothly and has no knee there.
 * A control band (60-120 m, well above outcrop) is measured alongside: it
 * should show NO such knee, which distinguishes a real gate from the general
 * tendency of steep ground to be rougher.
 *
 *   node tools/probe48.mjs        (dev server on :5199)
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
  const cell = terrain.cell;

  // Two box-blur ladders give two band-pass views without an FFT.
  const blur = (srcArr, passes, radius) => {
    let a = Float32Array.from(srcArr);
    const t = new Float32Array(RES * RES);
    for (let p = 0; p < passes; p++) {
      // horizontal
      for (let j = 0; j < RES; j++) {
        const row = j * RES;
        let acc = 0;
        for (let i = -radius; i <= radius; i++) acc += a[row + Math.max(0, Math.min(RES - 1, i))];
        const inv = 1 / (2 * radius + 1);
        for (let i = 0; i < RES; i++) {
          t[row + i] = acc * inv;
          const add = row + Math.min(RES - 1, i + radius + 1);
          const sub = row + Math.max(0, i - radius);
          acc += a[add] - a[sub];
        }
      }
      // vertical
      for (let i = 0; i < RES; i++) {
        let acc = 0;
        for (let j = -radius; j <= radius; j++) acc += t[Math.max(0, Math.min(RES - 1, j)) * RES + i];
        const inv = 1 / (2 * radius + 1);
        for (let j = 0; j < RES; j++) {
          a[j * RES + i] = acc * inv;
          const add = Math.min(RES - 1, j + radius + 1) * RES + i;
          const sub = Math.max(0, j - radius) * RES + i;
          acc += t[add] - t[sub];
        }
      }
    }
    return a;
  };

  // 15-45 m band: blur radius 4 texels (~8 m) minus radius 12 (~23 m)
  const b4 = blur(H, 2, 4);
  const b12 = blur(H, 2, 12);
  // 60-120 m control band: radius 16 minus radius 32
  const b16 = blur(H, 2, 16);
  const b32 = blur(H, 2, 32);

  const NB = 20, loT = 0.1, hiT = 1.5;
  const sO = new Float64Array(NB), sC = new Float64Array(NB), cN = new Float64Array(NB);
  for (let j = 2; j < RES - 2; j++) {
    const row = j * RES;
    for (let i = 2; i < RES - 2; i++) {
      const k = row + i;
      if (D[k * 4 + 3] > 8) continue;                     // skip road corridor
      const gx = (H[k + 1] - H[k - 1]) / (2 * cell);
      const gz = (H[k + RES] - H[k - RES]) / (2 * cell);
      const tanS = Math.hypot(gx, gz);
      if (!(tanS >= loT && tanS < hiT)) continue;
      const b = Math.min(NB - 1, Math.floor(((tanS - loT) / (hiT - loT)) * NB));
      sO[b] += Math.abs(b4[k] - b12[k]);
      sC[b] += Math.abs(b16[k] - b32[k]);
      cN[b] += 1;
    }
  }
  const rows = [];
  for (let b = 0; b < NB; b++) {
    if (cN[b] < 400) continue;
    const tan = loT + ((b + 0.5) / NB) * (hiT - loT);
    rows.push({
      tan: +tan.toFixed(3),
      deg: +((Math.atan(tan) * 180) / Math.PI).toFixed(1),
      band15_45: +(sO[b] / cN[b]).toFixed(4),
      control60_120: +(sC[b] / cN[b]).toFixed(4),
      n: cN[b],
    });
  }
  return { rows, cell: +cell.toFixed(3) };
});

console.log('mean |relief| by slope, corridor excluded\n');
console.log('outcrop gate is smoothstep(0.60, 1.00) on slope; strata is smoothstep(0.66, 1.35)\n');
console.log('    tan    deg    15-45m band   60-120m control     texels   15-45m bar');
for (const r of res.rows) {
  const bar = '#'.repeat(Math.round(r.band15_45 * 30));
  const gate = r.tan >= 0.6 ? ' <-' : '   ';
  console.log(
    `  ${String(r.tan).padStart(5)} ${String(r.deg).padStart(6)} ${String(r.band15_45).padStart(13)}` +
    ` ${String(r.control60_120).padStart(17)} ${String(r.n).padStart(10)}${gate} ${bar}`,
  );
}
// Normalise each band by its own value at the gate to compare their shapes.
const at = (t) => res.rows.reduce((best, r) => (Math.abs(r.tan - t) < Math.abs(best.tan - t) ? r : best), res.rows[0]);
const below = at(0.45), gate = at(0.65), above = at(0.95);
const ratio = (a, b, key) => +(b[key] / a[key]).toFixed(2);
console.log(`\n              tan 0.45 -> 0.65     tan 0.65 -> 0.95`);
console.log(`  15-45 m      x${ratio(below, gate, 'band15_45')}                 x${ratio(gate, above, 'band15_45')}`);
console.log(`  60-120 m     x${ratio(below, gate, 'control60_120')}                 x${ratio(gate, above, 'control60_120')}`);
console.log('\nIf the 15-45 m band climbs much faster than the control across the gate,');
console.log('a slope-gated term of that wavelength is being added — i.e. outcrop/strata.');
writeFileSync(`${OUT}/outcrop-slope-bins.json`, JSON.stringify(res, null, 1));
await browser.close();
