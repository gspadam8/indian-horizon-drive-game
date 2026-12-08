#!/usr/bin/env node
/**
 * Is the crack network the sedimentary bedding `strata()` carves, aliased
 * against the heightfield grid?
 *
 * strata() is gated to slopes tan 0.66-1.35 (33-53 deg) and adds
 *   prof = fbm(bc*1.7) * 2.2 + fbm(bc*4.3) * 0.8,  bc = h*0.045 + warps
 * scaled by 1.15, i.e. up to about +-1.7 m of relief. The SECOND term has a
 * period of 1/(0.045*4.3) = 5.2 m of ALTITUDE. Climbing a face of slope s, one
 * 1.954 m heightfield cell gains 1.954*s metres of altitude, so the bed period
 * measured in CELLS is 5.2/(1.954*s):
 *
 *      slope tan   deg    cells per bed
 *        0.66      33.4       4.0
 *        1.00      45.0       2.7
 *        1.35      53.5       2.0   <-- exactly Nyquist
 *
 * So at the steep end of its own gate the bedding is sampled at two points per
 * cycle and must alias into a ragged, cell-like pattern rather than clean
 * benches. This tests the falsifiable consequence: bedding-band relief should
 * be present ONLY inside the gate and should peak at the steep end.
 *
 * Method: bin every heightfield texel by slope, and inside each bin measure the
 * residual relief left after removing a smooth (5x5 binomial) version of the
 * surface — i.e. the structure living at 2-4 cell wavelengths, which is exactly
 * where both the bedding and the artifact sit. A term gated on slope shows up
 * as a step in this curve at the gate edges; anything ungated (noise, erosion,
 * quantisation) is flat or monotonic across the whole slope range.
 *
 *   node tools/probe44.mjs        (dev server on :5199)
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
  const RES = terrain.res;
  const cell = terrain.cell;

  // Smooth copy: 5x5 binomial, two passes of 3x3. Residual = H - smooth holds
  // the 2-4 cell band.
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

  // Bin by slope.
  const NB = 22;
  const loT = 0, hiT = 2.2;
  const sum = new Float64Array(NB), cnt = new Float64Array(NB);
  const sumAbs = new Float64Array(NB);
  for (let j = 2; j < RES - 2; j++) {
    const row = j * RES;
    for (let i = 2; i < RES - 2; i++) {
      const k = row + i;
      const gx = (H[k + 1] - H[k - 1]) / (2 * cell);
      const gz = (H[k + RES] - H[k - RES]) / (2 * cell);
      const tanS = Math.hypot(gx, gz);
      if (!(tanS >= loT && tanS < hiT)) continue;
      const b = Math.min(NB - 1, Math.floor(((tanS - loT) / (hiT - loT)) * NB));
      const r = H[k] - S[k];
      sum[b] += r * r;
      sumAbs[b] += Math.abs(r);
      cnt[b] += 1;
    }
  }
  const rows = [];
  for (let b = 0; b < NB; b++) {
    const tanMid = loT + ((b + 0.5) / NB) * (hiT - loT);
    rows.push({
      tan: +tanMid.toFixed(2),
      deg: +((Math.atan(tanMid) * 180) / Math.PI).toFixed(1),
      n: cnt[b],
      rms: cnt[b] > 200 ? +Math.sqrt(sum[b] / cnt[b]).toFixed(3) : null,
      mad: cnt[b] > 200 ? +(sumAbs[b] / cnt[b]).toFixed(3) : null,
      cellsPerBed: +(5.2 / (cell * tanMid)).toFixed(2),
    });
  }
  return { rows, cell: +cell.toFixed(3), res: RES };
});

console.log(`heightfield ${res.res}^2, cell ${res.cell} m`);
console.log('residual relief in the 2-4 cell band, binned by slope');
console.log('(strata gate is tan 0.66-1.35; Nyquist for its 5.2 m bed is 2.0 cells)\n');
console.log('   tan    deg      texels   rms(m)   mad(m)  cells/bed   gate');
for (const r of res.rows) {
  if (r.rms === null) continue;
  const inGate = r.tan >= 0.66 && r.tan <= 1.35;
  const bar = '#'.repeat(Math.round(r.rms * 60));
  console.log(
    `  ${String(r.tan).padStart(5)} ${String(r.deg).padStart(6)} ${String(r.n).padStart(11)}` +
    ` ${String(r.rms).padStart(8)} ${String(r.mad).padStart(8)} ${String(r.cellsPerBed).padStart(10)}` +
    `   ${inGate ? 'IN ' : '   '} ${bar}`,
  );
}
const inG = res.rows.filter((r) => r.rms !== null && r.tan >= 0.66 && r.tan <= 1.35);
const outLo = res.rows.filter((r) => r.rms !== null && r.tan < 0.66);
const outHi = res.rows.filter((r) => r.rms !== null && r.tan > 1.35);
const avg = (a) => (a.length ? a.reduce((s, r) => s + r.rms, 0) / a.length : 0);
console.log(`\nmean residual rms  below gate ${avg(outLo).toFixed(3)} m` +
            `   INSIDE gate ${avg(inG).toFixed(3)} m   above gate ${avg(outHi).toFixed(3)} m`);
writeFileSync(`${OUT}/strata-slope-bins.json`, JSON.stringify(res, null, 1));
await browser.close();
