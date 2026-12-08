#!/usr/bin/env node
/**
 * probe86 — amplified paired A/B for the final pass, with a null control.
 *
 * probe85 swept K = 1,2,4,8 *inside* each arm and fitted a slope. On a quiet
 * machine that works (probe83); on this one the baseline moved 213 -> 253 ms
 * across a single sweep, so the drift aliased straight onto K and the fit
 * reported the patched shader as 3.8 ms SLOWER — a change of a sign, from ~30
 * extra ALU ops in a pass that got 43 % less work to do. That is not a result,
 * it is the load average.
 *
 * This design removes both failure modes:
 *
 *   AMPLIFY — the pass under test is rendered K = 24 times per frame, so a
 *   0.5 ms/invocation difference between arms shows up as 12 ms of frame time.
 *
 *   REVERSE — arms alternate A B B A within each block, so any drift that is
 *   linear in time cancels exactly in the paired difference instead of being
 *   attributed to whichever arm was measured later.
 *
 *   CONTROL — a NULL pair (the same configuration against itself, run through
 *   the identical machinery including the shader recompile) establishes what
 *   "no difference" measures as. Any A/B smaller than the null is not a result.
 *
 * Usage: node tools/probe86.mjs [--circuit ashcombe-club] [--blocks 8] [--k 24]
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', '');
const BLOCKS = parseInt(arg('blocks', '8'), 10);
const K = parseInt(arg('k', '24'), 10);
const FRAMES = parseInt(arg('frames', '14'), 10);
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);

const LAUNCH_ARGS = [
  '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization', '--disable-features=CalculateNativeWinOcclusion',
  '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];

const INSTRUMENT = `
window.__p86 = (() => {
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
  if (!last.__p86) {
    last.__p86 = true;
    const orig = last.render.bind(last);
    last.render = function (...a) { for (let i = 0; i < repeat; i++) orig(...a); };
  }
  const smaa = last.effects.find((e) => e.name === 'SMAAEffect');
  const mat = smaa.edgeDetectionMaterial;
  const shipped = mat.fragmentShader;
  const patched = shipped.indexOf('hdEdgeTap') >= 0;
  const stock = patched
    ? shipped.replace(/vec3 hdEdgeEncode[\\s\\S]*?\\n\\}\\n/, '')
             .replace(/vec3 hdEdgeTap[\\s\\S]*?\\n\\}\\n/, '')
             .replace(/hdEdgeTap\\(inputBuffer,/g, 'texture2D(inputBuffer,')
             .replace(/^\\s+/, '')
    : shipped;

  /** Arm definitions. Every arm goes through the same recompile path. */
  const setArm = (name) => {
    if (name === 'AFTER') { mat.fragmentShader = shipped; mat.edgeDetectionThreshold = 0.05; smaa.applyPreset(2); mat.edgeDetectionThreshold = 0.05; }
    else if (name === 'BEFORE') { mat.fragmentShader = stock; smaa.applyPreset(2); mat.edgeDetectionThreshold = 0.022; }
    else if (name === 'AFTER-MED') { mat.fragmentShader = shipped; smaa.applyPreset(1); mat.edgeDetectionThreshold = 0.05; }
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

  return { sample, settle, raf, med, freeze, thaw, setArm, edgeCoverage,
           setRepeat: (k) => { repeat = k; }, patched, reversalClean: stock.indexOf('hdEdgeTap') < 0 };
})();
`;

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
if (CIRCUIT) await context.addInitScript((cid) => { try { localStorage.setItem('horizondrive.circuit', cid); } catch { /**/ } }, CIRCUIT);
const page = await context.newPage();
const logs = [];
page.on('console', (m) => { if (m.type() === 'error') logs.push(`[error] ${m.text().slice(0, 300)}`); });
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

const out = await page.evaluate(async ({ blocks, k, frames }) => {
  const P = window.__p86;
  const ctx = window.__game;
  P.freeze(); await P.settle(60);

  const pairs = [
    { key: 'NULL   BEFORE vs BEFORE  [control]', a: 'BEFORE', b: 'BEFORE' },
    { key: 'FIX    BEFORE vs AFTER',             a: 'BEFORE', b: 'AFTER' },
    { key: 'FIX+MED BEFORE vs AFTER-MED',        a: 'BEFORE', b: 'AFTER-MED' },
  ];
  for (const arm of ['BEFORE', 'AFTER', 'AFTER-MED']) { P.setArm(arm); await P.settle(24); }

  const one = async (arm) => { P.setArm(arm); P.setRepeat(k); await P.settle(10); const v = await P.sample(frames); P.setRepeat(1); return v; };
  const cov = {};
  for (const arm of ['BEFORE', 'AFTER', 'AFTER-MED']) { P.setArm(arm); await P.settle(14); cov[arm] = P.edgeCoverage(); }

  const diffs = {}; const raw = {};
  for (const p of pairs) { diffs[p.key] = []; raw[p.key] = { a: [], b: [] }; }
  for (let bIdx = 0; bIdx < blocks; bIdx++) {
    for (const p of pairs) {
      // A B B A: the mean time-of-measurement of A equals that of B, so a drift
      // that is linear in time contributes exactly zero to (B - A).
      const a1 = await one(p.a);
      const b1 = await one(p.b);
      const b2 = await one(p.b);
      const a2 = await one(p.a);
      const A = (a1 + a2) / 2, B = (b1 + b2) / 2;
      diffs[p.key].push((B - A) / k);
      raw[p.key].a.push(A); raw[p.key].b.push(B);
    }
  }
  P.setArm('AFTER'); P.setRepeat(1); await P.settle(20); P.thaw();

  const res = {};
  for (const p of pairs) {
    const d = diffs[p.key];
    res[p.key] = {
      dMsPerInvocation: +P.med(d).toFixed(3),
      spread: +(Math.max(...d) - Math.min(...d)).toFixed(3),
      all: d.map((v) => +v.toFixed(2)),
      aMs: +P.med(raw[p.key].a).toFixed(1), bMs: +P.med(raw[p.key].b).toFixed(1),
    };
  }
  return { res, cov, k, blocks, patched: P.patched, reversalClean: P.reversalClean,
           info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId,
                   buffer: [ctx.renderer.domElement.width, ctx.renderer.domElement.height] } };
}, { blocks: BLOCKS, k: K, frames: FRAMES });

console.log(`circuit=${out.info.circuit} tier=${out.info.tier} buffer=${out.info.buffer.join('x')} ` +
            `pinnedPR=${pinned}  K=${out.k}  blocks=${out.blocks} (A B B A each)`);
console.log(`shader patch live: ${out.patched}   reversal clean: ${out.reversalClean}\n`);
console.log('edge coverage at noon, % of the frame the weights shader must work on:');
for (const [k, v] of Object.entries(out.cov)) console.log(`  ${k.padEnd(10)} ${String(v).padStart(6)}%`);
console.log('\nΔ per invocation of the final pass (negative = the second arm is cheaper):');
console.log('   Δ ms   spread   A ms    B ms   pair');
for (const [k, r] of Object.entries(out.res)) {
  console.log(`${String(r.dMsPerInvocation).padStart(8)}${String(r.spread).padStart(9)}` +
              `${String(r.aMs).padStart(8)}${String(r.bMs).padStart(8)}   ${k}`);
}
const nul = out.res['NULL   BEFORE vs BEFORE  [control]'];
console.log(`\n  The null control's own spread is ${nul.spread} ms/invocation. Any Δ smaller`);
console.log('  than that is not a measurement, whatever its sign.');
if (logs.length) { console.log('\nconsole errors:'); for (const l of logs.slice(0, 8)) console.log('  ' + l); }
else console.log('\nconsole: no errors');
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
