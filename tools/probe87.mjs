#!/usr/bin/env node
/**
 * probe87 — did the edge-detection fix RAISE A THRESHOLD, or move the
 * comparison into the right space? Answered without a clock.
 *
 * probe86's null control — the same configuration measured against itself —
 * came back with a spread of 11 ms per invocation and its two arms 60 ms apart.
 * On this machine, under this load, a few milliseconds in a fullscreen pass is
 * simply not resolvable, and no amount of blocking or reversal fixes that.
 * Saying "it is 1.2 ms faster" on that evidence would be inventing a number.
 *
 * So test the mechanism instead of the time. The two are not the same claim,
 * and the mechanism is what decides whether the change is right:
 *
 *   If the fix merely raised the threshold, the new edge set is a STRICT SUBSET
 *   of the old one — fewer edges everywhere, antialiasing traded for frame time,
 *   and the shadows (which the old low threshold existed to serve) get worse.
 *
 *   If the fix moved the comparison into a perceptual space, the two sets
 *   CROSS: edges disappear in the highlights, where a linear delta overstates
 *   visible contrast, and NEW edges appear in the shadows, where it understates
 *   it. `after \\ before` must be non-empty, and it must grow as the frame gets
 *   darker.
 *
 * That is a per-pixel set comparison of two masks the GPU produces
 * deterministically. It gives the same answer on an idle machine and on a
 * melting one.
 *
 * Usage: node tools/probe87.mjs [--circuit ashcombe-club]
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', '');
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);

const LAUNCH_ARGS = [
  '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization', '--disable-features=CalculateNativeWinOcclusion',
  '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];

const INSTRUMENT = `
window.__p87 = (() => {
  const ctx = window.__game;
  const post = window.__post;
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const settle = async (n) => { for (let i = 0; i < n; i++) await raf(); };
  const rig = ctx.cameraRig; const rigUpdate = rig.update.bind(rig);
  const freeze = () => { rig.update = () => {}; if (ctx.traffic && ctx.traffic.object) ctx.traffic.object.visible = false; };

  const passes = post.composer.passes;
  const last = passes[passes.length - 1];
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
  const setArm = (on) => {
    mat.fragmentShader = on ? shipped : stock;
    mat.edgeDetectionThreshold = on ? 0.05 : 0.022;
    mat.needsUpdate = true;
  };

  const rt = smaa.renderTargetEdges;
  const px = rt.width * rt.height;
  /** Pack the mask into one bit per pixel so both arms fit in memory at once. */
  const readMask = () => {
    const buf = new Uint8Array(px * 4);
    ctx.renderer.readRenderTargetPixels(rt, 0, 0, rt.width, rt.height, buf);
    const bits = new Uint8Array((px + 7) >> 3);
    for (let i = 0, p = 0; i < px; i++, p += 4) {
      if (buf[p] > 0 || buf[p + 1] > 0) bits[i >> 3] |= 1 << (i & 7);
    }
    return bits;
  };
  const compare = (a, b) => {
    let both = 0, onlyA = 0, onlyB = 0;
    for (let i = 0; i < px; i++) {
      const x = (a[i >> 3] >> (i & 7)) & 1, y = (b[i >> 3] >> (i & 7)) & 1;
      if (x && y) both++; else if (x) onlyA++; else if (y) onlyB++;
    }
    return { px, both, onlyBefore: onlyA, onlyAfter: onlyB };
  };

  return { settle, raf, freeze, setArm, readMask, compare, patched, px };
})();
`;

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
if (CIRCUIT) await context.addInitScript((cid) => { try { localStorage.setItem('horizondrive.circuit', cid); } catch { /**/ } }, CIRCUIT);
const page = await context.newPage();
const logs = [];
page.on('console', (m) => { if (m.type() === 'error') logs.push(m.text().slice(0, 300)); });
page.on('pageerror', (e) => logs.push('PAGEERROR ' + String(e).slice(0, 300)));
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.evaluate(() => { window.__game.renderer.setPixelRatio = () => {}; });
await page.waitForFunction('window.__game.frame > 120', null, { timeout: 120000, polling: 200 });
await page.evaluate(async () => {
  const ctx = window.__game;
  ctx.env.setWeather(0.25, 0);
  const smp = { position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
                right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(ctx.road.length * 0.31, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  for (let i = 0; i < 200; i++) await new Promise((r) => requestAnimationFrame(r));
});
await page.addScriptTag({ content: INSTRUMENT });

const out = await page.evaluate(async () => {
  const P = window.__p87;
  const ctx = window.__game;
  P.freeze(); await P.settle(50);
  const rows = [];
  // Noon (bright), golden hour, dawn, night — the range over which linear and
  // perceptual thresholding disagree most.
  for (const [label, hour] of [['noon', 12.0], ['golden 17.6', 17.6], ['dawn 6.4', 6.4], ['night 21.9', 21.9]]) {
    ctx.env.setTimeOfDay(hour);
    await P.settle(60);
    P.setArm(false); await P.settle(14);
    const before = P.readMask();
    P.setArm(true); await P.settle(14);
    const after = P.readMask();
    rows.push({ label, hour, ...P.compare(before, after) });
  }
  ctx.env.setTimeOfDay(12.0);
  return { rows, patched: P.patched, px: P.px,
           info: { tier: ctx.quality.tier, circuit: ctx.road.circuitId } };
});

const pct = (n, d) => (100 * n / d).toFixed(2);
console.log(`circuit=${out.info.circuit} tier=${out.info.tier} pixels=${out.px}  patch live: ${out.patched}\n`);
console.log('Edge sets compared pixel by pixel. "only after" is the decisive column: it is');
console.log('necessarily EMPTY if all the change did was raise a threshold.\n');
console.log('  scene          before%   after%    both%   only before%   ONLY AFTER%   only-after as');
console.log('                                                                          share of after');
for (const r of out.rows) {
  const before = r.both + r.onlyBefore, after = r.both + r.onlyAfter;
  console.log(
    `  ${r.label.padEnd(12)} ${pct(before, r.px).padStart(8)} ${pct(after, r.px).padStart(8)} ` +
    `${pct(r.both, r.px).padStart(8)} ${pct(r.onlyBefore, r.px).padStart(14)} ` +
    `${pct(r.onlyAfter, r.px).padStart(13)} ${(100 * r.onlyAfter / Math.max(1, after)).toFixed(1).padStart(15)}%`);
}
const anyNew = out.rows.every((r) => r.onlyAfter > 0);
console.log(`\n  every scene gained edges the old detector missed: ${anyNew}`);
console.log(logs.length ? `\nconsole errors: ${logs.slice(0, 5).join(' | ')}` : '\nconsole: no errors');
console.log('\nJSON ' + JSON.stringify(out));
await browser.close();
