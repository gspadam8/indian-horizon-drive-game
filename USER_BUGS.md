# Horizon Drive — historical user-bug investigation ledger

> **Historical record — investigations recorded through 2026-07-28.** This is a
> chronological incident ledger, not the current issue tracker. Symptoms,
> ownership notes, proposed fixes, words such as “currently”, and unqualified
> BLOCKER/MAJOR labels below describe the build when each report was written.
> Most items 1–11 and item 13 subsequently shipped fixes; their original text is
> retained because it documents the evidence and reasoning. Item 12 was the only
> entry left explicitly OPEN in this ledger, but later terrain work means it must
> be reproduced on current `main` before being called either open or fixed. See
> `HANDOFF.md` for current state.

Reported by the user while actually playing the build, with a screenshot of the
race start. These are playability defects, not art-direction findings, and they
outrank everything in the visual review loop — a beautiful game you cannot steer
is worth less than a plain one you can.

---

## 1. BLOCKER — steering is reversed on screen. Root cause: the shared contract is left-handed.

**Symptom (user):** "pressing left will turn right and the other way around."

**This is my error, in `src/core/types.ts`, and every subsystem inherited it.**
The contract says:

> The car's local forward is **+Z**, right is **+X**.

Those two statements are inconsistent in three.js, which is **right-handed with Y
up**. Derivation, for anyone tempted to re-derive it and get it wrong again:

```
right = normalize(cross(forward, up))
forward = +Z = (0,0,1),  up = +Y = (0,1,0)
cross((0,0,1), (0,1,0)) = (-1, 0, 0) = -X
```

So with forward `+Z`, the visual right is **−X**, not `+X`. (Sanity check: a
three.js camera looks down its local `−Z` and its right is `+X`. Flip the look
direction to `+Z` and right necessarily flips to `−X`.)

**Measured confirmation** (`tools/probe7.mjs`, chase camera, 180 km/h on a
straight): the camera is verifiably 13.16 m *behind* the car
(`camBehindBy=13.16`), verifiably looking along the car's forward axis
(`camFwd·carFwd = 0.995`), the car is inside the frustum
(`carNDC=[0.068,-0.162,0.973]`), the camera matrix is **not** mirrored
(`det=+1`, `scale.x=+1`, `up.y=+1`) — and yet the car's `+X` axis projects to
screen **x = −0.18**. The only consistent explanation is that `+X` is the car's
*left*.

**Consequences beyond steering** (all the same bug):
- Anything a subsystem places at `+X` because it believed that was "right"
  appears on the left. The user's screenshot shows the start gantry banner
  reading **mirrored** ("ƎVIЯD NOZIЯOH") — that is this bug, not a texture flip.
- `RoadSample.right` is currently the visual *left*, so every consumer of it
  (traffic lane offsets, prop placement, the capture harness's lane offset) is
  consistently mirrored.

**THE COORDINATED FIX.** Because almost everything derives its lateral direction
from `RoadSample.right`, flipping that one definition corrects most of the world
in a single consistent step:

1. **road** — in `RoadNetwork.sampleAt`, emit the true visual right:
   `right = normalize(cross(tangent, up))`. Today it emits the negation of that.
   Anything you baked into the frame table must flip with it.
2. **physics** — verify independently that a POSITIVE `InputState.steer` yaws the
   car toward the *visual* right, and negate where it applies steer if not. Do
   not assume; measure, by integrating a step and checking the sign of the yaw.
3. **car-model** — confirm the body is not mirrored: the driver's seat, the
   `cockpitAnchor` lateral offset, exhaust asymmetry and any badge/text must be
   on the intended side once `+X` is understood as left.
4. **props** — any prop that is handed (guardrail runs, signage faces, chevrons,
   the start gantry banner, grandstand placement) must be re-checked against the
   corrected `right`.
5. Do **not** "fix" this by flipping the sign in `Input.ts`. That would make the
   keys feel right while leaving the entire world mirrored, and would hide the
   real defect.

`src/core/types.ts` will be corrected to document `right = cross(forward, up) =
−X` as the single source of truth.

---

## 2. BLOCKER — the grandstand sits in the middle of the road, and it floats.

**Symptom (user):** "at the start now we have the grandstand in the middle of the
road. Also, the grandstand seems to be hanging because the road goes downhill
immediately but not the grandstand."

**Owner: props.** Two distinct faults in one object:

- **Lateral placement.** It is on the carriageway rather than beside it. Note
  that the road was re-authored from a ~9 m half-width apron down to a realistic
  3.55–4.6 m half-width, so anything positioned with a hard-coded lateral offset
  tuned against the old width is now on the tarmac. Place it from
  `sample.halfWidth` plus a real setback (shoulder + verge + a few metres), and
  assert it clears the tarmac. See also bug 1 — its side may also be mirrored.
- **Vertical placement.** It is a single rigid object placed at one elevation
  while the road descends underneath it, so one end hangs in the air. Either
  sample the terrain/road height along the structure's own footprint and step or
  rake it to follow the ground, or place it on a levelled plinth that is itself
  cut into the terrain. A grandstand may be level — but then its base must be
  filled down to the ground, not left floating.
- Add a general guard: no prop should be placed without verifying its base
  against `ctx.terrain.sampleHeight` at more than one point of its footprint.

---

## 3. BLOCKER — the car drives through guardrails.

**Symptom (user):** "the car seems to not to be able to collide with the
guardrails."

This was explicitly scoped OUT in the original brief ("full mesh collision with
props is out of scope"), so it is a missing feature rather than a regression —
but the user wants it, so it is now in scope.

**Owners: props (publish colliders) + physics (consume them).**
- **props** — publish a flat, allocation-free array of barrier segments for
  everything solid the player can hit: guardrail runs, pit wall, tyre stacks,
  bridge parapets. A segment is enough: `{x1,z1,x2,z2,height,restitution}`.
  Expose it as a public readonly field on the `Props` class and document it at
  the top of the file. Build it once at boot; index it in a uniform grid keyed by
  cell so a lookup near the car is O(1).
- **physics** — query the segments near the car each step and resolve as an
  impulse against the segment normal with friction and restitution, writing
  `telemetry.impactImpulse` and emitting the `impact` event so camera shake, FX
  sparks and audio all fire. Do not attempt full mesh collision; segment-vs-
  circle in the horizontal plane, gated on the barrier height, is enough and is
  what most arcade racers actually ship.

---

## 4. MAJOR — the car sometimes sinks into the terrain.

**Symptom (user):** "The car sometimes seems to 'sink' into the terrain."

**Owner: physics.** A related class of bug was already found and fixed once this
project (`sampleGround` reconstructed the tarmac as a horizontal plane at
centreline height while returning the true gradient-tilted normal). This is
likely the remaining edge of that: the road-vs-terrain branch selection, the
graded-corridor blend at the tarmac edge, or the penetration-resolution guard
failing where road and terrain disagree.

Reproduce it deterministically rather than by feel: drive the whole circuit under
the autopilot and assert every step that the lowest wheel contact point is not
below `max(roadSurfaceAt, terrainHeight) - epsilon`, logging arc-length and
lateral offset wherever it fails. Then fix what that points at. Pay particular
attention to the verge, where the graded corridor meets the raw heightfield, and
to the moment the car leaves tarmac for grass.

---

## 5. MAJOR — the car is too hard to drive; add a difficulty / assist setting.

**Symptom (user):** "the car is quite undrivable, we need a setting to make it
easier to drive."

**Owners: physics (the assists) + hud (the UI).** The physics is a genuine
Pacejka-style simulation with a limited-slip diff and ~600 hp on rear-wheel
drive, which is authentically difficult — and on a keyboard, where steering is
digital and there is no analogue throttle, authentically difficult is simply
unplayable. Note bug 1 too: some of the "undrivable" feel is that the steering
has been inverted.

- **physics** — implement three named, switchable assist presets and expose a
  public setter plus the current value:
  - **Casual** — strong traction and stability control, ABS, generous steering
    filter, meaningful understeer limit that prevents spins, reduced power
    oversteer, snap-back to straight on key release, and a much higher effective
    grip floor. It must be nearly impossible to spin.
  - **Sport** — the current handling with mild TC/ESC. Drifts possible and
    catchable.
  - **Simulation** — assists off.
  Default to **Casual**, because a first-time player on a keyboard is the common
  case. Keep the underlying model intact; scale the assists, the steering rate
  limit and the speed-sensitive steering cap.
- **hud** — a settings panel (a key such as `Esc` or `O`, plus an on-screen
  control) that switches the preset live and shows which is active, persisted to
  `localStorage`. Also surface the current assist level somewhere unobtrusive.

---

## 6. MINOR — start gantry banner text is mirrored.

Same root cause as bug 1; it will likely fix itself once handedness is corrected.
**Owner: props** — verify after the handedness fix, and if the text is drawn to a
canvas texture, check the texture's own `flipY`/UV orientation as well.

---

# Round 2 of user feedback

Reported after the playability pass began landing. The user's screenshot shows the
assist chip ("ASSIST Casual ESC") working, guardrails present, and the hero car
reading well — so those fixes are in. Two new bugs.

---

## 7. BLOCKER — the rival cars look awful.

**Symptom (user):** "the 'enemy' car are really awful, nothing like our car or a
sports car that I have ever seen."

**Owners: race-traffic + car-model (must coordinate).**

This is a direct consequence of an instruction I gave in the original brief, and
it was the wrong call. I told the traffic owner:

> build ONE shared low-poly car mesh that you own (do NOT import VehicleModel —
> that is the hero car)

The reasoning was draw-call budget: seven rivals sharing one cheap mesh. But the
hero car went through three passes of dedicated art direction (21 lofted station
profiles, crease rails, real shut lines, modelled lamp assemblies, a proper alloy
with a static caliper) while the rivals kept a first-draft blockout — and the
rivals are on screen constantly, including in every start-grid frame. A player
does not grade them on a different curve.

**The fix is architectural, not cosmetic.** The hero car's body is generated by a
parameterised lofting pipeline. That pipeline should be shared:

- **car-model** — extract the body/wheel construction into an exported, reusable
  builder with a quality parameter, e.g.
  `buildCarBody(opts: { lod: 'hero' | 'rival'; profileSeed?: number; paint: ColorRepresentation })`.
  The `rival` LOD should drop the interior, the shut-line isoparms, the panel-gap
  geometry and the fine grille lattice, and coarsen the station/ring sampling —
  targeting roughly 15–25k triangles against the hero's 245k — while keeping the
  silhouette, the greenhouse taper, the shoulder crease, the arches and the
  wheels. Silhouette is what reads at distance; interior detail is not.
  A `profileSeed` that perturbs a few station scalars would let the seven rivals
  be visibly *different cars* rather than seven repaints of one, which is the
  other half of why they read as placeholder.
- **race-traffic** — consume that builder instead of the hand-rolled blockout.
  Keep the draw-call discipline: one geometry per distinct body, instanced or
  cloned with shared geometry, per-instance paint. Verify the total triangle and
  draw-call cost and report it; the frame budget is already tight at ~31 fps.

Neither owner should reach into the other's file — car-model exports, traffic
imports.

---

## 8. BLOCKER — at the start you cannot see anything, and rival car parts float in front of the camera.

**Symptom (user):** "at the start, the position of the car vs the camera makes
that I cannot see anything and I actually see parts of the other cars floating in
front of me."

Two faults, possibly with a shared cause.

**(a) The chase camera at a standstill. Owner: camera.**
Distance and height are scaled by speed, which is correct at pace but leaves the
rig at its minimum at 0 km/h — and the minimum is evidently too close and too low
to see past the car on a starting grid. Establish a floor for the *standing* case
specifically: at 0 km/h the camera must clear the car's roof and see the road
ahead. A brief scripted opening framing (a slightly raised, pulled-back grid view
that eases into the normal chase arm over the countdown) is what shipped racers do
and would solve it properly.

**(b) Rival geometry intersecting the camera. Owners: race-traffic + camera.**
"Parts of other cars floating in front of me" is geometry inside or very near the
near plane. Candidates, in order of likelihood — verify rather than guess:
- Grid spacing too tight, so a rival occupies the volume the chase camera sits in.
  The grid may also be mirrored by the handedness bug, stacking cars on the wrong
  side. Rivals must be laid out from the corrected `RoadSample.right` with real
  stagger, and must not overlap the player or the camera's standing position.
- The camera has no occlusion/intrusion handling: it already pushes up out of the
  terrain, but nothing stops another car from being between it and the player. At
  minimum, do not let the standing rig start inside another car's bounding volume.
- Near-plane clipping (0.18 m) slicing a rival open, which reads as floating
  fragments rather than a car.
- A rival LOD or wheel/wing sub-object detached from its parent transform, which
  would genuinely float. Check the rival mesh hierarchy.

The user is describing the FIRST thing they see when they press play, so this is
the highest-impact frame in the game.

---

# Round 3 of user feedback

## 9. BLOCKER — a diagonal crosshatch/lattice pattern on almost every surface. Root cause: my noise hash.

**Symptom (user):** "there are a lot of textures with a repetitive pattern that
looks unnatural, like the canopies of the trees, but I saw it also in terrains and
other surfaces, very strange."

The user is right that it is everywhere, and that is the clue. **This is my bug, in
`src/core/Textures.ts`, in the shared primitive every procedural texture uses.**

```js
export function hash2(x: number, y: number, seed = 0): number {
  let h = (x * 374761393 + y * 668265263 + seed * 1274126177) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
```

The coordinates are combined **linearly** (`x·A + y·B`), and the avalanche
afterwards is a single xor-multiply-xor — far too weak to decorrelate inputs that
share a similar `x·A + y·B`. Those inputs lie along straight lines in the lattice,
and because A and B are the same order of magnitude, those lines run diagonally.
Every octave of `valueNoise`/`fbm`/`worley` built on this hash inherits the same
diagonal correlation, and they reinforce across octaves.

`valueNoise` is also still lattice value noise. The original brief asked for a
gradient-noise primitive precisely because "value noise alone gives blocky,
axis-aligned artefacts"; that was never added, so the hash artifact has nothing
damping it.

**Measured evidence** — 1:1 crops (a downscaled 1080p frame hides it, which is why
three critic passes only described it vaguely as "stippled foliage alpha" and
"corduroy striations on every slope"):
- `shots/diag/canopy-1to1.png` — the viaduct's **concrete** piers and arches carry
  a pronounced diagonal hatch. Concrete, not foliage: this is not an alpha or LOD
  dither issue.
- `shots/diag/terrain-1to1.png` — the same hatch on a conifer canopy, on a rock,
  and as diagonal striations down the terrain embankment.

**Owner: textures**, with follow-up checks by terrain and scatter.
1. Replace `hash2` with a proper integer hash with full avalanche — hash each
   coordinate separately before combining, and finish with a strong finalizer
   (PCG/xxhash/Wang style). The test is statistical, not visual: for a large
   lattice block, the correlation between hash values of neighbouring cells along
   x, y, x+y and x−y must all be near zero. Report those four numbers.
2. Add the gradient-noise (Perlin/simplex-style) primitive the brief originally
   asked for, plus domain warping, and use it wherever a large smooth field is
   needed. Keep tileability exact.
3. Then re-verify every generator that showed the artifact — concrete, rock,
   bark, foliage, grass, terrain layers — and confirm at 1:1, not downscaled.
4. **terrain / scatter**: after the primitive is fixed, re-check that the residual
   "corduroy" on slopes is gone. If striations remain, they are yours (a detail
   layer tiling with the slope, or triplanar blending at a grazing angle), not the
   hash's.

## 10. MAJOR — the chase camera's altitude is wrong on slopes and crests.

**Symptom (user):** "the 'chase' camera is not always above the car at the correct
distance, sometimes when in a slope or in a hill, the altitude of the camera is
wrong." Their screenshot shows the camera down at guardrail height with the car not
visible in frame at all.

**Owner: camera.** Measured around the whole circuit at speed
(`tools/probe10.mjs`), sampling every 500 m:

```
s(m)   roadGrade%  camAboveCar  camAboveGround
0           -22.9         1.33            1.32
1000         17.9         1.63            3.76
3000        -24.6         1.35            1.05
9500         32.4         1.75            5.31
10000       -33.2         1.74            1.07
```

The rig holds a nearly constant height above the **car** (1.27–1.75 m) but its
height above the **ground** swings from 1.05 m to 5.31 m purely as a function of
road gradient. On a steep descent the camera ends up barely a metre off the deck;
on a steep climb it floats five metres up. No station in the steady-state sample
put it below the terrain, so the user's screenshot is likely the transient at a
crest or a gradient change, where the rig lags on the far side.

The fix is to stop treating the arm as purely car-relative: blend the boom's
vertical target between car-relative height and a *smoothed road/ground* reference
sampled along the arm, and clamp the result so the camera always keeps a minimum
clearance above the ground beneath it AND above the road surface ahead. Slope
changes must not translate into framing changes. Verify by re-running the same
sweep and reporting the `camAboveGround` spread — it should be tight.

---

## 11. MAJOR — "strange shadows" on the road and mountains appear and disappear while driving. Root cause: terrain LOD hard swaps, not shadows.

**Symptom (user):** "those strange shadows in the road but also in the mountains,
as I run, those shadows appear and disappear making it very annoying." Screenshot:
race start, dark blotchy bands on the distant climb and a dark streak on the
mountain face.

**Owner: terrain — the shadow system is exonerated by measurement.**
`tools/probe27.mjs` (paused shadow-mask pairs: same world state rendered with and
without the CSM term, differenced) showed the cast-shadow masks evolve smoothly
with position; `tools/probe28.mjs` (per-frame film strip of the climb crop while
driving) showed the popping identically with `csmIntensity` forced to zero. The
pop itself: between two consecutive frames a whole mountainside re-shades and its
ridge silhouette reshapes — up to 28% of the crop's pixels jumping >18/255 in one
frame, in clusters wherever a quadtree tile crossed its split/merge distance.
`selectTiles` split on `dist < size * K` with no hysteresis and no morphing, so a
128–1024 m tile re-meshed in a single frame; the "shadows" were the shading of an
entire face changing at once.

**Fix: per-tile geomorph** (`Terrain.selectTiles`/`place` +
`terrainMorphXZ` in `terrainMaterial.ts`). The selection derives a morph factor
from the same box distance its split rule tests — `clamp(dist/(size*K) − 1, 0, 1)`
— and encodes it in the tile's matrix Y scale (the one per-object channel three
uploads before every draw in both the colour and the shadow pass; the shader
divides the height back out). The vertex shader slides odd-lattice vertices onto
the parent lattice by that factor. A child's box distance is ≥ its parent's, so at
the moment a parent splits every child spawns at morph = 1 — collapsed exactly
onto the parent's triangulation, sampling exactly the parent's lattice points —
and refines smoothly from there; merging is the same argument backwards. Swaps
change nothing on screen.

**Two rejected designs, measured worse than the disease** (kept here because both
look correct on paper): (a) per-vertex distance morph — a tile and its parent
disagree wherever the parent had already begun morphing toward the *grandparent*;
one swap popped 42% of a terrain-only frame, twice the raw swap. (b) cascaded
per-vertex morph to the distance-natural lattice — provably seamless at swaps but
coarsens the far corners of big tiles up to 4×, scalloping the horizon ridge and
churning 10–30% of the far field every step. Also: any camera-driven morph must
not read three's built-in `cameraPosition`, which is the *shadow* camera during
the depth pass.

**CORRECTION (next day).** As first shipped this was *wrong in one line* and the
claim above — that a child "spawns collapsed onto the parent's triangulation" —
was false as implemented. `beginVertex` sampled the height at the morphed XZ and
wrote `vTPos` from it, but still emitted the vertex at `position.xz`, the raw
unmorphed lattice attribute. So no vertex ever slid: each one stayed put holding
a height from up to `morph * cell` away. That produced a period-2-cell staircase
in the surface *and*, because `vTPos` then disagreed with the geometry, an
alternating stretch/squash of every material field keyed to it — which is the
quilted "cracked mountain" of #12. Fixed by converting the morphed world XZ back
to the tile's object space and emitting THAT:
`vec2 tObjXZ = ( tWorldXZ - modelMatrix[3].xz ) / tTileSize;`. Lesson: a morph
that only moves the sample point is not a morph. The pop numbers below were
measured against the broken version and understate it; after the correction
morph-on vs morph-off is 0.0061 vs 0.0122 flips/pixel and 8.45 vs 14.36 max pop,
i.e. the suppression only started working properly once the vertex actually moved.

**Verified** (`probe28` A/B, speed-gated capture, 240 consecutive frames at
110–160 km/h, governor resizes excluded): morph-off p50/p95/max = 1.86/5.69/8.48%
of crop pixels changing per frame; morph-on 1.34/4.67/7.76 — and the pre-fix pop
clusters (9–28%) are gone from the strips, with the ridge silhouette stable across
tiles. `tools/probe29.mjs` (zero-parallax, terrain-only) confirms the hard swaps
alone popped 2.9–22.3% with a floor of 0. `terrain.morphEnabled = false` restores
the old behaviour for A/B.

---

## 12. OPEN — "the mountain looks cracked", on the mountainside and the terrain below it.

**Symptom (user):** "see the mountain? it looks like cracked, both the mountain
side and the terrain below it, it's very strange." Magnified, it is a network of
thin dark creases dividing every steep face into elongated polygonal cells, with
a stepped/dashed edge. The six-critic panels described the same thing unprompted
across passes 09 and 10 as "quilted cliff textures", "reptile-scale cliffs",
"denim-textured cliff walls" and "corduroy farmland".

**RESOLVED — root cause was the geomorph from #11, one line of it.** The vertex
shader emitted `position.xz` (unmorphed) while taking the height and `vTPos`
from the morphed XZ, so odd vertices never slid onto their even neighbours.
Every other cell was stretched and its neighbour squashed, in world-X and
world-Z parity independently — two crossing period-2-cell modulations whose
product is a diagonal diamond lattice, anchored to world axes, with a world
period proportional to viewing distance (hence constant apparent size). Fixed in
`terrainMaterial.ts` by placing the vertex at the morphed position. See #11.

The long exclusion table below is kept because it is all still true and it cost
a day: the artifact is invisible to every material, shadow, encoding, filtering
and subsystem ablation, because it lives in the vertex stage.

**How I got it wrong for so long.** `terrain.morphEnabled = false` was tested
early and dismissed the geomorph — but with a spectral-peak metric built for a
periodic lattice, which under-reads a stochastic-looking network, and later with
a thin-dark-ridge metric whose crop was contaminated by vegetation and guardrail
edges (it read 0.93 at station 120 and 0.007 at station 620, a 130x swing that
terrain alone cannot explain). Two mis-specified metrics in a row pointed away
from the real cause; the code read that found it was done by a fresh reviewer
looking at the vertex shader with no metric at all. When a measurement keeps
saying "no change", check that it can see the thing at all — the same lesson as
SCORECARD's noise-hash entry, learned again the hard way.

**Ruled out, each by measurement** (`tools/probe34`–`probe48`):

| candidate | how it was excluded |
|---|---|
| the LOD geomorph shipped in #11 | `terrain.morphEnabled = false` — creases unchanged (probe34) |
| the whole terrain **material** | all 6 layer tiles set to 10 km (flat), both detail octaves, triplanar, macro/meso/mid fields, strata tint, wash, height-proxy argmax and anti-tile warp all off *simultaneously* — creases unchanged (probe36, `flat-materialFullyFlat.png`) |
| any other subsystem | hiding each top-level scene node in turn; only hiding **terrain** removes them (probe37) |
| shadows / AO | `csmIntensity = 0`, the new `csmAmbientOcc = 0`, terrain removed from the caster set, and shadow bias ×8 — all null (probe39) |
| the terrain **mesh grid** | crease cells measure 3–4× the tile quad size; wireframe overlay does not coincide (probe40) |
| the 8-bit normal encoding | encoding error ≤ 2 LSB = 0.0146 in unit-normal xz ≈ 3/255 of shading — an order of magnitude too small (probe42) |
| the far-field normal blend | `vTFarW` renders as 0 across the affected ground (probe41) |
| Catmull-Rom ringing on the erosion upsample | a monotone (Fritsch–Carlson) upsample changed the slope-binned relief by <1% (probe46). The phase-vs-residual test that suggested it is **not valid** — interpolation curvature varies with sub-cell phase for *any* interpolant, overshoot or not |
| 4-neighbour thermal-erosion stencil | isolated unit test: diag/axis slope ratio 0.984 (a cone, not a square pyramid) and no lattice locking; a distance-correct 8-neighbour version measured *worse* (probe43) |
| `outcrop()` | amplitude zeroed and re-baked: slope-binned relief moved in the 4th decimal. Its `sel` gate, `smoothstep(0.52,0.80)` over fbm, opens only in rare patches |
| `strata()` | amplitude zeroed and re-baked: 5.87 m → 5.82 m. Not the driver |

**What it positively is.** The creases survive a ±4-texel (±7.8 m) derivative
stencil taken from the *bicubic* height (probe47), so they are genuine geometry
at ≥8 m scale, not texel noise the normal bake amplifies. Binning relief by
slope, corridor excluded (probe48):

```
        slope      15–45 m band   60–120 m control
        tan 0.14        0.61 m           1.69 m
        tan 0.63        1.64 m           2.87 m
        tan 1.33        5.87 m           5.22 m
```

The 15–45 m band grows about twice as fast with slope as the band above it, and
on the steepest ground it carries *more* relief than the 60–120 m band. That
inversion is the defect: steep-ground relief is concentrated in exactly the
wavelength that reads as crazing rather than as landform. With both slope-gated
carvers excluded, the remaining source is the erosion stack itself (thermal +
hydraulic incision + deposition) running at `BASE = RES>>1`, whose 3.9 m cell
puts its drainage/facet network at 4–12 cells = 15–45 m.

**Where to start.** This is an amplitude/sharpness problem in the erosion stack
on steep ground, not a bug with a switch. `probe48` gives the number to tune
against (the 15–45 m vs 60–120 m ratio across the slope gate) and `probe38`
gives the 1:1 view. Whatever is tried, verify with both — several plausible
mechanisms here measured as innocent.

---

## 13. FIXED — dark stripes marching across the distant road and the ground beside it. Root cause: a unit error in ContactOcclusionEffect.

**Symptom (user, two screenshots):** dark bands on the road ahead and on the
terrain either side, worst where the road recedes and climbs. "It changes as we
move." Correctly identified by the user as the same *class* as #12 — not a
shadow.

**Root cause: `CONTACT_AO_FRAG` in `src/render/PostFX.ts`.** Every threshold in
the contact-AO response is expressed in units of `rEff`, the radius the depth
taps span — but that is the radius measured LATERALLY, across the view ray. On a
surface at grazing angle θ the same taps reach `rEff / sin θ` *along* the
surface, which on tarmac at 100–160 m is about 25×. The thresholds were
therefore ~25× too tight out there, so a 0.75° fold saturated the response and
clipped at `CAO_MAX_DARK`.

The fold it was reacting to is the road ribbon's own longitudinal tessellation —
8.2 m at ultra (`stepFor` at the vertical-curvature cap), a 1.3 cm sagitta, and
entirely correct geometry. Hence a dark rung at every ribbon station, world-
locked, marching as the car moves. The fix scales the two thresholds by
`rSurf = rEff / sin θ`, recovered from the taps' own first differences. On a
fronto-parallel surface `tilt = 0` and `rSurf == rEff`, so near-field behaviour
is bit-identical.

**Measured.** Band amplitude at the reproducing framing collapses at every
distance from 17 m to 162 m (peak 15.42 → 0.12 at 124 m); the artifact metric in
`tools/probe60.mjs` drops 1.792 → 0.528. The term the effect exists for gets
*stronger*, not weaker: the hero contact wedge deepens 2.06 → 3.11 codes. 42 fps,
306 draws, 0 shader errors. Watch for the opposite case — scaling `rSurf` into
the *range* gate re-opens the guard that killed the silhouette halo beside the
rear wheels; `lopsided`, the primary anti-silhouette term, is deliberately left
on `rEff`. Rollback if a hard-edged rectangle ever appears beside a rear tyre:
apply `rSurf` to `resp` only (still removes the artifact, but costs most of the
contact wedge, 2.06 → 0.35).

**Why it took so long, and the tooling change that follows from it.**
`main.ts` created the post chain as a local `const post` and never published it,
so **no probe could reach any Effect inside the composer**. Every ablation on
record could only toggle `q.ssao`, `renderer.shadowMap.enabled` or
`node.visible` — none of which touch `ContactOcclusionEffect`. That is how "not
shadows, not AO" was concluded while a full-strength contact-AO term was
painting the bands. `main.ts` now publishes `window.__post`.

Ruled out along the way, each by measurement, all still true: the road's
shading/texturing (a constant-colour road still bands), edge aliasing (survives
4× supersampling), every other subsystem, terrain punch-through, z-fighting, and
n8ao (faded to nothing beyond 25 m — unchanged).

**One invalid experiment to not repeat.** Raising `camera.near` appeared to cut
the artifact 39–49% and looked like proof of depth precision. It is an artefact
of the harness: `postprocessing`'s `EffectPass` copies camera settings on
*assignment* only, never per frame, so changing `camera.near` at runtime leaves
the effect's `cameraNear` uniform stale and every depth the shader decodes is
wrong. The sweep measured miscalibration, not precision. Do not "fix" this by
moving the near plane.
