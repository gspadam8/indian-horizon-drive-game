#!/usr/bin/env node
/**
 * Subsystem-level ablation for the hillside hatch/crack artifact.
 *
 * probe34/36 proved it is not the terrain MATERIAL: with every layer tile at
 * 10 km, both detail octaves off, triplanar off, all noise fields off, strata
 * and wash off, the blend wide open and the geomorph off, the dark strokes are
 * still on the hillsides. So the marks are either the terrain GEOMETRY or they
 * are drawn by a different subsystem entirely — which should have been tested
 * first, before any shader spelunking.
 *
 * This walks the top-level scene graph, hides one node at a time, and captures
 * the same 1:1 crop. Whichever node's removal takes the strokes with it owns
 * the artifact. It also reports each node's draw-call and triangle
 * contribution, so a node that is visually irrelevant here can be recognised.
 *
 *   node tools/probe37.mjs            (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });

const STATION = 120;

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const res = await page.evaluate(async (args) => {
  const { STATION } = args;
  const ctx = window.__game;
  const waitFrames = (n) => new Promise((r) => {
    let i = 0;
    const f = () => (++i >= n ? r() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });

  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(STATION, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await waitFrames(40);
  ctx.paused = true;
  const cam = ctx.camera;
  ctx.road.sampleAt(STATION, smp);
  cam.position.set(smp.position.x, smp.position.y + 2.0, smp.position.z);
  cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true },
    Math.atan2(smp.tangent.x, smp.tangent.z));
  cam.updateMatrixWorld();
  ctx.terrain.update(0.016, cam);
  await waitFrames(26);

  const N = 320;
  const crop = document.createElement('canvas');
  crop.width = N; crop.height = N;
  const c2d = crop.getContext('2d', { willReadFrequently: true });
  const src = ctx.renderer.domElement;
  const shot = () => {
    const w = src.width, h = src.height;
    c2d.drawImage(src, Math.floor(w * 0.56), Math.floor(h * 0.18),
                  Math.floor(h * 0.34), Math.floor(h * 0.34), 0, 0, N, N);
    return crop.toDataURL('image/png');
  };
  const lum = () => {
    const w = src.width, h = src.height;
    c2d.drawImage(src, Math.floor(w * 0.56), Math.floor(h * 0.18),
                  Math.floor(h * 0.34), Math.floor(h * 0.34), 0, 0, N, N);
    const d = c2d.getImageData(0, 0, N, N).data;
    const L = new Float32Array(N * N);
    for (let i = 0, j = 0; j < N * N; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    return L;
  };

  /**
   * Dark-stroke detector, matched to what the artifact actually is: pixels
   * markedly DARKER than their local surround. A periodic-peak metric missed
   * it because the strokes are a stochastic stamp, not a lattice.
   */
  const strokeScore = (L) => {
    const R = 4;
    let hits = 0, tot = 0, sum = 0;
    for (let y = R; y < N - R; y++) {
      for (let x = R; x < N - R; x++) {
        const c = L[y * N + x];
        let s = 0, n = 0;
        for (let dy = -R; dy <= R; dy += R) {
          for (let dx = -R; dx <= R; dx += R) {
            if (!dx && !dy) continue;
            s += L[(y + dy) * N + (x + dx)]; n++;
          }
        }
        const local = s / n;
        const d = local - c;
        tot++;
        if (d > 8) { hits++; sum += d; }
      }
    }
    return { pct: +((100 * hits) / Math.max(tot, 1)).toFixed(2), mean: +(sum / Math.max(hits, 1)).toFixed(2) };
  };

  const info = ctx.renderer.info;
  const nodes = ctx.scene.children.map((o, i) => ({
    i, name: o.name || o.type, visible: o.visible,
  }));

  const runs = [];
  const shots = {};

  const capture = async (label) => {
    await waitFrames(22);
    const s = strokeScore(lum());
    runs.push({ label, ...s, draws: info.render.calls, tris: info.render.triangles });
    shots[label.replace(/[^a-z0-9]/gi, '_')] = shot();
  };

  await capture('baseline');

  for (const n of nodes) {
    const o = ctx.scene.children[n.i];
    if (!o.visible) continue;
    o.visible = false;
    ctx.terrain.update(0.016, cam);
    await capture(`hide:${n.name}`);
    o.visible = true;
  }
  ctx.terrain.update(0.016, cam);
  ctx.paused = false;
  return { nodes, runs, shots };
}, { STATION });

console.log('top-level scene nodes:', res.nodes.map((n) => n.name).join(', '));
const base = res.runs.find((r) => r.label === 'baseline');
console.log('\n label                              darkStroke%   mean   delta      draws      tris');
for (const r of res.runs) {
  const d = r.pct - base.pct;
  const mark = r.label === 'baseline' ? ''
    : d < -base.pct * 0.5 ? '   <== REMOVES THE STROKES'
    : d < -base.pct * 0.2 ? '   <- large drop' : '';
  console.log(
    `  ${r.label.padEnd(32)} ${String(r.pct).padStart(7)} ${String(r.mean).padStart(7)}` +
    ` ${String(d.toFixed(2)).padStart(7)} ${String(r.draws).padStart(9)} ${String(r.tris).padStart(10)}${mark}`,
  );
}
for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/sub-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
writeFileSync(`${OUT}/subsystem.json`, JSON.stringify(res.runs, null, 1));
console.log(`\nwrote ${OUT}/sub-*.png`);
await browser.close();
