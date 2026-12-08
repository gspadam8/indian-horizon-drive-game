#!/usr/bin/env node
/**
 * Terrain-only real-drive LOD pop meter — the fair test.
 *
 * probe29's fixed-render-camera / advancing-LOD-camera scheme cannot judge the
 * geomorph: the terrain between the two cameras coarsens in full view, a state
 * impossible in reality where the morph camera IS the render camera. So: hide
 * every non-terrain mesh, autopilot a long stretch, and diff EVERY consecutive
 * rendered frame. Optic flow from driving is present in both legs equally;
 * hard swaps are single-frame impulses on top of it, the morph's creep is a
 * raised floor. Governor resolution steps are recorded and excluded.
 *
 *   node tools/probe30.mjs           (dev server on :5199)
 *
 * Runs morph-on then morph-off (fresh page each), prints series stats and pop
 * counts, writes worst-pair diffs to shots/flicker/drivepop-<leg>-*.png
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker';
mkdirSync(OUT, { recursive: true });

const FRAMES = 900;
const W = 640, H = 360;

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

async function runOne(name, killMorph) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  [page:${name}]`, m.text()); });
  await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
  await page.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
  await page.evaluate('document.getElementById("ui").style.display = "none"');

  const res = await page.evaluate(
    async ({ FRAMES, W, H, killMorph }) => {
      const ctx = window.__game;
      const terrain = ctx.terrain;
      if (killMorph) terrain.morphEnabled = false;

      // Terrain only. Props/scatter/traffic keep updating invisibly; physics
      // and the camera rig are unaffected by visibility.
      ctx.scene.traverse((o) => {
        if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite)) return;
        if (o.name === 'terrainTile') return;
        o.visible = false;
        o.userData.__probeHidden = true;
      });
      // Props re-show their own meshes each frame? If anything reappears it does
      // so in both legs equally; the metric survives it.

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
      const t0 = ctx.time;
      while (ctx.time - t0 < 3) await waitFrames(1);

      const cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      const c2d = cv.getContext('2d', { willReadFrequently: true });
      const src = ctx.renderer.domElement;
      const grab = () => {
        c2d.drawImage(src, 0, 0, W, H);
        const d = c2d.getImageData(0, 0, W, H).data;
        const L = new Float32Array(W * H);
        for (let i = 0, j = 0; j < W * H; i += 4, j++) L[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
        return L;
      };

      const n = W * H;
      const series = [];
      const meta = [];
      const worst = [];  // top 3 {v, idx, diff}
      let prev = null;
      let prevRW = src.width;
      await new Promise((done) => {
        const tick = () => {
          const cur = grab();
          const rw = src.width;
          if (prev) {
            // Horizon band only (top 45%): per-frame optic flow is subpixel
            // there, so a whole-face reshade stands out. Pixels near-black in
            // either frame are silhouette/sky flips (the sky is hidden), i.e.
            // parallax edge noise, not shading change — skip them.
            let big = 0, cnt = 0;
            const yLim = Math.floor(H * 0.45) * W;
            for (let j = 0; j < yLim; j++) {
              const a = prev[j], b = cur[j];
              if (a < 20 || b < 20) continue;
              cnt++;
              if (Math.abs(b - a) > 15) big++;
            }
            const pct = cnt > 500 ? +((100 * big) / cnt).toFixed(3) : 0;
            series.push(pct);
            meta.push({ frame: ctx.frame, kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6), resize: rw !== prevRW });
            if (rw === prevRW && (worst.length < 3 || pct > worst[worst.length - 1].v)) {
              const diff = new Uint8Array(n);
              for (let j = 0; j < n; j++) diff[j] = Math.min(255, Math.abs(cur[j] - prev[j]) * 5);
              worst.push({ v: pct, idx: series.length - 1, diff });
              worst.sort((a, b) => b.v - a.v);
              if (worst.length > 3) worst.pop();
            }
          }
          prev = cur;
          prevRW = rw;
          if (series.length >= FRAMES) done();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      apRunning = false;
      await apPromise.catch(() => {});

      const urls = worst.map((w) => {
        const id = c2d.createImageData(W, H);
        for (let j = 0, i = 0; j < n; j++, i += 4) {
          id.data[i] = w.diff[j]; id.data[i + 1] = 0; id.data[i + 2] = 0; id.data[i + 3] = 255;
        }
        c2d.putImageData(id, 0, 0);
        return { v: w.v, idx: w.idx, url: cv.toDataURL('image/png') };
      });
      return { series, meta, urls };
    },
    { FRAMES, W, H, killMorph },
  );
  await page.close();

  const clean = res.series.filter((_, i) => !res.meta[i].resize);
  const sorted = [...clean].sort((a, b) => a - b);
  const mean = clean.reduce((s, v) => s + v, 0) / clean.length;
  const p50 = sorted[Math.floor(clean.length * 0.5)];
  const p95 = sorted[Math.floor(clean.length * 0.95)];
  const max = sorted[clean.length - 1];
  // A pop: a frame that jumps ≥3x over the local median floor and ≥1.5% abs.
  let pops = 0;
  for (let i = 2; i < clean.length - 2; i++) {
    const local = (clean[i - 2] + clean[i - 1] + clean[i + 1] + clean[i + 2]) / 4;
    if (clean[i] > Math.max(1.5, local * 3)) pops++;
  }
  const kmh = [res.meta[0].kmh, res.meta[res.meta.length - 1].kmh];
  console.log(name, JSON.stringify({ mean: +mean.toFixed(3), p50, p95, max, pops, kmh, resizes: res.meta.filter((m) => m.resize).length }));
  res.urls.forEach((u, i) => {
    writeFileSync(`${OUT}/drivepop-${name}-worst${i}-f${u.idx}.png`, Buffer.from(u.url.split(',')[1], 'base64'));
  });
  writeFileSync(`${OUT}/drivepop-${name}.json`, JSON.stringify(res.series));
  return { series: res.series, meta: res.meta };
}

await runOne('morph-on', false);
await runOne('morph-off', true);
await browser.close();
