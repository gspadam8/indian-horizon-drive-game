#!/usr/bin/env node
/**
 * Is the road moire the shader's procedural detail, or the base texture fetch?
 *
 * The distant tarmac carries a regular alternating light/dark checkerboard whose
 * low-frequency beat is the "dark stripes" the user sees, and which swims as the
 * camera moves — the signature of minification aliasing, not of content.
 *
 * Two runtime shader patches decide it:
 *   detail-off   force rdDetail = 0, killing every distance-faded procedural
 *                term (cracking, seams, aggregate, bead, normal detail)
 *   mipbias+1/+2 add a LOD bias to every uAlbedo/uNormal/uOrm fetch, forcing a
 *                coarser mip. If the pattern is undersampling, a coarser mip
 *                must remove it; if it is content, a coarser mip only blurs it.
 *
 *   node tools/probe55.mjs        (dev server on :5199)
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

  // collect the tarmac materials
  const roadNode = ctx.scene.children.find((o) => o.name === 'road');
  const mats = new Set();
  roadNode.traverse((o) => { if (o.isMesh) (Array.isArray(o.material)?o.material:[o.material]).forEach((m)=>{ if(m && /tarmac|verge/.test(m.name||'')) mats.add(m); }); });
  const list = [...mats];

  let mode = null;
  for (const m of list) {
    if (m.__p55) continue;
    m.__p55 = true;
    const orig = m.onBeforeCompile ? m.onBeforeCompile.bind(m) : null;
    const origKey = m.customProgramCacheKey ? m.customProgramCacheKey.bind(m) : null;
    m.onBeforeCompile = (sh, r) => {
      if (orig) orig(sh, r);
      if (!mode) return;
      let f = sh.fragmentShader;
      if (mode === 'detail-off') {
        f = f.replace(/float rdDetail = [^;]+;/, 'float rdDetail = 0.0;');
      } else if (mode.startsWith('mipbias')) {
        const bias = mode.endsWith('2') ? '2.0' : '1.0';
        // add an explicit LOD bias to every 2-arg texture() fetch of the road maps
        f = f.replace(/texture\(\s*(uAlbedo|uNormal|uOrm|uLine|uGravel|uGravelN|uGravelO|uGrass|uGrassN|uGrassO)\s*,\s*([^()]*?)\)/g,
                      (mm, s, uv) => `texture(${s}, ${uv}, ${bias})`);
      }
      sh.fragmentShader = f;
    };
    m.customProgramCacheKey = () => (origKey?origKey():'') + '|p55' + (mode||'-');
  }
  const setMode = async (x) => { mode = x; list.forEach((m)=>{ m.needsUpdate = true; }); await wf(24); };

  const cv = document.createElement('canvas'), c = cv.getContext('2d');
  const zoom = (fx, fy, fs, Z) => {
    const w = src.width, h = src.height, s = Math.floor(h*fs);
    cv.width = s*Z; cv.height = s*Z; c.imageSmoothingEnabled = false;
    c.drawImage(src, Math.floor(w*fx), Math.floor(h*fy), s, s, 0, 0, s*Z, s*Z);
    return cv.toDataURL('image/png');
  };
  // checkerboard score: energy at the per-2-pixel alternation
  const checker = (fx, fy, fs) => {
    const w = src.width, h = src.height, s = Math.floor(h*fs);
    cv.width = s; cv.height = s; c.imageSmoothingEnabled = false;
    c.drawImage(src, Math.floor(w*fx), Math.floor(h*fy), s, s, 0, 0, s, s);
    const d = c.getImageData(0,0,s,s).data;
    const L = new Float32Array(s*s);
    for (let i=0,j=0;j<s*s;i+=4,j++) L[j]=d[i]*0.3+d[i+1]*0.59+d[i+2]*0.11;
    let acc=0,n=0;
    for (let y=1;y<s-1;y++) for (let x=1;x<s-1;x++){
      const k=y*s+x;
      const v = 4*L[k] - L[k-1]-L[k+1]-L[k-s]-L[k+s];   // Laplacian: peaks on 1-px alternation
      acc+=v*v; n++;
    }
    return +Math.sqrt(acc/n).toFixed(2);
  };

  const shots = {}, rows = [];
  for (const mdl of [null, 'detail-off', 'mipbias1', 'mipbias2']) {
    await setMode(mdl);
    const nm = mdl || 'baseline';
    rows.push({ mode: nm, far: checker(0.46,0.40,0.07), mid: checker(0.44,0.55,0.10), ground: checker(0.14,0.52,0.10) });
    shots[`${nm}-mid`] = zoom(0.44,0.55,0.10,6);
    shots[`${nm}-far`] = zoom(0.46,0.40,0.07,9);
  }
  await setMode(null);
  ctx.paused = false;
  return { rows, shots, matCount: list.length };
});
console.log(`patched road materials: ${res.matCount}\n`);
console.log('  mode           far-road   mid-road   left-ground   (1-px alternation energy)');
for (const r of res.rows) console.log(`  ${r.mode.padEnd(14)} ${String(r.far).padStart(8)} ${String(r.mid).padStart(10)} ${String(r.ground).padStart(13)}`);
for (const [k,u] of Object.entries(res.shots)) writeFileSync(`${OUT}/m-${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log(`\nwrote ${OUT}/m-*.png`);
await b.close();
