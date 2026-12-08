#!/usr/bin/env node
/**
 * probe75 — WHAT DOES THE SECOND CIRCUIT COST, IN MILLISECONDS OF GPU TIME.
 *
 * A second circuit shipped into a frame that HANDOFF §8 records as GPU
 * fill-bound at 25–42 fps is a performance change, and the only numbers offered
 * for it so far were frame RATES read off a machine running 27 concurrent
 * Chromiums. That is the exact error HANDOFF §6 lesson 1 was written about:
 * frame rate is reciprocal, so an fps delta without its baseline is unreadable,
 * and an fps delta measured under contention is not a delta at all.
 *
 * So this probe does three things nothing else in tools/ does.
 *
 *   1. IT MEASURES THE GPU, NOT THE CLOCK. `EXT_disjoint_timer_query_webgl2` is
 *      exposed by ANGLE/Metal in headless Chromium (verified on an M4), so the
 *      frame's GPU cost is READABLE rather than inferable — HANDOFF §4's rule.
 *      A TIME_ELAPSED query is opened in one rAF callback and closed in the
 *      next, which brackets exactly one full render (the Loop re-arms its own
 *      rAF at the TOP of its tick, so the game's frame always runs before this
 *      probe's callback). Disjoint frames are discarded, not averaged in.
 *
 *      READ THE UNITS BEFORE READING THE NUMBERS. This counter is NOT elapsed
 *      wall time. Measured on this build (PART 0 re-measures it every run):
 *
 *        span  1 frame    53.9 ms GPU    25.9 ms wall
 *        span  2 frames   94.0 ms GPU    52.9 ms wall
 *        span  4 frames  196.6 ms GPU   107.9 ms wall
 *        span 16 frames  810.5 ms GPU   443.4 ms wall
 *
 *      — linear in the number of frames with a near-zero intercept, so it is a
 *      per-frame quantity; but ~1.9× the wall clock, because ANGLE/Metal sums
 *      per-pass GPU busy time and the passes of consecutive frames OVERLAP on
 *      the GPU. It is therefore a proportional RELATIVE instrument, not an
 *      absolute frame budget. Its responsiveness is real and is checked every
 *      run: hiding the scene takes it from 53.5 ms to 11.3 ms.
 *
 *      So: the ms/frame figure a human should quote is the WALL median, and
 *      the GPU counter is the corroborating signal — it is the only one of the
 *      two that still discriminates when the frame is under the 60 Hz rAF cap
 *      and wall time is pinned at 16.6 ms. Both are printed, always.
 *
 *   2. IT COMPARES AT AN IDENTICAL WORLD POSE. Terrain is built BEFORE
 *      RoadNetwork and its heightfield does not depend on the circuit, so world
 *      (x, z) means the same ground on both layouts. Fixing the camera to the
 *      same poses on both — and hiding the cars, whose grid position is
 *      necessarily different — leaves the road, its corridor grading, Scatter
 *      and Props as the ONLY difference in the frame. That is the controlled
 *      measurement; the lap average that follows is the player-facing one.
 *
 *   3. IT ALTERNATES THE ORDER AND REPORTS THE SPREAD. The circuit cannot be
 *      changed at runtime, so the two arms are two separate boots and cannot be
 *      A/B'd inside one process. Rounds therefore run GP→Club, then Club→GP,
 *      so a linear thermal or load drift cancels instead of landing entirely on
 *      one arm, and the per-round values are printed so the reader can see
 *      whether the delta is larger than the noise.
 *
 * Two confounds this handles explicitly, because either would silently answer
 * the question wrongly:
 *
 *   - THE PERF GOVERNOR. `PerfGovernor` drops the resolution scale by 0.1 every
 *     2.5 s below 48 fps, to a floor of 0.62. Both circuits are under 48 fps, so
 *     both saturate the floor — but if one did not, the slower arm would be
 *     rendering fewer pixels and the ms comparison would be meaningless. The
 *     drawing-buffer size is read at measurement time on both arms and the
 *     verdict FAILS if they differ.
 *   - SHADER COMPILATION. Measuring right after boot reports compile cost as
 *     frame cost (HANDOFF: a "12 fps" reading whose own ablation showed 60 fps
 *     seconds later). Every arm settles for a fixed warm-up before sampling.
 *
 *   node tools/probe75.mjs                        (dev server on :5199)
 *   node tools/probe75.mjs --rounds=3 --seconds=60
 *   node tools/probe75.mjs --ablate                (per-subsystem GPU cost too)
 *   node tools/probe75.mjs --out docs/evidence
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';

/** Accepts both `--k=v` and `--k v` — see the note in probe71. */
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
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);
const ROUNDS = parseInt(arg('rounds', '2'), 10);
const LAP_SECONDS = parseFloat(arg('seconds', '45'));
const ABLATE = flag('ablate');
const OUT = arg('out', '');
const IDS = arg('circuits', 'ashcombe-gp,ashcombe-club').split(',').map((s) => s.trim());

const num = (v, d = 2) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v));
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

const median = (a) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
};
const pct = (a, p) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
};

/**
 * The matched poses. A ring at 450 m around the world origin plus the origin
 * itself, all looking at (0, y, 0) — the origin is each circuit's own plan-view
 * bbox centre (`designCircuit` recentres), so this samples "the middle of the
 * playfield and its four quarters" identically on both. Height is taken from
 * the terrain under each point at run time, so a pose is never inside a hill.
 */
const POSES = [
  { name: 'centre-N', x: 0, z: -450 },
  { name: 'centre-E', x: 450, z: 0 },
  { name: 'centre-S', x: 0, z: 450 },
  { name: 'centre-W', x: -450, z: 0 },
  { name: 'origin', x: 0, z: 0, look: { x: 0, z: 900 } },
];

/**
 * Everything below runs inside the page. Kept as one string so the whole
 * measurement is installed in a single evaluate and the timer-query pump is
 * never split across two round-trips.
 */
const HARNESS = `
window.__p75 = (() => {
  const ctx = window.__game;
  const gl = ctx.renderer.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');

  // ── the GPU clock.
  //
  // Only ONE TIME_ELAPSED query may be active at a time, so this opens a query
  // in each rAF callback and closes it in the next: the bracket contains
  // exactly one game frame, because Loop re-arms its own rAF at the top of its
  // tick and therefore always runs before a callback registered from inside a
  // previous callback. Results land a few frames later, so completed queries
  // are drained lazily and disjoint ones are dropped rather than averaged in
  // (a disjoint reading is not a slow frame, it is a meaningless number).
  const pending = [];
  let open = null;
  const gpuMs = [];
  let disjointDrops = 0;

  const drain = () => {
    for (let i = pending.length - 1; i >= 0; i--) {
      const q = pending[i];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
      const bad = gl.getParameter(ext.GPU_DISJOINT_EXT);
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      pending.splice(i, 1);
      gl.deleteQuery(q);
      if (bad) { disjointDrops++; continue; }
      gpuMs.push(ns / 1e6);
    }
  };

  const raf = () => new Promise((r) => requestAnimationFrame(r));

  /** Sample n frames: GPU ms, wall ms, draw calls, triangles. */
  const sample = async (n) => {
    gpuMs.length = 0;
    disjointDrops = 0;
    const wall = [], calls = [], tris = [];
    let last = performance.now();
    for (let i = 0; i < n; i++) {
      await raf();
      const now = performance.now();
      if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(open); open = null; }
      drain();
      wall.push(now - last);
      last = now;
      calls.push(ctx.renderer.info.render.calls);
      tris.push(ctx.renderer.info.render.triangles);
      if (ext) { open = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, open); }
    }
    // let the tail of the query pipeline land
    for (let i = 0; i < 8; i++) { await raf(); drain(); }
    if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); gl.deleteQuery(open); open = null; }
    return { gpuMs: gpuMs.slice(), wall, calls, tris, disjointDrops, haveGpuClock: !!ext };
  };

  /** Drop the first m frames of every array — used to discard settle frames. */
  const settle = async (n) => { for (let i = 0; i < n; i++) await raf(); };

  // ── the instrument's own calibration, re-measured every run.
  //
  // An assertion nobody has watched fail is not an assertion, and a counter
  // nobody has calibrated is not a measurement. Two checks:
  //
  //   LINEARITY — one query bracketing K frames, serially, for K = 1, 2, 4, 8.
  //   If the counter is a per-frame quantity the total is linear in K with a
  //   near-zero intercept, and the per-frame slope is the number to compare
  //   across arms. If a future driver changes this, the run says so instead of
  //   quietly reporting a constant.
  //
  //   RESPONSIVENESS — the whole scene hidden. If GPU time does not collapse,
  //   the counter is not reading this frame's work and nothing below means
  //   anything. This is the control the pixel-ratio ablation cannot be: three's
  //   setPixelRatio does NOT resize the post chain's own render targets, so
  //   halving it moves neither counter and reads as a dead instrument when the
  //   instrument is fine. (Measured: 53.46 -> 53.25 ms. A false negative of
  //   exactly the kind HANDOFF 6.3 is about.)
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
  const calibrate = async () => {
    // Settle before calibrating. The linearity check compares spans measured
    // seconds apart, so anything still converging — terrain LOD streaming to
    // the boot pose, the last shader variants compiling — reads as a NON-linear
    // counter and fails the instrument on a perfectly good driver. Seen live:
    // 95 / 143 / 285 / 264 ms per frame on a run whose second arm then measured
    // cleanly.
    await settle(180);
    const spans = [];
    for (const K of [1, 2, 4, 8]) {
      const g = [], w = [];
      for (let r = 0; r < 8; r++) {
        await raf();
        const t0 = performance.now();
        const q = gl.createQuery();
        gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
        for (let i = 0; i < K; i++) await raf();
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        const t1 = performance.now();
        let ns = -1;
        for (let t = 0; t < 200; t++) {
          if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) { ns = gl.getQueryParameter(q, gl.QUERY_RESULT); break; }
          await raf();
        }
        gl.deleteQuery(q);
        if (ns >= 0) { g.push(ns / 1e6); w.push(t1 - t0); }
      }
      spans.push({ K, gpu: med(g), wall: med(w), gpuPerFrame: med(g) / K, wallPerFrame: med(w) / K });
    }
    const vis = ctx.scene.children.map((c) => c.visible);
    const base = await sample(60);
    ctx.scene.children.forEach((c) => { c.visible = false; });
    await settle(30);
    const dark = await sample(60);
    ctx.scene.children.forEach((c, i) => { c.visible = vis[i]; });
    await settle(30);
    return {
      spans,
      sceneOnGpuMs: med(base.gpuMs), sceneOffGpuMs: med(dark.gpuMs),
      responsiveness: med(base.gpuMs) / Math.max(1e-6, med(dark.gpuMs)),
      gpuToWall: spans.length ? spans[spans.length - 1].gpuPerFrame / spans[spans.length - 1].wallPerFrame : NaN,
    };
  };

  // ── the camera. cameraRig.update is replaced with a no-op so a pose set
  //    here is not overwritten on the next frame; the FOV is pinned too,
  //    (NB: no backticks anywhere below — this whole block is itself a
  //    template literal, the same trap HANDOFF §6.6 records for GLSL.)
  //    because the rig otherwise drives it from speed and the two arms would
  //    then be framing different amounts of world.
  const rig = ctx.cameraRig;
  const rigUpdate = rig.update.bind(rig);
  let frozen = false;
  const freezeCamera = () => { if (!frozen) { rig.update = () => {}; frozen = true; } };
  const thawCamera = () => { if (frozen) { rig.update = rigUpdate; frozen = false; } };

  const setPose = (p) => {
    const cam = ctx.camera;
    const y = ctx.terrain.sampleHeight(p.x, p.z) + 18;
    const lx = p.look ? p.look.x : 0, lz = p.look ? p.look.z : 0;
    const ly = ctx.terrain.sampleHeight(lx, lz) + 4;
    cam.position.set(p.x, y, p.z);
    cam.up.set(0, 1, 0);
    cam.lookAt(lx, ly, lz);
    cam.fov = 58;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    return { camY: y, aimY: ly };
  };

  // ── the cars. Their grid position is a property of the circuit, so leaving
  //    them visible would put a different number of cars in a "matched" frame.
  //    Hidden on BOTH arms for the static poses, restored for the lap.
  const carRoots = [];
  if (ctx.vehicleModel && ctx.vehicleModel.object) carRoots.push(ctx.vehicleModel.object);
  if (ctx.traffic && ctx.traffic.object) carRoots.push(ctx.traffic.object);
  const setCars = (v) => { for (const o of carRoots) o.visible = v; };

  // ── top-level scene groups, for the ablation. Indexed the way probe4 does it.
  const roots = [];
  for (const c of ctx.scene.children) {
    let tri = 0, meshes = 0;
    c.traverse((o) => {
      if (o.isMesh || o.isInstancedMesh) {
        meshes++;
        const g = o.geometry;
        const n = g && g.index ? g.index.count / 3 : (g && g.attributes.position ? g.attributes.position.count / 3 : 0);
        tri += n * (o.isInstancedMesh ? o.count : 1);
      }
    });
    if (meshes === 0) continue;
    roots.push({ name: c.name || (c.type + '#' + c.id), obj: c, tris: Math.round(tri), meshes });
  }
  roots.sort((a, b) => b.tris - a.tris);

  return { sample, settle, setPose, setCars, freezeCamera, thawCamera, roots, raf, calibrate };
})();
`;

/** Launch args copied from capture.mjs so these numbers are comparable to its reports. */
const LAUNCH_ARGS = [
  '--use-angle=metal',
  '--enable-unsafe-webgpu',
  '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization',
  '--disable-features=CalculateNativeWinOcclusion',
  '--force-color-profile=srgb',
  '--hide-scrollbars',
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];

/**
 * ONE BROWSER FOR THE WHOLE PROCESS, one CONTEXT per arm.
 *
 * This started out launching a fresh Chromium per arm, which is the obvious way
 * to guarantee a clean localStorage, and it silently measured only the first
 * arm: every launch after the first came up without a GPU and sat at "creating
 * renderer" until the 300 s boot timeout. The first run therefore reported
 * ashcombe-gp fine and ashcombe-club "timed out waiting for the game to boot"
 * in BOTH orderings — which reads exactly like a broken circuit and is not one
 * (the same seed booted the Club standalone in 5.7 s).
 *
 * A context gives the same storage isolation without a second GPU process, and
 * it is what probe71 already does. It is also the better measurement: both arms
 * then run against ONE GPU process rather than two differently warmed ones.
 */
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });

async function measure(id, round) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  await context.addInitScript((cid) => {
    try { localStorage.setItem('horizondrive.circuit', cid); } catch { /* private mode */ }
  }, id);
  const page = await context.newPage();
  // Kill HMR: a save by another agent mid-measurement is a full reload, which
  // destroys the context and turns a good run into a fake failure. See the same
  // block in probe71.
  await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => { /* never connect */ });

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  const out = { id, round, errors };
  try {
    await page.goto(`${ORIGIN}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // The start screen skips itself under automation, but be defensive both ways.
    const deadline = Date.now() + 300000;
    for (;;) {
      if (Date.now() > deadline) {
        // A boot timeout with no evidence is not a measurement, it is a shrug.
        // Say what the page was actually doing and what it had logged, so a
        // contended machine is distinguishable from a broken circuit.
        const st = await page.evaluate(() => ({
          ready: document.readyState,
          boot: (document.getElementById('boot-status') || {}).textContent || null,
          hasGame: !!window.__game,
          hasRoad: !!(window.__game && window.__game.road),
          menu: !!document.querySelector('[role="radiogroup"], [data-mainscreen], #mainscreen'),
        })).catch((e) => ({ evaluateFailed: String(e.message || e) }));
        throw new Error(`timed out waiting for the game to boot — page state ${JSON.stringify(st)}; ` +
          `console errors so far: ${errors.length ? errors.slice(0, 3).join(' | ') : 'none'}`);
      }
      const st = await page.evaluate(() => ({
        game: !!(window.__game && window.__game.road),
        menu: !!document.querySelector('[role="radiogroup"], [data-mainscreen], #mainscreen'),
      })).catch(() => ({ game: false, menu: false }));
      if (st.game) break;
      if (st.menu) await page.keyboard.press('Enter').catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
    }
    // ── PIN THE RESOLUTION, IMMEDIATELY, BEFORE THE GOVERNOR CAN MOVE IT.
    //
    // `PerfGovernor` drops the render scale by 0.1 every 2.5 s below 48 fps to a
    // floor of 0.62. That makes an unpinned comparison a measurement of a
    // FEEDBACK LOOP rather than of a cost: the more expensive circuit renders
    // fewer pixels, and the two frame times converge on whatever the governor
    // decided. Caught by this probe's own check on a first run at 960x540 —
    // the GP held 56 fps and stayed at scale 1.0 while the Club fell under 48
    // and was scaled to 0.85, so the arms were compared at 960x540 against
    // 816x459 and the delta was meaningless.
    //
    // The pin goes in the moment `__game` is published — the boot loop polls at
    // 300 ms and the governor has a 3 s cooldown plus a 60-sample warm-up, so
    // this always lands before its first move. Shadowing setPixelRatio is
    // enough: applyResolution only calls setSize when the ratio actually
    // changed, and post.setSize is driven from the drawing-buffer size, so
    // neither can move either.
    //
    // NOTE WHAT THIS MEANS FOR THE SHIPPED GAME: with the governor live, a
    // circuit that costs more does not cost the player frame time so much as
    // resolution. The pinned number below is the true cost; the player sees
    // some of it as a softer image instead.
    out.pin = await page.evaluate(() => {
      const r = window.__game.renderer;
      const pr = r.getPixelRatio();
      r.setPixelRatio = () => {};
      return pr;
    });
    await page.waitForFunction('window.__game.frame > 120', null, { timeout: 120000, polling: 200 });

    out.built = await page.evaluate(() => ({
      circuitId: window.__game.road.circuitId,
      lengthM: window.__game.road.length,
      tier: window.__game.quality.tier,
    }));

    // ── warm up. Shader compilation and the perf governor both need to settle;
    //    the governor moves the resolution in 2.5 s steps to its 0.62 floor.
    await page.evaluate(async () => {
      const ctx = window.__game;
      ctx.env.setTimeOfDay(12.0);
      ctx.env.setWeather(0.2, 0);
      await new Promise((r) => setTimeout(r, 12000));
    });
    await page.addScriptTag({ content: HARNESS });

    out.render = await page.evaluate(() => {
      const r = window.__game.renderer;
      const gl = r.getContext();
      return {
        pixelRatio: r.getPixelRatio(),
        bufferW: gl.drawingBufferWidth,
        bufferH: gl.drawingBufferHeight,
        programs: r.info.programs ? r.info.programs.length : -1,
        gpu: (() => {
          const d = gl.getExtension('WEBGL_debug_renderer_info');
          return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'unknown';
        })(),
      };
    });

    // ── PART 0 — calibrate the counter before believing anything it says.
    out.calibration = await page.evaluate(() => window.__p75.calibrate());
    {
      const c = out.calibration;
      process.stdout.write(`      calib: span 1/2/4/8 → ` +
        c.spans.map((s) => num(s.gpuPerFrame, 1)).join(' / ') + ' ms per frame; ' +
        `gpu:wall ${num(c.gpuToWall)}×; scene on/off ${num(c.sceneOnGpuMs, 1)}→${num(c.sceneOffGpuMs, 1)} ms ` +
        `(${num(c.responsiveness, 1)}× response)\n`);
    }

    // ── PART 1 — matched static poses, cars hidden.
    out.poses = [];
    await page.evaluate(() => { window.__p75.freezeCamera(); window.__p75.setCars(false); });
    for (const p of POSES) {
      const r = await page.evaluate(async (pose) => {
        const P = window.__p75;
        const pos = P.setPose(pose);
        await P.settle(150);                    // terrain LOD + scatter stream in
        const s = await P.sample(150);
        return { pos, s };
      }, p);
      out.poses.push({
        name: p.name,
        gpuMs: median(r.s.gpuMs),
        gpuP90: pct(r.s.gpuMs, 90),
        wallMs: median(r.s.wall),
        calls: Math.round(median(r.s.calls)),
        tris: Math.round(median(r.s.tris)),
        n: r.s.gpuMs.length,
        disjointDrops: r.s.disjointDrops,
        haveGpuClock: r.s.haveGpuClock,
      });
      process.stdout.write(
        `      ${pad(p.name, 10)} gpu ${padL(num(median(r.s.gpuMs)), 6)} ms   wall ${padL(num(median(r.s.wall)), 6)} ms   ` +
        `${padL(Math.round(median(r.s.calls)), 4)} draws  ${padL(Math.round(median(r.s.tris)), 9)} tris\n`);
    }

    // ── PART 2 — per-subsystem ablation at one matched pose. Optional: it is
    //    the diagnostic for WHERE a delta comes from, not the delta itself.
    if (ABLATE) {
      out.ablation = await page.evaluate(async (poseName) => {
        const P = window.__p75;
        const pose = { name: poseName, x: 0, z: 0, look: { x: 0, z: 900 } };
        P.setPose(pose);
        await P.settle(150);
        const base = await P.sample(120);
        const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
        const rows = [{ name: 'baseline', gpuMs: med(base.gpuMs), tris: med(base.tris), calls: med(base.calls) }];
        for (const r of P.roots) {
          if (!r.obj.visible) continue;
          r.obj.visible = false;
          await P.settle(20);
          const s = await P.sample(90);
          r.obj.visible = true;
          rows.push({ name: 'hide ' + r.name, gpuMs: med(s.gpuMs), tris: med(s.tris), calls: med(s.calls),
            groupTris: r.tris, groupMeshes: r.meshes });
        }
        return rows;
      }, 'origin');
      for (const r of out.ablation) {
        const saved = out.ablation[0].gpuMs - r.gpuMs;
        process.stdout.write(`      ${pad(r.name, 26)} ${padL(num(r.gpuMs), 6)} ms  ` +
          `${r.name === 'baseline' ? '' : (saved >= 0 ? '−' : '+') + num(Math.abs(saved)) + ' ms'}\n`);
      }
    }

    // ── PART 3 — the lap. Cars back, camera rig back: what a player's frame
    //    actually costs on this circuit, averaged over the whole lap.
    out.lap = await page.evaluate(async (seconds) => {
      const P = window.__p75;
      const ctx = window.__game;
      P.thawCamera();
      P.setCars(true);
      ctx.cameraRig.mode = 0;

      // The capture harness's autopilot, reduced to what a cost measurement
      // needs: hold the racing line at a fixed pace so the two arms cover
      // comparable ground, and never leave the road (an off-road excursion
      // renders a different scene and is not a frame-cost sample).
      const inp = ctx.input;
      const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
      if (!inp.__p75) {
        const orig = inp.update.bind(inp);
        inp.update = (dt) => {
          orig(dt);
          if (window.__p75drive) {
            inp.state.steer = ov.steer; inp.state.throttle = ov.throttle;
            inp.state.brake = ov.brake; inp.state.handbrake = ov.handbrake;
          }
        };
        inp.__p75 = true;
      }
      const raf = () => new Promise((r) => requestAnimationFrame(r));
      while (ctx.race && ctx.race.state.phase === 'countdown') await raf();

      const v3 = () => ctx.physics.position.clone();
      const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
      const fwd = v3(), aim = v3();
      ctx.road.sampleAt(0, smp);
      ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
      await raf(); await raf(); await raf();

      const A_LAT = 5.0, A_BRAKE = 7.0, WHEELBASE = 2.75;
      const L = ctx.road.length;
      window.__p75drive = true;
      let steerSmooth = 0, prevS = 0, travelled = 0;
      const gpu = [], wall = [], calls = [], tris = [];
      let warm = 90;                                     // discard the launch
      const t0 = ctx.time;

      // The driving section runs its own copy of the timer-query pump rather
      // than calling P.sample, because the sampling has to be interleaved with
      // the autopilot's own per-frame work inside one loop — two pumps sharing
      // TIME_ELAPSED would clobber each other (only one may be active at a time).
      const gl = ctx.renderer.getContext();
      const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      const pending = [];
      let open = null, drops = 0;
      const drain = () => {
        for (let i = pending.length - 1; i >= 0; i--) {
          const q = pending[i];
          if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) continue;
          const bad = gl.getParameter(ext.GPU_DISJOINT_EXT);
          const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
          pending.splice(i, 1); gl.deleteQuery(q);
          if (bad) { drops++; continue; }
          if (warm <= 0) gpu.push(ns / 1e6);
        }
      };

      let last = performance.now();
      while (ctx.time - t0 < seconds) {
        const p = ctx.physics.position;
        const spd = ctx.physics.telemetry.speedAbs;
        const proj = ctx.road.projectPoint(p.x, p.z);
        let d = proj.s - prevS;
        if (d > L * 0.5) d -= L; else if (d < -L * 0.5) d += L;
        if (Math.abs(d) < 60) travelled += d;
        prevS = proj.s;

        ctx.road.sampleAt(proj.s, smp);
        const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
        const latN = Math.abs(proj.lateral) / hw;
        const off = Math.min(1, latN);
        const look = (7 + spd * 0.72) * (1 - off * 0.55);
        ctx.road.sampleAt(proj.s + look, smp);
        aim.copy(smp.position);
        const kAim = smp.curvature;

        fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
        const rgtX = -fwd.z, rgtZ = fwd.x;
        const dx = aim.x - p.x, dz = aim.z - p.z;
        const len = Math.hypot(dx, dz) || 1;
        const err = Math.atan2((dx / len) * rgtX + (dz / len) * rgtZ, (dx / len) * fwd.x + (dz / len) * fwd.z);
        const steerScale = Math.max(0.12, 0.6 - spd * 0.0042);
        const ffwd = Math.max(-0.6, Math.min(0.6, (WHEELBASE * kAim) / steerScale));
        const gain = 2.4 + Math.min(1.5, latN) * 2.4;
        const raw = Math.max(-1, Math.min(1, ffwd + err * gain));
        steerSmooth += (raw - steerSmooth) * 0.45;

        const horizon = Math.max(260, (spd * spd) / (2 * A_BRAKE) + 60);
        let target = 300 / 3.6;
        for (let dd = 8; dd < horizon; dd += 10) {
          ctx.road.sampleAt(proj.s + dd, smp);
          const k = Math.abs(smp.curvature);
          if (k > 1e-5) {
            const lim = Math.sqrt(A_LAT / k + 2 * A_BRAKE * dd);
            if (lim < target) target = lim;
          }
        }
        if (latN > 1) target = Math.min(target, 18);
        ov.steer = steerSmooth;
        if (spd < target * 0.97) { ov.throttle = 1; ov.brake = 0; }
        else if (spd > target * 1.06) { ov.throttle = 0; ov.brake = 0.55; }
        else { ov.throttle = 0.35; ov.brake = 0; }

        await raf();
        const now = performance.now();
        if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(open); open = null; }
        drain();
        if (warm > 0) warm--;
        else { wall.push(now - last); calls.push(ctx.renderer.info.render.calls); tris.push(ctx.renderer.info.render.triangles); }
        last = now;
        open = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, open);
      }
      if (open) { gl.endQuery(ext.TIME_ELAPSED_EXT); gl.deleteQuery(open); }
      window.__p75drive = false;
      ov.throttle = 0; ov.brake = 1; ov.steer = 0;
      return { gpu, wall, calls, tris, drops, travelled, lapLength: L, seconds: ctx.time - t0 };
    }, LAP_SECONDS);

    const l = out.lap;
    out.lapSummary = {
      gpuMs: median(l.gpu), gpuP90: pct(l.gpu, 90),
      wallMs: median(l.wall),
      calls: Math.round(median(l.calls)), tris: Math.round(median(l.tris)),
      trisMean: Math.round(l.tris.reduce((a, b) => a + b, 0) / Math.max(1, l.tris.length)),
      frames: l.gpu.length, travelled: l.travelled, lapPct: (100 * l.travelled) / l.lapLength,
    };
    process.stdout.write(
      `      ${pad('LAP', 10)} gpu ${padL(num(out.lapSummary.gpuMs), 6)} ms   wall ${padL(num(out.lapSummary.wallMs), 6)} ms   ` +
      `${padL(out.lapSummary.calls, 4)} draws  ${padL(out.lapSummary.tris, 9)} tris  ` +
      `(${num(out.lapSummary.lapPct, 0)} % of the lap, ${out.lapSummary.frames} frames)\n`);
  } catch (e) {
    out.error = String(e && e.message || e);
    process.stdout.write(`      ✗ ${out.error}\n`);
  } finally {
    await context.close();
  }
  return out;
}

// ════════════════════════════════════════════════ run

const report = { url: URL_, width: W, height: H, rounds: ROUNDS, lapSeconds: LAP_SECONDS, runs: [] };

console.log(`\n████ probe75 — circuit GPU cost, ${W}×${H}, ${ROUNDS} round(s), ${LAP_SECONDS} s lap sample\n`);
console.log('  Alternating the order each round so a linear drift in machine load does');
console.log('  not land entirely on one arm. MILLISECONDS, not fps (HANDOFF §6.1).\n');

/**
 * RUN AN EVEN NUMBER OF ROUNDS, OR THE ALTERNATION DOES NOT CANCEL.
 *
 * Position within a round is worth more than the thing being measured: the
 * second arm of a round runs on a GPU that has already been at full load for
 * four minutes, and measured here that is ~6 ms/frame — the Club came in at
 * 55.6 ms in position 2 and 49.7 ms in position 1, against a circuit-to-circuit
 * difference of about one. With an odd round count one arm draws position 1
 * more often than the other (3 rounds gives 2×p1 for the first id and only
 * 1×p1 for the second), so the alternation that was supposed to cancel the
 * drift instead bakes it into the answer.
 */
if (ROUNDS % 2 === 1) {
  console.log(`  NOTE: ${ROUNDS} rounds is ODD, so the two arms do not get the same number of`);
  console.log('  first and second slots. The position-balanced summary below drops the odd');
  console.log('  round; pass an even --rounds to use every measurement.\n');
}

for (let r = 0; r < ROUNDS; r++) {
  const order = r % 2 === 0 ? IDS : [...IDS].reverse();
  for (let pos = 0; pos < order.length; pos++) {
    const id = order[pos];
    console.log(`  round ${r + 1}  ${id}  (slot ${pos + 1} of ${order.length})`);
    // One retry per arm. A lost arm is not a cheap thing — it is a boot plus a
    // warm-up plus a lap — and a shared machine drops one occasionally; but a
    // second failure is a result, not noise, so it is recorded rather than
    // retried again.
    let res = await measure(id, r);
    if (res.error) {
      console.log('      retrying once');
      res = await measure(id, r);
    }
    res.slot = pos + 1;
    report.runs.push(res);
  }
}
await browser.close();

// The raw record is written BEFORE the verdict is computed. A summary bug
// should not throw away twenty minutes of measurement.
if (OUT) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/probe75.json`, JSON.stringify(report, null, 2));
}

// ════════════════════════════════════════════════ verdict

console.log('\n████ RESULT\n');

const byId = {};
for (const run of report.runs) {
  if (run.error) continue;
  (byId[run.id] = byId[run.id] || []).push(run);
}

const summary = {};
for (const id of IDS) {
  const runs = byId[id] || [];
  if (!runs.length) { console.log(`  ${id}: NO SUCCESSFUL RUN`); continue; }
  const s = { id, rounds: runs.length, poses: {}, lap: {}, buffer: runs[0].render, built: runs[0].built };
  for (const p of POSES) {
    const g = runs.map((r) => (r.poses.find((q) => q.name === p.name) || {}).gpuMs).filter(Number.isFinite);
    const c = runs.map((r) => (r.poses.find((q) => q.name === p.name) || {}).calls).filter(Number.isFinite);
    const t = runs.map((r) => (r.poses.find((q) => q.name === p.name) || {}).tris).filter(Number.isFinite);
    s.poses[p.name] = { gpuMs: median(g), all: g, calls: median(c), tris: median(t) };
  }
  s.lap = {
    gpuMs: median(runs.map((r) => r.lapSummary.gpuMs)),
    all: runs.map((r) => r.lapSummary.gpuMs),
    wallMs: median(runs.map((r) => r.lapSummary.wallMs)),
    allWall: runs.map((r) => r.lapSummary.wallMs),
    calls: median(runs.map((r) => r.lapSummary.calls)),
    tris: median(runs.map((r) => r.lapSummary.tris)),
  };
  const poseVals = Object.values(s.poses).map((q) => q.gpuMs).filter(Number.isFinite);
  s.poseMean = poseVals.reduce((a, b) => a + b, 0) / Math.max(1, poseVals.length);
  summary[id] = s;
}
report.summary = summary;

const A = summary[IDS[0]], B = summary[IDS[1]];

console.log(`  ${pad('', 22)} ${padL(IDS[0], 16)} ${padL(IDS[1] || '', 16)}   delta`);
const row = (label, a, b, unit = 'ms', dp = 2) => {
  const d = (Number.isFinite(a) && Number.isFinite(b)) ? b - a : NaN;
  console.log(`  ${pad(label, 22)} ${padL(num(a, dp), 16)} ${padL(num(b, dp), 16)}   ` +
    (Number.isFinite(d) ? `${d >= 0 ? '+' : '−'}${num(Math.abs(d), dp)} ${unit}` : '—'));
};
if (A && B) {
  for (const p of POSES) row(`pose ${p.name} GPU`, A.poses[p.name].gpuMs, B.poses[p.name].gpuMs);
  row('matched-pose mean GPU', A.poseMean, B.poseMean);
  row('LAP wall (median)', A.lap.wallMs, B.lap.wallMs);
  row('LAP GPU (median)', A.lap.gpuMs, B.lap.gpuMs);
  row('LAP draw calls', A.lap.calls, B.lap.calls, 'calls', 0);
  row('LAP triangles', A.lap.tris, B.lap.tris, 'tris', 0);

  console.log('');
  let fail = 0;
  const check = (name, ok, detail) => { if (!ok) fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${pad(name, 38)} ${detail}`); };

  // The instrument first. Everything above is meaningless if these fail.
  for (const [id, s] of [[IDS[0], A], [IDS[1], B]]) {
    const c = (byId[id][0] || {}).calibration;
    if (!c) { check(`${id}: counter calibrated`, false, 'no calibration recorded'); continue; }
    const slopes = c.spans.map((q) => q.gpuPerFrame);
    const linear = (Math.max(...slopes) - Math.min(...slopes)) / Math.max(...slopes) < 0.2;
    check(`${id}: GPU counter linear in frames`, linear, slopes.map((v) => num(v, 1)).join(' / ') + ' ms/frame');
    check(`${id}: GPU counter responds to load`, c.responsiveness > 2,
      `${num(c.sceneOnGpuMs, 1)} → ${num(c.sceneOffGpuMs, 1)} ms with the scene hidden (${num(c.responsiveness, 1)}×)`);
  }

  const sameBuffer = A.buffer.bufferW === B.buffer.bufferW && A.buffer.bufferH === B.buffer.bufferH;
  check('drawing buffer matched', sameBuffer,
    `${A.buffer.bufferW}×${A.buffer.bufferH} vs ${B.buffer.bufferW}×${B.buffer.bufferH}` +
    ` (pixel ratio pinned at ${num(byId[IDS[0]][0].pin, 3)} / ${num(byId[IDS[1]][0].pin, 3)})` +
    (sameBuffer ? '' : ' — the perf governor put the arms on different pixel counts; the ms delta is NOT comparable'));
  check('each arm built what it asked for', A.built.circuitId === IDS[0] && B.built.circuitId === IDS[1],
    `${A.built.circuitId} / ${B.built.circuitId}`);

  const dLapWall = B.lap.wallMs - A.lap.wallMs;
  const dLapGpu = B.lap.gpuMs - A.lap.gpuMs;
  const dPose = B.poseMean - A.poseMean;
  const spread = (a) => (a.length > 1 ? Math.max(...a) - Math.min(...a) : 0);
  const noise = Math.max(spread(A.lap.allWall), spread(B.lap.allWall));

  console.log(`\n  per-round LAP wall ms — ${IDS[0]}: [${A.lap.allWall.map((v) => num(v)).join(', ')}]` +
    `   ${IDS[1]}: [${B.lap.allWall.map((v) => num(v)).join(', ')}]`);
  console.log(`  per-round LAP GPU  ms — ${IDS[0]}: [${A.lap.all.map((v) => num(v)).join(', ')}]` +
    `   ${IDS[1]}: [${B.lap.all.map((v) => num(v)).join(', ')}]`);
  console.log(`  round-to-round spread within an arm (wall): ${num(spread(A.lap.allWall))} / ${num(spread(B.lap.allWall))} ms`);

  // ── the position-balanced estimate.
  //
  // Pair each round with the next one (they run in opposite orders), take each
  // arm's mean across the pair, and difference those. Every arm then contributes
  // exactly one first slot and one second slot per pair, so the drift that makes
  // slot 2 expensive cancels instead of landing on whichever arm drew it more
  // often. This is the number to quote.
  // A round in which the machine was busy is not a slow circuit, and it must not
  // be averaged in: round 3 of the first real run came in at 86.4 ms (GP) and
  // 134.7 ms (Club) against 49–56 ms for the same two arms minutes earlier,
  // purely because something else took the GPU. Anything more than 40 % above
  // an arm's own best is thrown out and SAID SO, rather than widening the error
  // bars until the answer means nothing.
  const bestOf = {};
  for (const id of IDS) {
    const v = report.runs.filter((q) => q.id === id && !q.error).map((q) => q.lapSummary.wallMs);
    bestOf[id] = v.length ? Math.min(...v) : NaN;
  }
  const contended = (run) => run && !run.error && run.lapSummary.wallMs > bestOf[run.id] * 1.4;
  const bad = report.runs.filter(contended);
  if (bad.length) {
    console.log('\n  DISCARDED AS CONTENDED (more than 40 % above the same arm\'s own best —');
    console.log('  the machine was busy, the circuit was not slower):');
    for (const b of bad) {
      console.log(`    round ${b.round + 1} ${pad(b.id, 16)} ${num(b.lapSummary.wallMs)} ms against a best of ${num(bestOf[b.id])} ms`);
    }
  }

  const pairs = [];
  for (let r = 0; r + 1 < ROUNDS; r += 2) {
    const get = (id, round) => {
      const run = report.runs.find((q) => q.id === id && q.round === round && !q.error);
      return run && !contended(run) ? run.lapSummary.wallMs : NaN;
    };
    const a = [get(IDS[0], r), get(IDS[0], r + 1)].filter(Number.isFinite);
    const b = [get(IDS[1], r), get(IDS[1], r + 1)].filter(Number.isFinite);
    if (a.length === 2 && b.length === 2) {
      const ma = (a[0] + a[1]) / 2, mb = (b[0] + b[1]) / 2;
      pairs.push({ rounds: [r + 1, r + 2], a: ma, b: mb, delta: mb - ma });
    }
  }
  if (pairs.length) {
    console.log('\n  POSITION-BALANCED PAIRS (each arm gets one first slot and one second slot):');
    for (const p of pairs) {
      console.log(`    rounds ${p.rounds.join('+')}   ${IDS[0]} ${num(p.a)} ms   ${IDS[1]} ${num(p.b)} ms   ` +
        `${p.delta >= 0 ? '+' : '−'}${num(Math.abs(p.delta))} ms`);
    }
    report.balancedDelta = pairs.reduce((s, p) => s + p.delta, 0) / pairs.length;
    console.log(`    mean balanced delta: ${report.balancedDelta >= 0 ? '+' : '−'}${num(Math.abs(report.balancedDelta))} ms/frame`);
  } else {
    console.log('\n  NO POSITION-BALANCED PAIR AVAILABLE — run an even --rounds with both arms succeeding.');
  }

  console.log(`\n  VERDICT — ${IDS[1]} against ${IDS[0]}, ${W}×${H}:`);
  console.log(`    lap-averaged FRAME TIME  ${dLapWall >= 0 ? '+' : '−'}${num(Math.abs(dLapWall))} ms/frame` +
    `   (${num(A.lap.wallMs)} → ${num(B.lap.wallMs)} ms, i.e. ${num(1000 / A.lap.wallMs, 1)} → ${num(1000 / B.lap.wallMs, 1)} fps)`);
  console.log(`    lap-averaged GPU counter ${dLapGpu >= 0 ? '+' : '−'}${num(Math.abs(dLapGpu))} ms` +
    `   (${num(100 * dLapGpu / A.lap.gpuMs, 1)} %)`);
  console.log(`    matched static poses     ${dPose >= 0 ? '+' : '−'}${num(Math.abs(dPose))} ms GPU` +
    `   (${num(100 * dPose / A.poseMean, 1)} %)`);
  console.log(`    round-to-round noise     ±${num(noise)} ms — a delta smaller than this is not a delta`);
  const headline = Number.isFinite(report.balancedDelta) ? report.balancedDelta : dLapWall;
  console.log(`    position-balanced    ${headline >= 0 ? '+' : '−'}${num(Math.abs(headline))} ms/frame` +
    `${Number.isFinite(report.balancedDelta) ? '  ← the number to quote' : '  (unbalanced — see above)'}`);
  if (Math.abs(headline) < 1) {
    console.log('\n    Under the 1 ms/frame bar the review asked for. The claim is closed with a number.');
  } else if (Math.abs(headline) < noise) {
    console.log('\n    Over 1 ms but inside the round-to-round noise. Re-run with more --rounds before acting.');
  } else {
    console.log('\n    OVER the 1 ms/frame bar and outside the noise. Run with --ablate to see which subsystem carries it.');
  }
  report.verdict = { dLapWall, dLapGpu, dPose, noise, checks: fail };
}

if (OUT) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/probe75.json`, JSON.stringify(report, null, 2));
  console.log(`\n  wrote ${OUT}/probe75.json`);
}
console.log('');
