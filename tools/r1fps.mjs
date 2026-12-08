#!/usr/bin/env node
/**
 * r1fps — PAIRED before/after frame rate.
 *
 * Sequential runs of this measurement are worthless: ashcombe-gp measured 41.3
 * fps at the start of the session and 35.9 fps ninety minutes later WITH NO
 * CODE CHANGE between those two runs, because the machine had warmed up. Any
 * conclusion drawn from comparing two runs an hour apart is a thermal
 * measurement wearing a rendering measurement's clothes.
 *
 * So both arms run inside ONE process, ONE browser and one thermal state,
 * A-B-A so the drift between the two A samples bounds the error on the delta.
 * The arms are the working tree and `git stash` of it; vite re-transforms on
 * request, so a page reload after the stash is a real rebuild.
 *
 * Reports MILLISECONDS as well as fps (HANDOFF lesson 1: frame rate is
 * reciprocal and deltas in it are unreadable), and pins the pixel ratio so the
 * perf governor cannot quietly equalise the two arms by rendering fewer pixels
 * in the more expensive one (HANDOFF lesson 11).
 *
 *   node tools/r1fps.mjs [--circuits a,b] [--seconds 8]
 */
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const CIRCUITS = arg('circuits', 'ashcombe-gp,ashcombe-club,marchbank-autodrome,thornbury-night').split(',');
const SECONDS = parseInt(arg('seconds', '8'), 10);

const sh = (c) => execSync(c, { cwd: process.cwd(), encoding: 'utf8' }).trim();

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const ctxP = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
const page = await ctxP.newPage();
await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => {});
// Pin the render scale for BOTH arms, or the governor equalises them.
await page.addInitScript(() => {
  const t = setInterval(() => {
    const g = window.__game;
    if (g && g.renderer && !g.renderer.__pin) {
      g.renderer.__pin = 1;
      const o = g.renderer.setPixelRatio.bind(g.renderer);
      g.renderer.setPixelRatio = () => o(1);
      o(1);
      clearInterval(t);
    }
  }, 50);
});

const measure = async (id) => {
  await page.goto(`${ORIGIN}/?circuit=${id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__game && !!window.__game.road, null, { timeout: 150000 });
  await page.waitForTimeout(9000);
  return page.evaluate((secs) => new Promise((res) => {
    let f = 0;
    const t0 = performance.now();
    const tick = () => {
      f++;
      if (performance.now() - t0 < secs * 1000) requestAnimationFrame(tick);
      else {
        const dt = (performance.now() - t0) / 1000;
        const g = window.__game;
        res({ fps: f / dt, pr: g.renderer.getPixelRatio(), w: g.renderer.getContext().drawingBufferWidth });
      }
    };
    requestAnimationFrame(tick);
  }), SECONDS);
};

const arms = { after1: {}, before: {}, after2: {} };
const stashed = sh('git stash list | wc -l');

for (const id of CIRCUITS) arms.after1[id] = await measure(id);
// ONLY the files this pass touched. Another agent has in-flight edits in
// src/ui/MainScreen.ts and src/world/RoadNetwork.ts (the tree was clean at the
// start of this session and they are not), and stashing those would put someone
// else's unsaved work through a pop. HANDOFF lesson 8.
const MINE = [
  'src/render/CascadedShadows.ts', 'src/render/Environment.ts', 'src/render/PostFX.ts',
  'src/render/Sky.ts', 'src/ui/HUD.ts', 'src/ui/hudStyles.ts', 'src/ui/mainScreenStyles.ts',
  'src/vehicle/VehicleModel.ts', 'src/world/Props.ts', 'src/world/circuits.ts',
  'src/world/terrainMaterial.ts',
].join(' ');
sh(`git stash push -m r1fps-arm -- ${MINE}`);
try {
  for (const id of CIRCUITS) arms.before[id] = await measure(id);
} finally {
  sh('git stash pop');
}
for (const id of CIRCUITS) arms.after2[id] = await measure(id);

await browser.close();
if (sh('git stash list | wc -l') !== stashed) console.error('WARNING: stash list changed — check `git stash list`');

console.log('\n=== r1fps  paired, pinned pixelRatio 1.0, 1920x1080 ===');
console.log('circuit                 before        after (A-B-A)      delta ms   thermal drift');
for (const id of CIRCUITS) {
  const b = arms.before[id].fps;
  const a1 = arms.after1[id].fps, a2 = arms.after2[id].fps;
  const a = (a1 + a2) / 2;
  const msB = 1000 / b, msA = 1000 / a;
  console.log(
    `${id.padEnd(22)} ${b.toFixed(1).padStart(5)} fps  ${a.toFixed(1).padStart(5)} fps `
    + `(${a1.toFixed(1)}/${a2.toFixed(1)})  ${(msA - msB >= 0 ? '+' : '') + (msA - msB).toFixed(2)} ms  `
    + `${Math.abs(1000 / a1 - 1000 / a2).toFixed(2)} ms`);
}
console.log(`buffer ${arms.after1[CIRCUITS[0]].w} px wide, pixelRatio ${arms.after1[CIRCUITS[0]].pr}`);
