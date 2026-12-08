#!/usr/bin/env node
/**
 * Does the crack network coincide with the terrain MESH grid?
 *
 * Ruled out so far: the terrain material's entire texturing path (probe34/36),
 * every other subsystem (probe37), the baked normal texture where sampled
 * (probe38), and all shadow terms including terrain self-casting (probe39).
 * The cracks are a polygonal network of thin dark lines with stepped edges,
 * drawn by the terrain mesh.
 *
 * A terrain tile is a shared 32x32 unit grid scaled to the tile size, so its
 * quads are tileSize/32 metres. If the cracks are the mesh, they must land
 * exactly on those quad edges. This overlays the wireframe on the identical
 * frame so the two can be compared directly, and reports the quad size of
 * every tile actually on screen so the world-space cell size is known rather
 * than eyeballed.
 *
 * Also dumps a normal-only view: the terrain shading normal is fed from a
 * texture, so if the cracks are in the GEOMETRY they will NOT appear in the
 * shading normal, but they WILL appear in the depth/position derivative.
 * `vTPos` is written from the displaced vertex, so dFdx(vTPos) exposes facets.
 *
 *   node tools/probe40.mjs            (dev server on :5199)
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
  const terrain = ctx.terrain;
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
  terrain.update(0.016, cam);
  await waitFrames(28);

  const src = ctx.renderer.domElement;
  const SW = 150, SH = 150, Z = 5;
  const sx = Math.floor(src.width * 0.68), sy = Math.floor(src.height * 0.20);
  const mag = document.createElement('canvas');
  mag.width = SW * Z; mag.height = SH * Z;
  const m2d = mag.getContext('2d');
  m2d.imageSmoothingEnabled = false;
  const grab = () => {
    m2d.drawImage(src, sx, sy, SW, SH, 0, 0, SW * Z, SH * Z);
    return mag.toDataURL('image/png');
  };

  const shots = {};
  shots.normal = grab();

  // Which tiles are on screen, and how big are their quads?
  const seen = new Map();
  for (const m of terrain.pool) {
    if (!m || !m.visible) continue;
    const size = m.scale.x;
    const d = Math.hypot(m.position.x + size / 2 - cam.position.x, m.position.z + size / 2 - cam.position.z);
    if (d > 900) continue;
    const key = size;
    const prev = seen.get(key);
    if (!prev || d < prev.dist) seen.set(key, { dist: +d.toFixed(0), size, quad: +(size / 32).toFixed(2) });
  }
  const tiles = Array.from(seen.values()).sort((a, b) => a.dist - b.dist);

  // Wireframe overlay on the identical frame.
  terrain.material.wireframe = true;
  await waitFrames(6);
  shots.wireframe = grab();
  terrain.material.wireframe = false;
  await waitFrames(6);

  // Flat-material + wireframe, so the grid is unambiguous against a plain surface.
  const U = terrain.material.u;
  const tiles0 = U.uLayerTile.value.slice();
  for (let i = 0; i < U.uLayerTile.value.length; i++) U.uLayerTile.value[i] = 10000;
  U.uTerrainFeat.value.y = 0; U.uTerrainFeat.value.x = 0;
  U.uTerrainMacro.value.z = 0; U.uTerrainMacro.value.w = 0;
  U.uTerrainMid.value.x = 0; U.uTerrainMid.value.z = 0;
  U.uTerrainVar.value.x = 0; U.uTerrainVar.value.y = 0;
  await waitFrames(24);
  shots.flat = grab();
  terrain.material.wireframe = true;
  await waitFrames(6);
  shots.flatWire = grab();
  terrain.material.wireframe = false;
  for (let i = 0; i < tiles0.length; i++) U.uLayerTile.value[i] = tiles0[i];
  U.uTerrainFeat.value.y = 1; U.uTerrainFeat.value.x = 1;
  await waitFrames(6);
  ctx.paused = false;

  return { shots, tiles, camPos: { x: +cam.position.x.toFixed(1), z: +cam.position.z.toFixed(1) } };
}, { STATION });

console.log('terrain tiles on screen (nearest of each size):');
for (const t of res.tiles) {
  console.log(`  size ${String(t.size).padStart(5)} m  quad ${String(t.quad).padStart(6)} m  nearest at ${t.dist} m`);
}
for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/wire-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
console.log(`\nwrote ${OUT}/wire-{normal,wireframe,flat,flatWire}.png`);
await browser.close();
