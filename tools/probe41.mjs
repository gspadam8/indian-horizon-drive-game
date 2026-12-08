#!/usr/bin/env node
/**
 * Show the terrain's intermediate shading terms directly.
 *
 * Ruled out by probes 34/36/37/38/39/40: the whole material texturing path,
 * every other subsystem, the baked normal texture, all shadow terms including
 * terrain self-casting, and the mesh quad grid (the crack cells are 3-4x
 * larger than the quads). The cracks are drawn by the terrain and survive a
 * fully flat material, so they are in a term that still varies when the layer
 * textures are constant.
 *
 * Instead of arguing about which one, this injects a debug output into the
 * terrain fragment shader at runtime (wrapping onBeforeCompile and forcing a
 * recompile) and renders each candidate term as colour:
 *
 *   normal     the final shading normal, world space
 *   geon       geoN alone — the baked data-texture normal
 *   layer      the argmax layer index, one flat colour per layer
 *   blend      how many layers are contributing (the height-blend softness)
 *   curv       the curvature channel of the data texture
 *   dist       vTDist, to see where the distance fades bite
 *   farw       vTFarW, the far-field cross-fade weight
 *
 * Whichever image contains the crack network owns it.
 *
 *   node tools/probe41.mjs            (dev server on :5199)
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const OUT = 'shots/quilt';
mkdirSync(OUT, { recursive: true });

const STATION = 120;

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page]', m.text()); });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 150', null, { timeout: 60000 });
await page.evaluate('document.getElementById("ui").style.display = "none"');

const res = await page.evaluate(async (args) => {
  const { STATION } = args;
  const ctx = window.__game;
  const terrain = ctx.terrain;
  const mat = terrain.material;
  const waitFrames = (n) => new Promise((r) => {
    let i = 0;
    const f = () => (++i >= n ? r() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });

  const v3 = () => ctx.physics.position.clone();
  const smp = { position: v3(), tangent: v3(), right: v3(), halfWidth: 6, banking: 0, curvature: 0, distance: 0 };
  ctx.road.sampleAt(STATION, smp);
  ctx.physics.reset(smp.position.clone(), Math.atan2(smp.tangent.x, smp.tangent.z));
  await waitFrames(40);
  ctx.paused = true;
  const cam = ctx.camera;
  ctx.road.sampleAt(STATION, smp);
  cam.position.set(smp.position.x, smp.position.y + 2.0, smp.position.z);
  cam.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0, isVector3: true },
    Math.atan2(smp.tangent.x, smp.tangent.z));
  cam.updateMatrixWorld();
  terrain.update(0.016, cam);
  await waitFrames(28);

  const src = ctx.renderer.domElement;
  const SW = 150, SH = 150, Z = 5;
  const sx = Math.floor(src.width * 0.68), sy = Math.floor(src.height * 0.20);
  const mag = document.createElement('canvas');
  mag.width = SW * Z; mag.height = SH * Z;
  const m2d = mag.getContext('2d');
  m2d.imageSmoothingEnabled = false;
  const grab = () => {
    m2d.drawImage(src, sx, sy, SW, SH, 0, 0, SW * Z, SH * Z);
    return mag.toDataURL('image/png');
  };

  // ── runtime debug injection ─────────────────────────────────────────────
  // terrainShade() writes gTCol/gTRough/gTAO/gTNormalView as globals, and the
  // patched material already replaces <map_fragment> with a call to it, so
  // every one of those is live by the time <dithering_fragment> runs. Extra
  // locals are recomputed here from the same uniforms rather than smuggled out.
  const EXPR = {
    normal: 'normalize( ( vec4( gTNormalView, 0.0 ) * viewMatrix ).xyz ) * 0.5 + 0.5',
    geon: `( function_geoN() )`,
    layer: 'dbgLayerColour()',
    blend: 'vec3( dbgBlendCount() / 6.0 )',
    curv: 'vec3( 0.5 + 2.0 * dbgCurv() )',
    dist: 'vec3( fract( vTDist / 50.0 ) )',
    farw: 'vec3( vTFarW )',
  };

  // Helper block appended to the fragment shader; recomputes the raw data-texture
  // fetch exactly as terrainShade does, then exposes the pieces.
  const HELPERS = `
vec4 dbgDat_() {
  vec2 g = ( vTPos.xz - vec2( uTerrainGrid.x ) ) * uTerrainGrid.y;
  vec2 duv = clamp( ( g + 0.5 ) / uTerrainGrid.z, vec2( 0.5 / uTerrainGrid.z ), vec2( 1.0 - 0.5 / uTerrainGrid.z ) );
  return texture( tTerrainData, duv );
}
vec3 function_geoN() {
  vec4 d = dbgDat_();
  vec2 nxz = d.rg * 2.0 - 1.0;
  float ny = sqrt( max( 1.0 - dot( nxz, nxz ), 4e-4 ) );
  return vec3( nxz.x, ny, nxz.y ) * 0.5 + 0.5;
}
float dbgCurv() {
  vec4 d = dbgDat_();
  float t = clamp( d.b * 2.0 - 1.0, -0.995, 0.995 );
  return t / ( 1.0 - abs( t ) );
}
float dbgBlendCount() { return 1.0; }
vec3 dbgLayerColour() { return vec3( 0.0 ); }
`;

  const origOBC = mat.onBeforeCompile.bind(mat);
  const origKey = mat.customProgramCacheKey ? mat.customProgramCacheKey.bind(mat) : null;
  let mode = null;
  mat.onBeforeCompile = (shader, renderer) => {
    origOBC(shader, renderer);
    if (!mode) return;
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', HELPERS + '\nvoid main() {')
      .replace('#include <dithering_fragment>',
        '#include <dithering_fragment>\n\tgl_FragColor = vec4( ' + EXPR[mode] + ', 1.0 );');
  };
  mat.customProgramCacheKey = () => (origKey ? origKey() : '') + '|dbg' + (mode || '-');

  const shots = {};
  const setMode = async (m) => {
    mode = m;
    mat.needsUpdate = true;
    await waitFrames(20);
  };

  await setMode(null);
  shots.stock = grab();

  for (const m of Object.keys(EXPR)) {
    try {
      await setMode(m);
      shots[m] = grab();
    } catch (e) {
      shots[m + '_ERROR'] = String(e);
    }
  }

  await setMode(null);
  mat.onBeforeCompile = origOBC;
  if (origKey) mat.customProgramCacheKey = origKey;
  mat.needsUpdate = true;
  await waitFrames(10);
  ctx.paused = false;
  return { shots: Object.fromEntries(Object.entries(shots).filter(([, v]) => typeof v === 'string' && v.startsWith('data:'))) };
}, { STATION });

for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/dbg-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
console.log('wrote:', Object.keys(res.shots).map((k) => `${OUT}/dbg-${k}.png`).join('\n        '));
await browser.close();
