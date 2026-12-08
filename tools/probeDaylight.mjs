import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'] });
const p = await b.newPage({ viewport: { width: 640, height: 360 } });
await p.goto('http://127.0.0.1:5199/?circuit=ashcombe-gp', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game && !!window.__game.road', null, { timeout: 150000 });
await p.waitForFunction('window.__game.frame > 60', null, { timeout: 120000 });
const out = await p.evaluate(async () => {
  const g = window.__game;
  const wait = (n) => new Promise((r) => { let k = 0; const t = () => (++k >= n ? r() : requestAnimationFrame(t)); requestAnimationFrame(t); });
  const res = {};
  for (const h of [12, 16.8, 17.6, 18.2, 19.0, 20.0]) {
    g.env.setTimeOfDay(h);
    await wait(10);
    res[h] = +g.env.state.daylight.toFixed(3);
  }
  return res;
});
console.log(JSON.stringify(out));
await b.close();
