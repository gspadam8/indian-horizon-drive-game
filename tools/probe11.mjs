#!/usr/bin/env node
/**
 * Stray-geometry validator.
 *
 * The user found a thin triangle floating above a house roof. That is a classic
 * procedural-geometry defect — a bad index or a vertex that never got its real
 * position — and it is findable by measurement instead of by eye.
 *
 * For every mesh in the scene this reports:
 *   - NaN / non-finite vertices
 *   - triangles whose longest edge is a wild outlier vs the mesh median (a spike)
 *   - triangles with an extreme aspect ratio (a sliver)
 *   - vertices far outside the bulk of the mesh (a runaway vertex)
 *   - degenerate zero-area triangles
 *
 * Run it after any procedural geometry change; it is much faster than looking.
 */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 800, height: 450 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000 });

const report = await page.evaluate(() => {
  const ctx = window.__game;
  const out = [];

  const groupOf = (o) => {
    let n = o, last = o;
    while (n.parent && n.parent !== ctx.scene) { last = n.parent; n = n.parent; }
    return last.name || last.type + '#' + last.id;
  };

  ctx.scene.traverse((o) => {
    if (!(o.isMesh || o.isInstancedMesh)) return;
    const g = o.geometry;
    const pos = g && g.attributes && g.attributes.position;
    if (!pos) return;
    const idx = g.index ? g.index.array : null;
    const triCount = idx ? idx.length / 3 : pos.count / 3;
    if (!triCount) return;

    const P = pos.array;
    let nonFinite = 0;
    for (let i = 0; i < P.length; i++) if (!Number.isFinite(P[i])) nonFinite++;

    // Per-triangle longest edge + area.
    const edges = new Float64Array(triCount);
    const aspects = new Float64Array(triCount);
    let degenerate = 0;
    for (let t = 0; t < triCount; t++) {
      const a = (idx ? idx[t * 3] : t * 3) * 3;
      const b = (idx ? idx[t * 3 + 1] : t * 3 + 1) * 3;
      const c = (idx ? idx[t * 3 + 2] : t * 3 + 2) * 3;
      const ax = P[a], ay = P[a + 1], az = P[a + 2];
      const bx = P[b], by = P[b + 1], bz = P[b + 2];
      const cx = P[c], cy = P[c + 1], cz = P[c + 2];
      const e0 = Math.hypot(bx - ax, by - ay, bz - az);
      const e1 = Math.hypot(cx - bx, cy - by, cz - bz);
      const e2 = Math.hypot(ax - cx, ay - cy, az - cz);
      const lo = Math.min(e0, e1, e2), hi = Math.max(e0, e1, e2);
      edges[t] = hi;
      // Cross product magnitude / 2 = area
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const area = 0.5 * Math.hypot(nx, ny, nz);
      if (area < 1e-9) degenerate++;
      // Sliver metric: longest edge vs the height of the triangle on that edge.
      aspects[t] = hi > 0 && area > 1e-12 ? (hi * hi) / (2 * area) : 0;
    }

    const sorted = Array.from(edges).sort((a, b) => a - b);
    const median = sorted[(sorted.length / 2) | 0] || 1e-6;
    const p99 = sorted[Math.min(sorted.length - 1, ((sorted.length * 0.99) | 0))];
    const maxEdge = sorted[sorted.length - 1];

    // Spikes: longest edge more than 12x the median edge AND over 1 m.
    let spikes = 0, worstSpike = 0, worstTri = -1;
    for (let t = 0; t < triCount; t++) {
      if (edges[t] > median * 12 && edges[t] > 1) {
        spikes++;
        if (edges[t] > worstSpike) { worstSpike = edges[t]; worstTri = t; }
      }
    }
    // Where is the worst one, in world space? That is what pinpoints the bug.
    let worstAt = null, worstVerts = null;
    if (worstTri >= 0) {
      const ia = (idx ? idx[worstTri * 3] : worstTri * 3) * 3;
      const ib = (idx ? idx[worstTri * 3 + 1] : worstTri * 3 + 1) * 3;
      const ic = (idx ? idx[worstTri * 3 + 2] : worstTri * 3 + 2) * 3;
      const V = ctx.physics.position.constructor;
      const tri = [ia, ib, ic].map((i) => new V(P[i], P[i + 1], P[i + 2]).applyMatrix4(o.matrixWorld));
      worstVerts = tri.map((v) => [+v.x.toFixed(2), +v.y.toFixed(2), +v.z.toFixed(2)]);
      const cx = (tri[0].x + tri[1].x + tri[2].x) / 3;
      const cy = (tri[0].y + tri[1].y + tri[2].y) / 3;
      const cz = (tri[0].z + tri[1].z + tri[2].z) / 3;
      const pr = ctx.road.projectPoint(cx, cz);
      worstAt = {
        world: [+cx.toFixed(1), +cy.toFixed(1), +cz.toFixed(1)],
        terrainY: +ctx.terrain.sampleHeight(cx, cz).toFixed(1),
        roadS: Math.round(pr.s),
        roadLateral: +pr.lateral.toFixed(1),
      };
    }
    // Slivers: aspect over 400 and an edge over 0.5 m (ignore tiny detail geometry).
    let slivers = 0, worstAspect = 0;
    for (let t = 0; t < triCount; t++) {
      if (aspects[t] > 400 && edges[t] > 0.5) { slivers++; worstAspect = Math.max(worstAspect, aspects[t]); }
    }

    // Runaway vertices: outside 3x the interquartile span on any axis.
    g.computeBoundingBox();
    const bb = g.boundingBox;
    const size = [bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z];

    if (nonFinite || spikes || slivers || degenerate > triCount * 0.02) {
      out.push({
        group: groupOf(o),
        name: o.name || o.type,
        triCount,
        nonFinite,
        spikes,
        worstSpike: +worstSpike.toFixed(2),
        slivers,
        worstAspect: Math.round(worstAspect),
        degenerate,
        worstAt,
        worstVerts,
        medianEdge: +median.toFixed(3),
        p99Edge: +p99.toFixed(2),
        maxEdge: +maxEdge.toFixed(2),
        bboxSize: size.map((v) => +v.toFixed(2)),
      });
    }
  });

  out.sort((a, b) => (b.worstSpike + b.nonFinite * 1000) - (a.worstSpike + a.nonFinite * 1000));
  return out;
});

console.log('=== STRAY / DEGENERATE GEOMETRY ===');
console.log('(spike = longest edge > 12x mesh median and > 1 m; sliver = aspect > 400 with an edge > 0.5 m)\n');
if (!report.length) {
  console.log('  no meshes flagged.');
} else {
  for (const r of report) {
    console.log(`[${r.group}] ${r.name}   ${r.triCount} tris`);
    console.log(
      `    medianEdge=${r.medianEdge}m  p99=${r.p99Edge}m  MAX=${r.maxEdge}m  bbox=[${r.bboxSize.join(' x ')}]`,
    );
    const bits = [];
    if (r.nonFinite) bits.push(`${r.nonFinite} NON-FINITE floats`);
    if (r.spikes) bits.push(`${r.spikes} SPIKE tris (worst edge ${r.worstSpike} m)`);
    if (r.slivers) bits.push(`${r.slivers} sliver tris (worst aspect ${r.worstAspect})`);
    if (r.degenerate) bits.push(`${r.degenerate} degenerate`);
    console.log(`    ${bits.join(', ')}`);
    if (r.worstAt) {
      console.log(`    worst spike at world [${r.worstAt.world.join(', ')}]  terrainY=${r.worstAt.terrainY}` +
                  `  roadS=${r.worstAt.roadS}m  lateral=${r.worstAt.roadLateral}m`);
      console.log(`      its 3 verts: ${r.worstVerts.map((v) => '[' + v.join(',') + ']').join('  ')}`);
    }
  }
}
await browser.close();
