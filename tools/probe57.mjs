#!/usr/bin/env node
/**
 * Sentinel at 1:1 — no rescaling anywhere.
 *
 * probe56's full frames were drawn from the 1600x900 canvas into a 1000x562
 * bitmap with smoothing disabled, i.e. nearest-neighbour DOWNsampling, which
 * aliases any fine detail into banding of its own. So the banding seen on the
 * flat-red road there may have been the readback, not the game. This crops the
 * distant road at exactly 1:1 (device pixels, no scale) and then magnifies with
 * nearest UPscaling only, which cannot invent structure.
 *
 * baseline vs sentinel(flat red): if flat red is smooth, the pattern is
 * produced by the road's shading; if flat red still bands, it is geometry,
 * rasterisation or post.
 */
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
  cam.updateMatrixWorld(); terrain.update(0.016, cam); await wf(26);

  const roadNode = ctx.scene.children.find((o) => o.name === 'road');
  const mats = new Set();
  roadNode.traverse((o)=>{ if(o.isMesh)(Array.isArray(o.material)?o.material:[o.material]).forEach((m)=>{ if(m) mats.add(m); }); });
  const list = [...mats];
  let sentinel = false;
  for (const m of list) {
    const orig = m.onBeforeCompile ? m.onBeforeCompile.bind(m) : null;
    const ok = m.customProgramCacheKey ? m.customProgramCacheKey.bind(m) : null;
    m.onBeforeCompile = (sh, r) => {
      if (orig) orig(sh, r);
      if (!sentinel) return;
      sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>',
        '#include <dithering_fragment>\n\tgl_FragColor.rgb = vec3(0.5);');
    };
    m.customProgramCacheKey = () => (ok?ok():'') + '|s57' + (sentinel?'1':'0');
  }

  const cv = document.createElement('canvas'), c = cv.getContext('2d', { willReadFrequently: true });
  // exact 1:1 crop of the distant road band, then nearest UPSCALE only
  const W = 200, H = 120, Z = 5;
  const sx = Math.floor(src.width*0.42), sy = Math.floor(src.height*0.42);
  const cut = () => {
    cv.width = W; cv.height = H;
    c.imageSmoothingEnabled = false;
    c.drawImage(src, sx, sy, W, H, 0, 0, W, H);      // 1:1, no scaling
    const d = c.getImageData(0,0,W,H).data;
    const L = new Float32Array(W*H);
    for (let i=0,j=0;j<W*H;i+=4,j++) L[j]=d[i]*0.3+d[i+1]*0.59+d[i+2]*0.11;
    let acc=0,n=0;
    for (let y=1;y<H-1;y++) for (let x=1;x<W-1;x++){
      const k=y*W+x; const v = 4*L[k]-L[k-1]-L[k+1]-L[k-W]-L[k+W];
      acc+=v*v; n++;
    }
    const big = document.createElement('canvas');
    big.width=W*Z; big.height=H*Z;
    const bc = big.getContext('2d'); bc.imageSmoothingEnabled=false;
    bc.drawImage(cv,0,0,W,H,0,0,W*Z,H*Z);
    return { url: big.toDataURL('image/png'), rough: +Math.sqrt(acc/n).toFixed(2) };
  };
  const out = {};
  sentinel = false; list.forEach(m=>m.needsUpdate=true); await wf(24);
  const base = cut(); out.baseline = base.url;
  sentinel = true; list.forEach(m=>m.needsUpdate=true); await wf(24);
  const flat = cut(); out.flatgrey = flat.url;
  // flat road WITH the terrain hidden: if the rungs are the terrain corridor
  // poking through the piecewise-linear road ribbon, they must vanish here.
  const terrNode = ctx.scene.children.find((o) => o.name === 'terrain');
  terrNode.visible = false; await wf(20);
  const noTerr = cut(); out.flatgrey_noTerrain = noTerr.url;
  terrNode.visible = true; await wf(10);
  window.__noTerrRough = noTerr.rough;
  sentinel = false; list.forEach(m=>m.needsUpdate=true); await wf(10);
  ctx.paused = false;
  return { out, baseRough: base.rough, flatRough: flat.rough, noTerrRough: window.__noTerrRough, mats: list.length };
});
console.log(`materials: ${res.mats}`);
console.log(`1:1 roughness (1px alternation energy) — baseline ${res.baseRough}   flat-grey road ${res.flatRough}`);
console.log(`flat road + terrain hidden: ${res.noTerrRough}`);
console.log(res.noTerrRough < res.flatRough * 0.4
  ? '=> TERRAIN POKING THROUGH the road ribbon.'
  : '=> not terrain punch-through; rungs are intrinsic to the road geometry.');
console.log(res.flatRough < res.baseRough * 0.25
  ? '=> flat road is SMOOTH: the pattern comes from the road SHADING.'
  : '=> flat road still rough: the pattern is geometry / rasterisation / post.');
for (const [k,u] of Object.entries(res.out)) writeFileSync(`${OUT}/s11-${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log(`wrote ${OUT}/s11-baseline.png, ${OUT}/s11-flatgrey.png`);
await b.close();
