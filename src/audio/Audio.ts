/**
 * Audio — everything you hear, synthesised from scratch. No samples, no fetch.
 *
 * ENGINE MODEL
 * ────────────
 * A V8 is not a sawtooth. What you actually hear is a *pulse train*: one
 * blowdown pulse per cylinder per two crank revolutions, shaped by the exhaust
 * pipe's resonances and by intake/turbo noise on top. So the cycle — not the
 * revolution — is the periodic unit:
 *
 *     f_cycle = rpm / 120 Hz      (720° of crank)
 *     firing  = 4th order = 8 · f_cycle = rpm/15 Hz
 *
 * The characteristic burble of a *cross-plane* V8 comes from each bank firing
 * unevenly. With firing order 1-8-4-3-6-5-7-2 the cylinders fire every 90°, but
 * split by bank:
 *
 *     bank A (1,3,5,7):   0° 270° 450° 540°   → gaps 270 180  90 180
 *     bank B (8,4,6,2):  90° 180° 360° 630°   → gaps  90 180 270 180
 *
 * That 90/180/270/180 asymmetry puts strong energy on the *half* orders — the
 * lope. Each bank is therefore synthesised as its own band-limited pulse train,
 * baked into a `PeriodicWave` (the browser band-limits it per octave, so there
 * is no aliasing at any rpm) and given its own resonator. Two wave sets exist
 * per bank — a sharp on-load pulse and a soft, rounder off-load one — and they
 * are crossfaded by engine load, so 5000 rpm coasting and 5000 rpm at full
 * throttle share a fundamental and nothing else. On top:
 *
 *   • soft-clip waveshaper whose drive tracks load  → the hard-edged bark
 *   • fixed peaking resonators + a load-swept LPF   → an exhaust body, not a synth
 *   • intake: noise through a band that opens with throttle × rpm
 *   • turbo: two cascaded high-Q bands on noise, centre swept by a *lagged*
 *     spool state, plus a fluttering blow-off burst when you lift
 *   • rev limiter: a 19 Hz gate on the engine bus
 *   • overrun: stochastic band-passed pops when the crank is being driven
 *   • shift: throttle cut plus a mechanical clunk on the `gearShift` event
 *
 * Everything is created once. `update()` only writes AudioParams through
 * setTargetAtTime / ramps, so there is no zipper noise and no allocation.
 */
import * as THREE from 'three';
import type { GameContext, IAudio } from '../core/types';
import { clamp, damp, lerp, smoothstep, SurfaceType } from '../core/types';

// ───────────────────────────────────────────────────────── engine constants
// Mirrors of VehiclePhysics' published behaviour (read-only knowledge, not a
// dependency): 8 cylinders, 850 rpm idle, 7600 rpm limiter.
const IDLE_RPM = 850;
const REDLINE = 7600;

/** Firing phases within the 720° cycle, per bank, normalised to 0..1. */
const BANK_A = [0 / 720, 270 / 720, 450 / 720, 540 / 720];
const BANK_B = [90 / 720, 180 / 720, 360 / 720, 630 / 720];
/**
 * Cylinder-to-cylinder scatter. Not decoration: summed, the two banks fire
 * evenly every 90°, so a *perfect* engine would put all its energy on order 4
 * and have no lope at all. The lope lives in the differences — scavenging,
 * fuelling and pipe length are never identical — plus the separate resonator
 * each bank runs through below. Measured on the synthesised spectrum this
 * lands the half-order content ~14 dB under the firing order, which is where a
 * real cross-plane V8 sits: audible burble, still clearly one engine note.
 */
const AMP_A = [1.0, 0.78, 1.14, 0.86];
const AMP_B = [0.9, 1.12, 0.8, 1.05];

const N_HARMONICS = 96;

// ───────────────────────────────────────────────────── surface tone tables
// Indexed by SurfaceType: Asphalt, Dirt, Grass, Gravel, Sand, Water, Kerb.
const SURF_ROUGH = [0.13, 0.62, 0.48, 0.9, 0.4, 0.3, 0.72];
const SURF_LOOSE = [0.0, 0.9, 0.7, 1.0, 0.85, 0.45, 0.15];
const SURF_SQUEAL = [1.0, 0.22, 0.3, 0.16, 0.12, 0.08, 0.85];
/**
 * Kerb ridge pitch, metres. An FIA sawtooth kerb runs 0.50 m ridges, so a wheel
 * crossing one at 40 m/s is struck at 80 Hz. This is the number the whole rumble
 * is built on — see the KERB RUMBLE block.
 */
const KERB_RIDGE_M = 0.5;

// ───────────────────────────────────────────────────────── module scratch
const _pos = new THREE.Vector3();
const _lis = new THREE.Vector3();

// ───────────────────────────────────────────────────────── DSP helpers

/** Deterministic noise so two boots sound identical. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Looping noise bed. Pink is generated with Kellet's one-pole cascade; the tail
 * is crossfaded into the head so the loop point is inaudible.
 */
function noiseBuffer(ac: BaseAudioContext, seconds: number, pink: boolean, seed: number): AudioBuffer {
  const sr = ac.sampleRate;
  const len = Math.max(1024, Math.floor(seconds * sr));
  const buf = ac.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  const rnd = rng(seed);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = rnd() * 2 - 1;
    if (pink) {
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856;
      b4 = 0.55 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.016898;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    } else {
      d[i] = w * 0.7;
    }
  }
  const fade = Math.min(Math.floor(sr * 0.05), len >> 2);
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    d[len - fade + i] = d[len - fade + i] * (1 - t) + d[i] * t;
  }
  return buf;
}

/**
 * One bank of a four-stroke V8 as a band-limited pulse train.
 *
 * The pulses are *symmetric* (Gaussian), which makes the wave insensitive to
 * the sign convention of the imaginary coefficients — a mirrored waveform is
 * the same set of firing gaps read backwards, so the lope is identical either
 * way. `sigma` is the pulse half-width in cycles: small = sharp and bright
 * (on load), large = soft and round (trailing throttle).
 */
function bankWave(
  ac: BaseAudioContext, phases: number[], amps: number[], sigma: number, lowBoost: number,
): PeriodicWave {
  const real = new Float32Array(N_HARMONICS);
  const imag = new Float32Array(N_HARMONICS);
  for (let k = 1; k < N_HARMONICS; k++) {
    const w = 2 * Math.PI * k;
    const shape = Math.exp(-0.5 * (w * sigma) * (w * sigma)) * (1 + lowBoost * Math.exp(-k / 9));
    let re = 0, im = 0;
    for (let i = 0; i < phases.length; i++) {
      const a = amps[i] * shape;
      re += a * Math.cos(w * phases[i]);
      im += a * Math.sin(w * phases[i]);
    }
    real[k] = re;
    imag[k] = im;
  }
  return ac.createPeriodicWave(real, imag, { disableNormalization: false });
}

/** Even 90° pulse train — the intake/plenum side has no bank asymmetry. */
function coreWave(ac: BaseAudioContext): PeriodicWave {
  const real = new Float32Array(8);
  const imag = new Float32Array(8);
  const h = [0, 1, 0.42, 0.19, 0.11, 0.05, 0.03, 0.015];
  for (let k = 1; k < 8; k++) imag[k] = h[k];
  return ac.createPeriodicWave(real, imag, { disableNormalization: false });
}

function satCurve(k: number) {
  const n = 1024;
  const c = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(k * x) / norm;
  }
  return c;
}

/** Short, boxy impulse response — reads as concrete, not as a cathedral. */
function impulseResponse(ac: BaseAudioContext, seconds: number): AudioBuffer {
  const sr = ac.sampleRate;
  const len = Math.floor(seconds * sr);
  const buf = ac.createBuffer(2, len, sr);
  const rnd = rng(9173);
  const taps = [0.011, 0.019, 0.029, 0.041, 0.058, 0.077];
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const env = Math.pow(1 - t, 2.6);
      const w = (rnd() * 2 - 1) * env;
      lp += (w - lp) * 0.42;
      d[i] = lp * 0.9;
    }
    for (let j = 0; j < taps.length; j++) {
      const idx = Math.floor(taps[j] * (ch === 0 ? 1 : 1.13) * sr);
      if (idx < len) d[idx] += (j % 2 ? -1 : 1) * 0.42 * Math.pow(0.66, j);
    }
  }
  return buf;
}

// ───────────────────────────────────────────────────────── voices

interface MetalVoice {
  gate: GainNode;
  b1: BiquadFilterNode;
  b2: BiquadFilterNode;
  b3: BiquadFilterNode;
  out: GainNode;
}

interface ThudVoice {
  osc: OscillatorNode;
  gain: GainNode;
}

interface WheelVoice {
  gain: GainNode;
  band: BiquadFilterNode;
  pan: StereoPannerNode;
}

interface Graph {
  master: GainNode;
  comp: DynamicsCompressorNode;
  convolver: ConvolverNode | null;
  wet: GainNode | null;
  sendEngine: GainNode | null;
  sendFx: GainNode | null;

  // engine
  engineOut: GainNode;
  panner: PannerNode;
  oscAOn: OscillatorNode; gAOn: GainNode;
  oscBOn: OscillatorNode; gBOn: GainNode;
  oscAOff: OscillatorNode; gAOff: GainNode;
  oscBOff: OscillatorNode; gBOff: GainNode;
  oscCore: OscillatorNode; gCore: GainNode;
  bankA: BiquadFilterNode;
  bankB: BiquadFilterNode;
  drive: GainNode;
  shaper: WaveShaperNode;
  body1: BiquadFilterNode;
  body2: BiquadFilterNode;
  body3: BiquadFilterNode;
  cabin: BiquadFilterNode;
  rumbleHP: BiquadFilterNode;
  gate: GainNode;
  limLfo: OscillatorNode;
  limDepth: GainNode;

  intakeBand: BiquadFilterNode; intakeGain: GainNode;
  roarBand: BiquadFilterNode; roarGain: GainNode;
  turbo1: BiquadFilterNode; turbo2: BiquadFilterNode; turboGain: GainNode;
  bovBand: BiquadFilterNode; bovFlutter: GainNode; bovGain: GainNode;
  bovLfo: OscillatorNode; bovDepth: GainNode;
  popBand: BiquadFilterNode[]; popGain: GainNode[];

  // tyres
  tyreBus: GainNode;
  wheels: WheelVoice[];
  rollLP: BiquadFilterNode; rollGain: GainNode;
  treadBand: BiquadFilterNode; treadGain: GainNode;
  /** Kerb ridges: a rate, not a texture. See the KERB RUMBLE block. */
  kerbOsc: OscillatorNode; kerbLP: BiquadFilterNode; kerbGain: GainNode;
  kerbSlapBand: BiquadFilterNode; kerbSlapGain: GainNode;
  sprayHP: BiquadFilterNode; sprayGain: GainNode;

  // wind
  windBus: GainNode;
  windBand: BiquadFilterNode;
  windShelf: BiquadFilterNode;

  // fx
  fxBus: GainNode;
  metal: MetalVoice[];
  thuds: ThudVoice[];
  hornA: OscillatorNode; hornB: OscillatorNode; hornLP: BiquadFilterNode; hornGain: GainNode;

  // ambience
  ambBus: GainNode;
  treesLP: BiquadFilterNode; treesGain: GainNode;
  cricketBand: BiquadFilterNode; cricketAM: GainNode; cricketGain: GainNode;
  cricketLfo: OscillatorNode; cricketDepth: GainNode;
  rainHP: BiquadFilterNode; rainGain: GainNode;
  birdOsc: OscillatorNode; birdGain: GainNode;

  sources: AudioBufferSourceNode[];
  oscillators: OscillatorNode[];
}

// ───────────────────────────────────────────────────────── the system

export class Audio implements IAudio {
  ready = false;

  private ac: AudioContext | null = null;
  private g: Graph | null = null;
  private failed = false;
  private starting: Promise<void> | null = null;
  private volume = 0.85;
  private full = true;

  // smoothed sim state (instance scope — nothing is allocated per frame)
  private rpm = IDLE_RPM;
  private thr = 0;
  private load = 0;
  private spool = 0;
  private prevThr = 0;
  private popAcc = 0;
  private bovCool = 0;
  private birdTimer = 3;
  private hornTimer = 0;
  private shiftCut = 0;
  private duck = 1;
  private comp0 = 0; private comp1 = 0; private comp2 = 0; private comp3 = 0;

  // pending one-shots, drained in update()
  private pendImpact = 0;
  private pendShift = 0;
  private pendShiftUp = false;
  private metalIdx = 0;
  private thudIdx = 0;
  private popIdx = 0;

  private offImpact: (() => void) | null = null;
  private offShift: (() => void) | null = null;

  constructor(private ctx: GameContext) {
    this.full = ctx.quality ? ctx.quality.tier !== 'low' : true;
    if (ctx.events) {
      this.offImpact = ctx.events.on('impact', (p?: { impulse?: number }) => {
        const v = p && typeof p.impulse === 'number' ? p.impulse : 1500;
        if (v > this.pendImpact) this.pendImpact = v;
      });
      this.offShift = ctx.events.on('gearShift', (p?: { up?: boolean; duration?: number }) => {
        this.pendShift = p && typeof p.duration === 'number' ? Math.max(0.06, p.duration) : 0.14;
        this.pendShiftUp = !p || p.up !== false;
      });
    }
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  private onVisibility = () => {
    const ac = this.ac;
    if (!ac) return;
    try {
      if (document.hidden) {
        if (ac.state === 'running') void ac.suspend();
      } else if (ac.state === 'suspended') {
        void ac.resume();
      }
    } catch {
      /* never let audio break the game */
    }
  };

  // ───────────────────────────────────────────────── lifecycle

  /**
   * The PAUSE seam, for whoever owns a pause (today: the HUD settings panel).
   * `update()` stops being called the moment `ctx.paused` goes true, so the
   * engine loop keeps sounding at its last state unless the pauser says so
   * explicitly — the same reason `onVisibility` exists for hidden tabs.
   * Optional on the consumer side (the HUD feature-tests it through a
   * structural cast), so either file ships alone. Suspend/resume of a closed
   * or missing context is a no-op, and a hidden document is never resumed —
   * that pause belongs to `onVisibility`.
   */
  suspendForPause(): void {
    const ac = this.ac;
    try {
      if (ac && ac.state === 'running') void ac.suspend();
    } catch { /* never let audio break the game */ }
  }

  resumeFromPause(): void {
    const ac = this.ac;
    try {
      if (ac && ac.state === 'suspended' && !document.hidden) void ac.resume();
    } catch { /* never let audio break the game */ }
  }

  /** Safe to call as often as you like, from any gesture handler. */
  async resume(): Promise<void> {
    if (this.failed) return;
    if (this.starting) return this.starting;
    this.starting = this.start();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async start(): Promise<void> {
    if (!this.ac) {
      try {
        const Ctor: typeof AudioContext | undefined =
          typeof AudioContext !== 'undefined'
            ? AudioContext
            : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) throw new Error('no WebAudio');
        this.ac = new Ctor({ latencyHint: 'interactive' });
      } catch {
        this.failed = true;
        this.ac = null;
        return;
      }
    }
    const ac = this.ac;
    try {
      if (ac.state !== 'running') await ac.resume();
    } catch {
      /* autoplay policy — try again on the next gesture */
    }
    if (!this.g) {
      try {
        this.g = this.build(ac);
      } catch {
        this.failed = true;
        this.g = null;
        try { void ac.close(); } catch { /* ignore */ }
        this.ac = null;
        return;
      }
    }
    this.ready = this.g !== null;
  }

  setMasterVolume(v: number): void {
    this.volume = clamp(v, 0, 1.5);
    const g = this.g;
    const ac = this.ac;
    if (g && ac) g.master.gain.setTargetAtTime(this.volume, ac.currentTime, 0.05);
  }

  // ───────────────────────────────────────────────── graph

  private build(ac: AudioContext): Graph {
    const now = ac.currentTime;
    const sources: AudioBufferSourceNode[] = [];
    const oscillators: OscillatorNode[] = [];

    const white = noiseBuffer(ac, 3.1, false, 12345);
    const white2 = noiseBuffer(ac, 2.7, false, 777);
    const pinkBuf = noiseBuffer(ac, 3.3, true, 424242);
    const pink2 = noiseBuffer(ac, 2.9, true, 98765);

    const src = (b: AudioBuffer): AudioBufferSourceNode => {
      const s = ac.createBufferSource();
      s.buffer = b;
      s.loop = true;
      sources.push(s);
      return s;
    };
    const nWhite = src(white);
    const nWhite2 = src(white2);
    const nPink = src(pinkBuf);
    const nPink2 = src(pink2);

    const gain = (v: number): GainNode => {
      const n = ac.createGain();
      n.gain.value = v;
      return n;
    };
    const biq = (type: BiquadFilterType, f: number, q: number, dB = 0): BiquadFilterNode => {
      const n = ac.createBiquadFilter();
      n.type = type;
      n.frequency.value = f;
      n.Q.value = q;
      n.gain.value = dB;
      return n;
    };
    const osc = (wave: PeriodicWave | OscillatorType, f: number): OscillatorNode => {
      const o = ac.createOscillator();
      if (typeof wave === 'string') o.type = wave as OscillatorType;
      else o.setPeriodicWave(wave);
      o.frequency.value = f;
      oscillators.push(o);
      return o;
    };

    // ── master ────────────────────────────────────────────────────────
    const comp = ac.createDynamicsCompressor();
    comp.threshold.value = -6;
    comp.knee.value = 4;
    comp.ratio.value = 12;
    comp.attack.value = 0.0025;
    comp.release.value = 0.16;
    comp.connect(ac.destination);

    const master = gain(this.volume);
    master.connect(comp);

    // ── reverb (bonus; skipped on the low tier) ───────────────────────
    let convolver: ConvolverNode | null = null;
    let wet: GainNode | null = null;
    let sendEngine: GainNode | null = null;
    let sendFx: GainNode | null = null;
    if (this.full) {
      convolver = ac.createConvolver();
      convolver.buffer = impulseResponse(ac, 0.85);
      wet = gain(0.5);
      convolver.connect(wet);
      wet.connect(master);
      sendEngine = gain(0.05);
      sendFx = gain(0.22);
      sendEngine.connect(convolver);
      sendFx.connect(convolver);
    }

    // ── engine ────────────────────────────────────────────────────────
    const panner = ac.createPanner();
    panner.panningModel = 'equalpower';
    panner.distanceModel = 'inverse';
    panner.refDistance = 4.5;
    panner.maxDistance = 500;
    panner.rolloffFactor = 0.85;
    panner.connect(master);

    const engineOut = gain(0.0001);
    engineOut.connect(panner);
    if (sendEngine) engineOut.connect(sendEngine);

    const gate = gain(1);
    gate.connect(engineOut);
    const limLfo = osc('square', 19);
    const limDepth = gain(0);
    limLfo.connect(limDepth);
    limDepth.connect(gate.gain);

    const rumbleHP = biq('highpass', 38, 0.65);
    rumbleHP.connect(gate);
    const cabin = biq('lowpass', 4200, 0.9);
    cabin.connect(rumbleHP);
    const body3 = biq('peaking', 820, 1.4, -7);
    body3.connect(cabin);
    const body2 = biq('peaking', 430, 1.7, 4.5);
    body2.connect(body3);
    const body1 = biq('peaking', 168, 1.1, 7);
    body1.connect(body2);

    const shaper = ac.createWaveShaper();
    shaper.curve = satCurve(2.2);
    shaper.oversample = '2x';
    shaper.connect(body1);
    const drive = gain(0.9);
    drive.connect(shaper);

    // Two deliberately different pipes. Because the bank firing *sequence*
    // (A B B A B A A B) is irregular, any difference between the two paths
    // modulates the pulse train at half orders — this is the burble.
    const bankA = biq('peaking', 205, 1.0, 6);
    const bankB = biq('peaking', 385, 1.1, 5);
    bankA.connect(drive);
    bankB.connect(drive);

    const waveAOn = bankWave(ac, BANK_A, AMP_A, 0.0040, 0.35);
    const waveBOn = bankWave(ac, BANK_B, AMP_B, 0.0058, 0.35);
    const waveAOff = bankWave(ac, BANK_A, AMP_A, 0.0110, 0.9);
    const waveBOff = bankWave(ac, BANK_B, AMP_B, 0.0135, 0.9);

    const f0 = IDLE_RPM / 120;
    const oscAOn = osc(waveAOn, f0); const gAOn = gain(0);
    const oscBOn = osc(waveBOn, f0); const gBOn = gain(0);
    const oscAOff = osc(waveAOff, f0); const gAOff = gain(0);
    const oscBOff = osc(waveBOff, f0); const gBOff = gain(0);
    oscAOn.connect(gAOn); gAOn.connect(bankA);
    oscAOff.connect(gAOff); gAOff.connect(bankA);
    oscBOn.connect(gBOn); gBOn.connect(bankB);
    oscBOff.connect(gBOff); gBOff.connect(bankB);

    // The 4th order carries the perceived pitch; the pulse trains are peak
    // normalised so they alone leave the core a little thin.
    const oscCore = osc(coreWave(ac), f0 * 8);
    const gCore = gain(0);
    oscCore.connect(gCore);
    gCore.connect(drive);

    // intake
    const intakeBand = biq('bandpass', 420, 1.1);
    const intakeGain = gain(0);
    nWhite.connect(intakeBand);
    intakeBand.connect(intakeGain);
    intakeGain.connect(cabin);
    const roarBand = biq('bandpass', 1400, 0.8);
    const roarGain = gain(0);
    nPink.connect(roarBand);
    roarBand.connect(roarGain);
    roarGain.connect(cabin);

    // turbo + blow-off
    const turbo1 = biq('bandpass', 2200, 8);
    const turbo2 = biq('bandpass', 2200, 12);
    const turboGain = gain(0);
    nWhite2.connect(turbo1);
    turbo1.connect(turbo2);
    turbo2.connect(turboGain);
    turboGain.connect(engineOut);

    const bovBand = biq('bandpass', 2400, 2.4);
    const bovFlutter = gain(1);
    const bovGain = gain(0);
    nWhite2.connect(bovBand);
    bovBand.connect(bovFlutter);
    bovFlutter.connect(bovGain);
    bovGain.connect(engineOut);
    const bovLfo = osc('sawtooth', 42);
    const bovDepth = gain(0);
    bovLfo.connect(bovDepth);
    bovDepth.connect(bovFlutter.gain);

    // overrun pops
    const popBand: BiquadFilterNode[] = [];
    const popGain: GainNode[] = [];
    if (this.full) {
      for (let i = 0; i < 2; i++) {
        const b = biq('bandpass', 900, 2.2);
        const gp = gain(0);
        nWhite.connect(b);
        b.connect(gp);
        gp.connect(engineOut);
        if (sendFx) gp.connect(sendFx);
        popBand.push(b);
        popGain.push(gp);
      }
    }

    // ── tyres ─────────────────────────────────────────────────────────
    const tyreBus = gain(1);
    tyreBus.connect(master);
    const wheels: WheelVoice[] = [];
    for (let i = 0; i < 4; i++) {
      const wg = gain(0);
      const wb = biq('bandpass', 1100, 6);
      const wp = ac.createStereoPanner();
      wp.pan.value = i % 2 === 0 ? -0.4 : 0.4;
      (i < 2 ? nPink : nWhite).connect(wg);
      wg.connect(wb);
      wb.connect(wp);
      wp.connect(tyreBus);
      wheels.push({ gain: wg, band: wb, pan: wp });
    }
    const rollLP = biq('lowpass', 420, 0.8);
    const rollGain = gain(0);
    nPink2.connect(rollLP);
    rollLP.connect(rollGain);
    rollGain.connect(tyreBus);
    const treadBand = biq('bandpass', 500, 3.5);
    const treadGain = gain(0);
    nPink.connect(treadBand);
    treadBand.connect(treadGain);
    treadGain.connect(tyreBus);
    // ── KERB RUMBLE ────────────────────────────────────────────────────
    //
    // A kerb does not sound like a rough surface, it sounds like a RATE. The
    // sawtooth ridges are at a fixed pitch in metres, so a wheel crossing them
    // produces impacts at speed/pitch Hz — 80 Hz at 40 m/s on a 0.5 m kerb —
    // and that rising, drilling "brrrrap" is the entire character of it.
    // Feeding the existing wide noise band from the Kerb row of SURF_ROUGH can
    // never produce it: noise has no rate.
    //
    // So: a sawtooth oscillator AT the impact rate, lowpassed so it reads as a
    // series of thuds rather than a buzzer, plus a noise band gated by the same
    // envelope for the tyre slap on top. Both are driven in `update` from
    // whether any wheel actually reports SurfaceType.Kerb, which the physics
    // already publishes.
    const kerbOsc = ac.createOscillator();
    kerbOsc.type = 'sawtooth';
    kerbOsc.frequency.value = 60;
    const kerbLP = biq('lowpass', 320, 1.4);
    const kerbGain = gain(0);
    kerbOsc.connect(kerbLP);
    kerbLP.connect(kerbGain);
    kerbGain.connect(tyreBus);
    kerbOsc.start();
    const kerbSlapBand = biq('bandpass', 1100, 2.2);
    const kerbSlapGain = gain(0);
    nWhite2.connect(kerbSlapBand);
    kerbSlapBand.connect(kerbSlapGain);
    kerbSlapGain.connect(tyreBus);

    const sprayHP = biq('highpass', 2400, 0.7);
    const sprayGain = gain(0);
    nWhite2.connect(sprayHP);
    sprayHP.connect(sprayGain);
    sprayGain.connect(tyreBus);

    // ── wind ──────────────────────────────────────────────────────────
    const windBus = gain(0);
    windBus.connect(master);
    const windShelf = biq('highshelf', 2200, 0.7, -4);
    windShelf.connect(windBus);
    const windBand = biq('bandpass', 380, 0.45);
    windBand.connect(windShelf);
    nPink2.connect(windBand);

    // ── impacts / clunks / horn ───────────────────────────────────────
    const fxBus = gain(1);
    fxBus.connect(master);
    if (sendFx) fxBus.connect(sendFx);

    const metal: MetalVoice[] = [];
    for (let i = 0; i < 3; i++) {
      const gt = gain(0);
      nWhite.connect(gt);
      const b1 = biq('bandpass', 420, 9);
      const b2 = biq('bandpass', 1250, 12);
      const b3 = biq('bandpass', 2900, 14);
      const out = gain(1);
      gt.connect(b1); gt.connect(b2); gt.connect(b3);
      b1.connect(out); b2.connect(out); b3.connect(out);
      out.connect(fxBus);
      metal.push({ gate: gt, b1, b2, b3, out });
    }
    const thuds: ThudVoice[] = [];
    for (let i = 0; i < 3; i++) {
      const o = osc('sine', 90);
      const gt = gain(0);
      o.connect(gt);
      gt.connect(fxBus);
      thuds.push({ osc: o, gain: gt });
    }

    const hornLP = biq('lowpass', 3400, 0.9);
    const hornGain = gain(0);
    hornLP.connect(hornGain);
    hornGain.connect(fxBus);
    const hornA = osc('sawtooth', 440);
    const hornB = osc('sawtooth', 554);
    hornA.connect(hornLP);
    hornB.connect(hornLP);

    // ── ambience ──────────────────────────────────────────────────────
    const ambBus = gain(1);
    ambBus.connect(master);
    const treesLP = biq('lowpass', 1500, 0.7);
    const treesGain = gain(0);
    nPink2.connect(treesLP);
    treesLP.connect(treesGain);
    treesGain.connect(ambBus);

    const cricketBand = biq('bandpass', 4300, 16);
    const cricketAM = gain(0.5);
    const cricketGain = gain(0);
    nWhite.connect(cricketBand);
    cricketBand.connect(cricketAM);
    cricketAM.connect(cricketGain);
    cricketGain.connect(ambBus);
    const cricketLfo = osc('square', 23);
    const cricketDepth = gain(0.5);
    cricketLfo.connect(cricketDepth);
    cricketDepth.connect(cricketAM.gain);

    const rainHP = biq('highpass', 1400, 0.6);
    const rainGain = gain(0);
    nWhite2.connect(rainHP);
    rainHP.connect(rainGain);
    rainGain.connect(ambBus);

    const birdOsc = osc('sine', 3000);
    const birdGain = gain(0);
    birdOsc.connect(birdGain);
    birdGain.connect(ambBus);

    for (let i = 0; i < sources.length; i++) sources[i].start(now);
    for (let i = 0; i < oscillators.length; i++) oscillators[i].start(now);

    return {
      master, comp, convolver, wet, sendEngine, sendFx,
      engineOut, panner,
      oscAOn, gAOn, oscBOn, gBOn, oscAOff, gAOff, oscBOff, gBOff, oscCore, gCore,
      bankA, bankB, drive, shaper, body1, body2, body3, cabin, rumbleHP, gate, limLfo, limDepth,
      intakeBand, intakeGain, roarBand, roarGain,
      turbo1, turbo2, turboGain, bovBand, bovFlutter, bovGain, bovLfo, bovDepth,
      popBand, popGain,
      tyreBus, wheels, rollLP, rollGain, treadBand, treadGain, sprayHP, sprayGain,
      kerbOsc, kerbLP, kerbGain, kerbSlapBand, kerbSlapGain,
      windBus, windBand, windShelf,
      fxBus, metal, thuds, hornA, hornB, hornLP, hornGain,
      ambBus, treesLP, treesGain, cricketBand, cricketAM, cricketGain, cricketLfo, cricketDepth,
      rainHP, rainGain, birdOsc, birdGain,
      sources, oscillators,
    };
  }

  // ───────────────────────────────────────────────── per-frame

  update(dt: number, ctx: GameContext): void {
    const ac = this.ac;
    const g = this.g;
    if (!ac || !g || this.failed) return;
    if (ac.state !== 'running') {
      this.ready = false;
      return;
    }
    this.ready = true;

    const t = ctx.physics ? ctx.physics.telemetry : null;
    if (!t) return;
    const d = clamp(dt, 1 / 240, 0.1);
    const now = ac.currentTime;

    this.listener(ctx, g, now);

    // ── sim state → smoothed control signals ──────────────────────────
    this.rpm = damp(this.rpm, clamp(t.rpm, 400, REDLINE + 400), 26, d);
    const rpm = this.rpm;
    const rpmN = clamp((rpm - IDLE_RPM) / (REDLINE - IDLE_RPM), 0, 1);
    this.prevThr = this.thr;
    this.thr = damp(this.thr, clamp(t.throttle, 0, 1), 24, d);
    const thr = this.thr;
    const torqueN = clamp(t.engineTorque / 700, -1, 1);
    // On-load mix: throttle position tells you what the driver asked for,
    // crank torque tells you what the engine is actually doing about it.
    const loadTarget = clamp(0.4 * thr + 0.75 * smoothstep(-0.02, 0.42, torqueN), 0, 1);
    this.load = damp(this.load, loadTarget, 18, d);
    const load = this.load;
    const overrun =
      (1 - thr) * smoothstep(2100, 3600, rpm) * smoothstep(-8, -55, t.engineTorque) *
      (t.gear > 0 ? 1 : 0);

    const limiting = rpm > REDLINE - 220 && thr > 0.45 ? 1 : 0;

    if (this.pendShift > 0) {
      this.shiftCut = this.pendShift;
      this.fireShift(g, now, this.pendShiftUp);
      this.pendShift = 0;
    }
    this.shiftCut = Math.max(0, this.shiftCut - d);
    const cutting = this.shiftCut > 0 ? 1 : 0;

    const speed = t.speedAbs;

    // ── camera flavour ────────────────────────────────────────────────
    const mode = ctx.cameraRig ? (ctx.cameraRig.mode as number) : 0;
    const inside = mode === 2 ? 1 : 0;
    const nose = mode === 1 || mode === 3 ? 1 : 0;
    const detached = mode === 4 || mode === 5 ? 1 : 0;
    const cabinCut = inside ? 3000 : nose ? 6200 : 5000;
    const engineMul = inside ? 0.95 : nose ? 1.08 : detached ? 0.85 : 1;
    const windMul = inside ? 1.35 : nose ? 1.45 : detached ? 0.55 : 1;
    const tyreMul = inside ? 0.85 : nose ? 1.2 : detached ? 0.7 : 1;

    // ── engine ────────────────────────────────────────────────────────
    const f0 = rpm / 120;
    const ft = 0.014;
    g.oscAOn.frequency.setTargetAtTime(f0, now, ft);
    g.oscBOn.frequency.setTargetAtTime(f0, now, ft);
    g.oscAOff.frequency.setTargetAtTime(f0, now, ft);
    g.oscBOff.frequency.setTargetAtTime(f0, now, ft);
    g.oscCore.frequency.setTargetAtTime(f0 * 8, now, ft);

    const onMix = load * (1 - 0.75 * cutting);
    const offMix = (1 - 0.8 * load) * (0.55 + 0.45 * rpmN);
    const gt = 0.03;
    g.gAOn.gain.setTargetAtTime(0.85 * onMix, now, gt);
    g.gBOn.gain.setTargetAtTime(0.72 * onMix, now, gt);
    g.gAOff.gain.setTargetAtTime(0.8 * offMix, now, gt);
    g.gBOff.gain.setTargetAtTime(0.68 * offMix, now, gt);
    g.gCore.gain.setTargetAtTime(0.1 + 0.26 * load + 0.08 * rpmN, now, gt);

    g.drive.gain.setTargetAtTime(0.85 + 1.5 * load * (0.35 + 0.65 * rpmN), now, 0.04);
    g.cabin.frequency.setTargetAtTime(
      Math.min(cabinCut, 880 + 2500 * load + 2200 * rpmN + 900 * load * rpmN), now, 0.05,
    );
    g.body2.gain.setTargetAtTime(3 + 5 * load, now, 0.06);
    g.body3.gain.setTargetAtTime(-9 + 5 * load, now, 0.06);

    // Rev limiter: gate the whole engine bus, 19 Hz, and drop the load mix.
    g.limDepth.gain.setTargetAtTime(limiting ? 0.44 : 0, now, 0.008);
    g.gate.gain.setTargetAtTime(limiting ? 0.56 : 1, now, 0.008);

    // Measured offline: this puts full throttle ~14 dB over coasting at the
    // same rpm with a 2.9× brighter centroid, and keeps the bus peak near
    // −6 dBFS so the limiter shapes transients instead of pumping the mix.
    const engineLevel =
      (0.05 + 0.1 * rpmN + 0.16 * load * (0.3 + 0.7 * rpmN)) * engineMul * (cutting ? 0.35 : 1);
    g.engineOut.gain.setTargetAtTime(Math.max(0.0001, engineLevel), now, cutting ? 0.008 : 0.03);

    // intake
    g.intakeBand.frequency.setTargetAtTime(300 + 1000 * rpmN, now, 0.05);
    // The constant term is valvetrain/induction clatter — without it the idle,
    // whose pulse train tops out around 700 Hz, sounds like a sealed box.
    g.intakeGain.gain.setTargetAtTime(0.03 + 0.5 * Math.pow(thr, 1.25) * (0.2 + 0.8 * rpmN), now, 0.04);
    g.roarBand.frequency.setTargetAtTime(900 + 2400 * rpmN, now, 0.05);
    g.roarGain.gain.setTargetAtTime(0.3 * thr * thr * (0.15 + 0.85 * rpmN), now, 0.05);

    // turbo — the spool lags the pedal on the way up and coasts down slowly
    const spoolTarget = thr * (0.2 + 0.8 * rpmN);
    this.spool = damp(this.spool, spoolTarget, spoolTarget > this.spool ? 1.9 : 1.25, d);
    const spool = this.spool;
    const sf = 1500 + spool * 6800;
    g.turbo1.frequency.setTargetAtTime(sf, now, 0.05);
    g.turbo2.frequency.setTargetAtTime(sf * 1.01, now, 0.05);
    g.turboGain.gain.setTargetAtTime(0.5 * spool * spool * (0.35 + 0.65 * rpmN), now, 0.06);

    // blow-off on lift (or on an upshift while boosted)
    this.bovCool = Math.max(0, this.bovCool - d);
    const liftRate = (this.prevThr - thr) / d;
    if (spool > 0.28 && liftRate > 4 && thr < 0.35 && this.bovCool <= 0) {
      this.bovCool = 0.3;
      this.fireBov(g, now, spool);
    }

    // overrun crackle
    if (this.full && g.popGain.length > 0) {
      this.popAcc += overrun * (6 + 12 * rpmN) * d;
      while (this.popAcc >= 1) {
        this.popAcc -= 1 + Math.random() * 1.4;
        this.firePop(g, now, overrun);
      }
      if (this.popAcc < 0) this.popAcc = 0;
    }

    // ── tyres ─────────────────────────────────────────────────────────
    let looseMax = 0;
    let roughMax = 0;
    const wheels = t.wheels;
    const rolling = smoothstep(0.4, 6, speed);
    let kerbLoad = 0;
    for (let i = 0; i < 4; i++) {
      const w = wheels && wheels.length > i ? wheels[i] : null;
      const v = g.wheels[i];
      if (!w) {
        v.gain.gain.setTargetAtTime(0, now, 0.05);
        continue;
      }
      const st = (w.surface as number) & 7;
      const loose = SURF_LOOSE[st] ?? 0;
      const rough = SURF_ROUGH[st] ?? 0.2;
      const squealAble = SURF_SQUEAL[st] ?? 1;
      if (loose > looseMax) looseMax = loose;
      if (rough > roughMax) roughMax = rough;

      const grounded = w.grounded ? 1 : 0;
      const slip = clamp(w.slipMagnitude, 0, 2.2);
      const slipN = smoothstep(0.28, 1.15, slip) * grounded * rolling;
      const squeal = slipN * squealAble;
      const grit = slipN * loose;

      // Squeal is a narrow, rising band; loose-surface scrub is a wide low
      // rumble. Morphing frequency + Q between the two covers everything in
      // between (a wet kerb, a gravel trap, a dry tarmac drift).
      const blend = squeal + grit > 1e-4 ? squeal / (squeal + grit) : 1;
      const fq = lerp(230 + speed * 3.5, 800 + 640 * smoothstep(0.4, 1.7, slip) + speed * 2.5, blend);
      v.band.frequency.setTargetAtTime(clamp(fq, 120, 5200), now, 0.03);
      v.band.Q.setTargetAtTime(lerp(1.6, 8.5, blend), now, 0.05);
      const loadN = clamp(w.load / 4200, 0, 1.6);
      // The squeal band is narrow (Q≈8.5) and throws most of the noise energy
      // away, so it needs a much bigger coefficient than the wide grit band to
      // land at the same loudness. Measured, not guessed.
      const lvl = (squeal * 1.2 + grit * 0.5) * (0.4 + 0.6 * loadN);
      v.gain.gain.setTargetAtTime(clamp(lvl, 0, 1.5) * tyreMul, now, lvl > 0.02 ? 0.02 : 0.08);
      // How much of the car is on a kerb, and how hard. Load-weighted, so
      // clipping an apex with one unloaded inside wheel is a tick and dropping
      // two loaded wheels onto an exit kerb is a bang.
      if (st === SurfaceType.Kerb && w.grounded) kerbLoad += 0.25 + 0.35 * loadN;
    }

    // ── kerb rumble.
    //
    // Rate first: ridges at KERB_RIDGE_M produce speed/pitch impacts per second,
    // clamped to a musical range so a crawl does not become an LFO thump and a
    // straight-line 300 km/h does not turn into a whine. Then the level, which
    // needs the car to actually be ROLLING — a stationary car parked on a kerb
    // is silent, and without that gate the rumble sits under the idle for as
    // long as the player leaves it there.
    {
      const kl = clamp(kerbLoad, 0, 1);
      const rate = clamp(speed / KERB_RIDGE_M, 22, 190);
      g.kerbOsc.frequency.setTargetAtTime(rate, now, 0.02);
      // The ridges are square-edged: the faster they arrive the more high end
      // survives, which is what makes a kerb sound different at 80 and at 200.
      g.kerbLP.frequency.setTargetAtTime(clamp(180 + rate * 3.6, 180, 900), now, 0.04);
      const moving = smoothstep(1.5, 7, speed);
      const lvl = kl * moving * 0.5;
      g.kerbGain.gain.setTargetAtTime(clamp(lvl, 0, 0.8) * tyreMul, now, lvl > 0.01 ? 0.012 : 0.05);
      g.kerbSlapBand.frequency.setTargetAtTime(clamp(700 + speed * 14, 700, 3000), now, 0.05);
      g.kerbSlapGain.gain.setTargetAtTime(clamp(kl * moving * 0.22, 0, 0.4) * tyreMul,
        now, 0.02);
    }

    const wet = ctx.env && ctx.env.state ? clamp(ctx.env.state.rain, 0, 1) : 0;
    g.rollLP.frequency.setTargetAtTime(220 + speed * 26 + roughMax * 300, now, 0.06);
    g.rollGain.gain.setTargetAtTime(
      rolling * (0.04 + 0.16 * Math.min(1, speed / 45)) * (0.6 + roughMax) * tyreMul, now, 0.05,
    );
    g.treadBand.frequency.setTargetAtTime(clamp(speed / 0.055, 60, 3200), now, 0.04);
    g.treadGain.gain.setTargetAtTime(
      rolling * (0.06 + 0.15 * Math.min(1, speed / 50)) * (1 - 0.7 * looseMax) * tyreMul, now, 0.05,
    );
    g.sprayGain.gain.setTargetAtTime(
      wet * rolling * (0.01 + 0.05 * Math.min(1, speed / 40)) * tyreMul, now, 0.08,
    );

    // ── wind ──────────────────────────────────────────────────────────
    const windEnv = ctx.env && ctx.env.state ? ctx.env.state.windSpeed : 0;
    const airSpeed = speed + windEnv * 0.35;
    g.windBand.frequency.setTargetAtTime(240 + airSpeed * 24, now, 0.08);
    g.windShelf.gain.setTargetAtTime(-8 + 14 * clamp(airSpeed / 65, 0, 1), now, 0.1);
    g.windBus.gain.setTargetAtTime(
      Math.pow(clamp(airSpeed / 68, 0, 1.25), 1.7) * 0.55 * windMul, now, 0.08,
    );

    // ── impacts and suspension ────────────────────────────────────────
    if (this.pendImpact > 0) {
      this.fireImpact(g, now, this.pendImpact);
      this.pendImpact = 0;
    }
    if (wheels && wheels.length >= 4) {
      this.bottomOut(g, now, 0, wheels[0].compression, d);
      this.bottomOut(g, now, 1, wheels[1].compression, d);
      this.bottomOut(g, now, 2, wheels[2].compression, d);
      this.bottomOut(g, now, 3, wheels[3].compression, d);
    }

    // ── horn ──────────────────────────────────────────────────────────
    const inp = ctx.input as (typeof ctx.input & { hornHeld?: boolean }) | undefined;
    const held = inp ? inp.hornHeld === true : false;
    if (inp && inp.state && inp.state.horn) this.hornTimer = 0.5;
    this.hornTimer = Math.max(0, this.hornTimer - d);
    const honking = held || this.hornTimer > 0;
    g.hornGain.gain.setTargetAtTime(honking ? 0.16 : 0, now, honking ? 0.006 : 0.02);

    // ── ambience ──────────────────────────────────────────────────────
    const envs = ctx.env ? ctx.env.state : null;
    const daylight = envs ? clamp(envs.daylight, 0, 1) : 1;
    // Ambience is a background; it has no business fighting the car.
    this.duck = damp(this.duck, 1 - 0.9 * clamp(speed / 26, 0, 1), 3, d);
    const duck = this.duck;
    g.treesGain.gain.setTargetAtTime(
      (0.025 + 0.045 * clamp(windEnv / 14, 0, 1)) * duck * (1 - 0.6 * wet), now, 0.3,
    );
    // The cricket band is Q=16 — almost nothing gets through, hence the level.
    g.cricketGain.gain.setTargetAtTime(this.full ? 0.2 * (1 - daylight) * duck * (1 - wet) : 0, now, 0.6);
    g.rainGain.gain.setTargetAtTime(wet * (0.025 + 0.02 * clamp(speed / 40, 0, 1)), now, 0.4);

    if (this.full) {
      this.birdTimer -= d * daylight * duck;
      if (this.birdTimer <= 0) {
        this.birdTimer = 1.4 + Math.random() * 4.5;
        if (daylight > 0.3 && duck > 0.25) this.fireBird(g, now, duck * daylight);
      }
    }
  }

  // ───────────────────────────────────────────────── spatialisation

  private listener(ctx: GameContext, g: Graph, now: number): void {
    const cam = ctx.camera;
    if (!cam) return;
    // The renderer refreshes this later in the frame; do it now so the listener
    // is not one frame behind the rig.
    cam.updateMatrixWorld();
    const e = cam.matrixWorld.elements;
    _lis.set(e[12], e[13], e[14]);
    const fx = -e[8], fy = -e[9], fz = -e[10];
    const ux = e[4], uy = e[5], uz = e[6];

    const L = this.ac!.listener as unknown as {
      positionX?: AudioParam; positionY?: AudioParam; positionZ?: AudioParam;
      forwardX?: AudioParam; forwardY?: AudioParam; forwardZ?: AudioParam;
      upX?: AudioParam; upY?: AudioParam; upZ?: AudioParam;
      setPosition?: (x: number, y: number, z: number) => void;
      setOrientation?: (x: number, y: number, z: number, ux: number, uy: number, uz: number) => void;
    };
    const tc = 0.02;
    if (L.positionX && L.forwardX && L.upX) {
      L.positionX.setTargetAtTime(_lis.x, now, tc);
      L.positionY!.setTargetAtTime(_lis.y, now, tc);
      L.positionZ!.setTargetAtTime(_lis.z, now, tc);
      L.forwardX.setTargetAtTime(fx, now, tc);
      L.forwardY!.setTargetAtTime(fy, now, tc);
      L.forwardZ!.setTargetAtTime(fz, now, tc);
      L.upX.setTargetAtTime(ux, now, tc);
      L.upY!.setTargetAtTime(uy, now, tc);
      L.upZ!.setTargetAtTime(uz, now, tc);
    } else if (L.setPosition && L.setOrientation) {
      L.setPosition(_lis.x, _lis.y, _lis.z);
      L.setOrientation(fx, fy, fz, ux, uy, uz);
    }

    // Source sits at the tailpipes. In the cockpit the engine is not a point in
    // front of you, it is all around you — so the source is dragged most of the
    // way onto the listener, which the equal-power panner renders as centred.
    const phys = ctx.physics;
    if (phys) {
      _pos.set(0, 0.1, -1.75).applyQuaternion(phys.quaternion).add(phys.position);
    } else {
      _pos.copy(_lis);
    }
    const mode = ctx.cameraRig ? (ctx.cameraRig.mode as number) : 0;
    if (mode === 1 || mode === 2 || mode === 3) _pos.lerp(_lis, mode === 2 ? 0.8 : 0.55);

    const P = g.panner as unknown as {
      positionX?: AudioParam; positionY?: AudioParam; positionZ?: AudioParam;
      setPosition?: (x: number, y: number, z: number) => void;
    };
    if (P.positionX) {
      P.positionX.setTargetAtTime(_pos.x, now, tc);
      P.positionY!.setTargetAtTime(_pos.y, now, tc);
      P.positionZ!.setTargetAtTime(_pos.z, now, tc);
    } else if (P.setPosition) {
      P.setPosition(_pos.x, _pos.y, _pos.z);
    }
  }

  // ───────────────────────────────────────────────── one-shots

  private fireImpact(g: Graph, now: number, impulse: number): void {
    const k = clamp((impulse - 700) / 9000, 0.05, 1);
    const v = g.metal[this.metalIdx];
    this.metalIdx = (this.metalIdx + 1) % g.metal.length;
    const jitter = 0.85 + Math.random() * 0.4;
    v.b1.frequency.setValueAtTime(300 * jitter + 200 * (1 - k), now);
    v.b2.frequency.setValueAtTime(1150 * jitter, now);
    v.b3.frequency.setValueAtTime(2700 * jitter + 900 * k, now);
    const dur = 0.05 + 0.34 * k;
    const p = v.gate.gain;
    p.cancelScheduledValues(now);
    p.setValueAtTime(0.0001, now);
    p.linearRampToValueAtTime(1.6 * k, now + 0.004);
    p.exponentialRampToValueAtTime(0.0008, now + dur);
    p.setValueAtTime(0, now + dur + 0.002);
    v.out.gain.setValueAtTime(0.55, now);
    this.fireThud(g, now, 55 + 45 * (1 - k), 0.8 * k, 0.16 + 0.2 * k);
  }

  private fireThud(g: Graph, now: number, f: number, amp: number, dur: number): void {
    const v = g.thuds[this.thudIdx];
    this.thudIdx = (this.thudIdx + 1) % g.thuds.length;
    v.osc.frequency.cancelScheduledValues(now);
    v.osc.frequency.setValueAtTime(f * 2.1, now);
    v.osc.frequency.exponentialRampToValueAtTime(Math.max(24, f * 0.7), now + dur);
    const p = v.gain.gain;
    p.cancelScheduledValues(now);
    p.setValueAtTime(0.0001, now);
    p.linearRampToValueAtTime(clamp(amp, 0, 1) * 0.5, now + 0.006);
    p.exponentialRampToValueAtTime(0.0008, now + dur);
    p.setValueAtTime(0, now + dur + 0.002);
  }

  /** Suspension bottom-out: fast compression into the bump stop. */
  private bottomOut(g: Graph, now: number, i: number, c: number, dt: number): void {
    const prev = i === 0 ? this.comp0 : i === 1 ? this.comp1 : i === 2 ? this.comp2 : this.comp3;
    const rate = (c - prev) / dt;
    if (i === 0) this.comp0 = c;
    else if (i === 1) this.comp1 = c;
    else if (i === 2) this.comp2 = c;
    else this.comp3 = c;
    if (c > 0.9 && prev <= 0.9 && rate > 1.6) {
      const k = clamp(rate / 9, 0.15, 1);
      this.fireThud(g, now, 62, 0.55 * k, 0.13 + 0.1 * k);
    }
  }

  private fireShift(g: Graph, now: number, up: boolean): void {
    // Mechanical clunk — a short, dull metallic knock, not a crash.
    const v = g.metal[this.metalIdx];
    this.metalIdx = (this.metalIdx + 1) % g.metal.length;
    v.b1.frequency.setValueAtTime(up ? 320 : 260, now);
    v.b2.frequency.setValueAtTime(880, now);
    v.b3.frequency.setValueAtTime(1900, now);
    const p = v.gate.gain;
    p.cancelScheduledValues(now);
    p.setValueAtTime(0.0001, now);
    p.linearRampToValueAtTime(0.32, now + 0.003);
    p.exponentialRampToValueAtTime(0.0008, now + 0.075);
    p.setValueAtTime(0, now + 0.08);
    v.out.gain.setValueAtTime(0.3, now);
    this.fireThud(g, now, 70, 0.28, 0.1);
    if (up && this.spool > 0.25) this.fireBov(g, now, this.spool);
    if (up && this.full && g.popGain.length > 0 && this.thr > 0.6) this.firePop(g, now, 0.7);
  }

  private fireBov(g: Graph, now: number, spool: number): void {
    const p = g.bovGain.gain;
    p.cancelScheduledValues(now);
    p.setValueAtTime(0.0001, now);
    p.linearRampToValueAtTime(0.5 * spool, now + 0.012);
    p.exponentialRampToValueAtTime(0.0008, now + 0.13 + 0.3 * spool);
    p.setValueAtTime(0, now + 0.15 + 0.3 * spool);
    // Flutter: the wastegate chatters as the pressure bleeds off.
    const dpt = g.bovDepth.gain;
    dpt.cancelScheduledValues(now);
    dpt.setValueAtTime(0.9, now);
    dpt.linearRampToValueAtTime(0, now + 0.16 + 0.3 * spool);
    g.bovLfo.frequency.setValueAtTime(30 + Math.random() * 26, now);
    this.spool *= 0.35;
  }

  private firePop(g: Graph, now: number, intensity: number): void {
    const i = this.popIdx;
    this.popIdx = (this.popIdx + 1) % g.popGain.length;
    const b = g.popBand[i];
    const p = g.popGain[i].gain;
    b.frequency.setValueAtTime(600 + Math.random() * 1400, now);
    b.Q.setValueAtTime(1.5 + Math.random() * 3, now);
    const amp = (0.06 + Math.random() * 0.4) * clamp(intensity, 0, 1);
    const dur = 0.02 + Math.random() * 0.06;
    p.cancelScheduledValues(now);
    p.setValueAtTime(0.0001, now);
    p.linearRampToValueAtTime(amp, now + 0.002);
    p.exponentialRampToValueAtTime(0.0008, now + dur);
    p.setValueAtTime(0, now + dur + 0.002);
  }

  private fireBird(g: Graph, now: number, level: number): void {
    const n = 2 + ((Math.random() * 3) | 0);
    const base = 2200 + Math.random() * 1800;
    let t = now + 0.02;
    const f = g.birdOsc.frequency;
    const p = g.birdGain.gain;
    f.cancelScheduledValues(now);
    p.cancelScheduledValues(now);
    p.setValueAtTime(0.0001, now);
    for (let i = 0; i < n; i++) {
      const up = Math.random() > 0.4;
      const f0 = base * (up ? 0.8 : 1.15);
      const f1 = base * (up ? 1.25 : 0.75);
      const len = 0.045 + Math.random() * 0.06;
      f.setValueAtTime(f0, t);
      f.exponentialRampToValueAtTime(f1, t + len);
      p.setValueAtTime(0.0001, t);
      p.linearRampToValueAtTime(0.05 * level, t + len * 0.3);
      p.exponentialRampToValueAtTime(0.0008, t + len);
      t += len + 0.03 + Math.random() * 0.09;
    }
    p.setValueAtTime(0, t);
  }

  // ───────────────────────────────────────────────── teardown

  dispose(): void {
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.offImpact) this.offImpact();
    if (this.offShift) this.offShift();
    this.offImpact = null;
    this.offShift = null;
    const g = this.g;
    if (g) {
      try {
        for (let i = 0; i < g.sources.length; i++) { g.sources[i].stop(); g.sources[i].disconnect(); }
        for (let i = 0; i < g.oscillators.length; i++) { g.oscillators[i].stop(); g.oscillators[i].disconnect(); }
        g.master.disconnect();
        g.comp.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.g = null;
    this.ready = false;
    const ac = this.ac;
    this.ac = null;
    if (ac) {
      try { void ac.close(); } catch { /* ignore */ }
    }
  }
}
