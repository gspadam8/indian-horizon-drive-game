#!/usr/bin/env node
/**
 * probe80 — what does the FINAL SMAA+grain pass actually cost, and why?
 *
 * ── why this probe exists in this shape ──────────────────────────────────────
 * probe79 tried per-pass GPU attribution with EXT_disjoint_timer_query_webgl2
 * and produced a table in which SMAA's `clearPass` — a glClear that issues ZERO
 * draw calls — measured 20.7 ms, the three SMAA sub-passes summed to 71 ms
 * inside a 25 ms parent, and one frame's `postFX.render` measured 76 ms against
 * a 36.7 ms wall frame. Every one of those is impossible, and they are all the
 * same artefact: ANGLE-on-Metal resolves TIME_ELAPSED at COMMAND-BUFFER
 * granularity, so any bracket that does not enclose whole submissions reports
 * the whole submission. Sub-frame GPU timing is simply not available here.
 *
 * That matters beyond this probe, because it is almost certainly where "the
 * SMAA+grain EffectPass measures 15.3 ms of a 33 ms frame" came from: a
 * per-pass bracket (GPU or CPU) on a pipeline that only resolves per frame,
 * with the last pass of the frame absorbing the backlog of everything queued
 * before it. HANDOFF §6.3 — verify the test, not just the fix.
 *
 * So this probe measures the only thing that is honest here: WHOLE FRAMES,
 * ablated one thing at a time, in milliseconds, with the perf governor pinned
 * (§6.11), one browser for the process (§6.10), and a re-measured baseline at
 * the end so drift is visible rather than assumed.
 *
 * It also reads back SMAA's own edge buffer and reports the fraction of pixels
 * flagged as edges — the quantity that actually drives the weights pass's cost,
 * and something you can read instead of infer (§4).
 *
 * Usage: node tools/probe80.mjs [--circuit ashcombe-club] [--frames 90]
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', '');
const FRAMES = parseInt(arg('frames', '90'), 10);
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);

const LAUNCH_ARGS = [
  '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization', '--disable-features=CalculateNativeWinOcclusion',
  '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];

const INSTRUMENT = `
window.__p80 = (() => {
  const ctx = window.__game;
  const post = window.__post;
  const gl = ctx.renderer.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const med = (a) => { if (!a || !a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

  // ── whole-FRAME GPU timing, bracketed between rAF callbacks so the query
  //    always encloses complete command-buffer submissions. This is the
  //    granularity ANGLE/Metal can actually deliver; see the header.
  const pending = [];
  let open = null, disjoint = 0;
  const gpu = [];
  const drain = () => {
    for (let i = pending.length - 1; i >= 0; i--) {
      const q = pending[i];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
      const bad = ext ? gl.getParameter(ext.GPU_DISJOINT_EXT) : false;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      pending.splice(i, 1); gl.deleteQuery(q);
      if (bad) { disjoint++; continue; }
      gpu.push(ns / 1e6);
    }
  };

  const sample = async (n) => {
    gpu.length = 0; disjoint = 0;
    const wall = [];
    let last = performance.now();
    for (let i = 0; i < n; i++) {
      await raf();
      const now = performance.now();
      if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(open); open = null; }
      drain();
      wall.push(now - last); last = now;
      if (ext) { open = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, open); }
    }
    for (let i = 0; i < 10; i++) { await raf(); drain(); }
    if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); gl.deleteQuery(open); open = null; }
    return {
      gpuMs: +med(gpu).toFixed(2), wallMs: +med(wall).toFixed(2),
      fps: Math.round(1000 / med(wall)), disjoint,
      draws: ctx.renderer.info.render.calls, tris: ctx.renderer.info.render.triangles,
    };
  };
  const settle = async (n) => { for (let i = 0; i < n; i++) await raf(); };

  // ── the last pass, and handles on the two effects inside it.
  const passes = post.composer.passes;
  const last = passes[passes.length - 1];
  const smaa = last.effects.find((e) => e.name === 'SMAAEffect') || null;
  const grain = last.effects.find((e) => e.name === 'FilmGrainEffect') || null;
  const allEffects = last.effects.slice();

  /** Rebuild the final pass from a subset of its effects. */
  const setLast = (list) => { last.setEffects(list.slice()); last.recompile(); };

  // ── EDGE COVERAGE, read rather than inferred.
  //    The SMAA weights shader early-outs on pixels whose edge texel is zero, so
  //    the fraction of NON-ZERO edge texels is the multiplier on its cost. Read
  //    the buffer back and count.
  let buf = null;
  const edgeCoverage = () => {
    if (!smaa) return null;
    const rt = smaa.renderTargetEdges;
    const w = rt.width, h = rt.height;
    if (!buf || buf.length < w * h * 4) buf = new Uint8Array(w * h * 4);
    ctx.renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
    let any = 0, both = 0;
    for (let i = 0, n = w * h * 4; i < n; i += 4) {
      const x = buf[i] > 0, y = buf[i + 1] > 0;
      if (x || y) any++;
      if (x && y) both++;
    }
    return { w, h, px: w * h, anyPct: +(100 * any / (w * h)).toFixed(2), bothPct: +(100 * both / (w * h)).toFixed(2) };
  };

  return { sample, settle, raf, setLast, allEffects, smaa, grain, last, edgeCoverage, med };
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
  ctx.env.setTimeOfDay(12.0);
  ctx.env.setWeather(0.25, 0);
  const smp = { position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
                right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(ctx.road.length * 0.31, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  for (let i = 0; i < 240; i++) await new Promise((r) => requestAnimationFrame(r));
});

await page.addScriptTag({ content: INSTRUMENT });

const out = await page.evaluate(async (frames) => {
  const P = window.__p80;
  const ctx = window.__game;
  const rows = [];
  const run = async (label, before, after) => {
    if (before) before();
    await P.settle(40);
    const s = await P.sample(frames);
    rows.push({ label, ...s, edges: P.edgeCoverage() });
    if (after) after();
  };

  const all = P.allEffects, smaa = P.smaa, grain = P.grain;
  const t0 = smaa ? smaa.edgeDetectionMaterial.edgeDetectionThreshold : null;

  await run('A baseline (SMAA HIGH @ threshold ' + t0 + ' + grain)');
  await run('B grain only  (SMAA removed)', () => P.setLast(grain ? [grain] : []), null);
  await run('C bare blit   (both removed)', () => P.setLast([]), null);
  await run('D SMAA only   (grain removed)', () => P.setLast(smaa ? [smaa] : []), null);
  await run('E baseline restored', () => P.setLast(all), null);

  // Threshold sweep on the real chain — the quantity that drives how many
  // pixels the weights shader has to do real work for.
  const sweep = [];
  for (const th of [0.022, 0.05, 0.1, 0.2, 1.0]) {
    smaa.edgeDetectionMaterial.edgeDetectionThreshold = th;
    await P.settle(40);
    const s = await P.sample(frames);
    sweep.push({ threshold: th, ...s, edges: P.edgeCoverage() });
  }
  smaa.edgeDetectionMaterial.edgeDetectionThreshold = t0;

  // Preset sweep: search-step counts, the other multiplier.
  const presets = [];
  for (const [name, p] of [['LOW', 0], ['MEDIUM', 1], ['HIGH', 2], ['ULTRA', 3]]) {
    smaa.applyPreset(p);
    smaa.edgeDetectionMaterial.edgeDetectionThreshold = t0;
    await P.settle(40);
    const s = await P.sample(frames);
    presets.push({ preset: name, ...s, edges: P.edgeCoverage() });
  }
  smaa.applyPreset(2);
  smaa.edgeDetectionMaterial.edgeDetectionThreshold = t0;
  await P.settle(40);
  const final = await P.sample(frames);

  return { rows, sweep, presets, final,
           info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId,
                   buffer: [ctx.renderer.domElement.width, ctx.renderer.domElement.height] } };
}, FRAMES);

const fmt = (r) => `${String(r.gpuMs).padStart(7)} ${String(r.wallMs).padStart(7)} ${String(r.fps).padStart(4)}  ` +
  `${r.edges ? String(r.edges.anyPct).padStart(6) + '% edges' : '            '}`;
console.log(`circuit=${out.info.circuit} tier=${out.info.tier} buffer=${out.info.buffer.join('x')} pinnedPR=${pinned}\n`);
console.log('  gpuMs   wallMs  fps   edge coverage   arm');
for (const r of out.rows) console.log(`${fmt(r)}   ${r.label}`);
console.log('\n── edge-detection threshold sweep (SMAA HIGH) ──');
console.log('  gpuMs   wallMs  fps   edge coverage   threshold');
for (const r of out.sweep) console.log(`${fmt(r)}   ${r.threshold}`);
console.log('\n── preset sweep (threshold held at the shipped value) ──');
console.log('  gpuMs   wallMs  fps   edge coverage   preset');
for (const r of out.presets) console.log(`${fmt(r)}   ${r.preset}`);
console.log(`\nrestored: gpu=${out.final.gpuMs} wall=${out.final.wallMs} fps=${out.final.fps}`);
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
