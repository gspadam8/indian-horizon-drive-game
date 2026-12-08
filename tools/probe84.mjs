#!/usr/bin/env node
/**
 * probe84 — does the final pass's cost track SMAA's edge coverage?
 *
 * The weights shader's `main()` is
 *     vec2 e = texture2D(inputBuffer, vUv).rg;
 *     if (e.g > 0.0) { ...diagonal search, orthogonal search, area, corners... }
 *     if (e.r > 0.0) { ...the same again vertically... }
 * so every pixel flagged by edge detection runs 30-60 dependent texture fetches
 * and every pixel not flagged runs one. Coverage is therefore the multiplier on
 * the pass, and the shipped `edgeDetectionThreshold = 0.022` flags 10.1 % of a
 * 1920x1080 frame.
 *
 * This probe measures the pass's marginal cost by the probe83 slope method at
 * several thresholds and presets, and reads the coverage back out of SMAA's own
 * edge buffer at each one. If cost does not track coverage, the threshold is
 * not the lever and a fix aimed at it would be a fix aimed at nothing.
 *
 * Usage: node tools/probe84.mjs [--blocks 5] [--frames 18]
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', '');
const BLOCKS = parseInt(arg('blocks', '5'), 10);
const FRAMES = parseInt(arg('frames', '18'), 10);
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);

const LAUNCH_ARGS = [
  '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization', '--disable-features=CalculateNativeWinOcclusion',
  '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];

const INSTRUMENT = `
window.__p84 = (() => {
  const ctx = window.__game;
  const post = window.__post;
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const med = (a) => { if (!a || !a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  const sample = async (n) => {
    const wall = []; let last = performance.now();
    for (let i = 0; i < n; i++) { await raf(); const t = performance.now(); wall.push(t - last); last = t; }
    return med(wall);
  };
  const settle = async (n) => { for (let i = 0; i < n; i++) await raf(); };
  const rig = ctx.cameraRig; const rigUpdate = rig.update.bind(rig);
  const freeze = () => { rig.update = () => {}; if (ctx.traffic && ctx.traffic.object) ctx.traffic.object.visible = false; };
  const thaw = () => { rig.update = rigUpdate; if (ctx.traffic && ctx.traffic.object) ctx.traffic.object.visible = true; };

  const passes = post.composer.passes;
  const last = passes[passes.length - 1];
  let repeat = 1;
  if (!last.__p84) {
    last.__p84 = true;
    const orig = last.render.bind(last);
    last.render = function (...a) { for (let i = 0; i < repeat; i++) orig(...a); };
  }
  const setRepeat = (k) => { repeat = k; };
  const smaa = last.effects.find((e) => e.name === 'SMAAEffect');

  let buf = null;
  const edgeCoverage = () => {
    const rt = smaa.renderTargetEdges, w = rt.width, h = rt.height;
    if (!buf || buf.length < w * h * 4) buf = new Uint8Array(w * h * 4);
    ctx.renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
    let any = 0;
    for (let i = 0, n = w * h * 4; i < n; i += 4) if (buf[i] > 0 || buf[i + 1] > 0) any++;
    return +(100 * any / (w * h)).toFixed(2);
  };

  const fit = (xs, ys) => {
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0, sxx = 0;
    for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
    return sxy / sxx;
  };

  return { sample, settle, raf, med, freeze, thaw, setRepeat, smaa, edgeCoverage, fit };
})();
`;

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
if (CIRCUIT) await context.addInitScript((cid) => { try { localStorage.setItem('horizondrive.circuit', cid); } catch { /**/ } }, CIRCUIT);
const page = await context.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 400)));
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
const pinned = await page.evaluate(() => { const r = window.__game.renderer; const pr = r.getPixelRatio(); r.setPixelRatio = () => {}; return pr; });
await page.waitForFunction('window.__game.frame > 120', null, { timeout: 120000, polling: 200 });
await page.evaluate(async () => {
  const ctx = window.__game;
  ctx.env.setTimeOfDay(12.0); ctx.env.setWeather(0.25, 0);
  const smp = { position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
                right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(ctx.road.length * 0.31, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  for (let i = 0; i < 200; i++) await new Promise((r) => requestAnimationFrame(r));
});
await page.addScriptTag({ content: INSTRUMENT });

const out = await page.evaluate(async ({ blocks, frames }) => {
  const P = window.__p84;
  const ctx = window.__game;
  P.freeze(); await P.settle(60);
  const smaa = P.smaa;
  const KS = [1, 2, 4, 8];

  const arms = [
    { key: 'HIGH   thr 0.022 (shipped)', preset: 2, thr: 0.022 },
    { key: 'HIGH   thr 0.05',            preset: 2, thr: 0.05 },
    { key: 'HIGH   thr 0.10',            preset: 2, thr: 0.10 },
    { key: 'HIGH   thr 0.20',            preset: 2, thr: 0.20 },
    { key: 'MEDIUM thr 0.022',           preset: 1, thr: 0.022 },
    { key: 'LOW    thr 0.022',           preset: 0, thr: 0.022 },
  ];
  const apply = (a) => { smaa.applyPreset(a.preset); smaa.edgeDetectionMaterial.edgeDetectionThreshold = a.thr; };
  for (const a of arms) { apply(a); await P.settle(24); }

  const series = {}; const cov = {};
  for (const a of arms) series[a.key] = KS.map(() => []);
  for (let b = 0; b < blocks; b++) {
    for (const a of arms) {
      apply(a);
      for (let ki = 0; ki < KS.length; ki++) {
        P.setRepeat(KS[ki]);
        await P.settle(12);
        series[a.key][ki].push(await P.sample(frames));
      }
      P.setRepeat(1);
      if (b === 0) { await P.settle(6); cov[a.key] = P.edgeCoverage(); }
    }
  }
  apply(arms[0]); P.setRepeat(1); await P.settle(20); P.thaw();

  const res = {};
  for (const a of arms) {
    const ys = series[a.key].map((x) => P.med(x));
    res[a.key] = { ms: ys.map((v) => +v.toFixed(1)), slopeMs: +P.fit(KS, ys).toFixed(2), edgePct: cov[a.key] };
  }
  return { res, info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId,
                        buffer: [ctx.renderer.domElement.width, ctx.renderer.domElement.height] } };
}, { blocks: BLOCKS, frames: FRAMES });

console.log(`circuit=${out.info.circuit} tier=${out.info.tier} buffer=${out.info.buffer.join('x')} pinnedPR=${pinned}\n`);
console.log('     K=1     K=2     K=4     K=8   ms/invocation   edges%   configuration');
for (const [k, r] of Object.entries(out.res)) {
  console.log(`${r.ms.map((v) => String(v).padStart(8)).join('')}   ${String(r.slopeMs).padStart(9)} ms   ${String(r.edgePct).padStart(6)}   ${k}`);
}
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
