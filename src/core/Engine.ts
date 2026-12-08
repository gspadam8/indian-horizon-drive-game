import * as THREE from 'three';
import type { EventBus, EventName, GameContext, QualitySettings } from './types';
import { clamp } from './types';

export function createEventBus(): EventBus {
  const map = new Map<EventName, Set<(p?: any) => void>>();
  return {
    on(name, fn) {
      let s = map.get(name);
      if (!s) map.set(name, (s = new Set()));
      s.add(fn);
      return () => s!.delete(fn);
    },
    emit(name, payload) {
      const s = map.get(name);
      if (!s) return;
      for (const fn of s) fn(payload);
    },
  };
}

export function detectQuality(): QualitySettings {
  const dpr = window.devicePixelRatio || 1;
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const cores = (navigator as any).hardwareConcurrency ?? 4;
  const mem = (navigator as any).deviceMemory ?? 8;

  // Probe the GL implementation for a coarse tier.
  let tier: QualitySettings['tier'] = 'high';
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') as WebGL2RenderingContext | null;
    if (!gl) tier = 'low';
    else {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const r = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
      const isSoftware = /swiftshader|basic render|software/i.test(r);
      const isApple = /apple/i.test(r);
      if (isSoftware) tier = 'low';
      else if (mobile) tier = 'medium';
      else if (isApple || cores >= 8) tier = 'ultra';
    }
  } catch {
    tier = 'medium';
  }
  if (cores <= 4 || mem <= 4) tier = tier === 'ultra' ? 'high' : 'medium';

  const presets: Record<QualitySettings['tier'], QualitySettings> = {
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
  const q = presets[tier];
  q.maxPixelRatio = Math.min(q.maxPixelRatio, dpr);
  return q;
}

/**
 * Fixed-step physics accumulator + variable-rate render loop.
 * Physics runs at PHYSICS_HZ so tyre forces stay stable regardless of frame rate;
 * the visual transform is interpolated between the last two physics states.
 */
export const PHYSICS_HZ = 120;
const PHYSICS_DT = 1 / PHYSICS_HZ;
const MAX_SUBSTEPS = 8;

export class Loop {
  private raf = 0;
  private last = 0;
  private acc = 0;
  private running = false;
  /** Interpolation alpha between previous and current physics state. */
  alpha = 0;

  constructor(
    private readonly fixed: (dt: number) => void,
    private readonly frame: (dt: number, alpha: number) => void,
  ) {}

  start() {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick);
      const raw = (now - this.last) / 1000;
      this.last = now;
      const dt = clamp(raw, 0, 0.1);
      this.acc += dt;
      let steps = 0;
      while (this.acc >= PHYSICS_DT && steps < MAX_SUBSTEPS) {
        this.fixed(PHYSICS_DT);
        this.acc -= PHYSICS_DT;
        steps++;
      }
      if (steps === MAX_SUBSTEPS) this.acc = 0; // don't accumulate debt on a hitch
      this.alpha = this.acc / PHYSICS_DT;
      this.frame(dt, this.alpha);
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }
}

/** Tracks a rolling average frame time and downgrades quality if we can't hold 60. */
export class PerfGovernor {
  private samples: number[] = [];
  private cooldown = 3;
  fps = 60;
  scale = 1;

  constructor(private readonly minScale = 0.62) {}

  update(dt: number): boolean {
    this.samples.push(dt);
    if (this.samples.length > 90) this.samples.shift();
    if (this.cooldown > 0) {
      this.cooldown -= dt;
      return false;
    }
    if (this.samples.length < 60) return false;
    const avg = this.samples.reduce((a, b) => a + b, 0) / this.samples.length;
    this.fps = 1 / avg;
    let changed = false;
    if (this.fps < 48 && this.scale > this.minScale) {
      this.scale = Math.max(this.minScale, this.scale - 0.1);
      changed = true;
    } else if (this.fps > 88 && this.scale < 1) {
      this.scale = Math.min(1, this.scale + 0.05);
      changed = true;
    }
    if (changed) {
      this.cooldown = 2.5;
      this.samples.length = 0;
    }
    return changed;
  }
}

export function boot(status: (msg: string, pct: number) => void) {
  return status;
}

export type { GameContext };
export { THREE };
