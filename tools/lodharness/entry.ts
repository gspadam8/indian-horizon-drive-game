/**
 * Offline props-LOD audit.
 *
 * Builds Terrain + RoadNetwork + Props for a quality tier with no GL context,
 * then flies a chase camera round the lap at 200 km/h and records, for every
 * LOD entry Props owns:
 *
 *   - the distance at which the entry's DRAW state or SHADOW state changes,
 *     measured to the nearest real geometry, not to the batch origin;
 *   - the on-screen size of what changes, at 1920x1080 / 58 deg vertical FOV;
 *   - with the shader LOD fade modelled, the residual coverage of the entry at
 *     the moment the CPU hides it (which must be 0, or the hide is a pop) and
 *     the worst per-frame coverage step any single prop takes.
 *
 * A change at 300 m subtending 2 px is invisible. A change at 40 m subtending
 * 200 px is the bug.
 *
 *   node tools/lodharness/run.mjs ultra,high,medium,low          (after the fade)
 *   node tools/lodharness/run.mjs ultra --nofade                 (before)
 */
import * as THREE from 'three';
import { Terrain } from '../../src/world/Terrain';
import { RoadNetwork } from '../../src/world/RoadNetwork';
import { Props } from '../../src/world/Props';
import type { GameContext, QualitySettings } from '../../src/core/types';

const H = 1080, W = 1920;
const FOV = 58;
const FPX = (H / 2) / Math.tan((FOV * Math.PI) / 360);

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

// Must mirror Props.ts.
const FADE_END = 0.985;
const drawBand = (c: number) => clamp(c * 0.22, 30, 90);
const shadowBand = (c: number) => clamp(c * 0.30, 25, 60);

const NO_FADE = process.argv.includes('--nofade');

const PRESETS: Record<string, QualitySettings> = {
  low: {
    maxPixelRatio: 1, shadowMapSize: 1024, shadowCascades: 2, shadowDistance: 140,
    ssao: false, bloom: true, motionBlur: false, depthOfField: false,
    grassDensity: 0, treeDensity: 0.35, terrainDetail: 0.5, anisotropy: 2, tier: 'low',
  },
  medium: {
    maxPixelRatio: 1.5, shadowMapSize: 1536, shadowCascades: 3, shadowDistance: 220,
    ssao: false, bloom: true, motionBlur: true, depthOfField: false,
    grassDensity: 30000, treeDensity: 0.6, terrainDetail: 0.75, anisotropy: 4, tier: 'medium',
  },
  high: {
    maxPixelRatio: 1.75, shadowMapSize: 2048, shadowCascades: 3, shadowDistance: 320,
    ssao: true, bloom: true, motionBlur: true, depthOfField: true,
    grassDensity: 90000, treeDensity: 1, terrainDetail: 1, anisotropy: 8, tier: 'high',
  },
  ultra: {
    maxPixelRatio: 2, shadowMapSize: 3072, shadowCascades: 4, shadowDistance: 420,
    ssao: true, bloom: true, motionBlur: true, depthOfField: true,
    grassDensity: 180000, treeDensity: 1.35, terrainDetail: 1, anisotropy: 16, tier: 'ultra',
  },
};

function makeCtx(q: QualitySettings): GameContext {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, W / H, 0.18, 12000);
  return {
    scene,
    renderer: { capabilities: { getMaxAnisotropy: () => 16 } } as any,
    camera,
    time: 0, dt: 1 / 60, frame: 0,
    quality: q,
    events: { on: () => () => {}, emit: () => {} } as any,
    env: { state: { daylight: 1, windSpeed: 5, sunDirection: new THREE.Vector3(0, 1, 0) } } as any,
    width: W, height: H, paused: false,
  } as unknown as GameContext;
}

interface Sampled {
  name: string;
  entry: any;
  /** Representative world points: instance origins, or sampled vertices. */
  px: Float64Array; py: Float64Array; pz: Float64Array;
  /** Height of one member, metres — what a viewer actually reads on screen. */
  memberH: number;
  members: number;
  tris: number;
  /** Radius of the whole entry, metres. */
  extentR: number;
  /** Fade windows (metres): draw and shadow. */
  fd0: number; fd1: number; fs0: number; fs1: number;
  /** True when the shadow cutoff falls inside the cascades, i.e. can be seen. */
  shadowed: boolean;
  cover: Float64Array;   // scratch, per-point drawn coverage last frame
  scover: Float64Array;  // scratch, per-point shadow coverage last frame
}

function sampleEntry(e: any, shadowDistance: number): Sampled | null {
  const px: number[] = [], py: number[] = [], pz: number[] = [];
  let memberH = 0, members = 0, tris = 0;
  const o = e.mesh as THREE.Object3D;

  const takeMesh = (m: THREE.Mesh) => {
    const g = m.geometry as THREE.BufferGeometry;
    const pos = g.getAttribute('position');
    if (!pos) return;
    tris += (g.index ? g.index.count : pos.count) / 3;
    const step = Math.max(1, Math.floor(pos.count / 3000));
    for (let i = 0; i < pos.count; i += step) {
      px.push(pos.getX(i)); py.push(pos.getY(i)); pz.push(pos.getZ(i));
    }
    members++;
  };

  if ((o as THREE.InstancedMesh).isInstancedMesh) {
    const im = o as THREE.InstancedMesh;
    const g = im.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    memberH = g.boundingBox ? g.boundingBox.max.y - g.boundingBox.min.y : 1;
    tris = ((g.index ? g.index.count : g.getAttribute('position').count) / 3) * im.count;
    const a = im.instanceMatrix.array;
    for (let i = 0; i < im.count; i++) {
      px.push(a[i * 16 + 12]); py.push(a[i * 16 + 13]); pz.push(a[i * 16 + 14]);
    }
    members = im.count;
  } else if ((o as any).isMesh) {
    takeMesh(o as THREE.Mesh);
    const g = (o as THREE.Mesh).geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    memberH = g.boundingBox ? g.boundingBox.max.y - g.boundingBox.min.y : 1;
  } else {
    o.traverse((c) => { if ((c as any).isMesh) takeMesh(c as THREE.Mesh); });
    // A boundary chunk is a ribbon: the thing that reads is the wall/hedge
    // section height, ~2.2 m, not the chunk's elevation range.
    memberH = 2.2;
  }
  if (px.length === 0) return null;

  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < px.length; i++) { cx += px[i]; cy += py[i]; cz += pz[i]; }
  cx /= px.length; cy /= px.length; cz /= px.length;
  let extentR = 0;
  for (let i = 0; i < px.length; i++) {
    extentR = Math.max(extentR, Math.hypot(px[i] - cx, py[i] - cy, pz[i] - cz));
  }

  const c = e.cutoff, s = e.shadowCutoff;
  const fd1 = c < 1e5 ? c * FADE_END : Infinity;
  // Props only attaches a fading depth material where the cutoff falls inside
  // the cascades; past that the caster flag makes no pixel difference at all.
  const shadowed = e.cast && s <= shadowDistance;
  const fs1 = shadowed ? s * FADE_END : Infinity;
  return {
    name: o.name || o.type, entry: e,
    px: Float64Array.from(px), py: Float64Array.from(py), pz: Float64Array.from(pz),
    memberH, members, tris, extentR,
    fd0: fd1 - drawBand(c), fd1,
    fs0: fs1 - shadowBand(s), fs1, shadowed,
    cover: new Float64Array(px.length).fill(1),
    scover: new Float64Array(px.length).fill(1),
  };
}

const pxOf = (r: number, d: number) => 2 * Math.atan(r / Math.max(0.001, d)) * FPX;

function run(tier: string) {
  const q = PRESETS[tier];
  const ctx = makeCtx(q);
  const terrain = new Terrain(ctx);
  (ctx as any).terrain = terrain;
  const road = new RoadNetwork(ctx);
  (ctx as any).road = road;
  const props = new Props(ctx);

  const lod: any[] = (props as any).lod;
  const sampled: Sampled[] = [];
  for (const e of lod) { const s = sampleEntry(e, Math.max(80, q.shadowDistance)); if (s) sampled.push(s); }

  const L = road.length;
  const rs: any = {
    position: new THREE.Vector3(), tangent: new THREE.Vector3(), right: new THREE.Vector3(),
    halfWidth: 6, banking: 0, curvature: 0, distance: 0,
  };
  const SPEED = 200 / 3.6;
  const STEP = SPEED / 60;
  const cam = new THREE.Vector3();

  interface Row {
    what: string;
    /** Closest distance (to real geometry) at which the state changed. */
    minD: number;
    /** Residual drawn coverage of the entry when the CPU hid it, 0..1. */
    residual: number;
    /** Worst single-prop coverage step in one frame, 0..1. */
    step: number;
    stepD: number; stepPx: number;
    memberPxAtEnd: number; entryPx: number;
    members: number; extentR: number; memberH: number;
    bandM: number;
  }
  const rows = new Map<string, Row>();
  const key = (s: Sampled, what: string) => `${s.name.replace(/\|-?\d+\|-?\d+$/, '|*')}  ${what}`;
  const row = (s: Sampled, what: string) => {
    const k = key(s, what);
    let r = rows.get(k);
    if (!r) {
      r = {
        what, minD: Infinity, residual: 0, step: 0, stepD: 0, stepPx: 0,
        memberPxAtEnd: 0, entryPx: 0, members: s.members, extentR: s.extentR,
        memberH: s.memberH,
        bandM: what.startsWith('shadow') ? s.fs1 - s.fs0 : s.fd1 - s.fd0,
      };
      rows.set(k, r);
    }
    return r;
  };

  const stateVis = new Array(sampled.length).fill(true);
  const stateCast = new Array(sampled.length).fill(true);
  let first = true;
  let shadowResidual = 0;
  let castTrisNow = 0, bndTrisNow = 0, bndTrisWas = 0, frames0 = 0, nFrames = 0;

  for (let arc = 0; arc < L; arc += STEP) {
    road.sampleAt(arc, rs);
    cam.set(
      rs.position.x - rs.tangent.x * 6.5,
      rs.position.y + 2.1,
      rs.position.z - rs.tangent.z * 6.5,
    );
    for (let i = 0; i < sampled.length; i++) {
      const s = sampled[i];
      const e = s.entry;
      const dc = Math.hypot(cam.x - e.cx, cam.y - e.cy, cam.z - e.cz);
      const d = dc - e.radius;
      const vis = d < e.cutoff;
      const cast = e.cast ? d < e.shadowCutoff : false;

      // per-member coverage under the shader fade (1 = fully drawn)
      let nearestD = Infinity, residual = 0, worstStep = 0, worstAt = 0, sResidual = 0;
      for (let k = 0; k < s.px.length; k++) {
        const dk = Math.hypot(s.px[k] - cam.x, s.py[k] - cam.y, s.pz[k] - cam.z);
        if (dk < nearestD) nearestD = dk;
        const c = NO_FADE ? (vis ? 1 : 0) : (vis ? 1 - smoothstep(s.fd0, s.fd1, dk) : 0);
        // The pop magnitude: how much drawn coverage appeared or vanished in ONE
        // frame. 1.0 = a prop went from fully drawn to gone between two frames.
        if (Math.abs(c - s.cover[k]) > residual) residual = Math.abs(c - s.cover[k]);
        const sc2 = NO_FADE ? (cast ? 1 : 0) : (cast ? 1 - smoothstep(s.fs0, s.fs1, dk) : 0);
        if (Math.abs(sc2 - s.scover[k]) > sResidual) sResidual = Math.abs(sc2 - s.scover[k]);
        s.scover[k] = sc2;
        const st = Math.abs(c - s.cover[k]);
        if (st > worstStep) { worstStep = st; worstAt = dk; }
        s.cover[k] = c;
      }
      if (!first && s.shadowed && cast !== stateCast[i]) shadowResidual = Math.max(shadowResidual, sResidual);
      // shadow-caster book-keeping: triangles submitted to the cascades this frame
      castTrisNow += cast ? s.tris : 0;
      if (s.name.startsWith('props.boundary')) { bndTrisNow += cast ? s.tris : 0; bndTrisWas += s.tris; }
      frames0 = frames0 || 1;

      if (!first && vis !== stateVis[i]) {
        const r = row(s, vis ? 'show' : 'hide');
        if (nearestD < r.minD) {
          r.minD = nearestD;
          r.memberPxAtEnd = pxOf(s.memberH * 0.5, nearestD);
          r.entryPx = pxOf(s.extentR, nearestD + s.extentR);
        }
        r.residual = Math.max(r.residual, residual);
      }
      if (!first && e.cast && cast !== stateCast[i]) {
        const r = row(s, cast ? 'shadowOn' : 'shadowOff');
        if (nearestD < r.minD) {
          r.minD = nearestD;
          r.memberPxAtEnd = pxOf(s.memberH * 0.5, nearestD);
          r.entryPx = pxOf(s.extentR, nearestD + s.extentR);
        }
      }
      if (!first && worstStep > 0) {
        const r = row(s, 'hide');
        if (worstStep > r.step) { r.step = worstStep; r.stepD = worstAt; r.stepPx = pxOf(s.memberH * 0.5, worstAt); }
      }
      stateVis[i] = vis; stateCast[i] = cast;
    }
    first = false;
    nFrames++;
  }

  // ── shadow-caster accounting: what the Group castShadow no-op used to cost ──
  let boundaryTris = 0, boundaryEntries = 0;
  for (const s of sampled) if (s.name.startsWith('props.boundary')) { boundaryTris += s.tris; boundaryEntries++; }

  const out = [...rows.entries()].sort((a, b) => a[1].minD - b[1].minD);
  console.log(`\n===== tier ${tier}${NO_FADE ? ' (fade disabled)' : ''} :: ${lod.length} LOD entries =====`);
  console.log('    d(m)  memberPx  entryPx      jump  worstStep@d(m)/px  band(m)  members  entry');
  for (const [k, r] of out) {
    if (r.minD === Infinity) continue;
    console.log(
      `${r.minD.toFixed(1).padStart(8)}  ${r.memberPxAtEnd.toFixed(1).padStart(8)}  ${r.entryPx.toFixed(0).padStart(7)}`
      + `  ${r.residual.toFixed(3).padStart(8)}  ${r.step.toFixed(3)}@${r.stepD.toFixed(0)}/${r.stepPx.toFixed(1)}`.padStart(20)
      + `  ${r.bandM.toFixed(0).padStart(7)}  ${String(r.members).padStart(7)}  ${k}`,
    );
  }

  const draws = out.filter((r) => r[1].what === 'hide' || r[1].what === 'show');
  const shad = out.filter((r) => r[1].what.startsWith('shadow'));
  const worstResidual = draws.reduce((a, r) => Math.max(a, r[1].residual), 0);
  const worstStep = [...rows.values()].reduce((a, r) => (r.step > a.step ? r : a), { step: 0, stepD: 0, stepPx: 0 } as any);
  console.log('');
  if (draws[0]) console.log(`closest DRAW-state change   : ${draws[0][1].minD.toFixed(1)} m, member ${draws[0][1].memberPxAtEnd.toFixed(1)} px, entry ${draws[0][1].entryPx.toFixed(0)} px wide  [${draws[0][0]}]`);
  if (shad[0]) console.log(`closest SHADOW-state change : ${shad[0][1].minD.toFixed(1)} m, member ${shad[0][1].memberPxAtEnd.toFixed(1)} px  [${shad[0][0]}]`);
  console.log(`max one-frame DRAW coverage jump at a visibility flip : ${worstResidual.toFixed(4)}  (1 = a full pop, 0 = invisible)`);
  console.log(`max one-frame SHADOW coverage jump at a cast flip     : ${shadowResidual.toFixed(4)}`);
  console.log(`worst single-prop coverage step in one frame at 200 km/h: ${worstStep.step.toFixed(3)} at ${worstStep.stepD.toFixed(0)} m (${worstStep.stepPx.toFixed(1)} px tall)`);
  console.log(`roadside boundary: ${boundaryEntries} chunks, ${(boundaryTris / 1000).toFixed(1)}k triangles`
    + ` — cast per frame ${(bndTrisWas / nFrames / 1000).toFixed(1)}k (Group.castShadow, a no-op)`
    + ` -> ${(bndTrisNow / nFrames / 1000).toFixed(1)}k (per-child, gated at 140 m)`);
  console.log(`props triangles submitted to the cascades, mean over the lap: ${(castTrisNow / nFrames / 1000).toFixed(1)}k`);
  // How many extra SHADER PROGRAMS the fade actually costs. three's cache key is
  // customProgramCacheKey plus the program-relevant material parameters, so
  // materials that agree on both share one compiled program.
  const mats = (props as any).mats;
  const progs = new Set<string>();
  for (const m of mats.fades.values() as Iterable<any>) {
    progs.add([
      m.customProgramCacheKey(), m.type, !!m.map, !!m.normalMap, !!m.roughnessMap,
      !!m.emissiveMap, !!m.alphaMap, m.alphaTest, m.side, !!m.vertexColors, m.depthPacking,
    ].join(','));
  }
  console.log(`fade materials: ${mats.fades.size}, distinct program cache keys: ${progs.size}`);
  void frames0;
}

const tiers = (process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'ultra').split(',');
for (const t of tiers) run(t.trim());
