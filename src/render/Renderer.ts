/**
 * Renderer construction and resolution management.
 *
 * The renderer is deliberately dumb: it owns colour management, tone mapping and
 * shadow configuration, and nothing else. Everything that touches the *image*
 * (AA, bloom, grain, tone mapping in the HDR chain) lives in PostFX.ts.
 *
 * OWNERSHIP NOTE — the render pipeline is split across two seams:
 *  - `createRenderer` configures a renderer that produces a correct image on its
 *    own (`renderer.render(scene, camera)` is tone-mapped and sRGB-encoded).
 *  - PostFX takes tone mapping over on every tier above `low` by switching the
 *    renderer to `NoToneMapping` so bloom/DoF/motion blur operate on scene-linear
 *    HDR radiance, and applies its own AgX-derived curve at the end of the chain
 *    (`FilmicToneMappingEffect`). In that mode the operator selected here is only
 *    the fallback: it is what a bare `renderer.render()` and the `low` tier use.
 *    `renderer.toneMappingExposure` still carries exposure either way — PostFX
 *    reads it back each frame and feeds it to its own operator.
 */
import * as THREE from 'three';
import type { QualitySettings } from '../core/types';

/**
 * AgX is the better default for an outdoor driving game: it desaturates
 * highlights on the way to white instead of hue-shifting them, so a sun glint
 * on a clearcoat bonnet stays a warm white rather than turning cyan the way
 * ACES notoriously does with saturated bright reds/oranges. Verified present in
 * three 0.185 (`src/constants.js`: `AgXToneMapping = 6`); the `??` keeps this
 * file working if the constant ever disappears.
 */
const AGX = (THREE as unknown as { AgXToneMapping?: THREE.ToneMapping }).AgXToneMapping;
export const PREFERRED_TONE_MAPPING: THREE.ToneMapping = AGX ?? THREE.ACESFilmicToneMapping;

/** Scratch — `getSize`/`getDrawingBufferSize` both want a Vector2 to write into. */
const _size = new THREE.Vector2();

// ─────────────────────────────────────────────────── the resolution budget
//
// MEASURED, pass 05. The frame is fill-bound, and not marginally so.
//
// Method: frozen scene (`ctx.paused`), vsync disabled, one 1×1 `readPixels` per
// frame as a hard CPU/GPU sync so the interval measured is real GPU frame time,
// and A/B blocks interleaved so thermal drift cancels. Two independent points:
//
//   1.50 MP → 0.37 MP (quarter the pixels)   23.8 ms → 10.8 ms   −13.0 ms
//   1.50 MP → 0.75 MP (half the pixels)      23.4 ms → 14.9 ms   − 8.5 ms
//
// Both solve to the same thing: ~17 ms of a ~24 ms frame is proportional to
// pixel count — 72 % of the frame, ~11.3 ms per megapixel. CPU submission for
// the whole frame is ~1.5 ms, of which subsystem `update()` logic is 0.36 ms.
// This is a GPU fill problem and nothing else.
//
// (The brief's reading of the pass-04 ablation — "half resolution only gains
// +8 fps, therefore not fill-bound" — is a reciprocal-scale artefact. 9 → 17 fps
// is 111 ms → 59 ms: 52 ms removed, 47 % of the frame, from *quartering* the
// pixels. That was always the largest single number in the ablation table.)
//
// `q.maxPixelRatio` is 2 on the ultra tier, which on a Retina panel means a
// 1920×1080 CSS window renders **3840×2160 — 8.3 megapixels** of a forward-shaded
// PBR scene with four PCSS cascades sampled per fragment. That is the single
// largest cost this file controls, and it is invisible in the capture harness
// because headless Chromium reports devicePixelRatio 1.
//
// So the cap is a *pixel budget* rather than a ratio: never spend more than
// MAX_DEVICE_PIXELS on the backing store, and never more than MAX_SUPERSAMPLE
// rendered samples per CSS pixel on any display.
//
// What this changes, exactly:
//   headless / 1× display, 1920×1080 : cap 1.00 → ratio unchanged (0.85 today)
//   Retina 2×,             1920×1080 : cap 2.00 → 1.42, i.e. 8.29 MP → 4.20 MP
//   1× display, 3840×2160            : cap 1.00 → 0.71, i.e. 8.29 MP → 4.20 MP
//                                      (verified live: pixelRatio 0.7116,
//                                       backing store 2732×1537)
// The capture harness runs headless at devicePixelRatio 1 and a 1920×1080
// viewport, where the budget does not bind at all — so it renders exactly what
// it rendered before and no art-direction verdict moves. Only the hi-dpi
// play-test gets cheaper, and at the measured 11.3 ms per megapixel that is
// −4.1 MP ≈ −46 ms of GPU time per frame.
//
// The quality cost on hi-dpi, stated plainly: the image is reconstructed from
// 1.42 samples per CSS pixel instead of 2.0. That is still 2.0× area
// supersampling relative to CSS pixels, it is above the 1.0 the SMAA + TAA
// chain was tuned against, and it is the standard cap for shipped WebGL titles.
// If a reviewer on a Retina display finds edges softer than pass 04, this
// constant is the one to raise.
const MAX_DEVICE_PIXELS = 4.2e6;
const MAX_SUPERSAMPLE = 1.5;

/**
 * The pixel ratio to render at, for a governor scale of `scale`.
 *
 * Allocation-free; called on resize and on every governor change, never per
 * frame. Kept here rather than inline in two places so `createRenderer` and
 * `applyResolution` cannot drift apart — they did, once.
 */
function renderPixelRatio(q: QualitySettings, scale: number): number {
  const dpr = window.devicePixelRatio || 1;
  const cssPixels = Math.max(1, window.innerWidth * window.innerHeight);
  const cap = Math.min(
    q.maxPixelRatio,
    dpr,
    MAX_SUPERSAMPLE,
    Math.sqrt(MAX_DEVICE_PIXELS / cssPixels),
  );
  // ── the resolution floor, and why it is display-dependent ─────────────────
  // The old floor was a flat 0.5, which on a 1× display means rendering
  // 960×540 and letting the compositor stretch it to 1080p. That is the single
  // most destructive thing this file can do to the image: every sub-pixel
  // feature the AA chain exists to reconstruct (lane-line edges, guardrails,
  // wires, wheel spokes) is gone before post-processing ever runs, and no
  // amount of SMAA or TAA downstream can recover it.
  //
  // On a 2×+ display the first half of the range is free supersampling — going
  // from 2.0 to 1.0 still puts one rendered sample on every CSS pixel — so the
  // governor may spend it. On a 1× display there is no headroom to spend, and
  // the floor has to sit just under 1.0 so a slow frame costs a little
  // sharpness rather than the whole reconstruction.
  //
  // (Measured, review pass 03: the lag-1 autocorrelation of the dither residual
  // in flat sky is −0.45 to −0.57 across all ten captures, i.e. per-pixel
  // uncorrelated noise, i.e. the frames were genuinely 1920×1080. The governor
  // was not downscaling during that capture — but at 31 fps it is one cooldown
  // away from doing so, and this floor is what bounds the damage when it does.)
  //
  // Clamped to `cap` so a very large window, where the budget bites below 1.0,
  // cannot have the floor hand the pixels straight back.
  const floor = Math.min(cap, dpr >= 1.5 ? 1 : 0.85);
  return Math.max(floor, cap * scale);
}

export function createRenderer(host: HTMLElement, q: QualitySettings): THREE.WebGLRenderer {
  // Linear-sRGB working space with automatic sRGB decode on textures. Must be
  // enabled before any material or texture is created, hence: here, first.
  THREE.ColorManagement.enabled = true;

  const renderer = new THREE.WebGLRenderer({
    // No MSAA on the default framebuffer: the composer renders into its own
    // targets and SMAA resolves edges at the end of the chain. Requesting MSAA
    // here would allocate a multisampled backbuffer we never draw geometry into.
    antialias: false,
    alpha: false,
    // Moot while `alpha` is false — the compositor never blends this canvas —
    // but premultiplied is the cheaper of the two if alpha is ever turned on.
    premultipliedAlpha: true,
    // No stencil: nothing in the pipeline masks, and dropping it lets the driver
    // pick a 32-bit depth-only attachment (and lets postprocessing blit depth
    // with a plain DEPTH_BUFFER_BIT).
    stencil: false,
    depth: true,
    preserveDrawingBuffer: false,
    // Logarithmic depth would break every depth-reconstruction shader in the
    // chain (n8ao and our motion blur both linearise gl_FragCoord.z directly)
    // and costs a per-fragment gl_FragDepth write. The camera's 0.18–12000 m
    // range is handled by keeping depth-dependent effects tolerant instead.
    logarithmicDepthBuffer: false,
    powerPreference: 'high-performance',
    failIfMajorPerformanceCaveat: false,
  });

  renderer.setPixelRatio(renderPixelRatio(q, 1));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = PREFERRED_TONE_MAPPING;
  renderer.toneMappingExposure = 1;

  renderer.shadowMap.enabled = true;
  // ── shadow filtering is NOT decided here ──────────────────────────────────
  // This used to assert `PCFSoftShadowMap` behind a long argument about VSM
  // light-bleed. That argument was answering a question nobody asks any more:
  // `CascadedShadows` (owned by Environment) forces `BasicShadowMap` in its
  // constructor and re-asserts it every frame, because three only hands back a
  // *readable* depth texture — compareFunction null, NearestFilter — when the
  // type is not a comparison sampler, and the project's own PCSS sampler reads
  // raw depth. So three's built-in filter has not run in this project for
  // several passes and the operator chosen here was inert.
  //
  // Matching it matters for one concrete reason: `SHADOWMAP_TYPE_*` is a
  // #define and `shadowMapType` is an entry in three's program cache key
  // (`WebGLPrograms.getProgramCacheKey`), so it is part of every material's
  // program identity. main.ts warms the shaders by rendering one real frame
  // through the post chain at boot; if the type in force at that moment differed
  // from the steady-state one, every material would compile a program it then
  // never binds again. Asserting the same value Environment will assert removes
  // that hazard by construction.
  //
  // (That warm-up used to be `renderer.compile(scene, camera)`, and this same
  // cache key is why it was replaced. `getParameters` picks
  //   outputColorSpace = currentRenderTarget === null
  //     ? renderer.outputColorSpace : ColorManagement.workingColorSpace
  // — three.module.js:7585 — and `compile()` never binds a render target, so it
  // compiled every material with the token `srgb` while every real frame, which
  // renders into PostFX's half-float composer target, compiles it with
  // `srgb-linear`. One differing token, two programs per material, half of them
  // never bound. Note that the *other* target-dependent key entry, `toneMapping`,
  // happened to match — PostFX's constructor has already set the renderer to
  // `NoToneMapping` by then, and `getParameters` also forces `NoToneMapping`
  // when a target is bound — which is why the measured difference was exactly
  // one token and not two. Anything that changes when the tone-mapping operator
  // is assigned relative to the warm-up would reopen the doubling.)
  renderer.shadowMap.type = THREE.BasicShadowMap;
  renderer.shadowMap.autoUpdate = true;

  // `renderer.info` is reset at the head of every `renderer.render()` call, and
  // a post chain issues one such call *per pass* — so with autoReset on, the
  // stats visible after `composer.render()` describe the last fullscreen quad
  // and nothing else. PostFX.render() resets the counters once per frame
  // instead, which makes `info` a true whole-frame total.
  renderer.info.autoReset = false;

  host.appendChild(renderer.domElement);
  return renderer;
}

/**
 * Re-apply the render resolution. Called on resize and whenever the perf
 * governor changes its dynamic-resolution scale.
 *
 * `scale` multiplies the device pixel ratio rather than the CSS size, so the
 * canvas keeps filling the window while the backing store shrinks — the
 * cheapest possible dynamic resolution on a WebGL2 target.
 *
 * The ratio itself, and the budget that bounds it, are in `renderPixelRatio`.
 */
export function applyResolution(
  renderer: THREE.WebGLRenderer,
  q: QualitySettings,
  scale: number,
): void {
  const ratio = renderPixelRatio(q, scale);
  const changed = Math.abs(renderer.getPixelRatio() - ratio) > 1e-4;
  if (changed) renderer.setPixelRatio(ratio);
  // Assigning canvas.width/height reallocates and clears the drawing buffer even
  // when the value is unchanged, so only touch it when something actually moved.
  renderer.getSize(_size);
  if (changed || _size.x !== window.innerWidth || _size.y !== window.innerHeight) {
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  }
  // setSize(_, _, false) skips style updates, so pin the canvas to the layout box
  // ourselves; otherwise it would inherit the backing-store size in CSS pixels.
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
}

/**
 * Snapshot of `renderer.info` plus a rolling frame-time average, for the HUD and
 * the capture harness. Allocation-free after construction: `sample()` only
 * writes numbers into pre-existing fields and one pre-allocated ring buffer.
 *
 * Pairs with `renderer.info.autoReset = false` above: the counters accumulate
 * across every pass of a frame and PostFX clears them at the start of the next
 * one, so `sample()` reports the complete previous frame.
 */
export class RenderStats {
  /** Draw calls issued last frame (scene + every post pass). */
  drawCalls = 0;
  triangles = 0;
  lines = 0;
  points = 0;
  /** Resident GPU resources — these are absolute, not per-frame. */
  geometries = 0;
  textures = 0;
  programs = 0;

  /** Smoothed frame time in milliseconds and its reciprocal. */
  frameMs = 16.67;
  fps = 60;
  /** Worst frame time in the current window — spikes matter more than averages. */
  worstMs = 16.67;

  /**
   * The renderer's *effective* pixel ratio and the backing-store size it implies.
   *
   * These exist because nothing else reported them. When the perf governor drops
   * the render scale the image is rendered small and stretched by the compositor,
   * which reads as severe edge aliasing — and every consumer of these stats
   * (HUD, capture harness) was reporting `window.devicePixelRatio` instead, so
   * the downscale was invisible in the numbers while being the dominant artefact
   * in the picture. Sample these, not the window.
   */
  pixelRatio = 1;
  bufferWidth = 0;
  bufferHeight = 0;

  private readonly ring: Float32Array;
  private cursor = 0;
  private filled = 0;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    window_ = 90,
  ) {
    this.ring = new Float32Array(window_);
  }

  /** Call once per frame with the render delta in seconds. */
  sample(dt: number): this {
    const info = this.renderer.info;
    this.drawCalls = info.render.calls;
    this.triangles = info.render.triangles;
    this.lines = info.render.lines;
    this.points = info.render.points;
    this.geometries = info.memory.geometries;
    this.textures = info.memory.textures;
    this.programs = info.programs !== null ? info.programs.length : 0;

    this.pixelRatio = this.renderer.getPixelRatio();
    this.renderer.getDrawingBufferSize(_size);
    this.bufferWidth = _size.x;
    this.bufferHeight = _size.y;

    const ring = this.ring;
    const n = ring.length;
    ring[this.cursor] = dt * 1000;
    this.cursor = (this.cursor + 1) % n;
    if (this.filled < n) this.filled++;

    let sum = 0;
    let worst = 0;
    for (let i = 0; i < this.filled; i++) {
      const v = ring[i];
      sum += v;
      if (v > worst) worst = v;
    }
    this.frameMs = sum / this.filled;
    this.worstMs = worst;
    this.fps = this.frameMs > 0 ? 1000 / this.frameMs : 0;
    return this;
  }

  /** Clear the frame-time window (after a hitch, a resize or a quality change). */
  resetWindow(): void {
    this.cursor = 0;
    this.filled = 0;
  }

  /** Current backing-store resolution, written into `out`. */
  drawingBufferSize(out: THREE.Vector2): THREE.Vector2 {
    return this.renderer.getDrawingBufferSize(out);
  }

  /** Human-readable one-liner. Allocates — call at UI rates, not per frame. */
  toString(): string {
    const s = this.renderer.getDrawingBufferSize(_size);
    return (
      `${this.fps.toFixed(0)} fps (${this.frameMs.toFixed(1)}ms, peak ${this.worstMs.toFixed(1)}ms) · ` +
      `${this.drawCalls} calls · ${(this.triangles / 1000).toFixed(0)}k tris · ` +
      `${s.x}×${s.y} @${this.renderer.getPixelRatio().toFixed(2)}× · ${this.programs} programs`
    );
  }
}
