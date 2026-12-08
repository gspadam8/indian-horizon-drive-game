#!/usr/bin/env node
/**
 * probe85 — before/after for the SMAA edge-detection colour-space fix.
 *
 * The "before" arm is reconstructed by REVERSING the patch on the live
 * material — strip the prepended helper, put `texture2D(inputBuffer,` back,
 * restore the 0.022 linear threshold — so both arms are measured in one
 * process, on one GPU, minutes apart at most. On a machine that drifted from
 * 36 ms to 65 ms inside a single sequential probe run, comparing against a
 * number from a previous process would be comparing against the load average.
 *
 * Reports, per arm: edge coverage (read out of SMAA's edge buffer), the pass's
 * marginal cost by the probe83 slope method, and the shader's compile status.
 *
 * Usage: node tools/probe85.mjs [--circuit ashcombe-club] [--blocks 6] [--frames 18]
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', '');
const BLOCKS = parseInt(arg('blocks', '6'), 10);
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
window.__p85 = (() => {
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
  if (!last.__p85) {
    last.__p85 = true;
    const orig = last.render.bind(last);
    last.render = function (...a) { for (let i = 0; i < repeat; i++) orig(...a); };
  }
  const smaa = last.effects.find((e) => e.name === 'SMAAEffect');
  const mat = smaa.edgeDetectionMaterial;
  /** The shipped (patched) source, captured before anything is reversed. */
  const shipped = mat.fragmentShader;
  const patched = shipped.indexOf('hdEdgeTap') >= 0;
  /** Exact textual inverse of the patch in PostFX.useEncodedEdgeDetection. */
  const stock = patched
    ? shipped.slice(shipped.indexOf('void main()') >= 0 ? 0 : 0)
        .replace(/vec3 hdEdgeEncode[\\s\\S]*?\\n\\}\\n/, '')
        .replace(/vec3 hdEdgeTap[\\s\\S]*?\\n\\}\\n/, '')
        .replace(/hdEdgeTap\\(inputBuffer,/g, 'texture2D(inputBuffer,')
        .replace(/^\\s+/, '')
    : shipped;

  const useEncoded = (on) => {
    mat.fragmentShader = on ? shipped : stock;
    mat.edgeDetectionThreshold = on ? 0.05 : 0.022;
    mat.needsUpdate = true;
  };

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

  return { sample, settle, raf, med, freeze, thaw, smaa, mat, useEncoded, edgeCoverage, fit,
           setRepeat: (k) => { repeat = k; }, patched,
           stockHasTap: stock.indexOf('hdEdgeTap') < 0, shippedLen: shipped.length, stockLen: stock.length };
})();
`;

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
if (CIRCUIT) await context.addInitScript((cid) => { try { localStorage.setItem('horizondrive.circuit', cid); } catch { /**/ } }, CIRCUIT);
const page = await context.newPage();
const logs = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${m.type()}] ${m.text().slice(0, 300)}`); });
page.on('pageerror', (e) => logs.push('PAGEERROR ' + String(e).slice(0, 300)));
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
  const P = window.__p85;
  const ctx = window.__game;
  P.freeze(); await P.settle(60);
  const KS = [1, 2, 4, 8];

  // Coverage at several times of day: the whole argument for the fix is that
  // linear-space thresholding behaves differently in the shadows and in the
  // highlights, so one noon reading would not test it.
  const hours = [12.0, 17.6, 21.9, 6.4];
  const coverage = [];
  for (const h of hours) {
    ctx.env.setTimeOfDay(h);
    await P.settle(45);
    P.useEncoded(false); await P.settle(12);
    const before = P.edgeCoverage();
    P.useEncoded(true); await P.settle(12);
    const after = P.edgeCoverage();
    coverage.push({ hour: h, beforePct: before, afterPct: after });
  }
  ctx.env.setTimeOfDay(12.0); await P.settle(45);

  const arms = [
    { key: 'BEFORE  linear taps, threshold 0.022', on: false },
    { key: 'AFTER   encoded taps, threshold 0.05', on: true },
  ];
  for (const a of arms) { P.useEncoded(a.on); await P.settle(24); }

  const series = {}; for (const a of arms) series[a.key] = KS.map(() => []);
  const cov = {};
  for (let b = 0; b < blocks; b++) {
    for (const a of arms) {
      P.useEncoded(a.on);
      for (let ki = 0; ki < KS.length; ki++) {
        P.setRepeat(KS[ki]); await P.settle(12);
        series[a.key][ki].push(await P.sample(frames));
      }
      P.setRepeat(1);
      if (b === 0) { await P.settle(6); cov[a.key] = P.edgeCoverage(); }
    }
  }
  P.useEncoded(true); P.setRepeat(1); await P.settle(20); P.thaw();

  const res = {};
  for (const a of arms) {
    const ys = series[a.key].map((x) => P.med(x));
    res[a.key] = { ms: ys.map((v) => +v.toFixed(1)), slopeMs: +P.fit(KS, ys).toFixed(2), edgePct: cov[a.key] };
  }
  return { res, coverage, patched: P.patched, stockClean: P.stockHasTap,
           shippedLen: P.shippedLen, stockLen: P.stockLen,
           info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId,
                   buffer: [ctx.renderer.domElement.width, ctx.renderer.domElement.height] } };
}, { blocks: BLOCKS, frames: FRAMES });

console.log(`circuit=${out.info.circuit} tier=${out.info.tier} buffer=${out.info.buffer.join('x')} pinnedPR=${pinned}`);
console.log(`shader patch applied in the shipped build: ${out.patched}` +
            `   reversal is clean: ${out.stockClean}   (${out.shippedLen} -> ${out.stockLen} chars)\n`);
console.log('edge coverage, % of the frame flagged for the weights shader:');
console.log('  hour   before(linear 0.022)   after(encoded 0.05)');
for (const c of out.coverage) {
  console.log(`  ${String(c.hour).padStart(4)}   ${String(c.beforePct).padStart(19)}%   ${String(c.afterPct).padStart(17)}%`);
}
console.log('\nmarginal cost of the final SMAA+grain pass (slope over K = 1/2/4/8):');
console.log('     K=1     K=2     K=4     K=8   ms/invocation   edges%   arm');
for (const [k, r] of Object.entries(out.res)) {
  console.log(`${r.ms.map((v) => String(v).padStart(8)).join('')}   ${String(r.slopeMs).padStart(9)} ms   ${String(r.edgePct).padStart(6)}   ${k}`);
}
const b = out.res['BEFORE  linear taps, threshold 0.022'], a = out.res['AFTER   encoded taps, threshold 0.05'];
if (a && b) console.log(`\n  saved: ${(b.slopeMs - a.slopeMs).toFixed(2)} ms/frame ` +
                        `(${(100 * (b.slopeMs - a.slopeMs) / b.slopeMs).toFixed(0)} % of the pass)`);
if (logs.length) { console.log('\nconsole:'); for (const l of logs.slice(0, 10)) console.log('  ' + l); }
else console.log('\nconsole: clean (no errors, no warnings)');
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
