#!/usr/bin/env node
/**
 * circuitlab — the OFFLINE bench a new layout is designed on, before a line of
 * it is committed and long before a browser builds it.
 *
 * ── Why this exists, when probe71 already validates circuits ────────────────
 *
 * probe71 validates the layouts that are ALREADY IN `src/world/circuits.ts`.
 * That is the wrong shape for authoring: every iteration of a new circuit would
 * mean editing the shipped module, reloading it into every other agent's dev
 * server, and reading a failure back out of a validator whose job is to guard
 * the registry rather than to help you converge. The nine limits are also not
 * independent — moving one radius to fix limit 7 moves Σangle (limit 1), which
 * moves the free-straight solve (limit 4), which moves every station on the lap
 * — so authoring is a numerical search, and a search needs a bench.
 *
 * So this evaluates CANDIDATE element lists, held in `tools/candidates.mjs`,
 * against exactly the same maths the game uses.
 *
 * ── It imports the real schema. That is the whole point ────────────────────
 *
 * `integrateLayout`, `layoutClosure`, `turnCurvature` and `SCALE` are imported
 * from `/src/world/circuits.ts` through the dev server, never transcribed. An
 * offline validator that has drifted from the code it validates is worse than
 * no validator: it certifies a layout that then does not close. The candidates
 * are plain data passed INTO that module, so the only thing this file is
 * allowed to be wrong about is which numbers to try.
 *
 * That does mean it needs the dev server (vite transpiles the TS), but no GPU,
 * no game boot and no terrain — a run is about a second.
 *
 * ── What it checks ─────────────────────────────────────────────────────────
 *
 * All nine limits from the header of `circuits.ts`, plus the things a layout
 * can get wrong that are not limits at all:
 *
 *   1  Σangle exactly ±360                     6  crest ≤ MAX_VCURV ceiling
 *   2  exactly two free straights              7  min self-approach ≥ 120 m
 *   3  |det| ≥ 0.35 (free straights not ∥)     8  Chebyshev plan radius + 26 m
 *   4  both SOLVED free lengths ≥ 150 m        9  ≥ 60 m of near-straight grid
 *   5  radius·|angle|·π/180 ≥ spiral              tarmac at s ∈ [−45, 0]
 *
 *   +  Σrise = 0, or the elevation solver spreads a ramp round the lap
 *   +  the quasi-static lap and race time against RACE_TARGET_SECONDS ± 25 %
 *   +  the F1 CHARACTER measurements this task is judged on: braking events and
 *      their size, the longest full-throttle run, the slowest corner, whether a
 *      chicane exists (a direction change inside 120 m), corner count.
 *
 * Limits 6, 8 and 9 are approximations of what the built road will do — the
 * width schedule is box-blurred and clamped by `RoadPath`, and the elevation is
 * the terrain's before it is the author's — so they are reported with the
 * margin they pass by, and the live probe (`tools/probe71.mjs`) remains the
 * thing that decides. This bench exists to stop you taking a layout to the
 * browser that could never have worked, not to replace the browser.
 *
 *   node tools/circuitlab.mjs                       every candidate
 *   node tools/circuitlab.mjs --only=thornbury-night one of them
 *   node tools/circuitlab.mjs --elements            print the element table
 *   node tools/circuitlab.mjs --registered          the SHIPPED circuits too,
 *                                                   as a control: this bench
 *                                                   must agree with probe71 on
 *                                                   the two that already exist
 */
import { chromium } from 'playwright';
import { CANDIDATES } from './candidates.mjs';

const arg = (k, d) => {
  const eq = process.argv.find((v) => v.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return d;
};
const flag = (k) => process.argv.includes(`--${k}`);

const URL_ = arg('url', 'http://127.0.0.1:5199');
const ORIGIN = new URL(URL_).origin;
const ONLY = arg('only', '');

const num = (v, d = 1) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v));
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);
const mm = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;

const wanted = ONLY ? ONLY.split(',') : null;
const candidates = CANDIDATES.filter((c) => !wanted || wanted.includes(c.id));
// With no candidates under design — the normal state between features — a bare
// run reports the SHIPPED circuits rather than exiting 2 with "no candidate
// matches ''". That is the useful default: it is how you check that a change to
// the schema, or to a layout, still leaves all four legal.
const alsoRegistered = flag('registered') || CANDIDATES.length === 0;
if (!candidates.length && !alsoRegistered) {
  console.error(`no candidate matches "${ONLY}" — have: ${CANDIDATES.map((c) => c.id).join(', ')}`);
  process.exit(2);
}

// ONE launch per process — a second `chromium.launch()` in the same Node
// process comes up software-only (HANDOFF §6.10). This probe needs no GPU at
// all, but the rule is cheap to keep and the failure mode is expensive.
const browser = await chromium.launch({ headless: true, args: ['--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.route(`${ORIGIN}/__circuitlab`, (r) =>
  r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>circuitlab</title><body>' }));
await page.goto(`${ORIGIN}/__circuitlab`, { waitUntil: 'domcontentloaded' });

const results = await page.evaluate(async ([cands, alsoRegistered]) => {
  const M = await import('/src/world/circuits.ts');
  const {
    integrateLayout, layoutClosure, countCorners, SCALE, DESIGN_DS,
    CIRCUITS, getCircuitElements, RACE_TARGET_SECONDS,
  } = M;
  const DEG = Math.PI / 180;

  const all = cands.slice();
  if (alsoRegistered) {
    for (const info of CIRCUITS) {
      all.push({ id: info.id, name: info.name, laps: info.laps,
        registered: true, elements: getCircuitElements(info.id) });
    }
  }

  /**
   * Quasi-static lap: corner-limited speed from √(μg/k), then a forward
   * power/traction pass and a backward braking pass to convergence. Copied from
   * probe71 DELIBERATELY UNCHANGED — the point of the number is that it is
   * comparable with the two shipped circuits, so it has to be the same
   * comparator, coefficients and all. It is not a physics model.
   */
  const lapSim = (p, seg, k, n) => {
    const MU = 1.35, G = 9.81, VMAX = 275 / 3.6, BRAKE = 1.3 * G;
    let L = 0;
    for (let i = 0; i < n; i++) L += seg[i];
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = k[i] > 1e-6 ? Math.min(VMAX, Math.sqrt((MU * G) / k[i])) : VMAX;
    const accel = (u) => Math.min(0.95 * G, 620000 / (1350 * Math.max(12, u)));
    for (let pass = 0; pass < 8; pass++) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const lim = Math.sqrt(v[i] * v[i] + 2 * accel(v[i]) * seg[i]);
        if (v[j] > lim) v[j] = lim;
      }
      for (let i = n - 1; i >= 0; i--) {
        const j = (i + 1) % n;
        const lim = Math.sqrt(v[j] * v[j] + 2 * BRAKE * seg[i]);
        if (v[i] > lim) v[i] = lim;
      }
    }
    let t = 0;
    for (let i = 0; i < n; i++) t += seg[i] / Math.max(6, 0.5 * (v[i] + v[(i + 1) % n]));

    // Braking events: a monotone run down in the solved speed profile. The
    // DEFINING F1 RHYTHM is a long full-throttle run ending in a big one, so
    // record each event's entry and exit speed and where it happened, not just
    // how many there were.
    const events = [];
    let i2 = 0;
    while (i2 < n) {
      if (v[(i2 + 1) % n] < v[i2] - 1e-6) {
        let j = i2, lo = v[i2];
        while (j < n && v[(j + 1) % n] <= v[j] + 1e-6) { lo = Math.min(lo, v[(j + 1) % n]); j++; }
        const drop = (v[i2] - lo) * 3.6;
        if (drop > 25) {
          let s = 0;
          for (let q = 0; q < i2; q++) s += seg[q];
          // `sLow` is where the braking ENDS, i.e. the corner it was for. The
          // event's own `s` is where the driver got off the throttle, which is
          // most of a straight earlier — labelling by that named the STRAIGHT
          // as the thing being braked into on every heavy stop.
          let sLow = s;
          for (let q = i2; q < j; q++) sLow += seg[q % n];
          events.push({ s, sLow, fromKmh: v[i2] * 3.6, toKmh: lo * 3.6, dropKmh: drop });
        }
        i2 = j + 1;
      } else i2++;
    }

    // The longest CONTIGUOUS run at or near v-max: "a long full-throttle
    // straight" is a run, not a percentage. 98.5 % of v-max is the same
    // threshold probe71 uses for its pctAtVmax figure.
    let bestRun = 0, bestRunAt = 0, run = 0, runStart = 0, s = 0;
    let slowM = 0, fullM = 0;
    // Two laps' worth of scan so a run straddling s = 0 is measured whole.
    for (let i = 0; i < n * 2; i++) {
      const idx = i % n;
      if (v[idx] > 0.985 * VMAX) {
        if (run === 0) runStart = s;
        run += seg[idx];
        if (run > bestRun && run <= L) { bestRun = run; bestRunAt = runStart; }
      } else run = 0;
      if (i < n) {
        if (v[idx] < 130 / 3.6) slowM += seg[idx];
        if (v[idx] > 0.985 * VMAX) fullM += seg[idx];
      }
      s += seg[idx];
      if (i === n - 1) s = 0;
    }

    return {
      lengthKm: L / 1000, lapS: t, meanKmh: (L / t) * 3.6,
      minKmh: Math.min(...v) * 3.6, maxKmh: Math.max(...v) * 3.6,
      events, brakingEvents: events.length,
      biggestDropKmh: events.reduce((a, e) => Math.max(a, e.dropKmh), 0),
      heavyEvents: events.filter((e) => e.dropKmh >= 120).length,
      longestFullThrottleM: bestRun, longestFullThrottleAt: bestRunAt,
      pctBelow130: (100 * slowM) / L, pctAtVmax: (100 * fullM) / L,
      kmPerBrakingEvent: events.length ? L / 1000 / events.length : 0,
    };
  };

  const out = [];
  for (const cand of all) {
    const circuit = cand.elements;
    const errors = [];
    const warn = [];

    // ── limit 1 ───────────────────────────────────────────────────────────
    let angleSum = 0;
    for (const e of circuit) angleSum += e.angle ?? 0;
    const l1 = Math.abs(Math.abs(angleSum) - 360) < 1e-9;
    if (!l1) errors.push(`limit 1: Σangle = ${angleSum}°, must be exactly ±360`);

    // ── limit 5 (checked before the solve: a bad spiral poisons everything) ─
    const l5bad = [];
    for (const e of circuit) {
      if (e.angle === undefined) continue;
      const arc = (e.radius ?? 0) * Math.abs(e.angle) * DEG;
      const sp = e.spiral ?? 0;
      if (arc < sp) l5bad.push(`${e.name}: spiral ${sp} > arc ${arc.toFixed(1)}`);
    }
    if (l5bad.length) errors.push(`limit 5: ${l5bad.join('; ')}`);

    // ── limit 2 ───────────────────────────────────────────────────────────
    let freeCount = 0;
    for (const e of circuit) if (e.free && e.angle === undefined) freeCount++;
    if (freeCount !== 2) errors.push(`limit 2: ${freeCount} free straights, must be exactly 2`);

    const cl = layoutClosure(circuit);
    const p = integrateLayout(circuit, cl.lens, true);
    const n = p.x.length;

    // ── limit 3 ───────────────────────────────────────────────────────────
    if (freeCount === 2 && Math.abs(cl.det) < 0.35) {
      errors.push(`limit 3: |det| = ${Math.abs(cl.det).toFixed(3)} — free straights too near parallel`);
    }
    // ── limit 4 ───────────────────────────────────────────────────────────
    for (let i = 0; i < cl.lens.length; i++) {
      if (cl.lens[i] < 150) errors.push(`limit 4: free straight ${i} solves to ${cl.lens[i].toFixed(0)} m`);
    }

    // ── limit 6 ───────────────────────────────────────────────────────────
    {
      let fi = 0;
      for (const e of circuit) {
        const isFree = !!e.free && e.angle === undefined;
        const elemLen = e.angle !== undefined
          ? (e.radius ?? 0) * SCALE * Math.abs(e.angle) * DEG + (e.spiral ?? 0) * SCALE
          : (isFree ? (cl.lens[fi] ?? 0) : (e.straight ?? 0) * SCALE);
        if (isFree) fi++;
        const a = e.crest ?? 0;
        if (a <= 0) continue;
        const L = Math.min(elemLen, e.crestLen ?? 380);
        const maxA = 2 * 0.0016 * (L / (2 * Math.PI)) ** 2;
        if (a > maxA) {
          errors.push(`limit 6: ${e.name} crest ${a} m over ${L.toFixed(0)} m exceeds ${maxA.toFixed(2)} m`);
        }
      }
    }

    // ── geometry of the plan ──────────────────────────────────────────────
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      if (p.x[i] < minX) minX = p.x[i]; if (p.x[i] > maxX) maxX = p.x[i];
      if (p.z[i] < minZ) minZ = p.z[i]; if (p.z[i] > maxZ) maxZ = p.z[i];
    }
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    const X = new Float64Array(n), Z = new Float64Array(n);
    for (let i = 0; i < n; i++) { X[i] = p.x[i] - cx; Z[i] = p.z[i] - cz; }
    const maxAbsX = Math.max(Math.abs(minX - cx), Math.abs(maxX - cx));
    const maxAbsZ = Math.max(Math.abs(minZ - cz), Math.abs(maxZ - cz));

    const seg = new Float64Array(n);
    let planLength = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      seg[i] = Math.hypot(X[j] - X[i], Z[j] - Z[i]);
      planLength += seg[i];
    }
    const ds = planLength / n;

    // ── limit 7: nearest non-adjacent approach ────────────────────────────
    //
    // Same search probe71 makes (6 m stride, ≥ 220 m of along-track separation
    // before a pair counts), so the two agree by construction.
    let minApp = Infinity, appAt = [0, 0];
    {
      const stride = Math.max(1, Math.round(6 / ds));
      for (let i = 0; i < n; i += stride) {
        for (let j = i + stride; j < n; j += stride) {
          const gap = Math.min((j - i) * ds, planLength - (j - i) * ds);
          if (gap < 220) continue;
          const d2 = (X[i] - X[j]) ** 2 + (Z[i] - Z[j]) ** 2;
          if (d2 < minApp) { minApp = d2; appAt = [i * ds, j * ds]; }
        }
      }
    }
    const selfApproach = Math.sqrt(minApp);
    if (selfApproach < 120) {
      errors.push(`limit 7: min self-approach ${selfApproach.toFixed(0)} m at s=${appAt[0].toFixed(0)}/${appAt[1].toFixed(0)}`);
    } else if (selfApproach < 150) {
      warn.push(`limit 7 passes with only ${selfApproach.toFixed(0)} m of margin over the 120 m floor`);
    }

    // ── limit 8 ───────────────────────────────────────────────────────────
    const cheb = Math.max(maxAbsX, maxAbsZ);
    if (cheb + 26 >= 1690) errors.push(`limit 8: Chebyshev radius ${cheb.toFixed(0)} + 26 m batter ≥ 1690`);
    // probe71's live gate is tighter than the wall — match it here so a layout
    // cannot pass the bench and fail the probe.
    else if (cheb > 1500) errors.push(`limit 8: Chebyshev radius ${cheb.toFixed(0)} m over probe71's 1500 m gate`);

    // ── limit 9: the start grid needs 60 m of near-straight before s = 0 ───
    //
    // The design polyline, not the built road: `RoadPath` box-blurs the width
    // over ±26 m and clamps to [3.15, 4.30], and the spline bulges a little, so
    // this is a necessary condition rather than the final word. Read backwards
    // from the seam, which is where the grid sits.
    let gridStraightM = 0, gridMinHw = Infinity, gridMaxK = 0;
    {
      // curvature per design sample, from the polyline itself
      const head = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        head[i] = Math.atan2(X[j] - X[i], Z[j] - Z[i]);
      }
      const wrapPi = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
      const kk = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const a = (i - 1 + n) % n;
        kk[i] = wrapPi(head[i] - head[a]) / Math.max(1e-3, (seg[i] + seg[a]) * 0.5);
      }
      // walk backwards from s = 0 while the road stays near-straight (R ≥ 600 m)
      for (let step = 0; step < n; step++) {
        const i = (n - 1 - step) % n;
        if (Math.abs(kk[i]) > 1 / 600) break;
        gridStraightM += seg[i];
      }
      // and measure width / curvature over the 45 m the grid actually occupies
      let acc = 0;
      for (let step = 0; step < n && acc < 45; step++) {
        const i = (n - 1 - step) % n;
        gridMinHw = Math.min(gridMinHw, p.hw[i]);
        gridMaxK = Math.max(gridMaxK, Math.abs(kk[i]));
        acc += seg[i];
      }
      if (gridStraightM < 60) errors.push(`limit 9: only ${gridStraightM.toFixed(0)} m of near-straight before the line (needs 60)`);
      if (gridMinHw < 3.0) errors.push(`limit 9: grid half-width ${gridMinHw.toFixed(2)} m authored (needs ≥ 3.0)`);
    }

    // ── Σrise ─────────────────────────────────────────────────────────────
    const riseSum = circuit.reduce((a, e) => a + (e.rise ?? 0), 0);
    if (Math.abs(riseSum) > 1e-9) {
      errors.push(`Σrise = ${riseSum} m — must be 0 or the solver spreads a ramp round the lap`);
    }

    // ── curvature, corners and the lap sim ────────────────────────────────
    const head = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      head[i] = Math.atan2(X[j] - X[i], Z[j] - Z[i]);
    }
    const wrapPi = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
    const kAbs = new Float64Array(n), kSgn = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      const d = wrapPi(head[i] - head[a]) / Math.max(1e-3, (seg[i] + seg[a]) * 0.5);
      kSgn[i] = d; kAbs[i] = Math.abs(d);
    }
    const sim = lapSim(p, seg, kAbs, n);
    const corners = countCorners(circuit);

    // ── WHICH corners, not just how many.
    //
    // `countCorners` returns an integer, and an integer is not enough to author
    // against: it merges contiguous same-sign runs, so a corner deliberately
    // split across several elements to shape its radius profile MAY come back as
    // one — or may not, depending on how far the clothoid between two elements
    // dips below the 1/450 threshold and for how long. That is a property of the
    // spirals, not of the intent, and it is not something to reason about.
    //
    // So the runs are listed, and the list is CROSS-CHECKED against the real
    // `countCorners` return. If the two ever disagree, this reimplementation has
    // drifted from the module and the run says so rather than quietly reporting
    // a different circuit's corners.
    const runs = [];
    {
      const thr = 1 / 450;
      const MIN_LEN = 20;
      let sign = 0, runLen = 0, runStart = 0, runMinR = Infinity;
      let sAcc = 0;
      const sAt = new Float64Array(n + 1);
      for (let i = 0; i < n; i++) { sAt[i] = sAcc; sAcc += seg[i]; }
      sAt[n] = sAcc;
      for (let i = 0; i <= n; i++) {
        const b = i % n;
        const k = kSgn[b];
        const s = Math.abs(k) > thr ? Math.sign(k) : 0;
        if (s !== 0 && s === sign) {
          runLen += seg[b];
          runMinR = Math.min(runMinR, 1 / Math.abs(k));
        } else {
          if (sign !== 0 && runLen >= MIN_LEN) {
            runs.push({ s0: sAt[runStart], len: runLen, dir: sign, minR: runMinR });
          }
          sign = s;
          runLen = s !== 0 ? seg[b] : 0;
          runStart = b;
          runMinR = s !== 0 ? 1 / Math.abs(k) : Infinity;
        }
      }
    }

    // ── the element table ─────────────────────────────────────────────────
    const rows = [];
    let elemS = 0, fi2 = 0;
    for (const e of circuit) {
      const isTurn = e.angle !== undefined;
      const R = (e.radius ?? 0) * SCALE, sp = (e.spiral ?? 0) * SCALE;
      const len = isTurn ? R * Math.abs((e.angle ?? 0) * DEG) + sp
        : (e.free ? cl.lens[fi2++] : (e.straight ?? 0) * SCALE);
      rows.push({
        name: e.name, kind: isTurn ? 'turn' : (e.free ? 'FREE' : 'straight'),
        s0: Math.round(elemS), len: Math.round(len),
        R: isTurn ? Math.round(R) : null, ang: e.angle ?? null,
        vmax: isTurn ? Math.round(Math.sqrt(1.35 * 9.81 * R) * 3.6) : null,
        rise: e.rise ?? 0, hw: e.hw ?? null,
        gradePct: len > 0 ? (100 * (e.rise ?? 0)) / len : 0,
      });
      elemS += len;
    }

    // ── does it have a CHICANE? ───────────────────────────────────────────
    //
    // Defined off the ELEMENT LIST rather than the polyline, because a chicane
    // is an authoring intent: two consecutive turn elements of opposite sign,
    // each tight enough to need lifting for (R ≤ 190 m built), separated by
    // less than 120 m of anything. `countCorners` deliberately cannot see this
    // — it merges by sign and would call it two corners, which it is.
    const chicanes = [];
    for (let i = 0; i < circuit.length; i++) {
      const a = circuit[i];
      if (a.angle === undefined) continue;
      let gap = 0, j = i + 1;
      while (j < circuit.length && circuit[j].angle === undefined) {
        gap += (circuit[j].straight ?? 0) * SCALE;
        j++;
      }
      if (j >= circuit.length) break;
      const b = circuit[j];
      if (Math.sign(a.angle) === Math.sign(b.angle)) continue;
      if (gap > 120) continue;
      if ((a.radius ?? 0) * SCALE > 190 || (b.radius ?? 0) * SCALE > 190) continue;
      chicanes.push({ a: a.name, b: b.name, gapM: gap,
        rA: Math.round((a.radius ?? 0) * SCALE), rB: Math.round((b.radius ?? 0) * SCALE) });
    }

    // The tightest turn, i.e. is there a real hairpin?
    let tightest = null;
    for (const r of rows) {
      if (r.R === null) continue;
      if (!tightest || r.R < tightest.R) tightest = r;
    }

    out.push({
      id: cand.id, name: cand.name ?? cand.id, laps: cand.laps ?? 3,
      registered: !!cand.registered,
      ok: errors.length === 0, errors, warn,
      angleSum, freeCount, det: cl.det, residual: cl.residual,
      solved: cl.lens, nominal: cl.nominal,
      planLength, designPoints: n, ds, riseSum,
      extentX: maxX - minX, extentZ: maxZ - minZ, maxAbsX, maxAbsZ, cheb,
      selfApproach, selfApproachAt: appAt,
      gridStraightM, gridMinHw, gridMaxK,
      corners, cornersPerKm: (corners / planLength) * 1000,
      turns: circuit.filter((e) => e.angle !== undefined).length,
      sim, rows, chicanes, tightest, runs, runsAgree: runs.length === corners,
      raceSeconds: sim.lapS * (cand.laps ?? 3),
      raceTargetSeconds: RACE_TARGET_SECONDS,
      designDs: DESIGN_DS, scale: SCALE,
    });
  }
  return out;
}, [candidates.map((c) => ({ id: c.id, name: c.name, laps: c.laps, elements: c.elements })), alsoRegistered]);

await browser.close();

// ════════════════════════════════════════════════════════════ report

let fail = 0;
for (const c of results) {
  console.log(`\n████ ${c.name}   (${c.id})${c.registered ? '   [REGISTERED — control]' : ''}\n`);

  if (flag('elements') || !c.ok) {
    console.log(pad('   name', 26) + padL('s0', 7) + padL('len', 7) + padL('R', 6) + padL('ang', 6) +
      padL('vmax', 6) + padL('rise', 6) + padL('grade%', 8) + padL('hw', 6));
    for (const r of c.rows) {
      console.log(pad(`   ${r.name}${r.kind === 'FREE' ? ' *' : ''}`, 26) + padL(r.s0, 7) + padL(r.len, 7) +
        padL(r.R ?? '', 6) + padL(r.ang ?? '', 6) + padL(r.vmax ?? '', 6) +
        padL(r.rise, 6) + padL(num(r.gradePct, 1), 8) + padL(r.hw ?? '', 6));
    }
    console.log('   * = free straight; its length is SOLVED and is invariant to the authored value');
    console.log('');
  }

  // ── A REGISTERED CIRCUIT IS THE CALIBRATION, NOT THE SUBJECT.
  //
  // `--registered` exists so this bench can be checked against layouts that
  // demonstrably work, and the first run of it found something: ASHCOMBE GP
  // FAILS LIMIT 9 AS AUTHORED — 32 m of near-straight before the line where the
  // limit asks for 60, on 3.75 m of authored half-width. That is not a bug in
  // the GP and it is not a bug here. `circuits.ts` says so in as many words
  // ("the GP grid sits on T12's exit clothoid"), and the gate that decides the
  // question is on the BUILT road, where `RoadPath`'s ±26 m box blur and the
  // [3.15, 4.30] clamp pull the width back up — probe71 measures
  // `gridMinHalfWidth ≥ 2.92` there and the GP passes it.
  //
  // So the incumbent is reported and not gated. Gating it would report a
  // shipped circuit as broken, which is a bug in the test; silently loosening
  // the check to 32 m so everything passes would delete the only reason the
  // check exists. A new layout still has to clear 60 m, because a new layout
  // has no shipped evidence behind it.
  const L = (n, ok, detail) => {
    if (!ok && !c.registered) fail++;
    const tag = ok ? 'PASS' : c.registered ? '····' : 'FAIL';
    console.log(`   ${tag}  ${pad(n, 34)} ${detail}` +
      (!ok && c.registered ? '   [incumbent — reported, not gated]' : ''));
  };
  L('limit 1  Σangle', Math.abs(Math.abs(c.angleSum) - 360) < 1e-9,
    `${c.angleSum}°  (${c.angleSum > 0 ? 'ANTICLOCKWISE' : 'clockwise'})`);
  L('limit 2  free straights', c.freeCount === 2, `${c.freeCount}`);
  L('limit 3  |det|', Math.abs(c.det) >= 0.35, `${num(Math.abs(c.det), 3)}  (floor 0.35)`);
  L('limit 4  solved free lengths', c.solved.every((x) => x >= 150),
    `${c.solved.map((x) => num(x, 0)).join(' , ')} m   authored ${c.nominal.map((x) => num(x, 0)).join(' , ')}` +
    `  → adjust ${c.solved.map((x, i) => num(x - c.nominal[i], 0)).join(' , ')}`);
  L('limit 5  spiral ≤ arc', !c.errors.some((e) => e.startsWith('limit 5')), `${c.turns} turn elements`);
  L('limit 6  crest ≤ MAX_VCURV', !c.errors.some((e) => e.startsWith('limit 6')), '');
  L('limit 7  min self-approach', c.selfApproach >= 120,
    `${num(c.selfApproach, 0)} m at s=${num(c.selfApproachAt[0], 0)}/${num(c.selfApproachAt[1], 0)}  (floor 120)`);
  L('limit 8  Chebyshev plan radius', c.cheb <= 1500,
    `${num(c.cheb, 0)} m  (probe71 gate 1500, wall 1690)   extent ${num(c.extentX, 0)}×${num(c.extentZ, 0)} m`);
  L('limit 9  grid straight before s=0', c.gridStraightM >= 60 && c.gridMinHw >= 3.0,
    `${num(c.gridStraightM, 0)} m of R≥600 m, hw ${num(c.gridMinHw, 2)} m authored`);
  L('Σrise', Math.abs(c.riseSum) < 1e-9, `${c.riseSum} m`);

  const s = c.sim;
  const okRace = c.raceSeconds >= c.raceTargetSeconds * 0.75 && c.raceSeconds <= c.raceTargetSeconds * 1.25;
  L('race length', okRace,
    `${c.laps} × ${mm(s.lapS)} = ${mm(c.raceSeconds)}  (target ${mm(c.raceTargetSeconds)} ±25 %)`);

  console.log('');
  console.log(`   plan ${num(c.planLength / 1000, 3)} km   ${c.designPoints} points @ ${num(c.ds, 2)} m` +
    `   ${c.turns} turn elements → ${c.corners} corners (${num(c.cornersPerKm, 2)} /km)`);
  console.log(`   lap ${mm(s.lapS)}   mean ${num(s.meanKmh, 0)} km/h   slowest ${num(s.minKmh, 0)} km/h` +
    `   ${num(s.pctAtVmax, 0)} % at v-max   ${num(s.pctBelow130, 0)} % below 130`);
  console.log(`   longest full-throttle run ${num(s.longestFullThrottleM, 0)} m` +
    ` (from s=${num(s.longestFullThrottleAt, 0)})`);
  console.log(`   ${s.brakingEvents} braking events, ${s.heavyEvents} of them ≥120 km/h;` +
    ` biggest ${num(s.biggestDropKmh, 0)} km/h; one per ${num(s.kmPerBrakingEvent, 2)} km`);
  for (const e of s.events.filter((x) => x.dropKmh >= 90).sort((a, b) => b.dropKmh - a.dropKmh).slice(0, 6)) {
    const at = c.rows.slice().reverse().find((r) => r.s0 <= e.sLow);
    console.log(`        brake at s=${padL(num(e.s, 0), 5)}  ${padL(num(e.fromKmh, 0), 4)} → ${padL(num(e.toKmh, 0), 3)} km/h` +
      `  (−${num(e.dropKmh, 0)})  over ${padL(num(e.sLow - e.s, 0), 4)} m   into ${at ? at.name : '?'}`);
  }
  if (c.tightest) {
    console.log(`   tightest corner: ${c.tightest.name}  R ${c.tightest.R} m,` +
      ` ${c.tightest.ang}°, ~${c.tightest.vmax} km/h`);
  }
  if (!c.runsAgree) {
    fail++;
    console.log(`   FAIL  the corner-run lister found ${c.runs.length} where countCorners()` +
      ` returns ${c.corners} — this file's copy of the merge rule has DRIFTED from circuits.ts`);
  }
  if (flag('corners')) {
    console.log('   corners as the menu counts them (merged runs of one sign, R < 450 m, ≥ 20 m):');
    console.log('            ' + pad('#', 4) + pad('at s', 8) + pad('length', 9) +
      pad('turn', 7) + pad('R min', 8) + 'elements it OVERLAPS (two names is not a merge)');
    for (let i = 0; i < c.runs.length; i++) {
      const r = c.runs[i];
      const spans = c.rows.filter((row) => row.R !== null &&
        row.s0 + row.len > r.s0 && row.s0 < r.s0 + r.len).map((row) => row.name);
      console.log('            ' + pad(i + 1, 4) + pad(num(r.s0, 0), 8) + pad(num(r.len, 0) + ' m', 9) +
        pad(r.dir > 0 ? 'left' : 'right', 7) + pad(num(r.minR, 0) + ' m', 8) + spans.join(' + '));
    }
  }
  console.log(`   chicanes: ${c.chicanes.length ? c.chicanes.map((x) => `${x.a}↔${x.b} (R${x.rA}/R${x.rB}, ${num(x.gapM, 0)} m apart)`).join('; ') : 'NONE'}`);

  for (const w of c.warn) console.log(`   note: ${w}`);
  if (!c.ok) {
    console.log('');
    for (const e of c.errors) console.log(`   ✗ ${e}`);
  }
}

console.log(`\n${fail === 0 ? '  ALL CANDIDATES VALID' : `  ${fail} CHECK(S) FAILED`}\n`);
process.exit(fail === 0 ? 0 : 1);
