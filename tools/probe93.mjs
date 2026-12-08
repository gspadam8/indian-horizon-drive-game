#!/usr/bin/env node
/**
 * probe93 — the light-lens numbers, all in one pass, per time-of-day.
 *
 * Everything is measured off the live canvas with the HUD hidden, so no rect
 * masking is needed and every pixel in the frame is scene.
 *
 *   scene       Lmax, %>=250, %>=245, mean saturation
 *   depth       luma at 5 depth bands down the centre column (near..sky)
 *   aerial      the same bands with uAerialStrength = 0  → what the air costs
 *   shadow      the same bands with csmIntensity/csmAmbientOcc = 0 → shadow depth
 *   rig         sunIntensity, hemi, ambientIrr, exposure
 *
 *   node tools/probe93.mjs [--circuit ashcombe-gp] [--tods 6.4,12.4,17.6]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUIT = arg('circuit', 'ashcombe-gp');
const TODS = arg('tods', '6.4,12.4,17.6').split(',').map(Number);
const CLOUD = parseFloat(arg('cloud', '0.15'));

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
await page.goto(`${ORIGIN}/?circuit=${CIRCUIT}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 120000 });
await page.waitForTimeout(6000);

await page.evaluate(async () => {
  const g = window.__game;
  document.querySelectorAll('.hd-root, #hud, .hud').forEach((e) => (e.style.display = 'none'));
  for (const e of document.body.children) if (e.tagName !== 'CANVAS') e.style.display = 'none';
  g.cameraRig.mode = 5;
  g.cameraRig.orbitParams = { distance: 14, height: 3.2, azimuth: 2.35, pitch: -0.10 };
  await new Promise((r) => setTimeout(r, 1200));
});

// grab(): decode the canvas into stats. Uses toDataURL on a 2D copy so we never
// depend on preserveDrawingBuffer.
await page.evaluate(() => {
  window.__grab = () => new Promise((res) => {
    const cv = document.querySelector('canvas');
    const c = document.createElement('canvas');
    c.width = cv.width; c.height = cv.height;
    const cx = c.getContext('2d');
    cx.drawImage(cv, 0, 0);
    const im = cx.getImageData(0, 0, c.width, c.height);
    res(im);
  });
  window.__stats = (im) => {
    const { width: W, height: H, data: d } = im;
    let max = 0, n250 = 0, n245 = 0, satSum = 0, tot = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (l > max) max = l;
      if (r >= 250 || g >= 250 || b >= 250) n250++;
      if (r >= 245 || g >= 245 || b >= 245) n245++;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      satSum += mx > 0 ? (mx - mn) / mx : 0;
      tot++;
    }
    // Vertical bands down the centre third (sky at top, road at bottom).
    const band = (y0, y1) => {
      const v = [];
      for (let y = Math.round(H * y0); y < Math.round(H * y1); y++)
        for (let x = Math.round(W * 0.34); x < Math.round(W * 0.66); x++) {
          const o = (y * W + x) * 4;
          v.push(0.2126 * d[o] + 0.7152 * d[o + 1] + 0.0722 * d[o + 2]);
        }
      v.sort((a, b) => a - b);
      return +v[v.length >> 1].toFixed(1);
    };
    return {
      Lmax: +max.toFixed(1),
      pct250: +(100 * n250 / tot).toFixed(3),
      pct245: +(100 * n245 / tot).toFixed(3),
      sat: +(satSum / tot).toFixed(3),
      sky: band(0.05, 0.20), far: band(0.28, 0.36), mid: band(0.40, 0.48),
      near: band(0.60, 0.70), fore: band(0.82, 0.95),
    };
  };
});

const out = [];
for (const tod of TODS) {
  await page.evaluate(async ([t, cl]) => {
    const g = window.__game;
    g.env.setTimeOfDay(t);
    g.env.setWeather(cl, 0);
    await new Promise((r) => setTimeout(r, 2600));
  }, [tod, CLOUD]);

  const rig = await page.evaluate(() => {
    const g = window.__game;
    const e = g.env, s = e.state;
    return {
      sunI: +s.sunIntensity.toFixed(3),
      hemi: +e.hemi.intensity.toFixed(3),
      ambIrr: +e.ambientIrr.toFixed(3),
      exposure: +(g.renderer.toneMappingExposure ?? 0).toFixed(3),
      envInt: +(g.scene.environmentIntensity ?? 1).toFixed(3),
      fogDensity: +s.fogDensity.toFixed(3),
      sigmaM: +(e.constructor ? 0 : 0),
    };
  });

  const base = await page.evaluate(async () => window.__stats(await window.__grab()));
  // Environment REWRITES uAerialStrength and csmIntensity every frame, so a
  // plain assignment is undone before the next render and measures nothing but
  // cloud drift. Pin the property instead.
  const pin = async (obj, v) => {
    let real = obj.value;
    Object.defineProperty(obj, 'value', { get: () => v, set: (x) => { real = x; }, configurable: true });
    await new Promise((r) => setTimeout(r, 500));
    const st = window.__stats(await window.__grab());
    delete obj.value;
    obj.value = real;
    await new Promise((r) => setTimeout(r, 300));
    return st;
  };
  await page.evaluate(() => {
    window.__pin = async (obj, v) => {
      let real = obj.value;
      Object.defineProperty(obj, 'value', { get: () => v, set: (x) => { real = x; }, configurable: true });
      await new Promise((r) => setTimeout(r, 700));
      const st = window.__stats(await window.__grab());
      delete obj.value;
      obj.value = real;
      await new Promise((r) => setTimeout(r, 400));
      return st;
    };
    window.__pin2 = async (a, b) => {
      let ra = a.value, rb = b.value;
      Object.defineProperty(a, 'value', { get: () => 0, set: (x) => { ra = x; }, configurable: true });
      Object.defineProperty(b, 'value', { get: () => 0, set: (x) => { rb = x; }, configurable: true });
      await new Promise((r) => setTimeout(r, 700));
      const st = window.__stats(await window.__grab());
      delete a.value; delete b.value; a.value = ra; b.value = rb;
      await new Promise((r) => setTimeout(r, 400));
      return st;
    };
  });
  void pin;
  const noAerial = await page.evaluate(async () => {
    const m = await import('/src/render/Sky.ts');
    return window.__pin(m.atmosphereUniforms.uAerialStrength, 0);
  });
  const noShadow = await page.evaluate(async () => {
    const csm = window.__game.env.csm;
    return window.__pin2(csm.uniforms.csmIntensity, csm.uniforms.csmAmbientOcc);
  });

  out.push({ tod, rig, base, noAerial, noShadow });
  console.log(`\n--- tod ${tod} ---`);
  console.log('rig      ', JSON.stringify(rig));
  console.log('base     ', JSON.stringify(base));
  console.log('noAerial ', JSON.stringify(noAerial));
  console.log('noShadow ', JSON.stringify(noShadow));
  const rat = (a, b) => (b > 0 ? +(a / b).toFixed(3) : 0);
  console.log(`contrast far/sky ${rat(base.far, base.sky)}  mid/sky ${rat(base.mid, base.sky)}` +
    `   without air: far/sky ${rat(noAerial.far, noAerial.sky)} mid/sky ${rat(noAerial.mid, noAerial.sky)}`);
  console.log(`shadow lift near ${(noShadow.near - base.near).toFixed(1)}  fore ${(noShadow.fore - base.fore).toFixed(1)} codes`);
}
await browser.close();
