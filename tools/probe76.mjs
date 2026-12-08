#!/usr/bin/env node
/**
 * MAIN SCREEN — BACKDROP AND MATERIAL, MEASURED.
 *
 * Two of the main-screen findings are claims about pixels over TIME and pixels
 * against their NEIGHBOURS, and neither is visible in a single screenshot:
 *
 *  1. THE BACKDROP CRAWLED. The grain offset was re-randomised on every draw at
 *     30 Hz, so the field was temporally uncorrelated: 46-47 % of open-sky
 *     pixels changed by >= 2/255 every frame and 7 % by >= 4, across the ~75 %
 *     of the frame no card covers. This measures exactly that — consecutive
 *     frames of the live backdrop canvas, differenced — plus the upscale factor
 *     that turned 1px grain into a ~4px blotch field.
 *
 *  2. THE CARD WAS NOT A SURFACE. It carried a 3.5 %-white wash and a 1px
 *     hairline that measured 1.41:1 and 1.55:1 against the backdrop, under the
 *     3:1 WCAG 1.4.11 floor for a non-text boundary. This samples the card
 *     interior, its border and the backdrop just outside it, straight out of a
 *     decoded frame.
 *
 * Both numbers are printed rather than asserted where the honest answer is a
 * measurement rather than a threshold — see the note on the border ratio.
 *
 *   node tools/probe76.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const OUT = arg('out', 'shots/menu');
const URL_ = arg('url', 'http://127.0.0.1:5199/');
mkdirSync(OUT, { recursive: true });

const out = { ok: true, checks: [] };
const check = (name, pass, detail) => {
  out.checks.push({ name, pass: !!pass, detail });
  if (!pass) out.ok = false;
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  — ${detail}` : ''}`);
};

function decodePNG(buf) {
  let p = 8;
  let w = 0, h = 0, ch = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const body = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      ch = body[9] === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const o = Buffer.alloc(h * stride);
  let sp = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[sp++];
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? o[row + x - ch] : 0;
      const b = y > 0 ? o[prev + x] : 0;
      const c = x >= ch && y > 0 ? o[prev + x - ch] : 0;
      let v = raw[sp++];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      o[row + x] = v & 255;
    }
  }
  return { w, h, ch, data: o };
}
const srgb = (v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const lum = ([r, g, b]) => 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
const ratio = (a, b) => {
  const la = lum(a), lb = lum(b);
  return +(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05))).toFixed(2);
};
const px = (img, x, y) => {
  const i = (y | 0) * img.w * img.ch + (x | 0) * img.ch;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
};
/** Median colour over a small box, so one antialiased pixel cannot decide it. */
const patchMedian = (img, x, y, r) => {
  const ch = [[], [], []];
  for (let j = -r; j <= r; j++)
    for (let i = -r; i <= r; i++) {
      const p = px(img, x + i, y + j);
      for (let k = 0; k < 3; k++) ch[k].push(p[k]);
    }
  return ch.map((a) => a.sort((p, q) => p - q)[a.length >> 1]);
};

const browser = await chromium.launch({ headless: true, args: ['--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto(`${URL_}?menu=1`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
await page.waitForTimeout(2600);

// ── 1. THE BACKDROP: resolution and temporal stability ──────────────────────
console.log('\n── backdrop ──────────────────────────────────────────────────');
const geom = await page.evaluate(() => {
  const cv = document.querySelector('.ms-bg');
  const r = cv.getBoundingClientRect();
  return { store: [cv.width, cv.height], css: [Math.round(r.width), Math.round(r.height)] };
});
const upscale = +(geom.css[0] / geom.store[0]).toFixed(2);
out.backdrop = { ...geom, upscale };
check('backdrop is not upscaled more than 1.05x', upscale <= 1.05,
  `${geom.store.join('x')} store → ${geom.css.join('x')} css = ${upscale}x (was 512x288 → 3.75x)`);

// Sample the canvas itself over several frames. Open sky only: the region above
// the horizon and to the right of the content column, where the old grain crawl
// was measured.
const drift = await page.evaluate(
  () =>
    new Promise((res) => {
      const cv = document.querySelector('.ms-bg');
      const c = cv.getContext('2d');
      const x0 = Math.round(cv.width * 0.55);
      const y0 = Math.round(cv.height * 0.08);
      const w = Math.round(cv.width * 0.35);
      const h = Math.round(cv.height * 0.35);
      let prev = null;
      const stats = [];
      let n = 0;
      const grab = () => {
        const d = c.getImageData(x0, y0, w, h).data;
        if (prev) {
          let ge2 = 0, ge4 = 0, max = 0, total = 0;
          for (let i = 0; i < d.length; i += 4) {
            const dr = Math.abs(d[i] - prev[i]);
            const dg = Math.abs(d[i + 1] - prev[i + 1]);
            const db = Math.abs(d[i + 2] - prev[i + 2]);
            const m = Math.max(dr, dg, db);
            if (m >= 2) ge2++;
            if (m >= 4) ge4++;
            if (m > max) max = m;
            total++;
          }
          stats.push({ pct2: +((ge2 / total) * 100).toFixed(1), pct4: +((ge4 / total) * 100).toFixed(1), max });
        }
        prev = new Uint8ClampedArray(d);
        if (++n < 12) setTimeout(grab, 34);
        else
          res({
            samples: stats,
            pct2: +(stats.reduce((a, s) => a + s.pct2, 0) / stats.length).toFixed(1),
            pct4: +(stats.reduce((a, s) => a + s.pct4, 0) / stats.length).toFixed(1),
            max: Math.max(...stats.map((s) => s.max)),
            box: [w, h],
          });
      };
      grab();
    }),
);
out.backdropDrift = drift;
// The old field changed 46-47 % of open-sky pixels by >= 2/255 every frame and
// 7 % by >= 4. Anything under a couple of per cent is the moving ridge/road
// edges, not a crawl.
check('open sky does not crawl frame to frame', drift.pct2 < 3 && drift.pct4 < 1.5,
  `${drift.pct2}% of pixels move >=2/255, ${drift.pct4}% move >=4, max ${drift.max} ` +
  `(was 46-47% / 7% / max 7)`);

// And something must actually be up there.
const shot = decodePNG(await page.screenshot());
const skyVariety = (() => {
  const seen = new Set();
  for (let y = 60; y < 700; y += 7)
    for (let x = 1000; x < 1900; x += 7) {
      const [r, g, b] = px(shot, x, y);
      seen.add(`${r >> 3},${g >> 3},${b >> 3}`);
    }
  return seen.size;
})();
out.skyVariety = skyVariety;
check('the sky above the ridge line has content in it', skyVariety >= 40,
  `${skyVariety} distinct 5-bit colours in the open-sky sample`);

// ── 2. THE CARD AS A SURFACE ────────────────────────────────────────────────
console.log('\n── card material ─────────────────────────────────────────────');
const boxes = await page.evaluate(() => {
  const cs = [...document.querySelectorAll('.ms-card')];
  return cs.map((n) => {
    const r = n.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
});
out.material = [];
for (let i = 0; i < boxes.length; i++) {
  const b = boxes[i];
  // Sample the WHOLE PERIMETER, not one point: a single left-edge sample lands
  // in the darkest corner of the vignette and reports a card that is invisible
  // where it is in fact only lowest-contrast there. Pairs are (just inside the
  // border, 34px outside — clear of the ~24px drop shadow).
  const pts = [];
  for (let t = 0.15; t <= 0.85; t += 0.175) {
    pts.push([[b.x + 5, b.y + b.h * t], [b.x - 34, b.y + b.h * t]]);                 // left
    pts.push([[b.x + b.w - 5, b.y + b.h * t], [b.x + b.w + 34, b.y + b.h * t]]);     // right
  }
  for (let t = 0.2; t <= 0.8; t += 0.2) {
    pts.push([[b.x + b.w * t, b.y + 5], [b.x + b.w * t, b.y - 34]]);                 // top
  }
  const ratios = [];
  for (const [inP, outP] of pts) {
    // Skip any "outside" sample that lands inside ANOTHER card: the 34px reach
    // across the inter-card gap put card 1's left sample inside card 0, which
    // compares a panel with a panel and reports 1.00:1 — a measurement artefact,
    // not a contrast failure. Only the row's outer perimeter is backdrop.
    const inAnother = boxes.some(
      (o, j) =>
        j !== i && outP[0] >= o.x - 2 && outP[0] <= o.x + o.w + 2 &&
        outP[1] >= o.y - 2 && outP[1] <= o.y + o.h + 2,
    );
    if (inAnother) continue;
    const f = patchMedian(shot, inP[0], inP[1], 2);
    const k = patchMedian(shot, outP[0], outP[1], 3);
    if (k[0] + k[1] + k[2] === 0) continue;
    ratios.push(ratio(f, k));
  }
  if (!ratios.length) ratios.push(0);
  ratios.sort((p, q) => p - q);
  const fill = patchMedian(shot, b.x + 5, b.y + b.h * 0.5, 2);
  const border = px(shot, b.x + 0.5, b.y + b.h * 0.5);
  const backMid = patchMedian(shot, b.x + b.w * 0.5, b.y - 34, 3);
  const m = {
    card: i,
    fill, border, backAboveMid: backMid,
    fillVsBackMin: ratios[0],
    fillVsBackMedian: ratios[ratios.length >> 1],
    fillVsBackMax: ratios[ratios.length - 1],
    borderVsFill: ratio(border, fill),
    borderVsBack: ratio(border, backMid),
  };
  out.material.push(m);
  console.log(
    `  card ${i}: fill [${fill}]  border [${border}]  backdrop above [${backMid}]\n` +
    `           fill:backdrop over the perimeter  min ${m.fillVsBackMin}  median ${m.fillVsBackMedian}  max ${m.fillVsBackMax}\n` +
    `           border:fill ${m.borderVsFill}:1   border:backdrop ${m.borderVsBack}:1`,
  );
}
// THE SELECTED CARD'S BOUNDARY is the one a player must be able to find, and it
// is the accent edge — that must clear the 3:1 non-text floor.
check('the SELECTED card has a boundary that clears the 3:1 non-text floor',
  Math.max(out.material[0].borderVsBack, out.material[0].borderVsFill) >= 3,
  `border:backdrop ${out.material[0].borderVsBack}:1, border:fill ${out.material[0].borderVsFill}:1`);
// EVERY card must have a boundary clearing the 3:1 non-text floor, selected or
// not. The FILL cannot carry it: .hd-panel is a near-opaque dark panel, it
// separates by being darker than what is behind it, and no weighting of a
// pre-dawn sky gets a [14,19,27] interior to 3:1 against anything short of a
// mid-grey backdrop. So the edge carries it — --hair (0.10) measured 2.16:1
// against the card interior and 0.30 measures 4.0:1. The fill:backdrop figures
// are printed above for the record; they are the reason the edge had to.
check('EVERY card has a boundary clearing the 3:1 non-text floor',
  out.material.every((m) => m.borderVsFill >= 3 && m.borderVsBack >= 3),
  out.material
    .map((m) => `card ${m.card} border:fill ${m.borderVsFill}:1 border:backdrop ${m.borderVsBack}:1`)
    .join(', ') + '  (was 1.55:1 / 1.41:1)');

// ── 3. THE PRIMARY ACTION IS A SHAPE, NOT A WINDOW ──────────────────────────
console.log('\n── primary action ────────────────────────────────────────────');
const sb = await page.evaluate(() => {
  const r = document.querySelector('.ms-start').getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
});
// The old fill was translucent over a moving backdrop, so the near ridge ran
// straight through it: interior luminance fell 60 % across the bottom quarter,
// permanently, because the ridge scrolls.
const cols = [];
for (let t = 0.12; t <= 0.88; t += 0.08) {
  cols.push(patchMedian(shot, sb.x + sb.w * 0.86, sb.y + sb.h * t, 2));
}
const ls = cols.map(lum);
const spread = +((Math.max(...ls) - Math.min(...ls)) / Math.max(...ls)).toFixed(3);
const interior = patchMedian(shot, sb.x + sb.w * 0.88, sb.y + sb.h * 0.5, 3);
out.action = { interior, spread, blueMinusRed: interior[2] - interior[0] };
check('the primary action is opaque, not a window onto the sky',
  spread < 0.12, `interior luminance varies ${(spread * 100).toFixed(1)}% top to bottom (was 60%)`);
check('the primary action reads as accent, not grey',
  interior[2] - interior[0] > 90, `[${interior}] b-r = ${interior[2] - interior[0]} (was 24)`);

await page.screenshot({ path: join(OUT, 'menu-material.png') });
await browser.close();
writeFileSync(join(OUT, 'report-material.json'), JSON.stringify(out, null, 2));
console.log(`\n${out.ok ? 'ALL CHECKS PASSED' : 'FAILURES ABOVE'} — ${OUT}/report-material.json`);
process.exit(out.ok ? 0 : 1);
