#!/usr/bin/env node
/**
 * Did the crease network get WORSE across the pass-09 -> pass-10 fix pass?
 *
 * The user reports the mountains "looked good before, now they look cracked".
 * probe34-48 established the creases are real heightfield geometry, and the
 * heightfield generation was not touched — but that only rules out the CAUSE
 * changing. It says nothing about the AMPLIFIER: the 12-owner fix pass raised
 * scene contrast hard (TONE_MAX_EV 1.5 -> 0.95), added a low-sun key lift
 * (sunI up to +85% below ~21 deg elevation) and added shadow-linked ambient
 * occlusion. Any of those multiplies an existing normal-driven shading
 * variation without touching the surface that produces it.
 *
 * pass09 was captured BEFORE that fix pass and pass10 AFTER, from the same
 * scripted camera at the same time of day, so they are a controlled A/B that
 * already exists on disk.
 *
 * Metric: mean depth of thin dark ridges (a pixel notably darker than the
 * pixels 2 px to either side along at least one axis) inside a crop of the
 * hillside, plus local RMS contrast for reference. If creaseDepth roughly
 * doubles from pass09 to pass10 while the geometry is provably unchanged, the
 * regression is an amplifier and the amplifier is what to fix.
 *
 *   node tools/probe49.mjs        (no dev server needed)
 */
import { chromium } from 'playwright';
import { readFileSync, existsSync } from 'node:fs';

const SHOTS = [
  '01-hero-chase-golden',
  '03-noon-hard-light',
  '07-dawn-vista',
  '09-roadside-detail',
];
// Hillside region of the 1920x1080 frames: upper band, avoiding road and HUD.
const CROP = { x: 0.10, y: 0.10, w: 0.80, h: 0.32 };

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();

const rows = [];
for (const name of SHOTS) {
  const a = `shots/pass09/${name}.png`;
  const b = `shots/pass10/${name}.png`;
  if (!existsSync(a) || !existsSync(b)) { console.log(`skip ${name} (missing)`); continue; }
  const res = await page.evaluate(async (args) => {
    const { a64, b64, CROP } = args;
    const load = async (b64) => {
      const im = new Image();
      im.src = 'data:image/png;base64,' + b64;
      await im.decode();
      const cw = Math.floor(im.width * CROP.w), ch = Math.floor(im.height * CROP.h);
      const cv = document.createElement('canvas');
      cv.width = cw; cv.height = ch;
      const c = cv.getContext('2d', { willReadFrequently: true });
      c.drawImage(im, Math.floor(im.width * CROP.x), Math.floor(im.height * CROP.y), cw, ch, 0, 0, cw, ch);
      const d = c.getImageData(0, 0, cw, ch).data;
      const L = new Float32Array(cw * ch);
      for (let i = 0, j = 0; j < cw * ch; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
      return { L, w: cw, h: ch };
    };
    const score = ({ L, w, h }) => {
      let hits = 0, tot = 0, sum = 0, rms = 0, mean = 0;
      for (let j = 0; j < w * h; j++) mean += L[j];
      mean /= w * h;
      for (let y = 3; y < h - 3; y++) {
        for (let x = 3; x < w - 3; x++) {
          const c = L[y * w + x];
          const hz = Math.min(L[y * w + x - 2], L[y * w + x + 2]);
          const vt = Math.min(L[(y - 2) * w + x], L[(y + 2) * w + x]);
          const ridge = Math.max(hz, vt) - c;
          tot++;
          if (ridge > 4) { hits++; sum += ridge; }
          rms += (c - mean) * (c - mean);
        }
      }
      return {
        creasePct: +((100 * hits) / tot).toFixed(2),
        creaseDepth: +(sum / Math.max(hits, 1)).toFixed(2),
        // total crease "energy": how much darkening the network puts on screen
        creaseEnergy: +((sum / tot)).toFixed(3),
        contrast: +Math.sqrt(rms / tot).toFixed(1),
        meanLum: +mean.toFixed(1),
      };
    };
    return { p09: score(await load(a64)), p10: score(await load(b64)) };
  }, {
    a64: readFileSync(a).toString('base64'),
    b64: readFileSync(b).toString('base64'),
    CROP,
  });
  rows.push({ name, ...res });
}
await browser.close();

console.log('hillside crop, pass09 (before the 12-owner fix pass) vs pass10 (after)\n');
console.log('shot                       creasePct      creaseDepth     creaseEnergy      contrast    meanLum');
for (const r of rows) {
  const f = (k) => `${String(r.p09[k]).padStart(6)}->${String(r.p10[k]).padStart(6)}`;
  const ratio = (k) => `x${(r.p10[k] / Math.max(r.p09[k], 1e-6)).toFixed(2)}`;
  console.log(
    `  ${r.name.padEnd(22)} ${f('creasePct')} ${f('creaseDepth')} ${f('creaseEnergy')} ${f('contrast')} ${f('meanLum')}`,
  );
  console.log(
    `  ${''.padEnd(22)} ${ratio('creasePct').padStart(13)} ${ratio('creaseDepth').padStart(15)}` +
    ` ${ratio('creaseEnergy').padStart(16)} ${ratio('contrast').padStart(14)} ${ratio('meanLum').padStart(12)}`,
  );
}
const avg = (k, p) => rows.reduce((s, r) => s + r[p][k], 0) / rows.length;
console.log(`\nmean creaseEnergy  pass09 ${avg('creaseEnergy', 'p09').toFixed(3)}` +
            `  ->  pass10 ${avg('creaseEnergy', 'p10').toFixed(3)}` +
            `   (x${(avg('creaseEnergy', 'p10') / avg('creaseEnergy', 'p09')).toFixed(2)})`);
console.log(`mean contrast      pass09 ${avg('contrast', 'p09').toFixed(1)}` +
            `  ->  pass10 ${avg('contrast', 'p10').toFixed(1)}`);
console.log('\nGeometry is provably identical between these two builds, so any rise here');
console.log('is an AMPLIFIER introduced by the fix pass, not a change to the terrain.');
