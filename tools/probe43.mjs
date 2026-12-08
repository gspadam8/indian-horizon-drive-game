#!/usr/bin/env node
/**
 * Unit test for the suspected root cause of the "cracked mountain": the
 * 4-neighbour thermal-erosion stencil in Terrain.thermalErode.
 *
 * The pass enforces a maximum height drop of `talus = 0.95 * cell` to each of
 * the FOUR axis neighbours and never looks at the diagonals. The diagonal
 * spacing is sqrt(2) * cell, so along a diagonal the surface can legally fall
 * by two axis steps (2 * 0.95 * cell) over sqrt(2) * cell — an effective slope
 * limit of 1.34 against 0.95 on the axes, i.e. 53 deg vs 44 deg. The angle of
 * repose therefore is not a cone but a SQUARE PYRAMID, and a landscape relaxed
 * against a square repose surface breaks into rectilinear facets separated by
 * sharp creases. That is the "cracked / quilted / reptile-scale" network.
 *
 * This runs the shipped stencil and a distance-correct 8-neighbour version on
 * the SAME synthetic rough surface and measures, with no rendering involved:
 *
 *   isotropy  — max sustained slope along the axes vs along the diagonals.
 *               Shipped should show a large gap; fixed should be ~1.0.
 *   creases   — orientation histogram of sharp concave creases. Shipped should
 *               spike at 0/45/90/135 deg; fixed should be broad.
 *   roughness — laplacian sd, i.e. how much texel-scale structure was added.
 *
 * A control on the UNERODED input is included so the estimator's own bias is
 * visible, because a test that spikes on isotropic input would prove nothing.
 *
 *   node tools/probe43.mjs        (no dev server needed)
 */

const RES = 512;
const CELL = 3.9;          // the erosion grid's cell size in the real bake
const TALUS_K = 0.95;

// ── deterministic value-noise surface, isotropic by construction ──────────
function makeSurface(res, seed) {
  let s = seed >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const H = new Float32Array(res * res);
  // Sum of a few smoothed random octaves. The amplitude must put raw slopes
  // WELL ABOVE the talus limit or the pass never fires and the test is inert —
  // at amp 90 the surface already sat under 0.95 and all three columns matched.
  for (let oct = 0, amp = 520, step = 64; oct < 5; oct++, amp *= 0.5, step = Math.max(2, step >> 1)) {
    const gw = Math.ceil(res / step) + 2;
    const g = new Float32Array(gw * gw);
    for (let k = 0; k < gw * gw; k++) g[k] = rnd();
    for (let j = 0; j < res; j++) {
      const fy = j / step, jy = Math.floor(fy), ty = fy - jy;
      const sy = ty * ty * (3 - 2 * ty);
      for (let i = 0; i < res; i++) {
        const fx = i / step, ix = Math.floor(fx), tx = fx - ix;
        const sx = tx * tx * (3 - 2 * tx);
        const a = g[jy * gw + ix], b = g[jy * gw + ix + 1];
        const c = g[(jy + 1) * gw + ix], d = g[(jy + 1) * gw + ix + 1];
        H[j * res + i] += (a + (b - a) * sx + (c - a + (d - c - b + a) * sx) * sy) * amp;
      }
    }
  }
  return H;
}

// ── the shipped pass, copied verbatim from src/world/Terrain.ts ───────────
function thermalShipped(H, res, cell, iters) {
  const n = res * res;
  const delta = new Float32Array(n);
  const talus = TALUS_K * cell;
  for (let it = 0; it < iters; it++) {
    delta.fill(0);
    for (let j = 1; j < res - 1; j++) {
      const row = j * res;
      for (let i = 1; i < res - 1; i++) {
        const k = row + i;
        const h = H[k];
        const e0 = h - H[k - 1] - talus, e1 = h - H[k + 1] - talus;
        const e2 = h - H[k - res] - talus, e3 = h - H[k + res] - talus;
        const a0 = e0 > 0 ? e0 : 0, a1 = e1 > 0 ? e1 : 0;
        const a2 = e2 > 0 ? e2 : 0, a3 = e3 > 0 ? e3 : 0;
        const sum = a0 + a1 + a2 + a3;
        if (sum <= 0) continue;
        const move = sum * 0.18;
        const s = move / sum;
        delta[k] -= move;
        if (a0 > 0) delta[k - 1] += a0 * s;
        if (a1 > 0) delta[k + 1] += a1 * s;
        if (a2 > 0) delta[k - res] += a2 * s;
        if (a3 > 0) delta[k + res] += a3 * s;
      }
    }
    for (let k = 0; k < n; k++) H[k] += delta[k];
  }
}

// ── distance-correct 8-neighbour version ─────────────────────────────────
function thermalFixed(H, res, cell, iters) {
  const n = res * res;
  const delta = new Float32Array(n);
  const OX = [1, -1, 0, 0, 1, 1, -1, -1];
  const OZ = [0, 0, 1, -1, 1, -1, 1, -1];
  const off = new Int32Array(8);
  const tal = new Float64Array(8);
  for (let d = 0; d < 8; d++) {
    off[d] = OZ[d] * res + OX[d];
    tal[d] = TALUS_K * cell * (d < 4 ? 1 : Math.SQRT2);
  }
  const a = new Float64Array(8);
  for (let it = 0; it < iters; it++) {
    delta.fill(0);
    for (let j = 1; j < res - 1; j++) {
      const row = j * res;
      for (let i = 1; i < res - 1; i++) {
        const k = row + i;
        const h = H[k];
        let sum = 0, mx = 0;
        for (let d = 0; d < 8; d++) {
          const e = h - H[k + off[d]] - tal[d];
          const v = e > 0 ? e : 0;
          a[d] = v;
          sum += v;
          if (v > mx) mx = v;
        }
        if (sum <= 0) continue;
        // Move at most half the LARGEST excess: bounded by the steepest single
        // pair, so a cell with many downhill neighbours cannot over-relax and
        // oscillate the way a sum-scaled step does.
        const move = mx * 0.5;
        const s = move / sum;
        delta[k] -= move;
        for (let d = 0; d < 8; d++) if (a[d] > 0) delta[k + off[d]] += a[d] * s;
      }
    }
    for (let k = 0; k < n; k++) H[k] += delta[k];
  }
}

// ── measurements ─────────────────────────────────────────────────────────
/** 99.5th-percentile slope along axis vs diagonal directions. */
function isotropy(H, res, cell) {
  const ax = [], di = [];
  for (let j = 1; j < res - 1; j++) {
    for (let i = 1; i < res - 1; i++) {
      const k = j * res + i, h = H[k];
      ax.push(Math.abs(h - H[k + 1]) / cell, Math.abs(h - H[k + res]) / cell);
      di.push(Math.abs(h - H[k + res + 1]) / (cell * Math.SQRT2),
              Math.abs(h - H[k + res - 1]) / (cell * Math.SQRT2));
    }
  }
  const q = (arr, p) => { arr.sort((a, b) => a - b); return arr[Math.floor(arr.length * p)]; };
  const a = q(ax, 0.995), d = q(di, 0.995);
  return { axis: +a.toFixed(4), diag: +d.toFixed(4), ratio: +(d / a).toFixed(3) };
}

function creaseHist(H, res) {
  const lap = new Float32Array(res * res);
  for (let j = 1; j < res - 1; j++) {
    for (let i = 1; i < res - 1; i++) {
      const k = j * res + i;
      lap[k] = H[k - 1] + H[k + 1] + H[k - res] + H[k + res] - 4 * H[k];
    }
  }
  let s = 0, s2 = 0, n = 0;
  for (let k = 0; k < lap.length; k++) { s += lap[k]; s2 += lap[k] * lap[k]; n++; }
  const mean = s / n, sd = Math.sqrt(Math.max(0, s2 / n - mean * mean));
  const HB = 36;
  const hist = new Float64Array(HB);
  for (let j = 2; j < res - 2; j++) {
    for (let i = 2; i < res - 2; i++) {
      const k = j * res + i;
      if (lap[k] > mean - 2 * sd) continue;
      const dx = lap[k + 1] - lap[k - 1];
      const dz = lap[k + res] - lap[k - res];
      const m = Math.hypot(dx, dz);
      if (m < 1e-9) continue;
      let ang = Math.atan2(dx, -dz);
      if (ang < 0) ang += Math.PI;
      if (ang >= Math.PI) ang -= Math.PI;
      hist[Math.min(HB - 1, Math.floor((ang / Math.PI) * HB))] += m;
    }
  }
  let sum = 0;
  for (let b = 0; b < HB; b++) sum += hist[b];
  const pct = Array.from(hist, (v) => (100 * v) / Math.max(sum, 1e-12));
  // energy landing in the four lattice directions (0, 45, 90, 135 +-5deg)
  const latticeBuckets = [0, 1, 35, 8, 9, 10, 17, 18, 19, 26, 27, 28];
  const lattice = latticeBuckets.reduce((t, b) => t + pct[b], 0);
  return { sd: +sd.toFixed(4), pct: pct.map((v) => +v.toFixed(2)), latticePct: +lattice.toFixed(1) };
}

// ── run ──────────────────────────────────────────────────────────────────
const base = makeSurface(RES, 1337);
const ctrl = Float32Array.from(base);
const shipped = Float32Array.from(base);
const fixed = Float32Array.from(base);

const ITERS = 30;
thermalShipped(shipped, RES, CELL, ITERS);
thermalFixed(fixed, RES, CELL, ITERS);

const rows = [
  ['CONTROL (uneroded)', ctrl],
  ['SHIPPED 4-neighbour', shipped],
  ['FIXED 8-neighbour', fixed],
];

console.log(`thermal erosion stencil test — ${RES}x${RES}, cell ${CELL} m, talus k ${TALUS_K}, ${ITERS} iterations\n`);
console.log('                        axisSlope  diagSlope   diag/axis   lapSD   latticeEnergy%');
for (const [name, F] of rows) {
  const iso = isotropy(F, RES, CELL);
  const cr = creaseHist(F, RES);
  console.log(
    `  ${name.padEnd(22)} ${String(iso.axis).padStart(8)} ${String(iso.diag).padStart(10)}` +
    ` ${String(iso.ratio).padStart(11)} ${String(cr.sd).padStart(8)} ${String(cr.latticePct).padStart(12)}`,
  );
}
console.log('\ndiag/axis is the tell: 1.00 means the angle of repose is a cone.');
console.log('A value near sqrt(2)=1.41 means it is a square pyramid, which is what');
console.log('facets a hillside into rectilinear cells with sharp creases between them.');
console.log('latticeEnergy% is the share of crease energy within +-5deg of 0/45/90/135;');
console.log('isotropic would be 33.3% (12 of 36 buckets).');
