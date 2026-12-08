/**
 * RoadNetwork — the circuit itself: layout design, centreline mathematics and
 * the tarmac / shoulder / kerb / verge meshes.
 *
 * ── HANDEDNESS — READ THIS BEFORE USING ANY LATERAL VALUE FROM THIS FILE ───
 *
 * three.js is RIGHT-handed with Y up, so for a body facing along `tangent`:
 *
 *     right = normalize(cross(tangent, up))          // = −X at heading 0
 *
 * `RoadSample.right` is exactly that vector, rolled about the tangent by the
 * banking angle so it lies in the road plane. It is the TRUE VISUAL RIGHT — what
 * a driver travelling along `tangent` sees on their right hand.
 *
 * Consequently, and this is the part every consumer must key off:
 *
 *   • A POSITIVE LATERAL OFFSET IS THE DRIVER'S RIGHT.
 *     `position + right * d` with d > 0 is d metres to the driver's right;
 *     the signed `lateral` returned by `projectPoint` / `project` is positive
 *     for points to the driver's right.
 *   • `curvature` is positive on a RIGHT-hand corner. It is defined by
 *     dT/ds = curvature · right, so "positive curvature bends the road toward
 *     `right`" is the definition rather than a claim about it.
 *   • `banking` carries the same sign as `curvature`: positive banking drops the
 *     right-hand edge, which is correct superelevation for a right-hander.
 *   • The tarmac ribbon's `uv.x` runs with `right`: −1 is the LEFT tarmac edge,
 *     +1 the RIGHT one. `uv.x * aRoad.x` is signed metres to the driver's right.
 *
 * Until this pass all four of those were the mirror image of what they claimed,
 * because the frame was baked as `up × tangent` (= +X at heading 0, which is the
 * driver's LEFT). The whole set flipped together in one step, so the built
 * geometry is unchanged — only the labels on it are now true. Anything outside
 * this file that hard-codes a lateral direction, or that pairs a lateral offset
 * with handed content (signage, text, which side traffic passes on, which side a
 * barrier protects), must be re-checked against the rule above.
 *
 * ── How the circuit is built ───────────────────────────────────────────────
 * 1. LAYOUT is authored as a list of highway-design elements (straights and
 *    turns with clothoid transitions). THE SCHEMA AND THE LAYOUTS THEMSELVES
 *    LIVE IN `./circuits.ts` — there is more than one circuit now, and a second
 *    circuit is a second element list rather than new machinery. This file
 *    fetches the selected list through `getCircuitElements()` in
 *    `designCircuit` and is otherwise entirely layout-agnostic. Integrating
 *    that schema at a fixed step gives a plan-view polyline whose *curvature*
 *    is continuous — real roads never step from straight to constant-radius,
 *    and neither does this one. The schema's signed turn angles sum to exactly
 *    ±360°, so the heading closes; the residual *position* error is nulled
 *    exactly by solving a 2×2 system for the length of the two straights marked
 *    `free`. The nine ways that closure can fail SILENTLY, and the assertion
 *    that catches them, are documented at the top of `circuits.ts`.
 * 2. ELEVATION is the terrain's own profile, low-pass filtered (a road cuts and
 *    fills, it does not follow every bump), plus an authored profile of climbs,
 *    descents and two blind crests. The result is then projected onto the HARD
 *    constraints {max grade, max rate of grade change} by iterated relaxation
 *    run to convergence, with a SOFT pull toward the terrain that keeps
 *    earthworks small wherever the ground allows it (see MAX_GRADE for the
 *    measured trade-off and why cut/fill cannot also be hard on this terrain).
 * 3. The polyline becomes the CONTROL POINTS of a closed, periodic, natural
 *    cubic spline (interpolating and C2 — curvature is continuous everywhere
 *    including across the seam at s=0, so there are no kinks). The spline gives
 *    analytic first and second derivatives, hence exact curvature and banking.
 * 4. A fixed-spacing FRAME TABLE (position/tangent/right/normal/curvature/
 *    banking/width/kerb/marking, every FRAME_DS metres) is baked from the
 *    spline. Everything at runtime reads that table: `sampleAt` is two lookups
 *    and a lerp, and `projectPoint` is a uniform-grid hash plus a local segment
 *    projection — no scanning of the whole track.
 * 5. GEOMETRY is emitted as chunked ribbons (~380 m) so frustum culling works,
 *    tessellated adaptively from horizontal and vertical curvature.
 *
 * ── UV layout of the tarmac ribbon (roadMaterial.ts depends on this) ───────
 *   uv.x  signed lateral position along `RoadSample.right` (the driver's right —
 *         see the HANDEDNESS block above), NORMALISED by the local half-width:
 *         −1 = left tarmac edge, 0 = centreline, +1 = right tarmac edge, then
 *         a narrow edge-lip step and the sealed shoulder beyond that.
 *         Normalising means the shader can find the tarmac edge with the
 *         constant 1.0 even though the road breathes between 3.15 m and 5.1 m
 *         of half-width.
 *   uv.y  arc length along the centreline in METRES (0 … length). Texture
 *         repeats are therefore physically correct and independent of the
 *         tessellation, and the material can place the start/finish grid and
 *         the dash phase from absolute distance.
 *   aTexS the SAME arc length reduced modulo UV_SUPERTILE per chunk. Feature
 *         placement wants absolute distance; a texture sampler does not — see
 *         UV_SUPERTILE for why handing it 8 000 repeats destroys the aggregate.
 *   aRoad vec4(halfWidth m, curvature 1/m signed, banking rad signed, rubber).
 *         `uv.x * aRoad.x` recovers metres from the centreline, so painted
 *         lines keep a constant physical width as the road widens.
 *   aAlong world-space unit tangent — the shader builds its normal-mapping
 *         tangent frame from it (x = across, y = along), which is what lets the
 *         wet-road highlight stretch along the direction of travel.
 *   aMark vec2(type, metres from the mark origin): 0 none, ±1 corner arrow
 *         (sign = turn direction, in the same convention as `curvature`, so the
 *         shader can offset the arrowhead by `sign * uv.x` and have it point
 *         into the turn without knowing which way is right).
 *
 * The verge ribbon uses uv = (metres from the tarmac edge, metres along) and
 * aVerge = vec2(blend 0..1, ambient occlusion). The kerb ribbon uses
 * uv = (0..1 across the kerb, metres along) and aKerb = vec2(side, taper).
 *
 * ── How the road meets the ground ──────────────────────────────────────────
 * The terrain is graded to a datum BELOW the lowest point of the built roadway
 * (crown + edge lip + shoulder cross-fall + the full banking arm + VERGE_FALL),
 * not to the centreline, and the verge ribbon is additionally clamped to stay
 * above whatever height the terrain actually reports at each station. Between
 * them those two rules make it impossible for ground to poke through the
 * roadway or for a gap to open at the shoulder, which is the one thing about
 * this join that cannot be allowed to be approximately right.
 */
import * as THREE from 'three';
import type { GameContext, IRoadNetwork, RoadSample } from '../core/types';
import { clamp, lerp, smoothstep } from '../core/types';
import { createRoadMaterials, type RoadMaterials } from './roadMaterial';
import { getCircuitElements, getCircuitId, integrateLayout, layoutClosure } from './circuits';
import { getCircuitVenue, DESIGN_DS, SCALE, type VenueProfile } from './circuits';

/**
 * THE CIRCUIT SCHEMA AND THE AUTHORED LAYOUTS NOW LIVE IN `./circuits.ts`.
 *
 * A second circuit is a second ELEMENT LIST, not new machinery, so the element
 * schema — `Element`, `SCALE`, `DESIGN_DS`, `turnCurvature`, `integrateLayout`,
 * `layoutClosure` — moved next to the data it describes. All of it is pure
 * maths with no Three.js dependency, which is also what lets the main menu read
 * the circuit list before the world exists.
 *
 * The move is structural, not cosmetic: the menu must know the selection before
 * `RoadNetwork` is constructed (Terrain grading, Scatter and Props are all
 * shaped around the road corridor and are built after it), and if `circuits.ts`
 * imported a value back from this file the cycle would be real and would bite
 * at module-evaluation time. It does not — the dependency runs one way.
 *
 * THERE IS NO RE-EXPORT SHIM HERE, DELIBERATELY. There was one — eleven names
 * plus three types, forwarded "so any tooling that imported it from RoadNetwork
 * keeps working" — and no such tooling existed: `src/ui/MainScreen.ts` imports
 * from `./circuits` directly and `tools/probe71.mjs` imports
 * `/src/world/circuits.ts` directly. In a repo whose whole history is a handful
 * of commits, that was a compatibility layer for callers that have never
 * existed, and its real effect was to make every one of those names reachable
 * by two paths, which is how a schema starts to drift. Import from
 * `./circuits`.
 *
 * `designCircuit` below calls `getCircuitElements()` exactly once. Nothing else
 * in this file reads the selection.
 */

const DEG = Math.PI / 180;

// Elevation shaping constants. These are road-engineering numbers, not taste:
/**
 * Low-pass wavelength used to turn the terrain profile into a road profile.
 *
 * 240 m, up from 170. This is the single number that decides whether the road
 * is a *scar* in the landscape or a strip of tape draped over it: the longer
 * the filter, the straighter the vertical alignment, the more the road refuses
 * to follow the ground and the deeper the cuttings and embankments it has to
 * leave behind. At 170 m the alignment tracked every hillside so closely that
 * the earthworks were sub-metre and invisible.
 */
const PROFILE_SIGMA = 240;
/**
 * Maximum longitudinal grade — HARD, and honest about what it costs.
 *
 * The 0.085 that used to sit here was a fiction: measured offline against the
 * real heightfield, the shipped profile carried grades up to 54.7 % (697 of
 * 1244 design points over 8.5 %), because the projection loop ran the cut/fill
 * clamp and the grade relaxation against each other for a few dozen passes and
 * the clamp always won — pairwise relaxation needs thousands of sweeps to move
 * height error hundreds of metres, and it was given six. The pass-09 review's
 * "background road climbs straight up the mountain crest as a ribbon draped on
 * the heightmap at an implausible grade" is exactly that: the hero-shot climb
 * out of T1 measures 40–55 %.
 *
 * The constraint sets do not intersect on this terrain: holding a true 8.5 %
 * everywhere demands ~100 m of cut through the south-west massif and floats
 * the road ~38 m off the ground on average (measured — the terrain rises >12 %
 * along 41 % of the alignment). So the grade cap is set where the trade curve
 * bends: 16 % is a steep alpine-pass grade that still reads as a road, and it
 * costs a mean cut/fill of ~20 m against the shipped ~12 m, with the residual
 * deep cuts concentrated in a handful of set-piece gorge crossings that the
 * corridor grading carves with real batters. Measured result of this solver on
 * the real terrain: maxG 16.0 %, mean cut/fill 19.9 m, worst 79 m at one
 * massif crossing (s≈9 550).
 */
const MAX_GRADE = 0.16;
/**
 * Maximum |d²y/ds²|. At 60 m/s a crest of 0.0016 1/m pulls 5.8 m/s² off the
 * tyres — the car goes light and the corner goes blind, but it does not launch.
 */
const MAX_VCURV = 0.0016;
/**
 * Earthworks band, metres — how far above/below raw ground the profile is
 * PULLED back toward each round, not a hard clamp. A hard clamp is what broke
 * the old solver: alternating a hard clamp with an under-converged grade
 * relaxation left 50 % grades at every clamp boundary. The soft pull (weight
 * CUT_FILL_PULL per round) lets the grade and curvature constraints — which
 * ARE hard, and get the last, fully-converged word — spend earthworks where
 * the terrain demands it and stay on the ground everywhere else.
 */
const SOFT_CUT_FILL = 18;
/** Per-round weight of the pull toward the SOFT_CUT_FILL band. */
const CUT_FILL_PULL = 0.35;

// ───────────────────────────────────────────────── cross-section constants

/** Positive camber is capped here; more than ~7° looks like a banked oval. */
const MAX_BANK = 7 * DEG;
/** rad of bank per 1/m of curvature: full bank at about R = 90 m. */
const BANK_GAIN = 12.5;
/**
 * Hard bounds on tarmac half-width, metres. The authored `hw` field is clamped
 * to this in `RoadPath` after smoothing, so no amount of later editing of an
 * element list in `circuits.ts` can put an arbitrary apron on a rural road.
 * 3.15 m is a 6.3 m carriageway, which is the tightest a road can be and still
 * let two cars pass.
 *
 * ── THE CEILING WENT 4.30 → 5.10, AND HERE IS THE WHOLE ARGUMENT ──────────
 *
 * 4.30 m — an 8.6 m carriageway — was set when this world contained exactly one
 * circuit and that circuit was an alpine road course; the docstring called it
 * "the widest thing this world is allowed to contain" and was right about the
 * world it described. The registry now also contains two layouts authored as
 * GRAND PRIX circuits, and an 8.6 m carriageway is 4.3 car-widths. Real Formula
 * 1 tarmac is 12–15 m, i.e. 6–7.5 car-widths, and the width is not decoration:
 * it is why two cars can be side by side into a braking zone at all.
 *
 * 5.10 m is a 10.2 m carriageway, or 5.1 car-widths. That is deliberately short
 * of the real thing rather than at it, because everything else in this world —
 * the lanes, the hedges, the villages, the viaduct — is scaled to a rural road,
 * and a 15 m ribbon through it would read as a runway with a hamlet beside it.
 *
 * THE TWO INCUMBENT LAYOUTS CANNOT MOVE, and that is provable rather than
 * hoped for. `RoadPath` computes `clamp(blur(hw), MIN, MAX)`; the Grand Prix's
 * largest authored `hw` is 4.25 and the Club's is 4.25, a box blur of values
 * ≤ 4.25 is ≤ 4.25, and a clamp whose ceiling rises above a value it never
 * reached cannot change it. So raising MAX is a no-op on every metre of both
 * older circuits, by construction — and probe71 prints each layout's built
 * `hw` range every run, so the claim stays checkable.
 */
const MIN_HALF_WIDTH = 3.15;
const MAX_HALF_WIDTH = 5.10;

/**
 * Sealed shoulder width beyond the tarmac edge, metres.
 *
 * 0.85 m, down from 1.05. The sealed shoulder is drawn by the same ribbon and
 * the same material as the tarmac, so every centimetre of it is read by the eye
 * as carriageway; a 1.05 m hard strip on each side was adding 2.1 m to the
 * apparent width of the road for no visual gain. The kerb section still fits
 * inside it (its outer face reaches 0.66 m from the tarmac edge).
 */
const SHOULDER_W = 0.85;
/**
 * Unsealed verge width beyond the shoulder, metres.
 *
 * 3.6 m, down from 5.0. The verge ribbon is the *graded bench* — hardcore
 * strip, then the drainage ditch, and that is all. Everything outside it is the
 * cut or fill batter, and the batter belongs to the terrain (see
 * `gradeTerrain`), because only the terrain can carry it out to where the
 * natural ground actually is. The old 5 m verge plus a 26 m terrain blend put a
 * 41 m dead-flat apron down the middle of every hillside, which is the "grey
 * apron taped across the landscape" the review saw. Bench plus batter is now
 * ~21 m and the batter is roughly twice as steep.
 */
const VERGE_W = 2.9;
/**
 * Peak lateral wander of the OUTER verge edge, metres (±).
 *
 * The verge ribbon used to end at a mathematically exact offset from the
 * centreline, and because the terrain beyond it is a different material there
 * was a hard value step running the whole length of the lap — "the shoulder ends
 * in a continuous knife-line with a 20 cm value step and no transition band at
 * all". The material's gravel/grass boundary already wanders; the *geometry*
 * boundary did not, so the wander had nothing to hide behind.
 *
 * Only the outer station and the buried apron move, so the ditch and hardcore
 * cross-section are untouched. Moving the edge INWARD is safe (the terrain there
 * is graded flat to the corridor datum, which is below the roadway) and moving
 * it OUTWARD is safe (every station is floor-clamped to the ground it sits on
 * and the apron hangs APRON_DROP below), so neither direction can open a gap.
 */
const VERGE_WOBBLE = 0.46;
/**
 * Width of the terrain blend outside the graded bench, metres — the cut/fill
 * batter. Handed straight to `Terrain.flattenCorridor` as its `falloff`.
 *
 * 26, up from 18: the elevation solver now holds a real grade cap and pays for
 * it with deeper earthworks (mean ~20 m, worst ~79 m at the south-west massif
 * gorge), and an 18 m batter at those depths is a vertical curtain. 26 m puts
 * the common 10–20 m cuts at a readable 21–38° engineered bench; the one deep
 * gorge stays steep, which is what a rock gorge is.
 */
const BATTER_W = 26;

// ══════════════════════════════════════════════════════════════════════════
//  THE VENUE ENVELOPE
// ══════════════════════════════════════════════════════════════════════════
//
// A permanent circuit's defining feature, seen from the cockpit, is not its
// grandstands — it is the GROUND. Barcelona's Turn 1 has ~55 m of flat, sealed
// run-off outside it; ours had 0.92 m of verge and then a hillside. Every piece
// of track furniture added on top of that stands on an embankment one metre
// from the tarmac, which is the definition of a mountain road, and it is why
// the player said the F1 layouts still looked like the road courses.
//
// So the ground comes first and everything else stands in it. The widths come
// from the layout's `VenueProfile`; what is NOT taken on faith is whether the
// land will accept them.
//
// ── WHY IT IS MEASURED ────────────────────────────────────────────────────
//
// A real circuit is built on ground chosen for being flat. Ours cannot choose:
// it is laid over an alpine valley whose mean cut/fill is 5.4 m (Thornbury) to
// 19.9 m (Ashcombe GP), with a 47 m spike at one crossing. Asserting a 55 m
// bench there does not produce Barcelona, it produces a flat-topped mesa across
// a gorge — a worse lie than the narrow embankment it replaced.
//
// So `measureVenueEnvelope` walks outward from the centreline at every station
// and stops where holding the ground flat would cost more earthwork than a
// circuit builder would move. The envelope that comes back hugs the flat ground
// and pinches in the gorges, which is what a circuit threaded through real
// terrain actually looks like.
/** Lateral probe pitch when walking out to find where the flat ground ends, m. */
const V_PROBE_STEP = 3;
/**
 * Maximum rate the envelope may change, metres of width per metre of arc.
 *
 * The measurement is per-station and the terrain under it is noisy, so the raw
 * result steps. A bench edge that steps is a scallop the eye follows all the
 * way down the lap. 0.28 is a ~16° taper, which is about what a real run-off
 * transition looks like, and it is applied forwards and backwards so a pinch
 * point pulls its neighbours in rather than being widened back out.
 */
const V_TAPER_RATE = 0.28;
/** Smoothing passes over the measured envelope, ±`V_SMOOTH_HALF` stations. */
const V_SMOOTH_PASSES = 3;
const V_SMOOTH_HALF = 6;
/** Top speed used to cap the notional corner-entry speed, m/s. */
const V_TOP_SPEED = 90;
/** Lateral grip assumed when turning a corner radius into an entry speed. */
const V_MU = 1.33;
/** Longitudinal acceleration assumed when integrating an achievable speed, m/s². */
const V_ACCEL = 6;
/**
 * How far before a corner the braking zone's wide run-off starts, metres.
 *
 * A heavy stop needs its run-off where the car would leave the road, which is
 * under braking, not at the apex.
 */
const V_BRAKE_LEAD = 130;
/**
 * Flat ground kept BEYOND the barrier face on a STREET venue, metres — the
 * wall's own foundation strip and the walkway squeezed behind it.
 *
 * A street circuit's bench floor is `hw + barrierOffset + this`, not the
 * `hw + SHOULDER_W + VERGE_W + VERGE_WOBBLE` ≈ hw + 4.21 m the permanent
 * circuits keep: Monaco's armco stands 1.6 m off the tarmac (the authored
 * `barrierOffset`) and the closeness IS the venue — a 4.21 m graded verge
 * would put the wall in the middle of an apron and the buildings behind an
 * apron behind that. Only `applyVenueEnvelope` reads this, only when
 * `venue.street` is set, so the incumbent floor expression is untouched
 * everywhere probe97 hashes.
 */
const V_STREET_BENCH = 0.9;
/** Vertical apron hung off the outer verge edge so no gap can ever show. */
const APRON_DROP = 2.4;
const APRON_W = 1.1;
/**
 * Crown (crossfall) as a fraction of half-width. Kept deliberately shallow —
 * 1 %, where a public road would use 2.5 %.
 *
 * DO NOT change this without coordinating: `ROAD_CROWN` in VehiclePhysics.ts
 * mirrors it exactly so the tyres ride the same surface the mesh draws, and a
 * silent divergence here shows up as wheels floating a few centimetres at the
 * road edge. 1 % of 9 m is still 9 cm, which reads in raking light and is
 * enough for the wet shader to pool water at the edges.
 */
const CROWN = 0.010;
/**
 * Asphalt edge lip where the tarmac meets the shoulder, metres.
 *
 * 3.5 cm, not the 1.2 cm it used to be. A real carriageway stands proud of its
 * shoulder by 25–40 mm and that step is the single feature that makes the road
 * edge read as a built object in raking light — at 1.2 cm it was below the
 * noise floor of the frame and the tarmac appeared to be painted onto the
 * ground.
 */
const EDGE_LIP = 0.035;
/**
 * Width the edge lip is spread over, metres. The whole EDGE_LIP drop happens
 * inside this, which is what makes it a step rather than a slightly steeper
 * shoulder ramp.
 */
const LIP_W = 0.06;
/** Shoulder crossfall, 2 %. */
const SHOULDER_FALL = 0.02;
/**
 * How far the verge falls from the shoulder edge to the graded ground, metres.
 *
 * This is the headroom the corridor grading reserves *below* the lowest point
 * of the built roadway (see `gradeTerrain`). Without it the terrain corridor
 * was targeted at the centreline height while the shoulder edge sits ~12 cm
 * lower, so the graded ground stood proud of the shoulder along the entire lap
 * and showed as a bright sliver of terrain between tarmac and verge.
 */
const VERGE_FALL = 0.45;
/**
 * …and on a permanent circuit, where it must be ~nothing.
 *
 * The player: "there should not be any height difference between the road
 * pavement and the sides of the road (sometimes here I see that the road is
 * slightly higher than its surroundings, that would break F1 cars)".
 *
 * He has identified the constant above. A public road stands proud of its
 * verge — that step is drainage, and `VERGE_FALL` is the headroom the corridor
 * grading reserves below the roadway so the ditch has somewhere to go. A
 * circuit has no ditch: the run-off is a continuation of the racing surface and
 * a car leaves the track across it at 250 km/h. 45 cm of step would tear the
 * floor off.
 *
 * 2 cm, plus Terrain's own 6 cm `CORRIDOR_DROP`, leaves ~8 cm — enough that the
 * verge ribbon still sits above the heightfield everywhere (the rule that
 * cannot bend, see the floor clamp in the verge pass) and far below anything
 * the eye reads as a step.
 */
const VERGE_FALL_CIRCUIT = 0.02;

/** Frame table resolution, metres. */
const FRAME_DS = 2;
/** projectPoint hash cell size, metres. Points within this are always found. */
const CELL = 48;
const CHECKPOINT_COUNT = 14;
/** Target chunk length; drives frustum-culling granularity. */
const CHUNK_LEN = 380;
/**
 * Period of the tarmac texture coordinate, metres.
 *
 * `uv.y` is absolute arc length, which is the right thing for placing painted
 * features but the wrong thing to hand a sampler: 9.6 km divided by a 1.17 m
 * tile is 8 200 texture repeats, and one fp32 ulp at 8 200 is exactly one texel
 * of a 1024² map — the aggregate would quantise to blocks on the far half of
 * the lap. `aTexS` therefore carries arc length reduced modulo this supertile,
 * per chunk, so the sampler never sees a coordinate above ~420.
 *
 * Every tiling rate in roadMaterial.ts must divide 42 exactly — 47 repeats of
 * the 0.894 m albedo layer, 61 of the 0.689 m ORM layer, 52 of the 0.808 m
 * normal layer, 42 of the 1 m line texture — or the reduction would show as a
 * seam at the chunk boundary. The rates are all FINE, and deliberately all
 * different from each other; the tile block in roadMaterial.ts explains why
 * both halves of that matter.
 */
export const UV_SUPERTILE = 42;

// ───────────────────────────────────────────────── periodic cubic spline

/**
 * Closed natural cubic spline, one per axis, sharing chord-length knots.
 * Interpolating and C2: the second derivative is continuous at every knot and
 * across the wrap, so curvature (and therefore banking) never steps.
 *
 * The cyclic tridiagonal system is solved by symmetric Gauss–Seidel rather than
 * Sherman–Morrison: the matrix has a diagonal dominance of 2, so each sweep
 * halves the error and 64 sweeps reach double precision — with none of the
 * index gymnastics that make the closed-form solver easy to get subtly wrong.
 */
class PeriodicSpline {
  readonly n: number;
  readonly t: Float64Array;
  readonly h: Float64Array;
  readonly period: number;
  private readonly v: Float64Array[] = [];
  private readonly m: Float64Array[] = [];
  private readonly avgH: number;

  constructor(axes: Float64Array[], n: number) {
    this.n = n;
    this.t = new Float64Array(n + 1);
    this.h = new Float64Array(n);
    // chord-length parameterisation over the 3-D polyline
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      let d2 = 0;
      for (const a of axes) d2 += (a[j] - a[i]) ** 2;
      this.h[i] = Math.max(1e-4, Math.sqrt(d2));
      this.t[i + 1] = this.t[i] + this.h[i];
    }
    this.period = this.t[n];
    this.avgH = this.period / n;
    for (const a of axes) {
      const w = new Float64Array(n + 1);
      w.set(a.subarray(0, n));
      w[n] = a[0];
      this.v.push(w);
      this.m.push(this.solve(w));
    }
  }

  /** Second derivatives at the knots. */
  private solve(y: Float64Array): Float64Array {
    const n = this.n, h = this.h;
    const d = new Float64Array(n);
    const M = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const p = (i - 1 + n) % n;
      // y is stored wrapped (y[n] === y[0]), so the predecessor of 0 is y[n-1]
      const prev = i === 0 ? y[n - 1] : y[i - 1];
      d[i] = 6 * ((y[i + 1] - y[i]) / h[i] - (y[i] - prev) / h[p]);
    }
    for (let pass = 0; pass < 64; pass++) {
      const fwd = (pass & 1) === 0;
      for (let k = 0; k < n; k++) {
        const i = fwd ? k : n - 1 - k;
        const p = (i - 1 + n) % n, q = (i + 1) % n;
        const b = 2 * (h[p] + h[i]);
        M[i] = (d[i] - h[p] * M[p] - h[i] * M[q]) / b;
      }
    }
    M[n] = M[0];
    return M;
  }

  /** Knot segment containing parameter `tt` (already wrapped into [0, period)). */
  seg(tt: number): number {
    // knots are near-uniform, so a direct guess plus a short walk beats bisection
    let i = clamp(Math.floor(tt / this.avgH), 0, this.n - 1);
    while (i > 0 && this.t[i] > tt) i--;
    while (i < this.n - 1 && this.t[i + 1] <= tt) i++;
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

// ───────────────────────────────────────────────── layout integration

interface Design {
  n: number;
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
  hw: Float64Array;
  /**
   * RAW, UNGRADED ground height under each design point.
   *
   * Kept because `designCircuit` runs BEFORE `gradeTerrain()`, so this is the
   * only moment the true earthworks depth can be measured. Ten kilobytes, and
   * it saves `layoutStats()` from having to re-run the whole elevation solver
   * against terrain that has since been flattened under the road — which is
   * exactly the measurement error that makes a second layout look cheaper to
   * build than it is.
   */
  raw: Float64Array;
  /** Which layout this was built from. */
  circuitId: string;
  /** Diagnostics only. */
  closure: number;
  freeAdjust: [number, number];
  /** Conditioning of the 2×2 closure solve; see circuits.ts limit 3. */
  det: number;
  /** Solved lengths of the two `free` straights, metres. */
  freeLens: number[];
  /**
   * DESIGN-POINT index spans of every COVERED element — the element(s) NAMED
   * exactly `'Tunnel'` on a street venue (contract seam 1). `[i0, i1]` are
   * spline knot indices: the element's first collected point and the first
   * point of the next element, so the span covers the whole element including
   * both clothoids. EMPTY on every non-street venue and on every layout with
   * no `'Tunnel'` element — which is all four shipped circuits — so everything
   * downstream that checks `covered.length` is provably inert there.
   *
   * Knot indices rather than metres, deliberately: the built arc length of a
   * station is only known once `RoadPath` has integrated the spline (the 3-D
   * path is longer than the plan polyline wherever the road climbs), and
   * RoadPath owns the t→s table that does that conversion exactly.
   */
  covered: Array<{ i0: number; i1: number }>;
}

/**
 * Build the design polyline: fetch the SELECTED circuit's element list,
 * integrate the schema, close it, then shape the elevation profile against the
 * terrain.
 *
 * `getCircuitElements()` is the one and only read of the circuit selection in
 * this file. Everything downstream — the spline, the frame table, the
 * checkpoints, the corridor grading, the ribbons — is derived from the design
 * it returns and is entirely layout-agnostic.
 */
export function designCircuit(sampleHeight: (x: number, z: number) => number): Design {
  const circuitId = getCircuitId();
  const circuit = getCircuitElements(circuitId);
  const cl = layoutClosure(circuit);
  const path = integrateLayout(circuit, cl.lens, true);
  const n = path.x.length;

  // ── which design points are inside a COVERED element (the tunnel).
  //
  // Street venues only, and only the element NAMED exactly 'Tunnel' — the name
  // is load-bearing (see the Monte Carlo layout header in circuits.ts). The
  // walk below replays `integrateLayout`'s own step arithmetic — same SCALE,
  // same DESIGN_DS, same Math.round, same solved free lengths — so the index
  // spans land on precisely the points the integrator collected. The four
  // shipped circuits take the `street !== true` branch and get an empty array,
  // which is the presence gate everything downstream keys on.
  const covered: Array<{ i0: number; i1: number }> = [];
  if (getCircuitVenue().street === true) {
    let base = 0, freeIdx = 0;
    for (const e of circuit) {
      const isTurn = e.angle !== undefined;
      let len: number;
      if (isTurn) {
        len = (e.radius ?? 0) * SCALE * Math.abs((e.angle ?? 0) * DEG)
            + (e.spiral ?? 0) * SCALE;
      } else {
        len = e.free ? cl.lens[freeIdx++] : (e.straight ?? 0) * SCALE;
      }
      const steps = Math.max(1, Math.round(len / DESIGN_DS));
      if (e.name === 'Tunnel') covered.push({ i0: base, i1: base + steps });
      base += steps;
    }
  }

  const x = new Float64Array(n), z = new Float64Array(n), hw = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = path.x[i]; z[i] = path.z[i]; hw[i] = path.hw[i]; }

  // Centre the circuit on the origin so it sits in the middle of the playfield.
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    if (x[i] < minX) minX = x[i]; if (x[i] > maxX) maxX = x[i];
    if (z[i] < minZ) minZ = z[i]; if (z[i] > maxZ) maxZ = z[i];
  }
  const cx = (minX + maxX) * 0.5, cz = (minZ + maxZ) * 0.5;
  for (let i = 0; i < n; i++) { x[i] -= cx; z[i] -= cz; }

  // Segment lengths (for grade maths) — near-uniform by construction.
  const seglen = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    seglen[i] = Math.max(0.5, Math.hypot(x[j] - x[i], z[j] - z[i]));
  }
  const dsAvg = seglen.reduce((a, b) => a + b, 0) / n;

  // 1. raw ground, 2. low-pass it into a road profile.
  const raw = new Float64Array(n);
  for (let i = 0; i < n; i++) raw[i] = sampleHeight(x[i], z[i]);
  const y = gaussianPeriodic(raw, PROFILE_SIGMA / dsAvg);

  // 3. add the authored profile (mean-removed so it closes on itself).
  const authored = new Float64Array(n);
  let acc = 0, mean = 0;
  for (let i = 0; i < n; i++) { authored[i] = acc; acc += path.dy[i]; }
  for (let i = 0; i < n; i++) mean += authored[i];
  mean /= n;
  // Any residual drift is spread linearly so the profile stays periodic.
  for (let i = 0; i < n; i++) y[i] += authored[i] - mean - (acc * i) / n;

  // 4. project onto {grade, vertical curvature} — HARD — with a soft pull
  //    toward the terrain band each round.
  //
  //    Order matters and so do the pass counts. The old loop (24 rounds of a
  //    hard cut/fill clamp followed by SIX grade sweeps) never converged:
  //    pairwise relaxation is a diffusion, it moves height error about one
  //    sample per sweep, and redistributing a 100 m infeasibility over a
  //    600 m climb needs thousands of sweeps. The result shipped 54.7 % grades
  //    while claiming 8.5. Grade and curvature now get the last word, run to
  //    convergence (the sweeps early-exit once feasible, so the worst case is
  //    ~200 ms at boot and the typical case far less).
  for (let pass = 0; pass < 40; pass++) {
    for (let i = 0; i < n; i++) {
      const t = clamp(y[i], raw[i] - SOFT_CUT_FILL, raw[i] + SOFT_CUT_FILL);
      y[i] += (t - y[i]) * CUT_FILL_PULL;
    }
    limitGrade(y, seglen, MAX_GRADE, 400);
    limitVerticalCurvature(y, dsAvg, MAX_VCURV, 200);
  }
  // A final gentle smooth removes the corners the projections leave behind,
  // then the hard constraints are re-established to convergence.
  const ys = gaussianPeriodic(y, 12 / dsAvg);
  for (let r = 0; r < 4; r++) {
    limitGrade(ys, seglen, MAX_GRADE, 3000);
    limitVerticalCurvature(ys, dsAvg, MAX_VCURV, 1200);
  }
  limitGrade(ys, seglen, MAX_GRADE, 4000);

  return {
    n, x, y: ys, z, hw, raw, circuitId,
    closure: cl.residual,
    freeAdjust: [cl.adjust[0] ?? 0, cl.adjust[1] ?? 0],
    det: cl.det,
    freeLens: cl.lens,
    covered,
  };
}

/** Periodic Gaussian blur by repeated box passes (fast and smooth enough). */
function gaussianPeriodic(src: Float64Array, sigma: number): Float64Array {
  const n = src.length;
  let a = Float64Array.from(src);
  let b = new Float64Array(n);
  if (sigma < 0.4) return a;
  // three box passes approximate a Gaussian to within ~3 %
  const r = Math.max(1, Math.round(sigma * 1.5 / Math.sqrt(3)));
  for (let pass = 0; pass < 3; pass++) {
    let sum = 0;
    for (let k = -r; k <= r; k++) sum += a[((k % n) + n) % n];
    const inv = 1 / (2 * r + 1);
    for (let i = 0; i < n; i++) {
      b[i] = sum * inv;
      sum += a[(i + r + 1) % n] - a[((i - r) % n + n) % n];
    }
    const t = a; a = b; b = t;
  }
  return a;
}

/** Iteratively pull neighbouring heights together until no grade exceeds `g`. */
function limitGrade(y: Float64Array, seglen: Float64Array, g: number, passes: number): void {
  const n = y.length;
  for (let p = 0; p < passes; p++) {
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const d = y[j] - y[i], L = seglen[i];
      const excess = Math.abs(d) - g * L;
      if (excess > 0) {
        const fix = Math.sign(d) * excess * 0.5;
        y[j] -= fix; y[i] += fix;
        if (excess > worst) worst = excess;
      }
    }
    if (worst < 1e-4) break;
  }
}

/** Same idea for the second derivative: caps how fast the grade may change. */
function limitVerticalCurvature(y: Float64Array, ds: number, kMax: number, passes: number): void {
  const n = y.length;
  const lim = kMax * ds * ds;
  for (let p = 0; p < passes; p++) {
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const a = y[(i - 1 + n) % n], c = y[(i + 1) % n];
      const d2 = a - 2 * y[i] + c;
      const excess = Math.abs(d2) - lim;
      if (excess > 0) {
        y[i] += Math.sign(d2) * excess * 0.5;
        if (excess > worst) worst = excess;
      }
    }
    if (worst < 1e-5) break;
  }
}

// ───────────────────────────────────────────────── frame table

/** Extra per-sample data that `RoadSample` has no room for. */
export interface FrameExtras {
  normal: THREE.Vector3;
  rubber: number;
  kerbL: number;
  kerbR: number;
  markType: number;
  markS: number;
}

export function createFrameExtras(): FrameExtras {
  return { normal: new THREE.Vector3(0, 1, 0), rubber: 0, kerbL: 0, kerbR: 0, markType: 0, markS: 0 };
}

/**
 * The baked centreline. Owns the arc-length parameterisation, the frame table
 * and the spatial hash. Pure maths — no Three.js scene objects — so it can be
 * unit-tested and reused by the geometry builder.
 */
export class RoadPath {
  readonly length: number;
  readonly count: number;
  /**
   * COVERED spans in BUILT arc-length metres — the tunnel bore(s), converted
   * from `Design.covered`'s knot indices through the same t→s table the frame
   * bake uses, so `s0`/`s1` agree with `sample()`/`project()` to the metre.
   * Empty on every circuit without a covered element, i.e. all four shipped
   * ones. Order follows the element list; spans do not wrap the s = 0 seam
   * (an element list starts at the start/finish straight, never mid-tunnel).
   */
  readonly coveredS: Array<{ s0: number; s1: number }> = [];
  readonly pos: Float32Array;
  readonly tan: Float32Array;
  readonly rgt: Float32Array;
  readonly nrm: Float32Array;
  readonly cur: Float32Array;
  readonly bnk: Float32Array;
  readonly wid: Float32Array;
  readonly rub: Float32Array;
  readonly kbL: Float32Array;
  readonly kbR: Float32Array;
  readonly mkT: Float32Array;
  readonly mkS: Float32Array;

  // spatial hash (CSR)
  private readonly gx0: number;
  private readonly gz0: number;
  private readonly gw: number;
  private readonly gh: number;
  private readonly cellStart: Int32Array;
  private readonly cellItems: Int32Array;

  constructor(design: Design) {
    const spline = new PeriodicSpline([design.x, design.y, design.z], design.n);

    // ── arc-length table: t → s at 4 sub-steps per knot span
    const SUB = 4;
    const m = design.n * SUB;
    const tArr = new Float64Array(m + 1);
    const sArr = new Float64Array(m + 1);
    const e = new Float64Array(9);
    let px = 0, py = 0, pz = 0, s = 0;
    for (let k = 0; k <= m; k++) {
      const tt = Math.min(spline.period * (1 - 1e-12), (k / m) * spline.period);
      const i = spline.seg(tt);
      spline.eval(0, i, tt, e, 0); spline.eval(1, i, tt, e, 3); spline.eval(2, i, tt, e, 6);
      if (k > 0) s += Math.hypot(e[0] - px, e[3] - py, e[6] - pz);
      px = e[0]; py = e[3]; pz = e[6];
      tArr[k] = tt; sArr[k] = s;
    }
    this.length = s;

    // ── covered spans: knot index → built arc length.
    //
    // `tArr` is uniform in the spline parameter (tArr[k] = (k/m)·period), so a
    // knot's parameter — the chord-length cumsum `spline.t[i]` — maps linearly
    // to a fractional row of the table, and one lerp of `sArr` reads off the
    // built arc length there. Runs only when `Design.covered` is non-empty,
    // which is only the street venue; on the four shipped circuits this loop
    // body never executes and the array published as `coveredRanges()` stays
    // empty.
    for (const r of design.covered) {
      const knotS = (i: number): number => {
        const tt = spline.t[Math.max(0, Math.min(design.n, i))];
        const kf = (tt / spline.period) * m;
        const k0 = Math.max(0, Math.min(m - 1, Math.floor(kf)));
        return sArr[k0] + (sArr[k0 + 1] - sArr[k0]) * (kf - k0);
      };
      this.coveredS.push({ s0: knotS(r.i0), s1: knotS(r.i1) });
    }

    const n = Math.max(16, Math.round(s / FRAME_DS));
    const ds = s / n;
    this.count = n;

    this.pos = new Float32Array(n * 3);
    this.tan = new Float32Array(n * 3);
    this.rgt = new Float32Array(n * 3);
    this.nrm = new Float32Array(n * 3);
    this.cur = new Float32Array(n);
    this.bnk = new Float32Array(n);
    this.wid = new Float32Array(n);
    this.rub = new Float32Array(n);
    this.kbL = new Float32Array(n);
    this.kbR = new Float32Array(n);
    this.mkT = new Float32Array(n);
    this.mkS = new Float32Array(n);

    // ── sample the spline at uniform arc length
    const rawCur = new Float64Array(n);
    const rawWid = new Float64Array(n);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const target = i * ds;
      while (cursor < m && sArr[cursor + 1] < target) cursor++;
      const s0 = sArr[cursor], s1 = sArr[Math.min(m, cursor + 1)];
      const f = s1 > s0 ? (target - s0) / (s1 - s0) : 0;
      const tt = Math.min(spline.period * (1 - 1e-12), lerp(tArr[cursor], tArr[Math.min(m, cursor + 1)], f));
      const si = spline.seg(tt);
      spline.eval(0, si, tt, e, 0); spline.eval(1, si, tt, e, 3); spline.eval(2, si, tt, e, 6);
      const dx = e[1], dy = e[4], dz = e[7];
      const ddx = e[2], ddz = e[8];
      const l3 = Math.hypot(dx, dy, dz) || 1;
      this.pos[i * 3] = e[0]; this.pos[i * 3 + 1] = e[3]; this.pos[i * 3 + 2] = e[6];
      this.tan[i * 3] = dx / l3; this.tan[i * 3 + 1] = dy / l3; this.tan[i * 3 + 2] = dz / l3;
      // ── planar signed curvature, defined by  dT/ds = curvature · right.
      //
      // That definition is the whole contract: POSITIVE CURVATURE TURNS TOWARD
      // `right`, i.e. positive = turning right, which is what RoadSample
      // documents. With right = tangent × up it works out to −dθ/ds for the
      // heading θ = atan2(x', z'), because heading INCREASES toward +X and +X is
      // the driver's left. This used to be +dθ/ds (paired with the old, negated
      // `right`), so both signs flip together and the geometry is unchanged.
      const p2 = dx * dx + dz * dz;
      const pl = Math.sqrt(p2) || 1;
      rawCur[i] = (dx * ddz - ddx * dz) / (p2 * pl);
      // half-width comes from the design polyline (nearest control point)
      rawWid[i] = design.hw[Math.min(design.n - 1, Math.round((tt / spline.period) * design.n)) % design.n];
    }

    // Smooth the numeric curvature a touch, then derive banking from it and
    // smooth that much harder — camber has to ramp in over tens of metres or
    // the car gets kicked at the transition.
    const cur = boxBlur(rawCur, Math.max(1, Math.round(6 / ds)));
    const bnkRaw = new Float64Array(n);
    for (let i = 0; i < n; i++) bnkRaw[i] = clamp(cur[i] * BANK_GAIN, -MAX_BANK, MAX_BANK);
    const bnk = boxBlur(boxBlur(bnkRaw, Math.max(1, Math.round(14 / ds))), Math.max(1, Math.round(14 / ds)));
    const wid = boxBlur(boxBlur(rawWid, Math.max(1, Math.round(26 / ds))), Math.max(1, Math.round(26 / ds)));

    // Rubber build-up follows corner severity; kerbs get a dilate + taper.
    const rubRaw = new Float64Array(n);
    const kLRaw = new Float64Array(n);
    const kRRaw = new Float64Array(n);
    // ── Kerb placement.
    //
    //  Racing kerbs exist at APEXES. The gate used to open at R < 300 m, which
    //  on this layout is five of the twelve corners including two 260–270 m
    //  sweepers, and a 4 m dilate plus an 18 m run-out blur then pushed the run
    //  another 22 m either side — far enough onto the preceding straight that
    //  the review found "a long run of red/white racing kerb along the left
    //  verge of a dead-straight downhill section, on the outside of nothing".
    //
    //  R < 165 m keeps T7 (65 m), T8 (82 m) and T9 (135 m) — the whole
    //  south-east technical section, which is exactly where a circuit puts
    //  kerbing — and drops T1 (263 m), T12 (270 m) and T4 (341 m), which are
    //  fast sweepers that a real track edges with a flat run-off, not a
    //  sawtooth. R < 95 m keeps both sides on the two genuine hairpins.
    //
    //  The run-out blur is also shortened to 13 m: it IS the taper length, so it
    //  is also how far the run bleeds past the corner it belongs to.
    //  ── AND ON A PERMANENT CIRCUIT, ALL OF THAT IS WRONG.
    //
    //  Everything above is a public road's reasoning, and it is right for one:
    //  a closed road is kerbed only where a village or a hairpin demands it.
    //  A circuit kerbs EVERY corner. The player: "I am missing also many more
    //  'kerb' in all the turns". Barcelona, Suzuka and Silverstone put a
    //  red/white apex kerb on every turn they have, fast sweepers included,
    //  and exit kerbing on both sides of anything slow enough to be attacked.
    //
    //  So a circuit takes its threshold from its own venue profile — the same
    //  `cornerR` that decides what gets run-off — and everything the driver
    //  would call a corner is kerbed.
    //
    //  BOTH SIDES, and on the same threshold. The first version of this kerbed
    //  the apex at 500 m but only kerbed the exit under 240 m, which left the
    //  three fast corners on Marchbank (263, 270 and 341 m) with an inside kerb
    //  and a bare outside — and the player spotted it immediately. A corner has
    //  two edges and a circuit paints both: the entry and exit kerbs are as
    //  characteristic as the apex, and drivers use them just as hard. Copse and
    //  Blanchimont are 400 m-class and kerbed on both sides.
    //  ── AND ON A STREET CIRCUIT, THE PERMANENT-CIRCUIT RULE IS WRONG AGAIN.
    //
    //  Monaco's language is a painted white edge line with the armco tight
    //  behind it, and kerbs ONLY where a car actually attacks an apex or
    //  rides an exit. The round-2 critique: "continuous red-white on both
    //  sides of everything reads circuit-kit, not Monaco". With the circuit
    //  rule (`cornerR` = 500 m, both sides at the same threshold) the whole
    //  lap qualified — including the 200 m tunnel sweep — and the kerb ran
    //  unbroken down both sides of the entire circuit.
    //
    //  The thresholds are BUILT radii (authored × SCALE 1.42). 110 m keeps
    //  every attacked corner of the Monte Carlo plan — built radii run 60 m
    //  (chicane) to 99 m (Tabac/Piscine) — and drops the Tunnel sweep (284),
    //  Massenet (135), Antony Noghes (142) and every straight's residual
    //  curvature; 66 m puts both-sides kerbing only on the hairpin (64) and
    //  the chicane pair (60), which is where a street circuit doubles up.
    //  Presence-gated on the optional `street` flag, so the two permanent
    //  circuits and the road courses take exactly the branches they took.
    const kerbVenue = getCircuitVenue();
    const kerbStreet = kerbVenue.street === true;
    const kerbCircuit = kerbVenue.style === 'circuit' && !kerbStreet;
    const kerbR = kerbCircuit ? Math.max(120, kerbVenue.cornerR) : kerbStreet ? 110 : 165;
    const kerbBothR = kerbCircuit ? kerbR : kerbStreet ? 66 : 95;
    for (let i = 0; i < n; i++) {
      const k = Math.abs(cur[i]);
      rubRaw[i] = clamp(k * 250, 0, 1);
      if (k > 1 / kerbR) {
        // Inside of the corner: positive curvature turns RIGHT, so the inside is
        // the +right side, which is the side-1 kerb ribbon (`kbR`).
        if (cur[i] > 0) kRRaw[i] = 1; else kLRaw[i] = 1;
        if (k > 1 / kerbBothR) { kRRaw[i] = 1; kLRaw[i] = 1; }   // both sides
      }
    }
    if (kerbStreet) {
      // ── STREET: no kerb may reach the tunnel. The bore's own 200 m radius
      //    is already below the kerb threshold, but the corner immediately
      //    before the portal (Portier) ends close enough that its dilate
      //    (3 m) + run-out blur (13 m) could carry a tapering kerb through
      //    the portal face. Zeroing the RAW mask over the covered span plus
      //    an 18 m pad (> dilate + blur) guarantees the bore stays bare and
      //    the last kerb run tapers out before the portal. `coveredS` is
      //    empty on every other circuit, so this loop body never runs there.
      if (this.coveredS.length > 0) {
        for (let i = 0; i < n; i++) {
          const sv = i * ds;
          for (const r of this.coveredS) {
            if (sv > r.s0 - 18 && sv < r.s1 + 18) { kLRaw[i] = 0; kRRaw[i] = 0; break; }
          }
        }
      }
      // ── STREET: rubber is laid where it is SHED, and half of that is under
      //    braking. `rubRaw` follows corner severity, which paints the apex
      //    and nothing before it; the round-2 critique wanted the baked wheel
      //    bands "concentrated in braking zones/apexes". Smear each corner's
      //    rubber ~40 m upstream with a linear decay — the approach carries
      //    fading rubber into the apex, the exit does not — so braking zones
      //    read as used tarmac. Street-only: `ext.rubber` bakes into the road
      //    ribbon's aRoad.w attribute, which probe97 hashes on the Ashcombe
      //    pair, so the incumbents must (and do) skip this block entirely.
      const back = Math.max(1, Math.round(40 / ds));
      const src = Float64Array.from(rubRaw);
      for (let i = 0; i < n; i++) {
        if (src[i] < 0.02) continue;
        for (let k = 1; k <= back; k++) {
          const j = (i - k + n) % n;
          const w = src[i] * (1 - k / back) * 0.85;
          if (w > rubRaw[j]) rubRaw[j] = w;
        }
      }
    }
    const rub = boxBlur(rubRaw, Math.max(1, Math.round(20 / ds)));
    // The blur radius IS the run-out length: 13 m of ramp at each end of a kerb
    // run, so the section necks down in plan and in height instead of stopping
    // dead in mid-air with a full-height red/white face showing.
    const kbL = boxBlur(dilate(kLRaw, Math.max(1, Math.round(3 / ds))), Math.max(1, Math.round(13 / ds)));
    const kbR = boxBlur(dilate(kRRaw, Math.max(1, Math.round(3 / ds))), Math.max(1, Math.round(13 / ds)));

    // ── bake the frames
    const up = _v0, t = _v1, r = _v2, nn = _v3;
    for (let i = 0; i < n; i++) {
      this.cur[i] = cur[i];
      this.bnk[i] = bnk[i];
      this.wid[i] = clamp(wid[i], MIN_HALF_WIDTH, MAX_HALF_WIDTH);
      this.rub[i] = rub[i];
      this.kbL[i] = kbL[i] < 0.01 ? 0 : Math.min(1, kbL[i] * 1.15);
      this.kbR[i] = kbR[i] < 0.01 ? 0 : Math.min(1, kbR[i] * 1.15);
      t.set(this.tan[i * 3], this.tan[i * 3 + 1], this.tan[i * 3 + 2]);
      up.set(0, 1, 0);
      // right = tangent × up. THE TRUE VISUAL RIGHT — see the HANDEDNESS block
      // at the top of this file and of core/types.ts. This used to be up ×
      // tangent, i.e. exactly the negation of this, which is the visual LEFT
      // (it is +X at heading 0, and +X is the driver's left in a right-handed
      // Y-up engine). Everything derived from it flipped with it: the signed
      // curvature, the banking sign, the signed `lateral` out of `project`, and
      // the winding of all three ribbons.
      r.copy(t).cross(up).normalize();          // right  = tangent × up  (−X at heading 0)
      nn.copy(r).cross(t).normalize();          // normal = right × tangent (+Y when flat)
      // roll the frame about the tangent by the banking angle: positive banking
      // drops the right-hand edge, which is correct camber for a right-hander
      // (and `curvature` is positive on a right-hander, so `banking` and
      // `curvature` carry the same sign).
      const b = bnk[i];
      if (b !== 0) {
        const c = Math.cos(b), sn = Math.sin(b);
        const rx = r.x * c - nn.x * sn, ry = r.y * c - nn.y * sn, rz = r.z * c - nn.z * sn;
        const nx = r.x * sn + nn.x * c, ny = r.y * sn + nn.y * c, nz = r.z * sn + nn.z * c;
        r.set(rx, ry, rz).normalize();
        nn.set(nx, ny, nz).normalize();
      }
      this.rgt[i * 3] = r.x; this.rgt[i * 3 + 1] = r.y; this.rgt[i * 3 + 2] = r.z;
      this.nrm[i * 3] = nn.x; this.nrm[i * 3 + 1] = nn.y; this.nrm[i * 3 + 2] = nn.z;
    }

    // ── painted corner arrows: one per significant corner, on the approach
    const ARROW_LEN = 16;
    let i = 0;
    while (i < n) {
      if (Math.abs(cur[i]) > 1 / 500 && (i === 0 || Math.abs(cur[i - 1]) <= 1 / 500)) {
        // walk the run to find the peak curvature, then mark the entry
        let j = i, peak = 0;
        while (j < n && Math.abs(cur[j]) > 1 / 500) { peak = Math.max(peak, Math.abs(cur[j])); j++; }
        if (peak > 1 / 400 && (j - i) * ds > 40) {
          const dir = Math.sign(cur[i + Math.min(4, j - i - 1)]) || 1;
          const start = i * ds - 34 - ARROW_LEN;
          for (let k = 0; k < Math.ceil(ARROW_LEN / ds); k++) {
            const idx = (((Math.round(start / ds) + k) % n) + n) % n;
            const sLocal = k * ds;
            // never paint an arrow over the start/finish grid
            if (idx * ds < 70 || idx * ds > this.length - 90) continue;
            this.mkT[idx] = dir;
            this.mkS[idx] = sLocal;
          }
        }
        i = j;
      } else i++;
    }

    // ── spatial hash over the frame positions
    let bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
    for (let k = 0; k < n; k++) {
      const px2 = this.pos[k * 3], pz2 = this.pos[k * 3 + 2];
      if (px2 < bx0) bx0 = px2; if (px2 > bx1) bx1 = px2;
      if (pz2 < bz0) bz0 = pz2; if (pz2 > bz1) bz1 = pz2;
    }
    this.gx0 = bx0 - CELL; this.gz0 = bz0 - CELL;
    this.gw = Math.max(1, Math.ceil((bx1 - bx0) / CELL) + 2);
    this.gh = Math.max(1, Math.ceil((bz1 - bz0) / CELL) + 2);
    const cells = this.gw * this.gh;
    const counts = new Int32Array(cells + 1);
    const cellOf = new Int32Array(n);
    for (let k = 0; k < n; k++) {
      const cxi = clamp(Math.floor((this.pos[k * 3] - this.gx0) / CELL), 0, this.gw - 1);
      const czi = clamp(Math.floor((this.pos[k * 3 + 2] - this.gz0) / CELL), 0, this.gh - 1);
      const c = czi * this.gw + cxi;
      cellOf[k] = c;
      counts[c + 1]++;
    }
    for (let c = 0; c < cells; c++) counts[c + 1] += counts[c];
    this.cellStart = counts;
    this.cellItems = new Int32Array(n);
    const fill = Int32Array.from(counts.subarray(0, cells));
    for (let k = 0; k < n; k++) this.cellItems[fill[cellOf[k]]++] = k;
  }

  get ds(): number { return this.length / this.count; }

  wrap(s: number): number {
    const L = this.length;
    return ((s % L) + L) % L;
  }

  /** Allocation-free interpolated frame. `ext` may be null. */
  sample(s: number, out: RoadSample, ext: FrameExtras | null): RoadSample {
    const L = this.length, n = this.count;
    const sw = ((s % L) + L) % L;
    const f = sw / this.ds;
    const i = Math.min(n - 1, Math.floor(f));
    const j = (i + 1) % n;
    const a = f - i;
    const i3 = i * 3, j3 = j * 3;
    out.position.set(
      lerp(this.pos[i3], this.pos[j3], a),
      lerp(this.pos[i3 + 1], this.pos[j3 + 1], a),
      lerp(this.pos[i3 + 2], this.pos[j3 + 2], a),
    );
    out.tangent.set(
      lerp(this.tan[i3], this.tan[j3], a),
      lerp(this.tan[i3 + 1], this.tan[j3 + 1], a),
      lerp(this.tan[i3 + 2], this.tan[j3 + 2], a),
    ).normalize();
    out.right.set(
      lerp(this.rgt[i3], this.rgt[j3], a),
      lerp(this.rgt[i3 + 1], this.rgt[j3 + 1], a),
      lerp(this.rgt[i3 + 2], this.rgt[j3 + 2], a),
    ).normalize();
    out.curvature = lerp(this.cur[i], this.cur[j], a);
    out.banking = lerp(this.bnk[i], this.bnk[j], a);
    out.halfWidth = lerp(this.wid[i], this.wid[j], a);
    out.distance = sw;
    if (ext) {
      ext.normal.set(
        lerp(this.nrm[i3], this.nrm[j3], a),
        lerp(this.nrm[i3 + 1], this.nrm[j3 + 1], a),
        lerp(this.nrm[i3 + 2], this.nrm[j3 + 2], a),
      ).normalize();
      ext.rubber = lerp(this.rub[i], this.rub[j], a);
      ext.kerbL = lerp(this.kbL[i], this.kbL[j], a);
      ext.kerbR = lerp(this.kbR[i], this.kbR[j], a);
      // marks must not be blended across their boundary — nearest sample wins
      const near = a < 0.5 ? i : j;
      ext.markType = this.mkT[near];
      ext.markS = this.mkS[near] + (a < 0.5 ? a : a - 1) * this.ds;
    }
    return out;
  }

  /**
   * Nearest point on the centreline. Uniform-grid hash → local segment
   * projection. Anything within CELL metres of the road is found by the hash;
   * far-away queries fall back to a strided coarse scan plus a local refine, so
   * the cost is bounded and small either way.
   */
  project(x: number, z: number, out: { s: number; lateral: number }): { s: number; lateral: number } {
    const n = this.count, P = this.pos;
    let best = -1, bestD = Infinity;
    const cxi = Math.floor((x - this.gx0) / CELL);
    const czi = Math.floor((z - this.gz0) / CELL);
    for (let dz = -1; dz <= 1; dz++) {
      const cz = czi + dz;
      if (cz < 0 || cz >= this.gh) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const cx = cxi + dx;
        if (cx < 0 || cx >= this.gw) continue;
        const c = cz * this.gw + cx;
        const e = this.cellStart[c + 1];
        for (let k = this.cellStart[c]; k < e; k++) {
          const idx = this.cellItems[k];
          const d = (P[idx * 3] - x) ** 2 + (P[idx * 3 + 2] - z) ** 2;
          if (d < bestD) { bestD = d; best = idx; }
        }
      }
    }
    if (best < 0) {
      // coarse-to-fine fallback for points far off the circuit
      const stride = Math.max(1, Math.round(CELL / this.ds));
      for (let k = 0; k < n; k += stride) {
        const d = (P[k * 3] - x) ** 2 + (P[k * 3 + 2] - z) ** 2;
        if (d < bestD) { bestD = d; best = k; }
      }
      const lo = best - stride, hi = best + stride;
      for (let k = lo; k <= hi; k++) {
        const idx = ((k % n) + n) % n;
        const d = (P[idx * 3] - x) ** 2 + (P[idx * 3 + 2] - z) ** 2;
        if (d < bestD) { bestD = d; best = idx; }
      }
    }
    // project onto the two adjoining segments and keep the closer one
    let bs = best * this.ds, bl = 0, bd = Infinity;
    for (let side = -1; side <= 0; side++) {
      const i = ((best + side) % n + n) % n;
      const j = (i + 1) % n;
      const ax = P[i * 3], az = P[i * 3 + 2];
      const bx = P[j * 3], bz = P[j * 3 + 2];
      const ex = bx - ax, ez = bz - az;
      const el = ex * ex + ez * ez;
      const t = el > 1e-9 ? clamp(((x - ax) * ex + (z - az) * ez) / el, 0, 1) : 0;
      const qx = ax + ex * t, qz = az + ez * t;
      const d = (qx - x) ** 2 + (qz - z) ** 2;
      if (d < bd) {
        bd = d;
        bs = (i + t) * this.ds;
        // sign the offset with the horizontal right vector at that point
        const rx = lerp(this.rgt[i * 3], this.rgt[j * 3], t);
        const rz = lerp(this.rgt[i * 3 + 2], this.rgt[j * 3 + 2], t);
        const rl = Math.hypot(rx, rz) || 1;
        bl = ((x - qx) * rx + (z - qz) * rz) / rl;
      }
    }
    out.s = this.wrap(bs);
    out.lateral = bl;
    return out;
  }
}

/** Periodic box blur of radius r. */
function boxBlur(src: Float64Array | Float32Array, r: number): Float64Array {
  const n = src.length;
  const out = new Float64Array(n);
  if (r < 1) { for (let i = 0; i < n; i++) out[i] = src[i]; return out; }
  let sum = 0;
  for (let k = -r; k <= r; k++) sum += src[((k % n) + n) % n];
  const inv = 1 / (2 * r + 1);
  for (let i = 0; i < n; i++) {
    out[i] = sum * inv;
    sum += src[(i + r + 1) % n] - src[(((i - r) % n) + n) % n];
  }
  return out;
}

/** Deterministic 1-D value noise, used to wander the roadside off a perfect offset. */
function hash1(x: number): number {
  const s = Math.sin(x * 12.9898) * 43758.5453;
  return s - Math.floor(s);
}
function noise1(x: number): number {
  const i = Math.floor(x), f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash1(i) * (1 - u) + hash1(i + 1) * u;
}

/** Periodic max filter of radius r. */
function dilate(src: Float64Array, r: number): Float64Array {
  const n = src.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let k = -r; k <= r; k++) m = Math.max(m, src[(((i + k) % n) + n) % n]);
    out[i] = m;
  }
  return out;
}

/** Tessellation multiplier per quality tier: >1 = coarser. */
export const TESS: Record<'low' | 'medium' | 'high' | 'ultra', number> = {
  low: 1.9, medium: 1.4, high: 1.0, ultra: 0.82,
};

/**
 * Adaptive tessellation step at arc length `s`. Chord sagitta is held under
 * ~3 cm horizontally and ~2 cm vertically (step = sqrt(8·eps/kappa)), which is
 * what keeps crests from showing facets against the sky while straights cost
 * almost nothing. Kerb runs are clamped finer so the taper reads cleanly.
 */
export function stepFor(p: RoadPath, s: number, tess: number): number {
  const i = Math.min(p.count - 1, Math.floor(p.wrap(s) / p.ds));
  const j = (i + 1) % p.count;
  const kh = Math.abs(p.cur[i]);
  // vertical curvature from the change in the tangent's Y component
  const kv = Math.abs(p.tan[j * 3 + 1] - p.tan[i * 3 + 1]) / p.ds;
  let step = 40;
  if (kh > 1e-6) step = Math.min(step, Math.sqrt((8 * 0.03) / kh));
  if (kv > 1e-7) step = Math.min(step, Math.sqrt((8 * 0.02) / kv));
  if (p.kbL[i] > 0.02 || p.kbR[i] > 0.02) step = Math.min(step, 4.5);
  return clamp(step * tess, 2.2 * tess, 16 * tess);
}

// ───────────────────────────────────────────────── module scratch

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _v5 = new THREE.Vector3();
const _proj = { s: 0, lateral: 0 };
/** Verge cross-section scratch: station heights, swale depth and lateral offset. */
const _vy = new Float64Array(12);
const _vt = new Float64Array(12);
const _vm = new Float64Array(12);

/** Reusable buffer set for one ribbon under construction. */
class RibbonBuffer {
  pos: number[] = [];
  nrm: number[] = [];
  uv: number[] = [];
  a4: number[] = [];
  a3: number[] = [];
  a2: number[] = [];
  a1: number[] = [];
  idx: number[] = [];
  vert = 0;

  reset(): void {
    this.pos.length = 0; this.nrm.length = 0; this.uv.length = 0;
    this.a4.length = 0; this.a3.length = 0; this.a2.length = 0; this.a1.length = 0;
    this.idx.length = 0; this.vert = 0;
  }

  /** Two triangles for the quad (i0,i1 = section A, j0,j1 = section B). */
  quad(a0: number, b0: number, a1: number, b1: number): void {
    // a0=v[i][j] b0=v[i+1][j] a1=v[i][j+1] b1=v[i+1][j+1]
    this.idx.push(a0, b0, a1, b0, b1, a1);
  }

  toGeometry(named: { a4?: string; a3?: string; a2?: string; a1?: string }): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (named.a4) g.setAttribute(named.a4, new THREE.Float32BufferAttribute(this.a4, 4));
    if (named.a3) g.setAttribute(named.a3, new THREE.Float32BufferAttribute(this.a3, 3));
    if (named.a2) g.setAttribute(named.a2, new THREE.Float32BufferAttribute(this.a2, 2));
    if (named.a1) g.setAttribute(named.a1, new THREE.Float32BufferAttribute(this.a1, 1));
    g.setIndex(this.vert > 65535 ? this.idx : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ───────────────────────────────────────────────── ribbon construction

export interface ChunkGeometry {
  road: THREE.BufferGeometry;
  verge: THREE.BufferGeometry;
  kerb: THREE.BufferGeometry | null;
  /** Arc-length span of this chunk, for diagnostics. */
  s0: number;
  s1: number;
  sections: number;
}

type Tier = 'low' | 'medium' | 'high' | 'ultra';

/** Across-profile of the tarmac in normalised-u space, by tier. */
function acrossProfile(tier: Tier): number[] {
  if (tier === 'low') return [-1, -0.5, 0, 0.5, 1];
  if (tier === 'medium') return [-1, -0.7, -0.35, 0, 0.35, 0.7, 1];
  return [-1, -0.86, -0.62, -0.34, 0, 0.34, 0.62, 0.86, 1];
}

/**
 * Across-profile of the verge in metres out from the shoulder edge.
 *
 * The stations are placed for the *ditch*: a hardcore strip in the first ~40 cm,
 * the near bank, the invert around 1.6–2.2 m, the far bank, and the bench edge
 * where the terrain's cut/fill batter takes over. A ditch needs a station on
 * each bank and one in the invert or it is just a dent.
 */
function vergeProfile(tier: Tier): number[] {
  if (tier === 'low') return [0, 1.45, VERGE_W];
  if (tier === 'medium') return [0, 0.75, 1.55, 2.20, VERGE_W];
  return [0, 0.38, 0.95, 1.50, 2.05, VERGE_W];
}

/**
 * Emit the chunked ribbons. Pure: takes the baked path plus a ground-height
 * probe and returns geometry, so it can be exercised without a GL context.
 *
 * Chunk boundaries land on shared section positions and every vertex is placed
 * by the same code path for all three ribbons, so adjacent chunks and adjacent
 * ribbons agree to the last bit — there is no seam to leak light through. The
 * verge additionally hangs a steep apron below the sampled ground so that even
 * if the terrain disagrees with us (no corridor grading available, or a coarser
 * LOD tile), the intersection is transverse and cannot show a gap or z-fight.
 */
export function buildRibbons(
  path: RoadPath,
  tier: Tier,
  sampleHeight: (x: number, z: number) => number,
  /**
   * Permanent circuit. Drops the asphalt edge lip and flattens the verge's
   * ditch section, so the track meets its run-off flush. Default false, so
   * every road course builds exactly the ribbon that shipped.
   */
  circuit = false,
): ChunkGeometry[] {
  /** No lip on a circuit: the tarmac may not stand proud of the run-off. */
  const edgeLip = circuit ? 0 : EDGE_LIP;
  const vergeFall = circuit ? VERGE_FALL_CIRCUIT : VERGE_FALL;
  const tess = TESS[tier];
  const nChunks = clamp(Math.round(path.length / CHUNK_LEN), 12, 48);
  const chunkLen = path.length / nChunks;
  const acrossU = acrossProfile(tier);
  const vergeM = vergeProfile(tier);
  const aN = acrossU.length;
  const rowW = aN + 4;                 // + two edge-lip and two shoulder vertices
  const vN = vergeM.length + 1;        // + the apron vertex

  const road = new RibbonBuffer();
  const kerb = new RibbonBuffer();
  const verge = new RibbonBuffer();
  const sample: RoadSample = {
    position: new THREE.Vector3(), tangent: new THREE.Vector3(), right: new THREE.Vector3(),
    halfWidth: 8, banking: 0, curvature: 0, distance: 0,
  };
  const ext = createFrameExtras();
  const out: ChunkGeometry[] = [];

  for (let c = 0; c < nChunks; c++) {
    const s0 = c * chunkLen, s1 = (c + 1) * chunkLen;
    // Texture-space origin for this chunk: arc length reduced by a whole number
    // of supertiles, so the sampler sees a small coordinate and the pattern
    // still runs unbroken across the chunk join.
    const uvOrigin = Math.floor(s0 / UV_SUPERTILE) * UV_SUPERTILE;
    // adaptive section list, snapped to the chunk ends so neighbours share rows
    const sections: number[] = [s0];
    let s = s0;
    while (s < s1 - 1e-6) {
      s = Math.min(s1, s + stepFor(path, s, tess));
      sections.push(s);
    }
    if (sections.length > 3) {
      // avoid a hairline last row when the chunk end lands just past a step
      const last = sections[sections.length - 1] - sections[sections.length - 2];
      if (last < 0.35 * stepFor(path, s1, tess)) sections.splice(sections.length - 2, 1);
    }

    road.reset(); kerb.reset(); verge.reset();
    const rows = sections.length;
    const edge = new Float64Array(rows * 6);      // [L.xyz, R.xyz] per row
    const kerbT = new Float64Array(rows * 2);     // kerb taper per side per row

    for (let i = 0; i < rows; i++) {
      const ss = sections[i];
      path.sample(ss, sample, ext);
      const hw = sample.halfWidth;
      const uS = 1 + SHOULDER_W / hw;
      // Crown flattens out as the corner gets banked: a banked road drains to
      // the inside, so keeping a crown there would just trap water on the crest.
      const crown = hw * CROWN * (1 - Math.min(1, Math.abs(sample.banking) / MAX_BANK) * 0.85);
      const P = sample.position, R = sample.right, N = ext.normal, T = sample.tangent;
      kerbT[i * 2] = ext.kerbL;
      kerbT[i * 2 + 1] = ext.kerbR;

      // ── tarmac + edge lip + shoulder ─────────────────────────────────────
      //    Vertex order across the row:
      //      0          left sealed-shoulder outer edge   (u = −uS)
      //      1          left asphalt lip, LIP_W outside the tarmac edge
      //      2 … aN+1   the tarmac profile itself
      //      aN+2       right asphalt lip
      //      aN+3       right sealed-shoulder outer edge
      //    The lip pair is what turns EDGE_LIP into a visible 3.5 cm step
      //    instead of a marginally steeper shoulder ramp: the whole drop lands
      //    inside 6 cm, which is a hard shading break in raking light and the
      //    single cue that says this carriageway was laid rather than painted
      //    onto the ground.
      const uLip = 1 + LIP_W / hw;
      for (let k = 0; k < rowW; k++) {
        const isL = k === 0, isR = k === rowW - 1;
        const isLipL = k === 1, isLipR = k === rowW - 2;
        const u = isL ? -uS : isR ? uS : isLipL ? -uLip : isLipR ? uLip : acrossU[k - 2];
        const lat = u * hw;
        let dy: number, slope: number;   // slope = dY/dlat, for the analytic normal
        if (isL || isR) {
          const over = Math.abs(lat) - hw - LIP_W;
          dy = -crown - edgeLip - SHOULDER_FALL * over;
          slope = -Math.sign(lat) * SHOULDER_FALL;
        } else if (isLipL || isLipR) {
          dy = -crown - edgeLip;
          slope = (-Math.sign(lat) * edgeLip) / LIP_W * 0.5;
        } else {
          dy = -crown * u * u;
          slope = (-2 * crown * u) / hw;
        }
        _v4.copy(P).addScaledVector(R, lat).addScaledVector(N, dy);
        _v5.copy(N).addScaledVector(R, -slope).normalize();
        road.pos.push(_v4.x, _v4.y, _v4.z);
        road.nrm.push(_v5.x, _v5.y, _v5.z);
        road.uv.push(u, ss);
        road.a4.push(hw, sample.curvature, sample.banking, ext.rubber);
        road.a3.push(T.x, T.y, T.z);
        road.a2.push(ext.markType, ext.markS);
        road.a1.push(ss - uvOrigin);
        if (isL) { edge[i * 6] = _v4.x; edge[i * 6 + 1] = _v4.y; edge[i * 6 + 2] = _v4.z; }
        if (isR) { edge[i * 6 + 3] = _v4.x; edge[i * 6 + 4] = _v4.y; edge[i * 6 + 5] = _v4.z; }
      }
      road.vert += rowW;

      // ── kerbs: emitted for both sides on every row; the index pass decides
      //    which quads actually exist, so a run can start and stop anywhere.
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? -1 : 1;
        const taper = side === 0 ? ext.kerbL : ext.kerbR;
        // Lateral offsets from the tarmac edge and heights relative to the
        // tarmac surface there. The ~7 mm floor on the lift means a tapered
        // kerb end is never coplanar with the tarmac (which would z-fight);
        // the last entry is the drop face.
        //
        // Two things the review caught are fixed here by construction:
        //  • The kerb is now SET INTO the ground. Its outer face runs down to
        //    34 cm below the tarmac plane while the sealed shoulder beside it
        //    sits ~5 cm below — so the face is cut off by the shoulder surface
        //    and the kerb reads as a bedded object rather than a strip resting
        //    on the ground with daylight under it. The whole section also lives
        //    inside SHOULDER_W, so its foot is never over open verge.
        //  • It has a real RUN-OUT. `tp` is a smoothstep of the taper, and it
        //    drives the plan width as well as the height, so a run tapers to a
        //    narrow flush strip over the last ~18 m instead of terminating in
        //    mid-air at full section.
        const tp = taper * taper * (3 - 2 * taper);
        const wK = 0.34 + 0.66 * tp;
        // 80 mm of rise at full section, up from 71 mm: the review read the kerb
        // as "a flat painted strip with no profile", and 80 mm is the top of the
        // real 60–80 mm range, so it is the most height this can honestly carry.
        // The top falls 6 mm across its width (a real kerb drains outwards) and
        // the outer station is pulled in to 0.62 so the last 4 cm of the section
        // is a near-vertical chamfer into the buried face rather than a soft
        // rounding — that hard break is what catches raking light.
        const off = [-0.06, 0.16 * wK, 0.62 * wK, 0.68 * wK];
        const lift = [0.007 + 0.005 * tp, 0.009 + 0.071 * tp, 0.007 + 0.065 * tp, -0.34];
        for (let k = 0; k < 4; k++) {
          _v4.copy(P).addScaledVector(R, sgn * (hw + off[k])).addScaledVector(N, -crown + lift[k]);
          if (k === 3) _v5.copy(R).multiplyScalar(sgn * 0.92).addScaledVector(N, 0.38).normalize();
          else _v5.copy(N);
          kerb.pos.push(_v4.x, _v4.y, _v4.z);
          kerb.nrm.push(_v5.x, _v5.y, _v5.z);
          kerb.uv.push(k / 3, ss);
          // The kerb shader needs the same along-road tangent the tarmac gets:
          // without it, it built its normal-mapping frame from a world axis, so
          // the sawtooth rumble ridges ran along world +Z regardless of which way
          // the kerb was pointing and only lit correctly on the parts of the lap
          // that happen to run east-west.
          kerb.a3.push(T.x, T.y, T.z);
          kerb.a2.push(sgn, taper);
        }
      }
      kerb.vert += 8;

      // ── verge: an actual roadside cross-section, not a ramp.
      //    hardcore shoulder at a 4.5 % cross-fall → drainage ditch (deep on
      //    the cut side, a rounded hinge on the fill side) → graded ground →
      //    an apron buried below the ground so no gap can ever show.
      //
      //    Two rules keep the join watertight: every station is clamped to sit
      //    above the ground the terrain actually reports, and no station may
      //    rise above the tarmac edge it hangs from.
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? -1 : 1;
        const o = side === 0 ? i * 6 : i * 6 + 3;
        const baseX = edge[o], baseY = edge[o + 1], baseZ = edge[o + 2];

        // ── station offsets for this row, with the OUTER edge wandering.
        //    Two decades of wander: a ~30 m meander that moves the whole edge in
        //    and out, and a ~3 m ragged component on top of it. Everything
        //    inboard of the last graded station is left exactly where the
        //    cross-section design put it, so the hardcore strip and the ditch
        //    keep their widths and only the boundary with the terrain frays.
        //    The `side` term in these seeds only decorrelates the two sides from
        //    each other — nothing about it is handed. Since side 0 is now the
        //    driver's LEFT (it was the right before the handedness fix), the two
        //    noise streams have swapped sides: the widths, depths, statistics and
        //    the cut/fill response are identical, the fray pattern is the mirror
        //    of what it was. This is the only part of the three ribbons whose
        //    vertices are not bit-identical across that change.
        const lastIdx = vergeM.length - 1;
        const wLo = noise1(ss * 0.033 + side * 41.3) - 0.5;
        const wHi = noise1(ss * 0.34 + side * 17.9) - 0.5;
        const outW = clamp(VERGE_W + (wLo * 1.55 + wHi * 0.65) * VERGE_WOBBLE,
          vergeM[lastIdx - 1] + 0.30, VERGE_W + VERGE_WOBBLE);
        for (let k = 0; k < vN; k++) {
          _vm[k] = k === vergeM.length ? outW + APRON_W
            : k === lastIdx ? outW : vergeM[k];
        }

        _v4.set(baseX, 0, baseZ).addScaledVector(R, sgn * outW);
        const groundY = sampleHeight(_v4.x, _v4.z) + 0.06;
        // Cut or fill? The graded bench is flat out to the outer verge edge, so
        // asking the ground right beside the verge tells us nothing — probe
        // past the batter instead. Ground that climbs away above the road is a
        // cutting and gets a real drainage channel; a fill slope only gets a
        // hinge.
        _v4.set(baseX, 0, baseZ).addScaledVector(R, sgn * (VERGE_W + BATTER_W + 4));
        const outerY = sampleHeight(_v4.x, _v4.z);
        const cutSide = clamp((outerY - baseY) / 4 + 0.15, 0, 1);
        // Low-frequency wander so the roadside is never a perfect offset curve.
        const wob = 0.78 + 0.44 * noise1(ss * 0.021 + side * 53.7);
        const dCentre = VERGE_W * 0.42 * wob;
        const dWidth = 1.3 * wob;

        // pass 1: heights (needs neighbours for an honest normal)
        for (let k = 0; k < vN; k++) {
          const apron = k === vergeM.length;
          const m = _vm[k];
          if (apron) { _vy[k] = Math.min(groundY, baseY) - APRON_DROP; _vt[k] = 0; continue; }
          // Station 0 IS the road's shoulder vertex. It is pinned, not clamped:
          // the weld between the two ribbons is worth more than any correction
          // the ground clamp below could make here.
          if (k === 0) { _vy[0] = baseY; _vt[0] = 0; continue; }
          const f = clamp(m / outW, 0, 1);
          // ── a circuit's run-off is a PLANE, not a roadside.
          //
          // No hardcore ramp, no drainage ditch, no spoil berm — every one of
          // those is a feature of a public road's edge and every one of them is
          // a step or a hole a car crossing at 250 km/h would find. The apron
          // simply carries the bench's own 2 % drainage crossfall out from the
          // shoulder, and the floor clamp below still keeps it above the
          // heightfield.
          if (circuit) {
            let yc = baseY - m * 0.02;
            _v4.set(baseX, 0, baseZ).addScaledVector(R, sgn * m);
            const gc = sampleHeight(_v4.x, _v4.z) + 0.045;
            if (yc < gc) yc = gc;
            if (yc > baseY) yc = baseY;
            _vy[k] = yc;
            _vt[k] = 0;
            continue;
          }
          const ramp = baseY - Math.min(m, 1.0) * 0.045;
          let y = lerp(ramp, groundY, smoothstep(0, 1, f));
          const tr = clamp(1 - Math.abs(m - dCentre) / dWidth, 0, 1);
          const trough = tr * tr * (3 - 2 * tr);
          y -= (0.14 + 0.40 * cutSide) * trough;
          // Ceiling: the roadside may never bulge up over the tarmac it hangs
          // from, but past the hardcore strip it is allowed to climb at 1:1.8
          // to start the cut face, so the bench does not end on a shelf where
          // the terrain's batter begins.
          const cap = baseY + Math.max(0, m - 0.8) * 0.55;
          if (y > cap) y = cap;
          // Floor: the verge must sit above the ground the terrain actually
          // reports, or terrain shows through as a sliver along the road edge.
          // This is the rule that cannot bend.
          _v4.set(baseX, 0, baseZ).addScaledVector(R, sgn * m);
          const gh = sampleHeight(_v4.x, _v4.z) + 0.045;
          if (y < gh) y = gh;
          // ── the spoil berm, and why the ditch needs one.
          //
          // `flattenCorridor` grades the whole bench to ONE datum, and that
          // datum is already below every part of the built roadway. So a trough
          // cut into the verge is always clamped straight back out by the floor
          // rule above and the roadside stays a plain monotonic ramp — which is
          // exactly why the last pass had no drainage anywhere on the lap
          // despite the code above asking for it.
          //
          // Depth therefore has to come from ABOVE the datum, not below it:
          // a low bank of spoil on the far side of the invert, which is what an
          // excavator actually leaves along the toe of a cutting. Raising the
          // ribbon is always safe (it can only hide terrain, never expose it),
          // so this is added after the floor clamp. It fades to nothing before
          // the outer station so the ribbon still welds flush to the terrain.
          const bermC = dCentre + dWidth * 0.42;
          const bw = Math.max(0.35, dWidth * 0.60);
          const bt = clamp(1 - Math.abs(m - bermC) / bw, 0, 1);
          const berm = bt * bt * (3 - 2 * bt) * smoothstep(outW, outW * 0.58, m);
          y += (0.09 + 0.30 * cutSide) * berm;
          if (y > cap) y = cap;
          _vy[k] = y;
          // AO/damp-silt shading follows the invert only — the berm crest is
          // spoil standing proud, not the bottom of a wet channel.
          _vt[k] = trough;
        }

        // pass 2: emit
        for (let k = 0; k < vN; k++) {
          const apron = k === vergeM.length;
          const m = _vm[k];
          const f = clamp(m / outW, 0, 1);
          const mPrev = k === 0 ? 0 : _vm[k - 1];
          const mNext = k === vN - 1 ? m : _vm[k + 1];
          const yPrev = k === 0 ? baseY : _vy[k - 1];
          const yNext = k === vN - 1 ? _vy[k] : _vy[k + 1];
          const span = Math.max(0.05, mNext - mPrev);
          const dyd = (yNext - yPrev) / span;
          _v4.set(baseX, 0, baseZ).addScaledVector(R, sgn * m);
          _v4.y = _vy[k];
          verge.pos.push(_v4.x, _v4.y, _v4.z);
          _v5.set(0, 1, 0).addScaledVector(R, -sgn * dyd).normalize();
          verge.nrm.push(_v5.x, _v5.y, _v5.z);
          verge.uv.push(m, ss);
          verge.a2.push(clamp(f * 1.15, 0, 1), apron ? 0.55 : 1 - 0.35 * _vt[k]);
        }
      }
      verge.vert += vN * 2;

      // ── indices: quads bridge row i-1 → row i.
      //
      //    WINDING. A quad (row i−1 → row i, station k → k+1) faces UP only when
      //    cross(tangent, acrossDirection) points up, and with the corrected
      //    basis cross(tangent, right) = −up. So every ribbon whose stations run
      //    outward along +right must be wound the other way round, and every
      //    ribbon running along −right must not be. That is the opposite of what
      //    this code did when `right` was the visual left, and getting it wrong
      //    turns the road into back-faces that vanish and cast no shadow.
      //    Verified by summing face normals — see the handedness probe.
      if (i > 0) {
        const a = (i - 1) * rowW, b = i * rowW;
        // the tarmac row runs from −right (k = 0) to +right (k = rowW−1)
        for (let k = 0; k < rowW - 1; k++) road.quad(a + k + 1, b + k + 1, a + k, b + k);

        const ka = (i - 1) * 8, kb = i * 8;
        for (let side = 0; side < 2; side++) {
          const o = side * 4;
          if (kerbT[(i - 1) * 2 + side] > 0.02 && kerbT[i * 2 + side] > 0.02) {
            for (let k = 0; k < 3; k++) {
              // side 0 runs outward along −right, so it is the one wound directly
              if (side === 0) kerb.quad(ka + o + k, kb + o + k, ka + o + k + 1, kb + o + k + 1);
              else kerb.quad(ka + o + k + 1, kb + o + k + 1, ka + o + k, kb + o + k);
            }
          }
        }

        const va = (i - 1) * vN * 2, vb = i * vN * 2;
        for (let side = 0; side < 2; side++) {
          const o = side * vN;
          for (let k = 0; k < vN - 1; k++) {
            if (side === 0) verge.quad(va + o + k, vb + o + k, va + o + k + 1, vb + o + k + 1);
            else verge.quad(va + o + k + 1, vb + o + k + 1, va + o + k, vb + o + k);
          }
        }
      }
    }

    out.push({
      road: road.toGeometry({ a4: 'aRoad', a3: 'aAlong', a2: 'aMark', a1: 'aTexS' }),
      verge: verge.toGeometry({ a2: 'aVerge' }),
      kerb: kerb.idx.length > 0 ? kerb.toGeometry({ a3: 'aAlong', a2: 'aKerb' }) : null,
      s0, s1, sections: rows,
    });
  }
  return out;
}

// ───────────────────────────────────────────────── the subsystem

export class RoadNetwork implements IRoadNetwork {
  readonly object = new THREE.Group();
  readonly checkpoints: number[] = [];
  readonly length: number;
  /** Which layout this world was built from. Diagnostics and the HUD-free UI. */
  readonly circuitId: string;

  private path: RoadPath;
  private design: Design;
  private mats: RoadMaterials;
  private geoms: THREE.BufferGeometry[] = [];
  private wet = 0;
  private extras = createFrameExtras();
  private scratch: RoadSample = {
    position: new THREE.Vector3(), tangent: new THREE.Vector3(), right: new THREE.Vector3(),
    halfWidth: 8, banking: 0, curvature: 0, distance: 0,
  };
  /** Name of the terrain grading method that was found, for diagnostics. */
  gradedWith = 'none';

  // ── the venue envelope. See the VENUE ENVELOPE block above. ──────────────
  /** What kind of place this layout is. `road` on every layout that shipped. */
  private venue: VenueProfile = getCircuitVenue();
  /** Station pitch of the envelope tables, metres. */
  private envStep = 6;
  /** Half-width of dead-flat graded ground, per station, `−right` side. */
  private envLw: Float32Array = new Float32Array(0);
  /** …and `+right`. */
  private envRw: Float32Array = new Float32Array(0);
  /**
   * Run-off SURFACE per station per side: 0 none (mown grass out to the
   * envelope), 1 sealed asphalt, 2 gravel trap. Distinct from the envelope
   * itself — a straight is graded flat but is not a run-off.
   */
  private envSurfL: Uint8Array = new Uint8Array(0);
  private envSurfR: Uint8Array = new Uint8Array(0);

  /**
   * Half-width of dead-flat graded ground at arc-length `s`, metres from the
   * centreline. `side` is −1 for the `−right` side and +1 for `+right`.
   *
   * Published for `Props`, which stands every piece of track furniture on this
   * line. Props also knows how to MEASURE it by probing the terrain, and does
   * when this is absent — so the two are never allowed to disagree by more than
   * the terrain cell, and neither owns the other.
   */
  envelopeAt(s: number, side: number): number {
    const w = side > 0 ? this.envRw : this.envLw;
    if (w.length === 0) return this.halfWidthAt(s) + SHOULDER_W + VERGE_W + VERGE_WOBBLE;
    const t = this.path.wrap(s) / this.envStep;
    const i = Math.floor(t) % w.length;
    const j = (i + 1) % w.length;
    const f = t - Math.floor(t);
    return w[i] + (w[j] - w[i]) * f;
  }

  /**
   * COVERED spans of the lap — the tunnel bore(s) — in built arc-length
   * metres, `s0 < s1`, never wrapping the s = 0 seam. EMPTY on every circuit
   * without a covered element, which is every circuit but Monte Carlo.
   *
   * Contract seam 2 (docs/monte-carlo-venue-contract.md): Props duck-types
   * this (`typeof road.coveredRanges === 'function'`) to place the bore,
   * portals and luminaire chain; Environment may read it for exposure
   * hinting. Returns a fresh array of fresh records so no consumer can
   * mutate another's view — boot-time calls only, this is not a hot path.
   */
  coveredRanges(): Array<{ s0: number; s1: number }> {
    return this.path.coveredS.map(r => ({ s0: r.s0, s1: r.s1 }));
  }

  constructor(private ctx: GameContext) {
    const design = designCircuit((x, z) => ctx.terrain.sampleHeight(x, z));
    this.design = design;
    this.circuitId = design.circuitId;
    this.path = new RoadPath(design);
    this.length = this.path.length;

    for (let i = 0; i < CHECKPOINT_COUNT; i++) {
      this.checkpoints.push((i / CHECKPOINT_COUNT) * this.length);
    }

    // Grade the terrain to the road BEFORE building geometry: the verge blends
    // to whatever `sampleHeight` returns, so it must see the graded ground.
    this.gradeTerrain();

    this.mats = createRoadMaterials(ctx, this.length);
    // A circuit is one carriageway with no lanes in it.
    this.mats.setCircuit(this.venue.style === 'circuit');
    // …and a STREET circuit races it on the town's own tarmac: lighter, warmer
    // base and Monaco-pitch kerb stripes. False (uniform 0, shader unchanged)
    // on every venue that does not carry the optional `street` flag.
    this.mats.setStreet(this.venue.street === true);
    // …and hands the tarmac the covered span (the tunnel bore) so the shader
    // can retire the soil-wash edge bands and clamp the sodium-times-albedo
    // chroma inside it — see `setBore` in roadMaterial.ts for the in-page
    // measurements. `coveredS` is non-empty only on a venue with a 'Tunnel'
    // element, so no shipped circuit ever takes this branch (and the shader
    // block behind it is not even compiled there).
    if (this.path.coveredS.length > 0) {
      const b = this.path.coveredS[0];
      this.mats.setBore(b.s0, b.s1);
    }
    this.build();

    this.object.name = 'road';
    this.object.matrixAutoUpdate = false;
    this.object.updateMatrix();
  }

  // ── the venue envelope ──────────────────────────────────────────────────
  /**
   * Decide how wide the flat ground is at every station, and write it onto the
   * corridor points for `Terrain.flattenCorridor`. No-op on a road course, and
   * the field it writes is one Terrain checks by PRESENCE — so a road course
   * takes the code path that shipped, expression for expression.
   *
   * `pts` are the corridor points `gradeTerrain` has already built: world x/z,
   * and a y that is the corridor DATUM (the underside of the built roadway),
   * which is the elevation the bench has to hold.
   */
  private applyVenueEnvelope(pts: THREE.Vector3[]): void {
    const v = this.venue;
    if (v.style !== 'circuit') return;
    const n = pts.length;
    if (n < 8) return;
    const step = this.length / n;
    this.envStep = step;
    const terrain = this.ctx.terrain;
    const s = this.scratch;

    // ── pass 1: the geometry of the lap.
    const curv = new Float64Array(n);
    const hw = new Float64Array(n);
    const rgx = new Float64Array(n), rgz = new Float64Array(n);
    /** Notional entry speed for the radius here, m/s — what ranks the stops. */
    const vc = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.path.sample(i * step, s, null);
      curv[i] = s.curvature;
      hw[i] = s.halfWidth;
      rgx[i] = s.right.x; rgz[i] = s.right.z;
      const k = Math.abs(s.curvature);
      const R = k > 1e-6 ? 1 / k : Infinity;
      vc[i] = Number.isFinite(R) ? Math.min(V_TOP_SPEED, Math.sqrt(V_MU * 9.81 * R)) : V_TOP_SPEED;
    }
    /**
     * Built roadway half-width here — the bench can never be narrower.
     *
     * TWO FLOORS. The incumbent one is the full public-road cross-section
     * (shoulder + verge + wobble ≈ hw + 4.21 m) and it is what both F1
     * circuits grade to — the expression is verbatim what shipped, so probe97
     * cannot see this block. A STREET venue (presence-gated on the optional
     * `street`/`barrierOffset` fields, absent on every shipped profile) floors
     * at the barrier line instead: tarmac edge + the authored stand-off + a
     * foundation strip. The `SHOULDER_W + 0.75` clamp is defensive — whatever
     * is authored, the bench must still carry the built sealed shoulder and
     * the kerb foot inside it.
     */
    const streetBench = v.street === true
      && typeof v.barrierOffset === 'number' && v.barrierOffset > 0
      ? Math.max(SHOULDER_W + 0.75, v.barrierOffset + V_STREET_BENCH) : 0;
    const roadAt = streetBench > 0
      ? (i: number) => hw[i] + streetBench
      : (i: number) => hw[i] + SHOULDER_W + VERGE_W + VERGE_WOBBLE;

    // ── how fast the car is ACTUALLY going.
    //
    // `vc` is the speed each radius allows in isolation, which is `V_TOP_SPEED`
    // on every straight and therefore useless for ranking anything. A forward
    // pass under a bounded acceleration turns it into an achievable speed: a
    // short chute between two hairpins no longer reads as a 324 km/h approach.
    // Two laps of it, because the first pass starts from a guess.
    const va = Float64Array.from(vc);
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const reach = Math.sqrt(va[i] * va[i] + 2 * V_ACCEL * step);
        if (reach < va[j]) va[j] = reach;
      }
    }

    // ── pass 2: corners, and which of them are the heavy stops.
    //
    // A corner is what `CORNER_MIN_RADIUS` says it is, so "corner" means the
    // same thing here as it does to `countCorners` and to a driver. The heavy
    // stops are ranked by the speed a car actually sheds — approach speed minus
    // corner speed — because that, not radius alone, is where a car leaves the
    // road and therefore where the run-off has to be.
    const kMin = 1 / v.cornerR;
    const corner = (i: number) => Math.abs(curv[(i % n + n) % n]) > kMin;
    const runs: { i0: number; i1: number; apex: number; dv: number; vIn: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (!corner(i) || corner(i - 1)) continue;
      let len = 0;
      while (len < n && corner(i + len)) len++;
      let apex = i, best = 0;
      for (let k = 0; k < len; k++) {
        const j = (i + k) % n;
        if (Math.abs(curv[j]) > best) { best = Math.abs(curv[j]); apex = j; }
      }
      // Approach speed: the fastest the car is ACTUALLY travelling in the
      // stretch leading into the corner's entry — `va`, not `vc`. Reading `vc`
      // here gives `V_TOP_SPEED` for any station that is not itself a corner,
      // so every corner on the lap looks like it is arrived at flat out and
      // every braking zone ranks identically.
      const lead = Math.ceil((V_BRAKE_LEAD + 120) / step);
      let vIn = 0;
      for (let k = 1; k <= lead; k++) vIn = Math.max(vIn, va[((i - k) % n + n) % n]);
      runs.push({ i0: i, i1: i + len - 1, apex, dv: vIn - vc[apex], vIn });
    }
    const heavy = new Set(
      runs.slice().sort((a, b) => b.dv - a.dv).slice(0, v.brakingCount).map(r => r.apex),
    );

    // ── pass 3: what each side WANTS, before the land gets a say.
    const outW = new Float64Array(n), outR = new Float64Array(n);
    const innerL = new Uint8Array(n), innerR = new Uint8Array(n);
    const surfL = new Uint8Array(n), surfR = new Uint8Array(n);
    for (const r of runs) {
      // Outside of the corner is away from the turn. Positive curvature turns
      // right (types.ts), so a right-hander's outside is the `−right` side.
      const outIsRight = curv[r.apex] < 0;
      const braking = heavy.has(r.apex);
      const width = braking ? v.envelopeBraking : v.envelopeCorner;
      // Sealed run-off where the car is still carrying enough speed THROUGH the
      // corner that steering out of it beats being stopped by it; a gravel trap
      // everywhere else. The test is the CORNER's speed, not the approach's:
      // every corner on a circuit is approached fast, and testing the approach
      // seals the entire lap and leaves no gravel anywhere — which is exactly
      // what the first run of this measured.
      const code = vc[r.apex] > v.asphaltRunoffSpeed ? 1 : 2;
      const lead = Math.ceil((braking ? V_BRAKE_LEAD : 45) / step);
      const trail = Math.ceil(30 / step);
      const len = r.i1 - r.i0 + 1;
      for (let k = -lead; k < len + trail; k++) {
        const j = ((r.i0 + k) % n + n) % n;
        const w = outIsRight ? outR : outW;
        if (width > w[j]) w[j] = width;
        const sf = outIsRight ? surfR : surfL;
        if (sf[j] === 0 || code < sf[j]) sf[j] = code;
      }
      for (let k = 0; k < len; k++) {
        const j = (r.i0 + k) % n;
        if (outIsRight) innerL[j] = 1; else innerR[j] = 1;
      }
    }
    // The start complex: the pit lane needs its own width on the `+right` side,
    // which is the side `Props.buildPitWall` builds on, and the opposite side
    // carries the main grandstand.
    {
      const span = Math.ceil(240 / step), before = Math.ceil(260 / step);
      for (let k = -before; k < span; k++) {
        const j = ((k % n) + n) % n;
        if (v.envelopePit > outR[j]) outR[j] = v.envelopePit;
        if (v.envelopeBase > outW[j]) outW[j] = v.envelopeBase;
      }
    }

    const wantL = new Float64Array(n), wantR = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      wantL[i] = Math.max(outW[i], innerL[i] ? v.envelopeInner : v.envelopeBase, roadAt(i));
      wantR[i] = Math.max(outR[i], innerR[i] ? v.envelopeInner : v.envelopeBase, roadAt(i));
    }

    // ── pass 4: ask the land.
    //
    // Walk outward from the roadway and stop where holding the ground flat
    // would cost more earthwork than a circuit builder would move. This is the
    // whole robustness argument: assert 55 m across a 47 m gorge and you get a
    // mesa, which is a worse lie than the embankment it replaced.
    const gotL = new Float64Array(n), gotR = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const benchY = pts[i].y, x0 = pts[i].x, z0 = pts[i].z;
      const road = roadAt(i);
      for (let sgn = -1; sgn <= 1; sgn += 2) {
        const want = sgn > 0 ? wantR[i] : wantL[i];
        const rx = rgx[i] * sgn, rz = rgz[i] * sgn;
        // ── the earthwork is MARGINAL, not absolute.
        //
        // The road already stands in its own cut or fill — mean 5.4 m on
        // Thornbury, 19.9 m on Ashcombe GP — so the ground at the verge is
        // usually already many metres off the datum. Testing the absolute
        // deviation therefore trips on the very first probe and returns the
        // bare roadway, which is exactly what the first run of this measured:
        // Marchbank came back with a median envelope of 9.97 m, i.e. no venue
        // at all. What the venue is being charged for is the EXTRA earthwork
        // beyond what the road had already committed to.
        const base = Math.abs(terrain.sampleHeight(x0 + rx * road, z0 + rz * road) - benchY);
        let w = road;
        for (let d = road; d <= want + 1e-3; d += V_PROBE_STEP) {
          const depth = Math.abs(terrain.sampleHeight(x0 + rx * d, z0 + rz * d) - benchY) - base;
          if (depth > v.earthworkMax) break;
          w = d;
          // Accept this station and stop: past `earthworkLimit` the bench is
          // being held up on fill deep enough to read as a plinth.
          if (depth > v.earthworkLimit) break;
        }
        if (sgn > 0) gotR[i] = Math.min(want, w); else gotL[i] = Math.min(want, w);
      }
    }

    // ── pass 5: make it a shape rather than a measurement.
    //
    // The raw result steps, because the terrain under it is noisy and the test
    // is a threshold. A bench edge that steps is a scallop the eye follows the
    // whole way down the lap, so it is rate-limited (both directions, so a
    // pinch pulls its neighbours in rather than being widened back out) and
    // then box-smoothed.
    const limit = (w: Float64Array) => {
      const cap = V_TAPER_RATE * step;
      for (let pass = 0; pass < 2; pass++) {
        for (let k = 0; k < n; k++) {
          const i = (k + 1) % n, h = k % n;
          if (w[i] > w[h] + cap) w[i] = w[h] + cap;
        }
        for (let k = n; k > 0; k--) {
          const i = (k - 1 + n) % n, h = k % n;
          if (w[i] > w[h] + cap) w[i] = w[h] + cap;
        }
      }
    };
    const smooth = (w: Float64Array) => {
      const tmp = new Float64Array(n);
      for (let pass = 0; pass < V_SMOOTH_PASSES; pass++) {
        for (let i = 0; i < n; i++) {
          let acc = 0, cnt = 0;
          for (let k = -V_SMOOTH_HALF; k <= V_SMOOTH_HALF; k++) {
            acc += w[((i + k) % n + n) % n]; cnt++;
          }
          tmp[i] = acc / cnt;
        }
        w.set(tmp);
      }
    };
    limit(gotL); limit(gotR);
    smooth(gotL); smooth(gotR);
    // Smoothing can dip a station below the roadway it has to carry.
    for (let i = 0; i < n; i++) {
      const road = roadAt(i);
      if (gotL[i] < road) gotL[i] = road;
      if (gotR[i] < road) gotR[i] = road;
    }

    this.envLw = Float32Array.from(gotL);
    this.envRw = Float32Array.from(gotR);
    this.envSurfL = surfL;
    this.envSurfR = surfR;

    // ── pass 6: onto the points.
    //
    // The MASK is what paints graded ground in the terrain splat, and it is not
    // the envelope: a straight's run-off is mown grass and must stay green,
    // while a corner's gravel trap must read as engineered ground. So the mask
    // follows the envelope only where there is actually a run-off surface.
    for (let i = 0; i < n; i++) {
      const p = pts[i] as THREE.Vector3 & Record<string, number>;
      const road = roadAt(i);
      p.envelope = Math.max(gotL[i], gotR[i]);
      p.envelopeL = gotL[i];
      p.envelopeR = gotR[i];
      p.maskWidthL = surfL[i] ? Math.max(road, gotL[i] * 0.97) : road;
      p.maskWidthR = surfR[i] ? Math.max(road, gotR[i] * 0.97) : road;
    }
  }

  /**
   * Tell the physics what the run-off is made of.
   *
   * Must run AFTER the corridor is graded (`paintSurface` rasterises against
   * the finished heightfield). Painted in the order the overlay resolves:
   * mown grass over the whole envelope first, then the sealed aprons, then the
   * gravel traps on top.
   *
   * A gravel trap the car merely drives across at racing speed is scenery. This
   * is the part that makes it cost something.
   */
  private paintVenueRunoff(): void {
    if (this.venue.style !== 'circuit') return;
    const t = this.ctx.terrain as unknown as {
      paintSurface?: (p: THREE.Vector3[], w: Float32Array, c: 1 | 2 | 3) => void;
    };
    if (typeof t.paintSurface !== 'function') return;
    const n = this.envLw.length;
    if (n === 0) return;
    const step = this.envStep;
    const s = this.scratch;
    /**
     * COVERED stations (the tunnel) paint nothing. `paintSurface` publishes
     * the overlay to the terrain SPLAT as well as to physics, and over the
     * bore the corridor keeps its natural ground (seam 1) — a mown-grass or
     * sealed-apron stripe rasterised there would draw itself across the
     * hillside ABOVE the tunnel. Inside the bore the "run-off" is the wall
     * Props stands at `barrierOffset`, so nothing is lost. Empty on every
     * shipped circuit, so this predicate is constant-false exactly where
     * probe97 watches.
     */
    const cov = this.path.coveredS;

    // One band per side per code, as an OFFSET polyline with half the band's
    // width: `paintSurface` brushes a disc of `halfWidths[i]` at every station,
    // so a band from d0 to d1 is a line at (d0+d1)/2 of half-width (d1−d0)/2.
    for (let sgn = -1; sgn <= 1; sgn += 2) {
      const env = sgn > 0 ? this.envRw : this.envLw;
      const surf = sgn > 0 ? this.envSurfR : this.envSurfL;
      for (const code of [3, 1, 2] as const) {
        const pts: THREE.Vector3[] = [];
        const half: number[] = [];
        for (let i = 0; i <= n; i++) {
          const j = i % n;
          this.path.sample(j * step, s, null);
          // ── the band starts at the TARMAC EDGE, not at the verge edge.
          //
          // It used to start at `halfWidth + SHOULDER_W + VERGE_W`, which left a
          // ~3.8 m unpainted ring hugging the road all the way round the lap.
          // Nothing claimed it, so `Scatter` was free to plant in it — and a
          // sapling one metre off the racing line is precisely what the player
          // objected to. Painting under the built ribbon costs nothing: it is
          // covered by geometry and only the physics and the planting gate ever
          // read it.
          const road = s.halfWidth + SHOULDER_W * 0.5;
          const outer = Math.max(road, env[j]);
          // Mown grass is the base and covers the whole envelope; the sealed
          // and gravel bands cover only where that code is in force.
          const on = code === 3 ? true : surf[j] === code;
          const d0 = road, d1 = on ? outer : road;
          let coveredHere = false;
          if (cov.length > 0) {
            const sv = j * step;
            for (const r of cov) {
              if (sv >= r.s0 && sv <= r.s1) { coveredHere = true; break; }
            }
          }
          if (coveredHere || d1 - d0 < 0.75) {
            // Nothing to paint here: close the run so the brush does not bridge
            // across a gap and paint a corner's trap down the next straight —
            // or through the tunnel and onto the hill above it.
            if (pts.length > 1) t.paintSurface(pts, Float32Array.from(half), code);
            pts.length = 0; half.length = 0;
            continue;
          }
          const mid = (d0 + d1) * 0.5;
          pts.push(new THREE.Vector3(
            s.position.x + s.right.x * sgn * mid,
            s.position.y,
            s.position.z + s.right.z * sgn * mid,
          ));
          half.push((d1 - d0) * 0.5);
        }
        if (pts.length > 1) t.paintSurface(pts, Float32Array.from(half), code);
      }
    }
  }

  // ── terrain corridor grading ────────────────────────────────────────────
  /**
   * Ask the terrain to cut/fill a flat corridor under the tarmac. The method
   * name is not part of the frozen contract (ITerrain has no grading entry
   * point), so we probe the terrain object for any of the plausible names and
   * call it with a couple of argument shapes. The corridor points double as
   * Vector3s and as `{x,y,z,width,halfWidth,blend}` records so either style of
   * signature can consume them. If the terrain offers nothing, the road still
   * meets the ground: the verge ribbon interpolates to the sampled ground
   * height and hangs an apron below it.
   */
  private gradeTerrain(): void {
    const t = this.ctx.terrain as unknown as Record<string, unknown>;
    const circuitVenue = this.venue.style === 'circuit';
    const step = 6;
    const n = Math.max(8, Math.round(this.length / step));
    const pts: THREE.Vector3[] = [];
    const s = this.scratch;
    let maxHW = 0;
    for (let i = 0; i < n; i++) {
      this.path.sample((i / n) * this.length, s, null);
      // The corridor must be flat all the way out to the OUTER verge edge,
      // otherwise the verge ribbon is blending towards ground that is still
      // rising, and the two disagree.
      // + VERGE_WOBBLE so the flat bench still reaches the widest excursion of
      // the frayed outer edge; beyond that the batter's flat tail takes over.
      const half = s.halfWidth + SHOULDER_W + VERGE_W + VERGE_WOBBLE;
      maxHW = Math.max(maxHW, half);
      // ── corridor datum.
      // The terrain has to sit under the LOWEST point of the built roadway,
      // not under the centreline. The cross-section drops by the crown, the
      // asphalt edge lip and the shoulder cross-fall, and on a superelevated
      // corner the outer edge drops by the full banking arm as well. Grading
      // to the centreline (what this used to do) left the ground standing
      // 6–12 cm proud of the shoulder everywhere and up to a metre proud on
      // the hairpins — which is the bright sliver of terrain the critics saw
      // running along the road edge, and the raised seam ridge with it.
      const crown = s.halfWidth * CROWN;
      const arm = s.halfWidth + SHOULDER_W;
      const bankDrop = Math.abs(Math.sin(s.banking)) * arm;
      // Same two venue substitutions the ribbons make, and they MUST agree: the
      // corridor datum is what the verge ribbon blends down to, so grading to
      // a 45 cm drop while the ribbon expects 2 cm would put the ground back
      // through the roadside.
      const lipHere = circuitVenue ? 0 : EDGE_LIP;
      const fallHere = circuitVenue ? VERGE_FALL_CIRCUIT : VERGE_FALL;
      const y = s.position.y - crown - lipHere - SHOULDER_FALL * SHOULDER_W - bankDrop - fallHere;
      const p = new THREE.Vector3(s.position.x, y, s.position.z) as THREE.Vector3 &
        Record<string, number>;
      p.halfWidth = half;
      p.width = half * 2;
      p.radius = half;
      // Bench + batter. The bench is exactly the built roadway (tarmac,
      // shoulder, hardcore, ditch) and nothing more — ~8.5 m at the widest —
      // and the batter is the BATTER_W blend beyond it. That is the cut and
      // fill: on the uphill side the ground is sliced back to the ditch and
      // climbs away over 18 m; on the downhill side it is built out to the
      // ditch and falls away over 18 m. The pair of them ARE the roadside
      // silhouette, and the total corridor footprint is now ~21 m per side
      // instead of the 41 m flat apron the review saw taped over the hills.
      p.blend = BATTER_W;
      p.falloff = BATTER_W;
      p.height = y;
      p.s = (i / n) * this.length;
      pts.push(p);
    }
    // On a permanent circuit the bench is not the roadway — it is the venue.
    // Writes `envelopeL/R` and `maskWidthL/R` onto the points above; on a road
    // course it writes nothing and Terrain takes the path that shipped.
    this.applyVenueEnvelope(pts);
    // ── seam 1: the covered-corridor flag (the Monte Carlo tunnel).
    //
    // Every corridor point whose station lies inside a covered span is marked
    // `covered: true` before the points are handed to `flattenCorridor`.
    // Terrain checks the field by PRESENCE, exactly as it checks `envelope`.
    // `coveredS` is non-empty only on the street venue's 'Tunnel' element, so
    // on every shipped circuit no point gains the field and Terrain's shipped
    // path is untouched expression for expression.
    //
    // ── WHAT THE FLAG DOES, AND THE THREE THINGS THAT DID NOT WORK ─────────
    // A heightfield cannot be holed. As long as the grade was SKIPPED here,
    // natural ground stood over the bore and therefore had to cross the bore
    // envelope somewhere; the only choice was where, and every choice was a
    // wall on the player's screen:
    //   (a) skip the full span → the crossing sits at the two mouths: a
    //       measured 2.7 m cliff straight across the carriageway. Props hid it
    //       behind an opaque unlit "throat drape"; four dressing passes later
    //       the user still reported the entry "blocked" and the exit "not
    //       connected with the outside".
    //   (b) inset the skip 10 m ("portal cut") → the crossing moved 10-26 m
    //       INSIDE the bore where the low sun lit it through the arch, and
    //       read as a striped wall visible only from outside. Reverted.
    //   (c) repaint/relight the drape → still a wall, because it IS one.
    // WAVE 8 STOPPED SKIPPING. The corridor is graded through the covered span
    // like any other stretch of road, so the ground is below the carriageway
    // from portal to portal and nothing can ever cross it. The flag now tells
    // Terrain to snapshot the pre-grade hillside, keep the excavation
    // roughness off the trench batter and mark the trench as authored ground;
    // Props then hands `Terrain.buildOverburden` the bore and portal envelope
    // and the hill is rebuilt over the trench as geometry. Do not reinstate
    // the skip: it is the bug, not the fix.
    const cov = this.path.coveredS;
    if (cov.length > 0) {
      for (const p of pts) {
        const sv = (p as THREE.Vector3 & Record<string, number>).s;
        for (const r of cov) {
          if (sv >= r.s0 && sv <= r.s1) {
            (p as THREE.Vector3 & { covered?: boolean }).covered = true;
            break;
          }
        }
      }
    }
    const names = [
      'flattenCorridor', 'carveCorridor', 'carveRoadCorridor', 'flattenRoadCorridor',
      'applyRoadCorridor', 'gradeCorridor', 'gradeRoadCorridor', 'setRoadCorridor',
      'addRoadCorridor', 'registerRoadCorridor', 'flattenAlongRoad', 'carveRoad',
      'applyRoad', 'flatten', 'carve',
    ];
    for (const nm of names) {
      const fn = t[nm];
      if (typeof fn !== 'function') continue;
      const call = fn as (...args: unknown[]) => unknown;
      const shapes: unknown[][] = [
        [pts, maxHW, BATTER_W],
        [pts, { halfWidth: maxHW, blend: BATTER_W, falloff: BATTER_W, width: maxHW * 2 }],
        [pts],
        [this],
      ];
      for (const args of shapes) {
        try {
          call.apply(this.ctx.terrain, args);
          this.gradedWith = `${nm}(${args.length})`;
        } catch {
          continue;                             // try the next shape
        }
        // OUTSIDE the try, and deliberately. Inside it, a throw from the paint
        // would be caught as "this argument shape did not work" and the next
        // shape would grade the corridor a SECOND time — a bug that would show
        // up as a doubled batter and nothing in the console.
        //
        // After the grade, too: the overlay is rasterised against the finished
        // heightfield, not the natural one.
        this.paintVenueRunoff();
        return;
      }
    }
  }

  // ── geometry ────────────────────────────────────────────────────────────

  private build(): void {
    const chunks = buildRibbons(
      this.path,
      this.ctx.quality.tier,
      (x, z) => this.ctx.terrain.sampleHeight(x, z),
      this.venue.style === 'circuit',
    );
    for (let c = 0; c < chunks.length; c++) {
      const ch = chunks[c];
      this.addMesh(ch.road, this.mats.road, `road_${c}`);
      this.addMesh(ch.verge, this.mats.verge, `verge_${c}`);
      if (ch.kerb) this.addMesh(ch.kerb, this.mats.kerb, `kerb_${c}`);
    }
  }

  private addMesh(g: THREE.BufferGeometry, m: THREE.Material, name: string): void {
    const mesh = new THREE.Mesh(g, m);
    mesh.name = name;
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.geoms.push(g);
    this.object.add(mesh);
  }

  // ── IRoadNetwork ────────────────────────────────────────────────────────

  sampleAt(s: number, out: RoadSample): RoadSample {
    return this.path.sample(s, out, null);
  }

  /** Full sample including kerb/rubber/marking data. Allocation-free. */
  sampleFull(s: number, out: RoadSample, ext: FrameExtras): RoadSample {
    return this.path.sample(s, out, ext);
  }

  /**
   * `lateral` is SIGNED along `RoadSample.right`: POSITIVE = THE DRIVER'S RIGHT
   * (see the HANDEDNESS block at the top of this file). Before this pass the
   * sign was the mirror of that, so any caller that used it to pick a *side*
   * rather than a distance was placing content on the wrong one. Callers doing
   * off-track tests only want the magnitude — use Math.abs().
   */
  projectPoint(x: number, z: number): { s: number; lateral: number } {
    this.path.project(x, z, _proj);
    return { s: _proj.s, lateral: _proj.lateral };
  }

  /** Allocation-free variant for per-frame callers. Same sign rule as above. */
  project(x: number, z: number, out: { s: number; lateral: number }): { s: number; lateral: number } {
    return this.path.project(x, z, out);
  }

  isOnRoad(x: number, z: number): boolean {
    this.path.project(x, z, _proj);
    this.path.sample(_proj.s, this.scratch, null);
    return Math.abs(_proj.lateral) <= this.scratch.halfWidth;
  }

  /** Half-width of tarmac at a world point (used for off-track feathering). */
  halfWidthAt(s: number): number {
    this.path.sample(s, this.scratch, null);
    return this.scratch.halfWidth;
  }

  update(dt: number, camera: THREE.Camera): void {
    const rain = this.ctx.env?.state?.rain ?? 0;
    // Roads wet fast and dry slowly — puddles outlive the shower.
    const rate = rain > this.wet ? 0.5 : 0.055;
    this.wet += (rain - this.wet) * (1 - Math.exp(-rate * dt * 6));
    this.mats.setWetness(clamp(this.wet, 0, 1));
    this.mats.setTime(this.ctx.time);
    this.mats.setDaylight(this.ctx.env?.state?.daylight ?? 1);
    void camera;
  }

  dispose(): void {
    for (const g of this.geoms) g.dispose();
    this.geoms.length = 0;
    this.object.clear();
    this.mats.dispose();
  }

  // ── diagnostics (used by the offline layout validator) ───────────────────
  get pathRef(): RoadPath { return this.path; }

  /**
   * Everything `tools/probe71.mjs` needs to accept or reject a layout, measured
   * on the circuit that was ACTUALLY BUILT.
   *
   * This exists instead of calling `circuitReport()` from a probe for one
   * reason: `circuitReport` re-runs `designCircuit`, which samples
   * `terrain.sampleHeight` — and by the time anything can reach the game from
   * outside, `gradeTerrain()` has already flattened a 20 m corridor under the
   * road. Cut and fill measured that way is measured against ground the road
   * itself levelled, so it reads far shallower than it is. The raw profile
   * retained on the `Design` is the pre-grading truth, and it is free.
   *
   * On demand, never at boot: the self-approach search is O(n²) in the frame
   * count and nothing in the game needs it.
   */
  layoutStats(): Record<string, number | string> {
    const p = this.path, d = this.design;
    const n = p.count, ds = p.ds;

    let minR = Infinity, maxGrade = 0, maxKv = 0;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let maxBankDeg = 0, kerbMetres = 0, bothKerbMetres = 0, minHW = Infinity, maxHW = 0;
    for (let i = 0; i < n; i++) {
      const k = Math.abs(p.cur[i]);
      if (k > 1e-6) minR = Math.min(minR, 1 / k);
      maxGrade = Math.max(maxGrade, Math.abs(p.tan[i * 3 + 1]));
      const j = (i + 1) % n;
      maxKv = Math.max(maxKv, Math.abs(p.tan[j * 3 + 1] - p.tan[i * 3 + 1]) / ds);
      const x = p.pos[i * 3], y = p.pos[i * 3 + 1], z = p.pos[i * 3 + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      maxBankDeg = Math.max(maxBankDeg, (Math.abs(p.bnk[i]) * 180) / Math.PI);
      if (p.kbL[i] > 0.02 || p.kbR[i] > 0.02) kerbMetres += ds;
      if (p.kbL[i] > 0.02 && p.kbR[i] > 0.02) bothKerbMetres += ds;
      minHW = Math.min(minHW, p.wid[i]); maxHW = Math.max(maxHW, p.wid[i]);
    }

    // Earthworks against the RAW ground, sampled before the corridor grading.
    let maxCut = 0, sumCut = 0;
    for (let i = 0; i < d.n; i++) {
      const c = Math.abs(d.y[i] - d.raw[i]);
      sumCut += c;
      if (c > maxCut) maxCut = c;
    }

    // Closest approach between points more than 220 m apart along the lap — the
    // self-intersection sniffer. Anything under CELL (48 m) aliases in
    // `project()`; the design floor is 120 m.
    let minApproach = Infinity, approachA = 0, approachB = 0;
    const stride = Math.max(1, Math.round(6 / ds));
    for (let i = 0; i < n; i += stride) {
      for (let j = i + stride; j < n; j += stride) {
        const alongGap = Math.min((j - i) * ds, p.length - (j - i) * ds);
        if (alongGap < 220) continue;
        const d2 = (p.pos[i * 3] - p.pos[j * 3]) ** 2 + (p.pos[i * 3 + 2] - p.pos[j * 3 + 2]) ** 2;
        if (d2 < minApproach) { minApproach = d2; approachA = i * ds; approachB = j * ds; }
      }
    }

    // Half-width at the start grid, which spans s ∈ [−45, 0]. Traffic's
    // `gridSlot` needs ≥ 2.92 m here or cars are placed off the tarmac.
    let gridMinHW = Infinity, gridMaxCurv = 0;
    for (let s = -45; s <= 0; s += 3) {
      const idx = ((Math.round(p.wrap(s) / ds) % n) + n) % n;
      gridMinHW = Math.min(gridMinHW, p.wid[idx]);
      gridMaxCurv = Math.max(gridMaxCurv, Math.abs(p.cur[idx]));
    }

    return {
      circuitId: d.circuitId,
      lengthKm: p.length / 1000,
      frames: n,
      designPoints: d.n,
      closureResidualPreSolve: d.closure,
      closureDet: d.det,
      freeLen0: d.freeLens[0] ?? 0,
      freeLen1: d.freeLens[1] ?? 0,
      freeAdjust0: d.freeAdjust[0],
      freeAdjust1: d.freeAdjust[1],
      seamCurvatureStep: Math.abs(p.cur[0] - p.cur[n - 1]),
      minRadius: minR,
      maxGradePct: maxGrade * 100,
      maxVerticalCurvature: maxKv,
      maxCutFill: maxCut,
      meanCutFill: sumCut / d.n,
      elevationRange: maxY - minY,
      extentX: maxX - minX,
      extentZ: maxZ - minZ,
      boundsMaxAbsX: Math.max(Math.abs(minX), Math.abs(maxX)),
      boundsMaxAbsZ: Math.max(Math.abs(minZ), Math.abs(maxZ)),
      minSelfApproach: Math.sqrt(minApproach),
      selfApproachAtA: approachA,
      selfApproachAtB: approachB,
      maxBankDeg,
      kerbMetres,
      bothSidesKerbMetres: bothKerbMetres,
      minHalfWidth: minHW,
      maxHalfWidth: maxHW,
      gridMinHalfWidth: gridMinHW,
      gridMaxCurvature: gridMaxCurv,
      gradedWith: this.gradedWith,
    };
  }
}

/**
 * Offline layout report — not used by the game, but keeps the authored circuit
 * honest. Returns length, extents, tightest radius, steepest grade, worst
 * vertical curvature, earthworks depth and the closest non-adjacent approach
 * (a self-intersection sniffer). It reports whichever circuit is SELECTED, and
 * additionally estimates the triangle and draw-call budget, which is why it is
 * kept alongside `RoadNetwork.layoutStats()` rather than replaced by it.
 *
 * TWO CAVEATS, both of which have misled a measurement before.
 *
 *  · `closureResidual` is the PRE-SOLVE residual. It is a diagnostic, not a
 *    closure check — a layout whose free straights are near-parallel, or whose
 *    solve lands under the 80 m clamp, reports a small residual and still does
 *    not close. `validateCircuit()` in circuits.ts is the real check.
 *  · This re-runs `designCircuit`, so `maxCutFill` is measured against whatever
 *    `sampleHeight` returns NOW. Called from anywhere the game is already
 *    running, that is terrain the road has itself flattened, and the earthworks
 *    read far shallower than they are. Use `RoadNetwork.layoutStats()` for a
 *    cut/fill number — it measures against the raw profile captured before
 *    `gradeTerrain()` ran.
 */
export function circuitReport(sampleHeight: (x: number, z: number) => number): Record<string, number> {
  const d = designCircuit(sampleHeight);
  const p = new RoadPath(d);
  const n = p.count, ds = p.ds;
  let minR = Infinity, maxGrade = 0, maxKv = 0, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  let maxCut = 0, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const k = Math.abs(p.cur[i]);
    if (k > 1e-6) minR = Math.min(minR, 1 / k);
    maxGrade = Math.max(maxGrade, Math.abs(p.tan[i * 3 + 1]));
    const j = (i + 1) % n;
    maxKv = Math.max(maxKv, Math.abs(p.tan[j * 3 + 1] - p.tan[i * 3 + 1]) / ds);
    const x = p.pos[i * 3], y = p.pos[i * 3 + 1], z = p.pos[i * 3 + 2];
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    maxCut = Math.max(maxCut, Math.abs(y - sampleHeight(x, z)));
  }
  // closest approach between points more than 220 m apart along the lap
  let minApproach = Infinity;
  const stride = Math.max(1, Math.round(6 / ds));
  for (let i = 0; i < n; i += stride) {
    for (let j = i + stride; j < n; j += stride) {
      const alongGap = Math.min((j - i) * ds, p.length - (j - i) * ds);
      if (alongGap < 220) continue;
      const d2 = (p.pos[i * 3] - p.pos[j * 3]) ** 2 + (p.pos[i * 3 + 2] - p.pos[j * 3 + 2]) ** 2;
      if (d2 < minApproach) minApproach = d2;
    }
  }
  // curvature continuity across the seam
  const seam = Math.abs(p.cur[0] - p.cur[n - 1]);

  // banking and kerb coverage
  let maxBankDeg = 0, kerbMetres = 0, arrowMetres = 0, minHW = Infinity, maxHW = 0;
  for (let i = 0; i < n; i++) {
    maxBankDeg = Math.max(maxBankDeg, (Math.abs(p.bnk[i]) * 180) / Math.PI);
    if (p.kbL[i] > 0.02 || p.kbR[i] > 0.02) kerbMetres += ds;
    if (Math.abs(p.mkT[i]) > 0.5) arrowMetres += ds;
    minHW = Math.min(minHW, p.wid[i]); maxHW = Math.max(maxHW, p.wid[i]);
  }

  // tessellation / triangle budget at the 'high' tier
  const nChunks = clamp(Math.round(p.length / CHUNK_LEN), 12, 48);
  const chunkLen = p.length / nChunks;
  let sections = 0;
  for (let c = 0; c < nChunks; c++) {
    let s = c * chunkLen;
    const s1 = (c + 1) * chunkLen;
    sections++;
    while (s < s1 - 1e-6) { s = Math.min(s1, s + stepFor(p, s, TESS.high)); sections++; }
  }
  // 9 across on tarmac + 2 lip + 2 shoulder = 13 verts → 12 quads;
  // verge 7 verts ×2 sides → 6 quads each
  const roadTris = (sections - nChunks) * 12 * 2;
  const vergeTris = (sections - nChunks) * 6 * 2 * 2;
  const kerbTris = (kerbMetres / 4.5) * 3 * 2;

  return {
    triRoad: roadTris,
    triVerge: vergeTris,
    triKerb: kerbTris,
    triTotal: roadTris + vergeTris + kerbTris,
    sections,
    chunks: nChunks,
    drawCalls: nChunks * 2 + Math.min(nChunks, Math.ceil(kerbMetres / chunkLen)),
    maxBankDeg,
    kerbMetres,
    arrowMetres,
    minHalfWidth: minHW,
    maxHalfWidth: maxHW,
    lengthKm: p.length / 1000,
    closureResidual: d.closure,
    freeAdjust0: d.freeAdjust[0],
    freeAdjust1: d.freeAdjust[1],
    minRadius: minR,
    maxGradePct: maxGrade * 100,
    maxVerticalCurvature: maxKv,
    maxCutFill: maxCut,
    extentX: maxX - minX,
    extentZ: maxZ - minZ,
    boundsMaxAbsX: Math.max(Math.abs(minX), Math.abs(maxX)),
    boundsMaxAbsZ: Math.max(Math.abs(minZ), Math.abs(maxZ)),
    elevationRange: maxY - minY,
    minSelfApproach: Math.sqrt(minApproach),
    seamCurvatureStep: seam,
    frames: n,
  };
}
