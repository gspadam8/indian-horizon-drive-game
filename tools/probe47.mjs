#!/usr/bin/env node
/**
 * Does the SHADING normal match the surface actually rendered?
 *
 * The terrain vertex shader displaces by `terrainHeightAt` — a bicubic
 * (Catmull-Rom) filter of the heightfield — so the surface the camera sees is
 * the bicubic one. The shading normal, though, comes from `tTerrainData.rg`,
 * baked in Terrain.rebuildDerived by a RAW CENTRAL DIFFERENCE over adjacent
 * heightfield texels. Those are not the same surface: a central difference
 * amplifies whatever sits at 1-2 texel scale, while the bicubic smooths it.
 * If the heightfield carries texel-scale content, the result is a mesh with a
 * smooth silhouette lit by a normal field full of hard flips — which is
 * exactly the reported symptom (creases that look painted on, invisible in
 * profile, surviving every material and shadow ablation).
 *
 * Renders four versions of the SAME pixels, so they are directly comparable:
 *
 *   baked   tTerrainData.rg, i.e. what ships
 *   d1      normal from terrainHeightAt, central difference at +-1 texel
 *           (should reproduce `baked` — validates the comparison)
 *   d2      the same at +-2 texels (a smoother stencil)
 *   d4      the same at +-4 texels
 *
 * If the crease network is present in `baked` and `d1` but fades through d2/d4,
 * the content is at texel scale and the bake is amplifying it. If it is in all
 * four, it is genuine terrain relief and the bake is innocent.
 *
 *   node tools/probe47.mjs        (dev server on :5199)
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
  const U = mat.u;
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
  const grab = () => { m2d.drawImage(src, sx, sy, SW, SH, 0, 0, SW * Z, SH * Z); return mag.toDataURL('image/png'); };

  // Debug injection. tTerrainHeight is not declared in the fragment stage, so
  // it is declared and bound here; the bicubic mirrors terrainHeightAt exactly.
  const HELPERS = `
uniform sampler2D tTerrainHeight;
float pHfetch_( ivec2 c ) {
  int m = int( uTerrainGrid.z ) - 1;
  return texelFetch( tTerrainHeight, clamp( c, ivec2( 0 ), ivec2( m ) ), 0 ).r;
}
float pCubic_( float a, float b, float c, float d, float t ) {
  return b + 0.5 * t * ( c - a + t * ( 2.0 * a - 5.0 * b + 4.0 * c - d + t * ( 3.0 * ( b - c ) + d - a ) ) );
}
float pHeightAt( vec2 w ) {
  vec2 g = ( w - vec2( uTerrainGrid.x ) ) * uTerrainGrid.y;
  vec2 fl = floor( g ); vec2 f = g - fl; ivec2 b = ivec2( fl );
  float r0 = pCubic_( pHfetch_( b + ivec2( -1, -1 ) ), pHfetch_( b + ivec2( 0, -1 ) ), pHfetch_( b + ivec2( 1, -1 ) ), pHfetch_( b + ivec2( 2, -1 ) ), f.x );
  float r1 = pCubic_( pHfetch_( b + ivec2( -1,  0 ) ), pHfetch_( b + ivec2( 0,  0 ) ), pHfetch_( b + ivec2( 1,  0 ) ), pHfetch_( b + ivec2( 2,  0 ) ), f.x );
  float r2 = pCubic_( pHfetch_( b + ivec2( -1,  1 ) ), pHfetch_( b + ivec2( 0,  1 ) ), pHfetch_( b + ivec2( 1,  1 ) ), pHfetch_( b + ivec2( 2,  1 ) ), f.x );
  float r3 = pCubic_( pHfetch_( b + ivec2( -1,  2 ) ), pHfetch_( b + ivec2( 0,  2 ) ), pHfetch_( b + ivec2( 1,  2 ) ), pHfetch_( b + ivec2( 2,  2 ) ), f.x );
  return pCubic_( r0, r1, r2, r3, f.y );
}
vec3 pNormalStencil( float k ) {
  float c = uTerrainGrid.w * k;
  float hl = pHeightAt( vTPos.xz - vec2( c, 0.0 ) );
  float hr = pHeightAt( vTPos.xz + vec2( c, 0.0 ) );
  float hd = pHeightAt( vTPos.xz - vec2( 0.0, c ) );
  float hu = pHeightAt( vTPos.xz + vec2( 0.0, c ) );
  float gx = ( hr - hl ) / ( 2.0 * c );
  float gz = ( hu - hd ) / ( 2.0 * c );
  return normalize( vec3( -gx, 1.0, -gz ) );
}
vec3 pBaked() {
  vec2 g = ( vTPos.xz - vec2( uTerrainGrid.x ) ) * uTerrainGrid.y;
  vec2 duv = clamp( ( g + 0.5 ) / uTerrainGrid.z, vec2( 0.5 / uTerrainGrid.z ), vec2( 1.0 - 0.5 / uTerrainGrid.z ) );
  vec2 nxz = texture( tTerrainData, duv ).rg * 2.0 - 1.0;
  float ny = sqrt( max( 1.0 - dot( nxz, nxz ), 4e-4 ) );
  return vec3( nxz.x, ny, nxz.y );
}
vec3 pShade( vec3 n ) {
  vec3 s = normalize( vec3( -0.80, 0.28, -0.53 ) );
  float v = max( 0.0, dot( n, s ) );
  return vec3( 0.04 + v * 1.25 );
}
`;
  const EXPR = {
    baked: 'pShade( pBaked() )',
    d1: 'pShade( pNormalStencil( 1.0 ) )',
    d2: 'pShade( pNormalStencil( 2.0 ) )',
    d4: 'pShade( pNormalStencil( 4.0 ) )',
  };

  const origOBC = mat.onBeforeCompile.bind(mat);
  const origKey = mat.customProgramCacheKey ? mat.customProgramCacheKey.bind(mat) : null;
  let mode = null;
  mat.onBeforeCompile = (shader, renderer) => {
    origOBC(shader, renderer);
    if (!mode) return;
    shader.uniforms.tTerrainHeight = U.tTerrainHeight;
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', HELPERS + '\nvoid main() {')
      .replace('#include <dithering_fragment>',
        '#include <dithering_fragment>\n\tgl_FragColor = vec4( ' + EXPR[mode] + ', 1.0 );');
  };
  mat.customProgramCacheKey = () => (origKey ? origKey() : '') + '|p47' + (mode || '-');

  const shots = {};
  for (const m of [null, ...Object.keys(EXPR)]) {
    mode = m;
    mat.needsUpdate = true;
    await waitFrames(22);
    shots[m || 'stock'] = grab();
  }
  mode = null;
  mat.onBeforeCompile = origOBC;
  if (origKey) mat.customProgramCacheKey = origKey;
  mat.needsUpdate = true;
  await waitFrames(8);
  ctx.paused = false;
  return { shots };
}, { STATION });

for (const [k, url] of Object.entries(res.shots)) {
  writeFileSync(`${OUT}/nrm-${k}.png`, Buffer.from(url.split(',')[1], 'base64'));
}
console.log('wrote', Object.keys(res.shots).map((k) => `${OUT}/nrm-${k}.png`).join(', '));
await browser.close();
