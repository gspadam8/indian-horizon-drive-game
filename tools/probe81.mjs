#!/usr/bin/env node
/**
 * probe81 — paired, interleaved, drift-immune cost of the final SMAA+grain pass.
 *
 * probe80 measured the arms sequentially and its own re-measured baseline came
 * back at 65 ms against the 36 ms it started from: this machine is shared (load
 * average 4.4, a Blender bake and a glTF optimiser running) and a sequential
 * table is a table of drift. Every conclusion in it about a 3 ms effect was
 * noise. HANDOFF §6.1 and probe4's own footer say as much about contended
 * sequential ablations; this probe is the answer to it.
 *
 * Method:
 *   - Each BLOCK contains one sample of EVERY arm, in the same order. Slow
 *     drift moves all arms in a block together, so the within-block delta
 *     against the baseline arm is clean; the reported number is the median of
 *     those per-block deltas across many blocks.
 *   - Frame content is FROZEN: camera pinned, rivals hidden, time of day fixed,
 *     car parked. An arm that renders a different image is not an ablation.
 *   - Every arm's shader variant is pre-warmed before the first measured block,
 *     so a recompile hitch cannot land inside a measured window.
 *   - Governor pinned (§6.11); one browser, one context (§6.10).
 *   - Wall-clock ms is the headline: whole-frame GPU queries are available but
 *     ANGLE/Metal only resolves them per command buffer, and under this much
 *     CPU contention the wall frame is what the player gets. Both are printed.
 *
 * Usage: node tools/probe81.mjs [--circuit ashcombe-club] [--blocks 9] [--frames 24]
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', '');
const BLOCKS = parseInt(arg('blocks', '9'), 10);
const FRAMES = parseInt(arg('frames', '24'), 10);
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);

const LAUNCH_ARGS = [
  '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization', '--disable-features=CalculateNativeWinOcclusion',
  '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];

const INSTRUMENT = `
window.__p81 = (() => {
  const ctx = window.__game;
  const post = window.__post;
  const gl = ctx.renderer.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const med = (a) => { if (!a || !a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

  const pending = []; let open = null; const gpu = [];
  const drain = () => {
    for (let i = pending.length - 1; i >= 0; i--) {
      const q = pending[i];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
      const bad = ext ? gl.getParameter(ext.GPU_DISJOINT_EXT) : false;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      pending.splice(i, 1); gl.deleteQuery(q);
      if (!bad) gpu.push(ns / 1e6);
    }
  };
  const sample = async (n) => {
    gpu.length = 0;
    const wall = []; let last = performance.now();
    for (let i = 0; i < n; i++) {
      await raf();
      const now = performance.now();
      if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(open); open = null; }
      drain();
      wall.push(now - last); last = now;
      if (ext) { open = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, open); }
    }
    for (let i = 0; i < 8; i++) { await raf(); drain(); }
    if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); gl.deleteQuery(open); open = null; }
    return { wall: med(wall), gpu: med(gpu) };
  };
  const settle = async (n) => { for (let i = 0; i < n; i++) await raf(); };

  // ── freeze the frame's CONTENT so the only variable is the pass under test.
  const rig = ctx.cameraRig;
  const rigUpdate = rig.update.bind(rig);
  const freeze = () => {
    rig.update = () => {};
    if (ctx.traffic && ctx.traffic.object) ctx.traffic.object.visible = false;
  };
  const thaw = () => { rig.update = rigUpdate; if (ctx.traffic && ctx.traffic.object) ctx.traffic.object.visible = true; };

  const passes = post.composer.passes;
  const last = passes[passes.length - 1];
  const smaa = last.effects.find((e) => e.name === 'SMAAEffect') || null;
  const grain = last.effects.find((e) => e.name === 'FilmGrainEffect') || null;
  const all = last.effects.slice();
  const baseThreshold = smaa ? smaa.edgeDetectionMaterial.edgeDetectionThreshold : null;
  const setLast = (list) => { last.setEffects(list.slice()); last.recompile(); };

  let buf = null;
  const edgeCoverage = () => {
    if (!smaa || last.effects.indexOf(smaa) < 0) return null;
    const rt = smaa.renderTargetEdges, w = rt.width, h = rt.height;
    if (!buf || buf.length < w * h * 4) buf = new Uint8Array(w * h * 4);
    ctx.renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
    let any = 0;
    for (let i = 0, n = w * h * 4; i < n; i += 4) if (buf[i] > 0 || buf[i + 1] > 0) any++;
    return +(100 * any / (w * h)).toFixed(2);
  };

  return { sample, settle, raf, med, freeze, thaw, setLast, all, smaa, grain, last,
           baseThreshold, edgeCoverage };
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
  for (let i = 0; i < 200; i++) await new Promise((r) => requestAnimationFrame(r));
});

await page.addScriptTag({ content: INSTRUMENT });

const out = await page.evaluate(async ({ blocks, frames }) => {
  const P = window.__p81;
  const ctx = window.__game;
  P.freeze();
  await P.settle(60);

  const T = P.baseThreshold;
  /** Each arm is a mutation applied before its sample; all restore state itself. */
  const arms = [
    { key: 'base',        apply: () => { P.setLast(P.all); P.smaa.applyPreset(2); P.smaa.edgeDetectionMaterial.edgeDetectionThreshold = T; } },
    { key: 'noSMAA',      apply: () => { P.setLast(P.grain ? [P.grain] : []); } },
    { key: 'noGrain',     apply: () => { P.setLast(P.smaa ? [P.smaa] : []); P.smaa.applyPreset(2); P.smaa.edgeDetectionMaterial.edgeDetectionThreshold = T; } },
    { key: 'bareBlit',    apply: () => { P.setLast([]); } },
    { key: 'smaaLOW',     apply: () => { P.setLast(P.all); P.smaa.applyPreset(0); P.smaa.edgeDetectionMaterial.edgeDetectionThreshold = T; } },
    { key: 'thresh0.10',  apply: () => { P.setLast(P.all); P.smaa.applyPreset(2); P.smaa.edgeDetectionMaterial.edgeDetectionThreshold = 0.1; } },
    { key: 'halfRes',     apply: () => { P.setLast(P.all); P.smaa.applyPreset(2); P.smaa.edgeDetectionMaterial.edgeDetectionThreshold = T;
                                          window.__p81halfRes = true; } },
  ];
  // `halfRes` is the control: an arm that is KNOWN to be a large change. If the
  // instrument cannot see it, nothing else in the table means anything
  // (HANDOFF §6.3 — three false-negative ablations blamed three wrong owners).
  const composer = window.__post.composer;
  const baseSize = [ctx.renderer.domElement.width, ctx.renderer.domElement.height];
  const setHalf = (on) => {
    const w = on ? Math.round(baseSize[0] / 2) : baseSize[0];
    const h = on ? Math.round(baseSize[1] / 2) : baseSize[1];
    composer.setSize(w, h, false);
  };

  // ── pre-warm every variant so no recompile lands in a measured window.
  for (const a of arms) { a.apply(); if (a.key === 'halfRes') setHalf(true); await P.settle(30); if (a.key === 'halfRes') setHalf(false); }
  arms[0].apply(); await P.settle(60);

  const data = {}; for (const a of arms) data[a.key] = { wall: [], gpu: [] };
  const edges = {};
  for (let b = 0; b < blocks; b++) {
    for (const a of arms) {
      a.apply();
      if (a.key === 'halfRes') setHalf(true);
      await P.settle(18);
      const s = await P.sample(frames);
      data[a.key].wall.push(s.wall);
      data[a.key].gpu.push(s.gpu);
      if (b === 0) edges[a.key] = P.edgeCoverage();
      if (a.key === 'halfRes') setHalf(false);
    }
  }
  arms[0].apply(); setHalf(false); await P.settle(30);
  P.thaw();

  const res = {};
  for (const a of arms) {
    const w = data[a.key].wall, g = data[a.key].gpu;
    const dw = w.map((v, i) => v - data.base.wall[i]);
    const dg = g.map((v, i) => v - data.base.gpu[i]);
    res[a.key] = {
      wallMs: +P.med(w).toFixed(2), gpuMs: +P.med(g).toFixed(2),
      dWallMs: +P.med(dw).toFixed(2), dGpuMs: +P.med(dg).toFixed(2),
      wallSpread: +(Math.max(...w) - Math.min(...w)).toFixed(2),
      edgePct: edges[a.key],
    };
  }
  return { res, blocks, frames, baseThreshold: T,
           info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId, buffer: baseSize } };
}, { blocks: BLOCKS, frames: FRAMES });

console.log(`circuit=${out.info.circuit} tier=${out.info.tier} buffer=${out.info.buffer.join('x')} ` +
            `pinnedPR=${pinned} blocks=${out.blocks}x${out.frames} frames  SMAA threshold=${out.baseThreshold}\n`);
console.log('  wallMs   Δwall   gpuMs    Δgpu   spread  edges%   arm');
for (const [k, r] of Object.entries(out.res)) {
  console.log(
    `${String(r.wallMs).padStart(8)}${String(r.dWallMs >= 0 ? '+' + r.dWallMs : r.dWallMs).padStart(8)}` +
    `${String(r.gpuMs).padStart(8)}${String(r.dGpuMs >= 0 ? '+' + r.dGpuMs : r.dGpuMs).padStart(8)}` +
    `${String(r.wallSpread).padStart(9)}${String(r.edgePct === null ? '-' : r.edgePct).padStart(8)}   ${k}`);
}
console.log('\nΔ is the median of PER-BLOCK differences against `base`, which is what makes');
console.log('this robust to the drift that made probe80 unreadable. `halfRes` is the');
console.log('positive control: if its Δ is not large and negative, distrust the whole table.');
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
