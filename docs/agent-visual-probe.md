# Minimal visual verification probe — current contributor procedure

Use this procedure when several contributors share the development server and an
integrator has reserved the full capture/probe suite. Verify your own pixels with
a minimal headless probe; do not run `capture.mjs` or `tools/probe*.mjs` against
that shared server. Write the temporary probe outside `tools/`, run it, inspect
the PNG with the available image viewer, and leave repository files untouched.
Launch Chromium once per probe process; later launches in the same process may
fall back to software rendering. The repository's development script currently
serves `127.0.0.1:5199`; `package.json` is authoritative if that changes.

Pattern (adapt freely — station, camera, time of day):

```js
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('console', m => { if (m.type() === 'error') console.log('[page]', m.text()); });
await page.goto('http://127.0.0.1:5199/?circuit=monte-carlo', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game && window.__game.frame > 40', null, { timeout: 120000, polling: 250 });
await page.evaluate(async () => {
  const g = window.__game;
  g.env.setTimeOfDay(10.5); g.env.setWeather(0.35, 0);      // pick your light
  const V = g.physics.position.constructor;
  const smp = { position: new V(), tangent: new V(), right: new V(),
                halfWidth: 4, banking: 0, curvature: 0, distance: 0 };
  g.road.sampleAt(2960, smp);                                // pick your station
  g.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  g.cameraRig.mode = 5;                                      // orbit; 2 = cockpit
  g.cameraRig.orbitParams = { distance: 5.4, height: 0.6, azimuth: 1.1, pitch: 0.02 };
  await new Promise(r => setTimeout(r, 2500));               // let exposure settle
});
await new Promise(r => setTimeout(r, 1500));
await page.screenshot({ path: process.env.OUT || '/tmp/probe.png' });
await browser.close();
```

Run it from the repository root (`node <path-to-your-probe>.mjs`) so Playwright
resolves. The race controller may re-seat the car during countdown; wait until
`g.race.state.phase` has advanced before applying a diagnostic reset. Save the
screenshot outside the repository and inspect it. A report's “fixed” claim must
describe pixels actually observed, not only code that appears correct.
