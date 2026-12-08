# Horizon Drive — historical review-loop scorecard

> **Historical record — snapshot through 2026-07-28.** This document preserves
> the review scores, measurements, diagnoses, and terminology used by passes
> 01–10. Present-tense statements below describe the build at the time and are
> not claims about current `main`. In particular, later work changed the circuit
> catalogue, default assist, menu, vehicles, venues, rendering, and capture set.
> Use `HANDOFF.md` for current status and rerun the relevant harness for a current
> measurement.

Six independent art directors review ten captured 1080p beauty shots each pass.
Each is asked, blind: *would a viewer with no labels pick these frames, or real
Forza Horizon frames?* Scores are out of 10, where 10 = indistinguishable from a
Forza press still. Verdict `AAA` means the critic would sign the frames off as
shippable marketing material.

| Lens | pass 01 | pass 02 | pass 03 | pass 09 | pass 10 |
|---|---|---|---|---|---|
| Lighting & atmosphere | 3.0 | 3.5 | — | 3.0 | 4.0 |
| Materials & surfaces  | 3.0 | 4.0 | — | 3.0 | 4.0 |
| The car               | 2.0 | 3.0 | — | 3.0 | 4.0 |
| World & composition   | 3.0 | 3.0 | — | 4.0 | 4.0 |
| FX & motion           | 3.0 | 3.0 | — | 3.0 | 4.0 |
| UI & presentation     | 3.0 | 4.0 | — | 4.0 | 5.0 |
| **Average**           | **2.83** | **3.42** | **3.25** | **3.33** | **4.17** |
| Forced choice (ours/total) | 0/6 | 0/6 | 0/6 | 0/6 | 0/6 |
| Blockers filed        | 33 | 27 | 33 | 18 | 12 |

Pass 10 (2026-07-27, same day as pass 09, after the 12-owner fix pass routed
from pass 09's findings): the largest single-pass jump the loop has produced,
and the first 5 ever awarded (presentation). Findings in
`docs/evidence/pass10-findings.json`. Loudest remaining, in order: (1) "the
hero car casts no shadow" — **partially false**: `tools/probe33.mjs` proves the
shadow proxy darkens ~32k pixels with a correctly-raked golden shadow when
parked; in shot 01 the car's shadow merges into the embankment shade band at
that sun azimuth. The real ask is *legibility* of the car's shadow, not wiring.
(2) Wet road reflects nothing of its bright sky (road owner). (3) Clay cockpit
and close-up car defects (hollow rear fascia, blue-tinted spokes). (4) FX exist
now but are unlit sprites. (5) Highlight discipline still broken at both ends.

Pass 09 (2026-07-27, after passes 04–08 which were user-bug driven and not
scored): findings in `docs/evidence/pass09-findings.json`. The three loudest
themes, in order: (1) daytime sun-cast shadows still do not *read* in the frames
— third scored pass with this as the lead lighting blocker, even though the CSM
term measurably exists (tools/probe27.mjs masks show it); it is too weak/short
to register as sunlight. (2) Material identity collapses within ~20 m on every
surface. (3) The FX layer is still particle-dead where it matters — the
drift-smoke shot again contains no smoke (the harness drift itself scored 0°),
and the rain shot reads as snow.

## Engineering health

| | pass 01 | pass 02 | pass 03 | pass 09 |
|---|---|---|---|---|
| fps @ 1080p (Apple M4) | 19 | 44 | — | 41 |
| draw calls | 432 | 545 | — | 314 |
| triangles submitted | 1.55 M | 1.89 M | — | 1.03 M |
| shader compile errors | 0 | 0 | — | 0 |
| `tsc --noEmit` errors | 0 | 0 | — | 0 |
| shots landing on road | 8/10 | 9/10 | — | 10/10 |

## Root causes found by the loop (not guessed)

- **Suspension launching the car 2.35 m in the air.** `sampleGround()` reconstructed
  tarmac as a horizontal plane at centreline height while returning the true
  gradient-tilted normal — height and normal described different surfaces. On a 12%
  grade that is 0.33 m of error against 0.18 m of strut travel. Airborne frames at
  rest: 84/100 → 3/100. Top speed 41 → 290+ km/h.
- **19 fps.** `N8AOPostPass` ships `autoDetectTransparency = true`, re-detects every
  frame, and once latched issues two extra full `renderer.render()` calls per frame,
  each re-running the entire cascaded shadow pass. One flag: 19 → 44 fps.
- **"Full-screen dither noise" on every dark surface.** Not dither — film grain
  specified as a scene-linear amplitude and weighted toward darks, so ±0.017 linear
  at a linear value of 0.005 became a ±30/255 swing after the display transform.
  Re-specified in display units: now ±1.3/255 at midtones.
- **Motion blur smearing lane markings.** `SHUTTER_GAIN` was 1.8 — a 648° shutter —
  with an 86 px maximum streak. Now 0.5 (physical 180°) and 16 px, rotation
  decoupled from translation.
- **No bloom on night emissives.** `luminanceThreshold` was divided by exposure but
  `luminanceSmoothing` was not, so at night the gate ran 0.14 → 0.54 and a tail lamp
  entered the bloom buffer at 8% weight.
- **Car paint reading as pink clay.** The env probe captures `sky.captureScene` only —
  no terrain, road or world — so at grazing incidence the clearcoat mirrors a
  featureless bright dome, and a featureless bright mirror is white.
- **Two shader compile failures `tsc` cannot catch:** a `uSunDir` redefinition where
  Environment's injected aerial-perspective block collided with Scatter's own
  lighting library, and `patch` used as an identifier — a GLSL reserved word.

## Standing honest assessment

The trajectory is real but the gap to a native AAA title is authored art content —
a hand-modelled car, a designed world, hand-placed set dressing — which is where a
studio spends hundreds of person-years. Iteration on procedural generation narrows
this; it does not close it. Expect "a genuinely good-looking browser racer", not
parity with Forza Horizon 6.

## Engineering health, later passes

| | pass 01 | pass 02 | pass 03 | after perf pass |
|---|---|---|---|---|
| draw calls | 432 | 545 | 461 | **332** |
| triangles submitted | 1.55 M | 1.89 M | 2.02 M | **0.98 M** |
| shader programs | — | — | 434 | **95** |
| sustained fps @1080p (warmed) | 19 | 44 | ~12 (mis-measured) | **38** |
| `tsc --noEmit` errors | 0 | 0 | 0 | 0 |
| shots landing on road | 8/10 | 9/10 | 8/10 | **9/10** |

## Bugs the user found that the critic panels structurally could not

The six-lens art panels judge STILL FRAMES. These are all defects that exist only
in motion or in interaction, and every one was reported by the user playing the
build. Four of the six turned out to be single-root-cause faults far larger than
the symptom.

1. **Steering reversed.** Root cause: the shared contract in `src/core/types.ts`
   declared "forward +Z, right +X", which is left-handed. three.js is right-handed
   with Y up, so forward +Z implies right = −X. Every subsystem inherited it. Also
   explained the mirrored start-gantry banner.
2. **Grandstand on the road, floating.** A lateral offset tuned against the old
   ~9 m half-width apron, on a structure held at one elevation over a descending road.
3. **No guardrail collision.** Scoped out of the original brief by me; now segment
   colliders published by props and consumed by physics.
4. **Car sinking into terrain.** Remaining edge of the `sampleGround` fault.
5. **Undrivable on a keyboard.** Casual / Sport / Simulation assists, default Casual.
6. **Diagonal crosshatch on every surface.** Root cause: `hash2` combined coordinates
   linearly with one weak avalanche — multiplicative (Weyl) hashing, which is uniform
   and linearly uncorrelated but geometrically striped. Invisible at downscaled
   resolution, which is why three critic passes only described it vaguely.
7. **Rival cars were blockouts.** Caused by an instruction I gave: I told traffic not
   to import VehicleModel, so the hero car got three passes of art direction and the
   rivals kept their first draft.
8. **Start grid unusable.** Two rivals 7.9 m behind the player put them 1.57 m from
   the camera, straddling the near plane; the camera was also inside prop geometry.
9. **Stray triangle above a house.** Shared-builder transform aliasing in
   `addGableRoof` — `Merger.get` returns the same builder for two material keys in one
   batch, so barge boards overwrote the transform between two gable-end triangles.
   38 of 124 gable buildings.
10. **Translucent slabs beside the rear wheels.** Contact-shadow quads wrote a single Y
    into all four corners — flat only on level ground. On a +33% grade the under-body
    pad floated up to 1.20 m and tilted 18°, and its lateral lobes showed past the sills.
11. **Camera altitude wrong on slopes.** The clearance floor was 1.05 m — exactly
    guardrail-top height — so on every descent the rig rode pinned to that clamp.
12. **Camera collapsing onto the roof at speed.** Distance and height both SHRANK with
    speed; worst case 3.76 m behind and 0.11 m over the roof crown, car filling 58% of
    frame height.

## Mistakes I made, and what corrected them

- **The handedness error was mine**, in the frozen contract all 14 agents coded against.
- **My first steering probe reported "correct"** because it trusted the contract instead
  of the screen. The second reported "reversed" after the fix, because measuring the car's
  screen position is meaningless when the chase camera tracks the car.
- **I sent a critic panel at the wrong pass.** `args` arrived as a JSON string, `args.pass`
  was undefined, and the script silently fell back to its default — six agents re-reviewed
  screenshots they had already seen. The script now hard-fails instead of defaulting.
- **My acceptance test for the noise hash was useless.** I asked for Pearson correlations
  along +x/+y/+x+y/+x−y; they PASS on the broken hash. The generators consume the hash's
  LEVEL SETS, not its values, so the correct test is spectral (peak/mean against the
  white-noise expectation of 12.5).
- **I misread the performance ablation** because it was in fps. Frame rate is reciprocal:
  +8 fps at a 9 fps baseline is 52 ms — half the frame — and I read the largest win in the
  table as the smallest, concluding the frame was not fill-bound when it was. `tools/probe4.mjs`
  now reports milliseconds and warns that sequential ablations are contended.
- **I claimed the user had found a full-frame grey veil.** They had not; it was an artefact of
  my own ablation, in which sharpness rose monotonically with capture order regardless of what
  was hidden. Sky luma was identical to 1 part in 255 across all four frames.
- **I broke my own capture harness** by not applying the handedness correction I had demanded
  of every agent, which sent the car off the road at 7 km/h for a full capture pass.

## The shader-program bug, in full

Worth recording because three people reasoned about it and the answer was none of
their hypotheses.

- I suspected `customProgramCacheKey` varying per object. The render owner read
  every one in the project and **ruled it out** — all stable.
- The render owner suspected patch-order double compilation: `renderer.compile()`
  at boot compiles the unpatched key, then Environment and CascadedShadows append
  to the key on the first frame. That was **real, and fixed**, but it was not the
  cause of the doubling — the count did not move.
- The actual cause was found by diffing the two cache keys of a doubled material.
  They differed by exactly one token:

      [4]  A="srgb"   B="srgb-linear"

  `renderer.compile()` shades as if drawing straight to the canvas
  (`outputColorSpace` = srgb). Every real frame renders into the PostFX
  composer's linear HDR target (srgb-linear). That token is part of three's
  program cache key, so every material compiled once for a configuration the
  game never renders in, and three never releases it.

Fix: warm the shaders by rendering one real frame through the post chain instead
of calling `renderer.compile()`. Measured: resident programs 154 → 97, materials
holding more than one variant 97 → 11, bound-per-frame unchanged at 83.

The lesson is the method, not the bug: **stop inferring and diff the two keys.**
three files programs in a per-material Map keyed by the cache-key string, so the
difference between a doubled material's two programs is directly readable.
