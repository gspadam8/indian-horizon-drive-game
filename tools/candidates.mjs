/**
 * candidates.mjs — layouts under design, for `tools/circuitlab.mjs`.
 *
 * PLAIN DATA. Nothing here is imported by the game; `tools/circuitlab.mjs`
 * passes these arrays into the REAL `src/world/circuits.ts` schema through the
 * dev server, so the maths that judges them is the maths that will build them.
 *
 * A layout graduates from this file to `src/world/circuits.ts` when it clears
 * all nine limits plus the race-length and character checks; after that,
 * `--registered` re-reads it from the module and this copy is the DRAFT, not
 * the circuit. Do not fix a shipped circuit here.
 *
 * Lengths and radii are PRE-SCALE; real metres are ×1.42.
 *
 * ── FOUR THINGS THE DRAFTS GOT WRONG, RECORDED SO THE NEXT ONE DOESN'T ─────
 *
 * 1. A HAIRPIN HAS A MINIMUM RADIUS ON THIS ENGINE, AND IT IS NOT A TASTE
 *    JUDGEMENT. Limit 7 wants 120 m between non-adjacent runs; the two legs of
 *    a turn of angle A and radius R come closest at the tangent points, where
 *    they are 2·R·sin(A/2) apart. So R_real ≥ 60/sin(A/2) — about 61 m for
 *    anything from 120° to 180°, i.e. ~101 km/h at this car's 1.35 g. A 45 m
 *    Monaco hairpin cannot be built here: `projectPoint` would alias across it
 *    and progress, the AI and off-track detection would all break. Both new
 *    hairpins are authored at R 46 (65 m real, 130 m between the legs).
 *
 * 2. A FREE STRAIGHT'S LENGTH IS THE OTHER ELEMENTS' DISPLACEMENT, WITH A SIGN.
 *    With the two free straights perpendicular (heading 0 and heading 90), the
 *    2×2 solve degenerates to L0 = −Σz and L1 = −Σx over every OTHER element.
 *    So "make the main straight longer" is literally "make the rest of the lap
 *    travel further in −Z", and the cheapest lever is the length of whichever
 *    fixed straight runs closest to anti-parallel with it. The first draft
 *    asked for a 994 m main straight and got 264 m.
 *
 * 3. A 175° HAIRPIN IN THE MIDDLE OF THE LAP SPENDS THE RETURN LEG. Everything
 *    the layout gained running south is given back the moment it turns round,
 *    so the free straight it was meant to buy collapses. Put the direction
 *    reversal at the END of the return leg, not in the middle of it.
 *
 * 4. YOU CANNOT CHOOSE WHICH FREE STRAIGHT IS THE LONGER — BUT YOU CAN CHOOSE
 *    WHICH ONE THE GRID SITS ON. The solve decides both lengths, and on a plan
 *    that is wider than it is tall the cross-connector comes out longer than
 *    the intended main straight. Rather than fight it, ROTATE THE ELEMENT LIST
 *    so the longer one is element 0: Σangle, the free count, |det| and every
 *    solved length are invariant under rotation, and only the position of s = 0
 *    moves. Both new layouts are authored already rotated, which is why the
 *    night circuit's start/finish is on the 1235 m straight rather than the
 *    820 m one. The only thing rotation must respect is limit 9 — whatever ends
 *    up last needs ≥ 60 m of near-straight for the grid.
 */

/**
 * Layouts under design. EMPTY, because both new circuits shipped — they now
 * live in `src/world/circuits.ts` and `node tools/circuitlab.mjs` reads all
 * four from there. Keeping a second copy of a shipped element list here is how
 * a circuit and the thing that validates it start to disagree.
 *
 * To design a fifth, put it back:
 *
 *   export const CANDIDATES = [];
// The monte-carlo draft graduated to src/world/circuits.ts (CIRCUIT_MONTE_CARLO)
// after clearing all ten limits plus race length on this bench. Per the rule
// above, the draft copy was removed rather than left to drift.
