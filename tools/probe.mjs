#!/usr/bin/env node
/** Straight-line acceleration + surface probe. Diagnoses "why won't the car go". */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().slice(0, 200)); });
page.on('pageerror', (e) => errs.push(String(e.message).slice(0, 200)));

await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 90000, polling: 200 });
await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };

  // Reset onto the road at s=0 facing along the tangent.
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(0, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));

  const wait = (n) => new Promise((r) => { let i = 0; const f = () => (++i >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
  await wait(5);

  const samples = [];
  const t0 = ctx.time;
  while (ctx.time - t0 < 14) {
    const t = ctx.physics.telemetry;
    const p = ctx.physics.position;
    const pr = ctx.road.projectPoint(p.x, p.z);
    if (samples.length === 0 || ctx.time - t0 - samples[samples.length - 1].t > 1) {
      samples.push({
        t: +(ctx.time - t0).toFixed(1),
        kmh: Math.round(t.speedAbs * 3.6),
        rpm: Math.round(t.rpm),
        gear: t.gear,
        trq: Math.round(t.engineTorque),
        thr: +t.throttle.toFixed(2),
        lat: +pr.lateral.toFixed(1),
        onRoad: ctx.road.isOnRoad(p.x, p.z),
        surf: t.wheels.map((w) => w.surface).join(''),
        grounded: t.wheels.map((w) => (w.grounded ? 1 : 0)).join(''),
        slipR: t.wheels.map((w) => w.slipRatio.toFixed(1)).join('/'),
        load: t.wheels.map((w) => Math.round(w.load)).join('/'),
        y: +p.y.toFixed(2),
      });
    }
    await wait(1);
  }
  return { samples, extent: ctx.terrain.extent, roadLen: Math.round(ctx.road.length) };
});

console.log('road length', out.roadLen, 'm | terrain extent', out.extent);
console.log('t\tkmh\trpm\tgear\ttrq\tlat\tonRoad\tsurf\tgnd\tslipRatio\t\tload');
for (const s of out.samples) {
  console.log(`${s.t}\t${s.kmh}\t${s.rpm}\t${s.gear}\t${s.trq}\t${s.lat}\t${s.onRoad}\t${s.surf}\t${s.grounded}\t${s.slipR}\t${s.load}`);
}
if (errs.length) console.log('\nERRORS:', errs.slice(0, 5).join('\n'));
await browser.close();
