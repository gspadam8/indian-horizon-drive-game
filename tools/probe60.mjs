#!/usr/bin/env node
/**
 * Are the road rungs a DEPTH-PRECISION artifact?
 *
 * The rungs survive a constant-colour road material and 4x supersampling, and
 * no other subsystem draws them — so they are produced by something reading
 * DEPTH rather than colour (the post chain: n8ao, DoF and motion blur all
 * linearise gl_FragCoord.z). Renderer.ts deliberately runs with
 * logarithmicDepthBuffer off over a 0.18-12000 m range, which leaves very
 * little precision at 400-800 m — exactly where the rungs are worst.
 *
 * Test: the near plane dominates depth-buffer distribution. Pushing it from
 * 0.18 m out to 2/10/40 m increases far-field precision by orders of magnitude
 * and changes NOTHING else about the scene. If the rungs are quantised depth,
 * they must fade as the near plane moves out.
 *
 * Road forced flat grey throughout, 1:1 crops, no rescaling.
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
  let flat = true;
  for (const m of list) {
    const orig = m.onBeforeCompile ? m.onBeforeCompile.bind(m) : null;
    const ok = m.customProgramCacheKey ? m.customProgramCacheKey.bind(m) : null;
    m.onBeforeCompile = (sh, r) => { if (orig) orig(sh, r); if (!flat) return;
      sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>',
        '#include <dithering_fragment>\n\tgl_FragColor.rgb = vec3(0.5);'); };
    m.customProgramCacheKey = () => (ok?ok():'') + '|p60';
  }
  list.forEach(m=>m.needsUpdate=true); await wf(26);

  const W=200,H=120,Z=4;
  const sx=Math.floor(src.width*0.42), sy=Math.floor(src.height*0.42);
  const cv=document.createElement('canvas'), c=cv.getContext('2d',{willReadFrequently:true});
  const shot=()=>{ cv.width=W;cv.height=H;c.imageSmoothingEnabled=false;
    c.drawImage(src,sx,sy,W,H,0,0,W,H);
    const d=c.getImageData(0,0,W,H).data; const L=new Float32Array(W*H);
    for(let i=0,j=0;j<W*H;i+=4,j++) L[j]=d[i]*0.3+d[i+1]*0.59+d[i+2]*0.11;
    const rows=new Float64Array(H);
    for(let y=0;y<H;y++){let s=0;for(let x=0;x<W;x++)s+=L[y*W+x];rows[y]=s/W;}
    let acc=0,n=0; for(let y=1;y<H-1;y++){const v=2*rows[y]-rows[y-1]-rows[y+1];acc+=v*v;n++;}
    const big=document.createElement('canvas'); big.width=W*Z; big.height=H*Z;
    const bc=big.getContext('2d'); bc.imageSmoothingEnabled=false;
    bc.drawImage(cv,0,0,W,H,0,0,W*Z,H*Z);
    return { rung:+Math.sqrt(acc/n).toFixed(3), url:big.toDataURL('image/png') }; };

  const n0 = cam.near, f0 = cam.far;
  const rows=[], shots={};
  for (const [nr, fr] of [[n0,f0],[n0,4000],[n0,1500],[1.0,f0],[0.6,f0],[2,4000]]) {
    cam.near = nr; cam.far = fr; cam.updateProjectionMatrix(); cam.updateMatrixWorld();
    terrain.update(0.016, cam); await wf(24);
    const s = shot();
    rows.push({ near: nr, far: fr, rung: s.rung });
    shots['n'+String(nr).replace('.','_')+'-f'+fr] = s.url;
  }
  cam.near = n0; cam.far = f0; cam.updateProjectionMatrix();
  flat = false; list.forEach(m=>m.needsUpdate=true); await wf(8);
  ctx.paused = false;
  return { rows, shots, near0: n0, far0: f0 };
});
console.log(`camera near ${res.near0} m, far ${res.far0} m (flat-grey road throughout)\n`);
const base = res.rows[0].rung;
console.log('   near      far   rung energy    change');
for (const r of res.rows) {
  const d = ((r.rung-base)/Math.max(base,1e-9))*100;
  const mark = (r.near===res.near0 && r.far===res.far0) ? '' : d < -50 ? '   <== DEPTH PRECISION' : d < -25 ? '   <- big drop' : '';
  console.log(`  ${String(r.near).padStart(5)} ${String(r.far).padStart(8)} ${String(r.rung).padStart(12)} ${((d>=0?'+':'')+d.toFixed(0)+'%').padStart(9)}${mark}`);
}
for (const [k,u] of Object.entries(res.shots)) writeFileSync(`${OUT}/n-${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log(`\nwrote ${OUT}/n-*.png`);
await b.close();
