#!/usr/bin/env node
/**
 * Start-grid diagnostic. The first frame a player sees is the highest-impact
 * frame in the game, and the user reports they cannot see anything and that
 * fragments of rival cars float in front of the camera.
 *
 * Reports the camera's standing pose, every rival's position relative to the
 * camera and the player, and which rival geometry is inside/near the near plane.
 * Writes shots/start/*.png.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = 'shots/start';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  ctx.race.restart();
  ctx.cameraRig.mode = 0;
  for (let i = 0; i < 40; i++) await wait();     // settle on the grid, still in countdown

  const cam = ctx.camera;
  const p = ctx.physics.position;
  const q = ctx.physics.quaternion;
  const V = p.constructor;
  const carFwd = new V(0, 0, 1).applyQuaternion(q);
  const carRight = new V().copy(carFwd).cross(new V(0, 1, 0));   // corrected handedness
  const camFwd = new V(0, 0, -1).applyQuaternion(cam.quaternion);

  // How much of the screen does the player's own car occupy, and can we see past it?
  const carNdc = p.clone().project(cam);

  // Every mesh in the traffic group: distance to camera, and is it near/inside the near plane?
  const near = cam.near;
  const intruders = [];
  const box = new (window.__game.scene.constructor === Object ? Object : Object)();
  if (ctx.traffic && ctx.traffic.object) {
    ctx.traffic.object.traverse((o) => {
      if (!(o.isMesh || o.isInstancedMesh)) return;
      o.updateWorldMatrix(true, false);
      const wp = new V().setFromMatrixPosition(o.matrixWorld);
      const d = wp.distanceTo(cam.position);
      // In front of the camera?
      const ahead = new V().subVectors(wp, cam.position).dot(camFwd);
      if (d < 12) {
        intruders.push({
          name: o.name || o.type,
          dist: +d.toFixed(2),
          aheadOfCam: +ahead.toFixed(2),
          insideNear: ahead < near,
          instanced: !!o.isInstancedMesh,
          count: o.isInstancedMesh ? o.count : 1,
        });
      }
    });
  }
  intruders.sort((a, b) => a.dist - b.dist);

  const racers = (ctx.traffic && ctx.traffic.racers ? ctx.traffic.racers : []).map((r, i) => {
    const wp = r.worldPosition;
    const rel = new V().subVectors(wp, p);
    return {
      i, name: r.name,
      distToPlayer: +rel.length().toFixed(2),
      ahead: +rel.dot(carFwd).toFixed(2),          // + = in front of player
      side: +rel.dot(carRight).toFixed(2),         // + = to player's right
      distToCam: +wp.distanceTo(cam.position).toFixed(2),
      aheadOfCam: +new V().subVectors(wp, cam.position).dot(camFwd).toFixed(2),
    };
  });

  return {
    phase: ctx.race.state.phase,
    countdown: +ctx.race.state.countdown.toFixed(2),
    kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6),
    camera: {
      near: cam.near,
      fov: +cam.fov.toFixed(1),
      behindCarBy: +(-cam.position.clone().sub(p).dot(carFwd)).toFixed(2),
      heightOverCar: +(cam.position.y - p.y).toFixed(2),
      lateralOffset: +cam.position.clone().sub(p).dot(carRight).toFixed(2),
      distToCar: +cam.position.distanceTo(p).toFixed(2),
    },
    playerCarNdc: [+carNdc.x.toFixed(3), +carNdc.y.toFixed(3), +carNdc.z.toFixed(3)],
    racers,
    intruders: intruders.slice(0, 14),
  };
});

console.log('=== RACE STATE ===');
console.log(`phase=${out.phase} countdown=${out.countdown} playerSpeed=${out.kmh} km/h`);
console.log('\n=== CHASE CAMERA, STANDING ON THE GRID ===');
console.log(JSON.stringify(out.camera, null, 2));
console.log(`player car NDC = [${out.playerCarNdc.join(', ')}]   (y near -1 means it fills the bottom)`);
console.log('\n=== RIVALS (relative to player; +ahead = in front, +side = player right) ===');
console.log('idx  name            distToPlayer  ahead   side   distToCam  aheadOfCam');
for (const r of out.racers) {
  console.log(
    `${String(r.i).padEnd(4)} ${String(r.name).padEnd(15)} ${String(r.distToPlayer).padStart(12)} ` +
    `${String(r.ahead).padStart(7)} ${String(r.side).padStart(6)} ${String(r.distToCam).padStart(10)} ${String(r.aheadOfCam).padStart(11)}`,
  );
}
console.log('\n=== TRAFFIC GEOMETRY WITHIN 12 m OF THE CAMERA ===');
if (!out.intruders.length) console.log('  (none)');
for (const i of out.intruders) {
  console.log(
    `  ${String(i.name).padEnd(22)} dist=${String(i.dist).padStart(6)} aheadOfCam=${String(i.aheadOfCam).padStart(7)}` +
    `${i.insideNear ? '   <-- INSIDE NEAR PLANE (renders as floating fragments)' : ''}`,
  );
}

await page.screenshot({ path: `${OUT}/grid-chase.png` });
await page.evaluate(() => { window.__game.cameraRig.mode = 5; window.__game.cameraRig.orbitParams = { distance: 16, height: 6, azimuth: 2.6, pitch: 0.02 }; });
await page.waitForTimeout(600);
await page.screenshot({ path: `${OUT}/grid-orbit.png` });
console.log(`\nWrote ${OUT}/grid-chase.png and ${OUT}/grid-orbit.png`);
await browser.close();
