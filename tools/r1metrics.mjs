#!/usr/bin/env node
/**
 * r1metrics — reproduce the round-1 critics' MEASUREMENTS in-engine, so a fix
 * can be proved rather than asserted.
 *
 * Every number here is one a critic quoted. Same scene, same camera pose, read
 * straight off the live canvas instead of a PNG, so it can be re-run in seconds
 * between edits.
 *
 *   clip253    % of frame with R,G,B all >= 253   (critic target < 0.5 %)
 *   skyCodes   distinct luma codes p5..p95 in the top 160 rows (target >= 25)
 *   skySat     mean saturation of that band       (0.000 = paper white)
 *   skyP50     median luma of the sky band
 *   farP50     median luma of the 120-row band just under the horizon
 *              — farP50 > skyP50 under overcast is physically impossible
 *   gndSd      std-dev of the bottom 45 % of the frame (Forza noon ~55-70)
 *   gndHi/Lo   % of that band over 200 / under 40
 *   coolShadow B/R of the DARKEST decile of ground pixels divided by B/R of the
 *              BRIGHTEST decile. > 1 means shadows are cooler than the key,
 *              which is the warm-key/cool-skylight split. Critics measured
 *              ~1.12; they want 2.5-3.
 *
 *   node tools/r1metrics.mjs [--circuit ashcombe-gp] [--tag before]
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';

const arg = (k, d) => {
  const eq = process.argv.find((v) => v.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUIT = arg('circuit', 'ashcombe-gp');
const TAG = arg('tag', 'run');

/** (timeOfDay, cloud, rain, label) — the critics' own shot conditions. */
const SCENES = [
  { name: 'golden', tod: 17.6, cloud: 0.28, rain: 0 },
  { name: 'noon', tod: 12.4, cloud: 0.15, rain: 0 },
  { name: 'dawn', tod: 6.4, cloud: 0.35, rain: 0 },
  { name: 'rain', tod: 14.0, cloud: 0.8, rain: 1 },
  { name: 'night', tod: 21.9, cloud: 0.2, rain: 0 },
];

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const ctxP = await browser.newContext({ viewport: { width: 1280, height: 720 } });
const page = await ctxP.newPage();
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 240)); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 240)}`));

await page.goto(`${ORIGIN}/?circuit=${CIRCUIT}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 120000 });
await page.waitForTimeout(6000);

// The car stays where it boots — the start/finish straight — so every run of
// this probe frames the same geometry. Nothing here drives; an orbit camera
// holds a fixed pose and only the LIGHT changes between scenes, which is the
// only variable any of these metrics is about.

const out = [];
for (const sc of SCENES) {
  // The WebGL canvas is created without `preserveDrawingBuffer`, so drawImage()
  // from outside the rAF that rendered it returns a cleared buffer — the first
  // run of this probe reported every metric as 0 for exactly that reason.
  // Playwright's own screenshot compositor does not care, so the frame is
  // grabbed there and handed BACK into the page to be decoded and measured.
  await page.evaluate(async (sc) => {
    const g = window.__game;
    g.env.setTimeOfDay(sc.tod);
    g.env.setWeather(sc.cloud, sc.rain);
    g.cameraRig.mode = 5;
    g.cameraRig.orbitParams = { distance: 13, height: 3.0, azimuth: 2.5, pitch: -0.05 };
    await new Promise((r) => setTimeout(r, 2600));
  }, sc);
  const png = (await page.screenshot({ type: 'png' })).toString('base64');
  const m = await page.evaluate(async (png) => {
    const g = window.__game;
    const blob = await (await fetch('data:image/png;base64,' + png)).blob();
    const bmp = await createImageBitmap(blob);
    const W = 640, H = 360;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c2 = cv.getContext('2d', { willReadFrequently: true });
    c2.drawImage(bmp, 0, 0, W, H);
    const d = c2.getImageData(0, 0, W, H).data;

    const luma = (i) => d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722;
    const sat = (i) => {
      const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      return mx > 0 ? (mx - mn) / mx : 0;
    };
    const pct = (arr, p) => {
      if (!arr.length) return 0;
      const a = Float64Array.from(arr).sort();
      return a[Math.min(a.length - 1, Math.floor(p * a.length))];
    };

    // whole-frame clip
    let clip = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      n++;
      if (d[i] >= 253 && d[i + 1] >= 253 && d[i + 2] >= 253) clip++;
    }

    // sky band: top 53 rows of 360 == the critics' top 160 of 1080
    const skyL = [], skyS = [];
    const codes = new Set();
    for (let y = 0; y < 53; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const L = luma(i); skyL.push(L); skyS.push(sat(i)); codes.add(Math.round(L));
    }
    const sp5 = pct(skyL, 0.05), sp95 = pct(skyL, 0.95);
    let skyCodes = 0;
    for (const c of codes) if (c >= sp5 && c <= sp95) skyCodes++;

    // far band: 40 rows under the horizon (rows 60..100 of 360)
    const farL = [];
    for (let y = 60; y < 100; y++) for (let x = 0; x < W; x++) farL.push(luma((y * W + x) * 4));

    // ground band: bottom 45 %
    const gL = [], gBR = [];
    const y0 = Math.floor(H * 0.55);
    for (let y = y0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      gL.push(luma(i));
      gBR.push(d[i] > 2 ? d[i + 2] / d[i] : 0);
    }
    const gm = gL.reduce((a, b) => a + b, 0) / gL.length;
    const gsd = Math.sqrt(gL.reduce((a, b) => a + (b - gm) * (b - gm), 0) / gL.length);
    // cool-shadow: B/R of the darkest decile over B/R of the brightest decile
    const idx = gL.map((v, i2) => i2).sort((a, b) => gL[a] - gL[b]);
    const dec = Math.max(1, Math.floor(idx.length * 0.1));
    let brDark = 0, brLit = 0;
    for (let k = 0; k < dec; k++) brDark += gBR[idx[k]];
    for (let k = idx.length - dec; k < idx.length; k++) brLit += gBR[idx[k]];
    brDark /= dec; brLit /= dec;

    return {
      clip253: (100 * clip) / n,
      skyP5: sp5, skyP50: pct(skyL, 0.5), skyP95: sp95,
      skyCodes,
      skySat: skyS.reduce((a, b) => a + b, 0) / skyS.length,
      farP50: pct(farL, 0.5),
      gndMean: gm, gndSd: gsd,
      gndHi: (100 * gL.filter((v) => v > 200).length) / gL.length,
      gndLo: (100 * gL.filter((v) => v < 40).length) / gL.length,
      coolShadow: brLit > 1e-4 ? brDark / brLit : 0,
      exposure: g.renderer.toneMappingExposure,
    };
  }, png);
  m.scene = sc.name;
  out.push(m);
}

await browser.close();

const f = (v, n = 2) => (typeof v === 'number' ? v.toFixed(n) : String(v));
console.log(`\n=== r1metrics  ${CIRCUIT}  [${TAG}] ===`);
console.log('scene   clip253  skyP5/50/95   codes  skySat  farP50  gndMean  gndSd  gnd>200  gnd<40  cool  expo');
for (const m of out) {
  console.log(
    `${m.scene.padEnd(7)} ${f(m.clip253).padStart(6)}%  `
    + `${f(m.skyP5, 0).padStart(3)}/${f(m.skyP50, 0).padStart(3)}/${f(m.skyP95, 0).padStart(3)}  `
    + `${String(m.skyCodes).padStart(5)}  ${f(m.skySat, 3).padStart(6)}  `
    + `${f(m.farP50, 0).padStart(6)}  ${f(m.gndMean, 1).padStart(7)}  ${f(m.gndSd, 1).padStart(5)}  `
    + `${f(m.gndHi).padStart(7)}  ${f(m.gndLo).padStart(6)}  ${f(m.coolShadow).padStart(4)}  ${f(m.exposure)}`);
}
if (errors.length) console.log('\nERRORS: ' + errors.slice(0, 5).join('\n  '));
mkdirSync('shots/r1', { recursive: true });
writeFileSync(`shots/r1/metrics-${CIRCUIT}-${TAG}.json`, JSON.stringify(out, null, 2));
console.log(`\nwrote shots/r1/metrics-${CIRCUIT}-${TAG}.json`);
