#!/usr/bin/env node
/**
 * probe71 — circuit layout validator, offline and live.
 *
 * A layout that does not close fails SILENTLY. `layoutClosure` solves two
 * `free` straights for exact position closure, and every way of breaking that
 * solve — fewer or more than two free straights, two free straights too near
 * parallel, a solved length that hits the `Math.max(80, …)` clamp, a spiral
 * longer than its own arc — produces a plausible-looking road with a
 * several-hundred-metre tear at s=0 rather than an error. Nothing downstream
 * notices: progress, the AI racing line, the grid and the minimap all inherit
 * it looking entirely reasonable. `circuitReport().closureResidual` is the
 * PRE-solve residual and proves nothing about any of this.
 *
 * So this probe does two independent things.
 *
 *   PART A — offline. Imports the REAL `src/world/circuits.ts` through the dev
 *   server into a blank same-origin page (no game boot, ~1 s) and runs the
 *   schema checks plus a quasi-static lap simulation on the design polyline.
 *   Importing the live module rather than transcribing it is the point: an
 *   offline validator that has drifted from the code it validates is worse than
 *   no validator, and this one cannot drift.
 *
 *   PART B — live. Boots the game once per circuit with the selection seeded
 *   into localStorage before any script runs, reads `road.layoutStats()` (which
 *   measures cut/fill against the PRE-GRADING terrain profile the design
 *   retains — see the comment on that method), then drives the capture
 *   harness's autopilot until it either completes a full lap or fails, and
 *   reports lap time, fps, off-track metres and console errors.
 *
 * A circuit that does not close, self-intersects, or that the autopilot cannot
 * lap is not done.
 *
 *   node tools/probe71.mjs                       (dev server on :5199)
 *   node tools/probe71.mjs --offline             (part A only, no GPU needed)
 *   node tools/probe71.mjs --circuits=ashcombe-club --laps=1
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';

/**
 * Accepts BOTH `--k=v` and `--k v`.
 *
 * tools/ has two conventions — the probes use `--k=v`, `capture.mjs` uses
 * `--k v` — and this file was written against the first while being invoked in
 * the style of the second, so `--out <dir>` silently parsed as the default and
 * every run's JSON report was quietly not written. The console output looked
 * perfect throughout. Taking both forms is two extra lines and removes the
 * whole class of mistake.
 */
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
const ONLY = arg('circuits', '');
// Sim seconds. The autopilot is deliberately slow (A_LAT 5.0 against a car that
// pulls 1.33 g) because it must be boringly reliable, not fast — 10 km of GP at
// its pace is ~4 minutes.
const LAP_TIMEOUT = Number(arg('lapTimeout', '480'));
const OUT = arg('out', '');

/**
 * Poll a predicate in the page, tolerating navigations.
 *
 * `page.waitForFunction` throws outright when the execution context is
 * destroyed under it, and this probe runs against a SHARED dev server while
 * other agents are editing — a vite full-reload lands mid-wait routinely and is
 * not a failure of the thing being measured. Polling through `evaluate` in a
 * try/catch turns "the page reloaded" back into "keep waiting", which is what
 * it actually means.
 */
const waitFor = async (page, expr, { timeout = 180000, poll = 300, label = '' } = {}) => {
  const deadline = Date.now() + timeout;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      if (await page.evaluate(expr)) return true;
    } catch (e) {
      lastErr = String(e.message || e).slice(0, 120);
    }
    await new Promise((r) => setTimeout(r, poll));
  }
  throw new Error(`timed out waiting for ${label || expr}${lastErr ? ` (last: ${lastErr})` : ''}`);
};

/**
 * THE SIGHT RESTRICTION EACH LAYOUT IS SOLD ON, AND WHERE TO LOOK FOR IT.
 *
 * `element` names the corner whose approach must be blind; the window runs from
 * `before` metres ahead of that element's start to `after` metres into it, in
 * PLAN metres (converted to built stations at use). `maxSight` is the ceiling
 * the restriction has to beat somewhere in that window for the feature to
 * exist at all; `minSight` is the floor below which it stops being a corner and
 * becomes a trap.
 *
 * These are gates on a FEATURE, not on a tolerance. The Club's whole argument
 * is "you brake over a crest into a corner you cannot see", and until this
 * existed nothing in 32 checks measured sight distance in any form — so the
 * fact that the blind crest comes from Terrain's noise seed rather than from
 * the authored 2.0 m bump on T5 Crown went unnoticed through two builds and
 * four reviews. A terrain edit can still move it; it can no longer move it
 * silently.
 */
const SIGHT_SIGNATURES = {
  'ashcombe-club': { element: 'T6 The Plunge', before: 140, after: 40, maxSight: 120, minSight: 55 },
  // ── THE GRAND PRIX HAS NO SIGHT SIGNATURE, AND ITS ELEMENT NAMES OVERSTATE.
  //
  // `T6 Blind Crest` carries a 5.5 m crest over 340 m and is not blind. Measured
  // on the built centreline: minimum crest sight distance 356 m through its
  // approach, against a lap MEAN of 318 m and a measurement cap of 400 m — i.e.
  // the corner the layout names for its blindness has BETTER forward visibility
  // than the average of the circuit it sits on. (`T3 Skyline`, 5 m over 300 m,
  // is the same story.) The cause is the same one that erases the Club's
  // authored crest: a gentle raised cosine loses to the terrain the profile
  // solver is tracking, and the GP tracks terrain far harder — its authored and
  // built profiles correlate at r = −0.586, i.e. inverted.
  //
  // So there is no feature to gate here, and inventing a threshold that the
  // shipped road happens to clear would be a green check that asserts nothing.
  // `maxSight: null` records the number every run and does not gate on it. The
  // GP's signature is elevation and commitment (71 % of the lap at v-max, one
  // heavy braking zone in ten kilometres); if anyone wants it to be blind too,
  // the lever is the base grade through the crest, not the crest amplitude —
  // see the long note on T5 Crown in circuits.ts.
  'ashcombe-gp': { element: 'T6 Blind Crest', before: 260, after: 120, maxSight: null, minSight: 55 },
  // ── THE TWO NEW LAYOUTS, BOTH RECORDED RATHER THAN GATED, FOR DIFFERENT
  //    REASONS.
  //
  // Thornbury authors NO crest at all — every `rise` on it is 0 — so there is
  // nothing here to protect and inventing a threshold would be a green check
  // that asserts nothing (the same trap the GP entry above documents). The
  // window is put on T1 Gatehouse because that is the corner the layout IS sold
  // on, so the number that gets recorded every run is the forward view into the
  // biggest braking zone in the game. If it ever collapses, that is worth
  // seeing even though it is not a failure.
  'thornbury-night': { element: 'T1 Gatehouse', before: 260, after: 60, maxSight: null, minSight: 55 },
  // Marchbank DOES author a crest — 1.8 m over 160 m across T5 Scythe II, at
  // 82 % of the vertical-curvature ceiling — and the Club circuit's identical
  // trick was measured to produce no crest at all on the built road. So this is
  // the case the recording exists for: it prints what the terrain actually did
  // to the authored bump, and `circuits.ts` deliberately makes no claim about
  // blindness until it has.
  'marchbank-autodrome': { element: 'T5 Scythe II', before: 200, after: 120, maxSight: null, minSight: 55 },
  // Monte Carlo authors its relief as Monaco's up-over-down bones (+28 m to the
  // Casino plateau, back to sea level by Portier) but, like Thornbury and
  // Marchbank, makes NO blindness claim until the built road has been measured
  // — the Club's history shows an authored profile is not a built one. The
  // window sits on T4 Mirabeau because that is where the descent from the
  // plateau pitches over toward the hairpin: if the venue's landform delivers
  // any genuinely blind entry, it is this one, and the recording will say so.
  'monte-carlo': { element: 'T4 Mirabeau', before: 200, after: 60, maxSight: null, minSight: 55 },
};

/**
 * Structures that are DELIBERATELY absent from some layouts.
 *
 * The cross-layout prop diff at the bottom of this file exists to catch a
 * score-gated structure that quietly found no site, because that is invisible
 * in every aggregate — the totals just come out lower and it reads as "a
 * smaller circuit has fewer props". A floodlight rig is the opposite case: it
 * is absent from three of the four layouts BY DECLARATION
 * (`conditions.floodlit`), and reporting that as an anomaly every run is how a
 * useful warning turns into noise that everyone learns to skip.
 *
 * So it is exempted, by name, with the reason — and anything NOT on this list
 * that goes missing is still a finding.
 */
const PROPS_EXPECTED_ABSENT = {
  'props.i.floodHead': 'only built where CircuitInfo.conditions.floodlit is true',
};

/**
 * Earthworks budget per layout, metres of worst-case cut or fill.
 *
 * NOT A UNIVERSAL NUMBER, and it never was — the Grand Prix ships a 79 m cut at
 * the south-west massif and always has (see MAX_GRADE in RoadNetwork.ts), so
 * gating it at a compact circuit's budget would report the incumbent as broken.
 * Each layout is gated against what it actually costs plus a regression margin,
 * which is the only version of this check that means anything.
 */
const CUT_BUDGET = {
  'ashcombe-gp': 85,
  'ashcombe-club': 45,
  // MEASURED 47.1 m, and the shape of that number matters more than its size:
  // the MEAN cut/fill on this layout is 5.4 m — the lowest of the four, better
  // than the Club's 8.8 and a quarter of the GP's 19.9 — so the road hugs the
  // ground almost everywhere and spends its whole earthworks budget in one
  // place. 55 gates the regression without pretending the spike is not there.
  'thornbury-night': 55,
  'marchbank-autodrome': 60,
  // Provisional: the street circuit is laid over a purpose-built coastal shelf
  // (the harbour landform grades the ground to the road, not the road to an
  // alpine valley), so its cut/fill should be the lowest of the five. Tighten
  // to measured + margin once the venue terrain has shipped and been measured.
  'monte-carlo': 45,
};

const num = (v, d = 1) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v));
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

const report = { offline: {}, mutants: [], storage: [], live: {}, verdict: {} };

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

// ════════════════════════════════════════════════ PART A — offline schema
//
// A blank document served from the dev server's own origin, so a dynamic
// import of '/src/world/circuits.ts' is transpiled and served by vite. The
// game never boots, so this costs a second and needs no GPU.

console.log('\n████ PART A — offline layout validation (the real module, imported live)\n');

const blank = await browser.newPage({ viewport: { width: 600, height: 400 } });
blank.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await blank.route(`${ORIGIN}/__probe71_blank`, (r) =>
  r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>probe71</title><body>' }));
await blank.goto(`${ORIGIN}/__probe71_blank`, { waitUntil: 'domcontentloaded' });

const offline = await blank.evaluate(async () => {
  const M = await import('/src/world/circuits.ts');
  const { CIRCUITS, getCircuitElements, integrateLayout, layoutClosure, validateCircuit,
    circuitOutline, SCALE, getCircuitId, RACE_TARGET_SECONDS } = M;
  const DEG = Math.PI / 180;

  /**
   * Quasi-static lap simulation on the design polyline: corner-limited speed
   * from √(μg/k), then forward power/traction and backward braking passes run
   * to convergence. Not a physics model — a comparator. Two layouts measured
   * the same way is the only claim being made.
   */
  const lapSim = (circuit) => {
    const cl = layoutClosure(circuit);
    const p = integrateLayout(circuit, cl.lens, true);
    const n = p.x.length;
    // curvature per sample, recovered from the polyline itself
    const seg = new Float64Array(n);
    let L = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      seg[i] = Math.hypot(p.x[j] - p.x[i], p.z[j] - p.z[i]);
      L += seg[i];
    }
    const head = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      head[i] = Math.atan2(p.x[j] - p.x[i], p.z[j] - p.z[i]);
    }
    const wrapPi = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
    const k = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      k[i] = Math.abs(wrapPi(head[i] - head[a])) / Math.max(1e-3, (seg[i] + seg[a]) * 0.5);
    }
    const MU = 1.35, G = 9.81, VMAX = 275 / 3.6, BRAKE = 1.3 * G;
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = k[i] > 1e-6 ? Math.min(VMAX, Math.sqrt(MU * G / k[i])) : VMAX;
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
    let events = 0, biggest = 0, slowM = 0, fullM = 0, i2 = 0;
    while (i2 < n) {
      if (v[(i2 + 1) % n] < v[i2] - 1e-6) {
        let j = i2, lo = v[i2];
        while (j < n && v[(j + 1) % n] <= v[j] + 1e-6) { lo = Math.min(lo, v[(j + 1) % n]); j++; }
        const drop = (v[i2] - lo) * 3.6;
        if (drop > 25) { events++; biggest = Math.max(biggest, drop); }
        i2 = j + 1;
      } else i2++;
    }
    for (let i = 0; i < n; i++) {
      if (v[i] < 130 / 3.6) slowM += seg[i];
      if (v[i] > 0.985 * VMAX) fullM += seg[i];
    }
    return {
      lengthKm: L / 1000, lapS: t, meanKmh: (L / t) * 3.6,
      minKmh: Math.min(...v) * 3.6, maxKmh: Math.max(...v) * 3.6,
      brakingEvents: events, biggestDropKmh: biggest,
      pctBelow130: (100 * slowM) / L, pctAtVmax: (100 * fullM) / L,
      kmPerBrakingEvent: events ? L / 1000 / events : 0,
    };
  };

  const out = { defaultId: getCircuitId(), circuits: [] };
  for (const info of CIRCUITS) {
    const circuit = getCircuitElements(info.id);
    const v = validateCircuit(info.id);
    const cl = layoutClosure(circuit);
    const p = integrateLayout(circuit, cl.lens, true);
    const n = p.x.length;

    // recentre exactly as designCircuit does, then measure the plan
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      if (p.x[i] < minX) minX = p.x[i]; if (p.x[i] > maxX) maxX = p.x[i];
      if (p.z[i] < minZ) minZ = p.z[i]; if (p.z[i] > maxZ) maxZ = p.z[i];
    }
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    const X = [], Z = [];
    for (let i = 0; i < n; i++) { X.push(p.x[i] - cx); Z.push(p.z[i] - cz); }
    let L = 0;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; L += Math.hypot(X[j] - X[i], Z[j] - Z[i]); }
    const ds = L / n;
    let minApp = Infinity, appAt = [0, 0];
    const stride = Math.max(1, Math.round(6 / ds));
    for (let i = 0; i < n; i += stride) {
      for (let j = i + stride; j < n; j += stride) {
        const gap = Math.min((j - i) * ds, L - (j - i) * ds);
        if (gap < 220) continue;
        const d2 = (X[i] - X[j]) ** 2 + (Z[i] - Z[j]) ** 2;
        if (d2 < minApp) { minApp = d2; appAt = [i * ds, j * ds]; }
      }
    }

    // element table
    const rows = [];
    let elemS = 0, fi = 0;
    for (const e of circuit) {
      const isTurn = e.angle !== undefined;
      const R = (e.radius ?? 0) * SCALE, sp = (e.spiral ?? 0) * SCALE;
      const len = isTurn
        ? R * Math.abs((e.angle ?? 0) * DEG) + sp
        : (e.free ? cl.lens[fi++] : (e.straight ?? 0) * SCALE);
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

    // kerb / bank coverage, using RoadNetwork's own gates (R<165 one side,
    // R<95 both sides, full bank at about R = 90/BANK_GAIN)
    let kerbM = 0, bothM = 0, bankM = 0, tot = 0;
    for (const e of circuit) {
      const len = e.angle !== undefined
        ? (e.radius * SCALE) * Math.abs(e.angle * DEG) + (e.spiral ?? 0) * SCALE
        : (e.straight ?? 0) * SCALE;
      tot += len;
      if (e.angle !== undefined) {
        const R = e.radius * SCALE;
        if (R < 165) kerbM += len;
        if (R < 95) bothM += len;
        if (R <= 102) bankM += len;
      }
    }

    // the menu outline must be finite and closed
    let outlineOk = true;
    try {
      const o = circuitOutline(info.id, 128);
      for (let i = 0; i < o.pts.length; i++) {
        if (!isFinite(o.pts[i]) || o.pts[i] < -1e-6 || o.pts[i] > 1 + 1e-6) { outlineOk = false; break; }
      }
      if (!isFinite(o.startX) || !isFinite(o.startNX)) outlineOk = false;
    } catch { outlineOk = false; }

    // ── HOW AGGRESSIVELY DOES THE PACK RE-FORM ON THIS LAYOUT?
    //
    // `Traffic.PACK_RECYCLE = 1500` is an ALONG-TRACK distance, and the comment
    // that justifies it says "a car this far away is outside any draw distance,
    // so moving it costs nothing visually". On a compact circuit that stops
    // being obviously true: 1500 m along a 4.77 km lap can fold back across the
    // infield. So measure the straight-line separation the threshold actually
    // implies, and turn it into the only number that decides the claim — how
    // many pixels tall the re-seated car is when it moves.
    //
    // Reported for every layout, so the comparison is a fact rather than an
    // impression, and so a third circuit cannot quietly be tighter still.
    const RECYCLE_S = 1500;
    let minSep = Infinity, minSepAt = 0;
    {
      // cumulative arc length round the plan polyline
      const cum = new Float64Array(n + 1);
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        cum[i + 1] = cum[i] + Math.hypot(X[j] - X[i], Z[j] - Z[i]);
      }
      const total = cum[n];
      const at = (s) => {
        let t = s % total; if (t < 0) t += total;
        let lo = 0, hi = n;
        while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (cum[mid] <= t) lo = mid; else hi = mid; }
        const seg = cum[lo + 1] - cum[lo];
        const f = seg > 1e-9 ? (t - cum[lo]) / seg : 0;
        const j = (lo + 1) % n;
        return { x: X[lo] + (X[j] - X[lo]) * f, z: Z[lo] + (Z[j] - Z[lo]) * f };
      };
      for (let i = 0; i < n; i++) {
        const a = { x: X[i], z: Z[i] };
        const b = at(cum[i] + RECYCLE_S);
        const d = Math.hypot(b.x - a.x, b.z - a.z);
        if (d < minSep) { minSep = d; minSepAt = cum[i]; }
      }
    }
    // A rival is ~1.30 m tall. Vertical FOV 58° over 1080 px is 1.012 rad /
    // 1080 px = 0.937 mrad per pixel, so the on-screen height is
    // (1.30 / range) / 0.937e-3 pixels.
    const recyclePx = (1.30 / minSep) / (((58 * DEG) / 1080));

    // ── the AUTHORED elevation profile, for the live pass to correlate the
    //    built road against.
    //
    // `integrateLayout` returns a per-sample elevation INCREMENT (constant grade
    // over each element plus any crest bump); the profile is its running sum,
    // mean-removed exactly as `designCircuit` mean-removes it before adding it
    // to the low-passed terrain. Sampled at plan arc length so the live pass can
    // map it onto built stations.
    //
    // This exists because a claim about the profile was being made in prose —
    // "the authored elevation is what you actually drive" — on the strength of a
    // single extremum agreeing to within 0.2 %, which is a coincidence rather
    // than evidence. The correlation over the whole lap is the statistic that
    // means what the sentence says, so it is measured rather than asserted.
    const authoredS = [], authoredY = [];
    {
      let acc = 0, s = 0;
      for (let i = 0; i < n; i++) {
        authoredS.push(s);
        authoredY.push(acc);
        acc += p.dy[i];
        const j = (i + 1) % n;
        s += Math.hypot(p.x[j] - p.x[i], p.z[j] - p.z[i]);
      }
      const mean = authoredY.reduce((a, b) => a + b, 0) / n;
      for (let i = 0; i < n; i++) authoredY[i] -= mean;
    }

    const sim = lapSim(circuit);
    out.circuits.push({
      authored: { s: authoredS, y: authoredY },
      info, validation: v, sim, rows,
      raceSeconds: sim.lapS * info.laps,
      raceTargetSeconds: RACE_TARGET_SECONDS,
      recycle: { alongTrackM: RECYCLE_S, minSeparationM: minSep, atS: minSepAt, pixelsTall: recyclePx,
        pctOfLap: (100 * RECYCLE_S) / L },
      planLengthM: L, designPoints: n, ds,
      turns: circuit.filter((e) => e.angle !== undefined).length,
      extentX: maxX - minX, extentZ: maxZ - minZ,
      maxAbsX: Math.max(Math.abs(minX - cx), Math.abs(maxX - cx)),
      maxAbsZ: Math.max(Math.abs(minZ - cz), Math.abs(maxZ - cz)),
      minSelfApproach: Math.sqrt(minApp), selfApproachAt: appAt,
      riseSum: circuit.reduce((a, e) => a + (e.rise ?? 0), 0),
      det: cl.det, residual: cl.residual, solved: cl.lens, nominal: cl.nominal,
      kerbM, bothM, bankM, kerbPct: (100 * kerbM) / tot,
      outlineOk,
      endHeadingDeg: (p.end.heading / DEG),
    });
  }
  return out;
});

report.offline = offline;
console.log(`  default selection with empty storage: ${offline.defaultId}\n`);

let offlineFail = 0;
for (const c of offline.circuits) {
  const v = c.validation;
  console.log(`── ${c.info.name}  (${c.info.id})`);
  console.log(`   ${c.info.blurb}`);
  console.log('');
  console.log(pad('   name', 26) + padL('s0', 6) + padL('len', 7) + padL('R', 6) + padL('ang', 6) +
    padL('vmax', 6) + padL('rise', 6) + padL('grade%', 8) + padL('hw', 6));
  for (const r of c.rows) {
    console.log(pad(`   ${r.name}${r.kind === 'FREE' ? ' *' : ''}`, 26) + padL(r.s0, 6) + padL(r.len, 7) +
      padL(r.R ?? '', 6) + padL(r.ang ?? '', 6) + padL(r.vmax ?? '', 6) +
      padL(r.rise, 6) + padL(num(r.gradePct, 1), 8) + padL(r.hw ?? '', 6));
  }
  console.log('   * = free straight; its length is SOLVED and is invariant to the authored value');
  console.log('');
  const L5 = c.rows.filter((r) => r.kind === 'turn').length;
  console.log(`   limit 1  Σangle .............. ${v.angleSum}°           ${Math.abs(Math.abs(v.angleSum) - 360) < 1e-9 ? 'PASS' : 'FAIL'}`);
  console.log(`   limit 2  free straights ...... ${v.freeCount}              ${v.freeCount === 2 ? 'PASS' : 'FAIL'}`);
  console.log(`   limit 3  |det| ............... ${num(Math.abs(c.det), 3)}          ${Math.abs(c.det) >= 0.35 ? 'PASS' : 'FAIL'}  (floor 0.35)`);
  console.log(`   limit 4  solved free lengths . ${c.solved.map((x) => num(x, 0)).join(' , ')} m    ${c.solved.every((x) => x >= 150) ? 'PASS' : 'FAIL'}  (floor 150, clamp 80)`);
  console.log(`            authored nominals ... ${c.nominal.map((x) => num(x, 0)).join(' , ')} m  → adjust ${c.solved.map((x, i) => num(x - c.nominal[i], 0)).join(' , ')}`);
  console.log(`   limit 5  spiral ≤ arc ........ ${L5} turns checked   ${v.errors.some((e) => e.includes('spiral')) ? 'FAIL' : 'PASS'}`);
  console.log(`   limit 6  crest vs MAX_VCURV .. ${v.errors.some((e) => e.includes('crest')) ? 'FAIL' : 'PASS'}`);
  console.log(`   limit 7  min self-approach ... ${num(c.minSelfApproach, 1)} m  at s=${num(c.selfApproachAt[0], 0)}/${num(c.selfApproachAt[1], 0)}   ${c.minSelfApproach >= 120 ? 'PASS' : 'FAIL'}  (floor 120, CELL 48)`);
  console.log(`   limit 8  plan maxAbs ......... ${num(c.maxAbsX, 0)} / ${num(c.maxAbsZ, 0)} m       ${Math.max(c.maxAbsX, c.maxAbsZ) + 26 < 1690 ? 'PASS' : 'FAIL'}  (Chebyshev wall 1690)`);
  console.log(`   Σrise ....................... ${c.riseSum} m (must be 0 or the solver spreads a ramp)`);
  console.log(`   pre-solve residual .......... ${num(c.residual, 1)} m   (a DIAGNOSTIC, not a closure check)`);
  console.log(`   plan length ................. ${num(c.planLengthM / 1000, 3)} km   ${c.designPoints} design points @ ${num(c.ds, 2)} m`);
  console.log(`   menu outline ................ ${c.outlineOk ? 'PASS' : 'FAIL'}`);
  console.log('');
  const s = c.sim;
  console.log(`   lap sim: ${Math.floor(s.lapS / 60)}:${(s.lapS % 60).toFixed(2).padStart(5, '0')}  mean ${num(s.meanKmh, 0)} km/h  slowest corner ${num(s.minKmh, 0)} km/h`);
  console.log(`            ${s.brakingEvents} braking events (one per ${num(s.kmPerBrakingEvent, 2)} km), biggest drop ${num(s.biggestDropKmh, 0)} km/h`);
  console.log(`            ${num(s.pctAtVmax, 0)} % of the lap at v-max, ${num(s.pctBelow130, 0)} % below 130 km/h`);
  console.log(`            ${num(c.kerbM, 0)} m kerbed (${num(c.kerbPct, 0)} %), ${num(c.bothM, 0)} m both sides, ${num(c.bankM, 0)} m at full bank`);
  {
    // ── the race, not the lap.
    const mm = (t) => `${Math.floor(t / 60)}:${Math.round(t % 60).toString().padStart(2, '0')}`;
    const lo = c.raceTargetSeconds * 0.75, hi = c.raceTargetSeconds * 1.25;
    const okRace = c.raceSeconds >= lo && c.raceSeconds <= hi;
    console.log(`   race:    ${c.info.laps} laps × ${num(s.lapS, 1)} s = ${mm(c.raceSeconds)}` +
      `   (${num((c.info.laps * c.planLengthM) / 1000, 2)} km)   target ${mm(c.raceTargetSeconds)} ±25 %  ` +
      `${okRace ? 'PASS' : 'FAIL'}`);
    if (!okRace) offlineFail++;
    const r = c.recycle;
    console.log(`   pack:    PACK_RECYCLE ${r.alongTrackM} m along track = ${num(r.pctOfLap, 0)} % of the lap;` +
      ` closest that folds back to ${num(r.minSeparationM, 0)} m straight line (at s=${num(r.atS, 0)}),`);
    console.log(`            where a 1.30 m car is ${num(r.pixelsTall, 1)} px tall at 1080p —` +
      ` Traffic's DRAW_DIST is 1500 m (700 on low), so it IS drawn; the claim that survives is` +
      ` "too small to read", not "outside any draw distance"`);
  }
  if (!v.ok) { offlineFail++; console.log(`   ✗ INVALID:\n     ${v.errors.join('\n     ')}`); }
  else console.log('   ✓ layout valid');
  console.log('');
}

// ════════════════════════════════════════════════ PART A2 — mutation test
//
// An assertion nobody has watched fail is not an assertion.
//
// `validateCircuit` guards five silent-failure modes and both shipped circuits
// pass it, which proves nothing about whether it would CATCH a bad layout —
// exactly the trap in HANDOFF §6.3, where three ablations were false negatives
// and led to the wrong subsystem being blamed with confidence. So: fetch the
// real transpiled module from the dev server, mutate one element in it, import
// the mutant from a blob URL, and check the guard fires with the right message.
// The mutations are textual edits to the module vite actually serves, so this
// tests the shipped code rather than a copy of it.

console.log('\n████ PART A2 — the validator, tested by breaking each limit\n');

const mutants = await blank.evaluate(async () => {
  const src = await (await fetch('/src/world/circuits.ts')).text();
  // The module logs its own failures at load; expected here, so swallow them.
  const realError = console.error;
  const load = async (js) => {
    const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
    try {
      console.error = () => {};
      return await import(/* @vite-ignore */ url);
    } finally { console.error = realError; URL.revokeObjectURL(url); }
  };
  const cases = [
    // limit 1 — T1 Cutting −105° → −100°, so Σangle is −355 and the heading
    //           does not close. The lap still builds, with a kink at s=0.
    { limit: 1, want: 'must be exactly', find: 'angle: -105,', repl: 'angle: -100,' },
    // limit 2 — drop `free` from Kiln Straight: one free straight means
    //           freeDir[1] is undefined, det is 0, and nothing is adjusted.
    { limit: 2, want: 'must be exactly 2', find: 'straight: 300,\n\t\thw: 3.95,\n\t\trise: 20,\n\t\tfree: true',
      repl: 'straight: 300,\n\t\thw: 3.95,\n\t\trise: 20' },
    // limit 3 — T1 Cutting −105° → −50° swings the heading between the two free
    //           straights from 235° to 180°, i.e. exactly anti-parallel, so
    //           det = sin(Δ) = 0 and the 2×2 solve is singular. (Σangle breaks
    //           too, which is unavoidable — the conditioning IS the geometry —
    //           so the check is that limit 3's own message appears.)
    { limit: 3, want: 'near parallel', find: 'angle: -105,', repl: 'angle: -50,' },
    // limit 4 — Approach 140 → 900 moves the closure residual far enough that
    //           Pit Straight solves NEGATIVE and is silently absorbed by the
    //           `Math.max(80, …)` clamp; it lands on exactly 80, which is the
    //           clamp's fingerprint. This is the nastiest of the five — the lap
    //           simply does not close and nothing anywhere says so.
    //
    //           Found by sweeping, not by reasoning: the free straights' solved
    //           lengths are invariant to their OWN authored values, so which
    //           other element to perturb, in which direction, and by how much,
    //           is not something to guess at.
    { limit: 4, want: 'under the 150 m floor', find: 'straight: 140,', repl: 'straight: 900,' },
    // limit 5 — a spiral longer than its own arc: turnCurvature's ramp-in test
    //           wins over the whole element, the ramp-out never runs, and the
    //           turn delivers the wrong heading while Σangle still reads ±360.
    { limit: 5, want: 'exceeds arc', find: 'spiral: 46,', repl: 'spiral: 460,' },
    // limit 6 — T5 Crown's crest raised past the vertical-curvature ceiling, so
    //           the limiter erases the blind crest the next corner depends on.
    { limit: 6, want: 'flatten it away', find: 'crest: 2,', repl: 'crest: 9,' },
  ];
  const out = [];
  // the unmutated module must PASS, or the whole test means nothing
  const base = await load(src);
  out.push({ limit: 0, label: 'unmutated module', found: src.length > 0,
    caught: base.validateCircuit('ashcombe-club').ok === true, errors: [] });
  for (const c of cases) {
    const found = src.includes(c.find);
    let caught = false, errors = [];
    let matched = '';
    if (found) {
      const m = await load(src.replace(c.find, c.repl));
      const v = m.validateCircuit('ashcombe-club');
      errors = v.errors;
      // Report the error that MATCHED, not errors[0]. A mutation can trip more
      // than one limit (breaking the conditioning of the closure necessarily
      // breaks the angle sum too), and printing the first error while testing
      // for a different one is how a false pass hides in a green line.
      matched = v.errors.find((e) => e.includes(c.want)) || '';
      caught = !v.ok && matched !== '';
    }
    out.push({ limit: c.limit, label: `limit ${c.limit}`, found, caught, errors, matched });
  }
  return out;
});

let mutantFail = 0;
for (const m of mutants) {
  const ok = m.found && m.caught;
  if (!ok) mutantFail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${pad(m.label, 20)} ` +
    (m.limit === 0 ? 'validates clean' : !m.found ? 'MUTATION ANCHOR NOT FOUND — the test is stale, fix it'
      : m.caught ? `caught: ${m.matched.slice(0, 100)}` : `NOT CAUGHT (errors: ${m.errors.length})`));
}
report.mutants = mutants;
console.log(`\n  ${mutantFail === 0 ? 'the validator catches every limit it claims to' : `${mutantFail} limit(s) not caught`}\n`);
// ════════════════════════════════════════════════ PART A3 — the storage seam
//
// The brief fixes three rules on the selection API, and all three are the kind
// that only bite in a state nobody tests by hand: `setCircuitId` must be safe
// to call before boot and must persist under a namespaced key; `getCircuitId`
// must return a VALID id with empty or corrupt storage; and the whole thing
// must not assume a browser, because the offline props-LOD harness runs under
// plain Node with no `window` and no `localStorage` at all.
//
// The last one is verified separately and for real by running that harness
// (`node tools/lodharness/run.mjs`), which constructs RoadNetwork directly. The
// first two are verified here, against the module vite serves.

console.log('\n████ PART A3 — the selection API under empty, corrupt and pre-boot storage\n');

const storage = await blank.evaluate(async () => {
  const KEY = 'horizondrive.circuit';
  const out = [];
  // A fresh module instance per case, so the in-memory override cannot leak
  // between them and make a storage read look like it worked.
  const src = await (await fetch('/src/world/circuits.ts')).text();
  const realError = console.error, realWarn = console.warn;
  const fresh = async () => {
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    try {
      console.error = () => {}; console.warn = () => {};
      return await import(/* @vite-ignore */ `${url}#${Math.random()}`);
    } finally { console.error = realError; console.warn = realWarn; }
  };
  const valid = (id) => id === 'ashcombe-gp' || id === 'ashcombe-club';

  localStorage.removeItem(KEY);
  let m = await fresh();
  out.push({ case: 'empty storage', got: m.getCircuitId(), ok: m.getCircuitId() === 'ashcombe-gp' });

  localStorage.setItem(KEY, 'not-a-circuit-{{{');
  m = await fresh();
  out.push({ case: 'corrupt storage', got: m.getCircuitId(), ok: valid(m.getCircuitId()) });

  localStorage.setItem(KEY, '');
  m = await fresh();
  out.push({ case: 'empty string', got: m.getCircuitId(), ok: valid(m.getCircuitId()) });

  localStorage.removeItem(KEY);
  m = await fresh();
  m.setCircuitId('ashcombe-club');
  out.push({ case: 'setCircuitId persists', got: localStorage.getItem(KEY),
    ok: localStorage.getItem(KEY) === 'ashcombe-club' });
  out.push({ case: 'and reads back', got: m.getCircuitId(), ok: m.getCircuitId() === 'ashcombe-club' });

  // A new module instance reading only what the last one wrote: this is exactly
  // the menu-then-boot path, one page load later.
  m = await fresh();
  out.push({ case: 'survives a reload', got: m.getCircuitId(), ok: m.getCircuitId() === 'ashcombe-club' });

  m = await fresh();
  m.setCircuitId('nonsense');
  out.push({ case: 'unknown id ignored', got: m.getCircuitId(), ok: valid(m.getCircuitId()) });

  // The key must be namespaced alongside HUD's 'horizondrive.assist'.
  out.push({ case: 'namespaced key', got: KEY, ok: KEY.startsWith('horizondrive.') });

  localStorage.removeItem(KEY);
  return out;
});

let storageFail = 0;
for (const r of storage) {
  if (!r.ok) storageFail++;
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${pad(r.case, 26)} → ${r.got}`);
}
report.storage = storage;
console.log(`\n  ${storageFail === 0 ? 'the selection API holds in every degraded state tested' : `${storageFail} case(s) failed`}\n`);

await blank.close();

// ════════════════════════════════════════════════ PART B — live boot + lap

if (!flag('offline')) {
  console.log('\n████ PART B — live boot, layout stats and a full autopilot lap\n');

  const ids = ONLY ? ONLY.split(',') : offline.circuits.map((c) => c.info.id);
  /**
   * One circuit, measured end to end.
   *
   * Retryable, because this probe shares a dev server with other agents: a vite
   * full-reload landing inside a four-minute lap destroys the execution context
   * and throws, which says nothing about the circuit. Anything that smells like
   * a navigation is retried; anything else is reported.
   */
  const measure = async (id, attempt) => {
    console.log(`── booting ${id} …${attempt > 1 ? `  (attempt ${attempt})` : ''}`);
    const ctxPage = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    // Seed the selection BEFORE any page script runs. This is the same door the
    // main menu uses (`setCircuitId` persists here), so the probe exercises the
    // real path rather than a back channel.
    await ctxPage.addInitScript((cid) => {
      try { localStorage.setItem('horizondrive.circuit', cid); } catch { /* ignore */ }
    }, id);
    const page = await ctxPage.newPage();

    // ── kill HMR for this page.
    //
    // This probe shares one dev server with every other agent working the tree,
    // and a four-minute GP lap reliably straddles somebody else's save. Vite
    // answers that with a full reload, which destroys the execution context
    // mid-measurement — three consecutive GP runs died this way, each reported
    // as "did not boot", which is a lie about the circuit.
    //
    // `location.reload` cannot be redefined (Chrome makes it non-configurable),
    // and stubbing `/@vite/client` means reimplementing a version-specific
    // module. Blocking the HMR WebSocket is neither: with no socket, the client
    // never receives an update message, so the page runs the build it loaded at
    // boot and keeps running it. That is also exactly what should be measured —
    // one coherent snapshot of the tree, not whatever it drifted into halfway
    // through the lap.
    await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => { /* never connect */ });

    const errors = [];
    const warnings = [];
    page.on('console', (m) => {
      const t = m.text();
      if (m.type() === 'error') errors.push(t);
      else if (m.type() === 'warning' || /VIOLATION|pushed clear/i.test(t)) warnings.push(t);
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

    const t0 = Date.now();
    await page.goto(`${ORIGIN}/`, { waitUntil: 'domcontentloaded' });
    let booted = true;
    let menuSeenId = null;
    try {
      // ── the start screen.
      //
      // The world cannot be rebuilt at runtime — Terrain, Scatter and Props are
      // all shaped around the road corridor and are built after it — so the
      // circuit is chosen BEFORE anything else exists, on a start screen that
      // resolves and removes itself before boot. Seeding localStorage above is
      // the same door that screen writes through, so the screen should come up
      // with the seeded circuit already selected; driving it from here rather
      // than reaching around it is what makes this an end-to-end test of the
      // seam instead of a test of my half of it.
      //
      // Written defensively in both directions: if there is no start screen the
      // probe waits for the game directly, and if there is one it is dismissed
      // with the documented keyboard path.
      // Generous, because this is measured on a machine that routinely has
      // three or four headless Chromiums contending for one GPU: a boot that
      // takes 17 s alone has been seen to take 50 s under load, and a timeout
      // tuned to the quiet case reports contention as a broken circuit.
      await waitFor(page, () =>
        !!window.__game || !!document.querySelector('[role="radiogroup"], [data-mainscreen], #mainscreen'),
      { timeout: 240000, label: 'game or start screen' });

      const hasMenu = await page.evaluate(() => !window.__game &&
        !!document.querySelector('[role="radiogroup"], [data-mainscreen], #mainscreen'));
      if (hasMenu) {
        // What did the screen preselect? That is the seam under test.
        menuSeenId = await page.evaluate(() => {
          const sel = document.querySelector('[role="radio"][aria-checked="true"]');
          return sel ? (sel.getAttribute('data-circuit') || sel.getAttribute('value')
            || (sel.textContent || '').trim().slice(0, 40)) : null;
        });
        console.log(`   start screen up; preselected: ${menuSeenId ?? '(none reported)'}`);
        await page.keyboard.press('Enter');
        // Enter is the documented path, but do not let the whole probe hang on
        // one keystroke: fall back to clicking whatever says START.
        const started = await page.evaluate(() => new Promise((r) => {
          const t = setTimeout(() => r(false), 2500);
          const i = setInterval(() => {
            if (window.__game || !document.querySelector('[role="radiogroup"]')) {
              clearInterval(i); clearTimeout(t); r(true);
            }
          }, 100);
        }));
        if (!started) {
          const btn = page.locator('button', { hasText: /start/i }).first();
          if (await btn.count()) await btn.click({ timeout: 5000 }).catch(() => {});
        }
      }

      await waitFor(page, () => !!window.__game && !!window.__game.road,
        { timeout: 180000, label: '__game.road' });
      await waitFor(page, () => !!window.__game && window.__game.frame > 120,
        { timeout: 90000, label: 'frame > 120' });
    } catch (e) {
      booted = false;
      console.log(`   ✗ FAILED TO BOOT: ${e.message}`);
    }
    const bootMs = Date.now() - t0;

    if (!booted) {
      report.live[id] = { booted: false, errors, bootMs };
      await ctxPage.close();
      return false;
    }

    const stats = await page.evaluate(() => window.__game.road.layoutStats());

    // ── CREST SIGHT DISTANCE, off the BUILT centreline.
    //
    // Why this exists at all: the Club circuit's headline feature is that you
    // brake over a blind crest into T6 The Plunge. Nothing asserted it, and
    // when it was measured the crest turned out not to be where the element
    // list says it is. The authored 2.0 m raised cosine on `T5 Crown` produces
    // NO crest in the built road — the profile there climbs monotonically from
    // 24.1 m to 33.3 m and the bump survives only as a curvature signature
    // superimposed on a terrain climb steeper than its own descending flank.
    // The restriction that actually blinds T6 comes from the hilltop the
    // TERRAIN puts at T6's own entry, 160 m further on. That is a property of
    // Terrain's noise seed, not of the element list, so a terrain edit could
    // delete the circuit's signature corner and every one of this probe's
    // other checks would still pass.
    //
    // Hence: measure the thing itself, on the road as built.
    //
    // Standard vertical stopping-sight-distance geometry — eye 1.08 m, object
    // 0.60 m (AASHTO), sampled along the centreline. Sight distance at station
    // s is the largest d such that the straight line from the eye at s to the
    // object at s+d clears the road surface at every station between. It is a
    // CREST measure: it says nothing about a corner blinded by a cut slope,
    // which is a different (and here, deliberate) thing.
    //
    // The window is DERIVED from the element list, never hard-coded: PART A
    // already reports every element's plan station, and the free straights'
    // solved lengths move every station after them, so a hard-coded s would
    // quietly start measuring a different corner the first time anyone edited a
    // radius. Plan stations are converted to built stations by the ratio of the
    // two lap lengths (0.1 % on the Club, 0.8 % on the GP).
    const offForId = offline.circuits.find((c) => c.info.id === id);
    // Element spans in BUILT stations, for the per-element section table below.
    const planToBuilt = offForId ? (stats.lengthKm * 1000) / offForId.planLengthM : 1;
    const elementSpans = offForId
      ? offForId.rows.map((r) => ({ name: r.name, s0: r.s0 * planToBuilt, s1: (r.s0 + r.len) * planToBuilt }))
      : [];
    const sigSpec = SIGHT_SIGNATURES[id];
    const sigRow = offForId && sigSpec && offForId.rows.find((r) => r.name === sigSpec.element);
    const sigWindow = sigRow ? {
      name: sigSpec.element,
      s0: (sigRow.s0 - sigSpec.before) * (stats.lengthKm * 1000) / offForId.planLengthM,
      s1: (sigRow.s0 + sigSpec.after) * (stats.lengthKm * 1000) / offForId.planLengthM,
      maxSight: sigSpec.maxSight, minSight: sigSpec.minSight,
    } : null;

    const authoredProfile = offForId
      ? { s: offForId.authored.s.map((v) => v * planToBuilt), y: offForId.authored.y }
      : null;

    const sight = await page.evaluate(([win, authored]) => {
      const ctx = window.__game;
      const L = ctx.road.length;
      const DS = 4;
      const n = Math.floor(L / DS);
      const smp = {
        position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
        right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0,
      };
      // One pass to cache the profile: sampleAt is not free and this is O(n·k).
      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) { ctx.road.sampleAt(i * DS, smp); y[i] = smp.position.y; }

      const EYE = 1.08, OBJ = 0.60, MAX_D = 400;
      const maxSteps = Math.floor(MAX_D / DS);
      const sightAt = (i) => {
        const y0 = y[i] + EYE;
        let best = 0;
        for (let k = 1; k <= maxSteps; k++) {
          const j = (i + k) % n;
          const yt = y[j] + OBJ;
          // does the chord clear every intermediate surface point?
          let clear = true;
          for (let m = 1; m < k; m++) {
            const ym = y[(i + m) % n];
            if (y0 + ((yt - y0) * m) / k < ym) { clear = false; break; }
          }
          if (!clear) break;
          best = k * DS;
        }
        return best;
      };

      const d = new Float64Array(n);
      for (let i = 0; i < n; i++) d[i] = sightAt(i);

      // The worst restriction on the lap, and where.
      let worst = Infinity, worstS = 0;
      for (let i = 0; i < n; i++) if (d[i] < worst) { worst = d[i]; worstS = i * DS; }

      /** Minimum sight distance over a station window, wrapping the lap. */
      const windowMin = (s0, s1) => {
        let lo = Infinity, at = s0;
        for (let s = s0; s <= s1; s += DS) {
          const i = ((Math.round(s / DS) % n) + n) % n;
          if (d[i] < lo) { lo = d[i]; at = s; }
        }
        return { min: lo, at };
      };

      // Profile of the same window, so a failure says WHY rather than just
      // that a number moved: grade in %, and the built elevation.
      const profile = (s0, s1, step) => {
        const out = [];
        for (let s = s0; s <= s1; s += step) {
          const i = ((Math.round(s / DS) % n) + n) % n;
          const j = (i + 1) % n;
          out.push({ s, y: y[i], gradePct: ((y[j] - y[i]) / DS) * 100, sight: d[i] });
        }
        return out;
      };

      // ── does the built profile follow the authored one?
      //
      // Pearson r between the authored profile (mean-removed) and the built
      // centreline elevation (mean-removed), sampled at the same stations. This
      // is the statistic behind "the authored elevation is what you actually
      // drive": +1 means the solver kept the author's shape, 0 means it ignored
      // it, and NEGATIVE means the terrain inverted it — which is what the
      // Grand Prix layout does, and is exactly the case a single agreeing
      // maximum grade cannot distinguish from success.
      let profileR = NaN, profileR2 = NaN;
      if (authored && authored.s.length > 8) {
        const m = authored.s.length;
        const a = new Float64Array(m), b = new Float64Array(m);
        for (let i = 0; i < m; i++) {
          a[i] = authored.y[i];
          const idx = ((Math.round(authored.s[i] / DS) % n) + n) % n;
          b[i] = y[idx];
        }
        let ma = 0, mb = 0;
        for (let i = 0; i < m; i++) { ma += a[i]; mb += b[i]; }
        ma /= m; mb /= m;
        let sab = 0, saa = 0, sbb = 0;
        for (let i = 0; i < m; i++) {
          const da = a[i] - ma, db = b[i] - mb;
          sab += da * db; saa += da * da; sbb += db * db;
        }
        profileR = saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
        profileR2 = profileR * profileR;
      }

      return {
        ds: DS, samples: n,
        worst, worstS,
        profileR, profileR2,
        mean: d.reduce((a, b) => a + b, 0) / n,
        // Fraction of the lap with less than 200 m of forward view — the
        // circuit-character number, comparable between layouts.
        pctUnder200: (100 * d.filter((v) => v < 200).length) / n,
        pctUnder120: (100 * d.filter((v) => v < 120).length) / n,
        signature: win ? {
          name: win.name, s0: win.s0, s1: win.s1,
          maxSight: win.maxSight, minSight: win.minSight,
          ...windowMin(win.s0, win.s1),
          profile: profile(win.s0, win.s1, 20),
        } : null,
      };
    }, [sigWindow, authoredProfile]);

    // ── HOW WIDE IS THE ROAD WHERE THE OVERTAKING HAPPENS?
    //
    // Authored `hw` is not built `hw`: `RoadPath` runs a ±26 m double box blur
    // over the width schedule and then clamps to [3.15, 4.30], so a narrow
    // apex partly recovers from its wider neighbours and an authored figure
    // tells you nothing on its own. Two cars are ~2.0 m wide, so what matters
    // is the BUILT minimum inside each element, and the elements that matter
    // are the ones that terminate a braking zone — those are the passing
    // places, and on the Club they were also the three narrowest points on the
    // lap (T3 Millpond apex measured 3.44 m half-width, a 6.9 m carriageway,
    // leaving ~1.4 m of margin per car at the best overtaking spot on the lap).
    const section = await page.evaluate((spans) => {
      const ctx = window.__game;
      const L = ctx.road.length;
      const DS = 2;
      const smp = {
        position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
        right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0,
      };
      const out = [];
      for (const e of spans) {
        let minHw = Infinity, minAt = e.s0, sumHw = 0, k = 0, maxAbsK = 0;
        for (let s = e.s0; s <= e.s1; s += DS) {
          ctx.road.sampleAt(((s % L) + L) % L, smp);
          if (smp.halfWidth < minHw) { minHw = smp.halfWidth; minAt = s; }
          sumHw += smp.halfWidth; k++;
          if (Math.abs(smp.curvature) > maxAbsK) maxAbsK = Math.abs(smp.curvature);
        }
        out.push({
          name: e.name, s0: e.s0, s1: e.s1,
          minHalfWidth: minHw, minAt, meanHalfWidth: k ? sumHw / k : 0,
          minRadius: maxAbsK > 1e-6 ? 1 / maxAbsK : 0,
        });
      }
      return out;
    }, elementSpans);

    // ── WHAT PROPS ACTUALLY PLACED, BY NAME.
    //
    // The Club carries 26 % fewer prop instances per kilometre than the GP and
    // nobody had looked at why. One cause was known and waved through
    // ("`buildValleyBridge` bails below bestScore 2.2, so the Club may get no
    // bridge") and called an expected visual difference, without anyone
    // checking WHAT ELSE declined to place. A score-gated structure that finds
    // no site is invisible in every aggregate: the totals just come out lower
    // and it reads as "smaller circuit, fewer props".
    //
    // So enumerate the built scene by mesh name and diff the two layouts at the
    // verdict. A name present on one circuit and absent on the other is a
    // structure that did not place, and it has to be a decision — accept, or
    // lower the gate — rather than an accident.
    const props = await page.evaluate(() => {
      const ctx = window.__game;
      let root = null;
      ctx.scene.traverse((o) => { if (o.name === 'props') root = o; });
      if (!root) return { error: 'no object named "props" in the scene' };
      const byName = {};
      let meshes = 0, instances = 0, tris = 0;
      root.traverse((o) => {
        if (!o.isMesh && !o.isInstancedMesh) return;
        const g = o.geometry;
        const per = g && g.index ? g.index.count / 3 : (g && g.attributes.position ? g.attributes.position.count / 3 : 0);
        const count = o.isInstancedMesh ? o.count : 1;
        const t = per * count;
        meshes++; instances += count; tris += t;
        // ── NORMALISE THE NAME TO THE STRUCTURE, NOT THE BATCH.
        //
        // Two naming schemes here are per-LOCATION, not per-thing, and grouping
        // on the raw name makes the cross-layout diff useless: instanced
        // batches are named `props.i.<kind>|<cellX>|<cellZ>` (one batch per
        // spatial cell) and some material batches are suffixed `#<n>`. Diffing
        // raw names reported "props.i.delineator|-3|-1 ABSENT on the Club",
        // which says only that the two circuits occupy different cells of the
        // same world — true, uninteresting, and it buried the rows that matter
        // under two hundred of its kind.
        const key = (o.name || `(unnamed ${o.isInstancedMesh ? 'instanced' : 'mesh'})`)
          .replace(/\|-?\d+\|-?\d+$/, '')
          .replace(/#\d+$/, '');
        const e = byName[key] || (byName[key] = { meshes: 0, instances: 0, tris: 0 });
        e.meshes++; e.instances += count; e.tris += t;
      });
      return { meshes, instances, tris: Math.round(tris), byName };
    });

    // ── the lap. The capture harness's autopilot, inlined: a probe that cannot
    //    complete a lap is the failure this whole exercise is about.
    const lap = await page.evaluate(async (LIMIT) => {
      const ctx = window.__game;
      const inp = ctx.input;
      const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
      if (!inp.__p71) {
        const orig = inp.update.bind(inp);
        inp.update = (dt) => {
          orig(dt);
          if (window.__p71drive) {
            inp.state.steer = ov.steer; inp.state.throttle = ov.throttle;
            inp.state.brake = ov.brake; inp.state.handbrake = ov.handbrake;
          }
        };
        inp.__p71 = true;
      }
      const waitFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
      const v3 = () => ctx.physics.position.clone();
      const smp = {
        position: v3(), tangent: v3(), right: v3(),
        halfWidth: 6, banking: 0, curvature: 0, distance: 0,
      };
      const fwd = v3(), aim = v3();

      // Race holds the car on the grid for a 3 s countdown and pins its lap
      // progress there; driving during it measures the hold, not the circuit.
      while (ctx.race && ctx.race.state.phase === 'countdown') await waitFrame();

      // start on the line, at s = 0
      ctx.road.sampleAt(0, smp);
      ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
      await waitFrame(); await waitFrame(); await waitFrame();

      const A_LAT = 5.0, A_BRAKE = 7.0, WHEELBASE = 2.75;
      const L = ctx.road.length;
      window.__p71drive = true;
      const t0 = ctx.time;
      let steerSmooth = 0, prevS = 0, travelled = 0, offMetres = 0, worstLatN = 0;
      let minKmh = 1e9, maxKmh = 0, fpsAcc = 0, fpsN = 0, stuck = 0, lastTravel = 0;
      let firstOff = null, stuckAt = null;

      while (travelled < L && ctx.time - t0 < LIMIT) {
        const p = ctx.physics.position;
        const spd = ctx.physics.telemetry.speedAbs;
        const proj = ctx.road.projectPoint(p.x, p.z);
        let d = proj.s - prevS;
        if (d > L * 0.5) d -= L; else if (d < -L * 0.5) d += L;
        if (Math.abs(d) < 60) travelled += d;      // reject a branch alias jump
        prevS = proj.s;

        ctx.road.sampleAt(proj.s, smp);
        const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
        const latN = Math.abs(proj.lateral) / hw;
        const offRoad = latN > 1;
        if (latN > worstLatN) worstLatN = latN;
        if (offRoad) offMetres += Math.abs(d);

        const off = Math.min(1, latN);
        const look = (7 + spd * 0.72) * (1 - off * 0.55);
        ctx.road.sampleAt(proj.s + look, smp);
        aim.copy(smp.position);
        const kAim = smp.curvature;

        fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
        const rgtX = -fwd.z, rgtZ = fwd.x;
        const dx = aim.x - p.x, dz = aim.z - p.z;
        const len = Math.hypot(dx, dz) || 1;
        const err = Math.atan2((dx / len) * rgtX + (dz / len) * rgtZ,
          (dx / len) * fwd.x + (dz / len) * fwd.z);
        const steerScale = Math.max(0.12, 0.6 - spd * 0.0042);
        const ffwd = Math.max(-0.6, Math.min(0.6, (WHEELBASE * kAim) / steerScale));
        const gain = 2.4 + Math.min(1.5, latN) * 2.4;
        const raw = Math.max(-1, Math.min(1, ffwd + err * gain));
        steerSmooth += (raw - steerSmooth) * 0.45;

        // Speed profile, solved BACKWARDS from every corner within braking range.
        //
        // THE SCAN HORIZON MUST COVER THE CAR'S OWN BRAKING DISTANCE. The
        // capture harness scans a fixed 260 m, which is correct only because
        // every shot there caps the cruise at 150–210 km/h: at 210 km/h the car
        // needs v²/2a = 242 m and just fits. A full lap of the GP circuit has a
        // 2137 m main straight and arrives at over 240 km/h, which needs 330 m —
        // so a fixed 260 m horizon means the corner is not visible until the
        // car can no longer stop for it, and the "failure" is the instrument's,
        // not the circuit's. Scale the horizon with speed and the profile is
        // correct at any pace.
        const horizon = Math.max(260, (spd * spd) / (2 * A_BRAKE) + 60);
        let target = 300 / 3.6;
        let binding = -1, bindingK = 0;
        for (let dd = 8; dd < horizon; dd += 10) {
          ctx.road.sampleAt(proj.s + dd, smp);
          const k = Math.abs(smp.curvature);
          if (k > 1e-5) {
            const vC = Math.sqrt(A_LAT / k);
            const lim = Math.sqrt(vC * vC + 2 * A_BRAKE * dd);
            if (lim < target) { target = lim; binding = dd; bindingK = k; }
          }
        }
        if (offRoad) target = Math.min(target, 18);

        ov.steer = steerSmooth;
        if (spd < target * 0.97) { ov.throttle = 1; ov.brake = 0; }
        else if (spd > target * 1.06) { ov.throttle = 0; ov.brake = 0.55; }
        else { ov.throttle = 0.35; ov.brake = 0; }

        const kmh = spd * 3.6;
        if (kmh < minKmh) minKmh = kmh;
        if (kmh > maxKmh) maxKmh = kmh;
        if (ctx.dt > 1e-4) { fpsAcc += 1 / ctx.dt; fpsN++; }

        // WHERE it went off, not just that it did. An autopilot failure is only
        // useful evidence if it says which corner, at what speed, against what
        // limit — otherwise it is indistinguishable from a bad circuit.
        if (latN > 1 && !firstOff) {
          firstOff = {
            s: proj.s, travelled, kmh, targetKmh: target * 3.6,
            latN, bindingAheadM: binding, bindingRadius: bindingK > 0 ? 1 / bindingK : 0,
            hw,
          };
        }

        // A lap that has stopped progressing is a failure, not a slow lap.
        //
        // AND IT HAS TO SAY WHY. "Did not complete, 3888 of 10037 m" is
        // indistinguishable between a circuit the car cannot get round and a
        // harness that cannot recover from a spin, and those two need opposite
        // responses. The autopilot is a pure pursuit follower with no reverse
        // gear: once the car is pointing back down the road it applies throttle
        // to drive further the wrong way and can never turn round at 1 km/h. So
        // record the HEADING ERROR against the road tangent at the point it gave
        // up — past about 100° that is the diagnosis, not the circuit.
        if (travelled - lastTravel < 1) stuck++; else { stuck = 0; lastTravel = travelled; }
        if (stuck > 900) {
          ctx.road.sampleAt(proj.s, smp);
          fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
          const dot = fwd.x * smp.tangent.x + fwd.z * smp.tangent.z;
          const det2 = fwd.x * smp.tangent.z - fwd.z * smp.tangent.x;
          stuckAt = {
            s: proj.s, travelled, kmh, latN,
            headingErrDeg: Math.abs(Math.atan2(det2, dot)) * 180 / Math.PI,
          };
          break;
        }

        await waitFrame();
      }
      window.__p71drive = false;
      ov.throttle = 0; ov.brake = 1; ov.steer = 0;
      const elapsed = ctx.time - t0;
      return {
        completed: travelled >= L * 0.999,
        travelled, lapLength: L, lapSeconds: elapsed,
        offMetres, offPct: (100 * offMetres) / Math.max(1, travelled),
        worstLatN, minKmh, maxKmh, meanKmh: (travelled / Math.max(0.01, elapsed)) * 3.6,
        fps: fpsN ? fpsAcc / fpsN : 0,
        firstOff, stuckAt, stuck: stuck > 900,
      };
    }, LAP_TIMEOUT);

    // ── handedness, and the racing line on a NET-CLOCKWISE circuit.
    //
    // `buildRacingLine` re-derives handedness empirically by summing
    // dot(right, up × tangent) over the whole circuit, so a clockwise layout is
    // handled BY CONSTRUCTION — but the Club circuit is the first thing that
    // has ever driven that path with Σangle = −360, and this repo has shipped
    // two inverted-sign bugs, both caught by the player rather than by a test.
    //
    // So: READ Traffic's own derived `rightSign` rather than recompute it (a
    // reimplementation here would just be a second chance to get the sign
    // wrong), and then check the thing that actually matters — that the rivals
    // are on the tarmac. Apex amplitude is `usable · smoothstep(1/2000, 1/450,
    // |k|)` and far more of the Club lap is tighter than R450, so the line runs
    // near full width almost everywhere; `usable` is what keeps it on the road
    // at the 3.35 m sections.
    const line = await page.evaluate(async () => {
      const ctx = window.__game;
      const t = ctx.traffic, road = ctx.road;
      if (!t || !road) return null;
      const rs = {
        position: ctx.physics.position.clone(),
        tangent: ctx.physics.position.clone(),
        right: ctx.physics.position.clone(),
        halfWidth: 6, banking: 0, curvature: 0, distance: 0,
      };
      // The same sum Traffic makes, for the record: dot(right, up × tangent).
      let acc = 0, n = 0;
      for (let s = 0; s < road.length; s += 8) {
        road.sampleAt(s, rs);
        acc += rs.right.x * rs.tangent.z - rs.right.z * rs.tangent.x;
        n++;
      }
      // Every published rival footprint, projected back onto the road.
      let worstLatN = 0, offCount = 0, cars = 0;
      const bodies = t.bodies || t.carBodies || null;
      const list = Array.isArray(bodies) ? bodies : null;
      if (list) {
        for (const b of list) {
          const p = b.position || b;
          if (!p || typeof p.x !== 'number') continue;
          const pr = road.projectPoint(p.x, p.z);
          road.sampleAt(pr.s, rs);
          const latN = Math.abs(pr.lateral) / Math.max(0.5, rs.halfWidth);
          if (latN > worstLatN) worstLatN = latN;
          if (latN > 1) offCount++;
          cars++;
        }
      }
      // `gridClearance()` is exported, pure, and needs no GL — it exists so the
      // start grid can be ASSERTED rather than argued, and a new layout moving
      // the grid onto different geometry is exactly the case it was written
      // for. Call the real thing rather than re-deriving footprints here.
      let grid = null;
      try {
        const T = await import('/src/gameplay/Traffic.ts');
        if (typeof T.gridClearance === 'function') {
          const rs2 = {
            position: ctx.physics.position.clone(),
            tangent: ctx.physics.position.clone(),
            right: ctx.physics.position.clone(),
            halfWidth: 6, banking: 0, curvature: 0, distance: 0,
          };
          grid = T.gridClearance(road, rs2, (T.PLAYER_GRID_SLOT ?? 7) + 1,
            T.PLAYER_GRID_SLOT ?? 7, 6.5, 2.0);
        }
      } catch (e) { grid = { error: String(e).slice(0, 120) }; }

      return {
        handAccTraffic: acc / Math.max(1, n),
        samples: n,
        rightSign: typeof t.rightSign === 'number' ? t.rightSign : null,
        rivalCount: cars, rivalWorstLatN: worstLatN, rivalsOffTarmac: offCount,
        grid,
      };
    });

    const renderInfo = await page.evaluate(() => {
      const r = window.__game.renderer;
      return {
        draws: r.info.render.calls, tris: r.info.render.triangles,
        programs: r.info.programs.length, tier: window.__game.quality.tier,
      };
    });

    report.live[id] = { booted: true, bootMs, menuSeenId, stats, sight, section, props, lap, renderInfo, line, errors, warnings };

    console.log(`   built in ${(bootMs / 1000).toFixed(1)} s   circuitId reported by road: ${stats.circuitId}`);
    console.log(`   length ${num(stats.lengthKm, 3)} km   ${stats.frames} frames   graded with: ${stats.gradedWith}`);
    console.log(`   closure: det ${num(stats.closureDet, 3)}   free straights solved ${num(stats.freeLen0, 0)} / ${num(stats.freeLen1, 0)} m` +
      `   (authored adjust ${num(stats.freeAdjust0, 0)} / ${num(stats.freeAdjust1, 0)})`);
    console.log(`            pre-solve residual ${num(stats.closureResidualPreSolve, 1)} m   SEAM CURVATURE STEP ${stats.seamCurvatureStep.toExponential(2)} 1/m`);
    console.log(`   plan: extent ${num(stats.extentX, 0)}×${num(stats.extentZ, 0)} m   maxAbs ${num(stats.boundsMaxAbsX, 0)}/${num(stats.boundsMaxAbsZ, 0)} m (wall 1690)`);
    console.log(`         min self-approach ${num(stats.minSelfApproach, 1)} m at s=${num(stats.selfApproachAtA, 0)}/${num(stats.selfApproachAtB, 0)} (floor 120)`);
    console.log(`   profile: relief ${num(stats.elevationRange, 0)} m   max grade ${num(stats.maxGradePct, 1)} %   max |y''| ${stats.maxVerticalCurvature.toExponential(2)}`);
    console.log(`            authored vs built elevation: r = ${sight.profileR >= 0 ? '+' : ''}${num(sight.profileR, 3)}` +
      ` (R² ${num(sight.profileR2, 3)}) — positive means the solver KEPT the author's shape,` +
      ` negative means the terrain inverted it`);
    console.log(`            cut/fill vs UNGRADED ground: mean ${num(stats.meanCutFill, 1)} m, worst ${num(stats.maxCutFill, 1)} m`);
    console.log(`   section: R_min ${num(stats.minRadius, 0)} m   hw ${num(stats.minHalfWidth, 2)}–${num(stats.maxHalfWidth, 2)} m` +
      `   bank ≤ ${num(stats.maxBankDeg, 1)}°   kerb ${num(stats.kerbMetres, 0)} m (${num(stats.bothSidesKerbMetres, 0)} both sides)`);
    console.log(`   grid   : hw at s∈[−45,0] ≥ ${num(stats.gridMinHalfWidth, 2)} m (needs 2.92)   max |k| there ${stats.gridMaxCurvature.toExponential(2)}`);
    if (section && section.length) {
      // Only the corners — a straight's width is not a passing question — and
      // only the narrow half, sorted, so the table is the answer rather than a
      // dump of every element.
      const corners = section.filter((e) => e.minRadius > 0 && e.minRadius < 400)
        .sort((a, b) => a.minHalfWidth - b.minHalfWidth).slice(0, 6);
      console.log('   width  : narrowest CORNERS as built (blur + clamp applied), two cars are ~2.0 m wide');
      console.log('            ' + pad('element', 20) + padL('R m', 7) + padL('min hw', 8) + padL('carriage', 10) + padL('at s', 8) + padL('gap/car', 9));
      for (const e of corners) {
        console.log('            ' + pad(e.name, 20) + padL(num(e.minRadius, 0), 7) + padL(num(e.minHalfWidth, 2), 8) +
          padL(num(e.minHalfWidth * 2, 2) + ' m', 10) + padL(num(e.minAt, 0), 8) +
          padL(num((e.minHalfWidth * 2 - 4.0) / 2, 2) + ' m', 9));
      }
    }
    console.log(`   sight  : crest SSD (eye 1.08 m → object 0.60 m) on the BUILT centreline —` +
      ` worst ${num(sight.worst, 0)} m at s=${num(sight.worstS, 0)}, mean ${num(sight.mean, 0)} m,` +
      ` ${num(sight.pctUnder200, 0)} % of the lap under 200 m (${num(sight.pctUnder120, 0)} % under 120)`);
    if (sight.signature) {
      const sg = sight.signature;
      console.log(`            signature "${sg.name}": min ${num(sg.min, 0)} m at s=${num(sg.at, 0)}` +
        (sg.maxSight === null
          ? '  (RECORDED ONLY — this layout claims no sight feature; see SIGHT_SIGNATURES)'
          : `  (needs ${sg.minSight}–${sg.maxSight} m, window ${num(sg.s0, 0)}–${num(sg.s1, 0)} m)`));
      console.log('            ' + pad('s', 8) + padL('y m', 8) + padL('grade %', 9) + padL('sight m', 9));
      for (const r of sg.profile) {
        console.log('            ' + pad(num(r.s, 0), 8) + padL(num(r.y, 1), 8) + padL(num(r.gradePct, 1), 9) + padL(num(r.sight, 0), 9));
      }
    }
    if (line) {
      console.log(`   handed : Σdot(right, up×tangent)/n = ${num(line.handAccTraffic, 3)} over ${line.samples} samples` +
        ` → Traffic's own rightSign = ${line.rightSign ?? '(not readable)'}  (+1 means right === cross(tangent, up), the true visual right)`);
      console.log(`   rivals : ${line.rivalCount} published footprints, worst |lat| ${num(line.rivalWorstLatN, 2)} half-widths, ${line.rivalsOffTarmac} off tarmac`);
      const g = line.grid;
      if (g && !g.error) {
        console.log(`   grid   : gridClearance() minGap ${num(g.minGap, 2)} m (slots ${g.minGapSlots})` +
          `, tarmac left under the outermost car ${num(g.minTarmac, 2)} m, |lat| ${num(g.latMin, 2)}–${num(g.latMax, 2)} m`);
      } else if (g) {
        console.log(`   grid   : gridClearance() unavailable — ${g.error}`);
      }
    }
    console.log(`   LAP    : ${lap.completed ? '✓ COMPLETED' : '✗ DID NOT COMPLETE'}  ${num(lap.travelled, 0)} / ${num(lap.lapLength, 0)} m` +
      `  in ${Math.floor(lap.lapSeconds / 60)}:${(lap.lapSeconds % 60).toFixed(1).padStart(4, '0')}`);
    console.log(`            mean ${num(lap.meanKmh, 0)} km/h, peak ${num(lap.maxKmh, 0)} km/h, off-tarmac ${num(lap.offMetres, 0)} m (${num(lap.offPct, 1)} %), worst |lat| ${num(lap.worstLatN, 2)} half-widths`);
    if (lap.firstOff) {
      const f = lap.firstOff;
      console.log(`            first went off at s=${num(f.s, 0)} m doing ${num(f.kmh, 0)} km/h against a target of ${num(f.targetKmh, 0)}` +
        `; binding corner ${num(f.bindingAheadM, 0)} m ahead, R ${num(f.bindingRadius, 0)} m; hw ${num(f.hw, 2)} m`);
    }
    if (lap.stuckAt) {
      const he = lap.stuckAt.headingErrDeg;
      console.log(`            gave up (no progress for 900 frames) at s=${num(lap.stuckAt.s, 0)},` +
        ` ${num(lap.stuckAt.kmh, 0)} km/h, |lat| ${num(lap.stuckAt.latN, 2)} hw` +
        (typeof he === 'number' ? `, heading ${num(he, 0)}° off the road tangent` : ''));
      if (typeof he === 'number' && he > 100) {
        console.log('            → THE CAR IS POINTING BACK DOWN THE ROAD. This autopilot is a pure');
        console.log('              pursuit follower with no reverse gear, so a spin is unrecoverable');
        console.log('              by construction. That is a limit of the harness, not of the layout —');
        console.log('              check the off-track excursion above for what the circuit did wrong.');
      }
    }
    console.log(`   render : ${num(lap.fps, 1)} fps   ${renderInfo.draws} draws   ${(renderInfo.tris / 1e6).toFixed(2)} M tris   ${renderInfo.programs} programs   tier ${renderInfo.tier}`);
    console.log(`   console: ${errors.length} errors, ${warnings.length} warnings`);
    for (const e of errors.slice(0, 8)) console.log(`            ERROR   ${e.slice(0, 160)}`);
    for (const w of warnings.slice(0, 8)) console.log(`            warn    ${w.slice(0, 160)}`);
    console.log('');

    await ctxPage.close();
    return true;
  };

  for (const id of ids) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await measure(id, attempt);
        break;
      } catch (e) {
        const msg = String(e.message || e);
        const transient = /Execution context was destroyed|Target closed|navigation|detached/i.test(msg);
        console.log(`   ${transient ? '↻ page reloaded under the probe' : '✗ error'}: ${msg.slice(0, 160)}`);
        if (!transient || attempt === 3) {
          report.live[id] = report.live[id] || { booted: false, errors: [msg] };
          break;
        }
      }
    }
  }
}

await browser.close();

// ════════════════════════════════════════════════ verdict

console.log('\n████ VERDICT\n');
let fail = 0;
const check = (name, ok, detail) => {
  if (!ok) fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${pad(name, 44)} ${detail}`);
  return ok;
};

for (const c of offline.circuits) {
  check(`${c.info.id}: schema valid`, c.validation.ok, c.validation.errors.join('; ') || '');
  check(`${c.info.id}: menu outline`, c.outlineOk, '');
  const live = report.live[c.info.id];
  if (!live) continue;
  if (!live.booted) { check(`${c.info.id}: boots`, false, 'did not reach __game'); continue; }
  const s = live.stats;
  check(`${c.info.id}: boots`, true, `${(live.bootMs / 1000).toFixed(1)} s`);
  check(`${c.info.id}: built the selected layout`, s.circuitId === c.info.id, `${s.circuitId}`);
  check(`${c.info.id}: terrain corridor graded`, String(s.gradedWith).startsWith('flattenCorridor'), `${s.gradedWith}`);
  // Earthworks are a PER-LAYOUT budget, not a universal one.
  //
  // The Grand Prix circuit ships a 79 m cut at the south-west massif crossing
  // and always has — it is written into the MAX_GRADE docstring in
  // RoadNetwork.ts as the measured cost of holding a 16 % grade cap on this
  // terrain, and the corridor grading carves it with a real batter. Gating it
  // at the new circuit's 45 m budget would report the incumbent as broken,
  // which is a bug in the test. GP is gated against its own shipped numbers so
  // a regression is still caught; the Club circuit gets the design budget.
  const cutBudget = CUT_BUDGET[c.info.id] ?? 45;
  check(`${c.info.id}: maxGradePct ≤ 16`, s.maxGradePct <= 16.05, `${num(s.maxGradePct, 1)} %`);
  check(`${c.info.id}: maxCutFill ≤ ${cutBudget} m`, s.maxCutFill <= cutBudget,
    `${num(s.maxCutFill, 1)} m` + (c.info.id === 'ashcombe-gp' ? ' (shipped baseline 79 m)' : ''));
  check(`${c.info.id}: minSelfApproach ≥ 120 m`, s.minSelfApproach >= 120, `${num(s.minSelfApproach, 1)} m`);
  check(`${c.info.id}: boundsMaxAbs ≤ 1500 m`, Math.max(s.boundsMaxAbsX, s.boundsMaxAbsZ) <= 1500,
    `${num(Math.max(s.boundsMaxAbsX, s.boundsMaxAbsZ), 0)} m`);
  check(`${c.info.id}: grid half-width ≥ 2.92 m`, s.gridMinHalfWidth >= 2.92, `${num(s.gridMinHalfWidth, 2)} m`);

  // ── the sight-distance gates.
  //
  // Two separate claims, deliberately not one. The FLOOR is a fairness gate on
  // the whole lap: below it a corner is not blind, it is a trap, and it applies
  // to any layout anyone ever adds. The SIGNATURE gate is a feature gate: the
  // corner each layout is sold on has to actually be blind on the road as
  // built. Neither existed before; the second circuit's headline feature was
  // terrain luck for two builds because nothing measured it.
  const sd = live.sight;
  if (sd) {
    const spec = SIGHT_SIGNATURES[c.info.id];
    check(`${c.info.id}: lap-wide sight floor ≥ 55 m`, sd.worst >= 55,
      `worst ${num(sd.worst, 0)} m at s=${num(sd.worstS, 0)}`);
    if (sd.signature && spec && spec.maxSight === null) {
      // Recorded, not gated — see the SIGHT_SIGNATURES comment. Printed as a
      // measurement so a future change to it is visible in a diff of this
      // output, without pretending there is a feature here to protect.
      console.log(`  ----  ${pad(`${c.info.id}: "${spec.element}" sight (recorded, not gated)`, 38)} ` +
        `${num(sd.signature.min, 0)} m at s=${num(sd.signature.at, 0)}, against a lap mean of ${num(sd.mean, 0)} m` +
        `${sd.signature.min > sd.mean ? ' — MORE open than the lap average; the name overstates it' : ''}`);
    } else if (sd.signature && spec) {
      check(`${c.info.id}: "${spec.element}" approach is blind`,
        sd.signature.min <= spec.maxSight && sd.signature.min >= spec.minSight,
        `${num(sd.signature.min, 0)} m at s=${num(sd.signature.at, 0)} ` +
        `(needs ${spec.minSight}–${spec.maxSight} m)`);
    } else {
      check(`${c.info.id}: signature sight window located`, false,
        `no SIGHT_SIGNATURES entry, or element "${spec ? spec.element : '?'}" not found in the layout`);
    }
  }
  const g = live.line && live.line.grid;
  if (g && !g.error) {
    check(`${c.info.id}: grid cars do not overlap`, g.minGap > 0, `minGap ${num(g.minGap, 2)} m`);
    check(`${c.info.id}: grid cars stay on tarmac`, g.minTarmac > 0, `${num(g.minTarmac, 2)} m of tarmac left`);
  }
  if (live.line) {
    check(`${c.info.id}: rivals on tarmac after a lap`, live.line.rivalsOffTarmac === 0,
      `${live.line.rivalsOffTarmac} of ${live.line.rivalCount} off, worst ${num(live.line.rivalWorstLatN, 2)} hw`);
  }
  check(`${c.info.id}: menu lengthKm within 1 %`,
    Math.abs(c.info.lengthKm - s.lengthKm) / s.lengthKm < 0.01,
    `menu ${c.info.lengthKm} vs real ${num(s.lengthKm, 3)}`);
  // ── THIS CHECK IS NOT DETERMINISTIC, AND THE GRAND PRIX IS WHY.
  //
  // The autopilot is a pure-pursuit follower with no reverse gear (see the
  // stuck branch above). On Ashcombe GP it arrives at T1 Gateway off a 2137 m
  // straight at over 240 km/h, and the shipped baseline in
  // `docs/evidence/probe71.json` records it going off there too — worst |lat|
  // 3.37 half-widths, 1.78 % of the lap off tarmac — and recovering. Whether it
  // recovers or ends up pointing the wrong way is a coin toss on how the
  // excursion ends. MEASURED IN ONE SITTING, on a build whose GP road is
  // identical to that baseline on all 22 layout statistics: one run beached at
  // s = 3888, the next two completed 10037 / 10037 m in 3:36.
  //
  // So a red line here means "look at the excursion telemetry above", not "the
  // circuit is broken". Re-run before concluding anything, and compare the
  // stats block against the committed baseline first — if the road is the same
  // road, the layout is not what changed.
  check(`${c.info.id}: autopilot completes a lap`, live.lap.completed,
    `${num(live.lap.travelled, 0)} / ${num(live.lap.lapLength, 0)} m` +
    (live.lap.completed ? '' : '  — NOT DETERMINISTIC, re-run; see the note in this file'));
  check(`${c.info.id}: no console errors`, live.errors.length === 0, `${live.errors.length}`);
}

// ════════════════════════════════════════════════ what did NOT get built
//
// A per-layout total tells you the Club is thinner. It does not tell you which
// structures are missing, and that is the only form of the question anyone can
// act on: a score-gated structure that found no site looks exactly like "a
// smaller circuit has fewer props" in every aggregate.
//
// So this diffs the built scene by mesh name across every layout that booted,
// and prints per-kilometre densities beside the raw counts because the Club is
// half the length and the raw numbers are therefore not the comparison.
{
  const built = Object.entries(report.live)
    .filter(([, v]) => v && v.booted && v.props && !v.props.error);
  if (built.length >= 2) {
    console.log('\n████ PROPS — what each layout actually placed\n');
    const names = new Set();
    for (const [, v] of built) for (const k of Object.keys(v.props.byName)) names.add(k);
    const km = (id) => report.live[id].stats.lengthKm;

    console.log('  ' + pad('mesh name', 34) + built.map(([id]) => padL(id, 22)).join(''));
    console.log('  ' + pad('', 34) + built.map(() => padL('inst  (per km)', 22)).join(''));
    const missing = [];
    for (const n of [...names].sort()) {
      const cells = built.map(([id, v]) => {
        const e = v.props.byName[n];
        return e ? padL(`${e.instances}  (${(e.instances / km(id)).toFixed(1)})`, 22) : padL('—  ABSENT', 22);
      });
      const absentOn = built.filter(([, v]) => !v.props.byName[n]).map(([id]) => id);
      if (absentOn.length && absentOn.length < built.length && !PROPS_EXPECTED_ABSENT[n]) {
        missing.push({ name: n, absentOn });
      }
      console.log('  ' + pad(n, 34) + cells.join(''));
    }
    console.log('  ' + pad('TOTAL', 34) + built.map(([id, v]) =>
      padL(`${v.props.instances}  (${(v.props.instances / km(id)).toFixed(0)})`, 22)).join(''));
    console.log('  ' + pad('triangles', 34) + built.map(([, v]) => padL(String(v.props.tris), 22)).join(''));

    if (missing.length) {
      console.log('\n  STRUCTURES THAT DID NOT PLACE ON EVERY LAYOUT — each needs a decision,');
      console.log('  accept or lower the gate; a second circuit should not ship visibly');
      console.log('  cheaper than the first by accident:');
      for (const m of missing) console.log(`    ${pad(m.name, 34)} absent on: ${m.absentOn.join(', ')}`);
    } else {
      console.log('\n  Every named structure placed on every layout it was meant to.');
    }
    for (const [n, why] of Object.entries(PROPS_EXPECTED_ABSENT)) {
      const absentOn = built.filter(([, v]) => !v.props.byName[n]).map(([id]) => id);
      if (absentOn.length) console.log(`    ${pad(n, 34)} absent on ${absentOn.join(', ')} — ${why}`);
    }
    report.propsDiff = missing;
  }
}

console.log(`\n  ${fail === 0 ? 'ALL CHECKS PASS' : `${fail} CHECK(S) FAILED`}\n`);

if (OUT) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/probe71.json`, JSON.stringify(report, null, 2));
  console.log(`  wrote ${OUT}/probe71.json`);
}
process.exit(fail === 0 && offlineFail === 0 && mutantFail === 0 && storageFail === 0 ? 0 : 1);
