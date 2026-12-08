#!/usr/bin/env node
/**
 * Montage probe34's 1:1 ablation crops into one labelled sheet, at 2x, so the
 * hatch-stroke artifact can be compared across ablations by eye. The spectral
 * metric in probe34 was specified for a periodic lattice; the artifact is a
 * stochastic stamp, so it under-reads it (handoff lesson 4: the test must match
 * how the signal is consumed).
 *
 *   node tools/probe34b.mjs
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';

const DIR = 'shots/quilt';
const files = readdirSync(DIR).filter((f) => f.startsWith('crop-') && f.endsWith('.png')).sort();
const imgs = files.map((f) => ({
  name: f.replace(/^crop-|\.png$/g, ''),
  b64: readFileSync(`${DIR}/${f}`).toString('base64'),
}));

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const url = await page.evaluate(async (imgs) => {
  const S = 256, Z = 2, COLS = 4, LABEL = 22;
  const cellW = S * Z, cellH = S * Z + LABEL;
  const rows = Math.ceil(imgs.length / COLS);
  const cv = document.createElement('canvas');
  cv.width = COLS * cellW;
  cv.height = rows * cellH;
  const c = cv.getContext('2d');
  c.fillStyle = '#111';
  c.fillRect(0, 0, cv.width, cv.height);
  c.imageSmoothingEnabled = false;
  for (let i = 0; i < imgs.length; i++) {
    const im = new Image();
    im.src = 'data:image/png;base64,' + imgs[i].b64;
    await im.decode();
    const x = (i % COLS) * cellW, y = Math.floor(i / COLS) * cellH;
    c.drawImage(im, 0, 0, S, S, x, y + LABEL, cellW, cellH - LABEL);
    c.fillStyle = '#000';
    c.fillRect(x, y, cellW, LABEL);
    c.fillStyle = '#0f0';
    c.font = 'bold 15px monospace';
    c.fillText(imgs[i].name, x + 6, y + 16);
  }
  return cv.toDataURL('image/png');
}, imgs);

writeFileSync(`${DIR}/ablation-sheet.png`, Buffer.from(url.split(',')[1], 'base64'));
console.log(`wrote ${DIR}/ablation-sheet.png  (${imgs.length} crops)`);
await browser.close();
