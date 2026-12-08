#!/usr/bin/env node
/**
 * Shadow-flicker reproducer + A/B isolator.
 *
 * User report: shadow patches on the road and on the mountains appear and
 * disappear while driving. Every candidate cause lives in CascadedShadows and
 * has a cheap runtime switch, so this probe drives the same stretch of road
 * four times and measures temporal flicker in the FAR FIELD (upper part of the
 * frame, where forward optic flow is well under a pixel per frame, so any
 * large frame-to-frame luminance change is a real pop, not motion):
 *
 *   stock        — as shipped
 *   cull-off     — csm.cullCasters = false      (per-cascade caster culling)
 *   stagger-off  — csm.intervals all = 1        (30/20/15 Hz cascade refits)
 *   shadows-off  — csmIntensity forced 0        (floor: no CSM at all)
 *
 * If the flicker metric collapses under one toggle, that subsystem owns it.
 * Also logged per frame: camera fov (the rig breathes it with speed, and each
 * 0.02 tanHalf quantisation crossing refits ALL cascades at once + resets
 * warmup), and the per-cascade kept/rejected caster counts.
 *
 * Frames are read back with drawImage(canvas) inside a rAF callback that runs
 * in the same task as the game's render — preserveDrawingBuffer is false, but
 * the buffer only clears on composite, i.e. after the task ends.
 *
 * Usage: node tools/probe26.mjs   (dev server must be on :5199)
 * Writes shots/flicker/<run>/ + shots/flicker/summary.json
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker';
mkdirSync(OUT, { recursive: true });

const CAPTURE_FRAMES = 240;
const W = 480, H = 270;
// Far-field ROI rows (fractions of H): below the top HUD strip, above the
// car/near-road. In the user's screenshot the artefacts live exactly here.
const ROI_Y0 = 0.10, ROI_Y1 = 0.55;

const RUNS = [
  { name: 'stock', toggle: 'none' },
  { name: 'cull-off', toggle: 'cull' },
  { name: 'stagger-off', toggle: 'stagger' },
  { name: 'shadows-off', toggle: 'intensity' },
];

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

async function runOne(cfg) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`  [page:${cfg.name}]`, m.text());
  });
  await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
  await page.waitForFunction('window.__game.frame > 120', null, { timeout: 60000 });
  await page.evaluate('document.getElementById("ui").style.display = "none"');

  const res = await page.evaluate(
    async ({ toggle, CAPTURE_FRAMES, W, H, ROI_Y0, ROI_Y1 }) => {
      const ctx = window.__game;
      const csm = ctx.env.csm;
      if (!csm) return { error: 'ctx.env.csm not reachable' };

      // ── the A/B toggle ──
      if (toggle === 'cull') csm.cullCasters = false;
      if (toggle === 'stagger') for (let i = 0; i < csm.intervals.length; i++) csm.intervals[i] = 1;
      if (toggle === 'intensity') csm.setIntensity = () => { csm.uniforms.csmIntensity.value = 0; };

      // ── deterministic input override + spline autopilot (from capture.mjs) ──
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

      // Same start as the user's screenshot: just past the line, long straight.
      ctx.road.sampleAt(30, smp);
      ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
      await waitFrames(10);

      let apRunning = true;
      const autopilot = async () => {
        const A_LAT = 5.0, A_BRAKE = 7.0, WHEELBASE = 2.75, kmh = 170;
        const fwd = v3(); const aim = v3();
        let steerSmooth = 0;
        while (apRunning) {
          const p = ctx.physics.position;
          const spd = ctx.physics.telemetry.speedAbs;
          const proj = ctx.road.projectPoint(p.x, p.z);
          ctx.road.sampleAt(proj.s, smp);
          const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
          const latN = Math.abs(proj.lateral) / hw;
          const offRoad = latN > 1;
          const off = Math.min(1, latN);
          const look = (7 + spd * 0.72) * (1 - off * 0.55);
          ctx.road.sampleAt(proj.s + look, smp);
          aim.copy(smp.position);
          const kAim = smp.curvature;
          fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
          const rgtX = -fwd.z, rgtZ = fwd.x;
          const dx = aim.x - p.x, dz = aim.z - p.z;
          const len = Math.hypot(dx, dz) || 1;
          const alongRight = (dx / len) * rgtX + (dz / len) * rgtZ;
          const alongFwd = (dx / len) * fwd.x + (dz / len) * fwd.z;
          const err = Math.atan2(alongRight, alongFwd);
          const steerScale = Math.max(0.12, 0.60 - spd * 0.0042);
          const ffwd = Math.max(-0.6, Math.min(0.6, (WHEELBASE * kAim) / steerScale));
          const gain = 2.4 + Math.min(1.5, latN) * 2.4;
          const raw = Math.max(-1, Math.min(1, ffwd + err * gain));
          steerSmooth += (raw - steerSmooth) * 0.45;
          let target = kmh / 3.6;
          for (let d = 8; d < 260; d += 10) {
            ctx.road.sampleAt(proj.s + d, smp);
            const k = Math.abs(smp.curvature);
            if (k > 1e-5) {
              const vCorner = Math.sqrt(A_LAT / k);
              target = Math.min(target, Math.sqrt(vCorner * vCorner + 2 * A_BRAKE * d));
            }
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

      // Get up to speed before measuring.
      const t0 = ctx.time;
      while (ctx.time - t0 < 4) await waitFrames(1);
      const speedAtStart = ctx.physics.telemetry.speedAbs * 3.6;

      // ── per-frame capture ──
      const cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      const c2d = cv.getContext('2d', { willReadFrequently: true });
      const src = ctx.renderer.domElement;
      const frames = [];      // Uint8Array luminance, W*H
      const meta = [];
      await new Promise((done) => {
        const tick = () => {
          c2d.drawImage(src, 0, 0, W, H);
          const img = c2d.getImageData(0, 0, W, H).data;
          const lum = new Uint8Array(W * H);
          for (let i = 0, j = 0; j < W * H; i += 4, j++) {
            lum[j] = (img[i] * 77 + img[i + 1] * 150 + img[i + 2] * 29) >> 8;
          }
          frames.push(lum);
          meta.push({
            frame: ctx.frame,
            fov: +ctx.camera.fov.toFixed(3),
            kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
            kept: Array.from(csm.kept),
            rejected: Array.from(csm.rejected),
          });
          if (frames.length >= CAPTURE_FRAMES) done();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      apRunning = false;
      await apPromise.catch(() => {});

      // Sanity: frames must not be blank.
      let nonzero = 0;
      for (let j = 0; j < W * H; j += 97) if (frames[0][j] > 4) nonzero++;
      if (nonzero < 50) return { error: 'captured frames look blank — drawImage readback failed' };

      // ── metrics over the far-field ROI ──
      const y0 = Math.floor(H * ROI_Y0), y1 = Math.floor(H * ROI_Y1);
      const roiN = (y1 - y0) * W;
      const perPair = [];
      for (let t = 1; t < frames.length; t++) {
        const a = frames[t - 1], b = frames[t];
        let sum = 0, big = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * W;
          for (let x = 0; x < W; x++) {
            const d = Math.abs(b[row + x] - a[row + x]);
            sum += d;
            if (d > 18) big++;
          }
        }
        perPair.push({ meanAbs: +(sum / roiN).toFixed(3), bigPct: +((100 * big) / roiN).toFixed(3) });
      }
      // Per-pixel flip count: sign reversals of large deltas = true flicker.
      const flips = new Uint16Array(W * H);
      for (let t = 2; t < frames.length; t++) {
        const a = frames[t - 2], b = frames[t - 1], c = frames[t];
        for (let y = y0; y < y1; y++) {
          const row = y * W;
          for (let x = 0; x < W; x++) {
            const i = row + x;
            const d1 = b[i] - a[i], d2 = c[i] - b[i];
            if (d1 * d2 < 0 && Math.abs(d1) > 12 && Math.abs(d2) > 12) flips[i]++;
          }
        }
      }
      let flipSum = 0, flipPix = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * W;
        for (let x = 0; x < W; x++) {
          const f = flips[row + x];
          flipSum += f;
          if (f >= 3) flipPix++;
        }
      }

      // Evidence images: worst pair + flip heat map, as data URLs.
      let worst = 1, worstV = -1;
      for (let t = 0; t < perPair.length; t++) {
        if (perPair[t].bigPct > worstV) { worstV = perPair[t].bigPct; worst = t + 1; }
      }
      const toURL = (fill) => {
        const id = c2d.createImageData(W, H);
        fill(id.data);
        c2d.putImageData(id, 0, 0);
        return cv.toDataURL('image/png');
      };
      const grey = (lum) => (d) => {
        for (let j = 0, i = 0; j < W * H; j++, i += 4) {
          d[i] = d[i + 1] = d[i + 2] = lum[j]; d[i + 3] = 255;
        }
      };
      const urls = {
        [`worst-pair-a-f${meta[worst - 1].frame}`]: toURL(grey(frames[worst - 1])),
        [`worst-pair-b-f${meta[worst].frame}`]: toURL(grey(frames[worst])),
        'worst-pair-diff': toURL((d) => {
          const a = frames[worst - 1], b = frames[worst];
          for (let j = 0, i = 0; j < W * H; j++, i += 4) {
            const df = Math.min(255, Math.abs(b[j] - a[j]) * 4);
            d[i] = df; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 255;
          }
        }),
        'flip-heatmap': toURL((d) => {
          for (let j = 0, i = 0; j < W * H; j++, i += 4) {
            const f = Math.min(255, flips[j] * 28);
            d[i] = f; d[i + 1] = f > 128 ? 255 - f : f; d[i + 2] = 0; d[i + 3] = 255;
          }
        }),
      };

      const speedAtEnd = ctx.physics.telemetry.speedAbs * 3.6;
      return {
        speedAtStart: Math.round(speedAtStart),
        speedAtEnd: Math.round(speedAtEnd),
        meta, perPair,
        flipMean: +(flipSum / roiN).toFixed(3),
        flipPixPct: +((100 * flipPix) / roiN).toFixed(2),
        urls,
      };
    },
    { toggle: cfg.toggle, CAPTURE_FRAMES, W, H, ROI_Y0, ROI_Y1 },
  );
  await page.close();
  return res;
}

const summary = {};
for (const cfg of RUNS) {
  process.stdout.write(`=== ${cfg.name} === `);
  const r = await runOne(cfg);
  if (r.error) { console.log('ERROR:', r.error); continue; }
  const dir = `${OUT}/${cfg.name}`;
  mkdirSync(dir, { recursive: true });
  for (const [k, url] of Object.entries(r.urls)) {
    writeFileSync(`${dir}/${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
  }
  const { urls, ...rest } = r;
  writeFileSync(`${dir}/data.json`, JSON.stringify(rest, null, 1));

  const mm = r.perPair.map((p) => p.meanAbs);
  const bb = r.perPair.map((p) => p.bigPct);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const p95 = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)];
  // Spike alignment with the cascade stagger (frame mod 2/3/4 == 0 refits c1/c2/c3).
  const byMod = (m) => {
    const g = [[], [], [], []];
    r.perPair.forEach((p, i) => g[r.meta[i + 1].frame % m === 0 ? 0 : 1].push(p.bigPct));
    return `${mean(g[0]).toFixed(2)} vs ${mean(g[1]).toFixed(2)}`;
  };
  // FOV quantisation crossings during the capture.
  let fovCross = 0;
  const q = (fov) => Math.round(Math.tan((fov * Math.PI) / 360) / 0.02) * 0.02;
  for (let i = 1; i < r.meta.length; i++) if (q(r.meta[i].fov) !== q(r.meta[i - 1].fov)) fovCross++;

  summary[cfg.name] = {
    speed: `${r.speedAtStart}→${r.speedAtEnd} km/h`,
    meanAbs: +mean(mm).toFixed(3),
    bigPctMean: +mean(bb).toFixed(3),
    bigPctP95: +p95(bb).toFixed(3),
    flipMean: r.flipMean,
    flipPixPct: r.flipPixPct,
    fovCrossings: fovCross,
    'bigPct refit(c1) vs not': byMod(2),
    'bigPct refit(c3) vs not': byMod(4),
  };
  console.log(JSON.stringify(summary[cfg.name]));
}

writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
console.log(`\nWrote ${OUT}/summary.json`);
console.log('Read it as: if bigPct/flip collapse under a toggle, that subsystem owns the flicker.');
await browser.close();
