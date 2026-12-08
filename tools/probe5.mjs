#!/usr/bin/env node
/** Shadow-system diagnostic: is the CSM actually configured, and does it produce depth? */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  // Put the sun high and hard, so shadows should be unmistakable.
  ctx.env.setTimeOfDay(13.0);
  ctx.env.setWeather(0.05, 0);
  for (let i = 0; i < 90; i++) await wait();

  const lights = [];
  ctx.scene.traverse((o) => {
    if (!o.isLight) return;
    const e = { type: o.type, name: o.name, intensity: +o.intensity.toFixed(3), castShadow: !!o.castShadow, visible: o.visible };
    if (o.shadow) {
      e.mapSize = `${o.shadow.mapSize.x}x${o.shadow.mapSize.y}`;
      e.mapAllocated = !!o.shadow.map;
      e.bias = o.shadow.bias;
      e.normalBias = o.shadow.normalBias;
      e.autoUpdate = o.shadow.autoUpdate;
      if (o.shadow.camera) {
        const c = o.shadow.camera;
        e.cam = c.isOrthographicCamera
          ? `ortho L${c.left.toFixed(0)} R${c.right.toFixed(0)} T${c.top.toFixed(0)} B${c.bottom.toFixed(0)} n${c.near} f${c.far}`
          : `persp fov${c.fov} n${c.near} f${c.far}`;
      }
      if (o.isDirectionalLight) {
        e.pos = `${o.position.x.toFixed(0)},${o.position.y.toFixed(0)},${o.position.z.toFixed(0)}`;
        e.target = `${o.target.position.x.toFixed(0)},${o.target.position.y.toFixed(0)},${o.target.position.z.toFixed(0)}`;
      }
    }
    lights.push(e);
  });

  // How many meshes actually cast / receive?
  let casters = 0, receivers = 0, meshes = 0;
  ctx.scene.traverse((o) => {
    if (!(o.isMesh || o.isInstancedMesh)) return;
    meshes++;
    if (o.castShadow) casters++;
    if (o.receiveShadow) receivers++;
  });

  // Does the road/terrain material actually sample a shadow map?
  const mats = [];
  ctx.scene.traverse((o) => {
    if (!o.isMesh && !o.isInstancedMesh) return;
    const m = o.material;
    if (!m || mats.length > 400) return;
    const list = Array.isArray(m) ? m : [m];
    for (const mm of list) {
      mats.push({ name: mm.name || mm.type, receiveShadow: !!o.receiveShadow, castShadow: !!o.castShadow, noCSM: !!(mm.userData && mm.userData.noCSM) });
    }
  });
  const byName = {};
  for (const m of mats) {
    const k = m.name;
    byName[k] = byName[k] || { n: 0, recv: 0, cast: 0, noCSM: 0 };
    byName[k].n++; byName[k].recv += m.receiveShadow ? 1 : 0;
    byName[k].cast += m.castShadow ? 1 : 0; byName[k].noCSM += m.noCSM ? 1 : 0;
  }

  return {
    sun: {
      dir: ctx.env.state.sunDirection.toArray().map((v) => +v.toFixed(3)),
      elevationDeg: +(Math.asin(ctx.env.state.sunDirection.y) * 180 / Math.PI).toFixed(1),
      color: ctx.env.state.sunColor.getHexString(),
      intensity: +ctx.env.state.sunIntensity.toFixed(3),
      daylight: +ctx.env.state.daylight.toFixed(3),
      exposure: +ctx.env.state.exposure.toFixed(3),
      rendererExposure: +ctx.renderer.toneMappingExposure.toFixed(3),
    },
    shadowMap: {
      enabled: ctx.renderer.shadowMap.enabled,
      type: ctx.renderer.shadowMap.type,
      autoUpdate: ctx.renderer.shadowMap.autoUpdate,
      needsUpdate: ctx.renderer.shadowMap.needsUpdate,
    },
    quality: { cascades: ctx.quality.shadowCascades, mapSize: ctx.quality.shadowMapSize, dist: ctx.quality.shadowDistance, tier: ctx.quality.tier },
    counts: { meshes, casters, receivers, lights: lights.length },
    lights,
    materials: byName,
  };
});

console.log('=== SUN ===');           console.log(JSON.stringify(out.sun, null, 2));
console.log('=== renderer.shadowMap ==='); console.log(JSON.stringify(out.shadowMap, null, 2));
console.log('=== quality ===');       console.log(JSON.stringify(out.quality, null, 2));
console.log('=== counts ===');        console.log(JSON.stringify(out.counts, null, 2));
console.log('=== lights ===');
for (const l of out.lights) console.log(' ', JSON.stringify(l));
console.log('=== materials (name: total/receive/cast/noCSM) ===');
for (const [k, v] of Object.entries(out.materials).sort((a, b) => b[1].n - a[1].n).slice(0, 25))
  console.log(`  ${k.padEnd(28)} ${v.n}/${v.recv}/${v.cast}/${v.noCSM}`);
await browser.close();
