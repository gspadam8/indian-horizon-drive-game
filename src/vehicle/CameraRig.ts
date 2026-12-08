/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  CameraRig — every camera in Horizon Drive.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Owns `ctx.camera` (the instance main.ts created; we never replace it, only
 * drive its position / quaternion / fov). Runs once per rendered frame, after
 * `vehicleModel.sync` and before `audio` / `hud` / `postFX`.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  HANDEDNESS — read this before touching any lateral sign in this file.
 * ───────────────────────────────────────────────────────────────────────────
 * three.js is right-handed with Y up, so with the car's forward = local +Z:
 *
 *     visualRight = cross(forward, up) = cross((0,0,1),(0,1,0)) = (−1,0,0)
 *
 * ⇒ CAR-LOCAL +X IS THE CAR'S LEFT. (Measured, not re-derived: see
 * tools/probe7.mjs, which found the car's +X axis projecting to screen
 * x = −0.18 from a verifiably behind-the-car, non-mirrored chase camera. The
 * rig was never mirrored; the shared contract's "right is +X" was wrong.)
 *
 * Three consequences, all of them load-bearing here:
 *
 *  1. TELEMETRY LATERALS ARE BODY-LOCAL-X QUANTITIES, so they are positive
 *     toward the car's LEFT. `VehicleTelemetry.gLat` is `accelBody.x/G` (the
 *     accelerometer reading rotated into the body frame); `driftAngle` is
 *     `atan2(velocity · bodyX, …)`; `steerAngle` is the angle the front wheels
 *     are rotated about the body's up axis, and a positive rotation about up
 *     aims them at body +X. `readVehicle` therefore NEGATES all three once, at
 *     intake, so that everything downstream can read `this.gLat / this.drift /
 *     this.steer` as POSITIVE = TOWARD THE VISUAL RIGHT. Every framing formula
 *     below is written in that convention and must stay in it. Do not negate a
 *     second time further down — that is how this class of bug survives a fix.
 *  2. A WORLD OR CAR-LOCAL LATERAL VECTOR must come from cross(forward, up),
 *     never from a bare +X. Two places build one: the chase arm's lateral swing
 *     (`rx`/`rz` in `solveChase`) and the cockpit head's lateral lag (`hx`,
 *     which is a car-LOCAL offset and so is positive toward the visual LEFT).
 *  3. A YAW/ROLL OFFSET applied on the right of the car's quaternion rotates
 *     about the CAR's up axis, and a positive rotation about up carries the
 *     gaze toward body +X — the visual LEFT. So a positive `lookInto` /
 *     `yawOff` looks LEFT and a positive `lean` tips the crown LEFT. All three
 *     are signed accordingly below.
 *
 * ALL SEVEN LATERAL SIGNS WERE RE-MEASURED IN PASS 06, not re-derived, by driving
 * this class offline (rolldown-bundled, a stub GameContext, three's real maths)
 * with the car yawed 0.7 rad so no sign error could hide behind an axis-aligned
 * special case, and reading the result out of the camera matrices:
 *
 *   arm swing, cornering right      side −0.960 m  → outside of the turn  ✓
 *   composition, straight           car NDC x +0.226 → right of centre    ✓
 *   composition, cornering right    car NDC x −0.117 → exit owns the right ✓
 *   horizon roll, cornering right   camUp·right +0.072 → banks INTO it    ✓
 *   cockpit head lean, right        Δeye −0.031 m → thrown to the outside ✓
 *   look-into-corner, right         gaze·right +0.102 (hood +0.066)       ✓
 *   orbit azimuth +π/2              camera side −8.500 m → the car's LEFT ✓
 *
 * ORBIT `azimuth` HANDEDNESS IS DELIBERATELY UNCHANGED: it is the canonical
 * right-handed rotation about up, so a POSITIVE azimuth swings the camera from
 * the nose toward the car's +X flank, i.e. toward the car's LEFT. The capture
 * harness's orbit parameters keep working exactly as before. See ORBIT below.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  MODES  (CameraMode in core/types)
 * ───────────────────────────────────────────────────────────────────────────
 *   0 Chase     spring-damper arm that trails the car's VELOCITY vector, not
 *               its body yaw. That single choice is what makes a drift read as
 *               a drift: the arm stays behind the direction of travel, so the
 *               car rotates across the screen instead of staying nailed to the
 *               centre. Position, look-yaw and look-pitch are three separate
 *               springs (yaw tighter than pitch), and the position spring is
 *               VELOCITY-FEED-FORWARD COMPENSATED — without that the spring's
 *               steady-state ramp error (smoothTime × speed) added 9 m to the
 *               boom at 193 km/h and the subject shrank the faster you drove.
 *               See the framing note by CHASE_DIST_SLOW; it is the single most
 *               important line in this file.
 *               SPEED MOVES THE RIG: the lens opens 38°→58° and the arm BOOMS
 *               OUT AND UP, 8.8 m→9.35 m long and 2.30 m→2.14 m over the CoG, at a
 *               near-constant 10.7°→11.6° depression — a dolly-out, with the lens
 *               left to stage the speed. It used to do the opposite (5.2 m and
 *               1.06 m at the top of the range) and that put the lens on the roof
 *               at 200 km/h: user bug 12, see the pass-08 FRAMING NOTE by
 *               CHASE_DIST_SLOW. AND IT MOVES MONOTONICALLY: the subject's
 *               apparent height falls from 0.400 of frame parked to 0.238 at
 *               320 km/h without one reversal, which is user bug 15 and the
 *               second half of that same note. The boom stretches under sustained
 *               power and closes under sustained braking — `surgeG`, never the raw
 *               `gLon`, see the EFFORT SIGNAL block by CHASE_SURGE — but only ever
 *               in LENGTH: the height comes off the
 *               unsurged arm, and the composed result is floored over the model's
 *               own roof panel (CHASE_ROOF_CLEAR) so no combination of terms can
 *               put the lens on the bodywork. The arm swings up to 2.1 m to the
 *               OUTSIDE of a corner; the camera rolls up to 4° into lateral g.
 *               COMPOSITION IS IN FRAME FRACTIONS, not radians, so it does not
 *               drift with the lens: the subject is pushed 0.115 of frame width
 *               off the centre vertical as a standing bias and up to 0.20 (a
 *               true third) by cornering and drift, always toward the inside so
 *               the corner exit owns the empty side. The horizon is SOLVED for,
 *               not nudged: the pitch is whatever puts the 0° line at 0.38 of
 *               frame height (0.28–0.52 as the grade tilts the rig up over a
 *               crest or down after a descent), so it can neither sit dead
 *               centre nor slide off the top edge.
 *               STANDING IS A DIFFERENT SHOT (pass 06, user bug 8). A speed ramp
 *               has no opinion about 0 km/h, so the rig used to open a race with
 *               its 40 km/h framing: 6.4 m back, 1.58 m up — 0.80 m over the
 *               bonnet of the car behind, the player's own car filling 38% of
 *               frame width with its tail at 0.97 of frame height. On the line
 *               the arm now goes to 8.8 m / 2.30 m and the horizon target to
 *               0.31: an opening framing that looks down the road over the grid,
 *               easing into the normal arm by 40 km/h. See CHASE_DIST_STAND.
 *               AND NOTHING STOPPED THE RIG BEING BURIED but this file, so it
 *               now COLLIDES ITS OWN BOOM — rival body capsules from
 *               `ctx.traffic.racers` and barrier segments from the props owner
 *               shorten the arm instead of being allowed to contain the lens.
 *               See `clearBoom`.
 *               THE ARM'S HEIGHT IS NOT PURELY CAR-RELATIVE (pass 07, user bug
 *               10). A car-relative boom on a gradient puts the lens grade × boom
 *               off where it belongs — measured 1.05 m over the deck on a −25%
 *               descent (guardrail height, and the user's screenshot) against
 *               3.84 m on a +32% climb. It now hangs off a SMOOTHED REFERENCE
 *               DECK sampled at five points along the arm, clamped into a framing
 *               band and floored against every one of those samples, which is
 *               also what kills the crest transient a single probe under the lens
 *               could never see. See CHASE_GROUND_BLEND for the arithmetic and
 *               the before/after numbers.
 *   1 Hood      rigid bonnet mount, near-zero smoothing.
 *   2 Cockpit   `vehicleModel.cockpitAnchor`, HARD-CLAMPED into the cabin
 *               volume in car-local space (see the eye-point envelope below),
 *               + head physics: the head lags a few cm under lateral/
 *               longitudinal g (much less forward than back, so it can never
 *               nose into the dash), takes a vertical jolt from suspension
 *               compression rate, leans into corners, looks slightly into the
 *               steering direction and carries a fixed eyes-up bias that aims
 *               through the middle of the glass rather than at the scuttle. All
 *               clamped hard so it can never become nauseating.
 *   3 Bumper    rigid, low and just ahead of the nose. Fastest-feeling view.
 *   4 Cinematic automatic director: trackside pan-past, low chase, high wide,
 *               crane-up and front tracking shots, cut on a rhythm, each with
 *               a slow dolly and an off-centre (rule-of-thirds) composition.
 *               It always aims at the live car position, so it can never end
 *               up pointing at nothing.
 *   5 Orbit     photo/capture mode, in two regimes: an exactly-honoured spherical
 *               transform for detail shots, and — past 16 m — a VISTA solved
 *               against the heightfield, because whether a frame contains a
 *               horizon is a property of the terrain and not of an offset from
 *               the car. See `orbitParams` below.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  ORBIT — the capture harness contract
 * ───────────────────────────────────────────────────────────────────────────
 *   ctx.cameraRig.mode = 5;
 *   ctx.cameraRig.orbitParams = { distance, height, azimuth, pitch };
 *
 * There are TWO regimes, split on `distance`.
 *
 * DETAIL SHOT (distance < 16 m) — honoured EXACTLY on the very next frame: no
 * springs, no blend, no shake, no ground-hugging beyond a hard "do not end up
 * underground" clamp.
 *   • `azimuth`  radians around the car's up axis, measured from the car's
 *                nose (+Z). The camera offset is (sin az, 0, cos az) rotated
 *                into world space by the car's heading, so a given azimuth
 *                always frames the same side of the car.
 *                HANDEDNESS UNCHANGED BY THE PASS-05 AUDIT — this is the
 *                canonical right-handed rotation about up, and every existing
 *                harness value still frames exactly the same shot. For the
 *                record, since the contract's old "+X is right" made it easy to
 *                assume otherwise: a POSITIVE azimuth swings the camera from
 *                the nose toward the car's +X flank, which is the car's LEFT.
 *                Measured: az = +π/2 puts the camera 8.5 m to the visual left,
 *                az = −π/2 8.5 m to the visual right, az = 0 at the nose.
 *   • `height`   metres above the car's origin (the CoG, 0.45 m off the deck).
 *   • `distance` metres of horizontal offset.
 *   • `pitch`    extra look-angle offset in radians on top of "look at the car
 *                centre". POSITIVE TILTS THE VIEW DOWN (the car rises in
 *                frame, more foreground); NEGATIVE TILTS UP (the car drops in
 *                frame, more sky). Chosen this way because it makes the shot
 *                author's small negative values read as classic
 *                subject-in-the-lower-third compositions.
 *                (The capture harness currently reads this sign the other way
 *                round. That is what the vista regime exists to stop mattering.)
 *   FOV is ~46° vertical, a portrait lens for hero framing.
 *
 * VISTA (distance ≥ 16 m) — the params are a BRIEF, not a transform, and the rig
 * composes the shot against the actual heightfield. `azimuth` is a preference
 * only, `height` is a floor on the camera lift, `distance` only selects this
 * regime (the real distance falls out of the solved lift), and `pitch` is ignored
 * because the pitch is derived from the measured terrain skyline: a manual offset
 * can only break it. See the VISTA_* block and `solveVista`. What is guaranteed
 * is the OUTPUT: a skyline on the upper third with ≈32% of frame as sky, the car
 * unoccluded and no smaller than 6% of frame width, on a 34° (≈40 mm) lens that
 * compresses the ridge stack. A vista is a property of the terrain, not of an
 * offset from the car, so it cannot be authored as four scalars.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  PUBLIC PER-FRAME MOTION (read by PostFX motion blur)
 * ───────────────────────────────────────────────────────────────────────────
 *   deltaPosition : THREE.Vector3
 *       World-space translation the camera made THIS frame (current minus
 *       previous frame position). Valid after `update()` returns; zero on the
 *       first frame and on any cut.
 *   deltaRotation : THREE.Quaternion
 *       Rotation from the previous frame's orientation to this frame's,
 *       expressed in the PREVIOUS camera frame: prevQuat⁻¹ · currentQuat.
 *       For small angles its vector part is ω/2, i.e. yaw ≈ 2·y, pitch ≈ 2·x.
 *   motion : { yaw, pitch, roll, distance, dt, cut }
 *       Same delta pre-decomposed: yaw/pitch/roll in radians (small-angle,
 *       camera axes), `distance` = |deltaPosition| in metres, `dt` the frame
 *       delta used, and `cut` true when this frame was a discontinuity (mode
 *       change, cinematic cut, car teleport) and the delta must NOT be
 *       interpreted as motion — smear the frame and it looks broken.
 *   All three are stable objects, mutated in place, never reallocated.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  NOTES
 * ───────────────────────────────────────────────────────────────────────────
 *   • Zero allocations per frame: every vector/quaternion/spring is created in
 *     the constructor or at module scope. `road.projectPoint` (which returns a
 *     fresh object) is only called on a cinematic cut, a few times a minute.
 *   • All smoothing is frame-rate independent — either `damp()` from
 *     core/types or the critically-damped `Spring1/Spring3` below (the
 *     standard SmoothDamp integrator, exact under variable dt).
 *   • Ground avoidance samples `ctx.terrain.sampleHeight` and lifts the camera,
 *     so it never dives through a ridge. A lift larger than GROUND_MAX_LIFT is
 *     ignored: that means we are under a bridge or in a cutting, and shoving the
 *     camera skyward would be worse. Every mode but Chase takes one sample under
 *     the lens (`avoidGround`); CHASE SAMPLES FIVE POINTS ALONG THE ARM, both on
 *     the target and again on the position it actually reached, because one
 *     sample under the lens cannot see a crest between the camera and the car —
 *     which was user bug 10's transient. See `armGround` / `solveArmY`.
 *   • Intrusion avoidance (chase only) then SHORTENS THE BOOM until the camera is
 *     clear of rival bodywork and of the props owner's barrier segments. Rivals
 *     come from `ctx.traffic.racers`; barriers from `(ctx as any).props`, which is
 *     resolved structurally and degrades to "no constraint" if it is absent, so
 *     this file still builds and runs against a Props that never published them.
 *     See `clearBoom`.
 *   • Camera orientation is built from yaw/pitch/roll in YXZ rather than
 *     `lookAt`, which is what allows separate spring rates per axis and a
 *     controlled horizon roll.
 *   • A THREE.js CAMERA LOOKS DOWN ITS OWN LOCAL −Z; the car's forward is local
 *     +Z. So every mount that inherits the car's orientation — Hood, Cockpit,
 *     Bumper — must be yawed by π on top of it. Without that the in-car views
 *     are aimed at the boot lid: measured camFwd·carFwd = −1.000 in all three
 *     before the pass-05 fix, which is why the pass-03 cockpit press showed
 *     neither wheel nor cowl. The chase and cinematic rigs are immune because
 *     they build their orientation with `aimAt`, which derives yaw from the
 *     camera→target vector.
 *   • The rig owns `camera.near`: 0.05 m in the in-car views (Cockpit, Hood)
 *     where the dash and bonnet sit inside 20 cm of the eye, 0.30 m in Chase (the
 *     only mode the world can shove the camera into something — a cosmetic
 *     backstop behind `clearBoom`, never a substitute for it), 0.18 m everywhere
 *     else so the 12 km far plane keeps its depth precision. Orbit and the vista
 *     therefore still capture on exactly the near plane they always did.
 */
import * as THREE from 'three';
import type { GameContext, ICameraRig, RoadSample, VehicleTelemetry } from '../core/types';
import { CameraMode, clamp, damp, lerp, smoothstep, TAU } from '../core/types';

// ───────────────────────────────────────────────────────────── tuning

/** Reference top speed for every speed-driven curve, m/s (≈317 km/h). */
const SPEED_REF = 88;

/** Height above the CoG that counts as "the middle of the car". */
const CAR_CENTRE_Y = 0.22;
/** The CoG sits this far above the deck the car is standing on. */
const CAR_DECK = 0.45;

// chase arm
//
// FRAMING NOTE (pass-01 art direction). The old arm was 6.3→9.0 m long, 2.15→
// 3.0 m high and shot through a 58→78° VERTICAL lens. At 16:9 a 66° vertical
// lens is a ~99° horizontal lens, so at 150 km/h the frame was 18 m wide at the
// car and a 1.9 m car measured 10% of frame width — which is exactly what the
// review measured ("the car occupies about 8% of frame height"). Worse, the
// camera *rose* with speed, so going faster pushed the subject further away and
// filled the bottom 40% of the frame with featureless tarmac.
//
// Pass 01 fixed that by shortening the lens to a normal chase-cam focal length
// and dropping the arm toward the deck as speed builds instead of booming away.
//
// FRAMING NOTE (pass-03 art direction) — THE MEASURED CAUSE, AT LAST.
//
// Three passes of constant-tuning never moved the number the reviews keep
// filing ("the car occupies about 9% of frame width"), because the arm length
// was never what set the car's size. The POSITION SPRING WAS. `armPos` chased a
// world-space target that moves at the car's velocity, and a critically damped
// SmoothDamp tracking a ramp has an exact steady-state error of
// smoothTime × velocity. At 193 km/h (53.6 m/s) with posTime 0.173 s that is
// 9.3 m of lag ON TOP of the 5.8 m arm, so the real camera-to-car distance was
// ~15 m and the framing got WORSE the faster you drove — the exact opposite of
// the intent, and invisible in the constants.
//
// Measured on shots/pass03 (red-paint connected component, 1920×1080):
//   03-noon  193 km/h  car = 180 px = 9.4 % of frame width  ⇒ d ≈ 12.4 m
//   10-hud    47 km/h  car = 336 px = 17.5 %                ⇒ d ≈  8.9 m
// i.e. a 2× swing in subject size across the speed range, from a rig whose
// constants only vary the arm by 0.6 m.
//
// The fix was the velocity feed-forward in `solveChase`, not another constant.
// With the lag cancelled the geometry below finally meant what it said. PASS 10
// went one step further and removed the lag itself rather than compensating it:
// the arm is now placed in the CAR's frame and the spring smooths the OFFSET, so
// there is no ramp to lag behind. See the PASS 10 block by CHASE_RAMP_RATE.
//
// ── FRAMING NOTE (pass-08, USER BUG 12) — THE ARM NOW BOOMS OUT WITH SPEED ──
//
// "If I just keep accelerating and I don't hit anything, it looks like the camera
// goes further in front of the car and looks down, so that's what I see", with a
// screenshot at 204 km/h of the lens apparently sitting ON the roof, looking down
// over the bonnet, the car filling the lower two thirds of the frame.
//
// The camera never actually crossed in front of the car — measured with
// tools/probe14.mjs, `behind` stayed positive at every speed — so there is no
// runaway lead term. What the probe DID measure is that both the arm's length and
// its height SHRANK with speed and shrank further under braking and cornering:
//
//     km/h    behind(m)  above(m)   fov      (probe14, chase, straight line)
//        6       8.87      2.31     38.2
//      100       5.66      1.62     46.9
//      200       4.84      1.11     51.7
//      240       4.84      1.06     53.7
//      179*      3.39      0.84     52.9     * decelerating into a corner
//
// The car is 4.44 m long about a CoG-centred origin and its roof crown is +0.784
// over that origin, so the bottom row is a lens 1.2 m behind the rear bumper and
// 5 cm above the roofline, on a 53° lens. That is not "a camera in front of the
// car", it is a camera ON the car, and it reads to the player as the former.
//
// TWO COMPOUNDING CAUSES, both of them mine:
//   1. The pass-01 speed ramp above dropped the arm toward the deck as speed rose
//      (6.4→5.2 m, 12.0°→8.5° depression ⇒ 1.58→1.06 m over the CoG). It was
//      sold as a sense-of-speed device and it is a real one — but it was applied
//      to the WHOLE speed range as a steady state instead of as a transient, and
//      at the top of the range it had spent the entire roof clearance.
//   2. `height` was derived from the SURGED arm length, so the braking surge
//      (−0.70 m) and the corner-entry pull (−0.60 m) each dragged the lens down
//      as well as in — and then the old `CHASE_OVER_CAR_MIN` clamp could not
//      catch it, because it took `min(height, 1.05)` precisely so it would not
//      hoist a legitimately short boom. Deceleration therefore STACKED on the
//      speed term, which is why the worst frame in the whole probe (0.84 m over
//      the CoG, i.e. 5 cm UNDER the roof crown) was a decelerating one.
//
// So the ramp is inverted to what every shipped racer does — the boom LENGTHENS
// and RISES with speed, because a longer, higher boom is what widens the visible
// road ahead, and the lens is left to stage the speed on its own:
//
//              dist    over the CoG   depression   over the roof crown
//   standing   8.80 m      2.30 m        13.3°          1.52 m
//    40 km/h   7.40 m      1.62 m        10.7°          0.84 m
//   200 km/h   8.45 m      1.92 m        11.5°          1.13 m
//   317 km/h   8.90 m      2.05 m        11.6°          1.27 m
//
// and three things make that a guarantee rather than a tuning:
//   • the depression angle is now near-CONSTANT across the range (10.7°→11.6°),
//     so the shot does not change character as you accelerate: it is a dolly-out,
//     and the 38°→58° lens ramp is what stages the speed;
//   • `height` is derived from the UNSURGED arm length (`distNom`), so braking and
//     corner entry can shorten the boom without ever lowering the lens;
//   • the COMPOSED result is clamped, not each term: `CHASE_DIST_MIN` floors the
//     arm and `CHASE_ROOF_CLEAR` floors the lens over the model's own roof, both
//     after every term has been summed and again after the spring. See
//     `roofFloor` in `solveChase`.
//
// A FOURTH THING HAD TO BE FIXED BEFORE ANY OF THAT COULD BE TRUE: the velocity
// feed-forward was over-correcting by half a frame of travel, which at 60 Hz is
// 0.73 m at 317 km/h against 0.09 m at 40 km/h. That is HALF THE SPEED RAMP,
// pointing the wrong way, and it is why the first cut of this pass measured a
// boom that did not grow. Pass 08 patched it with a `− dt · 0.5` term; PASS 10
// deleted the feed-forward and the patch together, because BOTH of them were
// wall-clock quantities multiplying the car's velocity and both therefore turned
// frame-time jitter into apparent-size modulation. The settled arm is now the
// geometry above exactly, at any speed and any frame rate, because it is placed
// rather than converged on.
//
// MEASURED, driving this class offline (rolldown-bundled from src, three's real
// maths, a stub GameContext) through a full-throttle 0 → 317 km/h run and then a
// 1.15 g stop into a 1.3 g corner on level ground, everything read off the live
// camera matrices, silhouette fractions projected from the model's own station
// table rather than a bounding box:
//
//                       BEFORE (pass 07)              AFTER (pass 08)
//   km/h        behind  above  overCrown  car%h   behind  above  overCrown  car%h
//    40 accel     7.10   1.68     0.90    32.2%    8.44   1.76     0.98    25.0%
//   100 accel     6.26   1.42     0.64    33.6%    8.51   1.78     0.99    22.3%
//   200 accel     5.45   1.21     0.42    36.2%    8.75   1.90     1.12    19.6%
//   317 accel     4.50   1.00     0.21    43.6%    8.93   2.05     1.26    17.4%
//   300 decel     3.92   0.93     0.15    56.1%    8.30   2.05     1.26    19.6%
//   239 decel     4.11   0.98     0.20    52.1%    8.00   1.97     1.18    23.7%
//    40 decel     5.58   1.38     0.59    44.4%    7.31   1.71     0.93    35.1%
//   worst of run  3.76   0.84     0.11    58.5%    7.31   1.71     0.93    35.2%
//
// The decelerating rows are the ones that matter: that is where the user's
// screenshot lives, and where the old rig put 56% of the frame — from the top of
// the windscreen down — under the player's own car with 15 cm of air over the
// roof. `overCrown` is now never worse than 0.93 m and the car never occupies
// more than 35% of frame height anywhere in either run.
//
// ── PASS 09: THE SLOW END EQUALS THE STANDING ARM, AND THAT IS STRUCTURAL ──
//
// The standing pose is CHASE_DIST_STAND = 8.8 m and the `stand` blend below runs
// it out between 1.5 and 11 m/s. With a slow end of 7.4 m the composed arm was
// therefore V-SHAPED IN SPEED: 9.10 m parked → 7.88 m at 40 km/h → 9.15 m at
// 320 km/h. Pulling IN by 1.2 m and then pushing back OUT by 1.3 m every time the
// car leaves a hairpin is a yo-yo in the literal sense, and the lens ramp does not
// hide it — the car's apparent height measured 0.3999 parked, 0.4238 at 40 km/h
// and 0.2504 at 320: it got BIGGER over the first third of the range and smaller
// after. Apparent size is the audience's speed cue, and a cue that reverses is
// worse than no cue.
//
// SLOW == STAND is what makes the reversal impossible rather than merely small.
// `distNom` is lerp(lerp(SLOW, FAST, ease), STAND, stand); with SLOW = STAND the
// inner lerp is a non-decreasing function of speed that starts AT the value the
// outer lerp pulls toward, so the outer blend can only ever interpolate between
// two points on a rising curve. No choice of `stand`, and no retune of the ramp,
// can make it dip. Picking a slow end "high enough that the dip is small" would
// have left the next pass free to tune the dip back in.
//
// It cannot disturb the standing pose: at 0 m/s `stand` is 1 and `distNom` is
// exactly CHASE_DIST_STAND either way. The DEPRESSION blend is untouched, so the
// parked camera keeps the extra look-down that lets it see over a grid. And the
// arm it lengthens — 20 to 150 km/h, by up to 1.0 m — moves the two numbers pass
// 08 was defending the safe way: MORE clearance over the roof crown, and a
// SMALLER car in frame.
const CHASE_DIST_SLOW = 8.8;
const CHASE_DIST_FAST = 9.35;
/**
 * Composed floor on the arm, metres, measured horizontally from the car's origin.
 * The origin is near the CoG and the car is 4.44 m long, so 6.2 m here is 4.0 m
 * behind the rear bumper.
 *
 * IT IS A BACKSTOP AND IT IS MEANT NEVER TO BIND: the ramp above starts at 8.8 m,
 * and the deepest the two shortening terms can go is the braking surge plus the
 * full corner-entry pull (0.34 + 0.20·speedT), i.e. 8.43 m at 40 km/h and 8.81 m
 * at 317 km/h (pass 09 cut both — see the EFFORT SIGNAL block by CHASE_SURGE; the
 * pass-08 figures were 0.60 + 0.45·speedT, 6.74 m and 7.85 m). What it catches is
 * the case the pass-01 arithmetic did not: some
 * future term, or some combination of them, summing to something that puts the
 * lens inside the car it is filming. Clamping the SUM is the whole point — the
 * bug being fixed here is three separate, individually reasonable terms stacking.
 */
const CHASE_DIST_MIN = 6.2;
/**
 * Arm height is not a constant: it is derived from the DEPRESSION ANGLE we want
 * to view the car at, because that angle — not the height — is what decides
 * whether you read the flanks and shoulder line or a plan view of the roof, and
 * it is the thing that silently changes whenever the boom length is retuned.
 *   height = CAR_CENTRE_Y + distNom · tan(depress)
 *
 * `distNom` IS THE UNSURGED ARM. Deriving the height from the surged one is half
 * of user bug 12 (see the FRAMING NOTE above): it let a braking, corner-entry or
 * low-speed shortening of the boom pull the lens down onto the roofline, three
 * terms deep, where no single-term clamp could see it.
 *
 * 10.7° slow / 11.6° fast puts the eye at 1.62 m → 2.05 m above the CoG (2.07 →
 * 2.50 m over the deck) — i.e. the arm rises with speed while the shot's
 * character stays put, since the depression barely moves. Both ends are well
 * clear of the 0.784 m roof crown; `CHASE_ROOF_CLEAR` is what makes that a
 * property of the rig rather than of these two numbers.
 */
const CHASE_DEPRESS_SLOW = 0.1870;
const CHASE_DEPRESS_FAST = 0.2028;
/**
 * ── THE STANDING / GRID POSE ────────────────────────────────────────────────
 *
 * USER BUG 8: "at the start, the position of the car vs the camera makes that I
 * cannot see anything and I actually see parts of the other cars floating in
 * front of me."
 *
 * The two constants above are a SPEED ramp, and a speed ramp has no opinion
 * about a standstill: at 0 km/h it just hands over its slow end, which in pass 06
 * was 6.4 m back and 1.58 m up. That is a fine 40 km/h framing and a terrible
 * standing one, because a starting grid is the one situation where the
 * interesting geometry is neither the car nor the road but the ROW OF CARS the
 * camera is parked in the middle of. Measured on the grid (tools/probe9.mjs): two
 * rivals 7.92 m behind the player, i.e. 1.57 m horizontally from the camera and
 * ~1 m under the lens, with the boom passing straight between them.
 *
 * PASS 08 MADE THIS ARGUMENT STRONGER, NOT WEAKER. The slow end of the ramp is
 * now 7.4 m / 1.62 m, which puts the lens 0.52 m horizontally from that rival's
 * origin — i.e. almost exactly over its roof rather than over its bonnet. The
 * standing pose below is what keeps the opening frame out of that geometry, and
 * every number in it is unchanged and re-measured this pass (see the offline
 * harness: 8.80 m back and 2.30 m up on the flat, 2.74 m on the grid's grade,
 * bit-for-bit what pass 07 published).
 *
 * So the standing case gets its own pose — higher and further back, looking down
 * the road over the grid, which is what every shipped racer does on the line —
 * and it eases into the normal chase arm as the car gets moving. It is a THIRD
 * end of the same lerp, not a special case with its own code path, so there is
 * exactly one arm solver and nothing to cut between.
 *
 * MEASURED, by driving this class offline against the grid geometry probe9
 * reported and projecting the car's body box through the live camera matrices
 * (stations span z ±2.221, half width 0.98, roof crown +0.784 over the CoG):
 *
 *                                    6.4 m / 12.0°      8.8 m / 13.3°
 *   camera over the CoG                 1.58 m             2.30 m
 *   clear air over the roof crown       0.80 m             1.52 m
 *   nearest RIVAL BODYWORK              0.80 m             1.52 m
 *   player's car, rear-face width       38.6 %             24.3 %
 *   player's car, silhouette area       18.8 %              8.4 %
 *   player's car, NDC y                 −0.476             −0.374
 *   horizon, fraction of frame height    0.380              0.310
 *   (same, on the −20% grade the grid actually sits on)
 *   player's car, NDC y                 −0.308             −0.315
 *   horizon                              0.296              0.280
 *
 * Read the third row twice. In the old pose the camera is not merely close to a
 * rival, it is parked 0.80 m ABOVE ITS BONNET — 6.4 m behind the player puts the
 * lens inside the length of the car 7.92 m behind, which is where "parts of the
 * other cars" comes from. 8.8 m is deliberately NOT far enough to clear that row:
 * past ~10.1 m the trailing row stops being under the camera and starts being
 * BETWEEN the camera and the player, which is worse. The fix is the 1.52 m of air
 * over its roof, which puts its silhouette 63° below the bottom edge of frame.
 *
 * The ramp ends at 11 m/s (40 km/h): by then the grid is behind you, the arm is
 * the normal one, and the whole transition has been ~2 s of the position spring
 * closing 2.4 m and dropping 0.8 m — a dolly-in, not a cut.
 */
const CHASE_DIST_STAND = 8.8;
const CHASE_DEPRESS_STAND = 0.2323;
/** Speeds (m/s) over which the standing pose hands over to the speed ramp. */
const CHASE_STAND_LO = 1.5;
const CHASE_STAND_HI = 11;
/**
 * ══ PASS 10 — THE ARM IS PLACED IN THE CAR'S FRAME, NOT THE WORLD'S ══════════
 *
 * USER BUG 15, THIRD REPORT: "the car still makes that spring / yo-yo effect,
 * mostly when accelerating. I guess the camera distance tries to catch up with
 * the acceleration but they are not in sync." That reading is exactly right, and
 * the thing that was out of sync is not a gain — it is a CLOCK.
 *
 * THE MEASUREMENT. tools/probe22.mjs logged 438 live frames of a full-throttle
 * straight (shots/camera-trace.json). The boom swung 8.02–9.99 m — 1.98 m —
 * against a designed speed ramp of 0.55 m. The nine previous passes' offline
 * harness measured 1.9% of frames growing while the live build measured 39%,
 * and the reason is one line of the harness: it stepped the rig at a FIXED
 * dt = 1/60.
 *
 * THE CAUSE, from core/Engine.ts. Physics runs on a FIXED-STEP ACCUMULATOR at
 * PHYSICS_HZ = 120 while the frame — and this rig — runs at the wall clock:
 *
 *     acc += dt;  while (acc >= 1/120 && steps < 8) { fixed(1/120); acc -= 1/120; }
 *
 * So `physics.position` is a STAIRCASE in wall time: it lags the true trajectory
 * by `acc` seconds, and `acc` sawtooths across [0, 1/120) every single frame. The
 * car is therefore up to v/120 metres early or late in the frame it is drawn in —
 * 0.06 m at 25 km/h, 0.35 m at 150, 0.46 m at 200 — and on a hitch, where the
 * loop takes its 8 substeps and drops the remaining debt, up to v·(dt − 8/120),
 * i.e. 1.7 m at 200 km/h. Every one of those numbers is in the live trace:
 * ±0.06 m of frame-to-frame alternation over the first second, ±0.5 m by 200 km/h,
 * and a single 0.10 s frame at t = 8.57 s that collapsed the boom by 1.46 m.
 *
 * WHY THE OLD RIG TURNED THAT INTO A YO-YO INSTEAD OF ABSORBING IT. The arm was a
 * spring on a WORLD-SPACE target, so the camera moved on the wall clock while the
 * car moved on the physics clock, and the measured quantity — the distance between
 * them — carried the whole of the difference. The velocity feed-forward that used
 * to live here made it worse in the only way that matters: to cancel the spring's
 * ramp lag it parked the TARGET v·smoothTime ≈ 7 m up the road, so the camera was
 * permanently seven metres behind its own target and took a dt-sized bite out of
 * that gap every frame. A jittery dt then modulates the bite, and the modulation
 * is proportional to speed — which is why the artefact grows with speed and shows
 * up as apparent-size pumping under acceleration.
 *
 * THE FIX IS STRUCTURAL, NOT A CONSTANT. The arm is now KINEMATIC IN THE CAR'S
 * FRAME: the spring smooths the ARM OFFSET (a car-relative vector that changes
 * over seconds) and the offset is then hung off the car's live position. The
 * camera therefore copies the staircase exactly, the subtraction cancels it to
 * the last millimetre, and camera-to-car distance is the designed geometry at
 * every frame rate, at every frame time, and across a hitch. The feed-forward is
 * gone with it: a spring that no longer chases a translating target has no ramp
 * lag to cancel, so there is nothing left for a `− dt/2` discrete correction to
 * be wrong about either.
 *
 * WHAT IT COSTS, honestly. The camera now inherits the car's own position
 * staircase, so the WORLD flows past with up to v/120 m of judder instead of the
 * subject pulsing. That trade is the right way round twice over: the judder is
 * already there (the car model is drawn at the same unimterpolated position, so
 * it already judders against the road), and a ±12% modulation of a background
 * that is moving 1.85 m per frame is far below the threshold of a 5% pulse in the
 * size of the high-contrast object in the middle of the frame. It cannot be
 * removed from this file in any case — only a render-time interpolation of the
 * physics state can remove it, and that is Engine's and VehicleModel's to make.
 *
 * MEASURED, offline against a faithful replica of the live loop (fixed 120 Hz
 * accumulator, MAX_SUBSTEPS 8, dt clamped at 0.1, driven by the dt sequence
 * replayed straight out of shots/camera-trace.json):
 *
 *                                        BEFORE (pass 09)      AFTER (pass 10)
 *   0 → 204 km/h, standing start:
 *   frames the car GREW while accelerating   39.7%                 0.7%
 *   screenH residual about its speed trend    1.29% mean            0.11% mean
 *                                            13.62% max             2.71% max
 *   worst per-shift boom swing                0.313 m               0.005 m
 *   boom range over the run                   1.574 m               0.331 m
 *   24 → 170 km/h, the live trace's own dt:
 *   frames the car GREW while accelerating   39.2%                 0.0%
 *   worst per-shift boom swing                0.409 m               0.008 m
 *
 * The live build measured 32.8–39.0% growing frames against the harness's 39.2%,
 * which is the first time in ten passes the two agree — the old harness's 1.9%
 * was an artefact of its fixed timestep and nothing else. And the AFTER numbers
 * are now identical to four figures at a replayed live dt, a synthetic 38 fps
 * jitter, a fixed 60 Hz and a fixed 144 Hz: the boom no longer knows what the
 * frame rate is.
 *
 * The 0.331 m of boom range that is left IS the speed ramp (8.80 → 9.35 m plus a
 * settled surge) — the designed dolly-out, and the only thing still moving it.
 */
/**
 * Rate at which the speed that drives the ARM's geometry follows the real speed.
 * τ = 0.17 s. The arm is now placed kinematically from this number, so it is the
 * one place a step in speed could become a step in the boom; a gentle low-pass
 * costs nothing (the ramp is 0.55 m over 88 m/s, so even a 1 m/s step is 6 mm)
 * and guarantees that no future drivetrain change can put a discontinuity into
 * the subject's size. The fov, the shake and the compose terms keep reading the
 * raw `speedT`.
 */
const CHASE_RAMP_RATE = 6;
/**
 * The vertical is the ONE axis that still gets filtered against the car.
 *
 * Anchoring rigidly to `physics.position` is what makes the boom exact, but it
 * would also hand the lens every centimetre of suspension bob. The bob is a
 * 2–4 Hz wobble of a few cm on the CAR'S Y ONLY, and the boom is 9 m long with
 * 2.1 m of rise, so rejecting it costs the boom `dy · 2.1 / 9.5` ≈ 2 mm and buys
 * back all of the ride quality the world-space spring used to provide.
 *
 * It is a COMPLEMENTARY filter, not a lag: the vertical rate is low-passed
 * separately (CHASE_VY_RATE, τ = 0.42 s) and integrated forward, and only the
 * residual is corrected toward the car (CHASE_BOB_RATE, τ = 0.20 s). On a
 * constant gradient the prediction is exact and the filter has NO steady-state
 * error — which is what keeps the −25%/+32% slope floor where pass 07 measured
 * it — while a 3 Hz bob is absent from the prediction and gets attenuated by the
 * corrector. CHASE_BOB_MAX bounds the whole thing at a hand's width so a crest
 * transient can never turn it into a framing term.
 *
 * MEASURED, 180 km/h on the flat with a ±4 cm 3 Hz bob driven through the car's
 * Y: 80 mm of car motion arrives at the lens as 40 mm, the boom moves 23 mm
 * (0.24% of itself) and the settled −25% / +32% gradient poses are unchanged to
 * 5 mm. The pass-09 gradient-profile ride metric — worst camera Y step over the
 * whole synthetic profile — went 99.2 → 101.8 mm at 70 km/h and 285.1 → 290.8 mm
 * at 200 km/h, i.e. the vertical is as smooth as the world-space spring was.
 */
const CHASE_VY_RATE = 2.4;
const CHASE_BOB_RATE = 5;
const CHASE_BOB_MAX = 0.30;
/** How much of the velocity heading (vs body yaw) the arm trails. */
const CHASE_TRAVEL_WEIGHT = 0.84;
/**
 * Metres of lateral lag per g of cornering load. Pass 02: "in 01 the car is
 * mid-corner but the camera is square behind it, so the corner geometry is
 * invisible". 0.52 m/g topped out at 1.25 m, which at this arm length is ~11°
 * of arc — not enough to see round the car. 0.80 m/g to a 2.1 m cap swings the
 * arm to the OUTSIDE of the turn far enough that the corner exit opens up.
 */
const CHASE_LATERAL_G = 0.80;
const CHASE_LATERAL_MAX = 2.10;
/**
 * Metres the boom stretches per g of longitudinal accel (negative = closes).
 *
 * THIS IS THE ONLY PLACE THE BOOM IS ALLOWED TO CLOSE, and it is deliberately a
 * TRANSIENT: it tracks `gLon`, which is zero in any steady state, so the closing
 * is a punctuation on the brakes and not a pose. Dropping toward the deck under
 * power is a legitimate device — it is just not allowed to be where the rig
 * LIVES at 200 km/h, which is what user bug 12 was. It also no longer moves the
 * lens down at all: see CHASE_DEPRESS_SLOW, `height` comes off the unsurged arm.
 *
 * The in/out asymmetry (closing smaller than opening) and the smaller corner pull
 * are pass 08: with the arm starting 1 m longer than it did, the same fractions
 * of it are bigger absolute moves, and the two shortening terms are the ones that
 * stack.
 *
 * ════════════════════ THE EFFORT SIGNAL (user bug 15) ════════════════════
 *
 * THE BUG. "The car looks like it accelerates and decelerates — the visual effect
 * is like a yo-yo, going further away and then getting closer to the camera and
 * again further away, in seconds." The car was not surging. The camera was.
 *
 * WHAT IT WAS NOT. Every filter in this file is either a first-order `damp` or a
 * SmoothDamp, and SmoothDamp is critically damped BY CONSTRUCTION (poles at −ω
 * twice, ζ = 1 exactly). Cascading them can only ever produce more real poles, so
 * no chain in the chase path has a complex pair and none of them can ring. That
 * is not an argument, it is measured: pinned to an exactly constant velocity on
 * exactly flat ground the boom settles to 8.6 mm of residual at 200 km/h and
 * 23 mm at 300, and the car's apparent height varies 0.2% of its mean. There is
 * no oscillator in here to find.
 *
 * WHAT IT WAS. The rig had too much GAIN on signals that are themselves fast.
 * `gLon` in real driving is not a slow envelope — it is a 1–2 Hz square wave: the
 * gearbox cuts torque for SHIFT_TIME = 0.14 s at every upshift, the driver
 * modulates, the tyres load and unload. Feeding that through `damp(…, 7, dt)`
 * (τ = 0.14 s, i.e. a corner at 1.1 Hz — it passes the very band that hurts) into
 * BOTH the boom length AND the lens meant the camera reproduced the driver's
 * right foot as apparent-size modulation. Measured at a PINNED 200 km/h, gLon
 * alternating ±0.9 g at 0.5 Hz: 0.91 m of boom, 6.2° of fov, and the car's
 * apparent height swinging 23.4% of its mean. That is the yo-yo, and none of it
 * was the car.
 *
 * THE FIX, and why it is a signal choice and not a tuning tweak. Apparent subject
 * size is the strongest cue a camera has; it must be a function of SPEED, which
 * changes over seconds, and not of ACCELERATION, which changes over tenths. So
 * everything that scales the subject — the boom surge and the fov kick — now runs
 * off `surgeG`, one shared low-pass at SURGE_RATE (τ = 0.83 s, corner 0.19 Hz).
 * A sustained pull out of a corner still reads; a gear shift and a throttle blip
 * cannot reach the lens at all. The gains come down to match, because a slow
 * filter at the old gain is only a slower yo-yo.
 *
 * ONE filter, and a symmetric one. The fov kick used to have its own second lag
 * with a fast attack and a slow release; two lags in series is the stacked
 * smoothing that turns a well-behaved pair of stages into something with a
 * personality, and an asymmetric one RECTIFIES an oscillating input into a DC
 * offset plus a pump — the exact complaint. It is gone: `surgeG` is the only
 * shaping, and the fov spring is the only smoothing after it.
 *
 * ══ PASS 10: IT IS NOW THE ONLY EVENT-DRIVEN TERM LEFT IN THE BOOM ══════════
 *
 * With the arm placed kinematically (see the PASS 10 block by CHASE_RAMP_RATE)
 * every other source of boom motion is either a slow function of speed or is
 * zero on a straight. That makes `surgeG` the whole of the per-gear-shift swing,
 * and the acceptance bar for that swing is 0.10 m.
 *
 * A real upshift is not the 0.14 s torque cut on its own: the live trace shows
 * gLon falling from ~0.8 g to ~−0.1 g and back over ~0.35 s. Through the old
 * τ = 0.83 s filter that is 34% of a 0.9 g step, and at 0.30 m/g it is 0.093 m of
 * boom — the bar, exactly, with nothing left for anything else. τ = 1.18 s and
 * 0.20 m/g put it at 0.045 m. The sustained signal the term exists for is
 * untouched: a 3 s corner exit still arrives at 92% of its amplitude.
 */
const CHASE_SURGE = 0.20;
const CHASE_SURGE_OUT = 0.42;
const CHASE_SURGE_IN = 0.34;
/**
 * Rate for `surgeG`, the shared slow twin of `gLon`. τ = 1/0.85 = 1.18 s, so a
 * 0.14 s shift torque-cut arrives as 11% of its amplitude and a 0.5 Hz throttle
 * cycle as 43%, while a 3 s corner exit arrives essentially whole.
 */
const SURGE_RATE = 0.85;
/**
 * Metres the boom shortens on corner entry, scaled by speed. Cut from 0.45 for
 * the same reason as the surge: `steer` is a τ = 0.1 s signal and this term put
 * it straight into the subject's size. It survives because turn-in genuinely
 * needs the near tarmac out of the bottom of frame — it just does not need a
 * half-metre of it. Measured contribution at a pinned 200 km/h with the wheel
 * sawing 0.35 rad at 0.5 Hz: 2.1% of apparent height before, 0.9% after.
 */
const CHASE_CORNER_PULL = 0.20;
/**
 * Metres the boom stretches per radian of drift angle. Was 1.5, which at a 0.3 rad
 * slide was 0.45 m of boom moving at the frequency of the driver's hands — 6.7% of
 * apparent height on its own. The slide is already told by the arm trailing the
 * TRAVEL direction, by the lateral offset and by the roll; it does not also need
 * to resize the car.
 */
const CHASE_DRIFT_STRETCH = 0.55;
/** Arm yaw spring time constants, seconds (smaller = tighter). */
const CHASE_YAW_TIME = 0.20;
const CHASE_POS_TIME_SLOW = 0.24;
const CHASE_POS_TIME_FAST = 0.14;
/** Look-at springs: yaw noticeably tighter than pitch. */
const LOOK_YAW_TIME = 0.10;
const LOOK_PITCH_TIME = 0.26;
const LOOK_ROLL_TIME = 0.40;
/**
 * Aim height above the CoG. Raised with the arm: aiming at the car's waistline
 * from a higher arm would only add depression and put MORE near tarmac in
 * frame. Aiming ~0.55 m over the roof keeps the optical axis shallow, which is
 * what parks the car in the lower third with landscape above it.
 */
const CHASE_AIM_HEIGHT = 1.15;
/** Aim lead ahead of the car, seconds of travel. */
const CHASE_LEAD_TIME = 0.13;
const CHASE_LEAD_MAX = 6.5;
/**
 * COMPOSITION IS EXPRESSED IN FRAME FRACTIONS, NOT RADIANS.
 *
 * Pass 02 set the standing bias to 0.055 rad and pass 03 measured the result:
 * the car's centroid landed at x = 0.532 of frame width in shot 03 and 0.514 in
 * shot 01 — i.e. dead centre to within 3%, exactly as designed, because 0.055 rad
 * at an 80° horizontal lens IS 3% of frame width. A radian offset also means a
 * different composition at every FOV, so the framing drifted with speed.
 *
 * These are fractions of frame WIDTH by which the subject is pushed off the
 * centre vertical; `composeYaw()` converts to a yaw angle using the LIVE fov and
 * aspect, so the composition is identical at 40° and at 58°.
 *
 * Positive = subject to the RIGHT of centre. Cornering right (gLat > 0,
 * steer > 0) must therefore be NEGATIVE, parking the car left of centre so the
 * corner exit — where the car is going — owns the empty side of the frame.
 */
const CHASE_COMPOSE_G = 0.055;
const CHASE_COMPOSE_STEER = 0.155;
const CHASE_COMPOSE_DRIFT = 0.110;
/** 0.20 of frame width off centre puts the subject exactly on a third (0.30/0.70). */
const CHASE_COMPOSE_MAX = 0.20;
/**
 * Standing bias, in frame widths. On a straight there is no corner to compose
 * around, and a bilaterally symmetrical frame is the most inert composition
 * available ("splitting the frame into two mirror halves"). 0.115 puts the car
 * at 0.615 of frame width — off the centre vertical by an unmistakable margin,
 * short of a full third so the cornering term still has somewhere to go. It
 * fades as the cornering term takes over, so the two can never cancel.
 */
const CHASE_COMPOSE_BIAS = 0.115;
/**
 * HORIZON PLACEMENT IS NOW AN ABSOLUTE TARGET, NOT AN OFFSET.
 *
 * The old rig aimed at a lead point and then nudged the pitch, so where the
 * horizon actually landed was whatever fell out of the arm height, the aim
 * height and the lead distance. Pass 03 measured 0.43–0.45 of frame height in
 * the gameplay frames — near enough dead centre to earn "the horizon is pinned
 * dead centre, giving equal weight to a featureless sky and a featureless
 * field".
 *
 * `horizonFrac` is now solved for directly: the camera pitch is set so the true
 * (0° elevation) horizon lands at this fraction of frame height, given the live
 * vertical fov. 0.38 = upper third, sky owns 38% of the frame.
 *
 * The grade term shifts it toward the centre on a climb (tilt UP, look over the
 * crest) and toward the top on a descent (tilt DOWN, follow the road away). Sign
 * check: y_frac = 0.5 + tan(pitch)·k, so a LARGER frac means a pitch nearer zero,
 * i.e. tilting up. Climb ⇒ larger frac. That is why the grade is ADDED here even
 * though it was subtracted from the old pitch offset — the quantity changed sign
 * convention, the intent did not.
 */
const CHASE_HORIZON_FRAC = 0.38;
/**
 * …and standing on the grid, where the shot is "down the road over the cars in
 * front" rather than "the car in the landscape". A lower horizon target tilts the
 * lens further down, which is what buys the road ahead its room in frame and
 * lifts the player's own car off the bottom edge from the raised standing arm.
 * Blended on the same `stand` weight as the arm; see CHASE_DIST_STAND.
 *
 * It is a target, not a guarantee: CHASE_HORIZON_MIN still owns the floor, and on
 * the −20% grade the grid sits on the grade term takes it there (0.31 − 0.084 →
 * clamped to 0.28), which is measured and fine. Going below 0.28 to lift the car
 * further would spend the sky the composition needs; 8.8 m / 13.3° was chosen so
 * the car's tail lands at 0.90 of frame height WITHOUT needing that.
 */
const CHASE_HORIZON_STAND = 0.31;
const CHASE_HORIZON_SLOPE = 0.42;
const CHASE_HORIZON_MIN = 0.28;
const CHASE_HORIZON_MAX = 0.52;
/** Metres ahead the grade probe samples the ground. */
const SLOPE_LOOK = 34;

// ── THE BOOM'S VERTICAL REFERENCE (user bug 10) ─────────────────────────────
//
// "the 'chase' camera is not always above the car at the correct distance,
// sometimes when in a slope or in a hill, the altitude of the camera is wrong" —
// with a screenshot of the lens down at guardrail height and the car not in
// frame at all.
//
// MEASURED, tools/probe10.mjs, the whole circuit at speed every 500 m: the rig
// held 1.27–1.75 m above the CAR while its height above the GROUND swung
// 1.05–5.31 m, purely as a function of road gradient. Reproduced offline against
// a synthetic profile (−25% descent, +32% climb, a 30 m crest, a 20 m dip, a
// 12 m crest — a straight road so nothing but the gradient can move a number):
//
//                     camAboveCar   camAboveGround   lens vs the road ahead
//   flat                    1.39            1.90            +1.84
//   −25% descent            2.01            1.05  (pinned)  +0.99
//   +32% climb              1.44            3.84            −0.67
//   12 m crest        1.44..2.31      0.56..3.71      +0.50 (sight line 0.46)
//
// TWO DEFECTS IN ONE NUMBER:
//
//  1. THE ARM'S VERTICAL TARGET WAS PURELY CAR-RELATIVE (`p.y + height`), so the
//     ground clearance was whatever the gradient made of it: nominal ± grade ×
//     boom, i.e. ±1.9 m at ±33% on a 5.9 m arm. On a descent that puts the lens
//     UNDER the road, and the only thing that caught it was the old
//     `GROUND_CLEAR_CHASE` = 1.05 m floor — which is guardrail-top height (a
//     barrier is 0.98 m), which is exactly the screenshot. Note the descent rows
//     above: 1.05 is not a coincidence, the rig was RIDING that clamp.
//  2. THE ONLY GROUND PROBE WAS DIRECTLY UNDER THE LENS. One sample cannot see a
//     crest BETWEEN the camera and the car, which is the transient the user
//     photographed: crossing the 12 m crest the lens came within 0.56 m of the
//     deck and the sight line to the car within 0.46 m of the tarmac.
//
// THE FIX: the boom hangs off a SMOOTHED REFERENCE DECK sampled along the arm
// instead of off the car alone, and the result is floored against every one of
// those samples. Arithmetic, with the ground under the car as datum, m = grade,
// d = boom, T = the taps' weighted centroid and B = CHASE_GROUND_BLEND:
//
//   reference deck = datum − m·d·T
//   camera Y       = datum + CAR_DECK + height − B·T·m·d
//   ⇒ clearance    = CAR_DECK + height + (1 − B·T)·m·d
//   ⇒ over the car = height − B·T·m·d
//
// B·T is therefore ONE KNOB TRADING THE TWO APART, and they cannot both be held
// constant: on a slope the car and the ground under the lens are m·d apart by
// definition, so pinning one necessarily swings the other by the same amount.
//   • B·T = 0 is what shipped: framing constant, clearance ±1.9 m.
//   • B·T = 1 is the arm rotated into the road plane: clearance dead constant at
//     height/cos θ — and the lens 1.9 m lower relative to the car, i.e. BELOW ITS
//     ROOFLINE on a 1-in-3 climb, where the measured consequence is that the
//     car's own bodywork hides the road from its nose out to 18 m.
// PASS 08 CHANGED d, AND d IS IN BOTH LINES. The boom is 2.5 m longer at speed
// (user bug 12), and on a climb the lens is pinned on the over-car floor, so the
// clearance is CAR_DECK + floor + m·d and it grew with the arm. Measured over the
// whole synthetic profile, at 70 km/h: the clearance range was 1.40–3.52 m and is
// now 1.40–4.32 m. The FLOOR — which is the half bug 10 was about, the lens down
// at guardrail height on a descent — is unmoved at 1.40 m, and the road clearance
// between the lens and the car improved with it (1.55 → 1.71 m on the climb,
// worst-case over the 12 m crest 1.31 → 1.30 m). What grew is the ceiling on a
// 1-in-3 climb, and it grew by exactly 0.32 × the extra boom. That is not a
// defect to clamp out: it is what a longer boom means on a hill, and shortening
// the arm on gradients to hide it would put back the pose the user photographed.
// ⇒ ~0.6 with the two clamps below owning the extremes. The clamps are the
// guarantee; the blend is what makes the response continuous on the way there.
const CHASE_GROUND_BLEND = 0.9;
/**
 * Taps along the arm as a fraction from the car (0) to the camera (1): the
 * weight each carries in the reference deck, and the scale on the clearance it
 * demands. Weighted toward the camera end (centroid T = 0.66) because that is
 * the end whose clearance is at risk. The −0.12 tap sits ~0.7 m PAST the car and
 * carries no reference weight at all — it exists so a crest peaking just under
 * the car still lifts the lens, while a road climbing away ahead of the car,
 * which is SUPPOSED to be above the lens, cannot (hence the reduced clearance).
 * Five taps ≈ 1.5 m apart on a 5.9 m arm; the sagitta a 12 m-radius vertical
 * curve hides between two of them is 25 mm.
 */
const ARM_TAP_U = [-0.12, 0, 0.35, 0.7, 1];
const ARM_TAP_W = [0, 0.1, 0.22, 0.32, 0.36];
const ARM_TAP_CLEAR = [0.45, 1, 1, 1, 1];
/**
 * Smoothing rate on the reference deck, 1/seconds, through `damp` so it is
 * frame-rate independent. What is damped is the reference's OFFSET FROM THE
 * GROUND UNDER THE CAR, never an absolute world Y: the offset is bounded by
 * grade × boom × T ≈ 1.4 m and changes only when the gradient does, whereas the
 * absolute Y moves at 29 m/s on a 33% grade at 88 m/s and damping that would lag
 * the camera 6 m into the hillside.
 */
const CHASE_REF_RATE = 5;
/**
 * Metres of |tap − the car's own deck| the reference is willing to believe. On a
 * viaduct `terrain.sampleHeight` returns the valley floor tens of metres below
 * the deck the car is standing on — the same trap `clearBarriers` documents —
 * and an unclamped reference would follow it down. The honest range is
 * gradeMax × arm ≈ 0.35 × 7.
 */
const CHASE_REF_TRUST = 2.6;
/**
 * …and if the CAR is not standing on the heightfield at all — bridge deck,
 * mid-jump, anything the corridor grading does not describe — the reference has
 * no datum, so it fades out over this band of |terrainUnderCar − carDeck| and the
 * boom is purely car-relative again. Normal suspension travel plus the corridor's
 * 6 cm drop keep this under 0.2 m.
 */
const CHASE_REF_OFF_LO = 1.2;
const CHASE_REF_OFF_HI = 3.0;
/**
 * FRAMING CLAMP: how far the reference may move the lens relative to the car,
 * and no further. Both ends only ever RESTRICT the reference — neither can move
 * the camera on flat ground, where the reference offset is exactly zero and this
 * whole block is a no-op.
 *
 * The FLOOR IS NO LONGER A CONSTANT: it is `roofFloor` (see CHASE_ROOF_CLEAR),
 * the height that keeps the lens a fixed margin over the model's own roof panel,
 * tilted by whatever attitude the car is in. It used to be a flat 1.05 m applied
 * as `min(height, 1.05)` — the `min` being there so a legitimately short boom was
 * not hoisted by a clamp meant to catch a hill — and that `min` is precisely what
 * let user bug 12 through: once the surge and corner-entry terms had pulled the
 * nominal height under 1.05 the floor simply followed them down. The height no
 * longer depends on those terms at all, so the floor can be unconditional.
 *
 * The ceiling stops a descent turning the shot into a plan view. The CLEARANCE
 * floor below is applied after it and is allowed to beat it, because a lens under
 * the road is worse than a high camera.
 */
const CHASE_OVER_CAR_MAX = 2.6;
/**
 * ── ROOF CLEARANCE (USER BUG 12) ────────────────────────────────────────────
 *
 * Metres of air the chase lens keeps over the car's own roof panel, at every
 * speed, in every attitude, after every other term has had its say.
 *
 * THE REFERENCE COMES FROM THE MODEL, not from a constant here: `IVehicleModel`
 * publishes `cameraAnchor` as "attachment point for the chase camera (roof
 * centre, local space)", and the hero car puts it at (0, 0.80, −0.60) — 16 mm
 * over the measured crown of the roof (yTop = 0.784 at station z = −0.560). The
 * fallbacks below are only reached if a model never places its anchor.
 *
 * IT IS APPLIED TO THE ROTATED POINT, so it tracks the car's attitude instead of
 * assuming a level car. That matters in both directions and by more than the
 * margin itself: nose-DOWN on a 1-in-4 descent the crown swings UP to +0.90 over
 * the origin (the panel is 0.56 m behind the origin, so pitching the nose down
 * lifts it), and nose-UP on a 1-in-3 climb it drops to +0.58. A fixed world-Y
 * floor would be 0.32 m wrong on the descent — in the unsafe direction, and on
 * exactly the grade where the ground-referenced solve is already lifting the lens.
 *
 * 0.68 m is set from the failure it has to prevent, not from taste. At 200 km/h
 * the lens sits 8.4 m back on a 52° lens, where 0.68 m of elevation over the
 * crown is 4.6° of arc — enough that the roof reads as a surface below you rather
 * than as the plane you are sighting along, which is what the user photographed
 * at 0.05 m. Above ~0.8 m the extra clearance stops being visible at this boom
 * length and starts costing road ahead, and the speed ramp already delivers
 * 0.84–1.27 m unaided, so this is a floor that in normal driving never binds.
 */
const CHASE_ROOF_CLEAR = 0.68;
/** Fallback roof-panel reference if the model never placed `cameraAnchor`. */
const ROOF_REF_Y = 0.80;
const ROOF_REF_Z = -0.60;
/** The band of `cameraAnchor.y` values that can plausibly be a roof centre. */
const ROOF_REF_Y_MIN = 0.35;
const ROOF_REF_Y_MAX = 1.6;
/**
 * CLEARANCE FLOOR: metres the lens keeps above every tap along the arm. The old
 * single-probe floor was 1.05 m — i.e. 0.99 m over the tarmac, dead level with
 * the top of a 0.98 m guardrail, which is what the user photographed — and the
 * rig sat on it for the whole of every descent. 1.40 puts the lens 1.34 m over
 * the tarmac, looking OVER a barrier rather than through it.
 *
 * It is deliberately set where the reference blend's own answer already is at
 * −25% (measured: both want 1.30 there), so the floor stays a backstop that only
 * binds past about −20% rather than a second, competing opinion about the arm.
 * Raising it further is a straight trade against framing, measured: 1.60 pushes
 * the car's centre to 0.85 of frame height on a 1-in-3 descent, against the
 * 0.86 the pitch envelope allows, so 1.40 (0.81) is where the honest room ends.
 *
 * THE STANDING FLOOR STAYS AT 1.05. The grid pose (see CHASE_DIST_STAND) is a
 * hand-composed shot whose framing was measured on the actual −20% grade the grid
 * sits on, riding exactly this clamp — 8.8 m back, 2.53 m over the car, rivals
 * all ahead and below. Bug 10 is about driving; the standing ramp hands over by
 * 40 km/h, and both this floor and the reference blend fade in on the same
 * `stand` weight, so the opening frame is left bit-for-bit alone.
 */
const CHASE_CLEAR_MOVING = 1.4;
const CHASE_CLEAR_STAND = 1.05;

// field of view — all VERTICAL (three.js convention). ×1.66 for the 16:9
// horizontal equivalent: 40° vertical ≈ 67° horizontal.
const FOV_CHASE_BASE = 38;
const FOV_CHASE_WIDE = 58;
const FOV_HOOD_BASE = 44;
const FOV_HOOD_WIDE = 58;
const FOV_BUMPER_BASE = 47;
const FOV_BUMPER_WIDE = 62;
/**
 * Cockpit lens. 38° vertical was set in pass 03 to keep the windscreen header out
 * of frame while the model's eye anchor sat at y = 0.600 (0.748 m seated eye
 * height — nobody is that tall sitting down). The model has since dropped the
 * anchor to y = 0.492, which lifts the header rail from 17.7° to 32.3° above the
 * eye, i.e. clean out of frame at any lens up to 60° vertical. That removes the
 * reason for the narrow lens, and the narrow lens was itself pushing the dash
 * crown down to 0.84 of frame height, which is the "the cowl is not even visible"
 * complaint.
 *
 * Arithmetic at the model's authored anchor (eye 0.492/−0.455, dash crown
 * y = 0.341 at z = +0.270, i.e. 11.8° below the eye) with COCKPIT_PITCH_UP:
 *   42° vertical  ⇒ horizon at 0.476, dash crown at 0.780 (dash owns the bottom
 *                   22% of frame), header rail 22.2° above the top edge.
 * If the model ever puts the eye back up at 0.600 the header returns at 13.8% of
 * frame height — marginally worse than the pass-03 frame, not catastrophically.
 */
const FOV_COCKPIT_BASE = 42;
const FOV_COCKPIT_WIDE = 52;
/**
 * Exponent on the normalised speed that drives every base→wide FOV ramp. It
 * used to be 1.15, which spent almost the whole widening above 250 km/h and
 * left the 90–170 km/h band — where the game actually lives — inside 3° of the
 * parked lens. Below 1 the mid range gets most of the ramp: 40° parked, 46° at
 * 94 km/h, 49° at 167 km/h.
 */
const FOV_SPEED_EXP = 0.85;
/**
 * Degrees the lens opens under sustained power and closes under sustained braking.
 * Halved in pass 09 (from 3.2 / 4.2) and moved onto `surgeG`. Together those two
 * changes are worth more than either: 7.4° of authority driven by a τ = 0.14 s
 * signal is a lens that visibly breathes at every gear change, and the eye reads
 * a breathing lens as the SUBJECT changing distance — which is precisely the
 * "further away then closer again, in seconds" being fixed. 3.6° driven by a
 * τ = 0.83 s signal still punctuates a corner exit and cannot follow a shift.
 */
const FOV_ACCEL_KICK = 1.6;
const FOV_BRAKE_PULL = 2.0;
const FOV_TIME = 0.34;
const FOV_LOOKBACK_WIDEN = 6;
const ORBIT_FOV_TIGHT = 46;
const ORBIT_FOV_WIDE = 62;

// ── the vista solver (Orbit above VISTA_MIN_DIST) ───────────────────────────
//
// pass-03 blocker: "the 'elevated wide vista at dawn' frame contains no vista.
// There is no sky and no horizon anywhere in the image." Measured on
// shots/pass03/07-dawn-vista.png: zero sky pixels, 100% ground, max luminance
// 167/255 across the whole frame.
//
// It was not a bad constant. The harness asks for distance 30 / height 11 /
// pitch +0.07, which resolves to a camera 11 m above the car looking 23.8° DOWN
// (the harness author read `pitch` with the opposite sign to the one documented
// above, and 11 m of elevation cannot see over a hillside anyway). An offset from
// the car cannot compose a vista, because whether there is a horizon in frame is
// a property of the TERRAIN, not of the offset.
//
// So above VISTA_MIN_DIST the params become a brief rather than a transform, and
// the rig solves the shot against the actual heightfield: search azimuth × camera
// lift, measure the terrain skyline elevation along each candidate view ray, and
// pick the placement whose pitch puts that skyline on the upper third with the
// car still large enough to read and not occluded by a ridge. Everything is
// measured, so "30% of frame is sky" is a guarantee of the solve rather than a
// hope about a constant.
/** Orbit distances at or above this are a vista brief, not a detail shot. */
const VISTA_MIN_DIST = 16;
/** Vertical fov for the vista, ≈57° horizontal ≈ a 40 mm lens — compresses ridges. */
const VISTA_FOV = 34;
/** Where the terrain skyline should land, as a fraction of frame height. */
const VISTA_SKY_FRAC = 0.32;
/** The car may not sink below this fraction of frame height. */
const VISTA_CAR_FRAC_MAX = 0.86;
/** …nor read smaller than this fraction of frame width. */
const VISTA_CAR_WIDTH_MIN = 0.062;
/** Metres of car presented to a three-quarter view (4.5 long × 1.95 wide). */
const VISTA_CAR_EXTENT = 4.3;
/** Nominal look-down that ties horizontal distance to camera lift: d = lift/tan. */
const VISTA_NOM_DEPRESS = 0.262;
/** Candidate camera lifts above the car, metres. */
const VISTA_LIFTS = [9, 16, 26, 42];
/** Azimuths tried, evenly spaced from the requested one. */
const VISTA_AZ_COUNT = 16;
/** Ranges along the view ray at which the terrain skyline is measured, metres. */
const VISTA_RAY = [45, 90, 160, 260, 400, 580, 800];
/** Canopy/prop height added to sampled terrain — treetops are not sky either. */
const VISTA_CANOPY = 3.0;
/** Fractions along camera→car at which occlusion by an intervening ridge is tested. */
const VISTA_OCCLUDE = [0.35, 0.55, 0.75];
/** Subject offset from the centre vertical, in frame widths. */
const VISTA_COMPOSE = 0.16;
/** Metres the car may move before the terrain search is redone. */
const VISTA_RESOLVE_DIST = 25;
const VISTA_MIN_CLEAR = 2.5;

// near plane
/**
 * The scene runs a 0.18 m near plane against a 12 km far plane and no
 * logarithmic depth, so the near plane is only pulled in where it has to be:
 * the in-car views, where the dash, the wheel rim and the bonnet sit inside
 * 20 cm of the eye. Every other mode keeps the default so distant terrain does
 * not start z-fighting.
 */
const NEAR_DEFAULT = 0.18;
const NEAR_INTERIOR = 0.05;
/**
 * Chase sits a little further out. It is the only mode whose camera can be
 * shoved against a wall or a rival's flank by the world rather than by us, and
 * 0.30 m in front of the lens is close enough that a surface there is a
 * full-frame smear of unlit texture whichever way it is resolved — clipping it
 * away is strictly better than showing it. This is a COSMETIC BACKSTOP ONLY:
 * `clearBoom` is what stops the camera being there in the first place, and the
 * pass that added this line added it second, on purpose.
 */
const NEAR_CHASE = 0.30;

// ── camera intrusion: "collide the boom" ────────────────────────────────────
//
// USER BUG 8, second half: "I actually see parts of the other cars floating in
// front of me". The rig has always pushed itself up out of the terrain and had
// no defence against anything else, so on the grid it parks 1.57 m from a rival
// (probe9) and, per shots/start/grid-chase.png, inside the start complex's
// concrete. The standard solution is the one every third-person camera ships:
// treat the arm as a boom and SHORTEN IT until the camera is clear, never move it
// sideways and never teleport it. Continuity comes from three places at once —
// the retraction is a scalar along an arm that is itself continuous, the release
// is damped, and the result still goes through the position spring.
/**
 * Rival keep-out volume. NOT a sphere — that was the first attempt and measuring
 * it killed it: a car is 4.44 m long, so a sphere on its origin big enough to
 * cover its nose (2.22 m) reaches 2.22 m sideways and upwards too, and retracts
 * the boom for every car that merely draws alongside. A sphere small enough not
 * to do that leaves the nose sticking out of it — with r = 1.75 the measured
 * result was the camera resting 0.09 m off a tailgating rival's bonnet.
 *
 * So: a CAPSULE along the body axis, with an ellipsoidal cross-section, because a
 * car is much wider than it is tall. Axis half-length 1.5 m + 1.55 m of radius
 * reaches 3.05 m fore and aft (0.83 m past the nose), 1.55 m laterally (0.57 m
 * past the flank) and 1.20 m vertically (0.42 m over the 0.784 m roof crown).
 *
 * THE VERTICAL NUMBER IS THE NEAR PLANE PLUS A WING. 0.784 + NEAR_CHASE is 1.08;
 * rivals carry a rear aerofoil above the roof line and roll on their springs, so
 * 1.20 m. It is also what decides how often this fires at all, and that was
 * measured rather than guessed: the arm is 1.44 m over the CoG plane at 47 km/h
 * and 1.02 m at 300 km/h, so a rival directly beneath the lens is ignored at
 * ordinary speeds (its roof is 0.6 m down and 89° below the bottom of frame) and
 * retracts the boom only in the near-contact case — at 300 km/h a rival 5.5 m off
 * your bumper puts its roof 0.24 m under the lens, inside the near plane, which is
 * precisely the artefact the user reported.
 *
 * BOOM_RIVAL_FLAT IS THEREFORE THE ONE KNOB if this ever feels too eager. Measured
 * with a rival held at a fixed gap behind the player (unobstructed booms 5.70 /
 * 5.16 / 4.58 m): 100 km/h never retracts at any gap down to 4.5 m; 193 km/h holds
 * 5.16 m at a 7 m gap, closes to 4.11 m at 6 m and 2.79 m at 5 m; 300 km/h closes
 * to 4.34 m at 6 m. Raising the vertical extent retracts sooner, lowering it later.
 * Every retraction is held and rate-limited on the way out (BOOM_DWELL /
 * BOOM_EXTEND) and then springs: the worst
 * single-frame camera step across all of those runs was 5.2 mm at 60 Hz.
 *
 * The axis direction is the PLAYER's forward, used as a proxy for the rival's:
 * `RacerProgress` publishes `worldPosition` and no orientation, and on a grid or
 * in traffic the cars are within ~30° of each other. The error is a few cm of
 * keep-out at the corners of a volume that is already 0.5 m of margin.
 */
const BOOM_RIVAL_R = 1.55;
const BOOM_RIVAL_HALF = 1.5;
/** Vertical scale that turns the sphere into that ellipsoid: 1.55 / 1.20. */
const BOOM_RIVAL_FLAT = 1.2917;
/** Keep-out radius from a barrier segment, metres. Deliberately small: it is a
 *  lens-clearance, not a personal-space bubble, and anything larger retracts the
 *  boom every time the arm swings toward a wall it is flying well above. */
const BOOM_WALL_R = 0.38;
/** A barrier is ignored once the camera is this far above its top. */
const BOOM_WALL_TOP = 0.15;
/** The boom never retracts shorter than this, measured horizontally. Below it the
 *  camera would be inside the car it is filming, which is not an improvement. */
const BOOM_MIN = 2.9;
/**
 * ── RETRACT FAST, HOLD, THEN EXTEND SLOWLY AND LINEARLY (pass 10) ───────────
 *
 * Retraction stays INSTANT: a rival in the near plane is the bug this exists to
 * fix, and two frames of it is two frames too many. Everything on the way back
 * out is now hysteretic, because a boom that snaps in and springs out is a pump
 * waiting for an excuse, and passing traffic supplies one every few seconds —
 * seven rivals and a guardrail either side is a keep-out test that fires and
 * releases continuously.
 *
 * Three properties, and each one is load-bearing:
 *   • ASYMMETRIC — in is a step, out is rate-limited. A transient obstruction can
 *     therefore cost at most one retraction, never a cycle.
 *   • HYSTERETIC — `BOOM_DWELL` seconds of hold before any extension starts, so a
 *     train of brief intrusions coalesces into ONE retraction instead of a
 *     sawtooth at the rate the cars go past.
 *   • RATE-LIMITED and LINEAR — `BOOM_EXTEND` fractions of the arm per second,
 *     not a damped exponential. An exponential is fastest at the instant of
 *     release, which is precisely the part that reads as a pop; a constant rate
 *     is a slow dolly-out and a typical 0.2-of-arm retraction unwinds in 0.7 s.
 */
const BOOM_DWELL = 0.45;
const BOOM_EXTEND = 0.30;
/** Barrier query scratch size. Props documents 18 segments worst case for an 8 m
 *  query on a 24 m grid; 32 leaves headroom without ever growing. */
const BOOM_BUF = 32;

// head physics (cockpit)
const HEAD_LAT_G = 0.026;
const HEAD_LON_G = 0.022;
const HEAD_LAT_MAX = 0.075;
const HEAD_LON_MAX = 0.065;
const HEAD_JOLT = 0.016;
const HEAD_JOLT_MAX = 0.045;
const HEAD_TIME = 0.13;
/** Radians of head roll per g — deliberately tiny. */
const HEAD_LEAN_G = 0.030;
const HEAD_LEAN_MAX = 0.055;
/**
 * Look-into-the-corner. 0.62 rad per rad of steer swung the view 10.7° off axis
 * at full lock, which walks the near A-PILLAR from 23° off-axis to 12.5° — i.e.
 * from the outer fifth of the frame to a third of the way in. Shot 02 was
 * captured mid-steer and a critic read the result as "the aperture is a lopsided
 * hole offset to the right". The eye is 325 mm off centre in a windscreen only
 * ±576 mm wide, so this rig has far less yaw headroom than a centred one: 0.34
 * gives 5.8° at full lock, still perceptible, and leaves the pillar at 0.27 of
 * frame width where it belongs.
 *
 * (Handedness note: the model's anchor is at car-local x = +0.325, and car-local
 * +X is the visual LEFT, so the driver sits on the car's LEFT — it is left-hand
 * drive — and the near pillar is the LEFT-hand one. The angles above are
 * unaffected; only the words "left"/"right" ever were, and which side the seat is
 * on is the car model's call, not the rig's.)
 */
const HEAD_LOOK_STEER = 0.34;
const HEAD_LOOK_DRIFT = 0.30;
const HEAD_LOOK_MAX = 0.20;
const HEAD_QUAT_RATE = 15;
/**
 * The head may lag backwards freely but only travel this fraction of
 * HEAD_LON_MAX forwards. Braking pitches the driver at the windscreen, and the
 * one direction the eye must never drift is INTO the dash plane — the pass-02
 * cockpit frame already had road showing through the dash and a head that noses
 * 6.5 cm further forward under a stop would make it worse, not better.
 */
const HEAD_LON_FWD = 0.45;
/**
 * Eyes-up bias, radians. 0.055 (3.15°) was compensation for an eye point sitting
 * low inside its greenhouse. The model has since dropped the anchor 108 mm, which
 * RAISES everything ahead of the driver in frame — the dash crown moves from 19.3°
 * below the eye to 11.8° — so the same compensation now pushes the cowl down to
 * 0.88 of frame height and the horizon well below centre, which is the pass-03
 * complaint ("the horizon sits in the bottom third… the cowl is not even
 * visible") with the sign flipped rather than fixed.
 *
 * 0.020 rad (1.15°) puts the horizon at 0.476 of frame height — on centre, a
 * hair above it — and the dash crown at 0.780, so the cowl and dash own the
 * bottom fifth of the frame the way they do from a real driver's seat. It is a
 * compensation for the cabin, not a style choice: it tracks the model's anchor.
 */
const COCKPIT_PITCH_UP = 0.020;

// ── cockpit eye-point safety envelope ───────────────────────────────────────
//
// Pass 01 shipped a cockpit frame shot from inside the front wheel arch: the
// alloy rim and the tyre tread filled the lower half of the frame and the
// "windscreen" was a hole punched through the door. The eye point comes from
// `vehicleModel.cockpitAnchor` and that is the model's to own — but a camera
// rig that renders whatever it is handed will ship that frame again, so the
// eye is hard-clamped into the cabin volume in CAR-LOCAL space before it is
// used. These bounds are the cabin envelope of the chassis (origin = CoG,
// 0.45 m off the deck, +Z forward, +X right):
//   floor pan   y = −0.30      dash top      y = +0.34
//   firewall    z = +0.44      rear bulkhead z = −1.02
//   cabin beam  |x| ≤ 0.78     wheel rim top y = +0.53 at z = +0.17
// The clamp is deliberately generous: a correctly authored anchor passes
// through untouched and only a broken one is moved.
const EYE_MIN_X = -0.58;
const EYE_MAX_X = 0.58;
/**
 * Above the steering-wheel rim so the driver looks OVER it, below the roof.
 *
 * PASS-03 → 04: this window was [0.56, 0.66] and that clamp was, on its own,
 * enough to keep shipping the broken cockpit frame. The model has re-authored its
 * eye anchor DOWN to y = 0.492 (a 0.640 m eye height above the seat cushion crown
 * at −0.148, which is the middle of the human range; the old 0.600 was 0.748 m),
 * precisely so the dash, binnacle and wheel rim come back into frame. A 0.56
 * floor would have silently hoisted it straight back out and pass 04 would have
 * rendered the pass-03 frame again.
 *
 * The window is now the real cabin envelope: 0.44 keeps the eye above the wheel
 * rim crown (0.427) so the driver still looks over it, and 0.64 keeps 150 mm of
 * headroom under the roof at y = 0.79. A correctly authored anchor anywhere a
 * human could sit passes through untouched; only an eye in the wheel arch or
 * through the roof is moved.
 */
const EYE_MIN_Y = 0.44;
const EYE_MAX_Y = 0.64;
/** Behind the wheel plane (hub at z = +0.11), forward of the rear bulkhead. */
const EYE_MIN_Z = -0.86;
const EYE_MAX_Z = -0.24;
/**
 * Last-resort eye point if the model never positioned its anchor. Kept in step
 * with the model's authored anchor, which is at (+0.325, 0.492, −0.455) — all
 * three components sit inside the envelope above, so a correct anchor is passed
 * through untouched and this fallback lands in the same seat.
 *
 * The X SIGN TRACKS THE MODEL and nothing else. It was −0.325 and that was a
 * latent wrong-side constant, caught by the car-model owner auditing handedness:
 * car-local −X is the visual RIGHT (see the HANDEDNESS block at the top), the car
 * is LEFT-HAND DRIVE, and the model builds its seat, wheel and eye point from
 * `LEFT_X = −sign(cross(forward, up).x) = +1`, landing `cockpitAnchor` at
 * x = +0.325. So the fallback belongs at +0.325 too. It is unreachable today —
 * `anchorOk` only fails for an anchor still at the origin, and the model does
 * place it — but a fallback that seats the driver on the wrong side of the car is
 * a bug waiting for the day the model's constructor order changes.
 *
 * If the car model ever moves its `cockpitAnchor` across the tunnel, move this
 * with it: it is a mirror of the model's number, not an opinion about which side
 * the wheel belongs on.
 */
const EYE_FALLBACK_X = 0.325;
const EYE_FALLBACK_Y = 0.492;
const EYE_FALLBACK_Z = -0.455;

// rigid mounts, local to the CoG (+Z forward, +Y up)
const HOOD_X = 0;
const HOOD_Y = 0.66;
const HOOD_Z = 1.05;
const HOOD_RATE = 26;
const BUMPER_X = 0;
const BUMPER_Y = -0.11;
const BUMPER_Z = 2.32;
const BUMPER_RATE = 34;

// ground avoidance
const GROUND_CLEAR_CINE = 0.65;
const GROUND_CLEAR_MOUNT = 0.12;
const GROUND_CLEAR_ORBIT = 0.22;
const GROUND_MAX_LIFT = 7;

// shake
const SHAKE_DECAY = 4.6;
const SHAKE_POS = 0.20;
const SHAKE_ROT = 0.030;
/**
 * Continuous rattle. Pass 02: "in 02 at 139 km/h in a cockpit view the camera
 * is rock-steady with no shake, no bonnet vibration, no lean". It was: the old
 * amplitudes put 0.013° of rotation on the cockpit at 139 km/h on tarmac, which
 * is a fifth of a pixel. The roughness and speed terms are now separately
 * geared (they used to be summed into one number and then scaled, so tarmac's
 * 0.06 roughness score drowned the speed term), and the gains are set for
 * ~0.11° / 3 mm in the cockpit at 139 km/h on smooth tarmac — the review asked
 * for 0.15° — rising to ~0.4° on gravel and falling to ~0.02° parked.
 */
const AMBIENT_ROUGH = 0.90;
const AMBIENT_SPEED = 0.55;
const AMBIENT_POS = 0.050;
const AMBIENT_ROT = 0.028;
/**
 * Per-mode shake scale: Chase, Hood, Cockpit, Bumper, Cinematic, Orbit.
 *
 * Chase goes 0.55 → 0.74 for the "no high-frequency shake" note on the fast
 * frames. Checked in BOTH directions, because a camera that trembles at rest is
 * what let a critic measure the parked frame as blurrier than the 193 km/h one:
 * the ambient term is (roughness·0.90 + speedT²·0.55)·(0.25+0.75·speedT), so on
 * tarmac it is 0.0135 parked and 0.182 at 193 km/h — 0.015° of rotation against
 * 0.21°, a 14× ratio. Orbit stays at exactly zero so the photo modes are still
 * dead still and hand PostFX a genuinely static frame.
 */
const MODE_SHAKE = [0.74, 0.88, 0.72, 1.0, 0.3, 0];
/** How much each surface rattles the camera, indexed by SurfaceType. */
const SURFACE_SHAKE = [0.06, 0.55, 0.45, 0.72, 0.38, 0.28, 0.6];
/**
 * ── In-car structure-borne vibration (Cockpit + Hood only) — pass 10 ────────
 *
 * Pass-09 fx critique of shot 02: "At 84 km/h the cockpit frame conveys zero
 * motion: no vibration… A still from this camera is indistinguishable from a
 * parked car." Measured, it was: the ambient rattle above is QUADRATIC in
 * speed, so at 84 km/h (speedT 0.265) the cockpit received 0.048° of rotation
 * and 1.5 mm of translation — a third of the ~0.15° pass 02 asked for, and the
 * ramp only delivers that figure at 139 km/h.
 *
 * A cabin does not move like a chase boom. What an onboard camera shows is
 * structure-borne buzz — engine and road vibration through the chassis — which
 * grows near-linearly with speed and is present the moment the car rolls. So
 * the two bolted-to-the-chassis mounts get a dedicated term:
 *
 *     vib = speedT^0.7 · (VIB_SPEED + roughness · VIB_ROUGH)
 *
 * on a 7–16 Hz two-tone mix per axis. The frequency band is the point: the
 * ambient mix above tops out at 6.6 Hz, which reads as sway; 7–16 Hz still sits
 * under the 60 fps Nyquist, lands successive frames on unrelated phases, and
 * feeds PostFX's rotational motion blur the frame-to-frame micro-delta that a
 * real onboard's smear is made of — so the vibration survives into a STILL, not
 * just into playback. The speed exponent 0.7 front-loads the mid range (the
 * band the game lives in) instead of saving the effect for 300 km/h.
 *
 * Amplitudes, cockpit on tarmac (mode scale 0.72, roughness 0.06):
 *    84 km/h  +0.089° rotation (0.14° with ambient), 2.2 mm mostly-vertical
 *   139 km/h  +0.127°           (0.23° total)
 *   parked    EXACTLY zero (speedT = 0) — the standing frame stays glassy,
 *             which is the pass-02 opposite case ("parked frame measured
 *             blurrier than the fast one") checked by construction.
 * Chase/Cinematic/Orbit are untouched: a boom in free air does not buzz, and
 * Orbit must keep handing PostFX a dead-still photo frame.
 */
const VIB_SPEED = 0.5;
const VIB_ROUGH = 0.8;
const VIB_POS = 0.014;
const VIB_ROT = 0.01;

// mode blending
const BLEND_TIME = 0.30;
/** Car moved more than this in one frame ⇒ it was teleported: re-seat. */
const TELEPORT_DIST = 25;

// cinematic director
const CINE_MIN_DUR = 3.4;
const CINE_VAR_DUR = 2.6;
const CINE_KIND_COUNT = 5;
const KIND_TRACKSIDE = 0;
const KIND_LOW_CHASE = 1;
const KIND_HIGH_WIDE = 2;
const KIND_CRANE = 3;
const KIND_FRONT = 4;

// ─────────────────────────────────────────────── barrier data, structurally
//
// The props owner publishes its colliders on `(ctx as any).props` — see the
// PHYSICS block at the top of src/world/Props.ts. `GameContext` is frozen and has
// no `props` member, so the only way to reach it is that side channel, and the
// only honest way to type it is STRUCTURALLY: these two interfaces are a
// read-only view of the shape that block documents, declared here so this file
// takes no import dependency on another subsystem and degrades to "no static
// intrusion handling" if the field, the method or the data is missing.

/** One solid barrier as a horizontal segment. `height` is above the ground at
 *  the segment's own foot, NOT a world Y. */
interface CamBarrier {
  readonly x1: number;
  readonly z1: number;
  readonly x2: number;
  readonly z2: number;
  readonly height: number;
}
interface CamBarrierSource {
  /** Fills `out` with segments near (x, z), returns the count written. */
  queryBarriers(x: number, z: number, radius: number, out: CamBarrier[]): number;
}
/** Filler so the query scratch is pre-sized and never reallocated. */
const NO_BARRIER: CamBarrier = { x1: 0, z1: 0, x2: 0, z2: 0, height: 0 };

// ───────────────────────────────────────────────────────── module scratch

/** Closest point on the last segment tested by `seg2Dist2`. */
let _segCX = 0;
let _segCZ = 0;

/** Squared 2D distance from (px,pz) to segment s, closest point in _segCX/_segCZ. */
function seg2Dist2(px: number, pz: number, s: CamBarrier): number {
  const ex = s.x2 - s.x1;
  const ez = s.z2 - s.z1;
  const l2 = ex * ex + ez * ez;
  let t = l2 > 1e-9 ? ((px - s.x1) * ex + (pz - s.z1) * ez) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  _segCX = s.x1 + ex * t;
  _segCZ = s.z1 + ez * t;
  const dx = px - _segCX;
  const dz = pz - _segCZ;
  return dx * dx + dz * dz;
}

/**
 * Squared distance from a point to a rival's body capsule, in the metric where
 * the vertical axis is stretched by BOOM_RIVAL_FLAT — so comparing against
 * BOOM_RIVAL_R² tests the ellipsoidal cross-section described up at
 * BOOM_RIVAL_R. (fx, fz) is the unit body axis in the horizontal plane.
 */
function rivalDist2(
  px: number, py: number, pz: number,
  wx: number, wy: number, wz: number,
  fx: number, fz: number,
): number {
  let dx = px - wx;
  const dy = (py - wy) * BOOM_RIVAL_FLAT;
  let dz = pz - wz;
  let t = dx * fx + dz * fz;
  if (t < -BOOM_RIVAL_HALF) t = -BOOM_RIVAL_HALF;
  else if (t > BOOM_RIVAL_HALF) t = BOOM_RIVAL_HALF;
  dx -= fx * t;
  dz -= fz * t;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Where the 2D segment a→b crosses segment s, as a parameter along a→b, or −1.
 * Used to catch the case the capsule test cannot see: a wall the arm passes
 * clean THROUGH, leaving the camera on the far side of it with the car hidden.
 */
function seg2Cross(ax: number, az: number, bx: number, bz: number, s: CamBarrier): number {
  const rx = bx - ax;
  const rz = bz - az;
  const sx = s.x2 - s.x1;
  const sz = s.z2 - s.z1;
  const den = rx * sz - rz * sx;
  if (den > -1e-9 && den < 1e-9) return -1;
  const qx = s.x1 - ax;
  const qz = s.z1 - az;
  const t = (qx * sz - qz * sx) / den;
  if (t < 0 || t > 1) return -1;
  const v = (qx * rz - qz * rx) / den;
  if (v < 0 || v > 1) return -1;
  return t;
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');

/** Shortest signed representative of an angle, (−π, π]. */
function wrapPi(a: number): number {
  let t = a % TAU;
  if (t > Math.PI) t -= TAU;
  else if (t < -Math.PI) t += TAU;
  return t;
}

/** Deterministic PRNG so the cinematic director replays identically. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Critically damped spring (the classic SmoothDamp integrator). Unlike a raw
 * exponential it carries velocity, so the camera *arrives* rather than
 * asymptotes, and the rational approximation of exp() makes it stable and
 * frame-rate independent from 30 to 240 Hz.
 */
class Spring1 {
  value = 0;
  vel = 0;
  step(target: number, smoothTime: number, dt: number): number {
    const omega = 2 / Math.max(smoothTime, 1e-4);
    const x = omega * dt;
    const e = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
    const change = this.value - target;
    const temp = (this.vel + omega * change) * dt;
    this.vel = (this.vel - omega * temp) * e;
    this.value = target + (change + temp) * e;
    return this.value;
  }
  /** Same, but takes the shortest way round the circle. */
  stepAngle(target: number, smoothTime: number, dt: number): number {
    const t = this.value + wrapPi(target - this.value);
    const v = this.step(t, smoothTime, dt);
    this.value = wrapPi(v);
    return this.value;
  }
  snap(v: number): void {
    this.value = v;
    this.vel = 0;
  }
}

class Spring3 {
  readonly value = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  step(tx: number, ty: number, tz: number, smoothTime: number, dt: number): void {
    const omega = 2 / Math.max(smoothTime, 1e-4);
    const x = omega * dt;
    const e = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
    const v = this.value;
    const w = this.vel;
    let change = v.x - tx;
    let temp = (w.x + omega * change) * dt;
    w.x = (w.x - omega * temp) * e;
    v.x = tx + (change + temp) * e;
    change = v.y - ty;
    temp = (w.y + omega * change) * dt;
    w.y = (w.y - omega * temp) * e;
    v.y = ty + (change + temp) * e;
    change = v.z - tz;
    temp = (w.z + omega * change) * dt;
    w.z = (w.z - omega * temp) * e;
    v.z = tz + (change + temp) * e;
  }
  snap(x: number, y: number, z: number): void {
    this.value.set(x, y, z);
    this.vel.set(0, 0, 0);
  }
}

// ═════════════════════════════════════════════════════════════════ rig

export class CameraRig implements ICameraRig {
  readonly camera: THREE.PerspectiveCamera;
  mode: CameraMode = CameraMode.Chase;

  /** Capture-harness framing. See the header block. Honoured exactly in mode 5. */
  orbitParams: { distance: number; height: number; azimuth: number; pitch: number } = {
    distance: 8.5,
    height: 2.4,
    azimuth: 2.5,
    pitch: -0.05,
  };

  // ── public per-frame motion (PostFX motion blur reads these) ──────────
  readonly deltaPosition = new THREE.Vector3();
  readonly deltaRotation = new THREE.Quaternion();
  readonly motion = { yaw: 0, pitch: 0, roll: 0, distance: 0, dt: 1 / 60, cut: true };

  // ── resolved target for this frame (pre shake / blend) ────────────────
  private readonly tPos = new THREE.Vector3();
  private readonly tQuat = new THREE.Quaternion();
  private tFov = FOV_CHASE_BASE;

  // ── smoothing state ───────────────────────────────────────────────────
  private readonly armPos = new Spring3();
  private readonly cinePos = new Spring3();
  private readonly head = new Spring3();
  private readonly armYaw = new Spring1();
  private readonly lookYaw = new Spring1();
  private readonly lookPitch = new Spring1();
  private readonly lookRoll = new Spring1();
  private readonly fov = new Spring1();
  private readonly mountQuat = new THREE.Quaternion();

  // ── vehicle-derived state, refreshed once per frame ───────────────────
  // gLat / drift / steer are POSITIVE TOWARD THE VISUAL RIGHT — the telemetry's
  // body-X sign is inverted once in `readVehicle`. See the HANDEDNESS block.
  private speed = 0;
  private speedT = 0;
  private gLat = 0;
  private gLon = 0;
  /**
   * `gLon` again, low-passed at SURGE_RATE — the ONLY longitudinal signal allowed
   * to change the subject's apparent size. See the EFFORT SIGNAL block by
   * SURGE_RATE for why the fast one may not be.
   */
  private surgeG = 0;
  private drift = 0;
  private steer = 0;
  private carYaw = 0;
  private jolt = 0;
  private prevComp = 0;
  private roughness = 0;
  /** Smoothed grade (rise/run) of the ground ahead; drives horizon placement. */
  private grade = 0;
  private readonly prevCarPos = new THREE.Vector3();
  private hasCarPos = false;

  // ── the chase boom's vertical reference (user bug 10) ──────────────────
  /**
   * Height of the smoothed reference deck relative to the ground under the car,
   * metres. Damped; see CHASE_REF_RATE for why the smoothed quantity is this
   * offset and not an absolute Y.
   */
  private armRefDrop = 0;
  /** Last `armGround` result: weighted mean tap height − ground under the car. */
  private armMeanDrop = 0;
  /** Last `armGround` result: lowest world Y that clears every tap. */
  private armFloorY = -Infinity;
  /** Last `armGround` result: 1 = the car is on the heightfield, 0 = no datum. */
  private armRefWeight = 0;

  // ── the roof panel the chase lens must clear (user bug 12) ─────────────
  /** Car-local Y/Z of the model's roof-centre anchor. See CHASE_ROOF_CLEAR. */
  private roofY = ROOF_REF_Y;
  private roofZ = ROOF_REF_Z;

  // ── the car-frame anchor the chase arm hangs off (pass 10) ─────────────
  /**
   * Speed that drives the ARM's geometry — the raw speed through a τ = 0.17 s
   * low-pass. See CHASE_RAMP_RATE.
   */
  private armSpeed = 0;
  /**
   * The chase arm's vertical datum: the car's own Y with the suspension bob
   * filtered out, and no lag on a gradient. See CHASE_BOB_RATE; `carVY` is the
   * low-passed vertical rate the filter predicts with.
   */
  private carY = 0;
  private carVY = 0;

  // ── boom retraction (camera intrusion) ────────────────────────────────
  /** Fraction of the chase arm currently in use, 1 = fully extended. */
  private boomU = 1;
  /** Seconds of hold left before a retracted boom may start extending again. */
  private boomHold = 0;
  /** `(ctx as any).props`, resolved once it exists. Null = no barrier data. */
  private barrierSrc: CamBarrierSource | null = null;
  /** Pre-sized query scratch; `queryBarriers` writes references into it. */
  private readonly barrierBuf: CamBarrier[] = new Array<CamBarrier>(BOOM_BUF).fill(NO_BARRIER);

  // ── shake ─────────────────────────────────────────────────────────────
  private shakeAmp = 0;
  private shakeT = 0;

  // ── look-back / mode transitions ──────────────────────────────────────
  private lookBackWant = false;
  private lookBack = 0;
  private prevMode: CameraMode = CameraMode.Chase;
  private freshMode = true;
  private blendT = 1;
  private readonly blendPos = new THREE.Vector3();
  private readonly blendQuat = new THREE.Quaternion();
  private blendFov = FOV_CHASE_BASE;
  private prevChangeCamera = false;

  // ── cinematic director ────────────────────────────────────────────────
  private readonly rng = mulberry32(0x5eed1234);
  private shotKind = KIND_TRACKSIDE;
  private shotTime = 0;
  private shotDur = CINE_MIN_DUR;
  private shotFov = 40;
  private shotYawOff = 0.12;
  private shotPitchOff = 0.05;
  private shotAttached = false;
  private shotA = 0;
  private shotB = 0;
  private shotC = 0;
  private shotD = 0;
  private readonly shotAnchor = new THREE.Vector3();
  private readonly shotDolly = new THREE.Vector3();
  private readonly roadSample: RoadSample = {
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(0, 0, 1),
    // cross(tangent, up) for tangent +Z — the visual right, NOT +X. Overwritten
    // by `road.sampleAt` before use; kept correct so it cannot mislead anyone.
    right: new THREE.Vector3(-1, 0, 0),
    halfWidth: 6,
    banking: 0,
    curvature: 0,
    distance: 0,
  };

  // ── vista solve (Orbit, distance ≥ VISTA_MIN_DIST) ────────────────────
  // Cached because it is a terrain search, not a per-frame transform. Every
  // field is a plain number: no allocation, and the cache key is the brief
  // itself plus where the car was when we solved.
  private vistaValid = false;
  private vistaAz = 0;
  private vistaLift = 0;
  private vistaDist = 0;
  private vistaPitch = 0;
  private vistaCompose = 0;
  private vistaSolveX = 0;
  private vistaSolveZ = 0;
  private vistaKeyDist = -1;
  private vistaKeyHeight = -1;
  private vistaKeyAz = -1;

  // ── frame delta bookkeeping ───────────────────────────────────────────
  private readonly prevPos = new THREE.Vector3();
  private readonly prevQuatInv = new THREE.Quaternion();
  private hasHistory = false;
  private cutThisFrame = true;

  private readonly offImpact: () => void;

  constructor(private ctx: GameContext) {
    this.camera = ctx.camera;
    this.fov.snap(FOV_CHASE_BASE);
    this.offImpact = ctx.events.on('impact', this.onImpact);
  }

  // ───────────────────────────────────────────────────────── public API

  cycleMode(): void {
    // Orbit (5) is a capture/photo mode driven from outside — externally set
    // params make no sense as a driving camera, so the player cycle stops at
    // Cinematic. Set `mode` directly to reach Orbit.
    this.mode = ((this.mode + 1) % 5) as CameraMode;
  }

  addShake(amount: number): void {
    if (!(amount > 0)) return;
    this.shakeAmp = Math.min(this.shakeAmp + amount, 1.6);
  }

  setLookBack(active: boolean): void {
    this.lookBackWant = active;
  }

  private onImpact = (payload?: any): void => {
    const impulse = payload && typeof payload.impulse === 'number' ? payload.impulse : 1500;
    this.addShake(clamp(impulse / 5200, 0.12, 1.25));
  };

  // ───────────────────────────────────────────────────────── main update

  update(dt: number, ctx: GameContext): void {
    const d = clamp(dt, 1 / 480, 0.1);
    this.ctx = ctx;

    this.pollInput(ctx);

    if (this.mode !== this.prevMode) {
      this.beginBlend(this.mode === CameraMode.Orbit ? 0 : BLEND_TIME);
      this.prevMode = this.mode;
    }

    this.readVehicle(d, ctx);
    this.lookBack = damp(this.lookBack, this.lookBackWant ? 1 : 0, 6.5, d);
    this.shakeT += d;
    this.shakeAmp = damp(this.shakeAmp, 0, SHAKE_DECAY, d);
    if (this.shakeAmp < 1e-4) this.shakeAmp = 0;

    const fresh = this.freshMode;
    switch (this.mode) {
      case CameraMode.Hood:
        this.solveMount(d, ctx, HOOD_X, HOOD_Y, HOOD_Z, HOOD_RATE, FOV_HOOD_BASE, FOV_HOOD_WIDE, 0.22, fresh);
        break;
      case CameraMode.Cockpit:
        this.solveCockpit(d, ctx, fresh);
        break;
      case CameraMode.Bumper:
        this.solveMount(d, ctx, BUMPER_X, BUMPER_Y, BUMPER_Z, BUMPER_RATE, FOV_BUMPER_BASE, FOV_BUMPER_WIDE, 0.14, fresh);
        break;
      case CameraMode.Cinematic:
        this.solveCinematic(d, ctx, fresh);
        break;
      case CameraMode.Orbit:
        this.solveOrbit(ctx);
        break;
      default:
        this.solveChase(d, ctx, fresh);
        break;
    }
    this.freshMode = false;

    this.compose(d);
    this.publishMotion(d);
  }

  dispose(): void {
    this.offImpact();
  }

  // ───────────────────────────────────────────────────────── input & state

  private pollInput(ctx: GameContext): void {
    const input = ctx.input;
    if (!input) return;
    const s = input.state;
    // Edge-triggered: `changeCamera` is documented as momentary, but never
    // trust another subsystem to have cleared it before we ran.
    if (s.changeCamera && !this.prevChangeCamera) this.cycleMode();
    this.prevChangeCamera = s.changeCamera;
    this.lookBackWant = s.lookBack;
  }

  /** One read of the physics state per frame; everything else works off this. */
  private readVehicle(dt: number, ctx: GameContext): void {
    const physics = ctx.physics;
    if (!physics) return;
    const t = physics.telemetry;
    const p = physics.position;

    // A reset / restart teleports the car — re-seat instead of flying there.
    if (this.hasCarPos && this.prevCarPos.distanceToSquared(p) > TELEPORT_DIST * TELEPORT_DIST) {
      this.freshMode = true;
      this.cutThisFrame = true;
    }
    this.prevCarPos.copy(p);
    this.hasCarPos = true;

    this.speed = t.speedAbs;
    this.speedT = clamp(this.speed / SPEED_REF, 0, 1);
    // ── the single handedness conversion in this file ──────────────────
    // `gLat`, `driftAngle` and `steerAngle` are all measured along, or about,
    // the car's BODY X axis, and body +X is the car's LEFT (see the HANDEDNESS
    // block at the top). Negating them here — once, at intake — is what lets
    // every framing formula below be written in the only convention a camera
    // can usefully reason in: POSITIVE = TOWARD THE VISUAL RIGHT.
    //
    // This is a geometric conversion, not a guess about another subsystem's
    // sign convention, so it holds whichever way physics chooses to wire
    // `input.steer` → `steerAngle`. It is also why the rig needs no second fix
    // when physics lands its steering correction.
    // `gLon` is longitudinal and therefore not handed — it is left alone.
    this.gLat = damp(this.gLat, clamp(-t.gLat, -2.5, 2.5), 7, dt);
    this.gLon = damp(this.gLon, clamp(t.gLon, -2.5, 2.5), 7, dt);
    // …and the slow twin of `gLon`. See the EFFORT SIGNAL block by SURGE_RATE.
    this.surgeG = damp(this.surgeG, this.gLon, SURGE_RATE, dt);
    this.drift = damp(this.drift, clamp(-t.driftAngle, -1.6, 1.6), 8, dt);
    this.steer = damp(this.steer, clamp(-t.steerAngle, -0.7, 0.7), 10, dt);

    _v1.set(0, 0, 1).applyQuaternion(physics.quaternion);
    this.carYaw = Math.atan2(_v1.x, _v1.z);

    this.readSuspension(dt, t);
  }

  /** Average suspension compression → vertical jolt; wheel surfaces → rattle. */
  private readSuspension(dt: number, t: VehicleTelemetry): void {
    const wheels = t.wheels;
    const n = wheels ? wheels.length : 0;
    if (n === 0) {
      this.jolt = damp(this.jolt, 0, 12, dt);
      this.roughness = damp(this.roughness, 0.06, 4, dt);
      return;
    }
    let comp = 0;
    let rough = 0;
    let grounded = 0;
    for (let i = 0; i < n; i++) {
      const w = wheels[i];
      comp += w.compression;
      if (w.grounded) {
        grounded++;
        const s = w.surface as number;
        rough += s >= 0 && s < SURFACE_SHAKE.length ? SURFACE_SHAKE[s] : 0.3;
      }
    }
    comp /= n;
    const rate = clamp((comp - this.prevComp) / dt, -12, 12);
    this.prevComp = comp;
    this.jolt = damp(this.jolt, rate, 18, dt);
    const target = grounded > 0 ? rough / grounded : 0;
    this.roughness = damp(this.roughness, target, 5, dt);
  }

  // ───────────────────────────────────────────────────────── chase

  private solveChase(dt: number, ctx: GameContext, fresh: boolean): void {
    const physics = ctx.physics;
    if (!physics) return;
    const p = physics.position;
    const v = physics.velocity;
    const t = physics.telemetry;

    // ── which way is "behind"? ────────────────────────────────────────
    // Trailing the velocity vector rather than the nose is the whole trick:
    // in a drift the body yaw and the travel direction diverge by 20–40°, and
    // staying behind *travel* is what shows the car side-on across the frame.
    const planar = Math.hypot(v.x, v.z);
    let travelYaw = this.carYaw;
    if (planar > 1.2 && t.speed > -0.5) travelYaw = Math.atan2(v.x, v.z);
    // Bleed the weight back toward body yaw in a genuine spin, otherwise the
    // camera whips around with the velocity vector and the player loses the
    // horizon completely.
    const spin = smoothstep(0.95, 1.5, Math.abs(this.drift));
    const w = smoothstep(1.5, 7, planar) * CHASE_TRAVEL_WEIGHT * (1 - spin * 0.65);
    let armYawT = this.carYaw + wrapPi(travelYaw - this.carYaw) * w;
    // Look-back swings the arm right around the car rather than cutting.
    armYawT += this.lookBack * Math.PI;

    if (fresh) this.armYaw.snap(wrapPi(armYawT));
    const yaw = this.armYaw.stepAngle(armYawT, CHASE_YAW_TIME, dt);

    // ── arm geometry ──────────────────────────────────────────────────
    // Longitudinal surge: the boom stretches under power and closes under
    // braking, so acceleration is something you SEE and not just something the
    // speedo counts. It goes through the position spring, which is what turns a
    // step in target length into a visible elastic surge.
    // THE ARM'S OWN SPEED. The arm is placed kinematically from this number now,
    // so it is low-passed once here rather than read raw: see CHASE_RAMP_RATE.
    // At a standstill it is exactly 0, so the standing pose is bit-identical.
    this.armSpeed = fresh ? this.speed : damp(this.armSpeed, this.speed, CHASE_RAMP_RATE, dt);
    const rampT = clamp(this.armSpeed / SPEED_REF, 0, 1);
    const ease = Math.pow(rampT, 0.8);
    // How much of the STANDING pose applies. 1 at a standstill, 0 by 40 km/h. See
    // CHASE_DIST_STAND: at 0 km/h the speed ramp's slow end is 7.4 m / 1.62 m,
    // which on a starting grid parks the lens over the roof of the row behind and
    // inside the start complex's concrete.
    const stand = 1 - smoothstep(CHASE_STAND_LO, CHASE_STAND_HI, this.armSpeed);
    const driftAbs = Math.abs(this.drift);
    // `surgeG`, never `gLon`: the boom may express sustained effort, not the
    // gearbox. See the EFFORT SIGNAL block by CHASE_SURGE.
    const surge = clamp(this.surgeG * CHASE_SURGE, -CHASE_SURGE_IN, CHASE_SURGE_OUT);
    // Corner entry: shorten the boom so the near tarmac stops eating the bottom
    // of the frame just when the composition needs the road ahead instead.
    const entry = smoothstep(0.05, 0.32, Math.abs(this.steer)) * CHASE_CORNER_PULL * rampT;
    // THE NOMINAL ARM: the speed ramp and the standing pose, and nothing else.
    // Everything that can SHORTEN the boom is applied to `dist` alone; `height`
    // is derived from `distNom`. See the pass-08 FRAMING NOTE by CHASE_DIST_SLOW:
    // deriving both from the surged length is what let braking and corner entry
    // stack on top of the speed term and put the lens on the roofline.
    const distNom = lerp(lerp(CHASE_DIST_SLOW, CHASE_DIST_FAST, ease), CHASE_DIST_STAND, stand);
    // …and the COMPOSED length is clamped, once, after every term has been summed.
    const dist = Math.max(
      CHASE_DIST_MIN,
      distNom + driftAbs * CHASE_DRIFT_STRETCH + surge - entry,
    );
    // Height comes from the depression angle we want to view the car at, so the
    // boom can be retuned without silently turning the shot into a plan view.
    const depress = lerp(
      lerp(CHASE_DEPRESS_SLOW, CHASE_DEPRESS_FAST, ease),
      CHASE_DEPRESS_STAND,
      stand,
    );
    const height = CAR_CENTRE_Y + distNom * Math.tan(depress) + (t.airborne ? 0.5 : 0);
    // ── the roof floor ────────────────────────────────────────────────────
    // Metres over the car's ORIGIN below which the lens may not go, whatever the
    // ground reference, the boom retraction or the spring would rather do. The
    // model's own roof-centre anchor, rotated into the car's live attitude, plus
    // CHASE_ROOF_CLEAR. `_v3` is free here: `solveChase` uses only _v1/_v2, and
    // the value is banked into a plain number before anything else can touch it.
    this.readRoofRef(ctx);
    _v3.set(0, this.roofY, this.roofZ).applyQuaternion(physics.quaternion);
    const roofFloor = _v3.y + CHASE_ROOF_CLEAR;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    // THE VISUAL RIGHT: cross(forward, up) with forward = (fx, 0, fz), up = +Y.
    //   cross((fx,0,fz),(0,1,0)) = (−fz, 0, fx)
    // This used to be (fz, 0, −fx) — cross(UP, forward), i.e. the visual LEFT —
    // labelled "right". Combined with reading `gLat` as positive-toward-right
    // (it was positive toward the left) the two errors cancelled, so the arm did
    // swing to the outside of the corner; but the moment either half is
    // corrected on its own the arm swings to the INSIDE. Both halves are fixed
    // together, which is why the observable behaviour is unchanged.
    const rx = -fz;
    const rz = fx;
    // `gLat` is positive toward the visual right, so a right-hand corner needs a
    // NEGATIVE offset along `r` — the arm belongs on the OUTSIDE of the turn,
    // which is the left, so that the corner exit opens up past the car.
    const lateral = clamp(-this.gLat * CHASE_LATERAL_G, -CHASE_LATERAL_MAX, CHASE_LATERAL_MAX);

    const posTime = lerp(CHASE_POS_TIME_SLOW, CHASE_POS_TIME_FAST, ease);
    // The arm target, in world space. It is a CAR-RELATIVE construction and it is
    // consumed as one below: the vertical solve and the ground probes need world
    // coordinates, so the offset is built here and subtracted back off after the
    // floors have had their say. See the PASS 10 block by CHASE_RAMP_RATE for why
    // nothing between here and `this.tPos` is allowed to reference the wall clock.
    const camX = p.x - fx * dist + rx * lateral;
    const camZ = p.z - fz * dist + rz * lateral;
    // The clearance the lens demands of the ground under the arm, never more than
    // the clearance the nominal arm already has on the flat (CAR_DECK + height).
    // That min() is what makes the floor a strict backstop: on level ground it is
    // arithmetically incapable of lifting the camera off the height nine passes of
    // framing tuned, however short the boom gets under braking into a corner.
    const clear = Math.min(lerp(CHASE_CLEAR_MOVING, CHASE_CLEAR_STAND, stand), CAR_DECK + height);
    _v1.set(camX, this.solveArmY(ctx, dt, p, camX, camZ, height, stand, clear, roofFloor, fresh), camZ);
    // …and out of everything else. Ground avoidance runs first because it decides
    // where the arm actually IS; the boom retraction then slides the camera along
    // that arm until it is clear of rival bodywork and static barriers. Both are
    // resolved before the spring for the same reason the ground probe is: this is
    // where the camera will be.
    this.clearBoom(dt, ctx, _v1, p, fresh);

    // ── the arm is placed KINEMATICALLY, in the CAR's frame ───────────────────
    // THE SPRING SMOOTHS THE OFFSET, NOT THE POSITION. `physics.position` is a
    // staircase in wall time — the fixed-step accumulator in core/Engine.ts leaves
    // the car up to 1/120 s of travel early or late in the frame it is drawn in,
    // which is 0.46 m at 200 km/h — and a spring on a WORLD target puts every
    // metre of that straight into the camera-to-car distance, i.e. into the
    // subject's apparent size. Springing the offset and hanging it off the live
    // car position makes the subtraction cancel the staircase exactly, whatever
    // dt does. Read the PASS 10 block by CHASE_RAMP_RATE before changing this:
    // it is the whole of user bug 15, and it is a clock problem, not a gain.
    //
    // There is no velocity feed-forward any more and there must not be one again.
    // It existed only to cancel the ramp lag of a spring chasing a translating
    // target; this spring's target is a car-relative vector that moves by
    // centimetres per second, so its lag is already sub-millimetre — and the
    // feed-forward's own `− dt/2` term was itself a wall-clock quantity, i.e. a
    // second, independent route from frame-time jitter into the subject's size.
    //
    // THE VERTICAL IS THE ONE EXCEPTION, and it is filtered against the car rather
    // than the world: `carY` is the car's Y with suspension bob rejected and no
    // lag on a gradient. See CHASE_BOB_RATE for the arithmetic and for why 2 mm of
    // boom is a fair price for the ride quality the world spring used to give.
    if (fresh) {
      this.carVY = v.y;
      this.carY = p.y;
    } else {
      this.carVY = damp(this.carVY, v.y, CHASE_VY_RATE, dt);
      this.carY = damp(this.carY + this.carVY * dt, p.y, CHASE_BOB_RATE, dt);
      const dy = this.carY - p.y;
      if (dy > CHASE_BOB_MAX) this.carY = p.y + CHASE_BOB_MAX;
      else if (dy < -CHASE_BOB_MAX) this.carY = p.y - CHASE_BOB_MAX;
    }
    const offX = _v1.x - p.x;
    const offY = _v1.y - p.y;
    const offZ = _v1.z - p.z;
    if (fresh) this.armPos.snap(offX, offY, offZ);
    this.armPos.step(offX, offY, offZ, posTime, dt);
    const arm = this.armPos.value;
    this.tPos.set(p.x + arm.x, this.carY + arm.y, p.z + arm.z);
    // ── and the clearance floor again, where the camera ACTUALLY ended up ──
    // This is the half of bug 10 the old code could not have caught. The floor
    // above is applied to the arm TARGET; the spring, the bob filter on the
    // vertical datum and the boom retraction all move the camera off that target,
    // and it is the camera that must not be inside the road. Re-sampling here costs five
    // more height lookups and turns the floor from a hope into a property of the
    // published position. `max` of two continuous functions, so still no snap.
    this.armGround(ctx, p, this.tPos.x, this.tPos.z, clear);
    if (this.armFloorY > this.tPos.y) {
      this.tPos.y = Math.min(this.armFloorY, p.y + height + GROUND_MAX_LIFT);
    }
    // ── …and the ROOF floor, last, on the published position (bug 12) ──────
    // Same argument as the clearance floor above, for the other surface the lens
    // must stay clear of. It is applied HERE as well as inside `solveArmY`
    // because three things move the camera off the arm target after the vertical
    // solve has run — the boom retraction (which slides the lens DOWN the arm,
    // toward the roof, whenever a rival or a wall is in the way), the bob filter
    // on the vertical datum and the spring's own transient — and it is the
    // published position, not the target, that the player sees.
    //
    // It cannot fight the retraction it follows: the rival keep-out volume
    // reaches 1.20 m over a rival's origin (BOOM_RIVAL_FLAT) and this floor is
    // 1.48 m over ours, so lifting the lens back to it moves it further OUT of a
    // rival capsule on the same deck, never into one.
    const roofY = p.y + roofFloor;
    if (this.tPos.y < roofY) this.tPos.y = roofY;

    // ── lens first ────────────────────────────────────────────────────
    // The composition below is expressed in FRAME FRACTIONS, and converting a
    // frame fraction to an angle needs the lens, so the fov is solved before the
    // aim rather than after it. That ordering is load-bearing: with the fov one
    // frame stale the composition wobbles every time the lens ramps.
    const wide = FOV_CHASE_WIDE + this.lookBack * FOV_LOOKBACK_WIDEN;
    this.solveFov(dt, FOV_CHASE_BASE + this.lookBack * FOV_LOOKBACK_WIDEN, wide, 1, fresh);

    // ── aim ───────────────────────────────────────────────────────────
    // Lead the look point along the direction of travel so that at speed you
    // are looking where you are going, not at your own boot lid.
    const lead = Math.min(this.speed * CHASE_LEAD_TIME, CHASE_LEAD_MAX) * (1 - 2 * this.lookBack);
    const tx = planar > 1.2 ? v.x / planar : Math.sin(this.carYaw);
    const tz = planar > 1.2 ? v.z / planar : Math.cos(this.carYaw);
    _v2.set(p.x + tx * lead, p.y + CHASE_AIM_HEIGHT, p.z + tz * lead);

    // Roll into lateral g. 0.016 rad/g produced 1.2° at the tyres' 1.3 g limit,
    // which is below the threshold of noticing; 0.040 gives 3.0° there and caps at
    // 4.3°, which is what the review asked for and still nowhere near a Dutch tilt.
    //
    // DIRECTION (this is the handed part): the roll is the camera's own Z euler,
    // and a NEGATIVE Z tips the camera's up toward its own +X, i.e. toward the
    // visual right. With `gLat` positive toward the visual right, a right-hand
    // corner therefore banks the camera INTO the corner, which is what "roll into
    // lateral g" means — the measured lateral g points at the corner's centre.
    // Before the handedness fix this expression banked the camera OUT of the
    // corner, because `gLat` was being read with the opposite sign.
    const roll = clamp(-this.gLat * 0.040 - this.drift * 0.030, -0.075, 0.075);
    // Lead room: park the car off-axis on the OUTSIDE of the turn so the corner
    // exit — the direction of travel — owns the empty side of the frame. The
    // steer term makes the offset exist in gentle bends, where the lateral g is
    // still too small to compose anything, and the drift term throws the car
    // further off-axis when the rear steps out.
    const corner = clamp(
      -(this.gLat * CHASE_COMPOSE_G +
        this.steer * CHASE_COMPOSE_STEER +
        this.drift * CHASE_COMPOSE_DRIFT),
      -CHASE_COMPOSE_MAX,
      CHASE_COMPOSE_MAX,
    );
    // …and on a straight, where there is no corner to compose around, a standing
    // bias so the frame is never bilaterally symmetrical. It fades out over the
    // first 45% of the cornering range, which means it is gone well before the
    // corner term is doing real work: the two can never cancel, a gentle bend is
    // not half-composed, and the total still cannot exceed CHASE_COMPOSE_MAX.
    const bias =
      CHASE_COMPOSE_BIAS * (1 - Math.min(1, Math.abs(corner) / (CHASE_COMPOSE_MAX * 0.45)));
    const composeFrac =
      clamp(corner + bias, -CHASE_COMPOSE_MAX, CHASE_COMPOSE_MAX) * (1 - this.lookBack);
    const compose = this.composeYaw(composeFrac);
    // ── horizon ───────────────────────────────────────────────────────
    // Solved, not nudged: pick the fraction of frame height the 0° line should sit
    // at, then hand `aimAt` the absolute pitch that puts it there. The grade tilts
    // the rig UP into a climb (look over the crest) and DOWN into a descent.
    this.readGrade(ctx, dt, p.x, p.z, tx, tz);
    const horizonFrac = clamp(
      lerp(CHASE_HORIZON_FRAC, CHASE_HORIZON_STAND, stand) + this.grade * CHASE_HORIZON_SLOPE,
      CHASE_HORIZON_MIN,
      CHASE_HORIZON_MAX,
    );
    // Looking back there is no composed horizon to hold — just track the aim.
    // Otherwise the horizon target wins, but only inside a hard envelope that
    // keeps the CAR on screen: an absolute pitch does not follow the subject, so
    // a big jump or a drop off a cliff face would otherwise post the car straight
    // out through the bottom of the frame. In every normal case the envelope is
    // 16–19° wide and never binds — it is a backstop, not a term.
    let pitchAbs = Number.NaN;
    if (this.lookBack <= 0.5) {
      const tanHalfV = Math.tan((this.tFov * Math.PI) / 360);
      const carElev = Math.atan2(
        p.y + CAR_CENTRE_Y - this.tPos.y,
        Math.max(0.5, Math.hypot(p.x - this.tPos.x, p.z - this.tPos.z)),
      );
      pitchAbs = clamp(
        this.horizonPitch(horizonFrac),
        carElev - Math.atan(0.60 * tanHalfV),
        carElev + Math.atan(0.72 * tanHalfV),
      );
    }
    this.aimAt(_v2, this.tPos, LOOK_YAW_TIME, LOOK_PITCH_TIME, roll, compose, 0, dt, fresh, pitchAbs);
  }

  /**
   * Resolve the roof panel the chase lens has to clear from the car model, which
   * owns it: `IVehicleModel.cameraAnchor` is documented as the chase camera's
   * attachment point, "roof centre, local space", and the hero car places it at
   * (0, 0.80, −0.60). Read live rather than cached at construction because the
   * model builds its anchors in its own constructor and may re-author them; it is
   * two number reads and two comparisons, and it allocates nothing.
   *
   * A model that never positions the anchor leaves it at the origin, which would
   * put the "roof" inside the transmission tunnel — the same failure `anchorOk`
   * guards in `solveCockpit` — so anything outside a plausible roof band is
   * ignored in favour of the measured fallback. The X component is deliberately
   * dropped: the panel is symmetrical about the centreline and the clearance is a
   * vertical quantity.
   */
  private readRoofRef(ctx: GameContext): void {
    const model = ctx.vehicleModel;
    const anchor = model ? model.cameraAnchor : null;
    if (anchor !== null) {
      const y = anchor.position.y;
      if (y > ROOF_REF_Y_MIN && y < ROOF_REF_Y_MAX) {
        this.roofY = y;
        this.roofZ = anchor.position.z;
        return;
      }
    }
    this.roofY = ROOF_REF_Y;
    this.roofZ = ROOF_REF_Z;
  }

  // ────────────────────────────────────── the boom's vertical reference
  /**
   * Vertical target for the chase arm: the nominal car-relative height, blended
   * toward a SMOOTHED REFERENCE DECK sampled along the arm, clamped so the blend
   * can never break the framing, then floored so the lens clears every tap.
   *
   * See the CHASE_GROUND_BLEND block for the derivation and the measurements that
   * set every constant. The property that matters when reading this: ON LEVEL
   * GROUND EVERY TERM BELOW IS EXACTLY ZERO and the result is `p.y + height`,
   * unchanged from what the framing passes tuned.
   */
  private solveArmY(
    ctx: GameContext,
    dt: number,
    p: THREE.Vector3,
    camX: number,
    camZ: number,
    height: number,
    stand: number,
    clear: number,
    roofFloor: number,
    fresh: boolean,
  ): number {
    const nominal = p.y + height;
    this.armGround(ctx, p, camX, camZ, clear);
    // Smooth the reference's OFFSET (see CHASE_REF_RATE) — never its world Y.
    this.armRefDrop = fresh
      ? this.armMeanDrop
      : damp(this.armRefDrop, this.armMeanDrop, CHASE_REF_RATE, dt);
    // The reference has authority only where it has a datum: not on a bridge
    // deck, not mid-jump, and not on the starting grid (see CHASE_CLEAR_STAND).
    let y = nominal + this.armRefDrop * this.armRefWeight * CHASE_GROUND_BLEND * (1 - stand);
    // Framing clamp. The ceiling is taken against the nominal so it restricts the
    // REFERENCE rather than becoming a second opinion about the arm; the floor is
    // the roof floor and is UNCONDITIONAL, because there is no arm short enough to
    // justify putting the lens on the bodywork. (It used to be
    // `min(height, 1.05)`, which followed a shortened boom straight down — see
    // CHASE_ROOF_CLEAR and the pass-08 FRAMING NOTE.)
    const lo = p.y + roofFloor;
    const hi = p.y + Math.max(height, CHASE_OVER_CAR_MAX);
    y = y < lo ? lo : y > hi ? hi : y;
    // Clearance floor last, so it outranks the framing clamp: a lens inside the
    // tarmac is worse than a high camera. A lift larger than GROUND_MAX_LIFT means
    // a cutting or a structure the heightfield does not describe, and shoving the
    // camera skyward there would be worse than the intrusion — same judgement, and
    // the same constant, as `avoidGround`.
    if (this.armFloorY > y) y = Math.min(this.armFloorY, nominal + GROUND_MAX_LIFT);
    return y;
  }

  /**
   * Sample the ground along the arm. Writes three instance fields and allocates
   * nothing:
   *   `armMeanDrop`   weighted mean tap height relative to the ground under the
   *                   car — the raw reference deck, before smoothing. Zero on
   *                   level ground, by construction: every tap returns the datum.
   *   `armFloorY`     lowest world Y that clears every tap by its share of
   *                   `clear` — the crest-aware floor. THIS IS THE HALF OF BUG 10
   *                   A SINGLE PROBE UNDER THE LENS COULD NOT SEE.
   *   `armRefWeight`  1 when the car is standing on the heightfield, fading to 0
   *                   when it is not and the reference therefore has no datum.
   *
   * `armMeanDrop` is consumed only by the pre-spring call in `solveArmY`; the
   * post-spring call wants nothing from here but the floor.
   *
   * Taking the ground under the CAR as the datum is what makes the whole thing a
   * no-op on the flat: every constant offset between the car's deck and the
   * heightfield — the corridor's 6 cm drop, suspension travel, a kerb — cancels,
   * so only the SHAPE of the ground along the arm can move the camera.
   *
   * Cost: 6 cached bilinear height lookups (5 taps + the datum), called twice per
   * frame — once on the arm target, once on the position the spring reached — and
   * chase mode only. Chase went from 4 height lookups a frame (two `avoidGround`
   * probes plus the grade's two) to 14, i.e. +10, ~840/second at 60 fps against a
   * cached bilinear read. Nothing else in the rig changed.
   */
  private armGround(
    ctx: GameContext,
    p: THREE.Vector3,
    camX: number,
    camZ: number,
    clear: number,
  ): void {
    this.armMeanDrop = 0;
    this.armFloorY = -Infinity;
    this.armRefWeight = 0;
    const terrain = ctx.terrain;
    if (!terrain) return;
    const g0 = terrain.sampleHeight(p.x, p.z);
    if (!Number.isFinite(g0)) return;
    const carGround = p.y - CAR_DECK;
    // UNDER A ROOF — the tunnel bore. The heightfield over a covered road span
    // is the HILL ABOVE THE BORE, so every tap here is a ceiling, and the
    // floor clamp built from ceilings shoved the whole boom on top of the
    // tunnel roof (measured: the "tunnel interior" capture was a full-frame
    // close-up of the bore's exterior). When the ground sample under the car
    // itself stands well above the car, the terrain is overhead by
    // construction: hold the boom to the road deck and ignore the taps.
    if (g0 > carGround + 3.0) {
      this.armMeanDrop = 0;
      this.armFloorY = carGround + clear;
      this.armRefWeight = 0;
      return;
    }
    // Is the car on the heightfield at all? See CHASE_REF_OFF_LO.
    this.armRefWeight =
      1 - smoothstep(CHASE_REF_OFF_LO, CHASE_REF_OFF_HI, Math.abs(g0 - carGround));
    const ax = camX - p.x;
    const az = camZ - p.z;
    let mean = 0;
    let floor = -Infinity;
    for (let i = 0; i < ARM_TAP_U.length; i++) {
      const u = ARM_TAP_U[i];
      let h = terrain.sampleHeight(p.x + ax * u, p.z + az * u);
      if (!Number.isFinite(h)) h = g0;
      // A tap on the roof (or a portal head wall) is a ceiling, not a floor.
      if (h > carGround + 3.0 && h > g0 + 2.0) h = g0;
      const f = h + clear * ARM_TAP_CLEAR[i];
      if (f > floor) floor = f;
      // Clamped per tap for the same reason the weight fades above: a tap that
      // lands off the graded corridor — a cutting wall, the valley under a
      // viaduct — must not be able to drag the whole boom after it.
      mean += clamp(h - g0, -CHASE_REF_TRUST, CHASE_REF_TRUST) * ARM_TAP_W[i];
    }
    this.armMeanDrop = mean;
    this.armFloorY = floor;
  }

  // ───────────────────────────────────────────────── camera intrusion
  /**
   * COLLIDE THE BOOM. Slide the camera along its own arm, toward the car, until
   * it is clear of rival bodywork and of static barriers.
   *
   * USER BUG 8: on the grid the desired camera position is 1.57 m from two rivals
   * and (see shots/start/grid-chase.png) inside the start complex's concrete, and
   * nothing in this file objected. `avoidGround` was the whole of the rig's
   * intrusion handling and it only ever looked down.
   *
   * WHY ALONG THE ARM AND NOTHING ELSE. Sliding the camera sideways out of an
   * obstruction changes the composition, and worse, changes it in a direction the
   * player cannot predict; shortening the boom changes only the subject's size,
   * which is the one framing parameter an audience reads as intentional. It is
   * also what every third-person camera in the genre does, so it looks like a
   * camera move rather than a bug.
   *
   * CONTINUITY, three ways: `u` is a scalar on an arm that is already continuous;
   * the recovery is damped (retraction is instant, because letting a car into the
   * near plane for even two frames is exactly the artefact being fixed); and the
   * result is still the position spring's target, not the camera. On a cut
   * (`fresh`) the boom is seeded already-retracted so the first frame after a
   * restart is correct rather than converging.
   *
   * COST: 7 sphere quadratics + one O(1) grid query + ~18 point-to-segment
   * distances, ≈500 flops, zero allocations, chase mode only. A terrain sample is
   * taken only for a barrier that is actually blocking, which on a clean lap is
   * none. Measured against the frame budget: nil.
   */
  private clearBoom(
    dt: number,
    ctx: GameContext,
    pos: THREE.Vector3,
    p: THREE.Vector3,
    fresh: boolean,
  ): void {
    // The pivot is the middle of the car, so a fully retracted boom converges on
    // the subject rather than on the tarmac under it.
    const ox = p.x;
    const oy = p.y + CAR_CENTRE_Y;
    const oz = p.z;
    const ax = pos.x - ox;
    const ay = pos.y - oy;
    const az = pos.z - oz;
    const horiz = Math.hypot(ax, az);
    let u = 1;
    if (horiz > BOOM_MIN) {
      const uMin = BOOM_MIN / horiz;
      u = this.clearRivals(ctx, ox, oy, oz, ax, ay, az, uMin);
      if (u > uMin) {
        const ub = this.clearBarriers(ctx, ox, oy, oz, ax, ay, az, horiz, uMin);
        if (ub < u) u = ub;
      }
      u = clamp(u, uMin, 1);
    }

    // ── retract now, hold, then extend at a constant rate (see BOOM_DWELL) ──
    // The asymmetry is the point: an obstruction that appears for two frames must
    // cost exactly one retraction, and a queue of them — which on a real road with
    // seven rivals and a guardrail either side is the normal case — must coalesce
    // into one retraction rather than pumping the boom at the rate the cars pass.
    if (fresh) {
      this.boomU = u;
      this.boomHold = 0;
    } else if (u < this.boomU) {
      this.boomU = u;
      this.boomHold = BOOM_DWELL;
    } else if (this.boomHold > 0) {
      this.boomHold -= dt;
    } else {
      const step = BOOM_EXTEND * dt;
      this.boomU = u - this.boomU > step ? this.boomU + step : u;
    }

    if (this.boomU < 0.99995) {
      pos.set(ox + ax * this.boomU, oy + ay * this.boomU, oz + az * this.boomU);
    }
  }

  /**
   * Largest usable fraction of the arm that keeps the camera out of every rival's
   * body capsule (see BOOM_RIVAL_R).
   *
   * ONLY THE ENDPOINT COUNTS, unlike the wall test. A rival somewhere along the
   * arm between the camera and the player is not a defect — that is what being in
   * a pack looks like, and retracting would move the camera INTO it. What must
   * never happen is the camera itself ending up inside the bodywork.
   *
   * The distance to a capsule is convex along the arm, so once the endpoint is
   * known to be inside, bisection finds the entry exactly (to 2.4e-4 of the arm)
   * and cannot land on the wrong branch. Cheap path is one distance per rival.
   */
  private clearRivals(
    ctx: GameContext,
    ox: number,
    oy: number,
    oz: number,
    ax: number,
    ay: number,
    az: number,
    uMin: number,
  ): number {
    const traffic = ctx.traffic;
    const racers = traffic ? traffic.racers : null;
    if (!racers) return 1;
    // Body axis proxy: the player's own heading. See BOOM_RIVAL_R.
    const fx = Math.sin(this.carYaw);
    const fz = Math.cos(this.carYaw);
    const rr = BOOM_RIVAL_R * BOOM_RIVAL_R;
    const ex = ox + ax;
    const ey = oy + ay;
    const ez = oz + az;
    let u = 1;
    for (let i = 0; i < racers.length; i++) {
      const r = racers[i];
      if (r.isPlayer) continue;
      const w = r.worldPosition;
      if (!w) continue;
      if (rivalDist2(ex, ey, ez, w.x, w.y, w.z, fx, fz) >= rr) continue;
      // The pivot inside a rival means the two cars are interpenetrating; there is
      // no camera position that improves that, so take the shortest boom and stop.
      if (rivalDist2(ox, oy, oz, w.x, w.y, w.z, fx, fz) < rr) return uMin;
      // Invariant: 0 is clear, 1 is blocked. Both are established above.
      let lo = 0;
      let hi = 1;
      for (let k = 0; k < 12; k++) {
        const m = (lo + hi) * 0.5;
        if (rivalDist2(ox + ax * m, oy + ay * m, oz + az * m, w.x, w.y, w.z, fx, fz) >= rr) lo = m;
        else hi = m;
      }
      if (lo < u) {
        u = lo;
        if (u <= uMin) return uMin;
      }
    }
    return u;
  }

  /**
   * Same, against the props owner's published barrier segments (guardrail runs,
   * pit wall, grandstand base, gantry legs, piers, catch fence — see the PHYSICS
   * block at the top of src/world/Props.ts). Absent data, an absent field or an
   * absent method all degrade to "no constraint".
   *
   * Two tests per segment, because a wall can fail two different ways:
   *   • the arm passes THROUGH it (crossing test) — the camera is on the far side
   *     and the car is behind a wall;
   *   • the camera ENDS UP inside its keep-out capsule (bisection on the distance
   *     along the arm, which is convex in the arm parameter, so bisection is
   *     exact to its tolerance and cannot land on the wrong branch).
   *
   * THE HEIGHT GATE IS LOAD-BEARING. `height` is metres above the ground at the
   * segment's own foot, so a 0.98 m guardrail must not retract a boom flying 2 m
   * over it — without this gate the camera would collapse onto the car every time
   * the arm swung toward the outside of a barriered corner, which is most of the
   * lap. It is evaluated at the blocking point, and only for a segment that would
   * otherwise bind, so the terrain sample it costs is paid ~never.
   */
  private clearBarriers(
    ctx: GameContext,
    ox: number,
    oy: number,
    oz: number,
    ax: number,
    ay: number,
    az: number,
    horiz: number,
    uMin: number,
  ): number {
    const src = this.resolveBarriers(ctx);
    if (src === null) return 1;
    const buf = this.barrierBuf;
    // Datum for the height gate. `height` is measured from the ground at the
    // segment's own foot, and on a bridge or a viaduct `terrain.sampleHeight`
    // returns the valley floor tens of metres below the deck the parapet actually
    // stands on — which would make every deck-level barrier look shorter than the
    // camera and be ignored. The car is on that deck, so its own deck level is the
    // floor on the datum: on flat ground the two agree, on a structure the deck
    // wins, and the only error left is conservative.
    const deckY = oy - CAR_CENTRE_Y - CAR_DECK;
    const ex = ox + ax;
    const ez = oz + az;
    const n = src.queryBarriers(
      ox + ax * 0.5,
      oz + az * 0.5,
      horiz * 0.5 + BOOM_WALL_R + 1,
      buf,
    );
    const r2 = BOOM_WALL_R * BOOM_WALL_R;
    const terrain = ctx.terrain;
    let u = 1;
    for (let i = 0; i < n; i++) {
      const s = buf[i];
      let uHit: number;
      const cross = seg2Cross(ox, oz, ex, ez, s);
      if (cross >= 0) {
        uHit = cross - BOOM_WALL_R / horiz;
      } else {
        if (seg2Dist2(ex, ez, s) >= r2) continue;
        if (seg2Dist2(ox, oz, s) < r2) {
          uHit = 0;
        } else {
          // Convex in u: everything below `lo` is clear, everything above `hi`
          // is inside. 12 halvings is 2.4e-4 of the arm, i.e. sub-millimetre.
          let lo = 0;
          let hi = 1;
          for (let k = 0; k < 12; k++) {
            const m = (lo + hi) * 0.5;
            if (seg2Dist2(ox + ax * m, oz + az * m, s) >= r2) lo = m;
            else hi = m;
          }
          uHit = lo;
        }
      }
      if (uHit >= u) continue;
      // Height gate. `seg2Dist2` leaves the closest point on the segment in
      // _segCX/_segCZ, which is where its foot is sampled.
      const cy = oy + ay * uHit;
      seg2Dist2(ox + ax * uHit, oz + az * uHit, s);
      let footY = deckY;
      if (terrain) {
        const g = terrain.sampleHeight(_segCX, _segCZ);
        if (Number.isFinite(g) && g > footY) footY = g;
      }
      if (cy > footY + s.height + BOOM_WALL_TOP) continue;
      u = uHit;
      if (u <= uMin) return uMin;
    }
    return u;
  }

  /**
   * Resolve the props owner's collider publication. It arrives on
   * `(ctx as any).props` (GameContext is frozen and has no member for it) and is
   * built at boot, so this is retried until it appears and then cached. Two
   * property reads a frame until then; nothing after.
   */
  private resolveBarriers(ctx: GameContext): CamBarrierSource | null {
    if (this.barrierSrc !== null) return this.barrierSrc;
    const raw = (ctx as unknown as { props?: unknown }).props;
    if (
      raw !== null &&
      typeof raw === 'object' &&
      typeof (raw as CamBarrierSource).queryBarriers === 'function'
    ) {
      this.barrierSrc = raw as CamBarrierSource;
    }
    return this.barrierSrc;
  }

  /**
   * Convert an off-centre subject placement, expressed as a fraction of frame
   * WIDTH, into the camera yaw offset that produces it at the current lens.
   *
   * Positive yaw turns the camera to its own left, which slides the subject to the
   * RIGHT of frame, so a positive fraction and a positive yaw agree. Working in
   * fractions rather than radians is the fix for the pass-03 measurement that the
   * car's centroid sat at x = 0.532 — the 0.055 rad standing bias was doing
   * exactly what it said, and what it said was 3% of frame width.
   */
  private composeYaw(frac: number): number {
    if (frac === 0) return 0;
    const cam = this.camera;
    const aspect = cam.aspect > 0.05 ? cam.aspect : 16 / 9;
    const tanHalfH = Math.tan((this.tFov * Math.PI) / 360) * aspect;
    return Math.atan(2 * frac * tanHalfH);
  }

  /**
   * The camera pitch that lands the true horizon at `frac` of frame height.
   * y_frac = 0.5 + tan(pitch)·k with k = 1/(2·tan(fov/2)), so pitch =
   * atan((frac − 0.5)·2·tan(fov/2)). Negative (down) for frac below 0.5.
   */
  private horizonPitch(frac: number): number {
    return Math.atan((frac - 0.5) * 2 * Math.tan((this.tFov * Math.PI) / 360));
  }

  // ───────────────────────────────────────────────────────── rigid mounts

  /**
   * Hood and bumper: bolted to the chassis. Position is exact (no spring at
   * all — the high-frequency chassis motion IS the feedback), orientation gets
   * only enough slerp to take the edge off 120 Hz suspension chatter.
   */
  private solveMount(
    dt: number,
    ctx: GameContext,
    ox: number,
    oy: number,
    oz: number,
    rate: number,
    fovBase: number,
    fovWide: number,
    lookScale: number,
    fresh: boolean,
  ): void {
    const physics = ctx.physics;
    if (!physics) return;
    const p = physics.position;
    const q = physics.quaternion;

    _v1.set(ox, oy, oz).applyQuaternion(q).add(p);
    this.avoidGround(ctx, _v1, GROUND_CLEAR_MOUNT);
    this.tPos.copy(_v1);

    // Body orientation plus a hint of look-into-corner and the look-back swing.
    //
    // THE π IS NOT DECORATION. A three.js camera looks down its own local −Z and
    // the car's forward is local +Z, so `q` on its own aims a bonnet or bumper
    // camera at its own boot lid: measured camFwd·carFwd = −1.000 in every one of
    // Hood / Cockpit / Bumper before this line existed. The mount must be yawed
    // half a turn to face where the car is going. (The 2.9 rad look-back swing
    // below only ever made sense against a forward-facing base.)
    //
    // The yaw offset is applied on the right of `q`, i.e. about the CAR's up axis,
    // and a positive rotation about up carries the gaze toward body +X — the
    // visual LEFT. `steer`/`drift` are positive toward the visual right, so the
    // offset is NEGATED to make the camera look INTO the corner rather than away
    // from it.
    const yawOff = -clamp(this.steer * lookScale + this.drift * lookScale * 0.5, -0.2, 0.2) +
      this.lookBack * 2.9;
    _euler.set(0, Math.PI + yawOff, 0, 'YXZ');
    _q1.setFromEuler(_euler);
    _q2.copy(q).multiply(_q1);

    if (fresh) this.mountQuat.copy(_q2);
    else this.mountQuat.slerp(_q2, 1 - Math.exp(-rate * dt));
    this.tQuat.copy(this.mountQuat);

    this.solveFov(dt, fovBase, fovWide, 1.15, fresh);
  }

  // ───────────────────────────────────────────────────────── cockpit

  private solveCockpit(dt: number, ctx: GameContext, fresh: boolean): void {
    const physics = ctx.physics;
    if (!physics) return;
    const p = physics.position;
    const q = physics.quaternion;

    // ── eye point ─────────────────────────────────────────────────────
    // The model owns the eye point, but the rig is the last thing between a bad
    // anchor and a shipped frame shot from inside the wheel arch, so the anchor
    // is resolved to CAR-LOCAL space and clamped into the cabin volume before it
    // is used. updateWorldMatrix() is required because the scene graph is not
    // flushed until render time; going via the world matrix (rather than
    // reading `anchor.position`) keeps this correct however the model chooses
    // to parent the anchor.
    const model = ctx.vehicleModel;
    const anchor = model ? model.cockpitAnchor : null;
    // An anchor still at its identity position was never placed by the model:
    // that would put the eye at the CoG, inside the transmission tunnel.
    const anchorOk = anchor !== null && anchor.position.lengthSq() > 1e-6;
    if (anchor !== null && anchorOk) {
      anchor.updateWorldMatrix(true, false);
      _v3.setFromMatrixPosition(anchor.matrixWorld);
      anchor.getWorldQuaternion(_q1);
      // world → car-local
      _q3.copy(q).invert();
      _v3.sub(p).applyQuaternion(_q3);
      _v3.set(
        clamp(_v3.x, EYE_MIN_X, EYE_MAX_X),
        clamp(_v3.y, EYE_MIN_Y, EYE_MAX_Y),
        clamp(_v3.z, EYE_MIN_Z, EYE_MAX_Z),
      );
      _v1.copy(_v3).applyQuaternion(q).add(p);
    } else {
      _v1.set(EYE_FALLBACK_X, EYE_FALLBACK_Y, EYE_FALLBACK_Z).applyQuaternion(q).add(p);
      _q1.copy(q);
    }

    // ── head physics ──────────────────────────────────────────────────
    // The skull is not welded to the chassis: it lags the car under g, drops
    // when the suspension compresses, and everything is clamped to a few cm so
    // the view can never turn into a fairground ride.
    // `hx` is a CAR-LOCAL offset, and car-local +X is the car's LEFT, so a
    // right-hand corner (gLat > 0 in the rig's visual-right convention) must lag
    // the head to POSITIVE x: the skull is thrown to the OUTSIDE of the turn.
    // The old expression put it on the inside once `gLat` was read correctly.
    const hx = clamp(this.gLat * HEAD_LAT_G, -HEAD_LAT_MAX, HEAD_LAT_MAX);
    // Asymmetric: free to lag back under power, tightly limited forward under
    // braking so the eye can never drift into the dash plane. See HEAD_LON_FWD.
    const hz = clamp(-this.gLon * HEAD_LON_G, -HEAD_LON_MAX, HEAD_LON_MAX * HEAD_LON_FWD);
    const hy = clamp(-this.jolt * HEAD_JOLT, -HEAD_JOLT_MAX, HEAD_JOLT_MAX * 0.8);
    if (fresh) this.head.snap(hx, hy, hz);
    this.head.step(hx, hy, hz, HEAD_TIME, dt);

    _v2.copy(this.head.value).applyQuaternion(q);
    this.tPos.copy(_v1).add(_v2);
    this.avoidGround(ctx, this.tPos, GROUND_CLEAR_MOUNT);

    // ── head orientation ──────────────────────────────────────────────
    // Same half-turn as the rigid mounts, and for the same measured reason: the
    // cockpit anchor carries the CAR's orientation (the model authors it with no
    // rotation of its own), the camera looks down −Z, so without the π the driver
    // sits facing the rear window. Measured camFwd·carFwd = −0.9998 before.
    //
    // The euler is applied on the right of the anchor quaternion, so its axes are
    // the car's: +Y yaw carries the gaze toward body +X (the visual LEFT) and +Z
    // roll tips the crown the same way. `steer`/`drift`/`gLat` are positive toward
    // the visual right, hence the negation on `lookInto` (look INTO the corner)
    // and the negation kept on `lean` (crown tips toward the corner's inside).
    const lookInto = -clamp(
      this.steer * HEAD_LOOK_STEER + this.drift * HEAD_LOOK_DRIFT,
      -HEAD_LOOK_MAX,
      HEAD_LOOK_MAX,
    ) + this.lookBack * 2.6;
    const lean = clamp(-this.gLat * HEAD_LEAN_G, -HEAD_LEAN_MAX, HEAD_LEAN_MAX);
    // Positive X looks UP, so the eyes-up bias is added to the nod: the driver
    // looks through the middle of the glass instead of at the scuttle.
    const nod =
      clamp(this.gLon * 0.012 - this.jolt * 0.004, -0.03, 0.03) + COCKPIT_PITCH_UP;
    _euler.set(nod, Math.PI + lookInto, lean, 'YXZ');
    _q2.setFromEuler(_euler);
    _q2.premultiply(_q1);

    if (fresh) this.mountQuat.copy(_q2);
    else this.mountQuat.slerp(_q2, 1 - Math.exp(-HEAD_QUAT_RATE * dt));
    this.tQuat.copy(this.mountQuat);

    this.solveFov(dt, FOV_COCKPIT_BASE, FOV_COCKPIT_WIDE, 0.55, fresh);
  }

  // ───────────────────────────────────────────────────────── cinematic

  private solveCinematic(dt: number, ctx: GameContext, fresh: boolean): void {
    const physics = ctx.physics;
    if (!physics) return;
    const p = physics.position;

    this.shotTime += dt;
    const camToCar = this.cinePos.value.distanceToSquared(p);
    const stale = this.shotTime >= this.shotDur || camToCar > 170 * 170 || camToCar < 2.2 * 2.2;
    // A cut re-seats every spring in the same frame: cinematography cuts, it
    // does not swoop from the old shot to the new one.
    let seed = fresh;
    if (fresh || stale) {
      this.pickShot(ctx);
      seed = true;
    }

    const u = clamp(this.shotTime / this.shotDur, 0, 1);
    const yaw = this.carYaw;
    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);

    switch (this.shotKind) {
      case KIND_LOW_CHASE: {
        // Low and close behind the travel direction, easing in over the shot.
        const dist = lerp(this.shotA, this.shotA * 0.72, u);
        _v1.set(p.x - fwdX * dist, p.y + this.shotB, p.z - fwdZ * dist);
        break;
      }
      case KIND_HIGH_WIDE: {
        // Helicopter: slowly drifting azimuth, high above the car.
        const az = this.shotC + u * this.shotD;
        _v1.set(p.x + Math.sin(az) * this.shotA, p.y + this.shotB, p.z + Math.cos(az) * this.shotA);
        break;
      }
      case KIND_CRANE: {
        // Starts low near the car, cranes up and pulls back.
        const e = u * u * (3 - 2 * u);
        const dist = lerp(this.shotA, this.shotA + this.shotD, e);
        const h = lerp(this.shotB, this.shotB + this.shotC, e);
        const az = this.carYaw + this.shotYawOff * 6;
        _v1.set(p.x + Math.sin(az) * dist, p.y + h, p.z + Math.cos(az) * dist);
        break;
      }
      case KIND_FRONT: {
        // Drone running ahead of the car, looking back at the nose.
        const dist = lerp(this.shotA * 1.15, this.shotA * 0.85, u);
        _v1.set(p.x + fwdX * dist + this.shotC, p.y + this.shotB, p.z + fwdZ * dist + this.shotD);
        break;
      }
      default: {
        // Fixed trackside camera the car drives past, on a slow dolly.
        _v1.copy(this.shotAnchor).addScaledVector(this.shotDolly, this.shotTime);
        break;
      }
    }

    this.avoidGround(ctx, _v1, GROUND_CLEAR_CINE);
    const smooth = this.shotAttached ? 0.55 : 0.9;
    if (seed) this.cinePos.snap(_v1.x, _v1.y, _v1.z);
    this.cinePos.step(_v1.x, _v1.y, _v1.z, smooth, dt);
    this.tPos.copy(this.cinePos.value);

    // Composition: never aim dead centre. The offsets put the car on a third,
    // and because the aim point is the live car position the shot can never
    // end up framing empty scenery.
    _v2.set(p.x, p.y + CAR_CENTRE_Y + 0.25, p.z);
    this.aimAt(_v2, this.tPos, 0.30, 0.36, 0, this.shotYawOff, this.shotPitchOff, dt, seed);

    if (seed) this.fov.snap(this.shotFov);
    this.tFov = this.fov.step(this.shotFov, 0.6, dt);
  }

  /** Choose the next shot. Hard cut — cinematography, not a whip pan. */
  private pickShot(ctx: GameContext): void {
    const rng = this.rng;
    const physics = ctx.physics;
    const p = physics.position;
    const speed = this.speed;

    let kind = Math.floor(rng() * CINE_KIND_COUNT) % CINE_KIND_COUNT;
    if (kind === this.shotKind) kind = (kind + 1) % CINE_KIND_COUNT;
    this.shotKind = kind;
    this.shotTime = 0;
    this.shotDur = CINE_MIN_DUR + rng() * CINE_VAR_DUR;
    // Rule of thirds: push the subject off-centre, sign varying per shot.
    this.shotYawOff = (rng() < 0.5 ? -1 : 1) * (0.10 + rng() * 0.07);
    this.shotPitchOff = -0.02 - rng() * 0.08;
    this.shotAttached = kind !== KIND_TRACKSIDE;
    this.shotDolly.set(0, 0, 0);

    switch (kind) {
      case KIND_LOW_CHASE:
        this.shotA = 5.5 + rng() * 3;
        this.shotB = 0.42 + rng() * 0.5;
        this.shotFov = 40 + rng() * 10;
        break;
      case KIND_HIGH_WIDE:
        this.shotA = 32 + rng() * 26;
        this.shotB = 17 + rng() * 14;
        this.shotC = this.carYaw + Math.PI + (rng() - 0.5) * 2.4;
        this.shotD = (rng() < 0.5 ? -1 : 1) * (0.12 + rng() * 0.22);
        this.shotFov = 30 + rng() * 12;
        break;
      case KIND_CRANE:
        this.shotA = 9 + rng() * 6;
        this.shotB = 1.1 + rng() * 0.8;
        this.shotC = 9 + rng() * 8;
        this.shotD = 5 + rng() * 9;
        this.shotFov = 36 + rng() * 10;
        break;
      case KIND_FRONT:
        this.shotA = 9 + rng() * 7;
        this.shotB = 0.9 + rng() * 1.5;
        this.shotC = (rng() - 0.5) * 5;
        this.shotD = (rng() - 0.5) * 5;
        this.shotFov = 38 + rng() * 12;
        break;
      default: {
        // Park beside the road far enough ahead that the car arrives roughly a
        // third of the way into the shot, then pan with it as it goes past.
        this.shotFov = 34 + rng() * 14;
        const road = ctx.road;
        let placed = false;
        if (road) {
          // projectPoint allocates; this runs a few times a minute, not a frame.
          const proj = road.projectPoint(p.x, p.z);
          const ahead = 26 + speed * (1.4 + rng() * 1.1);
          road.sampleAt(proj.s + ahead, this.roadSample);
          const smp = this.roadSample;
          const side = rng() < 0.5 ? -1 : 1;
          const off = smp.halfWidth + 3.5 + rng() * 9;
          this.shotAnchor.copy(smp.position).addScaledVector(smp.right, side * off);
          const gh = ctx.terrain ? ctx.terrain.sampleHeight(this.shotAnchor.x, this.shotAnchor.z) : p.y;
          this.shotAnchor.y = Math.max(gh, smp.position.y - 1) + 1.0 + rng() * 2.8;
          // Slow dolly along the road, ~1 m/s: enough parallax to feel alive.
          const ds = (rng() < 0.5 ? -1 : 1) * (0.5 + rng() * 0.9);
          this.shotDolly.copy(smp.tangent).multiplyScalar(ds);
          this.shotDolly.y = 0.05 + rng() * 0.25;
          placed = true;
        }
        if (!placed) {
          const az = this.carYaw + (rng() - 0.5) * 2;
          this.shotAnchor.set(p.x + Math.sin(az) * 22, p.y + 3 + rng() * 4, p.z + Math.cos(az) * 22);
          this.shotDolly.set(0, 0.15, 0);
        }
        break;
      }
    }

    // Tell PostFX this frame's camera delta is a cut, not motion.
    this.cutThisFrame = true;
  }

  // ───────────────────────────────────────────────────────── orbit

  /**
   * Exact spherical framing. No springs, no shake, no blend — the capture
   * harness sets the params and screenshots ~14 frames later, so anything with
   * a time constant would show up as a wrong frame.
   *
   * Above VISTA_MIN_DIST this hands off to the terrain-solved vista composition;
   * see the ORBIT block in the file header for why.
   */
  private solveOrbit(ctx: GameContext): void {
    const physics = ctx.physics;
    const o = this.orbitParams;
    const px = physics ? physics.position.x : 0;
    const py = physics ? physics.position.y : 0;
    const pz = physics ? physics.position.z : 0;

    if (o.distance >= VISTA_MIN_DIST && ctx.terrain) {
      this.applyVista(ctx, px, py, pz);
      return;
    }

    const dist = Math.max(0.5, o.distance);
    const az = this.carYaw + o.azimuth;
    const x = px + Math.sin(az) * dist;
    const z = pz + Math.cos(az) * dist;
    let y = py + o.height;

    // Safety only: an underground camera wastes the shot entirely.
    if (ctx.terrain) {
      const g = ctx.terrain.sampleHeight(x, z);
      if (Number.isFinite(g) && y < g + GROUND_CLEAR_ORBIT) y = g + GROUND_CLEAR_ORBIT;
    }
    this.tPos.set(x, y, z);

    _v1.set(px - x, py + CAR_CENTRE_Y - y, pz - z);
    const len = _v1.length();
    if (len > 1e-4) _v1.multiplyScalar(1 / len);
    else _v1.set(0, 0, -1);
    const yaw = Math.atan2(-_v1.x, -_v1.z);
    // +pitch tilts DOWN (subject rises in frame); −pitch tilts UP.
    const pitch = Math.asin(clamp(_v1.y, -1, 1)) - o.pitch;

    _euler.set(pitch, yaw, 0, 'YXZ');
    this.tQuat.setFromEuler(_euler);

    // Frame the shot: portrait lens up close, wide for a vista.
    this.tFov = lerp(ORBIT_FOV_TIGHT, ORBIT_FOV_WIDE, smoothstep(8, 26, dist));
    this.fov.snap(this.tFov);
    // (There is no longer a fov-kick accumulator to clear here: pass 09 made the
    // kick a pure function of `surgeG`, so it carries no state out of a mode.)
    // Keep the look springs live so leaving Orbit does not snap.
    this.lookYaw.snap(yaw);
    this.lookPitch.snap(pitch);
    this.lookRoll.snap(0);
  }

  // ───────────────────────────────────────────────────────── vista

  /**
   * Place the camera from the cached vista solve. The SOLVE (which azimuth, how
   * high, what pitch) is a decision about the terrain and is redone only when the
   * brief changes or the car has moved VISTA_RESOLVE_DIST; the PLACEMENT is
   * recomputed every frame from the live car position, so a car that is still
   * rolling does not drive out of a locked-off frame.
   */
  private applyVista(ctx: GameContext, px: number, py: number, pz: number): void {
    const o = this.orbitParams;
    if (
      !this.vistaValid ||
      o.distance !== this.vistaKeyDist ||
      o.height !== this.vistaKeyHeight ||
      o.azimuth !== this.vistaKeyAz ||
      (px - this.vistaSolveX) * (px - this.vistaSolveX) +
        (pz - this.vistaSolveZ) * (pz - this.vistaSolveZ) >
        VISTA_RESOLVE_DIST * VISTA_RESOLVE_DIST
    ) {
      this.solveVista(ctx, px, py, pz);
    }

    const dirX = Math.sin(this.vistaAz);
    const dirZ = Math.cos(this.vistaAz);
    const x = px + dirX * this.vistaDist;
    const z = pz + dirZ * this.vistaDist;
    let y = py + this.vistaLift;
    const g = ctx.terrain.sampleHeight(x, z);
    if (Number.isFinite(g) && y < g + VISTA_MIN_CLEAR) y = g + VISTA_MIN_CLEAR;
    this.tPos.set(x, y, z);

    this.tFov = VISTA_FOV;
    this.fov.snap(VISTA_FOV);

    // Yaw points at the car and is then swung so the car lands off the centre
    // vertical, with the lead room on the side it is travelling towards.
    const yaw = Math.atan2(dirX, dirZ);
    const pitch = -this.vistaPitch;
    const yawFinal = yaw + this.composeYaw(this.vistaCompose);
    _euler.set(pitch, yawFinal, 0, 'YXZ');
    this.tQuat.setFromEuler(_euler);
    this.lookYaw.snap(yawFinal);
    this.lookPitch.snap(pitch);
    this.lookRoll.snap(0);
  }

  /**
   * Search azimuth × camera lift for the placement that actually contains a
   * vista, scored against the heightfield rather than against a hope.
   *
   * For each candidate: put the camera at (car + dir·d, lift), measure the highest
   * terrain elevation angle along the view ray out to 800 m (plus a canopy
   * allowance — treetops are not sky either), then solve the pitch that would put
   * that skyline on the upper third and read off what the frame would look like.
   * Score the shortfalls: not enough sky, car sunk out of the bottom, car too
   * small to read, an intervening ridge hiding the car, the view perpendicular to
   * the road instead of down it, the sun behind the camera instead of across it.
   *
   * Cost: 16 × 4 × 11 = 704 terrain height samples plus one road projection, once
   * per solve, and a solve happens when the brief changes or the car moves 25 m.
   * Orbit is a photo/capture mode; nothing in gameplay pays this. No allocation
   * except `road.projectPoint`, which is the same documented exception the
   * cinematic director already takes.
   */
  private solveVista(ctx: GameContext, px: number, py: number, pz: number): void {
    const terrain = ctx.terrain;
    const o = this.orbitParams;
    const cam = this.camera;
    const aspect = cam.aspect > 0.05 ? cam.aspect : 16 / 9;
    const tanHalfV = Math.tan((VISTA_FOV * Math.PI) / 360);
    const tanHalfH = tanHalfV * aspect;
    const carY = py + CAR_CENTRE_Y;
    // Pitch that puts a 0°-elevation skyline exactly on VISTA_SKY_FRAC.
    const pitchForFlat = Math.atan((0.5 - VISTA_SKY_FRAC) * 2 * tanHalfV);

    // Road tangent at the car, so the view can run DOWN the road (leading line)
    // rather than across it. projectPoint allocates; this is a per-solve cost.
    const fwdX = Math.sin(this.carYaw);
    const fwdZ = Math.cos(this.carYaw);
    let tanX = fwdX;
    let tanZ = fwdZ;
    if (ctx.road) {
      const proj = ctx.road.projectPoint(px, pz);
      ctx.road.sampleAt(proj.s, this.roadSample);
      const t = this.roadSample.tangent;
      const tl = Math.hypot(t.x, t.z);
      if (tl > 1e-4) {
        tanX = t.x / tl;
        tanZ = t.z / tl;
      }
    }
    // Horizontal sun direction (points TOWARDS the sun).
    let sunX = 0;
    let sunZ = 0;
    if (ctx.env) {
      const sd = ctx.env.state.sunDirection;
      const sl = Math.hypot(sd.x, sd.z);
      if (sl > 1e-3) {
        sunX = sd.x / sl;
        sunZ = sd.z / sl;
      }
    }

    let bestScore = Number.POSITIVE_INFINITY;
    let bestAz = this.carYaw + o.azimuth;
    let bestLift = VISTA_LIFTS[0];
    let bestDist = bestLift / Math.tan(VISTA_NOM_DEPRESS);
    let bestPitch = pitchForFlat;
    let bestSide = 1;

    for (let i = 0; i < VISTA_AZ_COUNT; i++) {
      const azRel = o.azimuth + (i * TAU) / VISTA_AZ_COUNT;
      const az = this.carYaw + azRel;
      const dirX = Math.sin(az);
      const dirZ = Math.cos(az);
      // The camera sits at +dir from the car and looks back along −dir.
      const viewX = -dirX;
      const viewZ = -dirZ;
      // Leading line: reward a view that runs along the road, either way down it.
      const align = 1 - Math.abs(viewX * tanX + viewZ * tanZ);
      // Contre-jour: reward looking toward the sun so ridges read as silhouettes.
      const sunFace = (1 - (viewX * sunX + viewZ * sunZ)) * 0.5;

      for (let j = 0; j < VISTA_LIFTS.length; j++) {
        // `height` from the brief is a FLOOR on the camera lift — that is the one
        // part of the brief that is still meaningful once the terrain is in charge,
        // because "get higher than this" is a request the solver can honour without
        // being able to see whether there is a horizon up there.
        const lift = Math.max(VISTA_LIFTS[j], o.height);
        const d = lift / Math.tan(VISTA_NOM_DEPRESS);
        const cx = px + dirX * d;
        const cz = pz + dirZ * d;
        let cy = py + lift;
        const cg = terrain.sampleHeight(cx, cz);
        if (Number.isFinite(cg) && cy < cg + VISTA_MIN_CLEAR) cy = cg + VISTA_MIN_CLEAR;

        // Highest thing between here and the far distance, as an elevation angle.
        let sky = -0.5;
        for (let k = 0; k < VISTA_RAY.length; k++) {
          const r = VISTA_RAY[k];
          const th = terrain.sampleHeight(cx + viewX * r, cz + viewZ * r);
          if (!Number.isFinite(th)) continue;
          const e = Math.atan2(th + VISTA_CANOPY - cy, r);
          if (e > sky) sky = e;
        }
        // Is the car itself behind a ridge?
        let occl = 0;
        for (let k = 0; k < VISTA_OCCLUDE.length; k++) {
          const t = VISTA_OCCLUDE[k];
          const th = terrain.sampleHeight(cx + (px - cx) * t, cz + (pz - cz) * t);
          if (Number.isFinite(th) && th > cy + (carY - cy) * t - 0.5) occl++;
        }

        // Pitch (positive = down) that puts the measured skyline on the third —
        // then hard-limited so the car cannot be composed off the bottom edge in
        // the pursuit of sky. In a bowl ringed by high ground the unclamped solve
        // asked for a 6.6° skyline at −0.4° of pitch, which is 32% sky and the car
        // at 0.943 of frame height, i.e. hanging off the bottom of the frame. The
        // clamp trades that back to 24% sky and the car on 0.86, and because it is
        // applied BEFORE scoring the search sees the honest numbers and can choose
        // a higher camera instead.
        const depress = Math.atan2(cy - carY, d);
        const pitch = clamp(
          pitchForFlat - sky,
          Math.max(-0.03, depress - Math.atan((VISTA_CAR_FRAC_MAX - 0.5) * 2 * tanHalfV)),
          0.42,
        );
        const skyFrac = 0.5 - Math.tan(sky + pitch) / (2 * tanHalfV);
        const carFrac = 0.5 + Math.tan(depress - pitch) / (2 * tanHalfV);
        const slant = Math.hypot(d, cy - carY);
        const carWidth = VISTA_CAR_EXTENT / (2 * slant * tanHalfH);

        const score =
          7.0 * Math.max(0, VISTA_SKY_FRAC - skyFrac) +
          4.0 * Math.max(0, carFrac - VISTA_CAR_FRAC_MAX) +
          3.0 * (Math.max(0, VISTA_CAR_WIDTH_MIN - carWidth) / VISTA_CAR_WIDTH_MIN) +
          2.5 * occl +
          0.35 * align +
          0.30 * sunFace +
          0.22 * (Math.abs(wrapPi(azRel - o.azimuth)) / Math.PI) +
          0.10 * (j / (VISTA_LIFTS.length - 1));

        if (score < bestScore) {
          bestScore = score;
          bestAz = az;
          bestLift = cy - py;
          bestDist = d;
          bestPitch = pitch;
          // Put the lead room on the side the car is driving towards: camera right
          // is (−view.z, view.x) = (dirZ, −dirX), so a car whose HEADING (not the
          // road tangent, which is direction-agnostic here) has a positive
          // component along it travels to frame right and belongs on the left.
          bestSide = fwdX * dirZ - fwdZ * dirX > 0 ? -1 : 1;
        }
      }
    }

    this.vistaAz = bestAz;
    this.vistaLift = bestLift;
    this.vistaDist = bestDist;
    this.vistaPitch = bestPitch;
    this.vistaCompose = bestSide * VISTA_COMPOSE;
    this.vistaSolveX = px;
    this.vistaSolveZ = pz;
    this.vistaKeyDist = o.distance;
    this.vistaKeyHeight = o.height;
    this.vistaKeyAz = o.azimuth;
    this.vistaValid = true;
    // A re-solve moves the camera discontinuously; that is a cut, not motion.
    this.cutThisFrame = true;
  }

  // ───────────────────────────────────────────────────────── shared helpers

  /**
   * Point the camera at `target` from `from`, smoothing yaw / pitch / roll on
   * separate springs (yaw tightest) and applying a composition offset.
   *
   * `pitchAbs`, when finite, REPLACES the pitch derived from the target vector —
   * that is how the chase rig places the horizon at an absolute fraction of frame
   * height instead of accepting whatever falls out of the arm geometry. The yaw
   * still tracks the target, so the camera looks where the car is going.
   */
  private aimAt(
    target: THREE.Vector3,
    from: THREE.Vector3,
    yawTime: number,
    pitchTime: number,
    roll: number,
    yawOff: number,
    pitchOff: number,
    dt: number,
    fresh: boolean,
    pitchAbs = Number.NaN,
  ): void {
    _v1.subVectors(target, from);
    const len = _v1.length();
    if (len > 1e-4) _v1.multiplyScalar(1 / len);
    else _v1.set(0, 0, -1);
    const yawT = Math.atan2(-_v1.x, -_v1.z) + yawOff;
    const pitchT = Number.isFinite(pitchAbs)
      ? pitchAbs
      : Math.asin(clamp(_v1.y, -1, 1)) - pitchOff;

    if (fresh) {
      this.lookYaw.snap(wrapPi(yawT));
      this.lookPitch.snap(pitchT);
      this.lookRoll.snap(roll);
    }
    const yaw = this.lookYaw.stepAngle(yawT, yawTime, dt);
    const pitch = this.lookPitch.step(pitchT, pitchTime, dt);
    const r = this.lookRoll.step(roll, LOOK_ROLL_TIME, dt);
    _euler.set(pitch, yaw, r, 'YXZ');
    this.tQuat.setFromEuler(_euler);
  }

  /**
   * Speed FOV. Base widens toward `wide` with an eased speed curve, then a
   * brief kick under hard acceleration and a pull-in under braking. The whole
   * thing goes through a spring, so it can never snap.
   */
  private solveFov(dt: number, base: number, wide: number, kickScale: number, fresh: boolean): void {
    // three's `fov` is VERTICAL, so these numbers are already very wide at
    // 16:9. See FOV_SPEED_EXP: the sub-1 exponent puts the widening where the
    // speeds the player actually sees are, so the lens visibly opens between a
    // 25 km/h frame and a 167 km/h one.
    const ease = Math.pow(this.speedT, FOV_SPEED_EXP);
    let target = base + (wide - base) * ease;

    // ── the kick runs off `surgeG`, and it is the LAST shaping stage ──────
    // It used to read `gLon` (τ = 0.14 s) and then pass through a second lag of
    // its own with a fast attack and a slow release. Two lags in series is a
    // second-order system nobody designed, and the asymmetry rectified an
    // oscillating input into a DC offset plus a pump — which is what a lens
    // "breathing" at every gear shift actually is. `surgeG` is already the slow,
    // symmetric shaping (see the EFFORT SIGNAL block by CHASE_SURGE), so the
    // kick goes straight into the fov spring and the chain is one filter
    // shorter and one order lower than it was.
    const accel = smoothstep(0.25, 0.85, this.surgeG) * FOV_ACCEL_KICK;
    const brake = smoothstep(0.3, 1.0, -this.surgeG) * FOV_BRAKE_PULL;
    target = clamp(target + (accel - brake) * kickScale, 30, 96);

    if (fresh) this.fov.snap(target);
    this.tFov = this.fov.step(target, FOV_TIME, dt);
  }

  /**
   * Grade of the ground the car is driving into, as rise/run over SLOPE_LOOK
   * metres. Two height samples, no allocation. Heavily damped — this drives the
   * horizon, and a horizon that twitches with every hummock is worse than one
   * nailed to the centre line.
   */
  private readGrade(ctx: GameContext, dt: number, px: number, pz: number, tx: number, tz: number): void {
    const terrain = ctx.terrain;
    let g = 0;
    if (terrain) {
      const h0 = terrain.sampleHeight(px, pz);
      const h1 = terrain.sampleHeight(px + tx * SLOPE_LOOK, pz + tz * SLOPE_LOOK);
      if (Number.isFinite(h0) && Number.isFinite(h1)) {
        g = clamp((h1 - h0) / SLOPE_LOOK, -0.35, 0.35);
      }
    }
    this.grade = damp(this.grade, g, 1.4, dt);
  }

  /** Lift `pos` out of the terrain, ignoring absurd lifts (bridges, cuttings). */
  private avoidGround(ctx: GameContext, pos: THREE.Vector3, clearance: number): void {
    const terrain = ctx.terrain;
    if (!terrain) return;
    const g = terrain.sampleHeight(pos.x, pos.z);
    if (!Number.isFinite(g)) return;
    const lift = g + clearance - pos.y;
    if (lift > 0 && lift < GROUND_MAX_LIFT) pos.y = g + clearance;
  }

  // ───────────────────────────────────────────────────────── compose & publish

  private beginBlend(time: number): void {
    this.freshMode = true;
    if (time <= 0) {
      this.blendT = 1;
      this.cutThisFrame = true;
      return;
    }
    this.blendPos.copy(this.camera.position);
    this.blendQuat.copy(this.camera.quaternion);
    this.blendFov = this.camera.fov;
    this.blendT = 0;
  }

  /** Blend across a mode change, add shake, write the camera. */
  private compose(dt: number): void {
    const cam = this.camera;

    if (this.blendT < 1) {
      this.blendT = Math.min(1, this.blendT + dt / BLEND_TIME);
      const e = this.blendT * this.blendT * (3 - 2 * this.blendT);
      cam.position.lerpVectors(this.blendPos, this.tPos, e);
      cam.quaternion.copy(this.blendQuat).slerp(this.tQuat, e);
      cam.fov = lerp(this.blendFov, this.tFov, e);
    } else {
      cam.position.copy(this.tPos);
      cam.quaternion.copy(this.tQuat);
      cam.fov = this.tFov;
    }

    this.applyShake(cam);

    // In-car views need the near plane pulled in or the dash cowl, the wheel
    // rim and the bonnet crown clip through it. Everything else keeps the
    // default so the 12 km far plane still has depth precision to spend.
    const near =
      this.mode === CameraMode.Cockpit || this.mode === CameraMode.Hood
        ? NEAR_INTERIOR
        : this.mode === CameraMode.Chase
          ? NEAR_CHASE
          : NEAR_DEFAULT;
    let reproject = false;
    if (cam.near !== near) {
      cam.near = near;
      reproject = true;
    }
    if (Math.abs(cam.fov - this.appliedFov) > 0.008) {
      this.appliedFov = cam.fov;
      reproject = true;
    }
    if (reproject) cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
  }

  private appliedFov = -1;

  /**
   * Two layers: a decaying impulse from impacts, and a continuous rattle whose
   * amplitude scales with speed × surface roughness (glassy on tarmac, alive
   * on gravel). Multi-frequency so it never reads as a sine wave.
   */
  private applyShake(cam: THREE.PerspectiveCamera): void {
    const scale = MODE_SHAKE[this.mode as number] ?? 0.5;
    if (scale <= 0) return;
    // Asphalt scores 0.06 on the roughness table, so on a smooth road the rig
    // used to be perfectly glassy at every speed — the review read that as
    // "the camera is rock-steady" at 139 km/h. The two contributions are geared
    // independently (see AMBIENT_ROUGH / AMBIENT_SPEED): the quadratic speed
    // term is what keeps a fast tarmac frame alive, the roughness term is what
    // makes gravel rattle, and neither is allowed to swamp the other.
    const ambient =
      (this.roughness * AMBIENT_ROUGH + this.speedT * this.speedT * AMBIENT_SPEED) *
      (0.25 + 0.75 * this.speedT);
    // In-car structure-borne buzz — see the VIB_* block by MODE_SHAKE. Only the
    // mounts bolted to the chassis get it; a boom in free air does not buzz.
    const inCar = this.mode === CameraMode.Cockpit || this.mode === CameraMode.Hood;
    const vib = inCar
      ? Math.pow(this.speedT, 0.7) * (VIB_SPEED + this.roughness * VIB_ROUGH)
      : 0;
    const posAmp = (this.shakeAmp * SHAKE_POS + ambient * AMBIENT_POS) * scale;
    const rotAmp = (this.shakeAmp * SHAKE_ROT + ambient * AMBIENT_ROT) * scale;
    const vibPos = vib * VIB_POS * scale;
    const vibRot = vib * VIB_ROT * scale;
    if (posAmp < 1e-5 && rotAmp < 1e-6 && vibRot < 1e-6) return;

    const t = this.shakeT;
    const sx = Math.sin(t * 41.3) * 0.62 + Math.sin(t * 17.9 + 1.3) * 0.38;
    const sy = Math.sin(t * 33.1 + 2.1) * 0.55 + Math.sin(t * 13.3 + 0.4) * 0.45;
    const sz = Math.sin(t * 26.7 + 4.2) * 0.5 + Math.sin(t * 9.7 + 2.8) * 0.35;
    const ry = Math.sin(t * 23.9 + 1.1) * 0.6 + Math.sin(t * 11.1 + 3.3) * 0.4;
    const rx = Math.sin(t * 19.3 + 5.0) * 0.6 + Math.sin(t * 8.3 + 1.9) * 0.4;
    const rz = Math.sin(t * 15.1 + 2.6) * 0.7 + Math.sin(t * 6.1 + 4.7) * 0.3;

    // The buzz band: 7–16 Hz two-tone per axis, incommensurate with the ambient
    // mix and with each other so no beat pattern reads as a sine. Translation is
    // dominated by the vertical (seat/chassis heave); rotation by pitch and roll
    // (yaw buzz is what a loose tripod does, not a bolted mount).
    let vpx = 0;
    let vpy = 0;
    let vrx = 0;
    let vrz = 0;
    if (vibRot > 0) {
      vpx = (Math.sin(t * 101.3) * 0.6 + Math.sin(t * 61.7 + 2.2) * 0.4) * vibPos * 0.45;
      vpy = (Math.sin(t * 89.9 + 1.7) * 0.6 + Math.sin(t * 53.9 + 0.8) * 0.4) * vibPos;
      vrx = (Math.sin(t * 83.7 + 3.9) * 0.6 + Math.sin(t * 47.3 + 1.2) * 0.4) * vibRot;
      vrz = (Math.sin(t * 71.9 + 0.6) * 0.7 + Math.sin(t * 43.1 + 2.9) * 0.3) * vibRot * 0.8;
    }

    _v1
      .set(sx * posAmp + vpx, sy * posAmp * 0.9 + vpy, sz * posAmp * 0.55)
      .applyQuaternion(cam.quaternion);
    cam.position.add(_v1);
    _euler.set(rx * rotAmp * 0.8 + vrx, ry * rotAmp, rz * rotAmp * 1.2 + vrz, 'YXZ');
    _q1.setFromEuler(_euler);
    cam.quaternion.multiply(_q1);
  }

  /** Publish this frame's world delta for PostFX motion blur. */
  private publishMotion(dt: number): void {
    const cam = this.camera;
    const m = this.motion;
    m.dt = dt;

    // Orbit is a PHOTO mode and publishes zero camera motion by construction. The
    // vista rig tracks the car so it cannot lose its subject if the car is still
    // rolling when the shutter opens — but a press still must not have the whole
    // landscape smeared across it by that tracking, and a locked-off stills camera
    // is exactly the "do not interpret this delta as motion" case `cut`
    // documents. Object motion (the car itself) is not affected: that comes from
    // the scene, not from here.
    if (this.mode === CameraMode.Orbit) this.cutThisFrame = true;

    if (!this.hasHistory || this.cutThisFrame) {
      this.deltaPosition.set(0, 0, 0);
      this.deltaRotation.identity();
      m.yaw = 0;
      m.pitch = 0;
      m.roll = 0;
      m.distance = 0;
      m.cut = true;
      this.hasHistory = true;
    } else {
      this.deltaPosition.subVectors(cam.position, this.prevPos);
      this.deltaRotation.copy(this.prevQuatInv).multiply(cam.quaternion);
      m.pitch = 2 * this.deltaRotation.x;
      m.yaw = 2 * this.deltaRotation.y;
      m.roll = 2 * this.deltaRotation.z;
      m.distance = this.deltaPosition.length();
      m.cut = false;
    }
    this.cutThisFrame = false;
    this.prevPos.copy(cam.position);
    this.prevQuatInv.copy(cam.quaternion).invert();
  }
}
