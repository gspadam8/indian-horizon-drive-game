/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  TERRAIN SPLAT MATERIAL
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * A `MeshStandardMaterial` subclass patched through `onBeforeCompile`, so we keep
 * three's full PBR path for free: IBL, shadows, tone mapping, fog, dithering.
 * Nothing here is a raw ShaderMaterial.
 *
 * WHAT IT DOES
 *  1. VERTEX DISPLACEMENT. Tiles are flat unit grids; the vertex shader lifts
 *     them off a bicubic (Catmull-Rom) sample of the R32F heightfield texture.
 *     The CPU mirrors the exact same 16-tap filter in `Terrain.sampleHeight`, so
 *     physics and pixels agree to within float rounding. Tile geometry is shared
 *     across every LOD level and never re-uploaded when the camera moves.
 *  2. SIX-LAYER HEIGHT BLEND. grass / dirt / rock / gravel / sand / cliff, from
 *     slope, altitude, curvature, a road-corridor mask and a large-scale biome
 *     field. Blending is *height-based* (compare per-layer height proxies inside
 *     a narrow threshold band) rather than a linear alpha lerp — that is the
 *     difference between crisp interlocking material borders and grey mud.
 *  3. TRIPLANAR PROJECTION from ~21° so slopes don't smear along their fall
 *     line; collapses to a single top-down projection on flat ground (uniform
 *     branch, coherent across quads). Plus a ~59 m domain warp on the sampling
 *     position, because triplanar fixes the stretch but not the fact that a
 *     square tile repeat on a plane projects to a ruled family of lines.
 *  4. DETAIL PASS at ~1.7 m and a close octave at ~0.75 m, distance-faded,
 *     feeding normal, roughness and albedo grain so the ground survives a 40 cm
 *     cockpit camera. BOTH octaves go through the same triplanar projection as
 *     the base layers — the close one used to be a single top-down tap, which is
 *     what put a ruled 0.8–1.5 m lattice down every slope in the game; see the
 *     long note at `nFade` for the measurement. Plus three analytic
 *     weight/colour fields at ~80 m, ~42 m and ~20 m which are the only ground
 *     structure the mid distance has (see the note at `macroV`), and ~190 m /
 *     ~1.4 km colour fields from the biome texture, for the horizon.
 *  5. WETNESS. Darkens albedo, drops roughness, and grows puddles in concave
 *     areas using the baked curvature channel.
 *
 * SAMPLER BUDGET. Six surfaces × three PBR maps would be 18 samplers, which
 * blows the 16-unit fragment limit once three's shadow maps and envmap are in.
 * Instead every layer set is packed into two `sampler2DArray`s:
 *      tTerrainAlbedo : RGB = albedo (sRGB), A = height proxy (for the blend)
 *      tTerrainNorm   : RG  = tangent normal xy, B = roughness, A = AO
 * Total cost: 2 array samplers + height + data + biome = 5.
 *
 * AERIAL PERSPECTIVE HOOK (see src/render/Environment.ts). If Environment
 * registers a chunk named `horizon_aerial_pars_fragment` on `THREE.ShaderChunk`
 * that declares
 *      vec3 applyAerialPerspective( vec3 color, vec3 worldPos );
 * we call it right after three's fog. If the chunk is absent we simply let
 * `scene.fog` do its job — no hard dependency either way.
 */
import * as THREE from 'three';
import type { QualitySettings } from '../core/types';
import { textures, type SurfaceName } from '../core/Textures';

// ───────────────────────────────────────────────────────────── layer table

/** Layer order is baked into both the shader weights and the array texture. */
const LAYER_DEFS: { name: SurfaceName; tile: number }[] = [
  { name: 'grass', tile: 3.2 },
  { name: 'dirt', tile: 3.8 },
  { name: 'rock', tile: 8.5 },
  { name: 'gravel', tile: 2.5 },
  { name: 'sand', tile: 5.5 },
  // Second rock family. The pass-09 review's single most-repeated terrain
  // blocker was the 'rock' layer's Worley jointing tiling as a hexagonal quilt
  // across entire cut faces. 'cliff' is the library's bedding-dominant variant
  // (stronger strata, bigger blocks, different cell frequency); interleaving
  // the two by slope + the 42 m field means no single crack lattice ever
  // owns a whole wall.
  { name: 'cliff', tile: 11.0 },
];
export const TERRAIN_LAYERS = LAYER_DEFS.length;
/** Index of the layer reused as the high-frequency detail modulator. */
const DETAIL_LAYER = 3; // gravel — fine, isotropic grain that reads as "ground"
/** World metres per repeat of the macro / meso variation fields. */
const MACRO_TILE = 80;
const MESO_TILE = 20;
const MID_TILE = 42;

// ───────────────────────────────────────────────────────── texture readback

/**
 * Pull an RGBA byte buffer out of whatever the texture library handed us.
 * `textures.surface()` currently returns CanvasTextures, but this also copes
 * with DataTextures / ImageBitmaps so a change over there can't break terrain.
 */
function readTexel(tex: THREE.Texture | null, size: number): Uint8ClampedArray | null {
  const img = tex ? (tex.image as unknown) : null;
  if (!img) return null;

  // DataTexture-like: { data, width, height }
  const asData = img as { data?: ArrayLike<number>; width?: number; height?: number };
  if (asData.data && typeof asData.width === 'number' && typeof asData.height === 'number') {
    const sw = asData.width, sh = asData.height, src = asData.data;
    const out = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
      const sy = Math.min(sh - 1, ((y + 0.5) * sh / size) | 0);
      for (let x = 0; x < size; x++) {
        const sx = Math.min(sw - 1, ((x + 0.5) * sw / size) | 0);
        const s = (sy * sw + sx) * 4, d = (y * size + x) * 4;
        out[d] = src[s] as number; out[d + 1] = src[s + 1] as number;
        out[d + 2] = src[s + 2] as number; out[d + 3] = src[s + 3] as number;
      }
    }
    return out;
  }

  try {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(img as CanvasImageSource, 0, 0, size, size);
    return g.getImageData(0, 0, size, size).data;
  } catch {
    return null;
  }
}

interface LayerArrays {
  albedo: THREE.DataArrayTexture;
  norm: THREE.DataArrayTexture;
  tiles: number[];
  /** Per-layer mean: rgb = linear-space mean albedo, w = mean roughness. */
  means: THREE.Vector4[];
}

/** sRGB byte → linear 0..1, matching the GPU's decode of the albedo array. */
function srgbByteToLinear(c: number): number {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

/**
 * Pack all layers into two RGBA8 array textures.
 *
 * The height proxy in albedo.a drives the height blend. Where the library gives
 * us a real height map we use it; otherwise we synthesise one from albedo
 * luminance + ambient occlusion (cavities are both dark and occluded, so the
 * combination tracks depth surprisingly well) and then normalise it per layer —
 * un-normalised proxies with tiny dynamic range make the blend mushy.
 */
function buildLayerArrays(size: number, anisotropy: number): LayerArrays {
  const px = size * size;
  const albedoData = new Uint8Array(px * 4 * TERRAIN_LAYERS);
  const normData = new Uint8Array(px * 4 * TERRAIN_LAYERS);
  const proxy = new Float32Array(px);
  const tiles: number[] = [];
  const means: THREE.Vector4[] = [];

  for (let l = 0; l < TERRAIN_LAYERS; l++) {
    const def = LAYER_DEFS[l];
    const maps = textures.surface(def.name, 1024);
    tiles.push(
      Number.isFinite(maps.tileMetres) && maps.tileMetres > 0
        ? Math.min(14, Math.max(1.5, maps.tileMetres))
        : def.tile,
    );

    const alb = readTexel(maps.map, size);
    const nrm = readTexel(maps.normalMap, size);
    const orm = readTexel(maps.ormMap, size);
    const hgt = readTexel(maps.heightMap, size);
    const off = l * px * 4;

    let pmin = 1e9, pmax = -1e9;
    let mr = 0, mg = 0, mb = 0, mrf = 0;
    for (let i = 0; i < px; i++) {
      const j = i * 4;
      const r = alb ? alb[j] : 128, g = alb ? alb[j + 1] : 128, b = alb ? alb[j + 2] : 128;
      albedoData[off + j] = r;
      albedoData[off + j + 1] = g;
      albedoData[off + j + 2] = b;
      // Linear-space running mean: the far-field material resolve replaces the
      // tile fetch with this constant, so it must average what the GPU decodes.
      mr += srgbByteToLinear(r); mg += srgbByteToLinear(g); mb += srgbByteToLinear(b);
      mrf += (orm ? orm[j + 1] : 200) / 255;

      let p: number;
      if (hgt) p = hgt[j];
      else {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const ao = orm ? orm[j] : 255;
        p = 0.45 * lum + 0.55 * ao;
      }
      proxy[i] = p;
      if (p < pmin) pmin = p;
      if (p > pmax) pmax = p;

      normData[off + j] = nrm ? nrm[j] : 128;
      normData[off + j + 1] = nrm ? nrm[j + 1] : 128;
      normData[off + j + 2] = orm ? orm[j + 1] : 200; // roughness (ORM.g)
      normData[off + j + 3] = orm ? orm[j] : 255;     // AO        (ORM.r)
    }

    // Normalise + gentle S-curve: pushes the proxy towards 0/1 so the height
    // blend produces decisive, interlocking edges instead of a soft ramp.
    const span = pmax - pmin > 1e-3 ? 1 / (pmax - pmin) : 0;
    for (let i = 0; i < px; i++) {
      const t = (proxy[i] - pmin) * span;
      const s = t * t * (3 - 2 * t);
      albedoData[off + i * 4 + 3] = Math.round(255 * (t * 0.45 + s * 0.55));
    }
    means.push(new THREE.Vector4(mr / px, mg / px, mb / px, mrf / px));
  }

  const mk = (data: Uint8Array, srgb: boolean) => {
    const t = new THREE.DataArrayTexture(data, size, size, TERRAIN_LAYERS);
    t.format = THREE.RGBAFormat;
    t.type = THREE.UnsignedByteType;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true; // GL builds the chain on TEXTURE_2D_ARRAY
    t.anisotropy = anisotropy;
    t.needsUpdate = true;
    return t;
  };

  return { albedo: mk(albedoData, true), norm: mk(normData, false), tiles, means };
}

// ───────────────────────────────────────────────────────────── aerial hook

function aerialChunkName(): string | null {
  const reg = THREE.ShaderChunk as unknown as Record<string, string | undefined>;
  for (const k of ['horizon_aerial_pars_fragment', 'aerial_pars_fragment', 'hd_aerial_pars_fragment']) {
    if (typeof reg[k] === 'string' && reg[k]!.indexOf('applyAerialPerspective') >= 0) return k;
  }
  return null;
}

// ───────────────────────────────────────────────────────────────── shaders

const GLSL_SHARED_HEIGHT = /* glsl */ `
uniform sampler2D tTerrainHeight;
uniform sampler2D tTerrainFar;
uniform vec4 uTerrainGrid;      // x = world origin, y = 1/cell, z = resolution, w = cell
uniform vec4 uTerrainFarGrid;   // same, for the coarse scenery grid
uniform vec2 uTerrainFarBlend;  // chebyshev radii of the cross-fade band

float tHfetch_( ivec2 c ) {
  int m = int( uTerrainGrid.z ) - 1;
  return texelFetch( tTerrainHeight, clamp( c, ivec2( 0 ), ivec2( m ) ), 0 ).r;
}
float tFfetch_( ivec2 c ) {
  int m = int( uTerrainFarGrid.z ) - 1;
  return texelFetch( tTerrainFar, clamp( c, ivec2( 0 ), ivec2( m ) ), 0 ).r;
}
// Catmull-Rom; identical coefficients to Terrain.sampleHeight on the CPU.
float tCubic_( float a, float b, float c, float d, float t ) {
  return b + 0.5 * t * ( c - a + t * ( 2.0 * a - 5.0 * b + 4.0 * c - d + t * ( 3.0 * ( b - c ) + d - a ) ) );
}
float terrainHeightAt( vec2 w ) {
  vec2 g = ( w - vec2( uTerrainGrid.x ) ) * uTerrainGrid.y;
  vec2 fl = floor( g );
  vec2 f = g - fl;
  ivec2 b = ivec2( fl );
  float r0 = tCubic_( tHfetch_( b + ivec2( -1, -1 ) ), tHfetch_( b + ivec2( 0, -1 ) ), tHfetch_( b + ivec2( 1, -1 ) ), tHfetch_( b + ivec2( 2, -1 ) ), f.x );
  float r1 = tCubic_( tHfetch_( b + ivec2( -1,  0 ) ), tHfetch_( b + ivec2( 0,  0 ) ), tHfetch_( b + ivec2( 1,  0 ) ), tHfetch_( b + ivec2( 2,  0 ) ), f.x );
  float r2 = tCubic_( tHfetch_( b + ivec2( -1,  1 ) ), tHfetch_( b + ivec2( 0,  1 ) ), tHfetch_( b + ivec2( 1,  1 ) ), tHfetch_( b + ivec2( 2,  1 ) ), f.x );
  float r3 = tCubic_( tHfetch_( b + ivec2( -1,  2 ) ), tHfetch_( b + ivec2( 0,  2 ) ), tHfetch_( b + ivec2( 1,  2 ) ), tHfetch_( b + ivec2( 2,  2 ) ), f.x );
  return tCubic_( r0, r1, r2, r3, f.y );
}
float terrainFarHeightAt( vec2 w ) {
  vec2 g = ( w - vec2( uTerrainFarGrid.x ) ) * uTerrainFarGrid.y;
  vec2 fl = floor( g );
  vec2 f = g - fl;
  ivec2 b = ivec2( fl );
  float r0 = tCubic_( tFfetch_( b + ivec2( -1, -1 ) ), tFfetch_( b + ivec2( 0, -1 ) ), tFfetch_( b + ivec2( 1, -1 ) ), tFfetch_( b + ivec2( 2, -1 ) ), f.x );
  float r1 = tCubic_( tFfetch_( b + ivec2( -1,  0 ) ), tFfetch_( b + ivec2( 0,  0 ) ), tFfetch_( b + ivec2( 1,  0 ) ), tFfetch_( b + ivec2( 2,  0 ) ), f.x );
  float r2 = tCubic_( tFfetch_( b + ivec2( -1,  1 ) ), tFfetch_( b + ivec2( 0,  1 ) ), tFfetch_( b + ivec2( 1,  1 ) ), tFfetch_( b + ivec2( 2,  1 ) ), f.x );
  float r3 = tCubic_( tFfetch_( b + ivec2( -1,  2 ) ), tFfetch_( b + ivec2( 0,  2 ) ), tFfetch_( b + ivec2( 1,  2 ) ), tFfetch_( b + ivec2( 2,  2 ) ), f.x );
  return tCubic_( r0, r1, r2, r3, f.y );
}
/** Cross-fade weight into the far field. Mirrored exactly by Terrain.farWeight. */
float terrainFarWeight( vec2 w ) {
  return smoothstep( uTerrainFarBlend.x, uTerrainFarBlend.y, max( abs( w.x ), abs( w.y ) ) );
}
attribute float aSkirt;
uniform vec2 uTerrainSkirt;  // x = minimum depth (m), y = fraction of tile size
uniform vec3 uTerrainLod;    // x = lattice origin (-root/2), y = unused, z = grid segments/tile

/**
 * Per-tile geomorph against LOD swap pops.
 *
 * The morph factor rides in the tile's model matrix as scale.y = 1 + morph —
 * per-object data three uploads before EVERY draw, in the colour pass and in
 * the shadow pass alike, so both passes displace identically with no per-draw
 * uniform plumbing at all. Terrain.place() writes it; the height is divided
 * by scale.y in beginVertex so world Y is unchanged.
 *
 * morph is uniform across the tile and computed by selectTiles from the SAME
 * box distance its split rule uses: morph = clamp(dist / (size*K) - 1, 0, 1).
 * That makes every swap exact: a parent splits when its dist crosses
 * 2*childSize*K, and each child's own box distance is >= the parent's (a
 * child box is a subset), so every child spawns at morph == 1 — collapsed
 * onto the parent's lattice, an identical surface — then refines smoothly as
 * the camera closes. Merging runs the same argument backwards. No vertex is
 * ever coarser than the parent lattice (an earlier distance-cascade variant
 * coarsened far corners of big tiles 4x and scalloped the horizon ridge).
 *
 * Two earlier variants measured worse than the pops they removed; the
 * lessons are baked in here: a per-VERTEX distance morph disagrees between a
 * tile and its parent wherever the parent had begun morphing toward the
 * grandparent (42% of a terrain-only frame popped at one swap), and any morph
 * driven by a camera uniform must NOT use three's built-in cameraPosition,
 * which becomes the shadow camera in the depth pass.
 *
 * Odd-lattice vertices slide onto their lower even neighbours, collapsing the
 * fine triangulation exactly onto the parent's. round() before the parity
 * test: vertices are lattice-exact only up to matrix epsilon, and an
 * unrounded 1e-4 error would flip a vertex two whole cells.
 */
vec2 terrainMorphXZ( vec2 w, float tileSize, float morph ) {
  if ( morph <= 0.0 ) return w;
  float cell = tileSize / uTerrainLod.z;
  vec2 gc = round( ( w - vec2( uTerrainLod.x ) ) / cell );
  vec2 odd = gc - 2.0 * floor( gc * 0.5 );
  return w - odd * cell * morph;
}
`;

/** Replacement for <begin_vertex>. `withVaryings` is false for the depth pass. */
function beginVertex(withVaryings: boolean): string {
  return /* glsl */ `
  // Tile transform is (sx, 1, sz) with position.y == 0, so object-space Y *is*
  // world Y: we can write the sampled height straight into "transformed".
  vec2 tWorldXZ = ( modelMatrix * vec4( position, 1.0 ) ).xz;
  float tTileSize = length( modelMatrix[ 0 ].xyz );
  // Tile Y scale carries 1 + the per-tile geomorph factor (see Terrain.place);
  // the height write below divides it back out so world Y is unaffected.
  float tScaleY = length( modelMatrix[ 1 ].xyz );
  tWorldXZ = terrainMorphXZ( tWorldXZ, tTileSize, tScaleY - 1.0 );
  float tHeight = terrainHeightAt( tWorldXZ );
  // Outside the playfield the heightfield would clamp to its border and extrude
  // the rim radially, which turns the entire horizon into one convex dome.
  float tFarW = terrainFarWeight( tWorldXZ );
  if ( tFarW > 0.0 ) tHeight = mix( tHeight, terrainFarHeightAt( tWorldXZ ), tFarW );
  ${withVaryings ? `
  vTPos = vec3( tWorldXZ.x, tHeight, tWorldXZ.y );
  vTDist = length( cameraPosition - vTPos );
  vTFarW = tFarW;` : ''}
  // Skirt ring hangs straight down from the tile border and hides any LOD crack.
  tHeight -= aSkirt * max( uTerrainSkirt.x, tTileSize * uTerrainSkirt.y );
  ${withVaryings ? '' : 'tHeight -= uTerrainShadowBias;'}
  // The vertex must be PLACED at the morphed position, not merely sampled
  // there. Writing position.xz here (the raw lattice attribute) while the
  // height and vTPos came from the morphed XZ leaves the vertex where it was,
  // carrying a height from up to morph*cell away — so odd vertices never slide
  // onto their even neighbours, the fine triangulation never degenerates onto
  // the parent's, and instead every other cell is stretched and its neighbour
  // squashed. That prints twice: as a period-2-cell staircase in the surface,
  // and (because vTPos then disagrees with the geometry) as an alternating
  // texture-rate warp in every material field keyed to vTPos. Converting the
  // morphed world XZ back into the tile's object space is what makes the
  // collapse real. Object space is (world - tileOrigin) / tileSize, since the
  // tile transform is a translation plus a (size, sy, size) scale.
  vec2 tObjXZ = ( tWorldXZ - modelMatrix[ 3 ].xz ) / tTileSize;
  vec3 transformed = vec3( tObjXZ.x, tHeight / tScaleY, tObjXZ.y );
  `;
}

const GLSL_FRAG_PARS = /* glsl */ `
uniform sampler2D tTerrainData;      // rg = unit-normal xz, b = curvature, a = road corridor
uniform sampler2D tTerrainSurf;      // r*255 = venue surface: 0 none 1 sealed 2 gravel 3 mown
uniform sampler2D tTerrainFarData;   // rg = far-field unit-normal xz
uniform sampler2D tTerrainBiome;     // r = moisture-corrected aridity, g = rockiness, b = colour var, a = alluvium
uniform sampler2DArray tTerrainAlbedo;
uniform sampler2DArray tTerrainNorm;
uniform vec4 uTerrainGrid;
uniform vec4 uTerrainFarGrid;
uniform vec2 uTerrainWorld;          // x = extent, y = 1/(2*extent)
uniform float uLayerTile[ ${TERRAIN_LAYERS} ];
uniform vec4 uTerrainWet;            // x = wetness, y = time, z = puddle bias, w = rain
uniform vec4 uTerrainFeat;           // x = triplanar, y = detail, z = detail near, w = detail far
uniform vec4 uTerrainDetail;         // x = tile metres, y = normal gain, z = grain gain, w = blend depth
uniform vec4 uTerrainDetail2;        // x = close fade start, y = close fade end, z = tile m, w = gain
uniform vec4 uTerrainMacro;          // x = 1/macro tile, y = 1/meso tile, z = macro amt, w = meso amt
uniform vec4 uTerrainVar;            // x = wash amt, y = strata amt, z/w = meso distance fade
uniform vec4 uTerrainMid;            // x = mid-band weight amt, y = 1/tile, z = mid colour amt, w = -
uniform vec4 uTerrainAnti;           // x = tile-warp metres, y = warp freq, z/w = near/far height-proxy gain
uniform vec4 uTerrainRock;           // x/y = rock slope ramp (tan), z/w = cliff slope ramp (tan)
uniform vec2 uTerrainTri;            // triplanar engagement ramp, in ( 1 - n.y )
// Per-venue altitude bands. Defaults are EXACTLY the literals that shipped
// (low 12→52, high 100→185), so on every incumbent circuit the compiled result
// is unchanged; the harbour venue re-keys the low/sand band to its sea level.
uniform vec4 uTerrainAlt;            // x/y = low band ramp, z/w = high band ramp
// Venue switches. x = farmland-parcel enable (1 on every incumbent — the term
// is multiplied by it, and ×1.0 is exact), y = sea level (−1000 sentinel on
// non-coastal venues, which keeps the swash branch dead), z = swash band
// height above sea level, w = unused.
uniform vec4 uTerrainVenue;
// Far material resolve ramp (start, end metres). Defaults are the exact
// literals that shipped (150, 430) so every incumbent compiles to the same
// pixels; the harbour street venue pulls it in to (70, 200) — see the note
// at farK below.
uniform vec2 uTerrainFarFade;
// Per-layer mean: rgb = linear-space mean albedo, w = mean roughness. What the
// tile fetch resolves to once its repeat is sub-footprint (see farK below).
uniform vec4 uTerrainLayerMean[ ${TERRAIN_LAYERS} ];
varying vec3 vTPos;
varying float vTDist;
varying float vTFarW;

// Analytic value-noise for the landscape-scale variation fields. Deliberately
// not another tap of a surface texture: those are authored for a 3 m tile, and
// several of them carry strong directional structure (ruts, bedding, ripples)
// that would print as diagonal stripes across a whole hillside when stretched
// to 80 m. This is isotropic by construction and costs no bandwidth.
// All-fract hash (Quilez). Verified flat to ±0.5 % over lattice indices out to
// ±4000, which the sine hash is not and hash12 — whose x and z lanes are the
// same input — is emphatically not: it means 0.37, which would have biased the
// whole landscape towards the bare-ground branch.
float tHash_( vec2 p ) {
  vec2 q = fract( p * vec2( 0.3183099, 0.3678794 ) );
  q += dot( q, q.yx + 19.19 );
  return fract( q.x * q.y * 41.7 );
}
float tVal_( vec2 p ) {
  vec2 i = floor( p ), f = p - i;
  vec2 u = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( tHash_( i ), tHash_( i + vec2( 1.0, 0.0 ) ), u.x ),
              mix( tHash_( i + vec2( 0.0, 1.0 ) ), tHash_( i + vec2( 1.0, 1.0 ) ), u.x ), u.y );
}
float tFbm3_( vec2 p ) {
  float s = tVal_( p ) * 0.5;
  p = p * 2.03 + 11.7;  s += tVal_( p ) * 0.3;
  p = p * 2.07 - 5.3;   s += tVal_( p ) * 0.2;
  return s;
}
// Sedimentary bed profile along the bedding coordinate — the same irregular
// 1-D walk Terrain.strata carves benches with, so tone follows silhouette.
float tBed_( float bc ) {
  return ( tVal_( vec2( bc * 1.7, 3.7 ) ) - 0.5 ) * 2.2
       + ( tVal_( vec2( bc * 4.3, 11.1 ) ) - 0.5 ) * 0.85;
}

// Signed values are stored with a rational compression that keeps precision near
// zero and never saturates: e = 0.5 + 0.5 * v / (1 + |v|).
float tDec_( float v ) { float t = clamp( v * 2.0 - 1.0, -0.995, 0.995 ); return t / ( 1.0 - abs( t ) ); }
vec3 tTN_( vec2 rg ) { vec2 xy = rg * 2.0 - 1.0; return vec3( xy, sqrt( clamp( 1.0 - dot( xy, xy ), 0.0, 1.0 ) ) ); }
// Per-plane tangent frames for triplanar mapping (T, B, N as world axes).
vec3 tnTop_( vec3 n ) { return vec3( n.x, n.z, n.y ); }
vec3 tnPX_( vec3 n, float s ) { return vec3( n.z * s, n.y, n.x ); }
vec3 tnPZ_( vec3 n, float s ) { return vec3( n.x, n.y, n.z * s ); }

// Results of terrainShade(), consumed by the patched three chunks below.
vec3 gTCol = vec3( 0.5 );
// Authored venue ground: albedo tint and roughness offset. Identity on every
// layout that paints nothing, which is every road course.
vec3 gSurfTint = vec3( 1.0 );
float gSurfRough = 0.0;
float gTRough = 1.0;
float gTAO = 1.0;
// Specular energy scale, applied to BOTH the direct GGX lobe and the IBL env
// term via material.specularColorBlended / specularF90 (see the
// lights_physical_fragment patch in onBeforeCompile). 1.0 — an exact identity
// multiply — everywhere except the street venue's dry natural ground, where
// it is what actually kills the "glitter foil" hillsides: a roughness floor
// alone provably cannot, because Schlick's F90 = 1.0 grazing term reflects
// 40-60 % of a bright Mediterranean sky at chase-camera angles REGARDLESS of
// roughness, and per-pixel detail-normal variance turns that wash into
// bloom-swollen fireflies. Dry soil and scrub return ~0 specular at every
// angle; puddles and the wet swash band keep theirs — that gloss is water,
// not ground.
float gTSpecK = 1.0;
vec3 gTNormalView = vec3( 0.0, 0.0, 1.0 );

vec4 tAlb_( int layer, float tileM, vec3 wp, float sideW, float axisW ) {
  float inv = 1.0 / tileM;
  vec4 c = texture( tTerrainAlbedo, vec3( wp.xz * inv, float( layer ) ) );
  if ( sideW > 0.02 ) {
    vec4 sx = texture( tTerrainAlbedo, vec3( wp.zy * inv, float( layer ) ) );
    vec4 sz = texture( tTerrainAlbedo, vec3( wp.xy * inv, float( layer ) ) );
    c = mix( c, mix( sz, sx, axisW ), sideW );
  }
  return c;
}

vec2 tNrm_( int layer, float tileM, vec3 wp, float sideW, float axisW, vec3 geoN, out vec3 wN ) {
  float inv = 1.0 / tileM;
  vec4 t0 = texture( tTerrainNorm, vec3( wp.xz * inv, float( layer ) ) );
  vec3 n = tnTop_( tTN_( t0.rg ) );
  float rg = t0.b, ao = t0.a;
  if ( sideW > 0.02 ) {
    vec4 tx = texture( tTerrainNorm, vec3( wp.zy * inv, float( layer ) ) );
    vec4 tz = texture( tTerrainNorm, vec3( wp.xy * inv, float( layer ) ) );
    vec3 nx = tnPX_( tTN_( tx.rg ), geoN.x >= 0.0 ? 1.0 : -1.0 );
    vec3 nz = tnPZ_( tTN_( tz.rg ), geoN.z >= 0.0 ? 1.0 : -1.0 );
    n = normalize( mix( n, normalize( mix( nz, nx, axisW ) ), sideW ) );
    rg = mix( rg, mix( tz.b, tx.b, axisW ), sideW );
    ao = mix( ao, mix( tz.a, tx.a, axisW ), sideW );
  }
  wN = n;
  return vec2( rg, ao );
}

void terrainShade() {
  vec3 wp = vTPos;

  vec2 g = ( wp.xz - vec2( uTerrainGrid.x ) ) * uTerrainGrid.y;
  vec2 duv = clamp( ( g + 0.5 ) / uTerrainGrid.z, vec2( 0.5 / uTerrainGrid.z ), vec2( 1.0 - 0.5 / uTerrainGrid.z ) );
  vec4 dat = texture( tTerrainData, duv );
  // rg carry the *unit normal's* xz, not the gradient: a gradient is unbounded,
  // so an 8-bit encoding of it terraced every mid-slope into visible contour
  // bands. See Terrain.rebuildDerived.
  vec2 nxz = dat.rg * 2.0 - 1.0;
  if ( vTFarW > 0.001 ) {
    vec2 fuv = ( ( wp.xz - vec2( uTerrainFarGrid.x ) ) * uTerrainFarGrid.y + 0.5 ) / uTerrainFarGrid.z;
    vec2 fxz = texture( tTerrainFarData, clamp( fuv, vec2( 0.0005 ), vec2( 0.9995 ) ) ).rg * 2.0 - 1.0;
    nxz = mix( nxz, fxz, vTFarW );
  }
  float ny = sqrt( max( 1.0 - dot( nxz, nxz ), 4e-4 ) );
  vec3 geoN = vec3( nxz.x, ny, nxz.y );
  vec2 grad = -nxz / ny;
  float curv = tDec_( dat.b );
  float corridor = dat.a;

  float slope = clamp( 1.0 - geoN.y, 0.0, 1.0 );
  // The real slope measure. ( 1 - n.y ) is a terrible one to threshold against:
  // it is 0.13 at 30 deg but 0.5 at 60 deg, so the old ramps did not put any
  // rock on the ground until roughly 50 deg and the whole landscape came out as
  // one soil material regardless of gradient. tan(theta) is linear in "how
  // steep does this look", and it is already sitting in grad.
  float tanS = length( grad );
  float alt = wp.y;

  vec2 buv = clamp( ( wp.xz + vec2( uTerrainWorld.x ) ) * uTerrainWorld.y, vec2( 0.002 ), vec2( 0.998 ) );
  vec4 bio = texture( tTerrainBiome, buv );

  float steep = smoothstep( uTerrainRock.x, uTerrainRock.y, tanS );
  float cliff = smoothstep( uTerrainRock.z, uTerrainRock.w, tanS );
  float high = smoothstep( uTerrainAlt.z, uTerrainAlt.w, alt );
  // Re-keyed to the new valley floor (17-30 m) rather than to sea level: with
  // the toe at -1 m the low/alluvial band sat below every part of the map and
  // the sand layer was effectively unreachable. The band edges are uniforms
  // now (defaults identical to the shipped literals) because the harbour venue
  // has a REAL sea level to key the sand band to.
  float low = 1.0 - smoothstep( uTerrainAlt.x, uTerrainAlt.y, alt );
  float bowl = clamp( curv * 0.85, 0.0, 1.0 );      // concave: valley floor / puddle
  float ridge = clamp( -curv * 0.85, 0.0, 1.0 );    // convex: crest, wind-scoured

  // ── landscape-scale variation ───────────────────────────────────────────
  // Isotropic noise fields at ~80 m, ~42 m and ~20 m. Nothing else in the
  // material has structure between the 3 m layer tiling and the 190 m biome
  // field, which is exactly the band the eye uses to read a hillside — and it
  // is also *why* the mid distance reads as corduroy. Measuring the pass-01 →
  // pass-03 frames with a structure tensor showed that the terrain's
  // high-frequency energy fell 3.5× while its directional coherence rose from
  // 0.04 to 0.7: at 200–400 m the only ground signal left is the 3 m layer
  // tile, and a 3 m tile under a grazing-angle texture footprint is smeared
  // along one axis into brushed-suede streaks. The cure is structure the
  // footprint cannot smear because it is far larger than a texel — these
  // fields, which are pure ALU and cost no bandwidth at any distance.
  //
  // The 42 m band is the new one and it is the important one: 42 m subtends
  // 30–90 px over the 150–450 m range where every one of the ten frames spends
  // most of its screen area. All three bias the *weights*, not just a tint, so
  // ground breaks into substrate patches rather than a colour wash.
  float macroV = tFbm3_( wp.xz * uTerrainMacro.x );
  float mesoV = tFbm3_( wp.zx * uTerrainMacro.y + 37.1 );
  // Sampled on a 45deg-rotated frame so its lattice does not line up with the
  // other two fields' — three fields sharing one lattice orientation is how
  // you manufacture the very coherence this is meant to break.
  float midV = tFbm3_( vec2( wp.x - wp.z, wp.x + wp.z ) * uTerrainMid.y + 91.3 );
  float mesoK = uTerrainMacro.w * ( 1.0 - smoothstep( uTerrainVar.z, uTerrainVar.w, vTDist ) );
  float mv = ( macroV - 0.5 ) * uTerrainMacro.z + ( mesoV - 0.5 ) * mesoK
           + ( midV - 0.5 ) * uTerrainMid.x;
  float mvp = max( mv, 0.0 ), mvn = max( -mv, 0.0 );

  // Watercourse: flat, concave, alluvial ground — the bed the erosion cut.
  float wash = smoothstep( 0.40, 0.86, bio.a ) * ( 1.0 - smoothstep( 0.07, 0.26, slope ) )
             * ( 0.35 + 0.65 * bowl ) * uTerrainVar.x;

  // Talus. Scree collects where a slope is still steep but has started to
  // concave off — the toe of a rock face. Without it, cliffs meet soil at a
  // hard line and the eye reads two decals rather than one landform.
  float talus = smoothstep( 0.42, 1.05, tanS ) * smoothstep( 0.06, 0.42, bowl );

  float w[ ${TERRAIN_LAYERS} ];
  // grass: shallow ground, low altitude, wetter in hollows, thinner on crests
  w[ 0 ] = ( 1.0 - steep ) * ( 1.0 - high ) * ( 0.28 + 0.95 * ( 1.0 - bio.r ) ) * ( 0.70 + 0.55 * bowl - 0.25 * ridge )
         * ( 1.0 + 1.25 * mvp - 0.70 * mvn ) * ( 1.0 - 0.65 * wash ) * ( 1.0 - 0.80 * talus );
  // dirt: the connective tissue, plus graded road shoulders
  w[ 1 ] = ( 1.0 - 0.75 * steep ) * ( 0.20 + 0.80 * bio.r ) * ( 1.0 - 0.7 * high ) * ( 1.0 + 0.40 * mvn )
         + corridor * 0.95;
  // rock: anything steep, anything high, plus rocky biome patches. Cliff-grade
  // ground hands most of its weight to the bedded cliff family below, so the
  // jointed Worley cells never rule a whole wall (the pass-09 hex-quilt read).
  w[ 2 ] = ( steep * 1.75 * ( 1.0 - 0.55 * cliff ) + cliff * 0.45 + high * 1.10 + bio.g * 0.45 + ridge * 0.22 )
         * ( 1.0 + 0.85 * mvn - 0.40 * mvp );
  // gravel: scree below cliffs, alpine flats, road verges, stream bed
  w[ 3 ] = 0.05 + bio.g * 0.50 + steep * 0.32 + high * 0.45 + corridor * 0.80 + mvn * 0.45
         + wash * 0.70 + talus * 1.35;
  // sand: dry washes, low flats, alluvium the water dropped
  w[ 4 ] = low * ( 0.22 + 1.40 * bio.a ) * ( 1.0 - steep ) + bio.r * bio.a * 0.40 * ( 1.0 - steep ) * ( 1.0 - high )
         + wash * 1.20;
  // cliff: stratified bedded rock on cliff-grade faces, patch-blended with the
  // jointed rock family by the 42 m field so the two interleave in 20-60 m
  // masses instead of either texture tiling an entire cutting.
  w[ 5 ] = ( cliff * 2.1 + steep * 0.30 * smoothstep( 0.30, 0.70, midV ) )
         * ( 0.55 + 0.90 * midV );

  // ── AUTHORED GROUND OVERRIDES THE BIOME CASCADE ─────────────────────────
  //
  // The venue layer paints a surface class into a CPU overlay so the physics
  // knows a gravel trap from a hillside. This is the same byte reaching the
  // shader, so the eye knows too. The player, on the F1 layouts: "we need
  // better textures for the terrains besides the road" -- a graded run-off that
  // still shades as dry alpine scrub is a road with a wide verge.
  //
  //   1 SEALED  asphalt run-off. Rock, dark and desaturated by gSurfTint.
  //   2 GRAVEL  an FIA pea-gravel trap. Gravel plus sand, kept bright and warm
  //             so it separates from the tarmac at a glance -- that contrast is
  //             the whole point of a trap.
  //   3 MOWN    grass, forced, whatever the altitude and biome think.
  //
  // The cell is 1.95 m, so the boundary is soft. It is dithered against the
  // same value noise the rest of this shader uses rather than being stepped,
  // which reads as the ragged edge a real trap has where cars have dragged
  // gravel onto the seal -- better than the geometrically exact line a mesh
  // would give.
  float vSurf = texture( tTerrainSurf, duv ).r * 255.0;
  float anyP = 0.0;
  if ( vSurf > 0.5 ) {
    float edge = ( tVal_( wp.xz * 0.55 ) - 0.5 ) * 0.55;
    // Code 4 = CONCRETE QUAY (harbour venue only — nothing paints 4 on any
    // incumbent circuit, so quay is 0 there and the ( 1.0 - quay ) factors
    // below are exact x1.0: the shipped codes shade bit-for-bit as they did).
    // Pale, slightly warm cast concrete: mostly the rock family with a gravel
    // dusting, brighter than sealed run-off — a quay deck is poured and
    // weathered by salt, not laid black.
    float quay = smoothstep( 3.55, 4.45, vSurf + edge );
    float sealed_ = smoothstep( 0.55, 1.45, vSurf + edge ) * ( 1.0 - quay );
    float trap = smoothstep( 1.55, 2.45, vSurf + edge ) * ( 1.0 - smoothstep( 2.55, 3.45, vSurf + edge ) );
    float mown = smoothstep( 2.55, 3.45, vSurf + edge ) * ( 1.0 - quay );
    float any = max( max( sealed_, quay ), max( trap, mown ) );
    anyP = any;
    float g0 = w[ 0 ], g3 = w[ 3 ], g4 = w[ 4 ], g2 = w[ 2 ];
    w[ 0 ] = mix( g0, mown * 1.0 + trap * 0.04, any );
    w[ 1 ] = mix( w[ 1 ], 0.0, any );
    w[ 2 ] = mix( g2, sealed_ * 1.0 + quay * 0.88, any );
    w[ 3 ] = mix( g3, trap * 0.72 + sealed_ * 0.10 + quay * 0.28, any );
    w[ 4 ] = mix( g4, trap * 0.48 + quay * 0.08, any );
    w[ 5 ] = mix( w[ 5 ], 0.0, any );
    gSurfTint = mix( vec3( 1.0 ),
      sealed_ * vec3( 0.44, 0.445, 0.455 )
      + trap * vec3( 1.16, 1.06, 0.86 )
      + mown * vec3( 0.86, 0.96, 0.80 )
      + quay * vec3( 0.84, 0.83, 0.80 ), any );
    gSurfRough = mix( 0.0, sealed_ * -0.14 + trap * 0.12 + quay * -0.04, any );
  }

  // ── street-venue pavement apron ─────────────────────────────────────────
  // uTerrainVenue.w is 0 on every incumbent circuit, so this block is
  // statically dead there (coherent uniform branch, weights untouched). On
  // the harbour street venue the graded corridor bench between the tarmac
  // and the parcels is CITY ground — the review read it as "bare dirt dunes
  // between road and buildings". Re-key it to the same poured-concrete
  // family as the painted quay (code 4), driven by the corridor mask the
  // grading already writes, so pavement follows exactly the band the road
  // flattened — and stops exactly where the tunnel skips the mask, so no
  // pavement is painted over the bore's natural ground. Painted codes
  // (sealed run-off, traps) keep priority via ( 1 − anyP ).
  float pave = 0.0;
  if ( uTerrainVenue.w > 0.5 ) {
    pave = smoothstep( 0.10, 0.50, corridor ) * ( 1.0 - anyP );
    if ( pave > 0.004 ) {
      w[ 0 ] *= 1.0 - pave;
      w[ 1 ] *= 1.0 - pave;
      w[ 2 ] = mix( w[ 2 ], 0.88, pave );
      w[ 3 ] = mix( w[ 3 ], 0.26, pave );
      w[ 4 ] = mix( w[ 4 ], 0.06, pave );
      w[ 5 ] *= 1.0 - pave;
      // Pale warm poured concrete with ~7 m wear break-up so the apron is
      // never one slab tone; a shade under the quay deck (traffic film).
      float wear = 0.90 + 0.20 * tVal_( wp.xz * 0.145 );
      gSurfTint = mix( gSurfTint, vec3( 0.80, 0.79, 0.76 ) * wear, pave );
      gSurfRough = mix( gSurfRough, -0.02, pave );
    }
  }

  float wsum = 1e-4;
  for ( int i = 0; i < ${TERRAIN_LAYERS}; i++ ) { w[ i ] = max( w[ i ], 0.0 ); wsum += w[ i ]; }
  for ( int i = 0; i < ${TERRAIN_LAYERS}; i++ ) w[ i ] /= wsum;

  // ── triplanar engagement ────────────────────────────────────────────────
  // This ramp is the striping bug. It used to start at 39° and only reach half
  // strength past 60°, so every hillside in the game was textured with a plain
  // world-XZ planar projection stretched by 1/cos(theta) along its fall line.
  // A projected square tiling grid on a tilted plane is a family of parallel
  // lines converging below the horizon — which is exactly the "corduroy running
  // down-slope at constant spacing" the review measured in the hero shot.
  // 26° → 53° gets real triplanar onto the faces that actually stripe while
  // leaving the plains (< 15°) on the cheap single-tap path. The ramp is a
  // uniform because it is also the material's main performance knob: every
  // pixel above its toe pays three array taps per active layer instead of one.
  float sideW = smoothstep( uTerrainTri.x, uTerrainTri.y, slope ) * uTerrainFeat.x;
  float ax = abs( geoN.x ), az = abs( geoN.z );
  float axisW = ax / max( ax + az, 1e-4 );

  // ── anti-tiling domain warp ─────────────────────────────────────────────
  // Triplanar fixes the *stretch*; it does not fix the fact that a 2–6 m tile
  // repeating on a plane is a perfectly ruled grid. A slow, smooth displacement
  // of the sampling position bends that grid so it meanders instead of ruling,
  // and it costs two value-noise evaluations and no bandwidth. ~59 m period,
  // so it never reads as its own feature.
  float wA = tVal_( wp.xz * uTerrainAnti.y );
  float wB = tVal_( wp.zx * uTerrainAnti.y + 21.7 );
  vec3 wps = wp + vec3( wA - 0.5, ( wA - wB ) * 0.5, wB - 0.5 ) * uTerrainAnti.x;

  // ── height blend ────────────────────────────────────────────────────────
  // hh = weight + heightProxy * scale. The weight dominates the decision; the
  // proxy only arbitrates where weights are close, which is exactly where an
  // interlocking border should appear.
  //
  // The proxy gain now falls off with distance. It is a per-texel value out of
  // a tiling texture, so at 300 m it is a tile-periodic signal driving a near
  // argmax — every repeat flips the whole layer and the tiling prints as hard
  // banding. Near the camera it is what makes the borders interlock, so keep it
  // there and let it relax into a plain weighted blend in the distance.
  // ── far material resolve ────────────────────────────────────────────────
  // Beyond ~150 m a 2.5-11 m texture repeat is nothing but artefact: the
  // anisotropic footprint keeps one axis sharp, so every tile lattice prints
  // as ruled parallel lines down grazing ground (pass-09's "notebook furrows"
  // over the valley floor and "railroad ties" up the embankments), and the
  // tile-periodic height proxy flips the argmax in tile-sized blocks. So all
  // per-texel signal cross-fades to the layer's mean by ~430 m, and once fully
  // faded the array fetches are skipped outright — the macro/mid/biome fields,
  // the parcel system and the far patchwork below carry structure out there.
  // (Any undefined-derivative mip weirdness at the branch edge is invisible:
  // at farK > 0.995 the fetched term contributes < 0.5 %.)
  // The band is a venue uniform now. On the harbour street venue it is
  // (70, 200): the pass-04 materials blocker was the hillside tile lattice
  // reading as "woven burlap" at 50-200 m, and the single most effective kill
  // for a lattice is to stop fetching it where it can only alias — the
  // garrigue macro fields (k38/k57), the scrub-clump masses and the far
  // patchwork carry that band instead. Incumbents keep (150, 430) exactly.
  float farK = smoothstep( uTerrainFarFade.x, uTerrainFarFade.y, vTDist );
  bool tFarOnly = farK > 0.995;
  float proxyK = mix( uTerrainAnti.z, uTerrainAnti.w, smoothstep( 30.0, 200.0, vTDist ) );
  vec4 alb[ ${TERRAIN_LAYERS} ];
  float hh[ ${TERRAIN_LAYERS} ];
  float top = -1e9;
  // 3.4 %, up from 2 %. This is what pays for bringing the triplanar toe in
  // from 26 deg to 21 deg below: on typical mixed ground it drops one whole
  // layer from the fetch loop (a layer at 3 % weight loses the argmax by a
  // margin of ~0.5 against a 60 % layer, so it was contributing nothing but
  // bandwidth), and a dropped layer is worth two to six array taps.
  for ( int i = 0; i < ${TERRAIN_LAYERS}; i++ ) {
    if ( w[ i ] > 0.034 && !tFarOnly ) {
      alb[ i ] = tAlb_( i, uLayerTile[ i ], wps, sideW, axisW );
      // A per-layer field at ~3.4 m, incommensurate with every layer tile, so
      // the argmax boundary itself is not locked to the tiling lattice.
      // The 3.4 m jitter is tile-scale, so past ~120 m it is exactly the
      // signal a grazing footprint smears into streaks; fade it out with the
      // same ramp as the proxy gain and let the 42/80 m fields carry the far
      // field instead.
      hh[ i ] = w[ i ] + alb[ i ].a * proxyK
              + ( tVal_( wp.xz * 0.29 + float( i ) * 17.3 ) - 0.5 ) * 0.11
                * ( 1.0 - smoothstep( 60.0, 200.0, vTDist ) );
    } else if ( w[ i ] > 0.034 ) {
      alb[ i ] = vec4( uTerrainLayerMean[ i ].rgb, 0.5 );
      hh[ i ] = w[ i ];
    } else {
      alb[ i ] = vec4( 0.0 );
      hh[ i ] = -1e9;
    }
    top = max( top, hh[ i ] );
  }
  top -= uTerrainDetail.w;

  float b[ ${TERRAIN_LAYERS} ];
  float bsum = 1e-5;
  vec3 col = vec3( 0.0 );
  for ( int i = 0; i < ${TERRAIN_LAYERS}; i++ ) {
    b[ i ] = max( hh[ i ] - top, 0.0 );
    bsum += b[ i ];
    col += alb[ i ].rgb * b[ i ];
  }
  col /= bsum;

  vec3 nDet = vec3( 0.0 );
  float rough = 0.0, ao = 0.0;
  for ( int i = 0; i < ${TERRAIN_LAYERS}; i++ ) {
    if ( b[ i ] > 0.034 ) {
      if ( !tFarOnly ) {
        vec3 wn;
        vec2 ra = tNrm_( i, uLayerTile[ i ], wps, sideW, axisW, geoN, wn );
        nDet += wn * b[ i ];
        rough += ra.x * b[ i ];
        ao += ra.y * b[ i ];
      } else {
        nDet += geoN * b[ i ];
        rough += uTerrainLayerMean[ i ].w * b[ i ];
        ao += b[ i ];
      }
    }
  }
  nDet = normalize( nDet / bsum );
  rough /= bsum;
  ao /= bsum;

  // Partial far fade: pull the fetched signal toward the same means the
  // tFarOnly branch resolves to, so the 150-430 m band degrades continuously
  // into it and no seam exists where the fetches stop.
  if ( farK > 0.001 ) {
    vec3 mcol = vec3( 0.0 );
    float mrough = 0.0;
    for ( int i = 0; i < ${TERRAIN_LAYERS}; i++ ) {
      mcol += uTerrainLayerMean[ i ].rgb * b[ i ];
      mrough += uTerrainLayerMean[ i ].w * b[ i ];
    }
    col = mix( col, mcol / bsum, farK );
    rough = mix( rough, mrough / bsum, farK );
    ao = mix( ao, 1.0, farK );
    nDet = normalize( mix( nDet, geoN, farK ) );
  }

  // ── detail pass: high-frequency grain that only lives near the camera ────
  // Triplanar here too, and on exactly the same sideW as the base layers —
  // not a later ramp. The neutral value of a triplanar-composed normal is the
  // geometric normal only when the plane weights match the ones the geometry
  // was blended with; feeding a different ramp biases the whole surface normal
  // towards world-up on steep faces.
  float dFade = ( 1.0 - smoothstep( uTerrainFeat.z, uTerrainFeat.w, vTDist ) ) * uTerrainFeat.y;
  vec2 detailGrad = vec2( 0.0 );
  vec3 nDetW = geoN;
  if ( dFade > 0.01 ) {
    vec3 dnw;
    vec2 dra = tNrm_( ${DETAIL_LAYER}, uTerrainDetail.x, wps, sideW, axisW, geoN, dnw );
    detailGrad = -dnw.xz / max( dnw.y, 0.15 ) * ( uTerrainDetail.y * dFade );
    nDetW = normalize( mix( geoN, dnw, dFade ) );
    rough = mix( rough, clamp( rough * 0.78 + dra.x * 0.34, 0.0, 1.0 ), dFade * 0.7 );
    vec4 da = tAlb_( ${DETAIL_LAYER}, uTerrainDetail.x, wps, sideW, axisW );
    float grain = dot( da.rgb, vec3( 0.3333 ) );
    // Chroma as well as value. This used to modulate luminance only, so the near
    // ground came out as one hue at one saturation with a brightness wobble on
    // top — "a smeared brown wash; you cannot tell whether you are looking at
    // soil, dead grass, gravel or concrete". Dividing the detail albedo by its
    // own luminance leaves a pure chromatic ratio, which pushes individual
    // pebbles cool and the clay between them warm at no extra fetch.
    vec3 chroma = da.rgb / max( grain, 0.02 );
    col *= mix( vec3( 1.0 ), ( 0.74 + grain * 0.60 ) * mix( vec3( 1.0 ), chroma, 0.45 ),
                dFade * uTerrainDetail.z );
  }

  // ── close detail octave: sub-metre grain, gone by ~45 m ──────────────────
  // The 1.7 m octave above still mushes out at bonnet height. This is the layer
  // that keeps ground under a 40 cm cockpit camera from being flat plastic.
  //
  // THIS OCTAVE WAS THE TERRAIN'S SHARE OF THE "CORDUROY ON EVERY SLOPE" BUG,
  // and it is a separate fault from the shared noise hash. It used to sample a
  // SINGLE top-down plane — wps.zx * inv2 — on the argument that "at a 0.75 m
  // tile the stretch on a 50° face is sub-centimetre and nothing can resolve
  // it". That argument is wrong twice over:
  //
  //  · the stretch is a RATIO, not an absolute. A top-down projection stretches
  //    the tile by 1/cos(theta) along the fall line: 1.07x at 21°, 1.31x at 40°,
  //    2.00x at 60°. So the 0.75 m repeat lattice becomes a 0.8–1.5 m ruled
  //    family of lines running across the fall line, smeared along it — which is
  //    the literal definition of corduroy, and a slope is exactly the surface a
  //    chase camera views at a grazing angle.
  //
  //    Measured: structure-tensor coherence of this octave's albedo grain over a
  //    9 m patch of the slope SURFACE, averaged over 12 plan azimuths so it is
  //    not one lucky patch. The tell is the SLOPE DEPENDENCE, which is the
  //    signature of a projection fault rather than of texture content:
  //
  //                        21°     30°     40°     50°     60°
  //      single top-down  0.108   0.111   0.124   0.171   0.274   <- rises 2.5x
  //      triplanar        0.127   0.120   0.079   0.118   0.126   <- flat
  //
  //    i.e. -37 % at 40°, -31 % at 50°, -54 % at 60°, and the monotonic climb
  //    with gradient is gone. Below ~25° sideW is ~0, so the two paths are the
  //    same single tap and the small difference there is estimator noise (about
  //    +-18 % patch to patch) rather than a change in behaviour;
  //  · the anti-tiling domain warp below does not rescue it. The warp is 2.0 m
  //    of displacement at a ~59 m period, so its *local* distortion — the
  //    gradient, which is what bends a lattice rather than merely translating it
  //    — measures 0.016, i.e. 1.6 % of a tile. A slowly-varying warp slides the
  //    grid; it does not break it. (Adding a fine warp octave was measured too:
  //    0.076 vs 0.079 coherence at 40°, i.e. nothing for real ALU, so it is not
  //    here.)
  //
  // The second, quieter fault: the old code sampled at wps.zx (u along +z,
  // v along +x) and then rebuilt the tangent frame with tnTop_, which assumes
  // u along +x and v along +z. The perturbation therefore came out REFLECTED
  // about the x = z line — a diagonal bias by construction — and it beat against
  // the un-reflected 1.7 m octave. Decorrelating the two octaves with a world
  // offset instead keeps the frame honest and costs nothing.
  //
  // Cost: on flat ground and beyond the fade this is still one tap per map,
  // exactly as before, because tAlb_/tNrm_ short-circuit at sideW <= 0.02.
  // Only sloped ground inside the ~46 m fade pays the two extra taps per map,
  // which is precisely the ground that carried the artifact.
  float nFade = ( 1.0 - smoothstep( uTerrainDetail2.x, uTerrainDetail2.y, vTDist ) ) * uTerrainFeat.y;
  if ( nFade > 0.01 ) {
    vec3 wpc = wps + vec3( 27.31, 6.53, 11.07 );
    vec3 dnw2;
    vec2 dra2 = tNrm_( ${DETAIL_LAYER}, uTerrainDetail2.z, wpc, sideW, axisW, geoN, dnw2 );
    // Now that this octave is triplanar, dnw2.y collapses towards zero on a steep
    // face (the side projections' "up" is not world up), so the surface-gradient
    // form below saturates against its own max() clamp and turns into a large,
    // nearly-CONSTANT vector pointing down the fall line. Measured: fed in
    // unweighted, that took the perturbation's directional coherence to 0.997
    // aligned with the fall line at 50-60deg — i.e. it manufactures exactly the
    // corduroy this change exists to remove. So the gradient path takes this
    // octave only in proportion to how top-down the projection actually is. On
    // steeper ground the octave keeps its albedo and roughness (correctly
    // projected now) and simply stops perturbing the normal, which is what the
    // old code effectively did there anyway via the 0.90 * sideW damping.
    detailGrad += -dnw2.xz / max( dnw2.y, 0.15 )
                * ( uTerrainDetail2.w * nFade * ( 1.0 - sideW ) );
    rough = mix( rough, clamp( rough * 0.86 + dra2.x * 0.26, 0.0, 1.0 ), nFade * 0.45 );
    // Grain in albedo as well as in the normal. Under a bonnet-height camera a
    // pure normal perturbation still reads as smooth plastic once the sun is
    // anywhere near overhead; the value break-up is what sells sub-metre scale.
    vec4 da2 = tAlb_( ${DETAIL_LAYER}, uTerrainDetail2.z, wpc, sideW, axisW );
    float g2 = dot( da2.rgb, vec3( 0.3333 ) );
    col *= mix( vec3( 1.0 ), ( 0.80 + g2 * 0.46 ) * mix( vec3( 1.0 ), da2.rgb / max( g2, 0.02 ), 0.35 ),
                nFade * 0.75 );
  }

  // ── sedimentary banding on cliff faces ──────────────────────────────────
  // Same bedding coordinate the heightfield benches use, so the tonal bands read
  // as the same rock the silhouette is made of rather than a stripe overlay.
  float bedTilt = 0.0;
  if ( cliff > 0.02 ) {
    // Warp octaves chosen to mirror Terrain.strata: a very-low-frequency term
    // plus a ~130 m one, so beds tilt and re-space from spur to spur instead of
    // ruling one level contour set across a whole hillside.
    float bc = alt * 0.045 + bio.b * 1.7 + macroV * 0.55;
    // Non-periodic beds, matching the heightfield's own change. sin(2*pi*bc)
    // plus its harmonic put a tonal riser every 22 m of altitude at a perfectly
    // CONSTANT spacing, and constant spacing is the single property that makes
    // a bed field read as a quantised contour ramp instead of as stratigraphy —
    // three reviewers independently called it a topographic map, rice-paddy
    // terracing, and a quantised elevation colour ramp. A 1-D noise walk along
    // the bedding coordinate gives an irregular sequence for the same cost.
    float bed = tBed_( bc );
    float bandK = bed * cliff * uTerrainVar.y;
    // Slightly warm-biased banding: light beds run toward sandstone, dark beds
    // toward grey — part of the one-region colour identity for rocky ground.
    col *= vec3( 1.0 + bandK * 0.34, 1.0 + bandK * 0.28, 1.0 + bandK * 0.20 );
    rough = clamp( rough * ( 1.0 - bandK * 0.20 ), 0.0, 1.0 );
    // The pass-09 noon shot found the walls "flat albedo top to bottom": bands
    // tinted but never shaded. Tilt the normal by the analytic bed gradient so
    // each bed's riser/bench catches or loses the sun — this is what makes a
    // noon frame reveal stratified form instead of a stripe overlay. Faded out
    // past ~750 m where the beds go sub-pixel and would only shimmer.
    float bedNearK = 1.0 - smoothstep( 250.0, 750.0, vTDist );
    if ( bedNearK > 0.01 ) {
      float bgrad = ( tBed_( bc + 0.09 ) - tBed_( bc - 0.09 ) ) * ( 1.0 / 0.18 );
      bedTilt = clamp( bgrad, -2.5, 2.5 ) * 0.085 * cliff * uTerrainVar.y * bedNearK;
    }
  }
  // Regional identity: rocky ground across the whole map leans warm sandstone
  // rather than alpine blue-grey, so the canyon reads as the same country as
  // the golden farmland instead of a different biome per corner of the lap.
  col *= mix( vec3( 1.0 ), vec3( 1.06, 1.00, 0.91 ), clamp( steep + cliff, 0.0, 1.0 ) * 0.7 );

  // ── large-scale colour variation so 3 m tiles never read as tiling ───────
  // Also the only thing keeping a 2 km ridge from being the same paint as the
  // foreground: the 80 m and 20 m fields are gone or sub-pixel out there, so
  // all far-field hue and value break-up has to come from the 190 m (bio.b) and
  // 1.4 km (bio.r) biome channels, which survive mipping. They were doing ±12 %;
  // that is under the threshold where a hillside stops reading as one flat wash.
  vec3 dry = vec3( 1.15, 1.01, 0.82 );
  vec3 lush = vec3( 0.85, 1.02, 0.93 );
  col *= mix( dry, lush, bio.b ) * ( 0.80 + 0.42 * bio.b );
  // Regional cast, narrowed for pass 10: the old +-10 % warm/cool swing on a
  // 1.4 km field made one lap read as four different climates (golden farmland
  // / alpine trench / desert plateau in successive shots). The band now stays
  // inside one warm-dry identity; local variation lives in the 20-190 m fields.
  col *= mix( vec3( 0.96, 0.98, 1.00 ), vec3( 1.09, 1.01, 0.90 ), bio.r );
  col *= 1.0 - 0.13 * ridge; // crests bleach, hollows stay darker
  col *= 0.92 + 0.16 * bio.g;
  // The 80/42/20 m fields again, this time as value: mvn is bare, scoured
  // ground and mvp is where soil and litter collect. The 42 m band also gets a
  // dedicated hue swing, because a pure value change survives tone mapping far
  // less well than a hue change and the mid distance needs to hold its own.
  col *= 1.0 + 0.26 * mvp - 0.30 * mvn;
  col *= mix( vec3( 0.94, 0.97, 1.03 ), vec3( 1.09, 1.01, 0.90 ), midV ) *
         mix( 1.0, 0.90 + 0.22 * midV, uTerrainMid.z );
  // Ground that water crosses is damp long after the water has gone.
  col *= 1.0 - 0.30 * wash;
  rough = mix( rough, rough * 0.74, wash );

  // ── farmland parcels ────────────────────────────────────────────────────
  // The pass-09 world review: "all agricultural land is one corduroy noise
  // texture with zero parcel boundaries, hedgerows, or hue changes". Flat,
  // low, un-corridored ground gets a warped ~150 m parcel lattice: per-parcel
  // crop hue and value, per-parcel row direction AND spacing (authored rows in
  // place of the accidental tile-lattice corduroy the far fade removed), and
  // darker hedgerow bands on the boundaries. Pure ALU — two value-noise taps,
  // two hashes and a sine — and fully gated off on slopes, cuttings and rock.
  float farmable = ( 1.0 - smoothstep( 0.06, 0.16, tanS ) )
                 * ( 1.0 - smoothstep( 40.0, 85.0, alt ) )
                 * ( 1.0 - corridor ) * ( 1.0 - wash )
                 * ( 1.0 - smoothstep( 0.45, 0.75, bio.g ) )
                 // Venue gate: 1.0 (exact) on every incumbent circuit; 0 on
                 // the harbour venue, whose flat low ground is a coastal city
                 // shelf and a seabed — crop parcels across either would be
                 // the alpine-farmland cue this venue must not show.
                 * uTerrainVenue.x;
  if ( farmable > 0.02 ) {
    vec2 pw = wp.xz + ( vec2( tVal_( wp.xz * 0.011 ), tVal_( wp.zx * 0.011 + 7.7 ) ) - 0.5 ) * 90.0;
    // 10 deg lattice rotation so parcel edges never align with the world axes.
    vec2 pc = vec2( pw.x * 0.9848 - pw.y * 0.1736, pw.x * 0.1736 + pw.y * 0.9848 ) * ( 1.0 / 150.0 );
    vec2 pid = floor( pc );
    vec2 pf = pc - pid;
    float ph = tHash_( pid );
    float ph2 = tHash_( pid + 41.7 );
    // Not every parcel is worked; some stay meadow so the floor is not a grid.
    float cropAmt = smoothstep( 0.16, 0.30, ph ) * farmable;
    // Crop palette: gold stubble / green ley / straw / ploughed brown.
    vec3 crop = mix( vec3( 1.12, 1.03, 0.74 ), vec3( 0.82, 1.00, 0.74 ), ph2 );
    crop = mix( crop, vec3( 1.04, 0.90, 0.74 ), smoothstep( 0.78, 0.95, ph ) );
    col *= mix( vec3( 1.0 ), crop * ( 0.93 + 0.14 * ph2 ), cropAmt * 0.75 );
    // Rows: per-parcel azimuth and 2.6-4.4 m spacing, faded before they alias.
    float pra = ph * 6.2832;
    float rsp = 2.6 + ph2 * 1.8;
    float rows = sin( dot( wp.xz, vec2( cos( pra ), sin( pra ) ) ) * ( 6.2832 / rsp ) );
    col *= 1.0 + rows * 0.09 * cropAmt * ( 1.0 - smoothstep( 160.0, 420.0, vTDist ) );
    // Hedgerow boundaries: ~3 m dark green-brown bands along parcel edges.
    vec2 eb = min( pf, 1.0 - pf );
    float hedge = ( 1.0 - smoothstep( 1.4, 4.2, min( eb.x, eb.y ) * 150.0 ) )
                * farmable * ( 1.0 - smoothstep( 900.0, 1600.0, vTDist ) );
    col *= mix( vec3( 1.0 ), vec3( 0.52, 0.62, 0.44 ), hedge * 0.85 );
    rough = mix( rough, min( rough + 0.10, 1.0 ), hedge );
  }

  // ── swash band (coastal venues only) ────────────────────────────────────
  // uTerrainVenue.y is −1000 on every incumbent circuit, so this branch is
  // statically dead there at runtime. On the harbour venue: ground within the
  // swash band above sea level is permanently wet — darker, glossier, and it
  // is what draws the shoreline as a line the eye can follow from any height.
  // Ground BELOW sea level is under the opaque water mesh and never seen.
  float swashK = 0.0;
  if ( uTerrainVenue.y > -900.0 ) {
    swashK = 1.0 - smoothstep( uTerrainVenue.y + 0.10,
                               uTerrainVenue.y + uTerrainVenue.z, alt );
    swashK *= 1.0 - smoothstep( 0.35, 0.75, tanS ); // cliffs shed, sand holds
    col *= 1.0 - 0.34 * swashK;
    rough = mix( rough, rough * 0.45, swashK );
  }

  // ── street-venue ground regrade: dry Mediterranean garrigue ─────────────
  // Dead on every incumbent (uTerrainVenue.w == 0). The review's most
  // repeated terrain blocker: the hillsides read as "sequined snow" /
  // "gravel dunes" — a pale, high-frequency scree albedo with live specular
  // glints, under a city that promises the Riviera. Three moves, all here:
  //  1. ALBEDO toward garrigue: olive-khaki dry scrub, warm sienna soil,
  //     grey limestone on slope-grade ground. The texture pass keeps its
  //     value structure (glum) so grain survives; only the chroma and the
  //     overall level are re-keyed.
  //  2. 30–60 m MACRO BREAK-UP (k38 / k57 fields, the 45°-rotated frame kept
  //     off the other lattices) biasing both the grass↔soil decision and the
  //     final value, so no dune-carpet read at the mid distance.
  //  3. SPECULAR KILL: gTSpecK → ~0.05, which zeroes the F0 AND the F90
  //     grazing lobe of both the sun and the IBL term (see the declaration).
  //     Round 2 tried a roughness floor alone and the pass-02 frames proved
  //     it insufficient — grazing fresnel to the sky washed every hillside
  //     blue-white and bloomed glints through the floor. The roughness floor
  //     stays (it shapes what little specular remains and the diffuse
  //     retro-look), and is RE-APPLIED after the wetness block below, which
  //     used to run later and multiply it away (rough × 0.60 at full soak —
  //     the rain frame's "crumpled foil" hillsides). The swash band and rain
  //     puddles keep their gloss; that gloss is water, not ground.
  // The beach strip above the swash band keeps its sand identity (beachK),
  // and painted/paved ground keeps its concrete (urb).
  if ( uTerrainVenue.w > 0.5 ) {
    float beachK = smoothstep( uTerrainVenue.y + 2.2, uTerrainVenue.y + 7.5, alt );
    float urb = ( 1.0 - max( anyP, pave ) ) * beachK;
    float k38 = tFbm3_( wp.xz * ( 1.0 / 38.0 ) + 57.2 );
    float k57 = tVal_( vec2( wp.x + wp.z, wp.x - wp.z ) * ( 1.0 / 80.6 ) + 13.4 );
    float rockM = clamp( steep * 0.85 + cliff, 0.0, 1.0 );
    vec3 grassC = mix( vec3( 0.155, 0.150, 0.070 ), vec3( 0.225, 0.190, 0.085 ), k57 );
    vec3 soilC  = mix( vec3( 0.205, 0.120, 0.058 ), vec3( 0.165, 0.105, 0.052 ), k38 );
    // Grass↔soil threshold 0.30→0.36 and the k-field value lift 0.30/0.20 →
    // 0.24/0.16: the 07 h review read the inland plain as "savanna purple-
    // brown cracked mud" — half of that is the dawn aerial (Environment's
    // dial), but the albedo half was the bare-soil share and the pale
    // patch lift letting the cracked-mud value lattice dominate the mid
    // distance. More olive scrub, less pale patchwork; same fields, same
    // cost, still dead on incumbents (inside the venue.w gate).
    vec3 garC   = mix( grassC, soilC, smoothstep( 0.36, 0.80, k38 * 0.72 + mvn * 0.50 ) );
    garC = mix( garC, mix( vec3( 0.295, 0.285, 0.255 ), vec3( 0.360, 0.340, 0.300 ), midV ), rockM );
    float glum = dot( col, vec3( 0.299, 0.587, 0.114 ) );
    // Steep cut faces: compress the fetched value structure before it drives
    // the re-key. At full contrast the rock family's Worley jointing prints
    // as crocodile-leather cells — the 12-station probe showed the shaded
    // cutting above the quay as exactly that, and it is the last place the
    // pass-04 "burlap/leather" read survived. 0.45x value spread keeps the
    // stone grain legible while the cells stop ruling the face.
    glum = mix( glum, 0.5 + ( glum - 0.5 ) * 0.45, rockM );
    col = mix( col, garC * ( 0.45 + 1.15 * glum ), urb * 0.82 );
    col *= 1.0 + ( ( k38 - 0.5 ) * 0.24 + ( k57 - 0.5 ) * 0.16 ) * urb;
    // Maquis clump masses: ~6.5 m bushes gathered into ~17 m thickets,
    // darker and greener than the soil between them. Two jobs: (1) the
    // "layered scrubland" read the venue promises — discrete vegetation
    // masses, not a continuous fabric; (2) macro-scale break-up printed OVER
    // whatever tile signal survives below the far fade, at scales and an
    // effective orientation the tile lattice does not own, so no woven
    // lattice reads at 50-200 m. Pure ALU; suppressed on rock faces and
    // faded before the 6.5 m cells go sub-pixel.
    float clA = tVal_( wp.xz * ( 1.0 / 6.5 ) + 23.7 );
    float clB = tVal_( wp.zx * ( 1.0 / 17.0 ) + 3.9 );
    float clump = smoothstep( 0.54, 0.78, clA * 0.60 + clB * 0.55 )
                * ( 1.0 - rockM ) * urb
                * ( 1.0 - smoothstep( 500.0, 1100.0, vTDist ) );
    col = mix( col, col * vec3( 0.56, 0.70, 0.46 ), clump * 0.72 );
    rough = min( rough + 0.06 * clump, 1.0 );
    rough = max( rough, 0.85 * ( 1.0 - swashK ) );
    gTSpecK = mix( 0.05, 1.0, max( swashK, anyP * 0.30 ) );
  }

  // ── far patchwork: ground structure beyond the texture fade ─────────────
  // The pass-09 review measured distant hills as "a single flat blue-purple
  // value... a painted backdrop 200 m away rather than terrain 5 km away". The
  // biome texture mips toward its mean out there, so the far field gets ALU
  // patchwork instead: ~620 m forest/dry-grass masses with ~170 m break-up,
  // suppressed on rock faces. Engages only with farK, so near ground never
  // pays for it and never changes.
  if ( farK > 0.01 ) {
    float fv1 = tFbm3_( wp.xz * ( 1.0 / 620.0 ) + 3.1 );
    float fv2 = tVal_( wp.xz * ( 1.0 / 170.0 ) + 9.2 );
    vec3 fvT = mix( vec3( 0.74, 0.80, 0.70 ), vec3( 1.12, 1.05, 0.90 ), fv1 );
    fvT = mix( fvT, vec3( 0.98 ), smoothstep( 0.45, 0.90, steep ) );
    col *= mix( vec3( 1.0 ), fvT * ( 0.90 + 0.20 * fv2 ), farK * 0.9 );
  }

  // ── normal composition ──────────────────────────────────────────────────
  // Flat ground: add detail *gradients* to the terrain gradient. For a
  // heightfield this is the mathematically correct composition (Mikkelsen's
  // surface-gradient framework) and avoids the double-normalise mush you get
  // from naive normal lerping.
  // Damped by sideW: once the normals are mostly side-projected, nDet.y goes to
  // zero and the gradient form blows up against its clamp. The steep branch
  // below carries the detail on that ground, so let this one fade out cleanly
  // instead of contributing a clamped, nearly-random gradient.
  vec2 dg = ( -nDet.xz / max( nDet.y, 0.10 ) + detailGrad ) * ( 1.0 - 0.90 * sideW );
  vec3 nFlat = normalize( vec3( -( grad.x + dg.x ), 1.0, -( grad.y + dg.y ) ) );
  // Cliffs: gradients blow up, so perturb perpendicular to the geometric normal.
  // The detail octaves have to come along on this path too — they used to be
  // folded into the gradient term only, which the steep branch discards, so every
  // rock face in the game lost its detail normal exactly where it mattered most.
  // NOT extended to the sub-metre octave, deliberately, and this was measured
  // rather than assumed. Adding it here would be new detail on steep ground (the
  // old top-down octave was damped to nothing there), and on a 60 deg face it
  // raised the mean normal deflection from 0.605 to 0.676 and the directional
  // coherence of the composed normal from 0.261 to 0.396 — i.e. it bought
  // sub-metre grain by making cliff normals MORE directional, which is the wrong
  // trade in the pass whose whole purpose is removing directionality. Cliff
  // normals are already carried by two octaves. On steep ground the close octave
  // now contributes its (correctly projected) albedo and roughness only, which is
  // where the visible hatch actually lived, since the albedo term is not damped
  // by sideW at all.
  vec3 perp = ( nDet - geoN * dot( geoN, nDet ) )
            + ( nDetW - geoN * dot( geoN, nDetW ) ) * 0.70;
  // Street venue: flatten the texture-normal relief on rock-grade faces.
  // The glum compression above proved the "crocodile leather" cells on the
  // quay cutting are carried by the NORMAL (ambient shading of the Worley
  // jointing) and by AO, not by albedo — in shadow at 17.6 h the cells still
  // ruled the face at full contrast. Limestone road cuttings are blasted
  // and rain-washed smooth; 0.4x relief keeps the stone alive without the
  // reptile-skin read. Exact ×1.0 on every incumbent (uniform branch).
  if ( uTerrainVenue.w > 0.5 ) {
    float vRock = clamp( steep * 0.85 + cliff, 0.0, 1.0 );
    perp *= mix( 1.0, 0.35, vRock );
    ao = mix( ao, 1.0, vRock * 0.55 );
  }
  vec3 nSteep = normalize( geoN + perp * 0.90 );
  vec3 N = normalize( mix( nFlat, nSteep, sideW ) );
  // Strata bed relief: tilt about the horizontal so each bed's riser and bench
  // trade light — the shading half of the geometry benches Terrain.strata cuts.
  if ( abs( bedTilt ) > 1e-4 ) N = normalize( N + vec3( 0.0, bedTilt, 0.0 ) );

  // ── wetness & puddles ───────────────────────────────────────────────────
  // pud is function-scoped: the street venue's post-wetness roughness
  // re-floor below must exempt puddle pixels (a puddle IS a mirror).
  float pud = 0.0;
  float wet = uTerrainWet.x;
  if ( wet > 0.002 ) {
    // Porous surfaces (dirt, sand, gravel) darken much more than rock.
    float porous = clamp( b[ 1 ] + b[ 3 ] + b[ 4 ], 0.0, bsum ) / bsum;
    col *= mix( 1.0, mix( 0.72, 0.52, porous ), wet );
    // 0.42 -> 0.60. Wet soil darkens and glosses, and the darkening above is
    // right, but a roughness this low on a kilometre of hillside turns the whole
    // overcast dome into a broad sheen that follows the contours: the review
    // measured the hillside's p50 at 194 against a sky of 126 and read the frame
    // as a snowfield with "a hard-edged scalloped white patch with internal
    // striping". Ground cannot out-luminate the deck that is its only light
    // source. (The other half of that defect was the aerial in-scatter using the
    // clear-sky LUT under cloud — see aerialSky in Sky.ts. Both were needed.)
    rough = mix( rough, rough * 0.60, wet );

    // Puddles are PATCHES, not benches. bowl is high and slope is ~0 along
    // the entire graded corridor, so without a spatial gate every verge bench
    // became ONE kilometre-long mirror — normal pulled flat, roughness 0.035,
    // the analytic rain rings tiling across it as wavy stripes — and the rain
    // frame read as scalloped snowdrifts (pass-10's "snow blizzard" finding,
    // re-confirmed at 1:1 in shots/imp-base). The fbm gate breaks it into
    // metre-scale pools whose coverage still grows with accumulated wetness.
    float pmask = smoothstep( 0.60, 0.82, tFbm3_( wp.xz * 0.29 ) + 0.16 * wet );
    float puddle = smoothstep( 0.14, 0.55, bowl ) * ( 1.0 - smoothstep( 0.05, 0.17, slope ) )
                 * smoothstep( uTerrainWet.z, uTerrainWet.z + 0.35, wet ) * pmask;
    // Street venue: no standing water on a garrigue hillside. The ( 1 − n.y )
    // slope gate above still passes ground up to ~20°, and a 20° slope full
    // of sky-mirrors is the rain frame's foil read. tanS gates it off by ~16°.
    // Exact ×1.0 on every incumbent (uniform branch).
    if ( uTerrainVenue.w > 0.5 ) puddle *= 1.0 - smoothstep( 0.10, 0.28, tanS );
    pud = puddle;
    if ( puddle > 0.01 ) {
      col = mix( col, col * 0.30, puddle );
      rough = mix( rough, 0.035, puddle );
      N = normalize( mix( N, vec3( 0.0, 1.0, 0.0 ), puddle * 0.88 ) );
      // Rain rings — analytic, no extra fetch. Amplitude fades with distance:
      // beyond ~60 m the 1.5 m ripple is sub-pixel and only survives as white
      // sparkle noise, which is what made the pools read as frost.
      float t = uTerrainWet.y;
      vec2 rp = wp.xz * 4.1;
      float ringAmp = 0.028 * ( 1.0 - smoothstep( 25.0, 70.0, vTDist ) );
      N = normalize( N + vec3( cos( rp.x + t * 7.3 ), 0.0, cos( rp.y * 1.27 - t * 6.1 ) )
                     * ( puddle * ringAmp * uTerrainWet.w ) );
      ao = mix( ao, 1.0, puddle * 0.6 );
    }
  }

  // ── street venue: final matte enforcement, AFTER wetness ────────────────
  // Statically dead (and bit-exact: every op below is gated) on incumbents.
  // 1. Re-floor the roughness the wet block just multiplied down — soaked
  //    garrigue earth darkens (kept, above) but does not turn to foil.
  //    Puddle pixels are exempt: a puddle is water and mirrors the sky.
  // 2. Wet ground earns back a LITTLE specular (damp-soil sheen), puddles
  //    earn back all of it — so the rain frame reads "wet earth with pools",
  //    which is exactly what the round-2 critique asked 05 to become.
  // 3. Specular AA: normal-variance → roughness (a cheap Toksvig), so any
  //    residual lobe never resolves sub-pixel normal noise as fireflies.
  if ( uTerrainVenue.w > 0.5 ) {
    rough = max( rough, 0.82 * ( 1.0 - swashK ) * ( 1.0 - pud ) );
    gTSpecK = max( gTSpecK, max( pud, 0.22 * wet ) );
    vec3 dNx = dFdx( N ), dNy = dFdy( N );
    float nvar = clamp( ( dot( dNx, dNx ) + dot( dNy, dNy ) ) * 2.0, 0.0, 0.30 );
    rough = min( rough + nvar * ( 1.0 - pud ), 1.0 );
  }

  // The tint/grain multipliers stack, so clamp: a >1 albedo is not a thing.
  // Scale by the max channel rather than clipping each one — a per-channel
  // min() on a bright warm surface eats red first and swings the hue green,
  // which is exactly the failure mode the extra variation above would provoke.
  col *= gSurfTint;
  gTCol = col / max( max( max( col.r, col.g ), col.b ), 1.0 );
  gTRough = clamp( rough + gSurfRough, 0.035, 1.0 );
  gTAO = clamp( ao, 0.0, 1.0 ) * ( 1.0 - 0.16 * bowl );
  gTNormalView = normalize( ( viewMatrix * vec4( N, 0.0 ) ).xyz );
}
`;

// ───────────────────────────────────────────────────────────────── material

export interface TerrainMaterialParams {
  heightTex: THREE.Texture;
  dataTex: THREE.Texture;
  /**
   * Venue surface overlay, R8, one texel per heightfield cell. A 1×1 zero
   * texture on a road course — nothing paints into it there, so the branch in
   * `terrainShade` is never taken and the shading is what shipped.
   */
  surfTex: THREE.Texture;
  biomeTex: THREE.Texture;
  /** Coarse scenery heightfield covering the quadtree root (R32F, nearest). */
  farTex: THREE.Texture;
  /** rg = far unit-normal xz. Mipmapped — this is the horizon's shading. */
  farDataTex: THREE.Texture;
  /** World XZ of texel (0,0) — i.e. −extent. */
  origin: number;
  /** Metres per heightfield texel. */
  cell: number;
  /** Heightfield resolution (texels per side). */
  res: number;
  /** Half-size of the playfield in metres. */
  extent: number;
  farOrigin: number;
  farCell: number;
  farRes: number;
  /** Chebyshev radii of the playfield → far-field cross-fade. */
  farBlend0: number;
  farBlend1: number;
  quality: QualitySettings;
  /**
   * Present ONLY on the harbour street venue (Terrain passes it when
   * `getCircuitVenue().street` is true). Re-keys the low/sand altitude band to
   * the actual sea level, kills the farmland-parcel cue, and arms the swash
   * band. Absent → every uniform below takes the exact incumbent value.
   */
  harbour?: { seaLevel: number };
}

type UniformMap = Record<string, THREE.IUniform>;

export class TerrainMaterial extends THREE.MeshStandardMaterial {
  private readonly u: UniformMap;
  private readonly albedoArray: THREE.DataArrayTexture;
  private readonly normArray: THREE.DataArrayTexture;
  /** Depth variant used when the terrain is allowed to cast shadows. */
  readonly depth: THREE.MeshDepthMaterial;

  constructor(p: TerrainMaterialParams) {
    super({ color: 0xffffff, roughness: 1, metalness: 0, dithering: true });
    this.name = 'terrain';

    const tier = p.quality.tier;
    const layerSize = tier === 'ultra' || tier === 'high' ? 512 : 256;
    const packed = buildLayerArrays(layerSize, p.quality.anisotropy);
    this.albedoArray = packed.albedo;
    this.normArray = packed.norm;

    const detailOn = tier === 'low' ? 0 : 1;
    const triOn = tier === 'low' ? 0 : 1;
    // Harbour street venue: the 1.7 m detail octave's reach is capped at
    // 62 m. At 60-140 m under a grazing chase camera that octave is a
    // constant-frequency lattice — the largest single share of the pass-04
    // "woven burlap" hillside read. Near-camera grain (where the octave
    // exists to be seen) is untouched, and every incumbent keeps its full
    // tier reach.
    const detailFarTier = tier === 'ultra' ? 140 : tier === 'high' ? 100 : 55;
    const detailFar = p.harbour ? Math.min(detailFarTier, 62) : detailFarTier;

    this.u = {
      tTerrainHeight: { value: p.heightTex },
      tTerrainData: { value: p.dataTex },
      tTerrainSurf: { value: p.surfTex },
      tTerrainBiome: { value: p.biomeTex },
      tTerrainFar: { value: p.farTex },
      tTerrainFarData: { value: p.farDataTex },
      tTerrainAlbedo: { value: packed.albedo },
      tTerrainNorm: { value: packed.norm },
      uTerrainGrid: { value: new THREE.Vector4(p.origin, 1 / p.cell, p.res, p.cell) },
      uTerrainFarGrid: { value: new THREE.Vector4(p.farOrigin, 1 / p.farCell, p.farRes, p.farCell) },
      uTerrainFarBlend: { value: new THREE.Vector2(p.farBlend0, p.farBlend1) },
      uTerrainWorld: { value: new THREE.Vector2(p.extent, 1 / (2 * p.extent)) },
      uTerrainLayerMean: { value: packed.means },
      uTerrainSkirt: { value: new THREE.Vector2(0.6, 0.05) },
      // Caster-depth bias, metres of vertical drop in the shadow pass. This is
      // subtracted from every terrain caster, so it DELAYS the onset of any
      // shadow terrain throws: at a 10 deg golden-hour sun, 0.55 m of drop eats
      // bias/tan(10 deg) ~ 3.1 m of shadow reach — a measurable slice of the
      // "no cast shadows read on the road" blocker. Caster and receiver tiles
      // are the same meshes with the same matrices (morph included), so the
      // remaining acne risk is shadow-map depth quantisation, which the
      // light's own bias handles; 0.35 keeps a safety margin for PCF.
      uTerrainShadowBias: { value: 0.35 },
      // Placeholder until Terrain calls setLod with its real origin / grid.
      uTerrainLod: { value: new THREE.Vector3(-4096, 0, 32) },
      uLayerTile: { value: packed.tiles.slice() },
      uTerrainWet: { value: new THREE.Vector4(0, 0, 0.1, 0) },
      uTerrainFeat: { value: new THREE.Vector4(triOn, detailOn, detailFar * 0.35, detailFar) },
      // x = detail tile metres, y = detail normal gain, z = grain gain, w = height-blend depth
      // Blend depth widened from 0.14: with a 0.42 proxy gain the old window made
      // the blend a near-argmax, so every tile repeat flipped the whole layer.
      uTerrainDetail: { value: new THREE.Vector4(1.7, 1.0, 0.62, 0.20) },
      // x = close-octave fade start, y = end, z = tile metres, w = normal gain
      // Gain is well below the 1.7 m octave's: at a 0.75 m tile the same normal
      // map carries twice the gradient, and the two stack near the camera.
      // Reach extended 24 → 46 m: the review found the ground mushing out at
      // about 5 m, and 24 m was leaving a bare band right in front of the car.
      uTerrainDetail2: { value: new THREE.Vector4(16, 46, 0.75, 0.72) },
      // x = 1/macro tile, y = 1/meso tile, z = macro amount, w = meso amount
      uTerrainMacro: { value: new THREE.Vector4(1 / MACRO_TILE, 1 / MESO_TILE, 1.25, 0.68) },
      // x = mid-band weight amount, y = 1/tile (the 45deg frame scales by root
      // two, so 1/59.4 is a 42 m world wavelength), z = mid-band colour amount
      uTerrainMid: { value: new THREE.Vector4(0.95, 1 / (MID_TILE * 1.4142), 1, 0) },
      // x = watercourse amount, y = strata amount, zw = meso field distance fade
      uTerrainVar: { value: new THREE.Vector4(1, tier === 'low' ? 0.5 : 1, 500, 1350) },
      // x = tile-warp metres, y = warp frequency (1/59 m), z/w = near/far proxy gain
      // Far proxy gain to 0: past the proxyK ramp the proxy is a tile-periodic
      // signal driving a near-argmax, i.e. block-flipping — and the far
      // material resolve replaces everything it contributed anyway.
      uTerrainAnti: { value: new THREE.Vector4(tier === 'low' ? 1.1 : 2.0, 1 / 59, 0.42, 0.0) },
      // Rock/cliff ramps in tan(theta): rock 21° → 40°, cliff 38° → 57°.
      // Re-scaled against a measured slope histogram of the heightfield rather
      // than against what reads right in section: at the old 44°→65° cliff ramp
      // only 1 % of the map even reached the toe and nothing reached the top, so
      // the cliff branch — the rock boost, the bedding band, the exposed-bone
      // read on steep faces — never executed anywhere in ten frames.
      uTerrainRock: { value: new THREE.Vector4(0.38, 0.85, 0.78, 1.55) },
      // Triplanar ramp in (1 - n.y). 26°→53° on high/ultra; medium pushes the
      // toe out to 33°→60°, which halves the pixels paying three taps and still
      // covers the faces where the projection stretch passes 1.2x.
      // Toe brought in from 26 deg to 21 deg (and 33 deg to 27 deg on medium).
      // The residual 1/cos(theta) stretch on a 25-40 deg face is 1.10-1.31x
      // along the fall line, and it is exactly the ground the chase camera
      // spends its time looking at. Paid for by the layer pre-cull above.
      // Shoulder pulled in 0.40 → 0.30 (0.50 → 0.40 medium): a 40-45 deg
      // cutting wall used to sit at only ~50-60 % side projection, so half its
      // texture was still the top-down tap stretched 1.3-1.4x down the fall
      // line — the "UV-sheared diagonal smear" the noon-shot review measured.
      // Full triplanar now lands by ~41 deg. Paid for by the far material
      // resolve, which stops all layer fetches past 430 m.
      uTerrainTri: {
        value: tier === 'ultra' || tier === 'high'
          ? new THREE.Vector2(0.065, 0.30)
          : new THREE.Vector2(0.11, 0.40),
      },
      // Altitude bands. Defaults are the exact literals that shipped in the
      // shader (low 12→52, high 100→185); the harbour venue keys the sand
      // band to a beach strip just above its sea level.
      uTerrainAlt: {
        value: p.harbour
          ? new THREE.Vector4(p.harbour.seaLevel + 1.6, p.harbour.seaLevel + 10, 100, 185)
          : new THREE.Vector4(12, 52, 100, 185),
      },
      // x = farmland enable, y = sea level (−1000 sentinel = no sea),
      // z = swash band height, w = street-venue ground grade (pavement apron
      // + garrigue regrade + matte roughness floor; 0 = branches dead).
      uTerrainVenue: {
        value: p.harbour
          ? new THREE.Vector4(0, p.harbour.seaLevel, 2.1, 1)
          : new THREE.Vector4(1, -1000, 2.1, 0),
      },
      // Far material resolve band. Incumbent default is the exact shipped
      // literal pair; the harbour venue pulls it in (see the shader note).
      uTerrainFarFade: {
        value: p.harbour ? new THREE.Vector2(70, 200) : new THREE.Vector2(150, 430),
      },
    };

    const aerial = aerialChunkName();
    const u = this.u;

    this.onBeforeCompile = (shader: THREE.WebGLProgramParametersWithUniforms) => {
      for (const k in u) shader.uniforms[k] = u[k];

      shader.vertexShader = shader.vertexShader
        .replace(
          'void main() {',
          `varying vec3 vTPos;\nvarying float vTDist;\nvarying float vTFarW;\n${GLSL_SHARED_HEIGHT}\nvoid main() {`,
        )
        .replace('#include <begin_vertex>', beginVertex(true));

      let frag = shader.fragmentShader
        .replace('void main() {', `${GLSL_FRAG_PARS}\nvoid main() {`)
        .replace('#include <map_fragment>', 'terrainShade();\n\tdiffuseColor.rgb *= gTCol;')
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = gTRough;')
        .replace('#include <normal_fragment_maps>', 'normal = gTNormalView;')
        .replace('#include <aomap_fragment>', 'reflectedLight.indirectDiffuse *= gTAO;')
        // Specular energy kill (street venue; ×1.0 exact identity elsewhere).
        // specularColorBlended is the F0 of BOTH the direct GGX lobe and the
        // env/IBL term; specularF90 is the grazing lobe — the term a roughness
        // floor cannot touch and the one that painted the pass-02 hillsides
        // white at chase-camera angles. Scaling both takes terrain specular
        // to ~zero at all view angles, as the ground of a matte landscape is.
        .replace(
          '#include <lights_physical_fragment>',
          '#include <lights_physical_fragment>\n' +
          '\tmaterial.specularColorBlended *= gTSpecK;\n' +
          '\tmaterial.specularF90 *= gTSpecK;',
        );

      if (aerial) {
        frag = frag
          .replace('void main() {', `#include <${aerial}>\nvoid main() {`)
          .replace(
            '#include <fog_fragment>',
            '#include <fog_fragment>\n\tgl_FragColor.rgb = applyAerialPerspective( gl_FragColor.rgb, vTPos );',
          );
      }
      shader.fragmentShader = frag;
    };

    this.customProgramCacheKey = () => `terrain|${aerial ?? '-'}`;

    // Depth variant for the shadow pass: identical displacement, minus every
    // varying, plus a small negative bias so terrain never shadow-acnes itself.
    // NOTE: default (Basic) depth packing — three r185 renders shadow maps into a
    // real DepthTexture with a plain MeshDepthMaterial, so we must match that.
    const depth = new THREE.MeshDepthMaterial();
    depth.onBeforeCompile = (shader: THREE.WebGLProgramParametersWithUniforms) => {
      shader.uniforms.tTerrainHeight = u.tTerrainHeight;
      shader.uniforms.tTerrainFar = u.tTerrainFar;
      shader.uniforms.uTerrainGrid = u.uTerrainGrid;
      shader.uniforms.uTerrainFarGrid = u.uTerrainFarGrid;
      shader.uniforms.uTerrainFarBlend = u.uTerrainFarBlend;
      shader.uniforms.uTerrainSkirt = u.uTerrainSkirt;
      shader.uniforms.uTerrainShadowBias = u.uTerrainShadowBias;
      shader.uniforms.uTerrainLod = u.uTerrainLod;
      shader.vertexShader = shader.vertexShader
        .replace(
          'void main() {',
          `${GLSL_SHARED_HEIGHT}\nuniform float uTerrainShadowBias;\nvoid main() {`,
        )
        .replace('#include <begin_vertex>', beginVertex(false));
    };
    depth.customProgramCacheKey = () => 'terrainDepth';
    this.depth = depth;
  }

  /**
   * Push per-frame weather. `groundWetness` is the lagged soak level (albedo
   * darkening, puddle growth); `rain` is the instantaneous rate (ripples).
   * Allocation-free.
   */
  /**
   * Swap in the venue surface overlay once `Terrain` has allocated the real
   * one. Boot only; the 1×1 placeholder it replaces is what every road course
   * keeps for the life of the session.
   */
  setSurfTex(tex: THREE.Texture) {
    this.u.tTerrainSurf.value = tex;
    this.needsUpdate = true;
    this.depth.needsUpdate = true;
  }

  setWeather(rain: number, groundWetness: number, time: number) {
    const w = this.u.uTerrainWet.value as THREE.Vector4;
    w.x = groundWetness;
    w.y = time;
    w.w = rain;
  }

  /** Skirt depth: `max(minMetres, tileSize * fraction)`. */
  setSkirt(minMetres: number, fraction: number) {
    const s = this.u.uTerrainSkirt.value as THREE.Vector2;
    s.set(minMetres, fraction);
  }

  /**
   * Geomorph lattice: quadtree origin (−root/2) and grid segments per tile.
   * The per-tile morph factor itself rides in each tile's matrix Y scale.
   */
  setLod(origin: number, gridSegments: number) {
    (this.u.uTerrainLod.value as THREE.Vector3).set(origin, 0, gridSegments);
  }

  override dispose() {
    this.albedoArray.dispose();
    this.normArray.dispose();
    this.depth.dispose();
    super.dispose();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  HARBOUR WATER — the sea surface material for the street venue
// ═══════════════════════════════════════════════════════════════════════════
//
// Built the way the terrain puddles and the road wet-film are built — a
// `MeshStandardMaterial` patched through `onBeforeCompile` — NOT with three's
// Water/WaterMesh addons, all of which require an external normals image the
// no-binary-assets rule forbids. Keeping the standard lighting path is the
// whole point: the sun-path glitter at 17.6 h comes from the real BRDF against
// the real IBL and the real directional light, with a low base roughness that
// climbs with distance so the far glitter resolves as anti-aliased sheen
// rather than as fresnel sparkle noise.
//
// DEPTH TINT. The seabed is the same R32F heightfield (plus the far-field
// grid) the terrain renders from, read here with a plain bilinear filter —
// water absorption does not need the C1 bicubic — and blended across the same
// Chebyshev band the terrain itself uses, so the shoreline colour follows the
// exact ground the shore is made of. Turquoise over the sandy shallows, deep
// blue past ~15 m of column, a shoreline foam band keyed to the last metre of
// depth with an animated ragged edge.
//
// NORMALS are analytic: two sun-path-aligned, phase-meandered swell trains
// plus two octaves of value-noise chop carry the near field (killed outright
// by ~3 km, before they can alias into moire rows), and two macro octaves
// (77 / 211 m) fade in with distance to carry the mid and far water. Zero
// texture bandwidth.
//
// REGISTRATION: Terrain calls `ctx.env.registerMaterial(this)` at
// construction, which chains aerial perspective + cascaded shadows (and the
// flood variant on `floodAlwaysOn` venues) onto the onBeforeCompile below.

export interface HarbourWaterParams {
  /** The playfield R32F heightfield — the SAME texture the terrain displaces from. */
  heightTex: THREE.Texture;
  /** The far-field R32F grid. */
  farTex: THREE.Texture;
  origin: number;
  cell: number;
  res: number;
  farOrigin: number;
  farCell: number;
  farRes: number;
  farBlend0: number;
  farBlend1: number;
  /** World Y of the water surface. */
  seaLevel: number;
  quality: QualitySettings;
}

const GLSL_WATER = /* glsl */ `
uniform sampler2D tWHeight;
uniform sampler2D tWFar;
uniform vec4 uWGrid;      // x = origin, y = 1/cell, z = res, w = cell
uniform vec4 uWFarGrid;
uniform vec2 uWFarBlend;
uniform vec4 uWSea;       // x = sea level, y = time, z = chop gain, w = far roughness
uniform vec3 uWDeep;
uniform vec3 uWShallow;
uniform vec4 uWSunDir;    // xyz = unit vector toward the sun (world), w = glitter gain
uniform vec3 uWSunCol;    // sun colour x intensity, linear
varying vec3 vWWPos;

float wFetchN_( ivec2 c ) {
  int m = int( uWGrid.z ) - 1;
  return texelFetch( tWHeight, clamp( c, ivec2( 0 ), ivec2( m ) ), 0 ).r;
}
float wFetchF_( ivec2 c ) {
  int m = int( uWFarGrid.z ) - 1;
  return texelFetch( tWFar, clamp( c, ivec2( 0 ), ivec2( m ) ), 0 ).r;
}
// Bilinear seabed reads — absorption needs no C1 continuity, so this is four
// fetches where the terrain's own filter pays sixteen.
float wBedNear_( vec2 w ) {
  vec2 g = ( w - vec2( uWGrid.x ) ) * uWGrid.y;
  vec2 fl = floor( g );
  vec2 f = g - fl;
  ivec2 b = ivec2( fl );
  float h00 = wFetchN_( b ), h10 = wFetchN_( b + ivec2( 1, 0 ) );
  float h01 = wFetchN_( b + ivec2( 0, 1 ) ), h11 = wFetchN_( b + ivec2( 1, 1 ) );
  return mix( mix( h00, h10, f.x ), mix( h01, h11, f.x ), f.y );
}
float wBedFar_( vec2 w ) {
  vec2 g = ( w - vec2( uWFarGrid.x ) ) * uWFarGrid.y;
  vec2 fl = floor( g );
  vec2 f = g - fl;
  ivec2 b = ivec2( fl );
  float h00 = wFetchF_( b ), h10 = wFetchF_( b + ivec2( 1, 0 ) );
  float h01 = wFetchF_( b + ivec2( 0, 1 ) ), h11 = wFetchF_( b + ivec2( 1, 1 ) );
  return mix( mix( h00, h10, f.x ), mix( h01, h11, f.x ), f.y );
}
float wBed_( vec2 w ) {
  float fw = smoothstep( uWFarBlend.x, uWFarBlend.y, max( abs( w.x ), abs( w.y ) ) );
  if ( fw >= 1.0 ) return wBedFar_( w );
  float h = wBedNear_( w );
  return fw > 0.0 ? mix( h, wBedFar_( w ), fw ) : h;
}
// Same all-fract hash/value-noise pair the terrain splat uses (verified flat).
float wHash_( vec2 p ) {
  vec2 q = fract( p * vec2( 0.3183099, 0.3678794 ) );
  q += dot( q, q.yx + 19.19 );
  return fract( q.x * q.y * 41.7 );
}
float wVal_( vec2 p ) {
  vec2 i = floor( p ), f = p - i;
  vec2 u = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( wHash_( i ), wHash_( i + vec2( 1.0, 0.0 ) ), u.x ),
              mix( wHash_( i + vec2( 0.0, 1.0 ) ), wHash_( i + vec2( 1.0, 1.0 ) ), u.x ), u.y );
}
// Central-difference gradient of one chop octave, already amplitude-scaled.
vec2 wChopGrad_( vec2 p, float inv, float amp ) {
  float e = 0.35 / inv;
  vec2 q = p * inv;
  float dx = wVal_( q + vec2( e * inv, 0.0 ) ) - wVal_( q - vec2( e * inv, 0.0 ) );
  float dz = wVal_( q + vec2( 0.0, e * inv ) ) - wVal_( q - vec2( 0.0, e * inv ) );
  return vec2( dx, dz ) * ( amp / ( 2.0 * e ) );
}

// Outputs consumed by the patched chunks.
vec3 gWCol = vec3( 0.0 );
float gWRough = 0.05;
vec3 gWNormalView = vec3( 0.0, 0.0, 1.0 );
vec3 gWGlint = vec3( 0.0 );

void waterShade() {
  vec2 wxz = vWWPos.xz;
  float wDist = length( cameraPosition - vWWPos );
  float t = uWSea.y;

  // ── seabed / depth ──────────────────────────────────────────────────────
  float depth = max( uWSea.x - wBed_( wxz ), 0.0 );

  // ── analytic normal ─────────────────────────────────────────────────────
  // Two swell trains + two chop octaves (5.1 / 1.9 m — a non-integer 2.68
  // ratio, so their beat never closes into a repeat) carry the near field;
  // two macro octaves (77 / 211 m, ratio 2.74) fade IN with distance and
  // carry the mid and far water. The fine group is killed outright by ~3 km:
  // a 27 m swell is deep sub-pixel there, and two pure cos gratings under
  // minification interfere as exactly the checkerboard/moire row pattern the
  // review caught tiling to the horizon in the dawn and noon frames. Its
  // energy is handed to the distance-roughness ramp below — the honest NDF
  // prefilter — while the macro group keeps the sheet from ever reading as
  // one flat pale plane.
  //
  // SWELL HEADING = SUN PATH. The venue key at 17.6 h sits ESE over the
  // south sea: horizontal sun direction ~( +0.75, −0.66 ), solved from
  // Environment's solar() at timeOfDay 17.6, dayOfYear 84, latitude 36.5,
  // sunAzimuthOffset −135. Slope variance along the wave vector is what
  // elongates specular glitter, so both trains run within ~20° of that axis
  // and the glitter streak stretches along the sun line instead of across it.
  float f1 = 1.0 - smoothstep( 120.0, 1500.0, wDist );
  float f2 = 1.0 - smoothstep( 30.0, 300.0, wDist );
  // Swell shortens and steepens as the column shallows toward the shore.
  float shoal = mix( 0.62, 1.0, smoothstep( 0.4, 6.0, depth ) );
  // Crest meander: slow spatial phase warps so neither train is ever a
  // perfect grating — a slowly-varying phase bends the crest lines without
  // reading as its own feature.
  float mea = ( wVal_( wxz * ( 1.0 / 61.0 ) ) - 0.5 ) * 4.6;
  float mea2 = ( wVal_( wxz * ( 1.0 / 23.0 ) + 7.3 ) - 0.5 ) * 2.6;
  // Amplitudes re-balanced for pass 3: the old 0.070/0.055 swell + 0.30/0.22
  // chop slopes made close water read as crackled leather in shadow (12) and
  // molten glass at grazing; a sheltered Mediterranean harbour at golden hour
  // is nearly calm. Halving the slope variance also tightens the sun-glitter
  // streak — glitter length goes as slope variance, and the streak should be
  // a path, not a field.
  vec2 gradF = vec2( 0.0 );
  {
    vec2 d = vec2( 0.750, -0.662 );
    float k = 6.2832 / ( 27.0 * shoal );
    gradF += d * ( cos( dot( wxz, d ) * k + mea + t * 1.30 ) * 0.042 );
  }
  {
    vec2 d = vec2( 0.918, -0.398 );
    float k = 6.2832 / ( 12.5 * shoal );
    gradF += d * ( cos( dot( wxz, d ) * k + mea2 + t * 1.85 ) * 0.034 * ( 0.4 + 0.6 * f1 ) );
  }
  gradF += wChopGrad_( wxz + vec2( t * 1.1, t * 0.4 ), 1.0 / 5.1, 0.19 * uWSea.z * f1 );
  gradF += wChopGrad_( wxz + vec2( -t * 0.7, t * 1.3 ), 1.0 / 1.9, 0.13 * uWSea.z * f2 );
  // Wind envelope: ~140 m cat's-paw patches of ruffled vs glassy water. This
  // is the macro variation that kills the "same texture to the horizon" read
  // (01/07): a periodic swell modulated by an aperiodic envelope can never
  // print as rows. Drifts slowly so calm lanes wander.
  float wind = 0.55 + 0.90 * wVal_( wxz * ( 1.0 / 140.0 ) + vec2( t * 0.020, -t * 0.015 ) );
  // Fine-group kill pulled in from 3 km to 1.4 km: past that the 12-27 m
  // trains are deep sub-pixel and only alias — the roughness ramp below is
  // the honest NDF prefilter for their energy out there.
  gradF *= wind * ( 1.0 - smoothstep( 300.0, 1400.0, wDist ) );
  // Macro relief: engages as the fine group leaves, tails off once even
  // 200 m features go sub-pixel near the horizon — beyond that the roughness
  // ramp and the sky's Fresnel reflection own the sheet, which is what makes
  // the horizon fade INTO the sky instead of ending on a texture.
  float fMac = smoothstep( 120.0, 600.0, wDist )
             * ( 1.0 - 0.75 * smoothstep( 2800.0, 7000.0, wDist ) );
  vec2 grad = gradF
    + wChopGrad_( wxz + vec2( t * 0.55, -t * 0.34 ), 1.0 / 77.0, 0.085 * fMac )
    + wChopGrad_( wxz + vec2( -t * 0.42, t * 0.61 ), 1.0 / 211.0, 0.110 * fMac );
  vec3 wN = normalize( vec3( -grad.x, 1.0, -grad.y ) );

  // ── colour by absorption ────────────────────────────────────────────────
  float ab = 1.0 - exp( -depth * 0.17 );
  vec3 col = mix( uWShallow, uWDeep, ab );
  // The last half-metre reads the sand through the water.
  col = mix( col * vec3( 1.45, 1.30, 1.02 ), col, smoothstep( 0.0, 1.3, depth ) );

  // ── shoreline foam ──────────────────────────────────────────────────────
  // A ragged, breathing band in the last metre of depth, plus streaky lace a
  // little further out. Faded before the band goes sub-pixel.
  float foamVis = 1.0 - smoothstep( 500.0, 1700.0, wDist );
  float lace = wVal_( wxz * 0.52 + vec2( t * 0.14, -t * 0.10 ) );
  // Second, ~9 m break-up octave: gates both the band width and the offshore
  // streaks so the foam line is ragged at two scales instead of one — the
  // noon frame's shoreline read as a razor-hard sand/water boundary wherever
  // the single 2 m lace happened to run thin.
  float lace2 = wVal_( wxz * 0.11 + vec2( -t * 0.05, t * 0.07 ) );
  float surge = 0.5 + 0.5 * sin( t * 0.85 + lace * 6.2832 + depth * 3.1 );
  float foam = ( 1.0 - smoothstep( 0.04, 0.50 + 0.55 * lace + 0.55 * lace * lace2, depth ) )
             * ( 0.62 + 0.38 * surge );
  foam += ( 1.0 - smoothstep( 0.9, 2.8, depth ) )
        * smoothstep( 0.58, 0.86, wVal_( wxz * vec2( 0.34, 0.11 ) + vec2( 3.7, t * 0.21 ) ) )
        * 0.45 * ( 0.35 + 0.65 * lace2 );
  foam = clamp( foam, 0.0, 1.0 ) * foamVis;
  col = mix( col, vec3( 0.86, 0.91, 0.92 ), foam );
  wN = normalize( mix( wN, vec3( 0.0, 1.0, 0.0 ), foam * 0.55 ) );

  // ── sun glitter: discrete sparkle cells along the sun path ──────────────
  // The review's water blocker was twofold: a uniform near-white wash and NO
  // discrete sparkle. The wash is fixed by the envMapIntensity drop (see the
  // constructor); the sparkle is this term. ~0.7 m hash cells, each with its
  // own normal jitter, so only the cells whose jittered reflection vector
  // lands on the sun light up — that is what confines the glitter to a lobe
  // around the sun azimuth instead of a field. Cells twinkle on individual
  // phases (real glitter pops, it does not shimmer coherently) and the whole
  // term fades before the cells go sub-pixel and would alias into noise;
  // past that the low-roughness BRDF's own streak carries the sun path.
  if ( uWSunDir.w > 0.002 ) {
    float gVis = ( 1.0 - smoothstep( 250.0, 1500.0, wDist ) ) * ( 1.0 - foam );
    if ( gVis > 0.004 ) {
      vec3 gV = normalize( cameraPosition - vWWPos );
      vec2 cid = floor( wxz * 1.45 );
      float h1 = wHash_( cid );
      float h2 = wHash_( cid + 31.7 );
      float tw = 0.5 + 0.5 * sin( t * ( 2.0 + 2.8 * h2 ) + h1 * 41.0 );
      float live = smoothstep( 0.55, 0.80, h1 ) * smoothstep( 0.30, 0.85, tw );
      if ( live > 0.004 ) {
        vec3 jN = normalize( vec3( wN.x + ( h1 - 0.5 ) * 0.36, wN.y, wN.z + ( h2 - 0.5 ) * 0.36 ) );
        float ga = clamp( dot( reflect( -gV, jN ), uWSunDir.xyz ), 0.0, 1.0 );
        gWGlint = uWSunCol * ( pow( ga, 320.0 ) * live * gVis * uWSunDir.w );
      }
    }
  }

  // ── outputs ─────────────────────────────────────────────────────────────
  // Near roughness down 0.045 → 0.035 (calmer water = crisper sky mirror,
  // which is what keeps SHADOWED water reading as water — the fresnel-to-sky
  // reflection needs a coherent mirror to be legible) and the distance ramp
  // starts at 150 m so the retired chop hands its energy to the NDF sooner.
  float rough = mix( 0.035, uWSea.w, smoothstep( 150.0, 2600.0, wDist ) );
  gWRough = mix( rough, 0.62, foam );
  gWCol = col;
  gWNormalView = normalize( ( viewMatrix * vec4( wN, 0.0 ) ).xyz );
}
`;

export class HarbourWaterMaterial extends THREE.MeshStandardMaterial {
  private readonly u: UniformMap;

  constructor(p: HarbourWaterParams) {
    super({ color: 0xffffff, roughness: 0.05, metalness: 0, dithering: true });
    this.name = 'harbourWater';
    // The sky is most of what water IS — but it must sit 1-2 stops BELOW the
    // sky it mirrors, not at parity. The pass-04 review's single worst
    // surface was this sheet clipping to near-white "ice": at 1.35 the
    // grazing-angle fresnel handed the tone mapper MORE energy than the sky
    // peak and the whole basin blew out. 0.42 is ~1.7 stops down; wave-slope
    // micro-shadowing and multi-bounce on real water eat about that much.
    // Shadowed water still reads as a sky mirror — dimmer, as photographs of
    // the real harbour show it. The sun keeps its full-intensity path via the
    // direct GGX streak and the glitter cells, which envMapIntensity does not
    // touch — exactly the "dark water, bright sun lobe" split the review
    // asked for.
    this.envMapIntensity = 0.42;

    const tier = p.quality.tier;
    this.u = {
      tWHeight: { value: p.heightTex },
      tWFar: { value: p.farTex },
      uWGrid: { value: new THREE.Vector4(p.origin, 1 / p.cell, p.res, p.cell) },
      uWFarGrid: { value: new THREE.Vector4(p.farOrigin, 1 / p.farCell, p.farRes, p.farCell) },
      uWFarBlend: { value: new THREE.Vector2(p.farBlend0, p.farBlend1) },
      // x = sea level, y = time, z = chop gain (halved on low tier — fewer
      // shaded pixels resolve it anyway), w = distant roughness ceiling
      // (0.19, up from 0.14: at a grazing golden-hour view the whole basin
      // sits inside the stretched GGX sun lobe, and the wider ceiling drops
      // the lobe's specular peak ~2x out there so the sheet dims while the
      // glitter cells — emissive, unaffected — carry the discrete sparkle).
      uWSea: { value: new THREE.Vector4(p.seaLevel, 0, tier === 'low' ? 0.55 : 1.0, 0.19) },
      // Golden-hour Mediterranean: turquoise shallows to a deep blue-green.
      // Linear-space; the sun path and the sky do the rest. Deep channel
      // nudged green (0.095 → 0.080 blue, +green) — the review asked for
      // "deep blue-green", and with the env mirror now 1.3 stops down the
      // absorption colour actually shows through at steep view angles.
      uWDeep: { value: new THREE.Color(0.012, 0.060, 0.080) },
      uWShallow: { value: new THREE.Color(0.055, 0.28, 0.26) },
      // xyz = direction toward the sun, w = glitter gain. Terrain.update
      // feeds this from EnvironmentState every frame; w carries the
      // sun-above-horizon ramp and the cloud kill, so glitter dies at night
      // and under overcast without any extra shader work.
      uWSunDir: { value: new THREE.Vector4(0.4, 0.5, 0.3, 0) },
      uWSunCol: { value: new THREE.Color(0, 0, 0) },
    };
    const u = this.u;

    this.onBeforeCompile = (shader: THREE.WebGLProgramParametersWithUniforms) => {
      for (const k in u) shader.uniforms[k] = u[k];

      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'varying vec3 vWWPos;\nvoid main() {')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n\tvWWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
        );

      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', `${GLSL_WATER}\nvoid main() {`)
        .replace('#include <map_fragment>', 'waterShade();\n\tdiffuseColor.rgb *= gWCol;')
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = gWRough;')
        .replace('#include <normal_fragment_maps>', 'normal = gWNormalView;')
        // Grazing discipline. Schlick's F90 = 1.0 says a flat dielectric
        // mirrors 100 % of the horizon sky at glancing angles — but a chopped
        // sea is not flat: wave-slope shadowing and inter-reflection eat
        // roughly half the grazing energy (Ross et al.'s measured sea-surface
        // reflectance), and the 12-station probe measured the sheet at p50
        // luma 220/255 against the envMapIntensity drop alone. Scaling F90
        // trims exactly the glancing lobe that whites the sheet while F0 —
        // the steep-angle reflection that was already reading correctly —
        // stays untouched. The sun's own mirror survives: the direct streak
        // has the sun's full radiance behind it and the glitter cells are
        // emissive.
        .replace(
          '#include <lights_physical_fragment>',
          '#include <lights_physical_fragment>\n\tmaterial.specularF90 *= 0.34;',
        )
        // Glitter is emitted, not lit: each live cell is a micro-mirror of the
        // sun itself, so its radiance must not be re-attenuated by the surface
        // BRDF (which is tuned for the smooth sheet, not the sparkle facets).
        .replace(
          '#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += gWGlint;',
        );
    };
    this.customProgramCacheKey = () => 'harbourWater';
  }

  /** Per-frame clock for the swell/foam animation. Allocation-free. */
  setTime(t: number) {
    (this.u.uWSea.value as THREE.Vector4).y = t;
  }

  /**
   * Per-frame sun feed for the glitter cells. Gain ramps in over the first
   * ~7° of solar altitude and dies under cloud — glitter is a clear-sky,
   * sun-up phenomenon and must never print at night or in rain.
   * Allocation-free.
   */
  setSun(dir: THREE.Vector3, color: THREE.Color, intensity: number, cloudCover: number) {
    const d = this.u.uWSunDir.value as THREE.Vector4;
    const up = Math.min(1, Math.max(0, (dir.y - 0.02) / 0.10));
    d.set(dir.x, dir.y, dir.z, up * (1 - 0.85 * Math.min(1, Math.max(0, cloudCover))) * 2.2);
    (this.u.uWSunCol.value as THREE.Color).copy(color).multiplyScalar(intensity);
  }
}
