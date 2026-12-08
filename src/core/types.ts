/**
 * SHARED CONTRACT — do not change signatures without coordinating.
 * Every subsystem codes against these interfaces only. This is the single
 * seam that lets terrain / vehicle / render / audio / UI be developed
 * independently without touching each other's files.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  HANDEDNESS — corrected. Read this before touching any lateral direction.
 * ───────────────────────────────────────────────────────────────────────────
 * three.js is RIGHT-HANDED with Y up. An earlier version of this file claimed
 * "forward is +Z, right is +X". Those two statements cannot both be true:
 *
 *     right = normalize(cross(forward, up))
 *     cross((0,0,1), (0,1,0)) = (-1, 0, 0)
 *
 * With forward = +Z, the visual right is −X. (Sanity check: a three.js camera
 * looks down its local −Z and its right is +X; reverse the look direction and
 * right necessarily reverses too.)
 *
 * THE RULE, and the only source of truth:
 *
 *     forward  = +Z (local)
 *     up       = +Y
 *     right    = cross(forward, up)     // = −X for forward +Z
 *
 * Anything inherently handed — signage and text, the driver's seat, which side
 * traffic passes on, which side of the road a guardrail protects, a positive
 * steering input — must be derived from that expression, never from a bare +X.
 *
 * `RoadSample.right` is the visual right as defined above. A POSITIVE
 * `InputState.steer` must yaw the car toward that same visual right.
 * Verify empirically, do not re-derive from memory: tools/probe7.mjs projects
 * the car's basis into screen space and tools/probe8.mjs drives real key events
 * and screenshots the result.
 */
import * as THREE from 'three';

// ─────────────────────────────────────────────────────────── surfaces

export const enum SurfaceType {
  Asphalt = 0,
  Dirt = 1,
  Grass = 2,
  Gravel = 3,
  Sand = 4,
  Water = 5,
  Kerb = 6,
}

/** Physical properties of the ground at a point. Reused, never allocated per-frame. */
export interface SurfaceSample {
  /** World-space ground height (Y). */
  height: number;
  /** Unit ground normal. */
  normal: THREE.Vector3;
  surface: SurfaceType;
  /** Longitudinal/lateral friction coefficient multiplier, ~0.35 (grass) → 1.0 (asphalt). */
  grip: number;
  /** Rolling resistance multiplier, 1.0 on tarmac, up to ~4 in sand. */
  drag: number;
  /** High-frequency bump amplitude in metres, for suspension noise. */
  roughness: number;
  /** 0..1 wetness — set by the weather system. */
  wetness: number;
}

export function createSurfaceSample(): SurfaceSample {
  return {
    height: 0,
    normal: new THREE.Vector3(0, 1, 0),
    surface: SurfaceType.Asphalt,
    grip: 1,
    drag: 1,
    roughness: 0,
    wetness: 0,
  };
}

// ─────────────────────────────────────────────────────────── input

export interface InputState {
  /**
   * −1..1. POSITIVE = the driver's right, i.e. the direction of
   * `cross(forward, up)`. See the HANDEDNESS block at the top of this file.
   * Already smoothed & speed-sensitive.
   */
  steer: number;
  /** 0..1 */
  throttle: number;
  /** 0..1 */
  brake: number;
  /** 0..1 */
  handbrake: number;
  gearUp: boolean;
  gearDown: boolean;
  clutch: number;
  /** momentary, cleared each frame after read */
  resetCar: boolean;
  changeCamera: boolean;
  toggleUI: boolean;
  lookBack: boolean;
  horn: boolean;
  /** raw axes for UI/debug */
  usingGamepad: boolean;
}

export interface IInput {
  readonly state: InputState;
  update(dt: number): void;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────── world

export interface ITerrain {
  readonly object: THREE.Object3D;
  /** Cheap height-only query (used by scatter, AI, camera). */
  sampleHeight(x: number, z: number): number;
  /** Full query, writes into `out` and returns it. Must be allocation-free. */
  sampleSurface(x: number, z: number, out: SurfaceSample): SurfaceSample;
  /** Approximate world extent, metres (half-size of the square playfield). */
  readonly extent: number;
  update(dt: number, camera: THREE.Camera): void;
  dispose(): void;
}

/** A point sampled along the racing line. */
export interface RoadSample {
  position: THREE.Vector3;
  /** Unit tangent (direction of travel). */
  tangent: THREE.Vector3;
  /**
   * Unit right vector in the road plane, as seen by a driver facing along
   * `tangent`: `cross(tangent, up)`. See the HANDEDNESS block at the top of
   * this file — this is NOT +X.
   */
  right: THREE.Vector3;
  /** Half-width of drivable tarmac, metres. */
  halfWidth: number;
  /** Signed banking radians. */
  banking: number;
  /** 1/radius, signed. Positive = turning right. */
  curvature: number;
  /** Distance along the spline, metres. */
  distance: number;
}

export interface IRoadNetwork {
  readonly object: THREE.Object3D;
  /** Total centreline length, metres. */
  readonly length: number;
  /** Sample at arc-length `s` (metres, wraps). Allocation-free into `out`. */
  sampleAt(s: number, out: RoadSample): RoadSample;
  /** Nearest arc-length to a world point — used for progress + off-track detection. */
  projectPoint(x: number, z: number): { s: number; lateral: number };
  /** True if the point is on tarmac. */
  isOnRoad(x: number, z: number): boolean;
  /** Checkpoint arc-lengths for the race system. */
  readonly checkpoints: number[];
  update(dt: number, camera: THREE.Camera): void;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────── vehicle

export interface WheelState {
  /** World position of the contact patch / wheel centre. */
  position: THREE.Vector3;
  /** Suspension compression 0..1. */
  compression: number;
  /** Wheel angular velocity, rad/s. */
  spin: number;
  /** Steer angle, radians. */
  steerAngle: number;
  /** Longitudinal slip ratio. */
  slipRatio: number;
  /** Lateral slip angle, radians. */
  slipAngle: number;
  /** Normal load, newtons. */
  load: number;
  /** Combined normalised slip 0..~2, drives smoke/screech intensity. */
  slipMagnitude: number;
  grounded: boolean;
  surface: SurfaceType;
  /** Longitudinal + lateral force actually applied, newtons. */
  fx: number;
  fy: number;
}

export interface VehicleTelemetry {
  /** m/s along the car's forward axis. */
  speed: number;
  /** Absolute planar speed, m/s. */
  speedAbs: number;
  rpm: number;
  gear: number;
  /** −1 reverse, 0 neutral. */
  gearCount: number;
  throttle: number;
  brake: number;
  handbrake: number;
  steerAngle: number;
  /** Engine torque at the crank, Nm. */
  engineTorque: number;
  /** g-force, x = lateral, z = longitudinal. */
  gLat: number;
  gLon: number;
  /** Radians of yaw slip — drift angle. */
  driftAngle: number;
  airborne: boolean;
  wheels: WheelState[];
  /** true right after a hard impact, for camera shake + audio. */
  impactImpulse: number;
  odometer: number;
}

export interface IVehiclePhysics {
  readonly position: THREE.Vector3;
  readonly quaternion: THREE.Quaternion;
  readonly velocity: THREE.Vector3;
  readonly telemetry: VehicleTelemetry;
  /** Fixed-step integration; the engine calls this at a constant 120 Hz. */
  step(dt: number, input: InputState): void;
  /** Place the car on the road facing along the spline. */
  reset(position: THREE.Vector3, headingY: number): void;
  dispose(): void;
}

export interface IVehicleModel {
  readonly object: THREE.Object3D;
  /** Attachment point for the chase camera (roof centre, local space). */
  readonly cameraAnchor: THREE.Object3D;
  /** Cockpit camera anchor (driver eye point, local space). */
  readonly cockpitAnchor: THREE.Object3D;
  /** Drive visual state from physics: wheel spin, steering, suspension travel, brake glow, body roll. */
  sync(t: VehicleTelemetry, dt: number): void;
  setPaint(color: THREE.ColorRepresentation, metallic: number, clearcoat: number): void;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────── environment

export interface EnvironmentState {
  /** 0..24 hours. */
  timeOfDay: number;
  /** 0..1 */
  cloudCover: number;
  /** 0..1 — drives puddles, spray, grip loss. */
  rain: number;
  /** 0..1 */
  fogDensity: number;
  /** metres/second */
  windSpeed: number;
  /** radians */
  windDirection: number;
  /** Direction *towards* the sun. */
  sunDirection: THREE.Vector3;
  sunColor: THREE.Color;
  sunIntensity: number;
  /** Ambient/sky term used by materials needing manual GI. */
  skyColor: THREE.Color;
  groundColor: THREE.Color;
  /** 0 = night, 1 = full day. Cheap switch for headlights/emissives. */
  daylight: number;
  /** Exposure the renderer should use. */
  exposure: number;
}

export interface IEnvironment {
  readonly object: THREE.Object3D;
  readonly state: EnvironmentState;
  /** Generated environment map for IBL. */
  readonly envMap: THREE.Texture | null;
  setTimeOfDay(hours: number): void;
  setWeather(cloudCover: number, rain: number): void;
  update(dt: number, camera: THREE.Camera): void;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────── camera / fx / audio / ui

export const enum CameraMode {
  Chase = 0,
  Hood = 1,
  Cockpit = 2,
  Bumper = 3,
  Cinematic = 4,
  Orbit = 5,
}

export interface ICameraRig {
  readonly camera: THREE.PerspectiveCamera;
  mode: CameraMode;
  cycleMode(): void;
  /** Called once per rendered frame, after physics interpolation. */
  update(dt: number, ctx: GameContext): void;
  /** Additive shake, e.g. from impacts. */
  addShake(amount: number): void;
  /** Field-of-view multiplier applied on top of speed-based FOV. */
  setLookBack(active: boolean): void;
  dispose(): void;
}

export interface IVehicleFX {
  readonly object: THREE.Object3D;
  update(dt: number, ctx: GameContext): void;
  dispose(): void;
}

export interface IAudio {
  /** Must be called from a user-gesture handler. */
  resume(): Promise<void>;
  readonly ready: boolean;
  update(dt: number, ctx: GameContext): void;
  setMasterVolume(v: number): void;
  dispose(): void;
}

export interface IHUD {
  readonly element: HTMLElement;
  update(dt: number, ctx: GameContext): void;
  setVisible(v: boolean): void;
  dispose(): void;
}

export interface RacerProgress {
  name: string;
  /** Total distance travelled along the spline including laps. */
  progress: number;
  lap: number;
  position: number;
  isPlayer: boolean;
  worldPosition: THREE.Vector3;
}

export interface RaceState {
  phase: 'countdown' | 'racing' | 'finished' | 'freeroam';
  countdown: number;
  lap: number;
  totalLaps: number;
  lapTime: number;
  bestLapTime: number;
  lastLapTime: number;
  totalTime: number;
  position: number;
  racerCount: number;
  /** 0..1 progress through the current lap. */
  lapProgress: number;
  /** Populated for the minimap + position board. */
  standings: RacerProgress[];
  /** Transient notifications for the HUD to render. */
  events: { text: string; sub?: string; kind: 'good' | 'bad' | 'info'; at: number }[];
}

export interface IRace {
  readonly state: RaceState;
  update(dt: number, ctx: GameContext): void;
  restart(): void;
  dispose(): void;
}

/**
 * An oriented footprint for one car, in the horizontal plane. Published by
 * Traffic so the physics can resolve car-to-car contact without knowing anything
 * about how rivals are driven or drawn.
 *
 * This mirrors the barrier-segment contract Props publishes for guardrails: the
 * owner of the objects publishes cheap collision proxies, and the physics owns
 * the response. Boxes are in world space and refreshed every frame.
 */
export interface CarBody {
  /** World centre of the footprint. */
  x: number;
  z: number;
  /** Heading in radians, matching `Math.atan2(forward.x, forward.z)`. */
  headingY: number;
  /** Half-extent along the car's forward axis, metres. */
  halfLength: number;
  /** Half-extent along the car's right axis, metres. */
  halfWidth: number;
  /** Planar velocity, m/s — the physics needs it to resolve an impact properly. */
  vx: number;
  vz: number;
  /** Kilograms, for the impulse split. */
  mass: number;
  /** Index into `racers`, or -1 for the player. */
  racerIndex: number;
}

export interface ITraffic {
  readonly object: THREE.Object3D;
  readonly racers: RacerProgress[];
  /**
   * Live collision footprints for every AI car, refreshed each frame and
   * allocation-free (the array and its entries are reused). Optional so a
   * Traffic implementation without it still satisfies the interface; consumers
   * must degrade safely when it is absent.
   */
  readonly bodies?: readonly CarBody[];
  update(dt: number, ctx: GameContext): void;
  dispose(): void;
}

export interface IPostFX {
  /** Renders scene → screen. Replaces renderer.render(). */
  render(dt: number): void;
  setSize(w: number, h: number): void;
  /** Called each frame with telemetry so it can drive motion blur / DOF / vignette. */
  update(dt: number, ctx: GameContext): void;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────── quality

export interface QualitySettings {
  /** Device pixel ratio cap. */
  maxPixelRatio: number;
  shadowMapSize: number;
  shadowCascades: number;
  /** Metres. */
  shadowDistance: number;
  ssao: boolean;
  bloom: boolean;
  motionBlur: boolean;
  depthOfField: boolean;
  /** Instanced grass blade count budget. */
  grassDensity: number;
  treeDensity: number;
  /** Terrain LOD aggressiveness, 1 = full detail. */
  terrainDetail: number;
  anisotropy: number;
  tier: 'low' | 'medium' | 'high' | 'ultra';
}

// ─────────────────────────────────────────────────────────── context

export type EventName =
  | 'impact'
  | 'surfaceChange'
  | 'lap'
  | 'checkpoint'
  | 'gearShift'
  | 'countdown'
  | 'finish'
  | 'photoMode';

export interface EventBus {
  on(name: EventName, fn: (payload?: any) => void): () => void;
  emit(name: EventName, payload?: any): void;
}

/** Everything a subsystem may reach. Populated progressively during boot. */
export interface GameContext {
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  /** Seconds since start. */
  time: number;
  /** Render delta, seconds (clamped). */
  dt: number;
  frame: number;
  quality: QualitySettings;
  events: EventBus;
  input: IInput;
  env: IEnvironment;
  terrain: ITerrain;
  road: IRoadNetwork;
  physics: IVehiclePhysics;
  vehicleModel: IVehicleModel;
  cameraRig: ICameraRig;
  race: IRace;
  traffic: ITraffic;
  audio: IAudio;
  /** Rendering resolution in device pixels. */
  width: number;
  height: number;
  paused: boolean;
}

// ─────────────────────────────────────────────────────────── math helpers

export const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
/** Frame-rate independent exponential smoothing. `rate` ≈ 1/seconds. */
export const damp = (a: number, b: number, rate: number, dt: number) =>
  b + (a - b) * Math.exp(-rate * dt);
export const TAU = Math.PI * 2;
