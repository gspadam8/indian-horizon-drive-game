#!/usr/bin/env node
/**
 * Shadow-MASK stability probe.
 *
 * probe26's whole-frame temporal diff was swamped by grass shimmer and optic
 * flow — even shadows-off scored high. This isolates the shadow term exactly:
 * at each sample position the sim is PAUSED (main.ts keeps rendering while
 * paused, and env.update is skipped so nothing overwrites csm uniforms), TAA
 * settles, then the same world state is captured twice — csmIntensity as-is,
 * then forced 0. The luminance difference is the cast-shadow mask alone;
 * albedo, sky, vegetation and AO all cancel.
 *
 * The car drives ~18 m between samples. Mountains are kilometres away and the
 * far road hundreds of metres, so between adjacent samples their masks should
 * evolve smoothly. Patches that pop in/out show up as jumps in per-band
 * coverage and are visible when flipping through the saved mask PNGs.
 *
 * Per sample it also records the fov-quantisation bucket (each 0.02 tanHalf
 * crossing refits ALL cascades) and the per-cascade kept-caster counts, so a
 * mask jump can be lined up with what the shadow system did.
 *
 * Usage: node tools/probe27.mjs   (dev server on :5199)
 * Writes shots/flicker/masks/ NN-mask.png + data.json
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker/masks';
mkdirSync(OUT, { recursive: true });

const SAMPLES = 26;
const W = 800, H = 450;

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 120', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const res = await page.evaluate(
  async ({ SAMPLES, W, H }) => {
    const ctx = window.__game;
    const csm = ctx.env.csm;
    if (!csm) return { error: 'ctx.env.csm not reachable' };

    const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
    const inp = ctx.input;
    const origUpdate = inp.update.bind(inp);
    inp.update = (dt) => {
      origUpdate(dt);
      inp.state.steer = ov.steer;
      inp.state.throttle = ov.throttle;
      inp.state.brake = ov.brake;
      inp.state.handbrake = ov.handbrake;
    };
    const waitFrames = (n) => new Promise((res) => {
      let i = 0;
      const f = () => (++i >= n ? res() : requestAnimationFrame(f));
      requestAnimationFrame(f);
    });
    const v3 = () => ctx.physics.position.clone();
    const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
    ctx.road.sampleAt(30, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    await waitFrames(10);

    let apRunning = true;
    const autopilot = async () => {
      const A_LAT = 5.0, A_BRAKE = 7.0, WHEELBASE = 2.75, kmh = 165;
      const fwd = v3(); const aim = v3();
      let steerSmooth = 0;
      while (apRunning) {
        if (ctx.paused) { await waitFrames(1); continue; }
        const p = ctx.physics.position;
        const spd = ctx.physics.telemetry.speedAbs;
        const proj = ctx.road.projectPoint(p.x, p.z);
        ctx.road.sampleAt(proj.s, smp);
        const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
        const latN = Math.abs(proj.lateral) / hw;
        const offRoad = latN > 1;
        const look = (7 + spd * 0.72) * (1 - Math.min(1, latN) * 0.55);
        ctx.road.sampleAt(proj.s + look, smp);
        aim.copy(smp.position);
        const kAim = smp.curvature;
        fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
        const rgtX = -fwd.z, rgtZ = fwd.x;
        const dx = aim.x - p.x, dz = aim.z - p.z;
        const len = Math.hypot(dx, dz) || 1;
        const err = Math.atan2((dx / len) * rgtX + (dz / len) * rgtZ, (dx / len) * fwd.x + (dz / len) * fwd.z);
        const steerScale = Math.max(0.12, 0.60 - spd * 0.0042);
        const ffwd = Math.max(-0.6, Math.min(0.6, (WHEELBASE * kAim) / steerScale));
        const raw = Math.max(-1, Math.min(1, ffwd + err * (2.4 + Math.min(1.5, latN) * 2.4)));
        steerSmooth += (raw - steerSmooth) * 0.45;
        let target = kmh / 3.6;
        for (let d = 8; d < 260; d += 10) {
          ctx.road.sampleAt(proj.s + d, smp);
          const k = Math.abs(smp.curvature);
          if (k > 1e-5) target = Math.min(target, Math.sqrt(A_LAT / k + 2 * A_BRAKE * d));
        }
        if (offRoad) target = Math.min(target, 18);
        ov.steer = steerSmooth;
        if (spd < target * 0.97) { ov.throttle = 1; ov.brake = 0; }
        else if (spd > target * 1.06) { ov.throttle = 0; ov.brake = 0.55; }
        else { ov.throttle = 0.35; ov.brake = 0; }
        await waitFrames(1);
      }
    };
    const apPromise = autopilot();

    // Up to speed first.
    const t0 = ctx.time;
    while (ctx.time - t0 < 4) await waitFrames(1);

    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c2d = cv.getContext('2d', { willReadFrequently: true });
    const src = ctx.renderer.domElement;
    const grab = () => {
      c2d.drawImage(src, 0, 0, W, H);
      const img = c2d.getImageData(0, 0, W, H).data;
      const lum = new Float32Array(W * H);
      for (let i = 0, j = 0; j < W * H; i += 4, j++) {
        lum[j] = img[i] * 0.30 + img[i + 1] * 0.59 + img[i + 2] * 0.11;
      }
      return lum;
    };

    const qBucket = () => Math.round(Math.tan((ctx.camera.fov * Math.PI) / 360) / 0.02);
    const bands = [
      ['mountains', 0.08, 0.30],
      ['farRoad', 0.30, 0.45],
      ['mid', 0.45, 0.62],
    ];
    const samples = [];
    const maskURLs = [];
    for (let s = 0; s < SAMPLES; s++) {
      // drive ~0.4 s between samples
      const td = ctx.time;
      while (ctx.time - td < 0.4) await waitFrames(1);

      ctx.paused = true;
      await waitFrames(10);            // TAA settle, frozen world
      const on = grab();
      const saved = csm.uniforms.csmIntensity.value;
      csm.uniforms.csmIntensity.value = 0;
      await waitFrames(10);
      const off = grab();
      csm.uniforms.csmIntensity.value = saved;
      ctx.paused = false;

      // mask: how much this pixel was darkened by the cast-shadow term
      const mask = new Uint8Array(W * H);
      for (let j = 0; j < W * H; j++) {
        mask[j] = Math.max(0, Math.min(255, (off[j] - on[j]) * 2));
      }
      const cov = {};
      for (const [name, f0, f1] of bands) {
        const y0 = Math.floor(H * f0), y1 = Math.floor(H * f1);
        let c = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * W;
          for (let x = 0; x < W; x++) if (mask[row + x] > 24) c++;
        }
        cov[name] = +((100 * c) / ((y1 - y0) * W)).toFixed(2);
      }
      samples.push({
        s,
        frame: ctx.frame,
        kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
        fovBucket: qBucket(),
        kept: Array.from(csm.kept),
        cov,
      });
      const id = c2d.createImageData(W, H);
      for (let j = 0, i = 0; j < W * H; j++, i += 4) {
        id.data[i] = id.data[i + 1] = id.data[i + 2] = mask[j];
        id.data[i + 3] = 255;
      }
      c2d.putImageData(id, 0, 0);
      maskURLs.push(cv.toDataURL('image/png'));
    }
    apRunning = false;
    await apPromise.catch(() => {});
    return { samples, maskURLs };
  },
  { SAMPLES, W, H },
);

if (res.error) {
  console.log('ERROR:', res.error);
  await browser.close();
  process.exit(1);
}
res.maskURLs.forEach((url, i) => {
  writeFileSync(`${OUT}/${String(i).padStart(2, '0')}-mask.png`, Buffer.from(url.split(',')[1], 'base64'));
});
writeFileSync(`${OUT}/data.json`, JSON.stringify(res.samples, null, 1));

console.log('  s  frame  kmh fovQ  kept            mountains farRoad   mid');
for (const s of res.samples) {
  console.log(
    `${String(s.s).padStart(3)} ${String(s.frame).padStart(6)} ${String(s.kmh).padStart(4)} ` +
    `${String(s.fovBucket).padStart(4)}  ${s.kept.join('/').padEnd(15)} ` +
    `${String(s.cov.mountains).padStart(8)} ${String(s.cov.farRoad).padStart(7)} ${String(s.cov.mid).padStart(6)}`,
  );
}
console.log(`\nWrote ${SAMPLES} masks to ${OUT}/ — flip through them; popping patches jump between adjacent masks.`);
await browser.close();
