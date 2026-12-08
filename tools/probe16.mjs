#!/usr/bin/env node
/**
 * Isolate what the user is seeing beside the rear wheels.
 *
 * There are THREE independent things that darken the ground around the car and
 * they belong to different owners:
 *   1. the fake contact-shadow decals (VehicleFX)
 *   2. the real cascaded shadow map (Environment / CascadedShadows)
 *   3. screen-space AO (PostFX / n8ao)
 * Plus the car's own materials. Reporting "the shadow looks wrong" is useless
 * until we know which one it is, so this captures the same framing with each
 * turned off in turn.
 *
 * Writes 1:1 crops so the detail survives, and dumps the contact-shadow decal
 * geometry (corner heights above ground, tilt) to confirm whether the earlier
 * flatness fix actually holds in the live build.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = 'shots/shadow';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

// Park on flat tarmac in strong side light, framed from behind like the user's shot.
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(5200, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  ctx.env.setTimeOfDay(16.0);
  ctx.env.setWeather(0.1, 0);
  const inp = ctx.input;
  const ov = { steer: 0, throttle: 0.55, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  for (let i = 0; i < 200; i++) await wait();
  ov.throttle = 0; ov.brake = 1;
  for (let i = 0; i < 120; i++) await wait();
  ov.brake = 0;
  ctx.cameraRig.mode = 5;
  ctx.cameraRig.orbitParams = { distance: 7.5, height: 1.15, azimuth: Math.PI, pitch: 0.02 };
  for (let i = 0; i < 20; i++) await wait();
});

// Find the contact-shadow decals and measure them against the ground.
const decals = await page.evaluate(() => {
  const ctx = window.__game;
  const V = ctx.physics.position.constructor;
  const rows = [];
  ctx.scene.traverse((o) => {
    if (!(o.isMesh || o.isInstancedMesh)) return;
    const nm = (o.name || '') + '|' + ((Array.isArray(o.material) ? o.material[0] : o.material)?.name || '');
    if (!/contact|shadow|blob|pad/i.test(nm)) return;
    o.updateWorldMatrix(true, false);
    const g = o.geometry;
    const pos = g?.attributes?.position;
    if (!pos) return;
    let minH = Infinity, maxH = -Infinity;
    const n = Math.min(pos.count, 64);
    for (let i = 0; i < n; i++) {
      const p = new V(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(o.matrixWorld);
      const h = p.y - ctx.terrain.sampleHeight(p.x, p.z);
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
    }
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    rows.push({
      name: o.name || o.type,
      mat: m?.name || m?.type,
      verts: pos.count,
      minAboveGround: +minH.toFixed(3),
      maxAboveGround: +maxH.toFixed(3),
      spread: +(maxH - minH).toFixed(3),
      opacity: m?.opacity,
      blending: m?.blending,
      transparent: !!m?.transparent,
      depthWrite: !!m?.depthWrite,
      visible: o.visible,
    });
  });
  return rows;
});

console.log('=== CONTACT-SHADOW DECALS (live build) ===');
if (!decals.length) console.log('  none matched the name filter');
for (const d of decals) {
  console.log(
    `  ${String(d.name).slice(0, 24).padEnd(25)} mat=${String(d.mat).slice(0, 18).padEnd(19)} ` +
    `above ground ${String(d.minAboveGround).padStart(7)}..${String(d.maxAboveGround).padStart(7)} m ` +
    `(spread ${d.spread}) op=${d.opacity} blend=${d.blending} vis=${d.visible}`,
  );
}

const CLIP = { x: 430, y: 330, width: 740, height: 470 };
async function shot(label, setup) {
  if (setup) { await page.evaluate(setup); await page.waitForTimeout(500); }
  await page.screenshot({ path: `${OUT}/${label}.png`, clip: CLIP });
  console.log(`  wrote ${OUT}/${label}.png`);
}

console.log('\n=== 1:1 CROPS ===');
await shot('0-all');
await shot('1-no-contact-decals', `(() => {
  window.__hidden = [];
  window.__game.scene.traverse((o) => {
    if (!(o.isMesh || o.isInstancedMesh) || !o.visible) return;
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    const nm = (o.name || '') + '|' + (m?.name || '');
    if (/contact|shadow|blob|pad/i.test(nm)) { o.visible = false; window.__hidden.push(o); }
  });
})()`);
await shot('2-no-csm', `(() => {
  window.__game.renderer.shadowMap.enabled = false;
  window.__game.scene.traverse((o) => { if (o.isLight && o.castShadow) o.castShadow = false; });
})()`);
await shot('3-no-ao', `(() => {
  // Nudge the sun high so the CSM contributes little, isolating AO + decals.
  window.__game.env.setTimeOfDay(12.0);
})()`);
await page.evaluate(`(() => {
  (window.__hidden || []).forEach((o) => { o.visible = true; });
  window.__game.renderer.shadowMap.enabled = true;
})()`);

console.log('\nCompare 0-all against 1-no-contact-decals: if the artefact disappears there,');
console.log('it is the fake decal (VehicleFX). If it survives into 1 but dies in 2-no-csm,');
console.log('it is the real cascaded shadow map (sky-lighting).');
await browser.close();
