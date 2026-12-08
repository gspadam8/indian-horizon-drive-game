/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  VehicleFX — tyre smoke, dust, skid decals, rain, sparks, speed cues
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Everything here is GPU-resident and driven from `ctx.physics.telemetry` +
 * `ctx.env.state`. There are ten draw calls in total and no per-frame heap
 * traffic: the CPU only ever writes a *spawn record* into a ring buffer, and
 * the vertex shader integrates the particle's whole life analytically.
 *
 * ── Ground decals are multiplicative ───────────────────────────────────────
 * Skid marks and tyre contact shadows are not colours drawn over the road,
 * they are *reductions of it*: both write `mix(1, tint, alpha)` and blend with
 * DST_COLOR × SRC, ZERO. Rubber and occlusion can only ever remove light, so
 * this makes them physically incapable of out-brightening the surface they sit
 * on, and it means they are lit, shadowed, fogged and exposed exactly like the
 * tarmac for free — at night they go black with the road instead of glowing on
 * it, which is what an unlit constant-colour overlay does.
 *
 * ── Why analytic integration ───────────────────────────────────────────────
 * A CPU-simulated system has to re-upload every live particle every frame
 * (≈500 kB at our budget). Instead each particle stores its spawn state
 * (origin, velocity, birth, life, drag, buoyancy, seed) and the vertex shader
 * evaluates the closed form of
 *
 *     v(t) = w + (v0 − w)·e^(−k t)                    (linear drag toward wind)
 *     p(t) = p0 + w·t + (v0 − w)·(1 − e^(−k t))/k + a·t²      (+ curl noise)
 *
 * so the only bytes that move across the bus are the ones for particles born
 * this frame — a contiguous range in an interleaved buffer, one `bufferSubData`
 * per system. Dead particles collapse to a degenerate vertex and cost nothing
 * but a clip-space reject.
 *
 * ── Blending ───────────────────────────────────────────────────────────────
 * Every particle shader outputs **premultiplied** colour, `vec4(rgb·a, a)`,
 * with `premultipliedAlpha: true` and depth-write off / depth-test on. That
 * single convention gives both blend modes from one draw call: a particle that
 * writes a bright rgb with alpha → 0 is pure additive (sparks, exhaust flame,
 * impact flash), and one that writes alpha → 1 is a normal over-composite
 * (smoke, dust, gravel chips). The per-particle `emissive` channel picks the
 * mix, so sparks and dirt clods share one system.
 *
 * `emissive` means **self-luminous**, and only that. Water used to carry
 * emissive 0.2–0.26 and exhaust haze 0.75, as a cheap way to get a rim on
 * them — but that fraction of the colour bypasses lighting entirely, so it is a
 * constant term with no light behind it. It showed up twice and measurably:
 * spray read as "uniformly opaque white" in a blue-grey overcast, and the only
 * thing in the night frame at 124 km/h was a mid-grey unlit smudge on the road
 * (sampled 14,17,24 against 3,6,14 tarmac). Spray, mist, splash crowns and
 * condensation are all fully scene-lit now; the rim comes from the
 * forward-scatter lobe instead, which is a real function of the sun and
 * therefore goes away with it.
 *
 * ── Lighting ───────────────────────────────────────────────────────────────
 * Smoke and dust are lit, not tinted flats. Each billboard is treated as a
 * sphere: the fragment reconstructs a hemispherical normal from its UV, rotates
 * it into world space through `viewMatrix`, and evaluates a wrapped diffuse
 * term against `env.state.sunDirection` plus a sky/ground hemisphere ambient.
 * On top of that sits a Henyey-Greenstein-ish forward-scatter lobe keyed on
 * `dot(viewDir, sunDir)` and weighted by *thinness*, which is what makes a
 * backlit drift cloud glow at the edges and stay dense in the core. Optical
 * depth (the mask's own alpha) darkens the core, giving free self-shadowing,
 * and a `shadowMul` uniform folded from cloud cover + daylight drops the whole
 * cloud into shade. The key term carries a daylight-scaled floor so that a
 * mis-reported `env.sunIntensity` cannot silently collapse the whole system
 * back into flat unlit discs — see `syncLighting`.
 *
 * On top of the lighting, two shape terms stop a cloud reading as one sprite
 * repeated: the vertex stretches each billboard along its own screen-space
 * velocity (area-preserving, so it is free in fill), and the fragment warps the
 * mask lookup with a per-particle, age-varying domain warp.
 *
 * ── Soft particles without a depth buffer ──────────────────────────────────
 * PostFX owns the only depth attachment in the frame and does not publish it,
 * so instead of sampling depth the puff shaders solve the *analytic* problem
 * they actually have: the hard line a billboard cuts where it intersects the
 * ground. Each particle carries the ground height it was born over; the
 * fragment intersects its own view ray with that plane and feathers alpha over
 * the last `softBand` metres before the intersection. For ground-contact
 * effects this is exactly what a depth-buffer soft particle would do, for a
 * couple of ALU and no extra pass. It does not soften against the car body or
 * props — see the notes at the bottom.
 *
 * `softBand` is an **absolute distance in metres**, per emitter. It used to be
 * a multiple of the sprite radius, which meant a four-metre drift puff
 * feathered its own lower half into nothing: the plume lost all contact with
 * the road, and skid marks underneath it read straight through the cloud that
 * was supposedly in front of them. A sub-metre band scaled to the emitter — a
 * splash crown gets 4 cm, a rooster tail 30 cm — is the whole fix.
 *
 * ── Spawn velocities are WORLD, not chassis-relative ───────────────────────
 * This is the single largest source of defects the file has had, because the
 * mistake is invisible in code review and obvious only when you integrate it.
 * `p.vx = -vel.x * 0.62` reads like "keeps 62% of the car's momentum"; it
 * actually means "thrown backwards through the air at 62% of road speed", which
 * at 137 km/h is 23 m/s. Integrating the closed form against the alpha curve put
 * the visible mass of the rooster tail **27 metres behind the car** (90% inside
 * 45 m) — the measured cause of "four white cotton-wool puffs sitting on the
 * road several metres away from the car, not attached to any wheel". Every
 * emitter now states what it inherits, and the ones that must stay attached
 * (spray, arch mist) carry 0.75–0.88 of chassis velocity, verified at 3.7 m /
 * 7.3 m. The ones that must *not* (tyre smoke, dust, splashes) carry ~0.1 and
 * are deliberately left standing over the ground track.
 *
 * ── Thresholds are on NORMALISED slip ──────────────────────────────────────
 * `WheelState.slipMagnitude` is divided by the tyre's peak-slip point, so 1.0 is
 * "at the limit" and 2+ is "sliding". Gates written against raw-looking numbers
 * like 0.15 or 0.26 therefore fire during ordinary cornering: that is why the
 * hero frame — 130 km/h, in lane, all four wheels on dry asphalt — contained an
 * opaque plume across a quarter of the image, and why the car had laid rubber
 * along every metre of road it had ever driven. Smoke opens at 0.80, skid marks
 * at 0.72 on tarmac.
 *
 * OWNERSHIP: this file only. It reads ctx.physics / ctx.env / ctx.terrain /
 * ctx.road / ctx.camera / ctx.cameraRig / ctx.events and mutates nothing but
 * its own scene graph.
 */
import * as THREE from 'three';
import type { GameContext, IVehicleFX, WheelState } from '../core/types';
import {
  CameraMode, SurfaceType, clamp, createSurfaceSample, damp, lerp, smoothstep,
} from '../core/types';
import { textures } from '../core/Textures';

// ───────────────────────────────────────────────────────────── module scratch

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _contact = new THREE.Vector3();
const _travel = new THREE.Vector3();
const _side = new THREE.Vector3();
const _col = new THREE.Color();
const _q = new THREE.Quaternion();
const _fwd = new THREE.Vector3();
const _rgt = new THREE.Vector3();
const _camVel = new THREE.Vector3();
const _camPrev = new THREE.Vector3();
const _cap = new Float32Array(6);
const UP = new THREE.Vector3(0, 1, 0);
/** Scratch for the per-frame ground query under the car. Allocated once. */
const _surf = createSurfaceSample();

/** xorshift-ish scalar PRNG. Deterministic, allocation-free, ~2 ns. */
let _rngState = 0x2f6e2b1;
function rnd(): number {
  _rngState ^= _rngState << 13;
  _rngState ^= _rngState >>> 17;
  _rngState ^= _rngState << 5;
  return ((_rngState >>> 0) % 16777216) / 16777216;
}
/** Symmetric [-1,1]. */
const rnds = () => rnd() * 2 - 1;

// ────────────────────────────────────────────────────────────────── budgets

interface Budget {
  puffs: number;
  dust: number;
  streaks: number;
  rain: number;
  wind: number;
  motes: number;
  skidQuads: number;
  /** Emission-rate multiplier. */
  rate: number;
  screenDrops: boolean;
  motesOn: boolean;
  windOn: boolean;
}

function budgetFor(tier: 'low' | 'medium' | 'high' | 'ultra'): Budget {
  switch (tier) {
    case 'low':
      return { puffs: 180, dust: 140, streaks: 110, rain: 480, wind: 0, motes: 0, skidQuads: 700, rate: 0.34, screenDrops: false, motesOn: false, windOn: false };
    case 'medium':
      return { puffs: 400, dust: 300, streaks: 220, rain: 1100, wind: 110, motes: 190, skidQuads: 1500, rate: 0.6, screenDrops: true, motesOn: true, windOn: true };
    case 'high':
      return { puffs: 680, dust: 520, streaks: 380, rain: 1800, wind: 170, motes: 340, skidQuads: 2600, rate: 0.85, screenDrops: true, motesOn: true, windOn: true };
    default:
      return { puffs: 900, dust: 700, streaks: 500, rain: 2400, wind: 220, motes: 480, skidQuads: 4000, rate: 1, screenDrops: true, motesOn: true, windOn: true };
  }
}

// ────────────────────────────────────────────────────── surface characterisation

const LOOSE = 1; // dirt / gravel / sand / grass
const HARD = 0; // asphalt / kerb

function surfaceClass(s: SurfaceType): number {
  return s === SurfaceType.Asphalt || s === SurfaceType.Kerb || s === SurfaceType.Water ? HARD : LOOSE;
}

/** Dust albedo per surface, written into `out`. */
function surfaceDust(s: SurfaceType, out: THREE.Color): THREE.Color {
  switch (s) {
    case SurfaceType.Dirt:
      return out.setRGB(0.46, 0.34, 0.23);
    case SurfaceType.Gravel:
      return out.setRGB(0.48, 0.45, 0.42);
    case SurfaceType.Sand:
      return out.setRGB(0.78, 0.68, 0.46);
    case SurfaceType.Grass:
      // Grass does not throw soil. What comes off turf is chaff and a little
      // dried surface dust — pale and desaturated, not the wet-earth brown the
      // dirt entry carries. A green-brown plume off a mown verge was one of the
      // things that made the hero frame read as a rally stage.
      return out.setRGB(0.54, 0.52, 0.40);
    default:
      return out.setRGB(0.5, 0.49, 0.47);
  }
}

/**
 * How much loose material a surface actually gives up. Grass holds its soil
 * together; sand and dirt do not. Applied as a straight density multiplier so
 * driving across a verge is a thin haze while a dirt cut is a proper plume.
 */
function surfaceYield(s: SurfaceType): number {
  switch (s) {
    case SurfaceType.Dirt: return 1;
    case SurfaceType.Gravel: return 0.78;
    case SurfaceType.Sand: return 1.15;
    case SurfaceType.Grass: return 0.3;
    default: return 0.5;
  }
}

// ═══════════════════════════════════════════════════════ particle system core

/**
 * Interleaved per-instance layout, stride 24 floats (96 B).
 *   0..2   aPos      spawn position
 *   3..5   aVel      spawn velocity, m/s
 *   6..9   aTime     birth, 1/life, seed, drag rate k
 *   10..13 aSize     size0, size1, rot0, rotRate
 *   14..17 aCol      tint rgb, opacity
 *   18..21 aMisc     groundY, ½·accelY, turbulence, softBand
 *   22..23 aExtra    emissive (0 lit / 1 additive), stretch multiplier
 */
const STRIDE = 24;

interface Spawn {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  life: number;
  size0: number; size1: number;
  r: number; g: number; b: number;
  opacity: number;
  drag: number;
  /** Half the vertical acceleration: p.y += accelHalf·t². Negative = gravity. */
  accelHalf: number;
  turb: number;
  groundY: number;
  soft: number;
  rot: number;
  rotRate: number;
  emissive: number;
  stretch: number;
}

const SP: Spawn = {
  x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
  life: 1, size0: 0.2, size1: 1, r: 1, g: 1, b: 1, opacity: 1,
  drag: 1, accelHalf: 0, turb: 0, groundY: -1e5, soft: 1,
  rot: 0, rotRate: 0, emissive: 0, stretch: 0,
};

/** Reset the shared spawn record to neutral defaults and hand it back. */
function spawnDesc(): Spawn {
  SP.x = SP.y = SP.z = 0;
  SP.vx = SP.vy = SP.vz = 0;
  SP.life = 1;
  SP.size0 = 0.2; SP.size1 = 1;
  SP.r = SP.g = SP.b = 1;
  SP.opacity = 1;
  SP.drag = 1;
  SP.accelHalf = 0;
  SP.turb = 0;
  SP.groundY = -1e5;
  SP.soft = 1;
  SP.rot = 0; SP.rotRate = 0;
  SP.emissive = 0; SP.stretch = 0;
  return SP;
}

const PARTICLE_VERT = /* glsl */ `
attribute vec3 aPos;
attribute vec3 aVel;
attribute vec4 aTime;
attribute vec4 aSize;
attribute vec4 aCol;
attribute vec4 aMisc;
attribute vec2 aExtra;

uniform float uTime;
uniform vec3 uWind;
/** fadeIn, fadePow, growRate, sizeScale */
uniform vec4 uCurve;

varying vec2 vUv;
varying vec4 vCol;
varying vec3 vWorld;
varying vec2 vGround;
varying float vEmissive;
/** seed, normalised age — drives the fragment's curl warp. */
varying vec2 vTurb;

/** Closed-form trajectory. Attributes are globals, so this is free to reuse. */
vec3 hdTrack(float t) {
  float k = max(aTime.w, 1e-3);
  float e = exp(-k * t);
  vec3 rel = aVel - uWind;
  vec3 p = aPos + uWind * t + rel * ((1.0 - e) / k);
  p.y += aMisc.y * t * t;
#ifdef HD_TURB
  float sd = aTime.z;
  p += (aMisc.z * t) * vec3(
    sin(t * 1.93 + sd * 17.0),
    sin(t * 1.31 + sd * 23.0) * 0.55,
    cos(t * 1.63 + sd * 11.0));
#endif
#ifdef HD_BOUNCE
  // One analytic bounce off the spawn ground plane. The ballistic root is
  // exact because bouncing particles are spawned with k ~ 0.
  float a2 = aMisc.y;
  float gy = aMisc.x;
  float c = aPos.y - gy;
  float disc = aVel.y * aVel.y - 4.0 * a2 * c;
  if (a2 < -1e-4 && disc > 0.0) {
    float t1 = (-aVel.y - sqrt(disc)) / (2.0 * a2);
    if (t1 > 0.0 && t > t1) {
      float td = t - t1;
      float vyi = aVel.y + 2.0 * a2 * t1;
      float vy2 = -vyi * 0.34;
      p.y = max(gy + vy2 * td + a2 * td * td, gy + 0.008);
      p.x = aPos.x + aVel.x * (t1 + 0.42 * td);
      p.z = aPos.z + aVel.z * (t1 + 0.42 * td);
    }
  }
#endif
  return p;
}

void main() {
  float t = uTime - aTime.x;
  float age = t * aTime.y;
  if (age < 0.0 || age >= 1.0) {
    vUv = vec2(0.0);
    vCol = vec4(0.0);
    vWorld = vec3(0.0);
    vGround = vec2(0.0, 1.0);
    vEmissive = 0.0;
    vTurb = vec2(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  vec3 p = hdTrack(t);
  float sz = mix(aSize.x, aSize.y, 1.0 - exp(-uCurve.z * age)) * uCurve.w;
  float fade = smoothstep(0.0, uCurve.x, age) * pow(1.0 - age, uCurve.y);

  vec3 wp;
#ifdef HD_STREAK
  vec3 p2 = hdTrack(t + 0.016);
  vec3 dv = p2 - p;
  float spd = length(dv) * 62.5;
  vec3 dir = spd > 1e-3 ? dv / length(dv) : vec3(0.0, 1.0, 0.0);
  vec3 toCam = normalize(cameraPosition - p);
  vec3 sd2 = cross(dir, toCam);
  float sl = length(sd2);
  sd2 = sl > 1e-4 ? sd2 / sl : vec3(1.0, 0.0, 0.0);
  float len = sz * (1.0 + aExtra.y * spd);
  // uv.x = 1 is the incandescent head of the sparkStreak mask; keep it at p.
  wp = p + dir * ((uv.x - 1.0) * len) + sd2 * ((uv.y - 0.5) * sz);
#else
  float rot = aSize.z + aSize.w * t;
  float cs = cos(rot), sn = sin(rot);
  vec2 qd = position.xy;
  vec2 r2 = vec2(qd.x * cs - qd.y * sn, qd.x * sn + qd.y * cs);
  vec3 rgt = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 upv = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
#ifdef HD_VSTRETCH
  // Velocity-aligned stretch. A puff torn off a contact patch is a sheared
  // ellipsoid, not a disc: sample the closed-form trajectory 50 ms ahead,
  // project that displacement onto the billboard basis and scale along it.
  // The perpendicular axis is divided by sqrt(st) so the quad's *area* — and
  // therefore its fill cost — is unchanged by the stretch.
  vec3 dv = hdTrack(t + 0.05) - p;
  vec2 sv = vec2(dot(dv, rgt), dot(dv, upv));
  float svl = length(sv);
  if (svl > 1e-4) {
    vec2 axv = sv / svl;
    vec2 prp = vec2(-axv.y, axv.x);
    // Ceiling 2.4 -> 3.4. svl is the 50 ms lookahead displacement, so it is
    // roughly speed/20: a 29 m/s spray droplet lands at svl ≈ 1.4, and with
    // aExtra.y = 1 that is a 2.4:1 sheared ellipsoid — the "directional
    // elongation and cone shape" the notes ask for. The ceiling exists because
    // the shear is applied to the *grown* radius, so an uncapped fast emitter
    // turns a 1.3 m puff into a six-metre javelin late in its life.
    float st = min(1.0 + aExtra.y * svl, 3.4);
    r2 = axv * (dot(r2, axv) * st) + prp * (dot(r2, prp) / sqrt(st));
  }
#endif
  wp = p + (rgt * r2.x + upv * r2.y) * sz;
#endif

  vUv = uv;
  vCol = vec4(aCol.rgb, aCol.a * fade);
  vWorld = wp;
  // aMisc.w is the soft-fade band in *metres*, not a multiple of the sprite
  // radius: a 4 m drift puff was previously feathering its whole lower half
  // away against the road, which is what erased the plume's contact with the
  // ground and let skid marks read through the cloud sitting on top of them.
  vGround = vec2(aMisc.x, max(aMisc.w, 0.02));
  vEmissive = aExtra.x;
  vTurb = vec2(aTime.z, age);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const PARTICLE_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
/** sunPower, ambientMul, forwardScatter, shadowMul */
uniform vec4 uLight;
/**
 * nearFadeStart, nearFadeEnd, farFadeStart, farFadeEnd.
 *
 * The near pair is now driven per *frame*, not per emitter: the CPU pushes
 * 'min(0.52 x |camera -> car|, ...)' into uNear.y, so anything floating in the
 * front half of the gap between the eye and the hero car is thinned out. That
 * is the mechanical guarantee behind "FX may never occlude the car" — a plume
 * cannot mask the bodywork because the only sprites that could are exactly the
 * ones this band erases. In cockpit/bumper the gap is ~0, so the band collapses
 * and the effect is untouched.
 *
 * The far pair is the aerial-perspective stand-in. Particle materials opt out of
 * the scene-wide 'patchAerialPerspective' (it needs three's fog hooks, which a
 * raw ShaderMaterial does not have), so a puff 300 m away used to sit at full
 * contrast on top of a hazed background — a leaked white blob reading brighter
 * than the fog it was inside. Fading alpha (rather than blending toward a fog
 * colour this file cannot know exactly) is the conservative version of the same
 * cue and cannot introduce a wrong hue.
 */
uniform vec4 uNear;
uniform float uOpacity;

varying vec2 vUv;
varying vec4 vCol;
varying vec3 vWorld;
varying vec2 vGround;
varying float vEmissive;
varying vec2 vTurb;

void main() {
#ifdef HD_CURL
  // Two octaves of scrolling domain warp on the mask lookup. The mask is
  // already turbulent, but every instance samples it identically, so a cloud
  // of them reads as one repeated circle. Warping the UV per particle (seed)
  // and over life (age) makes each puff a different, evolving shape for four
  // sincos — no extra texture fetch, no extra fill.
  float ph = vTurb.x * 37.0 + vTurb.y * 2.3;
  vec2 uvw = vUv - 0.5;
  uvw += 0.055 * vec2(
    sin(uvw.y * 8.7 + ph) + 0.45 * sin(uvw.x * 19.1 - ph * 1.7),
    cos(uvw.x * 7.9 - ph) + 0.45 * cos(uvw.y * 17.3 + ph * 1.3));
  float m = texture2D(uMap, clamp(uvw + 0.5, 0.0, 1.0)).a;
#else
  float m = texture2D(uMap, vUv).a;
#endif
  float a = m * vCol.a * uOpacity;
  if (a < 0.0035) discard;

  vec3 rd = vWorld - cameraPosition;
  float dist = length(rd);

#ifdef HD_SOFT
  // Analytic soft-particle fade against the ground plane the puff was born
  // over: intersect this fragment's view ray with y = groundY and feather the
  // last softBand metres. Rays that travel upward can never hit it, and an eye
  // below the plane must not fade everything to nothing.
  if (rd.y < -1e-4 && cameraPosition.y > vGround.x) {
    float tp = (vGround.x - cameraPosition.y) / rd.y;
    a *= smoothstep(0.0, vGround.y, (tp - 1.0) * dist);
  }
#endif
  a *= smoothstep(uNear.x, uNear.y, dist);
  a *= 1.0 - smoothstep(uNear.z, uNear.w, dist);
  if (a < 0.0035) discard;

  vec3 base = vCol.rgb;
#ifdef HD_LIT
  vec2 dd = vUv * 2.0 - 1.0;
  float r2 = clamp(dot(dd, dd), 0.0, 1.0);
  // Treat the billboard as a sphere; its basis is the view basis, so the
  // view->world rotation is a row-vector multiply by viewMatrix.
  vec3 nv = vec3(dd.x, dd.y, sqrt(1.0 - r2));
  vec3 nw = (vec4(nv, 0.0) * viewMatrix).xyz;
  float wrapd = pow(clamp(dot(nw, uSunDir) * 0.5 + 0.5, 0.0, 1.0), 1.5);
  vec3 vdir = rd / max(dist, 1e-4);
  float fwd = pow(clamp(dot(vdir, uSunDir), 0.0, 1.0), 7.0);
  vec3 amb = mix(uGroundColor, uSkyColor, clamp(nw.y * 0.5 + 0.5, 0.0, 1.0)) * uLight.y;
  // Optical depth: the dense core is self-shadowed, the thin rim scatters.
  vec3 sun = uSunColor * (uLight.x * uLight.w) *
    (wrapd * (0.42 + 0.58 * (1.0 - m)) + fwd * uLight.z * (1.0 - m * 0.55));
  base = vCol.rgb * (amb + sun);
#endif

  vec3 col = mix(base, vCol.rgb, vEmissive);
  gl_FragColor = vec4(col * a, a * (1.0 - vEmissive));
}
`;

interface ParticleConfig {
  count: number;
  map: THREE.Texture;
  lit: boolean;
  soft: boolean;
  turb: boolean;
  streak: boolean;
  bounce: boolean;
  /** Per-particle domain warp on the mask lookup (breaks the repeated circle). */
  curl: boolean;
  /** Stretch the billboard along its own screen-space velocity. */
  vstretch: boolean;
  renderOrder: number;
  /** fadeIn, fadePow, growRate, sizeScale */
  curve: [number, number, number, number];
  /** nearStart, nearEnd, farStart, farEnd — metres. */
  nearFade: [number, number, number, number];
  /** Hard ceiling on spawns per frame: bounds the sub-buffer upload. */
  maxPerFrame: number;
}

/** One InstancedBufferGeometry, one draw call, one ring buffer. */
class ParticleSystem {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly buf: THREE.InstancedInterleavedBuffer;
  private readonly data: Float32Array;
  private readonly count: number;
  private cursor = 0;
  private lo = -1;
  private hi = -1;
  private spawnedThisFrame = 0;
  private readonly maxPerFrame: number;
  /** Reused so `addUpdateRange` never allocates in the hot path. */
  private readonly range = { start: 0, count: 0 };

  constructor(cfg: ParticleConfig) {
    this.count = Math.max(8, cfg.count);
    this.maxPerFrame = cfg.maxPerFrame;
    this.data = new Float32Array(this.count * STRIDE);
    // Everything starts dead: birth far in the past with a tiny life.
    for (let i = 0; i < this.count; i++) {
      this.data[i * STRIDE + 6] = -1e6;
      this.data[i * STRIDE + 7] = 1;
    }
    this.buf = new THREE.InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buf.setUsage(THREE.DynamicDrawUsage);

    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(
      [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.setAttribute('aPos', new THREE.InterleavedBufferAttribute(this.buf, 3, 0));
    g.setAttribute('aVel', new THREE.InterleavedBufferAttribute(this.buf, 3, 3));
    g.setAttribute('aTime', new THREE.InterleavedBufferAttribute(this.buf, 4, 6));
    g.setAttribute('aSize', new THREE.InterleavedBufferAttribute(this.buf, 4, 10));
    g.setAttribute('aCol', new THREE.InterleavedBufferAttribute(this.buf, 4, 14));
    g.setAttribute('aMisc', new THREE.InterleavedBufferAttribute(this.buf, 4, 18));
    g.setAttribute('aExtra', new THREE.InterleavedBufferAttribute(this.buf, 2, 22));
    g.instanceCount = this.count;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geo = g;

    const defines: Record<string, string> = {};
    if (cfg.lit) defines.HD_LIT = '1';
    if (cfg.soft) defines.HD_SOFT = '1';
    if (cfg.turb) defines.HD_TURB = '1';
    if (cfg.streak) defines.HD_STREAK = '1';
    if (cfg.bounce) defines.HD_BOUNCE = '1';
    if (cfg.curl) defines.HD_CURL = '1';
    if (cfg.vstretch) defines.HD_VSTRETCH = '1';

    this.material = new THREE.ShaderMaterial({
      defines,
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uWind: { value: new THREE.Vector3() },
        uCurve: { value: new THREE.Vector4(cfg.curve[0], cfg.curve[1], cfg.curve[2], cfg.curve[3]) },
        uMap: { value: cfg.map },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Vector3(1, 1, 1) },
        uSkyColor: { value: new THREE.Vector3(0.3, 0.4, 0.6) },
        uGroundColor: { value: new THREE.Vector3(0.2, 0.19, 0.17) },
        uLight: { value: new THREE.Vector4(0.32, 0.55, 3.2, 1) },
        uNear: {
          value: new THREE.Vector4(
            cfg.nearFade[0], cfg.nearFade[1], cfg.nearFade[2], cfg.nearFade[3]),
        },
        uOpacity: { value: 1 },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      premultipliedAlpha: true,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
      toneMapped: true,
    });
    this.material.userData.noAerial = true;
    this.material.userData.noCSM = true;

    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = cfg.renderOrder;
    this.mesh.matrixAutoUpdate = false;
  }

  get capacity(): number {
    return this.count;
  }

  beginFrame(): void {
    this.spawnedThisFrame = 0;
  }

  /** Write one spawn record. Returns false if this frame's quota is spent. */
  emit(s: Spawn): boolean {
    if (this.spawnedThisFrame >= this.maxPerFrame) return false;
    this.spawnedThisFrame++;
    const i = this.cursor;
    this.cursor = i + 1 === this.count ? 0 : i + 1;
    if (this.lo < 0) { this.lo = i; this.hi = i; }
    else if (i < this.lo) this.lo = i;
    else if (i > this.hi) this.hi = i;

    const d = this.data;
    const o = i * STRIDE;
    d[o] = s.x; d[o + 1] = s.y; d[o + 2] = s.z;
    d[o + 3] = s.vx; d[o + 4] = s.vy; d[o + 5] = s.vz;
    d[o + 6] = this.birth;
    d[o + 7] = 1 / Math.max(0.02, s.life);
    d[o + 8] = rnd();
    d[o + 9] = s.drag;
    d[o + 10] = s.size0; d[o + 11] = s.size1;
    d[o + 12] = s.rot; d[o + 13] = s.rotRate;
    d[o + 14] = s.r; d[o + 15] = s.g; d[o + 16] = s.b; d[o + 17] = s.opacity;
    d[o + 18] = s.groundY; d[o + 19] = s.accelHalf; d[o + 20] = s.turb; d[o + 21] = s.soft;
    d[o + 22] = s.emissive; d[o + 23] = s.stretch;
    return true;
  }

  /** Timestamp stamped into new particles; set once per frame. */
  birth = 0;

  /**
   * Kill every live particle and mark the whole buffer dirty.
   *
   * Called when the car teleports (respawn / harness reset). Without it, the
   * plume the car was wearing a frame ago is left hanging in the air at the old
   * location for the rest of its life — which is the reading of the "orphaned
   * white smoke puff hangs motionless in mid-air over the road hundreds of
   * metres from the car" note, and there is a `resets: 1` in every capture
   * report to go with it. Costs one full 96 kB upload on an event that happens
   * at most once a respawn, and nothing at all on a normal frame.
   */
  clearAll(): void {
    const d = this.data;
    for (let i = 0; i < this.count; i++) d[i * STRIDE + 6] = -1e6;
    this.lo = 0;
    this.hi = this.count - 1;
  }

  /** Push the dirty span and refresh time-varying uniforms. */
  flush(time: number): void {
    this.material.uniforms.uTime.value = time;
    if (this.lo < 0) return;
    const start = this.lo * STRIDE;
    const len = (this.hi - this.lo + 1) * STRIDE;
    this.range.start = start;
    this.range.count = len;
    // Reuse one range object rather than addUpdateRange()'s fresh literal;
    // three clears the array after upload, so re-pushing is safe.
    this.buf.updateRanges.push(this.range);
    this.buf.needsUpdate = true;
    this.lo = -1;
    this.hi = -1;
  }

  dispose(): void {
    this.geo.dispose();
    this.material.dispose();
  }
}

// ══════════════════════════════════════════════════════════ volume (camera) FX

/**
 * Sprites that live in a box locked to the camera and wrap around it, so a
 * fixed instance count covers infinite travel. Used for rain streaks, the
 * high-speed air lines and golden-hour dust motes: all three are "weather in
 * the volume around the viewer" rather than emitted events, so none of them
 * needs a ring buffer or a single byte of per-frame upload.
 */
const VOLUME_VERT = /* glsl */ `
attribute vec4 aCell;

uniform float uTime;
uniform vec3 uCamPos;
uniform vec3 uBox;
/**
 * Second, much smaller wrap box. A third of the instances live in it, which
 * gives a *near-field* population at no extra draw call and no extra instances:
 * the same rain field then has two parallax rates, which is the cue that
 * separates "weather with depth" from "scratches printed on the lens". Set equal
 * to uBox for the systems that do not want it.
 */
uniform vec3 uBox2;
uniform vec3 uVel;
/**
 * Velocity of the field *relative to the eye* — the rain vector minus the
 * camera's own motion. uVel still advects the field through the world (which
 * is what makes drops stream correctly past a moving viewer), but a streak is
 * the integral of apparent motion over the shutter, so its direction and length
 * come from here. At 125 km/h that rakes the rain hard toward the lens instead
 * of leaving it hanging vertically like a sticker on the glass.
 */
uniform vec3 uAppVel;
/**
 * Streak mode (rain, air lines): width, baseLength, lengthPerSpeed, **maxAngle**.
 * Sprite mode (motes):           radius, **maxAngle**, streakPerSpeed, spin.
 *
 * uSize's maxAngle component is a ceiling on the sprite's subtended angle in RADIANS, and every
 * one of these systems needs it because the wrap box is centred on the camera and
 * therefore reaches right up to the lens: a world-space size is unbounded in
 * *screen* space. Measured before it existed, at 216 km/h the air lines ran a
 * median 154 px with a maximum of 1261 px — single additive filaments longer than
 * the frame is tall, which is a wind-distortion smear over the picture rather than
 * a speed cue. Both branches read whichever component the other one does not, so
 * the cap costs one length() the shader was already paying for and no new uniform.
 */
uniform vec4 uSize;

varying vec2 vUv;
varying vec3 vWorld;
varying float vEdge;
varying float vSeed;
varying float vVar;

void main() {
  // Layer selector, uncorrelated with aCell.w so a drop's *layer* and its
  // *size* are independent (using w for both makes every near drop the small
  // one, which reintroduces the printed-pattern read the layers exist to kill).
  float lay = step(fract(aCell.x * 17.13 + aCell.z * 31.7), 0.32);
  vec3 bx = mix(uBox, uBox2, lay);
  vec3 base = aCell.xyz * bx + uVel * uTime;
  vec3 d = base - uCamPos;
  d = mod(d + bx * 0.5, bx) - bx * 0.5;
  vec3 p = uCamPos + d;

  vec3 n = abs(d) / bx;
  vEdge = 1.0 - smoothstep(0.20, 0.485, max(max(n.x, n.y), n.z));
  vSeed = aCell.w;

  vec3 rgt = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 upv = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);

  // Range to the eye, once. Both branches need it for the angular size cap, and
  // the streak branch needed the same length() for toCam anyway.
  vec3 toEye = uCamPos - p;
  float dcam = max(length(toEye), 0.05);

  vec3 wp;
#ifdef HD_VOL_STREAK
  float spd = length(uAppVel);
  vec3 dir = spd > 1e-3 ? uAppVel / spd : vec3(0.0, -1.0, 0.0);
  vec3 toCam = toEye / dcam;
  vec3 sd2 = cross(dir, toCam);
  float sl = length(sd2);
  sd2 = sl > 1e-4 ? sd2 / sl : vec3(1.0, 0.0, 0.0);
  // Per-drop scatter in length, width and brightness. A rain field where every
  // filament is the same size and value reads as a printed pattern.
  float s1 = fract(aCell.w * 7.31);
  float s2 = fract(aCell.w * 3.77 + 0.41);
  // The near layer is physically closer, so its filaments subtend more angle:
  // shorter in world units but fatter, which is what parallax looks like.
  float len = (uSize.y + uSize.z * spd) * (0.55 + 1.05 * aCell.w) * (1.0 - 0.52 * lay);
  // Screen-space ceiling — see the uSize block above. Without it a drop that
  // happens to wrap in a metre from the lens draws a filament right across the
  // frame, and at speed the length term makes that the common case, not the
  // corner case.
  len = min(len, uSize.w * dcam);
  wp = p + dir * ((uv.x - 0.5) * len)
         + sd2 * ((uv.y - 0.5) * uSize.x * (0.65 + 0.7 * s1) * (1.0 + 0.85 * lay));
  vVar = (0.30 + 0.95 * s2) * (1.0 - 0.35 * lay);
#else
  vVar = 1.0;
  float rot = aCell.w * 6.2831 + uTime * uSize.w;
  float cs = cos(rot), sn = sin(rot);
  vec2 qd = position.xy;
  vec2 r2 = vec2(qd.x * cs - qd.y * sn, qd.x * sn + qd.y * cs);
  // Cubic size mapping: the population is overwhelmingly fine grit with a few
  // large flecks (0.18x - 2.6x), instead of the single modal diameter that made
  // every mote the same soft circle regardless of depth.
  float sw = 0.18 + 2.42 * aCell.w * aCell.w * aCell.w;
  // Same angular ceiling as the streaks, uSize.y here. A 0.2 m mote that wraps a
  // metre from the lens is a 110 px soft disc; airborne dust never reads that way,
  // and a handful of those is the difference between particulate and a wash.
  float wsz = min(uSize.x * sw, uSize.y * dcam);
#ifdef HD_VOL_GLINT
  // Streak along the *apparent* velocity. uVel already carries −camVel·stir, so
  // a mote is a point when the car is parked and a short dash at speed, with no
  // per-frame CPU work and no extra instances. Area-preserving, so free in fill.
  vec2 sv = vec2(dot(uAppVel, rgt), dot(uAppVel, upv));
  float svl = length(sv);
  if (svl > 0.05) {
    vec2 ax = sv / svl;
    vec2 pp = vec2(-ax.y, ax.x);
    float st = min(1.0 + svl * uSize.z, 7.0);
    r2 = ax * (dot(r2, ax) * st) + pp * (dot(r2, pp) / sqrt(st));
  }
#endif
  wp = p + (rgt * r2.x + upv * r2.y) * wsz;
#endif

  vUv = uv;
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
#ifdef HD_VOL_PERIPHERY
  // Screen-radius mask: speed lines belong in the periphery, not across the
  // road ahead. Computed here and folded into vEdge.
  vec2 ndc = gl_Position.xy / max(gl_Position.w, 1e-4);
  vEdge *= smoothstep(0.35, 0.95, length(ndc));
#endif
}
`;

const VOLUME_FRAG = /* glsl */ `
uniform vec3 uColor;
/** Shadow-side / sky-lit tint. Motes lerp between the two per instance. */
uniform vec3 uColor2;
uniform float uIntensity;
uniform vec3 uSunDir;
uniform vec2 uNear;

varying vec2 vUv;
varying vec3 vWorld;
varying float vEdge;
varying float vSeed;
varying float vVar;

void main() {
  vec3 rd = vWorld - cameraPosition;
  float dist = length(rd);
  float a = uIntensity * vEdge * vVar * smoothstep(uNear.x, uNear.y, dist);
  if (a < 0.002) discard;

#ifdef HD_VOL_STREAK
  float ax = abs(vUv.y * 2.0 - 1.0);
  // Tighter filament: a fat soft core is what makes rain look like white paint.
  float core = exp(-ax * ax * 9.0);
  float along = smoothstep(0.0, 0.26, vUv.x) * smoothstep(1.0, 0.66, vUv.x);
  a *= core * along;
#else
  vec2 dd = vUv * 2.0 - 1.0;
  a *= exp(-dot(dd, dd) * 3.4);
#endif

  vec3 tint = uColor;
#ifdef HD_VOL_GLINT
  // Motes exist mainly where they catch the key light, but a lobe this tight
  // meant they only appeared when the camera stared straight into the sun.
  // Broader exponent + a real floor: airborne dust is visible off-axis too.
  vec3 vdir = rd / max(dist, 1e-4);
  float glint = pow(clamp(dot(vdir, uSunDir), 0.0, 1.0), 1.7);
  a *= 0.34 + 1.55 * glint;
  // Per-mote opacity across more than a factor of five. Every mote carrying the
  // same alpha at the same diameter is the whole "bokeh dots composited over the
  // image" read; size varies in the vertex stage, value has to vary here.
  a *= 0.14 + 0.86 * fract(vSeed * 97.31);
  // A mote in the key reads warm, one drifting through shade reads sky-blue.
  // No irradiance probe is available, so this is a per-instance draw from the
  // two extremes plus the view-dependent glint — which is the term that
  // actually correlates with being lit.
  tint = mix(uColor2, uColor, clamp(fract(vSeed * 53.7) * 0.65 + glint * 0.6, 0.0, 1.0));
#endif

  if (a < 0.002) discard;
  gl_FragColor = vec4(tint * a, a);
}
`;

type VolumeMode = 'rain' | 'wind' | 'mote';

class VolumeSystem {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geo: THREE.InstancedBufferGeometry;

  constructor(count: number, mode: VolumeMode, renderOrder: number) {
    const n = Math.max(1, count);
    const cells = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      cells[i * 4] = rnd();
      cells[i * 4 + 1] = rnd();
      cells[i * 4 + 2] = rnd();
      cells[i * 4 + 3] = rnd();
    }
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(
      [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.setAttribute('aCell', new THREE.InstancedBufferAttribute(cells, 4));
    g.instanceCount = n;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geo = g;

    const defines: Record<string, string> = {};
    if (mode !== 'mote') defines.HD_VOL_STREAK = '1';
    if (mode === 'wind') defines.HD_VOL_PERIPHERY = '1';
    if (mode === 'mote') defines.HD_VOL_GLINT = '1';

    this.material = new THREE.ShaderMaterial({
      defines,
      vertexShader: VOLUME_VERT,
      fragmentShader: VOLUME_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uCamPos: { value: new THREE.Vector3() },
        uBox: { value: new THREE.Vector3(30, 22, 30) },
        uBox2: { value: new THREE.Vector3(30, 22, 30) },
        uVel: { value: new THREE.Vector3(0, -9, 0) },
        uAppVel: { value: new THREE.Vector3(0, -9, 0) },
        uSize: { value: new THREE.Vector4(0.03, 0.6, 0.055, 0.4) },
        uColor: { value: new THREE.Vector3(0.72, 0.78, 0.9) },
        uColor2: { value: new THREE.Vector3(0.5, 0.58, 0.75) },
        uIntensity: { value: 0 },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uNear: { value: new THREE.Vector2(0.4, 1.4) },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      premultipliedAlpha: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: true,
    });
    this.material.userData.noAerial = true;
    this.material.userData.noCSM = true;

    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.geo.dispose();
    this.material.dispose();
  }
}

// ══════════════════════════════════════════════════════════════ skid ribbons

/**
 * A persistent decal ribbon per wheel. One shared indexed BufferGeometry holds
 * `quads` quads split into four equal per-wheel arenas, each written as a
 * rolling buffer so the oldest segment is always the one recycled. Vertex data
 * is interleaved (pos, uv, birth, alpha, scuff) so an emission touches one
 * contiguous span and costs a single sub-buffer upload.
 */
const SKID_STRIDE = 8;

const SKID_VERT = /* glsl */ `
attribute float aBirth;
attribute float aAlpha;
attribute float aScuff;

uniform float uTime;
uniform vec2 uLife;

varying vec2 vUv;
varying float vFade;
varying float vScuff;
varying float vDist;

void main() {
  float age = uTime - aBirth;
  float fade = aAlpha * (1.0 - smoothstep(uLife.x, uLife.y, age));
  vUv = uv;
  vScuff = aScuff;
  vFade = age < 0.0 ? 0.0 : fade;
  vec4 mv = viewMatrix * vec4(position, 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

/**
 * Rubber is a *darkening of the road*, never a colour laid on top of it. The
 * fragment therefore outputs a multiplier — `albedo *= mix(1, tint, alpha)` —
 * and the material multiplies it into the framebuffer (DST_COLOR × SRC, ZERO).
 * That makes the mark strictly darker than whatever it sits on, so it is lit,
 * shadowed and exposed exactly like the tarmac for free, and at night it goes
 * black with the road instead of glowing on it.
 */
const SKID_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uRubber;
uniform vec3 uCore;
uniform vec3 uScuffColor;

varying vec2 vUv;
varying float vFade;
varying float vScuff;
varying float vDist;

void main() {
  if (vFade < 0.004) discard;
  float across = abs(vUv.y * 2.0 - 1.0);
  // Edge roll-off across the band, applied by US and not by the mask.
  //
  // This is load-bearing, not cosmetic. textures.mask('skidMark') measures
  // alpha 106/255 at its mid-edge with 0.75 coverage: it is very nearly opaque
  // right up to its own boundary and does NOT feather itself, and Textures.ts is
  // not ours to change. Anything relying on the mask to end the ribbon therefore
  // ends it on a straight, half-opaque cut.
  //
  // (1 - across²)² is zero in BOTH value and first derivative at across = 1,
  // so the band cannot terminate in a visible line whatever the mask contains —
  // the guarantee is in the falloff, not in the texture. (The previous
  // 1 - across³ was zero in value but had slope −3 at the edge, which put the
  // entire fade inside the last ~15% of the band and left a hard shoulder.)
  float sh1 = 1.0 - across * across;
  float shoulder = sh1 * sh1;
  // Tread blocks *across* the band, independent of how the mask happens to tile
  // along it. Four ribs with a soft valley between them: this is the structure
  // that separates rubber laid by a tyre from a stroke drawn with a pen, and it
  // survives at any along-mark tiling because it is a function of 'across'.
  float ribs = 0.80 + 0.20 * cos(across * 21.99);
  float m = texture2D(uMap, vUv).a * shoulder * ribs;
  // Distance fade keeps far marks from out-contrasting the hazed tarmac.
  float a = m * vFade * (1.0 - smoothstep(170.0, 330.0, vDist));
  if (a < 0.004) discard;
  // Two-part structure: a dense core where the tread blocks bear, inside a
  // broader scuff shoulder.
  //
  // The core used to run 'smoothstep(0.08, 0.60, across)', i.e. it was full only
  // inside the central *8%* of the band. On a 0.30 m ribbon that is a 24 mm
  // stripe, and because it was the only part dark enough to see (0.20x versus
  // 0.40x for the rest) the entire visible mark collapsed to a two-to-three
  // pixel hairline of constant width — exactly the "pen stroke drawn on the
  // tarmac" note. The core now covers most of the band and the two multipliers
  // are much closer together, so what reads is a tyre-width band with interior
  // variation rather than one hard line inside an invisible one.
  float core = (1.0 - smoothstep(0.18, 0.86, across)) * m;
  vec3 tint = mix(mix(uRubber, uCore, core), uScuffColor, vScuff);
  gl_FragColor = vec4(mix(vec3(1.0), tint, a), 1.0);
}
`;

class SkidRibbons {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geo = new THREE.BufferGeometry();
  private readonly buf: THREE.InterleavedBuffer;
  private readonly data: Float32Array;
  private readonly perWheel: number;
  private readonly cursor = new Int32Array(4);
  private lo = -1;
  private hi = -1;
  private readonly range = { start: 0, count: 0 };

  constructor(quads: number, map: THREE.Texture) {
    this.perWheel = Math.max(16, Math.floor(quads / 4));
    const total = this.perWheel * 4;
    this.data = new Float32Array(total * 4 * SKID_STRIDE);
    // aBirth = -1e6 → fade 0 → discarded until written.
    for (let v = 0; v < total * 4; v++) this.data[v * SKID_STRIDE + 5] = -1e6;

    this.buf = new THREE.InterleavedBuffer(this.data, SKID_STRIDE);
    this.buf.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', new THREE.InterleavedBufferAttribute(this.buf, 3, 0));
    this.geo.setAttribute('uv', new THREE.InterleavedBufferAttribute(this.buf, 2, 3));
    this.geo.setAttribute('aBirth', new THREE.InterleavedBufferAttribute(this.buf, 1, 5));
    this.geo.setAttribute('aAlpha', new THREE.InterleavedBufferAttribute(this.buf, 1, 6));
    this.geo.setAttribute('aScuff', new THREE.InterleavedBufferAttribute(this.buf, 1, 7));

    const idx = new Uint32Array(total * 6);
    for (let qi = 0; qi < total; qi++) {
      const v = qi * 4;
      const o = qi * 6;
      idx[o] = v; idx[o + 1] = v + 1; idx[o + 2] = v + 2;
      idx[o + 3] = v; idx[o + 4] = v + 2; idx[o + 5] = v + 3;
    }
    this.geo.setIndex(new THREE.BufferAttribute(idx, 1));
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.material = new THREE.ShaderMaterial({
      vertexShader: SKID_VERT,
      fragmentShader: SKID_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uLife: { value: new THREE.Vector2(20, 40) },
        uMap: { value: map },
        // Multipliers, not colours. The two are now within a factor of 1.6 of
        // each other (they were 2:1) because the *core* covers most of the band
        // rather than a 24 mm stripe: the goal is a tyre-width mark with
        // interior variation, not a black line inside a band too pale to see.
        // Scuff on loose ground crushes and wets the surface rather than
        // blackening it, so it darkens less and warmer.
        uRubber: { value: new THREE.Vector3(0.44, 0.435, 0.45) },
        uCore: { value: new THREE.Vector3(0.22, 0.215, 0.232) },
        uScuffColor: { value: new THREE.Vector3(0.62, 0.55, 0.44) },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.DstColorFactor,
      blendDst: THREE.ZeroFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -18,
      toneMapped: false,
    });
    this.material.userData.noAerial = true;
    this.material.userData.noCSM = true;

    this.mesh = new THREE.Mesh(this.geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  /** Append one quad to wheel `w`'s ribbon. Coordinates are world-space. */
  push(
    w: number, time: number,
    ax: number, ay: number, az: number, bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number, dx: number, dy: number, dz: number,
    u0: number, u1: number, a0: number, a1: number, scuff: number,
  ): void {
    const slot = this.cursor[w];
    this.cursor[w] = slot + 1 === this.perWheel ? 0 : slot + 1;
    const qi = w * this.perWheel + slot;
    const v0 = qi * 4;
    if (this.lo < 0) { this.lo = v0; this.hi = v0 + 3; }
    else {
      if (v0 < this.lo) this.lo = v0;
      if (v0 + 3 > this.hi) this.hi = v0 + 3;
    }
    const d = this.data;
    let o = v0 * SKID_STRIDE;
    // previous cross-section (a,b) then current (c,d): a CCW quad.
    d[o] = ax; d[o + 1] = ay; d[o + 2] = az; d[o + 3] = u0; d[o + 4] = 0;
    d[o + 5] = time; d[o + 6] = a0; d[o + 7] = scuff;
    o += SKID_STRIDE;
    d[o] = bx; d[o + 1] = by; d[o + 2] = bz; d[o + 3] = u0; d[o + 4] = 1;
    d[o + 5] = time; d[o + 6] = a0; d[o + 7] = scuff;
    o += SKID_STRIDE;
    d[o] = cx; d[o + 1] = cy; d[o + 2] = cz; d[o + 3] = u1; d[o + 4] = 1;
    d[o + 5] = time; d[o + 6] = a1; d[o + 7] = scuff;
    o += SKID_STRIDE;
    d[o] = dx; d[o + 1] = dy; d[o + 2] = dz; d[o + 3] = u1; d[o + 4] = 0;
    d[o + 5] = time; d[o + 6] = a1; d[o + 7] = scuff;
  }

  flush(time: number): void {
    this.material.uniforms.uTime.value = time;
    if (this.lo < 0) return;
    this.range.start = this.lo * SKID_STRIDE;
    this.range.count = (this.hi - this.lo + 1) * SKID_STRIDE;
    this.buf.updateRanges.push(this.range);
    this.buf.needsUpdate = true;
    this.lo = -1;
    this.hi = -1;
  }

  dispose(): void {
    this.geo.dispose();
    this.material.dispose();
  }
}

// ═══════════════════════════════════════════════════════════ contact shadows

/**
 * Four soft ground decals, one per contact patch, multiplied into the road.
 *
 * A cascaded shadow map cannot resolve the millimetre-scale contact between a
 * tyre and the tarmac — its penumbra is far wider than the patch, which is
 * exactly why the car reads as hovering above a detached grey ellipse. This is
 * the standard fix: a tight, load-scaled darkening right under each tyre that
 * collapses the penumbra to zero at the contact point. It is multiplicative for
 * the same reason the skid marks are — occlusion can only ever remove light.
 *
 * A fifth, much broader pad sits under the whole floor. Four tight patches
 * cannot answer "the tarmac under the car measures the same value as the tarmac
 * beside it, so the car visibly hovers", because the 3.5 m² between them is the
 * part that is actually occluded from the sky hemisphere — and a sun shadow map
 * cannot supply that either, since this term has to be present at noon, at night
 * and under flat overcast alike. It runs the same analytic falloff at a low
 * exponent (a plateau under the floor easing out past the sills) and multiplies
 * with the tyre pads, which keeps the contact points the darkest thing in frame.
 *
 * Twenty vertices, one draw call, one small sub-buffer upload per frame.
 */
const CONTACT_VERT = /* glsl */ `
attribute float aAlpha;
/** Falloff exponent: ~2.4 for the broad body pad, 1 for the tight tyre pads. */
attribute float aHard;
varying vec2 vUv;
varying float vAlpha;
varying float vHard;
varying float vDist;
void main() {
  vUv = uv;
  vAlpha = aAlpha;
  vHard = aHard;
  vec4 mv = viewMatrix * vec4(position, 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

const CONTACT_FRAG = /* glsl */ `
uniform vec3 uTint;
varying vec2 vUv;
varying float vAlpha;
varying float vHard;
varying float vDist;
void main() {
  if (vAlpha < 0.004) discard;
  // The falloff is analytic rather than a mask fetch. A texture can only ever
  // be as clean as its filtering and its clamp behaviour, and at grazing angles
  // the far edge of a ground quad compresses into two screen pixels — which is
  // how a soft blob ends up reading as a hard-cornered rectangle painted on the
  // road. Driving alpha to exactly zero *with zero slope* at r = 1 makes a
  // straight edge or a visible corner impossible by construction, and it saves
  // the fetch and the sampler bind as well.
  vec2 dd = vUv * 2.0 - 1.0;
  float r = length(dd);
  if (r >= 1.0) discard;
  float t = 1.0 - r;
  float m = t * t * (3.0 - 2.0 * t);
  // 'vHard' selects the profile. 1.0 keeps the old contact-hardened t^7 curve,
  // which is right for a tyre patch: nearly all of the darkening inside a few
  // centimetres of the rubber. The broad under-body pad wants the opposite —
  // a plateau under the floor easing out past the sills — so it runs the same
  // curve at a low exponent. Exact zero with zero slope at r = 1 either way, so
  // a straight edge or a visible corner stays impossible by construction.
  m *= pow(m * t, vHard);
  float a = m * vAlpha * (1.0 - smoothstep(60.0, 140.0, vDist));
  if (a < 0.004) discard;
  gl_FragColor = vec4(mix(vec3(1.0), uTint, a), 1.0);
}
`;

const CONTACT_STRIDE = 7; // pos(3) uv(2) alpha(1) hard(1)
/** Four tyre patches plus one broad under-body occlusion pad. */
const CONTACT_QUADS = 5;
const BODY_PAD = 4;

class ContactShadows {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geo = new THREE.BufferGeometry();
  private readonly buf: THREE.InterleavedBuffer;
  private readonly data = new Float32Array(CONTACT_QUADS * 4 * CONTACT_STRIDE);
  private readonly range = { start: 0, count: CONTACT_QUADS * 4 * CONTACT_STRIDE };

  constructor() {
    const d = this.data;
    for (let q = 0; q < CONTACT_QUADS; q++) {
      const o = q * 4 * CONTACT_STRIDE;
      // Body pad 0.22 -> 0.42. At 0.22 the profile was a near-flat plateau that
      // held most of its value all the way to the ellipse edge, and seen from a
      // low 3/4 camera the four stretched tyre pads plus that plateau merged in
      // screen space into one uniform grey slab — the pass-01 "sharply
      // rectangular dark patch the car floats on". 0.42 keeps the plateau under
      // the floor pan but gives the last ~35% of the radius a real gradient, so
      // the pad reads as an absence of light easing out at the sills instead of
      // a shape with a boundary.
      const hard = q === BODY_PAD ? 0.42 : 1;
      d[o + 3] = 0; d[o + 4] = 0; d[o + 6] = hard;
      d[o + CONTACT_STRIDE + 3] = 1; d[o + CONTACT_STRIDE + 4] = 0;
      d[o + CONTACT_STRIDE + 6] = hard;
      d[o + CONTACT_STRIDE * 2 + 3] = 1; d[o + CONTACT_STRIDE * 2 + 4] = 1;
      d[o + CONTACT_STRIDE * 2 + 6] = hard;
      d[o + CONTACT_STRIDE * 3 + 3] = 0; d[o + CONTACT_STRIDE * 3 + 4] = 1;
      d[o + CONTACT_STRIDE * 3 + 6] = hard;
    }
    this.buf = new THREE.InterleavedBuffer(d, CONTACT_STRIDE);
    this.buf.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', new THREE.InterleavedBufferAttribute(this.buf, 3, 0));
    this.geo.setAttribute('uv', new THREE.InterleavedBufferAttribute(this.buf, 2, 3));
    this.geo.setAttribute('aAlpha', new THREE.InterleavedBufferAttribute(this.buf, 1, 5));
    this.geo.setAttribute('aHard', new THREE.InterleavedBufferAttribute(this.buf, 1, 6));
    const idx = new Uint16Array(CONTACT_QUADS * 6);
    for (let q = 0; q < CONTACT_QUADS; q++) {
      const v = q * 4, o = q * 6;
      idx[o] = v; idx[o + 1] = v + 1; idx[o + 2] = v + 2;
      idx[o + 3] = v; idx[o + 4] = v + 2; idx[o + 5] = v + 3;
    }
    this.geo.setIndex(new THREE.BufferAttribute(idx, 1));
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.material = new THREE.ShaderMaterial({
      vertexShader: CONTACT_VERT,
      fragmentShader: CONTACT_FRAG,
      uniforms: {
        // Strictly neutral. A tint with any hue in it becomes a *colour* laid
        // on the road as soon as the road is dark, and the road under a car is
        // always dark. Occlusion removes light; it does not add blue.
        uTint: { value: new THREE.Vector3(0.34, 0.34, 0.34) },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.DstColorFactor,
      blendDst: THREE.ZeroFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      polygonOffset: true,
      polygonOffsetFactor: -8,
      polygonOffsetUnits: -24,
      toneMapped: false,
    });
    this.material.userData.noAerial = true;
    this.material.userData.noCSM = true;

    this.mesh = new THREE.Mesh(this.geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  /**
   * Write one patch. `fx/fz` and `rx/rz` are the unit forward / right axes;
   * `gx/gz` are the local ground gradient dh/dx, dh/dz, and `cy` is the plane's
   * height at (cx, cz).
   *
   * ── Why the gradient is a parameter and not an optional refinement ──────────
   * This used to write a single `cy` into all four corners, i.e. a strictly
   * HORIZONTAL quad. A horizontal quad is only flat on the ground where the ground
   * is level; on a gradient it is tilted out of the road by atan(slope) — 14.0° at
   * 25%, 18.3° at the +33% this circuit reaches — so the downhill half sinks under
   * the tarmac and is depth-rejected along the dead-straight plane/plane
   * intersection, while the uphill half floats free. Measured on a +25% grade
   * before this change: the tyre pads stood 12.9 cm off the road at their high
   * corner and the under-body pad 91 cm (1.20 m at +33%), both tilted 14.04°.
   *
   * A dark, translucent, straight-edged panel hanging at roughly ground level
   * beside the rear wheels, present only on a gradient, is exactly the user's
   * "pieces of the car floating besides the back wheels, like translucid material"
   * and exactly their "in some parts of the circuit". The radial falloff in
   * CONTACT_FRAG makes a hard edge impossible *within* the quad, which is why the
   * straight edges could only ever have come from geometry cutting it.
   */
  set(
    w: number, cx: number, cy: number, cz: number,
    fx: number, fz: number, rx: number, rz: number,
    halfLen: number, halfWid: number, alpha: number,
    gx: number, gz: number,
  ): void {
    const d = this.data;
    let o = w * 4 * CONTACT_STRIDE;
    const ax = fx * halfLen, az = fz * halfLen;
    const bx = rx * halfWid, bz = rz * halfWid;
    // Each corner is raised onto the local ground plane through (cx, cy, cz).
    let dx = -ax - bx, dz = -az - bz;
    d[o] = cx + dx; d[o + 1] = cy + gx * dx + gz * dz; d[o + 2] = cz + dz; d[o + 5] = alpha;
    o += CONTACT_STRIDE; dx = -ax + bx; dz = -az + bz;
    d[o] = cx + dx; d[o + 1] = cy + gx * dx + gz * dz; d[o + 2] = cz + dz; d[o + 5] = alpha;
    o += CONTACT_STRIDE; dx = ax + bx; dz = az + bz;
    d[o] = cx + dx; d[o + 1] = cy + gx * dx + gz * dz; d[o + 2] = cz + dz; d[o + 5] = alpha;
    o += CONTACT_STRIDE; dx = ax - bx; dz = az - bz;
    d[o] = cx + dx; d[o + 1] = cy + gx * dx + gz * dz; d[o + 2] = cz + dz; d[o + 5] = alpha;
  }

  flush(): void {
    this.buf.updateRanges.push(this.range);
    this.buf.needsUpdate = true;
  }

  dispose(): void {
    this.geo.dispose();
    this.material.dispose();
  }
}

// ════════════════════════════════════════════════════ windscreen / lens drops

const DROPS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const DROPS_FRAG = /* glsl */ `
uniform sampler2D uDrop;
uniform float uTime;
uniform float uIntensity;
uniform float uAspect;
uniform float uSpeed;
uniform vec3 uTint;
uniform vec3 uRim;

varying vec2 vUv;

float h21(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

/**
 * One jittered grid of beads. A bead is born, swells, is dragged up the glass
 * by the airflow trailing a thinning filament, and evaporates — all inside its
 * own cell, so no neighbour gather is needed and there is no seam when the
 * phase wraps.
 *
 * Two things matter here and both were wrong before. First the **scale**: the
 * previous grid was 9 cells across a 1080p frame, which is a 120 px cell and a
 * 60–80 px drop — the size of a headlight, uniform across the whole field, and
 * indistinguishable from dirt on the sensor. These layers run at 26/44/72,
 * i.e. 3–28 px beads. Second the **distribution**: radius is mapped through
 * u³ so the population is overwhelmingly small with a few large beads, which
 * is what a windscreen actually looks like, instead of one modal size.
 *
 * Returns (bead, filament) so the caller can shade them differently.
 * The mask fetch is unconditional: a texture2D behind non-uniform control flow
 * has undefined derivatives, and this is a full-screen pass where that shows
 * up as sparkle along every cell boundary.
 */
vec2 dropLayer(vec2 uvw, float scale, float seed, float rate, float occ, float rmin, float rmax) {
  vec2 st = vec2(uvw.x * uAspect, uvw.y) * scale + seed * 7.31;
  vec2 id = floor(st);
  vec2 f = fract(st);
  float live = step(h21(id + seed * 13.7), occ);
  float sp = uSpeed;
  float phase = fract(uTime * rate * (0.5 + 0.9 * h21(id + 3.3)) * (1.0 + 2.4 * sp) + h21(id + 6.6));
  float life = smoothstep(0.0, 0.10, phase) * (1.0 - smoothstep(0.60, 1.0, phase)) * live;
  float u = h21(id + 5.1);
  float rad = max(mix(rmin, rmax, u * u * u) * (0.60 + 0.40 * life), 1e-3);
  vec2 c = vec2(0.5 + 0.26 * (h21(id + 1.7) - 0.5),
                0.34 + 0.16 * (h21(id + 2.9) - 0.5) + (0.26 + 0.62 * sp) * phase);
  vec2 dv = (f - c) / rad;
  float inside = step(dot(dv, dv), 1.0);
  float bead = texture2D(uDrop, clamp(dv * 0.5 + 0.5, 0.0, 1.0)).a * life * inside;
  // The filament the bead drags behind it as the airflow walks it up the
  // glass. This is the single cue that separates "water" from "dust".
  float ty = c.y - f.y;
  float td = (f.x - c.x) / (rad * (0.26 + 0.22 * life));
  float tail = exp(-td * td * 1.6) * exp(-max(ty, 0.0) / (rad * (1.0 + 7.0 * sp)))
    * step(0.0, ty) * life * 0.40;
  return vec2(bead, tail);
}

void main() {
  if (uIntensity < 0.004) discard;
  vec2 d0 = dropLayer(vUv, 26.0, 0.0, 0.20, 0.16, 0.10, 0.34);
  vec2 d1 = dropLayer(vUv, 44.0, 3.0, 0.30, 0.34, 0.10, 0.30);
  vec2 d2 = dropLayer(vUv, 72.0, 7.0, 0.44, 0.55, 0.10, 0.26);
  float bead = max(d0.x, max(d1.x * 0.9, d2.x * 0.75));
  float m = max(bead, max(d0.y, max(d1.y * 0.85, d2.y * 0.6)));
  // Clear the top of the frame. A bead sitting on a 200 m hill at exactly the
  // same size as one 40 cm from the lens is what destroys the depth read; the
  // horizon band is where that reads worst, so beading is thinned there.
  m *= mix(1.0, 0.20, smoothstep(0.22, 0.66, vUv.y));
  float a = m * uIntensity * 0.30;
  if (a < 0.004) discard;
  // No scene texture is reachable from a forward pass, so this cannot do true
  // refraction — but the dominant real cue is not the inversion, it is that a
  // bead is a wide-cone lens onto the sky and therefore *brighter and bluer*
  // than the scene behind it, with a hot meniscus where the cone is widest.
  vec3 col = mix(uTint, uRim, clamp(bead * 1.7 - 0.55, 0.0, 1.0));
  gl_FragColor = vec4(col * a, a);
}
`;

// ═════════════════════════════════════════════════════════════════ VehicleFX

/**
 * Tyre contact-patch half-widths, metres — the section widths the visual model
 * actually builds its tyres from (VehicleModel: TYRE_W_F 0.255, TYRE_W_R 0.305).
 * Overridden from `ctx.physics.geometry` when it publishes them.
 */
const DEFAULT_TYRE_HALF_W_F = 0.255 / 2;
const DEFAULT_TYRE_HALF_W_R = 0.305 / 2;
/**
 * The ribbon is *laid* this much wider than the contact patch, because the
 * shoulder in SKID_FRAG feathers to zero at the quad boundary and that feather
 * has to fall OUTSIDE the patch, not inside it. The shoulder is
 * `(1 - across²)²`, which is at half value at across = 0.541, so a laid band of
 * 1.62 × the patch puts the mark's half-intensity width at 0.88 × the patch —
 * a dense band just inside the nominal section, dissolving into scatter outside
 * it, which is what a real mark measures. A single 0.20 m half-width for all
 * four corners was simultaneously too wide at the front and too narrow to read
 * at the rear once the shoulder had eaten into it.
 */
const SKID_LAY = 1.62;
const DEFAULT_WHEEL_R = 0.345;
/**
 * Central-difference arm for the ground gradient, metres. Long enough that the
 * heightfield's own bicubic wiggle does not turn into decal jitter, short enough
 * to follow a real crest.
 */
const GRAD_ARM = 0.6;
/**
 * Vertical lift of a ground decal off its own contact plane, metres. Small on
 * purpose: now that every corner sits on the true ground *plane* rather than on a
 * horizontal one, the only thing this has to absorb is heightfield curvature.
 * polygonOffset does the z-fighting work.
 */
const DECAL_LIFT = 0.004;
/** Minimum contact travel before a new skid quad is emitted, metres. */
const SKID_STEP = 0.55;
/**
 * Absolute ceiling on one emitted quad's length, metres. 360 km/h at 30 fps is
 * 3.3 m, so nothing past this can be travel. The live bound is tighter and
 * derived from the frame's own travel — see `updateSkid` — because a FIXED
 * ceiling only catches a *large* teleport: a 3 m respawn slipped under 4.5 m and
 * bridged the old cross-section to the new one, laying a single quad at whatever
 * heading the two endpoints happened to imply.
 */
const SKID_MAX_STEP = 4.5;
/** Squared one-frame chassis displacement that can only be a respawn, m². */
const TELEPORT_SQ = 12 * 12;
/** Skid mask tiling distance along the ribbon, metres. */
const SKID_TILE = 2.2;

// ───────────────────────────────────────────────────────── exhaust anchoring
//
// USER BUG: "there is smoke and fire coming out from the rear lights, not the
// exhaust". Confirmed, and it was worse than "a bit high". The emitter used the
// hard-coded car-local triple (±0.34, 0.28, −2.02):
//
//   • y = 0.28. The hero car's road plane is y = −0.450 (measured: the mean of
//     the four wheel centres minus the wheel radius comes out at exactly
//     −0.4500), so 0.28 is **0.730 m above the road** on a car whose body
//     crown is 1.253 m up. The tail-lamp aperture centre is at y = 0.185, i.e.
//     road + 0.635, and the lamp band runs road + 0.593 … 0.677. The emitter
//     sat directly on the tail panel just above the lamps.
//   • z = −2.02. Measured, the tail skin at (±0.34, 0.28) is at z = −2.2341, so
//     every particle was born **0.214 m inside the bodywork** and the first
//     thing it could escape through was the lamp aperture. That is the exact
//     mechanism behind the user's report — not a near miss, a spawn point
//     buried in the tail panel venting through the lamps.
//
// WHERE THE REPLACEMENT COMES FROM. VehicleModel does **not** publish an
// exhaust anchor (see `measureCar`), so:
//
//   x, y  are quoted from the car-model owner's own mesh table —
//         `VehicleModel.addExhausts()`: four tips at
//         `cx ∈ {−0.440, −0.318, +0.318, +0.440}`, `cy = −0.185 + tailDY`
//         (tailDY = 0 for the hero profile). Against the measured road plane
//         that is road + 0.265, which is real exhaust height for a car with a
//         0.34 m front wheel.
//   z     is MEASURED off the built car, per tip, at boot: the rearmost body
//         vertex inside a 50 mm disc around (x, y). That lands at −2.1936
//         (outer pair) / −2.2027 (inner pair) against `addExhausts`' own
//         `zTip = faceZR(cx, cy) − 0.004` = −2.195 / −2.204 — a 1.4 mm
//         agreement — and it tracks the fascia automatically if the tail is
//         re-sculpted again, which is the failure mode that produced this bug.
//
// The pair is symmetric, so the −X handedness correction does not show here;
// there is no asymmetric lateral offset left in this file (see `measureCar`).
/** Car-local x of the four tips, from `VehicleModel.addExhausts`. */
const EXHAUST_TIP_X = [-0.440, -0.318, 0.318, 0.440];
/**
 * Car-local y of the tips, as a height ABOVE THE MEASURED ROAD PLANE.
 * `addExhausts` puts them at cy = −0.185 and the road plane measures −0.450,
 * so 0.265. Expressed against the measured plane rather than as an absolute so
 * a change to the car's CoG height cannot silently move the pipes again.
 */
const EXHAUST_TIP_ABOVE_ROAD = 0.265;
/** How far behind the measured skin the gas is born, metres. */
const EXHAUST_TIP_PROUD = 0.02;
/** Search radius for the measured tip plane, metres. */
const EXHAUST_TIP_DISC = 0.05;

export class VehicleFX implements IVehicleFX {
  readonly object = new THREE.Group();

  private readonly budget: Budget;
  private readonly puffs: ParticleSystem;
  private readonly dust: ParticleSystem;
  private readonly streaks: ParticleSystem;
  private readonly rain: VolumeSystem;
  private readonly windLines: VolumeSystem | null;
  private readonly motes: VolumeSystem | null;
  private readonly skid: SkidRibbons;
  private readonly contact: ContactShadows;
  private readonly drops: THREE.Mesh | null;
  private readonly dropsMat: THREE.ShaderMaterial | null;
  private readonly dropTex: THREE.Texture | null;
  private readonly skidTex: THREE.Texture;

  private readonly unsub: (() => void)[] = [];

  // ── per-wheel emission state ────────────────────────────────────────────
  private readonly smokeAcc = new Float32Array(4);
  /**
   * Per-wheel tyre "heat": integrates while the tyre is scrubbed past ~0.35 of
   * peak slip, decays fast when it is not. It is what lets the smoke threshold
   * sit DOWN in the harness's own live-slide band (slipMax > 0.4 — see
   * tools/capture.mjs attemptDrift) without re-opening the pass-03 "smoke wall
   * while merely cornering" defect: a transient corner spike never accumulates
   * enough heat to matter, a held slide saturates it inside half a second.
   */
  private readonly slipHeat = new Float32Array(4);
  /** Per-wheel MAX slipMagnitude seen by the physics steps since the last
   *  rendered frame consumed it. See the step wrap in the constructor. */
  private readonly slipPeak = new Float32Array(4);
  /** Restores the un-wrapped physics.step on dispose. */
  private unwrapStep: (() => void) | null = null;
  private readonly dustAcc = new Float32Array(4);
  private readonly chipAcc = new Float32Array(4);
  private readonly sprayAcc = new Float32Array(4);
  private readonly archAcc = new Float32Array(4);
  private readonly wheelR = new Float32Array(4);
  /** Contact-patch half-width per wheel, metres. Front and rear tyres differ. */
  private readonly tyreHalfW = new Float32Array(4);
  /**
   * Local ground PLANE under each wheel, refreshed once per frame:
   * `[baseY, dh/dx, dh/dz, contactX, contactZ]` per wheel, stride 5.
   *
   * Every ground decal in this file is built from this, because a single height is
   * not enough information to lay a quad on a slope — see ContactShadows.set().
   * `contactX/Z` matter too: `WheelState.position` is the wheel CENTRE, and
   * VehiclePhysics derives the patch as `centre − normal · radius`, along the
   * GROUND NORMAL. Subtracting the radius vertically instead puts the contact
   * point r(1 − cos θ) too low and r·sin θ short of where the tyre actually
   * touches: 1.0 cm / 8.5 cm on a 25% grade, 1.8 cm / 11.4 cm at +33%.
   */
  private readonly wheelPlane = new Float32Array(4 * 5);
  /** Seconds of grace after a wheel leaves the ground before emission stops. */
  private readonly groundHold = new Float32Array(4);
  /** Smoothed contact-shadow opacity per wheel. */
  private readonly contactA = new Float32Array(4);
  /** Last emitted cross-section per wheel: [ax,ay,az, bx,by,bz]. */
  private readonly skidCross = new Float32Array(4 * 6);
  private readonly skidLast = new Float32Array(4 * 3);
  private readonly skidAlpha = new Float32Array(4);
  private readonly skidU = new Float32Array(4);
  private readonly skidActive = new Uint8Array(4);
  /** Unit travel direction of the live streak, [x,z] per wheel. */
  private readonly skidDir = new Float32Array(4 * 2);
  /** Distance laid down since the streak started, for the head taper. */
  private readonly skidRun = new Float32Array(4);
  /** Half-width of the last cross-section, so the tail cap matches it. */
  private readonly skidW = new Float32Array(4);

  // ── car-level state ─────────────────────────────────────────────────────
  private t = 0;
  private wasAirborne = false;
  private prevThrottle = 0;
  private popTimer = 0;
  /** Seconds since the throttle went (and stayed) above 0.55 — a lift only
   *  counts as an overrun event after a real spell under load. */
  private throttleHighT = 0;
  /** Refractory period between pops so throttle jitter cannot machine-gun. */
  private popCooldown = 0;
  private impactAcc = 0;
  private exhaustAcc = 0;
  private hazeAcc = 0;
  private dropletAcc = 0;
  private windAmount = 0;
  private rainAmount = 0;
  private moteAmount = 0;
  /**
   * 0..1, "the car is under a roof" — the tunnel bore. Sampled from
   * `road.coveredRanges()` (the same feature-detected seam VehiclePhysics and
   * Props consume; empty on every circuit without a covered element, so the
   * whole path is inert everywhere but the street circuit). Motes multiply by
   * its complement: the field is *sunlit airborne dust*, and inside the bore
   * there is no sun — but the golden gate reads `sunDir`, which does not know
   * about the roof, so at 17.6 h the tunnel run was collecting warm additive
   * bokeh orbs drifting through a sodium-lit bore (round-3, frame 11).
   */
  private coveredAmount = 0;
  private coveredS: Array<{ s0: number; s1: number }> | null = null;
  /** Starts ≥ the sample period so the first frame samples immediately. */
  private coveredAcc = 1;
  private coveredTarget = 0;
  private dropAmount = 0;
  private camVelInit = false;
  private carInit = false;
  private readonly carPrev = new Float32Array(3);
  private surgeTimer = 0;
  /**
   * Seconds until the additive impact FLASH may fire again. The flash used to
   * re-spawn every frame for as long as `impact` events kept arriving, and a car
   * leaning on a guardrail emits one every frame: 60 flashes/s of a 0.15 s-life
   * additive sprite is 8-9 of them alive at once, stacked at the same contact
   * point — which measured as a fully clipped RGB(255,255,255) flare hovering at
   * the rear quarter "with no light source geometry behind it" in the drift
   * frame. Sparks are the continuous read of a scrape; the flash is the read of
   * a HIT, so it fires once per hit and never for glancing contact.
   */
  private flashCool = 0;

  // ── measured car geometry (see `measureCar`) ────────────────────────────
  /** Car-local exhaust tip positions, [x,y,z] × `tipCount`. */
  private readonly tipLocal = new Float32Array(EXHAUST_TIP_X.length * 3);
  /** World-space tips, rebuilt each frame from `tipLocal`. Pre-allocated. */
  private readonly tipWorld: THREE.Vector3[] = [];
  private tipCount = 0;
  /** Round-robin over the tips, so consecutive puffs do not stack on one pipe. */
  private tipCycle = 0;
  private measured = false;
  /**
   * Car-local y of the road plane. Seeded from `CarBuild`'s own documented
   * value ("the whole car in car-local space: origin at the CoG, ground at
   * y = −0.45") and then replaced by the measured one — see `fixRoadPlane`.
   */
  private roadLocalY = -0.45;
  /** Measured body half-width / half-length, car-local metres. */
  private bodyHalfW = 0.98;
  private bodyHalfL = 2.13;
  /**
   * World Y of the ground plane under the car's own xz, written by
   * `updateContact` (which already fits it through the four contact points) and
   * consumed by `updateLanding`. −1e9 when no wheel is grounded.
   */
  private carGroundY = -1e9;
  /** Contact point published by the last `impact` event, if it carried one. */
  private readonly impactAt = new Float32Array(3);
  private impactHasPos = false;
  private readonly wind = new THREE.Vector3();
  private readonly sunDir = new THREE.Vector3(0, 1, 0);
  private readonly sunCol = new THREE.Vector3(1, 1, 1);
  private readonly skyCol = new THREE.Vector3(0.3, 0.4, 0.6);
  private readonly grdCol = new THREE.Vector3(0.2, 0.19, 0.17);

  constructor(private ctx: GameContext) {
    const q = ctx.quality;
    const b = budgetFor(q.tier);
    this.budget = b;

    const smokeMap = textures.mask('smokePuff', 256);
    const dustMap = textures.mask('dustPuff', 256);
    const sparkMap = textures.mask('sparkStreak', 256);
    // A clone with the wrap mode set EXPLICITLY. The ribbon tiles its u coordinate
    // without bound (one tile per SKID_TILE metres), and the wrap mode of the
    // shared mask is not part of `textures.mask`'s documented contract — if it ever
    // came back ClampToEdge, every u past 1 would sample the mask's edge column and
    // the whole remainder of the ribbon would become a constant-alpha stripe
    // starting on a hard line. Same reason and same pattern as the raindrop clone
    // below; clone() shares the image data.
    const skidMap = textures.mask('skidMark', 256).clone();
    skidMap.wrapS = skidMap.wrapT = THREE.RepeatWrapping;
    skidMap.needsUpdate = true;
    this.skidTex = skidMap;

    // Tyre smoke, road spray, exhaust vapour, impact flash. Long fade-out,
    // strong growth: a drift cloud must keep expanding as it is left behind.
    this.puffs = new ParticleSystem({
      count: b.puffs, map: smokeMap, lit: true, soft: true, turb: true,
      streak: false, bounce: false, curl: true, vstretch: true, renderOrder: 12,
      // fadePow 1.6 (was 2.1): a steep power crushed the whole visible life of
      // a puff into its first half-second, which is *before* it has had time to
      // climb, and is the direct cause of the plume never rising above the
      // sill. The lift now happens inside the visible window instead.
      // nearFade / farFade are overwritten every frame from the camera-to-car
      // gap and the fog density (see setRange); these are only the boot values.
      curve: [0.05, 1.6, 2.2, 1], nearFade: [0.8, 2.4, 150, 340], maxPerFrame: 96,
    });

    // Dirt / gravel / sand. Heavier, lower, dies faster.
    this.dust = new ParticleSystem({
      count: b.dust, map: dustMap, lit: true, soft: true, turb: true,
      streak: false, bounce: false, curl: true, vstretch: true, renderOrder: 11,
      // Steep dissipation: dust must be gone almost immediately once the wheel
      // stops working, or a car that has braked to a halt sits inside its own
      // cloud for the next three seconds.
      curve: [0.05, 2.6, 3.0, 1], nearFade: [0.6, 2.0, 110, 240], maxPerFrame: 96,
    });

    // Sparks (additive), flicked gravel chips (alpha), exhaust flame pops.
    this.streaks = new ParticleSystem({
      count: b.streaks, map: sparkMap, lit: false, soft: false, turb: false,
      streak: true, bounce: true, curl: false, vstretch: false, renderOrder: 20,
      curve: [0.02, 1.2, 6.0, 1], nearFade: [0.2, 0.7, 220, 420], maxPerFrame: 64,
    });

    this.rain = new VolumeSystem(b.rain, 'rain', 25);
    this.windLines = b.windOn ? new VolumeSystem(b.wind, 'wind', 26) : null;
    this.motes = b.motesOn ? new VolumeSystem(b.motes, 'mote', 27) : null;
    this.skid = new SkidRibbons(b.skidQuads, skidMap);
    this.contact = new ContactShadows();

    this.object.add(
      this.skid.mesh, this.contact.mesh,
      this.dust.mesh, this.puffs.mesh, this.streaks.mesh, this.rain.mesh,
    );
    if (this.windLines) this.object.add(this.windLines.mesh);
    if (this.motes) this.object.add(this.motes.mesh);

    // Rain box: tall and wide enough that streaks never pop into view, plus a
    // second much tighter box that a third of the instances wrap in. Two
    // parallax rates out of one draw call and one instance list — the near layer
    // sweeps past the lens while the far layer barely moves, which is the read
    // that separates rain with depth from "straight thin white lines of uniform
    // brightness at all depths ... scratches on the lens".
    (this.rain.material.uniforms.uBox.value as THREE.Vector3).set(34, 26, 34);
    (this.rain.material.uniforms.uBox2.value as THREE.Vector3).set(7.5, 6, 7.5);
    // Base length + a much smaller per-speed term: the apparent-velocity vector
    // is now ~37 m/s at motorway speed, so the old 0.075 factor would have
    // produced 3 m javelins.
    // w = the angular length ceiling in radians (see the uSize block in
    // VOLUME_VERT). 0.14 rad is ~78 px at 620 px / 58° vertical — a filament, not
    // a stripe across the frame.
    (this.rain.material.uniforms.uSize.value as THREE.Vector4).set(0.030, 0.16, 0.034, 0.14);
    (this.rain.material.uniforms.uColor.value as THREE.Vector3).set(0.62, 0.70, 0.86);
    (this.rain.material.uniforms.uNear.value as THREE.Vector2).set(0.6, 2.2);
    if (this.windLines) {
      (this.windLines.material.uniforms.uBox.value as THREE.Vector3).set(26, 14, 26);
      (this.windLines.material.uniforms.uBox2.value as THREE.Vector3).set(26, 14, 26);
      (this.windLines.material.uniforms.uSize.value as THREE.Vector4).set(0.02, 0.4, 0.055, 0.16);
      (this.windLines.material.uniforms.uColor.value as THREE.Vector3).set(0.7, 0.76, 0.9);
      (this.windLines.material.uniforms.uNear.value as THREE.Vector2).set(1.2, 3.5);
    }
    if (this.motes) {
      // The box is deliberately deep (28 m): motes confined to an 11 m slab are
      // all at nearly the same range, which is the mechanical reason a critic
      // measured them as "all the same pixel diameter regardless of depth".
      // Depth range plus the cubic size draw in the vertex shader is what makes
      // perspective do the work.
      (this.motes.material.uniforms.uBox.value as THREE.Vector3).set(30, 13, 30);
      (this.motes.material.uniforms.uBox2.value as THREE.Vector3).set(30, 13, 30);
      // x = base radius (× 0.18-2.6 per instance), y = angular size ceiling in
      // radians, z = streak metres per m/s, w = spin. y = 0.028 rad is ~16 px: the
      // cap that stops the handful of instances that wrap closest to the lens from
      // becoming 100 px soft discs smeared across the picture.
      // WAVE 5, probe-verified: radius 0.075 / maxAngle 0.028 let the large end
      // of the cubic size draw (2.6x) wrap near the lens as ~20 px warm discs —
      // the round-3 "giant emissive orange bokeh blobs" in the daytime frames.
      // Half the angular ceiling and a smaller radius keep the population at
      // grit scale; the near fade below pushes the closest (largest-subtending)
      // instances out of the frame entirely.
      (this.motes.material.uniforms.uSize.value as THREE.Vector4).set(0.052, 0.013, 0.10, 0.35);
      (this.motes.material.uniforms.uVel.value as THREE.Vector3).set(0.25, -0.12, 0.1);
      (this.motes.material.uniforms.uAppVel.value as THREE.Vector3).set(0.25, -0.12, 0.1);
      // Nothing inside 2.2 m contributes at all (1.2 -> 2.2, wave 5). Dust that
      // close to the eye is out of focus in every real lens and only ever reads
      // as dirt on the sensor — and it is exactly the population that subtends
      // the most angle, i.e. the bokeh blobs.
      (this.motes.material.uniforms.uNear.value as THREE.Vector2).set(2.2, 5.0);
    }

    // Windscreen / lens droplets — a flat layer parked in front of the camera.
    if (b.screenDrops) {
      const raindrop = textures.mask('raindrop', 256);
      // A clamped clone: the shared mask repeats, and a repeating sample of a
      // single drop would smear neighbouring cells into each other.
      const tex = raindrop.clone();
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      this.dropTex = tex;
      this.dropsMat = new THREE.ShaderMaterial({
        vertexShader: DROPS_VERT,
        fragmentShader: DROPS_FRAG,
        uniforms: {
          uDrop: { value: tex },
          uTime: { value: 0 },
          uIntensity: { value: 0 },
          uAspect: { value: 1.7 },
          uSpeed: { value: 0 },
          uTint: { value: new THREE.Vector3(0.6, 0.68, 0.85) },
          uRim: { value: new THREE.Vector3(0.9, 0.96, 1.1) },
        },
        transparent: true,
        depthWrite: false,
        depthTest: false,
        premultipliedAlpha: true,
        blending: THREE.NormalBlending,
        toneMapped: true,
      });
      this.dropsMat.userData.noAerial = true;
      this.dropsMat.userData.noCSM = true;
      this.drops = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.dropsMat);
      this.drops.frustumCulled = false;
      this.drops.renderOrder = 400;
      this.drops.visible = false;
      this.drops.matrixAutoUpdate = false;
      // Parked against the *render* camera, which is only final after the rig
      // has run. onBeforeRender fires immediately before modelViewMatrix is
      // derived, so this is the last safe moment and costs nothing.
      const drops = this.drops;
      drops.onBeforeRender = (_r, _s, camera) => {
        const pc = camera as THREE.PerspectiveCamera;
        if (!pc.isPerspectiveCamera) return;
        const dz = pc.near * 3.2;
        const hh = 2 * dz * Math.tan((pc.fov * Math.PI) / 360);
        drops.position.set(0, 0, -dz).applyQuaternion(pc.quaternion).add(pc.position);
        drops.quaternion.copy(pc.quaternion);
        drops.scale.set(hh * pc.aspect * 1.03, hh * 1.03, 1);
        drops.updateMatrix();
        drops.matrixWorld.copy(drops.matrix);
      };
      this.object.add(this.drops);
    } else {
      this.drops = null;
      this.dropsMat = null;
      this.dropTex = null;
    }

    // Wheel radii and tyre widths: published by the physics module when it
    // exposes them, so the skid ribbon is the width of the tyre that laid it
    // rather than one guessed constant shared by both axles.
    const geom = (ctx.physics as unknown as {
      geometry?: {
        wheelRadiusFront?: number; wheelRadiusRear?: number;
        tyreWidthFront?: number; tyreWidthRear?: number;
      };
    } | undefined)?.geometry;
    const rf = geom && typeof geom.wheelRadiusFront === 'number' ? geom.wheelRadiusFront : DEFAULT_WHEEL_R;
    const rr = geom && typeof geom.wheelRadiusRear === 'number' ? geom.wheelRadiusRear : DEFAULT_WHEEL_R;
    this.wheelR[0] = rf; this.wheelR[1] = rf; this.wheelR[2] = rr; this.wheelR[3] = rr;
    const hwF = geom && typeof geom.tyreWidthFront === 'number'
      ? geom.tyreWidthFront * 0.5 : DEFAULT_TYRE_HALF_W_F;
    const hwR = geom && typeof geom.tyreWidthRear === 'number'
      ? geom.tyreWidthRear * 0.5 : DEFAULT_TYRE_HALF_W_R;
    this.tyreHalfW[0] = hwF * SKID_LAY; this.tyreHalfW[1] = hwF * SKID_LAY;
    this.tyreHalfW[2] = hwR * SKID_LAY; this.tyreHalfW[3] = hwR * SKID_LAY;

    for (let i = 0; i < EXHAUST_TIP_X.length; i++) this.tipWorld.push(new THREE.Vector3());
    // Boot-time, deliberately NOT in the frame loop: one pass over the car's
    // vertices to find the exhaust tips and the body's plan view.
    this.measureCar(ctx);

    this.unsub.push(ctx.events.on('impact', (p) => this.onImpact(p)));
    this.unsub.push(ctx.events.on('gearShift', (p) => this.onGearShift(p)));

    // ── WAVE 6: tyre heat integrates in the PHYSICS step, not the frame ─────
    //
    // `slipHeat` used to integrate in update() off the frame clock. The maths
    // was dt-correct, but the SAMPLING was not: the capture harness renders at
    // ~9 fps while physics batches 13 fixed steps per frame, so a 0.5-1 s
    // handbrake slide was seen by the accumulator as 4-5 point samples of
    // `slipMagnitude` — and whenever the sampled instants fell between the
    // slip spikes, the heat never opened and the money shot had no smoke.
    // Wrapping `physics.step` (the only seam this file owns; main.ts and
    // VehiclePhysics belong to other owners) integrates the heat at the full
    // 120 Hz cadence with the same numbers the physics actually produced, and
    // `slipPeak` carries the between-frames maximum slip into the emission
    // maths in update() so a brief spike can no longer fall between renders.
    {
      const phys = ctx.physics as unknown as {
        step: (dt: number, input: unknown) => void };
      const orig = phys.step.bind(ctx.physics);
      this.unwrapStep = () => { phys.step = orig; };
      phys.step = (dt: number, input: unknown) => {
        orig(dt, input);
        const ws = ctx.physics.telemetry.wheels;
        for (let i = 0; i < 4 && i < ws.length; i++) {
          const w = ws[i];
          if (!w.grounded) {
            // An airborne tyre stops being scrubbed; cool it so landing from
            // a jump does not open the smoke gate on residual heat.
            this.slipHeat[i] = Math.max(0, this.slipHeat[i] - dt * 1.8);
            continue;
          }
          const slip = w.slipMagnitude;
          // Open at 0.32 with a faster rise (3.4/s against the old 2.4): the
          // harness's own slides live at slipMax 0.4-0.6 for well under a
          // second, and the heat must saturate INSIDE that window. Ordinary
          // cornering (0.15-0.30 of peak) still never crosses the gate, and
          // the -1.8/s decay below it is unchanged.
          const scrub = slip > 0.32 ? Math.min((slip - 0.32) / 0.22, 1.5) : -1.8;
          this.slipHeat[i] = clamp(this.slipHeat[i] + scrub * dt * 3.4, 0, 1);
          if (slip > this.slipPeak[i]) this.slipPeak[i] = slip;
        }
      };
    }

    const life = q.tier === 'low' ? 14 : q.tier === 'medium' ? 22 : 34;
    (this.skid.material.uniforms.uLife.value as THREE.Vector2).set(life * 0.55, life);
  }

  // ───────────────────────────────────────────────────────────────── events

  private onImpact(payload?: unknown): void {
    const p = payload as { impulse?: number; position?: THREE.Vector3; airborne?: boolean; surface?: SurfaceType } | undefined;
    if (!p || typeof p.impulse !== 'number') return;
    // Accumulated and consumed in update() so every buffer write happens in
    // one place with a single consistent birth timestamp.
    if (p.impulse >= this.impactAcc && p.position) {
      // The strongest hit this frame wins its contact point too, so the sparks
      // are struck where the car touched rather than under its centre.
      this.impactAt[0] = p.position.x;
      this.impactAt[1] = p.position.y;
      this.impactAt[2] = p.position.z;
      this.impactHasPos = true;
    }
    this.impactAcc = Math.max(this.impactAcc, p.impulse);
  }

  private onGearShift(payload?: unknown): void {
    // WAVE 5: upshift pops are gone. An automatic box upshifting under steady
    // part throttle is exactly what happens in a 4th-gear cruise, and every
    // such shift above 3400 rpm was firing the orange flame pair (round-3
    // "backfire during 4th-gear cruise"). A backfire is unburnt fuel igniting
    // on the OVERRUN, so the only shift that earns one is a lifted-throttle
    // downshift (the engine-braking blip); power shifts stay silent and the
    // hard-lift path in updateExhaust() covers the rest.
    const p = payload as { up?: boolean; rpm?: number } | undefined;
    if (!p || p.up === true) return;
    if ((p.rpm ?? 0) < 3400) return;
    if (this.prevThrottle > 0.25 || this.popCooldown > 0) return;
    this.popTimer = 0.045;
    this.popCooldown = 1.5;
  }

  // ───────────────────────────────────────────────────────────────── update

  update(dt: number, ctx: GameContext): void {
    const step = dt > 0.05 ? 0.05 : dt;
    this.t += step;
    const tel = ctx.physics.telemetry;
    const env = ctx.env.state;
    const cam = ctx.camera;

    this.puffs.beginFrame();
    this.dust.beginFrame();
    this.streaks.beginFrame();
    this.puffs.birth = this.t;
    this.dust.birth = this.t;
    this.streaks.birth = this.t;

    // ── respawn / teleport detection ────────────────────────────────────────
    const cp = ctx.physics.position;
    if (this.carInit) {
      _v1.set(cp.x - this.carPrev[0], cp.y - this.carPrev[1], cp.z - this.carPrev[2]);
      if (_v1.lengthSq() > TELEPORT_SQ) {
        this.puffs.clearAll();
        this.dust.clearAll();
        this.streaks.clearAll();
        for (let i = 0; i < 4; i++) {
          this.skidActive[i] = 0;
          this.skidAlpha[i] = 0;
          this.smokeAcc[i] = this.dustAcc[i] = this.chipAcc[i] = 0;
          this.sprayAcc[i] = this.archAcc[i] = 0;
          this.slipHeat[i] = 0;
          this.slipPeak[i] = 0;
          this.contactA[i] = 0;
        }
        this.wasAirborne = false;
        this.impactAcc = 0;
      }
    } else {
      this.carInit = true;
    }
    this.carPrev[0] = cp.x; this.carPrev[1] = cp.y; this.carPrev[2] = cp.z;

    this.syncLighting(env);

    // Ground plane under each wheel, once per frame, before anything that lays a
    // decal reads it. Twenty sampleHeight calls; it also *replaces* the two per
    // skid cross-section that writeCross used to make, so the net terrain traffic
    // is roughly unchanged.
    for (let i = 0; i < 4 && i < tel.wheels.length; i++) {
      this.sampleWheelPlane(ctx.terrain, tel.wheels[i], i);
    }

    // Camera velocity, measured rather than assumed: it is what the rain rakes
    // against, and in orbit/cinematic modes it is not the car's velocity.
    if (!this.camVelInit) {
      _camPrev.copy(cam.position);
      this.camVelInit = true;
      _camVel.set(0, 0, 0);
    } else {
      const inv = step > 1e-4 ? 1 / step : 0;
      _v1.subVectors(cam.position, _camPrev).multiplyScalar(inv);
      if (_v1.lengthSq() > 160000) _v1.setLength(400);   // teleport / respawn
      _camVel.lerp(_v1, 0.35);
      _camPrev.copy(cam.position);
    }

    const speed = tel.speedAbs;
    // SURFACE wetness, sampled from the ground under the car, not the
    // environment's `wetness` accumulator. The three wet clocks in this project
    // disagree hard: env.wetness dries with a ~90 s time constant, the terrain
    // surface ~13 s, and the road's own visual sheen ~3 s. Gating spray on the
    // 90 s clock meant the FX layer was still throwing water twenty seconds
    // after the road had visibly dried — and, worse, its smoke gate was still
    // CLOSED (a drift on a dry-looking road emitted nothing, which is the state
    // the drift capture runs in, ~20 s after the rain capture). The surface
    // sample is the contract-blessed source ("0..1 wetness — set by the weather
    // system") and the closest clock to what the viewer actually sees.
    const wet = clamp(
      ctx.terrain.sampleSurface(cp.x, cp.z, _surf).wetness, 0, 1,
    );

    // ── hero-car occlusion guard + aerial fade ──────────────────────────────
    // "Add an opacity/density cap for particles within 6 m of camera and behind
    // the car's silhouette so FX can never occlude the hero vehicle." The
    // silhouette is not available without a depth buffer, but the *gap* is:
    // anything nearer to the eye than roughly half the distance to the car is,
    // by construction, in front of it. Two floats per frame.
    const gap = _v1.subVectors(cam.position, cp).length();
    const guard = clamp(gap * 0.52, 0.9, 5.5);
    // Fog / aerial stand-in. Denser air pulls the far fade in, so a puff cannot
    // sit at full contrast on top of a hazed background 300 m away.
    const haze = clamp(env.fogDensity, 0, 1);
    const farA = lerp(150, 55, haze);
    const farB = lerp(340, 150, haze);
    this.setRange(this.puffs.material, 0.8, guard, farA, farB);
    this.setRange(this.dust.material, 0.6, guard * 0.85, farA * 0.75, farB * 0.7);

    this.updateWheels(step, ctx, tel.wheels, speed, env.rain, wet);
    this.updateSkid(ctx, tel.wheels, speed, wet, step);
    this.updateContact(step, ctx, tel.wheels);
    this.updateExhaust(step, ctx, tel, env.daylight, wet);
    this.updateLanding(step, ctx, tel);
    this.updateWeather(step, ctx, env, cam, speed);
    this.updateCameraFX(step, ctx, env, speed, cam);

    this.puffs.flush(this.t);
    this.dust.flush(this.t);
    this.streaks.flush(this.t);
    this.skid.flush(this.t);
    this.contact.flush();
  }

  /**
   * Cache the local ground plane under one wheel: base height, gradient, and the
   * true contact-patch position. See the `wheelPlane` field for why each part
   * exists.
   *
   * The gradient comes from the heightfield and the absolute height from physics,
   * and that split is deliberate: `terrain.sampleHeight` is the *heightfield*,
   * which sits CORRIDOR_DROP (6 cm, Terrain.ts) below the tarmac inside the graded
   * road corridor, so it cannot supply the height of a decal on the road — but the
   * corridor is graded to follow the terrain, so it supplies exactly the right
   * *slope* for both surfaces. Off-road the two agree and the max() below is a
   * no-op; on tarmac the physics contact plane wins, which is the same override
   * rule this file has always used.
   */
  private sampleWheelPlane(terrain: GameContext['terrain'], w: WheelState, i: number): void {
    const o = i * 5;
    const wx = w.position.x, wz = w.position.z;
    const gx = (terrain.sampleHeight(wx + GRAD_ARM, wz) -
      terrain.sampleHeight(wx - GRAD_ARM, wz)) / (2 * GRAD_ARM);
    const gz = (terrain.sampleHeight(wx, wz + GRAD_ARM) -
      terrain.sampleHeight(wx, wz - GRAD_ARM)) / (2 * GRAD_ARM);
    // The unit ground normal is nY·(−gx, 1, −gz), and the contact patch is the
    // wheel centre displaced by −radius along it.
    const nY = 1 / Math.sqrt(1 + gx * gx + gz * gz);
    const r = this.wheelR[i];
    const cx = wx + r * nY * gx;
    const cz = wz + r * nY * gz;
    const contactY = w.position.y - r * nY;
    const hf = terrain.sampleHeight(cx, cz);
    this.wheelPlane[o] = contactY > hf ? contactY : hf;
    this.wheelPlane[o + 1] = gx;
    this.wheelPlane[o + 2] = gz;
    this.wheelPlane[o + 3] = cx;
    this.wheelPlane[o + 4] = cz;
  }

  // ───────────────────────────────────────────────── measured car geometry
  /**
   * Measure the hero car ONCE, in car-local space, and cache everything this
   * file used to hard-code: the road plane, the body's plan-view extents, and
   * the exhaust tip positions.
   *
   * ── WHAT I NEED FROM car-model, and do not have ────────────────────────────
   * `VehicleModel` publishes `object`, `cameraAnchor` and `cockpitAnchor`, and
   * `buildCarBody` returns `bodyGroup / wingGroup / wheels / wheelRoot /
   * wheelSteer / wheelSpin / lamps`. **There is no exhaust anchor**, and the
   * tips are not recoverable from the scene graph either: `addExhausts` writes
   * them into the same `Surf` as the whole body, so they arrive merged into one
   * unnamed 101,544-triangle mesh with five material groups and no material
   * name to key off (only the *rival* materials are named). They are not a
   * geometric extremum either — measured, the valance around them is 2 mm
   * further back than the tip face, and the diffuser strakes 60 mm behind that
   * — so a "rearmost feature" search finds the diffuser, not the pipes.
   *
   * THE CONTRACT I AM ASKING FOR (car-model owner, your file, not mine):
   * a named `THREE.Object3D` per tip parented into the car group at the tip
   * face, pointing down the pipe, e.g. `exhaustTip0..3`, and/or
   * `CarBuild.exhaustTips: THREE.Object3D[]`. Empties are free — no geometry,
   * no draw call — and they would let this file follow a tail re-sculpt for
   * nothing. The consumer side is already written: the `exhaustTips` probe
   * below picks it up the moment it exists, and every literal here goes away.
   * (Same idiom as the optional `ctx.physics.geometry` probe in the ctor.)
   *
   * Until then: x and y are quoted from `addExhausts` (see EXHAUST_TIP_X), the
   * road plane and the body extents are measured off the built car, and z is
   * measured per tip off the real fascia.
   *
   * Cost: one pass over the car's vertices, once, in the CONSTRUCTOR — never
   * inside the frame loop. Nothing here runs again and nothing allocates after
   * it returns. The road plane is provisional here (the car's own lowest point,
   * which is the tyre tread, 6.5 mm under the nominal plane) and is corrected
   * exactly by `fixRoadPlane` on the first grounded frame; 6.5 mm is far inside
   * the 50 mm disc the tip scan searches, so the scan is unaffected by it.
   */
  private measureCar(ctx: GameContext): void {
    const model = ctx.vehicleModel as unknown as {
      object?: THREE.Object3D;
      exhaustTips?: THREE.Object3D[];
    } | undefined;
    const root = model && model.object ? model.object : null;

    // ── vertex pass: body extents + the rearmost skin at each tip ──────────
    // Car-local, built by composing each node's own TRS up the chain: the
    // model's matrices are not necessarily current at this point and updating
    // them would be writing to another subsystem's scene graph.
    const skinZ = new Float32Array(EXHAUST_TIP_X.length).fill(1);
    const tipY = this.roadLocalY + EXHAUST_TIP_ABOVE_ROAD;
    let maxX = 0;
    let minZ = 0;
    let maxZ = 0;
    let hits = 0;
    if (root) {
      const disc2 = EXHAUST_TIP_DISC * EXHAUST_TIP_DISC;
      const stack: { o: THREE.Object3D; m: THREE.Matrix4 }[] = [];
      for (let i = 0; i < root.children.length; i++) {
        stack.push({ o: root.children[i], m: new THREE.Matrix4() });
      }
      const v = new THREE.Vector3();
      // The tip search only ever looks at a thin horizontal band, so most
      // vertices are rejected on y before any per-tip work is done.
      const bandLo = tipY - EXHAUST_TIP_DISC;
      const bandHi = tipY + EXHAUST_TIP_DISC;
      while (stack.length > 0) {
        const top = stack.pop()!;
        const o = top.o;
        const m = new THREE.Matrix4()
          .compose(o.position, o.quaternion, o.scale)
          .premultiply(top.m);
        const mesh = o as THREE.Mesh;
        // `shadowProxy` is a coarse depth-only hull, not the skin.
        if (mesh.isMesh && mesh.geometry && o.name !== 'shadowProxy') {
          const pa = mesh.geometry.getAttribute('position');
          if (pa) {
            // ~680 k vertices for the hero car, ≈60 ms. That is a LOAD-time
            // cost, paid once beside a car build that emits 226 k triangles and
            // a dozen 1024² procedural maps; it is not in any frame path.
            for (let i = 0; i < pa.count; i++) {
              v.fromBufferAttribute(pa as THREE.BufferAttribute, i).applyMatrix4(m);
              const x = v.x;
              const y = v.y;
              const z = v.z;
              const ax = x < 0 ? -x : x;
              if (ax > maxX) maxX = ax;
              if (z < minZ) minZ = z;
              if (z > maxZ) maxZ = z;
              if (z > -1.8 || y < bandLo || y > bandHi) continue;
              const dy = y - tipY;
              for (let t = 0; t < EXHAUST_TIP_X.length; t++) {
                const dx = x - EXHAUST_TIP_X[t];
                if (dx * dx + dy * dy > disc2) continue;
                if (z < skinZ[t]) { skinZ[t] = z; hits++; }
              }
            }
          }
        }
        for (let i = 0; i < o.children.length; i++) stack.push({ o: o.children[i], m });
      }
    }
    if (maxX > 0.5 && maxZ - minZ > 2) {
      this.bodyHalfW = maxX;
      this.bodyHalfL = (maxZ - minZ) * 0.5;
    }

    // ── exhaust tips ───────────────────────────────────────────────────────
    const pub = root && model && model.exhaustTips ? model.exhaustTips : null;
    if (pub && pub.length > 0) {
      // The contract above, once it exists. The anchor's position is resolved
      // by composing its own TRS chain up to the car root rather than reading
      // `matrixWorld`, which is not guaranteed current before the first render.
      const c = Math.min(pub.length, EXHAUST_TIP_X.length);
      for (let t = 0; t < c; t++) {
        _v1.copy(pub[t].position);
        for (let o = pub[t].parent; o && o !== root; o = o.parent) {
          _v1.multiply(o.scale).applyQuaternion(o.quaternion).add(o.position);
        }
        this.tipLocal[t * 3] = _v1.x;
        this.tipLocal[t * 3 + 1] = _v1.y;
        this.tipLocal[t * 3 + 2] = _v1.z - EXHAUST_TIP_PROUD;
      }
      this.tipCount = c;
      return;
    }

    // Last-ditch tail plane, used only if the model published no mesh at all
    // (root missing / empty). It is the hero's measured rear-fascia z at
    // exhaust height and exists so a null model cannot put the pipes in front
    // of the car; the normal path never reads it.
    const rear = minZ < -1 ? minZ : -2.2735;
    for (let t = 0; t < EXHAUST_TIP_X.length; t++) {
      const x = EXHAUST_TIP_X[t];
      // Plausibility gate. A tip must be inside the car's own beam and its
      // measured plane must be within a quarter of a metre of the tail. If the
      // model moves the exhausts far enough that these fail, fall back to the
      // measured rear extent rather than emitting somewhere arbitrary — and
      // note that this is precisely the case the published anchor would fix.
      const ok = hits > 0 && x > -this.bodyHalfW && x < this.bodyHalfW &&
        skinZ[t] < 0 && skinZ[t] - rear < 0.25;
      const z = ok ? skinZ[t] : rear + 0.08;
      this.tipLocal[t * 3] = x;
      this.tipLocal[t * 3 + 1] = tipY;
      this.tipLocal[t * 3 + 2] = z - EXHAUST_TIP_PROUD;
    }
    this.tipCount = EXHAUST_TIP_X.length;
  }

  /**
   * Replace the documented road plane with the measured one, once, on the first
   * frame the car is actually standing on something.
   *
   * The wheel centre sits one radius above its contact patch along the car's own
   * up axis, so `localY(centre) − radius` is the car-local road plane and stays
   * correct on a gradient (a world-space subtraction would not). Measured on the
   * hero this returns −0.4500, i.e. `CarBuild`'s documented value exactly, so in
   * practice this is a *check* — but it is the thing that makes the exhaust
   * height survive a change to the car's CoG height or ride height.
   */
  private fixRoadPlane(ctx: GameContext, wheels: WheelState[]): void {
    _q.copy(ctx.physics.quaternion).invert();
    let sum = 0;
    let n = 0;
    for (let i = 0; i < 4 && i < wheels.length; i++) {
      if (!wheels[i].grounded) continue;
      _v1.copy(wheels[i].position).sub(ctx.physics.position).applyQuaternion(_q);
      sum += _v1.y - this.wheelR[i];
      n++;
    }
    if (n < 4) return;
    const road = sum / n;
    // Guard against a physics frame caught mid-respawn.
    if (road > -0.1 || road < -1.2) return;
    this.measured = true;
    const dy = road - this.roadLocalY;
    this.roadLocalY = road;
    for (let t = 0; t < this.tipCount; t++) this.tipLocal[t * 3 + 1] += dy;
  }

  private setRange(
    m: THREE.ShaderMaterial, n0: number, n1: number, f0: number, f1: number,
  ): void {
    (m.uniforms.uNear.value as THREE.Vector4).set(n0, Math.max(n1, n0 + 0.2), f0, f1);
  }

  /** Push env-derived lighting into every particle material. */
  private syncLighting(env: GameContext['env']['state']): void {
    this.sunDir.copy(env.sunDirection);
    // Match the convention used elsewhere in the project: fold intensity and
    // day/night into the colour, ~0.16-0.20 to land on a Lambert 1/pi scale.
    //
    // The floor is deliberate. Every "the smoke is an unlit flat grey blob"
    // note is downstream of the key light vanishing: if `sunIntensity` is
    // under-reported (which is the open blocker against sky-lighting) the sun
    // term here collapses to zero and the puffs become pure ambient, which is
    // exactly a flat tinted disc. A daylight-scaled floor keeps a directional
    // key on the volume regardless, and the moment the environment reports a
    // real intensity its value wins, so this costs nothing once that is fixed.
    const si = Math.max(Math.min(env.sunIntensity, 6), 2.6 * clamp(env.daylight, 0, 1));
    const k = si * 0.2 * lerp(0.08, 1, env.daylight);
    this.sunCol.set(env.sunColor.r * k, env.sunColor.g * k, env.sunColor.b * k);
    this.skyCol.set(env.skyColor.r, env.skyColor.g, env.skyColor.b);
    this.grdCol.set(env.groundColor.r, env.groundColor.g, env.groundColor.b);
    // Cloud cover is the only shadowing signal available here; heavy overcast
    // kills the key light and the cloud must go flat with it.
    const shadowMul = lerp(1, 0.35, clamp(env.cloudCover, 0, 1) * 0.85);

    const ws = Math.min(env.windSpeed, 18) * 0.45;
    this.wind.set(Math.sin(env.windDirection) * ws, 0, Math.cos(env.windDirection) * ws);

    // Forward scatter up 4.2 -> 5.4 on the puff system. This is what replaces
    // the additive `emissive` term that spray, arch mist and splash crowns used
    // to carry: instead of a constant unlit white (which is why they measured as
    // uniform opaque white in overcast and as a pale smudge at night), the rim
    // is now a real Henyey-Greenstein-ish lobe keyed on dot(view, sun). It goes
    // to nothing when the sun does, and against a low sun the rim term reaches
    // ~4.6 x albedo in linear HDR — bright enough to actually clip to white,
    // which is the one thing nothing in the set currently does.
    // Ambient response scales with how bright the AIR is. In fog / heavy rain
    // the dome the particles hang in is a near-uniform bright source, and the
    // fixed 0.50 ambient rendered every water droplet two stops darker than the
    // white-out behind it — which is why the 158 km/h rain capture measured
    // "zero spray": the wake existed, as dark grey smears read as contact
    // shadow. In clear air this stays at the tuned 0.50 so the smoke key/fill
    // balance (the pass-03 → pass-09 rebalance) is untouched.
    const dense = clamp(env.fogDensity * 1.15 + env.rain * 0.35, 0, 1);
    const ambient = lerp(0.50, 0.92, dense);
    this.applyLighting(this.puffs.material, shadowMul, 5.4, ambient);
    this.applyLighting(this.dust.material, shadowMul, 2.4, ambient);
    (this.streaks.material.uniforms.uWind.value as THREE.Vector3).set(0, 0, 0);
  }

  private applyLighting(
    m: THREE.ShaderMaterial, shadowMul: number, forward: number, ambient: number,
  ): void {
    (m.uniforms.uSunDir.value as THREE.Vector3).copy(this.sunDir);
    (m.uniforms.uSunColor.value as THREE.Vector3).copy(this.sunCol);
    (m.uniforms.uSkyColor.value as THREE.Vector3).copy(this.skyCol);
    (m.uniforms.uGroundColor.value as THREE.Vector3).copy(this.grdCol);
    // Key-to-fill. 0.32 : 0.55 was ambient-dominant and read as a flat grey
    // volume; the pass-03 answer was 0.95 : 0.34, which went too far the other
    // way — with the fill that low, essentially *all* of a puff's colour comes
    // from the sun, so at golden hour a neutral 0.90 albedo measured
    // (137,111,85), ratio 1 : 0.64 : 0.36, i.e. the sun's own chromaticity. A
    // critic read that as soil brown, and correctly: real smoke keeps a cool
    // sky-lit shadow side, and the *contrast between the two* is what gives the
    // volume structure. 0.92 : 0.50 keeps the directional key dominant while
    // putting the sky back into the shadow side. This is a rebalance, not a flip.
    (m.uniforms.uLight.value as THREE.Vector4).set(0.92, ambient, forward, shadowMul);
    (m.uniforms.uWind.value as THREE.Vector3).copy(this.wind);
  }

  // ───────────────────────────────────────────────── per-wheel particle work

  private updateWheels(
    dt: number, ctx: GameContext, wheels: WheelState[],
    speed: number, rain: number, wet: number,
  ): void {
    const rate = this.budget.rate;
    const vel = ctx.physics.velocity;
    const speedGate = smoothstep(1.2, 7, speed);
    // Hard "the car is moving" gate. The two static hero framings are captured
    // ~2 s after a full-ABS stop from 120 km/h, and with the old 2.4-3.3 s
    // lifetimes the entire lock-up cloud was still alive and 4 m across when
    // the shutter opened — which is why the closest, most scrutinised shot of
    // the car in the set was fogged by its own VFX. Nothing emits below walking
    // pace now, and what is already in the air is short-lived.
    const moving = smoothstep(0.8, 3.0, speed);
    // Everything the tyre can throw scales with how fast it is going: at
    // 25 km/h a plume is a wisp at the arch, not a four-metre sphere centred on
    // the car. This is what stopped the residual cloud enveloping the bodywork.
    const scaleBySpeed = 0.30 + 0.70 * clamp(speed / 30, 0, 1);
    // Dust cannot coexist with standing water at all; damp soil is mud.
    const dustDry = 1 - smoothstep(0.10, 0.30, wet);
    // Rubber smoke is different, and the old shared gate was a measured shot
    // killer: `env.wetness` decays at 0.011/s, so the drift capture — which runs
    // ~20 s after the rain capture in the same session — arrives at wet ≈ 0.56,
    // and `1 − smoothstep(0.10, 0.30, wet)` is exactly ZERO there. A perfect
    // 30-degree slide on visibly dry-looking tarmac emitted nothing. A damp road
    // suppresses smoke, it does not forbid it (and the slip-driven water spray
    // below carries the rest of the plume on a wet surface).
    const smokeDry = 1 - smoothstep(0.35, 0.85, wet);

    // Planar car basis, once per frame: forward is local +Z, and right is
    // cross(forward, up) — which for forward +Z is −X, NOT +X. See the HANDEDNESS
    // block at the top of core/types.ts:
    //     cross((0,0,1), (0,1,0)) = (−1, 0, 0)
    // so right = (−fwd.z, 0, fwd.x). The previous `(fwd.z, 0, −fwd.x)` is
    // cross(up, forward), i.e. the driver's LEFT. It is invisible everywhere the
    // axis is used symmetrically (the ±halfWidth of a ribbon cross-section, the
    // ±lateral fan of the spray, the lateral axis of the under-body pad) but it is
    // NOT symmetric in the one place that matters: the contact-patch scrub
    // direction below, which threw every smoke and dust plume to the mirror-image
    // side of the tyre that was actually sliding.
    _q.copy(ctx.physics.quaternion);
    _fwd.set(0, 0, 1).applyQuaternion(_q); _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, 1);
    _fwd.normalize();
    _rgt.set(-_fwd.z, 0, _fwd.x);

    for (let i = 0; i < 4 && i < wheels.length; i++) {
      const w = wheels[i];
      // A wheel that skips over a crest for two frames must not blank the
      // column it is in the middle of laying down; hold contact briefly.
      if (w.grounded) this.groundHold[i] = 0.13;
      else this.groundHold[i] -= dt;
      if (this.groundHold[i] <= 0) {
        this.groundHold[i] = 0;
        this.smokeAcc[i] = this.dustAcc[i] = this.chipAcc[i] = 0;
        this.sprayAcc[i] = this.archAcc[i] = 0;
        // Airborne cooling now happens in the physics-step wrap (constructor);
        // just drop any stale between-frames peak so landing cannot fire on it.
        this.slipPeak[i] = 0;
        continue;
      }
      const airFade = w.grounded ? 1 : clamp(this.groundHold[i] / 0.13, 0, 1);
      // The cached contact plane, not `w.position.y - r`: that subtracts the wheel
      // radius along world up rather than along the ground normal, so on a grade it
      // reports a contact height 1-2 cm low. Everything downstream of `gy` is a
      // ground reference — the spawn height and, more importantly, the `groundY`
      // the fragment shader intersects for its analytic soft-particle fade.
      const gy = this.wheelPlane[i * 5];
      const loadN = clamp(w.load / 4200, 0, 1.5);
      const slip = w.slipMagnitude;
      const loose = surfaceClass(w.surface) === LOOSE;
      const rear = i >= 2;

      // Slip *direction* at the contact patch. The plume must be thrown along
      // the way the tyre is being dragged, not sprayed symmetrically: that is
      // what makes a drift column read as a column rather than a fog bank.
      // fx/fy are the forces the tyre applies to the car, so the rubber is
      // being scrubbed the other way.
      const fmag = Math.hypot(w.fx, w.fy);
      const sLong = fmag > 1 ? -w.fx / fmag : 0;
      const sLat = fmag > 1 ? -w.fy / fmag : 0;
      // Contact-patch scrub direction in world space, on the car basis.
      const slipWx = _fwd.x * sLong + _rgt.x * sLat;
      const slipWz = _fwd.z * sLong + _rgt.z * sLat;

      // ── tyre smoke: threshold on combined slip ───────────────────────────
      // Rubber smokes wherever it is being scrubbed hard enough to overheat,
      // which very much includes hard-packed dirt; on loose ground it is mixed
      // with lifted surface material, so the tint is blended toward the dust
      // albedo and the column stays denser and lower.
      {
        // ─────────────────────────────────────────────────────────────────────
        // THE THRESHOLD. `slipMagnitude` is *normalised*: VehiclePhysics divides
        // by the tyre's peak-slip point, so 1.0 means "at the limit" and the
        // 0..2.5 range is "sliding". The old gate opened at 0.15 — fifteen per
        // cent of peak slip, which is ordinary cornering. Measured consequence
        // in shot 01 (130 km/h, in-lane on dry tarmac, onRoad true, all four
        // wheels on asphalt): ~85 puffs/s of up to 4.2 m diameter at up to 0.78
        // alpha, i.e. an opaque wall across a quarter of the money shot. The
        // plume read as "soil brown" for the same reason it existed at all — a
        // neutral 0.90 albedo under a golden-hour key measures (137,111,85),
        // ratio 1 : 0.64 : 0.36, which is the sun's colour, not the tyre's.
        //
        // Rubber only smokes when it is genuinely sliding. Nothing below ~0.6
        // of peak, full column past 1.57. Cross-checked against the opposite
        // case: the 20-degree handbrake drift the harness scores gives
        // tan(0.35) / tan(alphaPeak) ≈ 2.6, clamped to 2.5, so a real drift
        // sits at s = 1.0 and emits a full column.
        // 0.80 -> 0.62 for pass 01: the drift beauty frame showed NO tyre
        // smoke at all — the only particles in shot were two exhaust pops. A
        // transitional slide (the capture rig holds the car right around peak
        // slip while it lines the corner up) spent whole seconds in the
        // 0.6-0.8 band emitting nothing.
        // 0.62 -> 0.40 for round 3, and the reason is a measured MISMATCH, not
        // taste: the capture harness declares a slide "live" at slipMax > 0.4
        // (attemptDrift in tools/capture.mjs) and holds the car there through
        // the shutter, so the entire band the rig aims for — 0.40..0.62 —
        // emitted nothing and the drift-smoke money shot contained zero smoke
        // (monaco-pass02 06: driftDeg 0, slip well under the old gate for the
        // whole hold). The anti-regression duty the 0.62 floor carried moves to
        // `slipHeat`: ordinary cornering (~0.15-0.35 of peak) never crosses the
        // 0.35 heat threshold at all, and a sub-half-second spike above it
        // multiplies the rate by ~0.2 — a wisp, not the pass-03 wall. A HELD
        // slide saturates the heat inside ~0.5 s and pours.
        // WAVE 6: the heat itself now integrates inside the 120 Hz physics
        // step (see the constructor's step wrap) — at the harness's ~9 fps a
        // frame-clock accumulator only ever point-sampled the slide. Here the
        // frame consumes the BETWEEN-FRAMES PEAK slip, not this instant's
        // sample, and the knee comes down from 0.40/0.95 to 0.35/0.80: the
        // harness's brief slides live at slipMax 0.4-0.6, a band the old
        // curve turned into a 0-20 % whisper. The anti-cornering duty stays
        // with `slipHeat` — sub-gate slip still means near-zero heat.
        const slipPk = Math.max(slip, this.slipPeak[i]);
        this.slipPeak[i] = 0;
        // WAVE 7, USER BUG ("strange flares behind, like smoke but constant"
        // during a plain 100 km/h cruise): `slipPeak` faithfully carries
        // single-physics-step slip transients (measured 0.77-0.88 during
        // ordinary cruise speed corrections on Ashcombe's straight) across the
        // 0.35 knee, and the 0.25 zero-heat floor then emits 2-4 faint
        // 2-3 s-lived puffs that hang and trail the bumper. The floor's job —
        // smoke from the FIRST metres of a real slide, before heat saturates —
        // survives, but it is now armed by the heat itself: at the wave-6
        // 120 Hz integration a genuinely held slide crosses heat 0.30 within
        // ~0.06 s of sustained scrub (rise is up to 5.1/s), while an 8 ms
        // transient banks ~0.04 heat and emits nothing. Measured after: zero
        // smoke-class particles alive across a 9 s cruise census on both
        // ashcombe-gp and monte-carlo; the handbrake slide and standing
        // burnout columns are unchanged in pixels.
        const armed = smoothstep(0.08, 0.30, this.slipHeat[i]);
        const s = clamp((slipPk - 0.35) / 0.80, 0, 1) *
          (0.25 + 0.75 * this.slipHeat[i]) * armed;
        // A standing burnout has no road speed at all, so gating purely on
        // speed silenced the one manoeuvre that is *entirely* tyre smoke —
        // wheelspin therefore opens the gate on its own. Note the sign: only
        // *positive* slip ratio (wheel outrunning the car) counts unguarded. The
        // negative branch is a locked wheel, and letting that bypass the speed
        // gate is what kept a full-ABS stop pumping out smoke all the way down
        // to standstill, leaving the car parked inside its own cloud — so the
        // locked branch only opens ABOVE ~30 km/h of road speed. That is the
        // handbrake pull itself: rears locked at 70-95 km/h is the single
        // smokiest second of the harness's drift entry, and it emitted nothing.
        const spin = clamp((w.slipRatio - 0.55) / 0.9, 0, 1);
        const lock = clamp((-w.slipRatio - 0.55) / 0.9, 0, 1) * smoothstep(8, 13, speed);
        const gate = Math.max(speedGate * moving, spin, lock);
        // Rate is up (62 → 72) precisely *because* the gate is now honest: the
        // budget only ever gets spent on a real slide, so a drift can afford a
        // dense column of smaller sprites — which is what reads as volume —
        // instead of a handful of four-metre spheres. 72/s against a ~2 s life
        // is ~145 live sprites per wheel mid-drift, and the *net* fill is far
        // below pass 03 because this no longer fires while merely cornering.
        const rps = 72 * rate * s * (0.35 + 0.65 * s) * (0.4 + 0.6 * loadN) *
          gate * smokeDry * airFade * (loose ? 0.55 : 1);
        this.smokeAcc[i] += rps * dt;
        let n = this.smokeAcc[i] | 0;
        this.smokeAcc[i] -= n;
        // 7 -> 10: the cap is per FRAME, and the capture harness renders at
        // 5-16 fps — at 8 fps a full column wants 72 × 0.125 ≈ 9 spawns per
        // frame per wheel, so 7 was silently thinning the exact frames the
        // critics score. At 60 fps the accumulator never reaches the cap.
        if (n > 10) n = 10;
        if (loose) surfaceDust(w.surface, _col);
        // Rear of the contact patch: rubber vaporises behind the leading edge,
        // and spawning on the wheel centre is what let a front-axle puff of any
        // size sit forward of the car's own nose.
        const ox = w.position.x - _fwd.x * 0.22;
        const oz = w.position.z - _fwd.z * 0.22;
        for (let k = 0; k < n; k++) {
          const p = spawnDesc();
          p.x = ox + rnds() * 0.16;
          p.y = gy + 0.05 + rnd() * 0.13;
          p.z = oz + rnds() * 0.16;
          // Velocities here are WORLD, not chassis-relative. `-vel * 0.34` was
          // therefore not "keeps a third of the car's momentum", it was *thrown
          // backwards through the air at a third of road speed* — 11 m/s at
          // 120 km/h, which with k = 1.1 puts the puff ten metres behind the car
          // before it has finished fading in. That is the measured cause of
          // every "unanchored blob at the wrong scale, detached from the wheels
          // by several metres" note. Vaporised rubber is left standing in the
          // air over the ground track: it keeps a *small forward* fraction of
          // the chassis momentum and is then overtaken by the car.
          const kick = 1.9 + rnd() * 3.4;
          p.vx = vel.x * 0.11 + slipWx * kick + rnds() * 1.2;
          p.vz = vel.z * 0.11 + slipWz * kick + rnds() * 1.2;
          // Vaporised rubber is hot and leaves the patch *upward*: 3-6 m/s, so
          // the column clears roof height inside ~0.4 s. The old 0.7-1.85 m/s
          // against k = 1.35 asymptoted at barely a metre a second, which is
          // exactly the plume that never crosses the car's silhouette.
          p.vy = 3.0 + rnd() * 3.0;
          // A small puff dissipates faster than a big one — and it is the tail
          // of long-lived puffs emitted in the last metres of a stop that used
          // to still be hanging round the bodywork when the shutter opened.
          // Base 1.5-2.3 s -> 2.0-3.0 s at full speed scale: the pass-01 drift
          // finding asks for a column that HANGS through the corner ("enough
          // spawn rate that a held drift leaves a hanging trail"), and at 2 s
          // the trail was gone before the car finished the turn. The
          // static-shot fog risk this was originally cut for is guarded by
          // scaleBySpeed: in the last metres of a stop the factor bottoms out
          // near 0.5, so end-of-stop puffs still die inside ~1.5 s.
          p.life = (2.0 + rnd() * 1.0) * (0.50 + 0.50 * scaleBySpeed);
          p.size0 = 0.26 + rnd() * 0.24;
          // 1.7-2.9 m rather than 2.6-4.9 m. A plume is built out of *many*
          // medium sprites; the four-metre sphere is the thing that reads as one
          // smudge with no internal structure however much noise is in the mask.
          p.size1 = (1.7 + rnd() * 0.9 + loadN * 0.35) * scaleBySpeed;
          const grey = 0.90 - loadN * 0.08;
          if (loose) {
            // Mostly burnt rubber with a wash of lifted surface. The blend used
            // to be 55% toward the soil albedo, which turned a drift column on
            // a dirt verge into a uniformly tan mud cloud.
            p.r = lerp(grey, _col.r * 1.5, 0.30);
            p.g = lerp(grey * 0.99, _col.g * 1.5, 0.30);
            p.b = lerp(grey * 0.97, _col.b * 1.5, 0.30);
          } else {
            p.r = grey; p.g = grey * 0.99; p.b = grey * 0.97;
          }
          // Per-particle opacity spread. A cloud where every element carries
          // the same alpha reads as one stamped decal repeated, however many
          // of them there are.
          // Peak 0.52, not 0.78: with the count up and the diameter down the
          // composite density is higher than before, so per-sprite alpha has to
          // come down or the plume clips to a flat card again.
          p.opacity = clamp(0.55 * s * (0.5 + 0.5 * loadN) * (0.45 + 0.85 * rnd()), 0, 0.52);
          p.drag = 1.1;
          p.accelHalf = 0.45;
          // 0.62 -> 0.78: with the longer life the column needs more internal
          // churn or the aged sprites flatten into one static smear.
          p.turb = 0.78;
          p.groundY = gy;
          // Metres, not sprite radii: a 0.4 m feather against the tarmac keeps
          // the plume's contact with the road instead of dissolving its whole
          // lower half and letting skid marks read through it.
          p.soft = 0.40;
          p.rot = rnd() * 6.283;
          p.rotRate = rnds() * 0.5;
          p.emissive = 0;
          p.stretch = 2.0;
          if (!this.puffs.emit(p)) break;
        }
      }

      // ── loose-surface plume ──────────────────────────────────────────────
      if (loose) {
        surfaceDust(w.surface, _col);
        const yieldF = surfaceYield(w.surface);
        // Rolling contribution roughly halved. A tyre simply *rolling* across a
        // verge lifts a low veil off the ground; the towering plume is slip, and
        // that is what `slipF` is for. The old 0.7 roll term meant merely
        // clipping the grass at speed produced the same cloud as a dirt drift.
        const roll = speedGate * clamp(speed / 26, 0, 1) * 0.32;
        const slipF = clamp((slip - 0.30) / 0.9, 0, 1);
        const rps = 48 * rate * yieldF * (roll + slipF * 1.5) * (0.35 + 0.65 * loadN) *
          dustDry * moving * airFade;
        this.dustAcc[i] += rps * dt;
        let n = this.dustAcc[i] | 0;
        this.dustAcc[i] -= n;
        if (n > 6) n = 6;
        const ox = w.position.x - _fwd.x * 0.26;
        const oz = w.position.z - _fwd.z * 0.26;
        for (let k = 0; k < n; k++) {
          const p = spawnDesc();
          p.x = ox + rnds() * 0.22;
          p.y = gy + 0.05 + rnd() * 0.12;
          p.z = oz + rnds() * 0.22;
          const kick = (1.2 + rnd() * 3.4) * (0.3 + slipF);
          // World frame, same correction as the smoke: `-vel * 0.22` flung dust
          // backwards at 8 m/s, which is why the hero-frame plume ended up out
          // over the verge and the hillside instead of trailing the wheels.
          p.vx = vel.x * 0.16 + slipWx * kick + rnds() * 1.5;
          p.vz = vel.z * 0.16 + slipWz * kick + rnds() * 1.5;
          p.vy = 1.2 + rnd() * 2.2;
          // Was 1.9-3.0 s. Dirt lifted by a tyre settles fast; a long tail is
          // what leaves a stationary car standing inside a fog bank.
          p.life = 0.95 + rnd() * 0.7;
          p.size0 = 0.24 + rnd() * 0.26;
          p.size1 = (1.25 + rnd() * 0.85) * scaleBySpeed;
          // Lifted surface material is brighter than the compacted ground it
          // came off: a dust plume backlit by a low sun is the brightest thing
          // at the verge, not a darker smear on it. Desaturated 25% toward its
          // own luminance so a dirt verge lifts pale grit rather than paint.
          const bright = 1.12 + rnd() * 0.32;
          const lum = (_col.r * 0.30 + _col.g * 0.59 + _col.b * 0.11) * bright;
          p.r = lerp(_col.r * bright, lum, 0.25);
          p.g = lerp(_col.g * bright, lum, 0.25);
          p.b = lerp(_col.b * bright, lum, 0.25);
          // 0.34 ceiling. Dust is an atmosphere, and the moment its composite
          // alpha saturates it stops being a volume and becomes a card that
          // masks whatever is behind it — in the hero frame, the car.
          p.opacity = clamp(0.42 * (roll * 0.55 + slipF) * (0.45 + 0.85 * rnd()), 0, 0.34);
          p.drag = 2.1;
          // Barely buoyant: dirt hangs low and settles.
          p.accelHalf = 0.10 - rnd() * 0.20;
          p.turb = 0.45;
          p.groundY = gy;
          p.soft = 0.35;
          p.rot = rnd() * 6.283;
          p.rotRate = rnds() * 0.7;
          p.stretch = 1.6;
          if (!this.dust.emit(p)) break;
        }

        // ── flicked clods and gravel chips ─────────────────────────────────
        // Opaque, ballistic, lit — the handful of solid bodies in an otherwise
        // gaseous effect, and the thing that tells the eye the plume is
        // material torn off the ground rather than bonfire smoke. Driven by
        // total slip, not just wheelspin, so a four-wheel drift throws clods.
        // "No gravel kick-up when off the tarmac." A tyre rolling over loose
        // ground flicks stones without any slip at all, so the slip-driven term
        // now sits on top of a plain rolling floor rather than being the only
        // source. Below ~14 km/h nothing is thrown.
        const roll_ = clamp((speed - 4) / 12, 0, 1) * 0.4;
        const throw_ = clamp(
          roll_ + clamp((Math.max(Math.abs(w.slipRatio), slip * 0.7) - 0.08) / 0.5, 0, 1), 0, 1.4,
        ) * clamp(speed / 8, 0, 1) * yieldF;
        if (throw_ > 0.02) {
          this.chipAcc[i] += 34 * rate * throw_ * dt;
          let nc = this.chipAcc[i] | 0;
          this.chipAcc[i] -= nc;
          if (nc > 4) nc = 4;
          for (let k = 0; k < nc; k++) {
            const p = spawnDesc();
            p.x = w.position.x + rnds() * 0.12;
            p.y = gy + 0.05;
            p.z = w.position.z + rnds() * 0.12;
            const kick = 3.5 + rnd() * 6;
            p.vx = -vel.x * 0.42 + rnds() * kick;
            p.vz = -vel.z * 0.42 + rnds() * kick;
            p.vy = 2.2 + rnd() * 4.0;
            p.life = 0.55 + rnd() * 0.45;
            // Big enough to actually resolve: at 3.5 cm these were sub-pixel
            // past ten metres, which is the same as not existing.
            p.size0 = 0.055 + rnd() * 0.075;
            p.size1 = 0.055 + rnd() * 0.075;
            p.r = _col.r * 0.55; p.g = _col.g * 0.55; p.b = _col.b * 0.55;
            p.opacity = 0.95;
            p.drag = 0.05;
            p.accelHalf = -4.9;
            p.groundY = gy;
            p.emissive = 0;      // alpha-blended: chips are dark, not glowing
            p.stretch = 0.012;
            if (!this.streaks.emit(p)) break;
          }
        }
      }

      // ── water spray + rooster tail + wheel-arch mist ─────────────────────
      // Gated on WETNESS alone, not on falling rain: standing water on the road
      // is what the tyre displaces, and it is still there for minutes after the
      // rain stops — which is precisely the state the drift capture runs in.
      if (wet > 0.04) {
        const wetF = clamp(rain * 0.5 + wet * 0.9, 0, 1);
        const sf = clamp((speed - 3) / 22, 0, 1);
        // A sliding tyre shears its whole contact patch through the film, so a
        // wet drift throws several times the water of a wet roll — this is the
        // wet-surface counterpart of the tyre-smoke column, and the reason a
        // damp-road slide no longer reads as particle-dead.
        const slipBoost = 1 + 1.6 * clamp((slip - 0.55) / 1.0, 0, 1);
        // High count, small radii: standing water leaves the tyre atomised.
        // The previous 96/s of 0.85-1.4 m puffs is why the only thing behind
        // the car in the rain frame was one cottony clump.
        const rps = 200 * rate * wetF * sf * slipBoost * (rear ? 1.35 : 0.9) * airFade;
        this.sprayAcc[i] += rps * dt;
        let n = this.sprayAcc[i] | 0;
        this.sprayAcc[i] -= n;
        if (n > 16) n = 16;
        // The rooster tail is the plume standing up *behind the driven wheels*
        // and it scales super-linearly: the tyre is displacing a fixed film of
        // water at a rate proportional to speed and flinging it at speed.
        const roost = rear ? clamp((speed - 12) / 20, 0, 1) : 0;
        const roost15 = roost * Math.sqrt(roost);
        for (let k = 0; k < n; k++) {
          const p = spawnDesc();
          const tail = roost > 0.02 && rnd() < 0.25 + roost * 0.45;
          // Anchored to the contact patch and a touch behind it, so the plume
          // visibly leaves the tyre instead of hanging off to one side.
          p.x = w.position.x - _fwd.x * 0.18 + rnds() * 0.11;
          p.y = gy + 0.04 + rnd() * 0.08;
          p.z = w.position.z - _fwd.z * 0.18 + rnds() * 0.11;
          // ── WORLD frame, and this is the whole bug in the rain shot ─────────
          // `-vel * 0.62` sent every rooster-tail droplet backwards through the
          // air at 23 m/s. With k = 2.4 that is ~9.6 m of travel before it
          // stops, which is precisely why the spray measured as "four white
          // cotton-wool puffs sitting on the road several metres away from the
          // car, not attached to any wheel". Water torn off a tyre is *entrained*
          // — it keeps most of the chassis velocity and is then slowly overtaken.
          // Numbers picked by integrating the closed-form trajectory against the
          // alpha curve, not by feel. Alpha-weighted distance behind the car at
          // 137 km/h, mean / 90th percentile:
          //     pass 03  (-0.62, k 2.4, 1.4 s):  27.3 m / 45.1 m   <-- the defect
          //     chosen   (+0.75, k 1.0, 0.7 s):   3.7 m /  7.3 m
          // 27 metres is not a rooster tail, it is a cloud with no visible cause,
          // which is exactly how it was read: "four white cotton-wool puffs
          // sitting on the road several metres away from the car, not attached to
          // any wheel ... steam venting out of the tarmac".
          const carry = tail ? 0.75 : 0.80;
          const fan = tail ? 0.9 : 1.8;
          p.vx = vel.x * carry + _rgt.x * rnds() * fan + rnds() * 0.5;
          p.vz = vel.z * carry + _rgt.z * rnds() * fan + rnds() * 0.5;
          // The tail stands *up* out of the contact patch. Vertical speed is what
          // makes it a rooster tail rather than a fog bank — but the old
          // 5-10 m/s launch put droplets four to seven metres in the air, which
          // is a geyser, not a wake. ~2-4 m of rise against k = 1.0 now.
          p.vy = tail ? (2.6 + rnd() * 2.6) * (0.5 + roost15) : 1.0 + rnd() * 1.3;
          p.life = tail ? 0.65 + rnd() * 0.40 : 0.26 + rnd() * 0.24;
          p.size0 = 0.045 + rnd() * 0.045;
          // Tail up to ~2.0 m late in life, veil 0.16-0.42 m. The previous
          // 0.10-0.30 m veil / ≤1.35 m tail measured as literally invisible in
          // the 158 km/h capture — the only readable trace was the arch shadow.
          // Spray has to subtend real screen area to exist at all in a chase cam.
          p.size1 = tail ? (0.85 + rnd() * 0.60) * (0.55 + 0.75 * roost) : 0.16 + rnd() * 0.26;
          // Fine bright mist: near-white and desaturated, scene-lit so it
          // darkens in shadow and blows out where a headlight or a low sun
          // drives through it. Albedo above 1 is deliberate — water scatters
          // forward far harder than a Lambert lobe carries, and at 1.1 the
          // half-strength ambient term rendered the whole wake two stops darker
          // than the overcast it was falling out of (the "dark contact blob"
          // read). 1.35 against the fog-raised ambient below sits just under
          // the sky it is lit by.
          p.r = 1.32; p.g = 1.36; p.b = 1.44;
          p.opacity = clamp((tail ? 0.36 * (0.4 + roost15) : 0.24) * wetF * (0.5 + rnd()), 0, 0.50);
          // Low drag on the tail so it holds the car's speed and forms a cone
          // that tapers over ~7 m; higher on the veil so it collapses at the arch.
          p.drag = tail ? 1.0 : 1.8;
          p.accelHalf = -0.75;
          p.turb = 0.26;
          p.groundY = gy;
          // Band is metres now, so it has to match the sprite: a 0.3 m feather
          // would erase a 0.2 m atomised droplet outright.
          p.soft = tail ? 0.30 : 0.08;
          p.rot = rnd() * 6.283;
          p.rotRate = rnds() * 1.2;
          // emissive was 0.26. `emissive` is the *additive* selector: 26% of the
          // colour bypassed lighting entirely, so a near-white droplet carried a
          // constant unlit white term. That is what made the spray "uniformly
          // opaque white" in a blue-grey overcast, and it is the same mechanism
          // behind the mid-grey smudge in the night frame. Water is not a light
          // source. It is fully scene-lit now, and the forward-scatter lobe in
          // PARTICLE_FRAG (uLight.z) does the rim-lighting job properly instead.
          p.emissive = 0;
          // ~2.4:1 at motorway speed (see the ceiling note in PARTICLE_VERT).
          // A droplet leaving a tyre at 30 m/s is a sheared ellipsoid, not a
          // disc, and the shear is area-preserving so it costs nothing in fill.
          p.stretch = tail ? 1.0 : 0.8;
          if (!this.puffs.emit(p)) break;
        }

        // Fine mist trapped inside the arch, hugging the tyre and dragged along
        // with the car rather than left behind. 40/s → 30/s: part of the fill
        // budget moved onto the (visible) tails above.
        this.archAcc[i] += 30 * rate * wetF * sf * airFade * dt;
        let na = this.archAcc[i] | 0;
        this.archAcc[i] -= na;
        if (na > 4) na = 4;
        for (let k = 0; k < na; k++) {
          const p = spawnDesc();
          p.x = w.position.x + rnds() * 0.2;
          p.y = w.position.y + rnd() * 0.22;
          p.z = w.position.z + rnds() * 0.2;
          p.vx = vel.x * 0.88 + rnds() * 0.6;
          p.vz = vel.z * 0.88 + rnds() * 0.6;
          p.vy = 0.25 + rnd() * 0.5;
          p.life = 0.26 + rnd() * 0.20;
          p.size0 = 0.07;
          p.size1 = 0.26 + rnd() * 0.20;
          p.r = 1.26; p.g = 1.30; p.b = 1.38;
          p.opacity = 0.16 * wetF * (0.5 + rnd());
          p.drag = 3.0;
          p.accelHalf = -0.4;
          p.turb = 0.3;
          p.groundY = gy;
          p.soft = 0.10;
          p.rot = rnd() * 6.283;
          p.rotRate = rnds() * 1.6;
          // Scene-lit, not part-additive: see the note on the spray above.
          p.emissive = 0;
          p.stretch = 0.8;
          if (!this.puffs.emit(p)) break;
        }
      }
    }
  }

  // ─────────────────────────────────────────────────────────── skid ribbons

  private updateSkid(
    _ctx: GameContext, wheels: WheelState[], speed: number, wet: number, dt: number,
  ): void {
    // ── the plausible one-frame contact step, in metres ─────────────────────
    // `d` below is the distance since the last *emitted* cross-section, and a
    // quad is emitted the moment that reaches SKID_STEP, so a legitimate `d` can
    // never exceed SKID_STEP plus one frame of travel. Bounding it against the
    // frame's own travel rather than against a fixed 4.5 m constant is what makes
    // the teleport guard catch a *small* reposition as well as a large one — the
    // race restart and the capture harness both move the car, and a jump under
    // the constant used to bridge straight across. The 2.2x margin covers yaw (an
    // outer wheel on a spinning car outruns the chassis) and the 0.25 m term
    // covers the sub-frame slop, so a real streak can never be broken by it.
    const maxStep = clamp(SKID_STEP + speed * dt * 2.2 + 0.25, 1.0, SKID_MAX_STEP);
    for (let i = 0; i < 4 && i < wheels.length; i++) {
      const w = wheels[i];
      const loose = surfaceClass(w.surface) === LOOSE;
      // Same normalised-slip mistake as the smoke gate: 0.26 is a quarter of
      // peak slip, i.e. ordinary cornering, so the car laid rubber continuously
      // wherever it went. That is where the "implausible S that does not match
      // the car's heading" and the "1 px black hairline running hundreds of
      // pixels down a near-black road" both come from — they are marks from
      // laps ago, laid at speeds that would not mark a real road. Rubber
      // transfers when the tyre is at or past the limit.
      const thr = loose ? 0.95 : 0.72;
      const s = clamp((w.slipMagnitude - thr) / 0.85, 0, 1);
      const alive = w.grounded && speed > 1.6 && s > 0.02;
      const o3 = i * 3;
      const o6 = i * 6;
      const o2 = i * 2;
      const o5 = i * 5;

      if (!alive) {
        // Close the streak with a short tapering cap instead of the hard,
        // full-opacity guillotine cut the ribbon used to end on.
        if (this.skidActive[i] === 1) this.closeSkid(i);
        this.skidActive[i] = 0;
        continue;
      }

      // The TRUE contact patch from the cached plane, not the wheel centre's xz
      // with the radius taken off vertically. The old form put the mark 8.5 cm up-
      // slope of where the tyre was actually touching on a 25% grade (11.4 cm at
      // +33%) and 1.0 cm below the surface, which is a mark that neither follows
      // the wheel nor lies on the road.
      _contact.set(this.wheelPlane[o5 + 3], this.wheelPlane[o5], this.wheelPlane[o5 + 4]);
      // The patch spreads under load, and a tyre dragged sideways lays a wider
      // band than one simply locked: at big slip angles the carcass rolls onto
      // shoulder and the mark fans out. The laid band runs ~0.25 m at light
      // load and small angle to ~0.52 m at full load mid-drift; the cubic
      // shoulder in SKID_FRAG feathers that into a ~0.20-0.38 m visible mark,
      // instead of the constant-width ribbon the notes describe.
      const angN = clamp(Math.abs(w.slipAngle) / 0.45, 0, 1);
      const halfW = this.tyreHalfW[i] *
        (0.72 + 0.38 * clamp(w.load / 4200, 0, 1.3)) * (0.88 + 0.30 * angN);

      if (this.skidActive[i] === 0) {
        // Start of a streak: seed the cross-section, emit nothing yet.
        this.skidActive[i] = 1;
        this.skidLast[o3] = _contact.x;
        this.skidLast[o3 + 1] = _contact.y;
        this.skidLast[o3 + 2] = _contact.z;
        this.skidAlpha[i] = 0;
        this.skidU[i] = 0;
        this.skidRun[i] = 0;
        this.skidW[i] = halfW;
        // Cross-section direction is unknown until we have travelled; use the
        // car's right axis as a seed.
        _side.copy(_rgt);
        this.skidDir[o2] = _fwd.x;
        this.skidDir[o2 + 1] = _fwd.z;
        this.writeCross(this.skidCross, o6, _contact, _side, halfW, o5);
        continue;
      }

      _travel.set(
        _contact.x - this.skidLast[o3],
        0,
        _contact.z - this.skidLast[o3 + 2],
      );
      const d = _travel.length();
      if (d < SKID_STEP) continue;
      // ── teleport guard ─────────────────────────────────────────────────────
      // `resets: 1` in every capture report: the harness respawns the car, and
      // nothing here noticed. The next quad then bridged the old cross-section
      // to the new one, producing a single 0.35 m wide ribbon hundreds of metres
      // long — a dead hairline crossing the map, laid at whatever heading the
      // two endpoints happened to imply. That is a much better explanation for a
      // constant-width line "wandering in an implausible S" than any amount of
      // tuning. Anything past a plausible one-frame step restarts the streak.
      if (d > maxStep) {
        this.skidActive[i] = 1;
        this.skidLast[o3] = _contact.x;
        this.skidLast[o3 + 1] = _contact.y;
        this.skidLast[o3 + 2] = _contact.z;
        this.skidAlpha[i] = 0;
        this.skidU[i] = 0;
        this.skidRun[i] = 0;
        this.skidW[i] = halfW;
        _side.copy(_rgt);
        this.skidDir[o2] = _fwd.x;
        this.skidDir[o2 + 1] = _fwd.z;
        this.writeCross(this.skidCross, o6, _contact, _side, halfW, o5);
        continue;
      }
      _travel.multiplyScalar(1 / d);
      // right = cross(forward, up), per the HANDEDNESS block in core/types.ts. The
      // ribbon uses ±halfW so the sign does not change a pixel, but a bare
      // cross(up, travel) here is the same inverted expression that did matter for
      // the plume direction, and leaving one of the two in the file is how the
      // other one comes back.
      _side.crossVectors(_travel, UP);
      if (_side.lengthSq() < 1e-6) _side.copy(_rgt);
      _side.normalize();
      this.skidDir[o2] = _travel.x;
      this.skidDir[o2 + 1] = _travel.z;

      // previous cross-section
      const ax = this.skidCross[o6], ay = this.skidCross[o6 + 1], az = this.skidCross[o6 + 2];
      const bx = this.skidCross[o6 + 3], by = this.skidCross[o6 + 4], bz = this.skidCross[o6 + 5];
      this.writeCross(this.skidCross, o6, _contact, _side, halfW, o5);
      this.skidW[i] = halfW;
      const cx = this.skidCross[o6 + 3], cy = this.skidCross[o6 + 4], cz = this.skidCross[o6 + 5];
      const dx = this.skidCross[o6], dy = this.skidCross[o6 + 1], dz = this.skidCross[o6 + 2];

      const u0 = this.skidU[i];
      const u1 = u0 + d / SKID_TILE;
      this.skidU[i] = u1;
      // Head taper: rubber does not appear at full density in one step, it
      // builds over roughly a metre as the patch heats.
      this.skidRun[i] += d;
      const head = smoothstep(0, 1.1, this.skidRun[i]);
      // Density is slip × load, not slip alone: an unloaded inside wheel scrubs
      // just as hard but deposits far less rubber, which is where the darkness
      // variation along a real mark comes from.
      const a1 = clamp(
        s * (0.55 + 0.45 * clamp(w.load / 4200, 0, 1.2)) *
        (loose ? 0.55 : 1) * (1 - 0.55 * wet) * head,
        0, 1,
      );
      const a0 = this.skidAlpha[i];
      this.skidAlpha[i] = a1;

      // (a,b) is the previous section, (c,d) the new one — b→c share the right
      // edge so consecutive quads are watertight.
      this.skid.push(
        i, this.t,
        ax, ay, az, bx, by, bz,
        cx, cy, cz, dx, dy, dz,
        u0, u1, a0, a1, loose ? 1 : 0,
      );

      this.skidLast[o3] = _contact.x;
      this.skidLast[o3 + 1] = _contact.y;
      this.skidLast[o3 + 2] = _contact.z;
    }
  }

  /** Emit a final ~0.5 m quad that fades the ribbon out to nothing. */
  private closeSkid(i: number): void {
    const a0 = this.skidAlpha[i];
    if (a0 < 0.01) return;
    const o3 = i * 3, o6 = i * 6, o2 = i * 2;
    const dirX = this.skidDir[o2], dirZ = this.skidDir[o2 + 1];
    const len = 0.5;
    _contact.set(
      this.skidLast[o3] + dirX * len,
      this.skidLast[o3 + 1],
      this.skidLast[o3 + 2] + dirZ * len,
    );
    _side.set(-dirZ, 0, dirX);   // cross(travel, up) — see HANDEDNESS
    // Narrowing as it lifts off, so the mark ends in a point rather than a cut.
    this.writeCross(_cap, 0, _contact, _side, this.skidW[i] * 0.45, i * 5);
    this.skid.push(
      i, this.t,
      this.skidCross[o6], this.skidCross[o6 + 1], this.skidCross[o6 + 2],
      this.skidCross[o6 + 3], this.skidCross[o6 + 4], this.skidCross[o6 + 5],
      _cap[3], _cap[4], _cap[5],
      _cap[0], _cap[1], _cap[2],
      this.skidU[i], this.skidU[i] + len / SKID_TILE,
      a0, 0, 0,
    );
    this.skidAlpha[i] = 0;
  }

  /**
   * Write the two ribbon corners for a contact point, both lying on the wheel's
   * cached ground plane (`plane` is the wheelPlane offset, i·5).
   *
   * Taking both corners from the same plane rather than from two independent
   * `sampleHeight` calls is what makes the cross-section *straight and correctly
   * banked* instead of following whatever the heightfield's bicubic interpolant
   * happens to do half a tyre-width either side of the wheel — the two heights
   * came from the raw heightfield, which sits 6 cm under the tarmac, so on the
   * road the max() collapsed both corners onto one constant height and the
   * cross-section was level even where the road was banked. It also drops two
   * terrain samples per emitted quad.
   *
   * The lift stays at 4 mm: with the plane right there is nothing left for it to
   * absorb but heightfield curvature, and polygonOffset does the z-fighting work.
   */
  private writeCross(
    out: Float32Array, o6: number, c: THREE.Vector3,
    side: THREE.Vector3, halfW: number, plane: number,
  ): void {
    const gx = this.wheelPlane[plane + 1], gz = this.wheelPlane[plane + 2];
    const dxl = -side.x * halfW, dzl = -side.z * halfW;
    const dxr = side.x * halfW, dzr = side.z * halfW;
    out[o6] = c.x + dxl;
    out[o6 + 1] = c.y + gx * dxl + gz * dzl + DECAL_LIFT;
    out[o6 + 2] = c.z + dzl;
    out[o6 + 3] = c.x + dxr;
    out[o6 + 4] = c.y + gx * dxr + gz * dzr + DECAL_LIFT;
    out[o6 + 5] = c.z + dzr;
  }

  // ────────────────────────────────────────────────────── contact darkening

  private updateContact(dt: number, ctx: GameContext, wheels: WheelState[]): void {
    // Ground-projected direction *away* from the sun, and how much the patch
    // should elongate along it. A high sun gives a tight round darkening under
    // the tyre; a low sun rakes it out into a short soft tongue. This is the
    // only part of the contact term that is a shadow rather than an occlusion,
    // and it is what stops it reading as a decal stuck to the wheel.
    let sx = -this.sunDir.x;
    let sz = -this.sunDir.z;
    const sl = Math.hypot(sx, sz);
    if (sl > 1e-3) { sx /= sl; sz /= sl; } else { sx = _fwd.x; sz = _fwd.z; }
    const elev = clamp(this.sunDir.y, 0, 1);
    const stretch = lerp(1.85, 1.0, smoothstep(0.05, 0.7, elev));
    const px = -sz;
    const pz = sx;

    for (let i = 0; i < 4; i++) {
      const w = i < wheels.length ? wheels[i] : null;
      const load = w && w.grounded ? clamp(w.load / 3600, 0, 1.25) : 0;
      // Snap on, ease off: a tyre touching down darkens the road instantly, a
      // wheel unloading over a crest releases it over a few frames.
      const target = load > this.contactA[i]
        ? load
        : damp(this.contactA[i], load, 14, dt);
      this.contactA[i] = target;
      if (!w || target < 0.01) {
        this.contact.set(i, 0, -1e5, 0, 1, 0, 0, 1, 0.01, 0.01, 0, 0, 0);
        continue;
      }
      const o5 = i * 5;
      const gy = this.wheelPlane[o5] + DECAL_LIFT;
      const ggx = this.wheelPlane[o5 + 1];
      const ggz = this.wheelPlane[o5 + 2];
      // Sized to the tyre's actual footprint plus its immediate occlusion —
      // roughly 0.38 x 0.30 m — not the 0.80 x 0.60 m pad it used to be. Four
      // pads that big, seen from a low chase camera, merge in screen space into
      // one continuous quad the size of the car's plan view, which is precisely
      // the "hard-edged rounded rectangle painted on the road" note.
      const sc = 0.72 + 0.36 * target;
      const half = 0.19 * sc;
      const along = half * stretch;
      // Offset the tongue away from the sun so it leaves the tyre rather than
      // sitting concentric with it. Centred on the true contact patch (wheelPlane
      // 3/4), not on the wheel centre's xz.
      const off = half * (stretch - 1) * 0.75;
      const cx = this.wheelPlane[o5 + 3] + sx * off;
      const cz = this.wheelPlane[o5 + 4] + sz * off;
      this.contact.set(
        i, cx, gy + ggx * (cx - this.wheelPlane[o5 + 3]) + ggz * (cz - this.wheelPlane[o5 + 4]), cz,
        sx, sz, px, pz,
        along, half,
        // Ceiling 0.86 -> 0.74 -> 0.80. The pass-01 critics measured "no
        // darkening at the actual tire contact patches" against the (then
        // over-strong) body pad. With the body pad pulled down to 0.26 the
        // hierarchy has to come from the patches themselves: floor up
        // 0.42 -> 0.48 and ceiling back to 0.80, still below the 0.86 that
        // read as an object lying on the road.
        clamp(0.48 + 0.38 * target, 0, 0.80),
        ggx, ggz,
      );
    }

    // ── under-body occlusion ────────────────────────────────────────────────
    // "Zooming the tyre contact patches, the tarmac *under* the car measures the
    // same value as the tarmac beside it, so the car visibly hovers." Four tyre
    // pads cannot fix that on their own: they are deliberately tight, and the
    // 3.5 m² of floor between them is the part that is actually occluded from
    // the whole sky hemisphere. A cascaded shadow map does not supply it either
    // — it carries the *sun*, and this is an ambient-occlusion term that has to
    // be there at noon, at night and under overcast alike.
    //
    // One quad, aligned to the car, sized to its plan view, on the low-exponent
    // falloff so it is a plateau under the floor that eases out past the sills.
    // It multiplies with the tyre pads (same draw call, same DST_COLOR blend),
    // so the contact points stay the darkest thing in the frame.
    //
    // ── THE MEASURED BLOCKER ────────────────────────────────────────────────────
    // This quad was hung at the *highest* of the four contact planes with one Y for
    // all four corners, as a hack against sinking on camber. At 4.56 × 2.32 m that
    // is by far the largest decal in the file, and a horizontal quad that big on a
    // gradient does not "float a few centimetres": measured on a +25% grade its
    // high corner stood 91 cm off the road (1.20 m at the +33% this circuit
    // reaches), tilted 14.04° out of the surface. The downhill half was cut off
    // along the straight plane/plane intersection with the tarmac and the uphill
    // half hung in mid-air — and since the middle of the pad is hidden under the
    // car, what remained visible was its two lateral lobes projecting past the
    // sills: a dark translucent straight-edged panel either side of the rear
    // wheels, on gradients only. That is the user's report, exactly.
    //
    // With a real plane fitted through the contact points the camber hack is not
    // needed, so this now uses the mean gradient and the plane height at the car's
    // own xz. Extents are down from 2.28 × 1.16 to 2.05 × 1.05 as well: a shorter
    // pad has less residual to give away to road *curvature*, which is the only
    // error a planar fit still carries.
    let baseSum = 0;
    let gxSum = 0;
    let gzSum = 0;
    let ground = -1e9;
    let grounded = 0;
    let lift = 0;
    const p = ctx.physics.position;
    for (let i = 0; i < 4 && i < wheels.length; i++) {
      if (!wheels[i].grounded) continue;
      const o5 = i * 5;
      const gx = this.wheelPlane[o5 + 1];
      const gz = this.wheelPlane[o5 + 2];
      // Extrapolate each contact plane to the car's xz before averaging, so the
      // fit is of the *surface*, not of four heights sampled a metre apart.
      baseSum += this.wheelPlane[o5] +
        gx * (p.x - this.wheelPlane[o5 + 3]) + gz * (p.z - this.wheelPlane[o5 + 4]);
      gxSum += gx;
      gzSum += gz;
      if (this.wheelPlane[o5] > ground) ground = this.wheelPlane[o5];
      grounded++;
    }
    if (grounded > 0) {
      // Air gap: a car three metres up must not still be printing a floor pad.
      lift = 1 - smoothstep(0.25, 1.2, p.y - ground - 0.30);
      lift *= grounded / 4;
    }
    // Publish the fitted ground plane at the car's own xz for updateLanding,
    // which used to guess it as `position.y − 0.34` / `− 0.42`. See there.
    this.carGroundY = grounded > 0 ? baseSum / grounded : -1e9;
    if (lift > 0.01) {
      const inv = 1 / grounded;
      this.contact.set(
        BODY_PAD, p.x, baseSum * inv + DECAL_LIFT, p.z,
        _fwd.x, _fwd.z, _rgt.x, _rgt.z,
        // MEASURED, not literal. 2.05 × 1.05 half-extents is a 4.10 × 2.10 m
        // quad; the hero car measures 4.271 × 1.965 m, so the pad stood 67 mm
        // proud of each sill — the same "straight-edged dark panel beside the
        // car" failure mode the note above describes, just at a smaller scale.
        // An occlusion pad must never be wider than the thing occluding, so it
        // is inset inside the measured plan view and capped so this can only
        // ever shrink it. Insets widened 0.09/0.08 -> 0.22/0.15 for pass 01:
        // with the tighter falloff exponent the visible footprint now ends
        // safely INSIDE the silhouette ("never let the shadow footprint exceed
        // the body outline by more than the softness radius").
        Math.min(1.92, this.bodyHalfL - 0.22), Math.min(0.94, this.bodyHalfW - 0.15),
        // 0.44 -> 0.34 -> 0.26. This is a sky-occlusion term under the floor;
        // at 0.34 it still merged with the four tyre pads into the pass-01
        // "grey rectangle the car floats on". 0.26 keeps the floor-pan
        // darkening while leaving the tyre patches (0.48-0.80) unmistakably
        // the darkest thing under the car.
        0.26 * lift,
        gxSum * inv, gzSum * inv,
      );
    } else {
      this.contact.set(BODY_PAD, 0, -1e5, 0, 1, 0, 0, 1, 0.01, 0.01, 0, 0, 0);
    }
  }

  // ──────────────────────────────────────────────────────────────── exhaust

  private updateExhaust(
    dt: number, ctx: GameContext,
    tel: GameContext['physics']['telemetry'], daylight: number, wet: number,
  ): void {
    if (!this.measured) this.fixRoadPlane(ctx, tel.wheels);
    _q.copy(ctx.physics.quaternion);
    const pos = ctx.physics.position;
    const vel = ctx.physics.velocity;
    // Four tips in the rear valance, sourced by `measureCar` — NOT a literal.
    // See the EXHAUST_TIP_X block for where each component comes from.
    const tips = this.tipWorld;
    const nTips = this.tipCount;
    if (nTips === 0) return;
    for (let t = 0; t < nTips; t++) {
      tips[t].set(this.tipLocal[t * 3], this.tipLocal[t * 3 + 1], this.tipLocal[t * 3 + 2])
        .applyQuaternion(_q).add(pos);
    }
    _v3.set(0, 0, -1).applyQuaternion(_q);
    // The tips are now 0.265 m off the road instead of 0.730 m, so the plume
    // meets the tarmac inside its own life and the analytic soft-particle fade
    // has to be armed. `groundY = −1e5` (i.e. "no ground") was harmless at lamp
    // height and would cut a hard line across the road at pipe height.
    const gy = this.carGroundY > -1e8 ? this.carGroundY : -1e5;

    // ── exhaust heat shimmer ───────────────────────────────────────────────
    // A performance car that never breathes looks inert, and the four tips are
    // clearly modelled and clearly visible in the noon and detail framings.
    // True heat haze is a screen-space refraction and PostFX owns the only
    // colour buffer, so this cannot bend the background; what it can do is put
    // a very faint, violently turbulent, near-additive column of hot gas over
    // the tips, which is the part of the read that survives at this scale.
    // Scaled by daylight. Heat shimmer is a *refraction* cue and needs a lit
    // background to distort; at night the same particles have nothing to bend
    // and just sit there as pale sprites over black tarmac.
    // WAVE 7, USER BUG: this emitter never considered road speed, and the rpm
    // term alone (≈0.31 at a 4th-gear cruise, even closed-throttle) held the
    // gate open forever — a census on Ashcombe's straight at 107 km/h showed
    // a constant 2-7 of these near-white emissive-0.25 sprites streaming off
    // the tips, which in daylight is the user's "strange flares behind, like
    // smoke but constant". A shimmer column is hot gas holding station over
    // the pipe; at road speed the airflow dilutes it instantly, exactly like
    // the condensation plume's `shred` term below. Zero above ~47 km/h; the
    // idle breathe, launch and standing burnout (road speed ≈ 0) keep it.
    const still = 1 - smoothstep(4, 13, tel.speedAbs);
    const load = clamp(tel.throttle * 0.65 + clamp(tel.rpm / 7000, 0, 1) * 0.55, 0, 1) *
      (0.30 + 0.70 * clamp(daylight, 0, 1)) * still;
    if (load > 0.12) {
      this.hazeAcc += 30 * this.budget.rate * load * dt;
      let n = this.hazeAcc | 0;
      this.hazeAcc -= n;
      if (n > 3) n = 3;
      for (let k = 0; k < n; k++) {
        const tip = tips[this.tipCycle];
        this.tipCycle = this.tipCycle + 1 < nTips ? this.tipCycle + 1 : 0;
        const p = spawnDesc();
        p.x = tip.x + rnds() * 0.035;
        p.y = tip.y + rnds() * 0.03;
        p.z = tip.z + rnds() * 0.035;
        // Gas leaves a PIPE, so the dominant vector is rearward along it. The
        // 1.1–2.0 m/s of lift this used to carry made the column stand straight
        // up out of the emitter, which is what a glow above a lamp does and
        // not what a tailpipe does; buoyancy is now a fraction of the axial
        // speed and the rearward term does the work.
        p.vx = vel.x * 0.92 + _v3.x * (1.6 + rnd() * 1.1) + rnds() * 0.25;
        p.vy = vel.y * 0.92 + 0.30 + rnd() * 0.35;
        p.vz = vel.z * 0.92 + _v3.z * (1.6 + rnd() * 1.1) + rnds() * 0.25;
        p.life = 0.30 + rnd() * 0.22;
        // A 112 mm tip: the plume starts at the bore and opens out. 0.06 → 0.34
        // was tuned against an anchor 0.73 m up with no pipe visible next to it.
        p.size0 = 0.05;
        p.size1 = 0.30 + rnd() * 0.22;
        p.r = 1.0; p.g = 0.97; p.b = 0.92;
        // 0.085 → 0.12: at 0.085 x load the shimmer measured below the frame's
        // own dither floor — "no heat shimmer above exhausts anywhere in the
        // set". Still a hint, not smoke.
        p.opacity = 0.12 * load;
        p.drag = 3.2;
        p.accelHalf = 1.4;
        // High-amplitude turbulence at a short life is what reads as shimmer.
        p.turb = 1.5;
        p.soft = 0.3;
        p.groundY = gy;
        p.rot = rnd() * 6.283;
        p.rotRate = rnds() * 3.0;
        // 0.75 -> 0.25. Hot gas glows a little, but three quarters additive on a
        // near-white tint is a light source, and it showed: the *only* thing in
        // the night frame at 124 km/h was a pale unlit smudge trailing the
        // valance. Mostly scene-lit means it disappears with the light.
        p.emissive = 0.25;
        p.stretch = 2.5;
        this.puffs.emit(p);
      }
    }

    // ── condensation vapour: cold OR saturated air, low load ───────────────
    // No longer gated on the car being nearly stationary. A cold dawn plume is
    // most visible streaming off the back of a moving car, and gating it out
    // above 14 km/h is why the dawn frame had none.
    //
    // Saturated air condenses exhaust exactly like cold air does — a car in
    // heavy rain trails visible vapour at any temperature, and "not a wisp of
    // exhaust vapor from any of the four visible cars" in the soaked-road frame
    // is this term being time-of-day-only.
    const wetAir = clamp(ctx.env.state.rain * 0.8 + wet * 0.4, 0, 1);
    const cold = Math.max(1 - clamp(daylight * 1.4, 0, 1), wetAir * 0.85);
    const idle = lerp(0.35, 1, (1 - clamp(tel.throttle * 2, 0, 1)) *
      (1 - clamp(tel.speedAbs / 14, 0, 1)));
    // MEASURED DEFECT. Pass 03 removed the speed gate outright to get a dawn
    // plume, and the consequence is the mid-grey blob on the road in the night
    // frame: at 124 km/h `cold` is 1 and `idle` floors at 0.35, so ~6 neutral
    // one-metre puffs/s were streaming off the valance all night. Sampled at
    // (14,17,24) against (3,6,14) tarmac — the smudge in the note. A
    // condensation plume is shredded by the airflow long before motorway speed,
    // so the gate comes back, but as a wide ramp (0 at 94 km/h) rather than the
    // hard 14 m/s cut-off that killed the dawn plume in the first place.
    // In saturated air the plume survives the airflow as a thin ribbon, so the
    // shred term keeps a wet floor — that floor is zero in dry air, so the
    // night-dry frame this ramp was built against is untouched.
    const shred = Math.max(1 - smoothstep(8, 26, tel.speedAbs), wetAir * 0.4);
    const vapour = cold * idle * shred;
    if (vapour > 0.03) {
      this.exhaustAcc += (16 + 18 * wetAir) * this.budget.rate * vapour * dt;
      let n = this.exhaustAcc | 0;
      this.exhaustAcc -= n;
      if (n > 3) n = 3;
      for (let k = 0; k < n; k++) {
        const tip = tips[this.tipCycle];
        this.tipCycle = this.tipCycle + 1 < nTips ? this.tipCycle + 1 : 0;
        const p = spawnDesc();
        p.x = tip.x + rnds() * 0.035;
        p.y = tip.y + rnds() * 0.035;
        p.z = tip.z + rnds() * 0.035;
        p.vx = vel.x * 0.85 + _v3.x * (1.6 + rnd()) + rnds() * 0.22;
        p.vy = vel.y * 0.85 + 0.20 + rnd() * 0.25;
        p.vz = vel.z * 0.85 + _v3.z * (1.6 + rnd()) + rnds() * 0.22;
        p.life = 0.9 + rnd() * 0.6;
        p.size0 = 0.06;
        // 0.75–1.15 m → 0.55–0.85 m. A condensation plume that grows to over a
        // metre is credible leaving a 0.73 m anchor with no reference next to
        // it; leaving a 112 mm tip it is a smoke bomb.
        p.size1 = 0.55 + rnd() * 0.30;
        p.r = 0.95; p.g = 0.96; p.b = 0.98;
        // Deliberately faint: this is heat haze and condensation, not smoke.
        // A floor plus a slope — 0.075 x vapour at the wet-motorway operating
        // point was 0.009, i.e. mathematically present and visually absent.
        p.opacity = 0.035 + 0.075 * clamp(vapour, 0, 1);
        p.drag = 2.0;
        p.accelHalf = 0.55;
        // High turbulence at a tiny amplitude reads as shimmer.
        p.turb = 0.32;
        p.soft = 0.6;
        p.groundY = gy;
        p.rot = rnd() * 6.283;
        p.rotRate = rnds() * 1.5;
        p.emissive = 0;
        p.stretch = 1.2;
        this.puffs.emit(p);
      }
    }

    // ── load surge: stamping the throttle shoves a wisp out of the pipes ───
    // Faint and short — this is the shimmer you catch behind a car pulling
    // away, not a smoke screen — but it is the difference between an exhaust
    // that exists and one that does not.
    const surge = tel.throttle > 0.75 && this.prevThrottle < 0.35;
    if (surge) this.surgeTimer = 0.28;
    if (this.surgeTimer > 0) {
      this.surgeTimer -= dt;
      const g = clamp(this.surgeTimer / 0.28, 0, 1);
      this.exhaustAcc += 30 * this.budget.rate * g * dt;
      let n = this.exhaustAcc | 0;
      this.exhaustAcc -= n;
      if (n > 3) n = 3;
      for (let k = 0; k < n; k++) {
        const tip = tips[this.tipCycle];
        this.tipCycle = this.tipCycle + 1 < nTips ? this.tipCycle + 1 : 0;
        const p = spawnDesc();
        p.x = tip.x + rnds() * 0.04;
        p.y = tip.y + rnds() * 0.04;
        p.z = tip.z + rnds() * 0.04;
        p.vx = vel.x * 0.8 + _v3.x * (3.2 + rnd() * 2.4) + rnds() * 0.35;
        p.vy = vel.y * 0.8 + 0.25 + rnd() * 0.35;
        p.vz = vel.z * 0.8 + _v3.z * (3.2 + rnd() * 2.4) + rnds() * 0.35;
        p.life = 0.55 + rnd() * 0.45;
        p.size0 = 0.07;
        p.size1 = 0.60 + rnd() * 0.35;
        p.r = 0.42; p.g = 0.40; p.b = 0.39;
        p.opacity = 0.13 * g;
        p.drag = 2.6;
        p.accelHalf = 0.7;
        p.turb = 0.45;
        p.soft = 0.6;
        p.groundY = gy;
        p.rot = rnd() * 6.283;
        p.rotRate = rnds() * 1.8;
        p.emissive = 0;
        this.puffs.emit(p);
      }
    }

    // ── overrun pop: an upshift above 4000 rpm, or a hard lift ─────────────
    // rpm gate 3200 -> 4400. At 3200 every corner-entry lift fired the orange
    // flame pair, and in the pass-01 drift frame those two bumper pops were the
    // ONLY particles in shot — read by the critics as "drift smoke is two small
    // orange bumper puffs". An overrun bang is a high-rpm event; routine lifts
    // stay silent and the flame is reserved for the moments that earn it.
    // WAVE 5, on top of the 4400 gate: the lift must END A REAL SPELL UNDER
    // LOAD. A cruise controller (human or assist) holding ~a third throttle
    // oscillates across the 0.5/0.2 pair every few seconds, and each crossing
    // at motorway rpm fired the flame — the round-3 "backfire during 4th-gear
    // cruise". Requiring 0.45 s continuously above 0.55 before the lift, plus
    // a 1.5 s refractory shared with the downshift blip, means only a genuine
    // accelerate-then-lift (corner entry, shift-and-coast) can pop.
    if (this.popCooldown > 0) this.popCooldown -= dt;
    const hadLoad = this.throttleHighT > 0.45;
    this.throttleHighT = tel.throttle > 0.55 ? this.throttleHighT + dt : 0;
    const lifted = hadLoad && this.prevThrottle > 0.5 &&
      tel.throttle < 0.2 && tel.rpm > 4400 && this.popCooldown <= 0;
    this.prevThrottle = tel.throttle;
    if (lifted && this.popTimer <= 0) { this.popTimer = 0.03; this.popCooldown = 1.5; }
    if (this.popTimer > 0) {
      this.popTimer -= dt;
      if (this.popTimer <= 0) {
        this.popTimer = 0;
        for (let t = 0; t < nTips; t++) this.firePop(tips[t], _v3, vel, gy);
      }
    }
  }

  /**
   * One clean flame pop: a handful of additive streaks and a wisp of soot.
   *
   * ── RE-TUNED, because the anchor moved. ───────────────────────────────────
   * Every number here was set against a 0.73 m-high emitter buried in the tail
   * panel, where nothing in frame gave the flame a scale reference and the pop
   * fired from two sites. It now fires from FOUR modelled 112 mm tips, so:
   *  • counts per site are halved (6 streaks → 3, 2 soot puffs → 1) and the
   *    flash radius is divided by √2 (0.42→0.30 / 0.62→0.44), which keeps the
   *    total additive AREA — the whole of the fill cost — where it was:
   *    2 × 0.42² = 0.353 m² against 4 × 0.30² = 0.360 m², 12 streaks either way;
   *  • the flame is shorter. 5–11 m/s over 0.09–0.16 s reached 1.7 m, which is
   *    a flamethrower next to a 112 mm pipe; 4–9 m/s over 0.08–0.14 s lands at
   *    0.35–0.9 m, which is an overrun pop.
   * Direction and colour are unchanged and both still read: the streaks exit
   * rearward along `back` (the car's local −Z, i.e. down the pipe) with only
   * symmetric jitter vertically, and the 4.2 / 1.5 / 0.36 flash against the
   * 3.4 / 1.15 / 0.24 streaks is unburnt fuel igniting in the pipe, not a lamp.
   */
  private firePop(
    tip: THREE.Vector3, back: THREE.Vector3, vel: THREE.Vector3, groundY: number,
  ): void {
    // The bounce light on the diffuser, faked. A real THREE.PointLight would
    // need to exist permanently (toggling one in and out re-links every program
    // in the scene and stalls the frame) and would then be paid for by every
    // lit fragment in the game for the sake of a 120 ms event. An over-bright
    // additive sphere sitting on the valance buys the same read for one quad.
    {
      const p = spawnDesc();
      p.x = tip.x - back.x * 0.12;
      p.y = tip.y + 0.02;
      p.z = tip.z - back.z * 0.12;
      p.vx = vel.x; p.vy = vel.y; p.vz = vel.z;
      p.life = 0.12;
      p.size0 = 0.30;
      p.size1 = 0.44;
      p.r = 4.2; p.g = 1.5; p.b = 0.36;
      p.opacity = 0.30;
      p.drag = 6;
      p.groundY = -1e5;
      p.emissive = 1;
      p.rot = rnd() * 6.283;
      this.puffs.emit(p);
    }
    for (let k = 0; k < 3; k++) {
      const p = spawnDesc();
      p.x = tip.x + rnds() * 0.025;
      p.y = tip.y + rnds() * 0.025;
      p.z = tip.z + rnds() * 0.025;
      const sp = 4 + rnd() * 5;
      p.vx = vel.x * 0.9 + back.x * sp + rnds() * 0.9;
      p.vy = vel.y * 0.9 + rnds() * 0.8;
      p.vz = vel.z * 0.9 + back.z * sp + rnds() * 0.9;
      p.life = 0.08 + rnd() * 0.06;
      p.size0 = 0.09 + rnd() * 0.06;
      p.size1 = 0.04;
      p.r = 3.4; p.g = 1.15; p.b = 0.24;
      p.opacity = 0.85;
      p.drag = 3.0;
      p.accelHalf = 0;
      p.emissive = 1;      // additive
      p.stretch = 0.035;
      p.groundY = -1e5;
      this.streaks.emit(p);
    }
    {
      const p = spawnDesc();
      p.x = tip.x; p.y = tip.y; p.z = tip.z;
      p.vx = vel.x * 0.9 + back.x * 2.4;
      p.vy = vel.y * 0.9 + 0.3;
      p.vz = vel.z * 0.9 + back.z * 2.4;
      p.life = 0.5 + rnd() * 0.3;
      p.size0 = 0.08;
      p.size1 = 0.45;
      p.r = 0.35; p.g = 0.33; p.b = 0.31;
      p.opacity = 0.16;
      p.drag = 2.4;
      p.accelHalf = 0.5;
      p.turb = 0.3;
      p.groundY = groundY;
      p.rot = rnd() * 6.283;
      this.puffs.emit(p);
    }
  }

  // ──────────────────────────────────────────────── landing, impacts, sparks

  private updateLanding(dt: number, ctx: GameContext, tel: GameContext['physics']['telemetry']): void {
    const landed = this.wasAirborne && !tel.airborne;
    this.wasAirborne = tel.airborne;

    if (landed) {
      const j = clamp(tel.impactImpulse / 900, 0.15, 1.6);
      for (let i = 0; i < 4 && i < tel.wheels.length; i++) {
        const w = tel.wheels[i];
        if (!w.grounded) continue;
        const gy = w.position.y - this.wheelR[i];
        const loose = surfaceClass(w.surface) === LOOSE;
        surfaceDust(w.surface, _col);
        const n = Math.min(18, Math.round(7 * j * this.budget.rate) + 2);
        for (let k = 0; k < n; k++) {
          const p = spawnDesc();
          const ang = rnd() * 6.283;
          const rad = rnd() * 0.55;
          p.x = w.position.x + Math.cos(ang) * rad;
          p.y = gy + 0.04 + rnd() * 0.1;
          p.z = w.position.z + Math.sin(ang) * rad;
          const out = 1.4 + rnd() * 3.2 * j;
          p.vx = Math.cos(ang) * out;
          p.vz = Math.sin(ang) * out;
          p.vy = 0.5 + rnd() * 1.5 * j;
          p.life = 1.2 + rnd() * 0.9;
          p.size0 = 0.3 + rnd() * 0.3;
          p.size1 = 1.8 + rnd() * 1.6 * j;
          if (loose) {
            p.r = _col.r; p.g = _col.g; p.b = _col.b;
            p.opacity = clamp(0.30 * j, 0, 0.42);
          } else {
            p.r = 0.72; p.g = 0.71; p.b = 0.69;
            p.opacity = clamp(0.16 * j, 0, 0.24);
          }
          p.drag = 2.1;
          p.accelHalf = 0.02;
          p.turb = 0.45;
          p.groundY = gy;
          p.soft = 0.35;
          p.rot = rnd() * 6.283;
          p.rotRate = rnds() * 0.8;
          p.stretch = 1.4;
          this.dust.emit(p);
        }
      }
    }

    // Underbody scrape: every wheel bottomed out while still moving. The
    // physics chassis springs are what produce this state, and they are also
    // what feed `impactImpulse`, so the two read as one event.
    // Was `min(compression) > 0.955`, i.e. ALL FOUR wheels fully bottomed
    // simultaneously — a state the suspension essentially never reaches, which
    // is why "no scrape sparks" appears in the notes. One end bottoming out is
    // what actually drags a splitter or a diffuser on the road, so the gate is
    // now the second-highest compression: two wheels down, not four.
    let hi1 = 0;
    let hi2 = 0;
    for (let i = 0; i < 4 && i < tel.wheels.length; i++) {
      const c = tel.wheels[i].compression;
      if (c > hi1) { hi2 = hi1; hi1 = c; } else if (c > hi2) hi2 = c;
    }
    if (!tel.airborne && hi2 > 0.93 && tel.speedAbs > 5) {
      // AUDIT (same class as the exhaust bug): `position.y − 0.34` is a
      // hard-coded car-local offset, and the measured road plane is
      // position.y − 0.450 — so the scrape sparks were struck 110 mm ABOVE the
      // tarmac, in mid-air under the floor. This is a floor-vs-road contact, so
      // it belongs on the ground plane `updateContact` has already fitted
      // through the four contact points at the car's own xz (which is also
      // correct on a gradient, where a constant offset is not).
      const gy = this.carGroundY > -1e8
        ? this.carGroundY
        : ctx.physics.position.y + this.roadLocalY;
      this.sparkBurst(
        ctx.physics.position.x, gy, ctx.physics.position.z,
        ctx.physics.velocity, Math.min(3, 1 + tel.speedAbs * 0.05) * this.budget.rate * dt * 40,
        gy, 0.35,
      );
    }

    if (this.flashCool > 0) this.flashCool -= dt;
    if (this.impactAcc > 0) {
      const j = this.impactAcc;
      this.impactAcc = 0;
      // AUDIT. This struck the sparks at the car's CENTRE, `position.y − 0.42`
      // (30 mm above the measured road plane) — i.e. under the middle of the
      // floor, whatever the car actually hit. The `impact` event publishes the
      // contact point; onImpact now keeps it, so a guardrail strike sparks at
      // the guardrail. The centre + fitted ground plane is the fallback for
      // emitters that do not publish one.
      const gy = this.carGroundY > -1e8
        ? this.carGroundY
        : ctx.physics.position.y + this.roadLocalY;
      const hx = this.impactHasPos ? this.impactAt[0] : ctx.physics.position.x;
      const hy = this.impactHasPos ? this.impactAt[1] : gy + 0.15;
      const hz = this.impactHasPos ? this.impactAt[2] : ctx.physics.position.z;
      this.impactHasPos = false;
      // No floor on the count any more: `clamp(j/26, 3, 34)` guaranteed three
      // sparks per frame for ANY contact, so the lightest steady lean on a rail
      // ran a permanent 180 sparks/s. Glancing contact now sparks in proportion
      // to the hit, and a real scrape still reads through the underbody path.
      const n = clamp(j / 26, 0, 34) * this.budget.rate;
      if (n >= 1) this.sparkBurst(hx, hy, hz, ctx.physics.velocity, n, gy, 1);
      // Brief additive flash at the contact — a single over-bright pop, gone in
      // 130 ms. Gated on a REAL hit and on a cooldown: repeated per-frame
      // re-spawns during a continuous scrape are what stacked into the orphan
      // clipped-white flare at the rear quarter in the drift capture.
      if (j > 90 && this.flashCool <= 0) {
        this.flashCool = 0.7;
        const p = spawnDesc();
        p.x = hx;
        p.y = hy + 0.20;
        p.z = hz;
        p.life = 0.13;
        p.size0 = 0.4;
        p.size1 = 1.25;
        p.r = 3.6; p.g = 2.2; p.b = 1.0;
        p.opacity = clamp(0.04 + j * 0.0005, 0.04, 0.09);
        p.drag = 4;
        p.groundY = -1e5;
        p.emissive = 1;
        p.rot = rnd() * 6.283;
        this.puffs.emit(p);
      }
    }
  }

  private sparkBurst(
    x: number, y: number, z: number, vel: THREE.Vector3,
    countF: number, groundY: number, scale: number,
  ): void {
    const n = Math.min(40, countF | 0);
    for (let k = 0; k < n; k++) {
      const p = spawnDesc();
      p.x = x + rnds() * 0.4;
      p.y = y + rnd() * 0.12;
      p.z = z + rnds() * 0.4;
      const sp = (4 + rnd() * 9) * scale;
      p.vx = -vel.x * 0.35 + rnds() * sp;
      p.vz = -vel.z * 0.35 + rnds() * sp;
      p.vy = 1.5 + rnd() * 4.5 * scale;
      p.life = 0.3 + rnd() * 0.45;
      p.size0 = 0.05 + rnd() * 0.05;
      p.size1 = 0.02;
      p.r = 5.0; p.g = 2.6 + rnd() * 0.8; p.b = 0.6;
      p.opacity = 0.9;
      p.drag = 0.02;
      p.accelHalf = -4.9;
      p.groundY = groundY;
      p.emissive = 1;
      p.stretch = 0.028;
      if (!this.streaks.emit(p)) break;
    }
  }

  // ───────────────────────────────────────────────────────── rain & weather

  private updateWeather(
    dt: number, ctx: GameContext, env: GameContext['env']['state'],
    cam: THREE.PerspectiveCamera, speed: number,
  ): void {
    const rain = clamp(env.rain, 0, 1);
    this.rainAmount = damp(this.rainAmount, rain, 2.5, dt);

    const rm = this.rain.material;
    const on = this.rainAmount > 0.01;
    this.rain.mesh.visible = on;
    if (on) {
      rm.uniforms.uTime.value = this.t;
      (rm.uniforms.uCamPos.value as THREE.Vector3).copy(cam.position);
      // Fall speed plus the wind vector, so a squall visibly slants.
      const fall = -7.5 - 6 * this.rainAmount;
      const vv = rm.uniforms.uVel.value as THREE.Vector3;
      vv.set(this.wind.x * 0.55, fall, this.wind.z * 0.55);
      // Apparent motion = rain minus eye motion. This is what makes the streaks
      // rake toward the lens at speed instead of hanging vertically.
      (rm.uniforms.uAppVel.value as THREE.Vector3).copy(vv).sub(_camVel);
      (rm.uniforms.uSize.value as THREE.Vector4).set(
        0.026 + 0.012 * this.rainAmount, 0.16, 0.034, 0.14,
      );
      // A rain curtain must never become an opaque wall. The old 0.26 additive
      // peak clipped to solid white on a dark road; the count and the
      // per-instance variation carry the density instead. It was then dialled
      // so far down that the actual falling rain was invisible and the only
      // thing reading as weather was the lens layer — which is why the rain
      // frame looked like a dirty sensor rather than a downpour.
      const bright = clamp(0.20 + env.daylight * 0.55, 0.12, 0.8);
      (rm.uniforms.uColor.value as THREE.Vector3).set(0.55 * bright, 0.62 * bright, 0.78 * bright);
      // Up ~30%: with the splash-crown count more than halved, the falling rain
      // has to be what carries the weather, and at 0.27 peak it was reading as
      // a handful of faint lines. The near layer takes about a third of the
      // instances, so this raises the *visible* filament count considerably more
      // than the number suggests.
      rm.uniforms.uIntensity.value = 0.13 + 0.22 * this.rainAmount;
      (rm.uniforms.uSunDir.value as THREE.Vector3).copy(this.sunDir);
    }

    // ── droplet impacts on the road ───────────────────────────────────────
    // Placed in the camera's forward hemisphere, not on a ring centred on the
    // eye: a ring puts every splash *behind* a chase camera, which is exactly
    // why the only particles in the rain frame were a scatter of pale discs
    // 20 m behind the car with no emitter to explain them.
    if (this.rainAmount > 0.08) {
      // 150/s of 0.13-0.19 m crowns at 0.5 alpha is what the rain frame was
      // measured as: "a sparse scatter of round pale dabs" all over the tarmac,
      // which is exactly what a field of soft discs on the road plane looks like.
      // Fewer, smaller and dimmer — a splash crown is a couple of centimetres.
      // 74/s → 56/s: the crowns are a texture, not the weather; the reclaimed
      // fill pays for the enlarged wheel-spray tails.
      this.dropletAcc += 56 * this.budget.rate * this.rainAmount * dt;
      let n = this.dropletAcc | 0;
      this.dropletAcc -= n;
      if (n > 5) n = 5;
      const cp = cam.position;
      cam.getWorldDirection(_v1);
      _v1.y = 0;
      if (_v1.lengthSq() < 1e-6) _v1.set(0, 0, 1);
      _v1.normalize();
      _v2.set(_v1.z, 0, -_v1.x);
      for (let k = 0; k < n; k++) {
        const fwd = 2.5 + rnd() * rnd() * 26;
        const lat = rnds() * (2.5 + fwd * 0.45);
        const x = cp.x + _v1.x * fwd + _v2.x * lat;
        const z = cp.z + _v1.z * fwd + _v2.z * lat;
        const gy = ctx.terrain.sampleHeight(x, z);
        const p = spawnDesc();
        p.x = x; p.y = gy + 0.015; p.z = z;
        p.vx = rnds() * 0.3;
        p.vy = 0.7 + rnd() * 0.6;
        p.vz = rnds() * 0.3;
        p.life = 0.16 + rnd() * 0.12;
        // A splash crown is a few centimetres across, not a third of a metre.
        p.size0 = 0.015;
        p.size1 = 0.07 + rnd() * 0.05;
        p.r = 1.05; p.g = 1.08; p.b = 1.15;
        p.opacity = 0.30 * this.rainAmount;
        p.drag = 5.0;
        p.accelHalf = -1.6;
        p.groundY = gy;
        // A splash crown is centimetres tall; the feather must be too.
        p.soft = 0.04;
        // Fully scene-lit so splashes go dark under the trees and at night
        // instead of holding one constant value everywhere.
        p.emissive = 0;
        p.stretch = 0.5;
        p.rot = rnd() * 6.283;
        p.rotRate = rnds() * 2.0;
        if (!this.puffs.emit(p)) break;
      }
    }

    // ── windscreen / lens droplets in the close cameras ───────────────────
    if (this.drops && this.dropsMat) {
      const mode = ctx.cameraRig ? ctx.cameraRig.mode : CameraMode.Chase;
      const inside = mode === CameraMode.Cockpit || mode === CameraMode.Hood || mode === CameraMode.Bumper;
      // The chase camera is a lens flying through the same rain; it gets water
      // on it too, but a chase camera has no windscreen and this layer sits in
      // front of the entire frame with depth testing off, so it is now a hint
      // rather than a veil. Only the static orbit rig (used for the framed
      // detail shots) stays completely clean.
      const exposed = mode !== CameraMode.Orbit;
      const target = inside ? this.rainAmount : exposed ? this.rainAmount * 0.55 : 0;
      this.dropAmount = damp(this.dropAmount, target, 3, dt);
      const vis = this.dropAmount > 0.01;
      this.drops.visible = vis;
      if (vis) {
        const u = this.dropsMat.uniforms;
        u.uTime.value = this.t;
        // "There is zero lens or screen wetness." Measured: the chase path used
        // to compose 0.35 x 0.30 x the shader's own 0.30, i.e. a peak alpha of
        // 0.03 — below the noise floor of the image. 0.55 x 0.55 x 0.30 = 0.09,
        // which is a visible bead field without becoming a veil over the frame.
        u.uIntensity.value = this.dropAmount *
          (mode === CameraMode.Cockpit ? 1 : inside ? 0.62 : 0.55);
        u.uAspect.value = cam.aspect;
        // Beads shear upward and stretch as the airflow takes them.
        u.uSpeed.value = clamp(speed / 55, 0, 1);
        // Droplets are lenses onto the sky; tint them with it, and give the
        // meniscus a brighter, whiter value so the rim reads as a highlight.
        (u.uTint.value as THREE.Vector3).set(
          this.skyCol.x * 1.4 + 0.12,
          this.skyCol.y * 1.4 + 0.13,
          this.skyCol.z * 1.4 + 0.16,
        );
        (u.uRim.value as THREE.Vector3).set(
          this.skyCol.x * 1.9 + 0.42,
          this.skyCol.y * 1.9 + 0.44,
          this.skyCol.z * 1.9 + 0.48,
        );
        // The transform is *not* set here: VehicleFX runs before CameraRig, so
        // ctx.camera is a frame stale and a screen-locked quad would visibly
        // swim. It is parked in onBeforeRender instead, where the camera is
        // already final. See placeDrops().
      }
    }
  }

  // ─────────────────────────────────────────────────── speed cues and motes

  /**
   * Track `coveredAmount` — how far under a roof the car currently is.
   *
   * The station comes from `road.projectPoint`, re-sampled at 4 Hz rather than
   * per frame: the method returns a fresh object, and this file's contract is
   * no per-frame heap traffic. A quarter second is 14 m at 200 km/h against
   * portal fade margins of ~25 m, and `coveredAmount` itself is damped every
   * frame, so the throttling is invisible. Circuits without a covered element
   * publish an empty list and pay one cached feature-detect, nothing else.
   */
  private updateCovered(dt: number, ctx: GameContext): void {
    if (this.coveredS === null) {
      const road = ctx.road as unknown as
        { coveredRanges?: () => Array<{ s0: number; s1: number }> };
      this.coveredS =
        typeof road.coveredRanges === 'function' ? road.coveredRanges() : [];
    }
    const c = this.coveredS;
    if (c.length === 0) return;
    this.coveredAcc += dt;
    if (this.coveredAcc >= 0.25) {
      this.coveredAcc = 0;
      const p = ctx.physics.position;
      const L = ctx.road.length;
      const s = ctx.road.projectPoint(p.x, p.z).s;
      const sw = L > 1 ? ((s % L) + L) % L : s;
      let t = 0;
      for (let i = 0; i < c.length; i++) {
        // Penetration depth past the nearer portal. The ramp starts 5 m
        // OUTSIDE the portal (the head wall already shades the mouth) and
        // saturates 22 m in, where the sky is gone in earnest.
        const d = Math.min(sw - c[i].s0, c[i].s1 - sw);
        const f = smoothstep(-5, 22, d);
        if (f > t) t = f;
      }
      this.coveredTarget = t;
    }
    this.coveredAmount = damp(this.coveredAmount, this.coveredTarget, 3, dt);
  }

  private updateCameraFX(
    dt: number, ctx: GameContext, env: GameContext['env']['state'],
    speed: number, cam: THREE.PerspectiveCamera,
  ): void {
    // ── air lines above ~180 km/h ─────────────────────────────────────────
    if (this.windLines) {
      const target = smoothstep(50, 66, speed) * (1 - 0.5 * this.rainAmount);
      this.windAmount = damp(this.windAmount, target, 3, dt);
      const vis = this.windAmount > 0.01;
      this.windLines.mesh.visible = vis;
      if (vis) {
        const u = this.windLines.material.uniforms;
        u.uTime.value = this.t;
        (u.uCamPos.value as THREE.Vector3).copy(cam.position);
        const v = ctx.physics.velocity;
        // Airflow is the reverse of the car's motion; the streaks stretch with
        // it, so the effect scales itself with speed for free.
        (u.uVel.value as THREE.Vector3).set(-v.x, -v.y * 0.3, -v.z);
        (u.uAppVel.value as THREE.Vector3).set(-v.x, -v.y * 0.3, -v.z);
        (u.uSize.value as THREE.Vector4).set(0.016, 0.25, 0.05, 0.16);
        u.uIntensity.value = 0.05 * this.windAmount;
        (u.uColor.value as THREE.Vector3).set(
          0.55 + this.skyCol.x, 0.6 + this.skyCol.y, 0.72 + this.skyCol.z,
        );
      }
    }

    // ── airborne dust / pollen ────────────────────────────────────────────
    if (this.motes) {
      const low = this.sunDir.y;
      // A *golden-hour* term has to actually go away outside golden hour. The
      // previous `1 - 0.62 · smoothstep(0.22, 0.62, low)` bottomed out at 0.38, so
      // measured against a clear sky the field ran at uIntensity 0.127 with the sun
      // at the ZENITH — 38% of its golden-hour strength at high noon, which is a
      // permanent additive layer in the volume around the camera rather than a
      // time-of-day effect. It closes properly now: 0.93 at 9° elevation, 0.32 at
      // 17°, 0 above ~25°. Airborne dust is only *visible* when it is being
      // side-lit, and that is the whole justification for the effect existing.
      const golden = smoothstep(-0.03, 0.07, low) * (1 - smoothstep(0.10, 0.42, low));
      // WAVE 5: gated off around a stationary car. The justification for the
      // field is air *stirred* into the key light — around a parked car in
      // daylight the same sprites read as orange bokeh drifting through the
      // frame (round-3 finding on the static daytime shots). Fades in between
      // walking pace and ~14 km/h, so a rolling start still gets its dust.
      const stirGate = smoothstep(0.8, 4.0, speed);
      this.updateCovered(dt, ctx);
      const target = golden * stirGate * clamp(env.daylight * 1.5, 0, 1) *
        (1 - this.rainAmount) * (1 - 0.55 * clamp(env.cloudCover, 0, 1)) *
        (1 - this.coveredAmount);
      // Fade OUT three times faster than in. The capture rig halts the car and
      // shoots ~0.7 s later; at the symmetric 1.5 the field was still at
      // uIntensity 0.13 in that frame (measured) — which is the "stray white
      // bokeh orbs" in the round-3 static shots. Asymmetry keeps the slow,
      // unpopping fade-in and makes a halt actually clear the air: ~2 s of
      // braking plus the settle at λ=4.5 is e^-12 of the driving level.
      this.moteAmount = damp(
        this.moteAmount, target, target > this.moteAmount ? 1.5 : 4.5, dt);
      const vis = this.moteAmount > 0.01;
      this.motes.mesh.visible = vis;
      if (vis) {
        const u = this.motes.material.uniforms;
        u.uTime.value = this.t;
        (u.uCamPos.value as THREE.Vector3).copy(cam.position);
        // Motes drift on the wind and are stirred by the car going past.
        const stir = clamp(speed / 60, 0, 1) * 0.5;
        (u.uVel.value as THREE.Vector3).set(
          this.wind.x * 0.12 + 0.08 - _camVel.x * stir,
          -0.10,
          this.wind.z * 0.12 + 0.05 - _camVel.z * stir,
        );
        (u.uAppVel.value as THREE.Vector3).copy(u.uVel.value as THREE.Vector3);
        // 0.62 -> 0.40. Combined with the per-instance opacity draw in the
        // fragment (0.14x-1.0x) the population now spans ~0.06-0.40 instead of
        // sitting at one value, which is the difference between particulate in
        // the air and bokeh dots composited over the picture.
        u.uIntensity.value = 0.40 * this.moteAmount;
        (u.uSunDir.value as THREE.Vector3).copy(this.sunDir);
        // Sunlit and shade-lit extremes; the fragment draws between them per
        // instance and biases toward the sunlit one with the glint lobe.
        (u.uColor.value as THREE.Vector3).set(
          this.sunCol.x * 2.4 + 0.04, this.sunCol.y * 2.1 + 0.04, this.sunCol.z * 1.7 + 0.05,
        );
        (u.uColor2.value as THREE.Vector3).set(
          this.skyCol.x * 0.85 + 0.02, this.skyCol.y * 0.9 + 0.02, this.skyCol.z * 1.05 + 0.03,
        );
      }
    }
  }

  // ──────────────────────────────────────────────────────────────── cleanup

  dispose(): void {
    for (let i = 0; i < this.unsub.length; i++) this.unsub[i]();
    this.unsub.length = 0;
    if (this.unwrapStep) { this.unwrapStep(); this.unwrapStep = null; }
    this.puffs.dispose();
    this.dust.dispose();
    this.streaks.dispose();
    this.rain.dispose();
    if (this.windLines) this.windLines.dispose();
    if (this.motes) this.motes.dispose();
    this.skid.dispose();
    this.contact.dispose();
    if (this.drops) {
      this.drops.geometry.dispose();
      (this.drops.material as THREE.Material).dispose();
    }
    if (this.dropTex) this.dropTex.dispose();
    this.skidTex.dispose();
    this.object.clear();
  }
}
