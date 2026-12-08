#!/usr/bin/env node
/**
 * probe99 — CAN THE CAR REACH GROUND THAT IS HIGHER THAN THE TRACK?
 *
 * The player is looking at a screenshot of the car parked on a flat plateau
 * roughly two metres ABOVE the racing surface, with a near-vertical grass face
 * between it and the track. probe97 scans the graded envelope and reports at
 * most 0.62 m of rise anywhere in it, so whatever he is standing on is NOT the
 * run-off — it is the cut/fill batter beyond it, or natural ground beyond that.
 *
 * Which makes this a CONTAINMENT question, not a grading one: the barrier is
 * supposed to stop the car at the bench edge. So walk outward from the tarmac
 * at every station and answer three things in one pass:
 *
 *   · where does the barrier actually stand, per side (asked of the physics
 *     hand-off `props.queryBarriers`, not of any constant);
 *   · how high does the ground get INSIDE that barrier — the part the car can
 *     legitimately reach;
 *   · how high does it get outside it, which is what the player is on and which
 *     only matters if the barrier is missing or the car got past it.
 *
 * A station with a big rise INSIDE the barrier is a grading defect. A station
 * with no barrier at all is a containment defect. They have different owners
 * and the frame cannot tell them apart, which is the whole reason for this.
 *
 *   node tools/probe99.mjs --circuit marchbank-autodrome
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
const OUT = arg('out', 'shots/probe99');
const LIST = arg('circuit', 'marchbank-autodrome').split(',').map((s) => s.trim());
const REACH = +arg('reach', '70');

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
const report = { when: new Date().toISOString(), reach: REACH, circuits: {} };

for (const id of LIST) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await ctx.addInitScript(([k, v]) => {
    try { localStorage.setItem(k, v); } catch { /* ignore */ }
  }, ['horizondrive.circuit', id]);
  const page = await ctx.newPage();
  await page.goto(`${URL_}/?circuit=${id}`, { waitUntil: 'domcontentloaded' });
  await waitFor(page, () => !!window.__game && !!window.__game.road, { label: 'road' });
  await waitFor(page, () => window.__game.frame > 90, { label: 'frame > 90' });

  const data = await page.evaluate((reach) => {
    const g = window.__game;
    const terrain = g.terrain, road = g.road, props = g.props;
    const V3 = road.object.position.constructor;
    const sample = {
      position: new V3(), tangent: new V3(), right: new V3(),
      halfWidth: 8, banking: 0, curvature: 0, distance: 0,
    };
    const envAt = typeof road.envelopeAt === 'function' ? (s, sd) => road.envelopeAt(s, sd) : null;
    const hasQ = props && typeof props.queryBarriers === 'function';
    const scratch = [];
    for (let i = 0; i < 64; i++) scratch.push({ x1: 0, z1: 0, x2: 0, z2: 0, height: 0, restitution: 0 });

    /** Lateral offset of the nearest barrier to a point, or null. */
    const barrierAt = (x, z) => {
      if (!hasQ) return null;
      const n = props.queryBarriers(x, z, 6, scratch);
      let best = null;
      for (let k = 0; k < n; k++) {
        const b = scratch[k];
        const mx = (b.x1 + b.x2) * 0.5, mz = (b.z1 + b.z2) * 0.5;
        const d = Math.hypot(mx - x, mz - z);
        if (best === null || d < best) best = d;
      }
      return best;
    };

    const L = road.length;
    const N = Math.floor(L / 10);
    const out = {
      lap: +L.toFixed(1), stations: N, hasQuery: hasQ, hasEnv: !!envAt,
      noBarrier: 0, worstInside: [], worstOutside: [],
    };
    for (let i = 0; i < N; i++) {
      const s = (i / N) * L;
      road.sampleAt(s, sample);
      const px = sample.position.x, pz = sample.position.z;
      const edgeY = sample.position.y - sample.halfWidth * 0.010;
      for (const side of [-1, 1]) {
        const env = envAt ? envAt(s, side) : sample.halfWidth + 4.21;
        // Find the barrier by probing along the ray — queryBarriers is a radius
        // search, so walk out and take the first hit.
        let barrierD = null;
        for (let d = sample.halfWidth; d <= reach; d += 2) {
          const x = px + sample.right.x * side * d;
          const z = pz + sample.right.z * side * d;
          const hit = barrierAt(x, z);
          if (hit !== null && hit < 3.5) { barrierD = d; break; }
        }
        if (barrierD === null) out.noBarrier++;
        const limit = barrierD === null ? reach : barrierD;
        let riseIn = -Infinity, riseInD = 0, riseOut = -Infinity;
        for (let d = sample.halfWidth + 1; d <= reach; d += 1.5) {
          const x = px + sample.right.x * side * d;
          const z = pz + sample.right.z * side * d;
          const dy = terrain.sampleHeight(x, z) - edgeY;
          if (d <= limit) { if (dy > riseIn) { riseIn = dy; riseInD = d; } }
          else if (dy > riseOut) riseOut = dy;
        }
        const rec = {
          s: Math.round(s), side, env: +env.toFixed(1),
          barrier: barrierD === null ? null : +barrierD.toFixed(1),
          riseIn: +(riseIn === -Infinity ? 0 : riseIn).toFixed(2), riseInD: +riseInD.toFixed(1),
          riseOut: +(riseOut === -Infinity ? 0 : riseOut).toFixed(2),
        };
        out.worstInside.push(rec);
      }
    }
    // ── Why is a barrier missing? Ask the collider set directly at the four
    //    worst stations, with a scratch far larger than the physics one, so a
    //    saturating query is distinguishable from an absent barrier.
    out.audit = [];
    const big = [];
    for (let i = 0; i < 4096; i++) big.push({ x1: 0, z1: 0, x2: 0, z2: 0, height: 0, restitution: 0 });
    for (const st of [1201, 1231, 4603, 4633]) {
      road.sampleAt(st, sample);
      const px = sample.position.x, pz = sample.position.z;
      const env = envAt ? envAt(st, -1) : 0;
      const wantD = Math.max(sample.halfWidth + 4, env - 0.9);
      const x = px + sample.right.x * -1 * wantD;
      const z = pz + sample.right.z * -1 * wantD;
      const n64 = hasQ ? props.queryBarriers(x, z, 8, scratch) : -1;
      const nBig = hasQ ? props.queryBarriers(x, z, 8, big) : -1;
      let nearest = Infinity;
      for (let k = 0; k < nBig; k++) {
        const b = big[k];
        const mx = (b.x1 + b.x2) * 0.5, mz = (b.z1 + b.z2) * 0.5;
        nearest = Math.min(nearest, Math.hypot(mx - x, mz - z));
      }
      out.audit.push({
        s: st, env: +env.toFixed(1), wantD: +wantD.toFixed(1),
        withScratch64: n64, withScratch4096: nBig,
        nearestSegment: nearest === Infinity ? null : +nearest.toFixed(2),
      });
    }
    out.totalBarriers = props && props.barriers ? props.barriers.length : -1;
    out.worstInside.sort((a, b) => b.riseIn - a.riseIn);
    out.worstOutside = out.worstInside.slice().sort((a, b) => b.riseOut - a.riseOut).slice(0, 8);
    out.worstInside = out.worstInside.slice(0, 12);
    return out;
  }, REACH);

  report.circuits[id] = data;
  console.log(`\n── ${id}   lap ${data.lap} m, ${data.stations} stations`);
  console.log(`   barrier query available: ${data.hasQuery}   envelope published: ${data.hasEnv}`);
  console.log(`   station-sides with NO barrier found within ${REACH} m: ${data.noBarrier}`);
  if (data.audit) {
    console.log(`\n   AUDIT at the four barrier-less stations (total colliders ${data.totalBarriers}):`);
    for (const a of data.audit) {
      console.log(`     s=${a.s}  env ${a.env} m, barrier wanted at ${a.wantD} m`
        + `   query returned ${a.withScratch64} (scratch 64) / ${a.withScratch4096} (scratch 4096)`
        + `   nearest segment ${a.nearestSegment === null ? 'NONE AT ALL' : a.nearestSegment + ' m'}`);
    }
  }
  console.log(`\n   worst ground RISE INSIDE the barrier (this is reachable ground):`);
  for (const r of data.worstInside) {
    console.log(`     s=${String(r.s).padStart(5)} side ${r.side > 0 ? '+r' : '-r'}  rise ${String(r.riseIn).padStart(6)} m at ${r.riseInD} m out`
      + `   env ${r.env} m   barrier ${r.barrier === null ? 'NONE' : r.barrier + ' m'}`);
  }
  console.log(`\n   worst rise OUTSIDE the barrier (only reachable if containment failed):`);
  for (const r of data.worstOutside) {
    console.log(`     s=${String(r.s).padStart(5)} side ${r.side > 0 ? '+r' : '-r'}  rise ${String(r.riseOut).padStart(6)} m`
      + `   barrier ${r.barrier === null ? 'NONE' : r.barrier + ' m'}`);
  }
  await ctx.close();
}

writeFileSync(`${OUT}/probe99.json`, JSON.stringify(report, null, 2));
console.log(`\nwrote ${OUT}/probe99.json`);
await browser.close();
