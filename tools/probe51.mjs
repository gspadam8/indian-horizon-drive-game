#!/usr/bin/env node
/**
 * Is the crease network an artifact of how tTerrainData is FILTERED?
 *
 * The contradiction that forced this test: every dump of the raw arrays —
 * heightfield hillshade, decoded byte normals, encoding error — came back
 * clean, yet rendering `geoN` (probe41) showed the crease network in full. The
 * arrays are read per-texel; the shader reads them through mipmaps and 16x
 * anisotropic filtering. Those are not the same signal.
 *
 * A normal map stored as unit-normal xz cannot be mip-filtered correctly by
 * averaging: averaging two opposing normals shortens the vector, and the shader
 * then reconstructs ny = sqrt(1 - x^2 - z^2), which INFLATES ny to compensate.
 * The error is largest exactly where neighbouring normals disagree most, i.e.
 * along ridges and incisions, so it prints as a network of lines tracing them —
 * with a thickness set by the mip footprint rather than by the terrain, which
 * matches the observed constant apparent thickness with distance.
 *
 * All four toggles below are runtime-only; the heightfield is untouched.
 *
 *   node tools/probe51.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');
const res = await page.evaluate(async () => {
  const ctx = window.__game, terrain = ctx.terrain, THREE = ctx.scene.constructor;
  const waitFrames = (n) => new Promise((r) => { let i = 0; const f = () => (++i >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(120, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await waitFrames(35);
  ctx.paused = true;
  const cam = ctx.camera;
  cam.position.set(smp.position.x, smp.position.y + 2.0, smp.position.z);
  cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true }, Math.atan2(smp.tangent.x, smp.tangent.z));
  cam.updateMatrixWorld();
  terrain.update(0.016, cam);
  await waitFrames(28);
  const src = ctx.renderer.domElement;
  const SW = 150, Z = 5;
  const sx = Math.floor(src.width * 0.68), sy = Math.floor(src.height * 0.20);
  const m = document.createElement('canvas'); m.width = SW * Z; m.height = SW * Z;
  const q = m.getContext('2d', { willReadFrequently: true }); q.imageSmoothingEnabled = false;
  const grab = () => { q.drawImage(src, sx, sy, SW, SW, 0, 0, SW * Z, SW * Z); return m.toDataURL('image/png'); };
  const score = () => {
    q.drawImage(src, sx, sy, SW, SW, 0, 0, SW, SW);
    const d = q.getImageData(0, 0, SW, SW).data;
    const L = new Float32Array(SW * SW);
    for (let i = 0, j = 0; j < SW * SW; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    let hits = 0, tot = 0, sum = 0;
    for (let y = 3; y < SW - 3; y++) for (let x = 3; x < SW - 3; x++) {
      const c = L[y * SW + x];
      const hz = Math.min(L[y * SW + x - 2], L[y * SW + x + 2]);
      const vt = Math.min(L[(y - 2) * SW + x], L[(y + 2) * SW + x]);
      const r = Math.max(hz, vt) - c; tot++;
      if (r > 4) { hits++; sum += r; }
    }
    return { pct: +((100 * hits) / tot).toFixed(2), energy: +(sum / tot).toFixed(3) };
  };
  const tex = terrain.dataTex;
  const save = { min: tex.minFilter, mag: tex.magFilter, aniso: tex.anisotropy, mips: tex.generateMipmaps };
  const apply = (o) => { Object.assign(tex, o); tex.needsUpdate = true; };
  const CASES = [
    ['baseline', () => apply({})],
    ['aniso-1', () => apply({ anisotropy: 1 })],
    ['no-mips (LinearFilter)', () => apply({ anisotropy: 1, minFilter: 1006, generateMipmaps: false })],
    ['nearest', () => apply({ anisotropy: 1, minFilter: 1003, magFilter: 1003, generateMipmaps: false })],
  ];
  const rows = [], shots = {};
  for (const [name, fn] of CASES) {
    apply({ minFilter: save.min, magFilter: save.mag, anisotropy: save.aniso, generateMipmaps: save.mips });
    await waitFrames(6);
    fn();
    await waitFrames(26);
    rows.push({ name, ...score() });
    shots[name.replace(/[^a-z0-9]/gi, '_')] = grab();
  }
  apply({ minFilter: save.min, magFilter: save.mag, anisotropy: save.aniso, generateMipmaps: save.mips });
  ctx.paused = false;
  return { rows, shots, save };
});
console.log('dataTex filtering A/B (heightfield untouched)\n');
const b = res.rows[0];
console.log('  case                        creasePct   creaseEnergy    change');
for (const r of res.rows) {
  const d = ((r.energy - b.energy) / Math.max(b.energy, 1e-9)) * 100;
  const mark = r.name === 'baseline' ? '' : d < -35 ? '   <== REMOVES THEM' : d < -15 ? '   <- big drop' : '';
  console.log(`  ${r.name.padEnd(26)} ${String(r.pct).padStart(8)} ${String(r.energy).padStart(13)} ${((d>=0?'+':'')+d.toFixed(0)+'%').padStart(9)}${mark}`);
}
for (const [k, u] of Object.entries(res.shots)) writeFileSync(`${OUT}/filt-${k}.png`, Buffer.from(u.split(',')[1], 'base64'));
console.log(`\nwrote ${OUT}/filt-*.png`);
await browser.close();
