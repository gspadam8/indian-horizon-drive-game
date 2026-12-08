#!/usr/bin/env node
/**
 * probe95 — dump cascade depth maps as PNGs, and a scene-root ablation of the
 * shadow map's contents. Reads the answer instead of inferring it.
 *
 *   node tools/probe95.mjs --out /tmp/csm --tods 6.4,12.4
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUIT = arg('circuit', 'ashcombe-gp');
const OUT = arg('out', '/tmp/csm');
const TODS = arg('tods', '6.4,12.4').split(',').map(Number);
mkdirSync(OUT, { recursive: true });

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
  const N = 512;
  const rt = new THREE.WebGLRenderTarget(N, N, { depthBuffer: false });
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: null } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    // Remap 0..1 depth across the whole byte range so structure is visible.
    fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main(){ float d = texture2D(map, vUv).r; gl_FragColor = vec4(vec3(d), 1.0); }',
  });
  const sc = new THREE.Scene(); sc.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  window.__dump = (i) => {
    const sh = g.env.csm.lights[i].shadow;
    if (!sh.map) return null;
    mat.uniforms.map.value = sh.map.depthTexture;
    const prev = g.renderer.getRenderTarget();
    g.renderer.setRenderTarget(rt); g.renderer.render(sc, cam);
    const buf = new Uint8Array(N * N * 4);
    g.renderer.readRenderTargetPixels(rt, 0, 0, N, N, buf);
    g.renderer.setRenderTarget(prev);
    const c = document.createElement('canvas'); c.width = N; c.height = N;
    const cx = c.getContext('2d');
    const im = cx.createImageData(N, N);
    // readRenderTargetPixels is bottom-up; flip.
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const s = ((N - 1 - y) * N + x) * 4, t = (y * N + x) * 4;
      im.data[t] = buf[s]; im.data[t + 1] = buf[s + 1]; im.data[t + 2] = buf[s + 2]; im.data[t + 3] = 255;
    }
    cx.putImageData(im, 0, 0);
    const hist = new Array(8).fill(0);
    for (let k = 0; k < buf.length; k += 4) hist[Math.min(7, buf[k] >> 5)]++;
    return { png: c.toDataURL('image/png').slice(22), hist };
  };
  await new Promise((r) => setTimeout(r, 1200));
});

for (const tod of TODS) {
  await page.evaluate(async (t) => {
    window.__game.env.setTimeOfDay(t);
    window.__game.env.setWeather(0.15, 0);
    await new Promise((r) => setTimeout(r, 2600));
  }, tod);
  for (let i = 0; i < 4; i++) {
    const r = await page.evaluate((k) => window.__dump(k), i);
    if (!r) continue;
    writeFileSync(`${OUT}/tod${tod}-c${i}.png`, Buffer.from(r.png, 'base64'));
    console.log(`tod ${tod} c${i} hist(32-bins) ${r.hist.join(' ')}`);
  }
  const info = await page.evaluate(() => {
    const csm = window.__game.env.csm;
    return { radii: csm.radii.map((v) => +v.toFixed(1)), backoffs: csm.backoffs.map((v) => +v.toFixed(1)), depthRange: Array.from(csm.depthRange).map((v) => +v.toFixed(0)) };
  });
  console.log(`   radii ${info.radii} backoffs ${info.backoffs} depthRange ${info.depthRange}`);
}
await browser.close();
