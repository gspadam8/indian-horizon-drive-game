#!/usr/bin/env node
/**
 * Re-run the geomorph A/B with the CORRECT metric.
 *
 * probe34 tested `terrain.morphEnabled = false` with a spectral peak metric
 * built for a periodic lattice, and called the geomorph exonerated. That metric
 * was later shown to under-read this artifact badly, because the creases are a
 * stochastic network rather than a lattice. Meanwhile the archived captures say
 * something the first A/B did not:
 *
 *     crease energy, noon shot, same crop
 *       pass08  (before this session)              0.260
 *       pass09  (after the geomorph, before fixes) 0.384    +48%
 *       pass10  (after the 12-owner fix pass)      0.434    +13%
 *
 * The single biggest step lands exactly where the geomorph shipped. So this
 * measures morph on vs off directly, with the thin-dark-ridge detector, at
 * several framings and both a low and a high sun.
 *
 * Mechanism, if it is confirmed: the morph slides odd-lattice vertices toward
 * their even neighbours, and `vTPos` — which every material term and the whole
 * normal lookup is keyed to — is written from the MORPHED position. So the map
 * from screen to world position becomes piecewise linear with a kink at every
 * vertex, and adjacent quads sample the normal field at different rates. That
 * prints as a crease network on the quad grid, in geometry-space, which is
 * exactly why it survived every material, shadow and subsystem ablation.
 *
 *   node tools/probe50.mjs        (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });

const CASES = [
  { station: 120, tod: 16.5, label: 's120-pm' },
  { station: 120, tod: 12.4, label: 's120-noon' },
  { station: 320, tod: 16.5, label: 's320-pm' },
  { station: 620, tod: 12.4, label: 's620-noon' },
];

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
  const { CASES } = args;
  const ctx = window.__game;
  const terrain = ctx.terrain;
  const waitFrames = (n) => new Promise((r) => {
    let i = 0;
    const f = () => (++i >= n ? r() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });

  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(120, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await waitFrames(30);
  ctx.paused = true;
  const cam = ctx.camera;

  const src = ctx.renderer.domElement;
  const cv = document.createElement('canvas');
  const c2d = cv.getContext('2d', { willReadFrequently: true });

  const setup = async (station, tod) => {
    ctx.road.sampleAt(station, smp);
    cam.position.set(smp.position.x, smp.position.y + 2.0, smp.position.z);
    cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true },
      Math.atan2(smp.tangent.x, smp.tangent.z));
    cam.updateMatrixWorld();
    ctx.env.setTimeOfDay(tod);
    terrain.update(0.016, cam);
    await waitFrames(30);
  };

  // Hillside band of the frame, away from road and sky.
  const score = () => {
    const w = src.width, h = src.height;
    const cw = Math.floor(w * 0.80), ch = Math.floor(h * 0.30);
    cv.width = cw; cv.height = ch;
    c2d.drawImage(src, Math.floor(w * 0.10), Math.floor(h * 0.12), cw, ch, 0, 0, cw, ch);
    const d = c2d.getImageData(0, 0, cw, ch).data;
    const L = new Float32Array(cw * ch);
    for (let i = 0, j = 0; j < cw * ch; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    let hits = 0, tot = 0, sum = 0;
    for (let y = 3; y < ch - 3; y++) {
      for (let x = 3; x < cw - 3; x++) {
        const c = L[y * cw + x];
        const hz = Math.min(L[y * cw + x - 2], L[y * cw + x + 2]);
        const vt = Math.min(L[(y - 2) * cw + x], L[(y + 2) * cw + x]);
        const ridge = Math.max(hz, vt) - c;
        tot++;
        if (ridge > 4) { hits++; sum += ridge; }
      }
    }
    return {
      creasePct: +((100 * hits) / tot).toFixed(2),
      creaseDepth: +(sum / Math.max(hits, 1)).toFixed(2),
      creaseEnergy: +(sum / tot).toFixed(3),
    };
  };
  const zoom = () => {
    const SW = 150, Z = 5;
    const sx = Math.floor(src.width * 0.68), sy = Math.floor(src.height * 0.20);
    const m = document.createElement('canvas');
    m.width = SW * Z; m.height = SW * Z;
    const q = m.getContext('2d');
    q.imageSmoothingEnabled = false;
    q.drawImage(src, sx, sy, SW, SW, 0, 0, SW * Z, SW * Z);
    return m.toDataURL('image/png');
  };

  const rows = [];
  const shots = {};
  for (const c of CASES) {
    terrain.morphEnabled = true;
    await setup(c.station, c.tod);
    const on = score();
    shots[`${c.label}-morphON`] = zoom();
    terrain.morphEnabled = false;
    await setup(c.station, c.tod);
    const off = score();
    shots[`${c.label}-morphOFF`] = zoom();
    rows.push({ label: c.label, on, off });
  }
  terrain.morphEnabled = true;
  terrain.update(0.016, cam);
  ctx.paused = false;
  return { rows, shots };
}, { CASES });

console.log('geomorph A/B, thin-dark-ridge detector on the hillside band\n');
console.log('  case            creaseEnergy ON -> OFF     change     creasePct      creaseDepth');
let sOn = 0, sOff = 0;
for (const r of res.rows) {
  sOn += r.on.creaseEnergy; sOff += r.off.creaseEnergy;
  const pct = ((r.off.creaseEnergy - r.on.creaseEnergy) / Math.max(r.on.creaseEnergy, 1e-9)) * 100;
  console.log(
    `  ${r.label.padEnd(14)} ${String(r.on.creaseEnergy).padStart(10)} -> ${String(r.off.creaseEnergy).padStart(6)}` +
    ` ${(pct >= 0 ? '+' : '') + pct.toFixed(0) + '%'}`.padStart(11) +
    `   ${String(r.on.creasePct).padStart(5)}->${String(r.off.creasePct).padStart(5)}` +
    `   ${String(r.on.creaseDepth).padStart(6)}->${String(r.off.creaseDepth).padStart(6)}`,
  );
}
const d = ((sOff - sOn) / Math.max(sOn, 1e-9)) * 100;
console.log(`\n  MEAN            ${(sOn / res.rows.length).toFixed(3)} -> ${(sOff / res.rows.length).toFixed(3)}` +
            `   ${(d >= 0 ? '+' : '') + d.toFixed(0)}% with the geomorph OFF`);
console.log('\nA large NEGATIVE change means turning the geomorph off removes the creases,');
console.log('i.e. the geomorph is producing them.');
for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/morphab-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
console.log(`\nwrote ${OUT}/morphab-*.png`);
await browser.close();
