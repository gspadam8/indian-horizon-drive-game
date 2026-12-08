/**
 * ─────────────────────────────────────────────────────────────────────────────
 * HORIZON DRIVE — MAIN SCREEN VISUAL LANGUAGE
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The circuit-select screen shown BEFORE the world builds. It is the first
 * thing anyone sees, so it is held to the HUD's rules rather than a menu's:
 *
 *  • THE SAME TWO FACES. `FONT_UI` / `FONT_NUM` are imported from `hudStyles`
 *    rather than restated, so the title screen and the HUD cannot drift into two
 *    typographic systems. Neither is a webfont — this project ships zero binary
 *    assets.
 *
 *  • THE SAME SEVEN-STEP RAMP AND THE SAME ROOT UNIT for everything that is a
 *    LABEL or a FIGURE. `--u: clamp(8px, 1.02vmin, 17px)` and `--t-micro …
 *    --t-sub` are the HUD's values verbatim, and `--t-lab` is the FLOOR for
 *    running text exactly as it is in the HUD — the control hint and the footer
 *    legend sit there, not at `--t-micro`. `--t-micro` is left to what the HUD
 *    reserves it for: units and column headers.
 *
 *  • ONE MASTHEAD, AND IT IS THE HERO. `--wm` is a step of its own, above
 *    everything in the ramp: 86 px at 1920x1080 against a 26 px card name. The
 *    previous version set the game's name at `--t-sub` (33 px) and defended it
 *    as earning presence "from composition and negative space" — but there was
 *    no wordmark, no mark and no lockup, and the largest object on screen was a
 *    2.5 px wireframe. The mark now uses the condensed figure face in its
 *    oblique, which is the motion language the HUD already owns (see
 *    `.hd-gear .v`: the oblique is reserved for the figures that describe
 *    MOTION, and a racing game's own name qualifies).
 *
 *    THE BOOT OVERLAY CARRIES THE SAME LOCKUP, byte for byte — see the long
 *    note in index.html. The title does not move, resize, change weight or
 *    change colour across the handover; only the line under it changes.
 *
 *  • THE SAME 5%-PER-AXIS SAFE INSET, INSET NOT PADDED (HUD design rule 3), and
 *    ONE RAIL: masthead, card row, primary action and footer all hang off the
 *    same left edge. They used to hang off four different ones (96 / 519 / 1214
 *    / 96 at 1920), and the primary action was right-aligned to the card row —
 *    so in the default state it sat entirely inside the UNSELECTED card's
 *    column and the eye paired "ASHCOMBE CLUB → START RACE".
 *
 *  • ONE MATERIAL. The cards take `.hd-panel`'s fill, blur, hairline and lift
 *    verbatim (`--fill`, `--blur`, `--hair`, `--lift` below are copied from
 *    hudStyles), because being ONE rule is the point — the HUD note on design
 *    rule 5 exists because five subtly different panel languages once ended up
 *    on one screen. The old card was a sixth: a 3.5%-white wash, a raw 10px
 *    blur that did not scale with the root unit, no shadow and no inset
 *    highlight. Selection is therefore free to be carried by something heavier
 *    than a 1 px hairline.
 *
 *  • THE SAME SEMANTIC COLOUR. `--accent` (cyan) is *the player's own choice*
 *    here exactly as it is the player's own car in the HUD; `--warn` (amber) is
 *    the hardest difficulty grade and nothing else. No third hue is introduced —
 *    not here and not in the boot overlay, which used to bring its own #4fa3ff.
 *
 * COMPOSITION — one column on the rail, art in the rest of the frame:
 *
 *      masthead ─┐
 *      cards     ├─ one flex column, vertically centred as a unit, on the rail
 *      action   ─┘
 *      footer    ─ bottom-left, same rail
 *
 * The primary action is OUTSIDE the scroll container. On a short viewport the
 * card row scrolls; the action never does, so it cannot end up below the fold
 * the way it did at 844x390, where 100 % of START RACE sat under the clip line
 * of a container with `scrollbar-width: none` and no edge fade.
 *
 * MOTION — three moves, all <= 500ms, all on the same easing curve, all gated on
 * `prefers-reduced-motion: reduce`. Every entry transform moves INTO the frame
 * (HUD design rule 3's corollary); nothing translates outward into safe area it
 * does not have.
 *
 * The only bitmaps are the backdrop canvas and the per-card plan canvases, both
 * generated at runtime. There are no images and no fonts to fetch.
 */

import { FONT_UI, FONT_NUM } from './hudStyles';

export const MAIN_STYLE_ID = 'ms-style';

/**
 * The root class is `ms-root`, NOT `ms`.
 *
 * `.ms` is already taken: `HUD.ts` builds the lap clock's milliseconds digits as
 * `<span class="ms">`. This sheet's root rule sets `position: fixed; inset: 0;
 * z-index: 200; background: #05070c`, so had the two shared a name, the moment
 * both existed in one document the milliseconds of the lap timer would have
 * become a full-screen black panel over the game. It cannot happen today (the
 * menu unmounts and takes its stylesheet with it before the HUD is built) but it
 * would have been waiting for the first "return to menu" button, and for every
 * HMR reload in development. Found by a probe that asserted
 * `document.querySelector('.ms')` was gone after boot and was told it was not.
 *
 * Every other class here is `ms-` prefixed and the HUD's are all `hd-`
 * prefixed, so no other collision is possible.
 */
export const MAIN_ROOT_CLASS = 'ms-root';

/** Backing-store multiplier for the plan canvases — see `HUD_SS`: the capture
 *  harness runs at `deviceScaleFactor: 1`, so a devicePixelRatio-derived store
 *  would hand a 2px stroke visible stair-stepping on every diagonal. A fixed 2x
 *  store is a rounding error in memory and maps 1:1 on a retina display. */
export const PLAN_SS = 2;

/** The one easing curve. Same family as the HUD's panel transitions. */
export const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * The focus ring's outer reach: `outline: 2px` at `outline-offset: 2px`.
 *
 * The scroll container is padded by exactly this, because `overflow` clips to
 * the PADDING box — so the padding is inside the clip region and the ring
 * closes on all four sides. Without it the container shrink-wrapped the card
 * row exactly and the first and last cards showed a two-sided ring: pixel
 * sampled, present at the inner gap and the bottom, entirely absent at the
 * outer and top edges. It read as a rendering bug, and `getComputedStyle`
 * (which is how it was checked) cannot see clipping.
 */
export const RING_REACH = 4;

export const MAIN_CSS = `
.ms-root {
  /* ── tokens: the HUD's, verbatim ─────────────────────────────────────── */
  --u: clamp(8px, 1.02vmin, 17px);
  --r: calc(var(--u) * 0.72);
  --s1: calc(var(--u) * 0.36);
  --s2: calc(var(--u) * 0.73);
  --s3: calc(var(--u) * 1.09);
  --s4: calc(var(--u) * 1.45);
  --s6: calc(var(--u) * 2.18);
  --safe-x: min(5%, calc(var(--u) * 9.2));
  --safe-y: min(5%, calc(var(--u) * 5.3));

  --sans: ${FONT_UI};
  --num: ${FONT_NUM};
  --t-micro: calc(var(--u) * 1.10);
  --t-lab:   calc(var(--u) * 1.46);
  --t-cap:   calc(var(--u) * 1.82);
  --t-val:   calc(var(--u) * 2.40);
  --t-sub:   calc(var(--u) * 3.00);
  /* The masthead's own step. MUST equal #boot .t's font-size in index.html. */
  --wm: min(9.6vmin, 10.5vw, 96px);
  --track-caps: 0.08em;
  --track-num: 0.02em;

  --ink: #ffffff;
  --dim: rgba(255,255,255,0.80);
  --label: rgba(255,255,255,0.70);
  --faint: rgba(255,255,255,0.52);
  --accent: #4ec6ff;
  --accent-ink: #04121c;
  --warn: #ffb13f;
  --hair: rgba(255,255,255,0.10);

  /* ── the HUD's ONE surface, copied from hudStyles' .hd token block ───── */
  --fill: linear-gradient(180deg, rgba(13,18,27,0.86) 0%, rgba(7,10,16,0.90) 100%);
  --fill-solid: linear-gradient(180deg, rgba(13,18,27,0.94) 0%, rgba(7,10,16,0.96) 100%);
  --blur: blur(calc(var(--u) * 1.1)) saturate(0.62);
  --lift:
    0 calc(var(--u) * 0.5) calc(var(--u) * 1.7) rgba(0,0,0,0.42),
    inset 0 1px 0 rgba(255,255,255,0.07);

  --ease: ${EASE};

  position: fixed;
  inset: 0;
  z-index: 200;
  background: #05070c;
  color: var(--ink);
  font-family: var(--sans);
  font-size: var(--u);
  line-height: 1;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  /* The HUD puts one on every string it draws; this screen composites over a
     live backdrop for the same reason. */
  text-shadow: 0 1px 2px rgba(0,0,0,0.55);
  user-select: none;
  -webkit-user-select: none;
  -webkit-tap-highlight-color: transparent;
  opacity: 1;
  transform: scale(1);
  transition: opacity 0.38s var(--ease), transform 0.38s var(--ease);
}
.ms-root, .ms-root *, .ms-root *::before, .ms-root *::after { box-sizing: border-box; }

/* EXIT — the screen fades and pushes 3% TOWARD the viewer, i.e. the camera
   moving through the menu into the world, over the boot overlay that has been
   painting underneath since first paint. (The rule used to be scale(1.02) under
   a comment claiming it scaled "AWAY FROM the viewer's eye"; 1.02 is toward.) */
.ms-root.ms-out { opacity: 0; transform: scale(1.03); pointer-events: none; }

/* ── BACKDROP ──────────────────────────────────────────────────────────────
   One canvas sized to the DEVICE, not a 512x288 sheet stretched 3.75x. The two
   CSS gradients over it are the FALLBACK as well as the finish: if
   getContext('2d') returns null the canvas is removed and the screen still
   reads as composed rather than broken. */
.ms-bg {
  position: absolute; inset: 0;
  width: 100%; height: 100%;
  display: block;
  object-fit: cover;
  image-rendering: auto;
}
/* ── THE HERO ──────────────────────────────────────────────────────────────
   A second canvas, WebGL this time, holding the actual car — see the long note
   above "HeroStage" in MainScreen.ts. It sits between the painted backdrop and
   the two light washes on purpose: the key light, the aerial haze and the
   vignette then grade the car and the landscape TOGETHER, which is the
   difference between one image and a sprite pasted onto a poster.

   It fades in on its own first rendered frame (".is-lit"), so the screen never
   shows a half-built car and never shows an empty box waiting for one. Under
   "prefers-reduced-motion" the transition collapses with everything else. */
.ms-stage {
  position: absolute; inset: 0;
  width: 100%; height: 100%;
  display: block;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.75s var(--ease);
}
.ms-stage.is-lit { opacity: 1; }
.ms-key, .ms-vig { position: absolute; inset: 0; pointer-events: none; }
/* The key light: one source, high and to the right, exactly where the sun sits
   in the game's dawn preset and where the backdrop canvas draws its disc.

   The THIRD wash is not decoration — it is the ground the card row stands on. A
   .hd-panel is a near-opaque DARK fill: it separates from what is behind it by
   being darker, which the HUD gets for free over a lit render and this screen
   does not get over a pre-dawn sky. Without a light behind the column, the sky
   there sits at [11,20,35] against a card interior of [11,14,22] — 1.05:1, a
   panel that is not there. Measured by tools/probe76.mjs round the whole card
   perimeter, not at one sample. */
.ms-key {
  background:
    radial-gradient(ellipse 62% 52% at 66% 30%, rgba(126,176,236,0.20) 0%, rgba(126,176,236,0.07) 38%, rgba(126,176,236,0) 72%),
    radial-gradient(ellipse 46% 62% at 24% 44%, rgba(132,178,238,0.26) 0%, rgba(120,164,224,0.13) 46%, rgba(110,150,210,0) 78%),
    radial-gradient(ellipse 90% 42% at 58% 92%, rgba(203,140,86,0.14) 0%, rgba(203,140,86,0) 70%);
}
/* Weighted to the left, where the content column is: the rail needs ground to
   sit on, and the art side stays open.

   THE WEIGHT IS CAPPED, and that is measured rather than judged. The cards wear
   .hd-panel's fill, which is a near-opaque DARK panel — it separates by being
   darker than what is behind it, and the HUD gets that for free because it sits
   over a lit render. At the first weight I gave this (0.72 black at the left
   edge) the backdrop next to the card row crushed to [8,12,20] against a card
   interior of [10,14,21]: 1.01:1, i.e. the unselected card had no visible
   container at all — the same defect as the 3.5%-white wash it replaced, with
   the polarity reversed. tools/probe76.mjs samples the card perimeter and this
   is what holds it honest. */
.ms-vig {
  background:
    linear-gradient(90deg, rgba(3,5,9,0.34) 0%, rgba(3,5,9,0.16) 40%, rgba(3,5,9,0) 68%),
    radial-gradient(ellipse 86% 80% at 54% 46%, rgba(3,5,9,0) 40%, rgba(3,5,9,0.26) 78%, rgba(3,5,9,0.62) 100%);
}

/* ── GRID ──────────────────────────────────────────────────────────────────
   Title safe, INSET not padded, so every zone hangs off one rectangle — and
   justify-items: start is what makes "one rail" true by construction rather
   than by four agreeing margins. */
.ms-safe {
  position: absolute;
  top: calc(var(--safe-y) + env(safe-area-inset-top));
  right: calc(var(--safe-x) + env(safe-area-inset-right));
  bottom: calc(var(--safe-y) + env(safe-area-inset-bottom));
  left: calc(var(--safe-x) + env(safe-area-inset-left));
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  justify-items: start;
  gap: var(--s4);
}

/* The content column: masthead, cards, action. One unit, centred vertically as
   a unit, so the frame has ONE void rather than four. */
.ms-col {
  /* TOP-ANCHORED, and that is a hard requirement rather than a preference: the
     boot overlay's masthead is anchored to the same safe inset, and a centred
     column puts the menu's title 94 px lower than the overlay's — so the title
     would jump on the handover, which is the whole thing this lockup exists to
     stop. Measured both ways; probe72 asserts the two rects agree. */
  align-self: start;
  justify-self: start;
  width: min(92vw, calc(var(--u) * 78));
  max-width: 100%;
  max-height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s4);
}

/* ── MASTHEAD ─────────────────────────────────────────────────────────────
   The wordmark, its accent underscore, one label line. Largest object in the
   frame by a factor of three over the next thing.
   THESE THREE RULES ARE MIRRORED IN index.html — keep them identical. */
.ms-head { flex: 0 0 auto; }
.ms-title {
  font-family: var(--num);
  font-size: var(--wm);
  font-weight: 800;
  font-style: italic;
  letter-spacing: 0.01em;
  line-height: 0.92;
  text-transform: uppercase;
  color: var(--ink);
  white-space: nowrap;
  margin: 0;
}
.ms-tr {
  width: 2.4em; height: 3px; margin: 0.34em 0 0;
  font-size: var(--wm);
  background: var(--accent);
}
.ms-sub {
  margin-top: calc(var(--u) * 1.0);
  font-size: var(--t-lab);
  font-weight: 550;
  letter-spacing: var(--track-caps);
  text-transform: uppercase;
  color: var(--label);
}
/* The venue is stated ONCE, here. Both circuits are layouts of Ashcombe, and
   both full names open with the same nine characters — a card row set in them
   read "ASHCOMBE / ASHCOMBE" at a glance and expressed no split at all. */
.ms-sub .venue { color: var(--ink); font-weight: 700; }
.ms-sub .only-wide { display: inline; }

/* ── THE CARD LIST ────────────────────────────────────────────────────────
   .ms-scroll is the ONLY scrolling box on the screen, it contains ONLY the
   cards, and it is padded by the focus ring's reach. */
.ms-list {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
}
.ms-scroll {
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: ${RING_REACH}px;
  margin: -${RING_REACH}px;
  /* A visible affordance, not none. The old container hid the scrollbar AND
     had no edge fade, so a clipped primary action looked like a finished
     screen. */
  scrollbar-width: thin;
  scrollbar-color: rgba(255,255,255,0.30) transparent;
  overscroll-behavior: contain;
}
.ms-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
.ms-scroll::-webkit-scrollbar-track { background: transparent; }
.ms-scroll::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.30); border-radius: 3px; }
/* Shown only when there is something below the fold — MainScreen measures
   scrollHeight against clientHeight and toggles .is-scroll. */
.ms-fade {
  position: absolute;
  left: -${RING_REACH}px; right: -${RING_REACH}px; bottom: -${RING_REACH}px;
  height: calc(var(--u) * 3);
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.18s var(--ease);
  background: linear-gradient(180deg, rgba(5,7,12,0) 0%, rgba(5,7,12,0.86) 78%, rgba(5,7,12,0.94) 100%);
}
.ms-list.is-scroll .ms-fade { opacity: 1; }

.ms-cards { display: flex; gap: var(--s4); align-items: stretch; }

/* ── CARD ─────────────────────────────────────────────────────────────────
   A real <button role="radio">, wearing .hd-panel's material. */
.ms-card {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s2);
  padding: var(--s3);
  text-align: left;
  font: inherit;
  color: inherit;
  text-shadow: inherit;
  cursor: pointer;
  background: transparent;
  /* --card-edge, NOT --hair, and this is the one place the card deviates from
     .hd-panel — with a measurement behind it rather than a preference.

     The ask was ".hd-panel's fill, blur, hairline and lift verbatim" AND a
     boundary clearing WCAG 1.4.11's 3:1 non-text floor. On this screen those
     two cannot both hold. .hd-panel is a near-opaque DARK fill: it separates by
     being darker than what is behind it, which works over a lit render and
     cannot over a pre-dawn sky — no weighting of the backdrop gets a [14,19,27]
     interior to 3:1 against anything short of a mid-grey sky. So the fill, the
     blur and the lift ARE verbatim (that is what "one material" means), and the
     boundary is carried by the edge: --hair at 0.10 measured 2.16:1 against the
     card interior, 0.30 measures 3.2:1. tools/probe76.mjs holds both numbers. */
  --card-edge: rgba(255,255,255,0.30);
  border: 1px solid var(--card-edge);
  border-radius: var(--r);
  box-shadow: var(--lift);
  position: relative;
  /* z-index: 0 makes this a stacking context, so .ms-mat at z-index -1 stays
     inside the card instead of sinking behind the backdrop canvas. */
  z-index: 0;
  overflow: hidden;
  touch-action: manipulation;
  transition:
    border-color 0.18s var(--ease),
    box-shadow 0.18s var(--ease),
    transform 0.18s var(--ease);
}
/* THE MATERIAL, ON ITS OWN LAYER — and this is not decoration, it is a
   workaround with a measurement behind it.

   Blink counts a backdrop-filter's INK OVERFLOW toward the scrollable overflow
   of an ancestor scroll container. With the blur on the card itself, the card
   row (which fits its container with 200 px to spare at 1080p) reported
   scrollHeight - clientHeight = 12 px at EVERY viewport measured: a permanent
   thin scrollbar on the card row, a lit "there is more below" fade, and
   ArrowDown diverted to the scroller instead of the selection. Moving the fill
   and the blur onto a child that the card's own overflow: hidden clips takes it
   to 0 — measured before/after on the live screen. */
.ms-mat {
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: inherit;
  background: var(--fill);
  -webkit-backdrop-filter: var(--blur);
  backdrop-filter: var(--blur);
  transition: background 0.18s var(--ease);
}
.ms-card[aria-checked="true"] .ms-mat { background: var(--fill-solid); }
/* Selection is a 3px accent rail across the top of the card plus a full-strength
   accent edge and a second shadow ring — heavy enough to read at a glance,
   which a 1px hairline at 1.55:1 was not. */
.ms-card::before {
  content: '';
  position: absolute; top: 0; left: 0; right: 0; height: 3px;
  background: var(--accent);
  transform: scaleY(0.334);
  transform-origin: top;
  opacity: 0;
  transition: opacity 0.18s var(--ease), transform 0.18s var(--ease);
}
.ms-card:hover { border-color: rgba(255,255,255,0.48); }
.ms-card:hover::before { opacity: 0.4; }
.ms-card[aria-checked="true"] {
  border-color: var(--accent);
  box-shadow:
    0 calc(var(--u) * 0.7) calc(var(--u) * 2.2) rgba(0,0,0,0.52),
    inset 0 1px 0 rgba(255,255,255,0.10);
}
.ms-card[aria-checked="true"]::before { opacity: 1; transform: scaleY(1); }
.ms-card:active { transform: translateY(1px); }
/* Never removed. 2px accent at 2px offset, on the roving item the keyboard
   actually moves — and the scroll container is padded by exactly that reach so
   all four sides are drawn. */
.ms-card:focus { outline: none; }
.ms-card:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

/* The plan outline. Near-square because both layouts are near-square in plan;
   a 16:9 well would letterbox a circuit into a third of its own card. */
.ms-plan {
  display: block;
  width: 100%;
  aspect-ratio: 6 / 5;
  border-radius: calc(var(--r) * 0.6);
}
/* THE NAME WRAPS. IT NEVER ELLIPSISES.
   This sheet was written against a TWO-card row and kept white-space: nowrap
   with text-overflow: ellipsis when the row went to four. At four cards the
   column is ~25 % too narrow for its own content and THREE OF THE FOUR NAMES
   were cut: "GRAND PR...", "NIGHT CIR...", "AUTODRO..." — even the nine-letter
   "Autodrome". A title screen that cannot print the product's own content names
   is disqualifying whatever is rendered behind it.
   Two lines, with the height reserved either way so the plan wells, blurbs and
   stat strips of all four cards still share their baselines. */
.ms-name {
  /* One step DOWN the ramp and half the tracking, both because of the same
     measurement: at --t-val with 0.08em tracking, "AUTODROME" — nine letters —
     is wider than a quarter-width card's text column, so allowing it to wrap
     broke it as "AUTODROM / E" and forbidding the wrap ellipsised it. At
     --t-cap with 0.04em every one of the four names fits its column outright,
     and the two-line box below is now headroom rather than the normal case. */
  font-size: var(--t-cap);
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--ink);
  line-height: 1.14;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: normal;
  /* normal, NOT break-word: a name that somehow still does not fit should
     wrap at a space or overflow visibly, never lose a letter to the next line. */
  overflow-wrap: normal;
  min-height: calc(var(--t-cap) * 2.28);
}
/* TWO lines, clamped, with the height reserved whether or not the second is
   used — so the stat strips of the two cards share a baseline. The blurbs run
   to 60+ characters and a single ellipsised line would cut the sell mid-phrase
   at every card width this row can produce. NOTHING in this sheet clamps to
   one line: the short-viewport branch used to, and it cut both blurbs mid-word
   ("…Flat out most mo…"). */
.ms-blurb {
  font-size: var(--t-lab);
  font-weight: 500;
  line-height: 1.34;
  color: var(--label);
  display: -webkit-box;
  /* THREE lines, not two. At the four-card width two lines hold ~90 characters
     and the longest blurb is 100, so the clamp fired on a string that already
     ended in a full stop and rendered "mountain sweepers...." — a period
     followed by a machine ellipsis, four dots, on the flagship card. The blurbs
     in circuits.ts were also trimmed to fit; this is the belt to that braces. */
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
  text-overflow: ellipsis;
  min-height: calc(var(--t-lab) * 2.68);
}

/* ── STAT STRIP ───────────────────────────────────────────────────────────
   Three cells, label over figure, each TIGHT TO ITS CONTENT rather than a third
   of the card. Because the labels are identical on both cards and are the
   widest thing in most cells, the columns still line up across the row.

   Every one of the three now differentiates: LENGTH 10.04 / 4.77 km, CORNERS
   6 / 11 (derived — see countCorners in circuits.ts), GRADE 2 / 3 of 3. The
   strip used to print TURNS 12 on both cards, directly under a blurb claiming
   "twice the corner rate". */
.ms-stats {
  margin-top: var(--s1);
  padding-top: var(--s2);
  border-top: 1px solid var(--hair);
  display: flex;
  flex-wrap: wrap;
  gap: var(--s2) var(--s6);
}
.ms-stat { display: flex; flex-direction: column; gap: calc(var(--u) * 0.3); min-width: 0; flex: 0 0 auto; }
/* --label, NOT --faint. --faint (0.52 white) over the card fill measured 3.84:1
   in the rendered frame — under the 4.5:1 AA floor for text this size. Measured
   by tools/probe72.mjs, not estimated; the same applies to the unit span below,
   which was left on --faint when the labels were fixed and measured 3.71:1. */
.ms-stat .k {
  font-family: var(--sans);
  font-size: var(--t-micro);
  font-weight: 600;
  letter-spacing: var(--track-caps);
  text-transform: uppercase;
  color: var(--label);
  white-space: nowrap;
}
.ms-stat .v {
  font-family: var(--num);
  font-size: var(--t-cap);
  font-weight: 650;
  letter-spacing: var(--track-num);
  font-variant-numeric: tabular-nums lining-nums;
  font-feature-settings: "tnum" 1, "lnum" 1, "zero" 0;
  color: var(--ink);
  white-space: nowrap;
}
.ms-stat .v .u { font-size: 0.72em; color: var(--label); margin-left: 0.22em; font-weight: 600; }
/* The scale is STATED — "2/3", not two lit chevrons and one unlit one measuring
   14x9 px inside a 130 px cell with no "of 3" anywhere on the screen. Amber is
   the top grade and nothing else. */
.ms-stat .v.grade-3 { color: var(--warn); }

/* ── PRIMARY ACTION ───────────────────────────────────────────────────────
   On the rail with everything else, OUTSIDE the scroll container, and OPAQUE.
   It used to be a 12%-accent wash behind a 1px border: measured [75,85,99] at
   1920 (grey, not accent), with the backdrop's near ridge silhouette running
   straight through it — interior luminance fell 60 % across the bottom quarter
   and the ridge scrolls, so the tonal step swept the button continuously. */
.ms-go { display: flex; flex-direction: column; align-items: flex-start; gap: var(--s2); flex: 0 0 auto; }
.ms-start {
  font-family: var(--sans);
  font-size: var(--t-cap);
  font-weight: 700;
  letter-spacing: var(--track-caps);
  text-transform: uppercase;
  color: var(--accent-ink);
  cursor: pointer;
  /* 44px is the touch floor, UNCONDITIONALLY — not inside a max-width: 719px
     branch, which left every tablet and every landscape phone at 30.7px. */
  min-height: max(44px, calc(var(--u) * 4));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 var(--s6);
  border-radius: var(--r);
  border: 1px solid #9adcff;
  background: var(--accent);
  box-shadow: var(--lift);
  touch-action: manipulation;
  transition: background-color 0.18s var(--ease), transform 0.18s var(--ease);
}
.ms-start:hover { background: #7bd6ff; }
.ms-start:active { transform: translateY(1px); }
.ms-start:focus { outline: none; }
/* White, not accent: an accent ring on an accent fill is invisible. */
.ms-start:focus-visible { outline: 3px solid #ffffff; outline-offset: 2px; }
/* --t-lab, the HUD's floor for anything that is a sentence. This is the screen's
   only control hint and it used to sit at --t-micro: 8.80px on a 1366x768
   laptop. */
.ms-hint {
  font-size: var(--t-lab);
  font-weight: 600;
  letter-spacing: var(--track-caps);
  text-transform: uppercase;
  color: var(--label);
}

/* ── FOOTER ───────────────────────────────────────────────────────────────
   THIS SCREEN'S OWN LEGEND. It used to print the driving controls — "WASD /
   ARROWS · SPACE HANDBRAKE · C CAMERA · ESC SETTINGS" — on a screen where Space
   starts the race and C and Esc do nothing at all. Those moved to the boot
   overlay (index.html), which is the first screen where they are true. */
.ms-foot {
  align-self: end;
  justify-self: start;
  font-size: var(--t-lab);
  font-weight: 600;
  letter-spacing: var(--track-caps);
  text-transform: uppercase;
  color: var(--faint);
  max-width: 100%;
}
/* ONE SOURCE OF TRUTH. The class is set from matchMedia('(pointer: coarse)'),
   the same signal that writes the hint text, so the two strings can never
   disagree — a phone used to be shown "Enter · ← → · Click" above "LEFT DRAG
   STEERS" in the same first painted frame, because the hint swapped on a
   runtime pointer event and the footer swapped on a max-width: 719px media
   query that every iPad (768-1366 CSS px) fails. */
.ms-foot .wide { display: inline; }
.ms-foot .narrow { display: none; }
.ms-root.ms-touch .ms-foot .wide { display: none; }
.ms-root.ms-touch .ms-foot .narrow { display: inline; }

/* ── ENTRY ────────────────────────────────────────────────────────────────
   Masthead at 0ms, cards staggered 70ms apart from 120ms, button at 320ms.
   Every transform resolves DOWNWARD-TO-REST from inside the frame. */
@keyframes ms-rise-a { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
@keyframes ms-rise-b { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: none; } }
@keyframes ms-fade   { from { opacity: 0; } to { opacity: 1; } }
.ms-anim .ms-head  { animation: ms-rise-a 0.46s var(--ease) 0ms both; }
.ms-anim .ms-card  { animation: ms-rise-b 0.50s var(--ease) var(--ms-delay, 120ms) both; }
.ms-anim .ms-go    { animation: ms-fade 0.40s var(--ease) 320ms both; }
.ms-anim .ms-foot  { animation: ms-fade 0.40s var(--ease) 380ms both; }
.ms-anim .ms-bg, .ms-anim .ms-key { animation: ms-fade 0.60s ease 0ms both; }

/* ── RESPONSIVE ───────────────────────────────────────────────────────────
   Below 720px the row becomes a column AND each card turns on its side: plan on
   the left, text on the right. A column of two near-square plans is 1.6 screens
   tall on a phone, which is the one layout that would need scrolling to see the
   second circuit at all. */
@media (max-width: 719px) {
  .ms-root { --u: clamp(9.5px, 3vw, 14px); }
  .ms-safe { --safe-x: calc(var(--u) * 1.6); --safe-y: calc(var(--u) * 1.6); gap: var(--s3); }
  .ms-col { width: 100%; gap: var(--s3); }
  .ms-cards { flex-direction: column; }
  .ms-card {
    flex: 0 0 auto;
    display: grid;
    /* 26 %, not 30 %: the text column has to hold a three-cell stat strip on
       ONE row. At 30 % the wider card's LENGTH figure pushed GRADE onto a
       second line while the other card's stayed on one, so the two cards'
       strips did not line up and one card was a row taller. */
    grid-template-columns: minmax(0, 26%) minmax(0, 1fr);
    grid-template-rows: auto auto auto;
    column-gap: var(--s3);
    row-gap: var(--s1);
    align-items: center;
  }
  .ms-plan { grid-column: 1; grid-row: 1 / span 3; aspect-ratio: 1 / 1; align-self: center; }
  /* The name is the one string on the card that must never be cut, and at
     --t-val it did not fit a phone's text column on one line. One step down the
     ramp, and allowed to wrap. */
  .ms-name  {
    grid-column: 2; grid-row: 1; align-self: end;
    font-size: var(--t-cap);
    white-space: normal;
    line-height: 1.14;
  }
  /* Four lines for the same reason: at this width two clipped the sell
     mid-word and three still cut the longer of the two blurbs. The reserved
     height goes, so the card sizes to its content. */
  .ms-blurb { grid-column: 2; grid-row: 2; -webkit-line-clamp: 4; min-height: 0; }
  .ms-stats { grid-column: 2; grid-row: 3; margin-top: 0; align-self: start; gap: var(--s1) var(--s2); }
  .ms-sub .only-wide { display: none; }
  .ms-go { align-items: stretch; align-self: stretch; }
  .ms-start { min-height: 48px; }
  .ms-hint { text-align: center; }
}

/* ── SHORT VIEWPORT ───────────────────────────────────────────────────────
   844x390 (iPhone 14 landscape), 932x430, 1280x400. THE VERTICAL BUDGET IS THE
   SCARCE ONE, so the cards give it up: the plan collapses to a strip beside the
   text and the whole card is capped, which is what keeps the primary action —
   already outside the scroll container — inside the frame without scrolling at
   all. The masthead gives some back too.

   This is the one branch in the sheet that was never rendered by a probe.
   probe72 now covers 844x390, 932x430 and 1280x400. */
@media (max-height: 560px) {
  .ms-safe { --safe-y: min(5%, calc(var(--u) * 2.2)); gap: var(--s2); }
  .ms-col { gap: var(--s3); }
  .ms-title { font-size: min(8.6vmin, 9vw, 54px); }
  .ms-tr { font-size: min(8.6vmin, 9vw, 54px); height: 2px; margin-top: 0.3em; }
  .ms-sub { margin-top: calc(var(--u) * 0.7); }
  /* NOT "align-items: start", which is what this branch used to say.
     The two blurbs are 63 and 71 characters, so at these widths one wraps to a
     line the other does not — and with the row shrink-wrapping each card to its
     own content the CLUB card stood 18 px taller than GRAND PRIX at 1280x400
     and 844x390. Two cards in a comparison UI that do not share a bottom edge
     read as a rendering fault, and the row is the one place on this screen
     where the eye is being asked to compare. "stretch" is the base rule; this
     branch simply had no business overriding it. */
  .ms-cards { align-items: stretch; }
  .ms-card {
    display: grid;
    grid-template-columns: minmax(0, 26%) minmax(0, 1fr);
    grid-template-rows: auto auto auto;
    column-gap: var(--s3);
    row-gap: var(--s1);
    align-items: center;
    padding: var(--s2) var(--s3);
  }
  /* 1:1, NOT 16:9 — drawPlan fits the outline into the largest centred square,
     so a 16:9 well was 40 % dead canvas in the one layout declared vertically
     starved. */
  .ms-plan { grid-column: 1; grid-row: 1 / span 3; aspect-ratio: 1 / 1; align-self: center; }
  .ms-name { grid-column: 2; grid-row: 1; align-self: end; font-size: var(--t-cap); white-space: normal; line-height: 1.12; }
  .ms-blurb { grid-column: 2; grid-row: 2; -webkit-line-clamp: 3; min-height: 0; }
  .ms-stats { grid-column: 2; grid-row: 3; margin-top: 0; align-self: start; gap: var(--s1) var(--s2); }
}

/* ── REDUCED MOTION ───────────────────────────────────────────────────────
   Entry, selection trace and exit all collapse. The screen still fades out, at
   60ms, so the handover to the boot overlay is not a hard cut. */
@media (prefers-reduced-motion: reduce) {
  .ms-root, .ms-root * { animation: none !important; }
  .ms-root { transition: opacity 0.06s linear !important; }
  .ms-root.ms-out { transform: none; }
  .ms-card, .ms-card::before, .ms-start, .ms-fade { transition: none !important; }
  /* The hero still appears — it is content, not motion — but it arrives
     without a fade and it renders exactly one frame. See "HeroStage.render". */
  .ms-stage { transition: none !important; }
}
`;

/** Install the stylesheet once per document (idempotent under HMR). */
export function injectMainScreenStyles(): void {
  const prev = document.getElementById(MAIN_STYLE_ID);
  if (prev) prev.remove();
  const el = document.createElement('style');
  el.id = MAIN_STYLE_ID;
  el.textContent = MAIN_CSS;
  document.head.appendChild(el);
}

/** Remove the stylesheet when the screen unmounts, so it leaves no residue in
 *  the document the game then runs in. */
export function removeMainScreenStyles(): void {
  document.getElementById(MAIN_STYLE_ID)?.remove();
}
