/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  VehicleModel — the car. Procedural, lofted, no external assets.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * THIS FILE BUILDS EVERY CAR IN THE GAME, not just the hero.
 *
 *   export function buildCarBody(opts: {
 *     lod: 'hero' | 'rival'; profileSeed?: number; paint: ColorRepresentation;
 *   }): { group; wheels; triangles; dispose() }
 *
 * USER BUG 7 — "the 'enemy' car are really awful, nothing like our car or a
 * sports car that I have ever seen." The original brief told the traffic owner to
 * build its own cheap car mesh and NOT to import this file. Three passes of art
 * direction then went into the hero — 21 lofted station profiles, crease rails,
 * real shut lines, modelled lamp assemblies, alloys with a static caliper — while
 * the rivals kept their first-draft blockout at 3,260 triangles, and the rivals
 * are on screen in every start-grid frame. A player does not grade them on a
 * different curve. So the pipeline is now shared: `VehicleModel`'s constructor
 * owns the hero's material pool and calls `buildCarBody({ lod: 'hero' })` for the
 * geometry, and Traffic calls `buildCarBody({ lod: 'rival', profileSeed })`.
 *
 * `profileSeed` perturbs ten station scalars — front and rear overhang, roof
 * height, greenhouse width, beltline, tail taper, nose droop, boot-deck height and
 * both arch flares — inside bounds chosen so every seed is still a designed sports
 * car. Seed 0 is the hero and is bit-identical to what this file produced before
 * the extraction (verified: per-mesh vertex counts and bounding boxes unchanged,
 * and unchanged again after two rival builds, so the module state is restored).
 *
 * MEASURED, tier `high`:
 *   hero    226,214 triangles, 12 geometries, 5 shell + 5 glass + 8 interior +
 *           9 lamp material slots, two spotlights and two point lights
 *   rival    19,022 triangles, 6 geometries, 6 distinct materials (paint, dark,
 *           bright, tail lamp, head lamp, glass) plus 2 wheel materials, of which
 *           only THREE are per-car — paint, and the two lamps Traffic animates.
 *           The other five are one instance for the whole field
 *           (`rivalSharedMaterials`): 7 x 8 = 56 material instances became 26.
 *   seven driver seeds: length 4.21–4.30 m, height 1.22–1.26 m, daylight opening
 *           0.36–0.41 m, arch lip clearing the tyre by 3–13 mm on every corner
 *
 * DESIGN
 *   Front-engine GT. 4.14 m long, 1.92 m across the arches, 1.24 m tall, 2.75 m
 *   wheelbase (the wheelbase, track and wheel radii are dictated by
 *   VehiclePhysics — AXLE_F_Z +1.32 / AXLE_R_Z −1.43, half-track 0.81 / 0.80 —
 *   so the wheels land in the arches without fudging).
 *
 *   Stance is therefore the *body's* job, not the suspension's. Four numbers do
 *   it, all applied to the station table at boot:
 *     NOSE_K     front overhang 0.60 m ≈ 0.88 wheel diameters (wheelbase is
 *                66 % of overall length, which is a GT number);
 *     BEAM_K     waist pulled 5.5 % inboard of the track;
 *     FLARE_F/R  arch flare given back locally over the axles — cut this pass
 *                so the flare lands ~10 mm INSIDE the tyre's widest point
 *                rather than 3 mm outside it, because at 3 mm outside a
 *                straight-on elevation showed no rubber at all;
 *     BELT_DROP  belt rail dropped 58 mm through the cabin. The daylight
 *                opening measured 23 % of overall height against the 32–35 % a
 *                designer draws, which is what made the flank read as a wall
 *                with a canopy tacked on top.
 *   The tyre is now the widest point of the car in both arch regions
 *   (0.961 m half-width rear, 0.945 front); only the mirrors reach further.
 *
 * LOCAL SPACE
 *   The origin is the CoG, which VehiclePhysics places 0.45 m above the contact
 *   patches at static ride height. So ground is y = −0.45, the roof is y = +0.79
 *   and a wheel centre sits at y = (r − 0.45) + (compression − 0.4)·0.18.
 *
 *   HANDEDNESS: forward is +Z and the driver's RIGHT is cross(forward, up) =
 *   −X. It is NOT +X — the contract this model was first built against said it
 *   was, and every handed feature of the car was consequently mirrored (the
 *   driver sat on the right, the cockpit camera looked out of the passenger's
 *   eye, the filler cap was on the wrong quarter and the rim turned against the
 *   front tyres). Anything handed is now placed as an offset along ±RIGHT_X,
 *   which is derived from the cross product itself in the handedness block
 *   below. Do not re-derive it in your head; that is how it went wrong.
 *
 * HOW THE BODY IS BUILT
 *   21 station profiles run nose-to-tail. Each station is described by twelve
 *   scalars (widths and heights of the floor / rocker / shoulder / belt / cant
 *   rails plus panel fullness), from which sixteen 2-D rail points are derived.
 *   Rails are interpolated *along* the car with a non-uniform Catmull-Rom that
 *   supports one-sided ("hard") stations, and *around* the section with a second
 *   non-uniform Catmull-Rom whose crease rails (rocker, shoulder, belt, cant)
 *   use one-sided tangents so those four lines stay razor sharp while every
 *   panel between them keeps continuous curvature. That is what produces the
 *   single unbroken highlight running the length of the shoulder.
 *
 *   The result is a (station × ring) grid. Everything else is a mask over that
 *   grid:
 *     • apertures (windscreen / DLO / rear screen) are polygons in (z, v). Cells
 *       fully inside become glass; cells straddling the boundary are CLIPPED
 *       against the outline (signed distance at the sub-cell corners,
 *       Sutherland–Hodgman across the zero level), so the cut edge is a polyline
 *       lying on the authored curve. They used to be subdivided and each
 *       sub-cell kept or dropped whole, which made every aperture edge a regular
 *       staircase — the "A-pillar sawtooth" three review passes chased;
 *     • wheel arches are circles in (z, y) — same treatment, then covered by a
 *       swept arch liner whose lip hides the cut;
 *     • panel gaps are thin bands in z or v. Extra isoparms are inserted at
 *       exactly ±3.5 mm around each shut line and those vertices are pushed
 *       5.5 mm along the surface normal, so the gap is real recessed geometry
 *       with crisp walls rather than a painted-on line;
 *     • the cabin interior is the same grid offset 30 mm inwards with reversed
 *       winding, which gives door cards, headliner and pillar trims that match
 *       the outer skin exactly. Aperture edges are bridged by a swept seal.
 *   Normals are then computed once over the whole shell with a 38° crease angle,
 *   across material boundaries, so nothing shades discontinuously.
 *
 *   Two shaping passes run on top of the loft, both of them functions the whole
 *   file agrees on rather than local hacks:
 *     • `bonnetCrown` lifts the upper rails into a centre spine and two power
 *       bulges between the cowl and the nose cap, so the front of the car is
 *       not one flat value;
 *     • `fasciaShift` displaces the last 200 mm at each end along z as a
 *       function of (x, y). This is what turns the two flat cap planes into
 *       sculpted fascias — the corners wrap back 90 mm in plan, the bumper
 *       crowns at the grille line and the valance undercuts to the splitter.
 *       The shell grid, `surfPoint` (hence liners, seals, skirts and splitter)
 *       and every lamp / grille / exhaust placement all read the same function,
 *       so nothing detaches. Both bounds clear the wheel arches deliberately:
 *       the arch liners are built from raw loft z and would otherwise poke
 *       through the fender.
 *
 * WHAT IT COSTS
 *   226,214 triangles measured, 62 colour-pass draw calls, two spotlights and two
 *   point lights. Everything scales with ctx.quality.tier: 190,714 unique
 *   triangles at `high`, 126,054 at `medium`, 90,200 at `low`. (245 k before the
 *   aperture clip replaced the subdivided cut: an exact clip does not need a fine
 *   grid to hide its own quantisation, so it removed 21 k triangles rather than
 *   adding any.)
 *
 *   AND, UNTIL THE PERFORMANCE PASS, IT COST THAT AGAIN AND A HALF IN THE SHADOW
 *   PASS. The ablation that opened the pass had hiding the car worth +10 fps —
 *   more than hiding all 312 prop meshes — for one object, and this is why:
 *   the shell, the wing and four wheels all cast, three renders one shadow draw
 *   call PER MATERIAL GROUP exactly as it does in the colour pass, and
 *   CascadedShadows runs four cascades. 26 groups x 4 = 104 shadow draw calls and
 *   680,352 submitted triangles, for a shadow that is a blob with a roof line.
 *   Measured, hero, tier `high`:
 *
 *                       before      after
 *     colour draw calls     62      62 (+1 empty — see `buildShadowProxy`)
 *     shadow draw calls    104       4
 *     shadow triangles 680,352   6,384
 *     shader programs       21      14
 *
 *   The replacement casts the same shadow, measured rather than asserted: both
 *   silhouettes rasterised orthographically along five sun directions give an IoU
 *   of 95.3–98.2 %, with 0.03–0.88 % of the proxy falling outside the old
 *   silhouette (it is an inner hull by construction, so it cannot grow) — well
 *   inside one PCF kernel of a cascade.
 *
 *   The programs are the other half. `customProgramCacheKey` is part of three's
 *   program lookup key, and the two shader patches in this file used to return a
 *   per-material label for identical GLSL — see `KNEE_KEY`. The visible model is
 *   unchanged: no geometry was removed and no material parameter was retuned.
 *
 *   The `rival` LOD is the same pipeline at 19,022 triangles — 8.4 % of the hero —
 *   and it gets there by coarsening the sampling rather than by simplifying the
 *   form. See `buildCarBody` for exactly what it keeps and what it drops.
 *
 * DELIBERATE OMISSION
 *   The glass does not use MeshPhysicalMaterial.transmission. Enabling it makes
 *   three render the entire opaque scene a second time into the transmission
 *   target every frame (renderTransmissionPass), which in a 4 M-triangle world
 *   costs more than the whole car. The glass is alpha-blended instead, with a
 *   real two-shell thickness, ior 1.52, a green attenuation tint and heavy
 *   env-map reflection — which is what shipping racing games actually do.
 *
 *   The catch, and it cost this model a whole review pass: `transparent` +
 *   `opacity` multiplies the ENTIRE outgoing radiance, specular included, so a
 *   0.30-opacity pane can never reflect more than 30 % of what it sees and the
 *   glass had no Fresnel response at all. `patchGlassFresnel` makes the alpha
 *   itself the Fresnel term, so the framebuffer blend evaluates
 *   F·reflection + (1−F)·background — the Fresnel equation, for four
 *   instructions and no second scene pass.
 */
import * as THREE from 'three';
import type { GameContext, IVehicleModel, VehicleTelemetry } from '../core/types';
import { clamp, damp, lerp, smoothstep, TAU } from '../core/types';
import { textures } from '../core/Textures';

// ═══════════════════════════════════════════════════════ handedness
//
// three.js is RIGHT-HANDED with Y up, so with the car's local forward at +Z the
// driver's right is cross(forward, up) = (−1, 0, 0). The contract this model was
// originally built against said "right is +X", which is the NEGATION of that, so
// every inherently handed feature of the car — the driver's seat, the wheel, the
// pedals, the eye point, the fuel filler — was built on the wrong side.
//
// Nothing below re-derives that by hand, because hand-derivation is exactly how
// it went wrong the first time. `RIGHT_AXIS` IS the cross product, evaluated
// once at boot; `RIGHT_X` is its x sign; every handed placement in this file is
// written as an offset along ±RIGHT_X so there is one thing to be wrong about
// and it is checkable numerically. See the HANDEDNESS block at the top of
// src/core/types.ts.
const LOCAL_FORWARD = /*@__PURE__*/ new THREE.Vector3(0, 0, 1);
const LOCAL_UP = /*@__PURE__*/ new THREE.Vector3(0, 1, 0);
/** The driver's right in car-local space: cross(forward, up) = (−1, 0, 0). */
const RIGHT_AXIS = /*@__PURE__*/ new THREE.Vector3().crossVectors(LOCAL_FORWARD, LOCAL_UP);
/** x sign of the driver's RIGHT. −1. */
const RIGHT_X = Math.sign(RIGHT_AXIS.x);
/** x sign of the driver's LEFT. +1. */
const LEFT_X = -RIGHT_X;
/**
 * Left-hand drive: the driver sits on the car's LEFT, 370 mm off centre, with
 * the passenger mirrored. Everything the driver touches — seat, wheel, column,
 * binnacle, instruments, pedals, dead pedal, handbrake — is placed from this,
 * and the cockpit camera's eye point below is placed from it too.
 */
const DRIVER_X = LEFT_X * 0.37;
const PAX_X = RIGHT_X * 0.37;
/**
 * Cockpit-camera eye point, lateral. 45 mm inboard of the seat centre (see the
 * note on `cockpitAnchor`) — inboard means toward the car's centreline, i.e.
 * along the driver's RIGHT.
 */
const COCKPIT_EYE_X = DRIVER_X + RIGHT_X * 0.045;

// ═══════════════════════════════════════════════════════ dimensions

const COG_H = 0.45;
const AXLE_F_Z = 1.32;
const AXLE_R_Z = -1.43;
const HALF_TRACK_F = 0.81;
const HALF_TRACK_R = 0.80;
const WHEEL_R_F = 0.34;
const WHEEL_R_R = 0.35;
const TYRE_W_F = 0.255;
const TYRE_W_R = 0.305;
const SUSP_TRAVEL = 0.18;
const SUSP_STATIC = 0.4;
/** Metres the revolved tread crown stands outside the nominal wheel radius. */
const TREAD_PROUD = 0.0022;
// Arch radius. Was 0.398 / 0.408 — 58 mm of daylight all round the tyre, which
// read as a crescent of black void above the front wheel in every hero frame. A
// designed arch clears the tyre by 35–45 mm, so these are the tyre radius plus
// 42 mm exactly.
const ARCH_R_F = WHEEL_R_F + 0.042;
const ARCH_R_R = WHEEL_R_R + 0.042;
const WHEEL_Y_F = WHEEL_R_F - COG_H;
const WHEEL_Y_R = WHEEL_R_R - COG_H;
/**
 * How far a wheel may visually rise into its arch. The arch is fixed to the
 * body, so the full 108 mm of bump travel would drive the tyre straight through
 * the fender (which is what shot 09 caught). Clamp the *visual* lift to the real
 * clearance minus 8 mm; droop is unconstrained.
 */
const BUMP_LIMIT_F = ARCH_R_F - WHEEL_R_F - 0.008;
const BUMP_LIMIT_R = ARCH_R_R - WHEEL_R_R - 0.008;

/** Steering-box ratio: road-wheel radians → steering-wheel radians. */
const STEER_RATIO = 11.0;

/**
 * Dashboard/console vertical lift (metres) so the dash crown clears the cowl
 * from the raised eye point. MODULE-level because TWO builders must agree on
 * it: `buildCockpit` lifts every dash surface by it, and `buildInstruments`
 * places the emissive dials on the binnacle face. It used to live only inside
 * `buildCockpit`, so the instrument cluster was authored against the UNLIFTED
 * dash and sat 145 mm below the binnacle — buried inside the dash form, which
 * is why every cockpit frame showed "no gauges of any kind".
 */
const DASH_LIFT = 0.145;

// ── stance ──────────────────────────────────────────────────────────────────
//
// Two corrections, both purely visual (the axles, track and wheel radii belong
// to VehiclePhysics and are mirrored here verbatim).
//
// 1. FRONT OVERHANG. The loft used to reach z = +2.221, which is 0.90 m ahead of
//    the front axle — 1.33 wheel diameters, a 1970s land-yacht number. Every
//    station ahead of the axle is pulled back toward it by NOSE_K so the
//    overhang lands at 0.60 m ≈ 0.88 × wheel diameter, with the dash-to-axle
//    shortening by the same amount. Everything downstream (fascia planes, cap
//    rings, splitter, shut lines) is derived from `fzf`, so there is exactly one
//    number to turn.
// 2. TRACK vs BEAM. The tyres used to be swallowed: max half-beam 0.975 against
//    a rear tyre outer edge of 0.9525, so a straight-on elevation showed no
//    rubber at all. The body is pulled in by BEAM_K and the width is given back
//    *locally over the axles* as a real arch flare, so the widest point of the
//    car is the arch lip with the tyre tucked ~10 mm inside it.
const NOSE_K = 0.665;
const fzf = (z: number) => (z > AXLE_F_Z ? AXLE_F_Z + (z - AXLE_F_Z) * NOSE_K : z);

const BEAM_K = 0.945;
const ROCKER_K = 0.920;
/**
 * Metres of outward flare added at the arch lip. Cut back from 0.034 / 0.043:
 * the flare was landing 3 mm *outboard* of the tyre's widest point, so a
 * straight-on rear elevation still showed no rubber. The lip now sits ~10 mm
 * inboard of the sidewall — a near-flush offset — and the tyre reads.
 */
const FLARE_F = 0.020;
const FLARE_R = 0.026;

// ── flank surfacing ─────────────────────────────────────────────────────────
//
// Two continuous character lines, so the side breaks into three tonal bands
// instead of catching one flat value from nose to tail:
//   • the shoulder crease at the hip rail (rail 7), pushed proud with its
//     neighbours undercut, running from the headlamp corner into the haunch;
//   • the lower undercut below the feature line, which catches ground bounce.
/** Metres the shoulder crease stands proud of the fair surface. */
const SHOULDER_PROUD = 0.0055;
function shoulderGain(z: number): number {
  // fades in over the front fender and out past the rear haunch
  return smoothstep(1.90, 1.42, z) * smoothstep(-2.10, -1.72, z);
}

// ── bonnet crown ────────────────────────────────────────────────────────────
//
// The bonnet was a single flat plane from the fascia back to the scuttle. A
// designed clamshell has a centre spine and two power bulges falling away to
// the fender tops; without them the whole front of the car is one value and
// there is nothing for a moving key light to run along.
const CROWN_SPINE = 0.0135;
const CROWN_BULGE = 0.0175;
/** Vertical lift of the bonnet surface at (z, lateral fraction t = x / halfBeam). */
function bonnetCrown(z: number, t: number): number {
  // live between the cowl and the nose cap only
  const zw = smoothstep(0.46, 0.92, z) * smoothstep(1.90, 1.70, z);
  if (zw <= 0) return 0;
  const a = Math.abs(t);
  // centre spine
  const spine = CROWN_SPINE * Math.exp(-(a / 0.30) * (a / 0.30));
  // power bulge peaking two thirds of the way out, dying at the fender top
  const d = (a - 0.66) / 0.30;
  const bulge = CROWN_BULGE * Math.exp(-d * d) * smoothstep(1.02, 0.86, a);
  return zw * (spine + bulge);
}

/**
 * Local wheel-arch flare, metres of outward push at (z, y) on the flank.
 *
 * The two flare magnitudes come in as arguments rather than being read from the
 * module constants, because `profileSeed` varies them per car (see `makeProfile`)
 * and a rival with the hero's arches is one of the seven ways the field used to
 * read as one repainted car. `FLARE_F` / `FLARE_R` remain the hero's values and
 * the defaults, so seed 0 is bit-identical to what this always produced.
 */
function archFlare(z: number, y: number, fF = FLARE_F, fR = FLARE_R): number {
  const f = smoothstep(0.66, 0.14, Math.abs(z - AXLE_F_Z)) * fF;
  const r = smoothstep(0.72, 0.16, Math.abs(z - AXLE_R_Z)) * fR;
  const s = Math.max(f, r);
  if (s <= 0) return 0;
  // Vertical window: nothing at the rocker, peak at the arch lip, gone by the
  // belt — otherwise the flare would bloat the greenhouse.
  const t = (y - 0.215) / 0.31;
  return s * Math.exp(-t * t);
}

// ── shell material slots ────────────────────────────────────────────────────
const MS_PAINT = 0;
const MS_GAP = 1;
const MS_TRIM = 2;
const MS_CARBON = 3;
const MS_BRIGHT = 4;

// ── interior material slots ─────────────────────────────────────────────────
const MI_ALCANTARA = 0;
const MI_LEATHER = 1;
const MI_PLASTIC = 2;
const MI_METAL = 3;
const MI_CARBON = 4;
const MI_BELT = 5;
/** Powder-coated cage tube — chrome tubes read as unlit white wireframe. */
const MI_CAGE = 6;
/**
 * Roof liner / cabin tub. Its own slot as of pass 04: "the headliner, the
 * A-pillar and the dash top are all the same material with the same roughness"
 * was a fair hit, and the liner is the one interior surface that is never in
 * direct light, so it is also the one that most needs a lifted albedo before it
 * stops reading as a hole in the frame.
 */
const MI_LINER = 7;

// ── wheel material slots ────────────────────────────────────────────────────
const MW_ALLOY = 0;
const MW_TYRE = 1;
const MW_DISC = 2;
const MW_HUB = 3;
/** Dark anodised rim barrel — without it the wheel is a bright dish with no depth. */
const MW_BARREL = 4;
/**
 * Smooth sidewall rubber — its OWN slot, map-free. The tyre texture is tread
 * blocks over its entire 0..1 v range, and the single-revolve tyre mapped the
 * sidewall into v 0.88..1.42 / 0.12..−0.42, which RepeatWrapping folded straight
 * back into the tread pattern: knobby blocks all over the sidewall face, read
 * three times as "off-road donuts". A real sidewall is smooth carbon-black
 * rubber; the moulded rib and the modelled shoulders carry the silhouette.
 */
const MW_WALL = 5;

// ── lamp material slots ─────────────────────────────────────────────────────
const ML_HOUSING = 0;
const ML_REFLECTOR = 1;
const ML_LENS = 2;
const ML_LED = 3;
const ML_TAIL = 4;
const ML_TAIL_LENS = 5;
const ML_REVERSE = 6;
const ML_BEZEL = 7;
/** Tail reflector — a fluted red-tinted cup, NOT the headlamp's mirror. */
const ML_TAIL_REFL = 8;
/**
 * Headlamp OUTER cover pane — same glass as ML_LENS by day, but it never goes
 * emissive. The night frame used to drive the whole cover quad at
 * emissiveIntensity 1.6, which is exactly the "giant flat glowing quad" read:
 * a real lamp glows from the projector elements behind a clear cover, so the
 * emissive night state now lives on the projector lenses and LED ring only.
 */
const ML_COVER = 9;

// ═══════════════════════════════════════════════════════ tiny helpers

const DEG = Math.PI / 180;

function hermite(p0: number, p1: number, m0: number, m1: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1
  );
}

/** Sorted insert-if-absent into a numeric list. */
function pushUnique(list: number[], v: number, eps = 1e-6): void {
  for (let i = 0; i < list.length; i++) if (Math.abs(list[i] - v) < eps) return;
  list.push(v);
}

/** Rough metres per unit v, for isotropic distances in aperture (z, v) space. */
const V_METRES = 2.6;

/**
 * Closest point on an aperture outline to (z, va), in the isotropic
 * (z, v·V_METRES) metric. Writes the point as (z, v) into `out` and returns the
 * distance in metres.
 *
 * Segments with BOTH endpoints at v ≥ 1 are skipped: those are the artificial
 * closing edges of the windscreen and rear-screen polygons (the v = 1.06 lids),
 * which are not cut edges — they exist only to make `pointInPoly` close over the
 * roof centreline.
 */
function polyClosest(poly: number[], z: number, va: number, out: number[]): number {
  const n = poly.length >> 1;
  let best = Infinity;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const z0 = poly[j * 2];
    const v0 = poly[j * 2 + 1];
    const z1 = poly[i * 2];
    const v1 = poly[i * 2 + 1];
    if (v0 >= 0.999 && v1 >= 0.999) continue;
    const dz = z1 - z0;
    const dv = (v1 - v0) * V_METRES;
    const l2 = dz * dz + dv * dv;
    let t = l2 > 1e-12 ? ((z - z0) * dz + (va - v0) * V_METRES * dv) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const cz = z0 + dz * t;
    const cv = v0 + (v1 - v0) * t;
    const ez = z - cz;
    const ev = (va - cv) * V_METRES;
    const d2 = ez * ez + ev * ev;
    if (d2 < best) {
      best = d2;
      out[0] = cz;
      out[1] = cv;
    }
  }
  return Math.sqrt(best);
}

function pointInPoly(poly: number[], x: number, y: number): boolean {
  let inside = false;
  const n = poly.length >> 1;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[i * 2];
    const yi = poly[i * 2 + 1];
    const xj = poly[j * 2];
    const yj = poly[j * 2 + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ═══════════════════════════════════════════════════════ Surf
//
// A dumb triangle sink with per-triangle material ids. `build()` welds by
// position, computes normals with a crease angle, then emits ONE non-indexed
// BufferGeometry with sorted material groups. Doing normals globally (rather
// than per material) is what keeps shading continuous where paint meets carbon.

type Pt = readonly number[]; // [x, y, z, u, v]

class Surf {
  readonly pos: number[] = [];
  readonly uv: number[] = [];
  readonly mat: number[] = [];
  flip = false;
  /**
   * Optional material-slot collapse, applied on the way in.
   *
   * A multi-material mesh costs one draw call per material GROUP, so the rival LOD
   * folds the hero's five shell slots (paint / gap / trim / carbon / bright) down
   * to three by writing a remap here rather than by editing the ~40 call sites that
   * pass a slot id. Every geometry function stays authored against the hero's slots
   * and stays readable; the collapse is one table in one place.
   */
  remap: number[] | null = null;

  tri(a: Pt, b: Pt, c: Pt, m: number): void {
    if (this.flip) {
      const t = b;
      b = c;
      c = t;
    }
    this.pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    this.uv.push(a[3], a[4], b[3], b[4], c[3], c[4]);
    this.mat.push(this.remap ? this.remap[m] : m);
  }

  /** Quad a→b→c→d, wound so that (b−a)×(c−a) is the outward normal. */
  quad(a: Pt, b: Pt, c: Pt, d: Pt, m: number): void {
    // split along the shorter diagonal so thin quads stay well-shaped
    const d1 =
      (a[0] - c[0]) * (a[0] - c[0]) + (a[1] - c[1]) * (a[1] - c[1]) + (a[2] - c[2]) * (a[2] - c[2]);
    const d2 =
      (b[0] - d[0]) * (b[0] - d[0]) + (b[1] - d[1]) * (b[1] - d[1]) + (b[2] - d[2]) * (b[2] - d[2]);
    if (d1 <= d2) {
      this.tri(a, b, c, m);
      this.tri(a, c, d, m);
    } else {
      this.tri(a, b, d, m);
      this.tri(b, c, d, m);
    }
  }

  /** Quad taken straight out of a packed grid (P: xyz, U: uv). */
  gquad(P: Float32Array, U: Float32Array, ia: number, ib: number, ic: number, id: number, m: number): void {
    _pa[0] = P[ia * 3]; _pa[1] = P[ia * 3 + 1]; _pa[2] = P[ia * 3 + 2]; _pa[3] = U[ia * 2]; _pa[4] = U[ia * 2 + 1];
    _pb[0] = P[ib * 3]; _pb[1] = P[ib * 3 + 1]; _pb[2] = P[ib * 3 + 2]; _pb[3] = U[ib * 2]; _pb[4] = U[ib * 2 + 1];
    _pc[0] = P[ic * 3]; _pc[1] = P[ic * 3 + 1]; _pc[2] = P[ic * 3 + 2]; _pc[3] = U[ic * 2]; _pc[4] = U[ic * 2 + 1];
    _pd[0] = P[id * 3]; _pd[1] = P[id * 3 + 1]; _pd[2] = P[id * 3 + 2]; _pd[3] = U[id * 2]; _pd[4] = U[id * 2 + 1];
    this.quad(_pa, _pb, _pc, _pd, m);
  }

  get triangles(): number {
    return this.mat.length;
  }

  build(creaseDeg = 38): { geometry: THREE.BufferGeometry; order: number[] } {
    const n = this.mat.length;
    const src = this.pos;
    const cosC = Math.cos(creaseDeg * DEG);

    // face normals (unnormalised = area-weighted)
    const fn = new Float32Array(n * 3);
    for (let f = 0; f < n; f++) {
      const o = f * 9;
      const ax = src[o], ay = src[o + 1], az = src[o + 2];
      const bx = src[o + 3] - ax, by = src[o + 4] - ay, bz = src[o + 5] - az;
      const cx = src[o + 6] - ax, cy = src[o + 7] - ay, cz = src[o + 8] - az;
      fn[f * 3] = by * cz - bz * cy;
      fn[f * 3 + 1] = bz * cx - bx * cz;
      fn[f * 3 + 2] = bx * cy - by * cx;
    }

    // weld corners by quantised position
    const buckets = new Map<number, number[]>();
    const Q = 5000; // 0.2 mm
    for (let k = 0; k < n * 3; k++) {
      const o = k * 3;
      const ix = Math.round(src[o] * Q);
      const iy = Math.round(src[o + 1] * Q);
      const iz = Math.round(src[o + 2] * Q);
      const key = (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791);
      let b = buckets.get(key);
      if (b === undefined) buckets.set(key, (b = []));
      b.push(k);
    }

    const nrm = new Float32Array(n * 9);
    const EPS = 1e-4;
    for (const b of buckets.values()) {
      for (let i = 0; i < b.length; i++) {
        const k = b[i];
        const f = (k / 3) | 0;
        let nx = fn[f * 3], ny = fn[f * 3 + 1], nz = fn[f * 3 + 2];
        const ln = Math.hypot(nx, ny, nz) || 1;
        const ux = nx / ln, uy = ny / ln, uz = nz / ln;
        let sx = nx, sy = ny, sz = nz;
        const px = src[k * 3], py = src[k * 3 + 1], pz = src[k * 3 + 2];
        for (let j = 0; j < b.length; j++) {
          if (j === i) continue;
          const k2 = b[j];
          if (
            Math.abs(src[k2 * 3] - px) > EPS ||
            Math.abs(src[k2 * 3 + 1] - py) > EPS ||
            Math.abs(src[k2 * 3 + 2] - pz) > EPS
          )
            continue;
          const g = (k2 / 3) | 0;
          const gx = fn[g * 3], gy = fn[g * 3 + 1], gz = fn[g * 3 + 2];
          const lg = Math.hypot(gx, gy, gz) || 1;
          if ((gx * ux + gy * uy + gz * uz) / lg < cosC) continue;
          sx += gx; sy += gy; sz += gz;
        }
        const ls = Math.hypot(sx, sy, sz) || 1;
        nrm[k * 3] = sx / ls;
        nrm[k * 3 + 1] = sy / ls;
        nrm[k * 3 + 2] = sz / ls;
      }
    }

    // sort triangles by material → groups
    const order: number[] = [];
    for (let f = 0; f < n; f++) pushUnique(order, this.mat[f], 0.5);
    order.sort((a, b) => a - b);

    const P = new Float32Array(n * 9);
    const N = new Float32Array(n * 9);
    const U = new Float32Array(n * 6);
    const geometry = new THREE.BufferGeometry();
    let w = 0;
    for (let gi = 0; gi < order.length; gi++) {
      const m = order[gi];
      const start = w * 3;
      for (let f = 0; f < n; f++) {
        if (this.mat[f] !== m) continue;
        for (let c = 0; c < 9; c++) {
          P[w * 9 + c] = src[f * 9 + c];
          N[w * 9 + c] = nrm[f * 9 + c];
        }
        for (let c = 0; c < 6; c++) U[w * 6 + c] = this.uv[f * 6 + c];
        w++;
      }
      geometry.addGroup(start, w * 3 - start, gi);
    }
    geometry.setAttribute('position', new THREE.BufferAttribute(P, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(N, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(U, 2));
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
    return { geometry, order };
  }
}

const _pa: number[] = [0, 0, 0, 0, 0];
const _pb: number[] = [0, 0, 0, 0, 0];
const _pc: number[] = [0, 0, 0, 0, 0];
const _pd: number[] = [0, 0, 0, 0, 0];

// ═══════════════════════════════════════════════════════ station profiles
//
// Twelve controlling scalars per station. `hard` makes the longitudinal spline
// use one-sided tangents there, which is how the cowl / header / deck junctions
// stay crisp instead of being rounded away by the interpolation.

interface Station {
  z: number;
  yBot: number; wBot: number;
  yRock: number; wRock: number;
  yHip: number; wHip: number;
  yBelt: number; wBelt: number;
  yCant: number; wCant: number;
  yTop: number;
  /** Panel fullness (metres of outward bow) for lower flank / haunch / upper. */
  bLo: number; bMid: number; bUp: number;
  hard?: boolean;
}

/**
 * THE RAW STATION TABLE — never consumed directly.
 *
 * `makeProfile` copies it, applies the stance corrections and (for a rival) the
 * seed perturbation, and returns a self-contained `Profile`. The module used to
 * mutate this array in place at load, which made exactly one car possible; the
 * table is now immutable and every car is a Profile derived from it.
 */
/* eslint-disable */
const STATIONS_RAW: readonly Station[] = [
  { z: -2.221, yBot: -0.272, wBot: 0.40,  yRock: -0.268, wRock: 0.575, yHip: 0.190, wHip: 0.885, yBelt: 0.392, wBelt: 0.836, yCant: 0.442, wCant: 0.505, yTop: 0.446, bLo: 0.012, bMid: 0.006, bUp: 0.004, hard: true },
  { z: -2.120, yBot: -0.290, wBot: 0.46,  yRock: -0.286, wRock: 0.640, yHip: 0.202, wHip: 0.918, yBelt: 0.408, wBelt: 0.868, yCant: 0.460, wCant: 0.532, yTop: 0.464, bLo: 0.014, bMid: 0.007, bUp: 0.005 },
  { z: -1.980, yBot: -0.303, wBot: 0.50,  yRock: -0.298, wRock: 0.695, yHip: 0.232, wHip: 0.940, yBelt: 0.432, wBelt: 0.890, yCant: 0.483, wCant: 0.554, yTop: 0.488, bLo: 0.016, bMid: 0.008, bUp: 0.006 },
  { z: -1.800, yBot: -0.316, wBot: 0.53,  yRock: -0.310, wRock: 0.732, yHip: 0.266, wHip: 0.958, yBelt: 0.462, wBelt: 0.906, yCant: 0.508, wCant: 0.570, yTop: 0.514, bLo: 0.018, bMid: 0.009, bUp: 0.007 },
  { z: -1.600, yBot: -0.326, wBot: 0.55,  yRock: -0.318, wRock: 0.750, yHip: 0.298, wHip: 0.968, yBelt: 0.486, wBelt: 0.914, yCant: 0.552, wCant: 0.578, yTop: 0.560, bLo: 0.020, bMid: 0.010, bUp: 0.008, hard: true },
  { z: -1.430, yBot: -0.334, wBot: 0.555, yRock: -0.320, wRock: 0.762, yHip: 0.318, wHip: 0.975, yBelt: 0.498, wBelt: 0.916, yCant: 0.606, wCant: 0.588, yTop: 0.628, bLo: 0.022, bMid: 0.011, bUp: 0.010 },
  { z: -1.230, yBot: -0.335, wBot: 0.555, yRock: -0.316, wRock: 0.762, yHip: 0.313, wHip: 0.972, yBelt: 0.493, wBelt: 0.908, yCant: 0.668, wCant: 0.594, yTop: 0.694, bLo: 0.021, bMid: 0.011, bUp: 0.012 },
  { z: -1.050, yBot: -0.335, wBot: 0.555, yRock: -0.310, wRock: 0.757, yHip: 0.298, wHip: 0.962, yBelt: 0.480, wBelt: 0.894, yCant: 0.708, wCant: 0.590, yTop: 0.742, bLo: 0.020, bMid: 0.010, bUp: 0.013 },
  { z: -0.820, yBot: -0.335, wBot: 0.555, yRock: -0.306, wRock: 0.750, yHip: 0.281, wHip: 0.950, yBelt: 0.462, wBelt: 0.876, yCant: 0.738, wCant: 0.582, yTop: 0.770, bLo: 0.019, bMid: 0.010, bUp: 0.013 },
  { z: -0.560, yBot: -0.334, wBot: 0.555, yRock: -0.303, wRock: 0.744, yHip: 0.266, wHip: 0.940, yBelt: 0.448, wBelt: 0.861, yCant: 0.748, wCant: 0.578, yTop: 0.784, bLo: 0.018, bMid: 0.009, bUp: 0.013 },
  { z: -0.350, yBot: -0.333, wBot: 0.555, yRock: -0.303, wRock: 0.741, yHip: 0.257, wHip: 0.935, yBelt: 0.435, wBelt: 0.854, yCant: 0.742, wCant: 0.560, yTop: 0.778, bLo: 0.018, bMid: 0.009, bUp: 0.012, hard: true },
  { z: -0.060, yBot: -0.333, wBot: 0.555, yRock: -0.303, wRock: 0.741, yHip: 0.251, wHip: 0.934, yBelt: 0.425, wBelt: 0.853, yCant: 0.700, wCant: 0.600, yTop: 0.736, bLo: 0.018, bMid: 0.009, bUp: 0.010 },
  { z:  0.180, yBot: -0.333, wBot: 0.555, yRock: -0.304, wRock: 0.744, yHip: 0.249, wHip: 0.937, yBelt: 0.418, wBelt: 0.857, yCant: 0.630, wCant: 0.632, yTop: 0.664, bLo: 0.018, bMid: 0.009, bUp: 0.008 },
  { z:  0.380, yBot: -0.332, wBot: 0.555, yRock: -0.305, wRock: 0.748, yHip: 0.251, wHip: 0.942, yBelt: 0.410, wBelt: 0.864, yCant: 0.390, wCant: 0.670, yTop: 0.384, bLo: 0.018, bMid: 0.010, bUp: 0.006, hard: true },
  { z:  0.660, yBot: -0.330, wBot: 0.550, yRock: -0.307, wRock: 0.753, yHip: 0.257, wHip: 0.949, yBelt: 0.404, wBelt: 0.872, yCant: 0.388, wCant: 0.672, yTop: 0.380, bLo: 0.018, bMid: 0.010, bUp: 0.006 },
  { z:  0.950, yBot: -0.329, wBot: 0.545, yRock: -0.309, wRock: 0.759, yHip: 0.270, wHip: 0.962, yBelt: 0.396, wBelt: 0.884, yCant: 0.380, wCant: 0.664, yTop: 0.372, bLo: 0.018, bMid: 0.010, bUp: 0.006 },
  { z:  1.320, yBot: -0.335, wBot: 0.535, yRock: -0.311, wRock: 0.764, yHip: 0.286, wHip: 0.968, yBelt: 0.382, wBelt: 0.888, yCant: 0.366, wCant: 0.648, yTop: 0.358, bLo: 0.019, bMid: 0.010, bUp: 0.006 },
  { z:  1.650, yBot: -0.339, wBot: 0.518, yRock: -0.314, wRock: 0.755, yHip: 0.276, wHip: 0.956, yBelt: 0.360, wBelt: 0.874, yCant: 0.346, wCant: 0.622, yTop: 0.338, bLo: 0.018, bMid: 0.010, bUp: 0.006 },
  { z:  1.900, yBot: -0.347, wBot: 0.485, yRock: -0.321, wRock: 0.730, yHip: 0.250, wHip: 0.940, yBelt: 0.330, wBelt: 0.850, yCant: 0.316, wCant: 0.585, yTop: 0.305, bLo: 0.017, bMid: 0.010, bUp: 0.006 },
  { z:  2.120, yBot: -0.358, wBot: 0.430, yRock: -0.334, wRock: 0.685, yHip: 0.212, wHip: 0.925, yBelt: 0.292, wBelt: 0.808, yCant: 0.276, wCant: 0.540, yTop: 0.262, bLo: 0.015, bMid: 0.009, bUp: 0.005 },
  { z:  2.221, yBot: -0.366, wBot: 0.360, yRock: -0.348, wRock: 0.615, yHip: 0.160, wHip: 0.900, yBelt: 0.240, wBelt: 0.760, yCant: 0.222, wCant: 0.480, yTop: 0.205, bLo: 0.012, bMid: 0.008, bUp: 0.004, hard: true },
];
/* eslint-enable */

/**
 * Beltline drop, metres, as a function of station z.
 *
 * The flank was a wall: the daylight opening measured barely 23 % of overall
 * height against the 32–35 % a designer would draw, so the greenhouse read as a
 * canopy tacked onto a slab rather than as part of the body. Dropping the belt
 * rail through the cabin (and tapering it out at both ends so the cowl and the
 * boot shut lines do not move) opens the glass to ~33 % without touching the
 * roof, the wheelbase or the overall height.
 */
const BELT_DROP = 0.058;
function beltDrop(z: number): number {
  return BELT_DROP * smoothstep(1.28, 0.72, z) * smoothstep(-2.02, -1.62, z);
}

const NS = STATIONS_RAW.length;
const NR = 16; // rails per half-section
/** Rail v coordinates. Creases at 3 (rocker), 7 (shoulder), 9 (belt), 12 (cant). */
const RAIL_V = [0, 0.115, 0.235, 0.33, 0.405, 0.48, 0.552, 0.618, 0.69, 0.758, 0.822, 0.878, 0.925, 0.958, 0.982, 1.0];
const RAIL_CREASE = [false, false, false, true, false, true, false, true, false, true, false, false, true, false, false, false];

function bow(ax: number, ay: number, bx: number, by: number, t: number, amp: number, out: number[]): void {
  const px = ax + (bx - ax) * t;
  const py = ay + (by - ay) * t;
  const dx = bx - ax, dy = by - ay;
  const l = Math.hypot(dx, dy) || 1;
  // outward normal for a section traced bottom→top on the +x side
  const nx = dy / l, ny = -dx / l;
  const k = amp * Math.sin(Math.PI * t);
  out[0] = px + nx * k;
  out[1] = py + ny * k;
}

// ═══════════════════════════════════════════════════════ profiles
//
// A PROFILE is one car's hardpoints: the restanced station table, the rail grid
// derived from it, the longitudinal tangents, and the handful of scalars every
// other function in this file needs to know about the nose and tail (`zNose`,
// `zTail`, the fascia datum planes and the fascia's vertical shift).
//
// It exists because of USER BUG 7. This pipeline used to mutate one module-level
// station table at load and there was therefore exactly one car in the game; the
// rivals got a separate hand-rolled blockout, three art passes went into the hero
// alone, and the field ended up looking like placeholder next to it. Every car —
// hero and rival — is now a Profile, and `profileSeed` perturbs eight station
// scalars so seven rivals are seven DESIGNED cars rather than seven repaints.
//
// Seed 0 is the hero and is bit-identical to what this file produced before the
// extraction: every perturbation is guarded on `!== neutral`, so no seed-0 build
// evaluates a single extra floating-point operation. Verified by comparing rail
// hashes and per-mesh vertex counts and bounding boxes before/after.

interface Profile {
  /** Restanced (and, for a rival, perturbed) stations. */
  st: Station[];
  /** Rail (x,y) for every station: [station*NR + rail]*2. */
  rails: Float64Array;
  tanIn: Float64Array;
  tanOut: Float64Array;
  zNose: number;
  zTail: number;
  /** Nominal front / rear fascia planes — the datum for every fascia detail. */
  faceF: number;
  faceR: number;
  /**
   * Metres the front / rear fascia has been shifted vertically by the seed. The
   * lamp, grille and exhaust openings are authored in absolute (x, y) against the
   * fascia, so they have to track it or the seed would slide them off the panel.
   */
  noseDY: number;
  tailDY: number;
  /** Rear plan-taper scale at the tail — sizes a rival's rear lamp mass. */
  tailW: number;
  seed: number;
}

/** Deterministic, well-mixed [0,1) from (seed, salt). No Math.random anywhere. */
function hash01(seed: number, salt: number): number {
  let h = (Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(salt + 0x2f9c, 0x85ebca6b)) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x2545f491) | 0;
  h = (h ^ (h >>> 13)) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x27d4eb2f) | 0;
  return ((h >>> 8) & 0xffff) / 0x10000;
}
/** Symmetric [−1, 1) from (seed, salt). */
const hashSym = (seed: number, salt: number) => hash01(seed, salt) * 2 - 1;

/**
 * The eight perturbed scalars, with their bounds.
 *
 * Bounds are the point of this function. Every one of them is chosen so that the
 * WORST seed still reads as a designed sports car and still clears the things it
 * could otherwise collide with:
 *   • `overF` / `overR` move Z_NOSE / Z_TAIL, and everything on the fascias is
 *     placed through `faceZF` / `faceZR`, which track them. Bounded so the
 *     overhangs stay between 0.55 m and 0.65 m (front) / 0.74 m and 0.84 m (rear)
 *     — a GT range — and so both stay clear of `SHAPE_F_Z0` / `SHAPE_R_Z0` and of
 *     the wheel arches, which the fascia sculpt must never reach.
 *   • `roof` / `cabinW` / `belt` reshape the greenhouse only, inside a window
 *     that tapers to zero at the cowl and the boot shut, so the bonnet and deck
 *     do not move. The apertures are authored in v, not y, so the glass follows
 *     the roof automatically.
 *   • `tail` is applied only AFT of the rear arch (z ≤ −1.85) so it cannot narrow
 *     the body over the rear tyre, and the rival's rear lamp is scaled by it.
 *   • `nose` shifts the front upper section vertically and carries `noseDY` so the
 *     lamp and grille apertures move with the panel they are cut into.
 *   • `flareF` / `flareR` vary the arch lip. The tyre is fixed, so this is bounded
 *     at ×0.6 / ×1.5 — below 0.6 the sidewall would stand proud of the lip, which
 *     is the "black slabs outside the bodywork" finding.
 */
interface Jitter {
  overF: number; overR: number; roof: number; cabinW: number;
  belt: number; tail: number; nose: number; deck: number;
  flareF: number; flareR: number;
}
const JITTER_NEUTRAL: Jitter = {
  overF: 1, overR: 1, roof: 0, cabinW: 1, belt: 0, tail: 1, nose: 0, deck: 0,
  flareF: FLARE_F, flareR: FLARE_R,
};
function jitterFor(seed: number): Jitter {
  if (!seed) return JITTER_NEUTRAL;
  const s = (salt: number, amp: number) => hashSym(seed, salt) * amp;
  return {
    overF: 1 + s(1, 0.085),
    overR: 1 + s(2, 0.058),
    roof: s(3, 0.024),
    cabinW: 1 + s(4, 0.035),
    belt: s(5, 0.016),
    tail: 1 + s(6, 0.0225) + 0.0075,   // [0.985, 1.030] — see the note above
    nose: s(7, 0.018),
    deck: s(10, 0.014),
    // ONE-SIDED, UPWARD ONLY, and measured. The hero's arch lip is the widest part
    // of the car and it clears the tyre's widest point by 3.5 mm at the front and
    // 2.0 mm at the rear — there is no room underneath. A symmetric ±45 % jitter
    // put the lip up to 11 mm (front) and 18 mm (rear) INSIDE the sidewall on real
    // driver seeds, which is precisely the "rear tyres protrude as black slabs
    // outside the bodywork" finding the hero already had to fix. So a rival's
    // arches are never narrower than the hero's, only up to ~60 % wider, and the
    // small floor covers the ~1 mm the rival's coarser arch-ring sampling loses.
    flareF: FLARE_F * (1.05 + hash01(seed, 8) * 0.55),
    flareR: FLARE_R * (1.10 + hash01(seed, 9) * 0.45),
  };
}

/** Greenhouse window — 1 through the cabin, 0 at the cowl and the boot shut. */
const wCabin = (z: number) => smoothstep(1.05, 0.42, z) * smoothstep(-1.95, -1.45, z);
/** Tail window — 0 forward of the rear arch, 1 at the tail. */
const wTail = (z: number) => smoothstep(-1.85, -2.12, z);
/** Nose window — 0 behind the bonnet's midpoint, 1 at the nose. */
const wNose = (z: number) => smoothstep(0.95, 1.86, z);
/** Boot-deck window — 0 under the roof, 1 at the tail. Sets the backlight angle. */
const wDeck = (z: number) => smoothstep(-1.05, -1.88, z);

function makeProfile(seed: number): Profile {
  const J = jitterFor(seed);
  // ── restance: the corrections that used to mutate the module table ─────────
  const st: Station[] = [];
  for (const R of STATIONS_RAW) {
    const S: Station = { ...R };
    S.z = fzf(S.z);
    if (J.overF !== 1 && S.z > AXLE_F_Z) S.z = AXLE_F_Z + (S.z - AXLE_F_Z) * J.overF;
    if (J.overR !== 1 && S.z < AXLE_R_Z) S.z = AXLE_R_Z + (S.z - AXLE_R_Z) * J.overR;
    S.wRock *= ROCKER_K;
    S.wHip *= BEAM_K;
    S.wBelt *= BEAM_K;
    S.wBot *= ROCKER_K;
    const bd = beltDrop(S.z);
    S.yBelt -= bd;
    // the hip follows a third of the way so the flank keeps its section
    S.yHip -= bd * 0.34;
    st.push(S);
  }
  // Nose taper in plan. The front fascia was only 10 % narrower than the front
  // track, which is what made the nose read as the square end of a crate. A GT
  // noses in 15–20 %; the last two stations are pulled to 18 %.
  const n = st.length;
  for (let i = n - 2; i < n; i++) {
    const S = st[i];
    const k = i === n - 1 ? 0.905 : 0.955;
    S.wHip *= k;
    S.wBelt *= k;
    S.wRock *= k;
    S.wBot *= k;
    S.wCant *= k;
  }
  // ── seed perturbation, applied after the stance so the two never fight ────
  if (seed) {
    for (const S of st) {
      const wc = wCabin(S.z);
      const wt = wTail(S.z);
      const wn = wNose(S.z);
      if (J.roof !== 0 && wc > 0) {
        S.yTop += J.roof * wc;
        S.yCant += J.roof * 0.80 * wc;
      }
      if (J.cabinW !== 1 && wc > 0) S.wCant *= 1 + (J.cabinW - 1) * wc;
      if (J.belt !== 0 && wc > 0) {
        S.yBelt -= J.belt * wc;
        S.yHip -= J.belt * 0.34 * wc;
      }
      if (J.tail !== 1 && wt > 0) {
        const k = 1 + (J.tail - 1) * wt;
        S.wHip *= k;
        S.wBelt *= k;
        S.wCant *= k;
      }
      if (J.nose !== 0 && wn > 0) {
        S.yTop += J.nose * wn;
        S.yCant += J.nose * 0.90 * wn;
        S.yBelt += J.nose * 0.45 * wn;
      }
      if (J.deck !== 0) {
        const wd = wDeck(S.z);
        if (wd > 0) {
          S.yTop += J.deck * wd;
          S.yCant += J.deck * 0.90 * wd;
          S.yBelt += J.deck * 0.45 * wd;
        }
      }
    }
  }
  const rails = new Float64Array(NS * NR * 2);
  buildRails(st, rails, J.flareF, J.flareR);
  const tanIn = new Float64Array(NS * NR * 2);
  const tanOut = new Float64Array(NS * NR * 2);
  buildTangents(st, rails, tanIn, tanOut);
  const zNose = st[NS - 1].z;
  const zTail = st[0].z;
  return {
    st, rails, tanIn, tanOut,
    zNose, zTail,
    faceF: zNose + 0.0285,
    faceR: zTail - 0.0285,
    noseDY: J.nose * wNose(zNose),
    tailDY: J.deck * wDeck(zTail),
    tailW: 1 + (J.tail - 1) * wTail(zTail),
    seed,
  };
}

function buildRails(STATIONS: Station[], RAILS: Float64Array, flareF: number, flareR: number): void {
  const t: number[] = [0, 0];
  for (let s = 0; s < NS; s++) {
    const S = STATIONS[s];
    const o = s * NR * 2;
    const put = (r: number, x: number, y: number) => {
      // The centreline rails must stay on x = 0 or the mirrored halves pick up a
      // phantom ridge down the roof and floor.
      RAILS[o + r * 2] = r === 0 || r === NR - 1 ? x : x + archFlare(S.z, y, flareF, flareR);
      RAILS[o + r * 2 + 1] = y;
    };
    // Shoulder crease. The hip rail is pushed proud and rails 6 and 8 undercut,
    // so the flank carries a continuous specular break from the headlamp corner
    // into the rear haunch instead of one featureless bulge.
    const sg = shoulderGain(S.z) * SHOULDER_PROUD;
    put(0, 0, S.yBot);
    put(1, S.wBot * 0.45, S.yBot - 0.003);
    put(2, S.wBot * 0.88, S.yBot - 0.004);
    put(3, S.wRock, S.yRock);
    // Rails 4–6 span the lower flank. Rail 5 is pushed proud and its neighbours
    // undercut, which turns a smooth panel into a real feature line running the
    // length of the car — a specular break, not a shading break. Rail 4 is
    // undercut harder than before: that is the lower character line, and it is
    // what catches the warm ground bounce under a low sun.
    bow(S.wRock, S.yRock, S.wHip, S.yHip, 0.3, S.bLo, t); put(4, t[0] - 0.0092, t[1]);
    bow(S.wRock, S.yRock, S.wHip, S.yHip, 0.58, S.bLo, t); put(5, t[0] + 0.011, t[1]);
    bow(S.wRock, S.yRock, S.wHip, S.yHip, 0.82, S.bLo, t); put(6, t[0] - 0.004 - sg * 0.55, t[1]);
    put(7, S.wHip + sg, S.yHip);
    bow(S.wHip, S.yHip, S.wBelt, S.yBelt, 0.5, S.bMid, t); put(8, t[0] - sg * 0.45, t[1]);
    put(9, S.wBelt, S.yBelt);
    bow(S.wBelt, S.yBelt, S.wCant, S.yCant, 0.34, S.bUp, t); put(10, t[0], t[1]);
    bow(S.wBelt, S.yBelt, S.wCant, S.yCant, 0.7, S.bUp, t); put(11, t[0], t[1]);
    put(12, S.wCant, S.yCant);
    put(13, S.wCant * 0.72, S.yTop - (S.yTop - S.yCant) * 0.42);
    put(14, S.wCant * 0.38, S.yTop - (S.yTop - S.yCant) * 0.13);
    put(15, 0, S.yTop);

    // Bonnet crown: spine + two power bulges, applied to the upper rails only,
    // measured against the local half-beam so the bulges track the fender tops.
    const beam = S.wCant > 1e-4 ? S.wCant : 1;
    for (let r = 12; r < NR; r++) {
      const x = RAILS[o + r * 2];
      RAILS[o + r * 2 + 1] += bonnetCrown(S.z, x / beam);
    }
    // rails 10/11 pick up a fraction so the crown does not end in a step
    for (let r = 10; r <= 11; r++) {
      const x = RAILS[o + r * 2];
      RAILS[o + r * 2 + 1] += bonnetCrown(S.z, x / beam) * 0.35;
    }
  }
}

/** Longitudinal tangents (per rail, per station, in/out). */
function buildTangents(
  STATIONS: Station[], RAILS: Float64Array, TAN_IN: Float64Array, TAN_OUT: Float64Array,
): void {
  for (let r = 0; r < NR; r++) {
    for (let s = 0; s < NS; s++) {
      const i = (s * NR + r) * 2;
      const zp = STATIONS[Math.max(0, s - 1)].z;
      const zn = STATIONS[Math.min(NS - 1, s + 1)].z;
      const ip = (Math.max(0, s - 1) * NR + r) * 2;
      const inx = (Math.min(NS - 1, s + 1) * NR + r) * 2;
      const dzc = zn - zp || 1;
      const cx = (RAILS[inx] - RAILS[ip]) / dzc;
      const cy = (RAILS[inx + 1] - RAILS[ip + 1]) / dzc;
      let bx = cx, by = cy, fx = cx, fy = cy;
      if (STATIONS[s].hard || s === 0 || s === NS - 1) {
        if (s > 0) {
          const h = STATIONS[s].z - zp || 1;
          bx = (RAILS[i] - RAILS[ip]) / h;
          by = (RAILS[i + 1] - RAILS[ip + 1]) / h;
        }
        if (s < NS - 1) {
          const h = zn - STATIONS[s].z || 1;
          fx = (RAILS[inx] - RAILS[i]) / h;
          fy = (RAILS[inx + 1] - RAILS[i + 1]) / h;
        }
        if (s === 0) { bx = fx; by = fy; }
        if (s === NS - 1) { fx = bx; fy = by; }
      }
      TAN_IN[i] = bx; TAN_IN[i + 1] = by;
      TAN_OUT[i] = fx; TAN_OUT[i + 1] = fy;
    }
  }
}

// ── the active profile ──────────────────────────────────────────────────────
//
// Every geometry function below reads these bindings rather than taking a Profile
// parameter, because there are ~40 of them and threading an argument through all
// of them would have been a 40-site edit with 40 chances to pass the wrong one.
// `useProfile` re-points all of them at once, and geometry construction is
// strictly boot-time and synchronous (`buildCarBody` sets the profile, builds,
// and never yields), so there is no interleaving to get wrong. Nothing here is
// read after construction — `sync()` touches none of it.
let STATIONS: Station[];
let RAILS: Float64Array;
let TAN_IN: Float64Array;
let TAN_OUT: Float64Array;
let Z_NOSE = 0;
let Z_TAIL = 0;
let FACE_Z_F = 0;
let FACE_Z_R = 0;
let ACT: Profile;

function useProfile(p: Profile): void {
  ACT = p;
  STATIONS = p.st;
  RAILS = p.rails;
  TAN_IN = p.tanIn;
  TAN_OUT = p.tanOut;
  Z_NOSE = p.zNose;
  Z_TAIL = p.zTail;
  FACE_Z_F = p.faceF;
  FACE_Z_R = p.faceR;
}

/** The hero's profile. Seed 0 — no perturbation at all. */
const PROFILE_HERO = /*@__PURE__*/ makeProfile(0);
useProfile(PROFILE_HERO);

/** Interpolated rail points for an arbitrary z. Writes NR*2 values into `out`. */
function sectionAt(z: number, out: Float64Array): void {
  let s = 0;
  while (s < NS - 2 && STATIONS[s + 1].z < z) s++;
  const z0 = STATIONS[s].z;
  const z1 = STATIONS[s + 1].z;
  const h = z1 - z0;
  const t = clamp((z - z0) / h, 0, 1);
  const a = s * NR * 2;
  const b = (s + 1) * NR * 2;
  for (let r = 0; r < NR; r++) {
    const i = r * 2;
    out[i] = hermite(RAILS[a + i], RAILS[b + i], TAN_OUT[a + i] * h, TAN_IN[b + i] * h, t);
    out[i + 1] = hermite(RAILS[a + i + 1], RAILS[b + i + 1], TAN_OUT[a + i + 1] * h, TAN_IN[b + i + 1] * h, t);
  }
}

/** Evaluate the section spline at v ∈ [0,1]. Writes (x,y) into `out`. */
function profileAt(rail: Float64Array, v: number, out: number[]): void {
  let r = 0;
  while (r < NR - 2 && RAIL_V[r + 1] < v) r++;
  const v0 = RAIL_V[r];
  const v1 = RAIL_V[r + 1];
  const h = v1 - v0;
  const t = clamp((v - v0) / h, 0, 1);

  // tangents with crease + centreline handling
  for (let c = 0; c < 2; c++) {
    const p0 = rail[r * 2 + c];
    const p1 = rail[(r + 1) * 2 + c];
    let m0: number;
    let m1: number;
    if (RAIL_CREASE[r] || r === 0) {
      m0 = (p1 - p0) / h;
    } else {
      const pm = rail[(r - 1) * 2 + c];
      m0 = (p1 - pm) / (v1 - RAIL_V[r - 1]);
    }
    if (RAIL_CREASE[r + 1] || r + 1 === NR - 1) {
      m1 = (p1 - p0) / h;
    } else {
      const pn = rail[(r + 2) * 2 + c];
      m1 = (pn - p0) / (RAIL_V[r + 2] - v0);
    }
    // The two halves mirror about x=0, so y must be flat at the centrelines or
    // the roof and floor pick up a phantom crease down the middle.
    if (c === 1) {
      if (r === 0) m0 = 0;
      if (r + 1 === NR - 1) m1 = 0;
    }
    out[c] = hermite(p0, p1, m0 * h, m1 * h, t);
  }
}

// ═══════════════════════════════════════════════════════ apertures & gaps

// Z_NOSE / Z_TAIL are declared with the active profile above — they move with
// `profileSeed`, so they cannot be module constants any more.

// Windscreen: z ∈ [−0.095, 0.365], |v| ≥ ~0.936.
//
// The aperture used to run back to z = −0.352, which is level with the driver's
// eye — i.e. the car had no roof over the driver's head at all, only glass, and
// the cockpit view resolved as a black liner slab hanging above a letterbox. It
// now stops 0.27 m ahead of the eye point, which puts a real windscreen header
// and a solid front roof panel where they belong.
const AP_WINDSCREEN = [
  0.365, 0.952, 0.352, 0.940, 0.300, 0.9365, 0.180, 0.9355, 0.060, 0.9355,
  -0.030, 0.9365, -0.075, 0.939, -0.092, 0.948, -0.095, 0.962, -0.095, 1.06, 0.365, 1.06,
];
const AP_WS_Z0 = -0.096;
// rear screen: z ∈ [−1.585, −1.060]
const AP_REARSCREEN = [
  -1.585, 0.958, -1.572, 0.944, -1.500, 0.9385, -1.380, 0.9365, -1.250, 0.9365,
  -1.140, 0.938, -1.075, 0.945, -1.060, 0.960, -1.060, 1.06, -1.585, 1.06,
];
// side glass (single frameless DLO per side, 2-door coupé)
const AP_DLO = [
  0.318, 0.770, 0.322, 0.790, 0.300, 0.818, 0.230, 0.848, 0.110, 0.880,
  -0.040, 0.902, -0.150, 0.9125, -0.210, 0.9145, -0.780, 0.9145, -0.870, 0.910,
  -1.010, 0.878, -1.150, 0.836, -1.250, 0.796, -1.282, 0.775, -1.276, 0.764,
  -1.240, 0.7615, -0.200, 0.7615, 0.260, 0.7625, 0.310, 0.765,
];

const H_NONE = 0;
const H_WS = 1;
const H_DLO = 2;
const H_RS = 3;
/** "Cut it out, but do not fill it with glass" — arches, vents, fascia openings. */
const H_ARCH = 4;

/**
 * Fender vent, an ellipse in (z, v) on the flank behind the front wheel.
 *
 * PASS 09: at 0.088 × 0.050 the opening was nearly round at door height and a
 * critic read it as "a circular fuel-filler door with hex bolts … at roughly
 * twice plausible scale" (the real filler is the 106 mm recessed cup on the
 * rear quarter, where it belongs). A fender extractor is a horizontal GILL —
 * the aspect is now ~3:1 in metres (0.116 z-half against 0.030 · V_METRES
 * vertical), which nothing on a fuel flap looks like. The aperture cut in
 * `holeAt` and the cavity in `addIntakes` both read these constants, so the
 * cut and its filler move together.
 */
const VENT_Z = 0.790;
const VENT_V = 0.525;
const VENT_HZ = 0.116;
const VENT_HV = 0.030;
const VENT_CY = 0.10;

/**
 * Which glazed apertures a boundary cell touches, written into `_apPair`.
 * Returns the count, or 0 to mean "not clippable — use the plain classification
 * path": the cell touches an arch, vent or fascia cut (those are not (z, v)
 * polygons), or somehow touches three apertures at once.
 *
 * Two is a real case and has to work: at the base of the A-pillar the windscreen
 * and the DLO come within 24 units of v of each other, which is well inside one
 * cell, and that is precisely where the reported sawtooth was.
 */
const _apPair: (number[] | null)[] = [null, null];
function apertureCut(ka: number, kb: number, kc: number, kd: number): number {
  _apPair[0] = null;
  _apPair[1] = null;
  let n = 0;
  for (let i = 0; i < 4; i++) {
    const kk = i === 0 ? ka : i === 1 ? kb : i === 2 ? kc : kd;
    if (kk === H_ARCH) return 0;
    if (kk === H_NONE) continue;
    const poly = kk === H_WS ? AP_WINDSCREEN : kk === H_DLO ? AP_DLO : AP_REARSCREEN;
    if (_apPair[0] === poly || _apPair[1] === poly) continue;
    if (n >= 2) return 0;
    _apPair[n++] = poly;
  }
  return n;
}

/**
 * Signed distance to the union of one or two aperture outlines, NEGATIVE inside
 * the aperture. min() of two signed distances is the signed distance to the
 * union, which is what makes a cell straddling both the windscreen and the DLO
 * clip correctly with one scalar field.
 */
function apUnionSD(p0: number[], p1: number[] | null, z: number, va: number): number {
  let d = polyClosest(p0, z, va, _cutSnap);
  if (pointInPoly(p0, z, va)) d = -d;
  if (p1) {
    let e = polyClosest(p1, z, va, _cutSnap);
    if (pointInPoly(p1, z, va)) e = -e;
    if (e < d) d = e;
  }
  return d;
}

/**
 * Sutherland–Hodgman clip of a quad against the zero level of a scalar sampled
 * at its four corners. `keep` = +1 keeps d ≥ 0 (the solid side), −1 keeps d ≤ 0
 * (the glazed side). Corner parameters come in as (f, g) and the kept polygon's
 * parameters go out into `outF`/`outG`; the return value is the vertex count,
 * 0 or 3..5.
 *
 * The crossing parameter `t = di / (di − dj)` is invariant under negating both
 * distances, so the solid and glazed halves land on the SAME cut vertices and the
 * two polygons tile the quad exactly. That is what keeps the shell closed.
 */
function clipQuad(
  f: Float64Array, g: Float64Array, d: Float64Array, keep: number,
  outF: Float64Array, outG: Float64Array,
): number {
  let n = 0;
  // Duplicate-suppressing append. A crossing that lands exactly on a corner
  // (d[i] === 0) would otherwise emit that point twice and put a zero-area
  // triangle into the fan, and a zero-area triangle welds to an undefined normal —
  // i.e. a black speck. Exact zeros are measure-zero and none of the current
  // outlines produce one, which is precisely why this needs to be structural
  // rather than left to luck with the next coordinate someone edits.
  const put = (ff: number, gg: number) => {
    if (n > 0 && Math.abs(outF[n - 1] - ff) < 1e-12 && Math.abs(outG[n - 1] - gg) < 1e-12) return;
    outF[n] = ff;
    outG[n] = gg;
    n++;
  };
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) & 3;
    const di = d[i] * keep;
    const dj = d[j] * keep;
    if (di >= 0) put(f[i], g[i]);
    if (di >= 0 !== dj >= 0) {
      const t = di / (di - dj);
      put(f[i] + (f[j] - f[i]) * t, g[i] + (g[j] - g[i]) * t);
    }
  }
  // close the ring
  if (n > 1 && Math.abs(outF[n - 1] - outF[0]) < 1e-12 && Math.abs(outG[n - 1] - outG[0]) < 1e-12) n--;
  return n;
}

function holeAt(z: number, va: number, y: number): number {
  // The fender vent is a real aperture in the flank, so the cut and the cavity that
  // fills it are one feature: a rival drops both together or it gets a hole.
  if (LOD.detailed) {
    const dz = (z - VENT_Z) / VENT_HZ;
    const dv = (va - VENT_V) / VENT_HV;
    if (dz * dz + dv * dv < 1) return H_ARCH;
  }
  if (va >= 0.75) {
    if (z <= 0.366 && z >= AP_WS_Z0 && pointInPoly(AP_WINDSCREEN, z, va)) return H_WS;
    if (z <= -1.059 && z >= -1.586 && pointInPoly(AP_REARSCREEN, z, va)) return H_RS;
    if (z <= 0.323 && z >= -1.283 && pointInPoly(AP_DLO, z, va)) return H_DLO;
  }
  if (va > 0.325 && va < 0.66) {
    const dzf = z - AXLE_F_Z;
    const dyf = y - WHEEL_Y_F;
    if (dzf * dzf + dyf * dyf < ARCH_R_F * ARCH_R_F) return H_ARCH;
    const dzr = z - AXLE_R_Z;
    const dyr = y - WHEEL_Y_R;
    if (dzr * dzr + dyr * dyr < ARCH_R_R * ARCH_R_R) return H_ARCH;
  }
  return H_NONE;
}

// Shut lines. 7 mm wide and 5.5 mm deep is a correct panel gap on a real car
// and completely wrong for a game: at hero framing it is one or two pixels
// across, so it aliased into a row of disconnected dots — "rivet strips", "a
// dotted red line". A shut line has to survive mip reduction, which means it
// needs a wall the renderer can actually resolve. 11 mm wide, 9 mm deep, with
// the walls given their own isoparms so the crevice has a real dark gradient
// rather than a single sunk vertex ring.
const GAP_HW = 0.0055;
const GAP_HW_V = 0.0021;
const GAP_DEPTH = 0.0090;

interface GapZ { z: number; v0: number; v1: number }
interface GapV { v: number; z0: number; z1: number }

/** Front clamshell shut. Must clear the front arch cut (axle ± ARCH_R_F). */
const Z_CLAM = 1.755;
/** Where the painted flank hands over to the dark composite nose cap. */
const Z_NOSECAP_LO = 1.775;
const Z_NOSECAP_HI = 1.800;

const GAPS_Z: GapZ[] = [
  { z: 0.445, v0: 0.77, v1: 1.001 },   // bonnet trailing edge
  { z: Z_CLAM, v0: 0.33, v1: 1.001 },  // front clamshell shut (bonnet + bumper)
  { z: 0.35, v0: 0.33, v1: 0.77 },     // door front shut
  { z: -1.055, v0: 0.33, v1: 0.77 },   // door rear shut
  { z: -1.69, v0: 0.77, v1: 1.001 },   // boot leading edge
  { z: -2.075, v0: 0.80, v1: 1.001 },  // boot trailing edge
  { z: -1.88, v0: 0.33, v1: 0.64 },    // rear bumper split
];
const GAPS_V: GapV[] = [
  { v: 0.775, z0: 0.445, z1: Z_CLAM },  // bonnet side shut
  { v: 0.775, z0: -2.075, z1: -1.69 },  // boot side shut
  { v: 0.375, z0: -1.055, z1: 0.35 },   // door bottom shut
];

// The isoparms inserted around each shut line land on g.z ± GAP_HW *exactly*, so
// the containment test is a knife edge in floating point: `0.35 − 0.0035` is
// 0.34649999999999997 and lands 2.5e−17 OUTSIDE. Half the vertices along a line
// then fail to sink and the shut renders as a row of dots instead of a channel.
// Widening the test by a whisker is what makes the gaps continuous.
const GAP_EPS = 1e-6;

/**
 * How far into a shut line a point is: 1 at the flat bottom of the groove,
 * ramping to 0 at the panel edge. The ramp is what puts a chamfer on the two
 * shoulders, and the chamfer is what catches a highlight and makes the line
 * read as an edge rather than as a painted stripe.
 */
function sinkFactor(z: number, va: number): number {
  if (!LOD.gaps) return 0;
  let f = 0;
  for (let i = 0; i < GAPS_Z.length; i++) {
    const g = GAPS_Z[i];
    if (va >= g.v0 - GAP_EPS && va <= g.v1 + GAP_EPS) {
      const d = Math.abs(z - g.z);
      if (d <= GAP_HW + GAP_EPS) f = Math.max(f, smoothstep(GAP_HW, GAP_HW * 0.5, d));
    }
  }
  for (let i = 0; i < GAPS_V.length; i++) {
    const g = GAPS_V[i];
    if (z >= g.z0 - GAP_EPS && z <= g.z1 + GAP_EPS) {
      const d = Math.abs(va - g.v);
      if (d <= GAP_HW_V + GAP_EPS) f = Math.max(f, smoothstep(GAP_HW_V, GAP_HW_V * 0.5, d));
    }
  }
  return f;
}

function sunkAt(z: number, va: number): boolean {
  // Without the shut-line isoparms a coarse rival cell centre could stray within
  // 5.5 mm of a gap plane and take the black gap material across a 140 mm cell.
  if (!LOD.gaps) return false;
  for (let i = 0; i < GAPS_Z.length; i++) {
    const g = GAPS_Z[i];
    if (Math.abs(z - g.z) <= GAP_HW + GAP_EPS && va >= g.v0 - GAP_EPS && va <= g.v1 + GAP_EPS) return true;
  }
  for (let i = 0; i < GAPS_V.length; i++) {
    const g = GAPS_V[i];
    if (Math.abs(va - g.v) <= GAP_HW_V + GAP_EPS && z >= g.z0 - GAP_EPS && z <= g.z1 + GAP_EPS) return true;
  }
  return false;
}

/** Material for a shell cell. All boundaries land on inserted isoparms. */
function shellMat(z: number, va: number): number {
  if (va <= 0.332) {
    if (z > Z_NOSECAP_LO || z < -1.74) return MS_CARBON;
    return MS_TRIM;
  }
  if (va <= 0.408) {
    if (z > Z_NOSECAP_HI) return MS_CARBON;
    if (z < -1.80) return MS_CARBON;
    if (z > -1.16 && z < 0.44) return MS_CARBON; // side skirt
    return MS_PAINT;
  }
  return MS_PAINT;
}

// ═══════════════════════════════════════════════════════ the shell grid

interface Shell {
  /** ring count (station rings + cap rings) */
  nz: number;
  /** points per ring */
  R: number;
  P: Float32Array;
  UV: Float32Array;
  N: Float32Array;
  /** z of each ring (cap rings reuse the extreme z) */
  ringZ: Float32Array;
  /** signed v of each ring point */
  ringV: Float32Array;
  /** true when the ring came from a real station (apertures apply) */
  ringBody: Uint8Array;
  /** true for the flat part of a cap — the only place fascia openings may cut */
  ringFace: Uint8Array;
}

/**
 * Per-rail interior sample counts around the section.
 *
 *  hero:  rails 3..7 straddle the arch cut, so they get more samples; rails 7..12
 *         (haunch → belt → cant) were the coarsest part of the section and it is
 *         exactly where the rear quarter was faceting.
 *  rival: all sixteen RAIL_V stay — they carry the rocker, shoulder, belt and cant
 *         creases, and the creases ARE the silhouette read at distance — plus one
 *         interior sample in each panel that actually has curvature. Zeros are
 *         allowed here, which is why `buildVSamples` no longer floors at 1.
 */
const V_BASE_HERO = [1, 1, 1, 3, 4, 4, 4, 4, 4, 4, 2, 2, 3, 3, 3];
const V_BASE_RIVAL = [0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 0, 0];

function buildVSamples(): number[] {
  const base = LOD.vBase;
  const sub = base.map((n) => (n <= 0 ? 0 : Math.max(1, Math.round(n * LOD.detail))));
  const list: number[] = [];
  for (let r = 0; r < NR - 1; r++) {
    list.push(RAIL_V[r]);
    const n = sub[r];
    for (let k = 1; k <= n; k++) list.push(RAIL_V[r] + ((RAIL_V[r + 1] - RAIL_V[r]) * k) / (n + 1));
  }
  list.push(1);
  // exact isoparms around the longitudinal shut lines, plus a wall isoparm
  // halfway down each side so the crevice has a gradient
  if (LOD.gaps) {
    for (const g of GAPS_V) {
      pushUnique(list, g.v - GAP_HW_V - 0.00030);
      pushUnique(list, g.v - GAP_HW_V);
      pushUnique(list, g.v - GAP_HW_V * 0.42);
      pushUnique(list, g.v + GAP_HW_V * 0.42);
      pushUnique(list, g.v + GAP_HW_V);
      pushUnique(list, g.v + GAP_HW_V + 0.00030);
    }
  }
  list.sort((a, b) => a - b);
  return list;
}

function buildZSamples(): number[] {
  const list: number[] = [];
  const add = (a: number, b: number, rawStep: number) => {
    const step = (rawStep * LOD.zStep) / LOD.detail;
    const n = Math.max(1, Math.round((b - a) / step));
    for (let i = 0; i <= n; i++) pushUnique(list, a + ((b - a) * i) / n);
  };
  // 0.046 over the boot and haunch left the rear quarter faceting visibly —
  // hard polygonal breaks with no smoothing across the widest, most-curved part
  // of the car. 0.032 fixes it for ~2 k extra triangles.
  add(Z_TAIL, -1.75, 0.035);
  add(-1.75, 0.52, 0.0325);
  // the bonnet crown needs enough rings to loft the spine and bulges cleanly
  add(0.52, Z_NOSE, 0.034);
  // the fascia sculpt does all of its work in the last 200 mm at each end, and
  // a 30 mm ring spacing there would facet the wrap
  add(SHAPE_F_Z0, Z_NOSE, 0.017);
  add(Z_TAIL, SHAPE_R_Z0, 0.018);
  if (LOD.gaps) {
    for (const g of GAPS_Z) {
      pushUnique(list, g.z - GAP_HW - 0.0008);
      pushUnique(list, g.z - GAP_HW);
      pushUnique(list, g.z - GAP_HW * 0.42);
      pushUnique(list, g.z + GAP_HW * 0.42);
      pushUnique(list, g.z + GAP_HW);
      pushUnique(list, g.z + GAP_HW + 0.0008);
    }
    for (const g of GAPS_V) {
      pushUnique(list, g.z0);
      pushUnique(list, g.z1);
    }
  }
  // material boundaries + aperture extremes + arch extremes
  for (const z of [Z_NOSECAP_LO, Z_NOSECAP_HI, -1.74, -1.80, -1.16, 0.44, 0.366, AP_WS_Z0, -1.059, -1.586, 0.323, -1.283]) pushUnique(list, z);
  for (const a of [AXLE_F_Z, AXLE_R_Z]) {
    const r = a === AXLE_F_Z ? ARCH_R_F : ARCH_R_R;
    add(a - r - 0.02, a + r + 0.02, 0.030);
  }
  list.sort((a, b) => a - b);
  return list.filter((v) => v >= Z_TAIL - 1e-6 && v <= Z_NOSE + 1e-6);
}

/**
 * Rolled-edge cap: a constant-radius fillet rolls the last station over, then
 * concentric rings converge on the ring centroid to close the flat fascia. The
 * rings are kept fine because the grille, lamp and intake apertures are cut out
 * of them — a coarse cap would leave visibly ragged openings.
 */
const CAP_FILLET_HERO = [0.0026, 0.0100, 0.0193, 0.0280];
const CAP_FILLET_DZ_HERO = [0.0118, 0.0214, 0.0266, 0.0280];
const CAP_SHRINK_HERO = [0.09, 0.185, 0.28, 0.375, 0.47, 0.56, 0.645, 0.725, 0.80, 0.868, 0.925, 0.972];
// Rival: every other ring. The last entry of each table has to match the hero's,
// because the flat fascia plane is at exactly +0.0285 and `faceZF` / `faceZR` and
// every detail placed on the fascia are measured from it.
const CAP_FILLET_RIVAL = [0.0100, 0.0280];
const CAP_FILLET_DZ_RIVAL = [0.0214, 0.0280];
const CAP_SHRINK_RIVAL = [0.185, 0.375, 0.56, 0.725, 0.868, 0.972];
let CAP_FILLET = CAP_FILLET_HERO;
let CAP_FILLET_DZ = CAP_FILLET_DZ_HERO;
let CAP_SHRINK = CAP_SHRINK_HERO;
let NCAP = CAP_FILLET.length + CAP_SHRINK.length;

// FACE_Z_F / FACE_Z_R — the nominal fascia planes (the flat part of each cap) and
// the datum for every fascia detail — are declared with the active profile above,
// because `profileSeed` moves the nose and tail.

// ── fascia sculpting ────────────────────────────────────────────────────────
//
// The caps used to close on a plane normal to z, so the car terminated at each
// end in a flat rectangular slab — "a shipping crate with a windscreen glued
// on". Both fascias now get a surface:
//
//   • in PLAN the corners wrap back, so the nose is a rounded form rather than
//     a square end (this is the single biggest change to how the front reads);
//   • in ELEVATION the front has a bumper crown that leads at the lamp/grille
//     line, a bonnet leading edge tucked back over it, and an undercut valance
//     falling to the splitter — i.e. a real bumper skin with a shut line to the
//     fender rather than one continuous face.
//
// `faceZF` / `faceZR` are the authority: the cap geometry and every detail
// placed on the fascia both go through them, so nothing detaches.

/** Half-beam the fascia wrap is normalised against. */
const FASCIA_HALF = 0.80;

function fasciaWrapF(x: number): number {
  const a = Math.min(Math.abs(x) / FASCIA_HALF, 1.35);
  return -(a * a) * 0.098;
}
function fasciaWrapR(x: number): number {
  const a = Math.min(Math.abs(x) / FASCIA_HALF, 1.35);
  return -(a * a) * 0.062;
}

/** Front fascia z at (x, y). Larger z = further forward. */
function faceZF(x: number, y: number): number {
  // elevation profile, keyed off the lamp line at y = 0.185. `noseDY` is the
  // seed's vertical shift of the front panel; the lamp line has to move with it or
  // a perturbed nose would put the bumper crown above the headlamps.
  const d = y - 0.185 - ACT.noseDY;
  let e: number;
  if (d >= 0) {
    // bonnet leading edge tucks back above the lamps
    e = -smoothstep(0, 0.16, d) * 0.062;
  } else {
    // bumper crown leads at the grille, then the valance undercuts to the splitter
    const t = -d;
    e = smoothstep(0, 0.11, t) * 0.036 - smoothstep(0.20, 0.42, t) * 0.086;
  }
  return FACE_Z_F + e + fasciaWrapF(x);
}

/** Rear fascia z at (x, y). Smaller z = further back. */
function faceZR(x: number, y: number): number {
  const d = y - 0.185 - ACT.tailDY;
  let e: number;
  if (d >= 0) e = -smoothstep(0, 0.15, d) * 0.030;
  else {
    const t = -d;
    e = smoothstep(0, 0.10, t) * 0.014 - smoothstep(0.16, 0.40, t) * 0.070;
  }
  return FACE_Z_R - e - fasciaWrapR(x);
}

/**
 * Where the sculpt starts blending in from the fair body loft.
 *
 * Both bounds must clear the wheel arches. The arch liners are built from
 * `flankX` plus raw loft z rather than from `surfPoint`, so any station the
 * sculpt displaces but the liner does not would leave the liner poking through
 * the fender. The front arch reaches z = AXLE_F_Z + ARCH_R_F ≈ 1.70 and the
 * rear reaches AXLE_R_Z − ARCH_R_R ≈ −1.82; these sit clear of both.
 */
const SHAPE_F_Z0 = 1.72;
const SHAPE_R_Z0 = -1.86;

/**
 * Longitudinal displacement that turns the two flat cap planes into sculpted
 * fascias, faded in from the body loft so nothing steps. EVERYTHING that
 * touches the nose or tail goes through this — the shell grid, `surfPoint`
 * (hence the liners, seals, skirts and splitter) and the lamp/grille/exhaust
 * placement — so the details stay welded to the skin.
 */
function fasciaShift(x: number, y: number, z: number): number {
  if (z > SHAPE_F_Z0) return smoothstep(SHAPE_F_Z0, Z_NOSE, z) * (faceZF(x, y) - FACE_Z_F);
  if (z < SHAPE_R_Z0) return smoothstep(SHAPE_R_Z0, Z_TAIL, z) * (faceZR(x, y) - FACE_Z_R);
  return 0;
}

interface RRect { cx: number; cy: number; hx: number; hy: number; r: number }

function inRRect(x: number, y: number, a: RRect): boolean {
  const qx = Math.abs(x - a.cx) - (a.hx - a.r);
  const qy = Math.abs(y - a.cy) - (a.hy - a.r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - a.r < 0;
}

// Every opening has to fit inside the *cap face*, which is narrower than the
// last body ring: the fillet rolls 28 mm inboard and the first face ring is
// lerped 9 % toward the centroid on top of that. The lamps, corner intakes and
// exhausts used to be laid out against the body ring instead, so their outer
// ends hung off the edge of the fascia with nothing cut behind them — detached
// assemblies floating in front of the bumper.
//
/** Openings cut into the front fascia. */
const AP_FRONT: RRect[] = [
  { cx: 0, cy: -0.150, hx: 0.440, hy: 0.132, r: 0.034 },       // grille
  { cx: -0.480, cy: 0.185, hx: 0.145, hy: 0.050, r: 0.030 },   // headlight L
  { cx: 0.480, cy: 0.185, hx: 0.145, hy: 0.050, r: 0.030 },    // headlight R
  { cx: -0.440, cy: -0.240, hx: 0.072, hy: 0.056, r: 0.024 },  // corner intake L
  { cx: 0.440, cy: -0.240, hx: 0.072, hy: 0.056, r: 0.024 },   // corner intake R
];
/** Openings cut into the rear fascia. */
const AP_REAR: RRect[] = [
  { cx: -0.470, cy: 0.185, hx: 0.234, hy: 0.042, r: 0.026 },
  { cx: 0.470, cy: 0.185, hx: 0.234, hy: 0.042, r: 0.026 },
  { cx: -0.440, cy: -0.185, hx: 0.044, hy: 0.044, r: 0.044 },
  { cx: -0.318, cy: -0.185, hx: 0.044, hy: 0.044, r: 0.044 },
  { cx: 0.318, cy: -0.185, hx: 0.044, hy: 0.044, r: 0.044 },
  { cx: 0.440, cy: -0.185, hx: 0.044, hy: 0.044, r: 0.044 },
];

function capHole(x: number, y: number, front: boolean): boolean {
  const list = front ? AP_FRONT : AP_REAR;
  // The openings are authored in absolute (x, y) against the fascia, so a seed
  // that shifts the panel vertically has to shift the test with it — otherwise a
  // perturbed nose slides its lamp cut-outs off the panel.
  const yy = y - (front ? ACT.noseDY : ACT.tailDY);
  for (let i = 0; i < list.length; i++) if (inRRect(x, yy, list[i])) return true;
  return false;
}

function buildShell(): Shell {
  const vs = buildVSamples();
  const K = vs.length;
  const R = 2 * K - 2;
  const zs = buildZSamples();
  const nzBody = zs.length;
  const nz = nzBody + 2 * NCAP;

  const P = new Float32Array(nz * R * 3);
  const UV = new Float32Array(nz * R * 2);
  const N = new Float32Array(nz * R * 3);
  const ringZ = new Float32Array(nz);
  const ringV = new Float32Array(R);
  const ringBody = new Uint8Array(nz);
  const ringFace = new Uint8Array(nz);

  for (let j = 0; j < R; j++) ringV[j] = j < K ? vs[j] : -vs[2 * K - 2 - j];

  const rail = new Float64Array(NR * 2);
  const pt: number[] = [0, 0];

  // ── body rings ────────────────────────────────────────────────────────────
  for (let i = 0; i < nzBody; i++) {
    const ri = i + NCAP;
    const z = zs[i];
    ringZ[ri] = z;
    ringBody[ri] = 1;
    sectionAt(z, rail);
    let arc = 0;
    let px = 0;
    let py = 0;
    for (let j = 0; j < R; j++) {
      const v = ringV[j];
      const va = Math.abs(v);
      profileAt(rail, va, pt);
      const x = v < 0 ? -pt[0] : pt[0];
      const y = pt[1];
      if (j > 0) arc += Math.hypot(x - px, y - py);
      px = x; py = y;
      const o = (ri * R + j) * 3;
      P[o] = x; P[o + 1] = y; P[o + 2] = z;
      UV[(ri * R + j) * 2] = z;
      UV[(ri * R + j) * 2 + 1] = arc;
    }
  }

  // ── caps: roll the extreme rings over, then converge on the centroid ──────
  const capFrom = (srcRing: number, dstStart: number, dir: number) => {
    const zc = ringZ[srcRing];
    // 2-D centroid of the source ring
    let cx = 0;
    let cy = 0;
    for (let j = 0; j < R; j++) {
      cx += P[(srcRing * R + j) * 3];
      cy += P[(srcRing * R + j) * 3 + 1];
    }
    cx /= R; cy /= R;
    // inward normals
    const nx = new Float32Array(R);
    const ny = new Float32Array(R);
    for (let j = 0; j < R; j++) {
      const a = (srcRing * R + ((j + R - 1) % R)) * 3;
      const b = (srcRing * R + ((j + 1) % R)) * 3;
      let tx = P[b] - P[a];
      let ty = P[b + 1] - P[a + 1];
      const l = Math.hypot(tx, ty) || 1;
      tx /= l; ty /= l;
      // CCW ring ⇒ outward = (ty, −tx); we want inward
      nx[j] = -ty;
      ny[j] = tx;
    }
    const fill = (k: number, off: number, dz: number, shrink: number) => {
      const ring = dstStart + k * dir;
      ringZ[ring] = zc + dz * dir;
      ringBody[ring] = 0;
      ringFace[ring] = shrink > 0 ? 1 : 0;
      for (let j = 0; j < R; j++) {
        const s = (srcRing * R + j) * 3;
        let x = P[s] + nx[j] * off;
        let y = P[s + 1] + ny[j] * off;
        if (shrink > 0) {
          x = lerp(x, cx, shrink);
          y = lerp(y, cy, shrink);
        }
        const o = (ring * R + j) * 3;
        P[o] = x; P[o + 1] = y; P[o + 2] = zc + dz * dir;
        UV[(ring * R + j) * 2] = UV[(srcRing * R + j) * 2] + dz * dir;
        UV[(ring * R + j) * 2 + 1] = UV[(srcRing * R + j) * 2 + 1];
      }
    };
    for (let k = 0; k < CAP_FILLET.length; k++) fill(k, CAP_FILLET[k], CAP_FILLET_DZ[k], 0);
    for (let k = 0; k < CAP_SHRINK.length; k++) {
      // a 3.5 mm crown across the fascia so it is not dead flat
      fill(CAP_FILLET.length + k, CAP_FILLET[CAP_FILLET.length - 1], 0.0285 + CAP_SHRINK[k] * 0.0035, CAP_SHRINK[k]);
    }
  };
  // rear cap occupies rings NCAP−1 … 0 (descending), front cap nzBody+NCAP … end
  capFrom(NCAP, NCAP - 1, -1);
  capFrom(nzBody + NCAP - 1, nzBody + NCAP, 1);

  // ── sculpt the fascias ────────────────────────────────────────────────────
  // Applied to the finished grid (body rings AND cap rings) so the fillet, the
  // face and the last stations of the loft all bend together. ringZ is left at
  // the *loft* parameter: apertures, shut lines and material regions are
  // defined in that space and must not move with the sculpt.
  for (let i = 0; i < nz; i++) {
    for (let j = 0; j < R; j++) {
      const o = (i * R + j) * 3;
      const z = P[o + 2];
      if (z > SHAPE_F_Z0 || z < SHAPE_R_Z0) P[o + 2] = z + fasciaShift(P[o], P[o + 1], z);
    }
  }

  // ── grid normals (used for gap sinking + inner-shell offset) ──────────────
  for (let i = 0; i < nz; i++) {
    for (let j = 0; j < R; j++) {
      const c = (i * R + j) * 3;
      const ip = Math.max(0, i - 1) * R * 3;
      const inn = Math.min(nz - 1, i + 1) * R * 3;
      const jp = ((j + R - 1) % R) * 3;
      const jn = ((j + 1) % R) * 3;
      const ax = P[inn + j * 3] - P[ip + j * 3];
      const ay = P[inn + j * 3 + 1] - P[ip + j * 3 + 1];
      const az = P[inn + j * 3 + 2] - P[ip + j * 3 + 2];
      const bx = P[i * R * 3 + jn] - P[i * R * 3 + jp];
      const by = P[i * R * 3 + jn + 1] - P[i * R * 3 + jp + 1];
      const bz = P[i * R * 3 + jn + 2] - P[i * R * 3 + jp + 2];
      let nx2 = by * az - bz * ay;
      let ny2 = bz * ax - bx * az;
      let nz2 = bx * ay - by * ax;
      const l = Math.hypot(nx2, ny2, nz2) || 1;
      N[c] = nx2 / l; N[c + 1] = ny2 / l; N[c + 2] = nz2 / l;
    }
  }

  // ── sink the shut lines ───────────────────────────────────────────────────
  for (let i = 0; LOD.gaps && i < nz; i++) {
    if (!ringBody[i]) continue;
    const z = ringZ[i];
    for (let j = 0; j < R; j++) {
      const f = sinkFactor(z, Math.abs(ringV[j]));
      if (f <= 0) continue;
      const d = GAP_DEPTH * f;
      const o = (i * R + j) * 3;
      P[o] -= N[o] * d;
      P[o + 1] -= N[o + 1] * d;
      P[o + 2] -= N[o + 2] * d;
    }
  }

  return { nz, R, P, UV, N, ringZ, ringV, ringBody, ringFace };
}

// ═══════════════════════════════════════════════════════ shell emission

/**
 * Build-time level of detail. Set once from ctx.quality before any geometry is
 * generated; nothing here is read after construction.
 */
const LOD = {
  /** multiplier on longitudinal / sectional sample density */
  detail: 1,
  /** boundary-cell subdivision for aperture and arch cuts */
  sub: 4,
  wheelSeg: 56,
  spokeSteps: 12,
  spokes: 10,
  discAng: 108,
  discRad: 11,
  drilled: true,
  seatRings: 13,
  dashRings: 22,

  // ── rival switches ────────────────────────────────────────────────────────
  //
  // WHAT THE RIVAL LOD KEEPS AND WHAT IT DROPS, and why that split and not
  // another. Everything a car shows you at 8–40 m is its SILHOUETTE and the
  // handful of lines that break the light along it. So the rival keeps the loft
  // itself — all 21 stations, all 16 section rails, hence the greenhouse taper,
  // the shoulder crease, the rocker and cant creases, the arches and the fascia
  // sculpt — and coarsens only the SAMPLING between them. It drops everything
  // that is legible in a hero close-up and nowhere else: the interior, the shut
  // lines and their isoparms, the aperture seals and cabin garnish, the fine
  // grille lattice, the fender vents, the badges, the wipers and the cabin AO
  // bake. Wheels keep a rim, a barrel, spokes and a real treaded tyre, because a
  // wheel that reads as a black disc is the single loudest "placeholder" tell.

  /** false → no shut lines: no gap isoparms, no sinking, no MS_GAP material. */
  gaps: true,
  /** false → no cabin tub, no cockpit, no seals, no aperture garnish, no AO bake. */
  interior: true,
  /** false → one glass shell instead of two (a rival is never seen from inside). */
  glassTwoShell: true,
  /** false → lamp masses and a plain grille instead of modelled assemblies. */
  detailed: true,
  /** per-rail interior sample counts around the section */
  vBase: V_BASE_HERO,
  /** multiplier on longitudinal ring spacing (>1 = coarser) */
  zStep: 1,
  /** arch-liner rings around the arch */
  archRings: 34,
  /** how many of the arch liner's 9 section steps to emit (the lip is the first 4) */
  archSteps: 9,
};

function setLOD(tier: 'low' | 'medium' | 'high' | 'ultra', rival = false): void {
  if (tier === 'low') {
    LOD.detail = 0.5; LOD.sub = 2; LOD.wheelSeg = 28; LOD.spokeSteps = 6; LOD.spokes = 10;
    LOD.discAng = 48; LOD.discRad = 5; LOD.drilled = false; LOD.seatRings = 7; LOD.dashRings = 11;
  } else if (tier === 'medium') {
    LOD.detail = 0.7; LOD.sub = 3; LOD.wheelSeg = 40; LOD.spokeSteps = 8; LOD.spokes = 10;
    LOD.discAng = 72; LOD.discRad = 8; LOD.drilled = true; LOD.seatRings = 10; LOD.dashRings = 15;
  } else {
    // sub stays at 4, and it no longer has an aperture staircase to fight: the
    // glazed apertures are clipped exactly (see `apertureCut` in `emitShell`) at
    // HALF this density. What `sub` still buys is the arch, vent and fascia cuts,
    // which are not (z, v) polygons and are still classified per sub-cell.
    LOD.detail = 1; LOD.sub = 4; LOD.wheelSeg = 56; LOD.spokeSteps = 12; LOD.spokes = 10;
    LOD.discAng = 108; LOD.discRad = 11; LOD.drilled = true; LOD.seatRings = 13; LOD.dashRings = 22;
  }
  LOD.gaps = !rival;
  LOD.interior = !rival;
  LOD.glassTwoShell = !rival;
  LOD.detailed = !rival;
  LOD.vBase = rival ? V_BASE_RIVAL : V_BASE_HERO;
  LOD.zStep = rival ? 4.3 : 1;
  LOD.archRings = rival ? 13 : 34;
  LOD.archSteps = rival ? 6 : 9;
  CAP_FILLET = rival ? CAP_FILLET_RIVAL : CAP_FILLET_HERO;
  CAP_FILLET_DZ = rival ? CAP_FILLET_DZ_RIVAL : CAP_FILLET_DZ_HERO;
  CAP_SHRINK = rival ? CAP_SHRINK_RIVAL : CAP_SHRINK_HERO;
  NCAP = CAP_FILLET.length + CAP_SHRINK.length;
  if (rival) {
    // The rival's own sampling already fixes the cut density; `sub` only drives
    // the arch / vent / fascia classification, which at 2 is plenty for a body
    // whose cells are 140 mm long.
    LOD.sub = 2;
    LOD.wheelSeg = 18;
    LOD.spokeSteps = 3;
    LOD.spokes = 5;
    LOD.discAng = 18;
    LOD.discRad = 2;
    LOD.drilled = false;
  }
}

/**
 * Boundary-cell clip scratch: the signed-distance lattice for one cell, the quad
 * being clipped, and the clipped result. A clipped quad has at most 5 vertices.
 *
 * Lattice size: SUBA is `max(2, LOD.sub >> 1)`, tripled on cells containing an
 * authored outline corner, so at LOD.sub = 4 the worst case is SUBA = 6 and the
 * lattice is 7 × 7 = 49. 100 leaves headroom for a coarser `sub` being raised
 * later without this silently overflowing.
 */
const _apSD = new Float64Array(100);
const _cq = new Float64Array(4);
const _cr = new Float64Array(4);
const _cd = new Float64Array(4);
const _clipF = new Float64Array(8);
const _clipG = new Float64Array(8);
const _cutSnap: number[] = [0, 0];
/** Glass shell offsets: two shells for the hero, one for a rival. Boot-time only. */
const _glassOff2 = [-0.009, -0.018];
const _glassOff1 = [-0.009];

function emitShell(sh: Shell, body: Surf, glass: Surf, inner: Surf): void {
  const { nz, R, P, UV, N, ringZ, ringV, ringBody, ringFace } = sh;
  const code = new Uint8Array(nz * R);
  for (let i = 0; i < nz; i++) {
    const z = ringZ[i];
    for (let j = 0; j < R; j++) {
      const idx = i * R + j;
      if (ringBody[i]) {
        code[idx] = holeAt(z, Math.abs(ringV[j]), P[idx * 3 + 1]);
      } else if (ringFace[i] && capHole(P[idx * 3], P[idx * 3 + 1], z > 0)) {
        // grille / lamp / intake / exhaust openings in the fascias
        code[idx] = H_ARCH;
      }
    }
  }

  // Glass sits 9 mm inside the skin rather than 5: the seal reveal now has a
  // real step to sit in, and the extra inset means the pillar solid occludes
  // the subdivided cut edge from inside the cabin.
  const GLASS_OUT = -0.009;
  const GLASS_IN = -0.018;
  const TUB = -0.030;
  // Module-level so the clipped-cell loop is not allocating an array per sub-cell.
  const GLASS_OFF2 = _glassOff2;
  const GLASS_OFF1 = _glassOff1;

  // Laminated shade band across the header end of the windscreen. Every road car
  // has one and it is the single cheapest cue that the pane is laminated glass
  // rather than a tinted plane. The rest of the windscreen gets its own slot so
  // it can carry a wiper arc and road film that the side glass must not have.
  const GM_SHADE = 2;
  const GM_WINDSCREEN = 3;
  const GM_DASHREF = 4;
  const glassSlot = (k: number, z: number) =>
    k === H_WS ? (z < -0.028 ? GM_SHADE : GM_WINDSCREEN) : 0;

  const inCabin = (z: number, va: number) => z > -1.70 && z < 0.45 && va >= 0.328;

  const a: number[] = [0, 0, 0, 0, 0];
  const b: number[] = [0, 0, 0, 0, 0];
  const c: number[] = [0, 0, 0, 0, 0];
  const d: number[] = [0, 0, 0, 0, 0];

  const load = (t: number[], idx: number, off: number) => {
    const o = idx * 3;
    t[0] = P[o] + N[o] * off;
    t[1] = P[o + 1] + N[o + 1] * off;
    t[2] = P[o + 2] + N[o + 2] * off;
    t[3] = UV[idx * 2];
    t[4] = UV[idx * 2 + 1];
  };

  for (let i = 0; i < nz - 1; i++) {
    for (let j = 0; j < R; j++) {
      const j2 = (j + 1) % R;
      const ia = i * R + j;
      const ib = i * R + j2;
      const ic = (i + 1) * R + j2;
      const id = (i + 1) * R + j;
      const ka = code[ia], kb = code[ib], kc = code[ic], kd = code[id];
      const zc = (ringZ[i] + ringZ[i + 1]) * 0.5;
      const vc = (Math.abs(ringV[j]) + Math.abs(ringV[j2])) * 0.5;
      const uniform = ka === kb && kb === kc && kc === kd;
      const cabin = LOD.interior && ringBody[i] && ringBody[i + 1] && inCabin(zc, vc);

      if (uniform) {
        const k = ka;
        if (k === H_NONE) {
          // PASS 04. This used to require ALL FOUR corners to be sunk, which is
          // only true of the single innermost cell of each groove — about 4 mm of
          // an 11 mm shut line. A 4 mm dark strip is sub-pixel at any framing the
          // game uses, so it filtered away into nothing and the review reported
          // "the only gap on the entire car is a single wobbling hairline". Testing
          // the CELL CENTRE instead darkens the full width of the groove including
          // both chamfer walls, at zero triangle cost, so the line survives mip
          // reduction and every shut that was already modelled — bonnet, both
          // clamshell edges, both doors, boot lid, both bumper splits — actually
          // draws.
          const m = sunkAt(zc, vc) ? MS_GAP : shellMat(zc, vc);
          load(a, ia, 0); load(b, ib, 0); load(c, ic, 0); load(d, id, 0);
          body.quad(a, b, c, d, m);
          if (cabin) {
            load(a, ia, TUB); load(b, ib, TUB); load(c, ic, TUB); load(d, id, TUB);
            body.flip = true;
            inner.flip = true;
            inner.quad(a, b, c, d, MI_LINER);
            inner.flip = false;
            body.flip = false;
          }
        } else if (k !== H_ARCH) {
          const gs = glassSlot(k, zc);
          load(a, ia, GLASS_OUT); load(b, ib, GLASS_OUT); load(c, ic, GLASS_OUT); load(d, id, GLASS_OUT);
          glass.quad(a, b, c, d, gs);
          if (LOD.glassTwoShell) {
            load(a, ia, GLASS_IN); load(b, ib, GLASS_IN); load(c, ic, GLASS_IN); load(d, id, GLASS_IN);
            glass.flip = true;
            glass.quad(a, b, c, d, gs);
            glass.flip = false;
          }
          // Dash-to-windscreen reflection: a third, cabin-facing layer over the
          // lower half of the screen. It is the strongest single cue that a
          // driver view is a driver view and not a camera bolted to a hole in
          // the bodywork, and a forward renderer will never produce it for
          // free. Additive, cabin-facing only, so it cannot touch the exterior.
          if (LOD.interior && k === H_WS && zc > 0.12) {
            load(a, ia, GLASS_IN - 0.002); load(b, ib, GLASS_IN - 0.002);
            load(c, ic, GLASS_IN - 0.002); load(d, id, GLASS_IN - 0.002);
            glass.flip = true;
            glass.quad(a, b, c, d, GM_DASHREF);
            glass.flip = false;
          }
        }
        continue;
      }

      // straddling cell → subdivide and classify each sub-cell by its centre
      const PA = [0, 0, 0, 0, 0], PB = [0, 0, 0, 0, 0], PC = [0, 0, 0, 0, 0], PD = [0, 0, 0, 0, 0];
      const SUB = LOD.sub;
      const zA = ringZ[i];
      const zB = ringZ[i + 1];
      const vA = Math.abs(ringV[j]);
      const vB = Math.abs(ringV[j2]);

      /** Bilinear sample of this cell at (fu along z, fv along the section). */
      const bl = (t: number[], fu: number, fv: number, off: number) => {
        for (let cc = 0; cc < 3; cc++) {
          const p0 = P[ia * 3 + cc] + (P[ib * 3 + cc] - P[ia * 3 + cc]) * fv;
          const p1 = P[id * 3 + cc] + (P[ic * 3 + cc] - P[id * 3 + cc]) * fv;
          const n0 = N[ia * 3 + cc] + (N[ib * 3 + cc] - N[ia * 3 + cc]) * fv;
          const n1 = N[id * 3 + cc] + (N[ic * 3 + cc] - N[id * 3 + cc]) * fv;
          t[cc] = p0 + (p1 - p0) * fu + (n0 + (n1 - n0) * fu) * off;
        }
        for (let cc = 0; cc < 2; cc++) {
          const p0 = UV[ia * 2 + cc] + (UV[ib * 2 + cc] - UV[ia * 2 + cc]) * fv;
          const p1 = UV[id * 2 + cc] + (UV[ic * 2 + cc] - UV[id * 2 + cc]) * fv;
          t[3 + cc] = p0 + (p1 - p0) * fu;
        }
      };

      // ══ APERTURE EDGE: CLIPPED, NOT STAIRCASED ════════════════════════════
      //
      // THE A-PILLAR "SAWTOOTH" IS THIS CUT. The render owner refuted it as an AA
      // problem with measurements that prove the point better than the original
      // complaint did: perfectly regular ~14 px isoceles teeth, each carrying a
      // clean 2–3 px anti-aliased ramp. That is AA working correctly on a serrated
      // edge loop. The serration is generated here — a boundary cell used to be
      // subdivided SUB×SUB and each sub-cell kept or dropped whole according to
      // its CENTRE, so every aperture edge in the model was a staircase with teeth
      // one sub-cell across: 8 mm in z by ~10 mm of section arc at LOD.sub = 4,
      // which is ~14 px at cockpit framing, and regular because the grid is.
      //
      // Two previous passes buried it instead of removing it — a 48 mm swept seal
      // outside, a 98 mm garnish inside — which is exactly why it kept reappearing
      // from a new camera angle. So: remove it. A cell that straddles a glazed
      // aperture is CLIPPED against the outline instead of quantised to it:
      //
      //   • signed distance to the aperture outline (negative inside) is evaluated
      //     at every sub-cell corner — `polyClosest` for magnitude, `pointInPoly`
      //     for sign, taking the min over the (at most two) apertures the cell
      //     touches, which is the signed distance to their union;
      //   • each sub-cell is then split by the zero level with Sutherland–Hodgman,
      //     giving a 3–5 sided solid polygon and its glass complement, emitted as
      //     fans. The cut edge is a polyline ON the outline, one segment per
      //     sub-cell, with NO axis-aligned steps anywhere. There is nothing left to
      //     serrate.
      //
      // Watertight by construction, which is the part that has to be right — a
      // crack in the skin would be worse than a tooth. A crossing on a sub-cell
      // edge is `t = d0 / (d0 − d1)` from the two corner distances, so:
      //   • the solid and glass halves of one sub-cell use the same t (scaling both
      //     d by −1 leaves it unchanged), hence share the vertex exactly;
      //   • two sub-cells sharing that edge derive it from the same two distances;
      //   • two GRID cells sharing a border see the same (z, v) at every sub-corner
      //     on it, hence the same distances, hence the same t — and a point on a
      //     shared border is a linear interpolation of the same two grid corners in
      //     both cells, because bilinear restricted to an edge IS that lerp.
      // Every one of those is arithmetic, not convention, so none of it can be
      // wrong-handed or drift out of agreement.
      //
      // Arch, vent and fascia cuts are deliberately NOT routed here (they are not
      // (z, v) polygons — the arches are circles in (z, y) and the fascia openings
      // are rounded rects in (x, y) on the cap rings), so they keep the old path.
      // Their edges are covered by the swept arch lip and the lamp/grille surrounds
      // and were never the reported defect.
      const nap = ringBody[i] && ringBody[i + 1] ? apertureCut(ka, kb, kc, kd) : 0;
      if (nap > 0) {
        const p0 = _apPair[0] as number[];
        const p1 = nap > 1 ? (_apPair[1] as number[]) : null;
        // HALF the classification path's density, and that is not a compromise:
        // the old subdivision existed to APPROXIMATE the cut, so it wanted to be
        // as fine as affordable, whereas the clip is exact and the subdivision now
        // only has to follow the outline's own curvature and corners. The tightest
        // radius in any outline is ~0.2 m at the DLO corners, where a 16 mm chord
        // deviates 0.16 mm. It also pays for the clip: a straddling sub-cell emits
        // both its solid and its glazed part, so at equal density this would have
        // cost ~9 k triangles instead of saving 21 k.
        //
        // PASS 06 — THE FLOOR IS 2. THIS IS THE REMAINING APERTURE SERRATION.
        //
        // The art panel's "perfectly regular ~14 px isoceles teeth with a clean
        // 2–3 px AA ramp" down the A-pillar was this cut, quantised. Pass 05
        // replaced the quantisation with the exact clip above, and a census over
        // the whole shell confirms it landed: of 9,420 cells touching a glazed
        // aperture, ZERO now take the quantised path, 538 are clipped, and no cell
        // has the outline passing through it undetected. At the high/ultra tier the
        // clipped cut vertices sit a maximum of 1.22 mm off the authored outline
        // (8 of 2,172 over 1 mm) — sub-pixel at any framing the game uses.
        //
        // What had NOT landed was the low and medium tiers. `max(1, SUB >> 1)`
        // collapses to ONE sub-cell there, and one sub-cell means the entire cut
        // through a cell is a single chord between two cell-edge crossings. Two
        // things break, both measured: the cut deviates from the authored outline by
        // up to 6.43 mm (medium) and 4.67 mm (low), which is a visible tooth; and
        // `clipQuad` resolves at most one crossing per edge, so an outline that
        // enters and leaves through the SAME cell edge — reachable at a whole-cell
        // lattice, not at a 2×2 one — is missed entirely, which is a hole in the
        // skin rather than a tooth.
        //
        // A floor of 2 takes those to 2.21 mm / 2.03 mm and 20 / 16 vertices over
        // 1 mm, for +5.5 k triangles at low and +6.6 k at medium. It costs NOTHING
        // at high/ultra, where `SUB >> 1` is already 2 — that path is bit-identical,
        // deliberately, because the hero is the thing the panel finally scored.
        // (Refining the ~53 cells that contain an authored outline corner would take
        // the high-tier residual from 1.22 mm to 0.82 mm, and was measured at
        // +10,240 triangles on the hero. Not worth 0.4 mm; not done.)
        const SUBA = Math.max(2, SUB >> 1);
        const S1 = SUBA + 1;
        for (let sa = 0; sa < S1; sa++) {
          const fu = sa / SUBA;
          const zq = zA + (zB - zA) * fu;
          for (let sb = 0; sb < S1; sb++) {
            const vq = vA + (vB - vA) * (sb / SUBA);
            _apSD[sa * S1 + sb] = apUnionSD(p0, p1, zq, vq);
          }
        }
        for (let su = 0; su < SUBA; su++) {
          for (let sv = 0; sv < SUBA; sv++) {
            // corner order matches the old quad winding: (u0,v0) (u0,v1) (u1,v1) (u1,v0)
            _cq[0] = su / SUBA; _cr[0] = sv / SUBA;
            _cq[1] = su / SUBA; _cr[1] = (sv + 1) / SUBA;
            _cq[2] = (su + 1) / SUBA; _cr[2] = (sv + 1) / SUBA;
            _cq[3] = (su + 1) / SUBA; _cr[3] = sv / SUBA;
            _cd[0] = _apSD[su * S1 + sv];
            _cd[1] = _apSD[su * S1 + sv + 1];
            _cd[2] = _apSD[(su + 1) * S1 + sv + 1];
            _cd[3] = _apSD[(su + 1) * S1 + sv];
            for (const solid of [true, false]) {
              const n = clipQuad(_cq, _cr, _cd, solid ? 1 : -1, _clipF, _clipG);
              if (n < 3) continue;
              // centroid, for the material / glass-slot lookup
              let mu = 0;
              let mv = 0;
              for (let q = 0; q < n; q++) { mu += _clipF[q]; mv += _clipG[q]; }
              mu /= n; mv /= n;
              const zm2 = zA + (zB - zA) * mu;
              const vm2 = vA + (vB - vA) * mv;
              if (solid) {
                const m = sunkAt(zm2, vm2) ? MS_GAP : shellMat(zm2, vm2);
                bl(PA, _clipF[0], _clipG[0], 0);
                for (let q = 1; q < n - 1; q++) {
                  bl(PB, _clipF[q], _clipG[q], 0);
                  bl(PC, _clipF[q + 1], _clipG[q + 1], 0);
                  body.tri(PA, PB, PC, m);
                }
                if (cabin) {
                  inner.flip = true;
                  bl(PA, _clipF[0], _clipG[0], TUB);
                  for (let q = 1; q < n - 1; q++) {
                    bl(PB, _clipF[q], _clipG[q], TUB);
                    bl(PC, _clipF[q + 1], _clipG[q + 1], TUB);
                    inner.tri(PA, PB, PC, MI_LINER);
                  }
                  inner.flip = false;
                }
              } else {
                bl(PD, mu, mv, 0);
                // The slot comes from the same `holeAt` the rest of the file uses.
                // On a sub-millimetre sliver right at the rim the analytic distance
                // and `holeAt` can disagree about the last fraction of a
                // millimetre; fall back to whichever aperture this cell touches
                // (H_NONE is 0, so `||` picks the first real code) rather than
                // silently giving a windscreen fragment the side-glass material.
                const kk = holeAt(zm2, vm2, PD[1]);
                const gs = glassSlot(kk === H_NONE ? ka || kb || kc || kd : kk, zm2);
                for (const off of (LOD.glassTwoShell ? GLASS_OFF2 : GLASS_OFF1)) {
                  glass.flip = off === GLASS_IN;
                  bl(PA, _clipF[0], _clipG[0], off);
                  for (let q = 1; q < n - 1; q++) {
                    bl(PB, _clipF[q], _clipG[q], off);
                    bl(PC, _clipF[q + 1], _clipG[q + 1], off);
                    glass.tri(PA, PB, PC, gs);
                  }
                  glass.flip = false;
                }
              }
            }
          }
        }
        continue;
      }

      for (let su = 0; su < SUB; su++) {
        for (let sv = 0; sv < SUB; sv++) {
          const u0 = su / SUB, u1 = (su + 1) / SUB;
          const v0 = sv / SUB, v1 = (sv + 1) / SUB;
          const zm = lerp(zA, zB, (u0 + u1) * 0.5);
          const vm = lerp(vA, vB, (v0 + v1) * 0.5);
          bl(PA, u0, v0, 0);
          const ym = PA[1];
          const isCap = !ringBody[i] || !ringBody[i + 1];
          const faceCell = ringFace[i] === 1 && ringFace[i + 1] === 1;
          const k = isCap
            ? faceCell && capHole(PA[0], ym, zm > 0) ? H_ARCH : H_NONE
            : holeAt(zm, vm, ym);
          if (k === H_ARCH) continue;
          if (k === H_NONE) {
            bl(PA, u0, v0, 0); bl(PB, u0, v1, 0); bl(PC, u1, v1, 0); bl(PD, u1, v0, 0);
            // Sub-cells were the one place a shut line silently vanished: a groove
            // crossing an aperture or arch boundary cell had no gap slot at all.
            body.quad(PA, PB, PC, PD, sunkAt(zm, vm) ? MS_GAP : shellMat(zm, vm));
            if (cabin) {
              bl(PA, u0, v0, TUB); bl(PB, u0, v1, TUB); bl(PC, u1, v1, TUB); bl(PD, u1, v0, TUB);
              inner.flip = true;
              inner.quad(PA, PB, PC, PD, MI_LINER);
              inner.flip = false;
            }
          } else {
            const gs = glassSlot(k, zm);
            bl(PA, u0, v0, GLASS_OUT); bl(PB, u0, v1, GLASS_OUT); bl(PC, u1, v1, GLASS_OUT); bl(PD, u1, v0, GLASS_OUT);
            glass.quad(PA, PB, PC, PD, gs);
            if (LOD.glassTwoShell) {
              bl(PA, u0, v0, GLASS_IN); bl(PB, u0, v1, GLASS_IN); bl(PC, u1, v1, GLASS_IN); bl(PD, u1, v0, GLASS_IN);
              glass.flip = true;
              glass.quad(PA, PB, PC, PD, gs);
              glass.flip = false;
            }
          }
        }
      }
    }
  }

  // nose / tail fans
  const fan = (ring: number, dir: number) => {
    let cx = 0, cy = 0, cz = 0, cu = 0, cv = 0;
    for (let j = 0; j < R; j++) {
      cx += P[(ring * R + j) * 3];
      cy += P[(ring * R + j) * 3 + 1];
      cz += P[(ring * R + j) * 3 + 2];
      cu += UV[(ring * R + j) * 2];
      cv += UV[(ring * R + j) * 2 + 1];
    }
    cx /= R; cy /= R; cz /= R; cu /= R; cv /= R;
    cz += 0.004 * dir;
    const centre = [cx, cy, cz, cu, cv];
    for (let j = 0; j < R; j++) {
      const j2 = (j + 1) % R;
      load(a, ring * R + j, 0);
      load(b, ring * R + j2, 0);
      const mx = (a[0] + b[0] + cx) / 3;
      const my = (a[1] + b[1] + cy) / 3;
      if (ringFace[ring] && capHole(mx, my, dir > 0)) continue;
      const va = Math.abs(ringV[j]);
      const m = shellMat(cz, va);
      if (dir > 0) body.tri(a, b, centre, m);
      else body.tri(b, a, centre, m);
    }
  };
  fan(0, -1);
  fan(nz - 1, 1);
}

// ═══════════════════════════════════════════════════════ surface queries
// (used by the arch liners, seals and detail placement)

const _railQ = new Float64Array(NR * 2);
const _ptQ: number[] = [0, 0];

function surfPoint(z: number, vSigned: number, out: THREE.Vector3): THREE.Vector3 {
  sectionAt(z, _railQ);
  profileAt(_railQ, Math.abs(vSigned), _ptQ);
  const x = vSigned < 0 ? -_ptQ[0] : _ptQ[0];
  out.set(x, _ptQ[1], z + fasciaShift(x, _ptQ[1], z));
  return out;
}

const _sn1 = new THREE.Vector3();
const _sn2 = new THREE.Vector3();
const _sn3 = new THREE.Vector3();
const _sn4 = new THREE.Vector3();

function surfNormal(z: number, vSigned: number, out: THREE.Vector3): THREE.Vector3 {
  const hz = 0.006;
  const hv = 0.004;
  surfPoint(z + hz, vSigned, _sn1);
  surfPoint(z - hz, vSigned, _sn2);
  const vs = vSigned < 0 ? -1 : 1;
  surfPoint(z, clamp(Math.abs(vSigned) + hv, 0, 1) * vs, _sn3);
  surfPoint(z, clamp(Math.abs(vSigned) - hv, 0, 1) * vs, _sn4);
  _sn1.sub(_sn2); // d/dz
  _sn3.sub(_sn4); // d/dv
  out.crossVectors(_sn3, _sn1).normalize();
  if (vSigned < 0) out.negate();
  return out;
}

/**
 * Body half-width on the flank at a given (z, y), by bisecting the section
 * spline. y is monotonic in v between the rocker and the belt for every
 * station, which is all this is ever asked about.
 */
function flankX(z: number, y: number): number {
  sectionAt(z, _railQ);
  let lo = 0.33;
  let hi = 0.80;
  profileAt(_railQ, lo, _ptQ);
  const yLo = _ptQ[1];
  profileAt(_railQ, hi, _ptQ);
  const yHi = _ptQ[1];
  if (y <= yLo) { profileAt(_railQ, lo, _ptQ); return _ptQ[0]; }
  if (y >= yHi) { profileAt(_railQ, hi, _ptQ); return _ptQ[0]; }
  for (let k = 0; k < 22; k++) {
    const mid = (lo + hi) * 0.5;
    profileAt(_railQ, mid, _ptQ);
    if (_ptQ[1] < y) lo = mid;
    else hi = mid;
  }
  profileAt(_railQ, (lo + hi) * 0.5, _ptQ);
  return _ptQ[0];
}

// ═══════════════════════════════════════════════════════ primitive helpers

const _v = new THREE.Vector3();

function addBox(S: Surf, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, m: number, uvs = 1): void {
  const p = (x: number, y: number, z: number, u: number, v2: number) => [cx + x, cy + y, cz + z, u * uvs, v2 * uvs];
  const A = p(-hx, -hy, hz, 0, 0), B = p(hx, -hy, hz, 1, 0), C = p(hx, hy, hz, 1, 1), D = p(-hx, hy, hz, 0, 1);
  const E = p(-hx, -hy, -hz, 0, 0), F = p(hx, -hy, -hz, 1, 0), G = p(hx, hy, -hz, 1, 1), H = p(-hx, hy, -hz, 0, 1);
  S.quad(A, B, C, D, m);          // +z
  S.quad(F, E, H, G, m);          // −z
  S.quad(B, F, G, C, m);          // +x
  S.quad(E, A, D, H, m);          // −x
  S.quad(D, C, G, H, m);          // +y
  S.quad(E, F, B, A, m);          // −y
}

/** Oriented box through a matrix (boot-time only). */
function addBoxM(S: Surf, M: THREE.Matrix4, hx: number, hy: number, hz: number, m: number, uvs = 1): void {
  const q: number[][] = [];
  const corners = [
    [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
    [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
  ];
  const uvc = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0], [1, 0], [1, 1], [0, 1]];
  for (let i = 0; i < 8; i++) {
    _v.set(corners[i][0] * hx, corners[i][1] * hy, corners[i][2] * hz).applyMatrix4(M);
    q.push([_v.x, _v.y, _v.z, uvc[i][0] * uvs, uvc[i][1] * uvs]);
  }
  S.quad(q[0], q[1], q[2], q[3], m);
  S.quad(q[5], q[4], q[7], q[6], m);
  S.quad(q[1], q[5], q[6], q[2], m);
  S.quad(q[4], q[0], q[3], q[7], m);
  S.quad(q[3], q[2], q[6], q[7], m);
  S.quad(q[4], q[5], q[1], q[0], m);
}

/**
 * Revolve a profile about the X axis. `prof` is a flat list of (x, radius)
 * pairs; walking it in increasing x gives outward-facing normals. Set
 * `opts.inward` for surfaces you look at from the inside (a rim barrel seen
 * through the spokes, a bore).
 */
function addRevolveX(
  S: Surf, prof: number[], seg: number, m: number,
  opts: { uRep?: number; vScale?: number; vAt?: number[]; inward?: boolean; skip?: (a: number) => boolean } = {},
): void {
  const uRep = opts.uRep ?? 1;
  const vScale = opts.vScale ?? 1;
  const n = prof.length >> 1;
  const cos = new Float64Array(seg + 1);
  const sin = new Float64Array(seg + 1);
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * TAU;
    cos[i] = Math.cos(a);
    sin[i] = Math.sin(a);
  }
  const arcs = new Float64Array(n);
  if (opts.vAt) {
    // A `vAt` list shorter than the profile writes NaN into the uv buffer, silently
    // — one entry short on the rival tyre is exactly the defect the seed sweep
    // caught. Fail loudly at boot instead.
    if (opts.vAt.length !== n) {
      throw new Error(`addRevolveX: vAt has ${opts.vAt.length} entries for ${n} profile points`);
    }
    for (let k = 0; k < n; k++) arcs[k] = opts.vAt[k] / vScale;
  } else {
    let arc = 0;
    for (let k = 1; k < n; k++) {
      arc += Math.hypot(prof[k * 2] - prof[k * 2 - 2], prof[k * 2 + 1] - prof[k * 2 - 1]);
      arcs[k] = arc;
    }
  }
  const A: number[] = [0, 0, 0, 0, 0], B: number[] = [0, 0, 0, 0, 0], C: number[] = [0, 0, 0, 0, 0], D: number[] = [0, 0, 0, 0, 0];
  for (let k = 0; k < n - 1; k++) {
    const x0 = prof[k * 2], r0 = prof[k * 2 + 1];
    const x1 = prof[k * 2 + 2], r1 = prof[k * 2 + 3];
    for (let i = 0; i < seg; i++) {
      if (opts.skip && opts.skip((i + 0.5) / seg)) continue;
      const u0 = (i / seg) * uRep;
      const u1 = ((i + 1) / seg) * uRep;
      A[0] = x0; A[1] = r0 * cos[i]; A[2] = r0 * sin[i]; A[3] = u0; A[4] = arcs[k] * vScale;
      B[0] = x0; B[1] = r0 * cos[i + 1]; B[2] = r0 * sin[i + 1]; B[3] = u1; B[4] = arcs[k] * vScale;
      C[0] = x1; C[1] = r1 * cos[i + 1]; C[2] = r1 * sin[i + 1]; C[3] = u1; C[4] = arcs[k + 1] * vScale;
      D[0] = x1; D[1] = r1 * cos[i]; D[2] = r1 * sin[i]; D[3] = u0; D[4] = arcs[k + 1] * vScale;
      if (opts.inward) S.quad(A, D, C, B, m);
      else S.quad(A, B, C, D, m);
    }
  }
}

/** Sweep a 2-D cross section (list of [across, up]) along a 3-D rail. */
function addSweep(
  S: Surf, rail: THREE.Vector3[], up: THREE.Vector3[], sect: number[][], m: number,
  closed = false, capEnds = false,
): void {
  const n = rail.length;
  const k = sect.length;
  const pts: number[][] = [];
  const side = new THREE.Vector3();
  const tan = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    const a = rail[Math.max(0, i - 1)];
    const b = rail[Math.min(n - 1, i + 1)];
    tan.copy(b).sub(a).normalize();
    side.copy(up[i]).cross(tan).normalize();
    for (let j = 0; j < k; j++) {
      const s = sect[j];
      pts.push([
        rail[i].x + side.x * s[0] + up[i].x * s[1],
        rail[i].y + side.y * s[0] + up[i].y * s[1],
        rail[i].z + side.z * s[0] + up[i].z * s[1],
        i / (n - 1),
        j / (k - 1),
      ]);
    }
  }
  const last = closed ? k : k - 1;
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < last; j++) {
      const j2 = (j + 1) % k;
      S.quad(pts[i * k + j], pts[i * k + j2], pts[(i + 1) * k + j2], pts[(i + 1) * k + j], m);
    }
  }
  if (capEnds && closed) {
    for (const e of [0, n - 1]) {
      let cx = 0, cy = 0, cz = 0;
      for (let j = 0; j < k; j++) { cx += pts[e * k + j][0]; cy += pts[e * k + j][1]; cz += pts[e * k + j][2]; }
      const centre = [cx / k, cy / k, cz / k, 0.5, 0.5];
      for (let j = 0; j < k; j++) {
        const j2 = (j + 1) % k;
        if (e === 0) S.tri(pts[j2], pts[j], centre, m);
        else S.tri(pts[e * k + j], pts[e * k + j2], centre, m);
      }
    }
  }
}

/** A rounded-rectangle cross section, handy for spokes / spars / tubes. */
function roundRect(hw: number, hh: number, r: number, seg = 3): number[][] {
  const out: number[][] = [];
  const corners = [[hw - r, hh - r, 0], [-(hw - r), hh - r, 1], [-(hw - r), -(hh - r), 2], [hw - r, -(hh - r), 3]];
  for (const [cx, cy, q] of corners) {
    for (let i = 0; i <= seg; i++) {
      const a = (q * Math.PI) / 2 + (i / seg) * (Math.PI / 2);
      out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
  }
  return out;
}

// ═══════════════════════════════════════════════════════ arch liners & seals

function addArchLiner(S: Surf, axleZ: number, archR: number, sign: number, m: number, mLip: number): void {
  const y0 = -0.312;
  let a0 = Math.asin(clamp((y0 - (axleZ > 0 ? WHEEL_Y_F : WHEEL_Y_R)) / archR, -1, 1));
  a0 = Math.min(a0, -0.2);
  const wy = axleZ > 0 ? WHEEL_Y_F : WHEEL_Y_R;
  const N2 = LOD.archRings;
  // Absolute half-width the closing wall sits at. It must clear the tyre's INNER
  // sidewall, because the wall spans the whole arch disc rather than just the
  // band outside the tyre: the rear casing bulges inboard to x = 0.639, the
  // front to 0.676, so 0.585 leaves 54 mm at the tighter end.
  //
  // Absolute, not an offset from the flank: the flank is 0.95 wide at the crown
  // of the arch and 0.70 at the mouth, so a fixed offset would funnel the wall
  // down to x = 0.34 at the ends and drive it into the floor pan.
  const TUB_X = 0.585;
  /** Deepest radial curl that still leaves 12 mm over the tread. */
  const curl = Math.max(0.012, archR - (axleZ > 0 ? WHEEL_R_F : WHEEL_R_R) - 0.012);
  const rings: number[][][] = [];
  for (let i = 0; i <= N2; i++) {
    const ang = a0 + ((Math.PI - 2 * a0) * i) / N2;
    const cz = axleZ + archR * Math.cos(ang);
    const cy = wy + archR * Math.sin(ang);
    const bx = flankX(cz, cy) * sign;
    const dz = -Math.cos(ang);
    const dy = -Math.sin(ang);
    const ring: number[][] = [];
    // Lip that overlaps the cut, then the liner sweeping inboard.
    // The first step used to sit 3 mm INSIDE the skin, so it was buried and the
    // subdivided arch cut was the visible silhouette — that is the dashed
    // red-brown arc over the front fender in the pass-02 crops. It now stands
    // 2.5 mm proud, which is both what an arch lip looks like and what actually
    // covers the cut.
    // (radial curl inboard of the arch circle, inboard offset from the flank).
    // The curl is capped against the tyre: the arch was tightened by 16 mm this
    // pass and the old fixed 50 mm curl would have put the deepest liner ring
    // 8 mm INSIDE the tread. Derive it so it cannot drift again.
    const deep = Math.max(0.10, Math.abs(bx) - TUB_X);
    // PASS 04 — A REAL ARCH LIP, and the resolution of two findings that pull in
    // opposite directions.
    //
    // Pass 02 was told the tyres were swallowed; the flare was cut back and now
    // pass 03 is told "the rear tyres protrude as black slabs well outside the
    // rear bodywork". Measured: the rear sidewall's widest point is
    // 0.80 + 0.305·0.5·1.055 = 0.961 against a body maximum of 0.947 — the tyre
    // really is 14 mm proud, and the front is 9.5 mm proud too. Turning the flare
    // constant again just re-inverts the complaint, so instead the ARCH LIP
    // becomes the widest part of the car, which is what it is on a real one: the
    // first two rings roll 14 mm proud of the fair surface over a 44 mm band and
    // then die back into the flank. Front lip 0.949 vs sidewall 0.9445, rear
    // 0.966 vs 0.961 — 5–9 mm of consistent cover on all four corners, with the
    // sidewall still visible below it.
    //
    // It also removes the "two stray thin dark arcs floating inside the red front
    // wing": those were these same two rings at 2.5 mm and 1.5 mm proud, too
    // shallow to catch any light and reading as a pair of scratches rather than
    // as an edge.
    const stepsAll: [number, number][] = [
      [-0.044, -0.0035], [-0.028, -0.0125], [-0.010, -0.0140], [0.0, 0.009], [0.012, deep * 0.16],
      [curl * 0.52, deep * 0.36], [curl * 0.80, deep * 0.58], [curl, deep * 0.78], [curl, deep],
    ];
    // A rival drops the three intermediate curl rings but KEEPS the three proud lip
    // rings and the closing wall: the lip is the widest part of the car and it is
    // what stops the tyre reading as a black slab bolted outside the bodywork, and
    // the wall is what stops the arch reading as a hole through the car.
    const steps: [number, number][] =
      LOD.archSteps >= stepsAll.length
        ? stepsAll
        : [stepsAll[0], stepsAll[1], stepsAll[2], stepsAll[3], stepsAll[5], stepsAll[8]];
    for (const [rad, inb] of steps) {
      ring.push([
        bx - inb * sign,
        cy + dy * rad,
        cz + dz * rad,
        i / N2,
        inb,
      ]);
    }
    rings.push(ring);
  }
  for (let i = 0; i < N2; i++) {
    // The three proud rings ARE bodywork — a rolled arch lip is painted on every
    // production car — so they take the paint slot wherever the surrounding flank
    // is painted, i.e. above the rocker. Below that the flank hands over to the
    // dark valance and the lip goes with it.
    const painted = rings[i][1][1] > -0.06 && rings[i + 1][1][1] > -0.06;
    for (let j = 0; j < rings[i].length - 1; j++) {
      const mj = j < 3 && painted ? mLip : m;
      if (sign > 0) S.quad(rings[i][j], rings[i][j + 1], rings[i + 1][j + 1], rings[i + 1][j], mj);
      else S.quad(rings[i][j + 1], rings[i][j], rings[i + 1][j], rings[i + 1][j + 1], mj);
    }
  }

  // ── inner tub wall ────────────────────────────────────────────────────────
  // The liner is a band around the arch circle only, so looking through the
  // spokes near the axle you saw straight past it to the tarmac and the
  // background — "the wheel wells are hollow". Close the inboard end with a
  // wall spanning the whole arch disc, fanned to a centre just below the hub.
  //
  // The ring is traced front-low → over the top → rear-low, so (inner[i],
  // inner[i+1], centre) winds to a −x normal; the wall has to face OUTBOARD
  // (+x on the right-hand side) to be seen from outside the arch, hence the
  // reversed order. `trimMat` is double-sided as belt-and-braces: a single
  // mis-wound triangle here is a hole straight through to the background, and
  // that is precisely the defect being fixed.
  const inner = rings.map((r) => r[r.length - 1]);
  const centre = [TUB_X * sign, wy + 0.030, axleZ, 0.5, 0.5];
  for (let i = 0; i < N2; i++) {
    if (sign > 0) S.tri(inner[i + 1], inner[i], centre, m);
    else S.tri(inner[i], inner[i + 1], centre, m);
  }
  // Close the two open ends of the wall back to the arch mouth, starting at the
  // mouth step: the two lip steps stand proud of the skin and must not be walled
  // back or they punch out through the bumper.
  for (const [e, first] of [[0, true], [N2, false]] as [number, boolean][]) {
    const a = rings[e];
    // j starts past the THREE proud lip rings (pass 04 added one): walling any of
    // them back to the tub punches the closing wall out through the bumper skin.
    for (let j = 3; j < a.length - 1; j++) {
      const A = a[j];
      const B = a[j + 1];
      const A2 = [centre[0], A[1], A[2], 0, 0];
      const B2 = [centre[0], B[1], B[2], 1, 0];
      if (first !== (sign > 0)) S.quad(A, B, B2, A2, m);
      else S.quad(A2, B2, B, A, m);
    }
  }
}

const _sp1 = new THREE.Vector3();
const _sp2 = new THREE.Vector3();
const _snv = new THREE.Vector3();

/**
 * Sweep a channel-shaped rubber/bright seal along an aperture boundary, from
 * 6 mm outside the cut on the skin down to the inner tub. This both bridges the
 * two shells and hides the subdivided cut edge.
 */
/**
 * Resample an aperture outline so consecutive points are at most `step` apart
 * in the isotropic (z, v·V_M) metric. The hand-authored polygons have as few as
 * three points along a metre of A-pillar; the seal swept along them was
 * therefore a coarse polyline that could not sit tight against the cut, which
 * is half of why the subdivided boundary showed through. Boot-time only.
 */
function densifyPoly(poly: number[], step = 0.022): number[] {
  const V_M = 2.6;
  const n = poly.length >> 1;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const z0 = poly[i * 2];
    const v0 = poly[i * 2 + 1];
    const z1 = poly[((i + 1) % n) * 2];
    const v1 = poly[((i + 1) % n) * 2 + 1];
    out.push(z0, v0);
    const d = Math.hypot(z1 - z0, (v1 - v0) * V_M);
    const k = Math.floor(d / step);
    for (let s = 1; s <= k; s++) {
      const t = s / (k + 1);
      out.push(z0 + (z1 - z0) * t, v0 + (v1 - v0) * t);
    }
  }
  return out;
}

/**
 * `addSeal` writes a channel section along an aperture boundary.
 *
 * The lane used to stop 14 mm inside the cut, and was widened to 28 mm in / 24 mm
 * out to bury the staircase the subdivided aperture cut produced.
 *
 * PASS 05: the staircase is gone at source — the cut is clipped against the
 * outline now, not quantised to a sub-cell grid (see `apertureCut`). The wide lane
 * stays anyway, on its own merits: it is the ceramic frit band and the gasket, it
 * bridges the outer skin to the cabin tub 30 mm behind it, and it is what gives
 * the aperture a reveal instead of a knife edge.
 */
function addSeal(S: Surf, poly: number[], side: number, mOut: number, mIn: number): void {
  const n = poly.length >> 1;
  // The hand-authored aperture polygons are not consistently wound, so derive
  // the emission order from the signed area rather than assuming one.
  let area2 = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    area2 += poly[j * 2] * poly[i * 2 + 1] - poly[i * 2] * poly[j * 2 + 1];
  }
  const ccw = area2 > 0;
  const pts: number[][][] = [];
  const V_M = 2.6; // rough metres per unit v, for isotropic offsets
  for (let i = 0; i < n; i++) {
    const z = poly[i * 2];
    const va = poly[i * 2 + 1];
    if (va >= 0.999) continue;
    const p = poly[((i + n - 1) % n) * 2];
    const pv = poly[((i + n - 1) % n) * 2 + 1];
    const q = poly[((i + 1) % n) * 2];
    const qv = poly[((i + 1) % n) * 2 + 1];
    let tz = q - p;
    let tv = (qv - pv) * V_M;
    const l = Math.hypot(tz, tv) || 1;
    tz /= l; tv /= l;
    // 2-D normal; pick the sign that points out of the aperture
    let nzz = tv;
    let nvv = -tz / V_M;
    if (pointInPoly(poly, z + nzz * 0.02, va + nvv * 0.02)) { nzz = -nzz; nvv = -nvv; }
    const ring: number[][] = [];
    const lane: [number, number][] = [
      [0.024, -0.0015],   // out over the skin, covering the subdivided cut
      [0.008, -0.006],    // the visible reveal
      [-0.004, -0.013],
      [-0.016, -0.023],
      [-0.028, -0.0305],  // meets the tub, well inside the staircase
    ];
    for (const [t, off] of lane) {
      const zz = z + nzz * t;
      const vv = clamp(va + nvv * t, 0.02, 0.999);
      surfPoint(zz, vv * side, _sp1);
      surfNormal(zz, vv * side, _snv);
      ring.push([_sp1.x + _snv.x * off, _sp1.y + _snv.y * off, _sp1.z + _snv.z * off, i / n, t]);
    }
    pts.push(ring);
  }
  const k = pts.length;
  for (let i = 0; i < k; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % k];
    for (let j = 0; j < a.length - 1; j++) {
      const m = j === 0 ? mOut : mIn;
      if ((side > 0) === ccw) S.quad(a[j], a[j + 1], b[j + 1], b[j], m);
      else S.quad(a[j + 1], a[j], b[j], b[j + 1], m);
    }
  }
}

/**
 * Cabin-side aperture trim: the A-pillar / header / door-top garnish.
 *
 * WHY THIS EXISTS. Three critics described the cockpit frame's defining artefact
 * identically — "a perfectly regular triangular sawtooth zigzag", "a
 * hacksaw-blade silhouette", "a jagged triangular comb" — with "a mint-green
 * sliver of the glass geometry's zero-thickness edge showing through it". All
 * three were one thing: the apertures were cut by classifying subdivided cells
 * against an outline, so every cut edge was a staircase whose teeth were one
 * sub-cell across, and there were THREE such staircases stacked 30 mm apart along
 * the surface normal — the outer skin at 0, the glass shells at −9 and −18 mm, and
 * the cabin tub at −30 mm.
 *
 * PASS 05 removed the staircase itself (`apertureCut` in `emitShell` clips the
 * cells against the outline). This ribbon is kept because it is also the moulded
 * pillar garnish and the frit band a real cabin has, and because it is what hides
 * the three stacked cut edges from each other — but it is no longer load-bearing.
 *
 * `addSeal` already buries the OUTER one; that is why the exterior frames show
 * clean apertures. It cannot bury the other two from inside, because its lane
 * runs from the skin plane down and INWARD across the aperture — it passes
 * between the eye and the glass, not between the eye and the tub's own cut,
 * which is 30 mm deep and up to 32 mm out on the solid side.
 *
 * So: one smooth ribbon, swept along the same densified outline, sitting 37 mm
 * inside the skin — i.e. cabin-side of all three staircases — and spanning from
 * 38 mm over the glass to 60 mm over the tub. Everything ragged is then behind
 * it from any seat position. On a real car this part is not a hack, it is the
 * moulded pillar garnish plus the black ceramic frit band, which is the second
 * thing the reviews asked for ("no black frit border, no rubber seal").
 */
function addInnerTrim(S: Surf, poly: number[], side: number, m: number): void {
  const n = poly.length >> 1;
  const V_M = 2.6;
  // (offset across the outline in the aperture plane, offset along the surface
  // normal). Negative normal offsets are into the cabin, so every ring here is
  // deeper than the tub at −0.030 and the glass at −0.009 / −0.018.
  const lane: [number, number][] = [
    [-0.038, -0.0235],
    [-0.020, -0.0350],
    [0.018, -0.0375],
    [0.060, -0.0305],
  ];
  const rings: number[][][] = [];
  for (let i = 0; i < n; i++) {
    const z = poly[i * 2];
    const va = poly[i * 2 + 1];
    if (va >= 0.999) continue;
    const p = poly[((i + n - 1) % n) * 2];
    const pv = poly[((i + n - 1) % n) * 2 + 1];
    const q = poly[((i + 1) % n) * 2];
    const qv = poly[((i + 1) % n) * 2 + 1];
    let tz = q - p;
    let tv = (qv - pv) * V_M;
    const l = Math.hypot(tz, tv) || 1;
    tz /= l; tv /= l;
    let nzz = tv;
    let nvv = -tz / V_M;
    if (pointInPoly(poly, z + nzz * 0.02, va + nvv * 0.02)) { nzz = -nzz; nvv = -nvv; }
    const ring: number[][] = [];
    for (const [t, off] of lane) {
      const zz = z + nzz * t;
      const vv = clamp(va + nvv * t, 0.02, 0.999);
      surfPoint(zz, vv * side, _sp1);
      surfNormal(zz, vv * side, _snv);
      ring.push([_sp1.x + _snv.x * off, _sp1.y + _snv.y * off, _sp1.z + _snv.z * off, i / n, t]);
    }
    rings.push(ring);
  }
  // The trim is inside a closed cabin and its material is double-sided, so the
  // winding only has to be self-consistent for the smoothing pass, not correct
  // for a particular side.
  const k = rings.length;
  for (let i = 0; i < k; i++) {
    const a = rings[i];
    const b = rings[(i + 1) % k];
    for (let j = 0; j < a.length - 1; j++) {
      if (side > 0) S.quad(a[j], a[j + 1], b[j + 1], b[j], m);
      else S.quad(a[j + 1], a[j], b[j], b[j + 1], m);
    }
  }
}

// ═══════════════════════════════════════════════════════ exterior details

function addSplitterAndDiffuser(S: Surf): void {
  // Front splitter. The outline follows the rocker rail (the body's actual
  // lower edge) so the blade is bolted to the bumper rather than floating under
  // it, then wraps round the nose and protrudes ~55 mm.
  const outline: THREE.Vector3[] = [];
  const NSP = LOD.detailed ? 13 : 5;
  for (let i = NSP; i >= 0; i--) {
    // right side, running forward from behind the bumper split to the nose
    const z = lerp(1.50, Z_NOSE, 1 - i / NSP);
    surfPoint(z, 0.33, _sp2);
    // The blade sits ON the rocker rail, not below it: the leading edge used to
    // hang 14 mm proud of the body's lowest line and read as a snowplough.
    outline.push(new THREE.Vector3(_sp2.x + 0.020, _sp2.y + 0.004, z));
  }
  // Wrap around the nose. The nose is no longer a flat plane, so the leading
  // edge follows `faceZF` at the splitter height plus a small protrusion.
  const noseX = outline[outline.length - 1].x;
  const noseY = outline[outline.length - 1].y;
  const NWR = LOD.detailed ? 9 : 4;
  for (let i = 1; i <= NWR; i++) {
    const t = i / NWR;
    const x = noseX * (1 - t);
    const f = x / noseX;
    // faceZF − 0.0285 is exactly what `surfPoint` returns at the last station, so
    // the wrap leaves the flank without a step; the protrusion then ramps in.
    const z = faceZF(x, noseY) - 0.0285 + (1 - f * f) * 0.078;
    outline.push(new THREE.Vector3(x, noseY - t * 0.006, z));
  }
  // mirror to the left side
  for (let i = outline.length - 2; i >= 0; i--) {
    const p = outline[i];
    outline.push(new THREE.Vector3(-p.x, p.y, p.z));
  }
  // blade: a horizontal ribbon from the outline inwards, plus a thin lip
  const inner: THREE.Vector3[] = [];
  for (let i = 0; i < outline.length; i++) {
    const p = outline[Math.max(0, i - 1)];
    const q = outline[Math.min(outline.length - 1, i + 1)];
    let tx = q.x - p.x;
    let tz = q.z - p.z;
    const l = Math.hypot(tx, tz) || 1;
    tx /= l; tz /= l;
    // outline is traced right→nose→left, so (−tz, tx) points into the car
    inner.push(new THREE.Vector3(outline[i].x - tz * 0.105, outline[i].y, outline[i].z + tx * 0.105));
  }
  for (let i = 0; i < outline.length - 1; i++) {
    const a = outline[i];
    const b = outline[i + 1];
    const ia = inner[i];
    const ib = inner[i + 1];
    S.quad(
      [a.x, a.y, a.z, 0, 0], [ia.x, ia.y, ia.z, 0, 1],
      [ib.x, ib.y, ib.z, 1, 1], [b.x, b.y, b.z, 1, 0], MS_CARBON,
    );
    S.quad(
      [a.x, a.y - 0.012, a.z, 0, 0], [b.x, b.y - 0.012, b.z, 1, 0],
      [ib.x, ib.y - 0.012, ib.z, 1, 1], [ia.x, ia.y - 0.012, ia.z, 0, 1], MS_CARBON,
    );
    S.quad(
      [a.x, a.y, a.z, 0, 1], [b.x, b.y, b.z, 1, 1],
      [b.x, b.y - 0.012, b.z, 1, 0], [a.x, a.y - 0.012, a.z, 0, 0], MS_CARBON,
    );
  }
  if (!LOD.detailed) return;
  for (const sx of [-1, 1]) {
    surfPoint(1.80, 0.33, _sp2);
    addBox(S, sx * (_sp2.x - 0.055), _sp2.y + 0.034, _sp2.z, 0.010, 0.042, 0.09, MS_CARBON, 4);
    surfPoint(1.65, 0.33, _sp2);
    addBox(S, sx * (_sp2.x - 0.030), _sp2.y + 0.030, _sp2.z, 0.010, 0.036, 0.10, MS_CARBON, 4);
  }
  // Rear diffuser: the loft floor already ramps up toward the tail, so all that
  // is needed are strakes hanging off it (the carbon look comes from the shell
  // material region below the rocker rail).
  //
  // The span is bounded by the *floor* half-width at the tail (wBot ≈ 0.40 m
  // after the beam correction). Strakes at ±0.615 used to sit outside the body
  // entirely and read as a pale blade floating behind the rear wheel.
  for (let i = -2; i <= 2; i++) {
    const x = i * 0.148;
    const rail2: THREE.Vector3[] = [];
    const up2: THREE.Vector3[] = [];
    for (let k = 0; k <= 4; k++) {
      const z = lerp(-1.84, Z_TAIL - 0.004, k / 4);
      surfPoint(z, 0.001, _sp2);
      rail2.push(new THREE.Vector3(x, _sp2.y - 0.002, _sp2.z + fasciaShift(x, _sp2.y, z) - fasciaShift(0, _sp2.y, z)));
      up2.push(new THREE.Vector3(1, 0, 0));
    }
    addSweep(S, rail2, up2, [[-0.008, 0], [0.008, 0], [0.008, 0.075], [-0.008, 0.075]], MS_CARBON, true, true);
  }
}

function addSideSkirts(S: Surf): void {
  // The old skirt sampled the rocker rail at 15 stations and let `addSweep`
  // derive its side vector from the local tangent. The rocker's y wobbles by a
  // fraction of a millimetre between samples, so the section twisted a little at
  // every station and the sweep resolved as a striated ladder — the "gills" and
  // the "row of white tick marks" in the pass-02 crops. The rail is now sampled
  // densely, its y smoothed with a three-tap filter, and the section reshaped
  // from a 90 mm concave underfloor scallop into a real negative-draft skirt
  // with a hard bottom edge.
  const N = LOD.detailed ? 30 : 9;
  for (const sx of [-1, 1]) {
    const rail: THREE.Vector3[] = [];
    const up: THREE.Vector3[] = [];
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    for (let i = 0; i <= N; i++) {
      const z = lerp(-1.12, 0.44, i / N);
      surfPoint(z, 0.33, _sp2);
      xs.push(_sp2.x);
      ys.push(_sp2.y);
      zs.push(z);
    }
    for (let i = 0; i <= N; i++) {
      const a = ys[Math.max(0, i - 1)];
      const b = ys[i];
      const c = ys[Math.min(N, i + 1)];
      const xa = xs[Math.max(0, i - 1)];
      const xb = xs[i];
      const xc = xs[Math.min(N, i + 1)];
      rail.push(new THREE.Vector3(sx * ((xa + 2 * xb + xc) * 0.25 + 0.001), (a + 2 * b + c) * 0.25 + 0.004, zs[i]));
      up.push(new THREE.Vector3(0, 1, 0));
    }
    // Section written for the RIGHT-hand side, first coordinate OUTBOARD.
    //
    // `addSweep` resolves `side = up × tangent`, which is +x on both sides of
    // the car, and the face normal of each strip is (Δup, −Δside) in world xy.
    // Walking the section from the inboard underside, out along the floor,
    // round the bottom edge and up the blade therefore gives down-facing
    // normals under the car and outboard-facing normals on the visible face.
    // The left side is the mirror: negate the offsets AND reverse the order, or
    // every normal flips.
    // PASS 04. "A thin light-grey chrome pipe runs through its middle,
    // geometrically detached and floating below the sill." That pipe was the hard
    // bottom edge at [0.016, −0.048]: a 32 mm outboard step standing 48 mm below
    // the rocker, i.e. a rail hanging in space, and its downward-outward normal
    // caught a grazing mirror of the probe so it lit up bright. Two fixes, both
    // needed: the horizon term darkens a down-facing reflection (the shading half),
    // and the section is re-cut so the blade face runs CONTINUOUSLY into the rocker
    // with a 15 mm chamfer at the bottom rather than a detached ledge (the geometry
    // half). The skirt is now one swept surface with one silhouette.
    const prof: [number, number][] = [
      [-0.078, -0.030],  // under the floor
      [-0.052, -0.041],
      [-0.010, -0.0435], // rolled underside, no outboard ledge
      [0.011, -0.034],   // 15 mm chamfer up onto the blade face
      [0.018, -0.017],   // blade face, negative draft
      [0.000, 0.004],    // meets the rocker
    ];
    const sect: number[][] = [];
    if (sx > 0) for (const p of prof) sect.push([p[0], p[1]]);
    else for (let i = prof.length - 1; i >= 0; i--) sect.push([-prof[i][0], prof[i][1]]);
    addSweep(S, rail, up, sect, MS_CARBON);
  }
}

function addGrille(S: Surf): void {
  // Satin surround overlapping the cut edge of the fascia aperture, then a real
  // vaned cavity behind it. Every ring point takes its z from `faceZF` at its
  // own (x, y), so the surround wraps around the bumper crown instead of
  // standing on a plane in front of it.
  //
  // `noseDY` is the seed's vertical shift of the front panel — every fascia
  // detail adds it so the whole front stays one assembly on a perturbed nose.
  const cy = -0.150 + ACT.noseDY;
  const w = 0.474;   // 12 mm proud of the aperture on every side
  const h = 0.148;
  const zAt = (x: number, y: number) => faceZF(x, y) + 0.0055;
  const zc = zAt(0, cy);
  const outer = roundRect(w + 0.024, h + 0.024, 0.050, 4);
  const inner = roundRect(w - 0.014, h - 0.014, 0.036, 4);
  for (let i = 0; i < outer.length; i++) {
    const j = (i + 1) % outer.length;
    const zoi = zAt(outer[i][0], cy + outer[i][1]) - 0.006;
    const zoj = zAt(outer[j][0], cy + outer[j][1]) - 0.006;
    const zii = zAt(inner[i][0], cy + inner[i][1]) - 0.034;
    const zij = zAt(inner[j][0], cy + inner[j][1]) - 0.034;
    const A = [outer[i][0], cy + outer[i][1], zoi, 0, 0];
    const B = [outer[j][0], cy + outer[j][1], zoj, 1, 0];
    const C = [inner[j][0], cy + inner[j][1], zij, 1, 1];
    const D = [inner[i][0], cy + inner[i][1], zii, 0, 1];
    S.quad(A, B, C, D, MS_BRIGHT);
  }
  // cavity walls + back panel
  for (let i = 0; i < inner.length; i++) {
    const j = (i + 1) % inner.length;
    const zii = zAt(inner[i][0], cy + inner[i][1]) - 0.034;
    const zij = zAt(inner[j][0], cy + inner[j][1]) - 0.034;
    const A = [inner[i][0], cy + inner[i][1], zii, 0, 0];
    const B = [inner[j][0], cy + inner[j][1], zij, 1, 0];
    const C = [inner[j][0] * 0.94, cy + inner[j][1] * 0.94, zc - 0.20, 1, 1];
    const D = [inner[i][0] * 0.94, cy + inner[i][1] * 0.94, zc - 0.20, 0, 1];
    S.quad(A, B, C, D, MS_TRIM);
  }
  addBox(S, 0, cy, zc - 0.215, w * 0.94, h * 0.94, 0.012, MS_TRIM, 6);
  // Honeycomb mesh plane set 70 mm back inside the aperture: two crossed lattices
  // read as a real mesh insert at any distance, where bare vanes read as slots.
  // Hero only — at 8 m the lattice is below one pixel and costs ~700 triangles.
  for (let r = 0; LOD.detailed && r < 9; r++) {
    const y = cy + lerp(h - 0.012, -(h - 0.012), (r + 0.5) / 9);
    const half = w * Math.sqrt(Math.max(0.06, 1 - Math.pow((y - cy) / h, 6))) - 0.014;
    addBox(S, 0, y, zc - 0.070, half, 0.0042, 0.007, MS_TRIM, 8);
  }
  for (let i = -13; LOD.detailed && i <= 13; i++) {
    addBox(S, i * 0.0355, cy, zc - 0.070, 0.0038, h * 0.90, 0.007, MS_TRIM, 8);
  }
  // horizontal blades in front of the mesh, following the rounded outline. These
  // stay on a rival: they are what stops the grille reading as a black rectangle,
  // and two of them cost 24 triangles.
  const rows = LOD.detailed ? 4 : 2;
  for (let r = 0; r < rows; r++) {
    const t = (r + 0.5) / rows;
    const y = cy + lerp(h - 0.020, -(h - 0.020), t);
    const half = w * Math.sqrt(Math.max(0.06, 1 - Math.pow((y - cy) / h, 6))) - 0.016;
    addBox(S, 0, y, zc - 0.030 - Math.abs(y - cy) * 0.14, half, 0.0115, 0.020, MS_BRIGHT, 8);
  }
  // badge on the surround — hero only, it is a 55 mm part
  if (LOD.detailed) addBox(S, 0, cy + 0.106, zAt(0, cy + 0.106) + 0.002, 0.055, 0.026, 0.010, MS_BRIGHT, 2);
}

function addIntakes(S: Surf): void {
  // lower corner intakes in the front fascia
  for (const sx of [-1, 1]) {
    const cx = sx * 0.440;
    const cy = -0.240 + ACT.noseDY;
    const z0 = faceZF(cx, cy) + 0.002;
    const rr = roundRect(0.086, 0.070, 0.026, 3);
    for (let i = 0; i < rr.length; i++) {
      const j = (i + 1) % rr.length;
      const zi = faceZF(cx + rr[i][0], cy + rr[i][1]) + 0.002;
      const zj = faceZF(cx + rr[j][0], cy + rr[j][1]) + 0.002;
      const A = [cx + rr[i][0], cy + rr[i][1], zi, 0, 0];
      const B = [cx + rr[j][0], cy + rr[j][1], zj, 1, 0];
      const C = [cx + rr[j][0] * 0.86, cy + rr[j][1] * 0.86, z0 - 0.130, 1, 1];
      const D = [cx + rr[i][0] * 0.86, cy + rr[i][1] * 0.86, z0 - 0.130, 0, 1];
      S.quad(A, B, C, D, MS_TRIM);
    }
    addBox(S, cx, cy, z0 - 0.142, 0.074, 0.060, 0.010, MS_TRIM, 6);
    if (!LOD.detailed) continue;
    for (let k = -1; k <= 1; k++) addBox(S, cx + k * 0.034, cy, z0 - 0.060, 0.005, 0.050, 0.020, MS_CARBON, 4);
    // carbon canard, protruding from the bumper corner
    const cnY = -0.160 + ACT.noseDY;
    addBox(S, cx + sx * 0.078, cnY, faceZF(cx + sx * 0.078, cnY) - 0.020, 0.050, 0.006, 0.042, MS_CARBON, 4);
  }
  if (!LOD.detailed) return;
  // fender vents behind the front wheels — a real aperture in the flank, so the
  // cavity and fins actually read
  for (const sx of [-1, 1]) {
    const ring: number[][] = [];
    const back: number[][] = [];
    const NV = 26;
    for (let i = 0; i < NV; i++) {
      const a = (i / NV) * TAU;
      const zz = VENT_Z + Math.cos(a) * (VENT_HZ + 0.010);
      const vv = VENT_V + Math.sin(a) * (VENT_HV + 0.004);
      surfPoint(zz, vv * sx, _sp1);
      surfNormal(zz, vv * sx, _snv);
      ring.push([_sp1.x + _snv.x * 0.001, _sp1.y + _snv.y * 0.001, _sp1.z, i / NV, 0]);
      back.push([
        _sp1.x - _snv.x * 0.085 - (_sp1.x) * 0.0,
        _sp1.y * 0.6 + VENT_CY * 0.4 - _snv.y * 0.085,
        _sp1.z * 0.75 + VENT_Z * 0.25,
        i / NV, 1,
      ]);
    }
    for (let i = 0; i < NV; i++) {
      const j = (i + 1) % NV;
      if (sx > 0) S.quad(ring[j], ring[i], back[i], back[j], MS_TRIM);
      else S.quad(ring[i], ring[j], back[j], back[i], MS_TRIM);
    }
    // three carbon blades across the mouth (spacing tracks the vent's v half)
    for (let k = -1; k <= 1; k++) {
      surfPoint(VENT_Z, (VENT_V + k * VENT_HV * 0.6) * sx, _sp1);
      surfNormal(VENT_Z, (VENT_V + k * VENT_HV * 0.6) * sx, _snv);
      addBoxM(
        S,
        new THREE.Matrix4().makeTranslation(
          _sp1.x - _snv.x * 0.026, _sp1.y - _snv.y * 0.026, _sp1.z,
        ),
        0.009, 0.010, 0.086, MS_CARBON, 4,
      );
    }
  }
  // bonnet louvres — sitting on the power bulge, not on the centreline height
  for (const sx of [-1, 1]) {
    for (let k = 0; k < 4; k++) {
      const z = 1.28 + k * 0.068;
      const y = surfaceTopYAt(z, sx * 0.44) + 0.001;
      addBoxM(
        S,
        new THREE.Matrix4().makeTranslation(sx * 0.44, y - 0.010, z).multiply(new THREE.Matrix4().makeRotationX(-0.42)),
        0.115, 0.007, 0.024, MS_TRIM, 4,
      );
    }
  }
}

/** Height of the bonnet/roof centreline at z (for placing surface details). */
function surfaceTopY(z: number): number {
  sectionAt(z, _railQ);
  return _railQ[15 * 2 + 1];
}

/**
 * Height of the belt rail at z — the glass sill. Anything that has to stop at
 * the bottom of the side window (the door cards) reads it rather than assuming
 * a constant, because the belt is no longer a constant: it is dropped through
 * the cabin to open the daylight opening up.
 */
function beltY(z: number): number {
  sectionAt(z, _railQ);
  return _railQ[9 * 2 + 1];
}

/**
 * Height of the upper surface at (z, x). The bonnet is crowned, so anything
 * bolted to it off the centreline — the louvres — has to follow the bulge or it
 * sinks into the panel.
 */
function surfaceTopYAt(z: number, x: number): number {
  sectionAt(z, _railQ);
  const beam = Math.max(1e-4, _railQ[12 * 2]);
  // rails 12..15 run from the cant to the centreline; bisect on |x|
  const a = Math.abs(x);
  if (a >= beam) return _railQ[12 * 2 + 1];
  let lo = RAIL_V[12];
  let hi = 1;
  for (let k = 0; k < 18; k++) {
    const mid = (lo + hi) * 0.5;
    profileAt(_railQ, mid, _ptQ);
    if (_ptQ[0] > a) lo = mid;
    else hi = mid;
  }
  profileAt(_railQ, (lo + hi) * 0.5, _ptQ);
  return _ptQ[1];
}

function addMirrors(S: Surf, glass: Surf): void {
  for (const sx of [-1, 1]) {
    const baseZ = 0.285;
    const bx = (flankX(baseZ, 0.442) - 0.014) * sx;
    // WAVE 4 — probe-measured "antenna-stick" fix. The old arm reached 98 mm
    // sideways as a 20×13 mm rod before the pod started at +150 mm: at chase
    // distance that is a one-to-two-pixel line with a blob on the end, which
    // is exactly the outrigger read in shots 01/03/08/09. A production mirror
    // sits on a SHORT cast pedestal: the pod now starts 62 mm off the skin and
    // the mount is a wide flat blade (36×10 mm section over a 40 mm run) that
    // merges into a larger door-skin fairing, so from any distance the
    // silhouette is housing-plus-foot, never rod-plus-lollipop.
    const stalk: THREE.Vector3[] = [
      new THREE.Vector3(bx, 0.448, baseZ),
      new THREE.Vector3(bx + sx * 0.026, 0.466, baseZ + 0.004),
      new THREE.Vector3(bx + sx * 0.052, 0.482, baseZ + 0.008),
    ];
    const up: THREE.Vector3[] = [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, 0)];
    addSweep(S, stalk, up, roundRect(0.036, 0.010, 0.008, 2), MS_TRIM, true, true);
    addBoxM(S, new THREE.Matrix4().makeTranslation(bx + sx * 0.010, 0.446, baseZ), 0.026, 0.030, 0.056, MS_TRIM, 2);

    const cx = bx + sx * 0.108;
    const cy = 0.494;
    // Teardrop pod: full section at the glass, drawn out and dropped forward so
    // the silhouette is a raindrop rather than a box on a stick.
    const zBack = baseZ - 0.048;
    const zFront = baseZ + 0.082;
    const shellRings: number[][][] = [];
    const NM = LOD.detailed ? 8 : 3;
    for (let i = 0; i <= NM; i++) {
      const t = i / NM;
      const zz = lerp(zBack, zFront, t);
      const scale = 1 - 0.62 * Math.pow(t, 1.9);
      // Pod grown 62×42 → 080×050 half-section: with the arm shortened the
      // housing carries the silhouette, and at 124 mm wide it was toy-scale
      // against a 1.9 m door. 160 mm is a real muscle-car pod.
      const rr = roundRect(0.080 * scale, 0.050 * scale, 0.020 * scale + 0.004, LOD.detailed ? 3 : 1);
      const ring: number[][] = [];
      for (const p of rr) ring.push([cx + p[0], cy + p[1] - t * t * 0.014, zz, t, 0]);
      shellRings.push(ring);
    }
    for (let i = 0; i < shellRings.length - 1; i++) {
      const a = shellRings[i];
      const b = shellRings[i + 1];
      for (let j = 0; j < a.length; j++) {
        const j2 = (j + 1) % a.length;
        S.quad(a[j], a[j2], b[j2], b[j], MS_TRIM);
      }
    }
    // rounded nose cap
    const f = shellRings[shellRings.length - 1];
    const fc = [cx, cy - 0.014, zFront + 0.014, 0.5, 0.5];
    for (let j = 0; j < f.length; j++) S.tri(f[j], f[(j + 1) % f.length], fc, MS_TRIM);
    if (!LOD.detailed) continue;
    // mirror face on the rear opening, normal pointing back at the driver
    const b0 = shellRings[0];
    const gc = [cx, cy, zBack - 0.004, 0.5, 0.5];
    for (let j = 0; j < b0.length; j++) {
      const k = (j + 1) % b0.length;
      glass.tri(
        [cx + (b0[k][0] - cx) * 0.88, cy + (b0[k][1] - cy) * 0.88, zBack - 0.002, 0, 0],
        [cx + (b0[j][0] - cx) * 0.88, cy + (b0[j][1] - cy) * 0.88, zBack - 0.002, 1, 0],
        gc, 1,
      );
    }
    // indicator repeater strip on the outboard flank of the pod
    addBox(S, cx + sx * 0.074, cy - 0.022, baseZ - 0.004, 0.008, 0.008, 0.038, MS_BRIGHT, 2);
  }
}

function addExhausts(S: Surf): void {
  const cy = -0.185 + ACT.tailDY;
  for (const cx of [-0.440, -0.318, 0.318, 0.440]) {
    const zTip = faceZR(cx, cy) - 0.004;   // 4 mm proud of the fascia
    // (axial z offset from the tip, radius)
    const prof: [number, number][] = [
      [0.150, 0.042], [0.040, 0.044], [0.010, 0.050], [0.0, 0.056], [-0.004, 0.054],
    ];
    const seg = LOD.detailed ? 20 : 8;
    const rings: number[][][] = [];
    for (const [dz, r] of prof) {
      const ring: number[][] = [];
      for (let i = 0; i <= seg; i++) {
        const a = (i / seg) * TAU;
        ring.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r, zTip + dz, i / seg, r]);
      }
      rings.push(ring);
    }
    for (let k = 0; k < rings.length - 1; k++) {
      for (let i = 0; i < seg; i++) {
        // walked tip-wards (−z), so wind the other way for an outward normal
        S.quad(rings[k][i], rings[k + 1][i], rings[k + 1][i + 1], rings[k][i + 1], MS_BRIGHT);
      }
    }
    // dark bore running back inside
    const last = rings[rings.length - 1];
    const back: number[][] = [];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * TAU;
      back.push([cx + Math.cos(a) * 0.041, cy + Math.sin(a) * 0.041, zTip + 0.120, i / seg, 1]);
    }
    for (let i = 0; i < seg; i++) S.quad(last[i + 1], last[i], back[i], back[i + 1], MS_TRIM);
    addBox(S, cx, cy, zTip + 0.128, 0.042, 0.042, 0.006, MS_TRIM, 2);
  }
}

function addDetailBits(S: Surf): void {
  // flush door pulls
  for (const sx of [-1, 1]) {
    const z = -0.72;
    const y = 0.30;
    const bx = flankX(z, y) * sx;
    // A single flush pull sitting in a recess, not a cluster standing off the
    // skin: the dark box is the cavity, the bright bar the grab edge inside it.
    addBoxM(S, new THREE.Matrix4().makeTranslation(bx - sx * 0.022, y, z), 0.016, 0.024, 0.092, MS_TRIM, 3);
    addBoxM(S, new THREE.Matrix4().makeTranslation(bx - sx * 0.013, y - 0.005, z), 0.008, 0.009, 0.076, MS_BRIGHT, 3);
  }
  // Side badge. Was a single 10 × 42 mm bright bar — "a 6px white smear with no
  // shape". A badge only reads if it has an interior: a dark recess, a chrome
  // surround standing proud of it, and a raised centre bar inside that, so at any
  // distance where it is legible at all there are three values in it rather than
  // one. 62 mm long, which is a real fender badge.
  for (const sx of [-1, 1]) {
    const z = 0.82;
    const y = 0.245;
    const bx = flankX(z, y) * sx;
    const M = (o: number) => new THREE.Matrix4().makeTranslation(bx - sx * o, y, z);
    addBoxM(S, M(0.0035), 0.004, 0.015, 0.062, MS_GAP, 2);
    addBoxM(S, M(0.0015), 0.003, 0.013, 0.058, MS_BRIGHT, 2);
    addBoxM(S, M(-0.0005), 0.002, 0.006, 0.048, MS_GAP, 2);
  }
  // Fuel filler on the LEFT rear quarter: a recessed cup with a flush cap. Along
  // with the door shut it is the detail that says "this panel opens".
  //
  // HANDED, and it was on the wrong side: the x was hard-negated in the belief
  // that −x was the car's left. −x is the RIGHT (see the handedness block), so
  // the filler sat on the driver's-right quarter. It is placed along LEFT_X now.
  {
    const z = -1.30;
    const y = 0.330;
    const sx = LEFT_X;
    const bx = flankX(z, y);
    addBoxM(S, new THREE.Matrix4().makeTranslation(sx * (bx - 0.014), y, z), 0.014, 0.062, 0.062, MS_GAP, 2);
    addBoxM(S, new THREE.Matrix4().makeTranslation(sx * (bx - 0.0055), y, z), 0.005, 0.053, 0.053, MS_BRIGHT, 2);
  }
  // rear badge + numberplate recess, on the fascia face. The recess is GAP
  // black, not satin trim: as satin it returned the sky as a flat light-grey
  // rectangle on the dark chevron panel — "untextured placeholder decals".
  {
    const by = 0.075 + ACT.tailDY;
    const py = -0.075 + ACT.tailDY;
    addBox(S, 0, by, faceZR(0, by) - 0.002, 0.060, 0.024, 0.008, MS_BRIGHT, 2);
    addBox(S, 0, py, faceZR(0, py) + 0.006, 0.155, 0.055, 0.010, MS_GAP, 3);
  }
  // wipers, parked along the cowl
  for (const sx of [-1, 1]) {
    const rail: THREE.Vector3[] = [];
    const up: THREE.Vector3[] = [];
    for (let i = 0; i <= 8; i++) {
      const t = i / 8;
      const x = sx * lerp(0.10, 0.52, t);
      const z = lerp(0.345, 0.300, t);
      const y = surfaceTopY(z) - Math.abs(x) * 0.055;
      rail.push(new THREE.Vector3(x, y + 0.013, z));
      up.push(new THREE.Vector3(0, 1, 0));
    }
    addSweep(S, rail, up, roundRect(0.008, 0.006, 0.003, 2), MS_TRIM, true, true);
  }
  // Roof antenna fin, sitting on the roof rather than floating over it. TRIM,
  // not paint: in body colour it read as "a bare red rod poking from the roof
  // centre" — a production shark fin is moulded black plastic.
  addBoxM(
    S,
    new THREE.Matrix4().makeTranslation(0, surfaceTopY(-0.98) + 0.018, -0.98),
    0.011, 0.028, 0.10, MS_TRIM, 2,
  );
}

// ═══════════════════════════════════════════════════════ lamps

function addHeadlights(S: Surf): void {
  for (const sx of [-1, 1]) {
    const cx = sx * 0.480;
    const cy = 0.185 + ACT.noseDY;
    const cz = faceZF(cx, cy) - 0.098;
    /** Fascia-following z for a point on the lamp mouth. */
    const mouth = (x: number, y: number) => faceZF(x, y);
    // housing recess; outline 14 mm proud of the fascia aperture
    const rr = roundRect(0.159, 0.064, 0.034, 3);
    for (let i = 0; i < rr.length; i++) {
      const j = (i + 1) % rr.length;
      const A = [cx + rr[i][0], cy + rr[i][1] * 1.0, mouth(cx + rr[i][0], cy + rr[i][1]), 0, 0];
      const B = [cx + rr[j][0], cy + rr[j][1] * 1.0, mouth(cx + rr[j][0], cy + rr[j][1]), 1, 0];
      const C = [cx + rr[j][0] * 0.88, cy + rr[j][1] * 0.88, cz - 0.020, 1, 1];
      const D = [cx + rr[i][0] * 0.88, cy + rr[i][1] * 0.88, cz - 0.020, 0, 1];
      S.quad(A, B, C, D, ML_HOUSING);
    }
    addBox(S, cx, cy, cz - 0.032, 0.158, 0.054, 0.012, ML_HOUSING, 4);
    // two projector bowls
    for (const dx of [-0.076, 0.054]) {
      const bx = cx + dx * (sx > 0 ? 1 : -1);
      const prof: number[] = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        prof.push(-0.062 + t * 0.062, 0.006 + Math.pow(t, 0.72) * 0.052);
      }
      const rings: number[][][] = [];
      const seg = 20;
      for (let k = 0; k < prof.length; k += 2) {
        const ring: number[][] = [];
        for (let i = 0; i <= seg; i++) {
          const a = (i / seg) * TAU;
          ring.push([bx + Math.cos(a) * prof[k + 1], cy + Math.sin(a) * prof[k + 1], cz - 0.020 + prof[k] + 0.062, i / seg, k]);
        }
        rings.push(ring);
      }
      for (let k = 0; k < rings.length - 1; k++) {
        for (let i = 0; i < seg; i++) {
          S.quad(rings[k][i + 1], rings[k][i], rings[k + 1][i], rings[k + 1][i + 1], ML_REFLECTOR);
        }
      }
      // projector lens
      const seg2 = 20;
      const lens: number[][] = [];
      for (let i = 0; i <= seg2; i++) {
        const a = (i / seg2) * TAU;
        lens.push([bx + Math.cos(a) * 0.040, cy + Math.sin(a) * 0.040, cz + 0.030, i / seg2, 0]);
      }
      const centre = [bx, cy, cz + 0.046, 0.5, 0.5];
      for (let i = 0; i < seg2; i++) S.tri(lens[i], lens[i + 1], centre, ML_LENS);
      // LED ring
      for (let i = 0; i < seg2; i++) {
        const a0 = (i / seg2) * TAU;
        const a1 = ((i + 1) / seg2) * TAU;
        const r0 = 0.044;
        const r1 = 0.052;
        S.quad(
          [bx + Math.cos(a0) * r0, cy + Math.sin(a0) * r0, cz + 0.026, 0, 0],
          [bx + Math.cos(a1) * r0, cy + Math.sin(a1) * r0, cz + 0.026, 1, 0],
          [bx + Math.cos(a1) * r1, cy + Math.sin(a1) * r1, cz + 0.024, 1, 1],
          [bx + Math.cos(a0) * r1, cy + Math.sin(a0) * r1, cz + 0.024, 0, 1],
          ML_LED,
        );
      }
    }
    // DRL blade along the top of the cluster
    const blade: THREE.Vector3[] = [];
    const up: THREE.Vector3[] = [];
    for (let i = 0; i <= 8; i++) {
      const t = i / 8;
      const x = cx + sx * lerp(-0.16, 0.16, t);
      const z = cz + 0.072 - Math.abs(lerp(-0.16, 0.16, t)) * 0.30;
      blade.push(new THREE.Vector3(x, cy + 0.052 + t * 0.006, z));
      up.push(new THREE.Vector3(0, 1, 0));
    }
    addSweep(S, blade, up, [[-0.007, 0], [0.007, 0], [0.007, 0.013], [-0.007, 0.013]], ML_LED, true, true);
    // outer cover lens — ML_COVER, not ML_LENS: clear glass that stays clear
    // at night while the projector lenses and LED ring behind it do the glowing.
    const cov = roundRect(0.176, 0.060, 0.036, 3);
    const covC = [cx, cy, faceZF(cx, cy) + 0.004, 0.5, 0.5];
    for (let i = 0; i < cov.length; i++) {
      const j = (i + 1) % cov.length;
      const A = [cx + cov[i][0], cy + cov[i][1], faceZF(cx + cov[i][0], cy + cov[i][1]) - 0.002, 0, 0];
      const B = [cx + cov[j][0], cy + cov[j][1], faceZF(cx + cov[j][0], cy + cov[j][1]) - 0.002, 1, 0];
      S.tri(A, B, covC, ML_COVER);
    }
  }
}

/**
 * Rear lamp clusters.
 *
 * The pass-02 noon frame caught one cluster rendering as three blazing white
 * quads while the other rendered as three red lenses in a dark housing. The
 * geometry is provably mirror-symmetric — one loop, one translation — so it was
 * never a modelling asymmetry: the three reflector cups shared the HEADLAMP
 * reflector, a roughness-0.055 metal mirror at envMapIntensity 1.6, and the
 * off-axis noon sun landed its specular lobe inside one cluster's cones and not
 * the other's. Bloom then finished the job.
 *
 * A tail lamp is not a mirror. The cups now use a fluted, red-tinted reflector
 * that cannot reach white under any sky, the lens carries a real Fresnel alpha
 * so it stays a deep ruby pane over the elements at every angle, and the whole
 * assembly is driven from one emissive state so all six elements move together.
 */
function addTaillights(S: Surf): void {
  const cy = 0.185 + ACT.tailDY;
  /** Fascia-following mouth plane, 2 mm inside the skin. */
  const mz = (x: number, y: number) => faceZR(x, y) + 0.002;
  for (const sx of [-1, 1]) {
    const cx = sx * 0.470;
    const zc = mz(cx, cy);
    // outline 14 mm proud of the aperture so the cut edge is covered
    const rr = roundRect(0.248, 0.056, 0.030, 3);
    for (let i = 0; i < rr.length; i++) {
      const j = (i + 1) % rr.length;
      const A = [cx + rr[i][0], cy + rr[i][1], mz(cx + rr[i][0], cy + rr[i][1]), 0, 0];
      const B = [cx + rr[j][0], cy + rr[j][1], mz(cx + rr[j][0], cy + rr[j][1]), 1, 0];
      const C = [cx + rr[j][0] * 0.9, cy + rr[j][1] * 0.9, zc + 0.080, 1, 1];
      const D = [cx + rr[i][0] * 0.9, cy + rr[i][1] * 0.9, zc + 0.080, 0, 1];
      S.quad(B, A, D, C, ML_HOUSING);
    }
    addBox(S, cx, cy, zc + 0.088, 0.226, 0.048, 0.008, ML_HOUSING, 5);
    // Bezel standing proud of the housing mouth. Without it the lamp is a black
    // rectangle by day, which is what made these read as radiator grilles.
    const bez = roundRect(0.254, 0.060, 0.032, 3);
    const bin = roundRect(0.238, 0.048, 0.028, 3);
    for (let i = 0; i < bez.length; i++) {
      const j = (i + 1) % bez.length;
      S.quad(
        [cx + bez[i][0], cy + bez[i][1], mz(cx + bez[i][0], cy + bez[i][1]) - 0.008, 0, 0],
        [cx + bez[j][0], cy + bez[j][1], mz(cx + bez[j][0], cy + bez[j][1]) - 0.008, 1, 0],
        [cx + bin[j][0], cy + bin[j][1], zc + 0.012, 1, 1],
        [cx + bin[i][0], cy + bin[i][1], zc + 0.012, 0, 1],
        ML_BEZEL,
      );
    }
    // Three reflector cups, each with its own LED element inside it, rather than
    // five identical blocks in a row (the "ladder"). Fluted: alternate ring
    // points step in and out so the cup breaks the sun into many small facets
    // instead of one mirror lobe.
    for (let k = -1; k <= 1; k++) {
      const ex = cx + k * 0.122;
      const cup = roundRect(0.052, 0.034, 0.020, 4);
      for (let i = 0; i < cup.length; i++) {
        const j = (i + 1) % cup.length;
        const fi = i & 1 ? 0.36 : 0.48;
        const fj = j & 1 ? 0.36 : 0.48;
        S.quad(
          [ex + cup[j][0], cy + cup[j][1], zc + 0.014, 0, 0],
          [ex + cup[i][0], cy + cup[i][1], zc + 0.014, 1, 0],
          [ex + cup[i][0] * fi, cy + cup[i][1] * fi, zc + 0.062, 1, 1],
          [ex + cup[j][0] * fj, cy + cup[j][1] * fj, zc + 0.062, 0, 1],
          ML_TAIL_REFL,
        );
      }
      addBox(S, ex, cy, zc + 0.052, 0.030, 0.020, 0.008, ML_TAIL, 3);
    }
    // reversing light at the inboard end of each cluster
    addBox(S, cx - sx * 0.198, cy, zc + 0.044, 0.026, 0.018, 0.010, ML_REVERSE, 2);
    // outer lens, slightly domed
    const lensC = [cx, cy, zc - 0.016, 0.5, 0.5];
    for (let i = 0; i < rr.length; i++) {
      const j = (i + 1) % rr.length;
      const A = [cx + rr[i][0], cy + rr[i][1], mz(cx + rr[i][0], cy + rr[i][1]), 0, 0];
      const B = [cx + rr[j][0], cy + rr[j][1], mz(cx + rr[j][0], cy + rr[j][1]), 1, 0];
      S.tri(B, A, lensC, ML_TAIL_LENS);
    }
  }
  // Trim spine joining the two clusters. Only the 6 mm core is emissive — the
  // old full-width bar blew out to one solid orange slab under bloom.
  const sz = mz(0, cy);
  addBox(S, 0, cy, sz + 0.006, 0.255, 0.014, 0.010, ML_BEZEL, 6);
  addBox(S, 0, cy, sz - 0.001, 0.235, 0.006, 0.008, ML_TAIL, 6);
}

// ═══════════════════════════════════════════════════════ wheels

function buildWheelGeometry(front: boolean): { surf: Surf; caliper: Surf } {
  const S = new Surf();
  const C = new Surf();
  const R = front ? WHEEL_R_F : WHEEL_R_R;
  const W = front ? TYRE_W_F : TYRE_W_R;
  const hw = W * 0.5;
  const rimR = front ? 0.2465 : 0.2515; // 19.5" / 20"
  const SEG = LOD.wheelSeg;

  // ── tyre: half section mirrored, bulging sidewall + treaded band ──────────
  // Radius must climb monotonically from the bead to the tread; the *bulge* is
  // axial, which is what a loaded sidewall actually does.
  // THREE revolves, not one: the sidewalls carry MW_WALL (smooth rubber, no
  // map — see the slot comment) and only the crown band carries the treaded
  // MW_TYRE material. The boundary points are shared so the silhouette is the
  // same closed profile as before; the material seam lands on the modelled
  // shoulder edge, where a real tyre's tread actually ends.
  const sidewall: [number, number][] = [
    [-hw * 0.78, rimR - 0.004],
    [-hw * 0.96, rimR + 0.012],
    [-hw * 1.045, rimR + 0.038],
    [-hw * 1.055, rimR + 0.065],
    [-hw * 1.00, R - 0.026],
    [-hw * 0.88, R - 0.009],
    [-hw * 0.66, R - 0.001],
  ];
  // Tread band with two MODELLED circumferential grooves. The normal map alone
  // gave the band no silhouette, which is a large part of why the tyres read as
  // "flat-sided black tori": a real tyre breaks the light along the crown, and
  // at the angles this car is photographed from the crown is the only part of
  // the tread you ever see. 5 mm deep, 9 mm wide, at ±30 % of the section.
  const gd = 0.005;
  const tread: [number, number][] = LOD.detailed
    ? [
      [-hw * 0.44, R + 0.0015],
      [-hw * 0.34, R + 0.0015],
      [-hw * 0.30, R - gd],
      [-hw * 0.24, R - gd],
      [-hw * 0.20, R + TREAD_PROUD * 0.82],
      [0, R + TREAD_PROUD],
      [hw * 0.20, R + TREAD_PROUD * 0.82],
      [hw * 0.24, R - gd],
      [hw * 0.30, R - gd],
      [hw * 0.34, R + 0.0015],
      [hw * 0.44, R + 0.0015],
    ]
    // Rival: the crown and both shoulders, without the two modelled
    // circumferential grooves. The grooves are a 5 mm silhouette break that reads
    // at hero framing and nowhere else; the crown and the shoulder radius are what
    // stop the tyre being a flat-sided torus, and those stay.
    : [
      [-hw * 0.44, R + 0.0015],
      [-hw * 0.24, R + TREAD_PROUD * 0.82],
      [0, R + TREAD_PROUD],
      [hw * 0.24, R + TREAD_PROUD * 0.82],
      [hw * 0.44, R + 0.0015],
    ];
  // Inboard sidewall: bead to shoulder. v values are irrelevant on the map-free
  // wall material but must exist one-per-point (addRevolveX reads vAt[k]).
  {
    const p: number[] = [];
    for (const [x, r] of sidewall) p.push(x, r);
    addRevolveX(S, p, SEG, MW_WALL, { uRep: 5, vScale: 1, vAt: [1.42, 1.30, 1.18, 1.08, 1.00, 0.94, 0.88] });
  }
  // Tread band, bridged to both shoulder points so the profile stays closed.
  // V is placed by hand so the moulded circumferential grooves and both
  // shoulders land where the tyre texture actually draws them.
  {
    const p: number[] = [-hw * 0.66, R - 0.001];
    for (const [x, r] of tread) p.push(x, r);
    p.push(hw * 0.66, R - 0.001);
    const treadV = LOD.detailed
      ? [0.88, 0.70, 0.62, 0.60, 0.56, 0.54, 0.50, 0.46, 0.44, 0.40, 0.38, 0.30, 0.12]
      : [0.88, 0.70, 0.62, 0.50, 0.38, 0.30, 0.12];
    addRevolveX(S, p, SEG, MW_TYRE, { uRep: 5, vScale: 1, vAt: treadV });
  }
  // Outboard sidewall: shoulder back down to the bead (mirror of the inboard).
  {
    const p: number[] = [];
    for (let i = sidewall.length - 1; i >= 0; i--) p.push(-sidewall[i][0], sidewall[i][1]);
    addRevolveX(S, p, SEG, MW_WALL, { uRep: 5, vScale: 1, vAt: [0.12, 0.06, 0.00, -0.08, -0.18, -0.30, -0.42] });
  }

  // ── rim barrel (seen from the inside, through the spokes) ─────────────────
  const barrel: number[] = [
    -hw * 0.86, rimR + 0.004,
    -hw * 0.90, rimR - 0.004,
    -hw * 0.84, rimR - 0.014,
    -hw * 0.50, rimR - 0.026,
    -hw * 0.05, rimR - 0.030,
    hw * 0.45, rimR - 0.022,
    hw * 0.76, rimR - 0.014,
    hw * 0.86, rimR - 0.004,
    hw * 0.90, rimR + 0.005,
  ];
  addRevolveX(S, barrel, SEG, MW_BARREL, { uRep: 1, vScale: 6, inward: true });
  // polished outboard lip, facing out
  addRevolveX(S, [hw * 0.74, rimR + 0.006, hw * 0.84, rimR + 0.011, hw * 0.90, rimR + 0.005], SEG, MW_ALLOY, { vScale: 6, inward: true });
  // Moulded sidewall rib. At 3 m this is the difference between a tyre and a
  // black torus: it catches a soft line of light all the way round the sidewall,
  // and it is where a real casing carries its lettering.
  {
    const ribProf: number[] = [
      hw * 0.996, rimR + 0.046,
      hw * 1.032, rimR + 0.060,
      hw * 1.032, rimR + 0.086,
      hw * 0.998, rimR + 0.100,
    ];
    addRevolveX(S, ribProf, Math.max(LOD.detailed ? 20 : 12, SEG >> 1), MW_WALL, { uRep: 4, vScale: 1 });
    const mirrored: number[] = [];
    for (let i = ribProf.length - 2; i >= 0; i -= 2) mirrored.push(-ribProf[i], ribProf[i + 1]);
    addRevolveX(S, mirrored, Math.max(LOD.detailed ? 20 : 12, SEG >> 1), MW_WALL, { uRep: 4, vScale: 1, inward: true });
  }

  // Valve stem, in the barrel between two spokes. 12 mm of geometry, called out
  // by name in two findings, and the kind of thing whose absence is felt as
  // "generated" long before it is consciously noticed. Sub-pixel on a rival.
  if (LOD.detailed) {
    const va = 0.55;
    const vr = rimR - 0.026;
    addBoxM(
      S,
      new THREE.Matrix4()
        .makeTranslation(hw * 0.30, Math.cos(va) * vr, Math.sin(va) * vr)
        .multiply(new THREE.Matrix4().makeRotationY(Math.PI / 2)),
      0.0055, 0.0055, 0.013, MW_HUB, 2,
    );
  }

  // ── hub barrel + centre lock ──────────────────────────────────────────────
  const hubX = -hw * 0.20;
  const hub: number[] = [
    -hw * 0.36, 0.076,
    hubX - 0.010, 0.070,
    hubX + 0.014, 0.058,
    hubX + 0.042, 0.052,
  ];
  addRevolveX(S, hub, Math.max(14, SEG >> 1), MW_HUB, { vScale: 6 });
  // centre-lock nut (hex) + cap — hero only; the hub revolve already closes the
  // centre of the wheel, so a rival loses a fastener, not a hole.
  const nutX = hubX + 0.042;
  const hexR = 0.046;
  const hexPts: number[][] = [];
  for (let i = 0; LOD.detailed && i < 6; i++) {
    const a = (i / 6) * TAU + 0.26;
    hexPts.push([Math.cos(a) * hexR, Math.sin(a) * hexR]);
  }
  for (let i = 0; i < hexPts.length; i++) {
    const j = (i + 1) % 6;
    const A = [nutX, hexPts[i][0], hexPts[i][1], 0, 0];
    const B = [nutX, hexPts[j][0], hexPts[j][1], 1, 0];
    const Cc = [nutX + 0.026, hexPts[j][0] * 0.92, hexPts[j][1] * 0.92, 1, 1];
    const D = [nutX + 0.026, hexPts[i][0] * 0.92, hexPts[i][1] * 0.92, 0, 1];
    S.quad(A, B, Cc, D, MW_HUB);
    S.tri(
      [nutX + 0.026, hexPts[i][0] * 0.92, hexPts[i][1] * 0.92, 0, 0],
      [nutX + 0.026, hexPts[j][0] * 0.92, hexPts[j][1] * 0.92, 1, 0],
      [nutX + 0.030, 0, 0, 0.5, 0.5], MW_HUB,
    );
  }

  // ── spokes: 10 blades, dished so the face reaches the outboard rim lip ────
  const NSPOKE = LOD.spokes;
  const spokeR0 = 0.068;
  const spokeR1 = rimR - 0.024;
  for (let s = 0; s < NSPOKE; s++) {
    const base = (s / NSPOKE) * TAU;
    const rings: number[][][] = [];
    const STEPS = LOD.spokeSteps;
    for (let i = 0; i <= STEPS; i++) {
      const t = i / STEPS;
      const r = lerp(spokeR0, spokeR1, t);
      // a touch of twist, and a concave dish out to the rim flange
      const ang = base + (1 - t) * 0.085;
      const x = lerp(-hw * 0.20, hw * 0.62, Math.pow(t, 1.25));
      // tangential half-width must stay well inside the 36° spoke pitch.
      // Widened ~15% for pass 01 ("narrow spoke gaps in the rim mesh"): the
      // gaps between blades were wider than the blades themselves, which is
      // half of why the wheel read see-through.
      const halfW = Math.min(lerp(0.019, 0.059, Math.pow(t, 0.8)), r * 0.44);
      const halfT = lerp(0.017, 0.009, t);
      const ring: number[][] = [];
      const sect = roundRect(halfW, halfT, Math.min(halfW, halfT) * 0.55, 2);
      for (const p of sect) {
        // p[0] = tangential arc offset, p[1] = axial
        const aa = ang + p[0] / r;
        ring.push([x + p[1], Math.cos(aa) * r, Math.sin(aa) * r, t, 0]);
      }
      rings.push(ring);
    }
    for (let i = 0; i < rings.length - 1; i++) {
      const a = rings[i];
      const b = rings[i + 1];
      for (let j = 0; j < a.length; j++) {
        const j2 = (j + 1) % a.length;
        S.quad(a[j], a[j2], b[j2], b[j], MW_ALLOY);
      }
    }
    // cap the outer face of each spoke into the rim
    const e = rings[rings.length - 1];
    let cx = 0, cy = 0, cz = 0;
    for (const p of e) { cx += p[0]; cy += p[1]; cz += p[2]; }
    const ctr = [cx / e.length, cy / e.length, cz / e.length, 0.5, 0.5];
    for (let j = 0; j < e.length; j++) S.tri(e[(j + 1) % e.length], e[j], ctr, MW_ALLOY);
    const f = rings[0];
    cx = 0; cy = 0; cz = 0;
    for (const p of f) { cx += p[0]; cy += p[1]; cz += p[2]; }
    const ctr2 = [cx / f.length, cy / f.length, cz / f.length, 0.5, 0.5];
    for (let j = 0; j < f.length; j++) S.tri(f[j], f[(j + 1) % f.length], ctr2, MW_ALLOY);
  }

  // ── brake disc: drilled + vented ──────────────────────────────────────────
  const discRo = front ? 0.198 : 0.188;
  const discRi = front ? 0.128 : 0.122;
  const hatR = 0.088;
  const halfT = 0.017;
  const holeR = 0.0048;
  const holes: [number, number][] = []; // (angle, radius)
  const ARMS = 6;
  const PER = 6;
  for (let arm = 0; arm < ARMS; arm++) {
    for (let k = 0; k < PER; k++) {
      const t = (k + 0.5) / PER;
      holes.push([(arm / ARMS) * TAU + t * 0.55, lerp(discRi + 0.012, discRo - 0.014, t)]);
    }
  }
  const inHole = (ang: number, r: number): boolean => {
    if (!LOD.drilled) return false;
    for (let i = 0; i < holes.length; i++) {
      const ha = holes[i][0];
      const hr = holes[i][1];
      let da = ang - ha;
      while (da > Math.PI) da -= TAU;
      while (da < -Math.PI) da += TAU;
      const dx = da * hr;
      const dy = r - hr;
      if (dx * dx + dy * dy < holeR * holeR) return true;
    }
    return false;
  };
  const ANG = LOD.discAng;
  const RAD = LOD.discRad;
  for (const face of [-1, 1]) {
    const x = face * halfT;
    for (let ai = 0; ai < ANG; ai++) {
      for (let ri = 0; ri < RAD; ri++) {
        const a0 = (ai / ANG) * TAU;
        const a1 = ((ai + 1) / ANG) * TAU;
        const r0 = lerp(discRi, discRo, ri / RAD);
        const r1 = lerp(discRi, discRo, (ri + 1) / RAD);
        const c00 = inHole(a0, r0), c01 = inHole(a1, r0), c10 = inHole(a0, r1), c11 = inHole(a1, r1);
        const cm = inHole((a0 + a1) * 0.5, (r0 + r1) * 0.5);
        const mk = (aa: number, rr: number): number[] => [x, Math.cos(aa) * rr, Math.sin(aa) * rr, aa / TAU, rr];
        if (!c00 && !c01 && !c10 && !c11 && !cm) {
          if (face > 0) S.quad(mk(a1, r0), mk(a0, r0), mk(a0, r1), mk(a1, r1), MW_DISC);
          else S.quad(mk(a0, r0), mk(a1, r0), mk(a1, r1), mk(a0, r1), MW_DISC);
        } else if (c00 && c01 && c10 && c11) {
          continue;
        } else {
          for (let su = 0; su < 3; su++) {
            for (let sv = 0; sv < 3; sv++) {
              const aa0 = lerp(a0, a1, su / 3), aa1 = lerp(a0, a1, (su + 1) / 3);
              const rr0 = lerp(r0, r1, sv / 3), rr1 = lerp(r0, r1, (sv + 1) / 3);
              if (inHole((aa0 + aa1) * 0.5, (rr0 + rr1) * 0.5)) continue;
              if (face > 0) S.quad(mk(aa1, rr0), mk(aa0, rr0), mk(aa0, rr1), mk(aa1, rr1), MW_DISC);
              else S.quad(mk(aa0, rr0), mk(aa1, rr0), mk(aa1, rr1), mk(aa0, rr1), MW_DISC);
            }
          }
        }
      }
    }
  }
  // hole barrels
  for (const [ha, hr] of LOD.drilled ? holes : []) {
    const seg = 8;
    for (let i = 0; i < seg; i++) {
      const t0 = (i / seg) * TAU;
      const t1 = ((i + 1) / seg) * TAU;
      const p = (t: number, x: number): number[] => {
        const da = (Math.cos(t) * holeR) / hr;
        const rr = hr + Math.sin(t) * holeR;
        return [x, Math.cos(ha + da) * rr, Math.sin(ha + da) * rr, t / TAU, x];
      };
      S.quad(p(t0, halfT), p(t0, -halfT), p(t1, -halfT), p(t1, halfT), MW_DISC);
    }
  }
  // outer edge + vanes + hat
  const EDGE = Math.max(24, SEG);
  for (let i = 0; i < EDGE; i++) {
    const a0 = (i / EDGE) * TAU;
    const a1 = ((i + 1) / EDGE) * TAU;
    const e = (a: number, x: number): number[] => [x, Math.cos(a) * discRo, Math.sin(a) * discRo, a / TAU, x];
    S.quad(e(a0, halfT), e(a0, -halfT), e(a1, -halfT), e(a1, halfT), MW_DISC);
  }
  const VANES = LOD.detailed ? (LOD.detail < 0.7 ? 16 : 34) : 0;
  for (let i = 0; i < VANES; i++) {
    const a = (i / VANES) * TAU + 0.05;
    const M = new THREE.Matrix4().makeRotationX(a).multiply(new THREE.Matrix4().makeTranslation(0, (discRi + discRo) * 0.5, 0));
    addBoxM(S, M, halfT * 0.86, (discRo - discRi) * 0.46, 0.004, MW_DISC, 2);
  }
  const hat: number[] = [
    hubX - 0.055, hatR,
    hubX - 0.030, hatR + 0.002,
    hubX - 0.014, hatR + 0.020,
    hubX - 0.006, discRi - 0.004,
    -0.020, discRi + 0.002,
  ];
  addRevolveX(S, hat, Math.max(18, (SEG * 5) >> 3), MW_HUB, { vScale: 6, inward: true });

  // ── inboard dust shield: the wheel must be light-tight ────────────────────
  // Pass 09 shot 08 caught the low sun shining straight THROUGH the rear rim:
  // the disc only blocks r < discRo (0.198) and the barrel only starts at
  // rimR − 0.030 (≈0.22), so an 18 mm annular gap — plus the whole open inboard
  // face — let light from behind the wheel exit between the spokes. One dark
  // annulus spanning hat to barrel closes every such path. MW_BARREL is
  // DoubleSide, so a single winding is enough; ~2·SEG triangles per wheel.
  {
    const shX = -hw * 0.60;
    const NSH = Math.max(24, SEG >> 1);
    const shR0 = 0.075;
    const shR1 = rimR - 0.022;
    for (let i = 0; i < NSH; i++) {
      const a0 = (i / NSH) * TAU;
      const a1 = ((i + 1) / NSH) * TAU;
      const mk = (a: number, r: number): number[] => [shX, Math.cos(a) * r, Math.sin(a) * r, a / TAU, r];
      S.quad(mk(a1, shR0), mk(a0, shR0), mk(a0, shR1), mk(a1, shR1), MW_BARREL);
    }
  }

  // ── caliper (does not spin, and is not inside the mirroring group) ────────
  // Ring angle 0 is straight up and 90° is straight ahead, so a trailing-upper
  // caliper lives between 282° and 346°. The shape is symmetric about the wheel
  // plane, which is why one geometry serves both sides.
  if (!LOD.detailed) return { surf: S, caliper: C };
  const calA0 = 282 * DEG;
  const calA1 = 346 * DEG;
  const calRi = discRi + 0.006;
  // must clear the rim barrel (rimR − 0.030) and stay inboard of the spokes
  const calRo = Math.min(discRo + 0.009, rimR - 0.040);
  for (const side of [-1, 1]) {
    const x = side * (halfT + 0.019);
    const rings: number[][][] = [];
    const NA = 14;
    for (let i = 0; i <= NA; i++) {
      const a = lerp(calA0, calA1, i / NA);
      const ring: number[][] = [];
      const sect: [number, number][] = [
        [calRi, -0.014], [calRo - 0.012, -0.016], [calRo, -0.006], [calRo, 0.012], [calRi + 0.010, 0.014],
      ];
      for (const [r, dx] of sect) {
        ring.push([x + dx * side, Math.cos(a) * r, Math.sin(a) * r, i / NA, r]);
      }
      rings.push(ring);
    }
    for (let i = 0; i < NA; i++) {
      const a = rings[i];
      const b = rings[i + 1];
      for (let j = 0; j < a.length - 1; j++) {
        if (side > 0) C.quad(a[j + 1], a[j], b[j], b[j + 1], MW_ALLOY);
        else C.quad(a[j], a[j + 1], b[j + 1], b[j], MW_ALLOY);
      }
    }
    // caps
    for (const e of [0, NA]) {
      const r = rings[e];
      for (let j = 0; j < r.length - 2; j++) {
        if ((e === 0) === (side > 0)) C.tri(r[0], r[j + 2], r[j + 1], MW_ALLOY);
        else C.tri(r[0], r[j + 1], r[j + 2], MW_ALLOY);
      }
    }
    // pistons
    for (let k = 0; k < 3; k++) {
      const a = lerp(calA0 + 0.10, calA1 - 0.10, k / 2);
      const rr = (calRi + calRo) * 0.5;
      const M = new THREE.Matrix4()
        .makeTranslation(x - side * 0.014, Math.cos(a) * rr, Math.sin(a) * rr)
        .multiply(new THREE.Matrix4().makeRotationY(Math.PI / 2));
      addBoxM(C, M, 0.008, 0.019, 0.019, MW_HUB, 2);
    }
  }
  // bridge
  for (let k = 0; k < 3; k++) {
    const a = lerp(calA0 + 0.12, calA1 - 0.12, k / 2);
    const M = new THREE.Matrix4().makeRotationX(a).multiply(new THREE.Matrix4().makeTranslation(0, calRo - 0.010, 0));
    addBoxM(C, M, halfT + 0.030, 0.010, 0.016, MW_ALLOY, 2);
  }

  return { surf: S, caliper: C };
}

// ═══════════════════════════════════════════════════════ interior

interface Cockpit {
  surf: Surf;
  steeringPivot: THREE.Object3D;
  clusterMat: THREE.MeshStandardMaterial;
}

function buildSteeringWheel(): Surf {
  const S = new Surf();
  const RIM = 0.172;
  const TUBE = 0.0165;
  const N = 44;
  const rail: THREE.Vector3[] = [];
  const up: THREE.Vector3[] = [];
  for (let i = 0; i <= N; i++) {
    const a = (i / N) * TAU;
    let r = RIM;
    // flat bottom
    const s = Math.sin(a);
    if (s < -0.55) r = RIM * (-0.55 / s) * 0.995;
    rail.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r));
    up.push(new THREE.Vector3(0, 1, 0));
  }
  const sect: number[][] = [];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * TAU;
    sect.push([Math.cos(a) * TUBE, Math.sin(a) * TUBE * 0.86]);
  }
  // Leather rim, not suede: a wheel rim is the most handled surface in the car
  // and reads as a soft mid-gloss, never as flat matte cloth.
  addSweep(S, rail, up, sect, MI_LEATHER, true);
  // three spokes (flat bottom design: 3 o'clock, 9 o'clock, 6 o'clock)
  for (const a of [0, Math.PI, -Math.PI / 2]) {
    const r0 = 0.040;
    const r1 = RIM - 0.010;
    const A: THREE.Vector3[] = [
      new THREE.Vector3(Math.cos(a) * r0, -0.006, Math.sin(a) * r0),
      new THREE.Vector3(Math.cos(a) * ((r0 + r1) * 0.5), -0.010, Math.sin(a) * ((r0 + r1) * 0.5)),
      new THREE.Vector3(Math.cos(a) * r1, -0.002, Math.sin(a) * r1),
    ];
    const U = [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, 0)];
    // Satin gunmetal, not powder-coat cage black: at cockpit-camera distance the
    // spokes are the one place the wheel can show a metal identity against the
    // leather rim — "brushed-metal spokes" is a named critic ask.
    addSweep(S, A, U, roundRect(0.026, 0.010, 0.006, 2), MI_METAL, true, true);
  }
  // hub / airbag boss
  const boss: number[][][] = [];
  for (let i = 0; i <= 4; i++) {
    const t = i / 4;
    const rr = roundRect(0.052 * (1 - t * 0.18), 0.044 * (1 - t * 0.18), 0.018, 3);
    const ring: number[][] = [];
    for (const p of rr) ring.push([p[0], -0.020 + t * 0.032, p[1], t, 0]);
    boss.push(ring);
  }
  // Dark moulded centre pad, NOT leather: sharing the espresso hide slot made
  // the hub render as one big beige slab filling the middle of the cockpit
  // frame ("smooth beige torus with flat grey slab spokes").
  for (let i = 0; i < boss.length - 1; i++) {
    const a = boss[i];
    const b = boss[i + 1];
    for (let j = 0; j < a.length; j++) {
      const j2 = (j + 1) % a.length;
      S.quad(a[j2], a[j], b[j], b[j2], MI_PLASTIC);
    }
  }
  const top = boss[boss.length - 1];
  for (let j = 1; j < top.length - 1; j++) S.tri(top[0], top[j + 1], top[j], MI_PLASTIC);
  // paddle shifters
  for (const sx of [-1, 1]) {
    addBoxM(
      S,
      new THREE.Matrix4().makeTranslation(sx * 0.085, -0.048, 0.006).multiply(new THREE.Matrix4().makeRotationZ(sx * 0.22)),
      0.014, 0.048, 0.006, MI_CARBON, 2,
    );
  }
  // 12-o'clock centre marker: red stitching-band material, the classic race-car
  // rim stripe — one small hue accent that instantly reads "steering wheel".
  addBox(S, 0, 0.006, RIM - 0.002, 0.014, 0.004, 0.010, MI_BELT, 2);
  return S;
}

function buildSeat(S: Surf, cx: number): void {
  // cushion + backrest, each a lofted set of rings with bolsters
  const cushRings: number[][][] = [];
  const NC = LOD.seatRings;
  for (let i = 0; i <= NC; i++) {
    const t = i / NC;
    const z = lerp(-0.30, 0.20, t);
    const y = -0.196 + Math.pow(t, 2.0) * 0.030;
    const halfW = lerp(0.215, 0.230, Math.sin(t * Math.PI * 0.8));
    const bolster = 0.048 * smoothstep(0.05, 0.55, t);
    const ring: number[][] = [];
    const K = 17;
    for (let j = 0; j < K; j++) {
      const u = j / (K - 1);
      const a = (u - 0.5) * 2;
      const w = halfW * Math.sign(a) * Math.pow(Math.abs(a), 0.72);
      const lift = bolster * Math.pow(Math.abs(a), 3.0) + 0.030 * (1 - Math.abs(a) * Math.abs(a)) * 0;
      ring.push([cx + w, y + lift + 0.018 * (1 - a * a), z, t, u]);
    }
    cushRings.push(ring);
  }
  for (let i = 0; i < cushRings.length - 1; i++) {
    for (let j = 0; j < cushRings[i].length - 1; j++) {
      S.quad(cushRings[i][j], cushRings[i + 1][j], cushRings[i + 1][j + 1], cushRings[i][j + 1], MI_LEATHER);
    }
  }
  // backrest
  const backRings: number[][][] = [];
  const NB = Math.round(LOD.seatRings * 1.4);
  for (let i = 0; i <= NB; i++) {
    const t = i / NB;
    const y = lerp(-0.185, 0.352, t);
    const z = lerp(-0.300, -0.400, Math.pow(t, 1.15));
    const halfW = lerp(0.225, 0.150, smoothstep(0.35, 1, t));
    const bolster = lerp(0.055, 0.030, t);
    const ring: number[][] = [];
    const K = 17;
    for (let j = 0; j < K; j++) {
      const u = j / (K - 1);
      const a = (u - 0.5) * 2;
      const w = halfW * Math.sign(a) * Math.pow(Math.abs(a), 0.75);
      const fwd = bolster * Math.pow(Math.abs(a), 2.6);
      ring.push([cx + w, y, z + fwd + 0.020 * (1 - a * a), t, u]);
    }
    backRings.push(ring);
  }
  for (let i = 0; i < backRings.length - 1; i++) {
    for (let j = 0; j < backRings[i].length - 1; j++) {
      S.quad(backRings[i][j], backRings[i][j + 1], backRings[i + 1][j + 1], backRings[i + 1][j], MI_LEATHER);
    }
  }
  // carbon shell behind the backrest
  for (let i = 0; i < backRings.length - 1; i++) {
    const a = backRings[i];
    const b = backRings[i + 1];
    const A = [a[0][0], a[0][1], a[0][2] - 0.030, 0, 0];
    const B = [a[a.length - 1][0], a[a.length - 1][1], a[a.length - 1][2] - 0.030, 1, 0];
    const Cc = [b[b.length - 1][0], b[b.length - 1][1], b[b.length - 1][2] - 0.030, 1, 1];
    const D = [b[0][0], b[0][1], b[0][2] - 0.030, 0, 1];
    S.quad(A, B, Cc, D, MI_CARBON);
    S.quad([a[0][0], a[0][1], a[0][2], 0, 0], A, D, [b[0][0], b[0][1], b[0][2], 0, 1], MI_CARBON);
    S.quad(B, [a[a.length - 1][0], a[a.length - 1][1], a[a.length - 1][2], 1, 0], [b[b.length - 1][0], b[b.length - 1][1], b[b.length - 1][2], 1, 1], Cc, MI_CARBON);
  }
  // headrest cut-outs / harness slots
  for (const sx of [-1, 1]) addBox(S, cx + sx * 0.062, 0.258, -0.395, 0.020, 0.028, 0.014, MI_PLASTIC, 2);
  // seat rails
  for (const sx of [-1, 1]) addBox(S, cx + sx * 0.135, -0.282, -0.075, 0.014, 0.020, 0.185, MI_METAL, 3);
}

function buildCockpit(): Cockpit {
  const S = new Surf();
  // HANDEDNESS. These used to be hard-coded −0.37 / +0.37 in the belief that −x
  // was the car's left; −x is the driver's RIGHT (see the handedness block), so
  // the whole cabin — seat, wheel, column, binnacle, pedals, dead pedal — was
  // mirrored and the cockpit camera looked out of the passenger's eye. The cabin
  // was internally coherent, so ONE sign fixes all of it: every offset below is
  // relative to `driverX`, and the two genuinely handed offsets (the handbrake on
  // the tunnel and the dead pedal outboard of the clutch) are written along
  // ±RIGHT_X rather than as bare +x.
  const driverX = DRIVER_X;
  const paxX = PAX_X;
  const floorY = -0.298;
  const DASH = DASH_LIFT;   // dashboard/console lift so the eye clears the cowl

  // ── floor pan, firewall, rear bulkhead, transmission tunnel ───────────────
  S.quad(
    [-0.78, floorY, 0.42, 0, 1], [0.78, floorY, 0.42, 1, 1],
    [0.78, floorY, -1.02, 1, 0], [-0.78, floorY, -1.02, 0, 0], MI_PLASTIC,
  );
  addBox(S, 0, floorY + 0.075, -0.30, 0.135, 0.075, 0.72, MI_CARBON, 3);
  // firewall
  S.quad(
    [-0.78, floorY, 0.42, 0, 0], [-0.80, 0.40, 0.45, 0, 1],
    [0.80, 0.40, 0.45, 1, 1], [0.78, floorY, 0.42, 1, 0], MI_PLASTIC,
  );
  // rear bulkhead
  S.quad(
    [-0.72, floorY, -1.02, 0, 0], [0.72, floorY, -1.02, 1, 0],
    [0.68, 0.38, -1.08, 1, 1], [-0.68, 0.38, -1.08, 0, 1], MI_ALCANTARA,
  );
  // parcel deck
  S.quad(
    [-0.68, 0.38, -1.08, 0, 0], [0.68, 0.38, -1.08, 1, 0],
    [0.62, 0.42, -1.42, 1, 1], [-0.62, 0.42, -1.42, 0, 1], MI_ALCANTARA,
  );

  // ── dashboard: a swept form with a binnacle hood ──────────────────────────
  const dashRings: number[][][] = [];
  const ND = LOD.dashRings;
  for (let i = 0; i <= ND; i++) {
    const t = i / ND;
    const x = lerp(-0.78, 0.78, t);
    const zBack = 0.155 + Math.abs(x) * 0.075;
    const ring: number[][] = [
      [x, 0.150 + DASH, 0.415, t, 0],
      [x, 0.190 + DASH, 0.360, t, 0.2],
      [x, 0.196 + DASH, 0.270, t, 0.4],
      [x, 0.176 + DASH, 0.205, t, 0.6],
      [x, 0.130 + DASH, zBack, t, 0.8],
      [x, 0.050 + DASH, zBack + 0.010, t, 1.0],
    ];
    dashRings.push(ring);
  }
  for (let i = 0; i < dashRings.length - 1; i++) {
    for (let j = 0; j < dashRings[i].length - 1; j++) {
      S.quad(dashRings[i][j], dashRings[i + 1][j], dashRings[i + 1][j + 1], dashRings[i][j + 1], MI_ALCANTARA);
    }
  }
  // dash face below (carbon)
  for (let i = 0; i < dashRings.length - 1; i++) {
    const a = dashRings[i];
    const b = dashRings[i + 1];
    const k = a.length - 1;
    S.quad(a[k], b[k], [b[k][0], -0.050, b[k][2] + 0.030, 1, 0], [a[k][0], -0.050, a[k][2] + 0.030, 0, 0], MI_CARBON);
  }

  // instrument binnacle hood over the driver
  const hood: number[][][] = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    const a = Math.PI * (0.06 + t * 0.88);
    const ring: number[][] = [];
    for (let j = 0; j <= 4; j++) {
      const s = j / 4;
      const rr = lerp(0.108, 0.128, s);
      ring.push([driverX + Math.cos(a) * rr, 0.150 + DASH + Math.sin(a) * rr * 0.78, 0.150 + s * 0.075, t, s]);
    }
    hood.push(ring);
  }
  for (let i = 0; i < hood.length - 1; i++) {
    for (let j = 0; j < hood[i].length - 1; j++) {
      S.quad(hood[i][j], hood[i + 1][j], hood[i + 1][j + 1], hood[i][j + 1], MI_ALCANTARA);
    }
  }
  // cluster face
  const clusterZ = 0.152;
  addBox(S, driverX, 0.152 + DASH, clusterZ, 0.116, 0.084, 0.006, MI_PLASTIC, 3);

  // ── centre stack + screen + console ───────────────────────────────────────
  addBoxM(
    S,
    new THREE.Matrix4().makeTranslation(0, 0.150 + DASH, 0.300).multiply(new THREE.Matrix4().makeRotationX(0.30)),
    0.125, 0.085, 0.008, MI_PLASTIC, 3,
  );
  addBox(S, 0, 0.038 + DASH, 0.290, 0.105, 0.048, 0.010, MI_METAL, 3);
  for (let i = -2; i <= 2; i++) addBox(S, i * 0.038, 0.038 + DASH, 0.281, 0.013, 0.013, 0.006, MI_METAL, 1);
  // console spine
  addBox(S, 0, -0.118, 0.060, 0.105, 0.097, 0.230, MI_CARBON, 3);
  // gear lever
  addBox(S, 0, 0.010, 0.115, 0.016, 0.055, 0.016, MI_METAL, 2);
  addBox(S, 0, 0.070, 0.115, 0.028, 0.020, 0.028, MI_LEATHER, 2);
  // Handbrake — HANDED: it stands on the tunnel at the driver's right hand, i.e.
  // 260 mm inboard of the seat centre along RIGHT_X, not at a bare +0.11.
  addBoxM(
    S,
    new THREE.Matrix4()
      .makeTranslation(driverX + RIGHT_X * 0.26, 0.020, -0.030)
      .multiply(new THREE.Matrix4().makeRotationX(-0.55)),
    0.012, 0.012, 0.085, MI_METAL, 2,
  );

  // ── pedals ────────────────────────────────────────────────────────────────
  for (let k = 0; k < 3; k++) {
    const px = driverX + (k - 1) * 0.105;
    addBoxM(
      S,
      new THREE.Matrix4().makeTranslation(px, -0.200, 0.360).multiply(new THREE.Matrix4().makeRotationX(-0.30)),
      0.030, 0.055, 0.008, MI_METAL, 2,
    );
    addBox(S, px, -0.138, 0.386, 0.010, 0.045, 0.010, MI_METAL, 1);
  }
  // Dead pedal — HANDED: outboard of the clutch, i.e. 160 mm along the driver's
  // LEFT. Written as `driverX + 0.16` it used to land 160 mm INBOARD, on the
  // transmission tunnel, which is where you rest your foot in no car ever made.
  addBox(S, driverX + LEFT_X * 0.16, -0.238, 0.330, 0.045, 0.010, 0.075, MI_METAL, 2);

  // ── seats ─────────────────────────────────────────────────────────────────
  buildSeat(S, driverX);
  buildSeat(S, paxX);

  // ── roll cage ─────────────────────────────────────────────────────────────
  const tube = (pts: THREE.Vector3[], r: number) => {
    const up: THREE.Vector3[] = [];
    for (let i = 0; i < pts.length; i++) up.push(new THREE.Vector3(0, 0, 1));
    const sect: number[][] = [];
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU;
      sect.push([Math.cos(a) * r, Math.sin(a) * r]);
    }
    addSweep(S, pts, up, sect, MI_CAGE, true, true);
  };
  const hoopPts: THREE.Vector3[] = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    const a = Math.PI * t;
    hoopPts.push(new THREE.Vector3(-Math.cos(a) * 0.60, lerp(-0.24, 0.66, Math.sin(Math.min(1, a * 1.35))) - 0.02, -0.60 - Math.sin(a) * 0.03));
  }
  tube(hoopPts, 0.021);
  // Symmetric backstays running down into the rear bulkhead. The old single
  // asymmetric diagonal cut straight across the rear screen and read as a
  // stray wireframe line from outside the car.
  for (const sx of [-1, 1]) {
    tube([new THREE.Vector3(sx * 0.545, 0.575, -0.628), new THREE.Vector3(sx * 0.520, 0.055, -1.010)], 0.016);
  }
  tube([new THREE.Vector3(-0.60, 0.10, -0.60), new THREE.Vector3(0.60, 0.10, -0.60)], 0.017);

  // ── harnesses ─────────────────────────────────────────────────────────────
  for (const cx of [driverX, paxX]) {
    for (const sx of [-1, 1]) {
      const rail: THREE.Vector3[] = [
        new THREE.Vector3(cx + sx * 0.055, 0.145, -0.590),
        new THREE.Vector3(cx + sx * 0.070, 0.185, -0.470),
        new THREE.Vector3(cx + sx * 0.072, 0.100, -0.365),
        new THREE.Vector3(cx + sx * 0.050, -0.048, -0.318),
        new THREE.Vector3(cx + sx * 0.020, -0.150, -0.280),
      ];
      const up: THREE.Vector3[] = [];
      for (let i = 0; i < rail.length; i++) up.push(new THREE.Vector3(1, 0, 0));
      addSweep(S, rail, up, [[-0.0022, -0.026], [0.0022, -0.026], [0.0022, 0.026], [-0.0022, 0.026]], MI_BELT, true);
    }
    addBox(S, cx, -0.160, -0.268, 0.036, 0.030, 0.014, MI_METAL, 2);
  }

  // ── door cards ────────────────────────────────────────────────────────────
  for (const sx of [-1, 1]) {
    // The card runs from the rear bulkhead all the way into the firewall and up
    // to the DLO sill: the old panel stopped at z = 0.30 / y = 0.40, which left a
    // slot at the front corner of each door that you could see the road through.
    const z0 = -1.04;
    const z1 = 0.44;
    const rings: number[][][] = [];
    for (let i = 0; i <= 10; i++) {
      const t = i / 10;
      const z = lerp(z0, z1, t);
      // The card has to stop AT the glass sill. With the belt dropped through
      // the cabin a fixed 0.445 top would stand ~70 mm proud of the sill and be
      // plainly visible through the side window.
      const top = beltY(z) + 0.006;
      const ring: number[][] = [];
      for (let j = 0; j <= 4; j++) {
        const s = j / 4;
        const y = lerp(-0.30, top, s);
        const bx = flankX(z, y) - 0.055 - 0.030 * Math.sin(s * Math.PI);
        ring.push([sx * bx, y, z, t, s]);
      }
      rings.push(ring);
    }
    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < rings[i].length - 1; j++) {
        const m = j >= 3 ? MI_ALCANTARA : MI_LEATHER;
        if (sx > 0) S.quad(rings[i][j + 1], rings[i][j], rings[i + 1][j], rings[i + 1][j + 1], m);
        else S.quad(rings[i][j], rings[i][j + 1], rings[i + 1][j + 1], rings[i + 1][j], m);
      }
    }
    // armrest + pull
    const bx = flankX(-0.30, 0.16) - 0.075;
    addBox(S, sx * bx, 0.165, -0.30, 0.032, 0.026, 0.180, MI_LEATHER, 3);
    addBox(S, sx * (bx - 0.010), 0.120, -0.14, 0.014, 0.014, 0.075, MI_METAL, 2);
    // speaker grille, set into the door card (not buried inside the door)
    const spk = roundRect(0.055, 0.055, 0.052, 5);
    const cardX = (zz: number, yy: number) => flankX(zz, yy) - 0.055 - 0.030 * Math.sin(clamp((yy + 0.30) / 0.745, 0, 1) * Math.PI);
    const sc = [sx * (cardX(-0.62, -0.05) - 0.020), -0.05, -0.62, 0.5, 0.5];
    for (let i = 0; i < spk.length; i++) {
      const j = (i + 1) % spk.length;
      const A = [sx * (cardX(-0.62 + spk[i][0], -0.05 + spk[i][1]) - 0.002), -0.05 + spk[i][1], -0.62 + spk[i][0], 0, 0];
      const B = [sx * (cardX(-0.62 + spk[j][0], -0.05 + spk[j][1]) - 0.002), -0.05 + spk[j][1], -0.62 + spk[j][0], 1, 0];
      if (sx > 0) S.tri(B, A, sc, MI_PLASTIC);
      else S.tri(A, B, sc, MI_PLASTIC);
    }
  }

  // ── dash vents + starter button ───────────────────────────────────────────
  for (const vx of [-0.60, -0.14, 0.14, 0.60]) {
    const rr = roundRect(0.036, 0.026, 0.020, 3);
    const zf = 0.150 + Math.abs(vx) * 0.075;
    const back = [vx, 0.100 + DASH, zf + 0.038, 0.5, 0.5];
    for (let i = 0; i < rr.length; i++) {
      const j = (i + 1) % rr.length;
      S.tri(
        [vx + rr[j][0], 0.100 + DASH + rr[j][1], zf + 0.004, 1, 0],
        [vx + rr[i][0], 0.100 + DASH + rr[i][1], zf + 0.004, 0, 0],
        back, MI_PLASTIC,
      );
    }
    for (let k = -1; k <= 1; k++) addBox(S, vx, 0.100 + DASH + k * 0.014, zf + 0.014, 0.032, 0.003, 0.010, MI_METAL, 2);
  }
  addBox(S, 0.075, 0.070 + DASH, 0.278, 0.016, 0.016, 0.008, MI_METAL, 1);
  addBox(S, -0.075, 0.070 + DASH, 0.278, 0.016, 0.016, 0.008, MI_METAL, 1);

  // ── rear-view mirror ──────────────────────────────────────────────────────
  addBox(S, 0, 0.684, 0.052, 0.014, 0.030, 0.034, MI_PLASTIC, 2);
  addBoxM(
    S,
    new THREE.Matrix4().makeTranslation(0, 0.650, 0.010).multiply(new THREE.Matrix4().makeRotationX(-0.10)),
    0.125, 0.036, 0.014, MI_PLASTIC, 3,
  );
  // Mirror FACE: dark plastic, NOT interior metal. The metal slot on this
  // rear-facing plate was the mystery object in every night chase frame — a
  // uniform glowing white rectangle floating in the rear screen (the plate
  // caught the cabin fill + probe as one specular slab). A real mirror seen
  // from behind the car at night is dark glass.
  addBoxM(
    S,
    new THREE.Matrix4().makeTranslation(0, 0.650, -0.006).multiply(new THREE.Matrix4().makeRotationX(-0.10)),
    0.118, 0.030, 0.003, MI_PLASTIC, 2,
  );

  // ── sill plates ───────────────────────────────────────────────────────────
  for (const sx of [-1, 1]) {
    addBox(S, sx * 0.70, -0.288, -0.34, 0.045, 0.010, 0.50, MI_METAL, 4);
  }

  const clusterMat = new THREE.MeshStandardMaterial();
  const steeringPivot = new THREE.Object3D();
  return { surf: S, steeringPivot, clusterMat };
}

/** Emissive dials, needles and screen: their own little Surf + basic material. */
function buildInstruments(): Surf {
  const S = new Surf();
  // Same handedness fix as `buildCockpit`: the binnacle is in front of the
  // DRIVER, and the driver is on the car's left = +x.
  const driverX = DRIVER_X;
  // PASS 09 — the cluster was invisible for two compounding placement bugs, and
  // "no gauges of any kind exist anywhere in the frame" was filed by three
  // critics. (1) Every y was authored against the UNLIFTED dash: `buildCockpit`
  // raises the whole dashboard by DASH_LIFT (0.145 m), so the dials sat 145 mm
  // below the binnacle, inside the dash form. (2) The dial plane sat at
  // z = 0.1465, 0.5 mm BEHIND the cluster face (its −z face, the one the driver
  // sees, is at 0.152 − 0.006 = 0.146) — occluded even if the y had been right.
  // The driver is at −z, so "proud of the face" means SMALLER z.
  const cy = 0.152 + DASH_LIFT;
  const cz = 0.1448;
  // two dial rings + a central bar
  for (const dx of [-0.058, 0.058]) {
    const cx = driverX + dx;
    const R0 = 0.036;
    const R1 = 0.043;
    for (let i = 0; i < 40; i++) {
      const a0 = -2.36 + (i / 40) * 4.72;
      const a1 = -2.36 + ((i + 1) / 40) * 4.72;
      S.quad(
        [cx + Math.cos(a0) * R0, cy + Math.sin(a0) * R0, cz, 0, 0],
        [cx + Math.cos(a1) * R0, cy + Math.sin(a1) * R0, cz, 1, 0],
        [cx + Math.cos(a1) * R1, cy + Math.sin(a1) * R1, cz, 1, 1],
        [cx + Math.cos(a0) * R0 * 1.0 + (Math.cos(a0) * (R1 - R0)), cy + Math.sin(a0) * R1, cz, 0, 1],
        0,
      );
    }
    // ticks
    for (let i = 0; i <= 10; i++) {
      const a = -2.36 + (i / 10) * 4.72;
      const M = new THREE.Matrix4()
        .makeTranslation(cx + Math.cos(a) * 0.030, cy + Math.sin(a) * 0.030, cz)
        .multiply(new THREE.Matrix4().makeRotationZ(a));
      addBoxM(S, M, 0.006, 0.0015, 0.001, 0);
    }
    // needle — proud of the dial plane, toward the driver (−z)
    const M = new THREE.Matrix4()
      .makeTranslation(cx + Math.cos(-1.9) * 0.016, cy + Math.sin(-1.9) * 0.016, cz - 0.0012)
      .multiply(new THREE.Matrix4().makeRotationZ(-1.9));
    addBoxM(S, M, 0.020, 0.0018, 0.001, 0);
  }
  // centre readout
  addBox(S, driverX, cy, cz - 0.0012, 0.020, 0.012, 0.001, 0);
  // centre stack screen — same DASH_LIFT, and proud of the stack's driver-side
  // face (stack centre z = 0.300, half-depth 0.008, tilted 0.30 rad).
  const M2 = new THREE.Matrix4()
    .makeTranslation(0, 0.150 + DASH_LIFT, 0.2905)
    .multiply(new THREE.Matrix4().makeRotationX(0.30));
  addBoxM(S, M2, 0.112, 0.074, 0.001, 0);
  return S;
}

// ═══════════════════════════════════════════════════════ baked cabin AO
//
// A cabin is a closed box lit through three apertures. Without occlusion it
// renders as one flat value — "a pure near-black void with no albedo, no
// ambient occlusion" — and no amount of ambient will fix that, because the
// ambient is exactly what is missing the occlusion. There is no lightmap
// pipeline here and no UV chart for the interior, so the occlusion is baked
// per-vertex into a colour attribute instead: free at runtime, and it survives
// every lighting change because it multiplies albedo, not light.
//
// The model is analytic rather than traced: the cabin's geometry is known and
// static, so a layered estimate of how much of the glazing each point can see
// is both cheaper and less noisy than 200 k rays at boot.
function bakeCabinAO(geometry: THREE.BufferGeometry): void {
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
  const nrm = geometry.getAttribute('normal') as THREE.BufferAttribute;
  const n = pos.count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const ny = nrm.getY(i);

    // 1. vertical openness: the glazing is all at and above the belt
    let a = 0.14 + 0.86 * Math.pow(smoothstep(-0.34, 0.44, y), 0.82);
    // 2. under the dash and inside the footwell — the deepest pocket in the car
    if (z > 0.10) a *= lerp(0.34, 1, smoothstep(0.02, 0.32, y));
    // 3. the headliner sees only the top of the windscreen
    a *= lerp(1, 0.46, smoothstep(0.60, 0.80, y));
    // 4. behind the seats, under the parcel deck
    a *= lerp(0.58, 1, smoothstep(-1.12, -0.78, z));
    // 5. tunnel and sill crevices: contact darkening where two planes meet
    a *= lerp(0.62, 1, smoothstep(0.10, 0.24, Math.abs(Math.abs(x) - 0.135)));
    a *= lerp(0.70, 1, smoothstep(0.02, 0.14, 0.78 - Math.abs(x)));
    // 6. orientation: up-facing trim sees the glass, down-facing sees the floor
    a *= clamp(0.66 + 0.44 * (0.5 + 0.5 * ny), 0.5, 1.15);
    // 7. cowl corner: the wedge where the dash top meets the windscreen base is
    //    the tightest concavity the driver can see, and with no darkening there
    //    the dash read as "a flat plank" ending in mid-air. Pocket centred on
    //    the junction, gone within 160 mm.
    a *= lerp(0.52, 1, smoothstep(0.02, 0.16, Math.hypot(z - 0.43, y - 0.315)));

    const v = clamp(a, 0.07, 1);
    col[i * 3] = v;
    col[i * 3 + 1] = v;
    col[i * 3 + 2] = v;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
}

/**
 * Flat occlusion for cabin geometry that lives in its own local space (the
 * steering wheel, the column). Required, not optional: the interior materials
 * declare `vertexColors`, and a missing `color` attribute reads as (0,0,0) —
 * the mesh would render pure black.
 */
function bakeUniformAO(geometry: THREE.BufferGeometry, base: number): void {
  const n = (geometry.getAttribute('position') as THREE.BufferAttribute).count;
  const col = new Float32Array(n * 3);
  col.fill(base);
  geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
}

/**
 * Vertical ramp for the dash-reflection veil, written into the glass geometry's
 * colour attribute. Only the veil material declares `vertexColors`, so every
 * other glass slot ignores it; without the ramp the veil would terminate in a
 * hard horizontal line halfway up the windscreen.
 */
function bakeGlassVeil(geometry: THREE.BufferGeometry): void {
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    // strongest at the cowl, gone two thirds of the way up the screen
    const v = smoothstep(0.10, 0.34, pos.getZ(i));
    col[i * 3] = v;
    col[i * 3 + 1] = v;
    col[i * 3 + 2] = v;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
}

// ═══════════════════════════════════════════════════════ paint shading
//
// WHY THE PAINT NEEDED A SHADER PATCH
//
// Pass 02 rendered every up-facing panel — roof, rear deck, shoulders, and the
// whole bonnet — as a pale lavender-to-white wash while the vertical panels
// stayed saturated red, so the car read as a two-tone nobody designed. That is
// not a material bug and it is not a bug in three's clearcoat: it is correct
// physics fed a broken input. At grazing incidence the clearcoat's Fresnel goes
// to 1, the base layer is fully attenuated, and the panel becomes a mirror of
// whatever the probe holds. Environment builds that probe from the sky dome
// ALONE — no terrain, no road, no world — so the mirror returns a smooth,
// uniformly bright gradient, and a smooth uniformly bright mirror is white.
//
// Two things are therefore needed and only one of them is mine. Environment
// owns the probe's content. What this material can do is stop a featureless
// dome from driving a painted panel past any value real paint reaches: a soft
// knee on the INDIRECT specular only. A localised bright feature — the sun, a
// cloud edge, a lamp — still punches through, because the knee compresses the
// top of the range rather than clipping it; a whole hemisphere at one value
// does not, which is exactly the discrimination that was missing.
//
// PASS 04 — WHAT THE KNEE COULD NOT DO, AND WHY
//
// Measured, not guessed. In `shots/pass03/09-roadside-detail.png` the bonnet
// samples (148,150,163) sRGB and the sky directly above it samples (147,158,173).
// The bonnet is not "a blown highlight": it is returning the probe at unity.
// That is what a MIRROR does, and at the grazing incidence a side-on camera sees
// a horizontal panel at, a clearcoat IS a mirror — Fresnel goes to 1, the base
// layer is fully attenuated, and every trace of the red basecoat is gone. Same
// arithmetic explains every other "silver" complaint filed this pass: the gloss
// black rear wing (57,59,74 against a red deck at 96,12,16), the "chrome pipe"
// down the side skirt, the "unpainted primer" nose cap (a black composite with a
// roughness-0.15 lacquer over it), and the rim spokes reading as pale blue card.
// One defect, six symptoms.
//
// A luminance knee cannot fix it. A knee compresses the TOP of the range; a
// hemisphere sitting at one value is not the top of anything, and pushing the
// knee hard enough to bite would also flatten the sun.
//
// The real error is that the probe has no lower hemisphere worth reflecting. A
// car sits ON something. Roughly half of every reflection lobe on a real car
// points at tarmac, verge and its own bodywork, and that half is dark: the
// tarmac in this very frame measures 0.041 linear against 0.28 for the sky, a
// ratio of 0.15. Environment owns the probe's content; what this material can
// do is supply the missing occlusion analytically. `hdGroundTint` scales the
// indirect specular for reflection rays pointing at or below the horizon.
//
// Three properties make it safe rather than another constant pushed until the
// complaint inverts:
//   • it is a MULTIPLIER on the probe's own radiance, so it can only ever
//     darken, never invent light, and it tracks time of day and exposure for
//     free;
//   • it is keyed on the reflected ray's elevation, so a panel whose reflection
//     genuinely sees sky (a roof from above) is untouched — the sky-facing case
//     does not regress;
//   • sky-lighting has been asked to put the world INTO the probe this pass. If
//     they succeed, this term becomes a mild extra darkening of downward
//     reflections rather than a contradiction, which is why the tint is 0.30 and
//     not 0.05.
// And because the elevation of the reflected ray varies with panel curvature,
// the flat white plate becomes a gradient — which is the other half of what the
// critics said was missing ("no gradient, no reflected detail, no highlight core").
const PAINT_UNIFORMS = {
  hdSpecKnee: { value: 0.52 },
  hdCoatKnee: { value: 0.62 },
  /** Fraction of the probe an at-or-below-horizon reflection ray returns. */
  hdGroundTint: { value: new THREE.Color(0.300, 0.272, 0.240) },
};

const GLSL_INDIRECT_KNEE = `
{
	float hdRl = dot( radiance, vec3( 0.2126, 0.7152, 0.0722 ) );
	if ( hdRl > 1e-5 ) radiance *= ( hdRl / ( 1.0 + hdRl * hdSpecKnee ) ) / hdRl;
	vec3 hdWR = transformDirectionByInverseViewMatrix( reflect( -geometryViewDir, geometryNormal ), viewMatrix );
	radiance *= mix( hdGroundTint, vec3( 1.0 ), smoothstep( -0.10, 0.34, hdWR.y ) );
	#ifdef USE_CLEARCOAT
		float hdCl = dot( clearcoatRadiance, vec3( 0.2126, 0.7152, 0.0722 ) );
		if ( hdCl > 1e-5 ) clearcoatRadiance *= ( hdCl / ( 1.0 + hdCl * hdCoatKnee ) ) / hdCl;
		vec3 hdWC = transformDirectionByInverseViewMatrix( reflect( -geometryViewDir, geometryClearcoatNormal ), viewMatrix );
		clearcoatRadiance *= mix( hdGroundTint, vec3( 1.0 ), smoothstep( -0.10, 0.34, hdWC.y ) );
	#endif
}
`;

/**
 * THE PROGRAM CACHE KEY IS A CONSTANT, AND IT HAS TO BE.
 *
 * `customProgramCacheKey` is the LAST field of `WebGLPrograms.getProgramCacheKey`,
 * and three looks a compiled program up by that whole string. Two materials that
 * produce byte-identical GLSL but return different custom keys therefore compile,
 * link and bind as two different programs — and every program switch inside a
 * frame is a pipeline flush.
 *
 * This patch injects the SAME four instructions into every material it touches.
 * The key used to be a per-material label ('hdpaint', 'hdcarbon', 'hdbright',
 * 'hdalloy', 'hdcal', 'hdbezel', 'hdtailrefl', 'hdwing', 'hdintm', 'k', plus
 * 'hdrivalpaint' / 'hdrivalbright' / 'hdrivalalloy' on the rival path) — fourteen
 * distinct keys for one shader. That is not a naming choice, it is fourteen
 * program slots where there should be as many as there are genuinely different
 * *material parameter sets*, and it also broke the one collapse that matters most
 * on the rival path, where seven per-driver paints differ only in a uniform.
 *
 * If you ever make this patch emit different code, key it on WHAT IT EMITS, never
 * on which material asked for it.
 */
const KNEE_KEY = '|hdknee';
/**
 * Double-patch guard. Both patches do a string `replace` on the shader source, so
 * applying one twice injects the chunk twice; that matters now that the rival pool
 * is shared and a second `buildCarBody` could otherwise re-patch a live material.
 */
const _patchedKnee = new WeakSet<THREE.Material>();
const _patchedGlass = new WeakSet<THREE.Material>();

/**
 * Chain a knee on the indirect specular onto a physical material. Must be
 * installed BEFORE `env.registerMaterial`, which chains its own hooks on top
 * (both aerial perspective and CSM call the previous `onBeforeCompile` first,
 * so ordering composes rather than clobbers).
 */
function patchPaintKnee(m: THREE.Material): void {
  if (_patchedKnee.has(m)) return;
  _patchedKnee.add(m);
  const any = m as unknown as {
    onBeforeCompile: (s: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => void;
    customProgramCacheKey?: () => string;
  };
  const prev = any.onBeforeCompile;
  const prevKey = any.customProgramCacheKey;
  any.onBeforeCompile = (shader, renderer) => {
    if (prev) prev.call(m, shader, renderer);
    if (shader.fragmentShader.indexOf('#include <lights_fragment_maps>') < 0) return;
    Object.assign(shader.uniforms, PAINT_UNIFORMS);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <lights_pars_begin>',
        '#include <lights_pars_begin>\n' +
          '#ifndef HD_UNIFORM_SPEC_KNEE\n#define HD_UNIFORM_SPEC_KNEE\n' +
          'uniform float hdSpecKnee;\nuniform float hdCoatKnee;\nuniform vec3 hdGroundTint;\n#endif',
      )
      .replace('#include <lights_fragment_maps>', '#include <lights_fragment_maps>' + GLSL_INDIRECT_KNEE);
  };
  any.customProgramCacheKey = () => (prevKey ? prevKey.call(m) : '') + KNEE_KEY;
}

// ═══════════════════════════════════════════════════════ glass shading
//
// The glass had no Fresnel at all: edge-on it was the same milky grey as
// face-on, where real glass goes near-mirror at grazing angles. The cause is
// blunt — `transparent` + `opacity` multiplies the WHOLE outgoing radiance,
// specular included, by 0.30, so the reflection can never be brighter than 30 %
// of what it reflects.
//
// Transmission is off the table (renderTransmissionPass re-renders the entire
// 4 M-triangle world into an offscreen target every frame, which costs more
// than the car). The correct alpha-blended equivalent is to make the alpha
// itself the Fresnel term: the framebuffer blend then evaluates
// F·reflection + (1−F)·background, which is the Fresnel equation. Grazing
// panes go to a full mirror of the probe, head-on panes stay clear, and it
// costs four instructions.
const GLASS_UNIFORMS = { hdGlassF0: { value: 0.06 }, hdGlassPow: { value: 4.4 } };

const GLSL_GLASS_FRESNEL = `
{
	float hdNoV = clamp( dot( geometryNormal, geometryViewDir ), 0.0, 1.0 );
	float hdF = hdGlassF0 + ( 1.0 - hdGlassF0 ) * pow( 1.0 - hdNoV, hdGlassPow );
	diffuseColor.a = clamp( diffuseColor.a + ( 1.0 - diffuseColor.a ) * hdF, 0.0, 1.0 );
}
`;

/** Constant, for the reason spelled out at `KNEE_KEY`. */
const GLASS_KEY = '|hdglassF';

function patchGlassFresnel(m: THREE.Material): void {
  if (_patchedGlass.has(m)) return;
  _patchedGlass.add(m);
  const any = m as unknown as {
    onBeforeCompile: (s: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => void;
    customProgramCacheKey?: () => string;
  };
  const prev = any.onBeforeCompile;
  const prevKey = any.customProgramCacheKey;
  any.onBeforeCompile = (shader, renderer) => {
    if (prev) prev.call(m, shader, renderer);
    if (shader.fragmentShader.indexOf('#include <lights_fragment_maps>') < 0) return;
    Object.assign(shader.uniforms, GLASS_UNIFORMS);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <lights_pars_begin>',
        '#include <lights_pars_begin>\n' +
          '#ifndef HD_UNIFORM_GLASS_F\n#define HD_UNIFORM_GLASS_F\n' +
          'uniform float hdGlassF0;\nuniform float hdGlassPow;\n#endif',
      )
      .replace('#include <lights_fragment_maps>', '#include <lights_fragment_maps>' + GLSL_GLASS_FRESNEL);
  };
  any.customProgramCacheKey = () => (prevKey ? prevKey.call(m) : '') + GLASS_KEY;
}

// ═══════════════════════════════════════════════════════ rival lamp masses
//
// Slot ids for the geometry a rival authors directly. The rival collapses the
// hero's five shell slots to three (see `Surf.remap`) because a multi-material
// mesh costs a draw call per material GROUP and Traffic draws seven of these.
const RS_PAINT = 0;
const RS_DARK = 1;
const RS_BRIGHT = 2;
const RS_TAIL = 3;
const RS_HEAD = 4;
/** MS_* → RS_*. gap / trim / carbon all become the one dark structural black. */
const RIVAL_SHELL_REMAP = [RS_PAINT, RS_DARK, RS_DARK, RS_DARK, RS_BRIGHT];
/** MW_* → 0 = alloy-ish metal, 1 = rubber. Two draw calls for 28 wheels. */
// MW_ALLOY/DISC/HUB/BARREL → rival alloy; MW_TYRE and MW_WALL → rival rubber.
const RIVAL_WHEEL_REMAP = [0, 1, 0, 0, 0, 1];

/**
 * Lamp MASSES for a rival, in place of the hero's modelled assemblies.
 *
 * The brief for the rival LOD is "lamp masses that read as lamps", and what makes
 * something read as a lamp at 8–40 m is not a projector bowl: it is a dark socket
 * recessed into the panel with a bright element sitting inside it. Two values and
 * a shadow line. So each corner gets a housing swept back from the fascia cut, a
 * back panel, and emissive blocks — ~150 triangles a side against the hero's 2,328
 * for the four clusters, and the same silhouette from any distance a rival is at.
 *
 * Every z comes from `faceZF` / `faceZR` at the point's own (x, y), exactly as the
 * hero's do, so the assembly wraps around the bumper crown instead of standing on
 * a plane in front of it — which is what made the old blockout's lamps look glued
 * on. The openings these fill are cut by `AP_FRONT` / `AP_REAR`, so they are not
 * optional: without them the fascia has holes in it.
 */
function addRivalLamps(S: Surf): void {
  const fy = 0.185 + ACT.noseDY;
  for (const sx of [-1, 1]) {
    const cx = sx * 0.480;
    const rr = roundRect(0.159, 0.064, 0.034, 2);
    const back = faceZF(cx, fy) - 0.075;
    for (let i = 0; i < rr.length; i++) {
      const j = (i + 1) % rr.length;
      S.quad(
        [cx + rr[i][0], fy + rr[i][1], faceZF(cx + rr[i][0], fy + rr[i][1]), 0, 0],
        [cx + rr[j][0], fy + rr[j][1], faceZF(cx + rr[j][0], fy + rr[j][1]), 1, 0],
        [cx + rr[j][0] * 0.86, fy + rr[j][1] * 0.86, back, 1, 1],
        [cx + rr[i][0] * 0.86, fy + rr[i][1] * 0.86, back, 0, 1],
        RS_DARK,
      );
    }
    addBox(S, cx, fy, back - 0.008, 0.150, 0.058, 0.008, RS_DARK, 3);
    // two projector faces, set back inside the socket
    for (const dx of [-0.070, 0.062]) {
      addBox(S, cx + sx * dx, fy, back + 0.042, 0.042, 0.034, 0.010, RS_HEAD, 2);
    }
    // DRL blade along the top of the cluster — the one line that says "modern car"
    const dy = fy + 0.050;
    addBox(S, cx, dy, faceZF(cx, dy) - 0.013, 0.148, 0.007, 0.010, RS_HEAD, 2);
  }

  const ry = 0.185 + ACT.tailDY;
  // The cluster's half-width tracks the seed's rear plan taper, so a narrowed tail
  // cannot end up with its lamp hanging off the corner of the panel.
  const rhw = 0.248 * ACT.tailW;
  for (const sx of [-1, 1]) {
    const cx = sx * 0.470;
    const rr = roundRect(rhw, 0.056, 0.030, 2);
    const back = faceZR(cx, ry) + 0.070;
    for (let i = 0; i < rr.length; i++) {
      const j = (i + 1) % rr.length;
      // wound the other way: this fascia faces −z
      S.quad(
        [cx + rr[j][0], ry + rr[j][1], faceZR(cx + rr[j][0], ry + rr[j][1]), 0, 0],
        [cx + rr[i][0], ry + rr[i][1], faceZR(cx + rr[i][0], ry + rr[i][1]), 1, 0],
        [cx + rr[i][0] * 0.88, ry + rr[i][1] * 0.88, back, 1, 1],
        [cx + rr[j][0] * 0.88, ry + rr[j][1] * 0.88, back, 0, 1],
        RS_DARK,
      );
    }
    addBox(S, cx, ry, back + 0.008, rhw * 0.92, 0.050, 0.008, RS_DARK, 3);
    // one continuous red bar plus three brighter blocks inside it
    addBox(S, cx, ry, back - 0.026, rhw * 0.90, 0.038, 0.010, RS_TAIL, 4);
    for (let k = -1; k <= 1; k++) {
      addBox(S, cx + k * rhw * 0.49, ry, back - 0.040, rhw * 0.22, 0.020, 0.008, RS_TAIL, 2);
    }
  }
  // trim spine joining the two clusters
  addBox(S, 0, ry, faceZR(0, ry) + 0.007, 0.230, 0.007, 0.008, RS_TAIL, 6);
}

/**
 * A rival's rear wing. The hero's aerofoil at a quarter of the sampling, without
 * the Gurney flap, and with the endplates kept because they are silhouette.
 */
function addRivalWing(S: Surf, span: number): void {
  const AOA = Math.tan(8 * DEG);
  const rings: number[][][] = [];
  const NW = 4;
  const K = 10;
  for (let i = 0; i <= NW; i++) {
    const t = i / NW;
    const x = lerp(-span, span, t);
    const chordScale = 1 - 0.18 * Math.pow(Math.abs(x) / span, 2.4);
    const ring: number[][] = [];
    for (let j = 0; j < K; j++) {
      const s = j / K;
      const a = s * TAU;
      const cx2 = 0.5 + 0.5 * Math.cos(a);
      const th = 0.115 * Math.sin(Math.PI * Math.pow(cx2, 0.72)) * (a < Math.PI ? 1 : -0.62);
      const zc2 = (cx2 - 0.45) * 0.245 * chordScale;
      ring.push([x, (th - 0.10 * cx2 * cx2) * 0.22 * chordScale + zc2 * AOA, zc2, t, s]);
    }
    rings.push(ring);
  }
  for (let i = 0; i < rings.length - 1; i++) {
    for (let j = 0; j < rings[i].length; j++) {
      const j2 = (j + 1) % rings[i].length;
      S.quad(rings[i][j], rings[i + 1][j], rings[i + 1][j2], rings[i][j2], RS_DARK);
    }
  }
  for (const e of [0, rings.length - 1]) {
    const r = rings[e];
    for (let j = 1; j < r.length - 1; j++) {
      if (e === 0) S.tri(r[0], r[j + 1], r[j], RS_DARK);
      else S.tri(r[0], r[j], r[j + 1], RS_DARK);
    }
  }
  for (const sx of [-1, 1]) {
    const neck: THREE.Vector3[] = [];
    const nUp: THREE.Vector3[] = [];
    const NN = 3;
    for (let i = 0; i <= NN; i++) {
      const t = i / NN;
      neck.push(new THREE.Vector3(
        sx * lerp(0.400, 0.430, t),
        lerp(-0.094, 0.030, t) + Math.sin(t * Math.PI) * 0.014,
        lerp(0.104, -0.020, t * t),
      ));
      nUp.push(new THREE.Vector3(1, 0, 0));
    }
    addSweep(S, neck, nUp, roundRect(0.036, 0.010, 0.007, 1), RS_DARK, true, true);
    const ep: [number, number][] = [
      [0.150, -0.055], [0.150, 0.052], [0.052, 0.086], [-0.098, 0.078],
      [-0.140, 0.030], [-0.140, -0.052], [-0.060, -0.086], [0.086, -0.086],
    ];
    const x0 = sx * (span - 0.004);
    const x1 = sx * (span + 0.005);
    for (let i = 0; i < ep.length; i++) {
      const j = (i + 1) % ep.length;
      const A = [x0, ep[i][1], ep[i][0], 0, 0];
      const B = [x0, ep[j][1], ep[j][0], 1, 0];
      const C = [x1, ep[j][1], ep[j][0], 1, 1];
      const D = [x1, ep[i][1], ep[i][0], 0, 1];
      if (sx > 0) S.quad(D, C, B, A, RS_DARK);
      else S.quad(A, B, C, D, RS_DARK);
    }
    for (const [xe, plusX] of [[x0, sx < 0], [x1, sx > 0]] as [number, boolean][]) {
      const ctr = [xe, 0, 0.005, 0.5, 0.5];
      for (let i = 0; i < ep.length; i++) {
        const j = (i + 1) % ep.length;
        const A = [xe, ep[i][1], ep[i][0], 0, 0];
        const B = [xe, ep[j][1], ep[j][0], 1, 0];
        if (plusX) S.tri(B, A, ctr, RS_DARK);
        else S.tri(A, B, ctr, RS_DARK);
      }
    }
  }
}

// ═══════════════════════════════════════════════════════ the shared car builder

/**
 * ───────────────────────────────────────────────────────────────────────────────
 *  buildCarBody — ONE car, at one of two levels of detail.
 * ───────────────────────────────────────────────────────────────────────────────
 *
 * WHY THIS IS EXPORTED (user bug 7: "the 'enemy' car are really awful, nothing
 * like our car or a sports car that I have ever seen"). The original brief told
 * the traffic owner to build its own cheap car mesh and NOT to import this file.
 * The hero then had three passes of art direction poured into it — lofted station
 * profiles, crease rails, real shut lines, modelled lamp assemblies, alloys with a
 * static caliper — while the rivals kept their first-draft blockout, and the
 * rivals are on screen in every start-grid frame. A player does not grade them on
 * a different curve. So the pipeline is shared: `VehicleModel` calls this with
 * `lod: 'hero'` and gets exactly the scene graph it built by hand before, and
 * Traffic calls it with `lod: 'rival'` and a per-driver `profileSeed`.
 *
 * WHAT `rival` KEEPS: the loft. All 21 stations, all 16 section rails, so the
 * silhouette, the greenhouse taper, the shoulder crease, the rocker and cant
 * creases, the wheel arches with their proud lip, the sculpted fascias, real
 * wheels with a rim, a barrel, spokes and a treaded tyre, and lamp masses that
 * read as lamps. WHAT IT DROPS: the interior, the shut lines and their isoparms,
 * the aperture seals and cabin garnish, the fine grille lattice, the fender vents,
 * the badges and wipers, the cabin AO bake, the second glass shell, the brake
 * caliper — and it coarsens the station and ring sampling.
 *
 * MEASURED COST, both LODs, tier `high` (see the pass report for the harness):
 *   hero   225,158 triangles across 11 geometries
 *   rival   17,586 triangles across 3 geometries, 6 distinct materials
 *
 * The caller owns everything it gets back. `dispose()` releases the geometries and
 * the materials this call created; Traffic deliberately does not call it, because
 * it merges the geometries into its own buffers and keeps the materials.
 */
export interface CarBuildOptions {
  lod: 'hero' | 'rival';
  /**
   * Perturbs a handful of station scalars — overhangs, roof height, greenhouse
   * width, beltline, tail taper, nose droop, boot-deck height and arch flare —
   * within bounds that keep every seed a designed sports car. 0 or omitted is the
   * hero's exact proportions. Ignored for `lod: 'hero'`.
   */
  profileSeed?: number;
  paint: THREE.ColorRepresentation;
  /** Build-time quality tier. Defaults to `high`. */
  tier?: 'low' | 'medium' | 'high' | 'ultra';
  /**
   * Hero only: the art-directed material pool, in the MS_/GM_/MI_/ML_/MW_ slot
   * order documented on `CarMaterialPool`. Omit and the builder makes its own
   * cheap texture-free set, which is what a rival gets.
   */
  materials?: CarMaterialPool;
}

/** Materials by geometry slot. Index order is load-bearing — see each field. */
export interface CarMaterialPool {
  /** paint, panel gap, structural black, lacquered carbon, bright trim. */
  shell: THREE.Material[];
  /** side glass, mirror, header shade band, windscreen, dash-reflection veil. */
  glass: THREE.Material[];
  /** alcantara, leather, plastic, metal, carbon, belt, cage, headliner. */
  interior: THREE.Material[];
  /** housing, reflector, lens, LED, tail, tail lens, reverse, bezel, tail reflector. */
  lamp: THREE.Material[];
  /** alloy, tyre, FRONT disc, hub, rim barrel. */
  wheel: THREE.Material[];
  /** as `wheel`, with the REAR disc in the disc slot. */
  wheelRear: THREE.Material[];
  /** caliper body, caliper body, caliper body, piston. */
  caliper: THREE.Material[];
  wing: THREE.Material;
  instrument: THREE.Material;
  /**
   * Optional textured faces for the instrument binnacle dials and the centre
   * screen (a locally-built CanvasTexture — see the constructor). When absent
   * the cluster falls back to the bare emissive rings, so callers without a
   * pool (menu preview, tooling) still build.
   */
  dialFace?: THREE.Material;
}

export interface CarBuild {
  /** The whole car in car-local space: origin at the CoG, ground at y = −0.45. */
  group: THREE.Group;
  /** Body shell, glass, lamps, wing and (hero) interior. Takes the body roll. */
  bodyGroup: THREE.Group;
  /** Rear-wing assembly, for active aero. */
  wingGroup: THREE.Group;
  /** Steering-wheel pivot (hero; an empty group on a rival). */
  steerWheelPivot: THREE.Group;
  /**
   * FL, FR, RL, RR, in that order.
   *
   * Each is the corner's MIRROR group: its world matrix carries the 180° flip that
   * turns the single wheel geometry's outboard face outboard, and its subtree is
   * the wheel itself. A consumer that wants one geometry for all four corners
   * should take it from index 0 (front) and 2 (rear) and put the mirror in the
   * per-corner rest transform, which is where it already is.
   */
  wheels: THREE.Object3D[];
  /** Per-corner axle mounts, FL FR RL RR — suspension travel goes here. */
  wheelRoot: THREE.Object3D[];
  /** Per-corner steer pivots, FL FR RL RR. */
  wheelSteer: THREE.Object3D[];
  /** Per-corner spin pivots, FL FR RL RR. Negate on the mirrored corners (0, 2). */
  wheelSpin: THREE.Object3D[];
  /** Triangles actually emitted, counting each wheel once per corner drawn. */
  triangles: number;
  geometries: THREE.BufferGeometry[];
  materials: THREE.Material[];
  /**
   * Rival LOD: the two emissive lamp materials, named so a consumer's classifier
   * can find them. `null` for the hero, which drives its own.
   */
  lamps: { head: THREE.MeshStandardMaterial; tail: THREE.MeshStandardMaterial } | null;
  dispose(): void;
}

export function buildCarBody(opts: CarBuildOptions): CarBuild {
  const rival = opts.lod === 'rival';
  const tier = opts.tier ?? 'high';
  const seed = rival ? (opts.profileSeed ?? 0) | 0 : 0;
  setLOD(tier, rival);
  useProfile(seed ? makeProfile(seed) : PROFILE_HERO);
  try {
    return rival ? buildRivalCar(opts) : buildHeroCar(opts, tier);
  } finally {
    // Leave the module in the hero's state whatever happened, so the next build
    // cannot inherit a rival's LOD or profile.
    useProfile(PROFILE_HERO);
    setLOD(tier, false);
  }
}

/** Shared tail of every build: wire four corners onto the chassis. */
function mountWheels(
  group: THREE.Group,
  build: { g: THREE.BufferGeometry; m: THREE.Material[]; cg: THREE.BufferGeometry | null; cm: THREE.Material[] }[],
  out: CarBuild,
  castShadow: boolean,
  receiveShadow = castShadow,
): void {
  for (let i = 0; i < 4; i++) {
    const front = i < 2;
    // Wheel order is physics': 0..3 = FL, FR, RL, RR, and VehiclePhysics builds
    // its suspension anchors as `(left ? −1 : 1) * halfTrack` — so its even
    // indices sit at −x and this mirrors that. Note that under the corrected
    // handedness −x is the driver's RIGHT, so physics' "FL" is visually the
    // near-side wheel; the two files agree because both place index 0 at the
    // same x SIGN, not because they agree on the word. `negX`, not `left`: this
    // flag is about the sign of x and nothing else, and calling it "left" is
    // what would invite the next reader to re-mirror the wheels.
    const negX = i === 0 || i === 2;
    const root = new THREE.Group();
    root.position.set(
      (negX ? -1 : 1) * (front ? HALF_TRACK_F : HALF_TRACK_R),
      front ? WHEEL_Y_F : WHEEL_Y_R,
      front ? AXLE_F_Z : AXLE_R_Z,
    );
    const steer = new THREE.Group();
    const hand = new THREE.Group();
    hand.name = `wheel${i}`;
    // One wheel geometry, built with its outboard face toward +x; the −x
    // corners are flipped 180° so their outboard face points outboard.
    hand.rotation.y = negX ? Math.PI : 0;
    const spin = new THREE.Group();
    const src = build[front ? 0 : 1];
    const wm = new THREE.Mesh(src.g, src.m);
    wm.castShadow = castShadow;
    wm.receiveShadow = receiveShadow;
    wm.frustumCulled = false;
    spin.add(wm);
    hand.add(spin);
    if (src.cg) {
      const cm = new THREE.Mesh(src.cg, src.cm);
      cm.name = `caliper${i}`;
      cm.castShadow = false;
      cm.receiveShadow = true;
      cm.frustumCulled = false;
      // The caliper sits OUTSIDE `hand`: that group's 180° flip mirrors the
      // wheel front-to-back, which would swing the caliper to the leading edge.
      steer.add(cm);
    }
    steer.add(hand);
    root.add(steer);
    group.add(root);
    out.wheelRoot.push(root);
    out.wheelSteer.push(steer);
    out.wheels.push(hand);
    out.wheelSpin.push(spin);
  }
}

/** Triangles in a geometry, indexed or not. */
function triCount(g: THREE.BufferGeometry): number {
  const ix = g.getIndex();
  return (ix ? ix.count : (g.getAttribute('position') as THREE.BufferAttribute).count) / 3;
}

// ═══════════════════════════════════════════════════════ shadow proxy
//
// MEASURED, before this existed: the hero put six meshes into the shadow pass —
// the shell (5 material groups, 101,544 tris), the wing (1 group) and four wheels
// (5 groups, ~16.9 k tris each). A multi-material mesh costs one draw call PER
// GROUP in the shadow pass exactly as it does in the colour pass
// (WebGLShadowMap.renderObject loops `geometry.groups`), and CascadedShadows runs
// four cascades, so the car alone was submitting
//
//     26 groups x 4 cascades  = 104 shadow draw calls
//     170,088 tris x 4        = 680,352 triangles of shadow submission
//
// for an object whose shadow is a dark blob with a roof line on it. That is 19 %
// of the 3.6 M triangles the whole frame submits, spent on something no player
// can resolve — and it is most of the gap between "1.76 M triangles in the scene"
// and "3.6 M submitted".
//
// So the shell, the wing and the wheels stop casting, and ONE single-material,
// single-group hull of 1,596 triangles casts instead: the loft grid subsampled to
// 28 x 24, closed at both ends, plus four wheel prisms and a plate for the rear
// wing. 4 shadow draw calls, 6,384 submitted triangles.
//
// WHY IT LOSES NOTHING VISUALLY — MEASURED, NOT ASSERTED
//   Rasterising both silhouettes orthographically along five sun directions
//   (overhead, 45 front, 20 side, 10 rear, 30 three-quarter) gives:
//
//     IoU                          95.3 – 98.2 %
//     proxy area outside the old    0.03 – 0.88 %
//     old area the proxy misses     1.7  – 3.9  %
//
//   i.e. a sub-centimetre inward bias, which is smaller than one texel of any
//   cascade at the distance the car is drawn, let alone one PCF kernel. It is an
//   inward bias by construction: the proxy is built from the SAME `Shell` grid the
//   visible body is built from, at the same scale, and a chord across a convex
//   section always lies inside the curve, so the coarse hull cannot poke through
//   the body. (28 x 24 is where the curve flattens. Denser is not monotonically
//   better — the residual is the mirror stalks, which the proxy simply does not
//   have, and more rings only redistributes which rails get sampled.)
//
//   Everything else the fine mesh has and the proxy drops — shut lines, arch cuts,
//   vents, grille throat, lamp bezels — is either sub-pixel in a shadow map or is
//   a hole the tyre/lamp fills anyway. The wheels are baked at static ride height
//   rather than following suspension travel; peak travel is 108 mm on a shadow
//   that is already cast from under the car.
//
// HOW IT STAYS OUT OF THE COLOUR PASS
//   three has no "shadow-only" flag: `object.visible`, `material.visible` and
//   `object.layers` are all tested identically by WebGLShadowMap.renderObject and
//   by WebGLRenderer.projectObject, so none of them can separate the two passes.
//   `onBeforeShadow` / `onAfterShadow` can: they fire around the shadow draw and
//   nowhere else. The proxy's draw range is opened there and closed again after,
//   so the colour pass reaches it with drawRange.count = 0 and issues a draw of
//   zero primitives. Cost: one extra entry in the render list, 0 triangles.
//   Both hooks are assigned once and mutate two numbers — no per-frame allocation.
const SHADOW_PROXY_STATIONS = 28;
const SHADOW_PROXY_RINGS = 24;
/** Sides on a wheel prism. 12 is where a 0.34 m disc stops reading as a polygon. */
const SHADOW_PROXY_WHEEL_SIDES = 12;

/**
 * Subsample `sh` into a closed, single-material hull and staple the wheels and the
 * rear-wing plate onto it. Boot-time only; the arrays are throwaway.
 */
function buildShadowProxy(sh: Shell): THREE.BufferGeometry {
  const { nz, R, P } = sh;
  const pos: number[] = [];

  const emit = (idx: number): void => {
    const o = idx * 3;
    pos.push(P[o], P[o + 1], P[o + 2]);
  };
  const emitXYZ = (x: number, y: number, z: number): void => {
    pos.push(x, y, z);
  };

  // ── ring / station selection. Both lists always carry the extremes, and the
  // section list wraps (index R−1 is adjacent to index 0 — see `buildShell`).
  const zi: number[] = [];
  {
    const step = Math.max(1, Math.round((nz - 1) / (SHADOW_PROXY_STATIONS - 1)));
    for (let i = 0; i < nz - 1; i += step) zi.push(i);
    zi.push(nz - 1);
  }
  const vj: number[] = [];
  {
    const step = Math.max(1, Math.round(R / SHADOW_PROXY_RINGS));
    for (let j = 0; j < R; j += step) vj.push(j);
  }

  // ── the hull. Winding is `emitShell`'s exactly: a = (i, j), b = (i, j2),
  // c = (i+1, j2), d = (i+1, j) gives an outward normal, which matters because a
  // FrontSide caster is rendered BackSide into the shadow map (three's
  // `shadowSide` table) and a reversed hull would invert the depth it writes.
  for (let a = 0; a < zi.length - 1; a++) {
    const i0 = zi[a] * R;
    const i1 = zi[a + 1] * R;
    for (let b = 0; b < vj.length; b++) {
      const j = vj[b];
      const j2 = vj[(b + 1) % vj.length];
      emit(i0 + j); emit(i0 + j2); emit(i1 + j2);
      emit(i0 + j); emit(i1 + j2); emit(i1 + j);
    }
  }

  // ── close both ends onto the centroid of the extreme ring. The cap rings the
  // loft produces are shrunk toward their centroid but not degenerate, so without
  // this the hull has a hole at each end and writes no depth there.
  for (const end of [0, 1]) {
    const ring = (end === 0 ? 0 : nz - 1) * R;
    let cx = 0, cy = 0, cz = 0;
    for (const j of vj) {
      cx += P[(ring + j) * 3];
      cy += P[(ring + j) * 3 + 1];
      cz += P[(ring + j) * 3 + 2];
    }
    cx /= vj.length; cy /= vj.length; cz /= vj.length;
    for (let b = 0; b < vj.length; b++) {
      const j = vj[b];
      const j2 = vj[(b + 1) % vj.length];
      if (end === 0) {
        // degenerate ring in front of station 0
        emitXYZ(cx, cy, cz); emit(ring + j2); emit(ring + j);
      } else {
        emit(ring + j); emit(ring + j2); emitXYZ(cx, cy, cz);
      }
    }
  }

  // ── wheels: four prisms about the x axis at the physics hardpoints, at static
  // ride height. Radius carries TREAD_PROUD so the proxy touches the road plane
  // where the tyre does and the contact shadow does not float.
  const NW = SHADOW_PROXY_WHEEL_SIDES;
  for (let c = 0; c < 4; c++) {
    const front = c < 2;
    const negX = c === 0 || c === 2;
    const r = (front ? WHEEL_R_F : WHEEL_R_R) + TREAD_PROUD;
    const hw = (front ? TYRE_W_F : TYRE_W_R) * 0.5;
    const cx = (negX ? -1 : 1) * (front ? HALF_TRACK_F : HALF_TRACK_R);
    // `sync` hangs the hub at (r − COG_H + TREAD_PROUD), so the tread crown lands
    // exactly on y = −COG_H. Match it or the contact shadow floats 2 mm.
    const cy = (front ? WHEEL_Y_F : WHEEL_Y_R) + TREAD_PROUD;
    const cz = front ? AXLE_F_Z : AXLE_R_Z;
    const x0 = cx - hw;
    const x1 = cx + hw;
    for (let k = 0; k < NW; k++) {
      const a0 = (k / NW) * TAU;
      const a1 = ((k + 1) / NW) * TAU;
      const y0 = cy + r * Math.cos(a0), z0 = cz + r * Math.sin(a0);
      const y1 = cy + r * Math.cos(a1), z1 = cz + r * Math.sin(a1);
      // tread
      emitXYZ(x0, y0, z0); emitXYZ(x0, y1, z1); emitXYZ(x1, y1, z1);
      emitXYZ(x0, y0, z0); emitXYZ(x1, y1, z1); emitXYZ(x1, y0, z0);
      // outboard (+x) and inboard (−x) sidewalls
      emitXYZ(x1, y0, z0); emitXYZ(x1, y1, z1); emitXYZ(x1, cy, cz);
      emitXYZ(x0, y1, z1); emitXYZ(x0, y0, z0); emitXYZ(x0, cy, cz);
    }
  }

  // ── rear wing: a plate at mid-travel. The real element swings 75 mm and 15°
  // under active aero; the shadow of a 0.21 m chord on a boot lid does not
  // survive that distinction, and giving it its own caster would cost four more
  // shadow draw calls to say the same thing. Position tracks the pass-01 wing
  // move to the decklid: base = deck + 0.062, plus ~38 mm of mid-travel.
  {
    const hx = 0.545, wy = surfaceTopY(-1.83) + 0.100, hy = 0.024, wz = -1.83, hz = 0.105;
    const V: number[][] = [
      [-hx, wy - hy, wz - hz], [hx, wy - hy, wz - hz], [hx, wy + hy, wz - hz], [-hx, wy + hy, wz - hz],
      [-hx, wy - hy, wz + hz], [hx, wy - hy, wz + hz], [hx, wy + hy, wz + hz], [-hx, wy + hy, wz + hz],
    ];
    const F = [
      [4, 5, 6, 7], [1, 0, 3, 2], [3, 7, 6, 2], [0, 1, 5, 4], [1, 2, 6, 5], [0, 4, 7, 3],
    ];
    for (const f of F) {
      emitXYZ(V[f[0]][0], V[f[0]][1], V[f[0]][2]);
      emitXYZ(V[f[1]][0], V[f[1]][1], V[f[1]][2]);
      emitXYZ(V[f[2]][0], V[f[2]][1], V[f[2]][2]);
      emitXYZ(V[f[0]][0], V[f[0]][1], V[f[0]][2]);
      emitXYZ(V[f[2]][0], V[f[2]][1], V[f[2]][2]);
      emitXYZ(V[f[3]][0], V[f[3]][1], V[f[3]][2]);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  // The colour pass never draws a pixel of this, but three still binds whatever
  // attributes the borrowed material's program declares, and every lit material
  // declares `normal`.
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/**
 * Wire a proxy geometry in as the car's only shadow caster.
 *
 * `mat` is borrowed from the pool purely so this adds no material and no shader
 * program: three only reads it to test `material.visible` and to pick the shared
 * `MeshDepthMaterial` (`getDepthMaterial` — an opaque, map-free, alphaTest-0
 * material takes the shared instance, not a clone). It must be an OPAQUE,
 * FrontSide, map-free material or the depth side flips or a depth clone appears.
 */
function mountShadowProxy(out: CarBuild, geo: THREE.BufferGeometry, mat: THREE.Material): void {
  const proxy = new THREE.Mesh(geo, mat);
  proxy.name = 'shadowProxy';
  proxy.castShadow = true;
  proxy.receiveShadow = false;
  // Left cullable on purpose: a cascade whose frustum does not reach the car then
  // skips it entirely, which the visible meshes (frustumCulled = false, so the
  // body roll can never pop them) cannot do.
  proxy.frustumCulled = true;
  const count = geo.getAttribute('position').count;
  geo.setDrawRange(0, 0);
  proxy.onBeforeShadow = () => geo.setDrawRange(0, count);
  proxy.onAfterShadow = () => geo.setDrawRange(0, 0);
  out.group.add(proxy);
}

function newBuild(): CarBuild {
  const group = new THREE.Group();
  const bodyGroup = new THREE.Group();
  const wingGroup = new THREE.Group();
  const steerWheelPivot = new THREE.Group();
  group.add(bodyGroup);
  const out: CarBuild = {
    group, bodyGroup, wingGroup, steerWheelPivot,
    wheels: [], wheelRoot: [], wheelSteer: [], wheelSpin: [],
    triangles: 0, geometries: [], materials: [], lamps: null,
    dispose() {
      for (const g of this.geometries) g.dispose();
      for (const m of this.materials) m.dispose();
      this.group.clear();
      this.geometries.length = 0;
      this.materials.length = 0;
    },
  };
  return out;
}

// ── the rival ───────────────────────────────────────────────────────────────
//
// FIVE OF THE EIGHT RIVAL MATERIALS DO NOT VARY BETWEEN CARS, SO THERE IS ONE OF
// EACH.
//
// Every rival used to build all eight of its own: seven drivers x eight = 56
// material instances for a field that has five *distinct appearances* in it plus
// a per-driver paint colour and a pair of per-driver lamps. The cost is not
// shader compilation — `paint` is identical in every program parameter across the
// field and differs only in a uniform, so with the cache key now constant (see
// `KNEE_KEY`) the seven paints share one program — it is state: three's
// `setProgram` only skips a full uniform refresh when consecutive draws share the
// same material INSTANCE (`_currentMaterialId`), so seven identical-but-distinct
// trim materials sitting adjacent in the sorted render list paid seven full
// refreshes to say the same thing.
//
// `paint` stays per-car (it is the whole point of a driver's livery) and `tail` /
// `head` stay per-car because Traffic drives their `emissiveIntensity` per rival —
// sharing them would make the whole field brake together. Traffic already clones
// any lamp material it sees twice, so this would have been safe either way, but a
// material whose value is animated per instance has no business being shared.
interface RivalShared {
  dark: THREE.MeshStandardMaterial;
  bright: THREE.MeshPhysicalMaterial;
  glass: THREE.MeshPhysicalMaterial;
  alloy: THREE.MeshPhysicalMaterial;
  rubber: THREE.MeshStandardMaterial;
}
let RIVAL_SHARED: RivalShared | null = null;

/**
 * The colour-independent half of a rival's pool, built once.
 *
 * Traffic owns disposal of every material it is handed (it never calls the
 * builder's `dispose`), so the cache drops itself the moment any member is
 * disposed and the next build makes a fresh set. Without that, a Traffic rebuild
 * after a `setCount` would hand out five already-disposed materials.
 */
function rivalSharedMaterials(): RivalShared {
  if (RIVAL_SHARED) return RIVAL_SHARED;
  const dark = new THREE.MeshStandardMaterial({
    color: 0x0d0f12, roughness: 0.74, metalness: 0, envMapIntensity: 0.45,
    side: THREE.DoubleSide,
  });
  dark.name = 'rivalTrim';
  const bright = new THREE.MeshPhysicalMaterial({
    color: 0xb4b9c0, metalness: 1, roughness: 0.28, envMapIntensity: 0.9,
  });
  bright.name = 'rivalBright';
  patchPaintKnee(bright);
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x161d1c, metalness: 0, roughness: 0.030, ior: 1.52,
    transparent: true, opacity: 0.15, specularIntensity: 1.0, envMapIntensity: 1.5,
    side: THREE.FrontSide, depthWrite: false,
  });
  glass.name = 'rivalGlass';
  patchGlassFresnel(glass);
  const alloy = new THREE.MeshPhysicalMaterial({
    color: 0x7f848a, metalness: 1, roughness: 0.34, envMapIntensity: 0.85, side: THREE.DoubleSide,
  });
  alloy.name = 'rivalAlloy';
  patchPaintKnee(alloy);
  const rubber = new THREE.MeshStandardMaterial({
    color: 0x1b1c1e, roughness: 0.92, metalness: 0, envMapIntensity: 0.25,
  });
  rubber.name = 'rivalTyre';
  const shared: RivalShared = { dark, bright, glass, alloy, rubber };
  const drop = () => {
    if (RIVAL_SHARED === shared) RIVAL_SHARED = null;
  };
  for (const m of [dark, bright, glass, alloy, rubber]) m.addEventListener('dispose', drop);
  RIVAL_SHARED = shared;
  return shared;
}

function buildRivalCar(opts: CarBuildOptions): CarBuild {
  const out = newBuild();
  const G = (g: THREE.BufferGeometry) => {
    out.geometries.push(g);
    out.triangles += triCount(g);
    return g;
  };

  // ── materials. No textures at all: a rival never fills enough of the frame for
  // a flake normal or a carbon weave to resolve, and `textures.surface` maps are
  // MEMOISED and shared, so seven rivals re-tiling them would corrupt the hero's.
  // The indirect-specular knee IS applied, because without it a full-gloss panel
  // over this world's featureless sky probe goes chalk white at grazing incidence,
  // which is the single defect that made the hero read as pink clay for two passes.
  const paint = new THREE.MeshPhysicalMaterial({
    color: opts.paint,
    metalness: 0.74,
    roughness: 0.31,
    clearcoat: 0.85,
    clearcoatRoughness: 0.055,
    envMapIntensity: 0.85,
    side: THREE.FrontSide,
  });
  paint.name = 'rivalPaint';
  patchPaintKnee(paint);
  const { dark, bright, glass, alloy, rubber } = rivalSharedMaterials();
  const tail = new THREE.MeshStandardMaterial({
    color: 0x2a0304, emissive: 0xff0810, emissiveIntensity: 0.72, roughness: 0.35, metalness: 0,
  });
  tail.name = 'rivalTailLamp';
  tail.userData.role = 'tailLamp';
  const head = new THREE.MeshStandardMaterial({
    color: 0x101418, emissive: 0xdfeaff, emissiveIntensity: 0.6, roughness: 0.3, metalness: 0,
  });
  head.name = 'rivalHeadLamp';
  head.userData.role = 'headLamp';
  out.materials.push(paint, dark, bright, tail, head, glass, alloy, rubber);
  out.lamps = { head, tail };

  // ── body ──────────────────────────────────────────────────────────────────
  const shell = buildShell();
  const bodySurf = new Surf();
  bodySurf.remap = RIVAL_SHELL_REMAP;
  const glassSurf = new Surf();
  // One glass slot: the hero splits side glass / header shade band / windscreen /
  // dash-reflection veil across four materials, and each of those is a draw call
  // per car. A rival is one dark pane.
  glassSurf.remap = [0, 0, 0, 0, 0];
  const spare = new Surf();
  emitShell(shell, bodySurf, glassSurf, spare);

  addArchLiner(bodySurf, AXLE_F_Z, ARCH_R_F, 1, MS_TRIM, MS_PAINT);
  addArchLiner(bodySurf, AXLE_F_Z, ARCH_R_F, -1, MS_TRIM, MS_PAINT);
  addArchLiner(bodySurf, AXLE_R_Z, ARCH_R_R, 1, MS_TRIM, MS_PAINT);
  addArchLiner(bodySurf, AXLE_R_Z, ARCH_R_R, -1, MS_TRIM, MS_PAINT);
  addSplitterAndDiffuser(bodySurf);
  addSideSkirts(bodySurf);
  addGrille(bodySurf);
  addIntakes(bodySurf);
  addMirrors(bodySurf, glassSurf);
  addExhausts(bodySurf);

  // Lamps are authored in RS_* directly, so they go in their own Surf rather than
  // through the shell remap.
  const lampSurf = new Surf();
  addRivalLamps(lampSurf);

  const bodyBuilt = bodySurf.build(32);
  const bodyPool: THREE.Material[] = [paint, dark, bright];
  const bodyMats: THREE.Material[] = [];
  for (const id of bodyBuilt.order) bodyMats.push(bodyPool[id] ?? dark);
  const bodyMesh = new THREE.Mesh(G(bodyBuilt.geometry), bodyMats);
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = false;
  bodyMesh.frustumCulled = false;
  out.bodyGroup.add(bodyMesh);

  const lampBuilt = lampSurf.build(34);
  const lampPool: THREE.Material[] = [paint, dark, bright, tail, head];
  const lampMats: THREE.Material[] = [];
  for (const id of lampBuilt.order) lampMats.push(lampPool[id] ?? dark);
  const lampMesh = new THREE.Mesh(G(lampBuilt.geometry), lampMats);
  lampMesh.castShadow = false;
  lampMesh.frustumCulled = false;
  out.bodyGroup.add(lampMesh);

  // ── rear wing ─────────────────────────────────────────────────────────────
  // Authored in wing-local space exactly as the hero's is, so it needs its own
  // mesh under `wingGroup`. Placement is DERIVED, not the hero's literal
  // (0, 0.560, −1.985): `profileSeed` moves both the tail and the boot deck, and a
  // wing sitting at a constant height above a deck that has moved is exactly the
  // "floating shelf" the rival blockout was accused of. 236 mm ahead of the tail
  // and 72 mm above the deck are the hero's own offsets, measured.
  const wingSurf = new Surf();
  addRivalWing(wingSurf, 0.545);
  const wingBuilt = wingSurf.build(36);
  const wingMats: THREE.Material[] = [];
  for (const id of wingBuilt.order) wingMats.push(lampPool[id] ?? dark);
  const wingMesh = new THREE.Mesh(G(wingBuilt.geometry), wingMats);
  wingMesh.castShadow = true;
  wingMesh.frustumCulled = false;
  const zWing = Z_TAIL + 0.236;
  out.wingGroup.position.set(0, surfaceTopY(zWing) + 0.072, zWing);
  out.wingGroup.add(wingMesh);
  out.bodyGroup.add(out.wingGroup);

  const glassBuilt = glassSurf.build(26);
  const glassMesh = new THREE.Mesh(G(glassBuilt.geometry), glass);
  glassMesh.castShadow = false;
  glassMesh.renderOrder = 3;
  glassMesh.frustumCulled = false;
  out.bodyGroup.add(glassMesh);

  // ── wheels ────────────────────────────────────────────────────────────────
  const wheelPool: THREE.Material[] = [alloy, rubber];
  const built: { g: THREE.BufferGeometry; m: THREE.Material[]; cg: null; cm: THREE.Material[] }[] = [];
  for (const front of [true, false]) {
    const w = buildWheelGeometry(front);
    // `buildWheelGeometry` owns its Surf, so the slot collapse is applied to the
    // finished material list rather than through `Surf.remap`. Same result, and it
    // keeps the wheel builder authored in MW_* for both LODs.
    for (let i = 0; i < w.surf.mat.length; i++) w.surf.mat[i] = RIVAL_WHEEL_REMAP[w.surf.mat[i]];
    const b = w.surf.build(40);
    const mm: THREE.Material[] = [];
    for (const id of b.order) mm.push(wheelPool[id] ?? alloy);
    built.push({ g: b.geometry, m: mm, cg: null, cm: [] });
    out.geometries.push(b.geometry);
  }
  // Counted per CORNER, not per geometry: two of each are drawn.
  for (const b of built) {
    out.triangles += 2 * triCount(b.g);
  }
  mountWheels(out.group, built, out, true);
  return out;
}

/**
 * The hero's active rear wing. Lifted verbatim out of the constructor when the
 * geometry moved into `buildCarBody`; the arithmetic is untouched.
 */
function buildHeroWing(): Surf {
  const S = new Surf();
    // Aerofoil: cambered section lofted along the span at a fixed 8° of
    // incidence, tapering in chord toward the tips so the plan view is not a
    // plank. The span ends inboard of the rear-quarter shoulders.
    //
    // 0.615 half-span put the endplates and the wing tips level with the
    // widest point of the bodywork; from the rear 3/4 they read as a detached
    // mass floating outboard of the car. 0.545 tucks the whole assembly
    // clearly inside the silhouette.
    const span = 0.545;
    const AOA = Math.tan(8 * DEG);
    const rings: number[][][] = [];
    const NW = 14;
    for (let i = 0; i <= NW; i++) {
      const t = i / NW;
      const x = lerp(-span, span, t);
      const chordScale = 1 - 0.18 * Math.pow(Math.abs(x) / span, 2.4);
      const ring: number[][] = [];
      const K = 16;
      for (let j = 0; j < K; j++) {
        const s = j / K;
        const a = s * TAU;
        // cosine-spaced chord station: dense at the leading-edge radius and at
        // the trailing edge, which is where the section actually has curvature
        const cx2 = 0.5 + 0.5 * Math.cos(a);
        const th = 0.115 * Math.sin(Math.PI * Math.pow(cx2, 0.72)) * (a < Math.PI ? 1 : -0.62);
        // Chord back UP 0.210 -> 0.255 and thickness factor 0.22 -> 0.15:
        // the round-2 frames still read the element as "scaffold pipe", and
        // the measured reason is aspect — 21 cm of chord against ~5 cm of
        // section depth is 4:1, which from the rear 3/4 (where the chord
        // foreshortens) presents as a rounded bar. 25.5 cm against ~3.4 cm is
        // 7.5:1: a plank with a visibly flat upper surface and a thin
        // trailing edge, which is what a wing profile IS on camera.
        const zc2 = (cx2 - 0.45) * 0.255 * chordScale;
        ring.push([x, (th - 0.10 * cx2 * cx2) * 0.15 * chordScale + zc2 * AOA, zc2, t, s]);
      }
      rings.push(ring);
    }
    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < rings[i].length; j++) {
        const j2 = (j + 1) % rings[i].length;
        S.quad(rings[i][j], rings[i + 1][j], rings[i + 1][j2], rings[i][j2], MS_CARBON);
      }
    }
    // Gurney flap along the trailing edge — 12 mm, and the single most
    // recognisable detail on a real race wing. Both faces plus the tip edge,
    // because the rear 3/4 is exactly the angle this is seen from.
    const GT = 0.0016;
    for (let i = 0; i < rings.length - 1; i++) {
      const te0 = rings[i][rings[i].length >> 1];
      const te1 = rings[i + 1][rings[i + 1].length >> 1];
      const q = (dz: number, flip: boolean) => {
        const A = [te0[0], te0[1], te0[2] + dz, 0, 0];
        const B = [te1[0], te1[1], te1[2] + dz, 1, 0];
        const C = [te1[0], te1[1] + 0.012, te1[2] + dz + 0.002, 1, 1];
        const D = [te0[0], te0[1] + 0.012, te0[2] + dz + 0.002, 0, 1];
        if (flip) S.quad(D, C, B, A, MS_CARBON);
        else S.quad(A, B, C, D, MS_CARBON);
      };
      q(GT, false);
      q(-GT, true);
      S.quad(
        [te0[0], te0[1] + 0.012, te0[2] - GT + 0.002, 0, 0],
        [te1[0], te1[1] + 0.012, te1[2] - GT + 0.002, 1, 0],
        [te1[0], te1[1] + 0.012, te1[2] + GT + 0.002, 1, 1],
        [te0[0], te0[1] + 0.012, te0[2] + GT + 0.002, 0, 1],
        MS_CARBON,
      );
    }
    for (const e of [0, rings.length - 1]) {
      const r = rings[e];
      for (let j = 1; j < r.length - 1; j++) {
        if (e === 0) S.tri(r[0], r[j + 1], r[j], MS_CARBON);
        else S.tri(r[0], r[j], r[j + 1], MS_CARBON);
      }
    }
    for (const sx of [-1, 1]) {
      // Swan-neck uprights: they arc up from a base plate on the deck and meet
      // the *upper* surface of the aerofoil, so the working (lower) surface is
      // left clean. Straight posts under the wing were the "shelf on two
      // sticks" read.
      const neck: THREE.Vector3[] = [];
      const nUp: THREE.Vector3[] = [];
      const NN = 7;
      for (let i = 0; i <= NN; i++) {
        const t = i / NN;
        // Base raised −0.094 -> −0.050: the mount is now measured off the real
        // deck (element plane 62 mm above it, see buildHeroCar), so a 94 mm
        // drop would bury half the blade inside the boot lid. The arc now runs
        // plate-top to element in the visible 50 mm.
        // Base dropped −0.050 -> −0.080 in lockstep with the taller mount
        // (element plane now 92 mm over the deck): the plate must stay seated
        // ON the paint, so the visible blade grows from 50 to 80 mm.
        neck.push(new THREE.Vector3(
          sx * lerp(0.400, 0.430, t),
          lerp(-0.080, 0.030, t) + Math.sin(t * Math.PI) * 0.012,
          lerp(0.104, -0.020, t * t),
        ));
        nUp.push(new THREE.Vector3(1, 0, 0));
      }
      // 0.036×0.010 necks vanished in the side view and left the wing reading
      // as a floating paddle (shot 09 — critics took the endplate for a wing
      // mirror on a stalk). A real swan-neck is a forged blade ~40×18 mm.
      addSweep(S, neck, nUp, roundRect(0.040, 0.018, 0.008, 2), MS_CARBON, true, true);
      // base plate seated on the deck: centre 85 mm under the element plane (deck + 7 mm at rest),
      // so its top face rides a few millimetres proud of the lid
      addBoxM(S, new THREE.Matrix4().makeTranslation(sx * 0.400, -0.085, 0.098), 0.050, 0.009, 0.064, MS_CARBON, 3);

      // Endplate: a real profile — swept-back leading edge, cropped lower
      // trailing corner — rather than a rectangular tab.
      // Shrunk ~20% in both axes for pass 01: at 0.29 × 0.17 m the plate seen
      // edge-on from the side was a solid black mass off the tail — the
      // critics' "cone-shaped end caps". At 0.24 × 0.13 m it reads as a plate
      // bracketing the element, not a lump hanging past it.
      const ep: [number, number][] = [
        [0.122, -0.042], [0.122, 0.040], [0.044, 0.066], [-0.080, 0.060],
        [-0.114, 0.024], [-0.114, -0.040], [-0.050, -0.066], [0.070, -0.066],
      ];
      // 9 mm -> 14 mm plate thickness: edge-on from the side the old plate was
      // a sub-pixel sliver whose swept outline aliased into the "antenna
      // spikes" / "mangled cones" read. A show-car endplate is a fat sandwich.
      const x0 = sx * (span - 0.006);
      const x1 = sx * (span + 0.008);
      for (let i = 0; i < ep.length; i++) {
        const j = (i + 1) % ep.length;
        const A = [x0, ep[i][1], ep[i][0], 0, 0];
        const B = [x0, ep[j][1], ep[j][0], 1, 0];
        const C = [x1, ep[j][1], ep[j][0], 1, 1];
        const D = [x1, ep[i][1], ep[i][0], 0, 1];
        // The rim normal is (0, dz, −dy) × sign(x1 − x0); the outline is wound
        // clockwise seen from +x, so the +x plate needs the reversed order.
        if (sx > 0) S.quad(D, C, B, A, MS_CARBON);
        else S.quad(A, B, C, D, MS_CARBON);
      }
      for (const [xe, plusX] of [[x0, sx < 0], [x1, sx > 0]] as [number, boolean][]) {
        const ctr = [xe, 0, 0.005, 0.5, 0.5];
        for (let i = 0; i < ep.length; i++) {
          const j = (i + 1) % ep.length;
          const A = [xe, ep[i][1], ep[i][0], 0, 0];
          const B = [xe, ep[j][1], ep[j][0], 1, 0];
          if (plusX) S.tri(B, A, ctr, MS_CARBON);
          else S.tri(A, B, ctr, MS_CARBON);
        }
      }
    }
  return S;
}

// ── the hero ────────────────────────────────────────────────────────────────
//
// Transcribed verbatim from what `VehicleModel`'s constructor used to do inline,
// in the same order, so the emitted vertex stream is byte-for-byte what it was.
// The class still owns the material pool (it is 300 lines of art direction with
// per-material shader patches and named handles the animation needs) and hands it
// in; this function owns the geometry and the scene graph. Verified by comparing
// per-mesh vertex counts and bounding boxes before and after the extraction.

function heroFallbackPool(paintColor: THREE.ColorRepresentation): CarMaterialPool {
  // Only reached when a caller asks for `lod: 'hero'` without a pool — i.e. the
  // measurement harness. Deliberately texture-free so it needs no DOM.
  const p = new THREE.MeshPhysicalMaterial({ color: paintColor, metalness: 0.76, roughness: 0.3, clearcoat: 1 });
  const d = new THREE.MeshStandardMaterial({ color: 0x0d0f12, roughness: 0.74 });
  const g = new THREE.MeshPhysicalMaterial({ color: 0x161d1c, transparent: true, opacity: 0.14, depthWrite: false });
  const five = [p, d, d, d, d];
  return {
    shell: five,
    glass: [g, g, g, g, g],
    interior: [d, d, d, d, d, d, d, d],
    lamp: [d, d, g, d, d, g, d, d, d, g],
    wheel: [d, d, d, d, d, d],
    wheelRear: [d, d, d, d, d, d],
    caliper: [d, d, d, d],
    wing: d,
    instrument: d,
  };
}

function buildHeroCar(opts: CarBuildOptions, tier: 'low' | 'medium' | 'high' | 'ultra'): CarBuild {
  const out = newBuild();
  const hi = tier === 'high' || tier === 'ultra';
  const M = opts.materials ?? heroFallbackPool(opts.paint);
  const G = (g: THREE.BufferGeometry) => {
    out.geometries.push(g);
    out.triangles += triCount(g);
    return g;
  };

  // ── shell ─────────────────────────────────────────────────────────────────
  const shell = buildShell();
  const bodySurf = new Surf();
  const glassSurf = new Surf();
  const innerSurf = new Surf();
  emitShell(shell, bodySurf, glassSurf, innerSurf);

  addArchLiner(bodySurf, AXLE_F_Z, ARCH_R_F, 1, MS_TRIM, MS_PAINT);
  addArchLiner(bodySurf, AXLE_F_Z, ARCH_R_F, -1, MS_TRIM, MS_PAINT);
  addArchLiner(bodySurf, AXLE_R_Z, ARCH_R_R, 1, MS_TRIM, MS_PAINT);
  addArchLiner(bodySurf, AXLE_R_Z, ARCH_R_R, -1, MS_TRIM, MS_PAINT);

  const sealWS = densifyPoly(AP_WINDSCREEN);
  const sealRS = densifyPoly(AP_REARSCREEN);
  const sealDLO = densifyPoly(AP_DLO);
  // A coarser resample for the cabin-side garnish: it is a 4-ring ribbon in
  // permanent shadow, so it does not need the seal's 22 mm station spacing, and
  // at 34 mm the whole addition is ~3 k triangles.
  const trimWS = densifyPoly(AP_WINDSCREEN, 0.034);
  const trimRS = densifyPoly(AP_REARSCREEN, 0.034);
  const trimDLO = densifyPoly(AP_DLO, 0.034);
  for (const side of [1, -1]) {
    addSeal(bodySurf, sealWS, side, MS_BRIGHT, MS_TRIM);
    addSeal(bodySurf, sealRS, side, MS_BRIGHT, MS_TRIM);
    addSeal(bodySurf, sealDLO, side, MS_BRIGHT, MS_TRIM);
    addInnerTrim(innerSurf, trimWS, side, MI_PLASTIC);
    addInnerTrim(innerSurf, trimRS, side, MI_PLASTIC);
    addInnerTrim(innerSurf, trimDLO, side, MI_PLASTIC);
  }

  addSplitterAndDiffuser(bodySurf);
  addSideSkirts(bodySurf);
  addGrille(bodySurf);
  addIntakes(bodySurf);
  addMirrors(bodySurf, glassSurf);
  addExhausts(bodySurf);
  addDetailBits(bodySurf);

  // 32° rather than 38°: the rocker / feature-line / shoulder / belt / cant
  // rails have to break the shading to read as creases at all, and at 38° the
  // shallower ones were being averaged smooth.
  const shellBuilt = bodySurf.build(32);
  const shellMats: THREE.Material[] = [];
  for (const id of shellBuilt.order) shellMats.push(M.shell[id] ?? M.shell[MS_TRIM]);
  const bodyMesh = new THREE.Mesh(G(shellBuilt.geometry), shellMats);
  // Casting is the shadow proxy's job now — see `buildShadowProxy`. This mesh at
  // 101,544 triangles across 5 material groups was 20 of the car's 104 shadow
  // draw calls and 406 k of its 680 k submitted shadow triangles.
  bodyMesh.castShadow = false;
  bodyMesh.receiveShadow = true;
  bodyMesh.frustumCulled = false;
  out.bodyGroup.add(bodyMesh);

  // ── glass ─────────────────────────────────────────────────────────────────
  const glassBuilt = glassSurf.build(26);
  bakeGlassVeil(glassBuilt.geometry);
  const glassMats: THREE.Material[] = [];
  for (const id of glassBuilt.order) glassMats.push(M.glass[id] ?? M.glass[0]);
  const glassMesh = new THREE.Mesh(G(glassBuilt.geometry), glassMats);
  glassMesh.castShadow = false;
  glassMesh.receiveShadow = false;
  glassMesh.renderOrder = 3;
  glassMesh.frustumCulled = false;
  out.bodyGroup.add(glassMesh);

  // ── interior ──────────────────────────────────────────────────────────────
  const cockpit = buildCockpit();
  for (let i = 0; i < innerSurf.mat.length; i++) cockpit.surf.mat.push(innerSurf.mat[i]);
  for (let i = 0; i < innerSurf.pos.length; i++) cockpit.surf.pos.push(innerSurf.pos[i]);
  for (let i = 0; i < innerSurf.uv.length; i++) cockpit.surf.uv.push(innerSurf.uv[i]);

  const intBuilt = cockpit.surf.build(42);
  bakeCabinAO(intBuilt.geometry);
  const intMats: THREE.Material[] = [];
  for (const id of intBuilt.order) intMats.push(M.interior[id] ?? M.interior[MI_PLASTIC]);
  const intMesh = new THREE.Mesh(G(intBuilt.geometry), intMats);
  intMesh.castShadow = false;
  intMesh.receiveShadow = true;
  intMesh.frustumCulled = false;
  out.bodyGroup.add(intMesh);

  // steering wheel
  const swBuilt = buildSteeringWheel().build(40);
  bakeUniformAO(swBuilt.geometry, 0.80);
  const swMats: THREE.Material[] = [];
  for (const id of swBuilt.order) swMats.push(M.interior[id] ?? M.interior[MI_PLASTIC]);
  const swMesh = new THREE.Mesh(G(swBuilt.geometry), swMats);
  swMesh.castShadow = false;
  out.steerWheelPivot.position.set(DRIVER_X, 0.365, 0.105);
  out.steerWheelPivot.rotation.x = -1.20;
  out.steerWheelPivot.add(swMesh);
  out.bodyGroup.add(out.steerWheelPivot);
  // steering column
  const colGeo = new THREE.CylinderGeometry(0.028, 0.034, 0.24, 12, 1, true);
  bakeUniformAO(colGeo, 0.34);
  const colMesh = new THREE.Mesh(G(colGeo), M.interior[MI_PLASTIC]);
  colMesh.position.set(DRIVER_X, 0.311, 0.195);
  colMesh.rotation.x = Math.PI / 2 - 1.20;
  out.bodyGroup.add(colMesh);

  // instruments (emissive)
  const insBuilt = buildInstruments().build(45);
  const insMesh = new THREE.Mesh(G(insBuilt.geometry), M.instrument);
  insMesh.castShadow = false;
  insMesh.frustumCulled = false;
  out.bodyGroup.add(insMesh);

  // Textured dial faces + centre-screen skin (PASS 01) — sit BEHIND the
  // emissive rings/ticks/needles (larger z = away from the driver) and in
  // front of the flat cluster/stack plastic, so the binnacle reads as two
  // drawn instruments rather than "a flat blue decal below the wheel".
  if (M.dialFace) {
    const uvPlane = (
      w: number, h: number, u0: number, v0: number, u1: number, v1: number,
    ): THREE.PlaneGeometry => {
      const g = new THREE.PlaneGeometry(w, h);
      const uv = g.getAttribute('uv') as THREE.BufferAttribute;
      for (let i = 0; i < uv.count; i++) {
        uv.setXY(i, u0 + uv.getX(i) * (u1 - u0), v0 + uv.getY(i) * (v1 - v0));
      }
      return g;
    };
    // dial faces: two 176 px squares centred at (96,128) and (288,128).
    // u is swapped (u0 > u1): the planes are turned 180° about Y to face the
    // driver, which mirrors the texture horizontally; the swap mirrors it
    // back so the redline arc stays at the end of the sweep.
    const dialUV: [number, number, number][] = [
      [-0.058, 184 / 512, 8 / 512],
      [0.058, 376 / 512, 200 / 512],
    ];
    for (const [dx, u0, u1] of dialUV) {
      const g = uvPlane(0.098, 0.098, u0, 40 / 256, u1, 216 / 256);
      const m = new THREE.Mesh(G(g), M.dialFace);
      m.position.set(DRIVER_X + dx, 0.152 + DASH_LIFT, 0.1453);
      m.rotation.y = Math.PI;
      m.castShadow = false;
      m.frustumCulled = false;
      out.bodyGroup.add(m);
    }
    // centre screen: covers the emissive slab 1.8 mm behind it (same u-swap)
    const sg = uvPlane(0.108, 0.070, 504 / 512, 52 / 256, 392 / 512, 204 / 256);
    const sm = new THREE.Mesh(G(sg), M.dialFace);
    sm.position.set(0, 0.150 + DASH_LIFT, 0.2887);
    sm.rotation.set(0.30, Math.PI, 0);
    sm.castShadow = false;
    sm.frustumCulled = false;
    out.bodyGroup.add(sm);
  }

  // ── lamps ─────────────────────────────────────────────────────────────────
  const lampSurf = new Surf();
  addHeadlights(lampSurf);
  addTaillights(lampSurf);
  const lampBuilt = lampSurf.build(34);
  const lampMats: THREE.Material[] = [];
  for (const id of lampBuilt.order) lampMats.push(M.lamp[id] ?? M.lamp[ML_HOUSING]);
  const lampMesh = new THREE.Mesh(G(lampBuilt.geometry), lampMats);
  lampMesh.castShadow = false;
  lampMesh.frustumCulled = false;
  lampMesh.renderOrder = 2;
  out.bodyGroup.add(lampMesh);

  // ── active rear wing ──────────────────────────────────────────────────────
  const wingBuilt = buildHeroWing().build(36);
  const wingMats: THREE.Material[] = [];
  for (const id of wingBuilt.order) wingMats.push(id === MS_PAINT ? M.shell[MS_PAINT] : M.wing);
  const wingMesh = new THREE.Mesh(G(wingBuilt.geometry), wingMats);
  // The proxy carries a plate at the wing's mid-travel position instead.
  wingMesh.castShadow = false;
  // PASS 01 — the assembly is now anchored to the DECK, not to a literal.
  // At (0.548, −1.985) the deck below the mount had already fallen away
  // toward the tail (yTop 0.488 there against 0.514 at −1.80) and the old
  // 0.29 m endplates reached to z ≈ −2.13 — the tail tip — so from the side
  // the element read as "a floating black pipe with cone tips … attached to
  // nothing on the decklid" (shots 01/08/09). z = −1.83 brings the whole
  // chord and both swan-neck base plates over the flat of the boot lid (rear
  // screen ends at −1.585, tail at −2.22), and the height is measured off
  // that deck rather than assumed: element plane 62 mm above the lid, the
  // reshaped neck bases (local −0.055) seating their plates ON the paint.
  const wingDeckY = surfaceTopY(-1.83);
  // 62 -> 92 mm above the deck: at 62 the element visually merged with the
  // decklid line from every chase angle and the swan-necks vanished, which is
  // half of why it read as a bar lying on the deck rather than a mounted wing.
  // 92 mm keeps chord + both neck bases over the boot flat (the pass-01
  // "floating past the tail" failure was the Z anchor, unchanged here).
  const wingBaseY = wingDeckY + 0.092;
  out.wingGroup.position.set(0, wingBaseY, -1.83);
  // sync() animates active aero from this base rather than re-deriving it.
  out.wingGroup.userData.baseY = wingBaseY;
  out.wingGroup.add(wingMesh);
  out.bodyGroup.add(out.wingGroup);

  // ── wheels ────────────────────────────────────────────────────────────────
  const built: { g: THREE.BufferGeometry; m: THREE.Material[]; cg: THREE.BufferGeometry; cm: THREE.Material[] }[] = [];
  for (const front of [true, false]) {
    const w = buildWheelGeometry(front);
    const b = w.surf.build(hi ? 34 : 40);
    const pool = front ? M.wheel : M.wheelRear;
    const mm: THREE.Material[] = [];
    for (const id of b.order) mm.push(pool[id] ?? pool[MW_ALLOY]);
    const cb = w.caliper.build(38);
    const cmm: THREE.Material[] = [];
    for (const id of cb.order) cmm.push(M.caliper[id] ?? M.caliper[0]);
    built.push({ g: b.geometry, m: mm, cg: cb.geometry, cm: cmm });
    out.geometries.push(b.geometry, cb.geometry);
    out.triangles += 2 * (triCount(b.geometry) + triCount(cb.geometry));
  }
  // Casting off, receiving ON: four wheels at ~16.9 k triangles across 5 material
  // groups each were 80 of the car's 104 shadow draw calls, and a wheel's shadow
  // is the underside of the car. They still take the body's shadow, which is what
  // makes the tyre read as being under an arch rather than beside it.
  mountWheels(out.group, built, out, false, true);

  // ── the one shadow caster ─────────────────────────────────────────────────
  // Built from the loft grid that is already in hand, so it costs no second
  // evaluation of the profile. `M.shell[MS_GAP]` is the shut-line black: opaque,
  // FrontSide, map-free, already in the pool and already registered with the
  // environment, which is exactly what `mountShadowProxy` needs and means the
  // proxy adds neither a material nor a program.
  const proxyGeo = buildShadowProxy(shell);
  out.geometries.push(proxyGeo);
  mountShadowProxy(out, proxyGeo, M.shell[MS_GAP] ?? M.shell[MS_TRIM] ?? M.shell[0]);
  return out;
}

// ═══════════════════════════════════════════════════════ scratch (hot path)

const _col = new THREE.Color();

// ═══════════════════════════════════════════════════════ VehicleModel

export class VehicleModel implements IVehicleModel {
  readonly object = new THREE.Group();
  readonly cameraAnchor = new THREE.Object3D();
  readonly cockpitAnchor = new THREE.Object3D();

  // The scene graph comes back from `buildCarBody({ lod: 'hero' })`; these are
  // pointers into it, kept because `sync()` drives them every frame.
  private bodyGroup!: THREE.Group;
  private wingGroup!: THREE.Group;
  private steerWheelPivot!: THREE.Group;

  private wheelRoot: THREE.Object3D[] = [];
  private wheelSteer: THREE.Object3D[] = [];
  private wheelSpin: THREE.Object3D[] = [];
  private spinAngle = [0, 0, 0, 0];

  private paint!: THREE.MeshPhysicalMaterial;
  private discMat: THREE.MeshStandardMaterial[] = [];
  private ledMat!: THREE.MeshStandardMaterial;
  private lensMat!: THREE.MeshPhysicalMaterial;
  private tailMat!: THREE.MeshStandardMaterial;
  private tailLensMat!: THREE.MeshPhysicalMaterial;
  private reverseMat!: THREE.MeshStandardMaterial;
  private instrumentMat!: THREE.MeshBasicMaterial;
  private dialFaceMat!: THREE.MeshBasicMaterial;
  private headlights: THREE.SpotLight[] = [];
  private cabinFill!: THREE.PointLight;
  private tailGlow!: THREE.PointLight;

  private geometries: THREE.BufferGeometry[] = [];
  private materials: THREE.Material[] = [];
  private ownTextures: THREE.Texture[] = [];

  // animation state
  private roll = 0;
  private pitch = 0;
  private heave = 0;
  private brakeHeat = 0;
  private wingT = 0;
  /** Deck-derived wing rest height, published by buildHeroCar via userData. */
  private wingBaseY = 0.548;
  /** Dry-paint clearcoat roughness, kept so the rain sheen can lerp from it. */
  private paintCcRough = 0.042;
  private steerVis = 0;

  constructor(private ctx: GameContext) {
    // `setLOD` is `buildCarBody`'s job now — it has to set the rival's switches
    // too, and one call site for it is the whole point.
    const tier = ctx.quality.tier;

    this.cameraAnchor.position.set(0, 0.80, -0.60);
    // Driver eye. THE PASS-03 COCKPIT FRAME HAD NO INTERIOR IN IT BECAUSE THE EYE
    // WAS 110 mm TOO HIGH, not because the interior does not exist. Three critics
    // filed "no dash, no wheel, no binnacle, no seats"; all of that geometry is
    // built below (`buildCockpit`, `buildSteeringWheel`, `buildInstruments`) and
    // was simply out of frame under the bottom edge. The arithmetic, with the
    // rig's 38–48° vertical cockpit lens (≈24 px/deg at 1080p):
    //
    //   dash crown  y = 0.341, z = +0.270  →  from (0.600, −0.470) that is
    //                atan(0.259 / 0.740) = 19.3° below the eye = pixel ~1064,
    //                i.e. the top of the dash was 16 px from the frame edge and
    //                everything else was off-screen. What filled the frame
    //                instead was the roof liner, the A-pillar and the road seen
    //                over the cowl — exactly what the reviews describe.
    //   at y = 0.492 the same point is 11.4° down = pixel ~875, so the dash
    //                occupies the bottom fifth, the wheel rim crown (0.427) sits
    //                4.7° down at pixel ~713, and the binnacle reads between them.
    //
    // 0.492 is also the anatomically correct number, which is the real check: the
    // seat cushion crowns at y = −0.148, so this is a 0.640 m seated eye height,
    // dead centre of the 0.62–0.68 m human range. 0.600 was 0.748 m — nobody is
    // that tall sitting down, and it is why the view read as a roof-mounted
    // camera. |x| also comes in from 0.37 to 0.325: the windscreen aperture is
    // only ±0.576 wide, so at the full seat offset the NEAR pillar (the one on the
    // driver's outboard side) sat 17° off-axis and ate a third of the frame ("the
    // aperture is a lopsided hole"). 0.325 buys 4° of that back while keeping the
    // wheel and binnacle just off centre, where a real driver sees them. Sides are
    // deliberately not named in that argument — it is about the magnitude, and the
    // side comes from DRIVER_X.
    //
    // HANDEDNESS (this pass). The x was −0.325 because the cabin was built at
    // −0.37 in the belief that −x was the car's left. −x is the driver's RIGHT,
    // so the cockpit camera was sitting in the passenger's seat looking out over
    // a mirrored dash. It is now DRIVER_X pulled 45 mm inboard along RIGHT_X, so
    // the eye moves with the seat by construction and cannot drift apart from it
    // again. The magnitude (0.325) and the near-pillar clearance argument above
    // are unchanged; only the side is.
    // ROUND 3, +30 mm up / +30 mm forward (0.492 → 0.522, −0.455 → −0.425).
    // The pass-02 cockpit frame shows the rim crown crossing mid-frame and the
    // driver's own seat bolster + pillar filling the left third: the presentation
    // critic asks for "wheel in the lower quarter, bolster out of frame". The
    // magnitude is deliberately a third of the pass-03 overshoot (0.600, which
    // emptied the frame of interior entirely); at 0.522 the eye is a 0.670 m
    // seated height — top of the human range, not above it — and the dash top
    // drops ~3° in frame while the near bolster falls below the frame edge.
    // WAVE 4: eye 40 mm further BACK (−0.425 → −0.465) and 13 mm up. The pass
    // frames crop the instrument cluster at the bottom edge — the binnacle
    // subtends too much angle from an eye 0.43 m off the wheel. Pulling the
    // head back toward the seat (real seating puts the eye ~0.55 m from the
    // rim) shrinks the wheel in frame and lifts the whole binnacle above the
    // frame edge. Still comfortably inside the rig's cabin envelope
    // (y 0.44..0.64, z −0.86..−0.24).
    this.cockpitAnchor.position.set(COCKPIT_EYE_X, 0.535, -0.465);
    this.object.add(this.cameraAnchor, this.cockpitAnchor);

    // ── materials ───────────────────────────────────────────────────────────
    // `textures.surface` is MEMOISED: the returned maps are shared with every
    // other subsystem that asks for the same surface. Writing `.repeat` on them
    // re-tiles someone else's props. Clone anything we need to re-tile.
    const painted = textures.surface('metalPainted', 900);
    const carbonSrc = textures.surface('carbonFibre', 900);
    const tyreMaps = textures.surface('tyre', 900);
    const own = <T extends THREE.Texture | null>(t: T, rx: number, ry: number): T => {
      if (!t) return t;
      const c = t.clone() as T & THREE.Texture;
      c.repeat.set(rx, ry);
      c.needsUpdate = true;
      this.ownTextures.push(c);
      return c as T;
    };

    // Metallic flake. This used to tile the painted-metal normal at 22× over a
    // 4 m car — 200 mm "flakes" at normalScale 0.38, which is a hammered finish,
    // not a metallic. Real flake is ~15 µm at a few hundred per mm²; the readable
    // approximation is a very high tiling at a very small amplitude, so it
    // sparkles under a moving key light and disappears at distance.
    // 190× was aliasing. The shell's UV is (loft z, ring arc), not a 0..1 chart,
    // so one "repeat" is nowhere near one metre: 190 of them put the flake period
    // below one screen pixel over most of the body, and a sub-pixel normal map is
    // not sparkle, it is dither — "the paint looks like sandpaper rather than
    // clearcoat", filed twice. 64× lands the period around 2–3 px at hero
    // framing, where the mip chain can actually resolve it, and the amplitude
    // comes down with it so what survives reads as flake and not as grain.
    const flake = own(painted.normalMap, 64, 64);
    const peel = own(painted.normalMap, 2.4, 2.4);
    const carbonMaps = {
      map: own(carbonSrc.map, 6, 6),
      normalMap: own(carbonSrc.normalMap, 6, 6),
      ormMap: own(carbonSrc.ormMap, 6, 6),
    };

    // ── two-layer automotive paint ──────────────────────────────────────────
    //
    // metalness 0.55 was the second half of the pink-clay problem. A metallic
    // basecoat's specular takes its colour from F0, and F0 = mix(0.04, albedo,
    // metalness) — at 0.55 nearly half the basecoat's reflection is achromatic
    // white, so every highlight desaturated the panel towards pink. Real
    // aluminium flake in a pigmented binder is close to a full conductor: 0.86
    // keeps the specular RED, which is what makes a red car stay red where the
    // light is strongest instead of only where it is weakest. The diffuse term
    // lost by raising metalness is given back as a brighter, more saturated
    // base colour, and the clearcoat supplies the achromatic lobe on top.
    //
    // envMapIntensity comes down to 0.85 as well: Environment multiplies it by
    // scene.environmentIntensity, which sits between 1.0 and 1.45, so 1.1 was
    // asking for up to 1.6x the probe.
    // PASS 04: 0.86 → 0.76. Not because 0.86 was the cause of the chalk-white
    // panels (it was not — see the horizon note above; at the grazing angles the
    // complaint came from, the clearcoat Fresnel has already attenuated the base
    // layer to nothing and metalness is irrelevant), but because 0.86 is past
    // where a pigmented basecoat behaves and it was costing diffuse red in the
    // MID angles, where the panel is neither mirror nor matte and where most of
    // a car's screen area actually lives. clearcoatRoughness 0.030 → 0.042: a
    // 0.03 coat is an optical mirror, which is also what was turning every ~9 px
    // quad boundary on the haunch into a visible value step.
    // PASS 09 — THE "CORRUPTED WHITE HOOD" WAS THE ROUGHNESS MAP. The painted-
    // metal ORM's roughness channel is authored as an ABSOLUTE clearcoat value
    // (0.06–0.10, with 0.55 stone chips), but three MULTIPLIES roughnessMap by
    // material.roughness: 0.30 × 0.08 = 0.024 — an optical mirror over the whole
    // basecoat, speckled with rough chip texels at a visible 4.5× tile. Every
    // up-facing panel (hood, cowl, roof, deck) then mirrored the bright sky at
    // grazing incidence and rendered as a cream-white mottled patch with hard
    // tiled borders — filed in 05, 08 and 09 as "corrupted white hood paint" /
    // "leftover snow mask". The map is dropped: the basecoat keeps its authored
    // 0.30 lobe (the flake normal still supplies sparkle) and the clearcoat
    // alone carries the sharp reflection, which is what two-layer paint is.
    this.paint = new THREE.MeshPhysicalMaterial({
      color: 0xa8121f,
      metalness: 0.76,
      roughness: 0.30,
      clearcoat: 1.0,
      clearcoatRoughness: 0.042,
      normalMap: flake,
      normalScale: new THREE.Vector2(0.038, 0.038),
      clearcoatNormalMap: peel,
      clearcoatNormalScale: new THREE.Vector2(0.10, 0.10),
      envMapIntensity: 0.85,
      side: THREE.FrontSide,
    });
    patchPaintKnee(this.paint);

    const gapMat = new THREE.MeshStandardMaterial({ color: 0x05070a, roughness: 0.92, metalness: 0 });
    // Satin structural black: rockers, valances, fascia surrounds, mirror pods.
    // metalness 0.06 with envMapIntensity 0.85 made these mirror the lower
    // hemisphere, which in this world is dry tan ground — that is where the
    // "khaki sill band" came from. A moulded polymer is a pure dielectric and
    // barely picks up the environment at all.
    //
    // DoubleSide: every cavity in the car is trim — the grille throat, the
    // intake ducts, the fender vents and, above all, the wheel-arch liners and
    // their closing walls. One mis-wound triangle in any of those is a hole you
    // can see the background through, which is exactly the defect ("the wheel
    // wells are hollow") this pass exists to close. These surfaces have almost
    // no screen area, so the backface shading is free insurance.
    const trimMat = new THREE.MeshStandardMaterial({
      color: 0x0d0f12, roughness: 0.74, metalness: 0, envMapIntensity: 0.45,
      side: THREE.DoubleSide,
    });

    // Lacquered carbon is a DIELECTRIC weave under clear resin, not a metal.
    // Driving it at metalness 1 turned the splitter, skirts, diffuser and mirror
    // caps into chrome, which is why they picked up the sky as bare aluminium on
    // top and the ground as khaki underneath. It gets the same indirect-specular
    // knee as the paint — a full-gloss lacquer over a featureless dome washed out
    // exactly the way the paint did, which is why the rear wing read as a length
    // of bright chrome plumbing.
    const carbonMat = new THREE.MeshPhysicalMaterial({
      color: 0xdadada,
      map: carbonMaps.map,
      normalMap: carbonMaps.normalMap,
      roughnessMap: carbonMaps.ormMap,
      roughness: 1,
      metalness: 0,
      clearcoat: 1,
      clearcoatRoughness: 0.085,
      envMapIntensity: 0.55,
    });
    patchPaintKnee(carbonMat);
    // 0xb4b9c0 @ 0.26 blew to a cream smear wherever it caught the sky (the
    // glass seals in 06, the exhaust surrounds reading as "light-grey
    // placeholder rectangles" on the rear valance). Brushed bright trim, not
    // chrome foil.
    const brightMat = new THREE.MeshPhysicalMaterial({
      color: 0x9aa0a8, metalness: 1, roughness: 0.32, envMapIntensity: 0.75, clearcoat: 0.25,
    });
    patchPaintKnee(brightMat);

    // ── glazing ─────────────────────────────────────────────────────────────
    // Opacity is now the FLOOR of the Fresnel curve, not a flat multiplier: see
    // `patchGlassFresnel`. 0.16 head-on with the curve carrying it to a full
    // mirror at the flank is what a 1.52-ior pane actually does.
    // PASS 04. `color` on an alpha-blended pane is not a "tint", it is the pane's
    // own diffuse albedo, and 0x6f9a8c is a 0.30-linear GREEN one. Measured on
    // pass 03: the side glass reads (63,81,85) against red paint at (93,20,24) —
    // luminance 76 against 40, i.e. the greenhouse was literally twice as bright
    // as the bodywork, which is the whole reason four critics described it as
    // "green cellophane taped into the aperture" and "a hole cut in the car".
    // Automotive glazing is a near-black dielectric that you see the CABIN
    // through, plus a specular lobe. So: albedo down to a very dark cool grey
    // (the faint green stays, at a tenth of the strength — it is a real cue, it
    // just was not a 30 % one), and the specular now carries the pane. Combined
    // with the horizon term the grazing pane resolves as a dark mirror of the
    // road and verge instead of a uniform mint plate.
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x161d1c,
      metalness: 0,
      roughness: 0.028,
      ior: 1.52,
      transparent: true,
      opacity: 0.13,
      specularIntensity: 1.0,
      envMapIntensity: 1.6,
      // FrontSide is deliberate: the pane is a two-shell solid, so front-facing
      // geometry alone already gives one layer from outside and one from the
      // cockpit. DoubleSide would stack four and the glass would go opaque.
      side: THREE.FrontSide,
      depthWrite: false,
    });
    patchGlassFresnel(glassMat);
    patchPaintKnee(glassMat);
    // Windscreen: a shade more tint, plus road film so the pane is not a
    // constant-alpha plane. The mask library carries its payload in ALPHA (RGB
    // is left white so callers can tint), which rules out roughnessMap/alphaMap
    // — three reads green for both. Bound as `map` instead, the white RGB leaves
    // the tint alone and the alpha modulates coverage, so grime reads as milkier
    // patches. It cannot make the screen vanish: the Fresnel patch runs after
    // the map and puts a floor under the alpha.
    const film = own(textures.mask('lensDirt', 512), 2.2, 3.4);
    if (film) {
      // The shell's UVs are (loft z, ring arc), not a 0..1 chart, so the mask's
      // clamp wrapping would smear one edge texel across the whole pane.
      film.wrapS = THREE.RepeatWrapping;
      film.wrapT = THREE.RepeatWrapping;
    }
    const windscreenMat = new THREE.MeshPhysicalMaterial({
      color: 0x1a2221,
      map: film,
      metalness: 0,
      roughness: 0.034,
      ior: 1.52,
      transparent: true,
      opacity: 0.17,
      specularIntensity: 1.0,
      envMapIntensity: 1.6,
      side: THREE.FrontSide,
      depthWrite: false,
    });
    patchGlassFresnel(windscreenMat);
    patchPaintKnee(windscreenMat);
    const mirrorMat = new THREE.MeshPhysicalMaterial({
      color: 0xdfe4ea, metalness: 1, roughness: 0.035, envMapIntensity: 1.6, side: THREE.DoubleSide,
    });
    patchPaintKnee(mirrorMat);
    const shadeMat = new THREE.MeshPhysicalMaterial({
      color: 0x0a0e10, metalness: 0, roughness: 0.05, ior: 1.52, transparent: true, opacity: 0.88,
      specularIntensity: 1.0, envMapIntensity: 1.6, side: THREE.FrontSide, depthWrite: false,
    });
    patchPaintKnee(shadeMat);

    const shellPool = [this.paint, gapMat, trimMat, carbonMat, brightMat];
    this.materials.push(this.paint, gapMat, trimMat, carbonMat, brightMat);

    // ── glass ───────────────────────────────────────────────────────────────
    // Cabin-side veil standing in for the dash reflected in the screen. Additive
    // and un-lit, so it is a constant low-level lift over the lower half of the
    // pane; that is exactly what the reflection of a flat matte dash under a
    // bright sky looks like, and it costs one group in an existing mesh.
    // Down from 0.55: this stood in for a dash that the cockpit camera could not
    // actually see (the eye point was 110 mm too high — see `cockpitAnchor`). Now
    // that the real dash is in frame the veil only has to be the faint sheen a
    // laminated screen carries, not a substitute for the geometry behind it. At
    // 0.55 it was also the reason the lower windscreen read brighter than the
    // bonnet from outside.
    const dashRefMat = new THREE.MeshBasicMaterial({
      color: 0x5a6572,
      transparent: true,
      opacity: 0.24,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.FrontSide,
      toneMapped: true,
      vertexColors: true,
    });

    const glassPool = [glassMat, mirrorMat, shadeMat, windscreenMat, dashRefMat];
    this.materials.push(...glassPool);

    // ── interior ────────────────────────────────────────────────────────────
    // A cabin is a closed box with one big sky-facing aperture. With no cast
    // shadows and no interior bounce, 0.008-linear albedos rendered as an
    // absolutely flat void. These are still dark — a black interior is dark —
    // but they now hold enough value to show a gradient from the dash top down
    // into the footwell, and they no longer mirror the environment.
    //
    // DoubleSide across the trim is deliberate insurance: the liner, door cards
    // and bulkheads are the only thing between the driver's eye and the outside
    // world, and a single mis-wound quad there is a hole you can see the road
    // through. Backfaces cost nothing here — the cabin is 2 m³ of geometry.
    //
    // GRAIN. The interior had no maps at all — every surface was one flat
    // albedo, which is most of why the driver view read as a void with a
    // gradient painted on it. There is no leather or suede generator in the
    // texture library, but the carbon twill's normal map at a very high tiling
    // and a low amplitude is a fine, isotropic cloth weave, which is what
    // alcantara is; the same map at a coarser tiling and a stronger amplitude
    // reads as grained hide. Cost: two clones of an already-resident source.
    const suedeN = own(carbonSrc.normalMap, 46, 46);
    const hideN = own(carbonSrc.normalMap, 17, 17);
    // PASS 04 albedo lift. 0x2a2c33 is 0.024 linear; multiplied by a 0.30–0.50
    // cabin AO it lands at 0.008, which is not "a dark interior", it is zero —
    // "40 % of the image is an undefined black mass", "one uniform dark object",
    // "pure black reads as a hole". 0x54575e is 0.088 linear, so the dash top
    // resolves near 0.075 and the deepest footwell near 0.010: a black interior
    // that still holds a gradient. Checked against the opposite failure — this is
    // an eighth of a stop over what a photographed black leather dash returns, so
    // it cannot go milky.
    // PASS 09 — the cockpit read as ONE light-grey clay material: "steering
    // wheel rim, hub, dash top, fascia, A-pillars and door cards all share the
    // same light-grey speckled concrete-like albedo with identical roughness."
    // The pass-04 lift (0x2a2c33 → 0x54575e everywhere) fixed the black void by
    // pushing every slot to nearly the same mid grey. Separation, not just
    // level, is what a material identity needs, so the palette now spans three
    // hues and a 2:1 value range: cool near-black moulded plastic, mid slate
    // alcantara, WARM espresso leather (the one hue accent — seats, wheel rim,
    // armrests, shift boot), satin gunmetal. The floor stays well above the
    // pass-03 void: darkest slot is 0.020 linear against 0.008 then.
    // PASS 01 — "cockpit is carved from one block of terrazzo": the pass-09
    // palette separated the HUES but every soft surface still carried the
    // carbon-weave normal at a high tiling and 0.26-0.34 amplitude, and under
    // the bright cabin fill that grain aliased into the same light-grey
    // speckled aggregate on the dash, pillars and door cards — read as
    // concrete by three critics. The amplitudes are roughly halved (grain
    // should be FELT at cockpit-camera distance, not counted) and every level
    // steps down 15-25%, which restores the "dark grained dash" end of the
    // 2:1 value range the palette was designed around.
    // WAVE 4 — verified against a live cockpit probe, not reasoned: at 15 h the
    // pass-01 palette still rendered as one light-grey aggregate because the
    // grain normal maps alias into per-pixel sparkle at cockpit framing (the
    // "speckled stone" every critic names), and the sparkle LIFTS apparent
    // value, which is why albedo cuts alone never landed in pixels. Amplitudes
    // halved again (0.16→0.07 / 0.55→0.30 / 0.12→0.05) and the dash/pillar
    // slate pulled down a step so the espresso rim and gunmetal spokes have
    // something dark to separate against.
    // WAVE 4, round 2 — flash-test verified (probe-id): the grey wash on the
    // pillar garnish and dash is GLANCING-ANGLE ENV SPECULAR, not albedo. The
    // A-pillar fills the frame at near-grazing incidence, Fresnel rises toward
    // 1 there, and even 0.16-0.20 of a bright sky dome returns ~0.05 linear —
    // five times these albedos. Interior cloth and moulded trim have no
    // business showing a sky mirror at all: probe pickup goes to near-zero and
    // the sheen the eye expects comes from the cabin fill light instead.
    // Round 3 (probe-verified at the shot-02 station): the residual grey wash
    // is GRAZING-ANGLE DIRECT-LIGHT SPECULAR — F90 is 1.0 on every standard
    // material, so a near-black pillar filling the frame edge-on still returns
    // half the key light as a colourless sheen. MeshPhysicalMaterial's
    // specularIntensity scales F90 too (specularF90 = mix(specularIntensity,
    // 1, metalness)), which is the only knob that kills the sheen without
    // killing the material. Cloth ~0.12, moulded trim ~0.22, hide ~0.45.
    const alcantara = new THREE.MeshPhysicalMaterial({
      color: 0x2b2e34, roughness: 0.97, metalness: 0, envMapIntensity: 0.04, side: THREE.DoubleSide,
      specularIntensity: 0.12,
      normalMap: suedeN, normalScale: new THREE.Vector2(0.07, 0.07), vertexColors: true,
    });
    // Perforated headliner: lighter than the dash, much rougher, coarser grain,
    // and no probe at all (it can see nothing but its own cabin).
    const liner = new THREE.MeshPhysicalMaterial({
      color: 0x4b4e54, roughness: 1.0, metalness: 0, envMapIntensity: 0.03, side: THREE.DoubleSide,
      specularIntensity: 0.10,
      normalMap: hideN, normalScale: new THREE.Vector2(0.05, 0.05), vertexColors: true,
    });
    // The one hue accent (seats, wheel rim, armrests): espresso hide. It was
    // measuring beige under the old cabin fill; darker base + finer grain
    // keeps it warm leather rather than tan clay.
    const leather = new THREE.MeshPhysicalMaterial({
      color: 0x2f2015, roughness: 0.52, metalness: 0, envMapIntensity: 0.08, side: THREE.DoubleSide,
      specularIntensity: 0.45,
      normalMap: hideN, normalScale: new THREE.Vector2(0.30, 0.30), vertexColors: true,
    });
    // Pillar garnish / soft-touch mouldings. Also the material the new cabin-side
    // aperture trim uses, so it wants a semi-matte pebble finish that reads as a
    // moulded part against the liner above it and the glass beside it.
    const plastic = new THREE.MeshPhysicalMaterial({
      color: 0x1c1e22, roughness: 0.74, metalness: 0, envMapIntensity: 0.04, side: THREE.DoubleSide,
      specularIntensity: 0.22,
      normalMap: suedeN, normalScale: new THREE.Vector2(0.05, 0.05), vertexColors: true,
    });
    // Satin gunmetal, not polished nickel: 0x9aa0a8 at roughness 0.34 was the
    // pair of "white slits" the vent slats and console strip put on the dash.
    // Probe-verified: at 0x767b83/0.42/0.40 the spoke blades and vent slats
    // rendered as flat WHITE slabs in the 15 h cockpit frame (the metal was
    // mirroring the bright sky probe). A dark satin gunmetal keeps the metal
    // identity while capping what a featureless bright dome can return.
    const interiorMetal = new THREE.MeshPhysicalMaterial({
      color: 0x33363c, metalness: 1, roughness: 0.55, envMapIntensity: 0.08, vertexColors: true,
    });
    patchPaintKnee(interiorMetal);
    const interiorCarbon = new THREE.MeshPhysicalMaterial({
      color: 0xdadada,
      map: carbonMaps.map,
      normalMap: carbonMaps.normalMap,
      roughnessMap: carbonMaps.ormMap,
      roughness: 1, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.14, envMapIntensity: 0.4,
      vertexColors: true,
    });
    // The weave map is not decoration, it is a program merge that happens to also
    // be right. Without a normal map these two were the only vertex-coloured
    // standard materials in the car WITHOUT one, which is a separate shader
    // program compiled and bound for two surfaces totalling a few hundred pixels.
    // Belt webbing is a coarse ribbed weave and powder coat is a fine orange-peel,
    // so both want exactly the map their neighbours already carry, at a fraction
    // of the amplitude. One program instead of two, and neither reads as vinyl.
    const beltMat = new THREE.MeshStandardMaterial({
      color: 0x6d1420, roughness: 0.88, metalness: 0, side: THREE.DoubleSide, vertexColors: true,
      normalMap: hideN, normalScale: new THREE.Vector2(0.30, 0.30),
    });
    // The main hoop sits right behind the seats and is plainly visible through
    // the rear screen from outside — in pass 02 it read as a second chrome bar
    // crossing the deck. Powder coat, not polish, and almost no probe.
    const cageMat = new THREE.MeshStandardMaterial({
      color: 0x17181c, roughness: 0.78, metalness: 0.12, envMapIntensity: 0.14, vertexColors: true,
      normalMap: suedeN, normalScale: new THREE.Vector2(0.12, 0.12),
    });
    const intPool = [alcantara, leather, plastic, interiorMetal, interiorCarbon, beltMat, cageMat, liner];

    this.materials.push(...intPool);

    // instruments (emissive). DoubleSide: the dial annulus quads wind toward
    // +z (into the binnacle) — a FrontSide material culls them from the
    // driver's eye, and a one-sided emissive plane is all risk and no saving.
    this.instrumentMat = new THREE.MeshBasicMaterial({ color: 0x63c8ff, toneMapped: true, side: THREE.DoubleSide });
    this.materials.push(this.instrumentMat);

    // ── dial faces + centre screen (PASS 01) ────────────────────────────────
    // "There is no gauge cluster, just a flat blue decal below the wheel." The
    // emissive rings/ticks/needles existed but hovered over a bare plastic
    // face, and the centre-stack screen was one uniform blue slab. A real
    // binnacle needs FACES: a 512×256 canvas (local CanvasTexture, following
    // the Props local-canvas precedent — Textures.ts is frozen) carries two
    // drawn dial faces (dark radial-gradient card, minor/major tick ring,
    // tacho redline arc, hub boss) and a nav-style screen with a route trace.
    // Boot-time draw, one texture, one unlit material; alphaTest instead of
    // blending so the round faces need no sort order against the glass.
    const dialCanvas = document.createElement('canvas');
    dialCanvas.width = 512;
    dialCanvas.height = 256;
    const dctx2 = dialCanvas.getContext('2d');
    if (dctx2) {
      dctx2.clearRect(0, 0, 512, 512);
      const drawDial = (cx: number, redline: boolean): void => {
        const grad = dctx2.createRadialGradient(cx, 116, 8, cx, 128, 86);
        grad.addColorStop(0, '#1b1f27');
        grad.addColorStop(0.75, '#0d1016');
        grad.addColorStop(1, '#07090c');
        dctx2.fillStyle = grad;
        dctx2.beginPath();
        dctx2.arc(cx, 128, 86, 0, Math.PI * 2);
        dctx2.fill();
        dctx2.strokeStyle = '#3c434d';
        dctx2.lineWidth = 4;
        dctx2.beginPath();
        dctx2.arc(cx, 128, 82, 0, Math.PI * 2);
        dctx2.stroke();
        // 270° sweep, bottom-left to bottom-right (canvas y-down: angles run
        // clockwise visually, which is exactly a gauge sweep).
        const a0 = 0.75 * Math.PI;
        const sweep = 1.5 * Math.PI;
        for (let i = 0; i <= 24; i++) {
          const a = a0 + (i / 24) * sweep;
          const major = i % 3 === 0;
          const r0 = major ? 60 : 66;
          const ca = Math.cos(a);
          const sa = Math.sin(a);
          dctx2.strokeStyle = major ? '#e6ebf2' : '#7b838e';
          dctx2.lineWidth = major ? 4 : 2;
          dctx2.beginPath();
          dctx2.moveTo(cx + ca * r0, 128 + sa * r0);
          dctx2.lineTo(cx + ca * 76, 128 + sa * 76);
          dctx2.stroke();
        }
        // NUMERALS. "The two gauges read as kitchen wall clocks with no
        // numerals" — three lenses filed it. Tacho counts 0-8 (×1000 rpm, the
        // last two inside the redline arc), speedo 0-320 in 40s. Inside the
        // major ticks, at a radius where an 18 px glyph clears the hub boss.
        dctx2.textAlign = 'center';
        dctx2.textBaseline = 'middle';
        for (let i = 0; i <= 8; i++) {
          const a = a0 + (i / 8) * sweep;
          const n = redline ? i : i * 40;
          const inRed = redline && i >= 7;
          dctx2.fillStyle = inRed ? '#ff5a4a' : '#dfe6ef';
          dctx2.font = `bold ${redline ? 19 : 15}px system-ui, sans-serif`;
          dctx2.fillText(String(n), cx + Math.cos(a) * 44, 128 + Math.sin(a) * 44);
        }
        // unit label under the hub so the two faces stop being twins
        dctx2.fillStyle = '#8b93a0';
        dctx2.font = '11px system-ui, sans-serif';
        dctx2.fillText(redline ? 'RPM ×1000' : 'KM/H', cx, 168);
        if (redline) {
          dctx2.strokeStyle = '#e2261a';
          dctx2.lineWidth = 7;
          dctx2.beginPath();
          dctx2.arc(cx, 128, 68, a0 + sweep * 0.78, a0 + sweep);
          dctx2.stroke();
        }
        dctx2.fillStyle = '#22262d';
        dctx2.beginPath();
        dctx2.arc(cx, 128, 13, 0, Math.PI * 2);
        dctx2.fill();
      };
      drawDial(96, true);
      drawDial(288, false);
      // centre screen: dark glass, hairline bezel, grid, route trace, readouts
      dctx2.fillStyle = '#0a0f16';
      dctx2.fillRect(392, 52, 112, 152);
      dctx2.strokeStyle = '#243144';
      dctx2.lineWidth = 3;
      dctx2.strokeRect(394, 54, 108, 148);
      dctx2.strokeStyle = '#17202c';
      dctx2.lineWidth = 1;
      for (let gy2 = 74; gy2 < 200; gy2 += 18) {
        dctx2.beginPath();
        dctx2.moveTo(396, gy2);
        dctx2.lineTo(500, gy2);
        dctx2.stroke();
      }
      dctx2.strokeStyle = '#3f76b8';
      dctx2.lineWidth = 4;
      dctx2.beginPath();
      dctx2.moveTo(410, 196);
      dctx2.bezierCurveTo(430, 150, 402, 120, 440, 96);
      dctx2.bezierCurveTo(466, 80, 486, 92, 492, 68);
      dctx2.stroke();
      dctx2.fillStyle = '#8fd0ff';
      dctx2.fillRect(400, 186, 30, 8);
      dctx2.fillRect(474, 186, 24, 8);
    }
    const dialTex = new THREE.CanvasTexture(dialCanvas);
    dialTex.colorSpace = THREE.SRGBColorSpace;
    dialTex.anisotropy = 4;
    this.ownTextures.push(dialTex);
    const dialFaceMat = new THREE.MeshBasicMaterial({
      map: dialTex, alphaTest: 0.35, toneMapped: true, side: THREE.DoubleSide,
    });
    this.dialFaceMat = dialFaceMat;
    this.materials.push(dialFaceMat);

    // ── lamps ───────────────────────────────────────────────────────────────
    const housing = new THREE.MeshStandardMaterial({ color: 0x0a0b0d, roughness: 0.42, metalness: 0.1 });
    // roughness 0.075 at envMapIntensity 1.1 is an optical mirror pointed at a
    // featureless dome, which is precisely why the daylight headlamp reads as "a
    // pale blue-grey smear with no lens, no projector bowl". 0.115 keeps the bowl a
    // bright reflector while letting its curvature show as a gradient; the horizon
    // term does the rest.
    const reflector = new THREE.MeshPhysicalMaterial({ color: 0xf2f4f7, metalness: 1, roughness: 0.115, envMapIntensity: 1.0 });
    patchPaintKnee(reflector);
    this.lensMat = new THREE.MeshPhysicalMaterial({
      color: 0xdfe8f2, metalness: 0, roughness: 0.045, ior: 1.55, transparent: true, opacity: 0.24,
      envMapIntensity: 1.3, side: THREE.DoubleSide, depthWrite: false,
      emissive: 0xfff2d8, emissiveIntensity: 0,
    });
    patchGlassFresnel(this.lensMat);
    patchPaintKnee(this.lensMat);
    this.ledMat = new THREE.MeshStandardMaterial({
      color: 0x101418, emissive: 0xdfeaff, emissiveIntensity: 1.2, roughness: 0.3, metalness: 0,
    });
    // PASS 04 hue correction. 0xff2a14 is orange — two critics independently read
    // the night/rain clusters as "bright orange starbursts, wrong hue for a tail
    // light" and "reading as fire". A signal-red lens is around 0xc4000a; the
    // emitter behind it wants the same dominant wavelength, so the green term
    // drops from 0x2a to 0x08 and the blue rises slightly to keep it from going
    // brown. It is one channel and it is the difference between a tail lamp and a
    // flame.
    this.tailMat = new THREE.MeshStandardMaterial({
      color: 0x2a0304, emissive: 0xff0810, emissiveIntensity: 0.6, roughness: 0.35, metalness: 0,
    });
    // Deep ruby lens with real depth in front of the elements. By day this is
    // what you should read — dark red glass over a bright reflector — rather
    // than a black slot with five dark blocks in it. It carries the Fresnel
    // alpha so it stays a pane at grazing angles instead of thinning out and
    // exposing the elements raw, which is what let one cluster blow to white.
    // roughness 0.045 → 0.095, probe 1.1 → 0.8: at 0.045 the lens was an
    // optical mirror, and the one cluster whose curvature caught the low sun
    // blew to a white-pink flare under bloom while the other stayed dark —
    // "asymmetric, reads broken" (shot 06). A moulded lens has enough orange
    // peel that the glint spreads instead of clipping; symmetry comes free.
    // roughness 0.095 → 0.17, spec 1.0 → 0.65, env 0.8 → 0.5 (wave 5): at
    // 0.095 a golden-hour sun landing on the domed face still returned a lobe
    // tight and hot enough to stack with the emissive elements behind it past
    // the tone shoulder — the shot-01/08 "tail bar clips to a white smear".
    // A moulded production lens has visible orange peel; the glint spreads
    // into a soft sheen that rolls off instead of clipping.
    this.tailLensMat = new THREE.MeshPhysicalMaterial({
      color: 0x7a0309, metalness: 0, roughness: 0.17, ior: 1.55, transparent: true, opacity: 0.74,
      specularIntensity: 0.65, envMapIntensity: 0.5, side: THREE.DoubleSide, depthWrite: false,
    });
    patchGlassFresnel(this.tailLensMat);
    patchPaintKnee(this.tailLensMat);
    this.reverseMat = new THREE.MeshStandardMaterial({
      color: 0x0d0f12, emissive: 0xfff6e6, emissiveIntensity: 0, roughness: 0.3, metalness: 0,
    });
    const bezelMat = new THREE.MeshPhysicalMaterial({
      color: 0x8b9098, metalness: 1, roughness: 0.30, envMapIntensity: 0.7,
    });
    patchPaintKnee(bezelMat);
    // Tail reflector. NOT the headlamp's mirror: a fluted red-anodised cup at
    // roughness 0.30 has no lobe tight enough for the sun to punch through, so
    // it cannot reach white on one side of the car and stay red on the other.
    const tailReflector = new THREE.MeshPhysicalMaterial({
      color: 0xa2665f, metalness: 1, roughness: 0.30, envMapIntensity: 0.42,
    });
    patchPaintKnee(tailReflector);
    // ML_COVER: the same clear pane as lensMat but with NO emissive path — the
    // outer cover must stay glass at night while the projectors glow behind it.
    const coverMat = new THREE.MeshPhysicalMaterial({
      color: 0xdfe8f2, metalness: 0, roughness: 0.045, ior: 1.55, transparent: true, opacity: 0.24,
      envMapIntensity: 1.3, side: THREE.DoubleSide, depthWrite: false,
    });
    patchGlassFresnel(coverMat);
    patchPaintKnee(coverMat);
    const lampPool = [
      housing, reflector, this.lensMat, this.ledMat, this.tailMat,
      this.tailLensMat, this.reverseMat, bezelMat, tailReflector, coverMat,
    ];
    this.materials.push(...lampPool);

    // ── active rear wing ────────────────────────────────────────────────────
    // Satin gloss-black aftermarket part, not raw grey composite: it should read
    // as something that was bolted on, and a satin finish over the featureless
    // probe cannot go to the bright chrome tube the pass-02 frames caught.
    // Clearcoat 0.85 -> 0.55 / ccRoughness 0.16 -> 0.22: at 0.85 the coat
    // mirrored the bright sky dome across the whole upper surface and the
    // element read light grey from the rear 3/4 — half of the pass-01 "black
    // pipe" confusion was that the plank and its dark endplates no longer
    // matched. A satin composite keeps a soft sheen without going chrome.
    // WAVE 4, probe-verified: even at clearcoat 0.55 the element's flat upper
    // surface returned the whole afternoon sky as one bright silver plank —
    // with black endplates at each end, that is the "towel rail" in every
    // rear 3/4 frame. Matte-satin composite: base lifted a step so it reads as
    // a surface (not a hole) while the sheen can never go brighter than the
    // paint beside it.
    const wingMat = new THREE.MeshPhysicalMaterial({
      color: 0x1b1e23,
      normalMap: carbonMaps.normalMap,
      normalScale: new THREE.Vector2(0.35, 0.35),
      roughness: 0.58, metalness: 0.05, clearcoat: 0.16, clearcoatRoughness: 0.34,
      envMapIntensity: 0.20,
    });
    patchPaintKnee(wingMat);
    this.materials.push(wingMat);

    // ── wheels ──────────────────────────────────────────────────────────────
    const tyreMat = new THREE.MeshStandardMaterial({
      color: 0xb9b9b9,
      map: tyreMaps.map,
      normalMap: tyreMaps.normalMap,
      // 9 mm of tread relief at full strength turns the silhouette into a
      // shimmering fringe once the pixel ratio drops. Half strength keeps the
      // block read and kills the crawl.
      normalScale: new THREE.Vector2(0.55, 0.55),
      roughnessMap: tyreMaps.ormMap,
      aoMap: tyreMaps.ormMap,
      roughness: 1,
      metalness: 0,
      // 0.3 was enough probe for the sidewall to pick up the tan ground tint —
      // "pebbly tan-tinged tires that look like off-road donuts" (shot 09).
      // Rubber is matte; almost no probe.
      envMapIntensity: 0.15,
    });
    // PASS 09. metalness 1 at roughness 0.30 under a clearcoat made every spoke
    // a curved mirror: sky-facing facets blew to clipped white ("an LED inside
    // the wheel"), ground-facing facets returned the warm hdGroundTint as tan
    // patches, and the two alternated per facet — "irregular flat paddle spokes
    // alternating raw chrome and sky-blue mirror patches". A machined alloy is
    // a satin metal: darker, broader lobe, almost no coat. The spoke twist and
    // dish now read as one anisotropic-looking sweep instead of mirror tiles.
    // PASS 01 follow-up: even at 0.42 the clearcoat lobe let the dished faces
    // return the bright overcast sky as pale wedges, which the critics read as
    // DAYLIGHT THROUGH THE RIM ("turbine spokes float with daylight visible
    // straight through to the road behind"). Coat nearly off and the lobe a
    // touch broader: the spoke face now shades as brushed metal, unmistakably
    // in FRONT of the dark disc/barrel behind it.
    // ROUND 3: 0.47/0.50 → 0.54/0.38. The pass-02 roadside frame still catches
    // the dished lower spoke faces returning the bright hillside as near-white
    // wedges (mixed bright/dark blades read as "broken"). A broader lobe and
    // less probe keep the machined-satin identity while capping how much of a
    // bright environment a single facet can mirror back.
    const alloyMat = new THREE.MeshPhysicalMaterial({
      color: 0x585c62, metalness: 1, roughness: 0.54, clearcoat: 0.06, clearcoatRoughness: 0.28,
      envMapIntensity: 0.38, side: THREE.DoubleSide,
    });
    patchPaintKnee(alloyMat);
    // The barrel behind the spokes has to be DARK. It used to share the polished
    // alloy material, so the whole wheel face was one bright dish with no depth
    // and the spokes had nothing to read against.
    const barrelMat = new THREE.MeshStandardMaterial({
      color: 0x191b1e, roughness: 0.62, metalness: 0.75, envMapIntensity: 0.35, side: THREE.DoubleSide,
    });
    const hubMat = new THREE.MeshStandardMaterial({
      color: 0x232528, roughness: 0.55, metalness: 0.8, envMapIntensity: 0.55, side: THREE.DoubleSide,
    });
    const caliperMat = new THREE.MeshPhysicalMaterial({
      color: 0x5c1610, metalness: 0.1, roughness: 0.50, clearcoat: 0.45, clearcoatRoughness: 0.18, envMapIntensity: 0.45,
    });
    patchPaintKnee(caliperMat);
    // PASS 04. "The gaps between spokes show a dark void with nothing behind" —
    // the disc was always there, it was just the same value as the spokes in front
    // of it. Measured on pass 03 shot 09: spoke face (67,64,64), spoke gap
    // (50,57,63). A 1.2:1 ratio is not depth, it is a flat plate, which is exactly
    // how three critics read the wheel. Cast iron is 0.12–0.16 linear, not 0.045:
    // 0x6b6d70 with the metalness dropped so it stays a diffuse grey ring rather
    // than a second mirror puts ~2.5:1 between the spoke and the space behind it,
    // and the drilling and vanes that were already modelled finally register.
    // PASS 01 pulled 0x6b6d70 back to 0x484b50. The 2.5:1 gap-to-spoke ratio
    // that pass-04 note built was measured against MIRROR-BRIGHT spokes; with
    // the spokes now satin, a 0.15-linear diffuse disc under strong sky
    // ambient matched the ROAD's value — which is exactly why the critics read
    // the spoke gaps as holes ("daylight visible straight through the rim").
    // 0x484b50 (~0.072 linear) keeps the disc clearly lighter than the
    // near-black shield behind it (drilling and vanes still register) while
    // sitting a solid step darker than both the road and the spoke faces.
    const discF = new THREE.MeshStandardMaterial({
      color: 0x484b50, metalness: 0.34, roughness: 0.70, emissive: 0xff3a08, emissiveIntensity: 0, envMapIntensity: 0.20,
    });
    const discR = discF.clone();
    this.discMat = [discF, discR];
    // Smooth sidewall rubber (MW_WALL): carbon black, matte, MAP-FREE — the
    // tread map must never reach the sidewall face (see the slot comment).
    // Marginally lighter than the tread base so the moulded rib still reads.
    const sidewallMat = new THREE.MeshStandardMaterial({
      color: 0x1a1b1d, roughness: 0.88, metalness: 0, envMapIntensity: 0.12,
    });
    this.materials.push(tyreMat, alloyMat, barrelMat, hubMat, caliperMat, discF, discR, sidewallMat);

    // ── assemble, through the shared builder ────────────────────────────────
    //
    // BUG 7. Everything above this line is materials — 300 lines of art direction
    // with per-material shader patches and the named handles `sync()` drives. The
    // GEOMETRY and the scene graph now come from `buildCarBody`, the same function
    // Traffic calls with `lod: 'rival'`, so the rivals are built by the pipeline
    // that got three passes of attention instead of a parallel blockout. The pool
    // is handed in by slot; the builder emits exactly the vertex stream this
    // constructor used to emit inline, verified by comparing per-mesh vertex counts
    // and bounding boxes across the extraction.
    const carBuild = buildCarBody({
      lod: 'hero',
      paint: this.paint.color.getHex(),
      tier,
      materials: {
        shell: shellPool,
        glass: glassPool,
        interior: intPool,
        lamp: lampPool,
        wheel: [alloyMat, tyreMat, discF, hubMat, barrelMat, sidewallMat],
        wheelRear: [alloyMat, tyreMat, discR, hubMat, barrelMat, sidewallMat],
        caliper: [caliperMat, caliperMat, caliperMat, hubMat],
        wing: wingMat,
        instrument: this.instrumentMat,
        dialFace: dialFaceMat,
      },
    });
    this.bodyGroup = carBuild.bodyGroup;
    this.wingGroup = carBuild.wingGroup;
    this.wingBaseY = typeof carBuild.wingGroup.userData.baseY === 'number'
      ? carBuild.wingGroup.userData.baseY as number
      : this.wingGroup.position.y;
    this.steerWheelPivot = carBuild.steerWheelPivot;
    this.wheelRoot = carBuild.wheelRoot;
    this.wheelSteer = carBuild.wheelSteer;
    this.wheelSpin = carBuild.wheelSpin;
    this.object.add(carBuild.group);
    for (const g of carBuild.geometries) this.geometries.push(g);

    // ── headlight spots ─────────────────────────────────────────────────────
    // The pool on the road was a hard-edged ellipse with a crisp boundary. The
    // right fix is a projected cookie with a hotspot and a cutoff shelf, and
    // three supports one — but it multiplies `spotLightMap.rgb`, and every
    // texture the shared library produces through `mask()` carries its payload
    // in ALPHA with RGB pinned to white, so a cookie built from it is a no-op.
    // Rolling a bespoke generator is out (the brief reserves that to
    // Textures.ts), so the shelf is built out of the penumbra instead: 0.88
    // over a wider cone gives a long smoothstep from full to zero across the
    // outer third of the pool, which removes the hard boundary even if it
    // cannot manufacture a hotspot. See the report.
    // WAVE 4 — the pool STILL read as a wedge with two straight flanks at
    // 21.9 h (probe-verified): penumbra softens the cone radially but the
    // boundary of a cone projected on a ground plane is a conic with straight
    // sides, and a smoothstep across it keeps the sides straight. The fix is a
    // projected COOKIE: a bespoke local CanvasTexture (Props' local-canvas
    // precedent — Textures.ts stays frozen) carrying a radial hot-core →
    // zero gradient that reaches black well inside the frame, so no projected
    // edge of the pool is ever a straight line. Intensity compensates for the
    // cookie's average transmission.
    const beamCanvas = document.createElement('canvas');
    beamCanvas.width = beamCanvas.height = 128;
    const bctx = beamCanvas.getContext('2d');
    if (bctx) {
      bctx.fillStyle = '#000';
      bctx.fillRect(0, 0, 128, 128);
      const bg = bctx.createRadialGradient(64, 70, 3, 64, 64, 60);
      bg.addColorStop(0.0, 'rgb(255,252,244)');
      bg.addColorStop(0.30, 'rgb(214,207,196)');
      bg.addColorStop(0.62, 'rgb(96,92,86)');
      bg.addColorStop(0.85, 'rgb(22,21,20)');
      bg.addColorStop(1.0, 'rgb(0,0,0)');
      bctx.fillStyle = bg;
      bctx.fillRect(0, 0, 128, 128);
    }
    const beamCookie = new THREE.CanvasTexture(beamCanvas);
    this.ownTextures.push(beamCookie);
    for (const sx of [-1, 1]) {
      const lx = sx * 0.480;
      const sl = new THREE.SpotLight(0xfff0d6, 0, 130, 0.50, 1.0, 1.22);
      sl.position.set(lx, 0.190, faceZF(lx, 0.185) - 0.06);
      sl.map = beamCookie;
      sl.castShadow = false;
      const tgt = new THREE.Object3D();
      tgt.position.set(sx * 3.6, -2.1, 34);
      this.object.add(tgt);
      sl.target = tgt;
      this.object.add(sl);
      this.headlights.push(sl);
    }

    // ── tail-lamp spill ─────────────────────────────────────────────────────
    // "The red paint 40 mm from a full-brightness tail light stays black."
    // Emissive geometry contributes nothing to its surroundings in a forward
    // renderer, so the assembly read as a decal on a dark shape. One short-range
    // point light hung between the clusters puts a red wash on the valance,
    // bumper and exhaust surrounds. One light, not two: going 1 → 2 point lights
    // costs every lit fragment in the frame an extra loop iteration, and a
    // single source 0.94 m wide is indistinguishable at any camera distance the
    // game actually uses.
    // Range 1.5 → 2.6: the pass-10 night finding — "a hard-edged, fully
    // saturated red pool with a visible straight terminator" — was the light's
    // own range cutoff drawn on the tarmac. At 2.6 m the quadratic decay is
    // already near zero where the clamp lands, so the pool fades instead of
    // ending. Colour nudged off pure red so the clipped core keeps some hue
    // gradient instead of posterising at channel-max red.
    // Range 2.6 → 1.8 (wave 4): at 2.6 m the pool under the car was still a
    // third of the frame's width of red fog in the night chase. ~2× bulb size.
    this.tailGlow = new THREE.PointLight(0xff3320, 0, 1.8, 2.0);
    this.tailGlow.position.set(0, 0.150, FACE_Z_R + 0.10);
    this.tailGlow.castShadow = false;
    this.bodyGroup.add(this.tailGlow);

    // ── cabin fill ──────────────────────────────────────────────────────────
    // A real cabin is lit almost entirely by the windscreen acting as a large
    // area source plus bounce off the dash top. With no cast shadows and no
    // interior GI in the pipeline the cockpit resolved as a solid black void, so
    // one cheap point light hung under the header does the work: it falls off
    // over ~1.6 m, which puts the dash top a stop or so above the footwell and
    // gives the interior the vertical gradient it was missing entirely.
    this.cabinFill = new THREE.PointLight(0xbcd0e6, 0, 2.4, 1.0);
    this.cabinFill.position.set(0, 0.62, 0.06);
    this.cabinFill.castShadow = false;
    this.bodyGroup.add(this.cabinFill);

    // ── register with the atmosphere/shadow patcher straight away ───────────
    const env = ctx.env as unknown as { registerMaterial?: (m: THREE.Material) => void };
    if (env && typeof env.registerMaterial === 'function') {
      for (const m of this.materials) env.registerMaterial(m);
    }
  }

  // ═══════════════════════════════════════════════════ per-frame

  sync(t: VehicleTelemetry, dt: number): void {
    const p = this.ctx.physics.position;
    const q = this.ctx.physics.quaternion;
    this.object.position.copy(p);
    this.object.quaternion.copy(q);

    const d = dt > 0 ? dt : 1 / 60;

    // ── wheels ──────────────────────────────────────────────────────────────
    for (let i = 0; i < 4; i++) {
      const w = t.wheels[i];
      if (!w) continue;
      const front = i < 2;
      const r = front ? WHEEL_R_F : WHEEL_R_R;
      const root = this.wheelRoot[i];
      // The arch is bolted to the body, so unclamped bump travel drives the
      // tyre straight through the fender — visible in the pass-02 profile shot.
      // Droop is free; lift stops just short of the arch crown.
      let lift = (w.compression - SUSP_STATIC) * SUSP_TRAVEL;
      const cap = front ? BUMP_LIMIT_F : BUMP_LIMIT_R;
      if (lift > cap) lift = cap;
      // TREAD_PROUD: the tyre's revolved profile crowns at R + 0.0022, not R, so
      // placing the hub at exactly R put the tread 2.2 mm below the road plane —
      // "the perfect circle of the tyre visibly intersects and dips below the
      // tarmac". Tangency is a property of the mesh, so it belongs here and not in
      // a fudge factor. (Any residual float or dip beyond this is ride height:
      // the contact patch only lands when physics holds the body at
      // COG_H − lift, see the note in the pass-04 report.)
      root.position.y = r - COG_H + TREAD_PROUD + lift;
      // DELIBERATELY NOT SIGN-FLIPPED. `rotation.y = w.steerAngle` applies the
      // identical operation VehiclePhysics applies to build the tyre's forward
      // vector (`_wf.copy(_fwd); _wf.applyAxisAngle(_up, w.steerAngle)`), so the
      // rendered wheel points exactly where the tyre force acts whatever sign
      // convention physics settles on for `steerAngle`. Any handedness fix here
      // would decouple the two.
      this.wheelSteer[i].rotation.y = w.steerAngle;
      let a = this.spinAngle[i] + w.spin * d;
      if (a > TAU || a < -TAU) a -= Math.floor(a / TAU) * TAU;
      this.spinAngle[i] = a;
      // The −x corners are mirrored 180° about Y (see the constructor), so their
      // local +x axis points to world −x and the spin has to be negated to roll
      // the same way. Same index test as `negX` there.
      this.wheelSpin[i].rotation.x = (i === 0 || i === 2) ? -a : a;
    }

    // ── compliance: a degree or two of extra roll / pitch / heave ───────────
    const targetRoll = clamp(t.gLat, -1.6, 1.6) * 0.0205;
    const targetPitch = -clamp(t.gLon, -1.6, 1.6) * 0.0165;
    const targetHeave = -clamp(Math.abs(t.gLat) * 0.4 + Math.max(0, -t.gLon) * 0.5, 0, 1) * 0.010;
    this.roll = damp(this.roll, targetRoll, 7.5, d);
    this.pitch = damp(this.pitch, targetPitch, 6.5, d);
    this.heave = damp(this.heave, targetHeave, 5.5, d);
    this.bodyGroup.rotation.z = this.roll;
    this.bodyGroup.rotation.x = this.pitch;
    this.bodyGroup.position.y = this.heave;

    // ── steering wheel ──────────────────────────────────────────────────────
    //
    // HANDEDNESS. The rim must turn the way the ROAD WHEELS point, and the road
    // wheels are driven three lines above by `rotation.y = w.steerAngle`, which
    // is the same expression VehiclePhysics uses to build the tyre's forward
    // vector (`_wf.applyAxisAngle(_up, w.steerAngle)`). So the rim is anchored to
    // that, not to any belief about which way "positive" is:
    //
    //   road wheel direction  = forward rotated by +steerAngle about +Y
    //                         → moves toward +X, i.e. toward the driver's LEFT
    //   rim 12-o'clock marker = local (0, 0, RIM) through pivotX(−1.20)·Y(a)
    //                         → its x is RIM·sin(a), so a > 0 also moves the top
    //                           of the rim toward +X, the driver's LEFT
    //
    // Both are therefore +ve for the same direction of turn and the multiplier is
    // POSITIVE. It used to be negated, which was self-consistent only under the
    // old "+X is right" contract: with the wheels tied to physics, a negated rim
    // means the driver's hands and the front tyres disagree. Verified numerically
    // (dot of each displacement with RIGHT_AXIS) — see the pass report.
    this.steerVis = damp(this.steerVis, t.steerAngle, 22, d);
    this.steerWheelPivot.rotation.y = this.steerVis * STEER_RATIO;

    // ── brake disc glow ─────────────────────────────────────────────────────
    // Gated on real speed and decayed four times faster. At the old 0.24 rate a
    // car that had braked to a stop still had cherry-red discs four seconds
    // later, which is what the static detail shot caught: "a flat red painted
    // region behind the spokes". Discs only glow while you are actually
    // dumping energy into them.
    const braking = t.brake * clamp((t.speedAbs - 9) / 22, 0, 1);
    this.brakeHeat = damp(this.brakeHeat, braking, braking > this.brakeHeat ? 0.95 : 1.05, d);
    const glow = smoothstep(0.40, 1.0, this.brakeHeat) * clamp((t.speedAbs - 6) / 10, 0, 1);
    const glowI = glow * glow * 2.6;
    this.discMat[0].emissiveIntensity = glowI;
    this.discMat[1].emissiveIntensity = glowI * 0.62;

    // ── lights ──────────────────────────────────────────────────────────────
    const day = this.ctx.env ? this.ctx.env.state.daylight : 1;
    const night = clamp(1 - day * 1.25, 0, 1);
    const wet = this.ctx.env ? this.ctx.env.state.rain : 0;
    // PASS 09: "both taillights are unlit at dusk at 176 km/h" (shot 01). The
    // `night` curve reaches zero while the sun is still visibly on the horizon,
    // so the golden-hour and dawn shots — the frames where every real car has
    // its running lights on — showed a dead rear. Key the running-light state on
    // SUN ELEVATION as well: fades in below ~18° and is full by ~5°, robust to
    // whatever shape the daylight curve has.
    // ── rain sheen on the paint ─────────────────────────────────────────────
    // Pass 01, minor: "paint roughness, reflections and albedo are identical to
    // the dry frames." A water film is the cheapest wetness cue there is: the
    // clearcoat lobe tightens toward an optical film and the probe pickup rises
    // a quarter stop. Two uniform writes per frame, no allocation, and the dry
    // value is whatever setPaint last chose.
    this.paint.clearcoatRoughness = lerp(this.paintCcRough, 0.014, wet);
    this.paint.envMapIntensity = 0.85 + wet * 0.25;

    const sunY = this.ctx.env ? this.ctx.env.state.sunDirection.y : 1;
    const duskLow = smoothstep(0.32, 0.08, sunY);
    const on = Math.max(night, wet * 0.6, duskLow * 0.85);
    // ── LIT LENS FACE vs ACTUAL LIGHT SOURCE — two different states ──────────
    //
    // `on` above is the RUNNING-LIGHT state and is keyed on sun elevation so the
    // lamps read as lit through golden hour, which is right and was a deliberate
    // pass-09 fix. It was then also driving the SpotLights and the tail
    // PointLight, and those are not the same question: measured at 17.2 h with
    // `daylight` at 1 and the sun 11.7 degrees up, both headlight SpotLights were
    // running at 45.5 against 110 at night — 41 % of full beam thrown onto a road
    // already carrying tens of thousands of lux, which is where the "saturated
    // red pool on sunlit tarmac" and the warm wash inside the car's own shadow
    // come from. A lamp adds a few lux to a sunlit road; it cannot light it.
    //
    // So the emitters keep `on` and the LIGHTS get `lit`, on the same curve Props
    // uses for its lamp heads (1 - smoothstep(0.04, 0.34, daylight)) — zero in
    // any frame with the sun properly up, full once the world is actually dark.
    const lit = 1 - smoothstep(0.04, 0.34, day);

    // Lamp levels are clamped well below the old peaks. A tail cluster driven at
    // 8× emissive does not read as a lamp under bloom, it reads as one solid
    // orange slab with the lens, bezel and reflector all crushed out of it. The
    // daytime floor is raised instead, so the elements are visibly lit red in
    // sunlight — which is what actually sells a lamp assembly.
    // PASS 04 — THE CAR'S CONTRIBUTION TO A WHITE POINT.
    //
    // The presentation critic measured all ten pass-03 frames: not one pixel
    // anywhere in the set has all three channels ≥ 250, and the brightest neutral
    // in a midday frame is green = 242. I verified it — 0 pixels at ≥250 in shots
    // 01, 03, 04, 08 and 09. The tone curve is render-pipeline's, but the SOURCE
    // of a clipping highlight has to exist before any curve can clip it, and on a
    // car the only things that legitimately reach the top of the scale are the lamp
    // cores. The night frame already gets to (255,251,244) at the headlight, i.e.
    // 6 units short on one channel, so the LED core is raised from 4.1 to 6.2
    // linear: enough that the emitter itself clips rather than merely approaching
    // the ceiling, while the projector bowl, the lens and the DRL blade around it
    // stay on the shoulder and keep their shape. This is a few hundred pixels of
    // the frame, deliberately — a specular that clips is what makes the other
    // 99.9 % read as "lit" instead of "milky".
    // WAVE 6 — DAYLIGHT CRUSHES SMALL EMISSIVES. The wave-5 brake-gating cut
    // the dusk STACKING term but left the running-light emissive itself at
    // full strength under a golden-hour sun, and shot 08 still read as "the
    // tail strip blooms the rear fascia red in daylight". The physical truth
    // is simpler than any per-lamp tuning: a scene exposed for sunlight sits
    // orders of magnitude above any LED, so EVERY car emissive is crushed by
    // the same daylight factor. `sunUp` is daylight gated by real sun
    // elevation (so the crush releases through dusk exactly as the sky dims),
    // and the un-braked rear of a car in sun lands near zero — red paint, not
    // glow. The brake term below deliberately escapes the crush: a modern
    // brake LED is specced to read against full sun.
    // (0.02, 0.12): measured — the 17.6 h golden-hour capture sits at
    // sunY = 0.119 with daylight still 1.0, so the ramp must be fully closed
    // there; by 18.2 h the sun is below the horizon and the crush releases.
    const sunUp = day * smoothstep(0.02, 0.12, sunY);
    const emCrush = 1 - 0.90 * sunUp;
    this.ledMat.emissiveIntensity = (0.6 + on * 5.6) * emCrush;
    this.lensMat.emissiveIntensity = on * 1.6 * emCrush;
    const brakeLamp = clamp(t.brake * 3, 0, 1);
    // ONE state drives every element of both clusters, so tail / brake / reverse
    // can never disagree between the two sides.
    //
    // Daytime floor 0.34 → 0.72 and the brake term roughly doubled. "The tail
    // light never gets brighter than the paint next to it"; "in 03 you cannot tell
    // whether the brake lights are on." Both true and both measurable: the pass-03
    // tail band reads (91,9,8) against rear-deck paint at (96,12,16) — the lamp was
    // DARKER than the bodywork. A lit tail element has to sit clearly above the
    // paint in daylight or the whole rear of the car is dead, and a brake light has
    // to separate from the tail light at 200 m.
    //
    // The brake term is now SMALLER at night than by day, which is the opposite of
    // the old curve and is deliberate. Pass 02 was told the night clusters blew to
    // "one solid orange slab"; pass 03 is told the day clusters are invisible. Both
    // are the same mistake — one number doing two jobs. Daylight needs the lamp to
    // out-punch a sunlit red panel (≈4 linear); night needs it to stay under bloom
    // (≈3.7 peak, below pass 03's 5.1). Separating them is what stops this
    // oscillating for a third pass.
    // WAVE 5: the dusk term is BRAKE-GATED while the sun is up. At 17.6 h the
    // running-light ramp (`on` ≈ 0.85 off `duskLow`) put the bar at ~1.5
    // linear with the golden-hour sun's specular still on the lens, and the
    // two stacked past the tone shoulder — the shot-01/08 white smear. With
    // the sun contributing, a running light only needs to sit above the paint
    // (the 0.72 floor already does that); full lamp output under sun is
    // reserved for the brake. At night `day` is 0 and nothing here changes.
    // WAVE 6: the whole running-light term is scaled by `emCrush` — see the
    // block above. Un-braked under a properly-up sun the bar sits at ~0.1
    // (lit red plastic, no bloom); the brake term rides on top uncrushed so a
    // daylight brake light still separates at distance.
    const tailLevel = (0.72 + on * 0.95 * (1 - 0.62 * day * (1 - brakeLamp))) * emCrush +
      brakeLamp * (3.4 - on * 1.4);
    this.tailMat.emissiveIntensity = tailLevel;
    // Reverse keeps a 0.55 floor on the crush: a white lens against white
    // paint vanishes entirely at 0.1 and the reverse state must stay legible.
    this.reverseMat.emissiveIntensity = t.gear === -1
      ? (2.4 + on * 1.6) * Math.max(emCrush, 0.55) : 0;
    // Red spill onto the surrounding bodywork, tracking the same state. Scaled
    // hard by darkness: in daylight the bounce is invisible against the sun and
    // paying for it would only wash the valance pink.
    // `lit`, not `on`: this is a LIGHT, and a 0.09 daytime floor on a red point
    // light is a red wash on the valance and the tarmac behind a car standing in
    // full sun. See the block above `lit`.
    this.tailGlow.intensity = tailLevel * lit * 0.34;

    // Cabin fill tracks daylight: the windscreen is the interior's key source.
    // 0.25 + 0.78·day -> 0.16 + 0.55·day: at the old level the fill flattened
    // the whole cabin to one bright mid-grey and lifted the espresso leather
    // to beige — most of the pass-01 "granite-terrazzo cockpit" was this lamp,
    // not the albedos. The floor keeps the footwell gradient alive at night.
    // 0.16 + 0.55·day -> 0.10 + 0.34·day (wave 4, probe-verified): even after
    // the pass-01 cut the fill was still flattening dash, pillar and door card
    // to one washed grey at 15 h. The interior needs its baked AO gradient to
    // survive the fill, not be erased by it.
    this.cabinFill.intensity = 0.10 + day * 0.34;

    // `lit`, not `on`. See the block above `lit`: at a sun 11.7 degrees up these
    // were measured running at 45.5 of 110 and putting a real pool on sunlit
    // tarmac. The lens, LED core and DRL blade still light on `on`, so the car
    // keeps its running lights through golden hour — it simply stops
    // illuminating a road the sun is already illuminating.
    // 110 → 150 with the cookie in place: the gradient's average transmission
    // is ~0.55, so the hot core lands where the old flat cone did while the
    // pool now dies off radially.
    const beam = lit * 150;
    this.headlights[0].intensity = beam;
    this.headlights[1].intensity = beam;

    // Day floor 0.45 → 1.05: a modern TFT cluster is plainly lit in daylight,
    // and at 0.45 the (now correctly placed) dials read as grey etching.
    // on·2.2 → on·0.45 (wave 4, mesh-toggle verified): at night the boost put
    // the DoubleSide dial rings at colour ~3.2 linear, and the cluster —
    // glowing straight through the rear screen — was the single brightest
    // object on the car in every night chase frame (the mystery "white TV" on
    // the deck). A cluster is dimmer at night than by day, never brighter.
    // MULTIPLICATIVE night dim, not subtractive: the night exposure solve
    // runs ~4x, and an unlit toneMapped material is multiplied straight by it,
    // so a 0.78 dial face still bloomed to a white bar through the rear
    // screen. 0.18 x 4 lands just above legible and below bloom.
    const dial = (1.05 + on * 0.45) * (1 - lit * 0.82);
    // Desaturated toward ice-white: the rings/needles are now ACCENTS over the
    // drawn dial faces, and at the old saturated cyan they tinted the whole
    // binnacle "flat blue decal" (pass 01).
    this.instrumentMat.color.setRGB(0.55 * dial, 0.78 * dial, 1.0 * dial);
    // Night dimmer for the drawn dial faces / centre screen. WAVE 4,
    // probe-verified: the unlit canvas at full white was the brightest object
    // on the whole car at 21.9 h — a uniform glowing rectangle floating in the
    // rear screen of every night chase frame. A real cluster dims with the
    // ambient sensor; 38 % of day brightness keeps it legible from the
    // driver's eye without reading as a TV from outside.
    this.dialFaceMat.color.setScalar(1 - lit * 0.80);

    // ── active aero: rises under braking and at speed ───────────────────────
    const wingTarget = clamp(t.brake * 1.4 + smoothstep(42, 66, t.speedAbs) * 0.55, 0, 1);
    this.wingT = damp(this.wingT, wingTarget, 4.0, d);
    this.wingGroup.position.y = this.wingBaseY + this.wingT * 0.075;
    // 24° of swing made the wing look detached. 15° is a real DRS-style angle.
    this.wingGroup.rotation.x = -this.wingT * 0.26;
  }

  setPaint(color: THREE.ColorRepresentation, metallic: number, clearcoat: number): void {
    _col.set(color);
    this.paint.color.copy(_col);
    const cc = clamp(clearcoat, 0, 1);
    // three keys USE_CLEARCOAT off `clearcoat > 0`, so only crossing zero needs
    // a program rebuild; everything else is a plain uniform.
    const hadCC = this.paint.clearcoat > 0;
    this.paint.clearcoat = cc;
    // The DRY value is cached; sync() lerps it toward glassy in the rain.
    this.paintCcRough = lerp(0.12, 0.042, cc);
    this.paint.clearcoatRoughness = this.paintCcRough;
    // `metallic` is the flake loading. A metallic basecoat's specular takes its
    // colour from F0, and F0 is achromatic at low metalness — which desaturates
    // every highlight towards white. Even a "solid" (non-metallic) automotive
    // finish is pigment in a binder over a reflective ground, so the floor is
    // 0.45 rather than 0.06 and a full metallic is a near-conductor.
    this.paint.metalness = lerp(0.42, 0.80, clamp(metallic, 0, 1));
    this.paint.roughness = lerp(0.24, 0.32, clamp(metallic, 0, 1));
    if (hadCC !== cc > 0) this.paint.needsUpdate = true;
  }

  dispose(): void {
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.ownTextures) t.dispose();
    for (const l of this.headlights) {
      if (l.target.parent) l.target.parent.remove(l.target);
      l.dispose();
    }
    this.cabinFill.dispose();
    this.tailGlow.dispose();
    this.object.clear();
    this.geometries.length = 0;
    this.materials.length = 0;
    this.ownTextures.length = 0;
  }
}
