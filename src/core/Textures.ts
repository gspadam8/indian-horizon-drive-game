/**
 * Shared procedural texture library. NO binary assets ship with this project, so
 * every map in the game is generated here at boot, once, and cached by key.
 *
 * OWNERSHIP: the texture agent owns the *implementations* in this file.
 * All other subsystems consume it through these signatures only — treat the
 * exported signatures as frozen.
 *
 * Conventions:
 *  - albedo/emissive textures are returned in SRGBColorSpace
 *  - normal / roughness / AO / height / mask textures stay in NoColorSpace
 *  - everything is tileable unless the name says `Sprite` or `Atlas`
 *  - `size` is a power of two
 *
 * ── how this file is built ─────────────────────────────────────────────────
 * Naive per-pixel `fbm()` calls are far too slow to generate a dozen 1024²
 * surfaces at boot (millions of integer hashes). Everything below is therefore
 * built from *fields*: a Float32Array of n² samples produced by a loop that
 *   1. precomputes the noise lattice once per octave (freq² hashes, not n²), and
 *   2. precomputes the per-axis lattice index + fade weight into small arrays of
 *      length n (identical for every row), so the inner loop is pure
 *      typed-array reads and multiplies.
 * That turns a 5-octave 1024² fbm from ~600 ms into ~20 ms. Surfaces then
 * compose a handful of fields with one flat per-pixel arithmetic pass.
 *
 * Tileability: every field wraps its lattice indices modulo an *integer*
 * frequency, so the result is exactly periodic on the unit torus. Anisotropic
 * (stretched/rotated) detail is produced by resampling a tileable field through
 * an **integer** 2×2 matrix — an integer matrix maps the torus onto itself, so
 * the result is still exactly tileable. Worley feature points wrap by whole
 * cells. There is no clamping or mirroring anywhere in the surface path.
 *
 * ── how to test a change to the noise primitives ───────────────────────────
 * DO NOT judge the hash by the correlation between neighbouring lattice cells.
 * The hash this file shipped with produced a visible diagonal crosshatch on
 * every surface in the game and its Pearson correlation along +x, +y, +x+y and
 * +x−y was 0.003, its output was uniform to χ² = 280 on 255 df, and it used
 * 99.6% of the available 32-bit range. It passed every obvious test.
 *
 * What the generators actually consume is not the hash value, it is
 *   (a) a THRESHOLD of it — `vId[i] > 0.55`, `pebId[i] > 0.62`,
 *       `chId[i] > 0.955` decide which cells become air voids, pebbles, stone
 *       chips, mould nubs, weeds; and
 *   (b) the top 8 bits as a GRADIENT DIRECTION for every octave of every fbm.
 * So test those. Take the 2-D power spectrum of the level set and of the
 * gradient field over a large lattice block and compare its peak with the mean.
 * For an ideal white source the max of N² exponential bins over their mean is
 * ln(N²) ≈ 12.5 at N = 512. Anything much above that is a discrete periodic
 * component, which on screen is a regular hatch. Measured here:
 *
 *                              old hash   this hash   ideal
 *     level set {h > 0.55}         76.5        11.2    12.5
 *     level set {h > 0.62}         75.9        13.2    12.5
 *     gradient direction x        105.3        12.2    12.5
 *     gradient direction y        113.8        11.4    12.5
 *     worley point jitter         163.6        13.1    12.5
 *     seed vs seed+1 agreement    125.9        14.2    12.5
 *
 * The same measurement on a minified copy of a generated map catches the
 * downstream half of the same defect: features arranged on a lattice moiré when
 * the surface is seen at a distance, which is why the artifact was strongest in
 * motion and invisible in a downscaled screenshot.
 */
import * as THREE from 'three';

// ───────────────────────────────────────────────────────── module-scope math

const TAU_ = Math.PI * 2;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const sstep = (e0: number, e1: number, x: number) => {
  const t = e0 === e1 ? (x < e0 ? 0 : 1) : clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
/** Largest power of two ≤ v (min 32). Keeps mip chains and AO pyramids exact. */
const p2 = (v: number) => { let s = 32; while (s * 2 <= v) s *= 2; return s; };

/**
 * sRGB OETF lookup, linear[0,1] → 8-bit. 4096 entries because the interesting
 * materials live in the dark end (asphalt albedo ≈ 0.02 linear) where a 256-entry
 * table would band badly. `Math.pow` per channel per pixel would cost ~60 ms per
 * 1024² surface; this costs one array read.
 */
const SRGB8 = new Uint8Array(4096);
for (let i = 0; i < 4096; i++) {
  const v = i / 4095;
  SRGB8[i] = Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
}
const enc = (v: number) => SRGB8[v <= 0 ? 0 : v >= 1 ? 4095 : (v * 4095) | 0];

/**
 * Sine in *turns* (one unit = 2π), from a 4096-entry table with linear
 * interpolation. Surfaces that need a periodic pattern — sand ripples, carbon
 * weave, tyre sipes, wood grain — evaluate one to three of these per texel, and
 * at a megapixel a `Math.sin` call costs ~15 ms where this costs ~3 ms. The
 * table is exact at the sample points and the interpolation error (< 1e-6) is
 * far below 8-bit output precision.
 */
const SIN_N = 4096;
const SIN_LUT = new Float32Array(SIN_N + 1);
for (let i = 0; i <= SIN_N; i++) SIN_LUT[i] = Math.sin((i / SIN_N) * Math.PI * 2);
function sinT(t: number): number {
  const x = (t - Math.floor(t)) * SIN_N;
  const i = x | 0, f = x - i;
  const a = SIN_LUT[i];
  return a + (SIN_LUT[i + 1] - a) * f;
}
const cosT = (t: number) => sinT(t + 0.25);

/** Deterministic small PRNG (mulberry32) for the canvas-drawn atlases. */
export function rng(seed: number): () => number {
  let a = (seed | 0) + 0x6d2b79f5;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─────────────────────────────────────────────────────────── noise primitives

/**
 * ── the shared hash, and why it is written this way ────────────────────────
 *
 * Every noise primitive in this file bottoms out here, so a weakness here is a
 * weakness in every texture in the game. The previous implementation was
 *
 *     h = (x*374761393 + y*668265263 + seed*1274126177) | 0;
 *     h = (h ^ (h >>> 13)) * 1274126177;
 *     return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
 *
 * and it arranged every hash-gated feature in this file on a regular diagonal
 * lattice — visible directly in the concrete normal map's air voids, and
 * measurable in the painted-metal flake as a spectral spike at exactly the
 * diagonal Nyquist. Two faults:
 *
 *  1. the coordinates are folded into ONE integer linearly (x·A + y·B), so the
 *     hash is really a function of a single index and every lattice point on a
 *     line x·A + y·B = const is drawn from the same 1-D sequence;
 *  2. one xor-shift-multiply is not an avalanche. What it actually is, for the
 *     top bits that everything reads, is *multiplicative (Weyl) hashing* — and
 *     the level sets of a Weyl sequence are Sturmian, i.e. regular stripes.
 *     Because A and B are the same order of magnitude those stripes run
 *     diagonally.
 *
 * That failure is invisible to the obvious test. The Pearson correlation
 * between neighbouring cells along +x, +y, +x+y and +x−y is ~0.003 for the old
 * hash — it passes — and the output is uniform to χ² = 280 on 255 df. The
 * statistic that fails is the *spatial spectrum of a level set*, which is what
 * the generators here actually consume: they gate features on predicates like
 * `id > 0.55` (air voids, pebbles, stone chips, weeds, mould nubs) and they
 * turn the top 8 bits into a gradient direction. Measured on a 512² lattice as
 * peak/mean of the 2-D power spectrum, where white noise gives ln(512²) ≈ 12.5:
 *
 *                              old        new      ideal
 *     level set {h > 0.55}    76.5       11.2       12.5
 *     gradient direction x   105.3       12.2       12.5
 *     gradient direction y   113.8       11.4       12.5
 *
 * So: mix each coordinate on its own with a real integer mixer *before*
 * combining, and finish with a real finalizer. This is MurmurHash3_x86_32 — the
 * per-word (multiply, rotate, multiply) block step, the (rotate, multiply-add)
 * accumulate, and fmix32 at the end.
 *
 * JavaScript detail that is easy to get wrong, and which the old code got
 * wrong: `*` on two 32-bit integers overflows the 53-bit mantissa and silently
 * drops low bits, so every multiply must be `Math.imul`. `<<`, `>>>` and `^`
 * coerce to int32, which is what we want, but only if nothing has already been
 * rounded away by a float multiply.
 */
const MUR_C1 = 0xcc9e2d51;
const MUR_C2 = 0x1b873593;

/** MurmurHash3 block step: mix one 32-bit word into the running state. */
function murWord(h: number, v: number): number {
  let k = Math.imul(v | 0, MUR_C1);
  k = (k << 15) | (k >>> 17);                 // rotl32(k, 15)
  k = Math.imul(k, MUR_C2);
  h ^= k;
  h = (h << 13) | (h >>> 19);                 // rotl32(h, 13)
  return (Math.imul(h, 5) + 0xe6546b64) | 0;
}

/** MurmurHash3 finalizer (fmix32) — full 32-bit avalanche. */
function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) | 0;
}

/**
 * Deterministic 2-D integer hash → full int32. Prefer this over `hash2` when
 * the result is going to be quantised anyway (a table index, a bucket, a
 * boolean): it skips the float round-trip and lets you pick well-mixed bits
 * directly. `hash2` is exactly `hash2i` scaled into [0,1).
 */
export function hash2i(x: number, y: number, seed = 0): number {
  let h = murWord(seed | 0, x);
  h = murWord(h, y);
  return fmix32(h ^ 8);                       // ^ byte length, as Murmur3 does
}

/** Deterministic 32-bit hash → [0,1). */
export function hash2(x: number, y: number, seed = 0): number {
  return (hash2i(x, y, seed) >>> 0) / 4294967296;
}

/** 3-D companion to `hash2i`. */
export function hash3i(x: number, y: number, z: number, seed = 0): number {
  let h = murWord(seed | 0, x);
  h = murWord(h, y);
  h = murWord(h, z);
  return fmix32(h ^ 12);
}

/** 3-D companion to `hash2`, for the volumetric noise variant. */
export function hash3(x: number, y: number, z: number, seed = 0): number {
  return (hash3i(x, y, z, seed) >>> 0) / 4294967296;
}

/**
 * 256 unit gradients, precomputed. Gradient noise needs cos/sin per lattice
 * corner; a table indexed by the hash removes 8 transcendentals per sample.
 */
const GN = 256;
const GRADX = new Float32Array(GN);
const GRADY = new Float32Array(GN);
for (let i = 0; i < GN; i++) {
  const a = ((i + 0.5) / GN) * TAU_;
  GRADX[i] = Math.cos(a); GRADY[i] = Math.sin(a);
}
/**
 * Gradient index straight off the integer hash. The top 8 bits are used because
 * fmix32's last step is `h ^= h >>> 16`, which leaves the high half as well
 * mixed as the low half — but take them from the *integer*, not from
 * `hash2()`'s float, so nothing depends on the division.
 */
const gidxi = (hi: number) => (hi >>> 24) & (GN - 1);
/** 2-D gradient noise peaks at ±1/√2; scale to fill [-1,1]. */
const GRAD_NORM = Math.SQRT2;

/**
 * 256 unit vectors on the sphere for the 3-D variant, laid out on a Fibonacci
 * spiral so the directions are near-uniformly spread (a naive
 * `azimuth = h1·2π, cos(polar) = 2h2 − 1` needs two hashes and four
 * transcendentals *per lattice corner*, i.e. 8 per sample).
 */
const GRAD3X = new Float32Array(GN);
const GRAD3Y = new Float32Array(GN);
const GRAD3Z = new Float32Array(GN);
for (let i = 0; i < GN; i++) {
  const z = 1 - (2 * i + 1) / GN;
  const r = Math.sqrt(1 - z * z);
  const a = i * 2.399963229728653;            // golden angle
  GRAD3X[i] = Math.cos(a) * r;
  GRAD3Y[i] = Math.sin(a) * r;
  GRAD3Z[i] = z;
}

/** Tileable 2-D value noise on a `period`×`period` lattice. Returns [0,1]. */
export function valueNoise(x: number, y: number, period: number, seed = 0): number {
  const p = period < 1 ? 1 : period | 0;
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
  const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
  const x0 = ((xi % p) + p) % p, y0 = ((yi % p) + p) % p;
  const x1 = (x0 + 1) % p, y1 = (y0 + 1) % p;
  const a = hash2(x0, y0, seed), b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed), d = hash2(x1, y1, seed);
  const l0 = a + (b - a) * u, l1 = c + (d - c) * u;
  return l0 + (l1 - l0) * v;
}

/**
 * Tileable 2-D **gradient** (Perlin-style) noise on a `period`×`period` lattice.
 * Returns [-1,1]. Value noise alone is blocky and axis-aligned — its extrema sit
 * on lattice points, which shows up as a visible grid on anything large (terrain,
 * cliff faces). Gradient noise puts zeros on the lattice instead, so the
 * structure is isotropic.
 */
export function gradNoise(x: number, y: number, period = 1, seed = 0): number {
  const p = period < 1 ? 1 : period | 0;
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
  const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
  const x0 = ((xi % p) + p) % p, y0 = ((yi % p) + p) % p;
  const x1 = (x0 + 1) % p, y1 = (y0 + 1) % p;
  const ga = gidxi(hash2i(x0, y0, seed)), gb = gidxi(hash2i(x1, y0, seed));
  const gc = gidxi(hash2i(x0, y1, seed)), gd = gidxi(hash2i(x1, y1, seed));
  const na = GRADX[ga] * xf + GRADY[ga] * yf;
  const nb = GRADX[gb] * (xf - 1) + GRADY[gb] * yf;
  const nc = GRADX[gc] * xf + GRADY[gc] * (yf - 1);
  const nd = GRADX[gd] * (xf - 1) + GRADY[gd] * (yf - 1);
  const l0 = na + (nb - na) * u, l1 = nc + (nd - nc) * u;
  return (l0 + (l1 - l0) * v) * GRAD_NORM;
}

/**
 * Tileable 3-D gradient noise on a `period`³ lattice, [-1,1]. Used for
 * volumetric work (cloud/fog/smoke density) where a 2-D slice would swim.
 */
export function gradNoise3(x: number, y: number, z: number, period = 1, seed = 0): number {
  const p = period < 1 ? 1 : period | 0;
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
  const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
  const w = zf * zf * zf * (zf * (zf * 6 - 15) + 10);
  const x0 = ((xi % p) + p) % p, y0 = ((yi % p) + p) % p, z0 = ((zi % p) + p) % p;
  const x1 = (x0 + 1) % p, y1 = (y0 + 1) % p, z1 = (z0 + 1) % p;
  let acc0 = 0, acc1 = 0;
  for (let k = 0; k < 2; k++) {
    const zz = k === 0 ? z0 : z1;
    const dz = k === 0 ? zf : zf - 1;
    const c00 = dot3(x0, y0, zz, xf, yf, dz, seed);
    const c10 = dot3(x1, y0, zz, xf - 1, yf, dz, seed);
    const c01 = dot3(x0, y1, zz, xf, yf - 1, dz, seed);
    const c11 = dot3(x1, y1, zz, xf - 1, yf - 1, dz, seed);
    const l0 = c00 + (c10 - c00) * u, l1 = c01 + (c11 - c01) * u;
    const r = l0 + (l1 - l0) * v;
    if (k === 0) acc0 = r; else acc1 = r;
  }
  return (acc0 + (acc1 - acc0) * w) * 1.7;
}
/** One lattice corner's gradient · offset, gradient read from the sphere table. */
function dot3(ix: number, iy: number, iz: number, dx: number, dy: number, dz: number, seed: number): number {
  const g = gidxi(hash3i(ix, iy, iz, seed));
  return GRAD3X[g] * dx + GRAD3Y[g] * dy + GRAD3Z[g] * dz;
}

export interface FbmOptions {
  octaves?: number;
  frequency?: number;
  lacunarity?: number;
  gain?: number;
  seed?: number;
  /** 'grad' (default) = Perlin-style, isotropic. 'value' = cheaper, blockier. */
  kind?: 'grad' | 'value';
}

/** Tileable fractal noise. Returns roughly [0,1]. */
export function fbm(x: number, y: number, o: FbmOptions = {}): number {
  const octaves = o.octaves ?? 5, lac = o.lacunarity ?? 2, gain = o.gain ?? 0.5;
  const seed = o.seed ?? 0, value = o.kind === 'value';
  let sum = 0, amp = 1, norm = 0, f = o.frequency ?? 4;
  for (let i = 0; i < octaves; i++) {
    // Round the frequency to an integer: the lattice period and the sampling
    // frequency must be the same integer or the tile seam reopens.
    const fi = f < 1 ? 1 : Math.round(f);
    const v = value
      ? valueNoise(x * fi, y * fi, fi, seed + i * 101)
      : gradNoise(x * fi, y * fi, fi, seed + i * 101) * 0.5 + 0.5;
    sum += amp * v; norm += amp; amp *= gain; f *= lac;
  }
  return sum / norm;
}

/** Tileable 3-D fractal noise, [0,1]. */
export function fbm3(x: number, y: number, z: number, o: FbmOptions = {}): number {
  const octaves = o.octaves ?? 4, lac = o.lacunarity ?? 2, gain = o.gain ?? 0.5;
  const seed = o.seed ?? 0;
  let sum = 0, amp = 1, norm = 0, f = o.frequency ?? 4;
  for (let i = 0; i < octaves; i++) {
    const fi = f < 1 ? 1 : Math.round(f);
    sum += amp * (gradNoise3(x * fi, y * fi, z * fi, fi, seed + i * 131) * 0.5 + 0.5);
    norm += amp; amp *= gain; f *= lac;
  }
  return sum / norm;
}

/** Ridged variant — good for rock strata and cloud wisps. */
export function ridged(x: number, y: number, opts: FbmOptions = {}): number {
  return 1 - Math.abs(fbm(x, y, opts) * 2 - 1);
}

/**
 * Domain-warped fbm: `fbm(p + amount * fbm(p))`. Warping is what stops fractal
 * noise looking like fractal noise — it produces the swirled, flow-like
 * structure of eroded rock, rust and smoke.
 */
export function warpedFbm(x: number, y: number, amount = 0.25, o: FbmOptions = {}): number {
  const seed = o.seed ?? 0;
  const wx = fbm(x, y, { octaves: 3, frequency: 3, seed: seed + 911 }) * 2 - 1;
  const wy = fbm(x, y, { octaves: 3, frequency: 3, seed: seed + 4231 }) * 2 - 1;
  return fbm(x + wx * amount, y + wy * amount, o);
}

/** Tileable Worley / cellular noise. Returns distance to nearest feature point, ~[0,1]. */
export function worley(x: number, y: number, frequency = 8, seed = 0): number {
  const f = frequency < 2 ? 2 : frequency | 0;
  const fx = x * f, fy = y * f;
  const xi = Math.floor(fx), yi = Math.floor(fy);
  let best = 1e9;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = xi + ox, cy = yi + oy;
      const mx = ((cx % f) + f) % f, my = ((cy % f) + f) % f;
      const px = cx + hash2(mx, my, seed);
      const py = cy + hash2(mx, my, seed + 7919);
      const dx = px - fx, dy = py - fy;
      const d = dx * dx + dy * dy;
      if (d < best) best = d;
    }
  }
  return Math.min(1, Math.sqrt(best) * 1.35);
}

/** Worley F2−F1 — the cell *edge* field. Thin ridges: cracks, crazing, fractures. */
export function worleyEdge(x: number, y: number, frequency = 8, seed = 0): number {
  const f = frequency < 2 ? 2 : frequency | 0;
  const fx = x * f, fy = y * f;
  const xi = Math.floor(fx), yi = Math.floor(fy);
  let b1 = 1e9, b2 = 1e9;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = xi + ox, cy = yi + oy;
      const mx = ((cx % f) + f) % f, my = ((cy % f) + f) % f;
      const dx = cx + hash2(mx, my, seed) - fx;
      const dy = cy + hash2(mx, my, seed + 7919) - fy;
      const d = dx * dx + dy * dy;
      if (d < b1) { b2 = b1; b1 = d; } else if (d < b2) b2 = d;
    }
  }
  return Math.min(1, (Math.sqrt(b2) - Math.sqrt(b1)) * 1.6);
}

/** Writes a tileable warp offset for `p` into `out` (length ≥ 2). */
export function domainWarp(x: number, y: number, out: Float32Array | number[], amount = 0.25, frequency = 3, seed = 0): void {
  out[0] = (fbm(x, y, { octaves: 3, frequency, seed: seed + 911 }) * 2 - 1) * amount;
  out[1] = (fbm(x, y, { octaves: 3, frequency, seed: seed + 4231 }) * 2 - 1) * amount;
}

// ───────────────────────────────────────────────────────────── field engine

/** n² scalar field. */
export type Field = Float32Array;

interface Axis { i0: Int32Array; i1: Int32Array; t: Float32Array; u: Float32Array }
const axisCache = new Map<number, Axis>();
/**
 * Per-axis lattice indices + fade weights for an n-sample axis over an
 * `f`-cell lattice. Identical for every row and column, so it is computed once
 * and reused — this is the single biggest win in the whole file.
 */
function axisFor(n: number, f: number): Axis {
  const key = n * 4096 + f;
  let a = axisCache.get(key);
  if (a) return a;
  const i0 = new Int32Array(n), i1 = new Int32Array(n);
  const t = new Float32Array(n), u = new Float32Array(n);
  for (let x = 0; x < n; x++) {
    const p = ((x + 0.5) * f) / n;
    const c = Math.floor(p), fr = p - c;
    i0[x] = ((c % f) + f) % f;
    i1[x] = (i0[x] + 1) % f;
    t[x] = fr;
    u[x] = fr * fr * fr * (fr * (fr * 6 - 15) + 10);
  }
  a = { i0, i1, t, u };
  axisCache.set(key, a);
  return a;
}

/** Accumulate one tileable gradient-noise octave into `dst` (+= amp·v). */
function octaveGrad(dst: Field, n: number, f: number, seed: number, amp: number, mode: number): void {
  const gx = new Float32Array(f * f), gy = new Float32Array(f * f);
  for (let j = 0; j < f; j++) {
    for (let i = 0; i < f; i++) {
      const g = gidxi(hash2i(i, j, seed));
      gx[j * f + i] = GRADX[g]; gy[j * f + i] = GRADY[g];
    }
  }
  const A = axisFor(n, f);
  const i0 = A.i0, i1 = A.i1, tx = A.t, ux = A.u;
  const k = amp * GRAD_NORM;
  for (let y = 0; y < n; y++) {
    const r0 = i0[y] * f, r1 = i1[y] * f;
    const ty = tx[y], ty1 = ty - 1, v = ux[y];
    let o = y * n;
    for (let x = 0; x < n; x++) {
      const a0 = r0 + i0[x], a1 = r0 + i1[x], b0 = r1 + i0[x], b1 = r1 + i1[x];
      const fx0 = tx[x], fx1 = fx0 - 1;
      const na = gx[a0] * fx0 + gy[a0] * ty;
      const nb = gx[a1] * fx1 + gy[a1] * ty;
      const nc = gx[b0] * fx0 + gy[b0] * ty1;
      const nd = gx[b1] * fx1 + gy[b1] * ty1;
      const u = ux[x];
      const l0 = na + (nb - na) * u, l1 = nc + (nd - nc) * u;
      let s = l0 + (l1 - l0) * v;          // ≈ [-0.707, 0.707]
      // Both variants are scaled to [0, 0.7071] here so the ×GRAD_NORM in `k`
      // lands them on exactly [0,1] per octave — thresholding depends on it.
      if (mode === 1) s = 0.7071 - (s < 0 ? -s : s);      // ridged
      else if (mode === 2) s = s < 0 ? -s : s;            // billow
      dst[o++] += k * s;
    }
  }
}

/** Accumulate one tileable value-noise octave into `dst`, remapped to [-1,1]. */
function octaveValue(dst: Field, n: number, f: number, seed: number, amp: number, mode: number): void {
  const lat = new Float32Array(f * f);
  for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) lat[j * f + i] = hash2(i, j, seed) * 2 - 1;
  const A = axisFor(n, f);
  const i0 = A.i0, i1 = A.i1, ux = A.u;
  for (let y = 0; y < n; y++) {
    const r0 = i0[y] * f, r1 = i1[y] * f, v = ux[y];
    let o = y * n;
    for (let x = 0; x < n; x++) {
      const a = lat[r0 + i0[x]], b = lat[r0 + i1[x]];
      const c = lat[r1 + i0[x]], d = lat[r1 + i1[x]];
      const u = ux[x];
      const l0 = a + (b - a) * u, l1 = c + (d - c) * u;
      let s = l0 + (l1 - l0) * v;
      if (mode === 1) s = 1 - (s < 0 ? -s : s);
      else if (mode === 2) s = s < 0 ? -s : s;
      dst[o++] += amp * s;
    }
  }
}

export interface FieldFbmOptions extends FbmOptions {
  /** 'fbm' | 'ridged' (1−|n|, sharp crests) | 'billow' (|n|, puffy lobes). */
  mode?: 'fbm' | 'ridged' | 'billow';
  /** true → output [-1,1]; false (default) → [0,1]. */
  signed?: boolean;
}

/** Smooth (C1) bilinear sample — fade-weighted, so upsampling leaves no faceting. */
export function fieldSampleSmooth(src: Field, n: number, u: number, v: number): number {
  const fx = u * n - 0.5, fy = v * n - 0.5;
  let x0 = Math.floor(fx), y0 = Math.floor(fy);
  const rx = fx - x0, ry = fy - y0;
  const tx = rx * rx * rx * (rx * (rx * 6 - 15) + 10);
  const ty = ry * ry * ry * (ry * (ry * 6 - 15) + 10);
  x0 = ((x0 % n) + n) % n; y0 = ((y0 % n) + n) % n;
  const x1 = x0 + 1 === n ? 0 : x0 + 1, y1 = y0 + 1 === n ? 0 : y0 + 1;
  const r0 = y0 * n, r1 = y1 * n;
  const a = src[r0 + x0], b = src[r0 + x1], c = src[r1 + x0], d = src[r1 + x1];
  const l0 = a + (b - a) * tx, l1 = c + (d - c) * tx;
  return l0 + (l1 - l0) * ty;
}

interface UpAxis { i0: Int32Array; i1: Int32Array; w: Float32Array }
const upCache = new Map<number, UpAxis>();
/**
 * Per-axis indices and fade weights for resampling an m-sample axis up to n.
 * Same trick as `axisFor`: the mapping is identical for every row, so the inner
 * loop needs no floor, no modulo and no per-pixel weight evaluation.
 */
function upAxisFor(n: number, m: number): UpAxis {
  const key = n * 4096 + m;
  let a = upCache.get(key);
  if (a) return a;
  const i0 = new Int32Array(n), i1 = new Int32Array(n), w = new Float32Array(n);
  for (let x = 0; x < n; x++) {
    const fx = ((x + 0.5) * m) / n - 0.5;
    const c = Math.floor(fx), fr = fx - c;
    i0[x] = ((c % m) + m) % m;
    i1[x] = (i0[x] + 1) % m;
    w[x] = fr * fr * fr * (fr * (fr * 6 - 15) + 10);   // C1 fade: no faceting in derived normals
  }
  a = { i0, i1, w };
  upCache.set(key, a);
  return a;
}

/** Smooth (C1) upsample of a tileable m² field into an n² field. */
export function upsampleSmooth(dst: Field, n: number, src: Field, m: number): Field {
  const A = upAxisFor(n, m);
  const i0 = A.i0, i1 = A.i1, wx = A.w;
  for (let y = 0; y < n; y++) {
    const r0 = i0[y] * m, r1 = i1[y] * m, v = wx[y];
    let p = y * n;
    for (let x = 0; x < n; x++) {
      const a = src[r0 + i0[x]], b = src[r0 + i1[x]];
      const c = src[r1 + i0[x]], d = src[r1 + i1[x]];
      const u = wx[x];
      const l0 = a + (b - a) * u, l1 = c + (d - c) * u;
      dst[p++] = l0 + (l1 - l0) * v;
    }
  }
  return dst;
}

/** Reusable low-resolution staging buffers for the fieldFbm fast path. */
const lowBufs = new Map<number, Field>();
function lowBuf(m: number): Field {
  let b = lowBufs.get(m);
  if (!b) { b = new Float32Array(m * m); lowBufs.set(m, b); }
  return b;
}

/**
 * Fill `dst` with a tileable fractal field, normalised to fill its range.
 *
 * Two things happen here that are easy to get wrong:
 *
 * 1. **Contrast.** A sum of octaves is a sum of bounded random variables, so it
 *    piles up around 0.5: a raw 5-octave gradient fbm measures 0.25…0.79 with
 *    σ ≈ 0.12. Every `sstep(0.6, 0.9, mask)` written against it would silently
 *    select nothing. The field is therefore stretched to fill [0,1] (or [-1,1]),
 *    which is the equivalent of an artist's levels adjustment and makes
 *    thresholds mean what they say.
 *
 * 2. **Cost.** A field whose highest octave is far below the output Nyquist
 *    carries no information at full resolution, so it is generated at the
 *    smallest power of two that still oversamples its top octave ~6× and then
 *    upsampled with the C1 smooth sampler. For the large-scale masks that every
 *    material needs this is a 4–16× saving with no visible difference, and it is
 *    why the whole library fits in the boot budget.
 */
export function fieldFbm(dst: Field, n: number, o: FieldFbmOptions = {}): Field {
  const octaves = o.octaves ?? 5, lac = o.lacunarity ?? 2;
  const top = (o.frequency ?? 4) * Math.pow(lac, Math.max(0, octaves - 1));
  let m = 64;
  while (m < top * 6 && m < n) m *= 2;
  if (m < n) {
    const small = lowBuf(m);
    fieldFbmCore(small, m, o);
    upsampleSmooth(dst, n, small, m);
    return dst;
  }
  return fieldFbmCore(dst, n, o);
}

function fieldFbmCore(dst: Field, n: number, o: FieldFbmOptions = {}): Field {
  const octaves = o.octaves ?? 5, lac = o.lacunarity ?? 2, gain = o.gain ?? 0.5;
  const seed = o.seed ?? 0, value = o.kind === 'value';
  const mode = o.mode === 'ridged' ? 1 : o.mode === 'billow' ? 2 : 0;
  dst.fill(0);
  let amp = 1, norm = 0, f = o.frequency ?? 4;
  for (let i = 0; i < octaves; i++) {
    const fi = Math.max(2, Math.min(n, Math.round(f)));
    if (value) octaveValue(dst, n, fi, seed + i * 101, amp, mode);
    else octaveGrad(dst, n, fi, seed + i * 101, amp, mode);
    norm += amp; amp *= gain; f *= lac;
  }
  // Stretch to fill the requested range (see the contrast note above).
  return fieldNormalize(dst, n, o.signed ? -1 : 0, 1);
}

export interface WorleyOptions {
  /** 0 = perfect grid, 1 = fully random inside the cell. */
  jitter?: number;
  /**
   * Per-cell radius spread (0..0.5). Distances are divided by the cell radius,
   * i.e. a multiplicatively-weighted Voronoi — this is what gives *mixed-size*
   * stones rather than a uniform pebble grid. Above ~0.5 the 3×3 neighbourhood
   * can miss the true nearest cell; the artefact reads as an odd stone shape,
   * which is harmless here, but keep it ≤ 0.5.
   */
  radiusVar?: number;
  /** F1 (nearest distance, cell units, ~0…1). Required. */
  f1: Field;
  /** F2 − F1 edge field, if wanted. */
  edge?: Field | null;
  /** Per-pixel hash of the winning cell — use it to colour each stone. */
  id?: Field | null;
}

/**
 * Tileable Worley in one pass: F1, the F2−F1 edge field and the winning cell id.
 * Feature points are precomputed per cell (freq² hashes) and neighbour lookups
 * wrap by whole cells, so the tile edge is exact.
 */
export function fieldWorley(n: number, freq: number, seed: number, o: WorleyOptions): void {
  const f = Math.max(2, Math.min(n, freq | 0));
  const jit = o.jitter ?? 1, rv = o.radiusVar ?? 0;
  // Feature points are stored in a grid padded by one cell on every side, with
  // the border entries pre-offset by ±f. The 3×3 neighbour gather is then pure
  // indexing — no modulo, no branches — which matters because this loop runs
  // 9 million times for a single 1024² surface.
  const pw = f + 2;
  const pts = new Float32Array(pw * pw * 3);      // interleaved x, y, 1/radius²
  const ids = new Float32Array(pw * pw);
  for (let j = -1; j <= f; j++) {
    const wy = j < 0 ? -f : j >= f ? f : 0;
    const cj = ((j % f) + f) % f;
    for (let i = -1; i <= f; i++) {
      const wx = i < 0 ? -f : i >= f ? f : 0;
      const ci = ((i % f) + f) % f;
      const kk = (j + 1) * pw + (i + 1), k3 = kk * 3;
      pts[k3] = ci + 0.5 + (hash2(ci, cj, seed) - 0.5) * jit + wx;
      pts[k3 + 1] = cj + 0.5 + (hash2(ci, cj, seed + 7919) - 0.5) * jit + wy;
      const rad = 1 / (1 + (hash2(ci, cj, seed + 15487) - 0.5) * 2 * rv);
      pts[k3 + 2] = rad * rad;                    // squared: distances compared squared
      ids[kk] = hash2(ci, cj, seed + 26161);
    }
  }

  const f1 = o.f1, edge = o.edge ?? null, id = o.id ?? null;
  const sc = f / n;
  for (let y = 0; y < n; y++) {
    const fy = (y + 0.5) * sc, cy = fy | 0;
    for (let x = 0; x < n; x++) {
      const fx = (x + 0.5) * sc, cx = fx | 0;
      let b1 = 1e30, b2 = 1e30, bk = 0;
      for (let oy = 0; oy < 3; oy++) {
        const row = (cy + oy) * pw + cx;
        for (let ox = 0; ox < 3; ox++) {
          const kk = row + ox, k3 = kk * 3;
          const dx = pts[k3] - fx, dy = pts[k3 + 1] - fy;
          const d = (dx * dx + dy * dy) * pts[k3 + 2];
          if (d < b1) { b2 = b1; b1 = d; bk = kk; } else if (d < b2) b2 = d;
        }
      }
      const i = y * n + x;
      const r1 = Math.sqrt(b1);
      f1[i] = r1;
      if (edge) edge[i] = Math.sqrt(b2) - r1;
      if (id) id[i] = ids[bk];
    }
  }
}

/** Bilinear sample of a tileable field at UV (wraps). */
export function fieldSample(src: Field, n: number, u: number, v: number): number {
  const fx = u * n - 0.5, fy = v * n - 0.5;
  let x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  x0 = ((x0 % n) + n) % n; y0 = ((y0 % n) + n) % n;
  const x1 = x0 + 1 === n ? 0 : x0 + 1, y1 = y0 + 1 === n ? 0 : y0 + 1;
  const r0 = y0 * n, r1 = y1 * n;
  const a = src[r0 + x0], b = src[r0 + x1], c = src[r1 + x0], d = src[r1 + x1];
  const l0 = a + (b - a) * tx, l1 = c + (d - c) * tx;
  return l0 + (l1 - l0) * ty;
}

/**
 * Resample `src` through the torus map (a b / c d) plus an offset:
 *   su = a·u + b·v + ox,  sv = c·u + d·v + oy.
 * With **integer** a,b,c,d this maps the unit torus onto itself, so `dst` is
 * still exactly tileable. Used for anisotropic detail: pick a perpendicular
 * integer pair (e₁,e₂) and scale e₂ up to stretch the noise along e₁ — that is
 * how grass blades, brushed metal and wood grain get their direction without a
 * per-pixel rotation.
 */
export function fieldXform(dst: Field, src: Field, n: number, a: number, b: number, c: number, d: number, ox = 0, oy = 0): Field {
  const inv = 1 / n;
  // Shift the source coordinates into the positive range by whole tiles (a no-op
  // on the torus) so the inner loop can use `| 0` truncation and a single
  // conditional subtract instead of Math.floor and two modulos.
  const bias = 16 + Math.abs(a) + Math.abs(b) + Math.abs(c) + Math.abs(d);
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    const bu = b * v + ox + bias, bv = d * v + oy + bias;
    let o = y * n;
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) * inv;
      const sxf = (a * u + bu) * n - 0.5, syf = (c * u + bv) * n - 0.5;
      let x0 = sxf | 0, y0 = syf | 0;
      const tx = sxf - x0, ty = syf - y0;
      x0 %= n; y0 %= n;
      const x1 = x0 + 1 === n ? 0 : x0 + 1, y1 = y0 + 1 === n ? 0 : y0 + 1;
      const r0 = y0 * n, r1 = y1 * n;
      const p0 = src[r0 + x0], p1 = src[r0 + x1], p2 = src[r1 + x0], p3 = src[r1 + x1];
      const l0 = p0 + (p1 - p0) * tx, l1 = p2 + (p3 - p2) * tx;
      dst[o++] = l0 + (l1 - l0) * ty;
    }
  }
  return dst;
}

/** dst = src warped by (wx,wy)·amount. Both warp fields are read as [0,1]. */
export function fieldWarp(dst: Field, src: Field, n: number, wx: Field, wy: Field, amount: number): Field {
  const inv = 1 / n;
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    let o = y * n;
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) * inv;
      dst[o] = fieldSample(src, n, u + (wx[o] * 2 - 1) * amount, v + (wy[o] * 2 - 1) * amount);
      o++;
    }
  }
  return dst;
}

/**
 * Rescale a field so its min/max land on [lo,hi].
 *
 * CAUTION — this fixes a field's *range*, not its *distribution*, so a
 * threshold written against its output does not select a fixed fraction of the
 * surface. The scale comes from two order statistics, and for a low-frequency
 * field those two samples are drawn from very few lattice cells: a 4-octave
 * field at base frequency 4 has only 16 cells in its first octave. Perturb the
 * noise source and the extremes move, which shifts the whole distribution.
 *
 * Measured when this file's hash was replaced: the 4-octave/frequency-4 field
 * behind `genRustMetal` moved from mean 0.540 to 0.467 with identical octave
 * counts, frequencies and seeds, and the rust coverage that was carved out of it
 * with three hard thresholds moved with it — mean metalness 0.618 -> 0.747.
 *
 * **If a surface's coverage is part of its look, do not threshold this — carve
 * with `fieldLevels`,** which asks for the top x% of a field and gets exactly
 * that. Measured over five noise realisations, on the field behind
 * `genRustMetal`:
 *
 *                                  mean bloom     mean thick     mean crust
 *     hard thresholds             0.448…0.643    0.124…0.245    0.014…0.026
 *     two-percentile normalise    0.518…0.609    0.192…0.241    0.031…0.048
 *     `fieldLevels`               0.588…0.593    0.227…0.238    0.034…0.038
 *
 * Note the middle row: rescaling on p10/p90 instead of min/max is *not* enough
 * on its own. It pins two points of the distribution, and a realisation whose
 * shape between them differs — one of the five has median 0.545 against 0.474
 * for the others — still moves the coverage by a third. Only selecting by
 * quantile is invariant.
 *
 * This function is deliberately left alone: it is what every generator's
 * contrast stretch is built on (see `fieldFbmCore`), so changing its behaviour
 * would move every surface at once.
 */
export function fieldNormalize(dst: Field, n: number, lo = 0, hi = 1): Field {
  const np = n * n;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < np; i++) { const v = dst[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const s = mx - mn > 1e-9 ? (hi - lo) / (mx - mn) : 0;
  for (let i = 0; i < np; i++) dst[i] = lo + (dst[i] - mn) * s;
  return dst;
}

/**
 * Quantile bin count. The returned value is exact to one bin width —
 * (max−min)/4096, i.e. ~2e-4 for the usual [0,1] field — which is two orders of
 * magnitude below any threshold anyone writes, and the histogram costs two
 * linear passes instead of the O(n² log n) of a sort. That matters: a 1024²
 * surface is a megapixel, and sorting it would cost more than generating it.
 */
const QBINS = 4096;
const qhist = new Int32Array(QBINS);

/**
 * Values at the given quantiles of a field. `qs` must be **ascending**, in
 * [0,1]; the returned values ascend with them. `out` is reused if given.
 *
 * Quantiles of a discrete sample: where many texels share one value — a
 * clamped field with a spike at 0 or 1 — every quantile inside the spike
 * returns a value inside it, so the coverage either side of the returned level
 * jumps. That is a property of the field, not of this estimator.
 */
export function fieldQuantiles(src: Field, n: number, qs: readonly number[], out: number[] = []): number[] {
  const np = n * n, k = qs.length;
  out.length = k;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < np; i++) { const v = src[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  if (!(mx - mn > 1e-9)) { out.fill(mn); return out; }

  qhist.fill(0);
  const sc = QBINS / (mx - mn), inv = 1 / sc;
  for (let i = 0; i < np; i++) {
    let b = (src[i] - mn) * sc | 0;
    if (b >= QBINS) b = QBINS - 1;
    qhist[b]++;
  }
  // One walk over the bins emits every requested quantile, interpolating
  // linearly across the bin the rank falls in.
  let cum = 0, j = 0;
  for (let b = 0; b < QBINS && j < k; b++) {
    const c = qhist[b], next = cum + c;
    while (j < k && qs[j] * np <= next) {
      out[j] = mn + (b + (c > 0 ? (qs[j] * np - cum) / c : 0)) * inv;
      j++;
    }
    cum = next;
  }
  while (j < k) out[j++] = mx;
  return out;
}

/**
 * Levels that select the given **coverage fractions** of a field: the value
 * returned for `frac` is the one that exactly `frac` of the texels reach.
 * `fracs` must be **descending** (so the returned levels ascend).
 *
 *     const [t] = fieldLevels(f, n, [0.12]);   // t = the top 12% of this field
 *     const rust = sstep(t, 1, f[i]);
 *
 * This is how to carve a surface whose coverage is part of its look. A hard
 * threshold on a `fieldNormalize`d field says *where* to cut on a scale whose
 * meaning depends on which noise happened to produce the field; a level says
 * *how much* to cut, which is what the art direction is actually specified in,
 * and is invariant to the realisation. See the note on `fieldNormalize` for the
 * measurement that motivates it and `RUST_COVER` for a worked example.
 */
export function fieldLevels(src: Field, n: number, fracs: readonly number[], out: number[] = []): number[] {
  const qs = new Array<number>(fracs.length);
  for (let i = 0; i < fracs.length; i++) qs[i] = 1 - fracs[i];
  return fieldQuantiles(src, n, qs, out);
}

/** Separable wrapping binomial blur, `passes` × 3-tap. `tmp` must be n². */
export function fieldBlur(dst: Field, tmp: Field, n: number, passes = 1): Field {
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < n; y++) {
      const r = y * n;
      for (let x = 0; x < n; x++) {
        const xm = x === 0 ? n - 1 : x - 1, xp = x + 1 === n ? 0 : x + 1;
        tmp[r + x] = dst[r + xm] * 0.25 + dst[r + x] * 0.5 + dst[r + xp] * 0.25;
      }
    }
    for (let y = 0; y < n; y++) {
      const ym = (y === 0 ? n - 1 : y - 1) * n, yp = (y + 1 === n ? 0 : y + 1) * n, r = y * n;
      for (let x = 0; x < n; x++) {
        dst[r + x] = tmp[ym + x] * 0.25 + tmp[r + x] * 0.5 + tmp[yp + x] * 0.25;
      }
    }
  }
  return dst;
}

/**
 * Scratch buffer pool. A 1024² surface wants ~10 float fields (40 MB); churning
 * that per material would thrash the GC during boot. Buffers are recycled
 * between surfaces and the pool is trimmed afterwards.
 */
class BufPool {
  private free: Field[] = [];
  private used: Field[] = [];
  constructor(readonly n: number) {}
  take(zero = false): Field {
    const b = this.free.pop() ?? new Float32Array(this.n * this.n);
    if (zero) b.fill(0);
    this.used.push(b);
    return b;
  }
  release(keep = 4): void {
    for (const b of this.used) this.free.push(b);
    this.used.length = 0;
    if (this.free.length > keep) this.free.length = keep;
  }
}
const pools = new Map<number, BufPool>();
function poolFor(n: number): BufPool {
  let p = pools.get(n);
  if (!p) { p = new BufPool(n); pools.set(n, p); }
  return p;
}

// ─────────────────────────────────────────────────────────── canvas helpers

export function makeCanvas(size: number): { c: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  return { c, ctx };
}

/**
 * Fill an RGBA buffer from a per-pixel callback. `fn` receives normalised uv and
 * must write into `out` (0..255, length 4).
 */
export function generate(
  size: number,
  fn: (u: number, v: number, out: Uint8ClampedArray, i: number) => void,
): ImageData {
  const img = new ImageData(size, size);
  const d = img.data;
  const inv = 1 / size;
  const px = new Uint8ClampedArray(4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      px[0] = px[1] = px[2] = 0; px[3] = 255;
      fn((x + 0.5) * inv, (y + 0.5) * inv, px, i);
      d[i] = px[0]; d[i + 1] = px[1]; d[i + 2] = px[2]; d[i + 3] = px[3];
    }
  }
  return img;
}

/** Wrap an ImageData into a repeating THREE texture. */
export function toTexture(
  img: ImageData,
  { srgb = false, anisotropy = 8, repeat = 1, mips = true } = {},
): THREE.Texture {
  const { c, ctx } = makeCanvas(img.width);
  ctx.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = anisotropy;
  t.repeat.set(repeat, repeat);
  t.generateMipmaps = mips;
  t.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

export interface NormalOptions {
  /**
   * Physical height of the field's 0..1 range, in metres. Given together with
   * `tileMetres` the gradient becomes a real slope (dh/dx in the same units),
   * so a 2 mm aggregate grain and a 40 cm rock ledge both light correctly
   * without hand-tuned strengths.
   */
  heightScale?: number;
  /** World metres spanned by the tile — the other half of the aspect fix. */
  tileMetres?: number;
  /** Flip green if a consumer needs DirectX-convention normals. */
  invertG?: boolean;
  /**
   * Sparse per-texel tangent perturbation, amplitude in slope units. This is
   * how metallic flake is done: the flakes are far below texel size, so they
   * cannot live in the height field — they are injected straight into the
   * normal, where mip filtering averages them out with distance exactly as the
   * real sparkle does.
   */
  flake?: number;
  flakeSeed?: number;
  /** Fraction of texels that get a flake (default 0.28). */
  flakeDensity?: number;
}

/**
 * Sobel-free (Scharr) height→normal. Scharr's (3,10,3) kernel is far closer to
 * rotationally symmetric than Sobel's (1,2,1), which matters here because
 * aggregate grains and gravel are round: Sobel gives them faint diagonal
 * corners. Wraps at the edges so the normal map tiles with the height field.
 */
export function heightToNormal(height: Float32Array, size: number, strength = 2, opts: NormalOptions = {}): ImageData {
  const img = new ImageData(size, size);
  const d = img.data;
  // Scharr sum ≈ 32·dh/dpixel. Convert to a true slope when we know the scale.
  const k = opts.heightScale && opts.tileMetres
    ? (strength * opts.heightScale * size) / (32 * opts.tileMetres)
    : strength / 32;
  const gsign = opts.invertG ? -1 : 1;
  const flake = opts.flake ?? 0;
  const fseed = opts.flakeSeed ?? 7;
  const fthr = 1 - (opts.flakeDensity ?? 0.28);
  const ftab = flake > 0 ? flakeTable(fseed, fthr) : null;
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1 + size) % size) * size, y0 = y * size, yp = ((y + 1) % size) * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size, xp = (x + 1) % size;
      const h00 = height[ym + xm], h10 = height[ym + x], h20 = height[ym + xp];
      const h01 = height[y0 + xm], h21 = height[y0 + xp];
      const h02 = height[yp + xm], h12 = height[yp + x], h22 = height[yp + xp];
      const dx = 3 * h20 + 10 * h21 + 3 * h22 - 3 * h00 - 10 * h01 - 3 * h02;
      const dy = 3 * h02 + 10 * h12 + 3 * h22 - 3 * h00 - 10 * h10 - 3 * h20;
      // N = normalize(-dh/du, -dh/dv, 1). Texture rows run *down* the image but
      // three.js uploads with flipY, so v = 1 − row/size and -dh/dv = +dh/drow.
      let nx = -dx * k, ny = dy * k * gsign, nz = 1;
      if (ftab) {
        // Index into a 2048-entry (dx,dy) table. This used to be
        // `(imul(x,0x9E37) ^ imul(y,0x85EB)) & 2047`, which is the same class of
        // defect as the old `hash2`: masking to 11 bits keeps only
        // `1591·x xor 1515·y mod 2048`, so which texels carry a flake was a
        // regular diagonal lattice — measurable as a spectral spike at exactly
        // the diagonal Nyquist, f = (n/2, n/2), in the painted-metal normal map.
        // A real hash costs ~8 imuls on a 256² tile, i.e. under a millisecond.
        const fk = ((hash2i(x, y, fseed) >>> 21) & 2047) << 1;
        nx += ftab[fk] * flake;
        ny += ftab[fk + 1] * flake;
      }
      const l = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      nx *= l; ny *= l; nz *= l;
      const i = (y0 + x) * 4;
      d[i] = (nx * 0.5 + 0.5) * 255;
      d[i + 1] = (ny * 0.5 + 0.5) * 255;
      d[i + 2] = (nz * 0.5 + 0.5) * 255;
      d[i + 3] = 255;
    }
  }
  return img;
}

const flakeTables = new Map<string, Float32Array>();
/** Sparse unit vectors for metallic-flake normal perturbation. */
function flakeTable(seed: number, thr: number): Float32Array {
  const key = `${seed}:${thr}`;
  let t = flakeTables.get(key);
  if (t) return t;
  t = new Float32Array(2048 * 2);
  for (let i = 0; i < 2048; i++) {
    if (hash2(i, 0, seed) <= thr) continue;          // most texels have no flake
    const a = hash2(i, 1, seed) * TAU_;
    t[i * 2] = Math.cos(a); t[i * 2 + 1] = Math.sin(a);
  }
  flakeTables.set(key, t);
  return t;
}

export interface AOOptions {
  /** Pyramid levels ≈ number of occlusion radii (default 3 → 2..8 texels). */
  levels?: number;
  /** 0..1 overall darkening. */
  strength?: number;
  heightScale?: number;
  tileMetres?: number;
  /** Reuse an output buffer. */
  out?: Float32Array | null;
}

/**
 * Multi-radius cavity / AO from a height field. NOT a copy of the height: it
 * compares each texel against the *mean* height over successively larger
 * neighbourhoods (a wrapping box pyramid), so a texel that sits below its local
 * average at several scales is occluded at all of them. That is what makes the
 * mortar between bricks, the gaps between gravel stones and the bottom of a
 * bark fissure read as physically deep instead of merely dark.
 *
 * Pyramid sampling costs ~1 read per level instead of the 8–32 taps a
 * gather-based AO would need, so it stays inside the boot budget.
 */
export function heightToAO(height: Float32Array, size: number, opts: AOOptions = {}): Float32Array {
  const np = size * size;
  const levels = Math.min(opts.levels ?? 3, Math.log2(size) - 1);
  const strength = opts.strength ?? 1;
  const hs = opts.heightScale ?? 1;
  const tile = opts.tileMetres ?? 1;
  const out = opts.out && opts.out.length === np ? opts.out : new Float32Array(np);

  // **Max** pyramid, wrapping. A mean pyramid answers "am I below average?",
  // which is nearly zero for a symmetric random field; a max pyramid answers
  // "how high is the tallest thing within radius r?", which is the actual
  // horizon that occludes this texel. That single change is the difference
  // between a washed-out grey map and cavities you can read.
  const mips: Float32Array[] = [height];
  let cur = height, cs = size;
  for (let l = 0; l < levels; l++) {
    const ns = cs >> 1;
    if (ns < 2) break;
    const next = new Float32Array(ns * ns);
    for (let y = 0; y < ns; y++) {
      const r0 = y * 2 * cs, r1 = (y * 2 + 1) * cs;
      for (let x = 0; x < ns; x++) {
        const c0 = x * 2, c1 = x * 2 + 1;
        const a = cur[r0 + c0], b = cur[r0 + c1], c = cur[r1 + c0], d = cur[r1 + c1];
        const m0 = a > b ? a : b, m1 = c > d ? c : d;
        next[y * ns + x] = m0 > m1 ? m0 : m1;
      }
    }
    mips.push(next);
    cur = next; cs = ns;
  }

  const metresPerTexel = tile / size;
  const L = mips.length;
  // Per-level horizon radius and weight, precomputed so the pixel loop is flat.
  const rk = new Float32Array(L), wt = new Float32Array(L);
  let wsum = 0;
  for (let l = 1; l < L; l++) {
    // 0.6 · r: the max within a 2^l box sits at ~0.6 of the box half-width on
    // average, and this is the only fudge factor in the model.
    rk[l] = (1 << l) * 0.5 * metresPerTexel * 0.6;
    wt[l] = 1 / l;          // near-field cavities dominate a cosine-weighted integral
    wsum += wt[l];
  }
  const invW = wsum > 0 ? strength / wsum : 0;
  // One pass over the output, reading every level per texel: the coarse mips are
  // tiny and stay in cache, so this beats L separate full-resolution passes.
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      const h0 = height[i];
      let acc = 0;
      for (let l = 1; l < L; l++) {
        const ms = size >> l;
        const dh = (mips[l][(y >> l) * ms + (x >> l)] - h0) * hs;
        // dh/(dh+r) ≈ sin of the horizon elevation angle; bounded, no sqrt.
        if (dh > 0) acc += wt[l] * (dh / (dh + rk[l]));
      }
      out[i] = 1 - clamp01(acc * invW);
    }
  }
  // The nearest-neighbour pyramid lookup leaves faint blocky steps; one cheap
  // binomial pass removes them without softening the cavities themselves.
  fieldBlur(out, new Float32Array(np), size, 1);
  return out;
}

// ─────────────────────────────────────────────────────────── material sets

/** A complete PBR set. Any map may be null if the surface doesn't need it. */
export interface MaterialMaps {
  map: THREE.Texture | null;
  normalMap: THREE.Texture | null;
  /** Packed: R = AO, G = roughness, B = metalness — bind as aoMap/roughnessMap/metalnessMap. */
  ormMap: THREE.Texture | null;
  /** Raw height field, for parallax or terrain displacement. */
  heightMap: THREE.Texture | null;
  /** World-space metres covered by one tile — callers set repeat from this. */
  tileMetres: number;
}

export type SurfaceName =
  | 'asphalt' | 'asphaltWorn' | 'concrete' | 'dirt' | 'gravel' | 'sand'
  | 'grass' | 'rock' | 'cliff' | 'bark' | 'metalPainted' | 'rustMetal'
  | 'kerb' | 'roadLine' | 'brick' | 'woodPlank' | 'carbonFibre' | 'tyre';

/** Global registry so nothing is generated twice. */
export class TextureLibrary {
  private cache = new Map<string, any>();
  constructor(public anisotropy = 8, public quality: 'low' | 'medium' | 'high' | 'ultra' = 'high') {}

  private sizeFor(base: number): number {
    const s = { low: 0.25, medium: 0.5, high: 1, ultra: 1 }[this.quality];
    return Math.max(64, Math.round(base * s));
  }

  private memo<T>(key: string, make: () => T): T {
    let v = this.cache.get(key);
    if (v === undefined) { v = make(); this.cache.set(key, v); }
    return v as T;
  }

  /**
   * Cache keys are the RESOLVED resolution, never the requested one.
   *
   * Every builder clamps the request — `RES` caps each surface by texel density,
   * masks and atlases snap to a power of two, and the blue-noise tile is always
   * 64². So `surface('rock', 1024)` (terrain) and `surface('rock', 512)` (props)
   * both produce the same 512² tile, and keying the cache on the *request* built
   * it twice. Measured at boot that was four duplicated surfaces (rock 512²,
   * grass 512², metalPainted 256², tyre 256²) and three duplicated blue-noise
   * tiles, for no difference in output at all.
   */
  private resSurface(name: SurfaceName, size: number): number {
    return p2(Math.min(this.sizeFor(size), RES[name] ?? 512));
  }

  /** Full PBR set for a named surface. */
  surface(name: SurfaceName, size = 1024): MaterialMaps {
    const n = this.resSurface(name, size);
    return this.memo(`surf:${name}:${n}`, () => buildSurface(name, n, this.anisotropy));
  }

  /** Single-channel greyscale utility texture (masks, gradients, ramps). */
  mask(name: 'smokePuff' | 'dustPuff' | 'sparkStreak' | 'lensDirt' | 'skidMark' | 'radialFade' | 'bokeh' | 'raindrop' | 'flare', size = 256): THREE.Texture {
    const n = p2(this.sizeFor(size));
    return this.memo(`mask:${name}:${n}`, () => buildMask(name, n, this.anisotropy));
  }

  /** RGBA sprite atlas; `cells` describes the grid. */
  atlas(name: 'foliage' | 'billboardTree' | 'debris' | 'hudIcons', size = 1024): { texture: THREE.Texture; cells: number } {
    const n = p2(this.sizeFor(size));
    return this.memo(`atlas:${name}:${n}`, () => buildAtlas(name, n, this.anisotropy));
  }

  /**
   * A blue-noise / bayer-style dither texture for TAA jitter and alpha stippling.
   * Real void-and-cluster blue noise (Ulichney): white noise would make dithered
   * LOD fades and stippled alpha crawl and clump.
   */
  blueNoise(size = 128): THREE.Texture {
    const n = Math.min(64, p2(size));             // 64² is the sweet spot: good spectrum, ~25 ms
    return this.memo(`bn:${n}`, () => {
      const rank = voidAndCluster(n);
      const img = new ImageData(n, n);
      const d = img.data;
      const inv = 255 / (n * n - 1);
      for (let i = 0, p = 0; i < n * n; i++, p += 4) {
        const v = Math.round(rank[i] * inv);
        d[p] = d[p + 1] = d[p + 2] = v; d[p + 3] = 255;
      }
      const t = toTexture(img, { anisotropy: 1, mips: false });
      t.minFilter = t.magFilter = THREE.NearestFilter;
      return t;
    });
  }

  dispose() {
    for (const v of this.cache.values()) {
      if (v?.isTexture) v.dispose();
      else if (v?.texture?.isTexture) v.texture.dispose();
      else if (v && typeof v === 'object') for (const k of Object.values(v)) (k as any)?.dispose?.();
    }
    this.cache.clear();
    pools.clear();
    axisCache.clear();
  }
}

/** Process-wide singleton, created by main.ts before any subsystem boots. */
export let textures: TextureLibrary = new TextureLibrary();
export function initTextures(anisotropy: number, quality: 'low' | 'medium' | 'high' | 'ultra') {
  textures = new TextureLibrary(anisotropy, quality);
  return textures;
}

// ──────────────────────────────────────────────────── surface build scaffold

/**
 * What a generator produces. The finisher turns it into textures: it is the
 * single place that bakes cavity AO, encodes sRGB and derives the normal, so
 * every material gets the same physically-consistent treatment.
 */
interface Build {
  n: number;
  /** Metres per tile. */
  tile: number;
  /** Height, 0..1. */
  h: Field;
  /** Physical amplitude of the full 0..1 height range, metres. */
  hMetres: number;
  /** Linear albedo, 3 floats per texel. */
  col: Float32Array;
  /** Perceptual roughness. */
  rgh: Field;
  /** Metalness, or null for pure dielectrics. */
  mtl: Field | null;
  /** How much cavity AO reaches the ORM.r channel (0..1). */
  ao: number;
  /**
   * How much cavity AO is multiplied into albedo. A small bake makes the
   * surface read as physical even under flat ambient or when a consumer forgets
   * to bind aoMap; too much double-darkens.
   */
  aoAlbedo: number;
  normalStrength: number;
  flake: number;
  aoLevels: number;
  wantHeight: boolean;
}

function newBuild(n: number, tile: number, P: BufPool): Build {
  return {
    n, tile,
    h: P.take(true),
    hMetres: 0.01,
    col: new Float32Array(n * n * 3),
    rgh: P.take(true),
    mtl: null,
    ao: 1,
    aoAlbedo: 0.3,
    normalStrength: 1,
    flake: 0,
    aoLevels: 5,
    wantHeight: false,
  };
}

function finish(b: Build, aniso: number): MaterialMaps {
  const n = b.n, np = n * n;
  const ao = heightToAO(b.h, n, {
    levels: b.aoLevels, strength: 1, heightScale: b.hMetres, tileMetres: b.tile,
  });

  const albedo = new ImageData(n, n);
  const ad = albedo.data;
  const col = b.col;
  for (let i = 0, p = 0, c = 0; i < np; i++, p += 4, c += 3) {
    const k = 1 - b.aoAlbedo * (1 - ao[i]);
    ad[p] = enc(col[c] * k);
    ad[p + 1] = enc(col[c + 1] * k);
    ad[p + 2] = enc(col[c + 2] * k);
    ad[p + 3] = 255;
  }

  const orm = new ImageData(n, n);
  const od = orm.data;
  const mtl = b.mtl;
  for (let i = 0, p = 0; i < np; i++, p += 4) {
    const a = 1 - b.ao * (1 - ao[i]);
    od[p] = a * 255;
    od[p + 1] = clamp01(b.rgh[i]) * 255;
    od[p + 2] = mtl ? clamp01(mtl[i]) * 255 : 0;
    od[p + 3] = 255;
  }

  let hTex: THREE.Texture | null = null;
  if (b.wantHeight) {
    const hi = new ImageData(n, n);
    const hd = hi.data;
    for (let i = 0, p = 0; i < np; i++, p += 4) {
      const v = clamp01(b.h[i]) * 255;
      hd[p] = hd[p + 1] = hd[p + 2] = v; hd[p + 3] = 255;
    }
    hTex = toTexture(hi, { anisotropy: aniso });
  }

  const normal = heightToNormal(b.h, n, b.normalStrength, {
    heightScale: b.hMetres, tileMetres: b.tile, flake: b.flake, flakeSeed: n + 3,
  });

  return {
    map: toTexture(albedo, { srgb: true, anisotropy: aniso }),
    normalMap: toTexture(normal, { anisotropy: aniso }),
    ormMap: toTexture(orm, { anisotropy: aniso }),
    heightMap: hTex,
    tileMetres: b.tile,
  };
}

/**
 * Per-material resolution ceiling. Texel density, not pixel count, is what
 * matters: asphalt at 1024 over a 4 m tile is 4 mm/texel, which is exactly the
 * scale of the aggregate we want to resolve. Carbon fibre only spans 8 cm, so
 * 256 is already 0.3 mm/texel.
 */
/**
 * NOT REQUESTED BY ANY SUBSYSTEM as of this pass, verified by grepping every
 * `textures.surface|mask|atlas` call site in src/:
 *
 *   surfaces  asphaltWorn   (roadMaterial.ts:163 documents why it was dropped —
 *                            the tarmac's macro layer is procedural now)
 *             cliff         (terrainMaterial.ts's LAYER_DEFS has five layers and
 *                            `rock` covers the steep ones)
 *   masks     bokeh, flare
 *   atlases   debris, hudIcons  (HUD_ICON is exported and the 8×8 glyph sheet is
 *                            built, but HUD.ts does not ask for it)
 *
 * Deleting them would save nothing at boot: `surface()`/`mask()`/`atlas()` are
 * lazy and memoised, so an unrequested entry is never built. They are kept
 * because `SurfaceName` and the mask/atlas unions are part of the frozen
 * exported signature. If you want them gone, remove the *union members* in
 * coordination with the consumers, not the generators.
 */
const RES: Record<SurfaceName, number> = {
  // The road is the one surface the player stares at for the whole game, and its
  // aggregate needs ~4 mm/texel to resolve at all.
  asphalt: 1024,
  // Ground surfaces: 512 over a 2–10 m tile is 4–20 mm/texel, and they are
  // almost always seen at a grazing angle where anisotropic filtering dominates.
  asphaltWorn: 512, grass: 512, rock: 512, cliff: 512,
  concrete: 512, dirt: 512, gravel: 512, sand: 512,
  // Object materials on sub-metre tiles: 256 is already 1–8 mm/texel.
  bark: 256, metalPainted: 256, rustMetal: 256, kerb: 256, roadLine: 256,
  brick: 256, woodPlank: 256, tyre: 256, carbonFibre: 256,
};

function buildSurface(name: SurfaceName, size: number, aniso: number): MaterialMaps {
  const n = p2(Math.min(size, RES[name] ?? 512));
  const P = poolFor(n);
  let b: Build;
  switch (name) {
    case 'asphalt': b = genAsphalt(n, false, P); break;
    case 'asphaltWorn': b = genAsphalt(n, true, P); break;
    case 'concrete': b = genConcrete(n, P); break;
    case 'dirt': b = genDirt(n, P); break;
    case 'gravel': b = genGravel(n, P); break;
    case 'sand': b = genSand(n, P); break;
    case 'grass': b = genGrass(n, P); break;
    case 'rock': b = genRock(n, false, P); break;
    case 'cliff': b = genRock(n, true, P); break;
    case 'bark': b = genBark(n, P); break;
    case 'metalPainted': b = genMetalPainted(n, P); break;
    case 'rustMetal': b = genRustMetal(n, P); break;
    case 'kerb': b = genKerb(n, P); break;
    case 'roadLine': b = genRoadLine(n, P); break;
    case 'brick': b = genBrick(n, P); break;
    case 'woodPlank': b = genWoodPlank(n, P); break;
    case 'carbonFibre': b = genCarbon(n, P); break;
    case 'tyre': b = genTyre(n, P); break;
  }
  const maps = finish(b, aniso);
  P.release();
  return maps;
}

/** Clamp a physically-motivated cell frequency so cells stay ≥ ~3.5 texels wide. */
function fq(n: number, target: number): number {
  const cap = (n / 3.5) | 0;
  return Math.max(4, Math.min(target, cap));
}

// ─────────────────────────────────────────────────────────────────── asphalt

/**
 * Asphalt is a *composite*: hard aggregate stones suspended in bitumen. Every
 * convincing feature comes from that fact — the grain in the normal map is
 * individual chippings, the light speckle is quartz-rich stone faces, the smooth
 * dark patches are bitumen that has migrated to the surface, and the cracks run
 * between stones rather than through them.
 *
 * Roughness variance matters more than the albedo here: a wet road is sold by
 * water pooling into the low-roughness bitumen patches while the aggregate tops
 * stay matte, and that only works if the dry roughness map already has range.
 *
 * `asphaltWorn` is the same recipe pushed towards a wheel track: oxidised
 * (lighter, greyer) binder, aggregate polished by tyres, longitudinal polish
 * streaks and oil staining. Blend it against `asphalt` across the road width —
 * baking a hard wheel-track band into a 4 m tile would repeat visibly.
 * Nothing requests it any more (see the note on `RES`); it costs nothing because
 * the cache is lazy, so it is left here rather than deleted.
 */
function genAsphalt(n: number, worn: boolean, P: BufPool): Build {
  const b = newBuild(n, 4, P);
  const np = n * n;
  const sd = worn ? 3100 : 100;

  // Two graded aggregate layers: 6 cm coarse chippings and 2.6 cm fine grading.
  const agF1 = P.take(), agId = P.take();
  fieldWorley(n, fq(n, 64), sd + 11, { jitter: 1, radiusVar: 0.45, f1: agF1, id: agId });
  const fiF1 = P.take(), fiId = P.take();
  fieldWorley(n, fq(n, 152), sd + 23, { jitter: 1, radiusVar: 0.4, f1: fiF1, id: fiId });
  // Sand-grade filler: below texel size, so it only lives as micro-roughness.
  const micro = fieldFbm(P.take(), n, { octaves: 2, frequency: fq(n, 240), seed: sd + 29, kind: 'value' });
  // Macro: age / binder migration / patch history.
  const macro = fieldFbm(P.take(), n, { octaves: 4, frequency: 3, seed: sd + 31 });
  const macro2 = fieldFbm(P.take(), n, { octaves: 3, frequency: 7, seed: sd + 37 });

  // Crack network: ridged fbm, domain-warped so the lines meander, then
  // thresholded near the crest so only the ridge tops survive as hairlines.
  const wx = fieldFbm(P.take(), n, { octaves: 3, frequency: 4, seed: sd + 41 });
  const wy = fieldFbm(P.take(), n, { octaves: 3, frequency: 4, seed: sd + 43 });
  const crackSrc = fieldFbm(P.take(), n, { octaves: 4, frequency: 9, seed: sd + 47, mode: 'ridged' });
  const crack = fieldNormalize(fieldWarp(P.take(), crackSrc, n, wx, wy, 0.07), n);
  // Secondary craquelure straight off the Worley edge field — real fatigue
  // cracking follows cell boundaries, which is exactly what F2−F1 gives us.
  const crzF1 = P.take(), crzE = P.take();
  fieldWorley(n, fq(n, 26), sd + 53, { jitter: 0.9, f1: crzF1, edge: crzE });

  // Longitudinal polish + oil. Stretched 8:1 along v via the integer torus map
  // (e1 = (0,1) along the road, e2 = (1,0) across, scaled 8×).
  const streakSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 6, seed: sd + 59 });
  const streak = fieldXform(P.take(), streakSrc, n, 8, 0, 0, 1);
  const oil = fieldFbm(P.take(), n, { octaves: 4, frequency: 5, seed: sd + 61, mode: 'billow' });

  const col = b.col, h = b.h, rgh = b.rgh;
  // Bitumen: fresh asphalt is one of the darkest surfaces outdoors (≈4% albedo);
  // oxidised binder greys out towards 10–12%.
  const binBase = worn ? 0.052 : 0.026;
  for (let i = 0, c = 0; i < np; i++, c += 3) {
    const mac = macro[i], mac2 = macro2[i];

    // ── stones. F1 is normalised distance; radius spread came from radiusVar.
    const coarse = clamp01((0.40 - agF1[i]) * 7);       // dome shoulder ≈ 1.4 mm
    const fine = clamp01((0.42 - fiF1[i]) * 7);
    // Bitumen-rich patches drown the aggregate rather than colouring over it.
    const tar = sstep(0.55, 0.78, mac * 0.7 + mac2 * 0.3);
    const stone = Math.max(coarse, fine * 0.72) * (1 - tar * 0.88);

    // ── cracks
    const crk = sstep(0.72, 0.94, crack[i]) * sstep(0.42, 0.70, mac2);
    const crz = (1 - sstep(0.0, 0.055, crzE[i])) * sstep(0.55, 0.85, mac) * (worn ? 0.85 : 0.45);
    const fracture = clamp01(Math.max(crk, crz * 0.8));

    // ── tyre polish / oil
    const pol = sstep(0.5, 0.95, streak[i]) * (worn ? 1 : 0.35);
    const oilStain = sstep(0.62, 0.9, oil[i]) * (worn ? 1 : 0.3);

    // ── albedo
    const binder = binBase * (0.8 + mac * 0.55) * (1 - tar * 0.22);
    // Stone colour by cell id: mostly grey granite, some pale quartzy chippings,
    // a minority of near-black basalt. Two decorrelated hashes from one id.
    const id = coarse > fine * 0.72 ? agId[i] : fiId[i];
    const idb = id * 97.13 - Math.floor(id * 97.13);
    let sr: number, sg: number, sb: number;
    if (id < 0.22) { sr = 0.030; sg = 0.030; sb = 0.033; }          // basalt
    else if (id > 0.86) { sr = 0.20; sg = 0.185; sb = 0.155; }      // limestone / quartz
    else { const g = 0.085 + idb * 0.085; sr = g * 1.03; sg = g; sb = g * 0.97; }
    // Polished stone faces gain a little value; the exposed face is what a tyre
    // actually touches, so this is where the road looks lighter in the tracks.
    const polK = 1 + pol * 0.35 * stone;
    let r = mix(binder, sr * polK, stone);
    let g = mix(binder, sg * polK, stone);
    let bl = mix(binder * 1.02, sb * polK, stone);
    // micro filler breaks up the binder without touching stone colour
    const mk = 0.9 + micro[i] * 0.2;
    r *= mk; g *= mk; bl *= mk;
    // oil darkens and warms very slightly
    const ok = 1 - oilStain * 0.42;
    r *= ok; g *= ok * 0.985; bl *= ok * 0.96;
    // cracks are voids: they read almost black and hold grit
    const ck = 1 - fracture * 0.62;
    col[c] = r * ck; col[c + 1] = g * ck; col[c + 2] = bl * ck;

    // ── height: binder plane + protruding stones − crack depth
    h[i] = 0.28 + mac * 0.10 * (1 - tar * 0.6)
      + stone * 0.52 + micro[i] * 0.07 * (1 - tar)
      - fracture * 0.34 - tar * 0.05;

    // ── roughness. Range is the whole point: matte stone 0.88, bled binder 0.5,
    // polished track 0.6, oil film 0.3, gritty crack 0.95.
    let rg = 0.90 - stone * 0.05 + (1 - micro[i]) * 0.04;
    rg = mix(rg, 0.52, tar);
    rg = mix(rg, 0.60, pol * (0.4 + stone * 0.6));
    rg = mix(rg, 0.30, oilStain * 0.85);
    rg = mix(rg, 0.95, fracture);
    rgh[i] = rg;
  }

  b.hMetres = 0.006;
  b.normalStrength = 1.15;
  b.aoAlbedo = 0.28;
  b.ao = 0.85;
  return b;
}

// ────────────────────────────────────────────────────────────────── concrete

/**
 * Cast concrete. The identifiable cues are not the colour (which is nearly
 * uniform) but: fine air-void porosity, aggregate "ghosting" where stones sit
 * just under the surface, the horizontal seam left by the form boards, rust
 * bleed weeping down from rebar/fixings, and blotchy water discolouration.
 */
function genConcrete(n: number, P: BufPool): Build {
  const b = newBuild(n, 3, P);
  const np = n * n;

  // Air voids: sparse, sharp-edged pits. Worley F1 with low jitter gives round
  // bubbles; the id gate makes only some cells actually pit.
  const vF1 = P.take(), vId = P.take();
  fieldWorley(n, fq(n, 110), 211, { jitter: 1, radiusVar: 0.35, f1: vF1, id: vId });
  // Aggregate ghosting — barely-there lumps under the cream layer.
  const gF1 = P.take();
  fieldWorley(n, fq(n, 30), 223, { jitter: 1, radiusVar: 0.3, f1: gF1 });
  const grain = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 160), seed: 227, kind: 'value' });
  const blotch = fieldFbm(P.take(), n, { octaves: 4, frequency: 3, seed: 229 });
  const blotch2 = fieldFbm(P.take(), n, { octaves: 3, frequency: 11, seed: 233 });
  // Rust bleed: vertical smear = noise stretched 12:1 along v.
  const rustSrc = fieldFbm(P.take(), n, { octaves: 4, frequency: 5, seed: 239 });
  const rustStreak = fieldXform(P.take(), rustSrc, n, 12, 0, 0, 1);
  const rustGate = fieldFbm(P.take(), n, { octaves: 3, frequency: 4, seed: 241 });

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    // Two form-board seams per tile (1.5 m boards). Slight lip + darker line;
    // `sd` is the wrapped distance to the nearest seam, so it tiles.
    const sPhase = v * 2;
    const sd0 = Math.abs(sPhase - Math.floor(sPhase) - 0.0);
    const sdist = Math.min(sd0, 1 - sd0) * 0.5;   // in tile units
    const seam = sstep(0.010, 0.0, sdist);
    const seamLip = sstep(0.026, 0.010, sdist) * (1 - seam);
    // Rust bleeds *downward* from the seam: strong just below, fading over 25 cm.
    const below = sPhase - Math.floor(sPhase);
    const bleed = sstep(0.34, 0.0, below) * 0.9 + sstep(1.0, 0.62, below) * 0.1;

    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const gr = grain[i], bl0 = blotch[i], bl1 = blotch2[i];

      const pit = vId[i] > 0.55 ? clamp01((0.30 - vF1[i]) * 9) : 0;
      const ghost = clamp01((0.46 - gF1[i]) * 3.2) * 0.5;

      // Cement paste: 0.26–0.34 linear, cooled slightly where damp.
      const base = 0.285 * (0.86 + bl0 * 0.28) * (0.94 + gr * 0.12);
      const damp = sstep(0.58, 0.86, bl0 * 0.6 + bl1 * 0.4);
      let r = base * (1 + ghost * 0.10) * (1 - damp * 0.24);
      let g = base * (1 + ghost * 0.09) * (1 - damp * 0.22) * 0.985;
      let bb = base * (1 + ghost * 0.07) * (1 - damp * 0.16) * 0.96;

      // Rust bleed: iron oxide staining, strongly red, alpha-composited on top.
      const rust = clamp01(sstep(0.55, 0.92, rustStreak[i]) * bleed * sstep(0.4, 0.75, rustGate[i]) * 1.6);
      r = mix(r, 0.185, rust * 0.85);
      g = mix(g, 0.062, rust * 0.85);
      bb = mix(bb, 0.026, rust * 0.85);

      // seam line is dark and dirty
      const sk = 1 - seam * 0.42;
      col[c] = r * sk; col[c + 1] = g * sk; col[c + 2] = bb * sk;

      h[i] = 0.5 + bl0 * 0.10 + ghost * 0.10 + (gr - 0.5) * 0.10
        - pit * 0.55 - seam * 0.30 + seamLip * 0.12;

      rgh[i] = clamp01(0.80 + (gr - 0.5) * 0.10 + pit * 0.14 - damp * 0.10 + rust * 0.06 - ghost * 0.04);
    }
  }
  b.hMetres = 0.010;
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.35;
  b.ao = 1;
  return b;
}

// ────────────────────────────────────────────────────────────────────── dirt

/**
 * Dry clay track: cohesive clumps (not loose grains), pebbles pressed into the
 * surface, polygonal desiccation cracking, and dried ruts left by tyres.
 */
function genDirt(n: number, P: BufPool): Build {
  const b = newBuild(n, 3, P);
  const np = n * n;

  const clumpF1 = P.take(), clumpId = P.take();
  fieldWorley(n, fq(n, 22), 307, { jitter: 1, radiusVar: 0.45, f1: clumpF1, id: clumpId });
  const pebF1 = P.take(), pebId = P.take();
  fieldWorley(n, fq(n, 60), 311, { jitter: 1, radiusVar: 0.45, f1: pebF1, id: pebId });
  // Desiccation cracks: cell boundaries of a coarse Voronoi = mud polygons.
  const mudF1 = P.take(), mudE = P.take();
  fieldWorley(n, fq(n, 14), 313, { jitter: 0.85, f1: mudF1, edge: mudE });
  const grain = fieldFbm(P.take(), n, { octaves: 4, frequency: fq(n, 90), seed: 317, kind: 'value' });
  const macro = fieldFbm(P.take(), n, { octaves: 4, frequency: 3, seed: 331 });
  // Ruts: stretched 10:1 along v, plus fine longitudinal striation.
  const rutSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 3, seed: 337 });
  const rut = fieldXform(P.take(), rutSrc, n, 10, 0, 0, 1);
  const striSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 9, seed: 347 });
  const stri = fieldXform(P.take(), striSrc, n, 14, 0, 0, 2);

  const col = b.col, h = b.h, rgh = b.rgh;
  for (let i = 0, c = 0; i < np; i++, c += 3) {
    const mac = macro[i], gr = grain[i];
    const clump = clamp01((0.46 - clumpF1[i]) * 3.4);
    const pebble = pebId[i] > 0.62 ? clamp01((0.34 - pebF1[i]) * 7) : 0;
    const crack = (1 - sstep(0, 0.05, mudE[i])) * sstep(0.42, 0.72, mac);
    const rutV = sstep(0.35, 0.9, rut[i]);
    const striV = stri[i];

    // Clay: warm mid-brown, greyer and paler where sun-dried, darker in ruts
    // (compacted + slightly damp) — that contrast is what reads as "used".
    const dry = sstep(0.35, 0.75, mac);
    let r = mix(0.088, 0.150, dry) * (0.85 + gr * 0.3);
    let g = mix(0.060, 0.112, dry) * (0.85 + gr * 0.3);
    let bb = mix(0.038, 0.078, dry) * (0.85 + gr * 0.3);
    const rk = 1 - rutV * 0.30;
    r *= rk; g *= rk * 1.01; bb *= rk * 1.03;
    // pebbles are grey and cooler than the clay around them
    if (pebble > 0) {
      const pg = 0.09 + (pebId[i] * 53.7 - Math.floor(pebId[i] * 53.7)) * 0.11;
      r = mix(r, pg * 1.04, pebble); g = mix(g, pg, pebble); bb = mix(bb, pg * 0.98, pebble);
    }
    const ck = 1 - crack * 0.45;
    col[c] = r * ck; col[c + 1] = g * ck; col[c + 2] = bb * ck;

    h[i] = 0.42 + mac * 0.16 + clump * 0.20 + pebble * 0.30 + (gr - 0.5) * 0.12
      - crack * 0.42 - rutV * 0.16 + (striV - 0.5) * 0.06 * rutV;

    rgh[i] = clamp01(0.93 - pebble * 0.14 + (gr - 0.5) * 0.06 - rutV * 0.05 + crack * 0.04);
  }
  b.hMetres = 0.018;
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.4;
  b.wantHeight = true;
  return b;
}

// ──────────────────────────────────────────────────────────────────── gravel

/**
 * Loose gravel: densely packed stones with real depth. Two size grades are
 * combined with a max() so the small stones fill the interstices of the big
 * ones, and the height field spans a full stone diameter — the deep gaps are
 * what the cavity AO turns into the dark, crunchy look gravel has.
 */
function genGravel(n: number, P: BufPool): Build {
  const b = newBuild(n, 2, P);
  const np = n * n;

  const aF1 = P.take(), aId = P.take();
  fieldWorley(n, fq(n, 40), 401, { jitter: 1, radiusVar: 0.48, f1: aF1, id: aId });   // 5 cm
  const cF1 = P.take(), cId = P.take();
  fieldWorley(n, fq(n, 84), 409, { jitter: 1, radiusVar: 0.45, f1: cF1, id: cId });   // 2.4 cm
  const dF1 = P.take(), dId = P.take();
  fieldWorley(n, fq(n, 170), 419, { jitter: 1, radiusVar: 0.4, f1: dF1, id: dId });   // grit
  const grain = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 200), seed: 421, kind: 'value' });
  const dust = fieldFbm(P.take(), n, { octaves: 4, frequency: 6, seed: 431 });

  const col = b.col, h = b.h, rgh = b.rgh;
  for (let i = 0, c = 0; i < np; i++, c += 3) {
    // Rounded stone profile: sqrt() dome, so the silhouette is a circle rather
    // than the cone a linear ramp would give.
    const da = 0.44 - aF1[i], db = 0.44 - cF1[i], dc = 0.46 - dF1[i];
    const ha = da > 0 ? Math.sqrt(da * 2.27) * 1.0 : 0;
    const hb = db > 0 ? Math.sqrt(db * 2.27) * 0.62 : 0;
    const hc = dc > 0 ? Math.sqrt(dc * 2.17) * 0.34 : 0;
    let top = ha, id = aId[i];
    if (hb > top) { top = hb; id = cId[i]; }
    if (hc > top) { top = hc; id = dId[i]; }
    top = clamp01(top);

    // Stone palette: grey granite, warm sandstone, a few dark and a few pale.
    const idb = id * 31.7 - Math.floor(id * 31.7);
    let r: number, g: number, bb: number;
    if (id < 0.18) { r = 0.048; g = 0.046; bb = 0.045; }
    else if (id < 0.46) { const v = 0.10 + idb * 0.07; r = v * 1.06; g = v; bb = v * 0.93; }
    else if (id < 0.78) { const v = 0.135 + idb * 0.075; r = v * 1.16; g = v * 1.0; bb = v * 0.80; }
    else { const v = 0.20 + idb * 0.09; r = v; g = v * 0.99; bb = v * 0.96; }
    const gk = 0.86 + grain[i] * 0.28;
    r *= gk; g *= gk; bb *= gk;
    // Fine road dust settles in the gaps and mutes everything slightly.
    const dk = sstep(0.45, 0.85, dust[i]) * (1 - top) * 0.55;
    r = mix(r, 0.16, dk); g = mix(g, 0.135, dk); bb = mix(bb, 0.10, dk);
    col[c] = r; col[c + 1] = g; col[c + 2] = bb;

    h[i] = top * 0.92 + grain[i] * 0.06;
    rgh[i] = clamp01(0.86 - top * 0.10 + (1 - top) * 0.08 + (grain[i] - 0.5) * 0.06);
  }
  b.hMetres = 0.035;      // ~3.5 cm of stone relief: strong parallax + AO
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.5;       // deep interstitial shadow is the signature of gravel
  b.ao = 1;
  b.wantHeight = true;
  return b;
}

// ────────────────────────────────────────────────────────────────────── sand

/**
 * Sand: an almost featureless fine grain plus wind ripples. The ripples are a
 * directional sine whose phase is warped by fbm — a pure sine reads as
 * corrugated iron, the warp is what makes it read as wind. The phase uses an
 * *integer* wave vector so it stays exactly periodic on the tile.
 */
function genSand(n: number, P: BufPool): Build {
  const b = newBuild(n, 4, P);
  const np = n * n;

  const warp = fieldFbm(P.take(), n, { octaves: 4, frequency: 3, seed: 503, signed: true });
  const warp2 = fieldFbm(P.take(), n, { octaves: 3, frequency: 6, seed: 509, signed: true });
  const grain = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 220), seed: 521, kind: 'value' });
  const macro = fieldFbm(P.take(), n, { octaves: 4, frequency: 3, seed: 523 });
  // Sparse shell/pebble grit so the surface is not perfectly clean.
  const gF1 = P.take(), gId = P.take();
  fieldWorley(n, fq(n, 90), 541, { jitter: 1, radiusVar: 0.4, f1: gF1, id: gId });

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;
      // Primary ripple set: k = (3,11) → crests roughly across the wind.
      const ph1 = TAU_ * (3 * u + 11 * v) + warp[i] * 2.6;
      // Secondary, longer-wavelength set at a different angle (interference is
      // what gives real dune fields their broken crest lines).
      const ph2 = TAU_ * (7 * u - 2 * v) + warp2[i] * 1.9;
      // Sharpened crest: ripples are asymmetric, with a crisp top.
      const s1 = Math.sin(ph1), s2 = Math.sin(ph2);
      const rip = 0.68 * (s1 > 0 ? Math.pow(s1, 0.65) : -Math.pow(-s1, 1.4))
        + 0.32 * (s2 > 0 ? Math.pow(s2, 0.7) : -Math.pow(-s2, 1.3));
      const crest = clamp01(rip * 0.5 + 0.5);
      const grit = gId[i] > 0.80 ? clamp01((0.26 - gF1[i]) * 8) : 0;

      // Quartz sand: bright, warm, and slightly variable in mineral content.
      const mac = macro[i];
      const base = 0.30 * (0.88 + mac * 0.26) * (0.94 + grain[i] * 0.13);
      // Crests are drier and paler; troughs hold darker, damper, coarser sand.
      const ck = 0.90 + crest * 0.20;
      let r = base * 1.16 * ck, g = base * 0.99 * ck, bb = base * 0.68 * ck;
      if (grit > 0) { r = mix(r, 0.26, grit); g = mix(g, 0.25, grit); bb = mix(bb, 0.23, grit); }
      col[c] = r; col[c + 1] = g; col[c + 2] = bb;

      h[i] = 0.45 + rip * 0.22 + (grain[i] - 0.5) * 0.05 + grit * 0.10 + (mac - 0.5) * 0.12;
      rgh[i] = clamp01(0.90 - crest * 0.05 + (grain[i] - 0.5) * 0.05 - grit * 0.10);
    }
  }
  b.hMetres = 0.022;
  b.normalStrength = 0.9;
  b.aoAlbedo = 0.22;
  b.ao = 0.7;
  return b;
}

// ───────────────────────────────────────────────────────────────────── grass

/**
 * Ground grass as seen from a car: never a flat green, always a mix of blade
 * clumps at two scales, dry and lush zones, bare soil showing through, and
 * scattered weeds. Blades are made by resampling one isotropic field through
 * three different integer torus maps, each of which stretches it 6–8:1 along a
 * different direction — three interleaved sets of directional strokes, chosen
 * per clump, which is what stops the surface looking like carpet.
 *
 * Anti-tiling: the large-scale masks use mutually prime frequencies (3, 5, 7,
 * 11) and different seeds, so the lowest common repeat of the *visible* pattern
 * is the whole tile rather than a sub-multiple of it. At a 3 m tile the eye has
 * no lattice to lock onto.
 */
function genGrass(n: number, P: BufPool): Build {
  const b = newBuild(n, 3, P);
  const np = n * n;

  const lush = fieldFbm(P.take(), n, { octaves: 4, frequency: 3, seed: 601 });
  const lush2 = fieldFbm(P.take(), n, { octaves: 3, frequency: 5, seed: 607 });
  const soilM = fieldFbm(P.take(), n, { octaves: 4, frequency: 7, seed: 613 });
  const tone = fieldFbm(P.take(), n, { octaves: 3, frequency: 11, seed: 617 });

  const clF1 = P.take(), clId = P.take();
  fieldWorley(n, fq(n, 26), 619, { jitter: 1, radiusVar: 0.45, f1: clF1, id: clId });
  const tuF1 = P.take(), tuId = P.take();
  fieldWorley(n, fq(n, 68), 631, { jitter: 1, radiusVar: 0.35, f1: tuF1, id: tuId });

  // One shared isotropic source; low frequency, because the torus maps below
  // multiply it by up to 24× and a high-frequency source would alias.
  const src = fieldFbm(P.take(), n, { octaves: 3, frequency: 7, seed: 641 });
  // (e1 ‖ stroke, e2 ⟂ stroke × k):  (3,1)/(-8,24), (1,-3)/(24,8), (1,1)/(-9,9)
  const bA = fieldXform(P.take(), src, n, 3, 1, -8, 24);
  const bB = fieldXform(P.take(), src, n, 1, -3, 24, 8, 0.37, 0.11);
  const bC = fieldXform(P.take(), src, n, 1, 1, -9, 9, 0.71, 0.53);

  const col = b.col, h = b.h, rgh = b.rgh;
  for (let i = 0, c = 0; i < np; i++, c += 3) {
    const L = clamp01(lush[i] * 0.68 + lush2[i] * 0.32);
    const cid = clId[i];
    const clump = clamp01((0.50 - clF1[i]) * 3.0);
    const tuft = clamp01((0.42 - tuF1[i]) * 4.0);

    // Per-clump orientation preference; max() lets blades cross, as they do.
    const g0 = 0.55 + cid * 0.9;
    const g1 = 0.55 + (1 - cid) * 0.9;
    const g2 = 0.6 + Math.abs(cid - 0.5) * 1.4;
    let blade = bA[i] * g0;
    const t1 = bB[i] * g1; if (t1 > blade) blade = t1;
    const t2 = bC[i] * g2; if (t2 > blade) blade = t2;
    blade = clamp01((blade - 0.42) * 1.9);

    // Bare soil where the sward thins out.
    const soil = clamp01(sstep(0.60, 0.80, soilM[i]) * (1 - clump * 0.7) * 1.3);
    const cover = clamp01((0.30 + blade * 0.9) * (0.5 + clump * 0.75) * (1 - soil));

    // ── colour. Grass is dark: lush green sits near 6–9% linear reflectance and
    // dry straw near 14–18%. Getting this dark is most of the battle.
    const lr = 0.042, lg = 0.088, lb = 0.030;      // lush
    const dr = 0.158, dg = 0.132, db = 0.055;      // sun-bleached
    let r = mix(dr, lr, L), g = mix(dg, lg, L), bb = mix(db, lb, L);
    // Per-blade value: tips catch light, bases sit in shade. `tone` adds the
    // patch-to-patch hue drift that real turf has at dandelion scale.
    const tk = 0.78 + blade * 0.55 + (tone[i] - 0.5) * 0.28;
    r *= tk; g *= tk; bb *= tk;
    // Soil showing through: warm, desaturated, and darker than the grass.
    const sr = 0.070, sg = 0.048, sb = 0.030;
    r = mix(sr, r, cover); g = mix(sg, g, cover); bb = mix(sb, bb, cover);
    // Clover / broadleaf weeds: rounder, brighter, bluer green.
    const weed = tuId[i] > 0.72 ? tuft * sstep(0.35, 0.7, lush2[i]) : 0;
    if (weed > 0) {
      r = mix(r, 0.052, weed * 0.85); g = mix(g, 0.125, weed * 0.85); bb = mix(bb, 0.048, weed * 0.85);
    }
    // Dandelion / daisy specks — tiny, sparse, and high-value. A couple of
    // these per square metre does more for believability than any noise layer.
    const fid = tuId[i] * 613.7 - Math.floor(tuId[i] * 613.7);
    if (fid > 0.9955 && tuft > 0.55) {
      const white = fid > 0.9985;
      const fl = tuft;
      r = mix(r, white ? 0.62 : 0.52, fl); g = mix(g, white ? 0.60 : 0.42, fl); bb = mix(bb, white ? 0.50 : 0.04, fl);
    }
    col[c] = r; col[c + 1] = g; col[c + 2] = bb;

    h[i] = 0.30 + clump * 0.24 + blade * 0.34 * (0.4 + clump * 0.6) + tuft * 0.10 - soil * 0.22;
    // Vegetation is very rough; soil slightly rougher still. Dry grass has a
    // faint waxy sheen, so it is a touch smoother than lush.
    rgh[i] = clamp01(mix(0.955, 0.90, L * cover) - blade * 0.02 + soil * 0.02);
  }
  b.hMetres = 0.020;
  b.normalStrength = 0.75;   // real blades come from Scatter; keep the ground calm
  b.aoAlbedo = 0.4;
  b.ao = 1;
  b.aoLevels = 4;
  return b;
}

// ────────────────────────────────────────────────────────────────── rock/cliff

/**
 * Stratified bedrock. The structure comes from three superimposed systems:
 *  1. bedding planes — a warped stripe field with per-band colour, giving the
 *     stratigraphy its layered look;
 *  2. fractures — Worley cell boundaries, which naturally form the polygonal
 *     jointing that real rock breaks along;
 *  3. two-frequency surface grain, so the rock has detail both at a metre and
 *     at a centimetre.
 * Lichen is a *separate* colour mask biased into the cavities (via the same
 * cavity term the AO uses), because that is where moisture sits.
 *
 * Band indexing is the subtle part: `floor(phase·m)` must land on the same value
 * on both sides of the tile seam. Crossing the tile in u adds kx·m to the index
 * and in v adds ky·m, so the band hash is taken modulo gcd(kx·m, ky·m) —
 * with k = (3,9) and m = 5 that is 15 distinct bands, all seam-exact.
 */
function genRock(n: number, isCliff: boolean, P: BufPool): Build {
  const tile = isCliff ? 10 : 6;
  const b = newBuild(n, tile, P);
  const sd = isCliff ? 1700 : 700;

  const warp = fieldFbm(P.take(), n, { octaves: 4, frequency: 3, seed: sd + 1, signed: true });
  const warp2 = fieldFbm(P.take(), n, { octaves: 3, frequency: 7, seed: sd + 3, signed: true });
  const coarse = fieldFbm(P.take(), n, { octaves: 5, frequency: 5, seed: sd + 7, mode: 'ridged' });
  const grain = fieldFbm(P.take(), n, { octaves: 4, frequency: fq(n, 70), seed: sd + 11 });
  const micro = fieldFbm(P.take(), n, { octaves: 2, frequency: fq(n, 190), seed: sd + 13, kind: 'value' });
  const jF1 = P.take(), jE = P.take(), jId = P.take();
  fieldWorley(n, fq(n, isCliff ? 7 : 9), sd + 17, { jitter: 0.95, radiusVar: 0.3, f1: jF1, edge: jE, id: jId });
  const jF1b = P.take(), jEb = P.take();
  fieldWorley(n, fq(n, isCliff ? 17 : 22), sd + 19, { jitter: 1, f1: jF1b, edge: jEb });
  const lichenM = fieldFbm(P.take(), n, { octaves: 4, frequency: 6, seed: sd + 23, mode: 'billow' });
  const lichenD = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 60), seed: sd + 29 });

  // Cavity proxy: cheap large-scale concavity used to bias lichen before the
  // real AO exists (the finisher's AO comes after the colour pass).
  const col = b.col, h = b.h, rgh = b.rgh;
  const kx = 3, ky = 9, mBands = 5, gcdBands = 15;
  const inv = 1 / n;
  const bedStrength = isCliff ? 1.0 : 0.7;

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;

      // ── bedding
      const phase = kx * u + ky * v + warp[i] * 0.16 + warp2[i] * 0.05;
      const bandF = phase * mBands;
      const bandI = Math.floor(bandF);
      const bandT = bandF - bandI;
      const bh = hash2(((bandI % gcdBands) + gcdBands) % gcdBands, 0, sd + 31);
      const bh2 = hash2(((bandI % gcdBands) + gcdBands) % gcdBands, 1, sd + 31);
      // Hard bed boundary: a thin recessed parting plane, softened by the warp.
      const parting = (1 - sstep(0.0, 0.055, Math.min(bandT, 1 - bandT))) * bedStrength;
      // Within-bed relief: some beds are harder and stand proud.
      const hard = bh;
      const bedRelief = (hard - 0.5) * 0.5 + Math.cos(bandT * TAU_) * 0.06 * (0.4 + hard);

      // ── jointing / fractures
      const joint = (1 - sstep(0.0, 0.045, jE[i])) * 0.9;
      const jointFine = (1 - sstep(0.0, 0.035, jEb[i])) * 0.55;
      const fracture = clamp01(Math.max(joint, jointFine));
      // Blocks between joints sit at slightly different heights — that offset is
      // what makes a cliff read as broken rather than sculpted.
      const blockLift = (jId[i] - 0.5) * 0.22;

      // ── grain
      const gr = coarse[i] * 0.55 + grain[i] * 0.35 + micro[i] * 0.10;

      // ── height
      let hh = 0.45 + bedRelief * 0.30 + gr * 0.26 - parting * 0.30
        - fracture * 0.34 + blockLift * (isCliff ? 1 : 0.6);
      h[i] = hh;

      // ── colour: grey-brown sedimentary rock, per-bed hue shift, iron-stained
      // in some beds, bleached on exposed faces.
      const base = mix(0.062, 0.155, bh) * (0.80 + gr * 0.42);
      const iron = sstep(0.62, 0.95, bh2);
      let r = base * (1 + iron * 0.55);
      let g = base * (1 - iron * 0.08);
      let bb = base * (0.90 - iron * 0.30);
      // parting planes hold dust and shadow
      const pk = 1 - parting * 0.35 - fracture * 0.40;
      r *= pk; g *= pk; bb *= pk;

      // ── lichen. Concave, sheltered, non-exposed rock only. `1-hh` is a decent
      // stand-in for "faces up / sits in a crevice" on a tiling texture.
      const shelter = clamp01((0.62 - hh) * 2.2 + fracture * 0.5);
      const lich = clamp01(sstep(0.52, 0.80, lichenM[i]) * shelter * 1.4) * (isCliff ? 0.7 : 1);
      if (lich > 0) {
        const spot = sstep(0.45, 0.85, lichenD[i]);
        // two lichen species: sage-green crust and pale grey-green rosettes
        const lr = mix(0.055, 0.135, spot), lg = mix(0.082, 0.150, spot), lb = mix(0.030, 0.105, spot);
        r = mix(r, lr, lich); g = mix(g, lg, lich); bb = mix(bb, lb, lich);
      }
      col[c] = r; col[c + 1] = g; col[c + 2] = bb;

      rgh[i] = clamp01(0.82 + (gr - 0.5) * 0.14 + parting * 0.08 + fracture * 0.06
        - lich * 0.05 - (bh > 0.8 ? 0.10 : 0));   // the hardest beds polish slightly
    }
  }
  b.hMetres = isCliff ? 0.55 : 0.22;
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.42;
  b.ao = 1;
  b.wantHeight = true;
  return b;
}

// ────────────────────────────────────────────────────────────────────── bark

/**
 * Bark: deep vertical fissures, ring-like knots that deflect the grain around
 * them, and moss colonising the crevices. The fissures are ridged noise
 * stretched 10:1 vertically; the knots apply a local radial *domain* warp so
 * the fissures bend around them instead of running straight through, which is
 * the difference between bark and corduroy.
 */
function genBark(n: number, P: BufPool): Build {
  const b = newBuild(n, 1.2, P);
  const KN = 3;
  // Knot centres + radii, fixed per tile; wrapped deltas keep them seam-safe.
  const kx = new Float32Array(KN), ky = new Float32Array(KN), kr = new Float32Array(KN);
  for (let k = 0; k < KN; k++) {
    kx[k] = hash2(k, 0, 811); ky[k] = hash2(k, 1, 811);
    kr[k] = 0.075 + hash2(k, 2, 811) * 0.075;
  }

  const src = fieldNormalize(fieldFbm(P.take(), n, { octaves: 4, frequency: 9, seed: 821, mode: 'ridged' }), n);
  const srcFine = fieldNormalize(fieldFbm(P.take(), n, { octaves: 3, frequency: 22, seed: 823, mode: 'ridged' }), n);
  const rough = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 120), seed: 827, kind: 'value' });
  const mossM = fieldFbm(P.take(), n, { octaves: 4, frequency: 5, seed: 829, mode: 'billow' });
  const mossD = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 90), seed: 839 });
  const tone = fieldFbm(P.take(), n, { octaves: 4, frequency: 4, seed: 853 });

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;

      // ── knot influence + radial warp
      let knot = 0, wu = 0, wv = 0, ringPhase = 0;
      for (let k = 0; k < KN; k++) {
        let dx = u - kx[k], dy = v - ky[k];
        if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;   // wrapped delta
        if (dy > 0.5) dy -= 1; else if (dy < -0.5) dy += 1;
        const d = Math.sqrt(dx * dx + dy * dy);
        const infl = sstep(kr[k] * 3.4, kr[k] * 0.55, d);
        if (infl > 0) {
          const il = 1 / (d + 1e-4);
          wu += dx * il * infl * kr[k] * 1.25;
          wv += dy * il * infl * kr[k] * 1.25;
          if (infl > knot) { knot = infl; ringPhase = d / kr[k]; }
        }
      }

      // ── fissures: sample the stretched, knot-warped field. e1 = (0,1) with a
      // 10× cross-stretch, so the grain runs up the trunk.
      const f1 = fieldSample(src, n, (u + wu) * 10, (v + wv) * 1.1);
      const f2 = fieldSample(srcFine, n, (u + wu) * 14, (v + wv) * 1.6);
      let fis = clamp01(f1 * 0.72 + f2 * 0.28);
      // Sharpen into plates separated by deep, narrow valleys.
      fis = Math.pow(fis, 1.7);
      const valley = 1 - fis;

      // ── knot rings
      const ring = knot > 0 ? (0.5 + 0.5 * Math.cos(ringPhase * 34)) * knot : 0;
      const knotCore = sstep(0.55, 0.0, ringPhase) * knot;

      const gr = rough[i];
      let hh = 0.30 + fis * 0.62 + (gr - 0.5) * 0.10 + ring * 0.10 - knotCore * 0.22;
      h[i] = hh;

      // ── colour: bark is very dark (4–9% linear); plate faces are greyer and
      // dustier, fissure bottoms almost black.
      const t = tone[i];
      const face = mix(0.052, 0.098, t) * (0.85 + gr * 0.30);
      let r = face * 1.12, g = face * 0.94, bb = face * 0.74;
      const vk = 1 - valley * 0.62;
      r *= vk; g *= vk; bb *= vk;
      if (knotCore > 0) {   // exposed knot wood is warmer and darker
        r = mix(r, 0.055, knotCore); g = mix(g, 0.032, knotCore); bb = mix(bb, 0.018, knotCore);
      }

      // ── moss lives in the crevices, on one side of the trunk
      const moss = clamp01(sstep(0.50, 0.78, mossM[i]) * (0.25 + valley * 1.5) * 1.2);
      if (moss > 0) {
        const md = sstep(0.4, 0.8, mossD[i]);
        r = mix(r, mix(0.028, 0.055, md), moss);
        g = mix(g, mix(0.062, 0.105, md), moss);
        bb = mix(bb, mix(0.020, 0.038, md), moss);
      }
      col[c] = r; col[c + 1] = g; col[c + 2] = bb;

      rgh[i] = clamp01(0.88 + valley * 0.06 + (gr - 0.5) * 0.08 - moss * 0.02 - knotCore * 0.12);
    }
  }
  b.hMetres = 0.030;      // 3 cm fissure depth
  b.normalStrength = 1.05;
  b.aoAlbedo = 0.45;
  b.ao = 1;
  b.wantHeight = true;
  return b;
}

// ───────────────────────────────────────────────────────────── painted metal

/**
 * Automotive paint. Base albedo is deliberately near-white and near-uniform so
 * the consumer can tint it with `material.color` (VehicleModel.setPaint) without
 * fighting a baked hue.
 *
 * Three things sell car paint, none of them albedo:
 *  1. **orange peel** — a ~5 mm quasi-periodic waviness in the clearcoat. It is
 *     almost invisible on its own but it is what makes reflections in the paint
 *     ripple the way a real panel does. Tiny height amplitude, low roughness.
 *  2. **metallic flake** — 15 µm aluminium platelets, far below texel size, so
 *     they are injected directly into the normal map (see `NormalOptions.flake`)
 *     where mip filtering fades the sparkle out with distance, as it should.
 *  3. **wear** — faint swirl marks from machine polishing and a handful of stone
 *     chips through to primer, which is the only place metalness rises.
 */
function genMetalPainted(n: number, P: BufPool): Build {
  const b = newBuild(n, 0.6, P);
  const np = n * n;

  // Orange peel: two bands so it is not a single obvious wavelength.
  const peel = fieldFbm(P.take(), n, { octaves: 2, frequency: fq(n, 52), seed: 901 });
  const peel2 = fieldFbm(P.take(), n, { octaves: 2, frequency: fq(n, 110), seed: 907 });
  const dustM = fieldFbm(P.take(), n, { octaves: 4, frequency: 6, seed: 911 });
  // Stone chips
  const chF1 = P.take(), chId = P.take();
  fieldWorley(n, fq(n, 46), 919, { jitter: 1, radiusVar: 0.4, f1: chF1, id: chId });

  const col = b.col, h = b.h, rgh = b.rgh;
  const mtl = P.take(true); b.mtl = mtl;
  const inv = 1 / n;

  // Swirl marks: a handful of arcs left by a rotary polisher.
  const SW = 5;
  const scx = new Float32Array(SW), scy = new Float32Array(SW), scr = new Float32Array(SW);
  for (let k = 0; k < SW; k++) {
    scx[k] = hash2(k, 3, 923); scy[k] = hash2(k, 4, 923);
    scr[k] = 0.06 + hash2(k, 5, 923) * 0.16;
  }

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;

      const pw = (peel[i] - 0.5) * 0.7 + (peel2[i] - 0.5) * 0.3;

      let swirl = 0;
      for (let k = 0; k < SW; k++) {
        let dx = u - scx[k], dy = v - scy[k];
        if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
        if (dy > 0.5) dy -= 1; else if (dy < -0.5) dy += 1;
        const d = Math.sqrt(dx * dx + dy * dy);
        // thin ring, broken up so it is a scratch trail rather than a circle
        const ring = sstep(0.006, 0.0, Math.abs(d - scr[k]));
        if (ring > 0) {
          const a = Math.atan2(dy, dx);
          swirl = Math.max(swirl, ring * sstep(0.35, 0.75, 0.5 + 0.5 * Math.sin(a * 3 + k)));
        }
      }

      const chip = chId[i] > 0.955 ? clamp01((0.14 - chF1[i]) * 16) : 0;
      const chipEdge = chId[i] > 0.955 ? clamp01((0.19 - chF1[i]) * 12) - chip : 0;

      // Near-white base with only ~2% variation — enough to stop the panel
      // looking like a flat colour swatch under a sharp reflection.
      const base = 0.86 * (0.985 + dustM[i] * 0.03);
      let r = base, g = base, bb = base;
      if (chip > 0) {   // grey primer, then bare steel in the deepest part
        const steel = clamp01((chip - 0.55) * 2.2);
        r = mix(r, mix(0.16, 0.34, steel), chip);
        g = mix(g, mix(0.16, 0.345, steel), chip);
        bb = mix(bb, mix(0.165, 0.355, steel), chip);
      }
      col[c] = r; col[c + 1] = g; col[c + 2] = bb;

      // Height is minute: 20 µm of orange peel over a 0.6 m tile.
      h[i] = 0.5 + pw * 0.5 - chip * 0.45 + chipEdge * 0.08;

      // Clearcoat: 0.06–0.10. Swirls and dust nibs raise it locally; a chip is
      // bare primer/steel and much rougher.
      let rg = 0.075 + (dustM[i] - 0.5) * 0.020 + Math.abs(pw) * 0.010;
      rg = mix(rg, 0.26, swirl * 0.7);
      rg = mix(rg, 0.55, chip);
      rgh[i] = rg;
      mtl[i] = chip > 0 ? clamp01((chip - 0.5) * 2) * 0.9 : 0;
    }
  }
  b.hMetres = 0.00022;     // ≈110 µm of peel amplitude → ~1.5° of surface slope
  b.normalStrength = 1.0;
  b.flake = 0.055;         // sparse micro-normals = metallic flake sparkle
  b.aoAlbedo = 0.06;
  b.ao = 0.25;
  b.aoLevels = 3;
  return b;
}

// ───────────────────────────────────────────────────────────────── rust metal

/**
 * Corroded steel. Rust is *layered*: bare metal → thin bloom → thick scale →
 * flaking crust, each stage with its own colour, roughness and, crucially, its
 * own metalness. Metalness must fall to ~0 under thick oxide (iron oxide is a
 * dielectric powder) and stay at 1 on bare steel — that single channel does more
 * for the read than any amount of colour work.
 *
 * How much of the surface is at each stage is the other half of the read, and it
 * is specified directly (`RUST_COVER`) rather than left to fall out of wherever
 * the noise happened to land. This surface is the reason that distinction is
 * written down: it used to carve the ladder with hard thresholds on a
 * `fieldNormalize`d field, and when the file's hash was replaced — same octaves,
 * same frequencies, same seeds — the coverage moved by a third and the surface
 * read as bare metal instead of rust. See the note on `fieldNormalize`.
 */

/**
 * Rust-stage coverage: the fraction of the surface that reaches each rung of the
 * ladder below. Descending, because the rungs ascend. These eight numbers *are*
 * the art direction for this surface — read and edit them as percentages of the
 * surface, not as noise thresholds.
 *
 * Values restore the coverage this surface shipped with before the hash change
 * (mean bloom 0.591, thick 0.236, crust 0.038, mean metalness 0.618); the
 * fractions were solved against those four numbers and hold to ±0.005 across
 * five noise realisations.
 */
const RUST_COVER = [
  0.735,   // bloom begins
  0.435,   // bloom full
  0.420,   // thick scale begins
  0.165,   // scale starts lifting at its edge
  0.100,   // scale full ── crust begins ── lifted edge at its brightest
  0.080,   // lifted edge falling away
  0.035,   //   ...gone
  0.005,   // crust full
] as const;

function genRustMetal(n: number, P: BufPool): Build {
  const b = newBuild(n, 1.5, P);
  const np = n * n;

  const wx = fieldFbm(P.take(), n, { octaves: 3, frequency: 4, seed: 1009 });
  const wy = fieldFbm(P.take(), n, { octaves: 3, frequency: 4, seed: 1013 });
  const src = fieldFbm(P.take(), n, { octaves: 4, frequency: 4, seed: 1019 });
  const patch = fieldWarp(P.take(), src, n, wx, wy, 0.14);       // warped = corrosion creep
  const detail = fieldFbm(P.take(), n, { octaves: 4, frequency: 16, seed: 1021 });
  const powder = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 110), seed: 1031, kind: 'value' });
  // Pitting under the scale
  const pF1 = P.take(), pId = P.take();
  fieldWorley(n, fq(n, 70), 1033, { jitter: 1, radiusVar: 0.45, f1: pF1, id: pId });
  // Mill-finish scratches on the surviving bare metal (stretched 20:1)
  const brSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 8, seed: 1039 });
  const brush = fieldXform(P.take(), brSrc, n, 1, 0, 0, 20);

  const col = b.col, h = b.h, rgh = b.rgh;
  const mtl = P.take(true); b.mtl = mtl;

  // Compose the field the rust is carved out of, then read the ladder off its
  // own distribution so each stage covers the fraction `RUST_COVER` asks for.
  // `eScale1` is one rung serving three edges: scale reaches full thickness,
  // crust starts, and the lifted flake edge is at its brightest, all at the
  // point 10% of the surface reaches.
  const p = P.take();
  for (let i = 0; i < np; i++) p[i] = clamp01(patch[i] * 0.72 + detail[i] * 0.28);
  const [eBloom0, eBloom1, eScale0, eLift0, eScale1, eLift1, eLift2, eCrust1] =
    fieldLevels(p, n, RUST_COVER);

  for (let i = 0, c = 0; i < np; i++, c += 3) {
    const pv = p[i];
    // Three stages → four zones. `flake` is the narrow band just past the
    // thick-rust rung where the scale is lifting: raised, bright edge.
    const bloom = sstep(eBloom0, eBloom1, pv);    // first bloom
    const thick = sstep(eScale0, eScale1, pv);    // scale
    const crust = sstep(eScale1, eCrust1, pv);    // flaking crust
    const flake = clamp01(sstep(eLift0, eScale1, pv) - sstep(eLift1, eLift2, pv)) * sstep(0.4, 0.7, detail[i]);

    const pit = pId[i] > 0.5 ? clamp01((0.28 - pF1[i]) * 8) * (0.25 + thick * 0.9) : 0;
    const pw = powder[i];

    // ── palette
    // bare steel: neutral, fairly bright, metallic
    let r = 0.30, g = 0.305, bb = 0.315;
    const brushK = 0.9 + brush[i] * 0.2;
    r *= brushK; g *= brushK; bb *= brushK;
    // bloom: thin translucent orange over metal
    r = mix(r, 0.215, bloom * 0.85); g = mix(g, 0.098, bloom * 0.85); bb = mix(bb, 0.040, bloom * 0.85);
    // thick scale: dark red-brown
    r = mix(r, 0.115 * (0.8 + pw * 0.45), thick); g = mix(g, 0.042 * (0.8 + pw * 0.45), thick); bb = mix(bb, 0.022 * (0.8 + pw * 0.45), thick);
    // crust / powder: lighter ochre, chalky
    r = mix(r, 0.26 * (0.85 + pw * 0.35), crust); g = mix(g, 0.125 * (0.85 + pw * 0.35), crust); bb = mix(bb, 0.052 * (0.85 + pw * 0.35), crust);
    // lifting flake edges catch the light
    r = mix(r, 0.34, flake * 0.6); g = mix(g, 0.17, flake * 0.6); bb = mix(bb, 0.07, flake * 0.6);
    // pits are dark holes full of oxide
    const pk = 1 - pit * 0.55;
    col[c] = r * pk; col[c + 1] = g * pk; col[c + 2] = bb * pk;

    // ── height: oxide occupies more volume than the steel it ate, so rust
    // builds *up*, then pits punch back down through it.
    h[i] = 0.42 + bloom * 0.06 + thick * 0.20 + crust * 0.22 + flake * 0.26
      + (pw - 0.5) * 0.10 * (thick + crust) - pit * 0.50;

    // ── roughness / metalness
    rgh[i] = clamp01(mix(0.38 + (1 - brush[i]) * 0.10, 0.94, Math.max(thick, crust) * 0.9 + bloom * 0.35)
      + pit * 0.05 - flake * 0.04);
    // Bare steel stays fully metallic; thick oxide is a dielectric.
    mtl[i] = clamp01(1 - Math.max(thick * 0.95, crust) - bloom * 0.35);
  }
  b.hMetres = 0.004;
  b.normalStrength = 1.1;
  b.aoAlbedo = 0.4;
  b.ao = 1;
  return b;
}

// ─────────────────────────────────────────────────────────────────────── kerb

/**
 * Cast-concrete racing kerb, painted in alternating red/white segments.
 *
 * UV convention — **U runs along the kerb length, V across the profile, with
 * V = 0 at the road-side leading edge.** One tile = 1 m = two 50 cm paint
 * segments, so a strip mesh can simply repeat it.
 *
 * The leading edge is where everything happens: cars clip it, so the paint is
 * scuffed away, the chamfer is polished smooth by tyres, and black rubber is
 * deposited on top.
 */
function genKerb(n: number, P: BufPool): Build {
  const b = newBuild(n, 1, P);

  const grain = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 140), seed: 1103, kind: 'value' });
  const agF1 = P.take(), agId = P.take();
  fieldWorley(n, fq(n, 46), 1109, { jitter: 1, radiusVar: 0.4, f1: agF1, id: agId });
  const vF1 = P.take(), vId = P.take();
  fieldWorley(n, fq(n, 120), 1117, { jitter: 1, radiusVar: 0.3, f1: vF1, id: vId });
  const chipM = fieldFbm(P.take(), n, { octaves: 4, frequency: 14, seed: 1123 });
  const wearM = fieldFbm(P.take(), n, { octaves: 4, frequency: 7, seed: 1129 });
  // Rubber scuffs: stretched 16:1 along u (the direction a car slides).
  const scSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 6, seed: 1151 });
  const scuff = fieldXform(P.take(), scSrc, n, 1, 0, 0, 16);

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    // Chamfer: the outer 8% of the profile is the worn bevel.
    const chamfer = sstep(0.10, 0.0, v);
    const edgeWear = sstep(0.22, 0.0, v);
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;

      // Two paint segments per tile; the joint between them is a hard edge but
      // eroded by `chipM` so it is not a razor line.
      // The segment joint is masked by hand, so it wanders by a few millimetres
      // and the paint thins right at the tape line.
      const segF = u * 2 + (chipM[i] - 0.5) * 0.02;
      const segI = Math.floor(segF);
      const segT = segF - segI;
      const isRed = (segI & 1) === 1 ? 1 : 0;
      const jointSoft = sstep(0.0, 0.010, Math.min(segT, 1 - segT));

      // Paint coverage: worn off at the leading edge and randomly chipped.
      const paint = clamp01((1 - edgeWear * 0.85) * (1 - sstep(0.62, 0.86, chipM[i]))
        * (1 - sstep(0.55, 0.9, wearM[i]) * 0.55) * (0.35 + jointSoft * 0.65));

      const gr = grain[i];
      const agg = clamp01((0.34 - agF1[i]) * 5) * 0.6;
      const pit = vId[i] > 0.55 ? clamp01((0.26 - vF1[i]) * 9) : 0;

      // Bare concrete under the paint
      const cbase = 0.30 * (0.86 + gr * 0.26) * (1 + agg * 0.10);
      let r = cbase, g = cbase * 0.985, bb = cbase * 0.95;
      // Paint on top: FIA red is a deep warm red; white is off-white and chalky.
      if (isRed === 1) {
        r = mix(r, 0.235, paint); g = mix(g, 0.0165, paint); bb = mix(bb, 0.014, paint);
      } else {
        r = mix(r, 0.72, paint); g = mix(g, 0.70, paint); bb = mix(bb, 0.665, paint);
      }
      // Rubber deposit near the leading edge — dark, glossy-ish smears.
      const rub = clamp01(sstep(0.55, 0.9, scuff[i]) * edgeWear * 1.5);
      r = mix(r, 0.020, rub * 0.8); g = mix(g, 0.019, rub * 0.8); bb = mix(bb, 0.020, rub * 0.8);
      const pk = 1 - pit * 0.4;
      col[c] = r * pk; col[c + 1] = g * pk; col[c + 2] = bb * pk;

      // Profile height: flat top, rounded-off chamfer, plus concrete texture.
      h[i] = 0.62 - chamfer * 0.30 + (gr - 0.5) * 0.08 + agg * 0.08 - pit * 0.40
        + paint * 0.05;   // paint film sits slightly proud of bare concrete

      rgh[i] = clamp01(mix(0.84 + (gr - 0.5) * 0.10 + pit * 0.10, 0.46, paint)
        - chamfer * 0.10 - rub * 0.12);
    }
  }
  b.hMetres = 0.012;
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.3;
  b.ao = 0.9;
  return b;
}

// ─────────────────────────────────────────────────────────────────── roadLine

/**
 * Thermoplastic road marking. Not just white paint:
 *  - it is *extruded*, so it stands ~2 mm above the tarmac with a slightly
 *    rounded, ragged edge;
 *  - it is dosed with glass beads for retroreflection — thousands of 0.5 mm
 *    spheres that read as tiny low-roughness sparkles;
 *  - tyres wear a thinning band through the middle, exposing dark aggregate;
 *  - the edges chip away in flakes.
 *
 * Convention: **V runs across the line width** (V = 0 and V = 1 are the outer
 * edges), U along it. Tint it for yellow lines.
 */
function genRoadLine(n: number, P: BufPool): Build {
  const b = newBuild(n, 1, P);

  const beadF1 = P.take(), beadId = P.take();
  fieldWorley(n, fq(n, 150), 1201, { jitter: 1, radiusVar: 0.35, f1: beadF1, id: beadId });
  const grain = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 130), seed: 1213, kind: 'value' });
  const chip = fieldFbm(P.take(), n, { octaves: 4, frequency: 20, seed: 1217 });
  const wear = fieldFbm(P.take(), n, { octaves: 4, frequency: 9, seed: 1223 });
  const grime = fieldFbm(P.take(), n, { octaves: 4, frequency: 5, seed: 1229 });
  // Substrate showing through where the paint is gone.
  const subF1 = P.take(), subId = P.take();
  fieldWorley(n, fq(n, 120), 1231, { jitter: 1, radiusVar: 0.4, f1: subF1, id: subId });

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    // Ragged edge: the paint boundary wobbles by a few millimetres.
    const edgeDist = Math.min(v, 1 - v);
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;

      const wob = (chip[i] - 0.5) * 0.035;
      const edge = sstep(0.0, 0.055, edgeDist + wob);        // 0 at the outside
      // Centre thinning from tyre traffic, strongest at v ≈ 0.5.
      const centre = sstep(0.30, 0.0, Math.abs(v - 0.5)) * sstep(0.35, 0.75, wear[i]);
      const flake = sstep(0.70, 0.90, chip[i]) * (1 - edge * 0.5);
      const paint = clamp01(edge * (1 - centre * 0.75) * (1 - flake));

      // Substrate: dark asphalt with pale aggregate, so the worn line does not
      // just go grey but shows actual road underneath.
      const stone = subId[i] > 0.45 ? clamp01((0.30 - subF1[i]) * 7) : 0;
      const sub = mix(0.028, 0.115, stone) * (0.85 + grain[i] * 0.3);

      // Bead sparkle: a bead's crown is a specular highlight, so it barely
      // changes albedo but drops roughness hard.
      const bead = beadId[i] > 0.42 ? clamp01((0.30 - beadF1[i]) * 8) : 0;

      // Paint: bright but not blown out; dirt greys it in the low spots.
      const dirt = sstep(0.4, 0.85, grime[i]);
      const white = 0.66 * (1 - dirt * 0.28) * (0.96 + grain[i] * 0.08) * (1 + bead * 0.08);
      const wr = white, wg = white * 0.995, wbb = white * 0.965;

      col[c] = mix(sub, wr, paint);
      col[c + 1] = mix(sub * 0.98, wg, paint);
      col[c + 2] = mix(sub * 1.0, wbb, paint);

      // 2 mm of extruded thickness, beads proud of the film.
      h[i] = 0.20 + paint * 0.62 + bead * paint * 0.20 + (grain[i] - 0.5) * 0.06
        + stone * (1 - paint) * 0.14;

      // Paint film ~0.55; beads ~0.14; worn centre goes rough and dirty.
      let rg = mix(0.90, 0.55, paint);
      rg = mix(rg, 0.14, bead * paint * 0.9);
      rg = clamp01(rg + dirt * 0.10 * paint + centre * 0.08);
      rgh[i] = rg;
    }
  }
  b.hMetres = 0.0035;
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.2;
  b.ao = 0.7;
  return b;
}

// ────────────────────────────────────────────────────────────────────── brick

/**
 * Brick masonry in running bond. 6 stretchers × 18 courses over a 1.5 m tile
 * gives a 250 × 83 mm brick with a 12 mm mortar joint — real dimensions matter
 * here because the eye knows how big a brick is and misjudged scale is the
 * single most common tell of a procedural wall.
 *
 * Rows must be even for the half-brick offset to wrap; the brick id is hashed
 * from the wrapped (col,row) pair so colour variation is seam-exact.
 */
function genBrick(n: number, P: BufPool): Build {
  const b = newBuild(n, 1.5, P);
  const COLS = 6, ROWS = 18;

  const grain = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 150), seed: 1301, kind: 'value' });
  const mortarG = fieldFbm(P.take(), n, { octaves: 4, frequency: fq(n, 90), seed: 1303 });
  const face = fieldFbm(P.take(), n, { octaves: 4, frequency: 26, seed: 1307 });
  const chipN = fieldFbm(P.take(), n, { octaves: 4, frequency: 34, seed: 1309 });
  const efflor = fieldFbm(P.take(), n, { octaves: 4, frequency: 5, seed: 1319 });
  const sootSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 6, seed: 1321 });
  const soot = fieldXform(P.take(), sootSrc, n, 10, 0, 0, 1);   // vertical weathering
  const vF1 = P.take(), vId = P.take();
  fieldWorley(n, fq(n, 130), 1327, { jitter: 1, radiusVar: 0.3, f1: vF1, id: vId });

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  const jointU = 0.012 / 1.5 * COLS;     // 12 mm expressed in brick-cell units
  const jointV = 0.012 / 1.5 * ROWS;

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    const rowF = v * ROWS;
    const rowI = Math.floor(rowF);
    const rowT = rowF - rowI;
    const offset = (rowI & 1) * 0.5;
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;
      const colF = u * COLS - offset;
      const colI = Math.floor(colF);
      const colT = colF - colI;

      // Distance to the nearest joint in cell units, then a soft mortar band.
      const du = Math.min(colT, 1 - colT);
      const dv = Math.min(rowT, 1 - rowT);
      const jitter = (chipN[i] - 0.5) * 0.05;
      const mu = sstep(jointU * 0.5 + jitter, jointU * 0.5 + 0.035, du);
      const mv = sstep(jointV * 0.5 + jitter, jointV * 0.5 + 0.05, dv);
      const brickMask = Math.min(mu, mv);          // 1 = brick face, 0 = mortar

      // Chipped corners: where both axes are near a joint and noise agrees.
      const cornerness = clamp01(1 - (du / (jointU * 0.5 + 0.06)) ) * clamp01(1 - (dv / (jointV * 0.5 + 0.08)));
      const chip = clamp01(cornerness * sstep(0.55, 0.80, chipN[i]) * 2.2);

      const bid = hash2(((colI % COLS) + COLS) % COLS, ((rowI % ROWS) + ROWS) % ROWS, 1331);
      const bid2 = bid * 71.3 - Math.floor(bid * 71.3);

      // Fired-clay palette: mostly mid red, some over-fired near-purple, some
      // pale sand-struck. Bricks are darker than people expect (~8–14% linear).
      let br: number, bg: number, bb2: number;
      if (bid < 0.12) { br = 0.052; bg = 0.030; bb2 = 0.030; }              // over-fired
      else if (bid > 0.90) { br = 0.175; bg = 0.135; bb2 = 0.105; }         // sand-struck
      else {
        const vv = 0.085 + bid2 * 0.065;
        br = vv * 1.55; bg = vv * 0.66; bb2 = vv * 0.50;
      }
      // Within-brick face mottling and a lighter, sandier skin.
      const fk = 0.86 + face[i] * 0.30;
      br *= fk; bg *= fk; bb2 *= fk;

      // Mortar: pale grey, gritty, slightly recessed.
      const mg = 0.235 * (0.82 + mortarG[i] * 0.34);
      let r = mix(mg, br, brickMask);
      let g = mix(mg * 0.99, bg, brickMask);
      let bb = mix(mg * 0.96, bb2, brickMask);
      // Chipped corner exposes raw, lighter clay body.
      if (chip > 0) {
        r = mix(r, br * 1.5, chip); g = mix(g, bg * 1.45, chip); bb = mix(bb, bb2 * 1.4, chip);
      }
      // Efflorescence (salt bloom) — chalky white veils, mostly over mortar.
      const eff = sstep(0.66, 0.90, efflor[i]) * (1 - brickMask * 0.55);
      r = mix(r, 0.34, eff * 0.55); g = mix(g, 0.335, eff * 0.55); bb = mix(bb, 0.325, eff * 0.55);
      // Vertical soot/rain streaking.
      const st = sstep(0.58, 0.92, soot[i]) * 0.35;
      r *= 1 - st; g *= 1 - st * 0.97; bb *= 1 - st * 0.94;
      const pit = vId[i] > 0.6 ? clamp01((0.24 - vF1[i]) * 10) * brickMask : 0;
      const pk = 1 - pit * 0.45;
      col[c] = r * pk; col[c + 1] = g * pk; col[c + 2] = bb * pk;

      h[i] = 0.30 + brickMask * 0.55 + (face[i] - 0.5) * 0.10 * brickMask
        + (mortarG[i] - 0.5) * 0.10 * (1 - brickMask) - chip * 0.45 - pit * 0.35;

      rgh[i] = clamp01(mix(0.90 + (mortarG[i] - 0.5) * 0.08, 0.80 + (face[i] - 0.5) * 0.12, brickMask)
        + pit * 0.05 + eff * 0.05 - (bid < 0.12 ? 0.16 : 0) * brickMask);
    }
  }
  b.hMetres = 0.014;      // 14 mm mortar recess
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.4;
  b.ao = 1;
  b.wantHeight = true;
  return b;
}

// ────────────────────────────────────────────────────────────────── woodPlank

/**
 * Sawn softwood decking: 6 planks across a 2 m tile (33 cm boards), each with
 * its own hue, its own grain phase and its own cupping. Grain is a stretched
 * ridged field turned into growth rings by a sine of the across-plank
 * coordinate, deflected around knots — straight parallel lines read as plastic.
 */
function genWoodPlank(n: number, P: BufPool): Build {
  const b = newBuild(n, 2, P);
  const PLANKS = 6;

  const warp = fieldFbm(P.take(), n, { octaves: 3, frequency: 4, seed: 1401, signed: true });
  const fine = fieldFbm(P.take(), n, { octaves: 3, frequency: 12, seed: 1409, signed: true });
  const grainSrc = fieldFbm(P.take(), n, { octaves: 4, frequency: 10, seed: 1423, mode: 'ridged' });
  const grainF = fieldXform(P.take(), grainSrc, n, 1, 0, 0, 14);    // along-plank stretch
  const rough = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 140), seed: 1427, kind: 'value' });
  const weather = fieldFbm(P.take(), n, { octaves: 4, frequency: 6, seed: 1429 });
  const splitN = fieldNormalize(fieldFbm(P.take(), n, { octaves: 3, frequency: 30, seed: 1433, mode: 'ridged' }), n);

  // Knots: 4 per tile, each on a specific plank.
  const KN = 4;
  const kx = new Float32Array(KN), ky = new Float32Array(KN), kr = new Float32Array(KN);
  for (let k = 0; k < KN; k++) {
    kx[k] = hash2(k, 0, 1439);
    ky[k] = (Math.floor(hash2(k, 1, 1439) * PLANKS) + 0.25 + hash2(k, 2, 1439) * 0.5) / PLANKS;
    kr[k] = 0.018 + hash2(k, 3, 1439) * 0.022;
  }

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  const gapV = 0.006 / 2 * PLANKS;      // 6 mm gap in plank-cell units

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    const pF = v * PLANKS;
    const pI = Math.floor(pF);
    const pT = pF - pI;
    const pid = hash2(((pI % PLANKS) + PLANKS) % PLANKS, 0, 1447);
    const pid2 = pid * 53.1 - Math.floor(pid * 53.1);
    const dEdge = Math.min(pT, 1 - pT);
    const plank = sstep(gapV * 0.5, gapV * 0.5 + 0.045, dEdge);
    // Cupping: boards dish slightly as they dry.
    const cup = Math.cos((pT - 0.5) * Math.PI) * 0.12;

    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;

      // Knot deflection of the grain coordinate.
      let knot = 0, defl = 0, ringD = 0;
      for (let k = 0; k < KN; k++) {
        let dx = u - kx[k], dy = v - ky[k];
        if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
        if (dy > 0.5) dy -= 1; else if (dy < -0.5) dy += 1;
        const d = Math.sqrt(dx * dx + dy * dy * 4);      // knots are elongated across
        const infl = sstep(kr[k] * 4.5, kr[k] * 0.8, d);
        if (infl > 0) {
          defl += infl * 0.06 * Math.sign(dy || 1);
          if (infl > knot) { knot = infl; ringD = d / kr[k]; }
        }
      }

      // Growth rings: the across-plank coordinate modulated by a stretched
      // ridged field. Per-plank phase offset stops boards looking cloned.
      const acrossPhase = (pT + pid * 3.7 + defl) * 26 + warp[i] * 1.4 + fine[i] * 0.5 + grainF[i] * 3.2;
      const ring = 0.5 + 0.5 * Math.sin(acrossPhase * TAU_);
      const grain = clamp01(Math.pow(ring, 1.9) * 0.75 + grainF[i] * 0.35);
      const knotCore = sstep(0.9, 0.15, ringD) * knot;
      const knotRing = knot > 0 ? (0.5 + 0.5 * Math.cos(ringD * 9)) * knot * 0.5 : 0;

      // Split/check running along the grain, opening at plank ends.
      const split = sstep(0.82, 0.97, splitN[i]) * plank;

      // Weathered softwood: warm brown, greying with exposure.
      const grey = sstep(0.35, 0.85, weather[i]);
      const lightW = mix(0.115, 0.155, pid2);
      const darkW = mix(0.052, 0.078, pid2);
      let base = mix(lightW, darkW, grain);
      base *= 0.88 + rough[i] * 0.24;
      let r = base * mix(1.30, 1.02, grey);
      let g = base * mix(0.98, 0.99, grey);
      let bb = base * mix(0.62, 0.90, grey);
      if (knotCore > 0) {
        r = mix(r, 0.048, knotCore); g = mix(g, 0.030, knotCore); bb = mix(bb, 0.019, knotCore);
      }
      // Gap between boards: dark void.
      const gk = plank;
      r = mix(0.012, r, gk); g = mix(0.010, g, gk); bb = mix(0.009, bb, gk);
      const sk = 1 - split * 0.55;
      col[c] = r * sk; col[c + 1] = g * sk; col[c + 2] = bb * sk;

      // Height: soft earlywood erodes, hard latewood stands proud.
      h[i] = 0.20 + plank * (0.60 + cup + grain * 0.10 + (rough[i] - 0.5) * 0.08)
        - knotCore * 0.10 + knotRing * 0.05 - split * 0.30;

      rgh[i] = clamp01(mix(0.95, 0.72 + (1 - grain) * 0.10 + grey * 0.12, plank)
        - knotCore * 0.10 + split * 0.05);
    }
  }
  b.hMetres = 0.010;
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.35;
  b.ao = 1;
  return b;
}

// ───────────────────────────────────────────────────────────────── carbonFibre

/**
 * Real 2×2 twill weave. The pattern is defined on a 4×4 lattice of tow segments:
 * a tow floats over two and under two, and the float shifts by one each row,
 * which is what produces twill's diagonal rib. Getting this right (rather than
 * drawing a checkerboard) is instantly readable.
 *
 * The anisotropic look comes from filament striations drawn *along* each tow's
 * own direction — because the visible tow direction alternates per block, the
 * highlight direction alternates too, which is exactly why carbon appears to
 * shimmer differently in each block.
 *
 * One tile = 8 cm with 4 twill blocks → 5 mm tows, which is 3k weave.
 */
function genCarbon(n: number, P: BufPool): Build {
  const b = newBuild(n, 0.08, P);
  const BLOCKS = 4;              // 2×2 twill blocks across the tile
  const UNITS = BLOCKS * 4;      // tow segments across the tile (must be ×4)

  const fuzz = fieldFbm(P.take(), n, { octaves: 2, frequency: fq(n, 170), seed: 1501, kind: 'value' });
  const cc = fieldFbm(P.take(), n, { octaves: 3, frequency: 24, seed: 1509 });   // clearcoat waviness
  const flaw = fieldFbm(P.take(), n, { octaves: 3, frequency: 9, seed: 1511 });

  const col = b.col, h = b.h, rgh = b.rgh;
  const mtl = P.take(true); b.mtl = mtl;
  const inv = 1 / n;

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    const jf = v * UNITS, jI = Math.floor(jf), jT = jf - jI;
    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;
      const iff = u * UNITS, iI = Math.floor(iff), iT = iff - iI;

      // 2×2 twill: warp floats over the weft when ((i − j) mod 4) < 2.
      const m = (((iI - jI) % 4) + 4) % 4;
      const warpOver = m < 2;

      // Rounded tow cross-section across its width; the *upper* tow shows its
      // full crown, the lower one only peeks between the crowns.
      const acrossT = warpOver ? iT : jT;
      const alongT = warpOver ? jT : iT;
      const crown = Math.sin(acrossT * Math.PI);           // 0 at tow edge, 1 at centre
      const dip = Math.sin(alongT * Math.PI);              // the tow dives at the crossover
      const top = crown * (0.55 + 0.45 * dip);

      // Filament striations run along the tow: high-frequency lines in the tow's
      // own direction. 34 filaments per tow width.
      const fil = 0.5 + 0.5 * Math.sin((warpOver ? iT : jT) * 34 * TAU_ + (warpOver ? jI : iI) * 1.7);
      const filK = 0.75 + fil * 0.5 * crown;

      // Carbon is nearly black; the sheen comes from roughness + normal, not colour.
      const base = 0.017 * (0.80 + top * 0.65) * filK * (0.94 + fuzz[i] * 0.12);
      // Resin-rich crossover points are a touch bluer and glossier.
      const resin = clamp01(1 - crown * 1.2);
      let r = base * (1 - resin * 0.15);
      let g = base * (1 - resin * 0.10);
      let bb = base * (1 + resin * 0.22);
      // Occasional weave flaw / resin pool
      const fl = sstep(0.80, 0.95, flaw[i]);
      r = mix(r, 0.022, fl * 0.4); g = mix(g, 0.023, fl * 0.4); bb = mix(bb, 0.026, fl * 0.4);
      col[c] = r; col[c + 1] = g; col[c + 2] = bb;

      // Weave relief is real but buried under clearcoat, so keep it shallow and
      // add the clearcoat's own gentle waviness on top.
      h[i] = 0.35 + top * 0.55 + (cc[i] - 0.5) * 0.10 + (fuzz[i] - 0.5) * 0.04;

      // Clearcoat: uniformly glossy, slightly rougher in the resin valleys.
      rgh[i] = clamp01(0.115 + resin * 0.055 + (cc[i] - 0.5) * 0.03 + fl * 0.04
        - crown * 0.02);
      // A touch of metalness on the filaments mimics the specular colour shift
      // graphite actually has; 0 in the resin.
      mtl[i] = 0.18 * crown * (0.6 + fil * 0.6);
    }
  }
  b.hMetres = 0.00035;
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.25;
  b.ao = 0.6;
  b.aoLevels = 3;
  return b;
}

// ─────────────────────────────────────────────────────────────────────── tyre

/**
 * Tyre rubber. Albedo is almost constant (carbon black is ~2% reflectance), so
 * everything readable lives in the normal and roughness:
 *  - a moulded pebble texture with faint mould-flash lines and vent nubs,
 *  - three circumferential grooves with staggered tread blocks between them,
 *  - fine sipes cut into the blocks,
 *  - block crowns buffed smooth by the road while the groove walls stay matte.
 *
 * Convention: **U runs around the circumference, V across the tread width.**
 * Mapped to a sidewall the tread reads as generic moulded rubber, which is why
 * one texture serves both.
 */
function genTyre(n: number, P: BufPool): Build {
  const b = newBuild(n, 0.6, P);

  const mould = fieldFbm(P.take(), n, { octaves: 3, frequency: fq(n, 120), seed: 1601 });
  const micro = fieldFbm(P.take(), n, { octaves: 2, frequency: fq(n, 230), seed: 1607, kind: 'value' });
  const wearN = fieldFbm(P.take(), n, { octaves: 4, frequency: 6, seed: 1613 });
  const nubF1 = P.take(), nubId = P.take();
  fieldWorley(n, fq(n, 40), 1619, { jitter: 1, radiusVar: 0.2, f1: nubF1, id: nubId });

  const col = b.col, h = b.h, rgh = b.rgh;
  const inv = 1 / n;
  const BLOCKS = 14;                       // blocks around the circumference
  const GROOVES = [0.24, 0.5, 0.76];

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) * inv;
    // Circumferential grooves: constant-V bands, so they tile trivially in U.
    let grv = 0;
    for (let k = 0; k < 3; k++) {
      const w = k === 1 ? 0.030 : 0.024;
      grv = Math.max(grv, sstep(w, w * 0.45, Math.abs(v - GROOVES[k])));
    }
    // Shoulder: the tread rolls off at the edges of the contact band.
    const shoulder = sstep(0.12, 0.02, Math.min(v, 1 - v));
    // Which rib are we in — used to stagger the lateral grooves.
    const rib = v < 0.24 ? 0 : v < 0.5 ? 1 : v < 0.76 ? 2 : 3;
    const phase = rib * 0.27;

    for (let x = 0; x < n; x++) {
      const i = y * n + x, c = i * 3;
      const u = (x + 0.5) * inv;

      // Lateral block gaps, staggered per rib.
      const bf = (u + phase) * BLOCKS;
      const bT = bf - Math.floor(bf);
      const lat = sstep(0.11, 0.05, Math.min(bT, 1 - bT));
      // Sipes: thin slits at an angle inside each block.
      const sip = sstep(0.93, 0.985, 0.5 + 0.5 * Math.sin(TAU_ * ((u * BLOCKS * 3) + v * 6)));

      const groove = clamp01(Math.max(grv, lat));
      const blockTop = (1 - groove) * (1 - shoulder * 0.55);

      // Mould vent nubs: tiny raised pips, mostly on the shoulder/sidewall area.
      const nub = nubId[i] > 0.94 ? clamp01((0.16 - nubF1[i]) * 14) * (0.3 + shoulder * 0.7) : 0;

      // Carbon-black rubber. Buffed crowns are marginally lighter (road polish),
      // groove interiors hold dust.
      const buff = blockTop * sstep(0.3, 0.8, wearN[i]);
      const base = 0.0195 * (0.90 + mould[i] * 0.18) * (1 + buff * 0.22);
      const dust = groove * sstep(0.5, 0.9, wearN[i]) * 0.35;
      const r = mix(base, 0.055, dust), g = mix(base, 0.050, dust), bb = mix(base * 1.02, 0.045, dust);
      col[c] = r; col[c + 1] = g; col[c + 2] = bb;

      h[i] = 0.18 + blockTop * 0.70 + nub * 0.18
        + (mould[i] - 0.5) * 0.06 + (micro[i] - 0.5) * 0.04
        - sip * blockTop * 0.30;

      // Buffed crown ≈ 0.58 (slightly sheeny), groove walls ≈ 0.92.
      rgh[i] = clamp01(mix(0.92, 0.60, blockTop * (0.5 + buff * 0.5))
        + (micro[i] - 0.5) * 0.06 - nub * 0.05);
    }
  }
  b.hMetres = 0.009;      // 9 mm tread depth
  b.normalStrength = 1.0;
  b.aoAlbedo = 0.35;
  b.ao = 1;
  return b;
}

// ──────────────────────────────────────────────────────────────────── masks

/**
 * All masks put the payload in **alpha** and leave RGB at 255 so consumers can
 * tint freely (additive smoke, coloured sparks, dark skid rubber). Where a
 * feature needs to be *brighter* than the body — a bokeh rim, a spark head — it
 * is encoded as higher alpha, which works for both additive and alpha blending.
 */
function buildMask(name: string, size: number, aniso: number): THREE.Texture {
  const n = p2(size);
  const P = poolFor(n);
  const img = new ImageData(n, n);
  const d = img.data;
  const inv = 1 / n;
  let repeatU = false;

  switch (name) {
    // ── smoke / dust ───────────────────────────────────────────────────────
    case 'smokePuff':
    case 'dustPuff': {
      const dust = name === 'dustPuff';
      const sd = dust ? 33 : 11;
      // Turbulence at two scales, plus a silhouette-noise field sampled around
      // a circle so the outline is lumpy rather than round.
      const t1 = fieldFbm(P.take(), n, { octaves: 5, frequency: dust ? 6 : 4, seed: sd + 1, mode: dust ? 'billow' : 'fbm' });
      const t2 = fieldFbm(P.take(), n, { octaves: 4, frequency: dust ? 14 : 10, seed: sd + 3 });
      const t3 = fieldFbm(P.take(), n, { octaves: 3, frequency: 5, seed: sd + 7 });
      const grit = dust ? fieldFbm(P.take(), n, { octaves: 2, frequency: 40, seed: sd + 9, kind: 'value' }) : null;
      // Density gradient direction: an off-axis bias so a billboard never reads
      // as a symmetric blob even before it rotates.
      const gx = Math.cos(dust ? 2.1 : 0.7), gy = Math.sin(dust ? 2.1 : 0.7);
      const curl = dust ? 1.15 : 1.9;
      const edgeAmp = dust ? 0.26 : 0.19;

      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const i = y * n + x, p = i * 4;
          const u = (x + 0.5) * inv;
          const dx = u - 0.5, dy = v - 0.5;
          const r = Math.sqrt(dx * dx + dy * dy) * 2;      // 0 centre, 1 at the inscribed circle
          const th = Math.atan2(dy, dx);

          // Rotational curl: shear the sampling angle by (1−r)², so the interior
          // turbulence spirals like a real vortex ring instead of sitting still.
          const sw = th + curl * (1 - r) * (1 - r);
          const rr = r * 0.5;
          const su = 0.5 + Math.cos(sw) * rr, sv = 0.5 + Math.sin(sw) * rr;
          let turb = fieldSample(t1, n, su, sv) * 0.62 + fieldSample(t2, n, su, sv) * 0.38;
          if (grit) turb = turb * 0.86 + grit[i] * 0.14;

          // Lumpy silhouette, continuous in θ because it is read off a circle.
          const eN = fieldSample(t3, n, 0.5 + Math.cos(th) * 0.33, 0.5 + Math.sin(th) * 0.33);
          const rEdge = 0.90 + (eN - 0.5) * 2 * edgeAmp;
          const body = sstep(rEdge, rEdge * (dust ? 0.24 : 0.10), r);

          // Subtle one-sided density gradient (lit side thicker).
          const grad = 0.70 + 0.55 * clamp01(0.5 + (dx * gx + dy * gy) * 1.6);

          let a = body * (dust ? 0.28 + turb * 1.05 : 0.36 + turb * 0.92) * grad;
          // Feather the last 12% hard-ish so it never shows a ring at low opacity.
          a *= sstep(1.02, 0.86, r) * 0.02 + 0.98;
          const c = clamp01(a) * 255;
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = c;
        }
      }
      break;
    }

    // ── spark streak ───────────────────────────────────────────────────────
    case 'sparkStreak': {
      // U = along the streak (head at u = 1), V = across.
      const wob = fieldFbm(P.take(), n, { octaves: 3, frequency: 7, seed: 71, signed: true });
      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const i = y * n + x, p = i * 4;
          const u = (x + 0.5) * inv;
          // The trail wanders slightly — a dead-straight streak looks synthetic.
          const centre = 0.5 + wob[i] * 0.045 * (1 - u);
          const across = Math.abs(v - centre) * 2;
          // Widest and softest at the tail, tight at the incandescent head.
          const w = mix(0.30, 0.055, u * u);
          const core = Math.exp(-(across / w) * (across / w) * 2.4);
          // Along-streak brightness: cools rapidly behind the head.
          const along = Math.pow(clamp01(u), 2.6) * sstep(1.005, 0.965, u);
          // Hot head: a small bright bloom right at the tip.
          const head = Math.exp(-Math.pow((1 - u) / 0.07, 2)) * Math.exp(-(across / 0.10) * (across / 0.10));
          const a = clamp01(core * along * 0.85 + head * 0.9);
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = a * 255;
        }
      }
      break;
    }

    // ── skid mark ──────────────────────────────────────────────────────────
    case 'skidMark': {
      // U along the mark (tileable, so a trail mesh can repeat it), V across.
      repeatU = true;
      const blotchSrc = fieldFbm(P.take(), n, { octaves: 4, frequency: 6, seed: 91 });
      const blotch = fieldXform(P.take(), blotchSrc, n, 1, 0, 0, 6);      // stretched along u
      const edgeSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 5, seed: 97 });
      const edge = fieldXform(P.take(), edgeSrc, n, 1, 0, 0, 9);
      const wanderSrc = fieldFbm(P.take(), n, { octaves: 3, frequency: 4, seed: 101, signed: true });
      const wander = fieldXform(P.take(), wanderSrc, n, 1, 0, 0, 12);
      const grit = fieldFbm(P.take(), n, { octaves: 2, frequency: 60, seed: 103, kind: 'value' });

      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const i = y * n + x, p = i * 4;
          const across = (v - 0.5) * 2;                    // −1 … 1
          const aa = Math.abs(across);
          // Irregular width: the rubber does not lay down in a clean band.
          const halfW = 0.80 + (edge[i] - 0.5) * 0.34;
          const body = sstep(halfW, halfW * 0.42, aa);
          // Longitudinal striations from the tread blocks: constant-ish along the
          // mark, banded across it, with a slow lateral wander.
          const lanes = 0.5 + 0.5 * Math.sin(TAU_ * (across * 4.5 + wander[i] * 0.25));
          const stri = 0.62 + 0.38 * Math.pow(lanes, 0.7);
          // Blotchy density: rubber deposits in patches as the tyre heats.
          const den = 0.45 + blotch[i] * 0.95;
          const a = clamp01(body * stri * den * (0.88 + grit[i] * 0.24));
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = a * 255;
        }
      }
      break;
    }

    // ── lens dirt ──────────────────────────────────────────────────────────
    case 'lensDirt': {
      // Three uncorrelated systems, because real lens grime is not one texture:
      // greasy smudges, dust specks, and cleaning scratches.
      const wx = fieldFbm(P.take(), n, { octaves: 3, frequency: 3, seed: 121 });
      const wy = fieldFbm(P.take(), n, { octaves: 3, frequency: 3, seed: 127 });
      const smSrc = fieldFbm(P.take(), n, { octaves: 4, frequency: 4, seed: 131 });
      const smudge = fieldWarp(P.take(), smSrc, n, wx, wy, 0.30);
      const coverage = fieldFbm(P.take(), n, { octaves: 3, frequency: 2, seed: 137 });
      const fineSm = fieldFbm(P.take(), n, { octaves: 4, frequency: 12, seed: 139 });
      const spF1 = P.take(), spId = P.take();
      fieldWorley(n, Math.max(8, n >> 4), 149, { jitter: 1, radiusVar: 0.45, f1: spF1, id: spId });
      const spF1b = P.take(), spIdb = P.take();
      fieldWorley(n, Math.max(16, n >> 3), 151, { jitter: 1, radiusVar: 0.4, f1: spF1b, id: spIdb });

      // A handful of cleaning scratches: long shallow arcs, not straight lines.
      const SC = 7;
      const sax = new Float32Array(SC), say = new Float32Array(SC);
      const sdx = new Float32Array(SC), sdy = new Float32Array(SC), scw = new Float32Array(SC);
      for (let k = 0; k < SC; k++) {
        sax[k] = hash2(k, 0, 157); say[k] = hash2(k, 1, 157);
        const a = hash2(k, 2, 157) * Math.PI;
        sdx[k] = Math.cos(a); sdy[k] = Math.sin(a);
        scw[k] = 0.0016 + hash2(k, 3, 157) * 0.004;
      }

      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const i = y * n + x, p = i * 4;
          const u = (x + 0.5) * inv;

          // Smudges: broad, soft, low-contrast, and only over part of the frame.
          const cov = sstep(0.42, 0.78, coverage[i]);
          const sm = sstep(0.56, 0.86, smudge[i] * 0.75 + fineSm[i] * 0.25) * cov;

          // Specks: two size grades, sparse, hard-edged.
          const s1 = spId[i] > 0.90 ? clamp01((0.20 - spF1[i]) * 9) : 0;
          const s2 = spIdb[i] > 0.86 ? clamp01((0.24 - spF1b[i]) * 11) : 0;
          const spec = clamp01(s1 * 0.9 + s2 * 0.65);

          // Scratches: distance to a slightly curved line, with break-up so they
          // are dashed rather than continuous.
          let scr = 0;
          for (let k = 0; k < SC; k++) {
            const px = u - sax[k], py = v - say[k];
            const along = px * sdx[k] + py * sdy[k];
            const perp = -px * sdy[k] + py * sdx[k];
            const bend = along * along * 0.35;             // gentle arc
            const dd = Math.abs(perp - bend);
            const lineA = sstep(scw[k], 0, dd) * sstep(0.62, 0.42, Math.abs(along));
            if (lineA > 0) {
              const dash = sstep(0.35, 0.62, fineSm[i]);
              scr = Math.max(scr, lineA * (0.35 + dash * 0.65));
            }
          }

          const a = clamp01(sm * 0.55 + spec * 0.95 + scr * 0.8);
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = a * 255;
        }
      }
      break;
    }

    // ── raindrop ───────────────────────────────────────────────────────────
    case 'raindrop': {
      const inner = fieldFbm(P.take(), n, { octaves: 3, frequency: 9, seed: 161 });
      // 5 satellites so a single quad reads as a splash cluster.
      const SN = 5;
      const sx = new Float32Array(SN), sy = new Float32Array(SN), sr = new Float32Array(SN);
      for (let k = 0; k < SN; k++) {
        const a = hash2(k, 0, 167) * TAU_;
        const rr = 0.30 + hash2(k, 1, 167) * 0.16;
        sx[k] = 0.5 + Math.cos(a) * rr; sy[k] = 0.5 + Math.sin(a) * rr;
        sr[k] = 0.035 + hash2(k, 2, 167) * 0.045;
      }
      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const i = y * n + x, p = i * 4;
          const u = (x + 0.5) * inv;
          const dx = u - 0.5, dy = (v - 0.5) * 0.88;      // slight teardrop squash
          const r = Math.sqrt(dx * dx + dy * dy) * 2;
          const wob = (inner[i] - 0.5) * 0.06;
          const edge = 0.62 + wob;
          const body = sstep(edge, edge - 0.10, r);
          // A drop on glass is a lens: bright meniscus ring, flatter middle.
          const rim = sstep(edge - 0.16, edge - 0.02, r) * body;
          let a = body * (0.55 + inner[i] * 0.18) + rim * 0.42;
          for (let k = 0; k < SN; k++) {
            const ddx = u - sx[k], ddy = v - sy[k];
            const dr = Math.sqrt(ddx * ddx + ddy * ddy);
            a += sstep(sr[k], sr[k] * 0.35, dr) * 0.75;
          }
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = clamp01(a) * 255;
        }
      }
      break;
    }

    // ── bokeh ──────────────────────────────────────────────────────────────
    case 'bokeh': {
      // A 9-blade iris, not a disc. The polygonal edge (and the bright rim from
      // spherical aberration) is what makes defocused highlights read as camera
      // bokeh rather than as blurred dots.
      const BLADES = 9;
      const half = Math.PI / BLADES;
      const cosHalf = Math.cos(half);
      const rot = 0.21;                       // off-axis so no blade is vertical
      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const p = (y * n + x) * 4;
          const u = (x + 0.5) * inv;
          const dx = u - 0.5, dy = v - 0.5;
          const r = Math.sqrt(dx * dx + dy * dy) * 2;
          let th = Math.atan2(dy, dx) + rot;
          // Fold θ into one blade sector, then the polygon radius is
          // cos(half)/cos(θ_local) — exact, no distance-field approximation.
          const step = 2 * half;
          const loc = th - step * Math.floor(th / step) - half;
          // Blades bow outwards slightly (they are curved leaves, not chords).
          const rPoly = (cosHalf / Math.cos(loc)) * (1 + 0.035 * (1 - Math.cos(loc * 2))) * 0.94;
          const inside = sstep(rPoly, rPoly - 0.035, r);
          // Bright rim in the outer 12%.
          const rim = sstep(rPoly - 0.14, rPoly - 0.03, r) * inside;
          // Faint diffraction rings from the aperture edge.
          const rings = Math.cos(r * 46) * 0.03 * inside * sstep(0.2, 0.8, r);
          const a = clamp01(inside * 0.62 + rim * 0.38 + rings);
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = a * 255;
        }
      }
      break;
    }

    // ── flare ──────────────────────────────────────────────────────────────
    case 'flare': {
      const streak = fieldFbm(P.take(), n, { octaves: 3, frequency: 6, seed: 181 });
      const SPIKES = 6;
      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const i = y * n + x, p = i * 4;
          const u = (x + 0.5) * inv;
          const dx = u - 0.5, dy = v - 0.5;
          const r = Math.min(1, Math.sqrt(dx * dx + dy * dy) * 2);
          const th = Math.atan2(dy, dx);
          const core = Math.exp(-r * 8.5);
          const glow = Math.exp(-r * 2.6) * 0.30;
          // Aperture-blade starburst.
          const sp = Math.pow(Math.max(0, Math.cos(th * SPIKES)), 7) * Math.exp(-r * 2.1) * 0.55;
          // Fine radial streaks from dust on the front element.
          const rad = fieldSample(streak, n, 0.5 + Math.cos(th) * 0.3, 0.5 + Math.sin(th) * 0.3);
          const fine = Math.pow(rad, 2.5) * Math.exp(-r * 3.4) * 0.35;
          // Outer halo ring.
          const halo = Math.exp(-Math.pow((r - 0.66) / 0.10, 2)) * 0.16;
          const a = clamp01((core + glow + sp + fine + halo) * sstep(1.0, 0.9, r));
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = a * 255;
        }
      }
      break;
    }

    // ── radial fade ────────────────────────────────────────────────────────
    default: {
      // Kept mathematically clean — this is the utility ramp for blob shadows,
      // light pools and soft vignettes, where any noise would be a defect.
      for (let y = 0; y < n; y++) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x++) {
          const p = (y * n + x) * 4;
          const u = (x + 0.5) * inv;
          const dx = u - 0.5, dy = v - 0.5;
          const r = Math.sqrt(dx * dx + dy * dy) * 2;
          const t = clamp01(1 - r);
          d[p] = d[p + 1] = d[p + 2] = 255;
          d[p + 3] = t * t * (3 - 2 * t) * 255;
        }
      }
      break;
    }
  }

  P.release();
  const t = toTexture(img, { srgb: false, anisotropy: aniso });
  // Skid marks are laid along a trail strip, so they must repeat lengthwise;
  // everything else is a single sprite and must clamp or it will bleed.
  t.wrapS = repeatU ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

// ──────────────────────────────────────────────────────────────────── atlases

/**
 * Dilate RGB outwards into transparent pixels, then darken the semi-transparent
 * fringe.
 *
 * This is the fix for the white halo that plagues procedural foliage. A leaf
 * drawn on a transparent canvas has *undefined* RGB where alpha is 0 (the 2D
 * canvas leaves it black or, once un-premultiplied, arbitrary). Mip filtering
 * and bilinear taps then average that garbage into the leaf edge, producing a
 * bright or black rim. Copying real leaf colour outwards makes every filtered
 * tap land on plausible colour; darkening the fringe biases any remaining error
 * towards shadow, which reads as leaf self-occlusion rather than as a halo.
 * Both together are what "premultiply-safe edges" means in practice.
 */
function bleedEdges(img: ImageData, passes = 4, fringeDarken = 0.6): void {
  const n = img.width, np = n * n;
  const d = img.data;
  const filled = new Uint8Array(np);
  for (let i = 0; i < np; i++) filled[i] = d[i * 4 + 3] > 8 ? 1 : 0;
  const prev = new Uint8Array(np);
  const srgb = new Uint8ClampedArray(np * 3);

  for (let pass = 0; pass < passes; pass++) {
    prev.set(filled);
    for (let i = 0, p = 0, q = 0; i < np; i++, p += 4, q += 3) {
      srgb[q] = d[p]; srgb[q + 1] = d[p + 1]; srgb[q + 2] = d[p + 2];
    }
    let changed = 0;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = y * n + x;
        if (prev[i]) continue;
        let r = 0, g = 0, b = 0, c = 0;
        for (let oy = -1; oy <= 1; oy++) {
          const yy = y + oy; if (yy < 0 || yy >= n) continue;
          for (let ox = -1; ox <= 1; ox++) {
            const xx = x + ox; if (xx < 0 || xx >= n) continue;
            const j = yy * n + xx;
            if (!prev[j]) continue;
            const q = j * 3;
            r += srgb[q]; g += srgb[q + 1]; b += srgb[q + 2]; c++;
          }
        }
        if (c > 0) {
          const p = i * 4;
          d[p] = (r / c) | 0; d[p + 1] = (g / c) | 0; d[p + 2] = (b / c) | 0;
          filled[i] = 1; changed++;
        }
      }
    }
    if (!changed) break;
  }

  // Darken the partially-transparent rim so filtering errs towards shadow.
  for (let i = 0, p = 0; i < np; i++, p += 4) {
    const a = d[p + 3];
    if (a > 4 && a < 210) {
      const k = fringeDarken + (1 - fringeDarken) * (a / 210);
      d[p] *= k; d[p + 1] *= k; d[p + 2] *= k;
    }
  }
}

/**
 * Multiply RGB by an occlusion term derived from *coarse alpha coverage*: the
 * deeper inside a leaf cluster a texel is, the less sky reaches it. This one
 * pass is what turns a flat sprite of leaves into something that reads as a
 * volume when it is instanced a thousand times.
 */
function clusterAO(img: ImageData, strength = 0.55, level = 4): void {
  const n = img.width, np = n * n;
  const d = img.data;
  let cur = new Float32Array(np);
  for (let i = 0; i < np; i++) cur[i] = d[i * 4 + 3] / 255;
  let cs = n;
  for (let l = 0; l < level; l++) {
    const ns = cs >> 1; if (ns < 2) break;
    const next = new Float32Array(ns * ns);
    for (let y = 0; y < ns; y++) {
      const r0 = y * 2 * cs, r1 = (y * 2 + 1) * cs;
      for (let x = 0; x < ns; x++) {
        const c0 = x * 2, c1 = x * 2 + 1;
        next[y * ns + x] = (cur[r0 + c0] + cur[r0 + c1] + cur[r1 + c0] + cur[r1 + c1]) * 0.25;
      }
    }
    cur = next; cs = ns;
  }
  const shift = Math.log2(n / cs) | 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x, p = i * 4;
      if (d[p + 3] < 4) continue;
      const cov = cur[(y >> shift) * cs + (x >> shift)];
      const k = 1 - strength * clamp01(cov * 1.15);
      d[p] *= k; d[p + 1] *= k; d[p + 2] *= k;
    }
  }
}

/** Run `fn` in a unit-square coordinate system placed over atlas cell (cx,cy). */
function inCell(g: CanvasRenderingContext2D, cellPx: number, cx: number, cy: number, fn: () => void): void {
  g.save();
  g.translate(cx * cellPx, cy * cellPx);
  g.scale(cellPx, cellPx);
  g.beginPath();
  g.rect(0, 0, 1, 1);
  g.clip();
  fn();
  g.restore();
}

const rgbStr = (r: number, g: number, b: number) =>
  `rgb(${Math.round(clamp01(r) * 255)},${Math.round(clamp01(g) * 255)},${Math.round(clamp01(b) * 255)})`;

/** Rounded-rect path without relying on `roundRect` being available. */
function roundRectPath(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  g.beginPath();
  g.moveTo(x + rr, y);
  g.lineTo(x + w - rr, y); g.quadraticCurveTo(x + w, y, x + w, y + rr);
  g.lineTo(x + w, y + h - rr); g.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  g.lineTo(x + rr, y + h); g.quadraticCurveTo(x, y + h, x, y + h - rr);
  g.lineTo(x, y + rr); g.quadraticCurveTo(x, y, x + rr, y);
  g.closePath();
}

/**
 * Leaf outline in a local frame: base at (0,0), tip at (1,0). `lobes` > 0 adds
 * an oak-style scalloped margin, `serrate` a fine saw edge. Built as a polygon
 * so the margin can be modulated per-sample — bezier leaves all look like the
 * same almond.
 */
function leafPath(g: CanvasRenderingContext2D, width: number, lobes: number, serrate: number, seed: number): void {
  const STEPS = 26;
  g.beginPath();
  for (let side = 0; side < 2; side++) {
    const sgn = side === 0 ? -1 : 1;
    for (let s = 0; s <= STEPS; s++) {
      const t = side === 0 ? s / STEPS : 1 - s / STEPS;
      // Base profile: fat at 35% of the length, pointed tip, narrow petiole.
      let w = width * Math.sin(Math.pow(t, 0.62) * Math.PI) * (1 - t * 0.12);
      if (lobes > 0) w *= 1 - lobes * 0.34 * Math.abs(Math.sin(t * Math.PI * 3.5));
      if (serrate > 0) w *= 1 + serrate * 0.10 * Math.sin(t * Math.PI * 22 + seed);
      const px = t, py = sgn * w;
      if (side === 0 && s === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
  }
  g.closePath();
}

/** One leaf, drawn with a base→tip gradient, a midrib and a lit edge. */
function drawLeaf(
  g: CanvasRenderingContext2D, len: number, width: number,
  lobes: number, serrate: number, seed: number,
  baseCol: [number, number, number], tipCol: [number, number, number],
): void {
  g.save();
  g.scale(len, len);
  const grd = g.createLinearGradient(0, 0, 1, 0);
  grd.addColorStop(0, rgbStr(baseCol[0], baseCol[1], baseCol[2]));
  grd.addColorStop(1, rgbStr(tipCol[0], tipCol[1], tipCol[2]));
  g.fillStyle = grd;
  leafPath(g, width, lobes, serrate, seed);
  g.fill();
  // Midrib: a darker line, plus two faint laterals. Veins are the cheapest way
  // to make a leaf sprite survive being seen up close.
  g.strokeStyle = rgbStr(baseCol[0] * 0.55, baseCol[1] * 0.55, baseCol[2] * 0.55);
  g.lineWidth = 0.022;
  g.beginPath(); g.moveTo(0.02, 0); g.lineTo(0.96, 0); g.stroke();
  g.lineWidth = 0.012;
  g.beginPath();
  for (let k = 1; k <= 3; k++) {
    const t = 0.22 + k * 0.2;
    g.moveTo(t, 0); g.lineTo(t + 0.16, -width * 0.62 * Math.sin(t * Math.PI));
    g.moveTo(t, 0); g.lineTo(t + 0.16, width * 0.62 * Math.sin(t * Math.PI));
  }
  g.stroke();
  g.restore();
}

/** Foliage colour: a lush→dry ramp with per-leaf value jitter, in sRGB 0..1. */
function foliageColour(r: () => number, dry: number, shade: number): [number, number, number] {
  const lush: [number, number, number] = [0.20, 0.42, 0.14];
  const dryC: [number, number, number] = [0.62, 0.52, 0.20];
  const jit = 0.82 + r() * 0.36;
  const k = jit * shade;
  return [
    mix(lush[0], dryC[0], dry) * k,
    mix(lush[1], dryC[1], dry) * k,
    mix(lush[2], dryC[2], dry) * k,
  ];
}

/**
 * 4×4 = 16 leaf clusters, four species × four variants:
 *  0 broadleaf (lobed, oak-like)      2 conifer sprig (needles)
 *  1 simple ovate (birch/beech)       3 compound (ash/acacia leaflets)
 * Each cell is independent, so a Scatter system can pick a cell per instance
 * and get genuine variety instead of sixteen rotations of one blob.
 */
function drawFoliageCell(g: CanvasRenderingContext2D, index: number): void {
  const r = rng(index * 977 + 13);
  const species = index & 3;
  const dry = index >= 12 ? 0.55 + r() * 0.35 : r() * 0.22;   // last row is autumn
  const cx = 0.5, cy = 0.94;

  // Stem / petiole structure
  g.strokeStyle = rgbStr(0.16, 0.12, 0.07);
  g.lineCap = 'round';
  const stemLen = 0.55 + r() * 0.2;
  g.lineWidth = 0.022;
  g.beginPath();
  g.moveTo(cx, cy);
  g.quadraticCurveTo(cx + (r() - 0.5) * 0.2, cy - stemLen * 0.6, cx + (r() - 0.5) * 0.3, cy - stemLen);
  g.stroke();

  if (species === 2) {
    // ── conifer sprig: many short needles either side of the shoot
    const N = 46;
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      const px = cx + (r() - 0.5) * 0.02 + t * (r() - 0.5) * 0.12;
      const py = cy - t * (stemLen + 0.22);
      const side = i & 1 ? 1 : -1;
      const len = (0.20 + r() * 0.10) * (1 - t * 0.45);
      // Needles splay outwards and forwards from the shoot (canvas +y is down).
      const ang = -Math.PI / 2 + side * (0.72 + r() * 0.48);
      const c = foliageColour(r, dry * 0.7, 0.75 + t * 0.45);
      g.strokeStyle = rgbStr(c[0], c[1], c[2]);
      g.lineWidth = 0.014 + r() * 0.008;
      g.beginPath();
      g.moveTo(px, py);
      g.lineTo(px + Math.cos(ang) * len, py + Math.sin(ang) * len);
      g.stroke();
    }
    return;
  }

  if (species === 3) {
    // ── compound leaf: paired leaflets up a rachis
    const pairs = 5 + ((r() * 3) | 0);
    for (let i = 0; i < pairs; i++) {
      const t = 0.12 + (i / pairs) * 0.88;
      const px = cx + (r() - 0.5) * 0.05;
      const py = cy - t * (stemLen + 0.18);
      for (let s = -1; s <= 1; s += 2) {
        const c = foliageColour(r, dry, 0.72 + t * 0.5);
        const c2 = foliageColour(r, dry, 0.95 + t * 0.4);
        g.save();
        g.translate(px, py);
        g.rotate(s * (0.75 + r() * 0.35) + (s < 0 ? Math.PI : 0));
        drawLeaf(g, 0.20 + r() * 0.07, 0.30, 0, 0.6, i * 3, c, c2);
        g.restore();
      }
    }
    // terminal leaflet
    const c = foliageColour(r, dry, 1.05);
    g.save(); g.translate(cx, cy - stemLen - 0.16); g.rotate(-Math.PI / 2);
    drawLeaf(g, 0.20, 0.30, 0, 0.6, 7, c, foliageColour(r, dry, 1.2));
    g.restore();
    return;
  }

  // ── broadleaf clusters: 5–9 leaves fanned around the stem tip
  const count = 5 + ((r() * 5) | 0);
  const lobes = species === 0 ? 0.8 + r() * 0.2 : 0;
  const serr = species === 0 ? 0.3 : 0.8;
  for (let i = 0; i < count; i++) {
    const t = i / count;
    const ang = -Math.PI / 2 + (t - 0.5) * (2.3 + r() * 0.8) + (r() - 0.5) * 0.35;
    const px = cx + (r() - 0.5) * 0.16;
    const py = cy - stemLen * (0.45 + r() * 0.7);
    // Back leaves are darker and drawn first, so the cluster has depth order.
    const depth = 0.62 + t * 0.55;
    const c = foliageColour(r, dry, depth);
    const c2 = foliageColour(r, dry, depth * 1.22);
    g.save();
    g.translate(px, py);
    g.rotate(ang);
    drawLeaf(g, 0.30 + r() * 0.16, species === 0 ? 0.38 : 0.28, lobes, serr, i * 5 + index, c, c2);
    g.restore();
  }
}

/**
 * 2×2 = 4 distant-LOD tree silhouettes: broadleaf, tall poplar/cypress,
 * conifer, and a low bushy shrub. Canopies are built from a few hundred
 * translucent blobs with a vertical light gradient, which at billboard sizes is
 * indistinguishable from a rendered tree and costs nothing at runtime.
 */
function drawTreeCell(g: CanvasRenderingContext2D, species: number): void {
  const r = rng(species * 5231 + 7);
  const groundY = 0.985;

  // ── trunk + branches, drawn recursively
  const trunkTop = species === 1 ? 0.42 : species === 2 ? 0.72 : 0.55;
  const trunkW = species === 3 ? 0.020 : species === 1 ? 0.030 : 0.048;
  g.strokeStyle = 'rgb(46,38,30)';
  g.lineCap = 'round';

  const branch = (x: number, y: number, ang: number, len: number, w: number, depth: number) => {
    const ex = x + Math.cos(ang) * len, ey = y - Math.sin(ang) * len;
    g.lineWidth = w;
    g.beginPath(); g.moveTo(x, y); g.lineTo(ex, ey); g.stroke();
    if (depth <= 0 || len < 0.05) return;
    const n = 2 + ((r() * 2) | 0);
    for (let i = 0; i < n; i++) {
      const spread = species === 1 ? 0.45 : 0.85;
      branch(ex, ey, ang + (r() - 0.5) * spread * 2, len * (0.58 + r() * 0.2), w * 0.62, depth - 1);
    }
  };
  branch(0.5, groundY, Math.PI / 2, groundY - trunkTop, trunkW, species === 3 ? 2 : 3);

  // ── canopy
  const blobs = species === 2 ? 340 : 260;
  const cyc = species === 1 ? 0.34 : species === 2 ? 0.42 : species === 3 ? 0.68 : 0.36;
  const rx = species === 1 ? 0.14 : species === 3 ? 0.42 : 0.36;
  const ry = species === 1 ? 0.30 : species === 2 ? 0.34 : species === 3 ? 0.22 : 0.28;
  for (let i = 0; i < blobs; i++) {
    // Rejection-sampled ellipse, biased outwards so the silhouette has edge
    // detail rather than a dense middle and a soft rim.
    let dx = 0, dy = 0, d = 2;
    while (d > 1) { dx = r() * 2 - 1; dy = r() * 2 - 1; d = dx * dx + dy * dy; }
    const bulge = Math.pow(Math.sqrt(d), 0.55) / Math.max(1e-3, Math.sqrt(d));
    dx *= bulge; dy *= bulge;
    let px = 0.5 + dx * rx;
    let py = cyc + dy * ry;
    if (species === 2) {
      // Conifer: width tapers linearly to the apex, giving the classic cone.
      const t = clamp01((py - (cyc - ry)) / (ry * 2));
      px = 0.5 + dx * rx * (0.15 + t * 0.95);
    }
    // Light falls from above: crown blobs bright, understory dark.
    const lit = clamp01(1 - (py - (cyc - ry)) / (ry * 2.1));
    const shade = 0.42 + lit * 0.95;
    const dry = species === 3 ? 0.24 : 0.10;
    const c = foliageColour(r, dry + r() * 0.14, shade);
    g.fillStyle = rgbStr(c[0], c[1], c[2]);
    const rad = (species === 3 ? 0.030 : 0.038) * (0.55 + r() * 0.9);
    g.beginPath();
    g.ellipse(px, py, rad, rad * (0.7 + r() * 0.5), r() * Math.PI, 0, TAU_);
    g.fill();
  }
}

/** 4×4 = 16 small debris sprites for impact/scrape particles. */
function drawDebrisCell(g: CanvasRenderingContext2D, index: number): void {
  const r = rng(index * 3301 + 29);
  const blob = (cxp: number, cyp: number, rad: number, pts: number, rough: number, fill: string) => {
    g.beginPath();
    for (let i = 0; i <= pts; i++) {
      const a = (i / pts) * TAU_;
      const rr = rad * (1 - rough * 0.5 + r() * rough);
      const px = cxp + Math.cos(a) * rr, py = cyp + Math.sin(a) * rr * 0.86;
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.closePath();
    g.fillStyle = fill;
    g.fill();
  };

  switch (index) {
    case 0: case 1: case 2: {                      // stones
      const v = 0.30 + index * 0.09;
      blob(0.5, 0.5, 0.34, 9, 0.5, rgbStr(v * 1.04, v, v * 0.95));
      // lit crown + contact shadow give the flake a sense of form
      blob(0.44, 0.42, 0.17, 8, 0.6, rgbStr(v * 1.4, v * 1.36, v * 1.3));
      blob(0.58, 0.64, 0.15, 7, 0.6, rgbStr(v * 0.55, v * 0.54, v * 0.53));
      break;
    }
    case 3: case 4: {                              // dirt clods
      blob(0.5, 0.5, 0.36, 11, 0.6, rgbStr(0.34, 0.24, 0.15));
      blob(0.45, 0.44, 0.20, 9, 0.7, rgbStr(0.46, 0.34, 0.21));
      for (let i = 0; i < 12; i++) blob(0.2 + r() * 0.6, 0.2 + r() * 0.6, 0.03 + r() * 0.03, 6, 0.8, rgbStr(0.26, 0.18, 0.11));
      break;
    }
    case 5: case 6: {                              // torn leaves
      g.save(); g.translate(0.14, 0.5); g.rotate((r() - 0.5) * 0.8);
      const dry = index === 6 ? 0.8 : 0.25;
      drawLeaf(g, 0.74, 0.34, index === 5 ? 0.7 : 0, 0.5, index, foliageColour(r, dry, 0.8), foliageColour(r, dry, 1.15));
      g.restore();
      break;
    }
    case 7: {                                      // twig
      g.strokeStyle = 'rgb(58,44,32)'; g.lineCap = 'round';
      g.lineWidth = 0.05;
      g.beginPath(); g.moveTo(0.12, 0.7); g.quadraticCurveTo(0.5, 0.4, 0.88, 0.34); g.stroke();
      g.lineWidth = 0.028;
      g.beginPath(); g.moveTo(0.52, 0.5); g.lineTo(0.66, 0.72); g.stroke();
      break;
    }
    case 8: case 9: {                              // rubber chunks
      blob(0.5, 0.5, 0.33, 7, 0.75, 'rgb(20,19,20)');
      blob(0.45, 0.43, 0.16, 6, 0.8, 'rgb(38,36,37)');
      break;
    }
    case 10: {                                     // glass shard
      g.beginPath();
      g.moveTo(0.22, 0.78); g.lineTo(0.42, 0.16); g.lineTo(0.74, 0.36); g.lineTo(0.62, 0.82);
      g.closePath();
      g.fillStyle = 'rgba(198,222,228,0.62)'; g.fill();
      g.strokeStyle = 'rgba(240,252,255,0.9)'; g.lineWidth = 0.022; g.stroke();
      break;
    }
    case 11: {                                     // paper scrap
      g.beginPath();
      g.moveTo(0.18, 0.28); g.lineTo(0.80, 0.20); g.lineTo(0.74, 0.76); g.lineTo(0.24, 0.82);
      g.closePath();
      g.fillStyle = 'rgb(206,202,190)'; g.fill();
      g.beginPath(); g.moveTo(0.80, 0.20); g.lineTo(0.74, 0.76); g.lineTo(0.90, 0.52);
      g.closePath(); g.fillStyle = 'rgb(158,154,144)'; g.fill();
      break;
    }
    case 12: {                                     // grass tuft
      for (let i = 0; i < 14; i++) {
        const c = foliageColour(r, 0.2 + r() * 0.5, 0.7 + r() * 0.6);
        g.strokeStyle = rgbStr(c[0], c[1], c[2]);
        g.lineWidth = 0.024; g.lineCap = 'round';
        const bx = 0.5 + (r() - 0.5) * 0.3;
        g.beginPath(); g.moveTo(bx, 0.94);
        g.quadraticCurveTo(bx + (r() - 0.5) * 0.4, 0.55, bx + (r() - 0.5) * 0.7, 0.14 + r() * 0.3);
        g.stroke();
      }
      break;
    }
    case 13: {                                     // metal fragment
      g.beginPath();
      g.moveTo(0.20, 0.62); g.lineTo(0.34, 0.22); g.lineTo(0.78, 0.30); g.lineTo(0.70, 0.74);
      g.closePath();
      g.fillStyle = 'rgb(126,128,132)'; g.fill();
      g.beginPath(); g.moveTo(0.34, 0.22); g.lineTo(0.78, 0.30); g.lineTo(0.62, 0.44);
      g.closePath(); g.fillStyle = 'rgb(178,180,184)'; g.fill();
      blob(0.44, 0.60, 0.13, 8, 0.7, 'rgba(128,58,20,0.75)');
      break;
    }
    case 14: {                                     // asphalt chunk
      blob(0.5, 0.5, 0.35, 8, 0.6, 'rgb(38,37,38)');
      for (let i = 0; i < 16; i++) blob(0.22 + r() * 0.56, 0.22 + r() * 0.56, 0.018 + r() * 0.022, 6, 0.7, 'rgb(104,100,94)');
      break;
    }
    default: {                                     // dust wisp
      const grd = g.createRadialGradient(0.5, 0.5, 0.02, 0.5, 0.5, 0.46);
      grd.addColorStop(0, 'rgba(168,146,112,0.72)');
      grd.addColorStop(0.55, 'rgba(152,132,102,0.32)');
      grd.addColorStop(1, 'rgba(140,122,96,0)');
      g.fillStyle = grd;
      g.beginPath(); g.ellipse(0.5, 0.5, 0.46, 0.38, 0.4, 0, TAU_); g.fill();
      break;
    }
  }
}

/**
 * HUD glyph indices. The HUD picks a cell with
 * `u = (i % 8) / 8, v = 1 - (floor(i / 8) + 1) / 8` on the 8×8 atlas.
 * Indices are stable — append, never reorder.
 */
export const HUD_ICON = {
  gear: 0, lap: 1, flag: 2, timer: 3, arrowUp: 4, cone: 5, warning: 6, position: 7,
  speedo: 8, trophy: 9, pin: 10, chevrons: 11, pause: 12, play: 13, sliders: 14, camera: 15,
  fuel: 16, tyre: 17, wrench: 18, music: 19, clock: 20, star: 21, check: 22, close: 23,
  sun: 24, rain: 25, arrowLeft: 26, arrowRight: 27, plus: 28, minus: 29, target: 30, crown: 31,
} as const;

/** Crisp vector-style glyph in the unit square, white with transparent ground. */
function drawIcon(g: CanvasRenderingContext2D, id: number): void {
  g.strokeStyle = '#fff';
  g.fillStyle = '#fff';
  g.lineWidth = 0.085;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  const poly = (pts: number[][], close = true, fill = true) => {
    g.beginPath();
    for (let i = 0; i < pts.length; i++) (i === 0 ? g.moveTo : g.lineTo).call(g, pts[i][0], pts[i][1]);
    if (close) g.closePath();
    if (fill) g.fill(); else g.stroke();
  };
  const ring = (cxp: number, cyp: number, rad: number, w: number) => {
    g.lineWidth = w; g.beginPath(); g.arc(cxp, cyp, rad, 0, TAU_); g.stroke();
  };

  switch (id) {
    case HUD_ICON.gear: {
      const teeth = 8, ro = 0.40, ri = 0.30;
      g.beginPath();
      for (let i = 0; i < teeth * 2; i++) {
        const a = (i / (teeth * 2)) * TAU_;
        const rr = i % 2 === 0 ? ro : ri;
        const px = 0.5 + Math.cos(a) * rr, py = 0.5 + Math.sin(a) * rr;
        if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
      }
      g.closePath();
      g.arc(0.5, 0.5, 0.14, 0, TAU_, true);      // reversed → punches the hub out
      g.fill();
      break;
    }
    case HUD_ICON.lap: {
      g.lineWidth = 0.10;
      g.beginPath(); g.arc(0.5, 0.52, 0.30, Math.PI * 0.30, Math.PI * 1.72); g.stroke();
      poly([[0.74, 0.20], [0.90, 0.40], [0.64, 0.44]]);
      break;
    }
    case HUD_ICON.flag: {
      g.lineWidth = 0.07;
      g.beginPath(); g.moveTo(0.20, 0.10); g.lineTo(0.20, 0.92); g.stroke();
      const c = 4, w = 0.62 / c, h = 0.40 / c;
      for (let j = 0; j < c; j++) {
        for (let i = 0; i < c; i++) {
          if (((i + j) & 1) === 0) continue;
          g.fillRect(0.24 + i * w, 0.14 + j * h, w, h);
        }
      }
      g.lineWidth = 0.045;
      g.strokeRect(0.24, 0.14, 0.62, 0.40);
      break;
    }
    case HUD_ICON.timer: {
      ring(0.5, 0.56, 0.31, 0.085);
      g.lineWidth = 0.075;
      g.beginPath(); g.moveTo(0.5, 0.56); g.lineTo(0.5, 0.36); g.moveTo(0.5, 0.56); g.lineTo(0.66, 0.62); g.stroke();
      g.fillRect(0.42, 0.10, 0.16, 0.09);
      g.lineWidth = 0.06;
      g.beginPath(); g.moveTo(0.5, 0.19); g.lineTo(0.5, 0.25); g.stroke();
      break;
    }
    case HUD_ICON.arrowUp:
      poly([[0.5, 0.10], [0.84, 0.48], [0.62, 0.48], [0.62, 0.90], [0.38, 0.90], [0.38, 0.48], [0.16, 0.48]]);
      break;
    case HUD_ICON.cone:
      poly([[0.5, 0.10], [0.72, 0.80], [0.28, 0.80]]);
      g.fillRect(0.16, 0.82, 0.68, 0.10);
      g.globalCompositeOperation = 'destination-out';
      g.fillRect(0.30, 0.44, 0.40, 0.10);
      g.globalCompositeOperation = 'source-over';
      break;
    case HUD_ICON.warning: {
      g.lineWidth = 0.10;
      poly([[0.5, 0.12], [0.92, 0.86], [0.08, 0.86]], true, false);
      g.lineWidth = 0.10;
      g.beginPath(); g.moveTo(0.5, 0.42); g.lineTo(0.5, 0.62); g.stroke();
      g.beginPath(); g.arc(0.5, 0.74, 0.045, 0, TAU_); g.fill();
      break;
    }
    case HUD_ICON.position:
      g.fillRect(0.10, 0.56, 0.24, 0.34);
      g.fillRect(0.38, 0.34, 0.24, 0.56);
      g.fillRect(0.66, 0.66, 0.24, 0.24);
      break;
    case HUD_ICON.speedo: {
      g.lineWidth = 0.10;
      g.beginPath(); g.arc(0.5, 0.66, 0.34, Math.PI * 1.08, Math.PI * 1.92); g.stroke();
      for (let i = 0; i <= 4; i++) {
        const a = Math.PI * (1.10 + i * 0.20);
        g.lineWidth = 0.05;
        g.beginPath();
        g.moveTo(0.5 + Math.cos(a) * 0.22, 0.66 + Math.sin(a) * 0.22);
        g.lineTo(0.5 + Math.cos(a) * 0.28, 0.66 + Math.sin(a) * 0.28);
        g.stroke();
      }
      g.lineWidth = 0.075;
      g.beginPath(); g.moveTo(0.5, 0.66); g.lineTo(0.70, 0.44); g.stroke();
      break;
    }
    case HUD_ICON.trophy: {
      poly([[0.30, 0.12], [0.70, 0.12], [0.66, 0.48], [0.34, 0.48]]);
      g.lineWidth = 0.065;
      g.beginPath(); g.arc(0.24, 0.24, 0.12, Math.PI * 0.5, Math.PI * 1.6); g.stroke();
      g.beginPath(); g.arc(0.76, 0.24, 0.12, Math.PI * 1.4, Math.PI * 0.5); g.stroke();
      g.fillRect(0.45, 0.48, 0.10, 0.22);
      g.fillRect(0.28, 0.70, 0.44, 0.10);
      g.fillRect(0.22, 0.80, 0.56, 0.10);
      break;
    }
    case HUD_ICON.pin: {
      g.beginPath();
      g.moveTo(0.5, 0.94);
      g.bezierCurveTo(0.18, 0.60, 0.16, 0.34, 0.30, 0.22);
      g.bezierCurveTo(0.44, 0.08, 0.70, 0.12, 0.78, 0.30);
      g.bezierCurveTo(0.86, 0.48, 0.70, 0.68, 0.5, 0.94);
      g.closePath();
      g.arc(0.5, 0.36, 0.11, 0, TAU_, true);
      g.fill();
      break;
    }
    case HUD_ICON.chevrons:
      g.lineWidth = 0.11;
      g.beginPath(); g.moveTo(0.18, 0.50); g.lineTo(0.5, 0.18); g.lineTo(0.82, 0.50); g.stroke();
      g.beginPath(); g.moveTo(0.18, 0.82); g.lineTo(0.5, 0.50); g.lineTo(0.82, 0.82); g.stroke();
      break;
    case HUD_ICON.pause:
      roundRectPath(g, 0.24, 0.14, 0.16, 0.72, 0.06); g.fill();
      roundRectPath(g, 0.60, 0.14, 0.16, 0.72, 0.06); g.fill();
      break;
    case HUD_ICON.play:
      poly([[0.26, 0.12], [0.84, 0.50], [0.26, 0.88]]);
      break;
    case HUD_ICON.sliders: {
      g.lineWidth = 0.075;
      const ys = [0.26, 0.5, 0.74], kx = [0.68, 0.36, 0.58];
      for (let i = 0; i < 3; i++) {
        g.beginPath(); g.moveTo(0.14, ys[i]); g.lineTo(0.86, ys[i]); g.stroke();
        g.beginPath(); g.arc(kx[i], ys[i], 0.10, 0, TAU_); g.fill();
      }
      break;
    }
    case HUD_ICON.camera:
      roundRectPath(g, 0.10, 0.28, 0.80, 0.54, 0.10); g.fill();
      g.fillRect(0.34, 0.18, 0.24, 0.12);
      g.globalCompositeOperation = 'destination-out';
      g.beginPath(); g.arc(0.5, 0.56, 0.16, 0, TAU_); g.fill();
      g.globalCompositeOperation = 'source-over';
      ring(0.5, 0.56, 0.16, 0.055);
      break;
    case HUD_ICON.fuel:
      roundRectPath(g, 0.16, 0.14, 0.42, 0.74, 0.08); g.fill();
      g.globalCompositeOperation = 'destination-out';
      g.fillRect(0.24, 0.24, 0.26, 0.20);
      g.globalCompositeOperation = 'source-over';
      g.lineWidth = 0.07;
      g.beginPath(); g.moveTo(0.58, 0.34); g.lineTo(0.80, 0.34); g.lineTo(0.80, 0.60);
      g.stroke();
      g.beginPath(); g.arc(0.80, 0.66, 0.07, 0, TAU_); g.fill();
      break;
    case HUD_ICON.tyre:
      ring(0.5, 0.5, 0.36, 0.16);
      ring(0.5, 0.5, 0.13, 0.09);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU_;
        g.lineWidth = 0.05;
        g.beginPath();
        g.moveTo(0.5 + Math.cos(a) * 0.22, 0.5 + Math.sin(a) * 0.22);
        g.lineTo(0.5 + Math.cos(a) * 0.29, 0.5 + Math.sin(a) * 0.29);
        g.stroke();
      }
      break;
    case HUD_ICON.wrench:
      g.save();
      g.translate(0.5, 0.5); g.rotate(-Math.PI / 4); g.translate(-0.5, -0.5);
      roundRectPath(g, 0.43, 0.30, 0.14, 0.60, 0.06); g.fill();
      g.lineWidth = 0.13;
      g.beginPath(); g.arc(0.5, 0.26, 0.16, Math.PI * 0.72, Math.PI * 0.28); g.stroke();
      g.restore();
      break;
    case HUD_ICON.music:
      g.beginPath(); g.ellipse(0.30, 0.74, 0.14, 0.11, -0.3, 0, TAU_); g.fill();
      g.beginPath(); g.ellipse(0.70, 0.64, 0.14, 0.11, -0.3, 0, TAU_); g.fill();
      g.lineWidth = 0.065;
      g.beginPath(); g.moveTo(0.43, 0.74); g.lineTo(0.43, 0.20); g.lineTo(0.83, 0.12); g.lineTo(0.83, 0.64); g.stroke();
      break;
    case HUD_ICON.clock:
      ring(0.5, 0.5, 0.34, 0.085);
      g.lineWidth = 0.075;
      g.beginPath(); g.moveTo(0.5, 0.5); g.lineTo(0.5, 0.27); g.moveTo(0.5, 0.5); g.lineTo(0.68, 0.58); g.stroke();
      break;
    case HUD_ICON.star: {
      const pts: number[][] = [];
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i / 10) * TAU_;
        const rr = i % 2 === 0 ? 0.42 : 0.18;
        pts.push([0.5 + Math.cos(a) * rr, 0.5 + Math.sin(a) * rr]);
      }
      poly(pts);
      break;
    }
    case HUD_ICON.check:
      g.lineWidth = 0.13;
      g.beginPath(); g.moveTo(0.16, 0.52); g.lineTo(0.40, 0.76); g.lineTo(0.86, 0.24); g.stroke();
      break;
    case HUD_ICON.close:
      g.lineWidth = 0.12;
      g.beginPath(); g.moveTo(0.20, 0.20); g.lineTo(0.80, 0.80); g.moveTo(0.80, 0.20); g.lineTo(0.20, 0.80); g.stroke();
      break;
    case HUD_ICON.sun:
      g.beginPath(); g.arc(0.5, 0.5, 0.20, 0, TAU_); g.fill();
      g.lineWidth = 0.07;
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU_;
        g.beginPath();
        g.moveTo(0.5 + Math.cos(a) * 0.28, 0.5 + Math.sin(a) * 0.28);
        g.lineTo(0.5 + Math.cos(a) * 0.40, 0.5 + Math.sin(a) * 0.40);
        g.stroke();
      }
      break;
    case HUD_ICON.rain:
      g.beginPath();
      g.arc(0.36, 0.40, 0.17, 0, TAU_);
      g.arc(0.60, 0.36, 0.21, 0, TAU_);
      g.fill();
      g.fillRect(0.19, 0.40, 0.62, 0.14);
      g.lineWidth = 0.075;
      for (let i = 0; i < 3; i++) {
        const x = 0.28 + i * 0.22;
        g.beginPath(); g.moveTo(x, 0.64); g.lineTo(x - 0.05, 0.86); g.stroke();
      }
      break;
    case HUD_ICON.arrowLeft:
      poly([[0.14, 0.50], [0.50, 0.16], [0.50, 0.36], [0.88, 0.36], [0.88, 0.64], [0.50, 0.64], [0.50, 0.84]]);
      break;
    case HUD_ICON.arrowRight:
      poly([[0.86, 0.50], [0.50, 0.16], [0.50, 0.36], [0.12, 0.36], [0.12, 0.64], [0.50, 0.64], [0.50, 0.84]]);
      break;
    case HUD_ICON.plus:
      g.fillRect(0.42, 0.14, 0.16, 0.72);
      g.fillRect(0.14, 0.42, 0.72, 0.16);
      break;
    case HUD_ICON.minus:
      g.fillRect(0.14, 0.42, 0.72, 0.16);
      break;
    case HUD_ICON.target:
      ring(0.5, 0.5, 0.34, 0.08);
      ring(0.5, 0.5, 0.16, 0.08);
      g.lineWidth = 0.07;
      g.beginPath();
      g.moveTo(0.5, 0.04); g.lineTo(0.5, 0.20);
      g.moveTo(0.5, 0.80); g.lineTo(0.5, 0.96);
      g.moveTo(0.04, 0.5); g.lineTo(0.20, 0.5);
      g.moveTo(0.80, 0.5); g.lineTo(0.96, 0.5);
      g.stroke();
      break;
    case HUD_ICON.crown:
      poly([[0.10, 0.72], [0.10, 0.28], [0.30, 0.48], [0.50, 0.20], [0.70, 0.48], [0.90, 0.28], [0.90, 0.72]]);
      g.fillRect(0.10, 0.76, 0.80, 0.12);
      break;
    default:
      break;   // remaining cells stay empty: room to extend without a reflow
  }
}

function buildAtlas(name: string, size: number, aniso: number): { texture: THREE.Texture; cells: number } {
  const n = p2(size);
  // `cells` is the grid dimension. Billboard trees are 4 species → a 2×2 grid.
  const cells = name === 'hudIcons' ? 8 : name === 'billboardTree' ? 2 : 4;
  const { ctx } = makeCanvas(n);
  ctx.clearRect(0, 0, n, n);
  const cp = n / cells;

  for (let cy = 0; cy < cells; cy++) {
    for (let cx = 0; cx < cells; cx++) {
      const idx = cy * cells + cx;
      inCell(ctx, cp, cx, cy, () => {
        switch (name) {
          case 'foliage': drawFoliageCell(ctx, idx); break;
          case 'billboardTree': drawTreeCell(ctx, idx); break;
          case 'debris': drawDebrisCell(ctx, idx); break;
          default: drawIcon(ctx, idx); break;
        }
      });
    }
  }

  const img = ctx.getImageData(0, 0, n, n);
  if (name === 'foliage') {
    clusterAO(img, 0.42, 4);
    bleedEdges(img, 4, 0.55);
  } else if (name === 'billboardTree') {
    clusterAO(img, 0.30, 5);
    bleedEdges(img, 4, 0.6);
  } else if (name === 'debris') {
    bleedEdges(img, 3, 0.7);
  } else {
    // Glyphs: bleed white outwards but do *not* darken the fringe, or the icons
    // pick up a grey outline when minified.
    bleedEdges(img, 3, 1);
  }

  const t = toTexture(img, { srgb: true, anisotropy: aniso });
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return { texture: t, cells };
}

// ───────────────────────────────────────────────────────────────── blue noise

/**
 * Void-and-cluster blue noise (Ulichney 1993), returning a rank per texel.
 *
 * The energy field is a wrapped Gaussian splat maintained incrementally, so each
 * insertion/removal costs one kernel splat instead of a full recomputation. The
 * classic phase-3 role inversion past 50% is omitted — for dithering and
 * stochastic alpha the difference is not visible, and it halves the code.
 *
 * 64² is deliberate: the spectrum is already good and the O(N²) extreme scans
 * stay around 20 ms, which a 128² would not.
 */
function voidAndCluster(n: number): Int32Array {
  const np = n * n;
  const bin = new Uint8Array(np);
  const energy = new Float32Array(np);
  const R = Math.min(9, (n >> 1) - 1);
  const sigma = 1.9, inv2s2 = 1 / (2 * sigma * sigma);
  const kw = 2 * R + 1;
  const K = new Float32Array(kw * kw);
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      K[(dy + R) * kw + (dx + R)] = Math.exp(-(dx * dx + dy * dy) * inv2s2);
    }
  }
  const splat = (idx: number, sign: number) => {
    const cy = (idx / n) | 0, cx = idx - cy * n;
    for (let dy = -R; dy <= R; dy++) {
      const yy = (((cy + dy) % n) + n) % n;
      const row = yy * n, krow = (dy + R) * kw;
      for (let dx = -R; dx <= R; dx++) {
        const xx = (((cx + dx) % n) + n) % n;
        energy[row + xx] += sign * K[krow + dx + R];
      }
    }
  };
  /** Tightest cluster (max energy among 1s) or largest void (min among 0s). */
  const extreme = (want: number): number => {
    let best = -1, bv = want === 1 ? -Infinity : Infinity;
    for (let i = 0; i < np; i++) {
      if (bin[i] !== want) continue;
      const e = energy[i];
      if (want === 1 ? e > bv : e < bv) { bv = e; best = i; }
    }
    return best;
  };

  const rand = rng(0x51A17E);
  const target = Math.max(1, (np / 10) | 0);
  let ones = 0;
  while (ones < target) {
    const i = (rand() * np) | 0;
    if (!bin[i]) { bin[i] = 1; splat(i, 1); ones++; }
  }
  // Relax the initial pattern into a locally-optimal one.
  for (let it = 0; it < 4096; it++) {
    const c = extreme(1);
    if (c < 0) break;
    bin[c] = 0; splat(c, -1);
    const v = extreme(0);
    if (v < 0) { bin[c] = 1; splat(c, 1); break; }
    if (v === c) { bin[c] = 1; splat(c, 1); break; }
    bin[v] = 1; splat(v, 1);
  }

  const proto = bin.slice();
  const rank = new Int32Array(np);

  // Phase 1 — strip the prototype down, handing out the lowest ranks last.
  for (let r = ones - 1; r >= 0; r--) {
    const c = extreme(1);
    if (c < 0) break;
    bin[c] = 0; splat(c, -1);
    rank[c] = r;
  }
  // Phase 2 — refill from the prototype, always into the largest void.
  bin.set(proto);
  energy.fill(0);
  for (let i = 0; i < np; i++) if (bin[i]) splat(i, 1);
  for (let r = ones; r < np; r++) {
    const v = extreme(0);
    if (v < 0) break;
    bin[v] = 1; splat(v, 1);
    rank[v] = r;
  }
  return rank;
}
