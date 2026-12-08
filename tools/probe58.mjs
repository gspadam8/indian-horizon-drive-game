#!/usr/bin/env node
/**
 * Supersample test: are the transverse road rungs EDGE ALIASING?
 *
 * The build runs a dynamic resolution governor (PerfGovernor, minScale 0.62,
 * downscales under 48 fps) and sits at ~41 fps, so the scene is probably being
 * rendered below native and upscaled. A nearly-edge-on ribbon's transverse
 * edges under that upscale would alias into exactly the observed regular rungs
 * — and that is consistent with the artifact surviving a CONSTANT-COLOUR road
 * material, which rules out anything in the shading.
 *
 * Method. Capture the identical world framing at two viewport sizes, 1600x900
 * and 3200x1800, cropping the SAME ANGULAR region each time. The 2x capture is
 * then box-filtered down by 2 (imageSmoothingEnabled = TRUE — a proper filter,
 * unlike the nearest-neighbour downsample that manufactured banding earlier in
 * this investigation). That is 4x supersampling of the same view.
 *
 *   aliasing  -> the rungs collapse in the supersampled image
 *   geometry  -> they survive at the same relative strength
 *
 * Also reports the actual render-target size against the canvas, so the
 * governor's scale is a measured number rather than an assumption.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const OUT = 'shots/streak'; mkdirSync(OUT, { recursive: true });

const grabAt = async (browser, W, H) => {
  const p = await browser.newPage({ viewport: { width: W, height: H } });
  p.on('console', (m) => { if (m.type()==='error') console.log('  [page]', m.text()); });
  await p.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
  await p.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
  await p.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
  await p.evaluate('document.getElementById("ui").style.display = "none"');
  const r = await p.evaluate(async () => {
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
    cam.updateMatrixWorld(); terrain.update(0.016, cam); await wf(30);
    // Same ANGULAR crop regardless of resolution.
    const fx = 0.42, fy = 0.42, fw = 0.125, fh = 0.135;
    const sx = Math.round(src.width*fx), sy = Math.round(src.height*fy);
    const sw = Math.round(src.width*fw), sh = Math.round(src.height*fh);
    const cv = document.createElement('canvas'); cv.width = sw; cv.height = sh;
    const c = cv.getContext('2d', { willReadFrequently: true });
    c.imageSmoothingEnabled = false;
    c.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
    return {
      url: cv.toDataURL('image/png'),
      renderW: src.width, renderH: src.height,
      cssW: src.clientWidth, cssH: src.clientHeight,
      dpr: window.devicePixelRatio, cropW: sw, cropH: sh,
    };
  });
  await p.close();
  return r;
};

const b = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const lo = await grabAt(b, 1600, 900);
const hi = await grabAt(b, 3200, 1800);

// Box-filter the 2x crop down to the 1x crop's size, then compare rung energy.
const page = await b.newPage();
const cmp = await page.evaluate(async (a) => {
  const load = async (u) => { const im = new Image(); im.src = u; await im.decode(); return im; };
  const imLo = await load(a.loURL), imHi = await load(a.hiURL);
  const W = a.loW, H = a.loH;
  const mk = (im, smooth) => {
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const c = cv.getContext('2d', { willReadFrequently: true });
    c.imageSmoothingEnabled = smooth; c.imageSmoothingQuality = 'high';
    c.drawImage(im, 0, 0, im.width, im.height, 0, 0, W, H);
    const d = c.getImageData(0,0,W,H).data;
    const L = new Float32Array(W*H);
    for (let i=0,j=0;j<W*H;i+=4,j++) L[j]=d[i]*0.3+d[i+1]*0.59+d[i+2]*0.11;
    return { L, url: cv.toDataURL('image/png') };
  };
  const a1 = mk(imLo, false);           // native 1x
  const a2 = mk(imHi, true);            // 4x supersampled down to the same size
  // Rung energy = variance of the row-mean profile (transverse bands vary
  // down the image, so their signature is in the row means).
  const rung = (L) => {
    const rows = new Float64Array(H);
    for (let y=0;y<H;y++){ let s=0; for(let x=0;x<W;x++) s+=L[y*W+x]; rows[y]=s/W; }
    let acc=0,n=0;
    for (let y=1;y<H-1;y++){ const v = 2*rows[y]-rows[y-1]-rows[y+1]; acc+=v*v; n++; }
    return +Math.sqrt(acc/n).toFixed(3);
  };
  return { native: rung(a1.L), superSampled: rung(a2.L), urlNative: a1.url, urlSS: a2.url };
}, { loURL: lo.url, hiURL: hi.url, loW: lo.cropW, loH: lo.cropH });
await b.close();

console.log(`viewport 1600x900 -> render target ${lo.renderW}x${lo.renderH}  (css ${lo.cssW}x${lo.cssH}, dpr ${lo.dpr})`);
console.log(`viewport 3200x1800 -> render target ${hi.renderW}x${hi.renderH}`);
console.log(`governor scale approx ${(lo.renderW / (lo.cssW * lo.dpr)).toFixed(3)} at 1x\n`);
console.log(`transverse rung energy   native ${cmp.native}   4x supersampled ${cmp.superSampled}` +
            `   (x${(cmp.superSampled/Math.max(cmp.native,1e-9)).toFixed(2)})`);
console.log(cmp.superSampled < cmp.native * 0.5
  ? '=> ALIASING: supersampling removes it. Fix belongs in resolution/AA or ribbon tessellation.'
  : '=> NOT aliasing: it survives 4x supersampling, so it is real geometry or a real dark layer.');
writeFileSync(`${OUT}/ss-native.png`, Buffer.from(cmp.urlNative.split(',')[1],'base64'));
writeFileSync(`${OUT}/ss-supersampled.png`, Buffer.from(cmp.urlSS.split(',')[1],'base64'));
console.log(`wrote ${OUT}/ss-native.png, ${OUT}/ss-supersampled.png`);
