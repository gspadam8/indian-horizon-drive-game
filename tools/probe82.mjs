#!/usr/bin/env node
/**
 * probe82 — where the frame ACTUALLY goes, pass by pass, paired and interleaved.
 *
 * Same block design as probe81 (one sample of every arm per block, delta taken
 * within the block) because this machine drifts by more than every effect in
 * the table put together. Arms are whole composer passes plus two controls.
 *
 * Usage: node tools/probe82.mjs [--circuit ashcombe-club] [--blocks 9] [--frames 24]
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
window.__p82 = (() => {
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
  const rig = ctx.cameraRig;
  const rigUpdate = rig.update.bind(rig);
  const freeze = () => { rig.update = () => {}; if (ctx.traffic && ctx.traffic.object) ctx.traffic.object.visible = false; };
  const thaw = () => { rig.update = rigUpdate; if (ctx.traffic && ctx.traffic.object) ctx.traffic.object.visible = true; };
  return { sample, settle, raf, med, freeze, thaw, passes: post.composer.passes, composer: post.composer };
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
  const P = window.__p82;
  const ctx = window.__game;
  P.freeze(); await P.settle(60);

  const passes = P.passes;
  const label = passes.map((p, i) => i + ':' + p.name + (p.effects ? '(' + p.effects.map((e) => e.name.replace('Effect', '')).join(',') + ')' : ''));
  const wasEnabled = passes.map((p) => p.enabled);
  const setAll = () => passes.forEach((p, i) => { p.enabled = wasEnabled[i]; });
  const only = (keep) => passes.forEach((p, i) => { p.enabled = wasEnabled[i] && keep(i); });

  const baseSize = [ctx.renderer.domElement.width, ctx.renderer.domElement.height];
  const setHalf = (on) => P.composer.setSize(on ? (baseSize[0] >> 1) : baseSize[0], on ? (baseSize[1] >> 1) : baseSize[1], false);

  const arms = [{ key: 'base', apply: setAll }];
  passes.forEach((p, i) => {
    if (!wasEnabled[i] || i === 0) return;             // pass 0 is the scene itself
    arms.push({ key: 'off ' + label[i], apply: () => { setAll(); p.enabled = false; } });
  });
  arms.push({ key: 'POST OFF (RenderPass only)', apply: () => only((i) => i === 0) });
  arms.push({ key: 'halfRes [control]', apply: setAll });

  for (const a of arms) { a.apply(); if (a.key.startsWith('halfRes')) setHalf(true); await P.settle(24); if (a.key.startsWith('halfRes')) setHalf(false); }
  setAll(); await P.settle(40);

  const data = {}; for (const a of arms) data[a.key] = { wall: [], gpu: [], draws: [] };
  for (let b = 0; b < blocks; b++) {
    for (const a of arms) {
      a.apply();
      if (a.key.startsWith('halfRes')) setHalf(true);
      await P.settle(16);
      const s = await P.sample(frames);
      data[a.key].wall.push(s.wall); data[a.key].gpu.push(s.gpu);
      data[a.key].draws.push(ctx.renderer.info.render.calls);
      if (a.key.startsWith('halfRes')) setHalf(false);
    }
  }
  setAll(); setHalf(false); await P.settle(30); P.thaw();

  const res = {};
  for (const a of arms) {
    const w = data[a.key].wall, g = data[a.key].gpu;
    res[a.key] = {
      wallMs: +P.med(w).toFixed(2), gpuMs: +P.med(g).toFixed(2),
      dWallMs: +P.med(w.map((v, i) => v - data.base.wall[i])).toFixed(2),
      dGpuMs: +P.med(g.map((v, i) => v - data.base.gpu[i])).toFixed(2),
      draws: P.med(data[a.key].draws),
      spread: +(Math.max(...w) - Math.min(...w)).toFixed(1),
    };
  }
  return { res, label, info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId, buffer: baseSize } };
}, { blocks: BLOCKS, frames: FRAMES });

console.log(`circuit=${out.info.circuit} tier=${out.info.tier} buffer=${out.info.buffer.join('x')} pinnedPR=${pinned}\n`);
console.log('  wallMs   Δwall   gpuMs    Δgpu  draws  spread   arm');
for (const [k, r] of Object.entries(out.res)) {
  console.log(`${String(r.wallMs).padStart(8)}${String(r.dWallMs >= 0 ? '+' + r.dWallMs : r.dWallMs).padStart(8)}` +
              `${String(r.gpuMs).padStart(8)}${String(r.dGpuMs >= 0 ? '+' + r.dGpuMs : r.dGpuMs).padStart(8)}` +
              `${String(r.draws).padStart(7)}${String(r.spread).padStart(8)}   ${k}`);
}
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
