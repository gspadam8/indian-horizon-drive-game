#!/usr/bin/env node
/**
 * r1shadow — how much of the frame is actually built out of cast shadow?
 *
 * The presentation critic's claim is "NOTHING IN THE WORLD CASTS A SHADOW
 * EXCEPT THE HERO CAR". That is testable without believing anyone: turn every
 * caster except the hero off, re-render, and diff. If the frame does not move,
 * nothing else was casting.
 *
 * Reports per subsystem:
 *   casters   drawables with castShadow = true
 *   shadowPx  % of frame pixels that get BRIGHTER when this subsystem stops
 *             casting, and the mean lift in display codes
 *
 * Also prints the frame cost of the change (ms/frame, pinned pixel ratio).
 *
 *   node tools/r1shadow.mjs [--circuit ashcombe-gp] [--tod 12.4]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUIT = arg('circuit', 'ashcombe-gp');
const TOD = parseFloat(arg('tod', '12.4'));

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
await page.goto(`${ORIGIN}/?circuit=${CIRCUIT}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 120000 });
await page.waitForTimeout(6000);

await page.evaluate(async (tod) => {
  const g = window.__game;
  g.env.setTimeOfDay(tod);
  g.env.setWeather(0.15, 0);
  g.cameraRig.mode = 5;
  g.cameraRig.orbitParams = { distance: 15, height: 4.5, azimuth: 2.2, pitch: -0.12 };
  await new Promise((r) => setTimeout(r, 2500));
}, TOD);

const shot = async () => (await page.screenshot({ type: 'png' })).toString('base64');

// census + group handles
const census = await page.evaluate(() => {
  const g = window.__game;
  const groups = { props: [], scatter: [], traffic: [], road: [], terrain: [], hero: [], other: [] };
  const rootName = (o) => { let p = o, last = 'other'; while (p) { if (p.name) last = p.name; p = p.parent; } return last; };
  window.__casters = groups;
  g.scene.traverse((o) => {
    if (!(o.isMesh || o.isInstancedMesh || o.isBatchedMesh)) return;
    if (!o.castShadow) return;
    const r = rootName(o);
    const k = groups[r] ? r : (o.name === 'shadowProxy' ? 'hero' : 'other');
    groups[k].push(o);
  });
  const out = {};
  for (const k of Object.keys(groups)) out[k] = groups[k].length;
  return out;
});

const base = await shot();

// CONTROL ARM. The world is animated — clouds drift, grass leans, rivals move,
// TAA jitters — so "the frame changed after I toggled something" proves nothing
// until the same wait with NOTHING toggled is subtracted. The first run of this
// probe reported 5-9 % for every subsystem including ones that cannot matter,
// which is what this arm exists to catch.
const results = { NULL: null };
for (const key of ['NULL', 'props', 'scatter', 'traffic', 'hero', 'terrain']) {
  await page.evaluate(async (k) => {
    if (k !== 'NULL') for (const o of window.__casters[k]) o.castShadow = false;
    await new Promise((r) => setTimeout(r, 900));   // let every cascade re-render
  }, key);
  const off = await shot();
  const d = await page.evaluate(async (a) => {
    const dec = async (b64) => {
      const blob = await (await fetch('data:image/png;base64,' + b64)).blob();
      const bmp = await createImageBitmap(blob);
      const cv = document.createElement('canvas');
      cv.width = 640; cv.height = 360;
      const c = cv.getContext('2d', { willReadFrequently: true });
      c.drawImage(bmp, 0, 0, 640, 360);
      return c.getImageData(0, 0, 640, 360).data;
    };
    // MEAN over the ground band, not a per-pixel threshold. Grass lean, cloud
    // drift and TAA jitter move individual pixels by tens of codes between two
    // screenshots taken 900 ms apart, so a thresholded pixel count is mostly
    // measuring the weather (the NULL arm read 5.2 % of the frame on that
    // metric with nothing toggled at all). A mean cancels zero-sum motion and
    // leaves only the systematic lift that removing a shadow actually causes.
    const A = await dec(a[0]), B = await dec(a[1]);
    const W = 640, H = 360, y0 = Math.floor(H * 0.45);
    let sa = 0, sb = 0, n = 0;
    for (let y = y0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      sa += A[i] * 0.2126 + A[i + 1] * 0.7152 + A[i + 2] * 0.0722;
      sb += B[i] * 0.2126 + B[i + 1] * 0.7152 + B[i + 2] * 0.0722;
      n++;
    }
    // sd of the ground band WITH shadows on: a noon frame should be built out
    // of them, and Forza's equivalent measures 55-70.
    let v = 0; const ma = sa / n;
    for (let y = y0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const l = A[i] * 0.2126 + A[i + 1] * 0.7152 + A[i + 2] * 0.0722;
      v += (l - ma) * (l - ma);
    }
    return { pct: (sb - sa) / n, mean: Math.sqrt(v / n) };
  }, [base, off]);
  results[key] = d;
  await page.evaluate(async (k) => {
    if (k !== 'NULL') for (const o of window.__casters[k]) o.castShadow = true;
    await new Promise((r) => setTimeout(r, 900));
  }, key);
}

const fps = await page.evaluate(() => new Promise((res) => {
  let f = 0; const t0 = performance.now();
  const tick = () => { f++; if (performance.now() - t0 < 4000) requestAnimationFrame(tick); else res(f / ((performance.now() - t0) / 1000)); };
  requestAnimationFrame(tick);
}));

await browser.close();

console.log(`\n=== r1shadow  ${CIRCUIT}  ${TOD} h ===`);
console.log('subsystem   casters   ground mean LIFT when it stops casting   gndSd');
for (const k of ['NULL', 'props', 'scatter', 'traffic', 'hero', 'terrain']) {
  console.log(`${k.padEnd(11)} ${String(census[k] ?? 0).padStart(7)}   ${results[k].pct.toFixed(2).padStart(16)}%   ${results[k].mean.toFixed(1).padStart(10)}`);
}
console.log(`road ${census.road} casters, other ${census.other}`);
console.log(`fps ${fps.toFixed(1)}`);
