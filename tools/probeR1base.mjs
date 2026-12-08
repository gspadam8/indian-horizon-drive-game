#!/usr/bin/env node
/**
 * probeR1base — round-1 baseline / after measurement.
 *
 * ONE browser, one context per circuit (lesson 10 in HANDOFF: a second
 * chromium.launch() in the same process comes up software-only).
 *
 * Reports, per circuit:
 *   fps (warmed, 6 s window), draw calls, triangles, programs,
 *   achieved pixelRatio + drawing-buffer size (the governor's output),
 *   castShadow census by subsystem,
 *   ambient/sun/flood irradiance split.
 *
 *   node tools/probeR1base.mjs [--pin] [--circuits a,b]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const eq = process.argv.find((v) => v.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUITS = arg('circuits', 'ashcombe-gp,ashcombe-club,marchbank-autodrome,thornbury-night').split(',');

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

const rows = [];
for (const id of CIRCUITS) {
  const ctxP = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctxP.newPage();
  await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 200)}`));

  await page.goto(`${ORIGIN}/?circuit=${id}`, { waitUntil: 'domcontentloaded' });
  try {
    await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 120000 });
  } catch {
    rows.push({ id, error: 'boot timeout' });
    await ctxP.close();
    continue;
  }
  // warm
  await page.waitForTimeout(9000);

  const out = await page.evaluate(() => new Promise((res) => {
    const g = window.__game;
    const r = g.renderer;
    let frames = 0;
    const t0 = performance.now();
    r.info.autoReset = true;
    const tick = () => {
      frames++;
      if (performance.now() - t0 < 6000) requestAnimationFrame(tick);
      else {
        const dt = (performance.now() - t0) / 1000;
        // census
        const census = {};
        const bump = (k, cast, n) => {
          census[k] = census[k] || { cast: 0, total: 0 };
          census[k].total += n; if (cast) census[k].cast += n;
        };
        const rootName = (o) => {
          let p = o, last = 'other';
          while (p) { if (p.name) last = p.name; p = p.parent; }
          return last;
        };
        g.scene.traverse((o) => {
          if (!o.isMesh && !o.isInstancedMesh && !o.isBatchedMesh) return;
          const n = o.isInstancedMesh ? o.count : 1;
          bump(rootName(o), o.castShadow, n);
        });
        const env = g.env || null;
        res({
          fps: frames / dt,
          draws: r.info.render.calls,
          tris: r.info.render.triangles,
          programs: r.info.programs ? r.info.programs.length : -1,
          pixelRatio: r.getPixelRatio(),
          bufW: r.getContext().drawingBufferWidth,
          bufH: r.getContext().drawingBufferHeight,
          census,
          envDump: env && env.debugDump ? env.debugDump() : null,
        });
      }
    };
    requestAnimationFrame(tick);
  }));
  out.id = id; out.errors = errors;
  rows.push(out);
  await ctxP.close();
}

await browser.close();

console.log('\n=== probeR1 ===');
for (const r of rows) {
  if (r.error) { console.log(`${r.id.padEnd(22)} ERROR ${r.error}`); continue; }
  console.log(`\n${r.id}`);
  console.log(`  fps ${r.fps.toFixed(1)}  draws ${r.draws}  tris ${(r.tris / 1e6).toFixed(2)}M  programs ${r.programs}`);
  console.log(`  pixelRatio ${r.pixelRatio.toFixed(2)}  buffer ${r.bufW}x${r.bufH}`);
  const ent = Object.entries(r.census).sort((a, b) => b[1].total - a[1].total).slice(0, 10);
  for (const [k, v] of ent) {
    console.log(`    ${k.padEnd(24)} cast ${String(v.cast).padStart(7)} / ${String(v.total).padStart(7)}  ${(100 * v.cast / Math.max(1, v.total)).toFixed(1)}%`);
  }
  if (r.envDump) console.log('  env ' + JSON.stringify(r.envDump));
  if (r.errors.length) console.log('  ERRORS ' + r.errors.slice(0, 3).join(' | '));
}
console.log('\nJSON ' + JSON.stringify(rows.map((r) => ({ id: r.id, fps: r.fps, draws: r.draws, tris: r.tris, pr: r.pixelRatio }))));
