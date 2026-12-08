/**
 * CascadedShadows.ts — cascaded shadow maps for the sun.
 *
 * Design
 * ------
 * `ctx.quality.shadowCascades` DirectionalLights share one direction. Light 0
 * carries the sun's colour and intensity; lights 1..N-1 are black and exist only
 * so three renders their shadow maps for us (that gets us correct per-material
 * depth rendering, alpha-tested foliage, instancing, per-mesh `customDepthMaterial`
 * and `castShadow` culling for free — reimplementing the caster pass by hand
 * would lose all of it, and terrain/scatter both rely on it).
 *
 * A fragment-shader patch of `lights_fragment_begin` then:
 *   - routes cascade 0's shadow term through `csmGetShadow()`, which blends
 *     across all N cascades, and
 *   - skips `RE_Direct` for lights 1..N-1 so their black contribution and BRDF
 *     cost disappear entirely.
 *
 * WHY THIS FILE WAS REWRITTEN (pass 03)
 * -------------------------------------
 * Two review passes shipped with no visible cast shadows anywhere. The previous
 * version sampled through *three's own* shadow plumbing —
 * `directionalShadowMap[i]`, `vDirectionalShadowCoord[i]`,
 * `directionalLightShadows[i]`, `NUM_DIR_LIGHT_SHADOWS` — and guarded itself
 * with `defined( SHADOWMAP_TYPE_BASIC ) && ( NUM_DIR_LIGHT_SHADOWS >= N ) &&
 * !defined( USE_REVERSED_DEPTH_BUFFER )`. Every one of those is a way for the
 * whole cascade sampler to *silently* compile itself out, at which point three's
 * stock sampler runs on cascade 0 alone — a shadow inside a 12 m box around the
 * car and nothing else in the frame. That is exactly the reported symptom, and
 * it is unverifiable from JS.
 *
 * So the sampler no longer touches any of it. It binds its own
 * `sampler2D csmMap[N]` (the shadow depth textures, taken straight off
 * `light.shadow.map.depthTexture`) and its own `mat4 csmMat[N]`
 * (`light.shadow.matrix`, shared by reference so three's per-frame rewrite lands
 * in the uniform for free), and reconstructs world position in the *fragment*
 * from `geometryPosition`. The guard collapses to `#if defined( USE_SHADOWMAP )`
 * — which is true whenever any light in the scene casts — and there is no vertex
 * stage patch at all, so there is nothing left that can quietly no-op.
 *
 * `renderer.shadowMap.type` is also re-asserted every frame: three only creates
 * a *readable* (compareFunction = null, NearestFilter) depth texture when the
 * type is not `PCFShadowMap`, and Environment owns that setting.
 *
 * `Renderer.ts` now sets the same `BasicShadowMap` at renderer creation, and that
 * is correct and welcome. Two independent reasons, neither of them a quality
 * trade: (a) `SHADOWMAP_TYPE_*` is a #define and therefore part of every
 * material's program cache key, so any value in force at `renderer.compile()`
 * other than the steady-state one costs a resident, never-bound program per
 * shadow-receiving material; (b) a *change* of type makes `WebGLShadowMap` throw
 * every `shadow.map` away and allocate new depth textures (`typeChanged` →
 * dispose + realloc), which is precisely the "depth texture was replaced under
 * us" condition the rebind check further down exists to survive. Nothing is lost
 * by it: three's own filter has not run in this project for several passes —
 * the fragment patch routes cascade 0 through `csmGetShadow` and skips
 * `RE_Direct` for cascades 1..N-1 — and no other light in the scene casts, so
 * `BasicShadowMap` is only ever the *storage* format for a map this file filters
 * itself with a 7-tap blocker search and a rotated 4/16-tap Poisson PCSS.
 * `PCFSoftShadowMap` is in any case deprecated in three 0.185 and is silently
 * downgraded to `PCFShadowMap`, i.e. to a comparison sampler this file cannot
 * read raw depth from at all.
 *
 * Per-cascade caster culling
 * --------------------------
 * `WebGLShadowMap.render` is wrapped (and restored in `dispose`) so the cascades
 * can be rendered one at a time with the casters that cannot reach the cascade
 * being rendered hidden for the duration. three still does all the drawing, so
 * depth materials, alpha-tested foliage, instancing and `customDepthMaterial`
 * all keep working; the only thing that changes is which meshes it is handed.
 * See `hookShadowPass` for why three's own per-cascade cull is not enough here
 * and `keepIn` for the test. Nothing about map size, cascade coverage or the
 * sampler is involved — this submits less, it does not look worse.
 *
 * Fitting
 * -------
 * Practical split scheme (log/uniform blend, lambda below). Each slice is fitted
 * with its *bounding sphere*, whose radius depends only on fov/aspect/splits and
 * is therefore constant frame to frame — so texel snapping the centre in light
 * space removes shadow crawl completely. FOV is quantised before fitting because
 * the camera rig drives it with speed, and a continuously changing radius would
 * reintroduce the shimmer snapping just removed.
 *
 * Filtering
 * ---------
 * `renderer.shadowMap.type` is forced to BasicShadowMap so the depth textures
 * are bound as plain `sampler2D` and we can read raw depth. That buys a real
 * PCSS: a 7-tap blocker search (which doubles as a very cheap early-out for
 * fully lit pixels), a penumbra width derived from the receiver-blocker gap and
 * the sun's true angular diameter (0.53 degrees), then a 4- or 16-tap Poisson
 * filter rotated per pixel by blue noise. Contact points come out hard, distant
 * occluders soft.
 *
 * BIASING — WHY THIS WAS WRONG IN PASS 03 (measured, not guessed)
 * --------------------------------------------------------------
 * The sampler itself was fine: shot 09 (sun at 48 deg) came back with a correct
 * cast shadow measuring 49/59/71 against 103/99/101 for the lit tarmac beside it
 * — the right magnitude and the right hue (sky-ambient only). But the same frame
 * showed it *detached* from the tyre, and five of ten frames had no ground
 * shadow at all. Both are the same defect, and it is arithmetic:
 *
 *   noff      = 1.4  * texel * (1 + slope)          slope = tan(angle(n, sun))
 *   depthBias = 0.012 + 0.9 * slope * texel         metres along the light
 *
 * On flat ground a bias `b` metres shortens the shadow by `b / tan(elevation)`.
 * With `slope` itself going as 1/tan(elevation), that is a 1/tan^2 blow-up:
 *
 *   sun elev   cascade 0 loss   cascade 3 loss
 *    54.5 deg      0.04 m           0.45 m
 *    23.4 deg      0.23 m           2.90 m
 *    11.7 deg      0.84 m          10.77 m
 *     4.2 deg      3.09 m          39.94 m
 *
 * Five of the ten scripted shots sit between 4.2 and 23.4 degrees. A car's
 * contact shadow is about a metre wide, and a roadside tree's is tens — so the
 * near shadow vanished and every mid-distance caster lost its whole shadow. That
 * is the reported "half these frames have no sun-cast shadows".
 *
 * The fix is a receiver-plane depth bias (Isidoro 2006): each filter tap is
 * compared against the receiver's *own* depth extrapolated to that tap, not
 * against a globally biased depth. The slope term then only has to cover
 * curvature and caster/receiver LOD mismatch, so it drops by 3x and gets a hard
 * world-space cap, and the normal offset loses its slope factor entirely:
 *
 *   sun elev   cascade 0 loss   cascade 3 loss
 *    54.5 deg      0.03 m           0.05 m
 *    11.7 deg      0.27 m           0.64 m
 *     4.2 deg      0.89 m           2.11 m
 *
 * The derivatives the plane gradient needs are taken in `csmGetShadow`, i.e. in
 * uniform control flow, and the shadow call was hoisted out of three's ternary
 * for the same reason — `dFdx` inside a branch is undefined.
 */
import * as THREE from 'three';
import type { GameContext } from '../core/types';
import { clamp } from '../core/types';
import { textures } from '../core/Textures';

/**
 * Blend of logarithmic and uniform splits. Higher = more resolution up close.
 * 0.95 landed the four splits at roughly 8.5 / 27 / 96 / 420 m — a 12 m box
 * around the car, which is far too tight for a car travelling at 80 m/s (the
 * cascades are fitted during `env.update()`, one subsystem *before* the camera
 * rig moves, so the near slice must carry a frame of lag) and far too tight for
 * a low sun, whose shadow leaves the slice long before it ends. 0.78 gives
 * roughly 26 / 60 / 136 / 420 m at a 40 degree vertical fov; with the uniform
 * 2048 maps that is a 19 mm texel where the car is, a fifth of a tyre contact
 * patch, and 0.32 m at the far edge of the shadow distance.
 */
const SPLIT_LAMBDA = 0.78;
/** Distance at which the first cascade starts; the camera near plane is too tight. */
const SPLIT_NEAR = 0.7;
/**
 * Metres of caster head-room above a cascade slice (trees, buildings, cliffs).
 * Applied per cascade as `min(CASTER_BACKOFF, CASTER_BACKOFF_MIN + 2r)`: a
 * flat 170 m on the near cascade throws away most of its depth precision
 * for casters that cannot possibly be in it.
 */
const CASTER_BACKOFF = 170;
const CASTER_BACKOFF_MIN = 26;

// ── per-cascade caster culling ──────────────────────────────────────────────
/**
 * A bounding box whose Y extent is under 1/FLAT_RATIO of its horizontal span,
 * and which spans at least FLAT_MIN_SPAN metres, is assumed to be displaced in
 * the vertex shader (Terrain's tiles are a flat unit grid scaled to 128 m and
 * pushed up by the height texture, so their geometry box is literally zero
 * metres tall). Its Y extent is replaced by the measured world relief.
 */
const FLAT_RATIO = 40;
const FLAT_MIN_SPAN = 8;
/**
 * Cap on the height-above-ground used to work out how far a caster's shadow can
 * travel. Deliberately generous: the near-side cull only has to reach past the
 * largest `nearSplit` (129 m at ultra) to switch itself off, so a big cap costs
 * a little culling on tall objects and buys immunity from the failure it would
 * otherwise have — a bridge deck 30 m above a valley casts 285 m at a 6 degree
 * sun, and bounding it by the deck's own 3 m thickness would have deleted that
 * shadow. Height is measured from the ground under the caster, not from the
 * caster's own box, for exactly that reason.
 */
const REACH_H_CAP = 200;
/** tan(5.1 deg): the sun is below the shadow-casting threshold under this. */
const REACH_TAN_FLOOR = 0.09;
/** Hard ceiling on the reach term, metres. */
const REACH_CAP = 900;
/**
 * Safety factor and absolute margin on the near-side test, and the reason both
 * are here rather than a bare `height / tan(elevation)`.
 *
 * `height / tan(elevation)` is the shadow's length on a *horizontal* receiver.
 * On ground that falls away from the sun the shadow is longer, and as the slope
 * approaches the sun's own elevation it is unbounded — so the bare form has a
 * worst case that cannot be written down, which is not something to ship on the
 * strength of it looking right in one frame. Audited over the caster set, the
 * near-side test rejects **zero** casters that the box test does not already
 * reject, so a 3x factor and a 12 m floor cost nothing measurable today and
 * leave the test as what it is actually for: a guard against a large caster
 * parked in front of the camera being redrawn into all four cascades, which is
 * the state this file was in before VehicleModel grew a shadow proxy.
 */
const REACH_SAFETY = 3;
const REACH_MARGIN = 12;
/** 8 floats per caster: px py pz (light space) ex ey ez (extents) dMax reachH. */
const CASTER_STRIDE = 8;

/**
 * `THREE.Light` does not declare `shadow` — only the subclasses that have one do
 * — but `WebGLShadowMap.render` is typed as taking plain `Light[]`, so the array
 * we are handed has to be read through this.
 */
type ShadowLight = THREE.Light & { shadow?: THREE.LightShadow };
/** tan of the solar angular radius — the physical penumbra slope. */
const SUN_TAN = 0.00465;
/** Degrees to radians, for the one-shot diagnostic below. */
const DEG6 = Math.PI / 180;

const POISSON_16 = `vec2[16](
  vec2(-0.94201624, -0.39906216), vec2( 0.94558609, -0.76890725),
  vec2(-0.09418410, -0.92938870), vec2( 0.34495938,  0.29387760),
  vec2(-0.91588581,  0.45771432), vec2(-0.81544232, -0.87912464),
  vec2(-0.38277543,  0.27676845), vec2( 0.97484398,  0.75648379),
  vec2( 0.44323325, -0.97511554), vec2( 0.53742981, -0.47373420),
  vec2(-0.26496911, -0.41893023), vec2( 0.79197514,  0.19090188),
  vec2(-0.24188840,  0.99706507), vec2(-0.81409955,  0.91437590),
  vec2( 0.19984126,  0.78641367), vec2( 0.14383161, -0.14100790)
)`;

const _fwd = new THREE.Vector3();
const _centre = new THREE.Vector3();
const _bx = new THREE.Vector3();
const _by = new THREE.Vector3();
const _bz = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _tmp = new THREE.Vector3();

export class CascadedShadows {
  readonly group = new THREE.Group();
  readonly lights: THREE.DirectionalLight[] = [];
  /** False when the shader patch could not be built for the installed three. */
  readonly supported: boolean;

  readonly cascades: number;
  private readonly mapSizes: number[] = [];
  private readonly intervals: number[] = [];
  private readonly radii: number[] = [];
  private readonly nears: number[] = [];
  private readonly backoffs: number[] = [];
  private readonly fars: Float32Array;
  private readonly bands: Float32Array;
  private readonly texelWorld: Float32Array;
  private readonly depthRange: Float32Array;
  /** 1 / shadowMapSize per cascade, flat xy pairs. */
  private readonly mapTexel: Float32Array;
  /** Bound straight to `light.shadow.map.depthTexture`; null until allocated. */
  private readonly maps: (THREE.Texture | null)[] = [];
  /** Bound by reference to `light.shadow.matrix` — three rewrites it in place. */
  private readonly matrices: THREE.Matrix4[] = [];

  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly chunkPatch: string | null;
  private readonly patched = new WeakSet<THREE.Material>();

  // ── per-cascade caster culling ────────────────────────────────────────────
  /** Set false to submit the whole caster set to every cascade (A/B switch). */
  cullCasters = true;
  /** Light-space centre of each cascade box, 3 floats per cascade. */
  private readonly centreLS: Float32Array;
  /** View depth at which each cascade starts contributing (weight leaves 0). */
  private readonly nearSplit: Float32Array;
  /** Camera position/forward the cascades were fitted against this frame. */
  private readonly fitPos = new THREE.Vector3();
  private readonly fitFwd = new THREE.Vector3(0, 0, 1);
  /** Light-space basis this frame's centres are expressed in. */
  private readonly basisX = new THREE.Vector3(1, 0, 0);
  private readonly basisY = new THREE.Vector3(0, 1, 0);
  private readonly basisZ = new THREE.Vector3(0, 0, 1);
  /** 1 / tan(sun elevation), clamped — how far a shadow runs per metre of height. */
  private reachScale = 1 / REACH_TAN_FLOOR;
  private casterObjs: THREE.Object3D[] = [];
  private casterData = new Float32Array(512 * CASTER_STRIDE);
  private casterCount = 0;
  private hiddenObjs: THREE.Object3D[] = [];
  private hiddenCount = 0;
  private readonly mineLights: THREE.Light[] = [];
  private readonly otherLights: THREE.Light[] = [];
  private readonly oneLight: THREE.Light[] = [];
  private readonly lightSet = new Set<THREE.Light>();
  private shadowMapRef: THREE.WebGLShadowMap | null = null;
  private origShadowRender:
    | ((shadowsArray: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera) => void)
    | null = null;
  /** The exact function we installed, so dispose only un-installs its own. */
  private installedHook:
    | ((shadowsArray: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera) => void)
    | null = null;
  /** World Y range of the displaced ground, measured once from ITerrain. */
  private groundMidY = 0;
  private groundHalfY = 0;
  private groundKnown = false;
  private groundProbeTries = 0;
  /** Draws kept / rejected per cascade on the last pass — read by probes. */
  readonly kept = new Int32Array(4);
  readonly rejected = new Int32Array(4);
  private cullReported = 0;

  private lastTanHalf = -1;
  private warmup = 0;
  private noiseSize = 128;
  /** Art dial, folded with the maps-ready gate into `csmIntensity`. */
  private artIntensity = 1;
  private mapsReady = false;
  private readyWait = 0;
  private reported = false;

  constructor(private ctx: GameContext) {
    this.cascades = clamp(Math.round(ctx.quality.shadowCascades) || 3, 1, 4);
    const n = this.cascades;
    const base = ctx.quality.shadowMapSize;
    // Uniform 2048 cap, which on `ultra` replaces [3072, 3072, 2048, 1536].
    // Two reasons, both measured:
    //  - Fill. That layout is 25.5 Mtexel of depth per frame; this one is 16.8,
    //    a 34% cut. At 31 fps against a 60 target that pays for the receiver-plane
    //    gradient below several times over.
    //  - Resolution where it was actually missing. The far cascade's texel drops
    //    from 0.43 m to 0.32 m, and it is the far cascades — a 330 m radius over
    //    a 284 m slice — that had no usable shadow at all. Cascade 0 goes from a
    //    12.9 mm to a 19.3 mm texel, still a fifth of a tyre contact patch.
    // Far cascades taper: 2 and 3 cover 60–660 m, where a texel is 0.2–0.4 m
    // and the PCSS filter spans several of them anyway — halving cascade 3 and
    // taking a quarter off cascade 2 cuts the caster pass's depth fill from
    // 16.8 to 11.8 Mtexel (−30%) for a far-field texel that goes 0.32 → 0.64 m,
    // still under the softness the filter applies out there.
    //
    // Measured with tools/probeShadowAB.mjs (alternating arms, one browser,
    // pinned pixel ratio): ~0.7 ms/frame at 1080p — real but modest, so this is
    // kept for being free, not transformative. Two things the same probe
    // DISPROVED, recorded so nobody chases them again: (a) replacing the far
    // cascades' 7-tap blocker + 4/16-tap PCSS with a flat 5-tap sampler saved
    // −0.19 ms, i.e. nothing — receiver taps on cascades 2..3 are not where the
    // frame goes; (b) probe4's "shadows OFF = 11.9 ms" row is not reproducible
    // by any in-system lever — that toggle recompiles every material without
    // USE_SHADOWMAP, so it removes the sampler from every program (register
    // pressure and all), not just the work the sampler does.
    // `?csmbig=1` restores the uniform 2048 layout for A/B probing.
    const bigMaps =
      typeof location !== 'undefined' && /[?&]csmbig=1/.test(location.search);
    const caps = bigMaps
      ? [Math.min(base, 2048), Math.min(base, 2048), Math.min(base, 2048), Math.min(base, 2048)]
      : [Math.min(base, 2048), Math.min(base, 2048), Math.min(base, 1536), Math.min(base, 1024)];
    // Re-render stagger. Cascade 0 now covers ~26 m rather than ~8.5 m, so its
    // caster list is much bigger and its contents are a strict subset of
    // cascade 1's — paying for both at full rate would be the same geometry
    // twice, every frame. Cascade 1 drops to 30 Hz, which costs a one-frame lag
    // on a moving caster 30-60 m away and buys back more than the near cascade's
    // growth. Frusta do not move on skipped frames, so map and matrix always
    // agree; `computeSplits` pads the radius of every throttled cascade for the
    // camera motion in between.
    const ivs = [1, 2, 3, 4];
    for (let i = 0; i < n; i++) {
      this.mapSizes.push(caps[i]);
      this.intervals.push(ivs[i]);
      this.maps.push(null);
    }
    this.fars = new Float32Array(n);
    this.centreLS = new Float32Array(n * 3);
    this.nearSplit = new Float32Array(n);
    this.bands = new Float32Array(n);
    this.texelWorld = new Float32Array(n);
    this.depthRange = new Float32Array(n);
    this.mapTexel = new Float32Array(n * 2);

    // Raw depth reads are only possible with a non-comparison sampler.
    ctx.renderer.shadowMap.enabled = true;
    ctx.renderer.shadowMap.type = THREE.BasicShadowMap;

    const noise = textures.blueNoise(this.noiseSize);

    this.uniforms = {
      csmFar: { value: this.fars },
      csmBand: { value: this.bands },
      csmTexelWorld: { value: this.texelWorld },
      csmDepthRange: { value: this.depthRange },
      csmMapTexel: { value: this.mapTexel },
      csmMap: { value: this.maps },
      csmMat: { value: this.matrices },
      csmSunDirView: { value: new THREE.Vector3(0, 1, 0) },
      csmNoise: { value: noise },
      csmNoiseSize: { value: new THREE.Vector2(1 / this.noiseSize, 1 / this.noiseSize) },
      /**
       * Penumbra multiplier over the physically correct value (art control).
       * 1.35 keeps distant occluders soft while contact points stay at the
       * filter's minimum.
       */
      csmSoftness: { value: 1.35 },
      csmIntensity: { value: 0 },
      /**
       * Fraction of the *indirect* stack (hemisphere/ambient, IBL diffuse and —
       * at 60% weight — IBL specular) that a fully cast-shadowed pixel loses.
       *
       * WHY THIS EXISTS — the pass-09 measurement. probe27 proved the cast-shadow
       * term is real (car + guardrail masks with several % coverage at a 20 deg
       * sun), yet every low-sun frame measures "no shadow": at a 7 deg sun the
       * direct term on a *horizontal* receiver is sunI * sin(7 deg) ≈ 0.25
       * against ~0.2 of sky ambient, so deleting 100% of the direct changes the
       * road by well under half a stop — physically correct and visually
       * nothing. Real ground shadows at golden hour read because the shadowed
       * strip also loses most of its *sky* view to the caster standing in it
       * (and because film/game tone curves exaggerate it). This term models that
       * sky occlusion: inside a cast shadow the ambient drops too, which is what
       * turns "a few RGB values" into a legible dark streak with the sky-blue
       * hue that shadow cores actually have.
       *
       * Driven per-frame by Environment (sun altitude / weather); 0 disables.
       * Specular is only dimmed at 0.6 weight so shaded paint keeps a readable
       * sky reflection instead of going matte black.
       */
      csmAmbientOcc: { value: 0 },
      /**
       * Constant depth bias in metres — depth quantisation and rasterisation
       * error only. Everything that used to be piled on top of this is now the
       * receiver-plane gradient's job.
       */
      csmBiasWorld: { value: 0.0045 },
      /**
       * Residual slope-scaled depth bias, in texels of world size. Covers what
       * the plane gradient cannot: receiver curvature inside one filter kernel,
       * and the depth mismatch between a terrain LOD that casts and the finer LOD
       * that receives. Was 0.9 with no cap; 0.30 with a hard cap in metres below.
       */
      csmSlopeBias: { value: 0.22 },
      /**
       * Hard ceiling on the slope term, metres. 1/tan(elev) has no ceiling.
       *
       * 0.09 -> 0.035. Every metre of depth bias costs b/tan(elevation) metres of
       * shadow on flat ground, so at the 6-7 degree sun of the golden-hour and
       * dawn shots this one term was moving the leading edge of every contact
       * shadow 0.86 m away from its caster. The review's first blocker is a car
       * whose shadow does not touch its own tyres; this is where most of that gap
       * came from, and the receiver-plane gradient below already covers what the
       * slope term was originally for.
       */
      csmSlopeCap: { value: 0.035 },
      /**
       * Caster/receiver mesh-mismatch allowance, in cascade texels.
       *
       * The receiver-plane gradient cancels the receiver's own depth ramp across
       * the kernel exactly, but it cannot see a *constant* offset between the
       * mesh that cast and the mesh that receives — and Terrain deliberately has
       * one: `Terrain.place()` lets a 128 m tile of 4 m quads cast shadow onto
       * ground the camera sees as 1 m leaves, and says in as many words that it
       * is relying on the depth bias to absorb it. Scaling that allowance by the
       * cascade texel puts it where the coarse tiles actually are (0.23 m in the
       * far cascade) and keeps it out of cascade 0 (0.013 m), which is the only
       * place a contact shadow lives. Flat constants cannot do both.
       */
      csmLodBias: { value: 0.42 },
      /**
       * Normal-offset bias, in cascade texels — no slope factor. Slope scaling
       * here is what peter-panned every low-sun shadow: on flat ground the offset
       * is almost entirely along the light, so it shortens the shadow by
       * offset/tan(elevation) and the slope factor is itself 1/tan(elevation).
       */
      csmNormalBias: { value: 0.80 },
      /**
       * Hard ceiling on the normal offset, metres.
       *
       * 0.06 -> 0.032. Same arithmetic as csmSlopeCap: on flat ground a normal
       * offset is almost entirely along the light, so it shortens the shadow by
       * offset/tan(elevation) — 0.57 m at a 6 degree sun on its own. Together
       * with the slope cap this takes cascade 0's measured peter-pan at 6 degrees
       * from 1.10 m to 0.55 m and cascade 3's from 4.81 m to 2.16 m; the numbers
       * are printed by reportSplits() into the capture report, so a regression is
       * a line in report.json rather than six critics noticing the car floats.
       */
      csmNormalCap: { value: 0.032 },
      /**
       * Ceiling on the receiver-plane depth extrapolation, metres. Bounds the
       * damage when the shading normal (used for the offset) and the geometric
       * plane (used for the gradient) disagree — i.e. on strongly normal-mapped
       * terrain — and when a filter kernel straddles a silhouette.
       */
      csmPlaneCap: { value: 0.55 },
      csmSearchWorld: { value: 0.6 },
      csmMinPen: { value: 0.55 },
      csmMaxPen: { value: 1.1 },
      csmSunTan: { value: SUN_TAN },
    };

    for (let i = 0; i < n; i++) {
      const l = new THREE.DirectionalLight(0xffffff, i === 0 ? 3 : 0);
      l.castShadow = true;
      l.shadow.mapSize.set(this.mapSizes[i], this.mapSizes[i]);
      l.shadow.autoUpdate = false;
      l.shadow.needsUpdate = true;
      // Our sampler does its own biasing; three's would double up.
      l.shadow.bias = 0;
      l.shadow.normalBias = 0;
      l.shadow.intensity = 1;
      l.name = `sunCascade${i}`;
      const cam = l.shadow.camera;
      cam.near = 0.5;
      cam.far = 1000;
      this.lights.push(l);
      this.matrices.push(l.shadow.matrix);
      this.mapTexel[i * 2] = 1 / this.mapSizes[i];
      this.mapTexel[i * 2 + 1] = 1 / this.mapSizes[i];
      this.lightSet.add(l);
      this.group.add(l, l.target);
    }
    this.hookShadowPass();

    this.chunkPatch = this.cascades > 1 ? buildLightsPatch(this.cascades) : null;
    this.supported = this.cascades === 1 || this.chunkPatch !== null;
    if (this.cascades > 1 && !this.supported) {
      // Degrade: keep only cascade 0 lighting/shadowing the scene. `computeSplits`
      // widens that one slice to the whole shadow distance so the frame still
      // reads as lit by a sun rather than by a 26 m spotlight, and three's own
      // sampler takes over — which needs the biases we normally do ourselves.
      for (let i = 1; i < n; i++) {
        this.lights[i].castShadow = false;
        this.lights[i].visible = false;
      }
      this.lights[0].shadow.bias = -0.0006;
      this.lights[0].shadow.normalBias = 0.35;
      console.warn('[CascadedShadows] lights_fragment_begin patch unavailable; using 1 cascade.');
    }
  }

  /** Effective cascade count after any fallback. */
  get activeCascades(): number {
    return this.supported ? this.cascades : 1;
  }

  setIntensity(v: number) {
    this.artIntensity = v;
    this.uniforms.csmIntensity.value = this.mapsReady ? v : 0;
  }

  /**
   * How much ambient/indirect light a cast shadow removes (see the uniform's
   * doc block). Owned by Environment, which scales it with sun altitude and
   * weather so it self-extinguishes exactly when the direct sun does — that
   * guard matters, because when the sun drops below the casting threshold the
   * maps stop updating and a non-zero value here would project *stale* shadows
   * into the ambient. `csmIntensity` (which gates the whole sampler at 0 until
   * the maps exist) multiplies the shadow term itself, so mapsReady is already
   * covered: shadowFrag is identically 1 while csmIntensity is 0.
   */
  setAmbientOcclusion(v: number) {
    this.uniforms.csmAmbientOcc.value = clamp(v, 0, 0.85);
  }

  /** Sun colour/intensity ride on cascade 0 only; the rest stay black. */
  setSun(color: THREE.Color, intensity: number) {
    this.lights[0].color.copy(color);
    this.lights[0].intensity = intensity;
  }

  /**
   * Inject the cascade sampler into a lit material. Chains any existing
   * onBeforeCompile; safe to call repeatedly. Fragment stage only — there is no
   * vertex hook to go missing.
   *
   * TIMING. This appends `|csm<N>` to `customProgramCacheKey`, which three reads
   * at *compile* time and files the resulting program under. Call it before the
   * material has ever compiled or it costs a permanently resident, never-bound
   * program (see the WHEN THE PATCH LANDS block in Environment.ts). It has
   * exactly one caller — `Environment.registerMaterial` — which applies the
   * aerial patch and this one in the same tick, deliberately: a material that got
   * one and not the other would compile under a third key, `|aerial` with no
   * `|csm`, which nothing ever asks for again. Do not call this directly.
   */
  patchMaterial(material: THREE.Material): boolean {
    if (!this.supported || this.chunkPatch === null) return false;
    if (this.patched.has(material)) return true;
    const um = material.userData as Record<string, unknown> | undefined;
    if (um && um.noCSM) return false;
    this.patched.add(material);
    const anyMat = material as unknown as {
      onBeforeCompile: (s: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => void;
      customProgramCacheKey?: () => string;
    };
    const prev = anyMat.onBeforeCompile;
    const prevKey = anyMat.customProgramCacheKey;
    const pars = buildFragmentPars(this.cascades);
    const chunk = this.chunkPatch;
    const uniforms = this.uniforms;
    anyMat.onBeforeCompile = (shader, renderer) => {
      if (prev) prev.call(material, shader, renderer);
      if (
        shader.fragmentShader.indexOf('#include <shadowmap_pars_fragment>') < 0 ||
        shader.fragmentShader.indexOf('#include <lights_fragment_begin>') < 0
      ) {
        return;
      }
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <shadowmap_pars_fragment>', '#include <shadowmap_pars_fragment>\n' + pars)
        .replace('#include <lights_fragment_begin>', chunk)
        // Third hook: dim the indirect stack inside cast shadows (the
        // csmAmbientOcc doc block is the why). Runs after lights_fragment_maps
        // has filled irradiance / iblIrradiance / radiance and immediately
        // before RE_Indirect* consumes them. If another subsystem's
        // onBeforeCompile (chained above as `prev`) already consumed the
        // lights_fragment_end include, this replace is a no-op and that
        // material simply keeps direct-only shadowing — degrade, never break.
        .replace('#include <lights_fragment_end>', CSM_AMBIENT_CHUNK);
    };
    anyMat.customProgramCacheKey = () =>
      (prevKey ? prevKey.call(material) : '') + '|csm' + this.cascades;
    material.needsUpdate = true;
    return true;
  }

  /**
   * Re-fit the cascades. `lightDir` points *towards* the light. Allocation-free.
   * Far cascades are refit (and re-rendered) on a stagger; a cascade is only
   * moved on the frames it is re-rendered so map and matrix never disagree.
   */
  update(camera: THREE.PerspectiveCamera, lightDir: THREE.Vector3, frame: number, active: boolean) {
    const n = this.activeCascades;

    // Environment owns renderer.shadowMap.{enabled,type}. Re-assert: three only
    // gives us a readable depth texture (compareFunction null, NearestFilter)
    // when the type is not PCFShadowMap, and a plain assignment of the same
    // value is a no-op inside three, so this costs a comparison.
    const sm = this.ctx.renderer.shadowMap;
    if (sm.type !== THREE.BasicShadowMap) sm.type = THREE.BasicShadowMap;
    if (!sm.enabled) sm.enabled = true;

    // Publish the depth textures the moment three allocates them. Until every
    // cascade has one the sampler must stay off, or it would read an empty 1x1
    // texture (depth 0) and shade the whole near field black.
    if (!this.mapsReady) {
      let ready = true;
      for (let i = 0; i < n; i++) {
        const shadow = this.lights[i].shadow;
        const tex = shadow.map ? shadow.map.depthTexture : null;
        this.maps[i] = tex ?? null;
        if (!tex) {
          ready = false;
          continue;
        }
        // three clamps mapSize down to the driver's max texture size on
        // allocation. Read back what it actually gave us rather than what we
        // asked for: every texel-space quantity in this file depends on it.
        const got = shadow.mapSize.x;
        if (got !== this.mapSizes[i]) {
          this.mapSizes[i] = got;
          this.mapTexel[i * 2] = 1 / got;
          this.mapTexel[i * 2 + 1] = 1 / got;
          this.lastTanHalf = -1; // force a refit so texelWorld follows
        }
      }
      if (ready) {
        this.mapsReady = true;
        this.uniforms.csmIntensity.value = this.artIntensity;
        // Report here, not from computeSplits: three clamps mapSize to the
        // driver's limit on allocation, so only now are the texel figures the
        // ones the shader will actually use.
        this.reportSplits();
      } else if (++this.readyWait === 240) {
        console.warn(
          '[CascadedShadows] no shadow depth texture after 240 frames — the caster ' +
            'pass is not running. Check renderer.shadowMap.enabled and that the ' +
            'cascade lights are still in the scene graph.',
        );
      }
    } else if ((frame & 31) === 0) {
      // Once ready, keep verifying the identity of what we bound. three throws
      // `shadow.map` away and allocates a *new* DepthTexture whenever the shadow
      // type changes or the map is resized; the sampler would then be reading a
      // disposed texture forever, with no error anywhere and no shadows in the
      // frame. Two passes shipped in that state. Four property reads every 32
      // frames is the cost of never shipping it again.
      for (let i = 0; i < n; i++) {
        const shadow = this.lights[i].shadow;
        const tex = shadow.map ? shadow.map.depthTexture : null;
        if (tex !== this.maps[i]) {
          this.maps[i] = tex ?? null;
          if (!tex) {
            this.mapsReady = false;
            this.uniforms.csmIntensity.value = 0;
          }
          console.warn(
            `[CascadedShadows] cascade ${i} depth texture was replaced under us ` +
              '(shadow map resized or renderer.shadowMap.type changed). Rebound.',
          );
        }
      }
    }

    // Direction in view space, for the slope-scaled bias.
    const sv = this.uniforms.csmSunDirView.value as THREE.Vector3;
    sv.copy(lightDir).transformDirection(camera.matrixWorldInverse);

    if (!active) {
      // Sun below the horizon and no moon worth shadowing: stop paying for maps.
      for (let i = 0; i < n; i++) this.lights[i].shadow.needsUpdate = false;
      return;
    }

    // Quantised fov keeps the cascade radii — and therefore the snap grid —
    // stable while the rig breathes the FOV with speed.
    const tanHalf = Math.round(Math.tan((camera.fov * Math.PI) / 360) / 0.02) * 0.02;
    if (tanHalf !== this.lastTanHalf) {
      this.lastTanHalf = tanHalf;
      this.computeSplits(tanHalf, camera.aspect);
      this.warmup = 0;
    }

    camera.getWorldDirection(_fwd);
    // Snapshot the frame the cascades are being fitted against. The per-cascade
    // cull runs later (inside the shadow pass, at the end of the frame) and must
    // measure view depth against the *same* camera the splits were fitted to, or
    // a caster could fall between the two definitions and lose its shadow.
    this.fitPos.copy(camera.position);
    this.fitFwd.copy(_fwd);
    // How far a shadow travels per metre of caster height. lightDir points at the
    // light, so its Y over its horizontal length is tan(elevation).
    const horiz = Math.hypot(lightDir.x, lightDir.z);
    this.reachScale = 1 / Math.max(lightDir.y / Math.max(horiz, 1e-4), REACH_TAN_FLOOR);

    // Light-space basis, matching Matrix4.lookAt(eye, target, up) exactly so our
    // snapping grid is the grid the shadow projection actually uses.
    const vertical = Math.abs(lightDir.y) > 0.995;
    _up.set(0, vertical ? 0 : 1, vertical ? 1 : 0);
    _bz.copy(lightDir);
    _bx.crossVectors(_up, _bz).normalize();
    _by.crossVectors(_bz, _bx);
    this.basisX.copy(_bx);
    this.basisY.copy(_by);
    this.basisZ.copy(_bz);

    for (let i = 0; i < n; i++) {
      const due = this.warmup < 3 || frame % this.intervals[i] === 0;
      const light = this.lights[i];
      if (!due) {
        light.shadow.needsUpdate = false;
        continue;
      }
      const r = this.radii[i];
      const backoff = this.backoffs[i];
      const texel = this.texelWorld[i];

      // Slice bounding-sphere centre, then snapped to the shadow texel grid.
      _centre.copy(camera.position).addScaledVector(_fwd, this.nears[i]);
      let cx = _centre.dot(_bx);
      let cy = _centre.dot(_by);
      const cz = _centre.dot(_bz);
      cx = Math.round(cx / texel) * texel;
      cy = Math.round(cy / texel) * texel;
      this.centreLS[i * 3] = cx;
      this.centreLS[i * 3 + 1] = cy;
      this.centreLS[i * 3 + 2] = cz;
      _centre.set(0, 0, 0).addScaledVector(_bx, cx).addScaledVector(_by, cy).addScaledVector(_bz, cz);

      light.target.position.copy(_centre);
      _tmp.copy(_centre).addScaledVector(lightDir, r + backoff);
      light.position.copy(_tmp);

      const cam = light.shadow.camera;
      cam.up.copy(_up);
      cam.left = -r;
      cam.right = r;
      cam.top = r;
      cam.bottom = -r;
      cam.near = 0.5;
      cam.far = 2 * r + backoff * 2;
      cam.updateProjectionMatrix();
      this.depthRange[i] = cam.far - cam.near;
      light.shadow.needsUpdate = true;
    }
    if (this.warmup < 8) this.warmup++;
  }

  /** Splits, radii and the per-cascade snap grid. Only re-run when fov changes. */
  private computeSplits(tanHalf: number, aspect: number) {
    const n = this.activeCascades;
    const far = Math.max(40, this.ctx.quality.shadowDistance);
    const near = SPLIT_NEAR;
    // k = half-diagonal of the frustum cross-section per unit depth.
    const k = tanHalf * Math.sqrt(1 + aspect * aspect);
    this.radii.length = 0;
    this.nears.length = 0;
    this.backoffs.length = 0;
    for (let i = 0; i < n; i++) {
      const p = (i + 1) / n;
      const log = near * Math.pow(far / near, p);
      const uni = near + (far - near) * p;
      this.fars[i] = SPLIT_LAMBDA * log + (1 - SPLIT_LAMBDA) * uni;
    }
    // Single-cascade fallback: one slice has to carry the whole shadow distance
    // or the frame reads as unlit past a few metres.
    if (n === 1) this.fars[0] = far;
    for (let i = 0; i < n; i++) {
      // 8% of the slice, capped, is a wide enough band to hide the resolution
      // step without wasting two full filter evaluations over a large area.
      const prev = i === 0 ? near : this.fars[i - 1];
      this.bands[i] = Math.min(28, Math.max(1.5, (this.fars[i] - prev) * 0.09));
    }
    for (let i = 0; i < n; i++) {
      const f = this.fars[i];
      const nr = i === 0 ? near : this.fars[i - 1] - this.bands[i - 1];
      // `csmWeight` is identically zero below this depth, so a caster whose
      // shadow lands entirely in front of it cannot darken one sampled pixel of
      // this cascade — see `keepIn`. Taking the *start* of the blend band (not
      // the split) is what stops a culled caster producing a half-weight shadow
      // in the overlap between two cascades.
      this.nearSplit[i] = nr;
      // Minimal sphere enclosing the frustum slice (closed form).
      let c = ((nr + f) * (1 + k * k)) / 2;
      let r: number;
      if (c > f) {
        c = f;
        r = k * f;
      } else {
        r = Math.sqrt(k * k * f * f + (f - c) * (f - c));
      }
      // Throttled cascades are refit less often; pad so the world cannot drift
      // out of coverage between refits at 90 m/s.
      if (this.intervals[i] > 1) r *= 1.07;
      const backoff = Math.min(CASTER_BACKOFF, CASTER_BACKOFF_MIN + 2 * r);
      this.radii.push(r);
      this.nears.push(c);
      this.backoffs.push(backoff);
      this.texelWorld[i] = (2 * r) / this.mapSizes[i];
      this.depthRange[i] = 2 * r + backoff * 2 - 0.5;
    }
  }

  // ───────────────────────────────────────────── per-cascade caster culling
  /**
   * WHY THIS EXISTS — measured, 1920x1080, ultra, chase camera.
   *
   * Before: the four cascades submitted 796k / 805k / 796k / 778k triangles per
   * *rendered* cascade — the same number four times, because they were rendering
   * the same set. Against 1.27M in the colour pass, the shadow pass was 57% of
   * every triangle the frame submitted. Cascade 0 covers a 40 m box and was
   * rasterising 78 terrain tiles, the whole car and 320k triangles of props.
   *
   * three DOES frustum-cull the caster pass, per shadow camera — but only for
   * objects with `frustumCulled === true` (WebGLShadowMap.renderObject:
   * `( ! object.frustumCulled || _frustum.intersectsObject( object ) )`). Every
   * large caster in this world opts out of that, each for a good reason of its
   * own: Terrain culls against its own min/max pyramid, Scatter's instance buffer
   * is compacted so three's bounding sphere would be stale, Traffic's instances
   * are spread over a 10 km circuit, VehicleModel's car is always on screen. Each
   * of those is a correct decision about the *colour* pass, and each of them also
   * switches off the only per-cascade cull three has.
   *
   * So the cull happens here instead. three's shadow pass is wrapped, the
   * cascades are pulled out of the light array and rendered one at a time, and
   * between them the casters that cannot reach the cascade being rendered are
   * hidden. three still does everything else — depth materials, alpha-tested
   * foliage, instancing, `customDepthMaterial`, the map allocation — because it
   * is still three's own `WebGLShadowMap.render` doing the drawing. Nothing about
   * the maps, their size, their coverage or the sampler changes; the only
   * difference is which meshes are handed to them.
   *
   * The test is a light-space AABB against the cascade's ortho box, which is
   * strictly tighter than the bounding *sphere* three would have used (a 400 m
   * merged guardrail run is a 200 m sphere and a 400 x 2 x 2 m box), plus a
   * near-side slice test that removes casters whose shadow lands entirely in
   * front of the depth at which the cascade starts being sampled.
   */
  private hookShadowPass() {
    const sm = this.ctx.renderer.shadowMap;
    if (this.origShadowRender || typeof sm.render !== 'function') return;
    this.shadowMapRef = sm;
    this.origShadowRender = sm.render;
    const hook = (shadowsArray: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera) =>
      this.renderShadowPass(shadowsArray, scene, camera);
    this.installedHook = hook;
    sm.render = hook;
  }

  /**
   * Runs in place of `WebGLShadowMap.render`, at exactly the point in
   * `WebGLRenderer.render` three would have run it — after `updateMatrixWorld`,
   * so every caster's transform is final, and after the render list is built, so
   * the `visible` flags toggled here cannot reach the colour pass.
   */
  private renderShadowPass(
    shadowsArray: THREE.Light[],
    scene: THREE.Scene,
    camera: THREE.Camera,
  ) {
    const orig = this.origShadowRender;
    const sm = this.shadowMapRef;
    if (!orig || !sm) return;
    if (shadowsArray.length === 0 || sm.enabled === false) {
      orig.call(sm, shadowsArray, scene, camera);
      return;
    }

    // Split: our cascades, and anybody else's shadow-casting light (which keeps
    // three's stock behaviour untouched).
    this.mineLights.length = 0;
    this.otherLights.length = 0;
    let due = 0;
    for (let i = 0; i < shadowsArray.length; i++) {
      const l = shadowsArray[i];
      if (this.lightSet.has(l)) {
        this.mineLights.push(l);
        const s = (l as ShadowLight).shadow;
        if (s && s.needsUpdate) due++;
      } else {
        this.otherLights.push(l);
      }
    }
    if (this.otherLights.length > 0) orig.call(sm, this.otherLights, scene, camera);
    if (this.mineLights.length === 0) return;
    if (!this.cullCasters || due === 0) {
      orig.call(sm, this.mineLights, scene, camera);
      return;
    }

    this.collectCasters(scene);
    for (let i = 0; i < this.mineLights.length; i++) {
      const light = this.mineLights[i];
      const shadow = (light as ShadowLight).shadow;
      if (!shadow || !shadow.needsUpdate) continue;
      const ci = this.lights.indexOf(light as THREE.DirectionalLight);
      this.oneLight.length = 0;
      this.oneLight.push(light);
      try {
        if (ci >= 0) this.applyCull(ci);
        orig.call(sm, this.oneLight, scene, camera);
      } finally {
        this.restoreCull();
      }
    }
    if (this.cullReported <= 240 && ++this.cullReported === 240) this.reportCull();
  }

  /**
   * Flatten the scene's shadow casters into `casterData`, once per shadow pass.
   * Every quantity the per-cascade test needs is view- and light-space, and the
   * basis is shared by all four cascades, so this runs once and each cascade
   * then costs four comparisons per caster.
   *
   * Anything whose bounds cannot be trusted is simply not recorded, and an
   * unrecorded object is never hidden — the failure mode of this whole path is
   * "submits as much as it did before", never "loses a shadow".
   */
  private collectCasters(root: THREE.Object3D) {
    if (!this.groundKnown) this.probeGroundRange();
    this.casterCount = 0;
    this.walk(root);
  }

  private walk(o: THREE.Object3D) {
    if (o.visible === false) return;
    if (o.castShadow) {
      const a = o as unknown as { isMesh?: boolean; isLine?: boolean; isPoints?: boolean };
      if (a.isMesh || a.isLine || a.isPoints) this.record(o);
    }
    const ch = o.children;
    for (let i = 0; i < ch.length; i++) this.walk(ch[i]);
  }

  private record(o: THREE.Object3D) {
    const a = o as unknown as {
      isInstancedMesh?: boolean;
      isBatchedMesh?: boolean;
      geometry?: THREE.BufferGeometry;
      boundingBox?: THREE.Box3 | null;
      computeBoundingBox?: () => void;
    };
    let box: THREE.Box3 | null = null;
    if (a.isInstancedMesh || a.isBatchedMesh) {
      // The per-object box covers the instances, not the prototype geometry —
      // but it is computed once and never refreshed, so it is only meaningful
      // for a mesh whose owner has left `frustumCulled` on, i.e. has asserted
      // that three's own culling may use it. Scatter (compacted buffer) and
      // Traffic (instances driving round a circuit) both opt out, and are
      // therefore never culled here.
      if (!o.frustumCulled) return;
      if (a.boundingBox == null && a.computeBoundingBox) a.computeBoundingBox();
      box = a.boundingBox ?? null;
    } else {
      const g = a.geometry;
      if (!g) return;
      if (g.boundingBox === null) g.computeBoundingBox();
      box = g.boundingBox;
    }
    if (!box) return;

    const lx = (box.min.x + box.max.x) * 0.5;
    const ly = (box.min.y + box.max.y) * 0.5;
    const lz = (box.min.z + box.max.z) * 0.5;
    let hx = (box.max.x - box.min.x) * 0.5;
    let hy = (box.max.y - box.min.y) * 0.5;
    let hz = (box.max.z - box.min.z) * 0.5;
    if (!(hx >= 0) || !(hy >= 0) || !(hz >= 0)) return;

    const e = o.matrixWorld.elements;
    let wx = e[0] * lx + e[4] * ly + e[8] * lz + e[12];
    let wy = e[1] * lx + e[5] * ly + e[9] * lz + e[13];
    let wz = e[2] * lx + e[6] * ly + e[10] * lz + e[14];
    const m0 = Math.abs(e[0]), m4 = Math.abs(e[4]), m8 = Math.abs(e[8]);
    const m1 = Math.abs(e[1]), m5 = Math.abs(e[5]), m9 = Math.abs(e[9]);
    const m2 = Math.abs(e[2]), m6 = Math.abs(e[6]), m10 = Math.abs(e[10]);
    const ax = m0 * hx + m4 * hy + m8 * hz;
    const ay = m1 * hx + m5 * hy + m9 * hz;
    const az = m2 * hx + m6 * hy + m10 * hz;
    hx = ax;
    hy = ay;
    hz = az;

    // Vertex-displaced ground: the geometry box is flat, the mesh is not.
    //
    // The horizontal half of the box is still exact — nothing displaces X or Z —
    // so only Y has to be replaced. Terrain publishes a per-tile `boundingSphere`
    // (three's documented `Frustum.intersectsObject` extension point) which knows
    // the tile's real relief; using its Y range and this box's XZ range gives a
    // bound tighter than either on its own, and both are valid, so their
    // intersection is valid. Anything that does not publish one falls back to the
    // measured world relief, which is loose but cannot be wrong.
    if (hy * FLAT_RATIO < Math.max(hx, hz) && Math.max(hx, hz) >= FLAT_MIN_SPAN) {
      const sph = (o as unknown as { boundingSphere?: THREE.Sphere | null }).boundingSphere;
      if (sph) {
        const s = o.matrixWorld.getMaxScaleOnAxis();
        wy = sph.center.x * e[1] + sph.center.y * e[5] + sph.center.z * e[9] + e[13];
        hy = sph.radius * s;
      } else if (this.groundKnown) {
        wy = this.groundMidY;
        hy = this.groundHalfY;
      } else {
        return; // no relief bound available yet — never cull it
      }
    }

    // How high the top of this caster stands over the ground beneath it. This,
    // not the caster's own thickness, is what sets how far its shadow runs.
    const terrain = this.ctx.terrain;
    const gy = terrain ? terrain.sampleHeight(wx, wz) : wy - hy;
    let reachH = wy + hy - gy;
    if (!(reachH > 0)) reachH = 0;
    else if (reachH > REACH_H_CAP) reachH = REACH_H_CAP;

    let n = this.casterCount;
    if ((n + 1) * CASTER_STRIDE > this.casterData.length) {
      // Once, at boot. `growCasters` is the only allocation on this path.
      this.growCasters();
    }
    const bx = this.basisX, by = this.basisY, bz = this.basisZ;
    const d = this.casterData;
    const o8 = n * CASTER_STRIDE;
    d[o8] = wx * bx.x + wy * bx.y + wz * bx.z;
    d[o8 + 1] = wx * by.x + wy * by.y + wz * by.z;
    d[o8 + 2] = wx * bz.x + wy * bz.y + wz * bz.z;
    d[o8 + 3] = hx * Math.abs(bx.x) + hy * Math.abs(bx.y) + hz * Math.abs(bx.z);
    d[o8 + 4] = hx * Math.abs(by.x) + hy * Math.abs(by.y) + hz * Math.abs(by.z);
    d[o8 + 5] = hx * Math.abs(bz.x) + hy * Math.abs(bz.y) + hz * Math.abs(bz.z);
    const f = this.fitFwd, p = this.fitPos;
    d[o8 + 6] =
      (wx - p.x) * f.x + (wy - p.y) * f.y + (wz - p.z) * f.z +
      hx * Math.abs(f.x) + hy * Math.abs(f.y) + hz * Math.abs(f.z);
    d[o8 + 7] = reachH;
    this.casterObjs[n] = o;
    this.casterCount = ++n;
  }

  private growCasters() {
    const next = new Float32Array(this.casterData.length * 2);
    next.set(this.casterData);
    this.casterData = next;
  }

  /**
   * Can caster `k` darken a pixel that samples cascade `i`?
   *
   * Three separating-axis tests against the cascade's ortho box (the same box
   * three would have tested, in the same light space), then the near-side slice
   * test: a caster lying entirely closer than `nearSplit[i]` minus the distance
   * its own shadow can travel is shaded by a nearer cascade at every depth this
   * one is sampled at, so its depth here is never read. That last test is what
   * takes the 170k-triangle car out of cascades 1..3, which no box test can do —
   * the cascades are nested spheres and all four of them contain the car.
   */
  private keepIn(i: number, k: number): boolean {
    const d = this.casterData;
    const o8 = k * CASTER_STRIDE;
    const c = this.centreLS;
    const c3 = i * 3;
    const r = this.radii[i];
    if (Math.abs(d[o8] - c[c3]) > r + d[o8 + 3]) return false;
    if (Math.abs(d[o8 + 1] - c[c3 + 1]) > r + d[o8 + 4]) return false;
    if (Math.abs(d[o8 + 2] - c[c3 + 2]) > r + this.backoffs[i] + d[o8 + 5]) return false;
    if (i > 0) {
      const reach = Math.min(REACH_CAP, d[o8 + 7] * this.reachScale) * REACH_SAFETY;
      if (d[o8 + 6] + reach + REACH_MARGIN < this.nearSplit[i]) return false;
    }
    return true;
  }

  private applyCull(i: number) {
    this.hiddenCount = 0;
    let keep = 0;
    const n = this.casterCount;
    for (let k = 0; k < n; k++) {
      if (this.keepIn(i, k)) {
        keep++;
        continue;
      }
      const o = this.casterObjs[k];
      o.visible = false;
      this.hiddenObjs[this.hiddenCount++] = o;
    }
    if (i < 4) {
      this.kept[i] = keep;
      this.rejected[i] = this.hiddenCount;
    }
  }

  private restoreCull() {
    for (let k = 0; k < this.hiddenCount; k++) this.hiddenObjs[k].visible = true;
    this.hiddenCount = 0;
  }

  /**
   * World Y range of the displaced ground, from the public `ITerrain` interface
   * rather than from any assumption about Terrain's internals. Used to give
   * vertex-displaced tiles a Y extent their geometry box does not have.
   */
  private probeGroundRange() {
    // 625 height samples. Bounded, because a terrain that never answers would
    // otherwise repeat them on every frame forever; after this many attempts the
    // flat-box branch simply stops culling, which is the safe direction.
    if (++this.groundProbeTries > 8) {
      this.groundKnown = true;
      this.groundMidY = 0;
      this.groundHalfY = 1e6;
      return;
    }
    const t = this.ctx.terrain;
    if (!t) return;
    const ext = t.extent;
    if (!(ext > 0)) return;
    let lo = Infinity;
    let hi = -Infinity;
    const N = 24;
    for (let i = 0; i <= N; i++) {
      const x = -ext + (2 * ext * i) / N;
      for (let j = 0; j <= N; j++) {
        const h = t.sampleHeight(x, -ext + (2 * ext * j) / N);
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    if (!isFinite(lo) || !isFinite(hi) || hi < lo) return;
    // A 25x25 sweep of the playfield samples every ~167 m, so it walks past
    // peaks and notches. A quarter of the sampled range, floored at 60 m, is the
    // headroom for what it missed — this bound only has to be conservative.
    const pad = Math.max(60, (hi - lo) * 0.25);
    this.groundMidY = (lo + hi) * 0.5;
    this.groundHalfY = (hi - lo) * 0.5 + pad;
    this.groundKnown = true;
  }

  private reportCull() {
    const rows: string[] = [];
    for (let i = 0; i < this.activeCascades; i++) {
      const tot = this.kept[i] + this.rejected[i];
      const pct = tot > 0 ? ((100 * this.kept[i]) / tot).toFixed(0) : '0';
      rows.push(
        `  c${i}: ${this.kept[i]}/${tot} casters submitted (${pct}%)  ` +
          `box ${(2 * this.radii[i]).toFixed(0)}m  nearSplit ${this.nearSplit[i].toFixed(1)}m  ` +
          `every ${this.intervals[i]} frame(s)`,
      );
    }
    console.info(
      '[CascadedShadows] per-cascade caster cull, ground Y ' +
        `${(this.groundMidY - this.groundHalfY).toFixed(0)}..${(this.groundMidY + this.groundHalfY).toFixed(0)}m\n` +
        rows.join('\n'),
    );
  }

  /**
   * One line per cascade, once, into the console the capture harness already
   * records. This is the "debug overlay that visualises cascade coverage" the
   * review asked for, in the form that would actually have caught the bug: the
   * defect was never that a cascade covered the wrong ground, it was that the
   * bias derived from `texel` was metres long. Print the numbers the bias is
   * derived from, and the peter-pan they imply at a low sun, so a regression
   * shows up as a number in report.json rather than as six art directors
   * independently noticing that the car floats.
   */
  private reportSplits() {
    if (this.reported) return;
    this.reported = true;
    const u = this.uniforms;
    const nb = u.csmNormalBias.value as number;
    const nc = u.csmNormalCap.value as number;
    const sb = u.csmSlopeBias.value as number;
    const sc = u.csmSlopeCap.value as number;
    const lb = u.csmLodBias.value as number;
    const cb = u.csmBiasWorld.value as number;
    // 6 degrees: the elevation of the golden-hour and dawn shots, and where the
    // 1/tan(elevation) amplification of any bias is at its most punishing.
    const sin6 = Math.sin(6 * DEG6);
    const tan6 = Math.tan(6 * DEG6);
    const slope6 = Math.sqrt(1 - sin6 * sin6) / Math.max(sin6, 0.15);
    const rows: string[] = [];
    for (let i = 0; i < this.activeCascades; i++) {
      const t = this.texelWorld[i];
      const noff = Math.min(nb * t, nc);
      const zb = cb + lb * t + Math.min(sb * slope6 * t, sc);
      rows.push(
        `  c${i}: far ${this.fars[i].toFixed(1)}m  r ${this.radii[i].toFixed(1)}m  ` +
          `map ${this.mapSizes[i]}  texel ${(t * 1000).toFixed(1)}mm  ` +
          `depthRange ${this.depthRange[i].toFixed(0)}m  ` +
          `shadow shortens ${((noff + zb) / tan6).toFixed(2)}m at a 6deg sun`,
      );
    }
    console.info('[CascadedShadows] ' + this.activeCascades + ' cascades\n' + rows.join('\n'));
  }

  dispose() {
    this.restoreCull();
    // Only un-install if nobody has wrapped us since; restoring blindly would
    // delete a later hook and leave a dead one in the chain.
    if (this.shadowMapRef && this.origShadowRender &&
        this.shadowMapRef.render === this.installedHook) {
      this.shadowMapRef.render = this.origShadowRender;
    }
    this.shadowMapRef = null;
    this.origShadowRender = null;
    this.installedHook = null;
    for (const l of this.lights) {
      l.shadow.dispose();
      this.group.remove(l, l.target);
    }
    this.lightSet.clear();
    this.casterObjs.length = 0;
    this.hiddenObjs.length = 0;
    this.casterCount = 0;
    this.lights.length = 0;
    this.maps.length = 0;
    this.matrices.length = 0;
  }
}

// ─────────────────────────────────────────────────────── shader construction

/**
 * Replaces `#include <lights_fragment_end>`: scales the indirect terms by the
 * recorded cast-shadow fraction before RE_Indirect* consumes them. All the
 * variables touched are declared in lights_fragment_begin's tail (which the
 * lights patch preserves verbatim) under the same RE_Indirect* guards used
 * here, so this compiles for every lit material type. Specular keeps 40% of
 * its environment term inside full shadow — a shaded clearcoat still mirrors
 * the sky in reality; only its energy drops.
 */
const CSM_AMBIENT_CHUNK = /* glsl */ `
#if defined( CSM_ENABLED ) && defined( RE_IndirectDiffuse )
{
	float csmAmb = 1.0 - csmAmbientOcc * ( 1.0 - csmShadowFrag );
	irradiance *= csmAmb;
	iblIrradiance *= csmAmb;
	#if defined( RE_IndirectSpecular )
	float csmAmbSpec = 1.0 - 0.6 * csmAmbientOcc * ( 1.0 - csmShadowFrag );
	radiance *= csmAmbSpec;
	clearcoatRadiance *= csmAmbSpec;
	#endif
}
#endif
#include <lights_fragment_end>
`;

function buildFragmentPars(n: number): string {
  let sel = '';
  for (let i = 0; i < n; i++) {
    sel += `
  {
    float w${i} = csmWeight(${i}, viewDepth);
    if (w${i} > 0.0) {
      total += w${i} * csmShadowAt(csmMap[ ${i} ], csmMat[ ${i} ], csmMapTexel[${i}],
        wp, wn, dwx, dwy, csmTexelWorld[${i}], csmDepthRange[${i}], rot, slope);
      wsum += w${i};
    }
  }`;
  }
  return /* glsl */ `
#define CSM_CASCADES ${n}
// The only thing this sampler needs from three is that *something* in the scene
// casts a shadow, so a depth map exists to bind. Map, matrix, splits and texel
// sizes are all our own uniforms — deliberately, so no combination of three's
// light counts, sampler types or depth conventions can compile the cascade
// sampler out and leave the frame silently unshadowed.
#if defined( USE_SHADOWMAP )
#define CSM_ENABLED

uniform float csmFar[ CSM_CASCADES ];
uniform float csmBand[ CSM_CASCADES ];
uniform float csmTexelWorld[ CSM_CASCADES ];
uniform float csmDepthRange[ CSM_CASCADES ];
uniform vec2 csmMapTexel[ CSM_CASCADES ];
uniform sampler2D csmMap[ CSM_CASCADES ];
uniform mat4 csmMat[ CSM_CASCADES ];
uniform vec3 csmSunDirView;
uniform sampler2D csmNoise;
uniform vec2 csmNoiseSize;
uniform float csmSoftness;
uniform float csmIntensity;
uniform float csmAmbientOcc;
uniform float csmBiasWorld;
uniform float csmSlopeBias;
uniform float csmSlopeCap;
uniform float csmLodBias;
uniform float csmNormalBias;
uniform float csmNormalCap;
uniform float csmPlaneCap;
uniform float csmSearchWorld;
uniform float csmMinPen;
uniform float csmMaxPen;
uniform float csmSunTan;

const vec2 CSM_DISK[16] = ${POISSON_16};

/**
 * The cast-shadow term of THIS fragment's key light, recorded by the patched
 * directional loop (index 0 only) and read again where the indirect terms are
 * assembled, so the ambient can be dimmed inside cast shadows (csmAmbientOcc).
 * A plain global: written before lights_fragment_end runs, 1.0 when the
 * material does not receive shadows or the sampler is gated off.
 */
float csmShadowFrag = 1.0;

vec2 csmRotate(vec2 o, vec2 r) {
  return vec2(o.x * r.x - o.y * r.y, o.x * r.y + o.y * r.x);
}

/** Overlapping fade-in / fade-out ramps whose weights sum to exactly 1. */
float csmWeight(int i, float z) {
  float fadeIn = 1.0;
  if (i > 0) {
    float p = csmFar[i - 1];
    fadeIn = smoothstep(p - csmBand[i - 1], p, z);
  }
  float f = csmFar[i];
  return fadeIn * (1.0 - smoothstep(f - csmBand[i], f, z));
}

/**
 * Depth gradient of the receiver plane in this cascade's shadow-map UV space,
 * i.e. vec2(dz/du, dz/dv).
 *
 * dwx/dwy are the receiver's *geometric* world-space tangents over one pixel of
 * screen space, taken once per fragment by the caller (in uniform control flow —
 * see csmGetShadow). Projecting them through the shadow matrix's linear part
 * gives d(u,v,z) per screen pixel in both directions; inverting the 2x2 du/dv
 * block turns that into dz per unit of UV, which is exactly what a filter tap
 * needs to know how deep the receiver itself is under that tap.
 *
 * The shadow camera is always orthographic, so sm is affine and the rows below
 * are the exact gradients — no perspective correction needed.
 */
vec2 csmPlaneGrad(mat4 sm, vec3 dwx, vec3 dwy) {
  // mat4 is column-major in GLSL: sm[column][row].
  vec3 ru = vec3(sm[0][0], sm[1][0], sm[2][0]);
  vec3 rv = vec3(sm[0][1], sm[1][1], sm[2][1]);
  vec3 rz = vec3(sm[0][2], sm[1][2], sm[2][2]);
  vec2 a = vec2(dot(ru, dwx), dot(rv, dwx));
  vec2 b = vec2(dot(ru, dwy), dot(rv, dwy));
  float det = a.x * b.y - a.y * b.x;
  if (abs(det) < 1e-14) return vec2(0.0);
  float za = dot(rz, dwx);
  float zb = dot(rz, dwy);
  float inv = 1.0 / det;
  return vec2((za * b.y - a.y * zb) * inv, (a.x * zb - za * b.x) * inv);
}

float csmShadowAt(sampler2D map, mat4 sm, vec2 tx, vec3 wp, vec3 wn, vec3 dwx, vec3 dwy,
                  float texelWorld, float depthRange, vec2 rot, float slope) {
  // Normal-offset bias in world space, scaled by this cascade's texel so one
  // number works from a 20 m to a 660 m frustum. NO slope factor: on flat ground
  // this offset is mostly along the light, so it shortens the shadow by
  // noff/tan(elevation), and multiplying it by the slope (which is itself
  // 1/tan(elevation)) is what detached every low-sun shadow from its caster.
  float noff = min(csmNormalBias * texelWorld, csmNormalCap);
  vec4 c4 = sm * vec4(wp + wn * noff, 1.0);
  vec3 co = c4.xyz / c4.w;
  if (co.z >= 1.0 || co.z <= 0.0 || co.x < 0.0 || co.x > 1.0 || co.y < 0.0 || co.y > 1.0) return 1.0;
#ifdef USE_REVERSED_DEPTH_BUFFER
  // Reversed depth stores 1 at the near plane; flip so the rest of this
  // function keeps reading "smaller = closer to the light".
  co.z = 1.0 - co.z;
#endif
  float zRef = co.z - (csmBiasWorld + csmLodBias * texelWorld
                       + min(csmSlopeBias * slope * texelWorld, csmSlopeCap)) / depthRange;

  // Receiver-plane gradient, and the bound on how far it may extrapolate.
  vec2 grad = csmPlaneGrad(sm, dwx, dwy);
  float gcap = csmPlaneCap / depthRange;

  // Blocker search. Doubles as the early-out: fully lit pixels cost 7 taps.
  // The centre tap matters — a ring alone can walk straight past a thin occluder
  // (a guardrail post, a wing mirror, a tyre) that covers the pixel itself.
  float searchTex = clamp(csmSearchWorld / texelWorld, 1.5, 10.0);
  float gapSum = 0.0;
  float cnt = 0.0;
  {
    float d = texture2D(map, co.xy).r;
#ifdef USE_REVERSED_DEPTH_BUFFER
    d = 1.0 - d;
#endif
    if (d < zRef) { gapSum += zRef - d; cnt += 1.0; }
  }
  for (int i = 0; i < 16; i += 3) {
    vec2 o = csmRotate(CSM_DISK[i], rot) * searchTex * tx;
    float zt = zRef + clamp(dot(o, grad), -gcap, gcap);
    float d = texture2D(map, co.xy + o).r;
#ifdef USE_REVERSED_DEPTH_BUFFER
    d = 1.0 - d;
#endif
    if (d < zt) { gapSum += zt - d; cnt += 1.0; }
  }
  if (cnt < 0.5) return 1.0;

  // Penumbra from the mean receiver-to-blocker gap at the sun's angular size.
  float gap = max(gapSum / cnt, 0.0) * depthRange;
  float pen = clamp(gap * csmSunTan * csmSoftness, csmMinPen * texelWorld, csmMaxPen);
  float rTex = clamp(pen / texelWorld, 0.55, 9.0);

  // Sub-texel penumbra — a contact shadow, which is most of the shadowed pixels
  // in any frame with a car in it. All 16 Poisson taps would land inside one
  // texel and return the same value, so four is the same picture for a quarter
  // of the fetches. This is what pays for the plane gradient above.
  if (rTex <= 1.05) {
    float s4 = 0.0;
    for (int i = 0; i < 16; i += 4) {
      vec2 o = csmRotate(CSM_DISK[i], rot) * rTex * tx;
      float zt = zRef + clamp(dot(o, grad), -gcap, gcap);
      float d = texture2D(map, co.xy + o).r;
#ifdef USE_REVERSED_DEPTH_BUFFER
      d = 1.0 - d;
#endif
      s4 += step(zt, d);
    }
    return s4 * 0.25;
  }

  float s = 0.0;
  for (int i = 0; i < 16; i++) {
    vec2 o = csmRotate(CSM_DISK[i], rot) * rTex * tx;
    float zt = zRef + clamp(dot(o, grad), -gcap, gcap);
    float d = texture2D(map, co.xy + o).r;
#ifdef USE_REVERSED_DEPTH_BUFFER
    d = 1.0 - d;
#endif
    s += step(zt, d);
  }
  return s * 0.0625;
}

/**
 * nrmView and viewPos are three's geometryNormal / geometryPosition, i.e. view
 * space. World space is recovered with the transpose trick — a row-vector
 * multiply by viewMatrix is a multiply by its inverse rotation — which needs no
 * varying and therefore no vertex-stage patch.
 *
 * The two dFdx/dFdy pairs are deliberately here rather than inside csmShadowAt:
 * that function is called under an if (w > 0.0) test per cascade, which is
 * non-uniform control flow, and a derivative taken there is undefined. This
 * function is called unconditionally (the patch hoists it out of three's
 * receiveShadow ternary for exactly this reason), so the derivatives are well
 * defined and every cascade shares them.
 */
float csmGetShadow(vec3 nrmView, vec3 viewPos) {
  float viewDepth = -viewPos.z;
  float ndl = clamp(dot(nrmView, csmSunDirView), 0.0, 1.0);
  float slope = sqrt(max(0.0, 1.0 - ndl * ndl)) / max(ndl, 0.15);
  vec3 wp = cameraPosition + (vec4(viewPos, 0.0) * viewMatrix).xyz;
  vec3 wn = normalize((vec4(nrmView, 0.0) * viewMatrix).xyz);
  // Geometric tangents of the receiver over one screen pixel. Immune to normal
  // maps, unlike wn — which is why these, not wn, drive the plane gradient.
  vec3 dwx = dFdx(wp);
  vec3 dwy = dFdy(wp);
  float ang = texture2D(csmNoise, gl_FragCoord.xy * csmNoiseSize).r * PI2;
  vec2 rot = vec2(cos(ang), sin(ang));
  float total = 0.0;
  float wsum = 0.0;
${sel}
  if (wsum <= 0.0) return 1.0;
  return mix(1.0, total / wsum, min(wsum, 1.0) * csmIntensity);
}
#endif
`;
}

/**
 * Rebuild `lights_fragment_begin` from the installed chunk with the directional
 * loop rerouted. Returns null if the chunk no longer matches, which is the
 * signal to fall back to a single cascade.
 */
function buildLightsPatch(n: number): string | null {
  const src: string = (THREE.ShaderChunk as Record<string, string>).lights_fragment_begin;
  if (!src) return null;
  const startMarker = '#if ( NUM_DIR_LIGHTS > 0 ) && defined( RE_Direct )';
  const endMarker = '#if ( NUM_RECT_AREA_LIGHTS > 0 )';
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker);
  if (a < 0 || b < 0 || b < a) return null;

  let block = src.slice(a, b);
  const shadowRe =
    /directLight\.color \*= \( directLight\.visible && receiveShadow \) \? getShadow\([^;]*\) : 1\.0;/;
  const directRe = /RE_Direct\( directLight,[^;]*\);/;
  const shadowLine = block.match(shadowRe);
  const directLine = block.match(directRe);
  if (!shadowLine || !directLine) return null;

  // Cascade 0 is the only directional light carrying radiance, so it is the only
  // one whose shadow term matters; `csmGetShadow` blends every cascade into it.
  // The branch is nested inside three's `UNROLLED_LOOP_INDEX <
  // NUM_DIR_LIGHT_SHADOWS` guard, which is always true for index 0 because
  // cascade 0 always casts and the light sort puts casters first.
  //
  // The call is made unconditionally and only the *result* is selected by the
  // ternary. It reads like a pessimisation and is not: `csmGetShadow` takes
  // screen-space derivatives for the receiver-plane bias, and a derivative
  // evaluated inside a branch is undefined by the spec. Both operands of the
  // original ternary are uniform across the draw (`receiveShadow` is a uniform,
  // `directLight.visible` is set unconditionally true for directional lights), so
  // no shading work is added — the branch never diverged in the first place.
  // Braces scope `csmShadowTerm`: three's loop unroller pastes the body n times
  // into one scope, so an unbraced local would be a redeclaration.
  block = block.replace(
    shadowRe,
    `#if defined( CSM_ENABLED ) && ( UNROLLED_LOOP_INDEX == 0 )
		{
			float csmShadowTerm = csmGetShadow( geometryNormal, geometryPosition );
			csmShadowFrag = ( directLight.visible && receiveShadow ) ? csmShadowTerm : 1.0;
			directLight.color *= csmShadowFrag;
		}
#elif !defined( CSM_ENABLED ) || ( UNROLLED_LOOP_INDEX >= ${n} )
		${shadowLine[0]}
#endif`,
  );
  block = block.replace(
    directRe,
    `#if !defined( CSM_ENABLED ) || ( UNROLLED_LOOP_INDEX == 0 ) || ( UNROLLED_LOOP_INDEX >= ${n} )
		${directLine[0]}
#endif`,
  );
  return src.slice(0, a) + block + src.slice(b);
}
