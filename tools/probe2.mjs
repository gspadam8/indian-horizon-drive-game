#!/usr/bin/env node
/** Per-frame settle test: park the car on the road with no input and watch the suspension. */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 90000, polling: 200 });
await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const inp = ctx.input;
  const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };

  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(0, smp);
  const groundY = smp.position.y;
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));

  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const rows = [];
  // Terrain height directly under the spawn, for reference.
  const th = ctx.terrain.sampleHeight(smp.position.x, smp.position.z);

  for (let i = 0; i < 100; i++) {
    const t = ctx.physics.telemetry;
    const p = ctx.physics.position;
    rows.push({
      f: i,
      y: +p.y.toFixed(3),
      comp: t.wheels.map((w) => w.compression.toFixed(2)).join('/'),
      gnd: t.wheels.map((w) => (w.grounded ? 1 : 0)).join(''),
      load: t.wheels.map((w) => Math.round(w.load)).join('/'),
      air: t.airborne ? 1 : 0,
      spd: +t.speedAbs.toFixed(2),
    });
    await wait();
  }
  return { rows, groundY: +groundY.toFixed(3), terrainY: +th.toFixed(3) };
});

console.log(`road surface Y at spawn = ${out.groundY}   terrain Y = ${out.terrainY}   (delta ${(out.groundY - out.terrainY).toFixed(3)})`);
console.log('frame\tcarY\tcompression\t\tgnd\tloads\t\t\tair\tspeed');
for (const r of out.rows.filter((_, i) => i % 4 === 0)) {
  console.log(`${r.f}\t${r.y}\t${r.comp}\t${r.gnd}\t${r.load}\t${r.air}\t${r.spd}`);
}
const ys = out.rows.map((r) => r.y);
console.log(`\ncarY min=${Math.min(...ys).toFixed(3)} max=${Math.max(...ys).toFixed(3)} peak-to-peak=${(Math.max(...ys) - Math.min(...ys)).toFixed(3)} m`);
console.log(`airborne frames: ${out.rows.filter((r) => r.air).length}/100, fully-ungrounded frames: ${out.rows.filter((r) => r.gnd === '0000').length}/100`);
await browser.close();
