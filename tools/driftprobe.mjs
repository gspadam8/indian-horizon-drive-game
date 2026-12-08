#!/usr/bin/env node
/**
 * driftprobe — does a SCRIPTED HANDBRAKE ENTRY actually produce a slide?
 *
 * Replays the capture harness's attemptDrift input program against the real
 * physics, stepped deterministically at 120 Hz with the render loop paused —
 * so the answer does not depend on the machine's frame rate, which is exactly
 * the variable that made the capture-harness evidence ambiguous.
 *
 * Program (mirrors tools/capture.mjs attemptDrift):
 *   phase A  reach target speed on a straight (throttle PID, steer 0)
 *   phase B  handbrake 1 + throttle 1 + steer 0.7          for 1.1 s
 *   phase C  handbrake 0 + throttle 1 + countersteer       for 1.2 s
 *
 * Reports per 0.1 s: kmh, driftDeg, slipMax, rear kappa — and a verdict
 * against the harness gate (driftAngle > 0.30 rad sustained with slip > 0.4).
 *
 *   node tools/driftprobe.mjs [--assist=novice] [--kmh=90]
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const a = process.argv.find((v) => v.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const ASSIST = arg('assist', 'novice');
const KMH = parseFloat(arg('kmh', '90'));

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
page.on('pageerror', (e) => console.log('[pageerror]', String(e.message).slice(0, 200)));
await page.goto('http://127.0.0.1:5199/?circuit=monte-carlo', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game && window.__game.frame > 40', null, { timeout: 120000, polling: 250 });

const out = await page.evaluate(async ({ ASSIST, KMH }) => {
  const ctx = window.__game;
  const phys = ctx.physics;
  if (typeof phys.setAssistLevel === 'function') phys.setAssistLevel(ASSIST);
  // Let the race go green first: gridHold() (race.state.phase === 'countdown')
  // opens the clutch and buries the brakes, so a paused-loop probe that froze
  // the countdown would sit motionless forever.
  const t0 = performance.now();
  while (ctx.race && ctx.race.state && ctx.race.state.phase === 'countdown'
         && performance.now() - t0 < 30000) {
    await new Promise(r => setTimeout(r, 250));
  }
  ctx.paused = true;                       // stop the real loop double-stepping

  // Input override, same seam every probe uses.
  const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0, clutch: 0 };
  const inp = ctx.input;
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };

  // Park the car on the longest straight, pointing along it.
  const V = phys.position.constructor;
  const smp = { position: new V(), tangent: new V(), right: new V(),
                halfWidth: 4, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(120, smp);
  phys.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));

  const DT = 1 / 120;
  const step = () => { inp.update(DT); phys.step(DT, inp.state); };

  // Phase A: get up to speed (cap 25 s of sim time).
  let t = 0;
  while (phys.telemetry.speedAbs * 3.6 < KMH && t < 25) {
    ov.throttle = 1; ov.brake = 0; ov.steer = 0; ov.handbrake = 0;
    step(); t += DT;
  }
  const trace = [];
  let peakDrift = 0, peakSlip = 0, sustained = 0, maxSustained = 0;

  // Per-STEP accounting (the 0.1 s trace cadence under-counted `sustained`
  // by an order of magnitude — the gate wants 0.17 s of continuous slide and
  // a sampled counter can only ever see 1 DT of it per sample).
  const measure = () => {
    const tl = phys.telemetry;
    const drift = Math.abs(tl.driftAngle);
    let slip = 0, kapR = 0;
    for (let i = 0; i < 4; i++) {
      const w = tl.wheels[i];
      const s = Math.max(Math.abs(w.slipRatio ?? 0), Math.abs(w.slipAngle ?? 0));
      if (s > slip) slip = s;
      if (i >= 2) kapR = Math.max(kapR, Math.abs(w.slipRatio ?? 0));
    }
    if (drift > peakDrift) peakDrift = drift;
    if (slip > peakSlip) peakSlip = slip;
    if (drift > 0.3 && slip > 0.4) { sustained += DT; if (sustained > maxSustained) maxSustained = sustained; }
    else sustained = 0;
    return { drift, slip, kapR };
  };
  const record = (phase, m) => {
    const tl = phys.telemetry;
    trace.push({ phase, t: +t.toFixed(2), kmh: Math.round(tl.speedAbs * 3.6),
                 driftDeg: +(m.drift * 180 / Math.PI).toFixed(1),
                 slip: +m.slip.toFixed(2), kapR: +m.kapR.toFixed(2) });
  };

  // Phase B: the pull. steer sign matches the harness (right-hand entry).
  let last = -1;
  for (let tb = 0; tb < 1.2 && phys.telemetry.speedAbs * 3.6 > 64; tb += DT) {
    ov.handbrake = 1; ov.throttle = 1; ov.steer = 0.7; ov.brake = 0;
    step(); t += DT;
    const m = measure();
    if (Math.floor(tb * 10) > last) { last = Math.floor(tb * 10); record('B', m); }
  }
  // Phase C: release for the clutch-kick, then TAP the lever full-on whenever
  // rear slip decays while the slide is live — partial lever is a torque fight
  // (half clutch vs half handbrake), full lever locks cleanly, and the release
  // in between is where the power-over lands.
  last = -1;
  let tap = 0;
  for (let tc = 0; tc < 1.6; tc += DT) {
    const tl = phys.telemetry;
    let slipNow = 0;
    for (let i = 2; i < 4; i++) slipNow = Math.max(slipNow, Math.abs(tl.wheels[i].slipRatio ?? 0));
    if (tap > 0) tap -= DT;
    else if (Math.abs(tl.driftAngle) > 0.14 && slipNow < 0.5) tap = 0.12;
    ov.handbrake = tap > 0 ? 1 : 0; ov.throttle = 1; ov.brake = 0;
    ov.steer = Math.max(-1, Math.min(1, -1.5 * tl.driftAngle + 0.12));
    step(); t += DT;
    const m = measure();
    if (Math.floor(tc * 10) > last) { last = Math.floor(tc * 10); record('C', m); }
  }
  ctx.paused = false;
  return {
    assist: ASSIST,
    peakDriftDeg: +(peakDrift * 180 / Math.PI).toFixed(1),
    peakSlip: +peakSlip.toFixed(2),
    maxSustainedS: +maxSustained.toFixed(2),
    gatePasses: peakDrift > 0.30 && peakSlip > 0.4 && maxSustained >= 0.17,
    trace,
  };
}, { ASSIST, KMH });

console.log(`assist=${out.assist}  peakDrift ${out.peakDriftDeg} deg  peakSlip ${out.peakSlip}  sustained ${out.maxSustainedS}s  GATE ${out.gatePasses ? 'PASS' : 'FAIL'}`);
console.log('phase\tt\tkmh\tdrift\tslip\tkapR');
for (const r of out.trace) console.log(`${r.phase}\t${r.t}\t${r.kmh}\t${r.driftDeg}\t${r.slip}\t${r.kapR}`);
await browser.close();
process.exit(out.gatePasses ? 0 : 1);
