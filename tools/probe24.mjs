#!/usr/bin/env node
/**
 * Bounding-volume audit.
 *
 * three culls an InstancedMesh against `mesh.boundingSphere` if present, else
 * the GEOMETRY's bounding sphere -- which describes ONE instance at the origin.
 * An instanced mesh scattered over a 3 km world without computeBoundingSphere()
 * therefore gets culled the moment that tiny sphere leaves the frustum, and its
 * instances vanish while still plainly on screen. Same for merged meshes whose
 * bounding volume was never recomputed after the merge.
 *
 * Reports, per mesh: the bounding radius three will actually use, versus the
 * true world extent of the geometry/instances. A large ratio is the bug.
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 90', null, { timeout: 60000 });

const rows = await page.evaluate(() => {
  const ctx = window.__game;
  const V = ctx.physics.position.constructor;
  const out = [];
  const rootOf = (o) => { let n = o; while (n.parent && n.parent !== ctx.scene) n = n.parent; return n.name || n.type + '#' + n.id; };
  ctx.scene.traverse((o) => {
    if (!(o.isMesh || o.isInstancedMesh)) return;
    const g = o.geometry;
    if (!g || !g.attributes.position) return;
    if (!g.boundingSphere) g.computeBoundingSphere();
    const geoR = g.boundingSphere ? g.boundingSphere.radius : 0;

    let usedR = geoR, source = 'geometry';
    let trueR = geoR;
    if (o.isInstancedMesh) {
      // What three will use:
      if (o.boundingSphere) { usedR = o.boundingSphere.radius; source = 'instanced'; }
      // The true extent across all instances:
      const m = new (o.instanceMatrix.array.constructor === Float32Array ? Object : Object)();
      let minx=1e18,miny=1e18,minz=1e18,maxx=-1e18,maxy=-1e18,maxz=-1e18;
      const a = o.instanceMatrix.array;
      const n = Math.min(o.count, 20000);
      for (let i = 0; i < n; i++) {
        const x = a[i*16+12], y = a[i*16+13], z = a[i*16+14];
        if (x<minx)minx=x; if (y<miny)miny=y; if (z<minz)minz=z;
        if (x>maxx)maxx=x; if (y>maxy)maxy=y; if (z>maxz)maxz=z;
      }
      if (n > 0) {
        const dx = maxx-minx, dy = maxy-miny, dz = maxz-minz;
        trueR = 0.5 * Math.hypot(dx, dy, dz) + geoR;
      }
    }
    out.push({
      root: rootOf(o), name: o.name || o.type,
      instanced: !!o.isInstancedMesh, count: o.isInstancedMesh ? o.count : 1,
      usedR: +usedR.toFixed(1), trueR: +trueR.toFixed(1),
      ratio: +(trueR / Math.max(0.001, usedR)).toFixed(1),
      source, frustumCulled: o.frustumCulled,
    });
  });
  return out;
});

const bad = rows.filter((r) => r.frustumCulled && r.ratio > 1.5).sort((a, b) => b.ratio - a.ratio);
console.log('=== MESHES WHOSE CULLING SPHERE IS SMALLER THAN THEIR REAL EXTENT ===');
console.log('(three culls against usedR; if the real content spans trueR, it vanishes while on screen)\n');
console.log('ratio   usedR    trueR   count  source      object');
for (const r of bad.slice(0, 20)) {
  console.log(
    `${String(r.ratio).padStart(6)} ${String(r.usedR).padStart(7)} ${String(r.trueR).padStart(8)} ` +
    `${String(r.count).padStart(6)}  ${r.source.padEnd(11)} ${r.root} :: ${r.name}`,
  );
}
console.log(`\n${bad.length} of ${rows.length} meshes affected.`);
const inst = rows.filter((r) => r.instanced);
console.log(`instanced meshes: ${inst.length}, of which ${inst.filter((r)=>r.source!=='instanced').length} have NO InstancedMesh-level boundingSphere (three falls back to the single-instance geometry sphere)`);
await browser.close();
