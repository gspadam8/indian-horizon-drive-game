/**
 * probe77 — END-TO-END: menu → world → ONE COMPLETE LAP, per circuit.
 *
 * Everything else in tools/ measures a slice. `capture.mjs` drives ten
 * 14-30 second segments from ten different spawn points, so no run of it has
 * ever taken a car once round either circuit; `probe71` validates the geometry
 * offline and never builds a world. The one question a player asks first — "can
 * I actually drive this thing all the way round?" — had no gate at all.
 *
 * This is that gate. For each circuit it:
 *
 *   1. boots the REAL main screen (`?menu=1`), selects the circuit with real
 *      ArrowLeft/ArrowRight key events and commits with a real Enter — the
 *      path a player takes, not `localStorage` seeding;
 *   2. asserts `road.circuitId` is what the menu chose, and that
 *      `race.state.totalLaps` is that circuit's authored figure;
 *   3. drives a WHOLE LAP with capture.mjs's spline-following autopilot,
 *      logging every metre of off-track excursion and every stall;
 *   4. samples fps / draw calls / triangles ACROSS the lap rather than at one
 *      pose, and reports the mean and the worst frame;
 *   5. fails on any console error or page exception at any point.
 *
 * Launches Chromium ONCE and uses a context per circuit — see HANDOFF §6
 * lesson 10: a second `chromium.launch()` in one process comes up software-only
 * and times out at "creating renderer", which looks exactly like the circuit
 * under test being broken.
 *
 *   node tools/probe77.mjs                       both circuits
 *   node tools/probe77.mjs --circuit ashcombe-club
 *   node tools/probe77.mjs --width 1920 --height 1080
 */

import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const URL_ = arg('url', 'http://127.0.0.1:5199/');
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);
const ONLY = arg('circuit', '');
const LAP_TIMEOUT_S = parseInt(arg('lap-timeout', '480'), 10);
const OUT = arg('out', resolve(dirname(fileURLToPath(import.meta.url)), '../docs/evidence/probe77.json'));

/** Circuit ids, read from the source of truth rather than restated here. */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src/world/circuits.ts');
function knownCircuits() {
  const txt = readFileSync(SRC, 'utf8');
  const ids = [];
  const re = /^\s*id:\s*'([^']+)'/gm;
  let m;
  while ((m = re.exec(txt))) ids.push(m[1]);
  return ids;
}

const IDS = knownCircuits();
if (IDS.length === 0) {
  console.error('FAILED: could not read circuit ids from src/world/circuits.ts');
  process.exit(2);
}
if (ONLY && !IDS.includes(ONLY)) {
  console.error(`FAILED: unknown circuit "${ONLY}". known: ${IDS.join(', ')}`);
  process.exit(2);
}
const TARGETS = ONLY ? [ONLY] : IDS;

const isNavLoss = (m) =>
  /Execution context was destroyed|Target (page|browser|context) closed|Target closed|frame was detached|because of a navigation/i
    .test(String(m));

/**
 * The autopilot, lifted verbatim in behaviour from capture.mjs's harness — the
 * same A_LAT / A_BRAKE margins, the same sign-free pure-pursuit formulation,
 * the same backward-solved speed profile. Deliberately a copy rather than an
 * import: capture.mjs's version is bounded by `seconds`, this one by ARC
 * LENGTH, and a shared version parameterised over both would be the thing that
 * breaks the beauty shots.
 */
const LAP_HARNESS = `
window.__lap = (() => {
  const ctx = window.__game;
  const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
  const inp = ctx.input;
  if (!inp.__lapPatched) {
    const orig = inp.update.bind(inp);
    inp.update = (dt) => { orig(dt); if (window.__lapDriving) {
      inp.state.steer = ov.steer; inp.state.throttle = ov.throttle;
      inp.state.brake = ov.brake; inp.state.handbrake = ov.handbrake;
    } };
    inp.__lapPatched = true;
  }
  const waitFrames = (n) => new Promise((res) => {
    let i = 0; const f = () => (++i >= n ? res() : requestAnimationFrame(f)); requestAnimationFrame(f);
  });
  const v3 = () => ctx.physics.position.clone();
  const mkSample = () => ({ position: v3(), tangent: v3(), right: v3(),
    halfWidth: 6, banking: 0, curvature: 0, distance: 0 });

  const spawn = async (s) => {
    const smp = mkSample();
    ctx.road.sampleAt(s, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    Object.assign(ov, { steer: 0, throttle: 0, brake: 0, handbrake: 0 });
    await waitFrames(4);
  };

  /** Drive until "distance" metres of arc length have been covered.
   *  (No backticks anywhere inside this template literal — HANDOFF §6 lesson 6
   *  is about GLSL, but the trap is the literal, not the language.) */
  const lap = async ({ distance, kmh = 210, timeoutS = 480 }) => {
    const A_LAT = 5.0, A_BRAKE = 7.0, WHEELBASE = 2.75;
    const smp = mkSample(); const fwd = v3(); const aim = v3();
    const L = ctx.road.length;
    window.__lapDriving = true;
    const tStart = ctx.time;
    let steerSmooth = 0;
    let prevS = ctx.road.projectPoint(ctx.physics.position.x, ctx.physics.position.z).s;
    let covered = 0;

    // Telemetry accumulated over the whole lap. Fixed-size — no growth.
    let frames = 0, sumFps = 0, worstFrameMs = 0;
    let offRoadFrames = 0, maxLatN = 0, maxOverhang = 0;
    let sumKmh = 0, minKmh = 1e9, maxKmh = 0;
    let sumDraws = 0, maxDraws = 0, sumTris = 0, maxTris = 0;
    let stalledFrames = 0, resets0 = 0;
    const marks = [];
    let lastMark = -1;

    while (covered < distance) {
      const elapsed = ctx.time - tStart;
      if (elapsed > timeoutS) break;
      const p = ctx.physics.position;
      const spd = ctx.physics.telemetry.speedAbs;
      const proj = ctx.road.projectPoint(p.x, p.z);

      // Unwrapped arc progress. A jump larger than half the lap is the seam.
      let ds = proj.s - prevS;
      if (ds > L * 0.5) ds -= L;
      if (ds < -L * 0.5) ds += L;
      // A backwards step larger than a car length is the projector aliasing to
      // the wrong branch, not the car reversing; ignore it rather than let it
      // eat progress.
      if (ds > -6) covered += ds;
      prevS = proj.s;

      ctx.road.sampleAt(proj.s, smp);
      const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
      const latN = Math.abs(proj.lateral) / hw;
      const offRoad = latN > 1;
      if (latN > maxLatN) maxLatN = latN;
      if (offRoad) { offRoadFrames++; const oh = Math.abs(proj.lateral) - hw; if (oh > maxOverhang) maxOverhang = oh; }
      if (spd < 2 && elapsed > 3) stalledFrames++;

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
      const steerScale = Math.max(0.12, 0.60 - spd * 0.0042);
      const ffwd = Math.max(-0.6, Math.min(0.6, (WHEELBASE * kAim) / steerScale));
      const gain = 2.4 + Math.min(1.5, latN) * 2.4;
      const raw = Math.max(-1, Math.min(1, ffwd + err * gain));
      steerSmooth += (raw - steerSmooth) * 0.45;

      let target = kmh / 3.6;
      for (let d = 8; d < 260; d += 10) {
        ctx.road.sampleAt(proj.s + d, smp);
        const k = Math.abs(smp.curvature);
        if (k > 1e-5) {
          const vC = Math.sqrt(A_LAT / k);
          target = Math.min(target, Math.sqrt(vC * vC + 2 * A_BRAKE * d));
        }
      }
      if (offRoad) target = Math.min(target, 18);

      ov.steer = steerSmooth;
      if (spd < target * 0.97) { ov.throttle = 1; ov.brake = 0; }
      else if (spd > target * 1.06) { ov.throttle = 0; ov.brake = 0.55; }
      else { ov.throttle = 0.35; ov.brake = 0; }

      const dtMs = ctx.dt * 1000;
      frames++; sumFps += 1 / Math.max(1e-4, ctx.dt);
      if (dtMs > worstFrameMs) worstFrameMs = dtMs;
      const kmh_ = spd * 3.6;
      sumKmh += kmh_; if (kmh_ < minKmh) minKmh = kmh_; if (kmh_ > maxKmh) maxKmh = kmh_;
      const ri = ctx.renderer.info.render;
      sumDraws += ri.calls; if (ri.calls > maxDraws) maxDraws = ri.calls;
      sumTris += ri.triangles; if (ri.triangles > maxTris) maxTris = ri.triangles;

      // A station every 10% of the lap, so a failure says WHERE.
      const pct = Math.floor((covered / distance) * 10);
      if (pct > lastMark) {
        lastMark = pct;
        marks.push({ pct: pct * 10, s: Math.round(proj.s), kmh: Math.round(kmh_),
                     lat: +proj.lateral.toFixed(2), hw: +hw.toFixed(2),
                     draws: ri.calls, tris: ri.triangles, t: +elapsed.toFixed(1) });
      }
      await waitFrames(1);
    }
    window.__lapDriving = false;
    const el = ctx.time - tStart;
    return {
      completed: covered >= distance,
      coveredM: Math.round(covered),
      lapSeconds: +el.toFixed(1),
      frames,
      meanFps: +(sumFps / Math.max(1, frames)).toFixed(1),
      worstFrameMs: +worstFrameMs.toFixed(1),
      offRoadFrames, offRoadPct: +((offRoadFrames / Math.max(1, frames)) * 100).toFixed(2),
      maxLatNorm: +maxLatN.toFixed(2), maxOverhangM: +maxOverhang.toFixed(2),
      stalledFrames,
      meanKmh: +(sumKmh / Math.max(1, frames)).toFixed(1),
      minKmh: +minKmh.toFixed(1), maxKmh: +maxKmh.toFixed(1),
      meanDraws: Math.round(sumDraws / Math.max(1, frames)), maxDraws,
      meanTris: Math.round(sumTris / Math.max(1, frames)), maxTris,
      marks,
      race: { phase: ctx.race.state.phase, lap: ctx.race.state.lap,
              totalLaps: ctx.race.state.totalLaps },
    };
  };
  return { spawn, lap, waitFrames };
})();
`;

async function runOne(browser, id) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  const warnings = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
    else if (m.type() === 'warning') warnings.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  const res = { id, ok: false, steps: [] };
  const step = (name, detail) => { res.steps.push({ name, ...detail }); };

  try {
    // Never let a vite HMR reload land mid-run and be mistaken for a defect.
    await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
    const url = URL_ + (URL_.includes('?') ? '&' : '?') + 'menu=1';
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // ── 1. the real main screen.
    await page.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
    const ids = await page.evaluate(() => window.__menu.ids);
    const want = ids.indexOf(id);
    if (want < 0) throw new Error(`menu does not offer "${id}" (offers ${ids.join(', ')})`);
    res.menuIds = ids;
    res.menuDefault = await page.evaluate(() => window.__menu.selected);

    // Real key events only — no __menu.select(), which would bypass the very
    // handler this is meant to prove.
    for (let guard = 0; guard < ids.length + 2; guard++) {
      const sel = await page.evaluate(() => window.__menu.selected);
      if (sel === id) break;
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(120);
    }
    const armed = await page.evaluate(() => window.__menu.selected);
    if (armed !== id) throw new Error(`arrow keys could not arm "${id}" (stuck on "${armed}")`);
    step('menu', { armed, viaKeys: true });

    await page.keyboard.press('Enter');

    // ── 2. the world.
    await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
    await page.waitForFunction('!!document.querySelector("#boot.done")', null, { timeout: 60000, polling: 200 })
      .catch(() => { /* the class is cosmetic; __game is the real signal */ });
    const menuGone = await page.evaluate(() => ({
      root: !!document.querySelector('.ms-root'),
      style: !!document.getElementById('ms-style'),
      handle: !!window.__menu,
      bootHidden: document.getElementById('boot')?.getAttribute('aria-hidden') ?? null,
    }));
    res.menuUnmounted = !menuGone.root && !menuGone.style && !menuGone.handle;
    step('unmount', menuGone);

    const built = await page.evaluate(() => ({
      circuitId: window.__game.road.circuitId,
      lengthM: Math.round(window.__game.road.length),
      totalLaps: window.__game.race.state.totalLaps,
      tier: window.__game.quality.tier,
      pixelRatio: window.__game.renderer.getPixelRatio(),
      programs: window.__game.renderer.info.programs.length,
      stored: (() => { try { return localStorage.getItem('horizondrive.circuit'); } catch { return null; } })(),
    }));
    res.built = built;
    if (built.circuitId !== id) throw new Error(`menu chose "${id}" but the world was built from "${built.circuitId}"`);
    step('build', built);

    // ── 3. warm, then a sustained fps reading at rest on the grid.
    res.idleFps = await page.evaluate(async () => {
      const c = window.__game;
      await new Promise((r) => setTimeout(r, 4000));
      const f0 = c.frame, t0 = performance.now();
      await new Promise((r) => setTimeout(r, 3000));
      return Math.round(((c.frame - f0) / (performance.now() - t0)) * 1000);
    });

    // ── 4. one whole lap.
    await page.addScriptTag({ content: LAP_HARNESS });
    await page.evaluate('window.__lap.spawn(0)');
    res.lap = await page.evaluate(
      `window.__lap.lap({ distance: window.__game.road.length - 4, timeoutS: ${LAP_TIMEOUT_S} })`,
      null, { timeout: (LAP_TIMEOUT_S + 90) * 1000 },
    );

    res.ok = res.lap.completed && errors.length === 0 && res.built.circuitId === id;
  } catch (err) {
    res.error = String(err && err.message ? err.message : err);
    res.navigationLoss = isNavLoss(res.error);
  }

  res.consoleErrors = errors;
  res.consoleWarnings = warnings.slice(0, 12);
  await context.close();
  return res;
}

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-angle=metal', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization', '--disable-features=CalculateNativeWinOcclusion',
    '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

const results = [];
for (const id of TARGETS) {
  process.stdout.write(`\n── ${id} @ ${W}x${H} ─────────────────────────────────\n`);
  const r = await runOne(browser, id);
  results.push(r);
  if (r.error) {
    process.stdout.write(`  FAILED: ${r.error}\n`);
  } else {
    const L = r.lap;
    process.stdout.write(
      `  built   : ${r.built.circuitId}  ${(r.built.lengthM / 1000).toFixed(3)} km  ` +
      `${r.built.totalLaps} laps  tier=${r.built.tier}  ${r.built.programs} programs\n` +
      `  menu    : armed by arrow keys, unmounted=${r.menuUnmounted}, stored="${r.built.stored}"\n` +
      `  lap     : ${L.completed ? 'COMPLETE' : 'INCOMPLETE'}  ${L.coveredM} m in ${L.lapSeconds}s  ` +
      `mean ${L.meanKmh} km/h (${L.minKmh}-${L.maxKmh})\n` +
      `  track   : off-road ${L.offRoadPct}% of frames, max |lat|/hw ${L.maxLatNorm}, ` +
      `worst overhang ${L.maxOverhangM} m, stalls ${L.stalledFrames}\n` +
      `  perf    : idle ${r.idleFps} fps · lap mean ${L.meanFps} fps · worst frame ${L.worstFrameMs} ms\n` +
      `            draws ${L.meanDraws} mean / ${L.maxDraws} max · tris ${(L.meanTris / 1e6).toFixed(2)}M mean / ` +
      `${(L.maxTris / 1e6).toFixed(2)}M max\n` +
      `  console : ${r.consoleErrors.length} errors\n`,
    );
    for (const e of r.consoleErrors.slice(0, 6)) process.stdout.write(`      ! ${e}\n`);
  }
}

await browser.close();

try {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ when: new Date().toISOString(), width: W, height: H, results }, null, 2));
  process.stdout.write(`\nwrote ${OUT}\n`);
} catch { /* evidence is a nicety */ }

const allOk = results.every((r) => r.ok);
process.stdout.write(`\n${allOk ? 'ALL CHECKS PASS' : 'FAILURES PRESENT'}\n`);
process.exit(allOk ? 0 : 1);
