/**
 * Sky.ts — physically-based analytic sky, night sky and aerial perspective.
 *
 * Three things live here:
 *
 *  1. `Sky` — the sky itself. A single-scattering Rayleigh + Mie + ozone
 *     integral evaluated per pixel, plus a limb-darkened sun disc, a phase-lit
 *     moon, hash-based stars with a Milky Way band, airglow, and two layers of
 *     procedural cloud (cumulus with fake volume + self-shadowing, and cirrus).
 *
 *     It is drawn from one shader source in three configurations, selected by
 *     defines, because the scattering integral and the cloud march are far too
 *     expensive to run per full-resolution pixel (a render-cost ablation had
 *     this single triangle costing more than terrain, road, props, scatter,
 *     traffic and the whole post chain combined):
 *       SKY_HEAVY + SKY_OFFSCREEN  quarter-res offscreen pass; the real physics.
 *       (neither)                  full-screen triangle pinned to the far plane;
 *                                  reprojects the offscreen result and adds only
 *                                  the sharp terms (sun disc, stars, moon).
 *       SKY_HEAVY + SKY_DOME       inside-out box for cube-map capture (IBL).
 *
 *  2. `SkyModel` — the *same* physics ported to TypeScript. Used to derive the
 *     sun/sky/ground light colours, the exposure key value, and a 4x3
 *     direction LUT that the aerial-perspective shader interpolates. Having one
 *     model drive both the pixels and the lights is what keeps the scene
 *     integrated: distant terrain fades into exactly the sky colour behind it.
 *
 *  3. Aerial perspective — `patchAerialPerspective()` injects an atmospheric
 *     extinction + inscattering term into any lit material via onBeforeCompile.
 *     See the ownership block at the top of Environment.ts for the contract
 *     other subsystems code against.
 *
 * Units: the atmosphere integral works in kilometres and planet-centred space
 * (the camera sits at `(0, Rg + h, 0)`); everything else is metres/world space.
 * Radiances are in an arbitrary linear scale chosen so a clear noon zenith sky
 * lands near 0.25 pre-exposure, which tone-maps to a believable blue.
 */
import * as THREE from 'three';
import { lerp, smoothstep } from '../core/types';

// ─────────────────────────────────────────────────────────── shared uniforms

/**
 * ONE uniform record, shared *by reference* by the two sky materials and by
 * every material patched for aerial perspective. Writing `.value` once
 * therefore updates every program that uses it — no per-material bookkeeping
 * and no per-frame allocation.
 */
export const atmosphereUniforms: Record<string, THREE.IUniform> = {
  // ── celestial
  uSunDir: { value: new THREE.Vector3(0, 0.5, 1).normalize() },
  uMoonDir: { value: new THREE.Vector3(0, -0.5, -1).normalize() },
  /** Spectral irradiance at the top of the atmosphere (scaled, linear). */
  uSunIrradiance: { value: new THREE.Vector3(18, 18, 18) },
  /** Moonlight folded with phase + extinction; drives the night sky's blue. */
  uMoonIrradiance: { value: new THREE.Vector3(0, 0, 0) },
  /** Radiance of the solar disc itself. Deliberately clipping-bright. */
  uSunDiscRadiance: { value: new THREE.Vector3(0, 0, 0) },
  uMoonColor: { value: new THREE.Vector3(0, 0, 0) },
  uMoonGlow: { value: new THREE.Vector3(0, 0, 0) },
  /** Fraction of the lunar disc that is lit, 0..1 (used for star fade). */
  uMoonPhase: { value: 0 },

  // ── atmosphere tuning
  /** Aerosol multiplier: 1 = pristine, 3-6 = humid/hazy/rain. */
  uMieBoost: { value: 1.6 },
  /** Henyey-Greenstein asymmetry for the aerosol aureole. */
  uMieG: { value: 0.76 },
  /** Isotropic stand-in for multiple scattering (single scattering alone is too dark). */
  uMultiScatter: { value: 0.45 },
  /** Extra isotropic lift once the sun is below the horizon: light over the limb. */
  uTwilight: { value: new THREE.Vector3(0, 0, 0) },
  /** Camera altitude in kilometres. */
  uCamHeight: { value: 0.05 },
  uCamPos: { value: new THREE.Vector3() },
  /** Albedo of the (spherical) ground, seen below the horizon. */
  uGroundAlbedo: { value: new THREE.Vector3(0.1, 0.09, 0.075) },

  // ── night
  /** 0 = day, 1 = full night. Cross-fades stars / moon / airglow. */
  uNight: { value: 0 },
  uStarMat: { value: new THREE.Matrix3() },
  uStarBrightness: { value: 1 },
  uGalacticPole: { value: new THREE.Vector3(0.3, 0.62, -0.72).normalize() },
  uAirglow: { value: new THREE.Vector3(0.0016, 0.0032, 0.0026) },

  // ── clouds
  uTime: { value: 0 },
  uCloudCover: { value: 0.35 },
  uCloudBase: { value: 1400 },
  uCloudThickness: { value: 1900 },
  uCloudScale: { value: 0.00052 },
  uCloudDrift: { value: new THREE.Vector2() },
  uCloudShear: { value: new THREE.Vector2(0.35, 0.1) },
  uCloudDensity: { value: 0.0021 },
  uCloudExtinction: { value: 0.0055 },
  uCloudSunStep: { value: 210 },
  uCloudPowder: { value: 0.55 },
  uCloudMaxDist: { value: 90000 },
  uCloudSunColor: { value: new THREE.Vector3(1, 0.95, 0.88) },
  uCloudSkyColor: { value: new THREE.Vector3(0.2, 0.3, 0.5) },
  uCloudGroundColor: { value: new THREE.Vector3(0.08, 0.09, 0.09) },
  uCirrusY: { value: 7200 },
  uCirrusScale: { value: 0.00013 },
  uCirrusDrift: { value: new THREE.Vector2() },
  uCirrusAmount: { value: 0.4 },
  /**
   * 0..1 — softens the horizontal banding both cloud layers produce at grazing
   * elevations, where the review measured "hard horizontal cloud/haze bands
   * radiating across the sun disc" on the street venue's menu frame. At 1 the
   * cumulus horizon fade widens (the discrete shell planes are the bands — at
   * a 7-degree view elevation four shells cross the frame as four stripes)
   * and the cirrus layer trades its hard ridge threshold and sun-lobe blaze
   * for wider, dimmer streaks. Written once, at Environment construction
   * (street venues only); at the default 0 every expression it touches is an
   * exact IEEE identity, so the four incumbent skies do not move.
   */
  uSkySoftBands: { value: 0 },

  // ── aerial perspective (also read by patched scene materials)
  /**
   * 4 elevation bands x 3 azimuth bands of sky radiance, filled by SkyModel.
   * Elevation band sines: 0, 0.1045 (6deg), 0.3746 (22deg), 1.0.
   * Azimuth bands: 30deg off the sun, 90deg off, 180deg (anti-solar). The first
   * band deliberately misses the solar aureole — sampling it head-on puts a
   * 20x radiance spike into the fog colour. `uSunGlow` adds that back under
   * explicit control.
   */
  uSkyLUT: { value: new Float32Array(36) },
  /** Molecular extinction per metre (wavelength dependent → blue distance). */
  uSigmaR: { value: new THREE.Vector3(5.802e-6, 13.558e-6, 33.1e-6) },
  /** Aerosol + weather haze extinction per metre at the reference height. */
  uSigmaM: { value: 1.4e-4 },
  /** 1/scale-height of the haze layer, per metre. */
  uFogFalloff: { value: 1 / 900 },
  /** World Y where the haze density equals sigma. */
  uFogRefY: { value: 0 },
  /** Colour + strength of the glow added towards the sun in fogged pixels. */
  uSunGlow: { value: new THREE.Vector3(0, 0, 0) },
  /** Henyey-Greenstein asymmetry of the haze seen along the view ray. */
  uAerialG: { value: 0.74 },
  /** Global multiplier so weather can lift or kill aerial perspective. */
  uAerialStrength: { value: 1 },
  /**
   * Metres before aerial perspective starts. Ramps in over `near`..`3*near`.
   * Aerial perspective is a *distance* cue and there is nothing it can do to a
   * hero car 7 m from the lens except flatten it, so the near field is excluded
   * outright rather than left to a term that happens to be small.
   */
  uAerialNear: { value: 30 },
  /**
   * 0..1 blend of the Rayleigh in-scatter towards the molecular scattering
   * spectrum. This is the term that makes a 2 km ridge read violet-grey while
   * the 300 m tree line stays warm; at 0 both layers are the same sky colour and
   * the vista collapses into one flat wash.
   */
  uRayleighShift: { value: 0.8 },
  /**
   * Multiplier on the molecular extinction *for aerial perspective only* (the
   * sky integral keeps the physical coefficients). The playfield is ~2 km deep
   * and real Rayleigh scattering over 2 km is a 3% effect — the cool blue
   * distance in a real landscape photograph is tens of kilometres of air. At 1.0
   * the far ridge is therefore the same hue as the foreground, which is exactly
   * the "flat monochrome wash" every vista shot came back with.
   *
   * 6 -> 3.2. At 6 the blue channel's transmittance over 4 km was 0.46, so a far
   * ridge lost more than half its own colour and got sky in-scatter back in its
   * place: measured, the far hills came out BOTH brighter and bluer than the
   * near grass (B/R 1.82 against 0.85), which inverts the value ordering a
   * landscape is read by. 3.2 puts 4 km blue transmittance at 0.66 and the
   * ridge's total contrast retention at ~0.55 rather than ~0.38, while still
   * making 2 km behave like ~6 km of real air — enough for the near-warm /
   * far-cool layering this term exists for.
   */
  uRayleighGain: { value: 3.2 },
  /**
   * Radiance of the cloud deck's underside, and how much of the sky it covers.
   * The aerial in-scatter blends toward it, because under cloud that is what
   * the sky IS. See `aerialSky`. Zero mix = clear sky = identity.
   */
  uAerialDeck: { value: new THREE.Vector3(0, 0, 0) },
  uAerialDeckMix: { value: 0 },
  /**
   * Soft shoulder applied to the sky's own radiance (never to the sun disc, which
   * is added later at full resolution). Knee = where compression starts,
   * Range = how much headroom is left above it; the sky asymptotes to knee+range.
   */
  uSkyKnee: { value: 2.2 },
  uSkyKneeRange: { value: 4.0 },

  // ── screen-space sky only
  uInvViewProj: { value: new THREE.Matrix4() },
  /**
   * The heavy sky (scattering integral + cloud deck) is evaluated once per frame
   * into a quarter-resolution target; the full-res pass only reprojects it and
   * adds the high-frequency terms (sun disc, stars, moon). These four carry the
   * basis needed to reproject: the texture, its inverse size, the tangent of the
   * half-FOV it was rendered with (deliberately widened, see SKY_WIDEN) and the
   * view→world rotation of the camera at that moment.
   */
  uSkyTex: { value: null },
  uSkyTexel: { value: new THREE.Vector2(1 / 480, 1 / 270) },
  uSkyProj: { value: new THREE.Vector2(1, 1) },
  uSkyRot: { value: new THREE.Matrix3() },
};

// ───────────────────────────────────────────────────────────── GLSL: physics

/**
 * Rayleigh coefficients are Bruneton 2017's fit at 680/550/440 nm; ozone is the
 * Hulburt tent profile that produces the deep, slightly violet zenith you get
 * on a clear day (without it the zenith reads cyan and the model looks fake).
 */
const GLSL_ATMOSPHERE = /* glsl */ `
const float ATM_RG = 6360.0;              // ground radius, km
const float ATM_RA = 6420.0;              // top of atmosphere, km
const float ATM_HR = 8.0;                 // Rayleigh scale height, km
const float ATM_HM = 1.2;                 // Mie scale height, km
const vec3  ATM_BR = vec3(5.802e-3, 13.558e-3, 33.100e-3);   // per km
const vec3  ATM_BM = vec3(3.996e-3);
const vec3  ATM_BM_EXT = vec3(4.440e-3);  // scattering / 0.9 single-scattering albedo
const vec3  ATM_BO = vec3(0.650e-3, 1.881e-3, 0.085e-3);     // ozone absorption

vec3 atmDensity(float h) {
  return vec3(
    exp(-h / ATM_HR),
    exp(-h / ATM_HM),
    max(0.0, 1.0 - abs(h - 25.0) * (1.0 / 15.0))   // ozone tent, peak 25 km
  );
}

float atmHG(float mu, float g) {
  float g2 = g * g;
  float d = 1.0 + g2 - 2.0 * g * mu;
  return (1.0 - g2) / (4.0 * PI * max(d, 1e-4) * sqrt(max(d, 1e-4)));
}

float atmRayleighPhase(float mu) {
  return (3.0 / (16.0 * PI)) * (1.0 + mu * mu);
}

/** Far intersection with a centred sphere; < 0 when the ray misses. */
float atmSphereFar(vec3 o, vec3 d, float r) {
  float b = dot(o, d);
  float c = dot(o, o) - r * r;
  float disc = b * b - c;
  if (disc < 0.0) return -1.0;
  return -b + sqrt(disc);
}

/** Near intersection; < 0 when the ray misses or the sphere is behind. */
float atmSphereNear(vec3 o, vec3 d, float r) {
  float b = dot(o, d);
  float c = dot(o, o) - r * r;
  float disc = b * b - c;
  if (disc < 0.0) return -1.0;
  return -b - sqrt(disc);
}

vec3 atmExtinction(vec3 dn, float mieBoost) {
  return ATM_BR * dn.x + ATM_BM_EXT * mieBoost * dn.y + ATM_BO * dn.z;
}

/**
 * Transmittance from p to the top of the atmosphere along the sun vector.
 * Samples are spaced quadratically so grazing (sunset) rays, whose optical
 * depth is dominated by the first few hundred metres, stay well conditioned
 * with only 3-4 taps.
 */
vec3 atmSunTransmittance(vec3 p, vec3 sd) {
  float tc = -dot(p, sd);
  float dc = length(p + sd * max(tc, 0.0));
  // Soft planet shadow. The penumbra width comes from the sun's 0.53deg disc
  // over a ~250 km lever arm, i.e. a couple of km in dc — NOT tens of km. Make
  // it wider and sunlight leaks into the low atmosphere, which turns dusk and
  // night into a washed-out grey. Grazing attenuation is the optical depth's job.
  float vis = (tc > 0.0) ? smoothstep(ATM_RG - 2.0, ATM_RG + 2.0, dc) : 1.0;
  if (vis <= 0.002) return vec3(0.0);
  float tTop = max(atmSphereFar(p, sd, ATM_RA), 0.0);
  vec3 od = vec3(0.0);
  float prev = 0.0;
  for (int i = 0; i < ATM_SUN_STEPS; i++) {
    float x = (float(i) + 1.0) / float(ATM_SUN_STEPS);
    float t = tTop * x * x;
    float dt = t - prev;
    vec3 q = p + sd * (0.5 * (t + prev));
    prev = t;
    od += atmExtinction(atmDensity(length(q) - ATM_RG), uMieBoost) * dt;
  }
  return exp(-od) * vis;
}

/**
 * Single-scattering radiance along rd for at most tMax km, plus the
 * transmittance to that point. Also folds in a cheap isotropic multiple
 * scattering term and a moonlight pass (which skips its own optical depth —
 * lunar extinction is baked into uMoonIrradiance on the CPU instead).
 */
vec3 atmScatter(vec3 ro, vec3 rd, float tMax, out vec3 transmittance) {
  transmittance = vec3(1.0);
  float tTop = atmSphereFar(ro, rd, ATM_RA);
  if (tTop <= 0.0) return vec3(0.0);
  float tEnd = min(tMax, tTop);
  float tg = atmSphereNear(ro, rd, ATM_RG);
  bool ground = tg > 0.0;
  if (ground) tEnd = min(tEnd, tg);

  float mu = dot(rd, uSunDir);
  float muM = dot(rd, uMoonDir);
  float pr = atmRayleighPhase(mu);
  // Real aerosol phase functions have a forward spike no single HG lobe
  // captures; a 12% g=0.955 lobe tightens the aureole hugging the sun.
  float pm = mix(atmHG(mu, uMieG), atmHG(mu, 0.955), 0.12);
  float prM = atmRayleighPhase(muM);
  float pmM = atmHG(muM, uMieG);

  vec3 L = vec3(0.0);
  vec3 od = vec3(0.0);
  float prev = 0.0;
  for (int i = 0; i < ATM_VIEW_STEPS; i++) {
    float x = (float(i) + 1.0) / float(ATM_VIEW_STEPS);
    float t = tEnd * x * x;                 // dense near the camera
    float dt = t - prev;
    vec3 p = ro + rd * (0.5 * (t + prev));
    prev = t;
    vec3 dn = atmDensity(length(p) - ATM_RG);
    vec3 ext = atmExtinction(dn, uMieBoost);
    vec3 tv = exp(-(od + ext * (dt * 0.5)));
    od += ext * dt;
    vec3 sr = ATM_BR * dn.x;
    vec3 sm = ATM_BM * uMieBoost * dn.y;
    vec3 ts = atmSunTransmittance(p, uSunDir);
    L += (sr * pr + sm * pm) * ts * tv * dt * uSunIrradiance;
    // Multiple scattering, approximated as an extra isotropic event: hence the
    // 1/4pi phase. Without this the horizon and the whole twilight sky are far
    // too dark and too saturated.
    L += (sr + sm) * ts * tv * dt * uSunIrradiance * (uMultiScatter * 0.0795775);
    L += (sr + sm) * tv * dt * uTwilight;
    L += (sr * prM + sm * pmM) * tv * dt * uMoonIrradiance;
  }
  transmittance = exp(-od);

  if (ground) {
    // A lambertian ground disc so the far horizon reads as land rather than a
    // hole; mostly hidden by terrain, but it anchors the horizon line.
    vec3 hit = ro + rd * tEnd;
    vec3 n = normalize(hit);
    vec3 gl = uSunIrradiance * max(dot(n, uSunDir), 0.0) * atmSunTransmittance(hit, uSunDir);
    L += uGroundAlbedo * (gl + uSunIrradiance * 0.02 * uMultiScatter) * RECIPROCAL_PI * transmittance;
  }
  return L;
}
`;

// ─────────────────────────────────────────────────────── GLSL: noise + cloud

const GLSL_NOISE = /* glsl */ `
const mat2 SKY_ROT = mat2(0.80, 0.60, -0.60, 0.80);

float skyHash(vec2 p) {
  vec3 p3 = fract(vec3(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec3 skyHash3(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yzz) * p.zyx);
}
float skyValue(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(skyHash(i), skyHash(i + vec2(1.0, 0.0)), f.x),
             mix(skyHash(i + vec2(0.0, 1.0)), skyHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float skyFbm(vec2 p, int oct) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = 0; i < 6; i++) {
    if (i >= oct) break;
    s += a * skyValue(p);
    n += a;
    p = SKY_ROT * p * 2.03;
    a *= 0.5;
  }
  return s / max(n, 1e-4);
}
`;

const GLSL_CLOUDS = /* glsl */ `
/**
 * Cumulus density at world xz; hf = 0..1 through the slab. The grouping term is
 * the large-scale mask, hoisted out of the shell loop by the caller: it varies over
 * ~5 km, so re-evaluating it per shell bought nothing but three octaves of noise.
 */
float cloudDensity(vec2 p, float hf, float grouping, int oct) {
  vec2 q = p * uCloudScale + uCloudDrift;
  q += uCloudShear * hf;                    // wind shear: tops lean downwind
  float n = skyFbm(q, oct);
  n = n * 0.70 + grouping * 0.30;
  // Value-noise fBm clusters hard around 0.5 (sigma ~0.075 at five octaves), so
  // the cover threshold was hypersensitive: a fair-weather 0.3 gave a sky with
  // no cumulus in it at all and 0.6 gave an overcast lid, with nothing usable in
  // between — which is why every daytime beauty shot came back with an empty
  // sky. Expanding the distribution about its mean makes uCloudCover behave
  // roughly like the fraction of sky it claims to be.
  n = (n - 0.5) * 2.3 + 0.5;
  float thr = 1.0 - uCloudCover;
  float d = (n - thr) / max(1.0 - thr, 0.06);
  // Flat base, eroded top — and a top height that varies per cell.
  //
  // This was smoothstep(0.0, 0.13, hf) * (1.0 - smoothstep(0.38, 1.0, hf)), which
  // has *zero* density above hf = 0.38. With five shells sampled at hf = 0.1, 0.3,
  // 0.5, 0.7, 0.9 that left two carrying the entire deck: a pancake, which is
  // exactly the reported "horizontally smeared streaks with no vertical structure",
  // and three fifths of the march spent on empty air. Tying the top to the
  // large-scale grouping mask makes neighbouring columns terminate at different
  // heights, which is the whole of a cumulus field's silhouette — and it is free,
  // because the grouping mask is already in hand.
  float top = 0.55 + 0.45 * grouping;
  float prof = smoothstep(0.0, 0.09, hf) * (1.0 - smoothstep(top * 0.5, top, hf));
  return clamp(d, 0.0, 1.0) * prof;
}

float cloudGrouping(vec2 p) {
  return skyFbm(p * uCloudScale * 0.21 + uCloudDrift * 0.21 + 5.7, 3);
}

/** 2-tap optical depth towards the sun, stepping up through the slab. */
float cloudSunDepth(vec2 p, float hf, float grouping, int oct) {
  float od = 0.0;
  for (int i = 0; i < 2; i++) {
    float s = uCloudSunStep * (float(i) + 1.0);
    vec2 pp = p + uSunDir.xz * s;
    float hh = clamp(hf + uSunDir.y * s / uCloudThickness, 0.0, 1.0);
    od += cloudDensity(pp, hh, grouping, oct) * uCloudSunStep;
  }
  return od * 1.5;
}

/**
 * Cumulus deck, marched bottom-to-top (which is front-to-back for any upward
 * ray) with proper alpha compositing, so every shell is lit and occluded by the
 * ones below it. That ordering is what produces bright tops over dark bases —
 * the previous single-sample version shaded the whole column from one lookup
 * and could only ever read as a flat stamp.
 *
 * Returns premultiplied radiance; outT is the transmittance left over (used
 * both to composite the sky behind and to occlude the sun disc).
 */
vec3 cloudsCumulus(vec3 rd, out float outT, out float dist) {
  outT = 1.0;
  dist = 0.0;
  if (rd.y < 0.014 || uCloudCover <= 0.002) return vec3(0.0);

  float mu = dot(rd, uSunDir);
  // Two-lobe cloud phase: a broad forward bias plus a tighter lobe. The tighter
  // one is the silver lining — it is what makes the rim of a cloud in front of the
  // sun read as blindingly bright while its body stays dark.
  //
  // The tight lobe was pow(mu, 22.0), which is about 20 degrees wide: it lights
  // the handful of pixels immediately around the sun and nothing else, so away
  // from the sun the deck was carried entirely by the broad term and there was
  // "no differentiation between the sun side and the anti-sun side" anywhere in
  // frame. pow(mu, 8.0) is roughly 45 degrees, wide enough to grade a whole half
  // of the sky, and the broad term is rebalanced so the anti-solar side goes
  // *down* (0.75 against the old 0.87) as the sunward side goes up. Identical cost.
  float phase = 0.45 + 0.95 * (0.5 + 0.5 * mu) + 2.2 * pow(max(mu, 0.0), 8.0);
  // Back-lit clouds also glow through: a weak reverse lobe keeps dawn decks from
  // going flat grey when the sun is behind them.
  phase += 0.30 * pow(max(-mu, 0.0), 4.0);

  float dh = uCloudThickness / float(CLOUD_SHELLS);
  // The fade ceiling widens with uSkySoftBands: at grazing elevations the
  // discrete shells stop overlapping and read as individual horizontal
  // stripes — the banding the street venue's menu frame was flagged for, worst
  // exactly where the low sun disc sits (~7 deg). Widening the fade to ~10 deg
  // costs that venue some near-horizon deck (its authored cover is thin by
  // design) and buys an unbanded sun. 0.05 + 0.13 * 0.0 is exactly 0.05, so
  // incumbents keep their horizon bit for bit. (No back-quoted identifiers in
  // this comment — it lives inside a JS template literal.)
  float horizonFade = smoothstep(0.014, 0.05 + 0.13 * uSkySoftBands, rd.y);

  // One grouping sample at the mid-slab intersection covers the whole column.
  float tMid = (uCloudBase + 0.5 * uCloudThickness - uCamPos.y) / rd.y;
  if (tMid <= 0.0 || tMid > uCloudMaxDist) return vec3(0.0);
  float grouping = cloudGrouping(uCamPos.xz + rd.xz * tMid);

  // Distance-graded detail. Beyond ~15 km of slant range one offscreen texel
  // subtends hundreds of metres of deck, so the top fbm octaves are far below
  // Nyquist there: they cannot resolve into shapes, only into hard per-texel
  // steps — the raw material of the "cloud edges step in axis-aligned blocks"
  // finding — while costing the most ALU in the march. Fading them with slant
  // distance band-limits the far deck (smooth edges for the bicubic composite
  // to reconstruct) and the saved octaves pay for that composite's extra
  // fetches. The sun-depth taps ride two octaves below the view density
  // (identical near the camera, where it was already 3).
  int octC = CLOUD_OCTAVES;
  if (tMid > 30000.0) octC = max(CLOUD_OCTAVES - 2, 3);
  else if (tMid > 14000.0) octC = max(CLOUD_OCTAVES - 1, 3);
  int octSun = max(octC - 2, 2);

  vec3 scat = vec3(0.0);
  float T = 1.0;
  for (int i = 0; i < CLOUD_SHELLS; i++) {
    float hf = (float(i) + 0.5) / float(CLOUD_SHELLS);
    float y = uCloudBase + hf * uCloudThickness;
    float t = (y - uCamPos.y) / rd.y;
    if (t <= 0.0 || t > uCloudMaxDist) continue;
    // Each shell is hit at a different xz, so the deck parallaxes against
    // itself as the camera moves — the cheapest convincing volume there is.
    vec2 p = uCamPos.xz + rd.xz * t;
    float d = cloudDensity(p, hf, grouping, octC);
    if (d <= 0.004) continue;
    dist = max(dist, t);

    // Alpha capped per shell: at rain densities a single shell used to
    // saturate (a ~ 0.999), so the whole deck's radiance came from one shell
    // and its edge went 0 -> opaque across one texel of the offscreen target —
    // a binary map no reconstruction filter can smooth. 0.86 forces at least
    // two shells into every opaque column, which widens every edge and costs
    // one extra shell only where the early-out used to fire first.
    float a = min(1.0 - exp(-d * dh * uCloudDensity), 0.86) * horizonFade;
    float sunOd = cloudSunDepth(p, hf, grouping, octSun) * uCloudExtinction;
    float beer = exp(-sunOd);
    // Powder: thin sunward edges scatter light out sideways and read *darker*,
    // which is what gives real cumulus their dark rims and bright cores.
    float powder = 1.0 - exp(-2.0 * sunOd);
    vec3 lit = uCloudSunColor * (beer * mix(1.0, powder, uCloudPowder) * phase);
    // Ambient gradient through the slab: sky above, ground bounce below. This is
    // what makes dawn/dusk undersides go warm while the tops stay cool.
    vec3 amb = mix(uCloudGroundColor, uCloudSkyColor, 0.20 + 0.80 * hf);
    scat += T * a * (lit + amb);
    T *= 1.0 - a;
    if (T < 0.008) break;
  }
  outT = T;
  return scat;
}

/** High ice cloud: one plane, ridged and stretched along the wind. */
vec4 cloudsCirrus(vec3 rd) {
  if (rd.y < 0.026 || uCirrusAmount <= 0.002) return vec4(0.0);
  float t = (uCirrusY - uCamPos.y) / rd.y;
  if (t <= 0.0 || t > 260000.0) return vec4(0.0);
  vec2 p = (uCamPos.xz + rd.xz * t) * uCirrusScale + uCirrusDrift;
  p.y *= 0.19;                                    // streak along the wind
  float n = skyFbm(p, 4);
  float ridge = 1.0 - abs(n * 2.0 - 1.0);
  // uSkySoftBands widens the ridge threshold (softer, broader streaks in
  // place of hard-edged lines) and the alpha scale below thins them back to a
  // comparable total coverage. At 0 both edits are exact identities.
  float d = smoothstep(0.52 - 0.22 * uSkySoftBands, 0.94 + 0.06 * uSkySoftBands,
                       ridge * (0.55 + 0.45 * skyFbm(p * 0.3, 2)));
  float mu = dot(rd, uSunDir);
  // Cirrus is optically thin (tau ~0.1-0.5, albedo ~0.5), so away from the sun
  // it is barely brighter than the sky behind it and only lights up in the
  // forward lobe. Treating it as a bright lambertian sheet is what washes the
  // whole upper sky out to pale grey — and the isotropic 0.20 was still doing
  // that at a quarter of the sky. 0.09 with a stronger forward lobe: invisible
  // away from the sun, a bright fan near it, which is how cirrus actually behaves.
  // The forward lobe is the term that turned the street venue's streaks into
  // blazing bars ACROSS the sun disc (they also occlude the disc via the
  // composite's transmittance), so uSkySoftBands takes 65% off it there.
  vec3 col = uCloudSunColor * (0.09 + 3.0 * (1.0 - 0.65 * uSkySoftBands) * pow(max(mu, 0.0), 7.0))
           + uCloudSkyColor * 0.30;
  return vec4(col, d * uCirrusAmount * (1.0 - 0.35 * uSkySoftBands) * smoothstep(0.026, 0.10, rd.y));
}
`;

// ─────────────────────────────────────────────────────────── GLSL: night sky

const GLSL_NIGHT = /* glsl */ `
/**
 * Stars. Direction is projected onto the dominant cube face, then a single
 * hashed cell lookup places one star. Star radius stays well under half a cell
 * so skipping neighbour cells is invisible, which keeps this to ~4 hashes.
 */
vec3 starField(vec3 dir) {
  vec3 d = uStarMat * dir;                  // rotate with sidereal time
  vec3 a = abs(d);
  float ma = max(a.x, max(a.y, a.z));
  vec2 uv;
  float face;
  if (a.x >= ma) { uv = d.zy / a.x; face = d.x > 0.0 ? 0.0 : 1.0; }
  else if (a.y >= ma) { uv = d.xz / a.y; face = d.y > 0.0 ? 2.0 : 3.0; }
  else { uv = d.xy / a.z; face = d.z > 0.0 ? 4.0 : 5.0; }

  // Milky Way band: distance from the galactic plane, eaten into by dust lanes.
  float lat = abs(dot(d, uGalacticPole));
  float band = 1.0 - smoothstep(0.03, 0.28, lat);
  float dust = skyFbm(uv * 7.0 + face * 13.0, 4);
  float mw = band * (0.35 + 0.65 * dust) * smoothstep(0.0, 0.4, dust);

  const float CELLS = 190.0;
  vec2 g = uv * CELLS;
  vec2 ci = floor(g);
  vec2 cf = g - ci;
  vec3 h = skyHash3(vec3(ci, face * 37.0 + 1.0));
  // Power-law magnitudes: a handful of bright stars, a dense faint field.
  // The exponent was 7, which left almost the whole field below the noise floor
  // once the frame was tone mapped — nothing read as a star at all.
  float mag = 0.06 + pow(h.z, 4.0);
  float pop = mix(0.16, 0.38, mw);          // denser inside the galactic band
  if (h.x * h.y < 1.0 - pop) mag *= 0.0;
  vec2 sp = fract(vec2(h.x * 31.7, h.y * 17.3));
  float r = length(cf - sp);
  // A slightly fatter core survives dynamic-resolution downsampling and SMAA;
  // a sub-pixel delta just disappears.
  float core = exp(-r * r * 460.0);
  // Twinkle: scintillation is strongest near the horizon where the air path is long.
  float tw = 1.0 + 0.45 * (1.0 - abs(dir.y)) * sin(uTime * (2.4 + h.x * 9.0) + h.y * 41.0);
  // Colour from a crude temperature draw: O/B blue-white through K/M orange.
  vec3 tint = mix(vec3(1.05, 0.78, 0.55), vec3(0.72, 0.84, 1.15), smoothstep(0.25, 0.85, h.y));
  vec3 stars = tint * (core * mag * 34.0 * max(tw, 0.0));
  vec3 glow = vec3(1.0, 0.96, 0.90) * mw * 0.030;
  return (stars + glow) * uStarBrightness;
}

/** Phase-lit moon disc with maria, plus its aureole. */
vec3 moonDisc(vec3 rd) {
  float cd = dot(rd, uMoonDir);
  if (cd < 0.985) return vec3(0.0);
  float ang = acos(clamp(cd, -1.0, 1.0));
  vec3 col = uMoonGlow * exp(-ang * 26.0);
  const float MOON_R = 0.004655;            // 0.267deg half angle
  vec3 up = abs(uMoonDir.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 tx = normalize(cross(up, uMoonDir));
  vec3 ty = cross(uMoonDir, tx);
  vec2 pd = vec2(dot(rd, tx), dot(rd, ty)) / MOON_R;
  float r2 = dot(pd, pd);
  if (r2 < 1.02) {
    float mu = sqrt(max(0.0, 1.0 - min(r2, 1.0)));
    // Outward normal: the disc centre faces the observer, i.e. -uMoonDir.
    vec3 n = tx * pd.x + ty * pd.y - uMoonDir * mu;
    float ndl = max(dot(n, uSunDir), 0.0);
    // Lommel-Seeliger keeps the limb bright and the terminator soft, which is
    // why the real moon looks flat rather than like a shaded ball.
    float shade = ndl / max(ndl + mu, 0.05);
    float mare = 0.76 + 0.24 * skyFbm(pd * 2.7 + 11.0, 4);
    float edge = 1.0 - smoothstep(0.97, 1.0, sqrt(r2));
    col += uMoonColor * (shade * mare + 0.012) * edge;
  }
  return col;
}

/**
 * Limb-darkened solar disc, ~0.533deg across, plus the tight glare ring that
 * makes it read as a light source rather than a white sticker. The glare is what
 * bloom picks up, so it is worth the extra exp().
 */
vec3 sunDisc(vec3 rd) {
  const float SUN_R = 0.004654;
  float cd = dot(rd, uSunDir);
  if (cd < 0.9985) return vec3(0.0);            // ~3.1deg
  float ang = acos(clamp(cd, -1.0, 1.0));
  float r = ang / SUN_R;
  float mu = sqrt(max(0.0, 1.0 - min(r * r, 1.0)));
  // Hestroffer-Magnan style quadratic limb darkening in the visible band.
  float ld = 1.0 - 0.62 * (1.0 - mu) - 0.16 * (1.0 - mu) * (1.0 - mu);
  float edge = 1.0 - smoothstep(0.985, 1.012, r);
  float glare = 0.055 * exp(-ang * 190.0) + 0.010 * exp(-ang * 46.0);
  return uSunDiscRadiance * (ld * edge + glare);
}
`;

// ───────────────────────────────────────────────────────────── sky shaders

const SKY_VERT = /* glsl */ `
uniform mat4 uInvViewProj;
uniform mat3 uSkyRot;
uniform vec2 uSkyProj;
varying vec3 vRay;
void main() {
#if defined( SKY_DOME )
  vRay = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
#elif defined( SKY_OFFSCREEN )
  // Offscreen pass: NDC triangle again, but the ray comes from the *widened*
  // frustum recorded in uSkyProj/uSkyRot rather than the live camera, because
  // the composite reprojects against exactly that basis.
  vRay = uSkyRot * vec3(position.x * uSkyProj.x, position.y * uSkyProj.y, -1.0);
  gl_Position = vec4(position.xy, 1.0, 1.0);
#else
  // Full-screen triangle pinned to the far plane: the unnormalised ray is a
  // linear function of NDC with w = 1, so plain interpolation is exact.
  vec4 h = uInvViewProj * vec4(position.xy, 1.0, 1.0);
  vRay = h.xyz / h.w - cameraPosition;
  gl_Position = vec4(position.xy, 1.0, 1.0);
#endif
}
`;

const SKY_FRAG = /* glsl */ `
#include <common>
#include <dithering_pars_fragment>

varying vec3 vRay;

uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec3 uSunIrradiance;
uniform vec3 uMoonIrradiance;
uniform vec3 uSunDiscRadiance;
uniform vec3 uMoonColor;
uniform vec3 uMoonGlow;
uniform float uMieBoost;
uniform float uMieG;
uniform float uMultiScatter;
uniform vec3 uTwilight;
uniform float uCamHeight;
uniform vec3 uCamPos;
uniform vec3 uGroundAlbedo;
uniform float uNight;
uniform mat3 uStarMat;
uniform float uStarBrightness;
uniform vec3 uGalacticPole;
uniform vec3 uAirglow;
uniform float uTime;
uniform float uCloudCover;
uniform float uCloudBase;
uniform float uCloudThickness;
uniform float uCloudScale;
uniform vec2 uCloudDrift;
uniform vec2 uCloudShear;
uniform float uCloudDensity;
uniform float uCloudExtinction;
uniform float uCloudSunStep;
uniform float uCloudPowder;
uniform float uCloudMaxDist;
uniform vec3 uCloudSunColor;
uniform vec3 uCloudSkyColor;
uniform vec3 uCloudGroundColor;
uniform float uCirrusY;
uniform float uCirrusScale;
uniform vec2 uCirrusDrift;
uniform float uCirrusAmount;
uniform float uSkySoftBands;
uniform float uSkyKnee;
uniform float uSkyKneeRange;

uniform sampler2D uSkyTex;
uniform vec2 uSkyTexel;
uniform vec2 uSkyProj;
uniform mat3 uSkyRot;

${GLSL_NOISE}
${GLSL_NIGHT}

// The scattering integral and the cloud march are compiled *only* into the
// offscreen and dome programs. Every GLSL compiler would dead-strip them from
// the composite anyway, but keeping them out of the translation unit means the
// composite's register allocation cannot be pessimised by code it never runs —
// and register pressure is the reason this shader was as slow as it was.
#if defined( SKY_HEAVY )

${GLSL_ATMOSPHERE}
${GLSL_CLOUDS}

/** Everything that is expensive and low-frequency. rgb = radiance, a = the
 *  transmittance left through the cloud decks (used to occlude sun/stars). */
vec4 skyHeavy(vec3 rd) {
  vec3 ro = vec3(0.0, ATM_RG + uCamHeight, 0.0);
  vec3 trans;
  vec3 col = atmScatter(ro, rd, 1.0e6, trans);
  vec3 behind = col;

  vec4 cir = cloudsCirrus(rd);
  col = mix(col, cir.rgb, cir.a);

  float cumT, cumDist;
  vec3 cumS = cloudsCumulus(rd, cumT, cumDist);
  if (cumT < 0.999) {
    col = col * cumT + cumS;
    // The deck recedes into the same aerial perspective the terrain uses.
    col = mix(col, behind, (1.0 - exp(-cumDist * 2.0e-5)) * (1.0 - cumT));
  }

  col = max(col, vec3(0.0));
  // Hold colour into the tone mapper's shoulder. Looking towards a low sun, the
  // aureole plus the long horizon path drives the integral several stops past
  // white, and AgX then flattens the entire horizon band to one clipped value
  // with the tree line reading as a black cut-out. Compressing *luminance* —
  // all three channels by the same factor, so hue is exactly preserved — above a
  // knee keeps that band coloured. The sun disc is added later, at full
  // resolution, so it is untouched and bloom still has a real source.
  float peak = max(col.r, max(col.g, col.b));
  if (peak > uSkyKnee) {
    float over = peak - uSkyKnee;
    col *= (uSkyKnee + over / (1.0 + over / uSkyKneeRange)) / peak;
  }
  return vec4(col, cumT * (1.0 - cir.a * 0.8));
}

#endif

/** High-frequency terms, always evaluated at full resolution. */
vec3 skySharp(vec3 rd, float occ) {
  vec3 col = sunDisc(rd) * occ;
  if (uNight > 0.002) {
    // Stars sit behind the atmosphere, so they redden and die at the horizon.
    float horizon = smoothstep(-0.03, 0.22, rd.y);
    vec3 night = starField(rd) + moonDisc(rd);
    night += uAirglow * pow(1.0 - clamp(abs(rd.y), 0.0, 1.0), 8.0);
    col += night * (uNight * occ * horizon);
  }
  return col;
}

void main() {
  vec3 rd = normalize(vRay);

#if defined( SKY_HEAVY )
  vec4 h = skyHeavy(rd);
  #if defined( SKY_DOME )
    // The IBL capture has no cheap pass to add the sharp terms in, so fold them
    // in here; at 128px they cost nothing.
    gl_FragColor = vec4(h.rgb + skySharp(rd, h.a), 1.0);
  #else
    gl_FragColor = h;
  #endif
#else
  // Reproject into the offscreen sky. Only rotation matters for a direction, so
  // camera translation between the two passes is irrelevant and the one-frame
  // lag shows up purely as cloud parallax, which is imperceptible.
  vec3 vv = rd * uSkyRot;                       // world -> view
  vec2 nd = vec2(vv.x / uSkyProj.x, vv.y / uSkyProj.y) / max(-vv.z, 1e-4);
  vec2 uv = clamp(nd * 0.5 + 0.5, uSkyTexel * 0.5, vec2(1.0) - uSkyTexel * 0.5);
  // Bicubic B-spline reconstruction as four bilinear fetches. The previous
  // trick — smoothstepping the bilinear fraction — was C1 but flattened the
  // *interior* of every texel, and on the cloud deck's steep alpha edges that
  // quantised the sky into axis-aligned texel plateaus: the "cloud edges step
  // in rectangular pixel blocks" finding, worst in rain where the deck's
  // radiance gradient is steepest. The B-spline spreads every output pixel
  // over a 4x4 footprint with all-positive weights (monotone, so no HDR
  // ringing around the aureole): block-free at 4-6x magnification, and its
  // slight softness is exactly what a cloud deck wants — the sharp terms (sun
  // disc, stars) are added after this at full resolution. Costs 3 extra
  // fetches of a ~480x270 half-float texture on sky-only pixels; the
  // far-field cloud octave fade in cloudsCumulus reclaims more than that from
  // the offscreen march.
  vec2 tc = uv / uSkyTexel - 0.5;
  vec2 fr = fract(tc);
  vec2 ic = floor(tc);
  vec2 f2 = fr * fr;
  vec2 f3 = f2 * fr;
  vec2 bw0 = (1.0 / 6.0) * (-f3 + 3.0 * f2 - 3.0 * fr + 1.0);
  vec2 bw1 = (1.0 / 6.0) * (3.0 * f3 - 6.0 * f2 + 4.0);
  vec2 bw2 = (1.0 / 6.0) * (-3.0 * f3 + 3.0 * f2 + 3.0 * fr + 1.0);
  vec2 bw3 = (1.0 / 6.0) * f3;
  vec2 g0 = bw0 + bw1;                          // per-axis sums, never zero
  vec2 g1 = bw2 + bw3;
  vec2 tuv0 = (ic - 0.5 + bw1 / g0) * uSkyTexel;
  vec2 tuv1 = (ic + 1.5 + bw3 / g1) * uSkyTexel;
  vec4 s = g0.y * (g0.x * texture2D(uSkyTex, vec2(tuv0.x, tuv0.y))
                 + g1.x * texture2D(uSkyTex, vec2(tuv1.x, tuv0.y)))
         + g1.y * (g0.x * texture2D(uSkyTex, vec2(tuv0.x, tuv1.y))
                 + g1.x * texture2D(uSkyTex, vec2(tuv1.x, tuv1.y)));

  vec3 col = s.rgb + skySharp(rd, s.a);

  // Triangular dither, relative to the local value. The heavy sky is a
  // quarter-res half-float target magnified 4x; its gradients are perfectly
  // smooth in HDR but land on visible steps once the tone curve has compressed
  // them and the frame is quantised to 8 bits — which is the banding step
  // visible in the upper third of a clear-sky frame. 1/384 of the local value is
  // below the perceptual floor and half a code value at the sky's brightness.
  float dn = skyHash(gl_FragCoord.xy) + skyHash(gl_FragCoord.xy + 17.317) - 1.0;
  col += col * (dn * (1.0 / 384.0));

  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <dithering_fragment>
#endif
}
`;

// ───────────────────────────────────────────────────── aerial perspective GLSL

/**
 * Uniform block + helpers injected into scene materials. Cheap on purpose: two
 * exp3 calls and a LUT interpolation, no scattering integral. The LUT is filled
 * from the same physics as the sky dome, so the fogged colour of a distant
 * mountain matches the sky immediately above it.
 */
const GLSL_AERIAL_PARS = /* glsl */ `
uniform vec3 uSkyLUT[12];
uniform vec3 uSigmaR;
uniform float uSigmaM;
uniform float uFogFalloff;
uniform float uFogRefY;
// Guarded: subsystems that inject their own lighting library (e.g. Scatter) also
// need the sun vector, and this block is appended *after* theirs. Declaring it
// twice in one shader is a link error, so whoever gets there first wins — the
// uniform object itself is shared via atmosphereUniforms, so the value is
// identical either way.
#ifndef HD_UNIFORM_SUN_DIR
#define HD_UNIFORM_SUN_DIR
uniform vec3 uSunDir;
#endif
uniform vec3 uSunGlow;
uniform float uAerialG;
uniform float uAerialStrength;
uniform float uAerialNear;
uniform float uRayleighShift;
uniform float uRayleighGain;
uniform vec3 uAerialDeck;
uniform float uAerialDeckMix;
// Guarded like uSunDir above, and for the same reason: a subsystem with its own
// injected lighting GLSL could plausibly declare the shared knee too.
#ifndef HD_UNIFORM_SKY_KNEE
#define HD_UNIFORM_SKY_KNEE
uniform float uSkyKnee;
uniform float uSkyKneeRange;
#endif
varying vec3 vAerialVPos;

/**
 * Molecular scattering spectrum (uSigmaR / its mean), renormalised to unit
 * luminance so blending towards it shifts hue without changing brightness.
 * This is the colour a purely Rayleigh-scattered layer adds.
 */
const vec3 AERIAL_RAY_TINT = vec3(0.44, 1.02, 2.49);
/** Rayleigh scale height, metres. Two orders of magnitude above the haze layer. */
const float AERIAL_RAY_H = 8000.0;

/** Piecewise elevation coordinate matching the LUT's band sines. */
float aerialElev(float y) {
  float s = clamp(y, 0.0, 1.0);
  if (s < 0.1045) return s * (1.0 / 0.1045);
  if (s < 0.3746) return 1.0 + (s - 0.1045) * (1.0 / (0.3746 - 0.1045));
  return 2.0 + (s - 0.3746) * (1.0 / (1.0 - 0.3746));
}

vec3 aerialSky(vec3 rd) {
  vec2 sh = uSunDir.xz;
  float shl = length(sh);
  float cosAz = shl > 1e-4 ? dot(normalize(rd.xz + vec2(1e-6)), sh / shl) : 1.0;
  // Piecewise to match the LUT's 30/90/180 degree azimuth bands.
  float aw = acos(clamp(cosAz, -1.0, 1.0));
  float az = aw < 0.5236 ? 0.0
           : (aw < 1.5708 ? (aw - 0.5236) * (1.0 / 1.0472)
                          : 1.0 + (aw - 1.5708) * (1.0 / 1.5708));
  az = clamp(az, 0.0, 2.0);
  float ec = aerialElev(rd.y);
  int ai = int(min(az, 1.0));
  float af = az - float(ai);
  int ei = int(min(ec, 2.0));
  float ef = ec - float(ei);
  int i0 = ei * 3 + ai;
  int i1 = i0 + 3;
  vec3 a = mix(uSkyLUT[i0], uSkyLUT[i0 + 1], af);
  vec3 b = mix(uSkyLUT[i1], uSkyLUT[i1 + 1], af);
  vec3 clearSky = mix(a, b, ef);
  // UNDER CLOUD, THE SKY IS THE DECK - NOT THE ATMOSPHERE ABOVE IT.
  //
  // uSkyLUT is filled from SkyModel.radiance, which is a pure clear-sky
  // scattering integral with no cloud term anywhere in it. The visible sky, on
  // the other hand, is the deck: cloudsVolumetric composites over the same
  // integral and, at rain densities, replaces essentially all of it. So on an
  // overcast frame the fog was in-scattering the radiance of the blue sky ABOVE
  // the cloud while the player was looking at the grey underside of it, and
  // fogged terrain came out BRIGHTER THAN ITS OWN LIGHT SOURCE - measured on the
  // rain frame at 2 km, terrain 217.4 against a cloud deck of 159.9, i.e. 1.97x
  // in linear light, which is not a physically reachable image. It is also
  // exactly the retinal cue for snow, which is why every rain frame in the
  // review was read as a white-out. Backing the cloud value off (0.95 -> 0.8, a
  // previous pass) could not have fixed it: the defect is in what colour the fog
  // is, not how much of it there is.
  //
  // Environment supplies the deck's own radiance and how much of the sky it
  // covers; at cover 0 this is the identity and every clear frame is unchanged.
  return mix(clearSky, uAerialDeck, uAerialDeckMix);
}

/** Closed-form line integral of an exponential height profile. */
float aerialHeightInt(float k, float dist, float rdy, float dy) {
  float e0 = exp(-k * (cameraPosition.y - uFogRefY));
  float h = abs(dy) > 0.05 ? e0 * (1.0 - exp(-k * dy)) / (k * rdy) : e0 * dist;
  return max(h, 0.0);
}

/**
 * Apply extinction + inscattering for a fragment at view-space vp.
 *
 * TWO SPECIES, NOT ONE. The previous single-lobe version integrated the
 * molecular (Rayleigh) term through the *aerosol* height profile and gave both
 * species the same in-scatter colour, so the in-scattered radiance was constant
 * with distance: a 300 m tree line, a 900 m field and a 2 km ridge all landed
 * on the same hue at the same saturation and the vista had no depth layering at
 * all. Here they are separated properly:
 *
 *   Mie   — 130..1500 m scale height (weather-driven), spectrally flat,
 *           strongly forward scattering. This is the valley haze: it fills the
 *           low ground, glows towards the sun and desaturates the mid distance.
 *   Rayleigh — 8 km scale height, i.e. effectively uniform over anything this
 *           camera can see, and blue by construction. It accumulates over
 *           kilometres and is what turns a far ridge violet-grey while the near
 *           haze stays warm.
 *
 * They are composited in depth order: the molecular column sits behind the
 * aerosol layer, so its in-scatter is attenuated by the haze in front of it.
 */
vec3 aerialApply(vec3 inColor, vec3 vp) {
  // view -> world rotation (row-vector multiply == transpose of the rotation)
  vec3 wd = (vec4(vp, 0.0) * viewMatrix).xyz;
  float dist = length(wd);
  if (dist < 1.0) return inColor;
  // Aerial perspective is a distance cue. Everything inside chase-camera range
  // is excluded outright so it can never be the thing flattening the hero car.
  float nearFade = smoothstep(uAerialNear, uAerialNear * 3.0, dist);
  if (nearFade <= 0.0) return inColor;

  vec3 rd = wd / dist;
  float dy = rd.y * dist;
  float s = uAerialStrength * nearFade;

  float hIntM = aerialHeightInt(uFogFalloff, dist, rd.y, dy) * s;
  float hIntR = aerialHeightInt(1.0 / AERIAL_RAY_H, dist, rd.y, dy) * s;

  vec3 Tr = exp(-uSigmaR * (uRayleighGain * hIntR));
  vec3 Tm = exp(-vec3(uSigmaM * hIntM));
#ifdef HD_FLOOD_PARS
  // Inside a tunnel bore there is no atmosphere on the path: the flood patch
  // (Environment.ts) writes the fragment's in-bore occlusion into hdBoreOccG
  // at opaque_fragment, before this runs. Pulling the transmittances to 1
  // collapses the in-scatter terms below with them, so the bore keeps its
  // darkness instead of filling with 100 m of warm marine haze — which is
  // exactly what buried the luminaire pool cadence under one flat tan veil in
  // the round-3 tunnel frame. hdBoreOccG is identically 0 on every incumbent,
  // on the stadium venue and on every fragment outside the bore, making the
  // mix an exact IEEE identity there.
  Tr = mix(Tr, vec3(1.0), hdBoreOccG);
  Tm = mix(Tm, vec3(1.0), hdBoreOccG);
#endif

  vec3 sky = aerialSky(rd);
  // Mie forward scatter, as an actual Henyey-Greenstein lobe rather than a
  // pow(mu, 4) stand-in. Normalised against the isotropic value and biased so it
  // contributes nothing away from the sun: haze within ~30 degrees of the sun
  // brightens by a factor of several, which is the single term that gives a
  // hazy vista its glow instead of a flat grey wash.
  float mu = dot(rd, uSunDir);
  float g2 = uAerialG * uAerialG;
  float dd = max(1.0 + g2 - 2.0 * uAerialG * mu, 1e-4);
  float hg = (1.0 - g2) / (dd * sqrt(dd));
  vec3 insM = sky + uSunGlow * clamp(hg - 0.6, 0.0, 9.0);
  // Rayleigh in-scatter: the same sky radiance re-weighted towards the molecular
  // cross-section. Luminance-preserving, so this shifts hue and saturation with
  // depth without lifting the far field's value.
  float sl = dot(sky, vec3(0.2126, 0.7152, 0.0722));
  vec3 insR = mix(sky, vec3(sl) * AERIAL_RAY_TINT, uRayleighShift);

  vec3 aerialIns = insR * (vec3(1.0) - Tr) * Tm + insM * (vec3(1.0) - Tm);
  // The same luminance shoulder the sky dome applies to its own radiance
  // (skyHeavy's uSkyKnee block). Without it the in-scatter added along a long
  // sunward fog path is unbounded: the dawn vista clipped 27.6% of its sun
  // region to one flat 255 patch because every misted pixel in that cone
  // landed stops past white — the "flat clipped region with no disc or bloom
  // gradient" finding. All three channels are compressed by one factor, so
  // hue holds, the aureole keeps its falloff into the shoulder, and because
  // the dome uses the identical curve, hazed terrain still fades into exactly
  // the sky colour behind it.
  float aerialPk = max(aerialIns.r, max(aerialIns.g, aerialIns.b));
  if (aerialPk > uSkyKnee) {
    float aerialOver = aerialPk - uSkyKnee;
    aerialIns *= (uSkyKnee + aerialOver / (1.0 + aerialOver / uSkyKneeRange)) / aerialPk;
  }
  return inColor * Tr * Tm + aerialIns;
}
`;

const AERIAL_VERT_HOOK = /* glsl */ `
#include <fog_vertex>
vAerialVPos = mvPosition.xyz;
`;

// ─────────────────────────────────────────────────────────────── patching

const patched = new WeakSet<THREE.Material>();

/**
 * Inject aerial perspective into a lit material. Idempotent, chains any
 * existing onBeforeCompile, and returns false if the material's shader does not
 * have the hooks we need (so nothing is silently broken).
 *
 * TIMING — call this before the material has ever compiled. It appends `|aerial`
 * to `customProgramCacheKey` *and* clears `material.fog`, and three reads both at
 * compile time: the key decides which program slot the compiled shader is filed
 * under, and `material.fog` feeds `useFog`, which is part of the same key. A
 * material that has already compiled therefore keeps its old, unpatched program
 * resident for the rest of the session (three only releases one on material
 * dispose) and compiles a second. `Environment` owns the schedule that guarantees
 * this — see the WHEN THE PATCH LANDS block at the top of Environment.ts — and it
 * always pairs this call with `CascadedShadows.patchMaterial` in the same tick.
 */
export function patchAerialPerspective(material: THREE.Material): boolean {
  if (patched.has(material)) return true;
  const anyMat = material as unknown as {
    onBeforeCompile: (s: THREE.WebGLProgramParametersWithUniforms, r: THREE.WebGLRenderer) => void;
    customProgramCacheKey?: () => string;
    fog?: boolean;
    userData?: Record<string, unknown>;
  };
  if (anyMat.userData && anyMat.userData.noAerial) return false;
  patched.add(material);
  const prev = anyMat.onBeforeCompile;
  const prevKey = anyMat.customProgramCacheKey;
  // Our term replaces three's fog entirely (and runs in linear HDR, before
  // tone mapping, which three's fog does not).
  if ('fog' in anyMat) anyMat.fog = false;
  anyMat.onBeforeCompile = (shader, renderer) => {
    if (prev) prev.call(material, shader, renderer);
    // All four hooks must be present, otherwise we would declare a varying in
    // one stage and not the other (a link error). Bail out cleanly instead.
    if (
      shader.fragmentShader.indexOf('#include <tonemapping_fragment>') < 0 ||
      shader.fragmentShader.indexOf('#include <fog_pars_fragment>') < 0 ||
      shader.vertexShader.indexOf('#include <fog_pars_vertex>') < 0 ||
      shader.vertexShader.indexOf('#include <fog_vertex>') < 0
    ) {
      return;
    }
    Object.assign(shader.uniforms, atmosphereUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <fog_pars_vertex>', '#include <fog_pars_vertex>\nvarying vec3 vAerialVPos;')
      .replace('#include <fog_vertex>', AERIAL_VERT_HOOK);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <fog_pars_fragment>', '#include <fog_pars_fragment>\n' + GLSL_AERIAL_PARS)
      .replace(
        '#include <tonemapping_fragment>',
        'gl_FragColor.rgb = aerialApply(gl_FragColor.rgb, vAerialVPos);\n#include <tonemapping_fragment>',
      );
  };
  anyMat.customProgramCacheKey = () => (prevKey ? prevKey.call(material) : '') + '|aerial';
  material.needsUpdate = true;
  return true;
}

// ────────────────────────────────────────────────────────────────── Sky class

export interface SkyQuality {
  viewSteps: number;
  sunSteps: number;
  cloudShells: number;
  cloudOctaves: number;
  /** Linear divisor between the backbuffer and the offscreen sky target. */
  rtDivisor: number;
}

/**
 * Step counts are lower than they were because the heavy pass now runs at 1/16
 * of the pixels: the 11x4 nested scattering integral and the 6th cloud octave
 * were both being resolved far below one offscreen texel, so they cost real
 * milliseconds and contributed nothing but aliasing. Dropping the 6th octave in
 * particular makes the deck *cleaner*, not coarser.
 */
export function skyQualityFor(tier: 'low' | 'medium' | 'high' | 'ultra'): SkyQuality {
  switch (tier) {
    case 'low':
      return { viewSteps: 5, sunSteps: 2, cloudShells: 2, cloudOctaves: 4, rtDivisor: 6 };
    case 'medium':
      return { viewSteps: 6, sunSteps: 2, cloudShells: 3, cloudOctaves: 4, rtDivisor: 5 };
    case 'high':
      return { viewSteps: 7, sunSteps: 3, cloudShells: 4, cloudOctaves: 5, rtDivisor: 4 };
    default:
      // 5 -> 4 shells, and the deck comes out *better*, not coarser. The old
      // density profile was zero above hf = 0.38, so of five shells only 2.2 ever
      // had anything in them and `if (d <= 0.004) continue;` threw the rest away.
      // The new profile fills roughly 60% of the slab with a per-cell top, which
      // at five shells would have been ~3.0 active — a 36% cost increase on the
      // cumulus march. Four shells puts it at ~2.55, i.e. within 16% of where it
      // was, and pays for the vertical structure out of the resolution nobody was
      // getting. (This is what `high` already runs, and its decks look the same.)
      return { viewSteps: 9, sunSteps: 3, cloudShells: 4, cloudOctaves: 5, rtDivisor: 4 };
  }
}

/**
 * Tangent-space widening of the offscreen frustum over the live one. The
 * offscreen pass runs during `Environment.update()`, which is one subsystem
 * *before* the camera rig moves, so by draw time the camera may have rotated and
 * the composite would sample past the edge of what was rendered.
 *
 * Measured against the reprojection: 1.22 keeps the live frame fully inside the
 * offscreen frustum up to 4.5 deg of combined yaw+pitch per frame (270 deg/s at
 * 60 fps, roughly double anything the chase rig produces), and degrades into a
 * few per cent of clamped sky at the very edge beyond that. It costs 49% more
 * offscreen pixels, which at 1/16 area is nothing.
 */
const SKY_WIDEN = 1.22;

const _m4 = new THREE.Matrix4();
const _m3 = new THREE.Matrix3();
const _v2 = new THREE.Vector2();

export class Sky {
  /** Full-screen sky, drawn last in the opaque pass so it is early-Z rejected. */
  readonly mesh: THREE.Mesh;
  /** Isolated scene holding the dome variant, for cube-map capture. */
  readonly captureScene = new THREE.Scene();

  private screenMat: THREE.ShaderMaterial;
  private domeMat: THREE.ShaderMaterial;
  private offMat: THREE.ShaderMaterial;
  private domeMesh: THREE.Mesh;
  private offMesh: THREE.Mesh;
  private screenGeo: THREE.BufferGeometry;
  private offGeo: THREE.BufferGeometry;
  private domeGeo: THREE.BoxGeometry;

  /** Quarter-res target holding the scattering integral + cloud decks. */
  private rt: THREE.WebGLRenderTarget;
  private readonly offScene = new THREE.Scene();
  private readonly offCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly divisor: number;

  constructor(q: SkyQuality) {
    this.divisor = Math.max(1, q.rtDivisor);
    const defines = {
      ATM_VIEW_STEPS: q.viewSteps,
      ATM_SUN_STEPS: q.sunSteps,
      CLOUD_SHELLS: q.cloudShells,
      CLOUD_OCTAVES: q.cloudOctaves,
    };

    this.rt = new THREE.WebGLRenderTarget(480, 270, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    this.rt.texture.name = 'skyOffscreen';
    atmosphereUniforms.uSkyTex.value = this.rt.texture;
    (atmosphereUniforms.uSkyTexel.value as THREE.Vector2).set(1 / 480, 1 / 270);

    // The composite is now a texture fetch plus the sun/star terms. Everything
    // that used to make this the most expensive object in the frame moved into
    // `offMat`, which shades ~1/16 of the pixels.
    this.screenMat = new THREE.ShaderMaterial({
      uniforms: atmosphereUniforms,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      defines: { ...defines },
      depthWrite: false,
      depthTest: true,
      side: THREE.FrontSide,
      // Deliberately OFF. PostFX composes into half-float ping-pong buffers and
      // dithers once at the very end, against the actual 8-bit quantisation.
      // Dithering here only stamps 1/255-scale noise into a 16-bit float target
      // that is not quantising — it cannot prevent banding, it just adds noise
      // to the sky and then feeds that noise through bloom.
      dithering: false,
      toneMapped: true,
      fog: false,
    });

    // The triangle lives in NDC; the vertex shader ignores every matrix.
    const tri = () => {
      const g = new THREE.BufferGeometry();
      g.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
      );
      return g;
    };
    this.screenGeo = tri();
    this.mesh = new THREE.Mesh(this.screenGeo, this.screenMat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 999; // last of the opaque pass
    this.mesh.name = 'sky';
    // Environment.update() runs before CameraRig.update() in the frame order,
    // so syncing here — immediately before the draw — is the only way to avoid
    // a one-frame-stale sky that visibly swims against the world.
    this.mesh.onBeforeRender = (_r, _s, camera) => this.syncCamera(camera);

    this.offMat = new THREE.ShaderMaterial({
      uniforms: atmosphereUniforms,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      defines: { ...defines, SKY_HEAVY: '', SKY_OFFSCREEN: '' },
      depthWrite: false,
      depthTest: false,
      side: THREE.FrontSide,
      dithering: false,
      toneMapped: false,
      fog: false,
    });
    this.offGeo = tri();
    this.offMesh = new THREE.Mesh(this.offGeo, this.offMat);
    this.offMesh.frustumCulled = false;
    this.offScene.add(this.offMesh);

    // Cube capture uses a lower-cost variant: the IBL is blurred anyway.
    //
    // ITS PROGRAM IS ON-DEMAND, NOT LEAKED. Sky holds three programs — `screenMat`
    // (composited into the main scene every frame), `offMat` (the 1/16-res
    // evaluation, rendered every frame) and this one, which is only ever bound by
    // `Environment.regenerateEnv()`'s cube camera. A census taken during a driving
    // frame therefore reports one of Sky's programs as never bound; that is the
    // IBL capture shader waiting for the next time-of-day or weather change, and
    // it is disposed with the rest in `dispose()`. It is deliberately a *separate*
    // material rather than a define flipped on `offMat`, because sharing one
    // material between the two step counts would mean a cache-key change — and so
    // a fresh program plus a compile stall — on every single probe regeneration.
    this.domeMat = new THREE.ShaderMaterial({
      uniforms: atmosphereUniforms,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      defines: {
        ...defines,
        SKY_DOME: '',
        SKY_HEAVY: '',
        ATM_VIEW_STEPS: Math.max(5, q.viewSteps - 3),
        ATM_SUN_STEPS: Math.max(2, q.sunSteps - 1),
        CLOUD_SHELLS: Math.max(2, q.cloudShells - 1),
        CLOUD_OCTAVES: Math.max(3, q.cloudOctaves - 1),
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
      fog: false,
    });
    this.domeGeo = new THREE.BoxGeometry(2, 2, 2);
    this.domeMesh = new THREE.Mesh(this.domeGeo, this.domeMat);
    this.domeMesh.frustumCulled = false;
    this.captureScene.add(this.domeMesh);
  }

  /**
   * Evaluate the expensive sky into the offscreen target. Must run once per
   * frame, before the main render, with the atmosphere uniforms already solved.
   * Allocation-free; one extra draw call of (w/divisor) x (h/divisor) pixels.
   */
  renderOffscreen(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera) {
    renderer.getDrawingBufferSize(_v2);
    const w = Math.max(96, Math.ceil(_v2.x / this.divisor));
    const h = Math.max(64, Math.ceil(_v2.y / this.divisor));
    if (w !== this.rt.width || h !== this.rt.height) {
      this.rt.setSize(w, h);
      (atmosphereUniforms.uSkyTexel.value as THREE.Vector2).set(1 / w, 1 / h);
    }

    const tanY = Math.tan((camera.fov * Math.PI) / 360) * SKY_WIDEN;
    (atmosphereUniforms.uSkyProj.value as THREE.Vector2).set(tanY * camera.aspect, tanY);
    // Upper-left 3x3 of the camera's world matrix: view -> world rotation. The
    // composite multiplies by it from the right to get the transpose back.
    _m3.setFromMatrix4(camera.matrixWorld);
    (atmosphereUniforms.uSkyRot.value as THREE.Matrix3).copy(_m3);

    const prevRT = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    renderer.setRenderTarget(this.rt);
    renderer.render(this.offScene, this.offCam);
    renderer.setRenderTarget(prevRT, prevFace, prevMip);
  }

  /**
   * Refresh the per-frame view uniforms: the NDC→world ray basis and the camera
   * position the cloud planes are intersected against. Allocation-free.
   */
  syncCamera(camera: THREE.Camera) {
    _m4.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    (atmosphereUniforms.uInvViewProj.value as THREE.Matrix4).copy(_m4);
    const p = atmosphereUniforms.uCamPos.value as THREE.Vector3;
    p.setFromMatrixPosition(camera.matrixWorld);
    atmosphereUniforms.uCamHeight.value = Math.max(0.01, p.y * 0.001);
  }

  dispose() {
    this.screenMat.dispose();
    this.domeMat.dispose();
    this.offMat.dispose();
    this.screenGeo.dispose();
    this.offGeo.dispose();
    this.domeGeo.dispose();
    this.rt.dispose();
    this.offScene.remove(this.offMesh);
    this.captureScene.remove(this.domeMesh);
    if (atmosphereUniforms.uSkyTex.value === this.rt.texture) {
      atmosphereUniforms.uSkyTex.value = null;
    }
  }
}

// ────────────────────────────────────────────────────────── CPU sky model

const RG = 6360, RA = 6420, HR = 8, HM = 1.2;
const BR = [5.802e-3, 13.558e-3, 33.1e-3];
const BM = 3.996e-3;
const BM_EXT = 4.44e-3;
const BO = [0.65e-3, 1.881e-3, 0.085e-3];

/** Scratch, module scope — SkyModel.radiance runs a few dozen times a second. */
const _p = [0, 0, 0];
const _q = [0, 0, 0];
const _out = [0, 0, 0];

function sphereFar(ox: number, oy: number, dx: number, dy: number, dz: number, r: number): number {
  const b = ox * dx + oy * dy;
  const c = ox * ox + oy * oy - r * r;
  const disc = b * b - c;
  if (disc < 0) return -1;
  return -b + Math.sqrt(disc);
}

/**
 * TypeScript twin of the GPU integral, reduced to what the lights and the
 * aerial LUT need. Kept deliberately in step with GLSL_ATMOSPHERE above: if you
 * change a coefficient there, change it here.
 */
export class SkyModel {
  mieBoost = 1.6;
  mieG = 0.76;
  multiScatter = 0.45;
  camHeight = 0.05;
  /**
   * Irradiance scale. Calibrated against the measured real-world ratio of
   * zenith-sky luminance to sunlit-white luminance (~0.14): at noon this puts the
   * zenith near 0.2 in the same units the DirectionalLight uses.
   */
  sunIrradiance = 18;
  twilight = [0, 0, 0];
  moonIrradiance = [0, 0, 0];
  sunDir = new THREE.Vector3(0, 1, 0);
  moonDir = new THREE.Vector3(0, -1, 0);
  viewSteps = 8;
  sunSteps = 3;

  private sunTransmittance(px: number, py: number, pz: number, out: number[]) {
    const sd = this.sunDir;
    const tc = -(px * sd.x + py * sd.y + pz * sd.z);
    const m = Math.max(tc, 0);
    const cx = px + sd.x * m, cy = py + sd.y * m, cz = pz + sd.z * m;
    const dc = Math.sqrt(cx * cx + cy * cy + cz * cz);
    const vis = tc > 0 ? smoothstep(RG - 2, RG + 2, dc) : 1;
    if (vis <= 0.002) {
      out[0] = out[1] = out[2] = 0;
      return;
    }
    // 2-D reduction: the ray stays in the plane spanned by p and sd, and only
    // |q| matters for density, so a full 3-vector walk is unnecessary.
    const b = px * sd.x + py * sd.y + pz * sd.z;
    const c = px * px + py * py + pz * pz - RA * RA;
    const disc = b * b - c;
    const tTop = disc < 0 ? 0 : Math.max(-b + Math.sqrt(disc), 0);
    let od0 = 0, od1 = 0, od2 = 0, prev = 0;
    for (let i = 0; i < this.sunSteps; i++) {
      const x = (i + 1) / this.sunSteps;
      const t = tTop * x * x;
      const dt = t - prev;
      const tm = 0.5 * (t + prev);
      prev = t;
      const qx = px + sd.x * tm, qy = py + sd.y * tm, qz = pz + sd.z * tm;
      const h = Math.sqrt(qx * qx + qy * qy + qz * qz) - RG;
      const dr = Math.exp(-h / HR);
      const dm = Math.exp(-h / HM);
      const doz = Math.max(0, 1 - Math.abs(h - 25) / 15);
      od0 += (BR[0] * dr + BM_EXT * this.mieBoost * dm + BO[0] * doz) * dt;
      od1 += (BR[1] * dr + BM_EXT * this.mieBoost * dm + BO[1] * doz) * dt;
      od2 += (BR[2] * dr + BM_EXT * this.mieBoost * dm + BO[2] * doz) * dt;
    }
    out[0] = Math.exp(-od0) * vis;
    out[1] = Math.exp(-od1) * vis;
    out[2] = Math.exp(-od2) * vis;
  }

  /** Sky radiance along a unit direction, written into `out` (length 3). */
  radiance(dx: number, dy: number, dz: number, out: number[]): void {
    const oy = RG + this.camHeight;
    const tTop = sphereFar(0, oy, dx, dy, dz, RA);
    out[0] = out[1] = out[2] = 0;
    if (tTop <= 0) return;
    let tEnd = tTop;
    // ground hit
    const b = oy * dy;
    const c = oy * oy - RG * RG;
    const disc = b * b - c;
    if (disc >= 0) {
      const tg = -b - Math.sqrt(disc);
      if (tg > 0) tEnd = Math.min(tEnd, tg);
    }
    const sd = this.sunDir, md = this.moonDir;
    const mu = dx * sd.x + dy * sd.y + dz * sd.z;
    const muM = dx * md.x + dy * md.y + dz * md.z;
    const pr = (3 / (16 * Math.PI)) * (1 + mu * mu);
    const prM = (3 / (16 * Math.PI)) * (1 + muM * muM);
    const hg = (m: number, g: number) => {
      const g2 = g * g;
      const d = Math.max(1 + g2 - 2 * g * m, 1e-4);
      return (1 - g2) / (4 * Math.PI * d * Math.sqrt(d));
    };
    const pm = lerp(hg(mu, this.mieG), hg(mu, 0.955), 0.12);
    const pmM = hg(muM, this.mieG);

    let od0 = 0, od1 = 0, od2 = 0, prev = 0;
    let l0 = 0, l1 = 0, l2 = 0;
    const E = this.sunIrradiance;
    for (let i = 0; i < this.viewSteps; i++) {
      const x = (i + 1) / this.viewSteps;
      const t = tEnd * x * x;
      const dt = t - prev;
      const tm = 0.5 * (t + prev);
      prev = t;
      _p[0] = dx * tm;
      _p[1] = oy + dy * tm;
      _p[2] = dz * tm;
      const h = Math.sqrt(_p[0] * _p[0] + _p[1] * _p[1] + _p[2] * _p[2]) - RG;
      const dr = Math.exp(-h / HR);
      const dm = Math.exp(-h / HM) * this.mieBoost;
      const doz = Math.max(0, 1 - Math.abs(h - 25) / 15);
      const e0 = BR[0] * dr + BM_EXT * dm + BO[0] * doz;
      const e1 = BR[1] * dr + BM_EXT * dm + BO[1] * doz;
      const e2 = BR[2] * dr + BM_EXT * dm + BO[2] * doz;
      const t0 = Math.exp(-(od0 + e0 * dt * 0.5));
      const t1 = Math.exp(-(od1 + e1 * dt * 0.5));
      const t2 = Math.exp(-(od2 + e2 * dt * 0.5));
      od0 += e0 * dt; od1 += e1 * dt; od2 += e2 * dt;
      this.sunTransmittance(_p[0], _p[1], _p[2], _q);
      const sr0 = BR[0] * dr, sr1 = BR[1] * dr, sr2 = BR[2] * dr;
      const sm = BM * dm;
      // 1/4pi on the multiple-scattering term — keep in step with the GLSL.
      const ms = this.multiScatter * 0.0795775;
      l0 += ((sr0 * pr + sm * pm) * _q[0] + (sr0 + sm) * _q[0] * ms) * t0 * dt * E;
      l1 += ((sr1 * pr + sm * pm) * _q[1] + (sr1 + sm) * _q[1] * ms) * t1 * dt * E;
      l2 += ((sr2 * pr + sm * pm) * _q[2] + (sr2 + sm) * _q[2] * ms) * t2 * dt * E;
      l0 += (sr0 + sm) * t0 * dt * this.twilight[0];
      l1 += (sr1 + sm) * t1 * dt * this.twilight[1];
      l2 += (sr2 + sm) * t2 * dt * this.twilight[2];
      l0 += (sr0 * prM + sm * pmM) * t0 * dt * this.moonIrradiance[0];
      l1 += (sr1 * prM + sm * pmM) * t1 * dt * this.moonIrradiance[1];
      l2 += (sr2 * prM + sm * pmM) * t2 * dt * this.moonIrradiance[2];
    }
    out[0] = l0; out[1] = l1; out[2] = l2;
  }

  /** Convenience: luminance of the sky in a direction (Rec.709 weights). */
  luminance(dx: number, dy: number, dz: number): number {
    this.radiance(dx, dy, dz, _out);
    return 0.2126 * _out[0] + 0.7152 * _out[1] + 0.0722 * _out[2];
  }

  /** Transmittance of the whole atmosphere along the sun vector at ground level. */
  sunExtinction(out: number[]): void {
    this.sunTransmittance(0, RG + this.camHeight, 0, out);
  }

  /**
   * Fill the 4x3 aerial LUT: elevation bands {0, 6, 22, 90} degrees crossed with
   * azimuth bands {30, 90, 180} degrees from the sun. Values are clamped: the
   * aureole can reach 20+ and would blow distant terrain to white.
   */
  fillLUT(target: Float32Array): void {
    const sins = [0, 0.1045, 0.3746, 1];
    const AZ = [0.5236, 1.5708, Math.PI];
    const CAP = 3.5;
    const sd = this.sunDir;
    let hx = sd.x, hz = sd.z;
    const hl = Math.hypot(hx, hz);
    if (hl < 1e-4) { hx = 0; hz = 1; } else { hx /= hl; hz /= hl; }
    for (let e = 0; e < 4; e++) {
      const sy = sins[e];
      const cy = Math.sqrt(Math.max(0, 1 - sy * sy));
      for (let a = 0; a < 3; a++) {
        const ang = AZ[a];
        const ca = Math.cos(ang), sa = Math.sin(ang);
        // rotate the horizontal sun direction by `ang` about Y
        const dx = (hx * ca + hz * sa) * cy;
        const dz = (hz * ca - hx * sa) * cy;
        this.radiance(dx, sy, dz, _out);
        const i = (e * 3 + a) * 3;
        target[i] = Math.min(_out[0], CAP);
        target[i + 1] = Math.min(_out[1], CAP);
        target[i + 2] = Math.min(_out[2], CAP);
      }
    }
  }
}
