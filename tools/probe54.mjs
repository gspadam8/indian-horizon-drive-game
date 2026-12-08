#!/usr/bin/env node
/** Zoom the distant road/terrain at the streak framing, and introspect the road material. */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const OUT = 'shots/streak'; mkdirSync(OUT, { recursive: true });
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
p.on('console', (m) => { if (m.type()==='error') console.log('  [page]', m.text()); });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await p.evaluate('document.getElementById("ui").style.display = "none"');
const res = await p.evaluate(async () => {
  const ctx = window.__game, terrain = ctx.terrain;
  const wf = (n) => new Promise((r) => { let i=0; const f=()=>(++i>=n?r():requestAnimationFrame(f)); requestAnimationFrame(f); });
  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(30, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await wf(35); ctx.paused = true;
  const cam = ctx.camera, src = ctx.renderer.domElement;
  ctx.road.sampleAt(420, smp);
  cam.position.set(smp.position.x, smp.position.y + 1.7, smp.position.z);
  cam.quaternion.setFromAxisAngle({x:0,y:1,z:0,isVector3:true}, Math.atan2(smp.tangent.x, smp.tangent.z));
  cam.updateMatrixWorld(); terrain.update(0.016, cam); await wf(28);

  // introspect road materials/textures
  const roadNode = ctx.scene.children.find((o) => o.name === 'road');
  const info = [];
  const texs = new Set();
  if (roadNode) roadNode.traverse((o) => {
    if (!o.isMesh) return;
    const ms = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of ms) {
      if (!m) continue;
      const u = m.uniforms || (m.userData && m.userData.uniforms);
      const keys = u ? Object.keys(u) : [];
      info.push({ mesh: o.name || o.type, mat: m.type + '/' + (m.name||'-'), hasUniforms: !!u, uniformKeys: keys.slice(0,14) });
      if (u) for (const k of keys) { const v = u[k] && u[k].value; if (v && v.isTexture) texs.add(v); }
      for (const k in m) { const v = m[k]; if (v && v.isTexture) texs.add(v); }
    }
  });

  const cv = document.createElement('canvas'), c = cv.getContext('2d');
  const zoom = (fx, fy, fs, Z) => {
    const w = src.width, h = src.height, s = Math.floor(h*fs);
    cv.width = s*Z; cv.height = s*Z; c.imageSmoothingEnabled = false;
    c.drawImage(src, Math.floor(w*fx), Math.floor(h*fy), s, s, 0, 0, s*Z, s*Z);
    return cv.toDataURL('image/png');
  };
  const shots = {
    'far-road': zoom(0.46, 0.40, 0.07, 9),
    'mid-road': zoom(0.44, 0.55, 0.10, 6),
    'left-ground': zoom(0.14, 0.52, 0.10, 6),
    'right-ground': zoom(0.72, 0.52, 0.10, 6),
  };
  // A/B: drop anisotropy on every texture we can reach
  const arr = [...texs];
  const saved = arr.map(t => t.anisotropy);
  arr.forEach(t => { t.anisotropy = 1; t.needsUpdate = true; });
  await wf(24);
  shots['far-road-ANISO1'] = zoom(0.46, 0.40, 0.07, 9);
  shots['left-ground-ANISO1'] = zoom(0.14, 0.52, 0.10, 6);
  arr.forEach((t,i) => { t.anisotropy = saved[i]; t.needsUpdate = true; });
  ctx.paused = false;
  return { info: info.slice(0, 12), texCount: arr.length, shots };
});
console.log('road meshes/materials:');
for (const i of res.info) console.log('  ', i.mesh.padEnd(18), i.mat.padEnd(34), 'uniforms:', i.hasUniforms, i.uniformKeys.join(','));
console.log('reachable textures:', res.texCount);
for (const [k,u] of Object.entries(res.shots)) writeFileSync(`${OUT}/z-${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log('wrote', Object.keys(res.shots).map(k=>'z-'+k).join(', '));
await b.close();
