#!/usr/bin/env node
/**
 * probe90 — the night circuit's lighting, measured rather than looked at.
 *
 * A night frame is the easiest thing in this project to fool yourself about: a
 * screenshot of a dark road and a screenshot of an unlit road are the same
 * picture until you measure one. So this boots each circuit, and for the
 * floodlit one it answers four questions with numbers:
 *
 *   1. Did the installation get built, and did the map bake? Mast count,
 *      instance count, map resolution, and the irradiance the CPU copy reports
 *      under the car.
 *   2. Is the ROAD actually brighter than the surround? Two crops of the same
 *      frame — a band across the carriageway ahead of the car, and the two
 *      strips outside it — reported as a luminance ratio. That is the whole
 *      claim of a floodlit circuit and it is one number.
 *   3. Does the tone curve work? `renderer.toneMappingExposure` against the
 *      4.2 night ceiling, plus the frame's clipped-highlight and crushed-black
 *      fractions.
 *   4. Do the car's own lights still matter? The same frame with the flood
 *      term forced to zero, so the headlight pool can be measured against a
 *      floodlit road rather than against nothing.
 *
 * Writes PNGs so a human can look too, but the verdict is the numbers.
 *
 *   node tools/probe90.mjs                      all four circuits
 *   node tools/probe90.mjs --circuits=thornbury-night
 *   node tools/probe90.mjs --out shots/night
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const arg = (k, d) => {
  const eq = process.argv.find((v) => v.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const OUT = arg('out', 'shots/probe90');
const ONLY = arg('circuits', '');

const num = (v, d = 2) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v));
const pad = (s, n) => String(s).padEnd(n);

mkdirSync(OUT, { recursive: true });

const waitFor = async (page, expr, { timeout = 240000, poll = 300, label = '' } = {}) => {
  const deadline = Date.now() + timeout;
  let lastErr = '';
  while (Date.now() < deadline) {
    try { if (await page.evaluate(expr)) return true; } catch (e) { lastErr = String(e.message || e).slice(0, 100); }
    await new Promise((r) => setTimeout(r, poll));
  }
  throw new Error(`timed out waiting for ${label || expr}${lastErr ? ` (${lastErr})` : ''}`);
};

// ONE launch per process (HANDOFF §6.10) — contexts give the localStorage
// isolation and share a single warmed GPU process.
const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

const ids = (ONLY || 'ashcombe-gp,ashcombe-club,thornbury-night,marchbank-autodrome').split(',');
const report = {};

for (const id of ids) {
  console.log(`\n████ ${id}`);
  const ctxP = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await ctxP.addInitScript((cid) => {
    try { localStorage.setItem('horizondrive.circuit', cid); } catch { /* ignore */ }
  }, id);
  const page = await ctxP.newPage();
  await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => { /* never connect */ });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  try {
    await page.goto(`${ORIGIN}/`, { waitUntil: 'domcontentloaded' });
    await waitFor(page, () => !!window.__game && !!window.__game.road, { label: '__game.road' });
    await waitFor(page, () => window.__game.frame > 150, { timeout: 90000, label: 'frame > 150' });

    // ── put the car somewhere representative and let it settle.
    //
    // `physics.reset()` from outside the fixed step is undone by main.ts's
    // render-interpolation cache on the very next frame (probe89), so the
    // teleport is queued INTO `physics.step` and then verified. A shot taken
    // 5 m from the grid while claiming to be at 60 % of the lap is exactly the
    // class of quiet lie this probe exists to avoid.
    const spawn = await page.evaluate(async (frac) => {
      const ctx = window.__game;
      const L = ctx.road.length;
      const target = L * frac;
      const smp = {
        position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
        right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0,
      };
      ctx.road.sampleAt(target, smp);
      const p = smp.position.clone();
      const h = Math.atan2(smp.tangent.x, smp.tangent.z);
      const orig = ctx.physics.step.bind(ctx.physics);
      let done = false;
      ctx.physics.step = (dt, st) => {
        orig(dt, st);
        if (!done) { ctx.physics.reset(p, h); done = true; }
      };
      const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
      for (let i = 0; i < 30 && !done; i++) await frame();
      for (let i = 0; i < 20; i++) await frame();
      ctx.physics.step = orig;
      const pr = ctx.road.projectPoint(ctx.physics.position.x, ctx.physics.position.z);
      return { wanted: target, got: pr.s, lateral: pr.lateral,
        err: Math.hypot(ctx.physics.position.x - p.x, ctx.physics.position.z - p.z) };
    }, 0.42);
    if (spawn.err > 6) throw new Error(`spawn did not take: ${num(spawn.err, 1)} m from target`);

    // Chase camera, a little raised, so the frame contains road ahead AND the
    // surround either side of it — the two things the ratio compares.
    await page.evaluate(async () => {
      const ctx = window.__game;
      ctx.cameraRig.mode = 5;                        // Orbit
      ctx.cameraRig.orbitParams = { distance: 13, height: 4.2, azimuth: Math.PI, pitch: -0.075 };
      const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
      for (let i = 0; i < 30; i++) await frame();
    });

    const state = await page.evaluate(() => {
      const ctx = window.__game;
      const env = ctx.env;
      const props = ctx.props;
      const anyEnv = env;
      return {
        timeOfDay: env.state.timeOfDay,
        cloudCover: env.state.cloudCover,
        rain: env.state.rain,
        daylight: env.state.daylight,
        sunIntensity: env.state.sunIntensity,
        exposure: ctx.renderer.toneMappingExposure,
        floodlit: !!anyEnv.floodlit,
        floodBaked: !!anyEnv.floodBaked,
        floodRes: anyEnv.floodRes ?? 0,
        floodHere: anyEnv.floodHere ?? 0,
        masts: props && props.floodlights ? props.floodlights.length : 0,
        draws: ctx.renderer.info.render.calls,
        tris: ctx.renderer.info.render.triangles,
        programs: ctx.renderer.info.programs.length,
        lengthKm: ctx.road.length / 1000,
        circuitId: ctx.road.layoutStats().circuitId,
      };
    });

    // ── the frame, and the same frame with the floodlights forced off ─────
    //
    // READING THE CANVAS BACK IS THE WHOLE TRICK HERE, AND THE OBVIOUS WAY IS
    // WRONG. The renderer is created without `preserveDrawingBuffer`, so by the
    // time a fresh `page.evaluate` runs, the frame has been composited and the
    // drawing buffer is cleared: `drawImage(canvas, 0, 0)` returns pure black.
    // The first version of this probe did exactly that and reported "road 0.0,
    // surround 0.0, 100 % of the frame crushed" for a frame that is plainly lit
    // — a measurement that would have been read as a broken lighting system.
    //
    // The copy therefore has to happen inside a `requestAnimationFrame`
    // callback registered while the game is running, which the browser runs
    // after the game's own rAF for that frame and before compositing.
    const measure = () => page.evaluate(async () => {
      const ctx = window.__game;
      const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
      // 45 frames, not 4: `targetExposure` eases with a ~1.5 s time constant, and
      // an A-B-A that reads before the solve has settled reports the exposure
      // drifting as if it were the thing under test.
      for (let i = 0; i < 110; i++) await frame();
      const cv = ctx.renderer.domElement;
      const w = cv.width, h = cv.height;
      const c2 = document.createElement('canvas');
      c2.width = w; c2.height = h;
      const g = c2.getContext('2d');
      g.drawImage(cv, 0, 0);
      const px = g.getImageData(0, 0, w, h).data;
      const lumAt = (x, y) => {
        const i = (y * w + x) * 4;
        return 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
      };
      // A strip at 60–68 % of frame height: below the horizon, above the car's
      // own bodywork. The middle fifth is carriageway; the outer sixths are the
      // verge, barrier and whatever is behind it.
      const y0 = Math.round(h * 0.60), y1 = Math.round(h * 0.68);
      let road = 0, roadN = 0, side = 0, sideN = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = Math.round(w * 0.40); x < w * 0.60; x++) { road += lumAt(x, y); roadN++; }
        for (let x = Math.round(w * 0.02); x < w * 0.16; x++) { side += lumAt(x, y); sideN++; }
        for (let x = Math.round(w * 0.84); x < w * 0.98; x++) { side += lumAt(x, y); sideN++; }
      }
      // Far road, 300–500 m out: the thing a per-frame light selection could
      // never light, and therefore the measurement that says this is a baked
      // map rather than a bubble around the car.
      let far = 0, farN = 0;
      const fy0 = Math.round(h * 0.40), fy1 = Math.round(h * 0.455);
      for (let y = fy0; y < fy1; y++) {
        for (let x = Math.round(w * 0.44); x < w * 0.56; x++) { far += lumAt(x, y); farN++; }
      }
      let clipped = 0, crushed = 0, n = 0, sum = 0;
      for (let i = 0; i < px.length; i += 4 * 7) {
        const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
        if (l > 250) clipped++;
        if (l < 5) crushed++;
        sum += l; n++;
      }
      return {
        road: road / Math.max(1, roadN), side: side / Math.max(1, sideN),
        far: far / Math.max(1, farN), mean: sum / n,
        clippedPct: (100 * clipped) / n, crushedPct: (100 * crushed) / n,
        exposure: ctx.renderer.toneMappingExposure,
      };
    });

    /**
     * Turn the floodlights off (or back on) for real.
     *
     * Zeroing the shared uniform is not enough on its own — `updateLights`
     * rewrites the tint every frame, so the first version of this ablation
     * measured the LIT scene twice and reported the floodlights as worth
     * −46 luminance. Clearing `env.floodlit` is what stops the write; the
     * uniform is then zeroed once and stays zeroed.
     */
    const setFlood = (on) => page.evaluate(async (enable) => {
      const ctx = window.__game;
      const env = ctx.env;
      env.floodlit = enable;
      if (!enable) {
        const seen = [];
        ctx.scene.traverse((o) => {
          const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
          for (const m of mats) {
            const props = ctx.renderer.properties.get(m);
            const u = props && props.uniforms && props.uniforms.hdFloodTint;
            if (u && u.value && seen.indexOf(u.value) < 0) { u.value.set(0, 0, 0); seen.push(u.value); }
          }
        });
        return seen.length;
      }
      return 0;
    }, on);

    const shot = async (tag) => {
      const buf = await page.screenshot({ type: 'png' });
      writeFileSync(`${OUT}/${id}-${tag}.png`, buf);
      return buf;
    };

    const bands = await measure();
    await shot('lit');

    let dark = null;
    let backOn = null;
    let unmetered = null;
    if (state.floodlit) {
      const zeroed = await setFlood(false);
      dark = await measure();
      dark.zeroedUniforms = zeroed;
      await shot('flood-off');
      // A-B-A. If the "lit" number does not come back, the difference was
      // something else drifting — a settling exposure, a moving car — and the
      // ablation proves nothing.
      await setFlood(true);
      backOn = await measure();

      // ── DOES METERING THE FLOODLIGHTS ACTUALLY MOVE THE EXPOSURE? ──────
      //
      // `Environment.updateLights` adds the floodlight irradiance under the
      // camera into `ambientIrr`, and `targetExposure` clamps night exposure at
      // 4.2. The claim is that without that term the solve pins to the ceiling
      // and blows the lit road out. That claim was INFERRED from the constants
      // and is worth exactly nothing until it is measured, so: keep the lights
      // on, keep everything else identical, and force the metering term to zero.
      // Whatever exposure comes back is the answer.
      // THE FIRST VERSION OF THIS TEST WAS A NO-OP AND SAID SO. It wrapped
      // `env.update` and zeroed `floodHere` AFTER the call — but `updateLights`
      // computes `floodHere` and then folds it into `ambientIrr` INSIDE that
      // call, and recomputes it from the map on the next frame. So the term was
      // never actually absent from a single exposure solve, and the probe
      // dutifully reported "it barely moves" (1.661 → 1.646) for a change that
      // had not been made. That is the same shape as this file's other
      // ablation bug, two hundred lines up, and it is worth stating twice: AN
      // ABLATION THAT DOES NOT ABLATE ALWAYS REPORTS THAT THE THING DOES NOT
      // MATTER.
      //
      // Clearing `floodlit` is what stops `updateLights` recomputing the term.
      // The tint is then not rewritten either, so it holds its last value and
      // THE LIGHTS STAY ON — which is precisely the question: what exposure
      // would the solve choose for a scene it does not know is lit?
      unmetered = await page.evaluate(async () => {
        const ctx = window.__game;
        const env = ctx.env;
        const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
        for (let i = 0; i < 60; i++) await frame();
        const before = ctx.renderer.toneMappingExposure;
        const wasLit = env.floodlit;
        const irrWas = env.floodHere;
        env.floodlit = false;
        env.floodHere = 0;
        for (let i = 0; i < 150; i++) await frame();
        const after = ctx.renderer.toneMappingExposure;
        const stillZero = env.floodHere === 0;
        env.floodlit = wasLit;
        for (let i = 0; i < 150; i++) await frame();
        return { before, after, back: ctx.renderer.toneMappingExposure, irrWas, stillZero };
      });
      await shot('unmetered-exposure');
    }

    report[id] = { state, spawn, bands, dark, backOn, unmetered, errors };

    console.log(`   built ${state.circuitId}  ${num(state.lengthKm, 3)} km` +
      `   spawned at s=${num(spawn.got, 0)} (wanted ${num(spawn.wanted, 0)}, |lat| ${num(Math.abs(spawn.lateral), 2)} m)`);
    console.log(`   conditions: ${num(state.timeOfDay, 2)} h  cover ${num(state.cloudCover, 2)}` +
      `  rain ${num(state.rain, 2)}  daylight ${num(state.daylight, 3)}  sunI ${num(state.sunIntensity, 3)}`);
    console.log(`   exposure ${num(state.exposure, 3)}  (night ceiling 4.2)` +
      `   clipped ${num(bands.clippedPct, 2)} %  crushed ${num(bands.crushedPct, 2)} %`);
    console.log(`   floodlit ${state.floodlit}  masts ${state.masts}  baked ${state.floodBaked}` +
      `  map ${state.floodRes}²  irradiance here ${num(state.floodHere, 3)}`);
    console.log(`   frame: road ${num(bands.road, 1)}  surround ${num(bands.side, 1)}` +
      `  far road ${num(bands.far, 1)}  mean ${num(bands.mean, 1)}` +
      `  →  road/surround ${num(bands.road / Math.max(0.5, bands.side), 2)}×`);
    if (dark) {
      console.log(`   ABLATION (env.floodlit = false, ${dark.zeroedUniforms} shared uniform zeroed):`);
      console.log(`      ${pad('', 10)}${pad('road', 10)}${pad('surround', 12)}${pad('far road', 12)}exposure`);
      const row = (n, b) => console.log(`      ${pad(n, 10)}${pad(num(b.road, 1), 10)}` +
        `${pad(num(b.side, 1), 12)}${pad(num(b.far, 1), 12)}${num(b.exposure, 3)}`);
      row('lit', bands); row('flood off', dark); if (backOn) row('lit again', backOn);
      console.log(`      → the floodlights are worth ${num(bands.road - dark.road, 1)} luminance on the road` +
        ` (${num(bands.road / Math.max(0.5, dark.road), 2)}×),` +
        ` ${num(bands.side - dark.side, 1)} on the surround,` +
        ` ${num(bands.far - dark.far, 1)} on the road 300 m out`);
      if (unmetered) {
        console.log(`      → exposure METERED (floodHere = ${num(unmetered.irrWas, 3)} in ambientIrr): ` +
          `${num(unmetered.before, 3)};  UNMETERED (that one term forced to 0, lights still on): ` +
          `${num(unmetered.after, 3)};  restored: ${num(unmetered.back, 3)}   [ceiling 4.2]`);
        console.log(`         the ablation held (floodHere stayed 0): ${unmetered.stillZero}` +
          `;  ratio ${num(unmetered.after / Math.max(0.01, unmetered.before), 2)}×  — ` +
          (unmetered.after > unmetered.before * 1.25
            ? 'the solve opens up without it, so metering is doing real work'
            : 'THE SOLVE BARELY MOVES: metering the floodlights is NOT what holds the exposure down. '
              + 'Do not claim it does.'));
      }
      if (backOn) {
        const drift = Math.abs(backOn.road - bands.road);
        console.log(`      → A-B-A: the lit reading returned to within ${num(drift, 2)} luminance` +
          ` (${drift < 2 ? 'the difference is the ablation' : 'SOMETHING ELSE DRIFTED — do not trust the delta'})`);
      }
    }
    console.log(`   render: ${state.draws} draws  ${(state.tris / 1e6).toFixed(2)} M tris` +
      `  ${state.programs} programs   console errors: ${errors.length}`);
    for (const e of errors.slice(0, 5)) console.log(`      ERROR ${e.slice(0, 150)}`);
  } catch (e) {
    console.log(`   ✗ ${String(e.message || e).slice(0, 200)}`);
    report[id] = { error: String(e.message || e), errors };
  }
  await ctxP.close();
}

await browser.close();
writeFileSync(`${OUT}/probe90.json`, JSON.stringify(report, null, 2));
console.log(`\n  wrote ${OUT}/probe90.json and the frames beside it\n`);
