#!/usr/bin/env node
/**
 * probe92 — is the caster pass producing depth, and does the sampler consume it?
 *
 * Three independent reads, per time-of-day:
 *   1. CSM state dump (intensity, mapsReady, per-cascade needsUpdate/mapSize).
 *   2. DEPTH MAP READBACK — cascade i's depthTexture is blitted through a
 *      fullscreen quad into an RGBA target and read back. A map that contains
 *      only 1.0 means nothing rasterised into it. This is the direct read; the
 *      report's "csmIntensity 0.986" only says the sampler is enabled.
 *   3. On-screen delta with csmIntensity forced 0 vs its real value, HUD-masked.
 *
 *   node tools/probe92.mjs [--circuit ashcombe-gp] [--tods 6.4,9,12.4,16.5]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUIT = arg('circuit', 'ashcombe-gp');
const TODS = arg('tods', '6.4,9,12.4,16.5').split(',').map(Number);

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
page.on('console', (m) => { if (m.type() === 'error' || /Cascaded/.test(m.text())) console.log('  [page]', m.text()); });
await page.goto(`${ORIGIN}/?circuit=${CIRCUIT}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 120000 });
await page.waitForTimeout(6000);

await page.evaluate(async () => {
  const g = window.__game;
  g.cameraRig.mode = 5;
  g.cameraRig.orbitParams = { distance: 13, height: 4.0, azimuth: 2.2, pitch: -0.16 };
  await new Promise((r) => setTimeout(r, 1500));
});

// Install the depth blitter once.
await page.evaluate(async () => {
  const g = window.__game;
  const THREE = await import('/node_modules/three/build/three.module.js');
  const rt = new THREE.WebGLRenderTarget(256, 256, { depthBuffer: false });
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: null } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main(){ float d = texture2D(map, vUv).r; gl_FragColor = vec4(d, d, d, 1.0); }',
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  const sc = new THREE.Scene(); sc.add(quad);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const buf = new Uint8Array(256 * 256 * 4);
  window.__blit = (tex) => {
    if (!tex) return null;
    mat.uniforms.map.value = tex;
    const prev = g.renderer.getRenderTarget();
    g.renderer.setRenderTarget(rt);
    g.renderer.render(sc, cam);
    g.renderer.readRenderTargetPixels(rt, 0, 0, 256, 256, buf);
    g.renderer.setRenderTarget(prev);
    let min = 255, occupied = 0, sum = 0;
    for (let i = 0; i < buf.length; i += 4) {
      const v = buf[i];
      if (v < min) min = v;
      if (v < 250) occupied++;
      sum += v;
    }
    return { min, occupiedPct: +(100 * occupied / (256 * 256)).toFixed(2), mean: +(sum / (256 * 256)).toFixed(1) };
  };
});

const results = [];
for (const tod of TODS) {
  await page.evaluate(async (t) => {
    const g = window.__game;
    g.env.setTimeOfDay(t);
    g.env.setWeather(0.15, 0);
    await new Promise((r) => setTimeout(r, 2500));
  }, tod);

  const state = await page.evaluate(() => {
    const g = window.__game;
    const csm = g.env.csm;
    const u = csm.uniforms;
    const cascades = [];
    for (let i = 0; i < csm.activeCascades; i++) {
      const sh = csm.lights[i].shadow;
      cascades.push({
        i,
        hasMap: !!sh.map,
        mapSize: sh.mapSize.x,
        needsUpdate: sh.needsUpdate,
        depth: window.__blit(sh.map ? sh.map.depthTexture : null),
        radius: +csm.radii[i].toFixed(1),
        lightY: +csm.lights[i].position.y.toFixed(1),
      });
    }
    const sd = g.env.state.sunDirection;
    return {
      csmIntensity: +u.csmIntensity.value.toFixed(3),
      csmAmbientOcc: +u.csmAmbientOcc.value.toFixed(3),
      mapsReady: csm.mapsReady,
      activeCascades: csm.activeCascades,
      sunIntensity: +g.env.state.sunIntensity.toFixed(3),
      sunDir: [+sd.x.toFixed(3), +sd.y.toFixed(3), +sd.z.toFixed(3)],
      elevDeg: +(Math.asin(sd.y) * 180 / Math.PI).toFixed(1),
      cascades,
    };
  });

  // On-screen delta: force intensity 0, compare.
  const shotA = await page.screenshot({ type: 'png' });
  const real = await page.evaluate(async () => {
    const csm = window.__game.env.csm;
    const v = csm.uniforms.csmIntensity.value;
    csm.uniforms.csmIntensity.value = 0;
    const ao = csm.uniforms.csmAmbientOcc.value;
    csm.uniforms.csmAmbientOcc.value = 0;
    await new Promise((r) => setTimeout(r, 600));
    return [v, ao];
  });
  const shotB = await page.screenshot({ type: 'png' });
  await page.evaluate(async (vv) => {
    const csm = window.__game.env.csm;
    csm.uniforms.csmIntensity.value = vv[0];
    csm.uniforms.csmAmbientOcc.value = vv[1];
    await new Promise((r) => setTimeout(r, 300));
  }, real);

  const diff = await page.evaluate(async ([sa, sb]) => {
    const load = (b64) => new Promise((res) => {
      const im = new Image();
      im.onload = () => {
        const c = document.createElement('canvas');
        c.width = im.width; c.height = im.height;
        const cx = c.getContext('2d');
        cx.drawImage(im, 0, 0);
        res(cx.getImageData(0, 0, im.width, im.height));
      };
      im.src = 'data:image/png;base64,' + b64;
    });
    const a = await load(sa), b = await load(sb);
    let changed = 0, sum = 0, tot = 0;
    for (let y = 90; y < a.height; y++) {
      for (let x = 0; x < a.width; x++) {
        if (y > a.height - 160 && (x < 340 || x > a.width - 400)) continue; // HUD
        const o = (y * a.width + x) * 4;
        const la = 0.299 * a.data[o] + 0.587 * a.data[o + 1] + 0.114 * a.data[o + 2];
        const lb = 0.299 * b.data[o] + 0.587 * b.data[o + 1] + 0.114 * b.data[o + 2];
        tot++;
        if (lb - la > 3) { changed++; sum += lb - la; }
      }
    }
    return { pct: +(100 * changed / tot).toFixed(2), lift: changed ? +(sum / changed).toFixed(1) : 0 };
  }, [shotA.toString('base64'), shotB.toString('base64')]);

  results.push({ tod, ...state, shadowedPct: diff.pct, meanLift: diff.lift });
  console.log(JSON.stringify(results[results.length - 1]));
}

await browser.close();
console.log('\n=== SUMMARY ===');
for (const r of results) {
  console.log(`tod ${r.tod}  elev ${r.elevDeg}  sunI ${r.sunIntensity}  csmI ${r.csmIntensity}  ` +
    `shadowedPx ${r.shadowedPct}%  lift ${r.meanLift}  ` +
    r.cascades.map((c) => `c${c.i}[occ ${c.depth ? c.depth.occupiedPct : 'X'}% min ${c.depth ? c.depth.min : 'X'}]`).join(' '));
}
