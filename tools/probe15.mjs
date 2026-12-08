#!/usr/bin/env node
/**
 * "Yo-yo" test: does the camera-to-car distance oscillate at steady throttle?
 *
 * The user reports the car appearing to pull away and come back over a few
 * seconds while driving normally. If the CAR's speed is steady but the BOOM
 * length cycles, that is an underdamped camera spring, not vehicle behaviour.
 *
 * Samples every frame and reports, separately for the boom and for the car's
 * actual speed: mean, peak-to-peak, oscillation period and amplitude. Also
 * reports the car's on-screen height, since that is what the user actually sees.
 */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const runs = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const V = ctx.physics.position.constructor;
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };

  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  ctx.cameraRig.mode = 0;

  const out = [];
  // Two conditions: flat-out acceleration, and a steady cruise (throttle trimmed
  // to hold speed). The user says "if I just keep accelerating", so the first is
  // the reported case; the second isolates whether it needs acceleration at all.
  for (const cond of ['accelerating', 'steady-cruise']) {
    ctx.road.sampleAt(1500, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    ov.throttle = 1; ov.brake = 0; ov.steer = 0;
    for (let i = 0; i < 300; i++) await wait();            // reach speed

    const samples = [];
    const t0 = ctx.time;
    while (ctx.time - t0 < 9) {
      if (cond === 'steady-cruise') {
        // Trim throttle to hold ~200 km/h so the CAR is definitely not surging.
        const spd = ctx.physics.telemetry.speedAbs;
        ov.throttle = spd < 55.5 ? 1 : 0;
        ov.brake = spd > 56.5 ? 0.25 : 0;
      }
      const p = ctx.physics.position;
      const cam = ctx.camera;
      const fwd = new V(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
      const rel = cam.position.clone().sub(p);
      // Car's apparent height on screen: project two points on its vertical axis.
      const a = p.clone().project(cam);
      const b = p.clone().add(new V(0, 1.24, 0)).project(cam);
      samples.push({
        t: ctx.time - t0,
        boom: rel.length(),
        behind: -rel.dot(fwd),
        above: cam.position.y - p.y,
        kmh: ctx.physics.telemetry.speedAbs * 3.6,
        fov: cam.fov,
        screenH: Math.abs(b.y - a.y),
      });
      await wait();
    }

    const stat = (key) => {
      const v = samples.map((s) => s[key]);
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      const min = Math.min(...v), max = Math.max(...v);
      // Count mean-crossings to estimate the oscillation frequency.
      let cross = 0;
      for (let i = 1; i < v.length; i++) if ((v[i - 1] - mean) * (v[i] - mean) < 0) cross++;
      const span = samples[samples.length - 1].t - samples[0].t;
      const freq = cross / 2 / span;
      return { mean: +mean.toFixed(2), min: +min.toFixed(2), max: +max.toFixed(2),
               p2p: +(max - min).toFixed(2), hz: +freq.toFixed(2),
               periodS: freq > 0.02 ? +(1 / freq).toFixed(1) : null };
    };
    out.push({ cond, n: samples.length, boom: stat('boom'), behind: stat('behind'),
               above: stat('above'), kmh: stat('kmh'), fov: stat('fov'), screenH: stat('screenH') });
  }
  return out;
});

for (const r of runs) {
  console.log(`\n=== ${r.cond.toUpperCase()}  (${r.n} frames over 9 s) ===`);
  console.log('quantity      mean     min     max    peak-to-peak   osc Hz   period');
  for (const k of ['kmh', 'boom', 'behind', 'above', 'fov', 'screenH']) {
    const s = r[k];
    console.log(
      `  ${k.padEnd(10)} ${String(s.mean).padStart(7)} ${String(s.min).padStart(7)} ` +
      `${String(s.max).padStart(7)} ${String(s.p2p).padStart(14)} ${String(s.hz).padStart(8)} ` +
      `${s.periodS ? s.periodS + ' s' : '-'}`,
    );
  }
  const carSteady = r.kmh.p2p < 12;
  const boomSwings = r.boom.p2p > 0.8;
  console.log(
    carSteady && boomSwings
      ? `  >>> CAMERA OSCILLATION: speed varies only ${r.kmh.p2p} km/h but the boom swings ${r.boom.p2p} m`
      : boomSwings
        ? `  >>> boom swings ${r.boom.p2p} m, but speed also varies ${r.kmh.p2p} km/h — partly real`
        : '  >>> boom is stable',
  );
  console.log(`  apparent car height on screen varies ${(r.screenH.p2p / r.screenH.mean * 100).toFixed(0)}% of its mean`);
}
await browser.close();
