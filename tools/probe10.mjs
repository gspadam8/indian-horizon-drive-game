#!/usr/bin/env node
/**
 * Two diagnostics for the user's latest report:
 *
 *  (a) The crosshatch/lattice pattern on tree canopies and terrain. Captured as
 *      1:1 CROPS so the detail survives — a downscaled 1080p frame hides a
 *      per-pixel dither, which is why three critic passes described it only
 *      vaguely ("stippled foliage alpha", "corduroy striations").
 *      Also reports each foliage material's blending/alphaTest/opacity state and
 *      the per-instance fade values, since a permanent partial alpha is the most
 *      likely cause of a permanent dither.
 *
 *  (b) The chase camera's height above the CAR and above the GROUND, sampled all
 *      the way around the circuit, so a slope-dependent failure shows up as a
 *      number instead of an anecdote.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = 'shots/diag';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

// ── (a) material state of everything foliage-ish ────────────────────────────
const mats = await page.evaluate(() => {
  const ctx = window.__game;
  const rows = [];
  const seen = new Set();
  const walk = (root, tag) => {
    if (!root) return;
    root.traverse((o) => {
      if (!(o.isMesh || o.isInstancedMesh)) return;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) {
        if (!m || seen.has(m.uuid)) continue;
        seen.add(m.uuid);
        rows.push({
          group: tag,
          name: m.name || m.type,
          transparent: !!m.transparent,
          opacity: m.opacity,
          alphaTest: m.alphaTest,
          alphaToCoverage: !!m.alphaToCoverage,
          depthWrite: !!m.depthWrite,
          side: m.side,
          blending: m.blending,
          hasMap: !!m.map,
          instances: o.isInstancedMesh ? o.count : 1,
          objName: o.name || '',
        });
      }
    });
  };
  for (const c of ctx.scene.children) walk(c, c.name || c.type + '#' + c.id);
  return rows.filter((r) => /scatter|tree|foliage|leaf|canopy|bush|grass|veg/i.test(r.group + r.name + r.objName));
});

console.log('=== FOLIAGE-ISH MATERIAL STATE ===');
if (!mats.length) console.log('  (no material matched the foliage name filter — dumping nothing)');
for (const m of mats.slice(0, 20)) {
  console.log(
    `  [${m.group}] ${String(m.name).padEnd(24)} transparent=${String(m.transparent).padEnd(5)} ` +
    `opacity=${String(m.opacity).padEnd(5)} alphaTest=${String(m.alphaTest).padEnd(5)} ` +
    `a2c=${String(m.alphaToCoverage).padEnd(5)} depthWrite=${String(m.depthWrite).padEnd(5)} ` +
    `blend=${m.blending} inst=${m.instances}`,
  );
}

// ── (a2) 1:1 crops of canopy and terrain ────────────────────────────────────
async function crop(label, setup, clip) {
  await page.evaluate(setup);
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/${label}.png`, clip });
  console.log(`  wrote ${OUT}/${label}.png  (${clip.width}x${clip.height} at 1:1)`);
}

console.log('\n=== 1:1 CROPS ===');
// Park beside a wooded stretch and frame the canopy from a low orbit.
await crop(
  'canopy-1to1',
  `(() => {
     const ctx = window.__game;
     const v3 = () => ctx.physics.position.clone();
     const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
     ctx.road.sampleAt(4300, smp);
     ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
     ctx.env.setTimeOfDay(12.0); ctx.env.setWeather(0.15, 0);
     ctx.cameraRig.mode = 5;
     ctx.cameraRig.orbitParams = { distance: 26, height: 9, azimuth: 1.2, pitch: 0.08 };
   })()`,
  { x: 560, y: 300, width: 640, height: 400 },
);
await crop(
  'terrain-1to1',
  `(() => {
     const ctx = window.__game;
     ctx.cameraRig.orbitParams = { distance: 34, height: 16, azimuth: 2.4, pitch: -0.10 };
   })()`,
  { x: 640, y: 420, width: 640, height: 400 },
);

// ── (b) camera altitude around the whole circuit ────────────────────────────
const cam = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const V = ctx.physics.position.constructor;
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };

  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  ctx.cameraRig.mode = 0;

  const rows = [];
  for (let s = 0; s < ctx.road.length; s += 500) {
    ctx.road.sampleAt(s, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    for (let i = 0; i < 70; i++) await wait();          // settle + get moving
    const c = ctx.camera.position;
    const p = ctx.physics.position;
    const groundUnderCam = ctx.terrain.sampleHeight(c.x, c.z);
    const q = ctx.physics.quaternion;
    const fwd = new V(0, 0, 1).applyQuaternion(q);
    // Road gradient at the car, as a percentage.
    ctx.road.sampleAt(s, smp);
    const grade = smp.tangent.y * 100;
    rows.push({
      s,
      grade: +grade.toFixed(1),
      camAboveCar: +(c.y - p.y).toFixed(2),
      camAboveGround: +(c.y - groundUnderCam).toFixed(2),
      behind: +(-c.clone().sub(p).dot(fwd)).toFixed(2),
      kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
    });
  }
  return rows;
});

console.log('\n=== CHASE CAMERA ALTITUDE AROUND THE CIRCUIT ===');
console.log('s(m)   roadGrade%  camAboveCar  camAboveGround  behind  kmh');
for (const r of cam) {
  const flag = r.camAboveGround < 0.6 ? '  <-- TOO LOW / BELOW GROUND' : '';
  console.log(
    `${String(r.s).padEnd(6)} ${String(r.grade).padStart(10)} ${String(r.camAboveCar).padStart(12)} ` +
    `${String(r.camAboveGround).padStart(15)} ${String(r.behind).padStart(7)} ${String(r.kmh).padStart(4)}${flag}`,
  );
}
const bad = cam.filter((r) => r.camAboveGround < 0.6);
const hi = cam.reduce((a, b) => (b.camAboveCar > a.camAboveCar ? b : a), cam[0]);
const lo = cam.reduce((a, b) => (b.camAboveCar < a.camAboveCar ? b : a), cam[0]);
console.log(`\ncamAboveCar spread: ${lo.camAboveCar} m (s=${lo.s}, grade ${lo.grade}%) .. ${hi.camAboveCar} m (s=${hi.s}, grade ${hi.grade}%)`);
console.log(`stations with camera under 0.6 m of clearance: ${bad.length}/${cam.length}`);
await browser.close();
