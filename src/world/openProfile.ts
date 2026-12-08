/**
 * openProfile.ts — height smoothing for a road that is NOT a loop.
 *
 * RoadNetwork's closed-loop helpers wrap indices (`i+1 mod n`), so the first and
 * last points are treated as neighbours. A sprint road starts and ends in
 * different places, so these versions treat the two ends as ends: nothing wraps,
 * and the outermost points only see the neighbours they really have.
 *
 * The limits are the same ones the loop uses (see RoadNetwork.ts): MAX_GRADE 0.16
 * and MAX_VCURV 0.0016.
 */

/** Gaussian-like smoothing with the ends held flat (edge samples repeated). */
export function gaussianOpen(src: Float64Array, sigma: number): Float64Array {
  const n = src.length;
  let a = Float64Array.from(src);
  let b = new Float64Array(n);
  if (sigma < 0.4 || n < 3) return a;
  const r = Math.max(1, Math.round((sigma * 1.5) / Math.sqrt(3)));
  const at = (i: number) => a[Math.min(n - 1, Math.max(0, i))];
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += at(i + k);
      b[i] = sum / (2 * r + 1);
    }
    const t = a; a = b; b = t;
  }
  return a;
}

/** Caps the grade between neighbouring samples, without wrapping. */
export function limitGradeOpen(y: Float64Array, seglen: Float64Array, g: number, passes: number): void {
  const n = y.length;
  for (let p = 0; p < passes; p++) {
    let worst = 0;
    for (let i = 0; i < n - 1; i++) {
      const d = y[i + 1] - y[i], L = seglen[i];
      const excess = Math.abs(d) - g * L;
      if (excess > 0) {
        const fix = Math.sign(d) * excess * 0.5;
        y[i + 1] -= fix; y[i] += fix;
        if (excess > worst) worst = excess;
      }
    }
    if (worst < 1e-4) break;
  }
}

/** Caps the change in grade (second difference), without wrapping. */
export function limitVerticalCurvatureOpen(y: Float64Array, ds: number, kMax: number, passes: number): void {
  const n = y.length;
  const lim = kMax * ds * ds;
  for (let p = 0; p < passes; p++) {
    let worst = 0;
    for (let i = 1; i < n - 1; i++) {
      const d2 = y[i - 1] - 2 * y[i] + y[i + 1];
      const excess = Math.abs(d2) - lim;
      if (excess > 0) {
        y[i] += Math.sign(d2) * excess * 0.5;
        if (excess > worst) worst = excess;
      }
    }
    if (worst < 1e-5) break;
  }
}

/**
 * Turns raw ground heights along an open road into a drivable profile: smooth the
 * ground, then hold the grade and vertical curvature inside the limits.
 * Mirrors the loop pipeline's steps, minus the periodic wrapping.
 */
export function smoothOpenProfile(
  raw: Float64Array,
  seglen: Float64Array,
  opts: { sigma: number; ds: number; maxGrade: number; maxVcurv: number },
): Float64Array {
  const y = gaussianOpen(raw, opts.sigma);
  for (let pass = 0; pass < 40; pass++) {
    limitGradeOpen(y, seglen, opts.maxGrade, 400);
    limitVerticalCurvatureOpen(y, opts.ds, opts.maxVcurv, 200);
  }
  const ys = gaussianOpen(y, 12 / opts.ds);
  for (let r = 0; r < 4; r++) {
    limitGradeOpen(ys, seglen, opts.maxGrade, 3000);
    limitVerticalCurvatureOpen(ys, opts.ds, opts.maxVcurv, 1200);
  }
  limitGradeOpen(ys, seglen, opts.maxGrade, 4000);
  return ys;
}
