#!/usr/bin/env node
/**
 * MAIN SCREEN — proof harness.
 *
 * The circuit-select screen skips itself under automation (navigator.webdriver,
 * dev builds only) so that capture.mjs and the other fifty probes keep working
 * untouched; this one forces it back on with `?menu=1` and drives it the way a
 * player would.
 *
 * What it proves, in order:
 *
 *   1. THE SCREEN RENDERS, at SEVEN viewports including the three the CSS
 *      actually branches on. The previous version covered 1920x1080, 1440x900,
 *      390x844 and 1280x720 — never a short one — so the sheet's one
 *      hand-authored `max-height` breakpoint was the one breakpoint never
 *      rendered, and it was hiding a blocker: at 844x390 the whole of START
 *      RACE sat below the clip line of a scroll container with no scrollbar and
 *      no edge fade.
 *   2. THE SILHOUETTES ARE REAL, AND THEY ARE AT ONE WORLD SCALE. Each card's
 *      plan canvas is read back with getImageData; a card whose outline failed
 *      to draw is indistinguishable from one that drew in a screenshot
 *      thumbnail. The drawn extents are also compared, because both circuits
 *      being fitted to their own box made the hero graphic state the opposite
 *      of the length printed beneath it.
 *   3. ONE LOCKUP. The menu masthead and the boot overlay's are measured in the
 *      same document and asserted identical — rect, size, weight, style,
 *      tracking, family, colour. They are declared in two files (a TS template
 *      literal and index.html) and nothing can typecheck that.
 *   4. KEYBOARD. Real key events: arrows and WASD move the selection, aria-
 *      checked and the roving tabindex follow, Home/End work, Tab is trapped
 *      inside the dialog, arrowing does not steal focus from START, and
 *      Ctrl/Meta/Alt chords are left to the browser.
 *   5. THE FOCUS RING CLOSES ON FOUR SIDES, pixel-sampled from the decoded
 *      frame at both end cards. getComputedStyle cannot see clipping, which is
 *      how a two-sided ring shipped.
 *   6. TOUCH. A real touch context: THE FIRST TAP NEVER COMMITS, a second tap
 *      on the selected card does, and the tapped card is the DEFAULT-selected
 *      one — the case the old probe never exercised, and the one that started a
 *      10 km race on first contact.
 *   7. CONTRAST, MEASURED NOT MODELLED, ON EVERY TEXT NODE. The desktop PNG is
 *      decoded here (zlib only — no new dependency) and every visible text run
 *      is scanned for its brightest and darkest pixels. A hand-picked five is
 *      how a `km` unit at 3.71:1 survived the pass that fixed the label beside
 *      it.
 *   8. THE URL CONTRACT. `?circuit=` is session-scoped and never rewrites the
 *      player's stored default; a typo falls through to the menu instead of
 *      deleting it.
 *   9. FAILURE IS VISIBLE. Two forced failures — one before the menu can even
 *      be imported, one after it hands over — must both leave something on
 *      screen rather than a black page.
 *  10. THE SELECTION REACHES THE WORLD. For each circuit: force the menu, pick
 *      it with the keyboard, press Enter, wait for the game to boot, and read
 *      back `ctx.road.circuitId` and `ctx.road.length`.
 *
 *   node tools/probe72.mjs                 # everything
 *   node tools/probe72.mjs --skip-boot     # UI only, ~40s instead of ~3min
 */
import { chromium, webkit } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const OUT = arg('out', 'shots/menu');
const URL_ = arg('url', 'http://127.0.0.1:5199/');
const SKIP_BOOT = flag('skip-boot');
mkdirSync(OUT, { recursive: true });

const report = { ok: true, checks: [], errors: [], shots: [] };
const check = (name, pass, detail) => {
  report.checks.push({ name, pass: !!pass, detail });
  if (!pass) report.ok = false;
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  — ${detail}` : ''}`);
};

// ── a 40-line PNG reader, so contrast is measured rather than asserted ───────
// Chromium writes non-interlaced 8-bit RGB/RGBA. zlib is in Node's stdlib, so
// this adds no dependency.
function decodePNG(buf) {
  let p = 8; // magic
  let w = 0, h = 0, ch = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const body = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      const depth = body[8];
      const ctype = body[9];
      if (depth !== 8) throw new Error(`bit depth ${depth} unsupported`);
      ch = ctype === 6 ? 4 : ctype === 2 ? 3 : 0;
      if (!ch) throw new Error(`colour type ${ctype} unsupported`);
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let sp = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[sp++];
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[row + x - ch] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= ch && y > 0 ? out[prev + x - ch] : 0;
      let v = raw[sp++];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[row + x] = v & 255;
    }
  }
  return { w, h, ch, data: out };
}

const srgb = (v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const lum = (r, g, b) => 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
const px = (img, x, y) => {
  const i = (y | 0) * img.w * img.ch + (x | 0) * img.ch;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
};

/** Brightest vs darkest luminance inside a box → the ratio the eye gets. */
function boxContrast(img, box) {
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(img.w, Math.round(box.x + box.w));
  const y1 = Math.min(img.h, Math.round(box.y + box.h));
  const ls = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * img.w * img.ch + x * img.ch;
      ls.push(lum(img.data[i], img.data[i + 1], img.data[i + 2]));
    }
  }
  if (ls.length < 12) return null;
  ls.sort((a, b) => a - b);
  const lo = ls[Math.floor(ls.length * 0.05)];
  const hi = ls[Math.floor(ls.length * 0.95)];
  return +(((hi + 0.05) / (lo + 0.05))).toFixed(2);
}

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

/**
 * KILL VITE'S HMR SOCKET FOR EVERY PAGE THIS PROBE OPENS.
 *
 * This probe shares one dev server with every other agent working the tree and
 * a full run is minutes long, so it reliably straddles somebody else's save.
 * Vite answers a save with a full page RELOAD, and a reload mid-run looks
 * exactly like a bug: the tap that started the race is followed by a fresh
 * menu, with the choice already in localStorage and the boot overlay never
 * revealed. That is precisely what one run reported, and it is not a defect in
 * the screen. Same technique, same reason, as tools/capture.mjs and
 * tools/probe71.mjs.
 */
const noHMR = async (target) => {
  try {
    await target.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => { /* never connect */ });
  } catch {
    /* older playwright: the flake stays possible, the probe still runs */
  }
};

const consoleErrors = [];
function watch(page, tag) {
  page.on('console', (m) => {
    if (m.type() === 'error') {
      consoleErrors.push(`[${tag}] ${m.text()}`);
      console.log(`  [page:${tag}]`, m.text());
    }
  });
  page.on('pageerror', (e) => {
    consoleErrors.push(`[${tag}] ${e.message}`);
    console.log(`  [pageerror:${tag}]`, e.message);
  });
}

const menuState = (page) =>
  page.evaluate(() => {
    const cards = [...document.querySelectorAll('.ms-card')];
    const scroll = document.querySelector('.ms-scroll');
    return {
      present: !!document.querySelector('.ms-root'),
      count: cards.length,
      selected: cards.findIndex((c) => c.getAttribute('aria-checked') === 'true'),
      checked: cards.map((c) => c.getAttribute('aria-checked')),
      tabindex: cards.map((c) => c.tabIndex),
      focused: document.activeElement ? document.activeElement.className : null,
      ids: cards.map((c) => c.dataset.id),
      names: [...document.querySelectorAll('.ms-name')].map((n) => n.textContent),
      labels: cards.map((c) => c.getAttribute('aria-label')),
      startLabel: document.querySelector('.ms-start')?.getAttribute('aria-label'),
      role: document.querySelector('.ms-cards')?.getAttribute('role'),
      hint: document.querySelector('.ms-hint')?.textContent,
      foot: document.querySelector('.ms-foot')?.innerText.trim(),
      touch: window.__menu ? window.__menu.touch : null,
      // Inked pixels per plan canvas: proof the outline actually drew. The
      // drawn extent proves the two are at ONE world scale.
      ink: [...document.querySelectorAll('.ms-plan')].map((cv) => {
        const c = cv.getContext('2d');
        if (!c || !cv.width) return -1;
        const d = c.getImageData(0, 0, cv.width, cv.height).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 24) n++;
        return n;
      }),
      inkSpan: [...document.querySelectorAll('.ms-plan')].map((cv) => {
        const c = cv.getContext('2d');
        if (!c || !cv.width) return -1;
        const d = c.getImageData(0, 0, cv.width, cv.height).data;
        let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
        for (let y = 0; y < cv.height; y++) {
          for (let x = 0; x < cv.width; x++) {
            if (d[(y * cv.width + x) * 4 + 3] > 24) {
              if (x < x0) x0 = x;
              if (x > x1) x1 = x;
              if (y < y0) y0 = y;
              if (y > y1) y1 = y;
            }
          }
        }
        return x1 < 0 ? 0 : Math.round(Math.max(x1 - x0, y1 - y0));
      }),
      // A clamped blurb or an ellipsised name is invisible in a thumbnail and
      // fatal to the copy — measure it rather than squinting at a screenshot.
      blurbClipped: [...document.querySelectorAll('.ms-blurb')].map(
        (n) => n.scrollHeight - n.clientHeight,
      ),
      nameClipped: [...document.querySelectorAll('.ms-name')].map(
        (n) => n.scrollWidth - n.clientWidth,
      ),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      // Content-based, exactly as MainScreen measures it: a backdrop-filter's
      // ink overflow inflates scrollHeight and is not content below the fold.
      canScroll: window.__menu ? window.__menu.scrollable : null,
      fadeShown:
        document.querySelector('.ms-list')?.classList.contains('is-scroll') ?? null,
      startBox: (() => {
        const b = document.querySelector('.ms-start')?.getBoundingClientRect();
        return b ? { w: +b.width.toFixed(1), h: +b.height.toFixed(1), bottom: +b.bottom.toFixed(1) } : null;
      })(),
      startInFrame: (() => {
        const b = document.querySelector('.ms-start')?.getBoundingClientRect();
        if (!b) return false;
        return b.top >= 0 && b.bottom <= window.innerHeight + 0.5;
      })(),
      // ONE RAIL: masthead, cards, action and footer must share a left edge.
      rail: ['.ms-title', '.ms-cards', '.ms-start', '.ms-foot'].map((s) => {
        const n = document.querySelector(s);
        return n ? +n.getBoundingClientRect().x.toFixed(1) : null;
      }),
      scrollPad: scroll ? getComputedStyle(scroll).paddingTop : null,
      liveRegions: document.querySelectorAll('[aria-live],[role=status],[role=alert]').length,
      // The three stat cells must sit on ONE row, and the same row on both
      // cards. At a 30 % plan column the wider card's LENGTH figure pushed
      // GRADE onto a second line while the other card's stayed on one, so the
      // strips did not line up and one card was a row taller than the other.
      statRows: [...document.querySelectorAll('.ms-stats')].map(
        (n) => new Set([...n.querySelectorAll('.ms-stat')].map(
          (c) => Math.round(c.getBoundingClientRect().top))).size,
      ),
    };
  });

// ══ 1. DESKTOP ══════════════════════════════════════════════════════════════
console.log('\n── desktop 1920x1080 ─────────────────────────────────────────');
const desk = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await noHMR(desk);
watch(desk, 'desktop');
await desk.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
await desk.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
await desk.waitForTimeout(2600); // entry animation + open trace + ms-anim removal

let s = await menuState(desk);
check('menu mounts', s.present && s.count === 4, `${s.count} cards`);
check('radiogroup role', s.role === 'radiogroup', s.role);
check('one card selected', s.checked.filter((c) => c === 'true').length === 1, s.checked.join(','));
check(
  'roving tabindex',
  s.tabindex.filter((t) => t === 0).length === 1 && s.tabindex.includes(-1),
  s.tabindex.join(','),
);
check('selected card holds focus', s.focused && s.focused.includes('ms-card'), s.focused);
check('plan outlines drew', s.ink.every((n) => n > 500), s.ink.join(' / '));
check('no horizontal overflow', s.overflowX <= 0, `${s.overflowX}px`);
check('cards fit without scrolling', s.canScroll === false, `canScroll=${s.canScroll}`);
check('scroll affordance is off when nothing is clipped', s.fadeShown === false);
check('aria-labels carry the stats', s.labels.every((l) => /corners/.test(l) && /grade/.test(l)));
check('no name is ellipsised', s.nameClipped.every((d) => d <= 1), s.nameClipped.join(' / '));
check('no blurb is clamped', s.blurbClipped.every((d) => d <= 1), s.blurbClipped.join(' / '));
check('a live region exists', s.liveRegions >= 1, `${s.liveRegions}`);
check(
  'START names the circuit it will start',
  /Ashcombe/.test(s.startLabel || '') && /Ashcombe/.test(s.hint || ''),
  `${s.startLabel} / ${s.hint}`,
);
check(
  'cards carry the layout name, not the venue twice',
  s.names.join('|') === 'Grand Prix|Club|Night Circuit|Autodrome',
  s.names.join(' / '),
);
// ONE RAIL — masthead, card row, primary action and footer on one left edge.
check(
  'one rail: masthead / cards / action / footer share a left edge',
  s.rail.every((x) => x !== null && Math.abs(x - s.rail[0]) <= 1),
  s.rail.join(' / '),
);
// The silhouettes must be at ONE world scale: Ashcombe GP spans 2778 m and the
// Club 1568 m, so the Club must draw at 56.4 % +/- 4 % of the GP's extent.
const spanRatio = s.inkSpan[1] / s.inkSpan[0];
check(
  'plans share one world scale',
  Math.abs(spanRatio - 0.564) < 0.06,
  `${s.inkSpan.join(' / ')} px  → ratio ${spanRatio.toFixed(3)} (world 0.564)`,
);
report.circuits = s.ids;
report.names = s.names;
report.inkSpan = s.inkSpan;

// The stat strip must differentiate: every compared figure differs.
const stats = await desk.evaluate(() =>
  [...document.querySelectorAll('.ms-card')].map((c) =>
    [...c.querySelectorAll('.ms-stat')].map((n) => n.innerText.replace(/\s+/g, ' ').trim()),
  ),
);
report.stats = stats;
check(
  'no stat column is identical on both cards',
  stats[0].every((v, i) => v !== stats[1][i]),
  JSON.stringify(stats),
);
check('the stat strip is one row on both cards', s.statRows.every((r) => r === 1),
  s.statRows.join(' / '));
check(
  'the grade scale is stated on screen',
  stats[0].some((v) => /\/3/.test(v)),
  stats[0].join(' | '),
);

await desk.screenshot({ path: join(OUT, 'menu-desktop.png') });
report.shots.push('menu-desktop.png');

// ── 3. ONE LOCKUP ───────────────────────────────────────────────────────────
// The menu masthead and the boot overlay's are the same lockup declared in two
// files. Measure both in the same document; nothing else can catch a drift.
console.log('\n── masthead lockup (menu vs boot overlay) ────────────────────');
const lock = await desk.evaluate(() => {
  const pick = (sel) => {
    const n = document.querySelector(sel);
    if (!n) return null;
    const cs = getComputedStyle(n);
    // Element box for the ANCHOR (where the lockup is placed), range rect for
    // the RUN (how wide the glyphs actually are).
    const e = n.getBoundingClientRect();
    const r = document.createRange();
    r.selectNodeContents(n);
    const b = r.getBoundingClientRect();
    return {
      x: +e.x.toFixed(1), y: +e.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1),
      size: cs.fontSize, weight: cs.fontWeight, style: cs.fontStyle,
      track: cs.letterSpacing, family: cs.fontFamily, colour: cs.color,
      transform: cs.textTransform,
    };
  };
  return { menu: pick('.ms-title'), boot: pick('#boot .t') };
});
report.lockup = lock;
const same = (k) => lock.menu && lock.boot && lock.menu[k] === lock.boot[k];
check('lockup: same font-size', same('size'), `${lock.menu?.size} vs ${lock.boot?.size}`);
check('lockup: same weight', same('weight'), `${lock.menu?.weight} vs ${lock.boot?.weight}`);
check('lockup: same style', same('style'), `${lock.menu?.style} vs ${lock.boot?.style}`);
check('lockup: same tracking', same('track'), `${lock.menu?.track} vs ${lock.boot?.track}`);
check('lockup: same family', same('family'));
check('lockup: same colour', same('colour'), `${lock.menu?.colour} vs ${lock.boot?.colour}`);
check(
  'lockup: same position and run width',
  lock.menu && lock.boot &&
    Math.abs(lock.menu.x - lock.boot.x) <= 1 &&
    Math.abs(lock.menu.y - lock.boot.y) <= 1 &&
    Math.abs(lock.menu.w - lock.boot.w) <= 1,
  `menu ${lock.menu?.x},${lock.menu?.y} ${lock.menu?.w}px  vs  boot ${lock.boot?.x},${lock.boot?.y} ${lock.boot?.w}px`,
);
// Tracking ceiling: hudStyles caps the whole product at 0.08em.
const trackEm = parseFloat(lock.menu.track) / parseFloat(lock.menu.size);
check('lockup: tracking within the product ceiling', trackEm <= 0.0801, `${trackEm.toFixed(3)}em`);
// The masthead must be the largest thing in the frame.
const sizes = await desk.evaluate(() => {
  const g = (sel) => {
    const n = document.querySelector(sel);
    return n ? parseFloat(getComputedStyle(n).fontSize) : null;
  };
  return { title: g('.ms-title'), name: g('.ms-name'), start: g('.ms-start'),
    hint: g('.ms-hint'), foot: g('.ms-foot'), statLabel: g('.ms-stat .k'),
    statValue: g('.ms-stat .v'), blurb: g('.ms-blurb'), sub: g('.ms-sub') };
});
report.fontSizes = sizes;
check('masthead is the hero', sizes.title >= sizes.name * 2.5,
  `title ${sizes.title}px vs card name ${sizes.name}px (${(sizes.title / sizes.name).toFixed(2)}x)`);
// --t-lab is the floor for running text; --t-micro is column headers only.
check('hint and footer are at the type floor, not below it',
  sizes.hint >= sizes.statLabel * 1.3 && sizes.foot >= sizes.statLabel * 1.3,
  `hint ${sizes.hint}, foot ${sizes.foot}, statLabel ${sizes.statLabel}`);

// ── 4. KEYBOARD ─────────────────────────────────────────────────────────────
console.log('\n── keyboard ──────────────────────────────────────────────────');
const before = s.selected;
await desk.keyboard.press('ArrowRight');
await desk.waitForTimeout(140);
let k = await menuState(desk);
check('ArrowRight moves selection', k.selected === (before + 1) % 2, `${before} → ${k.selected}`);
check('tabindex follows selection', k.tabindex[k.selected] === 0, k.tabindex.join(','));
check('focus follows selection', k.focused && k.focused.includes('ms-card'), k.focused);
// :focus-visible is conditional, and computed style reflects whether it matched.
const ring = await desk.evaluate(() => {
  const cs = getComputedStyle(document.activeElement);
  return { w: cs.outlineWidth, style: cs.outlineStyle, color: cs.outlineColor, offset: cs.outlineOffset };
});
check('keyboard focus ring is drawn', parseFloat(ring.w) >= 2 && ring.style !== 'none',
  JSON.stringify(ring));

// THE TRACE. The screen's one moment of delight, and the only thing here that a
// screenshot cannot show. Read ONE canvas rather than the whole menuState: the
// full state read walks every pixel of both plan canvases twice, which is
// hundreds of milliseconds and would land the "mid-trace" sample after the
// 1100ms sweep had finished.
const inkOf = (i) =>
  desk.evaluate((idx) => {
    const cv = document.querySelectorAll('.ms-plan')[idx];
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let j = 3; j < d.length; j += 4) if (d[j] > 24) n++;
    return n;
  }, i);
// Sample the WHOLE sweep and keep the minimum, rather than betting on one
// wall-clock delay landing inside it. A single sample at +200ms is fragile:
// under load (a dozen contexts open, an AudioContext being constructed on the
// same main thread) the sample can land after the 1100ms sweep has finished and
// the check then reports a trace that "snapped" when it did not.
await desk.keyboard.press('ArrowLeft');
await desk.waitForTimeout(60);
await desk.keyboard.press('ArrowRight');
let mid = Infinity;
for (let i = 0; i < 16; i++) {
  const v = await inkOf(k.selected);
  if (v < mid) mid = v;
  await desk.waitForTimeout(45);
}
await desk.waitForTimeout(1400); // let the 1100ms trace finish before shooting
await desk.screenshot({ path: join(OUT, 'menu-desktop-club.png') });
report.shots.push('menu-desktop-club.png');
const traced = await menuState(desk);
check(
  'selected outline is the brighter one',
  traced.ink[traced.selected] > traced.ink[1 - traced.selected] * 0.9,
  traced.ink.join(' / '),
);
check(
  'selection traces the lap rather than snapping',
  mid > 0 && mid < traced.ink[traced.selected] * 0.9,
  `${mid} inked mid-trace → ${traced.ink[traced.selected]} settled`,
);

await desk.keyboard.press('ArrowLeft');
await desk.waitForTimeout(120);
k = await menuState(desk);
check('ArrowLeft moves back', k.selected === before, `→ ${k.selected}`);
await desk.keyboard.press('End');
await desk.waitForTimeout(80);
check('End selects the last circuit', (await menuState(desk)).selected === s.count - 1);
await desk.keyboard.press('Home');
await desk.waitForTimeout(80);
check('Home selects the first circuit', (await menuState(desk)).selected === 0);
// WASD is wired, so nothing on this screen can advertise a key that is dead.
await desk.keyboard.press('d');
await desk.waitForTimeout(80);
const dSel = (await menuState(desk)).selected;
await desk.keyboard.press('a');
await desk.waitForTimeout(80);
const aSel = (await menuState(desk)).selected;
await desk.keyboard.press('s');
await desk.waitForTimeout(80);
const sSel = (await menuState(desk)).selected;
await desk.keyboard.press('w');
await desk.waitForTimeout(80);
const wSel = (await menuState(desk)).selected;
check('W A S D all move the selection', dSel === 1 && aSel === 0 && sSel === 1 && wSel === 0,
  `d→${dSel} a→${aSel} s→${sSel} w→${wSel}`);

// BROWSER AND OS CHORDS ARE NOT OURS. Cmd+Left/Right is Back/Forward on macOS,
// Cmd+D is bookmark; all three used to be swallowed and repurposed.
await desk.keyboard.press('Home');
await desk.waitForTimeout(60);
const chord = [];
for (const combo of ['Control+d', 'Meta+ArrowRight', 'Control+a', 'Alt+ArrowRight']) {
  await desk.keyboard.press(combo);
  await desk.waitForTimeout(60);
  chord.push((await menuState(desk)).selected);
}
check('modifier chords are left to the browser', chord.every((v) => v === 0), chord.join(','));

// TAB IS TRAPPED. role=dialog aria-modal=true has to mean something.
await desk.evaluate(() => document.querySelectorAll('.ms-card')[0].focus());
const tabOrder = [];
for (let i = 0; i < 4; i++) {
  await desk.keyboard.press('Tab');
  await desk.waitForTimeout(70);
  tabOrder.push(await desk.evaluate(() => document.activeElement.className || document.activeElement.tagName));
}
check('Tab is trapped inside the dialog',
  tabOrder.every((c) => /ms-card|ms-start/.test(c)) &&
    tabOrder.some((c) => /ms-start/.test(c)) && tabOrder.some((c) => /ms-card/.test(c)),
  tabOrder.join(' → '));

// Arrowing while START is focused must not yank focus back into the card row.
await desk.evaluate(() => document.querySelector('.ms-start').focus());
await desk.keyboard.press('ArrowRight');
await desk.waitForTimeout(90);
const afterArrow = await desk.evaluate(() => ({
  active: document.activeElement.className,
  selected: [...document.querySelectorAll('.ms-card')].findIndex((c) => c.getAttribute('aria-checked') === 'true'),
}));
check('arrowing does not steal focus from START',
  /ms-start/.test(afterArrow.active) && afterArrow.selected === 1,
  JSON.stringify(afterArrow));

// ── 5. THE FOCUS RING, PIXEL-SAMPLED ON FOUR SIDES ──────────────────────────
console.log('\n── focus ring (decoded frame, four sides, both end cards) ────');
// Tab back into the card row first: the previous test deliberately left focus
// on START, and arrowing from there must NOT move it (that is the fix), so
// Home/End alone would sample a card that has no ring because it has no focus.
await desk.keyboard.press('Tab');
await desk.waitForTimeout(120);
check('Tab returns focus to the card row',
  /ms-card/.test(await desk.evaluate(() => document.activeElement.className)));
for (const cardIdx of [0, s.count - 1]) {
  await desk.keyboard.press(cardIdx === 0 ? 'Home' : 'End');
  await desk.waitForTimeout(220);
  const box = await desk.evaluate((i) => {
    const b = document.querySelectorAll('.ms-card')[i].getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  }, cardIdx);
  const shot = decodePNG(await desk.screenshot());
  const isAccent = (x, y) => {
    const [r, g, bb] = px(shot, x, y);
    return Math.abs(r - 78) < 46 && Math.abs(g - 198) < 46 && Math.abs(bb - 255) < 46;
  };
  // outline: 2px at offset 2 → the ring occupies 2..4px outside the border box
  const sides = {
    top: isAccent(box.x + box.w / 2, box.y - 3),
    bottom: isAccent(box.x + box.w / 2, box.y + box.h + 3),
    left: isAccent(box.x - 3, box.y + box.h / 2),
    right: isAccent(box.x + box.w + 3, box.y + box.h / 2),
  };
  check(`focus ring closes on four sides (card ${cardIdx})`,
    Object.values(sides).every(Boolean), JSON.stringify(sides));
  if (cardIdx === 0) {
    await desk.screenshot({ path: join(OUT, 'menu-focus-ring.png') });
    report.shots.push('menu-focus-ring.png');
  }
}

// ── 7. CONTRAST, EVERY TEXT NODE, from the decoded desktop PNG ──────────────
console.log('\n── contrast (every visible text run, measured from the frame) ─');
await desk.keyboard.press('Home');
await desk.waitForTimeout(1600);
const png = decodePNG(await desk.screenshot());
const runs = await desk.evaluate(() => {
  const out = [];
  const root = document.querySelector('.ms-root');
  for (const n of root.querySelectorAll('*')) {
    let text = '';
    for (const c of n.childNodes) if (c.nodeType === 3) text += c.textContent;
    if (!text.trim()) continue;
    const cs = getComputedStyle(n);
    if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
    const r = document.createRange();
    r.selectNodeContents(n);
    const b = r.getBoundingClientRect();
    const e = n.getBoundingClientRect();
    // intersect with the element box so a clamped run is not measured outside
    // its own clip
    const x = Math.max(b.x, e.x), y = Math.max(b.y, e.y);
    const w = Math.min(b.right, e.right) - x, h = Math.min(b.bottom, e.bottom) - y;
    if (w < 4 || h < 4) continue;
    out.push({
      sel: `${n.tagName.toLowerCase()}.${(n.className || '').toString().split(' ')[0]}`,
      text: text.trim().slice(0, 26),
      x, y, w, h,
      size: parseFloat(cs.fontSize),
      weight: parseInt(cs.fontWeight, 10) || 400,
    });
  }
  return out;
});
report.contrast = [];
let contrastFails = 0;
for (const r of runs) {
  const ratio = boxContrast(png, r);
  // 4.5:1 is the WCAG AA body threshold; 3:1 covers large text (>=24px, or
  // >=18.66px bold).
  const large = r.size >= 24 || (r.size >= 18.66 && r.weight >= 700);
  const floor = large ? 3 : 4.5;
  const pass = ratio !== null && ratio >= floor;
  if (!pass) contrastFails++;
  report.contrast.push({ ...r, ratio, floor, pass });
  console.log(
    `  ${pass ? 'ok  ' : 'LOW '} ${String(ratio).padStart(6)}:1  (floor ${floor})  ` +
      `${r.size.toFixed(1)}px w${r.weight}  ${r.sel}  "${r.text}"`,
  );
}
check(`contrast: every text run clears AA (${runs.length} runs)`, contrastFails === 0,
  `${contrastFails} below floor`);

// ── reduced motion ──────────────────────────────────────────────────────────
console.log('\n── reduced motion ────────────────────────────────────────────');
const rm = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
await noHMR(rm);
watch(rm, 'reduced-motion');
await rm.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
await rm.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
await rm.waitForTimeout(400);
const rmState = await rm.evaluate(() => {
  const c = document.querySelector('.ms-card');
  return {
    animated: document.querySelector('.ms-root').classList.contains('ms-anim'),
    anim: getComputedStyle(c).animationName,
  };
});
check('reduced motion drops the entry animation', !rmState.animated && rmState.anim === 'none',
  JSON.stringify(rmState));
// THE LOOP MUST IDLE. Under reduce the backdrop is provably static and no card
// is dirty, so a rAF that keeps rescheduling is pure waste.
const rafRate = await rm.evaluate(
  () =>
    new Promise((res) => {
      let n = 0;
      const t0 = performance.now();
      const f = () => {
        n++;
        if (performance.now() - t0 < 900) requestAnimationFrame(f);
        else res(Math.round((n / (performance.now() - t0)) * 1000));
      };
      requestAnimationFrame(f);
    }),
);
const menuRaf = await rm.evaluate(() => {
  // Count only frames the MENU schedules: monkeypatch rAF and see whether the
  // menu re-arms without any input.
  let n = 0;
  const orig = window.requestAnimationFrame;
  window.requestAnimationFrame = (cb) => {
    n++;
    return orig(cb);
  };
  return new Promise((res) =>
    setTimeout(() => {
      window.requestAnimationFrame = orig;
      res(n);
    }, 900),
  );
});
check('the loop idles under reduced motion', menuRaf <= 2,
  `${menuRaf} menu-scheduled rAF in 900ms (browser can do ${rafRate}/s)`);
await rm.screenshot({ path: join(OUT, 'menu-reduced-motion.png') });
report.shots.push('menu-reduced-motion.png');
await rm.close();

// ══ VIEWPORT SWEEP ══════════════════════════════════════════════════════════
// The three short cases are the branch that had never been rendered, and the
// two tablets are where an unconditional 44px floor and a pointer-keyed legend
// have to hold.
console.log('\n── viewport sweep ────────────────────────────────────────────');
const VIEWS = [
  { name: 'landscape-844x390', w: 844, h: 390, touch: true, mobile: true },
  { name: 'landscape-932x430', w: 932, h: 430, touch: true, mobile: true },
  { name: 'short-1280x400', w: 1280, h: 400, touch: false },
  { name: 'tablet-768x1024', w: 768, h: 1024, touch: true },
  { name: 'tablet-1024x768', w: 1024, h: 768, touch: true },
  { name: 'laptop-1366x768', w: 1366, h: 768, touch: false },
];
report.viewports = {};
for (const v of VIEWS) {
  const c = await browser.newContext({
    viewport: { width: v.w, height: v.h },
    hasTouch: !!v.touch,
    isMobile: !!v.mobile,
    deviceScaleFactor: 1,
  });
await noHMR(c);
  const p = await c.newPage();
  watch(p, v.name);
  await p.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
  await p.waitForTimeout(2200);
  const st = await menuState(p);
  report.viewports[v.name] = st;
  await p.screenshot({ path: join(OUT, `menu-${v.name}.png`) });
  report.shots.push(`menu-${v.name}.png`);
  check(`${v.name}: START RACE is in frame`, st.startInFrame,
    `bottom ${st.startBox?.bottom} of ${v.h}`);
  check(`${v.name}: START clears the 44px touch floor`, st.startBox && st.startBox.h >= 44,
    `${st.startBox?.h}px`);
  check(`${v.name}: no blurb is clamped`, st.blurbClipped.every((d) => d <= 1),
    st.blurbClipped.join(' / '));
  check(`${v.name}: no name is ellipsised`, st.nameClipped.every((d) => d <= 1),
    st.nameClipped.join(' / '));
  check(`${v.name}: no horizontal overflow`, st.overflowX <= 0, `${st.overflowX}px`);
  check(`${v.name}: plan outlines drew`, st.ink.every((n) => n > 200), st.ink.join(' / '));
  // The legend is keyed off the POINTER, never off viewport width.
  const wantsTouch = !!v.touch;
  check(`${v.name}: legend matches the pointer, not the width`,
    wantsTouch ? /TAP/i.test(st.foot) : /SELECT/i.test(st.foot) && !/TAP/i.test(st.foot),
    `${wantsTouch ? 'coarse' : 'fine'} → "${st.foot}"`);
  check(`${v.name}: the stat strip is one row on both cards`,
    st.statRows.every((r) => r === 1), st.statRows.join(' / '));
  check(`${v.name}: nothing is clipped without an affordance`,
    st.canScroll === false || st.fadeShown === true,
    `canScroll=${st.canScroll} fade=${st.fadeShown}`);
  await c.close();
}

// ══ 6. PHONE, WITH REAL TOUCH ═══════════════════════════════════════════════
console.log('\n── phone 390x844, touch ──────────────────────────────────────');
const phoneCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 1,
});
await noHMR(phoneCtx);
const phone = await phoneCtx.newPage();
watch(phone, 'phone');
await phone.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
await phone.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
await phone.waitForTimeout(2200);
let ps = await menuState(phone);
check('phone: menu mounts', ps.present && ps.count === 4);
check('phone: START RACE is pinned inside the viewport', ps.startInFrame,
  `bottom ${ps.startBox?.bottom} of 844`);
check('phone: four-card list scrolls with a visible affordance',
  ps.canScroll === true && ps.fadeShown === true,
  `canScroll=${ps.canScroll} fade=${ps.fadeShown}`);
check('phone: no horizontal overflow', ps.overflowX <= 0, `${ps.overflowX}px`);
check('phone: plan outlines drew', ps.ink.every((n) => n > 300), ps.ink.join(' / '));
check('phone: no name is ellipsised', ps.nameClipped.every((d) => d <= 1), ps.nameClipped.join(' / '));
check('phone: no blurb is clamped', ps.blurbClipped.every((d) => d <= 1), ps.blurbClipped.join(' / '));
check('phone: touch legend from the first painted frame', /TAP/i.test(ps.foot), ps.foot);
check('phone: the stat strip is one row on both cards', ps.statRows.every((r) => r === 1),
  ps.statRows.join(' / '));
check('phone: touch mode detected from (pointer: coarse), not a tap', ps.touch === true);
const tapTarget = await phone.evaluate(() => {
  const r = document.querySelectorAll('.ms-card')[1].getBoundingClientRect();
  const b = document.querySelector('.ms-start').getBoundingClientRect();
  return { card: { w: r.width, h: r.height }, start: { w: b.width, h: b.height } };
});
check('phone: touch targets clear 44px', tapTarget.card.h >= 44 && tapTarget.start.h >= 44,
  `card ${Math.round(tapTarget.card.h)}px, start ${Math.round(tapTarget.start.h)}px`);
await phone.screenshot({ path: join(OUT, 'menu-phone.png') });
report.shots.push('menu-phone.png');

// THE BLOCKER: the FIRST tap lands on the card that is ALREADY selected — the
// default, top of the list — and must NOT start the race.
const defaultId = ps.ids[ps.selected];
await phone.tap(`.ms-card[data-id="${defaultId}"]`);
await phone.waitForTimeout(450);
const afterFirstTap = await phone.evaluate(() => ({
  menu: !!document.querySelector('.ms-root'),
  stored: localStorage.getItem('horizondrive.circuit'),
  boot: document.getElementById('boot').classList.contains('up'),
}));
check('phone: the FIRST tap on the selected card does not start',
  afterFirstTap.menu && afterFirstTap.stored === null,
  JSON.stringify(afterFirstTap));

// second tap on the SAME card starts
await phone.tap(`.ms-card[data-id="${defaultId}"]`);
await phone.waitForTimeout(800);
const gone = await phone.evaluate(() => ({
  menu: !!document.querySelector('.ms-root'),
  bootUp: document.getElementById('boot').classList.contains('up'),
  bootAria: document.getElementById('boot').getAttribute('aria-hidden'),
  stored: localStorage.getItem('horizondrive.circuit'),
}));
check('phone: the second tap starts', !gone.menu, JSON.stringify(gone));
check('phone: boot overlay revealed', gone.bootUp);
check('phone: boot overlay re-enters the a11y tree', gone.bootAria === null, String(gone.bootAria));
check('phone: choice persisted', gone.stored === defaultId, gone.stored);
await phoneCtx.close();

// A second phone context for the tap-to-select path (unselected card first).
const p2ctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1,
});
await noHMR(p2ctx);
const p2 = await p2ctx.newPage();
watch(p2, 'phone2');
await p2.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
await p2.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
await p2.waitForTimeout(1600);
await p2.tap('.ms-card[data-id="ashcombe-club"]');
await p2.waitForTimeout(250);
const sel2 = await menuState(p2);
check('phone: tap selects', sel2.selected === 1, `selected ${sel2.selected}`);
check('phone: the hint names the newly selected circuit', /Club/.test(sel2.hint || ''), sel2.hint);
await p2.screenshot({ path: join(OUT, 'menu-phone-selected.png') });
report.shots.push('menu-phone-selected.png');
// START RACE, the explicit path, must work with no double-tap ritual at all.
await p2.tap('.ms-start');
await p2.waitForTimeout(800);
const via = await p2.evaluate(() => ({
  menu: !!document.querySelector('.ms-root'),
  stored: localStorage.getItem('horizondrive.circuit'),
}));
check('phone: START RACE starts the selected circuit', !via.menu && via.stored === 'ashcombe-club',
  JSON.stringify(via));
await p2ctx.close();

// ══ 8. THE URL CONTRACT ═════════════════════════════════════════════════════
console.log('\n── ?circuit= contract ────────────────────────────────────────');
{
  // a typo must fall through to the menu, not delete it
  const c = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await noHMR(c);
  const p = await c.newPage();
  await p.goto(`${URL_}?circuit=ashcombe-clb&menu=1`, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 }).catch(() => {});
  const r1 = await p.evaluate(() => !!document.querySelector('.ms-root'));
  check('?circuit= typo with menu=1 still shows the menu', r1);
  await c.close();

  const c2 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await noHMR(c2);
  const p2b = await c2.newPage();
  await p2b.addInitScript(() => {
    try { localStorage.setItem('horizondrive.circuit', 'ashcombe-gp'); } catch { /* private mode */ }
  });
  await p2b.goto(`${URL_}?circuit=ashcombe-club&menu=1`, { waitUntil: 'domcontentloaded' });
  await p2b.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
  await p2b.waitForTimeout(400);
  const r2 = await p2b.evaluate(() => ({
    selected: window.__menu.selected,
    stored: localStorage.getItem('horizondrive.circuit'),
  }));
  check('?circuit= selects for the session', r2.selected === 'ashcombe-club', r2.selected);
  check('?circuit= does NOT rewrite the stored default', r2.stored === 'ashcombe-gp', r2.stored);
  await c2.close();
}

// ══ 9. FAILURE IS VISIBLE ═══════════════════════════════════════════════════
console.log('\n── failure paths ─────────────────────────────────────────────');
{
  // (a) the module graph itself fails: main() never runs, so nothing but the
  //     HTML can paint. This is the black-page regression.
  const c = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await noHMR(c);
  const p = await c.newPage();
  await p.route('**/src/ui/MainScreen.ts*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript',
      body: 'throw new Error("probe72: forced module-evaluation failure");' }));
  await p.goto(URL_, { waitUntil: 'load' });
  await p.waitForTimeout(700);
  const dead = await p.evaluate(() => {
    const b = document.getElementById('boot');
    const t = document.querySelector('#boot .t');
    return {
      opacity: getComputedStyle(b).opacity,
      title: t ? t.textContent.trim() : null,
      titleVisible: t ? t.getBoundingClientRect().width > 40 : false,
      fcp: (performance.getEntriesByType('paint').find((e) => e.name === 'first-contentful-paint') || {})
        .startTime ?? null,
    };
  });
  check('a failed module graph still paints the title card',
    dead.opacity === '1' && dead.titleVisible && /Horizon/i.test(dead.title || ''),
    JSON.stringify(dead));
  check('first-contentful-paint happens without JS', dead.fcp !== null && dead.fcp < 2000,
    `${dead.fcp === null ? 'null' : Math.round(dead.fcp) + 'ms'}`);
  await p.screenshot({ path: join(OUT, 'boot-module-failure.png') });
  report.shots.push('boot-module-failure.png');
  await c.close();
}
{
  // (b) a failure inside main(): the catch has to reveal the overlay before it
  //     writes into it.
  const c = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await noHMR(c);
  const p = await c.newPage();
  // Poison ONE lookup main() makes after the menu resolves. Replacing a module
  // instead would fail at LINK time (any missing export another module imports
  // kills the whole graph), which tests case (a) again rather than the catch.
  await p.addInitScript(() => {
    const orig = document.getElementById.bind(document);
    document.getElementById = (id) => {
      if (id === 'app') throw new Error('probe72: forced boot failure');
      return orig(id);
    };
  });
  await p.goto(URL_, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(2500);
  const failed = await p.evaluate(() => {
    const b = document.getElementById('boot');
    const st = document.getElementById('boot-status');
    return {
      opacity: getComputedStyle(b).opacity,
      up: b.classList.contains('up'),
      aria: b.getAttribute('aria-hidden'),
      text: st.textContent,
      colour: getComputedStyle(st).color,
      menuGone: !document.querySelector('.ms-root'),
    };
  });
  check('a boot failure is visible, not painted at zero alpha',
    failed.opacity === '1' && /failed to start/.test(failed.text) && failed.aria === null,
    JSON.stringify(failed));
  await p.screenshot({ path: join(OUT, 'boot-runtime-failure.png') });
  report.shots.push('boot-runtime-failure.png');
  await c.close();
}
{
  // (c) an element list edited down to nothing must not white-screen the game:
  //     validateCircuit CAN throw and the module-load loop must catch it.
  const c = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await noHMR(c);
  const p = await c.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  await p.goto(`${URL_}?menu=0`, { waitUntil: 'domcontentloaded' });
  const guarded = await p.evaluate(async () => {
    const m = await import('/src/world/circuits.ts');
    let threw = false;
    try {
      // integrateLayout dereferences circuit[circuit.length - 1].hw
      m.validateCircuit.call(null, 'nope');
      // the real hazard: an empty element list
      m.integrateLayout([], [], false);
    } catch {
      threw = true;
    }
    return { threw, cornerCounts: m.CIRCUITS.map((x) => x.corners) };
  });
  check('an empty element list still throws (so the guard is load-bearing)', guarded.threw);
  check('the catalogue validated at module load without a page error', errs.length === 0,
    errs.join(' | '));
  check('derived corner counts differ between the layouts',
    guarded.cornerCounts[0] !== guarded.cornerCounts[1], guarded.cornerCounts.join(' / '));
  report.corners = guarded.cornerCounts;
  await c.close();
}

// ══ WEBKIT: THE ONE PLATFORM WITH A DIFFERENT FOCUS MODEL ═══════════════════
//
// Chromium focuses a <button> on mousedown, so `activeElement` followed a click
// by accident even when nothing asked it to. Safari — and therefore every
// browser on iOS and iPadOS — does not, which would leave the roving
// `tabIndex = 0` on a card that is not the focused element until the next arrow
// press self-healed it. That was previously reported as "NOT VERIFIED HERE:
// playwright's webkit build is not installed on this machine". It is now.
console.log('\n── webkit (Safari focus model) ───────────────────────────────');
try {
  const wk = await webkit.launch({ headless: true });
  const wp = await wk.newPage({ viewport: { width: 1440, height: 900 } });
  await noHMR(wp);
  watch(wp, 'webkit');
  await wp.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
  await wp.waitForFunction('!!window.__menu', null, { timeout: 60000, polling: 100 });
  await wp.waitForTimeout(2400);
  const wkMount = await wp.evaluate(() => ({
    cards: document.querySelectorAll('.ms-card').length,
    selected: window.__menu.selected,
  }));
  check('webkit: the menu mounts', wkMount.cards === 4, JSON.stringify(wkMount));
  await wp.click('.ms-card[data-id="ashcombe-club"]');
  await wp.waitForTimeout(250);
  const wkClick = await wp.evaluate(() => {
    const cards = [...document.querySelectorAll('.ms-card')];
    const sel = cards.findIndex((c) => c.getAttribute('aria-checked') === 'true');
    return {
      selected: sel,
      roving: cards.findIndex((c) => c.tabIndex === 0),
      active: cards.indexOf(document.activeElement),
    };
  });
  check('webkit: click selects, and the roving tabindex and activeElement agree',
    wkClick.selected === 1 && wkClick.roving === 1 && wkClick.active === 1,
    JSON.stringify(wkClick));
  await wp.screenshot({ path: join(OUT, 'menu-webkit.png') });
  report.shots.push('menu-webkit.png');
  await wk.close();
} catch (err) {
  check('webkit: available', false, String(err && err.message).slice(0, 160));
}

// ══ 10. THE SELECTION REACHES THE WORLD ═════════════════════════════════════
report.world = {};
if (!SKIP_BOOT) {
  const EXPECT = { 'ashcombe-gp': 9960, 'ashcombe-club': 4770 };
  for (let i = 0; i < s.ids.length; i++) {
    const id = s.ids[i];
    console.log(`\n── booting "${id}" through the menu ──────────────────────`);
    const p = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await noHMR(p);
    watch(p, id);
    await p.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
    await p.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
    await p.waitForTimeout(700);
    // Drive it with REAL key events, exactly as a player would — not by calling
    // setCircuitId, which would prove nothing about the screen.
    await p.keyboard.press('Home');
    for (let n = 0; n < i; n++) {
      await p.keyboard.press('ArrowRight');
      await p.waitForTimeout(90);
    }
    const picked = await p.evaluate(() => window.__menu.selected);
    check(`${id}: keyboard reached it`, picked === id, picked);
    await p.keyboard.press('Enter');
    await p.waitForFunction('!!window.__game', null, { timeout: 180000, polling: 250 });
    await p.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });
    const w = await p.evaluate(() => ({
      circuitId: window.__game.road.circuitId,
      length: Math.round(window.__game.road.length),
      gradedWith: window.__game.road.gradedWith,
      checkpoints: window.__game.road.checkpoints?.length ?? 0,
      stored: localStorage.getItem('horizondrive.circuit'),
      menuGone: !document.querySelector('.ms-root'),
      styleGone: !document.getElementById('ms-style'),
      bootDone: document.getElementById('boot').classList.contains('done'),
    }));
    report.world[id] = w;
    check(`${id}: world built from this circuit`, w.circuitId === id, w.circuitId);
    check(
      `${id}: road length matches the menu figure`,
      Math.abs(w.length - EXPECT[id]) / EXPECT[id] < 0.05,
      `${w.length} m vs ${EXPECT[id]} m advertised`,
    );
    check(`${id}: terrain corridor graded`, /flattenCorridor/.test(w.gradedWith || ''), w.gradedWith);
    check(`${id}: menu removed from the DOM`, w.menuGone && w.styleGone, JSON.stringify(w));
    check(`${id}: boot overlay handed over`, w.bootDone);
    await p.screenshot({ path: join(OUT, `world-${id}.png`) });
    report.shots.push(`world-${id}.png`);
    await p.close();
  }

  // The skip path every other tool in tools/ depends on.
  console.log('\n── automation skip path (bare URL, as capture.mjs uses) ──────');
  const bare = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await noHMR(bare);
  watch(bare, 'skip');
  await bare.goto(URL_, { waitUntil: 'domcontentloaded' });
  await bare.waitForFunction('!!window.__game', null, { timeout: 180000, polling: 250 });
  const skipped = await bare.evaluate(() => ({
    menu: !!document.querySelector('.ms-root'),
    circuitId: window.__game.road.circuitId,
    // A bare boot nobody chose must not look like a choice in storage.
    stored: localStorage.getItem('horizondrive.circuit'),
  }));
  check('bare URL skips the menu and boots', !skipped.menu, JSON.stringify(skipped));
  check('a default nobody picked is not written to storage', skipped.stored === null,
    String(skipped.stored));
  await bare.close();
}

await desk.close();
await browser.close();

report.errors = consoleErrors;
check('zero console errors', consoleErrors.length === 0, `${consoleErrors.length}`);
writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\n${report.ok ? 'ALL CHECKS PASSED' : 'FAILURES ABOVE'} — ${OUT}/report.json`);
process.exit(report.ok ? 0 : 1);
