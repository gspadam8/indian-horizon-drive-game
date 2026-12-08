/**
 * roadMaterial — the tarmac, kerb and verge shaders.
 *
 * All three are `MeshStandardMaterial` extended through `onBeforeCompile`, so
 * cascaded shadows, IBL, fog, tone mapping and colour management all keep
 * working; only the surface-property blocks (albedo / roughness / normal / AO)
 * are replaced.
 *
 * The one idea everything else follows from: the ribbon's UV set is *physical*
 * (see the UV block at the top of RoadNetwork.ts) — u is the lateral position
 * normalised by half-width, v is arc length in metres. That lets the shader
 * place every feature analytically in metres:
 *
 *   • Road markings are signed-distance bands anti-aliased with fwidth, not
 *     texels. They stay razor sharp at 300 km/h and at 400 m, and they cost
 *     nothing to change. Each band also reports the coordinate frame OF THE
 *     LINE (u along, v across) so the thermoplastic map — glass beads, chipped
 *     edges, a worn centre — lands the way the library authored it.
 *   • Wheel paths, the oil strip, construction joints, repair patches, crack
 *     sealant and apex rubber are all functions of (metres across, metres
 *     along), so albedo and roughness vary *across* the road — which is the
 *     single thing that makes tarmac read as a used physical object rather
 *     than as a grey plane.
 *   • Water pools where water actually goes: the low side of the camber (from
 *     the banking attribute), the wheel-track depressions and the gutter.
 *     Inside a puddle the aggregate normal is suppressed almost to nothing,
 *     because a puddle is *flat* and that is what makes it read as water.
 *
 * Albedo is authored, not inherited: bitumen is 5–8 % linear and warm-neutral,
 * and the texture is renormalised into that band rather than being taken at
 * face value. A road that drifts brighter than the sky's ground bounce sets the
 * mood of the whole frame, and it sets it wrong.
 *
 * Shimmer control: the normal-map contribution and the high-frequency masks
 * fade out between uDetail.x and uDetail.y metres; whatever microdetail is lost
 * that way is added back as roughness (a Toksvig-style variance term) so the
 * distance can never sparkle; and every road texture is forced to 16x
 * anisotropy. A tarmac normal map that stays at full strength into the distance
 * is the classic WebGL-racer failure.
 */
import * as THREE from 'three';
import type { GameContext } from '../core/types';
import { textures } from '../core/Textures';

export interface RoadMaterials {
  road: THREE.MeshStandardMaterial;
  kerb: THREE.MeshStandardMaterial;
  verge: THREE.MeshStandardMaterial;
  setWetness(w: number): void;
  setTime(t: number): void;
  setDaylight(d: number): void;
  /** 1 on a permanent circuit: drops the centre line. See `uCircuit`. */
  setCircuit(on: boolean): void;
  /**
   * 1 on a STREET circuit (Monte Carlo). Additive on top of `setCircuit`:
   * a street venue keeps the circuit register (no centre line, edge lines,
   * start line and grid boxes stay) and layers the street differences on it —
   * a lighter, warmer public-road tarmac base and Monaco-pitch kerb stripes.
   * See `uStreet`. False on every shipped circuit, where the shader is
   * bit-identical to what it was.
   */
  setStreet(on: boolean): void;
  /**
   * Arc-length span [s0, s1] of the venue's COVERED element (the Monte Carlo
   * tunnel bore), in the same built metres the ribbon's v coordinate carries.
   * Never called on a venue without a covered span, so every shipped circuit
   * compiles and renders the exact shader it did (the bore block is behind an
   * `HD_BORE` define that only this call sets).
   *
   * What the bore register does, and why it lives in the ROAD shader:
   * frame 11 of pass 04 ("asphalt becomes dirt") was diagnosed in-page — the
   * street base albedo IS neutral (R/B 1.07) but the compiled tunnel flood
   * tint measured R/B = 4.65, and grey times that chroma is clay. The road
   * cannot move the light, so inside the bore it (a) retires the tan
   * silt/shoulder/crumble edge bands — a bore has bare concrete-gutter
   * shoulders, not soil wash — and (b) clamps the light-times-albedo product
   * by dividing a fraction of the flood tint's own chroma out of the albedo,
   * read from the live `hdFloodTint` uniform so the clamp weakens
   * automatically if the lighting side ever cools the lamps.
   */
  setBore(s0: number, s1: number): void;
  dispose(): void;
}

/** Matches MAX_BANK in RoadNetwork.ts — used to normalise the camber term. */
const MAX_BANK = (7 * Math.PI) / 180;

// ─────────────────────────────────────────────────────────── shared GLSL

/**
 * Cheap value noise. Coordinates are pre-scaled small on the way in: arc length
 * runs to ~10 000 m and a fract-based hash loses its mind above a few hundred.
 */
const NOISE = /* glsl */ `
float rdHash(vec2 p){
  p = fract(p * vec2(0.10312, 0.13217));
  p += dot(p, p + 31.4159);
  return fract(p.x * p.y * 95.4307);
}
float rdNoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rdHash(i), rdHash(i + vec2(1.0, 0.0)), f.x),
             mix(rdHash(i + vec2(0.0, 1.0)), rdHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float rdFbm(vec2 p){
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 4; i++) { s += a * rdNoise(p); p = p * 2.03 + 11.7; a *= 0.5; }
  return s;
}
/** Two-octave fbm. The tarmac shader runs a dozen noise lookups per pixel over
    most of the screen, so anything that does not need four octaves gets two. */
float rdFbm2(vec2 p){
  return 0.62 * rdNoise(p) + 0.38 * rdNoise(p * 2.17 + 9.3);
}
/** Anti-aliased coverage of |x| < hw, given the screen-space width of x.
    (Do not rename hw to "half" — that is a reserved word in GLSL ES.) */
float rdBand(float x, float hw, float w){
  return smoothstep(hw + w, hw - w, abs(x));
}
/** Coverage of a periodic dash: mark of length 'on' every 'period' metres. */
float rdDash(float x, float period, float on, float w){
  float f = abs(fract(x / period + 0.5) - 0.5) * period;
  return smoothstep(on * 0.5 + w, on * 0.5 - w, f);
}
/** Coverage of the span [a,b] in x. */
float rdSpan(float x, float a, float b, float w){
  return smoothstep(a - w, a + w, x) * smoothstep(b + w, b - w, x);
}
/**
 * Analytically pre-filtered gaussian band, for features narrower than a pixel.
 *
 * A tyre-polish ribbon is 35 cm wide and, four hundred metres down the road, a
 * long way under one pixel. Drawn as a hard band it either vanishes or fires on
 * and off between frames, which is what turned the wheel tracks into a razor
 * stripe pattern marching to the vanishing point. Convolving the gaussian with
 * the pixel footprint w widens sigma and drops the peak by the same factor, so
 * the band's total contribution is conserved: it fades and blurs into the
 * surface exactly the way the real thing does instead of aliasing.
 *
 * d is the signed distance from the band centre, in the same units as w.
 */
float rdTrack(float d, float sig, float w){
  float s2 = sig * sig + w * w * 2.0;
  return sig * inversesqrt(s2) * exp(-(d * d) / s2);
}
`;

/**
 * Force every road texture to full anisotropy — the main anti-shimmer lever.
 * The floor is 16, not the quality tier's value: the road is seen at a grazing
 * angle in every single frame of the game, and 16x is the one setting that
 * decides whether the lane markings resolve or turn into a sparkling razor.
 */
function sharpen(ctx: GameContext, ...maps: (THREE.Texture | null)[]): void {
  const max = ctx.renderer.capabilities.getMaxAnisotropy?.() ?? 8;
  const want = Math.min(max, Math.max(16, ctx.quality.anisotropy));
  for (const t of maps) {
    if (!t) continue;
    if (t.anisotropy < want) {
      t.anisotropy = want;
      t.needsUpdate = true;
    }
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
  }
}

/** A 1×1 white fallback so a missing library map never breaks a shader. */
let _white: THREE.Texture | null = null;
function white(): THREE.Texture {
  if (!_white) {
    const d = new Uint8Array([255, 255, 255, 255]);
    _white = new THREE.DataTexture(d, 1, 1);
    _white.needsUpdate = true;
  }
  return _white;
}
/** Flat tangent-space normal fallback. */
let _flat: THREE.Texture | null = null;
function flatNormal(): THREE.Texture {
  if (!_flat) {
    const d = new Uint8Array([128, 128, 255, 255]);
    _flat = new THREE.DataTexture(d, 1, 1);
    _flat.needsUpdate = true;
  }
  return _flat;
}

// ─────────────────────────────────────────────────────────── factory

export function createRoadMaterials(ctx: GameContext, length: number): RoadMaterials {
  const asphalt = textures.surface('asphalt');
  // NOTE: `asphaltWorn` is no longer requested. It was only ever the tarmac's
  // macro layer, and that layer is now procedural (see makeRoad) — it was
  // drawing 13 cm aggregate blobs because it sampled a stone texture over an
  // 8.4 m tile. Nothing else in the project asks for it, so dropping it also
  // saves a full 512² procedural asphalt build at boot.
  const kerbTex = textures.surface('kerb');
  const gravel = textures.surface('gravel');
  const grass = textures.surface('grass');
  const line = textures.surface('roadLine');

  sharpen(ctx, asphalt.map, asphalt.normalMap, asphalt.ormMap,
    kerbTex.map, kerbTex.normalMap, kerbTex.ormMap, gravel.map, gravel.normalMap,
    gravel.ormMap, grass.map, grass.normalMap, grass.ormMap, line.map);

  // Shared uniform objects — one write updates all three materials.
  const uWet = { value: 0 };
  const uTime = { value: 0 };
  const uDay = { value: 1 };
  const uLength = { value: length };
  // Detail fade window in metres. Tightened on low tiers so the mip pyramid
  // takes over sooner and the far road never sizzles.
  // Widened from [28,165] at 'high'. The aggregate that lives in this window is
  // now ±15 % contrast instead of near-full-range, so it can be carried much
  // further before it becomes a shimmer risk — and carrying it further is what
  // stops the road twenty metres ahead of the car from going to flat grey.
  const fade: Record<string, [number, number]> = {
    low: [18, 90], medium: [26, 140], high: [36, 200], ultra: [44, 250],
  };
  const uDetail = { value: new THREE.Vector2(...(fade[ctx.quality.tier] ?? fade.high)) };
  /**
   * 1 on a permanent circuit, 0 on a closed public road.
   *
   * The player, on the F1 layouts: "the road in a f1 circuit doesn't have
   * markings in the center to separate lanes". He is right, and it is not a
   * detail — a centre line is the single most road-like thing in the frame. A
   * circuit is one carriageway with no lanes in it: white edge lines stay
   * (they are how the eye reads the track's width, and a real circuit paints
   * them), the centre dashes and the double-solid corner treatment go.
   *
   * Set from the venue profile in `RoadNetwork`, so it follows the layout
   * rather than being another id list to keep in sync.
   */
  const uCircuit = { value: 0 };
  /**
   * 1 on a STREET circuit, 0 everywhere else — the third surface register,
   * riding on top of `uCircuit` (a street venue sets both).
   *
   * What it moves, and only this: (a) the tarmac base albedo, from the 4.8 %
   * circuit black to a warmer ~7.3 % linear public-road bitumen — a street
   * circuit races on the town's own tarmac, laid for buses and taxis and
   * bleached by a decade of Mediterranean sun, not on fresh racing surface;
   * (b) the kerb stripe pitch, 1.4 m → 1.0 m, which is the short Monaco unit.
   * Everything gated on `uCircuit` keeps working unchanged: no centre line,
   * edge lines / start line / grid boxes stay. At 0 every mix() below returns
   * its first argument exactly, so the four shipped circuits render the same
   * pixels they did.
   */
  const uStreet = { value: 0 };
  /**
   * (s0, s1, strength, unused) of the covered span in built arc-length metres.
   * strength stays 0 (and HD_BORE is never defined) unless `setBore` is
   * called, which only the venue with a 'Tunnel' element does — so the bore
   * register is provably inert on every incumbent. See `setBore` on the
   * interface for what it moves and the in-page measurements behind it.
   */
  const uBore = { value: new THREE.Vector4(0, 0, 0, 0) };

  const common = { uWet, uTime, uDay, uLength, uDetail, uCircuit, uStreet, uBore };

  const road = makeRoad(asphalt, line, common);
  const kerb = makeKerb(kerbTex, common);
  const verge = makeVerge(gravel, grass, common);

  return {
    road, kerb, verge,
    setCircuit(on) { uCircuit.value = on ? 1 : 0; },
    setStreet(on) { uStreet.value = on ? 1 : 0; },
    setBore(s0, s1) {
      uBore.value.set(s0, s1, 1, 0);
      // Compile the bore block in — on the tarmac AND the verge (the verge
      // ribbon runs through the bore too, and its warm hardcore/soil albedo
      // was the dark clay band at the armco base in frame 11). The block
      // reads `hdFloodTint`, which only exists when Environment's floodlight
      // patch is present — and the one venue with a covered span is the
      // always-on flood venue, so the declaration is guaranteed on exactly
      // the programs that define HD_BORE. Called before first render
      // (RoadNetwork constructor), so this is not a mid-session recompile.
      (road.defines ??= {}).HD_BORE = 1;
      road.needsUpdate = true;
      (verge.defines ??= {}).HD_BORE = 1;
      verge.needsUpdate = true;
    },
    setWetness(w) { uWet.value = w; },
    setTime(t) { uTime.value = t; },
    setDaylight(d) { uDay.value = d; },
    dispose() {
      road.dispose(); kerb.dispose(); verge.dispose();
      // library textures are shared and owned by the texture library
    },
  };
}

type Common = {
  uWet: { value: number };
  uTime: { value: number };
  uDay: { value: number };
  uLength: { value: number };
  uDetail: { value: THREE.Vector2 };
  uCircuit: { value: number };
  uStreet: { value: number };
  uBore: { value: THREE.Vector4 };
};

/** Vertex-shader boilerplate shared by all three ribbons. */
function vertexPatch(shader: THREE.WebGLProgramParametersWithUniforms, decl: string, body: string): void {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${decl}`)
    .replace(
      'vViewPosition = - mvPosition.xyz;',
      `vViewPosition = - mvPosition.xyz;\n  vRDist = -mvPosition.z;\n${body}`,
    );
}

// ─────────────────────────────────────────────────────────── tarmac

/**
 * Tarmac.
 *
 * Three ideas carry this shader:
 *
 * 1. **The albedo level AND its contrast are authored, never inherited.**
 *    Bitumen is one of the darkest surfaces outdoors — this road runs at 4.8 %
 *    linear, warm-neutral. The library's asphalt map supplies the *variation*
 *    and it is folded in as a bounded ±15 % deviation around that level, not as
 *    a multiplicative gain, so neither texture drift nor a bright chipping can
 *    drag the road up into concrete territory. (It could before: the two
 *    renormalisation terms this replaces multiplied out to ~2.4× and the road
 *    measured *brighter* than the dirt verge beside it.)
 * 2. **One aggregate layer plus procedural blotching, with a two-octave domain
 *    warp.** Albedo, ORM and the normal map all read the same library tile, at
 *    three fine rates — 0.894 / 0.689 / 0.808 m, each an exact divisor of
 *    UV_SUPERTILE — which puts the coarse chipping at 14.0 / 10.8 / 12.6 mm,
 *    the size a real dense-graded surface has. Everything above that comes from
 *    procedural noise at ~7 m and ~20 m rather than from a second texture
 *    lookup: age blotching in albedo, and the same field driving roughness so
 *    the carriageway keeps its gloss variation. No rate is allowed between
 *    1.2 m and 4.7 m, because a tiled rate radiates a harmonic ladder and that
 *    window is where the eye reads it as bands crossing the road (see the tile
 *    block in makeRoad). The old macro layer sampled a *stone* texture over an
 *    8.4 m tile and therefore drew 13 cm blobs. On top of all of it the UV is
 *    warped by a 24 m octave and a 1.8 m octave, and it is the second that
 *    shears the repeat so it can never phase-lock into a marching lattice.
 * 3. **Every feature is a function of (metres across, metres along).** Wheel
 *    paths, construction joints, repair rectangles, crack sealant and all the
 *    paint are analytic bands anti-aliased with fwidth. They stay sharp at
 *    300 km/h and cost no texture memory. Sub-pixel features (the wheel tracks)
 *    go through `rdTrack`, which convolves the band with the pixel footprint so
 *    it blurs and fades instead of aliasing.
 *
 * Longitudinal-stripe budget — this surface gets FOUR bands across it and no
 * more: two wheel tracks per lane, at the 1.6 m track of a car, gaussian and
 * wandering. The last pass ran ten to fourteen (four lane bands, two racing
 * line, two oil strips, two off-centre paving joints), all hard-edged and all
 * at constant intensity to the vanishing point, and the review read them as
 * plough furrows. The single longitudinal paving joint a two-lane road really
 * has now sits on the centreline under the paint, where it belongs.
 *
 * Construction joints are DARK and MATTE. They used to be glossier than the
 * aggregate around them, which at a grazing sun angle lit a bright bar straight
 * across the carriageway with a specular spike on it.
 *
 * Shimmer control: the normal-map contribution and every high-frequency mask
 * fade out between uDetail.x and uDetail.y metres, and whatever microdetail is
 * lost that way is put back as roughness (a Toksvig-style variance term) so the
 * far road cannot sparkle. Every road texture is forced to 16x anisotropy.
 */
function makeRoad(
  asphalt: ReturnType<typeof textures.surface>,
  line: ReturnType<typeof textures.surface>,
  c: Common,
): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 1,
    metalness: 0,
    // No material dithering. Three's dither stamps an ordered noise pattern
    // over exactly the mid-dark values this surface lives in, and the road is
    // most of the screen — it was a measurable part of the full-frame noise the
    // review flagged. Banding is the post chain's job, at post amplitude.
    dithering: false,
  });
  m.name = 'tarmac';
  // The key must fork when HD_BORE is compiled in, or the venue would reuse an
  // incumbent's cached bore-less program (and vice versa).
  m.customProgramCacheKey = () => (m.defines?.HD_BORE ? 'hd-road-tarmac|bore' : 'hd-road-tarmac');

  const uAlbedo = { value: asphalt.map ?? white() };
  const uOrm = { value: asphalt.ormMap ?? white() };
  const uNormal = { value: asphalt.normalMap ?? flatNormal() };
  const uLine = { value: line.map ?? white() };
  /**
   * THREE decoupled sampling rates of the same library tile, and all three of
   * them FINE. This is the fix for the transverse banding the review measured
   * at 3.0 m, and it keeps the fix for the "perfectly axis-aligned grid of soft
   * pale oval blobs, 25–40 cm, evenly spaced with no jitter" of pass 03.
   *
   * The library authors asphalt over a 4 m tile containing four decades:
   *
   *     coarse Worley   64 cells    → 6.25 cm   the chippings
   *     fine Worley    152 cells    → 2.6  cm   the grading
   *     micro fbm      240 cells    → 1.7  cm   the filler
   *     macro fbm    freq 3 and 7   → 1.33 m and 0.57 m   binder / age / tar
   *
   * Those four scale together, so no single rate serves both ends of it: a rate
   * that puts the chipping at a real 12 mm puts the macro band at ~0.3 m, and a
   * rate that puts the macro band at a plausible 1.2 m puts the "chipping" at
   * 5.5 cm. The previous pass chose the second and paid for it. MACRO_TILE =
   * 42/12 laid albedo AND ORM on an exact 3.5 m lattice — and a tiled texture
   * radiates a whole harmonic ladder, a 3.5 m fundamental with an exact 1.75 m
   * second harmonic, which is a signature value noise cannot produce. Modelled
   * on the shipped shader against the real library maps, that ladder put 1.27 %
   * of the road level (roughness; 0.44 % albedo, 0.38 % AO) into the 1.2–4.7 m
   * band, and the frames show the same pair: 3.5 m at 1.06 %, 1.8 m at 1.42 %.
   * Roughness dominates because under hard light it moves luminance more than
   * albedo does.
   *
   * Every tile between ~1.2 m and ~4.7 m puts its own fundamental in that band,
   * and every tile above ~3.5 m puts the library's macro band there instead.
   * The only safe window is BELOW it: at a tile ≤ 1.2 m the whole ladder
   * (T, T/2, T/3 …) falls under 1.2 m, where the eye reads texture rather than
   * banding. So the three roles get three fine rates, and deliberately not the
   * same one:
   *
   *   ALB_TILE 42/47 = 0.894 m → albedo.  14.0 mm chipping, macro band 0.30 m
   *   ORM_TILE 42/61 = 0.689 m → AO + roughness. 10.8 mm chip, macro 0.23 m
   *   AGG_TILE 42/52 = 0.808 m → normal map, unchanged. 12.6 mm chipping
   *
   * All three chippings land in the 10–14 mm a real dense-graded surface has,
   * so colour, cavity shading, gloss and relief now vary at one physical grain
   * size. Three different denominators means the three lattices never coincide,
   * and that coincidence is exactly what made pass 03's grid legible: albedo,
   * AO, roughness and relief all repeating on one 0.808 m lattice, in phase,
   * under a single 24 m warp octave that translates a lattice without deforming
   * it. What actually breaks a lattice is the SECOND warp octave (1.8 m, about
   * two tiles across): it shears neighbouring cells apart by a third to a half
   * of a cell, and it is applied to all three rates now, at three amplitudes.
   * Measured as the prominence of the tile fundamental and of its exact half
   * period over the local spectral floor, along the road and across it: 2.4–4.8x
   * as shipped, 3–6x at pass 03's single-octave 0.808 m, against 0.9–1.7x here
   * at every point of the lap — no line left to find.
   *
   * Rotating the lattice off the road axis was tried and rejected. Seam
   * exactness needs a Pythagorean (a, b) with the tile at 42/hypot(a, b); the
   * transverse fundamental then beats ALONG the road at 42/a metres, and for
   * every triple whose tile is small enough that lands straight back inside
   * 1.2–4.7 m. Axis-aligned is optimal here precisely because the transverse
   * lattice direction then contributes nothing to the along-road spectrum.
   *
   * Every denominator divides UV_SUPERTILE (42 m) exactly; any rate that does
   * not shows as a seam where a chunk's texture-space origin steps (see
   * UV_SUPERTILE in RoadNetwork.ts). Texture fetch count is unchanged — three
   * fetches, three coordinate sets — and both warp octaves were already being
   * computed for the normal map.
   */
  const AGG_TILE = 42 / 52;
  const ALB_TILE = 42 / 47;
  const ORM_TILE = 42 / 61;
  const uTile = { value: new THREE.Vector4(AGG_TILE, line.tileMetres || 1, ALB_TILE, ORM_TILE) };

  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, c, { uAlbedo, uOrm, uNormal, uLine, uTile });

    vertexPatch(
      shader,
      /* glsl */ `
        attribute vec4 aRoad;
        attribute vec3 aAlong;
        attribute vec2 aMark;
        attribute float aTexS;
        varying vec2 vRUv;
        varying vec4 vRoad;
        varying vec3 vAlong;
        varying vec2 vMark;
        varying float vTexS;
        varying float vRDist;
      `,
      /* glsl */ `
        vRUv = uv;
        vRoad = aRoad;
        vAlong = normalize(mat3(modelMatrix) * aAlong);
        vMark = aMark;
        vTexS = aTexS;
      `,
    );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        uniform sampler2D uAlbedo, uOrm, uNormal, uLine;
        uniform vec4 uTile;
        uniform vec2 uDetail;
        uniform float uWet, uTime, uDay, uLength, uCircuit, uStreet;
        uniform vec4 uBore;
        varying vec2 vRUv;
        varying vec4 vRoad;
        varying vec3 vAlong;
        varying vec2 vMark;
        varying float vTexS;
        varying float vRDist;
        ${NOISE}
        /* Keep the strongest marking AND the coordinate frame of the line it
           came from: u runs along the line, v across its width, which is the
           convention the thermoplastic texture was authored in. */
        void rdMark(float cov, float uu, float vv, inout float pk, inout float pku, inout float pkv){
          if (cov > pk) { pk = cov; pku = uu; pkv = vv; }
        }
        `,
      )
      // ── surface evaluation ────────────────────────────────────────────────
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
        float rdHW     = vRoad.x;
        float rdAcross = vRUv.x * rdHW;          // metres from the centreline, + = right
        float rdAlong  = vRUv.y;                 // metres along the lap
        float rdCurv   = vRoad.y;
        float rdBank   = vRoad.z;
        float rdRubber = vRoad.w;
        float wAcross  = fwidth(rdAcross) * 0.8 + 1e-5;
        float wAlong   = fwidth(rdAlong)  * 0.8 + 1e-5;
        float rdDetail = 1.0 - smoothstep(uDetail.x, uDetail.y, vRDist);

        // ── the bore register: 1 inside the covered span, feathered ~12 m
        //    through each portal so nothing steps. Compiled in only where
        //    setBore ran (the venue with a 'Tunnel' element); everywhere else
        //    the constant 0 folds every use below into the shipped expression.
        float bore = 0.0;
        #ifdef HD_BORE
        bore = uBore.z * smoothstep(uBore.x - 14.0, uBore.x + 10.0, rdAlong)
             * (1.0 - smoothstep(uBore.y - 10.0, uBore.y + 14.0, rdAlong));
        #endif

        // ── the tarmac edge is broken, not sawn. Wobbling the shoulder
        //    threshold in metres is what stops the road from ending on a
        //    mathematically perfect offset from the centreline.
        float sideId = vRUv.x > 0.0 ? 3.7 : 91.3;
        float edgeWob = (rdNoise(vec2(rdAlong * 0.09, sideId)) - 0.5) * 0.22
                      + (rdNoise(vec2(rdAlong * 1.30, sideId + 5.0)) - 0.5) * 0.08;
        float edgeU = 1.0 + edgeWob / rdHW;
        float rdShoulder = smoothstep(edgeU - 0.004, edgeU + 0.010, abs(vRUv.x));
        float onTarmac = 1.0 - rdShoulder;
        float toEdge = rdHW * (edgeU - abs(vRUv.x));   // metres to the tarmac edge

        // ── ONE asphalt layer plus procedural low-frequency age blotching.
        //    vTexS is arc length reduced modulo the supertile (see
        //    UV_SUPERTILE in RoadNetwork.ts) — absolute arc length would hand
        //    the sampler an 8 000-repeat coordinate and quantise the aggregate
        //    to whole texels on the far half of the lap. The warp is driven
        //    from the ABSOLUTE coordinate so it stays continuous across chunks,
        //    and so is the blotching, for the same reason.
        vec2 rdP = vec2(rdAcross, rdAlong);
        vec2 rdT = vec2(rdAcross, vTexS);
        // Two warp octaves, not one, and BOTH on every rate. A single ~24 m
        // octave translates the whole lattice without deforming it, so locally
        // the grid is still a grid — it hid nothing, which is why pass 03's
        // repeat was legible under one. The second octave has a ~1.8 m
        // wavelength, about two tiles across, and its gradient displaces
        // neighbouring cells relative to each other by a third to a half of a
        // cell: that is what actually shears a repeat apart. The three
        // amplitudes differ so the three lattices also drift out of phase with
        // each other. Both fields are computed once and used three times.
        vec2 warp = vec2(rdNoise(rdP * 0.042 + 17.3), rdNoise(rdP * 0.042 + 71.9)) - 0.5;
        vec2 warpHi = vec2(rdNoise(rdP * 0.55 + 3.1), rdNoise(rdP * 0.55 + 61.7)) - 0.5;
        // warpHi on the normal rate 0.34 → 0.46: pass 09 still found "a faint
        // regular crosshatch/grid pattern in the sunlit band" where grazing
        // light reads the normal lattice; ±0.23 m of 1.8 m shear puts adjacent
        // cells more than a quarter-cell out of register, which was measured
        // (tile-fundamental prominence) as the threshold where the line
        // disappears into the spectral floor.
        vec2 pAgg = (rdT + warp * 0.90 + warpHi * 0.46) / uTile.x;
        vec2 pAlb = (rdT + warp * 1.10 + warpHi * 0.45) / uTile.z;
        vec2 pOrm = (rdT + warp * 0.85 + warpHi * 0.50) / uTile.w;
        vec3 albA = texture2D(uAlbedo, pAlb).rgb;
        vec3 ormA = texture2D(uOrm, pOrm).rgb;

        // ── albedo is AUTHORED, and its CONTRAST is authored too.
        //
        //    Bitumen is one of the darkest surfaces outdoors. The base level
        //    here is ~4.8 % linear (sRGB ≈ #2d2c2a) — the review measured the
        //    road as *brighter* than the dry dirt verge beside it, which is
        //    backwards by a factor of four and is why the whole frame read as a
        //    concrete apron.
        //
        //    The level was being lifted by the two renormalisations this
        //    replaces: clamp(aggL * 18.0, 0.22, 3.4) assumed the library map
        //    averaged 5.5 % linear when it actually averages ~8 %, and the
        //    macro layer's 0.52 + 0.48 * macroL averaged ~1.24 on top of
        //    that. Between them the road ran at roughly 2.4x its authored
        //    albedo, and the quartz chippings — which the map takes to 20 %
        //    linear — hit 3.4x and became the white salt-and-pepper flecks.
        //
        //    Both terms are now expressed as a bounded DEVIATION around unity
        //    rather than as a gain, so neither can move the mean at all:
        //    aggregate is ±15 %, age blotching is ±14 %.
        float aggL = dot(albA, vec3(0.3333));
        vec3 aggTint = albA / max(aggL, 1e-4);
        // 0.135, down from 0.155, with the difference moved into the blotch term.
        // Both terms are ±15 %-class modulations, but this one rides on a TILED
        // texture and blotch does not, so shifting energy from the first to the
        // second keeps the same surface variation while taking amplitude out of
        // the only part of it that can repeat.
        // 0.135 -> 0.105 and the positive clamp 1.7 -> 1.3: at noon the pale
        // extreme of this term sat ~23 % over base and the carriageway read as
        // stamped speckle patches (pass-10 "dot/checker micro-pattern",
        // re-confirmed 1:1 in shots/imp-base/03). The dark half is untouched -
        // binder-dark variation is what tarmac actually has.
        float lvl = 1.0 + clamp(aggL * 13.0 - 1.0, -0.9, 1.3) * 0.105;
        lvl = mix(1.0, lvl, 0.35 + 0.65 * rdDetail);   // the far road goes smooth
        // Two octaves of blotching. This is the layer that keeps the fine
        // aggregate from degrading into uniform sandpaper: without a scale
        // between the 12 mm chipping and the 60 m repair patch there is nothing
        // for the eye to read the surface at arm's length. It now carries the
        // metre scale for ROUGHNESS as well as for albedo (see rough, below),
        // which is the job the library's macro band used to do badly — the
        // whole point being that this field does not repeat, so no amount of
        // amplitude in it can put a line in the spectrum.
        //
        // THE FREQUENCY PAIR IS (ACROSS, ALONG), because rdP is
        // (rdAcross, rdAlong) — and feature length is 1/frequency, so the pair
        // is read backwards from how it looks. It used to be vec2(0.14, 0.25)
        // and vec2(0.05, 0.077), i.e. 7.1 m across x 4.0 m along and 20 m
        // across x 13 m along: every blob 1.8x LONGER ACROSS the carriageway
        // than along it. A directional variogram of this layer IN ISOLATION
        // (not folded into the combined field, where the isotropic fine
        // aggregate dominates the RMS and dilutes it) puts its long axis at
        // 90 deg — dead transverse — with an anisotropy of 1.83, against 1.10
        // for an isotropic control and 15.0 for a pure 45 deg sine on the same
        // scale. Soft blobs stretched across the road are soft bands crossing
        // the road, which is the one thing this layer must not draw.
        //
        // Swapping the two components elongates them ALONG the road instead:
        // 4.0 m across x 7.1 m along, and 13 m x 20 m. Re-measured, the long
        // axis is 5 deg (longitudinal) at 1.73, and the layer keeps its job —
        // full-field RMS 5.10 % against 5.23 % before, all of it still between
        // the 12 mm chipping and the 60 m patch. It is also what a real road
        // does: paving passes, binder migration, traffic polish and ageing all
        // run longitudinally. Same two lookups, same amplitude, no pixel cost.
        // DE-GRIDDED this pass. Value noise puts its extrema on the integer
        // lattice of its own domain, so two axis-aligned octaves produced a
        // quasi-regular grid of pale blobs marching down the carriageway —
        // the "repeating leopard-print splotch pattern... tiled in a visible
        // grid" the pass-09 review traced through shots 06, 08, 09 and 10.
        // Each octave's domain is now rotated (18° and −14° — small enough
        // that the layer's deliberate LONGITUDINAL elongation survives, see
        // the paragraph above, but the two lattices are skew to each other
        // and to the road axis) and sheared by the 24 m warp field that is
        // already computed above; a rotated, translated and sheared lattice
        // has no row for the eye to lock onto. Same two lookups, two mat2
        // multiplies of extra ALU, no new fetches.
        vec2 bpA = mat2(0.951, -0.309, 0.309, 0.951) * (rdP * vec2(0.25, 0.14)) + warp * 0.85 + 5.7;
        vec2 bpB = mat2(0.970, 0.242, -0.242, 0.970) * (rdP * vec2(0.077, 0.05)) - warp * 0.45 + 31.0;
        float blotch = 0.58 * rdNoise(bpA) + 0.42 * rdNoise(bpB);
        // aggTint 0.60 -> 0.45: the per-chip colour contrast of the library
        // map was the remaining half of the noon speckle once lvl and blotch
        // came down - quartz chips reading as pale dots under hard light.
        // ── the street register moves the LEVEL, nothing else. A street
        //    circuit runs on the town's public tarmac: older, chip-polished,
        //    sun-bleached, so it sits a stop and a half above circuit black —
        //    ~7.3 % linear, warm — while every deviation term (aggregate,
        //    blotch, wear) still works on the authored-not-inherited rule.
        //    Expressed as a different BASE, never as a gain on the library
        //    map, for exactly the reason the block above documents: a gain is
        //    what blew the quartz chippings out to salt-and-pepper. At
        //    uStreet = 0 the mix returns the circuit constant exactly.
        //    STREET CHROMA, round 3: the level stays (~7.3 % linear) but the
        //    warmth comes OUT. The old street base carried an R/B ratio of
        //    1.21, and albedo warmth is MULTIPLICATIVE with light warmth: in
        //    the tunnel the sodium flood (~3000 K, R/B ≈ 2) times a warm base
        //    compounded to R/B ≈ 2.4 and the bore's carriageway rendered
        //    clay-brown — the round-2 materials critic read it as a gravel
        //    rally stage. Asphalt albedo is near-neutral grey whether it is
        //    circuit-fresh or sun-bleached; the warmth of a street at golden
        //    hour and of the bore under sodium must come from the LIGHT.
        //    R/B is now 1.07 (a whisper of bleached-binder warmth), so the
        //    bore reads as grey asphalt under warm lamps, identical in albedo
        //    to the exterior — which is exactly what it is built from.
        vec3 rdBase = mix(vec3(0.0500, 0.0475, 0.0445),
                          vec3(0.0752, 0.0740, 0.0703), uStreet);
        vec3 alb = rdBase * mix(vec3(1.0), aggTint, 0.45)
                 * lvl * (0.89 + 0.22 * blotch);
        // Dry dense-graded asphalt is ~0.75 rough. The library's roughness map
        // has real range (matte stone 0.88, bled binder 0.5, oil film 0.3) and
        // that range is what sells a wet road, so it is blended in rather than
        // taken at face value. The 0.55 weight is deliberately unchanged: this
        // is the channel that carries the wet look, and flattening it is the
        // one thing that would cost more than the banding did.
        //
        // What DOES change is where roughness gets its metre-scale variation
        // from. It used to come from the library's macro band, and on a 3.5 m
        // tile that band arrived as a 1.75 m periodic ripple — 1.27 % of level
        // in the 1.2–4.7 m window, the single largest contributor to the
        // banding. On a 0.689 m tile that band is 0.23 m mottle instead, which
        // leaves nothing between the aggregate and the 60 m repair patch, and a
        // road with no roughness variation across the carriageway stops reading
        // as a used physical object. So the metre scale is taken over by the
        // procedural blotching, which is non-repeating, longitudinally
        // elongated and already computed above: dark binder-rich ground is
        // smoother, pale stone-rich ground is rougher, which is the same
        // correlation the library bakes into its own tar band. Free — one
        // multiply-add on a value that exists.
        // Blotch drive on roughness trimmed 0.14 → 0.11 with the de-gridding:
        // under grazing sun the roughness channel moves luminance more than
        // albedo does, so it was the main amplifier of the blob grid.
        // ORM mix 0.55 -> 0.45: under a noon sun the roughness range is what
        // moves luminance hardest (the project's own banding lesson), and the
        // per-chip gloss spots were reading as bright speckle. The wet-look
        // range survives - 0.45 still spans matte stone to bled binder.
        float rough = clamp(mix(0.78, ormA.g, 0.45) + (blotch - 0.5) * 0.11, 0.38, 0.96);
        float ao = mix(1.0, ormA.r, 0.85);

        // ── wear. FOUR polished wheel paths and no more: two per lane at the
        //    1.6 m track of a car, gaussian-profiled, wandering laterally and
        //    in intensity along the lap.
        //
        //    What used to be here was four hard-edged lane bands, two racing-
        //    line bands, two oil strips and two off-centre longitudinal joints
        //    — ten to fourteen stripes of constant intensity running unbroken
        //    to the vanishing point, which read as ploughed furrows. Polish is
        //    expressed primarily as a ROUGHNESS delta (0.78 down to 0.30) with
        //    only a 10 % albedo darkening: a tyre burnishes tarmac smooth, it
        //    does not paint it, and the roughness contrast is what makes the
        //    tracks appear and disappear as the sun angle changes.
        float laneC = rdHW * 0.5;
        float wobA = (rdNoise(vec2(rdAlong * 0.066, 4.3)) - 0.5) * 0.34;
        float wobB = (rdNoise(vec2(rdAlong * 0.066, 27.1)) - 0.5) * 0.34;
        float ampA = 0.50 + 0.50 * rdNoise(vec2(rdAlong * 0.040, 12.9));
        float ampB = 0.50 + 0.50 * rdNoise(vec2(rdAlong * 0.040, 45.2));
        float trkSig = 0.175;
        float trR = max(rdTrack(rdAcross - (laneC - 0.80) - wobA, trkSig, wAcross),
                        rdTrack(rdAcross - (laneC + 0.80) - wobA, trkSig, wAcross)) * ampA;
        float trL = max(rdTrack(rdAcross + (laneC - 0.80) - wobB, trkSig, wAcross),
                        rdTrack(rdAcross + (laneC + 0.80) - wobB, trkSig, wAcross)) * ampB;
        float track = max(trR, trL) * onTarmac;
        alb *= mix(1.0, 0.90, track);
        rough = mix(rough, 0.30, track * 0.88);

        // dropped rubber on the racing line through a corner — same machinery,
        // no new stripe: it rides on top of the tracks rather than beside them
        float apexShift = clamp(rdCurv * 900.0, -0.45, 0.45) * rdHW;
        // On the STREET venue the pair sits at a car's true half-track
        // (±0.80 m = 1.6 m apart) and each band tightens to a ~0.35 m ribbon
        // (sigma 0.16): the round-2 fx critique read the old ±0.55 m sigma-0.30
        // pair as one smeared stripe rather than two tyres. Intensity also
        // wanders along the lap so the bands breathe instead of running at
        // constant strength to the vanishing point, and they print darker —
        // laid rubber on pale public tarmac has more contrast than on circuit
        // black. At uStreet = 0 every mix returns the shipped constant.
        float rlAxle = mix(0.55, 0.80, uStreet);
        float rlSig = mix(0.30, 0.16, uStreet);
        float rl = max(rdTrack(rdAcross - apexShift - rlAxle, rlSig, wAcross),
                       rdTrack(rdAcross - apexShift + rlAxle, rlSig, wAcross));
        float rlPatch = mix(1.0, 0.55 + 0.45 * rdNoise(vec2(rdAlong * 0.055, 7.7)), uStreet);
        float rub = rdRubber * rl * onTarmac * rlPatch;
        alb *= mix(1.0, mix(0.74, 0.58, uStreet), rub * 0.85);
        rough = mix(rough, 0.36, rub * 0.7);

        // ── construction joints. Dark, matte, slightly sunken. Transverse
        //    paving joints every ~4.6 m with a jittered phase, plus the single
        //    longitudinal joint a two-lane road actually has: one, on the
        //    centreline, where the two paving passes meet. It sits under the
        //    centre line marking and only shows in the gaps between dashes,
        //    which is exactly where a real one shows.
        //    Both are toned down hard from the last pass: the review found "a
        //    horizontal brightness step across the road in 01 and 10, and a thin
        //    hard longitudinal dark line in 03". A 5 cm transverse joint at 0.72
        //    albedo every 4.6 m and a 7 cm centreline joint at 0.80 are exactly
        //    those two artefacts — real ones, but at twice the contrast a
        //    photographed road shows and therefore read as authoring error. The
        //    joint is now a 0.90/0.88 modulation, and the longitudinal one is
        //    also gated on the transverse position of the paint so it only shows
        //    in the dash gaps, where a real paving joint shows.
        float jit = rdHash(vec2(floor(rdAlong / 4.6), 3.0));
        float latSeam = rdDash(rdAlong + jit * 1.7, 4.6, 0.05, wAlong);
        float lonWob = (rdNoise(vec2(rdAlong * 0.02, 2.1)) - 0.5) * 0.14;
        float lonSeam = rdBand(rdAcross - lonWob, 0.030, wAcross);
        float seam = max(latSeam * 0.42, lonSeam * 0.50) * onTarmac * rdDetail;
        alb *= mix(1.0, 0.88, seam);
        rough = mix(rough, 0.88, seam * 0.7);

        // ── resurfacing patches: hard-edged rectangles of a greyer mix, ~1/60 m
        float rcell = floor(rdAlong / 61.0);
        float rh1 = rdHash(vec2(rcell, 11.0));
        float rh2 = rdHash(vec2(rcell, 27.0));
        float rh3 = rdHash(vec2(rcell, 43.0));
        float rl0 = rdAlong - rcell * 61.0;
        float r0 = 5.0 + rh3 * 34.0;
        // Edges FEATHERED IN METRES, not pixels: at 6x the pixel footprint the
        // boundary was still a hard decal line from any distance where the
        // footprint is small — pass 09 measured "a large light-gray
        // rectangular patch... with hard decal-like edges" under the car. A
        // poured repair joint blurs over tens of centimetres, so the feather
        // is now 0.35 m along and 0.25 m across, plus the pixel term, and the
        // interior is ragged by the (non-repeating) blotch field so the patch
        // ages unevenly instead of reading as one stamped value.
        float rep = step(0.52, rh1)
                  * rdSpan(rl0, r0, r0 + 2.4 + rh3 * 6.0, wAlong * 6.0 + 0.35)
                  * rdBand(rdAcross - (rh2 * 2.0 - 1.0) * rdHW * 0.50, 0.55 + rh2 * 1.15, wAcross * 4.0 + 0.25)
                  * onTarmac;
        rep *= 0.55 + 0.45 * blotch;
        // A fresh patch is darker than the oxidised road around it — and
        // MATTE. It used to go GLOSSIER than the aggregate (0.70 against a
        // ~0.78 base), so under an open sky the patch reflected more sky than
        // the road beside it and rendered LIGHT grey despite its darker
        // albedo — the whole reason the review saw a pale rectangle. Fresh
        // dense-graded bitumen is duller than polished old surface: 0.86.
        alb = mix(alb, alb * vec3(0.86, 0.855, 0.845), rep * 0.85);
        rough = mix(rough, 0.86, rep * 0.8);

        // ── crack sealant: a meandering bitumen bead, ~1 per 40 m
        float scell = floor(rdAlong / 39.0);
        float sh1 = rdHash(vec2(scell, 7.0));
        float sh2 = rdHash(vec2(scell, 19.0));
        float sl0 = rdAlong - scell * 39.0;
        float wig = sin(rdAlong * 0.50 + sh2 * 6.2832) * 0.95
                  + sin(rdAlong * 1.70 + sh1 * 6.2832) * 0.30;
        float sealX = (sh1 * 2.0 - 1.0) * rdHW * 0.55 + wig;
        // NOT on the street venue. A 7 cm meandering near-black bead is right
        // for a cracked rural road, but on Monte Carlo's carriageway the
        // round-2 fx critique read it 1:1 as "thin wandering squiggle lines
        // that loop back on themselves... a dropped cable on the track" (03,
        // 11) — and a resurfaced-every-season street circuit has no sealant
        // snakes anyway. At uStreet = 0 the factor is exactly 1.
        float seal = step(0.45, sh2)
                   * rdSpan(sl0, 2.0, 12.0 + sh1 * 18.0, wAlong)
                   * rdBand(rdAcross - sealX, 0.035, wAcross) * onTarmac * rdDetail
                   * (1.0 - uStreet);
        alb = mix(alb, vec3(0.021, 0.020, 0.020), seal * 0.9);
        rough = mix(rough, 0.60, seal * 0.9);

        // ── the 20-40 cm zone that bonds the road to the world: crumbling
        //    asphalt, silt washed in off the shoulder, runoff staining at the
        //    very lip. Without this the tarmac ends on a razor line and the
        //    road reads as a texture stripe laid over the ground.
        float edgeN = rdNoise(vec2(rdAlong * 1.7, rdAcross * 1.1));
        float edgeN2 = rdNoise(vec2(rdAlong * 0.35, sideId + 13.0));
        float silt = smoothstep(0.55 + edgeN2 * 0.35, 0.02, toEdge)
                   * (0.35 + 0.65 * edgeN) * onTarmac;
        float crumble = smoothstep(0.26, 0.0, toEdge)
                      * smoothstep(0.35, 0.72, edgeN) * onTarmac;
        // Inside the bore both retire completely: a tunnel carriageway meets a
        // swept concrete gutter, not soil wash or a crumbling lip — and under
        // the warm flood these were the brightest tan bands in frame 11.
        silt *= 1.0 - bore;
        crumble *= 1.0 - bore;
        // Toned down with the base level: at 0.118 this silt band was now more
        // than twice the albedo of the road it edges and drew a bright warm
        // line down both sides of the carriageway.
        // Street: the wash-in is stone dust off a concrete gutter, not soil —
        // near-neutral, or under the tunnel's sodium flood it compounds into
        // the same clay-brown edge the base chroma fix removed from the
        // carriageway.
        vec3 siltCol = mix(vec3(0.086, 0.076, 0.060), vec3(0.072, 0.070, 0.066), uStreet);
        alb = mix(alb, siltCol, silt * 0.46);
        alb *= mix(1.0, 0.60, smoothstep(0.16, 0.0, toEdge) * onTarmac * (1.0 - bore));
        rough = mix(rough, 0.95, max(silt, crumble) * 0.85);
        ao *= mix(1.0, 0.70, smoothstep(0.28, 0.0, toEdge) * onTarmac);

        // ── sealed shoulder / hardcore strip beyond the tarmac edge.
        //    Reuses edgeN rather than taking its own noise lookup: this band is
        //    physically adjacent to the crumbling edge and wants the same grain.
        //    (Two lookups were reclaimed here and in the crack term below to pay
        //    for the second aggregate warp octave; net noise cost is unchanged.)
        float shN = edgeN * 0.55 + edgeN2 * 0.45;
        // Street: the sealed strip beyond the tarmac is a concrete gutter, not
        // hardcore dirt — the tan endpoint (0.104, 0.092, 0.073) under warm
        // flood light was the second contributor to the tunnel's dirt-brown
        // read. Neutral grey pair on street; shipped pair everywhere else.
        vec3 shLo = mix(vec3(0.052, 0.048, 0.042), vec3(0.057, 0.056, 0.053), uStreet);
        vec3 shHi = mix(vec3(0.104, 0.092, 0.073), vec3(0.110, 0.107, 0.100), uStreet);
        // Inside the bore the strip beyond the tarmac edge is the same asphalt
        // pour as the carriageway (the kerb-free bore leaves it very wide, so
        // in frame 11 it was most of the visible floor): paint it road-grey
        // with a whisper of the edge grain, not the hardcore/gutter pair.
        vec3 shCol = mix(mix(shLo, shHi, shN), rdBase * (0.92 + 0.16 * shN), bore);
        alb = mix(alb, shCol, rdShoulder);
        rough = mix(rough, mix(0.94, 0.82, bore), rdShoulder);
        ao = mix(ao, ao * mix(0.80, 0.94, bore), rdShoulder);

        // ── fine surface cracking, distance-faded so it cannot alias
        float crack = smoothstep(0.66, 0.80, edgeN)
                    * (0.25 + 0.75 * silt) * rdDetail;
        alb *= mix(1.0, 0.70, crack);

        // ── painted markings. All analytic; pu/pv carry the coordinate frame
        //    OF THE LINE so the thermoplastic map (beads, chipping, worn
        //    centre) lands the way it was authored instead of being tiled over
        //    the road as generic mottle.
        float paint = 0.0;
        float pu = vTexS;
        float pv = 0.5;
        float corner = smoothstep(1.0 / 430.0, 1.0 / 200.0, abs(rdCurv));
        float cov, vloc;

        // ── A correct rural two-lane marking set, in real dimensions.
        //    Continuous 150 mm edge lines set 30 cm in from the tarmac edge on
        //    both sides — these are the cue that tells the eye how wide the
        //    road is, and without them a carriageway of any width reads as an
        //    apron. Centreline 100 mm, 3 m dash on a 9 m pitch (3 on / 6 off),
        //    going to double solid where the geometry tightens.
        float elx = abs(rdAcross) - (rdHW - 0.30);
        cov = rdBand(elx, 0.075, wAcross) * onTarmac;
        vloc = clamp(0.5 + elx / 0.15, 0.0, 1.0);
        rdMark(cov, vTexS, vloc, paint, pu, pv);

        // centre: dashed on the straights, double solid through the corners.
        // Neither exists on a circuit -- see uCircuit. There are no lanes to
        // separate, and a centre line is the loudest road cue in the frame.
        // (No backticks in here: this is a template literal. HANDOFF section 6.)
        float lanes = 1.0 - uCircuit;
        cov = rdBand(rdAcross, 0.050, wAcross) * rdDash(rdAlong, 9.0, 3.0, wAlong)
            * (1.0 - corner) * onTarmac * lanes;
        vloc = clamp(0.5 + rdAcross / 0.10, 0.0, 1.0);
        rdMark(cov, vTexS, vloc, paint, pu, pv);

        float cdx = abs(rdAcross) - 0.20;
        cov = rdBand(cdx, 0.050, wAcross) * corner * onTarmac * lanes;
        vloc = clamp(0.5 + cdx / 0.10, 0.0, 1.0);
        rdMark(cov, vTexS, vloc, paint, pu, pv);

        // ── start / finish: line, then a six-row two-abreast grid behind it
        float sd = mod(rdAlong + uLength * 0.5, uLength) - uLength * 0.5;
        cov = rdSpan(sd, 0.0, 0.62, wAlong) * onTarmac;
        rdMark(cov, rdAcross, clamp(sd / 0.62, 0.0, 1.0), paint, pu, pv);
        float gz = -sd - 7.0;
        if (gz > -1.0 && gz < 57.0) {
          float ly = mod(gz, 9.5);
          float cxg = (rdAcross > 0.0 ? 1.0 : -1.0) * rdHW * 0.45;
          float bx = abs(rdAcross - cxg);
          float inRow = rdSpan(ly, 0.0, 5.6, wAlong);
          float lyE = min(ly, 5.6 - ly);
          // 2.2 m grid box, sized to the lane rather than to the old apron
          cov = rdBand(bx - 1.10, 0.07, wAcross) * inRow * onTarmac;
          rdMark(cov, vTexS, clamp(0.5 + (bx - 1.10) / 0.14, 0.0, 1.0), paint, pu, pv);
          cov = rdBand(lyE, 0.07, wAlong) * step(bx, 1.10) * onTarmac;
          rdMark(cov, rdAcross, clamp(0.5 + lyE / 0.14, 0.0, 1.0), paint, pu, pv);
        }

        // ── corner arrows painted on the approach
        if (abs(vMark.x) > 0.5) {
          float dir = sign(vMark.x);
          float ay = vMark.y;
          float ta = clamp(ay / 15.0, 0.0, 1.0);
          // Pulled in from 0.40/1.05 to 0.32/0.82 of half-width: the carriageway
          // is 8 % narrower this pass and the arrowhead's 0.95 m half-width was
          // starting to overrun the 30 cm edge-line setback on the technical
          // section, where hw is only 3.25 m.
          float axr = rdAcross - dir * rdHW * 0.32 - dir * 0.82 * ta * ta;
          cov = rdBand(axr, 0.20, wAcross) * rdSpan(ay, 0.6, 11.0, wAlong) * onTarmac;
          rdMark(cov, vTexS, clamp(0.5 + axr / 0.40, 0.0, 1.0), paint, pu, pv);
          float hy = clamp((ay - 11.0) / 3.2, 0.0, 1.0);
          cov = rdSpan(ay, 11.0, 14.2, wAlong) * rdBand(axr, 0.85 * (1.0 - hy), wAcross) * onTarmac;
          rdMark(cov, vTexS, clamp(0.5 + axr / max(0.20, 1.70 * (1.0 - hy)), 0.0, 1.0), paint, pu, pv);
        }

        // Worn paint: scrubbed thin where the wheel paths cross it, grimed
        // everywhere, never factory-fresh. The erosion is stronger than last
        // pass (0.60 → 0.78 in the tracks, 0.35 → 0.48 of grime) because the
        // review found the lines "uniformly bright, with no wear, no chipping,
        // no tyre-scuff soiling" — and it now also eats the line where the silt
        // wash comes over the edge, which is where a real edge line goes first.
        float wear = 0.5 + 0.5 * rdFbm2(vec2(rdAcross * 0.9, rdAlong * 0.9) + 3.0);
        paint *= clamp(1.0 - 0.78 * track - 0.48 * (1.0 - wear) - 0.55 * silt, 0.0, 1.0);
        vec3 lineTex = texture2D(uLine, vec2(pu / uTile.y, pv)).rgb;
        // Thermoplastic is a genuinely bright surface — 0.75–0.85 reflectance
        // fresh — and it is the ONE thing on a sunlit road that is allowed to
        // clip. The presentation critic measured that no pixel in any of the ten
        // frames had all three channels ≥ 250; the lane lines are the correct
        // place to fix that, so the level goes up rather than down.
        vec3 paintCol = lineTex * vec3(1.0, 0.995, 0.965) * (0.92 + 0.30 * wear);
        // Glass beads. The library bakes ~0.5 mm retroreflective spheres into
        // this map as a small albedo lift on a Worley crown; that lift is enough
        // to key off, so the sparkle costs no extra fetch. Beads are a ROUGHNESS
        // hole, which is what makes them glint rather than just look pale, and
        // they are faded with rdDetail so the far line cannot fire on and off.
        float bead = smoothstep(0.70, 0.90, max(lineTex.r, lineTex.g)) * rdDetail;
        // The bead lift is kept small (peak albedo stays under 1.0); the sparkle
        // comes from the roughness hole below, which is the physically correct
        // mechanism and the one that survives tone mapping as a clipped glint.
        alb = mix(alb, paintCol * (1.0 + 0.14 * bead), paint);
        // Own roughness, glossier than the tarmac it sits on (the review asked
        // for 0.35): a fresh film reads at 0.34, a worn one at 0.46, and a bead
        // crown at 0.11.
        rough = mix(rough, mix(0.46, 0.34, wear), paint);
        rough = mix(rough, 0.11, paint * bead * 0.85);
        ao = mix(ao, 1.0, paint * 0.8);
        // ~2 mm of relief, so the edge of the line catches a highlight
        float paintRelief = paint * (1.0 - paint) * 4.0 * (pv - 0.5) * 0.70;

        // ── water. Drains to both edges on a crowned straight, to the low side
        //    once the corner is banked; pools in the wheel-track depressions
        //    and in the gutter at the verge.
        //    Everything in here is gated on a UNIFORM, so the branch is coherent
        //    across the whole draw call: nine of the ten beauty shots are dry and
        //    skip two noise octaves entirely. That reclaim is what pays for the
        //    second aggregate warp octave and the ripple stipple below.
        float damp = uWet;
        float pool = 0.0;
        if (uWet > 0.004) {
          float bankMix = clamp(abs(rdBank) / ${MAX_BANK.toFixed(5)}, 0.0, 1.0);
          float lowSide = 0.5 + 0.5 * sign(rdBank) * vRUv.x;
          float drain = mix(abs(vRUv.x), lowSide, bankMix);
          float pn = rdFbm2(vec2(rdAcross * 0.38, rdAlong * 0.08) + 63.0);
          // Gutters wettest — the crown sheds to the edges and the water has
          // nowhere to leave from once it reaches the kerb line; wheel ruts hold
          // a film; the crown itself drains and stays the driest part of the road.
          float gutter = smoothstep(0.74, 1.0, abs(vRUv.x));
          // Sharper than last pass (0.42–0.82 → 0.50–0.70) and with the wheel
          // ruts weighted three times as heavily. The review found "no pooling
          // anywhere: no standing water in the wheel tracks, no puddles at the
          // verge"; a broad smoothstep over a smooth fbm produces a uniform
          // half-wet wash with no discernible edge anywhere, which is the same
          // thing as no pooling. A tight ramp gives standing water an actual
          // shoreline with a damp ring outside it.
          pool = smoothstep(0.50, 0.70,
              pn * 0.44 + 0.26 * drain + 0.45 * track + 0.40 * gutter) * uWet;
          // A wet road is defined by its MIRROR behaviour — but only STANDING
          // WATER is a mirror. The film roughness here used to be 0.10–0.24,
          // which made the ENTIRE damp carriageway specular at every angle;
          // under the near-white overcast of the rain shot the whole road then
          // rendered as a uniform milky sky-reflection and the pass-09 review
          // read it as FROST ("lifted to a powdery blue-grey... when wet
          // asphalt must darken toward near-black and go mirror-like at
          // grazing angles"). 0.17–0.36 keeps the Fresnel gradient a wet road
          // really has: dark underfoot where the view angle is steep, a bright
          // sky mirror only toward grazing — while the pool mask below still
          // drops to a true 0.055 mirror where water actually stands.
          float filmR = mix(0.17, 0.36, clamp(ormA.g, 0.0, 1.0));
          alb *= mix(1.0, 0.36, damp);
          alb *= mix(1.0, 0.46, pool);
          rough = mix(rough, filmR, damp * 0.94);
          // 0.055, not 0.028. At 0.028 the sun is a near-perfect mirror and its
          // reflection is a single blown circular blob — which is exactly what
          // the review measured ("one blown white specular blob at bottom-centre
          // that has no source in frame and reads as a lens smudge"). 0.055
          // spreads the same energy into the long grazing-angle streak a real
          // sun path on water is, without losing the sky mirror.
          rough = mix(rough, 0.055, pool);
          ao = mix(ao, 1.0, damp * 0.60);
        }

        // ── specular-aliasing guard. Microdetail we faded out with distance has
        //    to come back as roughness or the far road and the far paint
        //    sparkle — that is the 1-pixel razor with a highlight spike on it.
        //
        //    It must NOT fire on a wet road. The guard exists to stand in for
        //    aggregate relief that is no longer resolved; water fills that
        //    relief in, so there is nothing left to stand in for, and leaving
        //    the guard on was forcing roughness back above 0.58 beyond ~200 m
        //    and destroying the one thing the rain shot needed — the long
        //    vertical smear of sky reflected in the road ahead.
        //    Recalibrated with the normal gain: the guard stands in for relief
        //    that the mip chain has thrown away, and there is now 2.8x less
        //    relief there to throw away, so holding it at 0.34 would over-roughen
        //    the far road — which is the other half of "by 30 m the road is a
        //    featureless flat dark grey". 0.24.
        float lostDetail = 1.0 - rdDetail;
        float guard = 0.24 * (1.0 - 0.80 * pool) * (1.0 - 0.95 * damp);
        rough = sqrt(clamp(rough * rough + lostDetail * lostDetail * guard, 0.0008, 1.0));

        // ── the bore chroma clamp. Measured in-page at s=2500: the street
        //    base is neutral (R/B 1.07) but the compiled tunnel flood tint is
        //    R/B 4.65, and the diffuse product of the two is the sand-beige
        //    "asphalt becomes dirt" of pass-04 frame 11. The light is not this
        //    material's to move, so the PRODUCT is clamped from the albedo
        //    side: divide out 65 % of the tint's own chroma (read live from
        //    the flood uniform, luminance-preserving), which lands the
        //    carriageway at an effective R/B ~1.6 — grey asphalt under warm
        //    lamps, the exact Monaco reference read. Because the correction is
        //    derived from hdFloodTint itself, it decays to identity on its own
        //    if the lighting side ever re-solves the lamp colour, instead of
        //    over-cooling into a blue road. HD_BORE is only ever defined on
        //    the covered-span venue, which is the always-on flood venue, so
        //    hdFloodTint is guaranteed declared wherever this compiles.
        #ifdef HD_BORE
        {
          float ftl = dot(hdFloodTint, vec3(0.2126, 0.7152, 0.0722));
          if (ftl > 1e-5 && bore > 0.001) {
            vec3 cc = ftl / max(hdFloodTint, vec3(1e-5));
            alb *= mix(vec3(1.0), cc, 0.65 * bore);
          }
        }
        #endif

        diffuseColor.rgb *= alb;
        `,
      )
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = rough;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = 0.0;')
      // ── normal: custom frame so across/along stay meaningful
      .replace(
        '#include <normal_fragment_maps>',
        /* glsl */ `
        {
          // ── THE GAIN. This line was the single biggest defect in the surface.
          //
          // heightToNormal() bakes a TRUE WORLD SLOPE: it is handed heightScale
          // (6 mm) and tileMetres (4 m) and writes dh/dx for a tile laid down at
          // 4 m. Slopes in a normal map are therefore NOT scale-invariant — the
          // previous comment here asserted they were, and that assertion is what
          // broke this surface. Sampling the same map over AGG_TILE = 0.8077 m
          // compresses the tile by 4/0.8077 = 4.95, and every slope in it comes
          // out 4.95x steeper. The library's ~0.11 authored aggregate slope
          // (6.3°) therefore already arrives at 0.545, or 29° — the top of the
          // 15–25° RMS range real dense-graded asphalt has. Multiplying by a
          // further 2.4 put it at 1.31 (53°), where the tangent perturbation
          // dominates the geometric normal and the map saturates:
          //
          //   • up close every texel points in a near-random direction, which is
          //     an incoherent mush with no micro-shadowing — "a uniform
          //     sub-centimetre pepper grain with no relief at all, grey
          //     sandpaper" (shot 09, 2 m from camera);
          //   • at 10–60 m the mip chain averages that saturated grain to nothing
          //     and only the map's LOW-frequency content survives, un-saturated,
          //     to be multiplied by the full 2.4 — which is the "grid of soft
          //     pale oval blobs" (shots 03, 10).
          //
          // 0.85 puts the working slope at 0.46 (25°), the top of the real range,
          // with headroom before saturation. Costs nothing.
          vec2 nt = (texture2D(uNormal, pAgg).xy * 2.0 - 1.0) * 0.85;
          float sgnX = rdAcross < 0.0 ? -1.0 : 1.0;
          // The crumbling edge is the only feature allowed to tilt the normal
          // hard: joints get albedo and roughness only, because a one-sided
          // tilt on a transverse joint is precisely what flared into a bright
          // bar across the road at a grazing sun angle.
          nt.x -= 0.40 * crumble * sgnX;
          nt.x += paintRelief;
          // A tyre burnishes tarmac: it wears the chipping tops flat as well as
          // making them glossy. The polish was expressed only as roughness, so
          // the wheel paths had the full aggregate relief of the verge beside
          // them and read as a gloss gradient painted over an unchanged surface.
          nt *= mix(1.0, 0.52, track);
          // strength must fall off with distance or the tarmac sizzles at speed
          nt *= 0.22 + 0.78 * rdDetail;
          // Water flattens the aggregate — but only where water is actually
          // STANDING. A general damp film is a few tenths of a millimetre thick
          // and a 12 mm chipping goes straight through it; killing 72 % of the
          // aggregate everywhere on the road the moment it rains is what made
          // the whole wet area "a smooth blank sheet". The film now costs 50 %,
          // and only the pool mask erases the surface.
          //
          // 50 % and not less, because the two rain complaints pull in opposite
          // directions: "the road loses all texture under the water" wants the
          // aggregate kept, and "almost no reflection ... the only vertical
          // smearing present looks like camera motion blur" wants a mirror. What
          // makes both possible is the anisotropy immediately below — half the
          // aggregate is retained, but 60 % of its ACROSS component is removed,
          // so what is left elongates the reflection along the direction of
          // travel instead of scattering it in all directions. Standing water
          // (the pool mask) still goes to a true 95 %-flat mirror.
          nt *= (1.0 - 0.50 * damp) * (1.0 - 0.95 * pool);
          if (uWet > 0.004) {
            // ── Anisotropy, and why it is done on the normal.
            //
            // MeshStandardMaterial has an isotropic BRDF, so the sun path on a
            // wet road comes out as the radial blob the review measured. A
            // highlight elongates in whichever direction the normal wanders, so
            // suppressing the ACROSS component while keeping the ALONG component
            // stretches the reflection of the sun (and of the sky, and of
            // anything the envMap holds) toward the camera — the long streak a
            // real sun path is — at the cost of two multiplies.
            nt.x *= mix(1.0, 0.40, damp);
            nt.y *= mix(1.0, 1.15, damp);
            // Two scrolling ripple octaves at ~1.5 Hz, ~0.02 amplitude, inside
            // the puddle mask only: standing water in the wind is the one thing
            // in a rain frame that is allowed to move.
            float rip = (rdNoise(vec2(rdAlong * 0.9, rdAcross * 1.5)
                       + vec2(uTime * 1.5, uTime * 0.42)) - 0.5)
                      + (rdNoise(vec2(rdAlong * 2.3, rdAcross * 3.1)
                       - vec2(uTime * 0.9, uTime * 0.26)) - 0.5) * 0.6;
            nt += rip * 0.030 * pool;
            // Rain-impact stipple. Halved and pushed into the pools: at 0.075
            // over the whole damp surface, every stippled texel was a fresh
            // random facet of the blown-white sky — which is the "sprinkled
            // with white speckles" the pass-09 review measured on the frost-
            // looking road. Impact rings only read where water STANDS; a damp
            // film swallows them. 0.035 in the pools is still an unmistakable
            // it-is-raining-now cue without turning the carriageway to salt.
            float imp = rdNoise(vec2(rdAlong * 7.0, rdAcross * 7.0)
                      + vec2(uTime * 11.0, uTime * 7.3)) - 0.5;
            nt += imp * 0.035 * damp * (0.12 + 0.88 * pool) * rdDetail;
          }

          // ── the across axis MUST be the same one uv.x runs along, which is
          //    RoadSample.right = cross(tangent, up) — see the HANDEDNESS block
          //    at the top of RoadNetwork.ts. cross(N, T) is up × along, i.e. the
          //    driver's LEFT, and using it here (as this did) anti-aligned nt.x
          //    with rdAcross: the crumbling-edge tilt then leaned the road edge
          //    the wrong way and the paint relief bevelled inward.
          vec3 N = normalize(normal);
          vec3 T = normalize(vAlong - N * dot(N, vAlong));
          vec3 B = cross(T, N);                       // across axis = +uv.x = right
          normal = normalize(N + B * nt.x + T * nt.y);
        }
        `,
      )
      .replace(
        '#include <aomap_fragment>',
        /* glsl */ `
        reflectedLight.indirectDiffuse *= ao;
        #if defined( USE_ENVMAP ) && defined( STANDARD )
          reflectedLight.indirectSpecular *= computeSpecularOcclusion(
            saturate(dot(geometryNormal, geometryViewDir)), ao, material.roughness);
          // ── shadow-gate the polished-band sky reflection. The wheel-track /
          //    racing-line polish drops roughness to ~0.30-0.36 and flattens the
          //    aggregate normal, which turns the bands into long sky mirrors —
          //    and the sky-IBL specular has no occlusion awareness of its own,
          //    so on a road in cast shadow the bands still ran at full sunlit
          //    sky energy and rendered as GLOWING diagonal streaks (the wave-4
          //    light-lens finding, frames 07/12/13; proven by toggling
          //    scene.environment). csmShadowFrag is this fragment's sun-shadow
          //    term, recorded by the CSM lights patch before this chunk runs;
          //    in shadow the band keeps 30 % of its environment term — whatever
          //    shadows the road also occludes most of the sky dome the polish
          //    would mirror — and in full sun the factor is exactly 1.0, so the
          //    sunlit racing-line sheen on every incumbent circuit is
          //    bit-identical. Weighted by the same masks that drive the polish
          //    roughness delta, so unpolished tarmac is untouched everywhere.
          #if defined( CSM_ENABLED )
            float rdPolish = clamp(max(track * 0.88, rub * 0.7), 0.0, 1.0);
            reflectedLight.indirectSpecular *=
              mix(1.0, mix(0.30, 1.0, csmShadowFrag), rdPolish);
          #endif
        #endif
        `,
      );
  };
  return m;
}

// ─────────────────────────────────────────────────────────── kerbs

function makeKerb(kerbTex: ReturnType<typeof textures.surface>, c: Common): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.75, metalness: 0 });
  m.name = 'kerb';
  m.customProgramCacheKey = () => 'hd-road-kerb';

  const uAlbedo = { value: kerbTex.map ?? white() };
  const uNormal = { value: kerbTex.normalMap ?? flatNormal() };
  const uOrm = { value: kerbTex.ormMap ?? white() };

  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, c, { uAlbedo, uNormal, uOrm });
    vertexPatch(
      shader,
      /* glsl */ `
        attribute vec2 aKerb;
        attribute vec3 aAlong;
        varying vec2 vRUv;
        varying vec2 vKerb;
        varying vec3 vKAlong;
        varying float vRDist;
      `,
      /* glsl */ `
        vRUv = uv;
        vKerb = aKerb;
        vKAlong = normalize(mat3(modelMatrix) * aAlong);
      `,
    );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        uniform sampler2D uAlbedo, uNormal, uOrm;
        uniform vec2 uDetail;
        uniform float uWet, uTime, uDay, uStreet;
        varying vec2 vRUv;
        varying vec2 vKerb;
        varying vec3 vKAlong;
        varying float vRDist;
        ${NOISE}
        `,
      )
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
        float ku = vRUv.x;                 // 0 = flush with the tarmac, 1 = outer face
        float kAlong = vRUv.y;
        float kSide = vKerb.x;
        float kTaper = vKerb.y;
        float wAlong = fwidth(kAlong) * 0.8 + 1e-5;
        float kDetail = 1.0 - smoothstep(uDetail.x, uDetail.y, vRDist);

        // 1.4 m red/white stripes, phase-flipped between the two sides.
        // On a STREET circuit the pitch shortens to 1.0 m — the Monaco unit:
        // its kerbs are short precast segments painted one colour each, so the
        // stripe beat is visibly quicker than a permanent circuit's. Same
        // red/white; at uStreet = 0 the mix returns 1.4 exactly.
        float kPitch = mix(1.4, 1.0, uStreet);
        float ph = kAlong / kPitch + (kSide > 0.0 ? 0.0 : 0.5);
        float f = abs(fract(ph) - 0.5);
        float st = smoothstep(0.25 - fwidth(ph) * 0.9, 0.25 + fwidth(ph) * 0.9, f);
        vec3 col = mix(vec3(0.52, 0.045, 0.038), vec3(0.74, 0.73, 0.70), st);
        // ── run-out. The geometry already necks the section down over the last
        //    ~18 m of a kerb run; the paint has to go with it or the taper ends
        //    on a full-contrast red/white face and reads as a kerb that stops
        //    in mid-air. Real run-out units are plain grey concrete.
        float runout = smoothstep(0.08, 0.52, kTaper);
        col = mix(vec3(0.30, 0.295, 0.285), col, runout);
        // the vertical drop face is bare concrete
        float dropFace = smoothstep(0.70, 0.95, ku);
        col = mix(col, vec3(0.36, 0.35, 0.335), dropFace);
        // ── the top-outer arris. The review found the kerb "a flat repeating
        //    ribbon with zero bevel, zero thickness". The geometry now brings the
        //    top down to the buried face over the last 6 cm of section, and this
        //    band is that break: bare chipped concrete where the paint has been
        //    knocked off the edge, plus a normal tilt below so it takes a
        //    specular in raking light rather than shading as part of the top.
        float arris = smoothstep(0.56, 0.66, ku) * smoothstep(0.76, 0.66, ku);
        col = mix(col, vec3(0.60, 0.59, 0.565), arris * 0.40);
        // ── unit joints. Real kerbing is 500 mm precast blocks and the mortar
        //    joint between them holds grime; without them the stripe pattern is
        //    the only longitudinal information on the whole run.
        float joint = rdDash(kAlong + 0.25, 0.5, 0.022, fwidth(kAlong) * 0.8 + 0.0002);
        col *= mix(1.0, 0.46, joint * (1.0 - dropFace * 0.5));
        // and it is BURIED: the bottom of the face is 34 cm under the tarmac
        // plane, so what little of it shows above the shoulder is in contact
        // shadow rather than reading as daylight under a floating strip.
        col *= mix(1.0, 0.42, smoothstep(0.80, 1.0, ku));

        vec3 base = texture2D(uAlbedo, vec2(ku * 0.7, kAlong / 2.2)).rgb;
        vec3 orm = texture2D(uOrm, vec2(ku * 0.7, kAlong / 2.2)).rgb;
        float grain = 0.72 + 0.56 * dot(base, vec3(0.33));
        vec3 alb = col * grain;

        // rubber scuffing on the inner lip where cars actually ride the kerb
        float scuff = smoothstep(0.45, 0.0, ku) * smoothstep(0.25, 0.9, kTaper)
                    * smoothstep(0.35, 0.75, rdFbm(vec2(kAlong * 0.35, ku * 2.0)));
        alb = mix(alb, vec3(0.028, 0.027, 0.028), scuff * 0.75);
        // dirt washed into the base of the outer face
        alb *= mix(1.0, 0.62, dropFace * 0.8);

        float rough = clamp(mix(orm.g, 0.9, 0.35), 0.1, 1.0);
        rough = mix(rough, 0.55, scuff);
        float ao = mix(1.0, orm.r, 0.7) * mix(1.0, 0.55, dropFace);

        // wet paint on concrete goes dark and glossy fast
        float wet = uWet * (0.55 + 0.45 * smoothstep(0.6, 1.0, ku));
        alb *= mix(1.0, 0.45, wet);
        rough = mix(rough, 0.09, wet * 0.85);

        // ── specular-aliasing guard. A red/white kerb at 200 m is a two-pixel
        //    high-contrast stripe pattern; without a roughness floor its
        //    rumble ridges fire a highlight on and off every frame.
        //    Released when wet, for the same reason as the tarmac: the rumble
        //    ridges are under water and there is no microdetail left to stand
        //    in for, so holding roughness up would just make a rained-on kerb
        //    matte in the very shot that needs it wet.
        float kLost = 1.0 - kDetail;
        rough = sqrt(clamp(rough * rough
                  + kLost * kLost * 0.32 * (1.0 - 0.90 * uWet), 0.004, 1.0));

        diffuseColor.rgb *= alb;
        `,
      )
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = rough;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = 0.0;')
      .replace(
        '#include <normal_fragment_maps>',
        /* glsl */ `
        {
          vec3 nk = texture2D(uNormal, vec2(ku * 0.7, kAlong / 2.2)).xyz * 2.0 - 1.0;
          // serrated rumble ridges every ~50 cm of the kerb top
          float ridge = cos(kAlong * 12.5) * 0.45 * (1.0 - dropFace) * kTaper;
          nk.y += ridge;
          // the arris rolls the surface over toward the outside of the section
          nk.x += arris * 0.60 * kSide;
          // and the unit joints are recessed
          nk.y -= joint * 0.35;
          nk.xy *= (0.4 + 0.6 * kDetail) * mix(1.0, 0.35, uWet);
          // Same frame convention as the tarmac: T along the kerb, B across it
          // in the direction of RoadSample.right, so +nk.x is toward the driver's
          // right and kSide (-1 = left run, +1 = right run) times it is "outward"
          // for whichever side this run is on. cross(N, T) would be the driver's
          // left and would roll the arris inward instead.
          vec3 N = normalize(normal);
          vec3 T = normalize(vKAlong - N * dot(N, vKAlong));
          vec3 B = cross(T, N);
          normal = normalize(N + B * nk.x + T * nk.y);
        }
        `,
      )
      .replace('#include <aomap_fragment>', 'reflectedLight.indirectDiffuse *= ao;');
  };
  return m;
}

// ─────────────────────────────────────────────────────────── verge

function makeVerge(
  gravelTex: ReturnType<typeof textures.surface>,
  grassTex: ReturnType<typeof textures.surface>,
  c: Common,
): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0 });
  m.name = 'verge';
  m.customProgramCacheKey = () => (m.defines?.HD_BORE ? 'hd-road-verge|bore' : 'hd-road-verge');

  const uGravel = { value: gravelTex.map ?? white() };
  const uGravelN = { value: gravelTex.normalMap ?? flatNormal() };
  const uGravelO = { value: gravelTex.ormMap ?? white() };
  const uGrass = { value: grassTex.map ?? white() };
  const uGrassN = { value: grassTex.normalMap ?? flatNormal() };
  const uGrassO = { value: grassTex.ormMap ?? white() };
  const uTile = { value: new THREE.Vector2(gravelTex.tileMetres || 3, grassTex.tileMetres || 3) };

  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, c, { uGravel, uGravelN, uGravelO, uGrass, uGrassN, uGrassO, uTile });
    vertexPatch(
      shader,
      /* glsl */ `
        attribute vec2 aVerge;
        varying vec2 vRUv;
        varying vec2 vVerge;
        varying float vRDist;
      `,
      /* glsl */ `
        vRUv = uv;
        vVerge = aVerge;
      `,
    );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
        uniform sampler2D uGravel, uGravelN, uGravelO, uGrass, uGrassN, uGrassO;
        uniform vec2 uTile, uDetail;
        uniform float uWet, uTime, uDay;
        uniform vec4 uBore;
        varying vec2 vRUv;
        varying vec2 vVerge;
        varying float vRDist;
        ${NOISE}
        `,
      )
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
        float vAcross = vRUv.x;            // metres out from the tarmac edge
        float vAlongM = vRUv.y;
        float blend = vVerge.x;            // 0 at the shoulder, 1 at the ground
        float vao = vVerge.y;
        float vDetail = 1.0 - smoothstep(uDetail.x, uDetail.y, vRDist);

        // A slow domain warp on both layers, for the same reason as the tarmac:
        // a 3 m tile running for 9.6 km alongside the road is otherwise a
        // visible corduroy.
        vec2 vP = vec2(vAcross, vAlongM);
        vec2 vW = vec2(rdNoise(vP * 0.035 + 5.1), rdNoise(vP * 0.035 + 44.6)) - 0.5;
        vec2 pg = (vP + vW * 2.2) / uTile.x;
        vec2 pv = (vP + vW * 1.1) / uTile.y;
        vec3 aGravel = texture2D(uGravel, pg).rgb;
        vec3 aGrass = texture2D(uGrass, pv).rgb;
        vec3 oGravel = texture2D(uGravelO, pg).rgb;
        vec3 oGrass = texture2D(uGrassO, pv).rgb;

        // ── the hardcore→soil→grass sequence, with the width of each zone
        //    wandering along the spline so the verge is never a clean offset
        //    from the centreline.
        float widthWob = rdFbm2(vec2(vAlongM * 0.035, 12.7));
        // Two decades of boundary noise, not one: a 6 m wander that moves the
        // whole gravel/grass line in and out, and a 60 cm ragged edge on top of
        // it. Where seal meets vegetation there is never a straight line, and a
        // single low-frequency term still produced a smooth curve that read as
        // an offset of the centreline.
        float n = rdFbm(vec2(vAcross * 0.55, vAlongM * 0.16) + 8.3);
        float nHi = rdNoise(vec2(vAcross * 2.6, vAlongM * 1.7) + 27.0);
        // ── The transition is keyed on METRES, not on the fraction of the verge.
        //
        //    It used to ramp over the normalised blend attribute, so the gravel
        //    reached ~1.5 m out and, with the ribbon 3.6 m wide per side, over 40 %
        //    of the roadside was sealed-looking grey. Four of six critics read
        //    the whole grey corridor — tarmac plus shoulder plus this — as one
        //    "20 m+ 4-lane motorway apron". A hardcore strip is 0.4–0.9 m and
        //    then it is soil, so the ramp is now anchored at 0.95 m of real
        //    ground distance and is independent of how wide the ribbon happens
        //    to be.
        float gz = vAcross / 0.95;
        float mask = smoothstep(0.30, 0.78,
            gz * (1.05 + 0.65 * widthWob) + (n - 0.5) * 1.15 + (nHi - 0.5) * 0.34);
        //    And the OUTER quarter of the ribbon is forced fully to vegetation
        //    whatever the noise says. That band is where the ribbon welds to the
        //    terrain mesh, and a hard material difference across that weld is the
        //    "continuous knife-line with a 20 cm value step" the review measured
        //    in 08 and 10: the geometry matched and the surfaces did not.
        mask = max(mask, smoothstep(0.72, 0.98, blend));
        vec3 alb = mix(aGravel, aGrass, mask);
        float rough = clamp(mix(oGravel.g, oGrass.g, mask), 0.1, 1.0);
        float ao = mix(oGravel.r, oGrass.r, mask) * vao;
        // Hardcore is decomposed granite and road dust, not concrete: warm,
        // and considerably darker than the library gravel, which is authored for
        // a bright clean aggregate. This is the other half of the value step —
        // a mid-grey band beside a dry-olive hillside will show a seam however
        // ragged you make its boundary.
        alb *= mix(vec3(0.62, 0.585, 0.50), vec3(1.0), mask);
        // Low-frequency colour drift across the whole roadside so the band never
        // reads as one flat value: bleached dust in places, damp dark soil in
        // others. Reuses the boundary noise rather than taking a new lookup.
        alb *= 0.80 + 0.44 * mix(widthWob, n, 0.5);

        // ── the first 35 cm is compacted hardcore, dust-bleached where the
        //    traffic drags material off the tarmac and stained darker at the
        //    very lip where run-off collects. This is the band that visually
        //    bonds the road to the ground.
        // Widened to 0.30-0.85 m (was 0.42-0.67) with the inner boundary broken
        // by the same high-frequency noise as the grass line, so the strip that
        // bonds the tarmac to the ground is a real, ragged decomposed-granite
        // shoulder rather than a uniform band.
        float hard = 1.0 - smoothstep(0.04, 0.30 + widthWob * 0.55, vAcross + (nHi - 0.5) * 0.16);
        alb = mix(alb, vec3(0.105, 0.094, 0.076), hard * 0.60);
        alb *= mix(1.0, 0.66, smoothstep(0.14, 0.0, vAcross));
        rough = mix(rough, 0.96, hard * 0.6);
        ao *= mix(1.0, 0.72, smoothstep(0.30, 0.0, vAcross));

        // Vegetation creeping back over the seal edge. A few centimetres of
        // grass and washed-on detritus lapping the first ~12 cm of the verge is
        // what stops the road/verge junction from reading as a razor cut.
        float creep = smoothstep(0.30, 0.02, vAcross)
                    * smoothstep(0.42, 0.80, rdNoise(vec2(vAlongM * 3.1, vAcross * 5.0) + 61.0));
        alb = mix(alb, aGrass * 0.55, creep * 0.55);
        rough = mix(rough, 0.92, creep * 0.5);

        // ── silt washed down into the drainage swale, and it stays damp
        float swale = 1.0 - vao;                 // baked by the geometry pass
        alb *= mix(1.0, 0.74, swale * 1.6);
        rough = mix(rough, 0.80, swale);

        // wet soil darkens hard, grass much less
        float wet = uWet;
        alb *= mix(1.0, mix(0.45, 0.76, mask), wet);
        rough = mix(rough, mix(0.28, 0.70, mask), wet * 0.75);

        // ── specular-aliasing guard, same reasoning as the tarmac
        float vLost = 1.0 - vDetail;
        rough = sqrt(clamp(rough * rough
                  + vLost * vLost * 0.30 * (1.0 - 0.55 * uWet), 0.01, 1.0));

        // ── the bore register, same contract as the tarmac (see setBore):
        //    inside the covered span there is no soil, hardcore or grass —
        //    the strip against the wall is swept concrete — so the warm
        //    verge albedo desaturates to its own grey, and the same
        //    tint-adaptive chroma clamp keeps the sodium-times-albedo
        //    product from rendering it as clay. Compiled only where setBore
        //    ran; every incumbent's verge shader is character-identical.
        #ifdef HD_BORE
        {
          float vBore = uBore.z
              * smoothstep(uBore.x - 14.0, uBore.x + 10.0, vAlongM)
              * (1.0 - smoothstep(uBore.y - 10.0, uBore.y + 14.0, vAlongM));
          alb = mix(alb, vec3(dot(alb, vec3(0.3333))) * vec3(1.0, 0.99, 0.965), vBore * 0.85);
          float ftl = dot(hdFloodTint, vec3(0.2126, 0.7152, 0.0722));
          if (ftl > 1e-5 && vBore > 0.001) {
            vec3 cc = ftl / max(hdFloodTint, vec3(1e-5));
            alb *= mix(vec3(1.0), cc, 0.65 * vBore);
          }
        }
        #endif

        diffuseColor.rgb *= alb;
        `,
      )
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = rough;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = 0.0;')
      .replace(
        '#include <normal_fragment_maps>',
        /* glsl */ `
        {
          vec3 n1 = texture2D(uGravelN, pg).xyz * 2.0 - 1.0;
          vec3 n2 = texture2D(uGrassN, pv).xyz * 2.0 - 1.0;
          vec2 nt = mix(n1.xy, n2.xy, mask) * (0.35 + 0.65 * vDetail) * mix(1.0, 0.6, uWet);
          // World-derived frame, deliberately, unlike the tarmac and the kerb:
          // the verge uv.x is UNSIGNED metres out from the tarmac edge and both
          // sides of the road share it, so no single across axis is "outward" for
          // both. Nothing here is handed — gravel and grass relief is isotropic —
          // so there is no side to get wrong.
          vec3 N = normalize(normal);
          vec3 up = abs(N.y) > 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
          vec3 T = normalize(cross(up, N));
          vec3 B = cross(N, T);
          normal = normalize(N + T * nt.x + B * nt.y);
        }
        `,
      )
      .replace('#include <aomap_fragment>', 'reflectedLight.indirectDiffuse *= ao;');
  };
  return m;
}
