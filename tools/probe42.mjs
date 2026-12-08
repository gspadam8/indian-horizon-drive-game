#!/usr/bin/env node
/**
 * Final localisation: is the crack network in the HEIGHTFIELD, or in the 8-bit
 * ENCODING of the normal — and does it follow iso-altitude (i.e. is it the
 * sedimentary bedding `strata()` carves)?
 *
 * probe41 rendered `geoN` alone and the crack network was fully present, so it
 * lives in tTerrainData.rg. That texture is baked in Terrain.rebuildDerived by
 * central differences over the raw heightfield, then quantised to 8 bits with
 * TPDF dither. Three possibilities remain, and they are distinguished here by
 * reading the arrays themselves rather than by argument:
 *
 *   A. the heightfield really has these creases  -> visible in a central-
 *      difference hillshade of raw `terrain.heights`;
 *   B. the 8-bit encoding/dither manufactures them -> raw H smooth, but the
 *      decoded byte normals cracked. The difference image isolates exactly this;
 *   C. they are sedimentary benches from `strata()` -> the crack lines coincide
 *      with iso-altitude contours, since bedding phase is altitude-keyed.
 *
 * The patch is found by RAYCASTING from the capture camera through the centre
 * of the crop that has been used throughout, so it is guaranteed to be the
 * ground actually on screen (an earlier dump silently landed on the road).
 *
 *   node tools/probe42.mjs            (dev server on :5199)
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
  await waitFrames(30);
  ctx.paused = true;
  const cam = ctx.camera;
  ctx.road.sampleAt(STATION, smp);
  cam.position.set(smp.position.x, smp.position.y + 2.0, smp.position.z);
  cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true },
    Math.atan2(smp.tangent.x, smp.tangent.z));
  cam.updateMatrixWorld();
  terrain.update(0.016, cam);
  await waitFrames(10);

  // ── raycast through the centre of the crop used by probes 38/40/41 ──────
  // crop origin was (0.68w, 0.20h) with a 150x150 device-pixel box.
  const w = ctx.renderer.domElement.width, h = ctx.renderer.domElement.height;
  const px = (Math.floor(w * 0.68) + 75) / w, py = (Math.floor(h * 0.20) + 75) / h;
  const ndc = { x: px * 2 - 1, y: -(py * 2 - 1) };
  const dir = new (cam.position.constructor)(ndc.x, ndc.y, 0.5);
  dir.unproject(cam);
  dir.sub(cam.position).normalize();

  let hit = null;
  let t = 5;
  let prevAbove = true;
  for (let s = 0; s < 4000 && t < 3000; s++) {
    const x = cam.position.x + dir.x * t;
    const y = cam.position.y + dir.y * t;
    const z = cam.position.z + dir.z * t;
    const g = terrain.sampleHeight(x, z);
    const above = y > g;
    if (!above && prevAbove && s > 0) { hit = { x, y: g, z, dist: t }; break; }
    prevAbove = above;
    t += 0.75;
  }
  if (!hit) return { error: 'ray missed the terrain' };

  // ── read the raw arrays ─────────────────────────────────────────────────
  const H = terrain.heights;
  const D = terrain.dataTex.image.data;
  const RES = terrain.res;
  const cellM = terrain.cell;
  const origin = -terrain.extent;

  const PW = 200;                                     // texels per side (~390 m)
  const ic = Math.round((hit.x - origin) / cellM);
  const jc = Math.round((hit.z - origin) / cellM);
  const i0 = Math.max(1, Math.min(RES - PW - 1, ic - PW / 2));
  const j0 = Math.max(1, Math.min(RES - PW - 1, jc - PW / 2));

  const cv = document.createElement('canvas');
  cv.width = PW; cv.height = PW;
  const c2d = cv.getContext('2d');
  const mk = (fill) => {
    const id = c2d.createImageData(PW, PW);
    fill(id.data);
    c2d.putImageData(id, 0, 0);
    return cv.toDataURL('image/png');
  };
  const SUN = { x: -0.80, y: 0.28, z: -0.53 };

  // A: raw heightfield, central differences exactly as rebuildDerived does.
  const rawN = new Float32Array(PW * PW * 2);
  const shadeRaw = mk((d) => {
    for (let j = 0; j < PW; j++) {
      for (let i = 0; i < PW; i++) {
        const I = i0 + i, J = j0 + j;
        const k = J * RES + I;
        const gx = (H[k + 1] - H[k - 1]) / (2 * cellM);
        const gz = (H[k + RES] - H[k - RES]) / (2 * cellM);
        const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
        const nx = -gx * inv, ny = inv, nz = -gz * inv;
        rawN[(j * PW + i) * 2] = nx;
        rawN[(j * PW + i) * 2 + 1] = nz;
        const v = Math.max(0, nx * SUN.x + ny * SUN.y + nz * SUN.z);
        const p = ((PW - 1 - j) * PW + i) * 4;
        const c = Math.min(255, 15 + v * 340);
        d[p] = d[p + 1] = d[p + 2] = c; d[p + 3] = 255;
      }
    }
  });

  // B: the encoded bytes, decoded the way the shader decodes them.
  const encN = new Float32Array(PW * PW * 2);
  const shadeEnc = mk((d) => {
    for (let j = 0; j < PW; j++) {
      for (let i = 0; i < PW; i++) {
        const k4 = ((j0 + j) * RES + (i0 + i)) * 4;
        const nx = (D[k4] / 255) * 2 - 1;
        const nz = (D[k4 + 1] / 255) * 2 - 1;
        const ny = Math.sqrt(Math.max(1 - nx * nx - nz * nz, 4e-4));
        encN[(j * PW + i) * 2] = nx;
        encN[(j * PW + i) * 2 + 1] = nz;
        const v = Math.max(0, nx * SUN.x + ny * SUN.y + nz * SUN.z);
        const p = ((PW - 1 - j) * PW + i) * 4;
        const c = Math.min(255, 15 + v * 340);
        d[p] = d[p + 1] = d[p + 2] = c; d[p + 3] = 255;
      }
    }
  });

  // B': encoding error only.
  let maxErr = 0, sumErr = 0;
  const shadeErr = mk((d) => {
    for (let j = 0; j < PW; j++) {
      for (let i = 0; i < PW; i++) {
        const a = (j * PW + i) * 2;
        const e = Math.hypot(rawN[a] - encN[a], rawN[a + 1] - encN[a + 1]);
        if (e > maxErr) maxErr = e;
        sumErr += e;
        const p = ((PW - 1 - j) * PW + i) * 4;
        const c = Math.min(255, (e / 0.02) * 255);
        d[p] = c; d[p + 1] = c * 0.4; d[p + 2] = 0; d[p + 3] = 255;
      }
    }
  });

  // C: iso-altitude contours over the same patch.
  const contour = mk((d) => {
    for (let j = 0; j < PW; j++) {
      for (let i = 0; i < PW; i++) {
        const k = (j0 + j) * RES + (i0 + i);
        const alt = H[k];
        const band = Math.abs((alt / 4) % 1 - 0.5) < 0.06 ? 1 : 0;   // every 4 m
        const p = ((PW - 1 - j) * PW + i) * 4;
        const base = Math.min(255, 40 + (alt % 40) * 3);
        d[p] = band ? 255 : base * 0.4;
        d[p + 1] = band ? 40 : base * 0.4;
        d[p + 2] = band ? 40 : base * 0.6;
        d[p + 3] = 255;
      }
    }
  });

  // ── numbers: how anisotropic and how deep are the creases in RAW H? ─────
  const lap = new Float32Array(PW * PW);
  for (let j = 1; j < PW - 1; j++) {
    for (let i = 1; i < PW - 1; i++) {
      const k = (j0 + j) * RES + (i0 + i);
      lap[j * PW + i] = H[k - 1] + H[k + 1] + H[k - RES] + H[k + RES] - 4 * H[k];
    }
  }
  let s = 0, s2 = 0, n = 0, lmin = Infinity, lmax = -Infinity;
  for (let k = 0; k < PW * PW; k++) {
    const v = lap[k];
    s += v; s2 += v * v; n++;
    if (v < lmin) lmin = v;
    if (v > lmax) lmax = v;
  }
  const mean = s / n, sd = Math.sqrt(Math.max(0, s2 / n - mean * mean));

  // slope at the hit, to know whether strata's 33-53deg gate is even open
  const kh = jc * RES + ic;
  const gx = (H[kh + 1] - H[kh - 1]) / (2 * cellM);
  const gz = (H[kh + RES] - H[kh - RES]) / (2 * cellM);
  const tanS = Math.hypot(gx, gz);

  return {
    hit: { x: +hit.x.toFixed(1), y: +hit.y.toFixed(1), z: +hit.z.toFixed(1), dist: +hit.dist.toFixed(0) },
    patch: { i0, j0, PW, cellM: +cellM.toFixed(3), spanM: +(PW * cellM).toFixed(0) },
    slopeAtHit: { tan: +tanS.toFixed(3), deg: +((Math.atan(tanS) * 180) / Math.PI).toFixed(1) },
    lapStats: { sd: +sd.toFixed(4), min: +lmin.toFixed(3), max: +lmax.toFixed(3) },
    encErr: { max: +maxErr.toFixed(5), mean: +(sumErr / (PW * PW)).toFixed(5), oneLSB: +(2 / 255).toFixed(5) },
    shadeRaw, shadeEnc, shadeErr, contour,
  };
}, { STATION });

if (res.error) { console.log('ERROR:', res.error); await browser.close(); process.exit(1); }
console.log('ray hit terrain at', JSON.stringify(res.hit));
console.log('patch:', JSON.stringify(res.patch));
console.log('slope at hit:', JSON.stringify(res.slopeAtHit), ' (strata gate is tan 0.66-1.35, i.e. 33-53 deg)');
console.log('raw-H laplacian:', JSON.stringify(res.lapStats));
console.log('encoding error in unit-normal xz:', JSON.stringify(res.encErr));
for (const k of ['shadeRaw', 'shadeEnc', 'shadeErr', 'contour']) {
  writeFileSync(`${OUT}/hf-${k}.png`, Buffer.from(res[k].split(',')[1], 'base64'));
}
console.log(`\nwrote ${OUT}/hf-{shadeRaw,shadeEnc,shadeErr,contour}.png`);
console.log('shadeRaw cracked => heightfield.  shadeRaw smooth but shadeEnc cracked => 8-bit encoding.');
await browser.close();
