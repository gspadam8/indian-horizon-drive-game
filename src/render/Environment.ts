/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  Environment — sun, sky, atmosphere, weather, IBL and shadows.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * WHAT THIS OWNS
 *   scene.background (null — the sky is a mesh), scene.fog, scene.environment,
 *   scene.environmentIntensity, renderer.toneMappingExposure,
 *   renderer.shadowMap.{enabled,type}, and every light in the scene except
 *   vehicle/prop local lights.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  AERIAL PERSPECTIVE — how other subsystems get correct distance fog
 * ───────────────────────────────────────────────────────────────────────────
 * Distance haze is NOT a flat FogExp2. Every lit material in the scene is
 * automatically patched (via `onBeforeCompile`) with an atmospheric term that
 * fades geometry into the *sky colour for that view direction*, evaluated from
 * the same scattering model that draws the sky dome. You get this for free:
 *
 *   • Environment walks the scene graph and patches any
 *     Mesh{Standard,Physical,Lambert,Phong,Toon,Basic}Material it has not seen
 *     before. Newly created materials are picked up automatically.
 *   • The patch chains any `onBeforeCompile` you already installed, and appends
 *     to your `customProgramCacheKey`, so custom shaders keep working.
 *   • It sets `material.fog = false` and replaces three's fog entirely, because
 *     three applies fog *after* tone mapping; ours runs in linear HDR where it
 *     belongs. `scene.fog` is still maintained as a fallback for anything that
 *     is not patched.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  WHEN THE PATCH LANDS — AND WHY THE TIMING IS LOAD-BEARING
 * ───────────────────────────────────────────────────────────────────────────
 * `customProgramCacheKey` is read by three at *compile* time, one line before it
 * calls `onBeforeCompile` (WebGLRenderer.getProgram → WebGLPrograms.getParameters
 * → getProgramCacheKey → onBeforeCompile → acquireProgram). The compiled program
 * is then filed under that key in a per-material Map, and three only ever
 * releases it when the material is disposed.
 *
 * So a material that compiles once *unpatched* and is patched afterwards holds
 * two programs for the rest of the session, and only the second one is ever
 * bound. That is exactly what used to happen: the sweep ran from `update()`, i.e.
 * from the first animation frame, while `main.ts` calls
 * `renderer.compile(scene, camera)` at the end of boot — every material in the
 * scene compiled its unpatched key, then compiled again on frame 1. Measured:
 * 113 scene materials holding 234 program variants, 85 of them holding exactly
 * two, 45% of resident programs never bound in a driving frame.
 *
 * The invariant is therefore: **a material's key must be final before anything
 * can compile it**, and both patches (aerial + CSM) must be installed in the same
 * tick, or a material caught between them gets a third key with `|aerial` but no
 * `|csm`. Two gates enforce it, and neither depends on `main.ts`:
 *
 *   1. `renderer.compile` is wrapped (in the constructor — Environment is built
 *      before any other subsystem, so the wrapper is in place long before the
 *      call) and sweeps the scene immediately before delegating. Every material
 *      that exists at boot is therefore patched when three's warm-up compile
 *      reads its key.
 *   2. `scene.onBeforeRender` is installed as a per-frame gate. three fires it at
 *      the top of `WebGLRenderer.render`, before `projectObject` and before any
 *      program is resolved, so a material created during *this* frame's update
 *      phase — a VehicleFX spawn, a streamed prop — is patched before its first
 *      draw rather than one sweep later. It is re-asserted from `update()` (one
 *      reference comparison) in case another subsystem overwrites it, and it
 *      sweeps at most once per `ctx.frame`.
 *
 * `registerMaterial` remains the cheap, idempotent way to opt in early; it is now
 * also the single place both patches are applied, so they cannot be split, and it
 * warns (bounded, with the material's name) if it is ever handed a material that
 * three has already compiled — the one thing that still costs a dead program.
 * A one-shot census at frame 240 prints resident programs, scene materials and
 * variants-per-material, which is the number this whole invariant is measured in.
 *
 * OPT OUT:      material.userData.noAerial = true   (set at construction, before
 *               material.userData.noCSM    = true    the material is in the scene)
 * OPT IN EARLY: ctx.env.registerMaterial(myMaterial)  — patch immediately
 *               instead of waiting for the next sweep. Cheap and idempotent.
 * RAW GLSL:     the injected uniform block is documented in Sky.ts
 *               (`GLSL_AERIAL_PARS`); `aerialApply(color, viewSpacePos)` is the
 *               entry point, and `atmosphereUniforms` in Sky.ts is the shared
 *               uniform record if you would rather wire it up by hand.
 *
 * A custom ShaderMaterial that wants matching haze can simply
 * `Object.assign(shader.uniforms, atmosphereUniforms)` and call
 * `aerialApply()` before tone mapping.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  OTHER SUBSYSTEM CONTRACTS
 * ───────────────────────────────────────────────────────────────────────────
 *   state.rain      0..1 instantaneous rain. Read it for spray/grip/audio.
 *   env.wetness     0..1 *accumulated* surface wetness. Builds over ~25 s of
 *                   rain and dries over ~90 s, so puddles outlive the shower.
 *                   Terrain should feed this into SurfaceSample.wetness.
 *   state.windSpeed / windDirection   drive vegetation and cloth.
 *   state.sunDirection / sunColor / sunIntensity   the actual key light.
 *   state.exposure  also written to renderer.toneMappingExposure each frame.
 *   env.envMap      PMREM cube (256px on high/ultra, 128 below, + mips)
 *                   regenerated whenever the sky changes materially, capped to
 *                   ~3 Hz. Also on scene.environment, and
 *                   scene.environmentIntensity is driven here (0.55..1.45,
 *                   never 0) — so PBR materials need to do nothing beyond
 *                   leaving envMapIntensity alone. If a surface is not
 *                   reflecting, the probe is not the missing piece: it is
 *                   captured pre-tone-map from the same shader that draws the
 *                   sky, and it is on the scene from the constructor onwards.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  UNITS
 * ───────────────────────────────────────────────────────────────────────────
 * Light intensities are relative (three multiplies them straight into the
 * BRDF): ~5.0 for the sun at local noon, ~0.3 at a 7-degree sun, ~0.05 for a
 * high full moon. The ambient dome (hemisphere + IBL) is ~0.51 at clear noon and
 * ~0.018 at night, so the key:fill ratio on a sunward vertical surface runs 5.8:1
 * at noon and 9.8:1 at golden hour. Exposure is solved for a lit 18%-albedo
 * mid-grey landing near 0.235 linear before the tone curve; night is ~28x darker
 * on the fill and is only partially compensated (the solve clamps at 4.2), because
 * the headlights are meant to carry that frame.
 */
import * as THREE from 'three';
import type { EnvironmentState, GameContext, IEnvironment } from '../core/types';
import { clamp, createSurfaceSample, damp, lerp, smoothstep, TAU } from '../core/types';
import { getCircuitConditions, getCircuitVenue } from '../world/circuits';
import { Sky, SkyModel, atmosphereUniforms, patchAerialPerspective, skyQualityFor } from './Sky';
import { CascadedShadows } from './CascadedShadows';

const DEG = Math.PI / 180;
/**
 * Directional intensity of an unattenuated overhead sun (relative units).
 *
 * 5.0 -> 5.9 with the hemisphere fill trimmed under it. The review's measured
 * complaint is a key:fill ratio near 1:1; on the pass-03 constants the ratio on a
 * *horizontal* surface was 6.6 at noon (fine) but 0.95 at golden hour, and on a
 * sunward *vertical* surface — a car flank, a ridge face — 4.7 and 7.9. The ask
 * was 4-6x at midday and 2-3x at golden hour. This lands 8.1 / 1.2 horizontal
 * and 5.8 / 9.8 vertical. EXPOSURE_K is re-solved against it (see there), so most
 * of the change lands as deeper shadows and a higher specular peak rather than as
 * a brighter frame: at noon the lit:shadow ratio goes 7.6:1 -> 9.1:1.
 */
const SUN_PEAK = 5.9;
/**
 * Full-moon key light.
 *
 * PASS 03 REGRESSED THIS AND THE NUMBER PROVES IT. Raising it from 0.1 to 0.34
 * made the night conifers *brighter and greener*, which is the opposite of the
 * stated intent: measured on the same 60x160 px canopy, pass 02 read 12/21/30
 * (blue-grey, correct scotopic) and pass 03 read 42/55/34 — 2.6x brighter with
 * green dominant — while the headlight pool on the road was identical in both
 * (43.8 luminance). Nothing about that was exposure; it was a moon delivering
 * 6.8% of the noon sun's irradiance. 0.115 puts the vegetation back where pass 02
 * had it and still leaves the moon 2.8x above the ambient floor, so ridgelines
 * keep their N.L form and the car keeps a lit side.
 */
const MOON_PEAK = 0.115;
/**
 * Exposure constant. Re-solved for the SUN_PEAK / hemisphere / sky-weight changes
 * above, against a specific target rather than by eye — if you change any of
 * those three, re-solve this rather than guessing.
 *
 * The target is the lit 18% grey card, not the internal key value. Holding the
 * key value fixed (which 0.524 would have done) leaves noon exposure at 0.963 but
 * puts the *lit* card up 15%, because the 18% stronger sun goes straight into it —
 * and the car's paint flooding to chalk white on upward panels is a live blocker
 * on another agent's plate. 0.487 splits it honestly: at clear noon the lit card
 * rises 6.8% (0.220 -> 0.235) and the shadowed card falls 10.6% (0.0290 ->
 * 0.0259), so the lit:shadow ratio goes 7.6:1 -> 9.1:1 and almost all of the
 * change lands as contrast rather than as brightness. The low-sun frames still
 * gain 24-47% of exposure, which is where the "flat, milky, nothing reaches white"
 * measurements were taken.
 */
// 0.487 -> 0.545 (+12 % of exposure everywhere).
//
// The money shot was metered for the sky and about three stops under on its
// subject: with the HUD masked, 78.5 % of the golden-hour frame's ground pixels
// fell below L=48 and 0.11 % exceeded L=200, while the sky sat at 130-144.
// Tarmac read 30-34 where a correctly exposed 8 %-albedo surface belongs near
// 80. The frame the whole capture set is built around was three stops down.
//
// This was NOT safe to raise while the tone curve hard-clipped at +0.95 EV —
// every code bought at the bottom was paid for at the top by a wider flat-white
// plate. It is now: PostFX's white point moved to +1.6 EV and everything above
// it rolls off hyperbolically instead of flat-topping, so the extra stop lands
// on the subject and the sky compresses into the shoulder the way it should.
// The two changes belong together and neither is correct alone.
const EXPOSURE_K = 0.545;
/**
 * Partial eye adaptation: 1 = full (every lighting condition renders equally
 * bright, which kills the whole point of a time-of-day system), 0 = none.
 * 0.45 keeps most of the day near exposure 1 and only opens up hard at night.
 */
const EXPOSURE_ADAPT = 0.45;
/**
 * Night ambient floor (sky glow + airglow + un-modelled bounce), in the same
 * irradiance units as the lights. Without it everything outside the headlight
 * cone crushes to black and the hills have no silhouette; the target is a
 * ridgeline that separates from the sky by ~10% luminance.
 *
 * Cut ~3.5x for pass 03, and cut a further 1.7x here. The night frame's exposure
 * is pinned to the 4.2 ceiling, so unlike every other lighting change in this
 * file a cut to the night fill lands one-for-one on the image instead of being
 * eaten by the solve — which is exactly why it is the right lever and the moon
 * key was the wrong one. 0.009 + 0.014 puts the total night ambient at 0.018
 * against 0.50 at clear noon, i.e. 3.6% or about 4.8 stops down.
 *
 * Pass 09 measured the over-swing: 59% of the night frame below 5/255, median
 * 2/255 — the road *outside* the beam is unreadable, which is a playability
 * defect, not a mood. One bounded step back up (0.009 -> 0.012, moon term
 * 0.014 -> 0.019): with the pass-09 moon (56% lit, 30 deg up) total night
 * ambient goes 0.017 -> 0.023, i.e. +35%, still 26% below the pass-03 level
 * that read as "a dimmed day". Lands one-for-one on the image (exposure is
 * pinned), so the median roughly follows and the beam does not move.
 */
const NIGHT_FILL = 0.012;
/** Extra ambient the moon itself adds when it is up and full. */
const NIGHT_FILL_MOON = 0.019;
/**
 * Chromaticity of the night fill, normalised to unit luminance so the constants
 * above *are* the irradiance being added. Deep scotopic blue: the Purkinje shift
 * moves perceived hue towards blue and collapses saturation everywhere else, and
 * a night frame reads as night largely because nothing else in it has a hue.
 */
const NIGHT_BLUE = [0.62, 0.99, 2.23] as const;

// ── module scratch ──────────────────────────────────────────────────────────
const _sunDir = new THREE.Vector3(0, 1, 0);
const _moonDir = new THREE.Vector3(0, -1, 0);
const _lightDir = new THREE.Vector3(0, 1, 0);
const _col = new THREE.Color();
const _col2 = new THREE.Color();
const _rgb = [0, 0, 0];
const _ext = [0, 0, 0];
const _skyHi = [0, 0, 0];
const _skyZen = [0, 0, 0];
const _skyHor = [0, 0, 0];
const _mat4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _axis = new THREE.Vector3();
const _surf = createSurfaceSample();
/** Diffuse bounce albedo per SurfaceType, indexed by the enum. */
const GROUND_ALBEDO: ReadonlyArray<readonly [number, number, number]> = [
  [0.055, 0.056, 0.058], // Asphalt — near-neutral, dark
  [0.150, 0.108, 0.072], // Dirt
  [0.088, 0.125, 0.052], // Grass — the green that should show in wheel arches
  [0.135, 0.126, 0.110], // Gravel
  [0.235, 0.205, 0.150], // Sand
  [0.040, 0.052, 0.062], // Water
  [0.240, 0.235, 0.230], // Kerb
];
/**
 * Diffuse albedo of open MEDITERRANEAN sea water, for the `seaMix` venue dial.
 *
 * Deliberately NOT the GROUND_ALBEDO Water entry above: that is the bounce off
 * the surface under the wheels (deep, near-neutral). What `seaMix` feeds is the
 * sky integral's entire lower hemisphere — the ground disc below the horizon and
 * therefore the bottom half of the IBL — and a harbour seen as a hemisphere is
 * sunlit shallow water plus its own sky reflection, which reads azure: blue
 * dominant, green carrying, red starved. Slightly brighter than deep water so
 * facades over the basin pick up a visible blue-green bounce rather than a
 * darker grey one.
 */
const SEA_ALBEDO: readonly [number, number, number] = [0.030, 0.080, 0.105];

/**
 * CIE Planckian locus (Kim et al. cubic in 1/T) → xyY → linear sRGB, then
 * normalised so the brightest channel is 1. Gives an honest colour-temperature
 * ramp instead of a hand-picked orange.
 */
function blackbody(kelvin: number, out: THREE.Color): THREE.Color {
  const T = clamp(kelvin, 1667, 25000);
  const t2 = T * T;
  const t3 = t2 * T;
  const x =
    T <= 4000
      ? -0.2661239e9 / t3 - 0.2343589e6 / t2 + 0.8776956e3 / T + 0.17991
      : -3.0258469e9 / t3 + 2.1070379e6 / t2 + 0.2226347e3 / T + 0.24039;
  const x2 = x * x;
  const x3 = x2 * x;
  const y =
    T <= 2222
      ? -1.1063814 * x3 - 1.3481102 * x2 + 2.18555832 * x - 0.20219683
      : T <= 4000
        ? -0.9549476 * x3 - 1.37418593 * x2 + 2.09137015 * x - 0.16748867
        : 3.081758 * x3 - 5.8733867 * x2 + 3.75112997 * x - 0.37001483;
  // xyY -> XYZ at Y = 1, then the sRGB primaries matrix (Y terms collapse).
  const X = x / y;
  const Z = (1 - x - y) / y;
  let r = 3.2404542 * X - 1.5371385 - 0.4985314 * Z;
  let g = -0.969266 * X + 1.8760108 + 0.041556 * Z;
  let b = 0.0556434 * X - 0.2040259 + 1.0572252 * Z;
  r = Math.max(0, r);
  g = Math.max(0, g);
  b = Math.max(0, b);
  const m = Math.max(r, g, b) || 1;
  out.setRGB(r / m, g / m, b / m);
  return out;
}

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// ═══════════════════════════════════════════════════════════════════════════
//  FLOODLIGHTING — how a night circuit is actually lit
// ═══════════════════════════════════════════════════════════════════════════
//
// ── THE SEAM ───────────────────────────────────────────────────────────────
//
// `Props` builds the mast rigs and publishes one record per rig on
// `props.floodlights`; `Environment` owns the shading. That is the same
// division the file already uses twice — Props publishes barrier segments and
// physics owns the response, Traffic publishes car footprints and physics owns
// the response — and it is here for the same reason: the subsystem that knows
// WHERE the things are should not also have to know how light works, and the
// subsystem that owns every light in the scene should not have to know how a
// lighting mast is modelled.
//
// The binding is STRUCTURAL, exactly like the barrier one: `FloodMast` is
// declared in both files rather than imported across the world→render edge, and
// a build whose Props does not publish the field simply gets no floodlights.
//
// ── WHY NOT REAL LIGHTS ────────────────────────────────────────────────────
//
// Because there is no version of this that works. A 5 km circuit lit to a
// standard a broadcast camera would accept needs a mast about every 50 m, i.e.
// ~95 rigs; the existing street-lighting section in `Props.ts` already
// concluded that "14 point lights would cost more than the rest of the scene",
// and it was right — three adds a per-light loop iteration to EVERY lit
// fragment of every material, and the program is recompiled per light count.
//
// The obvious dodge — keep the K nearest masts as real lights — is worse than
// it looks. Selection is per FRAME and by camera distance, while shading is per
// FRAGMENT: the road 300 m ahead is exactly where a night frame's drama lives,
// and it would be unlit because its masts were not in the K nearest to the
// camera. You would be lighting a bubble around the car and calling it a
// stadium.
//
// ── WHAT THIS DOES INSTEAD: A BAKED IRRADIANCE MAP ─────────────────────────
//
// A floodlit circuit is, by design, lit UNIFORMLY and from a fixed
// installation. Nothing about the lighting moves — not the masts, not the aim,
// not the output. So it is baked once at boot into a single top-down texture
// over the circuit's own bounding box, and every patched material takes ONE
// texture fetch to find out how much light reaches it. There is no light count,
// no selection, no popping, no per-frame cost, and the far end of the back
// straight is lit exactly as correctly as the tarmac under the wheels.
//
// The four channels are chosen so that one fetch is enough to shade properly
// rather than to tint:
//
//   R  irradiance, 0…1, normalised by FLOOD_IRR_REF
//   G  the ROAD SURFACE HEIGHT under this texel, normalised over the circuit's
//      elevation range. Without it there is no way to tell a car on the tarmac
//      from a hillside 200 m above the same XZ, and the hillside would light up
//      like a grandstand. With it the shader has a local datum and can fade the
//      light out above the mast heads and below the road.
//   BA the ROAD'S ACROSS AXIS at this texel, signed, packed into ±1. The shader
//      rebuilds a PAIR of luminaire directions symmetric about it, so a surface
//      gets a real N·L and a real specular lobe FROM EACH SIDE.
//
// BA used to hold the weighted mean direction to the mast heads, and that is
// the one thing in this design that was structurally wrong. Masts alternate
// sides, so the mean cancels laterally and comes back pointing straight up: the
// whole installation collapsed into a single +Y term. Measured on the shipped
// night frame, the car's upward-facing rear deck read L=96.8 while the SAME red
// paint on its vertical rear face read 10.8 and its left flank 12.8 — a factor
// of 118 in linear light, under 840 projectors on masts standing 21 m up and
// 12 m out on BOTH sides. A frame where nothing vertical is lit is not a
// floodlit circuit, it is a bright road.
//
// A symmetric pair is the smallest model that can be right about this, and it
// costs one extra dot product and one extra pow: a left flank is keyed by the
// left rigs and rim-lit by the right ones, an up-facing panel gets the same
// total it always did, and the car finally has two highlight lobes rolling
// along its shoulder line as it passes a mast.
//
// The remaining honest limitation: the pair is reconstructed at a FIXED lateral
// offset and mast height rather than from the nearest real rig, so the
// highlights track the road rather than individual masts.

/**
 * One lighting mast, as published by `Props` on `props.floodlights`.
 *
 * Declared here as well as in `Props.ts`, deliberately — see the seam note
 * above. All positions are world metres.
 */
export interface FloodMast {
  /** The luminaire cluster's position: top of the mast, on the verge. */
  headX: number;
  headY: number;
  headZ: number;
  /** The point on the carriageway the cluster is aimed at. */
  aimX: number;
  aimZ: number;
  /** Road surface height at the aim point — the local datum for this pool. */
  roadY: number;
  /** Half-length of the lit pool ALONG the road, metres. */
  reach: number;
  /** Half-width of the lit pool ACROSS the road, metres. */
  spread: number;
  /** Unit tangent of the road at the aim point (XZ), for the pool's long axis. */
  tanX: number;
  tanZ: number;
  /** Relative output. 1.0 is a standard rig. */
  power: number;
}

/** Texels per side of the baked map, by quality tier. */
const FLOOD_MAP_RES: Record<string, number> = { low: 256, medium: 512, high: 1024, ultra: 1024 };
/**
 * Irradiance that maps to 1.0 in the map's red channel.
 *
 * SOLVED AGAINST THE RIPPLE, not picked. The pools are much longer than the
 * mast spacing on purpose (`reach` is 1.8× the spacing in `Props.buildFloodlights`)
 * so that the sum along the road is flat: with a `1 − d²` falloff, a texel under
 * a mast accumulates 1 + 2·(1 − (48/86)²) = 2.378 and a texel exactly between two
 * masts accumulates 2·(1 − (24/86)²) + 2·(1 − (72/86)²) = 2.442. That is a 2.6 %
 * longitudinal ripple. The obvious parameters — a pool the length of the spacing,
 * with a squared falloff — give 1.00 against 0.50, i.e. the road banded light and
 * dark every 24 m for the whole lap, which is the single most obvious way this
 * trick can give itself away.
 *
 * 2.5 is therefore the peak of that sum, so a lit carriageway normalises to ~0.95
 * and the channel has a little headroom where three rigs genuinely overlap.
 */
const FLOOD_IRR_REF = 2.5;
/**
 * Lateral offset of the reconstructed luminaire pair from the road centreline,
 * metres. Taken from the rigs Props builds: the masts stand ~12 m out.
 * Together with the mast height this is what sets how far apart the two
 * highlight lobes sit and how strongly a vertical panel separates from a
 * horizontal one.
 */
const FLOOD_LAT_SPAN = 13;
/** Margin around the mast bounding box the map covers, metres. */
const FLOOD_MARGIN = 110;
/**
 * Peak irradiance the shader applies, in the same relative units as the sun
 * (`SUN_PEAK` 5.9 at noon, `MOON_PEAK` 0.115).
 *
 * 1.35 is solved, not chosen by eye. A broadcast-grade circuit installation
 * runs about 1500–2000 lux on the racing surface. The sun at this model's local
 * noon is ~100 000 lux and lands at 5.9 here, so 1750 lux is 5.9 · 0.0175 =
 * 0.103 — which would be correct and would also be pointless, because the whole
 * frame is then exposed by `targetExposure` against an ambient 25× smaller
 * still and the tone curve pulls it straight back up. The number that actually
 * matters is the RATIO to the night ambient (0.023): at 1.35 the lit road sits
 * ~59× above the unlit surround before the tone curve, which is about 5.9
 * stops, and that is what a floodlit circuit looks like from the outside — a
 * bright ribbon in a black landscape. Below ~0.6 the road stops reading as lit;
 * above ~2.2 the tarmac clips before the tone curve gets to it.
 */
const FLOOD_PEAK = 1.35;
/** Metal-halide white, ~5600 K, normalised to unit luminance. */
const FLOOD_TINT: readonly [number, number, number] = [0.98, 1.0, 1.06];
/** Specular strength of the flood term. Deliberately small; see the shader. */
// 0.40 -> 0.72. The review measured ZERO specular highlights anywhere on the
// car under 840 projectors. Half of that was the single vertical light
// direction (see the BA block above); the other half is that the lobe was too
// weak to survive the tone curve once it was pointed at the right place. With
// two lobes the peak energy is split between them, so this is roughly a
// unity-preserving raise plus a real increase.
const FLOOD_SPEC = 0.72;
/**
 * Strength of the anisotropic specular streak the tunnel road carries under
 * each fixture (hdFloodTune.z; 0 everywhere but the always-on venue).
 *
 * The reference look — Monaco's own tunnel in any broadcast frame, and the
 * round-2 finding asking for it by name — is a long thin smear of every ceiling
 * lamp down the polished asphalt, which the roughness-gated Blinn pair above
 * can never produce: tunnel tarmac sits at ~0.9 roughness, two full stops past
 * the 0.55 gloss gate, and an isotropic lobe would be a dot rather than a
 * streak anyway. The streak term is a separate elongated lobe (tangent
 * component of the half-vector collapsed, so the highlight stretches ALONG the
 * bore), weighted by the same baked irradiance as the diffuse wash so it
 * localises under the bright pools and dies in the cadence gaps.
 */
// 0.5 -> 0.8 (wave 4, measured twice): the lobe is multiplied by the tint
// that now carries TUNNEL_LEVEL, so 0.5 fell below visibility — but 1.5,
// tried first, lifted the WHOLE carriageway ~45 display codes and flattened
// the pool cadence right back out, because the lobe is direction-based and
// covers the full road width at grazing view. 0.8 keeps the grazing
// elongation under the pools without re-veiling the gaps. Only the always-on
// venue compiles a non-zero hdFloodTune.z, so nothing else moves.
const FLOOD_STREAK = 0.8;
/**
 * Fraction of the NON-EMISSIVE light a surface inside the bore loses to the
 * bore itself (hdFloodTune.w; 0 everywhere but the always-on venue).
 *
 * THE ROUND-3 TUNNEL FINDING, ROOT-CAUSED IN PIXELS: the bake has a real 2:1
 * pool/gap cadence (measured 0.70..1.24 on the CPU copy, 12 m period) and the
 * probe frame still showed one flat tan wash — because the renderer has no
 * global illumination, so the sky hemisphere, the IBL dome and the sun-key
 * ambient all shine straight through 5 m of rock onto the carriageway. The
 * ambient base was ~6x the flood modulation, and 2:1 on top of that is a 15 %
 * ripple the tone curve flattens to nothing. No amount of lamp tuning can fix
 * a bore that is not dark.
 *
 * So the baked irradiance mask — which on this venue exists ONLY along the
 * bore — doubles as the occlusion the geometry cannot provide: where the lamp
 * chain says "you are in the tunnel", the patch scales everything already in
 * `outgoingLight` except the material's own emission (a tail lamp must not go
 * out in a tunnel) down to 15 %, then adds the flood term on top. The mask
 * follows the bake's spatial falloff, so the suppression fades out through the
 * portals over the same metres the lamp wash does, and the exterior seen
 * THROUGH a portal keeps its full daylight — which, at the bore-adapted
 * exposure, is what makes the exit mouth read as the white blaze the reference
 * footage shows. Identically 0 (an exact IEEE identity in the shader) on every
 * incumbent and on the floodlit stadium venue.
 */
const BORE_SKY_OCC = 0.85;
/**
 * The tunnel installation's output relative to the stadium's FLOOD_PEAK
 * (always-on venue only; every other venue multiplies by exactly 1).
 *
 * FLOOD_PEAK was solved as a RATIO against the night ambient (0.023): a
 * floodlit circuit must sit ~6 stops above a black landscape. A tunnel burns
 * in DAYLIGHT, and at 1.35 its pools rendered at the same linear luminance as
 * the sunlit street outside the portal — which is why no exposure could make
 * the bore read dark AND the exit blaze: the two ends of the contrast the
 * whole shot is about were the same number. Physically, tunnel interior
 * lighting is ~1000-2000 lux against tens of thousands outside; 0.32 puts the
 * pools ~1.7 stops under the exterior, the bore-adapted exposure opens onto
 * them, and the portal finally clips through the knee. Applied to the SHADER
 * tint and to the METERED floodHere in the same expression, so the solve and
 * the image cannot disagree.
 */
const TUNNEL_LEVEL = 0.32;

/**
 * The uniform block, shared by every patched material.
 *
 * One record, `Object.assign`ed into each shader's uniforms exactly as
 * `atmosphereUniforms` is, so a single write per frame reaches every material
 * in the scene. `hdFloodRect` is (originX, originZ, 1/sizeMetres, 0) and
 * `hdFloodY` is (yMin, ySpan, mastHeight, topFade).
 */
const FLOOD_EMPTY = new THREE.DataTexture(new Uint8Array([0, 0, 128, 128]), 1, 1);
FLOOD_EMPTY.colorSpace = THREE.NoColorSpace;
FLOOD_EMPTY.needsUpdate = true;

const floodUniforms: Record<string, THREE.IUniform> = {
  // A real 1×1 texture, not null. three binds its own `emptyTexture` for a null
  // sampler, and that texture has no image data — which on some drivers logs
  // "texture marked for update but no image data found" once per material per
  // frame. Zero irradiance and a neutral direction is also the correct value
  // for a circuit with no installation, so nothing has to special-case it.
  hdFloodMap: { value: FLOOD_EMPTY },
  hdFloodRect: { value: new THREE.Vector4(0, 0, 1, 0) },
  hdFloodY: { value: new THREE.Vector4(0, 1, 17, 16) },
  hdFloodTint: { value: new THREE.Vector3(0, 0, 0) },
  // (lateral span, specular strength, streak strength, unused). Was a Vector2;
  // z carries FLOOD_STREAK on the always-on venue and stays 0 everywhere else,
  // so the streak branch compiles into the flood variant but never executes on
  // a stadium circuit.
  hdFloodTune: { value: new THREE.Vector4(FLOOD_LAT_SPAN, FLOOD_SPEC, 0, 0) },
  // The CAMERA's own in-bore adaptation state, 0 = fully outside the bore,
  // 1 = fully inside (always-on venue only; held at exactly 1 everywhere
  // else, which makes every use below an exact identity). See the write in
  // updateLights and the USER-REPORT block above hdFloodlight's return for
  // why the term exists at all.
  hdBoreView: { value: 1 },
};

/**
 * The fragment-side block.
 *
 * GLSL TRAPS OBSERVED (HANDOFF §6.6): no `sample`, `input`, `output`, `filter`,
 * `patch` or `half` as identifiers, and the `#ifndef` guard is here because two
 * subsystems must be able to include the same uniform block without redeclaring
 * it. `texture2D` and `varying` are three's own spelling — it aliases both for
 * GLSL3 — and `cameraPosition`, `viewMatrix` and `inverseTransformDirection`
 * are all provided by three in the fragment stage for every lit material.
 */
const GLSL_FLOOD_PARS = /* glsl */ `
#ifndef HD_FLOOD_PARS
#define HD_FLOOD_PARS
uniform sampler2D hdFloodMap;
uniform vec4 hdFloodRect;
uniform vec4 hdFloodY;
uniform vec3 hdFloodTint;
uniform vec4 hdFloodTune;
uniform float hdBoreView;
varying vec3 vHdFloodW;
// In-bore occlusion of the shaded fragment, written by the flood injection at
// opaque_fragment and read by aerialApply at tonemapping_fragment (Sky.ts,
// same fragment shader, later in main — the flood pars land before the aerial
// pars because both patches append at the same fog_pars anchor and the flood
// replace runs second). 0 everywhere the flood term is not present or not in
// a bore, so every consumer degrades to an exact identity.
float hdBoreOccG = 0.0;

vec3 hdFloodlight(vec3 albedo, vec3 nrmW, float rough, out float hdBoreOcc) {
  hdBoreOcc = 0.0;
  vec2 fuv = (vHdFloodW.xz - hdFloodRect.xy) * hdFloodRect.z;
  if (fuv.x < 0.0 || fuv.x > 1.0 || fuv.y < 0.0 || fuv.y > 1.0) return vec3(0.0);
  vec4 fl = texture2D(hdFloodMap, fuv);
  float e = fl.x;
  if (e < 0.004) return vec3(0.0);
  // Local datum: the road surface under this texel, so height is measured from
  // the tarmac and not from sea level.
  float dh = vHdFloodW.y - (hdFloodY.x + fl.y * hdFloodY.y);
  // Nothing below the road is lit (it is under the road), and nothing above the
  // luminaires is lit either — that is what stops a hillside sharing an XZ with
  // the circuit from reading as a grandstand.
  e *= smoothstep(-8.0, -1.5, dh) * (1.0 - smoothstep(hdFloodY.z, hdFloodY.z + hdFloodY.w, dh));
  if (e < 0.004) return vec3(0.0);
  // In-bore sky occlusion (see BORE_SKY_OCC). The ramp saturates well below
  // the cadence's dark gaps (~0.5 of packed range), so the suppression is a
  // steady "you are under rock" state through the whole bore — the pool/gap
  // alternation is carried by the additive term below, not by this mask —
  // while the bake's own spatial falloff fades it out through the portals.
  // hdFloodTune.w is 0 everywhere but the always-on venue, making this line
  // an exact IEEE identity on every incumbent.
  //
  // hdBoreView (USER REPORT, measured at the entry portal): the occlusion
  // was solved against the BORE-ADAPTED exposure, but the same suppressed
  // fragments are also what an exterior camera sees THROUGH the mouth at
  // full daylight exposure — where they rendered as a featureless murk and
  // the tunnel read as blocked. When the camera is outside the bore the
  // suppression is relaxed ~a stop (0.85 -> ~0.66 net), fading back to the
  // calibrated value as the camera drives in and the adaptation solve takes
  // over. hdBoreView is 1 off the always-on venue: exact identity.
  hdBoreOcc = hdFloodTune.w * smoothstep(0.03, 0.20, e) * mix(0.88, 1.0, hdBoreView);
  // ── A PAIR OF LUMINAIRE LINES, NOT ONE MEAN DIRECTION ────────────────
  //
  // fl.zw is the road's ACROSS axis here (see the FLOOD MAP block). The rigs
  // stand hdFloodTune.x metres out on BOTH sides at hdFloodY.z above the road,
  // so the two directions are symmetric about the surface normal and a vertical
  // panel is keyed by the side it faces and rim-lit by the other. With a single
  // averaged direction that panel got nothing: the mean of two opposed masts is
  // straight up, and the measured penalty was 118x in linear light between an
  // up-facing and a side-facing panel of the same paint.
  vec2 ax = fl.zw * 2.0 - 1.0;
  float axl = length(ax);
  ax = axl > 1e-4 ? ax / axl : vec2(1.0, 0.0);
  float hUp = max(3.0, hdFloodY.z - dh);
  vec3 lA = normalize(vec3( ax.x * hdFloodTune.x, hUp,  ax.y * hdFloodTune.x));
  vec3 lB = normalize(vec3(-ax.x * hdFloodTune.x, hUp, -ax.y * hdFloodTune.x));
  float ndlA = dot(nrmW, lA);
  float ndlB = dot(nrmW, lB);
  // The mean of the pair, for every term below that used the old single lobe.
  float ndl = max(ndlA, ndlB);
  // WRAPPED diffuse, not clamped. A dense mast array is a large area source
  // spanning most of the upper hemisphere, so a surface turned 20 degrees away
  // from the mean direction is still lit by half the rigs. Clamped N.L would
  // put a hard terminator on every barrier and wall, which is exactly what a
  // stadium installation is designed not to do.
  //
  // 0.22, not the 0.4 this started at. The wrap constant is the fraction of the
  // light a surface edge-on to it still receives — 0.4/1.4 = 29 % — and at that
  // value nothing in the frame had a shaded side: barriers, kerbs, rocks and
  // the car's own flanks were all within a stop of each other and the image
  // read as a flat dome rather than as a lit scene. 0.22/1.22 = 18 % keeps the
  // area-source softness and gives every vertical face a form again.
  // Half from each side, so the TOTAL irradiance on an up-facing surface is
  // exactly what it was before this became a pair — the exposure solve meters
  // this term and must not move — while a vertical panel now separates.
  float wrapd = 0.5 * (clamp((ndlA + 0.22) * 0.8197, 0.0, 1.0)
                     + clamp((ndlB + 0.22) * 0.8197, 0.0, 1.0));
  vec3 vdir = normalize(cameraPosition - vHdFloodW);
  vec3 hA = normalize(lA + vdir);
  vec3 hB = normalize(lB + vdir);
  // ── the specular lobe, WIDTH FROM THE MATERIAL ────────────────────────
  //
  // A fixed exponent was wrong in both directions at once, and measurably so.
  // Dry tarmac viewed down the road is a grazing geometry — the eye is ~4°
  // above the surface and the rigs are ~40° up, so N·H lands near 0.58 — and a
  // tight lobe returns literally nothing there: 0.58^26 = 2e-6. Meanwhile the
  // car's paint, which is the one surface in the frame that SHOULD carry a
  // rolling highlight from a mast array, got the same narrow lobe as the grass.
  //
  // So the width comes from the material's own roughness (see the call site:
  // the STANDARD branch passes material.roughness, everything else passes a
  // matte 0.7 — and note that NO IDENTIFIER IN THIS COMMENT IS BACK-QUOTED,
  // because the whole block is a JS template literal and a backtick here ends
  // it mid-shader. HANDOFF section 6.6; it cost this pass a build.)
  //
  // The Blinn exponent is the standard 2/a^4 - 2, clamped so a mirror-smooth
  // material cannot produce a single-texel white spark, and the lobe carries a
  // bounded energy normalisation so a tighter highlight is also a brighter one
  // without going to infinity.
  //
  // The honest consequence, stated because it would otherwise read as a defect:
  // THE ROAD HAS ALMOST NO SPECULAR HERE, and that is correct. Dry asphalt
  // under floodlights is matte; the long mirror smears in night-race footage
  // are a WET surface. If rain is ever declared on a floodlit circuit, the road
  // material's own wetness lowers its roughness and this term will find them on
  // its own.
  // GLOSS GATE. Everything above about 0.55 roughness returns a lobe under a
  // thousandth of a display code, so the two pow() calls below are paid for by
  // the tarmac, the verge and the grass — which is nearly every fragment on
  // screen — to produce nothing. Measured: the pair cost Thornbury 1.9 ms/frame
  // without it and 0.5 ms with it, and no surface that can actually show a
  // highlight is above the cut. Spatially coherent, so the branch is close to
  // free on a tile GPU.
  float spec = 0.0;
  if (rough < 0.55) {
  float shin = clamp(2.0 / max(1e-4, rough * rough * rough * rough) - 2.0, 4.0, 220.0);
  float norm = min(3.0, (shin + 8.0) * 0.03);
  // TWO lobes. This is the term the review recorded as entirely absent ("zero
  // specular highlights anywhere on the car under 840 projectors"); with the
  // pair, a flank picks up a highlight from the rigs on its own side and the
  // shoulder line carries one from each as the car passes a mast.
  spec = norm * hdFloodTune.y * 0.5 * (
      pow(max(dot(nrmW, hA), 0.0), shin) * max(ndlA, 0.0)
    + pow(max(dot(nrmW, hB), 0.0), shin) * max(ndlB, 0.0));
  }
  // ── the tunnel streak (always-on venue only; hdFloodTune.z is 0 elsewhere,
  // so this branch is uniform-coherent and free on every other circuit) ────
  //
  // The gloss-gated pair above is correct for a stadium and useless for the
  // one surface the tunnel finding names: polished-but-matte asphalt viewed
  // down the bore, where every real luminaire drags a long thin smear along
  // the carriageway. That smear is anisotropic reflection — the surface's
  // micro-grooves run with the traffic, so the lobe is tight ACROSS the road
  // and enormous ALONG it. Model it the standard cheap way: collapse the
  // tangent component of the half-vector before the dot, which stretches the
  // highlight along the bore by construction. Weighted by the same baked
  // irradiance e as the diffuse term (NO back-quotes in this comment — it is
  // inside a JS template literal), so the streaks brighten under each
  // pool of the cadence and die in the gaps — per-fixture streaks, not a
  // painted stripe. The grazing factor keeps it out of top-down framings,
  // where a real streak geometrically cannot exist.
  vec3 specStreak = vec3(0.0);
  if (hdFloodTune.z > 0.0) {
    vec3 tanW = vec3(-ax.y, 0.0, ax.x);
    vec3 hS = normalize(lA + lB + 2.0 * vdir);
    hS -= tanW * dot(hS, tanW) * 0.96;
    hS = normalize(hS);
    float grz = 1.0 - max(dot(nrmW, vdir), 0.0);
    // MEASURED (pass-04 tunnel finding): at chase grazing the grz^2 factor is
    // ~1 across the whole floor and the pow(24) lobe after the tangent
    // collapse is broad, so this term read as a full-width tan veil — an
    // in-page A/B (hdFloodTune.z = 0) took the floor from (129,95,68) to
    // neutral grey and proved ~80 % of floor luminance was these lobes. Three
    // disciplines: (1) the smear is CONFINED TO THE POOL CADENCE PEAKS — a
    // real streak is the fixture's image, so it lives where e peaks and dies
    // in the gaps; (2) the lobe is twice as tight (pow 48, collapse 0.96) so
    // it is an elongated smear, not a wash; (3) its chroma is pulled 70 %
    // toward the tint's LUMINANCE, because a specular highlight of a warm
    // source on grey asphalt reads white-warm — full tint chroma on an
    // additive floor term is what painted the carriageway dirt-orange.
    float streak = hdFloodTune.z * pow(max(dot(nrmW, hS), 0.0), 48.0)
                 * grz * grz * max(ndl, 0.0)
                 * smoothstep(0.35, 0.80, e);
    float tintLum = dot(hdFloodTint, vec3(0.2126, 0.7152, 0.0722));
    specStreak = streak * mix(vec3(1.0), vec3(tintLum) / max(hdFloodTint, vec3(1e-3)), 0.70);
  }
  // USER REPORT ("no light pools on the visible interior road"): the pools
  // are calibrated against the bore-adapted exposure, ~1 stop open of the
  // exterior daylight metering — so seen THROUGH the mouth from outside they
  // sat under the tone curve's toe and the visible interior road carried no
  // legible wash at all. The exterior-view boost re-states the same pools at
  // the unadapted exposure (x1.9 with the camera fully outside), fading to
  // exactly 1 as the camera enters and the adaptation solve takes over.
  // hdBoreView is held at 1 off the always-on venue: exact identity there.
  // x4.2, measured twice: at x1.9 the visible interior road through the
  // mouth metered rgb(48,28,2) — warm but under the toe, reading as black —
  // and at x3.2 it reached ~rgb(70,34,2), legible but not yet the brightest
  // surface in the mouth, which the lamp-lit carriageway must be.
  return (albedo * wrapd + vec3(spec) + specStreak) * e * hdFloodTint
       * mix(4.2, 1.0, hdBoreView);
}
#endif
`;

/**
 * World position, into the varying the block above reads.
 *
 * `transformed` is in OBJECT space at this point in three's vertex shader, and
 * `project_vertex` applies `batchingMatrix` then `instanceMatrix` then
 * `modelViewMatrix` — so the same two matrices, in the same order, are what
 * turn it into world space here. Getting that order wrong would put every
 * instanced prop's light sample somewhere else in the world, which on a
 * uniformly lit circuit is a mistake that is almost invisible.
 */
const FLOOD_VERT_HOOK = /* glsl */ `
#include <fog_vertex>
{
  vec4 hdFloodP = vec4(transformed, 1.0);
  #ifdef USE_BATCHING
    hdFloodP = batchingMatrix * hdFloodP;
  #endif
  #ifdef USE_INSTANCING
    hdFloodP = instanceMatrix * hdFloodP;
  #endif
  vHdFloodW = (modelMatrix * hdFloodP).xyz;
}
`;

const floodPatched = new WeakSet<THREE.Material>();

/**
 * Inject the floodlight term into a lit material.
 *
 * Hooked at `#include <opaque_fragment>` rather than at `tonemapping_fragment`,
 * ON PURPOSE: the term is added to `outgoingLight`, i.e. BEFORE the aerial
 * perspective term the Sky patch applies and before tone mapping. Floodlit road
 * a kilometre away has to haze into the night sky like everything else; adding
 * it after `aerialApply` would give the far end of the circuit a hard, unhazed
 * ribbon that nothing else in the frame has.
 *
 * Returns false if the shader lacks the hooks, so nothing is half-patched.
 */
function patchFloodlight(material: THREE.Material): boolean {
  if (floodPatched.has(material)) return true;
  const anyMat = material as unknown as {
    onBeforeCompile: (s: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => void;
    customProgramCacheKey?: () => string;
    userData?: Record<string, unknown>;
  };
  if (anyMat.userData && anyMat.userData.noFloodlight) return false;
  floodPatched.add(material);
  const prev = anyMat.onBeforeCompile;
  const prevKey = anyMat.customProgramCacheKey;
  anyMat.onBeforeCompile = (shader, renderer) => {
    if (prev) prev.call(material, shader, renderer);
    if (
      shader.fragmentShader.indexOf('#include <opaque_fragment>') < 0 ||
      shader.fragmentShader.indexOf('#include <fog_pars_fragment>') < 0 ||
      shader.vertexShader.indexOf('#include <fog_pars_vertex>') < 0 ||
      shader.vertexShader.indexOf('#include <fog_vertex>') < 0
    ) {
      return;
    }
    Object.assign(shader.uniforms, floodUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <fog_pars_vertex>', '#include <fog_pars_vertex>\nvarying vec3 vHdFloodW;')
      .replace('#include <fog_vertex>', FLOOD_VERT_HOOK);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <fog_pars_fragment>', '#include <fog_pars_fragment>\n' + GLSL_FLOOD_PARS)
      .replace(
        '#include <opaque_fragment>',
        // `material.roughness` exists only in the meshphysical shader, which
        // three uses for BOTH MeshStandardMaterial and MeshPhysicalMaterial and
        // marks with `#define STANDARD`. Lambert, Phong and Toon have no
        // roughness at all, so they take a matte constant — which is the right
        // answer for what this world draws with them anyway.
        // The bore-occlusion out-param scales everything already accumulated
        // in outgoingLight EXCEPT the material's own emission — a tail lamp
        // must not dim inside the tunnel — before the flood term is added.
        // `totalEmissiveRadiance` is in scope in every lit material three
        // ships (and only lit materials are patched; see registerMaterial).
        // Off the always-on venue hdBoreOcc is identically 0 and the mix is
        // an exact identity.
        '{\n' +
        '  float hdBoreOcc;\n' +
        '#ifdef STANDARD\n' +
        '  vec3 hdFloodL = hdFloodlight(diffuseColor.rgb, ' +
          'inverseTransformDirection(normal, viewMatrix), material.roughness, hdBoreOcc);\n' +
        '#else\n' +
        '  vec3 hdFloodL = hdFloodlight(diffuseColor.rgb, ' +
          'inverseTransformDirection(normal, viewMatrix), 0.7, hdBoreOcc);\n' +
        '#endif\n' +
        '  outgoingLight = mix(outgoingLight, totalEmissiveRadiance, hdBoreOcc) + hdFloodL;\n' +
        '  hdBoreOccG = hdBoreOcc;\n' +
        '}\n#include <opaque_fragment>',
      );
  };
  anyMat.customProgramCacheKey = () => (prevKey ? prevKey.call(material) : '') + '|flood';
  material.needsUpdate = true;
  return true;
}

export class Environment implements IEnvironment {
  readonly object = new THREE.Group();

  readonly state: EnvironmentState = {
    timeOfDay: 16.5,
    cloudCover: 0.35,
    rain: 0,
    fogDensity: 0.32,
    windSpeed: 4,
    windDirection: 0.6,
    sunDirection: new THREE.Vector3(0.4, 0.5, 0.3).normalize(),
    sunColor: new THREE.Color(1, 0.93, 0.82),
    sunIntensity: 3,
    skyColor: new THREE.Color(0.45, 0.6, 0.9),
    groundColor: new THREE.Color(0.3, 0.28, 0.24),
    daylight: 1,
    exposure: 1,
  };

  envMap: THREE.Texture | null = null;

  // ── public knobs (not part of IEnvironment; safe for other agents to read) ─
  /** Accumulated surface wetness 0..1 — puddles, spray, grip. */
  wetness = 0;
  /** Hours of game time per real second. 0 = frozen (default, for repeatable shots). */
  timeSpeed = 0;
  /** Site latitude, degrees north. Drives the solar arc's shape. */
  latitude = 36.5;
  /**
   * Day of year 1..365.
   *
   * This is a *dramaturgical* setting, not a decorative one. The value was 300
   * (late October), which at latitude 36.5 puts sunset at 17.03 h — so every
   * scripted "golden hour" frame at 17.6 h was shot 6.6 degrees *below* the
   * horizon. That is why the money shot measured 75/90/109 RGB, blue-dominant:
   * the sun term was multiplied by `above` = 0 and the cool sky ambient was the
   * only light in the scene. There were no long shadows because there was no sun.
   *
   * 84 (late March, near the equinox, equation of time -6.6 min) puts solar noon
   * at 12.11 h, sunrise at 6.05 h and sunset at 18.17 h. Against the capture
   * script that gives: dawn vista 6.4 h -> +4.2 deg, golden hour 17.6 h ->
   * +6.9 deg, hero detail 17.2 h -> +11.7 deg, noon 12.4 h -> +54.5 deg, night
   * 21.9 h -> -41 deg. Changing this moves every lighting condition in the game,
   * so re-check those five before touching it.
   */
  dayOfYear = 84;
  /** Phase offset in days into the 29.53-day synodic month. */
  moonAge = 12.5;

  // ── internals ─────────────────────────────────────────────────────────────
  private sky: Sky;
  private csm: CascadedShadows;
  private model = new SkyModel();
  private hemi: THREE.HemisphereLight;
  private bounce: THREE.DirectionalLight;
  private fog: THREE.FogExp2;

  private pmrem: THREE.PMREMGenerator;
  private cubeRT: THREE.WebGLCubeRenderTarget;
  private cubeCam: THREE.CubeCamera;
  private pmremRT: THREE.WebGLRenderTarget | null = null;

  private targetCover = 0.35;
  private targetRain = 0;
  private cloudDrift = new THREE.Vector2();
  private cirrusDrift = new THREE.Vector2();
  private windPhase = 0;

  private dirty = true;
  private modelFrame = 0;
  private envTimer = 0;
  private envDrift = 1e9;
  private lastEnvSun = -2;
  private lastEnvCover = -1;
  private lastEnvRain = -1;
  private patchSweeps = 0;
  /** `ctx.frame` the last sweep ran on — the per-frame gate's rate limiter. */
  private sweepFrame = -1;
  /**
   * Every material the sweep has already inspected, patched or not. Checked
   * first thing in `registerMaterial`, so the steady-state cost of a sweep is
   * one WeakSet lookup per scene node.
   */
  private seenMats = new WeakSet<THREE.Material>();
  private censusDone = false;
  private lateWarnings = 0;
  private sinAlt = 0;
  private moonSinAlt = 0;
  private moonIllum = 0;
  /** True when the sun (not the moon) is the key. Written by `updateLights`. */
  private useSunKey = true;
  private groundAlbedo = new THREE.Color().setRGB(0.105, 0.115, 0.082);
  /**
   * Albedo of the *landscape*, as opposed to the surface under the wheels. Drives
   * the sky integral's lower hemisphere and therefore the bottom half of the IBL.
   */
  private landAlbedo = new THREE.Color().setRGB(0.115, 0.112, 0.070);
  /** Smoothed ambient irradiance estimate, fed to the exposure solve. */
  private ambientIrr = 0.5;
  /**
   * World Y the haze density profile is referenced to — tracked to the ground
   * under the camera so ridges above the local valley floor punch through the
   * mist instead of every altitude holding the same density.
   */
  private fogRefY = 0;
  private fogRefInit = false;

  // ── floodlighting ─────────────────────────────────────────────────────────
  /**
   * Does the SELECTED circuit run under lights? Read once, in the constructor,
   * from the circuit registry.
   *
   * It has to be constant for the session and it has to be known before
   * anything compiles, because it decides whether `|flood` is on every
   * material's program cache key. A circuit cannot be changed without a page
   * reload (the world is built around the road corridor), so "read it once at
   * construction" is not a shortcut — it is the same lifetime the road has.
   */
  private floodlit = false;
  /**
   * The circuit's own declared look, captured at construction. See the block in
   * the constructor and `restoreVenueConditions`.
   */
  private venueConditions = { timeOfDay: 12, cloudCover: 0.35, rain: 0, floodlit: false };
  /**
   * The venue's artificial lighting runs in DAYLIGHT — tunnel luminaires, not
   * stadium masts. Session-fixed for exactly the same reason `floodlit` is: it
   * participates in the compile decision (`floodlit || floodAlways` is what
   * puts `|flood` on every lit material's program cache key), and a cache-key
   * input that changed at runtime would recompile the world.
   */
  private floodAlways = false;
  /**
   * The tint the flood term shades with. Metal-halide white on a floodlit
   * circuit; re-solved to warm sodium (~3000 K, via the same `blackbody` the
   * sun uses) when `floodAlways`, because the emitters are then a tunnel's
   * luminaire chain and a golden-hour bore lit 5600 K-white would read as a
   * hole in the venue's colour script. Normalised to unit luminance exactly
   * like FLOOD_TINT, so FLOOD_PEAK keeps its calibrated meaning.
   */
  private floodTintRGB: readonly [number, number, number] = FLOOD_TINT;
  // ── the optional Mediterranean venue dials ────────────────────────────────
  // All four default to a provably inert value and are written once, in the
  // constructor, from OPTIONAL CircuitConditions fields that none of the four
  // incumbent circuits declare — `?? 0` and `=== true` are what make "absent"
  // and "off" the same code path, bit for bit.
  /** Radians added to the solar/lunar azimuth AND the celestial pole. */
  private northOffset = 0;
  /** 0..1 marine haze, decoupled from cloud cover. */
  private hazeBoost = 0;
  /**
   * `getCircuitVenue().street === true`, latched at construction (contract
   * seam 5). Session-fixed like `floodlit`, because it feeds session-fixed
   * decisions: the sky's band-softening uniform and the golden-hour punch
   * below. False on all four incumbents, and every use multiplies or gates by
   * it in an exact-identity way.
   */
  private streetVenue = false;
  /**
   * 0..1 — how much "golden-hour hero" this frame is: street venue x low sun x
   * daylight x clear sky. Written by `updateLights` every frame; exactly 0 on
   * every non-street venue, at noon, at night and under overcast.
   *
   * PUBLIC ON PURPOSE: PostFX (same subsystem owner) reads it to drive a
   * display-referred black-point restore that counters the marine haze's
   * additive veil — the "milky, lifted-black hero" finding. Not on
   * IEnvironment (frozen contract); PostFX reads it duck-typed.
   */
  goldenPunch = 0;
  /** 0..1 blend of the sky model's ground albedo toward SEA_ALBEDO. */
  private seaMix = 0;
  private floodTex: THREE.DataTexture | null = null;
  private floodBaked = false;
  /** CPU copy of the red channel, for metering — see `floodIrradianceAt`. */
  private floodIrr: Uint8Array | null = null;
  private floodRes = 0;
  private floodOriginX = 0;
  private floodOriginZ = 0;
  private floodSize = 1;
  /** Irradiance under the camera this frame, in the same units as SUN_PEAK. */
  private floodHere = 0;
  /**
   * Smoothed camera in-bore state feeding `hdBoreView` (always-on venue only;
   * 1 everywhere else). Smoothed because the raw `floodHere` sample carries
   * the 12 m pool cadence, and an exterior-view boost that pulsed with every
   * pool the car drives under would strobe the whole bore.
   */
  private boreView = 1;
  /** dt of the current update(), for the boreView damp in updateLights. */
  private frameDt = 0;

  private patchVisitor: (o: THREE.Object3D) => void;
  /** The exact `renderer.compile` we installed, so dispose only removes its own. */
  private compileGate: THREE.WebGLRenderer['compile'] | null = null;
  private origCompile: THREE.WebGLRenderer['compile'] | null = null;
  /** The exact `scene.onBeforeRender` we installed, for the same reason. */
  private sceneGate: THREE.Object3D['onBeforeRender'] | null = null;
  private origSceneHook: THREE.Object3D['onBeforeRender'] | null = null;

  constructor(private ctx: GameContext) {
    // ── THE SELECTED CIRCUIT'S CONDITIONS, FIRST ─────────────────────────
    //
    // Before the sky, before the lights, before the IBL — because everything
    // downstream is solved from `state` at the bottom of this constructor and
    // main.ts then warms the shader cache with three real rendered frames. Set
    // the time of day later and the world is built, warmed and first-framed at
    // 16:30 and then jumps; set it here and there is nothing to jump from.
    //
    // `dirty` is left set, so the first `update()` snaps the eased weather
    // values rather than damping toward them over a second and a half.
    {
      const c = getCircuitConditions();
      this.state.timeOfDay = ((c.timeOfDay % 24) + 24) % 24;
      this.state.cloudCover = clamp(c.cloudCover, 0, 1);
      this.state.rain = clamp(c.rain, 0, 1);
      this.targetCover = this.state.cloudCover;
      this.targetRain = this.state.rain;
      // Wetness normally lags rain by ~25 s. A circuit that DECLARES rain is
      // already wet when the lights go out; starting dry and drifting wet over
      // the first half-minute of a race is a bug, not a simulation.
      this.wetness = clamp(c.rain * 1.15, 0, 1);
      this.floodlit = c.floodlit;
      // ── the optional Mediterranean fields ──────────────────────────────
      // Absent on every incumbent circuit and on LEGACY_CONDITIONS, so the
      // defaults must be — and are — exact no-ops: `az + 0`, `x + 0 * k` and
      // `lerp(a, b, 0)` are all bit-identical to the untouched expressions,
      // and `floodAlways` false leaves the compile decision to `floodlit`
      // alone, exactly as before these fields existed.
      this.northOffset = (c.sunAzimuthOffset ?? 0) * DEG;
      this.hazeBoost = clamp(c.hazeBoost ?? 0, 0, 1);
      this.seaMix = clamp(c.seaMix ?? 0, 0, 1);
      this.floodAlways = c.floodAlwaysOn === true;
      // Contract seam 5: street behaviour gates on the venue profile's
      // OPTIONAL `street` flag. Read defensively — the field is declared on
      // VenueProfile but this must be inert on any registry entry that
      // pre-dates it.
      this.streetVenue = (getCircuitVenue() as { street?: boolean }).street === true;
      // The sky's band-softening dial (see uSkySoftBands in Sky.ts): 1 on the
      // street venue, where the review measured hard horizontal cloud/cirrus
      // bands slicing through the low sun disc on the menu frame. 0 leaves
      // every incumbent's cloud maths bit-identical (each use is `x + 0 * k`
      // or `x * (1 - 0)`, both exact in IEEE).
      atmosphereUniforms.uSkySoftBands.value = this.streetVenue ? 1 : 0;
      if (this.floodAlways) {
        // Warm sodium for the tunnel luminaires — through the same Planckian
        // locus as the sun, then normalised to unit luminance so FLOOD_PEAK
        // means what it was solved to mean. Constructor-only; `_col` scratch.
        //
        // 3000 K -> 3300 K, measured off the pass-02 tunnel frame: grey asphalt
        // (albedo 0.055/0.056/0.058) under the 3000 K wash rendered 131/83/42 —
        // an r/b of 3.1, which is the chromaticity of packed DIRT, and the
        // materials critic read the whole carriageway as exactly that. The
        // warmth must come from the light (it does) but the light was so
        // starved in blue that the albedo's neutrality was unrecoverable.
        // 3300 K keeps the sodium identity while giving the road back enough
        // blue to read as tinted asphalt rather than re-albedoed clay; the
        // per-fixture pool cadence (see ensureFloodlights) does the rest by
        // letting the true grey surface show in the gaps between pools.
        //
        // 3300 K -> 3600 K (wave-6 streak fix): linear-light 3300 K is
        // R/B 4.65 — physically right for the CCT, but every additive floor
        // term inherits that chroma, and the compounded read stayed dirt-tan.
        // 3600 K is halogen-warm (R/B ~3.1 linear), the modern tunnel-lamp
        // norm; roadMaterial's HD_BORE chroma clamp is derived from the live
        // tint, so it self-neutralises against the cooler lamps.
        blackbody(3600, _col);
        const tl = lum(_col.r, _col.g, _col.b) || 1;
        this.floodTintRGB = [_col.r / tl, _col.g / tl, _col.b / tl];
        // Anisotropic specular streaking under the fixtures (see the streak
        // block in GLSL_FLOOD_PARS). Non-zero ONLY here: a stadium venue and
        // every incumbent keep z = 0 and the shader branch never runs.
        (floodUniforms.hdFloodTune.value as THREE.Vector4).z = FLOOD_STREAK;
        // In-bore sky occlusion (see BORE_SKY_OCC): also non-zero ONLY here.
        (floodUniforms.hdFloodTune.value as THREE.Vector4).w = BORE_SKY_OCC;
      }
      // Kept so the venue's authored look can be RESTORED after something has
      // overridden it. The capture harness overwrote `conditions` on all ten of
      // its stations, so the only nocturnal circuit in the game was reviewed at
      // 17.6 h golden hour with 104 unlit floodlight masts standing in a sunlit
      // field, and Marchbank was never once photographed at its own 11.4 h. Nine
      // of ten frames of the one genuinely distinctive venue in the project
      // showed something the venue is not. `restoreVenueConditions()` is how a
      // shot opts back into what the circuit actually ships as.
      this.venueConditions = {
        timeOfDay: this.state.timeOfDay,
        cloudCover: this.state.cloudCover,
        rain: this.state.rain,
        floodlit: c.floodlit,
      };
    }

    const q = skyQualityFor(ctx.quality.tier);
    this.model.viewSteps = Math.max(7, q.viewSteps - 2);
    this.model.sunSteps = q.sunSteps;

    this.sky = new Sky(q);
    this.object.add(this.sky.mesh);

    this.csm = new CascadedShadows(ctx);
    this.object.add(this.csm.group);

    // A hemisphere light alone reads flat, but as a *floor* under the IBL it
    // keeps deep shadow from going to pure black without a second bounce pass.
    this.hemi = new THREE.HemisphereLight(0x8fb4ff, 0x584a38, 0.18);
    this.object.add(this.hemi);

    // Ground bounce: a directional light aimed straight up, tinted by the
    // terrain albedo. Unlike the hemisphere term it produces specular response,
    // which is what makes wheel arches and foliage undersides read correctly.
    this.bounce = new THREE.DirectionalLight(0xffffff, 0.0);
    this.bounce.castShadow = false;
    this.bounce.position.set(0, -120, 0);
    this.bounce.target.position.set(0, 0, 0);
    this.object.add(this.bounce, this.bounce.target);

    ctx.scene.background = null;
    // Fallback only: patched materials ignore this (see the header block).
    this.fog = new THREE.FogExp2(0x9fb8d8, 0.0009);
    ctx.scene.fog = this.fog;

    // 128px is plenty for the *irradiance* end of the probe, but the top PMREM
    // mip is what a clearcoat or a chrome exhaust tip actually reflects, and at
    // 128px that is a blurred gradient — which is why metals in the review read
    // as untextured light grey. 256 on the tiers that can afford it. The cost is
    // 6 dome renders and one PMREM, and with `timeSpeed` at 0 (the default, and
    // what the capture harness uses) that happens once per time-of-day change,
    // not per frame; the cap is ~3 Hz even when time is running.
    const cubeRes = ctx.quality.tier === 'high' || ctx.quality.tier === 'ultra' ? 256 : 128;
    this.cubeRT = new THREE.WebGLCubeRenderTarget(cubeRes, {
      type: THREE.HalfFloatType,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.cubeCam = new THREE.CubeCamera(0.05, 8, this.cubeRT);
    this.pmrem = new THREE.PMREMGenerator(ctx.renderer);

    this.patchVisitor = (o: THREE.Object3D) => this.visit(o);
    // Both patch gates go in now, before a single other subsystem exists — see
    // the WHEN THE PATCH LANDS block at the top of this file. Installing them
    // here is what makes "the key is final before anything compiles" a property
    // of the class rather than of main.ts's call order.
    this.installCompileGate();
    this.installSceneGate();

    // Solve the whole environment once so frame 0 is already correct: main.ts
    // warms the shader cache before the first update() call.
    const cam = ctx.camera;
    cam.updateMatrixWorld();
    this.updateCamera(cam);
    this.evaluate(0);
    this.updateLights(cam);
    this.state.exposure = this.targetExposure();
    ctx.renderer.toneMappingExposure = this.state.exposure;
    // Fill the offscreen sky before anything can sample it: main.ts warms the
    // shader cache with a render before the first update() call.
    this.sky.renderOffscreen(ctx.renderer, cam);
    this.regenerateEnv();
  }

  // ────────────────────────────────────────────────────────────── public API

  setTimeOfDay(hours: number) {
    this.state.timeOfDay = ((hours % 24) + 24) % 24;
    this.dirty = true;
  }

  setWeather(cloudCover: number, rain: number) {
    this.targetCover = clamp(cloudCover, 0, 1);
    this.targetRain = clamp(rain, 0, 1);
    this.dirty = true;
  }

  /**
   * Flood irradiance at the camera, 0..1 of FLOOD_IRR_REF, already gated by the
   * night switch (or ungated, on a venue whose installation runs in daylight —
   * see `floodAlways`). Zero on a circuit with no installation at all.
   *
   * Public so Props can back its RETROREFLECTIVE gain off where the venue is
   * lit from above: sheeting returns a headlight beam to the driver's eye and
   * is the brightest thing in a dark rural frame, but under a mast array the
   * source is nowhere near the eye and the same x7 flare simply blows the sign
   * out. Not on IEnvironment (frozen contract) — read duck-typed.
   */
  floodIrradianceHere(): number {
    return this.floodHere;
  }

  /**
   * Put the time of day and the weather back to what the CIRCUIT declares.
   *
   * Not part of `IEnvironment` (that is the frozen contract), so it is reached
   * through a duck-typed probe by anything that wants it — today that is
   * `tools/capture.mjs`, whose stations previously overwrote `conditions` on
   * every one of the ten shots. `floodlit` is deliberately NOT restored: it is
   * fixed for the session because it decides whether the `|flood` shader
   * variant is compiled into every lit material, and toggling it at runtime
   * would recompile the world.
   */
  restoreVenueConditions(): { timeOfDay: number; cloudCover: number; rain: number } {
    const v = this.venueConditions;
    this.setTimeOfDay(v.timeOfDay);
    this.setWeather(v.cloudCover, v.rain);
    return { timeOfDay: v.timeOfDay, cloudCover: v.cloudCover, rain: v.rain };
  }

  /**
   * Patch a material for aerial perspective + cascaded shadows immediately.
   *
   * BOTH patches are applied here, in this order, in one tick — never one
   * without the other. `patchAerialPerspective` appends `|aerial` to the cache
   * key and `CascadedShadows.patchMaterial` appends `|csm<N>` on top of it, so a
   * material that saw only the first would compile a program under a key nothing
   * ever asks for again. Splitting them across two call sites (or two frames) is
   * how the audit's third program variant appeared.
   *
   * Idempotent and cheap: one WeakSet lookup for a material already seen, which
   * is what lets the per-frame gate call this for every node in the scene.
   */
  registerMaterial(material: THREE.Material) {
    if (this.seenMats.has(material)) return;
    this.seenMats.add(material);
    const m = material as unknown as Record<string, boolean>;
    if (m.isMeshStandardMaterial || m.isMeshPhysicalMaterial || m.isMeshLambertMaterial ||
        m.isMeshPhongMaterial || m.isMeshToonMaterial) {
      this.assertUncompiled(material);
      patchAerialPerspective(material);
      this.csm.patchMaterial(material);
      // THIRD PATCH, SAME TICK, and only on a venue with an installation —
      // floodlit (stadium masts, night) or floodAlways (tunnel luminaires,
      // daylight). Both are fixed for the session (see the fields), so
      // `|flood` is either on every lit material's cache key or on none of them — there is no state in which
      // two materials disagree about whether the block is compiled in, which is
      // what would cost a dead program variant. A circuit that does not run
      // under lights compiles exactly the shaders it compiled before this
      // existed.
      //
      // MeshBasicMaterial is excluded above and stays excluded: it has no
      // `normal` and no `reflectedLight`, so there is nothing for a light to do
      // to it. That is correct rather than a limitation — the unlit primitives
      // in this world are the power line and the additive light pools, and a
      // floodlight shining on a light pool is not a thing.
      if (this.floodlit || this.floodAlways) patchFloodlight(material);
    } else if (
      m.isMeshBasicMaterial ||
      // Unlit primitives were being skipped, and the one thing in this world
      // drawn with them is the power line — a 1 km catenary that came back as a
      // hard near-black stroke at full contrast across an 800 m haze, because
      // `scene.fog` (the only thing still reaching it) is a weak FogExp2 applied
      // *after* tone mapping. All four hooks the patch needs exist in
      // ShaderLib.basic / .points / .sprite, so they can take the real term.
      m.isLineBasicMaterial ||
      m.isLineDashedMaterial ||
      m.isPointsMaterial
    ) {
      this.assertUncompiled(material);
      patchAerialPerspective(material);
    }
  }

  // ────────────────────────────────────────────────────── floodlight bake

  /**
   * Bake the mast array into the irradiance map. Runs ONCE, the first time
   * `props.floodlights` is reachable and non-empty.
   *
   * It cannot run in the constructor: `Environment` is built before `Terrain`,
   * `RoadNetwork` and `Props` in main.ts, so at construction there are no masts
   * and no road to hang them on. It is called from the pre-render gate instead,
   * which fires at the top of every `renderer.render` — including main.ts's
   * three shader-warming frames — so the map is populated before any frame a
   * human or a capture harness could see. Until then `hdFloodMap` holds a 1×1
   * black texel and the term contributes exactly nothing, which is also the
   * permanent state on a circuit that is not floodlit.
   */
  private ensureFloodlights() {
    if (!(this.floodlit || this.floodAlways) || this.floodBaked) return;
    const props = (this.ctx as unknown as { props?: { floodlights?: FloodMast[] } }).props;
    const masts = props && props.floodlights;
    if (!masts || masts.length === 0) return;
    this.floodBaked = true;

    // ── extent ──────────────────────────────────────────────────────────
    // The circuit's own bounding box, not the playfield's. A 5 km circuit
    // occupies about 1.2 × 1.4 km of a 3.4 km world, so fitting the map to the
    // masts rather than to the terrain buys 2.8× the linear resolution for the
    // same memory — 1.6 m per texel at 1024 instead of 4.4.
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    for (const m of masts) {
      if (m.aimX < minX) minX = m.aimX;
      if (m.aimX > maxX) maxX = m.aimX;
      if (m.aimZ < minZ) minZ = m.aimZ;
      if (m.aimZ > maxZ) maxZ = m.aimZ;
      if (m.roadY < minY) minY = m.roadY;
      if (m.roadY > maxY) maxY = m.roadY;
    }
    const size = Math.max(maxX - minX, maxZ - minZ) + FLOOD_MARGIN * 2;
    const cx = (minX + maxX) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const res = FLOOD_MAP_RES[this.ctx.quality.tier] ?? 512;
    this.floodRes = res;
    this.floodOriginX = cx - size * 0.5;
    this.floodOriginZ = cz - size * 0.5;
    this.floodSize = size;
    const perTexel = size / res;
    const ySpan = Math.max(1, maxY - minY);

    // ── accumulate ──────────────────────────────────────────────────────
    // Float scratch: the weighted sums have to be divided at the end, and doing
    // that in 8 bits would quantise the direction channels into visible steps
    // across a pool.
    const n = res * res;
    // `accI` and `accW` accumulate the same quantity and are not redundant:
    // `accI` becomes the irradiance channel and `accW` is the weight the
    // direction and datum sums are divided by, and the dilation below
    // overwrites the second while the first must stay as it was baked.
    const accI = new Float32Array(n);
    const accW = new Float32Array(n);
    const accDX = new Float32Array(n);
    const accDZ = new Float32Array(n);
    const accY = new Float32Array(n);

    for (const m of masts) {
      // Pool axes: `reach` along the road, `spread` across it. An ellipse, not
      // a disc, because a luminaire cluster aimed down a carriageway from 17 m
      // lights a long thin patch of it — a radial splat would put as much light
      // on the run-off as on the road.
      const tx = m.tanX, tz = m.tanZ;
      const rx = -tz, rz = tx;             // across-road axis (either sign works)
      const rad = Math.max(m.reach, m.spread);
      const i0 = Math.max(0, Math.floor((m.aimX - rad - this.floodOriginX) / perTexel));
      const i1 = Math.min(res - 1, Math.ceil((m.aimX + rad - this.floodOriginX) / perTexel));
      const j0 = Math.max(0, Math.floor((m.aimZ - rad - this.floodOriginZ) / perTexel));
      const j1 = Math.min(res - 1, Math.ceil((m.aimZ + rad - this.floodOriginZ) / perTexel));
      for (let j = j0; j <= j1; j++) {
        const pz = this.floodOriginZ + (j + 0.5) * perTexel;
        for (let i = i0; i <= i1; i++) {
          const px = this.floodOriginX + (i + 0.5) * perTexel;
          const dx = px - m.aimX, dz = pz - m.aimZ;
          // ── SEPARABLE, because the two axes have different jobs ────────
          //
          // ALONG the road the only thing that matters is that the sum over the
          // rigs is FLAT — see FLOOD_IRR_REF — so it is `1 − u²` over a pool
          // 1.8× the mast spacing, which sums to a 2.6 % ripple.
          //
          // ACROSS the road it is a plateau over the carriageway and then a
          // hard shoulder of a falloff. A luminaire cluster is aimed so that the
          // racing surface is lit evenly (no bright stripe down the middle,
          // nothing dim at the apex) and so that it stops: an installation that
          // spilled at full strength 15 m into the landscape would be a
          // floodlit FIELD with a road in it.
          //
          // THAT IS NOT A COSMETIC CHOICE AND IT WAS MEASURED THE OTHER WAY
          // FIRST. With a wide plateau the frame came back road 100, surround
          // 119, MEAN 81 — a night race whose average pixel is brighter than an
          // overcast afternoon, because the verge has roughly twice the albedo
          // of asphalt (0.11 against 0.056) and was receiving the same light.
          // The road has to be the brightest thing in a night frame, and the
          // only way to make it so is for the light to stop.
          // ── ALONG-ROAD SHAPE: flat sum on a stadium, CADENCE in a tunnel ─
          //
          // A stadium installation is designed to sum FLAT (see FLOOD_IRR_REF:
          // reach is 1.8x the mast spacing precisely so the ripple is 2.6 %).
          // A tunnel is the opposite brief, and the round-2 finding measured
          // the consequence of ignoring that: "road and walls are one uniform
          // tan value end to end, with no bright/dark cadence". Real bores
          // read as alternating pools because the fixtures are discrete and
          // the gaps genuinely darker. On the always-on venue only, the pool
          // is therefore narrowed (Props publishes reach = 1.9x spacing) and
          // the falloff squared. x0.37 gave a 2:1 pool/gap ratio in the bake —
          // MEASURED IN PIXELS (wave 4) as invisible: with the bore-adapted
          // exposure the pools sit past the tone curve's knee and a 2:1 linear
          // ripple flattens to a few display codes. x0.31 puts the half-pool
          // at 0.59 of the 12 m pitch, so adjacent pools barely meet: texel
          // under a fixture ~1.0, midpoint ~0.12 — an ~8:1 linear alternation
          // that survives the shoulder as the alternating warm pools the
          // reference footage shows, while the dilation pass and LINEAR
          // filtering keep the ramps smooth. The peak renormalisation below
          // restores the map's calibrated range.
          const reachEff = this.floodAlways ? m.reach * 0.31 : m.reach;
          const u = (dx * tx + dz * tz) / reachEff;
          const uu = u * u;
          if (uu >= 1) continue;
          const vr = Math.abs((dx * rx + dz * rz) / m.spread);
          if (vr >= 1) continue;
          const t = clamp((vr - 0.34) / 0.66, 0, 1);
          const across = (1 - t * t) * (1 - t * t);
          let along = 1 - uu;
          if (this.floodAlways) along *= along;
          const w = m.power * along * across;
          const k = j * res + i;
          accI[k] += w;
          accW[k] += w;
          // ── THE ACROSS-ROAD AXIS, NOT THE MEAN DIRECTION TO A HEAD ──────
          //
          // This used to accumulate (headX - px, headZ - pz), i.e. the weighted
          // MEAN direction to the luminaires. On a real installation the masts
          // alternate sides, so that mean cancels laterally and comes back
          // pointing almost straight up — and the shader then had one +Y light.
          // Measured on the shipped night frame: the car's upward-facing rear
          // deck read L=96.8 while the SAME red paint on its vertical rear face
          // read 10.8 and its left flank 12.8, a factor of 118 in linear light,
          // under masts 21 m up and 12 m out on both sides. No arrangement of a
          // single mean direction can fix that, because the mean is genuinely
          // vertical; the model has to have two sides.
          //
          // So what is baked is the road's own ACROSS axis, and the shader
          // rebuilds a PAIR of luminaire directions symmetric about it (see
          // hdFloodlight). The sign is irrelevant — the pair is symmetric, so a
          // texel where the axis flips is identical either way, which is what
          // makes a weighted sum of it safe around a whole closed circuit.
          accDX[k] += w * rx;
          accDZ[k] += w * rz;
          accY[k] += w * m.roadY;
        }
      }
    }

    // ── renormalise the tunnel cadence back into calibrated range ─────────
    // FLOOD_IRR_REF was solved for the stadium's flat sum (~2.4 under a mast).
    // The narrowed tunnel pools sum to ~0.85-1.2, which through the same
    // reference would bake peaks near 0.4 and dim the whole bore by more than
    // a stop. Rescaling the IRRADIANCE channel so the brightest texel lands at
    // 0.92 restores FLOOD_PEAK's calibrated meaning — the pools reach the same
    // brightness the wash had, and the cadence lives in the gaps between them.
    // `accW` (the direction/datum weight) is deliberately untouched: the two
    // arrays accumulate the same quantity but serve different divisions, and
    // scaling the weight would corrupt the means. Always-on venue only.
    if (this.floodAlways) {
      let peakI = 0;
      for (let k = 0; k < n; k++) if (accI[k] > peakI) peakI = accI[k];
      if (peakI > 1e-6) {
        // A first wave-4 attempt dimmed the BAKE here (0.92 -> 0.6) to darken
        // the bore, and the pixels barely moved: floodHere dims with the map,
        // the adaptation solve re-opens, and the render lands where it was.
        // A self-metered scene cannot be darkened through its own light. The
        // venue level lives in TUNNEL_LEVEL (updateLights) instead, where
        // shading and metering scale together against an exterior that does
        // not.
        const scaleI = (FLOOD_IRR_REF * 0.92) / peakI;
        for (let k = 0; k < n; k++) accI[k] *= scaleI;
      }
    }

    // ── dilate the datum channels ───────────────────────────────────────
    // R is zero outside a pool, so those texels never shade — but the map is
    // sampled with LINEAR filtering, and at a pool's edge a texel with a valid
    // road height is interpolated against one holding zero. That reads as the
    // road datum diving to `minY` exactly where the light is fading out, which
    // puts a ring of wrong vertical falloff around every pool. Two dilation
    // passes carry the datum and direction one texel past the light, which is
    // all the filter can reach.
    //
    // FRONTIER-BASED, not a full sweep. A full 3×3 scan of a 1024² map is ~9.4 M
    // neighbour reads per channel per pass, and with three channels and two
    // passes that is 56 M — a few hundred milliseconds of main thread, on the
    // frame that also has to draw. Collecting the empty texels that ADJOIN a
    // written one costs O(written) and there are about 200 k of those, so the
    // whole dilation is a couple of milliseconds. The result is identical: only
    // frontier texels can change in a dilation.
    const frontier: number[] = [];
    const seedFrontier = (mask: Float32Array) => {
      frontier.length = 0;
      for (let k = 0; k < n; k++) {
        if (mask[k] <= 0) continue;
        const i = k % res, j = (k / res) | 0;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = j + dj;
          if (jj < 0 || jj >= res) continue;
          for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            if (ii < 0 || ii >= res) continue;
            const kk = jj * res + ii;
            if (mask[kk] <= 0) frontier.push(kk);
          }
        }
      }
    };
    /**
     * One dilation step over the current frontier.
     *
     * `src`/`mask` hold WEIGHTED sums for texels a splat wrote and plain MEANS
     * for texels a previous dilation filled (whose mask is exactly 1), so
     * `src[kk] / mask[kk]` is the mean either way and the two generations mix
     * correctly. That identity is the only subtle thing in here.
     */
    const dilateStep = (chans: Float32Array[], mask: Float32Array) => {
      const outs = chans.map((c) => Float32Array.from(c));
      const om = Float32Array.from(mask);
      for (let f = 0; f < frontier.length; f++) {
        const k = frontier[f];
        if (mask[k] > 0) continue;
        const i = k % res, j = (k / res) | 0;
        let c = 0;
        const sums = [0, 0, 0];
        for (let dj = -1; dj <= 1; dj++) {
          const jj = j + dj;
          if (jj < 0 || jj >= res) continue;
          for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            if (ii < 0 || ii >= res) continue;
            const kk = jj * res + ii;
            if (mask[kk] <= 0) continue;
            const inv = 1 / mask[kk];
            for (let ci = 0; ci < chans.length; ci++) sums[ci] += chans[ci][kk] * inv;
            c++;
          }
        }
        if (c > 0) {
          for (let ci = 0; ci < chans.length; ci++) outs[ci][k] = sums[ci] / c;
          om[k] = 1;
        }
      }
      return { outs, om };
    };
    let dxF = accDX, dzF = accDZ, yF = accY, wF = accW;
    for (let pass = 0; pass < 2; pass++) {
      seedFrontier(wF);
      const r = dilateStep([dxF, dzF, yF], wF);
      dxF = r.outs[0]; dzF = r.outs[1]; yF = r.outs[2]; wF = r.om;
    }

    // ── pack ────────────────────────────────────────────────────────────
    const data = new Uint8Array(n * 4);
    const irr = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      const e = clamp(accI[k] / FLOOD_IRR_REF, 0, 1);
      // A texel written directly by a splat still holds WEIGHTED sums, so it is
      // divided here; a texel filled by `dilate` already holds the mean (that
      // is what the pass computes) and is taken as-is. `accW` is the original
      // mask and is what distinguishes the two.
      const direct = accW[k] > 0;
      const nx = direct ? accDX[k] / accW[k] : (wF[k] > 0 ? dxF[k] : 0);
      const nz = direct ? accDZ[k] / accW[k] : (wF[k] > 0 ? dzF[k] : 0);
      const ry = direct ? accY[k] / accW[k] : (wF[k] > 0 ? yF[k] : minY);
      const q = Math.round(e * 255);
      irr[k] = q;
      data[k * 4] = q;
      data[k * 4 + 1] = Math.round(clamp((ry - minY) / ySpan, 0, 1) * 255);
      // The across-road axis is a unit vector (a weighted sum of unit vectors,
      // so at worst shorter — the shader renormalises), packed straight into
      // -1..1. It is no longer a distance and is no longer scaled by a span.
      data[k * 4 + 2] = Math.round(clamp(0.5 + nx * 0.5, 0, 1) * 255);
      data[k * 4 + 3] = Math.round(clamp(0.5 + nz * 0.5, 0, 1) * 255);
    }
    this.floodIrr = irr;

    const tex = new THREE.DataTexture(data, res, res, THREE.RGBAFormat, THREE.UnsignedByteType);
    // NoColorSpace: three channels of this texture are geometry, not colour. An
    // sRGB decode would bend the height datum and both direction channels into
    // a curve, and would make the irradiance ramp perceptual rather than linear.
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    this.floodTex = tex;

    floodUniforms.hdFloodMap.value = tex;
    (floodUniforms.hdFloodRect.value as THREE.Vector4).set(
      this.floodOriginX, this.floodOriginZ, 1 / size, 0);
    // Mast height above the road, and the distance over which the light fades
    // out above it. Taken from the rigs themselves rather than assumed, so a
    // change to the mast design in Props cannot silently desynchronise from the
    // falloff the shader applies.
    let headAbove = 0;
    for (const m of masts) headAbove += m.headY - m.roadY;
    headAbove /= masts.length;
    // ── AND A TUNNEL HAS A ROOF ON IT (always-on venue only).
    //
    // A stadium's rigs light everything under them and then some, so the fade
    // above the heads is generously wide. A bore's luminaires hang a few
    // centimetres under the soffit and light NOTHING above it — there is rock
    // up there. With the stadium fade the pools reached ~2 x headAbove, i.e.
    // ~10 m over the carriageway, which is the hillside: measured in pixels
    // from an orbit over the Monte Carlo bore, the lamp cadence printed itself
    // on the hill as a row of glowing lozenges, before and after the
    // overburden replaced the terrain up there. 1.6 m past the heads clears
    // the crown (the soffit is ~0.3 m over them) and stops at the rock.
    // `floodAlways` is false on every incumbent and on the floodlit stadium
    // venue, which keep `headAbove * 0.9` bit for bit.
    const topFade = this.floodAlways ? 1.6 : headAbove * 0.9;
    (floodUniforms.hdFloodY.value as THREE.Vector4).set(minY, ySpan, headAbove, topFade);
    // The reconstructed luminaire pair's lateral stand-off. FLOOD_LAT_SPAN is
    // the STADIUM geometry — masts 12-13 m out on the verge — and is plainly
    // wrong for a tunnel, whose luminaire lines run along the bore's haunches a
    // couple of metres either side of centre. Refit it from the emitters
    // themselves (`spread` is the pool's across-road half-width, so the lamp
    // lines sit well inside it), the same follow-Props-automatically policy the
    // head height above uses. Only on the always-on venue: a floodlit circuit
    // keeps the constant it was calibrated with, bit for bit.
    if (this.floodAlways) {
      let sp = 0;
      for (const m of masts) sp += m.spread;
      sp /= masts.length;
      // 0.6 -> 0.22 of the mean pool half-width. `spread` is road half-width
      // plus shoulder (~8 m in the bore), but the physical lamp rows hang a
      // metre and a bit either side of the crown centreline — 0.6 put the
      // reconstructed pair 4.9 m out, i.e. lighting the bore like a stadium
      // from the verges, which flattened every wall and killed the overhead
      // pool read. 0.22 (~1.8 m) puts the pair back over the carriageway:
      // near-vertical key on the road, grazing light on the walls, and the
      // streak lobe gets the geometry it needs.
      (floodUniforms.hdFloodTune.value as THREE.Vector4).x =
        clamp(sp * 0.22, 1.6, FLOOD_LAT_SPAN);
    }
  }

  /**
   * Floodlight irradiance at a world point, from the CPU copy of the map.
   *
   * Used for METERING, not for shading — `targetExposure` has to know that the
   * road under the car is lit, or the solve meters a night ambient of 0.023,
   * pins itself to the 4.2 ceiling and blows the lit tarmac out. Nearest-texel
   * is enough: the map is smooth at 1.6 m per texel and the exposure solve is
   * already time-filtered.
   */
  private floodIrradianceAt(x: number, z: number): number {
    if (!this.floodIrr) return 0;
    const res = this.floodRes;
    // Five taps over a 14 m window, taking the MAX rather than the mean.
    //
    // The metering point is the camera, and a chase camera swings several
    // metres wide of the racing line through a corner. A single tap would drop
    // out of the lit pool for a few frames every corner and pump the exposure;
    // the max over a car-sized window says "there is lit road here", which is
    // the question the solve is actually asking. Fixed in METRES, so it does
    // not change meaning between quality tiers.
    const R = 7;
    let best = 0;
    for (let t = 0; t < 5; t++) {
      const px = x + (t === 1 ? -R : t === 2 ? R : 0);
      const pz = z + (t === 3 ? -R : t === 4 ? R : 0);
      const i = Math.floor(((px - this.floodOriginX) / this.floodSize) * res);
      const j = Math.floor(((pz - this.floodOriginZ) / this.floodSize) * res);
      if (i < 0 || j < 0 || i >= res || j >= res) continue;
      const v = this.floodIrr[j * res + i];
      if (v > best) best = v;
    }
    return (best / 255) * FLOOD_PEAK;
  }

  /**
   * The invariant, checked rather than assumed: nothing we are about to append to
   * `customProgramCacheKey` may reach a material three has already compiled,
   * because that first program is filed under the old key and is never released
   * until the material is disposed. Every such material is one resident program
   * that will never be bound again.
   *
   * Only runs on a material's first sighting, so it is off every hot path.
   * Bounded to a handful of lines — one is enough to find the owner, and the
   * census at frame 240 carries the total.
   */
  private assertUncompiled(material: THREE.Material) {
    if (this.lateWarnings >= 4) return;
    const props = (
      this.ctx.renderer as unknown as {
        properties?: { get(m: THREE.Material): { programs?: Map<string, unknown> } | undefined };
      }
    ).properties;
    if (!props || typeof props.get !== 'function') return;
    const rec = props.get(material);
    if (!rec || !rec.programs || rec.programs.size === 0) return;
    this.lateWarnings++;
    console.warn(
      `[Environment] "${material.name || material.type}" had already compiled ` +
        `${rec.programs.size} program(s) before the aerial/CSM patch reached it, so those ` +
        'are now dead weight (three only releases a program on material dispose). Create ' +
        'the material and its own onBeforeCompile in one tick, or call ' +
        'ctx.env.registerMaterial(m) at creation time.',
    );
  }

  update(dt: number, camera: THREE.Camera) {
    const s = this.state;

    if (this.timeSpeed !== 0) {
      s.timeOfDay = (s.timeOfDay + this.timeSpeed * dt) % 24;
      if (s.timeOfDay < 0) s.timeOfDay += 24;
    }

    // Weather eases; a step change in `setWeather` still snaps the derived
    // lighting because `dirty` forces a full re-solve.
    const wRate = this.dirty ? 1e9 : 0.55;
    s.cloudCover = damp(s.cloudCover, this.targetCover, wRate, dt);
    s.rain = damp(s.rain, this.targetRain, wRate, dt);
    // Wetness lags rain hard: roads stay slick long after the shower passes.
    const wetTarget = clamp(s.rain * 1.15, 0, 1);
    this.wetness = damp(this.wetness, wetTarget, this.wetness < wetTarget ? 0.04 : 0.011, dt);

    // Camera first: `sampleGround` falls back to the camera position when there
    // is no vehicle yet, and the radiance integral wants this frame's altitude.
    this.updateCamera(camera);
    this.sampleGround(dt);
    this.evaluate(dt);
    const persp = camera as THREE.PerspectiveCamera;
    const cam = persp.isPerspectiveCamera ? persp : this.ctx.camera;
    this.frameDt = dt;
    this.updateLights(cam);
    // Every atmosphere uniform is now solved, so bake the expensive sky. Runs
    // one subsystem before the camera rig moves; the offscreen frustum is
    // widened to cover that (see SKY_WIDEN in Sky.ts).
    this.sky.renderOffscreen(this.ctx.renderer, cam);

    // Exposure: eye adaptation with a ~1.5 s time constant, snapped on an
    // explicit time/weather change so scripted shots are immediately correct.
    const target = this.targetExposure();
    s.exposure = this.dirty ? target : damp(s.exposure, target, 1 / 1.5, dt);
    this.ctx.renderer.toneMappingExposure = s.exposure;

    this.measureDrift();
    this.envTimer += dt;
    if (this.dirty || (this.envTimer > 0.3 && this.envDrift > 0.012)) this.regenerateEnv();

    // The sweep itself no longer runs from here — it runs from the pre-render
    // gate, which is the only point that is guaranteed to precede a compile (see
    // the header). All that is left is to notice if somebody has taken the hook
    // off the scene: one reference comparison, no allocation.
    if (this.ctx.scene.onBeforeRender !== this.sceneGate) this.installSceneGate();
    if (!this.censusDone && this.ctx.frame >= 240) this.reportPrograms();

    this.dirty = false;
  }

  dispose() {
    // Only un-install our own hooks; restoring blindly would delete a later
    // wrapper and leave a dead one in the chain (same rule as CascadedShadows).
    if (this.origCompile && this.ctx.renderer.compile === this.compileGate) {
      this.ctx.renderer.compile = this.origCompile;
    }
    this.compileGate = null;
    this.origCompile = null;
    if (this.origSceneHook && this.ctx.scene.onBeforeRender === this.sceneGate) {
      this.ctx.scene.onBeforeRender = this.origSceneHook;
    }
    this.sceneGate = null;
    this.origSceneHook = null;
    if (this.floodTex) {
      // Drop the shared uniform's reference too, or every patched material in
      // the scene keeps pointing at a disposed texture.
      if (floodUniforms.hdFloodMap.value === this.floodTex) floodUniforms.hdFloodMap.value = FLOOD_EMPTY;
      this.floodTex.dispose();
      this.floodTex = null;
    }
    this.floodIrr = null;
    this.sky.dispose();
    this.csm.dispose();
    this.cubeRT.dispose();
    this.pmrem.dispose();
    if (this.pmremRT) this.pmremRT.dispose();
    this.envMap = null;
    if (this.ctx.scene.environment === (this.pmremRT ? this.pmremRT.texture : null)) {
      this.ctx.scene.environment = null;
    }
    this.object.clear();
  }

  // ──────────────────────────────────────────────────────── solar / lunar

  /**
   * Real solar position: Cooper's declination, Spencer's equation of time, then
   * the standard horizontal-coordinate transform. World axes are +Z north,
   * +X east, so heading 0 (facing +Z) faces north.
   */
  private solar(hours: number, out: THREE.Vector3): number {
    const n = this.dayOfYear;
    const decl = 23.44 * DEG * Math.sin((TAU * (284 + n)) / 365);
    const b = (TAU * (n - 81)) / 364;
    const eot = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b);
    const H = (hours + eot / 60 - 12) * 15 * DEG;
    return this.horizontal(decl, H, out);
  }

  /**
   * Simplified lunar position: the moon lags the sun by its phase angle and its
   * declination mirrors the sun's, scaled by the phase. Not ephemeris-accurate,
   * but it produces the right *behaviour* — a full moon rides opposite the sun
   * and crosses the sky all night, a crescent hugs dusk or dawn.
   */
  private lunar(hours: number, out: THREE.Vector3): number {
    const n = this.dayOfYear;
    const decl = 23.44 * DEG * Math.sin((TAU * (284 + n)) / 365);
    const phase = (TAU * (((this.moonAge + n) % 29.53) / 29.53));
    this.moonIllum = (1 - Math.cos(phase)) * 0.5;
    const H = (hours - 12) * 15 * DEG - phase;
    return this.horizontal(decl * Math.cos(phase), H, out);
  }

  private horizontal(decl: number, H: number, out: THREE.Vector3): number {
    const lat = this.latitude * DEG;
    const sl = Math.sin(lat);
    const cl = Math.cos(lat);
    const sd = Math.sin(decl);
    const cd = Math.cos(decl);
    const sinAlt = clamp(sl * sd + cl * cd * Math.cos(H), -1, 1);
    const alt = Math.asin(sinAlt);
    const cosAlt = Math.cos(alt);
    // Azimuth measured from north, positive eastward.
    let az = Math.atan2(-cd * Math.sin(H), cl * sd - sl * cd * Math.cos(H));
    // The venue's azimuth offset — the single funnel through which BOTH
    // `solar()` and `lunar()` pass, so the sun, the moon and (via the star
    // axis in `evaluate`) the celestial pole all swing together and the sky
    // stays one consistent hemisphere. The offset exists because the solar
    // model cannot otherwise choose WHERE the sun sets (latitude and day fix
    // it due west) and `designCircuit` never rotates a plan; a harbour venue
    // that wants golden hour over its water declares the swing instead.
    // Branched, not added unconditionally: `!== 0` keeps the incumbent
    // circuits' trigonometry untouched to the last bit.
    if (this.northOffset !== 0) az += this.northOffset;
    out.set(cosAlt * Math.sin(az), sinAlt, cosAlt * Math.cos(az));
    return sinAlt;
  }

  /**
   * Read the surface the car is standing on and steer the bounce colour towards
   * its albedo, so a car on grass picks up green under the doors and the same
   * car on tarmac picks up neutral grey. Also tracks the haze reference height.
   * Allocation-free: one reused SurfaceSample, no vector maths.
   *
   * TWO ALBEDOS, NOT ONE. There was one, and it fed both the bounce light and
   * `uGroundAlbedo` — which the sky integral uses for the entire lower hemisphere
   * and the horizon's ground disc. So parking the car on tarmac painted the whole
   * lower half of the IBL with asphalt's 5.5% neutral albedo, three kilometres of
   * landscape included, and the review's "the underside and lower flanks get grey
   * instead of warm bounce" followed directly: the probe's bottom half *was* grey,
   * because it was being told the world is a car park. The bounce light still wants
   * the surface actually under the wheels; the sky wants the landscape.
   */
  private sampleGround(dt: number) {
    const terrain = this.ctx.terrain;
    if (!terrain) return;
    // The bounce matters for the vehicle, so sample under the vehicle.
    const phys = this.ctx.physics;
    const px = phys ? phys.position.x : (atmosphereUniforms.uCamPos.value as THREE.Vector3).x;
    const pz = phys ? phys.position.z : (atmosphereUniforms.uCamPos.value as THREE.Vector3).z;

    // Landscape albedo: the terrain under the car with the road ignored. One
    // sampleSurface, which the off-road branch was already paying for.
    terrain.sampleSurface(px, pz, _surf);
    const land = GROUND_ALBEDO[_surf.surface] ?? GROUND_ALBEDO[2];
    const road = this.ctx.road;
    let r: number, g: number, b: number;
    if (road && road.isOnRoad(px, pz)) {
      const a = GROUND_ALBEDO[0];
      r = a[0]; g = a[1]; b = a[2];
    } else {
      r = land[0]; g = land[1]; b = land[2];
    }
    // Slow enough that a kerb strike does not flash the whole car green.
    const k = this.dirty ? 1e9 : 2.2;
    this.groundAlbedo.setRGB(
      damp(this.groundAlbedo.r, r, k, dt),
      damp(this.groundAlbedo.g, g, k, dt),
      damp(this.groundAlbedo.b, b, k, dt),
    );
    // The tarmac is a ~9 m ribbon through a landscape, so it is a few per cent of
    // the hemisphere the sky integral is averaging. Weight it that way rather than
    // letting whichever surface the wheels are on own the whole ground term.
    this.landAlbedo.setRGB(
      damp(this.landAlbedo.r, lerp(land[0], r, 0.12), k, dt),
      damp(this.landAlbedo.g, lerp(land[1], g, 0.12), k, dt),
      damp(this.landAlbedo.b, lerp(land[2], b, 0.12), k, dt),
    );

    // Haze reference height: the local valley floor, heavily smoothed so the
    // whole distance fog does not breathe as the road undulates.
    //
    // ON A HARBOUR VENUE THE REFERENCE IS THE WATER, NOT THE GROUND. A marine
    // aerosol layer is generated at and held to the sea surface; letting the
    // reference track the terrain under the camera (the valley-floor logic,
    // correct for inland radiation mist) made the layer FOLLOW the car up the
    // hill climb, which is exactly the "uniform veil" the review measured —
    // full haze density at every altitude. Pinning the profile to
    // `terrain.seaLevelY` (contract seam 3, presence-checked; undefined on
    // every non-street venue) turns altitude into an honest exit from the
    // haze. Gated on the venue's own hazeBoost so a hypothetical sea-less
    // hazeBoost circuit keeps the valley-floor behaviour.
    const seaY = (terrain as unknown as { seaLevelY?: number }).seaLevelY;
    const h = this.hazeBoost > 0 && typeof seaY === 'number'
      ? seaY
      : terrain.sampleHeight(px, pz);
    if (!this.fogRefInit) {
      this.fogRefInit = true;
      this.fogRefY = h;
    } else {
      this.fogRefY = damp(this.fogRefY, h, 0.18, dt);
    }
    atmosphereUniforms.uFogRefY.value = this.fogRefY;
  }

  // ────────────────────────────────────────────────── the physics solve

  /** Re-solve sun/moon geometry, atmosphere parameters and the sky LUT. */
  private evaluate(dt: number) {
    const s = this.state;
    this.sinAlt = this.solar(s.timeOfDay, _sunDir);
    this.moonSinAlt = this.lunar(s.timeOfDay, _moonDir);
    s.sunDirection.copy(_sunDir);
    s.daylight = smoothstep(-0.09, 0.05, this.sinAlt);

    const cover = s.cloudCover;
    const rain = s.rain;
    const night = 1 - smoothstep(-0.13, 0.03, this.sinAlt);

    // ── atmosphere parameters ────────────────────────────────────────────
    // Aerosol load is the main art dial: cloud/rain days scatter more, which
    // whitens the sky, softens the sun and thickens aerial perspective.
    // `hazeBoost` is the marine-air term: salt aerosol over a warm sea, which
    // is haze WITHOUT cloud. It is deliberately its own dial rather than a
    // nudge to `cover`, because cover is coupled to everything a Mediterranean
    // golden hour must not buy — the visible deck, `cloudCut` eating the key,
    // `uAerialDeckMix` greying the fog — while aerosol only thickens the air.
    // The sun stays a disc either way: `discE` and `cloudCut` read cover alone.
    //
    // 1.2 -> 0.5 ON THE MIE COUPLING, and the difference moved into the
    // DISTANCE/HEIGHT-graded terms below. The review's "milky and colorless
    // hero" is the fingerprint of buying haze through the whole-sky aerosol
    // integral: mie whitens every sky pixel equally AND flattens the sun's
    // extinction ratio toward neutral (aerosol extinction is spectrally flat,
    // so the more of it, the less golden the low sun) — a veil on the lens,
    // not air in the scene. The distance term (uSigmaM, Beer-Lambert per
    // metre) and the marine-layer depth (uFogFalloff + the sea-pinned
    // reference in sampleGround) buy the same sea-horizon depth cue graded by
    // how much air the view actually crosses, which is what marine haze is.
    const mie = 1.3 + cover * 0.9 + rain * 2.2 + this.hazeBoost * 0.5;
    this.model.mieBoost = mie;
    this.model.mieG = 0.76;
    // Multiple scattering is modelled as an extra *isotropic* event, which is a
    // grey, hue-flattening term. That is defensible at noon, when most of the
    // multiply-scattered light really has been randomised. At a 5 degree sun it
    // is not: the second-order light is coming off a still-sunlit upper
    // atmosphere and is as warm as the direct beam. Leaving it at full strength
    // is what washed the golden-hour horizon to cream — so it fades out with the
    // sun's altitude.
    //
    // DELIBERATELY UNCHANGED, having been tested. The obvious reading of the
    // "golden hour is a desaturated grey-cream wash" finding is that this grey
    // multiple-scattering lift is the culprit, so I dropped the floor to 0.30 and
    // measured it: the model's sky saturation at 30 degrees elevation went 0.57 ->
    // 0.57 and the sunward horizon 0.80 -> 0.80. It does not desaturate as much as
    // it looks like it should, because the term it multiplies is (sigma_r + sigma_m)
    // and sigma_r is itself strongly blue — so cutting it dims the sky by 6% and
    // shifts its hue by almost nothing. The actual desaturation is downstream: the
    // model already delivers a 0.57-saturated sky and the *rendered* frame measures
    // 0.076, so the cloud and cirrus layers on top of it are what to fix, which is
    // what the uCloudCover / uCirrusAmount / uCloudSunColor changes below do.
    const msAlt = 0.55 + 0.45 * smoothstep(0.0, 0.25, this.sinAlt);
    this.model.multiScatter = (0.40 + cover * 0.28) * msAlt;
    atmosphereUniforms.uMieBoost.value = mie;
    atmosphereUniforms.uMultiScatter.value = this.model.multiScatter;

    // ── highlight headroom in the sky ────────────────────────────────────
    // The shoulder that holds the sky's own radiance was a fixed knee 2.2 /
    // range 4.0, asymptote 6.2 — and with the presentation critic measuring that
    // not one pixel in all ten frames has R, G and B all >= 250, that shoulder is
    // the thing standing between a sunlit cumulus top and white. But it exists for
    // a real reason: at a low sun the horizon band runs several stops over white
    // and clipping it flattens the whole band to one value with the tree line
    // reading as a cut-out. Both are true, at different sun altitudes, so make it
    // a function of altitude instead of picking a side:
    //   noon (54 deg)   knee 5.0 range 9.0  — cloud tops and the aureole clip.
    //   golden (7 deg)  knee 2.0 range 3.9  — essentially today's curve.
    // Anything the *aerial perspective* term feeds on is capped separately in
    // fillLUT, so distant terrain cannot follow the sky through the roof.
    const kneeAlt = smoothstep(0.05, 0.42, this.sinAlt);
    atmosphereUniforms.uSkyKnee.value = lerp(1.7, 5.0, kneeAlt);
    atmosphereUniforms.uSkyKneeRange.value = lerp(3.4, 9.0, kneeAlt);
    (atmosphereUniforms.uSunDir.value as THREE.Vector3).copy(_sunDir);
    (atmosphereUniforms.uMoonDir.value as THREE.Vector3).copy(_moonDir);
    this.model.sunDir.copy(_sunDir);
    this.model.moonDir.copy(_moonDir);

    // Twilight lift: an isotropic stand-in for the multiply-scattered light
    // spilling over the limb once the sun is geometrically down. Without it the
    // sky snaps to black at sunset instead of dying through blue hour.
    const tw = smoothstep(-0.34, -0.03, this.sinAlt) * (1 - smoothstep(-0.02, 0.10, this.sinAlt));
    const twAmp = 1.1 * tw * this.model.sunIrradiance;
    this.model.twilight[0] = twAmp * 0.035;
    this.model.twilight[1] = twAmp * 0.030;
    this.model.twilight[2] = twAmp * 0.034;
    (atmosphereUniforms.uTwilight.value as THREE.Vector3).set(
      this.model.twilight[0], this.model.twilight[1], this.model.twilight[2]);

    // Moonlight in the sky. Physically this is ~1e-6 of daylight; we use ~1e-2
    // because no tone mapper will rescue six orders of magnitude. Halved for
    // pass 03: at 0.021 the moon-lit sky alone was delivering ~0.05 of ambient
    // irradiance through the IBL, which is more than the entire night fill is
    // supposed to be and was a large part of why night read as a dimmed day.
    const moonUp = smoothstep(-0.03, 0.10, this.moonSinAlt);
    const moonSky = 0.0105 * this.moonIllum * moonUp * this.model.sunIrradiance * night;
    this.model.moonIrradiance[0] = moonSky * 0.68;
    this.model.moonIrradiance[1] = moonSky * 0.80;
    this.model.moonIrradiance[2] = moonSky * 1.0;
    (atmosphereUniforms.uMoonIrradiance.value as THREE.Vector3).set(
      this.model.moonIrradiance[0], this.model.moonIrradiance[1], this.model.moonIrradiance[2]);

    (atmosphereUniforms.uSunIrradiance.value as THREE.Vector3).setScalar(this.model.sunIrradiance);
    atmosphereUniforms.uNight.value = night;
    atmosphereUniforms.uMoonPhase.value = this.moonIllum;
    // Moonlight and city glow both wash stars out; so does a bright moon.
    // 0.024 -> 0.036. The night frame's sky measured a *maximum* of 35/255 over a
    // 400x110 px patch — no star reached even a mid-tone, and "there is no moon, no
    // stars" is the finding. Most of that was the cloud and cirrus decks occluding
    // them (both cut hard below, which is the bigger half of this fix); this is the
    // other half. Still scaled by (1 - cover), so an overcast night has none.
    atmosphereUniforms.uStarBrightness.value =
      0.036 * night * (1 - 0.62 * this.moonIllum * moonUp) * (1 - cover * 0.85);

    // `seaMix` blends the landscape albedo toward SEA_ALBEDO at the single
    // point every consumer shares: uGroundAlbedo drives the sky integral's
    // ground disc AND (because the IBL is a capture of that same sky) the
    // whole lower hemisphere of the environment probe — so one lerp here is
    // what puts blue-green harbour bounce on the facades and the car's lower
    // panels. Written every frame on top of the damped `landAlbedo`, so the
    // land fraction still breathes with the surface under the car exactly as
    // it did; `lerp(a, b, 0)` is bit-identical to `a` on the incumbents.
    const sm = this.seaMix;
    (atmosphereUniforms.uGroundAlbedo.value as THREE.Vector3).set(
      lerp(this.landAlbedo.r, SEA_ALBEDO[0], sm),
      lerp(this.landAlbedo.g, SEA_ALBEDO[1], sm),
      lerp(this.landAlbedo.b, SEA_ALBEDO[2], sm));

    // Star field rotation: spin about the celestial pole, which sits at
    // altitude = latitude due north — where "north" includes the venue's
    // azimuth offset, rotated by exactly the angle `horizontal()` adds to the
    // sun and moon. Rotate one without the other and the pole desyncs from the
    // solar arc: stars would wheel about a point the sun's own diurnal circle
    // no longer centres on. (Invisible at golden hour, which is precisely why
    // it is handled rather than left as a trap for the first night shot.)
    const lat = this.latitude * DEG;
    if (this.northOffset !== 0) {
      const clat = Math.cos(lat);
      _axis
        .set(Math.sin(this.northOffset) * clat, Math.sin(lat), Math.cos(this.northOffset) * clat)
        .normalize();
    } else {
      _axis.set(0, Math.sin(lat), Math.cos(lat)).normalize();
    }
    _q.setFromAxisAngle(_axis, -(s.timeOfDay / 24) * TAU);
    _mat4.makeRotationFromQuaternion(_q);
    (atmosphereUniforms.uStarMat.value as THREE.Matrix3).setFromMatrix4(_mat4);

    // ── sky radiance samples (drive lights, fog colour and the LUT) ───────
    // ~16 integrals; the sky changes slowly, so a third of the frames is plenty.
    if (this.dirty || this.modelFrame <= 0) {
      this.modelFrame = 3;
      this.model.sunExtinction(_ext);
      this.model.radiance(0, 1, 0, _skyZen);
      this.model.radiance(0, 0.5, 0.866, _skyHi);
      // Horizon sample 90 degrees off the sun: the neutral haze colour.
      const hx = _sunDir.z, hz = -_sunDir.x;
      const hl = Math.hypot(hx, hz) || 1;
      this.model.radiance(hx / hl, 0.03, hz / hl, _skyHor);
      this.model.fillLUT(atmosphereUniforms.uSkyLUT.value as Float32Array);
    }
    this.modelFrame--;

    // ── fog / aerial perspective ─────────────────────────────────────────
    // Dawn mist: a Gaussian bump just after sunrise, when the ground is coldest.
    // Amplitude down from 0.24: the dawn vista is a shot *about* distance and it
    // was losing all contrast by ~400 m.
    // Down from 0.24, then 0.17. The dawn vista is the shot the mist exists for
    // and it is also the shot the mist ruined: measured max luminance 164.8/255,
    // p99 111.4, p1 28.3 — the whole image inside the bottom 43% of the range with
    // no highlight and no shadow. 0.115 costs the valley floor about a third of its
    // opacity at 500 m and buys back the mid-ground's albedo.
    // The seaMix trim is the round-3 dawn fix: radiation mist is an INLAND
    // phenomenon (cold ground under a clear night sky), and a harbour venue's
    // dawn haze is already modelled — it is the marine layer, pinned to the
    // sea surface and height-graded. Stacking the full inland bump on top of
    // it is what the critic measured as "haze is a flat screen wash — near
    // rooftops are as washed as the horizon": at 6.4 h the two terms together
    // saturated the falloff clamp AND lifted sigma, so the veil hit full
    // density at every altitude the vista contains. x(1 - 0.65·seaMix) takes
    // a third of the bump out at the authored seaMix 0.5 (0.115 -> 0.078);
    // the multiply-by-one at seaMix 0 keeps every incumbent bit-exact.
    const mist = 0.115 * Math.exp(-Math.pow((s.timeOfDay - 6.6) / 1.25, 2))
      * (1 - 0.65 * this.seaMix);
    // The base term was 0.22, which put ~2.1e-4 per metre of aerosol extinction
    // on a *clear noon* — a 4 km visual range. That is what collapsed the 2 km
    // ridgeline and the 200 m field onto one grey value. 0.09 gives a clear day
    // ~5.5e-5 (T = 0.90 at 2 km, 0.97 at 500 m) and still reaches 7e-4 in rain.
    // The hazeBoost coefficient is small ON PURPOSE: fogDensity feeds uSigmaM
    // through pow(·, 1.6), so the top end is steep — this file's own history
    // records the milky-ridgeline regression that over-buying extinction
    // causes. 0.30 -> 0.38: this is the DISTANCE-graded half of the marine
    // haze, and it inherits a share of what the mie coupling above gave up.
    // At the venue's authored 0.15 the clear-sky base goes 0.123 → 0.180
    // (aerosol extinction ~4.6e-5 → ~6.6e-5 per metre): 300 m keeps 98% of
    // its contrast, the 2 km sea horizon keeps a visible depth veil.
    s.fogDensity = clamp(
      0.09 + cover * 0.22 + rain * 0.45 + mist + this.hazeBoost * 0.38, 0, 1);
    atmosphereUniforms.uSigmaM.value = lerp(2.2e-5, 7.0e-4, Math.pow(s.fogDensity, 1.6));
    // Rain and mist hug the ground; dry haze is deeper. The floor was 130 m,
    // which put the whole camera inside the densest part of the layer and gave
    // the dawn frame a wall of orange starting at the verge. ~420 m at full mist
    // keeps the valley floor readable to 500 m while still letting a ridge top
    // emerge from it, which is the thing that separates successive ranges.
    // `mist * 6.5` rather than `mist * 5.0` keeps the reduced mist ground-hugging:
    // a lower amplitude with the *same* scale height would just have thinned the
    // whole column evenly, and the point of dawn mist is that the valley floor
    // fogs while the ridge tops come through it. Same layer depth, less of it.
    // Marine haze HUGS THE WATER — this is the HEIGHT-graded half of the
    // re-split (see the mie note above). 0.55 -> 5.0: at the venue's 0.15 the
    // layer depth comes in 1500 → ~525 m, and the profile is referenced to
    // the SEA SURFACE rather than the ground under the camera (sampleGround),
    // so the two together are what makes the haze a layer the venue sits IN
    // rather than a tint the frame is dipped in: quay-level views read the
    // full marine column, the hill climb rises out of it (~16% less density
    // 90 m up), and a rooftop vista sees the harbour under a genuinely
    // thicker blanket than its own foreground. Steep coupling is safe here
    // because the clamp bounds it: a future hazeBoost of 0.35+ saturates to
    // the 200 m floor — dense sea fog on the water, which is what that
    // authored value would mean.
    // The saturated-layer floor: 200 m inland, 120 m on a marine venue. This is
    // the HEIGHT-grading half of the dawn fix (the mist trim above is the
    // density half). With the reference pinned to the sea surface, a 200 m
    // scale height still held 74 % of full density at the vista camera's
    // ~60 m — which is why "foreground keeps contrast" failed. At 120 m the
    // camera height carries 61 %, a 35 m rooftop 75 %, a 150 m ridge 29 %:
    // the harbour sits in the blanket, the town grades out of it, and
    // altitude is a real exit. hazeBoost === 0 selects exactly the old 200,
    // so the four incumbents evaluate the identical expression.
    atmosphereUniforms.uFogFalloff.value =
      1 / lerp(1500, this.hazeBoost > 0 ? 120 : 200,
        clamp(rain * 0.8 + mist * 6.5 + this.hazeBoost * 5.0, 0, 1));
    atmosphereUniforms.uAerialStrength.value = 1;
    atmosphereUniforms.uAerialG.value = 0.74 - 0.06 * rain;
    // Rain haze is thick, grey and close; the molecular blue-shift has nothing
    // left to do through it, so back the hue split off as the air fills with
    // water. Otherwise unchanged: this is the term that gives the vista its
    // near-warm / far-cool layering.
    atmosphereUniforms.uRayleighShift.value = 0.8 * (1 - 0.5 * rain);
    // Cockpit and chase framings both hold geometry at 5-30 m. Keeping the ramp
    // out past that guarantees aerial perspective can never be the thing
    // flattening the hero car, whatever the weather does to the coefficients.
    //
    // 30 -> 55 m, i.e. the term now ramps in over 55-165 m rather than 30-90 m.
    // The measurement that forced this: in the noon frame the buildings at ~150 m
    // and the mountains at ~3 km land within a few code values of each other
    // (172/186/204 for the ridge against a 151/166/182 sky), while the near tarmac
    // sits at 110. Depth was collapsing because the haze reached full strength
    // before the mid-ground even started. Pushing the ramp out is the cheapest
    // way to give the 100-300 m band its albedo and contrast back, and it cannot
    // affect the far field, which is saturated either way.
    atmosphereUniforms.uAerialNear.value = 55;
    // Near-sun haze glow, taken from the sunward horizon LUT entry so it is
    // warm at sunset and pale at noon without a second hand-authored ramp. The
    // shader now spreads it with a real HG lobe, so the scale is much smaller
    // than the old pow(mu, 4) needed.
    //
    // 0.075 -> 0.14, weighted towards a low sun. The complaint is that the haze is
    // *directionless* — "not brighter toward the sun and not bluer away from it,
    // so it reads as a fullscreen tint rather than atmosphere". This is the only
    // term that makes it brighter toward the sun, and at 0.075 it was contributing
    // roughly a tenth of the sky radiance it is meant to be modulating. The low-sun
    // weighting is physical: the forward-scatter lobe matters when you are looking
    // through a long, low, sunlit air path, not at a sun 54 degrees up.
    const lutRef = atmosphereUniforms.uSkyLUT.value as Float32Array;
    const glowAlt = 1.55 - 0.55 * smoothstep(0.10, 0.55, this.sinAlt);
    const glow = 0.09 * glowAlt * (0.35 + 0.65 * s.fogDensity);
    (atmosphereUniforms.uSunGlow.value as THREE.Vector3).set(
      lutRef[0] * glow, lutRef[1] * glow * 0.94, lutRef[2] * glow * 0.86);

    this.fog.density = 0.00018 + s.fogDensity * 0.0009;
    this.fog.color.setRGB(_skyHor[0], _skyHor[1], _skyHor[2]);

    // ── wind ─────────────────────────────────────────────────────────────
    this.windPhase += dt * 0.12;
    const gust = 0.85 + 0.35 * Math.sin(this.windPhase * 2.3) + 0.2 * Math.sin(this.windPhase * 5.7);
    s.windSpeed = (2.4 + cover * 6.0 + rain * 8.0) * gust;
    s.windDirection += dt * 0.02 * Math.sin(this.windPhase * 0.7);

    // ── clouds ───────────────────────────────────────────────────────────
    const wx = Math.sin(s.windDirection);
    const wz = Math.cos(s.windDirection);
    const cscale = atmosphereUniforms.uCloudScale.value as number;
    // Clouds ride the wind aloft, ~2.5x the surface wind.
    this.cloudDrift.x += wx * s.windSpeed * 2.5 * dt * cscale;
    this.cloudDrift.y += wz * s.windSpeed * 2.5 * dt * cscale;
    (atmosphereUniforms.uCloudDrift.value as THREE.Vector2).copy(this.cloudDrift);
    const cirScale = atmosphereUniforms.uCirrusScale.value as number;
    this.cirrusDrift.x += wx * s.windSpeed * 6.0 * dt * cirScale;
    this.cirrusDrift.y += wz * s.windSpeed * 6.0 * dt * cirScale;
    (atmosphereUniforms.uCirrusDrift.value as THREE.Vector2).copy(this.cirrusDrift);
    (atmosphereUniforms.uCloudShear.value as THREE.Vector2).set(wx * 0.5, wz * 0.5);

    // The 0.05 floor and the 0.88 exponent between them turned a fair-weather
    // `cover` of 0.35 into 0.43 of sky and a noon `cover` of 0.15 into 0.23 — and
    // then the zenith measured 166/171/174, an all but neutral grey, in a frame
    // whose *sky model* puts the zenith at 0.062/0.101/0.164 (b/r = 2.6, a deep
    // blue). The blue was there; the deck was sitting on top of it. No floor, and a
    // slight exponent above 1, so 0.15 means 13% of the sky and clear means clear.
    atmosphereUniforms.uCloudCover.value = clamp(0.98 * Math.pow(cover, 1.05), 0, 1);
    atmosphereUniforms.uCloudDensity.value = 0.0019 + 0.0052 * cover * cover + rain * 0.002;
    // Rain clouds are thick, low and flat-based; fair-weather cumulus sit high.
    atmosphereUniforms.uCloudBase.value = lerp(1500, 620, clamp(rain * 1.2, 0, 1));
    atmosphereUniforms.uCloudThickness.value = lerp(1700, 3200, clamp(cover * 0.6 + rain * 0.7, 0, 1));
    atmosphereUniforms.uCloudExtinction.value = 0.0042 + rain * 0.006 + cover * 0.002;
    // Cut 3x. This one layer is most of "the sky is a flat 2D wash": a single
    // ridged sheet at 7.2 km covering a quarter of the sky, whose colour away from
    // the sun is a flat 0.2x the sun colour plus 0.4x the sky — i.e. a milky veil
    // over the entire upper hemisphere with no vertical structure by construction,
    // laid over the one part of the sky (the zenith-to-horizon gradient) that the
    // scattering integral gets right. At 0.085 it is a few high streaks, which is
    // what cirrus should be.
    atmosphereUniforms.uCirrusAmount.value =
      clamp(0.16 * (1 - rain) * (0.25 + cover * 0.8), 0, 0.26);
    atmosphereUniforms.uTime.value = this.ctx.time;
  }

  /** Turn the solved atmosphere into actual lights. */
  private updateLights(camera: THREE.PerspectiveCamera) {
    const s = this.state;
    const cover = s.cloudCover;
    const rain = s.rain;

    // ── sun ──────────────────────────────────────────────────────────────
    // The sun's colour is the 5778 K photosphere seen *through* the atmosphere,
    // and we already integrate that transmittance every frame in `_ext`. The
    // previous hand-authored 1800→6300 K ramp threw its chromaticity away and
    // used only its luminance, which is why a 7-degree sun rendered as a pale
    // 4000 K yellow instead of the deep 1.0/0.6/0.25 of real golden hour.
    blackbody(5650, _col);
    const em = Math.max(_ext[0], Math.max(_ext[1], _ext[2])) || 1;
    // A mild power softens the extinction ratio towards white, standing in for
    // the multiply-scattered light that fills the blue back in near the horizon.
    _col.setRGB(
      _col.r * Math.pow(_ext[0] / em, 0.88),
      _col.g * Math.pow(_ext[1] / em, 0.88),
      _col.b * Math.pow(_ext[2] / em, 0.88),
    );
    const extL = lum(_ext[0], _ext[1], _ext[2]);
    const above = smoothstep(-0.015, 0.03, this.sinAlt);
    // Overcast kills direct sun almost completely; rain takes a further bite.
    // Under a 0.95 deck the disc must effectively cease to exist and the sky IBL
    // must take over as a broad area source — but the exponent was 1.15, which
    // also took 30% off the key under a 0.35 *fair-weather* deck, i.e. under
    // scattered cumulus with the sun plainly out. That is 30% off the money
    // shot's key light for nothing. 1.9 keeps the overcast end exactly where it
    // was (0.95 -> 0.066) while a scattered deck now costs 14% instead of 30%.
    const cloudCut = clamp(1 - 1.03 * Math.pow(cover, 1.9), 0, 1);
    // Low-sun ground-key compensation — an art cheat, held to the same standard
    // as the rest of this file: stated, measured, bounded.
    //
    // Physically, the direct term on a *horizontal* receiver is sunI * sin(alt),
    // which at the golden-hour shot (6.9 deg) is ~0.25 against ~0.2 of sky
    // ambient — a sub-half-stop shadow, and pass 09 measured exactly that:
    // probe27 shows the cast-shadow term working at a 20 deg sun while the
    // 17.6 h frame shows tarmac beside the car within a few RGB values of
    // tarmac 20 m away. Physics is why: horizontal direct dies as sin(alt),
    // sky ambient does not. Every hero-lighting racer cheats this — golden hour
    // reads as long DARK raking streaks on warm ground, i.e. a ground key:fill
    // several times the physical one. The lift rides only the low arc
    // (1.0 above ~21 deg, +85% by ~6 deg), so noon is untouched, and the
    // exposure solve (targetExposure reads s.sunIntensity) re-normalises the
    // frame around the stronger key: most of the change lands as deeper ambient
    // shadows and warmer lit ground, not as a brighter image. Verticals gain
    // ~1.5x pre-exposure at 12 deg, ~1.25x in-frame — inside the headroom the
    // presentation critic measured (scene whites currently cap at 240-247).
    const lowSunLift = 1 + 0.85 * smoothstep(0.36, 0.10, this.sinAlt);
    const sunI = SUN_PEAK * extL * above * cloudCut * (1 - 0.55 * rain) * lowSunLift;

    // ── the golden-hour punch dial (street venue only) ───────────────────
    // How much this frame is the venue's money shot: low clear sun over the
    // harbour. Rides the same low arc as lowSunLift (1.0 by ~18 deg of
    // elevation, ~0.98 at the authored 17.6 h / 6.9 deg), dies with daylight,
    // with cloud and with rain, and is identically 0 off the street venue —
    // so every consumer multiplying by it is exact-identity on incumbents.
    // Consumers: the warm key pull just below, and PostFX's display-referred
    // black-point restore (read duck-typed).
    this.goldenPunch = this.streetVenue
      ? smoothstep(0.32, 0.10, this.sinAlt) * s.daylight * cloudCut * above * (1 - rain)
      : 0;

    // ── moon as the night key light ───────────────────────────────────────
    const moonUp = smoothstep(-0.02, 0.12, this.moonSinAlt);
    const moonI = MOON_PEAK * this.moonIllum * moonUp * (1 - this.state.daylight) * cloudCut;
    const useSun = sunI > moonI;
    this.useSunKey = useSun;

    if (useSun) {
      s.sunColor.copy(_col);
      s.sunIntensity = sunI;
      _lightDir.copy(_sunDir);
    } else {
      // Moonlight is spectrally close to sunlight, but scotopic vision shifts
      // perceived hue blue (Purkinje) and collapses saturation everywhere else.
      // Pushed from (0.58, 0.72, 1.00): a light's hue is the only handle the
      // lighting rig has on the *result's* saturation, because a chromatic
      // albedo under a neutral light keeps its own hue. At 0.58/0.72/1.00 a
      // conifer's green albedo survived the multiply and the night frame came
      // back with lime-green trees at near-daylight saturation. Bluer light
      // starves the red and green channels, which is what turns vegetation
      // blue-grey — the actual scotopic look.
      s.sunColor.setRGB(0.40, 0.66, 1.0);
      s.sunIntensity = moonI;
      _lightDir.copy(this.moonSinAlt > 0 ? _moonDir : _sunDir);
    }
    // ── the venue's warm low-sun key ─────────────────────────────────────
    // The physical path (5650 K photosphere x integrated extinction) already
    // warms a 7-degree sun, but the review asked for a 3200-3800 K FEEL on
    // this venue's hero and the haze re-split above (less mie) leaves the
    // extinction ratio a touch shy of it. A bounded pull toward blackbody
    // 3450 K, scaled by goldenPunch, closes the gap on exactly the frames the
    // venue is scripted around: at the authored 17.6 h it is a 34% lerp, at
    // noon it is 0, and off the street venue the branch never runs. Sits
    // BEFORE csm.setSun and the cloud/bounce colour maths, so the facades,
    // cumulus undersides and the car's ground bounce all warm coherently
    // rather than the key alone. `_col2` is scratch here — its next use
    // (the ground-bounce block below) starts with an unconditional copy.
    if (this.goldenPunch > 0 && useSun) {
      blackbody(3450, _col2);
      s.sunColor.lerp(_col2, 0.34 * this.goldenPunch);
    }
    this.csm.setSun(s.sunColor, s.sunIntensity);
    // Overcast light is ambient, not directional: fade the shadow term out. Much
    // gentler than it was (0.72 * cover^1.5), because `cloudCut` above already
    // collapses the direct term under cloud — doing it twice meant even a light
    // 0.35 deck knocked 15% off every shadow in the frame on top of an already
    // weakened key, and shadow strength is the single thing this pass is for.
    this.csm.setIntensity(clamp(1 - 0.35 * cover * cover - 0.1 * rain, 0.35, 1));
    // ── noon penumbra (street venue only) ────────────────────────────────
    // The round-3 noon finding: "car casts only a soft under-blob, armco and
    // the chain fence cast nothing" under a 54° sun. csmSoftness is an art
    // multiplier over the physically correct PCSS penumbra (1.35 keeps
    // distant occluders soft at the low sun elevations most frames live at),
    // but at high sun the same multiplier smears the short, hard shadows the
    // brief asks for. Ride it down toward the physical value as the sun
    // climbs. Duck-typed into CascadedShadows' uniform record (no setter
    // exists and that file has another owner); presence-checked so a build
    // without the uniform degrades to the shipped constant. Venue-gated:
    // incumbents keep 1.35 at every hour, bit for bit.
    if (this.streetVenue) {
      const csmU = (this.csm as unknown as {
        uniforms?: Record<string, { value: number } | undefined>;
      }).uniforms;
      const soft = csmU && csmU.csmSoftness;
      if (soft) soft.value = 1.35 - 0.5 * smoothstep(0.5, 0.82, this.sinAlt);
    }
    // Sky occlusion inside cast shadows (see csmAmbientOcc in CascadedShadows).
    // Strongest exactly where the direct term is weakest — the low sun, where a
    // physically-correct shadow disappears into the sky ambient — and scaled by
    // the same visibility factors as the sun itself (cloudCut, rain, above) so
    // it cannot outlive the direct light: under an overcast deck or below the
    // horizon it is ~0 and stale maps can never darken the ambient. Noon keeps
    // a moderate 0.29, which is what pins the under-car contact region toward
    // the 40-60% darkening the roadside-detail finding measured as missing.
    this.csm.setAmbientOcclusion(
      (0.30 + 0.38 * smoothstep(0.50, 0.10, this.sinAlt)) *
        cloudCut * (1 - 0.55 * rain) * above,
    );
    // 0.02 -> 0.075. With MOON_PEAK back at a defensible level the night key is
    // 0.052, i.e. under the new threshold, so the night frame stops rendering four
    // shadow-map passes for a shadow whose contrast against the 0.018 night ambient
    // is under 3:1 and which no critic has ever mentioned. That is the budget the
    // receiver-plane gradient in CascadedShadows is spent out of. A full moon high
    // in a clear sky still clears the threshold (0.115 x 1.0 x cloudCut) and still
    // casts.
    this.csm.update(camera, _lightDir, this.ctx.frame, s.sunIntensity > 0.075);

    // ── sky ambient + ground bounce ──────────────────────────────────────
    const skyL = lum(_skyZen[0], _skyZen[1], _skyZen[2]);
    s.skyColor.setRGB(_skyHi[0], _skyHi[1], _skyHi[2]);

    // Irradiance reaching the ground: direct sun plus the whole sky dome.
    const groundDirect = s.sunIntensity * Math.max(this.sinAlt, 0) * 0.9;
    const groundSky = skyL * Math.PI * 0.55;
    const groundE = groundDirect + groundSky;
    // Wet ground is darker and far more specular, so it bounces less diffuse light.
    const wetDarken = 1 - 0.45 * this.wetness;
    // ── THE BOUNCE IS NOT ALL THE SUN'S COLOUR ────────────────────────────
    //
    // This multiplied the WHOLE ground bounce by `sunColor`, but the ground is
    // lit by the sun AND by the sky, and at a low sun the sky is most of it: at
    // 17.6 h the direct term on a horizontal surface is 0.55 against 0.30 of
    // sky, and at dawn under cloud the sun's share is smaller still. Tinting all
    // of it with the key is how the warmest light in the rig — the hemisphere's
    // ground half at 2.25x, measured at 8.6x the cool sky half's contribution —
    // came out at the sun's own hue, and it is the mechanism behind "there is no
    // warm/cool split at any hour: the shadows are the same colour as the sun".
    // Measured across a fence-post shadow at golden hour: lit verge B/R 0.513,
    // its own cast shadow 0.577 — a proper 3.6 stops deep and only 12.5 % cooler,
    // where a shadow lit by sky alone belongs near 1.3-2.0.
    //
    // Split by where the light actually came from, which costs one lerp.
    if (useSun && groundE > 1e-6) {
      const fSun = groundDirect / groundE;
      _col.setRGB(
        lerp(s.skyColor.r, s.sunColor.r, fSun),
        lerp(s.skyColor.g, s.sunColor.g, fSun),
        lerp(s.skyColor.b, s.sunColor.b, fSun));
      const cm = Math.max(_col.r, Math.max(_col.g, _col.b));
      if (cm > 1e-6) _col.multiplyScalar(1 / cm);
      _col2.copy(this.groundAlbedo).multiplyScalar(groundE * wetDarken).multiply(_col);
    } else {
      _col2.copy(this.groundAlbedo).multiplyScalar(groundE * wetDarken);
    }
    // Normalise the *hue* out of the magnitude so a dark tarmac bounce is still
    // neutral-grey-coloured and a grass bounce is still green — clamping the raw
    // product to 0..1 desaturated it towards white whenever the sun was strong.
    const bm = Math.max(_col2.r, Math.max(_col2.g, _col2.b));
    if (bm > 1e-6) {
      this.bounce.color.setRGB(_col2.r / bm, _col2.g / bm, _col2.b / bm);
    } else {
      this.bounce.color.setRGB(0, 0, 0);
    }
    // 4.6 rather than 3.2 x 0.55: a red car on sunlit tarmac must show a clearly
    // brighter, warmer sill and wheel-arch underside, and the old value left the
    // lower flank at the same value as the upper.
    // Ceiling 1.5 -> 1.15. This term and the hemisphere ground half below are
    // the two warmest lights in the rig and together they were 40x the cool sky
    // half's contribution at noon, which is the whole of the "every surface in
    // the frame, lit and shadowed alike, sits between B/R 0.22 and 0.44" finding.
    // The sky half goes up by the same amount below, so the total ambient
    // irradiance — which the exposure solve meters — barely moves; what moves is
    // its colour.
    this.bounce.intensity = clamp(lum(_col2.r, _col2.g, _col2.b) * 4.6, 0, 1.15);
    s.groundColor.copy(this.bounce.color).multiplyScalar(this.bounce.intensity);

    // AIM IT. This light was pointing straight up, which means every *vertical*
    // surface — sill, lower door, rear valance, the outside of a wheel arch,
    // i.e. exactly the surfaces the review says receive nothing back from the
    // ground — sat at N.L = 0 and got none of it. The specular lobe of a ground
    // bounce is the key mirrored in the ground plane, so the light arrives from
    // below and from the key's own azimuth: at noon that is almost straight up
    // (undersides), at a 6 degree sun it is 40 degrees below horizontal on the
    // lit side, which is the warm sill kick that makes a car read as standing on
    // hot tarmac. Flattened towards vertical by 0.6 because most of the bounce is
    // diffuse, not specular.
    const bY = -(0.45 + 0.55 * clamp(_lightDir.y, 0, 1));
    const bX = _lightDir.x * 0.6;
    const bZ = _lightDir.z * 0.6;
    const bl = Math.hypot(bX, bY, bZ) || 1;
    this.bounce.position.set((bX / bl) * 140, (bY / bl) * 140, (bZ / bl) * 140);

    // Night floor. The moon is the key, but without a cool ambient underneath it
    // the unlit half of every ridge is pure black and the car has no form. Added
    // to the day term as extra *radiance* at a fixed intensity rather than
    // switched in, so nothing steps as twilight crosses over. NIGHT_BLUE is the
    // scotopic blue of the moon key, normalised to unit luminance so `nf` is
    // exactly the irradiance being contributed.
    // 0.15 + 0.20*cover rather than 0.22 + 0.18*cover: the clear-sky fill comes
    // down by a third (that is the half of the key:fill ratio that is not the sun)
    // while an overcast deck, where the dome genuinely *is* the light source,
    // keeps almost all of it. At cover 0.95 this is 0.34 against the old 0.39.
    const dayHemi = 0.15 + cover * 0.20;
    const nightFill =
      (1 - s.daylight) * (NIGHT_FILL + NIGHT_FILL_MOON * this.moonIllum * moonUp);
    const nf = nightFill / dayHemi;
    // Sky half at 0.45 rather than 0.60 (and 1.15 before that).
    // `scene.environment` is a PMREM of this exact sky and already delivers the
    // full dome irradiance to every PBR material, so the hemisphere's upper half
    // is a straight double count — fill that has nowhere to come from, lifting the
    // shadow side of everything. It stays non-zero because it is the floor for the
    // handful of Lambert/Phong materials that get no IBL at all. Note this is the
    // one fill term that can be trimmed without touching `environmentIntensity`,
    // which has to stay high: it is also the specular probe, and "no usable
    // specular environment probe" is a blocker of its own.
    // 0.45 -> 0.66. The double-count argument above is still right — the PMREM
    // of this same sky already delivers the dome — but the balance it produced
    // was not: measured, the cool sky half contributed 0.023 of irradiance at
    // noon against 0.201 from the warm ground half and 0.744 from the directional
    // bounce, i.e. the "ambient dome" was 97 % ground bounce wearing the sun's
    // colour. Sky-lit shadows have to be blue for a landscape to read as lit at
    // all, and this is the one term that is unambiguously the sky's.
    this.hemi.color.setRGB(
      _skyHi[0] * 0.66 + nf * NIGHT_BLUE[0],
      _skyHi[1] * 0.66 + nf * NIGHT_BLUE[1],
      _skyHi[2] * 0.66 + nf * NIGHT_BLUE[2],
    );
    // Ground half at 1.5x. A HemisphereLight weights its ground colour by
    // (0.5 - 0.5 N.y), so this is the term that puts road bounce on a vertical
    // sill and grass bounce in a wheel arch — the directional bounce above only
    // covers the specular lobe. Between the two, the lower half of the car now
    // has a midtone instead of matching the shadow side of the roof.
    // Night keeps a much weaker ground term: there is nothing down there to
    // bounce, and a lifted ground half is what makes a night frame read grey.
    // 1.5 -> 1.25; see the ceiling on bounce.intensity above.
    const gb = 1.25 * this.bounce.intensity;
    // Headlight bounce off the road, at night only.
    //
    // At night the tarmac directly under the car is the brightest surface in the
    // frame and nothing in the light rig knows it exists, so the body collapses
    // to a black cutout with no silhouette — the review's words. A
    // HemisphereLight weights its ground colour by (0.5 - 0.5*N.y), so putting
    // the term here lifts exactly the surfaces that see the road (undersides,
    // sills, wheel-arch interiors, the lower half of a vertical flank) and
    // contributes nothing at all to an upward-facing tree canopy or hillside,
    // which is what stops it undoing the night-fill cut above. Warm-white, the
    // hue a headlight puts on grey asphalt, damped by wetness because a wet road
    // sends the beam forward specularly instead of scattering it back up.
    // ~0.030 x dayHemi x 0.5 = 0.0035 of irradiance on a downward normal: a fifth
    // of the night ambient, enough to read a shut line, nowhere near a light
    // source.
    const beam = (1 - s.daylight) * (1 - 0.5 * this.wetness) * 0.030;
    this.hemi.groundColor.setRGB(
      this.bounce.color.r * gb + nf * NIGHT_BLUE[0] * 0.16 + beam,
      this.bounce.color.g * gb + nf * NIGHT_BLUE[1] * 0.16 + beam * 0.94,
      this.bounce.color.b * gb + nf * NIGHT_BLUE[2] * 0.16 + beam * 0.84,
    );
    this.hemi.intensity = dayHemi;

    // ── floodlights ──────────────────────────────────────────────────────
    //
    // They switch on with the light, on the SAME curve Props uses for its
    // emissive lamp heads (`1 - smoothstep(0.04, 0.34, daylight)`), so the
    // luminaires and the light they cast come on together — unless the venue
    // declares `floodAlwaysOn`, in which case they simply burn (a tunnel is
    // lit around the clock). On a circuit with no installation this whole
    // block is skipped and the tint stays at zero, so even a material that
    // somehow carried the patch contributes nothing.
    if (this.floodlit || this.floodAlways) {
      const nightSwitch = 1 - smoothstep(0.04, 0.34, s.daylight);
      // `floodAlways` ungates the contribution from night: a tunnel's
      // luminaires burn at 17.6 h, that is the whole point of the field. On a
      // floodlit circuit `floodAlways` is 0 and this is exactly `nightSwitch`.
      const gate = Math.max(nightSwitch, this.floodAlways ? 1 : 0);
      // TUNNEL_LEVEL: a tunnel's lamps are stops dimmer than a stadium's (see
      // the constant). One factor, applied to shading and metering alike.
      const k = FLOOD_PEAK * gate * (this.floodAlways ? TUNNEL_LEVEL : 1);
      (floodUniforms.hdFloodTint.value as THREE.Vector3).set(
        this.floodTintRGB[0] * k, this.floodTintRGB[1] * k, this.floodTintRGB[2] * k);
      // Metering keeps the same gate as the shading: on the always-on venue the
      // bake holds irradiance only along the bore, so `floodHere` is zero on
      // the open circuit and honest inside the tunnel — where the lamp wash
      // genuinely is part of what the eye is adapted to.
      this.floodHere = this.floodIrradianceAt(camera.position.x, camera.position.z) * gate *
        (this.floodAlways ? TUNNEL_LEVEL : 1);
    }

    // METER THE FLOODLIGHTS, or the tone curve does not work in the dark.
    //
    // This is the whole reason `floodIrradianceAt` keeps a CPU copy of the map.
    // Without it the exposure solve sees only a night ambient of 0.023 and opens
    // up hard — and then the road, which genuinely has 1.13 of irradiance on it,
    // clips while the shadows go milky.
    //
    // MEASURED, by `tools/probe90.mjs`, with the lights left ON and only this
    // one term forced to zero:
    //
    //     metered      exposure 1.644
    //     unmetered    exposure 3.787      (ceiling 4.2)   → 2.30×
    //
    // The first version of that measurement said the term did not matter at
    // all (1.661 against 1.646). It was wrong, and it was wrong in the most
    // ordinary way: it zeroed `floodHere` from a wrapper that ran AFTER
    // `updateLights` had already folded it into `ambientIrr`, so the term was
    // never actually absent from a solve. The number in this comment before
    // that was "4.20 unmetered", which was not measured either — it was read
    // off the clamp. Both are now replaced by a figure that came out of the
    // build.
    //
    // It is added to the AMBIENT term rather than to the key because that is
    // what it is: a dense array of large sources filling most of the upper
    // hemisphere. Adding it to the sun term would also have made
    // `targetExposure`'s `keyAlt` clamp bend it by the moon's altitude, which
    // has nothing to do with a floodlight.
    // The bore occludes the sky the shader-side mask now removes (see
    // BORE_SKY_OCC), so the meter must stop counting it: with the full sky
    // ambient still in the solve, the exposure stayed pinned to open-road
    // values and the darkened bore rendered ~1.5 stops under. Scaling the sky
    // terms by the same in-bore depth the shading uses keeps meter and image
    // telling one story — inside the tunnel the lamps ARE the ambient — and
    // opens the eye exactly enough that the exterior seen through the portal
    // clips into the adaptation blaze. `boreDepth` is identically 0 off the
    // always-on venue (floodHere is 0 there in daylight, and the factor is
    // gated on floodAlways besides), so every incumbent multiplies by 1.0.
    const boreDepth = this.floodAlways
      ? clamp(this.floodHere / (FLOOD_PEAK * TUNNEL_LEVEL), 0, 1)
      : 0;
    // ── hdBoreView: the shader's exterior-view compensation state ────────
    // (see the two USER-REPORT blocks in GLSL_FLOOD_PARS). The target
    // saturates well below a pool's peak so the in-bore cadence (pools ~0.68
    // of normalised depth, gaps ~0.08) reads as "inside" throughout, and the
    // damp removes what ripple the gaps still leak. Snapped on `dirty` so a
    // scripted setTimeOfDay probe frame is immediately correct. Held at
    // exactly 1 on every venue without an always-on installation, keeping
    // both shader uses exact identities there.
    if (this.floodAlways) {
      const bvTarget = smoothstep(0.015, 0.09, boreDepth);
      this.boreView = this.dirty || this.frameDt <= 0
        ? bvTarget
        : damp(this.boreView, bvTarget, 1 / 0.45, this.frameDt);
    } else {
      this.boreView = 1;
    }
    floodUniforms.hdBoreView.value = this.boreView;
    this.ambientIrr =
      (lum(this.hemi.color.r, this.hemi.color.g, this.hemi.color.b) * dayHemi +
        skyL * 2.0 * this.ctx.scene.environmentIntensity) * (1 - 0.7 * boreDepth) +
      this.floodHere;

    // Blurred IBL carries the ambient. Under overcast it must go *up*, not down:
    // that is the whole physical story of a flat-light day — the key collapses
    // into the dome. Rain only takes a small bite for the darker, wetter world.
    this.ctx.scene.environmentIntensity =
      clamp(1.0 + cover * 0.35 - rain * 0.08, 0.55, 1.45);

    // ── cloud shading colours ────────────────────────────────────────────
    // Sunlit cloud radiance ≈ E * albedo / PI, folded into one constant.
    // The moon multiplier and the constant floor were both calibrated against
    // the old MOON_PEAK of 0.1 and the old exposure ceiling of 2.7. With a real
    // moon key and night exposure near 4.5 they turned the night cumulus deck
    // into a bright grey lid that owned the whole frame, so both come down hard.
    const cs = atmosphereUniforms.uCloudSunColor.value as THREE.Vector3;
    // 0.42 -> 0.72. Together with the ambient cut below this is the cloud deck's
    // contrast: a sunlit top has to be able to reach and pass white (nothing in
    // the whole ten-frame set does — not one pixel with R, G and B all >= 250) and
    // a shaded base has to be able to go dark, or the deck reads as "low-frequency
    // noise with no volume". At noon this puts a side-lit shell near 1.7 and a
    // shell inside the sun's forward lobe past 6, i.e. above the midday sky knee
    // and therefore clipping — deliberately. It scales with `sunI`, so an overcast
    // or night deck, where `sunI` has already collapsed, is untouched.
    //
    // The terminal white point is not mine, though: PostFX replaces the renderer's
    // operator with its own filmic curve on every tier above `low`, so if that
    // curve's shoulder asymptotes below 250 no radiance I supply will clip. What
    // this guarantees is that the *input* is 6x over mid-grey at midday.
    const litE = (useSun ? sunI : moonI * 0.35) * 0.72 + 0.003;
    cs.set(s.sunColor.r * litE, s.sunColor.g * litE, s.sunColor.b * litE);
    // Ambient on the cloud is sky *irradiance* x albedo / PI, i.e. roughly the
    // sky radiance times the cloud albedo — not a multiple of it. Rain also
    // pushes it towards neutral grey and darkens it: thick water cloud is
    // spectrally flat, and that grey-blue is the whole look of a wet day.
    //
    // Made cover-dependent rather than a flat 0.55. Scattered cumulus have dark
    // bases because there is nothing above them to bounce light back down; an
    // overcast deck is bright underneath because there is a kilometre of cloud
    // doing exactly that. One constant cannot be both, and the flat 0.55 was
    // picked for the overcast end — which is why fair-weather cumulus came back as
    // flat pale stamps. 0.385 at cover 0.35, 0.328 at cover 0.95 (unchanged).
    const ambScale = (0.28 + 0.30 * cover) * (1 - 0.42 * rain);
    const skyGrey = lum(_skyZen[0], _skyZen[1], _skyZen[2]) * 0.94;
    const dz = rain * 0.85;
    (atmosphereUniforms.uCloudSkyColor.value as THREE.Vector3).set(
      lerp(_skyZen[0], skyGrey, dz) * ambScale,
      lerp(_skyZen[1], skyGrey, dz) * ambScale,
      lerp(_skyZen[2], skyGrey, dz) * ambScale);
    // Underlight. When the sun is near the horizon it reaches the *base* of the
    // deck without going through it, which is the entire look of a dawn or dusk
    // sky: warm bellies, cool tops. The shell march cannot find this on its own —
    // it walks the sun ray horizontally through a kilometre of cloud and comes
    // back with zero — so it is fed in through the lower end of the ambient
    // gradient, which is exactly where it belongs physically.
    const lowSun = clamp(1 - Math.max(this.sinAlt, 0) * 3.2, 0, 1) * above;
    // 0.30 -> 0.20. This is a warm lift on the underside of the deck and it does
    // belong there, but at 0.30 it was 0.37 of radiance on the base of every cloud
    // at golden hour — comparable to the sunlit-top term — so the deck had no
    // top-to-base gradient left and read as one flat cream wash. That is the frame
    // the review calls "an overcast late afternoon".
    const under = sunI * 0.20 * lowSun;
    const cg = atmosphereUniforms.uCloudGroundColor.value as THREE.Vector3;
    cg.set(
      _col2.r * 0.35 + s.sunColor.r * under,
      _col2.g * 0.35 + s.sunColor.g * under,
      _col2.b * 0.35 + s.sunColor.b * under);

    // ── the deck's own radiance, for aerial perspective ───────────────────
    //
    // Aerial perspective in-scatters `uSkyLUT`, which is the CLEAR-SKY integral
    // with no cloud term in it at all, so under an overcast deck the fog was
    // being tinted with the blue sky ABOVE the cloud while the player was
    // looking at the grey underside of it. See the block in `aerialSky`; the
    // measured consequence was terrain 1.97x brighter than its own light source
    // and every rain frame reading as snow.
    //
    // Reconstructed from the same three colours the cloud march itself uses, at
    // the shell it is dominated by. `cloudsVolumetric` walks shells from the
    // BASE up and weights each by the transmittance in front of it, so for a
    // deck thick enough to matter the first shell carries almost all of the
    // radiance: hf ~ 0.15, hence the 0.32 ambient gradient position. Its sun
    // term is attenuated by the entire deck above it, which is the exp() — at
    // cover 0.8 that is 0.12 of the unshadowed value, i.e. the dark base of a
    // rain cloud, and at cover 0.15 it is 0.68, i.e. a bright fair-weather
    // cumulus underside.
    const ck = atmosphereUniforms.uCloudSkyColor.value as THREE.Vector3;
    const deckLit = (useSun ? sunI : moonI * 0.35) * 0.72 * Math.exp(-2.2 * cover) * 0.5;
    const dk = atmosphereUniforms.uAerialDeck.value as THREE.Vector3;
    dk.set(
      lerp(cg.x, ck.x, 0.32) + s.sunColor.r * deckLit,
      lerp(cg.y, ck.y, 0.32) + s.sunColor.g * deckLit,
      lerp(cg.z, ck.z, 0.32) + s.sunColor.b * deckLit);
    // How much of the sky the deck actually covers. `uCloudCover` is the noise
    // threshold, not an area fraction, and scattered cumulus leave most of the
    // dome blue — so this ramps from nothing at fair-weather cover to full at an
    // overcast lid, and rain (which is by definition a closed deck) forces it.
    atmosphereUniforms.uAerialDeckMix.value =
      clamp(Math.max(smoothstep(0.22, 0.82, cover), rain * 0.92), 0, 1);

    // ── sun / moon discs ─────────────────────────────────────────────────
    // Deliberately clipping-bright so bloom has something to grab, but bounded
    // so nothing in the chain sees an inf or overflows a half float.
    const discE = 46 * clamp(extL, 0.02, 1) * above * (1 - 0.85 * Math.pow(cover, 1.1));
    (atmosphereUniforms.uSunDiscRadiance.value as THREE.Vector3).set(
      _col.r * discE, _col.g * discE, _col.b * discE);
    // 0.55 -> 2.4. At 0.55 the disc rendered at 0.197 of radiance, which under the
    // night exposure of 4.2 lands at ~173/255 — a dull grey circle, and the review
    // recorded "no moon". The real moon's surface luminance is only about two stops
    // under a sunlit cloud, so at an exposure set for moonlit ground it must be
    // several stops over white; 2.4 puts it at ~3.9 after exposure, i.e. clipping,
    // with a real source for bloom. It is also the only guaranteed >= 250 pixel in
    // the night frame, which the presentation critic measured as having none.
    // Bounded by cover and by daylight, and its 0.53 degree solid angle makes its
    // contribution to the IBL irradiance ~1.6e-4 — nothing.
    const moonDisc = 2.4 * this.moonIllum * moonUp * (1 - cover * 0.9) *
      (1 - this.state.daylight * 0.85);
    (atmosphereUniforms.uMoonColor.value as THREE.Vector3).set(
      moonDisc * 1.0, moonDisc * 0.97, moonDisc * 0.9);
    // Coefficients cut ~2.2x against the 4.4x disc raise above, so the aureole
    // roughly doubles rather than quadrupling — the disc should read as a hard
    // clipping source with a tight halo, not as a soft glowing blob.
    (atmosphereUniforms.uMoonGlow.value as THREE.Vector3).set(
      moonDisc * 0.025, moonDisc * 0.028, moonDisc * 0.036);
  }

  private updateCamera(camera: THREE.Camera) {
    const p = atmosphereUniforms.uCamPos.value as THREE.Vector3;
    p.setFromMatrixPosition(camera.matrixWorld);
    // Kilometres above sea level, floored so the camera never sinks below the
    // atmosphere's ground shell if the terrain dips under y = 0.
    atmosphereUniforms.uCamHeight.value = Math.max(0.01, p.y * 0.001);
    this.model.camHeight = atmosphereUniforms.uCamHeight.value as number;
    this.sky.syncCamera(camera);
  }

  /** Mid-grey-target exposure from the estimated scene key luminance. */
  private targetExposure(): number {
    const s = this.state;
    const skyL = lum(_skyHi[0], _skyHi[1], _skyHi[2]);
    // Altitude of the body that is *actually* the key.
    //
    // This was `sinAlt > moonSinAlt ? sinAlt : moonSinAlt`, i.e. whichever body
    // is higher — which is not the same question. At 17.6 h (the golden-hour
    // shot) the sun is at 6.9 degrees and the moon is at 51.5 degrees, so with
    // the sun plainly carrying the frame the solve took the moon's cosine, judged
    // the ground to be receiving 6.5x more light than it is, and stopped down by
    // a full stop. Measured on the pass-03 constants, that alone cost:
    //   golden hour 1.42 -> 1.83, hero detail 1.22 -> 1.54, HUD race 1.12 -> 1.26.
    // Noon and night are unaffected (there the higher body *is* the key), so this
    // brightens exactly the low-sun frames the review calls flat and touches
    // nothing else.
    const keyAlt = s.sunIntensity > 0 && this.useSunKey ? this.sinAlt : this.moonSinAlt;
    // ── in-bore adaptation (floodAlwaysOn venue only) ────────────────────
    // Inside the tunnel the sun and most of the sky are occluded by geometry
    // this solve cannot see, so metering the full daylight key there kept the
    // exposure at open-road values and the sodium wash read ~1.5 stops too
    // dim against it. `floodHere` is exactly "how deep into the lamp chain
    // the camera is" (the bake holds irradiance only along the bore on this
    // venue), so it stands in for the occlusion: at full bore depth 60% of
    // the daylight metering is released and the eye opens onto the lamps —
    // whose own irradiance stays in ambientIrr, honestly metered, which is
    // what stops the solve over-opening. The portal ramp is smooth twice
    // over: floodHere follows the baked pools' spatial falloff, and the
    // caller damps exposure over ~1.5 s — the bright-exit bloom on the way
    // out is the tone curve's shoulder doing its job, not a pump. On a
    // floodlit (night) venue and on every incumbent `floodAlways` is false
    // and this multiplies by exactly 1.
    // 0.6 -> 0.75 of the daylight metering released at full bore depth. The
    // round-2 ask is a +1.5 EV adaptation bloom at the exit portal; through
    // the partial-adaptation solve (exposure ~ key^-0.45) the 0.6 release
    // bought only ~+0.6 EV on the exterior seen through the portal, which the
    // shoulder absorbed without visibly blooming. 0.75 lands the portal
    // roughly a stop and a quarter over the open-road metering — genuinely
    // clipping through the knee, so the exit reads as the white blaze the
    // reference footage shows — while the lamps' own irradiance stays honestly
    // metered in ambientIrr, which is what stops the solve over-opening on
    // the pools themselves.
    // Normalised by the VENUE's own peak (FLOOD_PEAK x TUNNEL_LEVEL), not the
    // stadium's: floodHere carries TUNNEL_LEVEL now, and dividing by the raw
    // FLOOD_PEAK would have quietly cut the release to a fifth.
    const boreAdapt = this.floodAlways
      ? 1 - 0.75 * clamp(this.floodHere / (FLOOD_PEAK * TUNNEL_LEVEL), 0, 1)
      : 1;
    // 0.18 mid-grey lambertian under the key light, plus the ambient dome.
    // The floor on sin(altitude) stands in for vertical surfaces (the car's
    // flanks) catching a low sun that the ground plane barely sees.
    //
    // The sky term is the *other* reason the dawn vista metered at a 165 ceiling:
    // at 0.22 it was two thirds of the whole key value in a frame that contains
    // no sky at all, so a shot looking straight down at unlit ground was being
    // exposed as if a bright sky filled it. 0.12 still stops a sky-filled frame
    // from clipping (the 07 vista is the only shot in the set framed without one)
    // and lifts the dawn ground. EXPOSURE_K is re-solved against it and against
    // the stronger sun, so a *lit* mid-grey at noon moves by under 7% — the car's
    // paint blowing out on upward panels is a live blocker elsewhere and this file
    // must not make it worse.
    const key =
      (s.sunIntensity * lum(s.sunColor.r, s.sunColor.g, s.sunColor.b) *
        clamp(keyAlt, 0.12, 1) * boreAdapt +
        this.ambientIrr) *
        (0.18 / Math.PI) +
      // 0.12 -> 0.08. At a 6.9 degree sun this term was 38 % of the whole
      // metered key in a chase frame that is four fifths ground, so the solve
      // was stopping down for a sky that occupies a corner of the image. The
      // shot exists to show the car. `boreAdapt`: in the tunnel the sky is a
      // portal-sized patch, not a dome.
      skyL * 0.08 * boreAdapt;
    // Ceiling down from 5.0. Night was already pinned to the clamp, so cutting
    // the night fill would simply have been eaten by the solve opening further —
    // and the headlight pool, which is *not* ambient, would have got brighter
    // with it and blown out harder. 4.2 holds the beam at exactly the exposure
    // pass 02 shipped while everything outside it drops ~3x.
    //
    // Rain trim: the rain frame metered like a snowfield — fields at 231-240
    // with 2% of the scene past 250 — because the solve dutifully lifts a
    // key that heavy overcast has collapsed. Real wet-weather scenes read
    // *darker* than their luminance suggests (the eye keeps a memory of the
    // clear-sky key; cameras under-expose them deliberately). 20% down at full
    // rain moves the white-out into saturated grey-wet territory without
    // touching any dry frame.
    const rainTrim = 1 - 0.2 * s.rain;
    return clamp(
      (EXPOSURE_K * rainTrim) / Math.pow(Math.max(key, 1e-5), EXPOSURE_ADAPT), 0.45, 4.2);
  }

  // ─────────────────────────────────────────────────────────────── IBL

  /**
   * Render the sky dome to a cube map and PMREM it. ~1.2 ms at 128px.
   *
   * THE TWO PROGRAMS THIS PATH HOLDS ARE ON-DEMAND, NOT LEAKED. A program census
   * taken during a driving frame attributes two never-bound programs to
   * Environment: `PMREMGenerator`'s `_cubemapMaterial` and `_blurMaterial`, both
   * created on the first `fromCubemap` and both bound only while this function
   * runs. With the default `timeSpeed` of 0 that is once at boot — hence "never
   * bound" — but `setTimeOfDay`, `setWeather` and any non-zero `timeSpeed` all
   * come back through here, and the render target is reused across calls
   * (`fromCubemap(tex, this.pmremRT)`), so nothing accumulates. Disposing the
   * generator to reclaim them would buy two programs and pay for it with a
   * shader compile in the middle of a time-of-day change. They stay.
   *
   * The third never-bound program in a driving frame is Sky's `domeMat`, for the
   * same reason and with the same verdict — see the note on it in Sky.ts.
   */
  private regenerateEnv() {
    const renderer = this.ctx.renderer;
    // The dome shares the sky's uniforms, so this captures exactly what the
    // player sees — including cloud cover, sun colour and the night sky.
    this.cubeCam.update(renderer, this.sky.captureScene);
    this.pmremRT = this.pmrem.fromCubemap(this.cubeRT.texture, this.pmremRT);
    this.envMap = this.pmremRT.texture;
    this.ctx.scene.environment = this.envMap;
    this.envTimer = 0;
    this.envDrift = 0;
    this.lastEnvSun = this.sinAlt;
    this.lastEnvCover = this.state.cloudCover;
    this.lastEnvRain = this.state.rain;
  }

  /** How far the sky has drifted from the captured envMap. */
  private measureDrift() {
    this.envDrift =
      Math.abs(this.sinAlt - this.lastEnvSun) * 1.6 +
      Math.abs(this.state.cloudCover - this.lastEnvCover) * 0.5 +
      Math.abs(this.state.rain - this.lastEnvRain) * 0.5;
  }

  // ───────────────────────────────────────────────────── material patching

  private visit(o: THREE.Object3D) {
    const anyO = o as unknown as { material?: THREE.Material | THREE.Material[] };
    const m = anyO.material;
    if (!m) return;
    if (Array.isArray(m)) {
      for (let i = 0; i < m.length; i++) this.registerMaterial(m[i]);
    } else {
      this.registerMaterial(m);
    }
  }

  /**
   * Walk the scene and patch anything new. Each material is only ever touched
   * once (`seenMats`), so a sweep over an already-patched scene is one WeakSet
   * lookup per renderable node and allocates nothing.
   *
   * This runs once per rendered frame rather than a few times a second, and that
   * is the price of the guarantee: a material must be patched before its *first*
   * draw, and "a few times a second" cannot promise that for something spawned
   * mid-frame. The cost is a strict fraction of `WebGLRenderer.projectObject`,
   * which walks the same graph immediately afterwards doing considerably more per
   * node (world matrices, frustum tests, render-list inserts, sort keys). The
   * one-shot census below prints the node count so a pathological graph is
   * visible rather than inferred.
   */
  private sweepMaterials() {
    this.sweepFrame = this.ctx.frame;
    this.patchSweeps++;
    this.ctx.scene.traverse(this.patchVisitor);
  }

  /**
   * Gate 1 — boot. `main.ts` calls `renderer.compile(scene, camera)` once every
   * subsystem has been constructed, and that call reads every material's
   * `customProgramCacheKey`. Wrapping it is the only way to be certain the sweep
   * has run first without owning main.ts, and it costs one function call, once.
   *
   * `compileAsync` is implemented in terms of `this.compile`, so it is covered.
   */
  private installCompileGate() {
    const renderer = this.ctx.renderer;
    if (typeof renderer.compile !== 'function' || this.compileGate) return;
    const orig = renderer.compile;
    this.origCompile = orig;
    const scene = this.ctx.scene;
    const gate = (
      target: THREE.Object3D,
      camera: THREE.Camera,
      targetScene: THREE.Scene | null = null,
    ): Set<THREE.Material> => {
      this.sweepMaterials();
      // Warming up a subtree that is not yet in the scene is legal and three
      // supports it; patch that too, or it would compile unpatched.
      if (target !== scene) target.traverse(this.patchVisitor);
      return orig.call(renderer, target, camera, targetScene);
    };
    this.compileGate = gate;
    renderer.compile = gate;
  }

  /**
   * Gate 2 — steady state. three fires `scene.onBeforeRender` at the top of
   * `WebGLRenderer.render`, before `projectObject` and before a single program is
   * resolved, so anything created during this frame's update phase is patched
   * before its first draw. Rate-limited to one sweep per `ctx.frame` because the
   * post chain renders the main scene more than once (n8ao's depth/normal pass).
   *
   * Chains whatever was there — including a previous copy of this gate, if a
   * subsystem has wrapped it since — so re-asserting is always safe.
   */
  private installSceneGate() {
    const scene = this.ctx.scene;
    const prev = scene.onBeforeRender;
    if (prev === this.sceneGate) return;
    // Whatever we are wrapping is what dispose puts back — if a subsystem has
    // installed its own hook since, restoring the *prototype* no-op would delete
    // it. Same rule as CascadedShadows' shadow-pass wrapper.
    this.origSceneHook = prev;
    const gate: THREE.Object3D['onBeforeRender'] = (
      renderer,
      s,
      camera,
      geometry,
      material,
      group,
    ) => {
      if (this.sweepFrame !== this.ctx.frame) this.sweepMaterials();
      // One-shot, and it early-outs on a WeakSet-cheap boolean afterwards. It
      // rides this gate rather than `update()` because main.ts renders three
      // shader-warming frames BEFORE the loop starts, and a capture harness can
      // screenshot the first of them.
      this.ensureFloodlights();
      prev.call(scene, renderer, s, camera, geometry, material, group);
    };
    this.sceneGate = gate;
    scene.onBeforeRender = gate;
  }

  /**
   * One-shot program census, in the console the capture harness already records.
   *
   * This is the number the double-compilation bug was measured in and the number
   * a regression would show up in, so print it rather than trusting that the
   * timing invariant still holds. `variants` is the sum over scene materials of
   * how many distinct programs three has filed against each — the quantity that
   * used to be 234 for 113 materials. Anything above one material-program means
   * some program *parameter* (not our cache key) changed after boot: shadow map
   * type, tone mapping, light counts, or three's own back/front double compile
   * for a double-sided transparent material.
   */
  private reportPrograms() {
    this.censusDone = true;
    const renderer = this.ctx.renderer;
    const props = (
      renderer as unknown as {
        properties?: { get(m: THREE.Material): { programs?: Map<string, unknown> } | undefined };
      }
    ).properties;
    if (!props || typeof props.get !== 'function') return;
    const mats = new Set<THREE.Material>();
    let nodes = 0;
    this.ctx.scene.traverse((o) => {
      nodes++;
      const mm = (o as unknown as { material?: THREE.Material | THREE.Material[] }).material;
      if (!mm) return;
      if (Array.isArray(mm)) {
        for (let i = 0; i < mm.length; i++) mats.add(mm[i]);
      } else {
        mats.add(mm);
      }
    });
    let variants = 0;
    let multi = 0;
    let worst = 0;
    for (const m of mats) {
      const rec = props.get(m);
      const n = rec && rec.programs ? rec.programs.size : 0;
      variants += n;
      if (n > 1) multi++;
      if (n > worst) worst = n;
    }
    const resident = renderer.info.programs ? renderer.info.programs.length : -1;
    console.info(
      `[Environment] program census after ${this.patchSweeps} patch sweeps over ${nodes} ` +
        `scene nodes: ${resident} resident programs; ${mats.size} scene materials holding ` +
        `${variants} variants; ${multi} hold more than one (worst ${worst}). ` +
        'Every candidate material is patched before renderer.compile() and before every ' +
        'render, so a material holding two variants is a program *parameter* changing after ' +
        'boot (shadow map type, tone mapping, light counts, or three\'s own back/front ' +
        'double compile for a double-sided transparent material) — not the aerial/CSM key.',
    );
  }
}
