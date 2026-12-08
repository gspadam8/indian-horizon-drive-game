#!/usr/bin/env node
/**
 * Per-event LOD pop amplitude, morph on vs off.
 *
 * Sweeping aggregate meters kept drowning rare big-tile swaps in parallax and
 * TAA noise, so measure the events themselves: step the real camera along the
 * road (paused world, full normal scene), watch the set of selected LARGE
 * terrain tiles (size >= 256 m — the mountains), and note every position where
 * that set changes. Then for each event, capture settled frames 5 m before and
 * 5 m after the boundary, with the geomorph ON and OFF, same positions. The
 * two legs share identical parallax, so (off pct − on pct) is the pop the
 * morph removes; the saved diff images show it happening on the mountain.
 *
 *   node tools/probe32.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker';
mkdirSync(OUT, { recursive: true });

const SCAN_STEPS = 400;   // x 2.5 m = 1 km of road scanned for events
const STEP_M = 2.5;
const SETTLE = 24;        // multiple of the TAA jitter period: same phase every capture
const MAX_EVENTS = 6;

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

const res = await page.evaluate(
  async ({ SCAN_STEPS, STEP_M, SETTLE, MAX_EVENTS }) => {
    const ctx = window.__game;
    const terrain = ctx.terrain;
    const trueK = terrain.lodK;
    const gridN = terrain.material.u.uTerrainLod.value.z;

    const waitFrames = (n) => new Promise((res) => {
      let i = 0;
      const f = () => (++i >= n ? res() : requestAnimationFrame(f));
      requestAnimationFrame(f);
    });
    const v3 = () => ctx.physics.position.clone();
    const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
    ctx.road.sampleAt(30, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    await waitFrames(30);
    ctx.paused = true;
    await waitFrames(5);

    const cam = ctx.camera;
    const setCam = (s) => {
      ctx.road.sampleAt(30 + s, smp);
      cam.position.set(smp.position.x, smp.position.y + 2.2, smp.position.z);
      const yaw = Math.atan2(smp.tangent.x, smp.tangent.z);
      cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true }, yaw);
      cam.updateMatrixWorld();
      terrain.update(0.016, cam);
    };

    // ── scan for big-tile selection changes (no rendering needed per se) ──
    const bigSig = () => {
      const parts = [];
      for (const m of terrain.pool) {
        if (!m || !m.visible || m.scale.x < 256) continue;
        parts.push(`${m.position.x},${m.position.z},${m.scale.x}`);
      }
      return parts.sort().join('|');
    };
    const events = [];
    let prevSig = null;
    for (let s = 0; s <= SCAN_STEPS; s++) {
      setCam(s * STEP_M);
      await waitFrames(1);
      const sig = bigSig();
      if (prevSig !== null && sig !== prevSig) {
        // The tiles that changed — the largest one is the swap that matters.
        const a = new Set(prevSig.split('|'));
        const b = new Set(sig.split('|'));
        let tile = null;
        for (const k of [...a, ...b]) {
          if (a.has(k) && b.has(k)) continue;
          const [x, z, sz] = k.split(',').map(Number);
          if (!tile || sz > tile.sz) tile = { x, z, sz };
        }
        if (tile) events.push({ atMetres: s * STEP_M, tile });
      }
      prevSig = sig;
      if (events.length >= MAX_EVENTS) break;
    }
    if (events.length === 0) return { error: 'no big-tile selection changes within the scan' };

    // ── measure each event, both legs ──
    const W = 800, H = 450;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c2d = cv.getContext('2d', { willReadFrequently: true });
    const src = ctx.renderer.domElement;
    const grab = () => {
      c2d.drawImage(src, 0, 0, W, H);
      const d = c2d.getImageData(0, 0, W, H).data;
      const L = new Float32Array(W * H);
      for (let i = 0, j = 0; j < W * H; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
      return L;
    };
    const n = W * H;

    // Screen-space bbox of a tile: project the centre of its world sphere and
    // size the box by worldRadius / distance. Metric runs inside it only, so
    // 10 m of whole-frame parallax cannot drown the swap of this one tile.
    const tileBox = (tile) => {
      const cx = tile.x + tile.sz / 2, cz = tile.z + tile.sz / 2;
      let lo = Infinity, hi = -Infinity;
      for (const [dx, dz] of [[0, 0], [-0.45, -0.45], [-0.45, 0.45], [0.45, -0.45], [0.45, 0.45]]) {
        const h = terrain.sampleHeight(cx + dx * tile.sz, cz + dz * tile.sz);
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
      const cy = (lo + hi) / 2;
      const r = Math.sqrt(0.5 * tile.sz * tile.sz + 0.25 * (hi - lo) * (hi - lo));
      const e = cam.matrixWorldInverse.elements;
      const vx = e[0] * cx + e[4] * cy + e[8] * cz + e[12];
      const vy = e[1] * cx + e[5] * cy + e[9] * cz + e[13];
      const vz = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
      if (vz > -1) return null;                       // behind the camera
      const p = cam.projectionMatrix.elements;
      const cxn = (p[0] * vx) / -vz, cyn = (p[5] * vy) / -vz;
      const sx = (cxn * 0.5 + 0.5) * W, sy = (1 - (cyn * 0.5 + 0.5)) * H;
      const sr = ((p[5] * r) / -vz) * H * 0.5;
      const x0 = Math.max(0, Math.floor(sx - sr)), x1 = Math.min(W, Math.ceil(sx + sr));
      const y0 = Math.max(0, Math.floor(sy - sr)), y1 = Math.min(H, Math.ceil(sy + sr));
      if (x1 - x0 < 8 || y1 - y0 < 8) return null;
      return { x0, x1, y0, y1 };
    };

    const measure = async (sMid, k, box) => {
      terrain.morphEnabled = k;
      setCam(sMid - 5);
      await waitFrames(SETTLE);
      const a = grab();
      setCam(sMid + 5);
      await waitFrames(SETTLE);
      const b = grab();
      let big = 0, cnt = 0;
      const diff = new Uint8Array(n);
      for (let j = 0; j < n; j++) {
        const df = Math.abs(b[j] - a[j]);
        diff[j] = Math.min(255, df * 5);
      }
      for (let y = box.y0; y < box.y1; y++) {
        for (let x = box.x0; x < box.x1; x++) {
          cnt++;
          if (Math.abs(b[y * W + x] - a[y * W + x]) > 15) big++;
        }
      }
      return { pct: +((100 * big) / Math.max(1, cnt)).toFixed(2), diff };
    };

    const out = [];
    const urls = {};
    for (const ev of events) {
      const sMid = ev.atMetres;
      setCam(sMid + 5);                                // pose used for the bbox
      cam.updateMatrixWorld();
      cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
      const box = tileBox(ev.tile);
      if (!box) { out.push({ atMetres: sMid, tile: ev.tile.sz, skipped: 'offscreen' }); continue; }
      const off = await measure(sMid, false, box);
      const on = await measure(sMid, true, box);
      out.push({ atMetres: sMid, tile: ev.tile.sz, box, offPct: off.pct, onPct: on.pct });
      for (const [leg, r] of [['off', off], ['on', on]]) {
        const id = c2d.createImageData(W, H);
        for (let j = 0, i = 0; j < n; j++, i += 4) {
          id.data[i] = r.diff[j]; id.data[i + 1] = 0; id.data[i + 2] = 0; id.data[i + 3] = 255;
        }
        // Draw the bbox so the images show where the metric looked.
        c2d.putImageData(id, 0, 0);
        c2d.strokeStyle = '#00ff00';
        c2d.strokeRect(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
        urls[`event${sMid}m-${leg}`] = cv.toDataURL('image/png');
      }
    }
    terrain.morphEnabled = true;
    return { out, urls, trueK };
  },
  { SCAN_STEPS, STEP_M, SETTLE, MAX_EVENTS },
);

if (res.error) { console.log('ERROR:', res.error); await browser.close(); process.exit(1); }
console.log('big-tile swaps, pop inside the swapped tile’s screen bbox (% pixels |Δ|>15):');
for (const e of res.out) {
  if (e.skipped) { console.log(`  at ${String(e.atMetres).padStart(5)} m  tile ${e.tile} m — ${e.skipped}`); continue; }
  console.log(
    `  at ${String(e.atMetres).padStart(5)} m  tile ${String(e.tile).padStart(4)} m  ` +
    `morph-off ${String(e.offPct).padStart(6)}%   morph-on ${String(e.onPct).padStart(6)}%`,
  );
}
for (const [k, url] of Object.entries(res.urls)) {
  writeFileSync(`${OUT}/${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
console.log(`wrote per-event diff images to ${OUT}/event*.png`);
await browser.close();
