/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  Traffic — seven AI rivals that actually race.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * THREE PARTS
 *
 * 1. A RACING LINE, precomputed once at boot.
 *    The centreline is resampled every ~4 m. Each sample gets an "apex impulse"
 *    proportional to how tight the corner is, pushed a few metres downstream on
 *    slow corners so the apex is late. That impulse train is then unsharp-masked
 *    (a narrow blur minus a wide blur): the narrow blur carries the apex inside,
 *    and subtracting the wide blur produces the negative lobes on entry and exit
 *    that put the car on the outside of the road before and after the corner.
 *    That is out-in-out, for free, with no corner segmentation.
 *
 *    From the resulting line we derive its own curvature (not the centreline's),
 *    a cornering-limited speed, then relax it with alternating BACKWARD passes
 *    (braking: v² = v_next² + 2·a_brake·ds) and FORWARD passes (power-limited
 *    acceleration). The backward pass is what places the braking points — a
 *    corner 300 m ahead is already pulling the target speed down.
 *
 * 2. A LONGITUDINAL/LATERAL CAR MODEL, not spline playback.
 *    Each rival integrates its own speed from throttle/brake/drag and its own
 *    lateral offset from a spring-damper against a lateral *target*. Cornering
 *    demand (v²·κ) is checked against a per-driver grip limit; exceed it and the
 *    car washes out to the outside of the corner and picks up a visible
 *    understeer slip angle. Weight transfer drives body pitch and roll about a
 *    roll centre 0.32 m up, while the wheels stay flat on the road.
 *
 * 3. SEVEN REAL CARS FROM THE HERO'S OWN PIPELINE, IN TEN DRAW CALLS.
 *    Bodies come from `buildCarBody({ lod: 'rival', profileSeed })` in
 *    VehicleModel — the same lofting pipeline as the player's car at a coarser
 *    LOD — one call per driver with a different seed, so the seven are seven
 *    different cars rather than seven repaints of one. This file used to loft its
 *    own 19-station blockout at 3,260 triangles a car, which is the whole of the
 *    user's "the enemy cars are really awful".
 *
 *    The returned scene graph is flattened into one merged geometry per material
 *    baked into the chassis frame; the seven merged geometries that share a
 *    material then go into ONE `THREE.BatchedMesh`, which draws all seven with
 *    one program bind and one buffer bind. See "batching the field" below for
 *    why that is a BatchedMesh and not an InstancedMesh, and for how the paint
 *    stays per-driver on a shared material.
 *
 *    MEASURED, tier `high`, seven rivals (`meshStats()` reports the same numbers
 *    at runtime): 56 material objects → 8; 48 draw calls → 10; 7 shadow draws per
 *    cascade → 1; 134,280 triangles unchanged when all seven are on screen, and
 *    now culled per instance — against the colour camera and against every
 *    cascade — instead of the 57,456 wheel triangles being submitted
 *    unconditionally to all six.
 *
 * WHAT WE READ FROM OTHER SUBSYSTEMS
 *   ctx.road.sampleAt / length              — geometry, once at boot + 8×/frame
 *   ctx.race.state.phase/countdown/standings— start lights, rubber banding
 *   ctx.physics.position / telemetry        — the player as a moving obstacle
 *   ctx.env.state.daylight                  — headlights
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  WHAT WE PUBLISH — `bodies`, the car-to-car collision contract
 * ───────────────────────────────────────────────────────────────────────────
 * USER BUG (a): "the cars don't collide between them." A car is an oriented box,
 * not a point, so `RacerProgress.worldPosition` is not enough for the physics to
 * resolve a shunt against. `Traffic.bodies` is a flat `readonly CarBody[]` — one
 * entry per AI car, in `racers` order (`racerIndex === i`) — carrying the world
 * centre, the planar heading, the measured half-extents, the planar velocity and
 * the mass. Same shape of seam as the barrier segments Props publishes for
 * guardrails: the owner of the objects publishes cheap proxies, the physics owns
 * the response against the player.
 *
 * THE REFRESH GUARANTEE, which the physics may rely on:
 *  · `bodies.length === racers.length` for the life of this object, and
 *    `bodies[i]` describes `racers[i]`. Both the array and every entry are
 *    allocated ONCE, in the constructor, and thereafter only written through —
 *    nothing here allocates per frame, and a consumer may cache the array.
 *  · Every entry is rewritten inside `update()`, every frame, in EVERY phase
 *    (including 'countdown' and 'finished'), after the AI has integrated and
 *    after rival-vs-rival contact has been resolved — so a body is never more
 *    than one rendered frame behind the mesh drawn from the same state. It is
 *    the SAME pose, not an approximation of it: measured over 90 s of racing on
 *    the real circuit against the chassis transform `syncInstances` composes,
 *    the published centre is identical to the last bit and the heading to
 *    0.008 mrad (one `atan2` rounding). Only a frame in which contact was
 *    resolved differs, by up to 0.43 mm, because the push is applied to the box
 *    and re-derived from the curved road for the mesh.
 *  · `vx`/`vz` are the END-of-step planar velocity in m/s, which is what an
 *    impulse wants. Checked against the per-frame displacement of the same
 *    published centre over 37,347 car-frames: 0.47 m/s worst case (2.6 % of
 *    speed), all of it the semi-implicit integrator's own half-step asymmetry.
 *  · `halfLength` / `halfWidth` are MEASURED from the geometry the shared car
 *    builder returns (`meshStats().halfLength/halfWidth`, 2.312 m × 0.983 m at
 *    tier `high`), taken as the max over the seven profile seeds so the box
 *    bounds every car in the field. They are constant after boot.
 *  · The PLAYER is not in this array — the physics owns its own body. Rival ↔
 *    rival contact is resolved in here (`resolveContacts`); rival ↔ player is
 *    the physics' to resolve, so neither side double-counts an impulse.
 *  · `dispose()` empties the array, so a torn-down Traffic leaves no phantom
 *    colliders behind.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  THE START — a rival on the grid is FROZEN, not merely slow
 * ───────────────────────────────────────────────────────────────────────────
 * USER BUG (c): "the opponent cars move weirdly in the countdown, they should
 * remain stopped and not moving at all." They were: the longitudinal model was
 * held at v = 0 while the LATERAL model kept running, so every car spent the
 * three seconds spring-sliding from its painted box onto the racing line —
 * MEASURED at 1523.7 mm of travel and 582.0 mrad (33.3°) of heading change, with
 * a peak lateral rate of 3.05 m/s. That is a car visibly slewing sideways off its
 * grid slot, which is exactly what the user saw.
 *
 * `driveRival` now returns through `holdOnGrid()` for the whole countdown: the
 * pose fields (`s`, `u`, `lat`, `spin`, `bobPhase`) are not touched at all, and
 * every rate (`v`, `latVel`, `aLon`, `yawSlip`, `steer`, `roll`, `pitch`,
 * `wheelSlip`) is pinned to zero, so the transform `syncInstances` composes is
 * bit-identical on every frame of the countdown — no creep, no yaw, no bob, no
 * wheel rotation. Brakes are held on, which lights the brake lamps, and the
 * per-driver reaction timer is re-armed so the lights find every driver ready.
 * Contact resolution is skipped too, for the same reason. Measured after the
 * fix: 0.000 mm and 0.000 mrad across every frame of the countdown, and the
 * launch still leaves from a standstill (v = 0 until the driver's own reaction
 * has elapsed, then a normal traction-limited ramp).
 *
 * PACK MANAGEMENT — why the field is kept around the player
 *   Seven cars on a 10 km circuit will, given a couple of minutes and any pace
 *   mismatch at all, end up on the other side of the mountain: the race becomes
 *   a leaderboard of numbers with nothing to look at, and the gap column starts
 *   printing minutes on lap one. Worse, the player's own progress counter is not
 *   continuous — a session reset, a rejoin, or the capture harness re-seating
 *   the car all move it kilometres in a single frame — so any leash defined in
 *   *progress* space silently desynchronises.
 *
 *   So station keeping is defined in SPACE, on the road, and it is asymmetric:
 *     · Each car ahead of the player owns a band (34 m, 86 m, 138 m … by its
 *       place in the queue). Inside its band it races completely freely.
 *       Outside it, and only then, its speed target is held to a little under
 *       the player's own smoothed pace until it has come back — floored so a
 *       crawling player never turns the field into a rolling roadblock.
 *     · Cars *behind* only ever get +6 % to close up. The player can always win.
 *     · A detected player teleport re-forms the whole field around the car's new
 *       position, preserving the classification order, so a shot never opens on
 *       an empty road and the gap column never inherits the last shot's drift.
 *     · A car that manages to diverge past 1.5 km (a parked player) is recycled
 *       to the end of its queue after three seconds. 1.5 km is past any draw
 *       distance for a 1.9 m object, so nothing pops in view.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  HANDEDNESS — read this before touching anything that has a side.
 * ───────────────────────────────────────────────────────────────────────────
 * See the corrected block at the top of src/core/types.ts. Everything here that
 * has a side lives in ONE of two frames, and the two are never mixed:
 *
 *  · ROAD LATERAL FRAME. `off`, `Rival.lat`, `latTarget`, `GridSlot.lateral`
 *    and this file's own `kLine` are all measured along `RoadSample.right`,
 *    POSITIVE in the direction that vector points — the same axis and sign as
 *    `IRoadNetwork.projectPoint().lateral`, which the road derives from the same
 *    stored vector. `kLine > 0` therefore means "turning toward
 *    RoadSample.right".
 *
 *    Because the apex offset and the curvature sign are expressed on the SAME
 *    axis, `off = sign(k)·amp` puts the apex on the *geometric* inside of the
 *    corner whichever way the road orients `right`. That invariance is
 *    deliberate: it is the whole defence against this pass' bug.
 *
 *    To get it we take only `Math.abs(RoadSample.curvature)` from the road and
 *    derive the SIGN ourselves, from the sampled tangents and the sampled
 *    `right` vector. A change to the road's curvature *sign* convention — which
 *    is exactly what "positive = turning right" stops meaning the moment `right`
 *    flips — therefore cannot mirror the racing line.
 *
 *  · CAR LOCAL FRAME. The rival mesh is authored forward +Z, up +Y, so its
 *    local +X is the car's LEFT (`right = cross(forward, up) = −X`). The chassis
 *    basis is built as makeBasis(left, up, forward), which is right-handed
 *    (det = +1). The old pair — makeBasis(right, up, forward) with
 *    `up = forward × right` — is TWO reflections that cancel into det = +1 and a
 *    measured `up.y = −1`: not mirrored, INVERTED. Every rival would have driven
 *    the circuit upside down (and the body bob, which is applied along the same
 *    `up`, would have pushed them into the tarmac) the instant the road emitted
 *    the corrected right vector. Measured, not reasoned: see the audit note below.
 *    Rotations about local Y (steer, yaw slip) and local Z (roll) are positive
 *    toward local +X, i.e. toward the car's LEFT, so turning a road-frame
 *    quantity into one of them costs a factor of `−rightSign`. That factor
 *    appears at exactly three sites — steer, yawSlip, roll — and nowhere else.
 *
 *  `rightSign` is +1 when `RoadSample.right` really is cross(tangent, up), −1
 *  when the road emits its negation. It is MEASURED from the frame table at
 *  boot, never assumed, so this file is correct on both sides of the road
 *  owner's flip.
 *
 *  HOW THIS WAS VERIFIED. `buildRacingLine` and `gridSlot` were exported as pure
 *  functions and driven under all FOUR combinations of {right = cross(t,up),
 *  right = up×t} × {curvature signed either way}, on a synthetic closed circuit
 *  with two right-hand and two left-hand corners. At each apex the *inside* was
 *  established from the circumcentre of three centreline points — geometry, with
 *  no convention in it — and asserted against sign(off), against sign(kLine), and
 *  against |centre − apex| < |centre − centreline|. Result: the world-space apex
 *  is bit-identical across all four conventions (247.445, −1.963 on the right-
 *  hander; 0.000, 592.570 on the left-hander) and inside in every one. Inverting
 *  the apex impulse sign, dropping the −rightSign from kLine, or dropping visSign
 *  each makes those assertions fail — and fail ONLY in the two `right =
 *  cross(t,up)` cases, which is exactly why this was invisible before the flip.
 */
import * as THREE from 'three';
import type { CarBody, GameContext, ITraffic, RacerProgress, RoadSample } from '../core/types';
import { clamp, damp, lerp, smoothstep, TAU } from '../core/types';
import { textures } from '../core/Textures';
import { buildCarBody } from '../vehicle/VehicleModel';
import type { CarBuild } from '../vehicle/VehicleModel';

// ─────────────────────────────────────────────────────────── grid (shared with Race)

export interface GridSlot {
  /** Metres before the start/finish line, to the centre of the painted box. */
  back: number;
  /**
   * Signed offset from the centreline along `RoadSample.right`, positive in that
   * vector's direction. DERIVED from the local half-width, never hard-coded: the
   * circuit was re-authored from a ~9 m half-width apron down to 3.15–4.30 m, and
   * the old fixed ±2.7 m stood every car's outer flank (±2.7 + CAR_HALF_W = ±3.72)
   * on or over the tarmac edge, and 1 m outside its painted box — which is the
   * "boxed in at the start" the user photographed.
   */
  lateral: number;
}

/**
 * Grid geometry, kept in step with the boxes Props paints at the start line:
 * five rows of two, each box 2.6 m wide × 4.6 m long, the first box's near edge
 * GRID_PAINT_FIRST behind the line, rows GRID_ROW_PITCH apart, box centres at
 * ±GRID_LANE_FRAC · halfWidth. A car belongs in the MIDDLE of its box, so
 * `back` is measured to the box centre. Eight cars need four of the five rows.
 */
const GRID_PAINT_FIRST = 8;
const GRID_BOX_LEN = 4.6;
const GRID_BOX_HALF_W = 1.3;
export const GRID_ROW_PITCH = 8;
export const GRID_LANE_FRAC = 0.42;
/** Tarmac left under the outer flank of a gridded car, metres. */
const GRID_EDGE_MARGIN = 0.30;
/**
 * Lateral band a gridded car must land in, metres either side of the centreline.
 * The floor is what keeps a rival's flank out of the chase camera's shoulder and
 * gives the two cars of a row real air between them; the ceiling is a sanity cap
 * for a wide stretch. Both are inside `halfWidth` at every width the road emits
 * (3.258–4.242 m measured) after GRID_EDGE_MARGIN.
 */
const GRID_LAT_MIN = 1.60;
const GRID_LAT_MAX = 2.20;
/**
 * Outboard nudge from the painted box centre, metres. A box is 2.6 m wide for a
 * 2.04 m car, so a car may sit anywhere within ±0.28 m of the box centre and
 * still be inside its paint; taking all of that outboard buys 0.56 m of extra
 * air between the two cars of a row for free. Capped by the box edge below, so
 * the car can never be painted-outside its own box.
 */
const GRID_LANE_BIAS = 0.30;
/**
 * Grid ORDER within a row, metres. The two cars of a row stand level — Props
 * paints both boxes at the same arc length — but the second box of a row is
 * behind the first in the classification, and progress is the only thing the
 * standings sort on. 5 cm is invisible on a 4.6 m box and inside the paint, and
 * it is what makes the position board read P1…P8 down the grid instead of
 * inverting the last row on an exact tie.
 */
const GRID_LANE_ORDER = 0.05;

/** Metres from the start/finish line back to the centre of slot `index`'s box. */
export function gridBack(index: number): number {
  return GRID_PAINT_FIRST + Math.floor(index / 2) * GRID_ROW_PITCH - GRID_BOX_LEN * 0.5
    + (index % 2) * GRID_LANE_ORDER;
}

/**
 * Two-by-two grid; slot 0 is pole, sides alternate, rows are GRID_ROW_PITCH
 * apart (a 4.6 m car in an 8 m row pitch leaves 3.4 m of daylight, and the
 * row offset IS the stagger — Props paints both lanes of a row at the same arc
 * length, so offsetting one lane longitudinally would lift that car out of its
 * box, which reads far worse than a square row).
 *
 * `halfWidth` must be the tarmac half-width at THIS slot's arc length — sample
 * at `gridBack(index)` behind the line and pass `RoadSample.halfWidth`. The
 * lateral is the painted box centre pushed GRID_LANE_BIAS outboard, held inside
 * [GRID_LAT_MIN, GRID_LAT_MAX], then clamped so (a) the outer flank keeps
 * GRID_EDGE_MARGIN of tarmac under it even at MIN_HALF_WIDTH and (b) the flank
 * stays inside the painted box. Race.ts uses this same function for the player.
 */
export function gridSlot(index: number, halfWidth: number, out: GridSlot): GridSlot {
  out.back = gridBack(index);
  const box = halfWidth * GRID_LANE_FRAC;
  const tarmacCap = Math.max(0.55, halfWidth - CAR_HALF_W - GRID_EDGE_MARGIN);
  const paintCap = Math.max(0.55, box + GRID_BOX_HALF_W - CAR_HALF_W);
  const cap = Math.min(tarmacCap, paintCap, GRID_LAT_MAX);
  out.lateral = (index % 2 === 0 ? -1 : 1)
    * clamp(box + GRID_LANE_BIAS, Math.min(GRID_LAT_MIN, cap), cap);
  return out;
}

/** What `gridClearance` measured. Every distance is metres. */
export interface GridClearance {
  /** Smallest gap between any two cars' footprints. Negative = overlap. */
  minGap: number;
  minGapSlots: [number, number];
  /** Nearest distance from the chase camera's standing point to another car's body. */
  camGap: number;
  camSlot: number;
  /** Distance from that camera point to the PLAYER's own body (it is the subject). */
  camToPlayer: number;
  /** Smallest tarmac left under any car's outer flank. */
  minTarmac: number;
  /** Range of |lateral| used across the grid. */
  latMin: number;
  latMax: number;
}

/**
 * Measure the grid the layout above actually produces, on a real road, so bug 8
 * can be asserted rather than argued. Pure and unreferenced by the game loop —
 * the grid harness in the scratchpad calls it, which is what keeps the numbers in
 * the report honest and stops them drifting from the layout they describe.
 *
 * Footprints are yawed rectangles (CAR_HALF_L along the tangent, CAR_HALF_W along
 * `right`) separated by SAT, which under-reports a vertex-vertex gap — so the
 * printed minimum is a lower bound on the real clearance. The camera distance is
 * an exact point-to-OBB distance in three dimensions against a box CAR_HEIGHT
 * tall standing on the road surface.
 */
export function gridClearance(
  road: { readonly length: number; sampleAt(s: number, out: RoadSample): RoadSample },
  rs: RoadSample,
  slotCount: number,
  playerSlot: number,
  camBack: number,
  camUp: number,
): GridClearance {
  const L = road.length;
  const n = slotCount;
  // per slot: cx, cy, cz, fx, fz, rx, rz, lateral, halfWidth
  const cx: number[] = [], cy: number[] = [], cz: number[] = [];
  const fx: number[] = [], fz: number[] = [], rx: number[] = [], rz: number[] = [];
  const lat: number[] = [], hw: number[] = [];
  const slot: GridSlot = { back: 0, lateral: 0 };
  for (let i = 0; i < n; i++) {
    const s = ((-gridBack(i) % L) + L) % L;
    road.sampleAt(s, rs);
    gridSlot(i, rs.halfWidth, slot);
    cx.push(rs.position.x + rs.right.x * slot.lateral);
    cy.push(rs.position.y + rs.right.y * slot.lateral);
    cz.push(rs.position.z + rs.right.z * slot.lateral);
    fx.push(rs.tangent.x); fz.push(rs.tangent.z);
    rx.push(rs.right.x); rz.push(rs.right.z);
    lat.push(slot.lateral); hw.push(rs.halfWidth);
  }

  const radius = (i: number, ax: number, az: number) =>
    CAR_HALF_L * Math.abs(fx[i] * ax + fz[i] * az) + CAR_HALF_W * Math.abs(rx[i] * ax + rz[i] * az);

  let minGap = Infinity;
  let ga = -1, gb = -1;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = cx[j] - cx[i], dz = cz[j] - cz[i];
      let best = -Infinity;
      for (let k = 0; k < 4; k++) {
        const o = k < 2 ? i : j;
        const ax = (k & 1) === 0 ? fx[o] : rx[o];
        const az = (k & 1) === 0 ? fz[o] : rz[o];
        const d = Math.abs(dx * ax + dz * az) - radius(i, ax, az) - radius(j, ax, az);
        if (d > best) best = d;
      }
      if (best < minGap) { minGap = best; ga = i; gb = j; }
    }
  }

  // chase camera standing point: camBack behind the player along its tangent,
  // camUp above the road surface it stands on.
  const p = playerSlot;
  const camX = cx[p] - fx[p] * camBack;
  const camZ = cz[p] - fz[p] * camBack;
  const camY = cy[p] + camUp;
  const toBox = (i: number) => {
    const dx = camX - cx[i], dz = camZ - cz[i];
    const along = dx * fx[i] + dz * fz[i];
    const side = dx * rx[i] + dz * rz[i];
    const up = camY - (cy[i] + CAR_HEIGHT * 0.5);
    const ea = Math.max(0, Math.abs(along) - CAR_HALF_L);
    const es = Math.max(0, Math.abs(side) - CAR_HALF_W);
    const eu = Math.max(0, Math.abs(up) - CAR_HEIGHT * 0.5);
    return Math.hypot(ea, es, eu);
  };
  let camGap = Infinity, camSlot = -1;
  for (let i = 0; i < n; i++) {
    if (i === p) continue;
    const d = toBox(i);
    if (d < camGap) { camGap = d; camSlot = i; }
  }

  let minTarmac = Infinity, latMin = Infinity, latMax = 0;
  for (let i = 0; i < n; i++) {
    minTarmac = Math.min(minTarmac, hw[i] - Math.abs(lat[i]) - CAR_HALF_W);
    latMin = Math.min(latMin, Math.abs(lat[i]));
    latMax = Math.max(latMax, Math.abs(lat[i]));
  }

  return {
    minGap, minGapSlots: [ga, gb], camGap, camSlot, camToPlayer: toBox(p),
    minTarmac, latMin, latMax,
  };
}

export const RIVAL_COUNT = 7;
/**
 * Where the human starts: the LAST slot on the grid, so every other car is
 * AHEAD and the volume behind the player is empty road.
 *
 * BUG 8 (user: "at the start … I cannot see anything and I actually see parts of
 * the other cars floating in front of me"). The player used to start slot 4, two
 * rows from the back, which put two rivals 7.9 m BEHIND — and the chase camera
 * stands 6.5 m behind the car, so those two sat 1.57 m and 1.86 m from the
 * camera. A car is 4.6 m long, so their bodywork straddled the camera and was
 * sliced open by the 0.18 m near plane: the "floating parts".
 *
 * Pole would NOT fix it. The camera arm is 6.5 m and the row pitch is 8 m, so a
 * player on pole has row 2's nose 5.75 m back — 0.74 m in FRONT of the camera.
 * Any layout with cars behind the player fails at an 8 m row pitch; the only one
 * that passes is the player at the back. Measured, not argued: see
 * `gridClearance()` below, which the grid harness runs over the real circuit.
 *
 * It also gives the best opening frame in the game — the whole field stretching
 * away to the gantry — and seven cars to overtake instead of three.
 */
export const PLAYER_GRID_SLOT = RIVAL_COUNT;

// ─────────────────────────────────────────────────────────── tuning

/** Reference lateral acceleration of an AI car, m/s². ~1.4 g. */
const AY_BASE = 13.6;
/** Slack between the speed profile's assumption and the actual grip ceiling. */
const GRIP_HEADROOM = 1.1;
/** Reference braking deceleration, m/s². */
const A_BRAKE = 15.5;
/** Crank power, W, and mass, kg — only used for the accel curve. */
const AI_POWER = 335000;
const AI_MASS = 1330;
/** Traction-limited launch acceleration, m/s². */
const A_TRACTION = 9.2;
/** Terminal velocity of the model above, m/s (≈ 223 km/h). */
const V_TOP = 62;
/**
 * Half-extents of an AI car including a little air, metres — lateral and
 * longitudinal. These are the numbers the grid layout, its clearance clamps and
 * `gridClearance()` all measure against, so they must not be smaller than the
 * body the rival LOD actually builds. `buildMeshes` MEASURES the built body's box
 * and publishes it through `meshStats()`; the grid harness compares the two, so
 * a body that outgrows these constants is caught rather than assumed away.
 */
export const CAR_HALF_W = 1.02;
/**
 * 2.40, not 2.30. The profile seed moves the overhangs, and the longest of the
 * seven seeds measures 2.312 m — measuring only the first car (which is 2.232 m)
 * would have put a constant the grid depends on UNDER the real body. Measured
 * across the whole field at boot; see `meshStats().halfLength`.
 */
export const CAR_HALF_L = 2.40;
/** Overall height of a rival, metres — the vertical extent for camera clearance. */
export const CAR_HEIGHT = 1.28;
/** Back-compatible alias used throughout the driving model. */
const CAR_HALF = CAR_HALF_W;
/**
 * Fallbacks for the wheel radius and wheelbase. Both are MEASURED from the body
 * the shared builder returns (see `buildWheelInstances`) — the rolling radius has
 * to be the radius of the tyre actually on screen or the wheels visibly scrub,
 * and the wheelbase sets the steer angle for a given curvature. These values are
 * only used if the builder hands back fewer than four wheels.
 */
const WHEEL_R_FALLBACK = 0.34;
const WHEELBASE_FALLBACK = 2.75;
const ROLL_CENTRE = 0.32;
/** Seconds between mistake dice rolls. */
const MISTAKE_ROLL = 0.4;

/**
 * Distance past which a rival is not drawn at all, metres, by quality tier.
 *
 * This is a backstop, not the main event: per-instance frustum culling (see
 * "batching the field") is what actually removes the cars behind the camera, and
 * station keeping already holds the whole field inside PACK_NEAR + 6·PACK_STEP =
 * 346 m of the player, with PACK_RECYCLE re-seating anything past 1500 m. So on
 * `high`/`ultra` this fires only during the seconds before a recycle, and it is
 * set to the same 1500 m that constant already assumes is out of frame.
 *
 * WHAT IT COSTS AT EACH TIER. A rival is 4.6 m long, and main.ts builds the
 * camera at a 58° vertical FOV — 1.0123 rad over 1080 px, i.e. 1067 px/rad. At
 * 1500 m the whole car subtends 4.6/1500 = 3.07 mrad = 3.3 px, behind ~1.5 km of
 * aerial haze. At the `medium` cut of 1100 m it is 4.5 px and at the `low` cut of
 * 700 m it is 7.0 px — that last one IS a visible quality trade, taken
 * deliberately and only on the tier whose whole contract is to trade, and it is
 * still twice as far as any car the pack manager will normally let exist.
 *
 * The test runs against last frame's camera, because Traffic updates before
 * CameraRig. At 3 px and 1.5 km that is not a distinction anything can see.
 */
const DRAW_DIST: Record<'low' | 'medium' | 'high' | 'ultra', number> = {
  low: 700, medium: 1100, high: 1500, ultra: 1500,
};

/**
 * Sentinel handed to `buildCarBody` as the paint colour so the paint material can
 * be identified by what it IS rather than by what it is called. The builder uses
 * `opts.paint` for exactly one material; every other colour in a rival's set is a
 * literal in VehicleModel and none of them is this. Found by colour, the shared
 * paint material survives a rename in that file; found by name, it would not.
 * (The name is still used as a fallback.)
 */
const PAINT_PROBE = 0x3ea7c9;
const PAINT_NAME = 'rivalPaint';

// ── field discipline (see "PACK MANAGEMENT" in the header)
/** Where the closest car ahead of the player is allowed to settle, metres. */
const PACK_NEAR = 34;
/** Metres between successive cars in the queue ahead. */
const PACK_STEP = 52;
/**
 * Station keeping is proportional: `metres past the band / PACK_GAIN` is the
 * fraction of the player's pace the car gives up, capped at CATCHUP_MAX. At the
 * band edge that is zero, so there is no cliff and no visible snap; a car 250 m
 * clear of its band loses ~28 %, which closes 8 m/s at a 29 m/s pace.
 */
const PACK_GAIN = 900;
const CATCHUP_MAX = 0.28;
/** A car behind the player gains at most this fraction of pace to close up. */
const CHASE_MAX = 0.06;
/**
 * Never hold a car below this speed, m/s. This is the whole protection against
 * a rolling roadblock, and it is deliberately the *only* one: an earlier
 * version also floored the ceiling at a fraction of what the racing line
 * allowed here, which on a fast circuit is 34 m/s — five metres per second more
 * than a mid-pace player, so the field drifted 1.3 km clear in three minutes
 * while the leash reported itself as engaged. The leash is only ever applied
 * when it is *below* the speed the car already wanted, so it can never make a
 * car slower than the corner it is in.
 */
const LEASH_MIN_V = 18;
/** Metres of divergence past which a car is no longer in any frame, ever. */
const PACK_RECYCLE = 1500;
/** Seconds it has to stay that far away before we re-seat it. */
const PACK_RECYCLE_T = 3;
/** Absolute lateral the re-seated cars take, metres — off-centre reads as racing. */
const PACK_LATERAL = 2.2;
/**
 * A re-form needs BOTH a world-space discontinuity (the car was moved, not
 * driven — the nearest-point projection can jump on its own where two stretches
 * of road pass close together, and that must not scatter the field) and an
 * arc-length step this big.
 */
const TELEPORT_S = 40;
/**
 * Threshold for "Race just re-anchored the player's progress counter". It has to
 * be under TELEPORT_S so it always catches the re-anchor that follows a re-form
 * — Traffic runs before Race in the frame, so the re-form necessarily seats the
 * field against a progress value that is one frame stale, and this is what pays
 * that back. A clamped frame at 250 km/h moves the counter 7 m, so 25 is a
 * threshold nothing but a re-anchor can cross.
 */
const TELEPORT_U = 25;

// ── rival ↔ rival contact (USER BUG (a): "the cars don't collide between them")
/**
 * Fraction of the measured overlap pushed out per iteration, and how many
 * iterations. Resolving a fraction rather than all of it, twice, keeps a
 * three-car sandwich from ping-ponging between its two neighbours: the residual
 * carries into the next frame instead of being flung out in one step. Two
 * iterations over 21 pairs is ~40 SAT tests a frame for the whole field.
 */
const CONTACT_RESOLVE = 0.6;
const CONTACT_ITERS = 2;
/**
 * Restitution of a car-to-car hit. Cars are not billiard balls: 0.12 gives a
 * nudge and a scrape, not a bounce, which is what an arcade racer wants and what
 * keeps a light touch from launching a rival off the circuit.
 */
const CONTACT_RESTITUTION = 0.12;
/**
 * Fraction of the tangential (scraping) relative velocity killed per contact —
 * panels rubbing along each other, and the reason a side-by-side scrape drags
 * both cars' speed instead of leaving them frictionless.
 */
const CONTACT_FRICTION = 0.22;
/** Ceiling on the lateral velocity a single knock can impart, m/s. */
const CONTACT_LAT_MAX = 5.0;
/**
 * Tarmac left under the outer flank after a contact push, metres. A shunt may
 * put a wheel on the kerb; it may not post a car into the scenery, so the
 * post-contact lateral is clamped to the tarmac edge plus this much overhang.
 */
const CONTACT_EDGE_SLACK = 0.35;

/**
 * The field. `profileSeed` is handed straight to `buildCarBody`, which perturbs
 * a few station scalars with it — so these are seven different silhouettes, not
 * seven repaints of one, which was the other half of why the rivals read as
 * placeholder. The seeds are spread rather than 0..6 so neighbouring cars on the
 * grid do not get neighbouring perturbations. Paints are seven distinct hues
 * across the wheel, at road-car saturation.
 */
const DRIVERS: {
  name: string; color: number; rim: number; seed: number; pace: number; grip: number;
  aggro: number; consistency: number; reaction: number;
}[] = [
  { name: 'V. KOSTA',  color: 0xd8dde3, rim: 0x2e3136, seed: 1301, pace: 1.021, grip: 1.020, aggro: 0.78, consistency: 0.93, reaction: 0.17 },
  { name: 'R. MAEDA',  color: 0x1b6fd6, rim: 0xffffff, seed:  277, pace: 1.012, grip: 1.008, aggro: 0.55, consistency: 0.97, reaction: 0.21 },
  { name: 'L. FERRAN', color: 0xc21f2c, rim: 0x26262a, seed: 5849, pace: 1.004, grip: 1.002, aggro: 0.90, consistency: 0.80, reaction: 0.15 },
  { name: 'T. BLOM',   color: 0x18a05a, rim: 0xf2c377, seed:  914, pace: 0.997, grip: 0.996, aggro: 0.42, consistency: 0.95, reaction: 0.26 },
  { name: 'A. SILVA',  color: 0xe4a412, rim: 0x303034, seed: 3163, pace: 0.991, grip: 0.990, aggro: 0.70, consistency: 0.84, reaction: 0.19 },
  { name: 'D. NOVAK',  color: 0x6a35b8, rim: 0xe8e8ec, seed: 4402, pace: 0.985, grip: 0.986, aggro: 0.61, consistency: 0.88, reaction: 0.24 },
  { name: 'K. OYELE',  color: 0x18b6c4, rim: 0x5b5e66, seed: 2088, pace: 0.980, grip: 0.982, aggro: 0.34, consistency: 0.90, reaction: 0.30 },
];

// ─────────────────────────────────────────────────────────── module scratch

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _rgt = new THREE.Vector3();
/** The car's LEFT — the world direction of the mesh's local +X. See HANDEDNESS. */
const _lft = new THREE.Vector3();
const _upv = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e1 = new THREE.Euler();
const _m1 = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _m3 = new THREE.Matrix4();
const _basis = new THREE.Matrix4();
const _nrmMat = new THREE.Matrix3();
const _col = new THREE.Color();
const _one = new THREE.Vector3(1, 1, 1);
const _axisY = new THREE.Vector3(0, 1, 0);
/** Boot-time only: measuring the frame the shared car builder authored in. */
const _box = new THREE.Box3();
/** Boot-time only: source-vertex → merged-vertex remap in `Builder.add`. */
let _remap = new Int32Array(4096);

// ─────────────────────────────────────────────────────────── geometry helpers

/** Tiny append-only mesh builder. Everything the rivals are made of goes here. */
class Builder {
  pos: number[] = [];
  nrm: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  /** Colour applied to every vertex pushed from now on. */
  private cr = 1;
  private cg = 1;
  private cb = 1;
  private tinted = false;

  tint(r: number, g: number, b: number): void {
    this.cr = r; this.cg = g; this.cb = b;
    this.tinted = true;
  }

  vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number): number {
    const i = this.pos.length / 3;
    this.pos.push(x, y, z);
    this.nrm.push(nx, ny, nz);
    this.uv.push(u, v);
    this.col.push(this.cr, this.cg, this.cb);
    return i;
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  /**
   * Transform an existing BufferGeometry into this builder. `start`/`count`
   * select a slice of the index buffer, which is how a multi-material mesh's
   * `geometry.groups` are split apart. A `color` attribute on the source is
   * carried through, because a material built with `vertexColors` would shade
   * wrong if we dropped it. Winding is preserved; a mirroring matrix (negative
   * determinant) has its triangles reversed so the merged geometry stays
   * front-facing.
   */
  add(g: THREE.BufferGeometry, m: THREE.Matrix4, start = 0, count = -1): void {
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const t = g.getAttribute('uv');
    const c = g.getAttribute('color');
    _nrmMat.getNormalMatrix(m);
    if (c) this.tinted = true;
    // Emit ONLY the vertices this index slice references, remapped. A rival's
    // body arrives as one geometry with three material groups; copying the whole
    // vertex buffer once per group tripled the vertex count (measured: 671k
    // vertices for 81k triangles) and left two thirds of it unreferenced.
    if (_remap.length < p.count) _remap = new Int32Array(p.count * 2);
    _remap.fill(-1, 0, p.count);
    const emit = (i: number): number => {
      const seen = _remap[i];
      if (seen >= 0) return seen;
      _v1.fromBufferAttribute(p, i).applyMatrix4(m);
      if (n) _v2.fromBufferAttribute(n, i).applyMatrix3(_nrmMat).normalize();
      else _v2.set(0, 1, 0);
      const cr = this.cr, cg = this.cg, cb = this.cb;
      if (c) { this.cr = c.getX(i); this.cg = c.getY(i); this.cb = c.getZ(i); }
      const id = this.vertex(
        _v1.x, _v1.y, _v1.z, _v2.x, _v2.y, _v2.z, t ? t.getX(i) : 0, t ? t.getY(i) : 0,
      );
      this.cr = cr; this.cg = cg; this.cb = cb;
      _remap[i] = id;
      return id;
    };
    const flip = m.determinant() < 0;
    const ix = g.getIndex();
    const total = ix ? ix.count : p.count;
    const s = Math.max(0, start);
    const e = count < 0 ? total : Math.min(total, s + count);
    for (let i = s; i + 3 <= e; i += 3) {
      const a = emit(ix ? ix.getX(i) : i);
      const b = emit(ix ? ix.getX(i + 1) : i + 1);
      const d = emit(ix ? ix.getX(i + 2) : i + 2);
      if (flip) this.idx.push(a, d, b);
      else this.idx.push(a, b, d);
    }
  }

  get triangles(): number {
    return this.idx.length / 3;
  }

  toGeometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.tinted) g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ─────────────────────────────────────── consuming the shared car builder
//
// BUG 7 (user: "the 'enemy' car are really awful, nothing like our car or a
// sports car that I have ever seen"). This file used to loft its own 19-station
// blockout — 3,260 triangles a car against the hero's ~245,000 — because the
// original brief told it to build one cheap shared mesh and NOT to import
// VehicleModel. That was the wrong call: the rivals are on screen constantly and
// a player does not grade them on a different curve. The blockout is gone; the
// bodies now come from `buildCarBody({ lod: 'rival', profileSeed, paint })`, the
// hero's own lofting pipeline at a coarser LOD, with a different `profileSeed`
// and a different paint per driver so the seven read as seven different cars.
//
// WHAT WE DO WITH WHAT IT RETURNS, and why. The builder returns a scene graph;
// a scene graph is not a draw-call budget. Every mesh in it is flattened into ONE
// merged geometry per material, baked into the chassis frame — so a rival costs
// exactly as many draw calls as it has distinct materials, whatever hierarchy the
// builder happens to use. The four wheels are pulled out first (they have to spin
// and steer) and merged ONCE into a shared geometry used by all 28 wheels,
// because wheels do not vary with the profile seed.
//
// Nothing is assumed about the frame the builder authors in: the group's bounding
// box is MEASURED and the body is shifted so the tyres stand on y = 0, which is
// the frame the road transform below expects.
//
// ─────────────────────────────────────────────────────────────────────────────
//  BATCHING THE FIELD — one material set, one draw call per material
// ─────────────────────────────────────────────────────────────────────────────
//
// `buildCarBody` mints a fresh material set per call, so seven calls used to
// leave 7 × 8 = 56 material objects alive, 44 of them drawn. Only ONE set is kept
// now; cars 1..6 have theirs disposed on the way out and their merged geometries
// re-pointed at car 0's, matched by material name (with the paint matched by a
// sentinel colour rather than by name, so a rename in VehicleModel cannot
// silently break it).
//
// WHAT THAT COSTS AND WHAT IT BUYS. MEASURED, on an M4 through ANGLE/Metal, not
// assumed. three's program cache is keyed on the material's *parameter set* plus
// `customProgramCacheKey()` — never on material identity — and `color` is a
// uniform, not a key. So the seven sets already collapsed to SEVEN programs, not
// fifty-six; sharing them takes the field to EIGHT (the extra one is the batched
// tail lamp's `USE_COLOR_ALPHA` variant). Anyone chasing `renderer.info.programs`
// through this file is chasing the wrong number.
//
// What the collapse actually buys is 56 → 8 material objects — 56 → 8 per-draw
// uniform refreshes — and, the real point, it makes the seven bodies BATCHABLE,
// because a batch takes exactly one material. That is worth 48 → 10 draw calls
// in the colour pass and 7 → 1 in every shadow cascade.
//
// WHY BatchedMesh AND NOT InstancedMesh. An InstancedMesh needs one geometry for
// every instance, and the seven bodies are seven different geometries: the
// profile seed moves the overhangs, the roof, the beltline and the arches, which
// is what stops the field reading as one car repainted seven times. `BatchedMesh`
// takes N *different* geometries into one buffer and draws them with a single
// multi-draw, so the silhouettes survive and the seven still cost one call.
//
// PER-DRIVER PAINT ON A SHARED MATERIAL. The shared paint material is white and
// the driver's hue is a per-instance colour (`setColorAt`), which three feeds
// through `vColor` into `diffuseColor` — arithmetically identical to setting
// `material.color`, and verified against a control mesh: material.color =
// #c21f2c renders (190, 30, 43), and a white material with instance colour
// #c21f2c renders (190, 30, 43).
//
// PER-DRIVER BRAKE LIGHTS ON A SHARED MATERIAL. Instance colour multiplies the
// DIFFUSE term, which is the wrong term for a lamp: the tail lamp's read comes
// from its emissive. One `onBeforeCompile` patch on the one shared tail material
// (`patchLampEmissive`, cache key CONSTANT — it is the same string for every
// instance, so it costs one program) moves that multiply onto
// `totalEmissiveRadiance` instead and drops the diffuse tint, so the seven cars
// still brake independently. Headlights need no such thing: their level was
// already the same number for the whole field (it is a function of daylight
// only), so it stays an ordinary uniform on the shared material.
//
// CULLING. Every batch runs with `perObjectFrustumCulled`, which tests each
// instance's own bounding sphere against the current camera — the colour camera
// AND, through `onBeforeShadow`, every shadow cascade. That is strictly better
// than what the wheels had (`frustumCulled = false` on the InstancedMeshes, so
// all 28 were submitted to all six cameras every frame however far behind the
// player they were) and equal to what the body nodes had. A distance cull on top
// (`DRAW_DIST`) drops a rival entirely past the point where it is a few pixels.
//
// THE ONE THING THIS COSTS, stated rather than buried. A batch is one object, so
// three sorts it against the other transparent objects by ONE depth — the batch's
// own origin — where seven separate glass meshes each sorted by their own car's
// position. Inside the batch the seven panes are still sorted exactly (BatchedMesh
// orders its instances back-to-front for a transparent material), and the rival
// glass is `depthWrite: false` behind bodywork that has already written depth, so
// the only case that can differ is a rival windscreen seen THROUGH another
// transparent surface at the same `renderOrder`. That is one blend ordering on
// 0.15-opacity dark glass, traded for six draw calls.

/** One flattened, ready-to-draw part: a merged geometry plus its material. */
interface FlatPart {
  mat: THREE.Material;
  geo: THREE.BufferGeometry;
  /** Triangles in the merged geometry. */
  tris: number;
  /**
   * Largest `renderOrder` of the meshes that fed this part. The rival's glass is
   * transparent with `depthWrite: false` and ships at renderOrder 3; merging
   * without carrying that over would sort it against the opaque pass and put the
   * windscreen behind the interior.
   */
  renderOrder: number;
}

/** True if `o` is `root` or a descendant of it. */
function isUnder(o: THREE.Object3D, root: THREE.Object3D): boolean {
  let p: THREE.Object3D | null = o;
  while (p) {
    if (p === root) return true;
    p = p.parent;
  }
  return false;
}

const _flatMap = new Map<THREE.Material, Builder>();
const _flatOrder = new Map<THREE.Material, number>();
const _flatInv = new THREE.Matrix4();
const _flatLocal = new THREE.Matrix4();
const _flatShift = new THREE.Matrix4();

/**
 * Merge every mesh under `root` into one geometry per material, expressed in
 * `root`'s own frame and then translated by `yShift`. Subtrees listed in `skip`
 * (and anything under them) are left out; if `only` is given, nothing outside
 * those subtrees is taken. Multi-material meshes are split on `geometry.groups`.
 *
 * `only` matters: pulling a caliper out of a wheel has to be done with the WHEEL
 * as the frame, because the caliper's offset from the hub is part of what we are
 * baking. Flattening the caliper against itself would drop that offset and stack
 * it on the axle.
 *
 * Source geometries are NOT disposed here — the caller owns that decision,
 * because the builder may be sharing them between cars.
 */
function flattenByMaterial(
  root: THREE.Object3D,
  skip: readonly THREE.Object3D[],
  yShift: number,
  out: FlatPart[],
  only: readonly THREE.Object3D[] | null = null,
): void {
  root.updateMatrixWorld(true);
  _flatInv.copy(root.matrixWorld).invert();
  _flatShift.makeTranslation(0, yShift, 0);
  _flatMap.clear();
  _flatOrder.clear();
  root.traverse((o: THREE.Object3D) => {
    const mesh = o as THREE.Mesh;
    if (!(mesh as unknown as { isMesh?: boolean }).isMesh) return;
    if (!mesh.geometry || !mesh.geometry.getAttribute('position')) return;
    for (const s of skip) if (isUnder(o, s)) return;
    if (only) {
      let inside = false;
      for (const s of only) if (isUnder(o, s)) { inside = true; break; }
      if (!inside) return;
    }
    _flatLocal.multiplyMatrices(_flatInv, mesh.matrixWorld);
    _flatLocal.premultiply(_flatShift);
    const take = (m: THREE.Material, start?: number, count?: number) => {
      let b = _flatMap.get(m);
      if (!b) { b = new Builder(); _flatMap.set(m, b); }
      b.add(mesh.geometry, _flatLocal, start, count);
      _flatOrder.set(m, Math.max(_flatOrder.get(m) ?? 0, mesh.renderOrder));
    };
    const mats = mesh.material;
    if (Array.isArray(mats)) {
      const groups = mesh.geometry.groups;
      if (groups && groups.length) {
        for (const g of groups) {
          const m = mats[g.materialIndex ?? 0];
          if (m) take(m, g.start, g.count);
        }
      } else if (mats[0]) take(mats[0]);
    } else if (mats) take(mats);
  });
  for (const [mat, b] of _flatMap) {
    if (b.triangles === 0) continue;
    out.push({ mat, geo: b.toGeometry(), tris: b.triangles, renderOrder: _flatOrder.get(mat) ?? 0 });
  }
  _flatMap.clear();
  _flatOrder.clear();
}

const LAMP_NONE = 0;
const LAMP_HEAD = 1;
const LAMP_TAIL = 2;

/**
 * Which lamp, if any, a flattened part is. Name first — a builder that names its
 * materials is telling us the answer — then a geometric fallback for one that
 * does not: a small part, at one end of the car, on an emissive or unlit
 * material. Getting this wrong costs a lamp that does not light; it cannot
 * corrupt anything, and the additive coronas below carry the brake-light read
 * on their own if every test here fails.
 */
function classifyLamp(mat: THREE.Material, geo: THREE.BufferGeometry): number {
  const n = `${mat.name} ${(mat as unknown as { userData?: { role?: string } }).userData?.role ?? ''}`
    .toLowerCase();
  if (/tail|brake|stop|rear.?lamp|rear.?light/.test(n)) return LAMP_TAIL;
  if (/head|drl|beam|front.?lamp|front.?light/.test(n)) return LAMP_HEAD;
  const bb = geo.boundingBox;
  if (!bb) return LAMP_NONE;
  const em = (mat as unknown as { emissive?: THREE.Color }).emissive;
  const bright = (em && (em.r + em.g + em.b) > 0.02)
    || (mat as unknown as { isMeshBasicMaterial?: boolean }).isMeshBasicMaterial === true;
  if (!bright) return LAMP_NONE;
  const zLen = bb.max.z - bb.min.z;
  const zMid = (bb.max.z + bb.min.z) * 0.5;
  if (zLen > 1.2) return LAMP_NONE;                 // a whole flank, not a lamp
  if (zMid > 1.2) return LAMP_HEAD;
  if (zMid < -1.2) return LAMP_TAIL;
  return LAMP_NONE;
}

// ─────────────────────────────────────────────── batching (see the header note)

/** One geometry in a batch, plus every instance slot that draws it. */
interface BatchEntry {
  geo: THREE.BufferGeometry;
  slots: number[];
  tris: number;
}

/** Everything that will become one `BatchedMesh`: one material, N geometries. */
interface BatchGroup {
  mat: THREE.Material;
  entries: BatchEntry[];
  /** Unique triangles across the entries (each geometry counted once). */
  tris: number;
  /** Triangles actually submitted when every slot is visible. */
  drawn: number;
  renderOrder: number;
}

/** A built batch and the slot → instance-id table that addresses it. */
interface RivalBatch {
  mesh: THREE.BatchedMesh;
  /** slot → instance id, −1 where that slot has no geometry in this batch. */
  inst: Int32Array;
  mat: THREE.Material;
}

function batchGroup(map: Map<THREE.Material, BatchGroup>, mat: THREE.Material): BatchGroup {
  let g = map.get(mat);
  if (!g) {
    g = { mat, entries: [], tris: 0, drawn: 0, renderOrder: 0 };
    map.set(mat, g);
  }
  return g;
}

/** Add `geo` to `g` for the given instance slots. One geometry, N instances. */
function batchAdd(g: BatchGroup, geo: THREE.BufferGeometry, tris: number, slots: number[]): void {
  g.entries.push({ geo, slots: slots.slice(), tris });
  g.tris += tris;
  g.drawn += tris * slots.length;
}

/**
 * Make ONE shared emissive material carry a per-rival brake light.
 *
 * A `BatchedMesh` with a colours texture makes three define `USE_COLOR_ALPHA`,
 * which puts the per-instance colour in `vColor` and multiplies it into
 * `diffuseColor`. That is the wrong term for a lamp — the tail lamp reads by its
 * emissive, and its lens base colour (0x2a0304) must not be scaled by the brake
 * level or a hard stop turns the lens pink. So the multiply is moved: the diffuse
 * tint is dropped and `totalEmissiveRadiance` picks it up instead, which is
 * exactly what `emissiveIntensity` used to do per material.
 *
 * `customProgramCacheKey` returns a CONSTANT string, so this patch costs one
 * program for the whole field however many cars use it. The injected code is
 * guarded on `USE_COLOR_ALPHA` so the material still compiles if it is ever drawn
 * outside a coloured batch.
 */
function patchLampEmissive(m: THREE.Material): void {
  const any = m as unknown as {
    onBeforeCompile: (s: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => void;
    customProgramCacheKey?: () => string;
  };
  const prev = any.onBeforeCompile;
  const prevKey = any.customProgramCacheKey;
  any.onBeforeCompile = (shader, renderer) => {
    if (prev) prev.call(m, shader, renderer);
    if (shader.fragmentShader.indexOf('vec3 totalEmissiveRadiance = emissive;') < 0) return;
    shader.fragmentShader = shader.fragmentShader
      .replace(
        'vec3 totalEmissiveRadiance = emissive;',
        '#if defined( USE_COLOR_ALPHA )\n'
          + '\tvec3 totalEmissiveRadiance = emissive * vColor.rgb;\n'
          + '#else\n'
          + '\tvec3 totalEmissiveRadiance = emissive;\n'
          + '#endif',
      )
      // the instance colour is the lamp LEVEL, not a paint tint
      .replace('#include <color_fragment>', '');
  };
  any.customProgramCacheKey = () => (prevKey ? prevKey.call(m) : '') + '|hdrivallamp';
}

/**
 * Set a lamp's brightness whatever kind of material it turned out to be. On an
 * emissive material only the INTENSITY is driven: the hue is the car-model
 * owner's art direction (0xff0810 on the tail, 0xdfeaff on the head) and
 * overwriting it every frame would quietly repaint their lamps. `r,g,b` is only
 * used for an unlit material, which has no emissive term to scale.
 */
function driveLamp(mat: THREE.Material, level: number, r: number, g: number, b: number): void {
  const m = mat as unknown as {
    emissive?: THREE.Color; emissiveIntensity?: number; color?: THREE.Color;
  };
  if (m.emissive && m.emissiveIntensity !== undefined) m.emissiveIntensity = level;
  else if (m.color) m.color.setRGB(r * level, g * level, b * level);
}

// ─────────────────────────────────────────────────────────── the rival

class Rival {
  readonly prog: RacerProgress;
  /** Arc length along the centreline, metres. */
  s = 0;
  /** Unwrapped progress from the grid — matches Race's player counter. */
  u = 0;
  v = 0;
  /** Lateral deviation from the racing line, metres (positive = right). */
  lat = 0;
  latVel = 0;
  latTarget = 0;
  /**
   * The car's planar velocity resolved in the ROAD frame, m/s: along the tangent
   * and along `RoadSample.right`. `v` is the speed along the *racing line*, which
   * is longer than the centreline by `stretch`, and the line's own drift adds a
   * lateral component — so these are what actually gets published as `CarBody.vx
   * / vz` and what the contact impulse is applied to. Written by `driveRival`,
   * zero while held on the grid.
   */
  vAlong = 0;
  vLat = 0;
  throttle = 0;
  brake = 0;
  aLon = 0;
  ayLoad = 0;
  yawSlip = 0;
  steer = 0;
  spin = 0;
  wheelSlip = 0;
  pitch = 0;
  roll = 0;
  bobPhase = 0;
  /** Remaining duration of the current mistake, seconds. */
  mistake = 0;
  mistakeKind = 0;
  mistakeCd = 10;
  /** Countdown reaction timer. */
  launch = 0;
  rubber = 1;
  gripNow = 1;
  seed = 1;
  lastGapAhead = 999;
  yawVis = 0;
  finished = false;
  /** Signed shortest along-road distance from the player, metres (+ = ahead). */
  sd = 0;
  /** Place in the queue ahead of the player, 0 = closest. −1 when behind. */
  packRank = -1;
  /** Place in the queue behind the player, 0 = closest. */
  backRank = 0;
  /** Seconds spent further than PACK_RECYCLE from the player. */
  diverge = 0;

  constructor(
    readonly index: number,
    readonly name: string,
    readonly color: number,
    readonly pace: number,
    readonly gripK: number,
    readonly aggro: number,
    readonly consistency: number,
    readonly reaction: number,
  ) {
    this.prog = {
      name, progress: 0, lap: 1, position: index + 1, isPlayer: false,
      worldPosition: new THREE.Vector3(),
    };
    this.seed = 0x9e3779b9 ^ (index * 0x85ebca6b);
  }

  /** xorshift32 — deterministic per driver, no allocation. */
  rand(): number {
    let x = this.seed | 0;
    x ^= x << 13; x |= 0;
    x ^= x >>> 17;
    x ^= x << 5; x |= 0;
    this.seed = x;
    return ((x >>> 0) % 100000) / 100000;
  }
}

// ────────────────────────────────────────────── racing line (pure & testable)

/** Everything the AI needs to know about the line, precomputed once at boot. */
export interface RacingLine {
  N: number;
  ds: number;
  /** Lateral offset of the line from the centreline, along `RoadSample.right`. */
  off: Float32Array;
  /** d(off)/ds. */
  dOff: Float32Array;
  /** Curvature of the LINE, positive = turning toward `RoadSample.right`. */
  kLine: Float32Array;
  /** Speed the line supports, m/s. */
  vRef: Float32Array;
  hw: Float32Array;
  /**
   * +1 when `RoadSample.right` is the true visual right, cross(tangent, up);
   * −1 when the road emits its negation. MEASURED from the frame table, never
   * assumed — see the HANDEDNESS block at the top of this file.
   */
  rightSign: number;
}

/** Minimum the line builder needs from the road; keeps it unit-testable. */
export interface LineSource {
  readonly length: number;
  sampleAt(s: number, out: RoadSample): RoadSample;
}

function wrapPi(a: number): number {
  let x = a;
  while (x > Math.PI) x -= TAU;
  while (x < -Math.PI) x += TAU;
  return x;
}

/**
 * Build the out-in-out racing line, its curvature and its speed profile.
 *
 * HANDEDNESS. The only handed inputs are `RoadSample.right` (an axis) and the
 * *sign* of the turn. The sign is derived here from the geometry — never read
 * from `RoadSample.curvature`, whose sign convention is defined against
 * whichever way the road happens to orient `right` — so an apex offset of
 * `sign(k)·amp` lands on the geometric inside of the corner either way. Only
 * `Math.abs(RoadSample.curvature)` is consumed, and magnitude has no handedness.
 */
export function buildRacingLine(road: LineSource, rs: RoadSample): RacingLine {
  const L = Math.max(200, road.length);
  const N = Math.max(64, Math.round(L / 4));
  const ds = L / N;

  const off = new Float32Array(N);
  const dOff = new Float32Array(N);
  const kLine = new Float32Array(N);
  const vRef = new Float32Array(N);
  const hw = new Float32Array(N);

  const px = new Float64Array(N), pz = new Float64Array(N);
  const rx = new Float64Array(N), rz = new Float64Array(N);
  const curAbs = new Float64Array(N), bank = new Float64Array(N);
  const tHead = new Float64Array(N);
  /**
   * Σ dot(right, up × tangent). `up × tangent` is +X at heading 0, so this sum
   * is strongly positive when the road emits the legacy (mirrored) right and
   * strongly negative when it emits cross(tangent, up). Summing the whole
   * circuit rather than testing one frame makes it immune to a flat spot.
   */
  let handAcc = 0;

  for (let i = 0; i < N; i++) {
    road.sampleAt(i * ds, rs);
    px[i] = rs.position.x; pz[i] = rs.position.z;
    rx[i] = rs.right.x; rz[i] = rs.right.z;
    curAbs[i] = Math.abs(rs.curvature);
    bank[i] = rs.banking;
    hw[i] = rs.halfWidth;
    tHead[i] = Math.atan2(rs.tangent.x, rs.tangent.z);
    handAcc += rs.right.x * rs.tangent.z - rs.right.z * rs.tangent.x;
  }
  // rightSign = +1 ⇒ RoadSample.right === cross(tangent, up) (the true visual
  // right, −X at heading 0). rightSign = −1 ⇒ it is up × tangent (+X), the old
  // mirrored definition.
  const rightSign = handAcc >= 0 ? -1 : 1;

  // ── 0. signed centreline curvature in the ROAD LATERAL frame.
  //    dθ/ds with θ = atan2(tx, tz) is positive when the tangent swings toward
  //    +X, i.e. toward `up × tangent`, i.e. toward −rightSign·right. Multiplying
  //    by −rightSign therefore expresses it as "positive = toward right".
  //    Magnitude comes from the road's analytic curvature (already smoothed
  //    there); only the sign is ours, and it is taken from a blurred heading rate
  //    so a straight cannot dither it.
  const rate = new Float64Array(N);
  const tmp = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const a = (i + N - 1) % N, b = (i + 1) % N;
    rate[i] = wrapPi(tHead[b] - tHead[a]) / (2 * ds);
  }
  const rateSm = new Float64Array(N);
  boxBlur(rate, rateSm, tmp, Math.max(1, Math.round(12 / ds)), 1);
  const cur = new Float64Array(N);
  for (let i = 0; i < N; i++) cur[i] = curAbs[i] * Math.sign(-rightSign * rateSm[i]);

  // ── 1. apex impulses, shifted downstream on slow corners (late apex)
  const imp = new Float64Array(N);
  const usable = new Float64Array(N);
  for (let i = 0; i < N; i++) usable[i] = Math.max(0.2, Math.min(hw[i] - CAR_HALF - 0.55, hw[i] * 0.62));
  for (let i = 0; i < N; i++) {
    const k = cur[i];
    const ak = Math.abs(k);
    // anything tighter than ~450 m radius gets the full width; 2 km radius
    // gets none, so the line does not weave down a straight
    const amp = usable[i] * smoothstep(1 / 2000, 1 / 450, ak);
    if (amp <= 0.01) continue;
    const shift = Math.round(lerp(0, 17, smoothstep(1 / 170, 1 / 50, ak)) / ds);
    const j = (i + shift) % N;
    // sign(k) points at the inside of the corner *in the same axis* off is
    // measured in, so the apex is inside whichever way `right` points.
    const val = Math.sign(k) * amp;
    if (Math.abs(val) > Math.abs(imp[j])) imp[j] = val;
  }

  // ── 2. unsharp mask → out-in-out
  const near = new Float64Array(N);
  const far = new Float64Array(N);
  boxBlur(imp, near, tmp, Math.max(1, Math.round(36 / ds)), 2);
  boxBlur(imp, far, tmp, Math.max(2, Math.round(120 / ds)), 2);
  const raw = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    raw[i] = clamp(near[i] + (near[i] - far[i]) * 1.15, -usable[i], usable[i]);
  }
  const smooth = new Float64Array(N);
  boxBlur(raw, smooth, tmp, Math.max(1, Math.round(11 / ds)), 1);
  for (let i = 0; i < N; i++) off[i] = clamp(smooth[i], -usable[i], usable[i]);

  for (let i = 0; i < N; i++) {
    const a = (i + N - 1) % N, b = (i + 1) % N;
    dOff[i] = (off[b] - off[a]) / (2 * ds);
  }

  // ── 3. curvature of the line itself, from its planar heading rate. Same
  //    −rightSign conversion as step 0: positive = turning toward `right`.
  const head = new Float64Array(N);
  const seg = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const ax = px[i] + rx[i] * off[i], az = pz[i] + rz[i] * off[i];
    const bx = px[j] + rx[j] * off[j], bz = pz[j] + rz[j] * off[j];
    const dx = bx - ax, dz = bz - az;
    seg[i] = Math.max(0.05, Math.hypot(dx, dz));
    head[i] = Math.atan2(dx, dz);
  }
  const kRaw = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const a = (i + N - 1) % N;
    kRaw[i] = -rightSign * wrapPi(head[i] - head[a]) / ((seg[i] + seg[a]) * 0.5);
  }
  const kSm = new Float64Array(N);
  boxBlur(kRaw, kSm, tmp, Math.max(1, Math.round(9 / ds)), 1);
  for (let i = 0; i < N; i++) kLine[i] = kSm[i];

  // ── 4. speed profile: cornering limit, then backward braking + forward power
  for (let i = 0; i < N; i++) {
    const k = Math.abs(kSm[i]);
    // banking follows the corner, so it always helps; worth ~10 % on the fast stuff
    const ay = AY_BASE + 9.81 * Math.abs(Math.tan(bank[i])) * 0.75;
    vRef[i] = Math.min(V_TOP, Math.sqrt(ay / Math.max(k, 1e-5)));
  }
  for (let pass = 0; pass < 3; pass++) {
    for (let i = N - 1; i >= 0; i--) {
      const j = (i + 1) % N;
      const lim = Math.sqrt(vRef[j] * vRef[j] + 2 * A_BRAKE * seg[i]);
      if (lim < vRef[i]) vRef[i] = lim;
    }
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const a = Math.min(A_TRACTION, AI_POWER / (AI_MASS * Math.max(vRef[i], 5)));
      const lim = Math.sqrt(vRef[i] * vRef[i] + 2 * a * seg[i]);
      if (lim < vRef[j]) vRef[j] = lim;
    }
  }

  return { N, ds, off, dOff, kLine, vRef, hw, rightSign };
}

// ─────────────────────────────────────────────────────────── subsystem

export class Traffic implements ITraffic {
  readonly object = new THREE.Group();
  readonly racers: RacerProgress[] = [];
  /**
   * Live collision footprint of every AI car — see "WHAT WE PUBLISH" at the top
   * of this file for the full contract. `bodies[i]` describes `racers[i]`
   * (`racerIndex === i`); the array and its entries are built once and rewritten
   * in place inside `update()` every frame, in every phase, after the AI has
   * integrated and after rival-vs-rival contact is resolved. Nothing here
   * allocates per frame, so a consumer may cache the array itself.
   */
  readonly bodies: CarBody[] = [];

  private rivals: Rival[] = [];
  private count = RIVAL_COUNT;
  /**
   * Per-rival road frame for the current frame, filled by `refreshBodies`:
   * the RAW planar components of `RoadSample.tangent` and `RoadSample.right` at
   * that car's arc length, plus the reciprocal of their squared planar lengths.
   *
   * They are raw, not normalised, on purpose. A world-space push of `p` metres
   * has to come back as a step in `s` and in `lat`, and both of those axes are
   * foreshortened in the horizontal plane — the tangent by the road's gradient
   * (up to 33 % here), `right` by the banking. `ds = dot(p, tRaw) · invT2` is
   * exactly that projection and its rescale in one multiply.
   */
  private fTx = new Float64Array(RIVAL_COUNT);
  private fTz = new Float64Array(RIVAL_COUNT);
  private fRx = new Float64Array(RIVAL_COUNT);
  private fRz = new Float64Array(RIVAL_COUNT);
  private fInvT2 = new Float64Array(RIVAL_COUNT);
  private fInvR2 = new Float64Array(RIVAL_COUNT);

  // racing line tables
  private N = 0;
  private ds = 4;
  private off!: Float32Array;
  private dOff!: Float32Array;
  private kLine!: Float32Array;
  private vRef!: Float32Array;
  private hwArr!: Float32Array;
  /**
   * +1 when `RoadSample.right` is the true visual right. Measured at boot by
   * buildRacingLine, never assumed. See the HANDEDNESS block at the top.
   */
  private rightSign = 1;
  /**
   * Converts a road-frame signed quantity into a rotation about the car's local
   * Y or Z, which are positive toward local +X = the car's LEFT. Used at exactly
   * three sites: steer, yawSlip, roll.
   */
  private visSign = -1;

  // ── renderables
  /**
   * The seven bodies, batched: one `BatchedMesh` per shared material, holding the
   * seven per-car merged geometries as seven instances. Slot index = rival index.
   * See "batching the field" above.
   */
  private bodyBatches: RivalBatch[] = [];
  /**
   * Wheels: ONE shared geometry set for all 28 corners, because a wheel does not
   * vary with the profile seed. One batch per wheel material, holding the front
   * and the rear geometry (different sizes) and 28 instances.
   * Slot index = rival · 4 + corner.
   */
  private wheelBatches: RivalBatch[] = [];
  /** Wheel parts that must NOT spin (calipers). Same slot indexing. */
  private caliperBatches: RivalBatch[] = [];
  /** Index into `bodyBatches` of the tail-lamp batch, or −1 if there is none. */
  private tailBatch = -1;
  /**
   * The ONE shared lamp material set. The tail is driven per instance (see
   * `patchLampEmissive`); the head is a plain uniform, because its level is a
   * function of daylight alone and was already identical for the whole field.
   */
  private tailMat: THREE.Material | null = null;
  private headMat: THREE.Material | null = null;
  /** True when the tail lamp is an emissive material, i.e. the patched path. */
  private tailEmissive = false;
  /** Mirror-group transform of each wheel, relative to its mount. */
  private wheelRest: THREE.Matrix4[] = [];
  /** Steer-group transform of each corner (the caliper's frame), same basis. */
  private caliperRest: THREE.Matrix4[] = [];
  /** Mount position of each wheel in the chassis frame. */
  private wheelPos: THREE.Vector3[] = [];
  private mGlowF: THREE.InstancedMesh | null = null;
  private mGlowR: THREE.InstancedMesh | null = null;
  /** The body batch carrying the shared paint, for the night albedo dim. */
  private paintBatchRef: RivalBatch | null = null;
  /** Last night-dim factor written to the paint colours (avoid re-uploads). */
  private paintDimLast = -1;
  /**
   * Per-rival soft contact shadow: ONE shared vertex-alpha geometry (dark pools
   * at the four contact patches inside a superellipse falloff — no straight
   * edge anywhere), seven instances, one draw call. Planted on the ROAD frame,
   * not the pitching/rolling body, so it can never lift off the tarmac with the
   * squat — pass09 finding: "the teal rival sits nose-up with its underbody
   * exposed above its shadow / a hard dark rectangular slab under its body".
   */
  private mShadow: THREE.InstancedMesh | null = null;
  private shadowMat: THREE.MeshBasicMaterial | null = null;
  private geoms: THREE.BufferGeometry[] = [];
  private mats: THREE.Material[] = [];
  /** name → the one shared material of that name, taken from the first car. */
  private shared = new Map<string, THREE.Material>();
  /** Squared draw distance, metres² — see `DRAW_DIST`. */
  private drawDist2 = DRAW_DIST.high * DRAW_DIST.high;
  /** Measured cost of the field, reported by `meshStats()`. */
  private stats = {
    drawCalls: 0, triangles: 0, uniqueTriangles: 0, bodyParts: 0, builderTriangles: 0,
    materials: 0, batches: 0, shadowCasters: 0,
  };
  /** Measured half-extents of the built body, metres. */
  private bodyHalfW = CAR_HALF_W;
  private bodyHalfL = CAR_HALF_L;
  private bodyHeight = CAR_HEIGHT;
  /** Measured rolling radius of the front tyre and measured wheelbase, metres. */
  private wheelR = WHEEL_R_FALLBACK;
  private wheelbase = WHEELBASE_FALLBACK;

  // per-frame proximity tables (7 rivals + player at index 7)
  private entS = new Float64Array(RIVAL_COUNT + 1);
  private entLat = new Float64Array(RIVAL_COUNT + 1);
  private entV = new Float64Array(RIVAL_COUNT + 1);

  private rs: RoadSample = {
    position: new THREE.Vector3(), tangent: new THREE.Vector3(), right: new THREE.Vector3(),
    halfWidth: 8, banking: 0, curvature: 0, distance: 0,
  };
  private night = 0;
  private grid: GridSlot = { back: 0, lateral: 0 };

  // ── pack management state (all preallocated; see the header)
  /** Rival indices, sorted by distance ahead of / behind the player. */
  private qAhead = new Int32Array(RIVAL_COUNT);
  private qBehind = new Int32Array(RIVAL_COUNT);
  private qKey = new Float64Array(RIVAL_COUNT);
  private qKey2 = new Float64Array(RIVAL_COUNT);
  /** Player state, refreshed once per frame and read by driveRival. */
  private pS = 0;
  private pU = 0;
  private pV = 0;
  /** Smoothed player pace, m/s — the yardstick station keeping is held to. */
  private pPace = 30;
  private lastPS = 0;
  private lastPU = 0;
  /** Last frame's player world position — allocated once, written in place. */
  private lastPP = new THREE.Vector3();
  /** False until the first frame that has seen the player, and after a re-grid. */
  private anchored = false;

  constructor(private ctx: GameContext) {
    this.buildLine();
    this.buildMeshes();
    for (let i = 0; i < this.count; i++) {
      const d = DRIVERS[i % DRIVERS.length];
      const r = new Rival(i, d.name, d.color, d.pace, d.grip, d.aggro, d.consistency, d.reaction);
      this.rivals.push(r);
      this.racers.push(r.prog);
      // The ONE allocation of a CarBody in this file's lifetime. `buildMeshes`
      // has already measured the built body, so the half-extents are the real
      // ones and are constant from here on.
      this.bodies.push({
        x: 0, z: 0, headingY: 0,
        halfLength: this.bodyHalfL, halfWidth: this.bodyHalfW,
        vx: 0, vz: 0, mass: AI_MASS, racerIndex: i,
      });
    }
    this.resetGrid(PLAYER_GRID_SLOT);
    this.object.name = 'traffic';
    this.object.matrixAutoUpdate = false;
  }

  // ══════════════════════════════════════════════════ racing line precompute

  private buildLine(): void {
    const line = buildRacingLine(this.ctx.road, this.rs);
    this.N = line.N;
    this.ds = line.ds;
    this.off = line.off;
    this.dOff = line.dOff;
    this.kLine = line.kLine;
    this.vRef = line.vRef;
    this.hwArr = line.hw;
    this.rightSign = line.rightSign;
    this.visSign = -line.rightSign;
  }

  // ══════════════════════════════════════════════════ meshes

  /**
   * Build the field from the shared car builder. See "consuming the shared car
   * builder" above for the architecture and why it is a merge rather than a
   * straight re-parent. Cost is measured here, not estimated — `meshStats()`
   * returns what this actually produced.
   */
  private buildMeshes(): void {
    const tier = this.ctx.quality.tier;
    const n = this.count;
    const parts: FlatPart[] = [];
    /** shared material → the per-car merged geometries drawn with it. */
    const bodyGroups = new Map<THREE.Material, BatchGroup>();
    /** Everything we kept out of the builders' material sets. */
    const adopted = new Set<THREE.Material>();
    let bodyPartsMax = 0;
    let builderTris = 0;
    let paintMat: THREE.Material | null = null;
    this.drawDist2 = DRAW_DIST[tier] * DRAW_DIST[tier];

    for (let i = 0; i < n; i++) {
      const d = DRIVERS[i % DRIVERS.length];
      // PAINT_PROBE, not the driver's hue: the seven share one material and the
      // hue is a per-instance colour, so the sentinel is only here to identify
      // WHICH of the builder's materials is the painted one.
      const built = buildCarBody({ lod: 'rival', profileSeed: d.seed, paint: PAINT_PROBE, tier });
      const group = built.group;
      const wheels = built.wheels;
      group.updateMatrixWorld(true);

      // ── measure the frame the builder authored in, rather than assuming it.
      // The hero's body origin sits at the centre of gravity, ~0.45 m up; the
      // road transform below puts the chassis origin ON the tarmac. Shift by
      // whatever the measured bottom of the car is, so the tyres touch y = 0.
      _box.setFromObject(group);
      const yShift = -_box.min.y;
      // Max over the whole field, not just the first car: the seed moves the
      // overhangs, and the measured spread is ~0.1 m of length. The grid clamps
      // are checked against this, so it has to bound every car built.
      const hw = Math.max(Math.abs(_box.min.x), Math.abs(_box.max.x));
      const hl = Math.max(Math.abs(_box.min.z), Math.abs(_box.max.z));
      if (i === 0) { this.bodyHalfW = hw; this.bodyHalfL = hl; this.bodyHeight = _box.max.y - _box.min.y; }
      else {
        this.bodyHalfW = Math.max(this.bodyHalfW, hw);
        this.bodyHalfL = Math.max(this.bodyHalfL, hl);
        this.bodyHeight = Math.max(this.bodyHeight, _box.max.y - _box.min.y);
      }

      // ── THE shared material set, taken once from the first car. Everything
      // after this maps a later car's materials onto these by name; the paint is
      // found by its sentinel colour instead, and then neutralised to white so the
      // per-instance colour is the only thing tinting it.
      if (i === 0) {
        for (const m of built.materials) {
          if (m.name && !this.shared.has(m.name)) this.shared.set(m.name, m);
          const col = (m as unknown as { color?: THREE.Color }).color;
          if (!paintMat && col && col.getHex() === PAINT_PROBE) paintMat = m;
        }
        if (!paintMat) paintMat = this.shared.get(PAINT_NAME) ?? null;
        if (paintMat) {
          const col = (paintMat as unknown as { color?: THREE.Color }).color;
          if (col) col.setHex(0xffffff);
          // ── beam response. MEASURED (pass03 frame 04, and re-shot in
          // isolation): the player's headlight SpotLights (intensity 110,
          // decay 1.22) put ~1.2 sun-units on a rival 40 m ahead, and on the
          // builder's metal-0.74 / rough-0.31 base layer the retro-reflected
          // specular returns the instance colour at emissive-looking levels —
          // the "self-glowing cyan ghost". Hiding the SpotLights in-page kills
          // it; a rough dielectric base kills it too. The lights are not ours
          // to tune, the rival paint is: trade the tight tinted metallic lobe
          // for a rougher, mostly-dielectric base so a rival in the beams
          // reads as painted metal catching light, not as a lamp. The (white,
          // untinted) clearcoat lobe of the MeshPhysicalMaterial is kept, so
          // the daytime gloss survives.
          const pm = paintMat as unknown as { metalness?: number; roughness?: number };
          if (pm.metalness !== undefined) pm.metalness = Math.min(pm.metalness, 0.4);
          if (pm.roughness !== undefined) pm.roughness = Math.max(pm.roughness, 0.55);
        }
        for (const m of this.shared.values()) adopted.add(m);
      }

      // ── wheels, once: they do not vary with the profile seed, so one geometry
      // set serves all 28. Front and rear are built separately because they are
      // different sizes. Rest orientation is kept per wheel so a mirrored corner
      // stays mirrored while the spin is applied in the (unmirrored) mount frame.
      if (i === 0) this.buildWheelInstances(built, yShift);

      // ── body: everything that is not part of a wheel corner, merged per
      // material. The skip list is `wheelRoot`, not `wheels`: a corner is
      // root → steer → (caliper, mirror), so skipping only the mirror group would
      // leave a caliper merged into the static body. (The rival LOD has no caliper
      // today; this is what makes the merge correct if it gains one.)
      parts.length = 0;
      flattenByMaterial(group, built.wheelRoot.length ? built.wheelRoot : wheels, yShift, parts);

      for (const p of parts) {
        // Later cars' materials are thrown away and their geometry re-pointed at
        // the first car's. A name we have never seen (a builder that grows a slot)
        // is kept as-is rather than silently dropped — it simply gets its own
        // batch, which is still one draw call for the whole field.
        const mat = this.shared.get(p.mat.name) ?? p.mat;
        adopted.add(mat);
        const g = batchGroup(bodyGroups, mat);
        batchAdd(g, p.geo, p.tris, [i]);
        g.renderOrder = Math.max(g.renderOrder, p.renderOrder);
        // The builder hands the two emissive lamp materials over directly when it
        // has them; the name/geometry classifier is the fallback for a build that
        // does not.
        if (i === 0) {
          const lamp = built.lamps
            ? (p.mat === built.lamps.tail ? LAMP_TAIL
              : p.mat === built.lamps.head ? LAMP_HEAD : LAMP_NONE)
            : classifyLamp(p.mat, p.geo);
          if (lamp === LAMP_TAIL) this.tailMat = mat;
          else if (lamp === LAMP_HEAD) this.headMat = mat;
        }
      }
      bodyPartsMax = Math.max(bodyPartsMax, parts.length);

      // The builder's own dispose() would take the materials with it, and we keep
      // the first car's. The source geometries are ours to release: they have been
      // baked into the merged buffers above and nothing references them. So are
      // every later car's materials — that is the 56 → 8 collapse.
      group.traverse((o: THREE.Object3D) => {
        const m = o as THREE.Mesh;
        if ((m as unknown as { isMesh?: boolean }).isMesh && m.geometry) m.geometry.dispose();
      });
      for (const m of built.materials) if (!adopted.has(m)) m.dispose();
      // The builder's own triangle count, kept so `meshStats()` can be checked
      // against the source rather than only against our merged buffers.
      builderTris += built.triangles;
      void built.dispose;
    }

    // ── one BatchedMesh per shared body material.
    //
    // ONE shadow caster for the whole field: the material carrying the most
    // triangles is the body shell, and the shell IS the silhouette. Glass, lamps,
    // interior and trim add nothing a player can see in a shadow and every cascade
    // pays for them. Same rule as before, applied once instead of per car — so the
    // seven shells that used to be seven shadow draws per cascade are now one.
    let shellMat: THREE.Material | null = null;
    let shellTris = -1;
    for (const g of bodyGroups.values()) {
      if (g.tris > shellTris) { shellTris = g.tris; shellMat = g.mat; }
    }
    for (const g of bodyGroups.values()) {
      const cast = g.mat === shellMat && tier !== 'low';
      const b = this.mkBatch(g, n, `rivalBody:${g.mat.name || 'part'}`, cast);
      this.bodyBatches.push(b);
      if (this.tailMat && g.mat === this.tailMat) this.tailBatch = this.bodyBatches.length - 1;
      if (!this.mats.includes(g.mat)) this.mats.push(g.mat);
    }

    // ── per-driver paint, on the one shared material. The batch is kept so
    // `syncInstances` can dim the paint albedo after dark (see `paintBatchRef`
    // use there for why).
    if (paintMat) {
      for (const b of this.bodyBatches) {
        if (b.mat !== paintMat) continue;
        this.paintBatchRef = b;
        for (let i = 0; i < n; i++) {
          const id = b.inst[i];
          if (id < 0) continue;
          // setHex defaults to sRGB, exactly as `new Material({ color: hex })`
          // does, so this is bit-for-bit the colour the per-car material had.
          _col.setHex(DRIVERS[i % DRIVERS.length].color);
          b.mesh.setColorAt(id, _col);
        }
      }
    }

    // ── per-driver brake lights, on the one shared material. See
    // `patchLampEmissive`: on an emissive material the instance colour is moved
    // onto the emissive term; on an unlit one it already IS the output, so the
    // base colour takes the lamp hue and nothing needs patching.
    if (this.tailMat && this.tailBatch >= 0) {
      const lm = this.tailMat as unknown as {
        emissive?: THREE.Color; emissiveIntensity?: number; color?: THREE.Color;
      };
      if (lm.emissive && lm.emissiveIntensity !== undefined) {
        lm.emissiveIntensity = 1;         // the level now lives in the instance colour
        patchLampEmissive(this.tailMat);
        this.tailEmissive = true;
      } else if (lm.color) {
        lm.color.setRGB(1, 0.045, 0.025);
        this.tailEmissive = false;
      }
      this.tailMat.needsUpdate = true;
    }

    // ── additive coronas and the light pool. Kept from the old field because
    // they do the job no lamp material can: a legible glow at 200 m, and a brake
    // read in daylight. Placed from the MEASURED body box, not from constants
    // tuned to the mesh this file used to build.
    if (tier !== 'low') {
      const fade = textures.mask('radialFade', 128);
      const glowMat = () =>
        new THREE.MeshBasicMaterial({
          map: fade, color: 0xffffff, transparent: true, depthWrite: false,
          blending: THREE.AdditiveBlending, vertexColors: true, toneMapped: true,
          side: THREE.DoubleSide,
        });
      const gf = glowMat();
      const gr = glowMat();
      gf.userData.noAerial = true;
      gr.userData.noAerial = true;
      this.mats.push(gf, gr);

      // One shared corona geometry serves all seven cars, so it has to sit inside
      // the SHORTEST of them: `bodyHalfL` is the max over the field and the
      // measured spread is 0.098 m of length (0.049 m of half-length), so 0.12 m
      // inboard keeps every corona on its own bodywork instead of 8 cm off the
      // nose of the short cars.
      const zF = this.bodyHalfL - 0.12;
      const zR = -this.bodyHalfL + 0.12;
      const yLamp = this.bodyHeight * 0.40;
      const xLamp = this.bodyHalfW * 0.46;
      const fb = new Builder();
      for (const sx of [-xLamp, xLamp]) quadXY(fb, sx, yLamp, zF, 0.66, 0.42, 1, 0.96, 0.86);
      quadGround(fb, 0, 0.055, 5.2, 3.4, 7.0, 0.55, 0.52, 0.44);
      const rbld = new Builder();
      for (const sx of [-xLamp, xLamp]) quadXY(rbld, sx, yLamp * 1.15, zR, 0.58, 0.38, 1, 0.12, 0.08);
      quadXY(rbld, 0, yLamp * 1.18, zR - 0.01, 1.00, 0.24, 1, 0.14, 0.10);

      const gfg = fb.toGeometry();
      const grg = rbld.toGeometry();
      this.geoms.push(gfg, grg);
      this.mGlowF = this.mkInstanced(gfg, gf, n, false, 'rivalGlowFront');
      this.mGlowR = this.mkInstanced(grg, gr, n, false, 'rivalGlowRear');
      this.mGlowF.renderOrder = 6;
      this.mGlowR.renderOrder = 6;
      const glowTris = gfg.index!.count / 3 + grg.index!.count / 3;
      this.stats.uniqueTriangles += glowTris;
      this.stats.triangles += glowTris * n;
      this.stats.drawCalls += 2;
      _col.setRGB(0, 0, 0);
      for (let i = 0; i < n; i++) {
        this.mGlowF.setColorAt(i, _col);
        this.mGlowR.setColorAt(i, _col);
      }
    }

    // ── contact shadow, every tier: one draw call, ~2.2k triangles for the whole
    // field, and it is what pins seven cars to the road that the (deliberately
    // weak-at-distance) cascades cannot. Built after the loop so it is sized from
    // the measured extents of the whole field, not the first car.
    this.buildContactShadow(n);

    // ── measured cost. Counted from the batch groups rather than by walking the
    // scene graph, because a BatchedMesh is ONE object holding many geometries and
    // many instances: a traverse would report its unique triangles as its
    // submitted triangles and get the interesting number wrong.
    for (const g of bodyGroups.values()) this.stats.triangles += g.drawn;
    this.stats.bodyParts = bodyPartsMax;
    this.stats.builderTriangles = builderTris;
    this.stats.materials = this.mats.length;
    this.stats.batches = this.bodyBatches.length + this.wheelBatches.length
      + this.caliperBatches.length;
    let casters = 0;
    for (const b of this.bodyBatches) if (b.mesh.castShadow) casters++;
    for (const b of this.wheelBatches) if (b.mesh.castShadow) casters++;
    this.stats.shadowCasters = casters;

    const env = this.ctx.env as unknown as { registerMaterial?: (m: THREE.Material) => void } | undefined;
    if (env && env.registerMaterial) for (const m of this.mats) env.registerMaterial(m);
  }

  /**
   * Turn one `BatchGroup` into one `BatchedMesh` and wire up its slot table.
   *
   * The buffer is sized EXACTLY: a batch is built once at boot and never grows,
   * so there is nothing to reserve for. Source geometries are released as they go
   * in — `addGeometry` copies them into the batch's own buffers, and holding a
   * second copy of 130k triangles for the life of the session buys nothing.
   */
  private mkBatch(g: BatchGroup, slotCount: number, name: string, cast: boolean): RivalBatch {
    let verts = 0;
    let idx = 0;
    let instances = 0;
    for (const e of g.entries) {
      const pos = e.geo.getAttribute('position');
      const ix = e.geo.getIndex();
      verts += pos.count;
      idx += ix ? ix.count : pos.count;
      instances += e.slots.length;
    }
    const mesh = new THREE.BatchedMesh(instances, verts, idx, g.mat);
    mesh.name = name;
    // The instances are scattered over a 10 km circuit and every one of them moves
    // each frame, so a whole-object bounding sphere would be both useless and
    // stale. `perObjectFrustumCulled` tests each instance's own sphere instead —
    // against the colour camera, and (via onBeforeShadow) against every cascade.
    mesh.frustumCulled = false;
    mesh.perObjectFrustumCulled = true;
    mesh.sortObjects = true;
    mesh.castShadow = cast;
    mesh.receiveShadow = false;
    mesh.renderOrder = g.renderOrder;
    mesh.matrixAutoUpdate = false;
    const inst = new Int32Array(slotCount).fill(-1);
    for (const e of g.entries) {
      const gid = mesh.addGeometry(e.geo);
      for (const s of e.slots) inst[s] = mesh.addInstance(gid);
      e.geo.dispose();
    }
    this.object.add(mesh);
    this.stats.drawCalls++;
    this.stats.uniqueTriangles += g.tris;
    return { mesh, inst, mat: g.mat };
  }

  /**
   * ONE shared wheel geometry set for all 28 corners, as ONE `BatchedMesh` per
   * wheel material holding the front and the rear geometry (the axles are
   * different sizes) and 28 instances. The builder's own note says a consumer that
   * wants one geometry for four corners should take it from `wheels[0]` and
   * `wheels[2]` and carry the mirror in the instance matrix, which is exactly
   * this.
   *
   * This used to be four InstancedMeshes with `frustumCulled = false`, which meant
   * all 28 wheels were submitted to the colour pass AND to every shadow cascade
   * every frame, however far behind the player their car was. A batch culls per
   * instance, so a wheel off screen now costs nothing.
   *
   * THE THREE FRAMES, and why they are not one:
   *  · `wheelRoot[w]` is the MOUNT — it holds the corner's position and nothing
   *    else. Steer and spin are applied here, so both are rotations about the
   *    chassis's own axes and no corner needs a sign of its own.
   *  · `wheels[w]` is the MIRROR group (180° about Y on the −x corners, so the
   *    single wheel geometry's outboard face points outboard). Its rotation is
   *    baked into `wheelRest` and applied INNERMOST, after the spin — which is
   *    what stops one side of the car rolling backwards.
   *  · `wheelSteer[w]` holds the caliper, which steers but must not spin. It is
   *    unmirrored, so the caliper keeps its trailing-edge position on both sides.
   *    (The rival LOD ships `cg: null` and has no caliper today; this path costs
   *    nothing and is correct if it gains one.)
   */
  private buildWheelInstances(built: CarBuild, yShift: number): void {
    const n = this.count;
    const group = built.group;
    const wheels = built.wheels;
    const roots = built.wheelRoot;
    const steers = built.wheelSteer;
    // Own inverse: `flattenByMaterial` writes `_flatInv` for its own root.
    _m2.copy(group.matrixWorld).invert();
    const front: FlatPart[] = [];
    const rear: FlatPart[] = [];
    const staticFront: FlatPart[] = [];
    const staticRear: FlatPart[] = [];

    for (let w = 0; w < 4 && w < wheels.length; w++) {
      const hand = wheels[w];
      const root = roots[w] ?? hand;
      const steer = steers[w] ?? hand;
      // mount position, in the shifted chassis frame
      _m3.multiplyMatrices(_m2, root.matrixWorld);
      _v1.setFromMatrixPosition(_m3);
      _v1.y += yShift;
      this.wheelPos.push(_v1.clone());
      // mirror group's transform relative to the mount, translation stripped
      _m3.copy(root.matrixWorld).invert().multiply(hand.matrixWorld);
      _m3.setPosition(0, 0, 0);
      this.wheelRest.push(_m3.clone());
      // the caliper frame relative to the mount, translation stripped
      _m3.copy(root.matrixWorld).invert().multiply(steer.matrixWorld);
      _m3.setPosition(0, 0, 0);
      this.caliperRest.push(_m3.clone());

      // Geometry from one corner per axle only: the others are the same wheel,
      // mirrored, and the mirror lives in `wheelRest`.
      if (w === 0 || w === 2) {
        const statics: THREE.Object3D[] = [];
        steer.traverse((o: THREE.Object3D) => { if (/caliper/i.test(o.name)) statics.push(o); });
        flattenByMaterial(hand, [], 0, w === 0 ? front : rear);
        // Frame is the STEER group, not the caliper — see `only` on
        // flattenByMaterial: the caliper's offset from the hub is part of what we
        // are baking, and flattening it against itself would drop that offset.
        if (statics.length) {
          flattenByMaterial(steer, [], 0, w === 0 ? staticFront : staticRear, statics);
        }
      }
    }

    // Front geometry serves corners 0 and 1 of every car, rear geometry corners 2
    // and 3, so one batch per material covers all 28 slots.
    const cornerSlots = (first: number): number[] => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) { out.push(i * 4 + first, i * 4 + first + 1); }
      return out;
    };
    const frontSlots = cornerSlots(0);
    const rearSlots = cornerSlots(2);
    const collect = (
      map: Map<THREE.Material, BatchGroup>, list: FlatPart[], slots: number[],
    ) => {
      for (const p of list) {
        const mat = this.shared.get(p.mat.name) ?? p.mat;
        const g = batchGroup(map, mat);
        batchAdd(g, p.geo, p.tris, slots);
        g.renderOrder = Math.max(g.renderOrder, p.renderOrder);
      }
    };
    // ── measured rolling radius and wheelbase, BEFORE the geometries go into a
    // batch. The wheel geometry is a solid of revolution about its own X, so the
    // radius is its largest Y/Z extent; the wheelbase is the gap between the front
    // and rear mount positions. Driving the spin off a hard-coded radius is what
    // makes tyres visibly scrub.
    let rad = 0;
    for (const p of front) {
      const bb = p.geo.boundingBox;
      if (!bb) continue;
      rad = Math.max(rad, Math.abs(bb.max.y), Math.abs(bb.min.y), Math.abs(bb.max.z), Math.abs(bb.min.z));
    }
    if (rad > 0.15 && rad < 0.6) this.wheelR = rad;
    if (this.wheelPos.length >= 3) {
      const wb = Math.abs(this.wheelPos[0].z - this.wheelPos[2].z);
      if (wb > 1.5 && wb < 4) this.wheelbase = wb;
    }

    // Wheel shadows on ultra only. Measured: casting from all 28 wheels adds
    // 57,464 triangles to every shadow cascade, against 42,180 for the seven body
    // shells that already shade the ground under the arches. A wheel shadow is
    // visible for the fraction of a second a car is airborne; the shells are the
    // silhouette and they are what a player reads.
    const wheelShadow = this.ctx.quality.tier === 'ultra';
    const wheelGroups = new Map<THREE.Material, BatchGroup>();
    collect(wheelGroups, front, frontSlots);
    collect(wheelGroups, rear, rearSlots);
    for (const g of wheelGroups.values()) {
      this.wheelBatches.push(this.mkBatch(g, n * 4, `rivalWheel:${g.mat.name || 'part'}`, wheelShadow));
      this.stats.triangles += g.drawn;
      if (!this.mats.includes(g.mat)) this.mats.push(g.mat);
    }
    const caliperGroups = new Map<THREE.Material, BatchGroup>();
    collect(caliperGroups, staticFront, frontSlots);
    collect(caliperGroups, staticRear, rearSlots);
    for (const g of caliperGroups.values()) {
      this.caliperBatches.push(this.mkBatch(g, n * 4, `rivalCaliper:${g.mat.name || 'part'}`, false));
      this.stats.triangles += g.drawn;
      if (!this.mats.includes(g.mat)) this.mats.push(g.mat);
    }

    // ── per-driver wheel FINISH, on the shared alloy material. Pass09, car lens:
    // "all seven rivals are the identical body mesh flat-recolored … different
    // liveries, wheel finishes, or body kits". The silhouettes already differ
    // (profile seeds); this is the cheapest second axis of variation the batching
    // allows — a per-instance colour on the alloy batch (gunmetal, gloss black,
    // bronze, bright silver …), matched to each driver's paint. The tyre batch is
    // deliberately left untinted: rubber is rubber. Costs one program variant
    // (the batch grows its colours texture) and nothing per frame.
    for (const b of this.wheelBatches) {
      if (!/alloy/i.test(b.mat.name)) continue;
      for (let i = 0; i < n; i++) {
        _col.setHex(DRIVERS[i % DRIVERS.length].rim);
        for (let w = 0; w < 4; w++) {
          const id = b.inst[i * 4 + w];
          if (id >= 0) b.mesh.setColorAt(id, _col);
        }
      }
    }
  }

  /**
   * The rivals' ground contact, addressing two pass09 findings at once: the
   * "hovering above its shadow" read (car lens, major) and the "hard dark
   * rectangular slab / fake shadow box" (presentation lens).
   *
   * WHAT IT IS. One shared horizontal grid whose per-vertex ALPHA carries the
   * whole design — a 0.6-deep core inside a superellipse falloff sized to the
   * measured body box, plus four tighter, darker pools centred on the measured
   * wheel mounts, so the darkest pixels are at the contact patches (the pass09
   * light critic measured 12 % darkening under a car where a real contact core
   * is 40–60 %). Alpha falls to ZERO before the geometry edge on every side, so
   * there is no straight boundary to read as a decal. Black + normal blending
   * multiplies the tarmac down exactly like occlusion; no texture is needed.
   *
   * WHERE IT SITS. Composed from the ROAD frame (banked, graded, yaw-slipped)
   * rather than the body frame: squat, roll and bob move the bodywork, and the
   * shadow staying put on the tarmac underneath is precisely what "sits on the
   * road" means. The whole ellipse is also displaced a few tens of centimetres
   * AWAY from the sun (offset = h·horizontal/elevation, capped), so the blob
   * agrees with the sky's key direction instead of being omnidirectional —
   * the long raking cast shadow itself remains the cascades' job.
   *
   * WHAT IT COSTS. 320 tris × 7 instances in ONE InstancedMesh draw call —
   * and it is PAID FOR: the two additive corona meshes are now `visible = false`
   * in daylight (they used to be drawn at near-zero or smear-level intensity in
   * every daytime frame — the "unlit orange smears at noon"), so clear-weather
   * frames net one draw call FEWER than pass09.
   */
  private buildContactShadow(n: number): void {
    const W = this.bodyHalfW + 0.30;
    const HL = this.bodyHalfL + 0.38;
    const NX = 10;
    // Fine enough in z that the contact-patch gaussians (radius ≈ 0.37 m) are
    // sampled by at least two rows: 2·(bodyHalfL+0.38)/16 ≈ 0.35 m spacing.
    const NZ = 16;
    const vx = NX + 1;
    const vz = NZ + 1;
    const pos = new Float32Array(vx * vz * 3);
    const col = new Float32Array(vx * vz * 4);
    const idx = new Uint16Array(NX * NZ * 6);
    // contact-patch centres in the chassis frame, measured where possible
    const wxAbs = this.wheelPos.length >= 4 ? Math.abs(this.wheelPos[0].x) : this.bodyHalfW - 0.28;
    const zF = this.wheelPos.length >= 3 ? this.wheelPos[0].z : this.wheelbase * 0.5;
    const zR = this.wheelPos.length >= 3 ? this.wheelPos[2].z : -this.wheelbase * 0.5;
    let v = 0;
    for (let iz = 0; iz < vz; iz++) {
      for (let ix = 0; ix < vx; ix++) {
        const x = ((ix / NX) * 2 - 1) * W;
        const z = ((iz / NZ) * 2 - 1) * HL;
        pos[v * 3] = x;
        pos[v * 3 + 1] = 0;
        pos[v * 3 + 2] = z;
        const du = Math.abs(x) / W;
        const dv = Math.abs(z) / HL;
        const d = Math.pow(du * du * du * du + dv * dv * dv * dv, 0.25);
        let a = 0.60 * (1 - smoothstep(0.34, 0.96, d));
        for (let k = 0; k < 4; k++) {
          const sx = k & 1 ? wxAbs : -wxAbs;
          const sz = k & 2 ? zR : zF;
          const q = ((x - sx) * (x - sx) + (z - sz) * (z - sz)) / 0.14;
          a += 0.32 * Math.exp(-q);
        }
        col[v * 4] = 0;
        col[v * 4 + 1] = 0;
        col[v * 4 + 2] = 0;
        col[v * 4 + 3] = Math.min(0.92, a);
        v++;
      }
    }
    let t = 0;
    for (let iz = 0; iz < NZ; iz++) {
      for (let ix = 0; ix < NX; ix++) {
        const a0 = iz * vx + ix;
        idx[t++] = a0;
        idx[t++] = a0 + vx;
        idx[t++] = a0 + 1;
        idx[t++] = a0 + 1;
        idx[t++] = a0 + vx;
        idx[t++] = a0 + vx + 1;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    // itemSize 4 is what makes three carry the per-vertex ALPHA (vertexAlphas).
    g.setAttribute('color', new THREE.BufferAttribute(col, 4));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    const m = new THREE.MeshBasicMaterial({
      color: 0x000000, transparent: true, depthWrite: false, vertexColors: true,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    m.name = 'rivalContactShadow';
    m.userData.noAerial = true;
    this.geoms.push(g);
    this.mats.push(m);
    this.shadowMat = m;
    this.mShadow = this.mkInstanced(g, m, n, false, 'rivalContactShadow');
    // Under the glass (3) and the coronas (6); after the road's own decals.
    this.mShadow.renderOrder = 1;
    const tris = NX * NZ * 2;
    this.stats.drawCalls++;
    this.stats.uniqueTriangles += tris;
    this.stats.triangles += tris * n;
  }

  private mkInstanced(
    g: THREE.BufferGeometry, m: THREE.Material, cnt: number, cast: boolean, name: string,
  ): THREE.InstancedMesh {
    const im = new THREE.InstancedMesh(g, m, cnt);
    im.name = name;
    im.frustumCulled = false;               // instances live all over a 10 km circuit
    im.castShadow = cast && this.ctx.quality.tier !== 'low';
    im.receiveShadow = false;
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    im.matrixAutoUpdate = false;
    for (let i = 0; i < cnt; i++) im.setMatrixAt(i, _m1.identity());
    this.object.add(im);
    return im;
  }

  /**
   * What the field actually costs, measured from the built objects. Public so the
   * cost can be reported rather than guessed; nothing in the frame loop calls it.
   */
  meshStats(): {
    drawCalls: number; triangles: number; uniqueTriangles: number; bodyParts: number;
    builderTriangles: number; materials: number; batches: number; shadowCasters: number;
    halfWidth: number; halfLength: number; height: number;
    wheelRadius: number; wheelbase: number;
  } {
    return {
      ...this.stats,
      halfWidth: this.bodyHalfW, halfLength: this.bodyHalfL, height: this.bodyHeight,
      wheelRadius: this.wheelR, wheelbase: this.wheelbase,
    };
  }

  // ══════════════════════════════════════════════════ grid

  /** Place every rival on its grid slot, skipping the one reserved for the player. */
  resetGrid(playerSlot: number): void {
    const L = this.ctx.road.length;
    let slot = 0;
    for (let i = 0; i < this.count; i++) {
      if (slot === playerSlot) slot++;
      // The lateral has to come from the half-width at THIS slot's own arc
      // length, so sample first and hand it to gridSlot.
      const sSlot = ((-gridBack(slot) % L) + L) % L;
      this.ctx.road.sampleAt(sSlot, this.rs);
      gridSlot(slot, this.rs.halfWidth, this.grid);
      slot++;
      const r = this.rivals[i];
      r.s = ((-this.grid.back % L) + L) % L;
      r.u = -this.grid.back;
      r.v = 0;
      r.lat = this.grid.lateral - this.offAt(r.s);
      r.latVel = 0;
      r.latTarget = 0;
      r.vAlong = 0;
      r.vLat = 0;
      r.throttle = 0;
      r.brake = 1;
      r.aLon = 0;
      r.ayLoad = 0;
      r.yawSlip = 0;
      r.yawVis = 0;
      r.steer = 0;
      r.spin = 0;
      r.wheelSlip = 0;
      r.pitch = 0;
      r.roll = 0;
      // The bob is a function of this phase alone, so zeroing it is what makes
      // the grid pose reproducible — and `holdOnGrid` then never advances it, so
      // a car on the grid does not float. See "THE START" at the top.
      r.bobPhase = 0;
      r.mistake = 0;
      r.mistakeCd = 12 + i * 3;
      r.launch = r.reaction + (i % 3) * 0.035;
      r.rubber = 1;
      r.finished = false;
      r.sd = 0;
      r.packRank = -1;
      r.backRank = 0;
      r.diverge = 0;
      r.prog.progress = r.u;
      r.prog.lap = 1;
      r.prog.position = i + 1;
    }
    // The grid IS the formation: do not let the first frame after a restart
    // read the player's re-seat as a teleport and blow it apart.
    this.anchored = false;
    this.pPace = 30;
    // Publish the grid footprints before anything can read them: `restart()`
    // seats the field and the player in the same call, and the physics may query
    // `bodies` on the very next step.
    this.refreshBodies();
    this.syncInstances(0);
  }

  // ══════════════════════════════════════════════════ table lookups

  private idxAt(s: number): number {
    const L = this.ctx.road.length;
    const sw = ((s % L) + L) % L;
    return Math.min(this.N - 1, Math.floor(sw / this.ds));
  }

  private offAt(s: number): number {
    const L = this.ctx.road.length;
    const sw = ((s % L) + L) % L;
    const f = sw / this.ds;
    const i = Math.min(this.N - 1, Math.floor(f));
    const j = (i + 1) % this.N;
    return lerp(this.off[i], this.off[j], f - i);
  }

  /** Shortest signed distance from `from` to `to` along the loop. */
  private wrapDelta(d: number): number {
    const L = this.ctx.road.length;
    let x = d % L;
    if (x > L * 0.5) x -= L;
    if (x < -L * 0.5) x += L;
    return x;
  }

  // ══════════════════════════════════════════════════ pack management

  /**
   * Sort the field into two queues by along-road distance from the player and
   * hand every car its place in one of them. Insertion sort over seven indices:
   * ~20 comparisons, no allocation, no sort callback.
   */
  private rankPack(dt: number, holding: boolean): void {
    let na = 0;
    let nb = 0;
    for (let i = 0; i < this.count; i++) {
      const r = this.rivals[i];
      r.sd = this.wrapDelta(r.s - this.pS);
      if (r.sd > 0) {
        let k = na++;
        while (k > 0 && this.qKey[k - 1] > r.sd) {
          this.qKey[k] = this.qKey[k - 1];
          this.qAhead[k] = this.qAhead[k - 1];
          k--;
        }
        this.qKey[k] = r.sd;
        this.qAhead[k] = i;
      } else {
        // keyed on how far behind, nearest first
        const key = -r.sd;
        let k = nb++;
        while (k > 0 && this.qKey2[k - 1] > key) {
          this.qKey2[k] = this.qKey2[k - 1];
          this.qBehind[k] = this.qBehind[k - 1];
          k--;
        }
        this.qKey2[k] = key;
        this.qBehind[k] = i;
      }
    }
    for (let k = 0; k < na; k++) {
      const r = this.rivals[this.qAhead[k]];
      r.packRank = k;
      r.backRank = 0;
    }
    for (let k = 0; k < nb; k++) {
      const r = this.rivals[this.qBehind[k]];
      r.packRank = -1;
      r.backRank = k;
    }

    // Recycle: a car this far away is outside any draw distance, so moving it
    // costs nothing visually and saves the race from a parked player. Never
    // during the countdown: the grid is the formation, and PACK_RECYCLE_T is the
    // same 3 s the countdown lasts, so a player re-seated a kilometre away on
    // the opening frame would otherwise be able to move a car that is supposed
    // to be nailed to its box. See "THE START".
    if (holding) return;
    for (let i = 0; i < this.count; i++) {
      const r = this.rivals[i];
      if (Math.abs(r.sd) > PACK_RECYCLE) {
        r.diverge += dt;
        if (r.diverge > PACK_RECYCLE_T) {
          const band = PACK_NEAR + (r.sd > 0 ? r.packRank : r.backRank) * PACK_STEP;
          this.seat(r, r.sd > 0 ? band : -band, i);
        }
      } else {
        r.diverge = 0;
      }
    }
  }

  /**
   * Re-form the field around the player's current position, keeping the
   * classification order exactly as it stands: whoever was ahead stays ahead,
   * in the same order, just at a racing distance instead of a postcode away.
   */
  private reformPack(): void {
    // sort every rival by progress, leader first (insertion sort, 7 elements)
    let n = 0;
    for (let i = 0; i < this.count; i++) {
      const u = this.rivals[i].u;
      let k = n++;
      while (k > 0 && this.qKey[k - 1] < u) {
        this.qKey[k] = this.qKey[k - 1];
        this.qAhead[k] = this.qAhead[k - 1];
        k--;
      }
      this.qKey[k] = u;
      this.qAhead[k] = i;
    }
    // how many of them are in front of the player
    let na = 0;
    for (let k = 0; k < n; k++) if (this.rivals[this.qAhead[k]].u >= this.pU) na++;

    for (let k = 0; k < n; k++) {
      const r = this.rivals[this.qAhead[k]];
      // k < na: ahead, and the LAST of those is the one nearest the player
      const rank = k < na ? na - 1 - k : k - na;
      const band = PACK_NEAR + rank * PACK_STEP;
      this.seat(r, k < na ? band : -band, k);
    }
  }

  /** Put one car `offset` metres along the road from the player, at racing speed. */
  private seat(r: Rival, offset: number, parity: number): void {
    const L = this.ctx.road.length;
    const s = this.pS + offset;
    r.s = ((s % L) + L) % L;
    r.u = this.pU + offset;
    const i = this.idxAt(r.s);
    // Arriving at rest in front of a car doing 200 km/h is worse than arriving
    // at pace: match the player, capped by what the line allows here.
    const natural = this.vRef[i] * r.pace;
    r.v = clamp(Math.max(this.pV, this.pPace, 14), 6, natural);
    // Off-centre, alternating sides: a car dead ahead of the hero reads as a
    // bug, one two metres off line reads as racing — and cannot be driven through.
    const offHere = this.offAt(r.s);
    const room = Math.max(0.3, this.hwArr[i] - CAR_HALF - 0.7);
    const want = clamp((parity % 2 === 0 ? 1 : -1) * PACK_LATERAL, -room, room);
    r.lat = want - offHere;
    r.latVel = 0;
    r.latTarget = 0;
    r.vAlong = r.v;
    r.vLat = 0;
    r.throttle = 0.4;
    r.brake = 0;
    r.aLon = 0;
    r.ayLoad = 0;
    r.yawSlip = 0;
    r.yawVis = 0;
    r.steer = 0;
    r.wheelSlip = 0;
    r.pitch = 0;
    r.roll = 0;
    r.mistake = 0;
    r.mistakeCd = 8 + r.index * 2;
    r.launch = 0;
    r.rubber = 1;
    r.diverge = 0;
    r.lastGapAhead = 999;
    r.prog.progress = r.u;
    r.prog.lap = Math.max(1, Math.floor(r.u / L) + 1);
  }

  // ══════════════════════════════════════════════════ per-frame

  update(dt: number, ctx: GameContext): void {
    if (dt <= 0) return;
    const step = Math.min(dt, 0.05);
    const L = ctx.road.length;
    const race = ctx.race as unknown as
      { state?: { phase?: string; standings?: RacerProgress[]; totalLaps?: number } } | undefined;
    const phase = race?.state?.phase ?? 'racing';
    const holding = phase === 'countdown';
    const lapLimit = phase === 'freeroam' ? Infinity : (race?.state?.totalLaps ?? 3);

    this.night = 1 - clamp(ctx.env?.state?.daylight ?? 1, 0, 1);

    // ── player as an obstacle
    const pp = ctx.physics?.position;
    let playerProgress = 0;
    let playerS = this.pS;
    let playerV = 0;
    if (pp) {
      const pr = ctx.road.projectPoint(pp.x, pp.z);
      playerS = pr.s;
      playerV = ctx.physics.telemetry?.speedAbs ?? 0;
      this.entS[RIVAL_COUNT] = pr.s;
      this.entLat[RIVAL_COUNT] = pr.lateral;
      this.entV[RIVAL_COUNT] = playerV;
    } else {
      this.entS[RIVAL_COUNT] = -1e9;
      this.entLat[RIVAL_COUNT] = 99;
      this.entV[RIVAL_COUNT] = 0;
    }
    const standings = race?.state?.standings;
    if (standings) {
      for (let i = 0; i < standings.length; i++) {
        if (standings[i].isPlayer) { playerProgress = standings[i].progress; break; }
      }
    }

    // ── station keeping (§ PACK MANAGEMENT). Everything below is O(7) and
    // allocation-free; the two queues are preallocated Int32Arrays.
    this.pS = playerS;
    this.pU = playerProgress;
    this.pV = playerV;
    // A two-second pace average: immune to a single corner, and it does not
    // collapse the instant the player lifts.
    this.pPace = damp(this.pPace, Math.max(playerV, 6), 0.5, step);

    if (pp) {
      if (!this.anchored) {
        this.lastPS = playerS;
        this.lastPU = playerProgress;
        this.lastPP.copy(pp);
        this.anchored = true;
      } else {
        // The player's progress counter re-anchored (Race committing a
        // teleport). Carry the whole field with it so every gap survives.
        const dU = playerProgress - this.lastPU;
        if (Math.abs(dU) > TELEPORT_U + playerV * step * 4) {
          for (let i = 0; i < this.count; i++) this.rivals[i].u += dU;
        }
        // The car itself was moved along the road: re-form around where it is
        // now. Both tests have to agree — see TELEPORT_S.
        const dS = this.wrapDelta(playerS - this.lastPS);
        if (Math.abs(dS) > TELEPORT_S + playerV * step * 4
            && this.lastPP.distanceToSquared(pp) > TELEPORT_S * TELEPORT_S
            && phase !== 'countdown') {
          this.reformPack();
        }
        this.lastPS = playerS;
        this.lastPU = playerProgress;
        this.lastPP.copy(pp);
      }
    }
    this.rankPack(step, holding);

    // ── publish current positions into the proximity tables
    for (let i = 0; i < this.count; i++) {
      const r = this.rivals[i];
      this.entS[i] = r.s;
      this.entLat[i] = this.offAt(r.s) + r.lat;
      this.entV[i] = r.v;
    }

    for (let i = 0; i < this.count; i++) {
      this.driveRival(this.rivals[i], step, L, holding, lapLimit);
    }

    // Publish the footprints, then resolve rival ↔ rival contact against them.
    // Order matters both ways: the contact pass needs this frame's boxes, and
    // the boxes the physics reads must already carry the resolution — otherwise
    // the player would be pushed out of a car that is itself about to move.
    this.refreshBodies();
    // A car on the grid is frozen (see "THE START"), and the grid is laid out
    // with real clearance — `gridClearance()` measures it — so there is nothing
    // to resolve and resolving would be the one thing able to move a held car.
    if (!holding) this.resolveContacts();

    this.syncInstances(step);
  }

  // ══════════════════════════════════════════════════ collision proxies

  /**
   * Rewrite `bodies` from the current AI state, and cache each car's road frame
   * for the contact pass. Allocation-free: seven road samples and seven entries
   * written in place.
   *
   * THE PUBLISHED POSE IS THE DRAWN POSE, not an approximation of it. The
   * chassis quaternion `syncInstances` composes is `basis(left, up, forward)`
   * turned about the car's own +Y by the yaw slip, and local +Y is `up` while
   * local +Z is `forward` — so the rotated forward is exactly
   * `cos(yawSlip)·forward + sin(yawSlip)·left`, in three dimensions, with no
   * small-angle or level-road assumption anywhere. Taking `atan2` of that is
   * exact; the cheaper `atan2(tangent.x, tangent.z) + yawSlip` is NOT, because
   * the road tilts the rotation axis away from world Y — measured over two
   * minutes of racing on the real circuit it drifts by up to 20.1 mrad, which is
   * 4.6 cm at the corner of a 2.31 m half-length. The vertical body bob is
   * carried through the same way, for the same reason.
   */
  private refreshBodies(): void {
    const road = this.ctx.road;
    for (let i = 0; i < this.count; i++) {
      const r = this.rivals[i];
      const b = this.bodies[i];
      road.sampleAt(r.s, this.rs);
      const rs = this.rs;
      const tx = rs.tangent.x, tz = rs.tangent.z;
      const rx = rs.right.x, rz = rs.right.z;
      // The car's LEFT and the road normal, exactly as the transform builds them:
      // left = −rightSign·right, up = forward × left. Both inputs are unit and
      // orthogonal, so the cross is already unit.
      const lx = -this.rightSign * rx, ly = -this.rightSign * rs.right.y, lz = -this.rightSign * rz;
      const ux = rs.tangent.y * lz - tz * ly;
      const uz = tx * ly - rs.tangent.y * lx;
      const total = this.offAt(r.s) + r.lat;
      const bob = Math.sin(r.bobPhase * 3.1) * 0.006 + Math.sin(r.bobPhase * 1.7) * 0.004;
      b.x = rs.position.x + rx * total + ux * bob;
      b.z = rs.position.z + rz * total + uz * bob;
      const cs = Math.cos(r.yawSlip), sn = Math.sin(r.yawSlip);
      b.headingY = Math.atan2(tx * cs + lx * sn, tz * cs + lz * sn);
      b.vx = tx * r.vAlong + rx * r.vLat;
      b.vz = tz * r.vAlong + rz * r.vLat;
      this.fTx[i] = tx; this.fTz[i] = tz;
      this.fRx[i] = rx; this.fRz[i] = rz;
      this.fInvT2[i] = 1 / Math.max(1e-6, tx * tx + tz * tz);
      this.fInvR2[i] = 1 / Math.max(1e-6, rx * rx + rz * rz);
    }
  }

  /**
   * Rival ↔ rival contact. USER BUG (a): "the cars don't collide between them" —
   * which included AI cars driving straight through each other.
   *
   * Broad phase is a circle test on the published centres (a car's own corner
   * radius is hypot(halfLength, halfWidth) = 2.51 m, so nothing outside 5.02 m
   * can touch); narrow phase is a 2-D SAT over the two boxes' four axes, giving
   * the minimum translation vector. The response is the textbook pair: split the
   * overlap between the two cars along that axis, then exchange the normal
   * component of the relative velocity with a low restitution and scrub some of
   * the tangential component off as a scrape.
   *
   * WHY THE PUSH GOES BACK INTO (s, lat) AND NOT INTO A WORLD POSITION. A rival
   * has no world position of its own — it IS an arc length and a lateral offset,
   * and everything else in this file (the racing line, the speed profile, the
   * pack manager, the transform) reads those two numbers. So the world-space MTV
   * is projected back onto that car's own road frame and applied there, which is
   * also what keeps a shunted car ON the road: the lateral is clamped to the
   * tarmac at its own arc length afterwards.
   *
   * The player is deliberately absent. The physics resolves the player against
   * these same boxes; resolving it here as well would apply the impulse twice.
   */
  private resolveContacts(): void {
    const n = this.count;
    for (let it = 0; it < CONTACT_ITERS; it++) {
      for (let i = 0; i < n; i++) {
        const a = this.bodies[i];
        // A car's corner radius bounds its box whatever way it is pointing.
        const ra = Math.sqrt(a.halfLength * a.halfLength + a.halfWidth * a.halfWidth);
        const afx = Math.sin(a.headingY), afz = Math.cos(a.headingY);
        // right = cross(forward, up); for forward (sin h, 0, cos h) that is
        // (−cos h, 0, sin h). See the HANDEDNESS block in src/core/types.ts.
        const arx = -afz, arz = afx;
        for (let j = i + 1; j < n; j++) {
          const b = this.bodies[j];
          const dx = b.x - a.x, dz = b.z - a.z;
          const rb = Math.sqrt(b.halfLength * b.halfLength + b.halfWidth * b.halfWidth);
          const reach = ra + rb;
          if (dx * dx + dz * dz > reach * reach) continue;
          const bfx = Math.sin(b.headingY), bfz = Math.cos(b.headingY);
          const brx = -bfz, brz = bfx;

          // ── SAT over the four box axes, keeping the least overlap
          let bestOv = Infinity, bestX = 0, bestZ = 0;
          for (let k = 0; k < 4; k++) {
            const ax = k === 0 ? afx : k === 1 ? arx : k === 2 ? bfx : brx;
            const az = k === 0 ? afz : k === 1 ? arz : k === 2 ? bfz : brz;
            const sep = Math.abs(dx * ax + dz * az)
              - (a.halfLength * Math.abs(afx * ax + afz * az)
                + a.halfWidth * Math.abs(arx * ax + arz * az))
              - (b.halfLength * Math.abs(bfx * ax + bfz * az)
                + b.halfWidth * Math.abs(brx * ax + brz * az));
            if (sep >= 0) { bestOv = -1; break; }          // separating axis: done
            if (-sep < bestOv) {
              bestOv = -sep;
              // orient the axis from a toward b
              const s = dx * ax + dz * az < 0 ? -1 : 1;
              bestX = ax * s; bestZ = az * s;
            }
          }
          if (bestOv <= 0 || bestOv === Infinity) continue;

          const ri = this.rivals[i];
          const rj = this.rivals[j];
          const push = bestOv * 0.5 * CONTACT_RESOLVE;     // equal masses, equal share
          const sepA = -this.shove(ri, i, -bestX * push, -bestZ * push, bestX, bestZ);
          const sepB = this.shove(rj, j, bestX * push, bestZ * push, bestX, bestZ);
          // A push the road edge ate is a push that did not happen: two cars
          // squeezed against the outside of a narrow corner would otherwise sit
          // inside each other for as long as the squeeze lasted. Whatever the
          // clamp refused is redirected ALONG the road instead, which is the one
          // direction that always has room — the car in front goes forward and
          // the one behind drops back, which is also how the pair would really
          // separate.
          const blocked = 2 * push - (sepA + sepB);
          if (blocked > 1e-4) {
            const along = dx * this.fTx[i] + dz * this.fTz[i];
            const sgn = along >= 0 ? 1 : -1;
            this.slide(ri, i, -sgn * blocked * 0.5);
            this.slide(rj, j, sgn * blocked * 0.5);
          }

          // ── velocity exchange along the contact normal, plus a scrape
          const rvx = b.vx - a.vx, rvz = b.vz - a.vz;
          const vn = rvx * bestX + rvz * bestZ;
          if (vn < 0) {
            // equal masses: jn/m = −(1+e)·vn/2, applied ∓ along the normal
            const jn = -(1 + CONTACT_RESTITUTION) * vn * 0.5;
            const tvx = rvx - vn * bestX, tvz = rvz - vn * bestZ;
            const jtx = tvx * CONTACT_FRICTION * 0.5, jtz = tvz * CONTACT_FRICTION * 0.5;
            this.kick(ri, i, -jn * bestX + jtx, -jn * bestZ + jtz);
            this.kick(rj, j, jn * bestX - jtx, jn * bestZ - jtz);
          }
        }
      }
    }
  }

  /**
   * Move one rival by a world-space planar offset: project it onto that car's own
   * road frame, commit it to the arc length and the lateral, keep the car on the
   * tarmac, and bring the published body with it so the rest of this frame's
   * pair tests see where the car actually is now.
   *
   * Returns the displacement it actually achieved along `(nx, nz)`, which is less
   * than asked for when the road-edge clamp bites — the caller needs to know.
   */
  private shove(r: Rival, i: number, px: number, pz: number, nx: number, nz: number): number {
    const ds = (px * this.fTx[i] + pz * this.fTz[i]) * this.fInvT2[i];
    const dl = (px * this.fRx[i] + pz * this.fRz[i]) * this.fInvR2[i];
    const L = this.ctx.road.length;
    r.s += ds;
    r.u += ds;
    if (r.s >= L) r.s -= L;
    if (r.s < 0) r.s += L;
    const latWas = r.lat;
    r.lat += dl;
    // …and stay on the road. `hwArr` is the tarmac half-width at this arc length;
    // the car's total lateral is the racing line plus its own deviation.
    const offHere = this.offAt(r.s);
    const edge = Math.max(0.2, this.hwArr[this.idxAt(r.s)] - this.bodyHalfW + CONTACT_EDGE_SLACK);
    r.lat = clamp(r.lat, -edge - offHere, edge - offHere);
    r.prog.progress = r.u;
    // Carry the published box to where the car ACTUALLY went, which is the step
    // that survived the clamp — not the step we asked for. Rebuilding it from
    // (ds, applied lateral) is also what keeps the box on the road when a car is
    // shoved into the verge and the clamp eats half the push.
    const dlDone = r.lat - latWas;
    const wx = this.fTx[i] * ds + this.fRx[i] * dlDone;
    const wz = this.fTz[i] * ds + this.fRz[i] * dlDone;
    const b = this.bodies[i];
    b.x += wx;
    b.z += wz;
    return wx * nx + wz * nz;
  }

  /** Move one rival along its own road tangent, body included. */
  private slide(r: Rival, i: number, ds: number): void {
    const L = this.ctx.road.length;
    r.s += ds;
    r.u += ds;
    if (r.s >= L) r.s -= L;
    if (r.s < 0) r.s += L;
    r.prog.progress = r.u;
    const b = this.bodies[i];
    b.x += this.fTx[i] * ds;
    b.z += this.fTz[i] * ds;
  }

  /** Same projection for a velocity change, into the AI's own longitudinal and lateral rates. */
  /**
   * The rival's half of the player↔rival contact — the other side of the seam
   * whose player half lives in `VehiclePhysics.applyCars`. The physics computes
   * one contact impulse for the pair and, having applied `+J` to the player,
   * hands `−J` here (world XZ, N·s). Same publish/consume pattern as `bodies`
   * itself: OPTIONAL on the consumer side — physics feature-tests the method,
   * so either file ships alone without breaking the other, and neither side
   * double-counts (physics never moves a rival, this never moves the player).
   *
   * The impulse lands through `kick`, i.e. as a velocity change on the AI's
   * own longitudinal/lateral model, so the shoved car recovers exactly the way
   * it recovers from rival↔rival contact: the lateral spring pulls it back to
   * its racing line and the speed controller rebuilds pace. `CONTACT_LAT_MAX`
   * bounds the sideways component the way it bounds every other knock.
   */
  applyImpact(racerIndex: number, jx: number, jz: number): void {
    const i = racerIndex | 0;
    if (i < 0 || i >= this.rivals.length || i >= this.bodies.length) return;
    if (!Number.isFinite(jx) || !Number.isFinite(jz)) return;
    const b = this.bodies[i];
    const m = b.mass > 0 ? b.mass : AI_MASS;
    this.kick(this.rivals[i], i, jx / m, jz / m);
  }

  private kick(r: Rival, i: number, dvx: number, dvz: number): void {
    const dAlong = (dvx * this.fTx[i] + dvz * this.fTz[i]) * this.fInvT2[i];
    const dLat = (dvx * this.fRx[i] + dvz * this.fRz[i]) * this.fInvR2[i];
    r.v = Math.max(0, r.v + dAlong);
    r.vAlong = Math.max(0, r.vAlong + dAlong);
    r.latVel = clamp(r.latVel + dLat, -CONTACT_LAT_MAX, CONTACT_LAT_MAX);
    r.vLat = clamp(r.vLat + dLat, -CONTACT_LAT_MAX, CONTACT_LAT_MAX);
    const b = this.bodies[i];
    b.vx += dvx;
    b.vz += dvz;
  }

  /**
   * Hold one rival on its grid slot for the whole countdown — see "THE START" at
   * the top of this file for the measurement that made this necessary.
   *
   * The POSE fields (`s`, `u`, `lat`, `spin`, `bobPhase`) are deliberately not
   * touched: whatever `resetGrid` put there is what `syncInstances` composes,
   * every frame, bit-identical. Every RATE is pinned to zero, which is what stops
   * the lateral spring, the yaw slip and the steering angle from drifting the car
   * off its painted box while the longitudinal model reports a dutiful v = 0.
   * Brakes stay on (the lamps read as a car waiting on the lights) and the
   * driver's reaction timer is re-armed, so the launch is a clean one from a
   * standstill rather than a snap to speed.
   */
  private holdOnGrid(r: Rival): void {
    r.throttle = 0;
    r.brake = 1;
    r.v = 0;
    r.aLon = 0;
    r.ayLoad = 0;
    r.latVel = 0;
    r.latTarget = 0;
    r.vAlong = 0;
    r.vLat = 0;
    r.wheelSlip = 0;
    r.yawSlip = 0;
    r.steer = 0;
    r.pitch = 0;
    r.roll = 0;
    r.mistake = 0;
    r.rubber = 1;
    r.gripNow = r.gripK;
    r.lastGapAhead = 999;
    r.launch = r.reaction;
    r.prog.progress = r.u;
  }

  private driveRival(
    r: Rival, dt: number, L: number, holding: boolean, totalLaps: number,
  ): void {
    if (holding) { this.holdOnGrid(r); return; }
    const N = this.N;
    const i = this.idxAt(r.s);
    const iN = (i + 1) % N;
    const f = ((((r.s % L) + L) % L) / this.ds) - i;
    const kHere = lerp(this.kLine[i], this.kLine[iN], clamp(f, 0, 1));
    const dOffHere = lerp(this.dOff[i], this.dOff[iN], clamp(f, 0, 1));
    const offHere = lerp(this.off[i], this.off[iN], clamp(f, 0, 1));
    const hwHere = lerp(this.hwArr[i], this.hwArr[iN], clamp(f, 0, 1));

    // ── 1. how fast the line says we may go, a quarter-second ahead
    const look = this.idxAt(r.s + Math.max(6, r.v * 0.25));
    let vTarget = Math.min(this.vRef[i], this.vRef[look]);

    // ── 2. station keeping (§ PACK MANAGEMENT). Behind the player: up to +6 %
    // to close up. Ahead of the player: nothing at all — a car in front races
    // at its own pace; the leash below is a *ceiling*, applied only once it is
    // outside its band, and it can never make a car quicker.
    const behind = r.packRank < 0 ? -r.sd : 0;
    const wanted = 1 + CHASE_MAX * smoothstep(PACK_NEAR, PACK_NEAR + 420, behind);
    r.rubber = damp(r.rubber, wanted, 0.25, dt);
    let paceMul = r.pace * r.rubber;
    // form: a slow, per-driver wander so no two laps are carbon copies. The
    // ragged drivers wander more than the metronomes.
    const t = this.ctx.time;
    const form = 1 + (Math.sin(t * 0.19 + r.index * 2.1) * 0.004
      + Math.sin(t * 0.053 + r.index * 4.7) * 0.005) * (1.3 - r.consistency);
    paceMul *= form;
    if (r.finished) paceMul *= 0.72;
    vTarget *= paceMul;

    // ── 2b. the leash: hold station if this car has run away from its band.
    // Referenced to the player's smoothed pace so it converges instead of just
    // freezing the gap, and floored twice over so it never crawls.
    if (r.packRank >= 0) {
      const over = r.sd - (PACK_NEAR + r.packRank * PACK_STEP);
      if (over > 0) {
        const give = Math.min(CATCHUP_MAX, over / PACK_GAIN);
        // × pace × form: held cars must not all converge on one identical
        // number, or the field freezes into a rigid ladder of equal gaps. The
        // quick driver still holds station a shade faster than the slow one and
        // every gap breathes by a few metres over half a minute.
        const hold = Math.max(LEASH_MIN_V, this.pPace * (1 - give) * r.pace * form);
        if (hold < vTarget) vTarget = hold;
      }
    }

    // ── 3. traffic: who is ahead, and can we go round?
    const myLatAbs = offHere + r.lat;
    let latTarget = 0;
    let gapAhead = 999;
    let leadV = 0;
    let leadLat = 0;
    for (let e = 0; e <= RIVAL_COUNT; e++) {
      if (e === r.index) continue;
      const d = this.wrapDelta(this.entS[e] - r.s);
      const dl = this.entLat[e] - myLatAbs;
      if (d > 0 && d < 60 && Math.abs(dl) < 2.7 && d < gapAhead) {
        gapAhead = d;
        leadV = this.entV[e];
        leadLat = this.entLat[e];
      }
      // side by side — push apart, hard enough to avoid a shunt, no more
      if (Math.abs(d) < 5.4 && Math.abs(dl) < 2.5) {
        const push = (2.6 - Math.abs(dl)) * (dl > 0 ? -1 : 1);
        latTarget += push * 1.05;
      }
      // being caught: cover the inside if you have the stomach for it. kHere > 0
      // is a turn toward `RoadSample.right`, and the inside of such a corner is
      // the +right side, so `inside` is a lateral offset in the same axis
      // everything else here uses. Correct whichever way the road points.
      if (d < 0 && d > -14 && Math.abs(dl) < 3.4 && this.entV[e] > r.v + 1.5 && r.aggro > 0.5) {
        const inside = kHere > 0 ? 1 : -1;
        latTarget += inside * 1.1 * 0.5 * r.aggro;
      }
    }
    r.lastGapAhead = gapAhead;

    if (gapAhead < 60) {
      const closing = r.v - leadV;
      // pick the emptier side of the road and commit to it
      const room = hwHere - CAR_HALF - 0.6;
      const sideA = clamp(leadLat + 2.9, -room, room);
      const sideB = clamp(leadLat - 2.9, -room, room);
      const pick = Math.abs(sideA - myLatAbs) < Math.abs(sideB - myLatAbs) ? sideA : sideB;
      const canPass = Math.abs(pick - leadLat) > 2.2;
      const keen = r.aggro * 0.7 + 0.3;
      if (gapAhead < 26 && canPass && (closing > -0.5 || gapAhead < 12)) {
        latTarget += (pick - offHere) * keen;
        // alongside: stay on the throttle
        const safe = leadV + 8 * keen;
        if (vTarget > safe && gapAhead < 7) vTarget = Math.max(safe, leadV);
      } else {
        // no way past — settle in behind and lift progressively
        const follow = leadV + clamp((gapAhead - 9) * 0.55, -6, 14);
        if (follow < vTarget) vTarget = Math.max(0, follow);
      }
    }

    // stay on the road: total lateral must fit inside the tarmac
    const room = Math.max(0.4, hwHere - CAR_HALF - 0.25);
    latTarget = clamp(latTarget, -room - offHere, room - offHere);

    // ── 4. mistakes
    r.mistakeCd -= dt;
    if (r.mistake > 0) {
      r.mistake -= dt;
    } else if (r.mistakeCd <= 0) {
      // rolled every MISTAKE_ROLL seconds; ~1 slip per 80 s for the ragged
      // drivers, once in a blue moon for the metronomes
      const chance = (1 - r.consistency) * 0.06 * MISTAKE_ROLL;
      if (r.rand() < chance && r.v > 12) {
        const cornering = Math.abs(kHere) > 1 / 220;
        r.mistakeKind = cornering && r.rand() > 0.45 ? 0 : 1;
        r.mistake = r.mistakeKind === 0 ? 1.7 : 1.1;
        r.mistakeCd = 14 + r.rand() * 22;
      } else {
        r.mistakeCd = MISTAKE_ROLL;
      }
    }
    let gripMul = r.gripK;
    if (r.mistake > 0) {
      gripMul *= r.mistakeKind === 0 ? 0.80 : 0.72;
      // a mistake has to cost time, or it is just a wobble: the driver is off
      // the line and out of shape, so the whole section is slow
      vTarget *= r.mistakeKind === 0 ? 0.90 : 0.84;
    }

    // off the tarmac costs grip, and that is how a mistake turns into lost time
    const offRoad = Math.abs(myLatAbs) > hwHere ? clamp((Math.abs(myLatAbs) - hwHere) / 1.6, 0, 1) : 0;
    gripMul *= 1 - offRoad * 0.45;
    r.gripNow = gripMul;

    // ── 5. longitudinal. The countdown never reaches here — a held car returns
    // through `holdOnGrid` at the top — so this is the launch and the race.
    if (r.launch > 0) {
      r.launch -= dt;
      r.throttle = 0.25;
      r.brake = 0.4;
    }
    const err = vTarget - r.v;
    if (r.launch > 0) {
      // still waiting on the lights: revs up, brake on
    } else if (err > 0.4) {
      r.throttle = clamp(r.throttle + (clamp(err * 0.55, 0, 1) - r.throttle) * clamp(dt * 9, 0, 1), 0, 1);
      r.brake = damp(r.brake, 0, 14, dt);
    } else if (err < -0.5) {
      const want = clamp(-err * 0.26 + (r.mistake > 0 && r.mistakeKind === 1 ? 0.45 : 0), 0, 1);
      r.brake = clamp(r.brake + (want - r.brake) * clamp(dt * 11, 0, 1), 0, 1);
      r.throttle = damp(r.throttle, 0, 16, dt);
    } else {
      r.throttle = damp(r.throttle, 0.35, 6, dt);
      r.brake = damp(r.brake, 0, 8, dt);
    }
    const aAvail = Math.min(A_TRACTION * gripMul, AI_POWER / (AI_MASS * Math.max(r.v, 5)));
    const drag = 0.40 + 0.00092 * r.v * r.v + offRoad * 2.6;
    const a = r.throttle * aAvail - r.brake * A_BRAKE * gripMul - drag;
    r.aLon = damp(r.aLon, a, 12, dt);
    r.v = Math.max(0, r.v + a * dt);
    if (r.v > V_TOP * 1.05) r.v = V_TOP * 1.05;

    // ── 6. lateral: spring to the target, then wash wide if we asked too much.
    // GRIP_HEADROOM keeps a clean lap inside the limit, so understeer only shows
    // up when a driver is pushing, has made a mistake, or has run wide.
    const ayMax = AY_BASE * gripMul * GRIP_HEADROOM;
    const ayReq = r.v * r.v * Math.abs(kHere);
    r.ayLoad = damp(r.ayLoad, r.v * r.v * kHere, 10, dt);
    const latErr = clamp(latTarget - r.lat, -4, 4);
    const latAcc = latErr * 7.0 - r.latVel * 3.4;
    r.latVel = clamp(r.latVel + latAcc * dt, -4.5, 4.5);
    r.lat += r.latVel * dt;

    let understeer = 0;
    // Lateral rate applied straight to `lat` rather than through `latVel` — the
    // understeer wash and the off-line wander of a mistake. It is real motion of
    // the car, so it belongs in the published `CarBody` velocity: leaving it out
    // under-reported a washing car's speed by up to 1.27 m/s (3.1 %), measured.
    let latExtra = 0;
    if (ayReq > ayMax) {
      const over = (ayReq - ayMax) / Math.max(ayMax, 1);
      const wash = Math.min(2.6, over * 4.2);
      // washing wide = away from the inside = away from sign(kHere)·right
      latExtra -= Math.sign(kHere) * wash;
      r.lat -= Math.sign(kHere) * wash * dt;
      understeer = Math.sign(kHere) * Math.min(0.14, over * 0.25);
      // the driver notices and eases off
      r.v -= Math.min(6, over * 5) * dt;
    }
    if (r.mistake > 0 && r.mistakeKind === 0) {
      latExtra -= Math.sign(kHere || 1) * 1.5;
      r.lat -= Math.sign(kHere || 1) * 1.5 * dt;
    }
    r.lat = clamp(r.lat, -offHere - hwHere - 1.4, -offHere + hwHere + 1.4);

    // ── 7. advance along the spline (line length ≠ centreline length)
    const stretch = Math.sqrt(1 + dOffHere * dOffHere);
    const advance = (r.v * dt) / stretch;
    r.s += advance;
    r.u += advance;
    if (r.s >= L) r.s -= L;
    if (r.s < 0) r.s += L;
    // The same motion, resolved in the road frame, for `CarBody.vx/vz` and for
    // the contact impulse: along the tangent it is the arc-length rate; across
    // it, the racing line's own drift plus this car's deviation from it.
    r.vAlong = r.v / stretch;
    r.vLat = dOffHere * r.vAlong + r.latVel + latExtra;

    // ── 8. visual state
    //
    // HANDEDNESS. pathYaw, steerWant and ayLoad are all ROAD-frame quantities:
    // positive = toward `RoadSample.right`. yawSlip and steer become rotations
    // about the car's local +Y and roll a rotation about its local +Z, and both
    // of those are positive toward local +X, which is the car's LEFT. So each
    // picks up `visSign` (= −rightSign) on the way in, and nothing else in this
    // file does. Worked through:
    //   · steer — turning toward `right` must point the front wheels at `right`.
    //   · roll  — cornering toward `right` must lean the body AWAY from it, so
    //             the flank on the `right` side rises: that is +X down when +X
    //             is the left, hence the same factor.
    //   · yawSlip — a line moving toward `right` (dOff > 0) points the nose that
    //             way; understeer adds nose-into-the-corner on top.
    const vSafe = Math.max(r.v, 4);
    const pathYaw = Math.atan((r.v * dOffHere + r.latVel) / vSafe);
    r.yawSlip = damp(r.yawSlip, this.visSign * (pathYaw + understeer), 9, dt);
    const steerWant = clamp(Math.atan(this.wheelbase * kHere) * 1.15 + r.latVel * 0.06 + understeer * 0.8, -0.55, 0.55);
    r.steer = damp(r.steer, this.visSign * steerWant, 8, dt);
    r.pitch = damp(r.pitch, -clamp(r.aLon / 9.81, -1, 1) * 0.030, 6, dt);
    r.roll = damp(r.roll, this.visSign * clamp(r.ayLoad / 9.81, -1.2, 1.2) * 0.045, 6, dt);
    // wheelspin on the launch, lock-up under a big stop
    const slipWant = r.throttle > 0.9 && r.v < 22 ? 6 * (1 - r.v / 22)
      : r.brake > 0.85 ? -Math.min(r.v * 0.35, 8) : 0;
    r.wheelSlip = damp(r.wheelSlip, slipWant, 6, dt);
    r.spin = (r.spin + ((r.v + r.wheelSlip) / this.wheelR) * dt) % TAU;
    r.bobPhase += dt * (2 + r.v * 0.12);

    // ── 9. publish
    r.prog.progress = r.u;
    r.prog.lap = Math.max(1, Math.floor(r.u / L) + 1);
    if (!r.finished && r.u >= totalLaps * L) r.finished = true;
  }

  // ══════════════════════════════════════════════════ transforms

  private syncInstances(dt: number): void {
    const road = this.ctx.road;
    // Running lights fade in from 0.55 daylight (dusk) — pass09 showed the whole
    // field dark-lensed at golden hour — and are hard OFF at noon (daylight 1).
    const nightLamp = smoothstep(0.55, 0.18, 1 - this.night);
    let colorsDirty = false;
    // ── night paint dim. The second half of the frame-04 "cyan ghost" fix (the
    // first is the metal/rough retune at adoption): even a rough dielectric
    // returns the player's beam irradiance (~2 sun-units at 40 m, decay 1.22)
    // times albedo, so a bright driver colour STILL reads emissive after dark.
    // Scaling the instance colour toward black with nightLamp keeps the beam
    // return under the exposure's emissive threshold while daytime paint is
    // untouched (dim = 1 at nightLamp 0). Re-written only when the factor
    // actually moves — dawn/dusk — so steady night costs nothing extra.
    if (this.paintBatchRef) {
      const dim = 1 - 0.7 * nightLamp;
      if (Math.abs(dim - this.paintDimLast) > 0.004) {
        this.paintDimLast = dim;
        const pb = this.paintBatchRef;
        for (let i = 0; i < this.count; i++) {
          const id = pb.inst[i];
          if (id < 0) continue;
          _col.setHex(DRIVERS[i % DRIVERS.length].color).multiplyScalar(dim);
          pb.mesh.setColorAt(id, _col);
        }
      }
    }
    // Distance cull (see DRAW_DIST). Frustum culling is per instance inside each
    // batch and needs nothing here; this is the "not worth a pixel" test, and it
    // is measured against the camera the frame will actually be drawn from.
    const cam = this.ctx.camera;
    const cx = cam ? cam.position.x : 0;
    const cy = cam ? cam.position.y : 0;
    const cz = cam ? cam.position.z : 0;
    // The additive coronas are one InstancedMesh each with `frustumCulled = false`
    // (their instances are scattered over the circuit), so they are the one thing
    // here that cannot cull per instance. When the whole field is out of range
    // they can at least be switched off wholesale — measured: 2 draw calls and 168
    // triangles that were otherwise submitted with every instance colour at zero.
    let anyVisible = false;

    // ── contact-shadow frame state: displacement away from the sun (a blob that
    // agrees with the sky's key direction instead of being omnidirectional) and
    // an opacity that follows the light — full strength under a clear high sun,
    // softened under cloud, and a floor at night because the dark under a car is
    // occlusion, not sunlight. All scalars, no allocation.
    let shX = 0;
    let shZ = 0;
    if (this.shadowMat) {
      const es = this.ctx.env?.state;
      let dl = 1;
      let cc = 0.35;
      if (es) {
        dl = clamp(es.daylight ?? 1, 0, 1);
        cc = clamp(es.cloudCover ?? 0.35, 0, 1);
        const sd = es.sunDirection;
        if (sd) {
          // offset = h·horizontal/elevation with h ≈ 0.45 m (the body's mass
          // centre), capped so a horizon sun cannot slide the blob off the car.
          const k = Math.min(1.2, 0.45 / Math.max(sd.y, 0.2));
          shX = -sd.x * k;
          shZ = -sd.z * k;
        }
      }
      this.shadowMat.opacity = 0.34 + 0.46 * dl * (1 - 0.45 * cc);
    }

    for (let i = 0; i < this.count; i++) {
      const r = this.rivals[i];
      road.sampleAt(r.s, this.rs);
      const rs = this.rs;
      _fwd.copy(rs.tangent);
      _rgt.copy(rs.right);
      // HANDEDNESS. The mesh's local +X is the car's LEFT (forward +Z, up +Y ⇒
      // right = cross(forward, up) = −X), so the world column for local X is the
      // road's left: −rightSign · right. That also keeps the basis right-handed.
      // The old `makeBasis(right, up, forward)` with `up = forward × right` is two
      // reflections that cancel to det = +1 with a MEASURED up.y = −1 — the whole
      // field driving upside down, with the body bob pushing it into the road —
      // the moment the road emits the corrected right vector. Both are avoided by
      // construction rather than by knowing which way the road points today:
      //   left = −rightSign · right,   up = forward × left,   det = +1 always,
      // and `up` still carries the banking roll, because `right` does.
      _lft.copy(_rgt).multiplyScalar(-this.rightSign);
      _upv.copy(_fwd).cross(_lft).normalize();

      const total = this.offAt(r.s) + r.lat;
      const bob = Math.sin(r.bobPhase * 3.1) * 0.006 + Math.sin(r.bobPhase * 1.7) * 0.004;
      _v1.copy(rs.position).addScaledVector(_rgt, total).addScaledVector(_upv, bob);
      r.prog.worldPosition.copy(_v1);

      // chassis frame: planted on the banked, graded road surface
      _basis.makeBasis(_lft, _upv, _fwd);
      _q1.setFromRotationMatrix(_basis);
      _q2.setFromAxisAngle(_axisY, r.yawSlip);
      _q1.multiply(_q2);
      _m1.compose(_v1, _q1, _one);

      // body frame: chassis + weight transfer, pivoting about a roll centre
      // 0.32 m up rather than about the tarmac.  T(rc) · R · T(−rc)
      _e1.set(r.pitch, 0, r.roll, 'YXZ');
      _q2.setFromEuler(_e1);
      _m2.makeTranslation(0, ROLL_CENTRE, 0);
      _m3.makeRotationFromQuaternion(_q2);
      _m2.multiply(_m3);
      _m3.makeTranslation(0, -ROLL_CENTRE, 0);
      _m2.multiply(_m3);
      _m2.premultiply(_m1);

      // ── visibility. Nothing here duplicates the frustum test the batch already
      // does per instance; this is purely "too far away to be worth a draw".
      let vis = true;
      if (cam) {
        const dx = _v1.x - cx;
        const dy = _v1.y - cy;
        const dz = _v1.z - cz;
        vis = dx * dx + dy * dy + dz * dz < this.drawDist2;
      }
      if (vis) anyVisible = true;

      // One matrix write per rival per batch, straight into the batch's matrix
      // texture. The batch objects themselves stay at identity for the whole
      // session, so no scene-graph matrix is touched at all any more.
      for (let b = 0; b < this.bodyBatches.length; b++) {
        const bb = this.bodyBatches[b];
        const id = bb.inst[i];
        if (id < 0) continue;
        bb.mesh.setMatrixAt(id, _m2);
        bb.mesh.setVisibleAt(id, vis);
      }
      if (this.mGlowF) this.mGlowF.setMatrixAt(i, _m1);
      if (this.mGlowR) this.mGlowR.setMatrixAt(i, _m1);

      // Contact shadow: the ROAD frame (position on the tarmac, banked/graded
      // basis, yaw slip — but no squat, roll or bob), lifted 25 mm along the
      // road normal and displaced away from the sun. A culled car collapses its
      // instance to zero scale so nothing is rasterised.
      if (this.mShadow) {
        if (vis) {
          _v2.copy(_v1).addScaledVector(_upv, 0.025);
          _v2.x += shX;
          _v2.z += shZ;
          _m3.compose(_v2, _q1, _one);
        } else {
          _m3.makeScale(0, 0, 0);
        }
        this.mShadow.setMatrixAt(i, _m3);
      }

      // Wheels ride the chassis, not the body: the tyre stays on the tarmac
      // while the sprung mass pitches and rolls above it. Only a couple of
      // centimetres of surface jitter here.
      //
      // HANDEDNESS OF THE SPIN. `wheelRest[w]` carries whatever mirroring the
      // builder used to point a corner's outboard face outboard, and it is applied
      // FIRST (innermost). The spin is therefore a rotation about the MOUNT
      // frame's +X — the chassis's — which is the same world axis for all four
      // corners, so both sides roll the same way without a per-corner sign. A
      // spin applied inside the mirror instead would roll one side backwards.
      for (let w = 0; w < 4; w++) {
        const front = w < 2;
        // One batch per wheel material holds both axles' geometry and all 28
        // corners, so the slot is simply car·4 + corner.
        const wi = i * 4 + w;
        const jitter = Math.sin(r.bobPhase * 4.3 + w * 1.9) * 0.008;
        const p = this.wheelPos[w];
        _v2.set(p.x, p.y + jitter, p.z);
        _e1.set(r.spin, front ? r.steer : 0, 0, 'YXZ');
        _q2.setFromEuler(_e1);
        _m2.compose(_v2, _q2, _one);
        _m2.multiply(this.wheelRest[w]);
        _m2.premultiply(_m1);
        for (let k = 0; k < this.wheelBatches.length; k++) {
          const wb = this.wheelBatches[k];
          const id = wb.inst[wi];
          if (id < 0) continue;
          wb.mesh.setMatrixAt(id, _m2);
          wb.mesh.setVisibleAt(id, vis);
        }
        // A caliper steers with the hub but does not spin: same transform, no spin.
        if (this.caliperBatches.length) {
          _e1.set(0, front ? r.steer : 0, 0, 'YXZ');
          _q2.setFromEuler(_e1);
          _m3.compose(_v2, _q2, _one);
          _m3.multiply(this.caliperRest[w]);
          _m3.premultiply(_m1);
          for (let k = 0; k < this.caliperBatches.length; k++) {
            const cb = this.caliperBatches[k];
            const id = cb.inst[wi];
            if (id < 0) continue;
            cb.mesh.setMatrixAt(id, _m3);
            cb.mesh.setVisibleAt(id, vis);
          }
        }
      }

      // ── lamps. The tail level is per driver and rides the instance colour of the
      // one shared tail material (see `patchLampEmissive`); the head level is a
      // function of daylight alone, identical for the whole field, so it stays a
      // plain uniform and is driven once below the loop.
      const brake = r.brake;
      const tailLevel = 0.16 + nightLamp * 0.55 + brake * 2.6;
      if (this.tailBatch >= 0) {
        const tb = this.bodyBatches[this.tailBatch];
        const id = tb.inst[i];
        if (id >= 0) {
          _col.setRGB(tailLevel, tailLevel, tailLevel);
          tb.mesh.setColorAt(id, _col);
        }
      }
      // ── view-angle gate for the additive glows. Every corona quad is
      // DoubleSide with `depthWrite: false`, and the car's glass writes no depth
      // either, so from behind a rival the whole front glow assembly — the two
      // lamp quads AND the 3.4×7 m ground pool ahead of the bumper — was visible
      // THROUGH the cabin, additively, tinted by the rear glass: pass03 frame
      // 04's "self-glowing cyan ghost". A headlamp corona is forward-directed
      // light, so it fades out as the camera swings behind the car (and the tail
      // glow symmetrically as the camera swings ahead), which also kills the
      // ground pool where the body cannot occlude it. Horizontal-plane test on
      // the road tangent — yawSlip is a couple of degrees and does not matter.
      let toCamF = 1;
      if (cam && vis) {
        const dxh = cx - _v1.x;
        const dzh = cz - _v1.z;
        const dh2 = dxh * dxh + dzh * dzh;
        if (dh2 > 1e-6) {
          toCamF = (dxh * _fwd.x + dzh * _fwd.z) / Math.sqrt(dh2);
        }
      }
      // A culled car must not leave a corona hanging in the air at 1.5 km, so the
      // additive glows go dark with it rather than being left at their last value.
      if (this.mGlowF) {
        // 0.55, not the old 0.9: at 0.9 the rival's own pool outshone the
        // player's SpotLight pool in frame 04 — the AI field should read a stop
        // dimmer than the hero car, not brighter.
        const g = vis ? nightLamp * 0.55 * smoothstep(-0.15, 0.3, toCamF) : 0;
        _col.setRGB(g, g, g);
        this.mGlowF.setColorAt(i, _col);
      }
      if (this.mGlowR) {
        // NIGHT-gated. This corona used to draw at 0.035–0.35 in full daylight,
        // which is exactly the "taillights are unlit orange smears at noon" of
        // pass09 — a 1 m additive quad over the fascia. The daytime brake read
        // is the tail lamp's own emissive (brake·2.6 on the instance colour);
        // the corona is only for the glow a lens really has after dark.
        const g = vis
          ? nightLamp * (0.38 + brake * 0.95) * smoothstep(0.15, -0.3, toCamF)
          : 0;
        _col.setRGB(g, g, g);
        this.mGlowR.setColorAt(i, _col);
      }
      colorsDirty = true;
    }

    const headLevel = 0.16 + nightLamp * 2.4;
    if (this.headMat) driveLamp(this.headMat, headLevel, 1, 0.985, 0.93);
    if (this.tailMat && !this.tailEmissive) {
      // Unlit fallback: the instance colour IS the output, so the shared base
      // colour must stay at the lamp hue and unit brightness.
      driveLamp(this.tailMat, 1, 1, 0.045, 0.025);
    }
    // Both coronas are pure night dressing now (every instance colour above is a
    // multiple of `nightLamp`), so in daylight the draw itself is skipped — the
    // two calls this saves in every clear-weather frame are what pay for the
    // contact shadow's one.
    const glowsOn = anyVisible && nightLamp > 0.01;
    if (this.mGlowF) {
      this.mGlowF.instanceMatrix.needsUpdate = true;
      this.mGlowF.visible = glowsOn;
    }
    if (this.mGlowR) {
      this.mGlowR.instanceMatrix.needsUpdate = true;
      this.mGlowR.visible = glowsOn;
    }
    if (this.mShadow) {
      this.mShadow.instanceMatrix.needsUpdate = true;
      this.mShadow.visible = anyVisible;
    }
    if (colorsDirty) {
      if (this.mGlowF?.instanceColor) this.mGlowF.instanceColor.needsUpdate = true;
      if (this.mGlowR?.instanceColor) this.mGlowR.instanceColor.needsUpdate = true;
    }
    void dt;
  }

  dispose(): void {
    // A consumer may still be holding the array; empty it so a torn-down field
    // cannot leave phantom colliders standing on the circuit.
    this.bodies.length = 0;
    // A BatchedMesh owns its own buffer geometry and its matrix/colour/indirect
    // textures, so it has to be disposed itself; the merged sources it was built
    // from were released as they went in.
    for (const b of this.bodyBatches) b.mesh.dispose();
    for (const b of this.wheelBatches) b.mesh.dispose();
    for (const b of this.caliperBatches) b.mesh.dispose();
    for (const g of this.geoms) g.dispose();
    for (const m of this.mats) m.dispose();
    this.geoms.length = 0;
    this.mats.length = 0;
    this.bodyBatches.length = 0;
    this.wheelBatches.length = 0;
    this.caliperBatches.length = 0;
    this.shared.clear();
    this.tailMat = null;
    this.headMat = null;
    this.tailBatch = -1;
    this.wheelRest.length = 0;
    this.caliperRest.length = 0;
    this.wheelPos.length = 0;
    this.mGlowF = null;
    this.mGlowR = null;
    this.paintBatchRef = null;
    this.paintDimLast = -1;
    this.mShadow = null;
    this.shadowMat = null;
    this.object.clear();
  }
}

// ─────────────────────────────────────────────────────────── small helpers

/** Circular box blur, `passes` times, using `tmp` as ping-pong storage. */
function boxBlur(src: Float64Array, dst: Float64Array, tmp: Float64Array, radius: number, passes: number): void {
  const n = src.length;
  let a: Float64Array = tmp;
  let b: Float64Array = dst;
  a.set(src);
  const inv = 1 / (radius * 2 + 1);
  for (let p = 0; p < passes; p++) {
    let acc = 0;
    for (let k = -radius; k <= radius; k++) acc += a[((k % n) + n) % n];
    for (let i = 0; i < n; i++) {
      b[i] = acc * inv;
      acc -= a[((i - radius) % n + n) % n];
      acc += a[((i + radius + 1) % n + n) % n];
    }
    const t = a; a = b; b = t;
  }
  if (a !== dst) dst.set(a);
}

/** An upright quad in the XY plane at z, tinted by the builder's current colour. */
function quadXY(b: Builder, x: number, y: number, z: number, w: number, h: number, cr: number, cg: number, cb: number): void {
  b.tint(cr, cg, cb);
  const hw = w * 0.5, hh = h * 0.5;
  const a = b.vertex(x - hw, y - hh, z, 0, 0, 1, 0, 0);
  const c = b.vertex(x + hw, y - hh, z, 0, 0, 1, 1, 0);
  const d = b.vertex(x + hw, y + hh, z, 0, 0, 1, 1, 1);
  const e = b.vertex(x - hw, y + hh, z, 0, 0, 1, 0, 1);
  b.quad(a, c, d, e);
}

/** A quad lying on the tarmac, centred `z` ahead of the car — the headlight pool. */
function quadGround(b: Builder, x: number, y: number, z: number, w: number, d: number, cr: number, cg: number, cb: number): void {
  b.tint(cr, cg, cb);
  const hw = w * 0.5, hd = d * 0.5;
  const a = b.vertex(x - hw, y, z - hd, 0, 1, 0, 0, 0);
  const c = b.vertex(x + hw, y, z - hd, 0, 1, 0, 1, 0);
  const e = b.vertex(x + hw, y, z + hd, 0, 1, 0, 1, 1);
  const f = b.vertex(x - hw, y, z + hd, 0, 1, 0, 0, 1);
  b.quad(a, c, e, f);
}
