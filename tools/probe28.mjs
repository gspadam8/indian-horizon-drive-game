#!/usr/bin/env node
/**
 * Film-strip probe: WATCH the artifact instead of inferring it.
 *
 * probe27 proved the cast-shadow masks evolve smoothly and the distant road
 * carries almost no cast shadow — yet the user's screenshot shows dark blotchy
 * bands on the distant climb that "appear and disappear" while driving. So
 * crop the exact region (the climb + mountain, upper-centre of the frame,
 * where forward optic flow is near zero for seconds) EVERY FRAME while
 * driving toward it, and tile the crops into a contact sheet. A patch that
 * pops in/out is directly visible across adjacent tiles.
 *
 * Runs twice: stock, and with the CSM term forced to zero. If the popping
 * survives the second strip it is not a cast shadow (points at material
 * aliasing / AO / LOD instead).
 *
 * Usage: node tools/probe28.mjs   (dev server on :5199)
 * Writes shots/flicker/strip-<run>.png + strip-<run>-stats.json
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker';
mkdirSync(OUT, { recursive: true });

// Crop of the 1600x900 canvas: the distant climb + mountain.
const CROP = { x: 0.45, y: 0.04, w: 0.34, h: 0.40 };
const FRAMES = 240;     // consecutive frames captured
const EVERY = 8;        // tile every 8th frame on the sheet
const COLS = 8;

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

async function runOne(name, killCSM, killMorph = false) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  [page:${name}]`, m.text()); });
  await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
  await page.waitForFunction('window.__game.frame > 120', null, { timeout: 60000 });
  await page.evaluate('document.getElementById("ui").style.display = "none"');

  const res = await page.evaluate(
    async ({ CROP, FRAMES, EVERY, COLS, killCSM, killMorph }) => {
      const ctx = window.__game;
      const csm = ctx.env.csm;
      if (killCSM) csm.setIntensity = () => { csm.uniforms.csmIntensity.value = 0; };
      // Pre-fix hard LOD swaps.
      if (killMorph) ctx.terrain.morphEnabled = false;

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
          const p = ctx.physics.position;
          const spd = ctx.physics.telemetry.speedAbs;
          const proj = ctx.road.projectPoint(p.x, p.z);
          ctx.road.sampleAt(proj.s, smp);
          const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
          const latN = Math.abs(proj.lateral) / hw;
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
          if (latN > 1) target = Math.min(target, 18);
          ov.steer = steerSmooth;
          if (spd < target * 0.97) { ov.throttle = 1; ov.brake = 0; }
          else if (spd > target * 1.06) { ov.throttle = 0; ov.brake = 0.55; }
          else { ov.throttle = 0.35; ov.brake = 0; }
          await waitFrames(1);
        }
      };
      const apPromise = autopilot();
      // Start the capture at a fixed SPEED, not a fixed time: frame rate varies
      // run to run, and with it how far the fixed-step car gets per frame — two
      // legs captured at different speeds sample different road and are not
      // comparable.
      const t0 = ctx.time;
      while (ctx.physics.telemetry.speedAbs * 3.6 < 110 && ctx.time - t0 < 25) await waitFrames(1);

      const src = ctx.renderer.domElement;
      const sw = src.width, sh = src.height;
      const cx = Math.floor(sw * CROP.x), cy = Math.floor(sh * CROP.y);
      const cw = Math.floor(sw * CROP.w), ch = Math.floor(sh * CROP.h);
      const cv = document.createElement('canvas');
      cv.width = cw; cv.height = ch;
      const c2d = cv.getContext('2d', { willReadFrequently: true });

      const crops = [];
      const meta = [];
      await new Promise((done) => {
        const tick = () => {
          c2d.drawImage(src, cx, cy, cw, ch, 0, 0, cw, ch);
          crops.push(c2d.getImageData(0, 0, cw, ch));
          meta.push({
            frame: ctx.frame,
            kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
            // Canvas device size: a dynamic-resolution governor step mid-burst
            // rescales the whole frame and must not be read as a LOD pop.
            rw: src.width,
          });
          if (crops.length >= FRAMES) done();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      apRunning = false;
      await apPromise.catch(() => {});

      // Per-pixel temporal stats over the whole burst (luminance).
      const n = cw * ch;
      const lum = crops.map((im) => {
        const d = im.data;
        const L = new Float32Array(n);
        for (let i = 0, j = 0; j < n; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
        return L;
      });
      let flipSum = 0;
      let bigPairMax = 0;
      const pairMeans = [];
      const pairBig = [];
      for (let t = 1; t < lum.length; t++) {
        let s = 0, big = 0;
        for (let j = 0; j < n; j++) {
          const d = Math.abs(lum[t][j] - lum[t - 1][j]);
          s += d;
          if (d > 18) big++;
        }
        pairMeans.push(+(s / n).toFixed(3));
        const pct = +((100 * big) / n).toFixed(2);
        // A governor resize rescales the whole frame; not a LOD event.
        if (meta[t].rw === meta[t - 1].rw) bigPairMax = Math.max(bigPairMax, pct);
        pairBig.push(pct);
      }
      for (let t = 2; t < lum.length; t++) {
        for (let j = 0; j < n; j++) {
          const d1 = lum[t - 1][j] - lum[t - 2][j], d2 = lum[t][j] - lum[t - 1][j];
          if (d1 * d2 < 0 && Math.abs(d1) > 12 && Math.abs(d2) > 12) flipSum++;
        }
      }

      // Contact sheet.
      const tiles = [];
      for (let t = 0; t < FRAMES; t += EVERY) tiles.push(t);
      const rows = Math.ceil(tiles.length / COLS);
      const sheet = document.createElement('canvas');
      sheet.width = COLS * cw;
      sheet.height = rows * ch;
      const s2d = sheet.getContext('2d');
      s2d.fillStyle = '#222';
      s2d.fillRect(0, 0, sheet.width, sheet.height);
      tiles.forEach((t, i) => {
        c2d.putImageData(crops[t], 0, 0);
        s2d.drawImage(cv, (i % COLS) * cw, Math.floor(i / COLS) * ch);
      });
      const resizes = [];
      for (let t = 1; t < meta.length; t++) if (meta[t].rw !== meta[t - 1].rw) resizes.push(t);
      return {
        sheet: sheet.toDataURL('image/png'),
        stats: {
          crop: { cx, cy, cw, ch },
          flipPerPixel: +(flipSum / n / (lum.length - 2)).toFixed(4),
          pairMeanAvg: +(pairMeans.reduce((a, b) => a + b, 0) / pairMeans.length).toFixed(3),
          bigPairMax,
          resizes,
          pairBig,
          kmh: [meta[0].kmh, meta[meta.length - 1].kmh],
          frames: [meta[0].frame, meta[meta.length - 1].frame],
        },
      };
    },
    { CROP, FRAMES, EVERY, COLS, killCSM, killMorph },
  );
  await page.close();
  writeFileSync(`${OUT}/strip-${name}.png`, Buffer.from(res.sheet.split(',')[1], 'base64'));
  writeFileSync(`${OUT}/strip-${name}-stats.json`, JSON.stringify(res.stats, null, 1));
  console.log(name, JSON.stringify(res.stats));
}

await runOne('morph-on', false, false);
await runOne('morph-off', false, true);
await browser.close();
console.log('morph-off replays the pre-fix hard LOD swaps; pairs at `resizes` indices are governor resolution steps, not LOD events.');
