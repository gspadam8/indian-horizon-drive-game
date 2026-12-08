#!/usr/bin/env node
/**
 * Is the "cracked mountain" terrain SELF-SHADOW ACNE?
 *
 * Evidence pointing here, from probes 34/36/37/38:
 *   - the strokes are drawn by the terrain mesh (hiding terrain is the only
 *     thing that removes them) yet survive every texturing term being off;
 *   - the baked normal texture is smooth where they appear, so they are not
 *     baked into the normals;
 *   - magnified, they are a POLYGONAL network of thin dark lines with a
 *     stepped/aliased edge — the signature of a quad grid, which is exactly
 *     what a terrain tile is (a 32x32 unit grid displaced in the vertex
 *     shader);
 *   - terrain both casts and receives, its depth pass renders the real faceted
 *     geometry while its shading normal comes from a smooth texture, and
 *     `uTerrainShadowBias` exists specifically to fight this;
 *   - the pass-10 fix pass added shadow-linked ambient occlusion, which darkens
 *     ambient wherever the cast-shadow term fires — that would amplify
 *     pre-existing faint acne into something impossible to miss, which matches
 *     the user reporting it now.
 *
 * Ablations, magnified on the same hillside patch:
 *   csm-intensity-0     the whole cascade term off
 *   csm-ambientocc-0    only the new shadow-linked ambient dimming off
 *   terrain-nocast      terrain removed from the caster set (keeps everything
 *                       else casting) — isolates SELF-shadowing specifically
 *   shadowbias-x8       raise the terrain depth bias; acne should retreat
 *   sun-high            move the sun overhead; grazing-light acne should fade
 *
 *   node tools/probe39.mjs            (dev server on :5199)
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
  const csm = ctx.env.csm;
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
  const SW = 110, SH = 110, Z = 5;
  const sx = Math.floor(src.width * 0.70), sy = Math.floor(src.height * 0.22);
  const mag = document.createElement('canvas');
  mag.width = SW * Z; mag.height = SH * Z;
  const m2d = mag.getContext('2d', { willReadFrequently: true });
  m2d.imageSmoothingEnabled = false;

  const grab = () => {
    m2d.drawImage(src, sx, sy, SW, SH, 0, 0, SW * Z, SH * Z);
    return mag.toDataURL('image/png');
  };
  // Line-detector: thin dark lines against a smooth surround.
  const score = () => {
    m2d.drawImage(src, sx, sy, SW, SH, 0, 0, SW, SH);
    const d = m2d.getImageData(0, 0, SW, SH).data;
    const L = new Float32Array(SW * SH);
    for (let i = 0, j = 0; j < SW * SH; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    let hits = 0, tot = 0, sum = 0;
    for (let y = 2; y < SH - 2; y++) {
      for (let x = 2; x < SW - 2; x++) {
        const c = L[y * SW + x];
        // min over the four 2-px-away neighbour PAIRS: a line is dark relative
        // to both sides along at least one axis.
        const h = Math.min(L[y * SW + x - 2], L[y * SW + x + 2]);
        const v = Math.min(L[(y - 2) * SW + x], L[(y + 2) * SW + x]);
        const ridge = Math.max(h, v) - c;
        tot++;
        if (ridge > 6) { hits++; sum += ridge; }
      }
    }
    return { linePct: +((100 * hits) / Math.max(tot, 1)).toFixed(2), lineMean: +(sum / Math.max(hits, 1)).toFixed(2) };
  };

  const U = terrain.material.u;
  const savedBias = U.uTerrainShadowBias.value;
  const savedInt = csm.uniforms.csmIntensity.value;
  const savedOcc = csm.uniforms.csmAmbientOcc ? csm.uniforms.csmAmbientOcc.value : null;
  const savedTod = ctx.env.state.timeOfDay;
  const casters = [];
  terrain.object.traverse((o) => { if (o.isMesh && o.castShadow) casters.push(o); });

  const restore = () => {
    U.uTerrainShadowBias.value = savedBias;
    csm.uniforms.csmIntensity.value = savedInt;
    if (savedOcc !== null) csm.uniforms.csmAmbientOcc.value = savedOcc;
    ctx.env.setTimeOfDay(savedTod);
    for (const o of casters) o.castShadow = true;
  };

  const CASES = [
    ['baseline', () => {}],
    ['csm-intensity-0', () => { csm.uniforms.csmIntensity.value = 0; }],
    ['csm-ambientocc-0', () => { if (csm.uniforms.csmAmbientOcc) csm.uniforms.csmAmbientOcc.value = 0; }],
    ['terrain-nocast', () => { for (const o of casters) o.castShadow = false; }],
    ['shadowbias-x8', () => { U.uTerrainShadowBias.value = savedBias * 8; }],
    ['sun-high', () => { ctx.env.setTimeOfDay(12.5); }],
  ];

  const runs = [];
  const shots = {};
  for (const [name, apply] of CASES) {
    restore();
    apply();
    // Shadow maps re-render on their stagger; give every cascade a turn.
    await waitFrames(30);
    runs.push({ name, ...score(), hasOccUniform: savedOcc !== null });
    shots[name.replace(/[^a-z0-9]/gi, '_')] = grab();
  }
  restore();
  ctx.paused = false;
  return { runs, shots, casterCount: casters.length, hadOcc: savedOcc !== null, savedOcc, savedBias };
}, { STATION });

console.log(`terrain shadow casters: ${res.casterCount}`);
console.log(`csmAmbientOcc uniform present: ${res.hadOcc}` + (res.hadOcc ? ` (value ${res.savedOcc})` : ''));
console.log(`uTerrainShadowBias: ${res.savedBias}`);
const base = res.runs.find((r) => r.name === 'baseline');
console.log('\n case                    darkLine%   mean    delta');
for (const r of res.runs) {
  const d = r.linePct - base.linePct;
  const mark = r.name === 'baseline' ? ''
    : d < -base.linePct * 0.6 ? '   <== REMOVES THE CRACKS'
    : d < -base.linePct * 0.3 ? '   <- large drop' : '';
  console.log(
    `  ${r.name.padEnd(22)} ${String(r.linePct).padStart(7)} ${String(r.lineMean).padStart(7)}` +
    ` ${String(d.toFixed(2)).padStart(8)}${mark}`,
  );
}
for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/acne-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
console.log(`\nwrote ${OUT}/acne-*.png`);
await browser.close();
