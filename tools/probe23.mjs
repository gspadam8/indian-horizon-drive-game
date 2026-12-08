#!/usr/bin/env node
/**
 * Pop-in detector. The user reports "trees and other objects that disappear
 * just in front of me".
 *
 * Drives the car forward and watches, every frame, for any mesh that goes from
 * visible to invisible (or has its instance count drop) while it is CLOSE to the
 * camera and IN FRONT of it. Anything vanishing inside ~120 m in the forward
 * hemisphere is a defect the player will see.
 *
 * Also reports each candidate's bounding-sphere radius, because a merged or
 * instanced mesh with a stale/too-small bounding volume gets frustum-culled
 * while still on screen -- the classic cause.
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 60', null, { timeout: 60000 });

const out = await page.evaluate(async () => {
  const ctx = window.__game;
  const wait = () => new Promise((r) => requestAnimationFrame(r));
  const V = ctx.physics.position.constructor;
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(1500, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  const inp = ctx.input;
  const ov = { steer: 0, throttle: 1, brake: 0, handbrake: 0 };
  const orig = inp.update.bind(inp);
  inp.update = (dt) => { orig(dt); Object.assign(inp.state, ov); };
  ctx.cameraRig.mode = 0;

  const state = new Map();      // uuid -> { vis, count, name, root }
  const events = [];
  const rootOf = (o) => { let n = o; while (n.parent && n.parent !== ctx.scene) n = n.parent; return n.name || n.type + '#' + n.id; };

  for (let f = 0; f < 700; f++) {
    await wait();
    const cam = ctx.camera;
    const camFwd = new V(0, 0, -1).applyQuaternion(cam.quaternion);
    ctx.scene.traverse((o) => {
      if (!(o.isMesh || o.isInstancedMesh)) return;
      const key = o.uuid;
      const vis = o.visible && (o.parent ? o.parent.visible : true);
      const count = o.isInstancedMesh ? o.count : 1;
      const prev = state.get(key);
      if (prev) {
        const wentInvisible = prev.vis && !vis;
        const countDropped = count < prev.count;
        if (wentInvisible || countDropped) {
          o.updateWorldMatrix(true, false);
          const wp = new V().setFromMatrixPosition(o.matrixWorld);
          const rel = wp.clone().sub(cam.position);
          const dist = rel.length();
          const ahead = rel.normalize().dot(camFwd);
          if (dist < 200 && ahead > 0.2) {
            let radius = -1;
            if (o.geometry) { o.geometry.computeBoundingSphere?.(); radius = o.geometry.boundingSphere?.radius ?? -1; }
            events.push({
              f, root: rootOf(o), name: o.name || o.type,
              kind: wentInvisible ? 'HIDDEN' : 'count ' + prev.count + '->' + count,
              dist: +dist.toFixed(1), ahead: +ahead.toFixed(2),
              boundR: +radius.toFixed(1),
              frustumCulled: o.frustumCulled,
            });
          }
        }
      }
      state.set(key, { vis, count });
    });
    if (events.length > 260) break;
  }
  return { events, kmh: Math.round(ctx.physics.telemetry.speedAbs * 3.6) };
});

console.log(`=== POP-IN EVENTS (object vanished within 200 m, in front of camera) ===`);
console.log(`final speed ${out.kmh} km/h, ${out.events.length} events\n`);
const byRoot = {};
for (const e of out.events) {
  const k = `${e.root} :: ${e.name}`;
  byRoot[k] = byRoot[k] || { n: 0, minDist: 1e9, maxDist: 0, boundR: e.boundR, culled: e.frustumCulled, kinds: new Set() };
  const b = byRoot[k];
  b.n++; b.minDist = Math.min(b.minDist, e.dist); b.maxDist = Math.max(b.maxDist, e.dist); b.kinds.add(e.kind.split(' ')[0]);
}
const rows = Object.entries(byRoot).sort((a, b) => a[1].minDist - b[1].minDist);
console.log('closest-vanish  events  distance range   boundR  frustumCulled  object');
for (const [k, b] of rows.slice(0, 22)) {
  const flag = b.minDist < 120 ? '  <== VISIBLE POP' : '';
  console.log(
    `${String(b.minDist.toFixed(1)).padStart(13)} m ${String(b.n).padStart(6)}  ` +
    `${b.minDist.toFixed(0)}..${b.maxDist.toFixed(0)} m`.padStart(15) +
    `${String(b.boundR).padStart(8)} ${String(b.culled).padStart(14)}  ${k}${flag}`,
  );
}
await browser.close();
