/**
 * openRoadPath.ts — the centreline of a sprint road, sampled by arc length.
 *
 * The open-path counterpart of `RoadPath` in RoadNetwork.ts. Built from a
 * `SprintDesign` (sprintDesign.ts). It answers the same questions the rest of the
 * game asks of the road: where is distance s, which way is it heading, how wide
 * is it, where is the nearest point to a car.
 *
 * Differences from the loop path, all deliberate:
 *  - `wrap(s)` clamps to [0, length] instead of wrapping, because the finish is not
 *    the start.
 *  - The tangent and curvature are one-sided at the two ends.
 *  - Handedness follows core/types.ts: forward = +Z, up = +Y, right = cross(forward, up) = -X
 *    when facing +Z. Curvature is positive when turning right, as RoadSample documents.
 *
 * Not yet here: banking (0 for now), kerbs and run-off, and the surface mesh.
 */

import type { SprintDesign } from './sprintDesign';

export interface PathSample {
  px: number; py: number; pz: number;   // position
  tx: number; ty: number; tz: number;   // unit tangent (direction of travel)
  rx: number; ry: number; rz: number;   // unit right vector
  curvature: number;                    // 1/radius, positive = turning right
  banking: number;                      // radians, 0 until banking is added
  halfWidth: number;                    // metres
  distance: number;                     // metres from the start
}

export interface PathProjection { s: number; lateral: number }

export class OpenRoadPath {
  readonly length: number;
  readonly count: number;
  readonly ds: number;
  private readonly x: Float64Array;
  private readonly y: Float64Array;
  private readonly z: Float64Array;
  private readonly hw: Float64Array;
  private readonly s: Float64Array;
  private readonly tx: Float64Array;
  private readonly tz: Float64Array;
  private readonly cur: Float64Array;

  constructor(design: SprintDesign) {
    this.count = design.n;
    this.length = design.length;
    this.ds = design.length / (design.n - 1);
    this.x = design.x; this.y = design.y; this.z = design.z;
    this.hw = design.hw; this.s = design.s;
    const n = design.n;
    this.tx = new Float64Array(n);
    this.tz = new Float64Array(n);
    this.cur = new Float64Array(n);
    // Tangent from the neighbouring points (one-sided at the two ends).
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
      const dx = this.x[b] - this.x[a], dz = this.z[b] - this.z[a];
      const L = Math.hypot(dx, dz) || 1;
      this.tx[i] = dx / L;
      this.tz[i] = dz / L;
    }
    // Curvature from the change of heading between neighbours. Heading turns
    // left (anticlockwise seen from above) when the tangent rotates towards -X
    // from +Z, so the sign is flipped to match "positive = turning right".
    for (let i = 1; i < n - 1; i++) {
      const cross = this.tz[i - 1] * this.tx[i + 1] - this.tx[i - 1] * this.tz[i + 1];
      const dot = this.tx[i - 1] * this.tx[i + 1] + this.tz[i - 1] * this.tz[i + 1];
      const dTheta = Math.atan2(cross, dot);            // turn across one point
      const span = Math.max(1e-6, this.s[i + 1] - this.s[i - 1]);
      this.cur[i] = -dTheta / span;                     // flip sign: right is positive
    }
    this.cur[0] = this.cur[1];
    this.cur[n - 1] = this.cur[n - 2];
  }

  /** Clamp a distance to the road. Never wraps: the finish is not the start. */
  wrap(s: number): number {
    return Math.min(this.length, Math.max(0, s));
  }

  /** The road at distance `s` (clamped). Writes into `out` and returns it. */
  sample(s: number, out: PathSample): PathSample {
    const sw = this.wrap(s);
    // binary search on the true distances (points are not exactly evenly spaced)
    let lo = 0, hi = this.count - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.s[mid] <= sw) lo = mid; else hi = mid - 1;
    }
    const i = lo;
    const span = this.s[i + 1] - this.s[i];
    const a = span > 0 ? Math.min(1, Math.max(0, (sw - this.s[i]) / span)) : 0;
    const j = i + 1;
    const lerp = (p: Float64Array) => p[i] + (p[j] - p[i]) * a;
    out.px = lerp(this.x); out.py = lerp(this.y); out.pz = lerp(this.z);
    const tx = lerp(this.tx), tz = lerp(this.tz);
    const tl = Math.hypot(tx, tz) || 1;
    out.tx = tx / tl; out.ty = 0; out.tz = tz / tl;
    // Forward = (tx, 0, tz); up = (0,1,0); right = cross(forward, up) = (-fz, 0, fx).
    out.rx = -out.tz; out.ry = 0; out.rz = out.tx;
    out.curvature = lerp(this.cur);
    out.banking = 0;
    out.halfWidth = lerp(this.hw);
    out.distance = sw;
    return out;
  }

  /** Nearest point on the road to (x, z), and the signed lateral offset (+ = right). */
  project(x: number, z: number): PathProjection {
    let best = Infinity, bestS = 0, bestLat = 0;
    for (let i = 0; i < this.count - 1; i++) {
      const ax = this.x[i], az = this.z[i];
      const bx = this.x[i + 1], bz = this.z[i + 1];
      const vx = bx - ax, vz = bz - az;
      const L2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((x - ax) * vx + (z - az) * vz) / L2));
      const px = ax + vx * t, pz = az + vz * t;
      const d2 = (x - px) ** 2 + (z - pz) ** 2;
      if (d2 < best) {
        best = d2;
        bestS = this.s[i] + (this.s[i + 1] - this.s[i]) * t;
        // lateral: component along right vector (-tz, tx) of the segment direction
        const L = Math.sqrt(L2);
        const rx = -vz / L, rz = vx / L;
        bestLat = (x - px) * rx + (z - pz) * rz;
      }
    }
    return { s: bestS, lateral: bestLat };
  }
}
