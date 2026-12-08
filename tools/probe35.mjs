#!/usr/bin/env node
/**
 * Is the hatch/crack pattern in the TERRAIN GEOMETRY or in the shading?
 *
 * probe34 turned off every texturing term in the material — layer tiling
 * (tiles set to 10 km, i.e. flat), both detail octaves, the macro/meso/mid
 * fields, the height-blend argmax, strata, the cliff layer, the anti-tile warp,
 * triplanar, and the LOD geomorph — and the dark hatch strokes on the hillsides
 * SURVIVED ALL OF THEM. So the pattern is not painted on. This reads the
 * heightfield itself and renders it with no material involved at all.
 *
 * `terrain.sampleHeight` is the same bicubic the vertex shader runs, so what
 * this draws is exactly the surface the GPU displaces to. Three views:
 *
 *   hillshade  — lambert against the shot's sun azimuth. What the eye sees.
 *   laplacian  — 5-point high-pass. Isolates one-cell creases: a carved
 *                drainage network shows as smooth dendritic lines, whereas a
 *                flow-routing artifact shows as straight scratches locked to
 *                the 8 lattice directions (0/45/90/135 degrees).
 *   slopedir   — gradient azimuth binned to 8 sectors, then edge-detected.
 *                If the surface really is quantised onto the D8 directions the
 *                sectors come out as large flat plateaus with hard borders.
 *
 * The orientation histogram at the end is the decisive number: a natural
 * eroded surface has a broad, smooth distribution of crease directions; a
 * lattice artifact spikes at multiples of 45 degrees.
 *
 *   node tools/probe35.mjs            (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });

const STATION = 120;      // framing probe34 found worst
const HALF = 320;         // metres each side of the sample centre
const STEP = 1.0;         // metres per sample

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });

const res = await page.evaluate(async (args) => {
  const { STATION, HALF, STEP } = args;
  const ctx = window.__game;
  const terrain = ctx.terrain;

  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(STATION, smp);
  const cx = smp.position.x, cz = smp.position.z;

  const N = Math.floor((2 * HALF) / STEP);
  const Hf = new Float32Array(N * N);
  for (let j = 0; j < N; j++) {
    const z = cz - HALF + j * STEP;
    for (let i = 0; i < N; i++) {
      Hf[j * N + i] = terrain.sampleHeight(cx - HALF + i * STEP, z);
    }
  }

  // ── derived fields ──────────────────────────────────────────────────────
  const lap = new Float32Array(N * N);
  const ang = new Float32Array(N * N);   // gradient azimuth, radians
  const mag = new Float32Array(N * N);
  for (let j = 1; j < N - 1; j++) {
    for (let i = 1; i < N - 1; i++) {
      const k = j * N + i;
      const hL = Hf[k - 1], hR = Hf[k + 1], hD = Hf[k - N], hU = Hf[k + N];
      lap[k] = (hL + hR + hD + hU - 4 * Hf[k]);
      const gx = (hR - hL) / (2 * STEP), gz = (hU - hD) / (2 * STEP);
      ang[k] = Math.atan2(gz, gx);
      mag[k] = Math.hypot(gx, gz);
    }
  }

  const stats = (a) => {
    let mn = Infinity, mx = -Infinity, s = 0, s2 = 0, c = 0;
    for (let k = 0; k < a.length; k++) {
      const v = a[k];
      if (!isFinite(v)) continue;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      s += v; s2 += v * v; c++;
    }
    return { min: mn, max: mx, mean: s / c, sd: Math.sqrt(s2 / c - (s / c) ** 2) };
  };
  const ls = stats(lap);

  // ── orientation histogram of strong creases ─────────────────────────────
  // For each pixel whose |laplacian| is a strong negative (a crease/incision),
  // record the direction of the crease line, which is perpendicular to the
  // local gradient of the laplacian field. Bin to 5-degree buckets over 180.
  const HB = 36;
  const hist = new Float64Array(HB);
  const thresh = -2.0 * ls.sd;
  let creaseCount = 0;
  for (let j = 2; j < N - 2; j++) {
    for (let i = 2; i < N - 2; i++) {
      const k = j * N + i;
      if (lap[k] > thresh) continue;
      const dx = lap[k + 1] - lap[k - 1];
      const dz = lap[k + N] - lap[k - N];
      const m = Math.hypot(dx, dz);
      if (m < 1e-7) continue;
      // crease runs perpendicular to the laplacian gradient
      let a = Math.atan2(dx, -dz);
      if (a < 0) a += Math.PI;
      if (a >= Math.PI) a -= Math.PI;
      const b = Math.min(HB - 1, Math.floor((a / Math.PI) * HB));
      hist[b] += m;
      creaseCount++;
    }
  }
  let hsum = 0;
  for (let b = 0; b < HB; b++) hsum += hist[b];
  const histPct = Array.from(hist, (v) => +((100 * v) / Math.max(hsum, 1e-9)).toFixed(2));

  // ── images ──────────────────────────────────────────────────────────────
  const cv = document.createElement('canvas');
  cv.width = N; cv.height = N;
  const c2d = cv.getContext('2d');
  const draw = (fill) => {
    const id = c2d.createImageData(N, N);
    fill(id.data);
    c2d.putImageData(id, 0, 0);
    return cv.toDataURL('image/png');
  };

  // Sun from the golden-hour shot: low, from the west.
  const sx = -0.80, sy = 0.28, sz = -0.53;
  const hillshade = draw((d) => {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const k = j * N + i;
        let v = 0;
        if (i > 0 && i < N - 1 && j > 0 && j < N - 1) {
          const gx = (Hf[k + 1] - Hf[k - 1]) / (2 * STEP);
          const gz = (Hf[k + N] - Hf[k - N]) / (2 * STEP);
          const inv = 1 / Math.hypot(gx, gz, 1);
          const nx = -gx * inv, ny = 1 * inv, nz = -gz * inv;
          v = Math.max(0, nx * sx + ny * sy + nz * sz);
        }
        const p = ((N - 1 - j) * N + i) * 4;
        const c = Math.min(255, 30 + v * 300);
        d[p] = d[p + 1] = d[p + 2] = c; d[p + 3] = 255;
      }
    }
  });

  const lapImg = draw((d) => {
    const k95 = 3 * ls.sd;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const v = lap[j * N + i] / Math.max(k95, 1e-9);
        const p = ((N - 1 - j) * N + i) * 4;
        // red = incision (concave), blue = ridge (convex)
        d[p] = Math.min(255, Math.max(0, -v) * 255);
        d[p + 1] = 0;
        d[p + 2] = Math.min(255, Math.max(0, v) * 255);
        d[p + 3] = 255;
      }
    }
  });

  const dirImg = draw((d) => {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const k = j * N + i;
        // bin azimuth to the 8 D8 directions
        const sector = Math.round(((ang[k] + Math.PI) / (2 * Math.PI)) * 8) % 8;
        const p = ((N - 1 - j) * N + i) * 4;
        const hue = sector / 8;
        const r = Math.floor(255 * Math.abs(((hue * 6 + 0) % 6) - 3) - 255);
        const g = Math.floor(255 * (2 - Math.abs(((hue * 6 + 4) % 6) - 3)));
        const b = Math.floor(255 * (2 - Math.abs(((hue * 6 + 2) % 6) - 3)));
        const shade = mag[k] > 0.02 ? 1 : 0.25;
        d[p] = Math.max(0, Math.min(255, r)) * shade;
        d[p + 1] = Math.max(0, Math.min(255, g)) * shade;
        d[p + 2] = Math.max(0, Math.min(255, b)) * shade;
        d[p + 3] = 255;
      }
    }
  });

  return {
    centre: { x: +cx.toFixed(1), z: +cz.toFixed(1) },
    N,
    lapStats: { sd: +ls.sd.toFixed(4), min: +ls.min.toFixed(3), max: +ls.max.toFixed(3) },
    creaseCount,
    histPct,
    hillshade, lapImg, dirImg,
  };
}, { STATION, HALF, STEP });

writeFileSync(`${OUT}/geo-hillshade.png`, Buffer.from(res.hillshade.split(',')[1], 'base64'));
writeFileSync(`${OUT}/geo-laplacian.png`, Buffer.from(res.lapImg.split(',')[1], 'base64'));
writeFileSync(`${OUT}/geo-slopedir.png`, Buffer.from(res.dirImg.split(',')[1], 'base64'));

console.log(`sampled ${res.N}x${res.N} m around (${res.centre.x}, ${res.centre.z}) at ${STEP} m`);
console.log(`laplacian sd ${res.lapStats.sd}  range ${res.lapStats.min}..${res.lapStats.max}`);
console.log(`strong creases: ${res.creaseCount}`);
console.log('\ncrease-orientation histogram (% of crease energy per 5deg bucket):');
console.log('  deg:  ' + Array.from({ length: 36 }, (_, b) => String(b * 5).padStart(5)).join(''));
console.log('  pct:  ' + res.histPct.map((v) => String(v).padStart(5)).join(''));
const peaks = res.histPct
  .map((v, b) => ({ deg: b * 5, v }))
  .sort((a, b) => b.v - a.v)
  .slice(0, 6);
console.log('\ntop crease directions:', peaks.map((p) => `${p.deg}deg=${p.v}%`).join('  '));
const uniform = 100 / 36;
const worst = peaks[0];
console.log(`uniform would be ${uniform.toFixed(2)}% per bucket; strongest is ${(worst.v / uniform).toFixed(2)}x uniform at ${worst.deg}deg`);
console.log(`\nwrote ${OUT}/geo-{hillshade,laplacian,slopedir}.png`);
await browser.close();
