#!/usr/bin/env node
/**
 * probe83 — the cost of a composer pass measured as a SLOPE, not a difference.
 *
 * ── why a slope ──────────────────────────────────────────────────────────────
 * Two failure modes have to be designed out at once.
 *
 * 1. DISABLING THE FINAL PASS DOES NOT MEASURE THE FINAL PASS. It is the only
 *    pass that touches the default framebuffer, so turning it off also removes
 *    the frame's PRESENT. probe82 measured that as -62.8 ms of a 109 ms frame,
 *    which is nonsense as a shader cost and is, I am confident, exactly where
 *    "the SMAA+grain EffectPass measures 15.3 ms" came from. Any instrument
 *    that brackets the last pass — CPU timer, GPU timer on a per-command-buffer
 *    driver, or an on/off ablation — collects the swap and the whole frame's
 *    queued backlog along with it.
 *
 * 2. THIS MACHINE'S NOISE FLOOR IS BIGGER THAN THE THING BEING MEASURED.
 *    Frame-to-frame spread runs 45-100 ms under the load this tree is developed
 *    on. A 1 ms effect is invisible in a paired difference no matter how many
 *    blocks you run.
 *
 * Both are solved by rendering the pass K times per frame, with the present
 * happening exactly once as always, and fitting frame time against K. The
 * intercept absorbs everything else in the frame including the swap; the SLOPE
 * is the marginal cost of one invocation of that pass, and multiplying the
 * signal by 8 lifts it clear of the noise. A pass that costs 15 ms would move
 * a 100 ms frame to 205 ms at K=8. There is no way to miss that.
 *
 * Arms are interleaved (one sample of every K per block) so drift cannot masquerade
 * as slope, and least-squares is run on the per-block medians.
 *
 * Usage: node tools/probe83.mjs [--circuit ashcombe-club] [--blocks 7] [--frames 20]
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', '');
const BLOCKS = parseInt(arg('blocks', '7'), 10);
const FRAMES = parseInt(arg('frames', '20'), 10);
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);

const LAUNCH_ARGS = [
  '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization', '--disable-features=CalculateNativeWinOcclusion',
  '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];

const INSTRUMENT = `
window.__p83 = (() => {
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
  const reps = new Map();                       // pass -> repeat count
  for (const p of passes) {
    if (p.__p83) continue;
    p.__p83 = true;
    const orig = p.render.bind(p);
    reps.set(p, 1);
    p.render = function (...a) { const k = reps.get(p) || 1; for (let i = 0; i < k; i++) orig(...a); };
  }
  const setRepeat = (p, k) => reps.set(p, k);

  const last = passes[passes.length - 1];
  const smaa = last.effects ? last.effects.find((e) => e.name === 'SMAAEffect') : null;
  const grain = last.effects ? last.effects.find((e) => e.name === 'FilmGrainEffect') : null;
  const allLast = last.effects ? last.effects.slice() : [];
  const setLast = (list) => { last.setEffects(list.slice()); last.recompile(); };

  /** Least squares of y on x; returns slope and intercept. */
  const fit = (xs, ys) => {
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0, sxx = 0;
    for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) * (xs[i] - mx); }
    return { slope: sxy / sxx, intercept: my - (sxy / sxx) * mx };
  };

  return { sample, settle, raf, med, freeze, thaw, passes, last, smaa, grain, allLast, setLast, setRepeat, fit,
           calls: () => ctx.renderer.info.render.calls };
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
  const P = window.__p83;
  const ctx = window.__game;
  P.freeze(); await P.settle(60);

  const KS = [1, 2, 4, 8];
  const passes = P.passes;
  const gradePass = passes.find((p) => p.effects && p.effects.some((e) => e.name === 'FilmicToneMappingEffect')) || null;

  /** One configuration: which pass is repeated, and what the last pass contains. */
  const configs = [
    { key: 'final SMAA+grain', pass: P.last, before: () => P.setLast(P.allLast) },
    { key: 'final bare blit',  pass: P.last, before: () => P.setLast([]) },
    { key: 'final grain only', pass: P.last, before: () => P.grain ? P.setLast([P.grain]) : P.setLast([]) },
    { key: 'grade pass [ctrl]', pass: gradePass, before: () => P.setLast(P.allLast) },
  ].filter((c) => c.pass);

  // pre-warm every shader variant
  for (const c of configs) { c.before(); await P.settle(24); }
  P.setLast(P.allLast); await P.settle(40);

  const series = {};
  for (const c of configs) series[c.key] = KS.map(() => []);
  const drawDelta = {};

  for (let b = 0; b < blocks; b++) {
    for (const c of configs) {
      c.before();
      for (let ki = 0; ki < KS.length; ki++) {
        P.setRepeat(c.pass, KS[ki]);
        await P.settle(14);
        series[c.key][ki].push(await P.sample(frames));
        if (b === 0) { drawDelta[c.key] = drawDelta[c.key] || {}; drawDelta[c.key][KS[ki]] = P.calls(); }
      }
      P.setRepeat(c.pass, 1);
    }
  }
  P.setLast(P.allLast);
  for (const c of configs) P.setRepeat(c.pass, 1);
  await P.settle(30); P.thaw();

  const res = {};
  for (const c of configs) {
    const ys = series[c.key].map((a) => P.med(a));
    const f = P.fit(KS, ys);
    res[c.key] = { ks: KS, ms: ys.map((v) => +v.toFixed(2)),
                   slopeMs: +f.slope.toFixed(2), interceptMs: +f.intercept.toFixed(2),
                   draws: drawDelta[c.key] };
  }
  return { res, info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId,
                        buffer: [ctx.renderer.domElement.width, ctx.renderer.domElement.height] } };
}, { blocks: BLOCKS, frames: FRAMES });

console.log(`circuit=${out.info.circuit} tier=${out.info.tier} buffer=${out.info.buffer.join('x')} pinnedPR=${pinned}\n`);
console.log('  frame ms at K = 1 / 2 / 4 / 8 invocations of the pass, and the fitted');
console.log('  marginal cost of ONE invocation (the slope).\n');
console.log('     K=1     K=2     K=4     K=8   →  ms/invocation   draws@K=1/8   pass');
for (const [k, r] of Object.entries(out.res)) {
  const d = r.draws ? `${r.draws[1]}/${r.draws[8]}` : '-';
  console.log(`${r.ms.map((v) => String(v).padStart(8)).join('')}   →   ${String(r.slopeMs).padStart(6)} ms   ${String(d).padStart(11)}   ${k}`);
}
const a = out.res['final SMAA+grain'], b = out.res['final bare blit'], g = out.res['final grain only'];
if (a && b) {
  console.log(`\n  SMAA + grain, net of the fullscreen blit they ride on: ` +
              `${(a.slopeMs - b.slopeMs).toFixed(2)} ms`);
  if (g) console.log(`  of which grain alone: ${(g.slopeMs - b.slopeMs).toFixed(2)} ms   ` +
                     `SMAA alone: ${(a.slopeMs - g.slopeMs).toFixed(2)} ms`);
}
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
