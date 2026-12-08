/**
 * sprintDesign.ts — builds the road data for a sprint (point-to-point) road.
 *
 * The open-path counterpart of `designCircuit` in RoadNetwork.ts. It takes one of
 * the sprint layouts (src/world/sprint.ts), samples the ground along it, and turns
 * the ground into a drivable profile with the same limits the loop uses. Nothing
 * wraps: the start and finish are ends, not neighbours.
 *
 * The limits and the soft pull below are copies of the loop's constants. If they
 * change in RoadNetwork.ts they must change here too.
 */

import { integrateSprint, type SprintElement } from './sprint';
import { gaussianOpen, limitGradeOpen, limitVerticalCurvatureOpen } from './openProfile';

const PROFILE_SIGMA = 240;     // RoadNetwork.ts: PROFILE_SIGMA
const MAX_GRADE = 0.16;        // RoadNetwork.ts: MAX_GRADE
const MAX_VCURV = 0.0016;      // RoadNetwork.ts: MAX_VCURV
const SOFT_CUT_FILL = 18;      // RoadNetwork.ts: SOFT_CUT_FILL
const CUT_FILL_PULL = 0.35;    // RoadNetwork.ts: CUT_FILL_PULL
const ROAD_HALF_WIDTH = 3.9;   // matches the sprint layouts (sprint.ts)

export interface SprintDesign {
  n: number;
  x: Float64Array;   // plan position, centred on the origin
  z: Float64Array;
  y: Float64Array;   // drivable road height
  raw: Float64Array; // ground height under each point
  hw: Float64Array;  // half width
  s: Float64Array;   // distance along the road from the start, metres
  length: number;    // total length, metres
  start: { x: number; z: number };
  finish: { x: number; z: number };
}

export function designSprint(
  elements: readonly SprintElement[],
  sampleHeight: (x: number, z: number) => number,
): SprintDesign {
  const pts = integrateSprint(elements, 8);
  const n = pts.length;
  if (n < 3) throw new Error('sprint road has too few points');

  const x = new Float64Array(n), z = new Float64Array(n), hw = new Float64Array(n), s = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = pts[i].x; z[i] = pts[i].z; hw[i] = ROAD_HALF_WIDTH; s[i] = pts[i].s; }

  // Centre the road on the origin, as the loop does.
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, x[i]); maxX = Math.max(maxX, x[i]);
    minZ = Math.min(minZ, z[i]); maxZ = Math.max(maxZ, z[i]);
  }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  for (let i = 0; i < n; i++) { x[i] -= cx; z[i] -= cz; }

  // Segment lengths (for grade maths). The last point has no segment after it.
  const seglen = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) seglen[i] = Math.max(0.5, Math.hypot(x[i + 1] - x[i], z[i + 1] - z[i]));
  const ds = s[n - 1] / (n - 1);

  // Raw ground, then a low-pass road profile.
  const raw = new Float64Array(n);
  for (let i = 0; i < n; i++) raw[i] = sampleHeight(x[i], z[i]);
  const y = gaussianOpen(raw, PROFILE_SIGMA / ds);

  // Project onto the limits, with the soft pull toward the ground band.
  for (let pass = 0; pass < 40; pass++) {
    for (let i = 0; i < n; i++) {
      const t = Math.min(raw[i] + SOFT_CUT_FILL, Math.max(raw[i] - SOFT_CUT_FILL, y[i]));
      y[i] += (t - y[i]) * CUT_FILL_PULL;
    }
    limitGradeOpen(y, seglen, MAX_GRADE, 400);
    limitVerticalCurvatureOpen(y, ds, MAX_VCURV, 200);
  }
  // Gentle final smooth, then re-establish the hard limits to convergence.
  const ys = gaussianOpen(y, 12 / ds);
  for (let r = 0; r < 4; r++) {
    limitGradeOpen(ys, seglen, MAX_GRADE, 3000);
    limitVerticalCurvatureOpen(ys, ds, MAX_VCURV, 1200);
  }
  limitGradeOpen(ys, seglen, MAX_GRADE, 4000);

  return {
    n, x, z, y: ys, raw, hw, s,
    length: s[n - 1],
    start: { x: x[0], z: z[0] },
    finish: { x: x[n - 1], z: z[n - 1] },
  };
}
