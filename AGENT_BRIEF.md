# Horizon Drive — current engineering brief

This document describes the current engineering rules and architecture. Historical
decisions, measurements, review scores, and resolved defects live in the explicitly
historical documents linked from `HANDOFF.md`.

Horizon Drive is a browser-based arcade-sim circuit racer built with Three.js. The
current circuit catalogue is defined by `CIRCUITS` in `src/world/circuits.ts`; do
not duplicate its count, lengths, lap counts, or conditions in code or tooling.

## Hard rules

1. Respect task ownership. If work is deliberately split between contributors,
   edit only the files assigned to you. Cross-subsystem features must explicitly
   assign their integration files instead of working around the ownership boundary.
2. Treat `src/core/types.ts` as the shared contract and `src/main.ts` as the
   composition root. Changes to either require integration-level review.
3. Runtime content is procedural. Do not add runtime binary art/audio assets,
   network fetches, or CDN dependencies. Documentation evidence under
   `docs/evidence/` is not runtime content.
4. Reuse the `textures` singleton in `src/core/Textures.ts` for shared procedural
   maps. A subsystem-local `CanvasTexture` is acceptable only when the texture is
   genuinely local and follows an established lifecycle pattern.
5. TypeScript runs in strict mode. `npm run typecheck` must pass before handoff;
   `npm run build` is the release-level check.
6. Keep render and simulation hot paths allocation-free. Preallocate scratch
   vectors, quaternions, matrices, and arrays used by `update()`, `step()`, or
   `sync()`.
7. Respect the quality tiers in `ctx.quality`, dispose owned GPU/DOM/audio
   resources, and instance repeated geometry.
8. Do not add dependencies casually. `package.json` is the authoritative list of
   runtime and development dependencies.

The performance target remains 60 fps at 1920×1080 on an Apple M-series GPU. It
is a target, not a statement of the current measured frame rate. Performance
claims must name the commit, hardware, resolution, drawing-buffer size, governor
state, warm-up, and measurement tool.

## Current source layout

```text
src/main.ts                    composition root, boot sequence, interpolation, loop
src/core/types.ts              shared interfaces, enums, handedness, math helpers
src/core/Engine.ts             fixed-step loop, event bus, quality/perf governor
src/core/Textures.ts           shared procedural texture library
src/core/Input.ts              keyboard and gamepad input

src/render/Renderer.ts         renderer, tone mapping, colour management
src/render/Environment.ts      sun, weather, IBL, exposure, material patching
src/render/Sky.ts              sky, clouds, stars, aerial perspective
src/render/CascadedShadows.ts  cascaded shadow maps and filtering
src/render/PostFX.ts           post-processing chain

src/world/circuits.ts          circuit catalogue, authored elements, venue profiles
src/world/Terrain.ts           heightfield, LOD, grading, harbour and overburden
src/world/terrainMaterial.ts   terrain splat/material shader
src/world/RoadNetwork.ts       circuit spline, sampling, ribbons, corridor contract
src/world/roadMaterial.ts      road, kerb, verge and venue surface shaders
src/world/Scatter.ts           instanced vegetation, grass, rocks and wind
src/world/Props.ts             buildings, barriers, signs, venues and colliders

src/vehicle/VehiclePhysics.ts  tyres, suspension, drivetrain, assists and collisions
src/vehicle/VehicleModel.ts    procedural hero/rival car builder
src/vehicle/VehicleFX.ts       smoke, spray, skid marks, sparks and vehicle lights
src/vehicle/CameraRig.ts       chase, cockpit, detail and orbit cameras

src/gameplay/Race.ts           race phases, checkpoints, laps and standings
src/gameplay/Traffic.ts        seven rivals and their collision proxies
src/audio/Audio.ts             synthesised WebAudio

src/ui/MainScreen.ts           circuit selection and procedural menu hero
src/ui/mainScreenStyles.ts     main-screen styles
src/ui/HUD.ts                  HUD, settings, assists and touch controls
src/ui/hudStyles.ts            HUD styles
```

`GameContext` is handed to subsystems and carries the scene, renderer, active
camera, time, quality settings, event bus, and subsystem references. Read from it
freely; mutate only state owned by the current subsystem or a documented seam.

## Frame order

Physics runs at 120 Hz:

```text
input.update -> physics.step
```

On an unpaused rendered frame, `src/main.ts` runs:

```text
environment -> terrain -> road -> scatter -> props -> vehicle model
-> traffic -> race -> vehicle FX -> camera -> audio
-> HUD -> post update -> post render
```

HUD and post-processing continue to update/render while gameplay is paused. Read
`src/main.ts` before changing lifecycle assumptions; it is the source of truth.

## Coordinate and handedness conventions

- Three.js is right-handed, with `+Y` up. Units are metres, seconds, and radians.
- The car's local forward is `+Z`; its local visual right is **`-X`**.
- Derive right as `normalize(cross(forward, up))`.
- Heading zero faces `+Z`.
- `Math.atan2(tangent.x, tangent.z)` aligns a car with a road tangent.
- `RoadSample.right` and positive `projectPoint().lateral` mean the driver's
  visual right.
- Positive `InputState.steer` must yaw toward that same visual right.
- Speeds remain m/s in simulation and convert to km/h only at presentation
  boundaries.

Do not replace these rules with a memorised world-axis sign. Banking, props,
traffic offsets, steering, camera basis, and text orientation must derive from
the shared handedness convention.

## Verification

Run:

```bash
npm run typecheck
npm run build
```

The main capture harness is `tools/capture.mjs`. It produces the standard ten
review frames on ordinary venues and three additional venue-specific frames on
the Monte Carlo street circuit. Use its report validity gate; a generated PNG is
not automatically a valid gameplay frame.

When several contributors share one development server, only the integrator runs
the full capture/probe suite. A contributor may use the minimal procedure in
`docs/agent-visual-probe.md` when explicitly allowed.

The orbit/detail harness contract is:

```ts
ctx.cameraRig.mode = 5;
ctx.cameraRig.orbitParams = { distance, height, azimuth, pitch };
```

## Quality bar

“AAA-inspired” means physically coherent shading, believable silhouettes and
proportions, readable material identity, surfaces with wear and structure, and
motion that communicates mass. It is an art-direction target, not a claim of
parity with a native studio racer. A coherent frame is more valuable than piling
on effects.
