#!/usr/bin/env node
/**
 * probe78 — is `EXT_disjoint_timer_query_webgl2` usable in this headless
 * Chromium/ANGLE-Metal, and what tier/backing store does the game boot at?
 *
 * Everything downstream (per-pass GPU attribution) depends on the answer, and
 * guessing it costs a whole misdiagnosis. See HANDOFF §6.3.
 */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu-rasterization',
         '--disable-features=CalculateNativeWinOcclusion', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 300)));
await page.goto('http://127.0.0.1:5199/?menu=0', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

const out = await page.evaluate(() => {
  const ctx = window.__game;
  const gl = ctx.renderer.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const dbs = ctx.renderer.getDrawingBufferSize(new (Object.getPrototypeOf(ctx.camera.position).constructor)());
  const passes = ctx.postFX && ctx.postFX.composer
    ? ctx.postFX.composer.passes.map((p, i) => ({
        i, name: p.name, enabled: p.enabled, toScreen: p.renderToScreen,
        effects: p.effects ? p.effects.map((e) => e.name) : null,
      }))
    : null;
  return {
    timerQuery: !!ext,
    extensions: gl.getSupportedExtensions().filter((e) => /timer|disjoint|debug/i.test(e)),
    tier: ctx.quality.tier,
    pixelRatio: ctx.renderer.getPixelRatio(),
    drawingBuffer: [dbs.x, dbs.y],
    canvasCss: [ctx.renderer.domElement.clientWidth, ctx.renderer.domElement.clientHeight],
    passes,
    postFXKeys: ctx.postFX ? Object.keys(ctx.postFX) : null,
  };
});

console.log(JSON.stringify(out, null, 2));
await browser.close();
