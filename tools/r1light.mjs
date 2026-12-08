#!/usr/bin/env node
/**
 * r1light — dump the actual light rig, per scene, so the warm/cool complaint can
 * be attributed instead of guessed at.
 *
 * Prints, for each term that reaches a shadowed up-facing surface, its B/R
 * ratio and its irradiance share. A shadow lit only by sky must come out
 * B/R >> 1; whichever term is dragging that number down is the defect.
 *
 *   node tools/r1light.mjs [--circuit ashcombe-gp]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUIT = arg('circuit', 'ashcombe-gp');

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await (await browser.newContext({ viewport: { width: 960, height: 540 } })).newPage();
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
await page.goto(`${ORIGIN}/?circuit=${CIRCUIT}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 120000 });
await page.waitForTimeout(5000);

const scenes = [[17.6, 0.28, 0], [12.4, 0.15, 0], [6.4, 0.35, 0]];
const rows = [];
for (const [tod, cloud, rain] of scenes) {
  const r = await page.evaluate(async (a) => {
    const g = window.__game;
    g.env.setTimeOfDay(a[0]);
    g.env.setWeather(a[1], a[2]);
    await new Promise((res) => setTimeout(res, 1400));
    let hemi = null, dirs = [];
    g.scene.traverse((o) => {
      if (o.isHemisphereLight) hemi = o;
      if (o.isDirectionalLight && o.intensity > 1e-4) {
        dirs.push({ n: o.name || '?', i: o.intensity, c: [o.color.r, o.color.g, o.color.b] });
      }
    });
    const st = g.env.state;
    return {
      tod: a[0],
      sun: [st.sunColor.r, st.sunColor.g, st.sunColor.b], sunI: st.sunIntensity,
      sky: [st.skyColor.r, st.skyColor.g, st.skyColor.b],
      hemiUp: hemi ? [hemi.color.r, hemi.color.g, hemi.color.b] : null,
      hemiDn: hemi ? [hemi.groundColor.r, hemi.groundColor.g, hemi.groundColor.b] : null,
      hemiI: hemi ? hemi.intensity : 0,
      envI: g.scene.environmentIntensity,
      dirs,
      expo: g.renderer.toneMappingExposure,
    };
  }, [tod, cloud, rain]);
  rows.push(r);
}
await browser.close();

const br = (c) => (c && c[0] > 1e-6 ? (c[2] / c[0]).toFixed(3) : 'n/a');
const L = (c) => (c ? (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]).toFixed(4) : 'n/a');
for (const r of rows) {
  console.log(`\n── ${r.tod} h   exposure ${r.expo.toFixed(3)}`);
  console.log(`  sun      B/R ${br(r.sun)}  I ${r.sunI.toFixed(3)}  irr ${(r.sunI * +L(r.sun)).toFixed(4)}`);
  console.log(`  skyState B/R ${br(r.sky)}  L ${L(r.sky)}`);
  console.log(`  hemi up  B/R ${br(r.hemiUp)}  L ${L(r.hemiUp)}  x I ${r.hemiI.toFixed(3)} = ${(+L(r.hemiUp) * r.hemiI).toFixed(4)}`);
  console.log(`  hemi dn  B/R ${br(r.hemiDn)}  L ${L(r.hemiDn)}  x I ${r.hemiI.toFixed(3)} = ${(+L(r.hemiDn) * r.hemiI).toFixed(4)}`);
  console.log(`  envIntensity ${r.envI.toFixed(3)}`);
  for (const d of r.dirs) console.log(`  dir ${d.n.padEnd(14)} B/R ${br(d.c)}  I ${d.i.toFixed(3)}  irr ${(d.i * +L(d.c)).toFixed(4)}`);
}
