/**
 * sprintRace.ts — the rules of a sprint run, as plain logic.
 *
 * Confirmed rules (SPRINT_RULES.md):
 *  1. 3-2-1 countdown from the grid, then the clock starts on "go".
 *  2. The run ends when the player crosses the finish line.
 *  3. No rival cars: the player races the clock.
 *  4. Result = total time from "go" to the finish, with sector times. The best time
 *     for each road is kept.
 *  5. Off the tarmac or the wrong way: the car is reset to the road and no time is added.
 *  6. No restart: the player must finish each run.
 *
 * Pure logic with no rendering, so it can be tested in Node and wired into the game later.
 * Free roam is not handled here (it has no timer).
 */

export type SprintPhase = 'grid' | 'running' | 'finished';

export interface SprintSplits {
  sector1: number;
  sector2: number;
  sector3: number;
}

export interface SprintResult {
  total: number;
  splits: SprintSplits;
  newBest: boolean;
}

export interface SprintFrame {
  /** Distance along the road (metres) from the path's projection of the car. */
  s: number;
  /** Signed lateral offset from the centreline (metres). */
  lateral: number;
  /** Half-width of the tarmac at the car (metres). */
  halfWidth: number;
  /** Heading relative to the road: true if the car is facing against the direction of travel. */
  wrongWay: boolean;
}

export interface SprintFrameResult {
  phase: SprintPhase;
  /** Seconds left in the countdown (grid), otherwise 0. */
  countdown: number;
  /** Elapsed run time in seconds (0 until "go"). */
  elapsed: number;
  /** True for the single frame where the car must be reset to the road. */
  resetToRoad: boolean;
  /** Result, set on the frame the run finishes. */
  result: SprintResult | null;
}

const COUNTDOWN_SECONDS = 3;
/** The finish line sits this close to the end of the road (metres). */
const FINISH_TOLERANCE = 1;

export class SprintRace {
  readonly length: number;
  private phase: SprintPhase = 'grid';
  private countdownLeft = COUNTDOWN_SECONDS;
  private elapsed = 0;
  private sectorStarts: number[];       // elapsed time when each sector was passed
  private sectorEnds: number[] = [];    // elapsed time when each sector was completed
  private lastS = 0;
  private best: number | null;
  private offTrack = false;             // true while the car is off the tarmac

  /**
   * @param length       road length, metres
   * @param bestTime     best time for this road so far, seconds (null if none)
   */
  constructor(length: number, bestTime: number | null = null) {
    this.length = length;
    this.best = bestTime;
    this.sectorStarts = [0];
  }

  /** Best time for this road, seconds (null until a run is finished). */
  get bestTime(): number | null { return this.best; }

  /**
   * Advance one frame.
   * @param dt     seconds since the last frame
   * @param frame  the car's position on the road
   */
  update(dt: number, frame: SprintFrame): SprintFrameResult {
    const out: SprintFrameResult = {
      phase: this.phase, countdown: 0, elapsed: 0, resetToRoad: false, result: null,
    };

    if (this.phase === 'finished') {
      out.phase = 'finished';
      return out;
    }

    if (this.phase === 'grid') {
      this.countdownLeft -= dt;
      if (this.countdownLeft <= 0) {
        this.phase = 'running';
        this.elapsed = 0;
        this.lastS = frame.s;
      }
      out.phase = this.phase;
      out.countdown = Math.max(0, this.countdownLeft);
      return out;
    }

    // running
    this.elapsed += dt;

    // Off the tarmac or the wrong way: reset the car, add no time (rule 5).
    const off = Math.abs(frame.lateral) > frame.halfWidth;
    if (off || frame.wrongWay) {
      if (!this.offTrack) out.resetToRoad = true;   // reset once per excursion
      this.offTrack = true;
    } else {
      this.offTrack = false;
    }

    // Sector boundaries at one third and two thirds of the road.
    const third = this.length / 3;
    if (this.sectorEnds.length === 0 && frame.s >= third) this.sectorEnds.push(this.elapsed);
    if (this.sectorEnds.length === 1 && frame.s >= 2 * third) this.sectorEnds.push(this.elapsed);

    // Finish: the car has reached the end of the road.
    if (frame.s >= this.length - FINISH_TOLERANCE) {
      this.phase = 'finished';
      const splits = this.computeSplits();
      const total = this.elapsed;
      const newBest = this.best === null || total < this.best;
      if (newBest) this.best = total;
      out.result = { total, splits, newBest };
    }

    this.lastS = frame.s;
    out.phase = this.phase;
    out.elapsed = this.elapsed;
    return out;
  }

  private computeSplits(): SprintSplits {
    const end1 = this.sectorEnds[0] ?? this.elapsed / 3;
    const end2 = this.sectorEnds[1] ?? (2 * this.elapsed) / 3;
    return {
      sector1: end1,
      sector2: end2 - end1,
      sector3: this.elapsed - end2,
    };
  }
}
