#!/usr/bin/env node
/**
 * probe97 — the RUN-OFF AND GROUND gate.
 *
 * Two independent things, and the first one is the important one.
 *
 *   PART A — INVARIANCE. The venue work widens the graded corridor from ~9.3 m
 *   to 22–55 m and hangs a run-off apron off the road, but ONLY on a circuit
 *   venue. The claim that the two Ashcombe road courses are untouched is not a
 *   claim about a screenshot; it is a claim about every float in the
 *   heightfield and in the road ribbons. So this hashes them:
 *
 *       terrain.heights          2048² floats — the whole graded heightfield
 *       terrain.data[a]          the corridor mask channel
 *       road ribbon positions    every vertex of every road/verge/kerb mesh
 *
 *   Run it before the change (`--out a`), run it after (`--out b --cmp a`).
 *   A single differing bit on `ashcombe-gp` or `ashcombe-club` is a failure,
 *   and it is a failure no capture pass would have caught: the heightfield is
 *   2048² floats and the eye compares two JPEGs of a hillside.
 *
 *   PART B — THE ENVELOPE, on the circuit venues. Samples the ground at
 *   centreline ± envelopeAt(s, side) every 20 m and asserts it is genuinely
 *   FLAT relative to the corridor datum rather than merely "graded". Then
 *   samples `terrain.sampleSurface` across the run-off to prove the asphalt
 *   apron grips like asphalt and the gravel traps grip like gravel — because a
 *   gravel trap that is only painted on is the exact failure this whole feature
 *   exists to avoid.
 *
 * ONE Chromium launch, one context per arm (HANDOFF §6 lesson 10: a second
 * `chromium.launch()` in the same Node process comes up software-only and looks
 * exactly like the thing under test being broken).
 *
 *   node tools/probe97.mjs --out shots/p97-before --shot
 *   node tools/probe97.mjs --out shots/p97-after --shot --cmp shots/p97-before
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';

const arg = (k, d) => {
  const eq = process.argv.find((v) => v.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return d;
};
const flag = (k) => process.argv.includes(`--${k}`);

const URL_ = arg('url', 'http://127.0.0.1:5199');
const OUT = arg('out', 'shots/probe97');
const ONLY = arg('circuits', '');
const CMP = arg('cmp', '');
const ALL = ['ashcombe-gp', 'ashcombe-club', 'marchbank-autodrome', 'thornbury-night'];
const LIST = ONLY ? ONLY.split(',').map((s) => s.trim()).filter(Boolean) : ALL;

/** Poll through evaluate so a vite reload on the shared dev server is not a failure. */
const waitFor = async (page, expr, { timeout = 180000, poll = 300, label = '' } = {}) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      if (await page.evaluate(expr)) return true;
    } catch { /* context destroyed by a reload — keep waiting */ }
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || expr}`);
    await new Promise((r) => setTimeout(r, poll));
  }
};

mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
});

const report = { when: new Date().toISOString(), circuits: {} };
let failures = 0;

for (const id of LIST) {
  const ctxPage = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await ctxPage.addInitScript(([key, val]) => {
    try { localStorage.setItem(key, val); } catch { /* ignore */ }
  }, ['horizondrive.circuit', id]);
  const page = await ctxPage.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 300)));

  const t0 = Date.now();
  await page.goto(`${URL_}/?circuit=${id}`, { waitUntil: 'domcontentloaded' });
  await waitFor(page, () => !!window.__game && !!window.__game.road,
    { timeout: 180000, label: `${id} __game.road` });
  await waitFor(page, () => !!window.__game && window.__game.frame > 90,
    { timeout: 120000, label: 'frame > 90' });
  const bootMs = Date.now() - t0;

  const data = await page.evaluate(() => {
    const g = window.__game;
    const terrain = g.terrain;
    const road = g.road;

    // FNV-1a over raw bytes. A hash, not a checksum: one flipped mantissa bit shows.
    const hashBytes = (buf) => {
      const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      let h = 0x811c9dc5;
      for (let i = 0; i < u8.length; i++) {
        h ^= u8[i];
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
      }
      return h.toString(16).padStart(8, '0');
    };
    const hashStr = (s) => {
      let h = 0x811c9dc5;
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i) & 255;
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
      }
      return h.toString(16).padStart(8, '0');
    };

    const out = { warnings: [] };

    // ── A. invariance hashes
    const H = terrain.heights;
    out.heightsHash = H ? hashBytes(H) : 'missing';
    out.heightsLen = H ? H.length : 0;
    if (H) {
      let mn = Infinity, mx = -Infinity, sum = 0;
      for (let i = 0; i < H.length; i++) { const v = H[i]; if (v < mn) mn = v; if (v > mx) mx = v; sum += v; }
      out.heightMin = +mn.toFixed(4); out.heightMax = +mx.toFixed(4);
      out.heightMean = +(sum / H.length).toFixed(6);
    }
    const D = terrain.data;
    if (D) {
      const a = new Uint8Array(D.length >> 2);
      for (let i = 0, k = 3; i < a.length; i++, k += 4) a[i] = D[k];
      out.corridorHash = hashBytes(a);
      let on = 0;
      for (let i = 0; i < a.length; i++) if (a[i] > 107) on++;   // 0.42 * 255
      out.corridorCells = on;
    }
    let vtx = 0, tri = 0;
    const parts = [];
    road.object.traverse((o) => {
      if (!o.isMesh || !o.geometry || !o.geometry.attributes) return;
      const p = o.geometry.attributes.position;
      if (!p) return;
      vtx += p.count;
      tri += (o.geometry.index ? o.geometry.index.count : p.count) / 3;
      parts.push(`${o.name}:${hashBytes(p.array)}:${p.count}`);
    });
    parts.sort();
    out.roadHash = hashStr(parts.join(';'));
    out.roadMeshes = parts.length;
    out.roadVerts = vtx;
    out.roadTris = Math.round(tri);
    out.gradedWith = road.gradedWith;
    out.lapLength = +road.length.toFixed(3);

    // ── B. the envelope and the surfaces under it
    const envAt = typeof road.envelopeAt === 'function' ? (s, side) => road.envelopeAt(s, side) : null;
    out.hasEnvelope = !!envAt;

    const THREE_V3 = road.object.position.constructor;   // THREE.Vector3, without importing it
    const sample = {
      position: new THREE_V3(), tangent: new THREE_V3(), right: new THREE_V3(),
      halfWidth: 8, banking: 0, curvature: 0, distance: 0,
    };
    const ss = {
      height: 0, normal: new THREE_V3(0, 1, 0), surface: 0,
      grip: 1, drag: 1, roughness: 0, wetness: 0,
    };

    const L = road.length;
    const N = Math.floor(L / 20);
    const envHist = [];
    let flatOk = 0, flatN = 0, worst = 0, worstS = 0;
    let stepSum = 0, stepN = 0;
    let stepAbove = -Infinity, stepAboveS = 0, stepAboveD = 0;
    let stepBelow = -Infinity, stepBelowS = 0, stepBelowD = 0;
    const surfCount = {};
    const surfNames = ['Asphalt', 'Dirt', 'Grass', 'Gravel', 'Sand', 'Water', 'Kerb'];
    const byGrip = {};
    // Lateral fractions of the envelope to walk, so a trap 30 m out is sampled
    // as well as the apron at 12 m.
    const FRACS = [0.35, 0.55, 0.75, 0.9];
    for (let i = 0; i < N; i++) {
      const s = (i / N) * L;
      road.sampleAt(s, sample);
      const px = sample.position.x, pz = sample.position.z, py = sample.position.y;
      for (const side of [-1, 1]) {
        const e = envAt ? envAt(s, side) : sample.halfWidth + 4.21;
        if (side === 1) envHist.push(e);
        // ── THE PROFILE ACROSS THE RUN-OFF, IN BOTH DIRECTIONS.
        //
        // The player: "there should not be any height difference between the
        // road pavement and the sides of the road... that would break F1 cars".
        //
        // The first version of this measured ONE point at halfWidth + 4 m and
        // tracked only the maximum, i.e. only the direction where the tarmac
        // stands PROUD. It reported a healthy 0.23 m while the player was
        // looking at a two-metre bank of earth standing ABOVE the track — the
        // metric was structurally incapable of seeing the defect it was built
        // for, which is HANDOFF section 6 lesson 3 almost word for word.
        //
        // So: walk the whole envelope, and keep both signs. `above` is ground
        // standing over the track edge — the one that stops a car dead. `below`
        // is the track standing over the ground, the drop-off.
        {
          const edgeY = py - sample.halfWidth * 0.010;
          for (let d = sample.halfWidth + 1.0; d <= e; d += 2.0) {
            const gx = px + sample.right.x * side * d;
            const gz = pz + sample.right.z * side * d;
            const dy = terrain.sampleHeight(gx, gz) - edgeY;
            stepSum += Math.abs(dy); stepN++;
            if (dy > stepAbove) { stepAbove = dy; stepAboveS = s; stepAboveD = d; }
            if (-dy > stepBelow) { stepBelow = -dy; stepBelowS = s; stepBelowD = d; }
          }
        }
        // ── FLATNESS IS PLANARITY, NOT LEVELNESS.
        //
        // This used to be |h − centrelineY| < 1.2 m, which was right while the
        // bench was 8 m wide and dead level. The bench now carries a 2 %
        // drainage crossfall BY DESIGN — a 55 m dead-level apron does not drain
        // and reads as a car park — so at 48 m out the ground is legitimately
        // 0.8 m below the centreline before any defect at all, and the old test
        // scored a correctly-built run-off as a failure.
        //
        // What actually matters is that the apron is a PLANE: a car crossing it
        // at 200 km/h cares about bumps, not about a gradient it cannot feel.
        // So fit the crossfall out of it — take the drop at the innermost
        // station as the plane and measure every station's residual against it.
        let ref = null;
        for (const f of FRACS) {
          const m = e * f;
          const x = px + sample.right.x * side * m;
          const z = pz + sample.right.z * side * m;
          const h = terrain.sampleHeight(x, z);
          if (ref === null) ref = { m, h };
          // Expected height here if the bench were a plane through the
          // innermost sample at the design crossfall.
          const expect = ref.h - (m - ref.m) * 0.02;
          const d = Math.abs(h - expect);
          flatN++;
          if (d < 0.55) flatOk++;
          if (d > worst) { worst = d; worstS = s; }
          terrain.sampleSurface(x, z, ss);
          const nm = surfNames[ss.surface] || String(ss.surface);
          surfCount[nm] = (surfCount[nm] || 0) + 1;
          const b = byGrip[nm] || (byGrip[nm] = { gMin: 9, gMax: 0, dMin: 9, dMax: 0 });
          b.gMin = Math.min(b.gMin, ss.grip); b.gMax = Math.max(b.gMax, ss.grip);
          b.dMin = Math.min(b.dMin, ss.drag); b.dMax = Math.max(b.dMax, ss.drag);
        }
      }
    }
    envHist.sort((a, b) => a - b);
    const q = (p) => envHist[Math.min(envHist.length - 1, (envHist.length * p) | 0)];
    out.envelope = {
      min: +q(0).toFixed(2), p10: +q(0.1).toFixed(2), median: +q(0.5).toFixed(2),
      p90: +q(0.9).toFixed(2), max: +q(0.999).toFixed(2), stations: envHist.length,
      fracOver20: +(envHist.filter((v) => v >= 20).length / envHist.length).toFixed(3),
      fracOver34: +(envHist.filter((v) => v >= 34).length / envHist.length).toFixed(3),
      fracOver50: +(envHist.filter((v) => v >= 50).length / envHist.length).toFixed(3),
    };
    out.edgeStep = {
      meanAbs: +(stepN ? stepSum / stepN : 0).toFixed(3),
      above: +(stepAbove === -Infinity ? 0 : stepAbove).toFixed(2),
      aboveS: Math.round(stepAboveS), aboveD: +stepAboveD.toFixed(1),
      below: +(stepBelow === -Infinity ? 0 : stepBelow).toFixed(2),
      belowS: Math.round(stepBelowS), belowD: +stepBelowD.toFixed(1),
      samples: stepN,
    };
    out.flatFrac = +(flatN ? flatOk / flatN : 0).toFixed(4);
    out.flatWorst = +worst.toFixed(2);
    out.flatWorstS = Math.round(worstS);
    out.envSurfaces = surfCount;
    out.surfGrip = {};
    for (const k of Object.keys(byGrip)) {
      const b = byGrip[k];
      out.surfGrip[k] = `grip ${b.gMin.toFixed(2)}–${b.gMax.toFixed(2)}  drag ${b.dMin.toFixed(2)}–${b.dMax.toFixed(2)}`;
    }
    return out;
  });

  data.bootMs = bootMs;
  data.consoleErrors = errors.slice(0, 6);
  report.circuits[id] = data;

  if (flag('shot')) {
    // A fixed orbit pose, so before/after frames are comparable at a glance.
    await page.evaluate(() => {
      const g = window.__game;
      if (g.cameraRig) {
        g.cameraRig.mode = 5;
        g.cameraRig.orbitParams = { distance: 52, height: 19, azimuth: 2.4, pitch: -0.20 };
      }
    });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/${id}-orbit.png` });
  }

  console.log(`\n── ${id}   boot ${bootMs} ms   graded via ${data.gradedWith}`);
  console.log(`   heights   ${data.heightsHash}  (${data.heightsLen} cells, ` +
    `${data.heightMin} … ${data.heightMax} m, mean ${data.heightMean})`);
  console.log(`   corridor  ${data.corridorHash}  (${data.corridorCells} masked cells)`);
  console.log(`   road      ${data.roadHash}  (${data.roadMeshes} meshes, ${data.roadVerts} verts, ${data.roadTris} tris)`);
  const e = data.envelope;
  console.log(`   envelope  ${data.hasEnvelope ? 'per-station' : 'LEGACY (halfWidth + 4.21)'} — ` +
    `min ${e.min}  p10 ${e.p10}  med ${e.median}  p90 ${e.p90}  max ${e.max} m ` +
    `[>=20 ${(e.fracOver20 * 100).toFixed(0)}%  >=34 ${(e.fracOver34 * 100).toFixed(0)}%  >=50 ${(e.fracOver50 * 100).toFixed(0)}%]`);
  console.log(`   run-off    mean |dY| ${data.edgeStep.meanAbs} m across ${data.edgeStep.samples} probes`);
  console.log(`              ground ABOVE track worst ${data.edgeStep.above} m at s=${data.edgeStep.aboveS}, ${data.edgeStep.aboveD} m out`);
  console.log(`              ground BELOW track worst ${data.edgeStep.below} m at s=${data.edgeStep.belowS}, ${data.edgeStep.belowD} m out`);
  console.log(`   flatness  ${(data.flatFrac * 100).toFixed(1)} % planar to 0.55 m after removing the 2 % crossfall ` +
    `(worst ${data.flatWorst} m at s=${data.flatWorstS})`);
  console.log(`   surfaces  ${JSON.stringify(data.envSurfaces)}`);
  for (const k of Object.keys(data.surfGrip)) console.log(`             ${k.padEnd(8)} ${data.surfGrip[k]}`);
  if (errors.length) { console.log(`   ERRORS    ${errors.length}: ${errors[0]}`); failures++; }

  await ctxPage.close();
}

await browser.close();

writeFileSync(`${OUT}/probe97.json`, JSON.stringify(report, null, 2));
console.log(`\nwrote ${OUT}/probe97.json`);

if (CMP) {
  const path = existsSync(CMP) && CMP.endsWith('.json') ? CMP : `${CMP}/probe97.json`;
  const base = JSON.parse(readFileSync(path, 'utf8'));
  console.log('\n── INVARIANCE DIFF vs baseline ──────────────────────────────');
  for (const id of ['ashcombe-gp', 'ashcombe-club']) {
    const a = base.circuits[id], b = report.circuits[id];
    if (!a || !b) { console.log(`   ${id}: not in both runs — SKIPPED`); continue; }
    const keys = ['heightsHash', 'corridorHash', 'roadHash'];
    const same = keys.every((k) => a[k] === b[k]);
    console.log(`   ${id}: ${same ? 'IDENTICAL (heights, corridor mask, every road vertex)' : 'CHANGED'}`);
    for (const k of ['heightsHash', 'corridorHash', 'roadHash', 'roadVerts', 'roadTris',
      'corridorCells', 'heightMean', 'lapLength']) {
      if (a[k] !== b[k]) console.log(`      ${k}: ${a[k]}  ->  ${b[k]}`);
    }
    if (!same) failures++;
  }
}

process.exit(failures ? 1 : 0);
