#!/usr/bin/env node
/**
 * Runner for the offline props-LOD audit.
 *
 *   npx vite build --config tools/lodharness/vite.harness.config.mjs
 *   node tools/lodharness/run.mjs ultra,high,medium,low
 *
 * No dev server, no GL, no browser.
 */
globalThis.ImageData = class ImageData {
  constructor(w, h) {
    if (typeof w === 'object') { this.data = w; this.width = h; this.height = arguments[2] ?? 1; }
    else { this.width = w; this.height = h; this.data = new Uint8ClampedArray(w * h * 4); }
  }
};
const grad = { addColorStop() {} };
const ctx2d = new Proxy({}, {
  get(_t, k) {
    if (k === 'canvas') return { width: 1, height: 1 };
    if (k === 'measureText') return () => ({ width: 8, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
    if (k === 'createLinearGradient' || k === 'createRadialGradient' || k === 'createConicGradient') return () => grad;
    if (k === 'createPattern') return () => null;
    if (k === 'getImageData') return (_x, _y, w, h) => new globalThis.ImageData(w | 0 || 1, h | 0 || 1);
    if (k === Symbol.toPrimitive) return undefined;
    return () => undefined;
  },
  set() { return true; },
});
globalThis.document = {
  createElement: () => ({ width: 1, height: 1, getContext: () => ctx2d, style: {} }),
};

await import('./dist/entry.js');
