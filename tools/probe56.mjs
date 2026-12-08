#!/usr/bin/env node
/**
 * Sanity-check the road shader patch harness, then locate the streaks by
 * subsystem at the framing that reproduces them.
 *
 * probe55 reported zero change from three different road-shader ablations,
 * which today has more often meant "the patch never applied" than "all three
 * are innocent". So this first injects a SENTINEL (tint the tarmac red). If the
 * road does not turn red, probe55's nulls were meaningless.
 *
 * Then it hides one subsystem at a time and saves the FULL frame, so the
 * streaks are located by eye instead of by a crop chosen in advance — the crop
 * guesswork is what wasted the previous investigation.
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

  const cv = document.createElement('canvas'), c = cv.getContext('2d');
  const full = () => { cv.width=1000; cv.height=562; c.imageSmoothingEnabled=false; c.drawImage(src,0,0,1000,562); return cv.toDataURL('image/png'); };
  const out = {};

  // ---- sentinel: does a road-material shader patch actually reach the frame?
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
        '#include <dithering_fragment>\n\tgl_FragColor.rgb = vec3(1.0, 0.0, 0.0);');
    };
    m.customProgramCacheKey = () => (ok?ok():'') + '|sent' + (sentinel?'1':'0');
  }
  sentinel = true; list.forEach((m)=>m.needsUpdate=true); await wf(22);
  out['SENTINEL-road-should-be-red'] = full();
  sentinel = false; list.forEach((m)=>m.needsUpdate=true); await wf(22);
  out['baseline'] = full();

  // ---- subsystem isolation, full frames
  const byName = {};
  ctx.scene.children.forEach((o,i)=>{ byName[(o.name||('node'+i))] = o; });
  for (const nm of ['road','terrain','scatter','props']) {
    const o = byName[nm]; if (!o) continue;
    const was = o.visible; o.visible = false;
    terrain.update(0.016, cam); await wf(22);
    out['hide-'+nm] = full();
    o.visible = was;
  }
  terrain.update(0.016, cam); await wf(10);
  ctx.paused = false;
  return { out, mats: list.length };
});
console.log('road materials patched:', res.mats);
for (const [k,u] of Object.entries(res.out)) writeFileSync(`${OUT}/f-${k}.png`, Buffer.from(u.split(',')[1],'base64'));
console.log('wrote', Object.keys(res.out).map(k=>'f-'+k).join(', '));
await b.close();
