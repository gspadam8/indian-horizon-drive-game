#!/usr/bin/env node
/**
 * Identify the translucent slabs the user sees beside the rear wheels.
 *
 * Drives the car so the effects layer is active, then ablates one sub-object of
 * VehicleFX at a time and screenshots each state, so the culprit is identified by
 * disappearance rather than by guesswork. Also dumps every FX object's transform,
 * material blending and orientation relative to the ground plane — a decal that is
 * meant to lie flat on the road but whose normal is not vertical is exactly what
 * would read as a floating translucent panel.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = 'shots/fx';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1400, height: 620 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

// Drive on tarmac with some slip so smoke / skid marks are actually emitting,
// then frame the rear of the car the way the user's screenshot does.
await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(5200, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  ctx.env.setTimeOfDay(16.8);
  ctx.env.setWeather(0.3, 0);

  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  window.__ov = ov;

  for (let i = 0; i < 260; i++) await wait();      // get up to speed
  ov.steer = 0.35; ov.handbrake = 1; ov.throttle = 0.4;
  for (let i = 0; i < 45; i++) await wait();       // provoke slip -> emit
  ov.handbrake = 0; ov.steer = 0; ov.throttle = 0.5;
  for (let i = 0; i < 30; i++) await wait();

  // Frame the rear of the car, low and close, like the user's screenshot.
  ctx.cameraRig.mode = 5;
  ctx.cameraRig.orbitParams = { distance: 6.0, height: 1.0, azimuth: Math.PI, pitch: 0.0 };
  for (let i = 0; i < 12; i++) await wait();
});

// Dump every FX object with the information that would explain a floating panel.
const inv = await page.evaluate(() => {
  const ctx = window.__game;
  const V = ctx.physics.position.constructor;
  const rows = [];
  // VehicleFX's group is not on ctx; find it as the scene child whose subtree has
  // the most transparent/additive material near the car.
  const carPos = ctx.physics.position;
  for (const child of ctx.scene.children) {
    const label = child.name || child.type + '#' + child.id;
    child.traverse((o) => {
      if (!(o.isMesh || o.isInstancedMesh || o.isPoints || o.isSprite)) return;
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      if (!m) return;
      o.updateWorldMatrix(true, false);
      const wp = new V().setFromMatrixPosition(o.matrixWorld);
      const d = wp.distanceTo(carPos);
      if (d > 40) return;
      // Where does this object's local +Y point in world space? A ground decal
      // should have it near (0,1,0).
      const up = new V(0, 1, 0).transformDirection(o.matrixWorld).normalize();
      rows.push({
        root: label,
        name: o.name || o.type,
        kind: o.isPoints ? 'Points' : o.isSprite ? 'Sprite' : o.isInstancedMesh ? 'Instanced' : 'Mesh',
        count: o.isInstancedMesh ? o.count : 1,
        dist: +d.toFixed(2),
        upDotY: +up.y.toFixed(3),
        visible: o.visible,
        transparent: !!m.transparent,
        opacity: m.opacity,
        blending: m.blending,
        depthWrite: !!m.depthWrite,
        depthTest: !!m.depthTest,
        matName: m.name || m.type,
        polygonOffset: !!m.polygonOffset,
      });
    });
  }
  rows.sort((a, b) => a.dist - b.dist);
  return rows;
});

console.log('=== OBJECTS WITHIN 40 m OF THE CAR (blending / orientation) ===');
console.log('upDotY near 1.0 = lies flat on the ground. blending: 0=No 1=Normal 2=Additive 3=Sub 4=Multiply\n');
for (const r of inv.slice(0, 28)) {
  console.log(
    `  [${r.root}] ${String(r.name).slice(0, 26).padEnd(27)} ${r.kind.padEnd(10)} n=${String(r.count).padEnd(6)} ` +
    `d=${String(r.dist).padStart(6)} upY=${String(r.upDotY).padStart(6)} ` +
    `transp=${String(r.transparent)[0]} op=${String(r.opacity).padEnd(4)} blend=${r.blending} ` +
    `dW=${String(r.depthWrite)[0]} pOff=${String(r.polygonOffset)[0]}  ${r.matName}`,
  );
}

// Ablation: screenshot with everything, then hide each candidate root in turn.
await page.screenshot({ path: `${OUT}/00-all.png` });
console.log(`\nwrote ${OUT}/00-all.png (everything visible)`);

const roots = await page.evaluate(() => {
  const ctx = window.__game;
  return ctx.scene.children.map((c, i) => ({ i, name: c.name || c.type + '#' + c.id, visible: c.visible }));
});
console.log('\n=== SCENE ROOTS ===');
for (const r of roots) console.log(`  [${r.i}] ${r.name}`);

let n = 1;
for (const r of roots) {
  const has = await page.evaluate((i) => {
    const c = window.__game.scene.children[i];
    if (!c || !c.visible) return false;
    let any = false;
    c.traverse((o) => { if (o.isMesh || o.isInstancedMesh || o.isPoints || o.isSprite) any = true; });
    return any;
  }, r.i);
  if (!has) continue;
  await page.evaluate((i) => { window.__game.scene.children[i].visible = false; }, r.i);
  await page.waitForTimeout(280);
  const file = `${OUT}/${String(n).padStart(2, '0')}-hidden-${r.name.replace(/[^a-z0-9]/gi, '')}.png`;
  await page.screenshot({ path: file });
  await page.evaluate((i) => { window.__game.scene.children[i].visible = true; }, r.i);
  console.log(`  wrote ${file}`);
  n++;
}

console.log('\nCompare 00-all.png against each hidden-*.png: whichever one loses the');
console.log('translucent slabs beside the rear wheels owns the bug.');
await browser.close();
