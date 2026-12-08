#!/usr/bin/env node
/**
 * Sweep the contact-AO grazing split against ALL THREE things it trades off.
 *
 * Fixing the distant-road rungs (USER_BUGS #13) by scaling both thresholds with
 * the along-surface reach also widened the RANGE gate, which let the background
 * beside a car silhouette count as an occluder — a dark halo around every car,
 * which the user spotted at once. The two thresholds are different quantities,
 * so they get independent weights via `caoGraze` (gate, response), and this
 * measures the whole 2-D trade rather than picking by argument:
 *
 *   road      transverse band amplitude on the distant road  (want ~0)
 *   halo      darkening in a thin annulus just OUTSIDE the car silhouette,
 *             relative to tarmac far from the car                (want ~0)
 *   wedge     darkening on the tarmac directly UNDER the car     (want large —
 *             this is the term the effect exists for)
 *
 * Reachable now only because main.ts publishes window.__post; before that no
 * probe could touch an Effect inside the composer, which is why this term went
 * unexamined for so long.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const OUT = 'shots/streak'; mkdirSync(OUT, { recursive: true });
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
p.on('console', (m) => { if (m.type()==='error') console.log('  [page]', m.text()); });
await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game && !!window.__post', null, { timeout: 120000, polling: 200 });
await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await p.evaluate('document.getElementById("ui").style.display = "none"');

const res = await p.evaluate(async () => {
  const ctx = window.__game, post = window.__post, terrain = ctx.terrain;
  const wf = (n) => new Promise((r) => { let i=0; const f=()=>(++i>=n?r():requestAnimationFrame(f)); requestAnimationFrame(f); });
  const cao = post.contactAO;
  if (!cao || !cao.setGraze) return { error: 'contactAO/setGraze not reachable on window.__post' };

  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  const src = ctx.renderer.domElement, cam = ctx.camera;
  const cv = document.createElement('canvas'), c = cv.getContext('2d', { willReadFrequently: true });
  const lum = (x, y, w, h) => {
    cv.width = w; cv.height = h; c.imageSmoothingEnabled = false;
    c.drawImage(src, x, y, w, h, 0, 0, w, h);
    const d = c.getImageData(0,0,w,h).data; const L = new Float32Array(w*h);
    for (let i=0,j=0;j<w*h;i+=4,j++) L[j]=d[i]*0.3+d[i+1]*0.59+d[i+2]*0.11;
    return L;
  };

  // ---- scene A: distant road (band amplitude), frozen, road flat-grey not needed
  const setRoadView = async () => {
    ctx.road.sampleAt(30, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    await wf(30); ctx.paused = true;
    ctx.road.sampleAt(420, smp);
    cam.position.set(smp.position.x, smp.position.y + 1.7, smp.position.z);
    cam.quaternion.setFromAxisAngle({x:0,y:1,z:0,isVector3:true}, Math.atan2(smp.tangent.x, smp.tangent.z));
    cam.updateMatrixWorld(); terrain.update(0.016, cam);
  };
  const bandAmp = () => {
    const W=200,H=120, x=Math.floor(src.width*0.42), y=Math.floor(src.height*0.42);
    const L = lum(x,y,W,H);
    const rows = new Float64Array(H);
    for(let r=0;r<H;r++){let s=0;for(let cc=0;cc<W;cc++)s+=L[r*W+cc];rows[r]=s/W;}
    let acc=0,n=0; for(let r=1;r<H-1;r++){const v=2*rows[r]-rows[r-1]-rows[r+1];acc+=v*v;n++;}
    return +Math.sqrt(acc/n).toFixed(3);
  };

  // ---- scene B: chase view of the car (halo + wedge)
  const setCarView = async () => {
    ctx.paused = false;
    ctx.road.sampleAt(1200, smp);
    ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
    await wf(40);
    ctx.cameraRig.mode = 0;
    await wf(40);
    ctx.paused = true;
  };
  // Car silhouette mask from a strength-0 reference is overkill; instead sample
  // fixed bands around the car's screen box, which the chase rig holds steady.
  const carMetrics = () => {
    const W = src.width, H = src.height;
    // car occupies roughly the centre-lower third in chase view
    const cx = Math.floor(W*0.50), cy = Math.floor(H*0.72);
    const halfW = Math.floor(W*0.115), halfH = Math.floor(H*0.115);
    // annulus just outside the silhouette: a band above the roof
    const halo = lum(cx-halfW, cy-halfH-Math.floor(H*0.055), halfW*2, Math.floor(H*0.045));
    // reference tarmac well to the left, same depth-ish
    const ref  = lum(Math.floor(W*0.16), cy-halfH, Math.floor(W*0.10), Math.floor(H*0.05));
    // wedge: directly under the car
    const wedge= lum(cx-Math.floor(halfW*0.6), cy+halfH-Math.floor(H*0.010), Math.floor(halfW*1.2), Math.floor(H*0.028));
    const mean = (a)=>{let s=0;for(let i=0;i<a.length;i++)s+=a[i];return s/a.length;};
    const mh = mean(halo), mr = mean(ref), mw = mean(wedge);
    return { halo: +(mr-mh).toFixed(2), wedge: +(mr-mw).toFixed(2), ref: +mr.toFixed(1) };
  };

  const CASES = [
    ['off  (strength 0)', null],
    ['0,0  (as shipped pre-fix)', [0,0]],
    ['1,1  (what I shipped)', [1,1]],
    ['0,1  (gate lateral, resp along)', [0,1]],
    ['0.25,1', [0.25,1]],
    ['0.5,1', [0.5,1]],
  ];
  const rows = [];
  const s0 = 0.8;
  await setRoadView();
  const road = {};
  for (const [name, g] of CASES) {
    if (g === null) { cao.setStrength(0); } else { cao.setStrength(s0); cao.setGraze(g[0], g[1]); }
    await wf(22);
    road[name] = bandAmp();
  }
  await setCarView();
  const car = {};
  const shots = {};
  for (const [name, g] of CASES) {
    if (g === null) { cao.setStrength(0); } else { cao.setStrength(s0); cao.setGraze(g[0], g[1]); }
    await wf(22);
    car[name] = carMetrics();
    const W=src.width,H=src.height;
    cv.width=700; cv.height=420; c.imageSmoothingEnabled=false;
    c.drawImage(src, Math.floor(W*0.30), Math.floor(H*0.50), 700, 420, 0, 0, 700, 420);
    shots[name.split(' ')[0].replace(/[^0-9a-z.,]/gi,'_')] = cv.toDataURL('image/png');
  }
  cao.setStrength(s0); cao.setGraze(0, 1);
  ctx.paused = false;
  for (const [name] of CASES) rows.push({ name, road: road[name], ...car[name] });
  return { rows, shots };
});
if (res.error) { console.log('ERROR:', res.error); await b.close(); process.exit(1); }
console.log('  case                              roadBands   halo   wedge   refLum');
for (const r of res.rows) {
  console.log(`  ${r.name.padEnd(32)} ${String(r.road).padStart(8)} ${String(r.halo).padStart(7)} ${String(r.wedge).padStart(7)} ${String(r.ref).padStart(8)}`);
}
console.log('\nwant: roadBands ~0, halo ~0 (as low as the strength-0 row), wedge LARGE.');
for (const [k,u] of Object.entries(res.shots)) writeFileSync(`${OUT}/g-${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log(`wrote ${OUT}/g-*.png`);
await b.close();
