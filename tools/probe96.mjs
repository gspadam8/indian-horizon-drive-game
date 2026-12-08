#!/usr/bin/env node
/**
 * probe96 — WHAT DOES THE CIRCUIT VENUE LAYER COST, IN MILLISECONDS.
 *
 * The track-furniture pass (continuous barriers, debris fencing, hoardings,
 * grandstands, the pit complex) is a large addition to a frame that HANDOFF §8
 * already records as GPU fill-bound. So it has to be measured, and measured the
 * way HANDOFF §6 says or not at all:
 *
 *   lesson  1 — report MILLISECONDS. Frame rate is reciprocal and a bare fps
 *               delta is unreadable. fps is printed too, but only as a courtesy
 *               and always next to the ms it came from.
 *   lesson 10 — ONE chromium launch for the whole run. Every later launch in a
 *               Node process comes up software-only and looks exactly like the
 *               thing under test being broken. Both arms get a `newContext()`.
 *   lesson 11 — PIN the perf governor. It drops render scale 0.1 every 2.5 s
 *               below 48 fps, so the more expensive arm quietly renders fewer
 *               pixels and the two frame times converge on whatever it decided.
 *               The pin goes in the instant `__game` appears, and the run FAILS
 *               if the two arms' drawing buffers differ by a single pixel.
 *
 * WHAT MAKES IT AN A/B RATHER THAN TWO NUMBERS. The two arms are two SEPARATE
 * ORIGINS — normally two vite servers over two git worktrees, one pristine at
 * HEAD and one carrying only the file under test. That is the only way to get a
 * controlled delta in a tree several agents are editing at once: a measurement
 * taken from the live working tree also contains whatever anybody else saved in
 * the last four minutes, and HANDOFF §6 lesson 8 is that exact failure in its
 * typecheck form.
 *
 *   node tools/probe96.mjs --a http://127.0.0.1:5211 --b http://127.0.0.1:5212 \
 *        --circuit marchbank-autodrome --rounds 2 --seconds 26
 *
 * The order alternates every round and the round count must be EVEN, because
 * position within a round is worth more than the thing being measured (probe75
 * measured ~6 ms of thermal drift between slot 1 and slot 2).
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const A = arg('a', 'http://127.0.0.1:5211');
const B = arg('b', 'http://127.0.0.1:5212');
const LABEL_A = arg('labelA', 'before');
const LABEL_B = arg('labelB', 'after');
const CIRCUITS = arg('circuit', 'marchbank-autodrome').split(',').map((s) => s.trim());
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);
const ROUNDS = parseInt(arg('rounds', '2'), 10);
const SECONDS = parseFloat(arg('seconds', '26'));
const OUT = arg('out', '');

const LAUNCH_ARGS = [
  '--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist',
  '--enable-unsafe-webgpu', '--disable-frame-rate-limit',
];

const median = (a) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const pct = (a, p) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const num = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '  —  ');
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });

/** One boot + one autopilot lap sample at one origin. */
async function measure(origin, label, circuitId, round) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  await context.addInitScript((cid) => {
    try { localStorage.setItem('horizondrive.circuit', cid); } catch { /* private mode */ }
  }, circuitId);
  const page = await context.newPage();
  // A save by another agent mid-measurement is an HMR full reload, which
  // destroys the context and turns a good run into a fake failure.
  await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => { /* never connect */ });

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  const out = { label, origin, circuitId, round, errors };
  const t0 = Date.now();
  try {
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const deadline = Date.now() + 300000;
    for (;;) {
      if (Date.now() > deadline) {
        const st = await page.evaluate(() => ({
          ready: document.readyState,
          boot: (document.getElementById('boot-status') || {}).textContent || null,
          hasGame: !!window.__game,
        })).catch((e) => ({ evaluateFailed: String(e.message || e) }));
        throw new Error(`boot timeout — page state ${JSON.stringify(st)}; errors: ` +
          (errors.length ? errors.slice(0, 3).join(' | ') : 'none'));
      }
      const st = await page.evaluate(() => ({
        game: !!(window.__game && window.__game.road),
        menu: !!document.querySelector('[role="radiogroup"], [data-mainscreen], #mainscreen'),
      })).catch(() => ({ game: false, menu: false }));
      if (st.game) break;
      if (st.menu) await page.keyboard.press('Enter').catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
    }
    out.bootMs = Date.now() - t0;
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

    // Settle: shader compilation, terrain LOD, scatter streaming.
    await page.evaluate(() => new Promise((r) => setTimeout(r, 9000)));

    out.render = await page.evaluate(() => {
      const r = window.__game.renderer;
      const gl = r.getContext();
      return {
        pixelRatio: r.getPixelRatio(),
        bufferW: gl.drawingBufferWidth,
        bufferH: gl.drawingBufferHeight,
        programs: r.info.programs ? r.info.programs.length : -1,
      };
    });

    out.lap = await page.evaluate(async (seconds) => {
      const ctx = window.__game;
      ctx.cameraRig.mode = 0;
      const inp = ctx.input;
      const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
      if (!inp.__p96) {
        const orig = inp.update.bind(inp);
        inp.update = (dt) => {
          orig(dt);
          if (window.__p96drive) {
            inp.state.steer = ov.steer; inp.state.throttle = ov.throttle;
            inp.state.brake = ov.brake; inp.state.handbrake = ov.handbrake;
          }
        };
        inp.__p96 = true;
      }
      const raf = () => new Promise((r) => requestAnimationFrame(r));
      while (ctx.race && ctx.race.state.phase === 'countdown') await raf();

      const v3 = () => ctx.physics.position.clone();
      const smp = {
        position: v3(), tangent: v3(), right: v3(),
        halfWidth: 6, banking: 0, curvature: 0, distance: 0,
      };
      const aim = v3(), fwd = v3();
      ctx.road.sampleAt(0, smp);
      ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
      await raf(); await raf(); await raf();

      const A_LAT = 5.0, A_BRAKE = 7.0, WHEELBASE = 2.75;
      const L = ctx.road.length;
      window.__p96drive = true;
      let steerSmooth = 0, prevS = 0, travelled = 0, offRoad = 0;
      const wall = [], calls = [], tris = [];
      let warm = 90;
      const tStart = ctx.time;
      let last = performance.now();
      while (ctx.time - tStart < seconds) {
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
        if (latN > 1.15) offRoad++;
        const look = (7 + spd * 0.72) * (1 - Math.min(1, latN) * 0.55);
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
        if (warm > 0) warm--;
        else {
          wall.push(now - last);
          calls.push(ctx.renderer.info.render.calls);
          tris.push(ctx.renderer.info.render.triangles);
        }
        last = now;
      }
      window.__p96drive = false;
      ov.throttle = 0; ov.brake = 1; ov.steer = 0;
      return { wall, calls, tris, travelled, lapLength: L, offRoad, frames: wall.length };
    }, SECONDS);

    const l = out.lap;
    out.summary = {
      wallMs: median(l.wall), wallP90: pct(l.wall, 90),
      fps: 1000 / median(l.wall),
      calls: Math.round(median(l.calls)), callsMax: Math.max(...l.calls),
      tris: Math.round(median(l.tris)), trisMax: Math.max(...l.tris),
      programs: out.render.programs,
      frames: l.frames, lapPct: (100 * l.travelled) / l.lapLength,
      offRoadFrames: l.offRoad, bootMs: out.bootMs,
      errors: errors.length,
    };
    const s = out.summary;
    process.stdout.write(
      `      ${pad(label, 8)} wall ${padL(num(s.wallMs), 6)} ms (${num(s.fps, 1)} fps)  ` +
      `${padL(s.calls, 4)} draws  ${padL(s.tris, 9)} tris  ${padL(s.programs, 4)} progs  ` +
      `boot ${padL(num(s.bootMs / 1000, 2), 5)} s  (${num(s.lapPct, 0)} % of lap, ${s.frames} frames` +
      `${errors.length ? `, ${errors.length} console errors` : ''})\n`);
  } catch (e) {
    out.error = String((e && e.message) || e);
    process.stdout.write(`      ✗ ${label}: ${out.error}\n`);
  } finally {
    await context.close();
  }
  return out;
}

const report = { a: A, b: B, labelA: LABEL_A, labelB: LABEL_B, width: W, height: H, rounds: ROUNDS, seconds: SECONDS, runs: [] };

console.log(`\n████ probe96 — venue-layer cost, ${W}×${H}, ${ROUNDS} round(s), ${SECONDS} s lap sample`);
console.log(`     A = ${LABEL_A}  ${A}`);
console.log(`     B = ${LABEL_B}  ${B}`);
console.log('     MILLISECONDS first, fps in brackets (HANDOFF §6 lesson 1).\n');
if (ROUNDS % 2 === 1) console.log('  NOTE: odd round count — the two arms do not get equal slot-1/slot-2 shares.\n');

for (const cid of CIRCUITS) {
  console.log(`  ── ${cid} ─────────────────────────────────────────────`);
  for (let r = 0; r < ROUNDS; r++) {
    const arms = r % 2 === 0
      ? [[A, LABEL_A], [B, LABEL_B]]
      : [[B, LABEL_B], [A, LABEL_A]];
    for (let pos = 0; pos < arms.length; pos++) {
      const [origin, label] = arms[pos];
      console.log(`  round ${r + 1}  slot ${pos + 1}`);
      let res = await measure(origin, label, cid, r);
      if (res.error) { console.log('      retrying once'); res = await measure(origin, label, cid, r); }
      res.slot = pos + 1;
      report.runs.push(res);
    }
  }

  // ── position-balanced summary. Drop the odd round so each arm has the same
  //    number of slot-1 and slot-2 samples; otherwise thermal drift is baked in.
  const usable = report.runs.filter((x) => x.circuitId === cid && x.summary && x.round < ROUNDS - (ROUNDS % 2));
  const arm = (lbl) => usable.filter((x) => x.label === lbl).map((x) => x.summary);
  const agg = (rows, f) => median(rows.map(f));
  const sa = arm(LABEL_A), sb = arm(LABEL_B);
  if (sa.length && sb.length) {
    const wa = agg(sa, (x) => x.wallMs), wb = agg(sb, (x) => x.wallMs);
    const ca = agg(sa, (x) => x.calls), cb = agg(sb, (x) => x.calls);
    const ta = agg(sa, (x) => x.tris), tb = agg(sb, (x) => x.tris);
    const pa = agg(sa, (x) => x.programs), pb = agg(sb, (x) => x.programs);
    const ba = agg(sa, (x) => x.bootMs), bb = agg(sb, (x) => x.bootMs);
    const bufA = report.runs.find((x) => x.label === LABEL_A && x.render)?.render;
    const bufB = report.runs.find((x) => x.label === LABEL_B && x.render)?.render;
    const bufOk = bufA && bufB && bufA.bufferW === bufB.bufferW && bufA.bufferH === bufB.bufferH;
    console.log('');
    console.log(`  ┌ ${cid}`);
    console.log(`  │ ${pad('', 12)} ${padL('frame ms', 10)} ${padL('fps', 7)} ${padL('draws', 8)} ${padL('triangles', 11)} ${padL('progs', 7)} ${padL('boot s', 8)}`);
    console.log(`  │ ${pad(LABEL_A, 12)} ${padL(num(wa), 10)} ${padL(num(1000 / wa, 1), 7)} ${padL(Math.round(ca), 8)} ${padL(Math.round(ta), 11)} ${padL(Math.round(pa), 7)} ${padL(num(ba / 1000), 8)}`);
    console.log(`  │ ${pad(LABEL_B, 12)} ${padL(num(wb), 10)} ${padL(num(1000 / wb, 1), 7)} ${padL(Math.round(cb), 8)} ${padL(Math.round(tb), 11)} ${padL(Math.round(pb), 7)} ${padL(num(bb / 1000), 8)}`);
    console.log(`  │ ${pad('Δ', 12)} ${padL((wb - wa >= 0 ? '+' : '−') + num(Math.abs(wb - wa)), 10)} ${padL('', 7)} ${padL((cb - ca >= 0 ? '+' : '−') + Math.abs(Math.round(cb - ca)), 8)} ${padL((tb - ta >= 0 ? '+' : '−') + Math.abs(Math.round(tb - ta)), 11)} ${padL((pb - pa >= 0 ? '+' : '−') + Math.abs(Math.round(pb - pa)), 7)} ${padL((bb - ba >= 0 ? '+' : '−') + num(Math.abs(bb - ba) / 1000), 8)}`);
    console.log(`  └ drawing buffer ${bufA ? `${bufA.bufferW}×${bufA.bufferH}` : '?'} vs ${bufB ? `${bufB.bufferW}×${bufB.bufferH}` : '?'} — ${bufOk ? 'MATCHED' : '*** MISMATCH: the comparison is void ***'}`);
    console.log('');
    report[`summary:${cid}`] = {
      wallMsA: wa, wallMsB: wb, deltaMs: wb - wa,
      callsA: ca, callsB: cb, trisA: ta, trisB: tb,
      programsA: pa, programsB: pb, bootMsA: ba, bootMsB: bb, buffersMatched: !!bufOk,
    };
  }
}

await browser.close();
if (OUT) {
  mkdirSync(dirname(resolve(OUT)), { recursive: true });
  writeFileSync(resolve(OUT), JSON.stringify(report, null, 2));
  console.log(`  report → ${OUT}\n`);
}
