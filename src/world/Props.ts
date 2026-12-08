/**
 * Props — the entire built environment of the circuit.
 *
 * Everything here is generated at boot from the road spline + terrain and then
 * frozen: merged into a handful of static meshes (one per material) or packed
 * into clustered InstancedMeshes. `update()` only touches what genuinely moves
 * (windmill rotor, crowd shimmer, flag cloth) plus a night/day emissive switch
 * that is skipped entirely when the sun hasn't moved.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  PHYSICS: BARRIER COLLIDERS.  Read this if you own VehiclePhysics.
 * ───────────────────────────────────────────────────────────────────────────
 *  `props.barriers: readonly BarrierSegment[]`
 *      Every solid thing the player can hit, as horizontal line segments:
 *          { x1, z1, x2, z2, height, restitution }
 *      `x1,z1 → x2,z2` are world XZ metres. `height` is the barrier's height
 *      in METRES ABOVE THE GROUND AT ITS OWN FOOT (not an absolute Y): treat
 *      the segment as solid for a contact point whose height above the local
 *      ground is below `height`. `restitution` is 0..1 (0.12 tyre stacks →
 *      0.45 concrete). Built ONCE in the constructor; never mutated after.
 *      Covers: guardrail runs, pit wall, valley-bridge parapets, the viaduct
 *      piers within 26 m of the crossing, start-gantry legs, tyre stacks, catch
 *      fence, grandstand base. It deliberately does NOT cover cones, marker
 *      posts, signs or delineators — those are meant to be flattened.
 *
 *  `props.queryBarriers(x, z, radius, out): number`
 *      Fills the caller-owned array `out` with the segments whose uniform-grid
 *      cells overlap the query disc, returns how many were written (capped at
 *      `out.length`). O(cells touched), duplicate-free, and allocation-free —
 *      it writes references to the boot-time segment objects, so keep a
 *      pre-sized `BarrierSegment[]` scratch in the physics step and never
 *      re-create it. Segments are indexed on a 24 m uniform grid: a radius up to
 *      12 m touches at most 4 cells, and at this world's barrier density that
 *      measured 18 segments worst case for an 8 m query. Size the scratch array
 *      at 64 — if it fills, the query returns early and you lose segments.
 *
 *  Reachability: `Props` registers itself as `(ctx as any).props` at the end of
 *  its constructor (GameContext is frozen and has no `props` member, and Props
 *  is built before VehiclePhysics in main.ts). VehiclePhysics binds to the
 *  `barriers` field structurally and builds its own grid over it, which is why
 *  the array is the real contract and never replaced after boot; `queryBarriers`
 *  is there for anyone who would rather not duplicate the index.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  LIGHTING: FLOODLIGHT RIGS.  Read this if you own Environment.
 * ───────────────────────────────────────────────────────────────────────────
 *  `props.floodlights: readonly FloodMast[]`
 *      One record per lighting mast on a circuit whose `CircuitInfo.conditions`
 *      say `floodlit`, and an EMPTY ARRAY on every other layout. Each record
 *      carries the luminaire cluster's world position, the point on the
 *      carriageway it is aimed at, the road surface height there, the pool's
 *      half-length along the road and half-width across it, the road tangent,
 *      and a relative output. Built ONCE in the constructor; never mutated.
 *
 *  This is the same shape as the barrier hand-off above and it is deliberate:
 *  THE OWNER OF THE OBJECTS PUBLISHES CHEAP PROXIES AND SOMEBODY ELSE OWNS THE
 *  RESPONSE. Props knows where 105 masts stand and what they point at; it does
 *  not know how light works, and `Environment` — which owns every light in the
 *  scene — should not have to know how a lighting mast is modelled. Environment
 *  bakes the array into a top-down irradiance map on the first rendered frame
 *  and shades every patched material from it; see the FLOODLIGHTING block at
 *  the top of `render/Environment.ts` for why it is a baked map rather than 105
 *  point lights, and what that approximation cannot represent.
 *
 *  `FloodMast` is declared in BOTH files rather than imported, for the same
 *  reason `BarrierSegment` is consumed structurally: `world/` does not import
 *  from `render/` and should not start.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  HANDEDNESS.  `Frame.r` is the TRUE VISUAL RIGHT, `cross(tangent, up)` — see
 *  the HANDEDNESS block in core/types.ts. It is adopted from
 *  `RoadSample.right` (sign-corrected), so a frame always lies in the built
 *  tarmac surface whatever the road agent's internal convention. `Frame.k` is
 *  signed to match: POSITIVE = turning toward `r`. Consequently (r, u, t) is a
 *  LEFT-handed triple and `sweep` compensates its winding; see there.
 *
 *  PLACEMENT RULE, from the pass-04 user report ("the grandstand is in the
 *  middle of the road … and it seems to be hanging"): no prop may be placed
 *  from a hard-coded lateral offset or from a single terrain probe. Lateral
 *  offsets come from `sample.halfWidth` + an explicit setback and go through
 *  `clearOfTarmac()`; anything with a footprint bigger than a fence post gets
 *  its base from `footprintGround()` (multi-probe min/max/median) and either
 *  follows the ground or fills down to it with a plinth.
 *
 *  START-LINE KEEP-CLEAR, from the pass-05 user report ("at the start … I cannot
 *  see anything"): the first frame of the game is a standing chase camera on the
 *  grid, so nothing solid may stand in the corridor it sits in and looks along.
 *  Setbacks in the start complex come from `KC_*` and `startClearLat()`, and
 *  `assertStartClear()` verifies it on the real emitted vertices at the end of
 *  the build. See the KEEP-CLEAR block above `class Props`.
 *
 * Draw-call strategy
 * ------------------
 *  - Architecture (buildings, bridges, grandstand, walls, gantry) is merged
 *    *globally* per material. ~10 draw calls, ~150k tris, always resident.
 *    Losing per-object frustum culling is cheaper than paying 60 draw calls.
 *  - Small repeated props (posts, cones, delineators, bales, seats, crowd) are
 *    InstancedMeshes bucketed on a 200 m world grid so each has a tight bounding
 *    sphere; `update()` toggles bucket visibility by distance for real LOD.
 *
 *  GEOMETRY SELF-CHECK, from the pass-06 user report ("this house has like a
 *  triangle floating on top of it"): `Merger.get` hands two different material
 *  keys the SAME `RawBuilder` when they resolve to the same batch, so a
 *  builder's transform is only valid until the next emitter touches it. Every
 *  architecture emitter now declares the box it may write into and every vertex
 *  is checked against it in development. See the GEO_VALIDATE block below the
 *  imports, and `addGableRoof`, which is where this went wrong.
 *
 * UV convention
 * -------------
 *  ALL geometry emitted here carries UVs **in metres**. Each RawBuilder divides
 *  by its material's `tileMetres` on insert, so a 12 m barn wall and a 0.3 m
 *  gutter share one tiling material with correct texel density. Atlas materials
 *  (signs) use a builder with uvScale 1 and author UVs directly in 0..1.
 */
import * as THREE from 'three';
import type { GameContext, RoadSample } from '../core/types';
import { clamp, lerp, smoothstep, TAU } from '../core/types';
import {
  textures, makeCanvas, generate, toTexture,
  fbm, worley, worleyEdge, valueNoise, heightToNormal,
} from '../core/Textures';
import type { SurfaceName } from '../core/Textures';
import { getCircuitConditions, getCircuitInfo } from './circuits';
import * as circuitModule from './circuits';

/**
 * ══════════════════════════════════════════════════════════════════════════
 *  WHAT KIND OF PLACE IS THIS — a permanent circuit, or a closed public road?
 * ══════════════════════════════════════════════════════════════════════════
 *
 * The player's report, verbatim: "the f1 circuit scenery looks like the
 * previous circuits, I was expecting something like Montmelo, Suzuka,
 * Silverstone… with grandstands, protections around the whole circuit, sand
 * and gravel exits, etc."
 *
 * He is right, and the reason is that the two F1-shaped LAYOUTS were dressed
 * with the same VENUE as the two road courses: intermittent guardrail keyed to
 * fall hazards, hedgerows at the tarmac edge, telegraph poles, guide posts,
 * chevrons, km markers, a village. A permanent circuit is unmistakable from a
 * single frame and not one of the things that make it so was present.
 *
 * So Props asks one question — `circuit` or `road` — and everything below
 * branches on it. On a circuit the venue layer builds (continuous barrier the
 * whole lap on both sides, debris fencing above it, hoardings on its track
 * face, three grandstands, the pit complex, marshal posts, distance boards)
 * and the road-course layer is SUPPRESSED, which is how the venue is paid for.
 *
 * ── HOW IT IS ANSWERED, AND WHY IT IS ANSWERED HERE ──────────────────────
 *
 * `circuits.ts` belongs to another owner this pass. If it grows a published
 * venue profile, that is authoritative and is used. Until then the answer
 * comes from the circuit id, which is the same list the design specifies and
 * cannot go stale in a way that matters: adding a fifth layout that wants the
 * venue treatment is one entry here or one field there, and both are checked.
 *
 * Reading it structurally rather than importing a named symbol is what lets
 * this file compile and run whether or not that work has landed — the same
 * pattern `Props` already uses for `env.registerMaterial` and
 * `env.floodIrradianceHere`.
 */
export type VenueStyle = 'road' | 'circuit' | 'street';
const CIRCUIT_VENUE_IDS = new Set(['marchbank-autodrome', 'thornbury-night']);

/**
 * 'street' is Props' OWN third register, derived from the published profile's
 * optional `street` flag (contract: `VenueProfile.style` stays 'circuit' on a
 * street venue so every cross-file `style === 'circuit'` test keeps meaning
 * what it meant; `street: true` marks only the differences). Both incumbent
 * profiles lack the flag, so they take exactly the branch they always took.
 */
function detectVenueStyle(): VenueStyle {
  const m = circuitModule as unknown as {
    getCircuitVenue?: () => { style?: string; street?: boolean } | undefined;
  };
  if (typeof m.getCircuitVenue === 'function') {
    const v = m.getCircuitVenue();
    if (v && v.style === 'circuit' && v.street === true) return 'street';
    if (v && (v.style === 'circuit' || v.style === 'road')) return v.style;
  }
  let id = '';
  try { id = getCircuitInfo().id; } catch { id = ''; }
  return CIRCUIT_VENUE_IDS.has(id) ? 'circuit' : 'road';
}

/**
 * One lighting mast, as published on `props.floodlights` for `Environment`.
 *
 * DECLARED IN BOTH FILES ON PURPOSE — `Environment.ts` has an identical
 * `FloodMast`, and neither imports the other. That is the same structural
 * binding the barrier hand-off uses (see the PHYSICS block above), and it is
 * what keeps the world→render edge one-way: `Props` already imports nothing
 * from `render/`, and it should not start now just to name a record. A build
 * whose Props does not publish the field gets no floodlights and no error.
 *
 * All positions are world metres.
 */
export interface FloodMast {
  /** The luminaire cluster: top of the mast, out on the verge. */
  headX: number;
  headY: number;
  headZ: number;
  /** The point on the carriageway the cluster is aimed at. */
  aimX: number;
  aimZ: number;
  /** Road surface height at the aim point — the local datum for this pool. */
  roadY: number;
  /** Half-length of the lit pool ALONG the road, metres. */
  reach: number;
  /** Half-width of the lit pool ACROSS the road, metres. */
  spread: number;
  /** Unit road tangent at the aim point (XZ), the pool's long axis. */
  tanX: number;
  tanZ: number;
  /** Relative output; 1.0 is a standard rig. */
  power: number;
}

// ───────────────────────────────────────────────────────── module scratch
// Boot code may allocate; update() may not. These exist so update() never does.
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _m4 = new THREE.Matrix4();
const _m4b = new THREE.Matrix4();
const _q1 = new THREE.Quaternion();
const _c1 = new THREE.Color();
const _c2 = new THREE.Color();
const _c3 = new THREE.Color();
const _up = new THREE.Vector3(0, 1, 0);

// ───────────────────────────────────────── dev geometry self-check
/**
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * Pass-06 user report: "this house has like a triangle floating on top of it."
 * A gable-end triangle was emitted through *another emitter's* transform,
 * because two logical emitters (the gable wall and the barge boards) resolve to
 * the SAME `RawBuilder` whenever the wall material happens to be `render`, and
 * the wall's `setMatrix` no longer held by the time the second triangle went
 * out. See `addGableRoof`. That is invisible in a triangle count, invisible in
 * a bounding box, and invisible to an edge-length outlier test — the stray
 * triangle is exactly the right size, just 7 m up in the air.
 *
 * So the guard is not a size test, it is a CONTAINMENT test: every emitter
 * declares the box it is allowed to write into, in its own local frame, and
 * every vertex it emits is checked against it. The bound is therefore derived
 * from the archetype's own dimensions rather than guessed — the same check that
 * knows a cottage roof is 10 m knows a terrace roof is 23 m — and any vertex
 * that leaves its object's envelope is reported by archetype name with the
 * overshoot in metres.
 *
 * `validate()` covers the other half: a triangle whose three corners come from
 * more than one emission group can only be an index-offset fault (a base index
 * captured before the vertices it indexes, or carried across objects), which is
 * the classic way merged/batched geometry grows sheets between two buildings.
 *
 * Cost: zero in a production bundle. `import.meta.env.DEV` is statically
 * replaced by vite, so every `if (GEO_VALIDATE)` below folds to `if (false)`
 * and the group-id bookkeeping disappears with it. Tools that want the checks
 * in a non-vite host set `globalThis.__PROPS_VALIDATE__ = true` before import.
 */
const GEO_VALIDATE: boolean =
  (globalThis as unknown as { __PROPS_VALIDATE__?: boolean }).__PROPS_VALIDATE__ === true
  || (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true;

/** Float slop on the declared envelopes, metres. */
const GUARD_SLACK = 0.25;
const _gv = new THREE.Vector3();

/**
 * World-space envelope of the object currently being emitted. One object at a
 * time — the architecture emitters are flat, never nested.
 */
const guard = {
  open: false,
  name: '',
  x0: 0, y0: 0, z0: 0, x1: 0, y1: 0, z1: 0,
  /** Objects checked, and the worst overshoot seen, for the boot summary. */
  objects: 0,
  bad: 0,
  worst: 0,
  worstName: '',
  reported: new Set<string>(),
};

/**
 * Declare the local-space box `[-hx,hx] × [y0,y1] × [-hz,hz]` that `name` may
 * write into, placed by `m`. Must be paired with `guardClose()`.
 */
function guardOpen(name: string, m: THREE.Matrix4, hx: number, hz: number, y0: number, y1: number) {
  if (!GEO_VALIDATE) return;
  let ax = Infinity, ay = Infinity, az = Infinity;
  let bx = -Infinity, by = -Infinity, bz = -Infinity;
  for (let c = 0; c < 8; c++) {
    _gv.set(c & 1 ? hx : -hx, c & 2 ? y1 : y0, c & 4 ? hz : -hz).applyMatrix4(m);
    if (_gv.x < ax) ax = _gv.x; if (_gv.x > bx) bx = _gv.x;
    if (_gv.y < ay) ay = _gv.y; if (_gv.y > by) by = _gv.y;
    if (_gv.z < az) az = _gv.z; if (_gv.z > bz) bz = _gv.z;
  }
  guard.open = true;
  guard.name = name;
  guard.x0 = ax - GUARD_SLACK; guard.y0 = ay - GUARD_SLACK; guard.z0 = az - GUARD_SLACK;
  guard.x1 = bx + GUARD_SLACK; guard.y1 = by + GUARD_SLACK; guard.z1 = bz + GUARD_SLACK;
  guard.objects++;
}

function guardClose() {
  if (GEO_VALIDATE) guard.open = false;
}

/** Called from `RawBuilder.vert` on every emitted world position. */
function guardVert(x: number, y: number, z: number) {
  const over = Math.max(
    guard.x0 - x, x - guard.x1,
    guard.y0 - y, y - guard.y1,
    guard.z0 - z, z - guard.z1,
  );
  if (over <= 0) return;
  guard.bad++;
  if (over > guard.worst) { guard.worst = over; guard.worstName = guard.name; }
  if (guard.reported.has(guard.name)) return;
  guard.reported.add(guard.name);
  console.error(
    `[props] STRAY GEOMETRY: '${guard.name}' emitted a vertex ${over.toFixed(2)} m outside its own`
    + ` envelope, at [${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}]. A builder's transform was`
    + ` almost certainly left set by a different emitter sharing the same material.`,
  );
}

function roadSample(): RoadSample {
  return {
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(0, 0, 1),
    // = cross(tangent, up) for tangent +Z. The true visual right; see the
    // HANDEDNESS block in core/types.ts.
    right: new THREE.Vector3(-1, 0, 0),
    halfWidth: 6,
    banking: 0,
    curvature: 0,
    distance: 0,
  };
}
const _rs = roadSample();

// ───────────────────────────────────────────────────────── barrier colliders

/**
 * One solid barrier the car can hit, as a horizontal line segment. Physics
 * codes against exactly this shape — see the PHYSICS block at the top of the
 * file. Plain data, no methods, no THREE types: it is read in the 120 Hz step.
 */
export interface BarrierSegment {
  x1: number;
  z1: number;
  x2: number;
  z2: number;
  /** Height above the ground at the segment's own foot, metres. Not a world Y. */
  height: number;
  /** 0..1 — 0.12 for a tyre stack, ~0.45 for concrete. */
  restitution: number;
}

/** Deterministic PRNG — the world must be identical every boot. */
class RNG {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0 || 1; }
  next(): number {
    // mulberry32
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number) { return a + (b - a) * this.next(); }
  int(a: number, b: number) { return Math.floor(this.range(a, b + 1)); }
  pick<T>(arr: readonly T[]): T { return arr[Math.min(arr.length - 1, Math.floor(this.next() * arr.length))]; }
  bool(p = 0.5) { return this.next() < p; }
}

// ───────────────────────────────────────────────────────── geometry builder

/**
 * Append-only triangle soup with a current transform. Every emitter below
 * writes through this; `geometry()` bakes it into an interleaved-free
 * BufferGeometry with position/normal/uv/color.
 */
class RawBuilder {
  pos: number[] = [];
  nor: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  private m = new THREE.Matrix4();
  private nm = new THREE.Matrix3();
  // Private scratch: `vert()` must not touch the module scratch, because callers
  // (and cyl/disc below) hold live vectors across vert() calls.
  private sp = new THREE.Vector3();
  private sn = new THREE.Vector3();
  private ax = new THREE.Vector3();
  private e1 = new THREE.Vector3();
  private e2 = new THREE.Vector3();
  private tp = new THREE.Vector3();
  /**
   * Ground-contact grime. When set to the world Y of the ground under whatever
   * is being emitted, every vertex below `grimeSpan` above it is darkened —
   * splash-back, road film and soil staining. Purely a boot-time vertex-colour
   * multiply, so it costs nothing at runtime, and it is the single cheapest
   * thing that stops a prop reading as dropped onto the terrain.
   */
  grimeY: number | null = null;
  grimeSpan = 0.55;
  grimeDark = 0.44;

  /**
   * Dev only. `gid` labels the run of vertices produced by one primitive call;
   * a triangle whose three corners disagree can only be an index-offset fault.
   * Empty and untouched when `GEO_VALIDATE` is false.
   */
  private gids: number[] = [];
  private gid = 0;

  /** uv multiplier: 1/tileMetres for tiling surfaces, 1 for atlases. */
  constructor(public uvScale = 1) {}

  /**
   * Opens a new emission group. Every primitive below calls it; the two
   * hand-rolled sweeps (`sweep`, `hedgeRun`) call it themselves because their
   * quads legitimately span the whole run of rows they just emitted.
   */
  group() { if (GEO_VALIDATE) this.gid++; return this; }

  get count() { return this.pos.length / 3; }
  get empty() { return this.idx.length === 0; }

  identity() { this.m.identity(); this.nm.identity(); return this; }
  setMatrix(m: THREE.Matrix4) { this.m.copy(m); this.nm.getNormalMatrix(this.m); return this; }

  /** Set the grime datum and its reach; `null` disables it. */
  grime(y: number | null, span = 0.55, dark = 0.44) {
    this.grimeY = y; this.grimeSpan = span; this.grimeDark = dark;
    return this;
  }

  vert(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, c: THREE.Color): number {
    this.sp.set(x, y, z).applyMatrix4(this.m);
    this.sn.set(nx, ny, nz).applyMatrix3(this.nm).normalize();
    this.pos.push(this.sp.x, this.sp.y, this.sp.z);
    this.nor.push(this.sn.x, this.sn.y, this.sn.z);
    this.uv.push(u * this.uvScale, v * this.uvScale);
    if (GEO_VALIDATE) {
      this.gids.push(this.gid);
      if (guard.open) guardVert(this.sp.x, this.sp.y, this.sp.z);
    }
    if (this.grimeY === null) {
      this.col.push(c.r, c.g, c.b);
    } else {
      let t = (this.sp.y - this.grimeY) / this.grimeSpan;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const g = 1 - this.grimeDark * (1 - t) * (1 - t);
      this.col.push(c.r * g, c.g * g, c.b * g);
    }
    return this.pos.length / 3 - 1;
  }

  /**
   * Emit one triangle, unless it has no area.
   *
   * Zero-area triangles are the unavoidable by-product of quad-stripping a
   * surface of revolution across a pole: `lathe` profiles that start or end at
   * r = 0 (turbine nacelle, spoil cones, silo caps) collapse one corner of
   * every quad in the polar ring onto the axis. They rasterise nothing, they
   * still cost index bandwidth and a vertex-shader invocation each, and a
   * degenerate triangle is a documented source of cracks and of NaN tangents.
   * Rejecting them here rather than in each emitter catches every current and
   * future case in one place; the test is ~20 flops and runs at boot only.
   */
  tri(a: number, b: number, c: number) {
    const P = this.pos;
    const i = a * 3, j = b * 3, k = c * 3;
    const ux = P[j] - P[i], uy = P[j + 1] - P[i + 1], uz = P[j + 2] - P[i + 2];
    const vx = P[k] - P[i], vy = P[k + 1] - P[i + 1], vz = P[k + 2] - P[i + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (nx * nx + ny * ny + nz * nz < 4e-18) return;   // area < 1e-9 m²
    this.idx.push(a, b, c);
  }
  quadIdx(a: number, b: number, c: number, d: number) { this.tri(a, b, c); this.tri(a, c, d); }

  /** Planar quad a→b→c→d (CCW seen from the front). Normal from (b−a)×(d−a). */
  face(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
    u0: number, v0: number, u1: number, v1: number,
    col: THREE.Color,
  ) {
    this.group();
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    const i = this.vert(ax, ay, az, nx, ny, nz, u0, v0, col);
    this.vert(bx, by, bz, nx, ny, nz, u1, v0, col);
    this.vert(cx, cy, cz, nx, ny, nz, u1, v1, col);
    this.vert(dx, dy, dz, nx, ny, nz, u0, v1, col);
    this.quadIdx(i, i + 1, i + 2, i + 3);
  }

  /** Flat triangle with explicit UVs (metres). */
  triFace(
    ax: number, ay: number, az: number, au: number, av: number,
    bx: number, by: number, bz: number, bu: number, bv: number,
    cx: number, cy: number, cz: number, cu: number, cv: number,
    col: THREE.Color,
  ) {
    this.group();
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    const i = this.vert(ax, ay, az, nx, ny, nz, au, av, col);
    this.vert(bx, by, bz, nx, ny, nz, bu, bv, col);
    this.vert(cx, cy, cz, nx, ny, nz, cu, cv, col);
    this.tri(i, i + 1, i + 2);
  }

  /** Axis-aligned box in local space; `mask` bits drop faces: 1+X 2−X 4+Y 8−Y 16+Z 32−Z. */
  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, col: THREE.Color, mask = 0x3f) {
    const x0 = cx - sx / 2, x1 = cx + sx / 2;
    const y0 = cy - sy / 2, y1 = cy + sy / 2;
    const z0 = cz - sz / 2, z1 = cz + sz / 2;
    if (mask & 16) this.face(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, sx, sy, col); // +Z
    if (mask & 32) this.face(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0, 0, sx, sy, col); // −Z
    if (mask & 1) this.face(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 0, 0, sz, sy, col); // +X
    if (mask & 2) this.face(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, 0, 0, sz, sy, col); // −X
    if (mask & 4) this.face(x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0, 0, 0, sx, sz, col); // +Y
    if (mask & 8) this.face(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, 0, 0, sx, sz, col); // −Y
  }

  /** Tapered cylinder between two local points. */
  cyl(
    x0: number, y0: number, z0: number, x1: number, y1: number, z1: number,
    r0: number, r1: number, segs: number, col: THREE.Color, capA = false, capB = false, vTile = 1,
  ) {
    this.group();
    const ax = this.ax.set(x1 - x0, y1 - y0, z1 - z0);
    const h = ax.length() || 1e-4;
    ax.divideScalar(h);
    // Stable perpendicular basis with e1 × e2 === axis, so cap winding is known.
    this.tp.set(0, 1, 0);
    if (Math.abs(ax.y) > 0.98) this.tp.set(1, 0, 0);
    const e1 = this.e1.crossVectors(this.tp, ax).normalize();
    const e2 = this.e2.crossVectors(ax, e1).normalize();
    const base = this.count;
    const circ = TAU * Math.max(r0, r1);
    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * TAU;
      const cs = Math.cos(a), sn = Math.sin(a);
      const dx = e1.x * cs + e2.x * sn, dy = e1.y * cs + e2.y * sn, dz = e1.z * cs + e2.z * sn;
      const u = (s / segs) * circ;
      this.vert(x0 + dx * r0, y0 + dy * r0, z0 + dz * r0, dx, dy, dz, u, 0, col);
      this.vert(x1 + dx * r1, y1 + dy * r1, z1 + dz * r1, dx, dy, dz, u, h * vTile, col);
    }
    for (let s = 0; s < segs; s++) {
      const a = base + s * 2;
      this.quadIdx(a, a + 2, a + 3, a + 1);
    }
    // Caps: e1×e2 = +axis, so a 0→2π ring is CCW seen from +axis. Cap B faces
    // +axis (keep winding); cap A faces −axis (reverse it).
    if (capB && r1 > 1e-4) this.disc(x1, y1, z1, ax.x, ax.y, ax.z, r1, segs, col, true);
    if (capA && r0 > 1e-4) this.disc(x0, y0, z0, -ax.x, -ax.y, -ax.z, r0, segs, col, false);
  }

  private disc(
    x: number, y: number, z: number, nx: number, ny: number, nz: number,
    r: number, segs: number, col: THREE.Color, ccw: boolean,
  ) {
    this.group();
    const e1 = this.e1, e2 = this.e2;
    const c = this.vert(x, y, z, nx, ny, nz, 0, 0, col);
    for (let s = 0; s <= segs; s++) {
      const a = (s / segs) * TAU;
      const cs = Math.cos(a), sn = Math.sin(a);
      const dx = e1.x * cs + e2.x * sn, dy = e1.y * cs + e2.y * sn, dz = e1.z * cs + e2.z * sn;
      this.vert(x + dx * r, y + dy * r, z + dz * r, nx, ny, nz, cs * r, sn * r, col);
    }
    for (let s = 0; s < segs; s++) {
      if (ccw) this.tri(c, c + 1 + s, c + 2 + s);
      else this.tri(c, c + 2 + s, c + 1 + s);
    }
  }

  /** Surface of revolution about local +Y. `profile` = [r,y, r,y, …] bottom→top. */
  lathe(profile: number[], segs: number, col: THREE.Color, cx = 0, cy = 0, cz = 0) {
    this.group();
    const rings = profile.length / 2;
    const base = this.count;
    // per-ring outward normal from the profile slope
    for (let k = 0; k < rings; k++) {
      const r = profile[k * 2], y = profile[k * 2 + 1];
      const rp = profile[Math.max(0, k - 1) * 2], yp = profile[Math.max(0, k - 1) * 2 + 1];
      const rn2 = profile[Math.min(rings - 1, k + 1) * 2], yn = profile[Math.min(rings - 1, k + 1) * 2 + 1];
      let dr = rn2 - rp, dy = yn - yp;
      const l = Math.hypot(dr, dy) || 1;
      dr /= l; dy /= l;
      const nr = dy, ny = -dr; // rotate the profile tangent 90°
      for (let s = 0; s <= segs; s++) {
        const a = (s / segs) * TAU;
        const cs = Math.cos(a), sn = Math.sin(a);
        this.vert(cx + cs * r, cy + y, cz + sn * r, cs * nr, ny, sn * nr, (s / segs) * TAU * Math.max(r, 0.05), y, col);
      }
    }
    const w = segs + 1;
    for (let k = 0; k < rings - 1; k++) {
      for (let s = 0; s < segs; s++) {
        const a = base + k * w + s;
        this.quadIdx(a, a + 1, a + w + 1, a + w);
      }
    }
  }

  /** Torus about local +Y (a tyre lying flat). */
  torus(R: number, r: number, segU: number, segV: number, col: THREE.Color, cy = 0) {
    this.group();
    const base = this.count;
    for (let i = 0; i <= segU; i++) {
      const a = (i / segU) * TAU, ca = Math.cos(a), sa = Math.sin(a);
      for (let j = 0; j <= segV; j++) {
        const b = (j / segV) * TAU, cb = Math.cos(b), sb = Math.sin(b);
        const nx = ca * cb, ny = sb, nz = sa * cb;
        this.vert(ca * (R + r * cb), cy + r * sb, sa * (R + r * cb), nx, ny, nz, (i / segU) * TAU * R, (j / segV) * TAU * r, col);
      }
    }
    const w = segV + 1;
    for (let i = 0; i < segU; i++) {
      for (let j = 0; j < segV; j++) {
        const a = base + i * w + j;
        this.quadIdx(a, a + w, a + w + 1, a + 1);
      }
    }
  }

  /**
   * Dev-only structural audit of what was just built. `label` names the mesh so
   * a failure points straight at the material batch it came from.
   */
  private validate(label: string) {
    const P = this.pos, I = this.idx, G = this.gids;
    let nonFinite = 0;
    for (let i = 0; i < P.length; i++) if (!Number.isFinite(P[i])) nonFinite++;
    let cross = 0, worst = 0;
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t], b = I[t + 1], c = I[t + 2];
      if (G[a] === G[b] && G[b] === G[c]) continue;
      cross++;
      const d = (i: number, j: number) =>
        Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]);
      const e = Math.max(d(a, b), d(b, c), d(c, a));
      if (e > worst) worst = e;
    }
    if (nonFinite) {
      console.error(`[props] ${label}: ${nonFinite} non-finite position float(s).`);
    }
    if (cross) {
      console.error(
        `[props] ${label}: ${cross} triangle(s) index vertices from more than one emission group,`
        + ` longest edge ${worst.toFixed(2)} m. That is an index-offset fault — a base index was`
        + ` captured before the vertices it indexes, or carried over from a previous object.`,
      );
    }
  }

  geometry(label = '?'): THREE.BufferGeometry {
    if (GEO_VALIDATE) this.validate(label);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.count > 65534
      ? new THREE.Uint32BufferAttribute(this.idx, 1)
      : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    this.free();
    return g;
  }

  private free() {
    this.pos = []; this.nor = []; this.uv = []; this.col = []; this.idx = [];
    this.gids = [];
    this.grimeY = null;
  }

  /**
   * ── WHY THIS EXISTS ──────────────────────────────────────────────────────
   * Measured, pass-07: the ten globally merged architecture batches carry
   * 309,423 triangles and each one is a SINGLE mesh whose bounding sphere spans
   * the whole 9.6 km lap. A sphere that big can never be rejected by a frustum
   * test, so every one of those meshes is rasterised in full into the main
   * camera pass *and* into every shadow cascade that renders that frame. On the
   * 8-station lap sweep that measured 950,072 triangles submitted per frame out
   * of props' 1,079,702 — from batches that only account for 31.6 draw calls.
   * `props.galv` alone (the guardrail: 154,741 triangles of 312 mm W-beam) was
   * submitting 477,118 triangles a frame.
   *
   * So: bake the same triangle soup into a grid of `cell`-metre columns instead
   * of one mesh. Nothing about the geometry, the materials, the UVs or the
   * vertex colours changes — it is a pure partition of the index buffer by
   * triangle centroid — but every chunk now gets a tight bounding sphere, so
   * the frustum test works for the camera and each cascade only pays for the
   * chunks that actually overlap its box.
   *
   * `minTris` folds slivers into their nearest surviving neighbour: a 20 m
   * outbuilding that straddles a cell boundary must not cost two draw calls.
   */
  geometryChunks(label: string, cell: number, minTris = 900): THREE.BufferGeometry[] {
    if (GEO_VALIDATE) this.validate(label);
    const P = this.pos, N = this.nor, U = this.uv, C = this.col, I = this.idx;
    const nTri = (I.length / 3) | 0;
    if (nTri === 0) { this.free(); return []; }

    // Typed arrays throughout, and one pre-sized scratch set reused for every
    // chunk: the first cut of this used growing `number[]`s and paid 10 s of
    // boot in GC on 300k triangles. This version costs ~0.2 s.

    // ── pass 1: cell id per triangle, and the triangle count per cell ───────
    const inv = 1 / cell;
    const bins = new Map<number, number>();          // hash → cell index
    const cellGx: number[] = [], cellGz: number[] = [];
    const cellOf = new Int32Array(nTri);
    let nCell = 0;
    for (let t = 0; t < nTri; t++) {
      const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
      const gx = Math.floor(((P[a] + P[b] + P[c]) / 3) * inv);
      const gz = Math.floor(((P[a + 2] + P[b + 2] + P[c + 2]) / 3) * inv);
      const hash = (gx + 32768) * 65536 + (gz + 32768);
      let ci = bins.get(hash);
      if (ci === undefined) { ci = nCell++; bins.set(hash, ci); cellGx.push(gx); cellGz.push(gz); }
      cellOf[t] = ci;
    }
    const cellCount = new Int32Array(nCell);
    for (let t = 0; t < nTri; t++) cellCount[cellOf[t]]++;

    // ── pass 2: fold slivers into the nearest surviving cell ────────────────
    const groupOfCell = new Int32Array(nCell).fill(-1);
    let nGroup = 0;
    for (let c = 0; c < nCell; c++) if (cellCount[c] >= minTris) groupOfCell[c] = nGroup++;
    if (nGroup === 0) { groupOfCell.fill(0); nGroup = 1; }
    else {
      for (let c = 0; c < nCell; c++) {
        if (groupOfCell[c] >= 0) continue;
        let best = 0, bestD = Infinity;
        for (let k = 0; k < nCell; k++) {
          if (groupOfCell[k] < 0) continue;
          const dx = cellGx[k] - cellGx[c], dz = cellGz[k] - cellGz[c];
          const d = dx * dx + dz * dz;
          if (d < bestD) { bestD = d; best = groupOfCell[k]; }
        }
        groupOfCell[c] = best;
      }
    }

    // ── pass 3: CSR triangle lists per group ────────────────────────────────
    const gCount = new Int32Array(nGroup);
    for (let t = 0; t < nTri; t++) gCount[groupOfCell[cellOf[t]]]++;
    const gStart = new Int32Array(nGroup + 1);
    for (let g = 0; g < nGroup; g++) gStart[g + 1] = gStart[g] + gCount[g];
    const cursor = gStart.slice(0, nGroup);
    const gTris = new Int32Array(nTri);
    for (let t = 0; t < nTri; t++) gTris[cursor[groupOfCell[cellOf[t]]]++] = t;

    // ── pass 4: one compact geometry per group ──────────────────────────────
    let maxTris = 0;
    for (let g = 0; g < nGroup; g++) if (gCount[g] > maxTris) maxTris = gCount[g];
    const capV = maxTris * 3;
    const sPos = new Float32Array(capV * 3), sNor = new Float32Array(capV * 3);
    const sUv = new Float32Array(capV * 2), sCol = new Float32Array(capV * 3);
    const sIdx = new Uint32Array(maxTris * 3);
    const nVert = (P.length / 3) | 0;
    const stamp = new Int32Array(nVert);
    const remap = new Int32Array(nVert);
    const out: THREE.BufferGeometry[] = [];
    for (let g = 0; g < nGroup; g++) {
      if (gCount[g] === 0) continue;
      const gen = g + 1;
      let nv = 0, ni = 0;
      for (let k = gStart[g]; k < gStart[g + 1]; k++) {
        const t = gTris[k] * 3;
        for (let e = 0; e < 3; e++) {
          const vi = I[t + e];
          if (stamp[vi] !== gen) {
            stamp[vi] = gen;
            remap[vi] = nv;
            sPos[nv * 3] = P[vi * 3]; sPos[nv * 3 + 1] = P[vi * 3 + 1]; sPos[nv * 3 + 2] = P[vi * 3 + 2];
            sNor[nv * 3] = N[vi * 3]; sNor[nv * 3 + 1] = N[vi * 3 + 1]; sNor[nv * 3 + 2] = N[vi * 3 + 2];
            sUv[nv * 2] = U[vi * 2]; sUv[nv * 2 + 1] = U[vi * 2 + 1];
            sCol[nv * 3] = C[vi * 3]; sCol[nv * 3 + 1] = C[vi * 3 + 1]; sCol[nv * 3 + 2] = C[vi * 3 + 2];
            nv++;
          }
          sIdx[ni++] = remap[vi];
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(sPos.slice(0, nv * 3), 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(sNor.slice(0, nv * 3), 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(sUv.slice(0, nv * 2), 2));
      geo.setAttribute('color', new THREE.BufferAttribute(sCol.slice(0, nv * 3), 3));
      geo.setIndex(new THREE.BufferAttribute(
        nv > 65534 ? sIdx.slice(0, ni) : Uint16Array.from(sIdx.subarray(0, ni)), 1,
      ));
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      out.push(geo);
    }
    this.free();
    return out;
  }
}

// ───────────────────────────────────────────────────────── profile sweeping

/**
 * A swept/placed frame.
 *
 * For ROAD frames `r` is the true visual right, `cross(t, up)`, and `u = r × t`
 * — which makes (r, u, t) a LEFT-handed triple (r × u = −t). For frames built
 * from an arbitrary ground polyline (`polyFrames`, field walls and hedges,
 * where "right" means nothing) it is still the old `up × t`, which is
 * right-handed. Both are legal; `sweep` measures the handedness and winds
 * accordingly, because mirroring a profile reverses the winding of every quad
 * and a back-facing guardrail is invisible.
 */
interface Frame {
  p: THREE.Vector3;   // centreline point
  t: THREE.Vector3;   // unit tangent
  r: THREE.Vector3;   // unit right (banked)
  u: THREE.Vector3;   // unit up (banked)
  hw: number;         // tarmac half-width
  k: number;          // signed curvature 1/m, + = turning toward `r`
  s: number;          // arc length
}

/** Per-vertex normals for a closed CCW profile in (x = right, y = up). */
function profileNormals(prof: number[]): number[] {
  const n = prof.length / 2;
  const en: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = prof[j * 2] - prof[i * 2], dy = prof[j * 2 + 1] - prof[i * 2 + 1];
    const l = Math.hypot(dx, dy) || 1;
    en.push(dy / l, -dx / l); // outward for CCW winding
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = (i - 1 + n) % n;
    let nx = en[i * 2] + en[p * 2], ny = en[i * 2 + 1] + en[p * 2 + 1];
    const l = Math.hypot(nx, ny) || 1;
    out.push(nx / l, ny / l);
  }
  return out;
}

/** Negate x and reverse order — mirrors a profile while preserving CCW winding. */
function mirrorProfile(prof: number[]): number[] {
  const out: number[] = [];
  for (let i = prof.length / 2 - 1; i >= 0; i--) out.push(-prof[i * 2], prof[i * 2 + 1]);
  return out;
}

/** Cumulative arc length along the profile, for U coordinates in metres. */
function profileArc(prof: number[]): number[] {
  const n = prof.length / 2;
  const out = [0];
  for (let i = 1; i <= n; i++) {
    const a = (i - 1) % n, b = i % n;
    out.push(out[i - 1] + Math.hypot(prof[b * 2] - prof[a * 2], prof[b * 2 + 1] - prof[a * 2 + 1]));
  }
  return out;
}

/**
 * Sweep a closed profile along a range of frames. `lateral`/`vertical` offset the
 * profile origin along r/u. `warp` may nudge individual frames (used for
 * guardrail dents) and `tint` picks a per-frame colour (rust variation).
 */
function sweep(
  b: RawBuilder, frames: Frame[], i0: number, i1: number,
  prof: number[], norm: number[], arc: number[],
  lateral: number, vertical: number,
  tint: (i: number, out: THREE.Color) => THREE.Color,
  warp?: (i: number, j: number) => number,
  capEnds = true,
  /**
   * Optional per-profile-vertex brightness. Road grime collects on the lower
   * flange of a barrier and the crests stay bright; without this the swept
   * section is one flat colour and the corrugation stops reading at 20 m.
   */
  shade?: Float32Array,
  /**
   * Per-frame ground datum for the builder's grime gradient. Walls and barriers
   * follow undulating ground, so a single datum for the whole run would stain
   * the wrong end; this feeds the local one row by row.
   */
  grimeBase?: (i: number) => number,
  grimeSpan = 0.5,
  grimeDark = 0.4,
) {
  b.identity();
  b.group();
  const np = prof.length / 2;
  const base = b.count;
  const col = _c1;
  const scol = _c3;
  // Winding. The profile is authored CCW in (x = r, y = u) and extruded along t,
  // which produces outward-facing triangles only while (r, u, t) is RIGHT-handed.
  // Road frames are left-handed (r is the true visual right, see `Frame`), which
  // mirrors the section and reverses every quad — so measure the sign of
  // (r × u) · t and reverse the index order when it is negative. Do not "fix"
  // this by flipping a profile: that would move the geometry, not the winding.
  const f0 = frames[i0];
  const flip = ((f0.r.y * f0.u.z - f0.r.z * f0.u.y) * f0.t.x
    + (f0.r.z * f0.u.x - f0.r.x * f0.u.z) * f0.t.y
    + (f0.r.x * f0.u.y - f0.r.y * f0.u.x) * f0.t.z) < 0;
  for (let i = i0; i <= i1; i++) {
    const f = frames[i];
    if (grimeBase) b.grime(grimeBase(i), grimeSpan, grimeDark);
    tint(i, col);
    for (let j = 0; j < np; j++) {
      const vc = shade ? scol.copy(col).multiplyScalar(shade[j]) : col;
      const dx = prof[j * 2] + (warp ? warp(i, j) : 0);
      const dy = prof[j * 2 + 1];
      const px = f.p.x + f.r.x * (lateral + dx) + f.u.x * (vertical + dy);
      const py = f.p.y + f.r.y * (lateral + dx) + f.u.y * (vertical + dy);
      const pz = f.p.z + f.r.z * (lateral + dx) + f.u.z * (vertical + dy);
      const nx = f.r.x * norm[j * 2] + f.u.x * norm[j * 2 + 1];
      const ny = f.r.y * norm[j * 2] + f.u.y * norm[j * 2 + 1];
      const nz = f.r.z * norm[j * 2] + f.u.z * norm[j * 2 + 1];
      b.vert(px, py, pz, nx, ny, nz, arc[j], f.s, vc);
    }
  }
  const rows = i1 - i0 + 1;
  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < np; j++) {
      const jn = (j + 1) % np;
      const a = base + i * np + j, bb = base + i * np + jn;
      const c = base + (i + 1) * np + jn, d = base + (i + 1) * np + j;
      if (flip) b.quadIdx(a, d, c, bb); else b.quadIdx(a, bb, c, d);
    }
  }
  if (capEnds) {
    // centroid fans — ends are ramped into the ground so a slight overlap on a
    // concave profile is never visible.
    for (const e of [0, rows - 1]) {
      const f = frames[i0 + e];
      if (grimeBase) b.grime(grimeBase(i0 + e), grimeSpan, grimeDark);
      let cxp = 0, cyp = 0;
      for (let j = 0; j < np; j++) { cxp += prof[j * 2]; cyp += prof[j * 2 + 1]; }
      cxp /= np; cyp /= np;
      const sgn = e === 0 ? -1 : 1;
      b.group();
      tint(i0 + e, col);
      const cIdx = b.vert(
        f.p.x + f.r.x * (lateral + cxp) + f.u.x * (vertical + cyp),
        f.p.y + f.r.y * (lateral + cxp) + f.u.y * (vertical + cyp),
        f.p.z + f.r.z * (lateral + cxp) + f.u.z * (vertical + cyp),
        f.t.x * sgn, f.t.y * sgn, f.t.z * sgn, 0, 0, col,
      );
      const ring = b.count;
      for (let j = 0; j < np; j++) {
        const dx = prof[j * 2], dy = prof[j * 2 + 1];
        b.vert(
          f.p.x + f.r.x * (lateral + dx) + f.u.x * (vertical + dy),
          f.p.y + f.r.y * (lateral + dx) + f.u.y * (vertical + dy),
          f.p.z + f.r.z * (lateral + dx) + f.u.z * (vertical + dy),
          f.t.x * sgn, f.t.y * sgn, f.t.z * sgn, dx, dy, col,
        );
      }
      for (let j = 0; j < np; j++) {
        const a = ring + j, bb = ring + ((j + 1) % np);
        if ((sgn > 0) !== flip) b.tri(cIdx, a, bb); else b.tri(cIdx, bb, a);
      }
    }
  }
  b.grimeY = null;
}

// ───────────────────────────────────────────────────────── sign atlas

const CELL = {
  warnRight: 0, warnLeft: 1, warnDouble: 2, warnHazard: 3,
  speed80: 4, speed50: 5, dist100: 6, dist50: 7,
  chevronL: 8, chevronR: 9, kmPost: 10, village: 11,
  backTri: 12, backCircle: 13, backSquare: 14, delineator: 15,
} as const;
type CellName = keyof typeof CELL;

/** UV rect of an atlas cell (4×4, v flipped because canvas y grows downward). */
function cellUV(i: number, out: { u0: number; v0: number; u1: number; v1: number }) {
  const col = i & 3, row = i >> 2;
  out.u0 = col / 4; out.u1 = (col + 1) / 4;
  out.v0 = 1 - (row + 1) / 4; out.v1 = 1 - row / 4;
  return out;
}
const _uvr = { u0: 0, v0: 0, u1: 1, v1: 1 };

/**
 * Draw all sign faces into one canvas atlas. Real glyphs (fillText) and real
 * vector arrows/chevrons — a blurry noise blob reads as nothing at 30 m, and
 * these are the props the player stares at on every corner entry.
 *
 * Retroreflective sheeting is bright *white/red/amber* and the legend is matte
 * black, so the albedo doubles as the emissive map: at night the plate flares
 * and the glyphs stay dark, exactly like the real thing in headlights.
 */
function buildSignAtlas(size: number): THREE.Texture {
  const { c, ctx } = makeCanvas(size);
  const cs = size / 4;
  const pad = cs * 0.06; // keeps mip bleed between cells off the plate edge
  ctx.clearRect(0, 0, size, size);
  ctx.lineJoin = 'round';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const at = (i: number) => ({ x: (i & 3) * cs, y: (i >> 2) * cs });
  const font = (px: number) => `bold ${Math.round(px)}px sans-serif`;

  // --- shape primitives -----------------------------------------------------
  const tri = (x: number, y: number, inset: number) => {
    const s = cs - inset * 2, r = s * 0.07;
    const cx = x + cs / 2, top = y + inset + s * 0.055, bot = y + inset + s * 0.945;
    const half = s * 0.5;
    ctx.beginPath();
    ctx.moveTo(cx, top);
    ctx.arcTo(cx + half, bot, cx - half, bot, r);
    ctx.arcTo(cx - half, bot, cx, top, r);
    ctx.arcTo(cx, top, cx + half, bot, r);
    ctx.closePath();
  };
  const roundRect = (x: number, y: number, w: number, h: number, r: number) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };

  const warnPlate = (i: number) => {
    const { x, y } = at(i);
    tri(x, y, pad);
    ctx.fillStyle = '#c8262c'; ctx.fill();          // retroreflective red border
    tri(x, y, pad + cs * 0.085);
    ctx.fillStyle = '#f2f0ea'; ctx.fill();          // white field
  };
  const circlePlate = (i: number, ring: string) => {
    const { x, y } = at(i);
    const cx = x + cs / 2, cy = y + cs / 2, R = cs / 2 - pad;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
    ctx.fillStyle = ring; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.74, 0, TAU);
    ctx.fillStyle = '#f4f2ec'; ctx.fill();
  };

  // --- bend arrows ----------------------------------------------------------
  const bendArrow = (i: number, dir: 1 | -1, dbl: boolean) => {
    warnPlate(i);
    const { x, y } = at(i);
    const cx = x + cs / 2, cy = y + cs * 0.56, s = cs * 0.30;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(dir, 1);
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = cs * 0.085;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    if (!dbl) {
      ctx.moveTo(-s * 0.55, s * 0.85);
      ctx.lineTo(-s * 0.55, s * 0.05);
      ctx.quadraticCurveTo(-s * 0.55, -s * 0.6, s * 0.35, -s * 0.62);
    } else {
      ctx.moveTo(-s * 0.1, s * 0.95);
      ctx.quadraticCurveTo(-s * 0.95, s * 0.35, -s * 0.05, -s * 0.05);
      ctx.quadraticCurveTo(s * 0.85, -s * 0.4, s * 0.15, -s * 0.72);
    }
    ctx.stroke();
    // arrowhead
    ctx.fillStyle = '#141414';
    ctx.beginPath();
    if (!dbl) {
      ctx.moveTo(s * 0.72, -s * 0.62);
      ctx.lineTo(s * 0.16, -s * 0.98);
      ctx.lineTo(s * 0.16, -s * 0.26);
    } else {
      ctx.moveTo(s * 0.2, -s * 1.05);
      ctx.lineTo(-s * 0.36, -s * 0.78);
      ctx.lineTo(s * 0.34, -s * 0.36);
    }
    ctx.closePath(); ctx.fill();
    ctx.restore();
  };

  bendArrow(CELL.warnRight, 1, false);
  bendArrow(CELL.warnLeft, -1, false);
  bendArrow(CELL.warnDouble, 1, true);

  // hazard "!"
  {
    warnPlate(CELL.warnHazard);
    const { x, y } = at(CELL.warnHazard);
    ctx.fillStyle = '#141414';
    ctx.font = font(cs * 0.52);
    ctx.fillText('!', x + cs / 2, y + cs * 0.60);
  }

  // speed limits
  for (const [cell, txt] of [[CELL.speed80, '80'], [CELL.speed50, '50']] as const) {
    circlePlate(cell, '#c8262c');
    const { x, y } = at(cell);
    ctx.fillStyle = '#151515';
    ctx.font = font(cs * 0.40);
    ctx.fillText(txt, x + cs / 2, y + cs / 2 + cs * 0.015);
  }

  // distance-to-corner boards: black board, white legend (high contrast at speed)
  for (const [cell, txt] of [[CELL.dist100, '100'], [CELL.dist50, '50']] as const) {
    const { x, y } = at(cell);
    roundRect(x + pad, y + cs * 0.28, cs - pad * 2, cs * 0.44, cs * 0.03);
    ctx.fillStyle = '#17181a'; ctx.fill();
    ctx.strokeStyle = '#e8e6df'; ctx.lineWidth = cs * 0.022; ctx.stroke();
    ctx.fillStyle = '#eeece5';
    ctx.font = font(cs * 0.26);
    ctx.fillText(txt, x + cs / 2, y + cs * 0.50);
  }

  // chevron boards
  for (const [cell, dir] of [[CELL.chevronL, -1], [CELL.chevronR, 1]] as const) {
    const { x, y } = at(cell);
    roundRect(x + pad, y + cs * 0.24, cs - pad * 2, cs * 0.52, cs * 0.03);
    ctx.fillStyle = '#111214'; ctx.fill();
    ctx.save();
    ctx.translate(x + cs / 2, y + cs * 0.50);
    ctx.scale(dir, 1);
    ctx.strokeStyle = '#f4f3ee';
    ctx.lineWidth = cs * 0.10;
    ctx.lineCap = 'square';
    ctx.beginPath();
    ctx.moveTo(-cs * 0.13, -cs * 0.17);
    ctx.lineTo(cs * 0.12, 0);
    ctx.lineTo(-cs * 0.13, cs * 0.17);
    ctx.stroke();
    ctx.restore();
  }

  // km marker post face
  {
    const { x, y } = at(CELL.kmPost);
    roundRect(x + cs * 0.30, y + cs * 0.16, cs * 0.40, cs * 0.68, cs * 0.03);
    ctx.fillStyle = '#eae7de'; ctx.fill();
    ctx.fillStyle = '#c8262c';
    ctx.fillRect(x + cs * 0.30, y + cs * 0.70, cs * 0.40, cs * 0.14);
    ctx.fillStyle = '#1a1b1d';
    ctx.font = font(cs * 0.16);
    ctx.fillText('KM', x + cs / 2, y + cs * 0.40);
  }

  // village name board
  {
    const { x, y } = at(CELL.village);
    roundRect(x + pad * 0.5, y + cs * 0.33, cs - pad, cs * 0.34, cs * 0.02);
    ctx.fillStyle = '#f0eee7'; ctx.fill();
    ctx.strokeStyle = '#2b2c2e'; ctx.lineWidth = cs * 0.016; ctx.stroke();
    ctx.fillStyle = '#1b1c1e';
    fitText(ctx, venueLabel(), x + cs / 2, y + cs * 0.50, cs * 0.115, cs - pad * 1.6);
  }

  // galvanised backs (shape-matched so a sign seen from behind reads correctly)
  const backFill = (grad: CanvasGradient) => { ctx.fillStyle = grad; ctx.fill(); };
  {
    const { x, y } = at(CELL.backTri);
    tri(x, y, pad);
    const g = ctx.createLinearGradient(x, y, x + cs, y + cs);
    g.addColorStop(0, '#8e9296'); g.addColorStop(0.5, '#a8adb1'); g.addColorStop(1, '#7c8085');
    backFill(g);
  }
  {
    const { x, y } = at(CELL.backCircle);
    ctx.beginPath(); ctx.arc(x + cs / 2, y + cs / 2, cs / 2 - pad, 0, TAU);
    const g = ctx.createLinearGradient(x, y, x + cs, y + cs);
    g.addColorStop(0, '#8e9296'); g.addColorStop(0.5, '#a8adb1'); g.addColorStop(1, '#7c8085');
    backFill(g);
  }
  {
    const { x, y } = at(CELL.backSquare);
    roundRect(x + pad * 0.5, y + pad * 0.5, cs - pad, cs - pad, cs * 0.02);
    const g = ctx.createLinearGradient(x, y, x + cs, y + cs);
    g.addColorStop(0, '#8b8f94'); g.addColorStop(0.5, '#a4a9ad'); g.addColorStop(1, '#787c81');
    backFill(g);
    ctx.fillStyle = 'rgba(40,42,45,0.5)';
    ctx.fillRect(x + cs * 0.46, y + pad, cs * 0.08, cs - pad * 2); // vertical stiffener
  }

  // delineator stud: white plate, amber prismatic reflector
  {
    const { x, y } = at(CELL.delineator);
    roundRect(x + cs * 0.24, y + cs * 0.20, cs * 0.52, cs * 0.60, cs * 0.05);
    ctx.fillStyle = '#e9e7e0'; ctx.fill();
    const g = ctx.createRadialGradient(x + cs * 0.5, y + cs * 0.5, 0, x + cs * 0.5, y + cs * 0.5, cs * 0.24);
    g.addColorStop(0, '#ffd88a'); g.addColorStop(0.55, '#ff9d18'); g.addColorStop(1, '#a85c00');
    ctx.beginPath(); ctx.arc(x + cs * 0.5, y + cs * 0.5, cs * 0.20, 0, TAU);
    ctx.fillStyle = g; ctx.fill();
  }

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = textures.anisotropy;
  t.needsUpdate = true;
  return t;
}

/**
 * The venue of the SELECTED circuit, in caps, for baked signage.
 *
 * Props bakes the venue name into three textures — the village name board in
 * the sign atlas, the start-gantry banner and the cantilever direction boards —
 * and all three read "ASHCOMBE" because for two circuits that was true: they
 * were two layouts of one venue. There are four now, at three venues, and a
 * hard-coded name would put an Ashcombe sign on a harbour street circuit.
 *
 * Every one of these textures is built ONCE, in the Props constructor, and the
 * circuit is chosen before the world exists, so reading the selection here is
 * safe: it cannot change under the texture. Guarded anyway, because these
 * generators also run under the offline props-LOD harness.
 */
function venueLabel(): string {
  try {
    const v = getCircuitInfo().venue;
    return (v && v.length ? v : 'Ashcombe').toUpperCase();
  } catch {
    return 'ASHCOMBE';
  }
}

/**
 * `fillText`, shrunk until it fits `maxW`.
 *
 * "ASHCOMBE" is eight characters and "HALCYON BAY" is eleven, so the fixed font
 * sizes these signs were authored with overflow their plates on a longer venue
 * name. Shrinking is the right failure mode for a sign: a slightly smaller
 * legend still reads, a clipped one does not.
 */
function fitText(
  ctx: CanvasRenderingContext2D, text: string, x: number, y: number, px: number, maxW: number,
) {
  let size = px;
  ctx.font = `bold ${Math.round(size)}px sans-serif`;
  for (let i = 0; i < 24 && size > 5 && ctx.measureText(text).width > maxW; i++) {
    size *= 0.93;
    ctx.font = `bold ${Math.round(size)}px sans-serif`;
  }
  ctx.fillText(text, x, y);
}

/** Wide banner for the start gantry + pit wall. */
function buildBannerTexture(w: number): THREE.Texture {
  const h = Math.max(64, w >> 3);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, '#101b2c'); g.addColorStop(0.5, '#16263d'); g.addColorStop(1, '#0c1421');
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  // chequered end blocks
  const q = h / 4;
  for (let side = 0; side < 2; side++) {
    const x0 = side === 0 ? 0 : w - q * 4;
    for (let iy = 0; iy < 4; iy++) {
      for (let ix = 0; ix < 4; ix++) {
        ctx.fillStyle = (ix + iy) & 1 ? '#f2f2ee' : '#14161a';
        ctx.fillRect(x0 + ix * q, iy * q, q, q);
      }
    }
  }
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f4f6fa';
  ctx.font = `bold ${Math.round(h * 0.46)}px sans-serif`;
  ctx.fillText('HORIZON  DRIVE', w * 0.5, h * 0.42);
  ctx.fillStyle = '#ff9d2e';
  fitText(ctx, `${venueLabel()}  CIRCUIT`, w * 0.5, h * 0.76, h * 0.17, w - q * 9);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = textures.anisotropy;
  t.needsUpdate = true;
  return t;
}

/**
 * Cantilever direction boards. Two 4:1 plates stacked in one 4:2 texture, so a
 * gantry costs one extra material and no atlas surgery. Retroreflective cream
 * ground with a matte black legend — same physics as the sign atlas, so the
 * same N·V hook makes them flare in headlights.
 */
function buildDirectionBoards(w: number): THREE.Texture {
  const h = w >> 1;               // two 4:1 cells stacked
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  const ch = h / 2;
  ctx.clearRect(0, 0, w, h);
  ctx.textBaseline = 'middle';
  const plate = (y: number) => {
    ctx.fillStyle = '#1a1b1c'; ctx.fillRect(0, y, w, ch);
    ctx.fillStyle = '#eae7dd'; ctx.fillRect(w * 0.012, y + ch * 0.05, w * 0.976, ch * 0.90);
    ctx.fillStyle = '#17181a';
    ctx.fillRect(w * 0.024, y + ch * 0.10, w * 0.952, ch * 0.010);
    ctx.fillRect(w * 0.024, y + ch * 0.885, w * 0.952, ch * 0.010);
  };
  // straight-on arrow, pointing up
  const arrowUp = (cx: number, cy: number, s: number) => {
    ctx.fillStyle = '#17181a';
    ctx.beginPath();
    ctx.moveTo(cx, cy - s);
    ctx.lineTo(cx + s * 0.72, cy - s * 0.05);
    ctx.lineTo(cx + s * 0.28, cy - s * 0.05);
    ctx.lineTo(cx + s * 0.28, cy + s);
    ctx.lineTo(cx - s * 0.28, cy + s);
    ctx.lineTo(cx - s * 0.28, cy - s * 0.05);
    ctx.lineTo(cx - s * 0.72, cy - s * 0.05);
    ctx.closePath(); ctx.fill();
  };
  const arrowRight = (cx: number, cy: number, s: number) => {
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(Math.PI / 2);
    arrowUp(0, 0, s); ctx.restore();
  };

  // ── board 0: circuit / village fork ───────────────────────────────────────
  plate(0);
  ctx.fillStyle = '#17181a';
  ctx.textAlign = 'left';
  fitText(ctx, venueLabel(), w * 0.085, ch * 0.36, ch * 0.30, w * 0.72);
  ctx.fillText('CIRCUIT', w * 0.085, ch * 0.68);
  arrowUp(w * 0.048, ch * 0.50, ch * 0.20);
  ctx.textAlign = 'right';
  ctx.font = `bold ${Math.round(ch * 0.26)}px sans-serif`;
  ctx.fillText('3', w * 0.895, ch * 0.36);
  ctx.fillText('7', w * 0.895, ch * 0.68);
  ctx.font = `bold ${Math.round(ch * 0.145)}px sans-serif`;
  ctx.fillText('km', w * 0.955, ch * 0.36);
  ctx.fillText('km', w * 0.955, ch * 0.68);

  // ── board 1: quarry / paddock ─────────────────────────────────────────────
  plate(ch);
  ctx.fillStyle = '#17181a';
  ctx.textAlign = 'left';
  ctx.font = `bold ${Math.round(ch * 0.30)}px sans-serif`;
  ctx.fillText('PADDOCK', w * 0.085, ch + ch * 0.36);
  ctx.fillText('WEST QUARRY', w * 0.085, ch + ch * 0.68);
  arrowUp(w * 0.048, ch + ch * 0.36, ch * 0.16);
  arrowRight(w * 0.048, ch + ch * 0.68, ch * 0.16);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = textures.anisotropy;
  t.needsUpdate = true;
  return t;
}

/**
 * Hot-dip galvanised steel — the finish on every guardrail, post, column and
 * sign leg in the world, and previously the reason all of them read as "uniform
 * light grey with no galvanised mottling".
 *
 * Three things make zinc legible: the *spangle* (the crystal grains a hot-dip
 * coating freezes into, tens of millimetres across), fine longitudinal drag
 * marks from the rolling mill, and patchy white-rust oxide that goes dull and
 * dielectric where water sits. All three go in, and the oxide drives metalness
 * down as well as roughness up — dirt is not a metal, and letting it stay
 * metallic is what makes procedural steel look like grey plastic.
 */
function buildGalvMaps(n: number, aniso: number): {
  map: THREE.Texture; normalMap: THREE.Texture; ormMap: THREE.Texture;
} {
  const np = n * n;
  const hgt = new Float32Array(np);
  const cellF = new Float32Array(np);
  const edgeF = new Float32Array(np);
  const scrF = new Float32Array(np);
  const oxF = new Float32Array(np);
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) / n;
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n;
      const i = y * n + x;
      const cell = worley(u, v, 7, 4211);          // spangle interiors
      const edge = worleyEdge(u, v, 7, 4211);      // crystal boundaries
      // Scratches run along U (the length of a swept beam) and are constant in
      // U, which is both physically right for rolled stock and the only way to
      // get an anisotropic feature out of a square-period lattice noise.
      const sc = (valueNoise(0.5, v * 96, 96, 313) - 0.5) * 0.66
        + (valueNoise(0.5, v * 32, 32, 907) - 0.5) * 0.34;
      const mask = 0.35 + 0.85 * valueNoise(u * 6, v * 6, 6, 411);
      const ox = fbm(u, v, { octaves: 4, frequency: 3, seed: 77 });
      cellF[i] = cell; edgeF[i] = edge; scrF[i] = sc * mask; oxF[i] = ox;
      hgt[i] = 0.52 * (1 - edge) + 0.26 * cell + 0.22 * (scrF[i] + 0.5);
    }
  }
  const nrm = heightToNormal(hgt, n, 1.5, { heightScale: 0.0016, tileMetres: 1.2 });
  const alb = new ImageData(n, n);
  const orm = new ImageData(n, n);
  const ad = alb.data, od = orm.data;
  for (let i = 0, p = 0; i < np; i++, p += 4) {
    const ox = smoothstep(0.38, 0.72, oxF[i]);                // white-rust patches
    const sp = (cellF[i] - 0.5) * 0.34 + scrF[i] * 0.5 - edgeF[i] * 0.10;
    // Weathered zinc → dull oxide, sRGB. Pass-09 measured the old base
    // (0.815–0.85) rendering the whole barrier as a blown cream smear brighter
    // than the concrete viaduct behind it: albedo that bright plus metalness 1
    // leaves nowhere for a sky reflection to go but white. Real service-age
    // galvanising is a MID-GREY — the brightness of a rail in sun must come
    // from the anisotropic specular streak, not from the diffuse floor.
    const r = (0.565 + sp * 0.15) * (1 - ox) + (0.415 + sp * 0.07) * ox;
    const g = (0.578 + sp * 0.15) * (1 - ox) + (0.420 + sp * 0.07) * ox;
    const b = (0.594 + sp * 0.15) * (1 - ox) + (0.408 + sp * 0.07) * ox;
    ad[p] = r * 255; ad[p + 1] = g * 255; ad[p + 2] = b * 255; ad[p + 3] = 255;
    od[p] = 255;                                              // AO (unused slot)
    od[p + 1] = (0.40 + edgeF[i] * 0.10 + ox * 0.42 + scrF[i] * 0.12) * 255;
    // Oxide is dielectric. This also keeps a diffuse floor over ~a third of the
    // surface, so the barrier can never go black if the IBL is weak.
    od[p + 2] = (1.0 - ox * 0.62) * 255;
    od[p + 3] = 255;
  }
  const map = toTexture(alb, { srgb: true, anisotropy: aniso });
  const normalMap = toTexture(nrm, { anisotropy: aniso });
  const ormMap = toTexture(orm, { anisotropy: aniso });
  return { map, normalMap, ormMap };
}

/** Catch-fence weave, built through the shared library's noise/texture helpers. */
function buildMeshTexture(size: number): THREE.Texture {
  const img = generate(size, (u, v, o) => {
    const g = 14; // wires per tile
    const fu = Math.abs(((u * g) % 1) - 0.5) * 2;
    const fv = Math.abs(((v * g) % 1) - 0.5) * 2;
    const wire = Math.max(fu, fv);
    const a = wire > 0.80 ? 1 : 0;
    const shade = 150 + (fu > fv ? 40 : 0);
    o[0] = o[1] = o[2] = shade;
    o[3] = a * 255;
  });
  const t = toTexture(img, { srgb: true, anisotropy: textures.anisotropy });
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/**
 * A `LineSegments` material that fades with view distance.
 *
 * Lines have no perspective: a 1 px conductor at 1 km draws exactly as much ink
 * as one at 5 m, which is how a single fence wire ends up slicing a vista in
 * half. Fading them out over the range where the real object drops below a
 * pixel is the only honest fix, and it costs one varying.
 */
function wireMaterial(color: number, opacity: number, near: number, far: number, key: string) {
  const mat = new THREE.LineBasicMaterial({
    color, transparent: true, opacity, fog: true, depthWrite: false,
  });
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vWireZ;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvWireZ = -mvPosition.z;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vWireZ;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         diffuseColor.a *= 1.0 - smoothstep( ${near.toFixed(1)}, ${far.toFixed(1)}, vWireZ );`,
      );
  };
  mat.customProgramCacheKey = () => `props-wire-${key}`;
  return mat;
}

// ─────────────────────────────────────────────────── LOD fade (pop removal)
/**
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * Pass-08 user report: "there are trees and other objects that disappear just
 * in front of me, and it's disturbing."
 *
 * The performance pass gave every cluster and every merged chunk a distance
 * cutoff and a shadow cutoff, and `update()` implemented both as a BOOLEAN flip
 * on a whole batch. Measured offline over a full lap at 200 km/h
 * (`tools/lodharness`, ultra tier, 1920×1080, 58° FOV):
 *
 *   entry                       flips at   on-screen size of the flip
 *   props.boundary.*  (drawn)      328 m   330–730 px wide, 6 px tall ribbon
 *   props.i.guidePost (shadow)     131 m   1053 px wide band of marker posts
 *   props.i.fencePost (shadow)     110 m   13 px tall post
 *   props.i.cone      (shadow)      90 m   6 px tall cone
 *
 * A ~300 m run of hedgerow and dry-stone wall, both sides of the road, going
 * from fully drawn to gone in ONE FRAME across a third of the screen is exactly
 * the reported symptom, and it is not fixable by moving the number: the frame
 * is fill-bound and the cutoff is where it belongs. What was wrong was the
 * TRANSITION, so this is what replaces it.
 *
 * Two shader-side fades, both keyed on the distance from the camera to the
 * PROP'S OWN position (never to the batch origin), so a cluster dissolves
 * member by member as the far members age out rather than all at once:
 *
 *   'shrink'  — for instanced clusters. The whole instance is scaled toward its
 *               own origin over the fade band. No discard, no transparency, no
 *               early-Z loss, and none of the twinkling a dither gives a prop
 *               that is already sub-pixel. Costs four vertex ALU ops.
 *   'dither'  — for merged chunks, whose vertices have no per-prop origin to
 *               scale about. An interleaved-gradient-noise stipple in screen
 *               space, thresholded against the fade factor. Only chunks whose
 *               far edge is inside the band carry this material (see the swap in
 *               `update()`), so the near, fill-heavy geometry keeps early-Z.
 *
 * Both are applied to the DEPTH material as well, which is what turns the
 * shadow-caster cutoffs from a blink into a fade. `CascadedShadows` renders
 * through three's own shadow map precisely so `customDepthMaterial` works.
 *
 * The CPU cull itself is UNCHANGED — same distances, same draw calls, same
 * triangles. It is merely now provably invisible: the shader fade completes at
 * `cutoff × FADE_END`, and the batch is only hidden once its nearest member is
 * past `cutoff`, i.e. once every fragment in it has already been discarded.
 */
type FadeMode = 'shrink' | 'dither';

/** Fade completes this fraction of the way to the cull distance. */
const FADE_END = 0.985;
/** Fade band for a draw cutoff, metres. ~0.8 s of travel at 250 km/h. */
const drawBand = (cutoff: number) => clamp(cutoff * 0.22, 30, 90);
/** Fade band for a shadow cutoff, metres. */
const shadowBand = (cutoff: number) => clamp(cutoff * 0.30, 25, 60);

/**
 * Distance from the camera to the point being shaded.
 *
 * `mvPosition` is not usable for this: in the shadow pass it is relative to the
 * LIGHT, and the two passes have to agree or a prop's shadow fades at a
 * different distance from the prop that casts it. Hence the explicit world
 * position against a shared camera uniform.
 */
const FADE_WORLD_DIST = `
  vec4 _pfW = vec4( transformed, 1.0 );
  #ifdef USE_INSTANCING
    _pfW = instanceMatrix * _pfW;
  #endif
  _pfW = modelMatrix * _pfW;
  vPropFade = distance( _pfW.xyz, uPropCam );
`;

/**
 * Distance to the INSTANCE ORIGIN — one value for the whole prop, so scaling by
 * it is rigid and the prop keeps its shape all the way down.
 */
const FADE_ORIGIN_DIST = `
  vec4 _pfO = vec4( 0.0, 0.0, 0.0, 1.0 );
  #ifdef USE_INSTANCING
    _pfO = instanceMatrix * _pfO;
  #endif
  _pfO = modelMatrix * _pfO;
  float _pfD = distance( _pfO.xyz, uPropCam );
`;

/**
 * Interleaved gradient noise (Jimenez). One line, no arrays — GLSL ES 1.00
 * cannot dynamically index a const array, which rules out a Bayer table — and a
 * far better spectrum than a 4×4 ordered dither at the 6-pixel sizes this runs
 * at.
 */
const FADE_DITHER_FN = `
float _propDither( vec2 c ) {
  return fract( 52.9829189 * fract( dot( c, vec2( 0.06711056, 0.00583715 ) ) ) );
}`;

/**
 * The band is a `vec2` uniform rather than two baked constants ON PURPOSE.
 * Baked in, every distinct cutoff in the world is a distinct program: the
 * thirteen instanced kinds alone would have cost thirteen extra compiles at
 * boot for shaders that are textually identical. As a uniform, three's cache key
 * collapses them onto one program per (source material, mode) — about five in
 * total — and the value rides along per material at no measurable cost.
 */
function fadeShrinkPatch(sh: THREE.WebGLProgramParametersWithUniforms) {
  sh.vertexShader = sh.vertexShader
    .replace('#include <common>', '#include <common>\nuniform vec3 uPropCam;\nuniform vec2 uPropFade;')
    .replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
       ${FADE_ORIGIN_DIST}
       transformed *= 1.0 - smoothstep( uPropFade.x, uPropFade.y, _pfD );`,
    );
}

function fadeDitherPatch(sh: THREE.WebGLProgramParametersWithUniforms) {
  sh.vertexShader = sh.vertexShader
    .replace('#include <common>', '#include <common>\nuniform vec3 uPropCam;\nvarying float vPropFade;')
    .replace('#include <project_vertex>', `#include <project_vertex>${FADE_WORLD_DIST}`);
  sh.fragmentShader = sh.fragmentShader
    .replace(
      '#include <common>',
      `#include <common>\nuniform vec2 uPropFade;\nvarying float vPropFade;${FADE_DITHER_FN}`,
    )
    .replace(
      '#include <clipping_planes_fragment>',
      `#include <clipping_planes_fragment>
       if ( 1.0 - smoothstep( uPropFade.x, uPropFade.y, vPropFade )
            < _propDither( gl_FragCoord.xy ) ) discard;`,
    );
}

/** Chequered flag cloth. */
function buildFlagTexture(size: number): THREE.Texture {
  const img = generate(size, (u, v, o) => {
    const n = 4;
    const dark = ((Math.floor(u * n) + Math.floor(v * n)) & 1) === 0;
    const c = dark ? 26 : 238;
    o[0] = o[1] = o[2] = c;
  });
  const t = toTexture(img, { srgb: true, anisotropy: textures.anisotropy });
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

// ══════════════════════════════════════════════════════════════════════════
//  THE VENUE LAYER — textures
// ══════════════════════════════════════════════════════════════════════════
//
// See the VENUE block above `buildVenueBarriers` for what this whole layer is
// and why. These three generators are its entire texture cost: one atlas, one
// crowd sheet, one catch-fence weave. Everything else reuses a material the
// file already had.

/**
 * ── THE VENUE ATLAS ───────────────────────────────────────────────────────
 * 4 columns × 8 rows of 2:1 cells. A cell may SPAN two columns, which is what
 * makes a 4:1 advertising hoarding and a 2:1 distance board share one texture
 * and therefore one draw batch.
 *
 * Content is invented throughout: made-up wordmarks in flat colour, no real
 * brand, no photographic content, nothing fetched. That is not only the no-
 * binary-assets rule — a hoarding run is 3 000 boards long and the only thing
 * that has to survive at 80 m is a strong two-colour block with a legible
 * shape on it.
 */
const VCELL = {
  // 4:1 hoardings — each spans its own cell and the one to its right
  hoard0: 0, hoard1: 2, hoard2: 4, hoard3: 6, hoard4: 8, hoard5: 10,
  hoard6: 24, hoard7: 26, hoard8: 28, hoard9: 30,
  // 2:1 plates
  dist200: 12, dist150: 13, dist100: 14, dist50: 15,
  white: 16, dark: 17, pitLane: 18, gridBoard: 19,
  team0: 20, team1: 21, team2: 22, team3: 23,
} as const;
const VCOLS = 4, VROWS = 8;
/** Hoarding cells, in the order the bay loop walks them. */
const HOARD_CELLS = [
  VCELL.hoard0, VCELL.hoard1, VCELL.hoard2, VCELL.hoard3, VCELL.hoard4,
  VCELL.hoard5, VCELL.hoard6, VCELL.hoard7, VCELL.hoard8, VCELL.hoard9,
];

/** UV rect of a venue-atlas cell. `span` widens it across `span` columns. */
function vcellUV(i: number, out: { u0: number; v0: number; u1: number; v1: number }, span = 1) {
  const col = i % VCOLS, row = (i / VCOLS) | 0;
  out.u0 = col / VCOLS; out.u1 = (col + span) / VCOLS;
  // v flipped: CanvasTexture has flipY, so canvas row 0 lands at v = 1.
  out.v0 = 1 - (row + 1) / VROWS; out.v1 = 1 - row / VROWS;
  return out;
}

function buildVenueAtlas(size: number): THREE.Texture {
  const { c, ctx } = makeCanvas(size);
  const cw = size / VCOLS, ch = size / VROWS;
  ctx.clearRect(0, 0, size, size);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const at = (i: number) => ({ x: (i % VCOLS) * cw, y: ((i / VCOLS) | 0) * ch });

  /** Fit a string to a box by shrinking the em size until it measures inside. */
  const text = (s: string, cx: number, cy: number, em: number, maxW: number, weight = 'bold') => {
    let px = em;
    for (let k = 0; k < 12; k++) {
      ctx.font = `${weight} ${Math.round(px)}px sans-serif`;
      if (ctx.measureText(s).width <= maxW) break;
      px *= 0.9;
    }
    ctx.fillText(s, cx, cy);
  };

  // ── 4:1 hoardings ────────────────────────────────────────────────────────
  // Deliberately graphic: a field, a contrasting flash, a wordmark. At 60 m a
  // hoarding is 14 px tall and only the two-colour block survives; the legend
  // is for the frames where the car is beside it.
  const boards: { bg: string; fg: string; ink: string; word: string; flash: number }[] = [
    { bg: '#12325e', fg: '#f2f5ff', ink: '#f2f5ff', word: 'MERIDIAN', flash: 0.30 },
    { bg: '#b4241f', fg: '#ffffff', ink: '#ffffff', word: 'VALEBRIDGE', flash: 0.0 },
    { bg: '#f0f2f0', fg: '#101418', ink: '#101418', word: 'ASHFORD OIL', flash: 0.22 },
    { bg: '#0d5c46', fg: '#e9f7ee', ink: '#e9f7ee', word: 'KESTREL', flash: 0.0 },
    { bg: '#e8a415', fg: '#1a1408', ink: '#1a1408', word: 'HALCYON TYRES', flash: 0.26 },
    { bg: '#1b1d22', fg: '#ff8a1e', ink: '#ff8a1e', word: 'NORTHGATE', flash: 0.18 },
    { bg: '#5b2472', fg: '#f6ecff', ink: '#f6ecff', word: 'ORIEL', flash: 0.0 },
    { bg: '#d8dde2', fg: '#0a2a55', ink: '#0a2a55', word: 'STANWICK BANK', flash: 0.24 },
    { bg: '#0a6b8c', fg: '#eafaff', ink: '#eafaff', word: 'TIDEWAY', flash: 0.0 },
    { bg: '#7a1230', fg: '#ffd9a0', ink: '#ffd9a0', word: 'CROWNFIELD', flash: 0.20 },
  ];
  for (let k = 0; k < HOARD_CELLS.length; k++) {
    const { x, y } = at(HOARD_CELLS[k]);
    const w = cw * 2, h = ch;
    const b = boards[k];
    ctx.fillStyle = b.bg;
    ctx.fillRect(x, y, w, h);
    if (b.flash > 0) {
      // a raking flash of the accent colour: reads as a designed board rather
      // than as a coloured rectangle, and it is what the eye catches at speed
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x + w * (1 - b.flash), y);
      ctx.lineTo(x + w, y);
      ctx.lineTo(x + w, y + h);
      ctx.lineTo(x + w * (1 - b.flash) - h * 0.42, y + h);
      ctx.closePath();
      ctx.fillStyle = b.fg;
      ctx.fill();
      ctx.restore();
    }
    ctx.fillStyle = b.ink;
    text(b.word, x + w * (b.flash > 0 ? 0.42 : 0.5), y + h * 0.52, h * 0.44, w * 0.76);
    // hairline top/bottom edge so adjacent bays read as separate panels
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(x, y, w, h * 0.035);
    ctx.fillRect(x, y + h * 0.965, w, h * 0.035);
  }

  // ── distance boards ──────────────────────────────────────────────────────
  // Black plate, white numerals and the FIA count of white bars. The BARS are
  // the thing that reads at 200 m — the numeral is unreadable long before the
  // board matters — so they are drawn large and hard-edged.
  const distBoard = (cell: number, n: string, bars: number) => {
    const { x, y } = at(cell);
    ctx.fillStyle = '#0b0d10';
    ctx.fillRect(x, y, cw, ch);
    ctx.fillStyle = '#f4f6f8';
    ctx.fillRect(x + cw * 0.045, y + ch * 0.07, cw * 0.91, ch * 0.86);
    ctx.fillStyle = '#0b0d10';
    ctx.fillRect(x + cw * 0.075, y + ch * 0.11, cw * 0.85, ch * 0.78);
    // bars down the left
    ctx.fillStyle = '#f4f6f8';
    for (let i = 0; i < bars; i++) {
      ctx.fillRect(x + cw * (0.12 + i * 0.095), y + ch * 0.2, cw * 0.055, ch * 0.6);
    }
    ctx.fillStyle = '#f4f6f8';
    text(n, x + cw * (0.14 + bars * 0.095) + cw * 0.22, y + ch * 0.52, ch * 0.62, cw * 0.42);
  };
  distBoard(VCELL.dist200, '200', 4);
  distBoard(VCELL.dist150, '150', 3);
  distBoard(VCELL.dist100, '100', 2);
  distBoard(VCELL.dist50, '50', 1);

  // ── plain plates ─────────────────────────────────────────────────────────
  {
    const w = at(VCELL.white);
    ctx.fillStyle = '#f2f4f5'; ctx.fillRect(w.x, w.y, cw, ch);
    const d = at(VCELL.dark);
    ctx.fillStyle = '#1a1c1f'; ctx.fillRect(d.x, d.y, cw, ch);
    const p = at(VCELL.pitLane);
    ctx.fillStyle = '#0f2f66'; ctx.fillRect(p.x, p.y, cw, ch);
    ctx.fillStyle = '#eef4ff';
    text('PIT LANE', p.x + cw * 0.5, p.y + ch * 0.5, ch * 0.44, cw * 0.86);
    const g = at(VCELL.gridBoard);
    ctx.fillStyle = '#12141a'; ctx.fillRect(g.x, g.y, cw, ch);
    ctx.fillStyle = '#d8dee6';
    text(venueLabel(), g.x + cw * 0.5, g.y + ch * 0.5, ch * 0.4, cw * 0.88);
  }

  // ── team fascia bands, for the garage frontage ───────────────────────────
  const teams: [string, string, string][] = [
    ['#0e2a52', '#e8eefc', 'ARDEN'],
    ['#8c1723', '#ffe9d6', 'FALCONE'],
    ['#123f2c', '#e2fff0', 'VERSTELL'],
    ['#2a2d33', '#ffb547', 'MARLOW'],
  ];
  for (let k = 0; k < 4; k++) {
    const { x, y } = at(VCELL.team0 + k);
    ctx.fillStyle = teams[k][0]; ctx.fillRect(x, y, cw, ch);
    ctx.fillStyle = teams[k][1];
    ctx.fillRect(x, y + ch * 0.86, cw, ch * 0.09);
    text(teams[k][2], x + cw * 0.5, y + ch * 0.44, ch * 0.42, cw * 0.86);
  }

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = textures.anisotropy;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return t;
}

/**
 * ── THE CROWD SHEET, AND WHY IT IS A TEXTURE ─────────────────────────────
 * A 180 m stand at a 0.62 m seat pitch and 16 rows is 4 600 seats. Instancing
 * a 50-triangle figure per seat is 230 000 triangles PER STAND and is simply
 * not on the table in a frame that is already fill-bound.
 *
 * So the seating rake carries a banded albedo instead: blobs at seat pitch in
 * clothing colours over a dark seat/shadow field, tiling 16 seats × 8 rows.
 * At every distance past ~60 m that is indistinguishable from the instanced
 * version, and instanced figures then go only where they earn their triangles
 * — the front rows and the top rail, where the silhouette is against the sky.
 */
function buildCrowdTexture(size: number): THREE.Texture {
  const { c, ctx } = makeCanvas(size);
  const cols = 16, rows = 8;
  const cw = size / cols, ch = size / rows;
  // Seat field: dark, with a per-row value step so the terracing still reads
  // where the crowd thins.
  ctx.fillStyle = '#23262b';
  ctx.fillRect(0, 0, size, size);
  for (let r = 0; r < rows; r++) {
    ctx.fillStyle = r % 2 ? 'rgba(0,0,0,0.16)' : 'rgba(255,255,255,0.03)';
    ctx.fillRect(0, r * ch, size, ch);
    // seat backs
    ctx.fillStyle = 'rgba(30,52,96,0.55)';
    for (let s = 0; s < cols; s++) ctx.fillRect(s * cw + cw * 0.1, r * ch + ch * 0.55, cw * 0.8, ch * 0.4);
  }
  const shirts = [
    '#b23b3b', '#2d4a86', '#dcd6c8', '#3a6b40', '#c49128', '#4a4d55',
    '#8f4d7e', '#d4622a', '#2f8391', '#e0e4ea', '#6d3a24', '#1f2b3d',
  ];
  const skin = ['#c99a72', '#8a5c3b', '#e4c0a0', '#6b4326', '#d8a882'];
  // Deterministic: this texture must be identical on every boot or two chunks
  // of the same stand would not match.
  let seed = 0x9e3779b1 >>> 0;
  const rnd = () => {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 4294967296;
  };
  for (let r = 0; r < rows; r++) {
    for (let s = 0; s < cols; s++) {
      if (rnd() > 0.86) continue;                    // empty seat
      const jx = (rnd() - 0.5) * cw * 0.22;
      const cx = s * cw + cw * 0.5 + jx;
      const cy = r * ch + ch * 0.62;
      const w = cw * (0.52 + rnd() * 0.2);
      const h = ch * (0.56 + rnd() * 0.16);
      ctx.fillStyle = shirts[(rnd() * shirts.length) | 0];
      // torso: a rounded blob, wider than tall at this scale
      ctx.beginPath();
      ctx.ellipse(cx, cy, w * 0.5, h * 0.42, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = skin[(rnd() * skin.length) | 0];
      ctx.beginPath();
      ctx.ellipse(cx, cy - h * 0.42, w * 0.22, h * 0.24, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = textures.anisotropy;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

/**
 * ── THE CATCH-FENCE WEAVE ────────────────────────────────────────────────
 * The debris fence is ONE QUAD PER BAY. Everything that distinguishes an FIA
 * catch fence from an airport perimeter — the woven wire, the three white
 * tension bands, the darker top panel where it cants over the track — is in
 * this texture, because a quad is two triangles and a modelled band is not.
 *
 * v does NOT repeat (ClampToEdge): the bands sit at fixed heights up the
 * fence. u repeats at 2 m. `generate` writes row 0 first and CanvasTexture
 * flips Y, so generate-space v = 0 is the TOP of the fence.
 */
function buildCatchMeshTexture(size: number): THREE.Texture {
  const img = generate(size, (u, v, o) => {
    const g = 20;                                   // wires per 2 m tile
    const fu = Math.abs(((u * g) % 1) - 0.5) * 2;
    const fv = Math.abs(((v * g * 1.6) % 1) - 0.5) * 2;
    const wire = Math.max(fu, fv);
    let a = wire > 0.78 ? 255 : 0;
    let shade = 148 + (fu > fv ? 38 : 0);
    // three tension bands, in generate-space (v = 0 is the fence top)
    // UV v = 1 − generate v, and the canted top panel starts at UV 0.765, so
    // all three bands must sit ABOVE generate v 0.235 or they land on the cant.
    for (const bv of [0.32, 0.60, 0.88]) {
      if (Math.abs(v - bv) < 0.030) { a = 255; shade = 236; }
    }
    // the canted top panel reads slightly darker — it faces the sky, so in the
    // camera pass it is the part that would otherwise disappear against it
    if (v < 0.235) shade *= 0.72;
    o[0] = o[1] = o[2] = shade;
    o[3] = a;
  });
  const t = toTexture(img, { srgb: true, anisotropy: textures.anisotropy });
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/**
 * ── SLATE COURSES, for the mansard roofs of the street venue ──────────────
 * The critic caught the shared `roof` entry (a 0.8 m gravel tile) impersonating
 * a mansard at full-frame distance: "giant uniform granite/breadcrumb noise at
 * roughly 10x wrong texel scale". A mansard is COURSED — rows of slates with a
 * visible lap shadow under every course and per-tile value jitter — and that
 * structure has to be in the map, because at 10 m the courses are what say
 * "roof" and at 300 m they average to exactly the blue-grey the skyline needs.
 * Tile is 1.6 m: ~7 courses per repeat at a real 23 cm exposure.
 */
function buildSlateTexture(size: number): THREE.Texture {
  const { c, ctx } = makeCanvas(size);
  const courses = 7;
  const ch = size / courses;
  ctx.fillStyle = '#5c6169';
  ctx.fillRect(0, 0, size, size);
  let seed = 0x51a7e5 >>> 0;
  const rnd = () => {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 4294967296;
  };
  for (let r = 0; r < courses; r++) {
    const y = r * ch;
    // per-course tile run, half-offset every other course
    const tw = size / 9;
    for (let k = -1; k < 10; k++) {
      const x = k * tw + (r % 2 ? tw / 2 : 0);
      const v = 0.82 + rnd() * 0.36;               // per-slate value jitter
      const tint = rnd();
      const rr = Math.round(88 * v + (tint < 0.18 ? 10 : 0));
      const gg = Math.round(93 * v + (tint > 0.82 ? 6 : 0));
      const bb = Math.round(104 * v);
      ctx.fillStyle = `rgb(${rr},${gg},${bb})`;
      ctx.fillRect(x + 1, y, tw - 2, ch - 1);
      // slight sheen streak on a few slates — wet-look riven surface
      if (rnd() > 0.72) {
        ctx.fillStyle = 'rgba(255,255,255,0.06)';
        ctx.fillRect(x + tw * 0.2, y + ch * 0.15, tw * 0.5, ch * 0.3);
      }
    }
    // the lap shadow: the single strongest cue that these are COURSES
    ctx.fillStyle = 'rgba(0,0,0,0.42)';
    ctx.fillRect(0, y + ch - Math.max(2, size * 0.008), size, Math.max(2, size * 0.008));
    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    ctx.fillRect(0, y, size, Math.max(1, size * 0.004));
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = textures.anisotropy;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

/**
 * ── AWNING CANVAS ─────────────────────────────────────────────────────────
 * The pass-01 awnings shared the venue red/white barrier stripe and the critic
 * called the copy-paste by name. An awning is CANVAS: narrow ~15 cm stripes,
 * a visible weave, and sun-fade toward the outer hem. Three colourways are
 * stacked in v (u tiles at 1 m, seven stripes per metre); the emitter picks a
 * band per shop with `AWNING_V`. sRGB, vertex colour stays white.
 */
function buildAwningTexture(size: number): THREE.Texture {
  const { c, ctx } = makeCanvas(size);
  const bands: [string, string][] = [
    ['#a8332c', '#efe9da'],       // faded poppy red / cream
    ['#2c5d66', '#ece7d8'],       // teal / cream
    ['#b08a35', '#efe9dc'],       // ochre gold / cream
  ];
  const bh = size / bands.length;
  const stripes = 7;              // per 1 m tile → ~14 cm stripes
  const sw = size / stripes;
  for (let b = 0; b < bands.length; b++) {
    const y = b * bh;
    for (let s = 0; s < stripes; s++) {
      ctx.fillStyle = bands[b][s % 2];
      ctx.fillRect(s * sw, y, sw + 1, bh);
    }
    // canvas weave: fine alternating warp lines
    for (let x = 0; x < size; x += 3) {
      ctx.fillStyle = (x / 3) % 2 ? 'rgba(0,0,0,0.045)' : 'rgba(255,255,255,0.04)';
      ctx.fillRect(x, y, 1, bh);
    }
    // sun-fade toward the hem (v top of band = outer edge on the emitter)
    const g = ctx.createLinearGradient(0, y, 0, y + bh);
    g.addColorStop(0, 'rgba(255,252,242,0.16)');
    g.addColorStop(0.55, 'rgba(255,252,242,0)');
    g.addColorStop(1, 'rgba(30,26,20,0.10)');
    ctx.fillStyle = g;
    ctx.fillRect(0, y, size, bh);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = textures.anisotropy;
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return t;
}

/** v-range of one awning colourway band (pad keeps bilinear off the seams). */
function awningV(band: number): { v0: number; v1: number } {
  const b = ((band % 3) + 3) % 3;
  const pad = 0.02;
  // CanvasTexture flips Y: canvas band 0 lands at the TOP of v space.
  const v1 = 1 - b / 3 - pad;
  const v0 = 1 - (b + 1) / 3 + pad;
  return { v0, v1 };
}

// ───────────────────────────────────────────────────────── material set

type MatKey =
  | 'render' | 'brick' | 'wood' | 'stone' | 'roof' | 'metal' | 'rust' | 'tyre'
  | 'sign' | 'glass' | 'lit' | 'decal' | 'banner' | 'fenceMesh' | 'flag' | 'emissive'
  | 'galv' | 'board' | 'hedge' | 'floodLens' | 'plastic'
  // ── the venue layer. See the VENUE block above `buildVenueBarriers`.
  | 'hoarding' | 'crowdTex' | 'catchMesh'
  // ── the STREET venue layer. Entries exist ONLY when the street branch runs
  // (see `defineStreetMaterials`) — `PropMaterials` never builds them, so the
  // four incumbent circuits pay nothing, not even the canvas bake.
  | 'slate' | 'awning';

interface MatEntry {
  mat: THREE.Material;
  /** uv multiplier applied by the builder = 1 / metres-per-tile. */
  uvScale: number;
  cast: boolean;
  receive: boolean;
}

/**
 * All prop materials. Surfaces are requested at non-default sizes so the texture
 * library hands us our *own* cached instances — other subsystems mutate
 * `repeat`/`wrapS` on the shared default-size sets and would corrupt our UVs.
 */
class PropMaterials {
  readonly map = new Map<MatKey, MatEntry>();
  readonly disposables: (THREE.Texture | THREE.Material)[] = [];
  /** Shared night factor for every retroreflective/emissive shader hook. */
  readonly uRetro = { value: 0 };
  readonly uNight = { value: 0 };
  readonly uTime = { value: 0 };
  /**
   * Camera world position, written ONCE per frame by `Props.update()` and read
   * by every LOD-fade shader. One shared uniform object, so a per-object uniform
   * upload (which three would not honour on a shared material anyway) is never
   * needed and the fade costs nothing on the CPU.
   */
  readonly uCam = { value: new THREE.Vector3() };
  private fades = new Map<string, THREE.Material>();
  signAtlas: THREE.Texture;

  /**
   * Past this the cascades have already stopped covering the caster, so its
   * `castShadow` flag makes no pixel difference and needs no fade — attaching a
   * dissolving depth material there would be pure fragment cost in the shadow
   * pass for a transition nobody can see.
   */
  shadowDistance = 320;

  constructor(private tier: QualityTier, private register?: (m: THREE.Material) => void) {
    const big = tier === 'low' ? 256 : 512;
    const small = tier === 'low' ? 128 : 256;

    const surf = (name: SurfaceName, size: number, tileOverride?: number) => {
      const m = textures.surface(name, size);
      return {
        maps: m,
        uvScale: 1 / (tileOverride ?? m.tileMetres),
      };
    };
    const std = (
      key: MatKey, name: SurfaceName, size: number,
      opts: THREE.MeshStandardMaterialParameters = {},
      tileOverride?: number, cast = true, receive = true,
    ) => {
      const { maps, uvScale } = surf(name, size, tileOverride);
      const mat = new THREE.MeshStandardMaterial({
        map: maps.map ?? undefined,
        normalMap: maps.normalMap ?? undefined,
        roughnessMap: maps.ormMap ?? undefined,
        metalnessMap: maps.ormMap ?? undefined,
        roughness: 1,
        metalness: 1, // ORM.b carries metalness; 0 for dielectrics
        vertexColors: true,
        envMapIntensity: 0.9,
        ...opts,
      });
      this.map.set(key, { mat, uvScale, cast, receive });
      this.disposables.push(mat);
      return mat;
    };

    // `color` is a *gain*: final albedo = color × map × vertexColor. The library's
    // base tints are darker than architectural reflectances, so each material
    // lifts its texture to a sensible level and per-instance vertex colours then
    // sit around 1.0 as pure tint. Without this every building reads as soot.
    const gain = (g: number) => new THREE.Color().setScalar(g);
    std('render', 'concrete', big, { color: gain(1.8) });
    std('brick', 'brick', big, { color: gain(1.3) });
    std('wood', 'woodPlank', big, { color: gain(1.35) });
    std('stone', 'rock', big, { color: gain(2.4) }, 2.4);
    // roof: granular gravel read at a tight tile passes for tile/slate courses
    std('roof', 'gravel', small, { color: gain(1.6) }, 0.8);
    std('metal', 'metalPainted', small, { color: gain(1.55), roughness: 0.85 }, 1.6);
    std('rust', 'rustMetal', small, { color: gain(1.6) }, 1.4);
    // True dielectric for white roadside plastic (guide posts). Every metal
    // entry here carries metalness from its ORM, and a WHITE metal mirrors the
    // unshadowed IBL sky — at golden hour each verge post became a clipped
    // warm bar that bloom smeared into a light-saber, glowing even inside the
    // cut's shadow (shots/imp-base + imp-posts, 1:1). No metalnessMap, no
    // metalness, modest roughness: a bright post that darkens with its light.
    std('plastic', 'metalPainted', small, {
      color: gain(1.55), roughness: 0.82, metalness: 0, metalnessMap: null,
    }, 1.6);
    std('tyre', 'tyre', small, { color: gain(1.1), roughness: 1 }, 0.7);
    // ── hedgerow ------------------------------------------------------------
    // A roadside hedge is never seen closer than ~8 m and never as individual
    // leaves, so it is a foliage *mass*: the grass surface read at a 0.5 m tile
    // gives it the right high-frequency break-up, and per-frame vertex colour
    // does the species/season variation. Solid (no alpha) on purpose — an alpha
    // hedge costs a discard on 19 km of geometry and reads no better at 20 m.
    std('hedge', 'grass', big, { color: gain(1.0), roughness: 0.97 }, 0.5);

    // ── galvanised steel ------------------------------------------------------
    // Own maps rather than `metalPainted`: barriers, posts, columns and sign
    // legs are bare zinc, not paint, and they are the props the player is
    // closest to for the largest fraction of the lap.
    {
      // 256² over a 1.2 m tile is 4.7 mm/texel — well past what a barrier seen
      // from 2 m resolves, and the worley/fbm stack is not cheap at boot.
      const gm = buildGalvMaps(tier === 'low' ? 128 : tier === 'ultra' ? 512 : 256, textures.anisotropy);
      this.disposables.push(gm.map, gm.normalMap, gm.ormMap);
      const mat = new THREE.MeshStandardMaterial({
        map: gm.map, normalMap: gm.normalMap,
        roughnessMap: gm.ormMap, metalnessMap: gm.ormMap,
        roughness: 1, metalness: 1,
        normalScale: new THREE.Vector2(0.85, 0.85),
        vertexColors: true, envMapIntensity: 1.05,
      });
      this.map.set('galv', { mat, uvScale: 1 / 1.2, cast: true, receive: true });
      this.disposables.push(mat);
    }

    // ── cantilever direction boards -------------------------------------------
    {
      const tex = buildDirectionBoards(tier === 'low' ? 512 : tier === 'medium' ? 1024 : 2048);
      this.disposables.push(tex);
      const mat = new THREE.MeshStandardMaterial({
        map: tex, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0,
        roughness: 0.42, metalness: 0, vertexColors: true, side: THREE.FrontSide,
      });
      this.hookRetro(mat, 4.0, 'board');
      this.map.set('board', { mat, uvScale: 1, cast: true, receive: true });
      this.disposables.push(mat);
    }

    // Road decals (grid boxes, timing stripe): paint on tarmac.
    const decal = new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.62, metalness: 0,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    });
    this.map.set('decal', { mat: decal, uvScale: 1, cast: false, receive: true });
    this.disposables.push(decal);

    // ── signs: retroreflective ------------------------------------------------
    this.signAtlas = buildSignAtlas(tier === 'low' ? 512 : tier === 'medium' ? 1024 : 2048);
    this.disposables.push(this.signAtlas);
    const sign = new THREE.MeshStandardMaterial({
      map: this.signAtlas,
      emissive: 0xffffff,
      emissiveMap: this.signAtlas,
      emissiveIntensity: 0,
      alphaTest: 0.5,
      roughness: 0.45,
      metalness: 0,
      vertexColors: true,
      side: THREE.FrontSide,
    });
    this.hookRetro(sign, 5.0, 'sign');
    this.map.set('sign', { mat: sign, uvScale: 1, cast: true, receive: true });
    this.disposables.push(sign);

    // ── glass -----------------------------------------------------------------
    // The pass-02 critic read every window as a "matte black hole": 0x0b1016
    // under a reveal shadow returns nothing even where the sky should flare at
    // grazing angles. Lifted to a cool blue-grey with a stronger environment
    // response — the PMREM sky is what a real pane mirrors — and a tighter
    // roughness so the fresnel edge actually resolves.
    const glass = new THREE.MeshStandardMaterial({
      color: 0x2b3742, roughness: 0.05, metalness: 0.0, vertexColors: true,
      envMapIntensity: 2.4,
    });
    this.map.set('glass', { mat: glass, uvScale: 1, cast: false, receive: false });
    this.disposables.push(glass);

    const lit = new THREE.MeshStandardMaterial({
      color: 0x2a2418, emissive: 0xffc271, emissiveIntensity: 0.05,
      roughness: 0.35, metalness: 0, vertexColors: true,
    });
    this.map.set('lit', { mat: lit, uvScale: 1, cast: false, receive: false });
    this.disposables.push(lit);

    // ── banner / flag / fence mesh -------------------------------------------
    const bannerTex = buildBannerTexture(tier === 'low' ? 1024 : 2048);
    this.disposables.push(bannerTex);
    const banner = new THREE.MeshStandardMaterial({
      map: bannerTex, emissive: 0xffffff, emissiveMap: bannerTex, emissiveIntensity: 0,
      roughness: 0.7, metalness: 0, vertexColors: true, side: THREE.DoubleSide,
    });
    this.hookRetro(banner, 1.4, 'banner');
    this.map.set('banner', { mat: banner, uvScale: 1, cast: false, receive: false });
    this.disposables.push(banner);

    const meshTex = buildMeshTexture(256);
    this.disposables.push(meshTex);
    const fenceMesh = new THREE.MeshStandardMaterial({
      map: meshTex, alphaTest: 0.42, roughness: 0.6, metalness: 0.7,
      vertexColors: true, side: THREE.DoubleSide,
    });
    this.map.set('fenceMesh', { mat: fenceMesh, uvScale: 1, cast: false, receive: false });
    this.disposables.push(fenceMesh);

    const flagTex = buildFlagTexture(128);
    this.disposables.push(flagTex);
    const flag = new THREE.MeshStandardMaterial({
      map: flagTex, roughness: 0.85, metalness: 0, vertexColors: true, side: THREE.DoubleSide,
    });
    this.map.set('flag', { mat: flag, uvScale: 1, cast: false, receive: false });
    this.disposables.push(flag);

    // ── emissive lamp heads ---------------------------------------------------
    const emissive = new THREE.MeshStandardMaterial({
      color: 0x1a1a1a, emissive: 0xffd9a6, emissiveIntensity: 0.2,
      roughness: 0.3, metalness: 0, vertexColors: true,
    });
    this.map.set('emissive', { mat: emissive, uvScale: 1, cast: false, receive: false });
    this.disposables.push(emissive);

    // ── floodlight projector lenses ------------------------------------------
    //
    // A SEPARATE material from `emissive`, for one reason: colour temperature.
    // The street-lamp head is 0xffd9a6, a warm high-pressure sodium/LED amber,
    // and a circuit's floodlighting is metal-halide daylight — around 5600 K,
    // which is what makes a night race look like daytime television rather than
    // like a car park. Sharing the entry would have meant one hue for both and
    // one `emissiveIntensity` for a 70 W lamp and a 2 kW projector.
    //
    // The intensity is driven hard at night (see `update`) because these are
    // seen from across the circuit: at 400 m a projector is a couple of pixels,
    // and the only way it survives is by being bright enough for the bloom pass
    // to find it. That is also what draws the far side of the lap in a night
    // frame, which no other emitter in this world does.
    const floodLens = new THREE.MeshStandardMaterial({
      color: 0x0e1014, emissive: 0xeaf1ff, emissiveIntensity: 0.2,
      roughness: 0.28, metalness: 0, vertexColors: true,
    });
    this.map.set('floodLens', { mat: floodLens, uvScale: 1, cast: false, receive: false });
    this.disposables.push(floodLens);

    // ══════════════════════════════════════════════════════════════════════
    //  THE VENUE MATERIALS. Three, and no more.
    // ══════════════════════════════════════════════════════════════════════
    // Every one of these is a program pair once its LOD-fading twin is built,
    // so the whole track-furniture layer costs six programs against a 100-
    // program baseline. Anything the venue needs that one of the twenty
    // materials above can express, it reuses.

    // ── advertising hoardings, distance boards, team fascias ────────────────
    // One atlas, one FrontSide standard material, `decal`-free. The retro hook
    // is deliberately weak (2.2 against a sign's 5.0): a hoarding is printed
    // vinyl, not retroreflective sheeting, and at a floodlit venue there are
    // 3 000 of them in frame — a strong flare turns the whole barrier line
    // into a white bar. (That failure has already been paid for once: see the
    // FLOODLIT VENUE note in `update`.)
    {
      const tex = buildVenueAtlas(tier === 'low' ? 1024 : 2048);
      this.disposables.push(tex);
      const mat = new THREE.MeshStandardMaterial({
        map: tex, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0,
        roughness: 0.52, metalness: 0, vertexColors: true, side: THREE.FrontSide,
      });
      this.hookRetro(mat, 2.2, 'hoarding');
      this.map.set('hoarding', { mat, uvScale: 1, cast: true, receive: true });
      this.disposables.push(mat);
    }

    // ── the crowd sheet on the seating rake ────────────────────────────────
    // Not emissive, not alpha-tested, no shadow: it IS the seating deck's
    // albedo. `receive` stays on so the stand's own canopy darkens it, which
    // is most of what makes a covered stand read as covered.
    {
      const tex = buildCrowdTexture(tier === 'low' ? 256 : 512);
      this.disposables.push(tex);
      const mat = new THREE.MeshStandardMaterial({
        map: tex, roughness: 0.94, metalness: 0, vertexColors: true, side: THREE.FrontSide,
      });
      this.map.set('crowdTex', { mat, uvScale: 1, cast: false, receive: true });
      this.disposables.push(mat);
    }

    // ── debris fencing ─────────────────────────────────────────────────────
    // Separate from `fenceMesh`, which is the road-course catch fence over a
    // drop and must keep its own look. This one carries the tension bands and
    // the canted top panel, and it is the single biggest fill risk in the
    // file: alpha-tested, double-sided, 5 m tall and 6.5 km long. It is held
    // by DISTANCE, in `Props.buildVenueBarriers` — see the cutoff there.
    {
      const tex = buildCatchMeshTexture(tier === 'low' ? 128 : 256);
      this.disposables.push(tex);
      // FrontSide, not DoubleSide, and that is worth 3.4 ms of the frame.
      //
      // The camera is always inside the enclosure, so the only face of a catch
      // fence it can ever see is the one looking at the track. DoubleSide
      // shades the away-facing half of 13 km of alpha-tested fence for nothing
      // — an alpha-test fragment that discards still runs the whole fragment
      // shader. This is only safe because `Props.venueQuad` winds every venue
      // face toward the track; while the winding was inverted on `+r`,
      // DoubleSide was the only reason that side's fence appeared at all.
      // Matte galvanised wire, NOT polished metal: metalness 0.65 turned every
      // surviving mip texel into a per-pixel sun glint and the whole fence
      // read as silver speckle across frames 03/09/12. A 3 mm wire at 40 m+ is
      // visually a dull grey scrim.
      const mat = new THREE.MeshStandardMaterial({
        map: tex, alphaTest: 0.42, roughness: 0.85, metalness: 0.15,
        vertexColors: true, side: THREE.FrontSide,
      });
      // Distance-thin the WEAVE. Minified, the woven-wire texels mip to a
      // fractional alpha (~0.36 across the weave, 1.0 on the tension bands);
      // scaling alpha down over 45→110 m pushes the weave below the alpha
      // test while the bands and posts — which are what actually carry a
      // catch fence's silhouette at distance — survive to the 130 m cutoff.
      // No new uniforms, so it composes with the merger's fade patches.
      mat.onBeforeCompile = (sh) => {
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying float vMeshZ;')
          .replace('#include <project_vertex>',
            '#include <project_vertex>\nvMeshZ = -mvPosition.z;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying float vMeshZ;')
          .replace('#include <color_fragment>',
            `#include <color_fragment>
             diffuseColor.a *= mix( 1.0, 0.55, smoothstep( 45.0, 110.0, vMeshZ ) );`);
      };
      mat.customProgramCacheKey = () => 'props-catchmesh-thin';
      this.map.set('catchMesh', { mat, uvScale: 1, cast: false, receive: false });
      this.disposables.push(mat);
    }
  }

  /**
   * Retroreflective boost. Real sheeting returns light almost exactly back along
   * the incident ray, so from the driver's seat (headlights ≈ eye) brightness
   * peaks when the sign normal faces the camera. `N·V` raised to a power is a
   * near-free stand-in and it *only* lights the plate the player is looking at,
   * which is precisely the behaviour that sells a night drive.
   */
  private hookRetro(mat: THREE.MeshStandardMaterial, power: number, key: string) {
    const uRetro = this.uRetro;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uRetro = uRetro;
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uRetro;')
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
           float _nv = max( dot( normal, normalize( vViewPosition ) ), 0.0 );
           totalEmissiveRadiance *= 1.0 + uRetro * pow( _nv, ${power.toFixed(1)} );`,
        );
    };
    mat.customProgramCacheKey = () => `props-retro-${key}`;
  }

  entry(k: MatKey): MatEntry {
    const e = this.map.get(k);
    if (!e) throw new Error(`Props: missing material ${k}`);
    return e;
  }

  /**
   * A LOD-fading twin of `src`. Memoised on (source, mode, band): the band is a
   * property of the prop KIND, not of the bucket, so the whole world builds 33
   * of these — and, because the band is a uniform, they resolve to 5 distinct
   * program cache keys between them.
   *
   * `Material.copy()` does not carry `onBeforeCompile`/`customProgramCacheKey`,
   * so both are composed by hand — otherwise a faded sign would silently lose
   * its retroreflective hook.
   */
  fade(src: THREE.Material, mode: FadeMode, d0: number, d1: number): THREE.Material {
    const key = `${src.uuid}|${mode}|${d0.toFixed(1)}|${d1.toFixed(1)}`;
    let m = this.fades.get(key);
    if (m) return m;
    const baseCompile = src.onBeforeCompile;
    const baseKey = src.customProgramCacheKey ? src.customProgramCacheKey() : '';
    m = src.clone();
    const uCam = this.uCam;
    const band = new THREE.Vector2(d0, d1);
    m.onBeforeCompile = (sh, renderer) => {
      baseCompile.call(src, sh, renderer);
      sh.uniforms.uPropCam = uCam;
      sh.uniforms.uPropFade = { value: band };
      if (mode === 'shrink') fadeShrinkPatch(sh);
      else fadeDitherPatch(sh);
    };
    m.customProgramCacheKey = () => `${baseKey}|pf-${mode}`;
    // Opt in to aerial perspective + CSM here, with our own hooks already
    // installed — Environment chains on top of whatever it finds. Its per-frame
    // sweep would otherwise only reach a dithering twin the frame AFTER the swap
    // bound it, i.e. one frame of unfogged, unshadowed hedge plus a dead program.
    this.register?.(m);
    this.fades.set(key, m);
    this.disposables.push(m);
    return m;
  }

  /**
   * The matching depth material, so the prop's SHADOW fades on the same curve
   * rather than blinking off while the prop is still drawn. three copies
   * `map`/`alphaTest`/`side` onto a `customDepthMaterial` before every shadow
   * draw, which is why these are memoised per source material — sharing one
   * across sources would thrash those and, with them, the program.
   */
  fadeDepth(src: THREE.Material, mode: FadeMode, d0: number, d1: number): THREE.Material {
    const key = `depth|${src.uuid}|${mode}|${d0.toFixed(1)}|${d1.toFixed(1)}`;
    let m = this.fades.get(key);
    if (m) return m;
    const d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    const uCam = this.uCam;
    const band = new THREE.Vector2(d0, d1);
    d.onBeforeCompile = (sh) => {
      sh.uniforms.uPropCam = uCam;
      sh.uniforms.uPropFade = { value: band };
      if (mode === 'shrink') fadeShrinkPatch(sh);
      else fadeDitherPatch(sh);
    };
    d.customProgramCacheKey = () => `props-depth|pf-${mode}`;
    this.fades.set(key, d);
    this.disposables.push(d);
    return d;
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
    this.fades.clear();
  }
}

type QualityTier = 'low' | 'medium' | 'high' | 'ultra';

// ───────────────────────────────────────────────────────── batching

interface BuildOpts {
  forceCast?: boolean;
  forceReceive?: boolean;
  tag?: string;
  /**
   * Spatial chunk edge in metres. 0 (the default) emits one mesh per material,
   * which is only correct for batches that are already spatially local. See
   * `RawBuilder.geometryChunks` for why the global batches are chunked.
   */
  chunk?: number;
  /** Triangles below which a chunk is folded into its neighbour. */
  chunkMin?: number;
  /** Register chunks here so `update()` can distance-gate their shadow casting. */
  lod?: LodEntry[];
  /** Metres beyond which a chunk of this material stops casting. */
  shadowCutoff?: (k: MatKey) => number;
  /**
   * ── METRES BEYOND WHICH A CHUNK OF THIS MATERIAL IS NOT DRAWN AT ALL ──────
   *
   * MERGED GEOMETRY HAD NO DRAW CUTOFF OF ANY KIND BEFORE THIS. `build` pushed
   * a `LodEntry` only when the material CAST and a `shadowCutoff` was supplied,
   * and it pushed it with `cutoff: Infinity` — so a merged batch was drawn at
   * every distance forever, and a batch whose material does not cast (a mesh
   * fence, a hoarding) got no entry at all and could not be culled even in
   * principle.
   *
   * That is survivable for masonry. It is not survivable for 6.5 km of
   * alpha-tested, double-sided, 5 m tall debris fence: an alpha-test fragment
   * that discards still runs the whole fragment shader, and at 130 m a 50 mm
   * wire subtends 0.09 px at 1080p/58°, so every fragment past that is cost
   * with no image attached to it.
   *
   * The entry now dissolves over the last `drawBand` metres before the cutoff
   * (the same dither twin the roadside boundary uses) and `update()` hides it
   * after, so nothing pops. Materials with no entry here keep the old
   * behaviour exactly.
   */
  drawCutoff?: (k: MatKey) => number;
}

/** One RawBuilder per material; baked into meshes per material (and per chunk). */
class Merger {
  private builders = new Map<MatKey, RawBuilder>();
  constructor(private mats: PropMaterials) {}
  get(k: MatKey): RawBuilder {
    let b = this.builders.get(k);
    if (!b) { b = new RawBuilder(this.mats.entry(k).uvScale); this.builders.set(k, b); }
    return b;
  }
  /**
   * `forceCast`/`forceReceive` exist for the far-field batch: nothing beyond
   * `shadowDistance` (320 m at high) can contribute to a cascade, and leaving a
   * hundred thousand horizon triangles marked `castShadow` means re-rasterising
   * them into every cascade for exactly zero pixels.
   */
  build(parent: THREE.Object3D, geos: THREE.BufferGeometry[], opts: BuildOpts = {}) {
    const tag = opts.tag ?? '';
    for (const [k, b] of this.builders) {
      if (b.empty) continue;
      const e = this.mats.entry(k);
      const name = `props.${tag}${k}`;
      const cast = opts.forceCast ?? e.cast;
      const receive = opts.forceReceive ?? e.receive;
      const parts = opts.chunk
        ? b.geometryChunks(name, opts.chunk, opts.chunkMin)
        : [b.geometry(name)];
      const shadowCutoff = cast && opts.shadowCutoff ? opts.shadowCutoff(k) : Infinity;
      const drawCutoff = opts.drawCutoff ? opts.drawCutoff(k) : Infinity;
      for (let p = 0; p < parts.length; p++) {
        const g = parts[p];
        geos.push(g);
        const mesh = new THREE.Mesh(g, e.mat);
        mesh.castShadow = cast;
        mesh.receiveShadow = receive;
        mesh.matrixAutoUpdate = false;
        mesh.name = parts.length > 1 ? `${name}#${p}` : name;
        if (k === 'decal') mesh.renderOrder = 1;
        parent.add(mesh);
        if (opts.lod && (shadowCutoff < 1e5 || drawCutoff < 1e5) && g.boundingSphere) {
          const c = g.boundingSphere.center;
          // A merged chunk has no per-prop origin to shrink about, so its shadow
          // dissolves instead. Nothing changes in the camera pass — only the
          // depth material, which is where the caster cutoff lives.
          if (shadowCutoff <= this.mats.shadowDistance) {
            const sd1 = shadowCutoff * FADE_END;
            mesh.customDepthMaterial = this.mats.fadeDepth(
              e.mat, 'dither', sd1 - shadowBand(shadowCutoff), sd1,
            );
          }
          // The draw cutoff dissolves in the CAMERA pass, so it needs the
          // dithering twin bound while the chunk is inside the band. Same
          // mechanism the roadside boundary uses; `update()` drives the swap
          // and only binds the discarding material when it can be seen.
          let swap: { m: THREE.Mesh; plain: THREE.Material; fade: THREE.Material }[] | null = null;
          let fadeStart = Infinity;
          if (drawCutoff < 1e5) {
            const d1 = drawCutoff * FADE_END;
            fadeStart = d1 - drawBand(drawCutoff);
            swap = [{ m: mesh, plain: e.mat, fade: this.mats.fade(e.mat, 'dither', fadeStart, d1) }];
          }
          opts.lod.push({
            mesh, casters: [mesh], cx: c.x, cy: c.y, cz: c.z, radius: g.boundingSphere.radius,
            cutoff: drawCutoff < 1e5 ? drawCutoff : Infinity, shadowCutoff, cast,
            swap, fadeStart, swapped: false,
          });
        }
      }
    }
    this.builders.clear();
  }
}

interface LodEntry {
  mesh: THREE.Object3D;
  /**
   * The drawables whose `castShadow` this entry owns.
   *
   * NOT the same as `mesh`. `castShadow` is read per DRAWABLE by three's shadow
   * map and is not inherited down a `Group`, so an entry whose `mesh` is a group
   * (the roadside boundary chunks) must flag its children — setting it on the
   * group was a silent no-op and left 19 km of hedge, wall and fence casting
   * into every cascade for the whole lap.
   */
  casters: THREE.Mesh[];
  cx: number; cy: number; cz: number;
  radius: number;
  /** Metres beyond which the entry is hidden outright. `Infinity` = never. */
  cutoff: number;
  /**
   * Metres beyond which the entry stops casting. Every caster is re-rasterised
   * into every cascade that renders this frame, so switching a distant caster
   * off is the cheapest triangle in the file. `Infinity` = always casts.
   */
  shadowCutoff: number;
  /** Authored cast flag; an entry that never casts is never re-enabled. */
  cast: boolean;
  /**
   * Merged chunks only: the plain/dithering material pair per child mesh. The
   * dithering twin costs early-Z, so it is only bound while some part of the
   * chunk is actually inside the fade band. `null` where the fade is baked into
   * the material permanently (instanced clusters, which shrink rather than
   * discard and therefore cost nothing to leave on).
   */
  swap: { m: THREE.Mesh; plain: THREE.Material; fade: THREE.Material }[] | null;
  /** Metres at which the shader fade starts — where `swap` must be bound by. */
  fadeStart: number;
  swapped: boolean;
}

interface KindDef {
  geo: THREE.BufferGeometry;
  mat: THREE.Material;
  cutoff: number;
  cast: boolean;
  /**
   * Metres beyond which a bucket of this kind stops casting, independently of
   * whether it is still drawn. A 120 mm galvanised post is under a shadow-map
   * texel in cascade 2 (162 mm) and far under one in cascade 3 (501 mm), so
   * casting it at 400 m buys nothing and costs a full re-rasterisation of the
   * bucket per cascade.
   */
  shadowCutoff?: number;
  colored: boolean;
  bucketed: boolean;
  /**
   * World-bucket edge in metres. Small props that only exist near the camera
   * want tight buckets (culling); props strung along the whole 9.6 km lap in
   * their thousands want coarse ones, or the draw-call count explodes.
   */
  cell?: number;
  onBuild?: (m: THREE.InstancedMesh) => void;
}

/**
 * Clustered instancer. Instances land in 200 m world buckets so each
 * InstancedMesh gets a tight bounding sphere (real frustum culling) and a
 * distance cutoff can drop whole clusters of small props.
 */
class Instancer {
  private kinds = new Map<string, KindDef>();
  private pending = new Map<string, { kind: string; m: THREE.Matrix4[]; c: THREE.Color[] }>();
  private static readonly CELL = 200;

  define(name: string, def: KindDef) { this.kinds.set(name, def); }

  push(name: string, m: THREE.Matrix4, col?: THREE.Color) {
    const def = this.kinds.get(name);
    if (!def) throw new Error(`Props: undefined instance kind ${name}`);
    let key = name;
    if (def.bucketed) {
      const cell = def.cell ?? Instancer.CELL;
      const bx = Math.floor(m.elements[12] / cell);
      const bz = Math.floor(m.elements[14] / cell);
      key = `${name}|${bx}|${bz}`;
    }
    let list = this.pending.get(key);
    if (!list) { list = { kind: name, m: [], c: [] }; this.pending.set(key, list); }
    list.m.push(m.clone());
    list.c.push((col ?? _c1.setRGB(1, 1, 1)).clone());
  }

  build(parent: THREE.Object3D, lod: LodEntry[], geos: THREE.BufferGeometry[], mats: PropMaterials) {
    for (const [key, list] of this.pending) {
      const def = this.kinds.get(list.kind)!;
      const n = list.m.length;
      if (n === 0) continue;
      const mesh = new THREE.InstancedMesh(def.geo, def.mat, n);
      mesh.castShadow = def.cast;
      mesh.receiveShadow = false;
      mesh.frustumCulled = true;
      mesh.matrixAutoUpdate = false;
      mesh.name = `props.i.${key}`;
      if (def.colored) {
        mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
      }
      let cx = 0, cy = 0, cz = 0;
      for (let i = 0; i < n; i++) {
        mesh.setMatrixAt(i, list.m[i]);
        if (def.colored) mesh.setColorAt(i, list.c[i]);
        cx += list.m[i].elements[12]; cy += list.m[i].elements[13]; cz += list.m[i].elements[14];
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      cx /= n; cy /= n; cz /= n;
      let radius = 0;
      for (let i = 0; i < n; i++) {
        const e = list.m[i].elements;
        radius = Math.max(radius, Math.hypot(e[12] - cx, e[13] - cy, e[14] - cz));
      }
      const gr = def.geo.boundingSphere ? def.geo.boundingSphere.radius : 2;
      radius += gr * 1.5;
      mesh.computeBoundingSphere();
      def.onBuild?.(mesh);
      parent.add(mesh);
      const sc = def.cast ? (def.shadowCutoff ?? Infinity) : Infinity;
      const cutoff = def.cutoff < 1e5 ? def.cutoff : Infinity;
      // ── the fade, baked in permanently ──────────────────────────────────
      // Scaling the instance toward its own origin needs no discard, so there
      // is no early-Z cost and no reason ever to swap it back out. The distance
      // driving it is the distance to THIS instance, not to the bucket: a
      // cluster thins from its far end instead of blinking out as a unit.
      if (cutoff < Infinity) {
        const d1 = cutoff * FADE_END;
        mesh.material = mats.fade(def.mat, 'shrink', d1 - drawBand(cutoff), d1);
      }
      if (sc <= mats.shadowDistance) {
        const d1 = sc * FADE_END;
        mesh.customDepthMaterial = mats.fadeDepth(def.mat, 'shrink', d1 - shadowBand(sc), d1);
      }
      if (cutoff < Infinity || sc < 1e5) {
        lod.push({
          mesh, casters: [mesh], cx, cy, cz, radius,
          cutoff,
          shadowCutoff: sc, cast: def.cast,
          swap: null, fadeStart: Infinity, swapped: false,
        });
      }
    }
    this.pending.clear();
    for (const def of this.kinds.values()) geos.push(def.geo);
  }
}

// ───────────────────────────────────────────────────────── tier config

interface Cfg {
  buildings: number;
  crowd: number;
  cones: number;
  lampCones: boolean;
  catchFence: boolean;
  boundaries: number;
  bales: number;
  delineatorStep: number;
  smallCutoff: number;
  midCutoff: number;
  seatRows: number;
  viaductDetail: boolean;
  /** Marker-post spacing on open straights, metres (halved through corners). */
  guideStep: number;
  /** Telegraph poles along the corridor — the cheapest scale cue there is. */
  telegraph: boolean;
  /** Hand-placed landmark clusters at the ends of the big sightlines. */
  clusters: number;
  /**
   * Far-field set-pieces on ridge lines 550–1900 m out. These are what the
   * horizon is made of; nothing else in the world reaches that far.
   */
  farSites: number;
  /** Turbines in the ridge-line wind farm. */
  turbines: number;
  /** STREET venue only: facade blocks lining the lap. Zero-cost elsewhere. */
  streetBlocks: number;
  /** STREET venue only: moored superyachts (sailboats scale off this too). */
  yachts: number;
}

const CFG: Record<QualityTier, Cfg> = {
  low: {
    buildings: 22, crowd: 0, cones: 22, lampCones: false, catchFence: false,
    boundaries: 4, bales: 8, delineatorStep: 16, smallCutoff: 110, midCutoff: 260,
    seatRows: 5, viaductDetail: false,
    guideStep: 50, telegraph: true, clusters: 3, farSites: 5, turbines: 5,
    streetBlocks: 110, yachts: 8,
  },
  medium: {
    buildings: 38, crowd: 96, cones: 38, lampCones: false, catchFence: true,
    boundaries: 6, bales: 14, delineatorStep: 12, smallCutoff: 150, midCutoff: 340,
    seatRows: 6, viaductDetail: true,
    guideStep: 44, telegraph: true, clusters: 4, farSites: 8, turbines: 6,
    streetBlocks: 170, yachts: 14,
  },
  high: {
    buildings: 58, crowd: 210, cones: 58, lampCones: true, catchFence: true,
    boundaries: 9, bales: 22, delineatorStep: 8, smallCutoff: 200, midCutoff: 460,
    seatRows: 8, viaductDetail: true,
    guideStep: 38, telegraph: true, clusters: 5, farSites: 11, turbines: 8,
    streetBlocks: 250, yachts: 20,
  },
  ultra: {
    buildings: 74, crowd: 320, cones: 78, lampCones: true, catchFence: true,
    boundaries: 12, bales: 30, delineatorStep: 8, smallCutoff: 260, midCutoff: 560,
    seatRows: 9, viaductDetail: true,
    guideStep: 34, telegraph: true, clusters: 5, farSites: 13, turbines: 9,
    streetBlocks: 300, yachts: 26,
  },
};

// ───────────────────────────────────────────────────────── Props

const FRAME_STEP = 2.0;      // = guardrail post spacing, so posts land on frames
const RAIL_TOP = 0.80;       // m above the tarmac edge — W-beam standard is 0.73–0.81
const RAIL_HALF = 0.156;     // half of the 312 mm W-beam height
const RAIL_OFFSET = 1.15;    // lateral clearance from tarmac edge to rail face

/**
 * ── START-LINE KEEP-CLEAR VOLUME ────────────────────────────────────────────
 *
 * From the pass-05 user report: "at the start … I cannot see anything". The
 * first frame of the game is a standing chase camera on the grid, and nothing
 * this file builds may occupy the volume that camera sits in or look through.
 *
 * The volume is a corridor around the centreline, in road-local coordinates:
 *
 *     arc length   `KC_S0` … `KC_S1` metres relative to the start/finish line
 *     lateral      |lat| ≤ halfWidth + `KC_LAT`
 *     height       `KC_FLOOR` … `KC_TOP` metres above the road surface
 *
 * `KC_S0` is −45, not the −15 the volume was first specified at, and the reason
 * is measured: the grid is five rows at an 8 m pitch starting 8 m behind the
 * line, so the player's own box is ~24 m back and the standing chase camera is
 * another 6.5 m behind that. A volume that stopped 15 m behind the line would
 * not have contained the camera at all. −45 covers the whole grid plus the rig.
 *
 * There are exactly two exemptions, both deliberate and both frangible:
 * `KC_FLOOR` = 0.45 m lets road paint (~0.02 m) through, and the assertion skips
 * cone instances by name (a cone is 0.39 m of plastic, but it stands on a
 * shoulder that can be above the crown, so a height threshold alone was a knife
 * edge). Both are things a car is meant to drive over, neither can occlude a
 * camera at 1.5–3 m, and the cone funnel down the pit approach is the only prop
 * in the complex that has to sit within a metre of the tarmac edge to mean
 * anything. Nothing else gets a pass.
 *
 * `KC_MARGIN` is how far the *designed* setbacks clear the box by, so the
 * assertion is not sitting on a knife edge against a road half-width that the
 * road agent may re-author.
 *
 * `assertStartClear()` walks the real emitted vertices at the end of the build
 * and warns with numbers if anything is inside. Do not weaken it — put the prop
 * somewhere else.
 */
const KC_S0 = -45;
const KC_S1 = 12;
const KC_LAT = 4.0;
const KC_TOP = 5.0;
const KC_FLOOR = 0.45;
const KC_MARGIN = 0.30;
/**
 * Pit-wall setback: metres from the tarmac edge to the wall's TRACK FACE. The
 * geometry, the sponsor banner and the barrier collider all derive from this one
 * number, which is the only way the collider stays on the rail.
 */
const PIT_WALL_OFF = KC_LAT + KC_MARGIN;

/**
 * Armco W-beam cross-section, CCW in (x = outward/traffic side, y = up), metres.
 * Two corrugations either side of a recessed central rib — this silhouette is the
 * only reason a guardrail reads as a guardrail instead of a grey ribbon.
 */
const W_PROFILE = (() => {
  const front: number[] = [
    0.000, -RAIL_HALF,
    0.083, -0.116,
    0.083, -0.046,
    0.031, 0.000,
    0.083, 0.046,
    0.083, 0.116,
    0.000, RAIL_HALF,
  ];
  const back: number[] = [];
  for (let i = front.length / 2 - 1; i >= 0; i--) back.push(front[i * 2] - 0.004, front[i * 2 + 1]);
  return front.concat(back);
})();

/** Trapezoidal dry-stone wall section. */
const WALL_PROFILE = [-0.28, 0, 0.28, 0, 0.17, 1.0, -0.17, 1.0];
/**
 * Hedgerow section — a rounded, slightly flat-topped mass, CCW in (x = right,
 * y = up) like every other profile here. 1.85 m is the height a flailed field
 * hedge is actually kept at, which matters: it has to hide the bottom of a
 * distant fence run without hiding the horizon.
 */
const HEDGE_PROFILE = [
  -0.55, 0, 0.55, 0, 0.72, 0.60, 0.55, 1.50, 0.18, 1.85, -0.18, 1.85, -0.55, 1.50, -0.72, 0.60,
];
/** Pit-wall / bridge-parapet section with a coping overhang. */
const PARAPET_PROFILE = [-0.16, 0, 0.16, 0, 0.16, 0.82, 0.22, 0.86, 0.22, 0.98, -0.22, 0.98, -0.22, 0.86, -0.16, 0.82];

// ══════════════════════════════════════════════════════════════════════════
//  VENUE GEOMETRY CONSTANTS
// ══════════════════════════════════════════════════════════════════════════
/**
 * ONE BAY. Debris-fence posts, hoarding panels, Armco rows and barrier
 * colliders all step at this pitch, and that is not a coincidence — it is the
 * only way the four stay registered with each other over 6.5 km. A hoarding
 * that starts 1.3 m before its post reads as a bug from the cockpit.
 *
 * 4 m is also the real thing: FIA debris fencing runs 4 m bays and Armco is
 * spliced at 4.0 m (2.0 m post spacing, every other post at a splice).
 */
const V_BAY = 4.0;
/** Lateral clearance from the flat-bench edge to the barrier line, metres. */
const V_BARRIER_CLEAR = 0.9;
/** Barrier top above the ground at its own foot, metres. */
const V_BARRIER_H = 1.00;
/** Top of the debris fence above the ground at its foot, metres. */
const V_FENCE_TOP = 5.20;
/** Height at which the fence starts to cant back over the track. */
const V_FENCE_CANT_Y = 4.04;
/** Horizontal reach of the canted top panel, metres (1.2 m of post at 15°). */
const V_FENCE_CANT_X = 0.31;
/** Hoarding band: bottom, top, and how far inboard of the barrier line it sits. */
const V_HOARD_Y0 = 0.02, V_HOARD_Y1 = 1.02, V_HOARD_IN = 0.22;
/**
 * Collider chord, metres. NOT `V_BAY`.
 *
 * `queryBarriers` writes into a physics-owned scratch sized 64 and returns
 * early if it fills, and the barrier grid is 24 m. A continuous double-sided
 * barrier at a 4 m chord puts 6 segments per line into every cell, so an 8 m
 * query touching 4 cells could see 48 with both sides in range — a hairpin
 * would be on the edge of losing segments. At 6 m it is 4 per line per cell,
 * 32 worst case, and a 6 m chord is within 0.06 m of the arc on this world's
 * tightest (65 m) corner.
 */
const V_COLLIDER_CHORD = 6.0;
/**
 * ── THE DEBRIS-FENCE DRAW CUTOFF, AND WHY IT IS THE NUMBER IT IS ──────────
 *
 * The fence mesh is alpha-tested and double-sided. An alpha-test fragment that
 * discards still runs the entire fragment shader, and this is a 5.2 m tall,
 * 6.5 km long band that stands between the camera and most of the frame. It is
 * the single largest fill risk in this file.
 *
 * At 130 m a 50 mm wire subtends 0.09 px at 1080p / 58° hfov. There is no
 * image past that — only aliasing — so the mesh is cut there and the POSTS,
 * which are what actually carries the fence's silhouette at distance, run to
 * 180 m. Beyond that the barrier line and the hoardings carry it.
 */
const V_FENCE_MESH_CUT = 130;
const V_FENCE_POST_CUT = 180;
/** Hoardings: a 4 m board is ~9 px wide at 260 m, which is still a colour. */
const V_HOARD_CUT = 260;

/**
 * ── MEASURING THE BENCH EDGE ──────────────────────────────────────────────
 * Probe pitch and the slope that counts as "no longer flat".
 *
 * The test is a SLOPE and not a height because the bench carries a 2 % crossfall
 * — it has to drain — so a fixed height tolerance finds the edge 30 m early on a
 * 55 m apron. The batter beyond runs at 20–80 %. 9 % is an order of magnitude
 * clear of the crossfall and well under the shallowest batter.
 */
const V_ENV_STEP = 1.5;
const V_ENV_SLOPE = 0.09;
/** Widest bench this file will believe in, metres. Also the probe's stop. */
const V_ENV_MAX = 70;
/** The barrier is never closer to the tarmac edge than this, metres. */
const V_BARRIER_MIN = 4.0;
/** Concrete-wall height where the barrier is a wall, metres. */
const V_WALL_H = 1.15;
/** Barrier top-cap depth, metres — the visible thickness of the run. */
const V_BARRIER_T = 0.34;
/** Built radius, metres, at or below which the outside gets TecPro. */
const V_TECPRO_RADIUS = 260;
/** …and tyre stacks stacked against it. */
const V_TYRE_RADIUS = 150;
/** How many corners earn a full set of braking boards. */
const V_BOARD_CORNERS = 3;
/** Pit-lane width plus the wall, from the tarmac edge to the garage frontage. */
const V_PIT_LANE_OUT = 13.0;

interface Corner {
  /** peak arc-length */
  s: number;
  s0: number;
  s1: number;
  /** signed peak curvature */
  k: number;
  radius: number;
  /** side the outside of the corner is on: −1 left, +1 right */
  outside: -1 | 1;
  /** entry speed estimate m/s, for ranking */
  entrySpeed: number;
}

export class Props {
  readonly object = new THREE.Group();

  private cfg: Cfg;
  private rng = new RNG(0x51ce7);
  private mats: PropMaterials;
  private nearMerger: Merger;
  private farMerger: Merger;
  /**
   * Reused for the roadside boundary, which is emitted in ~400 m chunks so each
   * chunk gets its own bounding sphere, its own LOD cutoff and, crucially, only
   * enters the shadow cascades when it is actually near the camera. 19 km of
   * boundary in one merged mesh would be re-rasterised into every cascade.
   */
  private chunkMerger: Merger;
  /**
   * The venue layer's own batch. Separate from `nearMerger` for one reason:
   * it is the only batch that needs a per-material DRAW cutoff (the debris
   * fence at 130 m, the hoardings at 260 m), and a cutoff is a property of the
   * whole `build` call. Chunked tighter than the near batch too — 220 m rather
   * than 300 — because everything in it is a thin ribbon along the lap, so a
   * chunk's bounding sphere is almost exactly half its length and the culling
   * is unusually effective.
   */
  private venueMerger: Merger;
  /**
   * Everything emitted while this is true lands in the far-field batch: its own
   * bounding sphere (so it frustum-culls as a unit) and no shadow casting.
   */
  private far = false;
  private get merger(): Merger { return this.far ? this.farMerger : this.nearMerger; }
  private inst = new Instancer();

  private frames: Frame[] = [];
  private len = 0;
  private corners: Corner[] = [];
  private railMask!: Uint8Array;

  // ── the venue layer ───────────────────────────────────────────────────────
  /** `circuit` or `road`. See the VENUE block at the top of this file. */
  private venue: VenueStyle = 'road';
  private get isCircuit() { return this.venue === 'circuit'; }
  private get isStreet() { return this.venue === 'street'; }

  // ── street-venue state (all inert off the street branch) ─────────────────
  /** Tarmac edge → barrier face, metres. From `VenueProfile.barrierOffset`. */
  private streetOff = 1.6;
  /** Tunnel spans, from `road.coveredRanges()` (contract seam 2). Built s. */
  private covered: { s0: number; s1: number }[] = [];
  /** Per-frame: −1/+1 = that side fronts harbour water, 0 = it does not. */
  private harbourSide: Int8Array | null = null;
  /** Per-frame lateral (m from centreline) of the quay edge on that side. */
  private harbourEdge: Float32Array | null = null;
  private harbourWater: ((x: number, z: number) => boolean) | null = null;
  private seaY = -1e9;
  /** Arc length of the elevation crest — the Casino plateau. */
  private casinoS = 0;
  /** The hairpin + the chicane pair: where the tyre stacks go. */
  private stackCorners: Corner[] = [];
  /** Moored craft whose heave `update()` drives. Empty off the harbour. */
  private bobbers: {
    mesh: THREE.InstancedMesh; n: number;
    baseY: Float32Array; phase: Float32Array; amp: number; w: number;
  }[] = [];
  /**
   * ── THE ENVELOPE, MEASURED ───────────────────────────────────────────────
   * Half-width of DEAD-FLAT graded ground either side of the centreline, in
   * metres from the centreline, per frame. `envL` is the `−r` side.
   *
   * IT IS MEASURED, NOT ASKED FOR, and that is the whole robustness argument
   * for this file. Where the flat bench ends is exactly where the furniture
   * has to stand, and the terrain already knows: walking outward until the
   * ground leaves the verge datum finds it in ~30 probes per station. If the
   * road agent grades a 55 m run-off, the measurement finds 55 m and every
   * barrier, fence post and hoarding moves out to it with no coupling, no
   * shared constant and no ordering requirement between two agents' work. If
   * it grades nothing, the measurement finds the 9.3 m bench that is there
   * today and the venue is built tight against it — which is a street circuit
   * rather than Barcelona, but it is unmistakably still a circuit.
   *
   * A published `road.envelopeAt(s, side)` is preferred when it exists, purely
   * because it is cheaper and authoritative; the probe is the fallback and the
   * proof.
   */
  private envL!: Float32Array;
  private envR!: Float32Array;
  /**
   * THE BARRIER LINE, resolved once. World x / z / foot-Y per frame per side
   * (side index 0 = `−r`, 1 = `+r`).
   *
   * Every venue emitter reads this table and nothing recomputes it: the Armco
   * sweep, the debris-fence posts, the fence mesh, the hoarding panels, the
   * distance boards and the physics colliders are all the same line by
   * construction. A collider that no longer lines up with a rail is worse than
   * no collider, because the car bounces off nothing.
   */
  private vbx!: Float32Array;
  private vbz!: Float32Array;
  private vby!: Float32Array;
  /** Barrier type per frame per side: 0 none, 1 Armco, 2 wall, 3 TecPro. */
  private vtL!: Uint8Array;
  private vtR!: Uint8Array;
  /** Footprints already taken by architecture, shared by every placer. */
  private claimed: { x: number; z: number; r: number }[] = [];

  // ── barrier colliders published to physics. See the header block. ──────────
  /**
   * Every solid barrier in the world, as horizontal segments. Built once in the
   * constructor and never mutated afterwards; query it with `queryBarriers`.
   */
  readonly barriers: BarrierSegment[] = [];
  /** CSR uniform grid over `barriers`, cell = `BARRIER_CELL` metres. */
  private bCell = 24;
  private bN = 0;
  private bOriginX = 0;
  private bOriginZ = 0;
  private bStart = new Int32Array(1);
  private bIdx = new Int32Array(0);
  /** Per-segment visit stamp, so a multi-cell query never returns a duplicate. */
  private bStamp = new Int32Array(0);
  private bQuery = 0;

  /**
   * THE FLOODLIGHT RIGS, published for `Environment`.
   *
   * Empty on every circuit whose `conditions.floodlit` is false, which is three
   * of the four. Built ONCE in the constructor and never mutated afterwards —
   * `Environment` bakes it into an irradiance map on the first rendered frame
   * and then never reads it again, so a later push would be silently ignored.
   */
  readonly floodlights: FloodMast[] = [];

  // ── placement guard scratch (boot only) ───────────────────────────────────
  private fpBuf = new Float64Array(64);
  private fpResult = { min: 0, max: 0, median: 0, fall: 0, count: 0 };
  /** How many props had to be pushed off the carriageway by `clearOfTarmac`. */
  private clearFixes = 0;

  /** Uniform-grid index over the frame table — `distToRoad2` is called ~50k×. */
  private gridN = 0;
  private gridCell = 64;
  private gridOrigin = 0;
  private gridStart = new Int32Array(1);
  private gridIdx = new Int32Array(0);
  /** Frame index of the last `distToRoad2` hit, or −1. Boot-time only. */
  private nearIdx = -1;

  /**
   * ── the verge datum, and why it is measured rather than assumed ───────────
   *
   * `RoadSample.position.y` is the *centreline crown*. The ground the road
   * agent actually grades the verge to is well below it: crown fall, the
   * asphalt edge lip, the shoulder cross-fall, the verge cross-fall and, on a
   * superelevated corner, the whole banking arm. Measured against this build
   * that is −0.65 m on a dead straight and −1.85 m on a 7° banked corner.
   *
   * Every placer in this file used to gate on `f.p.y ± 1` and clamp ground
   * heights with `Math.max(terrain, f.p.y − 1.2)`. The consequence is visible
   * in pass 03: on a straight the marker posts squeaked through with 0.30 m of
   * margin, and on *every banked section of the lap they were silently
   * rejected* — shot 07 covers ~600 m of both verges and contains not one
   * marker post, shot 10 contains exactly one over ~200 m at a 34 m spacing.
   * Signs that did pass were lifted to the clamp and stood off the ground.
   *
   * So: measure it. `vergeDrop` is the median of (terrain − road Y) at
   * `vergeLat` metres outboard of the tarmac edge, over the whole lap, and
   * `vergeLat` is the furthest probe that is still on the flat graded bench
   * (judged by interquartile spread). Being a median it cannot be wrong by
   * construction, and it re-derives itself if the road or terrain agent
   * changes a single constant.
   */
  private vergeDrop = -0.6;
  private vergeLat = 3.0;

  /** Spinning far-field turbine rotors (one InstancedMesh, one uniform). */
  private rotorMats: THREE.Material[] = [];
  /** One shared line material for every boundary-chunk wire run. */
  private vergeWireMat: THREE.Material | null = null;

  /** Static geometry we own and must dispose. */
  private geos: THREE.BufferGeometry[] = [];
  private lod: LodEntry[] = [];

  /** Animated bits. */
  private rotor: THREE.Object3D | null = null;
  private flagMats: THREE.Material[] = [];
  private crowdMesh: THREE.InstancedMesh | null = null;
  private poolMat: THREE.MeshBasicMaterial | null = null;
  private coneMat: THREE.MeshBasicMaterial | null = null;
  private lastNight = -1;
  private lastDusk = -1;
  private animCentre = new THREE.Vector3();
  private lightSection = { s0: 0, s1: 0 };

  constructor(private ctx: GameContext) {
    this.cfg = CFG[ctx.quality.tier];
    // `registerMaterial` is not on the frozen `IEnvironment`, so it is reached
    // structurally and degraded away if a build ever ships without it.
    const envReg = ctx.env as unknown as { registerMaterial?: (m: THREE.Material) => void };
    this.mats = new PropMaterials(
      ctx.quality.tier,
      envReg && typeof envReg.registerMaterial === 'function'
        ? (m) => envReg.registerMaterial!(m)
        : undefined,
    );
    this.mats.shadowDistance = Math.max(80, ctx.quality.shadowDistance);
    // main.ts warms the shader cache with a render before the first update();
    // seed the fade uniform now so that frame does not see the world at
    // distance |worldPos| from the origin and dissolve every faded prop in it.
    this.mats.uCam.value.copy(ctx.camera.position);
    this.nearMerger = new Merger(this.mats);
    this.farMerger = new Merger(this.mats);
    this.chunkMerger = new Merger(this.mats);
    this.venueMerger = new Merger(this.mats);
    this.object.name = 'props';
    this.venue = detectVenueStyle();

    // WAVE 6, street venue only — EMISSIVE/AMBIENT DISCIPLINE ON SIGNAGE.
    // The pass-04 critics read the ORIEL hoardings and the barrier banners as
    // "self-glowing in daytime shadow" (shots 10/12, 17.6 h). Measured: at
    // 17.6 h `daylight` is still 1.0, so their emissive terms are already ZERO
    // — the glow is the ENV/IBL response on near-white print facing the
    // camera, which in a shadowed cutting is several times the diffuse light
    // on everything around it. Printed vinyl is matte; it takes almost nothing
    // from the environment probe. Gated to the street venue so the four
    // incumbent circuits keep their tuned look to the pixel.
    if (this.isStreet) {
      for (const k of ['hoarding', 'banner', 'sign', 'board'] as const) {
        const m = this.mats.entry(k).mat as THREE.MeshStandardMaterial;
        m.envMapIntensity = 0.25;
      }
    }

    this.buildFrames();
    this.buildRoadGrid();
    this.calibrateVerge();
    this.analyse();

    this.defineInstances();

    // Bridges run first: a valley span replaces the guardrail with its own
    // parapet and clears those frames from the rail mask.
    this.buildBridges();

    // ══════════════════════════════════════════════════════════════════════
    //  ROAD COURSE  or  PERMANENT CIRCUIT. See the VENUE block at the top.
    // ══════════════════════════════════════════════════════════════════════
    //
    // This is not a switch between "less" and "more". It is a switch between
    // two kinds of place, and the suppression on the circuit side is what PAYS
    // for the venue side: HANDOFF records 1 622 prop instances per km on the
    // Grand Prix layout, of which the great majority is guardrail, delineators
    // and guide posts — all three of which a circuit does differently or not at
    // all. Hedgerow at the tarmac edge, telegraph poles, chevrons, km markers
    // and a village on the racing line are the five things that say ROAD
    // COURSE loudest, and every one of them goes.
    if (this.isCircuit) {
      this.buildEnvelope();
      this.buildVenueBarriers();
      this.buildVenueStands();
      this.buildFloodlights();
      this.buildStartFinish();
      this.buildPitComplex();
      this.buildVenueDressing();
      this.buildTechnicalSection();
      // The horizon still belongs to the landscape: a circuit sits in a place.
      // What changes is that nothing is allowed inside the venue envelope.
      this.buildLandmarkClusters();
      this.buildOutlyingBuildings();
      this.buildLandmarks();
      this.buildFarSilhouettes();
    } else if (this.isStreet) {
      // ═══ HARBOUR STREET CIRCUIT — the third register. ═══════════════════
      // The suppression IS the venue: no guardrail, no telegraph, no
      // hedgerows, no villages, no valley bridge or viaduct (gated in
      // buildBridges), no km posts, no chevrons, no alpine landmarks or far
      // silhouettes — the city and the sea replace all of it, and the budget
      // the alpine dressing used is what the facades are paid with.
      this.defineStreetMaterials();
      this.streetInit();
      this.buildEnvelope();
      this.buildStreetBarriers();
      this.buildStartFinish();      // gantry, grid decals, pit wall, stand
      this.buildStreetPit();
      this.buildVenueDressing();    // marshal posts + braking boards
      this.buildTunnel();
      this.buildCasino();
      this.buildPiscineStand();
      this.buildStreetFacades();
      this.buildHarbour();
      // NO buildFloodlights(): `floodAlwaysOn` bakes ONLY the tunnel
      // luminaire chain published by buildTunnel — a street at golden hour
      // has no stadium masts (contract seam 4).
    } else {
      this.buildGuardrail();
      this.buildGuidePosts();
      this.buildRoadsideFurniture();
      this.buildLighting();
      // Before the start complex, so `assertStartClear` at the end of this
      // constructor sees the masts too — a 21 m rig is exactly the kind of
      // thing that check exists for.
      this.buildFloodlights();
      this.buildStartFinish();
      this.buildTechnicalSection();
      this.buildDirectionSigns();
      this.buildFieldBoundaries();
      // Two hamlets on opposite sides of the lap: one settlement was never
      // going to dress a 9 km circuit, and half the shots never see it.
      this.buildVillage(this.villageS(), 0x0a11ce, [7, 0, 0, 4, 1, 2, 3, 6, 0, 3, 2, 5]);
      this.buildVillage(this.len * 0.585, 0x0b22df, [0, 7, 3, 2, 1, 0, 3, 5, 0, 4]);
      // Clusters take their pick of the sightlines before the random scatter
      // fills the rest of the valley in.
      this.buildLandmarkClusters();
      this.buildOutlyingBuildings();
      this.buildLandmarks();
      // The horizon last: it claims whatever high ground is still free.
      this.buildFarSilhouettes();
      this.buildTelegraph();
      // Last, so it can break its runs around every footprint already claimed:
      // a boundary that stops at a farmyard gable is correct, one that goes
      // through it is not.
      this.buildRoadsideBoundary();
    }

    // ── the near batches are CHUNKED, not global ────────────────────────────
    // See `RawBuilder.geometryChunks`. One mesh per material spans the whole
    // 9.6 km lap and therefore never frustum-culls, in the camera pass or in any
    // cascade; columns give every batch a tight sphere for the cost of a few
    // extra SAME-MATERIAL draw calls, which cost no program switch and no
    // pipeline flush.
    //
    // 300 m is measured, not guessed. Averaged over eight chase-camera stations
    // round the lap, props submits (triangles / draw calls per frame):
    //     one global mesh per material   1,075,071 / 78.8
    //     150 m columns                    256,150 / 108.3
    //     220 m columns                    267,178 / 100.4
    //     300 m columns                    297,336 / 92.6
    //     450 m columns                    328,767 / 90.2
    // 300 m takes 72 % of the triangles off for +13.8 draw calls — +1.8 % of the
    // frame's 746 against −21 % of its 3.6 M submitted triangles. Below 300 the
    // curve is paying calls for very little; above it, triangles come back fast.
    this.nearMerger.build(this.object, this.geos, {
      chunk: 300, chunkMin: 1200, lod: this.lod, shadowCutoff: (k) => this.shadowFar(k),
    });
    // ── the venue batch ─────────────────────────────────────────────────────
    // 220 m columns and a real DRAW cutoff per material. Everything in here is
    // a ribbon along the lap, so a column's bounding sphere is close to half
    // its length and the frustum test bites hard; `chunkMin` is low because a
    // 220 m length of hoarding is only ~110 triangles and must not be folded
    // into a neighbour 400 m away, which would undo the whole point.
    this.venueMerger.build(this.object, this.geos, {
      chunk: 220, chunkMin: 240, lod: this.lod, tag: 'v.',
      shadowCutoff: (k) => this.shadowFar(k),
      // Street only, so the incumbent venues render exactly as before: the
      // harbour fence mesh and the hoardings dissolve at the distances the
      // V_*_CUT constants were derived for. The facades this venue adds are
      // what the reclaimed fill pays for.
      drawCutoff: this.isStreet
        ? (k) => (k === 'catchMesh' ? V_FENCE_MESH_CUT : k === 'hoarding' ? V_HOARD_CUT : Infinity)
        : () => Infinity,
    });
    this.farMerger.build(this.object, this.geos, { forceCast: false, forceReceive: false, tag: 'far.' });
    this.inst.build(this.object, this.lod, this.geos, this.mats);
    this.object.updateMatrixWorld(true);

    // ── physics hand-off ────────────────────────────────────────────────────
    // Index the barrier segments collected during the build passes above, then
    // make ourselves reachable: `GameContext` is the frozen contract and has no
    // `props` member, but Props is constructed before VehiclePhysics in main.ts,
    // so this is here for physics to pick up. See the PHYSICS block at the top.
    this.buildBarrierGrid();
    // The first frame of the game is a standing camera on the grid: verify, on
    // the real emitted vertices, that nothing is in it. See the KEEP-CLEAR block.
    this.assertStartClear();
    // Containment audit for the architecture emitters. Dev only; see the
    // GEO_VALIDATE block near the top of this file for why it is a containment
    // test rather than a size test.
    if (GEO_VALIDATE && guard.bad > 0) {
      console.error(
        `[props] STRAY GEOMETRY: ${guard.bad} vertex/vertices escaped their object envelope across`
        + ` ${guard.objects} guarded objects. Worst: '${guard.worstName}' by`
        + ` ${guard.worst.toFixed(2)} m. Offending archetypes: ${[...guard.reported].join(', ')}.`,
      );
    }
    const anyCtx = this.ctx as unknown as Record<string, unknown>;
    if (anyCtx.props === undefined) anyCtx.props = this;

    // One line, once: if a road re-authoring ever pushes a structure back onto
    // the carriageway, `clearOfTarmac` silently corrects it — and says so, so the
    // next pass finds it in the console instead of in a user's screenshot.
    if (this.clearFixes > 0) {
      console.warn(`[props] ${this.clearFixes} placement(s) pushed clear of the carriageway`
        + ` — designed setbacks are too small for the current road width`);
    }
  }

  // ───────────────────────────────────────── spline sampling & analysis

  private buildFrames() {
    const road = this.ctx.road;
    this.len = road.length;
    const n = Math.max(16, Math.round(this.len / FRAME_STEP));
    const step = this.len / n; // exact wrap
    for (let i = 0; i < n; i++) {
      const s = i * step;
      road.sampleAt(s, _rs);
      const f: Frame = {
        p: _rs.position.clone(),
        t: _rs.tangent.clone().normalize(),
        r: new THREE.Vector3(),
        u: new THREE.Vector3(),
        hw: _rs.halfWidth > 0.5 ? _rs.halfWidth : 6,
        k: 0,
        s,
      };
      this.frameBasis(f, _rs);
      this.frames.push(f);
    }
    // Own curvature: central difference of heading over arc length. The spline
    // may report 0 (stub) and every placement decision depends on this.
    //
    // SIGN, and it matters: heading θ = atan2(t.x, t.z) is the angle of a
    // rotation about +Y, so increasing θ swings the tangent toward +X — and +X
    // is the driver's LEFT (HANDEDNESS, core/types.ts). So dθ/ds is positive on
    // a LEFT-hander. Negate it, so that `k > 0` means "turning toward `f.r`",
    // which is the invariant every consumer below relies on (`Corner.outside`,
    // the guardrail mask, the warnLeft/warnRight plate, the chevron direction)
    // and the same convention the road agent now emits in `RoadSample`.
    const N = this.frames.length;
    for (let i = 0; i < N; i++) {
      const a = this.frames[(i - 1 + N) % N], b = this.frames[(i + 1) % N];
      const ha = Math.atan2(a.t.x, a.t.z), hb = Math.atan2(b.t.x, b.t.z);
      let d = hb - ha;
      while (d > Math.PI) d -= TAU;
      while (d < -Math.PI) d += TAU;
      this.frames[i].k = -d / (2 * step);
    }
    // light smoothing so a wobbly control polygon doesn't spawn phantom corners
    const tmp = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      tmp[i] = (this.frames[(i - 2 + N) % N].k + 2 * this.frames[(i - 1 + N) % N].k
        + 3 * this.frames[i].k + 2 * this.frames[(i + 1) % N].k + this.frames[(i + 2) % N].k) / 9;
    }
    for (let i = 0; i < N; i++) this.frames[i].k = tmp[i];
  }

  /**
   * Fill `f.r` / `f.u` from a road sample.
   *
   * `f.r` must be the TRUE VISUAL RIGHT — `cross(tangent, up)`, which is −X at
   * heading 0, NOT +X (see the HANDEDNESS block in core/types.ts; this file
   * used to build `+X` and every handed prop in the world was mirrored because
   * of it: the gantry banner read backwards, the pit wall stood where the
   * grandstand belonged and the start/finish decals faced downwards).
   *
   * The banked roll is ADOPTED from `sample.right` rather than re-derived from
   * `sample.banking`: the road agent builds its tarmac cross-section from that
   * exact vector, so copying it is the only way to guarantee a prop frame lies
   * in the surface the car actually drives on, whatever sign convention the
   * road uses internally. All we impose is the side: if the sample's right
   * disagrees with `cross(tangent, up)` horizontally, negate it.
   */
  private frameBasis(f: Frame, rs: RoadSample) {
    // horizontal cross(tangent, up) — exact, and perpendicular to a climbing
    // tangent as well: cross((tx,ty,tz),(0,1,0)) = (−tz, 0, tx).
    const hx = -f.t.z, hz = f.t.x;
    const hl = Math.hypot(hx, hz) || 1;
    f.r.set(hx / hl, 0, hz / hl);
    const R = rs.right;
    if (R.lengthSq() > 1e-6) {
      _v1.copy(R).normalize();
      const dot = _v1.x * f.r.x + _v1.z * f.r.z;
      // |dot| ≈ cos(banking) ≥ 0.99 for the 7° cap; anything below 0.2 means the
      // sample's frame is not a road-plane right at all, so keep the derived one.
      if (Math.abs(dot) > 0.2) f.r.copy(dot < 0 ? _v1.negate() : _v1);
      else if (Math.abs(rs.banking) > 1e-4) f.r.applyAxisAngle(f.t, rs.banking);
    } else if (Math.abs(rs.banking) > 1e-4) {
      // Fallback only, and measured rather than reasoned: `applyAxisAngle(t, φ)`
      // moves r.y at d(r.y)/dφ = (t × r).y = t.y² − 1 ≤ 0 per radian when
      // r = cross(t, up), and the road drops its right-hand edge by sin(banking),
      // so φ = +banking.
      f.r.applyAxisAngle(f.t, rs.banking);
    }
    // up = right × tangent. (t × r would give −Y once r is the true right.)
    f.u.crossVectors(f.r, f.t).normalize();
  }

  private terrainAt(x: number, z: number) { return this.ctx.terrain.sampleHeight(x, z); }

  /** Height of the terrain `d` metres to `side` of frame `i`. */
  private sideHeight(i: number, side: number, d: number) {
    const f = this.frames[i];
    return this.terrainAt(f.p.x + f.r.x * side * d, f.p.z + f.r.z * side * d);
  }

  /**
   * Measure the verge datum (see `vergeDrop`). Robust statistics only — a mean
   * would be dragged around by bridge decks and cut faces.
   */
  private calibrateVerge() {
    const N = this.frames.length;
    if (!N) return;
    // Probes step outward from the tarmac edge. The graded bench in this build
    // runs to ~edge + 4.2 m; the sweep deliberately overshoots so the spread
    // test can *find* the edge of the bench instead of being told where it is.
    const cands = [1.8, 2.6, 3.4, 4.2, 5.0];
    const stride = Math.max(1, Math.floor(N / 400));
    const nSamp = 2 * Math.ceil(N / stride);
    const buf = new Float64Array(nSamp);
    let bestLat = cands[0], bestMed = -0.6, bestSpread = Infinity, chosen = false;

    for (const lat of cands) {
      let n = 0;
      for (let i = 0; i < N; i += stride) {
        const f = this.frames[i];
        const d = f.hw + lat;
        buf[n++] = this.terrainAt(f.p.x + f.r.x * d, f.p.z + f.r.z * d) - f.p.y;
        buf[n++] = this.terrainAt(f.p.x - f.r.x * d, f.p.z - f.r.z * d) - f.p.y;
      }
      const arr = Array.from(buf.subarray(0, n));
      arr.sort((a, b) => a - b);
      const med = arr[n >> 1];
      // Interquartile spread: on the flat bench the two sides and the whole lap
      // agree to a few centimetres; one probe past the bench edge and the cut /
      // fill batters blow it open.
      const spread = arr[Math.floor(n * 0.75)] - arr[Math.floor(n * 0.25)];
      if (spread < 0.45) { bestLat = lat; bestMed = med; bestSpread = spread; chosen = true; }
      else if (!chosen && spread < bestSpread) { bestLat = lat; bestMed = med; bestSpread = spread; }
    }
    this.vergeLat = bestLat;
    // Clamp to a physically sane band: if the road agent ever grades to the
    // crown exactly, 0 is right; a 4 m drop at the verge would be a bug
    // somewhere else and must not be allowed to fling props into the ground.
    this.vergeDrop = clamp(bestMed, -2.6, 0.3);
  }

  /** Expected ground Y at the back of the verge beside frame `i`. */
  private vergeDatum(i: number) { return this.frames[i].p.y + this.vergeDrop; }

  /**
   * Estimated height of the *built* roadway surface `m` metres outboard of the
   * tarmac edge, for props that stand on the shoulder rather than on terrain
   * (cones, tyre stacks, lighting columns, sign masts). The road agent's
   * cross-section is a chain of linear cross-falls plus a banking arm that is
   * itself linear in lateral offset, so a straight ramp from the crown to the
   * measured verge datum is the right model and needs no shared constants.
   */
  private shoulderY(i: number, m: number) {
    const t = clamp(m / Math.max(0.5, this.vergeLat), 0, 1);
    return this.frames[i].p.y + this.vergeDrop * t;
  }

  // ─────────────────────────────── the placement guard (see the header)

  /**
   * Ground statistics over a prop's whole footprint, not under its origin.
   *
   * A single `sampleHeight` at the centre is what let the grandstand hang in the
   * air over descending ground: one probe cannot see a gradient. This walks a
   * grid over the (yawed) rectangle and returns min / max / median, from which a
   * caller can either rake to the ground or level and fill down to `min`.
   *
   * Boot-only; writes into a shared result so a placement loop does not litter.
   */
  private footprintGround(
    cx: number, cz: number, halfX: number, halfZ: number, yaw: number,
    nx = 4, nz = 4,
  ) {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const buf = this.fpBuf;
    let n = 0;
    for (let ix = 0; ix < nx; ix++) {
      const lx = nx === 1 ? 0 : -halfX + (2 * halfX * ix) / (nx - 1);
      for (let iz = 0; iz < nz; iz++) {
        const lz = nz === 1 ? 0 : -halfZ + (2 * halfZ * iz) / (nz - 1);
        // local (lx, lz) → world, matching makeRotationY(yaw)
        const wx = cx + lx * c + lz * s;
        const wz = cz - lx * s + lz * c;
        if (n < buf.length) buf[n++] = this.terrainAt(wx, wz);
      }
    }
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < n; k++) { if (buf[k] < lo) lo = buf[k]; if (buf[k] > hi) hi = buf[k]; }
    const sorted = Array.prototype.slice.call(buf.subarray(0, n)) as number[];
    sorted.sort((a, b) => a - b);
    const g = this.fpResult;
    g.min = n ? lo : 0;
    g.max = n ? hi : 0;
    g.median = n ? sorted[n >> 1] : 0;
    g.fall = g.max - g.min;
    g.count = n;
    return g;
  }

  /**
   * Smallest lateral offset (metres from the centreline, unsigned) at which a
   * structure whose nearest point sits `inboard` metres *inboard of its own
   * origin* still clears the tarmac by `clear` metres.
   *
   * `want` is the designed setback; the return value is never less than it, so
   * this only ever pushes a prop further out. Half-width is taken as the MAXIMUM
   * over the arc-length span the structure occupies (`span` metres either side
   * of frame `i`), because the road widens and narrows underneath it and one
   * sample at the centre is exactly the mistake this exists to stop.
   *
   * Every offence is counted; the constructor logs a single summary line, so a
   * future road re-authoring that puts a prop back on the carriageway shows up
   * in the console instead of in a user's screenshot.
   */
  private clearOfTarmac(i: number, want: number, inboard: number, clear: number, span = 0): number {
    const N = this.frames.length;
    let hw = this.frames[i].hw;
    if (span > 0) {
      const steps = Math.max(1, Math.round(span / FRAME_STEP));
      for (let d = -steps; d <= steps; d++) {
        const h = this.frames[(i + d + N * 2) % N].hw;
        if (h > hw) hw = h;
      }
    }
    // the structure's nearest face must land at or beyond hw + clear
    const need = hw + clear + inboard;
    if (want >= need) return want;
    this.clearFixes++;
    return need;
  }

  // ────────────────────── the start-line keep-clear volume (see the header)

  /** Signed arc length of `s` relative to the start/finish line, in ±len/2. */
  private startDs(s: number) {
    const L = this.len;
    let d = ((s - this.startS()) % L + L) % L;
    if (d > L / 2) d -= L;
    return d;
  }

  /**
   * Smallest lateral offset (unsigned, from the centreline) at which a prop
   * whose nearest face is `inboard` metres inboard of its own origin stays out
   * of the start-line keep-clear volume. Outside the volume's arc span this
   * returns `want` untouched, so it costs nothing anywhere else on the lap.
   *
   * Like `clearOfTarmac` it can only ever push a prop further out, and every
   * correction is counted so the constructor's summary line reports it.
   */
  private startClearLat(s: number, want: number, inboard: number): number {
    const ds = this.startDs(s);
    if (ds < KC_S0 - 4 || ds > KC_S1 + 4) return want;
    const need = this.frames[this.frameAt(s)].hw + KC_LAT + KC_MARGIN + inboard;
    if (want >= need) return want;
    this.clearFixes++;
    return need;
  }

  /**
   * THE ASSERTION. Walks every vertex this file emitted — merged meshes and
   * instanced prototypes alike, in world space — and reports anything inside the
   * keep-clear volume. Boot-only, and cheap: every mesh and every instance is
   * rejected first on its own bounding sphere, so the per-vertex loop only ever
   * runs on the handful of objects that are actually at the start complex.
   *
   * It reports rather than throws on purpose: a hard failure at boot would take
   * the whole game down for a prop 10 cm inside the line, and the console line
   * is what the next pass needs anyway. It prints the offending mesh, the vertex
   * count and the worst lateral/height so the culprit is identifiable without
   * re-deriving it.
   */
  private assertStartClear() {
    const N = this.frames.length;
    if (!N) return;
    const first = this.frameAt(this.startS() + KC_S0);
    const count = Math.round((KC_S1 - KC_S0) / FRAME_STEP) + 1;
    const idx: number[] = [];
    for (let k = 0; k < count; k++) idx.push((first + k) % N);

    // world AABB of the volume, generously padded, for a 4-compare vertex reject
    let ax = Infinity, az = Infinity, bx = -Infinity, bz = -Infinity;
    let ay = Infinity, by = -Infinity;
    for (const i of idx) {
      const f = this.frames[i];
      const reach = f.hw + KC_LAT + 1;
      ax = Math.min(ax, f.p.x - reach); bx = Math.max(bx, f.p.x + reach);
      az = Math.min(az, f.p.z - reach); bz = Math.max(bz, f.p.z + reach);
      ay = Math.min(ay, f.p.y); by = Math.max(by, f.p.y);
    }
    ay -= 1; by += KC_TOP + 1;

    const report: { name: string; n: number; lat: number; h: number }[] = [];
    const oInv = new THREE.Matrix4();
    const oBox = new THREE.Box3();
    const meshes: THREE.Mesh[] = [];
    this.object.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) meshes.push(m);
    });
    for (const m of meshes) {
      const pos = m.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!pos) continue;
      // Frangible by design, and documented as such in the KEEP-CLEAR block: a
      // cone is meant to be driven over and cannot occlude a camera at 1.5 m.
      if (/\bi\.cone\b/.test(m.name)) continue;
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      const bsr = m.geometry.boundingSphere!.radius;
      const im = m as unknown as THREE.InstancedMesh;
      const insts = im.isInstancedMesh ? im.count : 1;
      let worst = { n: 0, lat: 0, h: 0 };
      for (let k = 0; k < insts; k++) {
        if (im.isInstancedMesh) { im.getMatrixAt(k, _m4b); _m4.multiplyMatrices(m.matrixWorld, _m4b); }
        else _m4.copy(m.matrixWorld);
        // instance bounding-sphere reject (scale from the matrix's first axis)
        _v3.setFromMatrixColumn(_m4, 0);
        const rad = bsr * Math.max(1e-3, _v3.length()) + 0.5;
        _v3.copy(m.geometry.boundingSphere!.center).applyMatrix4(_m4);
        if (_v3.x + rad < ax || _v3.x - rad > bx || _v3.z + rad < az || _v3.z - rad > bz
          || _v3.y + rad < ay || _v3.y - rad > by) continue;
        // Pull the world AABB back into this instance's object space once, so the
        // per-vertex reject is six compares on raw attribute reads instead of a
        // Matrix4 multiply per vertex. The merged meshes span the whole lap, so
        // their bounding sphere can never reject them and this loop would
        // otherwise transform every vertex in the world (~12 ms at boot).
        oInv.copy(_m4).invert();
        oBox.min.set(ax, ay, az); oBox.max.set(bx, by, bz);
        oBox.applyMatrix4(oInv);
        const oa = oBox.min, ob = oBox.max;
        const parr = pos.array as ArrayLike<number>;
        const stride = pos.itemSize;
        for (let vi = 0, p = 0; vi < pos.count; vi++, p += stride) {
          const lx = parr[p], ly = parr[p + 1], lz = parr[p + 2];
          if (lx < oa.x || lx > ob.x || ly < oa.y || ly > ob.y || lz < oa.z || lz > ob.z) continue;
          _v1.set(lx, ly, lz).applyMatrix4(_m4);
          if (_v1.x < ax || _v1.x > bx || _v1.z < az || _v1.z > bz || _v1.y < ay || _v1.y > by) continue;
          // nearest frame along the corridor, then road-local (lat, height)
          let bestAlong = Infinity, bestLat = 0, bestY = 0, bestHw = 0;
          for (const i of idx) {
            const f = this.frames[i];
            const dx = _v1.x - f.p.x, dz = _v1.z - f.p.z;
            // Horizontal distance along the corridor, and the road's own grade
            // applied over it. `f.t` is a 3D unit vector, so its horizontal part
            // is shorter than 1 — on the 24 % descent off this start line that is
            // a 0.24 m/m height error if you skip the normalisation.
            const invH = 1 / Math.max(1e-6, Math.hypot(f.t.x, f.t.z));
            const along = (dx * f.t.x + dz * f.t.z) * invH;
            if (Math.abs(along) >= Math.abs(bestAlong)) continue;
            bestAlong = along;
            bestLat = dx * f.r.x + dz * f.r.z;
            bestY = f.p.y + along * f.t.y * invH;
            bestHw = f.hw;
          }
          if (Math.abs(bestAlong) > FRAME_STEP) continue;   // outside the arc span
          if (Math.abs(bestLat) > bestHw + KC_LAT) continue;
          const h = _v1.y - bestY;
          if (h < KC_FLOOR || h > KC_TOP) continue;
          worst.n++;
          if (bestHw + KC_LAT - Math.abs(bestLat) > worst.lat) {
            worst.lat = bestHw + KC_LAT - Math.abs(bestLat);
            worst.h = h;
          }
        }
      }
      if (worst.n) report.push({ name: m.name || m.type, n: worst.n, lat: worst.lat, h: worst.h });
    }
    if (!report.length) return;
    for (const r of report) {
      console.warn(`[props] START KEEP-CLEAR VIOLATION: ${r.name} — ${r.n} vertices inside the`
        + ` volume (deepest ${r.lat.toFixed(2)} m past the boundary, ${r.h.toFixed(2)} m up).`
        + ' The standing grid camera looks through this.');
    }
  }

  /** Corner detection + guardrail mask. Everything downstream reads these. */
  private analyse() {
    const N = this.frames.length;

    // ── corners: runs where |k| exceeds a threshold, peaked ──────────────────
    // 1/220 only ever caught the three hairpin-class turns; every sweeper on the
    // lap (263 m → 800 m radius) fell below it and therefore got no signs, no
    // chevrons, no marshals and no landmark to aim at. 1/600 is still an order
    // of magnitude above the residual curvature noise on a straight.
    const KMIN = 1 / 600;
    let i = 0;
    const visited = new Uint8Array(N);
    for (let start = 0; start < N; start++) {
      if (visited[start] || Math.abs(this.frames[start].k) < KMIN) continue;
      // walk forward while the sign holds and |k| stays above threshold
      const sgn = Math.sign(this.frames[start].k);
      let end = start, peak = start;
      for (let c = 0; c < N; c++) {
        const j = (end + 1) % N;
        if (Math.sign(this.frames[j].k) !== sgn || Math.abs(this.frames[j].k) < KMIN) break;
        end = j;
        if (Math.abs(this.frames[j].k) > Math.abs(this.frames[peak].k)) peak = j;
      }
      for (let j = start; ; j = (j + 1) % N) { visited[j] = 1; if (j === end) break; }
      const spanFrames = ((end - start + N) % N) + 1;
      if (spanFrames < 4) continue;
      const k = this.frames[peak].k;
      const radius = 1 / Math.max(1e-4, Math.abs(k));
      this.corners.push({
        s: this.frames[peak].s,
        s0: this.frames[start].s,
        s1: this.frames[end].s,
        k,
        radius,
        outside: (k > 0 ? -1 : 1) as -1 | 1,
        // classic arcade cornering-speed model: v = sqrt(a_lat * R), a_lat ≈ 12 m/s²
        entrySpeed: Math.sqrt(12 * radius),
      });
    }
    this.corners.sort((a, b) => a.s - b.s);

    // ── guardrail mask ──────────────────────────────────────────────────────
    const raw = new Uint8Array(N);
    for (i = 0; i < N; i++) {
      const f = this.frames[i];
      for (const side of [-1, 1] as const) {
        // Highway practice, and what the eye expects: barrier goes up wherever
        // leaving the road means falling. Three probes so a shallow verge that
        // turns into an embankment 8 m out still counts.
        const near = this.sideHeight(i, side, f.hw + 4.0) - f.p.y;
        const mid = this.sideHeight(i, side, f.hw + 8.0) - f.p.y;
        const far = this.sideHeight(i, side, f.hw + 14.0) - f.p.y;
        let danger = near < -1.5 || mid < -2.4 || far < -4.0;
        // Fast corners get rail on the outside regardless of the drop.
        if (!danger && Math.abs(f.k) > 1 / 90 && Math.sign(f.k) !== side) danger = true;
        if (danger) raw[i] |= side < 0 ? 1 : 2;
      }
    }
    // Morphological close (fill gaps) then open (delete slivers): a guardrail
    // that flickers on and off every 6 m looks like a bug.
    this.railMask = this.dilateErode(raw, N);

    // The pit wall and grandstand are the barrier through the start complex;
    // an Armco run inside them would clip straight through both.
    const sStart = this.startS();
    for (let d = -76; d <= 76; d += FRAME_STEP) this.railMask[this.frameAt(sStart + d)] = 0;
  }

  private dilateErode(src: Uint8Array, N: number): Uint8Array {
    const dil = new Uint8Array(N);
    const R = 4;
    for (let i = 0; i < N; i++) {
      let m = 0;
      for (let d = -R; d <= R; d++) m |= src[(i + d + N * 2) % N];
      dil[i] = m;
    }
    const ero = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      let m = 3;
      for (let d = -R; d <= R; d++) m &= dil[(i + d + N * 2) % N];
      ero[i] = m;
    }
    // drop runs shorter than 24 m
    for (const bit of [1, 2]) {
      let i = 0;
      while (i < N) {
        if (!(ero[i] & bit)) { i++; continue; }
        let j = i;
        while (j < N && (ero[j] & bit)) j++;
        if ((j - i) * FRAME_STEP < 24) for (let k = i; k < j; k++) ero[k] &= ~bit;
        i = j;
      }
    }
    return ero;
  }

  /** Frame index nearest an arc length. */
  private frameAt(s: number) {
    const N = this.frames.length;
    const i = Math.round((((s % this.len) + this.len) % this.len) / this.len * N);
    return i % N;
  }

  /**
   * Exact spline sample at arbitrary `s` (boot only — allocates). The 2 m frame
   * table is too coarse for road markings, where a 0.14 m wide painted border
   * would otherwise collapse to zero area.
   */
  private exactAt(s: number): Frame {
    this.ctx.road.sampleAt(((s % this.len) + this.len) % this.len, _rs);
    const f: Frame = {
      p: _rs.position.clone(),
      t: _rs.tangent.clone().normalize(),
      r: new THREE.Vector3(),
      u: new THREE.Vector3(),
      hw: _rs.halfWidth > 0.5 ? _rs.halfWidth : 6,
      k: 0, s,
    };
    this.frameBasis(f, _rs);
    return f;
  }

  /**
   * CSR uniform grid over the frame table. The placement passes below make tens
   * of thousands of proximity queries and a linear scan of 4 800 frames per
   * query is the difference between a 60 ms boot and a 4 s one.
   */
  private buildRoadGrid() {
    const cell = this.gridCell;
    const ext = this.ctx.terrain.extent + cell * 4;
    this.gridOrigin = -ext;
    const n = Math.max(4, Math.ceil((ext * 2) / cell));
    this.gridN = n;
    const nf = this.frames.length;
    const cellOf = (x: number, z: number) => {
      const ix = clamp(Math.floor((x - this.gridOrigin) / cell), 0, n - 1);
      const iz = clamp(Math.floor((z - this.gridOrigin) / cell), 0, n - 1);
      return iz * n + ix;
    };
    const start = new Int32Array(n * n + 1);
    for (let i = 0; i < nf; i++) start[cellOf(this.frames[i].p.x, this.frames[i].p.z) + 1]++;
    for (let i = 0; i < n * n; i++) start[i + 1] += start[i];
    const cursor = new Int32Array(n * n);
    const idx = new Int32Array(nf);
    for (let i = 0; i < nf; i++) {
      const c = cellOf(this.frames[i].p.x, this.frames[i].p.z);
      idx[start[c] + cursor[c]] = i;
      cursor[c]++;
    }
    this.gridStart = start;
    this.gridIdx = idx;
  }

  // ───────────────────────────────────────── barrier colliders

  /**
   * Record one solid barrier segment. Boot-only. Degenerate and absurdly long
   * segments are dropped: a zero-length segment has no normal and physics would
   * divide by its length.
   */
  private pushBarrier(
    x1: number, z1: number, x2: number, z2: number, height: number, restitution: number,
  ) {
    const dx = x2 - x1, dz = z2 - z1;
    const l2 = dx * dx + dz * dz;
    if (!(l2 > 0.0025) || l2 > 90000) return;
    this.barriers.push({ x1, z1, x2, z2, height, restitution });
  }

  /**
   * A run of barrier along consecutive frames, at `side * (hw + off)`.
   * `stride` frames per segment: a chord every 6 m is within 0.07 m of the arc
   * on this circuit's tightest (65 m) corner, and it keeps the segment count
   * near 1.5 k instead of 5 k.
   */
  private pushBarrierRun(
    i0: number, i1: number, side: -1 | 1, off: number,
    height: number, restitution: number, stride = 3,
    /** Use this half-width for every frame — for a run whose geometry did. */
    hwFixed?: number,
  ) {
    const N = this.frames.length;
    let px = 0, pz = 0, have = false;
    for (let i = i0; ; i += stride) {
      const last = i >= i1;
      const idx = (Math.min(i, i1) + N * 2) % N;
      const f = this.frames[idx];
      const lat = side * ((hwFixed ?? f.hw) + off);
      const x = f.p.x + f.r.x * lat, z = f.p.z + f.r.z * lat;
      if (have) this.pushBarrier(px, pz, x, z, height, restitution);
      px = x; pz = z; have = true;
      if (last) break;
    }
  }

  /** The four faces of a yawed rectangle (a pier, a plinth, a stand base). */
  private pushBarrierBox(
    cx: number, cz: number, halfX: number, halfZ: number, yaw: number,
    height: number, restitution: number,
  ) {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    // local (lx, lz) → world, matching makeRotationY(yaw)
    const wx = (lx: number, lz: number) => cx + lx * c + lz * s;
    const wz = (lx: number, lz: number) => cz - lx * s + lz * c;
    const ax = wx(-halfX, -halfZ), az = wz(-halfX, -halfZ);
    const bx = wx(halfX, -halfZ), bz = wz(halfX, -halfZ);
    const cx2 = wx(halfX, halfZ), cz2 = wz(halfX, halfZ);
    const dx = wx(-halfX, halfZ), dz = wz(-halfX, halfZ);
    this.pushBarrier(ax, az, bx, bz, height, restitution);
    this.pushBarrier(bx, bz, cx2, cz2, height, restitution);
    this.pushBarrier(cx2, cz2, dx, dz, height, restitution);
    this.pushBarrier(dx, dz, ax, az, height, restitution);
  }

  /**
   * Index `barriers` into a CSR uniform grid. A segment is registered in every
   * cell its bounding box touches, which for a ≤ 6 m chord on a 24 m grid is one
   * or two cells, so the index is barely larger than the array.
   */
  private buildBarrierGrid() {
    const n = this.barriers.length;
    const cell = this.bCell;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const b = this.barriers[i];
      x0 = Math.min(x0, b.x1, b.x2); x1 = Math.max(x1, b.x1, b.x2);
      z0 = Math.min(z0, b.z1, b.z2); z1 = Math.max(z1, b.z1, b.z2);
    }
    if (!n || !isFinite(x0)) {
      this.bN = 0; this.bStart = new Int32Array(1); this.bIdx = new Int32Array(0);
      this.bStamp = new Int32Array(0);
      return;
    }
    this.bOriginX = x0 - cell;
    this.bOriginZ = z0 - cell;
    const gn = Math.max(1, Math.ceil(Math.max(x1 - x0, z1 - z0) / cell) + 3);
    this.bN = gn;
    const cells = gn * gn;
    const start = new Int32Array(cells + 1);
    // pass 1: count
    let total = 0;
    for (let i = 0; i < n; i++) {
      const b = this.barriers[i];
      const cx0 = clamp(Math.floor((Math.min(b.x1, b.x2) - this.bOriginX) / cell), 0, gn - 1);
      const cx1 = clamp(Math.floor((Math.max(b.x1, b.x2) - this.bOriginX) / cell), 0, gn - 1);
      const cz0 = clamp(Math.floor((Math.min(b.z1, b.z2) - this.bOriginZ) / cell), 0, gn - 1);
      const cz1 = clamp(Math.floor((Math.max(b.z1, b.z2) - this.bOriginZ) / cell), 0, gn - 1);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) { start[cz * gn + cx + 1]++; total++; }
      }
    }
    for (let i = 0; i < cells; i++) start[i + 1] += start[i];
    const idx = new Int32Array(total);
    const cursor = new Int32Array(cells);
    for (let i = 0; i < n; i++) {
      const b = this.barriers[i];
      const cx0 = clamp(Math.floor((Math.min(b.x1, b.x2) - this.bOriginX) / cell), 0, gn - 1);
      const cx1 = clamp(Math.floor((Math.max(b.x1, b.x2) - this.bOriginX) / cell), 0, gn - 1);
      const cz0 = clamp(Math.floor((Math.min(b.z1, b.z2) - this.bOriginZ) / cell), 0, gn - 1);
      const cz1 = clamp(Math.floor((Math.max(b.z1, b.z2) - this.bOriginZ) / cell), 0, gn - 1);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const c = cz * gn + cx;
          idx[start[c] + cursor[c]] = i;
          cursor[c]++;
        }
      }
    }
    this.bStart = start;
    this.bIdx = idx;
    this.bStamp = new Int32Array(n);
  }

  /**
   * Barrier segments near a world point. **This is the physics entry point.**
   *
   * Fills the caller-owned `out` with at most `out.length` segments whose grid
   * cells overlap the disc (x, z, radius) and returns the count written.
   * Allocation-free: it stores references to the boot-time segment objects, so
   * hold one pre-sized array in the physics step and reuse it every tick.
   * Duplicate-free even though a segment may live in several cells.
   *
   * Cost is the number of cells touched (1–4 for a ≤ 20 m radius) times their
   * occupancy, i.e. O(1) for practical purposes, with no distance test — the
   * caller does the exact segment-vs-circle test it needs anyway.
   */
  queryBarriers(x: number, z: number, radius: number, out: BarrierSegment[]): number {
    const gn = this.bN;
    if (!gn || !out.length) return 0;
    const cell = this.bCell;
    const cx0 = clamp(Math.floor((x - radius - this.bOriginX) / cell), 0, gn - 1);
    const cx1 = clamp(Math.floor((x + radius - this.bOriginX) / cell), 0, gn - 1);
    const cz0 = clamp(Math.floor((z - radius - this.bOriginZ) / cell), 0, gn - 1);
    const cz1 = clamp(Math.floor((z + radius - this.bOriginZ) / cell), 0, gn - 1);
    // Int32 stamps: reset before they can wrap and alias a stale value.
    if (this.bQuery > 0x3fffffff) { this.bStamp.fill(0); this.bQuery = 0; }
    const stamp = ++this.bQuery;
    const max = out.length;
    let count = 0;
    for (let cz = cz0; cz <= cz1; cz++) {
      const row = cz * gn;
      for (let cxi = cx0; cxi <= cx1; cxi++) {
        const c = row + cxi;
        for (let k = this.bStart[c], e = this.bStart[c + 1]; k < e; k++) {
          const si = this.bIdx[k];
          if (this.bStamp[si] === stamp) continue;
          this.bStamp[si] = stamp;
          if (count >= max) return count;
          out[count++] = this.barriers[si];
        }
      }
    }
    return count;
  }

  /**
   * Squared distance from a world point to the centreline (boot-only). Expands
   * Chebyshev rings until the nearest hit is provably closer than anything the
   * next ring could hold. `cap` stops the search once the answer is known to
   * exceed it — every caller only ever compares against a threshold.
   */
  private distToRoad2(x: number, z: number, cap = 2400) {
    const cell = this.gridCell, n = this.gridN;
    const cx = Math.floor((x - this.gridOrigin) / cell);
    const cz = Math.floor((z - this.gridOrigin) / cell);
    const capSq = cap * cap;
    let best = Infinity;
    this.nearIdx = -1;
    for (let ring = 0; ring < n * 2; ring++) {
      const reach = ring * cell;
      if (best <= reach * reach) break;
      if (reach > cap) break;
      const z0 = cz - ring, z1 = cz + ring;
      for (let iz = z0; iz <= z1; iz++) {
        if (iz < 0 || iz >= n) continue;
        const edgeRow = iz === z0 || iz === z1;
        const step = edgeRow ? 1 : (ring * 2 || 1);
        for (let ix = cx - ring; ix <= cx + ring; ix += step) {
          if (ix < 0 || ix >= n) continue;
          const c = iz * n + ix;
          for (let k = this.gridStart[c], e = this.gridStart[c + 1]; k < e; k++) {
            const fi = this.gridIdx[k];
            const p = this.frames[fi].p;
            const d = (p.x - x) ** 2 + (p.z - z) ** 2;
            if (d < best) { best = d; this.nearIdx = fi; }
          }
        }
      }
    }
    return best === Infinity ? capSq + 1 : best;
  }

  /** World basis matrix: +Z = `normal`, +Y ≈ up. */
  private basis(out: THREE.Matrix4, px: number, py: number, pz: number, nx: number, ny: number, nz: number) {
    _v1.set(nx, ny, nz).normalize();
    _v2.crossVectors(_up, _v1);
    if (_v2.lengthSq() < 1e-6) _v2.set(1, 0, 0);
    _v2.normalize();
    _v3.crossVectors(_v1, _v2).normalize();
    out.makeBasis(_v2, _v3, _v1);
    out.setPosition(px, py, pz);
    return out;
  }

  /** World basis matrix: +Y = up, +Z = `fwd` projected onto the ground plane. */
  private yawBasis(out: THREE.Matrix4, px: number, py: number, pz: number, yaw: number) {
    out.makeRotationY(yaw);
    out.setPosition(px, py, pz);
    return out;
  }

  // ───────────────────────────────────────── instance prototypes

  /**
   * ── SHADOW BUDGET ─────────────────────────────────────────────────────────
   * Metres beyond which a chunk of this material stops casting.
   *
   * This is not a quality trade, it is a resolution argument. The cascades fit
   * at 4 × `shadowDistance`: at ultra their texels measure 29 / 71 / 162 /
   * 501 mm and cascade 2 already ends 135 m from the camera. A 4 mm-thick,
   * 312 mm-tall W-beam, a 120 mm post or a 175 mm reflector plate cannot put a
   * single resolved texel into cascade 3, so casting them past ~200 m produces
   * no pixel difference whatsoever — while costing a full re-rasterisation of
   * the chunk into every cascade that renders that frame. Masonry, roofs and
   * hedgerows are the opposite case: they are metres across, so they keep
   * casting to beyond the shadow distance and are left alone.
   */
  private shadowFar(k: MatKey): number {
    const sd = Math.max(80, this.ctx.quality.shadowDistance);
    switch (k) {
      // thin metalwork: guardrail, posts, masts, gantry, marshal huts, troughs
      case 'galv': case 'metal': case 'rust': return 200;
      // flat plates a few millimetres thick
      case 'sign': case 'board': return 160;
      case 'tyre': return 200;
      // ── the venue layer ────────────────────────────────────────────────
      // A 5 m wire fence casting into three cascades for 6.5 km would be the
      // most expensive single mistake available in this file, so `catchMesh`
      // never casts at all (its material has `cast: false`). A hoarding is a
      // 20 mm board — nothing a 162 mm cascade-2 texel can hold past ~120 m —
      // and the crowd sheet is painted onto a deck that is already a caster.
      case 'hoarding': return 120;
      // a 3 mm canvas sheet: its shadow on the facade matters to ~100 m, no further
      case 'awning': return 100;
      case 'catchMesh': case 'crowdTex': return 0;
      // buildings, walls, roofs, hedgerows — real occluders, keep them
      default: return sd * 1.3;
    }
  }

  private defineInstances() {
    const m = this.mats;
    const small = this.cfg.smallCutoff;
    const mid = this.cfg.midCutoff;

    // Guardrail sigma post. Origin at rail-beam centre height, geometry spanning
    // y ∈ [−1, 0] so a single Y scale of `h` puts the foot *exactly* h below the
    // beam. (The old prototype was 1.9 m tall about a −0.45 centre, so scaling it
    // left the foot 26 % of the post length in mid-air — the "posts float above
    // the verge" defect.)
    {
      const e = m.entry('galv');
      const b = new RawBuilder(e.uvScale);
      const c = _c1.setRGB(1, 1, 1);
      b.identity();
      // The post is scaled in Y, so grime cannot key off world height here; the
      // splash line is baked as a fraction of the prototype instead.
      b.grime(-1.0, 0.34, 0.46);
      // web + two flanges → the sigma section reads in silhouette
      b.box(0, -0.5, 0, 0.13, 1.0, 0.055, c);
      b.box(0, -0.5, 0.045, 0.045, 1.0, 0.09, c);
      b.box(0, -0.5, -0.045, 0.045, 1.0, 0.09, c);
      this.inst.define('railPost', {
        geo: b.geometry(), mat: e.mat, cutoff: mid, cast: true, colored: true, bucketed: true,
        cell: 400, shadowCutoff: 150,
      });
    }
    // Spacer block + bolt fixings — unscaled, so they keep true size whatever
    // the post length. Real Armco stands the beam ~30 cm off the post face.
    {
      const e = m.entry('galv');
      const b = new RawBuilder(e.uvScale);
      const c = _c1.setRGB(0.86, 0.88, 0.9);
      b.identity();
      b.box(0, 0, 0.085, 0.13, 0.30, 0.11, c);          // spacer block
      b.cyl(0, 0.07, 0.14, 0, 0.07, 0.175, 0.026, 0.026, 6, _c2.setRGB(0.62, 0.6, 0.56), false, true);
      b.cyl(0, -0.07, 0.14, 0, -0.07, 0.175, 0.026, 0.026, 6, _c2.setRGB(0.62, 0.6, 0.56), false, true);
      // Budget note: this used to run to `small * 1.8` (470 m at ultra), where a
      // 300 mm spacer block is well under a pixel. Held to 1.05 it drops several
      // thousand instances out of the visible set for no visual change, which is
      // most of what pays for the boundary layer added this pass.
      this.inst.define('railHead', {
        geo: b.geometry(), mat: e.mat, cutoff: small * 1.05, cast: false, colored: true, bucketed: true,
        cell: 400,
      });
    }
    // Retroreflective tab. Bigger than before (140 × 190 mm is the real thing)
    // and vertex-tinted so the offside run can be amber and the nearside white.
    {
      const e = m.entry('sign');
      const b = new RawBuilder(1);
      cellUV(CELL.delineator, _uvr);
      b.identity();
      // The atlas cell only fills its middle ~52 %, so the quad is oversized to
      // land a ~120 × 175 mm plate — the size that actually resolves at 40 m.
      b.face(-0.105, -0.135, 0, 0.105, -0.135, 0, 0.105, 0.135, 0, -0.105, 0.135, 0,
        _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, _c1.setRGB(1, 1, 1));
      // 1.7 → 1.15: a 120 × 175 mm plate at 440 m is sub-pixel, and headlights
      // (the only thing that makes it flare) reach ~120 m, so nothing is lost.
      this.inst.define('delineator', {
        geo: b.geometry(), mat: e.mat, cutoff: small * 1.15, cast: false, colored: true, bucketed: true,
        cell: 500,
      });
    }
    // ── displaced soil collar at a guardrail post ───────────────────────────
    //
    // Measured, pass-07: this used to be emitted straight into the global
    // `roof` batch, where 66,640 of that mesh's 71,372 triangles were 26 cm mud
    // rings — sharing a never-culled, shadow-casting, lap-spanning mesh with the
    // actual roof slabs, and costing 220,064 submitted triangles a frame between
    // them. It is an instance kind now: one 24-triangle prototype, bucketed, no
    // shadow (a 5 cm lip casts nothing a 29 mm texel can hold) and gone by 130 m,
    // where a 26 cm ring is a pixel. The silhouette at the distance it is
    // actually read from is unchanged — same profile, 7 → 6 segments.
    {
      const e = m.entry('roof');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.lathe([0.26, -0.05, 0.21, 0.045, 0.055, 0.09], 6, _c1.setRGB(0.34, 0.27, 0.20));
      this.inst.define('railCollar', {
        geo: b.geometry(), mat: e.mat, cutoff: Math.min(small * 0.5, 130), cast: false,
        colored: false, bucketed: true, cell: 600,
      });
    }
    // ── verge marker post ("guide post") ─────────────────────────────────────
    // The single most-repeated object on any real road corridor: a 1.05 m
    // rectangular post at the verge, every 25–50 m, with a black sleeve and a
    // reflector. It is what gives a road rhythm and the landscape a scale.
    {
      // 'plastic', NOT 'galv' or 'metal': both metal entries keep metalness
      // from their ORM, and a white METAL post mirrors the IBL sky into an HDR
      // spike that bloom smears into a vertical light-saber — glowing even in
      // shadow, because the IBL is unshadowed. See the 'plastic' entry.
      const e = m.entry('plastic');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.grime(0, 0.42, 0.5);
      // Unity, not 1.55: the material itself already carries gain(1.55), and
      // the two stacked to a ~1.4 effective albedo — a surface that reflects
      // MORE light than falls on it glows against any background, which is why
      // the posts still flared after both material moves above.
      const body = _c1.setRGB(1.0, 1.0, 0.96);
      const band = _c2.setRGB(0.11, 0.11, 0.12);
      // driven 0.45 m into the verge, 1.05 m exposed
      b.box(0, 0.30, 0, 0.115, 1.50, 0.062, body);
      b.box(0, 0.955, 0, 0.122, 0.19, 0.068, band);     // black sleeve at the head
      b.box(0, 1.068, 0, 0.128, 0.036, 0.074, _c2.setRGB(0.40, 0.41, 0.41)); // cap
      this.inst.define('guidePost', {
        geo: b.geometry(), mat: e.mat, cutoff: mid * 1.15, cast: true, colored: true, bucketed: true,
        cell: 500, shadowCutoff: 130,
      });
    }
    // ── telegraph pole ───────────────────────────────────────────────────────
    // Creosoted timber: a real 200 mm butt (the old 135 mm read as a spindle at
    // any distance), a stepped crossarm with knee braces, a stay wire to a
    // ground anchor, and a scuffed earth collar where it enters the verge.
    {
      const e = m.entry('wood');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.grime(0, 0.7, 0.42);
      const pole = _c1.setRGB(0.60, 0.49, 0.39);
      b.cyl(0, -1.1, 0, 0, 8.9, 0, 0.20, 0.135, 8, pole, false, true);
      // crossarm across local X, with knee braces to the pole
      const arm = new THREE.Color(0.54, 0.45, 0.36);
      b.box(0, 8.22, 0, 2.05, 0.13, 0.105, arm);
      b.box(0, 7.10, 0, 1.30, 0.11, 0.09, arm);         // lower arm — two circuits
      for (const sgn of [-1, 1] as const) {
        b.cyl(sgn * 0.72, 8.15, 0, sgn * 0.15, 7.50, 0, 0.038, 0.038, 4, arm);
        b.cyl(sgn * 0.48, 7.04, 0, sgn * 0.13, 6.58, 0, 0.030, 0.030, 4, arm);
      }
      // pole cap and a galvanised band under the arm
      b.cyl(0, 8.9, 0, 0, 9.02, 0, 0.14, 0.115, 8, _c2.setRGB(0.42, 0.35, 0.29), false, true);
      b.cyl(0, 8.02, 0, 0, 8.10, 0, 0.155, 0.155, 8, _c2.setRGB(0.72, 0.73, 0.72));
      // stay wire to a buried anchor, and the anchor block itself
      b.cyl(0.06, 7.95, 0.05, 1.9, 0.05, 1.6, 0.022, 0.022, 4, _c2.setRGB(0.34, 0.32, 0.29));
      b.box(1.95, 0.10, 1.65, 0.34, 0.30, 0.34, _c2.setRGB(0.52, 0.51, 0.48));
      b.grime(null);
      // The line is now four short runs rather than a lap-long loop, so ~35
      // poles total: 500 m buckets would spend more draw calls than they save.
      this.inst.define('telegraphPole', {
        geo: b.geometry(), mat: e.mat, cutoff: 1e6, cast: true, colored: true, bucketed: true,
        cell: 900, shadowCutoff: 260,
      });
    }
    // insulator caps sit on the crossarm — white ceramic, own kind so they can
    // drop out early without taking the pole silhouette with them
    {
      const e = m.entry('render');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      for (let k = 0; k < 4; k++) {
        const x = -0.78 + k * 0.52;
        b.lathe([0.0, 0.0, 0.068, 0.022, 0.058, 0.10, 0.082, 0.135, 0.0, 0.155], 6,
          _c1.setRGB(0.58, 0.59, 0.56), x, 8.29, 0);
      }
      for (let k = 0; k < 2; k++) {
        const x = -0.46 + k * 0.92;
        b.lathe([0.0, 0.0, 0.060, 0.02, 0.052, 0.09, 0.072, 0.12, 0.0, 0.14], 6,
          _c1.setRGB(0.58, 0.59, 0.56), x, 7.16, 0);
      }
      // 70 mm ceramic caps: gone by 300 m, not 560 m.
      this.inst.define('insulators', {
        geo: b.geometry(), mat: e.mat, cutoff: Math.min(mid, 300), cast: false, colored: false, bucketed: true,
        cell: 900,
      });
    }
    // ── marshal post ─────────────────────────────────────────────────────────
    // Open-fronted hi-vis shelter with a flag rack. Human presence at every
    // corner, which is what the circuit was completely missing.
    {
      const e = m.entry('metal');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.grime(0, 0.45, 0.38);
      const hiVis = _c1.setRGB(1.15, 0.62, 0.10);
      const white = new THREE.Color(1.25, 1.25, 1.2);
      const dark = new THREE.Color(0.22, 0.23, 0.24);
      // back + two sides, open towards +Z; alternating orange/white panels
      b.box(0, 1.05, -0.72, 1.7, 2.1, 0.07, hiVis);
      b.box(-0.85, 1.05, -0.36, 0.07, 2.1, 0.72, white);
      b.box(0.85, 1.05, -0.36, 0.07, 2.1, 0.72, white);
      b.box(0, 2.16, -0.36, 1.84, 0.12, 0.96, dark);   // roof
      // floor slab carried 0.5 m into the ground so an uneven verge can never
      // leave a corner of the hut hanging
      b.box(0, -0.18, -0.36, 1.86, 0.60, 0.92, dark);
      // flag staff + a rolled yellow flag
      b.cyl(0.95, 0, -0.7, 0.95, 2.9, -0.7, 0.035, 0.03, 5, _c2.setRGB(0.7, 0.72, 0.73), false, true);
      b.box(0.95, 2.55, -0.62, 0.06, 0.5, 0.2, new THREE.Color(1.4, 1.2, 0.15));
      this.inst.define('marshalPost', {
        geo: b.geometry(), mat: e.mat, cutoff: mid * 1.4, cast: true, colored: true, bucketed: true,
        cell: 400, shadowCutoff: 220,
      });
    }
    // traffic cone: two frusta with a retro band + base
    {
      const e = m.entry('metal');
      const b = new RawBuilder(e.uvScale);
      // Cones are vivid plastic against a mid-grey base texture, so their vertex
      // colours run hot on purpose (see the gain note in PropMaterials).
      const orange = _c1.setRGB(1.35, 0.42, 0.08);
      b.identity();
      b.grime(0, 0.22, 0.40);
      b.box(0, 0.012, 0, 0.34, 0.024, 0.34, _c2.setRGB(0.12, 0.12, 0.13));
      b.cyl(0, 0.02, 0, 0, 0.24, 0, 0.155, 0.105, 10, orange, false, false);
      b.cyl(0, 0.24, 0, 0, 0.32, 0, 0.105, 0.088, 10, _c2.setRGB(1.25, 1.25, 1.2), false, false);
      b.cyl(0, 0.32, 0, 0, 0.55, 0, 0.088, 0.022, 10, orange, false, true);
      this.inst.define('cone', {
        geo: b.geometry(), mat: e.mat, cutoff: small, cast: true, colored: true, bucketed: true,
        shadowCutoff: 90,
      });
    }
    // tyre stack (3 high)
    {
      const e = m.entry('tyre');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.grime(0, 0.3, 0.35);
      const c = _c1.setRGB(1, 1, 1);
      for (let i = 0; i < 3; i++) b.torus(0.27, 0.105, 12, 7, c, 0.11 + i * 0.21);
      this.inst.define('tyreStack', {
        geo: b.geometry(), mat: e.mat, cutoff: mid, cast: true, colored: true, bucketed: true,
        shadowCutoff: 160,
      });
    }
    // fence post
    {
      const e = m.entry('wood');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.grime(0, 0.30, 0.42);
      b.cyl(0, -0.35, 0, 0, 1.15, 0, 0.055, 0.048, 6, _c1.setRGB(1, 1, 1), false, true);
      this.inst.define('fencePost', {
        geo: b.geometry(), mat: e.mat, cutoff: small, cast: true, colored: true, bucketed: true,
        shadowCutoff: 110,
      });
    }
    // hay bale (round, lying on its side)
    {
      const e = m.entry('roof');
      const b = new RawBuilder(1 / 0.35);
      b.identity();
      _m4.makeRotationZ(Math.PI / 2);
      b.setMatrix(_m4);
      b.cyl(0, -0.62, 0, 0, 0.62, 0, 0.66, 0.66, 12, _c1.setRGB(1, 1, 1), true, true);
      this.inst.define('bale', {
        geo: b.geometry(), mat: e.mat, cutoff: small * 1.4, cast: true, colored: true, bucketed: true,
        shadowCutoff: 190,
      });
    }
    // water trough
    {
      const e = m.entry('rust');
      const b = new RawBuilder(e.uvScale);
      const c = _c1.setRGB(1, 1, 1);
      b.identity();
      b.grime(0, 0.28, 0.38);
      b.box(0, 0.28, 0, 2.1, 0.56, 0.75, c, 0x3f & ~4);
      b.box(0, 0.5, 0, 1.9, 0.06, 0.6, _c2.setRGB(0.28, 0.34, 0.32)); // water
      this.inst.define('trough', {
        geo: b.geometry(), mat: e.mat, cutoff: small, cast: true, colored: true, bucketed: true,
        shadowCutoff: 120,
      });
    }
    // ── verge gully + inspection cover ───────────────────────────────────────
    // Drainage is the detail that says a road was *engineered*. A cutting with
    // no gully anywhere in it is the tell shot 10 was pulled up on. Flush units,
    // so the only thing they cost is a value break in the verge.
    {
      const e = m.entry('render');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      const conc = _c1.setRGB(0.86, 0.86, 0.84);
      const grate = new THREE.Color(0.20, 0.20, 0.21);
      // surround, set 4 cm proud of the verge so it catches the sun as a line
      b.box(0, 0.02, 0, 0.76, 0.13, 0.56, conc);
      b.box(0, 0.075, 0, 0.50, 0.05, 0.34, grate);
      // haunch kerb behind it, and a round inspection cover 1.4 m along
      b.box(0, 0.06, -0.42, 0.80, 0.22, 0.20, _c2.setRGB(0.76, 0.76, 0.74));
      b.lathe([0.30, 0.0, 0.30, 0.045, 0.0, 0.05], 9, grate, 0, 0.02, 1.45);
      this.inst.define('gully', {
        geo: b.geometry(), mat: e.mat, cutoff: small * 0.8, cast: false, colored: true,
        bucketed: true, cell: 300,
      });
    }
    // grandstand seat
    {
      const e = m.entry('metal');
      const b = new RawBuilder(e.uvScale);
      const c = _c1.setRGB(1, 1, 1);
      b.identity();
      b.box(0, 0.20, 0, 0.44, 0.05, 0.40, c);
      b.box(0, 0.36, -0.19, 0.44, 0.34, 0.045, c);
      this.inst.define('seat', {
        geo: b.geometry(), mat: e.mat, cutoff: 1e6, cast: false, colored: true, bucketed: false,
      });
    }
    // lamp head (emissive lens + shroud)
    {
      const e = m.entry('emissive');
      const b = new RawBuilder(1);
      b.identity();
      b.lathe([0.0, 0.0, 0.20, 0.02, 0.24, 0.10, 0.10, 0.16, 0.0, 0.17], 10, _c1.setRGB(1, 1, 1));
      this.inst.define('lampHead', {
        geo: b.geometry(), mat: e.mat, cutoff: 1e6, cast: false, colored: false, bucketed: false,
      });
    }
    // floodlight projector — a rectangular housing whose local +Z is the aim.
    //
    // Defined unconditionally even on circuits that never place one: `define`
    // costs a 44-triangle geometry, `InstancedRegistry.build` skips an archetype
    // with no instances, and a conditional definition here would mean the
    // archetype table differs between circuits — which is the sort of thing that
    // makes a cross-layout prop diff (probe71) unreadable.
    {
      const e = m.entry('floodLens');
      const b = new RawBuilder(1);
      const white = _c1.setRGB(1, 1, 1);
      b.identity();
      // The lens face sits proud at local +Z, the housing behind it. Only the
      // face carries the emissive read at distance, so the box is deliberately
      // shallow — a deep housing would occlude its own lens from the side and
      // the mast would go dark for half the lap.
      b.box(0, 0, 0.10, 0.62, 0.44, 0.03, white);
      b.box(0, 0, -0.06, 0.56, 0.38, 0.28, _c2.setRGB(0.10, 0.11, 0.13));
      this.inst.define('floodHead', {
        geo: b.geometry(), mat: e.mat, cutoff: 1e6, cast: false, colored: true, bucketed: false,
      });
    }

    // ── harbour kinds (street venue). Defined unconditionally like floodHead:
    // an empty kind costs one small geometry and keeps the archetype table
    // identical across circuits, which is what keeps prop diffs readable.
    // `onBuild` captures each built bucket for the heave in `update()`.
    const bob = (amp: number, w: number) => (mesh: THREE.InstancedMesh) => {
      const n = mesh.count;
      const arr = mesh.instanceMatrix.array as Float32Array;
      const baseY = new Float32Array(n);
      const phase = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        baseY[i] = arr[i * 16 + 13];
        phase[i] = (arr[i * 16 + 12] * 0.131 + arr[i * 16 + 14] * 0.173) % TAU;
      }
      this.bobbers.push({ mesh, n, baseY, phase, amp, w });
    };
    // quay bollard — squat cast-iron mushroom
    {
      const e = m.entry('metal');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.grime(0, 0.2, 0.4);
      b.lathe([0.13, 0, 0.115, 0.06, 0.10, 0.44, 0.13, 0.52, 0.10, 0.62, 0.0, 0.70], 9,
        _c1.setRGB(1, 1, 1));
      this.inst.define('bollard', {
        geo: b.geometry(), mat: e.mat, cutoff: small, cast: true, colored: true,
        bucketed: true, shadowCutoff: 90,
      });
    }
    // mooring buoy — origin at the waterline
    {
      const e = m.entry('metal');
      const b = new RawBuilder(e.uvScale);
      b.identity();
      b.lathe([0.0, -0.12, 0.28, 0.0, 0.34, 0.22, 0.24, 0.44, 0.06, 0.55, 0.05, 0.92, 0.0, 0.98], 9,
        _c1.setRGB(1, 1, 1));
      this.inst.define('buoy', {
        geo: b.geometry(), mat: e.mat, cutoff: mid, cast: false, colored: true,
        bucketed: true, cell: 400, onBuild: bob(0.10, 1.9),
      });
    }
    // superyacht — 26 m motor yacht, origin at the waterline, bow along +Z
    {
      const e = m.entry('metal');
      const b = new RawBuilder(e.uvScale);
      // Hull white held WELL under 1.0: pass-02's 1.06 × the metal gain made
      // every moored yacht a clipped white mass — "white ziggurats". 0.88 ×
      // gain still reads gelcoat-white against the sea without blooming.
      const hull = _c1.setRGB(0.88, 0.89, 0.92).clone();
      const dk = new THREE.Color(0.62, 0.50, 0.36);
      const band = new THREE.Color(0.07, 0.09, 0.12);
      b.identity();
      b.grime(0.35, 0.55, 0.3);           // boot-stripe waterline soiling
      const BW = 6.2, midL = 18;
      const zf = -2.5 + midL / 2;         // midbody front
      const stemZ = zf + 7.5;
      const zb = -2.5 - midL / 2;         // stern
      // ── FLARED midbody, not a box: topsides lean outward from a narrower
      // waterline, with a dark antifoul band below the knuckle — hull
      // curvature and the dark hull band the critic asked for.
      const xw0 = BW * 0.42;              // half-beam at the waterline
      const xw1 = BW * 0.4507;            // half-beam at the knuckle (y 0.55)
      const xw2 = BW / 2;                 // half-beam at deck (y 2.4)
      const bandDk = new THREE.Color(0.10, 0.12, 0.15);
      // right side (+X): antifoul band, then flared topsides
      b.face(xw0, -0.6, zf, xw0, -0.6, zb, xw1, 0.55, zb, xw1, 0.55, zf,
        0, 0, midL, 1.15, bandDk);
      b.face(xw1, 0.55, zf, xw1, 0.55, zb, xw2, 2.4, zb, xw2, 2.4, zf,
        0, 0, midL, 1.85, hull);
      // left side (−X)
      b.face(-xw0, -0.6, zb, -xw0, -0.6, zf, -xw1, 0.55, zf, -xw1, 0.55, zb,
        0, 0, midL, 1.15, bandDk);
      b.face(-xw1, 0.55, zb, -xw1, 0.55, zf, -xw2, 2.4, zf, -xw2, 2.4, zb,
        0, 0, midL, 1.85, hull);
      // raked transom: deck edge overhangs the waterline aft
      b.face(xw0, -0.6, zb, -xw0, -0.6, zb, -xw2, 2.4, zb - 0.9, xw2, 2.4, zb - 0.9,
        0, 0, BW, 3.1, hull);
      // bow: two flanks + foredeck closing the dropped +Z face to a stem
      b.face(BW / 2, -0.6, zf, BW / 2, 2.4, zf, 0, 2.6, stemZ, 0, -0.2, stemZ,
        0, 0, 8, 3, hull);
      b.face(-BW / 2, 2.4, zf, -BW / 2, -0.6, zf, 0, -0.2, stemZ, 0, 2.6, stemZ,
        0, 0, 8, 3, hull);
      b.face(BW / 2, 2.4, zf, -BW / 2, 2.4, zf, -0.12, 2.6, stemZ, 0.12, 2.6, stemZ,
        0, 0, 6, 7.5, hull);
      b.grime(null);
      b.box(0, 2.44, -2.5, BW - 0.6, 0.07, midL - 0.6, dk);               // teak deck
      // navy sheer stripe along the gunwale — the nautical read at a glance
      b.box(0, 2.34, -2.5, BW + 0.04, 0.12, midL - 0.2, band);
      // hull glazing band — the long dark window strip modern superyachts
      // carry mid-topside. At 300 m it is the difference between "white slab"
      // and "yacht": a second dark horizontal against the white, between the
      // antifoul line and the sheer stripe.
      b.box(0, 1.52, -3.2, BW * 0.93, 0.30, midL * 0.62, bandDk);
      // ── superstructure. The pass-01 stack was two boxes and the critic saw
      // "HVAC plant rooms" on the skyline: what says YACHT from 400 m is the
      // RAKE — every vertical surface leans, every deck steps back aft.
      const hw2 = (BW - 1.6) / 2;
      b.box(0, 3.25, -5.0, BW - 1.6, 1.6, 11, hull);                       // main house
      b.box(0, 3.30, -5.0, BW - 1.5, 0.65, 10.4, band);                    // glazing band
      // raked windscreen wedge closing the house front
      b.face(-hw2 + 0.2, 2.48, 1.7, hw2 - 0.2, 2.48, 1.7,
        hw2 - 0.55, 4.07, 0.5, -hw2 + 0.55, 4.07, 0.5, 0, 0, 4.4, 2.0, hull);
      b.triFace(hw2 - 0.2, 2.48, 1.7, 0, 0, hw2, 2.48, 0.5, 1.4, 0,
        hw2 - 0.55, 4.07, 0.5, 1.2, 1.7, hull);
      b.triFace(-hw2, 2.48, 0.5, 0, 0, -hw2 + 0.2, 2.48, 1.7, 1.4, 0,
        -hw2 + 0.55, 4.07, 0.5, 0.2, 1.7, hull);
      // upper deck: shorter, stepped aft, its own rake
      const uw = (BW - 2.7) / 2;
      b.box(0, 4.55, -7.0, BW - 2.7, 1.2, 6.5, hull);
      b.box(0, 4.60, -7.0, BW - 2.6, 0.50, 6.0, band);
      b.face(-uw + 0.1, 4.07, -2.7, uw - 0.1, 4.07, -2.7,
        uw - 0.4, 5.17, -3.75, -uw + 0.4, 5.17, -3.75, 0, 0, 3.2, 1.5, hull);
      // radar arch + mast cluster — the skyline silhouette that says "boat"
      b.cyl(BW / 2 - 1.5, 5.2, -9, 0.55, 6.3, -9.4, 0.09, 0.07, 6, hull);
      b.cyl(-(BW / 2 - 1.5), 5.2, -9, -0.55, 6.3, -9.4, 0.09, 0.07, 6, hull);
      b.cyl(-0.6, 6.25, -9.4, 0.6, 6.25, -9.4, 0.07, 0.07, 5, hull, true, true);
      b.cyl(0, 6.3, -9.4, 0, 8.5, -9.6, 0.05, 0.02, 5, hull, false, true);   // main mast
      b.cyl(-0.85, 7.15, -9.5, 0.85, 7.15, -9.5, 0.025, 0.025, 4, hull);     // spreader
      b.lathe([0.0, 0.0, 0.17, 0.07, 0.21, 0.2, 0.17, 0.33, 0.0, 0.4], 8, hull,
        0, 6.55, -9.4);                                                      // radome
      // bow staff — tiny, and it finishes the profile
      b.cyl(0, 2.6, stemZ - 0.15, 0, 3.35, stemZ - 0.3, 0.02, 0.015, 4, hull);
      this.inst.define('superyacht', {
        geo: b.geometry(), mat: e.mat, cutoff: mid * 1.6, cast: true, colored: true,
        bucketed: true, cell: 400, shadowCutoff: 240, onBuild: bob(0.05, 0.8),
      });
    }
    // sailboat — 9.5 m sloop at anchor, furled main on the boom
    {
      const e = m.entry('metal');
      const b = new RawBuilder(e.uvScale);
      const hull = _c1.setRGB(0.89, 0.90, 0.93).clone();
      const sail = new THREE.Color(0.96, 0.94, 0.87);
      b.identity();
      const BW = 2.7, midL = 6.5;
      const zf = -0.4 + midL / 2;
      const stemZ = zf + 3.0;
      b.box(0, 0.42, -0.4, BW, 0.84, midL, hull, 0x3f & ~16);
      b.face(BW / 2, 0.0, zf, BW / 2, 0.84, zf, 0, 0.95, stemZ, 0, 0.1, stemZ,
        0, 0, 3.2, 0.9, hull);
      b.face(-BW / 2, 0.84, zf, -BW / 2, 0.0, zf, 0, 0.1, stemZ, 0, 0.95, stemZ,
        0, 0, 3.2, 0.9, hull);
      b.face(BW / 2, 0.84, zf, -BW / 2, 0.84, zf, -0.06, 0.95, stemZ, 0.06, 0.95, stemZ,
        0, 0, 2.7, 3.0, hull);
      b.box(0, 1.05, -1.0, BW - 0.9, 0.45, 3.2, hull);                    // coachroof
      b.cyl(0, 0.85, 0.8, 0, 11.6, 0.8, 0.07, 0.03, 6, hull, false, true); // mast
      b.cyl(0, 1.95, 0.8, 0, 1.85, -2.6, 0.05, 0.04, 5, hull, false, true); // boom
      b.cyl(0, 2.08, 0.65, 0, 1.98, -2.45, 0.09, 0.07, 5, sail);          // furled main
      b.cyl(0, 11.5, 0.8, 0, 1.0, stemZ - 0.2, 0.012, 0.012, 3, hull);    // forestay
      this.inst.define('sailboat', {
        geo: b.geometry(), mat: e.mat, cutoff: mid, cast: true, colored: true,
        bucketed: true, cell: 400, shadowCutoff: 160, onBuild: bob(0.09, 1.3),
      });
    }
  }

  // ───────────────────────────────────────── guardrail

  private buildGuardrail() {
    const N = this.frames.length;
    const bMetal = this.merger.get('galv');
    const normR = profileNormals(W_PROFILE);
    const arcR = profileArc(W_PROFILE);
    const mirrored = mirrorProfile(W_PROFILE);
    const normL = profileNormals(mirrored);
    const arcL = profileArc(mirrored);

    // Per-frame rust/damage terms. Precomputed so `sweep` stays branch-light and
    // posts/dents agree with the rail.
    const rust = new Float32Array(N);
    const dent = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const s = this.frames[i].s;
      rust[i] = clamp(Math.sin(s * 0.031) * 0.5 + 0.5, 0, 1) * clamp(Math.sin(s * 0.0071 + 1.3) * 0.7 + 0.5, 0, 1);
      // Impact dents: magnitude only. `railRun` pushes them *away* from the
      // carriageway, which is the direction a car actually deforms a rail.
      const hit = this.rng.next();
      dent[i] = hit > 0.972 ? this.rng.range(0.02, 0.075) : 0;
    }
    // spread each dent over ±2 frames so it reads as a deformation, not a spike
    const dentS = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      let v = 0;
      for (let d = -2; d <= 2; d++) v += dent[(i + d + N) % N] * (1 - Math.abs(d) / 3);
      dentS[i] = v;
    }

    const galv = new THREE.Color();
    const tintFor = (i: number, out: THREE.Color) => {
      const r = rust[i];
      // The galvanised material now carries the spangle, the scratch normal and
      // the oxide roughness, so the vertex colour is pure per-run variation:
      // ~1.0 clean, drifting to iron oxide where the coating has failed.
      galv.setRGB(1.0, 1.0, 1.0).lerp(_c2.setRGB(0.66, 0.40, 0.26), r * 0.75);
      // Capped at 1.0: with the old 0.93 + 0.11 the crest of a sunlit panel ran
      // albedo × 1.04 × the 1.10 profile shade and clipped flat white.
      const v = 0.92 + 0.08 * Math.sin(i * 1.7) * (1 - r * 0.5);
      return out.copy(galv).multiplyScalar(v);
    };

    // Per-profile-vertex shading: road film darkens the lower flange, the two
    // crests stay bright. This is what makes the W section legible at speed.
    const shadeFor = (prof: number[]) => {
      const np = prof.length / 2;
      const sh = new Float32Array(np);
      for (let j = 0; j < np; j++) {
        const y = prof[j * 2 + 1];
        // 0.66..0.96, never past 1: the corrugation still reads (crest vs flange
        // is a 45 % step) but the crest can no longer push the albedo over white.
        sh[j] = 0.66 + 0.30 * smoothstep(-RAIL_HALF, RAIL_HALF * 0.55, y);
      }
      return sh;
    };
    const shadeR = shadeFor(W_PROFILE);
    const shadeL = shadeFor(mirrored);

    for (const side of [-1, 1] as const) {
      const bit = side < 0 ? 1 : 2;
      // The W-beam's corrugated face must point at the carriageway. The rail on
      // +lateral has its traffic face looking along −x in profile space → use the
      // mirrored section there, and the raw one on the other side. This is a
      // statement about profile space, not about the world, so it is unaffected
      // by which world direction `f.r` points in.
      const prof = side > 0 ? mirrored : W_PROFILE;
      const norm = side > 0 ? normL : normR;
      const arc = side > 0 ? arcL : arcR;
      const shade = side > 0 ? shadeL : shadeR;
      let i = 0;
      while (i < N) {
        if (!(this.railMask[i] & bit)) { i++; continue; }
        let j = i;
        while (j < N && (this.railMask[j] & bit)) j++;
        this.railRun(bMetal, i, j - 1, side, prof, norm, arc, tintFor, dentS, shade);
        // Collider: the beam face, i.e. the carriageway side of the rail (0.083 is
        // the W section's depth from the spine to its crests). An Armco run is the
        // barrier the player hits most, and it flexes — 0.38 restitution, not the
        // 0.45 of a concrete wall.
        this.pushBarrierRun(i, j - 1, side, RAIL_OFFSET - 0.083, RAIL_TOP + RAIL_HALF, 0.38);
        i = j;
      }
    }
  }

  private railRun(
    b: RawBuilder, i0: number, i1: number, side: -1 | 1,
    prof: number[], norm: number[], arc: number[],
    tint: (i: number, out: THREE.Color) => THREE.Color,
    dent: Float32Array,
    shade: Float32Array,
  ) {
    const ramp = 3;               // frames over which a terminal ramps into the ground
    const n = i1 - i0 + 1;

    // Bake the lateral offset and the terminal ramp into the frame positions, so
    // the rail tracks a *varying* half-width instead of drifting onto the tarmac.
    const framesLocal: Frame[] = [];
    const railY: number[] = [];
    for (let i = i0; i <= i1; i++) {
      const f = this.frames[i];
      const lat = side * (f.hw + RAIL_OFFSET);
      // A rail that stops in mid-air is the most common tell of a procedural
      // circuit; real terminals ramp down and bury themselves.
      const edge = Math.min(i - i0, i1 - i) / ramp;
      const drop = edge < 1 ? -(1 - edge) * 0.62 : 0;
      framesLocal.push({
        p: new THREE.Vector3(
          f.p.x + f.r.x * lat + f.u.x * drop,
          f.p.y + f.r.y * lat + f.u.y * drop,
          f.p.z + f.r.z * lat + f.u.z * drop,
        ),
        t: f.t, r: f.r, u: f.u, hw: f.hw, k: f.k, s: f.s,
      });
      railY.push(f.p.y + drop + RAIL_TOP);
    }

    sweep(b, framesLocal, 0, n - 1, prof, norm, arc,
      0, RAIL_TOP - RAIL_HALF, (li, out) => tint(i0 + li, out),
      // Dents translate the whole section away from the carriageway — that is how
      // a rail actually deforms when a car loads it.
      (li, _j) => dent[i0 + li] * side, true, shade,
      // Road film climbs the beam from the verge up: darkest at the lower flange,
      // clean by the top crest.
      (li) => this.frames[i0 + li].p.y, 1.0, 0.30);

    // posts, spacer blocks, soil collars, reflector tabs
    const delStep = Math.max(2, Math.round(this.cfg.delineatorStep / FRAME_STEP));
    const reflect = new THREE.Color();
    for (let k = 0; k < n; k++) {
      const i = i0 + k;
      const f = this.frames[i];
      const px = framesLocal[k].p.x, pz = framesLocal[k].p.z;
      const top = railY[k];
      const beamY = top - RAIL_HALF;              // beam centre
      const groundY = this.terrainAt(px, pz);
      // Posts are driven, so the foot sits well *below* grade whatever the verge
      // is doing; the beam stays level and the exposed length varies. 0.4 m of
      // buried post is free (it is hidden) and it guarantees that terrain
      // undulation between samples can never leave a post in the air.
      const footY = Math.min(groundY, f.p.y + 0.1) - 0.4;
      const h = Math.max(0.55, beamY - footY);
      const yaw = Math.atan2(f.t.x, f.t.z);
      _m4.makeRotationY(yaw);
      _m4b.makeScale(1, h, 1);                    // prototype spans y ∈ [−1, 0]
      _m4.multiply(_m4b);
      _m4.setPosition(px, beamY, pz);
      tint(i, _c1);
      this.inst.push('railPost', _m4, _c1);

      // spacer block + bolts, facing the carriageway
      this.basis(_m4, px, beamY, pz, -side * f.r.x, 0, -side * f.r.z);
      this.inst.push('railHead', _m4, _c1);

      // Displaced soil collar where the post enters the verge — without it the
      // post reads as dropped onto the grass rather than driven through it.
      // Instanced (see `railCollar` in `defineInstances`) rather than merged:
      // as merged geometry it was 66,640 triangles of mud ring inside a batch
      // that never culled and cast into every cascade.
      if ((k & 1) === 0) {
        const gy = Math.min(groundY, f.p.y + 0.1);
        this.yawBasis(_m4, px, gy, pz, yaw + k * 0.7);
        this.inst.push('railCollar', _m4);
      }

      if (k % delStep === 0 && k > 1 && k < n - 2) {
        // Tab stands proud of the beam top on the traffic side, canted back down
        // the road: that is the orientation that returns light to a headlight.
        const inX = -side * f.r.x, inZ = -side * f.r.z;
        _v1.set(inX * 0.42 - f.t.x * 0.90, 0.05, inZ * 0.42 - f.t.z * 0.90).normalize();
        this.basis(_m4, px + inX * 0.055, top + 0.115, pz + inZ * 0.055, _v1.x, _v1.y, _v1.z);
        // Nearside white, offside amber. `side < 0` is now the visual LEFT (the
        // nearside for left-hand traffic) because `f.r` is the true visual right;
        // this test was `side > 0` while `f.r` was the visual left, so the colours
        // stay on the same physical verges as before.
        if (side < 0) reflect.setRGB(1.5, 1.5, 1.45); else reflect.setRGB(1.6, 0.95, 0.22);
        this.inst.push('delineator', _m4, reflect);
        // short bracket standing the tab off the top of the beam
        b.identity();
        b.cyl(px + inX * 0.05, top - 0.05, pz + inZ * 0.05,
          px + inX * 0.055, top + 0.05, pz + inZ * 0.055, 0.017, 0.017, 4, _c2.setRGB(0.38, 0.39, 0.38));
      }
    }
  }
  // ───────────────────────────────────────── verge marker posts

  /**
   * Guide posts down both verges — the object that furnishes a road corridor.
   *
   * Spacing is rule-based, not random: ~`guideStep` on the open, tightening to a
   * third of that round the outside of a corner, exactly as a real highway
   * authority spaces them. Where a guardrail is already up, the rail's own
   * reflector tabs do the job and the posts stand down.
   *
   * This is the fix for "the world is undressed": at 150 km/h a marker every
   * 12–40 m is the thing that gives the frame rhythm, scale and depth.
   */
  private buildGuidePosts() {
    const L = this.len;
    const sStart = this.startS();
    const base = this.cfg.guideStep;
    const white = new THREE.Color(1.5, 1.5, 1.45);
    const amber = new THREE.Color(1.6, 0.95, 0.22);
    const body = new THREE.Color();
    const rng = new RNG(0x9d5e11);

    for (const side of [-1, 1] as const) {
      const bit = side < 0 ? 1 : 2;
      // stagger the two sides so the corridor doesn't read as a ladder
      let s = side < 0 ? base * 0.5 : 0;
      for (let guard = 0; guard < 6000 && s < L; guard++) {
        const i = this.frameAt(s);
        const f = this.frames[i];
        const k = Math.abs(f.k);
        const outside = Math.sign(f.k) !== side;
        let step = base;
        if (k > 1 / 60) step = base * (outside ? 0.30 : 0.58);
        else if (k > 1 / 150) step = base * (outside ? 0.46 : 0.74);
        else if (k > 1 / 340) step = base * 0.80;
        const sNow = s;
        s += step;

        if (this.railMask[i] & bit) continue;
        // the start complex is walled, grandstanded and coned; posts there clip
        if (Math.abs(((sNow - sStart + L * 1.5) % L) - L * 0.5) < 108) continue;
        // the inside of a hairpin is marshals' cones, not marker posts
        if (k > 1 / 70 && !outside) continue;

        // 1.6 m outboard of the tarmac edge — the back of the hard strip, which
        // is where a highway authority actually puts them.
        const mOut = 1.6;
        const lat = side * (f.hw + mOut);
        const px = f.p.x + f.r.x * lat, pz = f.p.z + f.r.z * lat;
        const tY = this.terrainAt(px, pz);
        // The surface the post stands on here is the road agent's own shoulder
        // ribbon, which is *above* the graded terrain (the terrain is graded to
        // the lowest point of the whole cross-section). Basing the post on raw
        // terrain buries it; basing it on the crown floats it.
        const est = this.shoulderY(i, mOut);
        // Bridge decks and viaducts: the ribbon is there but there is no verge
        // under it, and a marker post standing in a void is worse than none.
        if (tY < this.vergeDatum(i) - 2.2) continue;
        // Cut faces and the lip of a bank.
        if (tY > est + 1.0) continue;
        const gy = Math.max(tY, est - 0.05);

        const yaw = Math.atan2(f.t.x, f.t.z);
        this.yawBasis(_m4, px, gy, pz, yaw + rng.range(-0.05, 0.05));
        const w = 0.90 + rng.range(-0.12, 0.14);
        body.setRGB(w, w * 0.99, w * 0.95);
        this.inst.push('guidePost', _m4, body);

        // reflector on the head, facing back down the road and canted inboard
        const inX = -side * f.r.x, inZ = -side * f.r.z;
        _v1.set(inX * 0.38 - f.t.x * 0.92, 0.04, inZ * 0.38 - f.t.z * 0.92).normalize();
        // stood 4 cm clear of the post's front face so the plate never z-fights
        this.basis(_m4, px + inX * 0.015 - f.t.x * 0.042, gy + 0.955,
          pz + inZ * 0.015 - f.t.z * 0.042, _v1.x, _v1.y, _v1.z);
        // nearside (visual left, now `side < 0`) white, offside amber — see railRun
        this.inst.push('delineator', _m4, side < 0 ? white : amber);
      }
    }
  }

  // ───────────────────────────────────────── telegraph line

  /**
   * Timber pole line, rebuilt after pass 02.
   *
   * The previous version was a continuous loop that shadowed the whole 9 km lap
   * at a constant ~30 m offset, hung its wires at a fixed height above each
   * pole's own ground, and drew them as opaque near-black `LineSegments`. Three
   * separate failures came out of that:
   *
   *  - a 1 px line has no perspective. At 800 m a real 8 mm conductor is far
   *    below a pixel and simply is not there, but a LineSegment is still a full
   *    pixel of solid ink, so the run parallel to the road painted a hard
   *    horizontal slash across the entire dawn vista at eye level.
   *  - interpolating height between pole tops means the chord cuts straight
   *    through any ground that bulges between them — the "wire passes through
   *    the hillside" in the noon shot.
   *  - a parabola whose depth is a fixed fraction of the span looks like a loop
   *    of rope when adjacent spans differ in length.
   *
   * So: three discrete runs of 450–700 m instead of a lap-long loop, set back
   * 46–72 m, attachment height raised per span until a terrain sweep clears
   * 6.2 m everywhere, a true catenary between tops, and a view-distance fade in
   * the wire shader. The fade is strictly better than the static "cull anything
   * within 15° of the horizon from the racing line" the review asked for: it
   * kills the same slash from *every* camera, including the elevated vista and
   * the cockpit, while leaving the near spans that actually read as wires.
   */
  private buildTelegraph() {
    if (!this.cfg.telegraph) return;
    const L = this.len;
    const rng = new RNG(0x7e1e69);

    // ── three authored runs, each one road crossing plus a tail either side ──
    const runs: { s0: number; s1: number; side: -1 | 1; cross: number }[] = [
      { s0: L * 0.045, s1: L * 0.045 + Math.min(660, L * 0.11), side: 1, cross: 0.42 },
      { s0: L * 0.235, s1: L * 0.235 + Math.min(600, L * 0.10), side: -1, cross: 0.55 },
      { s0: L * 0.44, s1: L * 0.44 + Math.min(560, L * 0.095), side: -1, cross: 0.30 },
      { s0: L * 0.755, s1: L * 0.755 + Math.min(470, L * 0.085), side: 1, cross: 0.66 },
      // Two more runs. Four covered ~22 % of a 9.6 km lap, which is why the only
      // linear infrastructure in the whole of pass 03 was a single pole in shot
      // 01. Six covers ~34 %. Still discrete runs with the distance fade, so the
      // pass-02 "hard horizontal slash across the vista" cannot come back.
      { s0: L * 0.335, s1: L * 0.335 + Math.min(520, L * 0.09), side: 1, cross: 0.48 },
      { s0: L * 0.885, s1: L * 0.885 + Math.min(430, L * 0.08), side: -1, cross: 0.38 },
    ];

    interface Pole { x: number; y: number; z: number; ex: number; ez: number; run: number }
    const poles: Pole[] = [];
    const pcol = new THREE.Color();

    for (let ri = 0; ri < runs.length; ri++) {
      const run = runs[ri];
      const span = run.s1 - run.s0;
      if (span < 120) continue;
      // Anchor points: the line marches along the corridor at a 46–72 m set-back
      // (well outside the 15 m the old one used) and swaps sides once, mid-run.
      const sCross = run.s0 + span * run.cross;
      const anchors: THREE.Vector3[] = [];
      const latAt = (s: number, side: number) => {
        const f = this.frames[this.frameAt(s)];
        return side * (f.hw + 46 + 18 * (0.5 + 0.5 * Math.sin(s * 0.0026 + ri)));
      };
      const pushAnchor = (s: number, side: number) => {
        const f = this.frames[this.frameAt(s)];
        const lat = latAt(s, side);
        const x = f.p.x + f.r.x * lat, z = f.p.z + f.r.z * lat;
        anchors.push(new THREE.Vector3(x, this.terrainAt(x, z), z));
      };
      for (let s = run.s0; s < sCross - 40; s += 150) pushAnchor(s, run.side);
      // the crossing: one pole either side of the carriageway, 16 m apart in s
      {
        const f = this.frames[this.frameAt(sCross)];
        for (const [ds, side] of [[-8, run.side], [8, -run.side]] as const) {
          const lat = side * (f.hw + 11.5);
          const fc = this.frames[this.frameAt(sCross + ds)];
          const x = fc.p.x + fc.r.x * lat, z = fc.p.z + fc.r.z * lat;
          anchors.push(new THREE.Vector3(x, this.terrainAt(x, z), z));
        }
      }
      for (let s = sCross + 40; s <= run.s1; s += 150) pushAnchor(s, -run.side);
      if (anchors.length < 3) continue;

      for (let a = 0; a < anchors.length - 1; a++) {
        const p0 = anchors[a], p1 = anchors[a + 1];
        const dx = p1.x - p0.x, dz = p1.z - p0.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 6) continue;
        const n = Math.max(1, Math.round(dist / 54));
        const yaw = Math.atan2(dx, dz);
        const ex = Math.cos(yaw), ez = -Math.sin(yaw);   // pole local +X in world
        const last = a === anchors.length - 2;
        const ux = dx / dist, uz = dz / dist;
        for (let k = 0; k <= (last ? n : n - 1); k++) {
          const t = k / n;
          let x = p0.x + dx * t, z = p0.z + dz * t;
          // Crest-snap: slide the pole along the run to the highest ground
          // within ±22 m. A utility puts its poles *on* the ridges precisely so
          // the span never has to cross one — doing the same here is what stops
          // wires cutting through hillsides, and unlike lifting the span it
          // keeps every conductor pinned to its insulator.
          if (k > 0 && !(last && k === n)) {
            let bh = -1e9, bx = x, bz = z;
            for (const o of [-22, -11, 0, 11, 22]) {
              const qx = x + ux * o, qz = z + uz * o;
              const hh = this.terrainAt(qx, qz);
              if (hh > bh && this.distToRoad2(qx, qz, 40) >= 11 * 11) { bh = hh; bx = qx; bz = qz; }
            }
            x = bx; z = bz;
          }
          // never plant one on the tarmac, whatever the route solver did
          if (this.distToRoad2(x, z, 40) < 11 * 11) continue;
          const y = this.terrainAt(x, z);
          this.yawBasis(_m4, x, y, z, yaw);
          const w = 0.94 + rng.range(-0.1, 0.1);
          pcol.setRGB(w, w * 0.96, w * 0.92);
          this.inst.push('telegraphPole', _m4, pcol);
          this.inst.push('insulators', _m4);
          poles.push({ x, y, z, ex, ez, run: ri });
        }
      }
    }
    if (poles.length < 2) return;

    // ── wires: true catenary, terrain-clearance corrected ────────────────────
    const pts: number[] = [];
    const OFF = [-0.78, -0.26, 0.26, 0.78];
    const LOWER = [-0.46, 0.46];
    const ATT = 8.29, ATT2 = 7.16;
    const SUB = 8;
    // UK LV practice: 5.2 m over open ground, 5.8 m over a carriageway. 5.6 m
    // leaves a nominal 54 m span at its full natural sag on flat ground and
    // only tensions where the profile actually demands it.
    const MIN_CLEAR = 5.6;
    for (let i = 0; i < poles.length - 1; i++) {
      const a = poles[i], b2 = poles[i + 1];
      if (a.run !== b2.run) continue;                  // never bridge two runs
      const span = Math.hypot(b2.x - a.x, b2.z - a.z);
      if (span > 130 || span < 4) continue;

      // Catenary: y = c·cosh((u − u0)/c) with the ends pinned. For the shallow
      // sags a distribution line actually runs, solving for `c` from the sag
      // ratio and evaluating the curve directly is both exact and cheaper than
      // iterating — and unlike a parabola it keeps the same *shape* whatever
      // the span, which is what stopped the old one reading as slack rope.
      const sagRatio = 0.021;
      const cCat = span / (8 * sagRatio);              // c ≈ H/w for small sag
      const halfU = span / 2;
      const coshHalf = Math.cosh(halfU / cCat);
      const dip = (u: number) => cCat * (coshHalf - Math.cosh((u - halfU) / cCat));

      // Clearance sweep. The ends stay pinned to the insulators, so the only
      // free variable is how much sag we can afford: tension the span until it
      // clears, and if even a dead-straight chord fouls the ground, drop this
      // span's conductors rather than run them through a hill.
      let allow = 1;
      let fouled = false;
      for (let k = 1; k < SUB; k++) {
        const t = k / SUB;
        const gx = a.x + (b2.x - a.x) * t, gz = a.z + (b2.z - a.z) * t;
        const chord = (a.y + ATT2) + ((b2.y + ATT2) - (a.y + ATT2)) * t;
        // Over the carriageway the datum is the tarmac, not the ground under an
        // embankment — otherwise a crossing span clears the field either side
        // and passes through the windscreen in the middle.
        let floor = this.terrainAt(gx, gz);
        const d2 = this.distToRoad2(gx, gz, 60);
        if (d2 < 52 * 52 && this.nearIdx >= 0) {
          floor = Math.max(floor, this.frames[this.nearIdx].p.y);
        }
        const room = chord - (floor + MIN_CLEAR);
        if (room <= 0) { fouled = true; break; }
        const d = dip(t * span);
        if (d > 1e-4) allow = Math.min(allow, room / d);
      }
      if (fouled) continue;
      const slack = clamp(allow, 0, 1);

      for (let band = 0; band < 2; band++) {
        const offs = band === 0 ? OFF : LOWER;
        const att = band === 0 ? ATT : ATT2;
        for (const o of offs) {
          const ax = a.x + a.ex * o, az = a.z + a.ez * o, ay = a.y + att;
          const bx = b2.x + b2.ex * o, bz = b2.z + b2.ez * o, by = b2.y + att;
          let px = ax, py = ay, pz = az;
          for (let k = 1; k <= SUB; k++) {
            const t = k / SUB;
            const qx = ax + (bx - ax) * t, qz = az + (bz - az) * t;
            const qy = ay + (by - ay) * t - dip(t * span) * slack;
            pts.push(px, py, pz, qx, qy, qz);
            px = qx; py = qy; pz = qz;
          }
        }
      }
    }
    if (!pts.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    g.computeBoundingSphere();
    this.geos.push(g);
    // Weathered aluminium-grey, not ink: a real conductor against a bright sky
    // is a mid value, and near-black is what made the old line read as a bar.
    // An 8 mm conductor is sub-pixel past ~120 m; hold it to 90 m and let it go
    // so it can never draw a hard line across the horizon.
    const mat = wireMaterial(0x4a463e, 0.62, 90, 235, 'tele');
    this.mats.disposables.push(mat);
    const ls = new THREE.LineSegments(g, mat);
    ls.name = 'props.telegraphWires';
    ls.matrixAutoUpdate = false;
    ls.renderOrder = 1;
    this.object.add(ls);
  }

  // ───────────────────────────────────────── roadside furniture

  /**
   * Sign board: two coplanar quads (front cell + shape-matched galvanised back)
   * plus a post pushed to the metal instancer. Alpha on the atlas defines the
   * silhouette, so a triangle and a circle cost exactly one quad each.
   */
  private addSignBoard(
    front: CellName, back: CellName, s: number, side: -1 | 1,
    size: number, centreY: number, lateralExtra = 0, toeIn = 0.14,
  ) {
    const i = this.frameAt(s);
    const f = this.frames[i];
    // 2.4 m of verge everywhere on the lap, except inside the start-line
    // keep-clear volume — the km-0 marker post landed 2.4 m off the tarmac edge
    // right on the line, in the first frame of the game. `startClearLat` is a
    // no-op anywhere else. The board is `size` wide about the post, so its
    // nearest face is size/2 inboard of the origin.
    const lateral = side * this.startClearLat(s, f.hw + 2.4 + lateralExtra, size / 2 + 0.06);
    const px = f.p.x + f.r.x * lateral, pz = f.p.z + f.r.z * lateral;
    // Floor the probe on the MEASURED verge datum, not on the road crown: the
    // crown is 0.65–1.85 m above the verge here, so the old `f.p.y − 1.2` floor
    // lifted every sign on a banked corner clear of the ground it stands on.
    const groundY = Math.max(this.terrainAt(px, pz), this.vergeDatum(i) - 1.0);
    const y = groundY + centreY;
    // face back down the road, toed in towards the carriageway
    _v2.copy(f.t).multiplyScalar(-1).applyAxisAngle(_up, -side * toeIn).normalize();

    const b = this.merger.get('sign');
    const h = size / 2;
    const white = _c1.setRGB(1, 1, 1);

    this.basis(_m4, px, y, pz, _v2.x, 0, _v2.z);
    b.setMatrix(_m4);
    cellUV(CELL[front], _uvr);
    b.face(-h, -h, 0, h, -h, 0, h, h, 0, -h, h, 0, _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, white);
    // back plate, mirrored in u so the stiffener lines up
    cellUV(CELL[back], _uvr);
    b.face(h, -h, -0.035, -h, -h, -0.035, -h, h, -0.035, h, h, -0.035,
      _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, _c2.setRGB(0.85, 0.87, 0.88));

    // post(s): galvanised tube from ground to the board
    const bm = this.merger.get('galv');
    bm.setMatrix(_m4);
    // Grime datum is in the post's own local space: the basis has no scale, so
    // local −centreY is exactly ground level.
    bm.grime(y - centreY, 0.45, 0.45);
    const postR = size > 1.0 ? 0.05 : 0.038;
    const nPosts = size > 1.1 ? 2 : 1;
    for (let k = 0; k < nPosts; k++) {
      const ox = nPosts === 1 ? 0 : (k === 0 ? -size * 0.28 : size * 0.28);
      bm.cyl(ox, -centreY - 0.25, -0.045, ox, h - 0.05, -0.045, postR, postR, 7,
        _c1.setRGB(0.98, 0.99, 1.0), false, true);
    }
    bm.grime(null);
    return { x: px, y, z: pz };
  }

  private buildRoadsideFurniture() {
    const L = this.len;

    // ── corner-warning signs + chevrons ─────────────────────────────────────
    // Rank corners: only the ones that actually catch a driver out get signed,
    // otherwise the circuit turns into a forest of triangles.
    const ranked = this.corners.slice().sort((a, b) => a.radius - b.radius);
    // 10 signed corners on a 9.6 km lap left most bends bare. 16 is still well
    // short of "a triangle every 100 m" and it means every bend a driver has to
    // brake for now carries a board.
    const signed = ranked.slice(0, Math.min(ranked.length, 16));

    for (const c of signed) {
      // Radii here are post-SCALE metres: the circuit's tightest corner is ~65 m
      // and its fastest sweeper ~800 m. The old thresholds (55 / 34 / 90) were
      // written against the pre-scale authored radii, so *no* corner on the lap
      // ever qualified for a distance board, an advisory plate or a chevron —
      // which is a large part of why the corridor read as unfurnished.
      const tight = c.radius < 300;
      const warn: CellName = c.radius < 120
        ? (c.k > 0 ? 'warnRight' : 'warnLeft')
        : (this.rng.bool(0.25) ? 'warnDouble' : (c.k > 0 ? 'warnRight' : 'warnLeft'));
      // warning triangle 55 m before the turn-in, on the driver's right
      this.addSignBoard(warn, 'backTri', c.s0 - 55, 1, 0.98, 2.05);
      if (tight) {
        // advisory speed under it
        this.addSignBoard(c.entrySpeed * 3.6 < 70 ? 'speed50' : 'speed80', 'backCircle',
          c.s0 - 53.5, 1, 0.7, 1.25, 0.05);
        // distance boards
        this.addSignBoard('dist100', 'backSquare', c.s0 - 100, 1, 0.8, 1.5);
        this.addSignBoard('dist50', 'backSquare', c.s0 - 50, 1, 0.8, 1.5);
      }

      // Chevron boards round the outside of the arc. 300 m caught only the
      // hairpins; a 420 m bend is still a signed bend in the real world and the
      // chevron run is the one prop that makes a corner readable from 200 m out.
      if (c.radius < 420) {
        const side = c.outside;
        const cell: CellName = side < 0 ? 'chevronR' : 'chevronL';
        const arcLen = (c.s1 - c.s0 + L) % L;
        const n = clamp(Math.round(arcLen / 13), 3, 9);
        for (let k = 0; k <= n; k++) {
          const s = c.s0 + (arcLen * k) / n;
          // No chevron boards inside the start complex. A 1.1 m board 3 m off the
          // tarmac edge is inside the start-line keep-clear volume, and pushing it
          // out to clear the volume would leave a corner marker 8.6 m from the
          // road where it marks nothing. Real circuits do not chevron a pit
          // straight either; the same suppression already applies to marshal
          // posts. One corner on this lap runs close enough to matter.
          const dsc = this.startDs(s);
          if (dsc > KC_S0 - 6 && dsc < KC_S1 + 6) continue;
          const i = this.frameAt(s);
          const f = this.frames[i];
          const lateral = side * (f.hw + 3.0);
          const px = f.p.x + f.r.x * lateral, pz = f.p.z + f.r.z * lateral;
          const gy = Math.max(this.terrainAt(px, pz), this.vergeDatum(i) - 0.8);
          // chevrons face the *approaching* car, so aim them at a point 40 m back
          const back = this.frames[(i - Math.round(40 / FRAME_STEP) + this.frames.length * 2) % this.frames.length];
          _v2.set(back.p.x - px, 0, back.p.z - pz).normalize();
          const b = this.merger.get('sign');
          this.basis(_m4, px, gy + 1.05, pz, _v2.x, 0, _v2.z);
          b.setMatrix(_m4);
          cellUV(CELL[cell], _uvr);
          b.face(-0.55, -0.55, 0, 0.55, -0.55, 0, 0.55, 0.55, 0, -0.55, 0.55, 0,
            _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, _c1.setRGB(1, 1, 1));
          cellUV(CELL.backSquare, _uvr);
          b.face(0.55, -0.55, -0.03, -0.55, -0.55, -0.03, -0.55, 0.55, -0.03, 0.55, 0.55, -0.03,
            _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, _c2.setRGB(0.8, 0.82, 0.83));
          const bm = this.merger.get('galv');
          bm.setMatrix(_m4);
          bm.grime(gy, 0.4, 0.45);
          bm.cyl(-0.3, -1.05, -0.05, -0.3, -0.5, -0.05, 0.035, 0.035, 6, _c1.setRGB(0.96, 0.98, 1.0));
          bm.cyl(0.3, -1.05, -0.05, 0.3, -0.5, -0.05, 0.035, 0.035, 6, _c1.setRGB(0.96, 0.98, 1.0));
          bm.grime(null);
        }
      }
    }

    // ── km marker posts every 200 m, alternating sides ───────────────────────
    for (let s = 0; s < L; s += 200) {
      const side: -1 | 1 = ((s / 200) & 1) ? -1 : 1;
      this.addSignBoard('kmPost', 'backSquare', s, side, 0.42, 0.72, 0.4, 0.05);
    }

    // ── straight-line speed limit repeaters ─────────────────────────────────
    for (let k = 0; k < 4; k++) {
      const s = (L * (k + 0.5)) / 4;
      if (this.corners.some((c) => Math.abs(((c.s - s + L * 1.5) % L) - L * 0.5) < 60)) continue;
      this.addSignBoard('speed80', 'backCircle', s, 1, 0.72, 1.9);
    }

    // ── village name board on the approach to the cluster ────────────────────
    this.addSignBoard('village', 'backSquare', this.villageS() - 90, 1, 1.1, 1.5);

    // ── marshal posts at every signed corner ────────────────────────────────
    // A manned post on the outside of each turn: the human-presence cue the
    // circuit had none of, and a hard scale reference next to the barrier.
    const sStart = this.startS();
    for (const c of signed) {
      const side = c.outside;
      // just past the apex, where a marshal actually stands
      const s = c.s + ((c.s1 - c.s + L) % L) * 0.35;
      if (Math.abs(((s - sStart + L * 1.5) % L) - L * 0.5) < 90) continue;
      const fi = this.frameAt(s);
      const f = this.frames[fi];
      const lat = side * (f.hw + 6.8);
      const px = f.p.x + f.r.x * lat, pz = f.p.z + f.r.z * lat;
      const gy = this.terrainAt(px, pz);
      const est = this.vergeDatum(fi);
      if (gy < est - 1.8 || gy > est + 3.2) continue;        // no post left hanging
      // the shelter opens onto the track (local +Z faces the carriageway)
      this.basis(_m4, px, gy, pz, -side * f.r.x, 0, -side * f.r.z);
      this.inst.push('marshalPost', _m4, _c1.setRGB(1, 1, 1));
    }

    // ── catch fencing at the fastest corner ─────────────────────────────────
    if (this.cfg.catchFence && this.corners.length) {
      const fastest = this.corners.slice().sort((a, b) => b.entrySpeed - a.entrySpeed)[0];
      this.buildCatchFence(fastest);
    }

    this.buildDrainage();
  }

  /**
   * Highway drainage: gullies down the cut side of the corridor and a concrete
   * culvert headwall wherever the road profile bottoms out.
   *
   * "Shot 10 is a road in a cutting with two bare earth banks and no drainage
   * channel." Correct, and it is the cheapest of all the missing layers: a
   * gully every 55 m is one flush instance, and the headwalls are ~10 small
   * masses at the sag points where the water actually has to cross.
   */
  private buildDrainage() {
    const L = this.len;
    const N = this.frames.length;
    const grey = new THREE.Color(0.95, 0.95, 0.93);

    // ── gullies down whichever side is in cut ───────────────────────────────
    for (let s = 0; s < L; s += 55) {
      const i = this.frameAt(s);
      const f = this.frames[i];
      // The side the ground climbs is the side the water runs to.
      const dl = this.sideHeight(i, -1, f.hw + 8) - f.p.y;
      const dr = this.sideHeight(i, 1, f.hw + 8) - f.p.y;
      const side: -1 | 1 = dl > dr ? -1 : 1;
      if (Math.max(dl, dr) < 1.0) continue;              // not a cutting
      const mOut = 2.4;
      const lat = side * (f.hw + mOut);
      const gx = f.p.x + f.r.x * lat, gz = f.p.z + f.r.z * lat;
      if (this.terrainAt(gx, gz) < this.vergeDatum(i) - 2.2) continue;   // bridge deck
      const gy = Math.max(this.terrainAt(gx, gz), this.shoulderY(i, mOut));
      this.yawBasis(_m4, gx, gy, gz, Math.atan2(f.t.x, f.t.z));
      this.inst.push('gully', _m4, grey);
    }

    // ── culvert headwalls at the sag points of the road profile ─────────────
    const W = Math.max(4, Math.round(70 / FRAME_STEP));
    const bc = this.merger.get('render');
    const dark = new THREE.Color(0.16, 0.16, 0.15);
    let last = -1e9;
    for (let i = 0; i < N; i++) {
      const y = this.frames[i].p.y;
      let isMin = true;
      for (let d = -W; d <= W; d += 2) {
        if (this.frames[(i + d + N * 2) % N].p.y < y - 0.02) { isMin = false; break; }
      }
      if (!isMin) continue;
      const f = this.frames[i];
      if (f.s - last < 220) continue;
      last = f.s;
      for (const side of [-1, 1] as const) {
        // out at the toe of the batter, facing back up at the road
        const d = this.boundaryOffset(i, side) - 2.6;
        const hx = f.p.x + f.r.x * side * d, hz = f.p.z + f.r.z * side * d;
        const hy = this.terrainAt(hx, hz);
        if (hy > f.p.y - 0.4) continue;                  // no fall, no culvert
        if (f.p.y - hy > 6) continue;                    // that is a bridge, not a ditch
        this.yawBasis(_m4, hx, hy, hz, Math.atan2(-f.r.x * side, -f.r.z * side));
        bc.setMatrix(_m4);
        bc.grime(hy, 0.6, 0.42);
        bc.box(0, 0.42, 0, 2.3, 1.5, 0.42, grey);        // headwall
        for (const sg of [-1, 1] as const) {             // splayed wing walls
          bc.box(sg * 1.35, 0.22, 0.55, 0.34, 1.05, 1.5, grey);
        }
        bc.box(0, -0.05, 0.75, 1.5, 0.24, 1.3, _c2.setRGB(0.80, 0.80, 0.78)); // apron
        // the pipe mouth: a dark disc facing the road is all it takes to read as
        // an opening. Capped on +Z only, so it is a disc and not a tube.
        bc.cyl(0, 0.34, 0.10, 0, 0.34, 0.23, 0.42, 0.42, 10, dark, false, true);
        bc.grime(null);
      }
    }
    bc.identity();
  }

  /** Debris fencing leaning back over the run-off at the fastest corner. */
  private buildCatchFence(c: Corner) {
    const L = this.len;
    const side = c.outside;
    const arc = (c.s1 - c.s0 + L) % L;
    // Cap the run: on a 600 m-radius sweeper the raw arc is ~430 m, and half a
    // kilometre of debris fencing reads as an airport perimeter, not a circuit.
    const total = Math.min(arc + 55, 200);
    const s0 = c.s - total * 0.5;
    const n = Math.max(4, Math.round(total / 4));
    const bMesh = this.merger.get('fenceMesh');
    const bm = this.merger.get('galv');
    const H = 3.6;
    const LEAN = 0.28; // rad, leans away from the track

    // posts
    const pts: THREE.Vector3[] = [];
    const tops: THREE.Vector3[] = [];
    for (let k = 0; k <= n; k++) {
      const s = s0 + (total * k) / n;
      const f = this.frames[this.frameAt(s)];
      const lateral = side * (f.hw + 5.5);
      const px = f.p.x + f.r.x * lateral, pz = f.p.z + f.r.z * lateral;
      const gy = Math.max(this.terrainAt(px, pz), f.p.y - 2.0);
      const lean = Math.sin(LEAN) * H;
      pts.push(new THREE.Vector3(px, gy, pz));
      tops.push(new THREE.Vector3(px + f.r.x * side * lean, gy + Math.cos(LEAN) * H, pz + f.r.z * side * lean));
      // Collider: the fence posts are 75 mm CHS on concrete and the mesh is
      // tensioned between them, so the run stops a car. Springy: 0.30.
      if (k > 0) {
        const q = pts[k - 1];
        this.pushBarrier(q.x, q.z, px, pz, 3.4, 0.30);
      }
      bm.identity();
      bm.grime(gy, 0.45, 0.42);
      bm.cyl(px, gy - 0.5, pz, tops[k].x, tops[k].y, tops[k].z, 0.075, 0.06, 7,
        _c1.setRGB(0.80, 0.83, 0.85), false, true);
      bm.grime(null);
    }
    // mesh panels (UV in metres/2 so the weave tiles at 2 m)
    bMesh.identity();
    let run = 0;
    for (let k = 0; k < n; k++) {
      const a = pts[k], b2 = pts[k + 1], at = tops[k], bt = tops[k + 1];
      const seg = a.distanceTo(b2);
      const u0 = run / 2, u1 = (run + seg) / 2;
      bMesh.face(a.x, a.y + 0.15, a.z, b2.x, b2.y + 0.15, b2.z, bt.x, bt.y, bt.z, at.x, at.y, at.z,
        u0, 0, u1, H / 2, _c1.setRGB(0.55, 0.57, 0.58));
      run += seg;
      // top cable
      bm.identity();
      bm.cyl(at.x, at.y, at.z, bt.x, bt.y, bt.z, 0.022, 0.022, 4, _c2.setRGB(0.78, 0.80, 0.81));
    }
  }

  // ───────────────────────────────────────── cantilever direction signs

  /**
   * Three cantilever direction boards a lap, on the approaches to the two
   * hamlets and to the start complex.
   *
   * These matter out of all proportion to their triangle count: a board hung
   * *over* the carriageway is the only prop in the kit that occludes the
   * vanishing point, so it breaks up the long empty straights the review called
   * out and gives the eye something to pass under. Everything else in the world
   * sits beside the road and slides out of frame.
   */
  private buildDirectionSigns() {
    const L = this.len;
    const sStart = this.startS();
    const bBoard = this.merger.get('board');
    const bm = this.merger.get('galv');
    const galvCol = new THREE.Color(0.97, 0.99, 1.0);
    const backCol = new THREE.Color(0.80, 0.82, 0.84);
    const picks: { s: number; cell: number; side: -1 | 1 }[] = [
      { s: this.villageS() - 250, cell: 0, side: 1 },
      { s: L * 0.585 - 230, cell: 1, side: -1 },
      { s: sStart - 430, cell: 0, side: 1 },
    ];

    for (const pk of picks) {
      const s = ((pk.s % L) + L) % L;
      const fi = this.frameAt(s);
      const f = this.frames[fi];
      const hw = f.hw;
      const side = pk.side;
      // mast on the verge, arm reaching back across the carriageway
      const mastLat = side * (hw + 2.1);
      const mx = f.p.x + f.r.x * mastLat, mz = f.p.z + f.r.z * mastLat;
      const gy = Math.max(this.terrainAt(mx, mz), this.shoulderY(fi, 2.1));
      if (gy > f.p.y + 2.0) continue;                 // cut face — no room
      const topY = f.p.y + 7.7;
      const reachLat = -side * hw * 0.42;
      const ax = f.p.x + f.r.x * reachLat, az = f.p.z + f.r.z * reachLat;

      bm.identity();
      bm.grime(gy, 0.7, 0.44);
      bm.cyl(mx, gy - 0.8, mz, mx, topY, mz, 0.21, 0.155, 10, galvCol, false, true);
      bm.grime(null);
      // base flange + holding-down bolts
      bm.cyl(mx, gy + 0.02, mz, mx, gy + 0.16, mz, 0.34, 0.34, 10, galvCol, true, true);
      // cantilever arm and its diagonal stay
      bm.cyl(mx, topY - 0.3, mz, ax, topY - 0.3, az, 0.155, 0.125, 8, galvCol, false, true);
      bm.cyl(mx, topY - 2.9, mz, (mx + ax) * 0.5, topY - 0.38, (mz + az) * 0.5,
        0.075, 0.075, 6, galvCol, false, true);

      // the board itself, centred a little inboard of the arm tip
      const w = clamp(hw * 1.7, 5.4, 8.2), h = w / 4;
      const bLat = -side * hw * 0.12;
      const bx = f.p.x + f.r.x * bLat, bz = f.p.z + f.r.z * bLat;
      const cy = topY - 1.35;
      _v2.copy(f.t).multiplyScalar(-1);
      this.basis(_m4, bx, cy, bz, _v2.x, 0, _v2.z);
      bBoard.setMatrix(_m4);
      const v0 = 1 - (pk.cell + 1) / 2, v1 = 1 - pk.cell / 2;
      bBoard.face(-w / 2, -h / 2, 0, w / 2, -h / 2, 0, w / 2, h / 2, 0, -w / 2, h / 2, 0,
        0, v0, 1, v1, _c1.setRGB(1, 1, 1));
      // galvanised back with horizontal stiffener rails
      bm.setMatrix(_m4);
      bm.box(0, 0, -0.055, w, h, 0.06, backCol);
      for (const yy of [-h * 0.3, h * 0.3]) {
        bm.box(0, yy, -0.11, w, 0.10, 0.10, _c2.setRGB(0.72, 0.74, 0.76));
      }
      // hangers up to the arm
      for (const ox of [-w * 0.3, w * 0.3]) {
        bm.cyl(ox, h / 2, -0.09, ox, h / 2 + 1.0, -0.09, 0.05, 0.05, 6, galvCol);
      }
      bm.identity();
    }
  }

  // ───────────────────────────────────────── lighting columns

  /**
   * A lit section. Real street lighting is what makes a night frame read as a
   * place rather than a void, so this section is deliberately long and dense,
   * with a fake pooled highlight on the tarmac (additive quad) instead of real
   * point lights — 14 point lights would cost more than the rest of the scene.
   */
  private buildLighting() {
    const L = this.len;
    const s0 = L * 0.60;
    const span = Math.min(L * 0.22, 460);
    this.lightSection.s0 = s0;
    this.lightSection.s1 = s0 + span;
    const spacing = 30;
    const n = Math.max(4, Math.round(span / spacing));

    const bm = this.merger.get('galv');
    const poolGeo = new RawBuilder(1);
    const coneGeo = new RawBuilder(1);
    const poolPositions: THREE.Matrix4[] = [];

    for (let k = 0; k <= n; k++) {
      const s = s0 + (span * k) / n;
      const fi = this.frameAt(s);
      const f = this.frames[fi];
      const side: -1 | 1 = (k & 1) ? -1 : 1;
      const lateral = side * (f.hw + 2.6);
      const px = f.p.x + f.r.x * lateral, pz = f.p.z + f.r.z * lateral;
      const gy = Math.max(this.terrainAt(px, pz), this.shoulderY(fi, 2.6));
      const H = 9.2;
      const armLen = 2.4;
      const headX = px - f.r.x * side * armLen, headZ = pz - f.r.z * side * armLen;
      const headY = gy + H + 0.55;

      bm.identity();
      bm.grime(gy, 0.6, 0.44);
      const galv = _c1.setRGB(0.98, 1.0, 1.0);
      // base plate + tapered column
      bm.cyl(px, gy - 0.15, pz, px, gy + 0.35, pz, 0.20, 0.16, 8, galv, false, true);
      bm.cyl(px, gy + 0.3, pz, px, gy + H, pz, 0.135, 0.085, 8, galv, false, false);
      bm.grime(null);
      // swan-neck arm in 4 segments so the curve reads
      let ax = px, ay = gy + H, az = pz;
      for (let seg = 1; seg <= 4; seg++) {
        const t = seg / 4;
        const bx = px - f.r.x * side * armLen * t;
        const bz = pz - f.r.z * side * armLen * t;
        const by = gy + H + 0.55 * Math.sin(t * Math.PI * 0.5);
        bm.cyl(ax, ay, az, bx, by, bz, 0.082 - t * 0.012, 0.078 - t * 0.014, 7, galv);
        ax = bx; ay = by; az = bz;
      }

      // emissive lamp head, tilted to face the carriageway
      this.basis(_m4, headX, headY, headZ, f.r.x * side * 0.25, -1, f.r.z * side * 0.25);
      _m4b.makeRotationX(-Math.PI / 2);
      _m4.multiply(_m4b);
      this.inst.push('lampHead', _m4);

      // pooled light on the road: an additive quad centred on the carriageway
      const roadX = f.p.x - f.r.x * side * 0.2, roadZ = f.p.z - f.r.z * side * 0.2;
      _m4.identity();
      // −r, not r: (r, up, t) is left-handed now that r is the true visual right
      // (see `Frame`), and a negative-determinant instance matrix mirrors the
      // quad's winding. The pool is a symmetric radial fade so the geometry is
      // identical either way, but a mirroring matrix in an InstancedMesh is a
      // trap for whoever touches this next.
      _m4.makeBasis(_v3.copy(f.r).negate(), _v1.set(0, 1, 0), _v2.copy(f.t));
      _m4.setPosition(roadX, f.p.y + 0.05, roadZ);
      poolPositions.push(_m4.clone());
    }

    // one pool quad prototype (radius 13 m, squashed along the road)
    {
      const c = _c1.setRGB(1, 1, 1);
      poolGeo.identity();
      poolGeo.face(-11, 0, -15, 11, 0, -15, 11, 0, 15, -11, 0, 15, 0, 0, 1, 1, c);
      const geo = poolGeo.geometry();
      this.geos.push(geo);
      const radial = textures.mask('radialFade', 256);
      const mat = new THREE.MeshBasicMaterial({
        map: radial, color: 0xffc98a, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true, fog: true,
        side: THREE.DoubleSide,
      });
      this.poolMat = mat;
      this.mats.disposables.push(mat);
      const mesh = new THREE.InstancedMesh(geo, mat, poolPositions.length);
      mesh.frustumCulled = true;
      mesh.renderOrder = 2;
      mesh.matrixAutoUpdate = false;
      mesh.name = 'props.lightPools';
      for (let i = 0; i < poolPositions.length; i++) mesh.setMatrixAt(i, poolPositions[i]);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      this.object.add(mesh);
    }

    // cheap light shafts (high tiers only) — an open additive cone under each head
    if (this.cfg.lampCones) {
      coneGeo.identity();
      coneGeo.lathe([0.22, 0, 3.4, -7.4], 12, _c1.setRGB(1, 1, 1));
      const geo = coneGeo.geometry();
      this.geos.push(geo);
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffb867, transparent: true, opacity: 0, blending: THREE.AdditiveBlending,
        depthWrite: false, side: THREE.DoubleSide, fog: true,
      });
      this.coneMat = mat;
      this.mats.disposables.push(mat);
      const mesh = new THREE.InstancedMesh(geo, mat, poolPositions.length);
      mesh.matrixAutoUpdate = false;
      mesh.renderOrder = 3;
      mesh.name = 'props.lightShafts';
      for (let i = 0; i < poolPositions.length; i++) {
        const e = poolPositions[i].elements;
        _m4.identity().setPosition(e[12], e[13] + 9.6, e[14]);
        mesh.setMatrixAt(i, _m4);
      }
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      this.object.add(mesh);
    }
  }
  // ───────────────────────────────────────── floodlight masts

  /**
   * THE FLOODLIGHT INSTALLATION — the thing that makes a night circuit a night
   * circuit rather than a dark one.
   *
   * Builds a mast every `FLOOD_SPACING` metres for the WHOLE lap, alternating
   * sides, and publishes one `FloodMast` per rig on `this.floodlights` for
   * `Environment` to bake into an irradiance map. This method owns the
   * geometry; it owns none of the light. See the FLOODLIGHTING block at the top
   * of `render/Environment.ts` for why the light is a baked map and not 95
   * point lights.
   *
   * ── WHY THE WHOLE LAP, AND WHY THAT SPACING ─────────────────────────────
   *
   * `buildLighting` above puts street lamps on 22 % of the circuit, because
   * street lighting on a rural road is a section, not a system. A circuit
   * installation is the opposite: the point of it is that there is no dark
   * patch anywhere, and a driver noticing the lighting end is the failure case.
   * Singapore runs ~1600 projectors on 240 pylons over 4.94 km; 48 m spacing
   * with eight projectors a mast is the same idea at a scale this renderer can
   * carry — about 105 masts and 840 projectors on the night circuit, all of
   * them instanced into two draw calls.
   *
   * ── THE CONSTRAINT THAT DECIDES THE PLACEMENT ───────────────────────────
   *
   * A mast is 21 m tall and 12 m off the tarmac edge, which puts it further out
   * and higher than anything else this file places. Two things follow. First it
   * must stand on ground that exists: `shoulderY` extrapolates the verge, but
   * 12 m out on a hillside is well past the graded bench, so the base takes the
   * MINIMUM over its own footprint (`footprintGround`) and the column is
   * lengthened downward to meet it — a mast that floats is worse than no mast,
   * because it is 21 m of floating. Second, where the ground rises faster than
   * the mast is tall the rig is skipped rather than buried, and the pools
   * either side widen to cover the gap.
   */
  private buildFloodlights() {
    if (!getCircuitConditions().floodlit) return;

    const L = this.len;
    /** Metres between masts. Alternating sides, so 48 m is 96 m per side. */
    const FLOOD_SPACING = 48;
    /** Mast height above its own base, metres. */
    const MAST_H = 21;
    /** Lateral setback from the TARMAC EDGE, metres. */
    const SETBACK = 12;

    const n = Math.max(8, Math.round(L / FLOOD_SPACING));
    const step = L / n;                     // exact, so the last gap closes
    const bm = this.merger.get('galv');
    const galv = _c1.setRGB(0.93, 0.95, 0.97).clone();
    const dark = new THREE.Color(0.16, 0.17, 0.19);
    let placed = 0;
    let skipped = 0;

    // The start-line keep-clear volume already carries the gantry, the pit wall
    // and the grandstand; a 21 m mast in it would be in the player's first-ever
    // view of the game. `startS` is where that complex sits.
    const sStart = this.startS();

    for (let k = 0; k < n; k++) {
      const s = (sStart + 26 + k * step) % L;
      const fi = this.frameAt(s);
      const f = this.frames[fi];
      const side: -1 | 1 = (k & 1) ? -1 : 1;

      // Keep out of the start complex: ±38 m of the line, wrapped.
      //
      // THIS WAS INVERTED AND IT LOOKED FINE. The first version computed
      // `L/2 - |((s - sStart + 1.5L) mod L) - L/2|`, which returns L/2 at the
      // start line and 0 on the OPPOSITE side of the lap — so it planted two
      // masts 26 m and 22 m from the start line and cut a 38 m hole in the
      // lighting 2.5 km away. It skipped exactly two masts either way, so the
      // count in the console was identical and `assertStartClear` stayed quiet
      // (a mast stands 16 m off the tarmac and never enters the keep-clear
      // volume, which is what that check guards). Nothing in the frame said so
      // either: the hole is filled by its neighbours' overlapping pools.
      //
      // Written the boring way instead, because the clever way was wrong.
      const dWrap = (((s - sStart) % L) + L) % L;
      if (Math.min(dWrap, L - dWrap) < 38) { skipped++; continue; }

      const lat = side * (f.hw + SETBACK);
      const mx = f.p.x + f.r.x * lat, mz = f.p.z + f.r.z * lat;
      // Multi-probe, not one sample: a single height under a 21 m mast is how
      // the grandstand ended up hanging (see the PLACEMENT RULE in the header).
      const g = this.footprintGround(mx, mz, 1.1, 1.1, 0, 3, 3);
      const base = Math.min(g.min, this.shoulderY(fi, SETBACK));
      // Ground climbing faster than the mast is tall: the rig would be a stub
      // sticking out of a cut face, aimed at rock. Skip it — the neighbours'
      // pools overlap by 20 m and close the gap on their own.
      if (base > f.p.y + MAST_H * 0.42) { skipped++; continue; }

      const headY = base + MAST_H;
      const aimX = f.p.x, aimZ = f.p.z;

      // ── the mast ──────────────────────────────────────────────────────
      bm.identity();
      bm.grime(base, 1.1, 0.5);
      // Ground-cast concrete pad, then a tapered tube in two sections so the
      // silhouette has a knee rather than reading as a drainpipe.
      bm.cyl(mx, base - 0.4, mz, mx, base + 0.5, mz, 0.62, 0.56, 12, dark, true, true);
      bm.cyl(mx, base + 0.35, mz, mx, base + MAST_H * 0.55, mz, 0.40, 0.28, 10, galv, false, false);
      bm.grime(null);
      bm.cyl(mx, base + MAST_H * 0.55, mz, mx, headY, mz, 0.28, 0.20, 10, galv, false, false);

      // ── the headframe ─────────────────────────────────────────────────
      // A cross-beam carrying two rows of four projectors, cantilevered back
      // over the carriageway so the beams rake ACROSS the road rather than
      // straight down it. The frame is authored in the road's own basis, so it
      // stays square to the track through a corner.
      const inX = -f.r.x * side, inZ = -f.r.z * side;      // toward the road
      const frameW = 5.2;
      const armLen = 2.2;
      const fx = mx + inX * armLen, fz = mz + inZ * armLen;
      // cantilever arm + its stay
      bm.cyl(mx, headY - 0.5, mz, fx, headY - 0.2, fz, 0.20, 0.16, 8, galv, false, true);
      bm.cyl(mx, headY - 3.4, mz, (mx + fx) * 0.5, headY - 0.55, (mz + fz) * 0.5,
        0.10, 0.10, 6, galv, false, true);
      // the beam itself, along the road tangent
      bm.cyl(fx - f.t.x * frameW * 0.5, headY, fz - f.t.z * frameW * 0.5,
        fx + f.t.x * frameW * 0.5, headY, fz + f.t.z * frameW * 0.5,
        0.155, 0.155, 8, galv, true, true);
      bm.cyl(fx - f.t.x * frameW * 0.42, headY - 0.85, fz - f.t.z * frameW * 0.42,
        fx + f.t.x * frameW * 0.42, headY - 0.85, fz + f.t.z * frameW * 0.42,
        0.13, 0.13, 8, galv, true, true);
      for (const u of [-0.42, 0, 0.42]) {
        bm.cyl(fx + f.t.x * frameW * u, headY - 0.85, fz + f.t.z * frameW * u,
          fx + f.t.x * frameW * u, headY, fz + f.t.z * frameW * u, 0.07, 0.07, 6, galv);
      }

      // ── the projectors ────────────────────────────────────────────────
      // Eight heads in two rows, each aimed at a DIFFERENT point down the road
      // so the cluster covers the pool rather than all eight pointing at one
      // spot. That is also why the rig reads as a rig from the cockpit: the
      // heads visibly fan.
      for (let row = 0; row < 2; row++) {
        const ry = headY - (row === 0 ? 0.05 : 0.90);
        for (let c = 0; c < 4; c++) {
          const u = (c - 1.5) / 1.5 * 0.44;
          const px = fx + f.t.x * frameW * u, pz = fz + f.t.z * frameW * u;
          // Aim: down the road by ±reach/2 and across to the far kerb, so the
          // two rows between them cover entry and exit of the pool.
          const along = (row === 0 ? 1 : -1) * (step * 0.30) + u * step * 0.5;
          const tx = aimX + f.t.x * along + inX * (f.hw * 0.35);
          const tz = aimZ + f.t.z * along + inZ * (f.hw * 0.35);
          this.basis(_m4, px, ry, pz, tx - px, f.p.y - ry, tz - pz);
          this.inst.push('floodHead', _m4);
        }
      }

      // A 1.2 m concrete pad beside a 300 km/h carriageway is a barrier. It sits
      // 12 m out, i.e. behind the guardrail everywhere the guardrail exists, so
      // this only ever bites where it is genuinely reachable.
      this.pushBarrierBox(mx, mz, 0.66, 0.66, Math.atan2(f.t.x, f.t.z), 0.9, 0.45);

      this.floodlights.push({
        headX: fx, headY, headZ: fz,
        aimX, aimZ, roadY: f.p.y,
        // 1.8× the spacing, so five rigs light every point and the sum along
        // the road is flat to 2.6 %. A pool the length of the spacing bands the
        // circuit light and dark every 24 m — see FLOOD_IRR_REF in
        // `render/Environment.ts` for the arithmetic.
        reach: step * 1.8,
        // The carriageway, the verge and the barrier line — and then it stops,
        // about 4 m short of the masts themselves. Lighting the run-off matters
        // (a car that leaves the road still has to be visible) but lighting the
        // landscape does not: measured at `hw + 13`, the grass either side came
        // back BRIGHTER than the road it was supposed to frame. The masts stay
        // outside their own pools, which is correct — a floodlight pylon is a
        // dark silhouette against the sky at every circuit in the world.
        spread: f.hw + 9,
        tanX: f.t.x, tanZ: f.t.z,
        power: 1,
      });
      placed++;
    }
    bm.identity();

    // A floodlit circuit with a dark half is worse than an unlit one, and the
    // skip rule above is the only thing that can produce that. Say so, with the
    // number, rather than leaving it to a screenshot.
    if (skipped > placed * 0.12) {
      console.warn(`[props] floodlights: ${skipped} of ${placed + skipped} masts skipped`
        + ' (no ground, or inside the start complex) — the lit band may have gaps');
    }
  }

  // ───────────────────────────────────────── start / finish

  private startS() {
    const cp = this.ctx.road.checkpoints;
    return cp && cp.length ? cp[0] : 0;
  }

  private buildStartFinish() {
    const sStart = this.startS();
    const i0 = this.frameAt(sStart);
    const f = this.frames[i0];
    const hw = f.hw;
    const bs = this.merger.get('render');
    const bm = this.merger.get('metal');
    const bd = this.merger.get('decal');
    const bb = this.merger.get('banner');

    const concrete = _c1.setRGB(0.78, 0.77, 0.74).clone();
    const steel = new THREE.Color(0.4, 0.42, 0.45);

    // ── gantry ───────────────────────────────────────────────────────────────
    // NOTE ON THIS BASIS: `basis()` puts local +Z along the tangent and local +X
    // along `up × tangent`, which is the NEGATION of `f.r` — i.e. local +X is the
    // driver's LEFT. The legs and truss are symmetric so that is harmless for
    // them, but anything handed (the banner) must be authored against it, and the
    // banner used not to be. That is the mirrored text in the user's screenshot.
    const gy = f.p.y;
    /**
     * Legs on the shoulder. They used to stand at `hw + 2.2`, which put a 1.5 m
     * concrete plinth 1.45 m off the tarmac edge — inside the start-line
     * keep-clear volume, i.e. inside the frame the player's first-ever view of
     * the game is composed in. `hw + KC_LAT + KC_MARGIN + 0.75` lands the
     * plinth's INNER face exactly `KC_LAT + KC_MARGIN` outboard of the tarmac
     * edge (0.75 = half the plinth), which is 4.3 m here.
     *
     * Measured against the terrain the road agent grades: the bench at the start
     * complex is flat to ±8 m of the centreline and then falls 7 m by ±14 m, so
     * ~8.8 m is the furthest out the legs can go and still stand on the bench.
     * `footprintGround` fills each plinth down to its own ground, so the ~1 m of
     * extra fall over the old position is closed, not floated.
     *
     * The right-hand plinth now shares its lateral band with the pit wall, which
     * stands at the same keep-clear boundary. That is deliberate and is what real
     * circuits do — the gantry leg is built into the pit wall — and both are
     * concrete, so the union reads as a column rising out of the wall.
     */
    const legOut = this.clearOfTarmac(i0, hw + KC_LAT + KC_MARGIN + 0.75, 0.75, KC_LAT + KC_MARGIN, 6);
    const clear = 6.6;
    this.basis(_m4, f.p.x, gy, f.p.z, f.t.x, 0, f.t.z);
    bs.setMatrix(_m4);
    bm.setMatrix(_m4);
    bb.setMatrix(_m4);

    for (const sgn of [-1, 1] as const) {
      // Plinth base from the ground under this leg, not from the road crown: the
      // crown is 0.6–1.9 m above the verge here, so a plinth that starts at y = 0
      // floats. Local +X = −f.r (see above), hence the minus.
      const lx = f.p.x - f.r.x * (sgn * legOut), lz = f.p.z - f.r.z * (sgn * legOut);
      const g = this.footprintGround(lx, lz, 0.75, 0.75, 0, 3, 3);
      const foot = Math.min(g.min, gy) - gy - 0.35;      // local y, buried 0.35 m
      // concrete plinth (down to the ground) + steel box leg
      bs.box(sgn * legOut, (foot + 0.9) / 2, 0, 1.5, 0.9 - foot, 1.5, concrete);
      bm.box(sgn * legOut, clear / 2 + 0.9, 0, 0.55, clear, 0.55, steel);
      // lattice bracing on the legs
      for (let k = 0; k < 5; k++) {
        const y0 = 1.1 + k * (clear / 5);
        bm.cyl(sgn * (legOut - 0.24), y0, 0.26, sgn * (legOut + 0.24), y0 + clear / 5, 0.26,
          0.035, 0.035, 5, steel);
      }
      // Collider: the leg is a 1.5 m concrete block right beside the carriageway.
      this.pushBarrierBox(lx, lz, 0.78, 0.78, Math.atan2(f.t.x, f.t.z), 0.9, 0.42);
    }
    // truss over the road: top + bottom chords with verticals and diagonals
    const topY = clear + 1.55, botY = clear + 0.9;
    for (const z of [-0.28, 0.28]) {
      bm.cyl(-legOut, topY, z, legOut, topY, z, 0.075, 0.075, 7, steel, true, true);
      bm.cyl(-legOut, botY, z, legOut, botY, z, 0.075, 0.075, 7, steel, true, true);
    }
    const bays = 12;
    for (let k = 0; k <= bays; k++) {
      const x = -legOut + (2 * legOut * k) / bays;
      bm.cyl(x, botY, -0.28, x, topY, -0.28, 0.032, 0.032, 5, steel);
      bm.cyl(x, botY, 0.28, x, topY, 0.28, 0.032, 0.032, 5, steel);
      if (k < bays) {
        const x2 = -legOut + (2 * legOut * (k + 1)) / bays;
        bm.cyl(x, botY, -0.28, x2, topY, -0.28, 0.026, 0.026, 4, steel);
        bm.cyl(x, botY, 0.28, x2, topY, 0.28, 0.026, 0.026, 4, steel);
      }
    }
    // ── banner stretched across the truss ───────────────────────────────────
    //
    // BUG 6 (user: "the banner reads mirrored"). Two faults, both here:
    //
    //  1. u ran along local +X, and local +X is `up × tangent` = the driver's
    //     LEFT (see the note on this basis above). So the last glyph of
    //     "HORIZON DRIVE" landed on the left of frame and the text read
    //     backwards. u must run along local −X.
    //  2. the quad was wound so its normal was local +Z = +tangent, i.e. facing
    //     away from a car approaching the line, and it sat 0.32 m PAST the truss.
    //     Only `side: DoubleSide` on the banner material made it visible at all.
    //
    // Authored explicitly: a → b runs from local +X to −X (so u = 0..1 goes to
    // the driver's right), a → d runs up, hence the face normal
    // (b−a) × (d−a) = (−X) × (+Y) = −Z = −tangent, facing the oncoming car, and
    // it hangs on the approach face of the truss at z = −0.34.
    //
    // The texture itself is fine: `THREE.CanvasTexture` has flipY = true, so
    // canvas row 0 lands at v = 1 and v = 0..1 up local +Y draws the banner the
    // right way up — verified by the same reasoning that makes the sign atlas
    // (which shares this convention and reads correctly) work.
    // `buildBannerTexture` draws into a canvas of aspect 8:1, so the quad is
    // sized 8:1 too and the legend is never stretched. It used to be a fixed
    // 1.9 m on an 11.5 m span (6:1, i.e. 25 % horizontally squeezed); tying the
    // height to the span means the one piece of readable text in the frame stays
    // undistorted whatever the gantry ends up spanning.
    const bw = legOut * 2 - 0.4, bh = bw / 8;
    const bz = -0.34;
    bb.face(bw / 2, botY - 0.15, bz, -bw / 2, botY - 0.15, bz,
      -bw / 2, botY - 0.15 + bh, bz, bw / 2, botY - 0.15 + bh, bz, 0, 0, 1, 1,
      _c2.setRGB(1, 1, 1));
    // floodlight bar above the banner (emissive heads)
    for (let k = 0; k < 6; k++) {
      const x = -legOut + 1.4 + (k * (2 * legOut - 2.8)) / 5;
      _v1.set(f.p.x, gy, f.p.z);
      this.basis(_m4b, 0, 0, 0, 0, -1, 0);
      _m4b.premultiply(_m4);
      _m4b.setPosition(
        f.p.x + f.r.x * x, gy + topY + 0.42, f.p.z + f.r.z * x,
      );
      const rot = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
      _m4b.multiply(rot);
      this.inst.push('lampHead', _m4b);
      bm.cyl(x, topY, 0, x, topY + 0.4, 0, 0.04, 0.04, 5, steel);
    }

    // ── timing beam: photocell housings ──────────────────────────────────────
    // They used to stand free on the shoulder at `hw + 0.75`: a pair of 1.1 m
    // boxes 0.75 m off the tarmac edge, inside the start-line keep-clear volume
    // and directly in the standing camera's view down the road. They are now
    // bracketed to the inner face of the gantry legs at chest height, which is
    // where a modern circuit puts them anyway.
    //
    // 0.275 = half the 0.55 m steel column, 0.14 = half the housing: the housing
    // hangs just inboard of the column face and stays outboard of the volume. At
    // 1.0–2.1 m it also clears the pit wall coping (top ~0.2 m above the crown)
    // that now shares this lateral band on the right-hand side.
    const beamOut = legOut - 0.275 - 0.14;
    for (const sgn of [-1, 1] as const) {
      bm.box(sgn * beamOut, 1.55, 0, 0.28, 1.1, 0.34, _c2.setRGB(0.85, 0.62, 0.1));
      // lens, on the carriageway side of the housing
      bm.box(sgn * (beamOut - 0.15), 1.72, 0, 0.03, 0.22, 0.2, _c2.setRGB(0.9, 0.2, 0.12));
    }

    // start/finish line + grid boxes, conformed to the road surface
    const white = new THREE.Color(0.92, 0.91, 0.88);
    const decalAt = (s: number, x0: number, x1: number, len: number, col: THREE.Color) => {
      const fa = this.exactAt(s), fb = this.exactAt(s + len);
      bd.identity();
      const ax = fa.p.x + fa.r.x * x0, az = fa.p.z + fa.r.z * x0;
      const bx = fa.p.x + fa.r.x * x1, bz = fa.p.z + fa.r.z * x1;
      const cx = fb.p.x + fb.r.x * x1, cz = fb.p.z + fb.r.z * x1;
      const dx = fb.p.x + fb.r.x * x0, dz = fb.p.z + fb.r.z * x0;
      bd.face(ax, fa.p.y + 0.012, az, bx, fa.p.y + 0.012, bz,
        cx, fb.p.y + 0.012, cz, dx, fb.p.y + 0.012, dz, 0, 0, 1, 1, col);
    };
    // finish line: chequered blocks across the full width
    const blocks = Math.max(8, Math.round(hw * 2 / 0.6));
    for (let k = 0; k < blocks; k++) {
      const x0 = -hw + (2 * hw * k) / blocks, x1 = -hw + (2 * hw * (k + 1)) / blocks;
      decalAt(sStart - 0.3, x0, x1, 0.6, (k & 1) ? white : _c2.setRGB(0.09, 0.09, 0.1));
    }
    // starting grid: 2 columns × 5 rows of painted boxes behind the line
    for (let row = 0; row < 5; row++) {
      for (const lane of [-1, 1] as const) {
        const s = sStart - 8 - row * 8;
        const cxo = lane * hw * 0.42;
        const w = 2.6, l = 4.6, t = 0.14;
        decalAt(s, cxo - w / 2, cxo - w / 2 + t, l, white);
        decalAt(s, cxo + w / 2 - t, cxo + w / 2, l, white);
        decalAt(s, cxo - w / 2, cxo + w / 2, t, white);
        decalAt(s + l - t, cxo - w / 2, cxo + w / 2, t, white);
      }
    }

    // ── pit wall along the right, grandstand on the left ─────────────────────
    this.buildPitWall(sStart);
    this.buildGrandstand(sStart);
    this.buildFlags(sStart, f);
  }

  /**
   * The pit wall: a 1 m parapet down the driver's right through the start
   * complex. `SIDE = +1` is the true visual right now that `f.r` is
   * `cross(tangent, up)` — this is the same physical side of the road the code
   * has always meant, it just used to be reached with a −1.
   *
   * Its base used to sit at `f.p.y`, the CENTRELINE CROWN, while the wall stands
   * `PIT_WALL_OFF` outboard of the tarmac edge where the graded ground is
   * 0.6–1.9 m lower.
   * That is the same defect the user reported on the grandstand — a structure
   * hanging over descending ground — so the base is now measured per frame and
   * the wall follows the verge it stands on.
   */
  private buildPitWall(sStart: number) {
    const count = Math.round(120 / FRAME_STEP);
    const SIDE = 1;
    // Offset frames are built explicitly so the wall tracks a varying half-width,
    // and `s` is re-based to k·step so wrapping past the start/finish line does
    // not tear the texture V coordinate.
    const local: Frame[] = [];
    const i0 = this.frameAt(sStart - 60);
    for (let k = 0; k <= count; k++) {
      const s = sStart - 60 + k * FRAME_STEP;
      const f = this.exactAt(s);
      // Setback, pushed further out if the road is wide here. 0.22 is the
      // parapet's own half-thickness at the coping, so the designed offset puts
      // the TRACK FACE at `hw + KC_LAT + KC_MARGIN` = 4.3 m off the tarmac edge:
      // out of the start-line keep-clear volume, where the old 3.4 m (a 3.18 m
      // track face) sat. Still on the graded bench — measured flat to ±8 m here.
      // `exactAt` and the 2 m frame table disagree on halfWidth by a few mm, and
      // the designed setback now equals the asserted clearance exactly, so take
      // the wider of the two or `clearOfTarmac` reports a correction on every
      // frame of the wall for a sub-millimetre difference.
      const fi = this.frameAt(s);
      const hwHere = Math.max(f.hw, this.frames[fi].hw);
      const lat = SIDE * this.clearOfTarmac(fi, hwHere + PIT_WALL_OFF + 0.22, 0.22, PIT_WALL_OFF);
      const px = f.p.x + f.r.x * lat, pz = f.p.z + f.r.z * lat;
      // Base = the ground it actually stands on, floored so a ditch cannot drag
      // the whole wall down, and buried 0.12 m so no sampling error opens a gap.
      const g = this.footprintGround(px, pz, 0.3, 1.0, 0, 2, 3);
      // The shoulder model must be evaluated at the setback the wall actually
      // stands at, not at the old 3.4 m constant.
      const baseY = clamp(Math.min(g.min, this.shoulderY(fi, PIT_WALL_OFF)) - 0.12,
        f.p.y - 2.6, f.p.y + 0.4);
      local.push({
        p: new THREE.Vector3(px, baseY, pz),
        t: f.t, r: f.r, u: f.u, hw: f.hw, k: 0, s: k * FRAME_STEP,
      });
    }
    const prof = PARAPET_PROFILE;
    const b = this.merger.get('render');
    sweep(b, local, 0, local.length - 1, prof, profileNormals(prof), profileArc(prof),
      0, 0, (_i, out) => out.setRGB(0.82, 0.81, 0.78), undefined, true,
      undefined, (i) => local[i].p.y, 0.4, 0.32);

    // Sponsor banner on the TRACK face. The wall is at +r, so the track is at
    // −r: the quad is offset that way (it always was) and must be wound so its
    // normal points that way too. a → b therefore runs BACKWARDS along the wall
    // (−t), giving (b−a) × (d−a) = (−t) × up = −r. Wound the other way — which is
    // what it did while `f.r` was the visual left — the banner faced the paddock.
    const bb = this.merger.get('banner');
    bb.identity();
    let run = 0;
    for (let k = 0; k < local.length - 1; k++) {
      const a = local[k], c = local[k + 1];
      const ax = a.p.x - a.r.x * 0.19, az = a.p.z - a.r.z * 0.19;
      const cx = c.p.x - c.r.x * 0.19, cz = c.p.z - c.r.z * 0.19;
      const seg = Math.hypot(cx - ax, cz - az);
      const u0 = (run / 30) % 1, u1 = u0 + seg / 30;
      // u keyed to arc length, NEGATED. Pass-02 frame 10 showed the old
      // mapping (u increasing along +s) rendered the lettering MIRROR-FLIPPED
      // as seen from the carriageway on this wall's winding. Each frame keeps
      // its own arc-length u (adjacent quads still share the value at their
      // common edge — that is what keeps the text unbroken) but the direction
      // is reversed, which is exactly a horizontal flip of the banner.
      bb.face(cx, c.p.y + 0.18, cz, ax, a.p.y + 0.18, az, ax, a.p.y + 0.80, az, cx, c.p.y + 0.80, cz,
        -u1, 0, -u0, 1, _c1.setRGB(1, 1, 1));
      run += seg;
    }

    // Collider: the track face of the wall, 0.98 m of concrete. The offset is
    // derived from the same constant the geometry is, so the segments cannot
    // drift off the visible rail: geometry lat = hw + PIT_WALL_OFF + 0.22 and the
    // face is 0.22 inboard of that. A collider that no longer lines up with a
    // rail is worse than no collider, because the car bounces off nothing.
    this.pushBarrierRun(i0, i0 + count, SIDE, PIT_WALL_OFF, 0.98, 0.45);
  }

  /**
   * ── the grandstand, and the two faults the user reported ──────────────────
   *
   *   "at the start now we have the grandstand in the middle of the road. Also,
   *    the grandstand seems to be hanging because the road goes downhill
   *    immediately but not the grandstand."
   *
   * Both were real, and neither was a small error.
   *
   * LATERAL. The stand's local +Z (the direction its terraces step, its canopy
   * cantilevers over and its rear wall closes) is `up × tangent`, which is the
   * NEGATION of the corrected `f.r`. So while `f.r` was the visual left, placing
   * the origin at `−(hw + 6.5)·r` put the stand on one side of the road with its
   * 7 m of terraces stepping back ACROSS the carriageway: with the road
   * re-authored from a ~9 m half-width apron to 3.15–4.30 m, the rear wall and
   * the top rows of seats landed on the tarmac. That is the concrete mass with
   * crowd figures standing on the racing line in the screenshot. Correcting
   * `f.r` turns the stand around (its +Z now points away from the track), and
   * the offset is rebuilt from `halfWidth` + a named setback — hard strip +
   * measured verge + run-off + the structure's own roof overhang — and then run
   * through `clearOfTarmac`, which can only push it further out.
   *
   * VERTICAL. It was one rigid box at `terrain(origin) − 0.2` over ground that
   * falls away immediately after the line, so the far end hung in the air. It is
   * now levelled — a grandstand deck IS level — on a datum taken from
   * `footprintGround` over its whole 15 × 9 m footprint, and the gap under it is
   * FILLED: a plinth (a real undercroft) from the deck down past the lowest
   * probe. A level structure is fine; a level structure with a gap under it is
   * not.
   */
  private buildGrandstand(sStart: number) {
    const i0 = this.frameAt(sStart - 30);
    const f = this.frames[i0];
    const rows = this.cfg.seatRows;
    const bays = 22;                 // seats per row
    const seatW = 0.62, rowRise = 0.42, rowDepth = 0.85;
    const width = bays * seatW;
    const yaw = Math.atan2(f.t.x, f.t.z);
    // Local axes of the stand: +X = −tangent (along the road), +Z = up × tangent
    // = −f.r (away from the track, once the stand is on the −r side).
    const yawFP = yaw + Math.PI / 2;

    // ── footprint extents in local Z, measured from the geometry below ────────
    const zRoof = -1.8;                       // canopy/roof overhang, most inboard
    const zFront = -0.35;                     // front barrier face (base footprint)
    const zBack = rows * rowDepth + 0.4;      // back of the rear wall
    const halfX = width / 2 + 0.7;            // side cheeks

    // ── lateral placement ────────────────────────────────────────────────────
    // Named, physical setback rather than a tuned constant: hard strip, the
    // MEASURED graded verge, a run-off, and the roof's own reach back over the
    // track. Then assert: nothing of the stand may come within 5 m of tarmac,
    // measured against the widest half-width under its own 15 m length.
    const setback = 1.0 + this.vergeLat + 2.5 + (-zRoof);
    const offset = this.clearOfTarmac(i0, f.hw + setback, -zRoof, 5.0, halfX + 2);
    const lateral = -offset;                  // the visual LEFT of the road
    const ox = f.p.x + f.r.x * lateral, oz = f.p.z + f.r.z * lateral;

    // ── vertical placement ───────────────────────────────────────────────────
    // Centre of the BASE footprint (not of the origin) so the probe grid covers
    // what actually rests on the ground.
    const zMid = (zFront + zBack) * 0.5, halfZ = (zBack - zFront) * 0.5;
    const fcx = ox + Math.sin(yawFP) * zMid;  // = ox + Zaxis.x * zMid
    const fcz = oz + Math.cos(yawFP) * zMid;
    const g = this.footprintGround(fcx, fcz, halfX, halfZ, yawFP, 5, 4);
    // Level deck on a bench: cut into the high side, filled on the low side, but
    // never lifted more than 2.2 m above the lowest probe (or the front edge
    // towers over the run-off), and never far from the road it belongs to.
    let gy = clamp(g.max, g.min, g.min + 2.2);
    gy = clamp(gy, f.p.y - 3.0, f.p.y + 2.0);
    /** Local y of the underside of the plinth: below every probe, always. */
    const plinthFoot = Math.min(g.min, gy) - gy - 0.8;

    _m4.makeRotationY(yawFP);
    _m4.setPosition(ox, gy, oz);
    const M = _m4.clone();
    this.animCentre.set(ox, gy + 3, oz);

    const bs = this.merger.get('render');
    const bm = this.merger.get('metal');
    bs.setMatrix(M);
    bm.setMatrix(M);
    const conc = new THREE.Color(0.74, 0.73, 0.70);

    // ── plinth: the fill that closes the gap to the ground ───────────────────
    // A single box, so the front of the stand reads as a real undercroft rather
    // than as a floating slab. Grime keyed to the low corner of the ground.
    bs.grime(g.min, 1.1, 0.42);
    bs.box(0, plinthFoot / 2, zMid, halfX * 2, -plinthFoot, halfZ * 2,
      _c3.copy(conc).multiplyScalar(0.94));
    bs.grime(null);

    // Collider: the stand's base is solid concrete right at the edge of the
    // run-off, so it is one of the few things on the lap that must stop a car
    // dead. Heights are relative to the ground at the foot.
    this.pushBarrierBox(fcx, fcz, halfX, halfZ, yawFP, 2.5, 0.45);

    // stepped terraces
    for (let r = 0; r < rows; r++) {
      const y = r * rowRise;
      const z = r * rowDepth;
      bs.box(0, y + rowRise / 2, z + rowDepth / 2, width + 0.8, rowRise, rowDepth, conc);
    }
    // side cheeks + front barrier
    for (const sgn of [-1, 1] as const) {
      const h = rows * rowRise;
      bs.box(sgn * (width / 2 + 0.5), h / 2, rows * rowDepth / 2, 0.35, h, rows * rowDepth, conc);
    }
    bs.box(0, 0.55, -0.2, width + 1.0, 1.1, 0.3, conc);
    // rear wall
    bs.box(0, (rows * rowRise + 1.4) / 2, rows * rowDepth + 0.2, width + 1.0, rows * rowRise + 1.4, 0.35, conc);

    // canopy on raked trusses
    const canY = rows * rowRise + 3.4;
    const steel = new THREE.Color(0.38, 0.40, 0.42);
    for (let k = 0; k <= 5; k++) {
      const x = -width / 2 + (width * k) / 5;
      bm.cyl(x, 0, rows * rowDepth + 0.1, x, canY, rows * rowDepth + 0.1, 0.11, 0.09, 6, steel);
      bm.cyl(x, canY, rows * rowDepth + 0.1, x, canY - 0.9, -1.2, 0.09, 0.07, 6, steel);
      bm.cyl(x, canY - 0.35, rows * rowDepth * 0.55, x, canY - 0.9, -1.2, 0.05, 0.05, 5, steel);
    }
    // roof deck
    const br = this.merger.get('metal');
    br.setMatrix(M);
    br.box(0, canY - 0.55, (rows * rowDepth - 1.2) / 2 - 0.3, width + 0.6, 0.14, rows * rowDepth + 1.8,
      new THREE.Color(0.5, 0.52, 0.54));

    // seats (instanced, alternating team colours in blocks)
    const seatCols = [
      new THREE.Color(0.16, 0.28, 0.55), new THREE.Color(0.20, 0.34, 0.62),
      new THREE.Color(0.72, 0.34, 0.10), new THREE.Color(0.82, 0.82, 0.80),
    ];
    for (let r = 0; r < rows; r++) {
      for (let s = 0; s < bays; s++) {
        const x = -width / 2 + seatW * (s + 0.5);
        const y = r * rowRise + rowRise;
        const z = r * rowDepth + rowDepth * 0.55;
        // The seat prototype has its backrest at local −Z, so an unrotated seat
        // faces +Z — which is AWAY from the track now that the stand is the right
        // way round. Turn them to face the racing line, and put the backrest at
        // the rear of its terrace step where it belongs.
        _m4b.makeRotationY(Math.PI);
        _m4b.setPosition(x, y, z);
        _m4b.premultiply(M);
        const band = Math.floor(s / 5) + r;
        this.inst.push('seat', _m4b, seatCols[band % seatCols.length]);
      }
    }

    // crowd silhouettes
    if (this.cfg.crowd > 0) this.buildCrowd(M, rows, bays, seatW, rowRise, rowDepth, width);
  }

  /** Instanced low-poly spectators with a vertex-shader shimmer. */
  private buildCrowd(M: THREE.Matrix4, rows: number, bays: number, seatW: number, rise: number, depth: number, width: number) {
    const e = this.mats.entry('metal');
    const c = _c1.setRGB(1, 1, 1);
    // Torso and head are SEPARATE instanced meshes sharing the same matrix
    // list: pass-02 tinted both with one instance colour and the critic read
    // "pastel bowling-pin shapes with no heads". The torso takes the shirt
    // colour, the head an independent skin tone, and both geometries carry a
    // baked top-light gradient (bright shoulders, dark hem) so the figures
    // shade like people instead of unlit pins.
    const bT = new RawBuilder(e.uvScale);
    bT.identity();
    bT.lathe([0.0, 0.0, 0.15, 0.02, 0.17, 0.42, 0.20, 0.74, 0.13, 0.86, 0.0, 0.88], 7, c);
    const geo = bT.geometry();
    const bH = new RawBuilder(e.uvScale);
    bH.identity();
    bH.lathe([0.0, 0.84, 0.085, 0.88, 0.10, 0.99, 0.06, 1.08, 0.0, 1.10], 7, c);
    const geoH = bH.geometry();
    const bakeShade = (g: THREE.BufferGeometry, y0: number, y1: number, lo: number) => {
      const pos = g.getAttribute('position');
      const col = g.getAttribute('color');
      if (!pos || !col) return;
      for (let i = 0; i < pos.count; i++) {
        const t = clamp((pos.getY(i) - y0) / (y1 - y0), 0, 1);
        const s = lo + (1 - lo) * t;
        col.setXYZ(i, col.getX(i) * s, col.getY(i) * s, col.getZ(i) * s);
      }
      col.needsUpdate = true;
    };
    bakeShade(geo, 0.0, 0.86, 0.52);
    bakeShade(geoH, 0.84, 1.10, 0.74);

    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff, vertexColors: true, roughness: 0.92, metalness: 0,
    });
    const uTime = this.mats.uTime;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = uTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nattribute float aRand;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           float _ph = aRand * 6.2831853;
           float _w = smoothstep( 0.0, 0.9, position.y );
           // small vertical bob + lateral sway: at grandstand distance this reads
           // as a restless crowd for the cost of one sin per vertex.
           transformed.y += sin( uTime * 2.6 + _ph ) * 0.045 * _w;
           transformed.x += sin( uTime * 1.7 + _ph * 1.7 ) * 0.035 * _w;`,
        );
    };
    mat.customProgramCacheKey = () => 'props-crowd';
    this.mats.disposables.push(mat);

    const want = this.cfg.crowd;
    const mats: THREE.Matrix4[] = [];
    const cols: THREE.Color[] = [];
    const skins: THREE.Color[] = [];
    const shirt = [
      new THREE.Color(0.62, 0.14, 0.14), new THREE.Color(0.14, 0.22, 0.45),
      new THREE.Color(0.85, 0.82, 0.76), new THREE.Color(0.20, 0.36, 0.22),
      new THREE.Color(0.72, 0.55, 0.16), new THREE.Color(0.30, 0.30, 0.33),
      new THREE.Color(0.55, 0.30, 0.48),
    ];
    const skin = [
      new THREE.Color(0.80, 0.60, 0.44), new THREE.Color(0.55, 0.36, 0.23),
      new THREE.Color(0.89, 0.73, 0.60), new THREE.Color(0.42, 0.27, 0.16),
      new THREE.Color(0.83, 0.64, 0.48),
    ];
    for (let r = 0; r < rows && mats.length < want; r++) {
      for (let s = 0; s < bays && mats.length < want; s++) {
        // denser in the middle blocks, thinning at the edges — a uniformly full
        // stand looks like a texture, a clustered one looks like people
        const edge = 1 - Math.abs(s / (bays - 1) - 0.5) * 1.7;
        if (this.rng.next() > clamp(edge, 0.12, 0.95) * 0.9) continue;
        const x = -width / 2 + seatW * (s + 0.5) + this.rng.range(-0.06, 0.06);
        // roughly half the crowd SITS — the pose split is what stops a full
        // stand from reading as one repeated pin
        const seated = this.rng.bool(0.45);
        const y = r * rise + rise + 0.2 - (seated ? 0.30 : 0);
        const z = r * depth + depth * 0.5 + this.rng.range(-0.05, 0.05);
        // facing the track (local −Z), like the seats they are standing at
        const m = new THREE.Matrix4().makeRotationY(Math.PI + this.rng.range(-0.4, 0.4));
        const sc = this.rng.range(0.9, 1.08);
        m.scale(_v1.set(sc, sc, sc));
        m.setPosition(x, y, z);
        m.premultiply(M);
        mats.push(m);
        cols.push(this.rng.pick(shirt));
        skins.push(this.rng.pick(skin));
      }
    }
    if (!mats.length) { geo.dispose(); geoH.dispose(); return; }
    const n = mats.length;
    const rand = new Float32Array(n);
    for (let i = 0; i < n; i++) rand[i] = this.rng.next();
    const addLayer = (g: THREE.BufferGeometry, tint: THREE.Color[], name: string) => {
      const mesh = new THREE.InstancedMesh(g, mat, n);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
      for (let i = 0; i < n; i++) {
        mesh.setMatrixAt(i, mats[i]);
        mesh.setColorAt(i, tint[i]);
      }
      g.setAttribute('aRand', new THREE.InstancedBufferAttribute(rand, 1));
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.name = name;
      mesh.computeBoundingSphere();
      this.object.add(mesh);
      this.geos.push(g);
      return mesh;
    };
    this.crowdMesh = addLayer(geo, cols, 'props.crowd');
    addLayer(geoH, skins, 'props.crowdHeads');
  }

  /** Two chequered flags on poles by the line, waving in the vertex shader. */
  private buildFlags(sStart: number, f: Frame) {
    const e = this.mats.entry('flag');
    const bm = this.merger.get('metal');
    const uTime = this.mats.uTime;

    const mat = (e.mat as THREE.MeshStandardMaterial).clone();
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = uTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           // travelling wave whose amplitude grows with distance from the hoist
           float _a = max( position.x, 0.0 );
           transformed.z += sin( position.x * 3.1 - uTime * 5.0 ) * 0.10 * _a;
           transformed.y += sin( position.x * 2.2 - uTime * 4.1 ) * 0.05 * _a;`,
        );
    };
    mat.customProgramCacheKey = () => 'props-flag';
    this.mats.disposables.push(mat);
    this.flagMats.push(mat);

    const bF = new RawBuilder(1);
    const segs = 8;
    const fw = 1.5, fh = 0.95;
    bF.identity();
    for (let k = 0; k < segs; k++) {
      const x0 = (fw * k) / segs, x1 = (fw * (k + 1)) / segs;
      bF.face(x0, 0, 0, x1, 0, 0, x1, fh, 0, x0, fh, 0, x0 / fw, 0, x1 / fw, 1, _c1.setRGB(1, 1, 1));
    }
    const geo = bF.geometry();
    this.geos.push(geo);

    for (const sgn of [-1, 1] as const) {
      const lateral = sgn * (f.hw + 4.6);
      const px = f.p.x + f.r.x * lateral, pz = f.p.z + f.r.z * lateral;
      const gy = Math.max(this.terrainAt(px, pz), f.p.y - 0.8);
      bm.identity();
      bm.cyl(px, gy - 0.2, pz, px, gy + 6.2, pz, 0.055, 0.04, 6, _c1.setRGB(0.8, 0.81, 0.82), false, true);
      const mesh = new THREE.Mesh(geo, mat);
      // The cloth runs along the basis's local +X = up × dir, and it is 1.5 m
      // long. With dir = +t·sgn it streamed INBOARD from both poles — 1.55 m of
      // chequered flag hanging at 4.3 m over the run-off, inside the start-line
      // keep-clear volume on both sides. dir = −t·sgn turns each flag outboard,
      // away from the track, with no change to the poles (which stand on the
      // graded bench at hw + 4.6; pushing them further out would drop them off
      // the embankment shoulder and float them on the `f.p.y − 0.8` clamp).
      this.basis(_m4, px + 0.05, gy + 5.1, pz, -f.t.x * sgn, 0, -f.t.z * sgn);
      mesh.applyMatrix4(_m4);
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.name = 'props.flag';
      this.object.add(mesh);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  THE VENUE LAYER
  // ══════════════════════════════════════════════════════════════════════════
  //
  // Five methods, in the order the constructor calls them, and the order is the
  // dependency order: everything below stands on the line `buildEnvelope`
  // resolves, and nothing recomputes it. A collider that no longer lines up
  // with a rail is worse than no collider, because the car bounces off nothing.

  /**
   * WHERE THE FLAT GROUND ENDS — resolved once, for everything else.
   *
   * Fills `envL` / `envR` (bench half-width per frame per side) and from them
   * the barrier line `vbx` / `vbz` / `vby` and its type `vtL` / `vtR`.
   *
   * The road publishes `envelopeAt(s, side)` when the venue envelope has been
   * graded, and that is authoritative and cheap. When it does not — an older
   * road build, or a layout whose venue profile grades nothing — the ground is
   * MEASURED instead, by walking outward until it stops being flat. The two
   * must never disagree, and the fallback is what makes that checkable rather
   * than assumed.
   *
   * The test is a SLOPE, not a height. The bench carries a 2 % crossfall (it
   * has to drain), so a fixed height tolerance finds the bench edge 30 m early
   * on a 55 m apron; the batter beyond it runs at 20–80 %. 9 % sits an order of
   * magnitude clear of both.
   */
  private buildEnvelope() {
    const N = this.frames.length;
    this.envL = new Float32Array(N);
    this.envR = new Float32Array(N);
    this.vbx = new Float32Array(N * 2);
    this.vbz = new Float32Array(N * 2);
    this.vby = new Float32Array(N * 2);
    this.vtL = new Uint8Array(N);
    this.vtR = new Uint8Array(N);

    const road = this.ctx.road as unknown as {
      envelopeAt?: (s: number, side: number) => number;
    };
    const published = typeof road.envelopeAt === 'function';

    /** Walk out until the ground stops being flat. ~30 probes, boot only. */
    const measure = (i: number, side: -1 | 1) => {
      const f = this.frames[i];
      const start = f.hw + this.vergeLat;
      let prev = this.sideHeight(i, side, start);
      let w = start;
      for (let d = start + V_ENV_STEP; d <= V_ENV_MAX; d += V_ENV_STEP) {
        const h = this.sideHeight(i, side, d);
        if (Math.abs(h - prev) > V_ENV_SLOPE * V_ENV_STEP) break;
        prev = h;
        w = d;
      }
      return w;
    };

    for (let i = 0; i < N; i++) {
      const f = this.frames[i];
      const floor = f.hw + this.vergeLat + 0.5;
      for (const side of [-1, 1] as const) {
        const raw = published ? road.envelopeAt!(f.s, side) : measure(i, side);
        const env = Math.max(floor, Math.min(V_ENV_MAX, Number.isFinite(raw) ? raw : floor));
        if (side < 0) this.envL[i] = env; else this.envR[i] = env;
      }
    }
    // Smooth: a barrier line that inherits a per-frame measurement steps every
    // 2 m, and a stepped barrier is the loudest possible tell.
    for (let pass = 0; pass < 2; pass++) {
      for (const arr of [this.envL, this.envR]) {
        const tmp = new Float32Array(N);
        for (let i = 0; i < N; i++) {
          tmp[i] = (arr[(i - 2 + N) % N] + 2 * arr[(i - 1 + N) % N] + 3 * arr[i]
            + 2 * arr[(i + 1) % N] + arr[(i + 2) % N]) / 9;
        }
        arr.set(tmp);
      }
    }

    // ── the barrier line.
    const sStart = this.startS();
    const street = this.isStreet;
    /**
     * STREET stand-off. `barrierOffset` (1.6 m) from the tarmac edge instead
     * of the 4 m `V_BARRIER_MIN` floor — that closeness IS the venue. The one
     * exception is the start-line keep-clear corridor: nothing solid may stand
     * within `hw + KC_LAT` there (the player's first frame is composed in it),
     * so the line eases out to the pit-wall setback over 24 m and back.
     */
    const streetWant = (f: Frame): number => {
      const sd = this.startDs(f.s);
      const m0 = KC_S0 - 24, m1 = KC_S1 + 24;
      let t = 0;
      if (sd > m0 && sd < m1) {
        t = sd < KC_S0 ? (sd - m0) / (KC_S0 - m0) : sd > KC_S1 ? (m1 - sd) / (m1 - KC_S1) : 1;
        t = clamp(t, 0, 1);
      }
      return f.hw + lerp(this.streetOff, KC_LAT + KC_MARGIN + 0.2, t);
    };
    for (let i = 0; i < N; i++) {
      const f = this.frames[i];
      for (let sIdx = 0; sIdx < 2; sIdx++) {
        const side = (sIdx === 0 ? -1 : 1) as -1 | 1;
        const env = sIdx === 0 ? this.envL[i] : this.envR[i];
        // Inboard of the bench edge by the barrier's own clearance, and never
        // closer to the tarmac than the run-off is wide enough to allow.
        const want = street
          ? streetWant(f)
          : Math.max(f.hw + V_BARRIER_MIN, env - V_BARRIER_CLEAR);
        const lat = side * want;
        const x = f.p.x + f.r.x * lat, z = f.p.z + f.r.z * lat;
        // Foot: the LOW corner of a small footprint, buried slightly, so no
        // undulation between frames can open daylight under the run.
        const g = this.footprintGround(x, z, 1.2, 1.2, 0, 3, 3);
        this.vbx[i * 2 + sIdx] = x;
        this.vbz[i * 2 + sIdx] = z;
        this.vby[i * 2 + sIdx] = Math.min(g.min, f.p.y + 0.2) - 0.10;
      }
      // Type. Concrete through the start complex (the pit wall and the main
      // stand's frontage are both walls), TecPro on the outside of anything
      // tight enough to be arrived at badly, Armco everywhere else.
      const sd = this.startDs(f.s);
      const ds = Math.abs(sd);
      const t = ds < 130 ? 2 : 1;
      this.vtL[i] = t; this.vtR[i] = t;
      if (street) {
        // Concrete wall + low fence where the track fronts the harbour; the
        // pit wall (buildPitWall, +r through the start complex) replaces the
        // run entirely — two parallel walls at the same setback z-fight.
        const hs = this.harbourSide ? this.harbourSide[i] : 0;
        if (hs === -1) this.vtL[i] = 2;
        else if (hs === 1) this.vtR[i] = 2;
        if (sd > -64 && sd < 64) this.vtR[i] = 0;
      }
    }
    // TecPro is a permanent-circuit gesture; a street's corners are walled
    // and tyre-stacked like everywhere else (see buildStreetBarriers).
    if (!street) {
      for (const c of this.corners) {
        if (c.radius > V_TECPRO_RADIUS) continue;
        const i0 = this.frameAt(c.s0 - 40), i1 = this.frameAt(c.s1 + 20);
        const span = ((i1 - i0 + N) % N) + 1;
        for (let k = 0; k < span; k++) {
          const i = (i0 + k) % N;
          if (Math.abs(this.startDs(this.frames[i].s)) < 130) continue;
          if (c.outside < 0) this.vtL[i] = 3; else this.vtR[i] = 3;
        }
      }
    }
    void sStart;
  }

  /**
   * A quad on a venue barrier, wound so its normal LOOKS AT THE TRACK.
   *
   * ── WHY THIS EXISTS ──────────────────────────────────────────────────────
   *
   * Every venue emitter naturally builds in run order — start, end, then up —
   * which makes the face normal `cross(tangent, up)`, and that is the world
   * RIGHT. On the `−r` side that points at the track and is correct. On the
   * `+r` side it points away, and since `hoarding` is FrontSide and `galv`,
   * `render` and `metal` take three.js's FrontSide default, every board and
   * every barrier face down one whole side of the lap was being backface-
   * culled. Nothing errored; half the circuit's protection simply was not
   * drawn, and the debris fence above it only survived because `catchMesh` is
   * DoubleSide — which is also why the fence cost twice what it should.
   *
   * Exactly the failure mode the HANDEDNESS block warns about: a lateral sign
   * derived rather than measured. It reads as "the barriers stop", which is
   * how the player found it.
   *
   * `u` is swapped along with the winding, or the artwork on a hoarding would
   * be mirrored down the entire `+r` side — a wordmark reading backwards is a
   * louder tell than a missing board.
   *
   * `x0/z0 → x1/z1` are the run's two ends in RUN order; `yb*` / `yt*` the
   * bottom and top edge heights at each; `off*` a lateral offset applied to the
   * TOP edge only, which is what cants the fence's upper panel over the track.
   */
  private venueQuad(
    b: RawBuilder, side: -1 | 1,
    x0: number, z0: number, x1: number, z1: number,
    yb0: number, yb1: number, yt0: number, yt1: number,
    offX: number, offZ: number,
    u0: number, v0: number, u1: number, v1: number,
    col: THREE.Color,
  ) {
    if (side > 0) {
      // NOTE the UVs are passed in NORMAL order here, not swapped.
      //
      // Reversing the vertex order ALREADY reverses which end of the run gets
      // u0, so swapping u as well cancels out and the artwork comes back
      // mirrored — which is what shipped for one commit, with every wordmark
      // down the +r side reading backwards in the frame.
      //
      // The check, done properly rather than by eye: a viewer on the track
      // looking at the −r barrier has view direction −r, so their right is
      // cross(−r, up) = +t and the run reads left-to-right. Looking at the +r
      // barrier the view is +r, their right is cross(r, up) = −t, so the run
      // reads right-to-left and this side must map start→u1.
      b.face(
        x1, yb1, z1, x0, yb0, z0,
        x0 + offX, yt0, z0 + offZ, x1 + offX, yt1, z1 + offZ,
        u0, v0, u1, v1, col,
      );
    } else {
      b.face(
        x0, yb0, z0, x1, yb1, z1,
        x1 + offX, yt1, z1 + offZ, x0 + offX, yt0, z0 + offZ,
        u0, v0, u1, v1, col,
      );
    }
  }

  /**
   * CONTINUOUS PROTECTION, THE WHOLE LAP, ON BOTH SIDES.
   *
   * A road course's guardrail is intermittent and keyed to fall hazards — it is
   * up where leaving the road means falling and absent everywhere else, which
   * is correct for a mountain road and is the single loudest thing saying "this
   * is not a circuit". A permanent venue is enclosed: barrier the entire lap,
   * debris fencing above it wherever there is anything behind to protect, and
   * advertising on its track face.
   *
   * ── WHAT IT COSTS AND HOW IT IS HELD ─────────────────────────────────────
   *
   * The fence mesh is the single largest fill risk in this file: alpha-tested,
   * double-sided, 5.2 m tall and ~13 km long counting both sides. An alpha-test
   * fragment that discards still runs the whole fragment shader. So it is held
   * by DISTANCE — `V_FENCE_MESH_CUT` at 130 m, where a 50 mm wire subtends
   * 0.09 px — and the posts, which are what actually carries the fence's
   * silhouette further out, run to 180 m. Both dissolve rather than pop; see
   * `drawCutoff` in `BuildOpts`.
   */
  private buildVenueBarriers() {
    const N = this.frames.length;
    const stride = Math.max(1, Math.round(V_BAY / FRAME_STEP));
    const bArm = this.venueMerger.get('galv');
    const bCon = this.venueMerger.get('render');
    const bTec = this.venueMerger.get('metal');
    const bMesh = this.venueMerger.get('catchMesh');
    const bBoard = this.venueMerger.get('hoarding');
    bArm.identity(); bCon.identity(); bTec.identity(); bMesh.identity(); bBoard.identity();

    const armco = new THREE.Color(0.86, 0.88, 0.90);
    const conc = new THREE.Color(0.78, 0.77, 0.74);
    const tecA = new THREE.Color(0.10, 0.26, 0.62);
    const tecB = new THREE.Color(0.92, 0.92, 0.90);
    const meshC = new THREE.Color(0.72, 0.74, 0.76);
    const white = new THREE.Color(1, 1, 1);
    const postC = new THREE.Color(0.70, 0.72, 0.74);

    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const side = (sIdx === 0 ? -1 : 1) as -1 | 1;
      const types = sIdx === 0 ? this.vtL : this.vtR;
      let bay = 0;
      for (let i = 0; i < N; i += stride) {
        const j = (i + stride) % N;
        const f = this.frames[i];
        const ax = this.vbx[i * 2 + sIdx], az = this.vbz[i * 2 + sIdx], ay = this.vby[i * 2 + sIdx];
        const bx = this.vbx[j * 2 + sIdx], bz = this.vbz[j * 2 + sIdx], by = this.vby[j * 2 + sIdx];
        // Inward normal — toward the track. This is the face everything the
        // driver sees is mounted on.
        const inX = -side * f.r.x, inZ = -side * f.r.z;
        const type = types[i];
        bay++;

        // ── the barrier itself.
        const h = type === 2 ? V_WALL_H : V_BARRIER_H;
        const col = type === 2 ? conc : type === 3 ? (bay & 1 ? tecA : tecB) : armco;
        const b = type === 2 ? bCon : type === 3 ? bTec : bArm;
        // Track face, then the top. The back face is never seen from the track
        // side and the fence stands on it, so it is not emitted — this is 6.5 km
        // of geometry and every quad in it is paid for twice over two sides.
        b.grime(Math.min(ay, by), 0.7, 0.45);
        this.venueQuad(b, side, ax, az, bx, bz, ay, by, ay + h, by + h, 0, 0,
          0, 0, V_BAY, h, col);
        // The top cap wants its normal UP, not at the track, so it is wound
        // here rather than through `venueQuad` — but it inherits the same
        // inversion and needs the same swap. `cross(t, ±r) = ∓up`.
        const capX = inX * -V_BARRIER_T, capZ = inZ * -V_BARRIER_T;
        const capC = _c3.copy(col).multiplyScalar(1.06);
        if (side > 0) {
          b.face(
            bx, by + h, bz, ax, ay + h, az,
            ax + capX, ay + h, az + capZ, bx + capX, by + h, bz + capZ,
            0, 0, V_BAY, V_BARRIER_T, capC,
          );
        } else {
          b.face(
            ax, ay + h, az, bx, by + h, bz,
            bx + capX, by + h, bz + capZ, ax + capX, ay + h, az + capZ,
            0, 0, V_BAY, V_BARRIER_T, capC,
          );
        }
        b.grime(null);

        // ── advertising on the track face.
        // The hoarding sits proud of the barrier so it reads as a fixed panel
        // rather than as paint, and it is the thing that makes a barrier line
        // read as a VENUE at 200 m — a bare grey run does not.
        if (type !== 3) {
          const o = V_HOARD_IN;
          vcellUV(HOARD_CELLS[bay % HOARD_CELLS.length], _uvr, 2);
          this.venueQuad(
            bBoard, side,
            ax + inX * o, az + inZ * o, bx + inX * o, bz + inZ * o,
            ay + V_HOARD_Y0, by + V_HOARD_Y0, ay + V_HOARD_Y1, by + V_HOARD_Y1,
            0, 0, _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, white,
          );
        }

        // ── debris fence: posts, then one quad per bay.
        // Posts lean back over the track above `V_FENCE_CANT_Y`, which is what
        // an FIA catch fence does and what distinguishes it in silhouette from
        // an airport perimeter.
        const pTop = ay + V_FENCE_TOP;
        const cantX = inX * V_FENCE_CANT_X, cantZ = inZ * V_FENCE_CANT_X;
        bArm.cyl(ax, ay + h * 0.4, az, ax, ay + V_FENCE_CANT_Y, az, 0.055, 0.048, 5, postC, false, false);
        bArm.cyl(ax, ay + V_FENCE_CANT_Y, az, ax + cantX, pTop, az + cantZ, 0.048, 0.040, 5, postC, false, true);
        // The mesh: lower panel vertical, upper panel canted, so two quads.
        const y0 = ay + h, y1 = by + h;
        const c0 = ay + V_FENCE_CANT_Y, c1 = by + V_FENCE_CANT_Y;
        const uv1 = (V_FENCE_CANT_Y - h) / (V_FENCE_TOP - h);
        this.venueQuad(bMesh, side, ax, az, bx, bz, y0, y1, c0, c1, 0, 0,
          0, 1, V_BAY / 2, 1 - uv1 * 0.765, meshC);
        this.venueQuad(bMesh, side, ax, az, bx, bz,
          c0, c1, ay + V_FENCE_TOP, by + V_FENCE_TOP, cantX, cantZ,
          0, 1 - uv1 * 0.765, V_BAY / 2, 0, meshC);
      }

      // ── colliders.
      // Their own chord, NOT the bay: `queryBarriers` writes into a physics
      // scratch sized 64 and the grid is 24 m, so a 4 m chord on a continuous
      // double-sided barrier would put 48 segments in range at a hairpin and
      // start dropping them. See `V_COLLIDER_CHORD`.
      const cs = Math.max(1, Math.round(V_COLLIDER_CHORD / FRAME_STEP));
      let px = 0, pz = 0, have = false;
      for (let i = 0; i <= N; i += cs) {
        const k = i % N;
        const x = this.vbx[k * 2 + sIdx], z = this.vbz[k * 2 + sIdx];
        // ── the collider is as tall as the FENCE, not as tall as the rail.
        //
        // Physics gates a barrier by height: solid from the ground to `height`,
        // faded over ±0.12 m, so a car whose underside rises above it passes
        // clean over. At the rail's own 1.15 m that is reachable — the player
        // photographed the car beached on the 6 m embankment behind the inside
        // barrier at s≈1260, having gone over a barrier that measurement then
        // confirmed was present and continuous the whole way round.
        //
        // A permanent circuit is ENCLOSED: rail, then 4 m of debris fencing
        // above it, and the whole point of the fence is that nothing gets out.
        // So the collider is the fence top. It changes no impulse — `height`
        // only sets the vertical gate — it just stops the car leaving.
        if (have) this.pushBarrier(px, pz, x, z, V_FENCE_TOP, types[k] === 2 ? 0.45 : 0.38);
        px = x; pz = z; have = true;
      }
    }

    // ── tyre stacks, stacked against the barrier at the tightest corners.
    // Cheap (instanced, already defined) and unmistakably motorsport.
    for (const c of this.corners) {
      if (c.radius > V_TYRE_RADIUS) continue;
      const sIdx = c.outside < 0 ? 0 : 1;
      const i0 = this.frameAt(c.s0 - 12), i1 = this.frameAt(c.s1 + 8);
      const span = ((i1 - i0 + N) % N) + 1;
      for (let k = 0; k < span; k += 2) {
        const i = (i0 + k) % N;
        const f = this.frames[i];
        const inX = -c.outside * f.r.x, inZ = -c.outside * f.r.z;
        const x = this.vbx[i * 2 + sIdx] + inX * 0.34;
        const z = this.vbz[i * 2 + sIdx] + inZ * 0.34;
        this.yawBasis(_m4, x, this.vby[i * 2 + sIdx], z, Math.atan2(f.t.x, f.t.z) + k);
        this.inst.push('tyreStack', _m4);
      }
    }
  }

  /**
   * GRANDSTANDS.
   *
   * Three, sited where a real circuit puts them: at the start/finish opposite
   * the pits, and overlooking the two corners with the biggest speed change —
   * which is where the overtaking is, and therefore where the seats are sold.
   *
   * The crowd is a TEXTURE on the seating rake, not instanced figures. A 180 m
   * stand at 0.62 m seat pitch and 16 rows is 4 600 seats; a 50-triangle figure
   * per seat is 230 000 triangles PER STAND, in a frame that is already fill-
   * bound. Instanced figures then go only where they earn it — see `cfg.crowd`
   * in `buildCrowd`, which the existing single stand still uses.
   */
  private buildVenueStands() {
    const ranked = this.corners.slice().sort((a, b) => a.radius - b.radius);
    const sites: { s: number; side: -1 | 1; bays: number }[] = [
      // Main stand: opposite the pit lane, which `buildPitWall` puts on `+r`.
      { s: this.startS() + 40, side: -1, bays: 46 },
    ];
    for (const c of ranked.slice(0, 2)) {
      // Outside the corner, set back beyond the run-off, facing the apex.
      sites.push({ s: c.s, side: c.outside, bays: 30 });
    }
    for (const site of sites) this.venueStand(site.s, site.side, site.bays);
  }

  /** One stand: plinth, rake, crowd sheet, canopy on trusses, back wall. */
  private venueStand(sAt: number, side: -1 | 1, bays: number) {
    const i0 = this.frameAt(sAt);
    const f = this.frames[i0];
    const rows = Math.max(8, this.cfg.seatRows * 2);
    const seatW = 0.62, rise = 0.42, depth = 0.85;
    const width = bays * seatW;
    const yawFP = Math.atan2(f.t.x, f.t.z) + Math.PI / 2;

    const zRoof = -1.8, zFront = -0.35, zBack = rows * depth + 0.5;
    const halfX = width / 2 + 0.8;
    const zMid = (zFront + zBack) * 0.5, halfZ = (zBack - zFront) * 0.5;

    // Behind the barrier line, not behind a guessed setback: the stand's front
    // face stands just outside the debris fence it looks over.
    const env = side < 0 ? this.envL[i0] : this.envR[i0];
    const lateral = side * (env + 2.2 + (-zRoof));
    const ox = f.p.x + f.r.x * lateral, oz = f.p.z + f.r.z * lateral;
    const fcx = ox + Math.sin(yawFP) * zMid, fcz = oz + Math.cos(yawFP) * zMid;
    const g = this.footprintGround(fcx, fcz, halfX, halfZ, yawFP, 6, 5);
    let gy = clamp(g.max, g.min, g.min + 2.6);
    gy = clamp(gy, f.p.y - 3.0, f.p.y + 2.5);
    const plinthFoot = Math.min(g.min, gy) - gy - 0.9;

    _m4.makeRotationY(yawFP);
    _m4.setPosition(ox, gy, oz);
    const M = _m4.clone();

    const bs = this.merger.get('render');
    const bm = this.merger.get('metal');
    const bc = this.merger.get('crowdTex');
    bs.setMatrix(M); bm.setMatrix(M); bc.setMatrix(M);
    const conc = new THREE.Color(0.76, 0.75, 0.72);
    const steel = new THREE.Color(0.40, 0.42, 0.44);

    bs.grime(g.min, 1.2, 0.44);
    bs.box(0, plinthFoot / 2, zMid, halfX * 2, -plinthFoot, halfZ * 2,
      _c3.copy(conc).multiplyScalar(0.93));
    bs.grime(null);
    this.pushBarrierBox(fcx, fcz, halfX, halfZ, yawFP, 2.5, 0.45);

    // ── the rake, as ONE sloped quad carrying the crowd sheet.
    // Terracing the concrete AND drawing the crowd on it would be two surfaces
    // fighting over the same pixels; the steps are in the texture's per-row
    // value break, and the silhouette that matters is the top rail.
    const zTop = rows * depth, yTop = rows * rise;
    bc.face(
      -width / 2, 0, 0, width / 2, 0, 0, width / 2, yTop, zTop, -width / 2, yTop, zTop,
      0, 0, bays / 16, rows / 8, new THREE.Color(1, 1, 1),
    );
    // side cheeks close the rake off, front barrier, rear wall
    for (const sgn of [-1, 1] as const) {
      bs.box(sgn * (width / 2 + 0.4), yTop / 2, zTop / 2, 0.4, yTop, zTop, conc);
    }
    bs.box(0, 0.6, -0.22, width + 0.8, 1.2, 0.34, conc);
    bs.box(0, (yTop + 1.6) / 2, zTop + 0.25, width + 0.8, yTop + 1.6, 0.4, conc);

    // ── canopy.
    const canY = yTop + 3.6;
    const trusses = Math.max(6, Math.round(bays / 6));
    for (let k = 0; k <= trusses; k++) {
      const x = -width / 2 + (width * k) / trusses;
      bm.cyl(x, 0, zTop + 0.2, x, canY, zTop + 0.2, 0.13, 0.10, 6, steel);
      bm.cyl(x, canY, zTop + 0.2, x, canY - 1.0, zRoof, 0.10, 0.075, 6, steel);
      bm.cyl(x, canY - 0.4, zTop * 0.55, x, canY - 1.0, zRoof, 0.055, 0.055, 5, steel);
    }
    bm.box(0, canY - 0.6, (zTop + zRoof) / 2, width + 0.8, 0.16, zTop - zRoof + 0.6,
      new THREE.Color(0.52, 0.54, 0.56));
  }

  /**
   * THE PIT COMPLEX — a garage block, its apron, and the pit wall.
   *
   * Sited on `+r`, which is the side `buildPitWall` already builds on and the
   * side `RoadNetwork` grades `envelopePit` for. A circuit without one reads as
   * a closed road however good the rest of the venue is: it is the only piece
   * of architecture on the lap that is unambiguously motorsport.
   */
  private buildPitComplex() {
    const sStart = this.startS();
    const N = this.frames.length;
    const bays = 8;
    const bayW = 13.5;
    const total = bays * bayW;
    const i0 = this.frameAt(sStart - total * 0.45);

    const bs = this.merger.get('render');
    const bm = this.merger.get('metal');
    const bg = this.merger.get('glass');
    const bf = this.merger.get('hoarding');
    const conc = new THREE.Color(0.80, 0.79, 0.77);
    const dark = new THREE.Color(0.22, 0.23, 0.25);
    const glass = new THREE.Color(0.55, 0.62, 0.70);
    const white = new THREE.Color(1, 1, 1);

    for (let k = 0; k < bays; k++) {
      const s = sStart - total * 0.45 + (k + 0.5) * bayW;
      const i = this.frameAt(s);
      const f = this.frames[i];
      const yaw = Math.atan2(f.t.x, f.t.z);
      const yawFP = yaw + Math.PI / 2;
      // Behind the pit lane: the wall, the lane, then the garage frontage.
      const lat = Math.max(f.hw + V_PIT_LANE_OUT,
        this.envR[i] > 0 ? Math.min(this.envR[i] - 1.0, f.hw + V_PIT_LANE_OUT + 6) : f.hw + V_PIT_LANE_OUT);
      const ox = f.p.x + f.r.x * lat, oz = f.p.z + f.r.z * lat;
      const depth = 9.0, halfX = bayW / 2, halfZ = depth / 2;
      const fcx = ox + Math.sin(yawFP) * halfZ, fcz = oz + Math.cos(yawFP) * halfZ;
      const g = this.footprintGround(fcx, fcz, halfX, halfZ, yawFP, 4, 4);
      const gy = clamp(g.max, g.min, g.min + 1.4);

      _m4.makeRotationY(yawFP);
      _m4.setPosition(ox, gy, oz);
      const M = _m4.clone();
      bs.setMatrix(M); bm.setMatrix(M); bg.setMatrix(M); bf.setMatrix(M);

      const H = 6.4;
      bs.grime(g.min, 1.0, 0.40);
      // Shell, open to the lane: the −Z face is dropped so the garage reads as
      // a garage rather than a shed.
      bs.box(0, H / 2, halfZ, bayW, H, depth, conc, 0x3f & ~32);
      bs.grime(null);
      // The opening: a dark recess and a roller lintel.
      bm.box(0, 2.1, 0.35, bayW - 2.2, 4.2, 0.5, dark);
      bm.box(0, 4.5, 0.1, bayW, 0.5, 0.5, _c3.copy(conc).multiplyScalar(0.86));
      // Upper storey: glazed hospitality, which is where the value is — it is
      // the only reflective plane above the barrier line for a kilometre.
      bg.box(0, H + 1.6, 0.55, bayW - 1.0, 2.6, 0.3, glass);
      bs.box(0, H + 3.2, halfZ, bayW, 0.5, depth, conc);
      // Team fascia band over the door.
      vcellUV(VCELL.team0 + (k % 4), _uvr, 1);
      bf.face(
        -bayW / 2 + 0.6, 4.9, 0.02, bayW / 2 - 0.6, 4.9, 0.02,
        bayW / 2 - 0.6, 6.1, 0.02, -bayW / 2 + 0.6, 6.1, 0.02,
        _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, white,
      );
      // Solid: a car that reaches the garages has had a very bad day, but it
      // must not drive through them.
      this.pushBarrierBox(fcx, fcz, halfX, halfZ, yawFP, 3.0, 0.45);
    }

    // The pit wall itself — the existing builder, which already solves the
    // start-line keep-clear volume and the varying half-width.
    this.buildPitWall(sStart);
    void N;
  }

  /**
   * WHAT MAKES IT LEGIBLE AS A RACE TRACK RATHER THAN A WALLED ROAD.
   *
   * Marshal posts at the corner entries, braking boards on the approach to the
   * heavy stops, and a hoarding-faced pit-entry board. All of it instanced or
   * atlased — the dressing must not cost a program or a batch.
   */
  private buildVenueDressing() {
    const N = this.frames.length;
    const bBoard = this.venueMerger.get('hoarding');
    bBoard.identity();
    const white = new THREE.Color(1, 1, 1);

    // ── marshal posts, inside the barrier at every corner entry.
    for (const c of this.corners) {
      const i = this.frameAt(c.s0 - 24);
      const f = this.frames[i];
      const sIdx = c.outside < 0 ? 0 : 1;
      const inX = -c.outside * f.r.x, inZ = -c.outside * f.r.z;
      const x = this.vbx[i * 2 + sIdx] + inX * -1.4;
      const z = this.vbz[i * 2 + sIdx] + inZ * -1.4;
      this.yawBasis(_m4, x, this.terrainAt(x, z), z, Math.atan2(-inX, -inZ));
      this.inst.push('marshalPost', _m4);
    }

    // ── braking boards.
    // 200/150/100/50 m before the apex of the heaviest stops, on the outside,
    // standing behind the barrier where the real ones are. The BARS are what
    // reads at distance; see `distBoard` in the atlas.
    const heavy = this.corners.slice()
      .sort((a, b) => a.radius - b.radius)
      .slice(0, V_BOARD_CORNERS);
    const plates: [number, number][] = [
      [200, VCELL.dist200], [150, VCELL.dist150], [100, VCELL.dist100], [50, VCELL.dist50],
    ];
    for (const c of heavy) {
      const sIdx = c.outside < 0 ? 0 : 1;
      for (const [dist, cell] of plates) {
        const i = this.frameAt(c.s0 - dist);
        const f = this.frames[i];
        const inX = -c.outside * f.r.x, inZ = -c.outside * f.r.z;
        const bx = this.vbx[i * 2 + sIdx], bz = this.vbz[i * 2 + sIdx];
        const by = this.vby[i * 2 + sIdx] + V_BARRIER_H + 0.35;
        // Face the oncoming car: across the road, cantered slightly back.
        const w = 1.30, h = 0.65;
        const tx = f.t.x, tz = f.t.z;
        const x0 = bx - tx * w * 0.5, z0 = bz - tz * w * 0.5;
        const x1 = bx + tx * w * 0.5, z1 = bz + tz * w * 0.5;
        const o = 0.12;
        vcellUV(cell, _uvr, 1);
        bBoard.face(
          x1 + inX * o, by, z1 + inZ * o,
          x0 + inX * o, by, z0 + inZ * o,
          x0 + inX * o, by + h, z0 + inZ * o,
          x1 + inX * o, by + h, z1 + inZ * o,
          _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, white,
        );
      }
    }
    void N;
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  THE HARBOUR STREET VENUE — Monte Carlo.
  //
  //  Everything below is reached ONLY from the `isStreet` constructor arm and
  //  is therefore provably inert on the four incumbent circuits. Cross-
  //  subsystem inputs are duck-typed to the frozen contract seams:
  //    seam 2  road.coveredRanges()          → tunnel bore / portals / lamps
  //    seam 2b terrain.buildOverburden(...)   → the hill the bore runs under
  //                                            (cut-and-cover; see buildTunnel)
  //    seam 3  terrain.seaLevelY / isHarbourWater → quay, moorings
  //    seam 4  this.floodlights              → Environment bakes the tunnel
  //                                            luminaires (floodAlwaysOn)
  //  Every consumer degrades to "build nothing" when a seam is absent.
  // ═══════════════════════════════════════════════════════════════════════

  /** Resolve the street venue's cross-subsystem inputs, once, at boot. */
  /**
   * The two street-only material entries: slate mansards and awning canvas.
   * Built HERE, not in `PropMaterials` — the constructor has no venue and the
   * incumbents must not pay for canvases they never draw. Registered with
   * Environment structurally, exactly the way the tunnel luminaire material is
   * (contract: every new material calls `registerMaterial` at construction).
   */
  private defineStreetMaterials() {
    const envReg = this.ctx.env as unknown as { registerMaterial?: (m: THREE.Material) => void };
    const reg = envReg && typeof envReg.registerMaterial === 'function'
      ? (m: THREE.Material) => envReg.registerMaterial!(m)
      : (_m: THREE.Material) => {};
    const tier = this.ctx.quality.tier;
    {
      const tex = buildSlateTexture(tier === 'low' ? 128 : 256);
      this.mats.disposables.push(tex);
      const mat = new THREE.MeshStandardMaterial({
        map: tex, roughness: 0.88, metalness: 0, vertexColors: true,
        envMapIntensity: 0.7,
      });
      reg(mat);
      this.mats.map.set('slate', { mat, uvScale: 1 / 1.6, cast: true, receive: true });
      this.mats.disposables.push(mat);
    }
    {
      const tex = buildAwningTexture(tier === 'low' ? 128 : 256);
      this.mats.disposables.push(tex);
      // DoubleSide: an awning is seen from underneath half the time it is seen
      // at all, and the count is small enough that the extra fill is noise.
      const mat = new THREE.MeshStandardMaterial({
        map: tex, roughness: 0.92, metalness: 0, vertexColors: true,
        side: THREE.DoubleSide, envMapIntensity: 0.55,
      });
      reg(mat);
      this.mats.map.set('awning', { mat, uvScale: 1, cast: true, receive: true });
      this.mats.disposables.push(mat);
    }
  }

  private streetInit() {
    // Barrier stand-off from the published profile (contract seam 6).
    const m = circuitModule as unknown as {
      getCircuitVenue?: () => { barrierOffset?: number } | undefined;
    };
    if (typeof m.getCircuitVenue === 'function') {
      const v = m.getCircuitVenue();
      if (v && typeof v.barrierOffset === 'number' && v.barrierOffset > 0.4) {
        this.streetOff = v.barrierOffset;
      }
    }
    // Tunnel spans (contract seam 2).
    const road = this.ctx.road as unknown as {
      coveredRanges?: () => { s0: number; s1: number }[];
    };
    if (typeof road.coveredRanges === 'function') {
      const r = road.coveredRanges();
      if (Array.isArray(r)) {
        this.covered = r.filter((rg) => rg
          && Number.isFinite(rg.s0) && Number.isFinite(rg.s1) && rg.s1 - rg.s0 > 8);
      }
    }
    // The sea (contract seam 3).
    const terr = this.ctx.terrain as unknown as {
      seaLevelY?: number;
      isHarbourWater?: (x: number, z: number) => boolean;
    };
    if (typeof terr.isHarbourWater === 'function' && typeof terr.seaLevelY === 'number') {
      this.harbourWater = terr.isHarbourWater.bind(this.ctx.terrain);
      this.seaY = terr.seaLevelY;
    }

    // ── which side of each frame fronts the water, and where the quay edge is.
    // Probed from the road spline (contract note 7: derive, never hard-code).
    const N = this.frames.length;
    this.harbourSide = new Int8Array(N);
    this.harbourEdge = new Float32Array(N);
    if (this.harbourWater) {
      for (let i = 0; i < N; i++) {
        const f = this.frames[i];
        if (this.inCovered(f.s, 6)) continue;
        for (const side of [-1, 1] as const) {
          let found = -1;
          for (let dd = 8; dd <= 42; dd += 2) {
            const lat = side * (f.hw + dd);
            if (this.harbourWater(f.p.x + f.r.x * lat, f.p.z + f.r.z * lat)) { found = dd; break; }
          }
          if (found > 0) {
            // refine the waterline to half a metre
            let edge = found;
            for (let dd = found - 2; dd <= found; dd += 0.5) {
              const lat = side * (f.hw + dd);
              if (this.harbourWater(f.p.x + f.r.x * lat, f.p.z + f.r.z * lat)) { edge = dd; break; }
            }
            this.harbourSide[i] = side;
            this.harbourEdge[i] = f.hw + edge - 0.8;   // coping just behind the line
            break;
          }
        }
      }
      // close single-frame flickers, then smooth the edge inside each run —
      // a quay wall that steps every 2 m is the loudest possible tell
      for (let i = 0; i < N; i++) {
        if (this.harbourSide[i]) continue;
        const p = this.harbourSide[(i - 1 + N) % N], q = this.harbourSide[(i + 1) % N];
        if (p !== 0 && p === q) {
          this.harbourSide[i] = p;
          this.harbourEdge[i] = (this.harbourEdge[(i - 1 + N) % N] + this.harbourEdge[(i + 1) % N]) / 2;
        }
      }
      for (let pass = 0; pass < 2; pass++) {
        const tmp = new Float32Array(N);
        for (let i = 0; i < N; i++) {
          const s0 = this.harbourSide[i];
          if (!s0) { tmp[i] = this.harbourEdge[i]; continue; }
          let sum = 0, cnt = 0;
          for (let dd = -2; dd <= 2; dd++) {
            const k = (i + dd + N) % N;
            if (this.harbourSide[k] === s0) { sum += this.harbourEdge[k]; cnt++; }
          }
          tmp[i] = sum / Math.max(1, cnt);
        }
        this.harbourEdge.set(tmp);
      }
    }

    // ── the Casino plateau: the crest of the climb, measured not named.
    let hi = 0;
    for (let i = 1; i < N; i++) if (this.frames[i].p.y > this.frames[hi].p.y) hi = i;
    this.casinoS = this.frames[hi].s;

    // ── the hairpin and the chicane: where the tyre stacks go.
    if (this.corners.length) {
      const L = this.len;
      const byR = this.corners.slice().sort((a, b) => a.radius - b.radius);
      const hairpin = byR[0];
      this.stackCorners.push(hairpin);
      // the chicane: the first opposite-signed pair after the tunnel exit,
      // failing that the tightest adjacent opposite-signed pair on the lap
      let pair: [Corner, Corner] | null = null;
      if (this.covered.length) {
        const exit = this.covered[0].s1;
        const after = this.corners.slice().sort(
          (a, b) => (((a.s0 - exit) % L) + L) % L - ((((b.s0 - exit) % L) + L) % L),
        );
        for (let k = 0; k + 1 < after.length; k++) {
          const a = after[k], b = after[k + 1];
          if (Math.sign(a.k) !== Math.sign(b.k) && (((b.s0 - a.s1) % L) + L) % L < 90) {
            pair = [a, b];
            break;
          }
        }
      }
      if (!pair) {
        let best = Infinity;
        for (let k = 0; k < this.corners.length; k++) {
          const a = this.corners[k], b = this.corners[(k + 1) % this.corners.length];
          const gap = (((b.s0 - a.s1) % L) + L) % L;
          if (Math.sign(a.k) !== Math.sign(b.k) && gap < 90 && a.radius + b.radius < best) {
            best = a.radius + b.radius;
            pair = [a, b];
          }
        }
      }
      if (pair && pair[0] !== hairpin && pair[1] !== hairpin) {
        this.stackCorners.push(pair[0], pair[1]);
      }
    }
  }

  /** Whether built arc length `s` lies inside a covered (tunnel) span. */
  private inCovered(s: number, margin = 0): boolean {
    const L = this.len;
    for (const rg of this.covered) {
      const d = (((s - rg.s0) % L) + L) % L;
      if (d <= rg.s1 - rg.s0 + margin || d >= L - margin) return true;
    }
    return false;
  }

  /**
   * MONACO PROTECTION — armco at arm's length, the whole lap.
   *
   * The same `vbx/vbz/vby/vt*` tables and the same `venueQuad` winding rule as
   * the permanent-circuit barriers (front faces MUST wind toward the track or
   * FrontSide culls one whole side of the lap), but the line stands at
   * `barrierOffset` (1.6 m) instead of 4 m+, red/white through the corners,
   * concrete wall + low spectator fence on the harbour side, and NO 5.2 m
   * debris fence — the facades stand right there and the fence would erase
   * them. The COLLIDERS are unchanged from the circuit branch: same chord,
   * same array, same `V_FENCE_TOP` gate height, so physics sees exactly the
   * contract it binds today.
   */
  private buildStreetBarriers() {
    const N = this.frames.length;
    const stride = Math.max(1, Math.round(V_BAY / FRAME_STEP));
    const bArm = this.venueMerger.get('galv');
    const bCon = this.venueMerger.get('render');
    const bMesh = this.venueMerger.get('catchMesh');
    const bBoard = this.venueMerger.get('hoarding');
    bArm.identity(); bCon.identity(); bMesh.identity(); bBoard.identity();

    // Paint tints stay AT OR UNDER 1.0: the pass-02 red sat at 1.42 and read
    // as an emissive candy blotch under direct sun (critic: "appears to glow"),
    // because anything over white is over the bloom threshold before lighting
    // even starts. Galvanised map × these = worn signal red / sun-bleached
    // white, non-emissive by construction.
    const armWhite = new THREE.Color(0.92, 0.94, 0.97);
    const armRed = new THREE.Color(0.98, 0.16, 0.13);
    const conc = new THREE.Color(0.80, 0.79, 0.76);
    const meshC = new THREE.Color(0.70, 0.72, 0.74);
    const postC = new THREE.Color(0.68, 0.70, 0.72);
    const white = new THREE.Color(1, 1, 1);

    // Red/white bays through the corners — the loudest street-circuit
    // signature there is. Plain sun-bleached white elsewhere.
    const cornerBit = new Uint8Array(N);
    for (const c of this.corners) {
      if (c.radius > 220) continue;
      const i0 = this.frameAt(c.s0 - 16), i1 = this.frameAt(c.s1 + 12);
      const span = ((i1 - i0 + N) % N) + 1;
      for (let k = 0; k < span; k++) cornerBit[(i0 + k) % N] = 1;
    }

    // ── THE RAILS ARE A REAL W-SECTION NOW ────────────────────────────────
    // Pass 01 drew every street rail as one flat vertical quad, and the critic
    // read it exactly as that. The road venue already owns the correct answer
    // — `W_PROFILE` swept along frames with per-vertex crest/flange shading on
    // the anisotropic galv maps, sigma posts and bolted spacer blocks — so the
    // street rail is built from the same parts, TWO beams high (the stacked
    // double rail every metre of the real principality runs), red/white per
    // bay through the corners.
    //
    // Beam heights ride the ROAD (f.p.y + offsets), not the measured barrier
    // foot: on the seafront the ground beyond the kerb falls to the beach, and
    // a rail keyed to that foot sank until its top edge was below the tarmac —
    // frame 01's "open beach, no barrier" is that defect. The posts still
    // reach down to the real ground, however far down that is.
    const normR = profileNormals(W_PROFILE);
    const arcR = profileArc(W_PROFILE);
    const mirrored = mirrorProfile(W_PROFILE);
    const normL = profileNormals(mirrored);
    const arcL = profileArc(mirrored);
    const shadeFor = (prof: number[]) => {
      const np = prof.length / 2;
      const sh = new Float32Array(np);
      for (let j = 0; j < np; j++) {
        const y = prof[j * 2 + 1];
        sh[j] = 0.68 + 0.28 * smoothstep(-RAIL_HALF, RAIL_HALF * 0.55, y);
      }
      return sh;
    };
    const shadeR = shadeFor(W_PROFILE);
    const shadeL = shadeFor(mirrored);
    /**
     * Per-frame paint: red/white per bay through corners, white elsewhere.
     * The red is WEATHERED per bay — a deterministic hash drifts each red bay
     * toward a chalky bleached tone and each white bay a touch off-white, so
     * the run reads as repainted-over-seasons steel rather than fresh plastic.
     */
    const bleached = new THREE.Color(0.70, 0.30, 0.24);
    const bayHash = (b: number) => {
      const x = Math.sin(b * 12.9898 + 4.1) * 43758.5453;
      return x - Math.floor(x);
    };
    const paintAt = (i: number, out: THREE.Color) => {
      const bayIdx = Math.floor(this.frames[i].s / V_BAY);
      if (!cornerBit[i]) return out.copy(armWhite).multiplyScalar(0.94 + 0.06 * bayHash(bayIdx));
      if (bayIdx & 1) return out.copy(armRed).lerp(bleached, bayHash(bayIdx) * 0.5);
      return out.copy(armWhite).multiplyScalar(0.92 + 0.08 * bayHash(bayIdx));
    };
    /** Paint-region key: which constant colour a frame belongs to. */
    const paintKey = (i: number) =>
      (cornerBit[i] ? 2 : 0) + (Math.floor(this.frames[i].s / V_BAY) & 1);

    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const side = (sIdx === 0 ? -1 : 1) as -1 | 1;
      const types = sIdx === 0 ? this.vtL : this.vtR;
      const prof = side > 0 ? mirrored : W_PROFILE;
      const norm = side > 0 ? normL : normR;
      const arc = side > 0 ? arcL : arcR;
      const shade = side > 0 ? shadeL : shadeR;

      // contiguous Armco runs. None can wrap the lap seam — the start complex
      // is concrete for ±130 m — so a linear walk is exact.
      let i = 0;
      while (i < N) {
        if (types[i] !== 1) { i++; continue; }
        let j = i;
        while (j < N && types[j] === 1) j++;
        this.streetRailRun(bArm, i, j - 1, sIdx, side, prof, norm, arc, shade, paintAt, paintKey);
        i = j;
      }

      // ── concrete walls, spectator fence, hoardings — per V_BAY bay ───────
      let bay = 0;
      for (let k = 0; k < N; k += stride) {
        const type = types[k];
        bay++;
        if (type === 0) continue;             // the pit wall owns this run
        const j2 = (k + stride) % N;
        const f = this.frames[k];
        const fb = this.frames[j2];
        const ax = this.vbx[k * 2 + sIdx], az = this.vbz[k * 2 + sIdx], ay = this.vby[k * 2 + sIdx];
        const bx = this.vbx[j2 * 2 + sIdx], bz = this.vbz[j2 * 2 + sIdx], by = this.vby[j2 * 2 + sIdx];
        const inX = -side * f.r.x, inZ = -side * f.r.z;

        if (type === 2) {
          const h = V_WALL_H;
          // Top edge referenced to the ROAD where the ground falls away (the
          // same beach failure as the rails): the base stays buried at the
          // measured foot, the wall face just grows taller on the outside.
          const ta = Math.max(ay + h, f.p.y + h - 0.55);
          const tb = Math.max(by + h, fb.p.y + h - 0.55);
          bCon.grime(Math.min(ay, by), 0.7, 0.45);
          this.venueQuad(bCon, side, ax, az, bx, bz, ay, by, ta, tb, 0, 0,
            0, 0, V_BAY, h, conc);
          // top cap, wound up — inherits the same side inversion as the face
          const capX = inX * -V_BARRIER_T, capZ = inZ * -V_BARRIER_T;
          const capC = _c3.copy(conc).multiplyScalar(1.06);
          if (side > 0) {
            bCon.face(bx, tb, bz, ax, ta, az,
              ax + capX, ta, az + capZ, bx + capX, tb, bz + capZ,
              0, 0, V_BAY, V_BARRIER_T, capC);
          } else {
            bCon.face(ax, ta, az, bx, tb, bz,
              bx + capX, tb, bz + capZ, ax + capX, ta, az + capZ,
              0, 0, V_BAY, V_BARRIER_T, capC);
          }
          bCon.grime(null);

          // harbour side: low spectator fence standing on the wall
          if (this.harbourSide && this.harbourSide[k] === side
            && Math.abs(this.startDs(f.s)) > 130) {
            const rise = 1.0;                  // fence panel above the wall cap
            bArm.identity();
            bArm.cyl(ax, ta - 0.5, az, ax, ta + rise, az, 0.042, 0.036, 5, postC, false, true);
            this.venueQuad(bMesh, side, ax, az, bx, bz,
              ta, tb, ta + rise, tb + rise, 0, 0,
              0, 1, V_BAY / 2, 0.5, meshC);
          }
          continue;
        }

        // sponsor hoardings: short runs on the straights only — the corners
        // keep their red/white rail bare, Monaco-fashion
        if (!cornerBit[k] && (bay % 8) < 3 && !this.inCovered(f.s, 10)) {
          const o = V_HOARD_IN;
          // keyed to the road, like the rails — a board keyed to a beach foot
          // buries itself
          const hy0 = Math.max(ay, f.p.y - 0.75);
          const hy1 = Math.max(by, fb.p.y - 0.75);
          vcellUV(HOARD_CELLS[bay % HOARD_CELLS.length], _uvr, 2);
          this.venueQuad(bBoard, side,
            ax + inX * o, az + inZ * o, bx + inX * o, bz + inZ * o,
            hy0 + V_HOARD_Y0, hy1 + V_HOARD_Y0, hy0 + V_HOARD_Y1, hy1 + V_HOARD_Y1,
            0, 0, _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, white);
        }
      }

      // ── colliders: a CLOSED RING, both sides, no exceptions ──────────────
      // Live QA: a car that ran wide DROVE INTO THE SEA. The old chain broke
      // at every type-0 frame (the pit-wall span) and at the lap seam when N
      // was not a multiple of the chord stride, which left 4–10 m diagonal
      // holes at each end of the pit wall — straight onto the harbour basin.
      // The pit wall still publishes its own overlapping run; physics caps
      // duplicated contacts to one wall's impulse budget, so overlap is safe
      // and a hole is not. The vbx line is defined on every frame (it eases
      // out around the start complex), so the ring is walked unconditionally
      // and closed explicitly back to its first point.
      const cs = Math.max(1, Math.round(V_COLLIDER_CHORD / FRAME_STEP));
      let px = 0, pz = 0, have = false;
      let fx = 0, fz = 0;
      for (let i = 0; i < N; i += cs) {
        const x = this.vbx[i * 2 + sIdx], z = this.vbz[i * 2 + sIdx];
        if (!have) { fx = x; fz = z; }
        if (have) this.pushBarrier(px, pz, x, z, V_FENCE_TOP, types[i] === 2 ? 0.45 : 0.38);
        px = x; pz = z; have = true;
      }
      if (have) this.pushBarrier(px, pz, fx, fz, V_FENCE_TOP, 0.4);
    }

    // ── tyre stacks at the chicane and the hairpin only. Stacks everywhere
    // would hide the armco this venue exists to show.
    for (const c of this.stackCorners) {
      const sIdx = c.outside < 0 ? 0 : 1;
      const i0 = this.frameAt(c.s0 - 10), i1 = this.frameAt(c.s1 + 6);
      const span = ((i1 - i0 + N) % N) + 1;
      for (let k = 0; k < span; k += 2) {
        const i = (i0 + k) % N;
        const f = this.frames[i];
        const inX = -c.outside * f.r.x, inZ = -c.outside * f.r.z;
        const x = this.vbx[i * 2 + sIdx] + inX * 0.36;
        const z = this.vbz[i * 2 + sIdx] + inZ * 0.36;
        this.yawBasis(_m4, x, this.vby[i * 2 + sIdx], z, Math.atan2(f.t.x, f.t.z) + k);
        this.inst.push('tyreStack', _m4,
          (k & 2) ? _c1.setRGB(10, 10, 9.5) : _c1.setRGB(1, 1, 1));
      }
    }
  }

  /**
   * One contiguous street Armco run: TWO stacked W-beams swept along the
   * published barrier line, sigma posts every frame (2 m) reaching down to the
   * real ground, and a bolted spacer block behind the top beam. Same profile,
   * same galv maps, same shading rules as the road venue's guardrail — the
   * only things street about it are the line it stands on and the paint.
   */
  private streetRailRun(
    b: RawBuilder, i0: number, i1: number, sIdx: number, side: -1 | 1,
    prof: number[], norm: number[], arc: number[], shade: Float32Array,
    paint: (i: number, out: THREE.Color) => THREE.Color,
    paintKey: (i: number) => number,
  ) {
    const n = i1 - i0 + 1;
    if (n < 2) return;
    // Rebased frames ON the barrier line, Y at the road crown PLUS the
    // banking arm (f.r.y × lateral — the same term railRun bakes): the beams
    // ride the road, the posts take up whatever the ground does below them.
    const framesLocal: Frame[] = [];
    for (let i = i0; i <= i1; i++) {
      const f = this.frames[i];
      const bx = this.vbx[i * 2 + sIdx], bz = this.vbz[i * 2 + sIdx];
      const latMag = Math.hypot(bx - f.p.x, bz - f.p.z);
      const side2 = sIdx === 0 ? -1 : 1;
      framesLocal.push({
        p: new THREE.Vector3(bx, f.p.y + f.r.y * side2 * latMag, bz),
        t: f.t, r: f.r, u: f.u, hw: f.hw, k: f.k, s: f.s,
      });
    }
    const grimeBase = (li: number) => this.vby[(i0 + li) * 2 + sIdx];
    // lower beam centre 0.30, upper at the road-venue standard height
    const upperV = RAIL_TOP - RAIL_HALF;
    // ── CRISP BAYS. One sweep over the whole run interpolates ring colour
    // across every 2 m segment, and with 4 m bays that made HALF the rail a
    // red→white gradient — the critic's "melted-candy smear". Sweeping each
    // constant-paint span separately (spans share their boundary ring, each
    // side emitting it in its own colour) turns every bay edge into a hard
    // paint line, which is what a masked-and-sprayed rail actually has.
    let a = 0;
    while (a < n - 1) {
      let e = a;
      while (e < n - 1 && paintKey(i0 + e + 1) === paintKey(i0 + a)) e++;
      const end = Math.min(e + 1, n - 1);          // include the boundary ring
      paint(i0 + a, _c3);
      const runC = _c3.clone();
      const tint = (_li: number, out: THREE.Color) => out.copy(runC);
      for (const v of [0.30, upperV]) {
        sweep(b, framesLocal, a, end, prof, norm, arc,
          0, v, tint, undefined, true, shade, grimeBase, 0.6, 0.32);
      }
      a = end;
    }
    // posts + bolted spacer blocks, every frame — 2 m module like the real rail
    for (let li = 0; li < n; li++) {
      const i = i0 + li;
      const f = this.frames[i];
      const px = framesLocal[li].p.x, pz = framesLocal[li].p.z;
      const beamY = framesLocal[li].p.y + upperV;
      const groundY = this.terrainAt(px, pz);
      const footY = Math.min(groundY, f.p.y + 0.1) - 0.4;
      const h = Math.max(0.55, beamY - footY);
      const yaw = Math.atan2(f.t.x, f.t.z);
      _m4.makeRotationY(yaw);
      _m4b.makeScale(1, h, 1);                  // prototype spans y ∈ [−1, 0]
      _m4.multiply(_m4b);
      _m4.setPosition(px, beamY, pz);
      // Posts stay GALVANIZED — real principality rails are painted on the
      // beam faces only; a red sigma post is what made the run read as a
      // slot-car kit. The spacer block sits on the painted beam, so it keeps
      // the bay colour.
      this.inst.push('railPost', _m4, _c1.setRGB(0.96, 0.97, 0.99));
      // spacer + bolts facing the carriageway, on the top beam
      this.basis(_m4, px, beamY, pz, -side * f.r.x, 0, -side * f.r.z);
      paint(i, _c1);
      this.inst.push('railHead', _m4, _c1);
    }
  }

  /**
   * The pit complex at street-circuit scale: six garages on a lane the
   * profile's `envelopePit` grades, one glazed hospitality storey, team
   * fascias. The pit WALL is buildPitWall's, called once from
   * buildStartFinish — the circuit branch's double call is a documented
   * defect this branch avoids.
   */
  private buildStreetPit() {
    const sStart = this.startS();
    const bays = 6;
    const bayW = 11.0;
    const total = bays * bayW;

    const bs = this.merger.get('render');
    const bm = this.merger.get('metal');
    const bg = this.merger.get('glass');
    const bf = this.merger.get('hoarding');
    const cream = new THREE.Color(0.80, 0.75, 0.62);
    const dark = new THREE.Color(0.20, 0.21, 0.23);
    const glass = new THREE.Color(0.55, 0.62, 0.70);
    const white = new THREE.Color(1, 1, 1);

    for (let k = 0; k < bays; k++) {
      const s = sStart - total * 0.5 + (k + 0.5) * bayW;
      const i = this.frameAt(s);
      const f = this.frames[i];
      const yaw = Math.atan2(f.t.x, f.t.z);
      const yawFP = yaw + Math.PI / 2;
      const lat = f.hw + V_PIT_LANE_OUT;
      const ox = f.p.x + f.r.x * lat, oz = f.p.z + f.r.z * lat;
      const depth = 7.5, halfX = bayW / 2, halfZ = depth / 2;
      const fcx = ox + Math.sin(yawFP) * halfZ, fcz = oz + Math.cos(yawFP) * halfZ;
      const g = this.footprintGround(fcx, fcz, halfX, halfZ, yawFP, 4, 4);
      const gy = clamp(g.max, g.min, g.min + 1.4);

      _m4.makeRotationY(yawFP);
      _m4.setPosition(ox, gy, oz);
      const M = _m4.clone();
      bs.setMatrix(M); bm.setMatrix(M); bg.setMatrix(M); bf.setMatrix(M);

      const H = 5.2;
      bs.grime(g.min, 1.0, 0.40);
      bs.box(0, H / 2, halfZ, bayW, H, depth, cream, 0x3f & ~32);
      bs.grime(null);
      bm.box(0, 1.9, 0.35, bayW - 1.8, 3.8, 0.5, dark);
      bm.box(0, 4.0, 0.1, bayW, 0.45, 0.5, _c3.copy(cream).multiplyScalar(0.86));
      bg.box(0, H + 1.3, 0.55, bayW - 1.0, 2.2, 0.3, glass);
      bs.box(0, H + 2.6, halfZ, bayW, 0.45, depth, cream);
      vcellUV(VCELL.team0 + (k % 4), _uvr, 1);
      bf.face(
        -bayW / 2 + 0.5, 4.1, 0.02, bayW / 2 - 0.5, 4.1, 0.02,
        bayW / 2 - 0.5, 5.1, 0.02, -bayW / 2 + 0.5, 5.1, 0.02,
        _uvr.u0, _uvr.v0, _uvr.u1, _uvr.v1, white,
      );
      this.pushBarrierBox(fcx, fcz, halfX, halfZ, yawFP, 3.0, 0.45);
    }
  }

  /** One grandstand on the piscine front — the only stand off the pit straight. */
  private buildPiscineStand() {
    if (!this.harbourSide) return;
    const N = this.frames.length;
    let bestLen = 0, bestStart = 0, bestSide = 0;
    let i = 0;
    while (i < N) {
      const s0 = this.harbourSide[i];
      if (!s0) { i++; continue; }
      let j = i;
      while (j < N && this.harbourSide[j] === s0) j++;
      if (j - i > bestLen) { bestLen = j - i; bestStart = i; bestSide = s0; }
      i = j;
    }
    if (bestLen * FRAME_STEP < 140) return;
    const iAt = (bestStart + Math.round(bestLen * 0.6)) % N;
    const f = this.frames[iAt];
    const side = -bestSide as -1 | 1;      // landward, looking over the pool front
    if (Math.abs(this.startDs(f.s)) < 170) return;   // never into the start complex
    this.venueStand(f.s, side, 26);
    const env = side < 0 ? this.envL[iAt] : this.envR[iAt];
    const lat = side * (env + 12);
    this.claimed.push({ x: f.p.x + f.r.x * lat, z: f.p.z + f.r.z * lat, r: 22 });
  }

  /**
   * White half-annulus arch header proud of a facade — the cheapest belle-
   * époque tell there is. Emitted in the given local frame, in the XY plane
   * at `zP`, spanning θ = π…0 left to right so the ring winds toward +Z.
   */
  private archHeader(
    b: RawBuilder, M: THREE.Matrix4, cx: number, y: number, r: number, zP: number,
    col: THREE.Color,
  ) {
    b.setMatrix(M);
    b.group();
    const segs = 6, band = 0.22;
    let p0x = cx - r, p0y = y, q0x = cx - r - band, q0y = y;
    for (let k = 1; k <= segs; k++) {
      const th = Math.PI - (k / segs) * Math.PI;
      const p1x = cx + Math.cos(th) * r, p1y = y + Math.sin(th) * r;
      const q1x = cx + Math.cos(th) * (r + band), q1y = y + Math.sin(th) * (r + band);
      b.face(p0x, p0y, zP, p1x, p1y, zP, q1x, q1y, zP, q0x, q0y, zP,
        0, 0, 0.4, band, col);
      p0x = p1x; p0y = p1y; q0x = q1x; q0y = q1y;
    }
  }

  /**
   * One belle-époque street block. Origin at the plan centre on the lowest
   * footprint corner (placement rule: level + skirt down, nothing floats);
   * local +Z faces the track. The FRONT carries the full kit — punched
   * openings with reveals via `addFacade`, balustraded balconies, cornices,
   * pilasters, striped awnings, mansard roof band with dormers — and the
   * returns and rear are plain masonry, because the camera lives on the road.
   */
  private addStreetBlock(
    x: number, z: number, yaw: number, w: number, d: number, storeys: number,
    rng: RNG, grand: boolean,
  ) {
    const bs = this.merger.get('render');
    const br = this.merger.get('slate');
    const bIron = this.merger.get('metal');
    const bAwn = this.merger.get('awning');
    // ── EIGHT palette combos, not five colours ──────────────────────────────
    // Wall ≤ 0.83 so the render material's ×1.8 gain cannot clip a sunlit
    // wall; each combo carries its own trim, SHUTTER colour and awning
    // colourway so two neighbouring blocks in the same wall tint still differ.
    const palette: {
      wall: THREE.Color; trim: THREE.Color; shutter: THREE.Color; awn: number;
    }[] = [
      { wall: new THREE.Color(0.82, 0.76, 0.62), trim: new THREE.Color(0.91, 0.90, 0.87), shutter: new THREE.Color(0.30, 0.38, 0.34), awn: 0 },   // cream / sage
      { wall: new THREE.Color(0.80, 0.66, 0.44), trim: new THREE.Color(0.90, 0.88, 0.83), shutter: new THREE.Color(0.26, 0.32, 0.41), awn: 1 },   // ochre / gustavian blue
      { wall: new THREE.Color(0.74, 0.52, 0.38), trim: new THREE.Color(0.88, 0.86, 0.82), shutter: new THREE.Color(0.24, 0.34, 0.29), awn: 2 },   // terracotta / green
      { wall: new THREE.Color(0.81, 0.68, 0.60), trim: new THREE.Color(0.92, 0.91, 0.88), shutter: new THREE.Color(0.33, 0.34, 0.37), awn: 0 },   // rose / dove grey
      { wall: new THREE.Color(0.78, 0.75, 0.66), trim: new THREE.Color(0.89, 0.88, 0.84), shutter: new THREE.Color(0.36, 0.28, 0.23), awn: 2 },   // pale stone / walnut
      { wall: new THREE.Color(0.77, 0.71, 0.52), trim: new THREE.Color(0.90, 0.89, 0.85), shutter: new THREE.Color(0.27, 0.35, 0.31), awn: 1 },   // sand / green
      { wall: new THREE.Color(0.71, 0.75, 0.72), trim: new THREE.Color(0.91, 0.91, 0.89), shutter: new THREE.Color(0.29, 0.31, 0.42), awn: 0 },   // eau-de-nil / blue
      { wall: new THREE.Color(0.83, 0.70, 0.49), trim: new THREE.Color(0.91, 0.89, 0.84), shutter: new THREE.Color(0.32, 0.25, 0.28), awn: 2 },   // apricot / aubergine
    ];
    const pal = rng.pick(palette);
    const col = pal.wall;
    const trim = pal.trim;
    // Per-block proportion jitter: identical floor heights on every block was
    // half of the "one prefab repeated" read — a street's cornice line steps.
    const groundH = 3.5 + rng.range(0, 0.5), storeyH = 2.95 + rng.range(0, 0.3);
    const h = groundH + (storeys - 1) * storeyH;
    // Two roofscapes: mansard (slate band + dormers) or flat behind a parapet
    // (pale gravel deck + rooftop clutter). The mix is what breaks the
    // ridge-line repetition in the vista frames.
    const mansard = rng.next() < 0.68;
    const roofRise = mansard ? rng.range(1.9, 2.5) : 0.9;

    const c = Math.cos(yaw), s = Math.sin(yaw);
    const probe = (lx: number, lz: number) =>
      this.terrainAt(x + lx * c + lz * s, z - lx * s + lz * c);
    let lo = Infinity;
    for (const [px, pz] of [[w / 2, d / 2], [-w / 2, d / 2], [w / 2, -d / 2], [-w / 2, -d / 2]] as const) {
      lo = Math.min(lo, probe(px, pz));
    }
    const skirt = Math.max(0.35, probe(0, 0) - lo + 0.5);
    _m4.makeRotationY(yaw);
    _m4.setPosition(x, lo, z);
    const M = _m4.clone();
    const halfD = d / 2;
    guardOpen('streetBlock', M, w / 2 + 1.3, halfD + 1.3, -skirt - 0.2, h + roofRise + 1.8);

    // ── front facade: full belle-époque layout ──────────────────────────────
    type Hole = { x0: number; y0: number; x1: number; y1: number; glass: boolean; lit: boolean };
    const litChance = 0.24;
    const holes: Hole[] = [];
    /** Upper-storey french windows on the FRONT, kept for the ornament passes. */
    const wins: { cx: number; x0: number; x1: number; y0: number; y1: number; st: number }[] = [];
    const perStorey = clamp(Math.floor(w / 3.0), 2, 5);
    for (let st = 1; st < storeys; st++) {
      const base = groundH + (st - 1) * storeyH;
      for (let k = 0; k < perStorey; k++) {
        const cx = -w / 2 + (w * (k + 1)) / (perStorey + 1);
        holes.push({
          x0: cx - 0.56, y0: base + 0.32, x1: cx + 0.56, y1: base + 2.37,
          glass: true, lit: rng.next() < litChance,
        });
        wins.push({ cx, x0: cx - 0.56, x1: cx + 0.56, y0: base + 0.32, y1: base + 2.37, st });
      }
    }
    const nArc = clamp(Math.floor(w / 3.4), 2, 4);
    const arcXs: number[] = [];
    for (let k = 0; k < nArc; k++) {
      const cx = -w / 2 + (w * (k + 1)) / (nArc + 1);
      holes.push({
        x0: cx - 0.85, y0: 0.12, x1: cx + 0.85, y1: 2.9,
        glass: k !== (nArc >> 1), lit: rng.next() < 0.3,
      });
      arcXs.push(cx);
    }
    // holes shift into the facade frame (translated −skirt); `wins` stays in
    // the M frame the relief passes below emit in — do NOT shift it.
    for (const ho of holes) { ho.y0 += skirt; ho.y1 += skirt; }
    _m4b.makeRotationY(0);
    _m4.makeTranslation(0, -skirt, halfD);
    _m4b.multiply(_m4);
    _m4b.premultiply(M);
    this.addFacade('render', _m4b.clone(), w, h + skirt, 0.32, holes, col, lo, 0.60);

    // ── returns + rear: same plaster, sparse openings, real cornice returns —
    // "facade treatment on ALL faces": the returns are what the ridge-line and
    // three-quarter shots actually see.
    const sides: { ang: number; half: number; wF: number; punched: boolean }[] = [
      { ang: Math.PI, half: halfD, wF: w, punched: false },
      { ang: Math.PI / 2, half: w / 2, wF: d, punched: true },
      { ang: -Math.PI / 2, half: w / 2, wF: d, punched: true },
    ];
    for (const fc of sides) {
      const sh: Hole[] = [];
      if (fc.punched) {
        const perS = clamp(Math.floor(d / 3.4), 1, 3);
        for (let st = 1; st < storeys; st++) {
          const base = groundH + (st - 1) * storeyH + skirt;
          for (let k = 0; k < perS; k++) {
            const cx = -fc.wF / 2 + (fc.wF * (k + 1)) / (perS + 1);
            sh.push({
              x0: cx - 0.55, y0: base + 0.5, x1: cx + 0.55, y1: base + 1.9,
              glass: true, lit: rng.next() < 0.12,
            });
          }
        }
      }
      _m4b.makeRotationY(fc.ang);
      _m4.makeTranslation(0, -skirt, fc.half);
      _m4b.multiply(_m4);
      _m4b.premultiply(M);
      this.addFacade('render', _m4b.clone(), fc.wF, h + skirt, 0.32, sh, col, lo, 0.60);
    }

    // ── white reliefs. The builder transform rule applies: set immediately
    // before each primitive — addFacade above touched this same builder.
    // String courses per storey, wrapped around all four faces.
    for (let st = 1; st < storeys; st++) {
      const yb = groundH + (st - 1) * storeyH;
      bs.setMatrix(M);
      bs.box(0, yb - 0.10, 0, w + 0.18, 0.16, d + 0.18, trim, 0x3f & ~4 & ~8);
    }
    // two-step crowning cornice with a frieze bead under it, all faces
    bs.setMatrix(M);
    bs.box(0, h - 0.30, 0, w + 0.22, 0.13, d + 0.22, trim, 0x3f & ~4 & ~8);
    bs.box(0, h + 0.10, 0, w + 0.42, 0.30, d + 0.42, trim);
    bs.box(0, h + 0.32, 0, w + 0.56, 0.12, d + 0.56, trim);
    for (const sgn of [-1, 1] as const) {
      bs.setMatrix(M);
      bs.box(sgn * (w / 2 - 0.33), h / 2, halfD + 0.045, 0.66, h, 0.11,
        _c3.copy(col).multiplyScalar(1.08));
    }

    // ── per-window ornament: sills, under-sill weather streaks, shutters ───
    const shutterCh = grand ? 0.4 : 0.8;
    for (const wn of wins) {
      const wh = wn.y1 - wn.y0;
      bs.setMatrix(M);
      // weather streak washing down from the sill — the age story at 10 m
      bs.face(wn.x0 + 0.06, wn.y0 - 0.62, halfD + 0.012, wn.x1 - 0.06, wn.y0 - 0.62, halfD + 0.012,
        wn.x1 - 0.06, wn.y0 - 0.02, halfD + 0.012, wn.x0 + 0.06, wn.y0 - 0.02, halfD + 0.012,
        0, 0, 1.0, 0.6, _c3.copy(col).multiplyScalar(0.80));
      // projecting stone sill
      bs.box(wn.cx, wn.y0 - 0.05, halfD + 0.08, (wn.x1 - wn.x0) + 0.24, 0.09, 0.22, trim);
      // moulded window surround head
      bs.box(wn.cx, wn.y1 + 0.10, halfD + 0.06, (wn.x1 - wn.x0) + 0.30, 0.14, 0.16, trim);
      if (rng.bool(shutterCh)) {
        for (const sg of [-1, 1] as const) {
          const sx = sg < 0 ? wn.x0 - 0.20 : wn.x1 + 0.20;
          bs.setMatrix(M);
          bs.box(sx, (wn.y0 + wn.y1) / 2, halfD + 0.045, 0.36, wh - 0.06, 0.05, pal.shutter);
          // louvre mid-rail — one line is enough to say "shutter" at 15 m
          bs.box(sx, (wn.y0 + wn.y1) / 2, halfD + 0.078, 0.36, 0.05, 0.02,
            _c3.copy(pal.shutter).multiplyScalar(0.78));
        }
      }
    }

    // ── balconies ──────────────────────────────────────────────────────────
    if (grand) {
      // full-width stone balustraded balconies on the grander blocks
      for (let st = 1; st < storeys; st++) {
        if (!rng.bool(0.8)) continue;
        const yb = groundH + (st - 1) * storeyH;
        bs.setMatrix(M);
        bs.box(0, yb + 0.07, halfD + 0.26, w * 0.84, 0.14, 0.60, trim);
        bs.box(0, yb + 0.52, halfD + 0.52, w * 0.84, 0.76, 0.09,
          _c3.copy(trim).multiplyScalar(0.96));
        bs.box(0, yb + 0.95, halfD + 0.52, w * 0.84, 0.10, 0.14, trim);
      }
    } else {
      // wrought-iron juliet balconies on the french windows of the lower
      // storeys — the single loudest belle-époque tell after the mansard.
      // Held to storeys 1–3: that is where the road camera actually looks.
      const iron = new THREE.Color(0.085, 0.09, 0.10);
      for (const wn of wins) {
        if (wn.st > 3 || !rng.bool(0.65)) continue;
        const bw = (wn.x1 - wn.x0) + 0.52;
        const yb = wn.y0 - 0.02;
        bs.setMatrix(M);
        bs.box(wn.cx, yb - 0.06, halfD + 0.22, bw + 0.14, 0.10, 0.48, trim);   // stone deck
        bIron.setMatrix(M);
        bIron.box(wn.cx, yb + 0.44, halfD + 0.45, bw, 0.045, 0.045, iron);     // top rail
        bIron.box(wn.cx, yb + 0.10, halfD + 0.45, bw, 0.028, 0.028, iron);     // kick rail
        const nb = clamp(Math.round(bw / 0.30), 4, 6);
        for (let bi = 0; bi <= nb; bi++) {
          const bx2 = wn.cx - bw / 2 + (bw * bi) / nb;
          bIron.box(bx2, yb + 0.26, halfD + 0.45, 0.022, 0.38, 0.022, iron, 0x33);
        }
        for (const sg of [-1, 1] as const) {
          bIron.box(wn.cx + sg * (bw / 2), yb + 0.44, halfD + 0.235, 0.04, 0.04, 0.43, iron);
        }
      }
    }

    // arched headers over the arcade on the grander blocks
    if (grand) {
      _m4b.makeRotationY(0);
      _m4b.premultiply(M);
      const Mf = _m4b.clone();
      for (const cx of arcXs) this.archHeader(bs, Mf, cx, 2.9, 0.85, halfD + 0.035, trim);
    }

    // ── the shopfront layer: fascia band + CANVAS awnings with real sag ────
    // Own material (`awning`): the pass-01 awnings borrowed the venue barrier
    // stripe and the critic caught the copy-paste. Narrow fabric stripes, a
    // per-palette colourway, and a two-chord belly with a hanging valance.
    if (!grand) {
      bs.setMatrix(M);
      bs.box(0, 3.30, halfD + 0.05, w * 0.92, 0.52, 0.10,
        _c3.copy(pal.shutter).multiplyScalar(1.12));
      if (rng.bool(0.75)) {
        const band = awningV(pal.awn);
        const vMid = (band.v0 + band.v1) / 2;
        const cWhite = new THREE.Color(1, 1, 1);
        const shadowC = new THREE.Color(0.86, 0.86, 0.86);
        for (const cx of arcXs) {
          if (!rng.bool(0.8)) continue;
          const wA = 2.4;
          const yTop = 3.02, yHem = 2.42;
          const z0a = halfD + 0.06, z1a = halfD + 1.05;
          const zMid = (z0a + z1a) / 2;
          const yMid = (yTop + yHem) / 2 - 0.16;      // the canvas belly
          bAwn.setMatrix(M);
          // outer chord: hem → belly (u along the width, stripes at 1 m tile)
          bAwn.face(cx - wA / 2, yHem, z1a, cx + wA / 2, yHem, z1a,
            cx + wA / 2, yMid, zMid, cx - wA / 2, yMid, zMid,
            0, band.v0 + 0.05, wA, vMid, cWhite);
          // inner chord: belly → wall bar
          bAwn.face(cx - wA / 2, yMid, zMid, cx + wA / 2, yMid, zMid,
            cx + wA / 2, yTop, z0a, cx - wA / 2, yTop, z0a,
            0, vMid, wA, band.v1, shadowC);
          // hanging valance off the hem
          bAwn.face(cx - wA / 2, yHem - 0.24, z1a, cx + wA / 2, yHem - 0.24, z1a,
            cx + wA / 2, yHem, z1a, cx - wA / 2, yHem, z1a,
            0, band.v0, wA, band.v0 + 0.05, cWhite);
        }
      }
    }

    // ── the ROOF. Pass-02's flat tops were the loudest failure in the dawn
    // vista: the full-footprint cap was a painted-metal slab at 0.86 albedo
    // and clipped to paper white in any direct sun. Every top surface is now
    // COURSED SLATE (dark blue-grey map, roughness 0.88 — physically unable
    // to blow out) and the flat variant reads as a real roof deck behind a
    // parapet with chimneys and plant clutter, not an unshaded lid.
    const slateTint = new THREE.Color(0.96, 0.98, 1.03);
    const deckTint = new THREE.Color(0.80, 0.83, 0.90);   // × slate map ≈ 0.3 albedo
    if (mansard) {
      const inset = Math.min(1.5, Math.min(w, d) * 0.18);
      const ex = w / 2 + 0.28, ez = halfD + 0.28;
      const tx = w / 2 - inset, tz = halfD - inset, ty = h + roofRise;
      br.setMatrix(M);
      br.face(-ex, h, ez, ex, h, ez, tx, ty, tz, -tx, ty, tz, 0, 0, w, 2.6, slateTint);
      br.face(ex, h, -ez, -ex, h, -ez, -tx, ty, -tz, tx, ty, -tz, 0, 0, w, 2.6, slateTint);
      br.face(ex, h, ez, ex, h, -ez, tx, ty, -tz, tx, ty, tz, 0, 0, d, 2.6, slateTint);
      br.face(-ex, h, -ez, -ex, h, ez, -tx, ty, tz, -tx, ty, -tz, 0, 0, d, 2.6, slateTint);
      // crown deck: slate courses too, a shade darker than the band — from the
      // vista stations this IS the roof, so it takes the real material
      br.box(0, ty + 0.07, 0, tx * 2 + 0.2, 0.14, tz * 2 + 0.2, deckTint);
      // zinc ridge trim: a narrow edging line only, never a slab
      bIron.setMatrix(M);
      bIron.box(0, ty + 0.16, tz, tx * 2 + 0.2, 0.06, 0.18, _c3.setRGB(0.42, 0.44, 0.48));
      bIron.box(0, ty + 0.16, -tz, tx * 2 + 0.2, 0.06, 0.18, _c3.setRGB(0.42, 0.44, 0.48));
      const nd = clamp(Math.floor(w / 5.5), 1, 3);
      for (let k = 0; k < nd; k++) {
        const dx = (k - (nd - 1) / 2) * (w / (nd + 0.4));
        const dz = halfD - inset * 0.55;
        br.setMatrix(M);
        br.box(dx, h + 0.75, dz, 1.0, 1.5, 1.0, slateTint);
        const g2 = this.merger.get(rng.bool(0.3) ? 'lit' : 'glass');
        g2.setMatrix(M);
        g2.face(dx - 0.28, h + 0.35, dz + 0.51, dx + 0.28, h + 0.35, dz + 0.51,
          dx + 0.28, h + 1.15, dz + 0.51, dx - 0.28, h + 1.15, dz + 0.51,
          0, 0, 1, 1, _c1.setRGB(1, 1, 1));
      }
    } else {
      // flat roof: parapet ring in the wall render, slate-grey deck sunk
      // behind it so the parapet's own shadow lies across the deck edge
      const px2 = w / 2 + 0.12, pz2 = halfD + 0.12;
      bs.setMatrix(M);
      bs.box(0, h + 0.45, pz2, w + 0.36, 0.9, 0.24, _c3.copy(col).multiplyScalar(0.97));
      bs.box(0, h + 0.45, -pz2, w + 0.36, 0.9, 0.24, _c3.copy(col).multiplyScalar(0.97));
      bs.box(px2, h + 0.45, 0, 0.24, 0.9, d + 0.12, _c3.copy(col).multiplyScalar(0.97));
      bs.box(-px2, h + 0.45, 0, 0.24, 0.9, d + 0.12, _c3.copy(col).multiplyScalar(0.97));
      br.setMatrix(M);
      br.box(0, h + 0.14, 0, w - 0.3, 0.24, d - 0.3, deckTint);
      // plant clutter: an access head and a low tank, the two shapes that say
      // "someone maintains this roof" from the vista stations
      bIron.setMatrix(M);
      bIron.box(w * rng.range(-0.24, 0.24), h + 0.85, d * rng.range(-0.2, 0.2),
        1.5, 1.2, 1.8, _c3.setRGB(0.36, 0.38, 0.41));
      if (rng.bool(0.6)) {
        bIron.box(w * rng.range(-0.3, 0.3), h + 0.62, -d * 0.24,
          1.0, 0.7, 1.0, _c3.setRGB(0.30, 0.32, 0.35));
      }
    }
    if (rng.bool(0.8)) {
      bs.setMatrix(M);
      bs.box(w * 0.3 * (rng.bool() ? 1 : -1), h + roofRise + 0.55, 0, 0.7, 1.3, 0.55,
        _c3.copy(col).multiplyScalar(0.94));
    }
    if (rng.bool(0.5)) {
      bs.setMatrix(M);
      bs.box(w * rng.range(-0.35, -0.15), h + roofRise + 0.45, d * 0.18, 0.55, 1.1, 0.5,
        _c3.copy(col).multiplyScalar(0.90));
    }
    guardClose();
  }

  /**
   * The frame-walking facade placer: belle-époque blocks lining the lap just
   * behind the barriers, both sides, with varied heights and setbacks so the
   * skyline reads designed. Denser through the climb / Casino / harbour
   * front, sparser on the tunnel approach; the quay side, the tunnel span and
   * the start complex are left to their own builders.
   */
  private buildStreetFacades() {
    const rng = new RNG(0x0c1a0b5);
    const L = this.len;
    const budget = this.cfg.streetBlocks;
    let placed = 0;
    const portalNear = (s: number) => {
      for (const rg of this.covered) {
        for (const ps of [rg.s0, rg.s1]) {
          const dd = Math.abs((((s - ps) % L) + L) % L);
          if (Math.min(dd, L - dd) < 90) return true;
        }
      }
      return false;
    };
    const nearS = (a: number, b: number, tol: number) => {
      const dd = (((a - b) % L) + L) % L;
      return Math.min(dd, L - dd) < tol;
    };

    const sideBudget = Math.ceil(budget / 2);
    for (const side of [-1, 1] as const) {
      let s = rng.range(0, 8);
      let placedSide = 0;
      while (s < L - 6 && placed < budget && placedSide < sideBudget) {
        const f0 = this.frames[this.frameAt(s)];
        let w = rng.range(10.5, 17.5);
        if (Math.abs(f0.k) > 1 / 120) w = Math.min(w, 12);
        const sMid = s + w / 2;
        const adv = w + rng.range(0.4, 2.8);
        const i = this.frameAt(sMid);
        const f = this.frames[i];
        const sd = this.startDs(sMid);
        // the start complex: pit lane right, grandstand left, gantry
        if (sd > -170 && sd < 110) { s += adv; continue; }
        // the tunnel bore + portal approaches
        if (this.inCovered(sMid, 22) || this.inCovered(s, 22) || this.inCovered(s + w, 22)) {
          s += adv;
          continue;
        }
        // the quay side belongs to the harbour
        if (this.harbourSide && this.harbourSide[i] === side) { s += adv; continue; }
        // a hairpin interior is too tight for a flat frontage
        if (Math.abs(f.k) > 1 / 42) { s += adv; continue; }
        // density: dense at the Casino crest and along the harbour front,
        // sparse on the tunnel approach so the portal reads from a distance
        let density = 0.86;
        if (portalNear(sMid)) density = 0.42;
        else if (nearS(sMid, this.casinoS, 220)) density = 0.97;
        else if (this.harbourSide && this.harbourSide[i] !== 0) density = 0.95;
        if (rng.next() > density) { s += adv + rng.range(6, 16); continue; }

        const gap = rng.range(3.4, 6.8);
        const depth = rng.range(9, 13);
        const bLat = f.hw + this.streetOff;
        const lat = side * (bLat + gap + depth / 2);
        const x = f.p.x + f.r.x * lat, z = f.p.z + f.r.z * lat;
        const rad = Math.hypot(w, depth) / 2;
        let clash = false;
        for (const p of this.claimed) {
          if ((p.x - x) ** 2 + (p.z - z) ** 2 < (p.r + rad) ** 2) { clash = true; break; }
        }
        if (clash) { s += adv; continue; }
        // NEVER in the water. The harbour-side skip above only guards the
        // quay side of the ROAD; a block whose footprint lands past a bend of
        // the basin (or on the open-sea shelf) stood hull-deep in the sea in
        // the harbour vista. Presence-gated: inert off-street.
        if (this.harbourWater) {
          const rr = rad + 2;
          let wet = false;
          for (const [dx, dz] of [[0, 0], [rr, 0], [-rr, 0], [0, rr], [0, -rr]] as const) {
            // Either predicate drowns the block: isHarbourWater where the
            // surface mesh is declared, OR measured ground below sea level —
            // the flooded quarter around the quai run answers false to the
            // first and still stands in open water.
            if (this.harbourWater(x + dx, z + dz)
              || (this.seaY > -1e8 && this.terrainAt(x + dx, z + dz) < this.seaY + 0.25)) {
              wet = true; break;
            }
          }
          if (wet) { s += adv; continue; }
        }
        // storeys: 3–7; taller at the crest and on the uphill (−X hill) side
        let st = rng.int(3, 6);
        if (nearS(sMid, this.casinoS, 260)) st = rng.int(4, 7);
        const ground = this.terrainAt(
          f.p.x + f.r.x * side * (bLat + 55), f.p.z + f.r.z * side * (bLat + 55));
        if (ground > f.p.y + 8 && st < 7) st++;
        const yaw = Math.atan2(-side * f.r.x, -side * f.r.z);
        this.addStreetBlock(x, z, yaw, w, depth, clamp(st, 3, 7), rng,
          placedSide % 3 === 0);
        this.claimed.push({ x, z, r: rad });
        placed++;
        placedSide++;
        s += adv;
      }
    }
  }

  /**
   * THE CASINO — the landmark on the plateau. Sited at the measured crest of
   * the climb (never a hard-coded coordinate), on the outside of the nearest
   * tight corner: dome on a drum, twin corner turrets, porte-cochère toward
   * the track, fountain plaza between it and the barrier. Claimed FIRST so
   * the facade placer breaks its street wall around the forecourt.
   */
  private buildCasino() {
    const iC = this.frameAt(this.casinoS);
    const f = this.frames[iC];
    const L = this.len;
    let side: -1 | 1 = 1;
    let bestD = Infinity;
    for (const c of this.corners) {
      const dd = (((c.s - this.casinoS) % L) + L) % L;
      const d2 = Math.min(dd, L - dd);
      if (c.radius < 140 && d2 < bestD) { bestD = d2; side = c.outside; }
    }
    if (bestD > 260) side = this.harbourSide && this.harbourSide[iC] === 1 ? -1 : 1;

    const rng = new RNG(0xca51a0);
    const bs = this.merger.get('render');
    const bm = this.merger.get('metal');
    // Verdigris copper is a DIELECTRIC crust, not polished metal: the pass-02
    // dome took the painted-metal ORM's metalness and mirrored the sky, which
    // is why the critic saw "a green glass dome … a greenhouse". The 'plastic'
    // entry is the same painted-metal map with metalness stripped and rough
    // 0.82 — matte weathered patina, highlights from sun shape only.
    const bp = this.merger.get('plastic');
    const cream = new THREE.Color(0.82, 0.77, 0.63);
    const trim = new THREE.Color(0.89, 0.88, 0.85);
    const patina = new THREE.Color(0.30, 0.46, 0.40);
    const stonePale = new THREE.Color(0.58, 0.56, 0.52);

    const plazaD = 13;
    const w = 30, d = 18, hh = 13.2;
    const front = f.hw + this.streetOff + plazaD;      // building face setback
    const lat = side * (front + d / 2);
    const x = f.p.x + f.r.x * lat, z = f.p.z + f.r.z * lat;
    const yaw = Math.atan2(-side * f.r.x, -side * f.r.z);   // +Z faces the track

    // Level on the HIGH corner (the plateau side), not the low one: keyed to
    // g.min the whole complex sank down the hillside and the plateau station
    // photographed a roof deck where a casino should be. On g.max the entrance
    // storey, porte-cochère and marquee stand at plaza grade and clear the
    // armco line; the skirt plinth runs down to meet the low-side ground.
    const g = this.footprintGround(x, z, w / 2 + 12, d / 2 + 2, yaw, 6, 4);
    const gy = g.max;
    const skirt = Math.max(0.4, g.max - g.min + 0.5);
    _m4.makeRotationY(yaw);
    _m4.setPosition(x, gy, z);
    const M = _m4.clone();
    const halfD = d / 2;

    // ── plaza + fountain first: terrain-conforming, outside the guard ──────
    {
      const pLat = side * (f.hw + this.streetOff + plazaD * 0.52);
      const px = f.p.x + f.r.x * pLat, pz = f.p.z + f.r.z * pLat;
      bs.identity();
      bs.group();
      const spokes = 12, rOut = plazaD * 0.62 + 4;
      const cy = this.terrainAt(px, pz) + 0.14;
      const cIn = _c1.setRGB(0.66, 0.64, 0.60);
      const cEdge = _c2.setRGB(0.56, 0.54, 0.50);
      const centre = bs.vert(px, cy, pz, 0, 1, 0, px, pz, cIn);
      const ringIdx: number[] = [];
      for (let k = 0; k < spokes; k++) {
        const a = (k / spokes) * TAU;
        const ox = px + Math.cos(a) * rOut, oz = pz + Math.sin(a) * rOut;
        ringIdx.push(bs.vert(ox, this.terrainAt(ox, oz) - 0.22, oz, 0, 1, 0, ox, oz, cEdge));
      }
      for (let k = 0; k < spokes; k++) {
        bs.tri(centre, ringIdx[(k + 1) % spokes], ringIdx[k]);
      }
      // fountain: basin, pedestal, still water
      const bst2 = this.merger.get('stone');
      bst2.identity();
      bst2.grime(cy, 0.4, 0.3);
      bst2.lathe([3.2, 0.02, 3.2, 0.62, 2.85, 0.68, 2.75, 0.2], 14, stonePale, px, cy, pz);
      bst2.lathe([0.55, 0.2, 0.42, 1.35, 0.85, 1.5, 0.75, 1.72, 0.12, 1.8], 10, stonePale, px, cy, pz);
      bst2.grime(null);
      const bgw = this.merger.get('glass');
      bgw.identity();
      const wR = 2.6;
      // wound b→a along +Z first so the water's normal is +Y (ẑ×x̂ = ŷ)
      bgw.face(px - wR, cy + 0.5, pz - wR, px - wR, cy + 0.5, pz + wR,
        px + wR, cy + 0.5, pz + wR, px + wR, cy + 0.5, pz - wR,
        0, 0, 1, 1, _c1.setRGB(0.5, 0.65, 0.7));
      // the JET — a bright vertical spike off the pedestal crown, tall enough
      // to clear the armco from the plateau station. Without it the whole
      // plaza hides below the barrier line and reads as empty asphalt.
      bgw.lathe([0.18, 0.0, 0.13, 1.1, 0.06, 2.2, 0.0, 2.8], 8,
        _c1.setRGB(0.88, 0.95, 1.0), px, cy + 1.75, pz);
      bgw.lathe([0.0, 0.0, 0.34, 0.22, 0.42, 0.5, 0.30, 0.75, 0.0, 0.95], 8,
        _c1.setRGB(0.92, 0.97, 1.0), px, cy + 3.9, pz);
    }

    // ── the building ───────────────────────────────────────────────────────
    guardOpen('casino', M, w / 2 + 17.6, halfD + 9.2, -skirt - 0.3, hh + 8.4);
    type Hole = { x0: number; y0: number; x1: number; y1: number; glass: boolean; lit: boolean };
    const mkHoles = (fw: number, rows: number[], wwid: number, wh: number, door: boolean): Hole[] => {
      const out: Hole[] = [];
      const n = clamp(Math.floor(fw / 3.2), 2, 7);
      for (const base of rows) {
        for (let k = 0; k < n; k++) {
          const cx = -fw / 2 + (fw * (k + 1)) / (n + 1);
          if (door && base === rows[0] && Math.abs(cx) < 2.0) continue;
          out.push({
            x0: cx - wwid / 2, y0: base, x1: cx + wwid / 2, y1: base + wh,
            glass: true, lit: rng.next() < 0.4,
          });
        }
      }
      if (door) out.push({ x0: -1.7, y0: 0.1, x1: 1.7, y1: 4.4, glass: false, lit: false });
      return out;
    };
    // main mass: two grand storeys of tall arched windows
    {
      const rows = [1.4, 7.3];
      const faces: { ang: number; half: number; fw: number; door: boolean }[] = [
        { ang: 0, half: halfD, fw: w, door: true },
        { ang: Math.PI, half: halfD, fw: w, door: false },
        { ang: Math.PI / 2, half: w / 2, fw: d, door: false },
        { ang: -Math.PI / 2, half: w / 2, fw: d, door: false },
      ];
      for (const fc of faces) {
        const holes = mkHoles(fc.fw, rows, 1.5, 3.4, fc.door);
        for (const ho of holes) { ho.y0 += skirt; ho.y1 += skirt; }
        _m4b.makeRotationY(fc.ang);
        _m4.makeTranslation(0, -skirt, fc.half);
        _m4b.multiply(_m4);
        _m4b.premultiply(M);
        this.addFacade('render', _m4b.clone(), fc.fw, hh + skirt, 0.4, holes, cream, gy);
      }
      // arch headers over the front windows + cornices + parapet
      const n = clamp(Math.floor(w / 3.2), 2, 7);
      for (let k = 0; k < n; k++) {
        const cx = -w / 2 + (w * (k + 1)) / (n + 1);
        if (Math.abs(cx) < 2.0) continue;
        this.archHeader(bs, M, cx, 4.8, 0.78, halfD + 0.045, trim);
        this.archHeader(bs, M, cx, 10.7, 0.78, halfD + 0.045, trim);
      }
      // paired pilasters BETWEEN the upper arches — the vertical rhythm that
      // says belle-époque civic rather than warehouse (critic: "real
      // belle-epoque walls … pilasters")
      for (let k = 0; k <= n; k++) {
        const cx = -w / 2 + (w * (k + 0.5)) / (n + 1);
        if (Math.abs(cx) < 2.6) continue;
        bs.setMatrix(M);
        bs.box(cx, (6.35 + hh) / 2, halfD + 0.07, 0.52, hh - 6.35, 0.14, trim);
        bs.box(cx, hh - 0.45, halfD + 0.11, 0.72, 0.22, 0.18, trim);        // capital
        bs.box(cx, 6.65, halfD + 0.11, 0.72, 0.22, 0.18, trim);             // base
      }
      // rusticated base: proud joint bands across the ground register, split
      // around the doorway so no course bars the entrance
      bs.setMatrix(M);
      const rus = _c3.copy(cream).multiplyScalar(0.90).clone();
      const doorHW = 2.0;
      for (const ry of [0.55, 1.05, 1.55]) {
        const segW = w / 2 - doorHW + 0.05;
        bs.box(-(doorHW + segW / 2), ry, halfD + 0.045, segW, 0.34, 0.09, rus);
        bs.box(doorHW + segW / 2, ry, halfD + 0.045, segW, 0.34, 0.09, rus);
      }
      bs.setMatrix(M);
      bs.box(0, 6.35, halfD + 0.12, w + 0.3, 0.24, 0.3, trim);
      bs.box(0, hh + 0.12, halfD + 0.2, w + 0.5, 0.34, 0.5, trim);
      bs.box(0, hh + 0.62, halfD - 0.1, w + 0.2, 0.68, 0.24, _c3.copy(trim).multiplyScalar(0.97));
      bs.box(0, hh + 1.0, halfD - 0.1, w + 0.3, 0.14, 0.32, trim);
      // the main-mass ROOF: pass-02 left the box open to the sky and the
      // plateau orbit looked straight into a hollow shell. Slate deck, sunk
      // behind the parapet, meeting the drum.
      const brC = this.merger.get('slate');
      brC.setMatrix(M);
      brC.box(0, hh + 0.28, 0, w - 1.2, 0.5, d - 1.2, _c3.setRGB(0.80, 0.83, 0.90));
    }
    // wings, one register lower, closed masses with punched fronts
    for (const sgn of [-1, 1] as const) {
      const ww = 11, wd = 13, wHt = 9.8;
      _m4b.makeTranslation(sgn * (w / 2 + ww / 2 - 0.4), 0, -1.2);
      _m4b.premultiply(M);
      const Mw = _m4b.clone();
      const bw2 = this.merger.get('render');
      bw2.setMatrix(Mw);
      bw2.grime(gy, 0.9, 0.36);
      bw2.box(0, (wHt - skirt) / 2, 0, ww, wHt + skirt, wd, cream, 0x3f & ~16);
      bw2.grime(null);
      const holes = mkHoles(ww, [1.3, 5.9], 1.3, 2.7, false);
      for (const ho of holes) { ho.y0 += skirt; ho.y1 += skirt; }
      _m4b.makeRotationY(0);
      _m4.makeTranslation(0, -skirt, wd / 2);
      _m4b.multiply(_m4);
      _m4b.premultiply(Mw);
      this.addFacade('render', _m4b.clone(), ww, wHt + skirt, 0.34, holes, cream, gy);
      // wing roof, FINISHED (pass-02 left a white trim slab as the visible
      // top): a narrow white parapet ring around a full slate deck, plus a
      // low slate attic ridge so the wing has a silhouette from the square
      bw2.setMatrix(Mw);
      bw2.box(0, wHt + 0.35, wd / 2 + 0.1, ww + 0.4, 0.7, 0.24, trim);
      bw2.box(0, wHt + 0.35, -(wd / 2 + 0.1), ww + 0.4, 0.7, 0.24, trim);
      bw2.box(ww / 2 + 0.1, wHt + 0.35, 0, 0.24, 0.7, wd + 0.1, trim);
      bw2.box(-(ww / 2 + 0.1), wHt + 0.35, 0, 0.24, 0.7, wd + 0.1, trim);
      const brf = this.merger.get('slate');
      brf.setMatrix(Mw);
      brf.box(0, wHt + 0.18, 0, ww - 0.2, 0.36, wd - 0.2, _c3.setRGB(0.80, 0.83, 0.90));
      brf.box(0, wHt + 0.85, 0, ww - 1.6, 1.1, wd - 1.6, _c3.setRGB(0.96, 0.98, 1.03));
    }
    // corner turrets with patinated mini-domes
    for (const sgn of [-1, 1] as const) {
      bs.setMatrix(M);
      bs.cyl(sgn * (w / 2 - 2.0), -0.2, halfD - 2.0, sgn * (w / 2 - 2.0), hh + 2.4, halfD - 2.0,
        1.7, 1.6, 12, cream, false, false);
      bs.box(sgn * (w / 2 - 2.0), hh + 2.5, halfD - 2.0, 3.8, 0.24, 3.8, trim);
      bp.setMatrix(M);
      bp.lathe([1.75, 0.0, 1.5, 0.9, 0.9, 1.7, 0.2, 2.15, 0.0, 2.2], 12, patina,
        sgn * (w / 2 - 2.0), hh + 2.6, halfD - 2.0);
    }
    // the dome on its drum — matte verdigris (see `bp` above), with darker
    // seam ribs so the crown reads as fitted copper sheet, not blown glass
    bs.setMatrix(M);
    bs.lathe([5.2, 0.0, 5.2, 2.3, 4.7, 2.6], 16, cream, 0, hh, -1.0);
    bp.setMatrix(M);
    bp.lathe([4.8, 2.5, 4.4, 3.8, 3.4, 5.0, 2.1, 5.9, 0.9, 6.4, 0.12, 6.6], 16, patina, 0, hh, -1.0);
    {
      const ribC = _c3.copy(patina).multiplyScalar(0.72).clone();
      const nR = 8;
      for (let k = 0; k < nR; k++) {
        const a = (k / nR) * TAU;
        const ca = Math.cos(a), sa = Math.sin(a);
        bp.cyl(ca * 4.6, hh + 2.9, -1.0 + sa * 4.6, ca * 0.5, hh + 6.55, -1.0 + sa * 0.5,
          0.075, 0.05, 4, ribC);
      }
    }
    // gilded drum collar + finial ball — the glint that names the building
    // from the plateau station at golden hour
    const gold = new THREE.Color(1.35, 1.02, 0.42);
    // bm carried whatever transform the previous 'metal' emitter left set —
    // the collar and finial were being built ~970 m away (the boot-time STRAY
    // GEOMETRY guard named this exact defect). The dome crown must be in M.
    bm.setMatrix(M);
    bm.cyl(0, hh + 2.44, -1.0, 0, hh + 2.62, -1.0, 4.62, 4.55, 16, gold);
    bm.cyl(0, hh + 6.5, -1.0, 0, hh + 7.9, -1.0, 0.1, 0.03, 6, trim);
    bm.lathe([0.0, 0.0, 0.22, 0.10, 0.27, 0.26, 0.22, 0.42, 0.0, 0.52], 10, gold,
      0, hh + 7.55, -1.0);
    // porte-cochère: canopy on paired columns, steps down to the plaza
    bs.setMatrix(M);
    for (const sx of [-3.6, 3.6]) {
      for (const sz of [1.3, 4.7]) {
        bs.cyl(sx, 0, halfD + sz, sx, 4.6, halfD + sz, 0.28, 0.24, 10, trim, false, false);
      }
    }
    bs.box(0, 4.95, halfD + 3.0, 10.8, 0.55, 6.4, cream);
    bs.box(0, 5.32, halfD + 3.0, 11.2, 0.2, 6.8, trim);
    bs.box(0, -0.12, halfD + 3.4, 12.5, 0.35, 7.2, stonePale);
    bs.box(0, -0.42, halfD + 4.6, 13.5, 0.35, 8.4, stonePale);
    // ── MARQUEE — the lit fascia band around the porte-cochère canopy and a
    // pair of globe lanterns flanking the steps. Always-on (tunnelGlow's
    // precedent): a casino entrance is lit at 17:36, and the warm band over
    // the door is the single strongest "casino, not apartment block" cue the
    // plateau station can see over the barrier line.
    {
      const mq = new RawBuilder(1);
      mq.setMatrix(M);
      const warm = new THREE.Color(1, 1, 1);
      mq.box(0, 4.92, halfD + 6.15, 10.9, 0.30, 0.12, warm);              // front fascia
      mq.box(-5.42, 4.92, halfD + 3.0, 0.12, 0.30, 6.3, warm);            // side fascias
      mq.box(5.42, 4.92, halfD + 3.0, 0.12, 0.30, 6.3, warm);
      // globe lanterns on the forecourt steps
      for (const sx of [-6.3, 6.3]) {
        bs.cyl(sx, -0.4, halfD + 6.9, sx, 2.6, halfD + 6.9, 0.09, 0.06, 6, trim, false, true);
        mq.lathe([0.0, 0.0, 0.24, 0.10, 0.30, 0.28, 0.24, 0.46, 0.0, 0.56], 8, warm,
          sx, 2.6, halfD + 6.9);
      }
      const geo = mq.geometry('props.casinoMarquee');
      this.geos.push(geo);
      const mat = new THREE.MeshStandardMaterial({
        color: 0x181410, emissive: 0xffd9a0, emissiveIntensity: 2.6,
        roughness: 0.45, metalness: 0, vertexColors: true,
      });
      const envReg = this.ctx.env as unknown as { registerMaterial?: (m: THREE.Material) => void };
      if (envReg && typeof envReg.registerMaterial === 'function') envReg.registerMaterial(mat);
      this.mats.disposables.push(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.name = 'props.casinoMarquee';
      this.object.add(mesh);
    }
    guardClose();

    this.claimed.push({ x, z, r: 34 });
    // hold the forecourt open too, so no street block wanders into it
    const pcLat = side * (f.hw + this.streetOff + plazaD * 0.5);
    this.claimed.push({
      x: f.p.x + f.r.x * pcLat, z: f.p.z + f.r.z * pcLat, r: plazaD * 0.55,
    });
  }

  /**
   * THE TUNNEL — bore, portals and the luminaire chain (contract seams 2+4).
   *
   * The bore is a closed annular shell swept along re-based local frames the
   * way the valley bridge does it (so UVs cannot tear at the lap seam): inner
   * surfaces wound toward the road by the annulus authoring (outer boundary
   * CCW, inner reversed), outer shell buried under the natural ground Terrain
   * keeps over covered stations. The luminaires publish through
   * `this.floodlights` — the SAME seam the stadium masts use — and
   * Environment bakes them because `floodAlwaysOn` is set; the visible
   * fixtures get a small ALWAYS-ON emissive material, because every other
   * emissive in this file is night-gated and a tunnel lamp is lit at 17:36.
   */
  private buildTunnel() {
    if (!this.covered.length) return;
    const bs = this.merger.get('render');
    const off = this.streetOff;
    const glowB = new RawBuilder(1);
    // The threshold battery builds into its OWN builder/material: its fixtures
    // must read as lit lamps from 40 m outside the portal at daylight exposure,
    // which needs roughly twice the chain's emissive drive — shared material,
    // shared intensity, so it is a second mesh.
    const glowT = new RawBuilder(1);
    const warm = new THREE.Color(1, 1, 1);

    for (const rg of this.covered) {
      const span = rg.s1 - rg.s0;
      if (span < 24) continue;
      const n = Math.max(6, Math.ceil(span / FRAME_STEP));
      const local: Frame[] = [];
      let maxHw = 0;
      for (let k = 0; k <= n; k++) {
        const f = this.exactAt(rg.s0 + (span * k) / n);
        maxHw = Math.max(maxHw, f.hw);
        local.push({ p: f.p, t: f.t, r: f.r, u: f.u, hw: f.hw, k: 0, s: k * (span / n) });
      }
      const wIn = maxHw + off + 0.8;
      const wOut = wIn + 0.55;
      const spring = 3.3, crownIn = 5.5, springOut = 4.0, crownOut = 6.3;

      // closed shell: outer surface CCW, inner surface reversed (annulus)
      const segsA = 8;
      const prof: number[] = [];
      prof.push(wOut, -0.35, wOut, springOut);
      for (let k = 1; k <= segsA; k++) {
        const th = (k / segsA) * Math.PI;
        prof.push(Math.cos(th) * wOut, springOut + Math.sin(th) * (crownOut - springOut));
      }
      prof.push(-wOut, -0.35, -wIn, -0.35, -wIn, spring);
      for (let k = 1; k <= segsA; k++) {
        const th = Math.PI - (k / segsA) * Math.PI;
        prof.push(Math.cos(th) * wIn, spring + Math.sin(th) * (crownIn - spring));
      }
      prof.push(wIn, -0.35);
      const norm = profileNormals(prof);
      const arc = profileArc(prof);
      // pre-lit inner wall: brightest at the luminaire band, dimmer at road
      // level and on the soffit; the buried outer shell near-black. Free at
      // runtime — it is vertex colour.
      const np = prof.length / 2;
      const shade = new Float32Array(np);
      for (let jj = 0; jj < np; jj++) {
        const pxv = prof[jj * 2], pyv = prof[jj * 2 + 1];
        const isOuter = Math.abs(pxv) > wIn + 0.05 || pyv > crownIn + 0.05;
        if (isOuter) { shade[jj] = 0.4; continue; }
        shade[jj] = pyv < 3.8
          ? lerp(0.68, 1.12, clamp((pyv - 0.3) / 3.5, 0, 1))
          : lerp(1.12, 0.85, clamp((pyv - 3.8) / 1.7, 0, 1));
      }
      // the throat: the first metres inside each mouth are dimmed, so from
      // outside the opening reads as a bore in shadow rather than a sunlit
      // wall (live QA: the entrance read as "the side of a mountain").
      // 0.22-over-14m -> 0.5-over-8m (user report, pixels): with the portal
      // architecture now reading, the near-black throat made the visible
      // interior wall a featureless slab and the entry read as BLOCKED. The
      // wall's panel detail must survive the throat so the mouth shows a
      // receding surface; the "hole" cue is carried by the soffit and by the
      // open bore itself, now that the terrain no longer crosses the mouth.
      sweep(bs, local, 0, local.length - 1, prof, norm, arc, 0, 0,
        (i, out) => {
          const sl = local[i].s;
          const dEnd = Math.min(sl, span - sl);
          const kT = lerp(0.5, 1, clamp((dEnd - 1.0) / 8, 0, 1));
          return out.setRGB(0.70 * kT, 0.665 * kT, 0.62 * kT);
        }, undefined, false, shade,
        (i) => local[i].p.y, 1.3, 0.38);

      this.tunnelPortal(rg.s0, -1, wIn, spring, crownIn, wOut, glowB, warm);
      this.tunnelPortal(rg.s1, 1, wIn, spring, crownIn, wOut, glowB, warm);

      // ── THE OVERBURDEN (wave 8, cut-and-cover). The throat drape that used
      // to live here is GONE, and so is the reason for it. Terrain no longer
      // skips the corridor grade over the bore: the trench is cut straight
      // through, the ground is below the carriageway from portal to portal,
      // and nothing crosses the road at either mouth. What that removes from
      // the world — the hillside the tunnel passes through — is put back as
      // geometry by `Terrain.buildOverburden`, which sweeps a skin over the
      // trench displaced by a snapshot of the pre-grade heightfield and draws
      // it with a second TerrainMaterial. This file owns the SHAPE of it,
      // because this file owns the bore and the portals it has to fit:
      //
      //   boreHalf/boreTop  the shell's own envelope — a hard floor the skin
      //                     can never sink below, so the bore cannot surface;
      //   cap               how thin the cover is allowed to be. At the portal
      //                     plane it is just over the arch and RAKED DOWN
      //                     laterally (capFall), so the whole end of the mass
      //                     stands inside the portal face's silhouette
      //                     (half-width `W = wOut + 5`, height `H = crA + 3`)
      //                     and behind its roof slab; it then climbs at
      //                     `capSlope` back to the natural hill over ~13 m.
      //   half              out to undisturbed ground, well past the corridor
      //                     batter's toe, so the skin's edge dies under
      //                     terrain that was never touched.
      {
        const terr = this.ctx.terrain as unknown as {
          buildOverburden?: (
            st: Array<{ x: number; z: number; y: number; rx: number; rz: number; cap: number }>,
            o: { half: number; capFlat: number; capFall: number;
                 boreHalf: number; boreTop: number; boreTaper: number },
          ) => void;
        };
        if (typeof terr.buildOverburden === 'function') {
          const capBase = crownOut + 1.7, capSlope = 0.6;
          const nOB = Math.max(8, Math.ceil(span / 2));
          const st: Array<{ x: number; z: number; y: number; rx: number; rz: number; cap: number }> = [];
          for (let k = 0; k <= nOB; k++) {
            const sv = rg.s0 + (span * k) / nOB;
            const f = this.exactAt(sv);
            const dIn = Math.min(sv - rg.s0, rg.s1 - sv);
            st.push({
              x: f.p.x, z: f.p.z, y: f.p.y, rx: f.r.x, rz: f.r.z,
              cap: Math.min(400, capBase + Math.max(0, dIn) * capSlope),
            });
          }
          terr.buildOverburden(st, {
            half: 40,
            capFlat: wOut + 1.2,
            capFall: 1.3,
            boreHalf: wOut + 0.6,
            boreTop: crownOut + 0.9,
            boreTaper: 4,
          });
        }
      }

      // ── the luminaire chain (fixtures + published emitters) ──────────────
      const stepL = 12;
      const nL = Math.max(2, Math.round(span / stepL));
      for (let k = 0; k <= nL; k++) {
        const s = rg.s0 + (span * k) / nL;
        const f = this.exactAt(s);
        const hy = f.p.y + crownIn - 0.32;
        for (const sd of [-1.35, 1.35]) {
          const cx = f.p.x + f.r.x * sd, cz = f.p.z + f.r.z * sd;
          this.basis(_m4, cx, hy, cz, f.t.x, 0, f.t.z);
          glowB.setMatrix(_m4);
          glowB.box(0, -0.06, 0, 0.24, 0.12, 2.3, warm);
        }
        this.floodlights.push({
          headX: f.p.x, headY: hy, headZ: f.p.z,
          aimX: f.p.x, aimZ: f.p.z, roadY: f.p.y,
          reach: stepL * 1.9, spread: f.hw + 2.6,
          tanX: f.t.x, tanZ: f.t.z, power: 0.85,
        });
      }

      // ── THE THRESHOLD BATTERY (user report: "the first in-bore luminaires
      // are two tiny dim dots"). The chain's first pair sits AT the mouth and
      // the headwall hid everything deeper, so the approach saw two
      // specks. Real portals run a denser, brighter threshold zone; two extra
      // pairs hang under the arch REVEAL just outside each bore end, so they
      // are plainly visible through the arch from 40 m out — in the separate high-drive glowT material. Visual fixtures
      // only: they deliberately publish NO flood emitters, because the bake's
      // peak renormalisation would take overlapping threshold pools as the
      // new peak and dim the whole in-bore cadence with them (the chain's
      // first pool already spills its wash onto this stretch of road).
      for (const [sEnd, dr] of [[rg.s0, 1], [rg.s1, -1]] as const) {
        for (const dIn of [1.2, 2.4]) {
          const f3 = this.exactAt(sEnd - dr * dIn);
          const hy3 = f3.p.y + crownIn - 0.34;
          for (const sd of [-1.45, 1.45]) {
            const cx = f3.p.x + f3.r.x * sd, cz = f3.p.z + f3.r.z * sd;
            this.basis(_m4, cx, hy3, cz, f3.t.x, 0, f3.t.z);
            glowT.setMatrix(_m4);
            glowT.box(0, -0.07, 0, 0.34, 0.15, 1.7, warm);
          }
        }
      }

      // ── BORE-WALL COLLIDERS (live QA). The in-bore armco publishes through
      // the main street ring, but the QA pass measured the tunnel span bare —
      // so the bore wall itself is now solid too, belt and braces, through
      // the same array physics already binds. Both walls, full span, one
      // chord every 6 m, standing just outside the armco line so a car that
      // ever crosses the rail still cannot leave the bore into the hillside.
      const cwall = wIn - 0.25;
      const nC = Math.max(2, Math.ceil(span / 6));
      for (const sideW of [-1, 1] as const) {
        let pxw = 0, pzw = 0, haveW = false;
        for (let k = 0; k <= nC; k++) {
          const f2 = this.exactAt(rg.s0 + (span * k) / nC);
          const x = f2.p.x + f2.r.x * sideW * cwall;
          const z = f2.p.z + f2.r.z * sideW * cwall;
          if (haveW) this.pushBarrier(pxw, pzw, x, z, crownIn, 0.42);
          pxw = x; pzw = z; haveW = true;
        }
      }
    }

    if (!glowB.empty) {
      const geo = glowB.geometry('props.tunnelGlow');
      this.geos.push(geo);
      // Sodium-warm and ALWAYS ON: deliberately outside the night-gated
      // emissive family in update(). Registered so Environment's material
      // sweep gives it aerial perspective like everything else.
      const mat = new THREE.MeshStandardMaterial({
        color: 0x141210, emissive: 0xffb46a, emissiveIntensity: 4.2,
        roughness: 0.4, metalness: 0, vertexColors: true,
      });
      const envReg = this.ctx.env as unknown as { registerMaterial?: (m: THREE.Material) => void };
      if (envReg && typeof envReg.registerMaterial === 'function') envReg.registerMaterial(mat);
      this.mats.disposables.push(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.name = 'props.tunnelLuminaires';
      this.object.add(mesh);
    }

    if (!glowT.empty) {
      const geo = glowT.geometry('props.tunnelGlowThreshold');
      this.geos.push(geo);
      // Same always-on sodium family as the chain, driven ~2x harder: these
      // four pairs are what the APPROACH reads as "the tunnel is lit", against
      // full daylight exposure rather than the bore-adapted one.
      const mat = new THREE.MeshStandardMaterial({
        color: 0x141210, emissive: 0xffbe74, emissiveIntensity: 9.0,
        roughness: 0.4, metalness: 0, vertexColors: true,
      });
      const envReg = this.ctx.env as unknown as { registerMaterial?: (m: THREE.Material) => void };
      if (envReg && typeof envReg.registerMaterial === 'function') envReg.registerMaterial(mat);
      this.mats.disposables.push(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.name = 'props.tunnelThresholdLuminaires';
      this.object.add(mesh);
    }

  }

  /**
   * A stone portal face closing one end of the bore: arch ring, keystone,
   * cornice/parapet and stepped wing walls. `dir` −1 = the s0 face (looks
   * back at oncoming traffic), +1 = the s1 face.
   */
  private tunnelPortal(
    s: number, dir: -1 | 1, wIn: number, spring: number, crownIn: number, wOut: number,
    glowB?: RawBuilder, warm?: THREE.Color,
  ) {
    // PROUD of the terrain cut (live QA: the entrance read as "the side of a
    // mountain" — the face sat flush in the headwall, same hue as the rock).
    // Real portals project: the face stands 3.1 m ahead of the bore end, the
    // arch reveal spans the gap, and roof/side returns close it to the cut.
    const proud = 3.1;
    const f = this.exactAt(s + dir * proud);
    // smooth cream masonry — 'render', NOT 'stone': the rock texture reads as
    // raw strata at portal scale, which is exactly the mountainside the QA
    // report complained about. Constructed vs natural is the whole point.
    const bst = this.merger.get('render');
    // local +Z faces AWAY from the bore, toward the approaching camera
    this.basis(_m4, f.p.x, f.p.y, f.p.z, f.t.x * dir, 0, f.t.z * dir);
    const M = _m4.clone();
    const stone = new THREE.Color(0.82, 0.78, 0.72);
    const ring = new THREE.Color(0.94, 0.91, 0.84);

    // arch outline, left → right (so the annulus ring winds toward +Z)
    const wA = wIn + 0.3, sprA = spring + 0.15, crA = crownIn + 0.35;
    const nA = 10;
    const ax: number[] = [-wA], ay: number[] = [-0.3];
    for (let k = 0; k <= nA; k++) {
      const th = Math.PI - (k / nA) * Math.PI;
      ax.push(Math.cos(th) * wA);
      ay.push(sprA + Math.sin(th) * (crA - sprA));
    }
    ax.push(wA); ay.push(-0.3);

    // matching outer boundary: the rectangle perimeter, walked proportionally
    const W = wOut + 5.0, H = crA + 3.0;
    const cum: number[] = [0];
    for (let k = 1; k < ax.length; k++) {
      cum.push(cum[k - 1] + Math.hypot(ax[k] - ax[k - 1], ay[k] - ay[k - 1]));
    }
    const total = cum[cum.length - 1];
    const perim = (H + 0.3) * 2 + 2 * W;
    const ox: number[] = [], oy: number[] = [];
    for (let k = 0; k < ax.length; k++) {
      const dAlong = (cum[k] / total) * perim;
      if (dAlong <= H + 0.3) { ox.push(-W); oy.push(-0.3 + dAlong); }
      else if (dAlong <= H + 0.3 + 2 * W) { ox.push(-W + (dAlong - H - 0.3)); oy.push(H); }
      else { ox.push(W); oy.push(H - (dAlong - H - 0.3 - 2 * W)); }
    }
    bst.setMatrix(M);
    bst.grime(f.p.y - 0.2, 1.0, 0.26);
    // Radiating ashlar: alternate the course tint per segment so the face
    // reads as fitted STONE from the approach, not one continuous render.
    const courseA = stone;
    const courseB = _c3.copy(stone).multiplyScalar(0.90).clone();
    for (let k = 0; k + 1 < ax.length; k++) {
      bst.face(ax[k], ay[k], 0, ax[k + 1], ay[k + 1], 0,
        ox[k + 1], oy[k + 1], 0, ox[k], oy[k], 0,
        0, 0, 2.6, 2.6, (k & 1) ? courseB : courseA);
    }
    bst.grime(null);

    // voussoir band, slightly proud, pushed out radially from the arch centre
    bst.setMatrix(M);
    const ccy = sprA * 0.55;
    for (let k = 1; k + 2 < ax.length; k++) {
      const n0 = Math.hypot(ax[k], ay[k] - ccy) || 1;
      const n1 = Math.hypot(ax[k + 1], ay[k + 1] - ccy) || 1;
      const r0x = ax[k] + (ax[k] / n0) * 1.05, r0y = ay[k] + ((ay[k] - ccy) / n0) * 1.05;
      const r1x = ax[k + 1] + (ax[k + 1] / n1) * 1.05, r1y = ay[k + 1] + ((ay[k + 1] - ccy) / n1) * 1.05;
      bst.face(ax[k], ay[k], 0.14, ax[k + 1], ay[k + 1], 0.14,
        r1x, r1y, 0.14, r0x, r0y, 0.14,
        0, 0, 0.9, 0.72, ring);
    }
    bst.setMatrix(M);
    bst.box(0, crA + 0.65, 0.2, 1.15, 1.5, 0.5, ring);                    // keystone
    bst.box(0, H - 0.08, 0.22, W * 2 + 0.5, 0.24, 0.7, ring);             // cornice ledge
    bst.box(0, H + 0.32, 0.08, W * 2 + 0.7, 0.68, 0.8, ring);             // parapet
    // balustraded crown: post row + rail — the monumental finish the critic
    // wanted the portal to read from the track
    const nPost = Math.max(4, Math.round(W / 0.9));
    for (let k = 0; k <= nPost; k++) {
      const px2 = -W + (2 * W * k) / nPost;
      bst.box(px2, H + 0.92, 0.08, 0.17, 0.52, 0.17, ring);
    }
    bst.box(0, H + 1.22, 0.08, W * 2 + 0.7, 0.13, 0.26, ring);            // top rail

    // ── the arch REVEAL: an annular soffit from the face arch back to the
    // bore mouth. It gives the opening visible wall THICKNESS and frames the
    // dark throat — without it the proud face is a stage flat with a hole.
    {
      const depth = proud + 0.5;
      const sxr = wIn / wA;
      const revealCol = _c3.setRGB(0.36, 0.335, 0.30).clone();
      const iy = (y: number) => y <= sprA
        ? y
        : spring + (y - sprA) * ((crownIn - spring) / (crA - sprA));
      bst.setMatrix(M);
      for (let k = 0; k + 1 < ax.length; k++) {
        bst.face(ax[k + 1], ay[k + 1], 0, ax[k], ay[k], 0,
          ax[k] * sxr, iy(ay[k]), -depth,
          ax[k + 1] * sxr, iy(ay[k + 1]), -depth,
          0, 0, 2.0, depth, revealCol);
      }
    }

    // roof slab + side returns closing the proud face back to the terrain
    // cut, so the projection reads as a solid massif from oblique angles
    {
      const back = proud + 1.6;
      bst.setMatrix(M);
      bst.box(0, H - 0.4, -back / 2, W * 2 + 0.6, 0.8, back, stone);
      for (const sgn of [-1, 1] as const) {
        bst.box(sgn * (W - 0.6), H * 0.5 - 0.3, -back / 2, 1.2, H, back, stone);
      }
    }

    // flanking lanterns on the face — same always-on tunnelGlow family as
    // the luminaire chain: a lit pair marks "entrance" at any hour, and the
    // first in-bore fixtures already glow through the opening behind them
    if (glowB && warm) {
      glowB.setMatrix(M);
      for (const sgn of [-1, 1] as const) {
        glowB.box(sgn * (wA + 1.6), sprA + 1.5, 0.32, 0.30, 0.55, 0.22, warm);
      }
    }

    // stepped wing walls raking back over the bore
    for (const sgn of [-1, 1] as const) {
      bst.setMatrix(M);
      bst.grime(f.p.y - 0.2, 1.2, 0.30);
      bst.box(sgn * (W + 2.2), H * 0.36 - 0.3, -2.2, 4.6, H * 0.72, 3.0, stone);
      bst.box(sgn * (W + 5.7), H * 0.22 - 0.3, -3.0, 3.6, H * 0.44, 3.0, stone);
      bst.grime(null);
    }

    // ── PORTAL COLLIDERS (live QA: "publish colliders for the … portal
    // walls"). The face masonry either side of the arch opening and both
    // stepped wing walls are solid: a car arriving wide at the portal hits
    // stone, not a paper cut-out. Local space matches the geometry basis
    // (+Z away from the bore), converted with the same rotation-Y convention
    // `pushBarrierBox` uses.
    {
      const yawP = Math.atan2(f.t.x * dir, f.t.z * dir);
      const cP = Math.cos(yawP), sP = Math.sin(yawP);
      const lwx = (lx: number, lz: number) => f.p.x + lx * cP + lz * sP;
      const lwz = (lx: number, lz: number) => f.p.z - lx * sP + lz * cP;
      for (const sgn of [-1, 1] as const) {
        // face strip between the arch reveal and the corner of the face
        this.pushBarrier(
          lwx(sgn * (wA + 0.1), 0.1), lwz(sgn * (wA + 0.1), 0.1),
          lwx(sgn * W, 0.1), lwz(sgn * W, 0.1), crA, 0.42,
        );
        // stepped wing walls raking back over the bore
        this.pushBarrierBox(lwx(sgn * (W + 2.2), -2.2), lwz(sgn * (W + 2.2), -2.2),
          2.3, 1.5, yawP, H, 0.42);
        this.pushBarrierBox(lwx(sgn * (W + 5.7), -3.0), lwz(sgn * (W + 5.7), -3.0),
          1.8, 1.5, yawP, H * 0.5, 0.42);
      }
    }
  }

  /**
   * THE HARBOUR (contract seam 3): quay wall + coping at the measured
   * waterline, bollards, railings with gangway breaks, moored superyachts
   * stern-to along the quay, sailboats and buoys in the basin. Hulls sit AT
   * `seaLevelY`; `update()` gives them a slow heave. Absent seam → nothing.
   */
  private buildHarbour() {
    if (!this.harbourWater || !this.harbourSide || !this.harbourEdge) return;
    if (this.seaY < -1e8) return;
    const N = this.frames.length;
    const bst = this.merger.get('stone');
    const bm = this.merger.get('metal');
    const seaY = this.seaY;
    const stone = new THREE.Color(0.68, 0.65, 0.60);
    const cope = new THREE.Color(0.78, 0.76, 0.71);
    const iron = new THREE.Color(0.16, 0.17, 0.19);
    const rng = new RNG(0x5ea51de);

    // ── quay wall + coping + furniture, per 4 m bay ────────────────────────
    const step = 2;
    let sinceBollard = 99;
    let sinceLamp = 15;
    for (let i = 0; i < N; i += step) {
      const side = this.harbourSide[i] as -1 | 1 | 0;
      if (!side) { sinceBollard = 99; sinceLamp = 15; continue; }
      const j = (i + step) % N;
      if (this.harbourSide[j] !== side) continue;
      const fa = this.frames[i], fb = this.frames[j];
      const la = side * this.harbourEdge[i], lb = side * this.harbourEdge[j];
      const ax = fa.p.x + fa.r.x * la, az = fa.p.z + fa.r.z * la;
      const bx = fb.p.x + fb.r.x * lb, bz = fb.p.z + fb.r.z * lb;
      const oxA = fa.r.x * side, ozA = fa.r.z * side;    // outward, to the water
      const oxB = fb.r.x * side, ozB = fb.r.z * side;
      const deckA = this.terrainAt(ax - oxA * 1.2, az - ozA * 1.2) + 0.05;
      const deckB = this.terrainAt(bx - oxB * 1.2, bz - ozB * 1.2) + 0.05;
      bst.identity();
      // tide staining at the waterline — the wear story a quay must tell
      bst.grime(seaY + 0.35, 1.7, 0.5);
      // the wall face winds toward the WATER: venueQuad with the side
      // negated inverts the barrier winding, which faces it away from track
      this.venueQuad(bst, -side as -1 | 1, ax, az, bx, bz,
        seaY - 1.4, seaY - 1.4, deckA, deckB, 0, 0, 0, 0, 4, 5.5, stone);
      bst.grime(null);
      // coping: outer lip + top slab (wound up, with the side inversion)
      const copA = deckA + 0.14, copB = deckB + 0.14;
      this.venueQuad(bst, -side as -1 | 1, ax, az, bx, bz,
        deckA, deckB, copA, copB, oxA * 0.14, ozA * 0.14, 0, 0, 4, 0.2, cope);
      const aInX = ax - oxA * 0.55, aInZ = az - ozA * 0.55;
      const aOutX = ax + oxA * 0.14, aOutZ = az + ozA * 0.14;
      const bInX = bx - oxB * 0.55, bInZ = bz - ozB * 0.55;
      const bOutX = bx + oxB * 0.14, bOutZ = bz + ozB * 0.14;
      if (side > 0) {
        bst.face(bInX, copB, bInZ, aInX, copA, aInZ,
          aOutX, copA, aOutZ, bOutX, copB, bOutZ, 0, 0, 4, 0.7, cope);
      } else {
        bst.face(aInX, copA, aInZ, bInX, copB, bInZ,
          bOutX, copB, bOutZ, aOutX, copA, aOutZ, 0, 0, 4, 0.7, cope);
      }
      // bollards every 12 m, iron railing with gangway breaks between them
      sinceBollard += step * FRAME_STEP;
      if (sinceBollard >= 12) {
        sinceBollard = 0;
        this.yawBasis(_m4, ax - oxA * 0.5, deckA + 0.12, az - ozA * 0.5,
          Math.atan2(fa.t.x, fa.t.z));
        this.inst.push('bollard', _m4, _c1.setRGB(0.14, 0.15, 0.17));
      }
      if (((i / step) % 9) > 2) {
        bm.identity();
        const pax = ax - oxA * 0.3, paz = az - ozA * 0.3;
        const pbx = bx - oxB * 0.3, pbz = bz - ozB * 0.3;
        bm.cyl(pax, deckA + 0.12, paz, pax, deckA + 1.02, paz, 0.035, 0.03, 5, iron);
        bm.cyl(pax, deckA + 1.0, paz, pbx, deckB + 1.0, pbz, 0.022, 0.022, 4, iron);
        bm.cyl(pax, deckA + 0.55, paz, pbx, deckB + 0.55, pbz, 0.018, 0.018, 4, iron);
      }
      // promenade lamp posts every ~30 m — the street-level life the critic
      // found missing; the emissive heads pick up the dusk/night curve free
      sinceLamp += step * FRAME_STEP;
      if (sinceLamp >= 30) {
        sinceLamp = 0;
        const lpx = ax - oxA * 1.15, lpz = az - ozA * 1.15;
        bm.identity();
        bm.grime(deckA, 0.5, 0.4);
        bm.lathe([0.24, 0.0, 0.26, 0.10, 0.10, 0.22, 0.075, 0.34, 0.0, 0.4], 8, iron,
          lpx, deckA + 0.06, lpz);
        bm.cyl(lpx, deckA + 0.35, lpz, lpx, deckA + 4.15, lpz, 0.075, 0.045, 6, iron);
        bm.grime(null);
        this.basis(_m4, lpx, deckA + 4.35, lpz, oxA * 0.2, -1, ozA * 0.2);
        _m4b.makeRotationX(-Math.PI / 2);
        _m4.multiply(_m4b);
        this.inst.push('lampHead', _m4);
      }
    }

    // ── moored craft. Superyachts stern-to along the quay, bows out, in TWO
    // visible ranks (quay row + an anchored row further out) — a marina reads
    // as rows, not sprinkles. Instance tints stay ≤ 1.0; the geometry already
    // carries its whites at a level the sun cannot clip.
    let superLeft = this.cfg.yachts;
    let sailLeft = Math.round(this.cfg.yachts * 0.9);
    let buoyLeft = 12;
    for (const rank of [0, 1] as const) {
      const standOff = rank === 0 ? 17.5 : 46;
      const pitch = rank === 0 ? 16 : 24;
      let sinceYacht = 0;
      for (let i = 0; i < N && superLeft > 0; i += 2) {
        const side = this.harbourSide[i] as -1 | 1 | 0;
        if (!side) { sinceYacht = 12; continue; }
        sinceYacht += 2 * FRAME_STEP;
        if (sinceYacht < pitch) continue;
        const f = this.frames[i];
        const edge = this.harbourEdge[i];
        const lat = side * (edge + standOff);
        const cx = f.p.x + f.r.x * lat, cz = f.p.z + f.r.z * lat;
        if (!this.harbourWater(cx, cz)) continue;
        const bowLat = side * (edge + standOff + 12.5);
        if (!this.harbourWater(f.p.x + f.r.x * bowLat, f.p.z + f.r.z * bowLat)) continue;
        let clash = false;
        for (const p of this.claimed) {
          if ((p.x - cx) ** 2 + (p.z - cz) ** 2 < (p.r + 13) ** 2) { clash = true; break; }
        }
        if (clash) continue;
        sinceYacht = 0;
        const yaw = Math.atan2(side * f.r.x, side * f.r.z)
          + (rank === 0 ? rng.range(-0.05, 0.05) : rng.range(-0.3, 0.3));
        this.yawBasis(_m4, cx, seaY, cz, yaw);
        this.inst.push('superyacht', _m4,
          _c1.setRGB(rng.range(0.90, 1.0), rng.range(0.90, 0.99), rng.range(0.92, 1.0)));
        this.claimed.push({ x: cx, z: cz, r: 15 });
        superLeft--;
      }
    }
    // sailboats + buoys further out in the basin
    for (let t = 0; t < 420 && (sailLeft > 0 || buoyLeft > 0); t++) {
      const i = rng.int(0, N - 1);
      const side = this.harbourSide[i] as -1 | 1 | 0;
      if (!side) continue;
      const f = this.frames[i];
      const lat = side * (this.harbourEdge[i] + rng.range(32, 85));
      const px = f.p.x + f.r.x * lat, pz = f.p.z + f.r.z * lat;
      if (!this.harbourWater(px, pz)) continue;
      let cl = false;
      for (const p of this.claimed) {
        if ((p.x - px) ** 2 + (p.z - pz) ** 2 < (p.r + 6) ** 2) { cl = true; break; }
      }
      if (cl) continue;
      if (sailLeft > 0 && rng.bool(0.72)) {
        this.yawBasis(_m4, px, seaY, pz, rng.range(0, TAU));
        this.inst.push('sailboat', _m4,
          _c1.setRGB(rng.range(0.90, 1.0), rng.range(0.90, 1.0), rng.range(0.92, 1.0)));
        this.claimed.push({ x: px, z: pz, r: 8 });
        sailLeft--;
      } else if (buoyLeft > 0) {
        this.yawBasis(_m4, px, seaY, pz, rng.range(0, TAU));
        this.inst.push('buoy', _m4, _c1.setRGB(1.5, 0.3, 0.2));
        buoyLeft--;
      }
    }
  }

  // ───────────────────────────────────────── bridges

  private buildBridges() {
    // A masonry viaduct over a harbour street circuit is exactly the kind of
    // imported-scenery tell this file's own comments warn about; the street
    // venue's only structure over the road is the tunnel it builds itself.
    if (this.isStreet) return;
    this.buildValleyBridge();
    this.buildViaduct();
  }

  /**
   * If the road runs above the terrain anywhere (embankment / valley crossing),
   * that span gets a real bridge: deck fascia under the tarmac, parapets the
   * driver actually sees from the cockpit, and piers to the ground.
   */
  private buildValleyBridge() {
    const N = this.frames.length;
    const win = Math.round(40 / FRAME_STEP);
    let bestI = -1, bestScore = 0;
    for (let i = 0; i < N; i++) {
      let sum = 0;
      for (let k = 0; k < win; k++) {
        const f = this.frames[(i + k) % N];
        sum += Math.max(0, f.p.y - this.terrainAt(f.p.x, f.p.z));
      }
      const score = sum / win;
      if (score > bestScore) { bestScore = score; bestI = i; }
    }
    if (bestI < 0 || bestScore < 2.2) return; // no valley — the viaduct is the hero

    // grow the span while clearance holds
    let i0 = bestI, i1 = (bestI + win) % N;
    const clearance = (i: number) => {
      const f = this.frames[i];
      return f.p.y - this.terrainAt(f.p.x, f.p.z);
    };
    for (let g = 0; g < 40 && clearance((i0 - 1 + N) % N) > 1.2; g++) i0 = (i0 - 1 + N) % N;
    for (let g = 0; g < 40 && clearance((i1 + 1) % N) > 1.2; g++) i1 = (i1 + 1) % N;

    // Re-base `s` to k·step: the span may wrap past the start/finish line, and a
    // wrapping arc length would tear the swept UVs at the seam.
    const local: Frame[] = [];
    for (let i = i0, k = 0; ; i = (i + 1) % N, k++) {
      const f = this.frames[i];
      local.push({ p: f.p, t: f.t, r: f.r, u: f.u, hw: f.hw, k: f.k, s: k * FRAME_STEP });
      if (i === i1) break;
    }
    if (local.length < 6) return;

    const bs = this.merger.get('render');
    const bst = this.merger.get('stone');
    const hw = local[0].hw;

    // deck fascia: a slab just under the tarmac, wider than the road
    const deckProf = [
      -(hw + 1.5), -1.35, (hw + 1.5), -1.35, (hw + 1.5), -0.10,
      (hw + 1.1), -0.02, -(hw + 1.1), -0.02, -(hw + 1.5), -0.10,
    ];
    sweep(bs, local, 0, local.length - 1, deckProf, profileNormals(deckProf), profileArc(deckProf),
      0, 0, (_i, out) => out.setRGB(0.72, 0.71, 0.68), undefined, true);

    // parapets both sides
    for (const side of [-1, 1] as const) {
      const prof = side < 0 ? mirrorProfile(PARAPET_PROFILE) : PARAPET_PROFILE;
      sweep(bs, local, 0, local.length - 1, prof, profileNormals(prof), profileArc(prof),
        side * (hw + 0.85), 0.02, (_i, out) => out.setRGB(0.80, 0.79, 0.75), undefined, true);
      // suppress guardrail here — the parapet is the barrier
      for (let i = i0; ; i = (i + 1) % N) { this.railMask[i] = 0; if (i === i1) break; }
      // …and it is the collider too. Going through a bridge parapet means going
      // into the valley, so this one really matters. Walked on the frame table
      // (not `local`) because the run may wrap the seam.
      let steps = 0;
      for (let i = i0; ; i = (i + 1) % N) { steps++; if (i === i1) break; }
      // `hw` is fixed for the whole deck (the parapet sweep uses local[0].hw), so
      // the collider must use the same constant or it drifts off the geometry.
      this.pushBarrierRun(i0, i0 + steps - 1, side, 0.85 - 0.16, 0.98, 0.45, 3, hw);
    }

    // piers every ~18 m
    const step = Math.max(3, Math.round(18 / FRAME_STEP));
    for (let k = step; k < local.length - step / 2; k += step) {
      const f = local[k];
      const gnd = this.terrainAt(f.p.x, f.p.z);
      const h = f.p.y - 1.35 - gnd;
      if (h < 1.0) continue;
      const yaw = Math.atan2(f.t.x, f.t.z);
      _m4.makeRotationY(yaw);
      _m4.setPosition(f.p.x, gnd - 0.4, f.p.z);
      bst.setMatrix(_m4);
      // battered pier: wider at the base, with a cap
      bst.cyl(0, 0, 0, 0, h + 0.4, 0, 2.1, 1.5, 8, _c1.setRGB(0.62, 0.60, 0.57), false, false);
      bst.box(0, h + 0.5, 0, 4.2, 0.5, 2.6, _c2.setRGB(0.70, 0.68, 0.65));
    }
  }

  /**
   * Hero viaduct crossing *over* the circuit — the structure the camera drives
   * under. Deck, parapets, battered piers and segmental arches with spandrels.
   */
  private buildViaduct() {
    const s = this.len * 0.42;
    const f = this.frames[this.frameAt(s)];
    // deck axis is perpendicular to the road
    const ax = f.r.x, az = f.r.z;
    const yaw = Math.atan2(ax, az);
    const roadY = f.p.y;
    const deckTop = roadY + 8.4;
    const halfLen = this.cfg.viaductDetail ? 78 : 52;
    const deckW = 9.0, deckT = 1.3;

    const bs = this.merger.get('render');
    const bst = this.merger.get('stone');

    _m4.makeRotationY(yaw);
    _m4.setPosition(f.p.x, 0, f.p.z);
    const M = _m4.clone();
    bs.setMatrix(M);
    bst.setMatrix(M);

    const stone = new THREE.Color(0.60, 0.575, 0.545);
    const conc = new THREE.Color(0.72, 0.71, 0.68);

    // Deck + parapets emitted in ~13 m bays with a per-bay tint drift. One
    // 156 m box gave the concrete texture's diagonal features a full-length
    // runway and pass-09 read the deck as one visible tiling stripe; per-bay
    // vertex-colour variation breaks the repeat the way real staged concrete
    // pours weather differently. Interior end faces are masked off.
    {
      const nSeg = Math.max(6, Math.round(halfLen / 6.5));
      const segL = (halfLen * 2) / nSeg;
      const cope = new THREE.Color(0.78, 0.77, 0.74);
      for (let k = 0; k < nSeg; k++) {
        const zc = -halfLen + (k + 0.5) * segL;
        const tv = 0.93 + 0.10 * (Math.sin(k * 12.9898) * 0.5 + 0.5);
        _c1.copy(conc).multiplyScalar(tv);
        const mask = 0x3f & ~(k > 0 ? 32 : 0) & ~(k < nSeg - 1 ? 16 : 0);
        bs.box(0, deckTop - deckT / 2, zc, deckW, deckT, segL, _c1, mask);
        for (const sgn of [-1, 1] as const) {
          bs.box(sgn * (deckW / 2 - 0.22), deckTop + 0.52, zc, 0.44, 1.04, segL, _c1, mask);
          bs.box(sgn * (deckW / 2 - 0.22), deckTop + 1.10, zc, 0.62, 0.14, segL,
            _c2.copy(cope).multiplyScalar(tv), mask);
        }
      }
    }

    // spans: the centre span clears the road, the rest are shorter arches
    const roadSpan = (f.hw + 6) * 2;
    const spans: { c: number; w: number }[] = [{ c: 0, w: roadSpan }];
    let edge = roadSpan / 2;
    const pierW = 3.0;
    while (edge + pierW + 12 < halfLen) {
      const w = Math.min(19, (halfLen - edge - pierW) - 1);
      if (w < 8) break;
      const c = edge + pierW + w / 2;
      spans.push({ c, w }, { c: -c, w });
      edge += pierW + w;
    }

    // Segmental arch of the given span, crown tucked under the deck soffit.
    // Geometry: for a circular segment, R = (rise² + (span/2)²) / (2·rise) and
    // the circle centre sits R below the crown, so y = cy + R·cos(a).
    const xAxis = new THREE.Vector3(1, 0, 0);
    const yAxis = new THREE.Vector3();
    const zAxis = new THREE.Vector3();
    const arch = (cz: number, span: number, riseMax: number) => {
      const rise = Math.min(riseMax, span * 0.42);
      if (rise < 0.4) return;
      const R = (rise * rise + (span * span) / 4) / (2 * rise);
      const crownY = deckTop - deckT - 0.05;
      const cy = crownY - R;
      const segs = this.cfg.viaductDetail ? 14 : 8;
      const half = Math.asin(Math.min(1, span / (2 * R)));
      let prevZ = cz - Math.sin(half) * R, prevY = cy + Math.cos(half) * R;
      for (let k = 1; k <= segs; k++) {
        const a = -half + (2 * half * k) / segs;
        const z = cz + Math.sin(a) * R;
        const y = cy + Math.cos(a) * R;
        const mz = (prevZ + z) / 2, my = (prevY + y) / 2;
        const l = Math.hypot(z - prevZ, y - prevY);
        // Voussoirs are offset along the true radial, not along a rotated +Y:
        // otherwise the ring drifts inside the arc towards the springings.
        yAxis.set(0, my - cy, mz - cz).normalize();
        zAxis.set(0, -yAxis.z, yAxis.y);
        _m4b.makeBasis(xAxis, yAxis, zAxis);
        _m4b.setPosition(0, my, mz);
        _m4b.premultiply(M);
        bst.setMatrix(_m4b);
        bst.box(0, 0.45, 0, deckW - 0.5, 0.9, l * 1.06, stone);
        prevZ = z; prevY = y;
      }
      bst.setMatrix(M);
      // thin spandrel band closing the gap to the deck soffit
      const gap = deckTop - deckT - crownY;
      if (gap > 0.02) bst.box(0, crownY + gap / 2, cz, deckW - 0.3, gap, span * 0.9, stone);
    };

    const clearAboveRoad = deckTop - deckT - roadY - 5.6;
    for (const sp of spans) {
      arch(sp.c, sp.w, sp.c === 0 ? Math.max(1.6, clearAboveRoad) : 6.2);
    }

    // piers between spans, down to terrain
    const pierZs: number[] = [];
    for (const sp of spans) {
      for (const sgn of [-1, 1] as const) {
        const z = sp.c + sgn * (sp.w / 2 + pierW / 2);
        if (!pierZs.some((v) => Math.abs(v - z) < 1.0) && Math.abs(z) < halfLen - pierW / 2) pierZs.push(z);
      }
    }
    for (const z of pierZs) {
      const wx = f.p.x + ax * z, wz = f.p.z + az * z;
      const gnd = this.terrainAt(wx, wz);
      const h = deckTop - deckT - gnd;
      if (h < 2) continue;
      bst.setMatrix(M);
      // battered shaft (splayed base) + string course. Grime keys off the local
      // ground so the bottom ~1.5 m of masonry carries the splash-and-soil
      // darkening a pier standing in dirt actually has — the missing contact
      // term that left pass-09's piers reading as pasted onto the plain.
      bst.grime(gnd, 1.5, 0.42);
      bst.cyl(0, gnd - 0.6, z, 0, gnd + h, z, 2.3, 1.5, 4, stone, false, false);
      bst.grime(null);
      bst.box(0, gnd + h - 0.35, z, 4.0, 0.7, pierW + 0.9, _c2.setRGB(0.66, 0.64, 0.61));
      // stepped footing: plinth proud of the shaft, wider slab below grade
      bst.box(0, gnd + 0.28, z, 3.6, 0.75, pierW + 0.8, _c2.copy(stone).multiplyScalar(0.9));
      bst.box(0, gnd - 0.35, z, 5.0, 0.8, pierW + 1.6, stone);
      // displaced-soil mound banked against the footing, buried at its rim, so
      // the pier meets the ground through earth rather than a hard line
      {
        const bsoil = this.merger.get('roof');
        bsoil.setMatrix(M);
        bsoil.lathe([3.9, -0.55, 3.1, 0.22, 2.05, 0.52], 8,
          _c1.setRGB(0.335, 0.285, 0.215), 0, gnd, z);
      }
      // Collider: the piers flanking the centre span stand a few metres from the
      // carriageway and are 2.3 m of masonry. Only the reachable ones — a pier
      // 60 m up the embankment is not something a car gets to.
      if (Math.abs(z) < 26) {
        this.pushBarrierBox(f.p.x + ax * z, f.p.z + az * z, 2.4, 1.9, yaw, 4.0, 0.45);
      }
    }
    // abutments at both ends
    for (const sgn of [-1, 1] as const) {
      const z = sgn * (halfLen - 1.5);
      const wx = f.p.x + ax * z, wz = f.p.z + az * z;
      const gnd = this.terrainAt(wx, wz);
      const h = deckTop - deckT - gnd + 1.0;
      bst.setMatrix(M);
      bst.box(0, gnd + h / 2 - 0.5, z + sgn * 1.4, deckW + 1.6, h, 4.0, stone);
    }
  }
  // ───────────────────────────────────────── buildings

  /**
   * A rectangular facade with real punched openings: the wall is tessellated
   * around the holes, each hole gets four inward-facing reveal quads, and the
   * glazing sits recessed. Flat facades with painted-on windows are the single
   * biggest tell of procedural architecture, so this is worth the vertices.
   */
  private addFacade(
    wallKey: MatKey, M: THREE.Matrix4, w: number, h: number, th: number,
    holes: { x0: number; y0: number; x1: number; y1: number; glass: boolean; lit: boolean; }[],
    col: THREE.Color,
    /** World Y of the ground at the foot of this wall; enables splash staining. */
    grimeY?: number,
    /**
     * Reveal darkening factor. 0.74 is the incumbent default; the street
     * facades pass 0.60 — a deeper contact-shadow read the critic asked for
     * ("recessed reveals with baked AO") without touching any other venue.
     */
    revealDark = 0.74,
  ) {
    const b = this.merger.get(wallKey);
    b.setMatrix(M);
    // Rain splash and mud throw stain the bottom ~0.7 m of any masonry wall.
    // Street facades (revealDark < 0.7 is only ever passed by the street
    // builders) darken a full 1.5 m base course — pavement wear, not mud.
    if (grimeY !== undefined) {
      if (revealDark < 0.7) b.grime(grimeY, 1.5, 0.42);
      else b.grime(grimeY, 0.75, 0.34);
    }
    const xs = [-w / 2, w / 2];
    const ys = [0, h];
    for (const ho of holes) { xs.push(ho.x0, ho.x1); ys.push(ho.y0, ho.y1); }
    const uniq = (a: number[]) => {
      a.sort((p, q) => p - q);
      const o: number[] = [];
      for (const v of a) if (!o.length || v - o[o.length - 1] > 1e-4) o.push(v);
      return o;
    };
    const X = uniq(xs), Y = uniq(ys);
    for (let j = 0; j < Y.length - 1; j++) {
      for (let i = 0; i < X.length - 1; i++) {
        const cx = (X[i] + X[i + 1]) / 2, cy = (Y[j] + Y[j + 1]) / 2;
        let inside = false;
        for (const ho of holes) {
          if (cx > ho.x0 && cx < ho.x1 && cy > ho.y0 && cy < ho.y1) { inside = true; break; }
        }
        if (inside) continue;
        b.face(X[i], Y[j], 0, X[i + 1], Y[j], 0, X[i + 1], Y[j + 1], 0, X[i], Y[j + 1], 0,
          X[i] + w / 2, Y[j], X[i + 1] + w / 2, Y[j + 1], col);
      }
    }
    // Reveals are darkened because they are self-shadowed in reality. Own Color
    // instances, not module scratch: the frame/pane colours below would alias.
    const dark = col.clone().multiplyScalar(revealDark);
    const frameCol = new THREE.Color(0.88, 0.87, 0.84);
    for (const ho of holes) {
      const { x0, y0, x1, y1 } = ho;
      b.face(x0, y0, 0, x0, y0, -th, x0, y1, -th, x0, y1, 0, 0, y0, th, y1, dark);     // left jamb → +X
      b.face(x1, y0, -th, x1, y0, 0, x1, y1, 0, x1, y1, -th, 0, y0, th, y1, dark);     // right jamb → −X
      b.face(x0, y1, -th, x1, y1, -th, x1, y1, 0, x0, y1, 0, x0, 0, x1, th, dark);     // head → −Y
      b.face(x0, y0, 0, x1, y0, 0, x1, y0, -th, x0, y0, -th, x0, 0, x1, th, dark);     // sill → +Y
      if (!ho.glass) continue;
      // recessed pane + a mullion cross
      const g = this.merger.get(ho.lit ? 'lit' : 'glass');
      g.setMatrix(M);
      const z = -th * 0.68;
      const c = ho.lit ? _c1.setRGB(1, 0.94, 0.84) : _c1.setRGB(1, 1, 1);
      g.face(x0 + 0.03, y0 + 0.03, z, x1 - 0.03, y0 + 0.03, z, x1 - 0.03, y1 - 0.03, z, x0 + 0.03, y1 - 0.03, z,
        0, 0, 1, 1, c);
      // white frame: thin bars at the reveal mouth
      const fr = this.merger.get('render');
      fr.setMatrix(M);
      const fw = 0.055;
      fr.box((x0 + x1) / 2, y0 + fw / 2, z + 0.02, x1 - x0, fw, 0.05, frameCol);
      fr.box((x0 + x1) / 2, y1 - fw / 2, z + 0.02, x1 - x0, fw, 0.05, frameCol);
      fr.box((x0 + x1) / 2, (y0 + y1) / 2, z + 0.02, fw, y1 - y0, 0.05, frameCol);
    }
    b.grime(null);
  }

  /** Window/door layout for one facade. */
  private facadeHoles(
    w: number, h: number, storeys: number, perStorey: number, door: 'none' | 'door' | 'bigDoor',
    litChance: number, rng: RNG,
  ) {
    const holes: { x0: number; y0: number; x1: number; y1: number; glass: boolean; lit: boolean; }[] = [];
    const storeyH = h / storeys;
    for (let s = 0; s < storeys; s++) {
      const sill = s * storeyH + storeyH * 0.36;
      const wh = Math.min(storeyH * 0.5, 1.35);
      const ww = Math.min(1.05, (w / (perStorey + 1)) * 0.62);
      for (let k = 0; k < perStorey; k++) {
        const cx = -w / 2 + (w * (k + 1)) / (perStorey + 1);
        // ground floor centre bay is the doorway
        if (s === 0 && door !== 'none' && Math.abs(cx) < 0.01) continue;
        holes.push({
          x0: cx - ww / 2, y0: sill, x1: cx + ww / 2, y1: sill + wh,
          glass: true, lit: rng.next() < litChance,
        });
      }
    }
    if (door === 'door') {
      holes.push({ x0: -0.52, y0: 0.02, x1: 0.52, y1: 2.08, glass: false, lit: false });
    } else if (door === 'bigDoor') {
      const dw = Math.min(w * 0.42, 4.2), dh = Math.min(h * 0.72, 4.4);
      holes.push({ x0: -dw / 2, y0: 0.02, x1: dw / 2, y1: dh, glass: false, lit: false });
    }
    // strip holes that fall outside the wall
    return holes.filter((ho) => ho.x0 > -w / 2 + 0.25 && ho.x1 < w / 2 - 0.25 && ho.y1 < h - 0.25);
  }

  /** Four facades of a rectangular mass. `base` has +Y up, origin at floor level. */
  private addMass(
    base: THREE.Matrix4, w: number, d: number, h: number, skirt: number,
    wallKey: MatKey, col: THREE.Color, storeys: number, door: 'none' | 'door' | 'bigDoor',
    litChance: number, rng: RNG, windowed = true,
  ) {
    const th = 0.30;
    // The four facades sit exactly on the footprint and their reveals cut
    // inwards, so the mass may not write outside its own plan or below its skirt.
    guardOpen('mass', base, w / 2, d / 2, -skirt, h);
    const faces: { ang: number; width: number; half: number; door: 'none' | 'door' | 'bigDoor' }[] = [
      { ang: 0, width: w, half: d / 2, door },
      { ang: Math.PI, width: w, half: d / 2, door: 'none' },
      { ang: Math.PI / 2, width: d, half: w / 2, door: 'none' },
      { ang: -Math.PI / 2, width: d, half: w / 2, door: 'none' },
    ];
    for (const fc of faces) {
      _m4b.makeRotationY(fc.ang);
      _m4.makeTranslation(0, -skirt, fc.half);
      _m4b.multiply(_m4);
      _m4b.premultiply(base);
      const perStorey = windowed ? clamp(Math.floor(fc.width / 2.6), 1, 5) : 0;
      // ── the skirt was being counted twice ────────────────────────────────
      // Found by the containment guard, 17 986 vertices over 379 masses. The
      // storeys occupy `h`, above the floor line; `skirt` is the extra masonry
      // that fills DOWN to the lowest footprint corner, so the facade quad is
      // `h + skirt` tall and starts `skirt` below the floor. Laying the openings
      // out over `h + skirt` and THEN shifting them up by `skirt` put the top
      // storey `skirt − 0.25` m above the wall it was punched in: `addFacade`
      // dutifully added those y values to its subdivision and emitted a band of
      // wall, reveals and glass standing above the eaves — up to 5.03 m of it on
      // a mass cut into a slope. Lay them out over `h`, then shift.
      const holes = this.facadeHoles(fc.width, h, storeys, perStorey, fc.door, litChance, rng);
      // shift holes up by the skirt so sills stay at storey heights
      for (const ho of holes) { ho.y0 += skirt; ho.y1 += skirt; }
      // `base` sits at the lowest footprint corner, which is the ground line the
      // splash stain has to key off.
      this.addFacade(wallKey, _m4b.clone(), fc.width, h + skirt, th, holes, col, base.elements[13]);
    }
    guardClose();
  }

  /**
   * Gable roof spanning depth `d`, ridge running along local X.
   *
   * ── THE BUG THIS FUNCTION USED TO HAVE ───────────────────────────────────
   * "This house has like a triangle floating on top of it" (pass-06 user
   * report). Three logical emitters live here — roof slabs (`roofKey`), gable
   * walls (`wallKey`) and joinery (`render`) — and `Merger.get` returns the SAME
   * `RawBuilder` for two of them whenever `wallKey === 'render'`, which is 38 of
   * the 124 gable buildings in this world (cottages, farmhouses, warehouses and
   * every far-field mass whose walls are rendered). The old code set the wall
   * transform once, before the loop, and then emitted the barge boards — which
   * overwrite that same builder's transform — *between* the first gable triangle
   * and the second. So the second gable end went out through the last barge
   * board's matrix: a correctly-sized triangle rotated ~35° and lifted
   * eaveY + rise/2 above where it belonged, i.e. hanging in the air just above
   * the ridge, with a matching hole left in the gable it should have closed.
   *
   * It is worth being precise about why no size metric found this. The stray
   * triangle's longest edge is `d` — 8 m, entirely ordinary for a wall — so an
   * edge-length outlier test cannot see it, and its three corners come from one
   * `triFace` call, so an index-integrity test cannot see it either. Only
   * *containment* catches it, which is what `guardOpen` below asserts.
   *
   * THE RULE, and it applies to every emitter in this file: a `RawBuilder`'s
   * transform is valid only until the next call that might touch the same
   * builder. Never set it once and emit across a nested call. Set it
   * immediately before the primitive that needs it — that is the only form that
   * survives two material keys aliasing onto one batch.
   */
  private addGableRoof(
    base: THREE.Matrix4, w: number, d: number, eaveY: number, rise: number, oh: number,
    roofKey: MatKey, roofCol: THREE.Color, wallKey: MatKey, wallCol: THREE.Color,
  ) {
    const br = this.merger.get(roofKey);
    const bw = this.merger.get(wallKey);
    const bt = this.merger.get('render');
    const halfD = d / 2 + oh;
    const slope = Math.hypot(halfD, rise);
    const ang = Math.atan2(rise, halfD);
    const thick = 0.16;
    // Everything below lives inside the roof's own envelope: the eaves reach
    // w/2 + oh laterally and halfD fore/aft, the ridge cap tops out at
    // eaveY + rise + 0.13, and the downpipe runs down to y = 0.
    guardOpen('gableRoof', base, w / 2 + oh, halfD, -0.1, eaveY + rise + 0.2);
    for (const sgn of [1, -1] as const) {
      _m4b.makeRotationX(sgn * ang);
      _m4.makeTranslation(0, eaveY + rise / 2, (sgn * halfD) / 2);
      _m4.multiply(_m4b);
      _m4.premultiply(base);
      br.setMatrix(_m4);
      br.box(0, 0, 0, w + oh * 2, thick, slope, roofCol);
    }
    // ridge cap
    br.setMatrix(base);
    br.box(0, eaveY + rise + 0.06, 0, w + oh * 2, 0.14, 0.30, _c2.copy(roofCol).multiplyScalar(0.86));
    // gable end triangles in the wall material
    for (const sgn of [1, -1] as const) {
      const x = (sgn * w) / 2;
      // Re-established every iteration: the barge boards below share this
      // builder whenever the walls are rendered. See the block comment.
      bw.setMatrix(base);
      if (sgn > 0) {
        bw.triFace(x, eaveY, d / 2, 0, 0, x, eaveY, -d / 2, d, 0, x, eaveY + rise, 0, d / 2, rise, wallCol);
      } else {
        bw.triFace(x, eaveY, -d / 2, 0, 0, x, eaveY, d / 2, d, 0, x, eaveY + rise, 0, d / 2, rise, wallCol);
      }
      // barge boards along the gable edges
      for (const zs of [1, -1] as const) {
        const mz = (zs * halfD) / 2, my = eaveY + rise / 2;
        _m4b.makeRotationX(zs * ang);
        _m4.makeTranslation(x + sgn * (oh - 0.04), my, mz);
        _m4.multiply(_m4b);
        _m4.premultiply(base);
        bt.setMatrix(_m4);
        bt.box(0, 0.04, 0, 0.08, 0.26, slope, _c1.setRGB(0.86, 0.85, 0.82));
      }
    }
    // gutters + one downpipe (real eaves detail catches the low sun)
    bt.setMatrix(base);
    const gcol = _c1.setRGB(0.80, 0.79, 0.76);
    for (const sgn of [1, -1] as const) {
      bt.cyl(-w / 2 - oh, eaveY - 0.06, sgn * halfD, w / 2 + oh, eaveY - 0.06, sgn * halfD,
        0.06, 0.06, 6, gcol);
    }
    bt.cyl(w / 2 + oh - 0.1, eaveY - 0.1, halfD, w / 2 + oh - 0.1, 0.0, halfD, 0.045, 0.045, 6, gcol);
    guardClose();
  }

  /** Mono-pitch roof (sheds, lean-tos). */
  private addShedRoof(
    base: THREE.Matrix4, w: number, d: number, eaveY: number, rise: number, oh: number,
    roofKey: MatKey, roofCol: THREE.Color, wallKey: MatKey, wallCol: THREE.Color,
  ) {
    const br = this.merger.get(roofKey);
    const bw = this.merger.get(wallKey);
    const len = Math.hypot(d + oh * 2, rise);
    const ang = Math.atan2(rise, d + oh * 2);
    guardOpen('shedRoof', base, w / 2 + oh, d / 2 + oh, -0.1, eaveY + rise + 0.15);
    _m4b.makeRotationX(ang);
    _m4.makeTranslation(0, eaveY + rise / 2, 0);
    _m4.multiply(_m4b);
    _m4.premultiply(base);
    br.setMatrix(_m4);
    br.box(0, 0, 0, w + oh * 2, 0.14, len, roofCol);
    // triangular gable slivers on the side walls
    for (const sgn of [1, -1] as const) {
      bw.setMatrix(base);
      const x = (sgn * w) / 2;
      if (sgn > 0) {
        bw.triFace(x, eaveY, d / 2, 0, 0, x, eaveY, -d / 2, d, 0, x, eaveY + rise, -d / 2, d, rise, wallCol);
      } else {
        bw.triFace(x, eaveY, -d / 2, 0, 0, x, eaveY, d / 2, d, 0, x, eaveY + rise, -d / 2, 0, rise, wallCol);
      }
    }
    guardClose();
  }

  private addChimney(base: THREE.Matrix4, x: number, z: number, top: number, key: MatKey, col: THREE.Color) {
    const b = this.merger.get(key);
    guardOpen('chimney', base, Math.abs(x) + 0.55, Math.abs(z) + 0.5, -0.1, top + 0.7);
    b.setMatrix(base);
    b.box(x, top / 2, z, 0.85, top, 0.7, col);
    b.box(x, top + 0.08, z, 1.02, 0.18, 0.86, _c2.copy(col).multiplyScalar(0.9));
    const p = this.merger.get('roof');
    p.setMatrix(base);
    for (const sgn of [-1, 1] as const) {
      p.cyl(x + sgn * 0.2, top + 0.14, z, x + sgn * 0.2, top + 0.52, z, 0.11, 0.115, 8,
        _c1.setRGB(0.42, 0.30, 0.24), false, true);
    }
    guardClose();
  }

  /**
   * Dirt/gravel yard apron under a building — the pass-09 "farmhouse hovers on
   * a soft shadow blob in furrow noise" fix. A worked building sits on worked
   * ground: a terrain-conforming fan of compacted yard, darkest against the
   * walls (reads as contact occlusion), feathering out to an IRREGULAR edge
   * whose outer ring is buried ~0.25 m below grade, so the pad meets the field
   * along the terrain's own intersection curve instead of a decal boundary.
   * ~36 triangles, merged into the existing gravel batch: no new draw calls.
   */
  private addYardPad(x: number, z: number, r: number, rng: RNG) {
    const b = this.merger.get('roof');   // gravel surface at a 0.8 m tile
    b.identity();
    b.grime(null);
    b.group();
    const spokes = 12;
    const rOut = r * 1.25 + rng.range(1.6, 3.2);
    // Lifted 0.18/0.13 above the sampled heightfield: pads are mostly read at
    // 300 m+, where the geomorphing terrain mesh is coarse and can sit above
    // the analytic height between our samples; the buried rim still pins the
    // edge under real ground so the lift never reads as a platform.
    const cy = this.terrainAt(x, z) + 0.18;
    // compacted-earth tints: gain 1.6 on the gravel map puts these at worn-yard
    // reflectance, well below the surrounding field so the mass reads grounded
    const cIn = _c1.setRGB(0.27, 0.235, 0.185);
    const cMid = _c2.setRGB(0.40, 0.355, 0.285);
    const cEdge = _c3.setRGB(0.50, 0.455, 0.375);
    const centre = b.vert(x, cy, z, 0, 1, 0, x, z, cIn);
    const ring: number[] = [];
    for (let k = 0; k < spokes; k++) {
      const a = (k / spokes) * TAU;
      const jag = 1 + 0.22 * Math.sin(a * 3 + rng.range(0, 1)) + rng.range(-0.08, 0.08);
      const rm = rOut * 0.55;
      const mx = x + Math.cos(a) * rm, mz = z + Math.sin(a) * rm;
      const ox = x + Math.cos(a) * rOut * jag, oz = z + Math.sin(a) * rOut * jag;
      ring.push(
        b.vert(mx, this.terrainAt(mx, mz) + 0.13, mz, 0, 1, 0, mx, mz, cMid),
        b.vert(ox, this.terrainAt(ox, oz) - 0.30, oz, 0, 1, 0, ox, oz, cEdge),
      );
    }
    for (let k = 0; k < spokes; k++) {
      const i0 = ring[k * 2], o0 = ring[k * 2 + 1];
      const i1 = ring[((k + 1) % spokes) * 2], o1 = ring[((k + 1) % spokes) * 2 + 1];
      // winding chosen so the face normal is +Y (front side up)
      b.tri(centre, i1, i0);
      b.quadIdx(i0, i1, o1, o0);
    }
  }

  /** Archetype dispatch. Returns the footprint radius so callers can space them. */
  private addBuilding(kind: number, x: number, z: number, yaw: number, rng: RNG): number {
    const wallKeys: MatKey[] = ['brick', 'render', 'wood', 'stone'];
    const roofCols = [
      new THREE.Color(0.30, 0.13, 0.10), // terracotta
      new THREE.Color(0.24, 0.24, 0.26), // slate
      new THREE.Color(0.18, 0.19, 0.17), // dark tile
      new THREE.Color(0.36, 0.20, 0.13), // weathered pantile
    ];
    const wallCols: Record<string, THREE.Color[]> = {
      brick: [new THREE.Color(0.62, 0.40, 0.33), new THREE.Color(0.52, 0.31, 0.26), new THREE.Color(0.70, 0.52, 0.42)],
      // Brightest render pulled 0.90 → 0.80: at ×1.8 material gain the old value
      // clipped every distant rendered wall to an untextured white prism.
      render: [new THREE.Color(0.80, 0.78, 0.73), new THREE.Color(0.76, 0.72, 0.63), new THREE.Color(0.70, 0.72, 0.68)],
      wood: [new THREE.Color(0.44, 0.30, 0.20), new THREE.Color(0.30, 0.22, 0.17), new THREE.Color(0.56, 0.44, 0.31)],
      stone: [new THREE.Color(0.66, 0.63, 0.58), new THREE.Color(0.56, 0.54, 0.50)],
    };

    // Sit the mass on the lowest footprint corner and skirt down: nothing floats.
    const probe = (dx: number, dz: number) => this.terrainAt(x + dx, z + dz);
    let footprint = 8;
    const kindClamped = kind % 8;
    const litChance = 0.34;

    const build = (w: number, d: number) => {
      footprint = Math.hypot(w, d) / 2;
      const c = Math.cos(yaw), s = Math.sin(yaw);
      const hx = w / 2, hz = d / 2;
      let lo = Infinity;
      for (const [px, pz] of [[hx, hz], [-hx, hz], [hx, -hz], [-hx, -hz]] as const) {
        lo = Math.min(lo, probe(px * c + pz * s, -px * s + pz * c));
      }
      const y = lo;
      _m4.makeRotationY(yaw);
      _m4.setPosition(x, y, z);
      return { M: _m4.clone(), skirt: Math.max(0.35, probe(0, 0) - y + 0.5) };
    };

    switch (kindClamped) {
      case 0: { // cottage — 2 storey, steep gable, chimney
        const w = rng.range(7.5, 10.5), d = rng.range(6, 8), h = rng.range(5.2, 6.1);
        const { M, skirt } = build(w, d);
        const key = rng.pick([wallKeys[0], wallKeys[1], wallKeys[3]]);
        const col = rng.pick(wallCols[key]);
        const roofCol = rng.pick(roofCols);
        this.addMass(M, w, d, h, skirt, key, col, 2, 'door', litChance, rng);
        this.addGableRoof(M, w, d, h, d * rng.range(0.36, 0.46), 0.42, 'roof', roofCol, key, col);
        this.addChimney(M, w * rng.range(0.24, 0.36) * (rng.bool() ? 1 : -1), 0, h + d * 0.5, key, col);
        break;
      }
      case 1: { // farmhouse — L-plan, two masses, two chimneys
        const w = rng.range(11, 14), d = rng.range(7.5, 9), h = rng.range(5.6, 6.4);
        const { M, skirt } = build(w + 6, d + 6);
        const key = rng.pick([wallKeys[1], wallKeys[3]]);
        const col = rng.pick(wallCols[key]);
        const roofCol = rng.pick(roofCols);
        this.addMass(M, w, d, h, skirt, key, col, 2, 'door', litChance, rng);
        this.addGableRoof(M, w, d, h, d * 0.40, 0.45, 'roof', roofCol, key, col);
        this.addChimney(M, -w * 0.42, 0, h + d * 0.44, key, col);
        this.addChimney(M, w * 0.42, 0, h + d * 0.44, key, col);
        // wing
        const ww = rng.range(5.5, 7), wd = rng.range(6.5, 8), wh = h * 0.82;
        _m4b.makeTranslation(w / 2 + ww / 2 - 0.4, 0, -d / 2 - wd / 2 + 1.2);
        _m4b.premultiply(M);
        const Mw = _m4b.clone();
        this.addMass(Mw, ww, wd, wh, skirt, key, col, 1, 'none', litChance, rng);
        this.addGableRoof(Mw, ww, wd, wh, wd * 0.36, 0.4, 'roof', roofCol, key, col);
        break;
      }
      case 2: { // barn — tall wood volume, corrugated roof, big cart door
        const w = rng.range(13, 18), d = rng.range(8.5, 11), h = rng.range(6.5, 8.2);
        const { M, skirt } = build(w, d);
        const col = rng.pick(wallCols['wood']);
        this.addMass(M, w, d, h, skirt, 'wood', col, 1, 'bigDoor', 0.05, rng, false);
        this.addGableRoof(M, w, d, h, d * 0.30, 0.55, 'rust', _c1.setRGB(0.50, 0.36, 0.26).clone(), 'wood', col);
        // lean-to along one flank
        if (rng.bool(0.6)) {
          const lw = w * 0.7, ld = 3.2;
          _m4b.makeTranslation(0, 0, d / 2 + ld / 2);
          _m4b.premultiply(M);
          const Ml = _m4b.clone();
          this.addMass(Ml, lw, ld, 2.6, skirt, 'wood', col, 1, 'none', 0, rng, false);
          this.addShedRoof(Ml, lw, ld, 2.6, 0.9, 0.3, 'rust', _c2.setRGB(0.46, 0.33, 0.24).clone(), 'wood', col);
        }
        break;
      }
      case 3: { // shed / outbuilding — mono-pitch
        const w = rng.range(4, 6.5), d = rng.range(3.2, 4.6), h = rng.range(2.4, 3.0);
        const { M, skirt } = build(w, d);
        const key = rng.pick([wallKeys[2], wallKeys[1]]);
        const col = rng.pick(wallCols[key]);
        this.addMass(M, w, d, h, skirt, key, col, 1, 'door', 0.12, rng);
        this.addShedRoof(M, w, d, h, rng.range(0.6, 1.1), 0.3,
          rng.bool(0.5) ? 'rust' : 'roof', rng.pick(roofCols), key, col);
        break;
      }
      case 4: { // chapel / hall — stone, taller nave, small tower
        const w = rng.range(8, 11), d = rng.range(14, 19), h = rng.range(6.5, 7.6);
        const { M, skirt } = build(w, d + 6);
        const col = rng.pick(wallCols['stone']);
        this.addMass(M, w, d, h, skirt, 'stone', col, 1, 'door', 0.2, rng);
        // ridge runs along the *long* axis here, so swap w/d for the roof
        _m4b.makeRotationY(Math.PI / 2);
        _m4b.premultiply(M);
        this.addGableRoof(_m4b.clone(), d, w, h, w * 0.44, 0.4, 'roof', roofCols[1], 'stone', col);
        // tower
        const tw = 4.2, tH = h + rng.range(5, 8);
        _m4.makeTranslation(0, 0, -d / 2 - tw / 2 + 0.6);
        _m4.premultiply(M);
        const Mt = _m4.clone();
        this.addMass(Mt, tw, tw, tH, skirt, 'stone', col, 1, 'none', 0.1, rng, false);
        const bt = this.merger.get('stone');
        bt.setMatrix(Mt);
        // crenellated parapet
        for (let k = 0; k < 4; k++) {
          const a = (k / 4) * TAU + Math.PI / 4;
          bt.box(Math.cos(a) * tw * 0.42, tH + 0.5, Math.sin(a) * tw * 0.42, 0.6, 1.0, 0.6, col);
        }
        bt.box(0, tH + 0.18, 0, tw + 0.5, 0.36, tw + 0.5, _c2.copy(col).multiplyScalar(1.05));
        break;
      }
      case 5: { // warehouse / grain store — horizon silhouette
        const w = rng.range(22, 34), d = rng.range(14, 20), h = rng.range(8.5, 11);
        const { M, skirt } = build(w, d);
        const key: MatKey = rng.bool(0.5) ? 'render' : 'rust';
        const col = key === 'render' ? rng.pick(wallCols['render']) : new THREE.Color(0.44, 0.42, 0.40);
        this.addMass(M, w, d, h, skirt, key, col, 1, 'bigDoor', 0.08, rng, false);
        // clerestory band of small windows high on the long walls
        _m4b.makeTranslation(0, 0, d / 2);
        _m4b.premultiply(M);
        const holes: { x0: number; y0: number; x1: number; y1: number; glass: boolean; lit: boolean }[] = [];
        const n = Math.floor(w / 3.2);
        for (let k = 0; k < n; k++) {
          const cx = -w / 2 + (w * (k + 1)) / (n + 1);
          holes.push({ x0: cx - 1.0, y0: h - 2.1, x1: cx + 1.0, y1: h - 0.9, glass: true, lit: rng.bool(0.25) });
        }
        this.addFacade(key, _m4b.clone(), w, h, 0.3, holes, col);
        this.addGableRoof(M, w, d, h, d * 0.16, 0.5, 'rust', new THREE.Color(0.40, 0.34, 0.30), key, col);
        break;
      }
      case 6: { // silo pair — vertical accent on the skyline
        const r = rng.range(2.6, 3.6), hgt = rng.range(13, 19);
        footprint = r * 3.2;
        const y = Math.min(probe(r, r), probe(-r, -r), probe(r, -r), probe(-r, r));
        _m4.makeRotationY(yaw);
        _m4.setPosition(x, y, z);
        const M = _m4.clone();
        const b = this.merger.get('galv');
        b.setMatrix(M);
        b.grime(y, 1.4, 0.34);
        // > 1 to compensate for the darker zinc base map — a grain silo's fresh
        // corrugated sheet is the one galvanised finish that really is bright.
        const col = new THREE.Color(1.42, 1.42, 1.36);
        for (const sgn of [-1, 1] as const) {
          const cx = sgn * (r + 0.35);
          b.cyl(cx, -0.5, 0, cx, hgt, 0, r, r, 14, col, false, false);
          // corrugation rings — cheap, and they stop the cylinder reading as a tube
          for (let k = 1; k < 8; k++) {
            const yy = (hgt * k) / 8;
            b.cyl(cx, yy - 0.05, 0, cx, yy + 0.05, 0, r * 1.02, r * 1.02, 14, _c2.copy(col).multiplyScalar(0.88));
          }
          b.lathe([r, hgt, r * 0.62, hgt + 1.4, 0.2, hgt + 2.5], 14, _c1.copy(col).multiplyScalar(1.06), cx, 0, 0);
          // ladder
          b.cyl(cx + r * 0.98, 0, r * 0.2, cx + r * 0.98, hgt, r * 0.2, 0.035, 0.035, 4, _c2.setRGB(0.6, 0.6, 0.6));
        }
        b.grime(null);
        break;
      }
      default: { // terrace row — village street frontage
        const units = rng.int(3, 4);
        const uw = rng.range(4.6, 5.6), d = rng.range(7, 8.5), h = rng.range(5.4, 6.2);
        const w = uw * units;
        const { M, skirt } = build(w, d);
        const roofCol = rng.pick(roofCols);
        for (let k = 0; k < units; k++) {
          const key = rng.pick([wallKeys[0], wallKeys[1]]);
          const col = rng.pick(wallCols[key]);
          _m4b.makeTranslation(-w / 2 + uw * (k + 0.5), 0, 0);
          _m4b.premultiply(M);
          const Mu = _m4b.clone();
          this.addMass(Mu, uw + 0.02, d, h, skirt, key, col, 2, 'door', litChance, rng);
          if (k === 0 || k === units - 1 || rng.bool(0.4)) {
            this.addChimney(Mu, 0, 0, h + d * 0.42, key, col);
          }
        }
        this.addGableRoof(M, w, d, h, d * 0.38, 0.35, 'roof', roofCol, 'brick', wallCols['brick'][0]);
        break;
      }
    }
    // Every building sits on a worked yard, not on raw field noise.
    this.addYardPad(x, z, footprint, rng);
    return footprint;
  }

  private villageS() { return this.len * 0.16; }

  /** A designed cluster: a lane of buildings set back from the road. */
  private buildVillage(s0: number, seed: number, order: number[]) {
    const rng = new RNG(seed);
    const side: -1 | 1 = 1;
    const placed = this.claimed;
    const n = Math.min(order.length, Math.max(6, Math.round(this.cfg.buildings * 0.26)));
    for (let k = 0; k < n; k++) {
      const s = s0 + (k - n / 2) * rng.range(20, 30);
      const f = this.frames[this.frameAt(s)];
      const back = rng.range(26, 62) * (rng.bool(0.72) ? side : -side);
      const x = f.p.x + f.r.x * back, z = f.p.z + f.r.z * back;
      if (this.distToRoad2(x, z, 40) < 24 * 24) continue;
      let clash = false;
      for (const p of placed) if ((p.x - x) ** 2 + (p.z - z) ** 2 < (p.r + 12) ** 2) { clash = true; break; }
      if (clash) continue;
      // buildings face the lane, i.e. towards the road
      const yaw = Math.atan2(-f.r.x * Math.sign(back), -f.r.z * Math.sign(back)) + rng.range(-0.22, 0.22);
      const r = this.addBuilding(order[k], x, z, yaw, rng);
      placed.push({ x, z, r });
      // yard clutter: bales and a trough near farm buildings
      if (order[k] === 2 || order[k] === 1) {
        for (let b = 0; b < rng.int(2, 4); b++) {
          const bx = x + rng.range(-14, 14), bz = z + rng.range(-14, 14);
          if (this.distToRoad2(bx, bz, 36) < 20 * 20) continue;
          this.yawBasis(_m4, bx, this.terrainAt(bx, bz) + 0.66, bz, rng.range(0, TAU));
          this.inst.push('bale', _m4, _c1.setRGB(rng.range(0.72, 0.92), rng.range(0.66, 0.82), rng.range(0.36, 0.5)));
        }
        const tx = x + rng.range(-12, 12), tz = z + rng.range(-12, 12);
        this.yawBasis(_m4, tx, this.terrainAt(tx, tz), tz, rng.range(0, TAU));
        this.inst.push('trough', _m4, _c1.setRGB(0.8, 0.78, 0.75));
      }
    }
  }

  /**
   * Middle-distance scattering — mass and silhouette, not detail.
   *
   * Two things changed after pass 02, both aimed at "almost nothing built,
   * planted or placed on it":
   *
   *  - the slope gate was measured over a 6 m baseline against a heightfield
   *    whose high-frequency content puts most of the map above 0.26 there, so
   *    almost every candidate was rejected and the target count was never met.
   *    It now measures over the actual footprint (14 m), which is the scale a
   *    building is cut and filled at, and the gate runs in two rounds so the
   *    count is *reached* rather than aspired to.
   *  - anything past `shadowDistance` goes into the far batch: no shadow
   *    casting, own bounding sphere.
   */
  private buildOutlyingBuildings() {
    const rng = new RNG(0xbeef21);
    const want = this.cfg.buildings;
    const extent = Math.min(this.ctx.terrain.extent * 0.86, 1600);
    const spots = this.claimed;
    let placed = 0;

    const round = (maxSlope: number, minD: number, maxD: number, tries: number) => {
      for (let t = 0; t < tries && placed < want; t++) {
        const x = rng.range(-extent, extent), z = rng.range(-extent, extent);
        const d2 = this.distToRoad2(x, z, maxD + 40);
        if (d2 < minD * minD || d2 > maxD * maxD) continue;
        // Slope over a real footprint, not a 6 m needle: a 16 m barn straddles
        // the noise, it does not sit on one lobe of it.
        const h = this.terrainAt(x, z);
        const sl = Math.max(
          Math.abs(this.terrainAt(x + 7, z) - this.terrainAt(x - 7, z)),
          Math.abs(this.terrainAt(x, z + 7) - this.terrainAt(x, z - 7)),
        ) / 14;
        if (sl > maxSlope) continue;
        // and a curvature guard so nothing lands astride a knife ridge
        const bowl = (this.terrainAt(x + 7, z) + this.terrainAt(x - 7, z)
          + this.terrainAt(x, z + 7) + this.terrainAt(x, z - 7)) * 0.25 - h;
        if (Math.abs(bowl) > 3.2) continue;
        let clash = false;
        for (const p of spots) if ((p.x - x) ** 2 + (p.z - z) ** 2 < (p.r + 24) ** 2) { clash = true; break; }
        if (clash) continue;
        // weight archetypes: mostly farms/barns, a few big masses for the horizon
        const roll = rng.next();
        const kind = roll < 0.22 ? 2 : roll < 0.38 ? 0 : roll < 0.50 ? 3 : roll < 0.62 ? 1
          : roll < 0.72 ? 7 : roll < 0.85 ? 5 : roll < 0.94 ? 6 : 4;
        this.far = d2 > 340 * 340;
        const r = this.addBuilding(kind, x, z, rng.range(0, TAU), rng);
        this.far = false;
        spots.push({ x, z, r });
        placed++;
        if (rng.bool(0.4)) {
          for (let b = 0; b < rng.int(1, 3); b++) {
            const bx = x + rng.range(-20, 20), bz = z + rng.range(-20, 20);
            this.yawBasis(_m4, bx, this.terrainAt(bx, bz) + 0.66, bz, rng.range(0, TAU));
            this.inst.push('bale', _m4, _c1.setRGB(rng.range(0.7, 0.9), rng.range(0.64, 0.8), rng.range(0.34, 0.48)));
          }
        }
      }
    };

    // Round 1 puts the bulk where the camera actually is — near the corridor,
    // on the flattest ground. Rounds 2 and 3 relax until the count is met, so a
    // steep seed can never leave the middle distance empty again.
    round(0.20, 60, 480, want * 30);
    round(0.30, 55, 900, want * 30);
    round(0.44, 50, 1250, want * 40);
  }

  // ───────────────────────────────────────── technical section

  /** Tyre walls + cones at the twistiest sector. */
  private buildTechnicalSection() {
    const cps = this.ctx.road.checkpoints;
    const L = this.len;
    let bestS = L * 0.72, bestScore = -1;
    if (cps && cps.length > 1) {
      for (let k = 0; k < cps.length; k++) {
        const a = cps[k], b = cps[(k + 1) % cps.length];
        const span = ((b - a) + L) % L;
        let sum = 0;
        for (let s = 0; s < span; s += 8) sum += Math.abs(this.frames[this.frameAt(a + s)].k);
        const score = sum / Math.max(1, span / 8);
        if (score > bestScore) { bestScore = score; bestS = a + span * 0.5; }
      }
    }
    const rng = new RNG(0xc0ffee);

    // tyre stacks on the apex kerbs of the two tightest corners in this sector
    const near = this.corners
      .filter((c) => Math.abs(((c.s - bestS + L * 1.5) % L) - L * 0.5) < 220)
      .sort((a, b) => a.radius - b.radius)
      .slice(0, 3);
    // Tyre albedo is near-black (~0.045), so painted stacks need a large gain to
    // read as white/red rather than dark grey.
    const tyreCols = [
      new THREE.Color(1, 1, 1), new THREE.Color(1, 1, 1), new THREE.Color(1.4, 1.4, 1.4),
      new THREE.Color(10, 10, 9.5), new THREE.Color(12, 2.5, 2),
    ];
    for (const c of near) {
      const side = c.outside;
      const arc = (c.s1 - c.s0 + L) % L;
      const n = clamp(Math.round(arc / 2.2), 6, 26);
      for (let k = 0; k <= n; k++) {
        const s = c.s0 + (arc * k) / n;
        const fi = this.frameAt(s);
        const f = this.frames[fi];
        const m = 2.1 + (this.railMask[fi] ? 1.6 : 0);
        const lat = side * (f.hw + m);
        const px = f.p.x + f.r.x * lat, pz = f.p.z + f.r.z * lat;
        const gy = Math.max(this.terrainAt(px, pz), this.shoulderY(fi, m));
        this.yawBasis(_m4, px, gy, pz, rng.range(0, TAU));
        this.inst.push('tyreStack', _m4, rng.pick(tyreCols));
        // Collider: a stack of tyres is solid but soft — a 1.1 m chord across the
        // stack, laid along the road, and the lowest restitution in the world.
        this.pushBarrier(px - f.t.x * 0.55, pz - f.t.z * 0.55,
          px + f.t.x * 0.55, pz + f.t.z * 0.55, 0.95, 0.12);
      }
    }

    // cones: chicane markers, pit entry funnel, apex guards.
    //
    // ROAD COURSES ONLY. On a permanent circuit nothing sits loose beside the
    // racing line — apex work is done by kerbs and tyre walls, and the user
    // called both faults at once: "the cones in this curve seem to be
    // floating... and in an F1 circuit there shouldn't be cones so close to
    // the road". The float was real, not perceptual — probe98 measured 28 of
    // the Autodrome's 40 cones up to 0.99 m off the ground, because
    // `shoulderY` models the road-course shoulder and sits above the venue's
    // regraded run-off bench. Suppressing them on circuits fixes the design
    // error and the measurement in one move; road courses keep their cones
    // (gaps there measure ≤ 0.11 m).
    if (this.isCircuit) return;
    const coneCols = [new THREE.Color(1, 1, 1), new THREE.Color(1, 1, 1), new THREE.Color(0.9, 0.95, 1.0)];
    let placed = 0;
    const budget = this.cfg.cones;
    for (const c of near) {
      if (placed >= budget) break;
      const arc = (c.s1 - c.s0 + L) % L;
      const n = Math.min(budget - placed, clamp(Math.round(arc / 6), 3, 14));
      for (let k = 0; k < n; k++) {
        const s = c.s0 - 6 + (arc * k) / Math.max(1, n - 1);
        const fi = this.frameAt(s);
        const f = this.frames[fi];
        // inside of the corner, just off the kerb — where marshals actually put them
        const m = 0.75 + rng.range(0, 0.5);
        const lat = -c.outside * (f.hw + m);
        const px = f.p.x + f.r.x * lat, pz = f.p.z + f.r.z * lat;
        const gy = Math.max(this.terrainAt(px, pz), this.shoulderY(fi, m));
        const tip = rng.bool(0.12);
        _m4.makeRotationY(rng.range(0, TAU));
        if (tip) {
          // a couple knocked over — free storytelling, zero physics
          _m4b.makeRotationX(Math.PI / 2 * rng.range(0.75, 1.0));
          _m4.multiply(_m4b);
        }
        _m4.setPosition(px, gy + (tip ? 0.16 : 0), pz);
        this.inst.push('cone', _m4, rng.pick(coneCols));
        placed++;
      }
    }
    // a funnel of cones down the pit-wall approach
    const sStart = this.startS();
    for (let k = 0; k < Math.min(12, budget - placed); k++) {
      const s = sStart - 100 + k * 6;
      const fi = this.frameAt(s);
      const f = this.frames[fi];
      const lat = f.hw + 1.0;
      const px = f.p.x + f.r.x * lat, pz = f.p.z + f.r.z * lat;
      this.yawBasis(_m4, px, Math.max(this.terrainAt(px, pz), this.shoulderY(fi, 1.0)), pz, rng.range(0, TAU));
      this.inst.push('cone', _m4, coneCols[0]);
    }
  }

  // ───────────────────────────────────────── field boundaries

  /**
   * Dry-stone walls and post-and-wire fences following plausible field edges:
   * a random walk with gentle heading changes, terminated when it approaches the
   * circuit. Straight lines across a hillside look like a debug overlay.
   */
  private buildFieldBoundaries() {
    const rng = new RNG(0xfa11ed);
    const extent = Math.min(this.ctx.terrain.extent * 0.7, 1200);
    const wireGeoPts: number[] = [];
    const wallProfN = profileNormals(WALL_PROFILE);
    const wallProfA = profileArc(WALL_PROFILE);

    for (let n = 0; n < this.cfg.boundaries; n++) {
      const stone = rng.bool(0.55);
      let x = rng.range(-extent, extent), z = rng.range(-extent, extent);
      if (this.distToRoad2(x, z, 60) < 40 * 40) continue;
      let head = rng.range(0, TAU);
      const segLen = stone ? 5 : 3.2;
      const maxSeg = rng.int(20, 46);
      const pts: THREE.Vector3[] = [];
      for (let k = 0; k < maxSeg; k++) {
        const y = this.terrainAt(x, z);
        pts.push(new THREE.Vector3(x, y, z));
        head += rng.range(-0.16, 0.16);
        // occasional hard corner — field boundaries have them
        if (rng.bool(0.06)) head += rng.range(-1.4, 1.4);
        const nx = x + Math.sin(head) * segLen, nz = z + Math.cos(head) * segLen;
        if (this.distToRoad2(nx, nz, 44) < 26 * 26) break;
        if (Math.abs(nx) > extent * 1.15 || Math.abs(nz) > extent * 1.15) break;
        x = nx; z = nz;
      }
      if (pts.length < 5) continue;

      // A run wanders up to ~230 m from its seed, so the seed's distance is not
      // the run's distance: gate on the closest point it actually reaches, or a
      // wall that ends 30 m off the verge would lose its shadow.
      let minD2 = Infinity;
      for (const q of pts) {
        const d = this.distToRoad2(q.x, q.z, 420);
        if (d < minD2) minD2 = d;
      }
      this.far = minD2 > 340 * 340;
      const bStone = this.merger.get('stone');
      const bWood = this.merger.get('wood');

      if (stone) {
        // build frames from the polyline and sweep the wall section
        const local: Frame[] = [];
        for (let k = 0; k < pts.length; k++) {
          const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)];
          const t = _v1.set(b.x - a.x, 0, b.z - a.z).normalize().clone();
          const r = new THREE.Vector3(t.z, 0, -t.x);
          const u = new THREE.Vector3().crossVectors(t, r);
          // ragged top: vary the profile height by walking the wall
          local.push({ p: pts[k].clone(), t, r, u, hw: 0, k: 0, s: k * segLen });
        }
        const prof = WALL_PROFILE.slice();
        sweep(bStone, local, 0, local.length - 1, prof, wallProfN, wallProfA,
          0, -0.12, (i, out) => {
            const v = 0.86 + 0.2 * Math.sin(i * 2.1) * Math.cos(i * 0.7);
            return out.setRGB(0.60 * v, 0.585 * v, 0.55 * v);
          }, (i, j) => (WALL_PROFILE[j * 2 + 1] > 0.5 ? Math.sin(i * 3.1) * 0.035 : 0), true,
          undefined, (i) => local[i].p.y, 0.45, 0.34);
        // capstones every other frame — the silhouette detail that says dry-stone
        for (let k = 1; k < local.length - 1; k += 2) {
          const f = local[k];
          this.yawBasis(_m4, f.p.x, f.p.y + 0.86, f.p.z, Math.atan2(f.t.x, f.t.z) + rng.range(-0.3, 0.3));
          bStone.setMatrix(_m4);
          bStone.box(0, 0.06, 0, 0.4, 0.16, segLen * 0.9, _c1.setRGB(0.64, 0.62, 0.58));
        }
      } else {
        // post-and-wire
        for (let k = 0; k < pts.length; k++) {
          const p = pts[k];
          this.yawBasis(_m4, p.x, p.y, p.z, rng.range(0, TAU));
          this.inst.push('fencePost', _m4, _c1.setRGB(rng.range(0.7, 1.0), rng.range(0.65, 0.95), rng.range(0.6, 0.9)));
          if (k < pts.length - 1) {
            const q = pts[k + 1];
            for (const hy of [0.35, 0.68, 1.0]) {
              // sag between posts read via the midpoint
              wireGeoPts.push(p.x, p.y + hy, p.z, (p.x + q.x) / 2, (p.y + q.y) / 2 + hy - 0.05, (p.z + q.z) / 2);
              wireGeoPts.push((p.x + q.x) / 2, (p.y + q.y) / 2 + hy - 0.05, (p.z + q.z) / 2, q.x, q.y + hy, q.z);
            }
          }
        }
        // a couple of rails on the gate end
        const p = pts[0], q = pts[1];
        bWood.identity();
        bWood.cyl(p.x, p.y + 0.55, p.z, q.x, q.y + 0.55, q.z, 0.05, 0.05, 5, _c1.setRGB(0.5, 0.38, 0.26));
      }
      this.far = false;
    }
    this.far = false;

    if (wireGeoPts.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(wireGeoPts, 3));
      g.computeBoundingSphere();
      this.geos.push(g);
      // Fence wire is thinner than a phone line and much lower — it has no
      // business being visible past a field's width.
      const mat = wireMaterial(0x3c362c, 0.7, 45, 130, 'fence');
      this.mats.disposables.push(mat);
      const ls = new THREE.LineSegments(g, mat);
      ls.name = 'props.wires';
      ls.matrixAutoUpdate = false;
      this.object.add(ls);
    }
  }

  // ───────────────────────────────────────── continuous roadside boundary

  /**
   * Lateral offset at which a field boundary belongs beside frame `i`.
   *
   * Not a constant: a boundary is fenced along the *break of slope* where the
   * road's earthworks stop and the field starts, so this marches outward from
   * the back of the graded verge and takes the first place the ground stops
   * climbing or falling. On a cutting that lands on the crest, on an embankment
   * at the toe, on flat ground immediately behind the verge. Getting this from
   * the terrain rather than from a number is the whole reason the run reads as
   * something that was there before the road was.
   */
  private boundaryOffset(i: number, side: -1 | 1): number {
    const f = this.frames[i];
    const start = f.hw + this.vergeLat + 2.0;
    const STEP = 1.5;
    let prev = this.sideHeight(i, side, start);
    for (let d = start + STEP; d <= start + 27; d += STEP) {
      const y = this.sideHeight(i, side, d);
      if (Math.abs(y - prev) < STEP * 0.17) return d + 1.2;
      prev = y;
    }
    return start + 9;
  }

  /** Frames for an arbitrary ground polyline, for `sweep`. Boot-only. */
  private polyFrames(pts: THREE.Vector3[]): Frame[] {
    const out: Frame[] = [];
    let s = 0;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)];
      const t = new THREE.Vector3(b.x - a.x, 0, b.z - a.z);
      if (t.lengthSq() < 1e-9) t.set(0, 0, 1); else t.normalize();
      const r = new THREE.Vector3(t.z, 0, -t.x);
      const u = new THREE.Vector3().crossVectors(t, r);
      if (k > 0) s += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].z - pts[k - 1].z);
      out.push({ p: pts[k].clone(), t, r, u, hw: 0, k: 0, s });
    }
    return out;
  }

  /**
   * A flailed hedgerow. This does its own sweep rather than calling `sweep()`
   * because the one thing a hedge must not have is a dead-level top — the
   * height has to wander, and `sweep` can only warp laterally. The ends taper
   * to nothing so an open section is never visible.
   */
  private hedgeRun(pts: THREE.Vector3[], b: RawBuilder, rng: RNG) {
    const f = this.polyFrames(pts);
    const n = f.length;
    if (n < 3) return;
    const prof = HEDGE_PROFILE;
    const np = prof.length / 2;
    const norm = profileNormals(prof);
    const arc = profileArc(prof);
    b.group();
    const base = b.count;
    const col = new THREE.Color();
    const phase = rng.range(0, TAU);
    const sat = rng.range(0.88, 1.08);
    const autumn = rng.range(-0.02, 0.20);   // some runs have turned
    b.identity();
    for (let i = 0; i < n; i++) {
      const fr = f[i];
      const edge = Math.min(i, n - 1 - i);
      const taper = edge >= 2 ? 1 : 0.06 + edge * 0.44;
      const hs = (0.84 + 0.26 * Math.sin(fr.s * 0.052 + phase)
        + 0.09 * Math.sin(fr.s * 0.23 + phase * 2)) * taper;
      const ws = (0.88 + 0.20 * Math.sin(fr.s * 0.115 + 1.9)) * (0.4 + 0.6 * taper);
      b.grime(fr.p.y, 0.38, 0.30);
      const v = 0.90 + 0.15 * Math.sin(fr.s * 0.081 + phase * 0.5);
      col.setRGB((0.66 + autumn) * v * sat, (0.92 - autumn * 0.5) * v, (0.48 - autumn * 0.5) * v * sat);
      for (let j = 0; j < np; j++) {
        const dx = prof[j * 2] * ws + Math.sin(fr.s * 0.83 + j * 2.1) * 0.055;
        const dy = prof[j * 2 + 1] * hs - 0.14;
        b.vert(
          fr.p.x + fr.r.x * dx, fr.p.y + dy, fr.p.z + fr.r.z * dx,
          fr.r.x * norm[j * 2], norm[j * 2 + 1], fr.r.z * norm[j * 2],
          arc[j], fr.s, col,
        );
      }
    }
    for (let i = 0; i < n - 1; i++) {
      for (let j = 0; j < np; j++) {
        const jn = (j + 1) % np;
        b.quadIdx(base + i * np + j, base + i * np + jn,
          base + (i + 1) * np + jn, base + (i + 1) * np + j);
      }
    }
    b.grime(null);
  }

  /** A dry-stone field wall with capstones along a ground polyline. */
  private stoneWallRun(pts: THREE.Vector3[], b: RawBuilder, norm: number[], arc: number[]) {
    const f = this.polyFrames(pts);
    if (f.length < 3) return;
    sweep(b, f, 0, f.length - 1, WALL_PROFILE, norm, arc, 0, -0.14,
      (i, out) => {
        const v = 0.86 + 0.2 * Math.sin(i * 2.1) * Math.cos(i * 0.7);
        return out.setRGB(0.60 * v, 0.585 * v, 0.55 * v);
      },
      (i, j) => (WALL_PROFILE[j * 2 + 1] > 0.5 ? Math.sin(i * 3.1) * 0.035 : 0), true,
      undefined, (i) => f[i].p.y, 0.45, 0.34);
    for (let k = 1; k < f.length - 1; k += 2) {
      const fr = f[k];
      const seg = Math.max(1.5, (f[k + 1].s - f[k - 1].s) * 0.5);
      this.yawBasis(_m4, fr.p.x, fr.p.y + 0.84, fr.p.z, Math.atan2(fr.t.x, fr.t.z) + Math.sin(k * 1.7) * 0.28);
      b.setMatrix(_m4);
      b.box(0, 0.06, 0, 0.40, 0.16, seg * 0.92, _c1.setRGB(0.64, 0.62, 0.58));
    }
    b.identity();
  }

  /**
   * Post-and-wire stock fence. Posts are instanced (so they LOD out), wires go
   * into the chunk's own LineSegments so a fence 500 m away costs nothing.
   */
  private wireFenceRun(pts: THREE.Vector3[], rng: RNG, wire: number[], bWood: RawBuilder) {
    const POST = 3.6;
    const posts: THREE.Vector3[] = [];
    let carry = 0;
    for (let k = 0; k < pts.length - 1; k++) {
      const a = pts[k], b2 = pts[k + 1];
      const len = Math.hypot(b2.x - a.x, b2.z - a.z);
      if (len < 1e-3) continue;
      for (let d = carry; d < len; d += POST) {
        const t = d / len;
        const x = a.x + (b2.x - a.x) * t, z = a.z + (b2.z - a.z) * t;
        posts.push(new THREE.Vector3(x, this.terrainAt(x, z), z));
      }
      carry = (carry - len) % POST;
      if (carry < 0) carry += POST;
    }
    // Close the run on the last node, unless a post already landed on top of it.
    const tail = pts[pts.length - 1];
    if (!posts.length
      || Math.hypot(tail.x - posts[posts.length - 1].x, tail.z - posts[posts.length - 1].z) > 1.2) {
      posts.push(tail.clone());
    }
    if (posts.length < 3) return;
    const col = new THREE.Color();
    for (let k = 0; k < posts.length; k++) {
      const p = posts[k];
      const nx = posts[Math.min(posts.length - 1, k + 1)];
      const pv = posts[Math.max(0, k - 1)];
      const yaw = Math.atan2(nx.x - pv.x, nx.z - pv.z);
      this.yawBasis(_m4, p.x, p.y + 0.02, p.z, yaw + rng.range(-0.09, 0.09));
      col.setRGB(rng.range(0.72, 1.0), rng.range(0.66, 0.94), rng.range(0.58, 0.86));
      this.inst.push('fencePost', _m4, col);
      // straining post every ~10th, with a raking strut back into the field
      if (k > 0 && k % 10 === 0 && k < posts.length - 1) {
        bWood.identity();
        const rx = Math.cos(yaw), rz = -Math.sin(yaw);
        bWood.cyl(p.x, p.y + 1.05, p.z, p.x + rx * 1.05, p.y - 0.1, p.z + rz * 1.05,
          0.05, 0.05, 5, _c1.setRGB(0.50, 0.39, 0.28));
      }
      if (k === posts.length - 1) break;
      const q = posts[k + 1];
      const mx = (p.x + q.x) * 0.5, mz = (p.z + q.z) * 0.5, my = (p.y + q.y) * 0.5;
      for (const hy of [0.34, 0.66, 0.98]) {
        wire.push(p.x, p.y + hy, p.z, mx, my + hy - 0.045, mz);
        wire.push(mx, my + hy - 0.045, mz, q.x, q.y + hy, q.z);
      }
    }
  }

  /** A five-bar timber field gate between two posts. */
  private fieldGate(a: THREE.Vector3, b2: THREE.Vector3, bWood: RawBuilder) {
    const dx = b2.x - a.x, dz = b2.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 1.8 || len > 6.5) return;
    const yaw = Math.atan2(dx, dz);
    const cx = (a.x + b2.x) * 0.5, cz = (a.z + b2.z) * 0.5;
    const gy = Math.min(a.y, b2.y);
    this.yawBasis(_m4, cx, gy, cz, yaw);
    bWood.setMatrix(_m4);
    const timber = _c1.setRGB(0.56, 0.44, 0.31);
    const dark = _c2.setRGB(0.40, 0.31, 0.22);
    // two hanging posts
    for (const sgn of [-1, 1] as const) {
      bWood.box(0, 0.62, sgn * len * 0.5, 0.16, 2.5, 0.16, dark);
    }
    // five horizontal bars + a diagonal brace, hung just clear of the ground
    const gl = len - 0.34;
    for (let r = 0; r < 5; r++) {
      bWood.box(0, 0.30 + r * 0.29, 0, 0.055, 0.10, gl, timber);
    }
    bWood.box(0, 0.88, 0, 0.05, 1.30, 0.09, timber);
    _m4b.makeRotationX(Math.atan2(1.16, gl));
    _m4.multiply(_m4b);
    bWood.setMatrix(_m4);
    bWood.box(0, 0.88, 0, 0.05, 0.09, Math.hypot(gl, 1.16), timber);
    bWood.identity();
  }

  /**
   * ── the boundary layer ───────────────────────────────────────────────────
   *
   * "Shot 09 is a low verge camera at 0 km/h — the single best opportunity in
   * the set to sell world density — and behind the car there is literally
   * nothing." The cause is that `buildFieldBoundaries` scatters its runs at
   * random over a 2.4 km square and then *rejects every seed within 40 m of the
   * circuit*: at nine runs a lap the probability that any of them lands in a
   * given frame is effectively zero. So the corridor has never had a boundary.
   *
   * This is the layer that fixes it: post-and-wire, dry-stone wall and hedgerow
   * in authored 60–190 m runs, following the break of slope at the edge of the
   * road's own earthworks, around the entire lap, on both sides, with field
   * gates at the joins. It breaks for the start complex, for anything already
   * built, over bridges, and on the inside of a corner tighter than the offset.
   *
   * Cost is controlled by emitting it in ~300 m chunks: each chunk is its own
   * merged mesh with its own bounding sphere and LOD cutoff, so distant
   * boundary neither draws nor enters a shadow cascade. Resident cost is a few
   * chunks, not 19 km.
   */
  private buildRoadsideBoundary() {
    const N = this.frames.length;
    const L = this.len;
    if (N < 60 || L < 400) return;
    const rng = new RNG(0xb0d1e5);
    const sStart = this.startS();
    const NODE = 3;                                  // frames per node → 6 m
    const cnt = Math.floor(N / NODE);
    if (cnt < 20) return;
    // ~300 m of lap per LOD chunk, both sides in the same chunk. Chunk length is
    // a straight trade: shorter chunks cull tighter but cost more draw calls, and
    // the geometry is already merged per material inside each one.
    const CHUNK_NODES = Math.max(20, Math.round(300 / (NODE * FRAME_STEP)));
    const wallN = profileNormals(WALL_PROFILE);
    const wallA = profileArc(WALL_PROFILE);

    // Two sides × cnt nodes, resolved up front so the chunk loop can hold both.
    const px = new Float64Array(cnt * 2), py = new Float64Array(cnt * 2), pz = new Float64Array(cnt * 2);
    const good = new Uint8Array(cnt * 2);
    const off = new Float32Array(cnt);
    const sm = new Float32Array(cnt);

    for (let si = 0; si < 2; si++) {
      const side: -1 | 1 = si === 0 ? -1 : 1;
      const b0 = si * cnt;
      for (let c = 0; c < cnt; c++) off[c] = this.boundaryOffset(c * NODE, side);
      // Circular smoothing. An unfiltered offset jumps whole metres where the
      // batter slope crosses the threshold, and a fence that jinks 3 m every
      // 6 m reads as a bug rather than as a boundary.
      for (let c = 0; c < cnt; c++) {
        let v = 0, w = 0;
        for (let d = -5; d <= 5; d++) {
          const k = (c + d + cnt * 2) % cnt;
          const ww = 1 - Math.abs(d) / 6;
          v += off[k] * ww; w += ww;
        }
        sm[c] = v / w;
      }
      for (let c = 0; c < cnt; c++) {
        const f = this.frames[c * NODE];
        const d = sm[c];
        const x = f.p.x + f.r.x * side * d, z = f.p.z + f.r.z * side * d;
        const y = this.terrainAt(x, z);
        px[b0 + c] = x; py[b0 + c] = y; pz[b0 + c] = z;
        let ok = 1;
        // the start complex is walled, grandstanded and fenced already
        if (Math.abs(((f.s - sStart + L * 1.5) % L) - L * 0.5) < 130) ok = 0;
        // a bridge deck has no field beside it
        else if (Math.abs(y - f.p.y) > 14) ok = 0;
        // inside of a corner tighter than the offset → the offset curve folds
        else if (Math.sign(f.k) === side && d > 0.6 / Math.max(1e-4, Math.abs(f.k))) ok = 0;
        // stop at anything already built
        else if (this.clash(x, z, 3)) ok = 0;
        good[b0 + c] = ok;
      }
    }

    // ── walk the loop chunk by chunk, cutting valid stretches into runs ──────
    for (let c0 = 0; c0 < cnt; c0 += CHUNK_NODES) {
      const c1 = Math.min(cnt, c0 + CHUNK_NODES);
      const group = new THREE.Group();
      group.name = `props.boundary.${c0}`;
      group.matrixAutoUpdate = false;
      const wire: number[] = [];
      const bWood = this.chunkMerger.get('wood');
      let minX = Infinity, minZ = Infinity, minY = Infinity;
      let maxX = -Infinity, maxZ = -Infinity, maxY = -Infinity;
      let any = false;

      for (let si = 0; si < 2; si++) {
        const b0 = si * cnt;
        let c = c0;
        while (c < c1) {
          if (!good[b0 + c]) { c++; continue; }
          // run length: 60–190 m, i.e. 10–32 nodes
          const want = rng.int(10, 32);
          const pts: THREE.Vector3[] = [];
          // one node of overlap past the chunk edge welds the seam
          const hardEnd = Math.min(cnt, c1 + 1);
          let k = c;
          while (k < hardEnd && good[b0 + k] && pts.length <= want) {
            pts.push(new THREE.Vector3(px[b0 + k], py[b0 + k], pz[b0 + k]));
            k++;
          }
          const ended = k >= hardEnd || !good[b0 + k];
          c = ended ? k + 1 : k;
          if (pts.length < 4) continue;
          any = true;
          for (const p of pts) {
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.z < minZ) minZ = p.z;
            if (p.z > maxZ) maxZ = p.z;
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
          }
          const roll = rng.next();
          if (roll < 0.40) {
            this.wireFenceRun(pts, rng, wire, bWood);
          } else if (roll < 0.70) {
            this.hedgeRun(pts, this.chunkMerger.get('hedge'), rng);
          } else {
            this.stoneWallRun(pts, this.chunkMerger.get('stone'), wallN, wallA);
          }
          // A gate at roughly one join in three: the single cheapest cue that
          // the land beyond the fence is worked rather than decorative.
          if (ended && rng.bool(0.34) && k < cnt) {
            this.fieldGate(pts[pts.length - 1],
              _v4.set(px[b0 + k], py[b0 + k], pz[b0 + k]), bWood);
          }
        }
      }

      this.chunkMerger.build(group, this.geos, { forceCast: true, forceReceive: true, tag: 'bnd.' });
      if (any && wire.length) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(wire, 3));
        g.computeBoundingSphere();
        this.geos.push(g);
        if (!this.vergeWireMat) {
          this.vergeWireMat = wireMaterial(0x3c362c, 0.72, 70, 210, 'verge');
          this.mats.disposables.push(this.vergeWireMat);
        }
        const ls = new THREE.LineSegments(g, this.vergeWireMat);
        ls.name = 'props.boundaryWire';
        ls.matrixAutoUpdate = false;
        // the wire rides with its chunk so it culls together with the posts
        group.add(ls);
      }
      if (!any || group.children.length === 0) continue;
      this.object.add(group);
      const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
      const radius = 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) + 3;
      // 330 m: a 1.2 m fence post is a sub-pixel smear past that and a hedge is a
      // texture-less lump, so the chunk is pure cost beyond it.
      const cutoff = Math.min(this.cfg.midCutoff * 0.72, 330);
      // ── the pop, and what replaces it ─────────────────────────────────────
      // This entry is ~300 m of lap of hedgerow, dry-stone wall and post-and-wire
      // on BOTH sides. Measured, it covered 330–730 px of screen width when it
      // flipped, and it flipped in one frame. The cull distance is right and
      // stays; the chunk now dissolves over the last `drawBand` metres so that by
      // the time the group is hidden every fragment in it is already discarded.
      const d1 = cutoff * FADE_END;
      const fadeStart = d1 - drawBand(cutoff);
      const swap: { m: THREE.Mesh; plain: THREE.Material; fade: THREE.Material }[] = [];
      const casters: THREE.Mesh[] = [];
      // Shadow: a 1.2 m fence post and a flailed hedge cast nothing a cascade can
      // resolve past ~140 m (cascade 2's texel is 162 mm), and the chunk is
      // re-rasterised per cascade for as long as it casts.
      const shadowCutoff = 140;
      const sd1 = shadowCutoff * FADE_END;
      for (const child of group.children) {
        const m = child as THREE.Mesh;
        if (!m.isMesh) continue;               // the LineSegments wire fades in its own shader
        const plain = m.material as THREE.Material;
        swap.push({ m, plain, fade: this.mats.fade(plain, 'dither', fadeStart, d1) });
        if (shadowCutoff <= this.mats.shadowDistance) {
          m.customDepthMaterial = this.mats.fadeDepth(
            plain, 'dither', sd1 - shadowBand(shadowCutoff), sd1,
          );
        }
        casters.push(m);
      }
      this.lod.push({
        mesh: group, casters, cx, cy, cz, radius,
        cutoff,
        shadowCutoff, cast: true,
        swap, fadeStart, swapped: false,
      });
    }
  }

  // ───────────────────────────────────────── landmark clusters

  /** A rectangular dry-stone yard wall with a gateway on one side. */
  private addWalledYard(cx: number, cz: number, w: number, d: number, yaw: number, rng: RNG) {
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    const corner = (lx: number, lz: number) => new THREE.Vector3(
      cx + lx * cs + lz * sn, 0, cz - lx * sn + lz * cs,
    );
    const hw = w / 2, hd = d / 2;
    // Open the near side for a gateway: the run goes 3 → 0 → 1 → 2 → (gap).
    const loop = [corner(-hw, hd), corner(-hw, -hd), corner(hw, -hd), corner(hw, hd)];
    const pts: THREE.Vector3[] = [];
    const seg = 3.0;
    for (let e = 0; e < loop.length - 1; e++) {
      const a = loop[e], b = loop[e + 1];
      const len = a.distanceTo(b);
      const n = Math.max(2, Math.round(len / seg));
      for (let k = 0; k <= n; k++) {
        if (e > 0 && k === 0) continue;      // shared corner
        const t = k / n;
        const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
        pts.push(new THREE.Vector3(x, this.terrainAt(x, z), z));
      }
    }
    if (pts.length < 4) return;
    const local: Frame[] = [];
    let run = 0;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)];
      const t = new THREE.Vector3(b.x - a.x, 0, b.z - a.z).normalize();
      const r = new THREE.Vector3(t.z, 0, -t.x);
      const u = new THREE.Vector3().crossVectors(t, r);
      if (k > 0) run += pts[k].distanceTo(pts[k - 1]);
      local.push({ p: pts[k].clone(), t, r, u, hw: 0, k: 0, s: run });
    }
    const b = this.merger.get('stone');
    sweep(b, local, 0, local.length - 1, WALL_PROFILE, profileNormals(WALL_PROFILE),
      profileArc(WALL_PROFILE), 0, -0.15, (i, out) => {
        const v = 0.88 + 0.18 * Math.sin(i * 2.3) * Math.cos(i * 0.8);
        return out.setRGB(0.60 * v, 0.585 * v, 0.55 * v);
      }, (i, j) => (WALL_PROFILE[j * 2 + 1] > 0.5 ? Math.sin(i * 3.4) * 0.03 : 0), true,
      undefined, (i) => local[i].p.y, 0.45, 0.34);
    // gate piers either side of the opening
    for (const p of [loop[0], loop[3]]) {
      const gy = this.terrainAt(p.x, p.z);
      this.yawBasis(_m4, p.x, gy, p.z, yaw + rng.range(-0.1, 0.1));
      b.setMatrix(_m4);
      b.box(0, 0.72, 0, 0.62, 1.6, 0.62, _c1.setRGB(0.64, 0.62, 0.58));
      b.box(0, 1.56, 0, 0.78, 0.16, 0.78, _c2.setRGB(0.70, 0.68, 0.64));
    }
  }

  /**
   * Steel-legged water tower. A tank on stilts is the single most legible
   * rural silhouette there is at 400 m, which is exactly the distance the
   * critics said had nothing in it.
   */
  private addWaterTower(x: number, z: number, yaw: number) {
    const bm = this.merger.get('metal');
    const br = this.merger.get('rust');
    const gy = Math.min(
      this.terrainAt(x + 4, z + 4), this.terrainAt(x - 4, z - 4),
      this.terrainAt(x + 4, z - 4), this.terrainAt(x - 4, z + 4),
    );
    _m4.makeRotationY(yaw);
    _m4.setPosition(x, gy, z);
    const M = _m4.clone();
    bm.setMatrix(M);
    br.setMatrix(M);
    const steel = new THREE.Color(0.44, 0.46, 0.47);
    const H = 15.5, baseR = 4.4, topR = 2.6;
    const legs: { x: number; z: number }[] = [];
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * TAU + Math.PI / 4;
      legs.push({ x: Math.cos(a), z: Math.sin(a) });
    }
    const bays = 4;
    // concrete footings: the four legs land on ground that is never quite level,
    // so each gets a pad carried 0.9 m under grade
    const bc = this.merger.get('render');
    bc.setMatrix(M);
    for (const l of legs) {
      bc.box(l.x * baseR, -0.45, l.z * baseR, 1.1, 1.3, 1.1, _c1.setRGB(0.70, 0.69, 0.66));
    }
    for (let k = 0; k < 4; k++) {
      const l = legs[k], l2 = legs[(k + 1) % 4];
      for (let s = 0; s < bays; s++) {
        const t0 = s / bays, t1 = (s + 1) / bays;
        const r0 = lerp(baseR, topR, t0), r1 = lerp(baseR, topR, t1);
        const y0 = H * t0, y1 = H * t1;
        bm.cyl(l.x * r0, y0, l.z * r0, l.x * r1, y1, l.z * r1, 0.14, 0.13, 5, steel);
        bm.cyl(l.x * r0, y0, l.z * r0, l2.x * r0, y0, l2.z * r0, 0.055, 0.055, 4, steel);
        bm.cyl(l.x * r0, y0, l.z * r0, l2.x * r1, y1, l2.z * r1, 0.045, 0.045, 4, steel);
        bm.cyl(l2.x * r0, y0, l2.z * r0, l.x * r1, y1, l.z * r1, 0.045, 0.045, 4, steel);
      }
    }
    // tank: riveted steel drum with a conical cap and a hoop rail
    const tank = new THREE.Color(0.52, 0.44, 0.36);
    br.lathe([0.0, H, 3.05, H + 0.25, 3.15, H + 1.0, 3.15, H + 4.4, 2.9, H + 4.75,
      2.2, H + 5.5, 1.0, H + 6.1, 0.0, H + 6.35], 14, tank);
    for (let k = 1; k < 4; k++) {
      const yy = H + 0.9 + k * 0.9;
      br.cyl(0, yy - 0.05, 0, 0, yy + 0.05, 0, 3.2, 3.2, 14, _c2.copy(tank).multiplyScalar(0.86));
    }
    // access ladder + gallery
    bm.cyl(topR * 0.9, 0, topR * 0.9, topR * 0.9, H + 4.6, topR * 0.9, 0.04, 0.04, 4, steel);
    for (let k = 0; k < 14; k++) {
      const yy = H + 4.62;
      const a = (k / 14) * TAU;
      const a2 = ((k + 1) / 14) * TAU;
      bm.cyl(Math.cos(a) * 3.35, yy, Math.sin(a) * 3.35, Math.cos(a2) * 3.35, yy, Math.sin(a2) * 3.35,
        0.032, 0.032, 4, steel);
    }
  }

  /**
   * Hand-placed clusters at the far end of the biggest sightlines, so every
   * fast corner exit has something to aim at. Placement is derived, not random:
   * march down the tangent from a corner exit until the point is genuinely off
   * the corridor, then dress it.
   */
  private buildLandmarkClusters() {
    const want = this.cfg.clusters;
    if (want <= 0 || !this.corners.length) return;
    const rng = new RNG(0x5eed11);
    const L = this.len;

    // Biggest sightlines first: a long, open corner throws the eye furthest.
    const ranked = this.corners.slice().sort((a, b) => {
      const la = (a.s1 - a.s0 + L) % L, lb = (b.s1 - b.s0 + L) % L;
      return (lb * b.radius) - (la * a.radius);
    });

    let built = 0;
    for (let ci = 0; ci < ranked.length && built < want; ci++) {
      const c = ranked[ci];
      // The *apex* tangent, not the exit tangent: the tangent line at the apex
      // leaves the arc quadratically (d²/2R), so it is both the direction the
      // driver is actually looking on corner entry and the only ray that
      // reliably escapes the corridor.
      const f = this.frames[this.frameAt(c.s)];
      let px = 0, pz = 0, ok = false;
      for (let d = 190; d <= 600; d += 20) {
        const x = f.p.x + f.t.x * d + f.r.x * c.outside * d * 0.06;
        const z = f.p.z + f.t.z * d + f.r.z * c.outside * d * 0.06;
        if (Math.abs(x) > this.ctx.terrain.extent * 0.86) break;
        if (Math.abs(z) > this.ctx.terrain.extent * 0.86) break;
        if (this.distToRoad2(x, z, 200) < 120 * 120) continue;
        const sl = Math.max(
          Math.abs(this.terrainAt(x + 9, z) - this.terrainAt(x - 9, z)),
          Math.abs(this.terrainAt(x, z + 9) - this.terrainAt(x, z - 9)),
        ) / 18;
        if (sl > 0.26) continue;
        if (this.clash(x, z, 52)) continue;
        px = x; pz = z; ok = true;
        break;
      }
      if (!ok) continue;

      // face the cluster back at the road so its frontage reads from the car
      const yaw = Math.atan2(f.p.x - px, f.p.z - pz);
      // Clusters land 190–600 m down a sightline. The far half of that range is
      // past every tier's `shadowDistance`, so those go in the far batch rather
      // than into a cascade that cannot reach them. (Re-probed with a usable
      // cap: the search above capped at 200 m and cannot tell 250 from 600.)
      this.far = this.distToRoad2(px, pz, 420) > 340 * 340;
      this.dressCluster(built, px, pz, yaw, rng);
      this.far = false;
      this.claimed.push({ x: px, z: pz, r: 52 });
      built++;
    }

    // Fallback: the sightline search can come up empty on a tight, hemmed-in
    // circuit, and a world with no landmarks at all is the defect we are here to
    // fix — so fill the remainder with the best flat ground we can find.
    const extent = Math.min(this.ctx.terrain.extent * 0.78, 1300);
    for (let tries = 0; tries < 900 && built < want; tries++) {
      const x = rng.range(-extent, extent), z = rng.range(-extent, extent);
      const d2 = this.distToRoad2(x, z, 700);
      if (d2 < 130 * 130 || d2 > 660 * 660) continue;
      const sl = Math.max(
        Math.abs(this.terrainAt(x + 9, z) - this.terrainAt(x - 9, z)),
        Math.abs(this.terrainAt(x, z + 9) - this.terrainAt(x, z - 9)),
      ) / 18;
      if (sl > 0.30) continue;
      if (this.clash(x, z, 52)) continue;
      // face the nearest bit of circuit
      let bi = 0, bd = Infinity;
      for (let i = 0; i < this.frames.length; i += 4) {
        const p = this.frames[i].p;
        const dd = (p.x - x) ** 2 + (p.z - z) ** 2;
        if (dd < bd) { bd = dd; bi = i; }
      }
      const q = this.frames[bi].p;
      this.far = d2 > 340 * 340;
      this.dressCluster(built, x, z, Math.atan2(q.x - x, q.z - z), rng);
      this.far = false;
      this.claimed.push({ x, z, r: 52 });
      built++;
    }
  }

  private clash(x: number, z: number, r: number) {
    for (const p of this.claimed) {
      if ((p.x - x) ** 2 + (p.z - z) ** 2 < (p.r + r) ** 2) return true;
    }
    return false;
  }

  /** The five cluster recipes, rotated by index so no two look alike. */
  private dressCluster(idx: number, x: number, z: number, yaw: number, rng: RNG) {
    const cs = Math.cos(yaw), sn = Math.sin(yaw);
    // local (right, forward) → world, forward = towards the road
    const at = (lx: number, lz: number, out: THREE.Vector2) => {
      out.set(x + lx * cs + lz * sn, z - lx * sn + lz * cs);
      return out;
    };
    const p = new THREE.Vector2();
    const bale = (lx: number, lz: number) => {
      at(lx, lz, p);
      this.yawBasis(_m4, p.x, this.terrainAt(p.x, p.y) + 0.66, p.y, rng.range(0, TAU));
      this.inst.push('bale', _m4, _c1.setRGB(rng.range(0.72, 0.92), rng.range(0.66, 0.82), rng.range(0.36, 0.5)));
    };

    switch (idx % 5) {
      case 0: { // working farm: barn, silo pair, walled yard, bales
        at(-9, 4, p); this.addBuilding(2, p.x, p.y, yaw, rng);
        at(22, -2, p); this.addBuilding(6, p.x, p.y, yaw + 0.3, rng);
        at(0, -26, p); this.addWalledYard(p.x, p.y, 34, 22, yaw, rng);
        at(-28, -4, p); this.addBuilding(3, p.x, p.y, yaw - 0.5, rng);
        for (let k = 0; k < 6; k++) bale(-8 + k * 3.4, -24 + (k & 1) * 3);
        at(-16, 14, p);
        this.yawBasis(_m4, p.x, this.terrainAt(p.x, p.y), p.y, yaw);
        this.inst.push('trough', _m4, _c1.setRGB(0.8, 0.78, 0.75));
        break;
      }
      case 1: { // water tower over a yard — the vertical marker
        this.addWaterTower(x, z, yaw + 0.4);
        at(-19, -8, p); this.addBuilding(3, p.x, p.y, yaw + 0.2, rng);
        at(20, 12, p); this.addBuilding(2, p.x, p.y, yaw - 0.3, rng);
        at(-2, -26, p); this.addWalledYard(p.x, p.y, 26, 20, yaw + 0.15, rng);
        break;
      }
      case 2: { // farmstead: L-plan house, walls, outbuildings
        at(0, 6, p); this.addBuilding(1, p.x, p.y, yaw, rng);
        at(-25, -6, p); this.addBuilding(3, p.x, p.y, yaw + 0.9, rng);
        at(25, -6, p); this.addBuilding(3, p.x, p.y, yaw - 0.8, rng);
        at(0, -26, p); this.addWalledYard(p.x, p.y, 38, 22, yaw, rng);
        for (let k = 0; k < 4; k++) bale(-13 + k * 4.0, -20);
        break;
      }
      case 3: { // grain store + silos: a big horizon mass
        at(0, 2, p); this.addBuilding(5, p.x, p.y, yaw, rng);
        at(31, -12, p); this.addBuilding(6, p.x, p.y, yaw + 0.1, rng);
        at(-31, -16, p); this.addBuilding(2, p.x, p.y, yaw + 0.4, rng);
        break;
      }
      default: { // hamlet: chapel tower and a terrace row
        at(-6, 5, p); this.addBuilding(4, p.x, p.y, yaw, rng);
        at(25, -4, p); this.addBuilding(7, p.x, p.y, yaw + 0.25, rng);
        at(-24, -14, p); this.addBuilding(0, p.x, p.y, yaw - 0.4, rng);
        at(2, -30, p); this.addWalledYard(p.x, p.y, 30, 18, yaw, rng);
        break;
      }
    }
  }

  // ───────────────────────────────────────── landmarks

  private buildLandmarks() {
    // Highest ground *far* from the circuit gets the landmarks: they exist to
    // give the horizon a readable silhouette and the player a bearing.
    //
    // The old minimum was 160 m, which is roadside distance, not horizon
    // distance. A 36 m rotor at 160 m subtends ~13° and a 38 m lattice mast
    // ~14°, so in the cockpit shot the turbine blade drew a hard pale bar
    // clean across the windscreen and read as a prop dropped next to the
    // racing line rather than a landmark on a ridge. The review's own test for
    // this kit is "does it read as a shape against the sky at 1–2 km", so hold
    // both out past 520 m and only relax if a hemmed-in seed leaves nowhere.
    const rng = new RNG(0x1a2b3c);
    // Reach the outer ring, not just the circuit's own box: on a lap that fills
    // the playfield the only ground more than 500 m from tarmac is out here.
    const extent = Math.min(this.ctx.terrain.extent * 0.93, 1850);
    let bx = 0, bz = 0, by = -1e9;
    let sx = 0, sz = 0, sy = -1e9;
    const search = (minD: number) => {
      by = -1e9; sy = -1e9;
      for (let k = 0; k < 1400; k++) {
        const x = rng.range(-extent, extent), z = rng.range(-extent, extent);
        if (this.distToRoad2(x, z, minD + 40) < minD * minD) continue;
        if (this.clash(x, z, 60)) continue;
        const h = this.terrainAt(x, z);
        if (h > by) { sx = bx; sz = bz; sy = by; bx = x; bz = z; by = h; }
        else if (h > sy && (x - bx) ** 2 + (z - bz) ** 2 > 300 * 300) { sx = x; sz = z; sy = h; }
      }
    };
    // Ladder rather than a single threshold: losing both landmarks entirely is
    // a worse defect than placing one a little closer than ideal.
    search(520);
    if (by < -1e8) search(380);
    if (by < -1e8) search(260);
    // Nothing usable. Previously this fell through and planted the mast at
    // y = −1e9, dragging the 'metal' batch's bounding sphere to astronomical
    // size and killing frustum culling for every other metal prop in the world.
    if (by < -1e8) return;

    // Both now sit outside `shadowDistance` (140–420 m by tier), so they go in
    // the far batch. A horizon triangle cannot darken a pixel of any cascade,
    // but while they were in the near batch — one map-spanning merged mesh with
    // an uncullable bounding sphere — a 38 m lattice was re-rasterised into
    // every cascade, every frame.
    this.far = this.distToRoad2(bx, bz, 420) > 340 * 340;
    this.buildMast(bx, by, bz);
    this.far = false;
    this.claimed.push({ x: bx, z: bz, r: 55 });
    if (sy > -1e8) {
      this.far = this.distToRoad2(sx, sz, 420) > 340 * 340;
      this.buildWindmill(sx, sy, sz);
      this.far = false;
      this.claimed.push({ x: sx, z: sz, r: 55 });
    }
  }

  /** Lattice telecoms mast — a tapered three-legged tower with guy anchors. */
  private buildMast(x: number, y: number, z: number) {
    const b = this.merger.get('metal');
    const H = 38, baseR = 3.2, topR = 0.9;
    // A 6.4 m tripod on a hilltop: the caller's single centre probe can leave a
    // leg 0.5 m in the air on a ridge. Sit it on the lowest of the footprint.
    const g = this.footprintGround(x, z, baseR, baseR, 0.4, 3, 3);
    y = Math.min(y, g.min) - 0.15;
    _m4.makeRotationY(0.4);
    _m4.setPosition(x, y, z);
    b.setMatrix(_m4);
    const steel = _c1.setRGB(0.52, 0.54, 0.55).clone();
    const legs: { x: number; z: number }[] = [];
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * TAU;
      legs.push({ x: Math.cos(a), z: Math.sin(a) });
    }
    const bays = 13;
    for (let k = 0; k < 3; k++) {
      const l = legs[k], l2 = legs[(k + 1) % 3];
      for (let s = 0; s < bays; s++) {
        const t0 = s / bays, t1 = (s + 1) / bays;
        const r0 = lerp(baseR, topR, t0), r1 = lerp(baseR, topR, t1);
        const y0 = H * t0, y1 = H * t1;
        // leg
        b.cyl(l.x * r0, y0, l.z * r0, l.x * r1, y1, l.z * r1, 0.09, 0.085, 4, steel);
        // horizontal + diagonal bracing
        b.cyl(l.x * r0, y0, l.z * r0, l2.x * r0, y0, l2.z * r0, 0.045, 0.045, 4, steel);
        b.cyl(l.x * r0, y0, l.z * r0, l2.x * r1, y1, l2.z * r1, 0.038, 0.038, 4, steel);
      }
    }
    // dishes + antennas near the top
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * TAU + 0.5;
      const r = topR + 0.7;
      const yy = H * (0.72 + k * 0.08);
      b.cyl(Math.cos(a) * topR, yy, Math.sin(a) * topR, Math.cos(a) * r, yy, Math.sin(a) * r,
        0.05, 0.05, 4, steel);
      b.lathe([1.05, 0, 0.95, 0.18, 0.5, 0.42, 0, 0.5], 10, _c2.setRGB(0.86, 0.86, 0.84),
        Math.cos(a) * (r + 0.2), yy - 0.5, Math.sin(a) * (r + 0.2));
      b.box(Math.cos(a) * r, yy + 1.6, Math.sin(a) * r, 0.18, 1.5, 0.1, _c2.setRGB(0.9, 0.9, 0.88));
    }
    // aircraft warning light — reads at night, costs one quad
    const be = this.merger.get('emissive');
    be.setMatrix(_m4);
    be.lathe([0.0, 0.0, 0.16, 0.06, 0.13, 0.2, 0.0, 0.24], 8, _c1.setRGB(1.0, 0.16, 0.1), 0, H + 0.2, 0);
  }

  /**
   * Three-bladed rotor about local +Z, hub at the origin.
   *
   * Each blade segment is an oriented box, so winding and normals are exact.
   * Chord and thickness taper outboard and the section twists towards feather
   * at the tip — that taper+twist is what makes a turbine read as an aerofoil
   * rather than three planks. Living in the XY plane about the origin is what
   * lets the far-field farm spin it with a 2×2 rotation in the vertex shader.
   */
  private rotorGeometry(
    hubR: number, bl: number, segs: number, uvScale: number, white: THREE.Color,
  ): THREE.BufferGeometry {
    const rb = new RawBuilder(uvScale);
    rb.identity();
    rb.lathe([0.0, 0.0, hubR, hubR * 0.28, hubR * 0.8, hubR, 0.0, hubR * 1.22], 10, white);
    const chordDir = new THREE.Vector3();
    const thickDir = new THREE.Vector3();
    const radDir = new THREE.Vector3();
    const perp = new THREE.Vector3();
    const outOf = new THREE.Vector3(0, 0, 1);
    const bladeCol = _c1.setRGB(white.r * 1.02, white.g * 1.02, white.b * 1.02).clone();
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * TAU;
      radDir.set(Math.cos(a), Math.sin(a), 0);
      perp.set(-Math.sin(a), Math.cos(a), 0); // perp × outOf === radDir
      for (let s = 0; s < segs; s++) {
        const t0 = s / segs, t1 = (s + 1) / segs, tm = (t0 + t1) / 2;
        const rm = hubR + bl * tm;
        const segLen = (bl / segs) * 1.02;
        const cw = lerp(bl * 0.074, bl * 0.020, tm * tm * 0.6 + tm * 0.4);
        const th = lerp(bl * 0.0176, bl * 0.0029, tm);
        const tw = lerp(0.44, 0.03, tm);
        const cs = Math.cos(tw), sn = Math.sin(tw);
        chordDir.copy(perp).multiplyScalar(cs).addScaledVector(outOf, sn);
        thickDir.copy(perp).multiplyScalar(-sn).addScaledVector(outOf, cs);
        _m4.makeBasis(chordDir, thickDir, radDir);
        _m4.setPosition(radDir.x * rm, radDir.y * rm, 0);
        rb.setMatrix(_m4);
        // leading edge sits forward of the pitch axis
        rb.box(cw * 0.15, 0, 0, cw, th, segLen, bladeCol);
      }
    }
    rb.identity();
    return rb.geometry('props.rotor');
  }

  /** Three-bladed turbine; the rotor is a child object spun in update(). */
  private buildWindmill(x: number, y: number, z: number) {
    const bm = this.merger.get('metal');
    const H = 30, hubR = 0.9;
    _m4.makeRotationY(1.1);
    _m4.setPosition(x, y, z);
    bm.setMatrix(_m4);
    const white = _c1.setRGB(0.90, 0.90, 0.88).clone();
    bm.cyl(0, -0.8, 0, 0, 0.9, 0, 2.6, 2.2, 12, _c2.setRGB(0.74, 0.73, 0.70), false, true);
    bm.cyl(0, 0.8, 0, 0, H, 0, 1.55, 0.95, 12, white, false, false);
    // nacelle
    bm.setMatrix(_m4);
    _m4b.makeRotationX(Math.PI / 2);
    _m4b.premultiply(_m4);
    _m4b.setPosition(x, y + H + 0.4, z);
    bm.setMatrix(_m4b);
    bm.lathe([0.0, -2.6, 1.0, -2.2, 1.15, 1.2, 0.9, 2.0, 0.0, 2.2], 12, white);

    // rotor: separate Object3D so update() is a single quaternion write
    const e = this.mats.entry('metal');
    const geo = this.rotorGeometry(hubR, 17, 6, e.uvScale, white);
    this.geos.push(geo);
    const rotor = new THREE.Mesh(geo, e.mat);
    rotor.castShadow = false;
    rotor.name = 'props.rotor';
    // rotor plane faces −Z of the hub; place it in front of the nacelle
    const holder = new THREE.Object3D();
    holder.position.set(x, y + H + 0.4, z);
    holder.rotation.y = 1.1;
    const inner = new THREE.Object3D();
    inner.position.set(0, 0, -2.7);
    inner.add(rotor);
    holder.add(inner);
    this.object.add(holder);
    this.rotor = inner;
  }

  // ───────────────────────────────────────── far-field horizon

  /**
   * The horizon set.
   *
   * Nothing in the world previously reached past ~900 m from the circuit, and
   * the review's single most damning line — "in the wide dawn vista, the shot
   * whose entire job is to sell the world, the horizon is empty edge to edge" —
   * is a direct consequence: every placer was scoped to the corridor, so the
   * far ridges had literally nothing on them.
   *
   * This pass finds prominent ground between 520 m and ~1.9 km, ranks it by
   * prominence over a 165 m neighbourhood (a ridge, not a bump), and hangs one
   * authored set-piece on each. Everything it emits goes into the far batch:
   * one bounding sphere, no shadow casting, since `shadowDistance` tops out at
   * 420 m and a horizon triangle cannot contribute to a cascade.
   *
   * Sizing is chosen to survive the 1–2 km silhouette test the review asked
   * for: a 52 m hub with 26 m blades subtends ~3° at 1.5 km, a 38 m lattice
   * mast ~1.5°, a grain store ~0.5°. Anything smaller is not placed out here.
   */
  private buildFarSilhouettes() {
    const want = this.cfg.farSites;
    if (want <= 0) return;
    const rng = new RNG(0x0f4a12);
    const ext = this.ctx.terrain.extent;
    const reach = Math.min(ext * 0.93, 1900);
    const MIN_D = 520;

    interface Site { x: number; z: number; y: number; prom: number }
    const sites: Site[] = [];
    const step = 80;
    for (let z = -reach; z <= reach; z += step) {
      for (let x = -reach; x <= reach; x += step) {
        if (x * x + z * z > reach * reach) continue;
        if (this.distToRoad2(x, z, MIN_D + 60) < MIN_D * MIN_D) continue;
        const h = this.terrainAt(x, z);
        let sum = 0;
        for (let k = 0; k < 8; k++) {
          const a = (k / 8) * TAU;
          sum += this.terrainAt(x + Math.cos(a) * 165, z + Math.sin(a) * 165);
        }
        const prom = h - sum / 8;
        if (prom < 2.5) continue;
        const sl = Math.max(
          Math.abs(this.terrainAt(x + 10, z) - this.terrainAt(x - 10, z)),
          Math.abs(this.terrainAt(x, z + 10) - this.terrainAt(x, z - 10)),
        ) / 20;
        if (sl > 0.34) continue;
        sites.push({ x, z, y: h, prom });
      }
    }
    sites.sort((a, b) => b.prom - a.prom);

    const chosen: Site[] = [];
    const take = (list: Site[], sep: number) => {
      for (const s of list) {
        if (chosen.length >= want) return;
        let ok = true;
        for (const c of chosen) if ((c.x - s.x) ** 2 + (c.z - s.z) ** 2 < sep * sep) { ok = false; break; }
        if (!ok || this.clash(s.x, s.z, 95)) continue;
        chosen.push(s);
        this.claimed.push({ x: s.x, z: s.z, r: 95 });
      }
    };
    take(sites, 320);
    // Fallback: an empty horizon is the exact defect this pass exists to fix, so
    // if the prominence test found nothing usable, take open ground instead.
    if (chosen.length < want) {
      const flat: Site[] = [];
      const fr = new RNG(0x77aa31);
      for (let t = 0; t < 2500 && flat.length < want * 6; t++) {
        const x = fr.range(-reach, reach), z = fr.range(-reach, reach);
        if (x * x + z * z > reach * reach) continue;
        if (this.distToRoad2(x, z, MIN_D + 60) < MIN_D * MIN_D) continue;
        const sl = Math.max(
          Math.abs(this.terrainAt(x + 10, z) - this.terrainAt(x - 10, z)),
          Math.abs(this.terrainAt(x, z + 10) - this.terrainAt(x, z - 10)),
        ) / 20;
        if (sl > 0.42) continue;
        flat.push({ x, z, y: this.terrainAt(x, z), prom: 0 });
      }
      take(flat, 300);
    }
    if (!chosen.length) return;

    this.far = true;
    for (let i = 0; i < chosen.length; i++) {
      const s = chosen[i];
      // face the set-piece roughly back at the middle of the world, which is
      // where the circuit is, so its frontage is the side the player sees
      const yaw = Math.atan2(-s.x, -s.z) + rng.range(-0.3, 0.3);
      switch (i) {
        case 0: if (!this.addWindFarm(s.x, s.z, rng)) this.addFarRange(s.x, s.z, yaw, rng, 3); break;
        case 1: this.addQuarry(s.x, s.z, yaw, rng); break;
        case 2: this.buildMast(s.x, this.terrainAt(s.x, s.z), s.z); break;
        case 3: this.addHilltopHamlet(s.x, s.z, yaw, rng); break;
        case 4: this.addWaterTower(s.x, s.z, yaw); break;
        case 5: this.addHilltopHamlet(s.x, s.z, yaw, rng); break;
        default: {
          // big rural masses: grain stores, barn ranges and silo groups only —
          // a cottage is invisible at this range and just costs triangles
          const roll = rng.next();
          if (roll < 0.42) {
            this.addFarRange(s.x, s.z, yaw, rng, rng.int(2, 3));
          } else if (roll < 0.72) {
            this.addBuilding(5, s.x, s.z, yaw, rng);
            this.addBuilding(6, s.x + Math.cos(yaw) * 34, s.z - Math.sin(yaw) * 34, yaw, rng);
          } else {
            this.addBuilding(6, s.x, s.z, yaw, rng);
            this.addFarRange(s.x - Math.cos(yaw) * 40, s.z + Math.sin(yaw) * 40, yaw, rng, 2);
          }
          break;
        }
      }
    }
    this.far = false;
  }

  /** A lean gabled mass — no punched openings, for horizon work only. */
  private addFarMass(
    x: number, z: number, yaw: number, w: number, d: number, h: number,
    wallKey: MatKey, wallCol: THREE.Color, roofCol: THREE.Color, rise: number,
  ) {
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    const hx = w / 2, hz = d / 2;
    let lo = Infinity;
    for (const [px, pz] of [[hx, hz], [-hx, hz], [hx, -hz], [-hx, -hz]] as const) {
      lo = Math.min(lo, this.terrainAt(x + px * c + pz * sn, z - px * sn + pz * c));
    }
    _m4.makeRotationY(yaw);
    _m4.setPosition(x, lo, z);
    const M = _m4.clone();
    const bw = this.merger.get(wallKey);
    bw.setMatrix(M);
    bw.grime(lo, 1.0, 0.30);
    bw.box(0, (h + 1.2) / 2 - 1.2, 0, w, h + 1.2, d, wallCol);
    bw.grime(null);
    this.addGableRoof(M, w, d, h, rise, 0.4, 'roof', roofCol, wallKey, wallCol);

    // ── why a horizon mass still needs openings ──────────────────────────────
    // "A cluster of six untextured grey/white box buildings with no windows,
    // doors, gutters or ground contact detail." Punched reveals are pointless at
    // 400 m — but the VALUE RHYTHM they create is not. A row of dark rectangles,
    // a dark plinth line and one big doorway are what separate a building from a
    // grey box at any distance, and they cost six quads.
    const bg = this.merger.get('glass');
    bg.setMatrix(M);
    const pane = _c1.setRGB(0.9, 0.95, 1.0);
    const zf = d / 2 + 0.015;
    const rows = h > 9 ? 2 : 1;
    const bays = clamp(Math.round(w / 4.2), 2, 7);
    for (let r = 0; r < rows; r++) {
      const cy = h * (rows === 1 ? 0.62 : 0.42 + r * 0.34);
      const hh = Math.min(1.15, h * 0.13);
      for (let k = 0; k < bays; k++) {
        const cx = -w / 2 + (w * (k + 1)) / (bays + 1);
        const hw2 = Math.min(1.0, (w / (bays + 1)) * 0.34);
        for (const sg of [1, -1] as const) {
          bg.face(
            cx - hw2 * sg, cy - hh, sg * zf, cx + hw2 * sg, cy - hh, sg * zf,
            cx + hw2 * sg, cy + hh, sg * zf, cx - hw2 * sg, cy + hh, sg * zf,
            0, 0, 1, 1, pane,
          );
        }
      }
    }
    // a big sliding barn door on the frontage, and a dark plinth course
    const dw = Math.min(w * 0.26, 4.4), dh = Math.min(h * 0.46, 4.6);
    bg.face(-dw / 2, 0.02, zf, dw / 2, 0.02, zf, dw / 2, dh, zf, -dw / 2, dh, zf,
      0, 0, 1, 1, _c2.setRGB(0.30, 0.30, 0.32));
    const bp = this.merger.get('render');
    bp.setMatrix(M);
    bp.grime(lo, 0.5, 0.5);
    bp.box(0, -0.22, 0, w + 0.30, 0.62, d + 0.30, _c3.setRGB(0.32, 0.31, 0.29));
    bp.grime(null);
  }

  /** A range of two or three parallel farm sheds — cheap horizon mass. */
  private addFarRange(x: number, z: number, yaw: number, rng: RNG, n: number) {
    const roofCols = [
      new THREE.Color(0.26, 0.26, 0.27), new THREE.Color(0.30, 0.14, 0.11),
      new THREE.Color(0.34, 0.30, 0.27),
    ];
    const wallCols = [
      new THREE.Color(0.84, 0.81, 0.74), new THREE.Color(0.56, 0.42, 0.34),
      new THREE.Color(0.48, 0.46, 0.43),
    ];
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    for (let k = 0; k < n; k++) {
      const off = (k - (n - 1) / 2) * rng.range(21, 27);
      const px = x + off * sn, pz = z + off * c;
      const w = rng.range(22, 34), d = rng.range(11, 15), h = rng.range(7.5, 10.5);
      this.addFarMass(px, pz, yaw + rng.range(-0.08, 0.08), w, d, h,
        rng.bool(0.5) ? 'render' : 'rust', rng.pick(wallCols), rng.pick(roofCols), d * rng.range(0.16, 0.3));
    }
  }

  /** Six to nine roofs and a chapel tower on a ridge — a village skyline. */
  private addHilltopHamlet(x: number, z: number, yaw: number, rng: RNG) {
    const n = rng.int(6, 9);
    const roofCols = [
      new THREE.Color(0.30, 0.13, 0.10), new THREE.Color(0.24, 0.24, 0.26),
      new THREE.Color(0.36, 0.20, 0.13),
    ];
    const wallCols = [
      new THREE.Color(0.88, 0.85, 0.79), new THREE.Color(0.62, 0.40, 0.33),
      new THREE.Color(0.64, 0.61, 0.56),
    ];
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    // a lane running across the ridge, houses either side of it
    for (let k = 0; k < n; k++) {
      const along = (k - (n - 1) / 2) * rng.range(15, 20);
      const across = (k & 1 ? 1 : -1) * rng.range(9, 15);
      const px = x + along * sn + across * c;
      const pz = z + along * c - across * sn;
      const w = rng.range(8, 13), d = rng.range(6.5, 9), h = rng.range(5.4, 7.2);
      this.addFarMass(px, pz, yaw + (k & 1 ? Math.PI : 0) + rng.range(-0.14, 0.14),
        w, d, h, rng.bool(0.45) ? 'render' : 'stone',
        rng.pick(wallCols), rng.pick(roofCols), d * rng.range(0.36, 0.46));
    }
    // the tower is the whole point: a vertical accent on the skyline
    this.addBuilding(4, x + 8 * c, z - 8 * sn, yaw, rng);
  }

  /**
   * A working quarry: two spoil cones, a crusher house, a bank of hoppers on
   * legs and the conveyor between them. Industrial plant reads as *purpose* at
   * distance in a way another barn never will, and the conveyor gives the
   * silhouette a long diagonal, which is the one line the rest of the horizon
   * kit does not have.
   */
  private addQuarry(x: number, z: number, yaw: number, rng: RNG) {
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    const at = (lx: number, lz: number, out: THREE.Vector2) => {
      out.set(x + lx * c + lz * sn, z - lx * sn + lz * c);
      return out;
    };
    const p = new THREE.Vector2();
    const bs = this.merger.get('render');
    const bg = this.merger.get('galv');
    const br = this.merger.get('rust');
    const bh = this.merger.get('roof');
    const galvCol = new THREE.Color(0.94, 0.96, 0.97);
    const rustCol = new THREE.Color(0.62, 0.46, 0.34);

    // ── spoil heaps: stepped cones of graded aggregate ───────────────────────
    for (const [lx, lz, r, hh] of [[-34, -16, 15, 11], [-8, -30, 11, 8]] as const) {
      at(lx, lz, p);
      const gy = this.terrainAt(p.x, p.y);
      this.yawBasis(_m4, p.x, gy - 0.6, p.y, rng.range(0, TAU));
      bh.setMatrix(_m4);
      bh.lathe([r, 0, r * 0.86, hh * 0.28, r * 0.55, hh * 0.62, r * 0.24, hh * 0.88, 0, hh], 12,
        _c1.setRGB(0.72, 0.70, 0.66));
    }

    // ── crusher house ────────────────────────────────────────────────────────
    at(6, 4, p);
    this.addFarMass(p.x, p.y, yaw, 17, 12, 13, 'rust', rustCol,
      new THREE.Color(0.34, 0.30, 0.27), 2.2);

    // ── hopper bank: three inverted frusta on braced legs ────────────────────
    at(24, -4, p);
    const gy = Math.min(
      this.terrainAt(p.x + 8, p.y + 8), this.terrainAt(p.x - 8, p.y - 8),
      this.terrainAt(p.x + 8, p.y - 8), this.terrainAt(p.x - 8, p.y + 8),
    );
    _m4.makeRotationY(yaw);
    _m4.setPosition(p.x, gy, p.y);
    const HM = _m4.clone();
    bg.setMatrix(HM);
    bs.setMatrix(HM);
    for (let k = 0; k < 3; k++) {
      const hx = (k - 1) * 7.4;
      bg.cyl(hx, 7.0, 0, hx, 14.5, 0, 1.2, 3.3, 10, galvCol, true, true);
      bg.cyl(hx, 14.4, 0, hx, 16.2, 0, 3.3, 3.3, 10, galvCol, false, true);
      for (let l = 0; l < 4; l++) {
        const a = (l / 4) * TAU + Math.PI / 4;
        const lx = hx + Math.cos(a) * 2.6, lz = Math.sin(a) * 2.6;
        bg.cyl(lx, 0, lz, lx, 12.0, lz, 0.19, 0.16, 5, galvCol);
      }
      bs.box(hx, -0.4, 0, 7.0, 1.2, 7.0, _c1.setRGB(0.70, 0.69, 0.66));
    }

    // ── conveyor: an inclined truss from the crusher up to the hopper bank ───
    at(6, 4, p);
    const ax = p.x, az = p.y;
    const ay = this.terrainAt(ax, az) + 4.0;
    at(24, -4, p);
    const bx = p.x, bz = p.y, by = gy + 16.8;
    br.identity();
    const steps = 9;
    let px = ax, py = ay, pz2 = az;
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const qx = ax + (bx - ax) * t, qz = az + (bz - az) * t, qy = ay + (by - ay) * t;
      br.cyl(px, py, pz2, qx, qy, qz, 0.85, 0.85, 6, rustCol);
      px = qx; py = qy; pz2 = qz;
    }
    // trestles under the conveyor
    for (let k = 1; k < 3; k++) {
      const t = k / 3;
      const qx = ax + (bx - ax) * t, qz = az + (bz - az) * t, qy = ay + (by - ay) * t;
      const g2 = this.terrainAt(qx, qz);
      bg.identity();
      bg.cyl(qx, g2 - 0.4, qz, qx, qy - 0.9, qz, 0.28, 0.22, 6, galvCol, false, true);
    }
    bg.identity();
    br.identity();
    bs.identity();
    bh.identity();

    // ── two silos to finish the group ────────────────────────────────────────
    at(-20, 12, p);
    this.addBuilding(6, p.x, p.y, yaw + 0.4, rng);
  }

  /**
   * A ridge-line wind farm. Towers and nacelles are one InstancedMesh; the
   * rotors are a second one that spins in the vertex shader off the existing
   * `uTime` uniform — a per-instance phase and a 2×2 rotation, so N turbines
   * animate for the cost of two draw calls and no CPU work at all.
   */
  private addWindFarm(cx: number, cz: number, rng: RNG): boolean {
    const n = this.cfg.turbines;
    if (n < 2) return false;
    const ext = this.ctx.terrain.extent;

    // Ridge bearing: the undirected direction along which the ground stays
    // highest, so the row follows the crest instead of walking off it.
    let bestA = 0, bestScore = -1e9;
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI;
      let sum = 0;
      for (const d of [-280, -140, 140, 280]) {
        sum += this.terrainAt(cx + Math.cos(a) * d, cz + Math.sin(a) * d);
      }
      if (sum > bestScore) { bestScore = sum; bestA = a; }
    }
    const dx = Math.cos(bestA), dz = Math.sin(bestA);
    const H = 52, BL = 26, hubR = 1.9;

    const hubs: { x: number; y: number; z: number; yaw: number }[] = [];
    for (let k = 0; k < n; k++) {
      const t = (k - (n - 1) / 2) * 215;
      const bx0 = cx + dx * t, bz0 = cz + dz * t;
      // slide perpendicular onto the local crest
      let by = -1e9, px = bx0, pz = bz0;
      for (const o of [-70, -35, 0, 35, 70]) {
        const qx = bx0 - dz * o, qz = bz0 + dx * o;
        const h = this.terrainAt(qx, qz);
        if (h > by) { by = h; px = qx; pz = qz; }
      }
      if (Math.abs(px) > ext * 0.96 || Math.abs(pz) > ext * 0.96) continue;
      if (this.distToRoad2(px, pz, 460) < 430 * 430) continue;
      hubs.push({ x: px, y: by, z: pz, yaw: bestA + Math.PI * 0.5 + rng.range(-0.18, 0.18) });
    }
    if (hubs.length < 2) return false;

    const e = this.mats.entry('metal');
    const white = new THREE.Color(0.62, 0.63, 0.62);

    // ── tower + nacelle prototype (origin at the base, nacelle along −Z) ─────
    const tb = new RawBuilder(e.uvScale);
    tb.identity();
    tb.grime(0, 3.0, 0.22);
    tb.cyl(0, -1.2, 0, 0, 1.2, 0, 3.4, 3.1, 12, _c1.setRGB(0.60, 0.59, 0.57), false, true);
    tb.cyl(0, 1.0, 0, 0, H, 0, 3.0, 1.7, 12, white, false, false);
    tb.grime(null);
    _m4.makeRotationX(Math.PI / 2);
    _m4.setPosition(0, H + 0.6, 0);
    tb.setMatrix(_m4);
    tb.lathe([0.0, -4.6, 1.9, -3.9, 2.1, 2.1, 1.6, 3.5, 0.0, 3.9], 12, white);
    tb.identity();
    const towerGeo = tb.geometry('props.far.turbines');
    this.geos.push(towerGeo);

    const towerMesh = new THREE.InstancedMesh(towerGeo, e.mat, hubs.length);
    towerMesh.castShadow = false;
    towerMesh.receiveShadow = false;
    towerMesh.matrixAutoUpdate = false;
    towerMesh.name = 'props.far.turbines';
    towerMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(hubs.length * 3), 3);

    // ── rotor prototype + spin shader ───────────────────────────────────────
    const rotorGeo = this.rotorGeometry(hubR, BL, 6, e.uvScale, white);
    this.geos.push(rotorGeo);
    const spin = new Float32Array(hubs.length);
    const rotorMesh = new THREE.InstancedMesh(rotorGeo, e.mat, hubs.length);

    for (let i = 0; i < hubs.length; i++) {
      const h = hubs[i];
      this.yawBasis(_m4, h.x, h.y, h.z, h.yaw);
      towerMesh.setMatrixAt(i, _m4);
      towerMesh.setColorAt(i, _c1.setRGB(1, 1, 1));
      // rotor hangs 4.6 m in front of the nacelle, in the tower's local frame
      _m4b.makeTranslation(0, H + 0.6, -4.6);
      _m4.multiply(_m4b);
      rotorMesh.setMatrixAt(i, _m4);
      // ~14–19 rpm, each turbine on its own phase and rate
      spin[i] = rng.range(1.45, 2.0) * (rng.bool() ? 1 : -1);
    }
    towerMesh.instanceMatrix.needsUpdate = true;
    if (towerMesh.instanceColor) towerMesh.instanceColor.needsUpdate = true;
    towerMesh.computeBoundingSphere();
    this.object.add(towerMesh);

    rotorGeo.setAttribute('aSpin', new THREE.InstancedBufferAttribute(spin, 1));
    const rotorMat = (e.mat as THREE.MeshStandardMaterial).clone();
    rotorMat.vertexColors = true;
    const uTime = this.mats.uTime;
    rotorMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = uTime;
      sh.vertexShader = sh.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           uniform float uTime;
           attribute float aSpin;`,
        )
        .replace(
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>
           float _hdA = uTime * aSpin;
           float _hdC = cos( _hdA ), _hdS = sin( _hdA );
           mat2 _hdRot = mat2( _hdC, _hdS, -_hdS, _hdC );
           objectNormal.xy = _hdRot * objectNormal.xy;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           transformed.xy = _hdRot * transformed.xy;`,
        );
    };
    rotorMat.customProgramCacheKey = () => 'props-turbine-spin';
    this.mats.disposables.push(rotorMat);
    this.rotorMats.push(rotorMat);
    rotorMesh.material = rotorMat;
    rotorMesh.castShadow = false;
    rotorMesh.receiveShadow = false;
    rotorMesh.matrixAutoUpdate = false;
    rotorMesh.name = 'props.far.turbineRotors';
    rotorMesh.instanceMatrix.needsUpdate = true;
    // The blades sweep a 26 m radius the instance matrices know nothing about,
    // so grow the sphere or the whole farm pops out at the frustum edge.
    rotorMesh.computeBoundingSphere();
    if (rotorMesh.boundingSphere) rotorMesh.boundingSphere.radius += BL * 1.3;
    this.object.add(rotorMesh);
    return true;
  }

  // ───────────────────────────────────────── frame update

  /**
   * Nearly free: one LOD sweep, one uniform write per animated shader, and a
   * day/night emissive pass that early-outs unless the sun actually moved.
   */
  update(dt: number, ctx: GameContext) {
    const cam = ctx.camera.position;
    // Every LOD-fade shader reads this one uniform. Written once, not per object.
    this.mats.uCam.value.copy(cam);

    // ── LOD: drop clusters of small props beyond their cutoff, and stop
    //    distant clusters and chunks from entering the shadow cascades ───────
    //
    // `d` is the distance to the NEAR SURFACE of the entry's bounding sphere,
    // i.e. a lower bound on the distance to its closest member. So `d >= cutoff`
    // proves every member is past the cutoff — and every member past the cutoff
    // has already been faded to nothing by the shader (see the LOD FADE block).
    // The flip is therefore a no-op on the image by construction, which is the
    // whole point: the distances below are unchanged from the performance pass.
    for (let i = 0; i < this.lod.length; i++) {
      const e = this.lod[i];
      const dx = cam.x - e.cx, dy = cam.y - e.cy, dz = cam.z - e.cz;
      const dc = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const d = dc - e.radius;
      const vis = d < e.cutoff;
      if (e.mesh.visible !== vis) e.mesh.visible = vis;
      if (e.cast) {
        const sc = d < e.shadowCutoff;
        // castShadow is read per drawable and is NOT inherited through a Group.
        for (let c = 0; c < e.casters.length; c++) {
          if (e.casters[c].castShadow !== sc) e.casters[c].castShadow = sc;
        }
      }
      // Bind the dissolving twin only while some part of the chunk is inside the
      // band — `dc + radius` is the far edge. 12 m of hysteresis so a chunk
      // sitting on the threshold cannot swap material every frame.
      if (e.swap !== null) {
        const want = e.swapped
          ? dc + e.radius > e.fadeStart - 12
          : dc + e.radius > e.fadeStart;
        if (want !== e.swapped) {
          e.swapped = want;
          for (let c = 0; c < e.swap.length; c++) {
            const s = e.swap[c];
            s.m.material = want ? s.fade : s.plain;
          }
        }
      }
    }

    // ── moored-craft heave (street harbour only; the array is empty
    //    everywhere else, so this costs one length check per frame) ─────────
    if (this.bobbers.length) {
      const t = ctx.time;
      for (let k = 0; k < this.bobbers.length; k++) {
        const bo = this.bobbers[k];
        const arr = bo.mesh.instanceMatrix.array as Float32Array;
        for (let i = 0; i < bo.n; i++) {
          arr[i * 16 + 13] = bo.baseY[i] + Math.sin(t * bo.w + bo.phase[i]) * bo.amp;
        }
        bo.mesh.instanceMatrix.needsUpdate = true;
      }
    }

    // ── animation ───────────────────────────────────────────────────────────
    this.mats.uTime.value = ctx.time;
    if (this.rotor) {
      // ~18 rpm scaled by wind; direction is arbitrary but consistent
      const w = ctx.env ? ctx.env.state.windSpeed : 5;
      this.rotor.rotation.z += dt * (0.18 + w * 0.055);
    }

    // ── day/night emissive switch ───────────────────────────────────────────
    const daylight = ctx.env ? ctx.env.state.daylight : 1;
    // A FLOODLIT VENUE IS NOT A DARK ROAD.
    //
    // Everything below flares on `night`, which is the right curve for a rural
    // circuit lit only by headlights: retroreflective sheeting returns the beam
    // straight to the driver and a sign genuinely is the brightest thing in that
    // frame. Under 840 projectors it is not — the sheeting is being lit from
    // above by a source that is nowhere near the eye, so its retroreflective
    // gain does not apply, and stacking a x7 retro flare on top of the flood
    // term is what turned the start gantry's HORIZON DRIVE / THORNBURY CIRCUIT
    // banner into an illegible white smear and every hoarding into a blown bar.
    // Backing the retro gain off by the local flood irradiance leaves an
    // ordinary, correctly-lit, LEGIBLE sign face under lights and changes
    // nothing at all on a circuit that has none.
    const floodLocal = ctx.env
      ? ((ctx.env as unknown as { floodIrradianceHere?: () => number }).floodIrradianceHere?.() ?? 0)
      : 0;
    const night = (1 - smoothstep(0.04, 0.34, daylight)) * (1 - 0.82 * clamp(floodLocal, 0, 1));
    // Interior-window dusk ramp: real cities switch their lights on while the
    // sky is still bright. 'lit' panes alone follow it (critic: "occasional
    // lit interior at dusk") — signs, boards and lamps stay on the night curve.
    const dusk = 1 - smoothstep(0.18, 0.62, daylight);
    if (Math.abs(night - this.lastNight) > 0.004 || Math.abs(dusk - this.lastDusk) > 0.004) {
      this.lastNight = night;
      this.lastDusk = dusk;
      // Retroreflective gain: signs flare only when the camera faces them.
      this.mats.uRetro.value = night * 7.0;
      // WAVE 6, street venue: the daytime emissive floor on printed signage
      // is exactly 0 — a hoarding or banner in daytime shadow must be lit by
      // the scene alone (the shadow-glow read in shots 10/12 was mostly the
      // env response, cut at construction; the floor goes too so no signage
      // self-emits by day). Incumbents keep the 0.02 floor they were tuned on.
      const signFloor = this.isStreet ? 0 : 0.02;
      const sign = this.mats.entry('sign').mat as THREE.MeshStandardMaterial;
      sign.emissiveIntensity = signFloor + night * 0.32;
      const banner = this.mats.entry('banner').mat as THREE.MeshStandardMaterial;
      banner.emissiveIntensity = signFloor + night * 0.5;
      const board = this.mats.entry('board').mat as THREE.MeshStandardMaterial;
      board.emissiveIntensity = signFloor + night * 0.28;
      const lamp = this.mats.entry('emissive').mat as THREE.MeshStandardMaterial;
      lamp.emissiveIntensity = 0.15 + night * 9.0;
      const lit = this.mats.entry('lit').mat as THREE.MeshStandardMaterial;
      // WAVE 6, street venue: the night term is capped at fixture scale.
      // At 2.6 (+0.55 dusk) a lit pane on the Monaco facades sat far enough
      // past the bloom knee that shot 04 read "building-sized bloom smears" —
      // dozens of panes per facade, each blooming into its neighbour. 1.05
      // keeps a pane clearly lit (warm, above every unlit surface near it)
      // while its halo stays the size of the window. The incumbent circuits
      // keep 2.6: their cottages carry a handful of panes at long range,
      // where the old value is what keeps them visible at all.
      lit.emissiveIntensity = 0.04 + dusk * 0.55 + night * (this.isStreet ? 1.05 : 2.6);
      // Metal-halide projectors, driven far harder than a street lamp's 9.0.
      // They are the only emitter in this world that has to survive being 400 m
      // away and two pixels across, which is what draws the far side of a night
      // circuit; below about 12 they stop reaching the bloom threshold and the
      // opposite straight goes dark even though its road is lit.
      const flood = this.mats.entry('floodLens').mat as THREE.MeshStandardMaterial;
      flood.emissiveIntensity = 0.05 + night * 16.0;
      if (this.poolMat) this.poolMat.opacity = night * 0.42;
      if (this.coneMat) this.coneMat.opacity = night * 0.055;
    }
  }

  dispose() {
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    this.object.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
    });
    this.object.clear();
    this.mats.dispose();
    this.lod.length = 0;
    this.crowdMesh = null;
    this.rotor = null;
    this.bobbers.length = 0;
    this.harbourSide = null;
    this.harbourEdge = null;
    this.harbourWater = null;
    this.covered.length = 0;
    this.stackCorners.length = 0;
    this.flagMats.length = 0;
    this.rotorMats.length = 0;
    this.gridIdx = new Int32Array(0);
    this.gridStart = new Int32Array(1);
    this.frames.length = 0;
    // Physics may still hold a reference to `barriers`; empty it and tear the
    // index down so a query after dispose returns 0 rather than stale geometry.
    this.barriers.length = 0;
    this.bN = 0;
    this.bStart = new Int32Array(1);
    this.bIdx = new Int32Array(0);
    this.bStamp = new Int32Array(0);
    const anyCtx = this.ctx as unknown as Record<string, unknown>;
    if (anyCtx.props === this) anyCtx.props = undefined;
  }
}


