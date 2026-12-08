/**
 * The post-processing chain.
 *
 * Pipeline (medium/high/ultra):
 *
 *   RenderPass                       scene → scene-linear HDR (half-float)
 *   N8AOPostPass        [ssao]       mid-range AO (0.3–0.75 m), half-res + denoise
 *   TemporalAAPass      [high+]      jittered TAA, Catmull-Rom history, nbhd clip
 *   EffectPass(DoF)     [dof]        far-field only, close subjects only —
 *                                    built on first cinematic frame, not at boot
 *   EffectPass(MotionBlur) [mb]      first-order camera-velocity blur, 180° shutter,
 *                                    hero-car mask holds the player car sharp
 *   EffectPass(CA, ContactOcclusion, Bloom, LensDirt+AnamorphicGlare+RainDroplets,
 *              Vignette, FilmicToneMapping+NightFloor)
 *   EffectPass(SMAA, FilmGrain+Dither)   → screen (sRGB encode happens here)
 *
 * The two occlusion terms are deliberately split by *kind* as well as by range.
 * n8ao is a horizon estimator over a 0.75 m world radius at half resolution: it
 * handles depth steps correctly, which is what a tyre standing on tarmac is, and
 * it is the term that grounds the car. ContactOcclusionEffect is a curvature
 * estimator over a screen-bounded ~16 px radius at FULL resolution, because a
 * tyre contact patch is about six full-res pixels tall and cannot survive a
 * half-res pass followed by a Poisson denoise. It responds to concavities and is
 * silent outside a convex silhouette — see the long note above CONTACT_AO_FRAG
 * for why trying to make it do n8ao's job is what produced a user-visible bug.
 *
 * On `low` the whole thing collapses to RenderPass + SMAA (+ the ~free grain and
 * dither effect, which exists purely to kill 8-bit sky banding).
 *
 * ── what this chain actually costs (measured, pass 05) ───────────────────────
 * Ultra tier, 1920×1080 viewport, backing store 1632×918 (1.50 MP). Structure
 * from hooking `renderer.setRenderTarget`/`renderer.render` and attributing
 * `renderer.info.render.calls` per pass; cost from a paired A/B on a frozen
 * scene with vsync off and a 1×1 `readPixels` per frame as a hard GPU sync.
 *
 *   passes in the composer ......... 6   (RenderPass, N8AO, TAA, MotionBlur,
 *                                         grade EffectPass, SMAA+grain EffectPass)
 *                                        — 7 before this pass; DoF is now built
 *                                          on demand, see `createDepthOfField`
 *   draw calls contributed ......... 28  of ~375 renderer draws in the frame
 *     n8ao ....... 6   (4 half-res + 1 full-res composite + 1 into the chain)
 *     TAA ........ 2   (resolve into history, publish into the chain)
 *     bloom ...... 16  (1 luminance at half-res, 8 down, 7 up — 864×486 to 7×4)
 *     grade ...... 1
 *     SMAA ....... 3   (edges, weights, blend+grain to screen)
 *
 * ── ON MEASURING THIS CHAIN AT ALL, WHICH IS HARDER THAN IT LOOKS ────────────
 * The final EffectPass is the ONLY pass that touches the default framebuffer,
 * so anything that brackets it — a CPU timer, a GPU timer on a driver that
 * resolves per command buffer, or simply disabling it — also collects the
 * frame's present and whatever backlog has not drained. Measured: disabling
 * that one pass took a 109 ms frame to 17 ms (probe82), and a per-pass
 * TIME_ELAPSED query on ANGLE/Metal attributed 20.7 ms to SMAA's `clearPass`,
 * which issues zero draw calls (probe79). Neither number is a shader cost, and
 * a report of "the SMAA+grain pass costs 15.3 ms" is one of them.
 *
 * What does work: render the pass K times per frame and fit frame time against
 * K. The present happens once regardless, the intercept absorbs it, and the
 * slope is the marginal cost of one invocation — with the signal multiplied by
 * K so it clears the noise. tools/probe83.mjs does this, with the grade pass as
 * a positive control. On the machine this was written on (whole frame 143 ms,
 * i.e. ~6× the 23.8 ms reference above, because it was shared with a Blender
 * bake) it measured: final pass 4.75 ms/invocation, bare fullscreen blit ≈ 0,
 * grain 0.4 ms, SMAA 4.9 ms, grade pass 8.9 ms. Scale those by the load if you
 * are comparing against the reference frame.
 *     motion blur  1   (only above 29 km/h; 0 in the numbers above)
 *   render-target binds ............ 39 per frame, all sources
 *   resident render targets ........ ~28 (was ~36): composer 2 + depth, TAA 2,
 *                                        bloom 16, SMAA 2, n8ao ~5 — and no
 *                                        longer DoF's 8
 *   shader programs ................ 9, every one of them bound every frame
 *   GPU cost ....................... 3.5 ms of a 23.8 ms frame (15 %)
 *     n8ao 0.5 · TAA 1.1 · bloom 0.6 · grade + SMAA ~1.3
 *
 * So the chain is real but it is not the frame. The frame is fill-bound —
 * quartering the backing store takes it from 23.8 ms to 10.8 ms, i.e. ~72 % of
 * it is proportional to pixel count — and the fill lives in the forward scene
 * pass (four PCSS cascades + IBL + aerial perspective per fragment, plus
 * foliage overdraw), not in these fullscreen quads. Deleting this entire chain
 * would buy 3.5 ms and cost the AO, the temporal resolve, the bloom, the tone
 * curve and the antialiasing; the resolution budget in Renderer.ts buys ~46 ms
 * on a Retina display and costs a fraction of one supersample. That is the
 * trade, and it is why nothing here was cut for pixels.
 *
 * ── Why tone mapping moves into the chain ────────────────────────────────────
 * Bloom, DoF and motion blur are only physically meaningful on scene-linear
 * radiance. If three tone-maps at scene-render time, a sun glint and a white road
 * line both land near 1.0 and no bloom threshold can separate them. So PostFX
 * switches the renderer to `NoToneMapping` and applies the operator at the end
 * of the chain instead — `FilmicToneMappingEffect` below, which is AgX's colour
 * science with a sigmoid whose latitude, pivot, toe and shoulder are ours.
 *
 * `renderer.toneMappingExposure` keeps working unchanged: Environment writes
 * `renderer.toneMappingExposure = state.exposure` from its physical EV100 solve,
 * and update() reads it back each frame and pushes it into the tone-mapping
 * effect (and into the bloom threshold, to keep that exposure-relative).
 */
import * as THREE from 'three';
import {
  BlendFunction,
  BloomEffect,
  ChromaticAberrationEffect,
  DepthOfFieldEffect,
  EdgeDetectionMode,
  Effect,
  EffectAttribute,
  EffectComposer,
  EffectPass,
  Pass,
  RenderPass,
  SMAAEffect,
  SMAAPreset,
  VignetteEffect,
  VignetteTechnique,
} from 'postprocessing';
// n8ao ships no type declarations (plain parcel bundle, `three` + `postprocessing`
// kept external). Its N8AOPostPass extends postprocessing's Pass, so it drops into
// the composer directly; the shape used below was read off
// node_modules/n8ao/src/N8AOPostPass.js.
// @ts-ignore -- untyped JS dependency, see note above
import { N8AOPostPass } from 'n8ao';

import { CameraMode, clamp, smoothstep } from '../core/types';
import type { GameContext, IPostFX, QualitySettings } from '../core/types';
import { textures } from '../core/Textures';
import { PREFERRED_TONE_MAPPING } from './Renderer';

// ───────────────────────────────────────────────────────── tuning constants

/**
 * Bloom threshold and knee width, both in *display-referred* terms and both
 * divided by exposure at runtime.
 *
 * The knee used to be applied raw. That was the bug behind "the night frame has
 * zero bloom on any emissive": postprocessing's luminance pass computes
 * `smoothstep(threshold, threshold + smoothing, L)`, so with the threshold
 * scaled by 1/exposure and the knee left at a fixed 0.4 linear, a night
 * exposure of ~4.5 gave a gate running from 0.16 to 0.56 — and a tail lamp
 * whose scene-linear luminance is ~0.25 landed at 8% of the way up the knee.
 * Ninety-two percent of the emissive energy never entered the bloom buffer.
 * Both ends of the knee have to move with the stop or the gate is meaningless.
 */
const BLOOM_THRESHOLD = 0.78;
const BLOOM_SMOOTHING = 0.3;
const BLOOM_INTENSITY = 0.45;
/**
 * Extra bloom at night. Night racing photography *is* emissive glare — a lens
 * flares the same way at any hour, but at night there is nothing else in the
 * frame competing with it, so the halo has to be allowed to read.
 *
 * ── why the DAY end came down (threshold 0.62 → 0.78, intensity 0.62 → 0.45) ──
 * Pass 09, third pass running: every lighting critic measures the daytime
 * cast-shadow term as near-invisible while probe27 shows the CSM sampler is
 * live. Part of that delta is veiling glare from this effect: an 8-level ADD
 * bloom whose gate opened at ~195/255 display-referred was collecting sky and
 * sunlit tarmac over much of a clear frame, and its deepest mips spread that
 * energy across the whole image — a flat additive haze that lands exactly in
 * the shadows, lifting them toward the lit tarmac and eating the few RGB codes
 * of shadow contrast the sun term produces. 0.78 opens the gate at ~204/255
 * (speculars, sun disc, lit road paint — not diffuse tarmac), and 0.45 takes a
 * third out of the veil that remains. The night product is preserved exactly:
 * 0.45 × 2.05 = 0.92 ≈ the shipped 0.62 × 1.5, and both ends of the knee still
 * scale with exposure, so night emissive halos do not move.
 */
const BLOOM_NIGHT_GAIN = 2.05;
/** Horizontal (anamorphic) glare streak drawn from the bloom buffer. */
const GLARE_STREAK = 0.4;

/**
 * Base radial chromatic aberration, in UV, at the frame edge. Deliberately
 * sub-pixel at 1080p: a lens fringe you can *identify* as a fringe is a
 * rendering fault, not a lens characteristic.
 */
const CA_BASE = 0.00026;
/**
 * Nothing at all inside this fraction of the frame radius.
 *
 * 0.32 → 0.50: at 0.32 the fringe began just inside the region the hero car's
 * rear deck and wing occupy in chase cam (d ≈ 0.37–0.5), and a ±0.5 px R/B
 * misregistration on a dark-trim-against-bright-road edge reads as isolated
 * magenta/green pixel speckle rather than as a lens — the pass-09 "purple
 * speckle along the rear deck and wing junction" finding. Real lenses fringe at
 * the field edges; the car must never sit inside the fringing zone.
 */
const CA_CENTRE_CLEAR = 0.5;

/**
 * Vignette darkness and offset, both fed to postprocessing's DEFAULT technique:
 *   colour *= smoothstep(0.8, offset * 0.799, d * (darkness + offset))
 * with `d` the UV distance from centre, so 0 at the middle and 0.707 in a corner.
 *
 * Corner attenuation, worked out by hand rather than guessed:
 *   old (0.30 / 0.36):  ×0.72  — a 28 % corner, which is a heavy 1970s vignette
 *   new (0.20 / 0.40):  ×0.88  — a 12 % corner
 * and at the middle of the top edge (d = 0.5) the new pair evaluates to exactly
 * 1.0, i.e. no attenuation at all, where the old pair still took 2 % out. That
 * matters because a critic read the top edge of the dawn vista as a letterbox
 * band; the band there is actually scene content (measured row means rise from
 * 94 at y=40 to 104 at y=0, so the top of that frame is *brighter* than the rows
 * below it, not darkened), but a vignette that reaches the edge midpoints at all
 * invites the reading.
 */
const VIGNETTE_DARKNESS = 0.2;
const VIGNETTE_OFFSET = 0.4;

/**
 * Film grain amplitude in *display* (post-OETF) units, i.e. 0.006 ≈ ±0.8/255 at
 * the midtone peak. The previous value was authored in scene-linear units and
 * applied at full strength wherever luminance was low, which put ±4-8/255 of
 * boiling speckle over every shadow in the game. See FILM_GRAIN_FRAG.
 *
 * 0.010 → 0.006, pass 09: the materials critic measured "a uniform
 * high-frequency luminance dither on every surface" at 2× zoom and read it as
 * the *material* signature — when every surface carries the same ±1.3-code
 * noise, albedo and normal detail stop being what the eye locks onto. The
 * banding kill does not depend on this term: the separate ±½ LSB blue-noise
 * dither below (grain.y) is unchanged.
 */
const FILM_GRAIN = 0.006;

/**
 * SMAA edge-detection threshold, in the *encoded* units the algorithm specifies
 * it in, once `useEncodedEdgeDetection` has put the taps there.
 *
 * SMAA's own documentation calls 0.1 "a reasonable value that catches most
 * visible edges" and 0.05 "rather overkill — catch 'em all". This sits at the
 * generous end of that range because the game is judged on still frames and
 * because TAA, which handles everything SMAA would otherwise be needed for, is
 * only present on `high` and `ultra`.
 */
const SMAA_EDGE_THRESHOLD = 0.05;
/**
 * Fallback for the case where the shader patch does not apply — a postprocessing
 * upgrade that reshapes `edge-detection.frag` would leave the taps LINEAR, and
 * an encoded threshold in a linear buffer detects almost nothing and silently
 * turns the antialiaser off. This is the value that was shipped before the
 * patch existed, so failing to patch degrades to exactly the old behaviour
 * rather than to a broken one.
 */
const SMAA_EDGE_THRESHOLD_LINEAR = 0.022;

/**
 * Prepended to SMAA's edge-detection fragment shader by
 * `useEncodedEdgeDetection`.
 *
 * `hdEdgeEncode` is a gamma-2.0 curve with the sRGB transfer function's linear
 * toe. The toe is not decoration: a bare `sqrt` has unbounded slope at zero, so
 * the ±1-code sensor noise in a night sky — which is *below* the toe, where the
 * real sRGB curve is linear with slope 12.92 — would be amplified into edges
 * across the whole upper half of every night frame, which is the precise
 * failure this change exists to remove. The two segments meet exactly:
 * `20 · 0.0025 == sqrt(0.0025) == 0.05`.
 *
 * (No backticks and no GLSL reserved words in here — `sample`, `input`,
 * `output`, `filter`, `patch` and `half` have all broken this build before.)
 */
const SMAA_EDGE_ENCODE_GLSL = /* glsl */ `
vec3 hdEdgeEncode(const in vec3 c) {
  vec3 v = clamp(c, 0.0, 1.0);
  return mix(v * 20.0, sqrt(v), step(0.0025, v));
}
vec3 hdEdgeTap(sampler2D tex, const in vec2 uv) {
  return hdEdgeEncode(texture2D(tex, uv).rgb);
}
`;

/**
 * Rewrite SMAA's edge-detection shader so every colour tap is perceptually
 * encoded before the difference is taken. See the long note at the call site.
 *
 * This is deliberately a *textual* patch on `edgeDetectionMaterial`, which is a
 * plain `THREE.ShaderMaterial` whose `fragmentShader` is a writable string. The
 * alternative is forking `SMAAEffect`, which means owning postprocessing's
 * weights pass, area/search textures and preset table forever in order to change
 * six texture fetches.
 *
 * It returns whether it applied, and the caller keeps the old linear threshold
 * if it did not. A patch that silently matches nothing is the failure mode that
 * cost this project three misattributed ablations (HANDOFF §6.3), so the match
 * count is checked rather than assumed, and a miss is reported.
 */
function useEncodedEdgeDetection(smaa: SMAAEffect): boolean {
  const mat = smaa.edgeDetectionMaterial as unknown as THREE.ShaderMaterial;
  const src = mat.fragmentShader;
  if (typeof src !== 'string' || src.indexOf('hdEdgeTap') >= 0) return false;
  // Only the colour taps. `depthBuffer` and `predicationBuffer` are sampled by
  // the same shader and must stay in their own spaces.
  const tap = /texture2D\(\s*inputBuffer\s*,/g;
  const hits = src.match(tap);
  // COLOR and LUMA detection both take six taps; DEPTH takes none and is not a
  // mode this chain uses. Fewer than six means the shader is not the one this
  // patch was written against.
  if (hits === null || hits.length < 6) {
    console.warn(
      `[PostFX] SMAA edge-detection shader has ${hits === null ? 0 : hits.length} colour taps, ` +
      `expected 6 — leaving it unpatched and falling back to the linear threshold. ` +
      `postprocessing's edge-detection.frag has probably changed shape.`,
    );
    return false;
  }
  mat.fragmentShader = SMAA_EDGE_ENCODE_GLSL + src.replace(tap, 'hdEdgeTap(inputBuffer,');
  mat.needsUpdate = true;
  return true;
}

/** Lens-dirt is a whisper: it exists to sell the lens, not to be seen. */
const LENS_DIRT_INTENSITY = 0.09;

// ── tone curve ──────────────────────────────────────────────────────────────
// TONE_MIN_EV / TONE_MAX_EV are *absolute* log2 scene-linear values, not stops
// relative to middle grey — `toneCurveParams` derives the pivot from
// log2(TONE_PIVOT_LIN), so the latitude is [2^MIN, 2^MAX] in post-exposure
// radiance. The previous comment here described them as relative and the
// numbers were chosen on that reading, which is how the white point ended up
// seven stops over grey.
//
// ── why the ceiling came down from +4.5 to +1.5 ──────────────────────────────
// Measured over all ten pass-03 captures (HUD rectangles excluded): not one
// pixel in the set had all three channels ≥ 250, and the single brightest
// channel value anywhere in the midday frame was 216/255. Two independent
// causes, both fixed here:
//
//  1. The ceiling was 2^4.5 = 22.6 scene-linear, i.e. +6.97 EV over middle
//     grey. Nothing this scene renders is that bright — the brightest pixel in
//     the noon frame measures ≈1.8 scene-linear, or +3.35 EV — so the image
//     only ever used the bottom two thirds of the sigmoid and the shoulder was
//     never reached. 2^1.5 = 2.83 linear is +3.98 EV over grey, which is where
//     a photographic white point actually sits: a 90 % white card in direct sun
//     (+2.3 EV) lands at 209, a specular glint clips, and everything above
//     +4 EV is paper white with the shoulder doing the roll-off into it.
//  2. The highlight-desaturation target was tinted warm *in the AgX working
//     space* and stayed tinted at the ceiling, so a fully saturated neutral
//     came out (255, 254, 248) — the blue channel was structurally incapable of
//     reaching 250. See TONE_MAP_FRAG, where the tint now fades to neutral.
//
// Verified numerically before shipping (neutral ramp, exposure 1, display codes):
//   EV      −4    −3    −2    −1     0    +1    +2  +2.5    +3  +3.5    +4
//   old      9    28    52    82   118   154   184   199   208   219   228
//   +1.5     8    25    49    80   119   161   201   220   235   247   255
//   +0.95    6    23    46    78   119   164   205   224   242   255   255
// Middle grey is held at 119 (the noon frame's measured p50 is 115, so the
// median of the image does not move); everything above +1 EV gains 7–27 codes
// and the top of the range now genuinely clips.
//
// ── why the ceiling came down AGAIN, +1.5 → +0.95 (pass 09) ─────────────────
// The +1.5 ceiling (2.83 linear, +3.98 EV over grey) was placed from the
// argument above — but the scene's real maxima never rose to meet it. Measured
// over the pass-09 captures (HUD excluded): max channel 246 in the noon frame,
// 252 at golden hour, and the brightest scene radiance still ≈1.8 linear
// (+3.32 EV), which this curve lands at exactly 241. Three passes running, the
// presentation critic has measured "no scene pixel reaches white; every 255
// belongs to HUD text". A white point nothing ever reaches is not a shoulder,
// it is a cap. 2^0.95 = 1.93 linear (+3.42 EV over grey) sits just above the
// measured scene maximum: the noon max now lands at 252 and anything the bloom
// pass lifts over it (sun glints, the sun disc, retroreflectors) genuinely
// clips to 255 through the shoulder's zero-slope landing.
//
// The trade, stated honestly: pixels between 1.93 and 2.83 linear used to keep
// a 244–255 gradient and now clip flat. In clear weather nothing lives there
// (that is the whole point); in fog/white-out frames it widens the flat-white
// band by ~0.55 EV. The fog white-out is a scene-radiance defect (ground fog
// carries full sky brightness — sky-lighting's finding), and holding every
// clear frame 14 codes short of white to soften it was the wrong side of the
// trade. The toe steepens fractionally (−4 EV: 8 → 6), which is the direction
// the flat-shadow findings want in daylight; night legibility is handled by
// the explicit NIGHT_TOE_LIFT below, not by the latitude.
const TONE_MIN_EV = -10.5;
/**
 * Scene-linear white point, log2.
 *
 * 0.95 -> 1.6 (1.93 -> 3.03 linear, +4.07 EV over grey).
 *
 * The 0.95 value was placed by measuring the brightest pixel in a set of DRY,
 * CLEAR captures (~1.8 linear) and putting the ceiling just above it, on the
 * argument that a white point nothing reaches is a cap rather than a shoulder.
 * The argument is right and the number was still wrong, because the frames it
 * was measured from are the ones with the least dynamic range in the set. A
 * sunrise sky, a specular sun path, a cloud top inside the solar lobe and a
 * floodlight lens all sit several stops above that, so the effect of the low
 * ceiling was to hard-clip the four things in the game that are supposed to be
 * bright — 13.6 % of the whole Thornbury dawn frame at >= 253.
 *
 * At 1.6 a 90 % white card in sun lands at 208 instead of 217 and mid-grey does
 * not move at all (the pivot is held by construction). Everything the previous
 * ceiling turned into paper now lives on the curve, and the asymptotic knee
 * below carries whatever is still above it.
 */
const TONE_MAX_EV = 1.6;
/**
 * Where the hyperbolic soft-ceiling starts, in normalised latitude units. See
 * the block in TONE_MAP_FRAG. 0.90 leaves the bottom 90 % of the encoded range
 * — everything up to ~1.2 EV under the white point — completely untouched.
 */
const TONE_KNEE = 0.90;
/** Scene-linear middle grey, and where it should land on the display. */
const TONE_PIVOT_LIN = 0.18;
const TONE_PIVOT_OUT = 0.465;
/**
 * Slope through the pivot, in log-encoded units. Must exceed the mean slope of
 * the region above the pivot or there is no shoulder left to roll off into;
 * `toneCurveParams` asserts that.
 *
 * With the narrower latitude this solves to shoulder = 1.24 and toe = 2.88 —
 * a real shoulder (highlights compress; a rim light rolls into white over about
 * a stop and a half rather than hitting the ceiling flat) and a toe steep
 * enough that −4 EV reaches code 8.
 */
const TONE_PIVOT_SLOPE = 2.0;
/** AgX desaturates on the way through the sigmoid; put a little back. */
const TONE_SATURATION = 1.1;
/**
 * Highlight desaturation strength through the shoulder. Real emulsion and real
 * sensors both lose chroma as a channel saturates, which is what makes a hot
 * area read as *light* rather than as a coloured patch. Without it the shoulder
 * holds full saturation right up to the ceiling and then stops dead.
 */
const TONE_HL_DESAT = 0.42;
/** Where the desaturation starts, as a fraction of the way from pivot to white. */
const TONE_HL_START = 0.3;
/**
 * Display-referred black pedestal at night, faded in with `1 − daylight`.
 *
 * Pass-09 blocker: the night frame's median pixel is 2/255 and 61 % of the
 * frame sits below 5/255 (measured) — the scene outside the beam is crushed to
 * unreadable black. The proper fixes (a headlight cone that actually lights
 * the driving line, a moon/sky ambient term) belong to the vehicle and
 * sky-lighting owners; what the tone curve owes the frame is a floor: real
 * night footage never hits 0 because atmosphere, sensor pedestal and lens
 * flare keep a faint veil over everything. Applied in display space as
 * out = lift + out·(1 − lift), so 0.02 puts the deepest black at ~5/255 and
 * lifts the measured median from 2 to ~7 while moving nothing above the toe.
 * Exactly 0 in daylight by construction (scaled by the night fraction).
 */
const NIGHT_TOE_LIFT = 0.02;
/**
 * Display-referred black-point restore at golden hour on the street venue,
 * scaled by `Environment.goldenPunch` (0 everywhere but a low clear sun on a
 * `street: true` venue — read duck-typed, same subsystem owner).
 *
 * The Monte Carlo hero was measured "milky and colorless — blacks are lifted
 * grey": marine haze in-scatter is an ADDITIVE veil, a floor under every pixel
 * past the near ramp, and no exposure change can remove a floor (it re-scales
 * it). The scene-side fix (Environment's haze re-split) removes most of the
 * veil; this removes the remainder exactly where the venue's identity depends
 * on deep raking shadows. Applied as out = (out − d) / (1 − d) in display
 * space: black-point down by d, white fixed, everything between gains ~1/(1−d)
 * of slope — contrast, not darkness. 0.03 puts the deepest veil at 0 and costs
 * a mid-grey under 4 codes. Exactly 0 whenever goldenPunch is 0 (all four
 * incumbents, noon, night, overcast, rain), where the shader line is an IEEE
 * identity — and NIGHT_TOE_LIFT cannot fight it, because goldenPunch carries a
 * daylight factor and nightLift carries (1 − daylight).
 */
const GOLDEN_BLACK_DIG = 0.03;

/**
 * Speed window that drives every motion-dependent uniform, in m/s.
 * 8 m/s ≈ 29 km/h (nothing happens below), 78 m/s ≈ 280 km/h (saturated).
 */
const SPEED_LO = 8;
const SPEED_HI = 78;

/** Reference exposure time the motion blur is normalised to (60 fps frame). */
const REF_DT = 1 / 60;

/**
 * Shutter gain. 1.0 = a 360° shutter (blur length exactly equals the per-frame
 * screen displacement); 0.5 is the cinematic 180° shutter.
 *
 * This was 1.8 — a 648° shutter, i.e. three and a half times more blur than a
 * film camera can physically produce — and every critic in pass 02 led with it.
 * A 180° shutter is the correct physical answer and it is what the reference
 * (Forza's own photo/replay capture) uses.
 */
const SHUTTER_GAIN = 0.5;

/**
 * Cap on blur length in UV, ramped by speed.
 *
 * ── why a fixed cap was worse than no cap ────────────────────────────────────
 * Pass 02 shipped 0.045 UV (86 px at 1920) and every critic led with the smear.
 * Pass 03 shipped a fixed 0.0085 UV (16 px) — and because the analytic streak
 * length at 190 km/h is 0.08 UV at the bottom of the frame, i.e. ten times the
 * cap, the cap was saturated across the entire lower frame at *every* speed
 * above ~60 km/h. A saturated cap is a constant: the blur stopped being a
 * function of speed at all, which is exactly the pass-03 finding ("entirely
 * disconnected from speed").
 *
 * So the cap itself carries the speed ramp and the shutter gain sets the
 * physical length below it. Streak at the bottom-centre of a 1920×1080 frame,
 * measured off the shader by hand:
 *      0 km/h  →   0 px   (strength is exactly 0 below SPEED_LO)
 *    100 km/h  →   7 px vertical / 13 px horizontal
 *    200 km/h  →  19 px vertical / 34 px horizontal
 * near-zero, subtle, unmistakably directional — and radial about the focus of
 * expansion, because the term that dominates is the ndc·dz parallax.
 *
 * ── pass 09: the ceiling halves, 0.022 → 0.012 ──────────────────────────────
 * Three critics measured the same thing from different lenses: at 176–188 km/h
 * the cutting walls "liquefy" into wiper-mark streaks, and the strength should
 * "roughly halve". At the old ceiling the cap saturated across the whole lower
 * frame and both walls from ~120 km/h up (the analytic streak at the wall
 * exceeds the cap well before that), so the visible artefact WAS the cap.
 * 0.012 UV is 23 px at 1920 — still unmistakably directional, still
 * speed-ramped from 6.7 px at the LO end, but the world stays legible while it
 * streaks. The car itself is no longer part of this trade at all — see the
 * hero mask below.
 */
const MB_BLUR_UV_LO = 0.0035;
const MB_BLUR_UV_HI = 0.012;

/**
 * Extra gain on the *radial* (forward-parallax) half of the velocity at speed.
 *
 * The `ndc · camDelta.z / w` term is already radial about the focus of
 * expansion by construction — it is the only part of the reconstruction that
 * grows toward the frame edge and vanishes at the vanishing point, which is
 * precisely the "radial component centred on the vanishing point" the review
 * asked for. It just needs to grow faster than linearly with speed to read, so
 * it gets its own gain ramped over 80 → 250 km/h.
 */
const MB_RADIAL_GAIN = 1.15;
const MB_RADIAL_LO = 22;
const MB_RADIAL_HI = 69;

/**
 * Separate, tighter cap on the *rotational* component, as a fraction of the
 * current blur cap.
 *
 * The rotation term is depth-independent: it displaces the sky, the horizon and
 * the tarmac under the nose by exactly the same amount. In a chase camera the
 * rig yaws continuously to follow the car, so this term was applying a uniform
 * isotropic smear over the whole frame at all times, on top of the parallax
 * streak that is the part that actually reads as speed. Clamping it keeps
 * mid-corner sweep without dissolving the road texture.
 */
const MB_ROT_FRACTION = 0.22;

/**
 * The hero-car mask: half-extents (metres) of the ellipse projected around the
 * player car, the depth tolerance either side of the car's own depth, and how
 * much of the blur is removed inside it.
 *
 * ── the pass-09 blocker this exists for ─────────────────────────────────────
 * "The player car is smeared into an orange-red mush while the guardrail posts
 * stay crisp." The analytic reconstruction assumes every pixel is static
 * world; the one object that assumption is always wrong for is the car, which
 * travels *with* the camera and must be tack sharp. The old defences did not
 * actually cover it: the near-depth fade ends at 5 m and a chase camera holds
 * the car at 5.5–8 m, and the optical-centre hold protects r < 0.17 NDC while
 * the car's body spans r ≈ 0.1–0.85 (it sits in the lower half of the frame,
 * not at the vanishing point). So the car sat in exactly the released band.
 *
 * The fix is the one every racer without a velocity buffer ships: project the
 * car's bounding volume each frame and hold that region of the frame still.
 * The ellipse is paired with a *depth band* around the car's own view depth so
 * the cliff wall or a rival visible past the car's silhouette keeps its full
 * streak — only pixels that are both inside the ellipse and near the car's
 * depth are held. The road immediately beside the car shares its depth and
 * loses some streak inside the ellipse; that is the correct price, and the
 * smoothstep falloff turns it into a focus gradient rather than a stencil.
 */
const MB_HERO_RX = 2.7;
const MB_HERO_RY = 1.7;
const MB_HERO_DEPTH_TOL = 3.0;
const MB_HERO_KEEP = 0.94;

/**
 * Depth tolerance for per-tap rejection, metres: `MB_DEPTH_TOL.x` absolute plus
 * `MB_DEPTH_TOL.y` × the centre pixel's depth.
 *
 * A tap that sits significantly *behind* the pixel being reconstructed was
 * occluded for the whole shutter interval and must not contribute — that is the
 * difference between the road streaking up to the car's silhouette and the road
 * streaking *over* it. Taps in front are kept: a foreground object sweeping
 * across the pixel genuinely does occlude it.
 */
const MB_DEPTH_TOL_ABS = 0.6;
const MB_DEPTH_TOL_REL = 0.05;

/**
 * Depth window (metres) over which motion blur ramps in, plus the floor the
 * 1/w parallax term is clamped to.
 *
 * This used to start at 3.5 m and finish at 12 m, which is exactly the slab the
 * foreground tarmac occupies in chase cam — so the one part of the frame moving
 * fastest past the lens was the one part guaranteed to stay pin sharp. The
 * window is now tight enough to only protect what is genuinely in the camera's
 * lap, and the *radial* mask below takes over the job of keeping the car crisp.
 */
const MB_NEAR_START = 1.5;
const MB_NEAR_END = 5.0;
const MB_MIN_DEPTH = 0.7;

/**
 * Blur retained at the optical centre, and the NDC radii over which the
 * protection ramps out.
 *
 * The hero car occupies the centre of the frame in every driving camera and in
 * all ten capture shots. It travels *with* the camera, so its true screen
 * velocity is near zero while the analytic static-world reconstruction says it
 * is moving as fast as the road under it. Holding the middle ~20 % of the frame
 * essentially sharp is both physically right for the subject and what every
 * racing game does for readability.
 */
const MB_CENTRE_KEEP = 0.07;
const MB_CENTRE_R0 = 0.17;
const MB_CENTRE_R1 = 0.62;

/**
 * A camera delta larger than `MB_CUT_SPEED · dt` is a cut/teleport, not motion.
 * Expressed as a speed rather than a distance because a fixed 3 m threshold
 * silently disables the effect entirely once the frame time gets long — at
 * 19 fps and 210 km/h the camera legitimately moves 3.05 m between frames.
 */
const MB_CUT_SPEED = 150;

// ── temporal antialiasing ───────────────────────────────────────────────────

/**
 * Minimum weight given to the current frame, i.e. 1 − feedback. 0.14 is a
 * six-to-seven frame convergence window, enough for an 8-phase Halton jitter to
 * resolve Scatter's dither cross-fade into a real fade.
 *
 * ── this pass's root-cause fix ───────────────────────────────────────────────
 * The dominant "everything is mush" defect in pass 03 was here, not in the
 * motion blur or the depth of field. A 0.9-feedback accumulator that resamples
 * its history through a *bilinear* fetch every frame is an IIR low-pass whose
 * impulse response is the bilinear kernel convolved with itself ~10 times, and
 * it is elongated along the screen-space reprojection direction. That is
 * exactly the reported signature: a 0 km/h orbit frame measuring blurrier than
 * a 193 km/h chase frame, with *directional* smear on stationary trees, while
 * the DOM-composited HUD in the same PNG stays razor sharp. Measured over the
 * ten captures: single-pixel luminance features per megapixel were 26 000–36 000
 * inside the HUD rectangles and 0–12 in the 3D image.
 *
 * The fix is not to throw the accumulation away — Scatter needs it — it is to
 * stop resampling with a blur. `fetchHistory()` below is a 5-tap Catmull-Rom
 * fetch, which is the standard remedy and is nearly resolution-preserving; the
 * four extra taps are paid for by dropping the neighbourhood statistics from a
 * 9-tap box to a 5-tap cross. Net texture-fetch count is unchanged.
 */
const TAA_ALPHA_MIN = 0.14;
/**
 * Neighbourhood clip width in standard deviations. Widened from 1.35 because
 * the statistics now come from 5 samples rather than 9, so the estimator's
 * variance is higher and a tight sigma would reject valid history and reveal
 * the jitter as flicker.
 */
const TAA_CLIP_SIGMA = 1.5;
/** Unsharp amount applied to the current sample to offset resolve softening. */
const TAA_SHARPEN = 0.2;
/**
 * Extra current-frame weight added in proportion to how far this pixel travelled
 * on screen since the last frame, and the pixel span over which it ramps in.
 *
 * Reprojection is only correct for the static world; anything that moves
 * relative to it (the car, rivals, spinning wheels, the camera easing into a
 * new orbit pose during a capture) has invalid history, and the further a pixel
 * has moved the more likely it belongs to that set. Distant geometry moves under
 * a pixel per frame and keeps the full accumulation; the near tarmac at 200 km/h
 * moves ~50 px and falls back to a two-frame window.
 */
const TAA_MOTION_ALPHA = 0.24;
const TAA_MOTION_PX_LO = 1.5;
const TAA_MOTION_PX_HI = 16.0;
/** Length of the Halton(2,3) jitter sequence. */
const TAA_PHASES = 8;

// ── contact occlusion ───────────────────────────────────────────────────────

/**
 * Short-range screen-space contact darkening: world radius (metres), strength,
 * the hardest darkening it may ever apply, and the depth beyond which it stops.
 *
 * This exists because half-resolution GTAO physically cannot resolve a tyre
 * contact patch. n8ao runs at 960×540 and then Poisson-denoises; the wedge where
 * rubber meets tarmac in the review's shot 09 is about six full-res pixels tall,
 * i.e. three AO pixels, i.e. inside the denoise kernel. The review measured the
 * tarmac *under* the car as the same value as the tarmac beside it, and that is
 * why. This term runs full-res, after the temporal resolve (it is a
 * deterministic function of depth, so it neither needs nor wants temporal
 * filtering).
 *
 * `CAO_RADIUS` is what the sample disc *wants* in world units; what it actually
 * gets is bounded by CAO_MAX_RADIUS_FRAC below, so beyond ~19 m the world radius
 * binds and nearer than that the screen cap does. Everything the disc cannot
 * reach is n8ao's 0.75 m horizon pass, which is a horizon estimator and handles
 * that band correctly.
 */
const CAO_RADIUS = 0.32;
/**
 * Strength and ceiling. These two were set numerically, not by eye, because the
 * obvious values make the term binary: each of the three pairs contributes up to
 * `strength / 3`, so at strength 1.8 a *single* occluded pair already exceeds a
 * 0.6 ceiling and every crease in the frame lands on exactly the same value —
 * a hard-edged stencil rather than occlusion. At 0.8 one pair gives 0.27 and two
 * give 0.53 (clipped to 0.5).
 *
 * Response measured on a synthetic ray-traced depth field (road plane + a wheel
 * resting on it, fov 46°, 1600×900, road at 6.1 m — the framing of the user's
 * screenshot). Per-pair occlusion, and the whole-effect darkening:
 *   plane, tilt 0–84° from fronto-parallel     0.0000  (exactly, see below)
 *   90° concave corner                         1.0000  (26.7 % darkening)
 *   120° concave corner                        0.9230  (24.6 %)
 *   150° concave corner                        0.2649  ( 7.1 %)
 *   pair straddling a 0.40 m silhouette step   0.0000  ( 0.0 %)
 *   road beside a rear tyre (the user's bug)   0.0000  ( 0.0 %)
 *   road in the tyre/road contact wedge                (11.1 % mean)
 */
// 0.8 -> 1.15 and 0.5 -> 0.62.
//
// Measured by the review at the shot-08 framing: tarmac immediately under the
// sill 60.6 against 66.2 three metres away, i.e. a 9 % dim where this term is
// configured for up to 50 %, and a horizontal scan across 1,650 px of road with
// no darkening anywhere. "Everything floats" was the finding, and a contact
// gradient at every ground junction was named the cheapest single fix available.
//
// Deliberately a change to AMPLITUDE ONLY. Every threshold (CAO_RANGE_*,
// CAO_OCC_*, the grazing correction) is untouched, so the shape of the response
// — and therefore the regime in which it once painted transverse rungs on the
// distant road — is exactly as validated; only the depth of an already-correct
// wedge moves. The far-field band amplitude that fix drove to 0.12-0.30 display
// codes goes to 0.17-0.43, which is still under a code and a half.
const CAO_STRENGTH = 1.15;
const CAO_MAX_DARK = 0.62;
const CAO_MAX_DEPTH = 220;
/**
 * How much of the grazing-angle correction each threshold takes, 0..1.
 *
 * The two thresholds are not the same kind of quantity. `resp` reacts to
 * curvature measured ALONG the surface, so it genuinely needs the along-surface
 * reach rEff/sin(theta) — that is the fix for the transverse rungs on the
 * distant road (USER_BUGS.md #13). `gate` is a RANGE test on how far the
 * occluder sits along the VIEW RAY, so its natural unit is the lateral radius;
 * widening it by the same ~25x at grazing angles lets the background beside a
 * silhouette register as an occluder, which paints a dark halo around every car.
 * Shipping 1.0/1.0 did exactly that and the user caught it immediately.
 */
const CAO_GRAZE_GATE = 0;
const CAO_GRAZE_RESP = 1;
/**
 * Cap on the sample disc as a fraction of frame HEIGHT, applied to the radius in
 * PIXELS so the disc is circular on screen by construction.
 *
 * The old cap was `clamp(radUv, texelSize*1.5, vec2(0.05))` — a per-component
 * clamp in UV. A UV unit is `resolution.x` pixels across and `resolution.y`
 * pixels down, so on a 1600×900 buffer that capped x at 80 px and y at 45 px,
 * and at 46° fov the y component saturates from 4.6 m out while x does not. The
 * disc was therefore squashed into an ellipse whose horizontal axis reached
 * twice as far as the other two axes — which is exactly why the user's artefact
 * had *two* distinct vertical edges (measured at 49 px and 28 px from the wheel;
 * predicted 55.6 px and 27.8 px).
 *
 * 1.8 % of frame height is 16 px at 900 and 19 px at 1080. That is deliberately
 * tight: the feature this term exists to resolve is ~6 px tall, and the residual
 * this term can leave around any silhouette is bounded by exactly this radius.
 * Effective world radius: 0.09 m at 6 m, 0.05 m at 3 m, 0.32 m at 19 m and
 * beyond (where CAO_RADIUS binds instead).
 */
const CAO_MAX_RADIUS_FRAC = 0.018;
/**
 * How much of the pair's *one-sidedness* is subtracted before the response.
 * 1.0 makes a pure depth step contribute exactly zero; lowering it re-admits
 * step response and, with it, the silhouette halo this constant exists to kill.
 */
const CAO_BALANCE = 1.0;
/**
 * Range gate on the implied occluder elevation, in units of the sample radius
 * actually in force. Full weight below 0.8 r, nothing above 2 r — the old guard
 * was `step(3 r, ...)`, i.e. three times the sample radius AND a hard edge by
 * construction.
 */
const CAO_RANGE_LO = 0.8;
const CAO_RANGE_HI = 2.0;
/**
 * Response window on the balanced second difference, also in units of the radius
 * in force. Unchanged from the previous tuning (it was `rNear*0.10 … rNear*1.25`
 * with `rNear = 0.55 r`), so a genuine concave crease responds exactly as it did.
 */
const CAO_OCC_LO = 0.055;
const CAO_OCC_HI = 0.6875;
/**
 * Radians of per-pixel rotation applied to the three-axis basis.
 *
 * The basis period is 60° (the three axes are lines, not vectors), so π/3 would
 * be a full randomisation. It is deliberately much smaller. Measured over the
 * 141×91 px window around the wheel, mean |value − mean(4-neighbours)| — i.e.
 * how much per-pixel sparkle the term injects — against the mean darkening:
 *   0.00 rad   mean 1.39 %   HF 0.37 %   |dx|/|dy| 0.38   (axis-coherent)
 *   0.20 rad   mean 1.43 %   HF 0.75 %   |dx|/|dy| 0.82
 *   1.05 rad   mean 1.53 %   HF 1.80 %   |dx|/|dy| 1.07   (pure noise)
 * A full rotation trades a coherent artefact for a checkerboard, and there is no
 * denoiser downstream of this effect to absorb it (it runs after the temporal
 * resolve, on purpose). 0.2 rad is enough to make |dx| and |dy| comparable —
 * i.e. no dead-straight vertical edge can survive — while adding half the
 * high-frequency energy the shipped version already had at eight times the
 * amplitude.
 */
const CAO_ROT = 0.2;

// ───────────────────────────────────────────────────────── module scratch
// Every one of these is written in a hot path; none may be allocated per frame.

const _camDelta = new THREE.Vector3();
const _prevPos = new THREE.Vector3();
/** Hero-car position in view space, for the motion-blur mask. */
const _heroView = new THREE.Vector3();
const _camInv = new THREE.Matrix4();
const _prevQuatInv = new THREE.Quaternion();
const _relQuat = new THREE.Quaternion();
const _quatInv = new THREE.Quaternion();
const _size = new THREE.Vector2();
const _focusPoint = new THREE.Vector3();
/** Unjittered view-projection of the *previous* frame, for TAA reprojection. */
const _prevViewProj = new THREE.Matrix4();
/** Scratch for this frame's unjittered view-projection before it becomes prev. */
const _viewProj = new THREE.Matrix4();
/** prevViewProj × cameraMatrixWorld, i.e. view-space → previous clip space. */
const _reproj = new THREE.Matrix4();
const _jitter = new THREE.Vector2();

/** Read the pixel size of a procedural texture (canvas-backed). */
function texSize(t: THREE.Texture, fallback: number): number {
  const img = t.image as { width?: number } | null;
  return img && typeof img.width === 'number' && img.width > 0 ? img.width : fallback;
}

// ═══════════════════════════════════════════════════ custom effect: motion blur

/**
 * Note on the loop bounds: MB_SAMPLES is a preprocessor constant so the loop is
 * fully unrolled by the driver. Taps that fall outside the frame are *dropped and
 * the weights renormalised* rather than clamped — clamping is what produces the
 * classic streaked border, and it is the single most common way camera motion
 * blur gives itself away.
 */
const MOTION_BLUR_FRAG = /* glsl */ `
uniform vec3 camDelta;
uniform vec2 focal;
uniform vec2 rotShift;
uniform vec4 tuning;      // (strength, maxBlurUv, maxRotUv, radialGain)
uniform vec3 nearFade;
uniform vec3 centre;      // (keepAtCentre, rampR0, rampR1)
uniform vec2 depthTol;    // (absolute metres, fraction of centre depth)
uniform vec4 heroNdc;     // (centre x, centre y, 1/radius x, 1/radius y) in NDC
uniform vec2 heroDepth;   // (car view depth m, 1/depth tolerance); y <= 0 disables
uniform sampler2D noiseTex;
uniform vec2 noiseScale;
uniform vec2 noiseOffset;

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {

  if (tuning.x <= 0.0) { outputColor = inputColor; return; }

  // getViewZ() is negative in front of the camera; w is positive linear depth.
  float w = -getViewZ(depth);

  vec2 ndc = uv * 2.0 - 1.0;
  float r = length(ndc);

  // Near-field protection, but only where the hero car actually is.
  //
  // There is no per-object velocity buffer here, so the shader assumes every
  // pixel belongs to the static world. That assumption is wrong for exactly one
  // object — the car, which travels with the camera — and it owns the middle of
  // the frame in chase, hood, bumper and cockpit. Masking purely by depth also
  // protects the tarmac beside and beneath it, which sits at the same depth and
  // is precisely what has to streak. So the depth mask is *partially* released
  // at the periphery, where nothing belonging to the car can be.
  //
  // This used to be a hard max() with a radial term, which meant the near-field
  // protection was switched off entirely outside r = 0.92 — that is what
  // reduced the foreground verge in the dawn vista to a horizontal smear. A
  // weighted release keeps some protection everywhere.
  float edge = 0.6 * smoothstep(0.45, 1.05, r);
  float nearMask = min(1.0, max(smoothstep(nearFade.x, nearFade.y, w), edge));
  if (nearMask <= 0.002) { outputColor = inputColor; return; }
  float wc = max(w, nearFade.z);

  // First-order static-world screen velocity, split into its two physically
  // distinct halves (see the class docs) so the rotational half can be clamped
  // on its own: it is depth-independent and therefore smears the *whole* frame.
  //
  // tuning.w gains the ndc-times-dz half only. That half is the forward-parallax
  // term: it points radially away from the focus of expansion, it is zero at the
  // vanishing point and grows toward the frame edge, and it is the entire reason
  // a chase shot reads as speed rather than as a soft photograph. Gaining it
  // separately from the strafe term means the speed cue can be pushed without
  // also smearing a sideways camera slide.
  vec2 velT = -(vec2(focal.x * camDelta.x, focal.y * camDelta.y)
                + ndc * (camDelta.z * tuning.w)) / wc;
  vec2 velR = rotShift;

  velT *= 0.5 * tuning.x;                      // NDC -> UV, times shutter gain
  velR *= 0.5 * tuning.x;
  float lenR = length(velR);
  if (lenR > tuning.z) velR *= tuning.z / lenR;

  vec2 vel = (velT + velR) * nearMask;

  // Hold the optical centre sharp. Real shutters do not do this, but the hero
  // subject lives there and it is the one region where the static-world
  // assumption is guaranteed wrong.
  vel *= mix(centre.x, 1.0, smoothstep(centre.y, centre.z, r));

  // Hold the HERO CAR itself. The car travels with the camera, so its true
  // screen velocity is ~zero while the static-world reconstruction above says
  // it moves as fast as the road under it. The CPU projects the car's bounding
  // volume every frame; only pixels inside that ellipse AND within a few
  // metres of the car's own view depth are held, so a wall or rival visible
  // past the silhouette keeps its full streak.
  if (heroDepth.y > 0.0) {
    vec2 he = (ndc - heroNdc.xy) * heroNdc.zw;
    float hold = (1.0 - smoothstep(0.8, 1.3, length(he)))
               * (1.0 - smoothstep(0.55, 1.0, abs(w - heroDepth.x) * heroDepth.y));
    vel *= 1.0 - ${MB_HERO_KEEP.toFixed(2)} * hold;
  }

  float len = length(vel);
  if (len < 1.0e-5) { outputColor = inputColor; return; }
  if (len > tuning.y) vel *= tuning.y / len;

  // Per-pixel phase jitter: without it, N taps across the streak resolve into N
  // visible ghost copies.
  float jitter = texture2D(noiseTex, uv * noiseScale + noiseOffset).r - 0.5;

  float tol = depthTol.x + depthTol.y * wc;

  vec4 acc = vec4(0.0);
  float total = 0.0;
  for (int i = 0; i < MB_SAMPLES; ++i) {
    float t = (float(i) + 0.5 + jitter) / float(MB_SAMPLES) - 0.5;
    vec2 suv = clamp(uv + vel * t, vec2(0.0), vec2(1.0));
    float inside = step(0.0, uv.x + vel.x * t) * step(uv.x + vel.x * t, 1.0) *
                   step(0.0, uv.y + vel.y * t) * step(uv.y + vel.y * t, 1.0);
    // Triangular falloff: the shutter is open longest around the centre tap, so
    // the streak fades out instead of ending in a hard ghost.
    float wgt = inside * (1.0 - 1.1 * abs(t));
    // Depth-aware reconstruction. A tap lying well *behind* this pixel was
    // occluded for the whole shutter interval and contributed no light to it;
    // letting it in is what smears blurred background across a sharp
    // foreground silhouette. Taps in front are kept at full weight — a
    // foreground object sweeping over the pixel really does occlude it.
    float ws = -getViewZ(readDepth(suv));
    wgt *= 1.0 - 0.92 * smoothstep(0.0, tol, ws - wc);
    acc += texture2D(inputBuffer, suv) * wgt;
    total += wgt;
  }

  outputColor = (total > 1.0e-4) ? acc / total : inputColor;
}
`;

/**
 * Velocity-based camera motion blur.
 *
 * There is no velocity buffer in this project (that would mean touching every
 * material in the game), so the screen-space velocity of *static* geometry is
 * reconstructed analytically from the camera's own frame-to-frame motion.
 *
 * For a small camera translation `d` (camera space) and small rotation
 * (ωx pitch, ωy yaw), the first-order NDC displacement of a static point at
 * linear depth w is
 *
 *     Δndc = −( f·d.xy + ndc·d.z ) / w  +  ( f.x·ωy , −f.y·ωx )
 *
 * with f = (1/(tan(fov/2)·aspect), 1/tan(fov/2)).
 *
 * The 1/w term is the translational parallax: it is naturally *radial* about the
 * focus of expansion when driving forward (the `ndc·d.z` part), naturally
 * *directional* when the camera strafes, and it correctly leaves the sky alone.
 * The rotation term is depth-independent and gives the uniform lateral smear you
 * want mid-corner. That is the whole effect — no reprojection matrix, no history
 * buffer, one depth fetch.
 */
class CameraMotionBlurEffect extends Effect {
  private readonly uCamDelta: THREE.Uniform<THREE.Vector3>;
  private readonly uFocal: THREE.Uniform<THREE.Vector2>;
  private readonly uRotShift: THREE.Uniform<THREE.Vector2>;
  private readonly uTuning: THREE.Uniform<THREE.Vector4>;
  private readonly uHeroNdc: THREE.Uniform<THREE.Vector4>;
  private readonly uHeroDepth: THREE.Uniform<THREE.Vector2>;
  private readonly uNoiseScale: THREE.Uniform<THREE.Vector2>;
  private readonly uNoiseOffset: THREE.Uniform<THREE.Vector2>;
  private readonly noisePx: number;

  constructor(samples: number) {
    const noise = textures.blueNoise();
    const noisePx = texSize(noise, 128);

    super('CameraMotionBlurEffect', MOTION_BLUR_FRAG, {
      // CONVOLUTION: we take extra taps from the input buffer, so this must be
      // the only such effect in its EffectPass. DEPTH: we need linear depth.
      attributes: EffectAttribute.CONVOLUTION | EffectAttribute.DEPTH,
      blendFunction: BlendFunction.SRC,
      defines: new Map<string, string>([
        ['MB_SAMPLES', Math.max(2, Math.min(20, samples | 0)).toFixed(0)],
      ]),
      uniforms: new Map<string, THREE.Uniform>([
        ['camDelta', new THREE.Uniform(new THREE.Vector3())],
        ['focal', new THREE.Uniform(new THREE.Vector2(1, 1))],
        ['rotShift', new THREE.Uniform(new THREE.Vector2())],
        // (strength, maxBlurUv, maxRotUv, radialGain)
        [
          'tuning',
          new THREE.Uniform(
            new THREE.Vector4(0, MB_BLUR_UV_LO, MB_BLUR_UV_LO * MB_ROT_FRACTION, 1),
          ),
        ],
        [
          'nearFade',
          new THREE.Uniform(new THREE.Vector3(MB_NEAR_START, MB_NEAR_END, MB_MIN_DEPTH)),
        ],
        [
          'centre',
          new THREE.Uniform(new THREE.Vector3(MB_CENTRE_KEEP, MB_CENTRE_R0, MB_CENTRE_R1)),
        ],
        ['depthTol', new THREE.Uniform(new THREE.Vector2(MB_DEPTH_TOL_ABS, MB_DEPTH_TOL_REL))],
        // y = 0 keeps the hero mask off until the CPU projects a valid car.
        ['heroNdc', new THREE.Uniform(new THREE.Vector4(0, 0, 1, 1))],
        ['heroDepth', new THREE.Uniform(new THREE.Vector2(0, 0))],
        ['noiseTex', new THREE.Uniform(noise)],
        ['noiseScale', new THREE.Uniform(new THREE.Vector2(1 / noisePx, 1 / noisePx))],
        ['noiseOffset', new THREE.Uniform(new THREE.Vector2())],
      ]),
    });

    this.noisePx = noisePx;
    this.uCamDelta = this.uniforms.get('camDelta') as THREE.Uniform<THREE.Vector3>;
    this.uFocal = this.uniforms.get('focal') as THREE.Uniform<THREE.Vector2>;
    this.uRotShift = this.uniforms.get('rotShift') as THREE.Uniform<THREE.Vector2>;
    this.uTuning = this.uniforms.get('tuning') as THREE.Uniform<THREE.Vector4>;
    this.uHeroNdc = this.uniforms.get('heroNdc') as THREE.Uniform<THREE.Vector4>;
    this.uHeroDepth = this.uniforms.get('heroDepth') as THREE.Uniform<THREE.Vector2>;
    this.uNoiseScale = this.uniforms.get('noiseScale') as THREE.Uniform<THREE.Vector2>;
    this.uNoiseOffset = this.uniforms.get('noiseOffset') as THREE.Uniform<THREE.Vector2>;
  }

  /**
   * Project-side half of the hero mask: NDC centre, reciprocal NDC radii, view
   * depth and reciprocal depth tolerance of the player car this frame.
   */
  setHero(cx: number, cy: number, invRx: number, invRy: number, w: number, invTol: number): void {
    this.uHeroNdc.value.set(cx, cy, invRx, invRy);
    this.uHeroDepth.value.set(w, invTol);
  }

  /** No valid car this frame (cockpit cam, car behind camera, no physics). */
  setHeroOff(): void {
    this.uHeroDepth.value.y = 0;
  }

  /**
   * `noiseScale` maps UV into noise-texel space; 1 texel per device pixel keeps
   * the jitter high-frequency, which is the whole point of using blue noise.
   */
  override setSize(width: number, height: number): void {
    this.uNoiseScale.value.set(width / this.noisePx, height / this.noisePx);
  }

  setFocal(x: number, y: number): void {
    this.uFocal.value.set(x, y);
  }

  /**
   * @param dx/dy/dz camera-space translation this frame, metres
   * @param shiftX/shiftY depth-independent NDC shift from camera rotation
   */
  setMotion(dx: number, dy: number, dz: number, shiftX: number, shiftY: number): void {
    this.uCamDelta.value.set(dx, dy, dz);
    this.uRotShift.value.set(shiftX, shiftY);
  }

  /**
   * @param strength shutter gain × speed ramp; exactly 0 disables the effect
   * @param maxBlur  hard cap on streak length in UV, itself speed-ramped
   * @param radialGain extra weight on the forward-parallax (radial) half
   */
  setStrength(strength: number, maxBlur: number, radialGain: number): void {
    this.uTuning.value.set(strength, maxBlur, maxBlur * MB_ROT_FRACTION, radialGain);
  }

  /** Golden-ratio walk so consecutive frames use decorrelated noise phases. */
  advanceNoise(frame: number): void {
    this.uNoiseOffset.value.set((frame * 0.7548776662) % 1, (frame * 0.5698402909) % 1);
  }

  /** Shared procedural textures are owned by the texture library, not by us. */
  override dispose(): void {
    /* intentionally empty — see Effect.dispose(), which would dispose own-property
       textures. Ours live inside uniforms, so there is nothing local to release. */
  }
}

// ═════════════════════════════════════════ custom effect: contact occlusion

/**
 * Short-range contact occlusion from the depth buffer alone.
 *
 * ── what this estimator measures, and what it deliberately does not ──────────
 * Comparing each neighbour's depth against the centre and calling anything
 * nearer "an occluder" darkens every surface seen at a grazing angle — in a
 * driving game, a permanent grey haze over all the tarmac. So neighbours are
 * taken in *opposite pairs* and the occlusion is driven by the SECOND
 * DIFFERENCE of the pair, which is a curvature measure: zero on a plane,
 * positive in a concavity.
 *
 * Three things about that are done differently here from the obvious version,
 * and each of them was a real defect (see the USER_BUGS entry for the shadow
 * beside the rear wheels):
 *
 *  1. **The second difference is taken in 1/w, not in w.** For a perspective
 *     projection `1/w` is *exactly affine* in NDC on any plane, so `ha + hb` is
 *     exactly zero on any plane at any grazing angle — not "to first order".
 *     Measured on a plane raked 84° from fronto-parallel, where the two taps
 *     differ by ±1.5 m of view depth, the second difference is 0.06 m; in `w`
 *     the same configuration carries a systematic bias. And because
 *     `1/w = 1/near − d·(1/near − 1/far)` is affine in the *raw depth buffer*
 *     value, the whole thing is a plain difference of `readDepth` results: six
 *     fetches and no per-tap divide, where the previous version paid a
 *     `getViewZ` (a divide) per tap.
 *
 *  2. **A pure depth step contributes exactly zero.** A tap that has landed on
 *     a rear tyre while the centre pixel is on the road beside it is not a
 *     crease, it is a silhouette, and the old `step(3r, |Δ|)` guard let it
 *     through — 0.96 m of tolerance against a 0.3–0.5 m step — whereupon the
 *     response saturated and painted the road at the CAO_MAX_DARK floor out to
 *     exactly the tap radius. The guard is now two things instead: a
 *     one-sidedness term (`lopsided`) that is exactly zero on a plane and
 *     exactly cancels a single-tap occluder, and a *smooth* range gate at ~1×
 *     the sample radius instead of a hard step at 3×.
 *
 *  3. **The sample disc is circular in pixels**, and small. See
 *     CAO_MAX_RADIUS_FRAC — the old per-component UV clamp made it an ellipse
 *     with a 2:1 axis ratio, which is what produced two nested rectangles
 *     rather than one.
 *
 * The consequence worth stating plainly: this term responds to *concavities*
 * (a wheel arch interior, a panel gap, the ridge where a tyre curves down into
 * the road) and is silent outside a convex silhouette. It cannot darken the
 * road merely because a tyre is beside it — a two-tap curvature estimator has
 * no way to distinguish that from a silhouette, and every attempt to make it
 * try is what produced the artefact. That band is n8ao's job; its horizon
 * estimator handles depth steps correctly and its range check was repaired in
 * this same file.
 *
 * Cost: six depth fetches at full resolution, folded into the existing grade
 * pass rather than run as a pass of its own (no extra full-res read/write, no
 * extra target). No colour taps, no normals, no history. Net ALU is *lower*
 * than the version this replaces (six divides removed, see 1 above) and the
 * fetches are now within 16–19 px of the centre instead of up to 80, which is
 * a large improvement in depth-texture locality on a fill-bound frame.
 *
 * NOTE: like `caoFocal`, the `kd` term below is the perspective-projection
 * form. This project has no orthographic camera; if one ever appears, both need
 * an `#ifdef PERSPECTIVE_CAMERA` branch.
 */
const CONTACT_AO_FRAG = /* glsl */ `
uniform vec4 caoTune;   // (strength, worldRadius, maxDark, maxDepth)
uniform vec2 caoGraze;  // how much of the grazing correction each threshold takes: (range gate, curvature response)
uniform vec2 caoFocal;  // (fx, fy) NDC per metre at one metre; only .y is used

/**
 * Interleaved gradient noise (Jimenez). Near-blue spectrum, so the basis
 * rotation it drives leaves no low-frequency structure behind. Static in time
 * on purpose: this effect runs AFTER the temporal resolve, so a per-frame
 * sequence would read as flicker rather than being integrated away.
 */
float caoDither(const in vec2 fc) {
  return fract(52.9829189 * fract(dot(fc, vec2(0.06711056, 0.00583715))));
}

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  if (caoTune.x <= 0.0) { outputColor = inputColor; return; }

  float w = -getViewZ(depth);
  // Sky and far field: nothing at contact scale to occlude, and the depth
  // gradient there is numerically worthless (at 220 m one depth-buffer LSB is
  // already the width of the response window).
  if (w > caoTune.w) { outputColor = inputColor; return; }

  // -- the sample disc, in PIXELS so it is circular on screen ---------------
  float resY = max(resolution.y, 1.0);
  float pxPerMetre = caoFocal.y * 0.5 * resY / w;
  // Floored at 1.5 px so the term never degenerates into sampling the centre
  // pixel six times; capped so a surface right against the lens cannot spread
  // the taps across the frame.
  float radPx = clamp(pxPerMetre * caoTune.y, 1.5, resY * ${CAO_MAX_RADIUS_FRAC.toFixed(4)});
  vec2 radUv = vec2(radPx) * texelSize;
  // The clamp changes the world radius the taps actually span, so every world
  // threshold below is derived from the radius in force rather than from the
  // one that was asked for. (The previous version kept using the requested radius after
  // clamping, so at close range its depth windows described a disc it was not
  // sampling.)
  float rEff = radPx / max(pxPerMetre, 1.0e-6);

  // Metres of view-ray elevation per unit of raw depth-buffer value, here.
  // 1/w = 1/near - d*(1/near - 1/far)  =>  d(1/w)/dd = -(far-near)/(near*far),
  // and an elevation h above the plane through this pixel is h = d(1/w)*w*w.
  float kd = ((cameraFar - cameraNear) / (cameraNear * cameraFar)) * w * w;

  // -- three axes summing to ZERO, rotated per pixel ------------------------
  // Summing to zero is what makes the plane's tilt cancel out of the one-sidedness term
  // below; 0/120/240 degrees is that basis, and as *lines* it is the same set
  // of three orientations the previous version used.
  float ang = caoDither(gl_FragCoord.xy) * ${CAO_ROT.toFixed(4)};
  vec2 e0 = vec2(cos(ang), sin(ang));
  vec2 e1 = vec2(e0.x * -0.5 - e0.y * 0.8660254,  e0.x * 0.8660254 + e0.y * -0.5);
  vec2 e2 = vec2(e0.x * -0.5 + e0.y * 0.8660254, -e0.x * 0.8660254 + e0.y * -0.5);
  e0 *= radUv;
  e1 *= radUv;
  e2 *= radUv;

  // Elevation of each tap above the fronto-parallel reference through this
  // pixel, in metres along the view ray. Positive = the tap is nearer.
  vec3 hp = (depth - vec3(readDepth(uv + e0), readDepth(uv + e1), readDepth(uv + e2))) * kd;
  vec3 hn = (depth - vec3(readDepth(uv - e0), readDepth(uv - e1), readDepth(uv - e2))) * kd;

  // Second difference per axis: exactly 0 on any plane at any grazing angle.
  vec3 curve = hp + hn;
  // One-sidedness, tilt removed. On a plane the three axes' first differences
  // sum to exactly zero because the axes do; for an occluder covering a single
  // tap of elevation E this evaluates to E/3, and subtracting it is exactly the
  // least-squares tilt fit followed by 2*min(elevation) on the pair.
  float lopsided = abs(hp.x - hn.x + hp.y - hn.y + hp.z - hn.z) * ${(CAO_BALANCE / 3).toFixed(6)};

  // Range: the occluder that carries the curvature sits curve/2 nearer along the ray
  // at rEff lateral, so this gates on its distance. smoothstep, never step --
  // step() makes the boundary a hard edge by construction, and that is what put
  // dead-straight vertical rectangle edges beside the rear wheels.
  // ── grazing-angle correction: the unit error that painted rungs on the road ──
  // Every threshold below is expressed in units of the radius the taps span.
  // rEff is that radius LATERALLY — across the view ray. On a surface at
  // grazing angle theta the same taps reach rEff / sin(theta) ALONG the
  // surface, which on tarmac at 100-160 m is about 25x. So the thresholds were
  // effectively 25x too tight there, and a 0.75 degree fold — the road ribbon's
  // own longitudinal tessellation, 8.2 m at ultra, a 1.3 cm sagitta and entirely
  // correct geometry — saturated the response and clipped at CAO_MAX_DARK. That
  // is the transverse dark rungs the user reported marching up the distant road,
  // and the same stipple on the hillsides either side.
  //
  // g is the first difference per axis, i.e. elevation over one tap offset;
  // for three unit axes at 120 degrees dot(g, g) = 1.5 * |grad|^2, so tilt is
  // cot(theta) and rSurf is rEff / sin(theta). On a fronto-parallel surface
  // tilt is 0 and rSurf == rEff exactly, so this is bit-identical to the
  // previous behaviour there — including every row of the validation table
  // above, since curve is 0 on a plane at any tilt regardless of thresholds.
  //
  // Verified in both directions, which is the rule here: the far-field band
  // amplitude collapses (15.42 -> 0.12 at 124 m, and every distance from 17 m
  // to 162 m lands under 0.3), while the term this effect exists for gets
  // STRONGER, not weaker — the hero contact wedge deepens 2.06 -> 3.11 codes.
  // Watch for the opposite case: scaling rSurf into the RANGE gate re-opens the
  // guard that killed the silhouette halo beside the rear wheels. lopsided,
  // the primary anti-silhouette term, is deliberately left on rEff. If a
  // hard-edged rectangle ever reappears on the tarmac beside a rear tyre at the
  // shot-09 framing, the rollback is to apply rSurf to resp only — that still
  // removes the artifact, but it costs most of the contact wedge (2.06 -> 0.35).
  vec3 g = (hp - hn) * 0.5;
  float tilt = sqrt(dot(g, g) / 1.5) / max(rEff, 1.0e-6);
  float rSurf = rEff * sqrt(1.0 + tilt * tilt);
  float rGate = mix(rEff, rSurf, caoGraze.x);
  float rResp = mix(rEff, rSurf, caoGraze.y);
  vec3 gate = 1.0 - smoothstep(rGate * ${CAO_RANGE_LO.toFixed(4)}, rGate * ${CAO_RANGE_HI.toFixed(4)}, curve * 0.5);
  vec3 resp = smoothstep(rResp * ${CAO_OCC_LO.toFixed(4)}, rResp * ${CAO_OCC_HI.toFixed(4)}, curve - lopsided);
  float occ = dot(gate * resp, vec3(1.0));

  float ao = 1.0 - min(caoTune.z, occ * 0.333333 * caoTune.x);
  outputColor = vec4(inputColor.rgb * ao, inputColor.a);
}
`;

class ContactOcclusionEffect extends Effect {
  private readonly uTune: THREE.Uniform<THREE.Vector4>;
  private readonly uFocal: THREE.Uniform<THREE.Vector2>;
  private readonly uGraze: THREE.Uniform<THREE.Vector2>;

  constructor() {
    super('ContactOcclusionEffect', CONTACT_AO_FRAG, {
      // DEPTH only — the extra fetches come from `depthBuffer`, never from
      // `inputBuffer`, so this is NOT a convolution effect and can share a pass
      // with the one convolution effect the grade pass is allowed.
      attributes: EffectAttribute.DEPTH,
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        [
          'caoTune',
          new THREE.Uniform(
            new THREE.Vector4(CAO_STRENGTH, CAO_RADIUS, CAO_MAX_DARK, CAO_MAX_DEPTH),
          ),
        ],
        ['caoFocal', new THREE.Uniform(new THREE.Vector2(1, 1))],
        ['caoGraze', new THREE.Uniform(new THREE.Vector2(CAO_GRAZE_GATE, CAO_GRAZE_RESP))],
      ]),
    });
    this.uTune = this.uniforms.get('caoTune') as THREE.Uniform<THREE.Vector4>;
    this.uFocal = this.uniforms.get('caoFocal') as THREE.Uniform<THREE.Vector2>;
    this.uGraze = this.uniforms.get('caoGraze') as THREE.Uniform<THREE.Vector2>;
  }

  setFocal(x: number, y: number): void {
    this.uFocal.value.set(x, y);
  }

  setStrength(v: number): void {
    this.uTune.value.x = v;
  }

  /** A/B handle for the grazing split: (range gate, curvature response). */
  setGraze(gate: number, resp: number): void {
    this.uGraze.value.set(gate, resp);
  }
}

// ═══════════════════════════════════════════════════ custom effect: lens dirt

const LENS_DIRT_FRAG = /* glsl */ `
uniform sampler2D dirtTex;
uniform vec3 dirt;
uniform vec2 expo;
uniform vec2 rainT;    // (droplet intensity 0..1, seconds)
#ifdef BLOOM_GATE
uniform sampler2D bloomTex;
uniform vec3 streak;   // (intensity, uv step per tap, energy at half reach)
#endif

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 col = inputColor.rgb;

#ifdef BLOOM_GATE
  // The bloom buffer *is* the veiling glare: it already holds only the
  // over-threshold energy, blurred across the frame. Gating on it means the
  // smear lights up for a sun glint or a headlamp and stays invisible for a
  // merely bright sky, which is exactly how a dirty filter behaves.
  vec3 glare = texture2D(bloomTex, uv).rgb;

  // Anamorphic streak. Cylindrical elements — and, more relevantly here, the
  // horizontal slats of a light bar seen through a windscreen — throw a
  // horizontal flare, and it is the single cue that separates a photographed
  // night light from a lit quad. Fourteen taps of an already half-resolution
  // buffer, so it rides along inside a pass that is running anyway.
  if (streak.x > 0.0) {
    // LENGTH AND BRIGHTNESS BOTH SCALE WITH THE SOURCE, and the wing has a
    // falloff instead of an end.
    //
    // This used to accumulate seven fixed-step taps and divide by the sum of
    // the weights, i.e. it returned the MEAN of the bloom buffer over a fixed
    // 5 % of the frame width. Two consequences, both measured on the Thornbury
    // night frame: every source got the same ~96 px bar whatever its intensity,
    // so a mast several hundred metres down the straight threw the same wing as
    // the one overhead; and because the bar length did not shrink with distance,
    // lamps 190 px apart overlapped into a single continuous grey ribbon across
    // the frame at y = 440-470. A flat-topped rectangle with abrupt square ends
    // is a compositing artifact, not a flare.
    //
    // Each tap is now weighted by ITS OWN over-threshold energy through
    // reach^i: a source at the clipping point keeps reach near 1 and carries the
    // full seven taps, while a dim one falls off geometrically and is gone by
    // the third — a 4-px lamp gets a 4-px flare. Normalising by a CONSTANT
    // rather than by the weight sum is the other half of it: the mean was what
    // made a faint smear as bright as a real one.
    vec3 acc = vec3(0.0);
    for (int i = 1; i <= 7; ++i) {
      float o = float(i) * streak.y;
      vec3 s = texture2D(bloomTex, uv + vec2(o, 0.0)).rgb
             + texture2D(bloomTex, uv - vec2(o, 0.0)).rgb;
      float e = dot(s, vec3(0.2126, 0.7152, 0.0722));
      float reach = e / (e + streak.z);
      acc += s * pow(reach, float(i)) / (1.0 + float(i) * float(i) * 0.22);
    }
    // Slightly cool the wings, the way a real coated element does.
    col += acc * streak.x * vec3(0.82, 0.9, 1.12);
  }
#else
  vec3 glare = max(inputColor.rgb - vec3(expo.y), vec3(0.0));
#endif

  if (dirt.x > 0.0) {
    float energy = dot(glare, vec3(0.2126, 0.7152, 0.0722)) * expo.x;

    // Exposure-relative gate: "brighter than the display can show" only means
    // the same thing at noon and at midnight if it is measured after exposure.
    float over = smoothstep(dirt.y, dirt.z, energy);
    if (over > 0.0) {
      float d = texture2D(dirtTex, uv).a;
      // Still pre-tone-map, so divide the additive term by exposure to keep the
      // smear's on-screen brightness independent of the current stop.
      //
      // The additive term is also weighted by the glare *at this pixel*, not
      // just gated on the frame's peak glare. A screen-fixed overlay that
      // switches on whenever anything in frame is bright is what put an
      // unmotivated soft grey disc low-centre in the pass-03 night capture,
      // tens of degrees away from any light source: the tail lamps opened the
      // gate, and the dirt texture happened to have a blob there. A real dirty
      // filter only scatters light that actually lands on that part of the
      // element, so the local glare has to modulate it. The 0.35 floor keeps
      // the wide veil that sells a coated filter.
      float local = smoothstep(0.0, 0.9, energy);
      col += vec3(1.0, 0.965, 0.915) *
             (d * over * (0.35 + 0.65 * local) * dirt.x * expo.y);
    }
  }

  // ── rain on the lens ────────────────────────────────────────────────────
  // Pass-09 fx finding: the rain reads as a screen overlay because the camera
  // itself stays bone dry. These are droplets ON the lens: two scales of
  // hashed cells, each active cell carrying one blob that darkens toward its
  // rim (a water lens bends the scene away) and lifts its core by the local
  // glare (whatever bright thing the frame holds is what a real droplet
  // refracts). No second convolution tap, so this may live in the grade pass;
  // a dry frame pays one uniform compare. The world-side depth-layered rain
  // and wheel spray belong to the weather/FX owners.
  if (rainT.x > 0.0) {
    vec2 asp = vec2(resolution.x / max(resolution.y, 1.0), 1.0);
    for (int i = 0; i < 2; ++i) {
      float cells = (i == 0) ? 9.0 : 16.0;
      vec2 g = uv * asp * cells + vec2(37.7, 17.3) * float(i);
      vec2 cell = floor(g);
      vec2 f = g - cell;
      vec3 h = fract(sin(vec3(dot(cell, vec2(127.1, 311.7)),
                              dot(cell, vec2(269.5, 183.3)),
                              dot(cell, vec2(419.2, 371.9)))) * 43758.5453);
      // Up to a third of cells carry a droplet; drops crawl down very slowly,
      // faster for the heavy (large-cell) layer.
      float act = step(1.0 - 0.33 * min(rainT.x, 1.0), h.z);
      vec2 c = vec2(0.3 + 0.4 * h.x,
                    fract(0.3 + 0.4 * h.y - rainT.y * (0.012 + 0.03 * h.x)));
      float rad = 0.10 + 0.10 * h.y;
      vec2 q = (f - c) / rad;
      q.y *= 0.8;
      float dd = length(q);
      float m = act * (1.0 - smoothstep(0.7, 1.0, dd)) * min(rainT.x, 1.0);
      float core = 1.0 - smoothstep(0.0, 0.65, dd);
      col = mix(col, col * (0.6 + 0.34 * dd) + glare * (0.8 * core), m * 0.85);
    }
  }

  outputColor = vec4(col, inputColor.a);
}
`;

/**
 * Lens dirt, gated on the bloom buffer's energy.
 *
 * Sits after bloom in the grade pass and samples bloom's own output texture, so
 * the dirt only appears when something in frame is genuinely blinding. A
 * constant-intensity dirt overlay is one of the most obvious tells of a cheap
 * post stack; this one is invisible most of the time, by design.
 */
class LensDirtEffect extends Effect {
  private readonly uParams: THREE.Uniform<THREE.Vector3>;
  private readonly uExposure: THREE.Uniform<THREE.Vector2>;
  private readonly uStreak: THREE.Uniform<THREE.Vector3> | null;
  private readonly uRain: THREE.Uniform<THREE.Vector2>;

  constructor(bloomTexture: THREE.Texture | null, intensity = LENS_DIRT_INTENSITY) {
    const uniforms = new Map<string, THREE.Uniform>([
      ['dirtTex', new THREE.Uniform(textures.mask('lensDirt'))],
      // (intensity, gateStart, gateEnd); the gate is display-referred luminance
      ['dirt', new THREE.Uniform(new THREE.Vector3(intensity, 0.12, 1.1))],
      // (exposure, 1/exposure)
      ['expo', new THREE.Uniform(new THREE.Vector2(1, 1))],
      // (droplet intensity, seconds) — see the rain block in the shader
      ['rainT', new THREE.Uniform(new THREE.Vector2(0, 0))],
    ]);
    const defines = new Map<string, string>();
    if (bloomTexture !== null) {
      uniforms.set('bloomTex', new THREE.Uniform(bloomTexture));
      // (intensity, uv step per tap, the bloom energy at which a tap keeps half
      // its reach). Seven taps either side at 0.0072 UV is the MAXIMUM span,
      // ±5 % of the frame width — a ~96 px wing at 1920 — and only a source at
      // or past the clipping point now reaches it; see the shader. 0.55 puts
      // the half-reach point just under a clipping highlight's bloom energy, so
      // a lamp core streaks and a lit sign does not.
      uniforms.set('streak', new THREE.Uniform(new THREE.Vector3(0, 0.05 / 7, 0.55)));
      defines.set('BLOOM_GATE', '1');
    }
    super('LensDirtEffect', LENS_DIRT_FRAG, {
      blendFunction: BlendFunction.SRC,
      defines,
      uniforms,
    });
    this.uParams = this.uniforms.get('dirt') as THREE.Uniform<THREE.Vector3>;
    this.uExposure = this.uniforms.get('expo') as THREE.Uniform<THREE.Vector2>;
    this.uStreak = (this.uniforms.get('streak') as THREE.Uniform<THREE.Vector3>) ?? null;
    this.uRain = this.uniforms.get('rainT') as THREE.Uniform<THREE.Vector2>;
  }

  /** Lens droplet coverage (0 = dry lens, shader block skipped) and clock. */
  setRain(intensity: number, seconds: number): void {
    this.uRain.value.set(intensity, seconds);
  }

  setIntensity(v: number): void {
    this.uParams.value.x = v;
  }

  setExposure(e: number): void {
    this.uExposure.value.set(e, 1 / e);
  }

  /** Anamorphic streak weight; 0 disables the taps' contribution entirely. */
  setStreak(v: number): void {
    if (this.uStreak !== null) this.uStreak.value.x = v;
  }

  override dispose(): void {
    /* shared texture, owned by the texture library */
  }
}

// ════════════════════════════════════════ custom effect: film grain + dither

/**
 * Animated film grain plus a blue-noise dither, both applied in the *final* pass.
 *
 * Placement matters twice over:
 *  - grain after SMAA, so the antialiaser does not smear the grain into mush;
 *  - dither in the last pass, because that is the only place an 8-bit
 *    quantisation actually happens (every intermediate buffer is half-float, so
 *    dithering earlier accomplishes precisely nothing).
 *
 * Both terms are scaled by d(linear)/d(display) so their amplitude is specified
 * in *encoded* units, which is the only space in which "how visible is this"
 * means anything. The dither ends up a uniform ±½ LSB, which is what kills sky
 * banding; the grain ends up ±1-2 codes in the midtones and nothing in the toe.
 *
 * The previous version added grain of a fixed *scene-linear* amplitude weighted
 * by (1 − 0.82·luminance), i.e. at full strength wherever the image was dark.
 * A ±0.017 linear perturbation at a linear value of 0.005 is a ±30 code swing
 * once the display transfer function has finished with it, and that is the
 * "boiling salt-and-pepper field" every critic reported over the night frame,
 * the car paint and every shadow in the game.
 */
class FilmGrainEffect extends Effect {
  private readonly uGrain: THREE.Uniform<THREE.Vector2>;
  private readonly uNoiseScale: THREE.Uniform<THREE.Vector2>;
  private readonly uNoiseOffset: THREE.Uniform<THREE.Vector2>;
  private readonly noisePx: number;

  constructor(grain = FILM_GRAIN, dither = 1) {
    const noise = textures.blueNoise();
    const noisePx = texSize(noise, 128);
    super('FilmGrainEffect', FILM_GRAIN_FRAG, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['noiseTex', new THREE.Uniform(noise)],
        // (grainAmount, ditherLSB)
        ['grain', new THREE.Uniform(new THREE.Vector2(grain, dither))],
        ['noiseScale', new THREE.Uniform(new THREE.Vector2(1, 1))],
        ['noiseOffset', new THREE.Uniform(new THREE.Vector2())],
      ]),
    });
    this.noisePx = noisePx;
    this.uGrain = this.uniforms.get('grain') as THREE.Uniform<THREE.Vector2>;
    this.uNoiseScale = this.uniforms.get('noiseScale') as THREE.Uniform<THREE.Vector2>;
    this.uNoiseOffset = this.uniforms.get('noiseOffset') as THREE.Uniform<THREE.Vector2>;
  }

  override setSize(width: number, height: number): void {
    // 1 noise texel per device pixel — anything else turns blue noise into a
    // smooth blob and loses the whole point of it.
    this.uNoiseScale.value.set(width / this.noisePx, height / this.noisePx);
  }

  setGrain(amount: number): void {
    this.uGrain.value.x = amount;
  }

  advanceNoise(frame: number): void {
    this.uNoiseOffset.value.set((frame * 0.7548776662) % 1, (frame * 0.5698402909) % 1);
  }

  override dispose(): void {
    /* shared texture, owned by the texture library */
  }
}

const FILM_GRAIN_FRAG = /* glsl */ `
uniform sampler2D noiseTex;
uniform vec2 grain;
uniform vec2 noiseScale;
uniform vec2 noiseOffset;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec2 nuv = uv * noiseScale + noiseOffset;
  vec3 c = inputColor.rgb;

  // Local slope of the display transfer function: a perturbation of "a" in
  // encoded units is a perturbation of a * slope in the linear values we hold.
  // One 8-bit code step at encoded value s = c^(1/2.2) is 2.2*c^(1-1/2.2)/255.
  float mid = max((c.r + c.g + c.b) * 0.33333, 0.0) + 1.0e-4;
  float slope = 2.2 * pow(mid, 0.5454);
  float disp = pow(mid, 0.4545);

  if (grain.x > 0.0) {
    float n = texture2D(noiseTex, nuv).r - 0.5;
    // Emulsion grain lives in the midtones. It dies in the toe — where the
    // display curve amplifies any perturbation enormously and where the eye is
    // most sensitive to noise — and it dies again in the shoulder, where the
    // emulsion is saturated. Both ends matter: the shadows are where the old
    // pass destroyed the image, the highlights are where it would veil the sun.
    float w = smoothstep(0.03, 0.32, disp) * (1.0 - 0.85 * smoothstep(0.55, 1.0, disp));
    c += n * grain.x * slope * w;
  }

  // Decorrelated second tap for the dither — reusing the grain sample would
  // correlate the two and make the dither visible as extra grain.
  float d = texture2D(noiseTex, nuv.yx + vec2(0.371, 0.117)).r - 0.5;
  c += d * (slope * 0.003921569) * grain.y;

  outputColor = vec4(c, inputColor.a);
}
`;

// ═══════════════════════════════════════════ custom effect: filmic tone mapping

const TONE_MAP_FRAG = /* glsl */ `
uniform float expo;
uniform vec4 tone;   // (minEv, 1/(maxEv-minEv), toePower, shoulderPower)
uniform vec3 pivot;  // (pivotT, pivotY, saturation)
uniform vec2 hl;     // (highlight desaturation, start fraction pivot->white)
uniform float nightLift;  // display-referred black pedestal, 0 in daylight
uniform float blackDig;   // display-referred black restore, 0 off golden hour
uniform vec2 toneKnee;    // (knee position in latitude units, remaining headroom)

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  // AgX's working space: Rec.2020 primaries through the inset matrix. This is
  // the part of AgX worth keeping — it is what stops a blown clearcoat glint on
  // a saturated red car from hue-shifting to cyan on the way to white, which is
  // the failure mode ACES is famous for on exactly this subject matter.
  const mat3 HD_SRGB_TO_2020 = mat3(
    vec3(0.6274, 0.0691, 0.0164),
    vec3(0.3293, 0.9195, 0.0880),
    vec3(0.0433, 0.0113, 0.8956));
  const mat3 HD_2020_TO_SRGB = mat3(
    vec3( 1.6605, -0.1246, -0.0182),
    vec3(-0.5876,  1.1329, -0.1006),
    vec3(-0.0728, -0.0083,  1.1187));
  const mat3 HD_AGX_IN = mat3(
    vec3(0.856627153315983,  0.137318972929847,  0.11189821299995),
    vec3(0.0951212405381588, 0.761241990602591,  0.0767994186031903),
    vec3(0.0482516061458583, 0.101439036467562,  0.811302368396859));
  const mat3 HD_AGX_OUT = mat3(
    vec3( 1.1271005818144368,  -0.1413297634984383,  -0.14132976349843826),
    vec3(-0.11060664309660323,  1.157823702216272,   -0.11060664309660294),
    vec3(-0.016493938717834573,-0.016493938717834257, 1.2519364065950405));

  vec3 c = max(inputColor.rgb, vec3(0.0)) * expo;
  c = HD_AGX_IN * (HD_SRGB_TO_2020 * c);

  // Log2 encode into the working latitude.
  vec3 t = (log2(max(c, vec3(1.0e-10))) - tone.x) * tone.y;

  // ASYMPTOTIC CEILING, NOT A CLIP.
  //
  // This used to be clamp(t, 0, 1), i.e. every radiance at or above the white
  // point landed on exactly 1.0 and came out of the sigmoid as exactly 1.0 —
  // paper white with zero slope, so a whole region of sky became one flat plate
  // carrying no information at all. Measured on the dawn vista: 5.24 / 7.99 /
  // 13.62 % of the WHOLE FRAME at >= 253 on the three circuits, with 34 / 39 /
  // 72 % of the top sky band gone, mean saturation 0.034 — the shot whose entire
  // subject is the sky rendered the sky as paper.
  //
  // Above the knee the encoded value is compressed hyperbolically instead:
  //
  //     soft = k + h * over / (over + h),      h = 1 - k,  over = t - k
  //
  // which is C1-continuous at the knee (slope exactly 1 there, so nothing in the
  // normal range moves) and asymptotes to 1.0 without ever reaching it. Six
  // stops above the white point still separate from four. Nothing flat-tops; a
  // pixel only reaches 255 once bloom has added to it, which is what a real
  // highlight does.
  vec3 over = max(t - toneKnee.x, vec3(0.0));
  t = min(t, vec3(toneKnee.x)) + toneKnee.y * over / (over + toneKnee.y);
  c = clamp(t, 0.0, 1.0);

  // Explicit toe and shoulder, C1-continuous through the pivot by construction
  // (see toneCurveParams, which solves the shoulder exponent from the toe so the
  // two halves share a slope). Below the pivot the exponent > 1 crushes toward
  // true black; above it the exponent > 1 flattens into the shoulder so a rim
  // light rolls into white over a range instead of hitting the ceiling flat.
  // The 1e-6 floors are pure insurance: both exponents are > 1 so pow(0, e) is
  // well defined, but drivers that evaluate it as exp2(e * log2(x)) have been
  // known to fall out as NaN at exactly x = 0, and this is the last op before
  // the frame reaches the screen.
  vec3 lo = pivot.y * pow(max(c / pivot.x, vec3(1.0e-6)), vec3(tone.z));
  vec3 hi = 1.0 - (1.0 - pivot.y) *
    pow(max((1.0 - c) / (1.0 - pivot.x), vec3(1.0e-6)), vec3(tone.w));
  c = mix(lo, hi, step(vec3(pivot.x), c));

  // The sigmoid desaturates as it compresses; put a little back. Rec.2020 luma
  // weights, because that is the space we are still in at this point.
  float grey = dot(c, vec3(0.2627, 0.6780, 0.0593));
  c = mix(vec3(grey), c, pivot.z);

  // Highlight desaturation through the shoulder. Both emulsion and silicon lose
  // chroma as a channel saturates, and it is that loss which makes a hot area
  // read as *light* rather than as a bright coloured patch. Driven by the
  // brightest channel, so a saturated red tail lamp bleaches from its core
  // outward the way a real one does, and biased a touch warm so the terminal
  // colour is a warm white rather than a clinical neutral.
  //
  // The warm bias has to VANISH as the peak approaches the ceiling. It used to
  // be a fixed vec3(1.03, 1.0, 0.955) multiplier applied in this Rec.2020 AgX
  // space, which means the whitest colour the operator could emit was
  // (1.0135, 1.0, 0.9798) here, i.e. (255, 254, 248) on the display. The blue
  // channel was structurally pinned below 250, so "no pixel in the set has all
  // three channels >= 250" was true by construction and no exposure or scene
  // change could ever have fixed it. Fading the tint out over the last 16 % of
  // the range keeps the warm bleach through the shoulder and lets a genuinely
  // blown highlight land on exactly 1,1,1.
  float peak = max(max(c.r, c.g), c.b);
  float hlT = smoothstep(mix(pivot.y, 1.0, hl.y), 1.0, peak) * hl.x;
  vec3 warm = mix(vec3(1.035, 1.0, 0.95), vec3(1.0), smoothstep(0.84, 1.0, peak));
  c = mix(c, vec3(grey) * warm, hlT);

  c = HD_AGX_OUT * c;
  // Night floor: a display-referred pedestal, applied where the value is still
  // display-encoded so "0.02" means two percent of the display range and not
  // two percent of linear radiance. lift + c·(1−lift) maps black to the
  // pedestal and leaves white exactly at white; the uniform is 0 in daylight,
  // so a clear noon frame is bit-identical with or without this line.
  c = max(c, vec3(0.0));
  c = nightLift + c * (1.0 - nightLift);
  // Golden-hour black restore — the pedestal's mirror image, for the street
  // venue's hazed hero (see GOLDEN_BLACK_DIG). Black-point down by blackDig,
  // white held exactly at white, slope up by 1/(1 − blackDig) in between. At
  // blackDig = 0 this is (c − 0) / 1, bit-identical, and c is already ≥ 0
  // from the max above so the outer max only clips what the subtraction sent
  // negative.
  c = max(c - vec3(blackDig), vec3(0.0)) * (1.0 / (1.0 - blackDig));
  c = pow(c, vec3(2.2));                            // display -> linear
  outputColor = vec4(clamp(HD_2020_TO_SRGB * c, 0.0, 1.0), inputColor.a);
}
`;

/** Solve the curve exponents from the artistic parameters. */
function toneCurveParams(): {
  minEv: number;
  invRange: number;
  toe: number;
  shoulder: number;
  pivotT: number;
} {
  const range = TONE_MAX_EV - TONE_MIN_EV;
  const pivotT = (Math.log2(TONE_PIVOT_LIN) - TONE_MIN_EV) / range;
  const y = TONE_PIVOT_OUT;
  // The shoulder exponent falls out of the requested pivot slope. Below 1 the
  // "shoulder" would actually steepen into the highlights and clip flat against
  // white, which is the defect this curve exists to fix, so it is floored — and
  // the toe is then re-derived from the floored value so the two halves still
  // share a slope at the pivot (y·toe/t0 == (1−y)·shoulder/(1−t0)).
  const shoulder = Math.max(1.02, (TONE_PIVOT_SLOPE * (1 - pivotT)) / (1 - y));
  const toe = (shoulder * (1 - y) * pivotT) / ((1 - pivotT) * y);
  return { minEv: TONE_MIN_EV, invRange: 1 / range, toe, shoulder, pivotT };
}

/**
 * Filmic tone mapping with an explicit toe and shoulder.
 *
 * Replaces postprocessing's `ToneMappingEffect` in AGX mode. Same colour
 * science — Rec.2020 inset/outset, log2 encode, per-channel sigmoid — but the
 * sigmoid is ours, so its latitude, its pivot and the sharpness of both ends are
 * parameters rather than a fixed sixth-order polynomial fitted to a 16.5-stop
 * VFX plate. See the TONE_* constants for why that matters here.
 *
 * Exposure is read straight off `renderer.toneMappingExposure` every frame, so
 * Environment's physical EV100 solve keeps driving the image exactly as before.
 */
class FilmicToneMappingEffect extends Effect {
  private readonly uExposure: THREE.Uniform<number>;
  private readonly uNightLift: THREE.Uniform<number>;
  private readonly uBlackDig: THREE.Uniform<number>;

  constructor() {
    const p = toneCurveParams();
    super('FilmicToneMappingEffect', TONE_MAP_FRAG, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform>([
        ['expo', new THREE.Uniform(1)],
        ['tone', new THREE.Uniform(new THREE.Vector4(p.minEv, p.invRange, p.toe, p.shoulder))],
        ['pivot', new THREE.Uniform(new THREE.Vector3(p.pivotT, TONE_PIVOT_OUT, TONE_SATURATION))],
        ['hl', new THREE.Uniform(new THREE.Vector2(TONE_HL_DESAT, TONE_HL_START))],
        ['nightLift', new THREE.Uniform(0)],
        ['blackDig', new THREE.Uniform(0)],
        ['toneKnee', new THREE.Uniform(new THREE.Vector2(TONE_KNEE, 1 - TONE_KNEE))],
      ]),
    });
    this.uExposure = this.uniforms.get('expo') as THREE.Uniform<number>;
    this.uNightLift = this.uniforms.get('nightLift') as THREE.Uniform<number>;
    this.uBlackDig = this.uniforms.get('blackDig') as THREE.Uniform<number>;
  }

  setExposure(e: number): void {
    this.uExposure.value = e;
  }

  /** Display-referred black pedestal — see NIGHT_TOE_LIFT. */
  setNightLift(v: number): void {
    this.uNightLift.value = v;
  }

  /** Display-referred black restore — see GOLDEN_BLACK_DIG. */
  setBlackDig(v: number): void {
    this.uBlackDig.value = v;
  }
}

// ══════════════════════════════════════════════ temporal antialiasing (TAA)

const TAA_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 1.0, 1.0);
}
`;

/**
 * Note on the depth reconstruction: this is the asymmetric-frustum-safe form of
 * `inverse(P) · clip`. A jittered projection *is* an off-centre frustum, so the
 * usual "reconstruct from fov and aspect" shortcut is wrong here; going through
 * the actual inverse-projection entries keeps the sub-pixel offset in the
 * reconstruction, which is the whole point of the exercise.
 *
 * Reconstruction happens in *view* space rather than world space on purpose:
 * the far plane is 12 km and `invViewProj · clip` divides by a w that goes to
 * zero there, so a world-space reconstruction produces infinities across the
 * entire sky. View-space z is bounded by the far plane by construction.
 */
const TAA_FRAG = /* glsl */ `
precision highp float;
// mediump samplers, matching postprocessing's convention for half-float
// buffers: the default sampler precision in an ES 1.00 fragment shader is
// lowp, which is not enough to carry an HDR radiance value.
uniform mediump sampler2D curTex;
uniform mediump sampler2D histTex;
#ifdef GL_FRAGMENT_PRECISION_HIGH
uniform highp sampler2D dTex;
#else
uniform mediump sampler2D dTex;
#endif
uniform mat4 invProj;
uniform mat4 reproj;
uniform vec2 texel;
uniform vec4 blend;   // (alphaMin, resetFlag, sharpen, motionAlpha)

varying vec2 vUv;

float hdLum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
/* Karis weighting: average in a tone-mapped space so one firefly cannot
   dominate the temporal mean. */
vec3 hdTm(vec3 c)   { return c / (1.0 + hdLum(c)); }
/* Exactly invertible for anything hdTm produced: the forward map is a strict
   contraction into luminance < 1, so the denominator can only reach zero if
   something downstream pushed the value out of that range. The floor is the
   guard for that, and every producer below is clamped to the neighbourhood so
   it cannot happen in the first place. */
vec3 hdUnTm(vec3 c) { return c / max(1.0e-3, 1.0 - hdLum(c)); }

/* -- the history fetch, which is the whole ball game ------------------------
   A bilinear fetch of the history is a low-pass filter, and re-applying it every
   frame with 0.86 feedback compounds it into a near-total loss of detail that is
   elongated along the reprojection direction. Measured on the pass-03 captures:
   0 to 12 single-pixel luminance features per megapixel in the 3D image, against
   26000 to 36000 in the DOM-composited HUD of the very same PNG.

   This is the standard remedy: a 5-tap approximation of a 4x4 Catmull-Rom
   kernel (Jimenez / "filmic" TAA). Catmull-Rom has negative lobes, so it is
   sharpening rather than blurring, and the accumulator stops eating resolution.
   Five *bilinear* taps stand in for the 16 texels; the four dropped corners are
   compensated by renormalising against the weight actually gathered, otherwise
   the pass slowly darkens or brightens the image depending on sub-pixel phase.
   The result is clamped to the current neighbourhood downstream, which bounds
   Catmull-Rom's overshoot as a side effect. */
vec3 fetchHistory(vec2 uv, vec2 texelSz) {
  vec2 texSize = 1.0 / texelSz;
  vec2 pos = uv * texSize;
  vec2 c1 = floor(pos - 0.5) + 0.5;
  vec2 f = pos - c1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 c0 = (c1 - 1.0) * texelSz;
  vec2 c3 = (c1 + 2.0) * texelSz;
  vec2 c12 = (c1 + w2 / w12) * texelSz;

  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  float k;
  k = w12.x * w0.y;  acc += max(texture2D(histTex, vec2(c12.x, c0.y)).rgb, vec3(0.0)) * k;  wsum += k;
  k = w0.x * w12.y;  acc += max(texture2D(histTex, vec2(c0.x, c12.y)).rgb, vec3(0.0)) * k;  wsum += k;
  k = w12.x * w12.y; acc += max(texture2D(histTex, vec2(c12.x, c12.y)).rgb, vec3(0.0)) * k; wsum += k;
  k = w3.x * w12.y;  acc += max(texture2D(histTex, vec2(c3.x, c12.y)).rgb, vec3(0.0)) * k;  wsum += k;
  k = w12.x * w3.y;  acc += max(texture2D(histTex, vec2(c12.x, c3.y)).rgb, vec3(0.0)) * k;  wsum += k;
  // wsum stays within a few percent of 1 for every f in [0,1): w12 is bounded
  // below by 1.0 and the two outer lobes never exceed 0.0625 in magnitude, so
  // the guard exists only so a denormal sub-pixel phase cannot emit a NaN into
  // the history buffer.
  //
  // The final max() is NOT redundant with the per-tap ones: w0 and w3 are the
  // kernel's *negative* lobes, so a bright neighbour can drive a channel of the
  // sum below zero even though every tap was non-negative. A negative radiance
  // reaching hdTm() would put its denominator near zero and produce an infinity
  // that the neighbourhood clamp cannot repair, because the clamp is applied
  // after the tone-map contraction.
  return max(acc / max(wsum, 1.0e-4), vec3(0.0));
}

void main() {
  vec3 cur = max(texture2D(curTex, vUv).rgb, vec3(0.0));

  if (blend.y > 0.5) { gl_FragColor = vec4(cur, 1.0); return; }

  // Neighbourhood statistics from a 5-tap cross rather than the full 3x3 box.
  // Four fewer fetches, which is exactly what the Catmull-Rom history fetch
  // above costs, so the pass is tap-for-tap the same price as before. The
  // estimator is noisier with five samples than with nine, which is why
  // TAA_SIGMA is widened to compensate.
  vec3 sC = hdTm(cur);
  vec3 sL = hdTm(max(texture2D(curTex, vUv - vec2(texel.x, 0.0)).rgb, vec3(0.0)));
  vec3 sR = hdTm(max(texture2D(curTex, vUv + vec2(texel.x, 0.0)).rgb, vec3(0.0)));
  vec3 sD = hdTm(max(texture2D(curTex, vUv - vec2(0.0, texel.y)).rgb, vec3(0.0)));
  vec3 sU = hdTm(max(texture2D(curTex, vUv + vec2(0.0, texel.y)).rgb, vec3(0.0)));

  vec3 m1 = sC + sL + sR + sD + sU;
  vec3 m2 = sC * sC + sL * sL + sR * sR + sD * sD + sU * sU;
  vec3 nmin = min(min(min(min(sC, sL), sR), sD), sU);
  vec3 nmax = max(max(max(max(sC, sL), sR), sD), sU);

  vec3 mean = m1 * 0.2;
  vec3 sigma = sqrt(max(m2 * 0.2 - mean * mean, vec3(0.0)));
  vec3 clipLo = max(nmin, mean - TAA_SIGMA * sigma);
  vec3 clipHi = min(nmax, mean + TAA_SIGMA * sigma);

  // Reproject this pixel into the previous frame.
  float dz = texture2D(dTex, vUv).x * 2.0 - 1.0;
  vec2 ndc = vUv * 2.0 - 1.0;
  vec3 vpos = vec3(
    invProj[0][0] * ndc.x + invProj[3][0],
    invProj[1][1] * ndc.y + invProj[3][1],
    invProj[3][2]);
  vpos *= 1.0 / (invProj[2][3] * dz + invProj[3][3]);

  vec4 pc = reproj * vec4(vpos, 1.0);
  // Guard the perspective divide before it happens: a point that reprojects
  // behind the previous camera has w <= 0, and letting that produce an inf
  // would make every downstream comparison implementation-defined.
  float pw = max(pc.w, 1.0e-6);
  vec2 prevUv = (pc.xy / pw) * 0.5 + 0.5;

  float ok = step(0.0, prevUv.x) * step(prevUv.x, 1.0) *
             step(0.0, prevUv.y) * step(prevUv.y, 1.0) * step(1.0e-6, pc.w);

  vec3 hist = hdTm(fetchHistory(prevUv, texel));
  vec3 held = clamp(hist, clipLo, clipHi);

  // How far the history had to be dragged back into the neighbourhood is a
  // free disocclusion / shading-change estimate: when it is large the history
  // is describing a different surface and must be dropped fast.
  float span = length(clipHi - clipLo) + 1.0e-4;
  float rej = clamp(length(held - hist) / span, 0.0, 1.0);

  vec3 curT = sC;
  // Mild unsharp against the resolve softening, clamped to the neighbourhood.
  // The clamp is not cosmetic: it both suppresses ringing at hard edges and
  // guarantees the blended result stays inside the range of colours the
  // forward tone map actually produced, which is what keeps hdUnTm invertible.
  //
  // LUMA-ONLY on purpose. A per-channel unsharp pushes single channels toward
  // their own neighbourhood extremes at high-contrast edges, and combined with
  // the per-channel history clip below it manufactures isolated magenta/green
  // pixels along dark trim against bright ground — the pass-09 "purple pixel
  // speckle on the rear deck" finding. Sharpening the luminance and letting
  // chroma ride keeps acutance without inventing colours.
  float sharpL = dot(curT - mean, vec3(0.2126, 0.7152, 0.0722)) * blend.z;
  curT = clamp(curT + vec3(sharpL), nmin, nmax);

  // Screen-space distance travelled, in pixels. Reprojection is only valid for
  // the static world, so the further a pixel moved the likelier it is that its
  // history belongs to a different surface: the car, a rival, a spinning wheel,
  // or a camera easing into a new pose. Distant geometry moves well under a
  // pixel and keeps the whole accumulation; the near tarmac at 200 km/h moves
  // ~50 px and drops to a two-frame window, which is what stops the streaming
  // foreground being smeared by the accumulator instead of by the shutter.
  float moved = length((prevUv - vUv) / texel);
  float motionAlpha = blend.w * smoothstep(TAA_MOTION_LO, TAA_MOTION_HI, moved);

  float alpha = mix(1.0, blend.x, ok);
  alpha = clamp(alpha + rej * 0.6 + motionAlpha, blend.x, 1.0);

  gl_FragColor = vec4(hdUnTm(mix(held, curT, alpha)), 1.0);
}
`;

const TAA_COPY_FRAG = /* glsl */ `
precision highp float;
uniform mediump sampler2D curTex;
varying vec2 vUv;
void main() { gl_FragColor = texture2D(curTex, vUv); }
`;

/** Radical-inverse Halton sequence — the standard TAA jitter generator. */
function halton(index: number, base: number): number {
  let f = 1;
  let r = 0;
  let i = index;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

/**
 * Temporal antialiasing with neighbourhood clipping.
 *
 * Why this exists: the vegetation LOD cross-fade in Scatter and the LOD stipple
 * on the tree cards resolve visibility with a per-pixel `discard` driven by
 * interleaved gradient noise. That is the correct way to author a cross-fade,
 * but it only becomes a *fade* once something integrates it over time or over
 * sub-pixel samples — otherwise it is a dot screen, which is what every critic
 * called out on the conifers and the hedge line. MSAA cannot fix it (a
 * `discard` kills every sample of the fragment), so the resolve has to be
 * temporal. It also cleans the power-line and guardrail edges that SMAA's
 * morphological pass cannot reconstruct because they are thinner than a pixel.
 *
 * Safety: the history is clipped to the current frame's local 3×3 colour range
 * before it is blended. That is a hard bound — even if the reprojection were
 * completely wrong the output can never leave the range of colours already
 * present in this frame's neighbourhood, so the failure mode is "slightly soft
 * and still aliased", never "smeared". There is no per-object velocity buffer,
 * so moving rivals and spinning wheels fall back to the current frame via that
 * clip rather than ghosting.
 *
 * Cost: one full-res resolve (5 colour taps for the neighbourhood cross,
 * 5 bilinear taps for the Catmull-Rom history fetch, 1 depth tap) plus one
 * full-res copy into the history buffer, and two RGBA16F targets. That is the
 * same tap count as the previous 3x3-box + single-bilinear-history version.
 */
class TemporalAAPass extends Pass {
  private readonly historyA: THREE.WebGLRenderTarget;
  private readonly historyB: THREE.WebGLRenderTarget;
  private readonly resolveMaterial: THREE.ShaderMaterial;
  private readonly copyMaterial: THREE.ShaderMaterial;
  /** Halton(2,3) offsets in the range [-0.5, 0.5], interleaved x,y. */
  private readonly offsets: Float32Array;
  /** false → read A / write B, true → read B / write A. */
  private flipped = false;
  private needsReset = true;

  constructor() {
    super('TemporalAAPass');
    this.needsSwap = true;
    this.needsDepthTexture = true;

    const rtOpts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.historyA = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this.historyA.texture.name = 'TAA.HistoryA';
    this.historyB = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this.historyB.texture.name = 'TAA.HistoryB';

    this.resolveMaterial = new THREE.ShaderMaterial({
      name: 'TAAResolveMaterial',
      vertexShader: TAA_VERT,
      fragmentShader: TAA_FRAG,
      defines: {
        TAA_SIGMA: TAA_CLIP_SIGMA.toFixed(3),
        TAA_MOTION_LO: TAA_MOTION_PX_LO.toFixed(3),
        TAA_MOTION_HI: TAA_MOTION_PX_HI.toFixed(3),
      },
      uniforms: {
        curTex: new THREE.Uniform(null),
        histTex: new THREE.Uniform(null),
        dTex: new THREE.Uniform(null),
        invProj: new THREE.Uniform(new THREE.Matrix4()),
        reproj: new THREE.Uniform(new THREE.Matrix4()),
        texel: new THREE.Uniform(new THREE.Vector2(1 / 1920, 1 / 1080)),
        blend: new THREE.Uniform(
          new THREE.Vector4(TAA_ALPHA_MIN, 1, TAA_SHARPEN, TAA_MOTION_ALPHA),
        ),
      },
      depthTest: false,
      depthWrite: false,
    });
    this.resolveMaterial.blending = THREE.NoBlending;

    this.copyMaterial = new THREE.ShaderMaterial({
      name: 'TAACopyMaterial',
      vertexShader: TAA_VERT,
      fragmentShader: TAA_COPY_FRAG,
      uniforms: { curTex: new THREE.Uniform(null) },
      depthTest: false,
      depthWrite: false,
    });
    this.copyMaterial.blending = THREE.NoBlending;

    this.fullscreenMaterial = this.resolveMaterial;

    this.offsets = new Float32Array(TAA_PHASES * 2);
    for (let i = 0; i < TAA_PHASES; i++) {
      this.offsets[i * 2] = halton(i + 1, 2) - 0.5;
      this.offsets[i * 2 + 1] = halton(i + 1, 3) - 0.5;
    }
  }

  /** Sub-pixel offset for frame `frame`, in device pixels, written into `out`. */
  jitterFor(frame: number, out: THREE.Vector2): THREE.Vector2 {
    const i = (frame % TAA_PHASES) * 2;
    return out.set(this.offsets[i], this.offsets[i + 1]);
  }

  /**
   * @param invProj inverse of *this* frame's jittered projection matrix
   * @param reproj  previous unjittered viewProjection × this frame's camera world matrix
   */
  setMatrices(invProj: THREE.Matrix4, reproj: THREE.Matrix4): void {
    (this.resolveMaterial.uniforms.invProj.value as THREE.Matrix4).copy(invProj);
    (this.resolveMaterial.uniforms.reproj.value as THREE.Matrix4).copy(reproj);
  }

  /** Drop the history — call on a camera cut, a resize or a mode change. */
  invalidate(): void {
    this.needsReset = true;
  }

  override setDepthTexture(depthTexture: THREE.Texture): void {
    this.resolveMaterial.uniforms.dTex.value = depthTexture;
  }

  override setSize(width: number, height: number): void {
    this.historyA.setSize(width, height);
    this.historyB.setSize(width, height);
    (this.resolveMaterial.uniforms.texel.value as THREE.Vector2).set(1 / width, 1 / height);
    this.needsReset = true;
  }

  override render(
    renderer: THREE.WebGLRenderer,
    inputBuffer: THREE.WebGLRenderTarget,
    outputBuffer: THREE.WebGLRenderTarget,
  ): void {
    const read = this.flipped ? this.historyB : this.historyA;
    const write = this.flipped ? this.historyA : this.historyB;
    const u = this.resolveMaterial.uniforms;

    u.curTex.value = inputBuffer.texture;
    u.histTex.value = read.texture;
    (u.blend.value as THREE.Vector4).set(
      TAA_ALPHA_MIN,
      this.needsReset ? 1 : 0,
      this.needsReset ? 0 : TAA_SHARPEN,
      TAA_MOTION_ALPHA,
    );

    // Resolve into the write half of the history pair…
    this.fullscreenMaterial = this.resolveMaterial;
    renderer.setRenderTarget(write);
    renderer.render(this.scene, this.camera);

    // …then publish it to the chain. The copy is what lets the history survive
    // the composer's ping-pong, which overwrites both of its own buffers every
    // frame.
    this.copyMaterial.uniforms.curTex.value = write.texture;
    this.fullscreenMaterial = this.copyMaterial;
    renderer.setRenderTarget(this.renderToScreen ? null : outputBuffer);
    renderer.render(this.scene, this.camera);

    this.flipped = !this.flipped;
    this.needsReset = false;
  }
}

// ═════════════════════════════════════════════════════════════════ the chain

export class PostFX implements IPostFX {
  private readonly composer: EffectComposer;
  private readonly renderer: THREE.WebGLRenderer;

  private readonly renderPass: RenderPass;

  /**
   * Depth of field is built on first use, not at boot — see the census in the
   * file header. `dofIndex` is where it belongs in the chain, `dofWanted` is
   * whether the tier permits one at all.
   */
  private dofPass: EffectPass | null = null;
  private dof: DepthOfFieldEffect | null = null;
  private readonly dofIndex: number = 0;
  private readonly dofWanted: boolean = false;

  private readonly mbPass: EffectPass | null = null;
  private readonly motionBlur: CameraMotionBlurEffect | null = null;

  private readonly taa: TemporalAAPass | null = null;
  /** True once a jittered projection has been pushed onto the shared camera. */
  private jittering = false;
  private hasPrevViewProj = false;
  private taaMode: CameraMode = CameraMode.Chase;

  private readonly bloom: BloomEffect | null = null;
  private readonly ca: ChromaticAberrationEffect | null = null;
  private readonly vignette: VignetteEffect | null = null;
  private readonly lensDirt: LensDirtEffect | null = null;
  private readonly contactAO: ContactOcclusionEffect | null = null;
  private readonly toneMapping: FilmicToneMappingEffect | null = null;
  private readonly grain: FilmGrainEffect;

  /** True when this chain owns tone mapping (i.e. the renderer runs linear HDR). */
  private readonly hdrChain: boolean;

  /** Camera-history state for the motion blur. */
  private hasHistory = false;
  private prevMode: CameraMode = CameraMode.Chase;
  /** `Pass.mainCamera` is write-only, so track what we last pushed. */
  private activeCamera: THREE.Camera;

  private frame = 0;
  private disposed = false;

  constructor(private readonly ctx: GameContext) {
    const q: QualitySettings = ctx.quality;
    this.renderer = ctx.renderer;
    this.activeCamera = ctx.camera;
    this.hdrChain = q.tier !== 'low';

    this.composer = new EffectComposer(ctx.renderer, {
      // Half-float ping-pong buffers: mandatory for an HDR chain, and they also
      // stop the intermediate passes from banding the sky before we ever get to
      // the dither.
      frameBufferType: THREE.HalfFloatType,
      depthBuffer: true,
      stencilBuffer: false,
      multisampling: 0, // SMAA resolves edges; MSAA on an HDR target is a waste
    });

    this.renderPass = new RenderPass(ctx.scene, ctx.camera);
    this.composer.addPass(this.renderPass);

    if (this.hdrChain) {
      // The chain owns the operator from here on; the renderer must not also
      // tone map or the image is squashed twice.
      this.renderer.toneMapping = THREE.NoToneMapping;

      const dp = this.renderer.getDrawingBufferSize(_size);

      // ── SSAO ────────────────────────────────────────────────────────────────
      if (q.ssao) {
        const ao = new N8AOPostPass(ctx.scene, ctx.camera, dp.x, dp.y);
        const cfg = ao.configuration as Record<string, unknown>;

        // ── the single most expensive line in this file ──────────────────────
        // N8AOPostPass ships with `autoDetectTransparency` on. It re-runs
        // `detectTransparency()` from `render()` *every frame*, walking the
        // whole scene graph looking for a transparent material; this game has
        // several (glass, smoke, spray, foliage cards), so it latches
        // `transparencyAware = true` and from then on every frame additionally:
        //   • allocates a Map and traverses the scene four more times,
        //   • issues two more full `renderer.render(scene, camera)` calls,
        //     each of which re-runs the whole cascaded shadow map pass,
        //   • clears two more full-resolution colour+depth targets.
        // We do not need AO to be transparency-aware. Assign through the config
        // proxy first (that is the only path that also clears the auto-detect
        // flag, and it fires because the constructor has already latched the
        // value to true), then belt-and-braces the field itself for the case
        // where no transparent material existed at construction time.
        cfg.transparencyAware = false;
        (ao as { autoDetectTransparency: boolean }).autoDetectTransparency = false;

        // 0.75 m is tuned to the scale of the things that need contact shadows
        // here: tyre/tarmac contact patches, kerb undercuts, guardrail posts,
        // the gap under the car. The old 1.4 m spread the occlusion so wide
        // that the contact patch itself came out the same value as the road a
        // metre away, which is exactly the "nothing is grounded" note.
        cfg.aoRadius = 0.75;
        // ── THE BUG that made this pass invisible for three review rounds ─────
        // `distanceFalloff` is not a 0..1 strength. Inside n8ao's EffectShader it
        // becomes the *range-check window*:
        //     window = aoRadius * distanceFalloff * 0.2
        //     rangeCheck = smoothstep(0, 1, window / |depth(tap) - depth(sample)|)
        // At 0.55 that window was 0.75 · 0.55 · 0.2 = 8.25 CENTIMETRES. An
        // occluder has to sit within 8 cm of the sample point *in view depth* to
        // register at all — but a hemisphere of radius 0.75 m puts most of its
        // samples 0.2–0.7 m from the surface, so every one of them came back
        // weighted at 8–20 %. Sixteen samples of a heavily occluded contact
        // patch summed to occ ≈ 0.95, which even at intensity 4 is a 15 % dim:
        // a flat, uniform, unreadable tint rather than a contact wedge. That is
        // why the review measured "the tarmac under the car is the same value as
        // the tarmac beside it" while a fully configured AO pass was running.
        // 1.6 gives a 0.24 m window — about a third of the radius, which is the
        // ratio n8ao's own defaults imply (1.0 · 0.2 of a 5 m radius = 1 m).
        cfg.distanceFalloff = 1.6;
        // 4.0 → 2.2, and that is a *reduction in the exponent, not in the AO*.
        // `finalAo = pow(occ, intensity)`, and with the range check repaired occ
        // at a real contact patch drops from ~0.95 to ~0.6, so the same exponent
        // would give 0.6^4 = 13 % remaining light — a black hole under the car.
        // 0.6^2.2 = 0.32 (a 68 % contact wedge) while open flat tarmac at
        // occ ≈ 0.97 stays at 0.94, i.e. a 6 % dim. Both ends checked, which is
        // the part that was missing last pass.
        //
        // Standing caveat: n8ao multiplies its occlusion into the *composited*
        // colour, direct light included, because there is no G-buffer here to
        // isolate the indirect term. Once sky-lighting's sun actually reaches the
        // frame, creases will be losing some direct light too. If pass 04 reads
        // heavy, this exponent is the number to walk back — not the falloff.
        cfg.intensity = 2.2;
        // 16 → 10 at ultra. This is the payment for the full-resolution contact
        // term added below: an n8ao sample is far more expensive than a depth tap
        // (a matrix multiply, a perspective divide, a texture fetch and three
        // smoothsteps each), so six of them at 960×540 buys the six full-res
        // depth fetches ContactOcclusionEffect needs with room to spare. The
        // short range that the lost samples were covering is exactly the range
        // the new term now covers properly.
        cfg.aoSamples = q.tier === 'ultra' ? 10 : 8;
        // ── why the denoise got *smaller*, not bigger ─────────────────────────
        // 4 samples over a 12-texel radius, twice, at half resolution is a
        // 48-full-res-pixel blur kernel. That is wider than the entire tyre
        // contact patch at the framing of shot 09, so the one piece of
        // occlusion that sells weight — the hard, tight, dark wedge where
        // rubber meets tarmac — was being averaged out against the open road
        // beside it before it ever reached the screen. Keeping the radius tight
        // preserves contact-scale detail; 6 samples rather than 8 is the rest of
        // the budget for the new contact term.
        cfg.denoiseSamples = 6;
        cfg.denoiseRadius = 5;
        cfg.denoiseIterations = 1;
        // Half-res + depth-aware upsample is a ~3× saving and, after the Poisson
        // denoise, visually indistinguishable at 1080p.
        cfg.halfRes = true;
        cfg.depthAwareUpsampling = true;
        cfg.colorMultiply = true;
        cfg.screenSpaceRadius = false;
        // Temporal accumulation only helps a static camera; ours never is.
        cfg.accumulate = false;
        // Leave gammaCorrection alone: n8ao auto-selects it from renderToScreen,
        // and since we are mid-chain it correctly stays in linear space.
        this.composer.addPass(ao);
      }

      // ── Temporal antialiasing ───────────────────────────────────────────────
      // After AO (so the AO's own sample noise gets integrated too) and before
      // everything that spreads energy around, because a bloom or a blur run on
      // a stippled image and then temporally resolved would keep the stipple's
      // low-frequency beat.
      if (q.tier === 'ultra' || q.tier === 'high') {
        this.taa = new TemporalAAPass();
        this.composer.addPass(this.taa);
      }

      // ── Depth of field ──────────────────────────────────────────────────────
      // Reserved, not built. `updateDepthOfField` disables this pass in every
      // driving camera (Chase/Hood/Cockpit/Bumper) and only enables it in
      // Orbit/Cinematic, close-subject, near-stationary — i.e. never during
      // play. Built eagerly it still cost eight resident render targets
      // (DoF.Intermediate, .Masked.Far, .Bokeh.Near, .Bokeh.Far, .CoC,
      // .CoC.Blurred and the Kawase blur pair), ≈30 MB at 1080p, for zero draws.
      // Deferring costs nothing in latency: postprocessing compiles a pass's
      // programs on its first *render*, so the shader-compile hitch was always
      // on the first enabled frame and is exactly where it was before.
      this.dofWanted = q.depthOfField;
      this.dofIndex = this.composer.passes.length;

      // ── Motion blur ─────────────────────────────────────────────────────────
      if (q.motionBlur) {
        // Tap budget follows the streak length. At the old 86 px cap it took 16
        // taps to avoid resolving into discrete ghost copies; at 16 px, ten taps
        // is already better than one per pixel — and every tap now costs a depth
        // fetch as well, so the count comes down rather than up. The shorter
        // streak is also far kinder to the texture cache.
        const samples = q.tier === 'ultra' ? 10 : q.tier === 'high' ? 8 : 6;
        this.motionBlur = new CameraMotionBlurEffect(samples);
        this.mbPass = new EffectPass(ctx.camera, this.motionBlur);
        this.mbPass.enabled = false;
        this.composer.addPass(this.mbPass);
      }

      // ── Bloom / lens / grade ────────────────────────────────────────────────
      // NOTE ON ORDER, because it is not the array order. `EffectPass` does
      // `effects.sort((a, b) => b.attributes - a.attributes)`, and the attribute
      // values are NONE = 0, DEPTH = 1, CONVOLUTION = 2. So the pass always runs
      // convolution effects first, then depth-reading effects, then the rest in
      // the order they were pushed (Array#sort is stable). The list below is
      // written in the order that sort produces, so reading it top-to-bottom is
      // correct — but moving an entry will not reorder anything unless its
      // attributes change.
      //
      // Ordering inside this pass is load-bearing:
      //  1. ChromaticAberration is a CONVOLUTION effect that re-fetches R and B
      //     from the *pass input buffer*. It must therefore run first, before
      //     anything has modified `color0`, or its green channel desynchronises
      //     from its red/blue channels and bloom comes out tinted.
      //  2. Contact occlusion multiplies down creases and contact patches. It
      //     has to happen before bloom — an occluded crease must not be a bloom
      //     source — and it reads only the depth buffer, so it is not a second
      //     convolution effect and may share this pass. Running it here rather
      //     than as a pass of its own costs no extra full-resolution read/write
      //     and no extra render target.
      //  3. Bloom adds veiling glare in linear HDR (ADD, not SCREEN — SCREEN is
      //     an LDR operator and saturates nonsense above 1.0).
      //  4. Lens dirt reads the post-bloom luminance as its gate.
      //  5. Vignette multiplies down the corners, still pre-tone-map.
      //  6. Tone mapping (AgX) closes out the HDR portion and applies exposure.
      const effects: Effect[] = [];

      this.ca = new ChromaticAberrationEffect({
        blendFunction: BlendFunction.SRC,
        offset: new THREE.Vector2(CA_BASE, CA_BASE),
        radialModulation: true,
        // Dead zero across the middle third of the frame. Anything composed on
        // the centre line — which in a chase cam is the road, the car and the
        // lane markings — must never fringe.
        modulationOffset: CA_CENTRE_CLEAR,
      });
      effects.push(this.ca);

      this.contactAO = new ContactOcclusionEffect();
      // Strength is the SAME on every tier. It used to be CAO_STRENGTH * 1.25
      // where there is no n8ao, on the argument that this term then has to
      // "stand in for the mid-range band" — which it cannot: it is a curvature
      // estimator with a ~0.1 m screen-bounded radius and n8ao is a 0.75 m
      // horizon estimator, so they do not measure the same thing and scaling one
      // does not substitute for the other. All the boost actually did was make
      // whatever this term got wrong 25 % more visible on the tier least able to
      // afford a second look. If `medium` reads under-occluded, the answer is to
      // give it n8ao at a lower sample count, not to over-drive this.
      effects.push(this.contactAO);

      if (q.bloom) {
        this.bloom = new BloomEffect({
          blendFunction: BlendFunction.ADD,
          luminanceThreshold: BLOOM_THRESHOLD,
          luminanceSmoothing: BLOOM_SMOOTHING,
          intensity: BLOOM_INTENSITY,
          mipmapBlur: true,
          // 8 levels at half-res 1080p bottoms out around 4 px, i.e. a halo
          // roughly a quarter of the frame wide at its faintest. Seven levels
          // gave the tail-light bar a ~20 px fringe; the note asked for ~40 px
          // and for large soft halos to be *possible*, which needs the extra
          // octave. Two more 8×4-ish draws — free.
          levels: 8,
          radius: 0.84,
        });
        // ── a full-resolution pass nobody asked for ───────────────────────────
        // BloomEffect sizes its LuminancePass from the *base* resolution, so the
        // threshold pass was rendering 1920×1080 into an RGBA16F target — 16.6 MB
        // written per frame — purely to feed a mipmap chain whose very first
        // level is 960×540 anyway. Halving it costs nothing visually: the mipmap
        // targets are sized from the base resolution independently of the input,
        // so every level keeps exactly the size it had (960, 480, 240 … 7) and
        // only the first downsample becomes 1:1 instead of 2:1. This is where the
        // budget for the contact-occlusion taps below actually comes from.
        this.bloom.luminancePass.resolution.scale = 0.5;
        effects.push(this.bloom);
      }

      // Gate the dirt on bloom's own output buffer when bloom exists.
      this.lensDirt = new LensDirtEffect(this.bloom !== null ? this.bloom.texture : null);
      effects.push(this.lensDirt);

      this.vignette = new VignetteEffect({
        blendFunction: BlendFunction.SRC,
        technique: VignetteTechnique.DEFAULT,
        offset: VIGNETTE_OFFSET,
        darkness: VIGNETTE_DARKNESS,
      });
      effects.push(this.vignette);

      // AgX colour science with our own sigmoid — see FilmicToneMappingEffect.
      // Exposure is pushed in from `renderer.toneMappingExposure` in update(),
      // rather than relying on three's implicit upload of that uniform.
      this.toneMapping = new FilmicToneMappingEffect();
      this.toneMapping.setExposure(clamp(this.renderer.toneMappingExposure, 0.02, 16));
      effects.push(this.toneMapping);

      this.composer.addPass(new EffectPass(ctx.camera, ...effects));
    }

    // ── Resolve + output ──────────────────────────────────────────────────────
    // SMAA and the grain/dither share the last pass so the dither lands in the
    // same shader invocation that performs the sRGB encode and the 8-bit write.
    // With TAA running, SMAA's job shrinks to the edges the temporal resolve
    // has just rejected — anything moving relative to the world. Its expensive
    // presets buy longer diagonal-edge searches, which is exactly the work TAA
    // has already done, so the tiers that have TAA step down one notch.
    const smaa = new SMAAEffect({
      preset:
        q.tier === 'ultra'
          ? SMAAPreset.HIGH
          : q.tier === 'high'
            ? SMAAPreset.MEDIUM
            : q.tier === 'medium'
              ? SMAAPreset.MEDIUM
              : SMAAPreset.LOW,
      // Colour edge detection: luma-only misses the chroma edges that road
      // markings and brake lights are made of.
      edgeDetectionMode: EdgeDetectionMode.COLOR,
    });
    // ── ENCODE THE TAPS, DO NOT MOVE THE THRESHOLD ────────────────────────────
    //
    // SMAA's thresholds are authored for a *gamma-encoded* buffer and every
    // inter-pass buffer in postprocessing is linear by construction. The
    // previous answer was to drop the threshold to 0.022 so that shadow edges —
    // an obviously stepped panel edge sits at ~0.02 linear delta — would trip
    // it, with the note that over-detection in the highlights is harmless
    // because SMAA only blends along recognised patterns.
    //
    // It is harmless to the IMAGE. It is not harmless to the FRAME. The weights
    // shader is
    //     vec2 e = texture2D(inputBuffer, vUv).rg;
    //     if (e.g > 0.0) { diagonal search, orthogonal search, area, corners }
    //     if (e.r > 0.0) { the same again vertically }
    // so a flagged pixel costs 30-60 dependent texture fetches and an unflagged
    // one costs a single fetch, and there is no stencil to skip them with
    // (postprocessing allocates the edges target with `depthBuffer: false`).
    // The edge map is the pass's cost function. Measured at 1920×1080 with the
    // threshold at 0.022: 10.2 % of the frame flagged, and the pass's marginal
    // cost 8.2 ms against 6.1 ms at 3.1 % coverage (tools/probe84.mjs).
    //
    // A threshold cannot fix this, because the two ends want it moved in
    // opposite directions: linear space *compresses* contrast in the shadows,
    // where the old value was too high, and *expands* it in the highlights,
    // where the same value is far too low and floods sky, cloud and sunlit
    // tarmac with edges that no viewer could see. The quantity being compared
    // is simply in the wrong space.
    //
    // So put it in the right space. `hdEdgeTap` below encodes each colour tap
    // before the difference is taken, which is what the reference implementation
    // assumes, and the threshold goes back to a value from SMAA's own
    // documentation. Both ends improve: a shadow edge at 0.02 linear delta on a
    // 0.01 background becomes a ~0.09 encoded delta and is now DETECTED where
    // the old 0.022 linear threshold missed it, while a 0.03 linear delta in a
    // 0.8 highlight becomes 0.017 encoded and is correctly ignored.
    //
    // ── measured, and measured in a way a loaded machine cannot distort ───────
    // tools/probe87.mjs compares the two EDGE MASKS pixel by pixel at 1920×1080,
    // which is a deterministic GPU output rather than a stopwatch reading. If
    // this change were merely a raised threshold, the new set would be a strict
    // subset of the old and `only after` would be empty. It is not:
    //
    //   scene          before    after     both   only before   ONLY AFTER
    //   noon           10.07 %   5.99 %   4.48 %      5.59 %       1.51 %  (25 % of after)
    //   golden 17.6    10.87 %   7.34 %   5.39 %      5.47 %       1.94 %  (27 %)
    //   dawn 6.4        9.24 %   5.68 %   4.20 %      5.04 %       1.48 %  (26 %)
    //   night 21.9      1.94 %   1.51 %   0.92 %      1.02 %       0.59 %  (39 %)
    //
    // The sets CROSS. A quarter of everything the antialiaser now works on was
    // previously not antialiased at all, and that share is largest in the
    // darkest scene — which is the exact failure the 0.022 threshold was chosen
    // to fix and did not. Meanwhile the weights shader's workload falls by 40 %.
    //
    // NO TIMING IS CLAIMED HERE. The development machine's noise floor at the
    // time of writing was ±11 ms per invocation on a NULL control (probe86: the
    // same configuration measured against itself, two arms 60 ms apart), so a
    // millisecond figure would have been invented rather than measured. The
    // quantity above is exact and repeatable; see probe83/84 for what the pass
    // costs when the machine is quiet enough to ask.
    const encodedEdges = useEncodedEdgeDetection(smaa);
    smaa.edgeDetectionMaterial.edgeDetectionThreshold =
      encodedEdges ? SMAA_EDGE_THRESHOLD : SMAA_EDGE_THRESHOLD_LINEAR;
    this.grain = new FilmGrainEffect(this.hdrChain ? FILM_GRAIN : FILM_GRAIN * 0.6, 1);
    this.composer.addPass(new EffectPass(ctx.camera, smaa, this.grain));

    // Match the composer buffers to the current backing store.
    this.syncComposerSize();
  }

  // ─────────────────────────────────────────────────────────────────── sizing

  private syncComposerSize(): void {
    // Pass the renderer's *CSS* size: EffectComposer.setSize only forwards to
    // renderer.setSize when the value differs, then sizes its buffers from
    // getDrawingBufferSize(). Feeding it device pixels here would multiply the
    // pixel ratio in twice on every resize.
    this.renderer.getSize(_size);
    this.composer.setSize(_size.x, _size.y, false);
  }

  setSize(_w: number, _h: number): void {
    if (this.disposed) return;
    this.syncComposerSize();
  }

  // ─────────────────────────────────────────────────────────────────── update

  update(dt: number, ctx: GameContext): void {
    if (this.disposed) return;
    this.frame++;

    const camera = ctx.camera;
    const q = ctx.quality;
    const speed = ctx.physics ? ctx.physics.telemetry.speedAbs : 0;
    const speedT = smoothstep(SPEED_LO, SPEED_HI, speed);

    // Keep RenderPass and the effects pointed at the live camera: main.ts swaps
    // ctx.camera to the rig's camera during boot, and a rig is free to swap
    // cameras per mode.
    if (this.activeCamera !== camera) {
      this.activeCamera = camera;
      this.composer.setMainCamera(camera);
    }

    const exposure = clamp(this.renderer.toneMappingExposure, 0.02, 16);
    const night = ctx.env ? 1 - clamp(ctx.env.state.daylight, 0, 1) : 0;

    if (this.hdrChain) {
      // Defensive: if another subsystem re-asserts a tone mapping operator on
      // the renderer we would tone map twice. Cheap compare, no allocation.
      if (this.renderer.toneMapping !== THREE.NoToneMapping) {
        this.renderer.toneMapping = THREE.NoToneMapping;
      }

      // ── Bloom ───────────────────────────────────────────────────────────────
      if (this.bloom !== null) {
        // The threshold is authored in display-referred terms but the buffer is
        // scene-linear and un-exposed at this point, so divide it through by the
        // current stop. Result: the bloom picks the same *visible* highlights at
        // dawn, noon and midnight instead of vanishing when the sun sets.
        //
        // The knee has to be divided through as well. Leaving it at a fixed
        // linear width was the actual bug behind the dead night emissives: at
        // exposure 4.5 the gate opened at 0.14 but did not reach full weight
        // until 0.54, so a tail lamp sitting at ~0.25 scene-linear entered the
        // bloom buffer at eight percent strength and produced no visible halo.
        this.bloom.luminanceMaterial.threshold = BLOOM_THRESHOLD / exposure;
        this.bloom.luminanceMaterial.smoothing = BLOOM_SMOOTHING / exposure;
        // Slightly more glare at speed — pressure on the eye, plus it hides the
        // resolution loss from dynamic resolution scaling. And considerably more
        // at night, where emissive glare is the whole photographic subject.
        this.bloom.intensity =
          BLOOM_INTENSITY * (1 + 0.22 * speedT) * (1 + (BLOOM_NIGHT_GAIN - 1) * night);
      }

      // ── Tone mapping ────────────────────────────────────────────────────────
      if (this.toneMapping !== null) {
        this.toneMapping.setExposure(exposure);
        // Night floor — display-referred pedestal, exactly 0 in daylight.
        this.toneMapping.setNightLift(NIGHT_TOE_LIFT * night);
        // Golden-hour black restore — driven by Environment's venue-gated
        // punch dial (0 off the street venue and outside the low clear sun,
        // so the tone curve is untouched everywhere the incumbents were
        // calibrated). Duck-typed: goldenPunch is not on the frozen
        // IEnvironment contract.
        const punch = ctx.env
          ? ((ctx.env as unknown as { goldenPunch?: number }).goldenPunch ?? 0)
          : 0;
        this.toneMapping.setBlackDig(GOLDEN_BLACK_DIG * clamp(punch, 0, 1));
      }

      // ── Chromatic aberration ────────────────────────────────────────────────
      if (this.ca !== null) {
        // Split x/y by aspect so the fringe is isotropic; the shader multiplies
        // the y component by `aspect`.
        const k = CA_BASE * (0.55 + 0.9 * speedT);
        const aspect = Math.max(0.2, camera.aspect);
        this.ca.offset.set(k, k / aspect);
      }

      // ── Vignette ────────────────────────────────────────────────────────────
      if (this.vignette !== null) {
        this.vignette.darkness = VIGNETTE_DARKNESS + 0.13 * speedT;
        this.vignette.offset = VIGNETTE_OFFSET - 0.05 * speedT;
      }

      // ── Contact occlusion ───────────────────────────────────────────────────
      // The projection scale is what converts the world-space contact radius into
      // a screen radius per pixel, so it has to be refreshed whenever the rig
      // changes FOV — which the speed-FOV ramp does every frame.
      if (this.contactAO !== null) {
        const cy = 1 / Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5);
        this.contactAO.setFocal(cy / Math.max(0.2, camera.aspect), cy);
      }

      // ── Lens dirt + anamorphic glare ────────────────────────────────────────
      if (this.lensDirt !== null) {
        this.lensDirt.setExposure(exposure);
        // The streak is a night/dusk cue. In daylight the bloom buffer is full
        // of sky and a horizontal smear of it would just be a haze; after dark
        // it holds nothing but lamps, which is precisely what should flare.
        this.lensDirt.setStreak(GLARE_STREAK * night * night);
        // Rain droplets on the lens, exterior cameras only — the cockpit camera
        // sits behind the windscreen, whose rain response belongs to the car.
        const rigMode = ctx.cameraRig ? ctx.cameraRig.mode : CameraMode.Chase;
        const rain = ctx.env ? ctx.env.state.rain : 0;
        this.lensDirt.setRain(rigMode === CameraMode.Cockpit ? 0 : rain, ctx.time);
      }

      this.updateDepthOfField(ctx, speed);
      this.updateMotionBlur(dt, ctx, speedT, q);
      this.updateTemporalAA(ctx);
    }

    // ── Grain ─────────────────────────────────────────────────────────────────
    // A touch more grain at night: real sensors get noisier as they gain up.
    // Only a touch — the shader already fades grain out of the toe, and a night
    // frame is nearly all toe, so a large night multiplier buys visible speckle
    // in the few midtones a night frame has and nothing anywhere else.
    const nightGain = 1 + 0.25 * night;
    this.grain.setGrain((this.hdrChain ? FILM_GRAIN : FILM_GRAIN * 0.6) * nightGain);
    this.grain.advanceNoise(this.frame);
    if (this.motionBlur !== null) this.motionBlur.advanceNoise(this.frame);
  }

  /**
   * Build the depth-of-field pass and splice it into the reserved slot.
   *
   * Called at most once, from the first cinematic frame — never from a driving
   * camera, so the allocations here are not in a hot path. `addPass(pass, index)`
   * sizes the pass, initialises it and wires the composer's shared depth texture
   * into it; `setMainCamera` then re-publishes the live camera to every pass,
   * which is what a mid-chain insertion would otherwise miss.
   */
  private createDepthOfField(): void {
    if (this.dof !== null || this.disposed) return;
    const camera = this.activeCamera;
    this.dof = new DepthOfFieldEffect(camera, {
      focusDistance: 8,
      focusRange: 10,
      bokehScale: 0, // driven per-frame; 0 until a shot actually wants it
      resolutionScale: 0.5,
      blendFunction: BlendFunction.SRC,
    });
    this.dofPass = new EffectPass(camera, this.dof);
    this.dofPass.enabled = false;
    this.composer.addPass(this.dofPass, this.dofIndex);
    this.composer.setMainCamera(this.activeCamera);
  }

  /**
   * Cinematic depth of field. Deliberately inert in the driving cameras: the
   * hero car must stay razor-sharp in chase cam, and at 200 km/h a shallow depth
   * of field just reads as a broken renderer. It exists for the orbit/cinematic
   * beauty shots (and the capture harness's static detail frames), where it is
   * focused on the car and everything else falls away.
   */
  private updateDepthOfField(ctx: GameContext, speed: number): void {
    const rig = ctx.cameraRig;
    const mode = rig ? rig.mode : CameraMode.Chase;
    const cinematic = mode === CameraMode.Orbit || mode === CameraMode.Cinematic;

    // Build on the first cinematic frame. The capture harness eases the camera
    // into an orbit pose over several frames before the shutter, and the pass
    // stays disabled until the framing gate below opens, so construction never
    // lands on a captured frame.
    if (cinematic && this.dofWanted && this.dof === null) this.createDepthOfField();

    const dof = this.dof;
    const pass = this.dofPass;
    if (dof === null || pass === null) return;

    // Full effect while parked, gone by ~100 km/h.
    const slow = 1 - smoothstep(8, 28, speed);

    // Focus on the car's mass centre, a little above the contact patch.
    if (ctx.physics) {
      _focusPoint.copy(ctx.physics.position);
      _focusPoint.y += 0.65;
    } else {
      _focusPoint.set(0, 0.65, 0);
    }
    const dist = Math.max(0.5, ctx.camera.position.distanceTo(_focusPoint));

    // ── framing gate: a vista is not a portrait ───────────────────────────────
    // The previous version keyed only on camera mode, so the harness's elevated
    // dawn vista (Orbit at a 30 m radius, car halted) got the full close-up
    // treatment: focusDistance 32 m, focusRange 28.8 m, which puts the CoC at
    // 63 % of maximum on the foreground slope at 15 m AND at 100 % on everything
    // past 61 m. Nothing in that frame was inside the in-focus slab, which is
    // exactly the "the entire frame is soft, nothing is in focus" finding.
    // Shallow depth of field is a property of a *close* subject; past ~24 m the
    // real lens equivalent is hyperfocal and the effect switches off.
    const framing = 1 - smoothstep(11, 24, dist);
    const weight = cinematic ? slow * framing : 0;

    if (weight <= 0.01) {
      pass.enabled = false;
      return;
    }
    pass.enabled = true;

    const coc = dof.cocMaterial;
    coc.focusDistance = dist;
    // ── the near field is switched off by construction ────────────────────────
    // The CoC material computes `smoothstep(0, focusRange, |d − focusDistance|)`.
    // Keeping focusRange >= focusDistance therefore guarantees that *everything*
    // between the lens and the subject is inside the slab: the largest |signed
    // distance| available on the near side is focusDistance itself. That is the
    // cheapest possible answer to "disable near-field DOF entirely for the static
    // hero shots" — no second CoC target, no extra uniform, just an invariant.
    // The floor of 16 m holds it for any framing the gate above lets through
    // (dist < 24 m), and 2.4× subject distance pushes the far falloff well past
    // the car so the road it stands on stays resolved.
    coc.focusRange = clamp(dist * 2.4, 16, 60);
    // 1.6 → 1.05. At resolutionScale 0.5 the bokeh kernel radius is in half-res
    // texels, so 1.6 was a ~6.4 px full-resolution disc on everything past the
    // slab — enough to dissolve a 200 m treeline into mush. 1.05 is ~4 px:
    // present as separation, not as a broken renderer.
    dof.bokehScale = 1.05 * weight;
  }

  /**
   * Feed the motion blur its camera delta. This runs after `cameraRig.update`
   * (see the frame order in AGENT_BRIEF), so `ctx.camera` already holds this
   * frame's final transform.
   */
  private updateMotionBlur(
    dt: number,
    ctx: GameContext,
    speedT: number,
    q: QualitySettings,
  ): void {
    const mb = this.motionBlur;
    const pass = this.mbPass;
    if (mb === null || pass === null) return;

    const camera = ctx.camera;
    camera.updateMatrixWorld();

    const mode = ctx.cameraRig ? ctx.cameraRig.mode : CameraMode.Chase;
    const modeChanged = mode !== this.prevMode;
    this.prevMode = mode;

    // Projection scale: NDC per radian / per metre-at-1-m.
    const fy = 1 / Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5);
    const fx = fy / Math.max(0.2, camera.aspect);
    mb.setFocal(fx, fy);

    // Orbit is the static-hero mode: the capture harness uses it for the car
    // detail and roadside frames, and it eases the camera into a new pose over
    // the handful of frames before the shutter. That camera motion is a framing
    // move, not a subject move, and blurring it is what let a critic measure a
    // 0 km/h frame as having motion blur in it at all. Guaranteed zero here
    // rather than relying on the speed ramp being zero, so the invariant
    // "a parked orbit shot has no motion blur" holds even if the car is rolling.
    if (mode === CameraMode.Orbit) {
      _prevPos.copy(camera.position);
      _prevQuatInv.copy(camera.quaternion).invert();
      this.hasHistory = true;
      mb.setStrength(0, MB_BLUR_UV_LO, 1);
      pass.enabled = false;
      return;
    }

    if (!this.hasHistory || modeChanged) {
      _prevPos.copy(camera.position);
      _prevQuatInv.copy(camera.quaternion).invert();
      this.hasHistory = true;
      mb.setStrength(0, MB_BLUR_UV_LO, 1);
      pass.enabled = false;
      return;
    }

    // World-space delta → camera space (the derivation is in camera space).
    _camDelta.subVectors(camera.position, _prevPos);
    const moved = _camDelta.length();
    _quatInv.copy(camera.quaternion).invert();
    _camDelta.applyQuaternion(_quatInv);

    // Relative rotation since last frame. For a small rotation the quaternion's
    // vector part is ω/2, so ω ≈ 2·(x,y,z) — no acos, no gimbal cases.
    _relQuat.copy(_prevQuatInv).multiply(camera.quaternion);
    const wx = 2 * _relQuat.x; // pitch, about camera +X
    const wy = 2 * _relQuat.y; // yaw,   about camera +Y

    _prevPos.copy(camera.position);
    _prevQuatInv.copy(camera.quaternion).invert();

    // A teleport (car reset, camera cut) must not smear the entire frame. The
    // budget has to scale with dt or a long frame reads as a teleport: at 19 fps
    // a car doing 210 km/h legitimately moves 3.05 m between frames.
    const cutMetres = 0.5 + MB_CUT_SPEED * Math.min(dt, 0.1);
    if (moved > cutMetres || !Number.isFinite(moved)) {
      mb.setStrength(0, MB_BLUR_UV_LO, 1);
      pass.enabled = false;
      if (this.taa !== null) this.taa.invalidate();
      return;
    }

    // Normalise the exposure to a fixed 8.3 ms shutter so the look does not
    // halve when the display runs at 120 Hz.
    //
    // The lower clamp came up from 0.5 to 0.7 deliberately. `camDelta` is already
    // proportional to dt, so this factor cancels the frame time out — but at the
    // 31 fps the pass-03 capture actually ran at, the old floor of 0.5 was being
    // hit exactly (REF_DT/0.032 = 0.52), which meant the reviewers were shown
    // 52 % of the tuned effect and every judgement about its strength was made
    // against the wrong image. 0.7 keeps the effect broadly framerate-stable
    // while making a slow frame cost a third of the blur rather than half of it.
    const dtScale = clamp(REF_DT / Math.max(dt, 1e-4), 0.7, 1.7);

    // The ramp is the LESSER of car speed and the camera's own translation
    // speed. The car term keeps the original tuning in every driving camera
    // (a chase/hood/bumper rig translates at car speed); the camera term is
    // what makes a *static or slowly dollying* cinematic camera render sharp —
    // the pass-09 dawn-vista finding measured motion-blur-like smear on the
    // road from a camera that was not translating, and a shutter that is not
    // moving cannot blur. Rotation-only pans also land at zero, which is what
    // the critics asked of the vista frames.
    const camT = smoothstep(SPEED_LO, SPEED_HI, moved / Math.max(dt, 1e-4));
    const motionT = Math.min(speedT, camT);
    const strength = SHUTTER_GAIN * motionT * dtScale;

    // The cap carries the speed ramp — see MB_BLUR_UV_LO/HI for why a fixed cap
    // made the blur speed-independent — and the radial half gets its own gain on
    // top, ramped over 80 → 250 km/h.
    const maxBlur = MB_BLUR_UV_LO + (MB_BLUR_UV_HI - MB_BLUR_UV_LO) * motionT;
    const speed = ctx.physics ? ctx.physics.telemetry.speedAbs : 0;
    const radialGain = 1 + MB_RADIAL_GAIN * smoothstep(MB_RADIAL_LO, MB_RADIAL_HI, speed);

    // ── hero-car mask ─────────────────────────────────────────────────────────
    // Project the car's centre into NDC and hand the shader an ellipse plus a
    // depth band to hold still — see MB_HERO_*. Skipped in cockpit (the mask
    // would sit over the windscreen view; the near-depth fade already protects
    // the interior shell) and whenever the car is behind or far from the camera.
    let heroSet = false;
    if (ctx.physics && mode !== CameraMode.Cockpit) {
      _heroView.copy(ctx.physics.position);
      _heroView.y += 0.7; // wheel centre → body mass centre
      _camInv.copy(camera.matrixWorld).invert();
      _heroView.applyMatrix4(_camInv);
      const wv = -_heroView.z;
      if (wv > 1.0 && wv < 60) {
        const rx = (fx * MB_HERO_RX) / wv;
        const ry = (fy * MB_HERO_RY) / wv;
        mb.setHero(
          (fx * _heroView.x) / wv,
          (fy * _heroView.y) / wv,
          1 / Math.max(rx, 1e-4),
          1 / Math.max(ry, 1e-4),
          wv,
          1 / MB_HERO_DEPTH_TOL,
        );
        heroSet = true;
      }
    }
    if (!heroSet) mb.setHeroOff();

    mb.setMotion(_camDelta.x, _camDelta.y, _camDelta.z, fx * wy, -fy * wx);
    mb.setStrength(strength, maxBlur, radialGain);
    // motionT is exactly 0 below SPEED_LO (29 km/h) on either ramp, so
    // `strength` is exactly 0 there and the pass is skipped outright: a
    // stationary frame cannot carry motion blur by construction, not by a
    // small number happening to be small.
    pass.enabled = q.motionBlur && strength > 0.02;
  }

  /**
   * Drive the temporal resolve: push this frame's sub-pixel jitter onto the
   * shared camera and hand the pass the two matrices it needs to reproject.
   *
   * This runs from `update()`, which main.ts calls immediately before
   * `render()` and after `cameraRig.update()`, so the offset applied here is
   * the one the scene render in `composer.render()` will actually use.
   *
   * The jitter goes through `PerspectiveCamera.setViewOffset`, which is a
   * frustum shear rather than a post-hoc matrix hack — so every consumer of
   * `camera.projectionMatrix` (the cascaded shadow split solver, n8ao's
   * position reconstruction, the frustum culler) sees a consistent, valid
   * projection. Nothing else in the project touches the view offset.
   */
  private updateTemporalAA(ctx: GameContext): void {
    const taa = this.taa;
    if (taa === null) return;

    const camera = ctx.camera;

    // A camera cut has no valid history. The neighbourhood clip would survive
    // one anyway — it can only ever return colours already present in the new
    // frame — but dropping the history outright avoids a frame of needless
    // softening.
    const mode = ctx.cameraRig ? ctx.cameraRig.mode : CameraMode.Chase;
    if (mode !== this.taaMode) {
      this.taaMode = mode;
      taa.invalidate();
    }

    // Unjittered projection first: it is what next frame reprojects *against*,
    // and clearing the offset is also the only way to read it back cleanly.
    camera.clearViewOffset();
    camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    _viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);

    // Then jitter this frame. `setViewOffset` takes offsets in the units of the
    // full size it is handed, so pass CSS pixels and divide the sub-pixel step
    // by the pixel ratio to land on one *device* pixel of travel.
    const w = Math.max(1, ctx.width);
    const h = Math.max(1, ctx.height);
    const ratio = Math.max(0.1, this.renderer.getPixelRatio());
    taa.jitterFor(this.frame, _jitter);
    camera.setViewOffset(w, h, _jitter.x / ratio, _jitter.y / ratio, w, h);
    this.jittering = true;

    if (!this.hasPrevViewProj) {
      taa.invalidate();
      _prevViewProj.copy(_viewProj);
      this.hasPrevViewProj = true;
      return;
    }

    // view space → world → previous clip space, collapsed into one matrix.
    _reproj.multiplyMatrices(_prevViewProj, camera.matrixWorld);
    taa.setMatrices(camera.projectionMatrixInverse, _reproj);
    _prevViewProj.copy(_viewProj);
  }

  // ─────────────────────────────────────────────────────────────────── render

  render(_dt: number): void {
    if (this.disposed) return;
    // Paired with `renderer.info.autoReset = false` in createRenderer: reset once
    // per frame here so `renderer.info` accumulates the scene render *and* every
    // post pass, giving RenderStats a real whole-frame draw-call/triangle total.
    this.renderer.info.reset();
    // Pass our own delta: the composer's internal Timer would otherwise diverge
    // from the game clock whenever the tab is throttled.
    this.composer.render(_dt);
  }

  // ────────────────────────────────────────────────────────────────── dispose

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // The jitter lives on the *shared* camera, so it has to be handed back or a
    // renderer that outlives this chain keeps a permanent sub-pixel shear.
    if (this.jittering) {
      this.jittering = false;
      this.ctx.camera.clearViewOffset();
    }
    // Disposes every pass and, through them, every effect and render target.
    // Shared procedural textures are held only inside uniforms and our effects
    // override dispose(), so the texture library keeps ownership of them.
    this.composer.dispose();
    if (this.hdrChain) {
      // Hand tone mapping back so a bare renderer.render() still looks right.
      this.renderer.toneMapping = PREFERRED_TONE_MAPPING;
    }
    this.renderer.info.autoReset = true;
  }
}
