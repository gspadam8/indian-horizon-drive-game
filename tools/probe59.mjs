#!/usr/bin/env node
/**
 * With the road forced to flat grey, WHICH subsystem draws the dark rungs?
 *
 * Established: the rungs survive a constant-colour road material and survive 4x
 * supersampling, so they are neither shading nor edge aliasing — something dark
 * is genuinely drawn over the tarmac. probe57's flat-colour patch only reached
 * materials under the scene node named 'road', so any decal owned by another
 * subsystem kept its own colour and would show as exactly this.
 *
 * So: force the road flat grey, then hide each top-level scene node in turn,
 * measure the transverse-rung energy on a 1:1 crop (no rescaling anywhere), and
 * also dump each frame for the eye.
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
  cam.updateMatrixWorld(); terrain.update(0.016, cam); await wf(28);

  // flat-grey the road
  const roadNode = ctx.scene.children.find((o) => o.name === 'road');
  const mats = new Set();
  roadNode.traverse((o)=>{ if(o.isMesh)(Array.isArray(o.material)?o.material:[o.material]).forEach((m)=>{ if(m) mats.add(m); }); });
  const list = [...mats];
  let flat = false;
  for (const m of list) {
    const orig = m.onBeforeCompile ? m.onBeforeCompile.bind(m) : null;
    const ok = m.customProgramCacheKey ? m.customProgramCacheKey.bind(m) : null;
    m.onBeforeCompile = (sh, r) => {
      if (orig) orig(sh, r);
      if (!flat) return;
      sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>',
        '#include <dithering_fragment>\n\tgl_FragColor.rgb = vec3(0.5);');
    };
    m.customProgramCacheKey = () => (ok?ok():'') + '|p59' + (flat?'1':'0');
  }
  flat = true; list.forEach(m=>m.needsUpdate=true); await wf(26);

  const W = 200, H = 120, Z = 4;
  const sx = Math.floor(src.width*0.42), sy = Math.floor(src.height*0.42);
  const cv = document.createElement('canvas'), c = cv.getContext('2d', { willReadFrequently: true });
  const shot = () => {
    cv.width = W; cv.height = H; c.imageSmoothingEnabled = false;
    c.drawImage(src, sx, sy, W, H, 0, 0, W, H);
    const d = c.getImageData(0,0,W,H).data;
    const L = new Float32Array(W*H);
    for (let i=0,j=0;j<W*H;i+=4,j++) L[j]=d[i]*0.3+d[i+1]*0.59+d[i+2]*0.11;
    const rows = new Float64Array(H);
    for (let y=0;y<H;y++){ let s=0; for(let x=0;x<W;x++) s+=L[y*W+x]; rows[y]=s/W; }
    let acc=0,n=0;
    for (let y=1;y<H-1;y++){ const v=2*rows[y]-rows[y-1]-rows[y+1]; acc+=v*v; n++; }
    const big=document.createElement('canvas'); big.width=W*Z; big.height=H*Z;
    const bc=big.getContext('2d'); bc.imageSmoothingEnabled=false;
    bc.drawImage(cv,0,0,W,H,0,0,W*Z,H*Z);
    return { rung: +Math.sqrt(acc/n).toFixed(3), url: big.toDataURL('image/png') };
  };

  const rows = [], shots = {};
  const base = shot(); rows.push({ name: 'flat-road baseline', rung: base.rung }); shots['baseline'] = base.url;
  const kids = ctx.scene.children.map((o,i)=>({ o, name: o.name || ('node'+i) }));
  for (const k of kids) {
    if (k.o === roadNode) continue;
    if (!k.o.visible) continue;
    k.o.visible = false;
    terrain.update(0.016, cam); await wf(20);
    const s = shot(); rows.push({ name: 'hide ' + k.name, rung: s.rung }); shots['hide-' + k.name] = s.url;
    k.o.visible = true;
  }
  // and: hide the road itself, to see what is UNDER the rungs
  roadNode.visible = false; terrain.update(0.016, cam); await wf(20);
  const nr = shot(); rows.push({ name: 'hide road', rung: nr.rung }); shots['hide-road'] = nr.url;
  roadNode.visible = true;
  flat = false; list.forEach(m=>m.needsUpdate=true); await wf(8);
  ctx.paused = false;
  return { rows, shots };
});
const base = res.rows[0].rung;
console.log('road forced FLAT GREY; transverse rung energy on a 1:1 crop\n');
for (const r of res.rows) {
  const d = ((r.rung - base) / Math.max(base,1e-9)) * 100;
  const mark = r.name.includes('baseline') ? '' : d < -50 ? '   <== REMOVES THE RUNGS' : d < -25 ? '   <- big drop' : '';
  console.log(`  ${r.name.padEnd(24)} ${String(r.rung).padStart(8)} ${((d>=0?'+':'')+d.toFixed(0)+'%').padStart(8)}${mark}`);
}
for (const [k,u] of Object.entries(res.shots)) writeFileSync(`${OUT}/r-${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log(`\nwrote ${OUT}/r-*.png`);
await b.close();
