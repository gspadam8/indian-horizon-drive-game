/**
 * Offline stand-in for src/core/Textures.ts.
 *
 * The real library rasterises everything through a 2D canvas, which does not
 * exist in node. Nothing it produces affects a single vertex position, a single
 * bounding sphere or a single LOD cutoff, so the harness aliases the module to
 * this file: the pure noise maths is re-exported unchanged, and only the
 * canvas-backed entry points are replaced with inert equivalents.
 */
import * as THREE from 'three';

// `.ts` on purpose: the harness alias matches extensionless `core/Textures`
// only, so this one specifier reaches the real module.
export { fbm, worley, worleyEdge, valueNoise } from '../../src/core/Textures.ts';
export type { SurfaceName, MaterialMaps } from '../../src/core/Textures.ts';

const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
white.needsUpdate = true;

function nopCtx(): any {
  const grad = { addColorStop() {} };
  const handler: ProxyHandler<any> = {
    get(_t, k) {
      if (k === 'canvas') return { width: 1, height: 1 };
      if (k === 'measureText') return () => ({ width: 8, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => grad;
      if (k === 'getImageData') return (_x: number, _y: number, w: number, h: number) => new (globalThis as any).ImageData(w, h);
      if (typeof k === 'string' && /^(fillStyle|strokeStyle|font|textAlign|textBaseline|lineWidth|globalAlpha|globalCompositeOperation|lineCap|lineJoin|filter|shadowBlur|shadowColor|miterLimit)$/.test(k)) return '';
      return () => undefined;
    },
    set() { return true; },
  };
  return new Proxy({}, handler);
}

export function makeCanvas(size: number) {
  return { c: { width: size, height: size } as unknown as HTMLCanvasElement, ctx: nopCtx() };
}

export function generate(
  size: number,
  _fn: (u: number, v: number, out: Uint8ClampedArray, i: number) => void,
): any {
  return new (globalThis as any).ImageData(size, size);
}

export function toTexture(_img: any, _opts: any = {}): THREE.Texture {
  return white;
}

export function heightToNormal(_h: Float32Array, size: number, _s = 2, _o: any = {}): any {
  return new (globalThis as any).ImageData(size, size);
}

class StubLibrary {
  anisotropy = 8;
  quality: 'low' | 'medium' | 'high' | 'ultra' = 'ultra';
  private maps = {
    map: white, normalMap: white, ormMap: white, heightMap: white, tileMetres: 2,
  };
  surface() { return this.maps; }
  mask() { return white; }
  atlas() { return { texture: white, cells: 4 }; }
  blueNoise() { return white; }
  dispose() {}
}

export const textures: any = new StubLibrary();
export function initTextures(a: number, q: any) { textures.anisotropy = a; textures.quality = q; return textures; }
export const TextureLibrary = StubLibrary as any;
