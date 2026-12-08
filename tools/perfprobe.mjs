#!/usr/bin/env node
// Per-circuit frame profile: fps, ms/frame, per-subsystem update cost, draws/tris.
import { chromium } from 'playwright';

const circuit = process.argv[2] || 'monte-carlo';
const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().slice(0, 200)); });
page.on('pageerror', (e) => errs.push(String(e.message).slice(0, 200)));

await page.goto(`http://127.0.0.1:5199/?circuit=${circuit}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const timings = {};
  const wrap = (obj, method, name) => {
    if (!obj || typeof obj[method] !== 'function') return;
    const orig = obj[method].bind(obj);
    timings[name] = 0;
    obj[method] = (...a) => { const t = performance.now(); const r = orig(...a); timings[name] += performance.now() - t; return r; };
  };
  wrap(ctx.env, 'update', 'env');
  wrap(ctx.terrain, 'update', 'terrain');
  wrap(ctx.road, 'update', 'road');
  wrap(ctx.scatter, 'update', 'scatter');
  wrap(ctx.props, 'update', 'props');
  wrap(ctx.vehicleModel, 'sync', 'vehicleModel');
  wrap(ctx.vehicleFX, 'update', 'vehicleFX');
  wrap(ctx.traffic, 'update', 'traffic');
  wrap(ctx.cameraRig, 'update', 'cameraRig');
  wrap(ctx.audio, 'update', 'audio');
  wrap(ctx.physics, 'step', 'physics(120Hz)');
  wrap(ctx.postFX, 'render', 'postFX.render');
  const f0 = ctx.frame, t0 = performance.now();
  for (let i = 0; i < 120; i++) await wait();
  const wall = performance.now() - t0;
  const frames = ctx.frame - f0;
  const perFrame = {};
  for (const k of Object.keys(timings)) perFrame[k] = +(timings[k] / frames).toFixed(2);
  const info = ctx.renderer.info;
  return {
    fps: Math.round((frames / wall) * 1000),
    msPerFrame: +(wall / frames).toFixed(2),
    perFrame,
    draws: info.render.calls, tris: info.render.triangles,
    programs: info.programs.length,
    geoms: info.memory.geometries, texs: info.memory.textures,
  };
});
console.log(circuit, JSON.stringify(out, null, 1));
if (errs.length) console.log('ERRORS:', errs.slice(0, 4));
await browser.close();
