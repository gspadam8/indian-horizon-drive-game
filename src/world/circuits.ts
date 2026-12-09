/**
 * circuits.ts — the circuit SCHEMA, the authored LAYOUTS, and the selection.
 *
 * Four Indian road venues, each a layout built on the element schema below.
 * Layouts are authored data: `integrateLayout` turns the element list into a
 * plan-view polyline and `layoutClosure` solves the two `free` straights so the
 * lap closes exactly. The schema is pure maths with no Three.js dependency and
 * this module has zero imports (see the note on `VENUE_ROAD`).
 *
 * The limits a layout must respect are checked by `validateCircuit()` at module
 * load: heading closure (Σangle = ±360), exactly two free straights, conditioned
 * closure solve, minimum solved straight length, spiral fits its arc, crest
 * amplitude within the vertical-curvature ceiling, and the plan fitting inside
 * the far-field wall.
 */

// ───────────────────────────────────────────────── local maths
//
// Copies of core/types.ts's helpers, verbatim. See the header for why this
// module must not import anything.

const DEG = Math.PI / 180;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

// ───────────────────────────────────────────────── the element schema

export interface Element {
  name: string;
  /** Straight length, metres (before SCALE). Mutually exclusive with `angle`. */
  straight?: number;
  /**
   * Signed turn angle in degrees, as a HEADING increment: it is added straight
   * onto θ = atan2(x', z') by `integrateLayout`.
   *
   * Heading increases from +Z toward +X, and +X is the driver's LEFT (see the
   * HANDEDNESS block at the top of RoadNetwork.ts), so a POSITIVE `angle` is a
   * turn to the driver's LEFT and produces a NEGATIVE `curvature`.
   */
  angle?: number;
  /** Turn radius, metres (before SCALE). */
  radius?: number;
  /** Clothoid transition length at each end of the turn, metres (before SCALE). */
  spiral?: number;
  /**
   * Tarmac half-width reached at the END of this element, metres. 3.2…5.1.
   *
   * TWO REGISTERS LIVE IN THIS FIELD NOW, and a new layout should pick one
   * rather than land between them.
   *
   * The two Ashcombe layouts are *rural two-lane* numbers: a 3.2 m lane plus a
   * 0.3 m edge strip gives a 6.4–7.0 m carriageway through the technical
   * sections and 8.5 m on the start/finish straight (a deliberate pit-apron
   * width, not the default). Thornbury and Marchbank are *Grand Prix* numbers —
   * 4.5–5.1, i.e. a 9.0–10.2 m carriageway — because a circuit whose whole
   * argument is side-by-side braking has to have room for two cars to be side
   * by side, and 4.3 car-widths is not it.
   *
   * Hard-capped by MAX_HALF_WIDTH in RoadNetwork.ts. That ceiling rose from
   * 4.30 to 5.10 for the Grand Prix layouts; read the docstring there before
   * touching it, including the proof that the change cannot move either older
   * circuit by a millimetre.
   */
  hw?: number;
  /** Authored elevation change across the element, metres. */
  rise?: number;
  /** Raised-cosine crest peaking at the element midpoint, metres. */
  crest?: number;
  /** Length of that crest bump, metres. Shorter = blinder — but see limit 6. */
  crestLen?: number;
  /** The closure solver is allowed to adjust this straight's length. */
  free?: boolean;
}

/** Global size multiplier applied to all authored lengths and radii. */
export const SCALE = 1.42;
/** Spacing of the design polyline / spline control points, metres. */
export const DESIGN_DS = 8;

/**
 * Curvature profile of one turn element: smoothstep clothoid in, hold, out.
 *
 * The two ramps each deliver exactly half of kMax·spiral (∫₀¹ 3t²−2t³ dt = ½),
 * so the element's total heading change is kMax·(len − spiral) = kMax·R·|A| = A
 * EXACTLY, with no quadrature error. That exactness is what lets limit 1 be an
 * equality rather than a tolerance — and why limit 5 matters: if spiral > arc
 * the ramp-in test wins on the whole element and the identity breaks.
 */
export function turnCurvature(u: number, len: number, spiral: number, kMax: number): number {
  if (spiral <= 0) return kMax;
  if (u < spiral) return kMax * smoothstep(0, 1, u / spiral);
  if (u > len - spiral) return kMax * smoothstep(0, 1, (len - u) / spiral);
  return kMax;
}

export interface IntegrateOut {
  x: number[];
  z: number[];
  hw: number[];
  /** authored elevation increment per sample, metres */
  dy: number[];
  /** where the lap ends up — should be (0,0) with heading ±2π */
  end: { x: number; z: number; heading: number };
  /** unit direction of each free straight */
  freeDir: { x: number; z: number }[];
}

/** Integrate the element schema into a plan-view polyline. */
export function integrateLayout(circuit: Element[], freeLen: number[], collect: boolean): IntegrateOut {
  const out: IntegrateOut = {
    x: [], z: [], hw: [], dy: [],
    end: { x: 0, z: 0, heading: 0 },
    freeDir: [],
  };
  let x = 0, z = 0, heading = 0;
  let hwPrev = circuit[circuit.length - 1].hw ?? 8;
  let freeIdx = 0;

  for (const e of circuit) {
    const isTurn = e.angle !== undefined;
    const A = (e.angle ?? 0) * DEG;
    const R = (e.radius ?? 0) * SCALE;
    const spiral = (e.spiral ?? 0) * SCALE;
    let len: number;
    let kMax = 0;
    if (isTurn) {
      // total heading = kMax * (arc + spiral), so len = R|A| + spiral
      len = R * Math.abs(A) + spiral;
      kMax = Math.sign(A) / R;
    } else {
      len = (e.free ? freeLen[freeIdx] : (e.straight ?? 0) * SCALE);
    }
    if (e.free && !isTurn) {
      out.freeDir.push({ x: Math.sin(heading), z: Math.cos(heading) });
      freeIdx++;
    }

    const steps = Math.max(1, Math.round(len / DESIGN_DS));
    const du = len / steps;
    const hwTarget = e.hw ?? hwPrev;
    const crest = e.crest ?? 0;
    const crestLen = Math.min(len, e.crestLen ?? 380);
    const crestS0 = (len - crestLen) * 0.5;

    for (let s = 0; s < steps; s++) {
      const u = s * du;
      if (collect) {
        out.x.push(x);
        out.z.push(z);
        out.hw.push(lerp(hwPrev, hwTarget, (u + du) / len));
        // authored elevation: constant grade over the element plus a crest bump
        let d = ((e.rise ?? 0) * du) / len;
        if (crest > 0) {
          const c0 = clamp((u - crestS0) / crestLen, 0, 1);
          const c1 = clamp((u + du - crestS0) / crestLen, 0, 1);
          const bump = (p: number) => crest * 0.5 * (1 - Math.cos(Math.PI * 2 * p));
          d += bump(c1) - bump(c0);
        }
        out.dy.push(d);
      }
      // midpoint integration of the heading/position ODE
      const kMid = isTurn ? turnCurvature(u + du * 0.5, len, spiral, kMax) : 0;
      const hMid = heading + kMid * du * 0.5;
      x += Math.sin(hMid) * du;
      z += Math.cos(hMid) * du;
      heading += kMid * du;
    }
    hwPrev = hwTarget;
  }
  out.end.x = x; out.end.z = z; out.end.heading = heading;
  return out;
}

/**
 * Solve the two `free` straights so the lap closes exactly. Position closure is
 * *linear* in those lengths (the headings are fixed by the curvature schedule
 * and are independent of how long the straights are), so a single 2×2 solve is
 * exact — no iteration, no drift at the seam.
 *
 * NOTE the `residual` this returns is the PRE-SOLVE error. It is a diagnostic,
 * not a closure check — a layout whose free straights are near-parallel, or
 * whose solve lands under the 80 m clamp, reports a small residual and still
 * does not close. `validateCircuit()` is the real check.
 */
export function layoutClosure(circuit: Element[]): {
  lens: number[]; residual: number; adjust: number[]; det: number; nominal: number[];
} {
  const nominal: number[] = [];
  for (const e of circuit) if (e.free && e.angle === undefined) nominal.push((e.straight ?? 0) * SCALE);
  const probe = integrateLayout(circuit, nominal, false);
  const d0 = probe.freeDir[0], d1 = probe.freeDir[1];
  const det = d0 && d1 ? d0.x * d1.z - d0.z * d1.x : 0;
  let a0 = 0, a1 = 0;
  if (Math.abs(det) > 1e-3) {
    const rx = -probe.end.x, rz = -probe.end.z;
    a0 = (rx * d1.z - rz * d1.x) / det;
    a1 = (rz * d0.x - rx * d0.z) / det;
  }
  return {
    lens: [Math.max(80, nominal[0] + a0), Math.max(80, nominal[1] + a1)],
    residual: Math.hypot(probe.end.x, probe.end.z),
    adjust: [a0, a1],
    det,
    nominal,
  };
}

// ───────────────────────────────────────────────── layout 1: Ashcombe GP

/** Sion-Panvel Highway: a long climbing highway with broad sweepers and one heavy braking zone. */
const CIRCUIT_GP: Element[] = [
  // ── WEST SIDE, running north: the blast. Gently downhill so the car is light
  //    and fast into the braking zone. Widest tarmac on the lap.
  { name: 'Start/Finish Straight', straight: 1150, hw: 4.25, rise: -18, free: true },
  { name: 'T1 Gateway', radius: 185, angle: 85, spiral: 60, hw: 3.75, rise: -4 },
  { name: 'T1 Exit', straight: 120, hw: 3.75 },
  // ── NORTH SIDE, running east: the climb. Two long sweepers in opposition
  //    gaining ~45 m and cresting blind at the top of the second one.
  { name: 'T2 Long Ascent', radius: 520, angle: 55, spiral: 80, hw: 3.8, rise: 26 },
  { name: 'T3 Skyline', radius: 560, angle: -55, spiral: 80, hw: 3.8, rise: 20, crest: 5, crestLen: 300 },
  { name: 'Ridge Run', straight: 260, hw: 3.75, rise: -3 },
  { name: 'T4 Cascade', radius: 240, angle: 95, spiral: 70, hw: 3.7, rise: -22 },
  // ── EAST SIDE, running south: fast. A downhill straight, then a pair of
  //    high-speed sweepers, the second one cresting mid-corner.
  { name: 'Back Straight', straight: 380, hw: 3.85, rise: -16 },
  { name: 'T5 Eagle', radius: 430, angle: 40, spiral: 70, hw: 3.8, rise: 8 },
  { name: 'T6 Blind Crest', radius: 430, angle: -40, spiral: 70, hw: 3.8, rise: 18, crest: 5.5, crestLen: 340 },
  // ── SOUTH-EAST: the technical section. Downhill hairpin, tight left, short
  //    right — 150° − 100° + 40° nets the 90° the circuit needs, and none of it
  //    is fast. Narrowest tarmac on the lap.
  { name: 'T7 Hairpin', radius: 46, angle: 150, spiral: 26, hw: 3.40, rise: -12 },
  { name: 'Hairpin Link', straight: 80, hw: 3.30 },
  { name: 'T8 Corkscrew', radius: 58, angle: -100, spiral: 26, hw: 3.25, rise: 5 },
  { name: 'Technical Link', straight: 70, hw: 3.35 },
  { name: 'T9 Loop Exit', radius: 95, angle: 40, spiral: 30, hw: 3.50, rise: 6 },
  // ── SOUTH SIDE, running west: long, open, quick. Two big opposed kinks.
  { name: 'South Straight', straight: 430, hw: 3.80, rise: -14, free: true },
  { name: 'T10 Rivage', radius: 320, angle: -40, spiral: 70, hw: 3.85, rise: 12 },
  { name: 'T11 Rivage Two', radius: 320, angle: 40, spiral: 70, hw: 3.85, rise: -8 },
  { name: 'T12 Final Corner', radius: 190, angle: 90, spiral: 55, hw: 3.75, rise: 2 },
];

// ───────────────────────────────────────────────── layout 2: Ashcombe Club

/** Pune Expressway Ghat: a shorter, technical mountain section with hairpins, a blind crest and a downhill plunge. */
const CIRCUIT_CLUB: Element[] = [
  // ── the start complex: 199 m of Approach before the line, 475 m after it.
  { name: 'Pit Straight', straight: 430, hw: 4.25, rise: -6, free: true },
  { name: 'T1 Cutting', radius: 120, angle: -105, spiral: 34, hw: 3.85, rise: -7 },
  { name: 'T2 Snap', radius: 75, angle: 35, spiral: 22, hw: 3.65, rise: -3 },
  { name: 'Mill Straight', straight: 215, hw: 3.75, rise: -5 },
  // ── the slow corner. Tightest radius on either circuit, and — see the
  //    passing-places note above — the WIDEST of the three braking-zone exits,
  //    because it is where the overtake happens.
  { name: 'T3 Millpond', radius: 40, angle: -135, spiral: 20, hw: 3.80, rise: -2 },
  { name: 'T4 Weir', radius: 230, angle: 65, spiral: 40, hw: 3.70, rise: 7 },
  { name: 'Bank Rise', straight: 175, hw: 3.70, rise: 11 },
  // ── the crest, and the blind downhill corner behind it.
  { name: 'T5 Crown', radius: 190, angle: 60, spiral: 32, hw: 3.60, rise: 6, crest: 2.0, crestLen: 190 },
  { name: 'T6 The Plunge', radius: 52, angle: -120, spiral: 22, hw: 3.35, rise: -19 },
  { name: 'Culvert', straight: 105, hw: 3.50, rise: -7 },
  // ── out of the valley floor and back up.
  { name: 'T7 Sluice', radius: 340, angle: -35, spiral: 46, hw: 3.85, rise: -3 },
  { name: 'Kiln Straight', straight: 300, hw: 3.95, rise: 20, free: true },
  { name: 'T8 Quarry In', radius: 100, angle: -70, spiral: 32, hw: 3.60, rise: 9 },
  { name: 'T9 Quarry Out', radius: 78, angle: -40, spiral: 24, hw: 3.45, rise: 3 },
  { name: 'Paddock Link', straight: 145, hw: 3.70, rise: -4 },
  // ── the run home. T11→T12 is the lap's second same-direction double apex and
  //    it OPENS (R110 → R125, 164 → 175 km/h) where the Quarry pair TIGHTENS
  //    (R142 → R111, 156 → 138 km/h). See the note above: they used to be the
  //    same gesture twice, 520 m apart.
  { name: 'T10 Gate', radius: 70, angle: 85, spiral: 28, hw: 3.80, rise: -3 },
  { name: 'T11 Parade', radius: 110, angle: -45, spiral: 36, hw: 3.90, rise: 2 },
  { name: 'T12 Mill House', radius: 125, angle: -55, spiral: 30, hw: 4.05, rise: 1 },
  { name: 'Approach', straight: 140, hw: 4.25, rise: 0 },
];

// ───────────────────────────────────────────────── layout 3: Thornbury

/** Dwarka Expressway: long straights and a flyover-style run of corners, raced under floodlights. */
const CIRCUIT_THORNBURY: Element[] = [
  // ── the front straight: the longest in the game outside the GP, and it ends
  //    in a 90° stop rather than a sweeper. This is the whole rhythm.
  { name: 'Grandstand Straight', straight: 380, hw: 5.10, rise: 0, free: true },
  // WIDE, and this is the Club circuit's hard-won lesson applied rather than
  // re-learned: the corners that terminate braking zones are the OVERTAKING
  // spots, and on that layout all three of them were also the narrowest points
  // on the lap. T1 is the biggest speed drop in the game (275 → 106 km/h); it
  // is the last place on this circuit that should be tight.
  { name: 'T1 Gatehouse', radius: 46, angle: 85, spiral: 20, hw: 4.95, rise: 0 },
  // ── the flat-out kink pair, entered while still shedding speed.
  { name: 'Gatehouse Exit', straight: 60, hw: 4.90, rise: 0 },
  { name: 'T2 Larchwood', radius: 210, angle: 45, spiral: 46, hw: 4.95, rise: 0 },
  { name: 'T3 Beacon', radius: 195, angle: -45, spiral: 44, hw: 4.95, rise: 0 },
  { name: 'Beacon Straight', straight: 110, hw: 5.00, rise: 0 },
  // ── downtown: nine corners in 1.1 km, never straight for long.
  { name: 'T4 Old Quarry', radius: 46, angle: 90, spiral: 20, hw: 4.80, rise: 0 },
  { name: 'Quarry Link', straight: 70, hw: 4.55, rise: 0 },
  { name: 'T5 Cooperage', radius: 52, angle: -45, spiral: 18, hw: 4.55, rise: 0 },
  { name: 'T6 Cooperage Two', radius: 52, angle: 45, spiral: 18, hw: 4.55, rise: 0 },
  { name: 'T7 Foundry', radius: 44, angle: 80, spiral: 20, hw: 4.50, rise: 0 },
  { name: 'Foundry Link', straight: 70, hw: 4.55, rise: 0 },
  { name: 'T8 Kiln', radius: 44, angle: -80, spiral: 20, hw: 4.55, rise: 0 },
  // the chicane — ±50° at R 51 m with nothing between the two elements
  { name: 'T9 Toll House', radius: 36, angle: -50, spiral: 15, hw: 4.80, rise: 0 },
  { name: 'T10 Weighbridge', radius: 36, angle: 50, spiral: 15, hw: 4.80, rise: 0 },
  { name: 'Weighbridge Straight', straight: 80, hw: 4.90, rise: 0 },
  { name: 'T11 Signal Box', radius: 90, angle: -55, spiral: 30, hw: 4.95, rise: 0 },
  { name: 'T12 Watchtower', radius: 95, angle: 40, spiral: 30, hw: 4.95, rise: 0 },
  { name: 'Rampart Link', straight: 60, hw: 4.95, rise: 0 },
  { name: 'T13 Signalman', radius: 90, angle: -40, spiral: 28, hw: 4.95, rise: 0 },
  // ── the hairpin, the second long straight, the second heavy stop.
  { name: 'T14 Rampart', radius: 46, angle: 150, spiral: 20, hw: 5.00, rise: 0 },
  { name: 'Viaduct Straight', straight: 700, hw: 5.10, rise: 0, free: true },
  { name: 'T15 Kingsgate', radius: 55, angle: 90, spiral: 30, hw: 4.95, rise: 0 },
  { name: 'Approach', straight: 140, hw: 5.10, rise: 0 },
];

// ───────────────────────────────────────────────── layout 4: Marchbank

/** Atal Setu Interchange: a rectangular interchange with a hairpin, esses and a chicane. */
const CIRCUIT_MARCHBANK: Element[] = [
  { name: 'Pit Straight', straight: 800, hw: 5.10, rise: -8, free: true },
  // corner 1 (−90): the heavy stop, then a double that unwinds
  { name: 'T1 Falconer', radius: 62, angle: -80, spiral: 30, hw: 4.95, rise: -4 },
  { name: 'Falconer Exit', straight: 90, hw: 4.80, rise: 0 },
  { name: 'T2 Coppice', radius: 130, angle: -55, spiral: 36, hw: 4.75, rise: 6 },
  { name: 'T3 Coppice Two', radius: 150, angle: 45, spiral: 38, hw: 4.75, rise: 8 },
  { name: 'Sector Link', straight: 400, hw: 5.00, rise: 14, free: true },
  // corner 2 (−90): THE SCYTHE — one corner, four apexes, tightening
  { name: 'T4 Scythe I', radius: 300, angle: -20, spiral: 42, hw: 4.95, rise: 6 },
  { name: 'T5 Scythe II', radius: 220, angle: -22, spiral: 32, hw: 4.90, rise: 4, crest: 1.8, crestLen: 160 },
  { name: 'T6 Scythe III', radius: 150, angle: -25, spiral: 24, hw: 4.75, rise: 0 },
  { name: 'T7 Scythe IV', radius: 95, angle: -23, spiral: 20, hw: 4.70, rise: -4 },
  // the esses on the south leg — net zero angle, taken nearly flat, downhill
  { name: 'Scythe Exit', straight: 120, hw: 4.90, rise: -6 },
  { name: 'T8 Esses One', radius: 260, angle: -24, spiral: 44, hw: 4.95, rise: -8 },
  { name: 'T9 Esses Two', radius: 240, angle: 24, spiral: 42, hw: 4.95, rise: -6 },
  { name: 'T10 Esses Three', radius: 280, angle: -22, spiral: 44, hw: 4.95, rise: -4 },
  { name: 'T11 Esses Four', radius: 250, angle: 22, spiral: 42, hw: 4.95, rise: -2 },
  { name: 'Back Straight', straight: 480, hw: 5.10, rise: -10 },
  // corner 3 (−90): the hairpin, then the sweeper that makes it a corner
  { name: 'T12 Anvil', radius: 46, angle: -165, spiral: 18, hw: 4.95, rise: -4 },
  { name: 'Anvil Link', straight: 90, hw: 4.90, rise: 2 },
  { name: 'T13 Cistern', radius: 150, angle: 75, spiral: 38, hw: 4.90, rise: 6 },
  { name: 'Boulevard', straight: 200, hw: 5.00, rise: 0 },
  // the chicane — net zero angle
  { name: 'T14 Chicane In', radius: 40, angle: 48, spiral: 16, hw: 4.90, rise: 2 },
  { name: 'T15 Chicane Out', radius: 40, angle: -48, spiral: 16, hw: 4.90, rise: 2 },
  { name: 'Chicane Exit', straight: 110, hw: 4.95, rise: 4 },
  // corner 4 (−90): the final double, OPENING, so the power comes on early
  { name: 'T16 Weir', radius: 150, angle: -55, spiral: 38, hw: 4.95, rise: 2 },
  { name: 'T17 Harrow', radius: 240, angle: -35, spiral: 44, hw: 5.00, rise: 0 },
  { name: 'Approach', straight: 150, hw: 5.10, rise: 0 },
];



// ───────────────────────────────────────────────── the catalogue

/**
 * A CORNER is not an element.
 *
 * The menu used to print `turns: 12` for both layouts because both element
 * lists happen to contain twelve records with an `angle`. That is an authoring
 * artefact, not a driving fact: a 520 m-radius "turn" taken flat is not a
 * corner at all. Printed side by side on a comparison screen, the one stat most
 * relevant to the choice showed NO DIFFERENCE between a 0.60-corners-per-km
 * circuit and a 2.31-corners-per-km one.
 *
 * ── THE MERGE BRANCH BELOW HAS NEVER FIRED, ON ANY LAYOUT ────────────────
 *
 * This block used to give a second reason — "adjacent same-sign elements are
 * one corner to the driver (the Club's T8/T9 Quarry double-apex is authored as
 * two)" — and the code below duly merges contiguous same-sign runs. MEASURED
 * across all four layouts with `tools/circuitlab.mjs --corners`, which lists
 * the runs rather than counting them: NOT ONE PAIR OF ELEMENTS HAS EVER
 * MERGED. The Club's Quarry double-apex is two runs. Marchbank's four-element
 * Scythe is four. T16/T17 there are two.
 *
 * The reason is structural rather than accidental, so it will not start
 * happening: `turnCurvature` ramps every element's curvature OUT to zero at its
 * own end and the next element's back IN from zero, so between any two adjacent
 * turns there is a stretch — 40–80 m at these spirals — where |k| is under the
 * 1/450 threshold and the run is broken. The only way two elements could merge
 * is with `spiral: 0` on the second, which nothing authors.
 *
 * The counts are all still correct, because what they are counting is APEXES,
 * and that is the right thing to count. What was wrong was the stated reason,
 * and an author who believes it will split a corner across three elements
 * expecting the menu to say one. The merge is kept — it costs nothing and it is
 * correct if anyone ever does author a zero-spiral pair — but it is not load
 * bearing, and nobody should design against it.
 *
 * So the figure is DERIVED, and this is the stated threshold: a corner is a
 * contiguous run of design polyline with |curvature| > 1/CORNER_MIN_RADIUS and
 * a constant sign, at least CORNER_MIN_LEN metres long. Runs of the same sign
 * separated by less than that merge; a direction change always splits.
 *
 * 450 m is where the threshold stops moving: the counts are (GP 6, Club 11) at
 * 350, 400 and 450 m, and only at 500 m does the GP's 520 m T2/T3 pair start to
 * register. Measured against the live module, the two layouts come out at 6 and
 * 11 corners — 0.60 and 2.31 per kilometre.
 */
export const CORNER_MIN_RADIUS = 450;
const CORNER_MIN_LEN = 20;

/**
 * RoadNetwork's `BATTER_W`, copied. This module has zero imports by design (see
 * the header) and RoadNetwork imports FROM here, so the constant cannot travel
 * the other way without creating the cycle the header exists to prevent.
 * Limit 10 needs it, so it is duplicated with the source named.
 */
const BATTER_W = 26;
/**
 * Terrain's `FAR_BLEND0 = EXTENT * 0.845` = 1690 m — where the playfield
 * heightfield starts cross-fading into the coarse far field, and therefore the
 * last radius at which graded ground is still graded ground.
 */
const FAR_FIELD_WALL = 1690;

/**
 * Merge the design polyline's curvature into corners a driver would count.
 *
 * Works on the integrated polyline rather than the element list precisely so
 * that authoring choices (splitting one corner across two records, or spending
 * a record on a spiral) cannot move the number.
 */
export function countCorners(circuit: Element[]): number {
  const cl = layoutClosure(circuit);
  const p = integrateLayout(circuit, cl.lens, true);
  const n = p.x.length;
  if (n < 8) return 0;
  const thr = 1 / CORNER_MIN_RADIUS;
  let count = 0;
  let sign = 0;
  let runLen = 0;
  // One extra step wraps the closed lap, so a corner straddling s=0 is counted
  // once rather than as two part-corners.
  for (let i = 0; i <= n; i++) {
    const a = (i - 1 + n) % n;
    const b = i % n;
    const c = (i + 1) % n;
    const h0 = Math.atan2(p.x[b] - p.x[a], p.z[b] - p.z[a]);
    const h1 = Math.atan2(p.x[c] - p.x[b], p.z[c] - p.z[b]);
    let d = h1 - h0;
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    const ds = Math.hypot(p.x[c] - p.x[b], p.z[c] - p.z[b]);
    const k = ds > 1e-6 ? d / ds : 0;
    const s = Math.abs(k) > thr ? Math.sign(k) : 0;
    if (s !== 0 && s === sign) {
      runLen += ds;
    } else {
      if (sign !== 0 && runLen >= CORNER_MIN_LEN) count++;
      sign = s;
      runLen = s !== 0 ? ds : 0;
    }
  }
  return count;
}

// ───────────────────────────────────────────────── the venue

/**
 * WHAT KIND OF PLACE THIS IS.
 *
 * A permanent racing circuit and a closed public road are not the same venue
 * and must not be dressed the same way. The four layouts here are all *shaped*
 * like what they claim to be — Marchbank and Thornbury are Grand Prix geometry,
 * measured — but until this existed they were all BUILT as the same alpine road
 * course: guardrail on posts keyed to fall hazards, hedgerows and telegraph
 * poles hard against the tarmac edge, and 0–0.92 m of flat ground outside the
 * painted road anywhere on the lap.
 *
 * That last number is the whole diagnosis and it is arithmetic, not taste.
 * `RoadNetwork.gradeTerrain()` asks Terrain for a dead-flat bench of
 * `halfWidth + SHOULDER_W + VERGE_W + VERGE_WOBBLE` = 9.31 m per side on the
 * two Grand Prix layouts, and the built road ribbons already occupy 8.39–9.31 m
 * of it. Barcelona's Turn 1 run-off is ~55 m; Silverstone's Copse ~50 m. A
 * permanent circuit's graded, mown, fenced envelope is 60–120 m across and ours
 * was 18.6 m, all of it road. Every piece of furniture added to that stands on
 * a hillside one metre from the tarmac, which is the definition of a mountain
 * road — so the ENVELOPE has to come first and everything else stands in it.
 *
 * Read by `RoadNetwork` (before the terrain is graded), `Terrain`, `Scatter`
 * and `Props`. Everything the venue layer builds — the graded envelope,
 * run-off, continuous barriers, grandstands, the pit complex — is gated on
 * this, and everything the ROAD layer builds — hedgerows, telegraph, guide
 * posts, km posts, chevrons, villages — is suppressed by it.
 */
export type VenueStyle = 'road' | 'circuit';

/**
 * The dimensions of a venue. Every number is a HALF-WIDTH FROM THE CENTRELINE
 * in metres unless stated otherwise, and every one of them is measured by
 * `tools/probe97.mjs` against the built world rather than believed.
 */
export interface VenueProfile {
  readonly style: VenueStyle;
  /**
   * Half-width of DEAD-FLAT graded ground on open straight sections. The
   * incumbent road courses run at `halfWidth + 4.21` ≈ 8.5–9.3 m, which is the
   * built road and nothing else.
   */
  readonly envelopeBase: number;
  /** …on the OUTSIDE of any corner whose built radius is below `cornerR`. */
  readonly envelopeCorner: number;
  /** Built radius, metres, below which a corner earns `envelopeCorner`. */
  readonly cornerR: number;
  /** …on the outside of the `brakingCount` heaviest braking zones. */
  readonly envelopeBraking: number;
  readonly brakingCount: number;
  /** …on the INSIDE of a corner. Real circuits pave this too, less of it. */
  readonly envelopeInner: number;
  /** …on the pit-wall side through the start complex, to fit the pit lane. */
  readonly envelopePit: number;
  /**
   * Where the wide envelope is GIVEN UP, metres of cut or fill.
   *
   * A real circuit is built on land chosen to be flat. Ours cannot choose: it
   * is laid over an alpine valley whose mean cut/fill is 5.4 m (Thornbury) to
   * 19.9 m (Ashcombe GP) with a 47 m spike at one Thornbury crossing. Beyond
   * this depth the envelope tapers back toward `envelopeBase`, and beyond
   * `earthworkMax` it tapers all the way back to the built roadway — because a
   * 55 m flat-topped mesa across a 47 m gorge is a worse lie than a narrow
   * embankment.
   */
  readonly earthworkLimit: number;
  /** Depth, metres, at which the envelope has collapsed back to the roadway. */
  readonly earthworkMax: number;
  /**
   * Corner entry speed, m/s, above which the run-off outside it is SEALED
   * (asphalt) rather than gravel. Modern practice: high-speed corners get
   * asphalt run-off because a car that arrives at 250 km/h is better slowed on
   * a surface it can still steer on; slow and medium corners get a gravel trap
   * because the whole job there is to stop it.
   */
  readonly asphaltRunoffSpeed: number;
  /** Barrier top height above the local ground, metres. Read by Props. */
  readonly barrierHeight: number;
  /** Debris-fence height ABOVE the barrier top, metres. 0 = no fence. */
  readonly fenceHeight: number;
  /**
   * A STREET circuit — the third register. OPTIONAL AND ADDITIVE: absent on
   * both incumbent profiles, so every consumer that ignores it behaves exactly
   * as before, which is what lets `tools/probe97.mjs`'s bit-identity hashes
   * keep passing on the four shipped circuits.
   *
   * `style` stays 'circuit' on a street venue ON PURPOSE: everything a street
   * circuit shares with a permanent one — circuit tarmac markings, kerbs on
   * every corner, continuous barriers, no hedgerows/telegraph — is gated on
   * `style === 'circuit'` across four files, and re-keying those tests to a
   * third union member would touch every one of them to no benefit. `street`
   * marks only the DIFFERENCES: walls hard against the tarmac, buildings for
   * scenery, a harbour instead of a valley.
   */
  readonly street?: boolean;
  /**
   * Distance, metres, from the tarmac edge to the barrier face on a street
   * venue. Read by Props (which otherwise floors the stand-off at 4 m) and by
   * RoadNetwork's envelope. Monaco's armco stands 1–2 m off the kerb; that
   * closeness IS the venue, so it is authored data, not a constant.
   */
  readonly barrierOffset?: number;
}

/**
 * A closed public road. EVERY FIELD IS INERT: the envelope numbers are 0, which
 * `RoadNetwork` reads as "use the built roadway and nothing else", so a road
 * venue takes the incumbent code path with the incumbent constants and cannot
 * move by a millimetre. That is not a hope — `tools/probe97.mjs` hashes the
 * whole 2048² heightfield and every road ribbon vertex on both Ashcombe
 * layouts and fails on a single differing bit.
 */
export const VENUE_ROAD: VenueProfile = {
  style: 'road',
  envelopeBase: 0, envelopeCorner: 0, cornerR: 0,
  envelopeBraking: 0, brakingCount: 0, envelopeInner: 0, envelopePit: 0,
  earthworkLimit: 0, earthworkMax: 0,
  asphaltRunoffSpeed: Infinity,
  barrierHeight: 0.956, fenceHeight: 0,
};

/**
 * A permanent racing circuit.
 *
 * 22 m of flat ground on the straights, 38 m outside a corner, 55 m at the
 * three heaviest stops. Those are real figures scaled to this world's road:
 * with a 10.2 m carriageway, 55 m of run-off is 5.4 carriageway widths, which
 * is what Barcelona's Turn 1 looks like from the cockpit.
 *
 * 500 m for `cornerR` is deliberately the same threshold `CORNER_MIN_RADIUS`
 * uses to decide what a driver would count as a corner. If it is a corner, it
 * gets a corner's run-off.
 */
export const VENUE_CIRCUIT: VenueProfile = {
  style: 'circuit',
  envelopeBase: 22, envelopeCorner: 38, cornerR: 500,
  envelopeBraking: 55, brakingCount: 3, envelopeInner: 16, envelopePit: 26,
  earthworkLimit: 9, earthworkMax: 30,
  asphaltRunoffSpeed: 55,          // 198 km/h
  barrierHeight: 1.00, fenceHeight: 4.2,
};

/**
 * A permanent street circuit — Monte Carlo. See the `street` field's docstring
 * for why `style` stays 'circuit'. The envelope numbers are the smallest the
 * machinery tolerates rather than zeros: RoadNetwork floors the graded bench
 * at hw + 4.21 m regardless, and `paintVenueRunoff` skips bands under 0.75 m,
 * so authoring below those floors buys nothing and reads as a mistake.
 * `asphaltRunoffSpeed: 0` seals every run-off — a street has no gravel traps.
 * `brakingCount: 0` because the three-heaviest-stops widening is a permanent
 * circuit's gesture; a street's braking zones are walled like everywhere else.
 */
export const VENUE_STREET: VenueProfile = {
  style: 'circuit',
  envelopeBase: 6, envelopeCorner: 9, cornerR: 500,
  envelopeBraking: 12, brakingCount: 0, envelopeInner: 4, envelopePit: 24,
  earthworkLimit: 9, earthworkMax: 30,
  asphaltRunoffSpeed: 0,
  barrierHeight: 1.00, fenceHeight: 3.0,
  street: true,
  barrierOffset: 1.6,
};

/**
 * THE CONDITIONS A CIRCUIT IS RACED IN.
 *
 * A night circuit that is a night circuit only in its blurb is not a feature,
 * so the conditions belong to the LAYOUT and travel with the selection.
 * `Environment` reads this in its constructor — before the first frame, before
 * `updateLights`, before the IBL is generated — so the chosen circuit's sky is
 * the one the world is built and warmed under. There is no cross-fade from a
 * default: the player never sees 16:30 on a night circuit.
 *
 * WHY IT LIVES HERE AND NOT IN `Environment`. Environment already owns the
 * defaults and could carry a lookup table keyed by circuit id, but then adding
 * a layout would mean editing a render file, and the id would be duplicated in
 * two modules that are not allowed to import each other in that direction.
 * This module has zero imports by design (see the header), so a `conditions`
 * block costs nothing and keeps "what a circuit IS" in one place.
 *
 * The two ORIGINAL circuits declare exactly Environment's own former defaults
 * — 16.5 h, cover 0.35, no rain. That is deliberate: wiring this up must not
 * change what anybody's existing race looks like, and stating the incumbent
 * values explicitly is what makes that checkable rather than hoped for.
 */
export interface CircuitConditions {
  /** Hours, 0…24. Environment's solar model runs at latitude 36.5, day 84. */
  readonly timeOfDay: number;
  /** 0…1, straight into `Environment.setWeather`. */
  readonly cloudCover: number;
  /** 0…1 instantaneous rain. Wetness accumulates from it over ~25 s. */
  readonly rain: number;
  /**
   * Does this circuit run under FLOODLIGHTS?
   *
   * Read by `Props`, which builds the mast rigs, and by `Environment`, which
   * shades from the emitters Props publishes. It is NOT derived from
   * `timeOfDay` — a floodlit circuit is a property of the venue (a permanent
   * lighting installation costs tens of millions and only some circuits have
   * one), and deriving it from the clock would put masts on any layout anyone
   * ever sets to 21:00 for a screenshot.
   */
  readonly floodlit: boolean;
  /**
   * ── OPTIONAL Mediterranean-venue fields. ABSENT on every incumbent circuit
   * and on LEGACY_CONDITIONS, so a consumer that reads them with a default
   * (`?? 0`) is provably inert on the four shipped layouts.
   */
  /**
   * Degrees added to the computed solar/lunar azimuth (and the star axis —
   * Environment must rotate both together or the celestial pole desyncs from
   * the solar arc). Environment's solar model cannot otherwise choose WHERE
   * the sun sets: latitude 36.5, day 84 puts the 17.6 h sun due west, and
   * `designCircuit` never rotates a plan. A harbour whose water lies east
   * needs the golden-hour sun swung over it; this is that lever.
   */
  readonly sunAzimuthOffset?: number;
  /**
   * 0…1 extra marine haze, decoupled from `cloudCover` — the only haze lever
   * before this was cloud, which also veils the sun and lifts the aerial deck.
   */
  readonly hazeBoost?: number;
  /**
   * 0…1 blend of the sky-model ground albedo toward sea water, so the IBL's
   * lower hemisphere and the sky's ground disc bounce blue-green onto facades
   * instead of alpine grass.
   */
  readonly seaMix?: number;
  /**
   * The venue's artificial lighting runs in DAYLIGHT (tunnel luminaires).
   * Environment compiles the flood shading term when `floodlit || floodAlwaysOn`
   * and, when this is set, does not gate its contribution on night — Props
   * publishes the tunnel lamps as the emitters. Distinct from `floodlit`
   * because capture tooling and the sky treat a floodlit venue as a NIGHT
   * venue, and a tunnel at golden hour is not that.
   */
  readonly floodAlwaysOn?: boolean;
}

export interface CircuitInfo {
  /** Stable id — used for persistence. Never rename an existing one. */
  readonly id: string;
  /**
   * The full name — "Ashcombe Grand Prix". Used by screen readers, the HUD and
   * anything that needs to name the circuit on its own.
   *
   * The MENU does not print this. Both names open with the same nine
   * characters, so a card row set in them reads "ASHCOMBE / ASHCOMBE" at a
   * glance and the venue/layout split the naming implies is never expressed.
   * The screen sets `venue` once as the row header and each card carries only
   * `layout`.
   */
  readonly name: string;
  /** The place. Identical for every layout of one circuit. */
  readonly venue: string;
  /** What distinguishes this layout at the venue — "Grand Prix", "Club". */
  readonly layout: string;
  /** ONE short line for the menu. */
  readonly blurb: string;
  /**
   * Lap length for the menu, km — the THREE-DIMENSIONAL arc length of the built
   * spline, i.e. `RoadNetwork.length`, not the plan-view polyline.
   *
   * The two differ, and the difference is not noise: the Grand Prix layout's
   * plan view measures 9.959 km while the road you actually drive is 10.037 km,
   * because 222 m of relief and the spline's bulge through its control points
   * both add length the plan cannot see. (The Club layout has a sixth of that
   * relief, so its two figures agree to 0.1 %.) The menu must quote the lap the
   * player drives and the HUD counts down, so these are the built numbers.
   * `tools/probe71.mjs` asserts them against the live road to within 1 %.
   */
  readonly lengthKm: number;
  /**
   * Corners a driver would count, DERIVED — see `countCorners`. Never author
   * this by hand: the whole point is that it cannot drift from the element list
   * it describes.
   */
  readonly corners: number;
  /**
   * HOW MANY LAPS A RACE ON THIS LAYOUT IS.
   *
   * `Race` hard-coded `totalLaps: 3` for every circuit, and `setLaps()` — which
   * has existed all along — was never called by anything: `grep -rn setLaps
   * src/ tools/` returned only its own declaration. So the second circuit
   * shipped a race of 3 × 4.770 = 14.31 km against the first's 3 × 10.037 =
   * 30.11 km, on the layout the menu labels HARDER. Both builders noticed and
   * neither owned `Race.ts`, so it fell straight down the seam the feature
   * created; the fix is one field here and one line there.
   *
   * SCALED BY TIME, NOT BY DISTANCE, and that distinction changes the answer.
   * Equal-distance would give the Club 6 laps (30 km / 4.77 km), but the Club's
   * corner rate is four times the GP's and its quasi-static ideal lap is 90.9 s
   * against the GP's 137.4 s, so six laps would be a 9:05 race against the GP's
   * 6:52 — overshooting in the other direction by as much as three laps
   * undershot. Five laps is 7:35. A player experiences a race in minutes, so
   * minutes is what is matched:
   *
   *     GP    3 × 137.4 s = 6:52   (unchanged — nobody's existing race moves)
   *     Club  5 ×  90.9 s = 7:35   (was 3 × 90.9 = 4:32)
   *
   * `tools/probe71.mjs` gates this: it already simulates a quasi-static ideal
   * lap for every layout, so it multiplies by `laps` and fails if any circuit's
   * race falls outside RACE_TARGET_SECONDS ± 25 %. Author a new layout with a
   * silly lap count and the probe says so, rather than a player finding out.
   */
  readonly laps: number;
  readonly difficulty: 1 | 2 | 3;
  /** Time of day, weather and whether the venue is floodlit. */
  readonly conditions: CircuitConditions;
  /**
   * What kind of PLACE this is — road course or permanent circuit — and the
   * dimensions that follow from it. See `VenueProfile`.
   *
   * IT IS NOT CALLED `venue`, AND THE NAME MATTERS. `venue` above is already
   * taken by the string that names the place ("Ashcombe"), and `MainScreen`
   * groups the card rows by it while `Props` bakes it into the gantry banner.
   * Re-using the name for a profile object would have compiled — a `string`
   * field replaced by an object still satisfies template interpolation — and
   * put "[object Object] CIRCUIT" on the start gantry. Read it through
   * `getCircuitVenue()`, which is the accessor every consumer uses.
   */
  readonly venueProfile: VenueProfile;
}

/**
 * What the world looked like before circuits declared their own conditions:
 * `Environment.state`'s initialisers, verbatim. The two original layouts point
 * at this so "nothing moves for an existing player" is a shared reference
 * rather than two numbers that happen to match today.
 */
const LEGACY_CONDITIONS: CircuitConditions = {
  timeOfDay: 16.5,
  cloudCover: 0.35,
  rain: 0,
  floodlit: false,
};

/**
 * Nominal race duration, seconds — the yardstick `laps` is chosen against and
 * the one `probe71` gates on. 7 minutes is the GP's shipped 3-lap race, so this
 * is calibrated to what already existed rather than to a fresh opinion.
 */
export const RACE_TARGET_SECONDS = 420;

/**
 * CIRCUITS[0] is the Grand Prix layout, so a player with no stored selection —
 * i.e. everyone who played before this existed — gets exactly what they had.
 *
 * `corners` is computed from the element lists above at module load (about
 * 0.4 ms each, and `validateCircuit` integrates them anyway), so the copy and
 * the stat strip cannot disagree with the road.
 */
export const CIRCUITS: readonly CircuitInfo[] = [
  {
    id: 'sion-panvel-highway',
    name: 'Sion-Panvel Highway',
    venue: 'Sion-Panvel',
    layout: 'Hill Highway',
    blurb: 'Ten kilometres of mountain sweepers, flat out.',
    lengthKm: 10.04,
    corners: countCorners(CIRCUIT_GP),
    laps: 3,
    difficulty: 2,
    // Sunny day, late morning.
    conditions: { timeOfDay: 12.5, cloudCover: 0.05, rain: 0, floodlit: false },
    venueProfile: VENUE_ROAD,
  },
  {
    id: 'pune-expressway-ghat',
    name: 'Pune Expressway Ghat',
    venue: 'Pune Expressway',
    layout: 'Ghat Section',
    blurb: 'Half the length, four times the corner rate.',
    lengthKm: 4.77,
    corners: countCorners(CIRCUIT_CLUB),
    laps: 5,
    difficulty: 3,
    // Sunny day, mid-morning, clear sky over the ghat.
    conditions: { timeOfDay: 10.5, cloudCover: 0.05, rain: 0, floodlit: false },
    venueProfile: VENUE_ROAD,
  },
  {
    id: 'dwarka-expressway-night',
    name: 'Dwarka Expressway Night',
    venue: 'Dwarka Expressway',
    layout: 'Night Run',
    blurb: 'Fifteen corners in five kilometres, under floodlights.',
    lengthKm: 5.07,
    corners: countCorners(CIRCUIT_THORNBURY),
    laps: 5,
    difficulty: 3,
    // Night, thin cloud, floodlit. The lights are the one thing this road
    // cannot show by day, so the night run is kept as the night option.
    conditions: { timeOfDay: 21.6, cloudCover: 0.15, rain: 0, floodlit: true },
    venueProfile: VENUE_ROAD,
  },
  {
    id: 'atal-setu-interchange',
    name: 'Atal Setu Interchange',
    venue: 'Atal Setu',
    layout: 'Interchange',
    blurb: 'Flat-out esses and a hairpin over the bay.',
    lengthKm: 6.60,
    corners: countCorners(CIRCUIT_MARCHBANK),
    laps: 4,
    difficulty: 2,
    // Evening: low golden sun over the bridge, clear sky.
    conditions: { timeOfDay: 17.8, cloudCover: 0.1, rain: 0, floodlit: false },
    venueProfile: VENUE_ROAD,
  },
];

const LAYOUTS: Record<string, Element[]> = {
  'sion-panvel-highway': CIRCUIT_GP,
  'pune-expressway-ghat': CIRCUIT_CLUB,
  'dwarka-expressway-night': CIRCUIT_THORNBURY,
  'atal-setu-interchange': CIRCUIT_MARCHBANK,
};

// There is deliberately no `export const CIRCUIT = CIRCUIT_GP` alias here. It
// existed to feed RoadNetwork's re-export shim, its own comment already
// conceded "nothing in src/ imports it any more", and the shim it fed had no
// callers either. Use `getCircuitElements()`, which takes the selection into
// account; a bare alias to one layout is exactly the kind of second path by
// which "the circuit" and "the selected circuit" drift apart.

// ───────────────────────────────────────────────── the selection

/**
 * Namespaced to match HUD's `ASSIST_KEY = 'horizondrive.assist'`.
 *
 * The circuit choice MUST be known before `RoadNetwork` is constructed, because
 * Terrain grading, Scatter and Props are all shaped around the road corridor
 * and are built after it. That is why the selection lives in storage plus an
 * in-memory override rather than being rebuilt at runtime: a start screen shown
 * before the world builds is the correct design and is far less risky.
 */
const STORAGE_KEY = 'horizondrive.circuit';

/**
 * Set by `setCircuitId` and preferred over storage. This is what makes the
 * accessor work in environments with no `localStorage` at all — the offline LOD
 * harness, a unit test, a server-side render.
 */
let override: string | null = null;

function isValidId(id: string | null | undefined): id is string {
  if (!id) return false;
  for (const c of CIRCUITS) if (c.id === id) return true;
  return false;
}

/**
 * Storage access, guarded twice: `typeof window` for the plain-Node harnesses
 * that stub `document` but not `window`, and try/catch for Safari private mode
 * and any browser where storage is disabled or full.
 */
function storageGet(): string | null {
  try {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return null;
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function storageSet(id: string): void {
  try {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    /* storage disabled or full — the in-memory override still holds for this session */
  }
}

/**
 * The current selection. ALWAYS returns a valid id: empty storage, corrupt
 * storage, a stale id from a removed layout and a missing `localStorage` all
 * fall back to `CIRCUITS[0].id`.
 */
export function getCircuitId(): string {
  if (isValidId(override)) return override;
  const stored = storageGet();
  if (isValidId(stored)) return stored;
  return CIRCUITS[0].id;
}

/**
 * Choose the circuit. Safe to call before boot — indeed it must be, since
 * `RoadNetwork` reads the selection in its constructor and the world is shaped
 * around the result. An unknown id is ignored (with a warning) rather than
 * allowed to poison the lookup.
 */
export function setCircuitId(id: string): void {
  if (!isValidId(id)) {
    console.warn(`[circuits] ignoring unknown circuit id "${id}"`);
    return;
  }
  override = id;
  storageSet(id);
}

/**
 * Choose the circuit FOR THIS PAGE SESSION ONLY — the in-memory override moves,
 * storage does not.
 *
 * This is what `?circuit=` must use. `setCircuitId` writes localStorage, so a
 * shared or bookmarked `?circuit=ashcombe-club` link silently rewrote the
 * player's default for every future visit to the bare URL: they follow a link
 * once and the game quietly changes what it opens with forever. A URL is a
 * request for this visit, not a preference.
 *
 * Returns whether the id was accepted, so the caller can tell "the URL chose a
 * circuit" from "the URL contained a typo" — the difference between skipping
 * the menu and showing it.
 */
export function setSessionCircuitId(id: string): boolean {
  if (!isValidId(id)) {
    console.warn(`[circuits] ignoring unknown circuit id "${id}"`);
    return false;
  }
  override = id;
  return true;
}

/**
 * The element list for a circuit, defaulting to the current selection.
 *
 * This is the ONLY thing `RoadNetwork.designCircuit` calls here, and the only
 * place in that file that reads the selection — everything downstream of the
 * design polyline is layout-agnostic.
 *
 * Returns the module's own array, not a copy: it is authored data and callers
 * READ it. An explicitly-passed id that is not a known circuit falls back to
 * the current selection rather than throwing, which is deliberate — a stale id
 * in a URL or a saved state should put a player on a real circuit, not a blank
 * screen.
 */
export function getCircuitElements(id?: string): Element[] {
  const key = id !== undefined && isValidId(id) ? id : getCircuitId();
  return LAYOUTS[key] ?? CIRCUIT_GP;
}

/** Metadata for a circuit id, defaulting to the current selection. */
export function getCircuitInfo(id?: string): CircuitInfo {
  const key = id !== undefined && isValidId(id) ? id : getCircuitId();
  for (const c of CIRCUITS) if (c.id === key) return c;
  return CIRCUITS[0];
}

/**
 * Time of day, weather and floodlighting for a circuit, defaulting to the
 * current selection.
 *
 * A one-line wrapper over `getCircuitInfo().conditions`, and it exists so that
 * the two consumers — `Environment` (the sky and the exposure) and `Props`
 * (whether to build mast rigs) — read the same accessor rather than each
 * reaching through the info record their own way. If conditions ever need to
 * be overridable at runtime, this is the one place that has to change.
 */
export function getCircuitConditions(id?: string): CircuitConditions {
  return getCircuitInfo(id).conditions;
}

/**
 * What kind of place this is, defaulting to the current selection.
 *
 * THE ONE ACCESSOR EVERY VENUE CONSUMER USES — `RoadNetwork` (the envelope and
 * the run-off), `Terrain` (the graded corridor), `Scatter` (where the treeline
 * stands) and `Props` (barriers, grandstands, the pit complex, and every piece
 * of road-course dressing that must switch OFF here). Deliberately a function
 * rather than a field read, for the same reason `getCircuitConditions` is: if
 * the venue ever needs to be overridable at runtime — a "road course dressing"
 * debug toggle, say — this is the single place that changes.
 */
export function getCircuitVenue(id?: string): VenueProfile {
  return getCircuitInfo(id).venueProfile;
}

/** The widest flat envelope this venue can ask for, metres from the centreline. */
export function maxEnvelope(v: VenueProfile): number {
  return Math.max(v.envelopeBase, v.envelopeCorner, v.envelopeBraking,
    v.envelopeInner, v.envelopePit);
}

// ───────────────────────────────────────────────── menu outline (UI only)

export interface CircuitOutline {
  /** 2·samples values, normalised to [0,1], ASPECT PRESERVED and letterboxed. */
  pts: Float32Array;
  /** Start/finish position in the same normalised space. */
  startX: number;
  startY: number;
  /** Unit normal to the centreline at s=0, for drawing the start/finish tick. */
  startNX: number;
  startNY: number;
  /**
   * The WORLD-METRE size this normalised box represents: max(bboxW, bboxH).
   *
   * Without it every circuit renders at the same size and the hero graphic
   * states the opposite of the length printed beneath it — a 10.04 km lap and a
   * 4.77 km lap drawn identically. The menu scales each plan by
   * `span / max(span)` so the two silhouettes share ONE world scale: Ashcombe
   * GP measures 2778 m across, the Club 1568 m, so the Club draws at 56.4 % of
   * the GP's box. That is a fact about the two circuits, and it is now the
   * first thing the screen says.
   */
  span: number;
  /**
   * Unit vector from the plan's centroid toward the start/finish point.
   *
   * The start marker used to be drawn symmetrically across the centreline,
   * which reads as a crosshair rather than a start line. Drawn on ONE side —
   * the outboard side, away from the middle of the circuit — it reads as a
   * marker post. This is the sign the menu resolves that against.
   */
  outX: number;
  outY: number;
  /** Unit direction of travel at s = 0, in the same normalised space. */
  dirX: number;
  dirY: number;
}

const outlineCache = new Map<string, CircuitOutline>();

/**
 * Plan-view outline of a circuit for the menu. MENU ONLY — the game reads its
 * geometry from `RoadNetwork`, never from here.
 *
 * The world→canvas mapping is deliberately identical to HUD's
 * `buildMinimapPoints`: world x → canvas x, world z → canvas y, bounding box
 * fitted with `1/max(w,h)` and letterboxed so the padding is equal on all four
 * sides. That is what makes the menu silhouette and the in-game minimap the
 * same shape the same way round — if this used its own mapping the two would
 * differ by a reflection and nobody would notice until a player did.
 *
 * The outline is taken from the design polyline rather than the baked spline.
 * The polyline is the spline's own control points at DESIGN_DS = 8 m, so at
 * menu scale the two are indistinguishable, and taking it from here means the
 * menu needs neither Three.js nor the terrain.
 *
 * Memoised per id: this runs once per circuit per session.
 */
export function circuitOutline(id: string, samples = 320): CircuitOutline {
  const key = `${id}:${samples}`;
  const hit = outlineCache.get(key);
  if (hit) return hit;

  const circuit = getCircuitElements(id);
  const cl = layoutClosure(circuit);
  const p = integrateLayout(circuit, cl.lens, true);
  const n = p.x.length;

  // Cumulative arc length round the closed polyline.
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    cum[i + 1] = cum[i] + Math.hypot(p.x[j] - p.x[i], p.z[j] - p.z[i]);
  }
  const total = cum[n] || 1;

  // Resample at uniform arc length, then bbox-fit. Doing it in this order means
  // `samples` controls smoothness without changing the framing.
  const rawX = new Float64Array(samples);
  const rawZ = new Float64Array(samples);
  let cursor = 0;
  for (let k = 0; k < samples; k++) {
    const target = (k / samples) * total;
    while (cursor < n - 1 && cum[cursor + 1] < target) cursor++;
    const seg = cum[cursor + 1] - cum[cursor];
    const f = seg > 1e-9 ? (target - cum[cursor]) / seg : 0;
    const j = (cursor + 1) % n;
    rawX[k] = lerp(p.x[cursor], p.x[j], f);
    rawZ[k] = lerp(p.z[cursor], p.z[j], f);
  }

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let k = 0; k < samples; k++) {
    if (rawX[k] < minX) minX = rawX[k];
    if (rawX[k] > maxX) maxX = rawX[k];
    if (rawZ[k] < minZ) minZ = rawZ[k];
    if (rawZ[k] > maxZ) maxZ = rawZ[k];
  }
  const w = Math.max(1e-3, maxX - minX);
  const h = Math.max(1e-3, maxZ - minZ);
  const sc = 1 / Math.max(w, h);
  const ox = (1 - w * sc) * 0.5;
  const oz = (1 - h * sc) * 0.5;

  const pts = new Float32Array(samples * 2);
  for (let k = 0; k < samples; k++) {
    pts[k * 2] = (rawX[k] - minX) * sc + ox;
    pts[k * 2 + 1] = (rawZ[k] - minZ) * sc + oz;
  }

  // s = 0 is design point 0, i.e. the start of the first element — which is
  // also where `RoadNetwork.checkpoints[0]` and therefore Props' whole start
  // complex sits. The tick is perpendicular to the tangent there.
  const tx = pts[2] - pts[0];
  const ty = pts[3] - pts[1];
  const tl = Math.hypot(tx, ty) || 1;

  // Centroid of the resampled outline: the points are uniform in arc length, so
  // the plain mean is the length-weighted centroid and needs no area integral.
  let cx = 0;
  let cy = 0;
  for (let k = 0; k < samples; k++) {
    cx += pts[k * 2];
    cy += pts[k * 2 + 1];
  }
  cx /= samples;
  cy /= samples;
  const dx = pts[0] - cx;
  const dy = pts[1] - cy;
  const dl = Math.hypot(dx, dy) || 1;

  const out: CircuitOutline = {
    pts,
    startX: pts[0],
    startY: pts[1],
    startNX: -ty / tl,
    startNY: tx / tl,
    span: Math.max(w, h),
    outX: dx / dl,
    outY: dy / dl,
    dirX: tx / tl,
    dirY: ty / tl,
  };
  outlineCache.set(key, out);
  return out;
}

// ───────────────────────────────────────────────── validation

export interface CircuitValidation {
  id: string;
  ok: boolean;
  errors: string[];
  angleSum: number;
  freeCount: number;
  det: number;
  residual: number;
  solved: number[];
  /** Plan-view lap length in metres (polyline; the spline is within ~0.1 %). */
  planLength: number;
}

/**
 * Check the five limits that fail SILENTLY, in the order they bite.
 *
 * A layout that violates any of these still *builds*. It produces a road with a
 * several-hundred-metre discontinuity at s=0, or an element that delivers the
 * wrong heading, and everything downstream — progress, the AI line, the grid,
 * the minimap — inherits it looking entirely plausible. There is no other
 * check: `circuitReport().closureResidual` is the PRE-solve residual and proves
 * nothing.
 */
export function validateCircuit(id: string): CircuitValidation {
  const circuit = getCircuitElements(id);
  const errors: string[] = [];

  // 1. heading closure
  let angleSum = 0;
  for (const e of circuit) angleSum += e.angle ?? 0;
  if (Math.abs(Math.abs(angleSum) - 360) > 1e-9) {
    errors.push(`Σangle = ${angleSum}°, must be exactly ±360`);
  }

  // 5. spiral must fit inside the arc, or turnCurvature's ramp-out never runs
  for (const e of circuit) {
    if (e.angle === undefined) continue;
    const arc = (e.radius ?? 0) * Math.abs(e.angle) * DEG;
    const sp = e.spiral ?? 0;
    if (arc < sp) {
      errors.push(`${e.name}: spiral ${sp} exceeds arc ${arc.toFixed(1)} — heading will be wrong`);
    }
  }

  // 2. exactly two free straights
  let freeCount = 0;
  for (const e of circuit) if (e.free && e.angle === undefined) freeCount++;
  if (freeCount !== 2) {
    errors.push(`${freeCount} free straights, must be exactly 2`);
  }

  const cl = layoutClosure(circuit);

  // 3. conditioning of the 2×2 solve
  if (freeCount === 2 && Math.abs(cl.det) < 0.35) {
    errors.push(`|det| = ${Math.abs(cl.det).toFixed(3)} — free straights too near parallel (floor 0.35)`);
  }

  // 4. the solved lengths must clear the Math.max(80, …) clamp with margin
  for (let i = 0; i < cl.lens.length; i++) {
    if (cl.lens[i] < 150) {
      errors.push(`free straight ${i} solves to ${cl.lens[i].toFixed(0)} m — under the 150 m floor`);
    }
  }

  // 6. crests that the vertical-curvature limiter would erase.
  //
  //    MAX_VCURV = 0.0016. A raised cosine of amplitude a over length L is
  //    a/2·(1 − cos(2πu/L)), whose peak |y''| is a/2·(2π/L)², so the ceiling is
  //    a ≤ 2·0.0016·(L/2π)². Anything over it is silently flattened away by
  //    `limitVerticalCurvature`, which is the trap: the element still exists,
  //    the road still builds, and the blind crest the corner behind it depends
  //    on simply is not there.
  //
  //    The EFFECTIVE length is min(element length, crestLen) — `integrateLayout`
  //    clamps the bump to the element it sits on. Note the asymmetry that makes
  //    this easy to get wrong: the element length is in SCALED metres while
  //    `crestLen` is used unscaled, so they are compared in real metres and
  //    `crestLen` is already a real-world figure.
  //
  //    A `free` straight's real length is the SOLVED one, not the authored one
  //    (see the header), so take it from the solve — a crest authored on a free
  //    straight whose solve came in short would otherwise pass a check made
  //    against a length the road never has.
  let freeIdx = 0;
  for (const e of circuit) {
    const isFree = !!e.free && e.angle === undefined;
    const elemLen = e.angle !== undefined
      ? (e.radius ?? 0) * SCALE * Math.abs(e.angle) * DEG + (e.spiral ?? 0) * SCALE
      : (isFree ? (cl.lens[freeIdx] ?? 0) : (e.straight ?? 0) * SCALE);
    if (isFree) freeIdx++;
    const a = e.crest ?? 0;
    if (a <= 0) continue;
    const L = Math.min(elemLen, e.crestLen ?? 380);
    const maxA = 2 * 0.0016 * (L / (2 * Math.PI)) ** 2;
    if (a > maxA) {
      errors.push(`${e.name}: crest ${a} m over an effective ${L.toFixed(0)} m exceeds ` +
        `${maxA.toFixed(1)} m — the vertical-curvature limiter will flatten it away. ` +
        `Lengthen crestLen; raising crest against a fixed length does nothing.`);
    }
  }

  const p = integrateLayout(circuit, cl.lens, true);
  let planLength = 0;
  for (let i = 0; i < p.x.length; i++) {
    const j = (i + 1) % p.x.length;
    planLength += Math.hypot(p.x[j] - p.x[i], p.z[j] - p.z[i]);
  }

  // 10. the venue envelope must still fit inside the far-field wall.
  //
  //     Limit 8 has always been `chebyshev + 26 m batter < 1690`, where 26 m is
  //     RoadNetwork's BATTER_W and 1690 m is where Terrain's far-field
  //     cross-fade begins — and the fade uses the CHEBYSHEV radius, not hypot,
  //     so a corner of the plan is the binding case. A circuit venue adds up to
  //     55 m of graded envelope INSIDE that batter, so the margin drops by 55 m
  //     and the check has to move with it. Marchbank is the long one.
  //
  //     This is asserted at module load rather than found in a screenshot,
  //     because the failure mode is the outer wall of a braking zone quietly
  //     dissolving into the far-field cross-fade — which looks like fog.
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < p.x.length; i++) {
    if (p.x[i] < minX) minX = p.x[i]; if (p.x[i] > maxX) maxX = p.x[i];
    if (p.z[i] < minZ) minZ = p.z[i]; if (p.z[i] > maxZ) maxZ = p.z[i];
  }
  // `designCircuit` recentres on the bbox midpoint, so the Chebyshev radius of
  // the recentred plan is exactly half the larger bbox side.
  const chebyshev = Math.max(maxX - minX, maxZ - minZ) * 0.5;
  const info = CIRCUITS.find((c) => c.id === id);
  const env = info ? maxEnvelope(info.venueProfile) : 0;
  const reach = chebyshev + env + BATTER_W;
  if (reach >= FAR_FIELD_WALL) {
    errors.push(`plan reaches ${reach.toFixed(0)} m (chebyshev ${chebyshev.toFixed(0)} ` +
      `+ envelope ${env} + batter ${BATTER_W}) — over the ${FAR_FIELD_WALL} m far-field wall`);
  }

  return {
    id,
    ok: errors.length === 0,
    errors,
    angleSum,
    freeCount,
    det: cl.det,
    residual: cl.residual,
    solved: cl.lens,
    planLength,
  };
}

/**
 * Every layout is validated at module load — in dev, in production, in the
 * offline harness and in the capture probe alike. It costs about a millisecond
 * (two integrations of ~600 design points) and it is the only thing standing
 * between a one-character edit to an element list and a circuit that looks fine
 * in a screenshot but has a 500 m tear in it.
 *
 * It logs rather than throws: a data typo should fail loudly in every console
 * and in `tools/capture.mjs`'s console-error gate, not white-screen the game.
 *
 * THE TRY/CATCH IS THE POINT, and it was missing. `validateCircuit` promises
 * not to throw but it cannot keep that promise on arbitrary data:
 * `integrateLayout` dereferences `circuit[circuit.length - 1].hw`, so an
 * element list edited down to empty throws a TypeError HERE, at module scope,
 * before `main()` is ever called — the module graph fails to evaluate, no
 * script runs, and the page is blank. The one construct standing between a data
 * typo and a plausible-looking road would have been the thing that white-screens
 * the game it exists to protect.
 */
for (const c of CIRCUITS) {
  try {
    const v = validateCircuit(c.id);
    if (!v.ok) console.error(`[circuits] "${c.id}" is invalid:\n  ${v.errors.join('\n  ')}`);
  } catch (err) {
    console.error(`[circuits] "${c.id}" could not be validated`, err);
  }
}
