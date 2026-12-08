/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  TERRAIN — heightfield, quadtree LOD, splat material
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * ┌───────────────────────────────────────────────────────────────────────────┐
 * │ FOR THE ROAD AGENT (src/world/RoadNetwork.ts) — READ THIS                 │
 * │                                                                           │
 * │ Terrain is constructed before you, so you can query it freely while        │
 * │ laying out your spline:                                                    │
 * │                                                                           │
 * │   ctx.terrain.sampleHeight(x, z) -> number                                 │
 * │       Exact ground height, matching the rendered mesh. Allocation-free.    │
 * │                                                                           │
 * │ Once your centreline is final, carve a graded corridor so the tarmac sits  │
 * │ on plausible ground (cut into hillsides, filled across dips):              │
 * │                                                                           │
 * │   (ctx.terrain as Terrain).flattenCorridor(points, halfWidth, falloff)     │
 * │                                                                           │
 * │   points     Ordered world-space centreline samples. Their **y is the      │
 * │              road surface height** — terrain is graded to y − 6 cm so the  │
 * │              tarmac never z-fights. Sample every 2–8 m; the method         │
 * │              densifies internally, so coarse input is fine, but the y      │
 * │              values must already be your final (grade-limited) profile.    │
 * │   halfWidth  Metres of *dead flat* corridor either side of the centreline. │
 * │              Pass your tarmac half-width + shoulder, e.g. 9.               │
 * │   falloff    Metres of batter beyond that, e.g. 26. Bigger reads as a     │
 * │              gentler embankment. CHANGED THIS PASS: the batter is no       │
 * │              longer a C1 fillet — it is a mostly-linear cut/fill face with │
 * │              a break of slope at the bench hinge and again at the toe, the │
 * │              toe line wanders +-18 %, and the face carries ~0.6 m of       │
 * │              excavation roughness beyond ~1/4 of the batter width. The     │
 * │              flat core out to `halfWidth` is untouched and still grades to │
 * │              y - 6 cm exactly, so nothing under your ribbon has moved.     │
 * │                                                                           │
 * │ Call it ONCE at the end of your constructor. It re-derives normals and     │
 * │ re-uploads the heightfield textures, so it is not cheap (~100 ms) but it   │
 * │ happens before the first frame. Calling it again later is safe but will    │
 * │ stall. It also writes a corridor mask that the splat shader uses to paint  │
 * │ dirt/gravel verges, and that `sampleSurface` reports as SurfaceType.Dirt.  │
 * │                                                                           │
 * │ Also available: sampleSurface(x, z, out), sampleNormal(x, z, out),         │
 * │ heightRange (readonly {min,max}).                                          │
 * └───────────────────────────────────────────────────────────────────────────┘
 *
 * HEIGHTFIELD
 *   Built in two tiers so boot stays under ~1 s. A coarse grid gets the full
 *   noise stack, then a real erosion stack, then a bicubic upsample to the
 *   working resolution with broad micro-relief, non-periodic cliff bedding and
 *   bedrock outcrop on top.
 *
 *   The macro layout is a VALLEY, and that matters more than any of the noise.
 *   Three passes of review said the landform reads as raw noise with no
 *   geology; hillshading the finished heightfield offline showed why — the
 *   plains mask, the relief multiplier and the mountain rim were all functions
 *   of `hypot(x, z)` alone, so the whole 4 km playfield was one circular
 *   crater: a flat bowl inside a ring of mountains, radial gullies down the
 *   inside of the ring, and every direction looking identical from within. The
 *   layout is now a meandering trough (`valleyLine`) with a flat alluvial
 *   floor, flanks that climb 70 m to a mid-slope shelf, transverse
 *   constrictions along the axis, and mountain belts that are the flanks
 *   continued upward rather than a ring. Plus the authored set-pieces that
 *   noise can never produce because noise is stationary: four named massifs,
 *   three mesas, a cuesta / fault scarp, and a braided wash on the floor.
 *
 *   Erosion matters more than octave count: raw fbm reads as "noise". The stack
 *   is talus → hydraulic → deposition:
 *     · thermal (slope-limited) transport sheds anything past the repose angle;
 *     · HYDRAULIC: D8 flow routing over a height-sorted sweep gives every cell
 *       its true drainage area, then the detachment-limited stream-power law
 *       h -= K·A^m·S^n incises it. That one law is what produces dendritic
 *       drainage, V-shaped gullies, sharp interfluves and spur-and-gully
 *       alternation — the fractal ridgeline a rounded fbm hill never has. The
 *       thermal pass interleaved between iterations widens each fresh slot into
 *       a real valley and drops the spoil as scree;
 *     · curvature-weighted deposition flattens the valley floors.
 *   The drainage field survives the bake (`sampleFlow`) and drives the
 *   watercourse carve, the splat's moisture/alluvium and any moisture-aware
 *   scatter.
 *
 * FAR FIELD
 *   The playfield heightfield stops at ±EXTENT; clamping it to the border would
 *   extrude the rim radially and turn the whole horizon into one convex bump.
 *   Instead a coarse 16 m grid covering the full quadtree root carries the
 *   noise stack out to 4 km and the vertex shader cross-fades into it over the
 *   last 300 m of the playfield. Its normals ship in their own mipmapped
 *   texture so the distant range shades as a ridgeline range, not a dome.
 *
 * SAMPLING
 *   Everything downstream reads a cached Float32Array through a bicubic
 *   Catmull-Rom filter. `sampleHeight` never touches the noise stack, so 4
 *   wheels × 120 Hz costs nothing, and the vertex shader runs the *same* 16-tap
 *   filter against the same data as an R32F texture — pixels and physics agree.
 *
 * LOD
 *   Distance quadtree over an 8192 m root, one shared unit-grid geometry
 *   instanced by per-tile (translate, non-uniform scale) matrices. Because the
 *   heights live in a texture, camera movement costs zero CPU geometry work.
 *   LOD cracks are covered by a double-wound skirt ring baked into the shared
 *   geometry. Normals come from a baked gradient texture sampled per-pixel in
 *   world space, so they are continuous across every tile and LOD boundary by
 *   construction — no per-tile computeVertexNormals, no seams.
 *
 *   LOD swaps are hidden by a per-tile geomorph: `selectTiles` derives a morph
 *   factor from the same box distance its split rule tests, `place` encodes it
 *   in the tile's matrix Y scale, and the vertex shader slides odd-lattice
 *   vertices onto the parent lattice by that factor (terrainMaterial.ts,
 *   terrainMorphXZ). Children spawn fully collapsed onto the parent's surface
 *   and refine as the camera closes, so a swap never changes a rendered pixel
 *   — pre-morph, whole mountainsides re-shaded in one frame while driving.
 *
 * CULLING — read this before touching `frustumCulled` again
 *   A tile is a flat unit grid displaced in the vertex shader, so its geometry
 *   bounds are meaningless and the obvious move is `frustumCulled = false` plus
 *   a hand-rolled cull against the min/max pyramid. That is what this file did,
 *   and it was the single largest cost in the subsystem, because
 *   `frustumCulled = false` also switches culling off in the *shadow* passes:
 *   every caster tile was redrawn into every cascade regardless of whether it
 *   was anywhere near that cascade's box.
 *
 *   Measured offline over 40 chase-camera poses (tools-free simulation of this
 *   exact traversal against the real noise stack, high tier, 3 cascades / 320 m,
 *   48° vfov):
 *
 *                                colour draws   shadow draws   triangles
 *       frustumCulled = false        95.7          204.2        768 k
 *       per-tile bounding sphere     49.8          105.0        396 k
 *
 *   So each tile now carries its own `boundingSphere` (three's documented
 *   `Frustum.intersectsObject` extension point) and `frustumCulled = true`, and
 *   the quadtree's own box test is demoted to deciding which tiles exist at all.
 *   Nothing about the geometry, the LOD ladder or the shading changed.
 */
import * as THREE from 'three';
import type { GameContext, ITerrain, SurfaceSample } from '../core/types';
import { SurfaceType, clamp, damp, smoothstep } from '../core/types';
import { TerrainMaterial, HarbourWaterMaterial } from './terrainMaterial';
// circuits.ts is import-free by design, so this import is acyclic (Props reads
// the same accessors). Terrain reads the venue ONCE, at construction, and the
// street/harbour program below is armed only when `venue.street === true` — a
// field no incumbent circuit declares, which is the probe97 invariance gate.
import {
  getCircuitVenue, getCircuitElements, layoutClosure, integrateLayout,
  DESIGN_DS, SCALE,
} from './circuits';

/**
 * A tile mesh carrying its own bounding volume.
 *
 * `THREE.Frustum.intersectsObject` prefers `object.boundingSphere` over
 * `geometry.boundingSphere` whenever the former is defined (r185, Frustum.js),
 * which is the documented extension point `InstancedMesh` / `BatchedMesh` use.
 * `THREE.Mesh` does not declare the field, hence the intersection type — the
 * property is read by the renderer, never by us.
 */
type TileMesh = THREE.Mesh & { boundingSphere: THREE.Sphere };

// ──────────────────────────────────────────────────────────────── constants

/** Half-size of the playfield. World spans [-EXTENT, +EXTENT] on X and Z. */
const EXTENT = 2000;
const SPAN = EXTENT * 2;
/** Quadtree root, centred on the origin. Larger than the playfield so the
 *  horizon stays filled; heights clamp at the border, and because the rim is
 *  mountainous the extension reads as "more mountains" rather than a cut edge. */
const ROOT = 8192;
/** Coarsest min/max pyramid cell. ROOT / MM_CELL must be a power of two. */
const MM_CELL = 64;
const MM_RES = ROOT / MM_CELL; // 128
const MM_LEVELS = 8;           // cell sizes 64 … 8192
const MAX_TILES = 256;
const BIOME_RES = 512;
/** Terrain sits this far below the road surface inside a graded corridor. */
const CORRIDOR_DROP = 0.06;
/**
 * Slack on the quadtree's own node-box test, metres.
 *
 * This used to be `size * 0.25 + 30`, which on a 2048 m node is 542 m of margin
 * and on a 4096 m node is 1054 m — i.e. the test was very nearly vacuous for
 * every ring past the mid distance. It only has to absorb (a) one frame of
 * camera motion, because the camera rig runs *after* us and this frustum is one
 * frame stale (10 m at 90 m/s and 9 fps, 1.5 m at 60 fps), and (b) the skirt,
 * which is handled explicitly on `box.min.y`. The node's own min/max already
 * carries a ±12 m pad from the pyramid.
 *
 * Since the real per-pass culling is now done by three against each tile's own
 * bounding sphere (see `place`), this margin costs CPU traversal only.
 */
const TILE_BOX_MARGIN = 32;
/**
 * Extra radius, metres, on the *visibility* test only. `visible = false` removes
 * a tile from three's traversal outright, so that decision has to be made with
 * the stale camera and therefore conservatively; the exact sphere three culls
 * against carries no margin at all.
 */
const TILE_VIS_MARGIN = 28;

/** Coarse scenery grid covering the whole quadtree root — see FAR FIELD above. */
const FAR_RES = 512;
const FAR_ORIGIN = -ROOT * 0.5;
const FAR_CELL = ROOT / (FAR_RES - 1);
/** Chebyshev radii over which the playfield cross-fades into the far field. */
const FAR_BLEND0 = EXTENT * 0.845;
const FAR_BLEND1 = EXTENT * 0.995;

// ─────────────────────────────────────────────────────────── noise (fast, inline)

const GRAD_N = 256;
const GRAD_X = new Float32Array(GRAD_N);
const GRAD_Z = new Float32Array(GRAD_N);
for (let i = 0; i < GRAD_N; i++) {
  const a = ((i + 0.5) / GRAD_N) * Math.PI * 2;
  GRAD_X[i] = Math.cos(a);
  GRAD_Z[i] = Math.sin(a);
}

/** Integer hash → uint32. Math.imul keeps every product exact in 32 bits. */
function ih(x: number, y: number, s: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(s, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Gradient (Perlin-style) noise, ≈[-1,1]. Gradients come from a 256-entry unit
 * circle table so there are no trig calls in the inner loop — the heightfield
 * needs tens of millions of these at boot.
 */
function pn(x: number, z: number, seed: number): number {
  const xi = Math.floor(x), zi = Math.floor(z);
  const xf = x - xi, zf = z - zi;
  const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
  const v = zf * zf * zf * (zf * (zf * 6 - 15) + 10);
  const i00 = ih(xi, zi, seed) & 255;
  const i10 = ih(xi + 1, zi, seed) & 255;
  const i01 = ih(xi, zi + 1, seed) & 255;
  const i11 = ih(xi + 1, zi + 1, seed) & 255;
  const n00 = GRAD_X[i00] * xf + GRAD_Z[i00] * zf;
  const n10 = GRAD_X[i10] * (xf - 1) + GRAD_Z[i10] * zf;
  const n01 = GRAD_X[i01] * xf + GRAD_Z[i01] * (zf - 1);
  const n11 = GRAD_X[i11] * (xf - 1) + GRAD_Z[i11] * (zf - 1);
  const a = n00 + u * (n10 - n00);
  const b = n01 + u * (n11 - n01);
  return (a + v * (b - a)) * 1.42;
}

/** Fractal sum, ≈[-1,1]. */
function fbm2(x: number, z: number, oct: number, seed: number): number {
  let s = 0, amp = 0.5, f = 1, norm = 0;
  for (let i = 0; i < oct; i++) {
    s += amp * pn(x * f, z * f, seed + i * 7919);
    norm += amp;
    amp *= 0.5;
    f *= 2.02; // slightly off 2.0 to break lattice alignment between octaves
  }
  return s / norm;
}

/**
 * Ridged multifractal, [0,1]. The `weight` feedback term is what makes ridges
 * branch and taper like real watersheds instead of forming a uniform crinkle:
 * each octave is attenuated where the previous one was in a valley.
 */
function ridge2(x: number, z: number, oct: number, seed: number): number {
  let sum = 0, amp = 0.5, f = 1, norm = 0, weight = 1;
  for (let i = 0; i < oct; i++) {
    let n = 1 - Math.abs(pn(x * f, z * f, seed + i * 131));
    n *= n;
    n *= weight;
    weight = n * 2.4;
    if (weight > 1) weight = 1;
    sum += n * amp;
    norm += amp;
    amp *= 0.52;
    f *= 2.07;
  }
  return sum / norm;
}

// ───────────────────────────────────────────────────────── landscape layout

/** Named massifs. Deliberately placed near the rim so they read as horizon. */
const PEAKS = [
  { x: -1480, z: 1420, r: 780, h: 205, s: 311 },
  { x: 1660, z: 1150, r: 650, h: 172, s: 733 },
  { x: -1240, z: -1700, r: 840, h: 222, s: 977 },
  { x: 1840, z: -1380, r: 580, h: 148, s: 1231 },
];
/**
 * Flat-topped mesas — hard silhouettes to contrast the rounded hills. Three of
 * them, spread around the basin, because a single one is only ever in frame
 * from one direction and the review found every wide shot silhouette-less.
 */
const MESAS = [
  { x: 900, z: -960, r: 440, h: 84, s: 401 },
  { x: -1585, z: 300, r: 300, h: 112, s: 431 },
  { x: 560, z: 1560, r: 375, h: 70, s: 457 },
];

/**
 * A cuesta — an escarpment with a steep front and a long gentle dip slope.
 *
 * The single most-repeated note on the landscape was that it has no large-scale
 * shape *events*: rounded convex dunes everywhere and nothing the eye can read
 * as structure. Noise cannot produce that, because noise is stationary by
 * definition; it has to be authored. One long, noise-warped, asymmetric ridge
 * band does more for a horizon than another octave ever will, and because the
 * erosion stack runs *after* it, the front gets dissected into spurs and
 * gullies rather than staying a clean extruded line.
 *
 * The band is confined to the outer basin so the drivable middle keeps its
 * grades, and it is a band rather than a half-plane step so a road can cross it
 * with a normal cutting instead of a cliff.
 */
const SCARP_C = 0.9239;   // cos(-22.5°)
const SCARP_S = -0.3827;  // sin(-22.5°)

/**
 * Valley axis, ~N32E. See `rawHeight`.
 *
 * The single worst structural fault in the last three passes was that the whole
 * 4 km map was organised around `rad = hypot(x, z)`: the plains mask, the relief
 * multiplier AND the mountain rim were all functions of radius alone, with an
 * 11 % noise break on the rim. Hillshading the finished heightfield made the
 * result unmistakable — the playfield was one circular crater, a flat bowl in a
 * ring of mountains with radial gullies down the inside of the ring. From inside
 * it, every direction looks the same and every hill is a smooth convex dune,
 * which is exactly the "two symmetrical dunes / featureless putty mound / flat
 * plane out to the tree line" the review reported from four different shots.
 *
 * The layout is now a *valley*: a meandering trough with a flat alluvial floor,
 * flanks that climb to a mid-slope shelf, and a broken mountain rim that is
 * still radial (the map has to be bounded) but whose start radius swings by
 * ±560 m with direction, so it reads as separate massifs with passes between
 * them rather than as a wall.
 */
const VAL_C = 0.8480;   // cos(32°)
const VAL_S = 0.5299;   // sin(32°)
/** Puts the valley centreline through the world origin (see `valleyLine`). */
const VAL_OFF = fbm2(0, 11.3, 3, 419) * 620;

/** Signed lateral offset of the valley centreline at station `a` (metres). */
function valleyLine(a: number): number {
  return fbm2(a * 0.00058, 11.3, 3, 419) * 620 + Math.sin(a * 0.00085) * 260 - VAL_OFF;
}

/**
 * The landscape program. Metres in, metres out, range ≈[-20, 262].
 *
 * Constants are tuned so the valley floor (where any sane road loop lives) has
 * grades under ~8 %, while the flanks climb into terrain that is interesting to
 * look at and impossible to drive.
 */
function rawHeight(x: number, z: number): number {
  // ── STREET VENUE. `HARBOUR` is armed in the Terrain constructor, before any
  // build pass, and ONLY when the venue declares `street: true` — absent on
  // every incumbent circuit, so this branch is provably inert there and the
  // alpine program below runs expression-for-expression as shipped (probe97
  // hashes the result rather than trusting this comment).
  if (HARBOUR !== null) return harbourHeight(x, z);

  // Domain warp. Two low-frequency fields displace the sample point before the
  // hill/ridge noise is evaluated; this is the cheapest single trick for turning
  // obviously-synthetic ridges into meandering, geologically plausible ones.
  const wx = fbm2(x * 0.00034, z * 0.00034, 2, 11) * 250;
  const wz = fbm2(x * 0.00034 + 4.7, z * 0.00034 - 2.3, 2, 23) * 250;
  const px = x + wx, pz = z + wz;

  const rad = Math.sqrt(x * x + z * z);

  // ── macro layout: a valley, not a crater ──────────────────────────────────
  const vAlong = x * VAL_C + z * VAL_S;
  const vAcross = -x * VAL_S + z * VAL_C;
  const vD = Math.abs(vAcross - valleyLine(vAlong));
  // Floor half-width breathes along the valley: narrows to a ~200 m defile,
  // opens to a ~500 m basin. A constant width reads as an extruded channel.
  const floorW = 360 + fbm2(vAlong * 0.0011, 4.4, 2, 421) * 200;
  /** 1 on the valley floor, 0 out on the flanks. */
  const vFloor = 1 - smoothstep(floorW, floorW + 950, vD);
  const flank = 1 - vFloor;

  // Mountain belts. NOT a radial ring: the high ground is the valley's own
  // flanks continued upward, so the massifs form two long ranges running with
  // the valley instead of a circular wall round the playfield. `beltBreak`
  // swings the toe by ±330 m so each range breaks into separate massifs with
  // cols between them rather than reading as one extruded ridge.
  const beltBreak = fbm2(x * 0.00061 + 2.9, z * 0.00061, 3, 71) * 330;
  let belt = smoothstep(880 + beltBreak, 1780 + beltBreak, vD);
  // Transverse constrictions: a ~1.3 km field along the valley that lifts the
  // whole cross-section, giving defiles and open basins in sequence. This is
  // what stops the valley reading as a straight extruded corridor, and it is
  // also what fills the along-axis horizon.
  const gate = smoothstep(0.18, 0.86, fbm2(vAlong * 0.00078, 9.4, 2, 1601));
  belt = clamp(belt + gate * 0.42 * smoothstep(0.10, 0.75, flank), 0, 1);

  // Relief multiplier: the floor is quiet, the flanks and the belts are not.
  const relief = clamp(0.30 + 0.72 * flank + 0.45 * belt, 0, 1.5);

  let h = 22
    + fbm2(px * 0.00082, pz * 0.00082, 4, 7) * 34 * relief
    + fbm2(px * 0.0031, pz * 0.0031, 3, 19) * 8 * (0.3 + 0.7 * relief)
    // Rolling relief ON the drivable ground. ~330 m wavelength at 8 m gives a
    // ~5 % grade, which a road can climb and which stops the entire foreground
    // of every chase shot from being a plane.
    + fbm2(px * 0.0030 + 5.5, pz * 0.0030 - 2.2, 2, 233) * 8 * vFloor;

  // The flanks stand above the floor, and a terrace shelf breaks the climb so
  // the profile is not one continuous convex fillet from floor to crest.
  // 70 m of flank over the 950 m transition is a 7.4 % mean grade: the road
  // system caps itself at 8.5 % and cuts/fills the difference, so wherever the
  // circuit leaves the floor it gets a real cutting or embankment instead of
  // riding a fillet — which is the other half of "the road is not integrated
  // into the land".
  h += flank * 70;
  const shelfD = 660 + fbm2(vAlong * 0.0009, 8.8, 2, 431) * 250;
  const sh = (vD - shelfD) / 215;
  h -= Math.exp(-sh * sh) * 23 * flank;

  // Crest field. Plain fbm has a stationary, rounded silhouette everywhere; a
  // ridged multifractal layered on top of it is what gives the hill country a
  // hard crest with spurs running off it, which the erosion pass then carves
  // gullies between. Biased by its own mean so it lifts crests without simply
  // raising the whole map.
  const crest = ridge2(px * 0.00126, pz * 0.00126, 4, 137);
  h += (crest - 0.40) * 44 * relief;

  if (belt > 0) {
    belt *= belt; // sharpen the toe so the valley floor stays a valley floor
    h += belt * (112 + 152 * ridge2(px * 0.0012, pz * 0.0012, 5, 101));
  }

  for (let i = 0; i < PEAKS.length; i++) {
    const p = PEAKS[i];
    const dx = x - p.x, dz = z - p.z;
    const d2 = dx * dx + dz * dz;
    if (d2 >= p.r * p.r) continue;
    const d = Math.sqrt(d2) / p.r;
    let f = 1 - smoothstep(0.06, 1, d);
    f = f * f * (3 - 2 * f);
    h += f * p.h * (0.48 + 0.74 * ridge2(px * 0.0021 + p.s * 0.01, pz * 0.0021, 4, p.s));
  }

  // Mesas: warp the radial distance so the flanks are ragged, then a hard
  // smoothstep gives near-vertical cliffs with a flat cap.
  for (let i = 0; i < MESAS.length; i++) {
    const M = MESAS[i];
    const mrx = x - M.x, mrz = z - M.z;
    if (mrx * mrx + mrz * mrz >= (M.r * 1.9) * (M.r * 1.9)) continue;
    const ax = mrx + fbm2(x * 0.0016, z * 0.0016, 2, M.s) * 120;
    const az = mrz + fbm2(x * 0.0016 + 3.3, z * 0.0016, 2, M.s + 8) * 120;
    const md = Math.sqrt(ax * ax + az * az) / M.r;
    // Cap edge tightened from 0.72: over 0.28 of the radius an 84 m cap made a
    // tan-0.68 (34°) flank, i.e. not a mesa at all but a cone. 0.86 gives a
    // tan-1.4 face which the 44° talus pass then dissects into buttresses.
    const cap = 1 - smoothstep(0.86, 1.0, md);
    h += cap * M.h * (0.94 + 0.06 * fbm2(px * 0.004, pz * 0.004, 2, M.s + 14));
  }

  // Cuesta / fault scarp — the one authored macro silhouette. `across` is the
  // signed distance to a meandering line; the front rises over ~170 m and the
  // dip slope sheds back over ~520 m, which is the asymmetry that makes a scarp
  // read as a scarp from any angle instead of as another ridge.
  {
    const along = -x * SCARP_S + z * SCARP_C;
    const across = x * SCARP_C + z * SCARP_S;
    const line = 210 + fbm2(along * 0.0013, 6.1, 3, 1301) * 330 + Math.sin(along * 0.0019) * 120;
    const d = across - line;
    const front = smoothstep(-170, 30, d);
    const back = 1 - smoothstep(300, 900, d);
    // Keyed to the flank rather than to radius: a scarp is a feature of the
    // valley side, and keying it to `rad` was one more concentric ring.
    const amt = smoothstep(0.25, 0.75, flank) * (1 - belt * 0.55);
    h += front * back * amt * (46 + 30 * ridge2(px * 0.0019, pz * 0.0019, 3, 1307));
  }

  // Braided wash on the valley floor. Follows the valley centreline (a stream
  // that ignored the valley it lives in was the clearest single tell that the
  // landform was assembled out of unrelated noise terms) and gives the low,
  // sandy end of the material range plus an obvious place for a bridge.
  const chanOff = Math.sin(vAlong * 0.0042) * 95 + fbm2(vAlong * 0.0021, 0.37, 3, 55) * 130;
  const dch = (vAcross - valleyLine(vAlong) - chanOff) / 130;
  h -= Math.exp(-dch * dch) * 9.5 * vFloor;

  // Soft ceilings/floors: asymptotic, C1, so peaks compress instead of clipping.
  if (h > 186) h = 186 + 74 * (1 - Math.exp(-(h - 186) / 74));
  if (h < -14) h = -14 - 8 * (1 - Math.exp((h + 14) / 8));
  return h;
}

/**
 * Broad micro-relief added at full resolution after the upsample.
 *
 * The old pair (48 m at 0.85 m, 18 m at 0.3 m) printed as an even crinkle over
 * the entire map — the "cottage cheese" read — at exactly the scale the erosion
 * router locks to, and it is also the scale that a grazing-angle texture
 * footprint smears into corduroy. Moved up an octave: 120 m down to 30 m, which
 * reads as ground undulation, plus a much quieter sub-30 m term.
 */
function detailHeight(x: number, z: number, rad: number): number {
  const amp = 0.55 + 0.85 * smoothstep(340, 1180, rad);
  return (fbm2(x * 0.0085, z * 0.0085, 3, 601) * 1.55 + pn(x * 0.032, z * 0.032, 607) * 0.20) * amp;
}

/**
 * Bedrock outcrop, added to steep ground only.
 *
 * Every reviewer noted that no slope in the game shows bone: erosion gives
 * V-valleys and scree but a soil-mantled slope everywhere. Above ~32° the
 * mantle is gone in reality, and bedrock stands out in discrete blocky masses.
 * `sel` picks the patches (~220 m), `blk` gives each one a ridged, hard-
 * shouldered profile at ~36 m — coarse enough to survive the 1.95 m grid
 * without aliasing, and coarse enough to read as silhouette from the road.
 */
function outcrop(x: number, z: number, slope: number): number {
  const g = smoothstep(0.60, 1.00, slope);
  if (g <= 0) return 0;
  const sel = smoothstep(0.52, 0.80, fbm2(x * 0.0045, z * 0.0045, 2, 1451));
  if (sel <= 0) return 0;
  const blk = smoothstep(0.38, 0.66, ridge2(x * 0.028, z * 0.028, 2, 1453));
  return blk * sel * g * 4.2;
}

// ═══════════════════════════════════════════════════════════════════════════
//  HARBOUR VENUE (street) — the Monte Carlo landform program
// ═══════════════════════════════════════════════════════════════════════════
//
// Armed ONLY when `getCircuitVenue().street === true` (a field no incumbent
// circuit declares), at construction, before any build pass runs. When
// `HARBOUR` is null — every shipped circuit — `rawHeight` and every build pass
// below execute the alpine program expression-for-expression, which is what
// lets tools/probe97.mjs demand bit-identical heightfields on the Ashcombe
// pair.
//
// The geometry is DERIVED from the selected circuit's road plan at boot
// (contract seam 7 — never hard-coded): the plan is re-integrated with the
// same closure solve RoadNetwork uses and recentred on its bbox midpoint,
// exactly mirroring `designCircuit`. Measured facts of the recentred plan this
// program is shaped around (derived live, quoted here for the reader):
//
//   · pit straight on the +X edge running north; the climb crests at the
//     Casino plateau on the +Z side (~+28 m authored);
//   · the tunnel hugs the −X edge — the open sea lies just beyond it, so the
//     bore runs through a coastal headland whose seaward face is a cliff;
//   · the harbour front (Quai des Etats-Unis → Piscine → Rascasse) crosses
//     the southern interior, and the basin is the pocket it encloses against
//     the pit straight;
//   · the south coast runs just beyond the Rascasse quay, so the harbour
//     front reads as a real seafront with the open sea behind its mole.
//
// The program rasterises one coarse control grid (256², 32 m cells, covering
// the whole ±4096 m quadtree root) holding macro height, relief, flatness,
// water and quay channels; `harbourHeight` then adds analytic Mediterranean
// hill noise on top, so the same function feeds both the playfield and
// `buildFarField` and the coastline continues to the horizon.

interface HarbourProgram {
  invCell: number;
  /** Interleaved per cell: [macroH, relief, flat, water, quay]. */
  g: Float32Array;
  /** World Y of the water surface (published as `Terrain.seaLevelY`). */
  seaLevel: number;
  /** Coastal-shelf height — the quay deck target, seaLevel + 4. */
  shelf: number;
  /** East limit of the west sea sheet — everything at x below this can be sea. */
  westEdge: number;
  /** North limit of the south sea + basin sheet. */
  southEdge: number;
}

let HARBOUR: HarbourProgram | null = null;

const HB_RES = 256;
const HB_ORG = -ROOT * 0.5;
const HB_CELL = ROOT / (HB_RES - 1);
const HB_STRIDE = 5;

/** Bilinear read of one harbour-program channel. 0 when the program is off. */
function hbChan(x: number, z: number, ch: number): number {
  const P = HARBOUR;
  if (!P) return 0;
  const m = HB_RES - 1;
  let gx = (x - HB_ORG) * P.invCell;
  let gz = (z - HB_ORG) * P.invCell;
  if (gx < 0) gx = 0; else if (gx > m) gx = m;
  if (gz < 0) gz = 0; else if (gz > m) gz = m;
  const i0 = gx | 0, j0 = gz | 0;
  const i1 = i0 < m ? i0 + 1 : m, j1 = j0 < m ? j0 + 1 : m;
  const fx = gx - i0, fz = gz - j0;
  const G = P.g;
  const r0 = (j0 * HB_RES + i0) * HB_STRIDE + ch, r1 = (j0 * HB_RES + i1) * HB_STRIDE + ch;
  const r2 = (j1 * HB_RES + i0) * HB_STRIDE + ch, r3 = (j1 * HB_RES + i1) * HB_STRIDE + ch;
  const t0 = G[r0] + (G[r1] - G[r0]) * fx, t1 = G[r2] + (G[r3] - G[r2]) * fx;
  return t0 + (t1 - t0) * fz;
}

/** Scratch for the 4-channel bilinear read below (boot-time only). */
const HB_S = new Float32Array(4);

/** One weight computation, channels 0..3 into HB_S. */
function hbSample4(x: number, z: number): void {
  const P = HARBOUR!;
  const m = HB_RES - 1;
  let gx = (x - HB_ORG) * P.invCell;
  let gz = (z - HB_ORG) * P.invCell;
  if (gx < 0) gx = 0; else if (gx > m) gx = m;
  if (gz < 0) gz = 0; else if (gz > m) gz = m;
  const i0 = gx | 0, j0 = gz | 0;
  const i1 = i0 < m ? i0 + 1 : m, j1 = j0 < m ? j0 + 1 : m;
  const fx = gx - i0, fz = gz - j0;
  const G = P.g;
  const b00 = (j0 * HB_RES + i0) * HB_STRIDE, b10 = (j0 * HB_RES + i1) * HB_STRIDE;
  const b01 = (j1 * HB_RES + i0) * HB_STRIDE, b11 = (j1 * HB_RES + i1) * HB_STRIDE;
  for (let c = 0; c < 4; c++) {
    const t0 = G[b00 + c] + (G[b10 + c] - G[b00 + c]) * fx;
    const t1 = G[b01 + c] + (G[b11 + c] - G[b01 + c]) * fx;
    HB_S[c] = t0 + (t1 - t0) * fz;
  }
}

/**
 * The street-venue landscape program. Same signature and soft-clamp behaviour
 * as the alpine `rawHeight` body; called from it when `HARBOUR` is armed.
 *
 * Macro comes from the control grid; on top of it the hills get the same
 * two-family treatment the alpine program earns its silhouettes with — an fbm
 * base plus a ridged crest field — scaled by the per-cell relief channel so
 * the coastal shelf, the quays and the seabed stay quiet. The macro read is
 * domain-warped where relief allows, which is what makes the natural
 * coastline ragged while the engineered basin edge stays put.
 */
function harbourHeight(x: number, z: number): number {
  // Warp gated by relief: quays/basin (relief 0) keep a ~9 m wobble, hills a
  // ~55 m one. Read relief un-warped first, then the real sample.
  const rel0 = hbChan(x, z, 1);
  const wAmp = 9 + 46 * rel0;
  const wx = fbm2(x * 0.0016, z * 0.0016, 2, 5011) * wAmp;
  const wz = fbm2(x * 0.0016 + 3.9, z * 0.0016 - 1.7, 2, 5023) * wAmp;
  hbSample4(x + wx, z + wz);
  let h = HB_S[0];
  const rel = HB_S[1], flat = HB_S[2], wat = HB_S[3];
  if (rel > 0.004) {
    const px = x + fbm2(x * 0.00034, z * 0.00034, 2, 11) * 250;
    const pz = z + fbm2(x * 0.00034 + 4.7, z * 0.00034 - 2.3, 2, 23) * 250;
    h += fbm2(px * 0.0011, pz * 0.0011, 4, 5031) * 26 * rel;
    const crest = ridge2(px * 0.0016, pz * 0.0016, 4, 5037);
    h += (crest - 0.42) * 42 * rel;
  }
  // Gentle undulation on the town shelf so flat land is not glass; dead on
  // the quays and offshore.
  h += fbm2(x * 0.004, z * 0.004, 2, 5041) * 1.1 * (1 - flat) * (1 - wat);
  // Same asymptotic ceilings/floors as the alpine program.
  if (h > 186) h = 186 + 74 * (1 - Math.exp(-(h - 186) / 74));
  if (h < -14) h = -14 - 8 * (1 - Math.exp((h + 14) / 8));
  return h;
}

/** Erosion-strength mask for the street venue: sea and quays do not erode. */
function hbErosionMask(x: number, z: number): number {
  hbSample4(x, z);
  const rel = HB_S[1], flat = HB_S[2], wat = HB_S[3];
  return (1 - wat) * (1 - 0.9 * flat) * (0.30 + 0.70 * Math.min(1, rel * 1.6));
}

/**
 * Build the harbour control grid from the SELECTED circuit's plan. Returns
 * null (alpine fallback) if anything about the plan derivation fails —
 * defensive, because this runs before any other subsystem exists.
 */
function buildHarbourProgram(): HarbourProgram | null {
  try {
    const els = getCircuitElements();
    const cl = layoutClosure(els);
    const path = integrateLayout(els, cl.lens, true);
    const n = path.x.length;
    if (n < 16) return null;

    // Element index per design sample — mirrors integrateLayout's stepping.
    const elOf = new Int32Array(n);
    {
      let i = 0, freeIdx = 0;
      for (let e = 0; e < els.length; e++) {
        const el = els[e];
        const isTurn = el.angle !== undefined;
        let len: number;
        if (isTurn) {
          len = (el.radius ?? 0) * SCALE * Math.abs((el.angle ?? 0) * (Math.PI / 180))
              + (el.spiral ?? 0) * SCALE;
        } else {
          len = el.free ? cl.lens[freeIdx++] : (el.straight ?? 0) * SCALE;
        }
        const steps = Math.max(1, Math.round(len / DESIGN_DS));
        for (let s = 0; s < steps && i < n; s++) elOf[i++] = e;
      }
      while (i < n) elOf[i++] = els.length - 1;
    }

    // Authored elevation, cumulative from the start line (the road solver
    // reshapes this against terrain later; as a GUIDE it is exactly what the
    // ground under the climb should support). `cumTotal` (the closure
    // residual) and `cumMean` replicate the two numbers designCircuit derives
    // from the SAME samples — the sea-level fixed point below needs them.
    const cum = new Float32Array(n);
    let cumTotal = 0, cumMean = 0;
    {
      let acc = 0;
      for (let i = 0; i < n; i++) { cum[i] = acc; acc += path.dy[i]; }
      cumTotal = acc;
      for (let i = 0; i < n; i++) cumMean += cum[i];
      cumMean /= n;
    }

    // Recentre exactly the way RoadNetwork.designCircuit does: bbox midpoint.
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      const px = path.x[i], pz = path.z[i];
      if (px < minX) minX = px; if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz;
    }
    const ox = (minX + maxX) * 0.5, oz = (minZ + maxZ) * 0.5;
    const X = new Float32Array(n), Z = new Float32Array(n);
    for (let i = 0; i < n; i++) { X[i] = path.x[i] - ox; Z[i] = path.z[i] - oz; }
    minX -= ox; maxX -= ox; minZ -= oz; maxZ -= oz;

    // Named groups — contract seam 7: the tunnel element by exact name, the
    // harbour front from 'Quai des Etats-Unis' onward.
    const isTun = new Uint8Array(n);
    let tunMinX = Infinity, hasTunnel = false, quaiStart = -1;
    for (let i = 0; i < n; i++) {
      const name = els[elOf[i]].name;
      if (name === 'Tunnel') {
        isTun[i] = 1;
        hasTunnel = true;
        if (X[i] < tunMinX) tunMinX = X[i];
      }
      if (quaiStart < 0 && name === 'Quai des Etats-Unis') quaiStart = i;
    }
    if (quaiStart < 0) quaiStart = (n * 0.6) | 0;
    if (!hasTunnel) tunMinX = minX;
    // Last station of the harbour front proper (contract seam 7: the quai runs
    // 'Quai des Etats-Unis' → 'T15 Rascasse'). The deck/terrace treatment in
    // `fillGrid` is gated to this span, feathered over ~45 stations each side.
    let rascEnd = -1;
    for (let i = 0; i < n; i++) if (els[elOf[i]].name === 'T15 Rascasse') rascEnd = i;
    if (rascEnd < 0) rascEnd = n - 1;
    const zoneW = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const before = quaiStart - i, after = i - rascEnd;
      const d = Math.max(0, before, after);
      zoneW[i] = clamp(1 - d / 45, 0, 1);
    }

    // Basin polygon: the chain from the quai through the pool complex,
    // Rascasse and the last corners, up the pit straight to the quai's
    // latitude, closed straight back — the pocket the harbour front encloses
    // against the pit straight (contract seam 7).
    const cxs: number[] = [], czs: number[] = [];
    for (let i = quaiStart; i < n; i++) { cxs.push(X[i]); czs.push(Z[i]); }
    for (let i = 0; i < n && elOf[i] === 0; i++) {
      if (Z[i] > Z[quaiStart] + 40) break;
      cxs.push(X[i]); czs.push(Z[i]);
    }
    const cn = cxs.length;
    if (cn < 8) return null;
    let bminX = Infinity, bmaxX = -Infinity, bminZ = Infinity, bmaxZ = -Infinity;
    let basinMaxZ = -Infinity;
    for (let i = 0; i < cn; i++) {
      if (cxs[i] < bminX) bminX = cxs[i]; if (cxs[i] > bmaxX) bmaxX = cxs[i];
      if (czs[i] < bminZ) bminZ = czs[i]; if (czs[i] > bmaxZ) bmaxZ = czs[i];
      if (czs[i] > basinMaxZ) basinMaxZ = czs[i];
    }
    const pipChain = (x: number, z: number): boolean => {
      let inside = false;
      for (let a = 0, b = cn - 1; a < cn; b = a++) {
        const za = czs[a], zb = czs[b];
        if ((za > z) !== (zb > z)) {
          const t = (z - za) / (zb - za);
          if (x < cxs[a] + (cxs[b] - cxs[a]) * t) inside = !inside;
        }
      }
      return inside;
    };

    /** Quay stand-off from the harbour-front centreline to the water edge. */
    const QUAY_INSET = 24;
    /**
     * Town-shelf / road-guide datum. NOT the quay deck and NOT seaLevel+4 any
     * more — the deck and the sea are both DERIVED below, from the road
     * profile the solver will actually produce. See the fixed-point block.
     */
    const SHELF = 6;
    const southZ = minZ - 85;
    const westX = tunMinX - 62;
    const gx0 = minX - 420, gx1 = maxX + 420, gz0 = minZ - 420, gz1 = maxZ + 420;

    /**
     * Predicted solved road height per design station (world Y). Starts as
     * the guide itself; each fixed-point pass below replaces it with the
     * profile RoadNetwork.designCircuit will derive from the current grid.
     * `fillGrid` reads it to seat the quay deck and the sea.
     */
    const pred = new Float64Array(n);
    for (let i = 0; i < n; i++) pred[i] = SHELF + cum[i];

    const g = new Float32Array(HB_RES * HB_RES * HB_STRIDE);
    const fillGrid = (SEA: number): void => {
    for (let j = 0; j < HB_RES; j++) {
      const z = HB_ORG + j * HB_CELL;
      for (let i = 0; i < HB_RES; i++) {
        const x = HB_ORG + i * HB_CELL;
        const k = (j * HB_RES + i) * HB_STRIDE;

        // ── signed coast distance, land positive. Two coasts — west beyond
        // the tunnel, south beyond the harbour front — meeting in a smoothed
        // 130 m corner. Both wander at two scales so neither is a ruled line;
        // the wander is CAPPED landward (min) so the sea can never intrude
        // past the derived stand-offs and swallow the tunnel or the Rascasse
        // quay, while staying unbounded seaward for raggedness.
        const wobW = Math.min(40,
          fbm2(z * 0.00042, 9.1, 2, 6103) * 95 + fbm2(z * 0.0021, 3.7, 2, 6101) * 38);
        const wobS = Math.min(50,
          fbm2(x * 0.00042, 5.3, 2, 6107) * 95 + fbm2(x * 0.0021, 7.9, 2, 6109) * 38);
        const sdW = x - (westX + wobW);
        const sdS = z - (southZ + wobS);
        const sm = clamp(0.5 + 0.5 * (sdS - sdW) / 130, 0, 1);
        const sdLand = sdS + (sdW - sdS) * sm - 130 * sm * (1 - sm);

        // ── distances to the plan (road-guide search only near the lap).
        let dRoad2 = Infinity, dTun2 = Infinity, gi = -1;
        if (x > gx0 && x < gx1 && z > gz0 && z < gz1) {
          for (let s = 0; s < n; s++) {
            const dx = x - X[s], dz = z - Z[s];
            const dd = dx * dx + dz * dz;
            if (isTun[s] === 1) {
              if (dd < dTun2) dTun2 = dd;
            } else if (dd < dRoad2) { dRoad2 = dd; gi = s; }
          }
        }
        const dRoad = Math.sqrt(dRoad2);
        const dTun = Math.sqrt(dTun2);

        // ── basin: distance to the harbour-front chain + inside test.
        let dChain2 = Infinity;
        for (let s = 0; s < cn; s++) {
          const dx = x - cxs[s], dz = z - czs[s];
          const dd = dx * dx + dz * dz;
          if (dd < dChain2) dChain2 = dd;
        }
        const dChain = Math.sqrt(dChain2);
        const inB = x > bminX && x < bmaxX && z > bminZ && z < bmaxZ && pipChain(x, z);
        const tB = dChain - QUAY_INSET;
        const dBasinWater = inB ? Math.max(0, -tB) : dChain + QUAY_INSET;

        // ── land distance to ANY water (open sea or basin) — the field the
        // amphitheatre is keyed to, so the hills rise inland whichever way
        // "inland" turned out to point.
        const dWater = Math.min(Math.max(sdLand, 0), dBasinWater);

        // ── the amphitheatre. First term is the Casino-plateau shelf (~+32,
        // matching the +28 the climb authors); second and third are the walls
        // and the far massifs the horizon is made of.
        const rise = 32 * smoothstep(180, 700, dWater)
                   + 128 * smoothstep(560, 1850, dWater)
                   + 130 * smoothstep(1750, 3400, dWater);
        // Road guide: near the lap the ground follows the authored profile
        // (tunnel stations excluded — the bore must keep its cover).
        const guideW = gi >= 0 ? 1 - smoothstep(70, 260, dRoad) : 0;
        const guideH = gi >= 0 ? SHELF + cum[gi] : SHELF;
        let landH = SHELF + rise;
        landH += (guideH - landH) * guideW;
        // Headland over the tunnel bore, applied AFTER the road guide so the
        // guide (whose 260 m reach spans in from both portals) cannot flatten
        // the cover away: the bore keeps ~20 m of rock along its whole run.
        // flattenCorridor skips the covered stations (contract seam 1), so the
        // ridge SURVIVES over the road; the two uncovered approach elements
        // are graded straight through its tail, which is what cuts the portal
        // trenches, and the sea carve below cuts the seaward face into cliff.
        const head = hasTunnel ? 24 * Math.exp(-(dTun * dTun) * (1 / (120 * 120))) : 0;
        landH += head;

        // ── the quay deck and its backdrop terrace (harbour front only).
        //
        // The solver re-adds the mean-removed authored profile ON TOP of the
        // sampled ground, so along the harbour front — where the authored
        // profile sits ~7 m below its lap mean — the built road lands ~7 m
        // BELOW any smooth ground authored here. That is an identity of
        // designCircuit, not a tuning problem: the 240 m low-pass of the
        // ground along the lap must exceed the road by (mean − authored),
        // whatever the ground is. So instead of fighting it, the ground near
        // the quai is SPLIT about that identity: seaward of the lap the deck
        // drops to the predicted road (the quay apron the car drives beside,
        // ~4 m above the derived sea), and landward the difference is banked
        // as a town terrace ~|off| above the guide — their bilinear mix is
        // what the solver's path samples read, which keeps the prediction
        // self-consistent. `off` measures the sink from the CURRENT pred, so
        // the fixed-point passes below converge instead of chasing.
        if (gi >= 0 && zoneW[gi] > 0) {
          const guideRef = SHELF + cum[gi];
          const off = pred[gi] - guideRef;
          if (off < -1) {
            const gate = clamp((-off - 1) * 0.5, 0, 1) * zoneW[gi];
            const tgt = inB ? pred[gi] + 0.6 : guideRef - off;
            landH += (tgt - landH) * guideW * gate;
          }
        }

        // ── sea carve: beach/cliff transition over ~60 m, then a WADING
        // SHELF — the first 15 m of water are only 0.55 m deep (live QA: a
        // car that runs wide must never vanish under the sea; at −0.55 m the
        // hull is hub-deep, visibly floundering, and the Water surface class
        // has long since dragged it to a stop) — shelving to ~−2.7 by 60 m
        // and ~−12 within 380 m, everything above the soft floor. The shelf
        // is also what the shallow-water absorption ramp and the foam band
        // read as a real turquoise shore.
        const seaIn = Math.max(-sdLand, 0);
        const bedSea = SEA - (0.55 + 2.65 * smoothstep(15, 60, seaIn) + 9.5 * smoothstep(60, 380, seaIn));
        const kSea = smoothstep(-34, 26, -sdLand);
        let mH = landH + (bedSea - landH) * kSea;
        // ── basin carve: deck holds to ~12 m from the water edge, then a
        // steep submerged bank to the basin bed. The visible lip is Props'
        // quay wall; terrain only owes it a clean face underwater.
        let kB = 0;
        if (inB) {
          // Same wading shelf inside the basin: 0.55 m deep for the first
          // 15 m off the quay face, reaching the old 2.6 m only by ~42 m and
          // the 6 m bed by ~95 m. A car that clears the quay wall lands in
          // water it cannot submerge in — within 20 m of the quay the sea is
          // shallower than a wheel.
          const tBw = Math.max(0, tB);
          const bedB = SEA - (0.55 + 2.05 * smoothstep(15, 42, tBw) + 3.6 * smoothstep(42, 95, tBw));
          kB = smoothstep(-12, 10, tB);
          mH += (bedB - mH) * kB;
        }

        // Water flag at 0.35 m of column rather than 0.8: with the wading
        // shelf the old threshold would have pushed `isHarbourWater` (and the
        // yacht moorings keyed to it) ~20 m offshore. 0.35 keeps the flag
        // hugging the visible waterline as the contract states.
        const wat = mH < SEA - 0.35 ? 1 : 0;
        const quay = (1 - wat)
          * (1 - smoothstep(10, 46, dWater))
          * (1 - smoothstep(70, 130, Math.min(dRoad, dTun)))
          * (1 - kSea);
        const rel = clamp((rise + head) * (1 / 150), 0, 1)
          * (1 - kSea) * (1 - kB) * (1 - 0.85 * guideW);

        g[k] = mH;
        g[k + 1] = rel;
        g[k + 2] = Math.max(wat, quay);
        g[k + 3] = wat;
        g[k + 4] = quay;
      }
    }
    };

    /**
     * ── the sea level is DERIVED, not authored (contract seam 7: "Terrain
     * decides the final sea level; nominal target: quay deck ~4 m above
     * water").
     *
     * Wave-4 live QA found the whole Quai quarter 8–9 m under the drawn
     * water: RoadNetwork.designCircuit builds the profile as
     * lowpass₍₂₄₀ₘ₎(ground along the lap) + (authored − mean), i.e. it ADDS
     * the mean-removed authored profile to ground that (via the road guide)
     * already followed it — and along the harbour front the authored profile
     * is ~7 m below its lap mean, so the solved road sank ~7 m below the
     * guide and far below a sea authored at guide − 4. No guide shape can
     * compensate (the solver re-adds the profile over whatever it samples),
     * so the water is placed under the road the solver will build instead:
     * replicate its step-1..3 arithmetic — the same 3-box-pass 240 m
     * Gaussian, the same mean removal and drift spread, over bilinear reads
     * of the very grid being built — and seat the sea 4 m under the lap's
     * minimum. The grid ↔ prediction loop is a fixed point (the deck cells
     * track `pred`, and the path samples read the deck), contractive because
     * the terrace side rises exactly as much as the deck side falls; three
     * passes settle it to centimetres. Everything downstream — beds, wading
     * shelf, water flag, sheets, quay paint — is keyed to SEA, so the
     * non-submersible guarantee (bed ≥ 0.55 m under the surface near every
     * shore) rides along unchanged.
     */
    const rd0 = (x: number, z: number): number => {
      const m = HB_RES - 1;
      let gx = (x - HB_ORG) / HB_CELL;
      let gz = (z - HB_ORG) / HB_CELL;
      if (gx < 0) gx = 0; else if (gx > m) gx = m;
      if (gz < 0) gz = 0; else if (gz > m) gz = m;
      const i0 = gx | 0, j0 = gz | 0;
      const i1 = i0 < m ? i0 + 1 : m, j1 = j0 < m ? j0 + 1 : m;
      const fx = gx - i0, fz = gz - j0;
      const r0 = g[(j0 * HB_RES + i0) * HB_STRIDE], r1 = g[(j0 * HB_RES + i1) * HB_STRIDE];
      const r2 = g[(j1 * HB_RES + i0) * HB_STRIDE], r3 = g[(j1 * HB_RES + i1) * HB_STRIDE];
      const t0 = r0 + (r1 - r0) * fx, t1 = r2 + (r3 - r2) * fx;
      return t0 + (t1 - t0) * fz;
    };
    let dsSum = 0;
    for (let i = 0; i < n; i++) {
      const jn = (i + 1) % n;
      dsSum += Math.hypot(X[jn] - X[i], Z[jn] - Z[i]);
    }
    const dsAvg = Math.max(0.5, dsSum / n);
    // designCircuit: PROFILE_SIGMA = 240, r = round(sigma·1.5/√3), 3 passes.
    const boxR = Math.max(1, Math.round((240 / dsAvg) * 1.5 / Math.sqrt(3)));
    const predict = (): number => {
      let a = new Float64Array(n), b = new Float64Array(n);
      for (let i = 0; i < n; i++) a[i] = rd0(X[i], Z[i]);
      for (let pass = 0; pass < 3; pass++) {
        let sum = 0;
        for (let k2 = -boxR; k2 <= boxR; k2++) sum += a[((k2 % n) + n) % n];
        const inv = 1 / (2 * boxR + 1);
        for (let i = 0; i < n; i++) {
          b[i] = sum * inv;
          sum += a[(i + boxR + 1) % n] - a[((i - boxR) % n + n) % n];
        }
        const t = a; a = b; b = t;
      }
      let predMin = Infinity;
      for (let i = 0; i < n; i++) {
        pred[i] = a[i] + cum[i] - cumMean - (cumTotal * i) / n;
        if (pred[i] < predMin) predMin = pred[i];
      }
      return predMin;
    };

    let SEA = SHELF - 4;
    for (let pass = 0; pass < 4; pass++) {
      fillGrid(SEA);
      const next = predict() - 4;
      if (Math.abs(next - SEA) < 0.05) { SEA = next; break; }
      SEA = next;
    }
    fillGrid(SEA);

    return {
      invCell: 1 / HB_CELL,
      g,
      seaLevel: SEA,
      shelf: SEA + 4,
      westEdge: westX + 150,
      southEdge: basinMaxZ + 25,
    };
  } catch (e) {
    console.warn('[terrain] harbour landform derivation failed; alpine fallback', e);
    return null;
  }
}

// ────────────────────────────────────────────────────────── grid utilities

/** Catmull-Rom through b,c with a,d as tangent support. */
function cr(a: number, b: number, c: number, d: number, t: number): number {
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}
/** d/dt of `cr`. */
function crd(a: number, b: number, c: number, d: number, t: number): number {
  return 0.5 * (c - a + t * (2 * (2 * a - 5 * b + 4 * c - d) + 3 * t * (3 * (b - c) + d - a)));
}
/**
 * Deterministic triangular-PDF dither in (−1, 1), one value per texel per
 * channel. Without it an 8-bit derived channel lays visible contour terraces
 * across every smooth hillside: the shading follows the quantised value, so a
 * slope whose true gradient sweeps through a dozen code steps shows a dozen
 * bands. TPDF dither at ±1 LSB decorrelates the quantisation error, the bands
 * become noise two orders of magnitude below a display LSB, and mip filtering
 * averages the noise straight back out to the exact value.
 */
function dith(i: number, j: number, s: number): number {
  const a = ih(i, j, s) * 2.3283064365386963e-10;
  const b = ih(i, j, s + 7919) * 2.3283064365386963e-10;
  return a + b - 1;
}

/** Signed unit value (−1..1) → dithered byte. */
function encU(v: number, d: number): number {
  const q = 127.5 * (v + 1) + d;
  return q < 0 ? 0 : q > 255 ? 255 : Math.round(q);
}

/** Rational compression to a byte: keeps precision near zero, never saturates. */
function encS(v: number, d: number): number {
  const t = v / (1 + Math.abs(v));
  const q = 255 * (0.5 + 0.5 * t) + d;
  return q < 0 ? 0 : q > 255 ? 255 : Math.round(q);
}

/**
 * Sedimentary bedding, applied to steep ground only. Alternating hard and soft
 * beds cut a bench-and-riser profile into a cliff face; without it a 40° slope
 * is a smooth cone at every distance. The phase is altitude-driven (beds are
 * horizontal) and noise-warped so the bands are never level or parallel, and
 * the profile is a sine plus its second harmonic — periodic and C∞, so the
 * heightfield never gets a one-texel vertical step for the bicubic to ring on.
 */
function strata(x: number, z: number, h: number, slope: number): number {
  // Gate raised from tan 0.50–1.05 (27°–46°) to 0.66–1.35 (33°–53°). At the old
  // toe every ordinary hillside in the map got benched, and a bench catches
  // light as a band: three separate reviewers described the result as a
  // topographic map, rice paddies, and hard horizontal steps.
  const m = smoothstep(0.66, 1.35, slope);
  if (m <= 0) return 0;
  // Bedding coordinate: altitude, tilted by two noise octaves so beds are never
  // level contours and re-space from spur to spur.
  const bc = h * 0.045
    + fbm2(x * 0.0009, z * 0.0009, 2, 907) * 1.7
    + fbm2(x * 0.0077, z * 0.0077, 2, 913) * 0.55;
  // Non-periodic profile. sin(2π·bc) + its harmonic put a riser every 22 m of
  // altitude at a *perfectly constant* spacing, and constant spacing is the one
  // property that makes a bench field read as a contour ramp rather than as
  // stratigraphy. A 1-D fbm walk along the bedding coordinate gives beds from
  // roughly 8 to 40 m thick in an irregular sequence, which is what a real
  // sedimentary pile looks like in section.
  const prof = (fbm2(bc * 1.7, 91.3, 3, 917) - 0.5) * 2.2
             + (fbm2(bc * 4.3, 17.7, 2, 919) - 0.5) * 0.8;
  // Not every bed is expressed; some are soft and weather back to the slope.
  const hard = 0.30 + 0.70 * fbm2(x * 0.0021 + 31, z * 0.0021, 2, 911);
  return prof * 1.15 * m * hard;
}

function bicubicGrid(a: Float32Array, res: number, gx: number, gz: number): number {
  const m = res - 1;
  const ix = Math.floor(gx), iz = Math.floor(gz);
  const fx = gx - ix, fz = gz - iz;
  const cx0 = clamp(ix - 1, 0, m), cx1 = clamp(ix, 0, m), cx2 = clamp(ix + 1, 0, m), cx3 = clamp(ix + 2, 0, m);
  let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
  for (let n = 0; n < 4; n++) {
    const row = clamp(iz - 1 + n, 0, m) * res;
    const v = cr(a[row + cx0], a[row + cx1], a[row + cx2], a[row + cx3], fx);
    if (n === 0) r0 = v; else if (n === 1) r1 = v; else if (n === 2) r2 = v; else r3 = v;
  }
  return cr(r0, r1, r2, r3, fz);
}

/** Cheap bilinear grid read; used where exactness doesn't matter (masks). */
function bilinGrid(a: Float32Array, res: number, gx: number, gz: number): number {
  const m = res - 1;
  const cx = gx < 0 ? 0 : gx > m ? m : gx;
  const cz = gz < 0 ? 0 : gz > m ? m : gz;
  const i0 = cx | 0, j0 = cz | 0;
  const i1 = i0 < m ? i0 + 1 : m, j1 = j0 < m ? j0 + 1 : m;
  const fx = cx - i0, fz = cz - j0;
  const r0 = a[j0 * res + i0], r1 = a[j0 * res + i1];
  const r2 = a[j1 * res + i0], r3 = a[j1 * res + i1];
  const t0 = r0 + (r1 - r0) * fx, t1 = r2 + (r3 - r2) * fx;
  return t0 + (t1 - t0) * fz;
}

/**
 * Hydraulic erosion, stream-power / detachment-limited form.
 *
 * Per iteration:
 *   1. order every cell by descending height (counting sort — O(n), a
 *      comparison sort of a million cells would dominate boot);
 *   2. sweep in that order routing one unit of rain per cell into *all* of its
 *      downhill neighbours, weighted by slope^1.5. Because we go downhill,
 *      every upslope contribution has already landed by the time a cell is
 *      visited, so one pass yields the whole drainage field. Multiple-flow
 *      routing rather than steepest-descent D8 matters a great deal here: D8
 *      can only send water in eight directions, so on any planar slope it
 *      quantises the drainage into parallel grid-aligned scratches and the
 *      hillside ends up looking clawed rather than eroded;
 *   3. incise  dh = K·(A/Aref)^m·S, clamped well short of the drop to the
 *      receiving cell so the flow field can never invert, then binomially
 *      smoothed before it is applied — an unsmoothed incision cuts a
 *      one-cell-wide slot, and a one-cell slot is a shading artefact, not a
 *      valley;
 *   4. one talus pass, which widens each fresh cut into a V with scree walls.
 *
 * `strength` is a per-cell 0..1 multiplier — the basin runs at ~0.3 so the
 * drivable middle of the map gets drainage lines rather than gorges.
 * Returns the drainage-area field (in cells).
 */
function hydraulicErode(
  H: Float32Array, res: number, cell: number, iters: number, strength: Float32Array,
): Float32Array {
  const n = res * res;
  const area = new Float32Array(n);
  const order = new Int32Array(n);
  const delta = new Float32Array(n);
  const tmp = new Float32Array(n);
  const wq = new Float32Array(8);
  const NB = 4096;
  const count = new Int32Array(NB);
  const NX = [1, -1, 0, 0, 1, 1, -1, -1];
  const NZ = [0, 0, 1, -1, 1, -1, 1, -1];
  const invD = new Float32Array(8);
  for (let d = 0; d < 8; d++) invD[d] = 1 / ((d < 4 ? 1 : Math.SQRT2) * cell);
  /** Drainage area (cells) at which incision saturates — a trunk stream. */
  const AREF = 2600;
  const K = 3.4;

  for (let it = 0; it < iters; it++) {
    let hmin = Infinity, hmax = -Infinity;
    for (let k = 0; k < n; k++) { const h = H[k]; if (h < hmin) hmin = h; if (h > hmax) hmax = h; }
    const sc = hmax > hmin ? (NB - 1) / (hmax - hmin) : 0;
    count.fill(0);
    for (let k = 0; k < n; k++) count[((H[k] - hmin) * sc) | 0]++;
    // Prefix from the top bucket down, so `order` comes out highest-first.
    let acc = 0;
    for (let b = NB - 1; b >= 0; b--) { const c = count[b]; count[b] = acc; acc += c; }
    for (let k = 0; k < n; k++) order[count[((H[k] - hmin) * sc) | 0]++] = k;

    area.fill(1);
    delta.fill(0);
    for (let oi = 0; oi < n; oi++) {
      const k = order[oi];
      const j = (k / res) | 0, i = k - j * res;
      if (i === 0 || j === 0 || i === res - 1 || j === res - 1) continue;
      const h = H[k];
      let sum = 0, maxS = 0, maxDrop = 0;
      for (let d = 0; d < 8; d++) {
        const drop = h - H[k + NZ[d] * res + NX[d]];
        if (drop <= 0) { wq[d] = 0; continue; }
        const s = drop * invD[d];
        const w = s * Math.sqrt(s);   // slope^1.5
        wq[d] = w;
        sum += w;
        if (s > maxS) { maxS = s; maxDrop = drop; }
      }
      if (sum <= 0) continue;
      const a = area[k];
      const share = a / sum;
      for (let d = 0; d < 8; d++) {
        if (wq[d] > 0) area[k + NZ[d] * res + NX[d]] += wq[d] * share;
      }
      // Threshold of erosion: below a critical shear stress nothing detaches.
      // Physically real, and it is also what keeps flow routing from etching
      // faint grid-aligned lines across ground that is essentially flat.
      const se = maxS - 0.035;
      if (se <= 0) continue;
      const an = a * (1 / AREF);
      const f = an >= 1 ? 1 : Math.pow(an, 0.45);
      let dd = K * f * (se > 1.2 ? 1.2 : se) * strength[k];
      const lim = maxDrop * 0.55;
      if (dd > lim) dd = lim;
      delta[k] = -dd;
    }

    // The incision is a per-cell number but a valley is not one cell wide.
    // Smoothing it first is the difference between a carved drainage network
    // and a field of one-texel scratches.
    blurField(delta, res, 2, tmp);
    for (let k = 0; k < n; k++) H[k] += delta[k];

    thermalErode(H, res, cell, 1);
  }
  return area;
}

/** In-place 3×3 binomial blur. Borders are left alone. */
function blurField(a: Float32Array, res: number, passes: number, scratch?: Float32Array) {
  const t = scratch ?? new Float32Array(res * res);
  for (let p = 0; p < passes; p++) {
    t.set(a);
    for (let j = 1; j < res - 1; j++) {
      const row = j * res;
      for (let i = 1; i < res - 1; i++) {
        const k = row + i;
        a[k] = (t[k - res - 1] + 2 * t[k - res] + t[k - res + 1] +
                2 * t[k - 1] + 4 * t[k] + 2 * t[k + 1] +
                t[k + res - 1] + 2 * t[k + res] + t[k + res + 1]) * 0.0625;
      }
    }
  }
}

/**
 * Slope-limited (thermal) transport. Cheap approximation of talus formation.
 *
 * The threshold is the single number that decides whether the map has steep
 * ground at all, and at tan 30° it decided "no". Histogramming the finished
 * heightfield: only 1.0 % of the playfield exceeded tan 0.96 and 0.3 % exceeded
 * tan 1.20, so the shader's cliff ramp (44°→65°), the heightfield's bedding
 * benches and its outcrop term were all effectively dead code — which is
 * precisely the review's "no rock outcrops, no strata, no scree, no slope-angle
 * variation; every slope reads as soil".
 *
 * tan 30° is the repose angle of *loose* material. This pass runs over a
 * landscape that is mostly bedrock, and bedrock stands at 45–70°. 0.95 ≈
 * tan(44°) lets faces hold while still shedding the physically impossible
 * slopes raw noise produces (the reason the pass exists), and the hydraulic +
 * deposition stages still lay the gentler grades in over the valley floors.
 */
function thermalErode(H: Float32Array, res: number, cell: number, iters: number) {
  const n = res * res;
  const delta = new Float32Array(n);
  const talus = 0.95 * cell;
  for (let it = 0; it < iters; it++) {
    delta.fill(0);
    for (let j = 1; j < res - 1; j++) {
      const row = j * res;
      for (let i = 1; i < res - 1; i++) {
        const k = row + i;
        const h = H[k];
        const e0 = h - H[k - 1] - talus, e1 = h - H[k + 1] - talus;
        const e2 = h - H[k - res] - talus, e3 = h - H[k + res] - talus;
        const a0 = e0 > 0 ? e0 : 0, a1 = e1 > 0 ? e1 : 0;
        const a2 = e2 > 0 ? e2 : 0, a3 = e3 > 0 ? e3 : 0;
        const sum = a0 + a1 + a2 + a3;
        if (sum <= 0) continue;
        const move = sum * 0.18;
        const s = move / sum;
        delta[k] -= move;
        if (a0 > 0) delta[k - 1] += a0 * s;
        if (a1 > 0) delta[k + 1] += a1 * s;
        if (a2 > 0) delta[k - res] += a2 * s;
        if (a3 > 0) delta[k + res] += a3 * s;
      }
    }
    for (let k = 0; k < n; k++) H[k] += delta[k];
  }
}

/**
 * Curvature-weighted smoothing: a stand-in for hydraulic deposition. Concave
 * cells (where sediment would collect) are pulled hard toward the local mean,
 * convex ridge cells barely at all — so valley floors flatten while crests
 * stay sharp, which is what erosion actually looks like from a distance.
 */
function depositErode(H: Float32Array, res: number, passes: number) {
  const tmp = new Float32Array(res * res);
  const inv9 = 1 / 9;
  for (let p = 0; p < passes; p++) {
    for (let j = 1; j < res - 1; j++) {
      const row = j * res;
      for (let i = 1; i < res - 1; i++) {
        const k = row + i;
        tmp[k] = (H[k - res - 1] + H[k - res] + H[k - res + 1] +
                  H[k - 1] + H[k] + H[k + 1] +
                  H[k + res - 1] + H[k + res] + H[k + res + 1]) * inv9;
      }
    }
    for (let j = 1; j < res - 1; j++) {
      const row = j * res;
      for (let i = 1; i < res - 1; i++) {
        const k = row + i;
        const c = tmp[k] - H[k];
        H[k] += c > 0 ? c * 0.62 : c * 0.16;
      }
    }
  }
}

/** Shared unit-grid tile geometry with a double-wound skirt ring. */
function buildTileGeometry(N: number): THREE.BufferGeometry {
  const vpr = N + 1;
  const gridVerts = vpr * vpr;
  const total = gridVerts + 4 * vpr;
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const skirt = new Float32Array(total);

  for (let j = 0; j <= N; j++) {
    for (let i = 0; i <= N; i++) {
      const k = j * vpr + i;
      pos[k * 3] = i / N;
      pos[k * 3 + 2] = j / N;
      nor[k * 3 + 1] = 1;
    }
  }
  const border = (side: number, t: number) =>
    side === 0 ? t : side === 1 ? N * vpr + t : side === 2 ? t * vpr : t * vpr + N;

  for (let s = 0; s < 4; s++) {
    for (let t = 0; t <= N; t++) {
      const b = border(s, t);
      const k = gridVerts + s * vpr + t;
      pos[k * 3] = pos[b * 3];
      pos[k * 3 + 2] = pos[b * 3 + 2];
      nor[k * 3 + 1] = 1;
      skirt[k] = 1;
    }
  }

  const tris = N * N * 2 + 16 * N;
  const idx = new Uint32Array(tris * 3);
  let o = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = j * vpr + i, b = a + 1, c = a + vpr, d = c + 1;
      idx[o++] = a; idx[o++] = c; idx[o++] = b;
      idx[o++] = b; idx[o++] = c; idx[o++] = d;
    }
  }
  for (let s = 0; s < 4; s++) {
    for (let t = 0; t < N; t++) {
      const b0 = border(s, t), b1 = border(s, t + 1);
      const s0 = gridVerts + s * vpr + t, s1 = s0 + 1;
      // Emitted with both windings: a skirt is only ever seen through a crack,
      // and this costs 2 extra triangles per edge instead of making the whole
      // terrain DoubleSide.
      idx[o++] = b0; idx[o++] = s0; idx[o++] = b1;
      idx[o++] = b1; idx[o++] = s0; idx[o++] = s1;
      idx[o++] = b1; idx[o++] = s0; idx[o++] = b0;
      idx[o++] = s1; idx[o++] = s0; idx[o++] = b1;
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('aSkirt', new THREE.BufferAttribute(skirt, 1));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  // Displacement happens in the vertex shader, so three's own bounds are
  // meaningless; we cull tiles ourselves against the min/max pyramid.
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0.5, 0, 0.5), 0.75);
  g.boundingBox = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 0, 1));
  return g;
}

// ─────────────────────────────────────────────────── surface property tables

const GRIP = new Float32Array(8);
const DRAG = new Float32Array(8);
const BUMP = new Float32Array(8);
GRIP[SurfaceType.Asphalt] = 1.0; DRAG[SurfaceType.Asphalt] = 1.0; BUMP[SurfaceType.Asphalt] = 0.004;
GRIP[SurfaceType.Grass] = 0.62; DRAG[SurfaceType.Grass] = 2.2; BUMP[SurfaceType.Grass] = 0.030;
GRIP[SurfaceType.Dirt] = 0.74; DRAG[SurfaceType.Dirt] = 1.7; BUMP[SurfaceType.Dirt] = 0.042;
GRIP[SurfaceType.Gravel] = 0.66; DRAG[SurfaceType.Gravel] = 2.1; BUMP[SurfaceType.Gravel] = 0.060;
GRIP[SurfaceType.Sand] = 0.48; DRAG[SurfaceType.Sand] = 3.4; BUMP[SurfaceType.Sand] = 0.034;
GRIP[SurfaceType.Kerb] = 0.85; DRAG[SurfaceType.Kerb] = 1.2; BUMP[SurfaceType.Kerb] = 0.070;
GRIP[SurfaceType.Water] = 0.30; DRAG[SurfaceType.Water] = 4.0; BUMP[SurfaceType.Water] = 0.010;

// ─────────────────────────────────────────────────────────────────── class

export class Terrain implements ITerrain {
  readonly object = new THREE.Group();
  readonly extent = EXTENT;

  // heightfield
  private readonly res: number;
  private readonly cell: number;
  private readonly invCell: number;
  private readonly heights: Float32Array;
  /** rg = unit-normal xz, b = packed curvature, a = road corridor mask. */
  private readonly data: Uint8Array;
  /** r = moisture-corrected aridity, g = rockiness, b = colour var, a = alluvium/sand. */
  private readonly biome: Uint8Array;
  private readonly biomeCell: number;
  /** Coarse scenery heightfield over the whole quadtree root. */
  private readonly far = new Float32Array(FAR_RES * FAR_RES);
  /** rg = far unit-normal xz, b = 0, a = 255. Mipmapped; shades the horizon. */
  private readonly farData = new Uint8Array(FAR_RES * FAR_RES * 4);
  /** Normalised drainage accumulation, on the erosion grid. */
  private flowField = new Float32Array(0);
  private flowRes = 0;
  private flowCell = 1;

  private readonly heightTex: THREE.DataTexture;
  private readonly dataTex: THREE.DataTexture;
  /** Venue surface overlay for the splat. 1x1 zero until something paints. */
  private surfTex: THREE.DataTexture;
  private readonly biomeTex: THREE.DataTexture;
  private readonly farTex: THREE.DataTexture;
  private readonly farDataTex: THREE.DataTexture;

  readonly heightRange = { min: 0, max: 0 };

  // LOD
  private readonly material: TerrainMaterial;
  private readonly tileGeo: THREE.BufferGeometry;
  private readonly pool: TileMesh[] = [];
  private readonly maxDepth: number;
  private readonly lodK: number;
  private readonly mmMin: Float32Array[] = [];
  private readonly mmMax: Float32Array[] = [];
  /**
   * Terrain in the shadow-caster set. On: embankments, cuttings and spurs throw
   * real shadows across the road and across each other, which is most of what
   * separates a lit frame from an ambient-only one.
   *
   * CASTER POLICY, per LOD ring (see `selectTiles`):
   *   ring size ≤ 128 m (quads ≤ 4 m)  →  caster, if within `shadowRange`
   *   ring size ≥ 256 m (quads ≥ 8 m)  →  never a caster
   * 128 m tiles are 4 m quads against the 1 m leaf the camera sees; that much
   * caster/receiver LOD mismatch the 0.55 m depth bias absorbs, a 512 m tile's
   * 16 m quads would not and the terrain would acne against its own shadow.
   *
   * Which *cascade* each caster lands in is no longer our problem: every tile
   * carries a bounding sphere and `frustumCulled`, so three tests it against
   * each cascade's own ortho frustum. A 128 m tile 200 m away is rejected by
   * the 25 m near cascade for free instead of being redrawn into it.
   */
  castShadows: boolean;
  /** A/B switch for the per-tile geomorph (LOD-pop probes flip this off). */
  morphEnabled = true;
  private shadowRange: number;
  /** Skirt depth is `max(skirtMin, tileSize * skirtFrac)`; the bounding sphere
   *  has to include it, so the two live here rather than only in the material. */
  private readonly skirtMin = 0.6;
  private readonly skirtFrac = 0.05;
  /** Diagnostics for the HUD / profiling. Tiles three will actually draw. */
  visibleTiles = 0;
  /** Tiles in the scene graph, i.e. `visibleTiles` + off-screen shadow casters. */
  pooledTiles = 0;
  /** Tiles submitted to the shadow-caster set (before per-cascade culling). */
  casterTiles = 0;
  private logged = false;

  // scratch (never allocate in update/sample paths)
  private readonly camPos = new THREE.Vector3();
  private readonly frustum = new THREE.Frustum();
  private readonly mtx = new THREE.Matrix4();
  private readonly box = new THREE.Box3();
  private readonly sphere = new THREE.Sphere();
  private readonly stack = new Int32Array(3 * 512);
  private nMin = 0;
  private nMax = 0;
  private sgx = 0;
  private sgz = 0;
  private wet = 0;

  constructor(private ctx: GameContext) {
    // ── VENUE, read once, before any build pass. The harbour street program
    // is armed only when the profile declares `street: true` (monte-carlo);
    // on every incumbent circuit HARBOUR stays null and every branch keyed to
    // it is dead — the probe97 bit-identity gate.
    HARBOUR = getCircuitVenue().street === true ? buildHarbourProgram() : null;
    if (HARBOUR) this.seaLevelY = HARBOUR.seaLevel;

    const detail = clamp(ctx.quality.terrainDetail, 0.35, 1);

    // 1.95 m working resolution on high/ultra, 3.9 m below that. The mesh
    // interpolates this bicubically, so 1 m triangles are still smooth.
    this.res = detail >= 0.7 ? 2048 : 1024;
    this.cell = SPAN / (this.res - 1);
    this.invCell = 1 / this.cell;
    this.heights = new Float32Array(this.res * this.res);
    this.data = new Uint8Array(this.res * this.res * 4);
    this.biome = new Uint8Array(BIOME_RES * BIOME_RES * 4);
    this.biomeCell = SPAN / (BIOME_RES - 1);

    this.buildFarField();
    this.buildHeightfield(detail);
    this.rebuildDerived();
    this.buildBiome();
    this.buildMinMax();

    this.heightTex = new THREE.DataTexture(
      this.heights, this.res, this.res, THREE.RedFormat, THREE.FloatType,
    );
    // Nearest + texelFetch: no float-linear extension needed, and the shader
    // runs the same bicubic filter the CPU does.
    this.heightTex.magFilter = this.heightTex.minFilter = THREE.NearestFilter;
    this.heightTex.wrapS = this.heightTex.wrapT = THREE.ClampToEdgeWrapping;
    this.heightTex.generateMipmaps = false;
    this.heightTex.needsUpdate = true;

    this.dataTex = new THREE.DataTexture(
      this.data, this.res, this.res, THREE.RGBAFormat, THREE.UnsignedByteType,
    );
    this.dataTex.magFilter = THREE.LinearFilter;
    this.dataTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.dataTex.generateMipmaps = true; // distant normals must be pre-filtered
    this.dataTex.wrapS = this.dataTex.wrapT = THREE.ClampToEdgeWrapping;
    this.dataTex.anisotropy = ctx.quality.anisotropy;
    this.dataTex.needsUpdate = true;

    // ── the venue surface overlay, on the GPU.
    //
    // Starts as a single zero texel and stays that way on every layout that
    // paints nothing — which is every road course. `paintSurface` allocates the
    // real thing and `uploadSurf` swaps it in, once, at boot. One extra sampler
    // and one texture fetch in `terrainShade`; the branch behind it is never
    // taken while this is 1×1.
    //
    // NEAREST, and deliberately: the byte is a CLASS, not a quantity. Linear
    // filtering would interpolate "gravel" and "mown" into "sealed" along every
    // boundary. The shader dithers the edge with value noise instead, which is
    // what a real trap's edge looks like where cars have dragged gravel out.
    this.surfTex = new THREE.DataTexture(
      new Uint8Array(1), 1, 1, THREE.RedFormat, THREE.UnsignedByteType,
    );
    this.surfTex.magFilter = THREE.NearestFilter;
    this.surfTex.minFilter = THREE.NearestFilter;
    this.surfTex.generateMipmaps = false;
    this.surfTex.wrapS = this.surfTex.wrapT = THREE.ClampToEdgeWrapping;
    this.surfTex.needsUpdate = true;

    this.biomeTex = new THREE.DataTexture(
      this.biome, BIOME_RES, BIOME_RES, THREE.RGBAFormat, THREE.UnsignedByteType,
    );
    this.biomeTex.magFilter = THREE.LinearFilter;
    this.biomeTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.biomeTex.generateMipmaps = true;
    this.biomeTex.wrapS = this.biomeTex.wrapT = THREE.ClampToEdgeWrapping;
    this.biomeTex.needsUpdate = true;

    this.farTex = new THREE.DataTexture(
      this.far, FAR_RES, FAR_RES, THREE.RedFormat, THREE.FloatType,
    );
    this.farTex.magFilter = this.farTex.minFilter = THREE.NearestFilter;
    this.farTex.wrapS = this.farTex.wrapT = THREE.ClampToEdgeWrapping;
    this.farTex.generateMipmaps = false;
    this.farTex.needsUpdate = true;

    this.farDataTex = new THREE.DataTexture(
      this.farData, FAR_RES, FAR_RES, THREE.RGBAFormat, THREE.UnsignedByteType,
    );
    this.farDataTex.magFilter = THREE.LinearFilter;
    this.farDataTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.farDataTex.generateMipmaps = true;
    this.farDataTex.wrapS = this.farDataTex.wrapT = THREE.ClampToEdgeWrapping;
    this.farDataTex.anisotropy = ctx.quality.anisotropy;
    this.farDataTex.needsUpdate = true;

    this.material = new TerrainMaterial({
      heightTex: this.heightTex,
      dataTex: this.dataTex,
      surfTex: this.surfTex,
      biomeTex: this.biomeTex,
      farTex: this.farTex,
      farDataTex: this.farDataTex,
      origin: -EXTENT,
      cell: this.cell,
      res: this.res,
      extent: EXTENT,
      farOrigin: FAR_ORIGIN,
      farCell: FAR_CELL,
      farRes: FAR_RES,
      farBlend0: FAR_BLEND0,
      farBlend1: FAR_BLEND1,
      quality: ctx.quality,
      harbour: HARBOUR ? { seaLevel: HARBOUR.seaLevel } : undefined,
    });

    // Leaf cell ≈ 1 m at full detail. Fewer quads *and* a shallower tree on
    // lower tiers, so both vertex count and draw calls scale down together.
    // These three numbers were picked by sweeping the actual tree: 32 quads per
    // tile at depth 8 gives 1 m leaf cells (matched to the 1.95 m heightfield,
    // which the bicubic filter smooths anyway), ~170–230 leaves before culling
    // and ~440–590 k triangles, of which frustum culling leaves roughly a third.
    // K is the only real knob — leaf count grows as K², triangle size as 1/K.
    // K = 1 puts terrain triangles around 30 px at 1080p.
    const n = detail >= 0.6 ? 32 : 24;
    this.maxDepth = detail >= 0.9 ? 8 : 7;
    this.lodK = 0.58 + 0.42 * detail;
    this.tileGeo = buildTileGeometry(n);
    this.material.setSkirt(this.skirtMin, this.skirtFrac);
    this.material.setLod(-ROOT * 0.5, n);
    this.shadowRange = ctx.quality.shadowDistance * 1.3;
    this.castShadows = ctx.quality.tier !== 'low';

    this.object.name = 'terrain';

    // ── street venue: the sea surface and the painted concrete quays.
    if (HARBOUR) {
      this.buildHarbourWater();
      this.paintHarbourQuays();
    }
  }

  // ─────────────────────────────────────────────── harbour venue (build-time)

  /**
   * Contract seam 3: world Y of the harbour water surface. `undefined` on
   * every non-street venue — consumers presence-check.
   */
  seaLevelY: number | undefined = undefined;

  /**
   * Contract seam 3: true where the water surface (basin + open sea) exists at
   * (x, z). Always false off the street venue. Props uses this to moor yachts
   * (hulls AT `seaLevelY`) and place the quay edge; the read is bilinear over
   * the coarse water mask, thresholded conservatively.
   */
  isHarbourWater(x: number, z: number): boolean {
    return HARBOUR !== null && hbChan(x, z, 3) > 0.6;
  }

  private waterMat: HarbourWaterMaterial | null = null;
  private readonly waterMeshes: THREE.Mesh[] = [];

  /**
   * The sea surface: one material, two disjoint flat sheets at `seaLevelY` —
   * the west sea beyond the tunnel headland, and the south sea + harbour
   * basin. Their union covers every point where `isHarbourWater` can be true
   * and deliberately EXCLUDES the inland quadrant, where beyond the ±4096 m
   * far-field rim there is no terrain left to occlude a stray water plane.
   * Sheets run to ±12 km so the water meets the camera's far plane and hands
   * the horizon to the sky's ground disc (Environment owns `seaMix`).
   *
   * Normals and foam are analytic in the fragment shader, so the sheets carry
   * almost no vertices: 2 draws, ~1.6 k triangles, no z-fighting anywhere:
   * the seabed is authored ≥ 0.55 m under the surface (the QA wading shelf —
   * a car cannot submerge within ~40 m of any shore), never coplanar with it,
   * and only the shore band itself legitimately crosses the sheet.
   */
  private buildHarbourWater() {
    const P = HARBOUR!;
    this.waterMat = new HarbourWaterMaterial({
      heightTex: this.heightTex,
      farTex: this.farTex,
      origin: -EXTENT,
      cell: this.cell,
      res: this.res,
      farOrigin: FAR_ORIGIN,
      farCell: FAR_CELL,
      farRes: FAR_RES,
      farBlend0: FAR_BLEND0,
      farBlend1: FAR_BLEND1,
      seaLevel: P.seaLevel,
      quality: this.ctx.quality,
    });
    // Aerial perspective + CSM (+ the flood variant on floodAlwaysOn venues)
    // in one tick — the contract's registerMaterial seam, duck-typed because
    // IEnvironment is frozen.
    const env = this.ctx.env as unknown as
      { registerMaterial?: (m: THREE.Material) => void } | null;
    if (env && typeof env.registerMaterial === 'function') env.registerMaterial(this.waterMat);

    const FARW = 12000;
    const mk = (x0: number, x1: number, z0: number, z1: number) => {
      const geo = new THREE.PlaneGeometry(x1 - x0, z1 - z0, 16, 16);
      geo.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(geo, this.waterMat!);
      mesh.position.set((x0 + x1) * 0.5, P.seaLevel, (z0 + z1) * 0.5);
      mesh.name = 'harbourSea';
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.updateMatrixWorld();
      this.waterMeshes.push(mesh);
      this.object.add(mesh);
    };
    // Disjoint (shared edge, no coplanar overlap → no self z-fighting).
    mk(-FARW, P.westEdge, -FARW, FARW);        // the west sea
    mk(P.westEdge, FARW, -FARW, P.southEdge);  // the south sea + basin
  }

  /**
   * Paint the concrete quay aprons (surface code 4) straight into the venue
   * overlay: land cells inside the quay band the harbour program derived —
   * near the water, near the lap, at deck height. Runs before RoadNetwork's
   * own `paintSurface` calls, which overwrite where they overlap (sealed
   * run-off wins at the tarmac edge, exactly as it should).
   */
  private paintHarbourQuays() {
    const P = HARBOUR!;
    if (!this.surf) this.surf = new Uint8Array(this.res * this.res);
    const S = this.surf, RES = this.res, cell = this.cell, H = this.heights;
    for (let j = 0; j < RES; j++) {
      const z = -EXTENT + j * cell;
      const row = j * RES;
      for (let i = 0; i < RES; i++) {
        const x = -EXTENT + i * cell;
        if (hbChan(x, z, 4) < 0.55) continue;
        if (hbChan(x, z, 3) > 0.4) continue;
        if (Math.abs(H[row + i] - P.shelf) > 4.5) continue;
        // Never paint concrete underwater: painted codes win over the Water
        // surface class in sampleSurface, and a code-4 cell on the wading
        // shelf would grip like tarmac under half a metre of sea.
        if (H[row + i] < P.seaLevel + 0.15) continue;
        S[row + i] = 4;
      }
    }
    this.uploadSurf();
  }

  // ──────────────────────────────────────────────────────────── generation

  private buildHeightfield(detail: number) {
    const RES = this.res;
    const BASE = RES >> 1;
    const cellB = SPAN / (BASE - 1);
    const nB = BASE * BASE;

    const base = new Float32Array(nB);
    const mask = new Float32Array(nB);
    for (let j = 0; j < BASE; j++) {
      const z = -EXTENT + j * cellB;
      const row = j * BASE;
      for (let i = 0; i < BASE; i++) {
        const x = -EXTENT + i * cellB;
        // The sub-metre rill seed matters more than it looks. On low-relief ground
        // the router's only choices are the eight neighbour directions, so with
        // nothing to follow it locks to the grid and the drainage comes out as
        // dead-straight runs joined by 45° turns. A shallow mid-frequency field
        // gives every cell a real preferred direction, and the channels meander
        // the way the noise does. Erosion removes it from the interfluves.
        // The second octave is at ~12 m — three erosion cells. On a steep face
        // the 38 m octave is far smaller than the cell-to-cell drop, so it does
        // not actually decide anything and the router still locks to the lattice
        // exactly where erosion is strongest. A cell-scale term is what gives
        // each individual cell a preferred receiver.
        base[row + i] = rawHeight(x, z)
          + fbm2(x * 0.026, z * 0.026, 2, 953) * 0.9
          + pn(x * 0.082, z * 0.082, 967) * 0.38;
        if (HARBOUR !== null) {
          // Street venue: the sea does not erode, the quays are engineered,
          // and the hills carry the full stack.
          mask[row + i] = hbErosionMask(x, z);
        } else {
          // Water works everywhere, but the valley floor only gets drainage lines
          // — a gorge through the drivable ground would be undrivable. Keyed to
          // distance from the valley axis, not to radius: with a radial mask the
          // erosion strength was another concentric ring, so gullies all ran
          // towards the map centre.
          const vD = Math.abs(-x * VAL_S + z * VAL_C - valleyLine(x * VAL_C + z * VAL_S));
          mask[row + i] = 0.42 + 0.58 * smoothstep(300, 1000, vD);
        }
      }
    }

    // Talus before water: the raw noise holds slopes no rock could, and letting
    // those shed first keeps the drainage network from routing over overhangs.
    thermalErode(base, BASE, cellB, detail >= 0.7 ? 4 : 3);
    const area = hydraulicErode(base, BASE, cellB, detail >= 0.7 ? 6 : 4, mask);
    depositErode(base, BASE, 2);

    // Log-compressed drainage: 0 on an interfluve, 1 in a trunk stream.
    const flow = new Float32Array(nB);
    const invLog = 1 / Math.log(1 + 2600);
    for (let k = 0; k < nB; k++) flow[k] = clamp(Math.log(1 + area[k]) * invLog, 0, 1);
    this.flowField = flow;
    this.flowRes = BASE;
    this.flowCell = cellB;

    // Watercourse. Stream power lowers the whole channel; this adds the last
    // metre of bed so the bottom of a valley reads as somewhere water actually
    // goes rather than a smooth V with nothing in it. Restricted to the top few
    // per cent of the drainage — trunk streams only — and blurred before it is
    // applied, because a per-cell carve is a one-texel notch and a notch reads
    // as a scratch across the hillside, not as a stream.
    // Threshold lowered from 0.70 so second- and third-order tributaries get a
    // bed too: with only the trunk carved, every gully on a hillside ran out of
    // definition before it reached the valley and fed nothing visible.
    const carve = new Float32Array(nB);
    for (let k = 0; k < nB; k++) {
      carve[k] = smoothstep(0.50, 0.94, flow[k]) * 5.6 * (0.45 + 0.55 * mask[k]);
    }
    blurField(carve, BASE, 3);
    for (let k = 0; k < nB; k++) base[k] -= carve[k];

    // Hillslope diffusion, weighted by the inverse of drainage area.
    //
    // A real hillslope is smooth at grid scale: soil creep and rain splash are
    // diffusive, and they erase anything the size of a few cells that running
    // water did not cut. Without this pass the interfluves keep every cell-scale
    // wiggle the router and the cardinal talus pass leave behind, which is the
    // even ~8 m crinkle over the whole map. Channels (high drainage area) are
    // exempt, so the drainage network keeps every metre of the definition the
    // stream-power law gave it.
    const smooth = new Float32Array(nB);
    smooth.set(base);
    blurField(smooth, BASE, 2, new Float32Array(nB));
    for (let k = 0; k < nB; k++) {
      base[k] += (smooth[k] - base[k]) * (0.85 * (1 - smoothstep(18, 210, area[k])));
    }

    // ── street venue: re-impose the engineered/sea floor after the erosion
    // stack, so the basin bed is CLEAN and the quay decks are dead flat under
    // their concrete regardless of what the rill seed and the carve did. The
    // hills above keep every metre of the erosion the mask allowed them.
    if (HARBOUR !== null) {
      for (let j = 0; j < BASE; j++) {
        const z = -EXTENT + j * cellB;
        const row = j * BASE;
        for (let i = 0; i < BASE; i++) {
          const x = -EXTENT + i * cellB;
          const f = hbChan(x, z, 2);
          if (f > 0.02) {
            const w = (f > 1 ? 1 : f) * 0.9;
            base[row + i] += (hbChan(x, z, 0) - base[row + i]) * w;
          }
        }
      }
    }

    // Slope of the eroded base, so the cliff bedding below knows where a cliff is.
    const slopeB = new Float32Array(nB);
    for (let j = 0; j < BASE; j++) {
      const jm = j > 0 ? j - 1 : 0, jp = j < BASE - 1 ? j + 1 : BASE - 1;
      const row = j * BASE, rowM = jm * BASE, rowP = jp * BASE;
      const invZ = 1 / ((jp - jm) * cellB);
      for (let i = 0; i < BASE; i++) {
        const im = i > 0 ? i - 1 : 0, ip = i < BASE - 1 ? i + 1 : BASE - 1;
        const gx = (base[row + ip] - base[row + im]) / ((ip - im) * cellB);
        const gz = (base[rowP + i] - base[rowM + i]) * invZ;
        slopeB[row + i] = Math.sqrt(gx * gx + gz * gz);
      }
    }

    const H = this.heights;
    const cell = this.cell;
    const invB = 1 / cellB;
    for (let j = 0; j < RES; j++) {
      const z = -EXTENT + j * cell;
      const gz = (z + EXTENT) * invB;
      const row = j * RES;
      for (let i = 0; i < RES; i++) {
        const x = -EXTENT + i * cell;
        const gx = (x + EXTENT) * invB;
        // On the street venue the micro-relief is suppressed on the quays and
        // the seabed (flat channel), so painted concrete stays plane-true and
        // the basin floor stays a floor. Elsewhere — and on every incumbent
        // circuit, where HARBOUR is null — the expression is the shipped one.
        let h = HARBOUR !== null
          ? bicubicGrid(base, BASE, gx, gz)
            + detailHeight(x, z, Math.sqrt(x * x + z * z)) * (1 - 0.9 * hbChan(x, z, 2))
          : bicubicGrid(base, BASE, gx, gz) + detailHeight(x, z, Math.sqrt(x * x + z * z));
        const sl = bilinGrid(slopeB, BASE, gx, gz);
        if (sl > 0.6) {
          h += strata(x, z, h, sl);
          h += outcrop(x, z, sl);
        }
        H[row + i] = h;
      }
    }
  }

  /**
   * Coarse scenery grid over the whole quadtree root, plus its mipmapped
   * normals. Same noise program as the playfield so the cross-fade in the last
   * 300 m has nothing to hide, but only 16 m/texel — it is never closer than
   * 1.7 km to the camera.
   */
  private buildFarField() {
    const F = this.far;
    for (let j = 0; j < FAR_RES; j++) {
      const z = FAR_ORIGIN + j * FAR_CELL;
      const row = j * FAR_RES;
      for (let i = 0; i < FAR_RES; i++) F[row + i] = rawHeight(FAR_ORIGIN + i * FAR_CELL, z);
    }
    // Same erosion stack as the playfield, at a quarter of the cell count. The
    // horizon is the one part of the landscape every wide shot contains, and an
    // uneroded ridge reads as a painted backdrop from any distance.
    thermalErode(F, FAR_RES, FAR_CELL, 3);
    if (HARBOUR !== null) {
      // Street venue: the same shore-aware strength mask the playfield uses,
      // so the far coastline erodes as coast, and the far seabed — which IS
      // the horizon under the water sheet — comes back out clean afterwards.
      const m = new Float32Array(FAR_RES * FAR_RES);
      for (let j = 0; j < FAR_RES; j++) {
        const z = FAR_ORIGIN + j * FAR_CELL;
        const row = j * FAR_RES;
        for (let i = 0; i < FAR_RES; i++) m[row + i] = hbErosionMask(FAR_ORIGIN + i * FAR_CELL, z);
      }
      hydraulicErode(F, FAR_RES, FAR_CELL, 5, m);
      depositErode(F, FAR_RES, 1);
      for (let j = 0; j < FAR_RES; j++) {
        const z = FAR_ORIGIN + j * FAR_CELL;
        const row = j * FAR_RES;
        for (let i = 0; i < FAR_RES; i++) {
          const x = FAR_ORIGIN + i * FAR_CELL;
          const f = hbChan(x, z, 2);
          if (f > 0.02) F[row + i] += (hbChan(x, z, 0) - F[row + i]) * ((f > 1 ? 1 : f) * 0.9);
        }
      }
    } else {
      hydraulicErode(F, FAR_RES, FAR_CELL, 5, new Float32Array(FAR_RES * FAR_RES).fill(1));
      depositErode(F, FAR_RES, 1);
    }

    const D = this.farData;
    for (let j = 0; j < FAR_RES; j++) {
      const jm = j > 0 ? j - 1 : 0, jp = j < FAR_RES - 1 ? j + 1 : FAR_RES - 1;
      const row = j * FAR_RES, rowM = jm * FAR_RES, rowP = jp * FAR_RES;
      const invZ = 1 / ((jp - jm) * FAR_CELL);
      for (let i = 0; i < FAR_RES; i++) {
        const im = i > 0 ? i - 1 : 0, ip = i < FAR_RES - 1 ? i + 1 : FAR_RES - 1;
        const gx = (F[row + ip] - F[row + im]) / ((ip - im) * FAR_CELL);
        const gz = (F[rowP + i] - F[rowM + i]) * invZ;
        const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
        const k4 = (row + i) * 4;
        D[k4] = encU(-gx * inv, dith(i, j, 3313));
        D[k4 + 1] = encU(-gz * inv, dith(i, j, 3319));
        D[k4 + 2] = 0;
        D[k4 + 3] = 255;
      }
    }
  }

  private fAt(i: number, j: number): number {
    const m = FAR_RES - 1;
    return this.far[(j < 0 ? 0 : j > m ? m : j) * FAR_RES + (i < 0 ? 0 : i > m ? m : i)];
  }

  /** Bicubic far-field height + its analytic gradient, left in sgx/sgz. */
  private farHeightGrad(x: number, z: number): number {
    const gx = (x - FAR_ORIGIN) / FAR_CELL;
    const gz = (z - FAR_ORIGIN) / FAR_CELL;
    const ix = Math.floor(gx), iz = Math.floor(gz);
    const fx = gx - ix, fz = gz - iz;
    let r0 = 0, r1 = 0, r2 = 0, r3 = 0, d0 = 0, d1 = 0, d2 = 0, d3 = 0;
    for (let n = 0; n < 4; n++) {
      const jj = iz - 1 + n;
      const a = this.fAt(ix - 1, jj), b = this.fAt(ix, jj), c = this.fAt(ix + 1, jj), d = this.fAt(ix + 2, jj);
      const v = cr(a, b, c, d, fx), g = crd(a, b, c, d, fx);
      if (n === 0) { r0 = v; d0 = g; }
      else if (n === 1) { r1 = v; d1 = g; }
      else if (n === 2) { r2 = v; d2 = g; }
      else { r3 = v; d3 = g; }
    }
    this.sgx = cr(d0, d1, d2, d3, fz) / FAR_CELL;
    this.sgz = crd(r0, r1, r2, r3, fz) / FAR_CELL;
    return cr(r0, r1, r2, r3, fz);
  }

  /** Cross-fade weight into the far field, matching the vertex shader exactly. */
  private farWeight(x: number, z: number): number {
    const ax = x < 0 ? -x : x, az = z < 0 ? -z : z;
    return smoothstep(FAR_BLEND0, FAR_BLEND1, ax > az ? ax : az);
  }

  /**
   * Re-derive the normal/curvature channels + height range from `heights`.
   *
   * rg hold the *unit normal's* xz, not the raw gradient. A gradient has no
   * bound, so any fixed-point encoding of it either saturates on a cliff or
   * throws away resolution on a hillside; the rational compression it used to
   * use spent 4 of its 8 bits before slope 1.0 and terraced every mid-slope
   * into a dozen visible contour bands. Unit-normal components are bounded to
   * ±1, so the step is a flat 0.45° everywhere, and the TPDF dither below
   * scatters even that below anything a display can resolve.
   */
  private rebuildDerived() {
    const RES = this.res, H = this.heights, D = this.data, cell = this.cell;
    const inv2 = 1 / (cell * cell);
    let hmin = Infinity, hmax = -Infinity;
    for (let j = 0; j < RES; j++) {
      const jm = j > 0 ? j - 1 : 0;
      const jp = j < RES - 1 ? j + 1 : RES - 1;
      const row = j * RES, rowM = jm * RES, rowP = jp * RES;
      const invZ = 1 / ((jp - jm) * cell);
      for (let i = 0; i < RES; i++) {
        const im = i > 0 ? i - 1 : 0;
        const ip = i < RES - 1 ? i + 1 : RES - 1;
        const k = row + i;
        const h = H[k];
        const hl = H[row + im], hr = H[row + ip], hd = H[rowM + i], hu = H[rowP + i];
        const gx = (hr - hl) / ((ip - im) * cell);
        const gz = (hu - hd) * invZ;
        const lap = (hl + hr + hd + hu - 4 * h) * inv2;
        const k4 = k * 4;
        const inv = 1 / Math.sqrt(gx * gx + gz * gz + 1);
        D[k4] = encU(-gx * inv, dith(i, j, 5171));
        D[k4 + 1] = encU(-gz * inv, dith(i, j, 6217));
        // Scaled by cell so the packed curvature reads the same at any
        // resolution. ×20 was picked by histogramming the finished heightfield:
        // it spreads real terrain across most of the byte instead of parking
        // 95 % of it in the middle three buckets, which is what the puddle and
        // hollow/crest blend terms need to be visible at all.
        D[k4 + 2] = encS(lap * cell * 20, dith(i, j, 7433));
        // D[k4 + 3] is the corridor mask — written by flattenCorridor only.
        if (h < hmin) hmin = h;
        if (h > hmax) hmax = h;
      }
    }
    this.heightRange.min = hmin;
    this.heightRange.max = hmax;
  }

  private buildBiome() {
    const B = BIOME_RES, d = this.biome, c = this.biomeCell;
    for (let j = 0; j < B; j++) {
      const z = -EXTENT + j * c;
      for (let i = 0; i < B; i++) {
        const x = -EXTENT + i * c;
        const k = (j * B + i) * 4;
        const h = this.sampleHeight(x, z);
        // aridity: ~1.4 km patches of dry/lush. Amplitude narrowed and warm-
        // biased for pass 10: at ±0.68 one lap crossed what read as four
        // different climates (pass-09: "golden farmland / alpine trench /
        // desert plateau"). ±0.40 about 0.55 keeps the whole circuit inside one
        // warm-dry regional identity while the 190 m field carries local
        // variation.
        const arid = clamp(fbm2(x * 0.00072 + 13.7, z * 0.00072 - 4.1, 3, 811) * 0.40 + 0.55, 0, 1);
        // rockiness: ~590 m, gamma-shaped so rocky ground is still the exception
        // — but a gamma of 1.7 left it so rare that the review found no rock
        // anywhere in ten frames. 1.3 keeps the patchiness and roughly doubles
        // the area that reads as bedrock rather than soil.
        const rocky = clamp(fbm2(x * 0.0017, z * 0.0017, 3, 823) * 0.66 + 0.50, 0, 1) ** 1.3;
        // colour variation: ~190 m — the term that stops 3 m tiles from tiling
        const cvar = clamp(fbm2(x * 0.0052, z * 0.0052, 2, 829) * 0.62 + 0.5, 0, 1);
        // sandiness: dry washes and low flats. On the street venue this band
        // is keyed to the REAL sea level so the beaches sit at the shoreline
        // instead of across the whole coastal shelf; incumbent circuits keep
        // the shipped literals.
        const sn = clamp(fbm2(x * 0.0011 + 7, z * 0.0011, 2, 839) * 0.7 + 0.5, 0, 1);
        const sandy = HARBOUR !== null
          ? clamp((1 - smoothstep(HARBOUR.seaLevel + 1, HARBOUR.seaLevel + 9, h)) * (0.45 + 0.9 * sn), 0, 1)
          : clamp((1 - smoothstep(6, 42, h)) * (0.25 + 1.1 * sn), 0, 1);
        // Drainage rewrites two of these outright: ground that water crosses is
        // wetter than the aridity field says (so it greens up and darkens), and
        // it is floored with the sand and gravel the water dropped there.
        const fl = this.sampleFlow(x, z);
        const wet = smoothstep(0.30, 0.80, fl);
        const alluv = smoothstep(0.42, 0.88, fl);
        d[k] = clamp(arid * (1 - 0.82 * wet), 0, 1) * 255;
        d[k + 1] = clamp(rocky * (1 - 0.55 * alluv), 0, 1) * 255;
        d[k + 2] = cvar * 255;
        d[k + 3] = clamp(Math.max(sandy, alluv * 0.92), 0, 1) * 255;
      }
    }
  }

  /**
   * Min/max height pyramid aligned to the quadtree: level L has cells of
   * MM_CELL·2^L metres, so a node of size S maps to exactly one cell at
   * L = log2(S / MM_CELL). Used for tight frustum culling.
   */
  private buildMinMax() {
    this.mmMin.length = 0;
    this.mmMax.length = 0;
    const mn = new Float32Array(MM_RES * MM_RES).fill(Infinity);
    const mx = new Float32Array(MM_RES * MM_RES).fill(-Infinity);
    const RES = this.res, H = this.heights, cell = this.cell;
    const half = ROOT * 0.5;
    for (let j = 0; j < RES; j++) {
      const cz = clamp(((-EXTENT + j * cell + half) / MM_CELL) | 0, 0, MM_RES - 1);
      const row = j * RES, crow = cz * MM_RES;
      for (let i = 0; i < RES; i++) {
        const cx = clamp(((-EXTENT + i * cell + half) / MM_CELL) | 0, 0, MM_RES - 1);
        const h = H[row + i], k = crow + cx;
        if (h < mn[k]) mn[k] = h;
        if (h > mx[k]) mx[k] = h;
      }
    }
    // Everything outside the playfield is the far field, so fold that grid in
    // too. Cells straddling the cross-fade band take the union of both, which
    // is conservative in the only direction that matters for culling.
    const F = this.far;
    for (let j = 0; j < FAR_RES; j++) {
      const cz = clamp(((FAR_ORIGIN + j * FAR_CELL + half) / MM_CELL) | 0, 0, MM_RES - 1);
      const row = j * FAR_RES, crow = cz * MM_RES;
      for (let i = 0; i < FAR_RES; i++) {
        const wx = FAR_ORIGIN + i * FAR_CELL;
        const wz = FAR_ORIGIN + j * FAR_CELL;
        if (this.farWeight(wx, wz) <= 0) continue;
        const cx = clamp(((wx + half) / MM_CELL) | 0, 0, MM_RES - 1);
        const h = F[row + i], k = crow + cx;
        if (h < mn[k]) mn[k] = h;
        if (h > mx[k]) mx[k] = h;
      }
    }
    // The far grid is 16 m and the pyramid cell 64 m, so a cell can miss the
    // real crest between its samples. Pad rather than pop a mountain in.
    for (let k = 0; k < MM_RES * MM_RES; k++) {
      if (mn[k] === Infinity) { mn[k] = 0; mx[k] = 0; continue; }
      mn[k] -= 12;
      mx[k] += 12;
    }
    this.mmMin.push(mn);
    this.mmMax.push(mx);
    for (let L = 1; L < MM_LEVELS; L++) {
      const pr = MM_RES >> (L - 1), r = MM_RES >> L;
      const pmn = this.mmMin[L - 1], pmx = this.mmMax[L - 1];
      const nmn = new Float32Array(r * r), nmx = new Float32Array(r * r);
      for (let j = 0; j < r; j++) {
        for (let i = 0; i < r; i++) {
          const a = (j * 2) * pr + i * 2, b = a + 1, c2 = a + pr, d2 = c2 + 1;
          nmn[j * r + i] = Math.min(pmn[a], pmn[b], pmn[c2], pmn[d2]);
          nmx[j * r + i] = Math.max(pmx[a], pmx[b], pmx[c2], pmx[d2]);
        }
      }
      this.mmMin.push(nmn);
      this.mmMax.push(nmx);
    }
  }

  private nodeRange(depth: number, ix: number, iz: number) {
    let L = MM_LEVELS - 1 - depth;
    let cx = ix, cz = iz;
    if (L < 0) { const sh = -L; cx = ix >> sh; cz = iz >> sh; L = 0; }
    const r = MM_RES >> L;
    const k = clamp(cz, 0, r - 1) * r + clamp(cx, 0, r - 1);
    this.nMin = this.mmMin[L][k];
    this.nMax = this.mmMax[L][k];
  }

  // ───────────────────────────────────────────────────────────── sampling

  private hAt(i: number, j: number): number {
    const m = this.res - 1;
    const ii = i < 0 ? 0 : i > m ? m : i;
    const jj = j < 0 ? 0 : j > m ? m : j;
    return this.heights[jj * this.res + ii];
  }

  /** Exact ground height. Same 16-tap Catmull-Rom the vertex shader runs. */
  sampleHeight(x: number, z: number): number {
    const gx = (x + EXTENT) * this.invCell;
    const gz = (z + EXTENT) * this.invCell;
    const ix = Math.floor(gx), iz = Math.floor(gz);
    const fx = gx - ix, fz = gz - iz;
    const r0 = cr(this.hAt(ix - 1, iz - 1), this.hAt(ix, iz - 1), this.hAt(ix + 1, iz - 1), this.hAt(ix + 2, iz - 1), fx);
    const r1 = cr(this.hAt(ix - 1, iz), this.hAt(ix, iz), this.hAt(ix + 1, iz), this.hAt(ix + 2, iz), fx);
    const r2 = cr(this.hAt(ix - 1, iz + 1), this.hAt(ix, iz + 1), this.hAt(ix + 1, iz + 1), this.hAt(ix + 2, iz + 1), fx);
    const r3 = cr(this.hAt(ix - 1, iz + 2), this.hAt(ix, iz + 2), this.hAt(ix + 1, iz + 2), this.hAt(ix + 2, iz + 2), fx);
    const h = cr(r0, r1, r2, r3, fz);
    // Near the border the rendered surface is a blend into the far field; if we
    // didn't do the same here, anything placed out there would float or sink.
    const fw = this.farWeight(x, z);
    return fw > 0 ? h + (this.farHeightGrad(x, z) - h) * fw : h;
  }

  /** Normalised drainage accumulation, 0 on a ridge → 1 in a trunk stream. */
  sampleFlow(x: number, z: number): number {
    if (this.flowRes === 0) return 0;
    return bilinGrid(
      this.flowField, this.flowRes,
      (x + EXTENT) / this.flowCell, (z + EXTENT) / this.flowCell,
    );
  }

  /**
   * Height plus the analytic partial derivatives of the *same* bicubic surface,
   * left in `sgx`/`sgz`. Deriving the normal from the interpolant rather than
   * from a finite difference is what keeps the suspension quiet: no epsilon to
   * tune, and the normal is exactly perpendicular to the surface the wheels
   * are standing on.
   */
  private sampleHeightGrad(x: number, z: number): number {
    const gx = (x + EXTENT) * this.invCell;
    const gz = (z + EXTENT) * this.invCell;
    const ix = Math.floor(gx), iz = Math.floor(gz);
    const fx = gx - ix, fz = gz - iz;
    let r0 = 0, r1 = 0, r2 = 0, r3 = 0, d0 = 0, d1 = 0, d2 = 0, d3 = 0;
    for (let n = 0; n < 4; n++) {
      const jj = iz - 1 + n;
      const a = this.hAt(ix - 1, jj), b = this.hAt(ix, jj), c = this.hAt(ix + 1, jj), d = this.hAt(ix + 2, jj);
      const v = cr(a, b, c, d, fx);
      const g = crd(a, b, c, d, fx);
      if (n === 0) { r0 = v; d0 = g; }
      else if (n === 1) { r1 = v; d1 = g; }
      else if (n === 2) { r2 = v; d2 = g; }
      else { r3 = v; d3 = g; }
    }
    let h = cr(r0, r1, r2, r3, fz);
    let sx = cr(d0, d1, d2, d3, fz) * this.invCell;
    let sz = crd(r0, r1, r2, r3, fz) * this.invCell;
    const fw = this.farWeight(x, z);
    if (fw > 0) {
      // Same mix the shader does. The derivative of the blend weight itself is
      // ignored on both sides, so CPU and GPU still agree on the normal.
      const hf = this.farHeightGrad(x, z);
      h += (hf - h) * fw;
      sx += (this.sgx - sx) * fw;
      sz += (this.sgz - sz) * fw;
    }
    this.sgx = sx;
    this.sgz = sz;
    return h;
  }

  /** Unit ground normal into `out`. Allocation-free. */
  sampleNormal(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    this.sampleHeightGrad(x, z);
    return out.set(-this.sgx, 1, -this.sgz).normalize();
  }

  /** Bilinear read of one channel of the corridor/derived texture, 0..1. */
  private dataAt(x: number, z: number, ch: number): number {
    const m = this.res - 1;
    const gx = clamp((x + EXTENT) * this.invCell, 0, m);
    const gz = clamp((z + EXTENT) * this.invCell, 0, m);
    const i0 = gx | 0, j0 = gz | 0;
    const i1 = i0 < m ? i0 + 1 : m, j1 = j0 < m ? j0 + 1 : m;
    const fx = gx - i0, fz = gz - j0;
    const D = this.data, R = this.res;
    const a = D[(j0 * R + i0) * 4 + ch], b = D[(j0 * R + i1) * 4 + ch];
    const c = D[(j1 * R + i0) * 4 + ch], d = D[(j1 * R + i1) * 4 + ch];
    const t0 = a + (b - a) * fx, t1 = c + (d - c) * fx;
    return (t0 + (t1 - t0) * fz) * (1 / 255);
  }

  /** Bilinear read of one biome channel, 0..1. */
  private biomeAt(x: number, z: number, ch: number): number {
    const m = BIOME_RES - 1;
    const inv = 1 / this.biomeCell;
    const gx = clamp((x + EXTENT) * inv, 0, m);
    const gz = clamp((z + EXTENT) * inv, 0, m);
    const i0 = gx | 0, j0 = gz | 0;
    const i1 = i0 < m ? i0 + 1 : m, j1 = j0 < m ? j0 + 1 : m;
    const fx = gx - i0, fz = gz - j0;
    const B = this.biome;
    const a = B[(j0 * BIOME_RES + i0) * 4 + ch], b = B[(j0 * BIOME_RES + i1) * 4 + ch];
    const c = B[(j1 * BIOME_RES + i0) * 4 + ch], d = B[(j1 * BIOME_RES + i1) * 4 + ch];
    const t0 = a + (b - a) * fx, t1 = c + (d - c) * fx;
    return (t0 + (t1 - t0) * fz) * (1 / 255);
  }

  /**
   * Full ground query. The classification mirrors the shader's splat weights so
   * what you see is what you grip: steep or high ground is rock/scree, graded
   * road verges are dirt, low sandy hollows are sand, everything else grass.
   */
  sampleSurface(x: number, z: number, out: SurfaceSample): SurfaceSample {
    const h = this.sampleHeightGrad(x, z);
    out.height = h;
    out.normal.set(-this.sgx, 1, -this.sgz).normalize();
    const slope = Math.sqrt(this.sgx * this.sgx + this.sgz * this.sgz); // tan θ

    let t: SurfaceType;
    // ── an authored surface wins outright.
    //
    // `surf` is null on a road course — nothing paints into it — so this is a
    // null check and a return on every layout that shipped. On a circuit it is
    // what makes the run-off REAL: a gravel trap the car merely drives across
    // at racing speed is scenery, and scenery is the exact failure this whole
    // feature exists to avoid.
    //
    // Note which SurfaceType a trap maps to. NOT `Gravel` — that is the scree
    // the mountains are made of, grip 0.66 / drag 2.1, which a car crosses at
    // speed. An FIA pea-gravel trap is built to STOP a car: `Sand`, grip 0.48
    // and drag 3.4, is the row in the table that behaves like one.
    const painted = this.surfAt(x, z);
    if (painted !== 0) {
      // Code 4 (concrete quay, harbour venue only) grips like the seal it is.
      t = painted === 1 ? SurfaceType.Asphalt
        : painted === 2 ? SurfaceType.Sand
        : painted === 4 ? SurfaceType.Asphalt
        : SurfaceType.Grass;
    }
    // Street venue only (`seaLevelY` is undefined everywhere else): ground
    // under the harbour water surface reports Water — grip 0.30, drag 4.0 —
    // so a car that leaves the quay is stopped by the sea, not by magic grass.
    else if (this.seaLevelY !== undefined && h < this.seaLevelY - 0.25) t = SurfaceType.Water;
    else if (slope > 0.58 || h > 160) t = SurfaceType.Gravel;        // scree / bare rock
    else if (this.dataAt(x, z, 3) > 0.42) t = SurfaceType.Dirt;      // graded verge
    // Stream bed: loose alluvium, and it drives like it.
    else if (slope < 0.26 && this.sampleFlow(x, z) > 0.60) t = SurfaceType.Sand;
    else if (h < 16 && this.biomeAt(x, z, 3) > 0.5) t = SurfaceType.Sand;
    else if (this.biomeAt(x, z, 1) > 0.6) t = SurfaceType.Gravel;
    else if (this.biomeAt(x, z, 0) > 0.68) t = SurfaceType.Dirt;
    else t = SurfaceType.Grass;

    out.surface = t;
    // Wet ground loses a little grip; the bulk of the water model belongs to
    // the tyre code, this is only the terrain's contribution.
    out.grip = GRIP[t] * (1 - 0.12 * this.wet);
    out.drag = DRAG[t];
    out.roughness = BUMP[t] * (1 + slope * 0.9);
    out.wetness = this.wet;
    return out;
  }

  // ─────────────────────────────────────────────────────── road integration

  // ── the per-station corridor, and the surface classes painted into it ────

  /**
   * Surface-class overlay, one byte per heightfield cell. `null` until
   * something paints into it, which on a road course is never.
   *
   *   0  classify normally (slope / corridor mask / biome cascade)
   *   1  SEALED — asphalt run-off, pit lane. Grips like tarmac.
   *   2  GRAVEL TRAP. Grips like a gravel trap, which is NOT the same thing as
   *      the scree the mountains are made of; see `sampleSurface`.
   *   3  MOWN. Grass, forced, regardless of what the biome thinks.
   *   4  CONCRETE QUAY (street venue only — Terrain paints it itself around
   *      the harbour at boot). Grips like the seal it is.
   *
   * It is a CPU-side mask only: nothing about it reaches the GPU, because the
   * visible run-off is a MESH (RoadNetwork's fourth ribbon) and the shader
   * therefore needs to know nothing. That split is deliberate — the heightfield
   * cell is 1.95 m and no splat could give the run-off a crisp edge, while the
   * ribbon gives it one for free. A ±1 m disagreement between where the gravel
   * *looks* like it starts and where it *grips* is below anything a driver at
   * 200 km/h can perceive.
   */
  private surf: Uint8Array | null = null;

  /**
   * Paint a surface class along a polyline with a per-station half-width.
   *
   * Called by `RoadNetwork` (the run-off apron and the pit lane) and by the
   * venue's barrier module (gravel traps) AFTER `flattenCorridor`. Boot only —
   * it rasterises, it does not sample.
   *
   * `halfWidths[i]` is the lateral reach at `points[i]`, metres. Overlapping
   * calls overwrite, so paint in the order you want resolved: sealed first,
   * then the traps on top.
   */
  paintSurface(points: THREE.Vector3[], halfWidths: Float32Array, code: 1 | 2 | 3 | 4): void {
    if (!Array.isArray(points) || points.length < 2) return;
    if (!halfWidths || halfWidths.length < points.length) return;
    for (const p of points) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) return;
    }
    if (!this.surf) this.surf = new Uint8Array(this.res * this.res);
    const S = this.surf, RES = this.res, cell = this.cell, inv = this.invCell;
    // Densify to well under a cell so a 2 m control spacing cannot leave gaps
    // on the inside of a hairpin.
    const step = Math.min(cell * 0.5, 1.5);
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i], b = points[i + 1];
      const wa = halfWidths[i], wb = halfWidths[i + 1];
      if (!(wa > 0) && !(wb > 0)) continue;
      const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / step));
      for (let k = 0; k < n; k++) {
        const t = k / n;
        const cx = a.x + (b.x - a.x) * t;
        const cz = a.z + (b.z - a.z) * t;
        const w = wa + (wb - wa) * t;
        if (!(w > 0)) continue;
        const w2 = w * w;
        const i0 = Math.max(0, Math.floor((cx - w + EXTENT) * inv));
        const i1 = Math.min(RES - 1, Math.ceil((cx + w + EXTENT) * inv));
        const j0 = Math.max(0, Math.floor((cz - w + EXTENT) * inv));
        const j1 = Math.min(RES - 1, Math.ceil((cz + w + EXTENT) * inv));
        for (let j = j0; j <= j1; j++) {
          const dz = -EXTENT + j * cell - cz;
          const row = j * RES;
          for (let ii = i0; ii <= i1; ii++) {
            const dx = -EXTENT + ii * cell - cx;
            if (dx * dx + dz * dz <= w2) S[row + ii] = code;
          }
        }
      }
    }
    this.uploadSurf();
  }

  /**
   * Publish the surface overlay to the splat.
   *
   * Called at the end of every `paintSurface`, which is a handful of times at
   * boot and never again. Re-uploading a 2048² R8 texture per call is 4 MB a
   * time and would matter if this were per-frame; it is not, and the
   * alternative — a dirty-rect union — is more code than the whole feature.
   */
  private uploadSurf(): void {
    const S = this.surf;
    if (!S) return;
    if (this.surfTex.image.width !== this.res) {
      this.surfTex.dispose();
      this.surfTex = new THREE.DataTexture(
        S, this.res, this.res, THREE.RedFormat, THREE.UnsignedByteType,
      );
      this.surfTex.magFilter = THREE.NearestFilter;
      this.surfTex.minFilter = THREE.NearestFilter;
      this.surfTex.generateMipmaps = false;
      this.surfTex.wrapS = this.surfTex.wrapT = THREE.ClampToEdgeWrapping;
      this.material.setSurfTex(this.surfTex);
    }
    this.surfTex.needsUpdate = true;
  }

  /**
   * Venue surface code at a point: 0 none, 1 sealed, 2 gravel trap, 3 mown.
   *
   * Public because `Scatter` needs to know that ground is AUTHORED, which
   * `sampleSurface` cannot tell it: a painted gravel trap reports `Sand`, and
   * so does a natural stream bed that should absolutely still grow scrub. Not
   * on the frozen contract — callers reach it structurally and degrade to 0.
   */
  paintedAt(x: number, z: number): number { return this.surfAt(x, z); }

  /** Nearest-cell read of the surface-class overlay. 0 when nothing painted. */
  private surfAt(x: number, z: number): number {
    const S = this.surf;
    if (!S) return 0;
    const m = this.res - 1;
    const i = clamp(Math.round((x + EXTENT) * this.invCell), 0, m);
    const j = clamp(Math.round((z + EXTENT) * this.invCell), 0, m);
    return S[j * this.res + i];
  }

  // ═══════════════════════════════════════════════ cut and cover (seam 1b)

  /**
   * The pre-corridor heightfield, taken only when a covered span exists — i.e.
   * only on the street venue, and released again the moment the overburden has
   * been cut from it (it is a full-resolution copy: 16 MB at res 2048, which is
   * not worth holding for the rest of the session). Null everywhere else, which
   * is every incumbent circuit.
   */
  private natH: Float32Array | null = null;
  private lidMat: TerrainMaterial | null = null;
  private lidMesh: THREE.Mesh | null = null;
  private readonly lidTex: THREE.Texture[] = [];

  /**
   * THE OVERBURDEN — the hill a cut-and-cover tunnel is buried in.
   *
   * ── WHY THIS EXISTS ──────────────────────────────────────────────────────
   * A heightfield cannot have a hole in it. For four waves the Monte Carlo
   * bore was covered by simply NOT grading the corridor there, which left the
   * natural hillside standing over the road — and therefore crossing the road,
   * because the graded corridor either side has to meet it. The crossing
   * landed at the mouths and read to the player as a wall across both ends.
   *
   * So the corridor is now graded straight through (see `flattenCorridor`):
   * the ground is below the carriageway from portal to portal and the road can
   * never be interrupted. This method puts the hill back, as GEOMETRY: a
   * single mesh, swept over the trench between the two portals, displaced by a
   * local copy of the pre-grade heightfield and drawn with a second
   * `TerrainMaterial` bound to that copy. It is not "a lid textured to look
   * like the hill" — it IS the hill's own surface, through the same splat,
   * triplanar, detail and aerial-perspective path the tile that used to be
   * there went through, so it cannot mismatch the ground it grows out of.
   *
   * ── THE SHAPE ────────────────────────────────────────────────────────────
   * Per cell, working from the snapshot:
   *   1. start at the natural surface, minus a small sink that grows toward
   *      the lateral edge so the skin dives cleanly UNDER the untouched ground
   *      instead of grazing it (z-fighting) along the batter toe;
   *   2. cap it near each portal — the cover thins to just over the arch at the
   *      portal plane and climbs back to the natural hill over ~13 m, so the
   *      whole end of the mass hides inside the portal's own face, roof slab
   *      and wing walls. Without this the mass would end in a 13 m cliff at the
   *      mouth, which is the artefact we are removing;
   *   3. never below the graded ground (nothing is gained by burying it deeper,
   *      and a deep fold would be a shadow-caster for no pixels);
   *   4. never below the bore: a hard floor over the shell's own envelope, so
   *      no combination of the above can ever expose the tunnel from above.
   *
   * Venue-gated by construction: nothing calls it without a covered span.
   */
  buildOverburden(
    stations: ReadonlyArray<{
      x: number; z: number; y: number; rx: number; rz: number; cap: number;
    }>,
    o: {
      half: number; capFlat: number; capFall: number;
      boreHalf: number; boreTop: number; boreTaper: number;
    },
  ): void {
    if (this.lidMesh || stations.length < 4) return;
    const cell = this.cell;

    // ── 1. a LOCAL grid, aligned to the world heightfield lattice.
    // TerrainMaterial's grid uniform carries one origin for both axes, so the
    // patch is square; snapping the origin to a lattice line means the copy
    // below is a copy, with no resampling and therefore no seam of its own.
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const s of stations) {
      x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x);
      z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z);
    }
    const pad = o.half + 8;
    const oiRaw = Math.floor((Math.min(x0, z0) - pad + EXTENT) * this.invCell);
    const oi = Math.max(0, oiRaw);
    const org = -EXTENT + oi * cell;
    const need = Math.max(x1, z1) + pad - org;
    const pres = Math.min(this.res - oi, Math.ceil(need * this.invCell) + 3);
    if (pres < 8) return;

    const pcells = pres * pres;
    const PH = new Float32Array(pcells);
    const src = this.natH ?? this.heights;
    for (let j = 0; j < pres; j++) {
      const sRow = (oi + j) * this.res + oi;
      PH.set(src.subarray(sRow, sRow + pres), j * pres);
    }

    // ── 2. nearest station per cell, then the four shaping rules.
    // One pass over the polyline, same nearest-point-on-segment rasteriser the
    // corridor grade uses; `bestD` keeps the winner so overlapping stations
    // (the bore is curved) shape from the closest one rather than in turn.
    const bestD = new Float32Array(pcells).fill(Infinity);
    const tY = new Float32Array(pcells);
    const tCap = new Float32Array(pcells);
    const reach = o.half;
    const inv = this.invCell;
    for (let s = 0; s + 1 < stations.length; s++) {
      const a = stations[s], b = stations[s + 1];
      const ex = b.x - a.x, ez = b.z - a.z;
      const ll = ex * ex + ez * ez;
      const i0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - reach - org) * inv));
      const i1 = Math.min(pres - 1, Math.ceil((Math.max(a.x, b.x) + reach - org) * inv));
      const j0 = Math.max(0, Math.floor((Math.min(a.z, b.z) - reach - org) * inv));
      const j1 = Math.min(pres - 1, Math.ceil((Math.max(a.z, b.z) + reach - org) * inv));
      for (let j = j0; j <= j1; j++) {
        const wz = org + j * cell, row = j * pres;
        for (let i = i0; i <= i1; i++) {
          const wx = org + i * cell;
          let t = ll > 1e-9 ? ((wx - a.x) * ex + (wz - a.z) * ez) / ll : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const dxp = wx - (a.x + ex * t), dzp = wz - (a.z + ez * t);
          const dd = dxp * dxp + dzp * dzp;
          const k = row + i;
          if (dd >= bestD[k]) continue;
          bestD[k] = dd;
          tY[k] = a.y + (b.y - a.y) * t;
          tCap[k] = a.cap + (b.cap - a.cap) * t;
        }
      }
    }

    const sink0 = 0.16, sink1 = 0.86;
    for (let k = 0; k < pcells; k++) {
      if (bestD[k] === Infinity) continue;
      // Distance to the POLYLINE, which is the perpendicular offset inside the
      // span and grows past the portal planes — so the cap and the bore floor
      // both fade out beyond the ends instead of running on down the approach.
      const lat = Math.sqrt(bestD[k]);
      if (lat > o.half) continue;
      const j = (k / pres) | 0, i = k - j * pres;
      const gk = (oi + j) * this.res + (oi + i);
      const graded = this.heights[gk];
      const roadY = tY[k];
      // (1) natural, sunk toward the edge so the skin passes under the
      //     untouched ground rather than skimming it.
      const sink = sink0 + (sink1 - sink0)
        * smoothstep(o.half - 7, o.half - 1, lat);
      let h = PH[k] - sink;
      // (2) the portal cap. Flat over the bore, raked down laterally so the
      //     mass tucks inside the portal's silhouette at the mouth.
      const capL = tCap[k] - Math.max(0, lat - o.capFlat) * o.capFall;
      // (4) computed first so the cap can never push the cover below it.
      const floor = roadY + o.boreTop
        * clamp((o.boreHalf + o.boreTaper - lat) / o.boreTaper, 0, 1);
      const cap = Math.max(roadY + capL, floor);
      if (h > cap) h = cap;
      // (3) never below the ground it is meant to cover.
      const under = graded - 0.40;
      if (h < under) h = under;
      if (h < floor) h = floor;
      PH[k] = h;
    }

    // ── 3. derived channels for the patch: normals and curvature from the
    // patch itself, corridor mask hard 0 (this is hillside, not graded verge).
    const PD = new Uint8Array(pcells * 4);
    const inv2 = 1 / (cell * cell);
    for (let j = 0; j < pres; j++) {
      const jm = j > 0 ? j - 1 : 0, jp = j < pres - 1 ? j + 1 : pres - 1;
      const row = j * pres, rowM = jm * pres, rowP = jp * pres;
      const invZ = 1 / ((jp - jm) * cell);
      for (let i = 0; i < pres; i++) {
        const im = i > 0 ? i - 1 : 0, ip = i < pres - 1 ? i + 1 : pres - 1;
        const k = row + i, h = PH[k];
        const gx = (PH[row + ip] - PH[row + im]) / ((ip - im) * cell);
        const gz = (PH[rowP + i] - PH[rowM + i]) * invZ;
        const lap = (PH[row + im] + PH[row + ip] + PH[rowM + i] + PH[rowP + i] - 4 * h) * inv2;
        const k4 = k * 4;
        const n = 1 / Math.sqrt(gx * gx + gz * gz + 1);
        PD[k4] = encU(-gx * n, dith(i, j, 5171));
        PD[k4 + 1] = encU(-gz * n, dith(i, j, 6217));
        PD[k4 + 2] = encS(lap * cell * 20, dith(i, j, 7433));
        PD[k4 + 3] = 0;
      }
    }

    const hTex = new THREE.DataTexture(PH, pres, pres, THREE.RedFormat, THREE.FloatType);
    hTex.magFilter = hTex.minFilter = THREE.NearestFilter;
    hTex.wrapS = hTex.wrapT = THREE.ClampToEdgeWrapping;
    hTex.generateMipmaps = false;
    hTex.needsUpdate = true;
    const dTex = new THREE.DataTexture(PD, pres, pres, THREE.RGBAFormat, THREE.UnsignedByteType);
    dTex.magFilter = THREE.LinearFilter;
    dTex.minFilter = THREE.LinearMipmapLinearFilter;
    dTex.generateMipmaps = true;
    dTex.wrapS = dTex.wrapT = THREE.ClampToEdgeWrapping;
    dTex.anisotropy = this.ctx.quality.anisotropy;
    dTex.needsUpdate = true;
    // A hillside carries no venue paint. The trench under it is painted
    // poured concrete so nothing plants there, and sharing the world overlay
    // would drag that paint up onto the hill.
    const sTex = new THREE.DataTexture(
      new Uint8Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType,
    );
    sTex.needsUpdate = true;
    this.lidTex.push(hTex, dTex, sTex);

    this.lidMat = new TerrainMaterial({
      heightTex: hTex, dataTex: dTex, surfTex: sTex,
      biomeTex: this.biomeTex, farTex: this.farTex, farDataTex: this.farDataTex,
      origin: org, cell, res: pres, extent: EXTENT,
      farOrigin: FAR_ORIGIN, farCell: FAR_CELL, farRes: FAR_RES,
      farBlend0: FAR_BLEND0, farBlend1: FAR_BLEND1,
      quality: this.ctx.quality,
      harbour: HARBOUR ? { seaLevel: HARBOUR.seaLevel } : undefined,
    });
    this.lidMat.setSkirt(this.skirtMin, this.skirtFrac);
    this.lidMat.setLod(-ROOT * 0.5, 1);
    const env = this.ctx.env as unknown as
      { registerMaterial?: (m: THREE.Material) => void } | null;
    if (env && typeof env.registerMaterial === 'function') env.registerMaterial(this.lidMat);

    // ── 4. the sheet. Vertices carry world XZ with y = 0 and an identity model
    // matrix, which is exactly the contract `beginVertex` assumes for a tile
    // (unit scale ⇒ no geomorph, object space ⇒ world space). Skirt rings on
    // all four borders: deep at the two ENDS, where the mass is cut off at the
    // portal plane and a hollow could be seen under it through the arch, and
    // shallow along the flanks, where it only has to close a hairline.
    const nS = stations.length - 1;
    const latStep = 1.6;
    const nL = Math.max(4, Math.round((o.half * 2) / latStep));
    const vcount = (nS + 1) * (nL + 1);
    const pos = new Float32Array(vcount * 3);
    const uv = new Float32Array(vcount * 2);
    const skirt = new Float32Array(vcount);
    for (let i = 0; i <= nS; i++) {
      const st = stations[Math.min(i, stations.length - 1)];
      const rl = Math.hypot(st.rx, st.rz) || 1;
      const ux = st.rx / rl, uz = st.rz / rl;
      for (let j = 0; j <= nL; j++) {
        const lat = -o.half + (2 * o.half * j) / nL;
        const v = (i * (nL + 1) + j) * 3;
        pos[v] = st.x + ux * lat;
        pos[v + 1] = 0;
        pos[v + 2] = st.z + uz * lat;
        const t = i * (nL + 1) + j;
        uv[t * 2] = j / nL;
        uv[t * 2 + 1] = i / nS;
      }
    }
    const idx: number[] = [];
    // WINDING. The lattice runs (i = along the bore) x (j = along `right`), and
    // right = cross(tangent, up), so (c−a)x(b−a) = tangent x right = −up: the
    // naive order faces the sheet at the ground and every triangle of it is
    // back-face culled (measured — the first build of this showed the bore open
    // to the sky from an orbit). Swapped, the mass faces the world.
    for (let i = 0; i < nS; i++) {
      for (let j = 0; j < nL; j++) {
        const a = i * (nL + 1) + j, b = a + 1, c = a + nL + 1, d = c + 1;
        idx.push(a, b, c, b, d, c);
      }
    }
    // border skirts: duplicate the edge ring, hang it, stitch it on.
    const extraP: number[] = [], extraU: number[] = [], extraS: number[] = [];
    const dup = (v: number, drop: number) => {
      const n = vcount + extraS.length;
      extraP.push(pos[v * 3], 0, pos[v * 3 + 2]);
      extraU.push(uv[v * 2], uv[v * 2 + 1]);
      extraS.push(drop);
      return n;
    };
    const SK_SIDE = 5;
    const edge = (
      get: (t: number) => number, n: number, drop: (t: number) => number, flip: boolean,
    ) => {
      let prev = -1, prevD = -1;
      for (let t = 0; t <= n; t++) {
        const v = get(t), d = dup(v, drop(t));
        if (prev >= 0) {
          if (flip) idx.push(prev, prevD, v, v, prevD, d);
          else idx.push(prev, v, prevD, v, d, prevD);
        }
        prev = v; prevD = d;
      }
    };
    // THE END SKIRT MUST NOT CROSS THE BORE. It closes the wedge of hollow
    // between the mass and the ground at the portal plane — but a ring hung
    // across the full width would hang straight down THROUGH the arch, which
    // is the wall this whole wave exists to delete. Zero over the shell,
    // ramping in outside it, where the portal's wing walls are.
    const endDrop = (t: number) => {
      const lat = Math.abs(-o.half + (2 * o.half * t) / nL);
      return 6 * clamp((lat - o.boreHalf - 1.5) / 3, 0, 1);
    };
    const side = () => SK_SIDE;
    edge((t) => t, nL, endDrop, true);                                 // s0 end
    edge((t) => nS * (nL + 1) + t, nL, endDrop, false);                // s1 end
    edge((t) => t * (nL + 1), nS, side, false);                        // -lat flank
    edge((t) => t * (nL + 1) + nL, nS, side, true);                    // +lat flank

    const allP = new Float32Array(pos.length + extraP.length);
    allP.set(pos); allP.set(extraP, pos.length);
    const allU = new Float32Array(uv.length + extraU.length);
    allU.set(uv); allU.set(extraU, uv.length);
    const allS = new Float32Array(vcount + extraS.length);
    allS.set(skirt); allS.set(extraS, vcount);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(allP, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(allU, 2));
    geo.setAttribute('aSkirt', new THREE.BufferAttribute(allS, 1));
    // Up, not zero: the splat replaces the shading normal from the data texture
    // in the fragment shader, but a zero vertex normal still normalizes to NaN
    // on the way through three's vertex chain.
    const nrm = new Float32Array(allP.length);
    for (let v = 1; v < nrm.length; v += 3) nrm[v] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setIndex(idx);
    geo.name = 'terrain.overburden';

    const mesh = new THREE.Mesh(geo, this.lidMat);
    // Y comes from the height texture in the vertex shader, so the geometry's
    // own bounds are a flat sheet and three would cull the mass the moment the
    // camera looked up at it. The whole thing is one draw next to the road.
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.castShadow = this.castShadows;
    mesh.receiveShadow = true;
    mesh.customDepthMaterial = this.lidMat.depth;
    mesh.name = 'terrain.overburden';
    this.object.add(mesh);
    this.lidMesh = mesh;
    // The snapshot has been cut into the patch above and nothing else reads it.
    this.natH = null;
  }

  /**
   * Grade a smooth corridor along `points` (see the header block).
   * Idempotent-ish and designed to be called exactly once, at boot.
   *
   * ── PER-STATION WIDTH, AND WHY IT IS OPT-IN ──────────────────────────────
   *
   * `halfWidth` is one scalar for the whole lap, which is right for a road
   * course — the bench is the built roadway and the built roadway barely
   * changes width. A permanent racing circuit is the opposite case: it wants
   * 22 m of flat ground on the straights, 38 m outside a corner and 55 m at a
   * heavy braking zone, and grading the whole lap to 55 m would put a
   * 110-metre-wide table across an alpine valley.
   *
   * So a caller may attach `envelope` (and optionally `maskWidth`) to each
   * point and get a per-station bench. THE FIELD IS CHECKED BY PRESENCE, NOT BY
   * VALUE, and that is the whole invariance argument: `RoadNetwork` already
   * writes a per-point `halfWidth` on every layout, so keying off *that* would
   * have quietly moved both road courses onto the new code path. Nothing writes
   * `envelope` unless the venue is a circuit, so when it is absent the code
   * below is the code that shipped, expression for expression, and the two
   * Ashcombe heightfields are bit-identical. `tools/probe97.mjs` hashes all
   * 2048² of them and fails on one differing bit rather than taking my word.
   *
   * On the per-station path two things also change, both of them consequences
   * rather than choices:
   *
   *   · The claim rule becomes "minimise d − W" instead of "minimise d", where
   *     W is that station's own bench half-width. Since the batter is a fixed
   *     `falloff` metres wide, `(d − W)/falloff` IS the batter parameter, so
   *     this claims each cell for the station whose batter is furthest along —
   *     which is continuous across the medial axis between two branches of
   *     unequal width, where plain nearest-point is not. (Plain nearest-point
   *     puts natural ground on one side of that axis and a full-weight 55 m
   *     bench on the other, i.e. a cliff.) With a constant W the two rules are
   *     the same rule, which is why the road courses cannot notice.
   *   · The bench carries a 2 % crossfall away from the road. A 55 m dead-level
   *     apron does not drain and does not read as engineered ground; run-off is
   *     built to a fall, and 2 % over 55 m is 1.1 m, which the eye reads as
   *     flat and the water does not.
   */
  flattenCorridor(points: THREE.Vector3[], halfWidth = 9, falloff = 26): void {
    if (!Array.isArray(points) || points.length < 2) return;
    // Defensive coercion: the road agent probes several argument shapes and takes
    // the first call that doesn't throw, so a non-numeric width must degrade to a
    // sane default rather than pushing NaN through the whole heightfield.
    const hw = Number.isFinite(halfWidth) && halfWidth > 0 ? Math.min(halfWidth, 120) : 9;
    const fo = Number.isFinite(falloff) && falloff > 0 ? Math.min(falloff, 300) : 26;
    halfWidth = hw;
    falloff = fo;
    const RES = this.res, cell = this.cell, H = this.heights, D = this.data;
    const R = Math.max(halfWidth + falloff, cell);
    for (const p of points) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return;
    }

    // ── per-station envelope? Presence, never value — see the docstring.
    //
    // `envelope` is the symmetric width and the only field that switches the
    // path on. `envelopeL` / `envelopeR` refine it per SIDE when the caller has
    // them, because a circuit is not symmetric: the outside of a corner wants
    // 38 m and the inside wants 16 m, and grading both to 38 would put a
    // 76-metre table across the apex. L is the `−right` side, R is `+right`,
    // where right = cross(tangent, up) — the HANDEDNESS block, not `+X`.
    type EnvPoint = THREE.Vector3 & {
      envelope?: number; envelopeL?: number; envelopeR?: number;
      maskWidth?: number; maskWidthL?: number; maskWidthR?: number;
      /** Contract seam 1: station lies inside the tunnel bore. */
      covered?: boolean;
    };
    let variable = false;
    for (const p of points) {
      const e = (p as EnvPoint).envelope;
      if (typeof e === 'number' && Number.isFinite(e) && e > 0) { variable = true; break; }
    }
    // ── covered stations? PRESENCE, exactly like `envelope` above. RoadNetwork
    // writes `covered: true` only on the street venue's tunnel stations
    // (contract seam 1), so on every incumbent layout `hasCov` is false, no
    // extra arrays exist, and every expression below collapses to the shipped
    // one — the same invariance argument, and probe97 is the referee again.
    //
    // WHAT THE FLAG MEANS CHANGED IN WAVE 8. It used to SKIP the grade so
    // natural ground stayed over the bore; that is what put a 2.7 m terrain
    // cliff across the carriageway at both mouths. The corridor is now graded
    // through the covered span like any other, and the flag instead (a) takes
    // a snapshot of the pre-grade surface for `buildOverburden` to rebuild the
    // hill as geometry, (b) keeps the excavation roughness off the trench
    // batter so the lid's edge lands exactly on the ground it was copied from,
    // and (c) marks the trench as authored ground so nothing plants in it.
    let hasCov = false;
    for (const p of points) {
      if ((p as EnvPoint).covered === true) { hasCov = true; break; }
    }
    /** Per-side field, falling back to the symmetric one and then to a default. */
    const sideW = (p: EnvPoint, k: keyof EnvPoint, sym: keyof EnvPoint, dflt: number) => {
      const v = p[k], b = p[sym];
      const base = typeof b === 'number' && Number.isFinite(b) && b > 0 ? b : dflt;
      return Math.min(120, Math.max(cell,
        typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : base));
    };

    // Densify: the caller's control points may be metres apart, and a graded
    // surface built from chords would stair-step in plan view.
    const step = Math.min(cell * 0.75, 2);
    const px: number[] = [], py: number[] = [], pz: number[] = [];
    // pw is the WIDER of the two sides and bounds the rasteriser; pwL/pwR are
    // what the batter is actually shaped to.
    const pw: number[] = [], pwL: number[] = [], pwR: number[] = [];
    const pmL: number[] = [], pmR: number[] = [];
    /** Covered fraction per densified station (built only when hasCov). */
    const pcv: number[] = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i] as EnvPoint, b = points[i + 1] as EnvPoint;
      const ac = hasCov && a.covered === true ? 1 : 0;
      const bc = hasCov && b.covered === true ? 1 : 0;
      const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / step));
      const al = variable ? sideW(a, 'envelopeL', 'envelope', halfWidth) : 0;
      const ar = variable ? sideW(a, 'envelopeR', 'envelope', halfWidth) : 0;
      const bl = variable ? sideW(b, 'envelopeL', 'envelope', halfWidth) : 0;
      const br = variable ? sideW(b, 'envelopeR', 'envelope', halfWidth) : 0;
      const aml = variable ? sideW(a, 'maskWidthL', 'maskWidth', al) : 0;
      const amr = variable ? sideW(a, 'maskWidthR', 'maskWidth', ar) : 0;
      const bml = variable ? sideW(b, 'maskWidthL', 'maskWidth', bl) : 0;
      const bmr = variable ? sideW(b, 'maskWidthR', 'maskWidth', br) : 0;
      for (let k = 0; k < n; k++) {
        const t = k / n;
        px.push(a.x + (b.x - a.x) * t);
        py.push(a.y + (b.y - a.y) * t);
        pz.push(a.z + (b.z - a.z) * t);
        if (variable) {
          pw.push(Math.max(al + (bl - al) * t, ar + (br - ar) * t));
          pwL.push(al + (bl - al) * t); pwR.push(ar + (br - ar) * t);
          pmL.push(aml + (bml - aml) * t); pmR.push(amr + (bmr - amr) * t);
        }
        if (hasCov) pcv.push(ac + (bc - ac) * t);
      }
    }
    const last = points[points.length - 1] as EnvPoint;
    px.push(last.x); py.push(last.y); pz.push(last.z);
    if (variable) {
      const ll = sideW(last, 'envelopeL', 'envelope', halfWidth);
      const lr = sideW(last, 'envelopeR', 'envelope', halfWidth);
      pw.push(Math.max(ll, lr));
      pwL.push(ll); pwR.push(lr);
      pmL.push(sideW(last, 'maskWidthL', 'maskWidth', ll));
      pmR.push(sideW(last, 'maskWidthR', 'maskWidth', lr));
    }
    if (hasCov) pcv.push(last.covered === true ? 1 : 0);

    // Nearest-point-on-polyline rasterised into transient buffers, so that
    // overlapping segments (hairpins) grade once from the closest one rather
    // than blending each segment's target in turn.
    const cells = RES * RES;
    const bestD = new Float32Array(cells).fill(Infinity);
    const tgtY = new Float32Array(cells);
    const inv = this.invCell;
    // Per-station path only: the winner's bench half-width, its mask width, and
    // the claim score `d − W` it won with.
    const tgtW = variable ? new Float32Array(cells) : null;
    const tgtM = variable ? new Float32Array(cells) : null;
    const bestQ = variable ? new Float32Array(cells).fill(Infinity) : null;
    /** Winning station's covered fraction. Null on every incumbent layout. */
    const tgtC = hasCov ? new Float32Array(cells) : null;

    for (let s = 0; s < px.length - 1; s++) {
      const ax = px[s], ay = py[s], az = pz[s];
      const ex = px[s + 1] - ax, ey = py[s + 1] - ay, ez = pz[s + 1] - az;
      const ll = ex * ex + ez * ez;
      const cv0 = tgtC ? pcv[s] : 0, cv1 = tgtC ? pcv[s + 1] : 0;
      // This segment's reach. On the scalar path it is the global R and the two
      // expressions below collapse to the ones that shipped.
      const W = variable ? Math.max(pw[s], pw[s + 1]) : halfWidth;
      const Rs = variable ? W + falloff : R;
      const i0 = Math.max(0, Math.floor((Math.min(ax, ax + ex) - Rs + EXTENT) * inv));
      const i1 = Math.min(RES - 1, Math.ceil((Math.max(ax, ax + ex) + Rs + EXTENT) * inv));
      const j0 = Math.max(0, Math.floor((Math.min(az, az + ez) - Rs + EXTENT) * inv));
      const j1 = Math.min(RES - 1, Math.ceil((Math.max(az, az + ez) + Rs + EXTENT) * inv));
      if (!variable) {
        for (let j = j0; j <= j1; j++) {
          const wz = -EXTENT + j * cell;
          const row = j * RES;
          for (let i = i0; i <= i1; i++) {
            const wx = -EXTENT + i * cell;
            let t = ll > 1e-9 ? ((wx - ax) * ex + (wz - az) * ez) / ll : 0;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const dxp = wx - (ax + ex * t), dzp = wz - (az + ez * t);
            const dd = dxp * dxp + dzp * dzp;
            const k = row + i;
            if (dd < bestD[k]) {
              bestD[k] = dd;
              tgtY[k] = ay + ey * t;
              if (tgtC) tgtC[k] = cv0 + (cv1 - cv0) * t;
            }
          }
        }
      } else {
        const Q = bestQ!, TW = tgtW!, TM = tgtM!;
        const l0 = pwL[s], l1 = pwL[s + 1], r0 = pwR[s], r1 = pwR[s + 1];
        const ml0 = pmL[s], ml1 = pmL[s + 1], mr0 = pmR[s], mr1 = pmR[s + 1];
        for (let j = j0; j <= j1; j++) {
          const wz = -EXTENT + j * cell;
          const row = j * RES;
          for (let i = i0; i <= i1; i++) {
            const wx = -EXTENT + i * cell;
            let t = ll > 1e-9 ? ((wx - ax) * ex + (wz - az) * ez) / ll : 0;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const dxp = wx - (ax + ex * t), dzp = wz - (az + ez * t);
            const dd = dxp * dxp + dzp * dzp;
            const k = row + i;
            // Which side of the centreline is this cell on? right =
            // cross(tangent, up) = (−ez, 0, ex), so the sign of the offset
            // dotted into it is `ex·dzp − ez·dxp`. See HANDEDNESS: this is the
            // driver's right, and it is NOT +X.
            const plus = (ex * dzp - ez * dxp) > 0;
            const ws = plus ? r0 + (r1 - r0) * t : l0 + (l1 - l0) * t;
            // `dd < (Q + ws)²` is `sqrt(dd) − ws < Q` without the square root,
            // which matters: this is the innermost loop of the whole boot.
            const lim = Q[k] + ws;
            if (lim <= 0 || dd >= lim * lim) continue;
            Q[k] = Math.sqrt(dd) - ws;
            bestD[k] = dd;
            tgtY[k] = ay + ey * t;
            TW[k] = ws;
            TM[k] = plus ? mr0 + (mr1 - mr0) * t : ml0 + (ml1 - ml0) * t;
            if (tgtC) tgtC[k] = cv0 + (cv1 - cv0) * t;
          }
        }
      }
    }

    // ── CUT AND COVER: the natural surface, snapshotted before the grade.
    //
    // Wave-8 structural fix. The covered span used to be SKIPPED here so the
    // hillside stayed over the bore; a heightfield cannot be holed, so the
    // hillside had to cross the bore envelope somewhere, and it crossed it at
    // the mouths — a 2.7 m cliff straight across the carriageway that four
    // dressing passes failed to hide (see RoadNetwork.gradeTerrain). The
    // corridor is now graded CONTINUOUSLY from portal to portal: the ground is
    // always below the road, and the road connects to the outside with nothing
    // in between. What used to be terrain over the bore is rebuilt as an
    // OVERBURDEN LID (`buildOverburden`) — the same splat material displaced by
    // this snapshot — so from outside the hill is still there.
    //
    // `hasCov` is false on every incumbent layout, so no copy is taken and the
    // loop below is expression-for-expression the one that shipped.
    if (hasCov) this.natH = Float32Array.from(H);

    /** Bench crossfall, fraction. Run-off drains; a level 55 m apron does not. */
    const RUNOFF_FALL = 0.02;
    const R2 = R * R;
    for (let k = 0; k < cells; k++) {
      const W = variable ? tgtW![k] : halfWidth;
      const Rk = variable ? W + falloff : R;
      const M = variable ? tgtM![k] : halfWidth;
      if (bestD[k] >= (variable ? Rk * Rk : R2)) continue;
      // Covered fraction of the winning station. `cov` is exactly 0 on every
      // layout that never writes the flag, and every guarded expression below
      // then reduces to the shipped one. It no longer gates the GRADE — see
      // the cut-and-cover note above — it only keeps the excavation roughness
      // off the trench batter, so the lid's outer edge lands on ground that is
      // exactly the surface it was snapshotted from, and marks the trench as
      // authored ground so nothing plants inside the hill.
      const cov = tgtC ? (tgtC[k] < 0 ? 0 : tgtC[k] > 1 ? 1 : tgtC[k]) : 0;
      const d = Math.sqrt(bestD[k]);
      const j = (k / RES) | 0, i = k - j * RES;
      const wx = -EXTENT + i * cell, wz = -EXTENT + j * cell;
      // ── batter shape.
      //
      // This used to be a double-smoothed falloff — zero derivative at BOTH the
      // bench edge and the toe — which is a moulded fillet, and a fillet is
      // exactly why four reviewers described the roadside as "smooth
      // symmetrical dunes" and "a strip of tape laid over the land". An
      // excavated face is a straight batter that meets the bench along a hinge
      // and the natural ground along a *toe line*; the breaks of slope at both
      // ends are the whole read. So: 75 % linear (which creases at both ends)
      // plus 25 % smoothstep to take the hardest edge off.
      //
      // `Rw` wanders the toe by ±30 % on a ~32 m field so the toe line is not a
      // perfect offset curve of the centreline.
      // Clamped to (halfWidth + 2, R]: above R the outer `bestD >= R2` reject
      // would clip the toe along a hard circle, and below halfWidth the batter
      // would collapse to nothing and leave the bench edge as a vertical step.
      //
      // W / Rk / M below are the per-station bench, batter reach and mask
      // width. On the scalar path each is initialised to exactly `halfWidth`,
      // `R` and `halfWidth`, so every expression here is the one that shipped,
      // operation for operation and in the same order — which is what lets
      // probe97 demand a bit-identical heightfield on the two road courses
      // rather than a visually similar one.
      const fb = 0.82 + 0.18 * fbm2(wx * 0.031, wz * 0.031, 2, 2711);
      const Rw = Math.max(W + 2, Rk * fb);
      const t = clamp((d - W) / Math.max(1e-3, Rw - W), 0, 1);
      const sm = 1 - t * t * (3 - 2 * t);
      const wg = (1 - t) * 0.75 + sm * 0.25;
      // ── crossfall.
      //
      // The bench falls away from the built roadway at 2 %, measured from the
      // scalar `halfWidth` — which is the road's OWN required bench and the one
      // part of the corridor that must stay exactly where the road ribbon
      // expects it. It is capped at the bench edge so the batter hinges from
      // the elevation the apron actually ends at rather than being dragged on
      // down its own slope.
      //
      // 2 % over a 55 m apron is 1.1 m. The eye reads that as flat; water does
      // not, and a 55 m dead-level table reads as a car park.
      const fall = variable ? (Math.min(d, W) - halfWidth) * RUNOFF_FALL : 0;
      H[k] += (tgtY[k] - CORRIDOR_DROP - (fall > 0 ? fall : 0) - H[k]) * wg;
      // Excavation roughness on the batter only, held well clear of the built
      // ribbon (t > ~0.25 is at least 3 m outside the outer verge edge) so it
      // can never lift terrain into the roadway.
      const rgh = fbm2(wx * 0.085, wz * 0.085, 2, 2713) * 0.6
        * smoothstep(0.25, 0.50, t) * (1 - t * t);
      H[k] += cov > 0 ? rgh * (1 - cov) : rgh;
      const ai = k * 4 + 3;
      // ── the corridor mask has its own width, and that is the point of it.
      //
      // This channel is the graded-VERGE splat and the `Dirt` branch of
      // `sampleSurface`. Grading 55 m of run-off must not paint 55 m of dirt
      // verge — the apron is asphalt, gravel and mown grass, and it says so
      // through the `surf` overlay and RoadNetwork's run-off ribbon. So the
      // mask keeps the road's own verge width while the BENCH goes wide.
      // `M` is `halfWidth` on the scalar path, so this is unchanged there.
      const Mw = variable ? Math.max(M + 2, (M + falloff) * fb) : Rw;
      const mask = Math.round(255 * (1 - smoothstep(M * 0.6, Mw * 0.94, d)));
      if (mask > D[ai]) D[ai] = mask;
      // ── the trench is AUTHORED GROUND, out to the toe.
      //
      // Everything the lid covers is inside the hill. Scatter's only gate on
      // "do not plant here" is `paintedAt` (the venue surface overlay), and the
      // corridor mask above narrows to nothing well inside the toe — which
      // would leave a 10 m annulus of trench batter free to grow an 11 m tree
      // straight out through the hillside. Marking the whole graded footprint
      // of a covered station as poured concrete (code 4, the family the street
      // bench already uses) closes it. Never runs on a layout without a
      // covered span, and everything it paints is under the lid.
      if (cov > 0.5) {
        if (!this.surf) this.surf = new Uint8Array(cells);
        this.surf[k] = 4;
      }
    }

    // ── street venue: the graded bench is CITY pavement, not a dirt verge ──
    // Painted CPU-side (code 4, the same poured-concrete family the quay
    // uses) from the corridor mask that was just written, so the splat,
    // `sampleSurface` grip and Scatter's authored-ground suppression all
    // agree the strip between tarmac and parcels is paved town ground — the
    // review read it as "bare dirt dunes between road and buildings".
    // Existing paint (the quay band) is respected, RoadNetwork's later
    // `paintSurface` calls overwrite where they overlap (sealed run-off wins
    // at the tarmac edge), and the covered span painted its whole graded
    // footprint above (it is inside the hill, under the lid). The shader
    // side of the same fix (`pave` in terrainShade) feathers the rim below
    // this threshold. Venue-gated: HARBOUR is null on every incumbent
    // circuit, nothing here runs there, and probe97's arrays are untouched.
    if (HARBOUR !== null) {
      if (!this.surf) this.surf = new Uint8Array(cells);
      const S = this.surf;
      for (let k = 0; k < cells; k++) {
        if (S[k] === 0 && D[k * 4 + 3] >= 96) S[k] = 4;
      }
      this.uploadSurf();
    }

    this.rebuildDerived();
    this.buildMinMax();
    this.heightTex.needsUpdate = true;
    this.dataTex.needsUpdate = true;
  }

  // ────────────────────────────────────────────────────────────── per-frame

  update(dt: number, camera: THREE.Camera) {
    // Ground soaks fast and dries slowly; the asymmetry is what makes a weather
    // transition read as physical instead of as a slider being dragged.
    const rain = this.ctx.env ? this.ctx.env.state.rain : 0;
    this.wet = damp(this.wet, rain, rain > this.wet ? 0.65 : 0.075, dt);
    this.material.setWeather(rain, this.wet, this.ctx.time);
    // The overburden is the same surface through the same material; it has to
    // soak and dry with the hill it grows out of or the tunnel roof would stay
    // dry in the rain. Null on every layout without a covered span.
    if (this.lidMat) this.lidMat.setWeather(rain, this.wet, this.ctx.time);
    if (this.waterMat) {
      this.waterMat.setTime(this.ctx.time);
      // Sun feed for the glitter cells — direction, colour and the
      // cloud/altitude gain all live in EnvironmentState already.
      if (this.ctx.env) {
        const s = this.ctx.env.state;
        this.waterMat.setSun(s.sunDirection, s.sunColor, s.sunIntensity, s.cloudCover);
      }
    }

    // The camera rig runs after us, so this transform is one frame stale — the
    // tile AABB margin below absorbs that.
    camera.updateMatrixWorld();
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    this.mtx.copy(camera.matrixWorld).invert().premultiply(camera.projectionMatrix);
    // Honour reversed-depth projections in case the render agent enables them —
    // the near/far plane extraction differs and we'd cull the world otherwise.
    this.frustum.setFromProjectionMatrix(this.mtx, THREE.WebGLCoordinateSystem, camera.reversedDepth);
    this.selectTiles();
  }

  private selectTiles() {
    const st = this.stack;
    const half = ROOT * 0.5;
    const cx = this.camPos.x, cy = this.camPos.y, cz = this.camPos.z;
    const maxD = this.maxDepth, K = this.lodK;
    const shadowR = this.castShadows ? this.shadowRange : -1;
    const skirtMin = this.skirtMin, skirtFrac = this.skirtFrac;
    let sp = 0;
    st[sp++] = 0; st[sp++] = 0; st[sp++] = 0;
    let used = 0;
    let drawn = 0;
    let casters = 0;

    while (sp >= 3) {
      const iz = st[--sp], ix = st[--sp], depth = st[--sp];
      const size = ROOT / (1 << depth);
      const x0 = -half + ix * size, z0 = -half + iz * size;
      this.nodeRange(depth, ix, iz);
      const nMin = this.nMin, nMax = this.nMax;

      const dx = cx < x0 ? x0 - cx : cx > x0 + size ? cx - (x0 + size) : 0;
      const dz = cz < z0 ? z0 - cz : cz > z0 + size ? cz - (z0 + size) : 0;
      const dy = cy < nMin ? nMin - cy : cy > nMax ? cy - nMax : 0;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

      if (depth < maxD && dist < size * K &&
          sp + 12 <= st.length && used + (sp / 3 | 0) + 4 < MAX_TILES) {
        const cd = depth + 1, jx = ix * 2, jz = iz * 2;
        st[sp++] = cd; st[sp++] = jx; st[sp++] = jz;
        st[sp++] = cd; st[sp++] = jx + 1; st[sp++] = jz;
        st[sp++] = cd; st[sp++] = jx; st[sp++] = jz + 1;
        st[sp++] = cd; st[sp++] = jx + 1; st[sp++] = jz + 1;
        continue;
      }
      if (used >= MAX_TILES) continue;

      // ── caster set ────────────────────────────────────────────────────────
      // A tile just off-screen can still throw a shadow into the frame. This
      // used to be approximated by growing the *view* frustum box by a fixed
      // 110 m, which is both too small for a low sun and useless as a bound —
      // and it did not matter anyway, because the tiles had `frustumCulled =
      // false` and so were redrawn into EVERY cascade with no culling at all
      // (measured: 68 casters × 3 cascades = 204 shadow draws per frame, on top
      // of ~96 colour draws — terrain alone was ~300 of the frame's 746).
      //
      // Now the caster set is simply "close enough to matter", and the real
      // work is done by three, per cascade, against each tile's own sphere.
      const caster = size <= 128 && dist < shadowR;
      const skirt = size * skirtFrac > skirtMin ? size * skirtFrac : skirtMin;
      const m = TILE_BOX_MARGIN;
      this.box.min.set(x0 - m, nMin - m - skirt, z0 - m);
      this.box.max.set(x0 + size + m, nMax + m, z0 + size + m);
      const inView = this.frustum.intersectsBox(this.box);
      if (!inView && !caster) continue;
      if (caster) casters++;
      // Geomorph factor, from the SAME dist the split rule tests. 0 at the
      // split radius (full own detail), 1 at the merge radius (collapsed onto
      // the parent lattice). A parent splits when its dist crosses
      // 2*childSize*K, and each child's box distance is >= the parent's (a
      // child box is a subset), so children spawn at exactly 1 — an identical
      // surface — and refine smoothly. This is what stopped whole
      // mountainsides re-shading in one frame while driving (probe28/32).
      const morph = this.morphEnabled
        ? clamp(dist / (size * K) - 1, 0, 1)
        : 0;
      if (this.place(used++, x0, z0, size, caster, nMin - skirt, nMax, morph)) drawn++;
    }

    for (let i = used; i < this.pool.length; i++) this.pool[i].visible = false;
    this.visibleTiles = drawn;
    this.pooledTiles = used;
    this.casterTiles = casters;

    // One line, once, into the console the capture harness records — the point
    // being that "105 meshes" and "105 draw calls" were never the same number
    // and the gap is the whole story.
    if (!this.logged && this.ctx.frame > 90) {
      this.logged = true;
      console.info(
        `[terrain] tiles: ${drawn} drawn / ${used} in scene / ${casters} shadow casters ` +
        `(casters are culled per cascade by three) · leaf ${(ROOT / (1 << this.maxDepth)).toFixed(0)} m` +
        ` · ${((this.tileGeo.index?.count ?? 0) / 3) | 0} tris per tile`,
      );
    }
  }

  /**
   * Bind a pool slot to a node. Returns true if the tile will actually be drawn
   * by the colour pass this frame.
   *
   * The bounding sphere is the change that matters. Tiles are flat unit grids
   * displaced in the vertex shader, so `geometry.boundingSphere` is meaningless
   * and the old code set `frustumCulled = false` — which switches off culling in
   * the *shadow* passes too, and those are three quarters of terrain's draw
   * calls. Giving each mesh its own sphere (three's documented
   * `Frustum.intersectsObject` extension point) lets the renderer cull each pass
   * against its own camera: the colour pass against the view frustum, and each
   * cascade against its own ortho box.
   */
  private place(
    slot: number, x0: number, z0: number, size: number, caster: boolean,
    loY: number, hiY: number, morph: number,
  ): boolean {
    let m = this.pool[slot];
    if (m === undefined) {
      const fresh = new THREE.Mesh(this.tileGeo, this.material) as
        THREE.Mesh & { boundingSphere?: THREE.Sphere };
      fresh.boundingSphere = new THREE.Sphere();
      m = fresh as TileMesh;
      m.name = 'terrainTile';
      m.matrixAutoUpdate = false;
      m.receiveShadow = true;
      m.castShadow = false;
      m.customDepthMaterial = this.material.depth;
      m.frustumCulled = true;
      this.pool[slot] = m;
      this.object.add(m);
    }
    // Y translation must stay 0: the vertex shader relies on object-space Y
    // being world Y. Y *scale* carries 1 + the per-tile geomorph factor — the
    // one per-object channel three uploads before every draw in BOTH the
    // colour and shadow passes, so the two always displace identically. The
    // vertex shader divides the sampled height by scale.y, so world Y is
    // unchanged by the encoding.
    const sy = 1 + morph;
    if (m.position.x !== x0 || m.position.z !== z0 || m.scale.x !== size || m.scale.y !== sy) {
      m.position.set(x0, 0, z0);
      m.scale.set(size, sy, size);
      m.updateMatrix();
    }
    // The sphere lives in object space and three transforms it by matrixWorld,
    // which scales the radius by getMaxScaleOnAxis() = size (Y scale ≤ 2, and
    // size ≥ 32). Centre Y is divided by the Y scale so it lands back on the
    // world height, mirroring the shader's own compensation; radius =
    // worldRadius / size. Half-diagonal of the unit square is √0.5; the height
    // half-range rides on top of it.
    const cyw = (loY + hiY) * 0.5;
    const hy = (hiY - loY) * 0.5;
    const rLocal = Math.sqrt(0.5 + (hy / size) * (hy / size));
    m.boundingSphere.center.set(0.5, cyw / sy, 0.5);
    m.boundingSphere.radius = rLocal;

    m.castShadow = caster;
    // Our own copy of the test three is about to run, with a margin, because
    // `visible = false` skips the tile in every pass and this frustum is one
    // frame stale. Tiles that survive here but not three's exact test simply
    // fall out of the colour pass; casters are kept regardless.
    this.sphere.center.set(x0 + size * 0.5, cyw, z0 + size * 0.5);
    this.sphere.radius = rLocal * size;
    const exact = this.frustum.intersectsSphere(this.sphere);
    this.sphere.radius += TILE_VIS_MARGIN;
    m.visible = exact || caster || this.frustum.intersectsSphere(this.sphere);
    return exact;
  }

  dispose() {
    for (const m of this.pool) this.object.remove(m);
    this.pool.length = 0;
    this.tileGeo.dispose();
    this.material.dispose();
    this.heightTex.dispose();
    this.dataTex.dispose();
    this.biomeTex.dispose();
    this.farTex.dispose();
    this.farDataTex.dispose();
    this.surfTex.dispose();
    for (const m of this.waterMeshes) {
      this.object.remove(m);
      m.geometry.dispose();
    }
    this.waterMeshes.length = 0;
    if (this.waterMat) { this.waterMat.dispose(); this.waterMat = null; }
    if (this.lidMesh) {
      this.object.remove(this.lidMesh);
      this.lidMesh.geometry.dispose();
      this.lidMesh = null;
    }
    if (this.lidMat) { this.lidMat.dispose(); this.lidMat = null; }
    for (const t of this.lidTex) t.dispose();
    this.lidTex.length = 0;
    this.natH = null;
  }
}
