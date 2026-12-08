#!/usr/bin/env node
/** Name the mesh in the car group that draws the ground-level slabs beside the rear wheels. */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 900, height: 500 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

const rows = await page.evaluate(() => {
  const ctx = window.__game;
  const THREEBox = ctx.physics.position.constructor;
  const car = ctx.vehicleModel.object;
  const carPos = ctx.physics.position;
  const ground = ctx.terrain.sampleHeight(carPos.x, carPos.z);
  const out = [];
  car.updateWorldMatrix(true, true);
  car.traverse((o) => {
    if (!(o.isMesh || o.isInstancedMesh)) return;
    const g = o.geometry;
    if (!g) return;
    g.computeBoundingBox();
    const bb = g.boundingBox.clone().applyMatrix4(o.matrixWorld);
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    // Half-width of the real body is ~0.97 m; anything reaching well past that
    // at ground level is a candidate for the slabs.
    const halfW = Math.max(Math.abs(bb.max.x - carPos.x), Math.abs(bb.min.x - carPos.x));
    out.push({
      name: o.name || o.type,
      mat: m?.name || m?.type || '?',
      visible: o.visible,
      transparent: !!m?.transparent,
      opacity: m?.opacity,
      blending: m?.blending,
      depthWrite: !!m?.depthWrite,
      colorWrite: m?.colorWrite !== false,
      minYaboveGround: +(bb.min.y - ground).toFixed(3),
      maxYaboveGround: +(bb.max.y - ground).toFixed(3),
      lateralReach: +halfW.toFixed(3),
      sizeXZ: [+(bb.max.x-bb.min.x).toFixed(2), +(bb.max.z-bb.min.z).toFixed(2)],
      castShadow: !!o.castShadow,
      layersMask: o.layers.mask,
      renderOrder: o.renderOrder,
      frustumCulled: o.frustumCulled,
    });
  });
  return { ground: +ground.toFixed(2), out };
});

console.log('meshes in the CAR group, sorted by how low they sit:\n');
rows.out.sort((a,b)=>a.minYaboveGround-b.minYaboveGround);
console.log('name                  mat                 minY   maxY  latReach  sizeXZ        vis transp op   blend dW cW cast layers rOrder');
for (const r of rows.out) {
  const flag = (r.minYaboveGround < 0.25 && r.lateralReach > 1.05) ? '  <== LOW AND WIDE' : '';
  console.log(
    `${String(r.name).slice(0,21).padEnd(22)}${String(r.mat).slice(0,19).padEnd(20)}` +
    `${String(r.minYaboveGround).padStart(6)}${String(r.maxYaboveGround).padStart(7)}` +
    `${String(r.lateralReach).padStart(9)}  [${r.sizeXZ.join(',')}]`.padEnd(16) +
    ` ${String(r.visible)[0]}   ${String(r.transparent)[0]}     ${String(r.opacity).padEnd(4)} ${r.blending}    ` +
    `${String(r.depthWrite)[0]}  ${String(r.colorWrite)[0]}  ${String(r.castShadow)[0]}    ${r.layersMask}      ${r.renderOrder}${flag}`,
  );
}
await browser.close();
