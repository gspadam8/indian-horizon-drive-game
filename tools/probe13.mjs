#!/usr/bin/env node
/**
 * Are the smoke/dust billboards square because their mask alpha never reaches 0
 * at the edges? A soft puff must fade to alpha 0 well before the quad boundary;
 * if the corners are still opaque, every billboard renders as a translucent
 * RECTANGLE, which is exactly what the user described as "pieces of the car
 * floating besides the back wheels, like translucid material".
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 700, height: 400 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const mod = await import('/src/core/Textures.ts');
  const names = ['smokePuff','dustPuff','skidMark','sparkStreak','lensDirt','radialFade','bokeh','raindrop','flare'];
  const rows = [];
  for (const n of names) {
    let tex;
    try { tex = mod.textures.mask(n); } catch (e) { rows.push({ n, err: String(e).slice(0,80) }); continue; }
    const img = tex.image;
    if (!img) { rows.push({ n, err: 'no image' }); continue; }
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const S = c.width;
    const at = (x, y) => d[((y * S + x) * 4) + 3];
    // Alpha at centre, mid-edge, and the four corners.
    const centre = at(S >> 1, S >> 1);
    const edgeMid = (at(0, S >> 1) + at(S - 1, S >> 1) + at(S >> 1, 0) + at(S >> 1, S - 1)) / 4;
    const corners = (at(0, 0) + at(S - 1, 0) + at(0, S - 1) + at(S - 1, S - 1)) / 4;
    // Fraction of the whole texture above alpha 8 -- coverage.
    let above = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) above++;
    rows.push({ n, size: S, centre, edgeMid: Math.round(edgeMid), corners: Math.round(corners), coverage: +(above / (S * S)).toFixed(3) });
  }
  return rows;
});

console.log('mask          size  alphaCentre  alphaEdgeMid  alphaCorners  coverage');
console.log('(a soft puff wants centre high, edgeMid ~0, corners 0, coverage well under 1.0)\n');
for (const r of out) {
  if (r.err) { console.log(`  ${r.n.padEnd(13)} ERROR: ${r.err}`); continue; }
  const bad = (r.n === 'smokePuff' || r.n === 'dustPuff') && (r.corners > 8 || r.edgeMid > 16);
  console.log(
    `  ${r.n.padEnd(13)} ${String(r.size).padStart(4)} ${String(r.centre).padStart(12)} ` +
    `${String(r.edgeMid).padStart(13)} ${String(r.corners).padStart(13)} ${String(r.coverage).padStart(9)}` +
    (bad ? '   <-- NOT SOFT: renders as a rectangle' : ''),
  );
}
await browser.close();
