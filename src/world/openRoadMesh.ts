/**
 * openRoadMesh.ts — the tarmac strip for a sprint road.
 *
 * Builds the road surface from an `OpenRoadPath` (openRoadPath.ts) as plain typed
 * arrays: positions, normals, texture coordinates and triangle indices. It has no
 * dependency on Three.js, so it can be tested in Node. The game wraps these arrays
 * in a BufferGeometry when it builds the scene.
 *
 * Layout: two vertices per station, left edge then right edge, so triangles run
 * along the road. The strip starts at distance 0 and ends exactly at the finish.
 * Texture V runs along the road in metres, so a tiled texture keeps its scale.
 *
 * Not yet here: kerbs, run-off, shoulder, and the start/finish markings.
 */

import type { OpenRoadPath, PathSample } from './openRoadPath';

export interface StripMesh {
  positions: Float32Array; // x,y,z per vertex
  normals: Float32Array;   // x,y,z per vertex (all straight up)
  uvs: Float32Array;       // u,v per vertex
  indices: Uint32Array;    // 3 per triangle
  vertexCount: number;
  triangleCount: number;
}

/**
 * @param path     the sprint road
 * @param stepM    spacing between stations along the road, metres
 * @param lift     height above the centreline, metres (keeps tarmac off the ground)
 */
export function buildOpenRoadStrip(path: OpenRoadPath, stepM = 2, lift = 0.05): StripMesh {
  const L = path.length;
  const stations = Math.max(1, Math.ceil(L / stepM));
  const vertexCount = (stations + 1) * 2;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const indices = new Uint32Array(stations * 6);

  const out: PathSample = {
    px: 0, py: 0, pz: 0, tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0,
    curvature: 0, banking: 0, halfWidth: 0, distance: 0,
  };

  for (let k = 0; k <= stations; k++) {
    const s = Math.min(L, (k / stations) * L);
    path.sample(s, out);
    const hw = out.halfWidth;
    const cx = out.px, cy = out.py + lift, cz = out.pz;
    for (let side = 0; side < 2; side++) {
      const sgn = side === 0 ? -1 : 1;             // left edge, then right edge
      const v = k * 2 + side;
      positions[v * 3]     = cx + out.rx * hw * sgn;
      positions[v * 3 + 1] = cy;
      positions[v * 3 + 2] = cz + out.rz * hw * sgn;
      normals[v * 3] = 0; normals[v * 3 + 1] = 1; normals[v * 3 + 2] = 0;
      uvs[v * 2]     = side === 0 ? 0 : 1;
      uvs[v * 2 + 1] = s;                          // metres along the road
    }
  }

  let t = 0;
  for (let k = 0; k < stations; k++) {
    const a = k * 2, b = k * 2 + 1, c = (k + 1) * 2, d = (k + 1) * 2 + 1;
    indices[t++] = a; indices[t++] = c; indices[t++] = b;
    indices[t++] = b; indices[t++] = c; indices[t++] = d;
  }

  return {
    positions, normals, uvs, indices,
    vertexCount, triangleCount: stations * 2,
  };
}
