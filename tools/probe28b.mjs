#!/usr/bin/env node
/**
 * Diff adjacent tiles of a probe28 contact sheet to localise what jumps.
 * Usage: node tools/probe28b.mjs shots/flicker/strip-csm-on.png
 * Writes <input>-diffsheet.png (amplified |Δ| between adjacent tiles).
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const input = process.argv[2] || 'shots/flicker/strip-csm-on.png';
const COLS = 8;
const ROWS = 6;

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const b64 = readFileSync(resolve(input)).toString('base64');
const res = await page.evaluate(
  async ({ b64, COLS, ROWS }) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + b64;
    await img.decode();
    const CW = Math.floor(img.width / COLS), CH = Math.floor(img.height / ROWS);
    const rows = ROWS;
    const full = document.createElement('canvas');
    full.width = img.width; full.height = img.height;
    const f2d = full.getContext('2d', { willReadFrequently: true });
    f2d.drawImage(img, 0, 0);
    const tileCount = COLS * rows;
    const lum = [];
    for (let t = 0; t < tileCount; t++) {
      const x = (t % COLS) * CW, y = Math.floor(t / COLS) * CH;
      const d = f2d.getImageData(x, y, CW, CH).data;
      const L = new Float32Array(CW * CH);
      for (let i = 0, j = 0; j < CW * CH; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
      lum.push(L);
    }
    const out = document.createElement('canvas');
    out.width = img.width; out.height = img.height;
    const o2d = out.getContext('2d');
    const id = o2d.createImageData(CW, CH);
    const pairStats = [];
    for (let t = 1; t < tileCount; t++) {
      const a = lum[t - 1], b = lum[t];
      let big = 0;
      for (let j = 0, i = 0; j < CW * CH; j++, i += 4) {
        const df = Math.abs(b[j] - a[j]);
        if (df > 15) big++;
        const v = Math.min(255, df * 5);
        id.data[i] = v; id.data[i + 1] = v > 100 ? 255 - v : 0; id.data[i + 2] = 0; id.data[i + 3] = 255;
      }
      o2d.putImageData(id, (t % COLS) * CW, Math.floor(t / COLS) * CH);
      pairStats.push(+((100 * big) / (CW * CH)).toFixed(2));
    }
    return { url: out.toDataURL('image/png'), pairStats };
  },
  { b64, COLS, ROWS },
);
const out = input.replace('.png', '-diffsheet.png');
writeFileSync(out, Buffer.from(res.url.split(',')[1], 'base64'));
console.log('pair bigPct:', res.pairStats.join(' '));
console.log('wrote', out);
await browser.close();
