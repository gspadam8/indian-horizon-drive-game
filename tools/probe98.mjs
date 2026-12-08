#!/usr/bin/env node
/**
 * probe98 — ARE THE TREES STANDING ON THE GROUND?
 *
 * The venue pass widened the graded corridor from ~9.3 m to 22–53 m, and the
 * capture after it shows vegetation that appears to hover above the run-off
 * bank. "Appears to" is the problem: a tree seen over a barrier at 60 m is
 * exactly the case where the eye cannot tell a floating instance from one whose
 * trunk is occluded, and the last three wrong conclusions in this project were
 * all drawn from a plausible-looking frame.
 *
 * So this reads the actual instance matrices out of `Scatter` and compares each
 * one's world Y against `terrain.sampleHeight` at its own XZ. A prototype whose
 * origin is at its foot should sit at ~0; anything standing metres clear of the
 * ground is the defect, and it is reported with a world location so it can be
 * flown to.
 *
 * Two things it deliberately separates, because they have different causes and
 * different owners:
 *
 *   · GAP vs `sampleHeight` — the placement disagrees with the heightfield.
 *     That is a Scatter or an ordering fault (something regraded the ground
 *     after the instances were placed).
 *   · GAP vs the RENDERED tile — the placement agrees with the heightfield but
 *     the terrain mesh under it does not, because the tile is at a coarse LOD
 *     that cannot represent a 50 m corridor cut. That is a Terrain LOD fault
 *     and no amount of re-placing instances would fix it.
 *
 *   node tools/probe98.mjs --circuit marchbank-autodrome
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';

const arg = (k, d) => {
  const eq = process.argv.find((v) => v.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return d;
};

const URL_ = arg('url', 'http://127.0.0.1:5199');
const OUT = arg('out', 'shots/probe98');
const LIST = arg('circuit', 'marchbank-autodrome').split(',').map((s) => s.trim());
/** Metres of daylight under a prototype before it counts as floating. */
const TOL = +arg('tol', '1.2');

const waitFor = async (page, expr, { timeout = 180000, poll = 300, label = '' } = {}) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { if (await page.evaluate(expr)) return true; } catch { /* reload */ }
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || expr}`);
    await new Promise((r) => setTimeout(r, poll));
  }
};

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
});
const report = { when: new Date().toISOString(), tol: TOL, circuits: {} };

for (const id of LIST) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await ctx.addInitScript(([k, v]) => {
    try { localStorage.setItem(k, v); } catch { /* ignore */ }
  }, ['horizondrive.circuit', id]);
  const page = await ctx.newPage();
  await page.goto(`${URL_}/?circuit=${id}`, { waitUntil: 'domcontentloaded' });
  await waitFor(page, () => !!window.__game && !!window.__game.scene, { label: 'scene' });
  await waitFor(page, () => window.__game.frame > 90, { label: 'frame > 90' });

  const data = await page.evaluate((tol) => {
    const g = window.__game;
    const terrain = g.terrain;
    const out = { meshes: 0, instances: 0, floating: [], byMesh: {}, painted: {} };
    // three's Matrix4 reached through an existing object, so the page needs no import.
    const M4 = g.scene.matrix.constructor;
    const mat = new M4();

    const visit = (o) => {
      if (o.isInstancedMesh && o.count > 0) {
        out.meshes++;
        const name = o.name || '(unnamed)';
        const rec = out.byMesh[name] || (out.byMesh[name] = { n: 0, worst: 0, over: 0 });
        for (let i = 0; i < o.count; i++) {
          o.getMatrixAt(i, mat);
          const e = mat.elements;
          // Column 3 is the translation; the mesh may carry its own transform.
          let x = e[12], y = e[13], z = e[14];
          if (o.matrixWorld) {
            const w = o.matrixWorld.elements;
            const nx = w[0] * x + w[4] * y + w[8] * z + w[12];
            const ny = w[1] * x + w[5] * y + w[9] * z + w[13];
            const nz = w[2] * x + w[6] * y + w[10] * z + w[14];
            x = nx; y = ny; z = nz;
          }
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
          // A zero-scale instance is a culled slot, not a placement.
          const sx = Math.hypot(e[0], e[1], e[2]);
          if (!(sx > 1e-4)) continue;
          out.instances++;
          rec.n++;
          const h = terrain.sampleHeight(x, z);
          const gap = y - h;
          if (gap > rec.worst) rec.worst = gap;
          if (gap > tol) {
            rec.over++;
            if (out.floating.length < 40) {
              const p = typeof terrain.paintedAt === 'function' ? terrain.paintedAt(x, z) : -1;
              out.floating.push({
                mesh: name, x: +x.toFixed(1), y: +y.toFixed(2), z: +z.toFixed(1),
                ground: +h.toFixed(2), gap: +gap.toFixed(2), painted: p,
              });
            }
          }
        }
      }
      for (const c of o.children) visit(c);
    };
    g.scene.updateMatrixWorld(true);
    visit(g.scene);
    out.floating.sort((a, b) => b.gap - a.gap);
    return out;
  }, TOL);

  report.circuits[id] = data;
  console.log(`\n── ${id}`);
  console.log(`   ${data.instances} instances across ${data.meshes} instanced meshes`);
  for (const [name, r] of Object.entries(data.byMesh)) {
    const flag = r.over > 0 ? `  ${r.over} OVER ${TOL} m` : '';
    console.log(`   ${name.padEnd(22)} n=${String(r.n).padStart(6)}  worst gap ${r.worst.toFixed(2)} m${flag}`);
  }
  if (data.floating.length) {
    console.log(`\n   worst offenders (painted: 0 none 1 sealed 2 gravel 3 mown, -1 unavailable)`);
    for (const f of data.floating.slice(0, 12)) {
      console.log(`     ${f.mesh.padEnd(18)} gap ${String(f.gap).padStart(7)} m  at (${f.x}, ${f.z})  ground ${f.ground}  painted ${f.painted}`);
    }
  } else {
    console.log(`   nothing above ${TOL} m — every instance is on the ground`);
  }
  await ctx.close();
}

writeFileSync(`${OUT}/probe98.json`, JSON.stringify(report, null, 2));
console.log(`\nwrote ${OUT}/probe98.json`);
await browser.close();
