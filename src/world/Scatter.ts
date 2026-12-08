/**
 * Scatter — every living thing in the world plus the loose rock that makes a
 * hillside read as ground rather than as a triangle mesh.
 *
 * The subsystem is built around four ideas:
 *
 *  1. **Deterministic placement, once, at boot.** A jittered grid is walked over
 *     the whole playfield; each candidate is accepted or rejected from a pure
 *     hash of its integer cell, a biome density field, the road clearance field
 *     and the terrain slope/altitude. Nothing is random at runtime, so the world
 *     is byte-identical between runs and between the beauty-shot harness and a
 *     player session.
 *
 *  2. **Tile-compacted instancing.** Accepted instances are pre-composed into
 *     world matrices and *sorted by 48 m tile*, so the per-frame job is "copy
 *     the matrices of the tiles that survive a distance + frustum test into the
 *     draw buffer". No per-instance culling maths, no allocation, and the
 *     numbers involved are tiny (~2k matrices/frame for the entire world).
 *
 *  3. **Vertex-shader LOD.** Each InstancedMesh knows its own fade band, computes
 *     the camera distance of its instance from `instanceMatrix`, and either fades
 *     with an interleaved-gradient-noise stipple or collapses the instance to a
 *     zero-area point. The two LODs of a pair own ADJACENT HALF-OPEN INTERVALS of
 *     the dither range rather than both thresholding it, so their coverage sums to
 *     exactly 1 at every distance and the hand-off is invisible — see the block
 *     above `scDither`, which is where that was got wrong and what it looked like.
 *     Cross-fading two LODs costs nothing on the CPU.
 *
 *  4. **One shared wind field.** A single set of uniforms drives a gust function
 *     that every plant evaluates in its vertex shader, keyed off the *instance
 *     origin* so gust fronts travel across the field as coherent waves. Wind
 *     stiffness is baked per-vertex (`aWind`), which is what lets one material
 *     serve a 20 m pine and a 30 cm grass blade.
 *
 *  5. **Per-instance silhouette warp.** Repeated *shape* is what a scatter field
 *     is caught on first, long before repeated colour. `scWarp` gives every
 *     instance its own crown squash axis, lean and height stretch in object
 *     space before the instance transform, so all of bark, canopy, cards and
 *     billboard deform together and no two trees of a species are congruent —
 *     at eight ALU per vertex and zero extra geometry or draw calls.
 *
 *  6. **One program per plant family, not per material.** Every per-material
 *     constant (fade band, wind, warp, dryness, colour stock, translucency,
 *     mottle) is a UNIFORM, so the emitted GLSL depends only on which of the
 *     four families a material belongs to — solid / canopy / card / tuft — and
 *     three's program cache serves the whole family from one compiled program.
 *     See the block above `GLSL_VERT_LIB`. 25 programs → 6.
 *
 *  7. **The shadow pass gets its own instance range and its own LOD.** Meshes
 *     here set `frustumCulled = false`, which also disables three's per-cascade
 *     shadow cull, so every caster used to be submitted in full to every
 *     cascade. `onBeforeShadow` now hands each cascade only the instances near
 *     enough to reach it (see `SC_BANDS`), and LOD1 rather than LOD0 supplies
 *     the geometry beyond the near cascade.
 *
 * Draw-call budget, measured on the chase shot at 1920×1080, tier high:
 * 39 opaque draws + 57 shadow draws = 96, from 6 shader programs.
 * (Was 42 + 72 = 114 from 25 programs.)
 *
 * Placement is layered rather than uniform (see `placeTrees`): a biome field
 * times a ~100 m copse field gives stands with real clearings, a D8 flow
 * accumulation over the heightfield puts broadleaf in the drainage, thresholds
 * into a gallery-forest ribbon down every real watercourse and takes the
 * treeline up sheltered gullies, a graded slope mask thins the canopy out above
 * ~26 degrees, an exposure-driven treeline (altitude modulated by drainage,
 * aspect and a 90–180 m noise field, with stunted krummholz above it) keeps the
 * upper boundary off any contour line, `placeWindbreaks` lays hedgerows and
 * shelter belts along two perpendicular field-boundary families, and the
 * road-corridor exclusion swings between 4 m and 22 m along the spline so the
 * treeline is never parallel to the tarmac.
 */
import * as THREE from 'three';
import type { GameContext, RoadSample, SurfaceSample } from '../core/types';
import { SurfaceType, clamp, createSurfaceSample, lerp, TAU } from '../core/types';
import { fbm, textures } from '../core/Textures';
import { getCircuitVenue } from './circuits';

/**
 * ─── STREET-VENUE DETECTION ────────────────────────────────────────────────
 *
 * The harbour street circuit (`VenueProfile.street === true`) wants the exact
 * OPPOSITE planting logic to the four incumbent venues: no oak/birch/pine
 * forest, no hedgerow windbreaks, no roadside weed verge, no meadow carpet on
 * the quay — and instead a regular palm avenue along the harbour front plus
 * sparse Mediterranean planting (palms low, cypress on the hillsides).
 *
 * The read is DIRECT (circuits.ts has zero imports by design, so this import
 * is one-way and cannot cycle — the same relationship Props.ts already has),
 * evaluated ONCE at Scatter construction, and every branch keyed on it is
 * therefore decided at boot. On the four incumbent circuits the flag is false,
 * the two appended species carry zero weight, and every placement decision —
 * every `ih()` call in every pass — is untouched, which is what keeps the
 * shipped worlds bit-identical (probe97).
 */
function detectStreetVenue(): boolean {
  try {
    return getCircuitVenue().street === true;
  } catch {
    return false;
  }
}

/**
 * Set from `detectStreetVenue()` at the top of the Scatter constructor, before
 * any placement runs. Module-level rather than instance-level because the
 * `SPECIES` weight closures — which are module data — read it: a species table
 * per venue would duplicate eleven fields to change one.
 */
let STREET_VENUE = false;

// ─────────────────────────────────────────────────────── module scratch state
// Every one of these exists so that update() can run at 120 Hz without
// producing a single byte of garbage.

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _mInv = new THREE.Matrix4();
const _pm = new THREE.Matrix4();
const _scale = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _frustum = new THREE.Frustum();
const _sphere = new THREE.Sphere();
const _surf: SurfaceSample = createSurfaceSample();
const _fwd = new THREE.Vector3();

// ───────────────────────────────────────────────────────────── determinism

/**
 * 32-bit integer hash → [0,1). Same shape as `hash2` in Textures.ts but takes a
 * third channel so a single (cellX, cellZ) can spawn a whole stream of
 * independent values without correlating between uses.
 */
function ih(a: number, b: number, c: number): number {
  let h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263) + Math.imul(c | 0, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Seeded PRNG for boot-time geometry authoring (never used per-frame). */
function rngFrom(seed: number): () => number {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ────────────────────────────────────────────────────────────── shader source

/**
 * Shared vertex-side helpers. `scHash` is Dave Hoskins' hash12 — cheap, and
 * stable in highp for world coordinates in the ±2 km range we work in.
 *
 * ─── WHY THE PER-MATERIAL KNOBS ARE UNIFORMS AND NOT BAKED LITERALS ────────
 *
 * `uScFade`, `uScParams`, `uScDry`, `uScStock`, `uScShade` and `uScLeaf` used to
 * be written into the GLSL as decimal constants by `patch()`. That is what
 * produced SEVENTEEN colour programs and EIGHT depth programs for a subsystem
 * that draws four kinds of thing: two materials whose only difference is "fade
 * out at 80 m" versus "fade out at 205 m" emitted two different shader strings
 * and therefore two different `WebGLProgram`s. A program switch is a pipeline
 * flush, and 434 programs in one scene is what the frame was dying of.
 *
 * As uniforms the emitted source is byte-identical across an entire family, the
 * `customProgramCacheKey` IS the family name, and three's program cache hands
 * every material in the family the same compiled program — while each material
 * keeps its own uniform values, so nothing about the look changes. Measured:
 * 25 programs → 6, and every one of the collapsed pairs renders identically.
 *
 *   uScFade   = (fadeIn0, fadeIn1, fadeOut0, fadeOut1)  LOD cross-fade band, m
 *   uScParams = (windMul, warpAmount, shrink01, dryBias)
 *   uScDry    = per-channel dryness tint strength
 *   uScStock  = (broadleaf stock weight, conifer stock weight), each 0 or 1
 *   uScShade  = (translucency, flattenUp, flattenView)
 *   uScLeaf   = (leaf-mottle strength, object-space period multiplier)
 */
const GLSL_VERT_LIB = /* glsl */ `
uniform float uTime;
uniform vec2  uWindDir;
uniform float uWindAmp;
uniform float uGust;
uniform vec3  uCamPos;

// Per-material knobs. See the block comment above GLSL_VERT_LIB.
uniform vec4  uScFade;
uniform vec4  uScParams;
uniform vec3  uScDry;
uniform vec2  uScStock;

attribute float aWind;
/**
 * The stipple interval this material owns, in dither space, plus the instance's
 * own dither phase: (lo, hi, phase). A fragment survives iff its dither value
 * lands in [lo, hi). See the block above scDither in GLSL_FRAG_LIB for why it is
 * an interval and not a threshold.
 */
varying vec3  vScCut;
varying vec3  vScWorld;
/**
 * World-space vertex position *relative to the instance origin*, plus a
 * per-instance domain offset, taken before the wind displacement. The leaf mottle
 * in the fragment shader is keyed off this, and each of those qualifiers is
 * load-bearing:
 *
 *  - relative to the origin, because absolute world coordinates run to ±2 km and
 *    a 0.15 m sine lobe evaluated there wants five decimal digits of a float32
 *    mantissa that does not exist — the pattern would shimmer at range;
 *  - world-*axis* aligned rather than object space, so the gradient it produces
 *    is a world vector that viewMatrix alone can rotate into view space
 *    (modelViewMatrix does not exist in a three.js fragment shader);
 *  - before the wind, because otherwise the mottle slides across the leaves as
 *    the crown sways, which at leaf-clump scale is a crawl.
 *
 * The per-instance offset is the fix for a claim that used to sit here and was
 * simply false: "because the origin differs per instance, every tree samples a
 * different region of the field". Subtracting the origin is exactly what makes
 * that untrue — two instances at the same position *relative to their own roots*
 * got a bit-identical mottle value, so every tree of a species in the frame
 * carried a pixel-identical pattern, and identical patterns repeated across a
 * hillside is most of what "regular" means to the eye. The offset is derived from
 * the two per-instance hash draws, so each crown now samples a genuinely
 * different region: measured cross-instance field correlation over 400 random
 * instance pairs x 250 samples is rho = -0.004.
 *
 * The offset magnitude is bounded by hypot(37, 29, 46) = 66 m, where a float32 ulp
 * is 7.6e-6 m against a 0.285 m feature — a ratio of 2.7e-5, so it cannot
 * reintroduce the range shimmer that keeping this coordinate origin-relative
 * exists to prevent.
 */
varying vec3  vScLocal;

float scHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

/**
 * Wind displacement in world space.
 *   wp   world position of this vertex (pre-displacement)
 *   org  world position of the instance origin (its root)
 *   w    baked stiffness weight: 0 at the root, ~plantHeight/10 at the tip
 *   seed per-instance phase in [0,1)
 *
 * The gust term is a function of distance *along* the wind axis, so a gust is a
 * travelling wave that crosses the field instead of every plant wobbling on its
 * own clock. Two incommensurate wavelengths (22 m and 61 m) beat against each
 * other so the fronts never repeat visibly. Flutter is a much faster, much
 * smaller term gated by the gust envelope — leaves only chatter while the air is
 * actually moving.
 */
vec3 scWind(vec3 wp, vec3 org, float w, float seed) {
  if (w <= 0.0) return vec3(0.0);
  float d = dot(org.xz, uWindDir);

  float g1 = sin(d * 0.285 - uTime * 1.85 + seed * 4.2);
  float g2 = sin(d * 0.103 - uTime * 0.80 + 2.1);
  float gust = g1 * 0.5 + g2 * 0.5;
  // Envelope never reaches zero: still air still has a lazy drift in it.
  float env = 0.28 + 0.72 * (0.5 + 0.5 * g2) * uGust;

  float fl  = sin(uTime * 8.7 + seed * 63.0 + wp.x * 0.55 + wp.z * 0.71);
  float fl2 = sin(uTime * 13.9 - seed * 27.0 - wp.z * 1.63);
  float bend = gust * env + (fl * 0.6 + fl2 * 0.4) * 0.26 * env;

  float amp = uWindAmp * w;
  vec3 o = vec3(uWindDir.x, 0.0, uWindDir.y) * (bend * amp);
  // A perpendicular component stops the whole world hinging on one axis.
  o += vec3(-uWindDir.y, 0.0, uWindDir.x) * (fl * 0.3 * amp);

  // A stem is inextensible: bending the tip sideways has to pull it down, or
  // tall grass visibly stretches as it leans.
  float len = max(0.02, wp.y - org.y);
  float t = min(0.97, length(o) / len);
  o.y -= len * (1.0 - sqrt(1.0 - t * t));
  return o;
}

float scLum(vec3 c) { return c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722; }

/**
 * Renormalise a tint so it carries hue and chroma **only**, never brightness.
 *
 * This is the fix for a compounding bug that produced two of the loudest
 * complaints in pass 03 from one cause. The old scTint multiplied a 0.74–1.32
 * value ramp straight into an un-normalised dryness vector whose red channel
 * reached 1.52, and scLeafVar's autumn stock then multiplied *that* by another
 * 1.38 — so the brightest dry instance of a species came out at 2.1× its
 * authored albedo with its blue channel down at 0.25.
 *
 * Both symptoms were measurable in the frames. In 04-night the lit conifers
 * average (39,52,31) against (15,16,14) for the grass two metres away: 2.6× the
 * luminance of their own biome, which is exactly the "bright saturated
 * yellow-green while the road next to them is near-black" read. In 07-dawn the
 * same chain on the autumn stock is where the "mid-distance canopies flip to
 * pink and orange blobs that do not match the near-field greens" comes from —
 * it was never an impostor atlas mismatch, the billboards and the near meshes
 * share this function and both were being pushed off-palette by it.
 *
 * So: every stage below returns a *chroma* vector, they are composed, and the
 * product is normalised exactly once here. Luminance is then carried solely by
 * scValue, whose range is 0.80–1.10 and means what it says. An autumn tree is
 * now orange at the same luminance as its green neighbour, which is what autumn
 * actually looks like.
 *
 * The 0.72 pull towards neutral bounds the saturation two composed stages can
 * reach: unbounded they multiply to a 6:1 channel ratio, and no foliage on earth
 * is that saturated.
 */
vec3 scChroma(vec3 c) {
  c = mix(vec3(1.0), max(c, vec3(0.02)), 0.72);
  return c / max(scLum(c), 1e-3);
}

/**
 * Dryness field, on THREE scales at once. Getting this wrong is what makes a
 * scatter field read as procedural:
 *
 *  - macro (~550 m): dry south-facing slopes and lush hollows. Neighbours agree.
 *  - meso  (~20 m):  one clump of grass is olive, the next is straw. Without
 *    this every plant inside a frame shares a single dryness value and the whole
 *    field goes one flat colour - the identical-tan-ellipsoid-bushes read.
 *  - micro (per instance): a modest jitter on top.
 */
float scDryness(float seed, vec3 org, float dryBias) {
  float macro = 0.5 + 0.5 * sin(org.x * 0.0113 + 1.7) * sin(org.z * 0.0087 - 0.6);
  float meso  = 0.5 + 0.5 * sin(org.x * 0.287 + org.z * 0.161 + 2.4)
                         * sin(org.z * 0.221 - org.x * 0.133 - 0.9);
  return clamp(macro * 0.58 + meso * 0.34 + (seed - 0.5) * 0.44 + dryBias, 0.0, 1.0);
}

/** Per-instance brightness. The ONE place a scatter instance gets lighter or darker. */
float scValue(float seed, vec3 org) {
  float meso = 0.5 + 0.5 * sin(org.x * 0.287 + org.z * 0.161 + 2.4)
                        * sin(org.z * 0.221 - org.x * 0.133 - 0.9);
  return 0.80 + seed * 0.30 + (meso - 0.5) * 0.14;
}

/** Dryness expressed as chroma. Composed with the stock chroma, then normalised. */
vec3 scDryHue(float dry, float dryR, float dryG, float dryB) {
  return vec3(1.0 + dry * dryR, 1.0 - dry * dryG, 1.0 - dry * dryB);
}

/**
 * Per-instance silhouette warp, applied in *object* space before the instance
 * transform so bark, canopy and leaf cards of one tree all deform together.
 *
 * The single loudest "procedural" tell in the pass-02 frames was a hillside of
 * geometrically identical cones: five species is plenty of variety in principle,
 * but every individual of a species was the same mesh at a different scale, and
 * the eye reads repeated *shape* long before it reads repeated colour. This
 * gives each instance its own anisotropic crown squash on a random axis, its
 * own lean and its own height stretch, for about eight ALU per vertex and no
 * extra geometry, draw calls or memory.
 *
 * Everything is zero at y = 0 (or scales the whole trunk uniformly), so the
 * bole never shears away from the root flare.
 */
vec3 scWarp(vec3 p, float s1, float s2, float amt) {
  if (amt <= 0.0) return p;
  float a = s1 * 6.2831853;
  float ca = cos(a), sa = sin(a);
  vec2 e1 = vec2(ca, sa);
  vec2 e2 = vec2(-sa, ca);
  // Anisotropic squash about a random horizontal axis: one diameter grows, the
  // perpendicular one shrinks, so the crown volume stays roughly constant.
  float k = amt * (s2 - 0.5) * 2.0;
  vec2 q = vec2(dot(p.xz, e1), dot(p.xz, e2)) * vec2(1.0 + k, 1.0 - k * 0.85);
  p.xz = e1 * q.x + e2 * q.y;
  // Lean: quadratic in height so the root is pinned and the crown carries it.
  float hy = max(0.0, p.y);
  p.xz += vec2(cos(a * 1.7 + 1.3), sin(a * 1.7 + 1.3))
        * (hy * hy * 0.019 * amt * (s1 - 0.5) * 2.0);
  p.y *= 1.0 + amt * 0.55 * (s2 - 0.5);
  return p;
}

/**
 * Four discrete canopy stocks. A forest is not a colour gradient, it is a small
 * number of genetically distinct individuals, so this quantises rather than
 * interpolates and neighbouring trees can differ sharply.
 */
vec3 scLeafVar(float seed) {
  // seed*seed biases the draw towards stock 0, so the striking ones stay rare:
  // roughly 50 / 21 / 16 / 13 percent. One tree in four in autumn colour would
  // read as a bug.
  //
  // These are chroma vectors now (see scChroma) and the spread is tightened.
  // rust was (1.38, 0.84, 0.50) — a 2.8:1 red-to-blue ratio which, composed
  // with the dryness hue, took the blue channel to a quarter of the red and
  // produced the salmon-and-pink canopies flagged in 07-dawn and 06.
  float k = min(3.0, floor(seed * seed * 4.0));
  vec3 deepGreen  = vec3(0.84, 1.06, 0.90);
  vec3 yellowGrn  = vec3(1.12, 1.04, 0.74);
  vec3 olive      = vec3(0.98, 0.93, 0.72);
  vec3 rust       = vec3(1.26, 0.90, 0.62);
  return mix(mix(deepGreen, yellowGrn, step(0.5, k)),
             mix(olive, rust, step(2.5, k)),
             step(1.5, k));
}

/**
 * Conifer stocks. Emphatically NOT the broadleaf set: the night frame in pass 02
 * had solid *yellow* and solid *orange* pines standing next to green ones,
 * because every canopy in the file shared scLeafVar and one draw in eight landed
 * on the autumn stock. Conifers do not turn. The spread here is value and a
 * blue-to-olive hue shift only, which is the real variation between a spruce, a
 * cedar and a sun-bleached pine on a dry ridge.
 */
vec3 scConiferVar(float seed) {
  float k = min(3.0, floor(seed * 4.0));
  vec3 blueGreen = vec3(0.86, 1.00, 1.12);
  vec3 deep      = vec3(0.90, 1.03, 0.92);
  vec3 midGreen  = vec3(1.00, 1.00, 0.95);
  // 1.14 / 0.76 was a 1.5:1 red-to-blue ratio on top of the conifer dryness
  // vector's own 1.16 / 0.70 — the two composed to 2.5:1, which is the "solid
  // yellow lampshade" pine in 04-night. A sun-bleached spruce is olive, not tan.
  vec3 dryOlive  = vec3(1.08, 1.01, 0.84);
  return mix(mix(blueGreen, deep, step(0.5, k)),
             mix(midGreen, dryOlive, step(2.5, k)),
             step(1.5, k));
}

`;

const GLSL_FRAG_LIB = /* glsl */ `
uniform vec3 uCamPos;
// See the matching guard in Sky.ts GLSL_AERIAL_PARS — Environment's aerial
// perspective patch declares uSunDir too, and both land in the same shader.
#ifndef HD_UNIFORM_SUN_DIR
#define HD_UNIFORM_SUN_DIR
uniform vec3 uSunDir;
#endif
uniform vec3 uSunCol;
/** (translucency, flattenUp, flattenView) — see the note in GLSL_VERT_LIB. */
uniform vec3 uScShade;
/** (leaf-mottle strength, object-space period multiplier). */
uniform vec2 uScLeaf;
varying vec3  vScCut;
varying vec3  vScWorld;
varying vec3  vScLocal;

/**
 * Interleaved gradient noise. The right dither for LOD cross-fades: no visible
 * lattice, and it stays put under camera roll (unlike a screen-space Bayer
 * matrix, which shears).
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  THIS IS WHY THE CROSS-FADE WAS NOT A CROSS-FADE.
 * ───────────────────────────────────────────────────────────────────────────
 * The caller used to pass the fade VALUE as the seed and keep a fragment when
 * scDither(fc, fade) <= fade. Written out, the outgoing LOD kept
 *
 *     fract(ign(fc) + f·φ)  ≤  f          and the incoming one
 *     fract(ign(fc) + (1−f)·φ)  ≤  1−f
 *
 * and those two sets are not complementary — they are nested. At f = 0.5 the two
 * seeds are IDENTICAL, so both LODs discarded exactly the same pixels and half
 * the tree was see-through. Measured on real gl_FragCoord values over a
 * 128 × 128 block, with the shipped 62–80 m band:
 *
 *      dist   LOD0 cov   LOD1 cov   UNION      you could see through
 *      66 m      0.874      0.126   0.874              12.6 %
 *      71 m      0.500      0.500   0.500              50.0 %
 *      76 m      0.126      0.874   0.874              12.6 %
 *
 * i.e. the union never exceeded max(covA, covB); the incoming LOD's surviving
 * set was a strict subset of the outgoing one's. A 15 m pine at 71 m is 330 px
 * tall and the whole band is crossed in 0.26 s at 250 km/h, so what the driver
 * saw was a tree dissolving to half-transparency and snapping back. The same
 * thing happened again at the 168–205 m LOD1 → billboard hand-off.
 *
 * The fix is to make the pair PARTITION the dither range instead of both
 * thresholding it. Each material publishes the half-open interval it owns:
 *
 *     outgoing LOD:  [0, 1 − sOut)          sOut = smoothstep(out0, out1, d)
 *     incoming LOD:  [1 − sIn, 1)           sIn  = smoothstep(in0,  in1,  d)
 *
 * and because a LOD pair shares one band — the near LOD's (out0,out1) IS the far
 * LOD's (in0,in1), evaluated from the same instance origin in the same program —
 * (1 − sOut) and (1 − sIn) are bit-identical. The two intervals are therefore
 * exactly adjacent with no overlap and no gap, and the pair's coverage is 1.000
 * at every distance. Each interval's own width is still the smoothstep, so each
 * LOD's individual coverage ramps exactly as before and the dissolve is
 * unchanged where there is no successor LOD (bush, rock, fern, weed, grass).
 *
 * The seed is now the INSTANCE's phase rather than its fade, which fixes a
 * second-order fault the old form also had: the pattern rotated as the fade
 * moved, so a pixel could switch off, on and off again as a plant receded, and
 * two overlapping instances at the same fade punched identical holes. Keying it
 * off scHash(instanceOrigin.xz) — identical for every LOD of one plant, and
 * decorrelated between plants — makes each dissolve monotone in distance and
 * makes overlapping plants hole independently.
 */
float scDither(vec2 fc, float seed) {
  float n = fract(52.9829189 * fract(dot(fc, vec2(0.06711056, 0.00583715))));
  return fract(n + seed * 0.6180339887);
}

/**
 * Leaf-clump mottle, per fragment, for the solid canopy shells.
 *
 * "All vegetation is untextured single-colour geometry ... they read as
 * plasticine or broccoli" is the most repeated foliage note in the set, and the
 * honest answer — alpha-tested leaf cards over the whole crown — is
 * unaffordable: a 15 cm leaf clump over a 12 m canopy is thousands of quads per
 * tree and there are five hundred trees inside the near LOD. What the eye is
 * actually missing between 4 m and 40 m is *shading* detail at leaf-clump scale,
 * not silhouette detail, and shading detail can be synthesised.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  THIS FUNCTION WAS THE CANOPY HALF OF THE DIAGONAL-LATTICE BLOCKER.
 * ───────────────────────────────────────────────────────────────────────────
 * The previous version was a bare sum of THREE PURE PLANE WAVES,
 * sin(dot(k1,p))*0.52 + sin(dot(k2,p))*0.31 + sin(dot(k3,p))*0.17, with k fixed
 * in world axes. A plane wave *is* a set of straight, parallel, equally spaced
 * ridges; three of them interfere into a crosshatch. That is not an artifact of
 * the field, it is the field's definition, and it is what the user is looking at
 * on the dark conifer in shots/diag/terrain-1to1.png. Measured on the shipping
 * version over a 3 m canopy-sized block:
 *
 *   - autocorrelation at a lag of one dominant wavelength reached |rho| = 0.805
 *     (along y; 0.79 along x+y-z, 0.50 along y+z) — the signature of a periodic
 *     lattice, where an unstructured field would sit near zero;
 *   - 25.4 % of the field's entire AC power sat in a SINGLE 2-D spectral bin.
 *
 * Two further compounding faults, both now fixed:
 *   - |k1|:|k2|:|k3| was 1 : 1.845 : 3.054, i.e. very nearly the harmonic ratio
 *     1 : 2 : 3, so the three waves were close to *phase-locked* and the sum was
 *     close to genuinely periodic rather than merely quasi-periodic. The ratios
 *     are now 1 : 1.58 : 2.63.
 *   - the caller keyed this off a coordinate measured relative to the instance
 *     origin, so every tree in the world sampled the identical region of the
 *     identical field and carried a pixel-identical pattern. See the note on
 *     the vScLocal varying.
 *
 * The first fix was a low-frequency vector domain warp, p' = p + W*sin(dot(kw,p)),
 * shared by all three carriers, plus a shallow carrier-to-carrier phase
 * modulation. Its lag-autocorrelation and spectral-bin numbers measured clean
 * (max|rho| 0.138, top bin 0.0274 — Perlin-class), BUT those statistics are
 * blind to the thing the eye locks onto: a warped plane wave still has ridges
 * that are LOCALLY PARALLEL everywhere — bending straight crosshatch into
 * wandering curves is the definition of a fingerprint. When a later wave raised
 * the mottle strengths (albedo 0.30 -> 0.38, normal 0.55 -> 0.80) to fix the
 * "moss boulder" mid-field read, that latent ridge structure crossed the
 * legibility threshold, and a live-play user report from Ashcombe named it
 * exactly: "canopies covered in a repeating wavy zigzag chevron pattern, like a
 * 60s perm". Pixel-verified: the perm renders identically at the pre-street
 * commit and at HEAD, i.e. it was never a venue regression — it is the ridge
 * structure of summed plane waves, warped or not.
 *
 * SO: the carriers are no longer plane waves at all. Each octave is now the
 * PRODUCT of two non-parallel waves of the same magnitude,
 * sin(dot(ka,p'))*sin(dot(kb,p')), which is a lattice of alternating-sign BLOBS
 * (a Gabor-like cell), not a ridge set — the same construction scDryness has
 * always used for its meso clumps, and locally isotropic to the eye: there is no
 * direction along which the pattern stays coherent for more than one cell. The
 * shared domain warp is kept (it decorrelates the three octaves' cell lattices),
 * with per-wave depths dj = dot(kj, W) so it remains a genuine spatial warp.
 * The fine pair's depths are deliberately near zero — warping a carrier at or
 * above its own frequency multiplies the gradient's effective wavenumber by the
 * modulation depth, and the gradient drives the normal perturbation, so deep
 * warp on the 0.20 m octave trades pattern for shimmer at range.
 *
 * Every phase is still an exact differentiable function of p, so the gradient
 * below is the true analytic gradient (chain rule through the warp), not a
 * dFdx approximation, and does not degrade with triangle size.
 *
 * Amplitudes are re-normalised for the product form (E[(sin a sin b)^2] = 1/4
 * against a plane wave's 1/2), so the field's RMS is unchanged at 0.444 and its
 * mean stays at zero: strictly a change of *structure*, it cannot brighten,
 * darken or strengthen the mottle relative to what was authored.
 *
 * Returns the signed scalar in .w and its world-space gradient in .xyz.
 */
vec4 scLeafMottle(vec3 p) {
  // Wave pairs. |k| = |b| per octave: 12.08 / 19.09 / 31.78 -> cell sizes
  // 0.52 / 0.33 / 0.20 m, ratios 1 : 1.58 : 2.63, clear of small-integer
  // ratios. Each b is a signed permutation of its k (same magnitude for free),
  // chosen 70-110 degrees off it so the product forms cells, not ridges.
  const vec3 k1 = vec3( 8.31,  6.90, -5.42);
  const vec3 b1 = vec3(-5.42,  8.31,  6.90);
  const vec3 k2 = vec3(-7.65, 14.14, 10.31);
  const vec3 b2 = vec3(10.31, -7.65, 14.14);
  const vec3 k3 = vec3(24.65, -7.82, 18.48);
  const vec3 b3 = vec3( 7.82, 24.65, 18.48);
  // TWO warp waves, incommensurate and in decorrelated directions: magnitudes
  // 5.46 / 3.78 -> periods 1.15 / 1.66 m, both above the coarsest cell. One
  // warp at the plane-wave era's full 6.18 rad depth re-drew perm curls (the
  // local wavevector k + kw*d*cw was dominated by kw for every wave at once —
  // common-mode anisotropy), while one warp at 0.3x depth left the product
  // lattice legible as a diagonal QUILT on the brightest crowns (pixel-verified
  // both ways on the ashcombe woodland stand). Two moderate warps in different
  // directions is the standard escape: each octave's cell lattice is bent along
  // two independent axes, which kills the periodicity read, and neither warp is
  // ever deep enough to drag the pattern into its own direction.
  const vec3 kw  = vec3( 2.2978, -3.9391,  3.0091);
  const vec3 kw2 = vec3( 2.63,    2.08,   -1.73);
  // Warp displacements W = 0.5 * vec3(0.3283, 0.2045, -0.3768) (|W| = 0.27 m)
  // and W2 = 0.18 * normalize(cross(k3, b3)) = vec3(-0.1136, -0.0589, 0.1266).
  // Each enters each wave only through dot(k, W), so all twelve are constants,
  // each dot(k, W) for EXACTLY the vectors printed above, to 4 dp. If either W
  // is ever changed or re-rounded, recompute all twelve — an inconsistency here
  // is silent, because the warps are only ever expressed through these
  // constants. d3/e3 are small by sign choice on b3, and f3/h3 are ZERO by
  // W2's construction: warping a carrier at or above its own frequency
  // multiplies the gradient's effective wavenumber by the modulation depth and
  // the 0.20 m octave would shimmer at range, so the fine pair takes almost
  // none of the first warp and exactly none of the second.
  const float d1 =  3.0908, d2 = -1.7524, d3 = -0.2350;
  const float e1 = -1.3400, e2 = -1.7538, e3 =  0.3225;
  const float f1 = -2.0366, f2 =  1.3414;
  const float h1 =  0.9997, h2 =  1.0695;

  float aw = dot(kw, p) + 0.31;
  float sw = sin(aw), cw = cos(aw);
  float aw2 = dot(kw2, p) - 1.9;
  float sw2 = sin(aw2), cw2 = cos(aw2);

  float a1 = dot(k1, p) + 0.7 + d1 * sw + f1 * sw2;
  float u1 = dot(b1, p) + 2.0 + e1 * sw + h1 * sw2;
  float a2 = dot(k2, p) + 2.3 + d2 * sw + f2 * sw2;
  float u2 = dot(b2, p) - 1.4 + e2 * sw + h2 * sw2;
  float a3 = dot(k3, p) - 1.1 + d3 * sw;
  float u3 = dot(b3, p) + 0.5 + e3 * sw;
  float sa1 = sin(a1), ca1 = cos(a1), su1 = sin(u1), cu1 = cos(u1);
  float sa2 = sin(a2), ca2 = cos(a2), su2 = sin(u2), cu2 = cos(u2);
  float sa3 = sin(a3), ca3 = cos(a3), su3 = sin(u3), cu3 = cos(u3);

  // Octave weights keep the authored coarse:mid:fine ratio (1 : 0.60 : 0.32);
  // the x1.41 against the old plane-wave weights is exactly the product form's
  // RMS renormalisation, keeping total RMS at 0.444.
  float n = sa1 * su1 * 0.722 + sa2 * su2 * 0.433 + sa3 * su3 * 0.231
          + sw * 0.1125;

  // Chain rule: d/dp [sin(a)sin(u)] with a, u carrying both warp phases.
  vec3 g1 = (k1 + kw * (d1 * cw) + kw2 * (f1 * cw2)) * (ca1 * su1)
          + (b1 + kw * (e1 * cw) + kw2 * (h1 * cw2)) * (sa1 * cu1);
  vec3 g2 = (k2 + kw * (d2 * cw) + kw2 * (f2 * cw2)) * (ca2 * su2)
          + (b2 + kw * (e2 * cw) + kw2 * (h2 * cw2)) * (sa2 * cu2);
  vec3 g3 = (k3 + kw * (d3 * cw)) * (ca3 * su3) + (b3 + kw * (e3 * cw)) * (sa3 * cu3);
  vec3 g = g1 * 0.722 + g2 * 0.433 + g3 * 0.231 + kw * (cw * 0.1125);
  return vec4(g, n);
}
`;

/**
 * Which SHADER PROGRAM a material belongs to. This is the only thing in
 * `PatchOpts` that changes the emitted GLSL — everything else is a uniform, so
 * every material sharing a family shares one compiled program.
 *
 *   solid   opaque, no leaf shading  — bark, rock
 *   canopy  vertex-coloured foliage shells + per-fragment leaf mottle
 *   card    alpha-tested sprite from an atlas (leaf cards, ferns, billboards)
 *   tuft    untextured double-sided blades — grass, sward, roadside weeds
 */
type ScFamily = 'solid' | 'canopy' | 'card' | 'tuft';

/** The per-material uniform block that replaced the baked shader constants. */
interface ScProgramUniforms {
  uScFade: { value: THREE.Vector4 };
  uScParams: { value: THREE.Vector4 };
  uScDry: { value: THREE.Vector3 };
  uScStock: { value: THREE.Vector2 };
  uScShade: { value: THREE.Vector3 };
  uScLeaf: { value: THREE.Vector2 };
}

/** Everything a patched material needs to know. */
interface PatchOpts {
  family: ScFamily;
  /**
   * LOD cross-fade band, metres: invisible <in0, solid in1..out0, gone >out1.
   *
   * For a LOD PAIR the near LOD's (out0,out1) must be the far LOD's (in0,in1),
   * exactly — that identity is what makes the two dither intervals adjacent and
   * therefore what makes the hand-off seamless. See the block above `scDither`.
   */
  fadeIn0: number;
  fadeIn1: number;
  fadeOut0: number;
  fadeOut1: number;
  /** Multiplies the baked `aWind` weight — one number per plant family. */
  windMul: number;
  /** Strength of the leaf back-light term. 0 disables it entirely. */
  translucency: number;
  /** Fragment normal blend towards world up / towards the viewer. */
  flattenUp: number;
  flattenView: number;
  /** Sink vertically as the instance fades out (grass melting into terrain). */
  shrink: boolean;
  /** Per-channel strength of the dryness tint. */
  dry: [number, number, number];
  /** Pushes the whole family towards the dry end of `scTint`. */
  dryBias?: number;
  /**
   * Quantise the instance into one of four canopy colour stocks.
   *
   * Was a compile-time branch; it is now a 0/1 weight on a `mix`, so the
   * broadleaf and conifer stocks live in one program. `mix(vec3(1.0), stock, 0.0)`
   * is a bitwise no-op on the result, so the two variants are unchanged.
   */
  leafVariant?: boolean;
  /** As `leafVariant`, but the conifer stocks — no autumn draw. */
  coniferVariant?: boolean;
  /**
   * Per-fragment leaf-clump mottle strength (see `scLeafMottle`). Only meaningful
   * on solid, untextured foliage — cards and billboards already carry a leaf mask
   * and would double up. 0 compiles the whole thing out.
   */
  leafDetail?: number;
  /** Object-space period multiplier for the mottle: 1 = ~0.5 m clumps. */
  leafDetailScale?: number;
  /**
   * Per-instance object-space silhouette warp strength (see `scWarp`). Must be
   * IDENTICAL across the bark / canopy / card materials a tree is drawn with,
   * or its own parts shear apart.
   */
  warp?: number;
}

/**
 * ─── ALPHA_TO_COVERAGE_IS_NOT_A_NO_OP ──────────────────────────────────────
 *
 * Both alpha-tested foliage materials in this file used to set
 * `alphaToCoverage: true`, with a comment claiming it was a harmless no-op
 * without MSAA. That comment was wrong, and it was hiding the second half of the
 * canopy pattern blocker. The renderer is created with `antialias: false`
 * (Renderer.ts) and the post chain's composer runs `multisampling: 0`
 * (PostFX.ts), so there is exactly ONE sample per pixel — and on a single-sample
 * target the flag is not inert, it is a per-pixel stipple generator. Three steps,
 * all verifiable in three@0.185:
 *
 *  1. `alphaToCoverage` sets `#define ALPHA_TO_COVERAGE`, which swaps the hard
 *     alpha cutoff for a derivative-width ramp (`alphatest_fragment`):
 *         diffuseColor.a = smoothstep(alphaTest, alphaTest + fwidth(diffuseColor.a),
 *                                     diffuseColor.a);
 *     so surviving fragments carry FRACTIONAL alpha instead of 1.0.
 *  2. The same flag also clears three's `opaque` program parameter, so `OPAQUE`
 *     is not defined and `opaque_fragment` no longer executes its
 *     `diffuseColor.a = 1.0`. That fractional alpha therefore reaches
 *     `gl_FragColor.a` intact.
 *  3. three then enables `gl.SAMPLE_ALPHA_TO_COVERAGE`. With one sample the
 *     coverage mask is one bit, so the hardware must turn a fractional alpha into
 *     a binary keep/kill — and the GL spec explicitly declines to fix that
 *     mapping, stating that the algorithm "may be different at different pixel
 *     locations". That licence is precisely a screen-space dither, and an ordered
 *     screen-space dither is a regular lattice.
 *
 * The reason it covered whole sprites rather than just their edges is the
 * `fwidth` in step 1. Vertical fov is 38°, so at 1080p a surface at distance d
 * gets 1568/d pixels per metre:
 *
 *   - a conifer needle card at 15 m is 0.45–1.25 m across → 47–131 px, drawn from
 *     a 256-texel atlas cell (1024 / 4 cells) → 2.0–5.4x MINIFICATION;
 *   - a billboard is drawn from a 512-texel cell (1024 / 2) and a 15.5 m tree is
 *     145 px at its 168 m fade-in, 48 px at 500 m and 15 px at 1560 m → 3.5x,
 *     10.6x and 34x minification.
 *
 * Across a ~4-texel alpha edge that puts `fwidth(diffuseColor.a)` at 0.5 and up,
 * so `alphaTest + fwidth` ≥ 1.0 (0.45 + 0.5 for the cards, 0.33 + ≫1 for the
 * billboards): the smoothstep's upper knee sits at or beyond alpha = 1, the ramp
 * therefore never closes anywhere on the sprite, and EVERY pixel of EVERY card
 * and billboard carries fractional alpha and gets diced. Not the silhouette — the
 * whole sprite. That is the mechanism behind the "permanently stippled foliage
 * alpha" note three critic passes recorded without locating.
 *
 * So the flag is removed rather than kept "for when MSAA arrives". If MSAA is ever
 * added to the composer it can come back, together with the render-target change
 * that would make it mean something; declared against a single-sample target it
 * is a defect. Removing it also makes the colour pass agree with the shadow pass
 * again: `make()` builds the depth twin with a plain `alphaTest` and no coverage
 * flag, so a leaf's shadow silhouette and its lit silhouette were being cut by two
 * different rules.
 */

/**
 * `buildAtlas()` in Textures.ts writes authored **linear** colour straight into
 * an 8-bit canvas (`rgbStr` does no encode) and then flags the resulting texture
 * `SRGBColorSpace`, so the sampler decodes a gamma that was never applied. Every
 * leaf sprite therefore arrives in the shader roughly 2.8× too dark — which is
 * exactly the "black holes punched through the canopy" and "stray dark shards"
 * the review flagged. `srgbMap` re-encodes in the fragment shader to recover the
 * authored value. The surface path (`textures.surface()`) uses `enc()` and is
 * already correct; only the atlases are affected.
 *
 * After that correction the atlas's mean leaf luminance is this, and every
 * sprite-based tint in the file is expressed as a ratio against it so the cards,
 * the ferns and the billboards all sit in the same value range as the solid
 * canopy shells.
 */
const ATLAS_LEAF_LUM = 0.27;

const leafLum = (c: [number, number, number]): number => c[0] * 0.3 + c[1] * 0.6 + c[2] * 0.1;

// ───────────────────────────────────────────────────────────── geometry tools

/** Interleaved soup builder. Boot-time only — plain arrays are fine here. */
class Mesher {
  readonly pos: number[] = [];
  readonly nrm: number[] = [];
  readonly uv: number[] = [];
  readonly col: number[] = [];
  readonly wnd: number[] = [];
  readonly idx: number[] = [];

  get count(): number {
    return this.pos.length / 3;
  }

  v(
    x: number, y: number, z: number,
    nx: number, ny: number, nz: number,
    u: number, vv: number,
    r: number, g: number, b: number,
    w: number,
  ): number {
    const i = this.pos.length / 3;
    this.pos.push(x, y, z);
    const l = Math.hypot(nx, ny, nz) || 1;
    this.nrm.push(nx / l, ny / l, nz / l);
    this.uv.push(u, vv);
    this.col.push(r, g, b);
    this.wnd.push(w);
    return i;
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  toGeometry(withUV: boolean): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aWind', new THREE.Float32BufferAttribute(this.wnd, 1));
    if (withUV) g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

/** Unit-sphere template: positions double as normals, index is shared. */
interface SphereTpl {
  pos: Float32Array;
  idx: Uint32Array;
  n: number;
}

function sphereTemplate(w: number, h: number): SphereTpl {
  const g = new THREE.SphereGeometry(1, w, h);
  const pos = new Float32Array((g.attributes.position as THREE.BufferAttribute).array as ArrayLike<number>);
  const src = g.index!.array;
  const idx = new Uint32Array(src.length);
  for (let i = 0; i < src.length; i++) idx[i] = src[i];
  g.dispose();
  return { pos, idx, n: pos.length / 3 };
}

/**
 * Tapered, gently curved tube through a poly-line spine. Used for every trunk,
 * branch and twig in the file; `radii.length` sets the ring count.
 */
function addTube(
  M: Mesher,
  spine: number[],
  radii: number[],
  radial: number,
  col: (t: number) => number,
  colRGB: [number, number, number],
  wind: (t: number) => number,
  uvMetres: number,
  capTop: boolean,
): void {
  const rings = radii.length;
  const base = M.count;
  // Parallel-transported reference frame: re-orthogonalising the previous right
  // vector instead of deriving a fresh one per ring keeps the UVs from spinning
  // where the spine curves.
  let rx = 1, ry = 0, rz = 0;
  for (let i = 0; i < rings; i++) {
    const i0 = Math.max(0, i - 1) * 3;
    const i1 = Math.min(rings - 1, i + 1) * 3;
    let tx = spine[i1] - spine[i0];
    let ty = spine[i1 + 1] - spine[i0 + 1];
    let tz = spine[i1 + 2] - spine[i0 + 2];
    const tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;

    let d = rx * tx + ry * ty + rz * tz;
    rx -= tx * d; ry -= ty * d; rz -= tz * d;
    let rl = Math.hypot(rx, ry, rz);
    if (rl < 1e-4) {
      rx = Math.abs(tx) > 0.9 ? 0 : 1;
      ry = 0;
      rz = Math.abs(tx) > 0.9 ? 1 : 0.31;
      d = rx * tx + ry * ty + rz * tz;
      rx -= tx * d; ry -= ty * d; rz -= tz * d;
      rl = Math.hypot(rx, ry, rz) || 1;
    }
    rx /= rl; ry /= rl; rz /= rl;

    const bx = ty * rz - tz * ry;
    const by = tz * rx - tx * rz;
    const bz = tx * ry - ty * rx;

    const t = rings > 1 ? i / (rings - 1) : 0;
    const r = radii[i];
    const shade = col(t);
    const w = wind(t);
    const px = spine[i * 3], py = spine[i * 3 + 1], pz = spine[i * 3 + 2];
    for (let j = 0; j <= radial; j++) {
      const a = (j / radial) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = rx * ca + bx * sa;
      const ny = ry * ca + by * sa;
      const nz = rz * ca + bz * sa;
      M.v(
        px + nx * r, py + ny * r, pz + nz * r,
        nx, ny, nz,
        (j / radial) * ((TAU * Math.max(r, 0.05)) / uvMetres), py / uvMetres,
        colRGB[0] * shade, colRGB[1] * shade, colRGB[2] * shade,
        w,
      );
    }
  }
  const stride = radial + 1;
  for (let i = 0; i < rings - 1; i++) {
    for (let j = 0; j < radial; j++) {
      const a = base + i * stride + j;
      M.tri(a, a + 1, a + stride);
      M.tri(a + 1, a + stride + 1, a + stride);
    }
  }
  if (capTop) {
    const t = rings - 1;
    const shade = col(1);
    const c = M.v(
      spine[t * 3], spine[t * 3 + 1], spine[t * 3 + 2], 0, 1, 0, 0.5, 0.5,
      colRGB[0] * shade, colRGB[1] * shade, colRGB[2] * shade, wind(1),
    );
    const ringBase = base + t * stride;
    for (let j = 0; j < radial; j++) M.tri(ringBase + j, ringBase + j + 1, c);
  }
}

/**
 * A canopy blob. The two tricks that make these read as foliage rather than as
 * a bag of spheres:
 *  - vertices are pushed along their own normal by smooth noise, so no two
 *    shells share a silhouette even though they share a template;
 *  - the shading normal is blended towards "outward from the *canopy* centre",
 *    which makes six overlapping shells light as one soft sphere. Without this
 *    you can see every individual blob turn as the sun moves.
 */
function addShell(
  M: Mesher,
  tpl: SphereTpl,
  cx: number, cy: number, cz: number,
  rx: number, ry: number, rz: number,
  yaw: number,
  noise: number,
  /**
   * Weight of the second, high-frequency displacement octave as a fraction of
   * `noise`. It exists to land BETWEEN the vertices of the dense LOD0 template
   * (11×7); sampled by the 7×4 LOD1 template the same frequency-7 fbm is pure
   * aliasing — near-random per-vertex offsets that crumple the hull into the
   * "stepped voxel blob with visible cubic facets" the pass-09 review leads
   * with on 07-dawn-vista. So the caller sets it per LOD: the fine octave is a
   * contact-range detail and has no business on a 40-vertex mid-distance hull.
   */
  noise2: number,
  seed: number,
  qx: number, qy: number, qz: number,
  spherize: number,
  root: [number, number, number],
  tip: [number, number, number],
  loY: number, hiY: number,
  windAt: (y: number) => number,
): void {
  const base = M.count;
  const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
  for (let k = 0; k < tpl.n; k++) {
    const lx = tpl.pos[k * 3], ly = tpl.pos[k * 3 + 1], lz = tpl.pos[k * 3 + 2];
    const u = Math.atan2(lz, lx) / TAU + 0.5;
    const vv = ly * 0.5 + 0.5;
    // Two displacement scales. The low one gives the lobe its overall lumpiness;
    // the high one lands *between* the sphere template's own vertices and is
    // what stops a 9-segment hull from reading as a polygon against the sky.
    const disp = 1
      + (fbm(u + seed, vv, { octaves: 2, frequency: 3, seed: (seed * 977) | 0 }) - 0.5) * noise
      + (fbm(u * 2.7 + seed * 3.1, vv * 2.3, { octaves: 2, frequency: 7, seed: ((seed * 613) | 0) + 17 }) - 0.5)
        * noise * noise2;

    let px = lx * rx * disp, py = ly * ry * disp, pz = lz * rz * disp;
    // Ellipsoid gradient is the true local normal once the sphere is squashed.
    let nx = lx / rx, ny = ly / ry, nz = lz / rz;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;

    let wx = px * cyaw - pz * syaw;
    let wz = px * syaw + pz * cyaw;
    const mx = nx * cyaw - nz * syaw;
    const mz = nx * syaw + nz * cyaw;
    wx += cx; wz += cz;
    const wy = py + cy;

    // Outward from the canopy centroid.
    let sx = wx - qx, sy = wy - qy, sz = wz - qz;
    const sl = Math.hypot(sx, sy, sz) || 1;
    sx /= sl; sy /= sl; sz /= sl;

    const fnx = lerp(mx, sx, spherize);
    const fny = lerp(ny, sy, spherize);
    const fnz = lerp(mz, sz, spherize);

    // Vertical gradient inside the canopy stands in for the ambient occlusion
    // we can't afford: the underside of a canopy is genuinely much darker.
    // Deep enough to actually read as volume: the underside of a real canopy is
    // 4–5 stops down on the crown, not the 2.4:1 this used to run at.
    const hf = clamp((wy - loY) / Math.max(0.6, hiY - loY), 0, 1);
    const ao = 0.20 + 0.80 * Math.pow(hf, 1.15) * (0.58 + 0.42 * Math.max(0, sy));
    M.v(
      wx, wy, wz, fnx, fny, fnz, u, vv,
      lerp(root[0], tip[0], ao), lerp(root[1], tip[1], ao), lerp(root[2], tip[2], ao),
      windAt(wy),
    );
  }
  for (let i = 0; i < tpl.idx.length; i += 3) {
    M.tri(base + tpl.idx[i], base + tpl.idx[i + 1], base + tpl.idx[i + 2]);
  }
}

/**
 * A flared cone shell — the silhouette that says "conifer" at any distance.
 *
 * The pass-02 night frame called these "literal untextured cones — solid yellow
 * and solid green triangles". Two of the three causes were colour (see
 * `scConiferVar`) and the missing needle cards; the third is here. The old skirt
 * wobble was `sin(j*2.3 + ring*1.7)` — a *pure function of the segment index*,
 * so every whorl on every pine in the world had the same eight-lobed outline and
 * the whole hillside beat in phase. `sd` now seeds a hash per whorl, and both
 * the radius and the vertex height are jittered, so no two skirts share a
 * profile and the underside of each whorl sags unevenly like real branch tiers.
 */
function addCone(
  M: Mesher,
  cx: number, cy: number, cz: number,
  rBot: number, rTop: number, h: number, droop: number,
  radial: number, yaw: number,
  root: [number, number, number], tip: [number, number, number],
  windAt: (y: number) => number,
  sd: number,
): void {
  const base = M.count;
  for (let ring = 0; ring < 2; ring++) {
    const rr = ring === 0 ? rBot : rTop;
    const yy0 = ring === 0 ? cy - droop : cy + h;
    for (let j = 0; j <= radial; j++) {
      const jw = j === radial ? 0 : j;   // seam vertex must match segment 0
      const a = (j / radial) * TAU + yaw;
      // Ragged skirt: two decorrelated hashes per whorl segment, one on radius
      // and one on height, plus a slow harmonic so the raggedness has structure
      // rather than reading as per-vertex noise.
      const hr = ih(jw, ring, sd);
      const hy = ih(jw + 71, ring, sd + 13);
      const wob = 0.80 + hr * 0.44 + 0.10 * Math.sin(jw * 1.7 + sd * 0.37);
      // Per-segment shade. `shade` used to be a pure function of `ring`, so all
      // ten segments of a whorl carried one identical vertex colour and a conifer
      // tier was, literally, a single-colour band — part of the "low-poly
      // single-colour blob" read. The jitter is applied ONLY to the inner/under
      // ring, i.e. it varies how deep each tier's underside occlusion goes, which
      // is what actually varies on a real branch tier. Two properties make this
      // safe to do next to the pattern fix: E[0.70 + hr*0.60] = 1 exactly, so the
      // canopy's mean albedo is unchanged, and the lit rim (ring 1) still lands
      // exactly on the authored `tip`, so nothing can extrapolate past it and
      // re-open the luminance bug scChroma exists to prevent. Reuses the hash
      // already computed for `wob`: no new hash calls, no new geometry, boot-time
      // only, zero per-frame cost.
      const shade = ring === 0 ? 0.45 * (0.70 + hr * 0.60) : 1;
      const yy = yy0 + (ring === 0 ? (hy - 0.5) * droop * 1.5 : (hy - 0.5) * h * 0.10);
      const ca = Math.cos(a), sa = Math.sin(a);
      const px = cx + ca * rr * wob, pz = cz + sa * rr * wob;
      const slope = h / Math.max(0.05, rBot - rTop);
      M.v(
        px, yy, pz,
        ca * slope * 0.55 + ca * 0.45, ring === 0 ? -0.25 : 0.75, sa * slope * 0.55 + sa * 0.45,
        j / radial, ring,
        lerp(root[0], tip[0], shade), lerp(root[1], tip[1], shade), lerp(root[2], tip[2], shade),
        windAt(yy),
      );
    }
  }
  const stride = radial + 1;
  // NB the angular direction here is +Z at +X (plain cos/sin), which is the
  // *opposite* handedness to addTube's parallel-transported frame — hence the
  // mirrored winding. Getting this wrong turns every conifer inside out.
  for (let j = 0; j < radial; j++) {
    M.tri(base + j, base + stride + j, base + j + 1);
    M.tri(base + j + 1, base + stride + j, base + stride + j + 1);
  }
  // Cap the underside; an open cone shows its own interior from a low camera.
  //
  // This cap is where "a flat, untextured teal-grey quad ... with visible
  // straight polygon edges and no shading — exactly the kind of visible quad edge
  // that instantly reads as amateur" comes from. It was a planar disc: one centre
  // vertex at a fixed height with normal (0,-1,0), fanned to a ring whose
  // vertices all carry the same shade, so every fragment on it shaded identically
  // and its boundary was a hard straight-sided polygon. On the lowest whorl of a
  // 20 m pine that disc is 5 m across, and from any camera even slightly below
  // the branch tier it is a large flat plate of one colour.
  //
  // Two changes, both free. The centre is pushed *down* by a third of the whorl
  // radius so the cap is a shallow inverted cone rather than a plane — its
  // normals now splay and it carries a gradient — and the centre is darkened well
  // below the rim, which is true anyway: the middle of the underside of a branch
  // tier is the most occluded point on a conifer.
  // A third of the whorl radius would dip below the whorl beneath it on a closely
  // tiered crown; a quarter stays inside the canopy mass at every spacing this
  // file produces (whorl pitch is h·0.74/nc ≈ 1.4 m against a 0.7 m drop).
  const capDrop = rBot * 0.26 + 0.05;
  const cRoot: [number, number, number] = [root[0] * 0.55, root[1] * 0.55, root[2] * 0.55];
  const c = M.v(
    cx, cy - droop - capDrop, cz,
    0, -1, 0, 0.5, 0.5,
    cRoot[0], cRoot[1], cRoot[2], windAt(cy),
  );
  for (let j = 0; j < radial; j++) M.tri(base + j, base + j + 1, c);
}

/** UV sub-rectangle of one atlas cell. */
interface Cell {
  u0: number;
  v0: number;
  du: number;
  dv: number;
}

const _cell: Cell = { u0: 0, v0: 0, du: 1, dv: 1 };

/**
 * UV rectangle for drawn atlas cell `idx` (authored row-major from the canvas
 * top-left).
 *
 * Two conversions hide in here. `CanvasTexture` uploads with `flipY`, so canvas
 * row `cy` lands at UV row `cells-1-cy` — get that wrong and every sprite is
 * upside down. And the library draws each sprite with its *base* at the bottom
 * of the canvas cell, which after the flip is the **low-v** edge: a plant's root
 * maps to `v0` and its tip to `v0 + dv`.
 */
function atlasCell(idx: number, cells: number, insetFrac: number): Cell {
  const n = Math.max(1, cells);
  const total = n * n;
  const i = ((idx % total) + total) % total;
  const cx = i % n;
  const cy = (i / n) | 0;
  const s = 1 / n;
  const inset = s * insetFrac;
  _cell.u0 = cx * s + inset;
  _cell.v0 = (n - 1 - cy) * s + inset;
  _cell.du = s - inset * 2;
  _cell.dv = s - inset * 2;
  return _cell;
}

/** Alpha-tested leaf clump. Normal is faked spherical so it lights like canopy. */
function addCard(
  M: Mesher,
  cx: number, cy: number, cz: number,
  size: number, ax: number, ay: number, az: number, roll: number,
  u0: number, v0: number, du: number, dv: number,
  nx: number, ny: number, nz: number,
  r: number, g: number, b: number, w: number,
): void {
  // Orthonormal frame from the requested facing axis + roll.
  const al = Math.hypot(ax, ay, az) || 1;
  ax /= al; ay /= al; az /= al;
  let ux = -az, uy = 0, uz = ax;
  if (Math.hypot(ux, uy, uz) < 1e-3) { ux = 1; uz = 0; }
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul; uy /= ul; uz /= ul;
  const vx = ay * uz - az * uy, vy = az * ux - ax * uz, vz = ax * uy - ay * ux;
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const e1x = ux * cr + vx * sr, e1y = uy * cr + vy * sr, e1z = uz * cr + vz * sr;
  const e2x = -ux * sr + vx * cr, e2y = -uy * sr + vy * cr, e2z = -uz * sr + vz * cr;

  // +e2 is the sprite's "up", which is the high-v edge of the cell (see
  // atlasCell) — so the drawn stem base sits at -e2 and gets the lower wind
  // weight, exactly as if the card were rooted there.
  const s = size * 0.5;
  const a = M.v(cx - e1x * s - e2x * s, cy - e1y * s - e2y * s, cz - e1z * s - e2z * s, nx, ny, nz, u0, v0, r, g, b, w);
  const bb = M.v(cx + e1x * s - e2x * s, cy + e1y * s - e2y * s, cz + e1z * s - e2z * s, nx, ny, nz, u0 + du, v0, r, g, b, w);
  const c = M.v(cx + e1x * s + e2x * s, cy + e1y * s + e2y * s, cz + e1z * s + e2z * s, nx, ny, nz, u0 + du, v0 + dv, r, g, b, w * 1.2);
  const d = M.v(cx - e1x * s + e2x * s, cy - e1y * s + e2y * s, cz - e1z * s + e2z * s, nx, ny, nz, u0, v0 + dv, r, g, b, w * 1.2);
  M.quad(a, bb, c, d);
}

/**
 * A tuft of curved blades. Used for grass and for the taller, drier roadside
 * weeds. Every blade carries:
 *   - a quadratic bend so the tip arcs over instead of standing to attention,
 *   - a root→tip colour ramp (dark base is free ambient occlusion),
 *   - a normal blended towards world up, which is what stops a grass field from
 *     rendering as a mat of black spikes when the sun is low,
 *   - `aWind` = t^1.7, so the blade pivots from its base.
 */
function buildTuft(o: {
  blades: number;
  radius: number;
  height: number;
  heightVar: number;
  width: number;
  curve: number;
  segs: number;
  root: [number, number, number];
  tip: [number, number, number];
  upBlend: number;
  windScale: number;
  seed: number;
}): Mesher {
  const M = new Mesher();
  const rnd = rngFrom(o.seed);
  for (let b = 0; b < o.blades; b++) {
    const ang = rnd() * TAU;
    const rad = Math.sqrt(rnd()) * o.radius;
    const bx = Math.cos(ang) * rad, bz = Math.sin(ang) * rad;
    const yaw = rnd() * TAU;
    const dx = Math.cos(yaw), dz = Math.sin(yaw);
    const h = o.height * (1 - o.heightVar * 0.5 + rnd() * o.heightVar);
    const wdt = o.width * (0.75 + rnd() * 0.5);
    const curve = o.curve * (0.55 + rnd() * 0.9);
    const hue = 0.86 + rnd() * 0.3;
    const base = M.count;
    const segs = o.segs;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const bend = curve * t * t;
      // Arc-length compensation: leaning the tip out must shorten the rise.
      const y = h * t * (1 - 0.14 * t * t);
      const px = bx + dx * bend, pz = bz + dz * bend;
      const half = wdt * 0.5 * Math.pow(1 - t, 0.62) + wdt * 0.04;
      // Tangent of the blade centreline, for the surface normal.
      const dtY = h * (1 - 0.42 * t * t);
      const dtH = curve * 2 * t;
      const tl = Math.hypot(dtH, dtY) || 1;
      const tanX = (dx * dtH) / tl, tanY = dtY / tl, tanZ = (dz * dtH) / tl;
      const sx = -dz, sz = dx;
      let nx = tanY * sz - tanZ * 0;
      let ny = tanZ * sx - tanX * sz;
      let nz = tanX * 0 - tanY * sx;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      nx = lerp(nx, 0, o.upBlend);
      ny = lerp(ny, 1, o.upBlend);
      nz = lerp(nz, 0, o.upBlend);
      const ramp = Math.pow(t, 0.8);
      const cr = lerp(o.root[0], o.tip[0], ramp) * hue;
      const cg = lerp(o.root[1], o.tip[1], ramp) * hue;
      const cb = lerp(o.root[2], o.tip[2], ramp) * hue;
      const w = Math.pow(t, 1.7) * o.windScale;
      M.v(px - sx * half, y, pz - sz * half, nx, ny, nz, 0, t, cr, cg, cb, w);
      M.v(px + sx * half, y, pz + sz * half, nx, ny, nz, 1, t, cr, cg, cb, w);
    }
    for (let i = 0; i < segs; i++) {
      const a = base + i * 2;
      M.tri(a, a + 1, a + 2);
      M.tri(a + 1, a + 3, a + 2);
    }
  }
  return M;
}

// ─────────────────────────────────────────────────────────────── instancing

/**
 * ─── CASTER DISTANCE BANDS ─────────────────────────────────────────────────
 *
 * Every InstancedMesh in this file sets `frustumCulled = false`, because the
 * contents of the shared matrix buffer change every frame and three's bounding
 * sphere would be a lie. The consequence, which cost the frame a great deal, is
 * that `WebGLShadowMap.renderObject` has no test to apply either: EVERY casting
 * mesh was submitted in full to EVERY cascade. With 3 cascades and 24 casting
 * meshes that is 72 draw calls and 3x the caster triangles, and most of it is
 * geometrically impossible to contribute — a rock 300 m away cannot cast into a
 * cascade that only covers the first 28 m.
 *
 * So the compaction in `rebuildTiles` now emits tiles in ASCENDING distance
 * bands and records the instance count at each band boundary. `onBeforeShadow`
 * then sets `mesh.count` to the band that actually reaches the cascade being
 * rendered and `onAfterShadow` puts it back, so the colour pass is untouched.
 *
 * The bound: a cascade is fitted to the bounding sphere of a view-frustum slice,
 * radius r, centred at most r/k ahead of the camera where k = tan(fov/2)·√(1+a²)
 * ≈ 0.70 for 38°/16:9. A caster inside that sphere is therefore at most
 * r/k + r = 2.42·r from the camera, plus however far its shadow travels
 * down-sun to get there. Both terms are read at run time, so this is correct for
 * any cascade count, shadow distance or fov — it is a cull, not a quality knob,
 * and nothing that could darken a pixel is dropped.
 */
const SC_BANDS = [96, 160, 260, 1e9];
const SC_NBANDS = SC_BANDS.length;

/**
 * The nearest distance at which a batch capped to caster band `b` can lose its
 * shadow. A tile leaves band `b` once its CENTRE passes `SC_BANDS[b] +
 * bandSlack`, and the nearest instance in a tile is a half-diagonal closer, so
 * the earliest an individual instance can stop casting is
 * `SC_BANDS[b] + bandSlack - TILE*0.708` = `SC_BANDS[b] + 10`.
 *
 * Every casting material's DEPTH fade must therefore be finished before this,
 * or the shadow is cut while the object is still on screen — which is the same
 * defect class as a hard LOD swap, because a shrub whose contact shadow vanishes
 * reads as the shrub itself changing. Measured before this was enforced: bushes
 * lost their shadow at 106–174 m against a colour fade that ran to 126 m, and
 * rocks at 270–338 m against a colour fade that ran to 320 m.
 */
const scBandSafe = (b: number): number => SC_BANDS[b] + 10;

/**
 * Caster bands for the two layers whose shadow is cheaper than their geometry.
 * Shared between `buildAssets` (which places the shadow fade below the cut) and
 * `placeAll` (which sets it on the batch) so the two can never drift apart.
 */
const SC_BUSH_CAST_BAND = 0;
const SC_ROCK_CAST_BAND = 2;

/**
 * Sun elevation (its Y component), floored. A shadow travels `casterHeight /
 * sunY` metres down-sun, so this plus the batch's own caster height gives the
 * distance beyond a cascade at which a caster stops being able to reach into it.
 * Module-scope so the per-mesh shadow hooks stay allocation-free closures.
 */
let scSunY = 0.5;

/**
 * A set of InstancedMeshes that share **one** instance-matrix buffer. A tree is
 * three meshes (bark / canopy / leaf cards) with three materials, but only one
 * transform per tree — so they share the attribute and the per-frame write and
 * upload happen exactly once.
 */
class Batch {
  readonly data: Float32Array;
  readonly attr: THREE.InstancedBufferAttribute;
  readonly meshes: THREE.InstancedMesh[] = [];
  private readonly castFlags: boolean[] = [];
  /** Reused so `updateRanges.push` never allocates. */
  private readonly range = { start: 0, count: 0 };
  count = 0;
  /**
   * Compacted instance count at the end of each `SC_BANDS` radius. Written by
   * `rebuildTiles`; read by the shadow hooks. Monotonically non-decreasing.
   */
  readonly bands = new Int32Array(SC_NBANDS);
  /**
   * Highest band this batch may cast from — the explicit quality knob. Anything
   * further away simply does not cast, whatever the cascade would have covered.
   */
  castBand = SC_NBANDS - 1;
  /**
   * Height of the tallest thing in this batch, metres. Only used to work out how
   * far its shadow can travel down-sun; a 2 m shrub reaches into far fewer
   * cascades than a 20 m pine at the same distance.
   */
  castHeight = 20;
  /**
   * Only cascades whose fitted sphere radius is at or below this submit this
   * batch. Radius is the robust discriminator between "the near cascade" and
   * "the rest" — it is ~20 m for cascade 0 and 40–100 m for cascade 1 at every
   * quality tier, whereas the reach below moves with the sun.
   */
  castMaxCascadeR = Infinity;
  private anyCaster = false;

  constructor(readonly capacity: number, dynamic: boolean) {
    this.data = new Float32Array(Math.max(1, capacity) * 16);
    this.attr = new THREE.InstancedBufferAttribute(this.data, 16);
    if (dynamic) this.attr.setUsage(THREE.DynamicDrawUsage);
  }

  /** Instances this batch should submit to the cascade `cam` is fitted to. */
  private shadowCount(cam: THREE.Camera): number {
    let b = SC_NBANDS - 1;
    const oc = cam as THREE.OrthographicCamera;
    if (oc.isOrthographicCamera) {
      const rr = (oc.right - oc.left) * 0.5;
      if (rr > this.castMaxCascadeR) return 0;
      const travel = Math.min(110, this.castHeight / scSunY);
      const reach = rr * 2.42 + travel;
      b = 0;
      while (b < SC_NBANDS - 1 && SC_BANDS[b] < reach) b++;
    }
    if (b > this.castBand) b = this.castBand;
    return this.bands[b];
  }

  add(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    depth: THREE.Material | null,
    parent: THREE.Object3D,
    cast: boolean,
    name: string,
  ): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geo, mat, 0);
    mesh.name = name;
    mesh.instanceMatrix = this.attr;
    mesh.count = this.count;
    mesh.visible = this.count > 0;
    // We cull per-tile on the CPU; three's own test would use a bounding sphere
    // that no longer matches the compacted contents of the buffer.
    mesh.frustumCulled = false;
    mesh.castShadow = cast;
    mesh.receiveShadow = true;
    if (cast && depth) mesh.customDepthMaterial = depth;
    if (cast) {
      this.anyCaster = true;
      // Created once, never per frame. `onBeforeShadow` runs immediately before
      // `renderBufferDirect`, which reads `object.count` at draw time, so this is
      // the supported way to give the shadow pass a different instance range
      // from the colour pass without a second mesh.
      mesh.onBeforeShadow = (_r, _o, _cam, shadowCamera) => {
        mesh.count = this.shadowCount(shadowCamera);
      };
      mesh.onAfterShadow = () => {
        mesh.count = this.count;
      };
    }
    parent.add(mesh);
    this.meshes.push(mesh);
    this.castFlags.push(cast);
    return mesh;
  }

  setCount(n: number): void {
    this.count = n;
    const vis = n > 0;
    // A zero-count InstancedMesh is NOT free: three still walks it into the
    // render list and calls renderBufferDirect, which binds the program before
    // `renderInstances` bails on primcount 0. Hiding it skips all of that, in
    // both the colour pass and every cascade.
    const casts = this.anyCaster && this.bands[this.castBand] > 0;
    for (let i = 0; i < this.meshes.length; i++) {
      const m = this.meshes[i];
      m.count = n;
      m.visible = vis;
      if (this.castFlags[i]) m.castShadow = casts;
    }
    if (n > 0) {
      this.range.count = n * 16;
      this.attr.updateRanges.length = 0;
      this.attr.updateRanges.push(this.range);
      this.attr.needsUpdate = true;
    }
  }
}

/** Tile-sorted instance transforms for one geometry family. */
interface Source {
  m: Float32Array;
  count: number;
  /** Prefix offsets into `m`, in instances. Length = tiles + 1. */
  tileStart: Int32Array;
  tileY: Float32Array;
  tileR: Float32Array;
}

/** Accumulates placements before they are tile-sorted into a Source. */
class SourceBuilder {
  px: number[] = []; py: number[] = []; pz: number[] = [];
  qx: number[] = []; qy: number[] = []; qz: number[] = []; qw: number[] = [];
  sx: number[] = []; sy: number[] = []; sz: number[] = [];
  /** Bounding-sphere centre height above the anchor, and its radius. */
  bc: number[] = []; br: number[] = [];

  push(
    x: number, y: number, z: number,
    q: THREE.Quaternion,
    sx: number, sy: number, sz: number,
    bc: number, br: number,
  ): void {
    this.px.push(x); this.py.push(y); this.pz.push(z);
    this.qx.push(q.x); this.qy.push(q.y); this.qz.push(q.z); this.qw.push(q.w);
    this.sx.push(sx); this.sy.push(sy); this.sz.push(sz);
    this.bc.push(bc); this.br.push(br);
  }

  get n(): number {
    return this.px.length;
  }
}

// ───────────────────────────────────────────────────────────────── species

type TreeForm = 'broad' | 'conifer' | 'slim' | 'scrub' | 'dead' | 'palm';

interface SpeciesDef {
  name: string;
  form: TreeForm;
  /** Overall height and canopy diameter in metres at unit instance scale. */
  height: number;
  width: number;
  trunkR: number;
  shells: number;
  /** Multiplier applied over the bark albedo map. */
  bark: [number, number, number];
  leafRoot: [number, number, number];
  leafTip: [number, number, number];
  atlasCell: number;
  bbCell: number;
  /** Relative placement likelihood from altitude (m) and moisture (0..1). */
  weight: (alt: number, moist: number) => number;
}

/**
 * Leaf albedos are **linear reflectance**, and real foliage is dark: a lush
 * broadleaf sits near 8–16 % in green and a conifer needle near 5–9 %. The
 * previous values ran at 42 % green, which is why every review called the
 * treeline "pale sage" and "papier-mâché" — it was three times brighter than the
 * ground it grew out of (see `genGrass` in Textures.ts: 4–9 % lush, 13–16 % dry).
 * These numbers now sit in the same family as the terrain.
 */
/**
 * Heights are for **unit instance scale**, and `placeTrees` multiplies by
 * `scale × hScale`. Getting the *product* right is what matters, and pass 03
 * caught it being wrong: "in 04 cone conifers stand roughly 4–5× the car's height
 * right at the verge and dwarf the road ... the 04 conifers are currently 2–3×
 * too tall", against a spec of 12–18 m for a mature conifer and 8–14 m for a
 * broadleaf.
 *
 * The arithmetic, which is the part worth writing down because it is what was
 * actually broken: the old spread was `scale = 0.52 + r·1.00` (→ 1.52) and
 * `hScale = scale · (0.78 + r·0.48)` (→ 1.92), so a 19 m pine reached
 * 19 × 1.92 = **36.5 m**. Next to a 1.30 m car that is 28× its height, and the
 * complaint was if anything understated. TREE_SCALE below caps the product at
 * 1.53 and the heights here are pulled down, so the extremes now land at:
 *
 *   pine   15.5 m base → 9.2 m juvenile … 23.7 m veteran, median ~15 m
 *   oak    12.2 m base → 7.3 m … 18.7 m, median ~11.8 m
 *   birch  10.6 m base → 6.3 m … 16.2 m, median ~10.3 m
 *
 * Pine width also goes 6.6 → 7.9 m. At 19 × 6.6 the crown was a 2.9:1 spike and
 * that is the other half of the read — "narrow untapered spikes" in 09. 15.5 ×
 * 7.9 is 2.0:1, which is a spruce.
 */
const SPECIES: SpeciesDef[] = [
  {
    name: 'oak', form: 'broad', height: 12.2, width: 11.0, trunkR: 0.44, shells: 7,
    bark: [0.95, 0.9, 0.86],
    leafRoot: [0.026, 0.042, 0.016], leafTip: [0.092, 0.158, 0.046],
    atlasCell: 0, bbCell: 0,   // lobed broadleaf sprig; broadleaf silhouette
    weight: (alt, moist) => STREET_VENUE ? 0 : (1 - smooth(28, 82, alt)) * (0.35 + moist * 1.1) + 0.08,
  },
  {
    name: 'pine', form: 'conifer', height: 15.5, width: 7.9, trunkR: 0.36, shells: 8,
    bark: [0.82, 0.66, 0.58],
    leafRoot: [0.013, 0.024, 0.015], leafTip: [0.046, 0.086, 0.044],
    atlasCell: 2, bbCell: 2,   // conifer sprig; conifer silhouette
    weight: (alt, moist) => STREET_VENUE ? 0 : 0.18 + smooth(18, 74, alt) * 1.5 * (1.15 - moist * 0.35),
  },
  {
    name: 'birch', form: 'slim', height: 10.6, width: 6.1, trunkR: 0.21, shells: 5,
    bark: [1.48, 1.45, 1.36],
    leafRoot: [0.034, 0.052, 0.018], leafTip: [0.125, 0.172, 0.058],
    atlasCell: 1, bbCell: 1,   // serrated broadleaf; tall narrow silhouette
    weight: (alt, moist) => STREET_VENUE ? 0 : (0.15 + moist * 1.15) * (1 - smooth(48, 105, alt)),
  },
  {
    name: 'scrub', form: 'scrub', height: 5.4, width: 6.8, trunkR: 0.27, shells: 6,
    bark: [0.88, 0.82, 0.72],
    leafRoot: [0.030, 0.034, 0.019], leafTip: [0.108, 0.106, 0.052],
    atlasCell: 3, bbCell: 3,   // compound leaf; low bushy silhouette
    // Kept on the street venue: dry scrub IS the Mediterranean maquis, and
    // a hillside of nothing but cypress reads as a cemetery. Ramped up-slope
    // so the town flat stays formal while the hill above it carries the
    // continuous scrub breakup the first capture pass showed was missing.
    // Round 3: the hillside bands visible over the fencing in 03/09 still
    // read as bare mottled dirt — the maquis needs to start LOWER (the band
    // in shot begins ~5 m above road grade, and the old smooth(8, 30) ramp
    // was near zero exactly there) and carry more of the mix versus cypress.
    weight: (alt, moist) => STREET_VENUE
      ? 0.40 + (1 - moist) * 0.45 + smooth(4, 24, alt) * 0.85
      : 0.55 + (1 - moist) * 0.95,
  },
  {
    name: 'snag', form: 'dead', height: 9.6, width: 5.5, trunkR: 0.33, shells: 0,
    bark: [0.62, 0.57, 0.52],
    leafRoot: [0, 0, 0], leafTip: [0, 0, 0],
    atlasCell: 0, bbCell: 0,   // bare: only the vertex tint distinguishes it
    // Deliberately rare. A bare trunk reads as a broken asset unless it is
    // clearly the exception, and the review counted three in one frame.
    // Zero on the street venue — a dead snag over the Casino gardens is wrong.
    weight: () => STREET_VENUE ? 0 : 0.030,
  },
  // ─── STREET-VENUE SPECIES — APPEND ONLY (indices 0–4 are load-bearing:
  //     placeWindbreaks hard-codes 0/2/3 and the skirt pass 1/2) ────────────
  {
    // Phoenix canariensis: bare curved bole, crown of arching pinnate fronds.
    // The frond cards reuse foliage atlas cell 3 (the compound leaflets-up-a-
    // rachis sprig, which IS a pinnate frond — see buildFern) and billboard
    // cell 3, the wide-crown/thin-trunk silhouette, the closest of the four
    // authored cells. Heights per the SPECIES docstring: 11.5 m base spans
    // ~6.9–17.6 m across the instance-scale spread, which brackets a mature
    // canariensis. Leaf reflectance stays inside the 8–16 % green family.
    name: 'palm', form: 'palm', height: 11.5, width: 7.6, trunkR: 0.30, shells: 0,
    bark: [0.98, 0.90, 0.78],
    leafRoot: [0.022, 0.038, 0.016], leafTip: [0.082, 0.140, 0.048],
    atlasCell: 3, bbCell: 3,
    // Lattice palms keep to the low ground near the harbour; the avenue pass
    // places the formal rows. Zero everywhere off the street venue, which is
    // what makes the species free there (placeAll skips count-0 sources).
    weight: (alt) => STREET_VENUE ? (1 - smooth(16, 45, alt)) * 0.55 : 0,
  },
  {
    // Mediterranean cypress: the slim conifer form re-parameterised columnar
    // and near-black-green. width 2.6 on the shared whorl builder yields the
    // 5:1 column that reads as cypress at any distance; 9 tiers keep the
    // silhouette solid. Conifer atlas/billboard cells (2) are the correct
    // family — tall, narrow, dark.
    name: 'cypress', form: 'conifer', height: 13.0, width: 2.6, trunkR: 0.20, shells: 9,
    bark: [0.66, 0.56, 0.48],
    leafRoot: [0.010, 0.019, 0.012], leafTip: [0.036, 0.062, 0.032],
    atlasCell: 2, bbCell: 2,
    // Hillsides above the town; nothing on the quay flat.
    weight: (alt, moist) => STREET_VENUE ? smooth(10, 42, alt) * 1.7 * (1.1 - moist * 0.3) + 0.04 : 0,
  },
];

/** Index of the palm entry above — the avenue pass plants directly into it. */
const SP_PALM = 5;

const smooth = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// ──────────────────────────────────────────────────────────────────── main

interface TiledBatch {
  src: Source;
  batch: Batch;
  /** Tile inclusion radius on the CPU, metres. */
  range: number;
  /** Dilate the frustum test along the sun so off-screen shadow casters live. */
  shadowDilate: boolean;
}

/**
 * A batch culled on the LAZY schedule: the billboard LOD, which starts at 168 m
 * and runs to 1.9 km. Nothing in it is near enough for a frame of cull latency
 * to be visible, so it is re-culled only when the camera has actually moved or
 * turned enough to change the answer, with a dilated test that covers the drift
 * in between.
 */
interface FarBatch {
  src: Source;
  batch: Batch;
  range: number;
}

const TILE = 48;

/**
 * Per-instance silhouette warp strength for trees (see `scWarp`). Every material
 * a tree is drawn with — bark, canopy, cards, billboard, and the depth twins —
 * must pass exactly this value or the parts of one tree shear apart. The tree
 * bounding radius in `buildTree` carries the matching slack.
 */
const TREE_WARP = 0.16;

/**
 * Ground-cover ring geometry.
 *
 * Pass 03: "Shot 09 is a stationary low camera at the verge and there is no
 * grass geometry whatsoever"; "the cutting banks carry individually
 * distinguishable identical tufts ... with bare earth between". Both are the same
 * defect measured at two ranges, and neither is a placement bug — it is a budget
 * *allocation* bug. The single 34 m ring spread the whole 90k-blade budget over
 * 3 630 m², which is 1.9 tufts/m². A 0.28 m tussock covers 0.25 m², so 1.9 of
 * them cover less than half the ground and from a 1.2 m eye height you look
 * straight between them at the terrain splat. Meanwhile everything from 34 m to
 * the horizon had no ground cover at all.
 *
 * So the budget is re-spent rather than increased, and split by range:
 *
 *  - FINE, 2 m cells out to 21 m. Same instance count as before over a quarter of
 *    the area: 5 tufts/m², 65 blades/m², which is the density the review asked
 *    for and clears the "hair implants" read at contact distance.
 *  - SWARD, 12 m cells out to 102 m. A coarser, broader, wider-bladed clump at
 *    low density, whose only job is that the ground between 20 m and 100 m is
 *    never bare. One extra draw call and ~840 visible instances.
 *
 * Both use the same toroidal ring: storage is allocated once, and a cell that
 * falls off the back edge is re-seeded in place for its new world coordinate.
 *
 * ─── THE ACTIVE-CELL SET IS DEFINED BY THE FADE RADIUS, NOT BY AN INDEX DISC ──
 *
 * The set used to be `hypot(dx, dz) <= halfCells + 0.35` — a disc in CELL INDEX
 * space — while the material faded out at `(halfCells + 0.5) * cell`. Those two
 * radii do not describe the same region, and the mismatch is a recycling bug:
 * a cell is at its NEAREST `cell * hypot(|dx|-1, |dz|-1)` from the camera (the
 * camera can sit anywhere inside its own cell), so the diagonal cells left out
 * of the index disc were much closer than the axis cells left in. Measured
 * exhaustively over every camera sub-cell position:
 *
 *                          fade-out ends   first excluded cell   MARGIN
 *      fine grass, 2 m         20.79 m          18.44 m         -2.35 m
 *      sward,     12 m        100.47 m          84.85 m        -15.62 m
 *
 * A negative margin means instances were being recycled INSIDE the visible band:
 * a grass tuft still at 63 % coverage and 28 px tall vanished at 18.4 m, and a
 * sward clump at 98 % coverage vanished at 84.9 m, both as whole cells at once,
 * every time the camera crossed a cell boundary — i.e. continuously at speed.
 *
 * So the set is now built from the fade radius with the nearest-point rule, which
 * makes the margin non-negative BY CONSTRUCTION, and the draw loop skips any cell
 * whose nearest point to the actual camera is out of range, so the extra corner
 * cells cost nothing when they are not needed. The fine ring's radius drops to
 * the value it was really honouring (18.4 m, which lands on exactly the same 341
 * cells and the same K = 20, so it is a free correction and takes 22 % of the
 * fine-grass fill back); the sward keeps its 100.5 m reach and pays 293 cells
 * instead of 221 for it, of which the outer shell is faded out and collapses to
 * zero-area points.
 */
const G_FINE_CELL = 2;
/**
 * Radius at which each cover layer is fully faded out, and therefore the radius
 * its ring must guarantee. `G_FINE_R` is chosen so the active set is the same
 * 341 cells the old index disc allocated.
 */
const G_FINE_R = 18.4;
const G_SWARD_CELL = 12;
const G_SWARD_R = 100.5;

/**
 * Distance from the worst-case camera position inside its own cell to the
 * nearest point of the cell at index offset (dx, dz). The camera may sit
 * anywhere in [0, cell)², so the infimum over camera positions is
 * `cell * hypot(max(0,|dx|-1), max(0,|dz|-1))`. This is the only correct
 * admission test for a camera-centred cell ring.
 */
const cellNear = (cell: number, dx: number, dz: number): number =>
  cell * Math.hypot(Math.max(0, Math.abs(dx) - 1), Math.max(0, Math.abs(dz) - 1));

/**
 * One camera-centred toroidal ring of ground-cover instances. Pure bookkeeping —
 * the seeding rule lives on `Scatter` because it needs the terrain, the road
 * clearance field and the biome fields.
 */
class CoverRing {
  readonly n: number;
  readonly halfCells: number;
  /** Squared `drawR`, so the per-cell range test in `updateRings` has no sqrt. */
  readonly drawR2: number;
  /** Instances per cell. */
  K = 0;
  batch: Batch | null = null;
  /** Backing store for every slot, `K` matrices each. */
  src = new Float32Array(0);
  /** Pre-made per-slot views: the compaction copies with `set` and must not allocate. */
  view: Float32Array[] = [];
  slotCX = new Int32Array(0);
  slotCZ = new Int32Array(0);
  slotLive = new Int32Array(0);
  slotY = new Float32Array(0);
  /** Cell offsets that can hold a visible instance, nearest first. */
  actDX = new Int32Array(0);
  actDZ = new Int32Array(0);
  actN = 0;
  primed = false;

  /**
   * `drawR` is the radius at which this layer's material is fully faded out.
   * Every cell that can hold a point inside it is seeded, so nothing is ever
   * recycled while it is still being drawn.
   */
  constructor(readonly cell: number, readonly drawR: number, readonly reseedBudget: number) {
    // The furthest cell index that can reach inside drawR: cellNear grows in
    // steps of `cell` from |d| = 1, so |d| = floor(drawR/cell) + 1 is the last
    // one that can qualify.
    this.halfCells = Math.floor(drawR / cell) + 1;
    this.n = this.halfCells * 2 + 1;
    this.drawR2 = drawR * drawR;
  }

  /** Cells that can hold a visible instance. Needed to size K *before* `alloc`. */
  static cellCount(cell: number, drawR: number): number {
    const h = Math.floor(drawR / cell) + 1;
    let c = 0;
    for (let dz = -h; dz <= h; dz++) {
      for (let dx = -h; dx <= h; dx++) if (cellNear(cell, dx, dz) < drawR) c++;
    }
    return c;
  }

  /** Allocate for `K` instances per cell. Boot-time only. */
  alloc(K: number): void {
    this.K = Math.max(1, K);
    const offs: { dx: number; dz: number; d: number }[] = [];
    for (let dz = -this.halfCells; dz <= this.halfCells; dz++) {
      for (let dx = -this.halfCells; dx <= this.halfCells; dx++) {
        const d = cellNear(this.cell, dx, dz);
        if (d < this.drawR) offs.push({ dx, dz, d });
      }
    }
    // Nearest first, so a per-frame reseed cap is always spent where it shows.
    offs.sort((p, r) => p.d - r.d);
    this.actN = offs.length;
    this.actDX = new Int32Array(this.actN);
    this.actDZ = new Int32Array(this.actN);
    for (let i = 0; i < this.actN; i++) {
      this.actDX[i] = offs[i].dx;
      this.actDZ[i] = offs[i].dz;
    }

    const slots = this.n * this.n;
    this.src = new Float32Array(slots * this.K * 16);
    this.view = new Array(slots);
    for (let s = 0; s < slots; s++) {
      this.view[s] = this.src.subarray(s * this.K * 16, (s + 1) * this.K * 16);
    }
    this.slotCX = new Int32Array(slots).fill(0x7fffffff);
    this.slotCZ = new Int32Array(slots).fill(0x7fffffff);
    this.slotLive = new Int32Array(slots);
    this.slotY = new Float32Array(slots);
  }

  wrap(v: number): number {
    return ((v % this.n) + this.n) % this.n;
  }

  release(): void {
    this.view = [];
    this.src = new Float32Array(0);
    this.batch = null;
  }
}

/** Per-ring seeding rule. Everything that differs between the two cover layers. */
interface RingRule {
  /** Instance plan-scale range. */
  scale0: number;
  scaleR: number;
  /** Height-class multipliers, chosen by the clump mask (short sward → tussock). */
  hClass: [number, number, number];
  /** Metres of clearance outside the painted road edge before cover may grow. */
  minClear: number;
  /** Sink into the ground, metres. */
  bury: number;
  /** Multiplies the acceptance probability. */
  densityMul: number;
}

export class Scatter {
  readonly object = new THREE.Group();

  // ── world/tile bookkeeping ────────────────────────────────────────────
  private readonly extent: number;
  private readonly gridN: number;
  private readonly nTiles: number;

  // ── biome fields (bilinear-sampled Float32 grids) ─────────────────────
  private readonly bioN: number;
  private readonly bioStep: number;
  private readonly bioDensity: Float32Array;
  private readonly bioMoist: Float32Array;
  /** Copse-scale (~90–180 m) clumping. Multiplied into every vegetation density. */
  private readonly bioClump: Float32Array;
  /** Terrain height at each biome node, for the drainage pass. */
  private readonly bioHeight: Float32Array;
  /** Log-compressed D8 flow accumulation: 1 in a valley floor, 0 on a ridge. */
  private readonly bioFlow: Float32Array;

  // ── road clearance field ─────────────────────────────────────────────
  private rsX = new Float32Array(0);
  private rsZ = new Float32Array(0);
  private rsW = new Float32Array(0);
  private rgStart = new Int32Array(0);
  private rgItems = new Int32Array(0);
  private rgN = 1;
  private rgCell = 32;
  private roadExtra = 0;
  /** Index of the centreline sample nearest the last `roadClear()` query. */
  private rcIdx = 0;
  /** World metres covered by one tile of the bark albedo, for trunk UVs. */
  private barkTile = 1.2;

  /**
   * Leaf-mottle strength multiplier for the tier. Read by `patch()` as a
   * COMPILE-time flag (0 removes `scLeafMottle` from the canopy program), so it
   * must be assigned before the first `make()`.
   */
  private mottleTier = 1;

  /** Caster band (see SC_BANDS) that covers the whole tree LOD1 fade. */
  private treeCastBand = SC_NBANDS - 1;

  /** True on the harbour street venue. Mirror of the module flag, for `this.` reads. */
  private readonly street: boolean = false;

  /**
   * Terrain's harbour ducks (contract seam 3), bound once at construction so
   * the per-frame ring reseed does not re-typeof them. Null / -1e9 on every
   * venue without a harbour, which keeps both tests inert.
   */
  private readonly harbourWater: ((x: number, z: number) => boolean) | null = null;
  private readonly seaY: number = -1e9;

  // ── materials / geometry ownership ───────────────────────────────────
  private readonly mats: THREE.Material[] = [];
  private readonly geos: THREE.BufferGeometry[] = [];
  private readonly batches: Batch[] = [];
  private readonly tiled: TiledBatch[] = [];
  private readonly far: FarBatch[] = [];

  // ── shared shader state ──────────────────────────────────────────────
  private readonly u = {
    uTime: { value: 0 },
    uWindDir: { value: new THREE.Vector2(0, 1) },
    uWindAmp: { value: 0.4 },
    uGust: { value: 0.7 },
    uCamPos: { value: new THREE.Vector3() },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunCol: { value: new THREE.Color(1, 1, 1) },
  };

  // ── per-frame visible tile list ──────────────────────────────────────
  private readonly visTiles: Int32Array;
  private readonly visDist: Float32Array;
  /**
   * Start index of each `SC_BANDS` distance band inside `visTiles`, plus a
   * terminator. Tiles are emitted band-major so every batch's compaction comes
   * out sorted by distance for free, which is what lets the shadow pass take a
   * prefix of it.
   */
  private readonly visBandStart = new Int32Array(SC_NBANDS + 1);
  private visCount = 0;
  private maxTileRange = 0;
  private readonly lastCam = new THREE.Vector3(1e9, 1e9, 1e9);
  private readonly lastFwd = new THREE.Vector3();
  private readonly farCam = new THREE.Vector3(1e9, 1e9, 1e9);
  private readonly farFwd = new THREE.Vector3();
  private farPrimed = false;
  private readonly sunDir = new THREE.Vector3(0, 1, 0);
  private readonly lastSunDir = new THREE.Vector3(0, -1, 0);
  private shadowRange = 200;

  // ── ground-cover rings ───────────────────────────────────────────────
  private gEnabled = false;
  private readonly rings: CoverRing[] = [];
  private readonly ringRules: RingRule[] = [];

  private readonly roadSample: RoadSample = {
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(),
    right: new THREE.Vector3(),
    halfWidth: 6,
    banking: 0,
    curvature: 0,
    distance: 0,
  };

  constructor(private ctx: GameContext) {
    this.object.name = 'scatter';

    // Decided once, before any asset or placement work: every street branch in
    // this file keys off this boolean, so the whole venue question is settled
    // at construction time (see the note above `detectStreetVenue`).
    STREET_VENUE = detectStreetVenue();
    this.street = STREET_VENUE;
    const hd = ctx.terrain as unknown as {
      isHarbourWater?: (x: number, z: number) => boolean;
      seaLevelY?: number;
    };
    this.harbourWater = typeof hd.isHarbourWater === 'function' ? hd.isHarbourWater.bind(ctx.terrain) : null;
    this.seaY = typeof hd.seaLevelY === 'number' ? hd.seaLevelY : -1e9;

    this.extent = Math.max(200, ctx.terrain.extent);
    this.gridN = Math.max(1, Math.ceil((this.extent * 2) / TILE));
    this.nTiles = this.gridN * this.gridN;
    this.visTiles = new Int32Array(1024);
    this.visDist = new Float32Array(1024);

    // Biome fields at 24 m — fine enough for copse-scale structure, coarse
    // enough that 28k fbm evaluations is a rounding error at boot.
    this.bioStep = 24;
    this.bioN = Math.ceil((this.extent * 2) / this.bioStep) + 1;
    this.bioDensity = new Float32Array(this.bioN * this.bioN);
    this.bioMoist = new Float32Array(this.bioN * this.bioN);
    this.bioClump = new Float32Array(this.bioN * this.bioN);
    this.bioHeight = new Float32Array(this.bioN * this.bioN);
    this.bioFlow = new Float32Array(this.bioN * this.bioN);
    this.buildBiome();

    this.buildRoadField();

    const built = this.buildAssets();
    this.placeAll(built);
  }

  // ───────────────────────────────────────────────────────── biome fields

  private buildBiome(): void {
    const n = this.bioN;
    const span = this.extent * 2;
    const inv = 1 / span;
    const terrain = this.ctx.terrain;
    // ~180 m and ~90 m: the two wavelengths a copse actually has. Deliberately
    // kept above 2× the 24 m node spacing so the bilinear read never aliases.
    const clumpFreq = Math.max(2, Math.round(span / 180));
    for (let j = 0; j < n; j++) {
      const wz = j * this.bioStep - this.extent;
      for (let i = 0; i < n; i++) {
        const u = (i * this.bioStep) * inv;
        const v = (j * this.bioStep) * inv;
        // Four octaves at base frequency 6 → features from 660 m (biome) down
        // to ~80 m (individual copses and clearings).
        this.bioDensity[j * n + i] = fbm(u, v, { octaves: 4, frequency: 6, gain: 0.52, seed: 4021 });
        this.bioMoist[j * n + i] = fbm(u, v, { octaves: 3, frequency: 3, gain: 0.55, seed: 9137 });
        this.bioClump[j * n + i] = fbm(u, v, { octaves: 2, frequency: clumpFreq, gain: 0.5, seed: 2287 });
        this.bioHeight[j * n + i] = terrain.sampleHeight(i * this.bioStep - this.extent, wz);
      }
    }
    this.buildDrainage();
  }

  /**
   * D8 flow accumulation over the biome grid. Each node routes its unit of
   * rainfall into its steepest downhill neighbour; processing nodes in
   * descending height order guarantees a node is drained before its receiver is
   * visited, so one pass is exact — no iteration, no queue.
   *
   * The result is the *drainage network*: gullies, valley floors and the toe of
   * every slope light up, ridges and shoulders go to zero. That is the field a
   * forester would use, and it is what makes broadleaf follow the water instead
   * of standing in an even haze across the map.
   */
  private buildDrainage(): void {
    const n = this.bioN;
    const np = n * n;
    const h = this.bioHeight;
    const acc = new Float32Array(np).fill(1);
    const order: number[] = new Array(np);
    for (let i = 0; i < np; i++) order[i] = i;
    order.sort((a, b) => h[b] - h[a]);

    const DX = [-1, 0, 1, -1, 1, -1, 0, 1];
    const DZ = [-1, -1, -1, 0, 0, 1, 1, 1];
    const DIAG = [1.41421356, 1, 1.41421356, 1, 1, 1.41421356, 1, 1.41421356];
    for (let k = 0; k < np; k++) {
      const c = order[k];
      const cx = c % n;
      const cz = (c / n) | 0;
      const hc = h[c];
      let best = -1;
      let bestDrop = 0;
      for (let d = 0; d < 8; d++) {
        const nx = cx + DX[d];
        const nz = cz + DZ[d];
        if (nx < 0 || nx >= n || nz < 0 || nz >= n) continue;
        const ni = nz * n + nx;
        const drop = (hc - h[ni]) / DIAG[d];
        if (drop > bestDrop) { bestDrop = drop; best = ni; }
      }
      if (best >= 0) acc[best] += acc[c];
    }

    // Accumulation is heavy-tailed — a linear map would light only the single
    // main channel — so compress it and take the interesting decade.
    const flow = this.bioFlow;
    for (let i = 0; i < np; i++) flow[i] = smooth(0.9, 4.6, Math.log(acc[i] + 1));

    // One box blur. Raw D8 output is a one-cell-wide dendrite; a riparian strip
    // is tens of metres wide, and at 24 m nodes this pass is exactly that.
    const tmp = new Float32Array(np);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        let s = 0;
        let c = 0;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = j + dj;
          if (jj < 0 || jj >= n) continue;
          for (let di = -1; di <= 1; di++) {
            const ii = i + di;
            if (ii < 0 || ii >= n) continue;
            s += flow[jj * n + ii];
            c++;
          }
        }
        tmp[j * n + i] = s / c;
      }
    }
    flow.set(tmp);
  }

  /**
   * Effective soil moisture: the broad noise field plus real drainage. Species
   * weights are already parameterised on this, so broadleaf populates the
   * valleys and conifer takes the dry ridges for free.
   */
  private moisture(x: number, z: number): number {
    return clamp(this.field(this.bioMoist, x, z) * 0.62 + this.field(this.bioFlow, x, z) * 0.62, 0, 1);
  }

  /**
   * 0..1 copse mask. Sampling the clump field through a rotated, translated
   * coordinate frame yields a second field that is decorrelated from the first
   * at zero cost — used so undergrowth clumps independently of the trees.
   */
  private clumpAt(x: number, z: number, alt: boolean): number {
    return alt
      ? smooth(0.36, 0.62, this.field(this.bioClump, z * 0.83 + 311, -x * 0.91 - 137))
      : smooth(0.34, 0.58, this.field(this.bioClump, x, z));
  }

  /**
   * ~13 m lobed noise. Three sines rather than an fbm because `forestMask` is
   * evaluated 650 000 times at boot and this has to be nearly free; all it has to
   * do is stop a threshold on a smooth field from producing a smooth contour.
   */
  private ragged(x: number, z: number): number {
    return 0.5 + 0.5 * (
      Math.sin(x * 0.47 + z * 0.31) * Math.sin(z * 0.41 - x * 0.23) * 0.62
      + Math.sin(x * 0.19 - z * 0.27 + 2.1) * 0.38
    );
  }

  /**
   * Near-binary copse mask: ~1 inside a stand, ~0 on open ground.
   *
   * "Distribution is a uniform Poisson sprinkle at constant density: no copses, no
   * treelines, no hedgerow runs, no woodland edge, no clearings" kept being
   * reported across three passes even though a 90–180 m clump field was already
   * multiplied into the tree density. The reason is that a 0.24-wide smoothstep
   * over a 2-octave fbm is a *gradient*, not a mask: it produces a continuum of
   * densities, and a continuum of densities across a hillside is visually
   * indistinguishable from one even density, because there is no value of the
   * field at which the ground is actually bare and none at which the canopy
   * actually closes. That is the whole finding, and it is a two-line fix.
   *
   * 0.055 wide is a threshold. Total tree count is unaffected: `placeTrees`
   * normalises `keep` against the integral of this mask in its first pass, so as
   * the mask sharpens the density inside a stand rises to compensate — which is
   * precisely the dense-core / ragged-edge / empty-gap distribution asked for.
   */
  private copseMask(x: number, z: number): number {
    const c = this.field(this.bioClump, x, z);
    return smooth(0.458, 0.513, c + (this.ragged(x, z) - 0.5) * 0.085);
  }

  /**
   * Smooth pseudo-random 0..1 along the centreline, one lattice knot every
   * `knot` samples (samples are 3 m apart). Wraps with the spline, so the value
   * is continuous across the start/finish line.
   */
  private splineNoise(idx: number, knot: number, seed: number): number {
    const total = Math.max(1, Math.ceil(this.rsX.length / knot));
    const t = idx / knot;
    const i0 = Math.floor(t);
    const fr = t - i0;
    const s = fr * fr * (3 - 2 * fr);
    const a = ih(((i0 % total) + total) % total, seed, 91);
    const b = ih((((i0 + 1) % total) + total) % total, seed, 91);
    return lerp(a, b, s);
  }

  /**
   * How far from the tarmac the treeline stands at this point on the spline.
   * A constant offset — which is what the previous `clear < 5.5` amounted to —
   * draws the canopy edge dead parallel to the road for kilometres, and that
   * parallel hedge was the single most artificial thing in the set. This swings
   * between ~4 m and ~23 m over a ~100 m wavelength, so the road alternately
   * runs through a tunnel of trees and out into a clearing.
   */
  private treeCorridor(idx: number): number {
    // On the street venue the swing is the WRONG instinct: an urban avenue is
    // deliberately close and parallel, and the sealed envelope paint plus the
    // barrier line do the keeping-out. A flat 3 m — the hedgerow floor — lets
    // planting stand tight to the circuit the way the real quayside does.
    if (this.street) return 3.0;
    const slow = this.splineNoise(idx, 34, 7);
    const fast = this.splineNoise(idx, 11, 23);
    return 4 + 15 * slow * slow + 4 * fast;
  }

  private field(fld: Float32Array, x: number, z: number): number {
    const n = this.bioN;
    const fx = clamp((x + this.extent) / this.bioStep, 0, n - 1.001);
    const fz = clamp((z + this.extent) / this.bioStep, 0, n - 1.001);
    const i = fx | 0, j = fz | 0;
    const tx = fx - i, tz = fz - j;
    const a = fld[j * n + i], b = fld[j * n + i + 1];
    const c = fld[(j + 1) * n + i], d = fld[(j + 1) * n + i + 1];
    return lerp(lerp(a, b, tx), lerp(c, d, tx), tz);
  }

  // ────────────────────────────────────────────────── road clearance field

  /**
   * A uniform-grid nearest-neighbour structure over centreline samples. Gives an
   * O(1) "how far outside the tarmac am I" query, which is what placement needs
   * tens of thousands of times. `IRoadNetwork.projectPoint` is a spline search
   * and is far too expensive to call per candidate; we build our own index from
   * the road's own `sampleAt` output so the two can never disagree.
   */
  private buildRoadField(): void {
    const road = this.ctx.road;
    const len = Math.max(1, road.length);
    const step = 3;
    const n = Math.max(2, Math.ceil(len / step));
    this.rsX = new Float32Array(n);
    this.rsZ = new Float32Array(n);
    this.rsW = new Float32Array(n);
    const rs = this.roadSample;
    for (let i = 0; i < n; i++) {
      road.sampleAt((i / n) * len, rs);
      this.rsX[i] = rs.position.x;
      this.rsZ[i] = rs.position.z;
      this.rsW[i] = rs.halfWidth;
    }

    // Probe the road's own notion of drivable width. A road with kerbs and
    // shoulders is wider than `halfWidth`, and planting a tree in the run-off is
    // worse than leaving a gap.
    let extra = 0;
    const stations = 24;
    for (let i = 0; i < stations; i++) {
      road.sampleAt((i / stations) * len, rs);
      for (let lat = rs.halfWidth; lat < rs.halfWidth + 12; lat += 0.75) {
        const x = rs.position.x + rs.right.x * lat;
        const z = rs.position.z + rs.right.z * lat;
        if (!road.isOnRoad(x, z)) break;
        extra = Math.max(extra, lat - rs.halfWidth + 0.75);
      }
    }
    this.roadExtra = extra;

    // CSR bucket grid. 32 m cells mean a 3×3 neighbourhood is guaranteed to
    // contain every sample within 32 m of the query point.
    this.rgCell = 32;
    this.rgN = Math.max(1, Math.ceil((this.extent * 2) / this.rgCell));
    const counts = new Int32Array(this.rgN * this.rgN + 1);
    const cellOf = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const ix = clamp(((this.rsX[i] + this.extent) / this.rgCell) | 0, 0, this.rgN - 1);
      const iz = clamp(((this.rsZ[i] + this.extent) / this.rgCell) | 0, 0, this.rgN - 1);
      const c = iz * this.rgN + ix;
      cellOf[i] = c;
      counts[c + 1]++;
    }
    for (let c = 0; c < this.rgN * this.rgN; c++) counts[c + 1] += counts[c];
    this.rgStart = counts;
    this.rgItems = new Int32Array(n);
    const cursor = new Int32Array(this.rgN * this.rgN);
    for (let i = 0; i < n; i++) {
      const c = cellOf[i];
      this.rgItems[counts[c] + cursor[c]++] = i;
    }
  }

  /** Metres of clearance outside the tarmac; large positive when far away. */
  private roadClear(x: number, z: number): number {
    const gn = this.rgN;
    const ix = clamp(((x + this.extent) / this.rgCell) | 0, 0, gn - 1);
    const iz = clamp(((z + this.extent) / this.rgCell) | 0, 0, gn - 1);
    let best = 1e9;
    let bestI = 0;
    for (let dz = -1; dz <= 1; dz++) {
      const jz = iz + dz;
      if (jz < 0 || jz >= gn) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const jx = ix + dx;
        if (jx < 0 || jx >= gn) continue;
        const c = jz * gn + jx;
        const s = this.rgStart[c], e = this.rgStart[c + 1];
        for (let k = s; k < e; k++) {
          const i = this.rgItems[k];
          const ddx = this.rsX[i] - x, ddz = this.rsZ[i] - z;
          const d = Math.sqrt(ddx * ddx + ddz * ddz) - this.rsW[i] - this.roadExtra;
          if (d < best) { best = d; bestI = i; }
        }
      }
    }
    this.rcIdx = bestI;
    return best === 1e9 ? 64 : best;
  }

  // ───────────────────────────────────────────────────── material factory

  private patch(mat: THREE.Material, o: PatchOpts, standard: boolean): ScProgramUniforms {
    const uu = this.u;
    // Per-material uniform block. Values only — the emitted GLSL below depends
    // on `o.family` and on nothing else, which is the whole point (see the note
    // at the top of GLSL_VERT_LIB).
    const mottle = standard && o.family === 'canopy' && this.mottleTier > 0;
    const p: ScProgramUniforms = {
      uScFade: { value: new THREE.Vector4(o.fadeIn0, o.fadeIn1, o.fadeOut0, o.fadeOut1) },
      uScParams: {
        value: new THREE.Vector4(o.windMul, o.warp ?? 0, o.shrink ? 1 : 0, o.dryBias ?? 0),
      },
      uScDry: { value: new THREE.Vector3(o.dry[0], o.dry[1], o.dry[2]) },
      uScStock: {
        value: new THREE.Vector2(o.leafVariant ? 1 : 0, o.coniferVariant ? 1 : 0),
      },
      uScShade: {
        value: new THREE.Vector3(o.translucency, o.flattenUp, o.flattenView),
      },
      uScLeaf: {
        value: new THREE.Vector2(
          (o.leafDetail ?? 0) * this.mottleTier,
          o.leafDetailScale ?? 1,
        ),
      },
    };
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = uu.uTime;
      shader.uniforms.uWindDir = uu.uWindDir;
      shader.uniforms.uWindAmp = uu.uWindAmp;
      shader.uniforms.uGust = uu.uGust;
      shader.uniforms.uCamPos = uu.uCamPos;
      shader.uniforms.uScFade = p.uScFade;
      shader.uniforms.uScParams = p.uScParams;
      shader.uniforms.uScDry = p.uScDry;
      shader.uniforms.uScStock = p.uScStock;
      shader.uniforms.uScShade = p.uScShade;
      shader.uniforms.uScLeaf = p.uScLeaf;
      shader.uniforms.uSunDir = uu.uSunDir;
      shader.uniforms.uSunCol = uu.uSunCol;

      // ── vertex ────────────────────────────────────────────────────────
      let v = GLSL_VERT_LIB + shader.vertexShader;
      v = v.replace(
        '#include <begin_vertex>',
        /* glsl */ `
        #include <begin_vertex>
        #ifdef USE_INSTANCING
          mat4 scM = modelMatrix * instanceMatrix;
        #else
          mat4 scM = modelMatrix;
        #endif
        vec3 scOrg = scM[3].xyz;
        float scScale = length(scM[0].xyz);
        float scDist = length(uCamPos - scOrg);
        float scSeed = scHash(scOrg.xz);
        // A second, decorrelated draw from the same origin: the colour stock an
        // individual belongs to must not correlate with its value jitter.
        float scSeed2 = scHash(scOrg.zx * 1.7 + vec2(11.3, -4.7));
        transformed = scWarp(transformed, scSeed, scSeed2, uScParams.y);
        vec3 scWp = (scM * vec4(transformed, 1.0)).xyz;
        // Per-instance domain offset — see the note on vScLocal. Without it every
        // instance of a species samples the identical region of the mottle field
        // and carries a pixel-identical pattern. Vertex-side, so free.
        vScLocal = scWp - scOrg
                 + vec3(scSeed * 37.0, scSeed2 * 29.0, (scSeed + scSeed2) * 23.0);
        float scIn  = smoothstep(uScFade.x, uScFade.y, scDist);
        float scOut = smoothstep(uScFade.z, uScFade.w, scDist);
        float scFade = scIn * (1.0 - scOut);
        // The half-open dither interval this LOD owns, plus the instance phase.
        // See the block above scDither: the pair of LODs sharing a band gets two
        // exactly adjacent intervals, so their union coverage is always 1.
        //
        // The phase is QUANTISED to 64 steps. Both LODs of a pair must agree on
        // it exactly or the two intervals stop being complementary, and while the
        // 62-80 m pairs are literally the same compiled program (one program per
        // family), the 168-205 m LOD1 -> billboard hand-off is canopy/solid ->
        // card, i.e. two programs. GLSL ES does not promise bit-identical float
        // results across programs without an invariant qualifier three does not
        // expose, so quantising makes a 1-ulp difference in scSeed unable to move
        // the phase at all. 64 phases is far more than enough to decorrelate
        // overlapping plants, and the odds of an instance landing within 1 ulp of
        // a step boundary are ~6e-6 - well under one instance in the whole world.
        vScCut = vec3(1.0 - scIn, 1.0 - scOut, floor(scSeed * 64.0) * 0.015625);
        // Sink into the ground as the instance fades (grass melting into the
        // terrain). uScParams.z is 0 or 1, so this is the identity for anything
        // that does not shrink — the constant-folded old form is preserved.
        scWp = scOrg + (scWp - scOrg) * mix(
          vec3(1.0),
          vec3(mix(0.82, 1.0, scFade), mix(0.35, 1.0, scFade), mix(0.82, 1.0, scFade)),
          uScParams.z);
        scWp += scWind(scWp, scOrg, aWind * scScale * uScParams.x, scSeed);
        vScWorld = scWp;
        #ifdef USE_COLOR
          // Value and chroma are separated and the chroma stages are composed
          // BEFORE the single normalisation, so no combination of dryness and
          // colour stock can raise an instance's luminance above scValue's
          // 1.10 ceiling. See scChroma for what this is fixing and why.
          float scDry = scDryness(scSeed, scOrg, uScParams.w);
          vec3 scHue = scDryHue(scDry, uScDry.x, uScDry.y, uScDry.z);
          // 0/1 weights, so each mix is either the identity or the stock itself.
          scHue *= mix(vec3(1.0), scLeafVar(scSeed2), uScStock.x);
          scHue *= mix(vec3(1.0), scConiferVar(scSeed2), uScStock.y);
          vColor.rgb *= scValue(scSeed, scOrg) * scChroma(scHue);
        #endif
        // Fully-faded instances collapse to a point: zero-area triangles cost
        // nothing downstream, and this is how we get free distance culling.
        if (scFade <= 0.002) scWp = scOrg;
        `,
      );
      // Take over the projection so wind lives in world space — that also keeps
      // the shadow-map lookup and the fog depth in agreement with what we drew.
      v = v.replace(
        '#include <project_vertex>',
        /* glsl */ `
        vec4 mvPosition = viewMatrix * vec4(scWp, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        `,
      );
      v = v.replace(
        '#include <worldpos_vertex>',
        /* glsl */ `
        #if defined( USE_ENVMAP ) || defined( DISTANCE ) || defined ( USE_SHADOWMAP ) || defined ( USE_TRANSMISSION ) || NUM_SPOT_LIGHT_COORDS > 0
          vec4 worldPosition = vec4(scWp, 1.0);
        #endif
        `,
      );
      shader.vertexShader = v;

      // ── fragment ──────────────────────────────────────────────────────
      let fr = GLSL_FRAG_LIB + shader.fragmentShader;
      fr = fr.replace(
        '#include <clipping_planes_fragment>',
        /* glsl */ `
        #include <clipping_planes_fragment>
        // A solid instance publishes exactly (0.0, 1.0) — smoothstep clamps, so
        // those are exact — and the branch is instance-uniform, so a fully-drawn
        // plant never evaluates the noise.
        if (vScCut.x > 0.0 || vScCut.y < 1.0) {
          float scD = scDither(gl_FragCoord.xy, vScCut.z);
          if (scD < vScCut.x || scD >= vScCut.y) discard;
        }
        `,
      );
      if (o.family === 'card') {
        // See ATLAS_LEAF_LUM. This re-encodes the gamma the sampler wrongly
        // removed; it is a compensation for a Textures.ts defect, not a look.
        // Every material in the `card` family draws from `textures.atlas()`, so
        // this is exactly the old `srgbMap` set.
        fr = fr.replace(
          '#include <map_fragment>',
          /* glsl */ `
          #include <map_fragment>
          diffuseColor.rgb = pow(max(diffuseColor.rgb, vec3(0.0)), vec3(0.4545455));
          `,
        );
      }
      if (mottle) {
        // Albedo mottle. Multiplicative and centred on 1 so the mean albedo of
        // the canopy is unchanged — this adds structure, it does not brighten or
        // darken the species. Slightly stronger downwards than upwards, because
        // what a canopy is full of is small pockets of shadow.
        fr = fr.replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          vec4 scMot = scLeafMottle(vScLocal * uScLeaf.y);
          // 0.30/0.16 -> 0.38/0.26: at 10-60 m the mottle read as faint tonal
          // noise on a clay mound (the "moss boulder" in every mid-field crop).
          // The deepened dark half is the one that matters - a canopy is mostly
          // small pockets of shadow, and it is contrast, not hue, that says
          // "leaves" at that range.
          diffuseColor.rgb *= 1.0 + scMot.w * (uScLeaf.x * 0.38)
                                  - max(0.0, -scMot.w) * (uScLeaf.x * 0.26);
          `,
        );
        // Normal perturbation from the analytic gradient. This is the half that
        // matters: an albedo mottle alone still shades like a smooth ball, and it
        // is the shading that says "this is a mass of leaves". Removing the
        // component along the geometric normal keeps the bump tangential, so the
        // crown's overall form survives.
        fr = fr.replace(
          '#include <normal_fragment_begin>',
          /* glsl */ `
          #include <normal_fragment_begin>
          {
            vec3 scGw = (viewMatrix * vec4(scMot.xyz, 0.0)).xyz;
            scGw = normalize(scGw + vec3(1e-5));
            // Strip the component along the geometric normal so the bump stays
            // tangential and the crown's overall form survives untouched.
            scGw -= normal * dot(scGw, normal);
            // 0.55 -> 0.80: the shading half of the same mid-field fix. The
            // LOD leafDetailScale steps still fade this with distance, so the
            // far field keeps its calm hulls.
            normal = normalize(normal + scGw * (uScLeaf.x * 0.80));
            nonPerturbedNormal = normal;
          }
          `,
        );
      }
      // Bark and rock want neither of the two blocks below and are the only
      // family that does not, so `family !== 'solid'` reproduces exactly the old
      // `flattenUp > 0 || flattenView > 0` / `translucency > 0` sets while
      // keeping the emitted source constant inside every family.
      if (standard && o.family !== 'solid') {
        if (STREET_VENUE) {
          // ── STREET-VENUE SPECULAR KILL (canopy / card / tuft) ────────────
          //
          // Verified against pass-03 frame 09 (s=3190, 10.5 h, orbit az 1.1):
          // the scrub crown poking over the hill crest renders as a white
          // chain-mail lattice — every leaf card catches the grazing-angle
          // Schlick F90 = 1.0 lobe, which no roughness value can attenuate,
          // and thousands of cards each contributing one white glint reads as
          // foil. Same mechanism, and same fix, as the terrain master
          // material's gTSpecK kill: `specularColorBlended` is the F0 of both
          // the direct GGX lobe and the env/IBL term, `specularF90` is the
          // grazing lobe. Dry Mediterranean scrub returns ~0 specular at
          // every angle, so both are scaled to near-zero.
          //
          // Leaf transmission (the additive block below) is untouched — it is
          // what makes backlit foliage read alive, and it is clamped.
          //
          // STREET_VENUE is decided ONCE at construction, before the first
          // make(), so within a session the emitted source is still a pure
          // function of the family and the program-cache contract holds. The
          // branch is dead on every other venue: the incumbents' calibrated
          // captures cannot move.
          fr = fr.replace(
            '#include <lights_physical_fragment>',
            /* glsl */ `
            #include <lights_physical_fragment>
            material.specularColorBlended *= 0.04;
            material.specularF90 *= 0.04;
            `,
          );
        }
        {
          // Thin foliage has no meaningful geometric normal; bending it towards
          // world up (and a little towards the eye) is what turns a field of
          // blades from black spikes into a lit surface.
          fr = fr.replace(
            '#include <normal_fragment_begin>',
            /* glsl */ `
            #include <normal_fragment_begin>
            {
              vec3 scUpV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
              vec3 scVd = normalize(vViewPosition);
              normal = normalize(normal + scUpV * uScShade.y + scVd * uScShade.z);
              nonPerturbedNormal = normal;
            }
            `,
          );
        }
        {
          // Leaf transmission — forward scattering through a thin dielectric
          // slab. Two hard constraints, both of which the previous version
          // violated and which is why backlit grass clipped to pure white:
          //
          //  1. A leaf can only transmit light it actually receives, so the
          //     term is gated by N·L on the *lit* side. Edge-on to the sun there
          //     is nothing to transmit.
          //  2. Transmission through a leaf is always dimmer than reflection off
          //     it, so the contribution is hard-clamped to a little above the
          //     surface's own albedo. No amount of sun can push it to white.
          fr = fr.replace(
            '#include <opaque_fragment>',
            /* glsl */ `
            {
              vec3 scV = normalize(uCamPos - vScWorld);
              float scB = max(0.0, dot(-scV, uSunDir));
              vec3 scSunV = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
              float scNL = max(0.0, dot(normalize(normal), scSunV));
              // Exponent 3.4 -> 2.1. "At golden hour in 01 and dawn in 07 the
              // backlit canopies stay opaque and flat" is a lobe-width complaint,
              // not a strength complaint: at 3.4 the term had collapsed to 9 % of
              // peak by 60 degrees off the sun axis, so only a canopy the camera
              // was looking almost straight through ever glowed. 2.1 holds 24 %
              // at 60 degrees.
              //
              // The strength is NOT raised, because the pass-02 regression here
              // was backlit foliage clipping to pure white and the hard clamp
              // below is what stopped it. Widening a lobe cannot brighten the
              // peak, and the front-lit case (scB ~ 0) is untouched.
              float scT = pow(scB, 2.1) * uScShade.x * (0.20 + 0.80 * scNL);
              vec3 scAdd = uSunCol * scT * (diffuseColor.rgb * 1.7 + vec3(0.004, 0.011, 0.003));
              outgoingLight += min(scAdd, diffuseColor.rgb * 1.35 + 0.015);
            }
            #include <opaque_fragment>
            `,
          );
        }
      }
      shader.fragmentShader = fr;
    };
    // CONSTANT per family, and the emitted GLSL above is a pure function of the
    // family too — that pairing is the whole contract. If you ever add a
    // `${...}` interpolation of a per-material value back into the shader source,
    // you MUST give it its own family or you will silently hand two different
    // programs the same cache key and three will serve the wrong one.
    const key = `sc.${o.family}${mottle ? '.m' : ''}`;
    mat.customProgramCacheKey = standard ? () => key : () => `${key}|depth`;
    this.mats.push(mat);
    return p;
  }

  /** Standard material + its wind-matched shadow-depth twin. */
  private make(
    base: THREE.MeshStandardMaterial,
    o: PatchOpts,
    castShadow: boolean,
    name: string,
  ): MatPair {
    base.name = name;
    this.patch(base, o, true);
    let depth: THREE.MeshDepthMaterial | null = null;
    let depthU: ScProgramUniforms | null = null;
    if (castShadow) {
      depth = new THREE.MeshDepthMaterial({
        depthPacking: THREE.RGBADepthPacking,
        map: base.map,
        alphaTest: base.alphaTest,
        side: base.side,
      });
      // Same wind, same fade — otherwise the shadow stands still while the tree
      // sways, which reads as a bug from the driver's seat.
      depthU = this.patch(depth, o, false);
    }
    return { mat: base, depth, depthU, name };
  }

  // ──────────────────────────────────────────────────────── asset building

  private buildAssets(): BuiltAssets {
    const ctx = this.ctx;
    const q = ctx.quality;
    const tierScale = q.tier === 'low' ? 0.62 : q.tier === 'medium' ? 0.82 : q.tier === 'ultra' ? 1.15 : 1;

    const L0 = 62 * tierScale, L0f = 80 * tierScale;
    const L1 = 168 * tierScale, L1f = 205 * tierScale;
    // The far band used to end at 760–900 m, and *that* is the "hard horizontal
    // band above which the ground is abruptly bare" the review found on the
    // hillside in 08 and on the left slope in 03: a 900 m cull ring drawn across
    // receding ground reads as a straight line. The billboard LOD is 8 vertices
    // in a static buffer with no per-frame CPU cost at all, so the only thing
    // pushing it out to 1.9 km buys is fill — and distant trees are ~10 px tall.
    const L2 = 1560 * tierScale, L2f = 1880 * tierScale;

    const bark = textures.surface('bark');
    const rock = textures.surface('rock');
    const foliage = textures.atlas('foliage');
    const billboard = textures.atlas('billboardTree');
    this.barkTile = bark.tileMetres > 0.05 ? bark.tileMetres : 1.2;
    // `cells` is the atlas grid dimension; be defensive in case the texture
    // library ever hands back something degenerate.
    const folCells = Math.max(1, Math.round(foliage.cells));
    const bbCells = Math.max(1, Math.round(billboard.cells));

    // The mottle is the only per-fragment extra in the file and it buys the
    // single most-repeated foliage complaint, so it scales with tier rather than
    // being switched off: low gets nothing, medium a hint, high/ultra the full
    // 15 cm leaf-clump read. It is a *compile* flag (it decides whether the
    // `canopy` family carries `scLeafMottle` at all), which is why it has to be
    // known before the first `make()`.
    this.mottleTier = q.tier === 'low' ? 0 : q.tier === 'medium' ? 0.6 : 1;

    const barkMat = (fadeIn0: number, fadeIn1: number, fadeOut0: number, fadeOut1: number, name: string, cast: boolean) =>
      this.make(
        new THREE.MeshStandardMaterial({
          map: bark.map ?? null,
          normalMap: bark.normalMap ?? null,
          aoMap: bark.ormMap ?? null,
          roughnessMap: bark.ormMap ?? null,
          metalnessMap: bark.ormMap ?? null,
          roughness: 1, metalness: 1,
          vertexColors: true,
          // 3 cm of fissure depth on a 1.2 m tile is real relief; at 0.85 it was
          // being thrown away, and the near trunk in 06 read as a smooth pipe.
          normalScale: new THREE.Vector2(1.25, 1.25),
        }),
        {
          family: 'solid', fadeIn0, fadeIn1, fadeOut0, fadeOut1,
          windMul: 1, translucency: 0, flattenUp: 0, flattenView: 0,
          shrink: false, dry: [0.14, 0.05, 0.2], warp: TREE_WARP,
        },
        cast,
        name,
      );

    // `leafDetailScale` is per-plant-family because the mottle period has to land
    // at leaf-clump size on the thing it is applied to — a 12 m oak crown and a
    // 0.8 m gorse tuft cannot share one frequency. It is a uniform, so they can
    // still share one program.
    const canopyMat = (
      fadeIn0: number, fadeIn1: number, fadeOut0: number, fadeOut1: number,
      name: string, windMul: number, trans: number, cast: boolean,
      dry: [number, number, number], stock: 'broad' | 'conifer' | 'none',
      warp: number, detail: number, detailScale: number,
    ) =>
      this.make(
        new THREE.MeshStandardMaterial({
          color: 0xffffff, vertexColors: true, roughness: 0.88, metalness: 0,
          side: THREE.FrontSide,
        }),
        {
          family: 'canopy', fadeIn0, fadeIn1, fadeOut0, fadeOut1,
          windMul, translucency: trans, flattenUp: 0.28, flattenView: 0.1,
          shrink: false, dry,
          leafVariant: stock === 'broad', coniferVariant: stock === 'conifer',
          warp, leafDetail: detail, leafDetailScale: detailScale,
        },
        cast,
        name,
      );

    const cardMat = (
      fadeIn0: number, fadeIn1: number, fadeOut0: number, fadeOut1: number,
      name: string, windMul: number, cast: boolean,
      stock: 'broad' | 'conifer' | 'none', warp: number,
    ) =>
      this.make(
        new THREE.MeshStandardMaterial({
          map: foliage.texture, alphaTest: 0.45, vertexColors: true,
          roughness: 0.86, metalness: 0, side: THREE.DoubleSide, transparent: false,
          // NO alphaToCoverage. See ALPHA_TO_COVERAGE_IS_NOT_A_NO_OP.
        }),
        {
          family: 'card', fadeIn0, fadeIn1, fadeOut0, fadeOut1,
          windMul, translucency: 1.0, flattenUp: 0.45, flattenView: 0.18,
          shrink: false, dry: [0.32, 0.12, 0.40],
          leafVariant: stock === 'broad', coniferVariant: stock === 'conifer',
          warp,
        },
        cast,
        name,
      );

    const tuftMat = (
      fadeOut0: number, fadeOut1: number, name: string, windMul: number, shrink: boolean,
      dry: [number, number, number], dryBias: number,
    ) =>
      this.make(
        new THREE.MeshStandardMaterial({
          color: 0xffffff, vertexColors: true, roughness: 0.82, metalness: 0,
          side: THREE.DoubleSide,
        }),
        {
          family: 'tuft', fadeIn0: -2, fadeIn1: -1, fadeOut0, fadeOut1,
          windMul, translucency: 1.1, flattenUp: 0.72, flattenView: 0.3,
          shrink, dry, dryBias,
        },
        false,
        name,
      );

    const a: BuiltAssets = {
      lod: { L0, L0f, L1, L1f, L2, L2f },
      // LOD0 bark gets NO depth twin: the near trunk shadow is drawn from the
      // LOD1 trunk, which is the same spine at a coarser ring count. See the
      // note on `b0.add(g.lod0.bark, ...)` in placeAll.
      barkL0: barkMat(-2, -1, L0, L0f, 'sc.bark.l0', false),
      barkL1: barkMat(L0, L0f, L1, L1f, 'sc.bark.l1', true),
      // Dryness chroma pulled in from [0.42, 0.14, 0.52]. Composed with the
      // colour stock the old vector reached a 3:1 red-to-blue ratio, which is
      // where the salmon canopies came from; see scChroma.
      canopyL0: canopyMat(-2, -1, L0, L0f, 'sc.canopy.l0', 1, 1.15, true, [0.32, 0.12, 0.40], 'broad', TREE_WARP, 1, 1),
      // LOD1 crowns are 80–205 m away, so the mottle period has to grow with the
      // pixel footprint or it aliases into a shimmer. Halving the frequency puts
      // the clumps back at roughly 2 px.
      canopyL1: canopyMat(L0, L0f, L1, L1f, 'sc.canopy.l1', 1, 1.15, q.tier !== 'low', [0.32, 0.12, 0.40], 'broad', TREE_WARP, 0.8, 0.5),
      // STREET VENUE: cards must cast on every non-low tier, not just ultra. A
      // palm crown is cards and NOTHING ELSE (shells: 0 — "the crown is a ring
      // of cards, not a solid"), so on the harbour circuit the card depth twin
      // is the palm avenue's entire crown shadow. The round-4 noon blocker —
      // "a full row of palms lines the right side of the road and not one casts
      // a shadow on the tarmac" — was this flag: no card twin, no crown caster,
      // and the only thing left casting was the LOD1 bole, a 30 cm pole whose
      // noon shadow is a line nobody can read. Venue-gated so the four
      // incumbent circuits keep their exact caster set, bit for bit.
      cardL0: cardMat(-2, -1, L0, L0f, 'sc.card.l0', 1.2,
        q.tier === 'ultra' || (this.street && q.tier !== 'low'), 'broad', TREE_WARP),
      // Mid-distance cards. "An even wall of identical hexagonally-faceted
      // canopy lumps" describes the 80–205 m band exactly, and the reason it
      // looks like that is that LOD1 was solid shells only — every alpha card in
      // the file switched off at 80 m, so the silhouette against the sky went
      // from a broken leafy edge to a hard-edged ball in one hand-off.
      //
      // STREET VENUE: the LOD1 cards are also the crown's only caster beyond
      // the near cascade — LOD0 cards are capped to `castMaxCascadeR = 34` in
      // placeAll, so without a depth twin here every palm further than ~25 m
      // of view depth loses its crown shadow entirely (the noon avenue). The
      // twin's fade is opened to start at zero alongside the other LOD1 depth
      // materials below, so it carries the crown from the camera out to the
      // caster band limit exactly as canopy shells already do.
      cardL1: cardMat(L0, L0f, L1, L1f, 'sc.card.l1', 1.2,
        this.street && q.tier !== 'low', 'broad', TREE_WARP),
      coniferCardL1: cardMat(L0, L0f, L1, L1f, 'sc.conifercard.l1', 1.2, false, 'conifer', TREE_WARP),
      // Conifers draw from a stock set that contains no autumn colour, and take a
      // much weaker dryness response — a pine does not go tan in August either.
      // That used to cost them their own PROGRAM; it is now two uniform weights,
      // so they share the broadleaf program and differ only in values.
      // A conifer whorl is a smooth cone, so it is the surface in the file that
      // benefits most from the mottle — and needles are a finer feature than
      // leaves, hence the raised frequency. Pulled from 1.15/1.7 to 0.95/1.4:
      // at full strength with the 0.55 normal perturbation the pattern read as
      // a knitted-fabric weave on the near cones in 09-roadside-detail. The
      // extra needle cards now carry the surface break-up, so the mottle can
      // sit back to a shading suggestion instead of doing the whole job.
      coniferL0: canopyMat(-2, -1, L0, L0f, 'sc.conifer.l0', 1, 0.85, true, [0.12, 0.05, 0.20], 'conifer', TREE_WARP, 0.95, 1.4),
      coniferL1: canopyMat(L0, L0f, L1, L1f, 'sc.conifer.l1', 1, 0.85, q.tier !== 'low', [0.12, 0.05, 0.20], 'conifer', TREE_WARP, 0.8, 0.7),
      coniferCardL0: cardMat(-2, -1, L0, L0f, 'sc.conifercard.l0', 1.2, q.tier === 'ultra', 'conifer', TREE_WARP),
      billboard: this.make(
        new THREE.MeshStandardMaterial({
          map: billboard.texture, alphaTest: 0.33, vertexColors: true,
          roughness: 0.9, metalness: 0, side: THREE.DoubleSide, transparent: false,
          // NO alphaToCoverage. See ALPHA_TO_COVERAGE_IS_NOT_A_NO_OP — this
          // material was the worst affected of the two, because a billboard is
          // minified 15x at its own fade-in distance.
        }),
        {
          family: 'card', fadeIn0: L1, fadeIn1: L1f, fadeOut0: L2, fadeOut1: L2f,
          windMul: 0.45, translucency: 0.9, flattenUp: 0.3, flattenView: 0.22,
          shrink: false, dry: [0.32, 0.12, 0.40], leafVariant: true,
          // Same warp as the near LODs so a tree does not change proportion as
          // it crosses the 205 m hand-off.
          warp: TREE_WARP,
        },
        false,
        'sc.billboard',
      ),
      // Conifer billboards had no material of their own, so every distant pine
      // drew from the BROADLEAF colour stocks — meaning one pine in ~8 on the
      // horizon landed on the rust/autumn stock that scConiferVar exists to
      // forbid, and flipped green→orange at the 205 m hand-off. Same family,
      // same program, same fade; only the stock weights differ, and the batch
      // per species already exists, so this costs zero extra draw calls.
      billboardC: this.make(
        new THREE.MeshStandardMaterial({
          map: billboard.texture, alphaTest: 0.33, vertexColors: true,
          roughness: 0.9, metalness: 0, side: THREE.DoubleSide, transparent: false,
          // NO alphaToCoverage — see ALPHA_TO_COVERAGE_IS_NOT_A_NO_OP.
        }),
        {
          family: 'card', fadeIn0: L1, fadeIn1: L1f, fadeOut0: L2, fadeOut1: L2f,
          windMul: 0.45, translucency: 0.9, flattenUp: 0.3, flattenView: 0.22,
          shrink: false, dry: [0.12, 0.05, 0.20], coniferVariant: true,
          warp: TREE_WARP,
        },
        false,
        'sc.billboard.conifer',
      ),
      // Shrubs get a much gentler dryness response and their own colour stocks:
      // the old shared canopy vector drove every bush in a frame to the same tan.
      // A 1.2 m shrub is a fine-leaved mass, so it wants roughly 3× the mottle
      // frequency of a 12 m crown to land at the same apparent leaf size.
      bush: canopyMat(
        -2, -1, 100 * tierScale, 126 * tierScale, 'sc.bush', 2.4, 1.3,
        q.tier !== 'low', [0.24, 0.10, 0.32], 'broad', 0.10, 1.05, 3.4,
      ),
      // Fern fade pulled from 66–84 m to 52–66 m: this is the reclaim that
      // pays for the new open-ground skirt shrubs. A 0.8 m fern at 70 m is
      // ~18 px of alpha-tested stipple under a tree where it is usually
      // occluded anyway; the cut removes ~38 % of visible fern instances
      // ((66/84)² = 0.62) and their double-sided discard-heavy fill.
      fern: cardMat(-2, -1, 52 * tierScale, 66 * tierScale, 'sc.fern', 3.1, false, 'none', 0),
      // Roadside stalks are the driest thing in the biome — they stand on graded
      // hardcore in full sun, so they keep a dryness bias.
      //
      // But the *swing* is halved from [0.62, 0.12, 0.74] / +0.34. Measured on
      // 10-hud-race, the tufts on the cutting bank average (55,54,50) against
      // (67,74,81) for the bare ground 30 cm away: a red-to-blue ratio of 1.24
      // against 0.82, which is the "warm ochre grass sitting on cool blue-grey
      // ground with no shared albedo family, so the layer reads composited on"
      // finding, stated numerically. Note the fix is to the *chroma* only — the
      // opposite case is pass 02's "desaturated blue-green where golden-hour
      // hillside grass should be warm ochre", so the median must stay on the warm
      // side of neutral, and it does: dryBias 0.20 keeps the median dry.
      //
      // The fade also pulls in hard, from 58–74 m to 34–46 m. This is how the new
      // sward ring is PAID FOR rather than added: the weed layer is 80 tris per
      // instance with a 1 350-instance cap, and at 80 m of tile range roughly
      // 1 350 × 80 = 108 k tris were being drawn, most of them in the 35–75 m band
      // where a 0.56 m dry stalk is two pixels of stipple noise. That band is
      // exactly where 10-hud-race shows them as "individually distinguishable
      // identical tufts ... like hair implants on a bald scalp", and it is exactly
      // the band the sward now covers properly. Cutting the range to 52 m scales
      // the visible area by (52/80)² = 0.42 → ~46 k tris, reclaiming ~62 k against
      // the sward's ~40 k. Net triangle count goes DOWN.
      //
      // `shrink` is on. The weeds are the CLOSEST layer in the file that fades
      // out with no successor LOD to hand over to — 34 m, where a 0.56 m stalk is
      // 42 px — so a pure stipple dissolve there is the one remaining place a
      // driver could read "that thing vanished". Sinking as it fades, exactly as
      // the meadow grass already does, turns it into a stand getting shorter with
      // distance instead. It is a uniform, so it costs nothing.
      weed: tuftMat(34 * tierScale, 46 * tierScale, 'sc.weed', 4.4, true, [0.34, 0.10, 0.40], 0.20),
      // Fade later and lean harder on `shrink`: the stipple discard is the one
      // thing in this file that produces screen-space noise, and the shorter
      // blades now sink out of sight before it has to work hard.
      //
      // The dryness bias keeps the median on the warm side — pass 02's complaint
      // was "desaturated blue-green where dry hillside grass at golden hour
      // should be warm ochre-to-olive" — but the chroma *swing* is halved from
      // [0.58, 0.11, 0.70], for the same reason as the weeds above: the sward has
      // to belong to the same albedo family as the ground it grows out of.
      // The fade-out MUST end at `G_FINE_R`, because that is the radius the ring
      // guarantees to have seeded. It used to end at 20.79 m against a ring that
      // could only honour 18.44 m, so tufts still at 63 % coverage were being
      // recycled in view. See the block above `G_FINE_CELL`.
      grass: tuftMat(
        G_FINE_R * 0.80,
        G_FINE_R,
        'sc.grass', 6.5, true, [0.32, 0.10, 0.38], 0.16,
      ),
      // Mid-distance sward. Fades IN over 11–17 m so it overlaps the fine ring
      // rather than handing over on a ring-shaped seam, and out at ~84–100 m.
      sward: this.make(
        new THREE.MeshStandardMaterial({
          color: 0xffffff, vertexColors: true, roughness: 0.84, metalness: 0,
          side: THREE.DoubleSide,
        }),
        {
          family: 'tuft',
          fadeIn0: 11, fadeIn1: 17,
          // Same rule as the fine ring: the far end is the radius the sward ring
          // guarantees. The reach is unchanged at ~100 m; what changed is that
          // the ring now actually seeds the diagonals out to it.
          fadeOut0: G_SWARD_R * 0.83,
          fadeOut1: G_SWARD_R,
          // Calmer than the fine grass (6.5): a 40 m clump thrashing at the same
          // amplitude as one at 3 m reads as screen-space noise, not as wind.
          windMul: 4.0, translucency: 1.1, flattenUp: 0.78, flattenView: 0.28,
          shrink: true, dry: [0.30, 0.10, 0.36], dryBias: 0.14,
        },
        false,
        'sc.sward',
      ),
      rock: this.make(
        new THREE.MeshStandardMaterial({
          map: rock.map ?? null,
          normalMap: rock.normalMap ?? null,
          aoMap: rock.ormMap ?? null,
          roughnessMap: rock.ormMap ?? null,
          metalnessMap: rock.ormMap ?? null,
          roughness: 1, metalness: 1, vertexColors: true,
          normalScale: new THREE.Vector2(0.9, 0.9),
        }),
        {
          family: 'solid', fadeIn0: -2, fadeIn1: -1,
          fadeOut0: 265 * tierScale, fadeOut1: 320 * tierScale,
          windMul: 0, translucency: 0, flattenUp: 0, flattenView: 0,
          shrink: false, dry: [0.1, 0.04, 0.14],
        },
        true,
        'sc.rock',
      ),
      trees: [],
      rocks: [],
      bushes: [],
      fernGeo: null,
      weedGeo: null,
      grassGeo: null,
      swardGeo: null,
      foliageCells: folCells,
      billboardCells: bbCells,
    };

    // ─── SHADOW SOURCE: LOD0 IN THE NEAR CASCADE, LOD1 EVERYWHERE ELSE ─────
    //
    // Every casting mesh used to be submitted in full to every cascade, so a
    // 792-triangle LOD0 crown was rasterised three times into three shadow maps
    // — including the 320 m one, where it lands on 0.3 m texels and is
    // indistinguishable from a blob.
    //
    // The colour LODs already encode exactly the right answer, so the depth
    // twins are re-pointed: LOD0's caster set is restricted to the near cascade
    // (`castMaxCascadeR`, in `placeAll`), and the LOD1 depth materials get their
    // fade band OPENED to start at zero so they can carry the shadow from the
    // camera out to the caster band limit. A tree therefore casts its
    // full-detail crown into the 0–28 m cascade — the only one whose 2 cm texels
    // could resolve the difference — and its 126-triangle crown into the rest.
    //
    // Cost: beyond ~28 m a canopy's shadow edge is cut by 6x fewer triangles.
    // Against a far-cascade texel of 0.32 m and a 5x5 PCF kernel that is below
    // the filter width.
    //
    // Only the NEAR end of the fade moves. The far end stays exactly where the
    // LOD1 colour material's does, so the distance at which a tree stops casting
    // is unchanged from before this pass — no shadow disappears from any frame,
    // it is only drawn from a cheaper mesh.
    // cardL1's twin only exists on the street venue (see its construction); the
    // null-guard in the loop makes it a no-op everywhere else.
    const l1Depths = [a.barkL1.depthU, a.canopyL1.depthU, a.coniferL1.depthU, a.cardL1.depthU];
    for (let i = 0; i < l1Depths.length; i++) {
      const du = l1Depths[i];
      if (du) du.uScFade.value.set(-2, -1, L1, L1f);
    }
    // Smallest caster band that still contains the whole LOD1 fade, so the band
    // cut never bites before the shader fade has finished.
    this.treeCastBand = SC_NBANDS - 1;
    while (this.treeCastBand > 0 && scBandSafe(this.treeCastBand - 1) >= L1f) this.treeCastBand--;

    // ─── THE SAME RULE FOR THE TWO BANDED CASTERS, WHICH DID NOT HAVE IT ──────
    //
    // Trees get the band cut placed beyond their fade above. Bushes and rocks did
    // not: their caster bands were set to 0 and 2 for a real and correct reason
    // (a 1.2 m shrub's shadow is unreadable past the first cascade; a boulder at
    // 260 m casts eight texels), but the band cut then landed at 106 m and 270 m
    // while their colour fades ran to 126 m and 320 m. In that overlap the object
    // is fully drawn and its shadow is simply gone, and a shrub whose contact
    // shadow disappears reads as the shrub changing — the user's complaint,
    // arriving through the shadow buffer instead of the colour buffer.
    //
    // The budget is NOT given back. Instead the shadow is FADED OUT before the
    // cut, by giving the depth twin its own, earlier band: the caster dissolves
    // through the same stipple over a 24 m / 34 m window and is already gone when
    // the tile-level cut fires. That is strictly cheaper than the cut alone
    // (faded instances collapse to zero-area points in the shadow pass, so the
    // bush caster set now ends at 100 m rather than 126 m and the rock caster set
    // at 259 m rather than 320 m) and there is no frame in which a shadow
    // vanishes.
    const bushCastEnd = scBandSafe(SC_BUSH_CAST_BAND) * 0.94;
    const rockCastEnd = scBandSafe(SC_ROCK_CAST_BAND) * 0.96;
    if (a.bush.depthU) a.bush.depthU.uScFade.value.set(-2, -1, bushCastEnd - 24, bushCastEnd);
    if (a.rock.depthU) a.rock.depthU.uScFade.value.set(-2, -1, rockCastEnd - 34, rockCastEnd);

    // 7×5 was showing a visibly heptagonal silhouette on the hero tree at 12 m,
    // and 9×6 was still being called out as "visible hexagonal facets" at 6 m in
    // the drift frame. 11×7 (96 verts, 154 tris) plus the second displacement
    // octave in addShell finally kills the polygon read at contact range; the
    // far LODs stay coarse. Rocks keep the coarse template on purpose — crisp
    // faceting is what makes 84 triangles read as stone — and shrubs are small
    // enough on screen that displacement does the work instead.
    const tplHi = sphereTemplate(11, 7);
    const tplMid = sphereTemplate(7, 5);
    // 5×3 is 24 vertices — a faceted ball, and at 80–205 m that is most of the
    // hillside in the car-detail frame. 7×4 (40 verts) plus the raised
    // displacement in the LOD1 branch of addShell costs 16 vertices per shell.
    const tplLo = sphereTemplate(7, 4);

    for (let i = 0; i < SPECIES.length; i++) {
      const sp = SPECIES[i];
      a.trees.push({
        lod0: this.buildTree(sp, i, 0, tplHi, tplLo, a.foliageCells),
        lod1: this.buildTree(sp, i, 1, tplHi, tplLo, a.foliageCells),
        billboard: this.buildBillboard(sp, a.billboardCells),
      });
    }
    for (let i = 0; i < 3; i++) a.rocks.push(this.buildRock(i, tplMid));
    for (let i = 0; i < 3; i++) a.bushes.push(this.buildBush(i, tplMid));
    a.fernGeo = this.buildFern(a.foliageCells);

    // Roadside dry-stalk layer: taller and much sparser than the meadow grass,
    // and 26 mm wide rather than 52 — at 52 mm each "blade" was a 5 cm ribbon,
    // which is the flat-mat read the review put on the whole scatter. It is also
    // deliberately taller than the verge ribbon the road hangs off its shoulder,
    // so it clears it and reads as growing beside the tarmac.
    a.weedGeo = this.track(
      buildTuft({
        blades: 10, radius: 0.30, height: 0.56, heightVar: 0.95, width: 0.026,
        curve: 0.44, segs: 4,
        // Blue lifted from 0.066 to 0.094. The dry-stalk tip was a 3.2:1
        // red-to-blue albedo against a terrain whose verge measures 0.82:1 in
        // 10-hud-race, and that gap is half of why the layer reads as composited
        // onto the ground rather than growing out of it. Still clearly straw.
        root: [0.040, 0.038, 0.020], tip: [0.204, 0.178, 0.094],
        upBlend: 0.48, windScale: 0.11, seed: 771,
      }).toGeometry(false),
    );

    if (this.ctx.quality.grassDensity > 0) {
      // A tussock, not a mat.
      //
      // Two reviewers described this from the same frame in opposite terms —
      // "flat noisy carpet, no individual blades" and "stiff perfectly vertical
      // uniform-height needles" — and both reads come from one cause: 34 mm
      // blades at a near-constant 0.2 m standing at a near-constant density, so
      // the tuft never resolves as blades and never resolves as ground either.
      //
      //  · 17 mm wide with a stronger taper — a blade, not a ribbon;
      //  · 0.44 m of curve on a 0.26 m blade, so every blade arcs over and the
      //    silhouette is a dome rather than a comb;
      //  · heightVar 1.0, so blades inside ONE tuft span 0.13–0.39 m;
      //  · 13 blades over a 0.28 m radius: a real clump with a dense middle.
      // `seedGrassSlot` then distributes three discrete height classes over a
      // low-frequency mask, which is what turns this from a lawn into a meadow.
      //
      // The palette stays inside the terrain's own grass albedo (genGrass:
      // 4–9 % lush, 13–16 % sun-bleached) but is rotated warm — r ≈ g at the tip
      // instead of g ≫ r — so it sits on dry hillside ochre instead of floating
      // over it as a green haze.
      a.grassGeo = this.track(
        buildTuft({
          blades: 13, radius: 0.28, height: 0.26, heightVar: 1.0, width: 0.017,
          curve: 0.44, segs: 4,
          root: [0.030, 0.031, 0.016], tip: [0.138, 0.144, 0.072],
          upBlend: 0.62, windScale: 0.06, seed: 313,
        }).toGeometry(false),
      );

      // Mid-distance sward clump. Deliberately NOT the fine tuft at a larger
      // scale: at 40 m a 17 mm blade is a third of a pixel wide and disappears
      // into stipple noise, so this trades blade count for blade width (55 mm),
      // drops a segment, and arcs harder so the clump reads as a soft dome of
      // cover rather than as individual grass. 9 blades × 3 segs = 72 verts.
      a.swardGeo = this.track(
        buildTuft({
          blades: 9, radius: 0.86, height: 0.40, heightVar: 0.85, width: 0.055,
          curve: 0.62, segs: 3,
          root: [0.028, 0.029, 0.016], tip: [0.126, 0.130, 0.070],
          upBlend: 0.74, windScale: 0.05, seed: 907,
        }).toGeometry(false),
      );
    }
    return a;
  }

  private track<T extends THREE.BufferGeometry>(g: T): T {
    this.geos.push(g);
    return g;
  }

  // ──────────────────────────────────────────────────────────── tree meshes

  private buildTree(
    sp: SpeciesDef, index: number, lod: 0 | 1,
    tplHi: SphereTpl, tplLo: SphereTpl, atlasCells: number,
  ): TreeGeo {
    const rnd = rngFrom(index * 977 + 13);
    const barkM = new Mesher();
    const folM = new Mesher();
    const cardM = new Mesher();
    const h = sp.height;
    const radial = lod === 0 ? 8 : 5;
    const rings = lod === 0 ? 10 : 6;
    const tpl = lod === 0 ? tplHi : tplLo;

    // Trunk height fraction below the canopy varies enormously by silhouette:
    // a scrub oak forks at knee height, a pine keeps a bare bole for a third of
    // its length.
    const trunkFrac =
      sp.form === 'scrub' ? 0.36
      : sp.form === 'slim' ? 0.58
      : sp.form === 'conifer' ? 1
      : sp.form === 'palm' ? 0.88   // bare bole almost to the crown
      : 0.46;
    const trunkH = h * trunkFrac;
    // A palm bole carries a single graceful sweep rather than a broadleaf's
    // slight wander, so its lean draw is amplified.
    const leanMul = sp.form === 'palm' ? 1.5 : 1;
    const leanA = (rnd() - 0.5) * 0.16 * leanMul;
    const leanB = (rnd() - 0.5) * 0.14 * leanMul;

    const spine: number[] = [];
    const radii: number[] = [];
    // Three extra rings around and below the anchor. A trunk that stops dead at
    // the terrain cuts it on a hard line — which is exactly what the review saw
    // — whereas a buttressed bole that keeps widening as it goes under the
    // surface reads as rooted. Two of the three are buried; `placeTrees` sinks
    // the instance by BURY to match. Deliberately independent of trunk height,
    // because a 19 m pine's rings are 2 m apart and would miss the flare
    // entirely if it were parameterised on `t`.
    const BURY = 0.22;
    // A palm has no buttress: the base is a compact fibrous boss barely wider
    // than the bole, so its flare factors are roughly half the broadleaf ones.
    const palm = sp.form === 'palm';
    const rootR = sp.trunkR * (palm ? 1.9 : sp.form === 'dead' ? 2.4 : 3.0);
    spine.push(0, -BURY - 0.30, 0); radii.push(rootR);
    spine.push(0, -BURY + 0.16, 0); radii.push(sp.trunkR * (palm ? 1.55 : 2.35));
    spine.push(0, BURY + 0.02, 0); radii.push(sp.trunkR * (palm ? 1.35 : 1.95));
    const baseRings = 3;
    const boleTop = Math.max(trunkH, 1.4);
    for (let i = 0; i < rings; i++) {
      const t = i / (rings - 1);
      const y = 0.62 + (boleTop - 0.62) * t * (sp.form === 'conifer' ? 1 : 1.04);
      // Two bends of different frequency: real trunks are not arcs.
      const x = leanA * h * (t * t * 0.9 + Math.sin(t * 3.1) * 0.12);
      const z = leanB * h * (t * t * 0.8 + Math.sin(t * 2.3 + 1.1) * 0.1);
      spine.push(x, y, z);
      // Palm boles do not taper like timber: near-constant diameter with a
      // slight narrowing where the newest growth is, at the crown.
      const taper = palm ? 0.98 - t * 0.14 : Math.pow(1 - t * 0.96, 0.85) * 0.86 + 0.14;
      // Flare envelope stretched from 1.5 to 1.0 decay per metre and deepened.
      // The review asked for ~35 % of widening over the bottom 0.8 m: the bole
      // is 1.95 r at the ground line (y = BURY) and 1 + 0.95·e^-0.8 = 1.43 r at
      // 0.8 m above it, so it sheds 36 % over exactly that span, and the ratio
      // is independent of species because it is all in units of trunkR.
      const flare = 1 + (palm ? 0.32 : 0.95) * Math.exp(-(y - BURY) * (palm ? 1.4 : 1.0));
      radii.push(sp.trunkR * taper * flare);
    }
    const totRings = baseRings + rings;
    // Parametric position of the first above-ground ring, so the wind and shade
    // ramps below stay correct however many base rings there are.
    const tGround = baseRings / (totRings - 1);
    const barkWind = (t: number) =>
      Math.pow(clamp((t - tGround) / (1 - tGround), 0, 1), 2.3) * 0.3 * (h / 10);
    addTube(
      barkM, spine, radii, radial,
      // Contact darkening over the first ~1 m of bole. There is no cast shadow
      // doing this job right now, so the geometry has to carry the occlusion
      // itself or every trunk floats on the terrain.
      (t) => 0.34 + 0.66 * Math.min(1, Math.max(0, t - (tGround - 0.05)) * 5),
      // Palms cap the bole: the crown is a ring of cards, not a solid, so an
      // open tube top would show its interior from any raised camera.
      sp.bark, (t) => barkWind(t), this.barkTile, sp.form === 'dead' || palm,
    );

    // ── root spurs ───────────────────────────────────────────────────────
    // "A post pushed into a carpet, not a tree growing out of soil." A cone of
    // revolution never reads as rooted however hard you flare it, because roots
    // are *radial and discrete* — the eye is looking for the buttress ridges
    // between them. Five short tapered tubes leaving the bole at the ground line
    // and diving under the surface give exactly that, for 5 × 3 × (4+1) = 75
    // vertices on the LOD0 mesh and nothing at all on LOD1 or the billboard.
    if (lod === 0 && !palm) {   // palms have no radial buttress roots
      const spurs = sp.form === 'scrub' ? 4 : 5;
      const spurA0 = rnd() * TAU;
      for (let s = 0; s < spurs; s++) {
        const sa = spurA0 + (s / spurs) * TAU + (rnd() - 0.5) * 0.55;
        const sdx = Math.cos(sa), sdz = Math.sin(sa);
        // Has to out-reach the flared bole (1.95 r at the ground line) by enough
        // to actually show, or the spurs sit inside the trunk and do nothing.
        const reach = sp.trunkR * (3.3 + rnd() * 2.2);
        const sSpine: number[] = [];
        const sRad: number[] = [];
        const segs = 3;
        for (let i = 0; i < segs; i++) {
          const t = i / (segs - 1);
          // NB object-space y = BURY is the terrain surface (placeTrees sinks the
          // instance by exactly that), so a spur leaves the bole 10 cm *above*
          // BURY and dives well below it. The outer end is buried, so no root
          // ever shows a cut face whatever the ground does.
          sSpine.push(
            sdx * reach * t,
            BURY + 0.10 - t * t * (0.30 + reach * 0.28),
            sdz * reach * t,
          );
          sRad.push(sp.trunkR * (0.62 - t * 0.44) + 0.02);
        }
        addTube(
          barkM, sSpine, sRad, 4,
          // Dark: the underside of a root buttress never sees the sky.
          (t) => 0.26 + 0.16 * (1 - t),
          sp.bark, () => 0, this.barkTile, false,
        );
      }
    }

    // Branch stubs. Cheap, but they are what stops a trunk from reading as a
    // pipe with a ball on top, and they catch the sun at golden hour. On a live
    // tree they must start high enough to sit *inside* the crown — the previous
    // range put half of them below the canopy, where they read as bare black
    // sticks hanging off an otherwise leafy tree.
    //
    // CONIFERS GET NONE. The 0.66–0.98 height range that tucks a stub inside a
    // broadleaf crown does the exact opposite on a conifer: trunkFrac is 1, so
    // the stubs sprout where the cone has narrowed to under 1.5 m of radius and
    // a 1.4–3.4 m bare bark tube pokes clean out of the silhouette. That is the
    // pass-09 blocker verbatim — "smooth cones with 2-4 needle-spikes
    // protruding from the tip". The whorl tiers and needle cards already do the
    // branch-read on a conifer; the stubs only ever showed as defects.
    // PALMS GET NONE either: a palm is unbranched by definition.
    const branches = lod === 0 ? (sp.form === 'dead' ? 9 : sp.form === 'conifer' || palm ? 0 : 5) : 0;
    for (let b = 0; b < branches; b++) {
      const t = sp.form === 'dead'
        ? 0.42 + (b / Math.max(1, branches - 1)) * 0.55 + (rnd() - 0.5) * 0.06
        : 0.66 + (b / Math.max(1, branches - 1)) * 0.32 + (rnd() - 0.5) * 0.05;
      const yi = clamp(Math.round(baseRings + t * (rings - 1)), baseRings, totRings - 1);
      const ox = spine[yi * 3], oy = spine[yi * 3 + 1], oz = spine[yi * 3 + 2];
      const az = rnd() * TAU;
      const up = sp.form === 'dead' ? 0.35 + rnd() * 0.6 : 0.55 + rnd() * 0.55;
      const dx = Math.cos(az), dz = Math.sin(az);
      const len = h * (sp.form === 'dead' ? 0.2 + rnd() * 0.24 : 0.09 + rnd() * 0.13);
      const bSpine: number[] = [];
      const bRad: number[] = [];
      const bRings = 4;
      for (let i = 0; i < bRings; i++) {
        const s = i / (bRings - 1);
        // Branches droop then lift: gravity plus phototropism.
        const rise = up * s - 0.28 * s * s;
        bSpine.push(ox + dx * len * s, oy + len * rise, oz + dz * len * s);
        bRad.push(radii[yi] * 0.5 * Math.pow(1 - s, 0.7) + 0.012);
      }
      addTube(
        barkM, bSpine, bRad, 4,
        (t2) => 0.6 + 0.3 * t2,
        sp.bark,
        (t2) => barkWind(clamp(t + t2 * 0.25, 0, 1)) * (1 + t2 * 1.4), this.barkTile, false,
      );
    }

    // ── foliage ──────────────────────────────────────────────────────────
    const canopyR = sp.width * 0.5;
    // Last ring of the *whole* spine, base rings included.
    const topX = spine[(totRings - 1) * 3];
    const topZ = spine[(totRings - 1) * 3 + 2];
    const qy = trunkH + (sp.form === 'conifer' ? h * 0.32 : canopyR * 0.55);
    const canopyLo = sp.form === 'conifer' ? trunkH * 0.22 : trunkH * 0.82;
    const canopyHi = sp.form === 'conifer' ? h : trunkH + canopyR * 1.5;
    // Foliage stiffness must be *continuous with the trunk's* at the same
    // height, or the lowest branches visibly shear away from the bole. Same
    // shape as barkWind, biased so the ratio grows from ~2× at the canopy base
    // to ~3× at the tip: branches really do flex much more than the trunk.
    const folWind = (y: number) => {
      const hf = clamp(y / h, 0, 1);
      return (Math.pow(hf, 2) * 0.3 + Math.pow(hf, 1.2) * 0.55) * (h / 10);
    };

    if (sp.form === 'conifer') {
      const nc = lod === 0 ? sp.shells : 4;
      const coneR: number[] = [];
      for (let i = 0; i < nc; i++) {
        const t = i / nc;
        // Whorl spacing is no longer uniform: real branch tiers crowd towards
        // the crown and gap out low down, and an even ladder of eight identical
        // rings is half of what made these read as machined lampshades.
        const tw = t + (rnd() - 0.5) * (0.55 / nc);
        const y = h * (0.2 + tw * 0.74);
        const seg = (h * (0.94 - 0.2)) / nc;
        const rB = canopyR * Math.pow(1 - t, 0.72) * (0.92 + rnd() * 0.30) + 0.14;
        const rT = canopyR * Math.pow(1 - (t + 1 / nc), 0.72) * 0.9 + 0.08;
        addCone(
          // LOD1 whorls go 5 → 6 segments: a pentagon cone at 80–205 m is a
          // legible polygon against the sky. +8 verts per whorl on a 4-whorl
          // mesh — covered many times over by the deleted branch stubs.
          folM, topX * t, y, topZ * t, rB, Math.max(0.07, rT), seg * 1.9,
          seg * 0.42, lod === 0 ? 10 : 6, rnd() * TAU,
          sp.leafRoot, sp.leafTip, folWind, index * 131 + i * 17 + 3,
        );
        coneR.push(topX * t, y, topZ * t, rB);
      }
      // Leader spike.
      addCone(
        folM, topX, h * 0.94, topZ, canopyR * 0.2, 0.03, h * 0.1, 0.05,
        lod === 0 ? 6 : 4, 0.3, sp.leafRoot, sp.leafTip, folWind, index * 131 + 991,
      );
      {
        // Needle sprigs on the whorl rims. A conifer shell is an opaque solid;
        // the reason the review could call these "solid green triangles with no
        // alpha foliage" is that broadleaves got 16 alpha cards each and
        // conifers got none. Atlas species 2 is the needle sprig, row-stepped
        // for shade variation exactly as the broadleaf cards are.
        const cardTintC = clamp(leafLum(sp.leafTip) / ATLAS_LEAF_LUM, 0.25, 1.2);
        // More, smaller cards — see the note on card size in the broadleaf branch
        // below. The needle sprig in atlas cell 2 is 46 short strokes on a shoot,
        // and at the old 0.52–0.82 × whorl-radius size each stroke came out 40 cm
        // long in world space, which is the "coarse regular dash lattice at wildly
        // wrong scale, reads as printed dots rather than foliage" on the big
        // conifer in 04.
        // 26 → 36 at LOD0 (14 at LOD1): with the tip-spike branch stubs deleted
        // (see the `branches` note — that removal pays for these several times
        // over in triangles) the cards are the only thing breaking the cone,
        // and 26 left whole stretches of rim bare, which is the "smooth cones"
        // half of the pass-09 roadside blocker. Size mean rises 0.40 → 0.46 of
        // the whorl radius — still well under the 0.52+ range the printed-dots
        // note above warns about.
        const nCards = lod === 0 ? 36 : 14;
        for (let i = 0; i < nCards; i++) {
          const c = (i % nc) * 4;
          const bx = coneR[c], by = coneR[c + 1], bz = coneR[c + 2], br = coneR[c + 3];
          const ca = rnd() * TAU;
          const dx = Math.cos(ca), dz = Math.sin(ca);
          // Just outside the rim, spread from a touch above it to well below:
          // most sprigs hang off the underside of a branch tier, but a few
          // riding the top edge are what stop the stacked-lampshade outline
          // from reading as a ruled straight line between whorls.
          const px = bx + dx * br * (0.82 + rnd() * 0.26);
          const pz = bz + dz * br * (0.82 + rnd() * 0.26);
          const py = by - br * (rnd() * 0.40 - 0.10);
          const uvc = atlasCell(2 + (i % 4) * atlasCells, atlasCells, 0.03);
          addCard(
            cardM, px, py, pz, br * (lod === 0 ? 0.34 + rnd() * 0.24 : 0.58 + rnd() * 0.28),
            dz * 0.5 + (rnd() - 0.5) * 0.5, 0.55 + rnd() * 0.5, -dx * 0.5 + (rnd() - 0.5) * 0.5,
            rnd() * TAU,
            uvc.u0, uvc.v0, uvc.du, uvc.dv,
            dx * 0.55, 0.55, dz * 0.55,
            cardTintC * 0.98, cardTintC, cardTintC * 1.02,
            folWind(py) * 1.3,
          );
        }
      }
    } else if (palm) {
      // ── palm crown: a rosette of arching frond cards ─────────────────────
      // Modelled directly on `buildFern`'s parabolic frond loop — the atlas
      // cell it uses (species 3, compound leaflets up a rachis) IS a pinnate
      // palm frond, and its two-overlapping-cards-per-frond construction is
      // exactly what a frond needs at this scale. Scaled to the canopy and
      // sprung from the bole top instead of the ground.
      //
      // Cards ride the shared broad-stock card materials (cardL0/cardL1), so
      // the species adds no program and no material; wind weight is continuous
      // with the trunk's at crown height (the folWind rule), and the fronds —
      // long soft levers off a rigid bole — take an extra multiplier on top.
      const crownY = boleTop;
      const cardTintP = clamp(leafLum(sp.leafTip) / ATLAS_LEAF_LUM, 0.25, 1.2);
      // 12 live fronds at LOD0, 8 at LOD1 — the LOD1 fronds are larger so the
      // crown silhouette holds to the billboard hand-off. Raised from 9/6:
      // pass-02 frames (07, 08) showed the crowns reading as sparse crosses,
      // with clear sky visible between fronds at any elevated angle. Cost is
      // +6/+4 cards per palm and palms only exist on the street venue.
      const fronds = lod === 0 ? 12 : 8;
      for (let i = 0; i < fronds; i++) {
        const fa = (i / fronds) * TAU + rnd() * 0.7;
        const fdx = Math.cos(fa), fdz = Math.sin(fa);
        const len = canopyR * (0.90 + rnd() * 0.38) * (lod === 0 ? 1 : 1.15);
        // Row-stepped shade variants of the same leaflet shape, exactly as the
        // broadleaf cards and the fern do.
        const uvc = atlasCell(3 + (i % 4) * atlasCells, atlasCells, 0.03);
        const u0 = uvc.u0, v0 = uvc.v0, du = uvc.du, dv = uvc.dv;
        const droop = 0.62 + rnd() * 0.34;
        // Two overlapping cards per frond along a parabolic axis: rises off
        // the crown, arcs over, tip sags below the spring point.
        for (let s2 = 0; s2 < 2; s2++) {
          const t = 0.34 + s2 * 0.44;
          const px = topX + fdx * len * t;
          const pz = topZ + fdz * len * t;
          const py = crownY + len * (0.80 * t - droop * t * t) + 0.12;
          const size = len * (0.88 - s2 * 0.20);
          addCard(
            cardM, px, py, pz, size,
            // Card "up" tips outward with t so the leaflets rake along the
            // frond's own arc rather than all standing vertically.
            fdx * (0.35 + t * 0.75) + (rnd() - 0.5) * 0.3,
            1 - t * 0.55,
            fdz * (0.35 + t * 0.75) + (rnd() - 0.5) * 0.3,
            rnd() * 0.6,
            u0, v0, du, dv,
            fdx * 0.45, 0.8, fdz * 0.45,
            // Greener than the near-neutral (1.02, 1.00, 0.94) it shipped
            // with: with the dryness hue composed in, that neutral came out
            // washed mint in the 17.6 h frames — the "washed-out frond
            // albedo" finding. A real canariensis frond is a saturated
            // mid-green; pulling red and especially blue down against the
            // green channel restores the chroma without moving the value.
            cardTintP * 0.90, cardTintP * 1.02, cardTintP * 0.72,
            // 2.0–2.9× the trunk weight (was 1.25–1.8×): a palm frond is a
            // long soft lever on a rigid bole and it visibly THRASHES in any
            // real breeze — at the old weight the crown moved less than a
            // broadleaf canopy and the whole tree read as frozen. The critic
            // finding was "palm clusters stand rigid in a storm"; this is
            // the palm half of the fix (the storm half scales uWindAmp with
            // rain in update()).
            folWind(py) * (2.0 + t * 0.9),
          );
        }
      }
      // ── top-fill: the crown seen from ABOVE ──────────────────────────
      // Every frond card stands roughly on edge to an elevated camera, so in
      // the vista/drone frames (07) the crown read as a bare asterisk of card
      // edges around an empty centre. Two near-horizontal cards laid across
      // the crown centre — both LODs, slightly domed and rolled 90° apart —
      // give the rosette a filled core from any downward angle while staying
      // edge-on (invisible) from the chase camera, where the arched fronds
      // already carry the silhouette.
      for (let i = 0; i < 2; i++) {
        const ta = rnd() * TAU;
        const tuvc = atlasCell(3 + (i % 4) * atlasCells, atlasCells, 0.03);
        addCard(
          cardM,
          topX + (rnd() - 0.5) * 0.4, crownY + canopyR * 0.30 + i * 0.22, topZ + (rnd() - 0.5) * 0.4,
          canopyR * (1.55 + rnd() * 0.25),
          // Axis a touch off vertical so the two cards never z-fight and the
          // fill catches a little directional light instead of shading flat.
          Math.cos(ta) * 0.18, 1, Math.sin(ta) * 0.18,
          i * (TAU * 0.25) + rnd() * 0.5,
          tuvc.u0, tuvc.v0, tuvc.du, tuvc.dv,
          0, 1, 0,
          cardTintP * 0.90, cardTintP * 1.02, cardTintP * 0.72,
          folWind(crownY) * 1.6,
        );
      }
      // Dead-frond skirt under the crown, LOD0 only: the hanging thatch of
      // browned fronds is half of what says "Phoenix canariensis" rather than
      // "green lollipop", and it hides the card/bole junction from below.
      if (lod === 0) {
        for (let i = 0; i < 4; i++) {
          const fa = (i / 4) * TAU + rnd() * 0.9;
          const fdx = Math.cos(fa), fdz = Math.sin(fa);
          const len = canopyR * (0.42 + rnd() * 0.22);
          const uvc = atlasCell(3 + (i % 4) * atlasCells, atlasCells, 0.03);
          const dl = 0.24 + rnd() * 0.10;   // dry-thatch value, well below the canopy
          addCard(
            cardM,
            topX + fdx * len * 0.5, crownY - len * (0.55 + rnd() * 0.25), topZ + fdz * len * 0.5,
            len * 0.9,
            fdx * 0.9 + (rnd() - 0.5) * 0.3, -0.75, fdz * 0.9 + (rnd() - 0.5) * 0.3,
            rnd() * 0.6,
            uvc.u0, uvc.v0, uvc.du, uvc.dv,
            fdx * 0.6, 0.45, fdz * 0.6,
            dl * 1.30, dl * 1.02, dl * 0.55,
            // Dead thatch swings more than it used to (0.5 → 0.85×): dry
            // fronds are lighter than live ones and the skirt rustling under
            // a still-ish crown is a big part of what sells palm wind.
            folWind(crownY) * 0.85,
          );
        }
      }
    } else if (sp.form !== 'dead') {
      const nShell = lod === 0 ? sp.shells : Math.max(2, Math.round(sp.shells * 0.5));
      // Shell centre / radii, kept so the leaf cards can be anchored to the hull
      // they belong to instead of to an abstract canopy radius.
      const shC: number[] = [];
      for (let i = 0; i < nShell; i++) {
        // Shell centres on a squashed sphere around the canopy centroid.
        const ga = (i / nShell) * TAU + rnd() * 0.6;
        const gr = canopyR * (0.24 + rnd() * 0.34);
        const gy = qy + (rnd() - 0.55) * canopyR * 0.62;
        const rr = canopyR * (0.40 + rnd() * 0.24) * (lod === 0 ? 1 : 1.18);
        const ry = rr * (sp.form === 'scrub' ? 0.62 : 0.76);
        const sx = topX + Math.cos(ga) * gr;
        const sz = topZ + Math.sin(ga) * gr;
        addShell(
          // LOD1 drops both the overall displacement and (especially) the
          // high-frequency octave — on the 40-vertex template that octave is
          // aliasing, and aliasing is what "voxel blob" means (see the note on
          // `noise2` in addShell). A rounder, calmer hull at 80–205 m is
          // exactly the "rounded silhouettes" the review asked distance trees
          // to have; LOD0 keeps its full contact-range lumpiness.
          folM, tpl, sx, gy, sz, rr, ry, rr,
          rnd() * TAU, lod === 0 ? 0.46 : 0.32, lod === 0 ? 0.62 : 0.18, i * 3.7 + index,
          // Less spherising than before: at 0.62 the individual lobes keep some
          // of their own shading, which is what turns one smooth blob back into
          // "3–5 overlapping lobes". LOD1 spherises harder: at 100 m the eye
          // wants one soft mass, and per-lobe shading on a coarse hull is what
          // produced the dark facet outlines flagged in 07-dawn-vista.
          topX, qy, topZ, lod === 0 ? 0.62 : 0.78,
          sp.leafRoot, sp.leafTip, canopyLo, canopyHi, folWind,
        );
        shC.push(sx, gy, sz, rr, ry);
      }
      {
        // Leaf cards break the silhouette where it matters — against the sky.
        //
        // The review found these "floating dark shards at various depths with no
        // connection to any trunk". They were not orphaned geometry: they were
        // placed on a *nominal* canopy sphere of radius `canopyR`, which the
        // actual lobes never reach, at up to 0.43·canopyR half-size — so they
        // hung a third of a canopy width out in clear air. Each card is now
        // anchored to one specific shell at 0.80 of that shell's own radius, so
        // it can only ever poke a leafy fringe past its parent hull.
        //
        // LOD1 gets a reduced set of larger cards so the canopy edge stays broken
        // all the way out to the billboard hand-off at 205 m instead of snapping
        // to a hard-edged shell at 80 m.
        //
        // The LOD0 set is now MORE cards at LESS THAN HALF the size, and this is
        // the fix for "several trees carry a regular polka-dot speckle pattern at
        // wildly wrong scale which reads as printed dots rather than foliage"
        // (blocker, shots 04/08/09). The cards were not the wrong texture: the
        // atlas cell is a cluster of 5–9 drawn leaves each about 0.30 of the cell,
        // and at 0.44–0.68 × a 2.2–3.5 m shell radius a single *leaf* landed at
        // 33–83 cm in world space. Zoomed in on the near broadleaf in 09 that is
        // exactly what it looks like: a grid of 60 cm blobs. The review asked for
        // a leaf cluster of 10–20 cm at 5 m and this lands at 16–34 cm, which is
        // as far as the card count can be pushed inside the vertex budget.
        //
        // Cards also move out from 0.80 to 0.97 of their parent shell's radius, so
        // they fringe the hull instead of painting a pattern across the middle of
        // a face the opaque shell already covers. That was the other half of the
        // "printed" read, and it costs nothing.
        // LOD1: 10 cards at just over half the old size. Eight cards at
        // 0.58–0.88 of a shell radius were 1.5–2 m dark quads — at 100–200 m
        // each one read as a flat cubic facet stuck on the hull, which is the
        // other half of the 07-dawn-vista "voxel blob with dark facet
        // outlines" finding. Net vertex cost: +2 cards × 4 verts, nothing.
        const cards = lod === 0 ? 20 : 10;
        const cardTint = clamp(leafLum(sp.leafTip) / ATLAS_LEAF_LUM, 0.25, 1.2);
        for (let i = 0; i < cards; i++) {
          const sh = (i % nShell) * 5;
          const scx = shC[sh], scy = shC[sh + 1], scz = shC[sh + 2];
          const scr = shC[sh + 3], sry = shC[sh + 4];
          const ca = rnd() * TAU;
          const cp = Math.acos(1 - rnd() * 1.25);
          let dx = Math.sin(cp) * Math.cos(ca);
          let dy = Math.cos(cp) * 0.85 + 0.2;
          let dz = Math.sin(cp) * Math.sin(ca);
          const dl = Math.hypot(dx, dy, dz) || 1;
          dx /= dl; dy /= dl; dz /= dl;
          const px = scx + dx * scr * 0.97;
          const py = scy + dy * sry * 0.97;
          const pz = scz + dz * scr * 0.97;
          // Step by whole atlas rows: `index & 3` selects the leaf *species*, so
          // stepping the row keeps the leaf shape consistent while cycling
          // through the shade variants — the last row is the autumn set, so one
          // card in four is dry-tinted. That colour break-up inside a single
          // canopy is what stops a forest looking flat-green.
          const cell = sp.atlasCell + (i % 4) * atlasCells;
          const uvc = atlasCell(cell, atlasCells, 0.03);
          // Card plane orientation is deliberately unrelated to `d` so that from
          // any viewpoint some cards face the camera.
          const rx = rnd() - 0.5, ry = rnd() - 0.5, rz = rnd() - 0.5;
          addCard(
            cardM, px, py, pz, scr * (lod === 0 ? 0.24 + rnd() * 0.16 : 0.34 + rnd() * 0.20),
            rx, ry, rz, rnd() * TAU,
            uvc.u0, uvc.v0, uvc.du, uvc.dv,
            dx, dy * 0.7 + 0.35, dz,
            // The atlas sprig carries real leaf albedo once `srgbMap` has undone
            // the double decode, so the vertex colour only rebalances it onto
            // this species' value. Everything else comes from scTint/scLeafVar.
            cardTint * 1.03, cardTint, cardTint * 0.93,
            folWind(py) * 1.25,
          );
        }
      }
    }

    // ── ground litter ring ───────────────────────────────────────────────
    // The other half of "a post pushed into a carpet": whatever the trunk does,
    // the *intersection line* with the terrain is a clean circle, and a clean
    // circle is the giveaway. A ring of low, near-horizontal litter cards
    // scattered around the base hides that line from every direction and adds
    // the leaf drift and dead bracken that lives under a real tree.
    //
    // These ride the same LOD0 card mesh, so they cost no extra draw call on
    // broadleaves and exactly one on conifers and snags (which now have a card
    // mesh anyway for their needle sprigs).
    // No litter under palms: most stand on the paved quay, where a ring of
    // woodland leaf-drift cards reads as a defect, and the dead-frond skirt
    // already breaks the bole/ground line.
    if (lod === 0 && !palm) {
      const litter = sp.form === 'scrub' ? 7 : 9;
      const litR = Math.max(0.55, sp.trunkR * 3.6);
      for (let i = 0; i < litter; i++) {
        const la = rnd() * TAU;
        const lr = litR * (0.55 + Math.sqrt(rnd()) * 0.9);
        const lx = Math.cos(la) * lr;
        const lz = Math.sin(la) * lr;
        // Nearly flat, tipped a little so the ring is not a disc of coplanar
        // quads z-fighting each other.
        const tipx = (rnd() - 0.5) * 0.55;
        const tipz = (rnd() - 0.5) * 0.55;
        const uvc = atlasCell(3 + ((i + index) % 4) * atlasCells, atlasCells, 0.03);
        // Dead-leaf litter: brown, and darker than anything in the canopy —
        // this is the contact occlusion the missing cast shadow is not giving us.
        const lv = 0.20 + rnd() * 0.16;
        addCard(
          // y = BURY is the terrain surface in object space; sit just above it.
          cardM, lx, BURY + 0.07 + rnd() * 0.06, lz, litR * (0.45 + rnd() * 0.38),
          tipx, 1, tipz, rnd() * TAU,
          uvc.u0, uvc.v0, uvc.du, uvc.dv,
          tipx * 0.3, 0.95, tipz * 0.3,
          lv * 1.30, lv * 1.00, lv * 0.62,
          0.01,
        );
      }
    }

    return {
      bark: this.track(barkM.toGeometry(true)),
      foliage: folM.count > 0 ? this.track(folM.toGeometry(false)) : null,
      cards: cardM.count > 0 ? this.track(cardM.toGeometry(true)) : null,
      // Lobes are offset from the trunk axis, so the crown genuinely reaches
      // past canopyR; under-reporting this pops trees at the tile edge. The 1.55
      // covers scWarp's per-instance squash (TREE_WARP) and the leaf cards now
      // sitting at 0.97 of their shell radius rather than 0.80.
      radius: Math.max(canopyR * 1.55, sp.trunkR * 4),
      height: h,
    };
  }

  private buildBillboard(sp: SpeciesDef, cells: number): THREE.BufferGeometry {
    const M = new Mesher();
    const uvc = atlasCell(sp.bbCell, cells, 0.008);
    const u0 = uvc.u0, v0 = uvc.v0, du = uvc.du, dv = uvc.dv;

    const w = sp.width * 0.55;
    const h = sp.height;
    const cy = h * 0.55;
    // Same value rebalance as the leaf cards: once `srgbMap` restores the
    // atlas's authored albedo the billboard has to be pulled down onto this
    // species' leaf value, or the horizon reads brighter than the near LODs.
    const bbT = clamp(leafLum(sp.leafTip) / ATLAS_LEAF_LUM, 0.25, 1.2);
    // The atlas has no bare-tree silhouette, so a snag borrows the broadleaf one
    // and is pushed dark and brown; at >165 m that reads as a dead tree.
    const tr = sp.form === 'dead' ? 0.34 : bbT;
    const tg = sp.form === 'dead' ? 0.29 : bbT;
    const tb = sp.form === 'dead' ? 0.23 : bbT * 0.94;
    const wind = (y: number) => Math.pow(clamp(y / h, 0, 1), 1.8) * 0.55 * (h / 10);

    // Two crossed quads. Normals are spherical about the quad centre so the
    // billboard shades like a round mass rather than like a flat plane flipping
    // between fully lit and fully dark as the car goes past.
    for (let plane = 0; plane < 2; plane++) {
      const ax = plane === 0 ? 1 : 0;
      const az = plane === 0 ? 0 : 1;
      const base = M.count;
      for (let k = 0; k < 4; k++) {
        const sx = k === 0 || k === 3 ? -1 : 1;
        const sy = k < 2 ? 0 : 1;
        const px = ax * sx * w;
        const pz = az * sx * w;
        const py = h * sy;
        let nx = px, ny = (py - cy) * 0.55 + h * 0.16, nz = pz;
        const nl = Math.hypot(nx, ny, nz) || 1;
        M.v(
          px, py, pz, nx / nl, ny / nl, nz / nl,
          k === 0 || k === 3 ? u0 : u0 + du,
          // Ground vertices take the low-v edge: that is where the atlas draws
          // the trunk base.
          sy === 0 ? v0 : v0 + dv,
          tr, tg, tb, wind(py),
        );
      }
      M.quad(base, base + 1, base + 2, base + 3);
    }
    // Palm only: a third, HORIZONTAL quad across the crown. The two crossed
    // planes vanish from an elevated camera (the 07/08 "shattered green
    // cross-shapes floating over the hill" finding is exactly a crossed-quad
    // billboard seen from above), and palms line the harbour where every
    // vista camera looks DOWN on them. The quad samples only the crown band
    // of the cell (upper 45 %) so no trunk texels get laid flat, and it is
    // gated on the palm form, which exists on the street venue alone — the
    // incumbent circuits' billboards are byte-identical.
    if (sp.form === 'palm') {
      const cw = w * 1.05;
      const cy2 = h * 0.87;
      const vC0 = v0 + dv * 0.55, dvC = dv * 0.45;
      const base = M.count;
      for (let k = 0; k < 4; k++) {
        const sx = k === 0 || k === 3 ? -1 : 1;
        const sz = k < 2 ? -1 : 1;
        M.v(
          sx * cw, cy2, sz * cw, 0, 1, 0,
          sx < 0 ? u0 : u0 + du, sz < 0 ? vC0 : vC0 + dvC,
          tr, tg, tb, wind(cy2),
        );
      }
      M.quad(base, base + 1, base + 2, base + 3);
    }
    return this.track(M.toGeometry(true));
  }

  // ─────────────────────────────────────────────────────────────── rocks

  /**
   * Low-poly boulder. Built non-indexed with per-face normals: crisp faceting is
   * what makes 84 triangles read as stone, whereas smooth shading on the same
   * mesh reads as a deflated ball.
   */
  private buildRock(variant: number, tpl: SphereTpl): { geo: THREE.BufferGeometry; radius: number } {
    const rnd = rngFrom(variant * 3301 + 7);
    const shape: [number, number, number] =
      variant === 0 ? [1, 0.78, 0.94] : variant === 1 ? [1.25, 0.4, 1.05] : [0.72, 1.25, 0.66];
    const pts = new Float32Array(tpl.n * 3);
    for (let k = 0; k < tpl.n; k++) {
      const lx = tpl.pos[k * 3], ly = tpl.pos[k * 3 + 1], lz = tpl.pos[k * 3 + 2];
      const u = Math.atan2(lz, lx) / TAU + 0.5;
      const v = ly * 0.5 + 0.5;
      // Ridged noise gives strata and chipped corners; a plain fbm gives potatoes.
      const n1 = fbm(u * 2 + variant, v * 2, { octaves: 3, frequency: 4, seed: variant * 71 });
      const n2 = 1 - Math.abs(fbm(u * 3, v * 3 + 0.5, { octaves: 2, frequency: 6, seed: variant * 131 }) * 2 - 1);
      const d = 1 + (n1 - 0.5) * 0.5 + (n2 - 0.5) * 0.26;
      pts[k * 3] = lx * shape[0] * d;
      pts[k * 3 + 1] = ly * shape[1] * d;
      pts[k * 3 + 2] = lz * shape[2] * d;
    }

    const M = new Mesher();
    for (let i = 0; i < tpl.idx.length; i += 3) {
      const ia = tpl.idx[i] * 3, ib = tpl.idx[i + 1] * 3, ic = tpl.idx[i + 2] * 3;
      const ax = pts[ia], ay = pts[ia + 1], az = pts[ia + 2];
      const bx = pts[ib], by = pts[ib + 1], bz = pts[ib + 2];
      const cx = pts[ic], cy = pts[ic + 1], cz = pts[ic + 2];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      if (Math.hypot(nx, ny, nz) < 1e-8) continue;
      const base = M.count;
      const tri: [number, number, number][] = [[ax, ay, az], [bx, by, bz], [cx, cy, cz]];
      for (let k = 0; k < 3; k++) {
        const [x, y, z] = tri[k];
        // Lichen: upward faces go greener and lighter, undersides stay dark and
        // damp. Costs nothing and instantly grounds the rock in the biome.
        const upness = clamp(ny / (Math.hypot(nx, ny, nz) || 1), -1, 1);
        const moss = Math.max(0, upness) * (0.35 + 0.65 * fbm(x * 0.6 + 4, z * 0.6, { octaves: 2, frequency: 3, seed: 55 }));
        M.v(
          x, y, z, nx, ny, nz,
          x * 0.35 + z * 0.1, y * 0.35 + z * 0.12,
          lerp(0.86, 0.72, moss) + (rnd() - 0.5) * 0.04,
          lerp(0.88, 0.92, moss),
          lerp(0.9, 0.66, moss),
          0,
        );
      }
      M.tri(base, base + 1, base + 2);
    }
    return { geo: this.track(M.toGeometry(true)), radius: Math.max(shape[0], shape[1], shape[2]) * 1.35 };
  }

  // ──────────────────────────────────────────────────── bushes / ferns

  /**
   * Three genuinely different shrubs, not one shrub at three scales. The review
   * called the old pair "identical tan ellipsoid bushes at near-constant spacing
   * to the horizon", and half of that read came from silhouette (both variants
   * were the same squashed ball) and half from colour (both shared one palette,
   * which `scTint`'s single 550 m dryness wave then pushed uniformly tan).
   *
   *   0  upright dark-green shrub — tall, narrow, densest value
   *   1  wide olive mound        — broad, flat, mid value
   *   2  low dry gorse tuft      — small, ragged, straw-toned
   */
  private buildBush(variant: number, tpl: SphereTpl): { geo: THREE.BufferGeometry; radius: number; height: number } {
    const rnd = rngFrom(variant * 5171 + 3);
    const M = new Mesher();
    const r = variant === 1 ? 1.15 : variant === 2 ? 0.62 : 0.74;
    const h = variant === 1 ? 0.82 : variant === 2 ? 0.52 : 1.25;
    const squash = variant === 1 ? 0.60 : variant === 2 ? 0.74 : 0.92;
    const ROOT: [number, number, number][] = [
      [0.020, 0.031, 0.013],
      [0.024, 0.028, 0.014],
      [0.030, 0.028, 0.016],
    ];
    const TIP: [number, number, number][] = [
      [0.072, 0.112, 0.038],
      [0.100, 0.098, 0.043],
      [0.142, 0.118, 0.050],
    ];
    const root = ROOT[variant] ?? ROOT[0];
    const tip = TIP[variant] ?? TIP[0];
    const wind = (y: number) => (0.3 + 0.7 * clamp(y / h, 0, 1)) * 0.16;

    // A stubby woody core: without it a bush floats when the ground dips.
    const spine: number[] = [];
    const radii: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t = i / 2;
      // Starts below the anchor so the stem never shows a cut edge on a slope.
      spine.push(t * 0.06, -0.14 + t * (h * 0.45 + 0.14), 0);
      radii.push(0.085 * (1 - t * 0.62) + 0.012);
    }
    addTube(M, spine, radii, 4, (t) => 0.42 + 0.4 * t, [0.42, 0.33, 0.25], () => 0, 1.2, false);

    const shells = variant === 1 ? 5 : variant === 2 ? 4 : 4;
    for (let i = 0; i < shells; i++) {
      const a = (i / shells) * TAU + rnd();
      const rr = r * (0.40 + rnd() * 0.32);
      const gr = r * (0.22 + rnd() * 0.36);
      const gy = h * (0.34 + rnd() * 0.46);
      addShell(
        M, tpl, Math.cos(a) * gr, gy, Math.sin(a) * gr,
        rr, rr * squash, rr,
        // Heavy displacement: a shrub has no smooth surface anywhere on it.
        // noise2 keeps the old 0.62 high-octave weight — shrubs are near-field
        // and the fine crumple is the look.
        rnd() * TAU, variant === 2 ? 0.72 : 0.58, 0.62, i * 2.1 + variant * 11,
        0, h * 0.6, 0, 0.7,
        root, tip, -0.1, h * 1.2, wind,
      );
    }
    return { geo: this.track(M.toGeometry(false)), radius: r * 1.35, height: h * 1.3 };
  }

  private buildFern(cells: number): { geo: THREE.BufferGeometry; radius: number; height: number } {
    const rnd = rngFrom(4423);
    const M = new Mesher();
    const fronds = 7;
    for (let i = 0; i < fronds; i++) {
      const a = (i / fronds) * TAU + rnd() * 0.5;
      const dx = Math.cos(a), dz = Math.sin(a);
      const len = 0.5 + rnd() * 0.4;
      // Atlas leaf species 3 is the compound "leaflets up a rachis" sprig, which
      // is exactly a fern frond. Row-stepping keeps that shape and varies shade.
      const uvc = atlasCell(3 + (i % 4) * cells, cells, 0.03);
      const u0 = uvc.u0, v0 = uvc.v0, du = uvc.du, dv = uvc.dv;
      // Each frond is two overlapping cards along an arching axis.
      for (let s = 0; s < 2; s++) {
        const t = 0.32 + s * 0.45;
        const px = dx * len * t;
        const pz = dz * len * t;
        const py = len * (0.85 * t - 0.55 * t * t) + 0.06;
        const size = len * (0.8 - s * 0.22);
        addCard(
          M, px, py, pz, size,
          dz * 0.35 + (rnd() - 0.5) * 0.3, 1, -dx * 0.35 + (rnd() - 0.5) * 0.3,
          rnd() * 0.6,
          u0, v0, du, dv,
          dx * 0.35, 0.9, dz * 0.35,
          // Rebalanced onto the undergrowth value range now that `srgbMap` has
          // restored the atlas's authored albedo (see ATLAS_LEAF_LUM).
          0.36, 0.44, 0.30,
          (0.25 + t * 0.9) * 0.12,
        );
      }
    }
    return { geo: this.track(M.toGeometry(true)), radius: 0.8, height: 0.8 };
  }

  // ────────────────────────────────────────────────────────────── placement

  private placeAll(a: BuiltAssets): void {
    const q = this.ctx.quality;
    const d = clamp(q.treeDensity, 0.15, 1.6);

    const treeB: SourceBuilder[] = SPECIES.map(() => new SourceBuilder());
    const rockB: SourceBuilder[] = a.rocks.map(() => new SourceBuilder());
    const bushB: SourceBuilder[] = a.bushes.map(() => new SourceBuilder());
    const fernB = new SourceBuilder();
    const weedB = new SourceBuilder();

    // Roadside first: it is the pass that probes `isOnRoad`, so if it discovers
    // the drivable surface is wider than reported, every later pass inherits the
    // corrected clearance margin.
    // Budgets are *world totals*; the passes below concentrate them into the
    // ~2.2 km² that is ever actually rendered, so the visible density is roughly
    // 7× what these numbers divided by the map area would suggest.
    // ── STREET VENUE: the whole pass roster changes shape ──────────────
    // Roadside dry-stalk weeds, hedgerow windbreaks and the forest-scale tree
    // budget are the three most rural-reading things in this file, and all
    // three are suppressed outright on the harbour circuit. What replaces them
    // is the palm avenue (a deliberate, regular row — the one thing a lattice
    // pass can never produce) and a sparse Mediterranean hillside mix, whose
    // budget is a quarter of the forest's because a town is not a wood.
    if (!this.street) this.placeRoadside(weedB, Math.round(13500 * d));
    // 19k trees over 16 km² was tuned for a far LOD that ended at 900 m. Now the
    // billboards reach 1.9 km the middle distance is visible, and at the old
    // budget it read as an even sprinkle — the horizon needs roughly the square
    // of the radius in instances to hold the same apparent density.
    //
    // 30000 → 25500: placeTrees now spends ~20 % of its acceptances again on
    // companion saplings and under-crown skirt shrubs (see the block at the end
    // of its accept path), so the world total of tree instances comes out
    // slightly BELOW the old 30000 while the perceived clustering goes up —
    // clumps read denser than the same count evenly sprinkled.
    // Street tree budget 6500 → 12000: the first capture pass proved 6500
    // spread over the (now diffuse — see forestMask) street mask leaves the
    // hillside above the town reading as bare dirt. 12000 is still under
    // half the forest budget — a town is not a wood — but it is enough for
    // the maquis carpet plus the cypress accents to register at chase FOV.
    // Street 12000 → 14500 in round 3: the diffuse forestMask floor and the
    // lower scrub altitude ramp spread acceptance over more of the hillside,
    // and at the old budget that spreading would have THINNED the bands the
    // critic flagged instead of filling them. Still well under the 25500
    // forest figure — a town is not a wood.
    this.placeTrees(treeB, bushB, Math.round((this.street ? 14500 : 25500) * d), a);
    if (!this.street) this.placeWindbreaks(treeB, a);
    if (this.street) this.placePalmAvenue(treeB, a);
    this.placeRocks(rockB, Math.round((this.street ? 2200 : 3600) * clamp(d, 0.4, 1.2)), a);
    this.placeUndergrowth(
      bushB, fernB,
      // 6500 → 8000: low bush cover is the cheapest texture-breakup the
      // 03/09 hillside bands can get, and it fills between the tree-pass
      // scrub without adding canopy-height instances near the fencing.
      Math.round((this.street ? 8000 : 9000) * d),
      // No ferns on the Riviera hillside — they are the wet-woodland read.
      this.street ? 0 : Math.round(6000 * d),
      a,
    );

    // ── trees: three LODs off one tile-sorted source ──────────────────
    for (let i = 0; i < SPECIES.length; i++) {
      const src = this.finish(treeB[i]);
      if (src.count === 0) continue;
      const g = a.trees[i];
      // Conifers draw from a stock set with no autumn colour in it (see
      // `scConiferVar`); everything else keeps the broadleaf set.
      const isConifer = SPECIES[i].form === 'conifer';
      const mCan0 = isConifer ? a.coniferL0 : a.canopyL0;
      const mCan1 = isConifer ? a.coniferL1 : a.canopyL1;
      const mCard = isConifer ? a.coniferCardL0 : a.cardL0;
      const mCard1 = isConifer ? a.coniferCardL1 : a.cardL1;

      // Headroom raised with the copse density: an over-full batch silently
      // drops instances, and inside a closed stand there are now three times as
      // many trees inside the 98 m LOD0 sphere as there were on the old grid.
      const sp = SPECIES[i].name;
      // The palm source is dominated by the AVENUE, which hugs the spline the
      // way the weed layer does — the fraction of it inside a fade sphere is
      // set by road length, not by area, so its caps take a much larger
      // fraction than the lattice species'. An over-full batch silently drops
      // instances, and a missing tooth in a formal palm row is exactly the
      // kind of drop a player sees.
      const isPalm = SPECIES[i].form === 'palm';
      const cap0 = Math.min(src.count, Math.max(96, Math.ceil(src.count * (isPalm ? 0.35 : 0.12))));
      const b0 = new Batch(cap0, true);
      // LOD0 BARK DOES NOT CAST — LOD1 bark does it at every distance instead.
      // This is safe rather than a trade: `buildTree` draws both trunks from the
      // same seed with the same spine, lean and taper, and differs only in ring
      // and radial count (10x8 vs 6x5). The silhouette-width error that
      // introduces is r·(1−cos(π/n)) = 4 cm on a 0.36 m pine bole, against a
      // 2 cm near-cascade texel and a PCF kernel several texels wide. What it
      // buys is 5 casting meshes, i.e. 15 shadow draw calls, and 63 k caster
      // triangles per frame on the chase shot.
      b0.add(g.lod0.bark, a.barkL0.mat, a.barkL0.depth, this.object, false, `${sp}.l0.bark`);
      if (g.lod0.foliage) b0.add(g.lod0.foliage, mCan0.mat, mCan0.depth, this.object, true, `${sp}.l0.foliage`);
      if (g.lod0.cards) b0.add(g.lod0.cards, mCard.mat, mCard.depth, this.object, mCard.depth !== null, `${sp}.l0.cards`);
      b0.castHeight = SPECIES[i].height * 1.6;
      // Near cascade only — LOD1 carries the shadow beyond it. 34 m sits between
      // cascade 0's fitted radius (14–21 m across all four tiers) and cascade 1's
      // (40–100 m), so this does not depend on the split scheme's constants.
      // Except on tier 'low', where the LOD1 canopy has no depth twin at all and
      // LOD0 therefore has to keep carrying every cascade.
      b0.castMaxCascadeR = mCan1.depth ? 34 : Infinity;
      this.register(b0, src, a.lod.L0f, true);

      const cap1 = Math.min(src.count, Math.max(200, Math.ceil(src.count * (isPalm ? 0.6 : 0.32))));
      const b1 = new Batch(cap1, true);
      // LOD1 is now the shadow source for everything past the near cascade, so
      // its bark and foliage both cast — see the block in `buildAssets` that
      // opens their depth fade bands down to zero distance.
      b1.add(g.lod1.bark, a.barkL1.mat, a.barkL1.depth, this.object, true, `${sp}.l1.bark`);
      if (g.lod1.foliage) b1.add(g.lod1.foliage, mCan1.mat, mCan1.depth, this.object, mCan1.depth !== null, `${sp}.l1.foliage`);
      // Cast flag rides the twin's existence: null everywhere but the street
      // venue, where the LOD1 cards are the crown's caster past the near
      // cascade (palm crowns are cards only — see cardL1 in buildAssets).
      if (g.lod1.cards) b1.add(g.lod1.cards, mCard1.mat, mCard1.depth, this.object, mCard1.depth !== null, `${sp}.l1.cards`);
      b1.castBand = this.treeCastBand;
      b1.castHeight = SPECIES[i].height * 1.6;
      this.register(b1, src, a.lod.L1f, true);

      // The far LOD is 8 vertices per tree.
      //
      // It used to be a STATIC buffer holding every tree in the world, drawn in
      // full every frame with `frustumCulled = false`, on the theory that the
      // vertex shader collapses whatever is out of band so it costs nothing.
      // Measured, that was the single largest triangle item in the subsystem:
      // 63 412 instances x 4 triangles = 253 648 triangles submitted per frame,
      // of which roughly three quarters are behind the camera. Zero-area
      // triangles are cheap to *shade* and are not cheap to *submit* — they
      // still cost primitive assembly and, on a tile-based GPU, binning.
      //
      // It is now culled on the same tile grid as everything else, but on a lazy
      // schedule (see `rebuildFar`): the near LOD hands over at 205 m, so the
      // set changes slowly and re-culling a few times a second with a dilated
      // test is indistinguishable from re-culling every frame.
      const bb = new Batch(src.count, true);
      bb.add(g.billboard, (isConifer ? a.billboardC : a.billboard).mat, null, this.object, false, `${sp}.billboard`);
      this.batches.push(bb);
      this.far.push({ src, batch: bb, range: a.lod.L2f });
    }

    // ── rocks ─────────────────────────────────────────────────────────
    for (let i = 0; i < rockB.length; i++) {
      const src = this.finish(rockB[i]);
      if (src.count === 0) continue;
      // Capacities are sized from the source count times the fraction that can
      // fall inside the batch's tile radius at once, with generous headroom: an
      // over-full batch silently drops instances, which is far worse than a
      // slightly larger buffer.
      const cap = Math.min(src.count, Math.max(96, Math.ceil(src.count * 0.22)));
      const b = new Batch(cap, true);
      b.add(a.rocks[i].geo, a.rock.mat, a.rock.depth, this.object, true, `rock${i}`);
      // Rocks are drawn to 330 m but a 1–3 m boulder at 260 m casts a shadow
      // eight texels long in the far cascade, on ground the player never gets
      // near. Band 2 = 260 m. The depth twin's fade is placed BELOW this cut in
      // `buildAssets`, so the shadow is already gone when the cut fires.
      b.castBand = SC_ROCK_CAST_BAND;
      b.castHeight = 3;
      this.register(b, src, 330, true);
    }

    // ── bushes ────────────────────────────────────────────────────────
    for (let i = 0; i < bushB.length; i++) {
      const src = this.finish(bushB[i]);
      if (src.count === 0) continue;
      const cap = Math.min(src.count, Math.max(160, Math.ceil(src.count * 0.2)));
      const b = new Batch(cap, true);
      b.add(a.bushes[i].geo, a.bush.mat, a.bush.depth, this.object, a.bush.depth !== null, `bush${i}`);
      // A 1.2 m shrub's shadow is not readable past the first cascade or two.
      // As for rocks, the depth twin fades out below this cut in `buildAssets`.
      b.castBand = SC_BUSH_CAST_BAND;
      b.castHeight = 2.5;
      this.register(b, src, 130, true);
    }

    // ── ferns ─────────────────────────────────────────────────────────
    if (a.fernGeo) {
      const src = this.finish(fernB);
      if (src.count > 0) {
        const cap = Math.min(src.count, Math.max(160, Math.ceil(src.count * 0.12)));
        const b = new Batch(cap, true);
        b.add(a.fernGeo.geo, a.fern.mat, null, this.object, false, 'fern');
        // 74 m tile range, matched to the pulled-in 52–66 m fade above.
        this.register(b, src, 74, false);
      }
    }

    // ── roadside weeds ────────────────────────────────────────────────
    if (a.weedGeo) {
      const src = this.finish(weedB);
      if (src.count > 0) {
        // Weeds hug the spline, so the fraction of them inside the fade sphere is
        // set by road length rather than by area — hence the tighter fraction.
        const cap = Math.min(src.count, Math.max(256, Math.ceil(src.count * 0.1)));
        const b = new Batch(cap, true);
        b.add(a.weedGeo, a.weed.mat, null, this.object, false, 'weed');
        // 52 m, matched to the 34–46 m shader fade above. See the note on the weed
        // material for the triangle accounting; the sward ring covers this band now.
        this.register(b, src, 52, false);
      }
    }

    // ── ground-cover rings ────────────────────────────────────────────
    this.initCover(a);
  }

  private register(b: Batch, src: Source, range: number, shadowDilate: boolean): void {
    this.batches.push(b);
    this.tiled.push({ src, batch: b, range, shadowDilate });
    this.maxTileRange = Math.max(this.maxTileRange, range);
  }

  /**
   * Terrain gate shared by every placement pass. Writes the surface sample into
   * the module scratch and returns false when the spot is unusable.
   */
  private groundOk(
    x: number, z: number, minSlope: number, minAlt: number, maxAlt: number,
    /**
     * True for low ground cover — grass rings, tufts. Mown run-off IS grass and
     * must keep them, or the envelope becomes bare dirt. Everything with a
     * SILHOUETTE (tree, bush, windbreak, rock) leaves this false and is
     * rejected from the envelope outright.
     */
    cover = false,
  ): boolean {
    this.ctx.terrain.sampleSurface(x, z, _surf);
    if (_surf.normal.y < minSlope) return false;
    if (_surf.height < minAlt || _surf.height > maxAlt) return false;
    // ── Nothing grows in the harbour. Measured on pass-03: two scrub trees
    // (all three LODs + billboard) stood IN the basin at y ≈ seaLevelY and a
    // palm at 0.3 m over it — the "scrub blobs sitting on the sea at the
    // horizon" in 13-casino-square. `SurfaceType.Water` below cannot catch
    // them because the splat can misreport the shoreline; Terrain's published
    // duck (contract seam 3) is the authority. Both facts are presence-gated
    // — seaY is -1e9 and harbourWater null off the street venue, so this is
    // provably inert on the incumbents.
    if (_surf.height < this.seaY + 0.6) return false;
    if (this.harbourWater !== null && this.harbourWater(x, z)) return false;
    const s = _surf.surface;
    if (s === SurfaceType.Water || s === SurfaceType.Asphalt || s === SurfaceType.Kerb) return false;
    // ── NOTHING grows inside a venue envelope. Not a bush, not a sapling.
    //
    // The player, on the F1 layouts: "I see sometimes bushes or trees growing
    // between the tarmac and the wall, there should not be anything, that is
    // too dangerous for the F1 cars!" He is right, and it is a safety rule
    // rather than a styling one — the graded envelope is run-off, and a car
    // arriving at 250 km/h has to be able to cross all of it.
    //
    // The first version of this rejected only codes 1 and 2 (sealed apron and
    // gravel trap) and left code 3 alone, on the reasoning that mown grass
    // should keep its ground cover. But code 3 is the whole REST of the
    // envelope, so every straight kept its trees — which is exactly what he saw.
    // Any painted code now rejects; the mown look comes from the ground-cover
    // rings, which do not come through here.
    //
    // `sampleSurface` cannot answer this on its own: a painted gravel trap
    // reports `Sand` and so does a natural stream bed that should keep its
    // scrub. Structural call, not a contract change — a terrain without it
    // degrades to 0, which is the behaviour that shipped.
    const t = this.ctx.terrain as unknown as { paintedAt?: (x: number, z: number) => number };
    if (typeof t.paintedAt === 'function') {
      const painted = t.paintedAt(x, z);
      // 3 is mown grass: cover may stand there, nothing taller may.
      if (painted !== 0 && !(cover && painted === 3)) return false;
    }
    return true;
  }

  /**
   * Density weight from distance to the road, 1 far away and up to ~1.8 in the
   * corridor. The playfield is 16 km² but the player only ever sees a ~600 m
   * ribbon along a 2.6 km loop, so spending instances uniformly would leave the
   * verge bare in order to decorate hillsides nobody drives past.
   */
  private corridor(clear: number, near: number, far: number, gain: number): number {
    return 1 + gain * (1 - smooth(near, far, clear));
  }

  /**
   * Trees.
   *
   * The candidate grid is 7 m, not 11 m, because 11 m is wider than most of
   * these canopies: however high you push the acceptance rate you can never
   * close a canopy on an 11 m lattice, and "individually separated dots at even
   * spacing" is the only thing it can produce. The same instance budget on a 7 m
   * grid, gated by a much more selective mask, buys copses that genuinely close
   * over with real clearings between them.
   */
  private placeTrees(out: SourceBuilder[], bushOut: SourceBuilder[], budget: number, a: BuiltAssets): void {
    const spacing = 7;
    const n = Math.ceil((this.extent * 2) / spacing);
    const w = new Float64Array(SPECIES.length);

    // Pass 1 walks the identical grid with the identical hashes but skips the
    // terrain queries, purely to learn how many candidates the biome accepts.
    // That lets the density constant hit the instance budget regardless of what
    // the noise field or the terrain agent happen to produce.
    let weightSum = 0;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = -this.extent + (i + ih(i, j, 1)) * spacing;
        const z = -this.extent + (j + ih(i, j, 2)) * spacing;
        if (ih(i, j, 3) >= this.forestMask(x, z)) continue;
        weightSum += Math.min(2, this.corridor(this.roadClear(x, z), 160, 620, 0.8));
      }
    }
    // 0.44 ≈ the fraction that survives the slope / altitude / road rejections
    // below. It drops from 0.58 because the slope falloff is now 21.6°–34°
    // instead of 26°–40°; get this constant wrong in the pessimistic direction
    // and the world is over-planted, which is worse than under-planted.
    const keep = weightSum > 0 ? budget / (weightSum * 0.44) : 0;
    if (keep <= 0) return;

    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = -this.extent + (i + ih(i, j, 1)) * spacing;
        const z = -this.extent + (j + ih(i, j, 2)) * spacing;
        if (ih(i, j, 3) >= this.forestMask(x, z)) continue;
        // Trees need real clearance, and the width of that clearance has to
        // *move*: a constant offset draws the canopy edge dead parallel to the
        // tarmac for the whole lap.
        const clear = this.roadClear(x, z);
        if (clear < this.treeCorridor(this.rcIdx)) continue;
        if (ih(i, j, 4) >= keep * this.corridor(clear, 160, 620, 0.8)) continue;
        if (!this.groundOk(x, z, 0.80, -0.5, 400)) continue;
        // Slope: trees thin out from ~21.6° and are gone by ~34°, rather than
        // stopping on a contour. Grass and rock inherit those slopes instead.
        // Tightened from 26°/40° — "density does not follow terrain: trees appear
        // on ridge tops, on 40-degree faces and on flat valley floor at identical
        // spacing", against a stated expectation of no trees above ~30°.
        if (ih(i, j, 12) < smooth(0.93, 0.83, _surf.normal.y)) continue;
        // Treeline.
        //
        // This used to be `smooth(96, 148, height)` — a pure function of
        // altitude, which on a hillside draws its boundary along a *contour*.
        // That is the "hard horizontal band above which the ground is abruptly
        // bare" in the car-detail frame and the straight cutoff on the left
        // slope at noon: the boundary was doing exactly what it was told and the
        // instruction was wrong. A real treeline is set by exposure, and moves
        // by tens of metres of elevation over a couple of hundred metres of
        // ground: it runs high up sheltered gullies and drops on wind-scoured
        // spurs. So the threshold now carries a decorrelated read of the
        // 90–180 m clump field, the drainage accumulation, and slope aspect.
        const flow = this.field(this.bioFlow, x, z);
        const shelter = clamp(-_surf.normal.z * 0.5 + 0.5, 0, 1);
        // Rotated, scaled and translated so it is decorrelated from every other
        // read of this field — and chosen so the transformed coordinate stays
        // inside ±extent for the whole playfield, because `field` clamps and a
        // clamped strip would put the treeline back on a straight line.
        const tlNoise = this.field(this.bioClump, z * 0.55 + 380, -x * 0.62 - 240);
        const tl0 = 78 + (tlNoise - 0.5) * 104 + flow * 52 + shelter * 30;
        const above = smooth(tl0, tl0 + 46, _surf.height);
        // Above the line the mountain is not shaved bare: it carries thinned,
        // wind-stunted krummholz for another band before the rock takes over.
        let dwarf = 1;
        if (ih(i, j, 10) < above) {
          if (above > 0.97 || ih(i, j, 11) > 0.30) continue;
          dwarf = 0.46;
        }

        const alt = _surf.height;
        // Real drainage, not just a noise field: broadleaf follows the water
        // down the gullies and conifer takes the dry shoulders.
        const moist = this.moisture(x, z);
        const edge = this.copseEdge(x, z);
        let total = 0;
        for (let s = 0; s < SPECIES.length; s++) {
          let v = Math.max(0, SPECIES[s].weight(alt, moist));
          // Copse boundaries are scrub and saplings, not a wall of mature
          // canopy — that soft margin is what kills the "solid unbroken hedge"
          // read in the car-detail frame.
          if (SPECIES[s].form === 'scrub') v *= 1 + edge * 2.4;
          else v *= 1 - edge * 0.45;
          // Nothing broadleaf survives above the treeline.
          if (dwarf < 1) v *= SPECIES[s].form === 'conifer' || SPECIES[s].form === 'scrub' ? 1 : 0.04;
          w[s] = v;
          total += v;
        }
        if (total <= 0) continue;
        let pick = ih(i, j, 5) * total;
        let sp = 0;
        for (; sp < SPECIES.length - 1; sp++) {
          pick -= w[sp];
          if (pick <= 0) break;
        }
        const def = SPECIES[sp];
        const geo = a.trees[sp].lod0;

        // Juveniles at the margin, mature timber in the interior. The spread is
        // still ±40 % — a stand of trees within 10 % of one another reads as
        // "placed" rather than "grown" — but the *product* of the two draws is
        // capped: see the arithmetic in the SPECIES comment. 1.30 × 1.18 = 1.53
        // rather than 1.52 × 1.26 = 1.92.
        const juvenile = 1 - edge * 0.38 * (0.4 + ih(i, j, 13) * 0.6);
        const scale0 = (0.58 + ih(i, j, 6) * 0.72) * juvenile * dwarf;
        const hScale0 = scale0 * (0.84 + ih(i, j, 7) * 0.34);
        // "Cone conifers stand roughly 4-5x the car's height right at the verge
        // and dwarf the road." A tree may not out-grow its own clearance: the cap
        // is 4.5 m plus 1.7 m of crown per metre of standoff, so a tree 4 m off
        // the tarmac tops out at 11 m and one 15 m back is unlimited.
        //
        // This *limits* rather than rejects, deliberately. Rejecting would thin
        // the verge and lose the close planting that reads as enclosure — and it
        // would also break the density normalisation in pass 1 above, which does
        // not know about it.
        // Palms get a relaxed cap: an avenue palm is SUPPOSED to stand tall a
        // few metres off the carriageway — that is the whole Riviera read —
        // and at the broadleaf constants a 12 m palm 4 m out would be shrunk
        // to a 4 m shrub. Palms only exist on the street venue, so the branch
        // is inert everywhere else.
        const lim = def.form === 'palm'
          ? clamp((8.0 + clear * 2.6) / Math.max(0.5, def.height * hScale0), 0.55, 1)
          : clamp((4.5 + clear * 1.7) / Math.max(0.5, def.height * hScale0), 0.34, 1);
        const scale = scale0 * lim;
        const hScale = hScale0 * lim;
        const yaw = ih(i, j, 8) * TAU;
        // Trees grow towards the light and away from the slope, so lean *down*
        // the gradient a touch — never straight up, which is the giveaway.
        const lean = 0.03 + ih(i, j, 9) * 0.06;
        _v.set(_surf.normal.x, 0, _surf.normal.z);
        if (_v.lengthSq() < 1e-6) _v.set(1, 0, 0);
        _v.normalize();
        _q.setFromAxisAngle(_v2.set(-_v.z, 0, _v.x), -lean);
        _q2.setFromAxisAngle(UP, yaw);
        _q.multiply(_q2);

        out[sp].push(
          // 0.22 m of burial, matched to the root flare authored in buildTree.
          x, _surf.height - 0.22 * scale, z, _q,
          scale, hScale, scale,
          def.height * hScale * 0.55,
          Math.max(geo.radius * scale, def.height * hScale * 0.55) * 1.1,
        );

        // ── companion sapling ──────────────────────────────────────────────
        // "Trees sit directly on bare dirt with ... uniform spacing" (06/07):
        // on the open plain the low-density tail of the copse mask can only
        // produce an even sprinkle, because every acceptance is independent.
        // Recruitment is not independent — seedlings establish beside a parent
        // — so a fifth of accepted trees spawn a smaller same-species
        // companion 3.5–8 m away. Paid for by the 30000 → 25500 budget cut in
        // placeAll: the world total lands slightly below the old count.
        if (def.form !== 'dead' && dwarf === 1 && ih(i, j, 33) < 0.20) {
          const ca2 = ih(i, j, 34) * TAU;
          const cd = 3.5 + ih(i, j, 35) * 4.5;
          const px2 = x + Math.cos(ca2) * cd;
          const pz2 = z + Math.sin(ca2) * cd;
          if (
            this.roadClear(px2, pz2) >= this.treeCorridor(this.rcIdx)
            && this.groundOk(px2, pz2, 0.80, -0.5, 400)
          ) {
            const cj = 0.55 + ih(i, j, 36) * 0.30;
            const cs = scale * cj;
            const chs = hScale * cj;
            _v.set(_surf.normal.x, 0, _surf.normal.z);
            if (_v.lengthSq() < 1e-6) _v.set(1, 0, 0);
            _v.normalize();
            _q.setFromAxisAngle(_v2.set(-_v.z, 0, _v.x), -(0.03 + ih(i, j, 37) * 0.06));
            _q2.setFromAxisAngle(UP, ih(i, j, 38) * TAU);
            _q.multiply(_q2);
            out[sp].push(
              px2, _surf.height - 0.22 * cs, pz2, _q,
              cs, chs, cs,
              def.height * chs * 0.55,
              Math.max(geo.radius * cs, def.height * chs * 0.55) * 1.1,
            );
          }
        }

        // ── under-crown skirt shrub ────────────────────────────────────────
        // The other half of the "model-railroad diorama" finding: a bole
        // meeting bare dirt on a clean line. Inside a closed stand the litter
        // ring and neighbours hide it; on open ground (copse mask low) most
        // trees now carry one low shrub at the crown edge so the trunk rises
        // out of vegetation. Rendering cost rides the existing bush batches —
        // no new draw calls, and only instances within the 130 m bush range
        // ever reach the GPU.
        if (def.form !== 'dead' && dwarf === 1 && this.copseMask(x, z) < 0.55 && ih(i, j, 55) < 0.60) {
          const sa2 = ih(i, j, 56) * TAU;
          const sd = Math.max(1.2, def.width * scale * (0.24 + ih(i, j, 57) * 0.26));
          const sx2 = x + Math.cos(sa2) * sd;
          const sz2 = z + Math.sin(sa2) * sd;
          if (this.roadClear(sx2, sz2) >= 1.9 && this.groundOk(sx2, sz2, 0.66, -0.4, 190)) {
            // Wide olive mound or dry gorse — the two open-ground silhouettes.
            const bv = ih(i, j, 58) < 0.5 ? 2 : 1;
            const bs = 0.45 + ih(i, j, 59) * 0.50;
            const bsy = bs * (0.70 + ih(i, j, 57) * 0.45);
            _v.copy(_surf.normal).lerp(UP, 0.35).normalize();
            _q.setFromUnitVectors(UP, _v);
            _q2.setFromAxisAngle(UP, ih(i, j, 60) * TAU);
            _q.multiply(_q2);
            bushOut[bv].push(
              sx2, _surf.height - 0.1, sz2, _q, bs, bsy, bs,
              a.bushes[bv].height * bsy * 0.5, a.bushes[bv].radius * bs * 1.35,
            );
          }
        }
      }
    }
  }

  /**
   * 0..1 chance a tree candidate survives the biome test.
   *
   * Two independent fields multiplied. The biome field says "this region is
   * wooded"; the copse field says "this 100 m patch inside it is a stand and
   * that one is a clearing". Either alone gives a smooth haze of trees at a
   * single density — which is exactly what the review saw. The *product* is what
   * makes stands with edges.
   */
  private forestMask(x: number, z: number): number {
    const bio = this.field(this.bioDensity, x, z);
    const m = smooth(0.44, 0.66, bio) * this.copseMask(x, z);
    // STREET VENUE: maquis is a *carpet*, not copses. The near-binary copse
    // mask is the right shape for temperate woodland — dense stands, bare
    // gaps — but on the Riviera hillside it left the slopes above the town
    // reading as bare dirt in every capture frame: the mask was ~0 across
    // most of the hill and the whole (already quartered) street budget
    // landed in a handful of clumps. A diffuse floor under the copse term
    // gives the continuous dry-scrub texture breakup the hillside needs;
    // the ragged() term keeps the floor's own acceptance from being a
    // uniform sprinkle. Species weights still decide WHAT grows (scrub
    // everywhere, cypress up-slope, palms low), and the sealed envelope
    // paint plus treeCorridor keep all of it off the promenade.
    if (STREET_VENUE) {
      // 0.30 + 0.16·ragged → 0.36 + 0.20·ragged for round 3: the 03/09
      // hillside bands still showed continuous bare ground between clumps.
      // The floor lifts the diffuse acceptance ~20 %; the budget bump in
      // placeAll funds it so the copse cores are not thinned to pay for it.
      return Math.max(m, 0.36 + this.ragged(x, z) * 0.20);
    }
    // Gallery forest. "No treeline following a watercourse" was a fair hit: the
    // drainage field only ever reached placement through `moisture`, which
    // decides *which* species goes where but not *whether* anything grows at
    // all — so on open ground the gullies stayed as bare as the interfluves.
    // Taking the max against a threshold on flow accumulation puts a ribbon of
    // trees down every real watercourse, which is the strongest linear feature a
    // landscape of this kind has and the one the reviewer went looking for.
    const rip = smooth(0.60, 0.88, this.field(this.bioFlow, x, z)) * 0.94;
    return Math.max(m, rip);
  }

  /**
   * Peaks on the boundary of a copse and is zero in its interior and outside.
   *
   * This has to be read off the *smooth* clump field, not off `copseMask`:
   * `c·(1−c)·4` on a near-binary mask is zero almost everywhere, which would have
   * silently deleted the scrub margin and the juvenile scaling at the woodland
   * edge — the two things that stop a stand meeting bare terrain on a hard
   * silhouette. A Gaussian centred on the value where `copseMask` crosses 0.5
   * puts the peak in exactly the same place and keeps a usable width.
   */
  private copseEdge(x: number, z: number): number {
    const d = (this.field(this.bioClump, x, z) - 0.4855) / 0.078;
    return Math.exp(-d * d);
  }

  /**
   * Hedgerows and windbreaks — linear planting along field boundaries.
   *
   * Every other pass in this file is a *field* sampled on a lattice, and a field
   * can produce blobs and gradients but it can never produce a line. That is a
   * real hole in the read: worked countryside is legible almost entirely through
   * its linear features, and a landscape with copses and gullies but no
   * boundaries looks like wilderness pretending to be farmland.
   *
   * Each line is a slowly-curving walk from a hashed seed point. Species is
   * dominated by scrub with the occasional standard tree left in the hedge, the
   * lateral offset jitters by a metre so it is a hedge and not a fence, and the
   * whole thing switches off for stretches so there are gateways and grubbed-out
   * gaps. Two bearing families 90° apart make the lines cross and enclose.
   *
   * ~24 lines × ~230 steps is 5.5k candidate evaluations at boot and lands
   * around 2.5k instances — under 8 % of the tree budget.
   */
  private placeWindbreaks(out: SourceBuilder[], a: BuiltAssets): void {
    const lines = 24;
    const step = 3.1;
    const lim = this.extent - 24;
    for (let L = 0; L < lines; L++) {
      let x = (ih(L, 0, 301) * 2 - 1) * this.extent * 0.86;
      let z = (ih(L, 1, 302) * 2 - 1) * this.extent * 0.86;
      // Two perpendicular bearing families, loosely held: field systems have a
      // grain, and a hedge that wanders freely reads as a random walk.
      let ang = (L & 1) * (Math.PI * 0.5) + (ih(L, 2, 303) - 0.5) * 0.9;
      const steps = 120 + ((ih(L, 3, 304) * 220) | 0);
      for (let s = 0; s < steps; s++) {
        ang += (ih(L, s, 305) - 0.5) * 0.05;
        x += Math.cos(ang) * step;
        z += Math.sin(ang) * step;
        if (x < -lim || x > lim || z < -lim || z > lim) break;
        // Gateways and grubbed-out runs, in blocks of eight steps (~25 m).
        if (ih(L, s >> 3, 306) < 0.24) continue;
        if (ih(L, s, 307) > 0.78) continue;
        const clear = this.roadClear(x, z);
        // Hedges are allowed much closer to the road than woodland is — a hedge
        // *is* the field boundary the road runs beside.
        if (clear < 3.4) continue;
        // Offset laterally so the line has thickness.
        const ox = -Math.sin(ang) * (ih(L, s, 308) - 0.5) * 2.4;
        const oz = Math.cos(ang) * (ih(L, s, 308) - 0.5) * 2.4;
        const px = x + ox, pz = z + oz;
        if (!this.groundOk(px, pz, 0.80, -0.4, 200)) continue;

        // Mostly scrub with standards left every so often, which is exactly how
        // a laid hedge with mature trees in it is composed.
        const r = ih(L, s, 309);
        const sp = r < 0.74 ? 3 : r < 0.92 ? 2 : 0;
        const def = SPECIES[sp];
        const geo = a.trees[sp].lod0;
        const scale0 = (sp === 3 ? 0.62 : 0.72) + ih(L, s, 310) * (sp === 3 ? 0.55 : 0.62);
        const hScale0 = scale0 * (0.8 + ih(L, s, 311) * 0.36);
        // Same clearance limiter as `placeTrees`. A hedge is allowed within 3.4 m
        // of the tarmac, and without this a hedgerow standard oak drew at 21 m
        // right on the verge — which is a large part of what "conifer/standards
        // 4-5x the car's height right at the verge dwarf the road" was seeing.
        const hedgeLim = clamp((4.0 + clear * 1.7) / Math.max(0.5, def.height * hScale0), 0.34, 1);
        const scale = scale0 * hedgeLim;
        const hScale = hScale0 * hedgeLim;

        _v.set(_surf.normal.x, 0, _surf.normal.z);
        if (_v.lengthSq() < 1e-6) _v.set(1, 0, 0);
        _v.normalize();
        _q.setFromAxisAngle(_v2.set(-_v.z, 0, _v.x), -(0.02 + ih(L, s, 312) * 0.05));
        _q2.setFromAxisAngle(UP, ih(L, s, 313) * TAU);
        _q.multiply(_q2);

        out[sp].push(
          px, _surf.height - 0.22 * scale, pz, _q,
          scale, hScale, scale,
          def.height * hScale * 0.55,
          Math.max(geo.radius * scale, def.height * hScale * 0.55) * 1.1,
        );
      }
    }
  }

  /**
   * ─── PALM AVENUE — the harbour front's formal planting ──────────────────
   *
   * A spline-walking pass modelled on `placeRoadside`: every other pass here
   * is a lattice, and a lattice can never produce a ROW, which is the one
   * thing a promenade planting is. Street venue only (the caller gates it).
   *
   * WHERE: both quay-side stretches, found rather than hard-coded — a station
   * qualifies when the harbour water surface lies within ~64 m to one side,
   * read through Terrain's published duck (`isHarbourWater`, contract seam 3).
   * That picks up the Quai des Etats-Unis run AND the pit straight along the
   * basin without either being named. No duck → no avenue, degrade silently.
   *
   * HOW: a regular ~18 m pitch with only centimetres of jitter — real
   * promenades are set out with a tape, and irregularity is what would make
   * this read as scatter rather than as civic planting. Palms stand OUTSIDE
   * the barrier line (lat = halfWidth + ~6.5–7.5 m, well past the 1.6 m
   * street barrierOffset plus pavement), upright (no slope lean — they are
   * planted in pits in level paving), and deliberately BYPASS `groundOk`:
   * the quay deck is painted sealed, which is exactly what groundOk rejects,
   * and here the sealed ground is the point. The pass does its own checks:
   * not on the carriageway, not over water, flat, and above sea level.
   *
   * Determinism: every draw is `ih()` keyed on the station index; ~300
   * stations × 2 sides at boot, a rounding error.
   */
  private placePalmAvenue(out: SourceBuilder[], a: BuiltAssets): void {
    if (!this.harbourWater) return;
    const isWater = this.harbourWater;
    const seaY = this.seaY;

    const road = this.ctx.road;
    const rs = this.roadSample;
    const len = Math.max(1, road.length);
    // 12 m pitch: the first capture pass planted at 18 m and the avenue never
    // registered in a single frame — at chase-camera FOV an 18 m rhythm puts
    // one, maybe two boles in shot and they read as strays, not as a ROW.
    // 12 m is the real Quai Albert I figure and puts 4–6 crowns in any
    // along-quay framing, which is where "avenue" starts to exist.
    const PITCH = 12;
    const n = Math.max(2, Math.round(len / PITCH));
    const def = SPECIES[SP_PALM];
    const geo = a.trees[SP_PALM].lod0;

    for (let i = 0; i < n; i++) {
      road.sampleAt((i / n) * len, rs);
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? 1 : -1;
        // Near-harbour test: water within ~96 m on THIS side of the road. The
        // probe starts outside the carriageway so the water on the far side
        // of a narrow quay never qualifies the wrong side. The window was
        // 14–64 m in the first pass and the avenue came out nearly empty:
        // where the pit straight runs a building row + paddock apron between
        // tarmac and basin the water sits beyond 64 m, and the whole stretch
        // silently disqualified. 10–96 m covers both quays and the pit
        // straight without ever reaching across the ~180 m basin to qualify
        // the town side.
        let nearWater = false;
        for (let dd = 10; dd <= 96; dd += 8) {
          if (isWater(rs.position.x + rs.right.x * sgn * dd, rs.position.z + rs.right.z * sgn * dd)) {
            nearWater = true;
            break;
          }
        }
        if (!nearWater) continue;

        // Outside the barrier line: halfWidth + accumulated shoulder margin +
        // ~6.5–7.5 m, with two fallback stand-offs (near 5.2 m / far 8.8 m).
        // One fixed stand-off means one rejected sample (a kerb bulge, a
        // local grade break) knocks a tooth out of the row — with the pitch
        // this tight a *sliding* candidate keeps the rhythm unbroken and the
        // row just breathes around the obstruction.
        const latBase = rs.halfWidth + this.roadExtra;
        const along = (ih(i, side, 402) - 0.5) * 1.8;
        for (let c = 0; c < 3; c++) {
          const off = c === 0 ? 6.5 + ih(i, side, 401) * 1.0 : c === 1 ? 5.2 : 8.8;
          const lat = sgn * (latBase + off);
          const px = rs.position.x + rs.right.x * lat + rs.tangent.x * along;
          const pz = rs.position.z + rs.right.z * lat + rs.tangent.z * along;

          if (road.isOnRoad(px, pz)) continue;
          if (isWater(px, pz)) continue;
          this.ctx.terrain.sampleSurface(px, pz, _surf);
          if (_surf.surface === SurfaceType.Water) continue;
          // The quay deck is flat and above the water; a steep or submerged
          // sample means this candidate has left the promenade. 0.86 rather
          // than 0.92: the quay deck carries a drainage crossfall and metre-
          // scale grade breaks at the pit exits, and 0.92 (≈23°) was strict
          // enough to eat whole stretches of an otherwise plantable row.
          if (_surf.normal.y < 0.86) continue;
          if (_surf.height < seaY + 0.3) continue;

          // Civic planting is uniform stock: a tight scale band, no
          // dwarfing. 0.96–1.16 × the 11.5 m species with the height draw on
          // top spans ~10.6–14.8 m — the crowns must clear the armco and the
          // hoardings by a full bole-length or the row reads as shrubbery.
          const scale = 0.96 + ih(i, side, 403) * 0.20;
          const hScale = scale * (0.96 + ih(i, side, 404) * 0.14);
          // Near-upright: full random yaw plus a 0–2.8° lean about a random
          // horizontal axis. Yaw alone left the row reading as clones in the
          // round-2 frames — a palm bole is one strong curve, and with every
          // instance dead vertical the curve apex sat at the same height down
          // the whole row. A couple of degrees of planting tolerance is what
          // a real surveyed avenue actually has, and it decorrelates the
          // silhouettes without breaking the civic rhythm.
          const leanAng = ih(i, side, 406) * 0.049;
          const leanDir = ih(i, side, 407) * TAU;
          _v.set(Math.cos(leanDir), 0, Math.sin(leanDir));
          _q.setFromAxisAngle(_v, leanAng);
          _q2.setFromAxisAngle(UP, ih(i, side, 405) * TAU);
          _q.multiply(_q2);

          out[SP_PALM].push(
            px, _surf.height - 0.22 * scale, pz, _q,
            scale, hScale, scale,
            def.height * hScale * 0.55,
            Math.max(geo.radius * scale, def.height * hScale * 0.55) * 1.1,
          );
          break;
        }
      }
    }
  }

  private placeRocks(out: SourceBuilder[], budget: number, a: BuiltAssets): void {
    const spacing = 18;
    const n = Math.ceil((this.extent * 2) / spacing);
    // Rocks fade out at ~320 m, so anything beyond that from the road can never
    // be drawn. Excluding it up front is what buys real density where it shows.
    const reach = 400;
    // Street venue: a boulder on the promenade is a mistake. Rocks retreat to
    // the hillside above the town; 3.2 m is the road-course verge figure.
    const minClear = this.street ? 20 : 3.2;
    let weightSum = 0;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        if (ih(i, j, 21) >= 0.5) continue;
        const x = -this.extent + (i + ih(i, j, 22)) * spacing;
        const z = -this.extent + (j + ih(i, j, 23)) * spacing;
        const clear = this.roadClear(x, z);
        if (clear > reach || clear < minClear) continue;
        weightSum += 1;
      }
    }
    // 0.28: rocks are additionally biased towards steep, dry ground below.
    // Ceiling: rocks must stay concentrated on steep, dry ground, and an
    // unbounded `keep` would pass every candidate and scatter them uniformly.
    const keep = weightSum > 0 ? Math.min(1.4, budget / (weightSum * 0.28)) : 0;
    if (keep <= 0) return;

    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        if (ih(i, j, 21) >= 0.5) continue;
        const x = -this.extent + (i + ih(i, j, 22)) * spacing;
        const z = -this.extent + (j + ih(i, j, 23)) * spacing;
        const clear = this.roadClear(x, z);
        if (clear > reach || clear < minClear) continue;
        // Rock likes what vegetation dislikes: steep, dry, exposed ground.
        if (!this.groundOk(x, z, 0.42, -1, 400)) continue;
        const steep = 1 - _surf.normal.y;
        const bias = 0.16 + steep * 2.4 + (1 - this.field(this.bioMoist, x, z)) * 0.32;
        if (ih(i, j, 24) >= keep * bias) continue;

        const variant = (ih(i, j, 25) * out.length) | 0;
        const v = Math.min(out.length - 1, variant);
        const size = 0.4 + Math.pow(ih(i, j, 26), 2.2) * 3.4;

        // Align the rock's up to the ground normal so it sits *in* the slope,
        // then bury it: a boulder resting exactly on the surface always looks
        // dropped in from orbit.
        _v.copy(_surf.normal).lerp(UP, 0.25).normalize();
        _q.setFromUnitVectors(UP, _v);
        _q2.setFromAxisAngle(UP, ih(i, j, 27) * TAU);
        _q.multiply(_q2);
        const bury = 0.22 + ih(i, j, 28) * 0.3;

        out[v].push(
          x, _surf.height - size * bury, z, _q,
          size * (0.85 + ih(i, j, 29) * 0.4), size * (0.8 + ih(i, j, 30) * 0.45), size * (0.85 + ih(i, j, 31) * 0.4),
          0, a.rocks[v].radius * size * 1.3,
        );
      }
    }
  }

  private placeUndergrowth(
    bushOut: SourceBuilder[], fernOut: SourceBuilder,
    bushBudget: number, fernBudget: number, a: BuiltAssets,
  ): void {
    // 7 m candidate spacing sets the *maximum* achievable density; the corridor
    // cut and the edge bias then decide where that density is actually spent.
    const spacing = 7;
    const n = Math.ceil((this.extent * 2) / spacing);
    // Bushes fade at ~126 m and ferns at ~84 m, so past ~240 m from the road they
    // can never be drawn and the whole budget goes into the corridor instead.
    const reach = 240;
    const total = bushBudget + fernBudget;
    const fernShare = fernBudget / Math.max(1, total);
    let weightSum = 0;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = -this.extent + (i + ih(i, j, 42)) * spacing;
        const z = -this.extent + (j + ih(i, j, 43)) * spacing;
        if (this.roadClear(x, z) > reach) continue;
        weightSum += 1;
      }
    }
    // 0.85 ≈ the mean of the clump/edge/moisture bias applied per candidate
    // below. The ceiling matters more than the budget does: let `keep · bias`
    // average much above 1 and every candidate passes regardless of the bias,
    // which is precisely how the plain ended up carpeted in evenly spaced shrubs
    // to the horizon. Under-spending the budget is the correct failure mode.
    const keep = weightSum > 0 ? Math.min(1.1, total / (weightSum * 0.85)) : 0;
    if (keep <= 0) return;

    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = -this.extent + (i + ih(i, j, 42)) * spacing;
        const z = -this.extent + (j + ih(i, j, 43)) * spacing;
        const clear0 = this.roadClear(x, z);
        if (clear0 > reach) continue;
        const bio = this.field(this.bioDensity, x, z);
        const mask = smooth(0.44, 0.66, bio);
        // Read the *same* mask the trees are placed from, so the undergrowth ring
        // lands on the actual copse boundary. Before, the trees used a sharpened
        // mask and the shrubs a smooth one and the two drifted apart.
        const copse = this.copseMask(x, z);
        // Scrub concentrates at the *edge* of woodland, and the review asked
        // specifically for "a ring of shrubs and saplings around every copse so
        // canopies never meet bare terrain with a hard silhouette". `copseEdge`
        // peaks exactly where `copseMask` crosses 0.5, so the margin is now
        // registered to the treeline rather than merely correlated with it, and the
        // weight is raised from 2.2 to 3.4 to make it a real thicket.
        const edge = this.copseEdge(x, z);
        // A second, decorrelated clump field so open-ground scrub forms its own
        // thickets instead of standing at one uniform spacing everywhere.
        const thicket = this.clumpAt(x, z, true);
        const moist = this.moisture(x, z);
        const wantFern = ih(i, j, 44) < fernShare;
        // Ferns want shade and water; scrub wants edges and dry open ground. The
        // flat 0.3 floor that used to guarantee a bush on every square metre of
        // the plain is gone — bare ground is a legitimate and necessary result.
        const bias = wantFern
          ? mask * copse * 2.0 * (0.25 + moist)
          : (0.05 + edge * 3.4 + copse * 0.40 + smooth(0.55, 0.18, moist) * 0.7 * (1 - copse))
            * (0.22 + thicket * 1.75);
        if (ih(i, j, 45) >= keep * bias) continue;
        // Street venue: the first ~12 m off the tarmac is quay, pavement and
        // building frontage — Props territory. A gorse tuft against the armco
        // is the field-boundary read this venue exists to avoid.
        if (clear0 < (wantFern ? 3 : this.street ? 12 : 1.9)) continue;
        if (!this.groundOk(x, z, wantFern ? 0.8 : 0.66, -0.4, 190)) continue;

        _v.copy(_surf.normal).lerp(UP, 0.35).normalize();
        _q.setFromUnitVectors(UP, _v);
        _q2.setFromAxisAngle(UP, ih(i, j, 46) * TAU);
        _q.multiply(_q2);

        if (wantFern && a.fernGeo) {
          const s = 0.7 + ih(i, j, 47) * 0.85;
          fernOut.push(
            x, _surf.height - 0.05, z, _q, s, s * (0.8 + ih(i, j, 48) * 0.5), s,
            a.fernGeo.height * s * 0.5, a.fernGeo.radius * s * 1.4,
          );
        } else {
          // Pick a species, not a size: three silhouettes and three palettes.
          const v = Math.min(bushOut.length - 1, (ih(i, j, 49) * bushOut.length) | 0);
          const s = 0.62 + ih(i, j, 50) * 1.05;
          // Non-uniform in plan as well as in height. A shrub is never round.
          const sx = s * (0.78 + ih(i, j, 52) * 0.5);
          const sz = s * (0.78 + ih(i, j, 53) * 0.5);
          const sy = s * (0.7 + ih(i, j, 51) * 0.72);
          const rad = Math.max(sx, sz);
          bushOut[v].push(
            x, _surf.height - 0.1, z, _q, sx, sy, sz,
            a.bushes[v].height * sy * 0.5, a.bushes[v].radius * rad * 1.35,
          );
        }
      }
    }
  }

  /**
   * Roadside detail is disproportionately valuable: it is the only scatter the
   * player sees at 200 km/h and 1.2 m eye height. Walking the spline (rather
   * than the world grid) guarantees an unbroken verge, which a grid never does.
   */
  private placeRoadside(out: SourceBuilder, budget: number): void {
    const road = this.ctx.road;
    const rs = this.roadSample;
    const len = Math.max(1, road.length);
    const step = 1.1;
    const n = Math.min(20000, Math.ceil(len / step));
    const keep = Math.min(1, budget / Math.max(1, n * 2 * 0.7));
    // `isOnRoad` may be an O(spline) search, so it is sampled rather than called
    // per candidate. Any disagreement with our own clearance field means the
    // road is wider than it reports; widen the margin for everything after.
    let probes = 0;
    // Bounded: an unbounded accumulator here would silently push every later
    // pass — trees included — the same fixed distance off the spline, which is
    // one of the two things drawing that dead-parallel treeline.
    const extraCap = this.roadExtra + 4;
    // Knots are counted in clearance-field samples, which are 3 m apart:
    // ~130 m for the band width, ~40 m for the inner edge and the gaps.
    const KNOT_SLOW = 43;
    const KNOT_FAST = 13;

    for (let i = 0; i < n; i++) {
      road.sampleAt((i / n) * len, rs);
      // Scale the spline-noise index into `splineNoise`'s own sample space: the
      // clearance field is sampled every 3 m, this loop every ~1.1 m.
      const sIdx = ((i / n) * len) / 3;
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? 1 : -1;
        if (ih(i, side, 61) >= keep) continue;
        // The verge is not a 2.6 m ribbon at a constant offset. Its inner edge
        // and its width both breathe along the spline, and some stretches carry
        // nothing at all — bare shoulder is a real thing and the alternative
        // reads as a decal.
        const wide = this.splineNoise(sIdx, KNOT_SLOW, 71 + side);
        const near = this.splineNoise(sIdx, KNOT_FAST, 83 + side);
        const gap = this.splineNoise(sIdx, KNOT_FAST * 2, 97 + side);
        if (gap < 0.14) continue;
        const band = 2.2 + wide * wide * 8.6;
        // The inner edge is now a *fixed* offset outside the tarmac rather than
        // 0.2 m outside the accumulated `roadExtra` margin. The review found "no
        // grass geometry beside the kerb at all" from a low roadside camera, and
        // this offset is why: `roadExtra` is a safety margin for planting *trees*
        // clear of the run-off, and inheriting it here pushed the entire stalk
        // layer well off the asphalt edge, which from 1.2 m eye height is exactly
        // the bare strip that got flagged. 0.95 m clears RoadNetwork's sealed
        // shoulder (SHOULDER_W = 1.05 m) so nothing grows out of the hardcore,
        // and no more than that.
        const inner = 0.95 + near * 1.0;
        // pow>1 on the lateral parameter puts most tufts near the tarmac and
        // tails them off outwards, so the band has a soft outer edge instead of
        // a cut line parallel to the kerb.
        const t = Math.pow(ih(i, side, 62), 1.7);
        const lat = sgn * (rs.halfWidth + inner + t * band);
        const x = rs.position.x + rs.right.x * lat;
        const z = rs.position.z + rs.right.z * lat;
        if ((i & 3) === 0 && probes < 900) {
          probes++;
          if (road.isOnRoad(x, z)) {
            this.roadExtra = Math.min(extraCap, this.roadExtra + 0.4);
            continue;
          }
        }
        if (!this.groundOk(x, z, 0.6, -1, 400)) continue;

        _v.copy(_surf.normal).lerp(UP, 0.4).normalize();
        _q.setFromUnitVectors(UP, _v);
        _q2.setFromAxisAngle(UP, ih(i, side, 63) * TAU);
        _q.multiply(_q2);
        // Height is drawn independently of the plan scale. Multiplying the two
        // compounded to 1.9× and is what produced metre-tall pampas.
        const s = 0.72 + ih(i, side, 64) * 0.62;
        const sy = 0.78 + ih(i, side, 65) * 0.55;
        out.push(
          x, _surf.height - 0.06, z, _q, s, sy, s,
          0.32 * sy, 0.62 * s,
        );
      }
    }
  }

  /** Tile-sort a builder into a Source and compute per-tile bounding spheres. */
  private finish(b: SourceBuilder): Source {
    const n = b.n;
    const nT = this.nTiles;
    const tileStart = new Int32Array(nT + 1);
    const tileY = new Float32Array(nT);
    const tileR = new Float32Array(nT);
    if (n === 0) {
      return { m: new Float32Array(0), count: 0, tileStart, tileY, tileR };
    }
    const tileOf = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const ix = clamp(((b.px[i] + this.extent) / TILE) | 0, 0, this.gridN - 1);
      const iz = clamp(((b.pz[i] + this.extent) / TILE) | 0, 0, this.gridN - 1);
      const t = iz * this.gridN + ix;
      tileOf[i] = t;
      tileStart[t + 1]++;
    }
    for (let t = 0; t < nT; t++) tileStart[t + 1] += tileStart[t];

    const m = new Float32Array(n * 16);
    const sortedY = new Float32Array(n);
    const sortedR = new Float32Array(n);
    const sortedX = new Float32Array(n);
    const sortedZ = new Float32Array(n);
    const cursor = new Int32Array(nT);
    for (let i = 0; i < n; i++) {
      const t = tileOf[i];
      const slot = tileStart[t] + cursor[t]++;
      _pos.set(b.px[i], b.py[i], b.pz[i]);
      _q.set(b.qx[i], b.qy[i], b.qz[i], b.qw[i]);
      _scale.set(b.sx[i], b.sy[i], b.sz[i]);
      _m.compose(_pos, _q, _scale);
      _m.toArray(m, slot * 16);
      sortedX[slot] = b.px[i];
      sortedZ[slot] = b.pz[i];
      sortedY[slot] = b.py[i] + b.bc[i];
      sortedR[slot] = b.br[i];
    }

    for (let t = 0; t < nT; t++) {
      const s = tileStart[t], e = tileStart[t + 1];
      if (s === e) continue;
      let lo = Infinity, hi = -Infinity;
      for (let i = s; i < e; i++) {
        lo = Math.min(lo, sortedY[i] - sortedR[i]);
        hi = Math.max(hi, sortedY[i] + sortedR[i]);
      }
      const cy = (lo + hi) * 0.5;
      const cx = -this.extent + ((t % this.gridN) + 0.5) * TILE;
      const cz = -this.extent + (((t / this.gridN) | 0) + 0.5) * TILE;
      let r = 0;
      for (let i = s; i < e; i++) {
        const dx = sortedX[i] - cx, dy = sortedY[i] - cy, dz = sortedZ[i] - cz;
        r = Math.max(r, Math.hypot(dx, dy, dz) + sortedR[i]);
      }
      tileY[t] = cy;
      tileR[t] = r;
    }

    // Release the boot-time scratch.
    b.px = b.py = b.pz = b.qx = b.qy = b.qz = b.qw = b.sx = b.sy = b.sz = b.bc = b.br = [];
    return { m, count: n, tileStart, tileY, tileR };
  }

  // ────────────────────────────────────────────────────── ground-cover rings

  /**
   * Build both ground-cover rings (see `CoverRing`).
   *
   * The fine ring's instance count is the *same* as the single 4 m ring it
   * replaces — the whole change is that it is spent over 1 385 m² instead of
   * 3 630 m², which takes the near-field density from 1.9 tufts/m² (you can see
   * the terrain splat between them from a 1.2 m camera, which is finding 2) to
   * 5.1 tufts/m² ≈ 66 blades/m². The sward ring is new cost and it is stated
   * plainly in the report.
   */
  private initCover(a: BuiltAssets): void {
    const budget = Math.max(0, this.ctx.quality.grassDensity);
    if (budget <= 0 || !a.grassGeo) return;
    const tier = this.ctx.quality.tier;

    // Must track `blades` in the buildTuft calls above, or a ring silently over-
    // or under-spends the quality budget.
    const FINE_BLADES = 13;
    const fine = new CoverRing(G_FINE_CELL, G_FINE_R, 56);
    // 90 000 blades / 13 = 6 923 tufts over 341 cells of 4 m² = 5.1 tufts/m²,
    // 67 blades/m². The old 4 m / 34 m ring put the same budget at 25 blades/m².
    // `G_FINE_R` is picked so this is the same 341 cells and the same K = 20 as
    // the index disc it replaces — density is K/cell², so it is untouched.
    fine.alloc(Math.max(4, Math.round(
      Math.round(budget / FINE_BLADES) / CoverRing.cellCount(G_FINE_CELL, G_FINE_R),
    )));
    this.addRing(fine, a.grassGeo, a.grass.mat, {
      scale0: 0.80, scaleR: 0.55,
      hClass: [0.45, 0.95, 1.55],
      // 1.1 m clears RoadNetwork's SHOULDER_W hardcore and no more, so the sward
      // starts at the edge of the seal rather than a planting margin out.
      // Street venue: the first metres are barrier, pavement and quay — meadow
      // tufts against the armco are the single worst read this subsystem could
      // produce on a harbour circuit, so cover starts past the barrier zone.
      // (The sealed envelope paint rejects most of it anyway; this is the belt
      // to that braces.)
      minClear: this.street ? 2.6 : 1.1, bury: 0.03, densityMul: 1,
    }, 'grass.fine');

    if (a.swardGeo && tier !== 'low') {
      const sward = new CoverRing(G_SWARD_CELL, G_SWARD_R, 20);
      // 12 m cells, so K is instances per 144 m². 10 gives ~0.07/m²; each clump
      // covers ~2.3 m², so ~16 % literal cover, which with the height/scale
      // spread is enough to break the bare-ground read without a fill layer.
      sward.alloc(tier === 'ultra' ? 13 : tier === 'high' ? 10 : 6);
      this.addRing(sward, a.swardGeo, a.sward.mat, {
        scale0: 0.72, scaleR: 0.66,
        hClass: [0.70, 1.05, 1.45],
        // 2.4 m rather than the fine ring's 1.1: a sward clump has a 0.86 m plan
        // radius scaled up to ~1.2 m, and the clearance test is on its *centre*,
        // so anything less and clumps overhang the sealed shoulder.
        minClear: this.street ? 5.0 : 2.4, bury: 0.06, densityMul: 1.35,
      }, 'grass.sward');
    }
    this.gEnabled = this.rings.length > 0;
  }

  private addRing(r: CoverRing, geo: THREE.BufferGeometry, mat: THREE.Material, rule: RingRule, name: string): void {
    r.batch = new Batch(r.actN * r.K, true);
    // GROUND COVER DOES NOT CAST, AND NEVER DID. Both ring layers pass
    // `cast = false` here and their materials are built with `make(..., false)`,
    // so no grass blade has ever been submitted to a cascade. The 90 000-blade
    // budget is a colour-pass cost only.
    r.batch.add(geo, mat, null, this.object, false, name);
    this.batches.push(r.batch);
    this.rings.push(r);
    this.ringRules.push(rule);
  }

  private seedRingSlot(r: CoverRing, rule: RingRule, slot: number, cx: number, cz: number): void {
    const K = r.K;
    const off = slot * K * 16;
    const x0 = cx * r.cell, z0 = cz * r.cell;
    let live = 0;
    let ySum = 0;
    for (let i = 0; i < K; i++) {
      const x = x0 + ih(cx, cz, i * 8 + 1) * r.cell;
      const z = z0 + ih(cx, cz, i * 8 + 2) * r.cell;
      // `roadClear` subtracts the accumulated `roadExtra` planting margin, which
      // is a rule for keeping *trees* out of the run-off and has no business
      // setting where the sward starts; adding it back leaves a clean "metres
      // outside the painted edge" test.
      if (this.roadClear(x, z) + this.roadExtra < rule.minClear) continue;
      // `cover` — the sward is what makes a circuit's mown run-off read as mown
      // rather than as bare dirt, so it is the one thing allowed to stand in it.
      //
      // EXCEPT on the street venue, where there is no mown run-off to keep: the
      // whole envelope is sealed (asphaltRunoffSpeed 0), so the code-3 cover
      // exception is withdrawn (`cover = false` rejects every painted code) and
      // grass can only grow on genuinely natural hillside ground. The quay deck
      // and anything at sea level are rejected outright through Terrain's
      // harbour ducks — grass sprouting from the promenade paving to 100 m out
      // was the recon's single worst predicted read for this circuit.
      if (!this.groundOk(x, z, 0.6, -0.6, 400, !this.street)) continue;
      if (this.street) {
        if (_surf.height < this.seaY + 4.6) continue;
        if (this.harbourWater !== null && this.harbourWater(x, z)) continue;
      }
      // Meadow patchiness from drainage, the biome field, and a decorrelated
      // 90–180 m clump mask. Without the clump term every square metre of
      // grazeable ground gets the same acceptance probability and the result is a
      // uniform lawn.
      const clump = this.clumpAt(x, z, true);
      const md = (0.26 + this.moisture(x, z) * 1.0) * (0.40 + clump * 1.35) * rule.densityMul;
      if (ih(cx, cz, i * 8 + 3) >= md) continue;

      // Three discrete height classes rather than one continuous jitter, and the
      // class is drawn from the clump mask plus a per-tuft roll — so tall
      // tussocks *gather* into rough patches and the short sward holds the gaps
      // between them, which is what a grazed hillside actually looks like.
      const tall = clamp(clump * 1.15 + (ih(cx, cz, i * 8 + 7) - 0.5) * 0.95, 0, 1);
      const hCls = tall < 0.34 ? rule.hClass[0] : tall < 0.78 ? rule.hClass[1] : rule.hClass[2];
      // Plan scale grows with height class but far less than proportionally: a
      // tussock is taller and only a little wider than the sward around it.
      const s = (rule.scale0 + ih(cx, cz, i * 8 + 4) * rule.scaleR) * (0.86 + hCls * 0.18);
      const sy = (0.80 + ih(cx, cz, i * 8 + 5) * 0.42) * clamp(md, 0.7, 1.12) * hCls;
      _v.copy(_surf.normal).lerp(UP, 0.45).normalize();
      _q.setFromUnitVectors(UP, _v);
      _q2.setFromAxisAngle(UP, ih(cx, cz, i * 8 + 6) * TAU);
      _q.multiply(_q2);
      _pos.set(x, _surf.height - rule.bury, z);
      _scale.set(s, sy, s);
      _m.compose(_pos, _q, _scale);
      _m.toArray(r.src, off + live * 16);
      ySum += _surf.height;
      live++;
    }
    r.slotLive[slot] = live;
    r.slotY[slot] = live > 0 ? ySum / live : 0;
    r.slotCX[slot] = cx;
    r.slotCZ[slot] = cz;
  }

  private updateRings(): void {
    const cam = this.ctx.camera.position;
    for (let ri = 0; ri < this.rings.length; ri++) {
      const r = this.rings[ri];
      const b = r.batch;
      if (!b) continue;
      const rule = this.ringRules[ri];
      const camCX = Math.floor(cam.x / r.cell);
      const camCZ = Math.floor(cam.z / r.cell);

      // Reseed stale cells. The first frame seeds everything (still inside boot);
      // afterwards a cap keeps a cell-boundary crossing off the frame budget even
      // at 250 km/h.
      let budget = r.primed ? r.reseedBudget : r.actN;
      for (let k = 0; k < r.actN && budget > 0; k++) {
        const cx = camCX + r.actDX[k];
        const cz = camCZ + r.actDZ[k];
        const slot = r.wrap(cx) * r.n + r.wrap(cz);
        if (r.slotCX[slot] === cx && r.slotCZ[slot] === cz) continue;
        this.seedRingSlot(r, rule, slot, cx, cz);
        budget--;
      }
      r.primed = true;

      const dst = b.data;
      const mid = r.cell * 0.5;
      const cellR = Math.SQRT2 * mid + 1.4 + r.cell * 0.1;
      let cursor = 0;
      for (let k = 0; k < r.actN; k++) {
        const cx = camCX + r.actDX[k];
        const cz = camCZ + r.actDZ[k];
        const slot = r.wrap(cx) * r.n + r.wrap(cz);
        // Skip cells the reseed budget has not caught up with — drawing them
        // would show cover from the far side of the ring.
        if (r.slotCX[slot] !== cx || r.slotCZ[slot] !== cz) continue;
        const live = r.slotLive[slot];
        if (live === 0) continue;
        // Exact nearest-point range test against the real camera position. The
        // active set is sized for the WORST camera position inside its own cell,
        // so for any actual position its outer corner cells are out of range and
        // must not be submitted — that is what makes guaranteeing the radius free
        // rather than a 20 % instance surcharge.
        const x0 = cx * r.cell, z0 = cz * r.cell;
        const nx = cam.x < x0 ? x0 - cam.x : cam.x > x0 + r.cell ? cam.x - x0 - r.cell : 0;
        const nz = cam.z < z0 ? z0 - cam.z : cam.z > z0 + r.cell ? cam.z - z0 - r.cell : 0;
        if (nx * nx + nz * nz > r.drawR2) continue;
        _sphere.center.set(cx * r.cell + mid, r.slotY[slot] + 0.4, cz * r.cell + mid);
        _sphere.radius = cellR;
        if (!_frustum.intersectsSphere(_sphere)) continue;
        // Copy the whole fixed-size block but advance only by the live count: the
        // dead tail is overwritten by the next cell. Zero allocation, one memcpy.
        dst.set(r.view[slot], cursor * 16);
        cursor += live;
      }
      b.setCount(Math.min(cursor, b.capacity));
    }
  }

  /** True once every ring has seeded at least one full pass. */
  private ringsPrimed(): boolean {
    for (let i = 0; i < this.rings.length; i++) if (!this.rings[i].primed) return false;
    return true;
  }

  // ────────────────────────────────────────────────────────────── per frame

  update(dt: number, ctx: GameContext): void {
    const cam = ctx.camera;
    const env = ctx.env.state;

    // ── shared wind / lighting uniforms ──────────────────────────────
    const u = this.u;
    u.uTime.value = ctx.time;
    u.uWindDir.value.set(Math.sin(env.windDirection), Math.cos(env.windDirection));
    // ~0.17 m of tip travel in dead air (≈0.3 m at the palm-frond weights,
    // which is the "stills catch mid-pose variety" target from round 3 — at
    // the old 0.1 floor a calm 17.6 h capture froze every crown within a few
    // centimetres of rest pose and the critic read the vegetation as static
    // geometry), ~0.8 m in a 9 m/s breeze, for a 10 m plant. Beyond that
    // trees start to look like rubber. Rain multiplies the amplitude up to
    // 1.8×: a storm without visible thrash in the vegetation was the "frozen
    // in a storm" critic finding, and weather systems that raise `rain`
    // without raising `windSpeed` must still read as weather.
    u.uWindAmp.value = (0.17 + Math.min(env.windSpeed, 22) * 0.070) * (1 + env.rain * 0.8);
    // A slow global envelope on top of the in-shader travelling waves: gusts
    // come in sets, and the lulls are what make the gusts read.
    u.uGust.value = 0.55 + 0.45 * Math.sin(ctx.time * 0.17) * Math.sin(ctx.time * 0.061 + 1.3);
    u.uCamPos.value.copy(cam.position);
    u.uSunDir.value.copy(env.sunDirection);
    this.sunDir.copy(env.sunDirection);
    // Fold intensity and day/night into the colour so the shader stays branchless.
    u.uSunCol.value.copy(env.sunColor).multiplyScalar(Math.min(env.sunIntensity, 6) * 0.16 * env.daylight);
    this.shadowRange = ctx.quality.shadowDistance;

    // Feeds the per-cascade caster prefix (see SC_BANDS). Floored at 0.18 —
    // below ~10 degrees of elevation the sun is inside the horizon haze and the
    // shadow term has collapsed anyway.
    scSunY = Math.max(0.18, this.sunDir.y);

    if (this.tiled.length === 0 && this.far.length === 0 && !this.gEnabled) return;

    // Scatter runs before the camera rig, so this is last frame's transform.
    // One frame of lag at 60 fps is ~1 m; the frustum margins below absorb it.
    cam.updateMatrixWorld();
    _mInv.copy(cam.matrixWorld).invert();
    _pm.multiplyMatrices(cam.projectionMatrix, _mInv);
    _frustum.setFromProjectionMatrix(
      _pm,
      THREE.WebGLCoordinateSystem,
      (cam as unknown as { reversedDepth?: boolean }).reversedDepth === true,
    );

    const e = cam.matrixWorld.elements;
    _fwd.set(-e[8], -e[9], -e[10]);
    const moved = _v.copy(cam.position).sub(this.lastCam).lengthSq() > 0.36;
    const turned = _fwd.dot(this.lastFwd) < 0.99985;
    // The sun matters because the shadow-dilated cull below depends on it: park
    // the car at dawn and the caster set must still follow the moving sun.
    const sunMoved = this.sunDir.dot(this.lastSunDir) < 0.9995;
    if (moved || turned || sunMoved) {
      this.lastCam.copy(cam.position);
      this.lastFwd.copy(_fwd);
      this.lastSunDir.copy(this.sunDir);
      this.rebuildTiles(cam.position.x, cam.position.z);
      if (this.gEnabled) this.updateRings();
    } else if (this.gEnabled && !this.ringsPrimed()) {
      this.updateRings();
    }

    // The far LOD on its own, much lazier, schedule.
    const farMoved = _v.copy(cam.position).sub(this.farCam).lengthSq() > 16 * 16;
    const farTurned = _fwd.dot(this.farFwd) < 0.9987;   // ~2.9 degrees
    if (farMoved || farTurned || !this.farPrimed) {
      this.farCam.copy(cam.position);
      this.farFwd.copy(_fwd);
      this.farPrimed = true;
      this.rebuildFar(cam.position.x, cam.position.z);
    }
  }

  /** Distance-cull the tile grid, then per-batch frustum-cull and compact. */
  private rebuildTiles(camX: number, camZ: number): void {
    const gn = this.gridN;
    const maxR = this.maxTileRange + TILE;
    const cix = clamp(((camX + this.extent) / TILE) | 0, 0, gn - 1);
    const ciz = clamp(((camZ + this.extent) / TILE) | 0, 0, gn - 1);
    const span = Math.ceil(maxR / TILE);
    const maxR2 = maxR * maxR;
    let vc = 0;
    const cap = this.visTiles.length;
    // Squared distances throughout: Math.hypot is a slow path in V8 and this
    // loop runs a few hundred times a frame.
    //
    // The grid is scanned once PER BAND so the output is sorted into ascending
    // distance shells (see SC_BANDS). That is what makes every batch's compacted
    // buffer a distance-ordered list, and therefore what lets the shadow pass
    // take a prefix of it instead of the whole thing. Four scans of ~290 cells
    // is under 1 200 iterations — a rounding error against the per-instance
    // matrix copy that follows.
    // A tile is banded by its NEAREST possible instance, not by its centre:
    // 34 m is the tile half-diagonal and 10 m covers the instance radius that
    // `tileR` adds on top. Erring towards the near band is the safe direction —
    // it can only submit a caster to a cascade that did not need it, never drop
    // one that did.
    //
    // ─── THE LOWER BOUND OF BAND 0 IS −INFINITY, NOT −1 ────────────────────
    // `dNear` is a tile-centre distance MINUS `bandSlack`, so for any tile near
    // the camera it is NEGATIVE: the tile the camera is standing in has a centre
    // at most 33.9 m away and therefore dNear ≥ −44. With `lo = -1` every such
    // tile failed `dNear > lo` in band 0 and failed `dNear > 96` in every later
    // band, so it was emitted into NO band at all and simply never drawn.
    //
    // That is the whole of the user's "trees and other objects disappear just in
    // front of me". Measured on a 1 800-frame run at 200 km/h (all on screen and
    // inside their own fade band at the moment they were dropped):
    //     pine LOD0   at 21.3 m, 1027 px tall      bush at 12.8 m, 350 px
    //     oak  LOD0   at 25.3 m,  402 px           rock at 17.4 m, 477 px
    //     roadside weeds at 9.0 m, 104 px, on 1 782 of the 1 800 frames
    // A whole 48 m tile of scatter blinked out the moment its centre came within
    // 44 m of the camera and stayed out until the camera had driven past it.
    //
    // The lower bound exists only to stop a tile landing in two bands; band 0 is
    // the nearest band and has nothing below it, so its floor is −Infinity.
    const bandSlack = TILE * 0.708 + 10;
    this.visBandStart[0] = 0;
    for (let band = 0; band < SC_NBANDS; band++) {
      const lo = band === 0 ? -Infinity : SC_BANDS[band - 1];
      const hi = SC_BANDS[band];
      for (let dz = -span; dz <= span && vc < cap; dz++) {
        const jz = ciz + dz;
        if (jz < 0 || jz >= gn) continue;
        const cz = -this.extent + (jz + 0.5) * TILE - camZ;
        const cz2 = cz * cz;
        for (let dx = -span; dx <= span && vc < cap; dx++) {
          const jx = cix + dx;
          if (jx < 0 || jx >= gn) continue;
          const cx = -this.extent + (jx + 0.5) * TILE - camX;
          const d2 = cx * cx + cz2;
          if (d2 > maxR2) continue;
          const dNear = Math.sqrt(d2) - bandSlack;
          if (dNear <= lo || dNear > hi) continue;
          this.visTiles[vc] = jz * gn + jx;
          this.visDist[vc] = d2;
          vc++;
        }
      }
      this.visBandStart[band + 1] = vc;
    }
    this.visCount = vc;

    // How far down-sun a shadow can travel before it leaves the cascade.
    const sunY = Math.max(0.12, this.sunDir.y);
    const shadow2 = this.shadowRange * this.shadowRange;

    for (let bi = 0; bi < this.tiled.length; bi++) {
      const tb = this.tiled[bi];
      const src = tb.src;
      const dst = tb.batch.data;
      const m = src.m;
      const capacity = tb.batch.capacity;
      const limit = tb.range + TILE * 0.75;
      const limit2 = limit * limit;
      const bands = tb.batch.bands;
      let band = 0;
      let c = 0;
      for (let k = 0; k < vc && c < capacity; k++) {
        // `visTiles` is band-major, so crossing a boundary here freezes that
        // band's caster prefix. Cheap: one compare per tile.
        while (band < SC_NBANDS && k >= this.visBandStart[band + 1]) bands[band++] = c;
        if (this.visDist[k] > limit2) continue;
        const t = this.visTiles[k];
        const s = src.tileStart[t];
        const e2 = src.tileStart[t + 1];
        if (s === e2) continue;

        const tx = -this.extent + ((t % gn) + 0.5) * TILE;
        const tz = -this.extent + (((t / gn) | 0) + 0.5) * TILE;
        const r = src.tileR[t] + 2.5;
        _sphere.center.set(tx, src.tileY[t], tz);
        _sphere.radius = r;
        let vis = _frustum.intersectsSphere(_sphere);
        if (!vis && tb.shadowDilate && this.visDist[k] < shadow2) {
          // A tree just outside the view can still throw its shadow across the
          // road in front of the player. Test where that shadow lands.
          const shift = Math.min(140, r * 2 / sunY);
          _sphere.center.set(
            tx - this.sunDir.x * shift,
            src.tileY[t] - this.sunDir.y * shift,
            tz - this.sunDir.z * shift,
          );
          _sphere.radius = r + 4;
          vis = _frustum.intersectsSphere(_sphere);
        }
        if (!vis) continue;

        for (let i = s; i < e2 && c < capacity; i++, c++) {
          const so = i * 16;
          const dof = c * 16;
          dst[dof] = m[so]; dst[dof + 1] = m[so + 1]; dst[dof + 2] = m[so + 2]; dst[dof + 3] = m[so + 3];
          dst[dof + 4] = m[so + 4]; dst[dof + 5] = m[so + 5]; dst[dof + 6] = m[so + 6]; dst[dof + 7] = m[so + 7];
          dst[dof + 8] = m[so + 8]; dst[dof + 9] = m[so + 9]; dst[dof + 10] = m[so + 10]; dst[dof + 11] = m[so + 11];
          dst[dof + 12] = m[so + 12]; dst[dof + 13] = m[so + 13]; dst[dof + 14] = m[so + 14]; dst[dof + 15] = m[so + 15];
        }
      }
      while (band < SC_NBANDS) bands[band++] = c;
      tb.batch.setCount(c);
    }
  }

  /**
   * Cull the billboard LOD. Same tile grid, but over the whole playfield and on
   * the lazy schedule described on `FarBatch` — so the margins have to cover the
   * camera drift since the last rebuild (16 m of travel, 2.9 degrees of yaw)
   * rather than one frame of it.
   *
   * Runs a few times a second, not every frame; the whole point is that the
   * amortised CPU cost is far below the per-frame cost of submitting 250 k
   * horizon triangles that are mostly behind the camera.
   */
  private rebuildFar(camX: number, camZ: number): void {
    if (this.far.length === 0) return;
    const gn = this.gridN;
    for (let bi = 0; bi < this.far.length; bi++) {
      const fb = this.far[bi];
      const src = fb.src;
      const dst = fb.batch.data;
      const m = src.m;
      const capacity = fb.batch.capacity;
      const limit = fb.range + TILE;
      const limit2 = limit * limit;
      let c = 0;
      for (let t = 0; t < src.tileStart.length - 1 && c < capacity; t++) {
        const s = src.tileStart[t];
        const e = src.tileStart[t + 1];
        if (s === e) continue;
        const tx = -this.extent + ((t % gn) + 0.5) * TILE;
        const tz = -this.extent + (((t / gn) | 0) + 0.5) * TILE;
        const dx = tx - camX, dz = tz - camZ;
        const d2 = dx * dx + dz * dz;
        if (d2 > limit2) continue;
        // Dilation: 18 m for the travel allowance, plus 0.06·distance for the
        // yaw allowance (tan 2.9 deg = 0.051, rounded up). At the 1.9 km fade-out
        // that is a 130 m skirt on a 34 m tile, which is generous — and still
        // leaves roughly two thirds of the world outside the frustum.
        _sphere.center.set(tx, src.tileY[t], tz);
        _sphere.radius = src.tileR[t] + 18 + Math.sqrt(d2) * 0.06;
        if (!_frustum.intersectsSphere(_sphere)) continue;
        for (let i = s; i < e && c < capacity; i++, c++) {
          const so = i * 16;
          const dof = c * 16;
          dst[dof] = m[so]; dst[dof + 1] = m[so + 1]; dst[dof + 2] = m[so + 2]; dst[dof + 3] = m[so + 3];
          dst[dof + 4] = m[so + 4]; dst[dof + 5] = m[so + 5]; dst[dof + 6] = m[so + 6]; dst[dof + 7] = m[so + 7];
          dst[dof + 8] = m[so + 8]; dst[dof + 9] = m[so + 9]; dst[dof + 10] = m[so + 10]; dst[dof + 11] = m[so + 11];
          dst[dof + 12] = m[so + 12]; dst[dof + 13] = m[so + 13]; dst[dof + 14] = m[so + 14]; dst[dof + 15] = m[so + 15];
        }
      }
      fb.batch.setCount(c);
    }
  }

  dispose(): void {
    for (let i = 0; i < this.geos.length; i++) this.geos[i].dispose();
    for (let i = 0; i < this.mats.length; i++) this.mats[i].dispose();
    this.geos.length = 0;
    this.mats.length = 0;
    for (let i = 0; i < this.batches.length; i++) this.batches[i].meshes.length = 0;
    this.batches.length = 0;
    this.tiled.length = 0;
    this.far.length = 0;
    this.object.clear();
    for (let i = 0; i < this.rings.length; i++) this.rings[i].release();
    this.rings.length = 0;
    this.ringRules.length = 0;
    this.gEnabled = false;
  }
}

// ─────────────────────────────────────────────────────────── internal types

interface TreeGeo {
  bark: THREE.BufferGeometry;
  foliage: THREE.BufferGeometry | null;
  cards: THREE.BufferGeometry | null;
  radius: number;
  height: number;
}

interface MatPair {
  mat: THREE.MeshStandardMaterial;
  depth: THREE.MeshDepthMaterial | null;
  /** The depth twin's own uniform block, so its fade band can differ. */
  depthU: ScProgramUniforms | null;
  /** Debug label; ends up on every mesh drawn with it, for the perf probes. */
  name: string;
}

interface BuiltAssets {
  lod: { L0: number; L0f: number; L1: number; L1f: number; L2: number; L2f: number };
  barkL0: MatPair;
  barkL1: MatPair;
  canopyL0: MatPair;
  canopyL1: MatPair;
  cardL0: MatPair;
  cardL1: MatPair;
  coniferL0: MatPair;
  coniferL1: MatPair;
  coniferCardL0: MatPair;
  coniferCardL1: MatPair;
  billboard: MatPair;
  billboardC: MatPair;
  bush: MatPair;
  fern: MatPair;
  weed: MatPair;
  grass: MatPair;
  sward: MatPair;
  rock: MatPair;
  trees: { lod0: TreeGeo; lod1: TreeGeo; billboard: THREE.BufferGeometry }[];
  rocks: { geo: THREE.BufferGeometry; radius: number }[];
  bushes: { geo: THREE.BufferGeometry; radius: number; height: number }[];
  fernGeo: { geo: THREE.BufferGeometry; radius: number; height: number } | null;
  weedGeo: THREE.BufferGeometry | null;
  grassGeo: THREE.BufferGeometry | null;
  swardGeo: THREE.BufferGeometry | null;
  foliageCells: number;
  billboardCells: number;
}
