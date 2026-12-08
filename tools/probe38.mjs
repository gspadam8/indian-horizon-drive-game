#!/usr/bin/env node
/**
 * Read the terrain's baked normal texture directly, and magnify the artifact.
 *
 * Established so far: the strokes are drawn by the TERRAIN mesh (hiding it is
 * the only thing that removes them), and they survive with every texturing
 * term in the material switched off — so what is left is `geoN`, which comes
 * from `tTerrainData.rg`: the unit normal's xz, baked to 8 BITS with per-texel
 * dither in Terrain.rebuildDerived.
 *
 * `dataTex` is a DataTexture, so its bytes are in JS memory and can simply be
 * read rather than reasoned about.
 *
 *   A. MAGNIFY: 6x nearest-neighbour blow-up of a patch of hillside, so the
 *      strokes' actual construction is visible (quantisation contour? dither
 *      speckle? carved crease? texel blocks?).
 *   B. DUMP: the same world region straight out of dataTex — the decoded
 *      normal, and the raw bytes of each channel — plus a horizontal scanline
 *      through it printed as numbers. If the strokes are 8-bit contouring,
 *      the byte values will sit on flat plateaus with 1-LSB steps between them
 *      and the steps will line up with the strokes.
 *   C. REPORT the texture's format/filtering, and the LSB's angular size.
 *
 *   node tools/probe38.mjs            (dev server on :5199)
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

  // ── A. magnified crop of the hillside ───────────────────────────────────
  const src = ctx.renderer.domElement;
  const SW = 110, SH = 110, Z = 6;
  const sx = Math.floor(src.width * 0.70), sy = Math.floor(src.height * 0.22);
  const mag = document.createElement('canvas');
  mag.width = SW * Z; mag.height = SH * Z;
  const m2d = mag.getContext('2d');
  m2d.imageSmoothingEnabled = false;
  m2d.drawImage(src, sx, sy, SW, SH, 0, 0, SW * Z, SH * Z);
  const magURL = mag.toDataURL('image/png');

  // ── B/C. the baked data texture itself ──────────────────────────────────
  const tex = terrain.dataTex;
  const img = tex.image;
  const D = img.data;
  const RES = img.width;
  const meta = {
    res: RES,
    height: img.height,
    dataCtor: D && D.constructor ? D.constructor.name : 'none',
    format: tex.format, type: tex.type,
    minFilter: tex.minFilter, magFilter: tex.magFilter,
    generateMipmaps: tex.generateMipmaps,
    anisotropy: tex.anisotropy,
    extent: terrain.extent,
    cell: (2 * terrain.extent) / (RES - 1),
  };

  // World region: a patch of the hillside right of the road.
  const cx = smp.position.x + 120, cz = smp.position.z + 120;
  const origin = -terrain.extent;
  const cellM = meta.cell;
  const PW = 160;                                    // texels per side
  const i0 = Math.max(0, Math.min(RES - PW, Math.round((cx - origin) / cellM - PW / 2)));
  const j0 = Math.max(0, Math.min(RES - PW, Math.round((cz - origin) / cellM - PW / 2)));

  const cv = document.createElement('canvas');
  cv.width = PW; cv.height = PW;
  const c2d = cv.getContext('2d');
  const mk = (fill) => {
    const id = c2d.createImageData(PW, PW);
    fill(id.data);
    c2d.putImageData(id, 0, 0);
    return cv.toDataURL('image/png');
  };

  // Decoded normal, shaded by a low sun — the same quantity the shader lights.
  const sunx = -0.80, suny = 0.28, sunz = -0.53;
  const shadeURL = mk((d) => {
    for (let j = 0; j < PW; j++) {
      for (let i = 0; i < PW; i++) {
        const k = ((j0 + j) * RES + (i0 + i)) * 4;
        const nx = (D[k] / 255) * 2 - 1;
        const nz = (D[k + 1] / 255) * 2 - 1;
        const ny = Math.sqrt(Math.max(1 - nx * nx - nz * nz, 4e-4));
        const v = Math.max(0, nx * sunx + ny * suny + nz * sunz);
        const p = ((PW - 1 - j) * PW + i) * 4;
        const c = Math.min(255, 20 + v * 320);
        d[p] = d[p + 1] = d[p + 2] = c; d[p + 3] = 255;
      }
    }
  });

  // Raw bytes, contrast-stretched about their local mean so 1-LSB steps show.
  const rawURL = mk((d) => {
    let mn = 255, mx = 0;
    for (let j = 0; j < PW; j++) {
      for (let i = 0; i < PW; i++) {
        const v = D[((j0 + j) * RES + (i0 + i)) * 4];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
    }
    const sc = 255 / Math.max(1, mx - mn);
    for (let j = 0; j < PW; j++) {
      for (let i = 0; i < PW; i++) {
        const v = (D[((j0 + j) * RES + (i0 + i)) * 4] - mn) * sc;
        const p = ((PW - 1 - j) * PW + i) * 4;
        d[p] = d[p + 1] = d[p + 2] = Math.max(0, Math.min(255, v)); d[p + 3] = 255;
      }
    }
  });

  // A scanline of raw bytes, to see plateaus/steps as numbers.
  const jm = j0 + (PW >> 1);
  const scan = [];
  for (let i = 0; i < 64; i++) scan.push(D[(jm * RES + (i0 + i)) * 4]);

  // How many distinct byte values does a smooth patch use, and how big is a
  // 1-LSB step in degrees of surface tilt?
  const uniq = new Set(scan).size;
  const lsbUnit = 2 / 255;                       // step in unit-normal xz
  const lsbDeg = (Math.asin(Math.min(1, lsbUnit)) * 180) / Math.PI;

  return { magURL, shadeURL, rawURL, meta, scan, uniq, lsbUnit, lsbDeg, patch: { i0, j0, PW } };
}, { STATION });

writeFileSync(`${OUT}/zoom-hillside.png`, Buffer.from(res.magURL.split(',')[1], 'base64'));
writeFileSync(`${OUT}/datatex-shaded.png`, Buffer.from(res.shadeURL.split(',')[1], 'base64'));
writeFileSync(`${OUT}/datatex-raw-nx.png`, Buffer.from(res.rawURL.split(',')[1], 'base64'));

console.log('dataTex:', JSON.stringify(res.meta, null, 1));
console.log(`\n1 LSB = ${res.lsbUnit.toFixed(5)} in unit-normal xz = ${res.lsbDeg.toFixed(3)} deg of tilt`);
console.log(`distinct byte values across a 64-texel scanline: ${res.uniq}`);
console.log('scanline of raw n.x bytes:');
console.log('  ' + res.scan.join(' '));
console.log(`\nwrote ${OUT}/zoom-hillside.png, datatex-shaded.png, datatex-raw-nx.png`);
await browser.close();
