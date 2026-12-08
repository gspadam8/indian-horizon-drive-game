#!/usr/bin/env node
/**
 * Dark diagonal streaks on the distant road AND on the terrain beside it.
 *
 * User report, two screenshots: the climb ahead and the ground either side of
 * it are combed with dark diagonal marks that change as the car moves. They
 * appear on the ROAD and on the TERRAIN, which are different materials — so
 * either there are two faults, or one shared mechanism (post-processing, or
 * texture filtering at grazing angles, which both materials do).
 *
 * Both materials' own comments already name this failure mode:
 *   terrainMaterial.ts — "a 3 m tile under a grazing-angle texture footprint is
 *   smeared along one axis into brushed-suede streaks"; "every tile lattice
 *   prints as ruled parallel lines down grazing ground (pass-09's 'notebook
 *   furrows' ... and 'railroad ties' up the embankments)".
 *
 * Captured PAUSED, which zeroes motion blur — so anything still streaking is
 * not the blur. Three crops: the distant road surface, and the terrain left and
 * right of it. Ablations cover both subsystems and the shared suspects.
 *
 *   node tools/probe52.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/streak';
mkdirSync(OUT, { recursive: true });
const STATION = 60;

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
  const terrain = ctx.terrain;
  const U = terrain.material.u;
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
  ctx.paused = true;                       // motion blur -> 0
  const cam = ctx.camera;
  ctx.road.sampleAt(STATION, smp);
  cam.position.set(smp.position.x, smp.position.y + 1.6, smp.position.z);
  cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true },
    Math.atan2(smp.tangent.x, smp.tangent.z));
  cam.updateMatrixWorld();
  terrain.update(0.016, cam);
  await waitFrames(28);

  const src = ctx.renderer.domElement;
  // Three regions, all in the distant band just above the car.
  const REGIONS = {
    road:      { fx: 0.455, fy: 0.30, s: 0.09 },
    terrainL:  { fx: 0.250, fy: 0.34, s: 0.12 },
    terrainR:  { fx: 0.650, fy: 0.34, s: 0.12 },
  };
  const Z = 6;
  const cv = document.createElement('canvas');
  const c2d = cv.getContext('2d', { willReadFrequently: true });
  const grab = (r) => {
    const w = src.width, h = src.height;
    const s = Math.floor(h * r.s);
    cv.width = s * Z; cv.height = s * Z;
    c2d.imageSmoothingEnabled = false;
    c2d.drawImage(src, Math.floor(w * r.fx), Math.floor(h * r.fy), s, s, 0, 0, s * Z, s * Z);
    return cv.toDataURL('image/png');
  };
  /** Directional streak energy: variance of a directional high-pass, per angle. */
  const streak = (r) => {
    const w = src.width, h = src.height;
    const s = Math.floor(h * r.s);
    cv.width = s; cv.height = s;
    c2d.imageSmoothingEnabled = false;
    c2d.drawImage(src, Math.floor(w * r.fx), Math.floor(h * r.fy), s, s, 0, 0, s, s);
    const d = c2d.getImageData(0, 0, s, s).data;
    const L = new Float32Array(s * s);
    for (let i = 0, j = 0; j < s * s; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    // second difference across 4 orientations; a streak field is anisotropic
    const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1]];
    const e = dirs.map(([dx, dy]) => {
      let acc = 0, n = 0;
      for (let y = 2; y < s - 2; y++) {
        for (let x = 2; x < s - 2; x++) {
          const k = y * s + x;
          const v = 2 * L[k] - L[k + dy * s + dx] - L[k - dy * s - dx];
          acc += v * v; n++;
        }
      }
      return Math.sqrt(acc / n);
    });
    const mx = Math.max(...e), mn = Math.min(...e);
    return {
      // ratio > 1 means the detail is directional (combed) rather than isotropic
      aniso: +(mx / Math.max(mn, 1e-6)).toFixed(2),
      energy: +mx.toFixed(2),
    };
  };

  // ── ablations ───────────────────────────────────────────────────────────
  const layerTex = [U.tTerrainAlbedo.value, U.tTerrainNorm.value];
  const savedAniso = layerTex.map((t) => t.anisotropy);
  const savedMin = layerTex.map((t) => t.minFilter);
  const tiles0 = U.uLayerTile.value.slice();
  const feat0 = { x: U.uTerrainFeat.value.x, y: U.uTerrainFeat.value.y };
  const roadNode = ctx.scene.children.find((o) => o.name === 'road');
  const terrNode = ctx.scene.children.find((o) => o.name === 'terrain');
  const roadTex = [];
  if (roadNode) roadNode.traverse((o) => {
    const m = Array.isArray(o.material) ? o.material : [o.material];
    for (const mm of m) if (mm) for (const k in mm) {
      const v = mm[k];
      if (v && v.isTexture && !roadTex.includes(v)) roadTex.push(v);
    }
  });
  const savedRoadAniso = roadTex.map((t) => t.anisotropy);

  const restore = () => {
    layerTex.forEach((t, i) => { t.anisotropy = savedAniso[i]; t.minFilter = savedMin[i]; t.needsUpdate = true; });
    roadTex.forEach((t, i) => { t.anisotropy = savedRoadAniso[i]; t.needsUpdate = true; });
    for (let i = 0; i < tiles0.length; i++) U.uLayerTile.value[i] = tiles0[i];
    U.uTerrainFeat.value.x = feat0.x; U.uTerrainFeat.value.y = feat0.y;
    if (roadNode) roadNode.visible = true;
    if (terrNode) terrNode.visible = true;
  };

  const CASES = [
    ['baseline', () => {}],
    ['terrain-aniso-1', () => layerTex.forEach((t) => { t.anisotropy = 1; t.needsUpdate = true; })],
    ['terrain-nomips', () => layerTex.forEach((t) => { t.anisotropy = 1; t.minFilter = 1006; t.needsUpdate = true; })],
    ['terrain-detail-off', () => { U.uTerrainFeat.value.y = 0; }],
    ['terrain-tiles-huge', () => { for (let i = 0; i < U.uLayerTile.value.length; i++) U.uLayerTile.value[i] = 10000; }],
    ['terrain-triplanar-off', () => { U.uTerrainFeat.value.x = 0; }],
    ['road-aniso-1', () => roadTex.forEach((t) => { t.anisotropy = 1; t.needsUpdate = true; })],
    ['hide-road', () => { if (roadNode) roadNode.visible = false; }],
    ['hide-terrain', () => { if (terrNode) terrNode.visible = false; }],
  ];

  const rows = [], shots = {};
  for (const [name, fn] of CASES) {
    restore();
    await waitFrames(6);
    fn();
    await waitFrames(24);
    const key = name.replace(/[^a-z0-9]/gi, '_');
    const r = {};
    for (const rn of Object.keys(REGIONS)) {
      r[rn] = streak(REGIONS[rn]);
      shots[`${key}-${rn}`] = grab(REGIONS[rn]);
    }
    rows.push({ name, ...r });
  }
  restore();
  ctx.paused = false;
  return { rows, shots, roadTexCount: roadTex.length };
}, { STATION });

console.log(`road textures found: ${res.roadTexCount}   (captured PAUSED, so motion blur is 0)\n`);
console.log('  case                     road aniso/energy   terrainL          terrainR');
for (const r of res.rows) {
  const f = (o) => `${String(o.aniso).padStart(5)}/${String(o.energy).padStart(6)}`;
  console.log(`  ${r.name.padEnd(24)} ${f(r.road)}     ${f(r.terrainL)}   ${f(r.terrainR)}`);
}
for (const [k, u] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/${k}.png`, Buffer.from(u.split(',')[1], 'base64'));
}
console.log(`\n'aniso' > ~1.6 means the detail is combed in one direction rather than isotropic.`);
console.log(`wrote ${OUT}/*.png`);
await browser.close();
