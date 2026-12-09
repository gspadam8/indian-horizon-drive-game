/**
 * ─────────────────────────────────────────────────────────────────────────────
 * HORIZON DRIVE — HUD
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * DOM + CSS for everything that is text or a box (sharp at any DPI, free to
 * composite, zero draw calls); 2D canvas for the only two widgets that genuinely
 * need per-frame vector drawing — the tachometer and the minimap. Each of those
 * is TWO stacked canvases: a static layer (arc, ticks, redline, circuit
 * outline) painted once per resize, and a live layer holding just the needle /
 * trace / blips. Re-rasterising graduated ticks sixty times a second would be
 * pure waste.
 *
 * PERFORMANCE CONTRACT
 *  • No allocation in update(): every vector, sample and projection target is a
 *    module- or instance-scope scratch object; the standings sort and the
 *    standings window reuse one array each; canvases are sized without ever
 *    reading layout.
 *  • The DOM is written only when a *displayed* value changes. Every text node
 *    is wrapped in a `Cell` that compares against the last string it wrote, and
 *    numbers are compared numerically *before* they are formatted, so a
 *    stationary car costs zero string allocations.
 *  • Nothing in the loop touches a layout-inducing property. Motion is
 *    transform + opacity only. The two exceptions to "no per-frame style
 *    writes" (input bar, drift meter) write `transform: scaleX`, which stays on
 *    the compositor, and only when the value moves by >1%.
 *  • Canvas backing stores are derived from the same clamp() expression the CSS
 *    uses (see `rootUnit()`), so nothing here calls getBoundingClientRect() —
 *    with one exception: `auditSafeArea()`, a dev-only one-shot title-safe
 *    check that runs 1.2 s after boot on localhost and never again.
 *
 * DEFENSIVE BY DESIGN
 *  Race and Traffic are separate subsystems that may deliver an empty standings
 *  list, a lapProgress that never advances, a checkpoint list expressed in
 *  normalised units rather than metres, or no events at all. Every panel
 *  degrades to something that still looks deliberate: standings collapse to the
 *  position hero, sector splits read as pending (never as a clamp constant and
 *  never as the cumulative lap clock), and the HUD derives its own lap progress
 *  from `road.projectPoint` when the race system does not supply one.
 *
 * OWNERSHIP OF STATE
 *  A piece of game state gets exactly ONE presentation. The off-track condition
 *  is owned by the bottom-centre chip; off-track notifications arriving on the
 *  race event feed are swallowed so the same state cannot appear twice in two
 *  different treatments in the same frame.
 */

import * as THREE from 'three';
import type {
  GameContext,
  IHUD,
  RacerProgress,
  RaceState,
  RoadSample,
  VehicleTelemetry,
} from '../core/types';
import { SurfaceType, clamp, damp, TAU } from '../core/types';
import { C, FONT_NUM, GAUGE, HUD_SS, MAP_SIZE, injectHudStyles, rootUnit } from './hudStyles';
import { getActiveSprint } from '../world/sprintSelection';
import { getCircuitInfo } from '../world/circuits';

// ─────────────────────────────────────────────────────────── tuning

const FEED_CARDS = 5;
const CARD_LIFE = 4.2;
const CARD_FADE = 0.55;
/** Leaders + ellipsis + the player's immediate neighbours. */
const STANDING_ROWS = 7;
/** Classification rows always shown at the top of the live board. */
const LEAD_ROWS = 3;
const FINISH_ROWS = 8;
/** Circuit outline resolution. 10.1 km / 640 ≈ 16 m per segment — smooth. */
const MAP_SAMPLES = 640;
/** Progress buckets used to store a best-lap reference curve for the delta. */
const REF_BUCKETS = 96;
const SECTORS = 3;
const PIPS = 7;
const PIP_LO = 5500;
const PIP_HI = 7520;
/** Pips beyond this index are the danger group (red), the rest are caution. */
const PIP_HOT = PIPS - 3;
/**
 * Seconds of unbroken slide that fills the drift meter — the same 8 s that takes
 * the multiplier from x1.0 to its x5.0 ceiling, so the bar IS the multiplier's
 * progress rather than a second, unrelated encoding of slip angle.
 */
const DRIFT_COMBO_FULL = 8;
/**
 * Minimum change in needle angle (radians) that justifies repainting the live
 * dial. ~0.3 px of travel at the blade tip. A parked car now costs zero canvas
 * work, which is what pays for the 2x supersampled backing store.
 */
const NEEDLE_EPS = 0.0015;
/** Minimap live layer redraw rate. See `drawMapLive`. */
const MAP_HZ = 30;
/** Uniform inset of the circuit inside the minimap canvas, root units. */
const MAP_PAD = 0.7;

/**
 * Placeholder glyph. Neutral by definition — it holds no data.
 *
 * ONE em-dash, never a dash-per-character mask. "--:--.---" is nine glyphs of
 * punctuation that at 1080p resolves into a grey smear the eye reads as damage,
 * and it also makes an empty field look like a populated one from two metres
 * away. A single dimmed dash says "pending" and nothing else.
 */
const NO_DATA = '—';
const SEC_EMPTY = NO_DATA;
const LAP_EMPTY = NO_DATA;

/** HUD presentation modes. `setVisible()` maps onto Full ↔ Hidden. */
const enum HudMode {
  Full = 0,
  /** Driving instruments only — no timing, classification, map or feed. */
  Minimal = 1,
  Hidden = 2,
}

/**
 * String table. One state, one string — "watch the limits" and "find your way
 * back" were two copies for one condition living in two components.
 */
const STR = {
  offTrack: 'Off Track',
} as const;

// ─────────────────────────────────────────────────────────── driving assists

/**
 * DRIVING ASSIST PRESETS — the user-facing half of the "car is undrivable" bug.
 *
 * The physics owns the behaviour and publishes
 * `setAssistLevel('casual' | 'sport' | 'simulation')` plus a readonly
 * `assistLevel`. Neither is part of `IVehiclePhysics`, so this file reaches them
 * through `PhysicsAssistExt` and treats BOTH as optional: if the setter is not a
 * function the whole control is removed from the panel (see `refreshAssist`)
 * rather than rendering a switch that switches nothing, and nothing here ever
 * throws — a UI defect must not take the game down.
 *
 * The PHYSICS is the authority on what is active: after every call the level is
 * read back out of `assistLevel`, so the HUD can never claim an assist state the
 * car is not actually in.
 */
type AssistLevel = 'novice' | 'casual' | 'sport' | 'simulation';

const ASSIST_IDS: readonly AssistLevel[] = ['novice', 'casual', 'sport', 'simulation'];
const ASSIST_NAME: readonly string[] = ['Novice', 'Casual', 'Sport', 'Simulation'];
/** ONE short line each. A preset the player cannot predict is not a choice. */
const ASSIST_DESC: readonly string[] = [
  'Extra grip, cannot spin — best if you are new',
  'Hard to spin — recommended on keyboard',
  'Mild traction control — drifts you can catch',
  'Assists off — 600 hp through the rear wheels',
];
/**
 * A first-time player on a keyboard is the common case (USER_BUGS.md #5), and
 * Casual was still too much car for one: it understeers at speed by design and
 * still finds power oversteer on a hard exit. Novice is the default for that
 * reason. Anyone who has already chosen a level keeps it — the stored value in
 * `ASSIST_KEY` wins over this.
 */
const ASSIST_DEFAULT: AssistLevel = 'novice';
/**
 * KEY BUMPED ('.assist' → '.assist2') when Novice became the default the
 * player actually meets: anyone who had ever opened the panel carried a stored
 * 'casual' from the era when that was the default, and a stored value wins —
 * so the default change reached only brand-new browsers. The bump re-defaults
 * every existing player to Novice ONCE; choices made from here on persist
 * under the new key exactly as before.
 */
const ASSIST_KEY = 'horizondrive.assist2';

function isAssistLevel(v: unknown): v is AssistLevel {
  return v === 'novice' || v === 'casual' || v === 'sport' || v === 'simulation';
}

/** Optional assist API published by VehiclePhysics beyond `IVehiclePhysics`. */
interface PhysicsAssistExt {
  setAssistLevel?(level: AssistLevel): void;
  readonly assistLevel?: string;
}

/**
 * The keyboard map, straight out of `src/core/Input.ts` — the user had no way to
 * discover any of it. `R` is the car reset that Input owns; the HUD only claims
 * it for a race restart with Shift held or once the race is over.
 */
const KEYBINDS: readonly { keys: readonly string[]; combo?: boolean; action: string }[] = [
  { keys: ['W', '↑'], action: 'Throttle' },
  { keys: ['S', '↓'], action: 'Brake' },
  { keys: ['A', '←'], action: 'Steer left' },
  { keys: ['D', '→'], action: 'Steer right' },
  { keys: ['Space'], action: 'Handbrake' },
  { keys: ['Shift', 'E'], action: 'Shift up' },
  { keys: ['Ctrl', 'Q'], action: 'Shift down' },
  { keys: ['R'], action: 'Reset car' },
  { keys: ['Shift', 'R'], combo: true, action: 'Restart' },
  { keys: ['C'], action: 'Camera' },
  { keys: ['B'], action: 'Look back' },
  { keys: ['H'], action: 'Horn' },
  { keys: ['U'], action: 'HUD mode' },
  { keys: ['Esc', 'O'], action: 'Settings' },
];

const DEG = 180 / Math.PI;
/**
 * Metres-per-second used to convert a spline-distance gap into a time gap on
 * the classification table. Race does not publish per-racer split history, so
 * this is an honest estimate at racing pace rather than a fabricated exact gap.
 */
const GAP_REF_SPEED = 40;

// ─────────────────────────────────────────────────────────── scratch

const _fwd = new THREE.Vector3();
const _proj = { s: 0, lateral: 0 };
const _rs: RoadSample = {
  position: new THREE.Vector3(),
  tangent: new THREE.Vector3(),
  right: new THREE.Vector3(),
  halfWidth: 6,
  banking: 0,
  curvature: 0,
  distance: 0,
};
const _rs2: RoadSample = {
  position: new THREE.Vector3(),
  tangent: new THREE.Vector3(),
  right: new THREE.Vector3(),
  halfWidth: 6,
  banking: 0,
  curvature: 0,
  distance: 0,
};

/** Optional allocation-free projector exposed by RoadNetwork beyond IRoadNetwork. */
interface RoadProjectExt {
  project?(x: number, z: number, out: { s: number; lateral: number }): { s: number; lateral: number };
}

// ─────────────────────────────────────────────────────────── helpers

function mk<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  parent?: HTMLElement | null,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

/** A text node that refuses to be written twice with the same string. */
class Cell {
  private last = ' ';
  constructor(readonly el: HTMLElement) {}
  set(v: string): void {
    if (v !== this.last) {
      this.last = v;
      this.el.textContent = v;
    }
  }
}

/** A className that refuses to be written twice with the same modifier set. */
class ClsCell {
  private last = ' ';
  constructor(
    readonly el: HTMLElement,
    private readonly base: string,
  ) {}
  set(extra: string): void {
    if (extra !== this.last) {
      this.last = extra;
      this.el.className = extra ? this.base + ' ' + extra : this.base;
    }
  }
}

const pad2 = (n: number) => (n < 10 ? '0' + n : '' + n);
const pad3 = (n: number) => (n < 10 ? '00' + n : n < 100 ? '0' + n : '' + n);

/** M:SS.mmm — the canonical lap clock. */
function fmtLap(t: number): string {
  if (!isFinite(t) || t <= 0) return LAP_EMPTY;
  const m = Math.floor(t / 60);
  const s = Math.floor(t - m * 60);
  const ms = Math.floor((t - Math.floor(t)) * 1000);
  return m + ':' + pad2(s) + '.' + pad3(ms);
}

/** SS.mmm for sub-minute sector times, falling back to the lap format. */
function fmtSector(t: number): string {
  if (!isFinite(t) || t <= 0) return SEC_EMPTY;
  if (t >= 60) return fmtLap(t);
  const s = Math.floor(t);
  const ms = Math.floor((t - s) * 1000);
  return pad2(s) + '.' + pad3(ms);
}

/**
 * CLASSIFICATION gap — ONE format for the whole column, at every magnitude.
 *
 * `±M:SS.t`, always seven glyphs, always tabular: the minutes slot is always
 * present so the decimal point sits at a fixed x and the column can never
 * reflow as the race stretches out. The previous build switched from `±S.mmm`
 * to `±M:SS.t` as the gap crossed a minute, which moved both the glyph count
 * and the decimal position mid-race.
 *
 * SIGN CONVENTION: positive means AHEAD OF YOU (the timing-screen convention —
 * you are that much behind them). The previous build printed every car ahead
 * with a minus sign, which reads as "behind you".
 *
 * There is NO clamp constant: only a gap so large that it is no longer
 * information (>10 min, or non-finite) collapses to an em-dash. Printing a
 * sentinel like "-99.9" as though it were a measurement is a lie the driver
 * cannot detect.
 */
function fmtGap(g: number): string {
  if (!isFinite(g)) return NO_DATA;
  const a = Math.abs(g);
  if (a > 600) return NO_DATA;
  const sign = g >= 0 ? '+' : '-';
  // ROUND ONCE, THEN PAD ON THE ROUNDED VALUE.
  //
  // This used to be `(s < 10 ? '0' : '') + s.toFixed(1)`, which takes the pad
  // decision from the UNROUNDED seconds and the digits from the rounded ones.
  // Any gap in [9.95, 10.0) therefore printed "0" + "10.0" = "+0:010.0" — eight
  // glyphs in a column where every other row has seven, so the whole standings
  // block loses its alignment. ([59.95, 60.0) did the same with "060.0", and it
  // also printed the wrong minute.) Rounding to tenths first makes the carry
  // into the minutes field happen before either decision is taken.
  const t = Math.round(a * 10) / 10;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return sign + m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}

/**
 * The player's own delta against their own best lap. This one is a measurement
 * the driver corrects against corner by corner, so it keeps millisecond
 * precision — it is a different quantity from a classification gap and is the
 * only place in the HUD that uses this format.
 */
function fmtDelta(g: number): string {
  if (!isFinite(g)) return NO_DATA;
  const a = Math.abs(g);
  if (a > 600) return NO_DATA;
  const sign = g >= 0 ? '+' : '-';
  if (a < 60) return sign + a.toFixed(3);
  const m = Math.floor(a / 60);
  const s = a - m * 60;
  return sign + m + ':' + (s < 10 ? '0' : '') + s.toFixed(3);
}

function fmtScore(n: number): string {
  const v = Math.round(n);
  if (v < 1000) return '' + v;
  if (v < 1000000) return Math.floor(v / 1000) + ',' + pad3(v % 1000);
  const m = Math.floor(v / 1000000);
  const k = Math.floor(v / 1000) % 1000;
  return m + ',' + pad3(k) + ',' + pad3(v % 1000);
}

/** Remaining lap distance, the quantity a driver actually reasons about. */
function fmtDistance(m: number): string {
  if (!isFinite(m) || m < 0) return NO_DATA;
  if (m >= 950) return (m / 1000).toFixed(1) + ' km';
  return Math.round(m / 10) * 10 + ' m';
}

/**
 * The off-track condition has one owner (the chip). Race may also push it onto
 * the notification feed; those cards are swallowed here rather than rendered
 * as a second, differently-styled copy of the same state.
 */
function isOffTrackEvent(text: string | undefined): boolean {
  if (!text) return false;
  const t = text.toUpperCase();
  return t.indexOf('OFF TRACK') >= 0 || t.indexOf('OFF-TRACK') >= 0 || t.indexOf('OFFTRACK') >= 0;
}

// ─────────────────────────────────────────────────────────── card pool

interface Card {
  el: HTMLElement;
  title: Cell;
  sub: Cell;
  born: number;
  stage: number; // 0 spawned, 1 shown, 2 fading, 3 free
}

// ─────────────────────────────────────────────────────────── HUD

export class HUD implements IHUD {
  readonly element = document.createElement('div');

  // ── layout roots
  private readonly safe: HTMLElement;

  // ── timing
  private readonly lapNo: Cell;
  private readonly tHead: Cell;
  private readonly tMs: Cell;
  private readonly tDelta: Cell;
  private readonly tDeltaCls: ClsCell;
  private readonly tBest: Cell;
  private readonly tBestCls: ClsCell;
  private readonly tLast: Cell;
  private readonly tLastCls: ClsCell;
  private readonly tRows: ClsCell;
  private readonly secVal: Cell[] = [];
  private readonly secCls: ClsCell[] = [];

  // ── feed
  private readonly feed: HTMLElement;
  private readonly cards: Card[] = [];
  private readonly seen = new WeakSet<object>();

  // ── position
  private readonly posVal: Cell;
  private readonly posOf: Cell;
  private readonly standings: HTMLElement;
  private readonly stRow: ClsCell[] = [];
  private readonly stIdx: Cell[] = [];
  private readonly stName: Cell[] = [];
  private readonly stGap: Cell[] = [];

  // ── minimap
  private readonly mapRem: Cell;
  private readonly mapStatic: HTMLCanvasElement;
  private readonly mapLive: HTMLCanvasElement;
  private readonly mapSC: CanvasRenderingContext2D | null;
  private readonly mapLC: CanvasRenderingContext2D | null;

  // ── cluster
  private readonly gStatic: HTMLCanvasElement;
  private readonly gLive: HTMLCanvasElement;
  private readonly gSC: CanvasRenderingContext2D | null;
  private readonly gLC: CanvasRenderingContext2D | null;
  private readonly shift: HTMLElement;
  private readonly pips: HTMLElement[] = [];
  private readonly speedCell: Cell;
  private readonly gearBox: HTMLElement;
  private readonly gearCell: Cell;
  private readonly pedThr: HTMLElement;
  private readonly pedBrk: HTMLElement;

  // ── drift / warnings
  private readonly bottomC: HTMLElement;
  private readonly drift: HTMLElement;
  private readonly driftAng: Cell;
  private readonly driftMult: Cell;
  private readonly driftFill: HTMLElement;
  private readonly driftScoreCell: Cell;
  private readonly offChip: HTMLElement;
  private readonly vig: HTMLElement;
  private readonly wrong: HTMLElement;
  private chipOn = false;
  private stacked = false;

  // ── settings / driving assists
  private readonly pillLab: Cell;
  private readonly pillVal: Cell;
  private readonly setWrap: HTMLElement;
  private readonly setCard: HTMLElement;
  private readonly setSec: HTMLElement;
  private readonly setNote: Cell;
  private readonly optEl: HTMLButtonElement[] = [];
  private readonly optCls: ClsCell[] = [];
  private readonly assistExt: PhysicsAssistExt;
  /** True only while `setAssistLevel` is genuinely callable. */
  private assistApi = false;
  private assist: AssistLevel = ASSIST_DEFAULT;
  private setOpen = false;
  /**
   * True when the settings panel is the reason the sim is paused.
   *
   * `ctx.paused` is main.ts's field and the visibilitychange handler also writes
   * it, so the panel must not simply clear it on close: alt-tabbing away with
   * the panel open and coming back would otherwise resume a hidden tab. We only
   * release a pause we took ourselves, and only if the document is actually
   * visible.
   */
  private pausedByPanel = false;

  // ── countdown / finish
  private readonly countN: HTMLElement;
  private readonly finish: HTMLElement;
  private readonly finPos: Cell;
  private readonly finOf: Cell;
  private readonly finTime: Cell;
  private readonly finBest: Cell;
  private readonly finRow: ClsCell[] = [];
  private readonly finIdx: Cell[] = [];
  private readonly finName: Cell[] = [];
  private readonly finGap: Cell[] = [];

  // ── state
  private mode: HudMode = HudMode.Full;
  /** The mode to come back to when `setVisible(true)` un-hides the HUD. */
  private lastShownMode: HudMode = HudMode.Full;
  private visible = true;
  private u = 12;
  private dpr = 2;
  private lite = false;

  private needle = 0;
  private needleV = 0;
  /** Normalised needle position the live canvas currently holds. -1 = never. */
  private needleDrawn = -1;
  private lastSpeed = -1;
  private lastGear = -99;
  private gearFlip = false;
  private lastPips = -1;
  private lastCrit = false;
  private lastThr = -1;
  private lastBrk = -1;

  // timing model (HUD-side; independent of whatever Race provides)
  private prevLapTime = 0;
  private ownBest = 0;
  private ownLast = 0;
  private useOwnProgress = true;
  private readonly curRef = new Float32Array(REF_BUCKETS);
  private readonly refSet = new Uint8Array(REF_BUCKETS);
  private readonly bestRef = new Float32Array(REF_BUCKETS);
  private hasBestRef = false;
  /** Committed duration of each sector on the current lap. */
  private readonly secTime = new Float32Array(SECTORS);
  /** Session-best duration of each sector. */
  private readonly secBest = new Float32Array(SECTORS);
  /**
   * Lap-clock reading at which each sector was ENTERED, plus a validity flag.
   * Sector durations are differences of entry times, never of running sums —
   * a skipped sector (the car is teleported, or progress jumps) used to make
   * `sectorStart()` return zero and the final sector cell then displayed the
   * whole cumulative lap time as if it were a split.
   */
  private readonly secEntry = new Float32Array(SECTORS);
  private readonly secHasEntry = new Uint8Array(SECTORS);
  private secIndex = 0;
  /**
   * Lap progress on the previous frame, for discontinuity detection. −1 marks
   * "no prior frame this lap" (fresh lap / restart), which suppresses the check
   * for exactly one frame. Progress is NOT assumed continuous: the capture
   * harness teleports the car between shots, the grid can spawn the car just
   * BEHIND the start line, and free roam crosses the line without the race
   * system ever resetting its lap clock. See updateTiming.
   */
  private prevProg = -1;
  private lastDelta = 0;
  private hasDelta = false;
  /**
   * Sector splits are only meaningful for a lap the HUD watched from its start.
   * The capture harness (and any teleport / reset) drops the car mid-circuit,
   * at which point progress is already ~0.7 and the sector model would open
   * sector 3 at lap-clock zero — which is exactly how S3 came to hold the whole
   * cumulative lap time while S1 and S2 sat empty in every frame of pass 02.
   * An unmeasured lap shows three pending dashes and commits nothing.
   */
  private lapMeasured = false;
  private lapSeen = false;
  /** Whether the BEST/LAST row block is currently collapsed. */
  private rowsPending = true;

  // drift
  private driftRun = 0;
  private driftScore = 0;
  private driftIdle = 0;
  private driftMeter = 0;
  private driftOn = false;
  private lastMeter = -1;

  // warnings
  private offAmount = 0;
  private lastVig = -1;
  private wrongTime = 0;
  private wrongOn = false;

  // countdown / finish
  private cdBeat = -1;
  private cdFlip = false;
  private finishShown = false;

  // throttles
  private tSlow = 0;
  private tMid = 0;
  private mapAcc = 0;
  private nextCp = -1;
  private nextCpX = 0;
  private nextCpY = 0;
  private nextCpNX = 0;
  private nextCpNY = 1;
  private prevTotalTime = 0;

  // minimap projection (world → normalised 0..1)
  private mapPts: Float32Array | null = null;
  private mapPath: Path2D | null = null;
  private mapMinX = 0;
  private mapMinZ = 0;
  private mapScale = 1;
  private mapOX = 0;
  private mapOZ = 0;
  private mapStartX = 0;
  private mapStartY = 0;
  private mapStartNX = 0;
  private mapStartNY = 1;
  private mapStartTX = 1;
  private mapStartTY = 0;
  /** 0..1 through the current lap; drives the driven/remaining route split. */
  private mapProg = 0;
  /**
   * Multiplier turning `road.checkpoints[i]` into metres. Some RoadNetwork
   * builds publish checkpoints as normalised 0..1 fractions; taken literally
   * every checkpoint is then "behind" the car and the next-checkpoint marker
   * pins itself to the start/finish line for the whole lap.
   */
  private cpScale = 1;
  /** Deduplication buffer for rival blips (x, y pairs in map units). */
  private readonly rivalXY = new Float32Array(64);

  // touch
  private readonly keyDown: Record<string, boolean> = {};
  private touchMode = false;

  private readonly cleanup: (() => void)[] = [];
  private readonly order: number[] = [];
  /** Row plan for the standings window; -1 marks the ellipsis row. */
  private readonly pick: number[] = [];
  private readonly roadExt: RoadProjectExt;
  private lastToggleUI = false;
  private auditTimer = 0;

  constructor(private ctx: GameContext) {
    injectHudStyles();
    this.roadExt = ctx.road as unknown as RoadProjectExt;

    const tier = ctx.quality?.tier ?? 'high';
    this.lite = tier === 'low' || tier === 'medium';
    this.dpr = HUD_SS;
    this.u = rootUnit();

    const root = this.element;
    root.className = this.lite ? 'hd hd-lite' : 'hd';

    // The off-track vignette sits behind every panel, so it is created first.
    this.vig = mk('div', 'hd-vig', root);
    const safe = (this.safe = mk('div', 'hd-safe', root));

    // ═══ TIMING ════════════════════════════════════════════════════════
    const tl = mk('div', 'hd-tl', safe);
    const timing = mk('div', 'hd-panel hd-timing', tl);

    const th = mk('div', 'hd-head', timing);
    mk('div', 'hd-lab', th, 'Lap Time');
    this.lapNo = new Cell(mk('div', 'hd-t-lapno hd-num', th, 'LAP 1/3'));

    // Clock and delta share one baseline row: the delta is horizontally
    // reserved and vertically free, so an absent reference lap costs no dead
    // band under the hero clock.
    const heroRow = mk('div', 'hd-t-hero-row', timing);
    const hero = mk('div', 'hd-t-hero hd-num', heroRow);
    const heroHead = mk('span', '', hero, '0:00.');
    const heroMs = mk('span', 'ms', hero, '000');
    this.tHead = new Cell(heroHead);
    this.tMs = new Cell(heroMs);

    const delta = mk('div', 'hd-t-delta hd-num', heroRow, '+0.000');
    this.tDelta = new Cell(delta);
    this.tDeltaCls = new ClsCell(delta, 'hd-t-delta hd-num');

    // BEST / LAST are hidden until a lap is actually banked — see `rowsPending`.
    const rows = mk('div', 'hd-t-rows pending', timing);
    this.tRows = new ClsCell(rows, 'hd-t-rows');
    const bestCell = mk('div', 'hd-t-cell best', rows);
    mk('div', 'hd-lab', bestCell, 'Best');
    this.tBest = new Cell(mk('div', 'v hd-num', bestCell, LAP_EMPTY));
    this.tBestCls = new ClsCell(bestCell, 'hd-t-cell best');
    const lastCell = mk('div', 'hd-t-cell', rows);
    mk('div', 'hd-lab', lastCell, 'Last');
    this.tLast = new Cell(mk('div', 'v hd-num', lastCell, LAP_EMPTY));
    this.tLastCls = new ClsCell(lastCell, 'hd-t-cell');

    const secWrap = mk('div', 'hd-sectors', timing);
    for (let i = 0; i < SECTORS; i++) {
      const cell = mk('div', 'hd-sec pend', secWrap);
      mk('div', 'n', cell, 'S' + (i + 1));
      const v = mk('div', 'v hd-num', cell, SEC_EMPTY);
      this.secVal.push(new Cell(v));
      this.secCls.push(new ClsCell(cell, 'hd-sec'));
    }

    // ═══ FEED ══════════════════════════════════════════════════════════
    this.feed = mk('div', 'hd-feed', tl);
    for (let i = 0; i < FEED_CARDS; i++) {
      const el = mk('div', 'hd-panel hd-card', this.feed);
      const t = mk('div', 't', el, '');
      const s = mk('div', 's', el, '');
      this.cards.push({ el, title: new Cell(t), sub: new Cell(s), born: -1e9, stage: 3 });
    }

    // ═══ POSITION ══════════════════════════════════════════════════════
    const tr = mk('div', 'hd-tr', safe);
    const pos = mk('div', 'hd-panel hd-pos', tr);
    const ph = mk('div', 'hd-head', pos);
    mk('div', 'hd-lab', ph, 'Position');
    // No "P". The word POSITION is on the same row, so the P was a third type
    // size inside a three-character readout restating the label beside it.
    const hero2 = mk('div', 'hd-p-hero hd-num', ph);
    this.posVal = new Cell(mk('span', 'v', hero2, '1'));
    this.posOf = new Cell(mk('span', 'n', hero2, '/1'));

    this.standings = mk('div', 'hd-standings', pos);
    // Column headers. Without a GAP header, "+0:08.2" on the leader's row reads
    // by convention as "the leader is 8.2 s behind", the opposite of the truth.
    const sh = mk('div', 'hd-st-head', this.standings);
    mk('span', 'i hd-col', sh, '#');
    mk('span', 'n hd-col', sh, 'Driver');
    mk('span', 'g hd-col', sh, 'Gap');
    for (let i = 0; i < STANDING_ROWS; i++) {
      const r = mk('div', 'hd-st', this.standings);
      this.stIdx.push(new Cell(mk('span', 'i hd-num', r, '')));
      this.stName.push(new Cell(mk('span', 'n', r, '')));
      this.stGap.push(new Cell(mk('span', 'g hd-num', r, '')));
      this.stRow.push(new ClsCell(r, 'hd-st'));
    }

    // ═══ MINIMAP ═══════════════════════════════════════════════════════
    const bl = mk('div', 'hd-bl', safe);
    const map = mk('div', 'hd-panel hd-map', bl);
    // The panel's JOB is the circuit, so that is its title. Distance remaining
    // is a secondary stat and now lives in a labelled value row beneath the map
    // instead of titling it — an audit read the widget as "a panel called
    // REMAINING whose actual content is unlabelled", which it was.
    const mh = mk('div', 'hd-map-head hd-head', map);
    // …and now that there is more than one circuit, the title NAMES it. The
    // static word "Circuit" was true of a game with one layout; with two it was
    // the only screen in the product that could not tell you which one you were
    // driving — the menu distinguishes them, the shape in this very panel
    // distinguishes them, and the label above it did not.
    //
    // `getCircuitInfo()` with NO ARGUMENT, deliberately. `ctx.road.circuitId`
    // exists on the RoadNetwork class but not on `IRoadNetwork` in the frozen
    // contract, so reading it here would not typecheck without a cast; the
    // no-argument form returns the current selection, which is the same
    // accessor `RoadNetwork`'s own constructor read a few lines earlier in
    // main.ts's boot order and cannot change without rebuilding the world.
    // `Race.ts` takes its lap count the same way, for the same reason.
    //
    // `layout` ("Grand Prix" / "Club"), not `name` ("Ashcombe Grand Prix"):
    // `.hd-lab` is `white-space: nowrap` and this head has no width cap, so a
    // long string would widen the whole minimap panel and move the HUD. The
    // venue is constant across layouts and is stated on the circuit screen,
    // exactly as the menu cards do it.
    const sprintRoad = getActiveSprint();
    mk('div', 'hd-lab', mh, sprintRoad ? sprintRoad.name : getCircuitInfo().layout);
    const mc = mk('div', 'hd-map-c', map);
    this.mapStatic = mk('canvas', '', mc);
    this.mapLive = mk('canvas', '', mc);
    this.mapSC = this.mapStatic.getContext('2d');
    this.mapLC = this.mapLive.getContext('2d');
    const mf = mk('div', 'hd-map-foot hd-head', map);
    mk('div', 'hd-lab', mf, 'Remaining');
    this.mapRem = new Cell(mk('div', 'v hd-num', mf, NO_DATA));

    // ═══ CLUSTER ═══════════════════════════════════════════════════════
    const br = mk('div', 'hd-br', safe);
    const cluster = mk('div', 'hd-cluster', br);

    const side = mk('div', 'hd-side', cluster);
    const gear = (this.gearBox = mk('div', 'hd-panel hd-gear', side));
    this.gearCell = new Cell(mk('div', 'v', gear, 'N'));
    mk('div', 'l', gear, 'Gear');
    // One centre-split pedal bar, inside the gear panel, so it is explained by
    // its position instead of floating beside the dial as unlabelled geometry.
    const inputs = mk('div', 'hd-inputs', gear);
    this.pedBrk = mk('i', 'brk', inputs);
    this.pedThr = mk('i', 'thr', inputs);

    // The dial column. The speed block is a SIBLING of the canvas box, below
    // it, because the needle now pivots on a real hub and sweeps the entire
    // interior of the arc — nothing may live inside that disc.
    const dial = mk('div', 'hd-dial', cluster);
    const gauge = mk('div', 'hd-gauge', dial);
    this.gStatic = mk('canvas', '', gauge);
    this.gLive = mk('canvas', '', gauge);
    this.gSC = this.gStatic.getContext('2d');
    this.gLC = this.gLive.getContext('2d');
    this.shift = mk('div', 'hd-shift', gauge);
    for (let i = 0; i < PIPS; i++) this.pips.push(mk('b', '', this.shift));
    // The scale multiplier. A 0..8 dial with no unit is an unlabelled scale.
    // The needle sweeps 186..354 degrees — the UPPER half of the disc — so the
    // dial's lower-left corner is the one region the blade can never cross,
    // which is why the caption can live inside the gauge box at last.
    mk('div', 'hd-rpmcap', gauge, 'RPM ×1000');
    const readout = mk('div', 'hd-readout', dial);
    this.speedCell = new Cell(mk('div', 'hd-speed hd-num', readout, '0'));
    // A LABEL, set like every other label: uppercase, --t-micro, --track-caps.
    mk('div', 'hd-unit', readout, 'km/h');

    // ═══ DRIFT + OFF-TRACK CHIP ════════════════════════════════════════
    // One group, one silhouette: when the car is both drifting and off track
    // the chip welds onto the card's top edge (see `.hd-bc.stack`).
    const bc = (this.bottomC = mk('div', 'hd-bc', safe));
    this.offChip = mk('div', 'hd-panel hd-chip', bc, STR.offTrack);
    this.drift = mk('div', 'hd-panel hd-drift', bc);
    // The SAME header pattern as the other four panels: label group left, value
    // right, one baseline.
    const dhead = mk('div', 'hd-head', this.drift);
    const dname = mk('div', 'hd-drift-name', dhead);
    mk('div', 'hd-lab', dname, 'Drift');
    this.driftAng = new Cell(mk('div', 'hd-drift-ang hd-num', dname, '0°'));
    this.driftScoreCell = new Cell(mk('div', 'hd-drift-score hd-num', dhead, '0'));
    // The bar row is label → meter → value. It tracks the combo that is paying
    // the score out, not the instantaneous slip angle. The multiplier sits at the
    // END of the bar it belongs to, with a gap: it used to be the only
    // filled-background chip in the whole HUD, blue on blue at ~3:1, parked on
    // top of that bar. As the bar's value it needs no fill to be understood.
    const dbar = mk('div', 'hd-drift-bar', this.drift);
    mk('div', 'hd-lab', dbar, 'Combo');
    const meter = mk('div', 'hd-drift-meter', dbar);
    this.driftFill = mk('i', '', meter);
    this.driftMult = new Cell(mk('div', 'hd-drift-mult hd-num', dbar, 'x1.0'));

    // ═══ WRONG WAY ═════════════════════════════════════════════════════
    // Parented to the root, not .hd-safe, so they centre on the viewport
    // rather than inside the safe-area box.
    this.wrong = mk('div', 'hd-wrong', root);
    mk('div', 'ico', this.wrong, '▲');
    mk('div', 'tx', this.wrong, 'Wrong Way');

    // ═══ COUNTDOWN ═════════════════════════════════════════════════════
    const count = mk('div', 'hd-count', root);
    this.countN = mk('div', 'n hd-num', count, '');

    // ═══ FINISH ════════════════════════════════════════════════════════
    this.finish = mk('div', 'hd-finish', root);
    const fc = mk('div', 'hd-panel hd-fin-card', this.finish);
    mk('div', 'hd-fin-lab', fc, 'Race Complete');
    const fp = mk('div', 'hd-fin-pos hd-num', fc);
    this.finPos = new Cell(mk('span', 'v', fp, 'P1'));
    this.finOf = new Cell(mk('span', 'n', fp, '/ 1'));
    const fs = mk('div', 'hd-fin-stats', fc);
    const fsTotal = mk('div', 'hd-t-cell', fs);
    mk('div', 'hd-lab', fsTotal, 'Total Time');
    this.finTime = new Cell(mk('div', 'v hd-num', fsTotal, LAP_EMPTY));
    const fsBest = mk('div', 'hd-t-cell best', fs);
    mk('div', 'hd-lab', fsBest, 'Best Lap');
    this.finBest = new Cell(mk('div', 'v hd-num', fsBest, LAP_EMPTY));
    const ftab = mk('div', 'hd-fin-tab', fc);
    for (let i = 0; i < FINISH_ROWS; i++) {
      const r = mk('div', 'hd-fin-row', ftab);
      this.finIdx.push(new Cell(mk('span', 'i hd-num', r, '')));
      this.finName.push(new Cell(mk('span', 'n', r, '')));
      this.finGap.push(new Cell(mk('span', 'g hd-num', r, '')));
      this.finRow.push(new ClsCell(r, 'hd-fin-row'));
    }
    const hint = mk('div', 'hd-fin-hint', fc);
    hint.appendChild(document.createTextNode('press '));
    mk('b', '', hint, 'R');
    hint.appendChild(document.createTextNode(' to restart'));

    // ═══ TOUCH ═════════════════════════════════════════════════════════
    this.buildTouch(root);

    // ═══ SETTINGS ══════════════════════════════════════════════════════
    // TWO elements, ONE feature. The pill is permanent and is BOTH the way in
    // and the standing statement of which assist level is active — a player who
    // cannot drive the car will not guess a keybinding, and a keybinding they
    // did guess would still not tell them what the car is currently set to.
    //
    // It is DOCKED INTO THE TOP-RIGHT CORNER CLUSTER, under the classification.
    // It used to float alone at top-centre, which put a permanent debug-looking
    // pill in the headroom of every hero and vista composition — a presentation
    // audit called it out in all ten pass09 frames. Top-centre now belongs to
    // nothing, so cinematic shots keep their sky.
    //
    // The panel itself is built LAST so it composites above the finish card and
    // the touch layer; it is a child of the root rather than of `.hd-safe` so it
    // centres on the viewport, exactly like the countdown and the finish card.
    this.assistExt = ctx.physics as unknown as PhysicsAssistExt;

    const tc = mk('div', 'hd-tc', tr);
    const pill = mk('button', 'hd-panel hd-setbtn', tc);
    pill.type = 'button';
    pill.setAttribute('aria-haspopup', 'dialog');
    this.pillLab = new Cell(mk('span', 'hd-lab', pill, 'Assist'));
    this.pillVal = new Cell(mk('span', 'v', pill, ''));
    mk('b', 'hd-key', pill, 'Esc');

    const setWrap = (this.setWrap = mk('div', 'hd-set', root));
    const card = (this.setCard = mk('div', 'hd-panel hd-set-card', setWrap));
    card.tabIndex = -1;
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Settings');
    const setHead = mk('div', 'hd-head', card);
    mk('div', 'hd-lab', setHead, 'Settings');
    const setClose = mk('button', 'hd-set-x', setHead, 'Close');
    setClose.type = 'button';

    const sec = (this.setSec = mk('div', 'hd-set-sec hide', card));
    mk('div', 'hd-lab', sec, 'Driving Assist');
    const opts = mk('div', 'hd-set-opts', sec);
    for (let i = 0; i < ASSIST_IDS.length; i++) {
      const b = mk('button', 'hd-set-opt', opts);
      b.type = 'button';
      b.setAttribute('aria-pressed', 'false');
      mk('span', 'n', b, ASSIST_NAME[i]);
      mk('span', 'tag', b, 'Active');
      mk('span', 'd', b, ASSIST_DESC[i]);
      this.optEl.push(b);
      this.optCls.push(new ClsCell(b, 'hd-set-opt'));
      const id = ASSIST_IDS[i];
      const pick = () => this.setAssist(id, true);
      b.addEventListener('click', pick);
      this.cleanup.push(() => b.removeEventListener('click', pick));
    }

    const kSec = mk('div', 'hd-set-sec', card);
    mk('div', 'hd-lab', kSec, 'Controls');
    const kGrid = mk('div', 'hd-set-keys', kSec);
    for (let i = 0; i < KEYBINDS.length; i++) {
      const kb = KEYBINDS[i];
      const row = mk('div', 'hd-set-krow', kGrid);
      for (let j = 0; j < kb.keys.length; j++) {
        if (j > 0 && kb.combo) mk('span', 'sep', row, '+');
        mk('b', 'hd-key', row, kb.keys[j]);
      }
      mk('span', 'a', row, kb.action);
    }

    // ── back to the main screen ──────────────────────────────────────────
    // The panel is the only in-race UI, so it is where "pick another circuit"
    // has to live. A full navigation, not a state teardown: the boot sequence
    // decides the circuit before RoadNetwork exists, so the only honest way
    // back to the selector is a reload. `?menu=1` forces the menu even under
    // automation, and location.pathname keeps the base path (GitHub Pages
    // serves under /<repo>/, so a bare '/' would 404).
    {
      const mSec = mk('div', 'hd-set-sec', card);
      mk('div', 'hd-lab', mSec, 'Race');
      const mBtn = mk('button', 'hd-set-opt', mSec);
      mBtn.type = 'button';
      mk('span', 'n', mBtn, 'Change circuit');
      mk('span', 'd', mBtn, 'Leave this race and return to the main menu');
      const onMenu = () => {
        try { location.assign(location.pathname + '?menu=1'); } catch { /* navigation is best-effort */ }
      };
      mBtn.addEventListener('click', onMenu);
      this.cleanup.push(() => mBtn.removeEventListener('click', onMenu));
    }

    const setFoot = mk('div', 'hd-set-foot', card);
    mk('b', 'hd-key', setFoot, 'Esc');
    mk('b', 'hd-key', setFoot, 'O');
    mk('span', 'c', setFoot, 'close');
    this.setNote = new Cell(mk('span', 'note', setFoot, ''));

    const onPill = () => this.toggleSettings();
    pill.addEventListener('click', onPill);
    const onClose = () => this.closeSettings();
    setClose.addEventListener('click', onClose);
    // SPACE IS THE HANDBRAKE. A focused button treats it as an activation, so the
    // default action is suppressed on our own controls only — Input listens on
    // window and still sees the key, so the handbrake keeps working. Enter is
    // left alone: nothing in the game uses it, and it is how a keyboard user
    // operates a button.
    const eatSpace = (e: KeyboardEvent) => {
      if (e.code === 'Space') e.preventDefault();
    };
    pill.addEventListener('keydown', eatSpace);
    setWrap.addEventListener('keydown', eatSpace);
    this.cleanup.push(() => {
      pill.removeEventListener('click', onPill);
      setClose.removeEventListener('click', onClose);
      pill.removeEventListener('keydown', eatSpace);
      setWrap.removeEventListener('keydown', eatSpace);
    });

    // ═══ WIRING ════════════════════════════════════════════════════════
    const onResize = () => this.layout();
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    this.cleanup.push(() => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    });

    // R restarts. During a race R is the vehicle-reset key owned by Input, so
    // the HUD only claims it once the race is over (or with Shift held).
    // Esc / O toggle the settings panel. BOTH, not one: Esc is what a player
    // will try first, and it is also the key a browser can swallow (fullscreen,
    // pointer lock, some embeds), so O is a real fallback rather than a synonym.
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tgt = e.target as HTMLElement | null;
      if (
        tgt &&
        (tgt.tagName === 'INPUT' ||
          tgt.tagName === 'TEXTAREA' ||
          tgt.tagName === 'SELECT' ||
          tgt.isContentEditable === true)
      ) {
        return;
      }
      if (e.code === 'Escape' || e.code === 'KeyO') {
        this.toggleSettings();
        return;
      }
      if (e.code !== 'KeyR') return;
      const phase = this.ctx.race?.state?.phase;
      if (phase === 'finished' || e.shiftKey) {
        this.ctx.race.restart();
        this.resetForRestart();
      }
    };
    window.addEventListener('keydown', onKey);
    this.cleanup.push(() => window.removeEventListener('keydown', onKey));

    const offPhoto = ctx.events?.on('photoMode', (p?: any) => {
      const on = typeof p === 'boolean' ? p : p && (p.active ?? p.on ?? p.enabled);
      this.setMode(on ? HudMode.Hidden : HudMode.Full);
    });
    if (offPhoto) this.cleanup.push(offPhoto);

    // Boot-time override for capture / press shots: ?hud=hidden|minimal|full
    // (off / none / 0 are accepted as synonyms for hidden).
    this.applyModeFromQuery();
    // Scripted handle for the capture harness and for anything else that wants
    // the cross-fade rather than a hard display:none on the host container.
    const w = window as unknown as { __hud?: unknown };
    w.__hud = {
      setMode: (m: string) => this.setModeByName(m),
      cycle: () => this.cycleMode(),
    };
    this.cleanup.push(() => {
      if (w.__hud) delete w.__hud;
    });

    this.buildMinimapPoints();
    this.beginLap();
    this.layout();
    this.scheduleSafeAudit();

    // Restore the persisted preset and PUSH IT INTO PHYSICS on boot, so the
    // stored choice is the car's actual state from the first metre — not merely
    // what the pill claims. Physics is constructed before the HUD, so the API is
    // normally present here; the one retry covers the case where it is published
    // later in boot, and if it never appears the control simply stays hidden.
    this.assist = this.loadAssist();
    this.refreshAssist(true);
    if (!this.assistApi) {
      const retry = window.setTimeout(() => this.refreshAssist(true), 600);
      this.cleanup.push(() => window.clearTimeout(retry));
    }
  }

  // ────────────────────────────────────────────────────── visibility modes

  /**
   * THREE STATES, one cross-fade.
   *
   *   full     the race overlay
   *   minimal  the driving instruments only — the timing card, classification,
   *            map and notification feed fade out, the dial and the drift/
   *            off-track group stay. Usable while actually driving.
   *   hidden   nothing. Photo mode.
   *
   * The reduced states fade `opacity` over 200 ms and only then drop out of
   * compositing, so the toggle can be pressed at speed without a one-frame
   * snap — which is also why this is not implemented as `display: none`.
   */
  private setMode(m: HudMode): void {
    if (m === this.mode) return;
    this.mode = m;
    if (m !== HudMode.Hidden) this.lastShownMode = m;
    this.visible = m !== HudMode.Hidden;
    // Photo mode means NOTHING on screen. `.hd-off` already hides the whole
    // root (and a visibility:hidden subtree is not hit-testable), but the panel
    // is also closed outright so it cannot come back with the HUD, and so the
    // captured frame is never one where a dialog was merely faded out.
    if (m === HudMode.Hidden) this.closeSettings();
    this.applyModeClass();
  }

  private applyModeClass(): void {
    const base = this.lite ? 'hd hd-lite' : 'hd';
    const touch = this.touchMode ? ' hd-touch-on' : '';
    const m =
      this.mode === HudMode.Hidden ? ' hd-off' : this.mode === HudMode.Minimal ? ' hd-min' : '';
    const cls = base + touch + m;
    if (this.element.className !== cls) this.element.className = cls;
  }

  private setModeByName(name: string): void {
    const n = (name || '').toLowerCase();
    if (n === 'min' || n === 'minimal') this.setMode(HudMode.Minimal);
    else if (n === 'hidden' || n === 'off' || n === 'none' || n === '0') this.setMode(HudMode.Hidden);
    else this.setMode(HudMode.Full);
  }

  private cycleMode(): void {
    this.setMode(
      this.mode === HudMode.Full
        ? HudMode.Minimal
        : this.mode === HudMode.Minimal
          ? HudMode.Hidden
          : HudMode.Full,
    );
  }

  private applyModeFromQuery(): void {
    if (typeof location === 'undefined' || !location.search) return;
    const m = /[?&]hud=([a-z0-9]+)/i.exec(location.search);
    if (m) this.setModeByName(m[1]);
  }

  // ────────────────────────────────────────────────────── settings panel

  private toggleSettings(): void {
    if (this.setOpen) this.closeSettings();
    else this.openSettings();
  }

  private openSettings(): void {
    // Never over photo mode / a hidden HUD.
    if (this.setOpen || this.mode === HudMode.Hidden) return;
    this.setOpen = true;
    // Re-probe here as well as at boot: the panel is the only place the control
    // is shown, so this is the right moment to find out whether it can be.
    this.refreshAssist(false);
    // Opening the menu pauses the race. Reading the settings while the car is
    // still driving itself into a barrier is not a choice anyone wants, and the
    // panel is modal in every other respect already. `ctx.paused` belongs to
    // main.ts and visibilitychange also writes it, so we record that the pause
    // is OURS and release only that one — see `pausedByPanel`.
    if (!this.ctx.paused) {
      this.ctx.paused = true;
      this.pausedByPanel = true;
    }
    // Silence the engine while paused: audio.update stops being called the
    // moment ctx.paused goes true, so the loops otherwise drone on at their
    // last state. Optional seam — see Audio.suspendForPause.
    (this.ctx.audio as unknown as { suspendForPause?: () => void }).suspendForPause?.();
    this.setNote.set('game paused');
    this.setWrap.className = 'hd-set on';
    // Focus the CARD, not a button: a focused button would swallow Enter/Space,
    // and Space is the handbrake.
    try {
      this.setCard.focus({ preventScroll: true });
    } catch {
      /* focus is best-effort */
    }
  }

  private closeSettings(): void {
    if (!this.setOpen) return;
    this.setOpen = false;
    // Release only a pause this panel took, and never resume a tab that is
    // hidden — that pause belongs to the visibilitychange handler.
    if (this.pausedByPanel) {
      this.pausedByPanel = false;
      if (!document.hidden) this.ctx.paused = false;
    }
    // The other half of the pause silence. A hidden document stays suspended —
    // resumeFromPause checks, and that pause belongs to Audio.onVisibility.
    (this.ctx.audio as unknown as { resumeFromPause?: () => void }).resumeFromPause?.();
    this.setWrap.className = 'hd-set';
    // Hand the keyboard back to the game rather than leaving focus parked on a
    // HUD control that would then absorb Enter/Space.
    const a = document.activeElement as HTMLElement | null;
    if (a && this.element.contains(a) && typeof a.blur === 'function') a.blur();
  }

  private loadAssist(): AssistLevel {
    try {
      const v = window.localStorage.getItem(ASSIST_KEY);
      if (isAssistLevel(v)) return v;
    } catch {
      /* storage can be disabled, full, or partitioned — the default still works */
    }
    return ASSIST_DEFAULT;
  }

  private storeAssist(level: AssistLevel): void {
    try {
      window.localStorage.setItem(ASSIST_KEY, level);
    } catch {
      /* a failed write must not cost the player their preset for this session */
    }
  }

  /** Whatever physics reports is the truth; `fallback` covers a silent setter. */
  private readAssist(fallback: AssistLevel): AssistLevel {
    const v = this.assistExt ? this.assistExt.assistLevel : undefined;
    return isAssistLevel(v) ? v : fallback;
  }

  /** Switch the preset LIVE. Persisted only when the player chose it. */
  private setAssist(level: AssistLevel, persist: boolean): void {
    const fn = this.assistExt ? this.assistExt.setAssistLevel : undefined;
    if (typeof fn !== 'function') {
      this.assistApi = false;
      this.setSec.className = 'hd-set-sec hide';
      this.paintAssist();
      return;
    }
    try {
      fn.call(this.assistExt, level);
    } catch {
      /* a physics-side throw must not take the HUD down */
    }
    this.assist = this.readAssist(level);
    if (persist) this.storeAssist(this.assist);
    this.paintAssist();
  }

  /**
   * Probe the optional physics API and show or hide the control accordingly.
   * `apply` pushes the current selection into physics (boot restore).
   */
  private refreshAssist(apply: boolean): void {
    const has = typeof (this.assistExt ? this.assistExt.setAssistLevel : undefined) === 'function';
    this.assistApi = has;
    const cls = has ? 'hd-set-sec' : 'hd-set-sec hide';
    if (this.setSec.className !== cls) this.setSec.className = cls;
    if (has && apply) this.setAssist(this.assist, false);
    else this.paintAssist();
  }

  private paintAssist(): void {
    if (this.assistApi) {
      this.pillLab.set('Assist');
      const i = ASSIST_IDS.indexOf(this.assist);
      this.pillVal.set(i >= 0 ? ASSIST_NAME[i] : '');
    } else {
      // Nothing to state, so the pill states only what it does.
      this.pillLab.set('Settings');
      this.pillVal.set('');
    }
    for (let i = 0; i < this.optCls.length; i++) {
      const on = this.assistApi && ASSIST_IDS[i] === this.assist;
      this.optCls[i].set(on ? 'on' : '');
      this.optEl[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  /**
   * 10 Hz reconciliation: physics may change the level itself (a reset, a
   * difficulty rubber-band), and a HUD that displays a stale assist state is
   * exactly the kind of lie this pass exists to remove. One property read and
   * one string compare — no allocation, nothing written unless it changed.
   */
  private syncAssistFromPhysics(): void {
    if (!this.assistApi) return;
    const v = this.readAssist(this.assist);
    if (v !== this.assist) {
      this.assist = v;
      this.paintAssist();
    }
  }

  // ────────────────────────────────────────────────────── touch controls

  /**
   * Touch pads are mounted only on touch-primary devices. They synthesise the
   * same keyboard events the Input subsystem already listens for rather than
   * writing to `input.state` — physics runs at a fixed 120 Hz and rewrites that
   * state every step, so a per-frame HUD write would be lost half the time.
   */
  private buildTouch(root: HTMLElement): void {
    const coarse =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: none) and (pointer: coarse)').matches;
    if (!coarse) return;
    this.touchMode = true;
    root.classList.add('hd-touch-on');

    const layer = mk('div', 'hd-touch', root);
    const left = mk('div', 'hd-tzone l', layer);
    const right = mk('div', 'hd-tzone r', layer);

    this.bindPad(mk('div', 'hd-tbtn', left, '◀'), 'KeyA', 'a');
    this.bindPad(mk('div', 'hd-tbtn', left, '▶'), 'KeyD', 'd');
    this.bindPad(mk('div', 'hd-tbtn sm', right, '⏸'), 'Space', ' ');
    this.bindPad(mk('div', 'hd-tbtn brk', right, '▼'), 'KeyS', 's');
    this.bindPad(mk('div', 'hd-tbtn', right, '▲'), 'KeyW', 'w');
  }

  private bindPad(el: HTMLElement, code: string, key: string): void {
    const down = (e: PointerEvent) => {
      e.preventDefault();
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* capture is best-effort */
      }
      el.classList.add('down');
      this.sendKey(code, key, true);
    };
    const up = () => {
      el.classList.remove('down');
      this.sendKey(code, key, false);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
    this.cleanup.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('lostpointercapture', up);
    });
  }

  private sendKey(code: string, key: string, down: boolean): void {
    if (this.keyDown[code] === down) return;
    this.keyDown[code] = down;
    window.dispatchEvent(
      new KeyboardEvent(down ? 'keydown' : 'keyup', { code, key, bubbles: true, cancelable: true }),
    );
  }

  // ────────────────────────────────────────────────────── layout / canvas

  /**
   * Re-derive the root unit and resize both canvas pairs. Never per frame.
   *
   * The backing stores are a FIXED 2x of the CSS box, not `devicePixelRatio` —
   * see HUD_SS. Deriving them from devicePixelRatio meant the capture harness
   * (deviceScaleFactor: 1) rasterised the circuit outline into a 165 px canvas,
   * which is exactly the stair-stepped "crunchy scribble" an art audit logged.
   */
  private layout(): void {
    this.u = rootUnit();
    this.dpr = HUD_SS;
    const k = this.u * this.dpr;

    const gw = Math.round(GAUGE.w * k);
    const gh = Math.round(GAUGE.h * k);
    if (this.gStatic.width !== gw || this.gStatic.height !== gh) {
      this.gStatic.width = gw;
      this.gStatic.height = gh;
      this.gLive.width = gw;
      this.gLive.height = gh;
    }
    const ms = Math.round(MAP_SIZE * k);
    if (this.mapStatic.width !== ms) {
      this.mapStatic.width = ms;
      this.mapStatic.height = ms;
      this.mapLive.width = ms;
      this.mapLive.height = ms;
    }

    // Assigning canvas.width clears the backing store, so the cached live-layer
    // state is stale by definition after a resize.
    this.needleDrawn = -1;
    this.drawGaugeStatic();
    this.buildMapPath();
    this.drawMapStatic();
    this.drawGaugeLive();
    this.drawMapLive();
  }

  /**
   * Dev-only, one-shot. Logs any HUD element whose box crosses into the outer
   * 4% ring of the viewport. Uses getBoundingClientRect, so it is deliberately
   * fired once from a timer and never from the frame loop.
   */
  private scheduleSafeAudit(): void {
    const host = typeof location !== 'undefined' ? location.hostname : '';
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '') return;
    this.auditTimer = window.setTimeout(() => this.auditSafeArea(), 1200);
    this.cleanup.push(() => window.clearTimeout(this.auditTimer));
  }

  private auditSafeArea(): void {
    // Measured against the ACTUAL `.hd-safe` box, not a hardcoded 4% ring.
    // The inset is `min(5%, k * --u)` and --u is itself capped at 17px, so at 4K
    // the intended inset is ~4.1% — a fixed 4% threshold reported every panel in
    // the HUD as a violation there, and the two documented small-viewport
    // relaxations (phone portrait, 430px-tall) tripped it by design. Comparing
    // against the real containing block tests the invariant that actually
    // matters ("nothing leaves the safe box") on every form factor.
    const s = this.safe.getBoundingClientRect();
    const els = this.safe.querySelectorAll('*');
    for (let i = 0; i < els.length; i++) {
      const el = els[i] as HTMLElement;
      const b = el.getBoundingClientRect();
      if (b.width < 1 || b.height < 1) continue;
      if (b.left < s.left - 0.5 || b.top < s.top - 0.5 || b.right > s.right + 0.5 || b.bottom > s.bottom + 0.5) {
        // eslint-disable-next-line no-console
        console.warn(
          '[HUD] title-safe violation:',
          el.className || el.tagName,
          Math.round(b.left),
          Math.round(b.top),
          Math.round(b.right),
          Math.round(b.bottom),
        );
      }
    }
    // The dial invariants the CSS cannot express. Both are the defects the art
    // panel flagged, expressed as assertions so they cannot come back.
    if (GAUGE.needleTip > GAUGE.r - GAUGE.tickMajor) {
      // eslint-disable-next-line no-console
      console.warn('[HUD] needle tip crosses the graduation ring', GAUGE.needleTip);
    }
    if (GAUGE.rNum <= GAUGE.r) {
      // eslint-disable-next-line no-console
      console.warn('[HUD] rpm numerals are inside the needle sweep', GAUGE.rNum, GAUGE.r);
    }
    if (GAUGE.rTrace + GAUGE.traceW * 0.5 > GAUGE.r - GAUGE.tickMajor) {
      // eslint-disable-next-line no-console
      console.warn('[HUD] the value groove overlaps the graduations', GAUGE.rTrace);
    }
    if (GAUGE.cy + GAUGE.hubR > GAUGE.h) {
      // eslint-disable-next-line no-console
      console.warn('[HUD] the needle hub is clipped by the gauge canvas', GAUGE.cy + GAUGE.hubR);
    }
    // The COUNTERWEIGHT, not just the hub. The hub fitted and the tail did not,
    // which is why nothing warned while the lobe was being cut off square by the
    // canvas edge and reading as a stub over the speed readout.
    if (GAUGE.cy + GAUGE.needleTail + GAUGE.needleLobe > GAUGE.h) {
      // eslint-disable-next-line no-console
      console.warn(
        '[HUD] the needle counterweight is clipped by the gauge canvas',
        GAUGE.cy + GAUGE.needleTail + GAUGE.needleLobe, '>', GAUGE.h);
    }
  }

  // ── tachometer ────────────────────────────────────────────────────────

  /**
   * Static dial — ONE loop generates the whole graduation array.
   *
   * THE BLOCKER THIS PASS WAS LEGIBILITY, NOT LAYOUT. Three separate frames were
   * logged in which the road's bright white lane marking ran diagonally through
   * the gauge face and the needle, the arc and the "4" tick label all vanished
   * where they crossed it. The dial had a 1px-ish dark under-stroke and a radial
   * scrim that had already decayed to 0.10 alpha by the numeral ring, so at the
   * one radius that carries the labels there was effectively no substrate at all.
   *
   * The fix is in three places and all three are needed:
   *   • hudStyles: a TWO-STAGE scrim that is still at ~0.52 alpha at rNum.
   *   • here: EVERY stroke and glyph gets a TWO-PASS halo — a wide soft pass
   *     (`C.halo`) then a tight opaque pass (`C.outline`) — before its ink. One
   *     pass of +0.14u was not enough to survive a blown-out backdrop.
   *   • `drawGaugeLive`: the same treatment on the needle and the value fill.
   * The halo passes are static, so they cost nothing per frame.
   *
   * FIGURE/GROUND. The numerals are ONE colour at ONE size on ONE radius — the
   * "8" used to be recoloured red and therefore read as orphaned, in a different
   * size, outside its own tick. The redline is stated by the graduations and by
   * the baked red groove, which is where a scale belongs, not by recolouring a
   * numeral. The unlit groove is up to 18% white and the live fill is a
   * saturated amber, so the value channel can no longer be confused with the
   * numeral ring the way a white fill on white numerals was.
   *
   * Order, outermost inward: numerals → graduations → groove → red zone.
   */
  private drawGaugeStatic(): void {
    const c = this.gSC;
    if (!c) return;
    const k = this.u * this.dpr;
    c.setTransform(k, 0, 0, k, 0, 0);
    c.clearRect(0, 0, GAUGE.w, GAUGE.h);

    const { cx, cy, r, rpmMax, redline, rTrace, traceW, rNum, numSize } = GAUGE;
    const a0 = GAUGE.a0 / DEG;
    const a1 = GAUGE.a1 / DEG;
    const span = a1 - a0;
    const aRed = a0 + span * (redline / rpmMax);

    c.lineCap = 'butt';
    c.lineJoin = 'round';

    // 1. numerals, on a single fixed ring OUTSIDE the graduations, every 2000
    //    rpm, ONE size and ONE colour. Outside is the point: the needle can
    //    never reach them.
    c.font = '700 ' + numSize + 'px ' + FONT_NUM;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    for (let rpm = 0; rpm <= rpmMax; rpm += 2000) {
      const a = a0 + span * (rpm / rpmMax);
      const x = cx + Math.cos(a) * rNum;
      const y = cy + Math.sin(a) * rNum;
      const s = '' + rpm / 1000;
      c.lineJoin = 'round';
      c.strokeStyle = C.halo;
      c.lineWidth = 0.62;
      c.strokeText(s, x, y);
      c.strokeStyle = C.outline;
      c.lineWidth = 0.3;
      c.strokeText(s, x, y);
      c.fillStyle = C.inkSoft;
      c.fillText(s, x, y);
    }

    // 2. graduations — one loop, two classes, no exceptions. (Every 250 combed
    //    into a moiré at 1080p once the dial was this size.)
    for (let rpm = 0; rpm <= rpmMax; rpm += 500) {
      const major = rpm % 1000 === 0;
      const a = a0 + span * (rpm / rpmMax);
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ro = r - (major ? GAUGE.tickMajor : GAUGE.tickMinor);
      const hot = rpm >= redline;
      const w = major ? 0.21 : 0.12;
      const x0 = cx + ca * r;
      const y0 = cy + sa * r;
      const x1 = cx + ca * ro;
      const y1 = cy + sa * ro;
      c.lineCap = 'round';
      c.strokeStyle = C.halo;
      c.lineWidth = w + 0.46;
      c.beginPath();
      c.moveTo(x0, y0);
      c.lineTo(x1, y1);
      c.stroke();
      c.lineCap = 'butt';
      c.strokeStyle = C.outline;
      c.lineWidth = w + 0.2;
      c.beginPath();
      c.moveTo(x0, y0);
      c.lineTo(x1, y1);
      c.stroke();
      c.strokeStyle = hot ? C.bad : major ? C.ink : C.inkFaint;
      c.lineWidth = w;
      c.beginPath();
      c.moveTo(x0, y0);
      c.lineTo(x1, y1);
      c.stroke();
    }

    // 3. the groove the live value fill runs in — immediately INSIDE the tick
    //    ring, so the fill, the ticks and the needle read as one scale rather
    //    than as three concentric rings with air between them.
    c.lineCap = 'butt';
    c.strokeStyle = C.halo;
    c.lineWidth = traceW + 0.5;
    c.beginPath();
    c.arc(cx, cy, rTrace, a0, a1);
    c.stroke();
    c.strokeStyle = C.outline;
    c.lineWidth = traceW + 0.22;
    c.beginPath();
    c.arc(cx, cy, rTrace, a0, a1);
    c.stroke();
    c.strokeStyle = C.track;
    c.lineWidth = traceW;
    c.beginPath();
    c.arc(cx, cy, rTrace, a0, a1);
    c.stroke();

    // 4. the red zone is part of the SCALE: hard-edged exactly at the redline
    //    graduation, baked into the groove, terminating exactly at a1. This and
    //    the red graduations above it are the ONLY statement of the redline.
    c.strokeStyle = 'rgba(255,66,87,0.66)';
    c.lineWidth = traceW;
    c.beginPath();
    c.arc(cx, cy, rTrace, aRed, a1);
    c.stroke();
  }

  /**
   * Live dial: ONE encoding of rpm as a magnitude — a value fill in the groove
   * that terminates exactly at the needle angle, and a real pivoted needle.
   *
   * THE NEEDLE. A tapered blade: `needleBase` half-width where it leaves the hub,
   * a point at the tip. Behind the pivot it carries a real COUNTERWEIGHT — a tail
   * that narrows to `needleBase * 0.42` and terminates in a `needleLobe` ball.
   * That geometry is the fix for a specific logged defect: the old tail was the
   * same width as the blade and ran to 1.15u against a 0.85u hub, so exactly
   * 0.3u of it (about 3 px) poked out from under the hub cap as an unexplained
   * vertical stub. The lobe is 1.4x the tail's half-width and clears the hub by
   * 0.55u, so what emerges reads as the thing it is.
   *
   * The tip is clamped to `GAUGE.needleTip` — inside the graduation ring, and
   * therefore nowhere near the numerals, which live outside it.
   *
   * COLOUR. RPM is not the player, so there is no accent here: the ramp is a
   * warm amber (`C.rev`) → caution → danger. It is deliberately NOT white. A
   * white value arc on white numerals is the "no figure/ground hierarchy" an
   * audit measured, and it made the dial read as empty at 4000 rpm.
   *
   * The needle and the fill both carry the same two-pass halo as the static
   * layer — this is the widget with no panel behind it.
   */
  private drawGaugeLive(): void {
    const c = this.gLC;
    if (!c) return;
    const k = this.u * this.dpr;
    c.setTransform(k, 0, 0, k, 0, 0);
    c.clearRect(0, 0, GAUGE.w, GAUGE.h);

    const {
      cx,
      cy,
      rpmMax,
      redline,
      rTrace,
      traceW,
      needleTip,
      needleTail,
      needleBase,
      needleLobe,
      hubR,
    } = GAUGE;
    const a0 = GAUGE.a0 / DEG;
    const span = GAUGE.a1 / DEG - a0;
    const t = clamp(this.needle / rpmMax, 0, 1);
    const a = a0 + span * t;
    const col = this.needle >= redline ? C.bad : this.needle >= PIP_LO ? C.warn : C.rev;

    // value fill: butt caps, no shadow — a blurred cap is what made the fill
    // appear to overshoot the needle by a few pixels.
    if (t > 0.0005) {
      c.lineCap = 'butt';
      c.strokeStyle = col;
      c.lineWidth = traceW;
      c.beginPath();
      c.arc(cx, cy, rTrace, a0, a);
      c.stroke();
    }

    c.save();
    c.translate(cx, cy);
    c.rotate(a);

    // Blade + tapered counterweight tail as ONE polygon, then the lobe. Two halo
    // passes then ink, so the blade survives a sunlit lane marking crossing it.
    c.lineJoin = 'round';
    c.beginPath();
    c.moveTo(needleTip, 0);
    c.lineTo(needleBase * 0.3, needleBase);
    c.lineTo(-(needleTail - needleLobe), needleBase * 0.42);
    c.lineTo(-(needleTail - needleLobe), -needleBase * 0.42);
    c.lineTo(needleBase * 0.3, -needleBase);
    c.closePath();
    c.strokeStyle = C.halo;
    c.lineWidth = 0.6;
    c.stroke();
    c.strokeStyle = C.outline;
    c.lineWidth = 0.26;
    c.stroke();
    c.fillStyle = C.ink;
    c.fill();

    // the counterweight ball
    c.beginPath();
    c.arc(-(needleTail - needleLobe), 0, needleLobe, 0, TAU);
    c.strokeStyle = C.halo;
    c.lineWidth = 0.6;
    c.stroke();
    c.strokeStyle = C.outline;
    c.lineWidth = 0.26;
    c.stroke();
    c.fillStyle = C.ink;
    c.fill();

    c.restore();

    // Hub cap at the TRUE pivot, drawn LAST so it covers the blade/tail joint.
    // Solid dark collar, hairline rim, coloured core, so the rev state is stated
    // once more at the point the eye returns to.
    c.beginPath();
    c.arc(cx, cy, hubR, 0, TAU);
    c.fillStyle = 'rgba(6,9,15,0.98)';
    c.fill();
    c.lineWidth = 0.18;
    c.strokeStyle = 'rgba(255,255,255,0.3)';
    c.stroke();
    c.beginPath();
    c.arc(cx, cy, hubR * 0.46, 0, TAU);
    c.fillStyle = col;
    c.fill();
  }

  // ────────────────────────────────────────────────────── minimap

  /**
   * The circuit outline is sampled ONCE at construction into a normalised
   * point cloud, then baked into a Path2D whenever the canvas is resized.
   * Nothing about the track changes at runtime, so this never runs in the loop.
   */
  private buildMinimapPoints(): void {
    const road = this.ctx.road;
    if (!road || !road.length) return;
    const n = MAP_SAMPLES;
    const pts = new Float32Array(n * 2);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      road.sampleAt((i / n) * road.length, _rs);
      const x = _rs.position.x;
      const z = _rs.position.z;
      pts[i * 2] = x;
      pts[i * 2 + 1] = z;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const w = Math.max(1e-3, maxX - minX);
    const h = Math.max(1e-3, maxZ - minZ);
    const sc = 1 / Math.max(w, h);
    this.mapMinX = minX;
    this.mapMinZ = minZ;
    this.mapScale = sc;
    this.mapOX = (1 - w * sc) * 0.5;
    this.mapOZ = (1 - h * sc) * 0.5;
    this.mapPts = pts;

    // checkpoint unit sniffing — see `cpScale`
    const cps = road.checkpoints;
    this.cpScale = 1;
    if (cps && cps.length) {
      let hi = 0;
      for (let i = 0; i < cps.length; i++) if (cps[i] > hi) hi = cps[i];
      if (hi > 0 && hi <= 1.5 && road.length > 10) this.cpScale = road.length;
    }
  }

  /**
   * World → canvas, in root units.
   *
   * `mapOX/mapOZ` letterbox the circuit's bounding box inside the square, so the
   * padding is equal on all four sides BY CONSTRUCTION — the "hugs the right
   * edge, 35 px dead on the left" reading is the sum of this uniform inset and
   * the aspect letterboxing of a non-square circuit, not an alignment bug. The
   * inset is tightened from 1.1u to 0.7u (just enough to hold the marker glyph
   * and half the route stroke) so the silhouette fills more of the panel.
   */
  private mx(x: number): number {
    const pad = MAP_PAD;
    return pad + ((x - this.mapMinX) * this.mapScale + this.mapOX) * (MAP_SIZE - pad * 2);
  }
  private my(z: number): number {
    const pad = MAP_PAD;
    return pad + ((z - this.mapMinZ) * this.mapScale + this.mapOZ) * (MAP_SIZE - pad * 2);
  }

  private buildMapPath(): void {
    const pts = this.mapPts;
    if (!pts) return;
    const p = new Path2D();
    const n = pts.length / 2;
    for (let i = 0; i < n; i++) {
      const x = this.mx(pts[i * 2]);
      const y = this.my(pts[i * 2 + 1]);
      if (i === 0) {
        p.moveTo(x, y);
        this.mapStartX = x;
        this.mapStartY = y;
      } else p.lineTo(x, y);
    }
    p.closePath();
    this.mapPath = p;

    // start/finish frame: unit tangent + normal in map space
    const dx = this.mx(pts[2]) - this.mapStartX;
    const dy = this.my(pts[3]) - this.mapStartY;
    const len = Math.hypot(dx, dy) || 1;
    this.mapStartTX = dx / len;
    this.mapStartTY = dy / len;
    this.mapStartNX = -this.mapStartTY;
    this.mapStartNY = this.mapStartTX;
  }

  /**
   * FIXED-NORTH, not rotate-to-heading — a deliberate deviation.
   *
   * This is a three-lap circuit race, not open-world navigation. A 10 km
   * circuit has a memorable silhouette; keeping it still lets the player learn
   * the shape and read "the long left after the crest" at a glance, which is
   * exactly what a lap-race map is for. Rotating it would spin that silhouette
   * at up to ~2 rad/s of yaw and, at this canvas size (≈165 px for a ~3 km
   * bounding box), a heading-up map is only useful if it is also player-centred
   * and zoomed — at which point it stops being a circuit map at all. The
   * heading information the player needs is local, so it lives welded into the
   * orientation of the player chevron.
   *
   * (There is no north arrow. The map never rotates in any frame of the game,
   * so a compass conveys nothing and was reading as decoration.)
   *
   * The base outline is drawn at 34% ink, NOT 20%: this stroke is the whole
   * point of the widget, and at 20% over a near-black panel more than half the
   * loop was invisible in the pale-ground frames.
   */
  private drawMapStatic(): void {
    const c = this.mapSC;
    const path = this.mapPath;
    if (!c || !path) return;
    const k = this.u * this.dpr;
    c.setTransform(k, 0, 0, k, 0, 0);
    c.clearRect(0, 0, MAP_SIZE, MAP_SIZE);

    // The whole circuit, dim. The live layer overdraws the part still to be
    // driven, so the lap reads as driven / remaining without rebuilding a
    // Path2D every frame.
    c.lineJoin = 'round';
    c.lineCap = 'round';
    c.strokeStyle = 'rgba(0,0,0,0.55)';
    c.lineWidth = 0.66;
    c.stroke(path);
    c.strokeStyle = C.route;
    c.lineWidth = 0.30;
    c.stroke(path);

    // ── START / FINISH: ONE glyph, and it is a chequered gate.
    //    There is exactly one start/finish marker on this map. The "second
    //    start/finish style at lower-left" an audit reported is the string of
    //    rival blips on the left-hand straight, which is a separate defect (they
    //    were drawn at 0.44 alpha on a near-black panel, so they read as ticks
    //    rather than as cars — fixed on the live layer).
    //
    //    A chequered 2x2 block cannot be confused with the single thin bar the
    //    live layer uses for the next checkpoint, and it states "this is the
    //    line" rather than "this is a marker".
    const nx = this.mapStartNX;
    const ny = this.mapStartNY;
    const tx = this.mapStartTX;
    const ty = this.mapStartTY;
    const sx = this.mapStartX;
    const sy = this.mapStartY;

    // ONE bar across the route, and it is the widest, thickest, brightest mark
    // on the map. It is differentiated from the next-checkpoint bar on the live
    // layer by RANK, not by kind: 1.6x longer, ~2x thicker, full ink versus 78%.
    // (A chequered 2x2 block was tried and rejected — at this canvas size the
    // whole glyph is ~9 px across and the chequer resolved into a blob.)
    c.lineCap = 'butt';
    c.strokeStyle = C.halo;
    c.lineWidth = 0.62;
    c.beginPath();
    c.moveTo(sx - nx * 0.76, sy - ny * 0.76);
    c.lineTo(sx + nx * 0.76, sy + ny * 0.76);
    c.stroke();
    c.strokeStyle = C.outline;
    c.lineWidth = 0.44;
    c.beginPath();
    c.moveTo(sx - nx * 0.74, sy - ny * 0.74);
    c.lineTo(sx + nx * 0.74, sy + ny * 0.74);
    c.stroke();
    c.strokeStyle = C.ink;
    c.lineWidth = 0.3;
    c.beginPath();
    c.moveTo(sx - nx * 0.72, sy - ny * 0.72);
    c.lineTo(sx + nx * 0.72, sy + ny * 0.72);
    c.stroke();
    c.lineCap = 'round';

    // ── DIRECTION OF TRAVEL. A small arrowhead set OFF the route, beside the
    //    start bar, pointing along the tangent. Offset perpendicular by 1.1u so
    //    it cannot be mistaken for a route element or for a marker on the line;
    //    placing it 1.5u ALONG the tangent instead left it floating off the path
    //    wherever the start line sits on a curve.
    c.save();
    c.translate(sx + nx * 1.3, sy + ny * 1.3);
    c.rotate(Math.atan2(ty, tx));
    c.beginPath();
    c.moveTo(0.52, 0);
    c.lineTo(-0.28, 0.36);
    c.lineTo(-0.28, -0.36);
    c.closePath();
    c.lineJoin = 'round';
    c.strokeStyle = C.halo;
    c.lineWidth = 0.44;
    c.stroke();
    c.fillStyle = C.inkSoft;
    c.fill();
    c.restore();
  }

  private drawMapLive(): void {
    const c = this.mapLC;
    const pts = this.mapPts;
    if (!c || !pts) return;
    const k = this.u * this.dpr;
    c.setTransform(k, 0, 0, k, 0, 0);
    c.clearRect(0, 0, MAP_SIZE, MAP_SIZE);
    const n = pts.length / 2;

    // ── route still to be driven, bright over the dim static outline
    let i0 = (this.mapProg * n) | 0;
    if (i0 < 0) i0 = 0;
    if (i0 > n - 1) i0 = n - 1;
    c.lineJoin = 'round';
    c.lineCap = 'round';
    c.beginPath();
    c.moveTo(this.mx(pts[i0 * 2]), this.my(pts[i0 * 2 + 1]));
    for (let i = i0 + 1; i < n; i++) c.lineTo(this.mx(pts[i * 2]), this.my(pts[i * 2 + 1]));
    c.lineTo(this.mx(pts[0]), this.my(pts[1]));
    c.strokeStyle = C.outline;
    c.lineWidth = 0.56;
    c.stroke();
    c.strokeStyle = C.ink;
    c.lineWidth = 0.34;
    c.stroke();

    // ── next checkpoint: a SINGLE thin bar across the route. It is a secondary
    //    marker, so it is thinner and dimmer than the chequered start gate on
    //    the static layer — the two can no longer be read as two competing
    //    start/finish styles.
    if (this.nextCp >= 0) {
      const x = this.nextCpX;
      const y = this.nextCpY;
      const nx = this.nextCpNX;
      const ny = this.nextCpNY;
      c.strokeStyle = C.halo;
      c.lineWidth = 0.4;
      c.beginPath();
      c.moveTo(x - nx * 0.5, y - ny * 0.5);
      c.lineTo(x + nx * 0.5, y + ny * 0.5);
      c.stroke();
      c.strokeStyle = C.inkSoft;
      c.lineWidth = 0.16;
      c.beginPath();
      c.moveTo(x - nx * 0.46, y - ny * 0.46);
      c.lineTo(x + nx * 0.46, y + ny * 0.46);
      c.stroke();
    }

    // ── rivals. An eight-car race with no rival markers is a map carrying no
    //    competitive information at all. These are SOLID dots on a dark halo —
    //    the previous build filled them with the near-black under-colour and
    //    ringed them in grey, so on a near-black panel they read as a string of
    //    hollow circles, i.e. as a rendering glitch. The two cars adjacent to
    //    the player in the classification are lifted to full ink because they
    //    are the only two the player can act on.
    const st = this.ctx.race?.state?.standings;
    const list: RacerProgress[] | undefined = st && st.length ? st : this.ctx.traffic?.racers;
    const myPos = this.ctx.race?.state?.position ?? 0;
    if (list) {
      const xy = this.rivalXY;
      const cap = xy.length >> 1;
      let rc = 0;
      for (let i = 0; i < list.length; i++) {
        const rp = list[i];
        if (!rp || rp.isPlayer || !rp.worldPosition) continue;
        const x = this.mx(rp.worldPosition.x);
        const y = this.my(rp.worldPosition.z);
        let dup = false;
        for (let j = 0; j < rc; j++) {
          const dx = xy[j * 2] - x;
          const dy = xy[j * 2 + 1] - y;
          if (dx * dx + dy * dy < 0.30) {
            dup = true;
            break;
          }
        }
        if (dup) continue;
        if (rc < cap) {
          xy[rc * 2] = x;
          xy[rc * 2 + 1] = y;
          rc++;
        }
        // A SOLID mid-tone on a dark ring. At 0.44 alpha over a near-black panel
        // these were invisible — an audit read the resulting string of faint dots
        // on the left-hand straight as a second start/finish glyph.
        const near = myPos > 0 && Math.abs(rp.position - myPos) === 1;
        c.fillStyle = C.outline;
        c.beginPath();
        c.arc(x, y, 0.46, 0, TAU);
        c.fill();
        c.fillStyle = near ? C.ink : C.rival;
        c.beginPath();
        c.arc(x, y, 0.3, 0, TAU);
        c.fill();
      }
    }

    // ── the player. Marker and heading indicator are ONE welded chevron, sized
    //    at ~2.5x the route stroke rather than 5x, and it PUNCHES A GAP in the
    //    bright remaining route before it draws so the line reads as passing
    //    under the marker instead of being obliterated by it. (The punch is on
    //    the live layer only, so the dim static outline still shows through the
    //    hole and the circuit shape stays continuous.)
    const p = this.ctx.physics;
    if (p) {
      _fwd.set(0, 0, 1).applyQuaternion(p.quaternion);
      const h = Math.atan2(_fwd.x, _fwd.z);
      const x = this.mx(p.position.x);
      const y = this.my(p.position.z);
      c.globalCompositeOperation = 'destination-out';
      c.beginPath();
      c.arc(x, y, 0.62, 0, TAU);
      c.fill();
      c.globalCompositeOperation = 'source-over';
      c.save();
      c.translate(x, y);
      // canvas +x is world +x, canvas +y is world +z, so a world heading h
      // (0 = +Z) draws at canvas angle (PI/2 - h).
      c.rotate(Math.PI / 2 - h);
      c.beginPath();
      c.moveTo(0.72, 0);
      c.lineTo(-0.44, 0.46);
      c.lineTo(-0.18, 0);
      c.lineTo(-0.44, -0.46);
      c.closePath();
      c.lineJoin = 'round';
      c.strokeStyle = C.outline;
      c.lineWidth = 0.24;
      c.stroke();
      c.fillStyle = C.accent;
      c.fill();
      c.restore();
    }
  }

  // ────────────────────────────────────────────────────── update

  /** Last written --hd-ev; see the block in `update`. */
  private hudEv = 1;

  update(dt: number, ctx: GameContext): void {
    // toggleUI (U) is momentary and cycles full → minimal → hidden → full. It
    // is read even while hidden, so the HUD can always come back.
    const tog = ctx.input?.state?.toggleUI ?? false;
    if (tog && !this.lastToggleUI) this.cycleMode();
    this.lastToggleUI = tog;
    if (!this.visible) return;
    const full = this.mode === HudMode.Full;

    const t = ctx.physics?.telemetry;
    const race = ctx.race?.state;
    if (!t || !race) return;

    this.tSlow += dt;
    this.tMid += dt;
    const slow = this.tSlow >= 0.1;
    const mid = this.tMid >= 0.05;
    if (slow) this.tSlow = 0;
    if (mid) this.tMid = 0;

    // ── grade the HUD with the shot ──────────────────────────────────────
    // See --hd-ev in hudStyles. Only written when it actually moves: a CSS
    // custom-property write invalidates style for the whole subtree, and this
    // runs every frame. 1/255 is well under a display code.
    if (slow) {
      const day = this.ctx.env ? this.ctx.env.state.daylight : 1;
      const ev = 0.60 + 0.40 * clamp(day, 0, 1);
      if (Math.abs(ev - this.hudEv) > 0.004) {
        this.hudEv = ev;
        this.element.style.setProperty('--hd-ev', ev.toFixed(3));
      }
    }

    this.updateCluster(dt, t, mid);
    // The assist readout is permanent, so it is reconciled in every mode.
    if (slow) this.syncAssistFromPhysics();
    // Timing runs in every mode: it owns the lap/sector bookkeeping, and losing
    // a lap rollover because the player was in minimal mode would corrupt the
    // session bests. It is six short strings at 10 Hz.
    this.updateTiming(dt, race, slow);
    this.updateWarnings(dt, ctx, t, slow);
    this.updateDrift(dt, t, mid);
    this.updateCountdown(race);
    this.updateFinish(race);
    // Minimal mode fades the classification and the map out; there is no point
    // costing the frame their DOM diffs and canvas work.
    if (!full) return;

    this.updateFeed(ctx, race);
    if (slow) this.updatePosition(race, t.speedAbs);

    // Minimap: 30 Hz for EVERYONE, not 60 on capable hardware.
    // At 190 km/h the player chevron travels about 0.7 px per 60 Hz frame on a
    // 16.5u canvas, so 60 Hz bought nothing visible. Halving the rate is what
    // pays for the 2x supersampled backing store (see HUD_SS): the live layer
    // now rasterises 4x the pixels at half the rate, i.e. roughly break-even
    // against the previous 1x-at-60-Hz cost, with the stair-stepping gone.
    this.mapAcc += dt;
    if (this.mapAcc >= 1 / MAP_HZ) {
      this.mapAcc = 0;
      if (slow) this.updateCheckpoint(ctx);
      this.drawMapLive();
    }
  }

  // ── speed / gear / tacho ──────────────────────────────────────────────

  private updateCluster(dt: number, t: VehicleTelemetry, mid: boolean): void {
    // Needle spring: stiff with ~0.55 damping ratio, so a throttle stab flicks
    // past the target and settles — the overshoot is what sells a real gauge.
    const target = clamp(t.rpm, 0, GAUGE.rpmMax);
    const k = 300;
    const c = 2 * Math.sqrt(k) * 0.55;
    let step = dt;
    // sub-step so the spring stays stable if a frame hitches
    while (step > 0) {
      const h = step > 1 / 120 ? 1 / 120 : step;
      step -= h;
      this.needleV += (-k * (this.needle - target) - c * this.needleV) * h;
      this.needle += this.needleV * h;
    }
    if (this.needle < 0) {
      this.needle = 0;
      this.needleV = 0;
    }
    // Repaint only when the blade has actually moved. NEEDLE_EPS is ~0.3 px of
    // travel at the tip, so this is invisible while driving and it makes a
    // stationary car cost zero canvas work — which, with the 30 Hz minimap, is
    // what buys the 2x supersampled backing stores at no net frame cost.
    const drawn = this.needle / GAUGE.rpmMax;
    if (Math.abs(drawn - this.needleDrawn) > NEEDLE_EPS) {
      this.needleDrawn = drawn;
      this.drawGaugeLive();
    }

    const kmh = Math.round(t.speedAbs * 3.6);
    if (kmh !== this.lastSpeed) {
      this.lastSpeed = kmh;
      this.speedCell.set('' + kmh);
    }

    if (t.gear !== this.lastGear) {
      const first = this.lastGear === -99;
      this.lastGear = t.gear;
      this.gearCell.set(t.gear < 0 ? 'R' : t.gear === 0 ? 'N' : '' + t.gear);
      if (!first) {
        // alternate two identical keyframe animations so the punch retriggers
        // without ever forcing a reflow.
        this.gearFlip = !this.gearFlip;
        this.gearBox.className = 'hd-panel hd-gear ' + (this.gearFlip ? 'fa' : 'fb');
      }
    }

    // shift lights: caution (amber) → danger (red) → flashing white at the
    // limiter, over a designed dark unlit state.
    let lit = 0;
    for (let i = 0; i < PIPS; i++) {
      if (t.rpm >= PIP_LO + ((PIP_HI - PIP_LO) * i) / (PIPS - 1)) lit = i + 1;
    }
    const crit = t.rpm >= GAUGE.redline + 300;
    if (lit !== this.lastPips || crit !== this.lastCrit) {
      this.lastPips = lit;
      if (crit !== this.lastCrit) {
        this.lastCrit = crit;
        this.shift.className = crit ? 'hd-shift crit' : 'hd-shift';
      }
      for (let i = 0; i < PIPS; i++) {
        const on = i < lit;
        this.pips[i].className = on ? (i >= PIP_HOT ? 'on hot' : 'on') : '';
      }
    }

    if (mid) {
      const thr = Math.round(clamp(t.throttle, 0, 1) * 50) / 50;
      const brk = Math.round(clamp(Math.max(t.brake, t.handbrake), 0, 1) * 50) / 50;
      if (thr !== this.lastThr) {
        this.lastThr = thr;
        this.pedThr.style.transform = 'scaleX(' + thr + ')';
      }
      if (brk !== this.lastBrk) {
        this.lastBrk = brk;
        this.pedBrk.style.transform = 'scaleX(' + brk + ')';
      }
    }
  }

  // ── timing ────────────────────────────────────────────────────────────

  private lapProgress(race: RaceState): number {
    if (race.lapProgress > 0.0005) this.useOwnProgress = false;
    if (!this.useOwnProgress) return clamp(race.lapProgress, 0, 1);
    const road = this.ctx.road;
    const p = this.ctx.physics;
    if (!road || !p || !road.length) return 0;
    if (this.roadExt.project) this.roadExt.project(p.position.x, p.position.z, _proj);
    else {
      const r = road.projectPoint(p.position.x, p.position.z);
      _proj.s = r.s;
    }
    return clamp(_proj.s / road.length, 0, 1);
  }

  private updateTiming(dt: number, race: RaceState, slow: boolean): void {
    // restart / lap rollover detection, independent of the race system's API
    if (race.totalTime < this.prevTotalTime - 0.25) this.resetForRestart();
    this.prevTotalTime = race.totalTime;

    const lt = race.lapTime;
    if (lt < this.prevLapTime - 0.05) this.closeLap(this.prevLapTime);
    this.prevLapTime = lt;

    // hero clock — split so the seconds portion only writes once per second
    const m = Math.floor(lt / 60);
    const s = Math.floor(lt - m * 60);
    const ms = Math.floor((lt - Math.floor(lt)) * 1000);
    this.tHead.set(m + ':' + pad2(s) + '.');
    this.tMs.set(pad3(ms));

    const prog = this.lapProgress(race);
    this.mapProg = prog;

    // ── LAP-LEVEL validity, decided once on the lap's first frame.
    //    Banking a lap time and promoting a delta reference curve genuinely need
    //    a lap the HUD watched from its start. Nothing else does.
    if (!this.lapSeen) {
      this.lapSeen = true;
      this.lapMeasured = prog < 0.02 && lt < 1;
      if (!this.lapMeasured) {
        // The car was spawned, reset or teleported mid-circuit (which is what
        // the capture harness does on every shot). Sector timing is NOT dead in
        // that case — it just cannot own the sectors already behind us. Adopt
        // the sector we are standing in with NO entry time, so it reads as
        // "no data" instead of silently inheriting the cumulative lap clock,
        // and let every LATER sector be measured normally.
        //
        // The previous build gated the whole sector model on `lapMeasured`,
        // which is why S1/S2/S3 held an em-dash in all ten frames of a capture
        // set — including one at 3:31.550 elapsed with 5.8 km driven, by which
        // point two of the three boundaries had demonstrably been crossed.
        const s0 = Math.min(SECTORS - 1, (prog * SECTORS) | 0);
        for (let i = 0; i <= s0; i++) {
          this.secHasEntry[i] = 0;
          this.secTime[i] = 0;
          this.secVal[i].set(SEC_EMPTY);
          this.secCls[i].set('skip');
        }
        this.secIndex = s0;
      }
    }

    // Timing is live in every phase that is actually a lap. Gating on
    // `phase === 'racing'` alone silently disabled the whole sector model in
    // free roam, which is the mode most beauty shots are captured in.
    const timed = race.phase !== 'countdown' && race.phase !== 'finished';

    // sample the current lap's time curve for the delta reference
    const bucket = Math.min(REF_BUCKETS - 1, (prog * REF_BUCKETS) | 0);
    if (this.lapMeasured && !this.refSet[bucket] && timed) {
      this.refSet[bucket] = 1;
      this.curRef[bucket] = lt;
    }

    // Sector boundaries. Crossing INTO a sector is what makes a sector
    // measurable, so none of this depends on `lapMeasured` — and progress is
    // NOT assumed continuous. The old model only ever moved `secIndex`
    // forward, and pass09 proved that deadlocks: a spawn or teleport into the
    // FINAL sector (the grid sits just behind the start line, and the capture
    // harness teleports the car for every shot) parks `secIndex` at
    // SECTORS−1 with no entry, `sec > secIndex` can then never fire again,
    // and all three cells hold a pending dash for the rest of the session —
    // which is exactly the "S1/S2/S3 still show em-dashes 3:36 into lap 1"
    // a presentation critic measured across every pass09 frame.
    //
    // Three discontinuities are therefore handled explicitly. Thresholds: a
    // real car covers < 0.1% of a 10 km lap in one frame even through a 1 s
    // hitch, so |Δprog| > 4% is a teleport, and Δprog < −90% is the start
    // line wrapping (0.99 → 0.01) on a lap clock the race system did not
    // reset — sector durations are differences of entry times, so the model
    // simply reopens on the running clock.
    const sec = Math.min(SECTORS - 1, (prog * SECTORS) | 0);
    const jump = this.prevProg >= 0 ? prog - this.prevProg : 0;
    this.prevProg = prog;
    if (timed) {
      if (jump < -0.9) {
        // Crossed the start line without a lap-clock reset (free roam, or a
        // race that counts the lap from the grid). Close out the sector we
        // finished, then arm sector 1 on the running clock.
        if (this.secHasEntry[this.secIndex]) this.commitSector(this.secIndex, lt);
        for (let i = 0; i < SECTORS; i++) {
          this.secTime[i] = 0;
          this.secEntry[i] = 0;
          this.secHasEntry[i] = 0;
          this.secVal[i].set(SEC_EMPTY);
          this.secCls[i].set('pend');
        }
        this.secEntry[0] = lt;
        this.secHasEntry[0] = 1;
        this.secIndex = 0;
      } else if (jump > 0.04 || jump < -0.04) {
        // Teleport. The sector we landed in was joined mid-way, so it cannot
        // be timed from here — adopt it with no entry (its split resumes at
        // the next boundary crossing) and keep any split that was genuinely
        // measured earlier in the lap on display.
        this.secIndex = sec;
        this.secHasEntry[sec] = 0;
        if (this.secTime[sec] <= 0) {
          this.secVal[sec].set(SEC_EMPTY);
          this.secCls[sec].set('pend');
        }
      } else if (sec > this.secIndex) {
        // Normal forward crossing(s). Sectors passed without an entry are
        // marked as having no data — never handed the cumulative lap clock —
        // but a split already committed this lap is not clobbered.
        for (let i = this.secIndex; i < sec; i++) {
          if (this.secHasEntry[i]) this.commitSector(i, lt);
          else if (this.secTime[i] <= 0) {
            this.secVal[i].set(SEC_EMPTY);
            this.secCls[i].set('skip');
          }
        }
        this.secEntry[sec] = lt;
        this.secHasEntry[sec] = 1;
        this.secIndex = sec;
      } else if (sec < this.secIndex) {
        // Continuous backward motion over a boundary (a spin, reversing).
        // The earlier entry still stands, so the running split resumes and
        // re-crossing forward recommits the sector including the time lost.
        this.secIndex = sec;
      }
    }

    if (slow) {
      const road = this.ctx.road;
      const len = road && road.length ? road.length : 0;
      this.mapRem.set(len > 0 ? fmtDistance((1 - prog) * len) : NO_DATA);

      const best = race.bestLapTime > 0 ? race.bestLapTime : this.ownBest;
      const last = race.lastLapTime > 0 ? race.lastLapTime : this.ownLast;
      // Until a lap is banked, BEST and LAST hold nothing — so the block is not
      // rendered at all. It used to be two rows of nine-glyph dash mask, which
      // was roughly 60% of the panel in every frame of the race.
      const pending = best <= 0 && last <= 0;
      if (pending !== this.rowsPending) {
        this.rowsPending = pending;
        this.tRows.set(pending ? 'pending' : '');
      }
      if (!pending) {
        this.tBest.set(fmtLap(best));
        this.tBestCls.set(best > 0 ? 'has' : '');
        this.tLast.set(fmtLap(last));
        this.tLastCls.set(last > 0 ? 'has' : '');
      }
      this.lapNo.set('LAP ' + race.lap + '/' + race.totalLaps);

      // live delta against the best lap's reference curve
      if (this.lapMeasured && this.hasBestRef && timed && prog > 0.002) {
        const f = prog * (REF_BUCKETS - 1);
        const i0 = Math.min(REF_BUCKETS - 2, f | 0);
        const ref = this.bestRef[i0] + (this.bestRef[i0 + 1] - this.bestRef[i0]) * (f - i0);
        const d = lt - ref;
        this.lastDelta = d;
        this.hasDelta = true;
        this.tDelta.set(fmtDelta(d));
        this.tDeltaCls.set(d > 0.02 ? 'on up' : d < -0.02 ? 'on dn' : 'on');
      } else if (!this.hasDelta) {
        this.tDeltaCls.set('');
      }

      // running sector — a difference of entry times, never a cumulative sum
      const cur = this.secIndex;
      if (this.secHasEntry[cur]) {
        const running = lt - this.secEntry[cur];
        const live = running > 0.05;
        this.secVal[cur].set(live ? fmtSector(running) : SEC_EMPTY);
        this.secCls[cur].set(live ? 'live' : 'pend');
      }
    }
  }

  /** Reset the per-lap sector model. Session bests survive; splits do not. */
  private beginLap(): void {
    this.secIndex = 0;
    for (let i = 0; i < SECTORS; i++) {
      this.secTime[i] = 0;
      this.secEntry[i] = 0;
      this.secHasEntry[i] = 0;
      this.secVal[i].set(SEC_EMPTY);
      this.secCls[i].set('pend');
    }
    this.secEntry[0] = 0;
    this.secHasEntry[0] = 1;
    // Whether this lap can be timed is decided on its first frame, once the
    // road projection has been read — see updateTiming. The previous-progress
    // sample is invalidated with it so a lap rollover is never misread as a
    // teleport by the discontinuity check.
    this.lapSeen = false;
    this.lapMeasured = false;
    this.prevProg = -1;
  }

  private commitSector(i: number, lapTime: number): void {
    const st = lapTime - this.secEntry[i];
    if (!(st > 0.05)) {
      this.secTime[i] = 0;
      this.secVal[i].set(SEC_EMPTY);
      this.secCls[i].set('skip');
      return;
    }
    this.secTime[i] = st;
    const prevBest = this.secBest[i];
    // Violet means "you beat your own session best". It needs something to
    // beat: the first recording of a sector is neutral data, not a record.
    const rec = prevBest > 0 && st < prevBest;
    if (prevBest <= 0 || st < prevBest) this.secBest[i] = st;
    this.secVal[i].set(fmtSector(st));
    this.secCls[i].set(rec ? 'rec' : prevBest > 0 ? 'loss' : '');
  }

  private closeLap(lapTime: number): void {
    // The final sector's split is committed whenever we actually saw it start —
    // that is what keeps `secBest` honest on a lap the HUD joined mid-circuit.
    // Banking the lap itself still requires a lap seen from its start.
    if (lapTime > 3 && this.secHasEntry[this.secIndex]) {
      this.commitSector(this.secIndex, lapTime);
    }
    if (lapTime > 3 && this.lapMeasured) {
      this.ownLast = lapTime;
      if (this.ownBest <= 0 || lapTime < this.ownBest) {
        this.ownBest = lapTime;
        // promote this lap's curve to the delta reference
        let running = 0;
        for (let i = 0; i < REF_BUCKETS; i++) {
          if (this.refSet[i]) running = this.curRef[i];
          this.bestRef[i] = running;
        }
        this.bestRef[REF_BUCKETS - 1] = lapTime;
        this.hasBestRef = true;
      }
    }
    this.refSet.fill(0);
    this.beginLap();
  }

  private resetForRestart(): void {
    this.prevLapTime = 0;
    this.prevTotalTime = 0;
    this.refSet.fill(0);
    this.hasDelta = false;
    this.tDeltaCls.set('');
    for (let i = 0; i < SECTORS; i++) this.secBest[i] = 0;
    this.beginLap();
    this.driftScore = 0;
    this.driftRun = 0;
    this.finishShown = false;
    this.finish.className = 'hd-finish';
    this.cdBeat = -1;
  }

  // ── notification feed ─────────────────────────────────────────────────

  private updateFeed(ctx: GameContext, race: RaceState): void {
    const evs = race.events;
    if (evs) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e || this.seen.has(e)) continue;
        this.seen.add(e);
        // one state, one presentation: the chip owns off-track
        if (isOffTrackEvent(e.text)) continue;
        this.spawnCard(ctx.time, e.text, e.sub, e.kind);
      }
    }
    const now = ctx.time;
    for (let i = 0; i < this.cards.length; i++) {
      const card = this.cards[i];
      if (card.stage === 3) continue;
      const age = now - card.born;
      if (card.stage === 0) {
        // Only from the frame AFTER the spawn: the initial offscreen state has
        // to be painted once, otherwise the transition is skipped entirely.
        if (age > 0) {
          card.el.classList.add('in');
          card.stage = 1;
        }
      } else if (card.stage === 1 && age > CARD_LIFE) {
        card.el.classList.remove('in');
        card.el.classList.add('out');
        card.stage = 2;
      } else if (card.stage === 2 && age > CARD_LIFE + CARD_FADE) {
        card.el.className = 'hd-panel hd-card';
        card.stage = 3;
      }
    }
  }

  private spawnCard(now: number, text: string, sub: string | undefined, kind: string): void {
    let card: Card | null = null;
    for (let i = 0; i < this.cards.length; i++) {
      if (this.cards[i].stage === 3) {
        card = this.cards[i];
        break;
      }
    }
    if (!card) {
      // recycle the oldest
      let oldest = this.cards[0];
      for (let i = 1; i < this.cards.length; i++) {
        if (this.cards[i].born < oldest.born) oldest = this.cards[i];
      }
      card = oldest;
    }
    card.title.set(text || '');
    card.sub.set(sub || '');
    card.born = now;
    card.stage = 0;
    card.el.className =
      'hd-panel hd-card live ' + (kind === 'good' || kind === 'bad' ? kind : 'info');
    // column-reverse: appending puts the newest card at the top of the stack
    this.feed.appendChild(card.el);
  }

  // ── position + standings ──────────────────────────────────────────────

  private updatePosition(race: RaceState, speed: number): void {
    this.posVal.set('' + Math.max(1, race.position | 0));
    this.posOf.set('/' + Math.max(1, race.racerCount | 0));

    const st = race.standings;
    if (!st || st.length < 2) {
      if (this.standings.className !== 'hd-standings hide') {
        this.standings.className = 'hd-standings hide';
      }
      return;
    }
    if (this.standings.className !== 'hd-standings') this.standings.className = 'hd-standings';

    // insertion sort of indices by race position — reuses one array, n <= ~16
    const order = this.order;
    order.length = 0;
    for (let i = 0; i < st.length; i++) order.push(i);
    for (let i = 1; i < order.length; i++) {
      const v = order[i];
      const pv = st[v].position;
      let j = i - 1;
      while (j >= 0 && st[order[j]].position > pv) {
        order[j + 1] = order[j];
        j--;
      }
      order[j + 1] = v;
    }

    let me = 0;
    for (let i = 0; i < order.length; i++) {
      if (st[order[i]].isPlayer) {
        me = i;
        break;
      }
    }
    const n = order.length;

    // ── window the board: the race LEADERS plus the player's own battle.
    //    Showing P4..P8 and never P1..P3 means the player can never see who is
    //    winning, which is the one thing a classification exists to tell them.
    const pick = this.pick;
    pick.length = 0;
    const lead = Math.min(LEAD_ROWS, n);
    let lo = me - 1;
    let hi = me + 1;
    if (lo < 0) {
      hi -= lo;
      lo = 0;
    }
    if (hi > n - 1) {
      lo -= hi - (n - 1);
      hi = n - 1;
      if (lo < 0) lo = 0;
    }
    if (lo <= lead) {
      // the player's battle touches the leaders — one contiguous block
      for (let i = 0; i < n && pick.length < STANDING_ROWS; i++) pick.push(i);
    } else {
      for (let i = 0; i < lead; i++) pick.push(i);
      pick.push(-1); // ellipsis
      for (let i = lo; i <= hi && pick.length < STANDING_ROWS; i++) pick.push(i);
    }

    // Gap is distance-along-spline converted with a reference speed. It is an
    // estimate (the true gap needs per-racer split history from Race) but it is
    // stable and correct in sign, which is what the driver reads. POSITIVE
    // means AHEAD OF THE PLAYER — the timing-screen convention. The previous
    // build negated it, so every car in front of a last-placed player was
    // printed with a minus sign, which reads as "behind you".
    const ref = Math.max(speed, 22);
    const myProg = st[order[me]].progress;

    for (let r = 0; r < STANDING_ROWS; r++) {
      if (r >= pick.length) {
        this.stRow[r].set('');
        continue;
      }
      const sel = pick[r];
      if (sel < 0) {
        // An EXPLICIT elision glyph. This used to be a bare 1px rule, which an
        // audit read as "a list that failed to populate" rather than as a
        // deliberate top-three / local-battle split. The reason it was a rule in
        // the first place — a dot ellipsis read as dead pixels — was a
        // consequence of the 10px type; the row body is 20px now.
        this.stIdx[r].set('');
        this.stName[r].set('•••');
        this.stGap[r].set('');
        this.stRow[r].set('live sep');
        continue;
      }
      const p = st[order[sel]];
      const isMe = p.isPlayer;
      const gap = (p.progress - myProg) / ref;
      this.stIdx[r].set('' + p.position);
      this.stName[r].set(isMe ? 'You' : p.name || NO_DATA);
      this.stGap[r].set(isMe ? NO_DATA : fmtGap(gap));
      // THREE tiers, and the leader is never the dimmest row on the board. The
      // previous build receded every row more than one place from the player to
      // 0.62 opacity — which is P1, P2 and P3 — while leaving the car in seventh
      // at full ink, so the driver in seventh visually outranked the race leader.
      // Now: leaders and distant cars sit at --dim, the ONE car immediately
      // ahead is lifted to full ink because it is the only one the player can
      // act on, and the player's own row keeps the accent. No second accent hue:
      // cyan means "you" everywhere else and cannot also mean "them".
      const next = !isMe && sel === me - 1 ? ' next' : '';
      this.stRow[r].set((isMe ? 'live me' : gap > 0 ? 'live ahead' : 'live behind') + next);
    }
  }

  // ── off-track, wrong way, checkpoint ──────────────────────────────────

  private updateCheckpoint(ctx: GameContext): void {
    const road = ctx.road;
    const cps = road?.checkpoints;
    if (!road || !cps || !cps.length || !ctx.physics) return;
    if (this.roadExt.project) this.roadExt.project(ctx.physics.position.x, ctx.physics.position.z, _proj);
    else _proj.s = road.projectPoint(ctx.physics.position.x, ctx.physics.position.z).s;
    const scale = this.cpScale;
    let next = 0;
    for (let i = 0; i < cps.length; i++) {
      if (cps[i] * scale > _proj.s) {
        next = i;
        break;
      }
    }
    if (next !== this.nextCp) {
      this.nextCp = next;
      road.sampleAt(cps[next] * scale, _rs2);
      this.nextCpX = this.mx(_rs2.position.x);
      this.nextCpY = this.my(_rs2.position.z);
      const tx = _rs2.tangent.x;
      const tz = _rs2.tangent.z;
      const len = Math.hypot(tx, tz) || 1;
      this.nextCpNX = -tz / len;
      this.nextCpNY = tx / len;
    }
  }

  private updateWarnings(
    dt: number,
    ctx: GameContext,
    t: VehicleTelemetry,
    slow: boolean,
  ): void {
    // off-track from the tyre contact surfaces — free, and physically true
    let off = 0;
    const w = t.wheels;
    if (w && w.length) {
      let n = 0;
      for (let i = 0; i < w.length; i++) {
        if (!w[i].grounded) continue;
        n++;
        if (w[i].surface !== SurfaceType.Asphalt && w[i].surface !== SurfaceType.Kerb) off++;
      }
      off = n ? off / n : 0;
    }
    if (t.speedAbs < 2) off = 0;
    this.offAmount = damp(this.offAmount, off, 6, dt);
    const vig = Math.round(this.offAmount * 20) / 20;
    if (vig !== this.lastVig) {
      this.lastVig = vig;
      this.vig.style.opacity = '' + vig * 0.9;
    }
    if (slow) {
      const chip = this.offAmount > 0.55;
      if (chip !== this.chipOn) {
        this.chipOn = chip;
        this.offChip.className = chip ? 'hd-panel hd-chip on' : 'hd-panel hd-chip';
        this.syncBottomGroup();
      }
    }

    // wrong way: player forward vs. road tangent, with a hold so a spin does
    // not strobe the warning
    if (slow) {
      const road = ctx.road;
      const p = ctx.physics;
      let bad = false;
      if (road && p && road.length) {
        if (this.roadExt.project) this.roadExt.project(p.position.x, p.position.z, _proj);
        else _proj.s = road.projectPoint(p.position.x, p.position.z).s;
        road.sampleAt(_proj.s, _rs2);
        _fwd.set(0, 0, 1).applyQuaternion(p.quaternion);
        const d = _fwd.x * _rs2.tangent.x + _fwd.z * _rs2.tangent.z;
        bad = d < -0.35 && t.speedAbs > 3.5;
      }
      this.wrongTime = bad ? this.wrongTime + 0.1 : 0;
    }
    const on = this.wrongTime > 0.45;
    if (on !== this.wrongOn) {
      this.wrongOn = on;
      this.wrong.className = on ? 'hd-wrong on' : 'hd-wrong';
    }
  }

  /**
   * The off-track chip and the drift card are two states of one bottom-centre
   * group. When both are live the chip welds onto the card's top edge so the
   * group has a single silhouette instead of reading as two floating chips.
   * One className write, only on a transition.
   */
  private syncBottomGroup(): void {
    const stack = this.chipOn && this.driftOn;
    if (stack === this.stacked) return;
    this.stacked = stack;
    this.bottomC.className = stack ? 'hd-bc stack' : 'hd-bc';
  }

  // ── drift ─────────────────────────────────────────────────────────────

  private updateDrift(dt: number, t: VehicleTelemetry, mid: boolean): void {
    const ang = Math.abs(t.driftAngle);
    const sliding = ang > 0.13 && t.speedAbs > 7 && !t.airborne;
    if (sliding) {
      this.driftIdle = 0;
      this.driftRun += dt;
      const mult = clamp(1 + this.driftRun * 0.5, 1, 5);
      this.driftScore += dt * t.speedAbs * ang * 9 * mult;
    } else {
      this.driftIdle += dt;
      if (this.driftIdle > 0.7) this.driftRun = 0;
    }
    const show = sliding || this.driftIdle < 1.4;
    if (show !== this.driftOn) {
      this.driftOn = show;
      this.drift.className = show ? 'hd-panel hd-drift on' : 'hd-panel hd-drift';
      this.syncBottomGroup();
    }
    if (!show) {
      if (this.driftScore > 0 && this.driftIdle > 1.6) this.driftScore = 0;
      return;
    }

    // THE BAR IS THE COMBO, not the slip angle.
    //
    // It used to track `ang / 0.75` and collapse to zero the instant `sliding`
    // went false — which includes every airborne moment. That is how a frame was
    // captured with a drift score of 237 sitting above a bar reading 0%, i.e. a
    // control that appeared never to change state. `driftRun` is the quantity the
    // score is actually integrating against, it survives a brief airborne
    // moment, and it fills over exactly the 8 s that takes the multiplier beside
    // it from x1.0 to its x5.0 ceiling — so the bar and the multiplier are two
    // readings of one thing instead of two unrelated encodings.
    const target = clamp(this.driftRun / DRIFT_COMBO_FULL, 0, 1);
    this.driftMeter = damp(this.driftMeter, target, 7, dt);
    const q = Math.round(this.driftMeter * 40) / 40;
    if (q !== this.lastMeter) {
      this.lastMeter = q;
      this.driftFill.style.transform = 'scaleX(' + q + ')';
    }
    if (mid) {
      this.driftAng.set(Math.round(ang * DEG) + '°');
      this.driftMult.set('x' + clamp(1 + this.driftRun * 0.5, 1, 5).toFixed(1));
      this.driftScoreCell.set(fmtScore(this.driftScore));
    }
  }

  // ── countdown ─────────────────────────────────────────────────────────

  private updateCountdown(race: RaceState): void {
    if (race.phase === 'countdown') {
      const beat = Math.max(1, Math.ceil(race.countdown));
      if (beat !== this.cdBeat) {
        this.cdBeat = beat;
        this.punch('' + beat, false);
      }
    } else if (this.cdBeat > 0) {
      this.cdBeat = 0;
      this.punch('GO', true);
    } else if (this.cdBeat < 0) {
      this.cdBeat = 0;
    }
  }

  private punch(text: string, go: boolean): void {
    this.countN.textContent = text;
    this.cdFlip = !this.cdFlip;
    this.countN.className =
      'n hd-num ' + (go ? 'go ' : '') + (this.cdFlip ? 'beatA' : 'beatB');
  }

  // ── finish ────────────────────────────────────────────────────────────

  private updateFinish(race: RaceState): void {
    if (race.phase !== 'finished') {
      if (this.finishShown) {
        this.finishShown = false;
        this.finish.className = 'hd-finish';
      }
      return;
    }
    if (this.finishShown) return;
    this.finishShown = true;

    this.finPos.set('P' + Math.max(1, race.position | 0));
    this.finOf.set('/ ' + Math.max(1, race.racerCount | 0));
    this.finTime.set(fmtLap(race.totalTime));
    this.finBest.set(fmtLap(race.bestLapTime > 0 ? race.bestLapTime : this.ownBest));

    const st = race.standings;
    const n = st ? Math.min(FINISH_ROWS, st.length) : 0;
    const leader = n ? st[0].progress : 0;
    for (let i = 0; i < FINISH_ROWS; i++) {
      if (i >= n) {
        this.finRow[i].set('');
        continue;
      }
      const p = st[i];
      this.finIdx[i].set(p.position + '.');
      this.finName[i].set(p.isPlayer ? 'You' : p.name || NO_DATA);
      // classification convention: everyone is a POSITIVE gap behind the leader
      this.finGap[i].set(i === 0 ? 'Leader' : fmtGap((leader - p.progress) / GAP_REF_SPEED));
      this.finRow[i].set(p.isPlayer ? 'live me' : 'live');
    }
    this.finish.className = 'hd-finish on';
  }

  // ────────────────────────────────────────────────────── lifecycle

  /** IHUD contract. Hidden ↔ whatever visible mode was last in force. */
  setVisible(v: boolean): void {
    this.setMode(v ? this.lastShownMode : HudMode.Hidden);
  }

  dispose(): void {
    this.closeSettings();
    for (let i = 0; i < this.cleanup.length; i++) this.cleanup[i]();
    this.cleanup.length = 0;
    for (const code in this.keyDown) if (this.keyDown[code]) this.sendKey(code, '', false);
    this.mapPath = null;
    this.mapPts = null;
    this.element.remove();
  }
}
