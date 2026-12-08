#!/usr/bin/env node
/**
 * probe89 — spawn() asks for s = 1506 m and the car starts the shot at 10 007 m.
 *
 * Two candidates, and they have different owners:
 *   (A) sampleAt(s) and projectPoint() disagree — the point sampleAt returns for
 *       1506 m does not project back to 1506 m, so every arc-length in the
 *       capture report is meaningless. That is a RoadNetwork question.
 *   (B) the reset lands correctly and something re-seats the car onto the
 *       starting grid within the next few frames. That is a Race/main question,
 *       or the harness's for not waiting.
 *
 * Distinguished by projecting the sampled point BEFORE resetting anything, then
 * watching s frame by frame after the reset. No inference required.
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const CIRCUIT = arg('circuit', 'ashcombe-gp');

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu-rasterization',
         '--disable-features=CalculateNativeWinOcclusion', '--mute-audio'],
});
const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
await context.addInitScript((cid) => { try { localStorage.setItem('horizondrive.circuit', cid); } catch { /**/ } }, CIRCUIT);
const page = await context.newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 300)));
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 150', null, { timeout: 120000, polling: 200 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const mk = () => ({ position: ctx.physics.position.clone(), tangent: ctx.physics.position.clone(),
                      right: ctx.physics.position.clone(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 });
  const L = ctx.road.length;

  // Count reset() calls from ANY caller, exactly as the capture harness does.
  let resets = 0;
  if (!ctx.physics.__p89) {
    const orig = ctx.physics.reset.bind(ctx.physics);
    ctx.physics.reset = (...a) => { resets++; return orig(...a); };
    ctx.physics.__p89 = true;
  }
  // Neutralise the keyboard so nothing drives the car during the watch.
  const inp = ctx.input;
  if (!inp.__p89) {
    const origU = inp.update.bind(inp);
    inp.update = (dt) => { origU(dt); inp.state.throttle = 0; inp.state.brake = 0; inp.state.steer = 0; inp.state.handbrake = 0; };
    inp.__p89 = true;
  }

  const rows = [];
  for (const sWant of [1506, 2409, 5219]) {
    const smp = mk();
    ctx.road.sampleAt(sWant, smp);
    const target = smp.position.clone();
    // (A) does the point sampleAt gave us project back to where we asked?
    const round = ctx.road.projectPoint(target.x, target.z);
    resets = 0;
    ctx.physics.reset(target.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    // (B) where is the car on each of the next frames?
    const walk = [];
    for (let i = 0; i < 10; i++) {
      const p = ctx.physics.position;
      walk.push({ f: i, s: Math.round(ctx.road.projectPoint(p.x, p.z).s),
                  dFromTarget: +p.distanceTo(target).toFixed(1),
                  kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6) });
      await raf();
    }
    rows.push({
      sWant,
      roundTripS: Math.round(round.s), roundTripLat: +round.lateral.toFixed(2),
      resetsSeen: resets, phase: ctx.race && ctx.race.state ? ctx.race.state.phase : '?',
      walk,
    });
  }
  return { L: Math.round(L), circuit: ctx.road.circuitId, rows };
});

console.log(`circuit=${out.circuit} length=${out.L} m\n`);
for (const r of out.rows) {
  console.log(`asked for s = ${r.sWant} m`);
  console.log(`  (A) sampleAt -> projectPoint round trip: s = ${r.roundTripS} m, lateral ${r.roundTripLat} m ` +
              `${Math.abs(r.roundTripS - r.sWant) < 30 ? '[consistent]' : '[*** DISAGREES ***]'}`);
  console.log(`  (B) after reset (${r.resetsSeen} reset call(s) seen, race phase "${r.phase}"):`);
  console.log(`      frame:  ` + r.walk.map((w) => String(w.f).padStart(6)).join(''));
  console.log(`      s (m):  ` + r.walk.map((w) => String(w.s).padStart(6)).join(''));
  console.log(`      d (m):  ` + r.walk.map((w) => String(w.dFromTarget).padStart(6)).join(''));
  console.log('');
}
console.log('JSON ' + JSON.stringify(out));
await browser.close();
