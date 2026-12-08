#!/usr/bin/env node
/**
 * probeShadowAB — alternating A/B of the far-cascade shadow sampler.
 *
 * r1fps's sequential arms drifted 10–13 ms over its run, an order of magnitude
 * more than the effect under test, so this one alternates the arms round-robin
 * in ONE browser (A B A B A B …, even count per arm) using the `?csmbig=1`
 * escape hatch in CascadedShadows. Drift then lands on both arms equally and
 * the per-round pairs are directly comparable. Pixel ratio pinned to 1.
 *
 *   node tools/probeShadowAB.mjs [--rounds 4] [--seconds 6] [--circuit ashcombe-gp]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const ROUNDS = parseInt(arg('rounds', '4'), 10);
const SECONDS = parseInt(arg('seconds', '6'), 10);
const CIRCUIT = arg('circuit', 'ashcombe-gp');
const ORIGIN = 'http://127.0.0.1:5199';

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
const page = await ctx.newPage();
await page.addInitScript(() => {
  const t = setInterval(() => {
    const g = window.__game;
    if (g && g.renderer && !g.renderer.__pin) {
      g.renderer.__pin = 1;
      const o = g.renderer.setPixelRatio.bind(g.renderer);
      g.renderer.setPixelRatio = () => o(1);
      o(1);
      clearInterval(t);
    }
  }, 50);
});

const measure = async (full) => {
  await page.goto(`${ORIGIN}/?circuit=${CIRCUIT}${full ? '&csmbig=1' : ''}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 150000 });
  await page.waitForTimeout(8000);
  return page.evaluate((secs) => new Promise((res) => {
    let f = 0;
    const t0 = performance.now();
    const tick = () => {
      f++;
      if (performance.now() - t0 < secs * 1000) requestAnimationFrame(tick);
      else res((performance.now() - t0) / f);
    };
    requestAnimationFrame(tick);
  }), SECONDS);
};

const rows = [];
for (let r = 0; r < ROUNDS; r++) {
  const first = r % 2 === 0; // swap order each round so warmth alternates too
  const a = await measure(first ? false : true);
  const b = await measure(first ? true : false);
  const split = first ? a : b;
  const full = first ? b : a;
  rows.push({ split, full });
  console.log(`round ${r + 1}: split ${split.toFixed(2)} ms   full ${full.toFixed(2)} ms   delta ${(full - split).toFixed(2)} ms`);
}
const mean = (k) => rows.reduce((s, r) => s + r[k], 0) / rows.length;
console.log(`\nmean over ${ROUNDS} rounds: split ${mean('split').toFixed(2)} ms   full ${mean('full').toFixed(2)} ms   saved ${(mean('full') - mean('split')).toFixed(2)} ms`);
await browser.close();
