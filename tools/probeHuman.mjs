#!/usr/bin/env node
/**
 * probeHuman — can a HUMAN make the car slide with the handbrake on Novice?
 *
 * The drift harness succeeds with a scripted entry: 0.8–1.3 s of handbrake
 * held together with FULL throttle and 0.55–0.9 steer at 95 km/h. A player
 * taps Space for a fraction of a second, often lifting the throttle, at
 * whatever speed they happen to carry. This drives REAL key events through
 * the real Input filter and measures peak drift angle for each technique.
 */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.addInitScript(() => {
  try { localStorage.setItem('horizondrive.assist', 'novice'); } catch { /* ignore */ }
});
await page.goto('http://127.0.0.1:5199/?circuit=ashcombe-gp', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game && !!window.__game.road', null, { timeout: 150000 });
await page.waitForFunction('window.__game.frame > 90', null, { timeout: 120000 });
// let the race start properly
await page.waitForTimeout(5000);

const assist = await page.evaluate(() => window.__game.physics.assistLevel);

/** Drive straight up to roughly kmh, holding W with real key events. */
const driveTo = async (kmh) => {
  await page.keyboard.down('w');
  await page.waitForFunction(
    (k) => window.__game.physics.telemetry.speedAbs * 3.6 >= k,
    kmh, { timeout: 30000 },
  ).catch(() => {});
};

/** Watch peak |driftAngle| and time spent >= 12° (a slide a player can feel). */
const watchPeak = (ms) => page.evaluate((ms) => new Promise((res) => {
  const g = window.__game;
  let peak = 0;
  let heldMs = 0;
  let last = performance.now();
  const t0 = last;
  const tick = () => {
    const now = performance.now();
    const deg = Math.abs(g.physics.telemetry.driftAngle) * 57.2958;
    peak = Math.max(peak, deg);
    if (deg >= 12 && deg <= 80) heldMs += now - last;
    last = now;
    if (now - t0 < ms) requestAnimationFrame(tick);
    else res({ peak: +peak.toFixed(1), heldMs: Math.round(heldMs) });
  };
  tick();
}), ms);

const resetToStraight = async () => {
  for (const k of ['w', 'a', 'd', ' ']) await page.keyboard.up(k).catch(() => {});
  await page.keyboard.press('r'); // restart: back on the road, at rest
  await page.waitForTimeout(2500);
};

const scenarios = [
  { name: 'tap 0.3s, then countersteer+power', kmh: 90, steer: 'a', hbMs: 300 },
  { name: 'hold 0.7s, then countersteer+power', kmh: 90, steer: 'a', hbMs: 700 },
];

for (const level of ['novice', 'casual']) {
  await page.evaluate((l) => window.__game.physics.setAssistLevel(l), level);
  for (const sc of scenarios) {
    await resetToStraight();
    await driveTo(sc.kmh);
    const kmhAt = await page.evaluate(() => Math.round(window.__game.physics.telemetry.speedAbs * 3.6));
    await page.keyboard.down(sc.steer);
    await page.waitForTimeout(150);
    await page.keyboard.down(' ');
    const peakP = watchPeak(4000);
    await page.waitForTimeout(sc.hbMs);
    await page.keyboard.up(' ');
    // the human half of a drift: countersteer against the slide, power on
    await page.keyboard.up(sc.steer);
    await page.keyboard.down('d');
    await page.keyboard.down('w');
    await page.waitForTimeout(2200);
    const r = await peakP;
    for (const k of ['w', 'a', 'd', ' ']) await page.keyboard.up(k).catch(() => {});
    console.log(`${level.padEnd(8)} ${sc.name.padEnd(36)} entry ${kmhAt} km/h   peak ${r.peak}°   held>=12° for ${r.heldMs} ms`);
  }
}
console.log(`boot assist=${assist}`);
await browser.close();
