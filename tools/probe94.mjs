#!/usr/bin/env node
/**
 * probe94 — why does cascade 0 hold almost no depth at a high sun?
 *
 * Arms, all measured as cascade-0 map occupancy + on-screen shadow lift with the
 * uniform PINNED (Environment rewrites it every frame — a plain assignment
 * measures cloud drift, see probe93):
 *   A  as shipped
 *   B  csm.cullCasters = false          (is the per-cascade cull eating them?)
 *
 *   node tools/probe94.mjs [--circuit ashcombe-gp] [--tods 6.4,12.4,17.6]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUIT = arg('circuit', 'ashcombe-gp');
const TODS = arg('tods', '6.4,12.4,17.6').split(',').map(Number);

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
await page.goto(`${ORIGIN}/?circuit=${CIRCUIT}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 120000 });
await page.waitForTimeout(6000);

await page.evaluate(async () => {
  const g = window.__game;
  for (const e of document.body.children) if (e.tagName !== 'CANVAS') e.style.display = 'none';
  g.cameraRig.mode = 5;
  g.cameraRig.orbitParams = { distance: 14, height: 3.2, azimuth: 2.35, pitch: -0.10 };
  const THREE = await import('/node_modules/three/build/three.module.js');
  const rt = new THREE.WebGLRenderTarget(256, 256, { depthBuffer: false });
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: null } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main(){ float d = texture2D(map, vUv).r; gl_FragColor = vec4(d,d,d,1.0); }',
  });
  const sc = new THREE.Scene(); sc.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const buf = new Uint8Array(256 * 256 * 4);
  window.__occ = (i) => {
    const sh = g.env.csm.lights[i].shadow;
    if (!sh.map) return null;
    mat.uniforms.map.value = sh.map.depthTexture;
    const prev = g.renderer.getRenderTarget();
    g.renderer.setRenderTarget(rt); g.renderer.render(sc, cam);
    g.renderer.readRenderTargetPixels(rt, 0, 0, 256, 256, buf);
    g.renderer.setRenderTarget(prev);
    let occ = 0;
    for (let k = 0; k < buf.length; k += 4) if (buf[k] < 250) occ++;
    return +(100 * occ / 65536).toFixed(1);
  };
  window.__grab = () => {
    const cv = document.querySelector('canvas');
    const c = document.createElement('canvas');
    c.width = cv.width; c.height = cv.height;
    const cx = c.getContext('2d');
    cx.drawImage(cv, 0, 0);
    return cx.getImageData(0, 0, c.width, c.height);
  };
  window.__lum = (im) => {
    const d = im.data, out = [];
    for (let i = 0; i < d.length; i += 4) out.push(0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]);
    return out;
  };
  // Fraction of the frame that BRIGHTENS by >= 4 codes when shadows are pinned
  // off, and the mean + p95 lift over those pixels.
  window.__shadowStats = async () => {
    const csm = g.env.csm;
    const a = csm.uniforms.csmIntensity, b = csm.uniforms.csmAmbientOcc;
    const A = window.__lum(window.__grab());
    let ra = a.value, rb = b.value;
    Object.defineProperty(a, 'value', { get: () => 0, set: (x) => { ra = x; }, configurable: true });
    Object.defineProperty(b, 'value', { get: () => 0, set: (x) => { rb = x; }, configurable: true });
    await new Promise((r) => setTimeout(r, 700));
    const B = window.__lum(window.__grab());
    delete a.value; delete b.value; a.value = ra; b.value = rb;
    await new Promise((r) => setTimeout(r, 400));
    const lifts = [];
    for (let i = 0; i < A.length; i++) if (B[i] - A[i] > 4) lifts.push(B[i] - A[i]);
    lifts.sort((x, y) => x - y);
    return {
      pct: +(100 * lifts.length / A.length).toFixed(2),
      mean: lifts.length ? +(lifts.reduce((s, v) => s + v, 0) / lifts.length).toFixed(1) : 0,
      p95: lifts.length ? +lifts[Math.floor(lifts.length * 0.95)].toFixed(1) : 0,
    };
  };
  await new Promise((r) => setTimeout(r, 1200));
});

for (const tod of TODS) {
  await page.evaluate(async (t) => {
    window.__game.env.setTimeOfDay(t);
    window.__game.env.setWeather(0.15, 0);
    await new Promise((r) => setTimeout(r, 2600));
  }, tod);
  for (const cull of [true, false]) {
    const r = await page.evaluate(async (c) => {
      const csm = window.__game.env.csm;
      csm.cullCasters = c;
      await new Promise((r) => setTimeout(r, 1400));
      const occ = [0, 1, 2, 3].map((i) => window.__occ(i));
      const st = await window.__shadowStats();
      return { occ, ...st };
    }, cull);
    console.log(`tod ${tod}  cull ${cull ? 'ON ' : 'OFF'}  c0..c3 occ ${r.occ.join('/')}%  shadowPx ${r.pct}%  mean ${r.mean}  p95 ${r.p95}`);
  }
}
await browser.close();
