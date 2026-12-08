/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  Race — session lifecycle, lap & checkpoint tracking, timing, standings.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * PROGRESS IS ONE NUMBER
 *   Everything hangs off `u`, an *unwrapped* arc length: each frame we project
 *   the car onto the spline, take the shortest signed step from last frame's
 *   arc length (so crossing s = 0 in either direction is just a small delta),
 *   reject implausible jumps (a bad projection while three wheels are in a
 *   field, or a physics teleport), and accumulate. `u` is therefore continuous,
 *   monotone with real travel, and negative before the start line.
 *
 *   Checkpoints then need no crossing tests at all: checkpoint k of the current
 *   lap is cleared when `u ≥ lapBase + checkpoints[k]`, and *un*-cleared when
 *   `u` falls back below the previous one. Order is enforced for free, you
 *   cannot skip one by cutting a corner, and rejoining the track after a spin
 *   picks up exactly where you left off.
 *
 * THE START — `phase` is the authority, and nothing counts before GO
 *   `state.phase` is 'countdown' from `restart()` until the counter reaches zero
 *   and 'racing' from that frame on; every other subsystem gates on it, and it is
 *   the single flag that says whether the player is allowed to drive. Measured on
 *   the real circuit: 'countdown' holds for 3.000 s to the frame, then flips once.
 *
 *   USER BUG (b) — "I can move in the countdown even before the 'Go'." The phase
 *   was already correct; what leaked was the race RULE. Progress (`u`) was
 *   accumulated in every phase, so a car that moved before the lights banked the
 *   distance: measured, a 25 m/s jump start banked 75.0 m by GO, took the player
 *   from P8 on the grid to P1, and had checkpoint 1 fire 0.48 s into the race
 *   having been driven through during the countdown. `u` is now PINNED to the
 *   grid value for the whole countdown (see `gridU`), so the lap starts where the
 *   grid slot is, distance/lapProgress/standings stay at their grid values, and
 *   the checkpoint tracker — which only runs in 'racing'/'freeroam' anyway —
 *   cannot be handed a position it did not drive to. Rolling forward on the grid
 *   therefore gains a jumped start exactly nothing.
 *
 * TIMING
 *   Lap / last / best / total, three sector splits with personal bests, and a
 *   live delta against the best lap, interpolated between the checkpoint splits
 *   recorded on that lap. Sub-second numbers the HUD can render every frame.
 *   Lap and total time only run in 'racing' / 'freeroam' — never during the
 *   countdown.
 *
 * STANDINGS
 *   The player's own RacerProgress plus ctx.traffic.racers, sorted by total
 *   progress. The array is built once and sorted in place — no per-frame
 *   allocation. Positions are written back into the shared records so the
 *   traffic system and the minimap agree with the position board.
 *
 * NOTIFICATIONS
 *   Pushed into `state.events` as {text, sub, kind, at} for the HUD to render
 *   and expire: countdown, lap complete with delta, personal best, sector
 *   bests, overtakes in both directions, wrong way, off track, and the finish
 *   classification.
 */
import * as THREE from 'three';
import type { GameContext, IRace, RaceState, RacerProgress, RoadSample } from '../core/types';
import { clamp, damp, lerp } from '../core/types';
import { gridBack, gridSlot, PLAYER_GRID_SLOT } from './Traffic';
import { getCircuitInfo } from '../world/circuits';

/**
 * The frozen `RaceState` plus a few extras this system can prove. Anything
 * reading `ctx.race.state` as a plain `RaceState` is unaffected; the HUD can
 * widen to this to pick up the delta and the warning flags.
 */
export interface RaceStateEx extends RaceState {
  /** 'race' runs a countdown → laps → classification. 'freeroam' never ends. */
  mode: 'race' | 'freeroam';
  /** Heading against the road tangent for more than half a second. */
  wrongWay: boolean;
  /** All-four-wheels-in-anger off the tarmac. */
  offTrack: boolean;
  /** Seconds vs the best lap at this point on the lap. NaN until a best exists. */
  delta: number;
  /**
   * Signed lateral distance from the centreline, metres, measured along
   * `RoadSample.right` — see the HANDEDNESS block in src/core/types.ts. This is
   * `IRoadNetwork.projectPoint().lateral` passed straight through, so it agrees
   * with the road's own lateral axis by construction; off-track tests here use
   * `Math.abs`, which is handedness-free.
   */
  lateral: number;
  /** Checkpoints cleared this lap, and how many there are. */
  checkpoint: number;
  checkpointCount: number;
  /** Current lap's sector times (0 = not yet set), and the session bests. */
  sectors: number[];
  bestSectors: number[];
  lastSectors: number[];
  /** Gap in seconds to the car ahead / behind on the road (Infinity if none). */
  gapAhead: number;
  gapBehind: number;
  /** Total distance travelled since the lights, metres. Negative on the grid. */
  distance: number;
}

const SECTORS = 3;
/** How long a notification stays in `state.events` before we drop it. */
const EVENT_TTL = 5.0;
const MAX_EVENTS = 6;
/**
 * Once a teleport is confirmed, an arc-length step bigger than this also needs
 * the lap state re-derived (checkpoints, lap base). Below it, committing the
 * step to `u` is enough.
 */
const TELEPORT_MIN = 25;
/**
 * Floor for the metres-per-second used to turn a distance gap into a time gap.
 * The player's *instantaneous* speed is the wrong yardstick: at 40 km/h in a
 * hairpin it multiplies every gap on the board by three, which is how a
 * ten-second deficit printed as +0:30 the moment the driver slowed down.
 */
const GAP_REF_MIN = 22;

const _pos = new THREE.Vector3();

function fmtTime(t: number): string {
  if (!(t > 0) || !Number.isFinite(t)) return '--:--.---';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(3)}`;
}

function fmtDelta(d: number): string {
  if (!Number.isFinite(d)) return '';
  return `${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(3)}`;
}

export class Race implements IRace {
  readonly state: RaceStateEx = {
    phase: 'countdown',
    countdown: 3,
    lap: 1,
    totalLaps: 3,
    lapTime: 0,
    bestLapTime: 0,
    lastLapTime: 0,
    totalTime: 0,
    position: 1,
    racerCount: 1,
    lapProgress: 0,
    standings: [],
    events: [],
    mode: 'race',
    wrongWay: false,
    offTrack: false,
    delta: NaN,
    lateral: 0,
    checkpoint: 0,
    checkpointCount: 0,
    sectors: [0, 0, 0],
    bestSectors: [0, 0, 0],
    lastSectors: [0, 0, 0],
    gapAhead: Infinity,
    gapBehind: Infinity,
    distance: 0,
  };

  /** The player's entry in the standings — allocated once. */
  private me: RacerProgress = {
    name: 'YOU', progress: 0, lap: 1, position: 1, isPlayer: true,
    worldPosition: new THREE.Vector3(),
  };

  // progress tracking
  private s = 0;
  private prevS = 0;
  private u = 0;
  /**
   * The unwrapped progress of the player's grid slot — negative, because the grid
   * is behind the line. `u` is held here for the whole countdown so nothing can
   * be banked before GO; see "THE START" at the top of this file.
   */
  private gridU = 0;
  private lapBase = 0;
  private cp = 0;
  private cpCount = 0;
  private started = false;
  /** Last frame's world position, for telling a teleport from a bad projection. */
  private lastX = 0;
  private lastY = 0;
  private lastZ = 0;
  private hasLast = false;
  /** True when the current lap contains a teleport, so it cannot be timed. */
  private lapVoid = false;
  /** Smoothed pace used as the yardstick for time gaps, m/s. */
  private paceRef = 40;

  // timing
  private lapCpTimes: Float64Array = new Float64Array(1);
  private bestCpTimes: Float64Array = new Float64Array(1);
  private hasBest = false;
  private sectorStart = 0;

  // notification state
  private lastPosition = 1;
  private wrongTimer = 0;
  private offTimer = 0;
  private offCooldown = 0;
  private wrongCooldown = 0;
  private lastCountdownTick = 99;
  private settle = 0;

  private rs: RoadSample = {
    position: new THREE.Vector3(), tangent: new THREE.Vector3(), right: new THREE.Vector3(),
    halfWidth: 8, banking: 0, curvature: 0, distance: 0,
  };
  private proj = { s: 0, lateral: 0 };
  private grid = { back: 0, lateral: 0 };

  constructor(private ctx: GameContext) {
    const cps = ctx.road.checkpoints;
    this.cpCount = Math.max(1, cps.length);
    this.state.checkpointCount = this.cpCount;
    this.lapCpTimes = new Float64Array(this.cpCount + 1);
    this.bestCpTimes = new Float64Array(this.cpCount + 1);
    this.state.standings.push(this.me);

    // ── HOW LONG IS A RACE? THE CIRCUIT DECIDES, NOT THIS FILE.
    //
    // `totalLaps` was the literal 3 in the state initialiser above and nothing
    // ever called `setLaps`, so once there was a second circuit a race was
    // three laps of whatever length that circuit happened to be: 14.31 km on
    // the 4.77 km Club against 30.11 km on the 10.04 km Grand Prix, four and a
    // half minutes against seven, on the layout the menu marks as the harder
    // of the two. Nobody wrote that rule; it was the absence of one.
    //
    // The lap count now comes from `CircuitInfo.laps`, which is authored beside
    // `lengthKm` and `corners` and documented there — including WHY it is
    // scaled by race duration rather than by distance. Read once, here, because
    // the circuit cannot change without rebuilding the world (Terrain, Scatter
    // and Props are all shaped around the road corridor), so there is no later
    // moment at which this could become stale.
    //
    // `getCircuitInfo()` with no argument returns the current selection — the
    // same selection `RoadNetwork` read in its own constructor a few lines
    // earlier in main's boot order — and it always returns a valid entry, so
    // there is no failure mode here beyond the clamp inside `setLaps`.
    this.setLaps(getCircuitInfo().laps);
  }

  // ══════════════════════════════════════════════════ public control

  /** Full reset: grid, countdown, timers, standings. Called by main at boot. */
  restart(): void {
    const st = this.state;
    st.phase = st.mode === 'freeroam' ? 'freeroam' : 'countdown';
    st.countdown = st.mode === 'freeroam' ? 0 : 3;
    st.lap = 1;
    st.lapTime = 0;
    st.lastLapTime = 0;
    st.bestLapTime = 0;
    st.totalTime = 0;
    st.lapProgress = 0;
    st.position = 1;
    st.delta = NaN;
    st.wrongWay = false;
    st.offTrack = false;
    st.checkpoint = 0;
    st.gapAhead = Infinity;
    st.gapBehind = Infinity;
    st.distance = 0;
    for (let i = 0; i < SECTORS; i++) {
      st.sectors[i] = 0;
      st.bestSectors[i] = 0;
      st.lastSectors[i] = 0;
    }
    st.events.length = 0;

    this.cp = 0;
    this.lapBase = 0;
    this.hasBest = false;
    this.sectorStart = 0;
    this.wrongTimer = 0;
    this.offTimer = 0;
    this.offCooldown = 0;
    this.wrongCooldown = 0;
    this.lastCountdownTick = 99;
    this.started = false;
    this.settle = 0.6;
    this.lapVoid = false;
    this.paceRef = 40;
    this.hasLast = false;
    this.lapCpTimes.fill(0);
    this.bestCpTimes.fill(0);

    // rivals first, so their grid slots exist before we take ours
    const traffic = this.ctx.traffic as unknown as { resetGrid?: (slot: number) => void } | undefined;
    if (traffic && traffic.resetGrid) traffic.resetGrid(PLAYER_GRID_SLOT);

    // ── place the player on the grid
    //
    // BUG 8 (user: "at the start … I cannot see anything and I actually see parts
    // of the other cars floating in front of me"). `PLAYER_GRID_SLOT` is now the
    // LAST slot on the grid, so every rival is ahead and the volume the chase
    // camera stands in is empty road. The reasoning and the measured clearances
    // are documented on `PLAYER_GRID_SLOT` in Traffic.ts; nothing changes here
    // except which slot we ask for, because this code was always slot-driven.
    //
    // HANDEDNESS + GRID. `GridSlot.lateral` is measured along `RoadSample.right`,
    // so this line follows the road's lateral axis automatically and the player
    // lands on the same side of the road as the rival cars whichever way that
    // vector points. What is NOT automatic is the magnitude: the lateral now
    // comes from the half-width at this slot's own arc length, because the
    // circuit was re-authored down to a 3.15–4.30 m half-width and the old fixed
    // ±2.7 m put the player's outer flank on the tarmac edge and a metre outside
    // the painted grid box — the "boxed in at the start" in the user's shot. So
    // sample FIRST, then ask for the slot.
    const road = this.ctx.road;
    const L = road.length;
    const s0 = ((-gridBack(PLAYER_GRID_SLOT) % L) + L) % L;
    road.sampleAt(s0, this.rs);
    gridSlot(PLAYER_GRID_SLOT, this.rs.halfWidth, this.grid);
    // `reset` wants the ground contact point, not a raised one.
    _pos.copy(this.rs.position).addScaledVector(this.rs.right, this.grid.lateral);
    this.ctx.physics.reset(_pos, Math.atan2(this.rs.tangent.x, this.rs.tangent.z));

    this.s = s0;
    this.prevS = s0;
    this.u = -this.grid.back;
    this.gridU = this.u;
    this.me.progress = this.u;
    this.me.lap = 1;
    this.me.position = 1;
    this.me.worldPosition.copy(_pos);
    this.lastPosition = 1;
    this.syncStandings();
    this.lastPosition = this.state.position;
  }

  /** Switch session type. Restarts. */
  setMode(mode: 'race' | 'freeroam'): void {
    this.state.mode = mode;
    this.restart();
  }

  /**
   * Set the race distance in laps. Called from the constructor with the
   * selected circuit's own figure — see the block there. Kept public because a
   * session type (a quick race, a longer one) is a legitimate future caller;
   * it stopped being dead code the moment there was a second circuit.
   */
  setLaps(n: number): void {
    this.state.totalLaps = Math.max(1, Math.round(n));
  }

  // ══════════════════════════════════════════════════ frame

  update(dt: number, ctx: GameContext): void {
    const st = this.state;
    const step = Math.min(Math.max(dt, 0), 0.1);
    const L = ctx.road.length;
    if (this.settle > 0) this.settle -= step;

    // ── 1. where are we on the ribbon
    const p = ctx.physics.position;
    const pr = ctx.road.projectPoint(p.x, p.z);
    this.proj.s = pr.s;
    this.proj.lateral = pr.lateral;
    ctx.road.sampleAt(this.proj.s, this.rs);

    const speed = ctx.physics.telemetry.speedAbs;
    let d = this.proj.s - this.prevS;
    if (d > L * 0.5) d -= L;
    if (d < -L * 0.5) d += L;
    // reject nonsense: a projection that jumps further than we could have gone
    const maxStep = speed * step * 3 + 4;
    // Two very different things produce a big arc-length step. One is a bad
    // projection — the nearest-point search snapping to another lobe of a
    // hairpin, or to a stretch of road that happens to pass within a cell of
    // this one — where the CAR has not moved at all. The other is a genuine
    // teleport: a session reset, a rejoin, or the capture harness re-seating the
    // car between shots. Telling them apart by the size of the step is
    // impossible; telling them apart by whether the car moved through space is
    // trivial, so that is what we do.
    //
    // Rejecting both (what this used to do) is what produced the nonsense on
    // screen: after any re-seat, `u` was permanently decoupled from where the
    // car actually was, so lap progress, distance remaining, the delta and every
    // gap on the board described a position the car had left minutes earlier.
    let teleported = false;
    if (Math.abs(d) > maxStep) {
      const v = ctx.physics.velocity;
      const reach = Math.max(speed, Math.hypot(v.x, v.y, v.z)) * step * 3 + 8;
      const moved = Math.hypot(p.x - this.lastX, p.y - this.lastY, p.z - this.lastZ);
      if (this.hasLast && moved > reach) teleported = Math.abs(d) > TELEPORT_MIN;
      else d = 0;                       // projection noise: the car is still here
    }
    this.lastX = p.x; this.lastY = p.y; this.lastZ = p.z;
    this.hasLast = true;
    this.prevS = this.proj.s;
    this.s = this.proj.s;
    this.u += d;
    // ── 1b. THE START RULE. Nothing counts before the lights (see "THE START").
    // The projection bookkeeping above still runs every frame — `prevS` has to
    // stay live or the first racing frame would inherit the whole countdown as
    // one step — but the progress counter itself is pinned to the grid slot, so
    // a car that rolls or is driven before GO banks no distance, no lap
    // progress, no places on the board and no checkpoints. The lap state is the
    // grid's by construction here, so a teleport has nothing to re-anchor.
    if (st.phase === 'countdown') {
      this.u = this.gridU;
      this.lapBase = 0;
      this.cp = 0;
      teleported = false;
    }
    if (teleported) this.reanchor(ctx, L);

    // ~2 s pace average, floored, for the gap column (see syncStandings)
    this.paceRef = damp(this.paceRef, Math.max(speed, GAP_REF_MIN), 0.5, step);

    st.lateral = this.proj.lateral;
    st.distance = this.u;
    this.me.progress = this.u;
    this.me.worldPosition.copy(p);

    // ── 2. phase machine
    if (st.phase === 'countdown') {
      st.countdown -= step;
      const tick = Math.max(0, Math.ceil(st.countdown));
      if (tick > 0 && tick !== this.lastCountdownTick) {
        this.lastCountdownTick = tick;
        ctx.events.emit('countdown', tick);
        this.notify(String(tick), undefined, 'info');
      }
      if (st.countdown <= 0) {
        st.phase = 'racing';
        st.countdown = 0;
        this.started = true;
        this.settle = 1.2;      // let the launch shake out before calling places
        ctx.events.emit('countdown', 0);
        this.notify('GO!', `${st.totalLaps} lap${st.totalLaps === 1 ? '' : 's'} · ${st.racerCount} cars`, 'good');
      }
    } else if (st.phase === 'racing') {
      st.lapTime += step;
      st.totalTime += step;
    } else if (st.phase === 'freeroam') {
      st.lapTime += step;
      st.totalTime += step;
      this.started = true;
    }

    // ── 3. checkpoints and laps
    if (st.phase === 'racing' || st.phase === 'freeroam') this.trackCheckpoints(ctx, L);

    st.lapProgress = clamp((this.u - this.lapBase) / L, 0, 1);
    st.checkpoint = this.cp;
    this.me.lap = st.lap;

    // ── 4. live delta against the best lap
    st.delta = this.hasBest ? st.lapTime - this.bestAtProgress(L) : NaN;

    // ── 5. standings, positions, gaps
    this.syncStandings();

    // ── 6. warnings
    this.trackWarnings(ctx, step, speed);

    // ── 7. expire notifications
    const evs = st.events;
    while (evs.length && ctx.time - evs[0].at > EVENT_TTL) evs.shift();
    while (evs.length > MAX_EVENTS) evs.shift();
  }

  // ══════════════════════════════════════════════════ internals

  /**
   * The car has been moved, not driven. `u` has just taken the jump, so bring
   * the rest of the lap state with it: re-base the lap so we are inside it,
   * re-derive which checkpoints that position has passed *silently* (no split
   * times, no checkpoint events — none of them were driven), and mark the lap
   * untimeable so a teleport can never set a best lap or a sector record.
   */
  private reanchor(ctx: GameContext, L: number): void {
    const st = this.state;
    const cps = ctx.road.checkpoints;
    let inLap = this.u - this.lapBase;
    if (inLap < 0 || inLap >= L) {
      this.lapBase = this.u - (((inLap % L) + L) % L);
      inLap = this.u - this.lapBase;
    }
    let k = 0;
    while (k < this.cpCount && cps[k] <= inLap) k++;
    this.cp = k;
    this.lapCpTimes.fill(0);
    this.lapVoid = true;
    this.sectorStart = st.lapTime;
    for (let i = 0; i < SECTORS; i++) st.sectors[i] = 0;
    st.delta = NaN;
    // and do not shout about the places that changed while we were in the air
    this.settle = Math.max(this.settle, 1.0);
    this.offTimer = 0;
    this.wrongTimer = 0;
  }

  private trackCheckpoints(ctx: GameContext, L: number): void {
    const st = this.state;
    const cps = ctx.road.checkpoints;
    const n = this.cpCount;

    // reversed back past the last one? give it back.
    while (this.cp > 0 && this.u < this.lapBase + cps[this.cp - 1] - 1) {
      this.cp--;
      this.lapCpTimes[this.cp] = 0;
    }

    // cleared the next one?
    while (this.cp < n && this.u >= this.lapBase + cps[this.cp]) {
      const idx = this.cp;
      this.lapCpTimes[idx] = st.lapTime;
      this.cp++;
      ctx.events.emit('checkpoint', { index: idx, of: n, s: cps[idx], time: st.lapTime, lap: st.lap });
      this.checkSector(idx, n);
    }

    // crossed the line?
    if (this.u >= this.lapBase + L) {
      // only count it if the lap was actually driven through every checkpoint
      if (this.cp >= n) {
        this.completeLap(ctx, L);
      } else {
        // shouldn't be reachable — u is continuous — but never wedge the race
        this.lapBase += L;
        this.cp = 0;
      }
    }
  }

  /**
   * Sectors close on checkpoints round(n/3) and round(2n/3) — thirds of the
   * lap, near enough — and the last one closes on the line (see completeLap).
   */
  private checkSector(cpIndex: number, n: number): void {
    const per = n / SECTORS;
    for (let k = 0; k < SECTORS - 1; k++) {
      if (cpIndex === Math.round((k + 1) * per)) {
        this.closeSector(k, this.state.lapTime);
        return;
      }
    }
  }

  private closeSector(sector: number, at: number): void {
    const st = this.state;
    const t = at - this.sectorStart;
    if (t <= 0 || this.lapVoid) return;
    this.sectorStart = at;
    st.sectors[sector] = t;
    const best = st.bestSectors[sector];
    if (best === 0 || t < best) {
      st.bestSectors[sector] = t;
      if (best > 0) {
        this.notify(`SECTOR ${sector + 1}`, `${t.toFixed(3)}  ${fmtDelta(t - best)}`, 'good');
      }
    }
  }

  private completeLap(ctx: GameContext, L: number): void {
    const st = this.state;
    this.closeSector(SECTORS - 1, st.lapTime);
    // A lap that contains a teleport is not a lap time. It still counts as a
    // lap — the car has been round — but it cannot be a personal best and it
    // must not overwrite LAST, or the timing panel reports a number nobody drove.
    const voided = this.lapVoid;
    const time = voided ? 0 : st.lapTime;
    const prevBest = st.bestLapTime;
    if (!voided) {
      st.lastLapTime = time;
      this.lapCpTimes[this.cpCount] = time;
      for (let i = 0; i < SECTORS; i++) st.lastSectors[i] = st.sectors[i];
    }

    const isBest = time > 0 && (prevBest === 0 || time < prevBest);
    if (isBest) {
      st.bestLapTime = time;
      this.bestCpTimes.set(this.lapCpTimes);
      this.hasBest = true;
    }

    ctx.events.emit('lap', { lap: st.lap, time, best: st.bestLapTime, isBest });

    const finished = st.mode === 'race' && st.lap >= st.totalLaps;
    if (finished) {
      st.phase = 'finished';
      const pos = st.position;
      ctx.events.emit('finish', {
        position: pos, total: st.totalTime, best: st.bestLapTime, racers: st.racerCount,
      });
      this.notify(
        pos === 1 ? 'WINNER' : `FINISHED P${pos}`,
        `${ordinal(pos)} of ${st.racerCount} · ${fmtTime(st.totalTime)} · best ${fmtTime(st.bestLapTime)}`,
        pos <= 3 ? 'good' : 'info',
      );
    } else {
      st.lap++;
      if (voided) {
        this.notify(
          st.mode === 'freeroam' ? `LAP ${st.lap}` : `LAP ${st.lap}/${st.totalLaps}`,
          'lap not timed',
          'info',
        );
      } else if (isBest && prevBest > 0) {
        this.notify('NEW BEST LAP', `${fmtTime(time)}  ${fmtDelta(time - prevBest)}`, 'good');
      } else {
        this.notify(
          st.mode === 'freeroam' ? `LAP ${st.lap}` : `LAP ${st.lap}/${st.totalLaps}`,
          prevBest > 0 ? `${fmtTime(time)}  ${fmtDelta(time - prevBest)}` : fmtTime(time),
          isBest ? 'good' : 'info',
        );
      }
    }

    st.lapTime = 0;
    this.sectorStart = 0;
    this.lapVoid = false;
    this.lapBase += L;
    this.cp = 0;
    this.lapCpTimes.fill(0);
    for (let i = 0; i < SECTORS; i++) st.sectors[i] = 0;
  }

  /** Best-lap time at the current point on the lap, interpolated between splits. */
  private bestAtProgress(L: number): number {
    const cps = this.ctx.road.checkpoints;
    const n = this.cpCount;
    const inLap = clamp(this.u - this.lapBase, 0, L);
    const i = clamp(this.cp, 0, n);
    const s0 = i === 0 ? 0 : cps[i - 1];
    const s1 = i >= n ? L : cps[i];
    const f = s1 > s0 ? clamp((inLap - s0) / (s1 - s0), 0, 1) : 0;
    const t0 = i === 0 ? 0 : this.bestCpTimes[i - 1];
    const t1 = i >= n ? this.bestCpTimes[n] : this.bestCpTimes[i];
    if (t1 <= 0) return t0;
    return lerp(t0, t1, f);
  }

  private syncStandings(): void {
    const st = this.state;
    const rivals = this.ctx.traffic ? this.ctx.traffic.racers : null;
    const want = 1 + (rivals ? rivals.length : 0);
    if (st.standings.length !== want) {
      st.standings.length = 0;
      st.standings.push(this.me);
      if (rivals) for (let i = 0; i < rivals.length; i++) st.standings.push(rivals[i]);
    }
    st.racerCount = st.standings.length;

    st.standings.sort(byProgress);

    let mine = 0;
    for (let i = 0; i < st.standings.length; i++) {
      const r = st.standings[i];
      r.position = i + 1;
      if (r.isPlayer) mine = i;
    }
    st.position = mine + 1;

    // Gaps in seconds. The yardstick is a *smoothed* pace with a hard floor, not
    // the instantaneous speed: converting a fixed distance with a number that
    // swings between 8 and 60 m/s makes the whole column breathe by a factor of
    // seven every corner, and reads worst exactly when the driver is slowest.
    const ref = Math.max(GAP_REF_MIN, this.paceRef);
    st.gapAhead = mine > 0 ? (st.standings[mine - 1].progress - this.me.progress) / ref : Infinity;
    st.gapBehind = mine < st.standings.length - 1
      ? (this.me.progress - st.standings[mine + 1].progress) / ref
      : Infinity;

    // position changes — worth shouting about
    if (this.started && this.settle <= 0 && st.position !== this.lastPosition) {
      const gained = st.position < this.lastPosition;
      const other = gained
        ? st.standings[Math.min(st.standings.length - 1, mine + 1)]
        : st.standings[Math.max(0, mine - 1)];
      const who = other && !other.isPlayer ? other.name : 'a rival';
      this.notify(
        `P${st.position}`,
        gained ? `passed ${who}` : `${who} got by`,
        gained ? 'good' : 'bad',
      );
      this.lastPosition = st.position;
    }
  }

  private trackWarnings(ctx: GameContext, dt: number, speed: number): void {
    const st = this.state;
    if (this.offCooldown > 0) this.offCooldown -= dt;
    if (this.wrongCooldown > 0) this.wrongCooldown -= dt;

    // wrong way: velocity against the tangent
    const v = ctx.physics.velocity;
    const along = v.x * this.rs.tangent.x + v.z * this.rs.tangent.z;
    if (speed > 4 && along < -2) this.wrongTimer += dt;
    else this.wrongTimer = Math.max(0, this.wrongTimer - dt * 2.5);
    const wrong = this.wrongTimer > 0.5;
    if (wrong && !st.wrongWay && this.wrongCooldown <= 0) {
      this.notify('WRONG WAY', 'turn around', 'bad');
      this.wrongCooldown = 6;
    }
    st.wrongWay = wrong;

    // off track: outside the tarmac, at speed, for long enough to mean it
    const out = Math.abs(this.proj.lateral) - this.rs.halfWidth;
    if (out > 0.4 && speed > 8) this.offTimer += dt;
    else this.offTimer = Math.max(0, this.offTimer - dt * 2);
    const off = this.offTimer > 0.45;
    if (off && !st.offTrack && this.offCooldown <= 0 && st.phase !== 'finished') {
      this.notify('OFF TRACK', out > 4 ? 'find your way back' : 'watch the limits', 'bad');
      this.offCooldown = 5;
    }
    st.offTrack = off;
  }

  private notify(text: string, sub: string | undefined, kind: 'good' | 'bad' | 'info'): void {
    const evs = this.state.events;
    evs.push({ text, sub, kind, at: this.ctx.time });
    while (evs.length > MAX_EVENTS) evs.shift();
  }

  dispose(): void {
    this.state.standings.length = 0;
    this.state.events.length = 0;
  }
}

function byProgress(a: RacerProgress, b: RacerProgress): number {
  return b.progress - a.progress;
}

function ordinal(n: number): string {
  const t = n % 100;
  if (t >= 11 && t <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}
