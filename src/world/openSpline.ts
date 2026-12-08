/**
 * openSpline.ts — natural cubic spline for a road that starts and ends.
 *
 * The same idea as the loop's PeriodicSpline in RoadNetwork.ts, but open: the
 * knots run from the first point to the last, and the curvature is zero at both
 * ends (the "natural" end condition). The second derivative is continuous at
 * every interior knot, so curvature, and therefore banking, never steps.
 *
 * It exposes the same methods as PeriodicSpline (seg / eval), so the road code
 * can use either. The one difference is that `seg` never wraps: parameters
 * outside [0, period] are clamped to the ends.
 */

export class OpenSpline {
  readonly n: number;             // number of points
  readonly t: Float64Array;       // chord-length knots, length n
  readonly h: Float64Array;       // knot spacing, length n-1
  readonly period: number;        // total arc length of the knots (not periodic)
  private readonly v: Float64Array[] = [];
  private readonly m: Float64Array[] = [];
  private readonly avgH: number;

  constructor(axes: Float64Array[], n: number) {
    if (n < 3) throw new Error('OpenSpline needs at least 3 points');
    this.n = n;
    this.t = new Float64Array(n);
    this.h = new Float64Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      let d2 = 0;
      for (const a of axes) d2 += (a[i + 1] - a[i]) ** 2;
      this.h[i] = Math.max(1e-4, Math.sqrt(d2));
      this.t[i + 1] = this.t[i] + this.h[i];
    }
    this.period = this.t[n - 1];
    this.avgH = this.period / (n - 1);
    for (const a of axes) {
      this.v.push(Float64Array.from(a.subarray(0, n)));
      this.m.push(this.solve(a));
    }
  }

  /** Second derivatives at the knots, with M = 0 at both ends (natural spline). */
  private solve(y: Float64Array): Float64Array {
    const n = this.n, h = this.h;
    const M = new Float64Array(n);
    if (n === 2) return M;
    // Tridiagonal system for interior knots 1..n-2:
    //   h[i-1] M[i-1] + 2(h[i-1]+h[i]) M[i] + h[i] M[i+1] = 6 (slope[i] - slope[i-1])
    const k = n - 2;
    const a = new Float64Array(k), b = new Float64Array(k), c = new Float64Array(k), d = new Float64Array(k);
    for (let r = 0; r < k; r++) {
      const i = r + 1;
      a[r] = h[i - 1];
      b[r] = 2 * (h[i - 1] + h[i]);
      c[r] = h[i];
      d[r] = 6 * ((y[i + 1] - y[i]) / h[i] - (y[i] - y[i - 1]) / h[i - 1]);
    }
    // Thomas algorithm
    for (let r = 1; r < k; r++) {
      const w = a[r] / b[r - 1];
      b[r] -= w * c[r - 1];
      d[r] -= w * d[r - 1];
    }
    const x = new Float64Array(k);
    x[k - 1] = d[k - 1] / b[k - 1];
    for (let r = k - 2; r >= 0; r--) x[r] = (d[r] - c[r] * x[r + 1]) / b[r];
    for (let r = 0; r < k; r++) M[r + 1] = x[r];
    return M;
  }

  /** Knot segment containing parameter `tt`, clamped to the first/last segment. */
  seg(tt: number): number {
    let i = Math.min(this.n - 2, Math.max(0, Math.floor(tt / this.avgH)));
    while (i > 0 && this.t[i] > tt) i--;
    while (i < this.n - 2 && this.t[i + 1] <= tt) i++;
    return i;
  }

  /** Value / first / second derivative of axis `a` at parameter `tt`. */
  eval(a: number, i: number, tt: number, out: Float64Array, o: number): void {
    const h = this.h[i], y = this.v[a], M = this.m[a];
    const B = (tt - this.t[i]) / h, A = 1 - B;
    const h2 = h * h / 6;
    out[o] = A * y[i] + B * y[i + 1] + ((A * A * A - A) * M[i] + (B * B * B - B) * M[i + 1]) * h2;
    out[o + 1] = (y[i + 1] - y[i]) / h + ((1 - 3 * A * A) * M[i] + (3 * B * B - 1) * M[i + 1]) * h / 6;
    out[o + 2] = A * M[i] + B * M[i + 1];
  }
}