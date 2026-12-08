#!/usr/bin/env node
/**
 * probe79 — PER-PASS GPU attribution for the post chain, by timer query.
 *
 * The claim under test: "the final SMAA+grain EffectPass measures 15.3 ms of a
 * 33 ms frame". Before fixing that I have to be able to reproduce it, and to
 * reproduce it with an instrument that cannot lie in the specific way a
 * CPU-side per-pass timer lies — the last pass of a frame absorbs every queued
 * command that has not drained yet, so a naive `performance.now()` bracket
 * around the final pass reports the WHOLE frame's backlog as the final pass's
 * cost. That failure mode produces exactly a number like 15.3 ms, so it is the
 * first thing to rule out.
 *
 * Method:
 *   - EXT_disjoint_timer_query_webgl2, which is a GPU-side counter and is
 *     immune to the backlog artefact above. Verified present on ANGLE/Metal by
 *     probe78.
 *   - Only ONE TIME_ELAPSED query may be active at a time, so exactly one
 *     target is timed per frame, round-robin over the schedule. Every target
 *     therefore sees the same distribution of frames.
 *   - `postFX.render` is wrapped to set the frame's target and to drain
 *     finished queries, so the schedule is driven by the real frame, not by a
 *     rAF racing it.
 *   - Governor PINNED (HANDOFF §6.11) — otherwise the resolution moves under
 *     the measurement and the arms converge on whatever it decided.
 *   - Sub-passes inside SMAAEffect (clear / edge detection / weights) are timed
 *     separately, so "the pass costs X" can be broken into where X lives. The
 *     blend draw is the remainder.
 *
 * Usage: node tools/probe79.mjs [--circuit ashcombe-club] [--frames 90]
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
window.__probe79 = (() => {
  const ctx = window.__game;
  const post = window.__post;
  const gl = ctx.renderer.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) throw new Error('no EXT_disjoint_timer_query_webgl2');

  const samples = new Map();      // key -> ms[]
  const calls = new Map();        // key -> draw-call delta[]
  const pending = [];
  let key = null;                 // which target is being timed THIS frame
  let disjoint = 0;

  const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };

  const drain = () => {
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) continue;
      const bad = gl.getParameter(ext.GPU_DISJOINT_EXT);
      const ns = gl.getQueryParameter(p.q, gl.QUERY_RESULT);
      pending.splice(i, 1);
      gl.deleteQuery(p.q);
      if (bad) { disjoint++; continue; }
      push(samples, p.key, ns / 1e6);
    }
  };

  /** Wrap obj.render so that it is GPU-timed on frames whose target is k. */
  const wrap = (obj, k) => {
    if (!obj || typeof obj.render !== 'function' || obj.__p79) return false;
    const orig = obj.render.bind(obj);
    obj.__p79 = k;
    obj.render = function (...a) {
      if (key !== k) return orig(...a);
      const c0 = ctx.renderer.info.render.calls;
      const q = gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      const r = orig(...a);
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      pending.push({ key: k, q });
      push(calls, k, ctx.renderer.info.render.calls - c0);
      return r;
    };
    return true;
  };

  // ── the schedule: whole frame, then every composer pass, then SMAA's guts.
  const schedule = ['FRAME'];
  const layout = [];
  const passes = post.composer.passes;
  passes.forEach((p, i) => {
    const names = p.effects ? p.effects.map((e) => e.name).join('+') : '';
    const k = 'pass' + i + ':' + p.name + (names ? '(' + names + ')' : '');
    layout.push({ i, key: k, enabled: p.enabled, toScreen: !!p.renderToScreen, effects: names || null });
    schedule.push(k);
    wrap(p, k);
    if (p.effects) {
      for (const e of p.effects) {
        if (e.name === 'SMAAEffect') {
          window.__smaa = e;
          if (wrap(e.clearPass, 'smaa.clear')) schedule.push('smaa.clear');
          if (wrap(e.edgeDetectionPass, 'smaa.edges')) schedule.push('smaa.edges');
          if (wrap(e.weightsPass, 'smaa.weights')) schedule.push('smaa.weights');
        }
      }
    }
  });

  // FRAME wraps postFX.render itself, and also drives the schedule.
  const origRender = post.render.bind(post);
  let n = 0;
  post.render = function (dt) {
    key = schedule[n++ % schedule.length];
    if (key === 'FRAME') {
      const q = gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      origRender(dt);
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      pending.push({ key: 'FRAME', q });
    } else {
      origRender(dt);
    }
    drain();
  };

  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const med = (a) => { if (!a || !a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

  const collect = async (frames) => {
    samples.clear(); calls.clear(); disjoint = 0; n = 0;
    const wall = [];
    let last = performance.now();
    for (let i = 0; i < frames * schedule.length; i++) {
      await raf();
      const t = performance.now();
      wall.push(t - last); last = t;
    }
    for (let i = 0; i < 12; i++) { await raf(); drain(); }
    const out = {};
    for (const k of schedule) {
      out[k] = { ms: +med(samples.get(k)).toFixed(3), n: (samples.get(k) || []).length,
                 draws: med(calls.get(k)) };
    }
    return { schedule, layout, per: out, wallMsMedian: +med(wall).toFixed(2), disjoint,
             fps: Math.round(1000 / med(wall)) };
  };

  return { collect, raf, schedule, layout, smaa: () => window.__smaa };
})();
`;

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
if (CIRCUIT) {
  await context.addInitScript((cid) => { try { localStorage.setItem('horizondrive.circuit', cid); } catch { /* private */ } }, CIRCUIT);
}
const page = await context.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 400)));
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
// Pin the governor the instant the context exists — HANDOFF §6.11.
const pinned = await page.evaluate(() => {
  const r = window.__game.renderer;
  const pr = r.getPixelRatio();
  r.setPixelRatio = () => {};
  return pr;
});
await page.waitForFunction('window.__game.frame > 120', null, { timeout: 120000, polling: 200 });

// Deterministic, static, representative pose: noon, clear, car parked on the
// racing line. A static scene makes the arms comparable; the post chain's cost
// does not depend on the car moving.
await page.evaluate(async () => {
  const ctx = window.__game;
  ctx.env.setTimeOfDay(12.0);
  ctx.env.setWeather(0.25, 0);
  const smp = {
    position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
    right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0,
  };
  ctx.road.sampleAt(ctx.road.length * 0.31, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  for (let i = 0; i < 240; i++) await new Promise((r) => requestAnimationFrame(r));
});

await page.addScriptTag({ content: INSTRUMENT });
const info = await page.evaluate(() => {
  const ctx = window.__game;
  const s = window.__probe79.smaa();
  const dbs = ctx.renderer.getDrawingBufferSize(ctx.physics.position.clone());
  return {
    circuit: ctx.road.circuitId, tier: ctx.quality.tier,
    pixelRatio: ctx.renderer.getPixelRatio(),
    drawingBuffer: [dbs.x, dbs.y],
    smaa: s ? {
      edgeThreshold: s.edgeDetectionMaterial.edgeDetectionThreshold,
      defines: Object.assign({}, s.weightsMaterial.defines),
      edgeDefines: Object.assign({}, s.edgeDetectionMaterial.defines),
      edgesRT: [s.renderTargetEdges.width, s.renderTargetEdges.height, s.renderTargetEdges.texture.type],
      weightsRT: [s.renderTargetWeights.width, s.renderTargetWeights.height, s.renderTargetWeights.texture.type],
    } : null,
  };
});
const res = await page.evaluate((f) => window.__probe79.collect(f), FRAMES);

console.log('circuit=%s tier=%s pr=%s buffer=%sx%s (pinned %s)',
  info.circuit, info.tier, info.pixelRatio, info.drawingBuffer[0], info.drawingBuffer[1], pinned);
console.log('SMAA:', JSON.stringify(info.smaa));
console.log('\nwall %s ms/frame (%s fps)  disjoint drops=%d', res.wallMsMedian, res.fps, res.disjoint);
console.log('\n  GPU ms   draws  n    target');
for (const k of res.schedule) {
  const r = res.per[k];
  console.log(`  ${String(r.ms).padStart(7)}  ${String(r.draws).padStart(5)}  ${String(r.n).padStart(3)}  ${k}`);
}
const frame = res.per['FRAME'].ms;
const passSum = res.schedule.filter((k) => k.startsWith('pass')).reduce((a, k) => a + res.per[k].ms, 0);
console.log(`\n  sum(passes) = ${passSum.toFixed(2)} ms   FRAME = ${frame.toFixed(2)} ms   ` +
            `residual (composer overhead) = ${(frame - passSum).toFixed(2)} ms`);
const last = res.schedule.filter((k) => k.startsWith('pass')).pop();
const sub = ['smaa.clear', 'smaa.edges', 'smaa.weights'].filter((k) => res.per[k]);
if (sub.length) {
  const subSum = sub.reduce((a, k) => a + res.per[k].ms, 0);
  console.log(`  ${last}: ${res.per[last].ms} ms  =  SMAA sub-passes ${subSum.toFixed(2)} ` +
              `(${sub.map((k) => k + ' ' + res.per[k].ms).join(', ')})  +  blend/grain draw ${(res.per[last].ms - subSum).toFixed(2)} ms`);
}
console.log('\nJSON', JSON.stringify({ info, res }));
await browser.close();
