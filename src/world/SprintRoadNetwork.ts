/**
 * SprintRoadNetwork.ts — a point-to-point road that satisfies IRoadNetwork.
 *
 * The game's RoadNetwork is a closed loop. This class is the sprint equivalent:
 * same interface (sampleAt, projectPoint, isOnRoad, checkpoints, update, dispose),
 * built from the pieces written in steps 2a–2c-ii:
 *   sprint.ts          the layout
 *   sprintDesign.ts    the ground-following height profile
 *   openRoadPath.ts    the centreline, sampled by distance
 *   openRoadMesh.ts    the tarmac strip
 *
 * It is NOT connected to the game yet (see main.ts). Connecting it also needs the
 * terrain, scenery, traffic and race code to accept an open road (steps 2c-iii
 * rest and 3).
 */

import * as THREE from 'three';
import type { GameContext, IRoadNetwork, RoadSample } from '../core/types';
import { createRoadMaterials, type RoadMaterials } from './roadMaterial';
import type { SprintElement } from './sprint';
import { designSprint } from './sprintDesign';
import { OpenRoadPath, type PathSample } from './openRoadPath';
import { buildOpenRoadStrip } from './openRoadMesh';

export class SprintRoadNetwork implements IRoadNetwork {
  readonly object: THREE.Object3D;
  readonly length: number;
  /** Sprint has no race checkpoints yet (step 3 adds them). */
  readonly checkpoints: number[] = [];

  private readonly path: OpenRoadPath;
  private readonly startLine: THREE.Mesh;
  private readonly mats: RoadMaterials;
  private readonly geometry: THREE.BufferGeometry;
  private readonly scratch: PathSample = {
    px: 0, py: 0, pz: 0, tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0,
    curvature: 0, banking: 0, halfWidth: 0, distance: 0,
  };

  constructor(ctx: GameContext, elements: readonly SprintElement[], sampleHeight: (x: number, z: number) => number) {
    const design = designSprint(elements, sampleHeight);
    this.path = new OpenRoadPath(design);
    this.length = this.path.length;

    const strip = buildOpenRoadStrip(this.path, 2, 0.05);
    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(strip.positions, 3));
    this.geometry.setAttribute('normal', new THREE.BufferAttribute(strip.normals, 3));
    this.geometry.setAttribute('uv', new THREE.BufferAttribute(strip.uvs, 2));
    this.geometry.setIndex(new THREE.BufferAttribute(strip.indices, 1));
    this.geometry.computeBoundingSphere();

    this.mats = createRoadMaterials(ctx, this.length);
    this.mats.setCircuit(false);
    const mesh = new THREE.Mesh(this.geometry, this.mats.road);
    mesh.name = 'sprint-road';
    const group = new THREE.Group();
    group.name = 'sprint-road-network';
    group.add(mesh);

    // Start line: a bright band across the road at distance 0, so the grid is easy to see.
    this.path.sample(0, this.scratch);
    const bandGeo = new THREE.BoxGeometry(this.scratch.halfWidth * 2, 0.25, 1.2);
    const bandMat = new THREE.MeshBasicMaterial({ color: 0x33ff66 });
    const band = new THREE.Mesh(bandGeo, bandMat);
    band.name = 'sprint-start-line';
    band.position.set(this.scratch.px, this.scratch.py + 0.15, this.scratch.pz);
    // Face the band across the road: its long axis runs along the right vector.
    band.quaternion.setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(
        new THREE.Vector3(this.scratch.rx, 0, this.scratch.rz),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(this.scratch.tx, 0, this.scratch.tz),
      ),
    );
    group.add(band);
    this.startLine = band;
    this.object = group;
  }

  /** Road at arc-length `s`, clamped to [0, length]. Writes into `out`, no allocation of its own. */
  sampleAt(s: number, out: RoadSample): RoadSample {
    this.path.sample(s, this.scratch);
    out.position.set(this.scratch.px, this.scratch.py, this.scratch.pz);
    out.tangent.set(this.scratch.tx, this.scratch.ty, this.scratch.tz);
    out.right.set(this.scratch.rx, this.scratch.ry, this.scratch.rz);
    out.halfWidth = this.scratch.halfWidth;
    out.banking = this.scratch.banking;
    out.curvature = this.scratch.curvature;
    out.distance = this.scratch.distance;
    return out;
  }

  projectPoint(x: number, z: number): { s: number; lateral: number } {
    return this.path.project(x, z);
  }

  isOnRoad(x: number, z: number): boolean {
    const p = this.path.project(x, z);
    this.path.sample(p.s, this.scratch);
    return Math.abs(p.lateral) <= this.scratch.halfWidth;
  }

  update(dt: number, camera: THREE.Camera): void {
    void dt; void camera;
    // Wetness and daylight are driven by the environment the same way the loop does;
    // wiring that in belongs with step 2c-iii's connection to the game.
  }

  dispose(): void {
    this.startLine.geometry.dispose();
    (this.startLine.material as THREE.Material).dispose();
    this.geometry.dispose();
    this.mats.road.dispose();
    this.mats.kerb.dispose();
    this.mats.verge.dispose();
  }
}
