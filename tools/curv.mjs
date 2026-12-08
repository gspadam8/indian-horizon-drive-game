import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const p = await b.newPage({ viewport: { width: 640, height: 360 } });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });
const out = await p.evaluate(() => {
  const ctx = window.__game;
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  const rows = [];
  for (let s = 1500; s <= 2600; s += 50) {
    ctx.road.sampleAt(s, smp);
    const k = Math.abs(smp.curvature);
    rows.push({ s, k: +smp.curvature.toFixed(5), R: k > 1e-6 ? Math.round(1/k) : null,
                vC: k > 1e-6 ? Math.round(Math.sqrt(8/k)*3.6) : null, hw: +smp.halfWidth.toFixed(2) });
  }
  return { rows, len: Math.round(ctx.road.length) };
});
console.log('road length', out.len);
console.log('s\tcurv\tR(m)\tvCorner(km/h)\thw');
for (const r of out.rows) console.log(`${r.s}\t${r.k}\t${r.R ?? '-'}\t${r.vC ?? '-'}\t${r.hw}`);
await b.close();
