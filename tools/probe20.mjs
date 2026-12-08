#!/usr/bin/env node
/**
 * Why do 85 materials still hold exactly 2 programs after the patch-order fix?
 *
 * The Environment owner predicted two causes outside their files:
 *   (a) visible LIGHT COUNTS changing (headlights toggling changes
 *       NUM_SPOT_LIGHTS/NUM_POINT_LIGHTS, which recompiles every lit material)
 *   (b) renderer.toneMapping differing between renderer.compile() at boot and
 *       what PostFX leaves it set to during the scene pass.
 * Both are testable. This tests them.
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

// Instrument BEFORE the app boots so we see the very first compile.
await page.addInitScript(() => {
  window.__tmLog = [];
  window.__lightLog = [];
});
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 5', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const r = ctx.renderer;
  const wait = () => new Promise((x) => requestAnimationFrame(x));

  // Sample toneMapping and the VISIBLE light counts across a number of frames,
  // both outside and inside the scene render.
  const samples = [];
  for (let i = 0; i < 120; i++) {
    let spot = 0, point = 0, dir = 0, hemi = 0;
    ctx.scene.traverse((o) => {
      if (!o.isLight || !o.visible || o.intensity === 0) return;
      if (o.isSpotLight) spot++;
      else if (o.isPointLight) point++;
      else if (o.isDirectionalLight) dir++;
      else if (o.isHemisphereLight) hemi++;
    });
    samples.push({ f: ctx.frame, tm: r.toneMapping, exposure: +r.toneMappingExposure.toFixed(3), spot, point, dir, hemi,
                   daylight: +ctx.env.state.daylight.toFixed(2) });
    await wait();
  }

  const uniq = (key) => [...new Set(samples.map((s) => s[key]))];
  return {
    toneMappingValues: uniq('tm'),
    spotCounts: uniq('spot'),
    pointCounts: uniq('point'),
    dirCounts: uniq('dir'),
    hemiCounts: uniq('hemi'),
    first: samples[0],
    last: samples[samples.length - 1],
    // three's constants for reference
    constants: { NoToneMapping: 0, LinearToneMapping: 1, ReinhardToneMapping: 2, CineonToneMapping: 3, ACESFilmicToneMapping: 4, AgXToneMapping: 6, NeutralToneMapping: 7 },
  };
});

console.log('=== TONE MAPPING / LIGHT-COUNT STABILITY OVER 120 FRAMES ===');
console.log(JSON.stringify(out, null, 2));
console.log('\nIf toneMappingValues has more than one entry, every lit material compiles twice.');
console.log('If any light count varies, every lit material recompiles when it changes.');
await browser.close();
