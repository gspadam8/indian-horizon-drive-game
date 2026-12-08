#!/usr/bin/env node
/**
 * Does the hero car's shadow proxy actually darken one pixel of the frame?
 *
 * Pass-10 critics: environment shadows now read, but the car casts nothing in
 * any daytime frame (road luminance symmetric left/right of the car at golden
 * hour). The car's only caster is the `shadowProxy` mesh with the
 * setDrawRange(0,0) + onBeforeShadow trick. Measure, don't reason: park at the
 * shot-01 conditions, capture with the proxy casting vs castShadow=false
 * (world running so cascades re-render), and diff the road region around the
 * car. Zero delta = the proxy never reaches the maps; a real delta = the
 * shadow exists and the question moves to why it doesn't READ.
 *
 *   node tools/probe33.mjs      (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/flicker';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const res = await page.evaluate(async () => {
  const ctx = window.__game;
  const waitFrames = (n) => new Promise((res) => {
    let i = 0;
    const f = () => (++i >= n ? res() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(120, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  ctx.env.setTimeOfDay(17.6);
  ctx.env.setWeather(0.35, 0);
  await waitFrames(120);

  // Inventory the proxies first.
  const proxies = [];
  ctx.scene.traverse((o) => { if (o.name === 'shadowProxy') proxies.push(o); });
  const inv = proxies.map((p) => ({
    cast: p.castShadow,
    visible: p.visible,
    parentVisible: (() => { let v = true, n = p; while (n) { v = v && n.visible; n = n.parent; } return v; })(),
    drawRange: p.geometry.drawRange.count,
    verts: p.geometry.getAttribute('position').count,
    frustumCulled: p.frustumCulled,
    hasBox: !!p.geometry.boundingBox,
  }));

  const W = 800, H = 450;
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

  await waitFrames(60);
  const withProxy = grab();
  for (const p of proxies) p.castShadow = false;
  await waitFrames(60);          // cascades re-render on their stagger
  const without = grab();
  for (const p of proxies) p.castShadow = true;

  let darker = 0, brighter = 0, maxD = 0;
  const diff = new Uint8Array(W * H);
  for (let j = 0; j < W * H; j++) {
    const d = without[j] - withProxy[j];   // proxy shadow removed => brighter
    if (d > 6) { darker++; maxD = Math.max(maxD, d); }
    if (d < -6) brighter++;
    diff[j] = Math.min(255, Math.abs(d) * 4);
  }
  const id = c2d.createImageData(W, H);
  for (let j = 0, i = 0; j < W * H; j++, i += 4) {
    id.data[i] = diff[j]; id.data[i + 1] = 0; id.data[i + 2] = 0; id.data[i + 3] = 255;
  }
  c2d.putImageData(id, 0, 0);
  return {
    inv,
    shadowedPx: darker,
    noiseBrighterPx: brighter,
    maxDelta: +maxD.toFixed(1),
    url: cv.toDataURL('image/png'),
  };
});

console.log('shadow proxies:', JSON.stringify(res.inv, null, 1));
console.log(`pixels the proxy darkens: ${res.shadowedPx}  (noise/brighter: ${res.noiseBrighterPx})  max delta ${res.maxDelta}/255`);
writeFileSync(`${OUT}/carshadow-diff.png`, Buffer.from(res.url.split(',')[1], 'base64'));
console.log(`wrote ${OUT}/carshadow-diff.png`);
await browser.close();
