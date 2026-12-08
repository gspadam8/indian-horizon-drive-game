/**
 * ─────────────────────────────────────────────────────────────────────────────
 * HORIZON DRIVE — MAIN SCREEN (circuit select)
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY THIS EXISTS AND WHY IT IS SHOWN *BEFORE* ANYTHING ELSE
 *
 * Terrain, Scatter and Props are all shaped around the road corridor, and they
 * are built after `RoadNetwork` — so the circuit choice has to be known before
 * `RoadNetwork` is constructed. Rebuilding the world at runtime would mean
 * re-running the whole boot chain behind the player's back. A screen shown
 * before the world builds is the correct design and is far less risky.
 *
 * It resolves and REMOVES ITSELF FROM THE DOM before `initTextures()` runs.
 * That call blocks the main thread for hundreds of milliseconds; anything still
 * animating would freeze mid-motion and read as a hang, so the handover is a
 * clean unmount rather than a fade that overlaps boot work.
 *
 * THE BOOT OVERLAY IS UNDERNEATH IT THE WHOLE TIME. `#boot` paints straight out
 * of the HTML at first paint (it used to start at `opacity: 0` and be revealed
 * from inside `main()`, which made every pre-menu failure a black page and
 * measured a null first-contentful-paint). This screen mounts opaque at
 * z-index 200 over it, marks it aria-hidden while it owns the viewport, and
 * fades out over it — so the cross-fade is free and there is never a dark gap.
 *
 * WHAT IT MAY IMPORT
 *
 * The circuit catalogue, the HUD's two font stacks (via `mainScreenStyles`),
 * and — since the hero — Three.js and `buildCarBody` from `VehicleModel`. It
 * still never imports RoadNetwork, Terrain, Props or anything else that has to
 * exist before a world can be built. Its own move/confirm sounds are two
 * oscillators built here rather than a dependency on `Audio.ts`, which does not
 * exist yet when this screen is up.
 *
 * NOTHING IT IMPORTS MAY DEPEND ON `initTextures()`, which runs after this
 * screen resolves. `buildCarBody({ lod: 'rival' })` is texture-free by design —
 * see the long note above `HeroStage`.
 *
 * AUTOMATION — THE THING THAT WOULD HAVE BROKEN FIFTY PROBES
 *
 * Every tool in `tools/` navigates to the bare dev-server URL and then waits on
 * `window.__game`. A menu that blocks boot until a human clicks would hang the
 * capture harness and every probe in the repo — the most valuable asset in the
 * tree — so the screen SKIPS ITSELF under automation, detected by
 * `navigator.webdriver` (verified true under this project's Playwright rig).
 *
 * THAT SKIP IS NOW DEV-ONLY. `import.meta.env.DEV` gates it, so the shipped
 * bundle has no automation branch in it at all and a real player can never land
 * on the skip path. Everything in `tools/` runs against the dev server on 5199,
 * so every probe keeps working; nothing in the repo drives a preview build.
 *
 * Two URL parameters override it in both directions:
 *
 *     ?circuit=ashcombe-club   choose a circuit and skip the menu
 *     ?menu=1                  force the menu even under automation
 *     ?menu=0                  force the skip even in a real browser
 *
 * `tools/probe72.mjs` drives the real screen; `capture.mjs` now takes a menu
 * shot through `?menu=1` and hands over with a real key press, so the sequence
 * a player actually gets is covered by the standing gate rather than by one
 * probe run by hand.
 *
 * PROCEDURAL RULE
 *
 * Zero image assets, zero webfonts. The only bitmaps are the backdrop canvas
 * and the per-card plan canvases, both drawn at runtime.
 */

import * as THREE from 'three';
import {
  CIRCUITS,
  getCircuitId,
  setCircuitId,
  setSessionCircuitId,
  circuitOutline,
  type CircuitInfo,
  type CircuitOutline,
} from '../world/circuits';
import { buildCarBody, type CarBuild } from '../vehicle/VehicleModel';
// One constant, and it is the point: the hero is graded on the SAME tone curve
// the game's renderer is configured with, so the paint the player picks a
// circuit next to is the paint they then drive.
import { PREFERRED_TONE_MAPPING } from '../render/Renderer';
import {
  injectMainScreenStyles,
  removeMainScreenStyles,
  MAIN_ROOT_CLASS,
  PLAN_SS,
  RING_REACH,
} from './mainScreenStyles';

/**
 * True once the player has actually pressed something on this screen.
 *
 * WebAudio needs a user gesture. Before this screen existed the game had to
 * wait for the player's first click *in the world* to unlock audio; now, if the
 * menu was operated, the gesture has already happened and `main.ts` can resume
 * audio at boot. It stays false when the screen skips itself (automation,
 * `?circuit=`), which is exactly when no gesture has occurred — so the existing
 * `unlock` listeners remain the fallback rather than being replaced.
 */
let gestureSeen = false;
export function hadUserGesture(): boolean {
  return gestureSeen;
}

export interface MainScreenOptions {
  /**
   * Fired the instant the EXIT ANIMATION STARTS, ~380 ms before the promise
   * resolves. `main.ts` uses it to put the boot overlay back in the
   * accessibility tree while the menu is still fading over the top of it.
   */
  onExit?: () => void;
}

/** Exit animation duration, kept in step with `.ms-root`'s transition in the CSS. */
const EXIT_MS = 380;
const EXIT_MS_REDUCED = 60;
/**
 * The selected outline traces the lap. 1100 ms with a leading highlight, and it
 * RUNS ON OPEN — the previous 700 ms easeOut was 86 % complete by 340 ms, was
 * deliberately skipped on open, and with two circuits fired at most once per
 * session over a shape already fully drawn beneath it. Nobody would ever have
 * seen the screen's one moment of delight.
 */
const TRACE_MS = 1100;
/** Trace on open starts after the card's own entry animation has landed. */
const OPEN_TRACE_DELAY = 430;
/**
 * When every entry animation has finished and `ms-anim` can come off.
 *
 * IT HAS TO COME OFF. A `transform` animation with `fill: both` stays applied
 * after it ends, and Chrome reserves the animation's FULL RANGE in the
 * scrollable overflow area for as long as it is — so a card row that fitted its
 * container with room to spare reported 12px of scroll at every viewport, which
 * lit the "there is more below" affordance and diverted ArrowDown to the
 * scroller. The last entry animation is the footer's, at 380ms + 400ms.
 */
const ENTRY_MS = 900;

const BACKDROP_HZ = 30;

/**
 * Backdrop backing-store cap. The canvas is sized to the VIEWPORT, not to a
 * 512x288 sheet stretched over it — a 3.75x bilinear upscale at 1080p turned
 * the carefully integer-offset 1px grain into a ~4px blotch field and gave the
 * gradient visible upscale banding; it read as compression artefacts. The cap
 * keeps a 5K window from allocating a 20 MB layer for a menu.
 */
const BG_MAX_W = 2048;
const BG_MAX_H = 1280;

/** Parallax, px/s at a 1000px-wide backdrop. Scaled to the real width. */
const RIDGE_FAR_SPEED = 3.5;
const RIDGE_MID_SPEED = 9;
/** Ridge profile table: one seamless period spanning 2x the reference width. */
const RIDGE_N = 1024;
const RIDGE_REF_W = 1000;
const RIDGE_SPAN = RIDGE_REF_W * 2;
/**
 * Ridge height as a fraction of the viewport, and the two silhouette tones.
 *
 * BOTH CAME DOWN AND BOTH WENT DARKER when the horizon rose to make room for
 * the car. At the old 0.9 horizon a 0.115 amplitude lived entirely below the
 * card row; at a horizon around 0.72 the same ridge climbed into it, and the
 * old far tone (#3f4655, [63,70,85]) is LIGHTER than the card's 0.30-white
 * border — so the card's lower edge would have lost its boundary against the
 * one thing on the screen that is supposed to be a distant silhouette. A ridge
 * lit from behind by a rising sun is dark; that is also just what it looks like.
 */
const RIDGE_FAR_AMP = 0.082;
const RIDGE_MID_AMP = 0.046;
const RIDGE_FAR_FILL = '#242a37';
const RIDGE_MID_FILL = '#12161f';

/**
 * THE SKY, ONCE. Zenith at 0, horizon at 1.
 *
 * Two things read this: the backdrop's painted gradient, and the
 * equirectangular probe `HeroStage` runs through `PMREMGenerator` to light the
 * car. That is the whole reason it is a table rather than seven
 * `addColorStop` calls inline — a car lit by a different sky from the one
 * behind it is the exact failure the hero exists to avoid.
 */
const SKY_RAMP: readonly (readonly [number, string])[] = [
  [0.0, '#060a14'],
  [0.4, '#101c30'],
  [0.64, '#27354c'],
  [0.8, '#5d5561'],
  [0.9, '#a87a55'],
  [0.96, '#d6a26c'],
  [1.0, '#e6bb88'],
];
/** Below the horizon, for the probe's lower hemisphere. */
const GROUND_RAMP: readonly (readonly [number, string])[] = [
  [0.0, '#3a3129'],
  [0.25, '#171a20'],
  [1.0, '#080a0e'],
];

// ══════════════════════════════════════════════════ ONE CAMERA, TWO RASTERISERS
//
// The painted backdrop (a 2D canvas) and the hero (a WebGL scene) have to agree
// about where the horizon is and how big a metre is on screen, or the car
// floats above a landscape drawn to a different geometry. They agree because
// BOTH GO THROUGH THE FUNCTIONS BELOW: `heroProject` is the only projection
// either of them uses, and the THREE camera is constructed from the same three
// numbers (`camY`, `pitch`, `tanY`). There is no second set of tuned constants
// to drift.
//
// Convention, matching the rest of the project: Y up, metres, the camera at
// (0, camY, 0) looking down −Z, `pitch` in radians with POSITIVE = looking
// down. A world point is given as (x, y, d) where `d` is metres IN FRONT of the
// camera, i.e. world z = −d.

const DEG = Math.PI / 180;

/** Vertical field of view. A long-ish lens: this is a product shot, and a wide
 *  angle on a car 10 m away stretches the near wheel arch. */
const HERO_FOV_Y = 30 * DEG;
/**
 * Camera height, metres. DELIBERATELY BELOW THE CAR'S ROOF (~1.25 m).
 *
 * A camera at height h looking at a car of height H standing on the ground sees
 * the car's roof break the horizon line if and only if h < H. That break is the
 * single thing that separates the greenhouse from the ground plane in the
 * silhouette; above it, the whole car sits inside the lower band of the frame
 * against tarmac and reads as a decal.
 */
const HERO_CAM_Y = 0.95;

/** The sun, as a direction rather than a screen coordinate — so the disc the
 *  backdrop paints and the key light the car is lit by are the same sun. */
const SUN_AZ = 15.5 * DEG;
const SUN_EL = 5.4 * DEG;

/** Nominal car extents in metres, used to lay the frame out before the model
 *  exists. `HeroStage` measures the real box after the build and re-solves; the
 *  two agree to a few centimetres, so nothing visibly moves. */
const CAR_LEN = 4.42;
const CAR_WID = 1.99;
const CAR_HGT = 1.25;

/**
 * The car's yaw, and its arc.
 *
 * NOT A TURNTABLE. A full revolution puts the car tail-on to the camera for a
 * third of its cycle and reads as a plinth in a showroom; a slow arc across a
 * three-quarter front never leaves the flattering half of the sweep and reads
 * as a camera move around a parked car.
 *
 * ZERO IS NOSE-ON, and that is the opposite of what it looks like. The car's
 * local forward is +Z and the camera looks along −Z from the origin at a car
 * sitting at negative z — so a car at yaw 0 is pointing back up the view ray,
 * i.e. straight at the lens. `π + 42°` was the first thing I wrote and it
 * rendered a rear three-quarter: the test is the sign of `forward · viewDir`,
 * not the sign of the z component on its own.
 *
 * NEGATIVE PUTS THE NOSE TO SCREEN LEFT, which is where the content column is.
 * A car aimed into the layout leads the eye back to it; aimed the other way it
 * drives out of the frame, past the menu it is supposed to be selling.
 */
const HERO_YAW_MID = -48 * DEG;
const HERO_YAW_AMP = 14 * DEG;
/** Seconds for one there-and-back. A sine, so it eases at both ends for free. */
const HERO_YAW_PERIOD = 21;

/** The composition, in fractions of the frame. */
const HERO_CONTACT_Y = 0.905;
const HERO_BAND_FILL = 0.92;
const HERO_HORIZON_MIN = 0.44;
const HERO_HORIZON_MAX = 0.86;

/** Everything a projection needs. Rebuilt on every resize, never per frame. */
interface HeroCam {
  /** Viewport, CSS px. */
  w: number;
  h: number;
  /** tan of the half vertical / horizontal fov. */
  tanY: number;
  tanX: number;
  /** Radians, positive = looking down. */
  pitch: number;
  camY: number;
  /** Where the horizon lands, as a fraction of `h`. */
  horizon: number;
}

/**
 * Project (x, y, d) — metres, `d` forward — to CSS pixels.
 *
 * Returns `null` when the point is behind the eye, which the callers use as the
 * "off the top of the frame" test rather than clamping to a bogus coordinate.
 */
function heroProject(cam: HeroCam, x: number, y: number, d: number, out: { x: number; y: number }): boolean {
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  const ry = y - cam.camY;
  // Camera-space, i.e. the inverse of the camera's own Rx(−pitch).
  const yc = ry * cp + d * sp;
  const w = d * cp - ry * sp;
  if (w <= 1e-4) return false;
  out.x = (x / (w * cam.tanX) + 1) * 0.5 * cam.w;
  out.y = (1 - yc / (w * cam.tanY)) * 0.5 * cam.h;
  return true;
}

/** Project a DIRECTION (azimuth from −Z toward +X, elevation above horizontal).
 *  Used for the sun, which is at infinity and therefore has no `d`. */
function heroProjectDir(cam: HeroCam, az: number, el: number, out: { x: number; y: number }): boolean {
  const ce = Math.cos(el);
  const dx = Math.sin(az) * ce;
  const dy = Math.sin(el);
  const dz = -Math.cos(az) * ce;
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  const yc = dy * cp - dz * sp;
  const w = -(dy * sp + dz * cp);
  if (w <= 1e-4) return false;
  out.x = (dx / (w * cam.tanX) + 1) * 0.5 * cam.w;
  out.y = (1 - yc / (w * cam.tanY)) * 0.5 * cam.h;
  return true;
}

/** The pitch that puts the horizon at fraction `f` of the frame height. */
function pitchForHorizon(f: number, tanY: number): number {
  return Math.atan((1 - 2 * f) * tanY);
}

/** The layout rectangle the car is composed into, CSS px. */
interface HeroBand {
  x: number;
  y: number;
  w: number;
  h: number;
  /** False when the frame has nowhere to put a car. */
  ok: boolean;
}

interface HeroSolve {
  cam: HeroCam;
  /** Metres, forward from the camera, to the car's contact patch. */
  dist: number;
  /** Metres, lateral. */
  rigX: number;
  /** The road's centreline, metres — offset so the car parks in the near lane
   *  at every layout instead of straddling the dashes on some of them. */
  roadX: number;
  /** The car's silhouette, CSS px. Reported for the probes. */
  carW: number;
  carH: number;
}

/**
 * Solve the whole composition from the layout.
 *
 * AUTHORED IN FRACTIONS OF THE FRAME, NOT IN WORLD COORDINATES. The car's
 * distance comes from how wide it is allowed to be, and the HORIZON comes from
 * where its contact patch has to land — which is the opposite of the obvious
 * arrangement (fix the horizon, place the car) and is what makes one set of
 * numbers hold at 21:9, at 16:9, on a phone in portrait and at 1280x400. The
 * horizon is a free variable because the pitch only pans the frame vertically;
 * nothing else in the image depends on it.
 *
 * Both relations are weakly coupled (the pitch enters the distance solve only
 * through `camY·sin p`, which is ~0.3 m against a ~10 m distance), so a handful
 * of fixed-point iterations converge to well under a pixel. It runs once per
 * resize, never per frame.
 */
function solveHero(band: HeroBand, w: number, h: number, len: number, wid: number, hgt: number): HeroSolve | null {
  if (!band.ok || band.w < 60 || band.h < 40 || w < 40 || h < 40) return null;
  const tanY = Math.tan(HERO_FOV_Y * 0.5);
  const aspect = w / h;
  const cam: HeroCam = {
    w,
    h,
    tanY,
    tanX: tanY * aspect,
    pitch: 0,
    camY: HERO_CAM_Y,
    horizon: 0.7,
  };

  // The widest the silhouette EVER gets over the yaw sweep, sampled rather than
  // reasoned about — so the car cannot swing into the content column at one end
  // of its arc. `|L·sin θ| + |W·cos θ|` is not monotonic in θ and its maximum is
  // not at either endpoint in general.
  let extent = 0;
  for (let i = 0; i <= 12; i++) {
    const th = HERO_YAW_MID + HERO_YAW_AMP * (i / 6 - 1);
    extent = Math.max(extent, len * Math.abs(Math.sin(th)) + wid * Math.abs(Math.cos(th)));
  }

  // Width target, then height: a short viewport runs out of vertical budget
  // long before horizontal, and a car that overflows its band downward walks
  // off the bottom of the frame.
  let targetW = band.w * HERO_BAND_FILL;
  const shape = hgt / extent;
  if (targetW * shape > band.h * HERO_BAND_FILL) targetW = (band.h * HERO_BAND_FILL) / shape;

  let dist = 10;
  let horizon = 0.72;
  for (let i = 0; i < 6; i++) {
    cam.pitch = pitchForHorizon(horizon, tanY);
    // width: screenW = extent·w / (2·wProj·tanX), wProj = camY·sin p + d·cos p
    const cp = Math.cos(cam.pitch);
    const sp = Math.sin(cam.pitch);
    const wProj = (extent * w) / (2 * targetW * cam.tanX);
    dist = Math.max(4, (wProj - cam.camY * sp) / Math.max(0.2, cp));
    // horizon: put the contact patch at the bottom of the band.
    const contactY = Math.min(band.y + band.h, h * HERO_CONTACT_Y);
    const offNdc = (cam.camY * (1 + sp * sp / (cp * cp))) / ((cam.camY * (sp / cp) + dist) * tanY);
    horizon = Math.min(HERO_HORIZON_MAX, Math.max(HERO_HORIZON_MIN, contactY / h - offNdc * 0.5));
  }
  cam.pitch = pitchForHorizon(horizon, tanY);
  cam.horizon = horizon;

  // Lateral: place the silhouette's centre at the band's centre.
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  const wProj = cam.camY * sp + dist * cp;
  const ndcX = (2 * (band.x + band.w * 0.5)) / w - 1;
  const rigX = ndcX * cam.tanX * wProj;

  const carW = (extent * w) / (2 * wProj * cam.tanX);
  const carH = (hgt * h) / (2 * wProj * tanY);
  // The road's centreline sits ONE LANE to the car's left (3.5 m lanes, car
  // centred in the near one), so the car is parked on tarmac at every layout
  // rather than straddling the dashes on some of them.
  return { cam, dist, rigX, roadX: rigX - 1.75, carW, carH };
}

// ─────────────────────────────────────────────────────────────── small helpers

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * THE one signal for "is this a touch device", used by BOTH the control hint
 * and the footer legend.
 *
 * They used to disagree in the first painted frame on a phone: the hint swapped
 * on a runtime pointer event and the footer swapped on a `max-width: 719px`
 * media query, so a 390x844 touch context showed "Enter · ← → · Click" directly
 * above "LEFT DRAG STEERS · RIGHT TAPS GAS / BRAKE". Viewport width is not a
 * pointer: every iPad is 768-1366 CSS px and was handed the keyboard legend.
 */
function coarsePointer(): boolean {
  try {
    return window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

/** The one easing curve, in JS, for the canvas-side animations. */
function easeOut(t: number): number {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return 1 - Math.pow(1 - c, 3);
}

/**
 * MurmurHash3's finalizer on a single integer.
 *
 * NOT a multiplicative/Weyl hash. This project has already shipped one of those
 * and it put a visible diagonal lattice on every surface in the game: uniform
 * and linearly uncorrelated, but geometrically striped, because the generators
 * consume the hash's LEVEL SETS rather than its values. The ridgelines here are
 * exactly that kind of consumer, so use the avalanche.
 */
function hash1(x: number): number {
  let h = x | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

/**
 * Value noise on a PERIODIC lattice: `x` is a phase in [0,1) and the lattice
 * index wraps at `cells`, so every octave repeats exactly once per period.
 * That is what lets the ridge table scroll forever without a seam.
 */
function pnoise(x: number, cells: number, seed: number): number {
  const s = x * cells;
  const i = Math.floor(s);
  const f = s - i;
  const u = f * f * (3 - 2 * f);
  const i0 = ((i % cells) + cells) % cells;
  const i1 = (i0 + 1) % cells;
  const a = hash1(i0 * 73856093 + seed * 19349663);
  const b = hash1(i1 * 73856093 + seed * 19349663);
  return a + (b - a) * u;
}

function ridgeTable(seed: number, oct: readonly [number, number][]): Float32Array {
  const t = new Float32Array(RIDGE_N);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < RIDGE_N; i++) {
    const x = i / RIDGE_N;
    let v = 0;
    for (let o = 0; o < oct.length; o++) v += oct[o][1] * pnoise(x, oct[o][0], seed + o);
    t[i] = v;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const inv = 1 / Math.max(1e-6, hi - lo);
  for (let i = 0; i < RIDGE_N; i++) t[i] = (t[i] - lo) * inv;
  return t;
}

// ─────────────────────────────────────────────────────────────── a little audio

/**
 * A move tick and a confirm, two oscillators each.
 *
 * The screen was silent, in a project where every sound in the game is
 * synthesised — `Audio.ts` is constructed after the menu resolves, so there was
 * nothing to call. This is ~40 lines with no dependency and no asset, and the
 * gesture that unlocks it is the same one `hadUserGesture()` already tracks:
 * the context is only ever created from inside a real input handler.
 *
 * Everything is in a try/catch and every failure is silent. A menu that throws
 * before `initTextures()` is a black screen; a menu with no sound is a menu.
 */
class MenuSound {
  private ac: AudioContext | null = null;
  private failed = false;

  private ctx(): AudioContext | null {
    if (this.ac || this.failed) return this.ac;
    try {
      const C =
        (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!C) {
        this.failed = true;
        return null;
      }
      this.ac = new C();
    } catch {
      this.failed = true;
    }
    return this.ac;
  }

  /** One blip: a triangle fundamental plus a quiet octave-and-a-bit partial. */
  private blip(at: number, f0: number, f1: number, dur: number, peak: number): void {
    const c = this.ctx();
    if (!c) return;
    try {
      const t = c.currentTime + at;
      const g = c.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      g.connect(c.destination);
      const parts: [OscillatorType, number, number][] = [
        ['triangle', 1, 1],
        ['sine', 2.01, 0.32],
      ];
      for (const [type, ratio, amp] of parts) {
        const o = c.createOscillator();
        o.type = type;
        o.frequency.setValueAtTime(f0 * ratio, t);
        o.frequency.exponentialRampToValueAtTime(Math.max(30, f1 * ratio), t + dur * 0.92);
        const og = c.createGain();
        og.gain.value = amp;
        o.connect(og);
        og.connect(g);
        o.start(t);
        o.stop(t + dur + 0.03);
      }
    } catch {
      /* a garnish, never a failure mode */
    }
  }

  /**
   * Nothing in here may throw out of a caller.
   *
   * `confirm()` is called from `finish()`, one statement after the choice is
   * persisted and one before the exit animation starts. A synchronous throw
   * there strands the screen: the selection is in storage, `onExit` never runs,
   * the overlay is never revealed and the menu never unmounts — the game simply
   * stops. A move tick is not worth that.
   */
  private wake(): void {
    try {
      const c = this.ctx();
      if (c && c.state === 'suspended') void c.resume().catch(() => undefined);
    } catch {
      this.failed = true;
    }
  }

  move(): void {
    this.wake();
    this.blip(0, 880, 760, 0.06, 0.045);
  }

  confirm(): void {
    this.wake();
    this.blip(0, 520, 520, 0.09, 0.06);
    this.blip(0.085, 784, 784, 0.16, 0.055);
  }

  dispose(): void {
    const c = this.ac;
    this.ac = null;
    if (!c) return;
    // Let the confirm ring out; closing immediately cuts it mid-note.
    window.setTimeout(() => {
      try {
        void c.close();
      } catch {
        /* already closed */
      }
    }, 400);
  }
}

// ───────────────────────────────────────────────────────────────── the backdrop

/**
 * A dawn scene, drawn to a canvas SIZED TO THE VIEWPORT.
 *
 * Three things were wrong with the sheet this replaces, and all three are
 * measurable rather than matters of taste:
 *
 *  1. It was 512x288 upscaled 3.75x by `object-fit: cover`, so the "1px grain"
 *     the code protected with integer offsets became a ~4px blotch field and
 *     the smooth gradient picked up upscale banding.
 *  2. The grain offset was re-randomised on every draw at 30 Hz, so the field
 *     was temporally UNCORRELATED: 46-47 % of open-sky pixels changed by
 *     >= 2/255 every frame and 7 % by >= 4, over ~75 % of the frame. On a base
 *     of [22,35,56] that is a +/-32 % swing on the red channel. It crawled.
 *  3. The upper 85 % of the image contained no object, no vehicle and no
 *     motion — a gradient with two polygons at the bottom.
 *
 * So: everything static (sky, sun, aerial-perspective cloud bands, grain) is
 * baked ONCE into an offscreen layer at build time and blitted per frame, and
 * the moving content is two parallaxed ridgelines plus a road running to the
 * horizon with its lane dashes rushing at the viewer. The grain never moves
 * again; the only thing that changes frame to frame is content that is supposed
 * to.
 *
 * If `getContext('2d')` is unavailable the canvas is dropped and the CSS key
 * light and vignette carry the screen on their own — it still reads as finished
 * rather than broken.
 */
class Backdrop {
  readonly canvas: HTMLCanvasElement;
  private readonly c2d: CanvasRenderingContext2D | null;
  /** Sky + sun + cloud + grain, baked once per size. */
  private layer: HTMLCanvasElement | null = null;
  private readonly far: Float32Array;
  private readonly mid: Float32Array;
  private w = 0;
  private h = 0;
  /** Horizon line, in backing-store pixels. Everything below it is ground. */
  private horizon = 0;
  /**
   * The camera the road is drawn through, in BACKING-STORE pixels.
   *
   * It is the hero's camera with `w`/`h` swapped for the canvas store, so the
   * painted road and the rendered car stand on one ground plane by
   * construction. Null until the first `build()`.
   */
  private cam: HeroCam | null = null;
  /** Road centreline, metres. The car parks 2.2 m to the right of it. */
  private roadX = 0;
  /**
   * The static layer was rebuilt and the visible canvas is now BLANK, so the
   * next frame must composite whatever the cadence says.
   *
   * `build()` assigns `canvas.width`, and assigning either dimension clears the
   * drawing buffer. That used to be harmless because `build()` was only ever
   * called from the resize handler, which also reset the draw clock. It stopped
   * being harmless when the hero made `build()` part of a re-solve that runs
   * twice during mount: under `prefers-reduced-motion: reduce` the backdrop is
   * drawn exactly ONCE (there is nothing animating in it), the second re-solve
   * cleared it after that draw, and the reduced-motion screen shipped as a car
   * floating on flat #05070c with no sky, no sun and no road.
   *
   * Owned HERE rather than by a flag in the loop, because the object that
   * cleared the canvas is the one that knows it did.
   */
  private needsDraw = true;
  /** Scratch for the projection — this runs a few hundred times per rebuild. */
  private readonly p0 = { x: 0, y: 0 };
  private readonly p1 = { x: 0, y: 0 };
  private readonly p2 = { x: 0, y: 0 };
  private readonly p3 = { x: 0, y: 0 };

  constructor() {
    this.canvas = el('canvas', 'ms-bg');
    this.canvas.setAttribute('aria-hidden', 'true');
    this.c2d = this.canvas.getContext('2d');
    this.far = ridgeTable(11, [
      [3, 0.52],
      [7, 0.27],
      [17, 0.14],
      [37, 0.07],
    ]);
    this.mid = ridgeTable(29, [
      [2, 0.5],
      [5, 0.3],
      [13, 0.13],
      [31, 0.07],
    ]);
  }

  get ok(): boolean {
    return this.c2d !== null;
  }

  /** True while the visible canvas does not yet hold a composited frame. */
  get dirty(): boolean {
    return this.needsDraw;
  }

  /**
   * Size the backing store to the viewport (never above the cap) and rebuild
   * the static layer. Cheap enough to call on every resize: two gradient fills,
   * a handful of soft ellipses and one 128px grain tile blitted across.
   */
  build(cssW: number, cssH: number, solve: HeroSolve | null): void {
    const c = this.c2d;
    if (!c) return;
    const k = Math.min(1, BG_MAX_W / Math.max(1, cssW), BG_MAX_H / Math.max(1, cssH));
    const w = Math.max(64, Math.round(cssW * k));
    const h = Math.max(64, Math.round(cssH * k));
    // The camera, in BACKING-STORE pixels. `k` scales both axes, so the aspect
    // — and therefore the pitch and both fov tangents — is the CSS camera's.
    const cam: HeroCam = solve
      ? { ...solve.cam, w, h }
      : (() => {
          const tanY = Math.tan(HERO_FOV_Y * 0.5);
          // No hero to make room for, so the frame goes back to being mostly sky.
          const horizon = 0.8;
          return {
            w, h, tanY, tanX: tanY * (w / h),
            pitch: pitchForHorizon(horizon, tanY), camY: HERO_CAM_Y, horizon,
          };
        })();
    const roadX = solve ? solve.roadX : -1.75;
    const unchanged =
      w === this.w && h === this.h && this.layer &&
      this.cam !== null && Math.abs(this.cam.horizon - cam.horizon) < 1e-4 &&
      Math.abs(this.roadX - roadX) < 1e-3;
    if (unchanged) return;
    this.needsDraw = true;
    this.w = w;
    this.h = h;
    this.cam = cam;
    this.roadX = roadX;
    this.canvas.width = w;
    this.canvas.height = h;
    this.horizon = Math.round(h * cam.horizon);

    const lay = this.layer ?? document.createElement('canvas');
    this.layer = lay;
    lay.width = w;
    lay.height = h;
    const g2 = lay.getContext('2d');
    if (!g2) return;

    // ── sky. The same ramp `HeroStage` paints its equirectangular probe from,
    //    so the light on the car is the sky the car is standing under.
    const sky = g2.createLinearGradient(0, 0, 0, this.horizon);
    for (const [stop, col] of SKY_RAMP) sky.addColorStop(stop, col);
    g2.fillStyle = sky;
    g2.fillRect(0, 0, w, this.horizon);

    // ── the sun, and its aerial perspective. Placed by PROJECTING the same
    //    direction the key light comes from, rather than by a screen fraction
    //    that would part company with the shadows the moment the horizon moved.
    //    A tight corona, and a wide warm haze that lifts the whole horizon band
    //    — which is what "real aerial perspective" means here: the light does
    //    not stop at the edge of the disc.
    const sunAt = { x: w * 0.68, y: this.horizon - h * 0.085 };
    heroProjectDir(cam, SUN_AZ, SUN_EL, sunAt);
    const sx = sunAt.x;
    const sy = sunAt.y;
    const haze = g2.createRadialGradient(sx, sy, 0, sx, sy, h * 0.62);
    haze.addColorStop(0.0, 'rgba(255,205,150,0.30)');
    haze.addColorStop(0.28, 'rgba(228,158,110,0.13)');
    haze.addColorStop(0.62, 'rgba(150,120,120,0.05)');
    haze.addColorStop(1.0, 'rgba(120,130,160,0)');
    g2.fillStyle = haze;
    g2.fillRect(0, 0, w, this.horizon);

    const rDisc = Math.max(6, h * 0.026);
    const corona = g2.createRadialGradient(sx, sy, rDisc * 0.6, sx, sy, rDisc * 5.2);
    corona.addColorStop(0.0, 'rgba(255,226,182,0.55)');
    corona.addColorStop(0.35, 'rgba(255,190,132,0.20)');
    corona.addColorStop(1.0, 'rgba(255,170,110,0)');
    g2.fillStyle = corona;
    g2.beginPath();
    g2.arc(sx, sy, rDisc * 5.2, 0, Math.PI * 2);
    g2.fill();
    g2.fillStyle = '#ffe9c6';
    g2.beginPath();
    g2.arc(sx, sy, rDisc, 0, Math.PI * 2);
    g2.fill();

    // ── cloud bands. Four layers, each thinner, warmer and lower-contrast as it
    //    approaches the horizon; that gradient IS the aerial perspective. Drawn
    //    as squashed radial gradients so there is no hard edge anywhere.
    const bands: [number, number, number, number, string][] = [
      // yFrac, xFrac, wFrac, hFrac, colour
      [0.30, 0.22, 0.46, 0.030, 'rgba(150,170,205,0.14)'],
      [0.40, 0.72, 0.40, 0.024, 'rgba(163,178,208,0.16)'],
      [0.52, 0.40, 0.62, 0.022, 'rgba(196,178,190,0.17)'],
      [0.62, 0.80, 0.44, 0.016, 'rgba(224,186,160,0.20)'],
      [0.70, 0.16, 0.52, 0.014, 'rgba(232,190,155,0.18)'],
      [0.78, 0.58, 0.66, 0.011, 'rgba(244,204,163,0.20)'],
    ];
    for (const [yf, xf, wf, hf, col] of bands) {
      const cx = w * xf;
      const cy = this.horizon * yf;
      const rx = w * wf * 0.5;
      const ry = Math.max(2, h * hf);
      const gr = g2.createRadialGradient(cx, cy, 0, cx, cy, 1);
      gr.addColorStop(0, col);
      gr.addColorStop(0.55, col.replace(/[\d.]+\)$/, '0.06)'));
      gr.addColorStop(1, col.replace(/[\d.]+\)$/, '0)'));
      g2.save();
      g2.translate(cx, cy);
      g2.scale(rx, ry);
      g2.translate(-cx, -cy);
      g2.fillStyle = gr;
      g2.beginPath();
      g2.arc(cx, cy, 1, 0, Math.PI * 2);
      g2.fill();
      g2.restore();
    }

    // ── ground plane below the horizon: darker, cooler, and it never moves.
    const grd = g2.createLinearGradient(0, this.horizon, 0, h);
    grd.addColorStop(0, '#12151b');
    grd.addColorStop(0.5, '#0a0d12');
    grd.addColorStop(1, '#05070b');
    g2.fillStyle = grd;
    g2.fillRect(0, this.horizon, w, h - this.horizon);

    // ── the road the car is parked on. BAKED, because nothing in it animates
    //    any more — see the note on `road()`.
    this.road(g2, cam);

    // ── grain, BAKED. One tile, one blit, one fixed offset, never touched
    //    again. See the class note: this is the crawl.
    const gc = document.createElement('canvas');
    gc.width = 128;
    gc.height = 128;
    const gx = gc.getContext('2d');
    if (gx) {
      const img = gx.createImageData(128, 128);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const v = Math.random() < 0.5 ? 0 : 255;
        d[i] = v;
        d[i + 1] = v;
        d[i + 2] = v;
        d[i + 3] = Math.round(Math.random() * 255 * 0.026);
      }
      gx.putImageData(img, 0, 0);
      const pat = g2.createPattern(gc, 'repeat');
      if (pat) {
        g2.fillStyle = pat;
        g2.fillRect(0, 0, w, h);
      }
    }
  }

  private ridge(
    c: CanvasRenderingContext2D,
    table: Float32Array,
    scrollPx: number,
    baseY: number,
    amp: number,
    fill: string,
  ): void {
    const w = this.w;
    const step = Math.max(1, Math.round(w / 480));
    c.beginPath();
    // Closed at its OWN BASE, not at the bottom of the canvas.
    //
    // It used to close at `this.h` and fill everything below the skyline, which
    // was invisible only because the road was painted over it afterwards. The
    // road is now baked into the static layer (nothing in it moves any more),
    // so a ridge that fills to the bottom edge would erase the ground the car
    // stands on, every frame. A distant ridge is a silhouette against the sky
    // and has no business below the horizon.
    c.moveTo(0, baseY);
    for (let x = 0; x <= w; x += step) {
      const u = ((((x / w) * RIDGE_REF_W + scrollPx) / RIDGE_SPAN) % 1 + 1) % 1;
      const s = u * RIDGE_N;
      const i = Math.floor(s);
      const f = s - i;
      const a = table[i % RIDGE_N];
      const b = table[(i + 1) % RIDGE_N];
      c.lineTo(x, baseY - (a + (b - a) * f) * amp);
    }
    c.lineTo(w, baseY);
    c.closePath();
    c.fillStyle = fill;
    c.fill();
  }

  /**
   * The road, IN METRES.
   *
   * It used to be a parametric wedge with a 1/d dash ladder and a hand-picked
   * vanishing point at 0.7w — internally consistent, but at a scale nothing
   * else in the frame shared. A car rendered by a real camera cannot be stood
   * on that: pick any two of the road width, the dash pitch and the car's size
   * and the third is wrong. So every vertex here goes through `heroProject`,
   * the same projection the car's camera is built from, and the numbers are the
   * ones a road has — 9.2 m wide, 3 m dashes on a 14 m pitch.
   *
   * AND THE DASHES NO LONGER MOVE. They used to rush at the viewer, which said
   * "you are driving" on a screen where nothing was. With a car parked on the
   * road it would have been a plain contradiction, and a still road under a
   * still car is not a loss of life — the arc the car turns through is.
   *
   * Drawn into the BAKED layer, not per frame: nothing in it is animated any
   * more, and it is the largest fill on the canvas.
   */
  private road(c: CanvasRenderingContext2D, cam: HeroCam): void {
    const w = this.w;
    const h = this.h;
    const cx = this.roadX;
    const HW = 5.25;
    const NEAR = 2.4;
    const FAR = 2600;
    const { p0, p1, p2, p3 } = this;

    // A straight road on a plane projects to straight edges, so the surface is
    // one quad: two points per edge and no tessellation.
    if (!heroProject(cam, cx - HW, 0, NEAR, p0)) return;
    if (!heroProject(cam, cx + HW, 0, NEAR, p1)) return;
    if (!heroProject(cam, cx + HW, 0, FAR, p2)) return;
    if (!heroProject(cam, cx - HW, 0, FAR, p3)) return;

    c.save();
    c.beginPath();
    c.moveTo(p0.x, p0.y);
    c.lineTo(p1.x, p1.y);
    c.lineTo(p2.x, p2.y);
    c.lineTo(p3.x, p3.y);
    c.closePath();
    const g = c.createLinearGradient(0, this.horizon, 0, h);
    g.addColorStop(0, '#252a33');
    g.addColorStop(0.45, '#171c25');
    g.addColorStop(1, '#0b0e14');
    c.fillStyle = g;
    c.fill();
    c.clip();

    // ── THE SUN ON THE TARMAC, and it is load-bearing rather than decorative.
    //
    // The first build had a car with no visible ground contact. The cause was
    // not the shadow: it was that the road under the car sat at [10,13,18], so
    // NOTHING could darken it — a cast shadow and a contact pool both resolved
    // to a couple of levels and the car floated. A 5° sun also puts the whole
    // shadow between the car and the lens, which darkens the entire foreground
    // and therefore reads as "the road is dark" rather than as a shadow.
    //
    // A road at dawn is not black under the sun; it is the brightest thing
    // below the horizon, because it is a near-specular surface reflecting the
    // horizon glow. Painting that reflection where the sun actually is gives
    // the car a lit surface to stand on and its shadow something to be darker
    // than — and it is confined to the sun's azimuth, so the bottom-LEFT of the
    // frame, where the footer legend sits, stays as dark as it was.
    const sheenAt = { x: w * 0.7, y: this.horizon };
    heroProjectDir(cam, SUN_AZ, 0, sheenAt);
    const glowR = Math.max(1, (h - this.horizon) * 1.5);
    const sheen = c.createRadialGradient(sheenAt.x, this.horizon, 0, sheenAt.x, this.horizon, glowR);
    sheen.addColorStop(0.0, 'rgba(255,186,118,0.42)');
    sheen.addColorStop(0.35, 'rgba(226,150,104,0.20)');
    sheen.addColorStop(0.72, 'rgba(150,132,140,0.06)');
    sheen.addColorStop(1.0, 'rgba(120,130,160,0)');
    c.save();
    c.globalCompositeOperation = 'lighter';
    // Squashed along the road, not circular: the reflection of a source on the
    // horizon runs TOWARD the viewer down a specular surface.
    c.translate(sheenAt.x, this.horizon);
    c.scale(0.62, 1);
    c.translate(-sheenAt.x, -this.horizon);
    c.fillStyle = sheen;
    c.fillRect(sheenAt.x - glowR / 0.62, this.horizon - 4, (glowR / 0.62) * 2, glowR + 8);
    c.restore();

    // Edge lines, 0.12 m of paint 0.30 m inside each edge.
    c.fillStyle = 'rgba(255,255,255,0.13)';
    for (const side of [-1, 1]) {
      const e = cx + side * (HW - 0.3);
      if (
        heroProject(cam, e - 0.06, 0, NEAR, p0) &&
        heroProject(cam, e + 0.06, 0, NEAR, p1) &&
        heroProject(cam, e + 0.06, 0, FAR, p2) &&
        heroProject(cam, e - 0.06, 0, FAR, p3)
      ) {
        c.beginPath();
        c.moveTo(p0.x, p0.y);
        c.lineTo(p1.x, p1.y);
        c.lineTo(p2.x, p2.y);
        c.lineTo(p3.x, p3.y);
        c.closePath();
        c.fill();
      }
    }

    // Centre dashes. The 1/d compression is now a consequence of the
    // projection rather than something the loop has to reproduce.
    c.fillStyle = 'rgba(255,255,255,0.22)';
    for (let d = 4; d < 420; d += 14) {
      if (
        heroProject(cam, cx - 0.09, 0, d, p0) &&
        heroProject(cam, cx + 0.09, 0, d, p1) &&
        heroProject(cam, cx + 0.09, 0, d + 3, p2) &&
        heroProject(cam, cx - 0.09, 0, d + 3, p3)
      ) {
        if (Math.abs(p0.y - p3.y) < 0.45) continue;
        c.beginPath();
        c.moveTo(p0.x, p0.y);
        c.lineTo(p1.x, p1.y);
        c.lineTo(p2.x, p2.y);
        c.lineTo(p3.x, p3.y);
        c.closePath();
        c.fill();
      }
    }
    c.restore();
  }

  /** `t` is seconds since the screen opened. */
  draw(t: number): void {
    const c = this.c2d;
    if (!c || !this.layer) return;
    this.needsDraw = false;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 1;
    c.drawImage(this.layer, 0, 0);
    this.ridge(c, this.far, t * RIDGE_FAR_SPEED, this.horizon + this.h * 0.004, this.h * RIDGE_FAR_AMP, RIDGE_FAR_FILL);
    this.ridge(c, this.mid, t * RIDGE_MID_SPEED, this.horizon + this.h * 0.006, this.h * RIDGE_MID_AMP, RIDGE_MID_FILL);
  }

  dispose(): void {
    if (this.layer) {
      this.layer.width = 1;
      this.layer.height = 1;
      this.layer = null;
    }
  }
}

// ───────────────────────────────────────────────────────────────────── the hero

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * THE HERO — the actual car, the actual builder, on a real GPU
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Four independent reviewers scored this screen 4–5/10 and all four wrote a
 * version of the same sentence: "it is a form, not a front end." The specific
 * defect was that the right 45 % of the frame held a gradient and nothing else.
 * A title screen for a driving game had no car on it.
 *
 * So it renders one. `buildCarBody` — the same function the player's car and
 * all seven rivals are built by — over the painted dawn, lit by that dawn,
 * turning slowly through a three-quarter front. It is not a picture of the
 * product; it IS the product, which is also the only way this screen can be
 * honest about what the game looks like.
 *
 * FIVE CONSTRAINTS SHAPED IT, and each is a rule of this project:
 *
 * 1. THIS SCREEN RUNS BEFORE `initTextures()`. That call blocks the main thread
 *    for hundreds of milliseconds and nothing here may depend on it. So the
 *    hero is `lod: 'rival', profileSeed: 0` — and seed 0 is `PROFILE_HERO`,
 *    i.e. THE HERO'S EXACT PROPORTIONS, with the builder's texture-free
 *    material set: paint carrying the indirect-specular knee, glass carrying
 *    the Fresnel patch, chrome, alloys, tyres, head and tail lamps. 17.6 k
 *    triangles across 3 geometries.
 *
 *    `lod: 'hero'` was the obvious choice and is the wrong one. Without a
 *    material pool it falls back to `heroFallbackPool`, whose wheels, lamps,
 *    brightwork and interior are ALL one flat 0x0d0f12 standard material — and
 *    the pool the real hero uses cannot be built here, because every map in it
 *    comes from `textures.surface`. That trade is 225 k triangles for a worse
 *    picture.
 *
 * 2. NO BINARY ASSETS, NO NETWORK. The image-based lighting is an
 *    equirectangular canvas painted from `SKY_RAMP` — the same table the
 *    backdrop's own gradient is drawn from — pushed through `PMREMGenerator`.
 *
 * 3. ONE GROUND PLANE. The camera is built from `HeroCam`, which is what the
 *    backdrop projects its road and its sun through. The car cannot float above
 *    a landscape drawn to a different geometry, because there is only one
 *    geometry.
 *
 * 4. `prefers-reduced-motion` MUST STILL IDLE. `tools/probe72.mjs` asserts the
 *    menu schedules <= 2 rAF in 900 ms under `reduce`. Under reduce the hero
 *    renders ONE frame, at the middle of its arc, and never re-arms.
 *
 * 5. IT MUST NOT BE ABLE TO BREAK THE MENU. A context that will not create, a
 *    build that throws, a PMREM that fails — every one of them leaves a screen
 *    with no car on it and everything else working. A menu that throws before
 *    `initTextures()` is a black page with a console entry nobody sees.
 *
 * LIFECYCLE. The renderer is created after the menu's first paint (so the
 * screen is interactive before any of this runs) and is disposed — with an
 * explicit `forceContextLoss()` — inside the same unmount that removes the DOM.
 * That is strictly before `main.ts` calls `createRenderer`, so the page never
 * holds two WebGL contexts at once.
 */

/** The player's own car. `VehicleModel`'s paint is `0xa8121f`; a menu that
 *  showed a different colour from the car you then drive would be a lie, and
 *  `__menu.hero.paint` is published so a probe can hold the two together. */
const HERO_PAINT = 0xa8121f;

/** Backing-store cap. A menu has no business allocating a 5K G-buffer, and the
 *  car is 17.6 k triangles — this is never the thing that is slow. */
const HERO_MAX_PIXELS = 2.6e6;
const HERO_MAX_DPR = 1.75;

/**
 * ─── THE MAIN THREAD IS NOT THE HERO'S TO TAKE ───────────────────────────────
 *
 * MEASURED, and it is the one thing about this feature that was actually
 * dangerous. Rendering the car every rAF on a SwiftShader context (headless
 * Chromium with no GPU flags — and, by extension, any machine that falls back
 * to software) produced rAF gaps of 300–3000 ms and starved `setTimeout(…,100)`
 * to fire at 4.0 s, 8.8 s, 11.2 s, 12.6 s. The title screen was unresponsive.
 *
 * It surfaced as `tools/probe76.mjs` timing out on `window.__menu` — which was
 * already true the whole time. That is worth stating plainly, because the
 * tempting reading was "the probe launches without GPU flags, so the probe is
 * wrong": the probe was measuring a real defect that a real player on a
 * blocklisted GPU would have hit as a frozen menu.
 *
 * Two guards, and the first one is the important one:
 *
 *  1. A SOFTWARE CONTEXT GETS NO HERO AT ALL. Checked on the renderer's own
 *     context (no second probe context is created) via
 *     `WEBGL_debug_renderer_info`, which is what `detectQuality` already uses to
 *     pick a tier. SwiftShader reports "ANGLE (Google, Vulkan 1.3.0
 *     (SwiftShader Device …), SwiftShader driver)".
 *
 *  2. EVERYTHING ELSE IS BUDGETED. The wall cost of `renderer.render()` is
 *     measured every frame; the next frame is not allowed sooner than
 *     `cost x HERO_DUTY`, so the hero can never take more than ~1/8 of the
 *     thread whatever it is running on. Past `HERO_STILL_MS` it stops
 *     animating altogether and leaves its last frame up — a still hero, which
 *     is the whole point of the feature, on a screen that still responds.
 */
const HERO_HZ = 30;
const HERO_DUTY = 8;
const HERO_STILL_MS = 55;
const SOFTWARE_GL = /swiftshader|softwarerasteriz|llvmpipe|basic render|software adapter|microsoft basic/i;

/**
 * The sky probe: an equirectangular canvas, painted from `SKY_RAMP`.
 *
 * `v` maps to elevation with a 0.63 power so the warm band occupies roughly the
 * same share of the dome that it does of the painted frame — a linear map put
 * the whole sunrise into the bottom 8 % of the probe and the car came back lit
 * by the blue zenith alone.
 */
function buildSkyEquirect(): HTMLCanvasElement {
  const W = 512;
  const H = 256;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const c = cv.getContext('2d');
  if (!c) return cv;

  // Upper hemisphere: rows 0..H/2 are elevation 90°..0°.
  const sky = c.createLinearGradient(0, 0, 0, H * 0.5);
  for (const [stop, col] of SKY_RAMP) {
    // stop 0 = zenith, 1 = horizon; invert the power so the ramp's own stops
    // land where the eye expects them on the dome.
    sky.addColorStop(Math.min(1, Math.max(0, 1 - Math.pow(1 - stop, 1 / 0.63))), col);
  }
  c.fillStyle = sky;
  c.fillRect(0, 0, W, H * 0.5);

  const grd = c.createLinearGradient(0, H * 0.5, 0, H);
  for (const [stop, col] of GROUND_RAMP) grd.addColorStop(stop, col);
  c.fillStyle = grd;
  c.fillRect(0, H * 0.5 - 1, W, H * 0.5 + 1);

  // The sun. u = 0.5 is +X in three's `equirectUv`, and the azimuth is measured
  // from −Z toward +X, so −Z is u = 0.25.
  const su = ((0.25 + SUN_AZ / (Math.PI * 2)) % 1) * W;
  const sv = (0.5 - SUN_EL / Math.PI) * H;
  for (const [r, a] of [
    [H * 0.42, 'rgba(255,196,138,0.22)'],
    [H * 0.14, 'rgba(255,214,166,0.40)'],
    [H * 0.035, 'rgba(255,244,222,1)'],
  ] as [number, string][]) {
    const g = c.createRadialGradient(su, sv, 0, su, sv, r);
    g.addColorStop(0, a);
    g.addColorStop(1, a.replace(/[\d.]+\)$/, '0)'));
    c.fillStyle = g;
    c.beginPath();
    c.arc(su, sv, r, 0, Math.PI * 2);
    c.fill();
    // The dome wraps: draw the copy that straddles u = 0 too.
    const su2 = su > W * 0.5 ? su - W : su + W;
    const g2 = c.createRadialGradient(su2, sv, 0, su2, sv, r);
    g2.addColorStop(0, a);
    g2.addColorStop(1, a.replace(/[\d.]+\)$/, '0)'));
    c.fillStyle = g2;
    c.beginPath();
    c.arc(su2, sv, r, 0, Math.PI * 2);
    c.fill();
  }
  return cv;
}

/** The contact pool: a soft elliptical darkening that sits under the car and
 *  turns with it. The cast shadow reaches away from the sun; this is the part
 *  directly beneath the sills, which no directional light can supply. */
function buildContactPool(): HTMLCanvasElement {
  const N = 128;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const c = cv.getContext('2d');
  if (!c) return cv;
  const g = c.createRadialGradient(N * 0.5, N * 0.5, 0, N * 0.5, N * 0.5, N * 0.5);
  g.addColorStop(0.0, 'rgba(0,0,0,0.72)');
  g.addColorStop(0.42, 'rgba(0,0,0,0.44)');
  g.addColorStop(0.78, 'rgba(0,0,0,0.10)');
  g.addColorStop(1.0, 'rgba(0,0,0,0)');
  c.fillStyle = g;
  c.fillRect(0, 0, N, N);
  return cv;
}

class HeroStage {
  readonly canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  /** Yaws; the car hangs under it, as does the contact pool. */
  private spin: THREE.Group | null = null;
  private car: CarBuild | null = null;
  private sun: THREE.DirectionalLight | null = null;
  private shadowCatcher: THREE.Mesh | null = null;
  private pmrem: THREE.PMREMGenerator | null = null;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private owned: { dispose(): void }[] = [];
  private solve: HeroSolve | null = null;
  private reduced = false;
  /** One frame has been drawn; the element may fade in. */
  private painted = false;
  /** Set by `apply()`; cleared by `render()`. Under reduce this is the ONLY
   *  thing that ever schedules a frame. */
  private dirty = true;
  /** Measured from the build, so the layout solve uses the real silhouette
   *  rather than the nominal constants it had to start from. */
  box: { len: number; wid: number; hgt: number } = { len: CAR_LEN, wid: CAR_WID, hgt: CAR_HGT };
  triangles = 0;
  failed = false;
  /** True when the context came up software-rendered — reported, not silent. */
  software = false;
  gpu = '';
  /** EWMA of `renderer.render()`'s wall cost, ms. */
  costMs = 0;
  /** Frames rendered. The first one carries every shader compile in the scene
   *  and is not representative, so the budget ignores it. */
  frames = 0;
  /** Past the budget: the last frame stays up and nothing more is drawn. */
  still = false;
  private lastAt = -1e9;
  private onLost: ((e: Event) => void) | null = null;
  /** The context this object created. Held so the software-renderer bail-out
   *  can hand it back rather than leaving a live context on a dropped canvas. */
  private rawGl: WebGL2RenderingContext | null = null;

  constructor() {
    this.canvas = el('canvas', 'ms-stage');
    this.canvas.setAttribute('aria-hidden', 'true');
  }

  get ready(): boolean {
    return this.renderer !== null && !this.failed;
  }

  get shown(): boolean {
    return this.painted;
  }

  /**
   * Everything expensive, in one call, behind one try/catch.
   *
   * Returns false and leaves the object inert on any failure — the caller drops
   * the canvas and the screen carries on without a car.
   */
  start(solve: HeroSolve, reduced: boolean): boolean {
    this.reduced = reduced;
    try {
      // THE CONTEXT IS CREATED HERE AND HANDED TO THREE, rather than letting
      // three create it. Two reasons, both measured:
      //
      //  • A browser with WebGL disabled makes `new THREE.WebGLRenderer()`
      //    `console.error` "Error creating WebGL context" and then throw. The
      //    throw is caught and the screen degrades correctly — but the error
      //    line is already in the console, and this project's harness reports
      //    what it finds there. A null check costs nothing.
      //  • GUARD 1 (see the block above HERO_HZ) has to run BEFORE anything is
      //    built, and doing it on a context three already owns means either a
      //    second probe context or unwinding a live renderer.
      const attrs: WebGLContextAttributes = {
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        depth: true,
        stencil: false,
        powerPreference: 'high-performance',
        // A title screen has no business claiming the machine cannot run it.
        failIfMajorPerformanceCaveat: false,
      };
      const gl = this.canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null;
      if (!gl) {
        this.failed = true;
        this.dispose();
        return false;
      }
      this.rawGl = gl;
      try {
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        this.gpu = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
      } catch {
        /* no debug extension: the frame budget is the remaining guard */
      }
      if (SOFTWARE_GL.test(this.gpu)) {
        this.software = true;
        this.failed = true;
        this.dispose();
        return false;
      }

      const renderer = new THREE.WebGLRenderer({ canvas: this.canvas, context: gl, ...attrs });
      this.renderer = renderer;

      // A browser may take the context back at any time — memory pressure, a
      // second context being created, the tab going to the background. Without
      // this the loop would go on calling `render()` on a dead context for as
      // long as the menu is up. Observed in Playwright's WebKit under load.
      this.onLost = (e: Event): void => {
        e.preventDefault();
        console.warn('[menu] hero context lost');
        this.failed = true;
        this.canvas.classList.remove('is-lit');
      };
      this.canvas.addEventListener('webglcontextlost', this.onLost, false);

      renderer.setClearColor(0x000000, 0);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = PREFERRED_TONE_MAPPING;
      renderer.toneMappingExposure = 1.22;
      renderer.shadowMap.enabled = true;
      // PCF, NOT PCFSoft: three 0.185 deprecated `PCFSoftShadowMap` and silently
      // substitutes this one, printing a console warning on every boot of the
      // menu. Asking for what it is going to do anyway costs nothing and keeps
      // the console clean for the harness, which reports what it finds there.
      renderer.shadowMap.type = THREE.PCFShadowMap;

      const scene = new THREE.Scene();
      this.scene = scene;

      const camera = new THREE.PerspectiveCamera(HERO_FOV_Y / DEG, 1, 0.2, 4000);
      camera.position.set(0, HERO_CAM_Y, 0);
      camera.rotation.order = 'YXZ';
      this.camera = camera;

      // ── the light. ONE key, from the sun the backdrop paints, plus the sky.
      const dir = new THREE.Vector3(
        Math.sin(SUN_AZ) * Math.cos(SUN_EL),
        Math.sin(SUN_EL),
        -Math.cos(SUN_AZ) * Math.cos(SUN_EL),
      );
      const sun = new THREE.DirectionalLight(0xffd2a2, 3.4);
      sun.castShadow = true;
      // From the light's own point of view a 13 m ground shadow is just the
      // car's silhouette foreshortened — it is the DEPTH range that has to
      // reach, not the ortho box.
      sun.shadow.mapSize.set(2048, 2048);
      sun.shadow.camera.left = -5;
      sun.shadow.camera.right = 5;
      sun.shadow.camera.top = 5;
      sun.shadow.camera.bottom = -5;
      sun.shadow.camera.near = 0.5;
      sun.shadow.camera.far = 70;
      sun.shadow.bias = -0.0004;
      sun.shadow.normalBias = 0.02;
      sun.position.copy(dir).multiplyScalar(24);
      scene.add(sun, sun.target);
      this.sun = sun;

      // The camera-side fill is the SKY, not a second sun: with the key almost
      // behind the car, the face we look at is lit by the dome and nothing
      // else, and an unmotivated frontal light is what makes a render read as a
      // render.
      const fill = new THREE.DirectionalLight(0xa8c6f2, 1.25);
      fill.position.set(-14, 9, 14);
      scene.add(fill, fill.target);
      // A LOW warm bounce off the tarmac, which at this sun angle is receiving
      // the whole horizon band. Without it the sills and the lower fascia go to
      // the same black as the road and the car loses its bottom edge.
      const bounce = new THREE.DirectionalLight(0xffb376, 0.34);
      bounce.position.set(2, -8, 9);
      scene.add(bounce, bounce.target);
      const hemi = new THREE.HemisphereLight(0x93b4e8, 0x33281e, 0.85);
      scene.add(hemi);

      // ── IBL from the same sky the backdrop paints.
      const skyCv = buildSkyEquirect();
      const skyTex = new THREE.CanvasTexture(skyCv);
      skyTex.mapping = THREE.EquirectangularReflectionMapping;
      skyTex.colorSpace = THREE.SRGBColorSpace;
      const pmrem = new THREE.PMREMGenerator(renderer);
      this.pmrem = pmrem;
      const rt = pmrem.fromEquirectangular(skyTex);
      this.envRT = rt;
      scene.environment = rt.texture;
      scene.environmentIntensity = 1.9;
      skyTex.dispose();

      // ── the car.
      const build = buildCarBody({
        lod: 'rival',
        profileSeed: 0,
        paint: HERO_PAINT,
        tier: 'high',
      });
      this.car = build;
      this.triangles = build.triangles;
      const spin = new THREE.Group();
      this.spin = spin;
      // `buildCarBody` puts the ground at car-local y = −0.45.
      build.group.position.y = 0.45;
      spin.add(build.group);
      scene.add(spin);

      build.group.updateMatrixWorld(true);
      const bb = new THREE.Box3().setFromObject(build.group);
      if (Number.isFinite(bb.min.x) && bb.max.x > bb.min.x) {
        this.box = {
          len: bb.max.z - bb.min.z,
          wid: bb.max.x - bb.min.x,
          hgt: Math.max(0.5, bb.max.y),
        };
      }

      // ── the ground it stands on. A ShadowMaterial catches the cast shadow
      //    and is otherwise INVISIBLE, so the road the backdrop painted is the
      //    road, rather than being hidden under a second one that would have to
      //    match its tone at every pixel.
      const catcherGeo = new THREE.PlaneGeometry(200, 200);
      const catcherMat = new THREE.ShadowMaterial({ color: 0x05080f, opacity: 0.52 });
      const catcher = new THREE.Mesh(catcherGeo, catcherMat);
      catcher.rotation.x = -Math.PI * 0.5;
      catcher.receiveShadow = true;
      catcher.renderOrder = -1;
      scene.add(catcher);
      this.shadowCatcher = catcher;
      this.owned.push(catcherGeo, catcherMat);

      const poolTex = new THREE.CanvasTexture(buildContactPool());
      poolTex.colorSpace = THREE.SRGBColorSpace;
      const poolGeo = new THREE.PlaneGeometry(1, 1);
      const poolMat = new THREE.MeshBasicMaterial({
        map: poolTex,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      });
      const pool = new THREE.Mesh(poolGeo, poolMat);
      pool.rotation.x = -Math.PI * 0.5;
      pool.position.y = 0.012;
      pool.scale.set(this.box.wid + 0.75, this.box.len + 0.85, 1);
      pool.renderOrder = 2;
      spin.add(pool);
      this.owned.push(poolTex, poolGeo, poolMat);

      this.apply(solve);
      return true;
    } catch (err) {
      console.warn('[menu] hero unavailable', err);
      this.failed = true;
      this.dispose();
      return false;
    }
  }

  /** Re-frame for a new solve. Cheap; safe to call on every resize. */
  apply(solve: HeroSolve): void {
    const renderer = this.renderer;
    const camera = this.camera;
    if (!renderer || !camera || this.failed) return;
    this.solve = solve;
    const { cam } = solve;
    try {
      const cap = Math.sqrt(HERO_MAX_PIXELS / Math.max(1, cam.w * cam.h));
      const dpr = Math.min(window.devicePixelRatio || 1, HERO_MAX_DPR, cap);
      renderer.setPixelRatio(dpr);
      renderer.setSize(cam.w, cam.h, false);
      camera.aspect = cam.w / cam.h;
      camera.fov = HERO_FOV_Y / DEG;
      camera.position.set(0, cam.camY, 0);
      // `camera.rotation.x = −pitch`: three's default camera looks down −Z, and
      // a POSITIVE rotation about +X tips that forward vector UP.
      camera.rotation.set(-cam.pitch, 0, 0);
      camera.updateProjectionMatrix();

      if (this.spin) this.spin.position.set(solve.rigX, 0, -solve.dist);
      if (this.sun) {
        this.sun.target.position.set(solve.rigX, 0.45, -solve.dist);
        this.sun.position
          .set(
            Math.sin(SUN_AZ) * Math.cos(SUN_EL),
            Math.sin(SUN_EL),
            -Math.cos(SUN_AZ) * Math.cos(SUN_EL),
          )
          .multiplyScalar(24)
          .add(this.sun.target.position);
        this.sun.target.updateMatrixWorld();
      }
      if (this.shadowCatcher) this.shadowCatcher.position.set(solve.rigX, 0, -solve.dist);
      this.dirty = true;
    } catch (err) {
      console.warn('[menu] hero reframe failed', err);
      this.failed = true;
    }
  }

  /**
   * One frame. `t` is seconds since the screen opened.
   *
   * Returns true when it drew, so the caller can turn the canvas up on the
   * first one and — under reduce — know that the loop may now stop.
   */
  render(t: number): boolean {
    const renderer = this.renderer;
    const scene = this.scene;
    const camera = this.camera;
    const spin = this.spin;
    if (!renderer || !scene || !camera || !spin || this.failed) return false;
    if ((this.reduced || this.still) && !this.dirty) return false;
    // GUARD 2 — the frame budget. `costMs` is 0 until the first frame has been
    // timed, so this is a plain 30 Hz cap on anything that can keep up.
    const nowMs = t * 1000;
    if (!this.dirty && nowMs - this.lastAt < Math.max(1000 / HERO_HZ, this.costMs * HERO_DUTY)) {
      return false;
    }
    this.lastAt = nowMs;
    try {
      // Under reduce, the middle of the arc — the pose the sweep spends most of
      // its time near, so a still frame and a moving one are the same picture.
      spin.rotation.y = this.reduced
        ? HERO_YAW_MID
        : HERO_YAW_MID + HERO_YAW_AMP * Math.sin((t * Math.PI * 2) / HERO_YAW_PERIOD);
      const t0 = performance.now();
      renderer.render(scene, camera);
      const cost = performance.now() - t0;
      // Frame 0 carries every shader compile in the scene; frame 1 onward is
      // the steady state the budget is about.
      if (this.frames >= 1) this.costMs = this.costMs === 0 ? cost : this.costMs * 0.7 + cost * 0.3;
      this.frames++;
      if (this.frames >= 3 && this.costMs > HERO_STILL_MS) {
        console.warn(`[menu] hero costs ${this.costMs.toFixed(0)}ms/frame on "${this.gpu}" — holding a still`);
        this.still = true;
      }
      this.dirty = false;
      if (!this.painted) {
        this.painted = true;
        this.canvas.classList.add('is-lit');
      }
      return true;
    } catch (err) {
      console.warn('[menu] hero render failed', err);
      this.failed = true;
      this.canvas.remove();
      return false;
    }
  }

  /** For `tools/` — the same reasoning as `window.__post` in main.ts. */
  report(): Record<string, unknown> {
    const s = this.solve;
    return {
      ok: this.ready && !this.failed,
      painted: this.painted,
      software: this.software,
      gpu: this.gpu,
      still: this.still,
      costMs: +this.costMs.toFixed(2),
      frames: this.frames,
      paint: HERO_PAINT,
      triangles: this.triangles,
      box: this.box,
      draws: this.renderer ? this.renderer.info.render.calls : 0,
      dist: s ? +s.dist.toFixed(2) : 0,
      rigX: s ? +s.rigX.toFixed(2) : 0,
      horizon: s ? +s.cam.horizon.toFixed(4) : 0,
      carW: s ? Math.round(s.carW) : 0,
      carH: s ? Math.round(s.carH) : 0,
    };
  }

  dispose(): void {
    if (this.onLost) {
      this.canvas.removeEventListener('webglcontextlost', this.onLost, false);
      this.onLost = null;
    }
    try {
      this.car?.dispose();
    } catch {
      /* a menu tearing down must not be able to throw into boot */
    }
    this.car = null;
    for (const o of this.owned) {
      try {
        o.dispose();
      } catch {
        /* ignore */
      }
    }
    this.owned.length = 0;
    try {
      this.envRT?.dispose();
      this.pmrem?.dispose();
    } catch {
      /* ignore */
    }
    this.envRT = null;
    this.pmrem = null;
    if (this.scene) {
      this.scene.environment = null;
      this.scene.clear();
      this.scene = null;
    }
    const r = this.renderer;
    const raw = this.rawGl;
    this.renderer = null;
    this.rawGl = null;
    if (!r && raw) {
      // Bailed out before three took ownership (software renderer). The context
      // is ours to give back.
      try {
        raw.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        /* ignore */
      }
    }
    if (r) {
      try {
        r.dispose();
        // EXPLICIT. `dispose()` releases three's own objects but leaves the
        // context alive until the canvas is collected, and `main.ts` creates
        // the game's renderer within milliseconds of this running — two live
        // contexts on a machine with a per-page limit is not a risk worth
        // taking for a menu that is already gone.
        r.forceContextLoss();
      } catch {
        /* ignore */
      }
    }
    this.canvas.remove();
  }
}

// ─────────────────────────────────────────────────────────────────── the cards

interface Card {
  readonly info: CircuitInfo;
  readonly root: HTMLButtonElement;
  readonly canvas: HTMLCanvasElement;
  readonly outline: CircuitOutline | null;
  /**
   * This circuit's size as a FRACTION OF THE LARGEST in the catalogue, in world
   * metres. 1.0 for Ashcombe GP (2778 m across), 0.564 for the Club (1568 m).
   * Both used to be fitted to their own canvas, so a 10.04 km circuit and a
   * 4.77 km circuit rendered at identical size and the hero graphic stated the
   * opposite of the stat printed beneath it.
   */
  readonly scaleRel: number;
  /** Backing-store size actually in effect, so a redraw does not resize (and
   *  therefore clear) the canvas on every frame of the trace. */
  cssW: number;
  cssH: number;
  /** Baked once per size. The trace redraws ~66 times; rebuilding the polyline
   *  each of those frames would be the one avoidable allocation here. */
  path: Path2D | null;
  /** Canvas-space polyline and its cumulative arc length — the trace's leading
   *  highlight and the direction arrow are both looked up in these. */
  poly: Float32Array | null;
  cum: Float32Array | null;
  pathLen: number;
  /** performance.now() when the trace began; -1 when not tracing. */
  traceT0: number;
  dirty: boolean;
}

const PLAN_BASE = 2.2;
const PLAN_ACCENT = 3.8;
const PLAN_CORE = 1.5;
const TICK_LEN = 11;

/** Point + unit tangent at arc length `u * total` along a card's baked polyline. */
function polyAt(card: Card, u: number, out: { x: number; y: number; tx: number; ty: number }): boolean {
  const poly = card.poly;
  const cum = card.cum;
  if (!poly || !cum || cum.length < 2) return false;
  const n = cum.length - 1;
  const target = Math.max(0, Math.min(1, u)) * cum[n];
  let lo = 0;
  let hi = n;
  while (lo < hi - 1) {
    const m = (lo + hi) >> 1;
    if (cum[m] <= target) lo = m;
    else hi = m;
  }
  const seg = cum[lo + 1] - cum[lo];
  const f = seg > 1e-6 ? (target - cum[lo]) / seg : 0;
  const ax = poly[lo * 2];
  const ay = poly[lo * 2 + 1];
  const bx = poly[(lo + 1) * 2];
  const by = poly[(lo + 1) * 2 + 1];
  out.x = ax + (bx - ax) * f;
  out.y = ay + (by - ay) * f;
  const l = Math.hypot(bx - ax, by - ay) || 1;
  out.tx = (bx - ax) / l;
  out.ty = (by - ay) / l;
  return true;
}

const scratchPt = { x: 0, y: 0, tx: 0, ty: 0 };

/**
 * Stroke the circuit's plan outline.
 *
 * `circuitOutline`'s normalised space (world x → x, world z → y, bbox-fitted and
 * letterboxed exactly as `HUD.buildMinimapPoints` does) is mapped onto a centred
 * square whose side is `scaleRel` of the largest the canvas can hold — so the
 * two circuits are drawn AT ONE WORLD SCALE and the menu silhouette and the
 * in-game minimap remain the same shape the same way round, by construction.
 */
function drawPlan(card: Card, selected: boolean, trace: number): void {
  const cv = card.canvas;
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  if (w < 4 || h < 4) return;
  const resized = card.cssW !== w || card.cssH !== h;
  if (resized) {
    cv.width = Math.round(w * PLAN_SS);
    cv.height = Math.round(h * PLAN_SS);
    card.cssW = w;
    card.cssH = h;
    card.path = null;
  }
  const c = cv.getContext('2d');
  if (!c) return;
  c.setTransform(PLAN_SS, 0, 0, PLAN_SS, 0, 0);
  c.clearRect(0, 0, w, h);

  const o = card.outline;
  if (!o || o.pts.length < 6) return;
  const pad = Math.max(9, Math.min(w, h) * 0.08);
  const box = Math.min(w, h) - pad * 2;
  const s = box * card.scaleRel;
  if (s <= 1) return;
  const ox = (w - s) * 0.5;
  const oy = (h - s) * 0.5;
  const n = o.pts.length >> 1;

  if (!card.path) {
    // Path, polyline and arc length in one pass. The length is the dash period
    // the trace animates against and the parameter its head is found by.
    const poly = new Float32Array((n + 1) * 2);
    const cum = new Float32Array(n + 1);
    const path = new Path2D();
    let px = ox + o.pts[0] * s;
    let py = oy + o.pts[1] * s;
    poly[0] = px;
    poly[1] = py;
    path.moveTo(px, py);
    let len = 0;
    for (let i = 1; i <= n; i++) {
      const k = (i % n) * 2;
      const x = ox + o.pts[k] * s;
      const y = oy + o.pts[k + 1] * s;
      path.lineTo(x, y);
      len += Math.hypot(x - px, y - py);
      poly[i * 2] = x;
      poly[i * 2 + 1] = y;
      cum[i] = len;
      px = x;
      py = y;
    }
    path.closePath();
    card.path = path;
    card.poly = poly;
    card.cum = cum;
    card.pathLen = len;
  }
  const path = card.path;
  const len = card.pathLen;

  c.lineCap = 'round';
  c.lineJoin = 'round';
  c.setLineDash([]);
  c.lineDashOffset = 0;

  // The shape is ALWAYS legible: the unselected stroke is the base layer under
  // the selected one, so the trace draws over a road that is already there
  // rather than over nothing.
  c.lineWidth = PLAN_BASE;
  c.strokeStyle = selected ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.52)';
  c.stroke(path);

  if (selected) {
    if (trace < 1) {
      c.setLineDash([len, len]);
      c.lineDashOffset = len * (1 - trace);
    }
    // ACCENT INK WITH A WHITE CORE. The previous pass laid a shadowBlur=6 glow
    // and then painted #ffffff straight over it at full width, so the selected
    // silhouette was pure white and the "only glow anywhere on this screen"
    // measured +20/255 of blue decaying inside 2px — not perceptible. Here the
    // accent is a real 3.8px stroke and the white is a 1.5px core inside it, so
    // the line reads as accent-coloured at every distance.
    c.save();
    c.shadowColor = 'rgba(78,198,255,0.6)';
    c.shadowBlur = 11;
    c.lineWidth = PLAN_ACCENT;
    c.strokeStyle = 'rgba(78,198,255,0.75)';
    c.stroke(path);
    c.restore();
    c.lineWidth = PLAN_ACCENT;
    c.strokeStyle = '#4ec6ff';
    c.stroke(path);
    c.lineWidth = PLAN_CORE;
    c.strokeStyle = '#ffffff';
    c.stroke(path);
    c.setLineDash([]);
    c.lineDashOffset = 0;

    // The leading highlight — the reason the trace exists. A bright head running
    // the lap once, over a shape already drawn beneath it.
    if (trace < 1 && trace > 0 && polyAt(card, trace, scratchPt)) {
      c.save();
      c.shadowColor = 'rgba(180,232,255,0.95)';
      c.shadowBlur = 16;
      c.fillStyle = '#ffffff';
      c.beginPath();
      c.arc(scratchPt.x, scratchPt.y, 3.1, 0, Math.PI * 2);
      c.fill();
      c.restore();
    }
  }

  // DIRECTION OF TRAVEL. The plans carried none, and the two layouts run
  // opposite ways round (GP anticlockwise, Club clockwise) — which is a real
  // difference between them that the graphic simply did not state.
  if (polyAt(card, 0.12, scratchPt)) {
    const a = Math.max(5.5, Math.min(w, h) * 0.028);
    const { x, y, tx, ty } = scratchPt;
    c.beginPath();
    c.moveTo(x + tx * a, y + ty * a);
    c.lineTo(x - tx * a * 0.55 - ty * a * 0.62, y - ty * a * 0.55 + tx * a * 0.62);
    c.lineTo(x - tx * a * 0.55 + ty * a * 0.62, y - ty * a * 0.55 - tx * a * 0.62);
    c.closePath();
    c.fillStyle = selected ? '#ffffff' : 'rgba(255,255,255,0.60)';
    c.fill();
  }

  // Start/finish: a bar on ONE side of the path — the outboard side, away from
  // the middle of the circuit. Drawn symmetrically it read as a crosshair.
  const tx0 = ox + o.startX * s;
  const ty0 = oy + o.startY * s;
  const sgn = o.startNX * o.outX + o.startNY * o.outY >= 0 ? 1 : -1;
  const bx = o.startNX * sgn * TICK_LEN;
  const by = o.startNY * sgn * TICK_LEN;
  c.beginPath();
  c.moveTo(tx0, ty0);
  c.lineTo(tx0 + bx, ty0 + by);
  c.lineWidth = 2.4;
  c.lineCap = 'butt';
  c.strokeStyle = selected ? '#ffffff' : 'rgba(255,255,255,0.62)';
  c.stroke();
  c.beginPath();
  c.arc(tx0 + bx, ty0 + by, 2.2, 0, Math.PI * 2);
  c.fillStyle = selected ? '#ffffff' : 'rgba(255,255,255,0.62)';
  c.fill();
}

function buildCard(info: CircuitInfo, index: number, scaleRel: number): Card {
  const root = el('button', 'ms-card');
  root.type = 'button';
  root.setAttribute('role', 'radio');
  root.dataset.id = info.id;
  root.style.setProperty('--ms-delay', `${120 + index * 70}ms`);
  // The FULL name lives here even though the card prints only the layout, so a
  // screen reader still hears "Ashcombe Grand Prix" rather than "Grand Prix".
  root.setAttribute(
    'aria-label',
    `${info.name}. ${info.blurb} Length ${info.lengthKm} kilometres, ` +
      `${info.corners} corners, grade ${info.difficulty} of 3.`,
  );

  // The card's fill + blur live on their own layer, clipped by the card's
  // overflow: hidden — see the .ms-mat note in mainScreenStyles.ts. It is a
  // <span>, not a pseudo-element, because ::before is already the accent rail.
  const mat = el('span', 'ms-mat');
  mat.setAttribute('aria-hidden', 'true');
  root.appendChild(mat);

  const canvas = el('canvas', 'ms-plan');
  canvas.setAttribute('aria-hidden', 'true');
  root.appendChild(canvas);

  root.appendChild(el('div', 'ms-name', info.layout));
  root.appendChild(el('div', 'ms-blurb', info.blurb));

  const stats = el('div', 'ms-stats');
  stats.setAttribute('aria-hidden', 'true');

  const mkStat = (label: string): HTMLSpanElement => {
    const cell = el('div', 'ms-stat');
    cell.appendChild(el('span', 'k', label));
    const v = el('span', 'v');
    cell.appendChild(v);
    stats.appendChild(cell);
    return v;
  };

  const lenV = mkStat('Length');
  lenV.appendChild(document.createTextNode(info.lengthKm.toFixed(2)));
  lenV.appendChild(el('span', 'u', 'km'));

  // CORNERS, derived — not the element count, which was 12 on both layouts and
  // made a third of a comparison UI differentiate nothing.
  const cornerV = mkStat('Corners');
  cornerV.textContent = String(info.corners);

  // The scale is stated. Three chevrons measuring 14x9 px inside a 130 px cell
  // with no "of 3" anywhere was a smudge, not a meter.
  const gradeV = mkStat('Grade');
  if (info.difficulty >= 3) gradeV.classList.add('grade-3');
  gradeV.appendChild(document.createTextNode(String(info.difficulty)));
  gradeV.appendChild(el('span', 'u', '/3'));

  root.appendChild(stats);

  return {
    info,
    root,
    canvas,
    outline: safeOutline(info.id),
    scaleRel,
    cssW: 0,
    cssH: 0,
    path: null,
    poly: null,
    cum: null,
    pathLen: 0,
    traceT0: -1,
    dirty: true,
  };
}

/**
 * The outline is the one thing on this screen computed by another agent's
 * module. If it ever throws or comes back malformed the card must still render
 * its name, blurb and stats — a missing silhouette is a blemish, a thrown
 * exception before `initTextures()` is a black screen.
 */
function safeOutline(id: string): CircuitOutline | null {
  try {
    const o = circuitOutline(id);
    if (!o || !o.pts || o.pts.length < 6) return null;
    return o;
  } catch (err) {
    console.warn('[menu] circuit outline unavailable', err);
    return null;
  }
}

// ───────────────────────────────────────────────────────────────────── the API

/**
 * Show the circuit-select screen. Resolves with the chosen circuit id AFTER its
 * own fade-out and DOM removal, so no boot work is ever contended by an
 * animation.
 *
 * Skips itself entirely (resolving immediately with the stored selection) under
 * automation or when the URL says so — see the automation note at the top.
 */
export function showMainScreen(opts: MainScreenOptions = {}): Promise<string> {
  // A catalogue with nothing in it would give the screen no cards and no
  // selection to resolve with. It cannot happen today, but a menu that hangs
  // boot forever is the one failure mode with no recovery for the player.
  if (CIRCUITS.length === 0) return Promise.resolve(getCircuitId());
  if (decideSkip().skip) return Promise.resolve(getCircuitId());

  return new Promise<string>((resolve) => {
    const reduced = prefersReducedMotion();
    injectMainScreenStyles();

    // ── DOM ────────────────────────────────────────────────────────────────
    const root = el('div', reduced ? MAIN_ROOT_CLASS : `${MAIN_ROOT_CLASS} ms-anim`);
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Horizon Drive — select circuit');

    const backdrop = new Backdrop();
    if (backdrop.ok) {
      backdrop.build(window.innerWidth, window.innerHeight, null);
      root.appendChild(backdrop.canvas);
    }
    // The 3D layer sits between the painted backdrop and the two light washes,
    // so the key light, the aerial haze and the vignette grade the car and the
    // landscape TOGETHER. It is one image, not a sprite pasted onto a poster.
    const stage = new HeroStage();
    let stageLive = false;
    root.appendChild(stage.canvas);
    root.appendChild(el('div', 'ms-key'));
    root.appendChild(el('div', 'ms-vig'));

    const safe = el('div', 'ms-safe');
    root.appendChild(safe);

    const col = el('div', 'ms-col');
    safe.appendChild(col);

    // ── masthead. The wordmark is the hero; the venue is stated once, here,
    //    and the cards carry only the layout name.
    const head = el('div', 'ms-head');
    const title = el('h1', 'ms-title', 'Horizon Drive');
    head.appendChild(title);
    head.appendChild(el('div', 'ms-tr'));
    const sub = el('div', 'ms-sub');
    const venues = new Set(CIRCUITS.map((c) => c.venue));
    if (venues.size === 1 && CIRCUITS[0].venue) {
      sub.appendChild(el('span', 'venue', CIRCUITS[0].venue));
      sub.appendChild(el('span', 'only-wide', ' Circuit'));
      sub.appendChild(document.createTextNode(' · Select layout'));
    } else {
      sub.appendChild(document.createTextNode('Select circuit'));
    }
    head.appendChild(sub);
    col.appendChild(head);

    // ── the card list. THE ONLY SCROLLING BOX, and it contains only cards.
    const list = el('div', 'ms-list');
    const scroll = el('div', 'ms-scroll');
    const group = el('div', 'ms-cards');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', 'Circuit');
    scroll.appendChild(group);
    list.appendChild(scroll);
    list.appendChild(el('div', 'ms-fade'));
    col.appendChild(list);

    // One world scale across every plan: the largest circuit fills its box and
    // the rest are drawn at their true relative size.
    const outlines = CIRCUITS.map((c) => safeOutline(c.id));
    let maxSpan = 0;
    for (const o of outlines) if (o && o.span > maxSpan) maxSpan = o.span;
    const cards: Card[] = CIRCUITS.map((info, i) => {
      const o = outlines[i];
      const rel = o && maxSpan > 0 ? Math.max(0.2, o.span / maxSpan) : 1;
      const card = buildCard(info, i, rel);
      group.appendChild(card.root);
      return card;
    });

    // ── the primary action, OUTSIDE the scroll container.
    const go = el('div', 'ms-go');
    const startBtn = el('button', 'ms-start', 'Start race');
    startBtn.type = 'button';
    // Under the button: WHAT IT WILL START, not a second copy of the footer's
    // legend. The full "Ashcombe Grand Prix" appears here and nowhere else on
    // the screen, so the venue/layout split the cards express still resolves
    // back to a name. It is also the screen's live region — the one instruction
    // a touch screen-reader user needs used to swap with no announcement at
    // all, because there was no [aria-live] anywhere in the document.
    const hint = el('div', 'ms-hint');
    hint.setAttribute('role', 'status');
    hint.setAttribute('aria-live', 'polite');
    go.appendChild(startBtn);
    go.appendChild(hint);
    col.appendChild(go);

    // ── footer: THIS screen's legend, not the car's.
    const foot = el('div', 'ms-foot');
    foot.appendChild(el('span', 'wide', '← → Select · Enter Start'));
    foot.appendChild(el('span', 'narrow', 'Tap to select · Start race to go'));
    safe.appendChild(foot);

    document.body.appendChild(root);
    // While a modal dialog owns the viewport, the boot overlay underneath it is
    // still in the accessibility tree. main.ts's revealBoot() clears this.
    const bootEl = document.getElementById('boot');
    bootEl?.setAttribute('aria-hidden', 'true');

    const sound = new MenuSound();

    // ── selection ──────────────────────────────────────────────────────────
    let index = Math.max(
      0,
      cards.findIndex((c) => c.info.id === getCircuitId()),
    );
    let done = false;

    const applySelection = (next: number, trace: boolean): void => {
      const clamped = ((next % cards.length) + cards.length) % cards.length;
      const changed = clamped !== index;
      index = clamped;
      for (let i = 0; i < cards.length; i++) {
        const card = cards[i];
        const sel = i === index;
        card.root.setAttribute('aria-checked', sel ? 'true' : 'false');
        // Roving tabindex — the radiogroup pattern: one stop for the whole
        // group, arrows move within it, Tab leaves it.
        card.root.tabIndex = sel ? 0 : -1;
        if (sel && changed && trace && !reduced) card.traceT0 = performance.now();
        else if (!sel) card.traceT0 = -1;
        card.dirty = true;
      }
      // The button used to be called just "Start race", so a user who tabbed
      // straight to it had no idea which circuit was armed. It now says so both
      // to the screen reader and on screen (the live region under it).
      startBtn.setAttribute('aria-label', `Start race on ${cards[index].info.name}`);
      hint.textContent = cards[index].info.name;
      if (changed) sound.move();
      kick();
    };

    const select = (next: number, focus: boolean, trace = true): void => {
      applySelection(next, trace);
      if (focus) cards[index].root.focus({ preventScroll: true });
    };

    /** Re-run the trace on the current card — the acknowledgement for a tap. */
    const retrace = (): void => {
      if (reduced) return;
      cards[index].traceT0 = performance.now();
      cards[index].dirty = true;
      kick();
    };

    // ── composition ────────────────────────────────────────────────────────
    //
    // WHERE THE CAR GOES IS MEASURED, NOT BROKEN-POINTED. The content column is
    // a real box with a real width at every viewport; the hero is composed into
    // whatever is left of the frame after it, and the horizon follows from
    // that (see `solveHero`). A breakpoint table would have had to guess the
    // column's width, and the column's width is `min(92vw, 78u)` against a
    // clamped root unit — i.e. a different number at almost every viewport.
    //
    // Two candidates, and the bigger one wins: BESIDE the column (the desktop
    // case — the empty right half the reviewers were describing) or BELOW it
    // (portrait, tablets). Under the floors there is genuinely nowhere to put a
    // car: a 118 px slot on an iPhone 14 in landscape yields a 31 px-tall car,
    // which reads as a rendering fault rather than as a hero, so that viewport
    // gets the improved landscape and no vehicle.
    const HERO_MIN_BAND_W = 190;
    const HERO_MIN_BAND_H = 86;

    const measureBand = (): HeroBand => {
      const W = window.innerWidth;
      const H = window.innerHeight;
      const none: HeroBand = { x: 0, y: 0, w: 0, h: 0, ok: false };
      try {
        const s = safe.getBoundingClientRect();
        const c = col.getBoundingClientRect();
        const f = foot.getBoundingClientRect();
        const gap = Math.max(16, Math.min(34, W * 0.014));
        // THE ART EDGE IS THE FRAME, NOT THE TITLE-SAFE RECT. The 5 % inset
        // exists so text and controls are never cropped by a bezel or an
        // overscan; a hero that stops short of it just wastes the corner of the
        // picture. It keeps a small margin so the car never sits flush.
        const artR = W - Math.max(8, W * 0.012);
        const beside: HeroBand = {
          x: c.right + gap,
          y: s.top,
          w: Math.max(0, artR - (c.right + gap)),
          h: Math.max(0, H - s.top),
          ok: true,
        };
        const below: HeroBand = {
          x: s.left,
          y: c.bottom + gap,
          w: Math.max(0, s.width),
          h: Math.max(0, f.top - gap - (c.bottom + gap)),
          ok: true,
        };
        const fits = (b: HeroBand): boolean => b.w >= HERO_MIN_BAND_W && b.h >= HERO_MIN_BAND_H;
        const bOk = fits(beside);
        const lOk = fits(below);
        if (bOk && lOk) return beside.w * beside.h >= below.w * below.h ? beside : below;
        if (bOk) return beside;
        if (lOk) return below;
        return none;
      } catch {
        return none;
      }
    };

    /**
     * Re-solve the composition and push it to both rasterisers.
     *
     * `stage.box` starts at the nominal car extents and becomes the measured
     * bounding box once the model exists, so this is called a second time
     * immediately after the build — before the canvas has faded in, so the
     * few-centimetre correction is never visible.
     */
    let solve: HeroSolve | null = null;
    const reframe = (): void => {
      const b = stage.box;
      solve = solveHero(measureBand(), window.innerWidth, window.innerHeight, b.len, b.wid, b.hgt);
      if (backdrop.ok) backdrop.build(window.innerWidth, window.innerHeight, solve);
      if (!stageLive) return;
      if (solve) {
        stage.apply(solve);
        if (stage.shown) stage.canvas.classList.add('is-lit');
      } else {
        // The frame shrank until there is nowhere to stand a car. Hide it
        // rather than let it collide with the content column.
        stage.canvas.classList.remove('is-lit');
      }
    };
    reframe();

    /**
     * Build the hero. Deferred, because `buildCarBody` and `PMREMGenerator`
     * together are tens of milliseconds of synchronous work and this screen's
     * job is to be interactive at first paint — the boot overlay under it has
     * already painted the same lockup, so any hitch here would land on a screen
     * the player is looking at rather than one they are waiting for.
     */
    const startStage = (): void => {
      // No solve yet means no room in the frame; the canvas stays mounted and
      // transparent so a resize that makes room can still light it.
      if (done || stageLive || stage.failed || !solve) return;
      if (!stage.start(solve, reduced)) {
        stage.canvas.remove();
        return;
      }
      stageLive = true;
      // The real silhouette, now that there is one.
      reframe();
      kick();
    };

    // ── the loop ───────────────────────────────────────────────────────────
    const t0 = performance.now();
    let lastBg = -1;
    let lastPad = 0;
    let raf = 0;
    let running = false;
    let needsBuild = false;

    /**
     * Nothing is dirty, nothing is tracing, the backdrop is provably static and
     * no gamepad has announced itself — so stop. The loop used to reschedule
     * unconditionally and was measured at 61 rAF/s under
     * `prefers-reduced-motion: reduce`, on a screen whose backdrop produced an
     * identical 96x96 pixel sum over 900 ms.
     */
    const canIdle = (): boolean => {
      if (!reduced || padConnected || done) return false;
      if (backdrop.ok && backdrop.dirty) return false;
      for (const card of cards) if (card.dirty || card.traceT0 >= 0) return false;
      // The hero draws ONE frame under reduce; `render()` returns false once it
      // has, so this only holds the loop open for that single frame. probe72
      // asserts the whole menu schedules <= 2 rAF in 900 ms here.
      if (stageLive && !stage.shown && !stage.failed) return false;
      return true;
    };

    const tick = (): void => {
      const now = performance.now();

      if (needsBuild) {
        needsBuild = false;
        reframe();
        lastBg = -1;
      }
      // ASK THE BACKDROP, do not infer from a clock. `lastBg` alone was the
      // reduced-motion bug: a rebuild clears the canvas, and only the object
      // that rebuilt it knows that happened.
      if (backdrop.ok && (backdrop.dirty || (!reduced && now - lastBg >= 1000 / BACKDROP_HZ))) {
        lastBg = now;
        backdrop.draw((now - t0) / 1000);
      }
      // The hero runs at the display rate rather than the backdrop's 30 Hz: the
      // backdrop's only moving content is two ridgelines drifting at 3.5 and
      // 9 px/s, and the car is turning.
      if (stageLive && solve) stage.render((now - t0) / 1000);

      for (let i = 0; i < cards.length; i++) {
        const card = cards[i];
        const sel = i === index;
        const tracing = sel && card.traceT0 >= 0 && now - card.traceT0 < TRACE_MS;
        if (!card.dirty && !tracing) continue;
        const raw = card.traceT0 < 0 ? 1 : (now - card.traceT0) / TRACE_MS;
        drawPlan(card, sel, easeOut(raw));
        card.dirty = tracing;
        if (sel && !tracing) card.traceT0 = -1;
      }

      pollPad(now);

      if (canIdle()) {
        running = false;
        return;
      }
      raf = requestAnimationFrame(tick);
    };

    function kick(): void {
      if (running || done) return;
      running = true;
      raf = requestAnimationFrame(tick);
    }

    // ── gamepad: it is a racing game ───────────────────────────────────────
    //
    // Polling `navigator.getGamepads()` allocates a fresh array every call, so
    // it is gated on the connect event (Chrome and Firefox both fire it, Chrome
    // on the pad's first input) with a slow fallback sweep for anything that
    // does not.
    let padAxis = 0;
    let padBtn = false;
    let padConnected = false;
    const onPadConnect = (): void => {
      padConnected = true;
      kick();
    };
    const pollPad = (now: number): void => {
      if (now - lastPad < (padConnected ? 100 : 1000)) return;
      lastPad = now;
      let pads: (Gamepad | null)[] | null = null;
      try {
        pads = navigator.getGamepads ? navigator.getGamepads() : null;
      } catch {
        pads = null;
      }
      if (!pads) return;
      let x = 0;
      let press = false;
      for (const p of pads) {
        if (!p) continue;
        padConnected = true;
        if (p.axes.length > 0 && Math.abs(p.axes[0]) > 0.5) x += Math.sign(p.axes[0]);
        // d-pad on the standard mapping: 14 left, 15 right.
        if (p.buttons.length > 15) {
          if (p.buttons[14]?.pressed) x -= 1;
          if (p.buttons[15]?.pressed) x += 1;
        }
        if (p.buttons.length > 0 && p.buttons[0]?.pressed) press = true;
      }
      const dir = x > 0 ? 1 : x < 0 ? -1 : 0;
      if (dir !== 0 && padAxis === 0) select(index + dir, true);
      padAxis = dir;
      if (press && !padBtn) finish();
      padBtn = press;
    };

    // ── input ──────────────────────────────────────────────────────────────
    let touchMode = false;
    /**
     * How many touch pointerdowns this screen has seen.
     *
     * TAP-TO-START REQUIRES AT LEAST TWO. The first tap on the already-selected
     * card used to start the race instantly, and the instruction warning you
     * that a tap starts appeared only as a side effect of that same tap — the
     * pointerdown that wrote "Tap a circuit twice" was the pointerdown that
     * committed. It was irreversible: there is no Escape branch and no way back
     * to the menu anywhere in the game, so recovery was a page reload plus a
     * second world build. Counting the downs makes "the first touch is never a
     * commit" true by construction, on any device, whatever the hint says and
     * whenever it was painted.
     */
    let touchDowns = 0;

    /**
     * ONE class, from ONE signal, driving the footer legend — and nothing else
     * on the screen restates the controls, so there is no second string to
     * disagree with it.
     */
    const setTouch = (on: boolean): void => {
      touchMode = on;
      root.classList.toggle('ms-touch', on);
    };
    setTouch(coarsePointer());

    const onPointerDown = (e: PointerEvent): void => {
      gestureSeen = true;
      if (e.pointerType === 'touch') {
        touchDowns++;
        if (!touchMode) setTouch(true);
      }
    };

    /**
     * Is there anything below the fold in the card list?
     *
     * The 2px slack is sub-pixel noise, not a fudge — card heights land on
     * fractions like 500.3 and `clientHeight` floors while `scrollHeight`
     * ceils. See also `ENTRY_MS`: while the entry animation is still applied,
     * Chrome reserves its full `translateY(16px)` range in the SCROLLABLE
     * overflow area, so this reported 12px of scroll on a screen with nothing
     * below the fold at every viewport measured. That mattered: it lit the
     * scroll affordance and it handed ArrowDown to the browser instead of the
     * selection.
     *
     * So the question is asked of the CONTENT — the card row's laid-out height
     * against the container's content box — which no amount of ink overflow can
     * move.
     */
    const listCanScroll = (): boolean =>
      group.getBoundingClientRect().height - (scroll.clientHeight - RING_REACH * 2) > 2;

    const syncScrollAffordance = (): void => {
      list.classList.toggle('is-scroll', listCanScroll());
    };

    /**
     * Tab stays inside the dialog.
     *
     * The screen declares `role="dialog" aria-modal="true"`, and measured Tab
     * order ran card → START → BODY → card: focus left the dialog to the
     * document and, in a real browser, on to the browser chrome. Two stops (the
     * roving card and the button) is the whole cycle.
     */
    const trapTab = (e: KeyboardEvent): void => {
      const stops: HTMLElement[] = [cards[index].root, startBtn];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? at <= 0
          ? stops.length - 1
          : at - 1
        : at < 0 || at >= stops.length - 1
          ? 0
          : at + 1;
      e.preventDefault();
      stops[next].focus({ preventScroll: true });
    };

    const onKey = (e: KeyboardEvent): void => {
      if (done) return;
      // BROWSER AND OS SHORTCUTS ARE NOT OURS. Without this, Cmd+Left/Right
      // (Back/Forward on macOS), Cmd+D (bookmark) and Ctrl+A were all swallowed
      // and repurposed as circuit selection — measured, each moved the
      // selection from 0 to 1.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      gestureSeen = true;
      const k = e.key;

      if (k === 'Tab') {
        trapTab(e);
        return;
      }

      // Never steal focus from the primary button: arrowing while START is
      // focused used to yank the caret back into the card row.
      const keepFocus = document.activeElement !== startBtn;
      const scrollable = listCanScroll();

      if (k === 'ArrowRight' || k === 'd' || k === 'D') {
        e.preventDefault();
        select(index + 1, keepFocus);
      } else if (k === 'ArrowLeft' || k === 'a' || k === 'A') {
        e.preventDefault();
        select(index - 1, keepFocus);
      } else if (k === 'ArrowDown' || k === 's' || k === 'S') {
        // If the list overflows, Down belongs to the scroll container. The
        // handler used to preventDefault() every arrow at window capture, so on
        // a short viewport an overflowing panel could not be scrolled by
        // keyboard at all and the primary action was unreachable.
        if (scrollable && k === 'ArrowDown') return;
        e.preventDefault();
        select(index + 1, keepFocus);
      } else if (k === 'ArrowUp' || k === 'w' || k === 'W') {
        if (scrollable && k === 'ArrowUp') return;
        e.preventDefault();
        select(index - 1, keepFocus);
      } else if (k === 'Enter') {
        e.preventDefault();
        finish();
      } else if (k === ' ' || k === 'Spacebar') {
        // Same reasoning: Space is the other conventional "scroll down".
        if (scrollable) return;
        // Space also fires a click on whichever button has focus; `finish` is
        // idempotent, and preventDefault stops the page from scrolling.
        e.preventDefault();
        finish();
      } else if (k === 'Home') {
        e.preventDefault();
        select(0, keepFocus);
      } else if (k === 'End') {
        e.preventDefault();
        select(cards.length - 1, keepFocus);
      }
      // Escape is deliberately not handled: this screen is the root of the app
      // and there is nothing behind it to dismiss to. Nothing advertises it
      // either — the footer that used to claim "ESC SETTINGS" is now this
      // screen's own legend.
    };

    cards.forEach((card, i) => {
      card.root.addEventListener('click', () => {
        if (i === index) {
          if (touchMode && touchDowns >= 2) finish();
          else if (touchMode) retrace();
          return;
        }
        // focus: true. Chromium focuses buttons on mousedown so activeElement
        // followed the click by accident; Safari (and therefore every browser
        // on iOS/iPadOS) does not, which left the roving tabIndex=0 on a card
        // that was not the focused element until the next arrow press.
        select(i, true);
      });
      // NO dblclick HANDLER. It used to select and immediately finish, so a
      // habitual double-clicker launched a 10 km race they were only
      // inspecting — with the same no-way-back as the touch case, and while the
      // on-screen hint advertised "Click" as the SELECTION gesture.
    });
    startBtn.addEventListener('click', () => finish());
    root.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('gamepadconnected', onPadConnect);
    scroll.addEventListener('scroll', syncScrollAffordance, { passive: true });

    const onResize = (): void => {
      needsBuild = true;
      for (const card of cards) card.dirty = true;
      syncScrollAffordance();
      // A viewport that grows into having room for a car gets one.
      if (!stageLive) {
        reframe();
        startStage();
      }
      kick();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);

    // ── exit ───────────────────────────────────────────────────────────────
    let openTrace = 0;
    let entryDone = 0;
    function finish(): void {
      if (done) return;
      done = true;
      const id = cards[index].info.id;
      // Persist BEFORE the animation: a probe (or a player closing the tab
      // mid-fade) must see the choice land regardless of what happens next.
      // This is the ONLY place the selection is written to storage — a default
      // nobody picked and a `?circuit=` in a shared link are both session-only.
      setCircuitId(id);
      // Belt as well as braces: MenuSound swallows its own failures, and the
      // exit must not depend on that staying true.
      try {
        sound.confirm();
      } catch (err) {
        console.warn('[menu] confirm tone threw', err);
      }
      try {
        opts.onExit?.();
      } catch (err) {
        console.warn('[menu] onExit threw', err);
      }
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('gamepadconnected', onPadConnect);
      root.classList.add('ms-out');
      window.clearTimeout(openTrace);
      window.clearTimeout(entryDone);
      window.setTimeout(
        () => {
          cancelAnimationFrame(raf);
          running = false;
          window.removeEventListener('resize', onResize);
          window.removeEventListener('orientationchange', onResize);
          root.remove();
          removeMainScreenStyles();
          backdrop.dispose();
          // BEFORE main.ts's `createRenderer`, which is the next thing that
          // happens after this promise resolves — the page must never hold two
          // WebGL contexts.
          stage.dispose();
          sound.dispose();
          delete (window as { __menu?: unknown }).__menu;
          resolve(id);
        },
        reduced ? EXIT_MS_REDUCED : EXIT_MS,
      );
    }

    // A handle for `tools/probe72.mjs` — the same reasoning as `window.__post`
    // in main.ts: a subsystem nothing in tools/ can reach is a subsystem nobody
    // can prove anything about.
    (window as unknown as { __menu: unknown }).__menu = {
      ids: cards.map((c) => c.info.id),
      get selected(): string {
        return cards[index].info.id;
      },
      get touch(): boolean {
        return touchMode;
      },
      get scrollable(): boolean {
        return listCanScroll();
      },
      /** The hero, measurable. Same reasoning as `window.__post` in main.ts: a
       *  subsystem nothing in `tools/` can reach is one nobody can prove
       *  anything about — and this one is 3D content composed over a 2D one, so
       *  a screenshot alone cannot say whether they agree. */
      get hero(): Record<string, unknown> {
        return { live: stageLive, band: measureBand(), ...stage.report() };
      },
      select: (id: string): void => {
        const i = cards.findIndex((c) => c.info.id === id);
        if (i >= 0) select(i, false);
      },
      start: (id?: string): void => {
        if (id) {
          const i = cards.findIndex((c) => c.info.id === id);
          if (i >= 0) select(i, false);
        }
        finish();
      },
      element: root,
    };

    // Paint the initial selection. DOWN HERE, not next to `applySelection`:
    // it calls `kick()`, and `running` / `padConnected` are `let` bindings
    // declared below it — calling it earlier threw a TDZ ReferenceError before
    // the screen ever mounted.
    applySelection(index, false);

    // First layout has happened by the time this fires, so the plan canvases
    // measure a real box rather than zero.
    requestAnimationFrame(() => {
      for (const card of cards) card.dirty = true;
      syncScrollAffordance();
      cards[index].root.focus({ preventScroll: true });
      kick();
      // The hero, on the frame AFTER the one that paints the menu — so the
      // ~30 ms of `buildCarBody` + PMREM lands behind a screen that is already
      // up and already interactive, rather than in front of one that is not.
      requestAnimationFrame(() => {
        reframe();
        startStage();
      });
      // The trace RUNS ON OPEN, once the selected card's entry animation has
      // landed — otherwise the screen's one moment of delight fires at most
      // once per session, over a shape already fully drawn beneath it.
      if (!reduced) {
        openTrace = window.setTimeout(() => {
          if (done) return;
          cards[index].traceT0 = performance.now();
          cards[index].dirty = true;
          kick();
        }, 120 + index * 70 + OPEN_TRACE_DELAY);
        // See ENTRY_MS: the finished animation must be taken off the tree or it
        // keeps reserving its own translate range as scrollable overflow.
        entryDone = window.setTimeout(() => {
          root.classList.remove('ms-anim');
          syncScrollAffordance();
        }, ENTRY_MS);
      }
    });
  });
}

/**
 * Should the menu show at all?
 *
 * `?circuit=<id>` also SETS the selection FOR THIS SESSION ONLY, which is how
 * the capture harness is pointed at one layout or the other:
 *
 *     node tools/capture.mjs --url 'http://127.0.0.1:5199/?circuit=ashcombe-club'
 *
 * Two things this used to get wrong. It called `setCircuitId`, which writes
 * localStorage — so a shared or bookmarked link silently rewrote the player's
 * default for every future visit. And it skipped the menu on the mere PRESENCE
 * of the parameter, so a mistyped `?circuit=ashcombe-clb` logged a warning
 * nobody would ever see and then deleted the whole screen. Both are fixed by
 * routing through `setSessionCircuitId`, which validates and reports.
 */
function decideSkip(): { skip: boolean } {
  let params: URLSearchParams | null = null;
  try {
    params = new URLSearchParams(window.location.search);
  } catch {
    params = null;
  }

  const wanted = params?.get('circuit');
  const urlChose = wanted ? setSessionCircuitId(wanted) : false;

  const forced = params?.get('menu');
  if (forced === '1' || forced === 'true') return { skip: false };
  if (forced === '0' || forced === 'false') return { skip: true };

  // Explicitly asked for a circuit, AND the id was real → the choice is made.
  // A typo falls through to the menu.
  if (urlChose) return { skip: true };

  // Automation, in development only — see the note at the top of this file.
  let automated = false;
  try {
    automated = navigator.webdriver === true && import.meta.env.DEV;
  } catch {
    automated = false;
  }
  return { skip: automated };
}
