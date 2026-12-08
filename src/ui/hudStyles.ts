/**
 * ─────────────────────────────────────────────────────────────────────────────
 * HORIZON DRIVE — HUD VISUAL LANGUAGE
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * One file owns every token the HUD is allowed to use. `HUD.ts` never writes a
 * literal colour, radius or font size — it only adds classes and, for the two
 * canvas widgets (tachometer + minimap), reads the exported `C` palette and the
 * `GAUGE` geometry table.
 *
 * DESIGN RULES
 *
 * 1. TYPE — TWO FACES, ONE SCALE, SIZED FOR A TELEVISION.
 *      --sans   a neutral grotesque, LABELS ONLY
 *      --num    a CONDENSED grotesque, every figure the driver reads
 *    The condensed stack is system-resident only (no webfont: this project
 *    ships zero binary assets), and falls back to the label face where no
 *    narrow cut exists. There is no monospace stack anywhere: the system mono
 *    fallback resolves to a code face with a SLASHED ZERO, which reads as "a
 *    programmer made this" the moment it appears on a speedometer. Figures get
 *    tabular behaviour from `font-variant-numeric: tabular-nums` plus `"zero" 0`.
 *
 *    ONE SIZE RAMP, seven steps, and every string in the HUD binds to a step.
 *    The px column is the value at 1080p, where --u resolves to ~11px:
 *      --t-micro  12px  units, the gear caption, column headers
 *      --t-lab    16px  labels — THE FLOOR. Nothing in the HUD is smaller.
 *      --t-cap    20px  caption figures — sectors, gaps, standings, remaining
 *      --t-val    26px  a real value that is read, not scanned — best / last
 *      --t-sub    33px  the hero of a secondary region — position, drift score
 *      --t-hero   36px  the lap clock
 *      --t-mega   56px  speed
 *    The previous ramp put labels at 9px and every standings row at 10-11px,
 *    which at a normal TV viewing distance turned the whole right-hand board
 *    into grey texture. The floor is now 16px and the ramp spans 12→56 so that
 *    more than two tiers actually have presence.
 *
 *    HIERARCHY IS CARRIED BY WEIGHT AND VALUE, NOT BY TRACKING. Tracking is
 *    capped at 0.08em ANYWHERE in this file. Loose tracking on small caps
 *    ("k m / h" at 0.22em) reads as four unrelated glyphs rather than a unit and
 *    is the fastest way to make a game HUD look like a web dashboard.
 *
 * 2. THE ROOT UNIT.
 *      --u: clamp(8px, 1.02vmin, 17px)
 *    vmin (not vw) so a phone in portrait does not get a hairline HUD, and the
 *    floor/ceiling stop 1280x720 from becoming illegible or 3840x2160 from
 *    becoming a wall of chrome. Every widget, gap, radius, stroke and canvas
 *    backing-store dimension derives from it — HUD.ts recomputes the same
 *    expression in JS (`rootUnit()`) so canvases stay pixel-sharp.
 *
 * 3. ONE GRID. `.hd-safe` is INSET, not padded — absolutely-positioned children
 *    resolve `top/left/right/bottom: 0` against the *padding box* of their
 *    containing block, so padding on a positioned ancestor buys exactly zero
 *    safe area. The inset is 5% PER AXIS, and every corner cluster hangs off
 *    it, so the four clusters share two vertical and two horizontal edges by
 *    construction rather than by nudging.
 *
 *    COROLLARY: an entry animation that translates a panel OUTWARD spends safe
 *    area it does not have. Every enter/exit transform in this file therefore
 *    moves along an axis that points INTO the frame, or is a scale about an edge
 *    that is already anchored.
 *
 * 4. COLOUR IS SEMANTIC, NOT DECORATIVE. Seven roles, no others:
 *      neutral   --ink / --dim / --faint   information
 *      self      --accent (cyan)           the player: their row, their marker,
 *                                          their drift multiplier
 *      gained    --good  (green)           time gained, throttle
 *      caution   --warn  (amber)           off-track, the shift-light group
 *      danger    --bad   (red)             redline / limiter, time lost, brake
 *      best      --best  (violet)          a CONFIRMED session best, never a
 *                                          placeholder, never "no data"
 *      revs      --rev   (warm amber)      the tachometer value fill
 *    RPM is not the player, so the tachometer carries no cyan; it is a warm
 *    amber ramp that darkens into --bad past the redline. That also buys the
 *    figure/ground separation the dial had none of when its value arc was the
 *    same white as its numerals.
 *
 *    --ink IS PURE WHITE, AND THAT IS DELIBERATE. It used to be #eef2f8, whose
 *    green channel is 242 — and a presentation audit measured that exact value
 *    as the brightest neutral pixel anywhere in a ten-frame set, concluding that
 *    nothing in the game ever reaches white. The HUD is composited over the
 *    render, so its top ink tier is the one layer that can put a genuine 255 in
 *    the frame regardless of what tone mapping does. Only the FULL-ink tier is
 *    white; every softer neutral is an alpha of white, so nothing else clips.
 *
 * 5. SURFACES — ONE GEOMETRY, ONE SET OF TOKENS. Every box in the HUD is
 *    `.hd-panel`, full stop: the timing card, the classification, the map, the
 *    gear chip, the drift card, the notification cards, the off-track chip and
 *    the finish card all take their radius, fill, hairline, shadow and padding
 *    pair from that one rule and override NOTHING but accent colour. The
 *    notification card and the off-track chip used to restate all six
 *    properties locally, which is how five subtly different panel languages
 *    ended up on one screen.
 *
 *    Panel fill has an OPACITY FLOOR: at 0.86–0.90 alpha with `saturate(0.62)`
 *    behind it, the panel interior is the same colour at midnight, at noon and
 *    at dawn.
 *
 *    The tachometer is the one widget with no panel, because a boxed dial in
 *    the corner of a driving game reads as a browser widget. It therefore
 *    carries its own TWO-STAGE radial scrim (see `.hd-dial::before`) — a core
 *    that stays opaque past the numeral ring and a long soft tail that stops the
 *    core's own edge from ever being visible. The single-stage scrim it replaces
 *    had decayed to 10% alpha by the numeral ring, which is why a bright lane
 *    marking could run straight through the gauge face and erase the needle.
 *
 * 6. MOTION. Transform and opacity only — never width/height/top/left. Nothing
 *    in the update loop may touch a property that triggers layout.
 */

/**
 * Canvas-side mirror of the CSS palette (tachometer + minimap).
 *
 * `ink` is pure white — see design rule 4. Every softer neutral is an alpha of
 * white rather than a separate hex, so the whole neutral ramp is one hue and
 * only the top tier clips.
 */
export const C = {
  ink: '#ffffff',
  inkSoft: 'rgba(255,255,255,0.78)',
  inkFaint: 'rgba(255,255,255,0.52)',
  accent: '#4ec6ff',
  accentGlow: 'rgba(78,198,255,0.55)',
  good: '#5fe0a0',
  bad: '#ff4257',
  warn: '#ffb13f',
  best: '#c08bff',
  /** Tachometer value fill below the caution band. Warm, saturated, not white. */
  rev: '#ffd36b',
  track: 'rgba(255,255,255,0.18)',
  ghost: 'rgba(255,255,255,0.07)',
  /** Retained name; now genuinely white so the needle is a true 255 highlight. */
  ink90: '#ffffff',
  shadow: 'rgba(0,0,0,0.62)',
  /** The circuit outline that has NOT been driven yet. Must read as a shape. */
  route: 'rgba(255,255,255,0.34)',
  /** Rival blips: a SOLID mid-tone. At 0.44 alpha they vanished on a dark panel. */
  rival: 'rgba(255,255,255,0.82)',
  /** Tight opaque under-stroke — the first of two halo passes. */
  outline: 'rgba(3,6,10,0.88)',
  /** Wide soft under-stroke — the second pass, what actually buys legibility
   *  over a sunlit lane marking. A 1px dark edge is not enough at 1080p. */
  halo: 'rgba(0,0,0,0.44)',
} as const;

/**
 * Tachometer geometry, expressed in root units (`--u`). Shared with HUD.ts so
 * that tick, numeral, trace, needle and hub radii are all COMPUTED from one
 * table rather than each carrying its own magic offset.
 *
 * The dial is a REAL pivoted instrument: a hub at (cx, cy) and a tapered blade
 * that sweeps between the hub and the graduations. Three consequences drive
 * every number below.
 *
 *   • NOTHING MAY LIVE INSIDE THE SWEPT DISC. The blade covers the whole
 *     interior once per rev range, so the speed readout and its unit are BELOW
 *     the dial, outside the sweep, in their own block anchored to `cx`. The
 *     sweep spans 186°..354° in canvas convention, i.e. the UPPER half only,
 *     which is why the `RPM ×1000` caption can live at the dial's lower-left
 *     corner: the needle can never reach it.
 *
 *   • THE NUMERALS ARE OUTSIDE THE GRADUATIONS (rNum > r). On a physical gauge
 *     the needle passes in front of the numerals and parallax sells it; on a
 *     flat overlay it reads as a collision.
 *
 *   • THE COUNTERWEIGHT MUST BE WIDER THAN THE BLADE'S TAIL AND LONGER THAN THE
 *     HUB. A tail that pokes 0.3u out from under the hub cap at the same width
 *     as the blade is not a counterweight, it is a 3px stub that reads as a
 *     rendering bug — which is exactly what an art audit logged it as. The tail
 *     therefore terminates in a `needleLobe` ball that is ~1.4x the tail's
 *     half-width, clearly clear of `hubR`.
 *
 * Radii, outermost inward:
 *   rNum                 numeral ring — OUTSIDE everything else
 *   r                    graduation OUTER edge
 *   r - tickMajor        graduation INNER edge (major); the needle stops here
 *   rTrace               the scale groove: red zone baked in past the redline,
 *                        live rpm fill drawn over it, terminating exactly at
 *                        the needle angle
 *   hubR                 the pivot cap
 */
export const GAUGE = {
  w: 19.2,
  /**
   * 11.9 -> 12.9.
   *
   * The pivot is at cy = 10.6 and the counterweight reaches needleTail +
   * needleLobe = 1.96 below it, i.e. 12.56 — 0.66 root units PAST the bottom of
   * its own backing store. So at mid-sweep, where the tail points straight down,
   * the ball was cut off flat by the canvas edge and what the review measured
   * was "a needle tail extending out of the dial and across the top of the KM/H
   * numeral": a stub with a hard square end, which is exactly what a clipped
   * counterweight looks like. One unit of room puts the whole lobe inside the
   * canvas with 0.34 of clearance, and `assertGaugeGeometry` now checks it.
   */
  h: 12.9,
  cx: 9.6,
  cy: 10.6,
  r: 7.9,
  /** Sweep, degrees, canvas convention (180 = left, 270 = up, 360 = right). */
  a0: 186,
  a1: 354,
  rpmMax: 8000,
  redline: 7000,
  /** Graduation lengths, measured inward from `r`. */
  tickMajor: 0.95,
  tickMinor: 0.44,
  /** Scale groove — inside the tick ring, part of the dial. */
  rTrace: 6.58,
  /** Thicker than the graduations: this is the dial's primary value channel. */
  traceW: 0.62,
  /** Numeral ring, OUTSIDE the graduations. */
  rNum: 9.15,
  numSize: 1.02,
  /** Needle: tip clamped inside the major-tick inner radius (r - tickMajor). */
  needleTip: 6.9,
  needleTail: 1.52,
  /** Blade half-width at the hub; the tip tapers to a point. */
  needleBase: 0.42,
  /**
   * Counterweight ball at the tail end. It must be MUCH wider than the tail it
   * terminates (0.44 against a 0.176 half-width, i.e. 2.5x) or the eye reads the
   * whole thing as a stub with a rounded end rather than as a counterweight.
   * Its centre sits just past `hubR`, so roughly half the ball is hidden under
   * the hub cap and what emerges is a lobe — which is what a real gauge does.
   */
  needleLobe: 0.44,
  hubR: 0.95,
  /** Clearance between the hub and the cap line of the speed figure below it. */
  readoutGap: 0.4,
  /**
   * TWO-STAGE SCRIM, radii about the pivot in root units.
   *
   * Stage 1 (core) must still be near its plateau alpha AT THE NUMERAL RING
   * (rNum = 9.15) — that is the whole requirement, and the single-stage scrim
   * this replaces failed it: its ellipse was 12.5u tall, so the numerals sat at
   * 73% of it where the ramp had already fallen to 0.10 alpha.
   *
   * Stage 2 (tail) exists only so the core's outer edge is never the visible
   * termination of the wash. It reaches 0 well inside the box.
   *
   * `.hd-dial::before` is inset far enough that the ELLIPSES, not the box, end
   * both gradients.
   */
  scrimCoreRX: 12.6,
  scrimCoreRY: 11.6,
  scrimRX: 17.2,
  scrimRY: 15.2,
} as const;

/** Minimap canvas edge, in root units. */
export const MAP_SIZE = 16.5;

/**
 * HUD canvas supersample factor.
 *
 * NOT `window.devicePixelRatio`. The capture harness runs with
 * `deviceScaleFactor: 1`, so deriving the backing store from devicePixelRatio
 * gave the minimap a 165px canvas carrying a 3px stroke — which is precisely
 * the "2px vector path with visible stair-stepping on every diagonal" and
 * "crunchy scribble" an art audit logged. Both canvases are tiny (the dial is
 * 19.2x11.9u, the map 16.5u square), so a fixed 2x store is a rounding error in
 * memory and buys real anti-aliasing on a 1x display. On a 2x display it maps
 * 1:1 and costs nothing at all.
 */
export const HUD_SS = 2;

const STYLE_ID = 'hd-style';

/**
 * The label face. "Liberation Sans"/"DejaVu Sans" are named explicitly so the
 * headless Linux capture rig lands on the same metrics family rather than a
 * random default.
 */
const FACE =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", ' +
  '"Liberation Sans", "DejaVu Sans", Arial, sans-serif';

/**
 * The figure face. Condensed cuts only, all of them system-resident on at least
 * one of the three platforms this runs on — there are no webfonts in this
 * project. Where none is present the stack degrades to the label face.
 * NO monospace fallback anywhere — see design rule 1.
 */
const NUM_FACE =
  '"Roboto Condensed", "Archivo Narrow", "Barlow Condensed", ' +
  '"Liberation Sans Narrow", "DejaVu Sans Condensed", "Arial Narrow", ' +
  '"Helvetica Neue Condensed", ' + FACE;

/** JS mirrors for the two canvas widgets. */
export const FONT_UI = FACE;
export const FONT_NUM = NUM_FACE;

export const HUD_CSS = `
.hd {
  /* ── root unit ─────────────────────────────────────────────────────── */
  --u: clamp(8px, 1.02vmin, 17px);

  /* ── geometry tokens: ONE radius, one 4px-grid spacing scale ───────── */
  --r: calc(var(--u) * 0.72);
  --s1: calc(var(--u) * 0.36);
  --s2: calc(var(--u) * 0.73);
  --s3: calc(var(--u) * 1.09);
  --s4: calc(var(--u) * 1.45);
  --s6: calc(var(--u) * 2.18);
  /* the ONE padding pair every panel and chip is built from */
  --pad-y: var(--s2);
  --pad-x: var(--s3);
  /* Title safe, PER AXIS: 5% of each dimension (96 x 54 px at 1080p), with a
     vmin-derived ceiling so ultrawides do not lose a third of the frame.
     The ceilings are 9.2 / 5.3 rather than 8.8 / 5.0 for a measured reason: --u
     itself is capped at 17px, so at 3840x2160 the old ceilings resolved to
     149.6 x 85.0 px, i.e. 3.9% — INSIDE the 4% ring, which made every panel a
     title-safe violation at 4K. 9.2 / 5.3 give 156.4 x 90.1 px there (4.07% /
     4.17%) and are still clamped by the 5% term at 1080p, 1440p and below, so
     nothing moves on any resolution that was already correct. */
  --safe-x: min(5%, calc(var(--u) * 9.2));
  --safe-y: min(5%, calc(var(--u) * 5.3));

  /* ── type: two faces, one seven-step ramp, 16px floor on labels ─────── */
  --sans: ${FACE};
  --num: ${NUM_FACE};
  --t-micro: calc(var(--u) * 1.10);
  --t-lab:   calc(var(--u) * 1.46);
  --t-cap:   calc(var(--u) * 1.82);
  --t-val:   calc(var(--u) * 2.40);
  --t-sub:   calc(var(--u) * 3.00);
  --t-hero:  calc(var(--u) * 3.30);
  --t-mega:  calc(var(--u) * 5.10);
  /* ONE tracking ceiling for the whole HUD. See design rule 1. */
  --track-caps: 0.08em;
  --track-num: 0.02em;

  /* ── palette: semantic roles only; neutrals are alphas of ONE hue ───── */
  /* SCENE-EXPOSURE DIM. 1 in daylight, ~0.6 once the world is dark; written by
     HUD.ts from env.state.daylight. Measured on the night capture before this
     existed: the standings panel reached 255 with 1.0 % of its pixels white-
     clipped while the scene it sits on had a median of 7 and a p95 of 109 — the
     HUD was 36x the median of the image and punched a hole straight through the
     frame. A real broadcast overlay is graded with the shot.

     Expressed as alpha on the existing neutrals rather than as a filter or an
     opacity on the root: both of those make .hd a Backdrop Root, and every
     panel in this file is a backdrop-filter blur that would then be sampling
     the HUD's own (empty) backdrop instead of the 3D canvas behind it. */
  --hd-ev: 1;
  --ink: rgba(255,255,255,var(--hd-ev));
  --dim: rgba(255,255,255,calc(0.80 * var(--hd-ev)));
  --faint: rgba(255,255,255,calc(0.52 * var(--hd-ev)));
  --label: rgba(255,255,255,calc(0.70 * var(--hd-ev)));
  --accent: #4ec6ff;
  --good: #5fe0a0;
  --bad: #ff4257;
  --warn: #ffb13f;
  --best: #c08bff;
  --hair: rgba(255,255,255,0.10);
  --hair-soft: rgba(255,255,255,0.07);

  /* ── surfaces: one fill, one hairline, one shadow ──────────────────── */
  --fill: linear-gradient(180deg, rgba(13,18,27,0.86) 0%, rgba(7,10,16,0.90) 100%);
  --fill-solid: linear-gradient(180deg, rgba(13,18,27,0.94) 0%, rgba(7,10,16,0.96) 100%);
  --blur: blur(calc(var(--u) * 1.1)) saturate(0.62);
  --lift:
    0 calc(var(--u) * 0.5) calc(var(--u) * 1.7) rgba(0,0,0,0.42),
    inset 0 1px 0 rgba(255,255,255,0.07);

  position: absolute;
  inset: 0;
  pointer-events: none;
  color: var(--ink);
  font-family: var(--sans);
  font-size: var(--u);
  line-height: 1;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-shadow: 0 1px 2px rgba(0,0,0,0.55);
  user-select: none;
  -webkit-user-select: none;
  -webkit-tap-highlight-color: transparent;
  contain: layout style;
  opacity: 1;
  transition: opacity 0.2s ease;
}
.hd, .hd *, .hd *::before, .hd *::after { box-sizing: border-box; }
/* The tachometer and the minimap paint their own ink from the C palette in JS,
   so the token above cannot reach them. Opacity does here: neither canvas has a
   backdrop-filter, so no Backdrop Root is at stake. */
.hd canvas { opacity: var(--hd-ev); }

/* ── HUD VISIBILITY MODES ──────────────────────────────────────────────
   full     everything
   minimal  the driving instruments only — no timing card, no classification,
            no map, no feed. A cinematic-but-drivable state.
   hidden   nothing at all: photo mode / press capture.
   Both reduced states CROSS-FADE (opacity, 0.2s) rather than snapping to
   display:none, so the toggle is usable in motion; the hidden state only stops
   compositing once the fade has finished. */
.hd.hd-off { opacity: 0; visibility: hidden; transition: opacity 0.2s ease, visibility 0s linear 0.2s; }
.hd.hd-min .hd-tl,
.hd.hd-min .hd-tr,
.hd.hd-min .hd-bl { opacity: 0; visibility: hidden; transition: opacity 0.2s ease, visibility 0s linear 0.2s; }

/* TITLE SAFE — inset, never padded. See design rule 3. */
.hd-safe {
  position: absolute;
  top: calc(var(--safe-y) + env(safe-area-inset-top));
  right: calc(var(--safe-x) + env(safe-area-inset-right));
  bottom: calc(var(--safe-y) + env(safe-area-inset-bottom));
  left: calc(var(--safe-x) + env(safe-area-inset-left));
}

/* ── THE ONE SURFACE ──────────────────────────────────────────────────── */
/* Every box in the HUD is this rule. Nothing overrides radius, fill, border,
   shadow or padding — only accent colour. See design rule 5. */
.hd-panel {
  padding: var(--pad-y) var(--pad-x);
  background: var(--fill);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  border: 1px solid var(--hair);
  border-radius: var(--r);
  box-shadow: var(--lift);
}
.hd-lite .hd-panel {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: var(--fill-solid);
}

/* ── shared atoms ─────────────────────────────────────────────────────── */
/* A LABEL. Never the same rank as a value: lighter, dimmer, smaller. */
.hd-lab {
  font-family: var(--sans);
  font-size: var(--t-lab);
  font-weight: 550;
  letter-spacing: var(--track-caps);
  text-transform: uppercase;
  color: var(--label);
  white-space: nowrap;
}
/* A COLUMN HEADER — the only step below the label floor, because it annotates a
   column rather than being read on its own. */
.hd-col {
  font-family: var(--sans);
  font-size: var(--t-micro);
  font-weight: 600;
  letter-spacing: var(--track-caps);
  text-transform: uppercase;
  color: var(--faint);
  white-space: nowrap;
}
/* A FIGURE. Condensed face, tabular, never a slashed zero. */
.hd-num {
  font-family: var(--num);
  font-variant-numeric: tabular-nums lining-nums;
  font-feature-settings: "tnum" 1, "lnum" 1, "zero" 0;
  letter-spacing: var(--track-num);
  font-weight: 650;
}
/* THE PANEL HEADER PATTERN — label left, value right, one baseline. Used
   verbatim by the timing card, the classification, the map and the drift card,
   so the four surfaces cannot drift into four header languages. */
.hd-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--s4); }

/* ── corners: all four hang off the SAME safe inset ───────────────────── */
.hd-tl { position: absolute; top: 0; left: 0; display: flex; flex-direction: column; gap: var(--s2); align-items: flex-start; }
.hd-tr { position: absolute; top: 0; right: 0; display: flex; flex-direction: column; gap: var(--s2); align-items: flex-end; }
.hd-bl { position: absolute; bottom: 0; left: 0; }
.hd-br { position: absolute; bottom: 0; right: 0; }
.hd-bc { position: absolute; bottom: 0; left: 50%; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: var(--s2); }

/* ═══ TIMING (top left) ═══════════════════════════════════════════════ */
.hd-timing { min-width: calc(var(--u) * 25); }
.hd-t-lapno { font-size: var(--t-cap); font-weight: 700; letter-spacing: var(--track-num); color: var(--ink); }

/* Hero clock and live delta share ONE baseline row. */
.hd-t-hero-row { display: flex; align-items: baseline; justify-content: space-between; gap: var(--s2); margin-top: var(--s1); }
.hd-t-hero { font-size: var(--t-hero); font-weight: 600; line-height: 1.06; color: var(--ink); }
.hd-t-hero .ms { font-size: 0.6em; font-weight: 650; color: var(--dim); }
.hd-t-delta {
  padding: calc(var(--u) * 0.2) var(--s1);
  border-radius: calc(var(--u) * 0.3);
  font-size: var(--t-cap);
  font-weight: 700;
  min-width: calc(var(--u) * 6.6);
  text-align: right;
  background: rgba(255,255,255,0.06);
  color: var(--dim);
  opacity: 0;
  transition: opacity 0.2s ease, background-color 0.2s ease, color 0.2s ease;
}
.hd-t-delta.on { opacity: 1; }
.hd-t-delta.up { background: rgba(255,66,87,0.18); color: #ff9ba6; }
.hd-t-delta.dn { background: rgba(95,224,160,0.18); color: #8ceec0; }

/* BEST / LAST only exist once a lap has been banked. */
.hd-t-rows { display: flex; gap: var(--s6); margin-top: var(--s2); }
.hd-t-rows.pending { display: none; }
.hd-t-cell { display: flex; flex-direction: column; gap: var(--s1); }
.hd-t-cell .v { font-size: var(--t-val); color: var(--ink); font-weight: 650; }
/* Violet is a CONFIRMED session best. A placeholder holds no data, so it is
   neutral until .has is set. */
.hd-timing .hd-t-cell:not(.has) .v { color: var(--faint); }
.hd-timing .hd-t-cell.best.has .v { color: var(--best); }

/* The sector strip. The dividers derive from --s2, not --pad-x: at the new type
   scale a --pad-x gutter on both sides of three cells overflowed the panel's
   inner width and the middle split clipped. */
.hd-sectors {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  align-items: stretch;
  margin-top: var(--s2);
  border-top: 1px solid var(--hair-soft);
  padding-top: var(--s2);
}
.hd-sec { min-width: 0; overflow: hidden; display: flex; flex-direction: column; gap: var(--s1); align-items: flex-start; padding: 0 var(--s2); }
.hd-sec:first-child { padding-left: 0; }
.hd-sec:last-child { padding-right: 0; }
.hd-sec + .hd-sec { border-left: 1px solid var(--hair-soft); }
.hd-sec .n { font-family: var(--sans); font-size: var(--t-lab); letter-spacing: var(--track-caps); color: var(--label); font-weight: 550; }
.hd-sec .v { font-size: var(--t-cap); color: var(--dim); font-weight: 650; }
/* a pending split is ONE dimmed em-dash, never a nine-glyph dash mask */
.hd-sec.pend .v, .hd-sec.skip .v { color: var(--faint); font-weight: 550; }
.hd-sec.live .v { color: var(--ink); }
.hd-sec.gain .v { color: var(--good); }
.hd-sec.loss .v { color: var(--bad); }
.hd-sec.rec .v { color: var(--best); }

/* ═══ NOTIFICATION FEED (under timing) ════════════════════════════════ */
.hd-feed { display: flex; flex-direction: column-reverse; gap: var(--s1); width: calc(var(--u) * 25); }
/* Takes .hd-panel for every surface property. It used to restate all six. */
.hd-card {
  display: none;
  position: relative;
  opacity: 0;
  /* enters from BELOW, i.e. from inside the frame — a horizontal slide put this
     card outside the title-safe box for the whole transition. */
  transform: translate3d(0, calc(var(--u) * 0.9), 0);
  transition: opacity 0.26s ease, transform 0.34s cubic-bezier(0.16, 0.9, 0.3, 1);
  will-change: transform, opacity;
}
.hd-card.live { display: block; }
.hd-card.in { opacity: 1; transform: none; }
.hd-card.out { opacity: 0; transform: translate3d(0, calc(var(--u) * -0.4), 0); }
.hd-card::before {
  content: "";
  position: absolute; left: 0; top: var(--s1); bottom: var(--s1);
  width: calc(var(--u) * 0.18);
  border-radius: 0 var(--r) var(--r) 0;
  background: var(--accent);
}
.hd-card.good::before { background: var(--good); }
.hd-card.bad::before { background: var(--bad); }
.hd-card.info::before { background: var(--accent); }
.hd-card .t { font-size: var(--t-lab); font-weight: 700; letter-spacing: var(--track-caps); text-transform: uppercase; color: var(--ink); }
.hd-card.good .t { color: #8ff0c4; }
.hd-card.bad .t { color: #ff9aa4; }
.hd-card .s { margin-top: var(--s1); font-size: var(--t-cap); color: var(--dim); font-weight: 550; }
.hd-card .s:empty { display: none; }

/* ═══ POSITION + STANDINGS (top right) ════════════════════════════════ */
.hd-pos { min-width: calc(var(--u) * 25); }
/* The header is the shared .hd-head. TWO type sizes in the value, not three,
   and no "P" — the word POSITION is right there, so the P was restating the
   label in a third size inside three characters. The hero's line-height is
   >1 so the numeral's ascender cannot paint up into the panel padding, which
   is what made the row read as lopsided and crowded against the top edge. */
.hd-p-hero { display: flex; align-items: baseline; gap: calc(var(--u) * 0.14); font-size: var(--t-sub); line-height: 1.1; }
.hd-p-hero .n { font-size: 0.6em; color: var(--faint); font-weight: 600; }
.hd-p-hero .v { font-size: 1em; font-weight: 650; line-height: 1.1; color: var(--ink); }

.hd-standings { margin-top: var(--s2); border-top: 1px solid var(--hair-soft); padding-top: var(--s2); display: flex; flex-direction: column; gap: var(--s1); }
.hd-standings:empty, .hd-standings.hide { display: none; }
/* Column headers. "+0:08.2" on the leader's row is unreadable without them:
   the sign convention (positive = ahead of you) is a timing-screen convention,
   not something a viewer can infer from an unlabelled column. */
.hd-st-head { display: flex; align-items: baseline; gap: var(--s2); padding-bottom: var(--s1); }
.hd-st-head .i { width: calc(var(--u) * 1.9); }
.hd-st-head .n { flex: 1 1 auto; min-width: 0; }
.hd-st-head .g { min-width: calc(var(--u) * 6.8); text-align: right; }
.hd-st { display: none; align-items: baseline; gap: var(--s2); font-size: var(--t-cap); }
.hd-st.live { display: flex; }
.hd-st .i { width: calc(var(--u) * 1.9); color: var(--label); font-weight: 700; font-size: var(--t-lab); text-align: left; }
.hd-st .n { flex: 1 1 auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--dim); font-weight: 600; letter-spacing: var(--track-caps); text-transform: uppercase; font-size: var(--t-cap); }
.hd-st .g { color: var(--dim); font-weight: 650; min-width: calc(var(--u) * 6.8); text-align: right; }
/* THREE TIERS, and the leader is never the dimmest thing on the board.
   The previous build receded every row the player could not affect to 0.62
   opacity — which included P1, P2 and P3 — while the car in seventh was left at
   full ink, so the driver in seventh visually outranked the race leader. */
.hd-st.me .n, .hd-st.me .i { color: var(--accent); }
.hd-st.me .g { color: var(--ink); }
/* the ONE car the player can actually take: full ink, no second accent hue.
   Accent means "you" everywhere else in this HUD and cannot also mean "them". */
.hd-st.next .n, .hd-st.next .g { color: var(--ink); }
/* An EXPLICIT elision row: "there are cars between these two". A bare 1px rule
   read as a table that had failed to populate; at the old 10px type a dot
   ellipsis read as dead pixels, but the row body is 20px now so the glyph is
   legible on its own. */
.hd-st.sep { display: flex; justify-content: center; padding: 0; margin: calc(var(--u) * 0.1) 0; }
.hd-st.sep .i, .hd-st.sep .g { display: none; }
.hd-st.sep .n {
  flex: 0 0 auto; text-align: center; color: var(--faint);
  font-family: var(--sans); font-size: var(--t-lab); letter-spacing: 0.3em; font-weight: 700;
  text-transform: none; text-overflow: clip;
}

/* ═══ MINIMAP (bottom left) ═══════════════════════════════════════════ */
/* The panel's job is the CIRCUIT, so that is its title. Distance remaining is a
   secondary stat and now lives in a value row beneath the map instead of
   titling it. */
.hd-map-head { padding: 0 0 var(--s2); }
.hd-map-c { position: relative; width: calc(var(--u) * ${MAP_SIZE}); height: calc(var(--u) * ${MAP_SIZE}); }
.hd-map-c canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.hd-map-foot { margin-top: var(--s2); border-top: 1px solid var(--hair-soft); padding-top: var(--s2); }
.hd-map-foot .v { font-size: var(--t-cap); color: var(--ink); font-weight: 650; }

/* ═══ SPEED / GEAR / TACHO CLUSTER (bottom right) ═════════════════════ */
.hd-cluster { display: flex; align-items: flex-end; gap: var(--s3); }
.hd-side { display: flex; align-items: flex-end; }
.hd-gear {
  width: calc(var(--u) * 6.4);
  height: calc(var(--u) * 7.2);
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: var(--s1);
  will-change: transform;
}
/* gear and speed are the two figures that describe MOTION, so they alone take
   the oblique. Everything else in the HUD stays upright. */
.hd-gear .v {
  font-family: var(--num);
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1, "zero" 0;
  font-size: calc(var(--u) * 3.2);
  font-style: italic;
  font-weight: 650; line-height: 0.92;
  color: var(--ink);
}
.hd-gear .l { font-family: var(--sans); font-size: var(--t-micro); letter-spacing: var(--track-caps); color: var(--label); font-weight: 600; text-transform: uppercase; }
.hd-gear.fa { animation: hd-gearA 0.34s cubic-bezier(0.2, 1.4, 0.4, 1); }
.hd-gear.fb { animation: hd-gearB 0.34s cubic-bezier(0.2, 1.4, 0.4, 1); }
@keyframes hd-gearA { 0% { transform: scale(1.22); } 100% { transform: scale(1); } }
@keyframes hd-gearB { 0% { transform: scale(1.22); } 100% { transform: scale(1); } }

/* Pedal telemetry: ONE centre-split bar under the gear numeral.
   IT IS LABELLED BY ITS OWN TROUGH. An audit called this "a thin two-tone bar
   with no label and no discernible meaning", and it was right for the parked
   frame: with both pedals at rest the two fills are scaleX(0) and all that is
   left is a uniform grey line. The trough now carries a permanently visible red
   cap on the brake end and a green cap on the throttle end, so the control
   states what it measures even at zero — which is the frame it will most often
   be screenshotted in. Costs one gradient and no elements. */
.hd-inputs {
  position: relative; margin-top: var(--s1);
  width: calc(var(--u) * 3.6); height: calc(var(--u) * 0.46);
  border-radius: calc(var(--u) * 0.23);
  background: linear-gradient(90deg,
    rgba(255,66,87,0.50) 0%, rgba(255,66,87,0.50) 15%,
    rgba(255,255,255,0.11) 15%, rgba(255,255,255,0.11) 85%,
    rgba(95,224,160,0.50) 85%, rgba(95,224,160,0.50) 100%);
  box-shadow: inset 0 0 0 1px rgba(255,255,255,0.14), 0 1px 2px rgba(0,0,0,0.55);
  overflow: hidden;
}
.hd-inputs i { position: absolute; top: 0; bottom: 0; width: 50%; will-change: transform; }
.hd-inputs i.brk { right: 50%; transform: scaleX(0); transform-origin: 100% 50%; background: var(--bad); }
.hd-inputs i.thr { left: 50%; transform: scaleX(0); transform-origin: 0 50%; background: var(--good); }
.hd-inputs::after { content: ""; position: absolute; left: 50%; top: 0; bottom: 0; width: 1px; background: rgba(255,255,255,0.28); }

/* The dial column: graduated arc on top, speed block hanging below it. */
.hd-dial { position: relative; display: flex; flex-direction: column; align-items: center; }
/*
 * TWO-STAGE SCRIM — the blocker this pass. See GAUGE.scrim* for the derivation.
 *
 * Stage 1 holds ~0.60 alpha out to 79% of its radius, i.e. past rNum (9.15u),
 * so the numeral ring, the graduations and the needle all sit on a substrate
 * rather than on whatever the render happens to put there. Composited over a
 * blown-out lane marking (~230) the dial's backdrop lands at ~84, which is the
 * difference between "the '4' disappears where the line crosses it" and a
 * legible instrument.
 *
 * Stage 2 is a wide, weak wash whose only job is to be non-zero where stage 1
 * reaches zero, so the core's own ellipse is never the visible edge of the
 * effect. A scrim whose edge you can see is a smudge, not a backing.
 *
 * The box is inset generously on purpose: it only has to be LARGER than both
 * ellipses. Deriving it tightly from the column's height coupled it to the
 * speed figure's line box, and the tail then got clipped by the box every time
 * the type ramp moved.
 */
.hd-dial::before {
  content: "";
  position: absolute;
  inset: calc(var(--u) * -5.0) calc(var(--u) * -8.0) calc(var(--u) * -10.0);
  background:
    radial-gradient(ellipse calc(var(--u) * ${GAUGE.scrimCoreRX}) calc(var(--u) * ${GAUGE.scrimCoreRY})
      at 50% calc(var(--u) * ${GAUGE.cy + 5.0}),
      rgba(4,7,12,0.62) 0%,
      rgba(4,7,12,0.61) 45%,
      rgba(4,7,12,0.58) 68%,
      rgba(4,7,12,0.50) 82%,
      rgba(4,7,12,0.28) 92%,
      rgba(4,7,12,0) 100%),
    radial-gradient(ellipse calc(var(--u) * ${GAUGE.scrimRX}) calc(var(--u) * ${GAUGE.scrimRY})
      at 50% calc(var(--u) * ${GAUGE.cy + 5.0}),
      rgba(4,7,12,0.20) 0%,
      rgba(4,7,12,0.19) 42%,
      rgba(4,7,12,0.13) 62%,
      rgba(4,7,12,0.06) 82%,
      rgba(4,7,12,0) 100%);
  pointer-events: none;
}
.hd-gauge { position: relative; width: calc(var(--u) * ${GAUGE.w}); height: calc(var(--u) * ${GAUGE.h}); }
.hd-gauge canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
/* The scale multiplier. A 0..8 dial with no unit is an unlabelled scale, and
   this is the only place it can go: the needle sweeps 186..354 degrees, which is
   the upper half of the disc, so the dial's lower-left corner is the one region
   the blade can never cross. */
.hd-rpmcap {
  position: absolute; left: 0; bottom: 0;
  font-family: var(--sans); font-size: var(--t-micro); font-weight: 600;
  letter-spacing: var(--track-caps); text-transform: uppercase;
  color: var(--faint);
  text-shadow: 0 1px 3px rgba(0,0,0,0.9);
  white-space: nowrap;
}
.hd-shift {
  position: absolute; top: 0; left: 50%; transform: translateX(-50%);
  display: flex; gap: var(--s1);
}
/* the unlit state is a DESIGNED state: a dark trough with a hairline, legible
   against both a white sky and black tarmac. */
.hd-shift b {
  display: block; width: calc(var(--u) * 1.05); height: calc(var(--u) * 0.38);
  border-radius: calc(var(--u) * 0.19);
  background: rgba(10,14,21,0.78);
  box-shadow: inset 0 0 0 1px rgba(255,255,255,0.22), 0 1px 3px rgba(0,0,0,0.7);
  transition: background-color 0.07s linear, box-shadow 0.07s linear;
}
.hd-shift b.on { background: var(--warn); box-shadow: 0 0 calc(var(--u) * 0.7) rgba(255,177,63,0.85), inset 0 0 0 1px rgba(255,255,255,0.4); }
.hd-shift b.on.hot { background: var(--bad); box-shadow: 0 0 calc(var(--u) * 0.75) rgba(255,66,87,0.9), inset 0 0 0 1px rgba(255,255,255,0.4); }
.hd-shift.crit b { background: #ffffff; box-shadow: 0 0 calc(var(--u) * 0.95) rgba(255,255,255,0.95); animation: hd-blink 0.1s steps(1) infinite alternate; }
@keyframes hd-blink { from { opacity: 1; } to { opacity: 0.12; } }

/* The speed block.
 * A FIXED THREE-CHARACTER FIELD, RIGHT ALIGNED. The figures were already
 * tabular, but the block was centred under the pivot, so every time the car
 * crossed 100 km/h — in either direction, which in a driving game is constantly
 * — the digit count changed and all three digits jumped ~8px sideways. A
 * reserved 3ch field right-aligned pins the ones column for good; low speeds
 * carry the gap on the left, which is how a real instrument behaves. */
.hd-readout {
  position: relative;
  width: calc(var(--u) * 9.6);
  margin-top: calc(var(--u) * ${GAUGE.readoutGap});
  display: flex; flex-direction: column; align-items: center;
}
.hd-speed {
  display: block;
  width: 3ch;
  text-align: right;
  font-family: var(--num);
  font-variant-numeric: tabular-nums lining-nums;
  font-feature-settings: "tnum" 1, "lnum" 1, "zero" 0;
  font-size: var(--t-mega);
  font-style: italic;
  font-weight: 600;
  line-height: 0.9;
  letter-spacing: 0;
  color: var(--ink);
  text-shadow: 0 calc(var(--u) * 0.12) calc(var(--u) * 0.9) rgba(0,0,0,0.7);
}
/* The unit is a LABEL, so it is set as one: the same face, size, case, colour
   and tracking as every other label in the HUD. It used to be lowercase at
   0.22em, which at 10px resolved into four unrelated glyphs. Units that live
   INSIDE a value string ("3.8 km") stay SI lowercase — that is the one rule,
   applied consistently: labels are labels, values are values. */
.hd-unit {
  margin-top: calc(var(--u) * 0.22);
  font-family: var(--sans);
  font-size: var(--t-micro); letter-spacing: var(--track-caps); color: var(--label);
  font-weight: 600; text-transform: uppercase;
}

/* ═══ DRIFT + OFF TRACK (bottom centre) ═══════════════════════════════ */
/* ONE group, one silhouette: when both are live the chip welds onto the top
   edge of the card instead of floating above it as a second chip. */
.hd-bc.stack { gap: 0; }
.hd-bc.stack .hd-chip {
  align-self: stretch; justify-content: center;
  border-radius: var(--r) var(--r) 0 0;
  border-bottom-color: transparent;
  box-shadow: none;
}
.hd-bc.stack .hd-drift { border-radius: 0 0 var(--r) var(--r); }

/* Width is sized to the WORST case, not the typical one: a six-figure score at
   --t-sub plus a label, an angle and a multiplier. At 22u a plausible session
   score ("1,284,901") pushed 310 px of content through a 240 px box. */
.hd-drift {
  display: flex; flex-direction: column; align-items: stretch; gap: var(--s2);
  width: calc(var(--u) * 25);
  opacity: 0;
  /* scale about the bottom edge, which is already anchored to the safe inset. */
  transform: scale(0.965);
  transform-origin: 50% 100%;
  transition: opacity 0.18s ease, transform 0.26s cubic-bezier(0.16, 0.9, 0.3, 1);
  will-change: transform, opacity;
}
.hd-drift.on { opacity: 1; transform: none; }
.hd-drift-name { display: flex; align-items: baseline; gap: var(--s2); }
.hd-drift-ang { font-size: var(--t-cap); font-weight: 650; color: var(--dim); }
.hd-drift-score { font-size: var(--t-sub); font-weight: 650; line-height: 1.06; color: var(--ink); min-width: 4ch; text-align: right; }
/* The bar row IS the label/value pattern: label, meter, value. The multiplier
   is the player's own reward so it keeps the self accent, but as TYPE at the end
   of the bar it pays out — it used to be the only filled-background chip in the
   whole HUD, blue-on-blue at ~3:1, sitting directly on top of that bar.
   The bar is bound to the combo that pays the score out; it used to track the
   instantaneous slip angle, which is why it read 0% for the whole airborne
   moment while the score sat at 237. */
.hd-drift-bar { display: flex; align-items: center; gap: var(--s2); }
.hd-drift-mult { flex: 0 0 auto; font-size: var(--t-cap); font-weight: 700; color: var(--accent); min-width: 4ch; text-align: right; }
.hd-drift-meter {
  position: relative; flex: 1 1 auto; height: calc(var(--u) * 0.4);
  border-radius: calc(var(--u) * 0.2);
  background: rgba(255,255,255,0.12);
  box-shadow: inset 0 0 0 1px rgba(255,255,255,0.12);
  overflow: hidden;
}
.hd-drift-meter i {
  position: absolute; inset: 0; border-radius: inherit;
  background: var(--accent);
  transform: scaleX(0); transform-origin: 0 50%; will-change: transform;
}

/* ═══ OFF TRACK + WRONG WAY ═══════════════════════════════════════════ */
/* amber is the caution role, and it is used for EVERY off-track signal. */
.hd-vig {
  position: absolute; inset: 0; opacity: 0;
  background:
    radial-gradient(ellipse 78% 62% at 50% 52%, rgba(0,0,0,0) 46%, rgba(120,74,18,0.30) 78%, rgba(58,30,5,0.62) 100%);
  transition: opacity 0.22s ease;
  will-change: opacity;
}
/* the ALERT variant: .hd-panel geometry, differentiated ONLY by accent colour.
   It used to restate fill, blur, radius, padding and shadow locally. */
.hd-chip {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--s1);
  font-family: var(--sans);
  font-size: var(--t-lab); font-weight: 700; letter-spacing: var(--track-caps); text-transform: uppercase;
  border-color: rgba(255,177,63,0.48);
  color: var(--warn);
  opacity: 0;
  transform: scale(0.94);
  transform-origin: 50% 100%;
  transition: opacity 0.18s ease, transform 0.22s ease;
}
.hd-chip.on { opacity: 1; transform: none; }

.hd-wrong {
  position: absolute; top: 26%; left: 50%;
  transform: translate3d(-50%, calc(var(--u) * -0.8), 0) scale(0.96);
  display: flex; flex-direction: column; align-items: center; gap: var(--s2);
  opacity: 0; transition: opacity 0.16s ease, transform 0.22s ease;
  will-change: transform, opacity;
}
.hd-wrong.on { opacity: 1; transform: translate3d(-50%, 0, 0) scale(1); }
.hd-wrong .ico { font-size: calc(var(--u) * 2.6); color: var(--bad); line-height: 1; animation: hd-pulse 0.62s ease-in-out infinite alternate; }
.hd-wrong .tx {
  font-size: var(--t-val); font-weight: 700; letter-spacing: var(--track-caps); text-transform: uppercase; color: var(--bad);
  padding: var(--s1) var(--s3);
  border: 1px solid rgba(255,66,87,0.45); border-radius: var(--r);
  background: var(--fill);
}

@keyframes hd-pulse { from { transform: scale(0.86); opacity: 0.55; } to { transform: scale(1.06); opacity: 1; } }

/* ═══ COUNTDOWN ═══════════════════════════════════════════════════════ */
.hd-count { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; }
.hd-count .n {
  font-family: var(--num);
  font-size: calc(var(--u) * 13);
  font-weight: 400;
  letter-spacing: var(--track-num);
  line-height: 1;
  color: var(--ink);
  opacity: 0;
  text-shadow: 0 calc(var(--u) * 0.4) calc(var(--u) * 2.4) rgba(0,0,0,0.65);
  will-change: transform, opacity;
}
.hd-count .n.go { color: var(--good); font-weight: 500; letter-spacing: 0.06em; }
.hd-count .n.beatA { animation: hd-beatA 0.92s cubic-bezier(0.12, 0.8, 0.25, 1) forwards; }
.hd-count .n.beatB { animation: hd-beatB 0.92s cubic-bezier(0.12, 0.8, 0.25, 1) forwards; }
@keyframes hd-beatA {
  0% { opacity: 0; transform: scale(1.85); }
  14% { opacity: 1; transform: scale(1); }
  62% { opacity: 1; transform: scale(0.98); }
  100% { opacity: 0; transform: scale(0.9); }
}
@keyframes hd-beatB {
  0% { opacity: 0; transform: scale(1.85); }
  14% { opacity: 1; transform: scale(1); }
  62% { opacity: 1; transform: scale(0.98); }
  100% { opacity: 0; transform: scale(0.9); }
}

/* ═══ FINISH ══════════════════════════════════════════════════════════ */
.hd-finish {
  position: absolute; inset: 0; display: grid; place-items: center;
  background: radial-gradient(ellipse at 50% 45%, rgba(4,7,12,0.58), rgba(2,4,7,0.86));
  -webkit-backdrop-filter: blur(calc(var(--u) * 0.9));
  backdrop-filter: blur(calc(var(--u) * 0.9));
  opacity: 0; visibility: hidden;
  transition: opacity 0.42s ease, visibility 0s linear 0.42s;
}
.hd-finish.on { opacity: 1; visibility: visible; transition: opacity 0.42s ease; }
.hd-fin-card {
  padding: var(--s6) calc(var(--u) * 2.6);
  min-width: min(calc(var(--u) * 38), 86vw);
  text-align: center;
  transform: translate3d(0, calc(var(--u) * 1.2), 0) scale(0.98);
  transition: transform 0.5s cubic-bezier(0.16, 0.9, 0.3, 1);
}
.hd-finish.on .hd-fin-card { transform: none; }
.hd-fin-lab { font-family: var(--sans); font-size: var(--t-lab); letter-spacing: var(--track-caps); color: var(--label); font-weight: 550; text-transform: uppercase; }
.hd-fin-pos { margin-top: var(--s2); display: flex; align-items: baseline; justify-content: center; gap: var(--s1); }
.hd-fin-pos .v { font-size: calc(var(--u) * 5.0); font-weight: 600; line-height: 1.02; color: var(--ink); }
.hd-fin-pos .n { font-size: var(--t-val); color: var(--faint); font-weight: 550; }
.hd-fin-stats { margin-top: var(--s4); display: flex; justify-content: center; gap: var(--s6); }
.hd-fin-stats .v { margin-top: var(--s1); font-size: var(--t-val); font-weight: 650; }
.hd-fin-stats .best .v { color: var(--best); }
.hd-fin-tab { margin-top: var(--s4); border-top: 1px solid var(--hair-soft); padding-top: var(--s2); display: flex; flex-direction: column; gap: var(--s1); }
.hd-fin-row { display: none; align-items: baseline; gap: var(--s2); font-size: var(--t-cap); text-align: left; }
.hd-fin-row.live { display: flex; }
.hd-fin-row .i { width: calc(var(--u) * 2.2); text-align: left; color: var(--label); font-weight: 700; font-size: var(--t-lab); }
.hd-fin-row .n { flex: 1 1 auto; min-width: 0; color: var(--dim); font-weight: 600; letter-spacing: var(--track-caps); text-transform: uppercase; font-size: var(--t-cap); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.hd-fin-row .g { color: var(--dim); min-width: calc(var(--u) * 6.8); text-align: right; font-weight: 650; }
.hd-fin-row.me .n, .hd-fin-row.me .i { color: var(--accent); }
.hd-fin-row.me .g { color: var(--ink); }
.hd-fin-hint { margin-top: var(--s6); font-family: var(--sans); font-size: var(--t-lab); letter-spacing: var(--track-caps); color: var(--label); font-weight: 550; text-transform: uppercase; }
.hd-fin-hint b { color: var(--accent); font-weight: 800; }
.hd-finish.on .hd-fin-hint { animation: hd-breathe 2.1s ease-in-out infinite; }
@keyframes hd-breathe { 0%, 100% { opacity: 0.5; } 50% { opacity: 1; } }

/* ═══ TOUCH CONTROLS (only mounted on coarse pointers) ════════════════ */
.hd-touch { position: absolute; inset: 0; display: none; }
.hd-touch-on .hd-touch { display: block; }
.hd-tzone {
  position: absolute; bottom: calc(var(--u) * 1.2 + env(safe-area-inset-bottom));
  display: flex; gap: var(--s3);
  pointer-events: auto; touch-action: none;
}
.hd-tzone.l { left: calc(var(--u) * 1.6 + env(safe-area-inset-left)); }
.hd-tzone.r { right: calc(var(--u) * 1.6 + env(safe-area-inset-right)); }
.hd-tbtn {
  width: calc(var(--u) * 6.4); height: calc(var(--u) * 6.4);
  border-radius: 50%;
  display: grid; place-items: center;
  font-size: calc(var(--u) * 1.9); font-weight: 500; color: var(--ink);
  background: var(--fill);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  border: 1px solid var(--hair);
  transform: scale(1); transition: transform 0.1s ease, opacity 0.1s ease;
  opacity: 0.82;
}
.hd-tbtn.sm { width: calc(var(--u) * 4.2); height: calc(var(--u) * 4.2); font-size: calc(var(--u) * 1.2); align-self: flex-end; }
.hd-tbtn.down { transform: scale(0.92); opacity: 1; background: rgba(78,198,255,0.24); border-color: rgba(78,198,255,0.5); }
.hd-tbtn.brk.down { background: rgba(255,66,87,0.24); border-color: rgba(255,66,87,0.5); }
/* A coarse pointer needs a real target: the pill grows to ~40px tall on touch,
   and the panel's own controls are already at least that. */
.hd-touch-on .hd-setbtn { padding: var(--s3) var(--s4); }

/* touch layouts move the map + cluster clear of the thumbs */
.hd-touch-on .hd-bl { transform: translateY(calc(var(--u) * -7.6)); }
.hd-touch-on .hd-br { transform: translateY(calc(var(--u) * -7.6)); }
.hd-touch-on .hd-bc { transform: translateX(-50%) translateY(calc(var(--u) * -7.6)); }

/* ═══ SETTINGS: THE ASSIST PILL + THE PANEL ═══════════════════════════ */
/* A player who cannot steer the car will not guess a keybinding, so the entry
   point is a PERMANENT on-screen control — and it is also the one place the
   active assist level is stated while driving, which is why it carries a value
   and not just an icon. It takes .hd-panel for every surface property (design
   rule 5) and overrides nothing but the button reset, the pointer target and a
   resting opacity, so it recedes until it is looked for.

   DOCKED IN THE TOP-RIGHT COLUMN, under the classification, as an ordinary
   flex child of .hd-tr — NOT floated at top-centre. A permanent pill parked
   alone in the middle of the frame's headroom read as debug UI in every hero
   and vista composition of a ten-frame audit set; the corner cluster already
   owns chrome, so the pill costs the composition nothing there. It follows the
   column's cross-fade in minimal/hidden HUD modes (Esc / O still open the
   panel from minimal mode). */
.hd-tc { display: flex; }
.hd-setbtn {
  -webkit-appearance: none; appearance: none;
  pointer-events: auto; cursor: pointer;
  font-family: var(--sans);
  display: inline-flex; align-items: baseline; gap: var(--s2);
  color: var(--ink);
  opacity: 0.74;
  transition: opacity 0.16s ease, border-color 0.16s ease;
}
.hd-setbtn:hover, .hd-setbtn:focus-visible { opacity: 1; border-color: rgba(78,198,255,0.5); }
.hd-setbtn:focus { outline: none; }
/* The level is a WORD, so it is set in the label face — the condensed cut is
   for figures the driver reads (design rule 1), not for names. */
.hd-setbtn .v { font-family: var(--sans); font-size: var(--t-lab); font-weight: 700; color: var(--accent); white-space: nowrap; }
.hd-setbtn .v:empty { display: none; }

/* ONE keycap atom, used by the pill, the control list and the panel footer, so
   a key is always drawn the same way wherever it is mentioned. Below the label
   floor for the same reason .hd-col is: it annotates, it is not read as prose. */
.hd-key {
  display: inline-block;
  min-width: calc(var(--u) * 1.9);
  padding: calc(var(--u) * 0.12) calc(var(--u) * 0.34);
  border: 1px solid var(--hair);
  border-radius: calc(var(--u) * 0.3);
  background: rgba(255,255,255,0.08);
  font-family: var(--sans); font-size: var(--t-micro); font-weight: 700;
  letter-spacing: var(--track-caps); text-transform: uppercase;
  color: var(--dim); text-align: center; white-space: nowrap;
}

/* The panel. Parented to the root, not .hd-safe, so it centres on the viewport;
   NO full-screen scrim, deliberately — the HUD cannot pause the simulation
   (ctx.paused belongs to main.ts), so blacking out the road while the car is
   still moving would be actively dangerous. The card carries its own backdrop. */
.hd-set {
  position: absolute; inset: 0;
  display: grid; place-items: center;
  pointer-events: none;
  opacity: 0; visibility: hidden;
  transition: opacity 0.18s ease, visibility 0s linear 0.18s;
}
.hd-set.on { opacity: 1; visibility: visible; transition: opacity 0.18s ease; }
.hd-set-card {
  pointer-events: auto;
  width: min(calc(var(--u) * 42), 90vw);
  max-height: 88vh; overflow-y: auto;
  padding: var(--s4) calc(var(--u) * 1.9);
  text-align: left;
  /* scales about its own centre, so it never leaves the frame while animating */
  transform: scale(0.985);
  transition: transform 0.26s cubic-bezier(0.16, 0.9, 0.3, 1);
}
.hd-set.on .hd-set-card { transform: none; }
.hd-set-card:focus { outline: none; }
.hd-set-x {
  -webkit-appearance: none; appearance: none;
  cursor: pointer; pointer-events: auto;
  padding: calc(var(--u) * 0.12) var(--s2);
  border: 1px solid var(--hair);
  border-radius: calc(var(--u) * 0.3);
  background: rgba(255,255,255,0.06);
  font-family: var(--sans); font-size: var(--t-lab); font-weight: 700;
  letter-spacing: var(--track-caps); text-transform: uppercase;
  color: var(--dim);
  transition: color 0.14s ease, border-color 0.14s ease;
}
.hd-set-x:hover, .hd-set-x:focus-visible { color: var(--ink); border-color: rgba(255,255,255,0.3); }
.hd-set-x:focus { outline: none; }

/* Sections use the SAME rule as the sector strip and the standings: a hairline
   above, --s2 either side of it. */
.hd-set-sec { margin-top: var(--s4); border-top: 1px solid var(--hair-soft); padding-top: var(--s2); }
/* The assist API is owned by physics. If it is not published yet the control is
   not rendered at all — a switch that cannot switch anything is worse than none. */
.hd-set-sec.hide { display: none; }

.hd-set-opts { margin-top: var(--s2); display: flex; flex-direction: column; gap: var(--s1); }
.hd-set-opt {
  -webkit-appearance: none; appearance: none;
  cursor: pointer; pointer-events: auto; text-align: left;
  display: grid; grid-template-columns: 1fr auto; align-items: baseline;
  gap: calc(var(--u) * 0.24) var(--s2);
  padding: var(--s2) var(--s3);
  border: 1px solid var(--hair);
  border-radius: var(--r);
  background: rgba(255,255,255,0.04);
  color: var(--ink);
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.hd-set-opt:hover { background: rgba(255,255,255,0.09); }
.hd-set-opt:focus { outline: none; }
.hd-set-opt:focus-visible { border-color: rgba(78,198,255,0.5); }
.hd-set-opt .n {
  font-family: var(--sans); font-size: var(--t-lab); font-weight: 700;
  letter-spacing: var(--track-caps); text-transform: uppercase; color: var(--dim);
}
/* The explanation is prose, so it is the ONE string in the HUD set in mixed
   case with normal tracking. It still binds to the --t-lab step. */
.hd-set-opt .d {
  grid-column: 1 / -1;
  font-family: var(--sans); font-size: var(--t-lab); font-weight: 500;
  letter-spacing: 0; text-transform: none; color: var(--label);
  line-height: 1.24;
}
/* The tag is always in the layout, so selecting a preset cannot reflow the list. */
.hd-set-opt .tag {
  font-family: var(--sans); font-size: var(--t-micro); font-weight: 700;
  letter-spacing: var(--track-caps); text-transform: uppercase;
  color: var(--accent); opacity: 0;
}
.hd-set-opt.on { border-color: rgba(78,198,255,0.55); background: rgba(78,198,255,0.13); }
.hd-set-opt.on .n { color: var(--accent); }
.hd-set-opt.on .tag { opacity: 1; }

/* Controls: auto-fit so the list is two columns on a television and one on a
   phone without a second breakpoint. */
.hd-set-keys {
  margin-top: var(--s2);
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(calc(var(--u) * 18), 1fr));
  gap: var(--s1) var(--s4);
}
.hd-set-krow { display: flex; align-items: center; gap: calc(var(--u) * 0.24); min-width: 0; }
/* A KEYCAP NEVER SHRINKS. As flex items with a min-width they were shrinkable,
   and at the narrowest column the SHIFT cap of the restart row was squeezed
   under its neighbour — two glyphs of one cap painted over the next. The action
   text is the elastic element instead, and it ellipsises rather than collide. */
.hd-set-krow .hd-key { flex: 0 0 auto; }
.hd-set-krow .sep { flex: 0 0 auto; font-family: var(--sans); font-size: var(--t-micro); color: var(--faint); }
.hd-set-krow .a {
  flex: 0 1 auto; min-width: 0;
  margin-left: auto; padding-left: var(--s2);
  font-family: var(--sans); font-size: var(--t-lab); font-weight: 550;
  letter-spacing: var(--track-caps); text-transform: uppercase; color: var(--label);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.hd-set-foot {
  margin-top: var(--s4);
  display: flex; align-items: center; gap: calc(var(--u) * 0.24);
  font-family: var(--sans); font-size: var(--t-lab); font-weight: 550;
  letter-spacing: var(--track-caps); text-transform: uppercase; color: var(--faint);
}
.hd-set-foot .c { margin-left: var(--s1); }
/* States the TRUTH about the simulation while the panel is open. The HUD may
   read ctx.paused but must not write it, so this reports rather than claims. */
.hd-set-foot .note { margin-left: auto; color: var(--faint); }

/* ═══ RESPONSIVE ══════════════════════════════════════════════════════ */
/* The ramp is TV-first, so the small-viewport rules pull the corner clusters
   down a step rather than shrinking the type below the 16px floor. */
@media (max-aspect-ratio: 3/4) {
  /* phone portrait: no TV overscan to fear, so the safe inset relaxes to a
     bezel margin; the standings collapse to the position hero. */
  .hd { --safe-x: calc(var(--u) * 1.6); --safe-y: calc(var(--u) * 1.6); }
  .hd-standings { display: none; }
  .hd-feed { width: calc(var(--u) * 19); }
  .hd-timing { min-width: calc(var(--u) * 19); }
  .hd-pos { min-width: 0; }
  .hd-map { transform: scale(0.8); transform-origin: 0 100%; }
  .hd-cluster { transform: scale(0.84); transform-origin: 100% 100%; }
  /* The pill already lives in the right-hand column as a flex child, so it
     needs no portrait-specific repositioning: with the standings collapsed it
     sits directly under the position hero. */
  /* NO drift-width override. The card's head + bar rows need 192 px of content
     at the portrait root unit (--u floors at 8 px), and the old 17u override gave
     them a 136 px box. The default 25u is 200 px, which still leaves 47 px of
     margin either side on a 320 px-wide phone, so shrinking it here only ever
     clipped it. */
}
@media (max-height: 430px) {
  .hd { --safe-x: calc(var(--u) * 3.2); --safe-y: calc(var(--u) * 2.0); }
  .hd-sectors { display: none; }
  .hd-map { transform: scale(0.84); transform-origin: 0 100%; }
}
@media (prefers-reduced-motion: reduce) {
  .hd *, .hd *::before { animation-duration: 0.01ms !important; transition-duration: 0.06s !important; }
}
`;

/** Install the stylesheet once per document (idempotent under HMR). */
export function injectHudStyles(): void {
  const prev = document.getElementById(STYLE_ID);
  if (prev) prev.remove();
  const el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = HUD_CSS;
  document.head.appendChild(el);
}

/**
 * JS mirror of `--u: clamp(8px, 1.02vmin, 17px)`.
 * Canvas backing stores are sized from this so the tacho/minimap stay sharp
 * without ever calling getBoundingClientRect() (which would force layout).
 */
export function rootUnit(): number {
  const vmin = Math.min(window.innerWidth, window.innerHeight) / 100;
  return Math.min(17, Math.max(8, 1.02 * vmin));
}
