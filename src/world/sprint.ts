/**
 * sprint.ts — open-path (point-to-point) road layouts for Sprint mode.
 *
 * A sprint road has a start line and a finish line and is not a closed loop.
 * Each road is a list of straights and turns. A turn's `angle` is in degrees,
 * positive = left (anticlockwise), negative = right. A straight's `length` is in
 * metres. The path starts at the origin heading north (+y).
 *
 * Nothing here closes the path: the finish is wherever the last element ends.
 * `integrateSprint` turns the list into a plan-view polyline, and
 * `validateSprint` checks it.
 */

export type SprintElement =
  | { kind: 'straight'; length: number }
  | { kind: 'turn'; angle: number; radius: number };

export interface SprintRoad {
  id: string;
  name: string;
  venue: string;
  elements: SprintElement[];
}

export const SPRINT_ROADS: readonly SprintRoad[] = [
  {
    id: 'sion-panvel-highway',
    name: 'Sion-Panvel Highway',
    venue: 'Sion-Panvel',
    elements: [
    { kind: 'turn', angle: 95.2, radius: 168 },
    { kind: 'turn', angle: -55.2, radius: 280 },
    { kind: 'straight', length: 780 },
    { kind: 'turn', angle: 27.9, radius: 514 },
    { kind: 'straight', length: 730 },
    { kind: 'turn', angle: 34.4, radius: 533 },
    { kind: 'straight', length: 2360 },
    ],
  },
  {
    id: 'pune-expressway-ghat',
    name: 'Pune Expressway Ghat',
    venue: 'Pune Expressway',
    elements: [
    { kind: 'straight', length: 1300 },
    { kind: 'turn', angle: 16.5, radius: 866 },
    { kind: 'straight', length: 1060 },
    { kind: 'turn', angle: -17.2, radius: 831 },
    { kind: 'straight', length: 530 },
    { kind: 'turn', angle: 25.5, radius: 831 },
    { kind: 'straight', length: 640 },
    ],
  },
  {
    id: 'atal-setu-interchange',
    name: 'Atal Setu Interchange',
    venue: 'Atal Setu',
    elements: [
    { kind: 'straight', length: 3830 },
    { kind: 'turn', angle: 3.1, radius: 1104 },
    { kind: 'straight', length: 330 },
    { kind: 'straight', length: 390 },
    { kind: 'turn', angle: 1.4, radius: 1239 },
    { kind: 'straight', length: 80 },
    { kind: 'turn', angle: 3.6, radius: 1125 },
    { kind: 'straight', length: 180 },
    ],
  },
  {
    id: 'dwarka-expressway-night',
    name: 'Dwarka Expressway Night',
    venue: 'Dwarka Expressway',
    elements: [
    { kind: 'turn', angle: 2.2, radius: 1037 },
    { kind: 'straight', length: 4240 },
    { kind: 'turn', angle: 15.6, radius: 699 },
    { kind: 'turn', angle: 15.5, radius: 665 },
    { kind: 'straight', length: 120 },
    { kind: 'turn', angle: -13.5, radius: 808 },
    ],
  },
];

export interface SprintPoint { x: number; z: number; heading: number; s: number }

/** Plan-view polyline of a sprint road, one point every `step` metres. */
export function integrateSprint(elements: readonly SprintElement[], step = 8): SprintPoint[] {
  const pts: SprintPoint[] = [{ x: 0, z: 0, heading: 0, s: 0 }];
  let x = 0, z = 0, h = 0, s = 0;
  const DEG = Math.PI / 180;
  for (const e of elements) {
    if (e.kind === 'straight') {
      const n = Math.max(1, Math.round(e.length / step));
      for (let i = 1; i <= n; i++) {
        const d = (e.length / n) * i - (e.length / n) * (i - 1);
        x += Math.sin(h) * d; z += Math.cos(h) * d; s += d;
        pts.push({ x, z, heading: h, s });
      }
    } else {
      const total = Math.abs(e.angle) * DEG * e.radius;
      const n = Math.max(1, Math.round(total / step));
      const dh = (e.angle * DEG) / n;
      const d = total / n;
      for (let i = 0; i < n; i++) {
        h += dh;
        x += Math.sin(h) * d; z += Math.cos(h) * d; s += d;
        pts.push({ x, z, heading: h, s });
      }
    }
  }
  return pts;
}

export interface SprintValidation {
  id: string;
  lengthKm: number;
  finishHeadingDeg: number;
  minSelfDistance: number;
  ok: boolean;
  problems: string[];
}

/**
 * Checks a road: it must have some length, no straight or turn may be shorter than
 * 10 m, no turn may be tighter than 30 m radius, and the path must not touch
 * itself (the closest it comes to itself, away from its own neighbours, must be
 * at least 60 m).
 */
export function validateSprint(road: SprintRoad): SprintValidation {
  const problems: string[] = [];
  for (const e of road.elements) {
    if (e.kind === 'straight' && e.length < 10) problems.push(`straight ${e.length} m too short`);
    if (e.kind === 'turn' && e.radius < 30) problems.push(`turn radius ${e.radius} m too tight`);
  }
  const pts = integrateSprint(road.elements);
  const last = pts[pts.length - 1];
  let minSelf = Infinity;
  const gap = 300; // ignore points within 300 m of each other along the road
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      if (pts[j].s - pts[i].s < gap) continue;
      const d = Math.hypot(pts[i].x - pts[j].x, pts[i].z - pts[j].z);
      if (d < minSelf) minSelf = d;
    }
  }
  if (minSelf < 60) problems.push(`path comes within ${minSelf.toFixed(0)} m of itself`);
  return {
    id: road.id,
    lengthKm: last.s / 1000,
    finishHeadingDeg: (last.heading * 180) / Math.PI,
    minSelfDistance: minSelf,
    ok: problems.length === 0,
    problems,
  };
}
