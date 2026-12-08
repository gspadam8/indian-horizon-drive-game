#!/usr/bin/env node
/**
 * Cliff "quilt/crack" lattice — reproduce, localise, then ablate.
 *
 * User report (screenshot, live build): the mesa face and the ground below it
 * are covered in a regular DIAGONAL lattice of quadrilateral scales, like
 * cracked glaze or reptile skin. Critics independently called the same thing
 * "quilted cliffs", "denim cliff walls" and "corduroy farmland".
 *
 * The project rule is "when you can read the answer, don't infer it", so this
 * does not argue about which shader term is responsible — it turns each one off
 * in the LIVE build, one at a time, and measures what happens to the pattern.
 *
 * Metric. A quilt is a PERIODIC lattice, so it lives in a small number of
 * spectral peaks, not in broadband energy. Each run windows a 256x256 crop of
 * the cliff face, FFTs it, zeroes the low-frequency disc (composition, shading
 * gradients, the mesa's own silhouette) and the axis cross (residual DC leak),
 * and reports the energy in the surviving peaks plus the strongest peak's
 * orientation. Broadband detail — which we WANT — barely registers; a lattice
 * dominates. Because every ablation renders the identical camera and world,
 * the only variable is the term switched off.
 *
 * Stage 1 scans road stations and reports the metric at each, so the ablation
 * runs at the framing where the artifact is actually worst rather than at a
 * station chosen by eye. Thumbnails are written for every station so the
 * framing can be checked against the user's screenshot.
 *
 *   node tools/probe34.mjs            (dev server on :5199)
 *
 * Writes shots/quilt/.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });

const STATIONS = [30, 120, 220, 320, 420, 520, 620, 760, 900];
const SETTLE = 26;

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
  const { STATIONS, SETTLE } = args;
  const ctx = window.__game;
  const terrain = ctx.terrain;
  const U = terrain.material.u;

  const waitFrames = (n) => new Promise((res) => {
    let i = 0;
    const f = () => (++i >= n ? res() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });

  // ── park, freeze, and drive the camera by hand ──────────────────────────
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(30, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await waitFrames(40);
  ctx.paused = true;
  await waitFrames(6);

  const cam = ctx.camera;
  const setCam = (s) => {
    ctx.road.sampleAt(s, smp);
    cam.position.set(smp.position.x, smp.position.y + 2.0, smp.position.z);
    cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true },
      Math.atan2(smp.tangent.x, smp.tangent.z));
    cam.updateMatrixWorld();
    terrain.update(0.016, cam);
  };

  // ── capture + spectral metric ───────────────────────────────────────────
  const FW = 1600, FH = 900;              // full-frame readback size
  const N = 256;                          // FFT crop side
  const full = document.createElement('canvas');
  full.width = FW; full.height = FH;
  const f2d = full.getContext('2d', { willReadFrequently: true });
  const crop = document.createElement('canvas');
  crop.width = N; crop.height = N;
  const c2d = crop.getContext('2d', { willReadFrequently: true });
  const src = ctx.renderer.domElement;

  // Region of the frame the mesa/cliff occupies: right-of-centre, upper-middle.
  // Taken in DEVICE pixels off the canvas so the resolution governor cannot
  // change what is measured.
  const cropRect = () => {
    const w = src.width, h = src.height;
    return { x: Math.floor(w * 0.56), y: Math.floor(h * 0.18), s: Math.floor(h * 0.34) };
  };

  const grabCrop = () => {
    const r = cropRect();
    c2d.drawImage(src, r.x, r.y, r.s, r.s, 0, 0, N, N);
    const d = c2d.getImageData(0, 0, N, N).data;
    const L = new Float32Array(N * N);
    for (let i = 0, j = 0; j < N * N; i += 4, j++) {
      L[j] = d[i] * 0.30 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    }
    return L;
  };
  const grabThumb = () => {
    f2d.drawImage(src, 0, 0, FW, FH);
    return full.toDataURL('image/png');
  };

  // ── iterative radix-2 FFT ───────────────────────────────────────────────
  const rev = new Uint16Array(N);
  {
    const bits = Math.log2(N) | 0;
    for (let i = 0; i < N; i++) {
      let x = i, r = 0;
      for (let b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
      rev[i] = r;
    }
  }
  const fft1 = (re, im) => {
    for (let i = 0; i < N; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < N; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ar = re[i + k], ai = im[i + k];
          const br = re[i + k + len / 2], bi = im[i + k + len / 2];
          const tr = br * cr - bi * ci, ti = br * ci + bi * cr;
          re[i + k] = ar + tr; im[i + k] = ai + ti;
          re[i + k + len / 2] = ar - tr; im[i + k + len / 2] = ai - ti;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  };

  const hann = new Float32Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

  /**
   * Lattice metric. Returns total power in spectral peaks outside the
   * low-frequency disc, the strongest peak's frequency/orientation, and the
   * broadband power for reference — a rise in `peak` with `broad` flat is a
   * lattice appearing; both rising together is just more contrast.
   */
  const spectrum = (L) => {
    let mean = 0;
    for (let j = 0; j < N * N; j++) mean += L[j];
    mean /= N * N;
    const re = new Float32Array(N * N), im = new Float32Array(N * N);
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) re[y * N + x] = (L[y * N + x] - mean) * hann[y] * hann[x];
    }
    const rr = new Float32Array(N), ii = new Float32Array(N);
    for (let y = 0; y < N; y++) {                       // rows
      for (let x = 0; x < N; x++) { rr[x] = re[y * N + x]; ii[x] = im[y * N + x]; }
      fft1(rr, ii);
      for (let x = 0; x < N; x++) { re[y * N + x] = rr[x]; im[y * N + x] = ii[x]; }
    }
    for (let x = 0; x < N; x++) {                       // cols
      for (let y = 0; y < N; y++) { rr[y] = re[y * N + x]; ii[y] = im[y * N + x]; }
      fft1(rr, ii);
      for (let y = 0; y < N; y++) { re[y * N + x] = rr[y]; im[y * N + x] = ii[y]; }
    }
    const H = N / 2;
    const pw = new Float32Array(N * N);
    let broad = 0, tot = 0;
    for (let y = 0; y < N; y++) {
      const fy = y > H ? y - N : y;
      for (let x = 0; x < N; x++) {
        const fx = x > H ? x - N : x;
        const i = y * N + x;
        const p = re[i] * re[i] + im[i] * im[i];
        pw[i] = p;
        const r = Math.hypot(fx, fy);
        tot += p;
        if (r >= 6) broad += p;
      }
    }
    // Peak search: ignore the low-frequency disc (composition/shading) and the
    // axis cross (leakage from the window and from frame-edge discontinuity).
    const peaks = [];
    for (let y = 0; y < N; y++) {
      const fy = y > H ? y - N : y;
      for (let x = 0; x < N; x++) {
        const fx = x > H ? x - N : x;
        const r = Math.hypot(fx, fy);
        if (r < 6 || r > 100) continue;
        if (Math.abs(fx) < 2 || Math.abs(fy) < 2) continue;
        const i = y * N + x;
        const p = pw[i];
        // local max over 8-neighbourhood
        let isMax = true;
        for (let dy = -1; dy <= 1 && isMax; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const q = pw[((y + dy + N) % N) * N + ((x + dx + N) % N)];
            if (q > p) { isMax = false; break; }
          }
        }
        if (isMax) peaks.push({ fx, fy, p, r });
      }
    }
    peaks.sort((a, b) => b.p - a.p);
    const topN = peaks.slice(0, 24);
    const peakPow = topN.reduce((s, q) => s + q.p, 0);
    const best = topN[0] || { fx: 0, fy: 0, p: 0, r: 0 };
    // Orientation of the strongest lattice wave, degrees from screen-horizontal.
    const angle = (Math.atan2(best.fy, best.fx) * 180) / Math.PI;
    return {
      peak: +(peakPow / Math.max(tot, 1e-9) * 100).toFixed(3),   // % of power in lattice peaks
      broad: +(broad / Math.max(tot, 1e-9) * 100).toFixed(2),    // % broadband (detail we want)
      bestPeriodPx: best.r > 0 ? +(N / best.r).toFixed(1) : 0,
      bestAngleDeg: +angle.toFixed(0),
      contrast: +Math.sqrt(tot / (N * N)).toFixed(2),
    };
  };

  const measure = async () => { await waitFrames(SETTLE); return spectrum(grabCrop()); };

  // ── stage 1: where is it worst? ─────────────────────────────────────────
  const scan = [];
  const thumbs = {};
  for (const s of STATIONS) {
    setCam(s);
    const m = await measure();
    scan.push({ station: s, ...m });
    thumbs[`station-${s}`] = grabThumb();
  }
  const worst = scan.slice().sort((a, b) => b.peak - a.peak)[0];

  // ── stage 2: ablations at the worst station ─────────────────────────────
  setCam(worst.station);
  await waitFrames(SETTLE);

  // Snapshot every uniform we touch so each ablation starts from stock.
  const V4 = (u) => ({ x: u.value.x, y: u.value.y, z: u.value.z, w: u.value.w });
  const V2 = (u) => ({ x: u.value.x, y: u.value.y });
  const saved = {
    feat: V4(U.uTerrainFeat),
    macro: V4(U.uTerrainMacro),
    mid: V4(U.uTerrainMid),
    varr: V4(U.uTerrainVar),
    anti: V4(U.uTerrainAnti),
    detail: V4(U.uTerrainDetail),
    detail2: V4(U.uTerrainDetail2),
    rock: V4(U.uTerrainRock),
    tri: V2(U.uTerrainTri),
    tiles: U.uLayerTile.value.slice(),
    morph: terrain.morphEnabled,
  };
  const restore = () => {
    U.uTerrainFeat.value.set(saved.feat.x, saved.feat.y, saved.feat.z, saved.feat.w);
    U.uTerrainMacro.value.set(saved.macro.x, saved.macro.y, saved.macro.z, saved.macro.w);
    U.uTerrainMid.value.set(saved.mid.x, saved.mid.y, saved.mid.z, saved.mid.w);
    U.uTerrainVar.value.set(saved.varr.x, saved.varr.y, saved.varr.z, saved.varr.w);
    U.uTerrainAnti.value.set(saved.anti.x, saved.anti.y, saved.anti.z, saved.anti.w);
    U.uTerrainDetail.value.set(saved.detail.x, saved.detail.y, saved.detail.z, saved.detail.w);
    U.uTerrainDetail2.value.set(saved.detail2.x, saved.detail2.y, saved.detail2.z, saved.detail2.w);
    U.uTerrainRock.value.set(saved.rock.x, saved.rock.y, saved.rock.z, saved.rock.w);
    U.uTerrainTri.value.set(saved.tri.x, saved.tri.y);
    for (let i = 0; i < saved.tiles.length; i++) U.uLayerTile.value[i] = saved.tiles[i];
    terrain.morphEnabled = saved.morph;
    terrain.update(0.016, cam);
  };

  const ABLATIONS = [
    ['baseline', () => {}],
    // Prime suspect: the LOD geomorph shipped yesterday.
    ['morph-off', () => { terrain.morphEnabled = false; terrain.update(0.016, cam); }],
    // Triplanar path.
    ['triplanar-off', () => { U.uTerrainFeat.value.x = 0; }],
    ['triplanar-full-everywhere', () => { U.uTerrainTri.value.set(0.0, 0.002); }],
    // Layer textures themselves: a ~10 km tile makes each layer effectively flat.
    ['layer-tiles-huge', () => { for (let i = 0; i < U.uLayerTile.value.length; i++) U.uLayerTile.value[i] = 10000; }],
    ['layer-tiles-x4', () => { for (let i = 0; i < U.uLayerTile.value.length; i++) U.uLayerTile.value[i] *= 4; }],
    // Landscape-scale noise fields.
    ['macro-off', () => { U.uTerrainMacro.value.z = 0; }],
    ['meso-off', () => { U.uTerrainMacro.value.w = 0; }],
    ['mid-off (45deg field)', () => { U.uTerrainMid.value.x = 0; U.uTerrainMid.value.z = 0; }],
    // Height-blend argmax and its tile-periodic proxy.
    ['height-proxy-off', () => { U.uTerrainAnti.value.z = 0; U.uTerrainAnti.value.w = 0; }],
    ['blend-depth-wide', () => { U.uTerrainDetail.value.w = 3.0; }],
    // Detail octaves.
    ['detail-octaves-off', () => { U.uTerrainFeat.value.y = 0; }],
    ['anti-tile-warp-off', () => { U.uTerrainAnti.value.x = 0; }],
    // Rock/cliff classification and strata.
    ['strata-off', () => { U.uTerrainVar.value.y = 0; }],
    ['no-cliff-layer', () => { U.uTerrainRock.value.z = 99; U.uTerrainRock.value.w = 100; }],
  ];

  const runs = [];
  const shots = {};
  for (const [name, apply] of ABLATIONS) {
    restore();
    apply();
    await waitFrames(4);
    const m = await measure();
    runs.push({ name, ...m });
    // 1:1 crop for the eye, alongside the number.
    const r = cropRect();
    c2d.drawImage(src, r.x, r.y, r.s, r.s, 0, 0, N, N);
    shots[name.replace(/[^a-z0-9-]/gi, '_')] = crop.toDataURL('image/png');
    if (name === 'baseline') thumbs['ablation-framing'] = grabThumb();
  }
  restore();
  ctx.paused = false;

  return { scan, worst, runs, thumbs, shots, station: worst.station };
}, { STATIONS, SETTLE });

console.log('\n=== STAGE 1: lattice metric along the road (peak = % of power in periodic peaks) ===');
console.log(' station   peak%   broad%  periodPx  angle  contrast');
for (const s of res.scan) {
  console.log(
    `${String(s.station).padStart(8)} ${String(s.peak).padStart(7)} ${String(s.broad).padStart(8)}` +
    `${String(s.bestPeriodPx).padStart(10)} ${String(s.bestAngleDeg).padStart(6)} ${String(s.contrast).padStart(9)}`,
  );
}
console.log(`\nworst framing: station ${res.worst.station} m (peak ${res.worst.peak}%)`);

console.log('\n=== STAGE 2: single-variable ablations at that framing ===');
const base = res.runs.find((r) => r.name === 'baseline');
console.log(' ablation                        peak%    delta   broad%  periodPx  angle');
for (const r of res.runs) {
  const d = base ? (r.peak - base.peak) : 0;
  const mark = r.name === 'baseline' ? '' : (d < -base.peak * 0.5 ? '   <== KILLS IT' : d < -base.peak * 0.25 ? '   <- big drop' : '');
  console.log(
    `  ${r.name.padEnd(28)} ${String(r.peak).padStart(7)} ${String(d.toFixed(2)).padStart(8)}` +
    `${String(r.broad).padStart(9)} ${String(r.bestPeriodPx).padStart(9)} ${String(r.bestAngleDeg).padStart(6)}${mark}`,
  );
}

for (const [k, url] of Object.entries(res.thumbs)) {
  writeFileSync(`${OUT}/${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/crop-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
writeFileSync(`${OUT}/data.json`, JSON.stringify({ scan: res.scan, runs: res.runs, station: res.station }, null, 1));
console.log(`\nwrote ${OUT}/ — station-*.png (framing), crop-*.png (1:1 per ablation), data.json`);
await browser.close();
