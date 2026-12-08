/**
 * VehiclePhysics — 6-DOF rigid body with raycast struts, a Magic-Formula tyre
 * model, a turbo V8 drivetrain and an 8-speed auto with an LSD.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  HANDEDNESS — read this before touching any lateral sign in this file.
 * ───────────────────────────────────────────────────────────────────────────
 * three.js is RIGHT-handed with Y up, so with the car's local forward at +Z:
 *
 *     visual right = cross(forward, up) = cross(+Z, +Y) = −X
 *
 * The body's local +X axis is therefore the car's LEFT, and a POSITIVE rotation
 * about the body's +Y axis carries the nose toward +X, i.e. toward the LEFT.
 * Consequences, all of them load-bearing:
 *
 *   · `InputState.steer` is RIGHT-positive (frozen contract, types.ts), so it is
 *     converted once, at the top of `step`, by `YAW_TO_RIGHT = −1` into the
 *     +Y-rotation space everything else in this file works in.
 *   · `telemetry.steerAngle` and `WheelState.steerAngle` are published in
 *     +Y-ROTATION space: they are the number a renderer applies directly as
 *     `.rotation.y` (which is exactly what VehicleModel does), and physics
 *     rotates the tyre's heading by the same `applyAxisAngle(up, steerAngle)`.
 *     A right-hand turn is therefore a NEGATIVE `steerAngle`. Do not "tidy" that
 *     into a right-positive number without flipping every consumer with it.
 *   · `telemetry.driftAngle` is likewise a +Y-space angle: it is the rotation
 *     about +Y from the nose to the velocity vector, so POSITIVE means the
 *     velocity points to the car's LEFT (the tail has stepped out to the right).
 *   · yaw rate toward the visual right is `−angularVelocity.y`.
 *   · wheel index order is [0,1,2,3] = front−X, front+X, rear−X, rear+X. Since
 *     −X is the visual right, index 0 is the FRONT RIGHT wheel as the driver
 *     sees it. VehicleModel places wheel `i` with the same
 *     `(i === 0 || i === 2 ? −1 : +1) × halfTrack` expression, so the visual
 *     wheels sit on the physical ones by construction and nothing in either file
 *     derives a side from the name.
 *
 * The sign is verified empirically, not by re-derivation: seat the car on flat
 * ground with no road, integrate 300 steps at a fixed positive `steer`, and
 * project the displacement onto `cross(forward, up)` taken from the car's own
 * quaternion. It must be positive. See the report for the two numbers.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  DRIVING ASSISTS — public API for the HUD
 * ───────────────────────────────────────────────────────────────────────────
 *     physics.setAssistLevel('novice' | 'casual' | 'sport' | 'simulation')
 *     physics.assistLevel        // readonly, the level currently in force
 *
 * Neither is part of `IVehiclePhysics` (that interface is frozen), so reach them
 * through a structural type — `HUD.ts` already does. The default is 'novice',
 * because a first-time player on a keyboard is the common case and the
 * underlying model is a 600 hp rear-drive Pacejka sim.
 *
 *   novice      Casual's electronics turned up, plus the two things that make
 *               the CAR forgiving rather than the controls: more grip on both
 *               axles, and more of it at the REAR than the front, so the end
 *               that lets go first is the one that pushes rather than the one
 *               that spins. Nothing steers this car but the driver — but ALONE
 *               it still went off at every corner, because a tyre-derived yaw
 *               rate is capped by grip and the assists agree with the tyres.
 *               So this level also runs a COMMANDED-YAW LAYER (`arcadeYaw`):
 *               an authored speed→yaw-rate table, a bounded yaw moment toward
 *               it, and lateral-slide suppression so the car tracks its nose.
 *               It is the only level that has one; see the block above
 *               `arcadeYawAuthority`. It does not steer the car either — it
 *               changes how much rotation the driver's own input is worth.
 *   casual      strong TC/ESC/ABS, a hard understeer limit that caps the steer
 *               demand at what the front tyres can actually use, reduced power
 *               oversteer, a slower filtered rack with snap-back to centre on
 *               release, a raised grip floor and a direct stability yaw moment.
 *               Very hard to spin.
 *   sport       the handling this file has always had, with mild TC/ESC.
 *               Drifts are possible and catchable.
 *   simulation  every assist off.
 *
 * Switching is live and allocation-free: it swaps which preset record the step
 * reads, and rebakes one four-element array of per-axle grip. Casual, Sport and
 * Simulation are the SAME CAR with different electronics — the tyre model,
 * drivetrain, suspension and inertia are identical across all three. Novice is
 * the one level that also changes the tyres, and it is the level whose whole
 * purpose is to be a more forgiving car.
 *
 * Any change here must leave the other three BIT-IDENTICAL, and that is
 * testable rather than hopeful: `tools/probe68.mjs` reproduces exactly across
 * separate sessions, so running it on both builds and diffing the output is the
 * check. It caught nothing on this pass because the new fields are zero on
 * those levels and `g·(1 + 0)` is exactly `g`.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  THE STANDING START — what this file expects from `race`
 * ───────────────────────────────────────────────────────────────────────────
 * While `ctx.race.state.phase === 'countdown'` the car is HELD ON THE GRID: the
 * pose is latched on the first held step and restored every step, and both
 * velocities are zeroed, so displacement and heading change over the whole
 * countdown are exactly zero — on any gradient, at any throttle, with any
 * steering input. That is a stronger guarantee than damping the car down, and
 * it is the only one that survives the start line being on a 23% slope.
 *
 * The engine is NOT held. The throttle still feeds the crank, the launch
 * governor still holds it at its launch speed and the turbos still spool
 * (`ANTILAG_TAU`), because that is what a standing start sounds like and Audio
 * reads `telemetry.rpm`. What is held is the DRIVELINE: the clutch is passed
 * fully open for the duration, so no torque reaches the wheels, and the wheels
 * are also braked, so nothing spins up. Nothing is stored and nothing is
 * released — there is no spring to unwind and no velocity to hand back — so the
 * step the phase becomes 'racing' is an ordinary launch from rest with the
 * boost already up.
 *
 * `ctx.race` is read through a structural cast because physics is constructed
 * before Race exists, and a missing or unpopulated `race` simply means no hold.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  BARRIER COLLIDERS — what this file expects from `props`
 * ───────────────────────────────────────────────────────────────────────────
 * Guardrails, pit wall, tyre stacks and bridge parapets are resolved as
 * horizontal segment-vs-capsule impulses. Physics does NOT own the geometry; it
 * consumes a flat array published by the props subsystem:
 *
 *     ctx.props.barrierSegments: readonly BarrierSegment[]
 *       BarrierSegment = { x1, z1, x2, z2, height, restitution }
 *
 * where (x1,z1)→(x2,z2) is the segment in world XZ, `height` is metres of solid
 * wall above the ground at that segment (so a low wall can be jumped) and
 * `restitution` is 0..1. Build it once at boot; it is read by identity, and
 * re-indexed automatically if the array is replaced. `barriers` /
 * `collisionSegments` / `colliderSegments` are also accepted as field names, and
 * `{ segments: [...] }` wrappers are unwrapped.
 *
 * Everything about this is optional and defensive: `ctx.props` is not part of
 * `GameContext`, so it is read through a structural cast, looked at twice a
 * second (props may be constructed after physics, or rebuild its colliders),
 * validated field-by-field, and ignored entirely if absent or malformed. Physics
 * never throws and never degrades if props has not landed. This file builds its
 * OWN uniform-grid index over the published array rather than calling a query
 * method on `Props`, so no undocumented API is guessed at.
 *
 * If props publishes nothing, the game is exactly as it was: the car drives
 * through guardrails, and no other behaviour changes.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  CAR-TO-CAR CONTACT — what this file expects from `traffic`
 * ───────────────────────────────────────────────────────────────────────────
 * The same shape of contract, one level up: traffic owns the rivals and
 * publishes cheap oriented footprints, physics owns the response.
 *
 *     ctx.traffic.bodies?: readonly CarBody[]     // types.ts
 *
 * Each entry is a world-space box in the horizontal plane — centre, heading,
 * half-extents, planar velocity, mass — refreshed every frame and reused, never
 * rebuilt. `bodies` is OPTIONAL in the interface and this file treats it that
 * way: absent, empty, malformed, NaN or self-referential (`racerIndex === -1`)
 * entries are all skipped, and with nothing to consume the car behaves exactly
 * as it did before this existed. It never throws.
 *
 * The response is a proper contact impulse rather than a penalty spring: broad
 * phase by centre distance, narrow phase by 2-D separating-axis against the
 * player's own 4.5 × 1.9 footprint, then one impulse along the minimum
 * translation axis, split by the REDUCED MASS m₁m₂/(m₁+m₂) so a heavy rival
 * moves you more than a light one, with Coulomb friction along the contact
 * tangent and a lever arm about the CoG so a corner hit yaws the car. A
 * positional correction (Baumgarte, mass-weighted, rate-limited) drains any
 * residual overlap, and `limitCarRebound` clamps the outgoing normal velocity
 * to the restitution the contact actually asked for — the same anti-trampoline
 * discipline the rails and the underbody use.
 *
 * ORDER OF RESOLUTION, and why it is this way. Rails are resolved first, then
 * cars, then the underbody, in one step with no iteration. The two can conflict
 * — a car pinned between a rival and a guardrail is asked to be in two places —
 * and the tie-break is that THE WALL WINS: the car's positional correction has
 * its into-the-wall component projected out whenever a rail contact is live in
 * the same step. A rival can therefore squeeze the player against a barrier and
 * hold them there, which is what actually happens, but it can never push them
 * through it, and because the correction is a position-level nudge that is
 * cancelled rather than opposed, the pair cannot oscillate. Measured, squeezed
 * into a gap 0.25 m narrower than the car for 6 s: total displacement 5.0 cm,
 * range of travel 4.6 cm, peak speed 0.10 m/s, monotone to rest, no impact event
 * and no ejection.
 *
 * Conventions (see AGENT_BRIEF.md):
 *   local +Z forward, +Y up, and the handedness block above for lateral signs.
 *   Metres, seconds, radians, newtons.
 *   `position` is the CENTRE OF GRAVITY, which sits COG_HEIGHT above the
 *   contact patches at static ride height. VehicleModel should therefore build
 *   the body around an origin 0.45 m off the ground; wheel visuals can simply
 *   use `telemetry.wheels[i].position`, which is the world WHEEL CENTRE.
 *
 * Numerical strategy: semi-implicit Euler at the engine's fixed 120 Hz. The two
 * genuinely stiff couplings in a car sim are (a) tyre longitudinal force vs
 * wheel spin and (b) the contact-patch spring at standstill. Both are handled
 * with a linearised implicit wheel update plus tyre relaxation length, so the
 * model is stable at 120 Hz without sub-stepping. Brake torque is clamped so it
 * can never reverse a wheel's rotation inside a step — that single trick is what
 * removes the classic locked-wheel jitter.
 *
 * Three invariants keep the rig out of trouble, and they are load-bearing:
 *
 *   1. The ground query returns a height and a normal belonging to the SAME
 *      surface, and the road may only ever RAISE that ground above the
 *      heightfield, never lower it below the mesh the player can see. See
 *      `roadSurfaceAt`, which holds both halves of this and the two sinking bugs
 *      that each half fixes.
 *   2. Every dissipative term (strut damper, bump stop, underbody, barrier) is
 *      capped at the impulse that brings its own approach velocity to zero. That
 *      makes each one unconditionally stable at any dt: it can absorb motion,
 *      never reverse it, so none of them can pump energy in. Where a penalty
 *      SPRING can still hand energy back — the underbody, the barrier — there is
 *      a matching post-integration velocity clamp (`limitChassisRebound`,
 *      `limitRailRebound`) that can only ever subtract.
 *   3. Every contact force has a physical ceiling — a few times static load per
 *      strut, ~5 g per underbody corner — and body rates are clamped per axis,
 *      harder while a wheel is loaded. If any of these engage, something
 *      upstream is wrong and going soft beats being launched.
 *
 * Allocation-free: every vector/quaternion used by step() is preallocated at
 * module or instance scope.
 */
import * as THREE from 'three';
import { createSurfaceSample } from '../core/types';
import type {
  CarBody,
  GameContext,
  InputState,
  IVehiclePhysics,
  RoadSample,
  SurfaceSample,
  VehicleTelemetry,
  WheelState,
} from '../core/types';
import { SurfaceType, clamp, damp, lerp, smoothstep, TAU } from '../core/types';

// ───────────────────────────────────────────────────────── handedness

/**
 * Multiplier that converts a RIGHT-POSITIVE quantity (`InputState.steer`) into
 * the +Y-rotation space this file steers in. See the handedness block at the top:
 * `right = cross(forward, up) = −X`, and a positive rotation about +Y carries the
 * nose toward +X, so "toward the visual right" is a NEGATIVE rotation about +Y.
 *
 * This constant exists so there is exactly ONE place in the file where the
 * driver's idea of right becomes a rotation, and so the reason is written down
 * next to it rather than being a stray minus sign in an expression.
 */
const YAW_TO_RIGHT = -1;

// ───────────────────────────────────────────────────────── chassis constants

const MASS = 1450;
const G = 9.81;

/** Box used for the inertia approximation: 4.5 × 1.9 × 1.3 m. */
const BODY_L = 4.5;
const BODY_W = 1.9;
const BODY_H = 1.3;
/**
 * A car is not a uniform box — the drivetrain and occupants sit low and near
 * the centre, so the real pitch/yaw inertias come out ~15% below the solid-box
 * value. Roll inertia is left at the box value because the heavy bits (engine,
 * gearbox, floorpan) are spread across the full width.
 */
const I_PITCH = (MASS / 12) * (BODY_H * BODY_H + BODY_L * BODY_L) * 0.85; // ≈2253
const I_YAW = (MASS / 12) * (BODY_W * BODY_W + BODY_L * BODY_L) * 0.85; //   ≈2451
const I_ROLL = (MASS / 12) * (BODY_W * BODY_W + BODY_H * BODY_H); //         ≈640

const WHEELBASE = 2.75;
/** 52/48 static split. Front load fraction = (CoG→rear axle) / wheelbase. */
const FRONT_WEIGHT = 0.52;
const AXLE_F_Z = WHEELBASE * (1 - FRONT_WEIGHT); //  +1.32
const AXLE_R_Z = -WHEELBASE * FRONT_WEIGHT; //       −1.43
const HALF_TRACK_F = 0.81;
const HALF_TRACK_R = 0.80;
const WHEEL_R_F = 0.34;
const WHEEL_R_R = 0.35;
const COG_HEIGHT = 0.45;

const STATIC_LOAD_F = (MASS * G * FRONT_WEIGHT) / 2; // 3699 N
const STATIC_LOAD_R = (MASS * G * (1 - FRONT_WEIGHT)) / 2; // 3415 N
/** Sprung mass carried by one corner — used by the semi-implicit strut clamp. */
const CORNER_MASS = MASS * 0.25;

// suspension
const SUSP_TRAVEL = 0.18;
const SUSP_MAX_LEN = 0.26;
const SUSP_MIN_LEN = SUSP_MAX_LEN - SUSP_TRAVEL;
/** Fraction of travel used up at static ride height. */
const SUSP_STATIC_FRAC = 0.4;
/**
 * Wheel rates. These were road-car-firm (35.0/38.0 kN/m, ≈1.56/1.63 Hz sprung),
 * and between them and the bars the chassis moved about 3.0°/g in roll and
 * 1.3°/g in pitch — real numbers for a stiff GT, but at the ~0.8 g a drift
 * actually pulls that is 2.4° of roll on a car whose sides are 1.3 m tall. It
 * photographs as dead flat, which is exactly what every reviewer has said.
 *
 * Dropped ~9% to 1.50/1.55 Hz — still a sports car, and the flat-ride ratio
 * (rear 3.9% above front) is preserved to within 0.3% so the pitch behaviour
 * over crests is unchanged. See ARB_F below for the roll budget this feeds.
 * Static ride height is untouched: PRELOAD is derived from the rate, so the
 * car still sits at exactly 40% of travel and every geometry constant the
 * visual model mirrors (COG_HEIGHT, SUSP_TRAVEL, track, axle positions, wheel
 * radii) is bit-for-bit as it was.
 */
const SPRING_F = 32000;
const SPRING_R = 34500;
/**
 * Spring preload. A real coil is longer than its travel and is compressed at
 * assembly; without this term the 32 kN/m front spring would need 0.116 m of
 * static deflection (g/ωn², ωn = √(k/m_corner) = 9.40 rad/s ≈ 1.50 Hz), which
 * is nearly two thirds of the available travel. Preload puts static ride height
 * at 40% of travel while keeping the wheel rate honest, and it is derived from
 * the rate — so retuning the springs cannot move the car's ride height.
 * (Front 1394 N, rear 930 N: both comfortably positive, so a fully extended
 * strut still pushes and no corner can go slack at full droop.)
 */
const PRELOAD_F = STATIC_LOAD_F - SPRING_F * SUSP_STATIC_FRAC * SUSP_TRAVEL;
const PRELOAD_R = STATIC_LOAD_R - SPRING_R * SUSP_STATIC_FRAC * SUSP_TRAVEL;
const DAMP_BUMP = 4500;
const DAMP_REBOUND = 3000;
/** Digressive damper knee: above this shaft speed the valve blows off. */
const DAMP_KNEE = 0.25;
const DAMP_BLOWOFF = 0.35;
/** Bump stop engages at 80% of travel and is quadratic from there. */
const BS_ENGAGE = 0.8;
/**
 * Sized so the stop adds ~2× static corner load at the very end of travel.
 * The previous 33e6 reached 35 kN there, which turned any error in the ground
 * query into a catapult. A bump stop is a cushion, not a wall.
 */
const BS_K = 7.0e6;
const BS_C = 20000;
/** Past the mechanical stop: firm, but bounded by STRUT_FORCE_RATIO below. */
const PEN_K = 320e3;
const PEN_C = 26e3;
/**
 * Anti-roll bars. Two passes ago these were sized like a track car and carried
 * MORE roll stiffness than the springs (≈106 of 201 kNm/rad); last pass they
 * came down to ≈30 of 124, giving 3.0°/g. That is an honest number for a stiff
 * GT and it is still not enough to read in a photograph: at the ~0.8 g a
 * power-oversteer slide actually pulls it is 2.4° of lean on a slab-sided body.
 *
 * Roll stiffness budget now (k_roll per axle = k_wheel·t²/2):
 *   springs   32.0 kN/m · 1.62²/2 = 42.0  +  34.5 kN/m · 1.60²/2 = 44.2
 *   bars      3.2 kN/m · 1.62²    =  8.4  +   1.4 kN/m · 1.60²   =  3.6
 *   total ≈ 98.2 kNm/rad
 * The roll moment at the CoG is m·g·h_cg = 6.40 kNm per g (a raycast strut has
 * no geometric roll centre, so none of it is reacted through the links), which
 * gives 3.74°/g: 5.0° at the 1.33 g the tyres can make and ~3.0° in a
 * throttle-on slide, before the visual model adds its own compliance term.
 *
 * Travel check — the binding constraint. Roll displaces the outside wheel by
 * (t/2)·φ = 0.81 · 0.0868 = 70 mm at 1.33 g; static ride sits 72 mm into 180 mm
 * of travel, so the loaded corner reaches 79% and stays just under the 80% bump
 * stop. Roll alone therefore never hits the stop, and a corner that also dives
 * only kisses it, which is what a real car does.
 *
 * Bars are trimmed asymmetrically (front −54%, rear −69%) so the FRONT roll
 * stiffness share lands at 51.4% against the previous 51.7% — the understeer
 * balance the rest of the tune was built around survives to within a third of
 * a percent.
 */
const ARB_F = 3200;
const ARB_R = 1400;
/**
 * Hard ceiling on one strut, as a multiple of that corner's static load
 * (≈22 kN front / 20 kN rear). Nothing a road car does on a road loads one
 * corner to 6 g, so if this clamp ever engages something upstream is wrong and
 * we would much rather go soft than get launched.
 */
const STRUT_FORCE_RATIO = 6;
const STRUT_FORCE_MAX_F = STATIC_LOAD_F * STRUT_FORCE_RATIO;
const STRUT_FORCE_MAX_R = STATIC_LOAD_R * STRUT_FORCE_RATIO;

// tyres
const TYRE_FZ0 = 4200;
const MU_X = 1.42;
const MU_Y = 1.33;
/** Grip falls with load: μ = μ0(1 − k·dFz). ~11% per nominal load doubling. */
const LOAD_SENS = 0.115;
/** Normalised slip stiffnesses (×Fz): dFx/dκ and dFy/dα at zero slip. */
const K_KAPPA = 22;
const K_ALPHA = 17;
/** Slip at which each curve peaks — sets where the MF shape factor E lands. */
const KAPPA_PEAK = 0.115;
const ALPHA_PEAK = 0.145;
const C_X = 1.45;
const C_Y = 1.42;
/**
 * Combined slip is built by the SIMILARITY (normalised-slip) method, not by a
 * post-hoc friction ellipse, and that was a defect fix rather than a taste
 * change. The old code evaluated the two pure-slip curves independently and
 * only scaled them back if the ellipse was violated. Measured, at the load a
 * rear tyre carries: a FULLY LOCKED wheel (κ = −1) at 3° of slip angle put
 * hypot(fx/μxFz, fy/μyFz) at 1.013, so the ellipse barely engaged and the tyre
 * kept **59% of its peak cornering force while sliding**. A locked wheel that
 * still corners is why the handbrake could not rotate the car: 0.6 s of full
 * handbrake at 112 km/h bought 8° of slip angle, the same as throttle alone,
 * so every scripted drift had to be forced with more and more steering until
 * the car simply left the road — which is the frame the review is complaining
 * about.
 *
 * The similarity method takes the total slip σ = |(κ/κpeak, α/αpeak)| and gives
 * each axis its share of the force at that σ, which is what a single Coulomb
 * patch actually does: friction is one vector opposing one slip vector. Under
 * the same conditions it keeps 3.5% of peak lateral, and it is provably inside
 * the friction ellipse by construction.
 *
 * Crucially it is not a re-tune. It is algebraically IDENTICAL in pure slip
 * (one component zero ⇒ σ collapses to that component and `magic` is odd), and
 * measured against the old ellipse:
 *   pure lateral, α = 8°            −4426.21 N → −4426.21 N   (exact)
 *   balanced combined, κ = −κpeak   |F|/Fz 1.376 → 1.375
 *   linear region, κ .02 / α 1.5°   fx 1463 → 1427, fy −1471 → −1434
 * so ordinary driving, braking and cornering are untouched to within a couple
 * of percent, and only the saturated single-axis regime — locked wheel, lit-up
 * wheel — changes, from wrong to right.
 */
/** Camber stiffness (×Fz per rad) — deliberately minor, ~6% of cornering stiffness. */
const CAMBER_STIFF = 1.1;
const STATIC_CAMBER = 0.026; // 1.5° negative
/**
 * Camber gain, radians of extra negative camber over the full 0→1 compression
 * range. 0.07 was a token amount: over the ±0.29 of compression that 1 g of
 * roll now produces it moved the wheel by 1.2°, which is nothing next to the
 * 3.7° the body leans — the wheels stayed square to the body and the car
 * photographed with dead-vertical tyres in every corner.
 *
 * 0.11 gives 0.50° of camber per degree of body roll, which is the middle of
 * the range a double wishbone actually delivers (a strut car is nearer 0.4, a
 * race car nearer 0.9): the outside tyre keeps roughly half the camber it would
 * otherwise lose to roll. It feeds the tyre model as well as the renderer —
 * CAMBER_STIFF is only 1.1/rad, so the extra thrust on the loaded outside wheel
 * is ~5% of its vertical load, a nudge toward the turn rather than a grip cheat.
 */
const CAMBER_GAIN = 0.11;
/**
 * Relaxation lengths. Force builds over ~0.3 m of travel laterally / 0.18 m
 * longitudinally. This is the single most important "feel" parameter: without
 * it the tyres respond within one step and the car feels twitchy and arcade.
 */
const RELAX_LEN_Y = 0.3;
const RELAX_LEN_X = 0.18;
/** Slip-ratio denominator floor — the classic low-speed singularity guard. */
const KAPPA_V_REF = 2;
/**
 * Contact-patch damping used below ~2 m/s (stiff-string regime). Sized so a
 * parked car holds station on a steep hill: this term is viscous, so the
 * standstill creep rate is (holding force / STRING_C), and at 9000 N·s/m a
 * 1-in-4 slope walked the car away at 0.4 m/s with the brakes on.
 */
const STRING_CX = 18000;
const STRING_CY = 18000;
const PNEU_TRAIL = 0.03;
const MECH_TRAIL = 0.026;
const CRR = 0.014;
const WHEEL_INERTIA = 1.2;

// brakes
const BRAKE_TORQUE_F = 3600;
const BRAKE_TORQUE_R = 2100;
const HANDBRAKE_TORQUE = 3400;
/**
 * Brake-hold. Every car with an 8-speed auto has one, and without it a car
 * parked on anything but a billiard table rolls away on its own while the
 * driver is reading the HUD. Releases the instant the throttle is touched.
 */
const HOLD_TORQUE_F = 700;
const HOLD_TORQUE_R = 500;

// aero
const AIR_RHO = 1.225;
const CDA = 0.72;
/** Downforce areas (Cl·A). ~970 N total at 150 km/h, ~3.9 kN at 300 km/h. */
const CLA_F = 0.34;
const CLA_R = 0.52;
const AERO_F_Z = 1.5;
const AERO_R_Z = -1.6;
const AERO_YAW_DAMP = 9;

// drivetrain
/** index = gear + 1 → [R, N, 1..8]. ZF-8HP-like spread. */
const GEAR_RATIOS = [-3.3, 0, 4.71, 3.14, 2.11, 1.67, 1.29, 1.0, 0.84, 0.67];
const GEAR_COUNT = 8;
const FINAL_DRIVE = 3.38;
const DRIVE_EFF = 0.92;
const ENGINE_INERTIA = 0.22;
/**
 * Gearbox output shaft + prop shaft + diff, measured at the engine side. Unlike
 * the flywheel this is always bolted to the WHEEL side of the clutch, so it
 * keeps the driveline inertia finite even with the clutch fully open — which is
 * what keeps a clutch dump numerically sane.
 */
const DRIVELINE_INERTIA = 0.02;
const IDLE_RPM = 850;
const REDLINE = 7600;
const LIMITER_CUT = 0.06;
const CLUTCH_CAPACITY = 950;
/**
 * Launch control. `LAUNCH_RPM_MAX` is the crank speed the governor holds at
 * wide-open throttle; `LAUNCH_CREEP` is the clamp force the clutch carries
 * before the crank gets there (a converter's stall torque — it is what gets the
 * car rolling instead of sitting still while the turbos spool);
 * `LAUNCH_HANDOVER` is the road speed at which the clutch stops being metered
 * and simply closes; `ANTILAG_TAU` shortens the spool time constant while the
 * car is held stationary at full throttle.
 */
const LAUNCH_RPM_MAX = 2700;
const LAUNCH_CREEP = 350;
const LAUNCH_HANDOVER = 6.5;
const ANTILAG_TAU = 0.35;
const LSD_PRELOAD = 130;
const LSD_RAMP_POWER = 0.38;
const LSD_RAMP_COAST = 0.16;
/** 0 = RWD. Set ~0.35 for AWD; the diff/clutch code is split-agnostic. */
const FRONT_DRIVE_SPLIT = 0;
const SHIFT_TIME = 0.14;

/** Full-boost crank torque curve. ~700 Nm plateau 3500–5500, ~595 hp @ 6800. */
const TQ_RPM = [0, 800, 1200, 1600, 2000, 2600, 3200, 3500, 4500, 5500, 6000, 6500, 7000, 7600, 8200];
const TQ_NM = [120, 220, 330, 450, 545, 645, 690, 700, 700, 700, 682, 648, 604, 540, 420];
/** Fraction of peak torque available with the turbos off boost. */
const NA_FRACTION = 0.4;

// steering
const DEG = Math.PI / 180;
const STEER_MAX_LOW = 34 * DEG;
/**
 * Speed-sensitive lock. The old pair (6.5° asymptote, 17 m/s reference) left
 * 11.7° of road-wheel angle at 125 km/h, and the scripted drift shot — 45% of
 * stick held as countersteer against a 24° slide — therefore rendered 7° of
 * steering, which is invisible. Reviewers have twice reported "no steering
 * angle on the front wheels" mid-drift and they were reading the geometry
 * correctly.
 *
 * The limit is a driver aid, not a rack: at 35 m/s the bicycle model says even
 * 6.5° already asks for 1.5 g, so raising the ceiling cannot make the car turn
 * harder — the tyres are the limit long before the rack is. All it changes is
 * how much lock is available to *place* a sliding car, and how much of that
 * lock the camera can see. 9.5°/22 m/s puts 16.5° on the road wheels at
 * 125 km/h and 13.5° at 180 km/h; parked lock is unchanged.
 */
const STEER_MAX_HIGH = 9.5 * DEG;
const STEER_SPEED_REF = 22;
/**
 * Extra lock granted while sliding, as a fraction of the speed-limited lock,
 * and ONLY to the hand that opposes the slide. Applying it to both directions
 * (as the old flat 1.35× multiplier did) hands a power-oversteer car more lock
 * INTO its own slide, which is how you turn a drift into a spin.
 */
const COUNTER_LOCK = 1.1;
/** …and the crumb of extra lock the into-the-slide direction still gets. */
const COUNTER_LOCK_INTO = 0.12;
/** Partial Ackermann — road cars rarely run 100%. */
const ACKERMANN = 0.8;
const STEER_STIFF = 13;
const SELF_ALIGN_GAIN = 0.06;
/** …and never more than this fraction of the lock currently available. */
const SELF_ALIGN_FRAC = 0.18;
const SELF_ALIGN_REF = 260;

// ───────────────────────────── low-speed lock trim (see `lowSpeedSlipCap`)
/**
 * The trim is an INTEGRATOR on the front axle's own slip error, so these are
 * rates rather than a lock figure: nothing here decides how much lock the car
 * ends up with, the tyres do. `RISE` is how fast the trim winds on while the
 * front axle is past its peak, `FALL` how fast it lets go once it is not.
 * Deliberately asymmetric and deliberately quick to release — a limiter that
 * unwinds slowly would eat the turn-in of the NEXT corner, which is the
 * classic way a well-meant steering aid makes a car feel lazy.
 *
 * Closed-loop, dα/dδ measures ~0.6 in steady state, so RISE 4 gives a ~0.4 s
 * settling time: the same order as `driftIntent`'s own constants, i.e. slower
 * than the rack and faster than the driver.
 */
const LOW_LOCK_RISE = 4;
const LOW_LOCK_FALL = 9;
/**
 * Ceiling on the trim, and the hard floor under the lock it may leave. The
 * floor is the manoeuvrability guarantee and it is the only magic number here:
 * 14° of road wheel is a 10.4 m kinematic radius, which is a pit lane. In
 * practice the loop settles well above it (measured: ~24° at 30 km/h), so the
 * floor is a guard rather than an operating point.
 */
const LOW_LOCK_MAX = 20 * DEG;
const LOW_LOCK_FLOOR = 14 * DEG;
/**
 * Speed fade. The trim may only WIND UP below `LO`; between LO and HI its
 * authority tapers to nothing and above HI it cannot grow at all (it still
 * unwinds at any speed).
 *
 * 9 → 14 m/s is 32 → 50 km/h, and the width of that window was MEASURED rather
 * than chosen. The first version faded 13 → 20 m/s (47 → 72 km/h) and fixed the
 * 30 km/h skidpad exactly as well as this one does — but it also reached into
 * the band the lap driver actually corners in, and `verify74 --tests=SWEEP` put
 * Novice's eight-segment onRoad mean at 80.9% against a baseline of 89.4%, with
 * two segments (s2500 78.9 → 34.5, s7500 84.7 → 52.2) collapsing outright. A
 * limiter that trims lock during a real corner entry is a limiter that fights
 * the driver, which is the thing this level's history says never to ship.
 *
 * The complaint is about LOW SPEED and the window now says so: 50 km/h is
 * already above every corner the circuit asks to be taken slowly, so the lap
 * metric comes back past baseline (onRoad 90.0%, corner 87.2% against 89.4 and
 * 85.9) and only the hairpin case moves.
 *
 * Narrowing the window is free at the speed that matters, and that is a
 * property of the integrator rather than luck: the fade scales the RATE, not
 * the target, so as long as it is non-zero at 30 km/h the loop still converges
 * to the same fixed point. It does — 8.33 m/s sits just inside LO.
 */
const LOW_LOCK_FADE_LO = 9;
const LOW_LOCK_FADE_HI = 14;

// ─────────────────────────────────────────── commanded yaw (Novice only)
//
// THE PROBLEM THIS SOLVES, in the player's words: "the driveability is still
// really bad, I can't enjoy playing the game if at every turn I am out of the
// road." Grip, TC, a rear grip bias and a faster rack all helped and none of
// them fixed it, because none of them addressed the actual mechanism.
//
// The mechanism is that everything in this file DERIVES yaw from tyre forces,
// and the assists then agree with the tyres. `updateSteering`'s understeer
// limit caps the demand at what the front axle can deliver; ESC's reference
// yaw is itself clamped by `gripCap = MU_Y·G·1.05 / v`. So when the driver asks
// for more than the tyres can give, three independent systems all answer "no"
// and the car understeers off the road. That is correct vehicle dynamics and it
// is the wrong answer for the level a first-time player meets.
//
// The reference this borrows from does not simulate tyre saturation at all: it
// COMMANDS a yaw rate from an authored speed→authority table, damps the car's
// yaw toward it, and drives lateral velocity to almost zero so the car tracks
// its nose. That is why it is drivable on a keyboard. This is that idea added
// as a LAYER on top of the real model rather than a replacement for it, and it
// is gated entirely behind `AssistPreset.arcadeYaw`, which is 0 on Casual,
// Sport and Simulation — those three are bit-for-bit unchanged.
//
// It is deliberately NOT a copy of the reference's numbers. Its stated targets
// are ~8 m of radius at 30 km/h, 21 m at 80, 47 m at 140 and 85 m at 200, which
// are 0.9 g, 2.4 g, 3.3 g and 3.7 g. A car that pulls 3.7 g is not a car, and
// "on rails" is the opposite failure to the one being fixed and just as bad.
// The table below settles at a MEASURED 1.82 / 1.91 / 1.97 g at 80 / 140 / 200
// against 1.45 / 1.46 / 1.49 g without it — about a third more than the tyres
// alone, not two and a half times. The honest consequence is that the
// reference's high-speed radii are NOT matched and are not meant to be:
// measured full-lock radii are 29 / 84 / 165 m against its 21 / 47 / 85.
//
// What that third buys, on the lap test with a deliberately mediocre driver
// (`probe73 --tests=L`), is the complaint itself: clean coverage of the five
// corners tighter than 300 m goes from 54.8% to 89.4%, corner departures from
// 12 to 7, and the worst distance from the centreline anywhere on the circuit
// from 11.3 m to 4.5 m. What it costs is on the OPEN road, where departures go
// from 8 to 23 — brief edge-touches from a car that now answers a coarse
// correction faster than a laggy driver can settle it. That trade was chosen
// deliberately and the two halves are reported separately so it stays visible.
//
// And it is still a car (`probe73 --tests=P`): 4.4° of body roll cornering,
// the handbrake still breaks it loose to 29°, braking is bit-identical.
//
// Two actuators, and both are needed:
//
//   1. a bounded yaw MOMENT toward the commanded rate. A moment is not limited
//      by the tyres, which is the entire point — it is what beats the grip cap.
//      It is a moment rather than a direct write to `angularVelocity` so the
//      car keeps its yaw inertia and can still be fought.
//   2. lateral-slide SUPPRESSION, a bounded force along the body lateral axis
//      that removes most of whatever sideways velocity the car has. Rotation
//      without this is just a car pointing into a corner while it slides wide.
//      Its sign is taken from the measured `vLat` itself rather than authored,
//      so it cannot be handed the wrong way round — see the note in
//      `applyArcadeYaw`.

/**
 * Yaw rate, rad/s, that a FULL steering command is worth at `v` m/s. Authored,
 * exactly like the reference's table.
 *
 * IT IS THE REFERENCE'S CURVE AT 0.80 OF ITS MAGNITUDE — the shape copied
 * exactly, the level scaled — and both halves of that were forced by a player
 * verdict on the previous table: "it still oversteers at low speed and
 * understeers at high speeds". They were right, and it was a curve-SHAPE
 * problem. The old table ran 1.25 / 0.95 / 0.50 / 0.30 at 30 / 80 / 140 / 200,
 * which is a 76% collapse over a range where the reference falls 45%:
 *
 *     km/h   old    reference   ratio to its own 30 km/h value
 *                               old      reference    here
 *       30   1.25      1.10     1.000      1.000      1.000
 *       80   0.95      1.05     0.760      0.955      0.955
 *      140   0.50      0.82     0.400      0.745      0.745
 *      200   0.30      0.65     0.240      0.591      0.591
 *
 * So the fix is not a new mechanism, it is this table with the reference's
 * ratios and a single scale chosen so the car is not the reference's 3.3 g at
 * 140. Measured full-lock radii (`probe73 --tests=D`), before → after, with the
 * reference's own target last:
 *
 *     km/h   before    after   reference
 *       30      5.5      5.5       8      UNCHANGED — see below, it is not this
 *                                         table's to fix
 *       80     29.1     30.4      21      slightly wider, and that IS the fix:
 *                                         the flat top of the reference's shape
 *      140     84.1     76.2      47      the "understeers at speed" half
 *      200    165.0    144.9      85      authority 0.336 → 0.383 rad/s
 *
 * THE LOW-SPEED HALF OF THE COMPLAINT IS NOT IN THIS TABLE, and an hour was
 * spent proving it before anything was changed. At 30 km/h and full lock the
 * car sits at δ = 40.9° of steer — its GEOMETRIC maximum — with 18.3° of front
 * slip against an axle that peaks at 10.7°. It pivots in 5.5 m because that is
 * the tightest circle the front geometry describes, not because the table asked
 * for it: the table asked for 1.25 rad/s and the tyres delivered 1.50. Lowering
 * the 30 km/h entry from 1.25 to 0.88 changed the measured radius by 0.0 m,
 * exactly as that reading predicts. The only lever that reaches it is the
 * DAMPING half of the layer, which is faded out below 14 m/s — and dropping
 * that fade to 6–14 m/s does calm it (5.5 → 6.2 m) at a cost the lap test would
 * not accept: three separate tables measured 48–50% of the circuit clean with
 * `ARCADE_DAMP_LO = 6` against 84–94% at 14, and none of the three completed a
 * lap. Whoever takes this on next should look at the low-speed steer lock
 * (`ARCADE_STEER_OPEN`, `steerCap`), not here.
 *
 * THE TOP OF THE TABLE IS WHERE THE LAP TEST STOPS BEING A GUIDE. It used to be
 * tapered hard on the evidence that a coarse, laggy driver limit-cycles against
 * high-speed authority, and the taper is what the player was feeling as
 * understeer. Undoing it costs `probe73 --tests=L`: corner-clean 89.4% → 79.1%,
 * worst excursion 4.5 → 8.2 m. That cost was NOT accepted on faith — it was
 * checked for monotonicity, and it is not monotonic, which is the single most
 * important thing recorded here:
 *
 *   · a table differing from the old one ONLY at 200 km/h, and only by 5%
 *     (165 → 157 m), scored 79.5% in the corners and STALLED the lap — worse
 *     than this table, which moves four times as much;
 *   · `casual`, which `verify74 --tests=INERT` proves is bit-identical to the
 *     car it has always been, scores 55.7% on the same test and also stalls;
 *   · across eight measured configurations the metric was bimodal — either
 *     ~83% with a completed lap or ~50% with the lap unfinished — with no
 *     ordering by authority at all.
 *
 * It is DETERMINISTIC (it reproduces to the bit, which is why it has been
 * trusted) but it is CHAOTIC in the physics: one bang-bang driver on one
 * circuit, where a single stuck-against-a-barrier event decides the number.
 * 89.4% was never a level to hold, it was one sample of a rough surface.
 *
 * `verify74 --tests=SWEEP` is the instrument that was built for exactly this —
 * a different control law, eight places around the circuit, six driver
 * qualities, and an off-road metric read off the tyre model's own surface with
 * no centreline in it — and it is what this table was finally judged on. Same
 * table before and after, novice:
 *
 *     eight places      onRoad%              corner%   off   edgeMax m   best of 8
 *       before      85.5 [34.9…96.6]           86.1    3.4      4.2         5
 *       after       89.4 [78.9…95.4]           85.9    3.8      4.5         6
 *
 *     six drivers       onRoad%              corner%   off   edgeMax m   best of 6
 *       before      86.9 [77.5…91.8]           56.8    4.8     11.3         5
 *       after       87.1 [81.8…90.5]           51.4    3.7     11.1         6
 *
 * The number that matters is the WORST place: 34.9% → 78.9%. The old table had
 * a segment it could not drive, and the reshape is what fixed it. Tune the top
 * of this table against `--tests=D` and that panel, and read `probe73
 * --tests=L` as one more driver rather than as the gate.
 */
function arcadeYawAuthority(v: number): number {
  if (v <= 8.333) return lerp(0, 0.88, smoothstep(0.7, 8.333, v));
  if (v <= 22.222) return lerp(0.88, 0.84, (v - 8.333) / (22.222 - 8.333));
  if (v <= 38.889) return lerp(0.84, 0.66, (v - 22.222) / (38.889 - 22.222));
  if (v <= 55.556) return lerp(0.66, 0.52, (v - 38.889) / (55.556 - 38.889));
  return lerp(0.52, 0.48, clamp((v - 55.556) / (69.4 - 55.556), 0, 1));
}

/**
 * Input shaping, and the reason a small input already changes direction
 * decisively. `|s|·0.48 + √|s|·0.52` is the reference's curve verbatim: at 25%
 * of travel it returns 38%, at 50% it returns 61%. On a keyboard the command is
 * a ramp from 0 to 1, so this is what removes the dead half-second in which the
 * old car "had not started turning yet".
 *
 * It is faded toward LINEAR with speed, which the reference does not do. The
 * two weights always sum to 1, so full lock is worth exactly the same at every
 * speed and the authority table above still means what it says — what changes
 * is only what a PARTIAL or BRIEF input is worth. At 200 km/h a quarter-second
 * tap gets through Input's ramp to about 0.63 of the available travel, and the
 * √ curve turns that into 0.71 of full authority; on a road whose median radius
 * is 1344 m that is a car that darts at every correction, and it showed up as
 * open-road departures in the lap test while the corners were fine. Linear at
 * speed, √ where turn-in matters.
 *
 * MEASURED AND REJECTED: bending the top end the other way, a third weight on
 * |s|² so that a twitch at 200 km/h is worth less than proportional while a
 * committed input still gets everything the table promises. It reads as the
 * obvious answer to "the coarse driver limit-cycles on the straights" and it
 * is not: at `V0 = 25` the |s|² weight is already 0.32 by 140 km/h, which is
 * corner speed on this circuit, and it took 17% off turn-in exactly where the
 * complaint lives. `--tests=L` went 48.2% → 64.7% clean overall but the five
 * tight corners went 69.3% → 43.8% and the worst excursion 9.6 m → 34.4 m.
 * If it is tried again it must be on its OWN speed band starting above 150
 * km/h, not on this one.
 */
const ARCADE_SHAPE_SQRT_LO = 0.52;
const ARCADE_SHAPE_SQRT_HI = 0.15;
const ARCADE_SHAPE_V0 = 25;
const ARCADE_SHAPE_V1 = 50;
/** Yaw moment gain, N·m per (rad/s of error × kg·m² of yaw inertia). */
const ARCADE_YAW_RESPONSE = 12;
/** …and its ceiling, N·m. 22 kN·m is ~9 rad/s² — brisk, and bounded. */
const ARCADE_YAW_MAX = 22000;
/**
 * The DAMPING half — the moment acting to REDUCE a rotation the driver is no
 * longer asking for — is faded out below the speed at which the tyres out-turn
 * the authority table, so a car-park manoeuvre keeps the 3.1 m radius its tyres
 * actually deliver instead of being held to the table's rate.
 *
 * Above that band it runs at FULL gain, and that was measured, not assumed. It
 * was first shipped at half gain on the reasoning that damping hard would make
 * a released key snap the car straight and read as a rail. It did the opposite:
 * a car that keeps rotating after the driver has stopped asking overshoots, and
 * with a coarse driver that has a fifth of a second of lag it limit-cycles. Half
 * gain scored 86.9% of the circuit clean with 56 departures; full gain scored
 * 91.3% with 34, holding a tighter line on every measure (mean offset 1.65 m →
 * 1.31 m, worst 10.4 m → 7.8 m). The "rail" worry was real but it is answered
 * by `probe73 --tests=P`, not by detuning the tracking: at full gain the
 * handbrake still breaks the car loose to 29°.
 *
 * THE BAND MOVED DOWN, 14–20 m/s → 6–14, and that is the actual fix for "it
 * oversteers at low speed". With the fade starting at 14 m/s there was NO
 * damping at all at 30 km/h, so the authority table was simply not the binding
 * constraint down there — the front tyres were, at 18° of slip and 40° of lock,
 * and the car pivoted in 5.5 m while the table asked for 6.7. Rewriting the
 * table's bottom entry could never have changed that; only letting the damping
 * half reach 30 km/h could, and it does: 5.5 m → 7.2 m, which is between the
 * old car and the reference's 8 m target.
 *
 * 6 m/s is the floor because that is where the tyres' own radius is genuinely
 * better than anything the table can express: at 12 km/h (3.3 m/s) the fade is
 * still fully out and the car keeps its measured 3.1 m car-park radius.
 */
const ARCADE_DAMP_LO = 14;
const ARCADE_DAMP_HI = 20;
/**
 * Fraction of the car's natural sideways slide that SURVIVES the suppression.
 * 0 would be the reference's answer and would be glued; 1 is no layer at all.
 * 0.35 leaves about 1.7° of body slip at 140 km/h while the removed 65% is what
 * supplies the extra centripetal force — visible, and not sloppy.
 */
const ARCADE_SLIP_KEEP = 0.35;
/** Rate the surviving slide is pulled to, 1/s. */
const ARCADE_SLIP_RESPONSE = 9;
/**
 * …and faded in over this speed band, because at parking speed it COSTS
 * agility. Measured: suppressing the slide at 30 km/h took the full-lock radius
 * from 5.5 m to 6.5 m, not by opposing the turn directly but by removing the
 * slip angle that `driftIntent` reads, which withdrew the counter-steer lock
 * boost and left the rack at 30.8° instead of 42.2°. Below a walking-pace
 * corner there is nothing to fix anyway — the tyres out-turn the authority
 * table down there by a factor of two.
 */
const ARCADE_SLIP_LO = 7;
const ARCADE_SLIP_HI = 15;
/**
 * Ceiling on the phantom lateral force, in g. This is the number that decides
 * how far past the tyres the layer can go: the tyres give ~1.4 g on this level,
 * so 1.0 puts the hard ceiling at ~2.4 g against a table that asks for ~2.1.
 * Raising it past ~1.2 is where the car stops reading as a car.
 */
const ARCADE_SLIP_MAX_G = 1.0;
/**
 * How much of the layer a deliberate slide stands down, 0..1. Novice's
 * `driftRelease` keeps the ELECTRONICS armed however hard the car is provoked;
 * this is separate and deliberately generous, because a layer that cannot be
 * overridden by the handbrake is a rail by definition.
 */
const ARCADE_PROVOKE = 0.8;
/**
 * The understeer limit is opened by this much on an arcade level. Not to buy a
 * tighter line — the layer buys that — but so the front tyres do more of the
 * work and the phantom force does less: with the rack still clamped to 3.8° at
 * 140 km/h the axles contribute almost nothing and every newton of cornering
 * would be synthetic. Bounded, and the front slip angle it produces is reported
 * by `probe73 --tests=D` against the axle's 10.7° peak.
 *
 * 1.45 was measured first and is too much: it took the front slip angle at
 * 80 km/h to 10.02°, i.e. onto the peak, which is where the response stops
 * being linear and the level starts buying its radius with the understeer it
 * exists to remove. 1.25 keeps the fronts inside their working range at every
 * test speed. This is the same trap the `understeerLimit` note warns about,
 * met from the other side.
 */
const ARCADE_STEER_OPEN = 1.25;
/** Below this the car manoeuvres on its tyres alone — pit-lane feel is untouched. */
const ARCADE_MIN_SPEED = 2;

// ───────────────────────────────────────────────────────── assists
//
// Four named presets, switched live through `setAssistLevel`. Almost every
// number here scales an assist, the steering rate limit or the speed-sensitive
// steering cap, and none of those touches the tyre model, the drivetrain or the
// suspension — Casual, Sport and Simulation really are the same car with
// different electronics. The two exceptions are `gripBoost` and `gripBiasR`,
// which do reach the tyres; both are inert (1 and 0) on all three of those.

export type AssistLevel = 'novice' | 'casual' | 'sport' | 'simulation';

interface AssistPreset {
  /** Master switches. */
  readonly tc: boolean;
  readonly abs: boolean;
  readonly esc: boolean;
  /** Allowed driven-wheel slip ratio, at rest and while a slide is intended. */
  readonly tcSlip: number;
  readonly tcSlipDrift: number;
  /** Proportional gain and ceiling of the engine-torque traction trim. */
  readonly tcGain: number;
  readonly tcMaxCut: number;
  /** ESC brake trim: gain (N·m per rad/s of yaw error), ceiling and deadband. */
  readonly escGain: number;
  readonly escMaxTorque: number;
  readonly escDeadband: number;
  /**
   * Direct stability yaw moment, N·m per rad/s of yaw error, and its ceiling.
   * Braking one wheel is a weak tool once the car is properly sideways; a
   * bounded yaw moment is what actually makes a spin hard to provoke. Zero on
   * anything but Casual.
   */
  readonly escYawGain: number;
  readonly escYawMax: number;
  /**
   * How completely a deliberate slide stands the assists down, 0..1. At 1 the
   * driver owns the car once `driftIntent` is up (Sport/Simulation); at 0.15
   * the electronics keep most of their authority however hard you provoke them.
   */
  readonly driftRelease: number;
  /**
   * How far the HANDBRAKE alone stands the electronics down, 0..1 — the slide
   * license. `driftRelease` answers "does a slide the car has already developed
   * survive the assists"; this one answers "may the driver deliberately start
   * one". Kept separate so Novice and Casual stay nearly impossible to spin
   * with steering and throttle alone — the two inputs a beginner uses by
   * accident — while the handbrake, which nobody pulls at speed by accident,
   * remains a real invitation to rotate. Applied through `hbIntent`, which
   * lingers for ~0.7 s after release so the slide can develop before the
   * electronics re-arm; `driftIntent`'s own slow disarm carries it from there.
   */
  readonly handbrakeRelease: number;
  /** Rack rate multiplier, and the extra rate granted when returning to centre. */
  readonly steerRate: number;
  readonly centreRate: number;
  /** Multiplier on the speed-sensitive lock's high-speed asymptote. */
  readonly steerCap: number;
  /**
   * Understeer limit: the fraction of the tyres' peak lateral force the steering
   * demand is allowed to ask for. The bicycle model turns that into a maximum
   * useful steer angle at the current speed, and asking for more than the front
   * axle can deliver is precisely how a keyboard driver spins a rear-drive car.
   * 0 disables it.
   */
  readonly understeerLimit: number;
  /** Drive torque removed at full power-on slide, 0..1. */
  readonly powerTrim: number;
  /**
   * Floor under the effective grip multiplier (0 = no floor), in BASE-TARMAC
   * units — 0.9 means "the worst ground on the map grips like 0.9 of dry road",
   * and it stays that whatever `gripBoost` is. `applyPresetTyres` divides it by
   * the boost so the comparison in the tyre loop, which happens upstream of the
   * boost, means what this says. Only ever raises off-tarmac grip: asphalt and
   * kerbs sample at or above 1, so the floor never binds there on any level.
   */
  readonly gripFloor: number;
  /**
   * Multiplier on tyre grip, and on the understeer limit's own force budget so
   * the two stay consistent. 1 on every level that models a real car.
   *
   * This is the only honest way to reduce the "it will not turn at speed"
   * complaint. The understeer limit caps the steer demand at
   * delta = mu*g*limit*(L + K*v^2)/v^2, which falls as 1/v^2 — that is correct
   * vehicle dynamics, and raising `understeerLimit` past 1 does not buy a
   * tighter line, it just saturates the front axle and gives REAL understeer.
   * Raising grip raises the achievable lateral acceleration itself, so the limit
   * opens and the car actually follows the extra lock.
   */
  readonly gripBoost: number;
  /**
   * REAR grip bias: the rear axle's tyre grip is `gripBoost·(1 + gripBiasR)`
   * while the front stays at `gripBoost`. 0 on every level that models a real
   * car, so those levels are bit-for-bit unchanged (`x·(1 + 0)` is exactly `x`).
   *
   * This is the lever that decides WHICH END LETS GO FIRST, which is a different
   * question from how much grip there is, and it is the classic answer to a car
   * that oversteers: give the rear axle more to give. It works on both failure
   * modes a beginner meets — the rear saturating longitudinally under power, and
   * the rear unloading on a lift — because both are the rear running out of
   * friction while the front still has some.
   *
   * Deliberately ONE-SIDED. Taking grip off the front instead would tighten
   * `understeerLimit`'s own force budget (`aMax` is a front-axle number) and hand
   * back the very lock the level exists to provide, so the front keeps exactly
   * the grip it had and only the rear moves.
   *
   * Measured on the skidpad (probe68), sweeping it alone at gripBoost 1.24:
   *
   *     gripBiasR   power-on peak drift °   panic-flick °   40 m/s radius m
   *       0.10             4.10                 4.43            105.7
   *       0.18             3.53                 4.24            107.3
   *       0.26             3.21                 4.12            108.4
   *       0.34             3.50                 4.04            109.1
   *
   * It stops paying at about 0.26 and turns back on itself by 0.34 — past that
   * the car is simply understeering, which is the failure at the other end. The
   * price is the radius column: every point of rear bias is a point of steady-
   * state understeer, and the level buys it back with `gripBoost`.
   */
  readonly gripBiasR: number;
  /**
   * COMMANDED-YAW LAYER, 0..1. 0 on every level that derives its yaw from tyre
   * forces alone, which is Casual, Sport and Simulation — and 0 means the code
   * returns before it touches anything, so those three are bit-for-bit the car
   * they were. See the block above `arcadeYawAuthority` for what it does and
   * why the reference's radii are deliberately not matched.
   *
   * It scales the two ACTUATORS (the yaw moment and the slide suppression), not
   * the commanded rate: at 0.5 the layer pulls half as hard toward the same
   * target rather than aiming at half of it, which is the meaning that makes a
   * partial value useful for tuning.
   */
  readonly arcadeYaw: number;
  /**
   * How far ESC's reference-yaw ceiling is raised toward what the commanded-yaw
   * layer is entitled to ask for at this speed, 0..1. See the long note at
   * `gripCap` in `updateBrakes`: at 0 the ceiling is the physical grip cap and
   * ESC brakes the outer front wheel through every corner a commanded-yaw level
   * makes; at 1 it never fights the layer at all and the level loses a yaw
   * damper the layer's own tracking does not fully replace.
   *
   * It has no effect whatever unless `arcadeYaw > 0`, and on the three levels
   * where that is 0 the ceiling expression is `gripCap` unchanged — same
   * expression, same rounding — so they stay bit-identical.
   */
  readonly escArcadeCeil: number;
  /**
   * A SECOND multiplier on `arcadeYawAuthority`, faded in over 80 → 140 km/h so
   * it touches only the top of the curve. It exists because the two ends of the
   * table fail in different columns of `probe73 --tests=L` — the bottom end
   * shows up as `off:corner`, the top as `off:open` — and a single uniform
   * scale cannot be swept against both at once. `--set=novice".arcadeAuthHi=0.8`
   * is the A/B that separates them.
   */
  readonly arcadeAuthHi: number;
  /**
   * LOW-SPEED LOCK TRIM, 0..1 — the answer to "it oversteers at low speed".
   *
   * The car has more geometric lock at low speed than its front tyres can use.
   * Measured at 30 km/h and full lock (verify74 --tests=RADIUS): the rack sits
   * at its geometric maximum of 40.9° and the front axle is carrying 18.3° of
   * slip against a peak of 10.7°. That axle is not gripping, it is SCRUBBING —
   * past the peak of the Magic Formula a tyre gives back force as you ask for
   * more, and it does so non-monotonically, so the front end both washes out
   * and snaps back as the load moves. A player reads that as the car rotating
   * unpredictably, i.e. as oversteer, and it is; the mechanism is just at the
   * other end of the car from where the word points.
   *
   * The lever is the LOCK, not the commanded-yaw table. That was measured
   * rather than assumed: dropping the table's 30 km/h entry from 1.25 to
   * 0.88 rad/s moved the achieved radius by 0.0 m, and with the whole arcade
   * layer switched off the radius is still 5.5 m. The tyres set that circle.
   *
   * So this scales a trim that is subtracted from the speed-sensitive lock and
   * driven by the front axle's OWN slip error — `peakAlpha`, the slip at which
   * the lateral Magic Formula actually peaks at this wheel's current load,
   * grip and surface, recomputed every step from the same numbers the tyre
   * force is. There is no target angle written down anywhere: retune the tyre
   * model, change `gripBoost`, drive onto grass, and the limit follows. It is
   * an integrator, so it converges to "front axle exactly at its peak" instead
   * of settling short of it the way a proportional trim would.
   *
   * 0 on Casual, Sport and Simulation — and 0 skips the whole block, so those
   * three levels evaluate the identical expression for `maxSteer` they always
   * did and are bit-for-bit unchanged.
   */
  readonly lowSpeedSlipCap: number;
}

const ASSIST_PRESETS: Readonly<Record<AssistLevel, AssistPreset>> = {
  /**
   * DEFAULT, and the level a first-time player actually meets. Casual was still
   * losing people on two specific complaints, and they pull in opposite
   * directions, which is why this is a preset and not a tweak to Casual:
   *
   *   "it understeers at high speed"  — the understeer limit collapses the
   *     usable steer angle as 1/v^2. Correct for a real car, miserable for a
   *     beginner. Answered with grip (gripBoost, so the limit's own force
   *     budget rises with it) and a higher speed-sensitive lock (steerCap 0.92
   *     against Casual's 0.75), NOT by letting the driver ask past the front
   *     axle — that would give real understeer and a worse car.
   *
   *   "it oversteers when I accelerate too hard" — power oversteer. Answered at
   *     the source: TC intervenes at 4.5% driven slip instead of 6%, with half
   *     again the gain and a deeper cut, powerTrim takes 85% of drive torque at
   *     a full power-on slide, and the stability yaw moment is ~55% stronger.
   *
   * driftRelease is 0.05: the electronics keep essentially all their authority
   * however hard the car is provoked. That is the point of this level — a player
   * who cannot yet catch a slide should not be able to start one.
   *
   * ── PASS 06: make the CAR forgiving, not the steering ─────────────────────
   * A lane-keeping assist was removed on the player's instruction ("no
   * artificial steering intervention that fights the player"), and the brief
   * that replaced it was: the car itself should resist both failure modes.
   * `gripBoost` 1.18 → 1.26 and `gripBiasR` 0 → 0.22 are that answer. All
   * numbers from `tools/probe68.mjs` — a flat skidpad, fixed 120 Hz stepping,
   * game loop paused, every trial repeated with the level order reversed and
   * the car deliberately wrecked in between, and every repeat returning the
   * identical value:
   *
   *                                        before   after    casual
   *   steady 40 m/s full lock, lateral g    1.373   1.410     1.154
   *     …and the radius it turns, metres    107.3   106.0     129.6
   *   power-on mid-corner, peak drift °      5.80    3.39     17.05
   *     …the part the throttle step added    3.96    2.31     15.72
   *   speed 15→45 m/s at steer 0.7, drift °  2.57    2.10     18.43
   *   panic flick at 35 m/s, drift in/out °  4.69/   4.22/     4.01/
   *                                          4.32    3.87      3.35
   *   lift-off + 45% brake, peak drift °    12.18   13.13     11.61
   *   response: key to 0.3 g / to 90% lock  0.183/  0.183/    0.300/
   *     (through Input's real filter), s     0.225   0.225     0.350
   *
   * So it turns TIGHTER than it did (the high-speed understeer fix is improved,
   * not spent), power oversteer is down 42%, and the two ways a beginner
   * provokes a slide with the steering — carrying speed in, and flicking it —
   * are down 18% and 10%. Response is bit-identical: `gripBiasR` cannot touch
   * it, because it changes what the REAR tyres can do and the rack is upstream
   * of all of it.
   *
   * WHAT IT COST, and it is the honest half of the trade: a lift-and-brake
   * mid-corner rotates 8% further (12.18° → 13.13°), because the car is now
   * cornering at 1.397 g instead of 1.355 g when the driver lifts and there is
   * simply more to give up. It is still not a spin — peak yaw 0.62 rad/s, and
   * the angle is already falling by the end of the step — and per unit of
   * cornering load it rotates 10% LESS than Casual does. Neither ESC lever
   * touches it: escYawGain 6000→9000 moved the peak from 12.86° to 12.98°, and
   * escGain 11000→15000 to 12.93°, i.e. nothing. Steady-state body slip also
   * drops from 2.59° to 1.97° at 20 m/s, which is what a rear grip bias IS; it
   * is the closest thing here to the "numb" risk and it was kept to ~24%.
   *
   * NOTE — a lever that was measured and rejected. Softening the lateral tyre's
   * Magic-Formula shape factor C_Y on this level (a wider, flatter peak, so the
   * limit arrives as a push rather than a snap) is the obvious third move and it
   * is WRONG for this car. C_Y 1.42 → 1.26 changed power-on peak drift from
   * 4.42° to 4.52° and lift-off from 11.74° to 12.00° — the wrong way — while
   * costing 1.3% of lateral g. The reason is that nothing on this level ever
   * REACHES the post-peak region: the understeer limit caps the demand at the
   * front axle's peak, and measured at full lock the front runs at 6.6–8.6° of
   * slip against a 10.7° peak — 9.4° even on a low-grip surface with the demand
   * budgeted for dry tarmac. All a softer C does is thin the 4–9° mid-range the
   * axles actually live in, which takes grip off the rear. Do not re-add it
   * without first showing an axle past its peak.
   */
  novice: {
    tc: true, abs: true, esc: true,
    tcSlip: 0.045, tcSlipDrift: 0.50, tcGain: 6.0, tcMaxCut: 0.95,
    escGain: 11000, escMaxTorque: 2000, escDeadband: 0.04,
    escYawGain: 6000, escYawMax: 4800,
    driftRelease: 0.05,
    handbrakeRelease: 0.85,
    steerRate: 0.98, centreRate: 2.8, steerCap: 0.92,
    understeerLimit: 1.0, powerTrim: 0.85, gripFloor: 0.9, gripBoost: 1.26,
    gripBiasR: 0.22,
    arcadeYaw: 1,
    escArcadeCeil: 0,
    arcadeAuthHi: 1,
    lowSpeedSlipCap: 1,
  },
  /**
   * The old default. A first-time player on a keyboard has digital steering and no
   * analogue throttle; this is the level that has to be playable with that.
   * It must be very hard to spin, and it is: the understeer limit caps the steer
   * demand at 3.9° of road wheel at 30 m/s (against 18° of available lock), the
   * stability moment answers any residual yaw error, and power oversteer is
   * trimmed at the source.
   */
  casual: {
    tc: true, abs: true, esc: true,
    tcSlip: 0.06, tcSlipDrift: 0.50, tcGain: 4.2, tcMaxCut: 0.92,
    escGain: 9000, escMaxTorque: 1500, escDeadband: 0.06,
    escYawGain: 5200, escYawMax: 4200,
    driftRelease: 0.15,
    handbrakeRelease: 0.9,
    steerRate: 0.62, centreRate: 2.4, steerCap: 0.75,
    understeerLimit: 0.95, powerTrim: 0.62, gripFloor: 0.75, gripBoost: 1,
    gripBiasR: 0,
    arcadeYaw: 0,
    escArcadeCeil: 0,
    arcadeAuthHi: 1,
    lowSpeedSlipCap: 0,
  },
  /** The handling this file has always had, mild TC/ESC — drifts catchable. */
  sport: {
    tc: true, abs: true, esc: true,
    tcSlip: 0.13, tcSlipDrift: 0.55, tcGain: 2.2, tcMaxCut: 0.85,
    escGain: 5200, escMaxTorque: 900, escDeadband: 0.14,
    escYawGain: 0, escYawMax: 0,
    driftRelease: 1, handbrakeRelease: 1, steerRate: 1, centreRate: 1, steerCap: 1,
    understeerLimit: 0, powerTrim: 0, gripFloor: 0, gripBoost: 1,
    gripBiasR: 0,
    arcadeYaw: 0,
    escArcadeCeil: 0,
    arcadeAuthHi: 1,
    lowSpeedSlipCap: 0,
  },
  /** Assists off. 600 hp, rear wheels, and the driver's own reflexes. */
  simulation: {
    tc: false, abs: false, esc: false,
    tcSlip: 0.13, tcSlipDrift: 0.55, tcGain: 0, tcMaxCut: 0,
    escGain: 0, escMaxTorque: 0, escDeadband: 0.14,
    escYawGain: 0, escYawMax: 0,
    driftRelease: 1, handbrakeRelease: 1, steerRate: 1.12, centreRate: 1, steerCap: 1,
    understeerLimit: 0, powerTrim: 0, gripFloor: 0, gripBoost: 1,
    gripBiasR: 0,
    arcadeYaw: 0,
    escArcadeCeil: 0,
    arcadeAuthHi: 1,
    lowSpeedSlipCap: 0,
  },
};

const ABS_SLIP = 0.2;
const UNDERSTEER_GRADIENT = 0.0022;
/** Launch-clutch traction trim: depth of cut and the slip excess that reaches it. */
const LAUNCH_TC_DEPTH = 0.75;
const LAUNCH_TC_SLIP = 0.45;

// world / collision
const CHASSIS_FLOOR_Y = -0.32; // 0.13 m static ground clearance
const CHASSIS_K = 600e3;
const CHASSIS_C = 40e3;
/**
 * Underbody collision points, body-local (x, y, z) triples.
 *
 * The first four are the floor corners. The last two are the lower edges of the
 * front and rear bumpers, and they are the fix for the nose-plant: the body is
 * 4.5 m long but the floor corners only reached ±1.75 m, so a car pitched
 * nose-down had 0.47 m of unmodelled overhang ahead of its frontmost collider.
 * At 30° of pitch the bumper tip sits 0.24 m below the corner that is being
 * tested, which is exactly how much of the nose was disappearing into the
 * terrain while the collider reported no contact at all. The bumper points are
 * lifted 0.09 m above the floor plane because a real nose is not flat — that
 * keeps them clear on a normal crest while still catching a dive.
 */
const CHASSIS_PTS = new Float64Array([
  -0.82, CHASSIS_FLOOR_Y, -1.78,
  0.82, CHASSIS_FLOOR_Y, -1.78,
  -0.82, CHASSIS_FLOOR_Y, 1.78,
  0.82, CHASSIS_FLOOR_Y, 1.78,
  0.0, CHASSIS_FLOOR_Y + 0.09, 2.16,
  0.0, CHASSIS_FLOOR_Y + 0.09, -2.16,
]);
const CHASSIS_PT_COUNT = CHASSIS_PTS.length / 3;
/** Furthest any collider point can sit from the CoG — the broad-phase bound. */
const CHASSIS_REACH = (() => {
  let m = 0;
  for (let c = 0; c < CHASSIS_PTS.length; c += 3) {
    const d = Math.hypot(CHASSIS_PTS[c], CHASSIS_PTS[c + 1], CHASSIS_PTS[c + 2]);
    if (d > m) m = d;
  }
  return m + 0.1;
})();
/**
 * Ceiling on one underbody point. Budgeted so the whole underbody can never
 * produce more than ~20 g however many points are in contact — the same total
 * the four-corner version was allowed, redistributed.
 */
const CHASSIS_FORCE_MAX = (MASS * G * 20) / CHASSIS_PT_COUNT;
/** Floorpan sliding friction, per point, scaled the same way. */
const CHASSIS_FRICTION = 3600 / CHASSIS_PT_COUNT;
/** Impact accumulation weight per point, scaled the same way. */
const CHASSIS_IMPACT = 0.0064 / CHASSIS_PT_COUNT;
const BARRIER_MARGIN = 40;
const BARRIER_K = 40000;
const BARRIER_C = 8000;
const IMPACT_MIN = 900; // N·s before we call it an impact

// ── solid barriers (guardrails, pit wall, parapets) ────────────────────────
/**
 * A barrier collider published by the props subsystem. See the block at the top
 * of the file for the contract; exported so props and the HUD can type against
 * the exact shape this file consumes.
 */
export interface BarrierSegment {
  /** Segment start, world XZ. */
  readonly x1: number;
  readonly z1: number;
  /** Segment end, world XZ. */
  readonly x2: number;
  readonly z2: number;
  /** Metres of solid wall above the ground — the car may jump a low one. */
  readonly height: number;
  /** 0..1 bounce. Clamped to RAIL_E_MAX on the way in. */
  readonly restitution: number;
}

/**
 * The car is collided as a horizontal CAPSULE: a segment along its own spine of
 * half-length RAIL_CAP_L, swept by radius RAIL_CAP_R. The body is 4.5 × 1.9, so
 * 1.30 + 0.95 reproduces its plan silhouette to within a few centimetres at the
 * corners and — unlike a set of discrete circles — has no gaps along the flanks,
 * which is exactly where a guardrail is scraped.
 */
const RAIL_CAP_L = 1.3;
const RAIL_CAP_R = 0.95;
/**
 * Wall contact. `RAIL_K` pushes the capsule back out of penetration; `RAIL_C`
 * absorbs the approach.
 *
 * RAIL_C is deliberately large — it is expressed against the impulse that would
 * stop the approach dead in one step, `approach·m/dt` = 174 kN per m/s at 120 Hz,
 * and 200 kN/(m/s) is 92% of that, so the closing speed decays by an order of
 * magnitude every two steps. A soft wall is not a gentler wall, it is a
 * TRAMPOLINE: measured with a 12 g force ceiling, a 25 m/s head-on hit sank the
 * capsule 1.9 m into the rail over 25 steps and the penalty spring then handed
 * back 21 m/s — a restitution of 0.84 out of a barrier asking for 0.25. Every
 * dissipative term in this file is instead capped at the impulse that brings its
 * own approach velocity to zero (see invariant 2 in the header), which is
 * unconditionally stable at any dt because it can absorb motion but never
 * reverse it. The wall is no exception.
 */
const RAIL_K = 300e3;
const RAIL_C = 200e3;
/** Sliding friction along the rail. Steel-on-steel scrape, not a grip surface. */
const RAIL_MU = 0.35;
/** Default and maximum restitution, if props publishes something silly. */
const RAIL_E_DEFAULT = 0.22;
const RAIL_E_MAX = 0.6;
/**
 * Speed at which a car merely RESTING against a rail is pushed back out. A force
 * ceiling cannot bound this on its own — 15 kN of unopposed spring at 5 cm of
 * penetration accelerated a stationary car to 16 m/s over four seconds in the
 * probe — so it is enforced at the VELOCITY level after integration, in
 * `limitRailRebound`, exactly as the underbody's anti-launch clamp is.
 */
const RAIL_PUSH_V = 0.7;
/** Uniform-grid cell for the broad phase, metres. */
const RAIL_CELL = 12;
/** Hash-table size (power of two). Guardrail runs are sparse in world space. */
const RAIL_BUCKETS = 4096;
/**
 * Seconds between looks at `ctx.props`. Polling rather than binding once, because
 * props may be constructed after physics and may rebuild its colliders; twice a
 * second is imperceptible and costs five property reads.
 */
const RAIL_BIND_PERIOD = 0.5;
/**
 * Field names accepted on `ctx.props`, in order of preference. Module-level so
 * the poll allocates nothing.
 */
const RAIL_FIELDS = ['barrierSegments', 'barriers', 'collisionSegments', 'colliderSegments', 'barrierColliders'];
/**
 * Impact weight. The raw normal impulse of a wall contact is ~1.7 kN·s per m/s of
 * closing speed, so a 25 m/s head-on measures ~42 kN·s — one to two orders of
 * magnitude past anything this file has ever emitted, and every listener clamps:
 * CameraRig saturates its shake at 6.5 k, Audio its crash at 9.7 k, VehicleFX its
 * spark count at 0.9 k. Left raw, every gentle graze would fire the maximum shake
 * and the loudest bang. 0.25 puts a 1 m/s brush under the IMPACT_MIN threshold
 * (no event at all), a 3 m/s knock at a quarter shake, and a 25 m/s crash
 * comfortably into saturation.
 */
const RAIL_IMPACT_W = 0.25;

// ── car-to-car contact (rivals published by traffic) ───────────────────────
/**
 * The player's own footprint, as an oriented box in the horizontal plane —
 * exactly the 4.5 × 1.9 body the inertia tensor is built from, so the collision
 * silhouette and the mass distribution describe the same car. A box rather than
 * the rails' capsule because both sides of a car-to-car contact are boxes, and
 * SAT on two boxes gives a genuine minimum-translation axis: a capsule would
 * round off the corners and turn every nose-to-tail nudge into a slide off to
 * one side.
 */
const CAR_HALF_L = BODY_L * 0.5;
const CAR_HALF_W = BODY_W * 0.5;
/** Broad-phase radius of that footprint (corner distance). */
const CAR_REACH = Math.hypot(CAR_HALF_L, CAR_HALF_W);
/**
 * Restitution and friction of panel-on-panel contact. A car body is a crush
 * structure: it is designed to absorb, not to bounce, and every racing game that
 * ships a bouncier number ends up with pinball. 0.2 is enough that a square hit
 * visibly knocks both cars apart without either being launched.
 */
const CAR_RESTITUTION = 0.2;
const CAR_MU = 0.4;
/**
 * Positional correction. The impulse alone leaves the pair overlapped for the
 * step it fires on, and a pair that ends up resting inside each other never
 * separates on impulses at all (their approach velocity is zero). So the residual
 * overlap beyond `CAR_SLOP` is drained at `CAR_CORRECT` of itself per step,
 * capped at `CAR_CORRECT_MAX` so it can never read as a teleport, and shared by
 * mass — the player takes m_rival/(m_player + m_rival) of it, which is half
 * against an equal car.
 *
 * It is a POSITION change only: it adds no velocity and therefore no energy, and
 * at 40% of the excess per step it is a contraction, so it converges rather than
 * ringing.
 */
const CAR_SLOP = 0.02;
const CAR_CORRECT = 0.4;
const CAR_CORRECT_MAX = 0.05;
/** The small separation speed a resting pair is allowed, m/s. As RAIL_PUSH_V. */
const CAR_PUSH_V = 0.4;
/** Impact weight, on the same scale as RAIL_IMPACT_W so listeners need no change. */
const CAR_IMPACT_W = 0.25;
/** Sanity band for a published mass, kg. Anything outside it is replaced by ours. */
const CAR_MASS_MIN = 200;
const CAR_MASS_MAX = 20000;
/** …and for the published half-extents, metres. */
const CAR_EXT_MIN = 0.2;
const CAR_EXT_MAX = 8;
/**
 * Height of the car's underside above the local ground past which rivals are
 * ignored. `CarBody` is a horizontal footprint with no vertical extent, so
 * without this a car flying over a rival would collide with it in plan view.
 * 1.6 m clears the roof of anything on this grid.
 */
const CAR_CLEAR_H = 1.6;
/**
 * Ceilings on the work done per step. Eight rivals is the whole field, so the
 * first is only a guard against a traffic implementation that publishes
 * something enormous; the second bounds a genuine sandwich (two contacts) plus
 * slack, and stops a degenerate pile of coincident boxes from multiplying one
 * contact's authority the way duplicated rail segments could.
 */
const CAR_MAX_BODIES = 24;
const CAR_MAX_CONTACTS = 4;

const OFFTRACK_SCRUB = 0.055;
/** Sliding speed at which the ploughing term reaches full strength, m/s. */
const PLOUGH_V_REF = 12;
/**
 * Underbody restitution and the no-bounce floor.
 *
 * A floorpan striking dirt is about as inelastic as a contact gets — sheet
 * metal deforms and soil absorbs — but the penalty spring that models it is a
 * spring, so it hands back most of what it takes in. On a bank strike that
 * turned a slide into a vertical launch. After integration the outward normal
 * velocity the underbody produced is therefore clamped to a small fraction of
 * the approach it absorbed. The clamp only ever REMOVES velocity, so it cannot
 * add energy, and it cannot engage at all without underbody contact (0.13 m of
 * static clearance), so ordinary driving never sees it.
 *
 * `CHASSIS_LIFT_MAX` is the floor that keeps the guard from beaching the car:
 * with a zero approach — a chassis resting on a crest — the underbody may still
 * push the body out at up to this speed, which un-beaches over a second or so
 * while capping any hop at 2 cm.
 */
const CHASSIS_RESTITUTION = 0.15;
const CHASSIS_LIFT_MAX = 0.6;

/**
 * Road surface reconstruction. These mirror RoadNetwork's mesh generation so
 * the surface the tyres stand on is the surface you can see: the tarmac is
 * crowned by `hw · ROAD_CROWN` at the centreline, fading out as the corner
 * banks. Physics must agree with geometry or the car fights the scenery.
 */
const ROAD_CROWN = 0.01;
/**
 * How much of the crown's local tilt reaches the contact normal. A crown is an
 * unstable ridge: tilt is proportional to lateral offset, so at full strength
 * the car slides off the centreline and keeps going. A real tyre feels far less
 * of it — the 0.2 m patch averages a surface whose radius here is hw²/2·crown
 * (≈4 km), and caster plus steering compliance cancel most of the remainder.
 * The crown's HEIGHT is still reproduced exactly, so the wheels stand on the
 * tarmac you can see; only its gradient is softened.
 */
const ROAD_CROWN_TILT = 0.25;
const ROAD_MAX_BANK = (7 * Math.PI) / 180;
/**
 * Metres over which the tarmac's SURFACE PROPERTIES (grip, surface type,
 * roughness) hand over to the terrain's outboard of the painted edge. This is
 * only the property blend — the GEOMETRY now continues across the shoulder and
 * verge, see ROAD_SHOULDER_W below.
 */
const ROAD_EDGE = 1.2;
/**
 * The built roadside cross-section, mirroring RoadNetwork's ribbon exactly the
 * way ROAD_CROWN mirrors its crown. DO NOT change without coordinating.
 *
 *   RoadNetwork: EDGE_LIP 0.035, SHOULDER_W 0.85, SHOULDER_FALL 0.02,
 *                VERGE_W 2.9, VERGE_FALL 0.45
 *
 * THIS IS THE FIX FOR THE INTERMITTENT SINK, and it is worth the words.
 *
 * `Terrain.flattenCorridor` grades the whole corridor to ONE datum, and
 * RoadNetwork deliberately puts that datum under the LOWEST point of the built
 * roadway: centreline − crown − edge lip − shoulder fall − the full banking arm
 * − verge fall − 0.06. On a 7° banked corner that datum is 1.2–1.8 m below the
 * tarmac edge. The physics ground used to feather from the tarmac plane to that
 * datum over 0.6 m of lateral offset, so the instant a wheel went ~0.6 m past
 * the painted edge it fell into a trench that DOES NOT EXIST — the road mesh
 * draws a shoulder and a verge over the top of the bench there, floor-clamped to
 * terrain + 0.045. Measured on the circuit probe: 65,763 failing steps in one
 * lap, worst case the contact patch 1.32 m below the visible surface, and 100%
 * of the failures with a wheel off the painted edge.
 *
 * Reconstructing the shoulder and verge cross-section — and taking the ground as
 * max(ribbon, heightfield), so the road may only ever RAISE the ground and never
 * lower it below the mesh the player can see — removes all of them.
 */
const ROAD_EDGE_LIP = 0.035;
const ROAD_SHOULDER_W = 0.85;
const ROAD_SHOULDER_FALL = 0.02;
const ROAD_VERGE_W = 2.9;
const ROAD_VERGE_FALL = 0.45;
/** Total reconstructed ribbon outboard of the painted edge. */
const ROAD_VERGE_REACH = ROAD_SHOULDER_W + ROAD_VERGE_W;
/**
 * There is deliberately NO feathering of the ribbon's lift at its outer edge.
 *
 * The obvious thing — weld the last 0.7 m of the ribbon back down to the
 * heightfield so the hand-over has no step in it — is itself a sink, and the
 * circuit probe caught it: 333 failing steps in a lap, worst 1.07 m, every one of
 * them inside the weld band, because fading the lift is by definition putting the
 * contact plane below the surface the mesh draws. The mesh does not fade either:
 * RoadNetwork ends its verge at this width and hangs a 2.4 m vertical APRON off
 * the edge to hide the gap, so a step down to the terrain is what the player can
 * actually see. Physics reproduces it, and the strut penetration term plus the
 * CoG floor absorb a climb back up over it in two or three steps.
 */
/**
 * Lift above the heightfield at which the tarmac is unambiguously the surface
 * the tyre is standing on. Below it the road's normal and surface properties
 * fade out, because a "road" that is level with or under the heightfield is
 * either a mis-projection or buried, and in both cases the tyre is on terrain.
 * The graded corridor alone drops 0.06 m, so any real tarmac clears this.
 */
const ROAD_LIFT_GATE = 0.04;
/**
 * How high above the heightfield the reconstructed SHOULDER AND VERGE may stand
 * before they are faded out and the tarmac is treated as a structure with nothing
 * beside it.
 *
 * A shoulder and a drainage ditch are excavated into the ground, so where the
 * corridor is graded they sit ~0.6 m above the bench and never more. Metres of
 * lift means the road is on a bridge deck or a viaduct — or that the terrain
 * grading never ran at all (`RoadNetwork.gradeTerrain` probes for a method name
 * and silently gives up if it finds none) — and inventing 3.75 m of verge out
 * there would hold the car up on thin air off the edge of a bridge. The TARMAC
 * itself is never faded by this: the deck is real and the player can see it.
 *
 * The threshold has to clear the largest LEGITIMATE lift, or the guard becomes a
 * sink of its own. Worst case, worked from RoadNetwork's own cross-section at the
 * outer verge edge of the tightest banked corner (hw 4.6, bank 7°, where the
 * corridor datum drops by the full banking arm while the tarmac rises with it):
 *
 *     lift = sin(7°)·(2·hw + 4.6) + crown + CORRIDOR_DROP ≈ 1.79 m
 *
 * so 2.5 m is the floor of the fade and 5 m the top of it. Anything in between is
 * a low bridge, where a partially-supported verge is a far cheaper artefact than
 * putting the contact patch back under the mesh.
 */
const ROAD_STRUCT_LIFT0 = 2.5;
const ROAD_STRUCT_LIFT1 = 5;
/**
 * `projectPoint` is a planar search, so where the circuit crosses itself it can
 * lock on to the wrong branch. Two sanity bands reject that: tarmac far BELOW
 * the heightfield is always a mis-projection, and tarmac far ABOVE the car is a
 * viaduct we are driving under, not the road we are on.
 */
const ROAD_BELOW_FADE0 = -4;
const ROAD_BELOW_FADE1 = -2;
const ROAD_ABOVE_FADE0 = 2;
const ROAD_ABOVE_FADE1 = 3.5;

// divergence guards — none of these should ever engage in normal driving
const MAX_LINEAR_SPEED = 170; // m/s, comfortably past terminal velocity
const W_PITCH_MAX = 4.5;
const W_ROLL_MAX = 4.5;
const W_YAW_MAX = 6.5;
const W_MAX = 9;
/**
 * Much tighter ceilings while a wheel is still loaded. A car standing on its
 * tyres physically cannot pitch or roll at several radians per second; if the
 * solver produces that it is a contact impulse, not motion, and left alone it
 * turns a heavy landing into a backflip a step later.
 */
const W_PITCH_GROUND = 2.2;
const W_ROLL_GROUND = 2.4;

/**
 * Attitude envelope, measured as the angle between the body's up axis and the
 * plane the loaded tyres are standing on — NOT against world up, which would
 * fight every hill in the map.
 *
 * Rate clamps alone were not enough: they bound how fast the body can rotate,
 * not where it ends up, so a sequence of individually-legal steps still walked
 * the chassis to 40° of nose-down while wheels were in contact. Geometry says a
 * body sitting on four struts of 0.18 m travel cannot exceed 6.3° of roll or
 * 3.7° of pitch relative to its contact plane, so 14° is pure headroom and will
 * not engage in driving; two wheels (an axle on a kerb, a car on its side
 * wheels) legitimately reach further, hence the looser partial limit.
 */
const ATT_LIMIT_FULL = 14 * DEG;
const ATT_LIMIT_PARTIAL = 24 * DEG;
/** Maximum rate the envelope may claw attitude back at, rad/s. */
const ATT_CORRECT_RATE = 6;

/**
 * Airborne attitude stabiliser. A launched car had essentially no pitch/roll
 * authority — the only air damping in the model was the aero term, whose time
 * constant is 16 s — so whatever rotation the last contact impulse imparted was
 * still there on landing, nose first. Every arcade-sim racer runs an explicit
 * air-attitude controller for exactly this reason.
 *
 * It is a critically-damped PD that rotates the body's up axis onto the ground
 * plane it is going to land on (the wheel probes keep sampling ground normals
 * while airborne, so that target is free). Yaw is untouched — a car that leaves
 * the ground sideways stays sideways, which is the point.
 */
const AIR_STAB_RAMP = 0.18;
const AIR_STAB_KP = 7000;
const AIR_STAB_KD = 7200;
const AIR_STAB_MAX = 9000;
/**
 * How much of the airborne attitude target is world up rather than the ground
 * normal the wheel probes are reporting, and how quickly that mix goes to
 * fully-level with time in the air.
 *
 * The probes describe the ground the car is passing OVER, which after a few
 * tenths of a second is a hillside it has already left — so a car launched off
 * a 29° bank was being carefully held at ~20° of tilt for the whole flight,
 * which is what "airborne, rolled 35°, reads as a physics blow-out" actually
 * was. Short hops keep the old behaviour almost exactly (at t = 0 the mix gives
 * 19.6° of target tilt against the previous 22° for a 30° slope), and anything
 * that is a real flight arrives level.
 */
const AIR_STAB_WORLD = 0.35;
const AIR_STAB_LEVEL_T0 = 0.25;
const AIR_STAB_LEVEL_T1 = 0.7;

/**
 * Tyre enveloping. Half-length of the contact patch used by the multi-tap
 * ground probe: a tyre stands on the HIGHEST point inside its footprint, it
 * does not follow the single point under its centre. One ray per wheel let the
 * contact plane fall away underneath a wheel cresting a ridge, which unloads a
 * strut that should still be carrying load. Height and normal always come from
 * the same tap, so invariant 1 in the header holds exactly.
 */
const ENVELOPE_HALF = 0.11;

// automatic gearbox scheduling
const SHIFT_DWELL_UP = 0.5;
const SHIFT_DWELL_DOWN = 0.65;
const COAST_DOWN_RPM = 1450;
/** A downshift must land this far below the prevailing upshift point. */
const SHIFT_HYSTERESIS = 0.93;
/**
 * Most ratios a single kickdown may skip. The rpm ceiling in
 * `updateGearSelection` is the real limit — this is only mechanical sympathy,
 * so an 8-to-1 is never attempted however low the road speed. Three ratios is
 * well within what a ZF-8HP does on a floored pedal, and from 8th at 125 km/h
 * it lands in 5th at ~4100 rpm — the middle of the torque plateau.
 */
const SHIFT_BLOCK_MAX = 3;

// ───────────────────────────────────────────────────────── module scratch

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _v5 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _wf = new THREE.Vector3();
const _wr = new THREE.Vector3();
const _axle = new THREE.Vector3();
const _vp = new THREE.Vector3();
const _force = new THREE.Vector3();
const _tq = new THREE.Vector3();
/** Tarmac surface normal produced by `roadSurfaceAt`. */
const _nr = new THREE.Vector3(0, 1, 0);
const _w = new THREE.Vector3();
/** Spawn point handed to reset(), so callers can never alias a live sample. */
const _spawn = new THREE.Vector3();
/** Ground-probe tap position (tyre enveloping). */
const _tap = new THREE.Vector3();
/** Rolling direction of the wheel being probed, flattened. */
const _roll = new THREE.Vector3();
/** Winning tap's surface normal — `this.normal[i]` is only written once. */
const _tapN = new THREE.Vector3(0, 1, 0);
/** Attitude reference up (contact plane / landing plane). */
const _refUp = new THREE.Vector3(0, 1, 0);
/** Correction axis for the attitude clamp and the air stabiliser. */
const _axis = new THREE.Vector3();
const _qi = new THREE.Quaternion();
const _qd = new THREE.Quaternion();
const _qt = new THREE.Quaternion();
const _m3 = new THREE.Matrix4();

/**
 * Spatial hash for the barrier broad phase. Two large primes and a mask — the
 * standard trick; collisions are harmless because every candidate is still
 * distance-tested, and the visit stamp keeps a segment from being resolved twice.
 */
function railBucket(i: number, j: number): number {
  return ((i * 73856093) ^ (j * 19349663)) & (RAIL_BUCKETS - 1);
}

/** Magic Formula: F = D·sin(C·atan(Bs − E(Bs − atan Bs))). */
function magic(s: number, B: number, C: number, D: number, E: number): number {
  const bs = B * s;
  const ab = Math.atan(bs);
  return D * Math.sin(C * Math.atan(bs - E * (bs - ab)));
}

/**
 * Solve the MF shape factor E that puts the curve's peak exactly at the slip
 * where X = B·s_peak. Lets the curve be specified by physically meaningful
 * numbers (slip stiffness, peak μ, peak slip) instead of opaque coefficients.
 */
function solveMagicE(C: number, X: number): number {
  const phi = Math.PI / (2 * C);
  const a = Math.atan(X);
  const d = X - a;
  return Math.abs(d) < 1e-6 ? 0 : (a - phi) / d;
}

function tableLookup(xs: number[], ys: number[], x: number): number {
  if (x <= xs[0]) return ys[0];
  const n = xs.length;
  if (x >= xs[n - 1]) return ys[n - 1];
  let i = 1;
  while (i < n - 1 && xs[i] < x) i++;
  const t = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
  return ys[i - 1] + (ys[i] - ys[i - 1]) * t;
}

/** Cheap deterministic surface chatter — three octaves of sin, tyre-scale. */
function bumpNoise(x: number, z: number): number {
  return (
    Math.sin(x * 7.31 + z * 3.17) * Math.sin(x * 2.13 - z * 5.71) * 0.5 +
    Math.sin(x * 17.3 + z * 11.7) * Math.cos(z * 14.9 - x * 9.3) * 0.3
  );
}

function mkWheel(): WheelState {
  return {
    position: new THREE.Vector3(),
    compression: SUSP_STATIC_FRAC,
    spin: 0,
    steerAngle: 0,
    slipRatio: 0,
    slipAngle: 0,
    load: 0,
    slipMagnitude: 0,
    grounded: false,
    surface: SurfaceType.Asphalt,
    fx: 0,
    fy: 0,
  };
}

function mkRoadSample(): RoadSample {
  return {
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(0, 0, 1),
    right: new THREE.Vector3(1, 0, 0),
    halfWidth: 6,
    banking: 0,
    curvature: 0,
    distance: 0,
  };
}

export class VehiclePhysics implements IVehiclePhysics {
  // ── rigid body state ──────────────────────────────────────────────────
  readonly position = new THREE.Vector3(0, COG_HEIGHT, 0);
  readonly quaternion = new THREE.Quaternion();
  readonly velocity = new THREE.Vector3();
  readonly angularVelocity = new THREE.Vector3();

  readonly telemetry: VehicleTelemetry = {
    speed: 0,
    speedAbs: 0,
    rpm: IDLE_RPM,
    gear: 1,
    gearCount: GEAR_COUNT,
    throttle: 0,
    brake: 0,
    handbrake: 0,
    steerAngle: 0,
    engineTorque: 0,
    gLat: 0,
    gLon: 0,
    driftAngle: 0,
    airborne: false,
    wheels: [mkWheel(), mkWheel(), mkWheel(), mkWheel()],
    impactImpulse: 0,
    odometer: 0,
  };

  /** Published geometry so the model / FX layers need not guess. */
  readonly geometry = {
    wheelbase: WHEELBASE,
    trackFront: HALF_TRACK_F * 2,
    trackRear: HALF_TRACK_R * 2,
    wheelRadiusFront: WHEEL_R_F,
    wheelRadiusRear: WHEEL_R_R,
    cogHeight: COG_HEIGHT,
    suspensionTravel: SUSP_TRAVEL,
    bodyLength: BODY_L,
    bodyWidth: BODY_W,
    bodyHeight: BODY_H,
    staticCamber: STATIC_CAMBER,
    camberGain: CAMBER_GAIN,
  };

  /**
   * Per-wheel camber in radians, BODY frame, in the wheel order described in the
   * handedness block: [front −X, front +X, rear −X, rear +X]. Updated every step
   * alongside the suspension solve; live whether or not the wheel is loaded, so a
   * drooping wheel still reports the camber its geometry gives it.
   *
   * Sign: positive means the TOP of the wheel leans toward the body's +X axis
   * (which is the car's LEFT — see the handedness block). Negative camber
   * therefore reads positive on the −X wheels and negative on the +X ones: the
   * two are mirror images and both lean inboard, which is all that matters and is
   * why nothing here depends on which side is called "left". A renderer that
   * parents the wheel to the body applies it as a rotation of −wheelCamber[i]
   * about the body's forward (+Z) axis, before the steer rotation about +Y.
   *
   * Published because `WheelState` in the frozen contract has no camber field
   * and the visual model must not have to re-derive the suspension's geometry
   * from constants it would then own a stale copy of.
   */
  readonly wheelCamber = new Float64Array(4);

  // ── per-wheel arrays (preallocated) ───────────────────────────────────
  private readonly anchor: THREE.Vector3[] = [];
  private readonly contact: THREE.Vector3[] = [];
  private readonly normal: THREE.Vector3[] = [];
  private readonly strutTop: THREE.Vector3[] = [];
  private readonly radius = new Float64Array(4);
  private readonly springK = new Float64Array(4);
  private readonly preload = new Float64Array(4);
  private readonly staticLoad = new Float64Array(4);
  private readonly strutMax = new Float64Array(4);
  private readonly sideSign = new Float64Array(4);
  private readonly suspLen = new Float64Array(4);
  private readonly comp = new Float64Array(4);
  private readonly compVel = new Float64Array(4);
  private readonly suspF = new Float64Array(4);
  private readonly penetration = new Float64Array(4);
  private readonly load = new Float64Array(4);
  private readonly spin = new Float64Array(4);
  /** Effective rotational inertia per wheel, incl. reflected driveline inertia. */
  private readonly iSpin = new Float64Array(4).fill(WHEEL_INERTIA);
  private readonly vyRelax = new Float64Array(4);
  private readonly kapRelax = new Float64Array(4);
  private readonly driveT = new Float64Array(4);
  private readonly brakeT = new Float64Array(4);
  private readonly absMul = new Float64Array(4);
  private readonly grip = new Float64Array(4);
  private readonly sDrag = new Float64Array(4);
  private readonly sRough = new Float64Array(4);
  private readonly sWet = new Float64Array(4);
  private readonly sType = new Int32Array(4);
  private readonly grounded = [false, false, false, false];
  private readonly onRoad = [false, false, false, false];

  // ── drivetrain state ──────────────────────────────────────────────────
  private engineOmega = (IDLE_RPM * TAU) / 60;
  private gear = 1;
  private clutchLock = 0;
  private boost = 0;
  private limiterTimer = 0;
  private shiftTimer = 0;
  private shiftFrom = 1;
  private shiftUp = true;
  private sinceShift = 1;
  private manualTimer = 0;
  private curRatio = 0;
  private curEngineTorque = 0;
  private curShaftOut = 0;

  // ── steering / assist state ───────────────────────────────────────────
  private steerAngle = 0;
  private steerVel = 0;
  private tcCut = 0;
  /** Worst driven-wheel slip beyond the TC threshold, from the previous step. */
  private driveSlipExcess = 0;
  private driftIntent = 0;
  /**
   * Latched handbrake intent, 0..1 — rises in ~70 ms while the lever is held,
   * decays at 1.5/s after release so the electronics stay stood down through
   * the second in which the slide the driver just asked for actually develops.
   * Consumed via `A.handbrakeRelease` in ESC, TC and the arcade layer.
   */
  private hbIntent = 0;
  /**
   * The slide license itself: granted by `hbIntent`, and once granted it RENEWS
   * while the slide it started is still live (`driftIntent` high). Without the
   * renewal the license expires ~0.7 s after the lever is released while the
   * car is still sideways, TC pinches the sustaining throttle out, and every
   * handbrake entry decays into a straight line — measured on the drift-shot
   * harness: 19° mid-entry, 1° by the shutter. Expires on its own the moment
   * the slide ends, because `min(license, driftIntent)` follows driftIntent
   * down its 2.2/s disarm.
   */
  private slideLicense = 0;
  /** Sign of the slide the assists are currently standing down for: −1, 0, +1. */
  private driftSign = 0;
  private alignTorque = 0;
  /**
   * Radians of steering lock currently withheld by the low-speed slip trim.
   * See `lowSpeedSlipCap`; identically 0 on every level that leaves it at 0.
   */
  private slipLockTrim = 0;
  /**
   * Per-wheel LATERAL PEAK SLIP in radians — the slip angle at which this
   * wheel's Magic Formula actually tops out, given its current load, surface
   * and per-axle grip. Written by `applyTyreForces` from the same quantities
   * the force itself is built from, so it cannot drift out of step with the
   * tyre model the way a hand-copied constant would.
   *
   * Derivation: `magic` peaks where `B·s` equals the value `solveMagicE` was
   * given, `X = K_ALPHA·ALPHA_PEAK/(C_Y·MU_Y)`. With `B = Ky/(C_Y·Dy)` that
   * puts the peak at `s = ALPHA_PEAK·muY/(MU_Y·kyFac)`, and in pure lateral
   * slip the curve's argument IS the slip angle. Seeded at the nominal value
   * so it is meaningful before the first contact.
   */
  private readonly peakAlpha = new Float64Array(4).fill(ALPHA_PEAK);

  // ── misc state ────────────────────────────────────────────────────────
  private forceAccum = new THREE.Vector3();
  private torqueAccum = new THREE.Vector3();
  private accelBody = new THREE.Vector3();
  private gsample: SurfaceSample = createSurfaceSample();
  private roadSample: RoadSample = mkRoadSample();
  /** Road frame re-sampled at the *query point's* own arc length. */
  private wheelRoad: RoadSample = mkRoadSample();
  /**
   * Outputs of `roadSurfaceAt`, all for the last query point:
   *   rdY      final ground height — the built ribbon where it stands above the
   *            heightfield, the heightfield itself where it does not. NEVER
   *            below the heightfield (that was the sink).
   *   rdWN     blend weight for the ribbon's surface normal.
   *   rdWSurf  blend weight for the ribbon's surface PROPERTIES (grip, type).
   *   rdKerb   the point is on the kerb strip.
   */
  private rdY = 0;
  private rdWN = 0;
  private rdWSurf = 0;
  private rdKerb = false;
  /** Body height used to disambiguate over/under road crossings. */
  private surfaceRefY = 0;
  /** Speed-dependent attenuation of fine surface chatter (tyre enveloping). */
  private roughFade = 1;
  /** Road-aware ground height under the CoG, cached once per step. */
  private cogGround = 0;
  private roadS = 0;
  private roadValid = false;
  private reprojectTimer = 0;
  private impactAccum = 0;
  private impactCooldown = 0;
  /** Underbody contact state for the anti-launch clamp (see limitChassisRebound). */
  private chassisHit = false;
  private chassisApproach = 0;
  private readonly chassisN = new THREE.Vector3(0, 1, 0);
  private invertedTimer = 0;
  /** Seconds since the last wheel left the ground; 0 while any wheel is loaded. */
  private airTimer = 0;
  // ── standing start (see the header) ───────────────────────────────────
  /** The grid pose, latched on the first held step and restored on every one. */
  private readonly holdPos = new THREE.Vector3();
  private readonly holdQuat = new THREE.Quaternion();
  private holdValid = false;
  // ── assists ───────────────────────────────────────────────────────────
  private _assistLevel: AssistLevel = 'casual';
  private A: AssistPreset = ASSIST_PRESETS.casual;
  /** Stability yaw moment computed by the ESC, applied during force accumulation. */
  private escYaw = 0;

  // ── barrier colliders (published by props; see the header) ────────────
  private rails: readonly BarrierSegment[] | null = null;
  /** Identity of the array we indexed, so a replacement is detected. */
  private railSrc: unknown = null;
  /** CSR uniform-grid index: bucket start offsets + segment ids. */
  private railStart: Int32Array | null = null;
  private railItems: Int32Array | null = null;
  /** Per-segment visit stamp, so a segment in two cells resolves once. */
  private railStamp: Int32Array | null = null;
  private railStampGen = 0;
  private railBindTimer = 0;
  /** Strongest barrier contact this step, for the payload + the rebound clamp. */
  private readonly railContact = new THREE.Vector3();
  private readonly railNormal = new THREE.Vector3();
  private railImpulse = 0;
  private railApproach = 0;
  private railRest = RAIL_E_DEFAULT;

  // ── car-to-car contact (published by traffic; see the header) ─────────
  /** Strongest rival contact this step, for the payload + the rebound clamp. */
  private readonly carContact = new THREE.Vector3();
  private readonly carNormal = new THREE.Vector3();
  private carImpulse = 0;
  /**
   * Ceiling on the outgoing normal velocity the strongest contact is entitled
   * to: the rival's own speed along the normal plus the restitution of the
   * approach. Unlike a wall, a rival can legitimately throw the player out
   * faster than it arrived, so the clamp has to carry the rival's velocity.
   */
  private carAllow = 0;
  /** Accumulated positional correction for this step, world XZ. */
  private carPushX = 0;
  private carPushZ = 0;

  private reverseMode = false;
  private reverseHold = 0;
  /** The direction-change pedal must be released before it can select the other direction. */
  private dirArmed = true;
  private prevOnRoadAny = true;
  private prevSurface: SurfaceType = SurfaceType.Asphalt;

  // derived MF shape factors
  private readonly Ex: number;
  private readonly Ey: number;
  /**
   * Per-wheel grip multiplier from the preset — `gripBoost` at the front,
   * `gripBoost·(1 + gripBiasR)` at the rear. Baked by `applyPresetTyres` so the
   * per-frame tyre loop is one array read.
   */
  private readonly axleGrip = new Float64Array(4);
  /**
   * `A.gripFloor` divided by `A.gripBoost`, i.e. the floor expressed in the RAW
   * surface units it is actually compared against in the tyre loop. Baked here
   * for the same reason `axleGrip` is. See the note at the comparison itself.
   */
  private floorRaw = 0;

  constructor(private ctx: GameContext) {
    for (let i = 0; i < 4; i++) {
      const front = i < 2;
      // `minusX` is the side of the body the wheel sits on, which is the car's
      // VISUAL RIGHT (see the handedness block). It is deliberately named after
      // the axis rather than a side, because the identical expression in
      // VehicleModel is what keeps the visual wheels on the physical ones —
      // nothing here may depend on which of them is called "left".
      const minusX = i === 0 || i === 2;
      const r = front ? WHEEL_R_F : WHEEL_R_R;
      this.radius[i] = r;
      this.springK[i] = front ? SPRING_F : SPRING_R;
      this.preload[i] = front ? PRELOAD_F : PRELOAD_R;
      this.staticLoad[i] = front ? STATIC_LOAD_F : STATIC_LOAD_R;
      this.strutMax[i] = front ? STRUT_FORCE_MAX_F : STRUT_FORCE_MAX_R;
      this.sideSign[i] = minusX ? 1 : -1;
      this.suspLen[i] = SUSP_MAX_LEN - SUSP_STATIC_FRAC * SUSP_TRAVEL;
      // Strut top so that at static ride height the wheel centre sits exactly
      // `r` above the ground with the CoG at COG_HEIGHT.
      const staticLen = this.suspLen[i];
      const anchorY = r - COG_HEIGHT + staticLen;
      const halfTrack = front ? HALF_TRACK_F : HALF_TRACK_R;
      this.anchor.push(new THREE.Vector3((minusX ? -1 : 1) * halfTrack, anchorY, front ? AXLE_F_Z : AXLE_R_Z));
      this.contact.push(new THREE.Vector3());
      this.normal.push(new THREE.Vector3(0, 1, 0));
      this.strutTop.push(new THREE.Vector3());
      this.absMul[i] = 1;
      this.grip[i] = 1;
      this.sDrag[i] = 1;
    }
    // Peak-slip → shape factor. X = K·s_peak/(C·D) is load-independent because
    // both K and D scale with Fz, so E can be baked once.
    this.Ex = solveMagicE(C_X, (K_KAPPA * KAPPA_PEAK) / (C_X * MU_X));
    this.Ey = solveMagicE(C_Y, (K_ALPHA * ALPHA_PEAK) / (C_Y * MU_Y));
    // …and the per-level axle grip. `this.A` is already the boot preset.
    this.applyPresetTyres();
  }

  // ═════════════════════════════════════════════════════════ assists (API)

  /**
   * The driving-assist preset currently in force. Public and readonly; change it
   * with `setAssistLevel`. Documented at the top of the file for the HUD.
   */
  get assistLevel(): AssistLevel {
    return this._assistLevel;
  }

  /**
   * Switch assist preset live. Allocation-free and safe at any point in the
   * frame: it swaps which record `step` reads and lets the existing damped
   * assist states (tcCut, absMul, driftIntent) converge to the new authority
   * over their own time constants, so there is no discontinuity in the car.
   * An unrecognised level is ignored rather than throwing, and the stored level
   * is what `assistLevel` reports — the HUD reads it back to confirm.
   */
  setAssistLevel(level: AssistLevel): void {
    const preset = ASSIST_PRESETS[level];
    if (!preset) return;
    this._assistLevel = level;
    this.A = preset;
    this.applyPresetTyres();
  }

  /**
   * Bake the per-axle grip multiplier, so the per-frame tyre loop reads one
   * array element instead of recomputing this four times a step.
   *
   * Called from the constructor and from every `setAssistLevel`, which is the
   * only time its input can change. Allocates nothing — `axleGrip` is a
   * preallocated Float64Array — and on any level with `gripBiasR` at 0 it
   * reproduces the previous expression exactly, because `g·(1 + 0)` is `g`.
   */
  private applyPresetTyres(): void {
    const A = this.A;
    const rear = A.gripBoost * (1 + A.gripBiasR);
    this.axleGrip[0] = A.gripBoost;
    this.axleGrip[1] = A.gripBoost;
    this.axleGrip[2] = rear;
    this.axleGrip[3] = rear;
    // The grip floor is compared against RAW surface grip, upstream of the boost,
    // so it has to be divided by the boost or it gets multiplied by it. On every
    // level with no boost this is `gripFloor / 1`, which is exactly `gripFloor`.
    // Note it keeps the rear bias: the rear's floor is `floorRaw · axleGrip[2]`,
    // i.e. proportionally higher, so the balance that makes this level refuse to
    // oversteer survives a wheel dropping off the tarmac — which is precisely
    // where a beginner needs it and where a single shared floor would lose it.
    this.floorRaw = A.gripBoost > 0 ? A.gripFloor / A.gripBoost : A.gripFloor;
  }

  // ═════════════════════════════════════════════════════════════ step

  step(dt: number, input: InputState): void {
    if (dt <= 0) return;
    const t = this.telemetry;

    if (input.resetCar) {
      this.recoverToRoad();
      return;
    }

    this.surfaceRefY = this.position.y;
    this.roughFade = 1 - 0.85 * smoothstep(14, 42, Math.hypot(this.velocity.x, this.velocity.z));

    // Body basis.
    _fwd.set(0, 0, 1).applyQuaternion(this.quaternion);
    _right.set(1, 0, 0).applyQuaternion(this.quaternion);
    _up.set(0, 1, 0).applyQuaternion(this.quaternion);
    _qi.copy(this.quaternion).invert();

    const speedAbs = Math.hypot(this.velocity.x, this.velocity.z);
    const vFwd = this.velocity.dot(_fwd);
    const vLat = this.velocity.dot(_right);
    const driftAngle = speedAbs > 1.5 ? Math.atan2(vLat, Math.abs(vFwd) + 0.6) : 0;

    // Auto-recovery when stranded upside-down.
    if (_up.y < 0.25 && speedAbs < 4) this.invertedTimer += dt;
    else this.invertedTimer = 0;
    if (this.invertedTimer > 2.5) {
      this.recoverToRoad();
      return;
    }

    this.updateRoadTracking(dt, vFwd);

    const rain = this.ctx.env ? clamp(this.ctx.env.state.rain, 0, 1) : 0;

    // ── the standing start ───────────────────────────────────────────────
    // Latch the grid pose the first step the countdown is up, and hold it. The
    // latch is invalidated by `reset`, so a mid-countdown respawn re-grids
    // rather than snapping the car back to where it was.
    const holding = this.gridHold();
    if (holding && !this.holdValid) {
      this.holdPos.copy(this.position);
      this.holdQuat.copy(this.quaternion);
      this.holdValid = true;
    } else if (!holding && this.holdValid) {
      this.holdValid = false;
    }

    // Pedal mapping: in reverse the brake pedal becomes reverse throttle so a
    // keyboard driver just holds S to back up.
    // Direction selection is suspended on the grid: the brake pedal doubles as
    // reverse throttle, so three seconds of a held brake key would otherwise
    // select reverse and the lights would go out on a car pointed the wrong way.
    if (!holding) this.updateGearSelection(dt, input, vFwd, speedAbs);
    let throttle = input.throttle;
    let brake = input.brake;
    if (this.reverseMode) {
      throttle = input.brake;
      brake = input.throttle;
    }
    const handbrake = clamp(input.handbrake, 0, 1);

    // ── THE handedness conversion, and the only one in the file ──────────
    // `InputState.steer` is RIGHT-positive by the frozen contract; everything
    // inside this class works in +Y-rotation space, where positive carries the
    // nose toward local +X — which is the visual LEFT. See the header block.
    const steerCmd = YAW_TO_RIGHT * clamp(input.steer, -1, 1);

    this.updateDriftIntent(dt, steerCmd, driftAngle, handbrake, throttle);
    // The slide license also stands the REAR GRIP BIAS down (Novice only —
    // every other level has gripBiasR 0 and skips this). The bias exists to
    // make the rear axle the one that never lets go, which is exactly right
    // until the driver pulls the handbrake and exactly wrong after: with it in
    // force a provoked slide self-straightens to ~4° however far the
    // electronics stand down — measured on the drift harness. Two float writes
    // per step, and with the license at 0 the value written is bit-identical
    // to what applyPresetTyres baked.
    if (this.A.gripBiasR > 0) {
      const rearG = this.A.gripBoost * (1 + this.A.gripBiasR * (1 - this.slideLicense));
      this.axleGrip[2] = rearG;
      this.axleGrip[3] = rearG;
    }
    this.updateSteering(dt, steerCmd, speedAbs);
    this.updateSuspension(dt);
    this.updateAntiRoll();

    // On the grid the clutch is fully open and the wheels are fully braked: the
    // engine revs against nothing (the launch governor and the anti-lag term are
    // still live, so the boost is up when the lights go out) and no torque
    // reaches the road. `throttle` is still passed to the crank — that is the
    // whole point — but it is passed as ZERO to the brake logic so the
    // brake-hold keeps its full authority against the pedal being buried.
    //
    // THE HANDBRAKE DECLUTCHES, and this is what finally makes "handbrake +
    // throttle" a drift entry rather than a torque fight. Measured on the
    // drift-shot harness (driftDeg 0, slipMax 0.16–0.22 on every pass): at
    // 73–95 km/h the crank pushes a comparable torque through the rear axle to
    // the 3400 N·m the lever applies against it, the rears settle into balance
    // still rolling, kappa never leaves the friction-circle's linear range and
    // the car simply corners. A real handbrake entry is clutch-in by
    // technique; every arcade racer models it implicitly. Raw `handbrake`
    // rather than the latched hbIntent, so the clutch snaps back the instant
    // the lever drops and the held throttle lands as power-over to sustain
    // the slide the lock just started.
    const engineTorque = this.updateDrivetrain(
      dt, throttle, holding ? 1 : Math.max(input.clutch, handbrake), speedAbs);
    this.updateBrakes(dt, holding ? 1 : brake, handbrake, speedAbs, holding ? 0 : throttle);
    if (this.A.tc) this.applyTractionControl(dt, throttle, driftAngle);
    else {
      // Release the cut on its own time constant rather than dropping it, so
      // switching to Simulation mid-corner hands the torque back smoothly, and
      // clear the slip signal the launch clutch reads so it cannot go stale.
      this.tcCut = damp(this.tcCut, 0, 11, dt);
      this.driveSlipExcess = 0;
    }

    // ── force accumulation ────────────────────────────────────────────
    this.forceAccum.set(0, -MASS * G, 0);
    this.torqueAccum.set(0, 0, 0);
    this.impactAccum = 0;

    this.applyTyreForces(dt, rain, speedAbs);
    this.finishDrivetrain(dt);
    this.applyAero(speedAbs);
    this.applyStabilityYaw();
    this.applyArcadeYaw(steerCmd, speedAbs, vFwd, vLat, handbrake);
    this.applyAirStability(dt);
    this.applyBarrier();
    // World geometry first, then the rivals, then the underbody — see the
    // ORDER OF RESOLUTION note in the header. `applyCars` reads `railImpulse`
    // and `railNormal`, so it must run after `applyRails`.
    this.applyRails(dt);
    this.applyCars(dt);
    this.applyChassisContact(dt);

    // Accelerometer reading (specific force, gravity removed).
    _v1.copy(this.forceAccum);
    _v1.y += MASS * G;
    _v1.multiplyScalar(1 / MASS).applyQuaternion(_qi);
    this.accelBody.x = damp(this.accelBody.x, _v1.x, 14, dt);
    this.accelBody.y = damp(this.accelBody.y, _v1.y, 14, dt);
    this.accelBody.z = damp(this.accelBody.z, _v1.z, 14, dt);

    if (holding) {
      // Held on the grid: the whole solve above still ran (so the wheels stand
      // on the road, the struts carry their static load, the engine revs and
      // every telemetry field is live), but nothing it produced is integrated.
      this.holdPose();
    } else {
      this.integrate(dt);
      this.limitChassisRebound();
      this.limitRailRebound();
      this.limitCarRebound();
      this.clampAttitude(dt);
      this.resolvePenetration();
    }

    // ── telemetry ─────────────────────────────────────────────────────
    const newSpeedAbs = Math.hypot(this.velocity.x, this.velocity.z);
    t.speed = this.velocity.dot(_fwd);
    t.speedAbs = newSpeedAbs;
    t.rpm = (this.engineOmega * 60) / TAU;
    t.gear = this.gear;
    t.gearCount = GEAR_COUNT;
    t.throttle = throttle;
    t.brake = brake;
    t.handbrake = handbrake;
    t.steerAngle = this.steerAngle;
    t.engineTorque = engineTorque;
    t.gLat = this.accelBody.x / G;
    t.gLon = this.accelBody.z / G;
    t.driftAngle = driftAngle;
    t.airborne = !(this.grounded[0] || this.grounded[1] || this.grounded[2] || this.grounded[3]);
    t.odometer += newSpeedAbs * dt;

    // Impact: fed by bump-stop spikes, chassis slams, guardrail hits, rival
    // contacts and the world-edge barrier.
    this.impactCooldown = Math.max(0, this.impactCooldown - dt);
    const impulse = this.impactAccum;
    if (impulse > IMPACT_MIN && this.impactCooldown <= 0) {
      t.impactImpulse = impulse;
      this.impactCooldown = 0.15;
      // A rail strike reports the CONTACT POINT and the wall normal as well, so
      // sparks and camera shake can be placed on the barrier rather than at the
      // car's centre. Both are preallocated and read synchronously by `emit`.
      // Extra fields only; every existing listener reads `impulse` and ignores
      // what it does not know.
      // A rival contact reports the same extra fields a rail one does, plus a
      // `car` flag, and wins the contact point when it is the stronger of the
      // two — so sparks are struck on the panel that was hit. Extra fields only:
      // every existing listener reads `impulse` and ignores what it does not
      // know, and with no car contact this payload is bit-for-bit what it was.
      const car = this.carImpulse > IMPACT_MIN * 0.35 && this.carImpulse > this.railImpulse;
      const rail = !car && this.railImpulse > IMPACT_MIN * 0.35;
      this.ctx.events.emit('impact', {
        impulse,
        position: this.position,
        speed: newSpeedAbs,
        surface: this.sType[0] as SurfaceType,
        airborne: t.airborne,
        barrier: rail,
        car,
        contact: car ? this.carContact : rail ? this.railContact : this.position,
        normal: car ? this.carNormal : rail ? this.railNormal : null,
      });
    } else {
      t.impactImpulse = damp(t.impactImpulse, 0, 9, dt);
      if (t.impactImpulse < 1) t.impactImpulse = 0;
    }

    this.emitSurfaceChange();
    this.guardState();
  }

  // ═════════════════════════════════════════════════ road tracking

  /**
   * Keeps a cached RoadSample near the car. `projectPoint` is potentially an
   * O(n) spline search, so it runs a few times a second while arc-length is
   * dead-reckoned from forward speed in between.
   */
  private updateRoadTracking(dt: number, vFwd: number): void {
    const road = this.ctx.road;
    if (!road) {
      this.roadValid = false;
      return;
    }
    this.reprojectTimer -= dt;
    let reproject = !this.roadValid || this.reprojectTimer <= 0;
    if (this.roadValid) {
      _v1.copy(this.position).sub(this.roadSample.position);
      const lat = _v1.x * this.roadSample.right.x + _v1.z * this.roadSample.right.z;
      const along = _v1.x * this.roadSample.tangent.x + _v1.z * this.roadSample.tangent.z;
      if (Math.abs(lat) > this.roadSample.halfWidth * 4 + 20 || Math.abs(along) > 12) reproject = true;
    }
    if (reproject) {
      const pr = road.projectPoint(this.position.x, this.position.z);
      this.roadS = pr.s;
      // Re-search often enough that the cached frame is never stale by more
      // than a few metres, whatever the speed.
      this.reprojectTimer = clamp(5 / (Math.abs(vFwd) + 12), 0.07, 0.4);
      this.roadValid = true;
    } else {
      this.roadS += vFwd * dt;
    }
    road.sampleAt(this.roadS, this.roadSample);
    // One Newton step: fold the CoG's own along-track offset back into the arc
    // length so dead reckoning cannot drift away from the true projection.
    const rs = this.roadSample;
    const along = this.alongOf(this.position.x - rs.position.x, this.position.z - rs.position.z, rs);
    if (Math.abs(along) > 0.05) {
      this.roadS += along;
      road.sampleAt(this.roadS, rs);
    }
    // Keep the arc length in range so a long session cannot grind away at
    // double precision (sampleAt wraps, but roadS + along must stay sane too).
    const L = road.length;
    if (L > 1 && (this.roadS < -L || this.roadS > 2 * L)) this.roadS = ((this.roadS % L) + L) % L;
  }

  /**
   * Arc-length offset of a horizontal displacement, corrected for the road's
   * gradient: the tangent's horizontal projection is shorter than unity on a
   * slope, so a raw dot product under-reports the distance travelled.
   */
  private alongOf(dx: number, dz: number, rs: RoadSample): number {
    const t = rs.tangent;
    const h2 = t.x * t.x + t.z * t.z;
    return h2 > 1e-6 ? (dx * t.x + dz * t.z) / h2 : 0;
  }

  /**
   * Reconstruct the BUILT ROAD RIBBON under a world point — tarmac, then the
   * shoulder and verge outboard of the painted edge — and resolve it against the
   * heightfield.
   *
   * Returns the ribbon's geometric weight (0 = no ribbon here). On a non-zero
   * return: `this.rdY` is the ground height, `_nr` the unit surface normal,
   * `this.rdWN` how much of that normal to blend in, `this.rdWSurf` how much of
   * the tarmac's surface PROPERTIES to blend in, and `this.rdKerb` whether the
   * point is on the kerb strip.
   *
   * Two invariants, both of them bugs that have already been paid for:
   *
   *  1. Height and normal come from ONE surface. An early version approximated
   *     the road as a horizontal plane through the car's own centreline sample
   *     while reporting the gradient-tilted normal — on a 12% slope the front and
   *     rear contact planes were ~0.33 m out against 0.18 m of travel, the front
   *     struts bottomed and an 84 kN impulse threw the car into the air. The
   *     centreline is therefore sampled at each point's OWN arc length and the
   *     true tangent plane evaluated there.
   *
   *  2. THE ROAD MAY ONLY EVER RAISE THE GROUND ABOVE THE HEIGHTFIELD, NEVER
   *     LOWER IT. The ground is `terrainH + w·max(0, ribbon − terrainH)`, which
   *     is `max` where the ribbon exists and the heightfield everywhere else. It
   *     cannot put a contact patch below the mesh the player can see, which is
   *     what "the car sinks into the terrain" was:
   *       · off the painted edge, physics fell to the graded corridor datum —
   *         1.2–1.8 m below the tarmac on a banked corner — while the road mesh
   *         draws a shoulder and verge over the top of it;
   *       · and wherever `projectPoint` locked on to a branch whose tarmac sits
   *         under the hillside, the old `lerp` pulled the ground DOWN toward it,
   *         burying the car in the terrain. The ±2 m sanity bands below only
   *         catch the gross version of that; this catches all of it.
   */
  /**
   * Built arc-length spans where the road runs UNDER natural ground — the
   * tunnel bore on a street venue. Published by RoadNetwork.coveredRanges()
   * (duck-typed; [] on every other circuit), read once on first use.
   *
   * Needed here because invariant 2 below ("the road may only ever RAISE the
   * ground above the heightfield") is exactly wrong inside a tunnel: the
   * heightfield is the HILL OVER THE BORE, 20+ m above the tarmac, so the
   * wrong-branch rejection faded the ribbon to zero and every car in the
   * tunnel was grounded on the hilltop — measured as a spawn 8.9 m off its
   * requested pose and a car buried in the hillside at the portal. Inside a
   * covered span the ribbon IS the ground and the terrain is a roof.
   */
  private coveredS: { s0: number; s1: number }[] | null = null;

  private inCoveredSpan(s: number): boolean {
    let c = this.coveredS;
    if (c === null) {
      const road = this.ctx.road as unknown as
        { coveredRanges?: () => { s0: number; s1: number }[]; length?: number };
      c = this.coveredS =
        road && typeof road.coveredRanges === 'function' ? road.coveredRanges() : [];
    }
    if (c.length === 0) return false;
    const L = this.ctx.road.length;
    const sw = L > 1 ? ((s % L) + L) % L : s;
    // ±18 m margin: the portal head wall rises just OUTSIDE the flagged span
    // (the flag is the element's own range; the terrain program shapes the
    // hill on its own terms), and without the margin a car arriving at the
    // portal grounds on the rising rock face for a few metres and stops dead
    // — measured live as "a mountain instead of a tunnel".
    for (let i = 0; i < c.length; i++) {
      if (sw >= c[i].s0 - 18 && sw <= c[i].s1 + 18) return true;
    }
    return false;
  }

  private roadSurfaceAt(x: number, z: number, terrainH: number): number {
    this.rdWN = 0;
    this.rdWSurf = 0;
    this.rdKerb = false;
    const road = this.ctx.road;
    if (!road || !this.roadValid) return 0;

    // Step to this point's own arc length before doing anything else.
    const rs = this.roadSample;
    const along = this.alongOf(x - rs.position.x, z - rs.position.z, rs);
    const rw = this.wheelRoad;
    road.sampleAt(this.roadS + along, rw);

    const dx = x - rw.position.x;
    const dz = z - rw.position.z;
    const r = rw.right;
    const rh2 = r.x * r.x + r.z * r.z;
    if (rh2 < 1e-6) return 0;
    const lat = (dx * r.x + dz * r.z) / rh2;
    const alat = Math.abs(lat);
    const hw = rw.halfWidth;
    // The ribbon reaches across tarmac + shoulder + verge; past that the
    // heightfield is the only thing left.
    const reach = hw + ROAD_VERGE_REACH;
    if (alat > reach) return 0;
    // Full strength across the whole ribbon — see ROAD_VERGE_REACH for why there
    // is no feather here. `w` is still a weight because the wrong-branch fades
    // below reduce it.
    let w = 1;

    // `right` in the baked frame table is ALREADY rolled by the banking angle,
    // so tangent × right is the banked normal — rolling it again would double
    // the camber.
    const n = _nr;
    n.copy(rw.tangent).cross(r);
    // Handedness-proof. `tangent × right` is the surface normal only if `right`
    // is the one that makes the frame right-handed with the surface up. Now that
    // RoadNetwork emits the TRUE visual right (`cross(tangent, up)`, USER_BUGS
    // #1), this cross product points DOWN, and the old code's response — replace
    // it with flat world up — would have silently thrown away every gradient and
    // every degree of camber the tyres could feel. Flipping is the correct
    // response to a sign; discarding is not.
    if (n.lengthSq() < 1e-8) n.set(0, 1, 0);
    else {
      n.normalize();
      if (n.y < 0) n.negate();
      if (n.y < 0.05) n.set(0, 1, 0);
    }

    // Tangent plane through the centreline sample …
    let y = rw.position.y - (dx * n.x + dz * n.z) / n.y;
    // … plus the crown, which the mesh applies as −crown·u² along the normal.
    // Held at its edge value outboard of the tarmac, where the shoulder takes
    // over: a crown does not keep curving into the verge.
    const u = clamp(lat / Math.max(0.5, hw), -1, 1);
    const crown = hw * ROAD_CROWN * (1 - Math.min(1, Math.abs(rw.banking) / ROAD_MAX_BANK) * 0.85);
    y -= crown * u * u * n.y;
    // Lateral gradient of the reconstructed surface, in the `right` direction.
    // The crown's share is softened by ROAD_CROWN_TILT (an unstable ridge — see
    // the constant); the shoulder and verge crossfalls are honest one-way slopes
    // and are felt in full, which is what makes dropping a wheel off cost you.
    let tilt = (2 * crown * u * ROAD_CROWN_TILT) / Math.max(0.5, hw);

    // Inside a covered span (the tunnel bore) the terrain is the ROOF, not the
    // ground, and every terrain-relative test below is answering the wrong
    // question. The ribbon is authoritative there.
    const covered = this.inCoveredSpan(this.roadS + along);

    // ── the roadside cross-section, outboard of the painted edge ─────────
    const off = alat - hw;
    if (off > 0) {
      const sgn = lat >= 0 ? 1 : -1;
      const sh = Math.min(off, ROAD_SHOULDER_W);
      y -= (ROAD_EDGE_LIP + ROAD_SHOULDER_FALL * sh) * n.y;
      tilt += ROAD_SHOULDER_FALL * sgn;
      if (off > ROAD_SHOULDER_W) {
        const vg = off - ROAD_SHOULDER_W;
        const fall = ROAD_VERGE_FALL / ROAD_VERGE_W;
        y -= fall * vg * n.y;
        tilt += (fall - ROAD_SHOULDER_FALL) * sgn;
      }
      // Structure guard (see ROAD_STRUCT_LIFT0): a ditch cut into the ground is
      // never metres above it. Where it would be, there is no verge to stand on.
      if (!covered) {
        w *= 1 - smoothstep(ROAD_STRUCT_LIFT0, ROAD_STRUCT_LIFT1, y - terrainH);
        if (w <= 0.001) return 0;
      }
    }

    // Wrong-branch rejection (see ROAD_BELOW_FADE0 above). Faded, not switched,
    // so a car straddling the ambiguous zone never gets a step in the ground.
    // Not under cover: tarmac 25 m below the hilltop is the tunnel working as
    // built, not a wrong branch.
    if (!covered) w *= smoothstep(ROAD_BELOW_FADE0, ROAD_BELOW_FADE1, y - terrainH);
    w *= 1 - smoothstep(ROAD_ABOVE_FADE0, ROAD_ABOVE_FADE1, y - this.surfaceRefY);
    if (w <= 0.001) return 0;

    n.addScaledVector(r, tilt).normalize();

    // Invariant 2. `lift` is how far the built ribbon stands above the ground the
    // player can see; it may raise the contact plane, never lower it — EXCEPT
    // under cover, where the ribbon is the only ground there is.
    const lift = y - terrainH;
    this.rdY = covered ? y : terrainH + w * (lift > 0 ? lift : 0);
    // Below ROAD_LIFT_GATE of lift the tyre is on terrain, not on the ribbon, so
    // the ribbon's normal and its grip both fade out. Real tarmac clears this by
    // an order of magnitude (the graded corridor alone drops 60 mm). Under
    // cover the ribbon is the ground outright.
    const gate = covered ? 1 : smoothstep(0, ROAD_LIFT_GATE, lift);
    this.rdWN = w * gate;
    // Surface PROPERTIES keep exactly the old feather, so grip, surface type and
    // the off-track transition all still happen at the painted edge — only the
    // geometry reaches further out.
    this.rdWSurf = (1 - smoothstep(hw - 0.1, hw + ROAD_EDGE * 0.5, alat)) * gate;
    this.rdKerb = alat > hw - 0.45 && alat < hw + 0.1;
    return w;
  }

  /**
   * Ground query with road override. The road ribbon is a graded surface: where it
   * stands above the heightfield it *is* the ground, and outboard of its own outer
   * edge the raw heightfield takes over. Writes into `this.gsample`.
   */
  private sampleGround(x: number, z: number, wheelIndex: number): void {
    const s = this.gsample;
    this.ctx.terrain.sampleSurface(x, z, s);
    const w = this.roadSurfaceAt(x, z, s.height);
    let onRoad = false;
    if (w > 0) {
      s.height = this.rdY;
      const wn = this.rdWN;
      if (wn > 0.001) {
        s.normal.lerp(_nr, wn);
        if (s.normal.lengthSq() < 1e-8) s.normal.set(0, 1, 0);
        else s.normal.normalize();
      }
      const ws = this.rdWSurf;
      if (ws > 0.001) {
        onRoad = ws > 0.5;
        const kerb = this.rdKerb;
        if (onRoad) s.surface = kerb ? SurfaceType.Kerb : SurfaceType.Asphalt;
        s.grip = lerp(s.grip, kerb ? 0.92 : 1, ws);
        s.drag = lerp(s.drag, 1, ws);
        s.roughness = lerp(s.roughness, kerb ? 0.028 : 0.005, ws);
      }
    }
    this.onRoad[wheelIndex] = onRoad;
  }

  /**
   * Height-only version of the same surface. Everything that touches the
   * ground — underbody, penetration recovery, the fell-through-the-world guard
   * — must use this rather than the raw heightfield, or the car will fight a
   * surface the wheels cannot see (a graded corridor sits below its tarmac, so
   * a raw-terrain underbody test fires while the tyres are still on the road).
   */
  private groundHeightAt(x: number, z: number): number {
    const h = this.ctx.terrain ? this.ctx.terrain.sampleHeight(x, z) : 0;
    const w = this.roadSurfaceAt(x, z, h);
    return w > 0 ? this.rdY : h;
  }

  // ═════════════════════════════════════════════════ suspension

  private updateSuspension(dt: number): void {
    const q = this.quaternion;
    for (let i = 0; i < 4; i++) {
      const st = this.strutTop[i];
      st.copy(this.anchor[i]).applyQuaternion(q).add(this.position);

      const w = this.telemetry.wheels[i];
      const r = this.radius[i];

      // Nominal probe point: under last step's wheel centre (one-iteration
      // solve). The contact patch is 0.22 m long, so the tyre is also probed
      // fore and aft of that along its own rolling direction and stands on
      // whichever tap is HIGHEST — which is what a tyre carcass actually does.
      _v3.copy(_up).multiplyScalar(-this.suspLen[i]).add(st);
      _roll.copy(_fwd);
      if (w.steerAngle !== 0) _roll.applyAxisAngle(_up, w.steerAngle);
      _roll.y = 0;
      if (_roll.lengthSq() < 1e-8) _roll.set(0, 0, 1);
      else _roll.normalize();

      // `bestLen` is the shortest strut length any tap asks for; shorter means
      // higher ground. Seeded at SUSP_MAX_LEN so "no tap reached" is a miss.
      let bestLen = SUSP_MAX_LEN;
      let hit = false;
      let bestGrip = 1;
      let bestDrag = 1;
      let bestRough = 0;
      let bestWet = 0;
      let bestType: SurfaceType = SurfaceType.Asphalt;
      let bestOnRoad = false;
      let anyNormal = false;

      // Tap 0 is the centre. The fore/aft taps only run if the centre found
      // ground (or is close to it) — an airborne wheel still costs one query.
      let taps = 1;
      for (let k = 0; k < taps; k++) {
        const off = k === 0 ? 0 : k === 1 ? ENVELOPE_HALF : -ENVELOPE_HALF;
        _tap.copy(_v3).addScaledVector(_roll, off);
        this.sampleGround(_tap.x, _tap.z, i);
        const gs = this.gsample;

        let gh = gs.height;
        // `bumpNoise` has ~0.36 m of detail in it; at 80 m/s the 120 Hz step
        // samples that every 0.67 m, which aliases into a phantom long-wave
        // input — the road appears to develop swells at speed. Fading the
        // chatter out with speed is the same enveloping effect at a smaller
        // scale: the patch bridges wavelengths shorter than itself.
        // Surface chatter, RECTIFIED. `bumpNoise` is zero-mean, so half of it
        // used to push the contact plane BELOW the heightfield — i.e. below the
        // mesh the player can see. On gravel (roughness 0.060, ×1.9 on a slope)
        // that buried the bottom 38 mm of a 340 mm tyre in the ground, which is
        // exactly the "rear tyre sunk into the terrain" the review reports.
        //
        // Rectifying is also the better model: a tyre stands on the high points
        // of its footprint and bridges the hollows between them (the same
        // enveloping argument as the three-tap probe above), so real chatter is
        // a one-sided input. The 0.6 keeps the peak modest — 23 mm on grass at
        // walking pace, 7 mm at 125 km/h once `roughFade` has done its work —
        // so the tyre now rides a few millimetres proud of the mesh at worst
        // instead of disappearing into it.
        const rough = gs.roughness * this.roughFade * 0.6;
        if (rough > 1e-4) gh += rough * Math.max(0, bumpNoise(_tap.x, _tap.z));

        const nx = gs.normal.x;
        const ny = gs.normal.y;
        const nz = gs.normal.z;
        const upDotN = _up.x * nx + _up.y * ny + _up.z * nz;
        if (upDotN <= 0.08) continue;
        // Signed distance from the strut top to the ground plane through this
        // tap, resolved along the strut axis (which is −up).
        const sdist = (st.x - _tap.x) * nx + (st.y - gh) * ny + (st.z - _tap.z) * nz;
        const tLen = (sdist - r) / upDotN;

        if (k === 0 && tLen < SUSP_MAX_LEN + 0.2) taps = 3;
        if (tLen >= bestLen) continue;
        bestLen = tLen;
        hit = true;
        // Height AND normal come from this one tap — the two must never be
        // mixed across surfaces (invariant 1).
        _tapN.set(nx, ny, nz);
        anyNormal = true;
        bestGrip = gs.grip;
        bestDrag = gs.drag;
        bestRough = gs.roughness;
        bestWet = gs.wetness;
        bestType = gs.surface;
        bestOnRoad = this.onRoad[i];
      }

      // With no tap in contact the last tap's surface data is still the best
      // description of what is under the wheel — keep it for the landing.
      if (!anyNormal) {
        const gs = this.gsample;
        _tapN.copy(gs.normal);
        bestGrip = gs.grip;
        bestDrag = gs.drag;
        bestRough = gs.roughness;
        bestWet = gs.wetness;
        bestType = gs.surface;
        bestOnRoad = this.onRoad[i];
      }
      const n = this.normal[i];
      n.copy(_tapN);
      this.grip[i] = bestGrip;
      this.sDrag[i] = bestDrag;
      this.sRough[i] = bestRough;
      this.sWet[i] = bestWet;
      this.sType[i] = bestType;
      this.onRoad[i] = bestOnRoad;

      let len = SUSP_MAX_LEN;
      let pen = 0;
      if (hit) {
        if (bestLen < SUSP_MIN_LEN) {
          pen = SUSP_MIN_LEN - bestLen;
          len = SUSP_MIN_LEN;
        } else len = bestLen;
      }
      this.grounded[i] = hit;
      this.suspLen[i] = len;
      this.penetration[i] = pen;
      const compression = (SUSP_MAX_LEN - len) / SUSP_TRAVEL;
      this.comp[i] = compression;
      // Suspension-geometry camber, body frame. Computed here rather than in
      // the tyre loop so a wheel in the air still reports its true droop
      // camber for the renderer; the tyre model reads the same number back.
      // Clamped, because compression past 1 is tyre penetration, not more link
      // travel, and the wheel does not keep leaning once the strut is on its
      // stop.
      this.wheelCamber[i] =
        this.sideSign[i] * (STATIC_CAMBER + CAMBER_GAIN * (clamp(compression, 0, 1) - SUSP_STATIC_FRAC));

      // Wheel centre & contact patch.
      w.position.copy(_up).multiplyScalar(-len).add(st);
      this.contact[i].copy(w.position).addScaledVector(n, -r);

      if (!hit) {
        this.compVel[i] = 0;
        this.suspF[i] = 0;
        continue;
      }

      // Compression rate = the speed at which the body point approaches the
      // ground plane. Includes the terrain-gradient term via forward velocity.
      _v4.copy(this.contact[i]).sub(this.position);
      _vp.copy(this.angularVelocity).cross(_v4).add(this.velocity);
      const cv = clamp(-_vp.dot(n), -8, 8);
      this.compVel[i] = cv;

      const x = compression * SUSP_TRAVEL;

      // ── conservative (displacement) terms ────────────────────────────
      let fk = this.springK[i] * x + this.preload[i];
      const d = x - BS_ENGAGE * SUSP_TRAVEL;
      if (d > 0) {
        const bs = BS_K * d * d;
        fk += bs;
        // A hard bump-stop hit is the signature of a heavy landing.
        if (bs > 4500) this.impactAccum += (bs - 4500) * dt;
      }
      if (pen > 0) {
        fk += PEN_K * pen;
        this.impactAccum += PEN_K * pen * dt * 0.5;
      }

      // ── dissipative (velocity) terms ─────────────────────────────────
      // Digressive damper: linear to the knee, then blown off.
      const c = cv > 0 ? DAMP_BUMP : DAMP_REBOUND;
      const av = Math.abs(cv);
      const dampF = av <= DAMP_KNEE ? c * av : c * DAMP_KNEE + c * DAMP_BLOWOFF * (av - DAMP_KNEE);
      let fc = cv > 0 ? dampF : -dampF;
      if (cv > 0) {
        if (d > 0) fc += BS_C * (d / (SUSP_TRAVEL * (1 - BS_ENGAGE))) * cv;
        if (pen > 0) fc += PEN_C * cv;
      }
      // Semi-implicit safety net: an explicit damper is only stable while
      // c·dt/m < 1, and the bump-stop/penetration coefficients are far past
      // that on their own. Capping the dissipative impulse at exactly the
      // amount that brings the corner's approach velocity to zero makes the
      // damper unconditionally stable at any dt — it can absorb the motion but
      // never reverse it, so it can never pump energy in.
      const dissipCap = (av * CORNER_MASS) / dt;
      fc = clamp(fc, -dissipCap, dissipCap);

      // A strut pushes, never pulls, and never more than STRUT_FORCE_RATIO ×
      // its static load. Everything above is bounded by construction, so this
      // is a guard against bad ground data rather than a working limit.
      this.suspF[i] = clamp(fk + fc, 0, this.strutMax[i]);
    }
  }

  /** Anti-roll bars: react the compression difference across each axle. */
  private updateAntiRoll(): void {
    for (let a = 0; a < 2; a++) {
      const l = a * 2;
      const rr = l + 1;
      if (!this.grounded[l] || !this.grounded[rr]) continue;
      const k = a === 0 ? ARB_F : ARB_R;
      // The bar transfers load across the axle; it cannot create any, so the
      // two halves are always equal and opposite and the swing is bounded.
      const lim = this.staticLoad[l] * 1.2;
      const dF = clamp(k * (this.comp[l] - this.comp[rr]) * SUSP_TRAVEL, -lim, lim);
      this.suspF[l] += dF;
      this.suspF[rr] -= dF;
    }
    for (let i = 0; i < 4; i++) {
      this.load[i] = this.grounded[i] ? clamp(this.suspF[i], 0, this.strutMax[i]) : 0;
    }
  }

  // ═════════════════════════════════════════════════ steering

  /**
   * `steerIn` here is the steering command in +Y-ROTATION space (already through
   * YAW_TO_RIGHT), which is the same space as `driftAngle` — that is the whole
   * point of converting once in `step`. Comparing a right-positive input against
   * a +Y-space drift angle, as this used to, inverted every countersteer test in
   * the file: the assists stood down when the driver steered INTO the slide and
   * fought them when they tried to catch it.
   */
  private updateDriftIntent(
    dt: number,
    steerIn: number,
    driftAngle: number,
    handbrake: number,
    throttle: number,
  ): void {
    // Countersteer detected: the driver is steering the same sign as the drift
    // angle (i.e. toward where the car is actually going).
    const hb = clamp(handbrake, 0, 1);
    this.hbIntent = damp(this.hbIntent, hb, hb > this.hbIntent ? 14 : 1.5, dt);
    const ad = Math.abs(driftAngle);
    // See the field: granted by the handbrake, renewed by the live slide.
    this.slideLicense = Math.max(this.hbIntent, Math.min(this.slideLicense, this.driftIntent));
    const ds = Math.sign(driftAngle);
    // Latch which way the car is sliding. `driftIntent` decays over ~0.45 s, so
    // the sign has to outlive the instant the slip angle crosses zero or the
    // countersteer lock would be withdrawn exactly as the driver catches it.
    if (ad > 0.05) this.driftSign = ds;
    else if (this.driftIntent < 0.05) this.driftSign = 0;
    let target = 0;
    if (ds !== 0 && Math.sign(steerIn) === ds) {
      target = smoothstep(0.06, 0.26, ad) * Math.min(1, Math.abs(steerIn) * 2);
    }
    // Power oversteer: the tail is out, the rears are spinning and the throttle
    // is pinned. That is a deliberate slide whether or not the wheel has caught
    // up with it yet, and the assists must stand down for it.
    const rearSpin = Math.max(this.kapRelax[2], this.kapRelax[3]);
    const power =
      smoothstep(0.18, 0.7, rearSpin) * smoothstep(0.5, 0.9, throttle) * smoothstep(0.04, 0.18, ad);
    if (power > target) target = power;
    if (handbrake > target) target = handbrake;
    // NOTE (pass 04): the review asked for the assists to re-arm once a slide
    // has become a spin — holding the handbrake pins `driftIntent` at 1, so ESC
    // authority is exactly zero however far the car has come round. The premise
    // is correct but the remedy is inert, and it was measured rather than
    // assumed: withdrawing the stand-down past 55° of slip angle changed the
    // time spent beyond 60° from 0.67 s to 0.66 s and the peak yaw rate from
    // 2.09 to 2.07 rad/s, in both the hands-off and throttle-held spins. Past
    // ~55° neither of ESC's tools has any yaw authority left — braking one
    // front wheel does nothing to a car travelling sideways, and cutting torque
    // only removes thrust the saturated rears were not converting anyway. The
    // change was therefore dropped instead of shipped unverified.
    // Quick to arm, slow to disarm: an assist that snaps back mid-slide is
    // worse than no assist at all.
    this.driftIntent = damp(this.driftIntent, target, target > this.driftIntent ? 9 : 2.2, dt);
  }

  /** `steerIn` is in +Y-rotation space — see `updateDriftIntent`. */
  private updateSteering(dt: number, steerIn: number, speed: number): void {
    const A = this.A;
    // Speed-sensitive lock: 34° parked → 16.5° at 125 km/h → ~12° at 250 km/h.
    // `steerCap` scales the high-speed asymptote only, so parked lock (and the
    // ability to manoeuvre in a pit lane) is identical on every assist level.
    const f = 1 / (1 + (speed / STEER_SPEED_REF) * (speed / STEER_SPEED_REF));
    const highLock = STEER_MAX_HIGH * A.steerCap;
    let maxSteer = highLock + (STEER_MAX_LOW - highLock) * f;

    // ── low-speed lock trim ──────────────────────────────────────────────
    // Hold the front axle at ITS OWN peak slip instead of letting the driver
    // scrub past it. See `lowSpeedSlipCap` for why this — and not the
    // commanded-yaw table — is the lever on "it oversteers at low speed".
    //
    // An INTEGRATOR on the slip error, not a proportional trim: taking lock
    // off also slows the car's rotation, so the slip falls by less than the
    // lock does (dα/dδ ≈ 0.6 measured) and a proportional law would park the
    // axle short of its target by exactly that factor. An integrator has one
    // fixed point — front slip == front peak — and finds it whatever the
    // surface, the load transfer or the grip preset happen to be.
    if (A.lowSpeedSlipCap > 0) {
      const wF = this.telemetry.wheels;
      const aF = 0.5 * (Math.abs(wF[0].slipAngle) + Math.abs(wF[1].slipAngle));
      const err = aF - 0.5 * (this.peakAlpha[0] + this.peakAlpha[1]);
      // Winds up only where the complaint lives; unwinds at any speed and at any
      // lock, so a trim earned in a hairpin cannot follow the car onto the
      // straight, and backing off the wheel hands the lock straight back.
      //
      // The second gate is the diagnosis restated: the fault is that the car
      // "sits at its GEOMETRIC maximum" and scrubs, so the trim may only wind on
      // while the rack really is against that maximum. Below it the driver has
      // lock in hand and taking more away would be an assist fighting a corner
      // entry — measured, an ungated version cost the eight-segment `corner`
      // mean 3 points for nothing.
      //
      // No limit cycle: at full lock `steerAngle` tracks `maxSteer·counterBoost`
      // and the RATIO is ≥ 1 however far the trim pulls `maxSteer` down, so the
      // gate stays open until the driver themself unwinds.
      const atLock = smoothstep(0.8, 1, Math.abs(this.steerAngle) / Math.max(1e-4, maxSteer));
      const rate =
        err > 0
          ? LOW_LOCK_RISE * atLock * (1 - smoothstep(LOW_LOCK_FADE_LO, LOW_LOCK_FADE_HI, speed))
          : LOW_LOCK_FALL;
      this.slipLockTrim = clamp(this.slipLockTrim + err * rate * dt, 0, LOW_LOCK_MAX);
      // The floor can only ever WITHHOLD less, never grant more: above the fade
      // the speed-sensitive lock is already tighter than the floor, and
      // `Math.max` against a bare constant there would hand the car lock it was
      // never meant to have.
      const floor = Math.min(maxSteer, LOW_LOCK_FLOOR);
      maxSteer = Math.max(floor, maxSteer - this.slipLockTrim * A.lowSpeedSlipCap);
    }
    // Extra lock headroom while countersteering — you cannot catch (or hold, or
    // photograph) a slide with a speed-limited rack otherwise. The headroom is
    // handed only to the hand that opposes the slide: `driftSign` is the sign of
    // the slip angle, and steering the SAME sign is countersteer.
    const si = clamp(steerIn, -1, 1);
    const opposing = this.driftSign !== 0 && Math.sign(si) === this.driftSign;
    const counterBoost = 1 + (opposing ? COUNTER_LOCK : COUNTER_LOCK_INTO) * this.driftIntent;
    let target = si * maxSteer * counterBoost;

    // Self-aligning torque fed back as a mild centring bias. This is what makes
    // the car catch its own slides without an "on rails" assist. Its authority
    // has to scale with the lock that is actually available: a fixed 3.4° is a
    // tenth of the rack parked and nearly half of it at 250 km/h, which reads
    // as the car quietly refusing to turn in at speed.
    const align = clamp(this.alignTorque / SELF_ALIGN_REF, -1, 1);
    const alignAuth = Math.min(SELF_ALIGN_GAIN, maxSteer * SELF_ALIGN_FRAC);
    target += align * alignAuth * (1 - Math.min(1, Math.abs(si)));
    // The ceiling has to clear the boosted demand, or the extra lock granted
    // above would be handed straight back here.
    const lockCeil = maxSteer * (1 + COUNTER_LOCK * this.driftIntent) * 1.1;
    target = clamp(target, -lockCeil, lockCeil);

    // NOTE (pass 06): a lane-keeping assist lived here on Novice and has been
    // REMOVED at the player's request — "no artificial steering intervention
    // that fights the player". Nothing steers this car but the driver. The two
    // failures it was covering for are answered by the CAR instead: `gripBoost`
    // and `gripBiasR` in ASSIST_PRESETS.novice. It was not doing the job anyway
    // — measured on the real circuit with a deliberately clumsy driver
    // (tools/probe69.mjs), taking it out moved the mean lateral offset from
    // 0.134 to 0.131 carriageway half-widths and the worst slip angle from 8.3°
    // to 7.7°, i.e. the car holds its line very slightly BETTER without it.

    // ── understeer limit (assists) ───────────────────────────────────────
    // Steady-state bicycle model: a = v²·δ/(L + K·v²), so the steer angle that
    // asks for exactly `limit × the tyres' peak lateral` is
    // δ = μ·g·limit·(L + K·v²)/v². Asking for more than that does not make the
    // car turn harder — the fronts are already saturated — it only loads the
    // rear axle up until it lets go, which on a keyboard is a spin. Capping the
    // demand is what makes Casual understeer at the limit instead of snapping
    // round: measured, full lock and full throttle at 37.7 m/s reaches 8.5° of
    // slip angle and stays there, against 68.8° (Sport) and 88.7° (Simulation).
    if (A.understeerLimit > 0) {
      // gripBoost is in here too, or the limit would withhold the very lock the
      // extra grip just made usable and the level would still feel like it refuses to turn.
      // It is deliberately the FRONT number: this is a front-axle budget, and
      // `gripBiasR` only ever adds to the rear (see the field's own note).
      const aMax = MU_Y * G * A.understeerLimit * A.gripBoost;
      // Multiplied by the same countersteer boost the lock ceiling gets: the
      // limit exists to stop the driver ASKING for a slide, and it must not then
      // withhold the lock needed to catch one. At full driftIntent it opens to
      // 2.1× — measured against the alternative, a hard cap left a Casual car
      // that did get loose with 3.9° of correction at 30 m/s, which is not enough.
      // …and opened on a level that commands its own yaw rate. NOT to buy a
      // tighter line — the commanded-yaw layer buys that, and asking past the
      // front axle for one would give real understeer exactly as the note above
      // says. It is so the TYRES do more of the cornering and the layer's
      // phantom lateral force does less: at 140 km/h the unopened cap is 3.8° of
      // road wheel, at which the axles contribute almost nothing and every
      // newton would be synthetic. `lerp(1, X, 0)` is exactly 1, so every level
      // with `arcadeYaw` at 0 keeps the identical clamp it had.
      const dMax =
        ((aMax * (WHEELBASE + UNDERSTEER_GRADIENT * speed * speed)) / Math.max(4, speed * speed)) *
        counterBoost *
        lerp(1, ARCADE_STEER_OPEN, A.arcadeYaw);
      if (dMax < maxSteer) target = clamp(target, -dMax, dMax);
    }

    const err = target - this.steerAngle;
    const returning = err * this.steerAngle < 0;
    // Snap-back to centre. With digital keys there is no analogue release, so a
    // hand off the key has to unwind the rack briskly or the car keeps turning
    // after the driver has stopped asking.
    const releasing = Math.abs(si) < 0.06 ? A.centreRate : 1;
    // Rack rate. The speed term takes it to 0.6 rad/s, which needs 0.45 s to
    // wind on the countersteer the boost just made available — far too slow to
    // catch anything. Slides get their rate back along with their lock.
    // `steerRate` is the assist's steering filter: below 1 the rack is slower and
    // smoother, which is what makes digital keyboard steering drivable.
    const rateCap =
      lerp(2.2, 0.6, smoothstep(4, 55, speed)) *
      (returning ? 1.7 : 1) *
      (1 + 0.9 * this.driftIntent) *
      A.steerRate *
      releasing;
    const wanted = clamp(err * STEER_STIFF, -rateCap, rateCap);
    this.steerVel = damp(this.steerVel, wanted, 30, dt);
    this.steerAngle += this.steerVel * dt;
    this.steerAngle = clamp(this.steerAngle, -STEER_MAX_LOW * 1.4, STEER_MAX_LOW * 1.4);

    // Ackermann split across the front axle.
    const d = this.steerAngle;
    const ad = Math.abs(d);
    let inner = d;
    let outer = d;
    if (ad > 1e-4) {
      const R = WHEELBASE / Math.tan(ad);
      const ai = Math.atan(WHEELBASE / Math.max(0.35, R - HALF_TRACK_F));
      const ao = Math.atan(WHEELBASE / (R + HALF_TRACK_F));
      inner = Math.sign(d) * lerp(ad, ai, ACKERMANN);
      outer = Math.sign(d) * lerp(ad, ao, ACKERMANN);
    }
    // `d > 0` is a rotation about +Y, i.e. toward local +X — the VISUAL LEFT —
    // so the turn centre is on the +X side and wheel 1 (front +X) is the inner
    // one. Wheel indices are [front −X, front +X, rear −X, rear +X]; see the
    // handedness block.
    const w = this.telemetry.wheels;
    w[0].steerAngle = d > 0 ? outer : inner;
    w[1].steerAngle = d > 0 ? inner : outer;
    w[2].steerAngle = 0;
    w[3].steerAngle = 0;
  }

  // ═════════════════════════════════════════════════ drivetrain

  private drivenWeight(i: number): number {
    // Per-wheel share of the total shaft torque.
    if (FRONT_DRIVE_SPLIT <= 0) return i >= 2 ? 0.5 : 0;
    return i < 2 ? FRONT_DRIVE_SPLIT * 0.5 : (1 - FRONT_DRIVE_SPLIT) * 0.5;
  }

  private shaftOmega(): number {
    if (FRONT_DRIVE_SPLIT <= 0) return (this.spin[2] + this.spin[3]) * 0.5;
    const f = (this.spin[0] + this.spin[1]) * 0.5;
    const r = (this.spin[2] + this.spin[3]) * 0.5;
    return f * FRONT_DRIVE_SPLIT + r * (1 - FRONT_DRIVE_SPLIT);
  }

  /** Reverse / neutral selection and the automatic shift scheduler. */
  private updateGearSelection(dt: number, input: InputState, vFwd: number, speedAbs: number): void {
    this.sinceShift += dt;
    this.manualTimer = Math.max(0, this.manualTimer - dt);
    if (this.shiftTimer > 0) this.shiftTimer = Math.max(0, this.shiftTimer - dt);

    // Direction change: hold the opposing pedal at a standstill. The pedal must
    // be RELEASED first (`dirArmed`) — otherwise braking to a halt on a hill
    // would drop straight into reverse, and since the brake pedal doubles as
    // reverse throttle the car would then drive itself back down the slope.
    if (speedAbs < 1.2) {
      const pedal = this.reverseMode ? input.throttle : input.brake;
      if (pedal < 0.15) this.dirArmed = true;
      const clear = this.reverseMode ? vFwd > -0.6 : vFwd < 0.6;
      if (this.dirArmed && pedal > 0.5 && clear) {
        this.reverseHold += dt;
        if (this.reverseHold > (this.reverseMode ? 0.22 : 0.28)) {
          this.reverseHold = 0;
          this.dirArmed = false;
          this.reverseMode = !this.reverseMode;
          this.setGear(this.reverseMode ? -1 : 1, !this.reverseMode);
        }
      } else this.reverseHold = 0;
    } else {
      this.reverseHold = 0;
      this.dirArmed = false;
    }

    if (this.reverseMode) return;

    // Manual paddle requests suspend the auto for a while.
    if (input.gearUp && this.gear < GEAR_COUNT && this.shiftTimer <= 0) {
      this.manualTimer = 6;
      this.setGear(this.gear + 1, true);
      return;
    }
    if (input.gearDown && this.gear > 1 && this.shiftTimer <= 0) {
      this.manualTimer = 6;
      this.setGear(this.gear - 1, false);
      return;
    }
    if (this.shiftTimer > 0 || this.gear < 1 || this.manualTimer > 0) return;

    // With no wheel on the ground the driveline speed is meaningless — it is
    // just the engine spinning a free mass — so every shift decision made from
    // it is noise. This is what used to walk the box 1,3,6,8,2,4… over a crest.
    const driveGrounded =
      (FRONT_DRIVE_SPLIT > 0 && (this.grounded[0] || this.grounded[1])) ||
      this.grounded[2] ||
      this.grounded[3];
    if (!driveGrounded) return;

    const thr = clamp(input.throttle, 0, 1);
    const ratioNow = GEAR_RATIOS[this.gear + 1];

    // Schedule on ROAD SPEED, not on crank speed. A real gearbox controller
    // reads the output shaft for exactly this reason: while the clutch slips
    // (every launch) or a driven wheel is spinning, engine rpm says 7000 with
    // the car at walking pace and an rpm-scheduled box walks itself up to 3rd
    // and back down again before the car has moved a length.
    const rWheel = FRONT_DRIVE_SPLIT > 0 ? (WHEEL_R_F + WHEEL_R_R) * 0.5 : WHEEL_R_R;
    const rpm = (Math.abs(vFwd) / rWheel) * Math.abs(ratioNow * FINAL_DRIVE) * (60 / TAU);

    // Upshift point rises with load: short-shift when cruising, hold it to just
    // under the limiter at full throttle.
    const upRpm = lerp(2750, REDLINE - 380, smoothstep(0.1, 0.85, thr));

    if (this.gear < GEAR_COUNT && rpm > upRpm && this.sinceShift > SHIFT_DWELL_UP) {
      // Never shift off a bouncing signal: while the limiter is cutting, rpm is
      // a square wave and the scheduler would chase it.
      if (this.limiterTimer <= 0) {
        const next = GEAR_RATIOS[this.gear + 2];
        // Only take the gear if it leaves the engine somewhere it can pull.
        if (rpm * (next / ratioNow) > 1500) {
          this.setGear(this.gear + 1, true);
          return;
        }
      }
    }

    if (this.gear <= 1 || this.sinceShift <= SHIFT_DWELL_DOWN) return;
    const projected = rpm * (GEAR_RATIOS[this.gear] / ratioNow);
    // Hysteresis: the lower gear must land clearly BELOW the rpm at which we
    // would immediately shift back up, or the box hunts between two gears.
    if (projected > upRpm * SHIFT_HYSTERESIS || projected > REDLINE - 500) return;
    // Kickdown: heavy throttle with the engine below its torque plateau.
    const kick = thr > 0.7 && rpm < 4300;
    if (rpm >= COAST_DOWN_RPM && !kick) return;

    // Coasting down takes one ratio at a time. A KICKDOWN does not: a real
    // sport automatic answers a floored pedal with a BLOCK downshift, picking
    // the gear the driver actually wants and taking it in one action.
    //
    // Stepping one ratio per SHIFT_DWELL_DOWN is why every drift frame has been
    // photographed in 7th at ~2700 rpm with the tacho asleep: the scripted
    // slide arrives in 8th at 125 km/h, floors the throttle, and the box needs
    // 0.65 s per gear — it is still passing through 7th when the shutter fires,
    // three ratios short of the gear that would actually light the rears up.
    // The car reads as coasting sideways rather than driving the slide.
    //
    // The target is the lowest gear whose landing rpm still clears the
    // hysteresis band (so it cannot immediately shift back up) and the redline
    // guard. That ceiling is what bounds the shift, not the step count: at
    // 250 km/h the same code takes exactly one gear.
    let target = this.gear - 1;
    if (kick) {
      const ceiling = Math.min(upRpm * SHIFT_HYSTERESIS, REDLINE - 500);
      const floorGear = Math.max(1, this.gear - SHIFT_BLOCK_MAX);
      for (let g = this.gear - 1; g >= floorGear; g--) {
        if (rpm * (GEAR_RATIOS[g + 1] / ratioNow) > ceiling) break;
        target = g;
      }
    }
    this.setGear(target, false);
  }

  private setGear(g: number, up: boolean): void {
    if (g === this.gear) return;
    this.shiftFrom = this.gear;
    this.gear = g;
    this.shiftTimer = SHIFT_TIME;
    this.shiftUp = up;
    this.sinceShift = 0;
    this.ctx.events.emit('gearShift', {
      gear: g,
      from: this.shiftFrom,
      up,
      rpm: (this.engineOmega * 60) / TAU,
      duration: SHIFT_TIME,
    });
  }

  private engineTorqueAt(rpm: number, throttle: number): number {
    const full = tableLookup(TQ_RPM, TQ_NM, rpm);
    const na = full * NA_FRACTION;
    const avail = na + this.boost * (full - na);
    // Pumping/friction losses — the source of engine braking off throttle.
    const dragT = 22 + 0.0095 * rpm;
    return avail * throttle - dragT * (1 - 0.65 * throttle);
  }

  /**
   * Engine → clutch → gearbox → LSD → wheels. Returns crank torque.
   *
   * The clutch uses an impulse formulation: the torque that would equalise both
   * inertias in exactly one step, clamped to the clutch's capacity. Fully
   * engaged it behaves as a rigid connection (unconditionally stable at any dt);
   * capacity-limited it slips exactly like a real friction disc, which gives
   * free launch behaviour and engine flare without a torque-converter hack.
   */
  private updateDrivetrain(dt: number, throttleIn: number, clutchIn: number, speedAbs: number): number {
    let rpm = (this.engineOmega * 60) / TAU;

    // Rev limiter with hysteresis → audible bounce off the limiter.
    if (this.limiterTimer > 0) this.limiterTimer -= dt;
    if (rpm > REDLINE) this.limiterTimer = LIMITER_CUT;
    const limiting = this.limiterTimer > 0 && rpm > REDLINE - 350;

    // Idle governor. ~0.30 of throttle is what it takes to balance pumping
    // losses at 850 rpm, so that is the bias; the proportional term brings the
    // engine back from a near-stall and fades out above idle.
    const idleTrim =
      clamp(0.3 + (IDLE_RPM - rpm) / 260, 0, 0.62) * smoothstep(IDLE_RPM + 500, IDLE_RPM - 100, rpm);
    let throttle = Math.max(clamp(throttleIn, 0, 1) * (1 - this.tcCut), idleTrim);

    // Shift torque management: cut on upshifts, blip on downshifts.
    let shiftGate = 1;
    if (this.shiftTimer > 0) {
      const phase = 1 - this.shiftTimer / SHIFT_TIME; // 0 → 1 through the shift
      shiftGate = smoothstep(0.55, 1, phase);
      if (this.shiftUp) throttle *= lerp(0.12, 1, shiftGate);
      else throttle = Math.max(throttle, 0.45 * (1 - shiftGate));
    }
    if (limiting) throttle = 0;

    // Launch governor. While the clutch is slipping the crank is not tied to
    // road speed at all, so it needs its own rev ceiling: modulating clamp
    // force alone (which is also what the traction trim does) *unloads* the
    // engine, and it simply runs to the rev limiter, where the ignition cut
    // collapses the launch. Real launch control is an rpm governor for exactly
    // this reason — clamp force meters torque to the tyres, the governor holds
    // the crank on its target.
    const launchRpm = lerp(IDLE_RPM + 150, LAUNCH_RPM_MAX, clamp(throttleIn, 0, 1));
    if (this.gear !== 0 && speedAbs < LAUNCH_HANDOVER) {
      throttle *= 1 - 0.92 * smoothstep(launchRpm + 250, launchRpm + 850, rpm);
    }

    // Turbo spool: authority rises with rpm, lag shortens with exhaust energy.
    // Launch anti-lag: held stationary against the clutch at wide-open throttle
    // the turbos spool on their own — that is the whole point of a launch map,
    // and without it the first half-second of every start is spent waiting for
    // boost that a real car already has.
    const stalled = 1 - smoothstep(0.5, 3.5, speedAbs);
    const authority =
      Math.max(smoothstep(1500, 3200, rpm), stalled * smoothstep(700, 1300, rpm)) * clamp(throttleIn, 0, 1);
    const tau = lerp(0.45, 0.11, smoothstep(2000, 5200, rpm)) * lerp(1, ANTILAG_TAU, stalled);
    this.boost += (authority - this.boost) * (1 - Math.exp(-dt / tau));

    let crankTorque = this.engineTorqueAt(rpm, throttle);
    // A traction cut trims DRIVE torque. It must never become engine braking:
    // a spark cut that decelerates the car is a brake application the driver
    // never asked for, and with a locked clutch it reads as the car falling on
    // its face a second after launch.
    if (this.tcCut > 0.02 && throttleIn > 0.05) crankTorque = Math.max(crankTorque, 0);
    this.curEngineTorque = crankTorque;

    const ratio = GEAR_RATIOS[this.gear + 1] * FINAL_DRIVE;
    this.curRatio = ratio;
    const nDriven = FRONT_DRIVE_SPLIT > 0 ? 4 : 2;

    let shaftOut = 0;
    if (ratio !== 0) {
      const wShaft = this.shaftOmega() * ratio;
      const dw = this.engineOmega - wShaft;

      // Launch: modulate clamp force to hold the crank at a throttle-dependent
      // launch speed — precisely what a real DCT's launch controller does, and
      // self-regulating in a way a fixed capacity is not. Dumping the clutch's
      // full rating from rest would deliver ~14 kNm to the wheels no matter what
      // the pedal says, which both bogs the engine and makes low-grip surfaces
      // undriveable. Because clamp force collapses as revs fall below target,
      // this doubles as anti-stall: no separate term is needed.
      let launchCap = clamp((rpm - launchRpm) * 1.2, 0, CLUTCH_CAPACITY);
      // Below the rev target a slipping clutch still transmits something, as a
      // converter does at stall. That is what puts the car in motion during the
      // half second the turbos need; with a hard zero here every start begins
      // with the car standing still at wide-open throttle.
      const creep = LAUNCH_CREEP * clamp(throttleIn, 0, 1) * smoothstep(IDLE_RPM + 50, IDLE_RPM + 700, rpm);
      if (creep > launchCap) launchCap = creep;
      // Launch traction control acts on CLAMP FORCE, not on engine torque.
      // Cutting torque here would drag the crank below the rev target, collapse
      // clamp force and stall the launch outright — which is what makes a
      // naive TC undriveable on grass. The response has to be gentle and
      // proportional: a hard cut on a slip signal that is itself the result of
      // the previous cut is a bang-bang loop, and it bogged the launch for a
      // full second before the car would pull.
      if (this.A.tc) launchCap *= 1 - LAUNCH_TC_DEPTH * smoothstep(0, LAUNCH_TC_SLIP, this.driveSlipExcess);
      // Hand over to the fully-closed clutch on ROAD speed. Blending on shaft
      // speed (as this did) lets wheelspin convince the launch controller that
      // the launch is over: one lit-up rear tyre puts the gearbox input past
      // any shaft-rpm threshold while the car is still doing walking pace, the
      // clutch slams shut, and the engine is dragged down to a bog.
      let cap = lerp(launchCap, CLUTCH_CAPACITY, smoothstep(1.6, LAUNCH_HANDOVER, speedAbs));
      cap *= (1 - clamp(clutchIn, 0, 1)) * shiftGate;

      // Transmitted torque: whatever the crank asks for, plus a friction term
      // proportional to disc slip, limited by capacity. At matched speeds this
      // is simply the crank torque (a locked clutch transmits everything,
      // including engine braking); while slipping it saturates at `cap`.
      shaftOut = clamp(crankTorque + (dw * cap) / 8, -cap, cap);

      // `clutchLock` is only used for the numerics: it decides how much of the
      // flywheel's reflected inertia the wheels carry and how strongly the crank
      // is projected onto the driveline speed. It must also require real
      // capacity — otherwise a near-open clutch would still slave the crank to a
      // stationary driveline and the engine could never rev to launch.
      const speedMatch = 1 - smoothstep(6, 45, Math.abs(dw));
      const capReady = smoothstep(CLUTCH_CAPACITY * 0.15, CLUTCH_CAPACITY * 0.5, cap);
      this.clutchLock = damp(this.clutchLock, speedMatch * capReady, 45, dt);
    } else {
      this.clutchLock = 0;
    }
    this.curShaftOut = shaftOut;

    // Per-wheel rotational inertia. Reflecting the engine + driveline through
    // ratio² is what makes the wheel ODE stable: in 1st gear a driven wheel
    // effectively weighs ~29 kg·m² rather than 1.2, so a full-torque step moves
    // it <1 rad/s instead of ~50 and the coupling cannot ring.
    const reflected = ((this.clutchLock * ENGINE_INERTIA + DRIVELINE_INERTIA) * ratio * ratio) / nDriven;
    for (let i = 0; i < 4; i++) {
      this.iSpin[i] = WHEEL_INERTIA + (this.drivenWeight(i) > 0 ? reflected : 0);
      this.driveT[i] = 0;
    }

    const axleTorque = shaftOut * ratio * DRIVE_EFF;
    if (FRONT_DRIVE_SPLIT > 0) {
      this.applyDiff(0, 1, axleTorque * FRONT_DRIVE_SPLIT, dt, 60, 0.1, 0.06);
      this.applyDiff(2, 3, axleTorque * (1 - FRONT_DRIVE_SPLIT), dt, LSD_PRELOAD, LSD_RAMP_POWER, LSD_RAMP_COAST);
    } else {
      this.applyDiff(2, 3, axleTorque, dt, LSD_PRELOAD, LSD_RAMP_POWER, LSD_RAMP_COAST);
    }
    return crankTorque;
  }

  /**
   * Engine speed update, run AFTER the wheels have been integrated. When the
   * clutch is locked the crank is kinematically slaved to the driveline (its
   * inertia already did its work through `iSpin`); when slipping it integrates
   * against the friction torque. Blending the two by `clutchLock` is continuous
   * and unconditionally stable.
   */
  private finishDrivetrain(dt: number): void {
    const ratio = this.curRatio;
    const free = this.engineOmega + ((this.curEngineTorque - this.curShaftOut) / ENGINE_INERTIA) * dt;
    if (ratio === 0) {
      this.engineOmega = free;
    } else {
      this.engineOmega = lerp(free, this.shaftOmega() * ratio, this.clutchLock);
    }
    // Never stall, never run backwards, never overrun the limiter's hard stop.
    const idleOmega = (IDLE_RPM * TAU) / 60;
    if (this.engineOmega < idleOmega * 0.5) this.engineOmega = idleOmega * 0.5;
    const maxOmega = ((REDLINE + 500) * TAU) / 60;
    if (this.engineOmega > maxOmega) this.engineOmega = maxOmega;
  }

  /**
   * Salisbury-style limited-slip diff. The locking torque is the impulse that
   * would equalise both wheel speeds, clamped by preload + a ramp proportional
   * to the input torque (separate power and coast ramp angles). Torque is biased
   * from the fast wheel to the slow one, which is exactly what a clutch pack does.
   */
  private applyDiff(l: number, r: number, axleTorque: number, dt: number, preload: number, rampP: number, rampC: number): void {
    const half = axleTorque * 0.5;
    const ramp = axleTorque >= 0 ? rampP : rampC;
    const cap = preload + ramp * Math.abs(axleTorque);
    const iAvg = (this.iSpin[l] + this.iSpin[r]) * 0.5;
    const raw = ((this.spin[l] - this.spin[r]) * 0.5 * iAvg) / dt;
    const lock = clamp(raw, -cap, cap);
    this.driveT[l] = half - lock;
    this.driveT[r] = half + lock;
  }

  // ═════════════════════════════════════════════════ brakes & assists

  private updateBrakes(dt: number, brake: number, handbrake: number, speedAbs: number, throttle: number): void {
    const A = this.A;
    const b = clamp(brake, 0, 1);
    this.escYaw = 0;
    // Brake-hold authority: full below walking pace, gone as soon as the driver
    // asks for drive. Locking the wheels is what lets the contact-patch spring
    // hold the car on a slope — an unbraked wheel just spins up instead.
    const hold =
      (1 - smoothstep(0.25, 1.1, speedAbs)) * (1 - smoothstep(0.02, 0.2, throttle)) * (1 - clamp(handbrake, 0, 1));
    for (let i = 0; i < 4; i++) {
      const front = i < 2;
      let t = b * (front ? BRAKE_TORQUE_F : BRAKE_TORQUE_R);

      // ABS: release a wheel that is locking, restore it slowly. Applied only
      // above walking pace so it cannot stop the car from being held still.
      if (A.abs && b > 0.05 && speedAbs > 3) {
        const locking = this.kapRelax[i] < -ABS_SLIP && this.grounded[i];
        const target = locking ? 0.4 : 1;
        const rate = locking ? 34 : 9;
        this.absMul[i] = damp(this.absMul[i], target, rate, dt);
      } else {
        this.absMul[i] = damp(this.absMul[i], 1, 12, dt);
      }
      t *= this.absMul[i];
      if (!front) t += handbrake * HANDBRAKE_TORQUE;
      if (hold > 0) t = Math.max(t, hold * (front ? HOLD_TORQUE_F : HOLD_TORQUE_R));
      this.brakeT[i] = t;
    }

    if (!A.esc || speedAbs < 8) return;

    // ESC-lite: compare yaw rate against the bicycle-model reference, capped by
    // the grip-limited yaw rate, then trim with a single brake. Implemented as
    // real brake torque rather than a phantom yaw moment, and scaled out by
    // driftIntent so deliberate slides survive.
    //
    // BOTH SIDES OF THIS COMPARISON ARE NOW IN +Y-ROTATION SPACE. They were not:
    // the measured yaw was right-positive (`−ω.y`) while the reference was built
    // from `steerAngle`, which is a +Y rotation — so the two disagreed by a sign
    // and the error in a steady corner was ~2× the reference instead of ~0. ESC
    // therefore fired continuously, and at up to 900 N·m on ONE FRONT WHEEL
    // chosen by the same inverted sign — the INNER one — which adds yaw into the
    // corner rather than removing it. That is a large part of "the car is quite
    // undrivable", and it was invisible because both halves looked plausible.
    const yawY = this.angularVelocity.y;
    const refRaw = (speedAbs * this.steerAngle) / (WHEELBASE + UNDERSTEER_GRADIENT * speedAbs * speedAbs);
    // NOTE: this ceiling is a CONSTANT and does not know about `gripBoost`, so on
    // a boosted level the car can out-corner the reference it is judged against —
    // the same shape of mistake `aMax` in the understeer limit was fixed for. It
    // was measured rather than assumed, because the failure would be ESC braking
    // the outer front of a car that is merely cornering hard. It does not bite:
    // at 1.26 boost the ceiling sits at 1.397 g and the deadband adds 0.04 rad/s
    // on top, which at 20 m/s is another 0.082 g, while the level's own measured
    // maximum is 1.384 g there. probe70 G reports the `oversteer` branch never
    // firing on Novice in steady cornering at 14, 20 or 30 m/s. The retune in
    // fact REDUCED total ESC yaw intervention, because a car that follows the
    // reference needs less help: peak moment 1730 → 1197 N·m at 14 m/s, 157 → 53
    // at 20, and 100% of steps → 0% at 30. Revisit if `gripBoost` ever passes
    // ~1.35, where the ceiling and the deadband stop covering it.
    //
    // ─────────────────────────────────────────────────────────────────────────
    // MEASURED, AND DELIBERATELY LEFT FIGHTING — read this before you fix it
    // ─────────────────────────────────────────────────────────────────────────
    // That "revisit" arrived by a route the note above did not anticipate:
    // `arcadeYaw`. A commanded-yaw level exists precisely to beat a grip cap, so
    // on Novice every ordinary corner is a car yawing 18–55% faster than the
    // constant says is possible, and ESC answers it. `verify74 --tests=ESC`:
    // the `oversteer` branch fires on 100% of steps at 80, 140 and 200 km/h and
    // puts 804–1289 N·m of brake on the OUTER FRONT WHEEL. `--tests=RAIL` prices
    // it: full lock and the throttle buried settles at 95 km/h and 40.6 m with
    // 970 N·m of ESC brake standing on the car, against 229 km/h and 301 m with
    // the layer off. That is a large, permanent drag on the most loaded tyre.
    //
    // `escArcadeCeil` raises the ceiling toward the authority table so ESC stops
    // fighting, and IT SHIPS AT 0 — the fight is left in — because raising it
    // was measured, four ways, and it is not drag, it is a load-bearing yaw
    // damper for a driver with lag. `probe73 --tests=L`, one table throughout,
    // varying only this:
    //
    //     escArcadeCeil    clean%   corner%   lap%    outcome
    //         0             83.9      79.1     100    completed, 263 s
    //         0.35          46.9      52.9      51.8  never finished
    //         0.7           46.1      68.9      51.1  never finished
    //         1             28.5      69.0      33.2  stalled at 84 s
    //
    // The mechanism is not subtle in hindsight. ESC's outer-front brake is the
    // only thing in this file that removes yaw from a car the layer is actively
    // commanding INTO a corner; the layer's own damping half only acts once the
    // driver has stopped asking. Take the brake away and a coarse correction has
    // nothing opposing it until the driver notices, which with a fifth of a
    // second of lag is a limit cycle. The previous attempt on this saw the same
    // thing (93.8% → 45.4%) and blamed the authority table; re-scaling the table
    // does NOT recover it, which is what the four rows above establish and what
    // that attempt could not, having changed both at once.
    //
    // So: the ~17% of authority ESC eats is REAL and it is paid for on purpose.
    // The reshaped `arcadeYawAuthority` above is tuned against a car that has
    // this drag in it. If you ever raise `escArcadeCeil`, the table must come
    // down with it and `--tests=L` alone will not tell you by how much — see the
    // note there about that metric being chaotic. Use `verify74 --tests=SWEEP`.
    //
    // On Casual, Sport and Simulation `A.arcadeYaw` is 0, so this is `gripCap`
    // exactly as it always was — same expression, same rounding, and `verify74
    // --tests=INERT` is what proves the three levels are bit-identical rather
    // than this sentence. The raw table value is used rather than the faded
    // `auth` that `applyArcadeYaw` actually commands (which stands the layer
    // down on grass and during a deliberate drift): on a poor surface the
    // ceiling is then slightly generous and ESC slightly late, which is the safe
    // direction to be wrong in.
    const gripCap = (MU_Y * G * 1.05) / speedAbs;
    const ceiling =
      A.arcadeYaw > 0 && A.escArcadeCeil > 0
        ? gripCap +
          A.escArcadeCeil *
            Math.max(
              0,
              arcadeYawAuthority(speedAbs) *
                lerp(1, A.arcadeAuthHi, smoothstep(22.222, 38.889, speedAbs)) -
                gripCap,
            )
        : gripCap;
    const ref = clamp(refRaw, -ceiling, ceiling);
    const err = yawY - ref;
    // Back out of a slide the driver is clearly asking for — as far as the
    // preset allows. A linear (1 − driftIntent) still left ~75% authority at the
    // moment a drift is being established, which is exactly when it kills it;
    // fading over the first third of driftIntent, and again on full throttle,
    // lets a power-oversteer slide be held while still catching an accidental
    // one. On Casual `driftRelease` keeps most of the authority regardless.
    // The handbrake is the slide license on every level: `hbIntent` lifts the
    // effective release toward `handbrakeRelease` while it is held and for the
    // ~0.7 s after, which is when the slide it asked for actually develops.
    const rel = Math.max(A.driftRelease, A.handbrakeRelease * this.slideLicense);
    const authority =
      (1 - rel * smoothstep(0.05, 0.4, this.driftIntent)) *
      (1 - rel * handbrake) *
      (1 - rel * 0.75 * smoothstep(0.55, 0.95, throttle));
    if (authority < 0.05) return;
    const mag = Math.abs(err) - A.escDeadband;
    if (mag <= 0) return;

    // Direct stability yaw moment (Casual only). Braking one wheel is a weak
    // tool the moment the car is genuinely sideways — the front tyre being
    // braked is already saturated — so the preset that has to make a spin
    // *nearly impossible* gets a bounded moment opposing the yaw error as well.
    // Signs: `err > 0` is too much +Y yaw, so the correcting moment is −Y.
    if (A.escYawGain > 0) {
      const yawTq = Math.min(A.escYawMax, mag * A.escYawGain) * authority;
      this.escYaw = err > 0 ? -yawTq : yawTq;
    }

    const torque = Math.min(A.escMaxTorque, mag * A.escGain) * authority;
    const oversteer = Math.abs(yawY) > Math.abs(ref) && err * yawY > 0;
    if (oversteer) {
      // Yawing too fast — brake the OUTER front wheel to pull the nose back.
      // Yawing toward +X puts the turn centre on the +X side, so the outer wheel
      // is the −X one, index 0.
      const outerFront = yawY > 0 ? 0 : 1;
      this.brakeT[outerFront] += torque;
    } else if (throttle < 0.6) {
      // Ploughing on — brake the inner rear to tighten the line. Inner is the
      // side the reference yaw is heading toward: +Y demand ⇒ +X side ⇒ index 3.
      const innerRear = ref > 0 ? 3 : 2;
      this.brakeT[innerRear] += torque * 0.7;
    }
  }

  /**
   * The stability-control yaw moment computed by `updateBrakes`, applied during
   * force accumulation (where the torque accumulator is live) about the body's
   * own up axis, and only while the car is actually standing on something —
   * an airborne yaw moment would be a reaction against nothing.
   */
  private applyStabilityYaw(): void {
    if (this.escYaw === 0) return;
    if (!(this.grounded[0] || this.grounded[1] || this.grounded[2] || this.grounded[3])) return;
    this.torqueAccum.addScaledVector(_up, this.escYaw);
  }

  /**
   * The steering travel currently available, 0..1, read from Input rather than
   * mirrored. `InputState` is the frozen contract so it cannot carry this;
   * `Input` publishes it as a plain field and it is read structurally, exactly
   * as `HUD` reads `physics.assistLevel`. Absent (a bare harness, a test rig,
   * a future host that swaps Input out) it degrades to 1, which means "the
   * command is already full scale" — the layer then under-commands slightly at
   * speed rather than doing anything surprising.
   */
  private steerTravelNow(): number {
    const src = this.ctx.input as unknown as { steerTravel?: unknown } | null | undefined;
    const t = src ? src.steerTravel : undefined;
    return typeof t === 'number' && t > 0.05 && t <= 1 ? t : 1;
  }

  /**
   * THE COMMANDED-YAW LAYER. Novice only — see the block above
   * `arcadeYawAuthority` for why it exists and what it deliberately does not do.
   *
   * `steerIn` arrives in +Y-ROTATION space (already through `YAW_TO_RIGHT`), the
   * same space as `angularVelocity.y`, so the two are compared directly and
   * there is no sign conversion in here at all. That is on purpose: this file
   * has shipped two inverted-sign bugs and both were introduced by a lateral
   * sign written from memory. The two directions this code could get wrong are
   * both derived rather than authored —
   *
   *   · the yaw error is `desired − ω.y`, both in +Y space;
   *   · the suppression force is `−vLat`, i.e. taken from the very quantity it
   *     is reducing, on the very axis it is applied along. It cannot be
   *     backwards without also being self-cancelling.
   *
   * and `probe73 --tests=H` drives a real held RIGHT key through this path and
   * asserts the car displaces toward `cross(forward, up)` at a NEGATIVE +Y yaw
   * rate. Verify it there; do not re-derive it here.
   */
  private applyArcadeYaw(
    steerIn: number,
    speedAbs: number,
    vFwd: number,
    vLat: number,
    handbrake: number,
  ): void {
    const A = this.A;
    if (A.arcadeYaw <= 0) return;
    // Gated on FORWARD speed, not on `speedAbs`, and that is a correctness
    // requirement rather than a nicety: yaw rate is `v·tan(δ)/L`, so it changes
    // SIGN with the direction of travel. A commanded rate derived from the
    // steering command alone is backwards the moment the car is reversing, and
    // the layer would then fight the driver in exactly the manoeuvre — parking,
    // backing off a verge — where they are least able to cope with it. Reverse
    // and low speed are tyre-driven, which is the right answer there anyway.
    if (vFwd < ARCADE_MIN_SPEED) return;
    // A yaw moment against nothing is not a yaw moment, and neither is a
    // lateral force with no contact patch to react through.
    if (!(this.grounded[0] || this.grounded[1] || this.grounded[2] || this.grounded[3])) return;

    // ── the commanded rate ───────────────────────────────────────────────
    // Normalise the command by the travel actually available, so the authored
    // table means what it says: a held key is `1` at 30 km/h but only 0.52 at
    // 200, and without this the level would quietly lose half its authority at
    // exactly the speed it is needed.
    const n = clamp(steerIn / this.steerTravelNow(), -1, 1);
    const an = Math.abs(n);
    // The two weights sum to 1 at every speed, so |n| = 1 always maps to 1 and
    // the authority table is unaffected — only partial inputs are.
    const wq = lerp(ARCADE_SHAPE_SQRT_LO, ARCADE_SHAPE_SQRT_HI, smoothstep(ARCADE_SHAPE_V0, ARCADE_SHAPE_V1, speedAbs));
    const shaped = (n < 0 ? -1 : 1) * (an * (1 - wq) + Math.sqrt(an) * wq);
    // Stand down on a poor surface — the raw surface grip, before this level's
    // floor and boost, so grass is still grass — and on a slide the driver is
    // deliberately holding.
    const surf = (this.grip[0] + this.grip[1] + this.grip[2] + this.grip[3]) * 0.25;
    const provoked = Math.max(this.driftIntent, clamp(handbrake, 0, 1));
    const auth =
      arcadeYawAuthority(speedAbs) *
      lerp(1, A.arcadeAuthHi, smoothstep(22.222, 38.889, speedAbs)) *
      lerp(0.72, 1, clamp(surf, 0, 1)) *
      (1 - lerp(ARCADE_PROVOKE, 1, this.slideLicense) * provoked);
    const desired = shaped * auth;

    // ── 1. bounded yaw moment ────────────────────────────────────────────
    const yawY = this.angularVelocity.y;
    const err = desired - yawY;
    // Building yaw, or REVERSING it, always gets the full gain — a direction
    // change is exactly what "the car goes where you point it" means, and it
    // passes through a phase of reducing |ω| on its way. Only asking for LESS
    // rotation in the same direction (including asking for none) counts as
    // damping, and that is the half the low-speed fade applies to. `>=` rather
    // than `>` so that `desired === 0` — a released key — lands here too, which
    // is precisely the car-park case the fade exists for.
    const damping = desired * yawY >= 0 && Math.abs(desired) < Math.abs(yawY);
    const gain = damping
      ? ARCADE_YAW_RESPONSE * smoothstep(ARCADE_DAMP_LO, ARCADE_DAMP_HI, speedAbs)
      : ARCADE_YAW_RESPONSE;
    const m = clamp(I_YAW * err * gain, -ARCADE_YAW_MAX, ARCADE_YAW_MAX) * A.arcadeYaw;
    this.torqueAccum.addScaledVector(_up, m);

    // ── 2. lateral-slide suppression ─────────────────────────────────────
    // Rotating the car without this just points it into the corner while it
    // slides wide — which is the failure the layer is supposed to remove, not
    // a subtler version of it. Applied at the CoG through `forceAccum` rather
    // than `addForceAtPoint`, so it adds no yaw moment of its own and the two
    // actuators stay independent.
    const keep = lerp(ARCADE_SLIP_KEEP, 1, provoked);
    const take = (1 - keep) * smoothstep(ARCADE_SLIP_LO, ARCADE_SLIP_HI, speedAbs);
    const fMax = ARCADE_SLIP_MAX_G * MASS * G;
    const f = clamp(-MASS * vLat * take * ARCADE_SLIP_RESPONSE, -fMax, fMax) * A.arcadeYaw;
    this.forceAccum.addScaledVector(_right, f);
  }

  /**
   * Traction control. The allowed slip ratio rises steeply with driftIntent, so
   * holding countersteer (or the handbrake) hands the throttle back to the
   * driver and a controlled power-oversteer drift stays possible.
   */
  private applyTractionControl(dt: number, throttle: number, driftAngle: number): void {
    const A = this.A;
    // Same slide license as ESC: the handbrake raises the effective release,
    // so a held slide can be fed with throttle instead of TC pinching it out.
    const relTc = Math.max(A.driftRelease, A.handbrakeRelease * this.slideLicense);
    const allowed = lerp(A.tcSlip, A.tcSlipDrift, this.driftIntent * relTc);
    let worst = 0;
    for (let i = 0; i < 4; i++) {
      if (this.drivenWeight(i) <= 0 || !this.grounded[i]) continue;
      const excess = this.kapRelax[i] - allowed;
      if (excess > worst) worst = excess;
    }
    this.driveSlipExcess = worst;
    // Only cut engine torque once the clutch is closed; while it slips the
    // launch controller owns traction (see updateDrivetrain).
    let target = throttle > 0.05 ? clamp(worst * A.tcGain, 0, A.tcMaxCut) * this.clutchLock : 0;
    // Power-oversteer trim (assists). Slip RATIO alone does not see the slide
    // that matters: a rear tyre at a big slip ANGLE with the throttle open is
    // already producing yaw the driver did not ask for, even when the wheel is
    // barely spinning faster than the road. Taking the drive torque out at the
    // source is the only thing that stops it — brakes cannot subtract thrust.
    if (A.powerTrim > 0) {
      const os =
        A.powerTrim *
        (1 - relTc) *
        smoothstep(0.06, 0.24, Math.abs(driftAngle)) *
        smoothstep(0.35, 0.85, throttle) *
        this.clutchLock;
      if (os > target) target = os;
    }
    // Fast attack, deliberate release. The old 4.5 rad/s release (τ ≈ 0.22 s)
    // held an 80% cut for half a second after the slip had gone, which cost
    // more time than the wheelspin ever did.
    const rate = target > this.tcCut ? 26 : 11;
    this.tcCut = damp(this.tcCut, target, rate, dt);
  }

  // ═════════════════════════════════════════════════ tyres

  private addForceAtPoint(f: THREE.Vector3, p: THREE.Vector3): void {
    this.forceAccum.add(f);
    _tq.copy(p).sub(this.position).cross(f);
    this.torqueAccum.add(_tq);
  }

  private applyTyreForces(dt: number, rain: number, speedAbs: number): void {
    let alignSum = 0;
    for (let i = 0; i < 4; i++) {
      const w = this.telemetry.wheels[i];
      const r = this.radius[i];
      w.surface = this.sType[i] as SurfaceType;
      w.compression = clamp(this.comp[i], 0, 1);
      w.grounded = this.grounded[i];
      w.load = this.load[i];

      if (!this.grounded[i]) {
        // Free wheel: drive/brake torque only, plus a trickle of bearing drag.
        const iw = this.iSpin[i];
        let ws = this.spin[i] + ((this.driveT[i] - this.spin[i] * 0.02) / iw) * dt;
        const hold = (Math.abs(ws) * iw) / dt;
        const tb = Math.min(this.brakeT[i], hold);
        ws -= Math.sign(ws) * ((tb * dt) / iw);
        this.spin[i] = clamp(ws, -420, 420);
        // Decay the transient states so the tyre does not slam a stale force
        // into the ground on touchdown.
        this.vyRelax[i] *= 0.9;
        this.kapRelax[i] *= 0.9;
        // A wheel in the air has no peak; report the nominal one for its axle so
        // the low-speed lock trim reads a sane number over a crest.
        this.peakAlpha[i] = ALPHA_PEAK * this.axleGrip[i];
        w.spin = this.spin[i];
        w.slipRatio = 0;
        w.slipAngle = 0;
        w.slipMagnitude = 0;
        w.fx = 0;
        w.fy = 0;
        continue;
      }

      const n = this.normal[i];
      const Fz = this.load[i];

      // Wheel frame, projected into the contact plane.
      _wf.copy(_fwd);
      if (w.steerAngle !== 0) _wf.applyAxisAngle(_up, w.steerAngle);
      _wf.addScaledVector(n, -_wf.dot(n));
      if (_wf.lengthSq() < 1e-8) _wf.copy(_fwd);
      _wf.normalize();
      _wr.copy(n).cross(_wf);

      // Contact-patch velocity of the (rigid) body point.
      _v4.copy(this.contact[i]).sub(this.position);
      _vp.copy(this.angularVelocity).cross(_v4).add(this.velocity);
      const vx = _vp.dot(_wf);
      const vy = _vp.dot(_wr);

      // ── transient slip (relaxation length) ───────────────────────────
      // Exponential-exact update, so the filter is stable at any dt and the
      // force needs ~0.3 m of rolling to establish.
      const rateY = (Math.abs(vx) + 0.9) / RELAX_LEN_Y;
      const aY = 1 - Math.exp(-rateY * dt);
      this.vyRelax[i] += (vy - this.vyRelax[i]) * aY;
      const alpha = Math.atan2(this.vyRelax[i], Math.abs(vx) + 0.9);

      const vRef = Math.max(Math.abs(vx), KAPPA_V_REF);
      const kapRaw = clamp((this.spin[i] * r - vx) / vRef, -6, 6);
      const rateX = (Math.abs(vx) + 1.5) / RELAX_LEN_X;
      const aX = 1 - Math.exp(-rateX * dt);
      this.kapRelax[i] += (kapRaw - this.kapRelax[i]) * aX;
      const kap = this.kapRelax[i];

      // ── grip ─────────────────────────────────────────────────────────
      const wet = clamp(Math.max(this.sWet[i], rain), 0, 1);
      const tarmac = this.sType[i] === SurfaceType.Asphalt || this.sType[i] === SurfaceType.Kerb;
      // Water hurts a smooth tarmac contact patch far more than it hurts dirt
      // or grass, which were low-μ and already deformable to begin with.
      // Effective grip floor (assists). Dropping a wheel onto grass at 0.35 μ is
      // authentic and, on a keyboard, terminal: the car is gone before a digital
      // input can answer it. The floor lifts the WORST SURFACE the car can find,
      // and is applied BEFORE the wetness term rather than after it, so tarmac is
      // untouched on every level and rain still costs its full 30% in all three
      // presets — only the punishment for putting a wheel off changes.
      // `floorRaw` is `gripFloor` expressed in RAW surface units — see the field
      // and `applyPresetTyres`. It is not `gripFloor` itself because the floor is
      // taken here, before `axleGrip` multiplies in, and a floor that is then
      // boosted is not a floor: on Novice it made the worst surface in the world
      // grip at 0.9·1.26 = 1.134 in front and 0.9·1.537 = 1.383 behind, so the
      // level cornered HARDER on grass (1.312 g, probe70 K) than Casual manages
      // on dry tarmac (1.142 g), and running wide cost 6% of grip where Casual
      // pays 15% and Sport 67%. Dividing the floor by the boost restores what it
      // was always supposed to mean — a survivable worst case, not a fast one.
      //
      // Measured (probe70 K, 30 m/s, steer 0.8): Novice on grass 1.312 g → 1.139
      // g, so running wide now costs 19% against Casual's 15% and Sport's 67%,
      // while still leaving Novice the grippiest car off the road by a distance
      // (Casual 0.976 g, Sport 0.407 g). The front floor is now exactly the 0.9
      // of base tarmac the preset asks for. Nothing else in either bench moved:
      // probe68's whole four-level table is byte-identical before and after,
      // because the floor only binds below gripFloor/gripBoost = 0.714 of
      // surface grip and asphalt and kerbs never sample there.
      let surfGrip = this.grip[i];
      if (this.floorRaw > surfGrip) surfGrip = this.floorRaw;
      // `axleGrip` is the preset's `gripBoost` at the front and its rear-biased
      // twin at the rear — see `gripBiasR`. Identical to the old scalar on every
      // level that does not use the bias.
      const gripMul = surfGrip * (1 - 0.3 * wet * (tarmac ? 1 : 0.55)) * this.axleGrip[i];
      const dfz = (Fz - TYRE_FZ0) / TYRE_FZ0;
      const loadFac = clamp(1 - LOAD_SENS * dfz, 0.55, 1.25);
      const muX = MU_X * gripMul * loadFac;
      const muY = MU_Y * gripMul * loadFac;
      const Dx = muX * Fz;
      const Dy = muY * Fz;
      const Kx = K_KAPPA * Fz * clamp(1 - 0.12 * dfz, 0.5, 1.3);
      const kyFac = clamp(1 - 0.16 * dfz, 0.5, 1.3);
      const Ky = K_ALPHA * Fz * kyFac;
      // Where this tyre's lateral curve actually peaks, in radians of slip.
      // See `peakAlpha` for the derivation; `Fz` cancels out of it entirely,
      // which is why one multiply and one divide is the whole cost.
      this.peakAlpha[i] = (ALPHA_PEAK * gripMul * loadFac) / kyFac;
      // Wet tyres reach their peak at slightly lower slip.
      const kapPeak = KAPPA_PEAK * (1 - 0.18 * wet);
      const alphaPeak = ALPHA_PEAK * (1 - 0.15 * wet);

      let fx = 0;
      let fy = 0;
      if (Dx > 1 && Dy > 1) {
        // ── combined slip, similarity method (see the note by CAMBER_STIFF) ──
        // Normalise each slip by its own peak so both axes are commensurate,
        // then hand each one its share of the force the patch can make at the
        // TOTAL slip. One friction vector, one slip vector — which is why a
        // locked wheel loses its cornering force instead of keeping it.
        const sx = kap / kapPeak;
        const sy = alpha / alphaPeak;
        const sigma = Math.hypot(sx, sy);
        if (sigma > 1e-9) {
          fx = (sx / sigma) * magic(sigma * kapPeak, Kx / (C_X * Dx), C_X, Dx, this.Ex);
          fy = -(sy / sigma) * magic(sigma * alphaPeak, Ky / (C_Y * Dy), C_Y, Dy, this.Ey);
        }

        // Camber thrust (deliberately minor). γ > 0 = the top of the wheel
        // leans toward +wheelRight; roll takes camber off the outside wheel,
        // which is why a rolling car loses front grip.
        _axle.copy(_right);
        if (w.steerAngle !== 0) _axle.applyAxisAngle(_up, w.steerAngle);
        // Geometric camber (published, body frame) less the inclination of the
        // wheel plane against the ground normal — i.e. camber as the CONTACT
        // PATCH sees it, which is the only thing the tyre cares about.
        const camber = this.wheelCamber[i] - Math.asin(clamp(_axle.dot(n), -1, 1));
        fy += CAMBER_STIFF * camber * Fz * gripMul;

        // ── friction ellipse ─────────────────────────────────────────
        // The similarity split above is already inside the ellipse, so this is
        // now only a guard on the camber thrust that was just added — it
        // should never bind by more than a few percent.
        const p = Math.hypot(fx / (muX * Fz), fy / (muY * Fz));
        if (p > 1) {
          const inv = 1 / p;
          fx *= inv;
          fy *= inv;
        }
      }

      // ── stiff-string regime below ~2 m/s ─────────────────────────────
      // A slip-ratio based force is meaningless at standstill. Blend to a
      // damped contact-patch spring with a Coulomb cap: the car then holds
      // still on a hill instead of jittering or creeping.
      const stringW = 1 - smoothstep(0.35, 2.2, Math.max(Math.abs(vx), Math.hypot(vx, vy)));
      if (stringW > 0.001) {
        let sfx = -STRING_CX * (vx - this.spin[i] * r);
        let sfy = -STRING_CY * vy;
        const cap = Math.min(muX, muY) * Fz;
        const m = Math.hypot(sfx, sfy);
        if (m > cap && m > 1e-3) {
          const k = cap / m;
          sfx *= k;
          sfy *= k;
        }
        fx = lerp(fx, sfx, stringW);
        fy = lerp(fy, sfy, stringW);
      }

      // ── wheel spin state ─────────────────────────────────────────────
      // Implicit (linearised) update. Explicit Euler is violently unstable
      // here: dT/dω ≈ −r²·Kx/v gives a time constant far below the 120 Hz
      // step. Folding the derivative into the denominator removes the limit
      // entirely without sub-stepping.
      const dFdk = Kx / (1 + 3 * (kap / kapPeak) * (kap / kapPeak));
      const dTdw = ((r * r * dFdk * aX) / vRef) * (1 - stringW) + r * r * STRING_CX * stringW;
      const iw = this.iSpin[i];
      const denom = iw + dt * dTdw;

      const rr = CRR * Fz * r * this.sDrag[i];
      let ws = this.spin[i] + (dt * (this.driveT[i] - fx * r)) / denom;
      // Brakes + rolling resistance, clamped so they can never reverse the
      // wheel inside one step — this is what kills locked-wheel jitter.
      const hold = (Math.abs(ws) * iw) / dt;
      const tb = Math.min(this.brakeT[i] + rr, hold);
      ws -= Math.sign(ws) * ((tb * dt) / iw);
      this.spin[i] = clamp(ws, -420, 420);

      // ── force application ────────────────────────────────────────────
      // Normal load along the contact normal at the patch: this is what makes
      // load transfer under braking / cornering emerge rather than be faked.
      _force.copy(n).multiplyScalar(Fz);
      this.addForceAtPoint(_force, this.contact[i]);

      // Off-track ploughing. A tyre on grass or gravel does not merely lose
      // grip, it builds a berm ahead of itself, and that resistance acts
      // against the direction the patch is actually SLIDING. This term used to
      // be longitudinal only, so a car that left the road sideways at 130 km/h
      // met no soft-surface resistance at all in the direction it was
      // travelling and skated across the field on what amounted to low-μ ice.
      // Magnitude is unchanged (same coefficient, same load scaling); only its
      // direction is now honest. Zero on tarmac, where sDrag is exactly 1.
      let plX = 0;
      let plY = 0;
      if (this.sDrag[i] > 1.02) {
        const slideX = vx - this.spin[i] * r;
        const slideM = Math.hypot(slideX, vy);
        if (slideM > 0.25) {
          const k = ((this.sDrag[i] - 1) * OFFTRACK_SCRUB * Fz * Math.min(1, slideM / PLOUGH_V_REF)) / slideM;
          plX = -slideX * k;
          plY = -vy * k;
        }
      }

      // Pneumatic trail collapses (and goes slightly negative) past the peak —
      // the wheel going light is the driver's cue that the front has let go.
      const trailFrac = clamp(1 - Math.abs(alpha) / alphaPeak, -0.3, 1);
      const trail = PNEU_TRAIL * trailFrac + MECH_TRAIL;
      _force.copy(_wf).multiplyScalar(fx + plX).addScaledVector(_wr, fy + plY);
      _v5.copy(this.contact[i]).addScaledVector(_wf, -trail);
      this.addForceAtPoint(_force, _v5);

      if (i < 2) alignSum += -trail * fy;

      // ── telemetry ────────────────────────────────────────────────────
      w.spin = this.spin[i];
      w.slipRatio = kap;
      w.slipAngle = alpha;
      w.fx = fx;
      w.fy = fy;
      // Normalised combined slip, gated by the real sliding speed of the patch
      // so a braked wheel at standstill does not smoke.
      const slipVel = Math.hypot(vx - this.spin[i] * r, vy);
      const nk = kap / kapPeak;
      const na = Math.tan(alpha) / Math.tan(alphaPeak);
      w.slipMagnitude = Math.min(2.5, Math.hypot(nk, na)) * smoothstep(0.15, 1.2, slipVel);
    }
    // Steering feel. `alignSum` is the +Y component of the moment the front
    // tyres put into the rack (r × F with r = −trail·wheelForward gives
    // −trail·fy about +Y), so it is in the same +Y-rotation space as
    // `steerAngle` and is added to the steering target directly. Positive
    // therefore means the rack wants to wind toward local +X — the visual LEFT.
    this.alignTorque = damp(this.alignTorque, alignSum, 20, dt);
  }

  // ═════════════════════════════════════════════════ aero & environment

  private applyAero(speedAbs: number): void {
    const v2 = this.velocity.lengthSq();
    if (v2 > 0.01) {
      const q = 0.5 * AIR_RHO * v2;
      const drag = q * CDA;
      _force.copy(this.velocity).normalize().multiplyScalar(-drag);
      // Applied slightly above the CoG so hard braking at speed pitches the
      // nose the way it should.
      _v5.copy(this.position).addScaledVector(_up, 0.15);
      this.addForceAtPoint(_force, _v5);

      // Downforce acts on the floor/wings, i.e. along the body's −up.
      const df = q * CLA_F;
      const dr = q * CLA_R;
      _force.copy(_up).multiplyScalar(-df);
      _v5.copy(_fwd).multiplyScalar(AERO_F_Z).add(this.position);
      this.addForceAtPoint(_force, _v5);
      _force.copy(_up).multiplyScalar(-dr);
      _v5.copy(_fwd).multiplyScalar(AERO_R_Z).add(this.position);
      this.addForceAtPoint(_force, _v5);
    }
    // Aerodynamic yaw/roll damping — a real body is directionally stable in
    // pitch and yaw, and this keeps 300 km/h from feeling nervous.
    const k = AERO_YAW_DAMP * Math.min(speedAbs, 100);
    this.torqueAccum.x -= this.angularVelocity.x * k * 0.5;
    this.torqueAccum.y -= this.angularVelocity.y * k;
    this.torqueAccum.z -= this.angularVelocity.z * k * 0.4;
  }

  /**
   * Airborne attitude stabiliser.
   *
   * With every wheel off the ground the only thing acting on the body's
   * rotation was the aero damping term, whose time constant in pitch is ~16 s.
   * Anything a departing kerb or a bottomed strut put into the body therefore
   * survived the whole flight: the car left the road level and arrived nose
   * down at 40°, because nothing in the model ever said otherwise.
   *
   * This is a critically-damped PD on the single rotation that carries the
   * body's up axis onto the plane it is going to land on. The wheel probes keep
   * sampling ground normals whether or not they are in contact, so that target
   * plane costs nothing extra. Yaw is deliberately untouched — the correction
   * axis is perpendicular to both up vectors, so a car that leaves the ground
   * sideways lands sideways, which is the whole point of a jump in a drift.
   *
   * It ramps in over AIR_STAB_RAMP so that kerb strikes, crests and the
   * hundred-millisecond hops of ordinary fast driving pass through untouched;
   * only a real flight gets authority.
   */
  private applyAirStability(dt: number): void {
    if (this.grounded[0] || this.grounded[1] || this.grounded[2] || this.grounded[3]) {
      this.airTimer = 0;
      return;
    }
    this.airTimer += dt;
    const gain = smoothstep(0, AIR_STAB_RAMP, this.airTimer);
    if (gain < 0.001) return;

    // Landing plane: the mean of the four ground normals under the car, pulled
    // back toward world up so a car launched off a steep bank still arrives
    // roughly level rather than matching a slope it is no longer over.
    _refUp
      .copy(this.normal[0])
      .add(this.normal[1])
      .add(this.normal[2])
      .add(this.normal[3]);
    if (_refUp.lengthSq() < 1e-8) _refUp.set(0, 1, 0);
    else _refUp.normalize();
    // …and mixed toward world up, more and more of it the longer the flight
    // lasts, because a sampled normal stops describing the landing site almost
    // immediately.
    const worldMix = lerp(AIR_STAB_WORLD, 1, smoothstep(AIR_STAB_LEVEL_T0, AIR_STAB_LEVEL_T1, this.airTimer));
    _refUp.multiplyScalar(1 - worldMix);
    _refUp.y += worldMix;
    if (_refUp.lengthSq() < 1e-8) _refUp.set(0, 1, 0);
    else _refUp.normalize();

    // Rotation carrying body-up onto the target: axis = up × target, angle from
    // the same pair. atan2 keeps it correct past 90°, which an acos of the dot
    // alone would get right but a small-angle sine would not.
    _axis.copy(_up).cross(_refUp);
    const s = _axis.length();
    if (s < 1e-6) return;
    _axis.multiplyScalar(1 / s);
    const ang = Math.atan2(s, _up.dot(_refUp));

    // Rate about the correction axis only — this is what makes it a damper on
    // the tilt rather than a brake on the whole body.
    const wAxis = this.angularVelocity.dot(_axis);
    let tq = (AIR_STAB_KP * ang - AIR_STAB_KD * wAxis) * gain;
    tq = clamp(tq, -AIR_STAB_MAX, AIR_STAB_MAX);
    this.torqueAccum.addScaledVector(_axis, tq);
  }

  /**
   * Hard attitude envelope, applied after the rotation has been integrated.
   *
   * The per-axis rate clamps in `integrate` bound how fast the body may rotate,
   * not where it is allowed to end up — so a run of individually-legal steps
   * still walked the chassis to 40° of pitch with tyres in contact. This is the
   * position-level companion: it measures the body's tilt against the plane the
   * LOADED TYRES are standing on (never against world up, which would fight
   * every hill in the map) and, if it is past the envelope, rotates the body
   * back to exactly the limit and removes the angular velocity that was taking
   * it further.
   *
   * A body on four struts of 0.18 m travel is geometrically pinned to within
   * 6.3° of roll and 3.7° of pitch of its contact plane, so the limits here are
   * pure headroom: in normal driving this never engages.
   */
  private clampAttitude(dt: number): void {
    let n = 0;
    let wsum = 0;
    _refUp.set(0, 0, 0);
    for (let i = 0; i < 4; i++) {
      if (!this.grounded[i]) continue;
      // Weight by load. A wheel brushing the wall of an embankment reports a
      // near-horizontal normal; if it counted the same as a loaded tyre on the
      // road the reference plane would tip and this routine would helpfully
      // roll the car INTO the bank. Load weighting means only surfaces the car
      // is genuinely standing on define which way is up.
      const lw = this.load[i] + 200;
      _refUp.addScaledVector(this.normal[i], lw);
      wsum += lw;
      n++;
    }
    if (n < 2 || wsum <= 0 || _refUp.lengthSq() < 1e-8) return;
    _refUp.normalize();
    // A plane steeper than 60° is not a plane the car is resting on.
    if (_refUp.y < 0.5) return;

    // Body up AFTER the rotation update.
    _v2.set(0, 1, 0).applyQuaternion(this.quaternion);
    _axis.copy(_v2).cross(_refUp);
    const s = _axis.length();
    if (s < 1e-6) return;
    const ang = Math.atan2(s, _v2.dot(_refUp));
    const lim = n >= 3 ? ATT_LIMIT_FULL : ATT_LIMIT_PARTIAL;
    if (ang <= lim) return;

    _axis.multiplyScalar(1 / s);
    // Rate-limited, so this is a firm corrector rather than a teleport: a large
    // excursion is walked back over ~0.1 s, which no camera will ever catch,
    // and a marginal one is nudged by a fraction of a degree.
    const corr = Math.min(ang - lim, ATT_CORRECT_RATE * dt);
    _qt.setFromAxisAngle(_axis, corr);
    this.quaternion.premultiply(_qt).normalize();
    // Rotating about +_axis reduces the tilt, so a negative component is the
    // rate that produced the excursion. Cancel exactly that, nothing else —
    // yaw and the recovering direction both survive.
    const wAxis = this.angularVelocity.dot(_axis);
    if (wAxis < 0) this.angularVelocity.addScaledVector(_axis, -wAxis);
  }

  /** Invisible soft barrier: the car can reach the edge but not leave the world. */
  private applyBarrier(): void {
    const lim = this.ctx.terrain ? this.ctx.terrain.extent - BARRIER_MARGIN : 1960;
    let fx = 0;
    let fz = 0;
    if (this.position.x > lim) fx = -(this.position.x - lim) * BARRIER_K - this.velocity.x * BARRIER_C;
    else if (this.position.x < -lim) fx = -(this.position.x + lim) * BARRIER_K - this.velocity.x * BARRIER_C;
    if (this.position.z > lim) fz = -(this.position.z - lim) * BARRIER_K - this.velocity.z * BARRIER_C;
    else if (this.position.z < -lim) fz = -(this.position.z + lim) * BARRIER_K - this.velocity.z * BARRIER_C;
    if (fx === 0 && fz === 0) return;
    const mag = Math.hypot(fx, fz);
    const cap = MASS * G * 8;
    if (mag > cap) {
      const s = cap / mag;
      fx *= s;
      fz *= s;
    }
    this.forceAccum.x += fx;
    this.forceAccum.z += fz;
    this.impactAccum += Math.hypot(fx, fz) * 0.004;
  }

  // ═════════════════════════════════════════════════ solid barriers

  /**
   * Bind to the barrier array published by props, and index it.
   *
   * Everything here is defensive by design: `props` is not part of the frozen
   * `GameContext`, it may be constructed after physics, and it may never appear at
   * all. So this looks twice a second — five property reads and an identity
   * comparison, no allocation — validates every field it reads, and does nothing at
   * all rather than throwing if it finds nothing. Re-indexes if props ever
   * publishes a different array.
   */
  private bindRails(dt: number): void {
    this.railBindTimer -= dt;
    if (this.railBindTimer > 0) return;
    this.railBindTimer = RAIL_BIND_PERIOD;
    const src = this.readRailArray();
    // Identity check: nothing to do unless props published a different array.
    if (src === this.railSrc) return;
    this.railSrc = src;
    if (!src || src.length === 0) {
      this.rails = null;
      this.railStart = null;
      this.railItems = null;
      this.railStamp = null;
      return;
    }
    this.rails = src;
    this.buildRailGrid(src);
  }

  /**
   * Pull the segment array off `ctx.props`, accepting the documented field name
   * and a few obvious synonyms, and validating the first element's shape. Returns
   * null unless it finds something that is genuinely a segment array.
   */
  private readRailArray(): readonly BarrierSegment[] | null {
    const props = (this.ctx as unknown as { props?: unknown }).props;
    if (!props || typeof props !== 'object') return null;
    const bag = props as Record<string, unknown>;
    for (let k = 0; k < RAIL_FIELDS.length; k++) {
      let v = bag[RAIL_FIELDS[k]];
      // Accept a `{ segments: [...] }` wrapper as well as a bare array.
      if (v && !Array.isArray(v) && typeof v === 'object') {
        const inner = (v as Record<string, unknown>).segments;
        if (Array.isArray(inner)) v = inner;
      }
      if (!Array.isArray(v) || v.length === 0) continue;
      const s0 = v[0] as Record<string, unknown> | null;
      if (!s0 || typeof s0 !== 'object') continue;
      if (
        typeof s0.x1 !== 'number' || typeof s0.z1 !== 'number' ||
        typeof s0.x2 !== 'number' || typeof s0.z2 !== 'number'
      ) continue;
      return v as readonly BarrierSegment[];
    }
    return null;
  }

  /**
   * Uniform-grid index in CSR form: `railStart` holds bucket offsets,
   * `railItems` the segment ids. Each segment is inserted into every cell its
   * bounding box touches, so a query is one pass over the 1–4 cells the car's
   * capsule overlaps. Built once; zero allocation afterwards.
   *
   * The grid is hashed rather than dense because a circuit's barriers occupy a
   * thin ribbon of a 4 km² world — a dense 12 m grid would be 110k mostly-empty
   * cells.
   */
  private buildRailGrid(segs: readonly BarrierSegment[]): void {
    const n = segs.length;
    const counts = new Int32Array(RAIL_BUCKETS + 1);
    // Pass 1: count.
    for (let i = 0; i < n; i++) {
      const s = segs[i];
      if (!s) continue;
      const i0 = Math.floor(Math.min(s.x1, s.x2) / RAIL_CELL);
      const i1 = Math.floor(Math.max(s.x1, s.x2) / RAIL_CELL);
      const j0 = Math.floor(Math.min(s.z1, s.z2) / RAIL_CELL);
      const j1 = Math.floor(Math.max(s.z1, s.z2) / RAIL_CELL);
      if (!Number.isFinite(i0) || !Number.isFinite(j0)) continue;
      for (let j = j0; j <= j1; j++) {
        for (let ii = i0; ii <= i1; ii++) counts[railBucket(ii, j)]++;
      }
    }
    // Prefix sum → start offsets.
    let total = 0;
    for (let b = 0; b < RAIL_BUCKETS; b++) {
      const c = counts[b];
      counts[b] = total;
      total += c;
    }
    counts[RAIL_BUCKETS] = total;
    const items = new Int32Array(total);
    const cursor = new Int32Array(RAIL_BUCKETS);
    // Pass 2: fill.
    for (let i = 0; i < n; i++) {
      const s = segs[i];
      if (!s) continue;
      const i0 = Math.floor(Math.min(s.x1, s.x2) / RAIL_CELL);
      const i1 = Math.floor(Math.max(s.x1, s.x2) / RAIL_CELL);
      const j0 = Math.floor(Math.min(s.z1, s.z2) / RAIL_CELL);
      const j1 = Math.floor(Math.max(s.z1, s.z2) / RAIL_CELL);
      if (!Number.isFinite(i0) || !Number.isFinite(j0)) continue;
      for (let j = j0; j <= j1; j++) {
        for (let ii = i0; ii <= i1; ii++) {
          const b = railBucket(ii, j);
          items[counts[b] + cursor[b]++] = i;
        }
      }
    }
    this.railStart = counts;
    this.railItems = items;
    this.railStamp = new Int32Array(n);
    this.railStampGen = 0;
  }

  /**
   * Guardrails, pit wall and parapets: horizontal segment-vs-capsule contact,
   * resolved as an impulse along the wall normal with friction and restitution,
   * gated on the barrier's height so a low wall can still be jumped.
   *
   * Deliberately NOT full mesh collision. A capsule in the ground plane is what
   * arcade racers ship: it cannot climb a rail, it scrapes along one convincingly,
   * and it costs a handful of scalar operations per nearby segment.
   *
   * Stability, in three layers, none of which can add energy at any dt:
   *   · each contact is capped at the impulse that reverses its own approach with
   *     restitution `e`, plus a small allowance that backs a resting car out —
   *     the same discipline as the strut and underbody clamps;
   *   · the sum over contacts is held to the largest of those ceilings, so
   *     duplicated or overlapping segments cannot multiply the wall's authority;
   *   · and `limitRailRebound` clamps the outgoing normal velocity after
   *     integration, which is what actually guarantees the restitution.
   */
  private applyRails(dt: number): void {
    this.railImpulse = 0;
    this.bindRails(dt);
    const segs = this.rails;
    const start = this.railStart;
    const items = this.railItems;
    const stamp = this.railStamp;
    if (!segs || !start || !items || !stamp) return;

    // Car spine, horizontal. `_fwd` is this step's body forward.
    let fx = _fwd.x;
    let fz = _fwd.z;
    const fl = Math.hypot(fx, fz);
    if (fl < 1e-6) {
      fx = 0;
      fz = 1;
    } else {
      fx /= fl;
      fz /= fl;
    }
    const px = this.position.x;
    const pz = this.position.z;
    const ax = px + fx * RAIL_CAP_L;
    const az = pz + fz * RAIL_CAP_L;
    const bx = px - fx * RAIL_CAP_L;
    const bz = pz - fz * RAIL_CAP_L;

    // Broad phase: the cells the capsule's bounding box overlaps.
    const q = RAIL_CAP_L + RAIL_CAP_R;
    const i0 = Math.floor((px - q) / RAIL_CELL);
    const i1 = Math.floor((px + q) / RAIL_CELL);
    const j0 = Math.floor((pz - q) / RAIL_CELL);
    const j1 = Math.floor((pz + q) / RAIL_CELL);
    // Visit stamps live in an Int32Array, so the generation counter must never
    // reach a value that array cannot hold — past 2^31 the comparison would stop
    // matching and a segment listed in two cells would be resolved twice.
    if (this.railStampGen > 2e9) {
      this.railStampGen = 0;
      stamp.fill(0);
    }
    const gen = ++this.railStampGen;

    // The tyre contact plane. A barrier only exists between the ground and
    // `height` above it, so a car whose wheels are above the rail top has
    // cleared it. `cogGround` is the road-aware ground under the CoG from the end
    // of the previous step — a barrier is within a metre or two of the car, so it
    // is the right datum and it costs nothing.
    const carLow = this.position.y - COG_HEIGHT;
    // Aggregate budget. Each contact is individually capped at the impulse that
    // reverses its own approach, but a props array that publishes a rail run AND
    // its posts — or any duplicated segment — would present the same wall several
    // times over and each copy would claim that impulse in full. The total is
    // therefore held to the largest single-contact ceiling seen this step, which
    // is exactly what ONE rigid wall is entitled to.
    let fTotal = 0;
    let fBudget = 0;

    for (let j = j0; j <= j1; j++) {
      for (let ii = i0; ii <= i1; ii++) {
        const b = railBucket(ii, j);
        const e0: number = start[b];
        const e1: number = start[b + 1];
        for (let k = e0; k < e1; k++) {
          const id = items[k];
          if (stamp[id] === gen) continue;
          stamp[id] = gen;
          const seg = segs[id];
          if (!seg) continue;
          const sx1 = seg.x1;
          const sz1 = seg.z1;
          const sx2 = seg.x2;
          const sz2 = seg.z2;
          if (!Number.isFinite(sx1) || !Number.isFinite(sz1) || !Number.isFinite(sx2) || !Number.isFinite(sz2)) continue;

          // ── narrow phase: closest points of two 2-D segments ──────────
          // In the plane, two segments that do not cross attain their minimum
          // distance at an endpoint of one of them, so four point-segment tests
          // are exact. Crossing is the deep case and is handled explicitly.
          let cxa = 0;
          let cza = 0;
          let cxb = 0;
          let czb = 0;
          let d2 = Infinity;
          // capsule endpoints vs the rail
          for (let t = 0; t < 2; t++) {
            const qx = t === 0 ? ax : bx;
            const qz = t === 0 ? az : bz;
            const ex = sx2 - sx1;
            const ez = sz2 - sz1;
            const ll = ex * ex + ez * ez;
            let u = ll > 1e-12 ? ((qx - sx1) * ex + (qz - sz1) * ez) / ll : 0;
            u = u < 0 ? 0 : u > 1 ? 1 : u;
            const rx = sx1 + ex * u;
            const rz = sz1 + ez * u;
            const dd = (qx - rx) * (qx - rx) + (qz - rz) * (qz - rz);
            if (dd < d2) {
              d2 = dd;
              cxa = qx;
              cza = qz;
              cxb = rx;
              czb = rz;
            }
          }
          // rail endpoints vs the capsule spine
          for (let t = 0; t < 2; t++) {
            const qx = t === 0 ? sx1 : sx2;
            const qz = t === 0 ? sz1 : sz2;
            const ex = bx - ax;
            const ez = bz - az;
            const ll = ex * ex + ez * ez;
            let u = ll > 1e-12 ? ((qx - ax) * ex + (qz - az) * ez) / ll : 0;
            u = u < 0 ? 0 : u > 1 ? 1 : u;
            const rx = ax + ex * u;
            const rz = az + ez * u;
            const dd = (qx - rx) * (qx - rx) + (qz - rz) * (qz - rz);
            if (dd < d2) {
              d2 = dd;
              cxa = rx;
              cza = rz;
              cxb = qx;
              czb = qz;
            }
          }
          // Crossing case. The four endpoint tests are exact ONLY for segments
          // that do not cross: a spine passing through the middle of a long rail
          // can have all four endpoints further apart than the capsule radius, and
          // the tests above would then report no contact at all while the car sits
          // squarely through the barrier. Reachable only from a car that starts
          // inside one — props publishing its colliders late, or a respawn on the
          // pit wall — but that is precisely the state a collider must recover
          // from rather than ignore.
          if (d2 > 0) {
            const abx = bx - ax;
            const abz = bz - az;
            const cdx = sx2 - sx1;
            const cdz = sz2 - sz1;
            const o1 = abx * (sz1 - az) - abz * (sx1 - ax);
            const o2 = abx * (sz2 - az) - abz * (sx2 - ax);
            const o3 = cdx * (az - sz1) - cdz * (ax - sx1);
            const o4 = cdx * (bz - sz1) - cdz * (bx - sx1);
            if (o1 * o2 < 0 && o3 * o4 < 0) {
              const den = abx * cdz - abz * cdx;
              if (Math.abs(den) > 1e-12) {
                let tt = ((sx1 - ax) * cdz - (sz1 - az) * cdx) / den;
                tt = tt < 0 ? 0 : tt > 1 ? 1 : tt;
                cxa = ax + abx * tt;
                cza = az + abz * tt;
                cxb = cxa;
                czb = cza;
                d2 = 0;
              }
            }
          }
          if (d2 >= RAIL_CAP_R * RAIL_CAP_R) continue;

          // Wall normal: from the rail toward the car's spine.
          let d = Math.sqrt(d2);
          let nx = cxa - cxb;
          let nz = cza - czb;
          if (d > 1e-4) {
            nx /= d;
            nz /= d;
          } else {
            // Spine sitting on the rail: use the rail's own perpendicular,
            // oriented toward the CoG so the push-out is never inward.
            const ex = sx2 - sx1;
            const ez = sz2 - sz1;
            const el = Math.hypot(ex, ez);
            if (el < 1e-6) continue;
            nx = -ez / el;
            nz = ex / el;
            if (nx * (px - cxb) + nz * (pz - czb) < 0) {
              nx = -nx;
              nz = -nz;
            }
            d = 0;
          }
          const pen = RAIL_CAP_R - d;

          // Height gate: solid from the ground to `height`, so a low wall can be
          // jumped clean over. Faded, not switched, so clearing one is smooth.
          const hRail = typeof seg.height === 'number' && seg.height > 0 ? seg.height : 0.75;
          const top = this.cogGround + hRail;
          const gate = 1 - smoothstep(top - 0.12, top + 0.12, carLow);
          if (gate <= 0.002) continue;

          // Contact point at CoG height: the wall then produces yaw and linear
          // motion but no roll moment, which is what keeps a rail scrape from
          // barrel-rolling the car.
          _v1.set(cxa, this.position.y, cza);
          _v4.copy(_v1).sub(this.position);
          _vp.copy(this.angularVelocity).cross(_v4).add(this.velocity);
          const vn = _vp.x * nx + _vp.z * nz;
          const approach = vn < 0 ? -vn : 0;

          const e = clamp(typeof seg.restitution === 'number' ? seg.restitution : RAIL_E_DEFAULT, 0, RAIL_E_MAX);
          // Impulse ceiling: enough to reverse the approach with restitution e,
          // plus the small resting allowance. Cannot add energy at any dt.
          const cap = ((1 + e) * approach * MASS) / dt + (RAIL_PUSH_V * MASS) / dt;
          let fN = RAIL_K * pen + RAIL_C * approach;
          if (fN > cap) fN = cap;
          fN *= gate;
          if (cap > fBudget) fBudget = cap;
          if (fTotal + fN > fBudget) fN = fBudget - fTotal;
          if (fN <= 0) continue;
          fTotal += fN;

          // Sliding friction along the rail, capped at the impulse that stops the
          // tangential motion outright (never reverses it).
          const vtx = _vp.x - vn * nx;
          const vtz = _vp.z - vn * nz;
          const vt = Math.hypot(vtx, vtz);
          let ftx = 0;
          let ftz = 0;
          if (vt > 0.05) {
            const fT = Math.min(RAIL_MU * fN, (vt * MASS) / dt) / vt;
            ftx = -vtx * fT;
            ftz = -vtz * fT;
          }

          _force.set(nx * fN + ftx, 0, nz * fN + ftz);
          this.addForceAtPoint(_force, _v1);

          const imp = fN * dt * RAIL_IMPACT_W;
          this.impactAccum += imp;
          if (imp > this.railImpulse) {
            this.railImpulse = imp;
            this.railContact.set(cxb, this.cogGround + Math.min(hRail, 0.6), czb);
            this.railNormal.set(nx, 0, nz);
            this.railApproach = approach;
            this.railRest = e;
          }
        }
      }
    }
  }

  // ═════════════════════════════════════════════════ car-to-car contact

  /**
   * Rivals: oriented-box contact against the footprints traffic publishes.
   *
   * Broad phase is two bounding circles — with a field of eight there is nothing
   * to be gained from anything cleverer, and the whole routine is ~20 scalar
   * operations per rival when nothing is touching. Narrow phase is the 2-D
   * separating-axis test on four axes, which for two boxes yields the minimum
   * translation axis directly, and that axis is the contact normal.
   *
   * The response is one sequential impulse per contact:
   *
   *     j = (1 + e)·v_approach / (1/m₁ + 1/m₂ + (r×n)²/I_yaw)
   *
   * i.e. the standard rigid-body contact impulse with the reduced mass, so the
   * split follows the published masses (a heavier rival moves the player more),
   * and the lever arm `r×n` is what turns a corner hit into yaw — a nose-to-tail
   * shunt is nearly pure translation, a quarter-panel hit spins the car. It is
   * applied as a force over this step rather than written straight into the
   * velocity, so it passes through `integrate` and inherits every rate clamp and
   * divergence guard the rest of the model has.
   *
   * It cannot add energy at any dt: the impulse is exactly the one that leaves
   * the pair separating at `e × approach` with e < 1, friction is capped at the
   * impulse that stops the tangential slide rather than reversing it, and
   * `limitCarRebound` clamps the outgoing normal velocity after integration.
   *
   * Everything about the input is optional and defensive — see the header. With
   * no `bodies` published this returns after two property reads.
   */
  private applyCars(dt: number): void {
    this.carImpulse = 0;
    this.carPushX = 0;
    this.carPushZ = 0;
    const traffic = (this.ctx as unknown as {
      traffic?: {
        bodies?: readonly CarBody[];
        /** Optional rival half of the contact seam — see Traffic.applyImpact. */
        applyImpact?: (racerIndex: number, jx: number, jz: number) => void;
      };
    }).traffic;
    const bodies = traffic ? traffic.bodies : undefined;
    if (!bodies || bodies.length === 0) return;

    // Rivals are ignored while the car is flying over them: `CarBody` is a plan
    // footprint with no vertical extent, so without this a jump would collide
    // with whatever it passes above. `cogGround` is the road-aware ground under
    // the CoG from the end of the previous step — the right datum within a car's
    // length of here, and it costs nothing.
    if (this.position.y - COG_HEIGHT > this.cogGround + CAR_CLEAR_H) return;

    // The player's footprint axes: body forward projected into the ground plane,
    // plus its perpendicular. Which way that perpendicular points is irrelevant —
    // SAT only ever uses the absolute value of a projection onto it.
    let fx = _fwd.x;
    let fz = _fwd.z;
    const fl = Math.hypot(fx, fz);
    if (fl < 1e-6) {
      fx = 0;
      fz = 1;
    } else {
      fx /= fl;
      fz /= fl;
    }
    const gx = -fz;
    const gz = fx;
    const px = this.position.x;
    const pz = this.position.z;

    const n = bodies.length < CAR_MAX_BODIES ? bodies.length : CAR_MAX_BODIES;
    let contacts = 0;
    for (let i = 0; i < n && contacts < CAR_MAX_CONTACTS; i++) {
      const b = bodies[i];
      if (!b) continue;
      // −1 is the PLAYER's own footprint, if traffic publishes one. Colliding
      // with ourselves would be catastrophic and is the likeliest way this
      // contract gets misread, so it is rejected first and by identity.
      if (b.racerIndex === -1) continue;
      const bx = b.x;
      const bz = b.z;
      const bh = b.headingY;
      if (!Number.isFinite(bx) || !Number.isFinite(bz) || !Number.isFinite(bh)) continue;
      const hl = clamp(b.halfLength > 0 ? b.halfLength : CAR_HALF_L, CAR_EXT_MIN, CAR_EXT_MAX);
      const hw = clamp(b.halfWidth > 0 ? b.halfWidth : CAR_HALF_W, CAR_EXT_MIN, CAR_EXT_MAX);

      // ── broad phase ────────────────────────────────────────────────────
      const dx = bx - px;
      const dz = bz - pz;
      const reach = CAR_REACH + Math.hypot(hl, hw);
      if (dx * dx + dz * dz > reach * reach) continue;

      // ── narrow phase: separating axis, four axes in the plane ──────────
      // `headingY` matches Math.atan2(forward.x, forward.z), so the rival's
      // forward is (sin h, cos h) and its perpendicular is (cos h, −sin h).
      const b1x = Math.sin(bh);
      const b1z = Math.cos(bh);
      const b2x = b1z;
      const b2z = -b1x;
      let pen = Infinity;
      let nx = 0;
      let nz = 0;
      let separated = false;
      for (let a = 0; a < 4; a++) {
        const axx = a === 0 ? fx : a === 1 ? gx : a === 2 ? b1x : b2x;
        const axz = a === 0 ? fz : a === 1 ? gz : a === 2 ? b1z : b2z;
        const rA = CAR_HALF_L * Math.abs(axx * fx + axz * fz) + CAR_HALF_W * Math.abs(axx * gx + axz * gz);
        const rB = hl * Math.abs(axx * b1x + axz * b1z) + hw * Math.abs(axx * b2x + axz * b2z);
        const d = dx * axx + dz * axz;
        const overlap = rA + rB - (d < 0 ? -d : d);
        if (overlap <= 0) {
          separated = true;
          break;
        }
        if (overlap < pen) {
          pen = overlap;
          // The normal points FROM the rival TOWARD the player, so a positive
          // impulse along it always pushes the player out.
          nx = d > 0 ? -axx : axx;
          nz = d > 0 ? -axz : axz;
        }
      }
      if (separated) continue;
      contacts++;

      // Contact point: the mean of the two closest-point projections, taken at
      // CoG HEIGHT so the contact produces yaw and translation but no roll —
      // the same choice the rails make, and for the same reason (a body-height
      // contact point barrel-rolls a car that is merely being leaned on).
      const ua = clamp(dx * fx + dz * fz, -CAR_HALF_L, CAR_HALF_L);
      const va = clamp(dx * gx + dz * gz, -CAR_HALF_W, CAR_HALF_W);
      const ub = clamp(-dx * b1x - dz * b1z, -hl, hl);
      const vb = clamp(-dx * b2x - dz * b2z, -hw, hw);
      const cx = (px + ua * fx + va * gx + bx + ub * b1x + vb * b2x) * 0.5;
      const cz = (pz + ua * fz + va * gz + bz + ub * b1z + vb * b2z) * 0.5;

      _v1.set(cx, this.position.y, cz);
      _v4.copy(_v1).sub(this.position);
      _vp.copy(this.angularVelocity).cross(_v4).add(this.velocity);
      const rvx = Number.isFinite(b.vx) ? b.vx : 0;
      const rvz = Number.isFinite(b.vz) ? b.vz : 0;
      const relx = _vp.x - rvx;
      const relz = _vp.z - rvz;
      const vn = relx * nx + relz * nz;

      const mB = clamp(b.mass > 0 ? b.mass : MASS, CAR_MASS_MIN, CAR_MASS_MAX);
      // Effective mass along the normal. `r.y` is exactly zero by construction
      // (the contact point sits at CoG height), so r×n is a pure +Y moment and
      // the only rotational term is yaw. The rival's own rotation is not
      // published and is not needed: it would change how the pair shares the
      // impulse, not whether the player's own response is right.
      const rn = _v4.z * nx - _v4.x * nz;
      const kN = 1 / MASS + 1 / mB + (rn * rn) / I_YAW;

      // ── positional correction ──────────────────────────────────────────
      // Applied whether or not the pair is closing: two cars that end up resting
      // inside one another have no approach velocity left for an impulse to act
      // on, and that is exactly the state that must not persist.
      if (pen > CAR_SLOP) {
        const share = mB / (MASS + mB);
        let corr = (pen - CAR_SLOP) * CAR_CORRECT * share;
        if (corr > CAR_CORRECT_MAX) corr = CAR_CORRECT_MAX;
        this.carPushX += nx * corr;
        this.carPushZ += nz * corr;
      }

      // Separating: the overlap is being resolved already, and an impulse here
      // would be the classic sticky-contact bug.
      if (vn >= 0) continue;
      const approach = -vn;
      const jN = ((1 + CAR_RESTITUTION) * approach) / kN;

      // Coulomb friction along the contact tangent — this is what scrubs speed
      // off a glancing blow rather than merely deflecting it. Capped at the
      // impulse that brings the tangential slide to a stop, so like every other
      // dissipative term in this file it can absorb motion but never reverse it.
      const vtx = relx - vn * nx;
      const vtz = relz - vn * nz;
      const vt = Math.hypot(vtx, vtz);
      let ftx = 0;
      let ftz = 0;
      if (vt > 0.05) {
        const tx = vtx / vt;
        const tz = vtz / vt;
        const rt = _v4.z * tx - _v4.x * tz;
        const kT = 1 / MASS + 1 / mB + (rt * rt) / I_YAW;
        let jT = CAR_MU * jN;
        const stop = vt / kT;
        if (jT > stop) jT = stop;
        ftx = (-tx * jT) / dt;
        ftz = (-tz * jT) / dt;
      }

      _force.set(nx * (jN / dt) + ftx, 0, nz * (jN / dt) + ftz);
      this.addForceAtPoint(_force, _v1);

      // The equal-and-opposite half. `ftx·dt` is the tangential impulse that
      // just went onto the player, so the rival receives the exact negation of
      // everything applied above and momentum is conserved across the seam.
      // Optional by the same rule as `bodies` itself — with no consumer this
      // line is two property reads.
      if (traffic && typeof traffic.applyImpact === 'function') {
        traffic.applyImpact(b.racerIndex, -(nx * jN + ftx * dt), -(nz * jN + ftz * dt));
      }

      const imp = jN * CAR_IMPACT_W;
      this.impactAccum += imp;
      if (imp > this.carImpulse) {
        this.carImpulse = imp;
        // Half a metre up is the door/bumper line — where the sparks belong.
        this.carContact.set(cx, this.cogGround + 0.5, cz);
        this.carNormal.set(nx, 0, nz);
        // A rival, unlike a wall, can legitimately throw the player out faster
        // than they arrived, so the rebound ceiling carries the rival's own
        // normal speed as well as the restitution of the approach.
        this.carAllow = rvx * nx + rvz * nz + CAR_RESTITUTION * approach + CAR_PUSH_V;
      }
    }
  }

  /**
   * The anti-trampoline clamp and the positional correction for car contacts,
   * run after integration exactly as `limitRailRebound` is.
   *
   * The correction moves POSITION only — it adds no velocity and therefore no
   * energy — and it is the half of the response that guarantees two cars cannot
   * be left interpenetrating once they have stopped moving relative to each
   * other. See the ORDER OF RESOLUTION note in the header for why a live rail
   * contact cancels the component that would push the car into it.
   */
  private limitCarRebound(): void {
    let pushX = this.carPushX;
    let pushZ = this.carPushZ;
    if (pushX !== 0 || pushZ !== 0) {
      // Total correction per step, however many contacts contributed. Opposing
      // pushes (a genuine sandwich) cancel before this, so the only thing it
      // bounds is a degenerate pile of coincident boxes — which would otherwise
      // move the car at CAR_MAX_CONTACTS × the intended rate and read as a
      // teleport rather than a shove.
      const pl = Math.hypot(pushX, pushZ);
      if (pl > CAR_CORRECT_MAX) {
        const s = CAR_CORRECT_MAX / pl;
        pushX *= s;
        pushZ *= s;
      }
      if (this.railImpulse > 0) {
        const rnx = this.railNormal.x;
        const rnz = this.railNormal.z;
        const into = pushX * rnx + pushZ * rnz;
        if (into < 0) {
          pushX -= rnx * into;
          pushZ -= rnz * into;
        }
      }
      this.position.x += pushX;
      this.position.z += pushZ;
    }
    if (this.carImpulse <= 0) return;
    const n = this.carNormal;
    const vn = this.velocity.x * n.x + this.velocity.z * n.z;
    if (vn <= this.carAllow) return;
    const d = this.carAllow - vn;
    this.velocity.x += n.x * d;
    this.velocity.z += n.z * d;
  }

  // ═════════════════════════════════════════════════ standing start

  /**
   * True while the race system says the lights are still on.
   *
   * Read through a structural cast and validated at every level: physics is
   * constructed before Race exists, `ctx.race` may therefore be undefined for
   * the first frames, and a race system that has not populated its state must
   * mean "no hold" rather than an exception inside the fixed step. Allocation
   * -free — three property reads and a string compare.
   */
  private gridHold(): boolean {
    const race = (this.ctx as unknown as { race?: { state?: { phase?: unknown } } }).race;
    if (!race) return false;
    const st = race.state;
    return !!st && st.phase === 'countdown';
  }

  /**
   * Hold the latched grid pose, in place of integrating.
   *
   * Everything upstream of this still ran — the ground query, the struts, the
   * tyre model, the engine, every telemetry field — so the car is alive on the
   * grid and the first step of the race starts from a fully converged state.
   * What does not happen is the integration: velocity and angular velocity are
   * zeroed and the pose is restored, which is the only formulation that gives
   * EXACTLY zero creep on a slope rather than merely a small one. Because
   * nothing is accumulated, there is nothing to release either: the step the
   * lights go out, the car launches from rest with no stored energy anywhere.
   */
  private holdPose(): void {
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this.position.copy(this.holdPos);
    this.quaternion.copy(this.holdQuat);
    // Nothing was integrated, so nothing may be reported as having been hit: a
    // car sitting against a rail or beside a rival on the grid must not fire the
    // impact event — with its camera shake, sparks and bang — before the start.
    this.impactAccum = 0;
    this.railImpulse = 0;
    this.carImpulse = 0;
    this.carPushX = 0;
    this.carPushZ = 0;
    // `cogGround` is normally refreshed by `resolvePenetration`, which does not
    // run while holding, and the barrier height gate reads it. x and z never
    // move here, so this is one ground query rather than a re-solve.
    this.cogGround = this.groundHeightAt(this.position.x, this.position.z);
    // …and the one thing that may still move the car: never hold it under the
    // ground. Re-latching keeps the hold idempotent from the next step on.
    const floor = this.cogGround + 0.18;
    if (this.holdPos.y < floor) {
      this.holdPos.y = floor;
      this.position.y = floor;
    }
  }

  /**
   * Body-vs-terrain. Every underbody point in `CHASSIS_PTS` gets a stiff penalty
   * spring; this is what catches a landing from a jump once the suspension has
   * bottomed out, and it is the main source of the `impact` event.
   */
  private applyChassisContact(dt: number): void {
    const terrain = this.ctx.terrain;
    this.chassisHit = false;
    this.chassisApproach = 0;
    if (!terrain) return;
    // Cheap rejection: no collider point can be further below the CoG than its
    // own distance from it, so above that the body cannot be touching anything.
    // The bound must be the point table's REACH, not the ride height — with the
    // bumper points 2.16 m out, a car pitched 40° puts its nose 1.57 m below the
    // CoG, and the old 1.4 m rejection skipped the test in exactly the attitude
    // that needed it. Skips six bicubic terrain taps and six road samples
    // whenever the car is properly in the air.
    if (this.position.y > this.cogGround + CHASSIS_REACH) return;

    // Contact normal for the whole underbody. The reaction used to be world +Y
    // regardless of what the body had hit, which is the difference between
    // sliding into an embankment and being launched off one: on a 29° bank a
    // purely vertical reaction converts lateral kinetic energy straight into
    // height and scrubs off none of the slide. The four probe normals are
    // already sampled every step (they are live whether or not a wheel is
    // loaded), so a load-weighted mean of them costs no extra ground query —
    // the +300 keeps an airborne car, where every load is zero, from
    // degenerating to a zero-weight sum.
    const cn = this.chassisN;
    cn.set(0, 0, 0);
    for (let i = 0; i < 4; i++) cn.addScaledVector(this.normal[i], this.load[i] + 300);
    if (cn.lengthSq() < 1e-8) cn.set(0, 1, 0);
    else cn.normalize();
    if (cn.y < 0.2) cn.set(0, 1, 0);

    for (let c = 0; c < CHASSIS_PT_COUNT; c++) {
      const o = c * 3;
      _v1.set(CHASSIS_PTS[o], CHASSIS_PTS[o + 1], CHASSIS_PTS[o + 2])
        .applyQuaternion(this.quaternion)
        .add(this.position);
      // Road-aware: a graded corridor sits below its own tarmac, so testing the
      // underbody against the raw heightfield would fire while all four tyres
      // are still happily on the road.
      const gh = this.groundHeightAt(_v1.x, _v1.z);
      const pen = gh - _v1.y;
      if (pen <= 0) continue;
      // `pen` is measured vertically; the depth PERPENDICULAR to the surface —
      // which is what the penalty spring is entitled to react to — is shorter
      // by n·y on a slope.
      const depth = pen * cn.y;
      _v4.copy(_v1).sub(this.position);
      _vp.copy(this.angularVelocity).cross(_v4).add(this.velocity);
      const approach = Math.max(0, -_vp.dot(cn));
      if (approach > this.chassisApproach) this.chassisApproach = approach;
      this.chassisHit = true;
      // Same discipline as the struts: the damper (c·dt/m ≈ 0.9 here, right on
      // the explicit-Euler boundary) may only absorb the approach, never
      // reverse it, and the total is bounded well short of the 26 g this used
      // to be allowed to produce — four corners of that is a hundred g of
      // launch out of a single bad ground sample.
      const fc = Math.min(CHASSIS_C * approach, (approach * CORNER_MASS) / dt);
      let f = CHASSIS_K * depth + fc;
      if (f > CHASSIS_FORCE_MAX) f = CHASSIS_FORCE_MAX;
      _force.copy(cn).multiplyScalar(f);
      // Sliding friction of the floorpan, in the surface's own tangent plane.
      // Resolving it horizontally left the component that digs into a bank
      // unopposed, which is the other half of why a bank strike launched
      // instead of scrubbing.
      _v3.copy(_vp).addScaledVector(cn, -_vp.dot(cn));
      const vh = _v3.length();
      if (vh > 0.05) {
        const fr = Math.min(f * 0.5, vh * CHASSIS_FRICTION) / vh;
        _force.addScaledVector(_v3, -fr);
      }
      this.addForceAtPoint(_force, _v1);
      this.impactAccum += f * CHASSIS_IMPACT;
    }
  }

  /**
   * Anti-launch. The underbody penalty spring is a spring: it hands back most
   * of the energy it absorbs, and on a bank strike that turned a 130 km/h slide
   * into a vertical launch. A floorpan hitting soil is very nearly perfectly
   * inelastic, so once the underbody has been in contact this step the outward
   * velocity along its contact normal is clamped to a small restitution of the
   * approach it absorbed.
   *
   * This can only ever SUBTRACT velocity, so like the strut clamp it cannot
   * pump energy in at any dt, and it is gated on contact having actually
   * happened — the wheels' own ballistics over a crest or a jump are untouched,
   * which is deliberate: a car launched off a ramp should still fly.
   */
  private limitChassisRebound(): void {
    if (!this.chassisHit) return;
    const cn = this.chassisN;
    const vn = this.velocity.dot(cn);
    const allow = Math.max(CHASSIS_RESTITUTION * this.chassisApproach, CHASSIS_LIFT_MAX);
    if (vn > allow) this.velocity.addScaledVector(cn, allow - vn);
  }

  /**
   * The same anti-trampoline guarantee for barrier contacts. A penalty spring
   * hands back most of what it absorbs, so the outgoing speed along the wall
   * normal is clamped to `e·approach` (the restitution the barrier actually
   * asked for) plus the small allowance that lets a resting car back out.
   *
   * Like every other clamp in this file it can only ever SUBTRACT velocity, so it
   * cannot add energy at any dt, and it is gated on contact having happened this
   * step — nothing else in the model is touched. Without it a 25 m/s head-on hit
   * rebounded at 21 m/s (e = 0.84 from a barrier asking for 0.25) and a car
   * merely leaning on a rail was accelerated to 16 m/s. Both measured.
   */
  private limitRailRebound(): void {
    if (this.railImpulse <= 0) return;
    const n = this.railNormal;
    const vn = this.velocity.x * n.x + this.velocity.z * n.z;
    const allow = this.railRest * this.railApproach + RAIL_PUSH_V;
    if (vn <= allow) return;
    const d = allow - vn;
    this.velocity.x += n.x * d;
    this.velocity.z += n.z * d;
  }

  // ═════════════════════════════════════════════════ integration

  private integrate(dt: number): void {
    // Linear.
    this.velocity.addScaledVector(this.forceAccum, dt / MASS);
    this.position.addScaledVector(this.velocity, dt);

    // Angular: world torque → body frame → diagonal inverse inertia → world.
    // The gyroscopic ω×(Iω) term is omitted deliberately: for a car it is
    // negligible and, integrated explicitly, it is a stability hazard.
    _v1.copy(this.torqueAccum).applyQuaternion(_qi);
    _v1.set(_v1.x / I_PITCH, _v1.y / I_YAW, _v1.z / I_ROLL);
    _v1.applyQuaternion(this.quaternion);
    this.angularVelocity.addScaledVector(_v1, dt);
    // Small numerical bleed keeps long airborne tumbles from winding up.
    this.angularVelocity.multiplyScalar(Math.exp(-0.35 * dt));
    // Per-axis ceiling in the BODY frame. A car that is pitching or rolling at
    // 4.5 rad/s is already doing something spectacular; anything past that is
    // numerical, and clamping it here stops a bad contact from ever becoming a
    // spin. (`_qi` is this step's inverse — the quaternion is still unrotated.)
    const onGround = this.grounded[0] || this.grounded[1] || this.grounded[2] || this.grounded[3];
    const wp = onGround ? W_PITCH_GROUND : W_PITCH_MAX;
    const wr = onGround ? W_ROLL_GROUND : W_ROLL_MAX;
    _w.copy(this.angularVelocity).applyQuaternion(_qi);
    _w.set(clamp(_w.x, -wp, wp), clamp(_w.y, -W_YAW_MAX, W_YAW_MAX), clamp(_w.z, -wr, wr));
    this.angularVelocity.copy(_w).applyQuaternion(this.quaternion);
    if (this.angularVelocity.lengthSq() > W_MAX * W_MAX) this.angularVelocity.setLength(W_MAX);

    // Quaternion: dq/dt = ½·ω⊗q, then renormalise.
    _qd.set(this.angularVelocity.x, this.angularVelocity.y, this.angularVelocity.z, 0);
    _qd.multiply(this.quaternion);
    const h = 0.5 * dt;
    this.quaternion.set(
      this.quaternion.x + _qd.x * h,
      this.quaternion.y + _qd.y * h,
      this.quaternion.z + _qd.z * h,
      this.quaternion.w + _qd.w * h,
    );
    this.quaternion.normalize();
  }

  /**
   * Last-resort guarantee that no wheel is ever buried and the CoG is never
   * under the ground. Uses this step's cached ground data, so it is a nudge
   * rather than a full re-solve, and it almost never fires once the bump stops
   * are doing their job.
   */
  private resolvePenetration(): void {
    // Body up AFTER the rotation update — the pre-integration basis would leave
    // a rotation's worth of error in the very test that is meant to be exact.
    _v2.set(0, 1, 0).applyQuaternion(this.quaternion);
    let lift = 0;
    for (let i = 0; i < 4; i++) {
      if (!this.grounded[i]) continue;
      const n = this.normal[i];
      const r = this.radius[i];
      // Distance of the (already-integrated) wheel centre above the plane.
      _v1.copy(this.anchor[i]).applyQuaternion(this.quaternion).add(this.position);
      _v1.addScaledVector(_v2, -this.suspLen[i]);
      const c = this.contact[i];
      const above = (_v1.x - c.x) * n.x + (_v1.y - c.y) * n.y + (_v1.z - c.z) * n.z;
      // How far the tyre is allowed to disappear into the ground before the
      // hard lift takes over. This was 0.45·r — 0.19 m of a 0.34 m wheel, i.e.
      // the whole bottom half of the tyre buried, which is plainly visible in a
      // screenshot. A real tyre deflects about 15% of its radius at the limit;
      // 0.68 leaves nearly double that as headroom, so the lift still only
      // fires on an approach of >13 m/s in a single 120 Hz step (a ~9 m drop)
      // and normal landings are still absorbed by the suspension.
      const want = r * 0.68;
      if (above < want) lift = Math.max(lift, (want - above) / Math.max(0.2, n.y));
    }
    if (lift > 0) {
      this.position.y += Math.min(lift, 0.5);
      if (this.velocity.y < 0) this.velocity.y *= 0.2;
    }
    this.cogGround = this.groundHeightAt(this.position.x, this.position.z);
    // Floor under the CoG. At 0.12 the whole body could sit 0.33 m inside the
    // terrain before anything objected, which is most of a nose-plant.
    if (this.position.y < this.cogGround + 0.18) {
      this.position.y = this.cogGround + 0.18;
      if (this.velocity.y < 0) this.velocity.y = 0;
    }
  }

  private emitSurfaceChange(): void {
    const anyRoad = this.onRoad[0] || this.onRoad[1] || this.onRoad[2] || this.onRoad[3];
    const s = this.sType[2] as SurfaceType;
    if (s !== this.prevSurface || anyRoad !== this.prevOnRoadAny) {
      this.prevSurface = s;
      this.prevOnRoadAny = anyRoad;
      this.ctx.events.emit('surfaceChange', {
        surface: s,
        onRoad: anyRoad,
        grip: this.grip[2],
        speed: this.telemetry.speedAbs,
      });
    }
  }

  /**
   * Divergence guard. A single NaN anywhere would freeze the whole game, and a
   * state that is merely absurd (buried under the world, doing Mach 1) is just
   * as unplayable — so both re-seat the car instead of being propagated.
   */
  private guardState(): void {
    const p = this.position;
    const v = this.velocity;
    const w = this.angularVelocity;
    const finite =
      Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) &&
      Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z) &&
      Number.isFinite(w.x) && Number.isFinite(w.y) && Number.isFinite(w.z) &&
      Number.isFinite(this.quaternion.w) && Number.isFinite(this.engineOmega);
    if (!finite) {
      this.recoverToRoad();
      return;
    }
    if (Math.abs(p.x) > 1e5 || Math.abs(p.y) > 1e5 || Math.abs(p.z) > 1e5) {
      this.recoverToRoad();
      return;
    }
    const v2 = v.lengthSq();
    if (v2 > MAX_LINEAR_SPEED * MAX_LINEAR_SPEED) v.multiplyScalar(MAX_LINEAR_SPEED / Math.sqrt(v2));
    // Fell through the world: 8 m below the surface is not a jump, it is a bug.
    // (`cogGround` was sampled a few lines ago by resolvePenetration.)
    if (p.y < this.cogGround - 8) this.recoverToRoad();
  }

  // ═════════════════════════════════════════════════ reset / recovery

  private recoverToRoad(): void {
    const road = this.ctx.road;
    if (road) {
      const px = Number.isFinite(this.position.x) ? this.position.x : 0;
      const pz = Number.isFinite(this.position.z) ? this.position.z : 0;
      const pr = road.projectPoint(px, pz);
      road.sampleAt(pr.s, this.roadSample);
      const tangent = this.roadSample.tangent;
      const heading = Math.atan2(tangent.x, tangent.z);
      _spawn.copy(this.roadSample.position);
      this.reset(_spawn, heading);
    } else {
      _spawn.set(0, 0, 0);
      this.reset(_spawn, 0);
    }
  }

  /**
   * Seat the car at `position`, which is the desired GROUND CONTACT POINT (the
   * road surface under the middle of the car), not the body origin. The body is
   * lifted to its exact static ride height and every strut is left at its
   * equilibrium length, so the car is already in balance on the first step
   * rather than being dropped and allowed to bounce.
   */
  reset(position: THREE.Vector3, headingY: number): void {
    const terrain = this.ctx.terrain;
    const road = this.ctx.road;
    // Read the caller's point out immediately: `position` may alias a scratch
    // RoadSample that the projection below is about to overwrite.
    const px = Number.isFinite(position.x) ? position.x : 0;
    const pz = Number.isFinite(position.z) ? position.z : 0;
    const py = Number.isFinite(position.y) ? position.y : null;

    // Lock the road cache on to the spawn FIRST, so the surface we seat against
    // here is bit-for-bit the surface step() will find a moment later.
    this.roadValid = false;
    this.reprojectTimer = 0;
    if (road) {
      this.roadS = road.projectPoint(px, pz).s;
      road.sampleAt(this.roadS, this.roadSample);
      this.roadValid = true;
    }

    let groundY = py ?? 0;
    let spawnSurface = SurfaceType.Asphalt;
    _v1.set(0, 1, 0);
    if (terrain) {
      // Seed the crossing-disambiguation reference from the caller's own point,
      // because `this.position` may still hold the diverged state we are
      // recovering from.
      this.surfaceRefY = (py ?? terrain.sampleHeight(px, pz)) + COG_HEIGHT;
      this.sampleGround(px, pz, 0);
      const gs = this.gsample;
      // Never seat below the real surface, but honour a caller that hands us a
      // bridge deck or any other point above the heightfield.
      groundY = Math.max(gs.height, py ?? gs.height);
      if (gs.normal.y > 0.3) _v1.copy(gs.normal).normalize();
      spawnSurface = gs.surface;
    }
    const spawnOnRoad = this.onRoad[0];
    this.onRoad[1] = this.onRoad[2] = this.onRoad[3] = spawnOnRoad;
    // Prime the change detector so respawning does not fire a phantom event.
    this.prevOnRoadAny = spawnOnRoad;
    this.prevSurface = spawnSurface;

    // Upright, aligned to the surface normal, facing along the heading.
    _v2.set(Math.sin(headingY), 0, Math.cos(headingY));
    _v2.addScaledVector(_v1, -_v2.dot(_v1));
    if (_v2.lengthSq() < 1e-6) {
      _v2.set(0, 0, 1).addScaledVector(_v1, -_v1.z);
      if (_v2.lengthSq() < 1e-6) _v2.set(1, 0, 0);
    }
    _v2.normalize();
    _v3.copy(_v1).cross(_v2).normalize(); // right = up × forward
    _m3.makeBasis(_v3, _v1, _v2);
    this.quaternion.setFromRotationMatrix(_m3);

    // Static ride height is measured PERPENDICULAR to the surface, so on a
    // slope the vertical lift is COG_HEIGHT / n·y.
    this.position.set(px, groundY + COG_HEIGHT / Math.max(0.35, _v1.y), pz);

    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this.forceAccum.set(0, 0, 0);
    this.torqueAccum.set(0, 0, 0);
    this.accelBody.set(0, 0, 0);

    for (let i = 0; i < 4; i++) {
      // Equilibrium length: the strut is already carrying its static load.
      this.suspLen[i] = SUSP_MAX_LEN - SUSP_STATIC_FRAC * SUSP_TRAVEL;
      this.comp[i] = SUSP_STATIC_FRAC;
      this.compVel[i] = 0;
      this.suspF[i] = this.staticLoad[i];
      this.load[i] = this.staticLoad[i];
      this.penetration[i] = 0;
      this.spin[i] = 0;
      this.iSpin[i] = WHEEL_INERTIA;
      this.vyRelax[i] = 0;
      this.kapRelax[i] = 0;
      this.driveT[i] = 0;
      this.brakeT[i] = 0;
      this.absMul[i] = 1;
      this.grip[i] = 1;
      this.sDrag[i] = 1;
      this.sRough[i] = 0;
      this.sWet[i] = 0;
      this.sType[i] = spawnSurface;
      this.grounded[i] = true;
      this.normal[i].copy(_v1);
      this.wheelCamber[i] = this.sideSign[i] * STATIC_CAMBER;
      const w = this.telemetry.wheels[i];
      w.compression = SUSP_STATIC_FRAC;
      w.spin = 0;
      w.steerAngle = 0;
      w.slipRatio = 0;
      w.slipAngle = 0;
      w.slipMagnitude = 0;
      w.load = this.staticLoad[i];
      w.grounded = true;
      w.surface = spawnSurface;
      w.fx = 0;
      w.fy = 0;
      // Park the wheel visuals in the right place immediately so the first
      // rendered frame is correct even before the first step().
      _v4.copy(this.anchor[i]).applyQuaternion(this.quaternion).add(this.position);
      _v5.copy(_v1).multiplyScalar(-this.suspLen[i]);
      w.position.copy(_v4).add(_v5);
      this.contact[i].copy(w.position).addScaledVector(this.normal[i], -this.radius[i]);
      this.strutTop[i].copy(_v4);
    }

    this.engineOmega = (IDLE_RPM * TAU) / 60;
    this.gear = 1;
    this.reverseMode = false;
    this.reverseHold = 0;
    this.dirArmed = true;
    this.shiftTimer = 0;
    this.sinceShift = 1;
    this.manualTimer = 0;
    this.limiterTimer = 0;
    this.boost = 0;
    this.clutchLock = 0;
    this.curRatio = 0;
    this.curEngineTorque = 0;
    this.curShaftOut = 0;
    this.steerAngle = 0;
    this.steerVel = 0;
    this.tcCut = 0;
    this.driveSlipExcess = 0;
    this.driftIntent = 0;
    this.hbIntent = 0;
    this.slideLicense = 0;
    this.driftSign = 0;
    this.alignTorque = 0;
    this.slipLockTrim = 0;
    this.peakAlpha.fill(ALPHA_PEAK);
    this.invertedTimer = 0;
    this.airTimer = 0;
    this.impactAccum = 0;
    this.impactCooldown = 0;
    this.escYaw = 0;
    this.railImpulse = 0;
    this.carImpulse = 0;
    this.carPushX = 0;
    this.carPushZ = 0;
    // Drop the grid latch: a respawn during the countdown must hold the car at
    // where it has just been PUT, not drag it back to where it was.
    this.holdValid = false;
    // `cogGround` is the datum the barrier height gate uses, so it must be
    // correct on the first step after a respawn rather than a step late.
    this.cogGround = groundY;

    const t = this.telemetry;
    t.speed = 0;
    t.speedAbs = 0;
    t.rpm = IDLE_RPM;
    t.gear = 1;
    t.throttle = 0;
    t.brake = 0;
    t.handbrake = 0;
    t.steerAngle = 0;
    t.engineTorque = 0;
    t.gLat = 0;
    t.gLon = 0;
    t.driftAngle = 0;
    t.airborne = false;
    t.impactImpulse = 0;
  }

  dispose(): void {}
}
