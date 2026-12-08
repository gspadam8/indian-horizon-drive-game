# Monte Carlo venue — current cross-subsystem contract

This document describes the current Monte Carlo street-venue seams. It supersedes
the original 2026-07-31 contract, whose first tunnel rule told Terrain to skip
grading under covered stations. That design was retired by the cut-and-cover
implementation because an unholed heightfield necessarily crossed the road at a
portal.

The authoritative circuit definition is `CIRCUIT_MONTE_CARLO` and its
`VENUE_STREET` profile in `src/world/circuits.ts`. The stable id is
`monte-carlo`; the element name `Tunnel` is load-bearing.

## Ownership

- Road and tunnel ranges: `src/world/RoadNetwork.ts`,
  `src/world/roadMaterial.ts`
- Terrain, harbour water, grading, and overburden:
  `src/world/Terrain.ts`, `src/world/terrainMaterial.ts`
- Bore, portals, buildings, harbour dressing, barriers, and luminaires:
  `src/world/Props.ts`
- Vegetation and planting suppression: `src/world/Scatter.ts`
- Light, atmosphere, exposure, and post effects: `src/render/Environment.ts`,
  `src/render/Sky.ts`, `src/render/PostFX.ts`
- Catalogue/integration/tooling: `src/world/circuits.ts`, `src/main.ts`, `tools/`

`src/core/types.ts` remains the shared contract. Venue-specific optional seams
may use structural presence checks where promoting them into that contract would
unnecessarily affect every layout.

## Current seams

### 1. Covered tunnel stations: RoadNetwork to Terrain and Props

On the street venue only, RoadNetwork identifies the element whose name is exactly
`Tunnel`. It marks corridor points within the built span with `covered: true` and
publishes built arc-length ranges through:

```ts
coveredRanges(): Array<{ s0: number; s1: number }>
```

The array is empty on layouts without a covered element. Consumers must presence-
check the method and handle an empty result.

`covered` no longer means “skip terrain grading.” It means that Terrain must:

1. snapshot the natural heightfield before corridor grading;
2. grade the road corridor continuously through the entire covered span;
3. keep excavation roughness from disturbing the overburden join;
4. mark the trench as authored ground so planting cannot occur inside the hill;
5. use the snapshot to build the separate overburden mesh described below.

### 2. Cut-and-cover overburden: Props to Terrain

The terrain heightfield cannot represent both a road trench and a hill above it.
The road therefore stays continuously clear in the heightfield, while Terrain
reconstructs the natural hill as a separate mesh over the bore.

Props owns the bore and portal envelope and supplies the sampled station sequence
and bore dimensions to Terrain's `buildOverburden(...)`. Terrain owns the mesh,
its material, natural-height snapshot, scene lifecycle, and disposal.

The overburden must:

- use the copied natural surface and Terrain material path so it joins the
  surrounding land coherently;
- remain above the bore envelope;
- taper and sink into the surrounding heightfield at its lateral edge;
- cap near the portal planes without forming a cliff or exposing the bore;
- exist only when a covered span exists.

### 3. Harbour water: Terrain to Props and Environment

Terrain owns the harbour landform, water meshes, and water material. It publishes:

```ts
seaLevelY: number | undefined
isHarbourWater(x: number, z: number): boolean
```

`seaLevelY` is undefined and `isHarbourWater` returns false away from a street
harbour venue. Props uses these values for quay edges, yachts, and harbour
furniture. Environment may use the sea level for atmospheric/exposure decisions.
All consumers must degrade safely when the seam is absent.

### 4. Tunnel luminaires: Props to Environment

Props publishes tunnel luminaires through the same emitter seam used by venue
floodlights. Monte Carlo has `floodAlwaysOn: true` but is not a night-floodlit
venue: it builds the tunnel luminaire chain rather than stadium masts.

Environment compiles the flood term when `floodlit || floodAlwaysOn`. When
`floodAlwaysOn` is set, the tunnel contribution is not gated off during daylight.
The luminaires use a warm tunnel-light tint and remain spatially bounded to the
bore/portal region.

### 5. Street-venue detection

Street-specific behaviour gates on:

```ts
getCircuitVenue().street === true
```

The field is optional and must be read defensively. `VenueProfile.style` remains
`circuit` intentionally, so existing circuit semantics—tarmac, corner kerbs,
continuous barriers, and suppression of rural dressing—still apply. Do not add a
new style meaning for street venues.

### 6. Barrier and bench offset

`VenueProfile.barrierOffset` is the distance from the tarmac edge to the barrier
face on a street venue. Props uses it for the wall line, and RoadNetwork uses the
street profile when choosing the minimum graded bench. Non-street expressions
must remain unchanged when the optional field is absent.

### 7. Geometry derivation

Do not hard-code world coordinates or a remembered `+X`/`-X` side for the sea,
hill, tunnel, quay, or harbour basin. The plan is recentered and may be reauthored.
Derive venue geometry from:

- the built road spline and `RoadSample.right`;
- named circuit elements and their built arc-length ranges;
- `coveredRanges()`;
- Terrain's harbour program and published sea level/water query.

The shared handedness rule is `right = cross(forward, up)`, which is local `-X`
when forward is local `+Z`.

## Invariance and lifecycle requirements

- All street/harbour branches must be inert when `venue.street !== true`.
- Covered-range and overburden work must be inert when no covered span exists.
- The incumbent non-street layouts must retain their established heightfield,
  corridor, road, and venue behaviour; use the relevant probe baselines when
  changing shared code.
- New materials must be registered with Environment and disposed by their owner.
- Repeated venue geometry must be instanced or batched where appropriate.
- Construction-time allocations are acceptable; per-frame hot paths remain
  allocation-free.
- `npm run typecheck` and `npm run build` must pass before handoff.

## Art direction

Monte Carlo is a golden-hour harbour street venue: marine haze and sea bounce,
cream/ochre/terracotta façades, balconies and awnings, a casino landmark, yachts,
palm-lined quay, tight sponsor-free barriers, and a warm tunnel wash. These are
directional goals, not geometry contracts. Physical continuity, clear portals,
readable driving space, and coherent material response take precedence over
adding more dressing.
