/**
 * Input — keyboard, gamepad and touch, normalised into a single `InputState`.
 *
 * Design notes
 * ────────────
 * 1. **`update(dt)` is the only place that writes `state`.** Everything else
 *    (event handlers, gamepad polling, touch tracking) writes *private* fields.
 *    The capture harness wraps `update()` and overwrites `state.steer/throttle/
 *    brake/handbrake` afterwards, so nothing in here may read `state` back as
 *    if it were authoritative — the filters keep their own accumulators.
 *
 * 2. **Analogue steering from digital keys.** A raw 0/1 key makes a car
 *    undriveable: the tyres get a step input and the chassis never settles.
 *    So a key press drives a *rate-limited ramp* whose slew rate falls with
 *    speed (quick at parking speeds, slow and deliberate at 250 km/h), release
 *    snaps back to centre faster than it ramps in, reversal is faster still
 *    (counter-steer must be immediate), the maximum magnitude is speed-scaled,
 *    and the whole thing goes through a one-pole so the ramp corners are
 *    rounded rather than kinked. Gamepad sticks bypass the ramp and only get
 *    the one-pole.
 *
 *    **The filter is the keyboard half of the driving assists.** On a wheel or
 *    a stick the assist level is about traction and stability control; on a
 *    keyboard, where the only steering signal available is a bit, the *filter*
 *    is what decides whether the car is drivable at all. So the whole profile
 *    (slew rate, release rate, speed-sensitive travel limit, one-pole, dead
 *    band, auto-centring) is switched by `ctx.physics.assistLevel`:
 *      • casual     — slow smooth ramp-in, very fast release, strongly reduced
 *                     travel at speed, a small dead band so a tap does nothing,
 *                     firm auto-centring;
 *      • sport      — the numbers this file has always shipped, plus a gentle
 *                     auto-centring;
 *      • simulation — near-raw: fast ramp, full travel, almost no smoothing,
 *                     no dead band, no auto-centring.
 *    `assistLevel` is NOT in the frozen contract, so it is read defensively off
 *    the same read-only global probe as the speed feed and re-read every tick
 *    (the HUD can switch it live). Absent → casual, matching the project-wide
 *    default: a first-time player on a keyboard is the common case.
 *
 *    **Sign.** `state.steer` is a *semantic* signal, not an axis: positive means
 *    "the driver's right" = `cross(forward, up)` (see the HANDEDNESS block in
 *    types.ts). D / ArrowRight therefore emit POSITIVE and A / ArrowLeft emit
 *    NEGATIVE, and that stays true whatever the world's handedness turns out to
 *    be. The reversed-steering bug is a world-space defect in the producers of
 *    the lateral axis; negating it here would mirror the keys onto a mirrored
 *    world and hide it. Do not "fix" it in this file.
 *
 * 3. **Momentary edge detection.** `gearUp/gearDown/resetCar/changeCamera/
 *    toggleUI/horn` are latched: one physical press publishes the flag `true`
 *    for exactly one consumer read, then clears — even though `update()` runs
 *    at the fixed 120 Hz step while some consumers (camera rig, HUD) only read
 *    once per rendered frame. Two different scopes are needed:
 *      • physics-scoped (gear, reset) — consumed by `physics.step()` in the very
 *        same fixed tick, so the flag lives for exactly one `update()` call;
 *      • frame-scoped (camera, UI, horn) — consumed during the render pass, so
 *        the flag must survive every fixed tick of the current animation frame
 *        and is retired when the display frame counter advances.
 *    The display-frame counter is a private rAF tick; it never touches `state`.
 *
 * 4. Losing window focus clears every held key — otherwise alt-tabbing leaves
 *    the car pinned at full throttle.
 */
import type { IInput, InputState } from './types';
import { clamp, damp, lerp, smoothstep } from './types';

// ───────────────────────────────────────────────────────────── tuning

/** Mirrors the physics owner's `setAssistLevel()` argument. */
type AssistLevel = 'novice' | 'casual' | 'sport' | 'simulation';

/**
 * One steering-filter profile. Every field is per-assist-level because on a
 * keyboard the filter *is* the assist.
 */
interface SteerProfile {
  /** Slew rate (units/s) of the ramp at a standstill and at high speed. */
  rateLow: number;
  rateHigh: number;
  /** Speed window (m/s) over which slew rate and travel limit tighten. */
  speedLo: number;
  speedHi: number;
  /** Return-to-centre and reversal rates, as multiples of the ramp-in rate. */
  releaseMul: number;
  reverseMul: number;
  /** Steering travel still available at `speedHi` (1 = full lock). */
  maxHigh: number;
  /** One-pole that rounds the ramp corners; higher = crisper. */
  smooth: number;
  /**
   * The same one-pole while returning to centre. Separate because a soft
   * ramp-in and a fast release are both wanted in casual, and a single rate
   * cannot do both: the one-pole's own tail, not the ramp, is what decides how
   * long the last few percent of lock hangs around.
   */
  smoothOut: number;
  /**
   * Output dead band. A soft gate, not a hard clip: below `deadBand` nothing
   * comes out, above `DEAD_BAND_WIDTH ×` it the signal is untouched, so a stab
   * of the key cannot upset the car but real steering keeps its full range.
   * Keep it small — casual only has 0.30 of travel left at speed, so the gate's
   * whole skirt has to fit inside a fraction of that or a deliberate lane
   * correction gets swallowed too (measured: at 0.055 a 150 ms press at
   * 160 km/h produced 0.02, which reads as unresponsive).
   */
  deadBand: number;
  /**
   * Auto-centring pull (1/s) with no steer key held, at a standstill. Scaled up
   * with speed the way self-aligning torque is, and applied on top of the linear
   * release ramp so the last few percent of lock bleeds off instead of hanging.
   */
  centre: number;
}

/**
 * SPORT is exactly what this file shipped before the assist work (rate 3.9/1.45
 * over 6–62 m/s, release ×3.4, reversal ×2.1, travel → 0.55, one-pole 26) plus
 * a deliberately gentle 1.5/s centring term. CASUAL takes ~40% off the ramp
 * rate, roughly doubles the absolute release rate, pulls high-speed travel down
 * to 0.30 and closes the speed window earlier (46 m/s, not 62), and adds the
 * dead band. SIMULATION is near-raw.
 *
 * Measured with the headless rig (120 Hz, full-lock press then release):
 *   speed  level       steady  t→90%   |steer| 50 ms after release
 *    0     casual      1.00    0.43 s   0.23
 *    0     sport       1.00    0.27 s   0.57
 *    0     simulation  1.00    0.07 s   0.06
 *   45     casual      0.30    0.36 s   0.00
 *   45     sport       0.65    0.33 s   0.40
 *   45     simulation  1.00    0.08 s   0.12
 */
const STEER_PROFILES: { readonly [K in AssistLevel]: SteerProfile } = {
  /**
   * NOVICE. The important number here is `maxHigh`.
   *
   * Casual leaves only 0.30 of steering travel at speed, and that filter sits on
   * TOP of the physics understeer limit — so a beginner reporting "it will not
   * turn at high speed" is being refused by two independent systems at once.
   * This gives back most of the travel (0.52) while keeping the slow ramp, the
   * fast release and the dead band that are what make digital keys drivable at
   * all. Handing back lock is only safe because the physics side of this level
   * carries the grip and the stability moment to use it — see ASSIST_PRESETS
   * .novice in VehiclePhysics.ts. Do not raise `maxHigh` here without them.
   */
  novice: {
    // Ramp and one-pole both raised hard: at 2.6/15 the rack needed ~1.55 s to
    // wind on at speed and the car felt like it ignored the key ("it takes a
    // while until the car actually turns"). Casual gets away with a slow filter
    // because it is the only thing standing between a digital key and a spin;
    // Novice has grip, a rear grip bias, a soft tyre limit, TC and the stability
    // moment doing that job, so the filter can stop being a second brake on
    // response — it is the CAR that is forgiving, not the rack. Release stays
    // fast and the dead band stays, which is what keeps keys from twitching it.
    rateLow: 5.4, rateHigh: 2.5, speedLo: 4, speedHi: 52,
    releaseMul: 6.5, reverseMul: 3.2, maxHigh: 0.52, smooth: 26, smoothOut: 34,
    deadBand: 0.03, centre: 7,
  },
  casual: {
    rateLow: 2.45, rateHigh: 0.95, speedLo: 4, speedHi: 46,
    // The multipliers are relative to a ramp rate that is already ~40% below
    // sport's, so they have to be larger to make the *absolute* release faster:
    // 2.45 × 11 = 27/s against sport's 3.9 × 3.4 = 13.3/s at a standstill.
    releaseMul: 11, reverseMul: 4.5, maxHigh: 0.3, smooth: 15, smoothOut: 34,
    deadBand: 0.025, centre: 6.5,
  },
  sport: {
    rateLow: 3.9, rateHigh: 1.45, speedLo: 6, speedHi: 62,
    releaseMul: 3.4, reverseMul: 2.1, maxHigh: 0.55, smooth: 26, smoothOut: 26,
    deadBand: 0, centre: 1.5,
  },
  simulation: {
    rateLow: 14, rateHigh: 11, speedLo: 6, speedHi: 62,
    releaseMul: 1.5, reverseMul: 1.5, maxHigh: 1, smooth: 90, smoothOut: 90,
    deadBand: 0, centre: 0,
  },
};
/** Upper edge of the dead-band skirt, as a multiple of `deadBand`. */
const DEAD_BAND_WIDTH = 2.5;
/** Used until (or unless) physics publishes an assist level. */
const DEFAULT_ASSIST: AssistLevel = 'casual';
/** Same one-pole, for analogue sticks — just enough to kill the polling steps. */
const STEER_SMOOTH_PAD = 42;

const PEDAL_RATE_ON = 7.5;
const PEDAL_RATE_OFF = 11;

const PAD_DEADZONE = 0.13;
const PAD_TRIGGER_DEADZONE = 0.06;
/** Mild expo: precision near centre without making the stick feel dead. */
const PAD_EXPO = 0.42;
/** Seconds of pad silence before we hand the "using gamepad" flag back. */
const PAD_IDLE_TIMEOUT = 2.5;
/** Gamepad polling period — getGamepads() allocates, so don't do it at 120 Hz. */
const PAD_POLL = 1 / 60;

/** Minimum spacing between two queued presses of the same physics-scoped action. */
const LATCH_MIN_GAP = 0.11;
/** Safety net: a frame-scoped latch never lives longer than this. */
const LATCH_MAX_LIFE = 0.4;

/** Keys we swallow so the page never scrolls / the button never re-fires. */
const PREVENT = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space',
]);

// ───────────────────────────────────────────────────────────── latch

/**
 * One momentary action. Presses are queued (so a fast double-tap is not eaten),
 * published for exactly one read window, then retired.
 */
class Latch {
  private pending = 0;
  private live = false;
  private frame = -1;
  private at = -1e9;

  press(): void {
    if (this.pending < 2) this.pending++;
  }

  reset(): void {
    this.pending = 0;
    this.live = false;
  }

  /**
   * @param frame  display-frame counter (only used when `frameScoped`)
   * @param now    seconds
   * @param frameScoped  keep alive for the whole animation frame
   */
  step(frame: number, now: number, frameScoped: boolean): boolean {
    if (this.live) {
      this.live = frameScoped && frame === this.frame && now - this.at < LATCH_MAX_LIFE;
    }
    if (!this.live && this.pending > 0 && now - this.at >= LATCH_MIN_GAP) {
      this.pending--;
      this.live = true;
      this.frame = frame;
      this.at = now;
    }
    return this.live;
  }
}

// ───────────────────────────────────────────────────────────── touch

interface TouchSlot {
  id: number;
  role: 0 | 1 | 2 | 3; // 0 none, 1 steer, 2 throttle, 3 brake
  x0: number;
  y0: number;
  x: number;
  y: number;
}

/** Public (non-contract) view of the virtual controls so the HUD can draw them. */
export interface TouchView {
  enabled: boolean;
  steerActive: boolean;
  /** Normalised −1..1 wheel deflection. */
  steer: number;
  /** Screen-space anchor of the active steering drag, CSS pixels. */
  originX: number;
  originY: number;
  x: number;
  y: number;
  throttle: boolean;
  brake: boolean;
  handbrake: boolean;
}

// ───────────────────────────────────────────────────────────── input

export class Input implements IInput {
  readonly state: InputState = {
    steer: 0,
    throttle: 0,
    brake: 0,
    handbrake: 0,
    gearUp: false,
    gearDown: false,
    clutch: 0,
    resetCar: false,
    changeCamera: false,
    toggleUI: false,
    lookBack: false,
    horn: false,
    usingGamepad: false,
  };

  /**
   * Continuous companions to the momentary flags. `state.horn` fires once per
   * press (the frozen contract calls it momentary); the audio system wants to
   * know whether the key is still down, so it reads this instead.
   */
  hornHeld = false;
  /**
   * The speed-sensitive steering TRAVEL in force this tick, 0..1 — the fraction
   * of full lock the driver can currently reach. `state.steer` has already been
   * multiplied by it on every path (keyboard, pad and touch alike), so this is
   * the divisor that turns a published command back into "how much of what is
   * available is being asked for".
   *
   * It exists because `VehiclePhysics` needs exactly that ratio: Novice's
   * commanded-yaw layer authors its authority table against FULL lock, and full
   * lock is not 1.0 at speed — a held key delivers 0.52 at 200 km/h. The
   * alternative was a second copy of this curve inside the physics file, which
   * would have gone quietly stale the first time a `STEER_PROFILE` moved.
   * Published here instead, read structurally off `ctx.input` exactly as `HUD`
   * reads `physics.assistLevel` — `InputState` is the frozen contract and is
   * not the place for it.
   *
   * `tools/probe73.mjs --tests=N` prints what a held key actually delivers at
   * each test speed, which is the end-to-end check on this number.
   */
  steerTravel = 1;
  /** Virtual control geometry for the HUD. Never read by the sim. */
  readonly touch: TouchView = {
    enabled: false, steerActive: false, steer: 0,
    originX: 0, originY: 0, x: 0, y: 0,
    throttle: false, brake: false, handbrake: false,
  };

  // ── keyboard
  private keys = new Set<string>();

  // ── filters (never read back from `state`)
  private steerRamp = 0;
  private steerOut = 0;
  private throttleVal = 0;
  private brakeVal = 0;
  private handbrakeVal = 0;

  // ── latches
  private lGearUp = new Latch();
  private lGearDown = new Latch();
  private lReset = new Latch();
  private lCamera = new Latch();
  private lToggleUI = new Latch();
  private lHorn = new Latch();

  // ── gamepad
  private padIndex = -1;
  private padTimer = 0;
  private padIdle = PAD_IDLE_TIMEOUT;
  private padSteer = 0;
  private padThrottle = 0;
  private padBrake = 0;
  private padHandbrake = 0;
  private padLookBack = false;
  private padActive = false;
  private padPrev: boolean[] = new Array(20).fill(false);

  // ── touch
  private touchCapable = false;
  private slots: TouchSlot[] = [];
  private touchSteer = 0;
  private touchThrottle = false;
  private touchBrake = false;
  private touchHandbrake = false;

  // ── clock / frame counter
  private now = 0;
  private displayFrame = 0;
  private raf = 0;

  /**
   * Speed and assist-level feed for the steering filter. The constructor
   * signature is frozen to `(host)` and `GameContext` is not handed to us, so
   * both are sampled read-only from the global the integrator publishes.
   * Absent (boot, tests, harness) it degrades to the low-speed profile and the
   * default assist level. `assistLevel` is re-read every tick because the HUD
   * switches it live.
   */
  private probe:
    | { physics?: { telemetry?: { speedAbs: number }; assistLevel?: unknown } }
    | null = null;
  private probeTimer = 0;
  private speed = 0;
  private assist: AssistLevel = DEFAULT_ASSIST;

  constructor(private host: HTMLElement) {
    addEventListener('keydown', this.onKeyDown);
    addEventListener('keyup', this.onKeyUp);
    addEventListener('blur', this.onBlur);
    addEventListener('gamepadconnected', this.onPadConnected);
    addEventListener('gamepaddisconnected', this.onPadDisconnected);
    document.addEventListener('visibilitychange', this.onVisibility);

    this.touchCapable =
      typeof window !== 'undefined' &&
      ('ontouchstart' in window || (navigator.maxTouchPoints ?? 0) > 0);
    if (this.touchCapable) {
      this.touch.enabled = true;
      host.style.touchAction = 'none';
      host.addEventListener('pointerdown', this.onPointerDown);
      host.addEventListener('pointermove', this.onPointerMove);
      host.addEventListener('pointerup', this.onPointerUp);
      host.addEventListener('pointercancel', this.onPointerUp);
      for (let i = 0; i < 5; i++) this.slots.push({ id: -1, role: 0, x0: 0, y0: 0, x: 0, y: 0 });
    }

    // Private display-frame counter. Deliberately does not touch `state`.
    const tick = () => {
      this.displayFrame++;
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  // ───────────────────────────────────────────────── keyboard

  private isTyping(e: KeyboardEvent): boolean {
    const t = e.target as HTMLElement | null;
    if (!t) return false;
    const tag = t.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable === true;
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || this.isTyping(e)) return;
    const c = e.code;
    if (PREVENT.has(c) && !e.ctrlKey && !e.altKey) e.preventDefault();
    if (e.repeat) return;
    if (!this.keys.has(c)) {
      switch (c) {
        case 'ShiftLeft': case 'ShiftRight': case 'KeyE': this.lGearUp.press(); break;
        case 'ControlLeft': case 'ControlRight': case 'KeyQ': this.lGearDown.press(); break;
        case 'KeyR': this.lReset.press(); break;
        case 'KeyC': this.lCamera.press(); break;
        case 'KeyU': this.lToggleUI.press(); break;
        case 'KeyH': this.lHorn.press(); break;
        default: break;
      }
    }
    this.keys.add(c);
    // Any keyboard activity hands control back from the pad.
    if (c !== 'MetaLeft' && c !== 'MetaRight') this.padIdle = PAD_IDLE_TIMEOUT;
  };

  private onKeyUp = (e: KeyboardEvent) => {
    if (PREVENT.has(e.code) && !e.ctrlKey && !e.altKey && !this.isTyping(e)) e.preventDefault();
    this.keys.delete(e.code);
  };

  private onBlur = () => this.clearHeld();

  private onVisibility = () => {
    if (document.hidden) this.clearHeld();
  };

  /** Drop everything held — keys, pedals, touches, queued presses. */
  private clearHeld(): void {
    this.keys.clear();
    this.padSteer = 0;
    this.padThrottle = 0;
    this.padBrake = 0;
    this.padHandbrake = 0;
    this.padLookBack = false;
    this.touchSteer = 0;
    this.touchThrottle = false;
    this.touchBrake = false;
    this.touchHandbrake = false;
    for (let i = 0; i < this.slots.length; i++) this.slots[i].id = -1;
    this.lGearUp.reset();
    this.lGearDown.reset();
    this.lReset.reset();
    this.lCamera.reset();
    this.lToggleUI.reset();
    this.lHorn.reset();
    for (let i = 0; i < this.padPrev.length; i++) this.padPrev[i] = false;
  }

  // ───────────────────────────────────────────────── gamepad

  private onPadConnected = (e: Event) => {
    const g = (e as GamepadEvent).gamepad;
    if (g) this.padIndex = g.index;
  };

  private onPadDisconnected = (e: Event) => {
    const g = (e as GamepadEvent).gamepad;
    if (!g || g.index === this.padIndex) {
      this.padIndex = -1;
      this.padSteer = 0;
      this.padThrottle = 0;
      this.padBrake = 0;
      this.padHandbrake = 0;
      this.padLookBack = false;
      this.padActive = false;
      for (let i = 0; i < this.padPrev.length; i++) this.padPrev[i] = false;
    }
  };

  private static axis(v: number): number {
    const a = Math.abs(v);
    if (a < PAD_DEADZONE) return 0;
    const n = (a - PAD_DEADZONE) / (1 - PAD_DEADZONE);
    const shaped = (1 - PAD_EXPO) * n + PAD_EXPO * n * n * n;
    return v < 0 ? -shaped : shaped;
  }

  private static trigger(pad: Gamepad, button: number, axisFallback: number): number {
    const b = pad.buttons[button];
    let v = b ? b.value : 0;
    if (v <= 0 && b && b.pressed) v = 1;
    if (v <= 0 && pad.axes.length > axisFallback) {
      // Some pads report triggers as −1..1 axes.
      const a = pad.axes[axisFallback];
      if (a > -0.98 && a < 1.01) v = (a + 1) * 0.5;
    }
    return v < PAD_TRIGGER_DEADZONE ? 0 : clamp(v, 0, 1);
  }

  private pollPad(dt: number): void {
    this.padTimer -= dt;
    if (this.padTimer > 0) {
      this.padIdle += dt;
      return;
    }
    this.padTimer = PAD_POLL;

    const getPads = navigator.getGamepads ? navigator.getGamepads.bind(navigator) : null;
    if (!getPads) {
      this.padActive = false;
      return;
    }
    const pads = getPads();
    let pad: Gamepad | null = null;
    if (this.padIndex >= 0 && this.padIndex < pads.length) pad = pads[this.padIndex];
    if (!pad || !pad.connected) {
      pad = null;
      for (let i = 0; i < pads.length; i++) {
        const p = pads[i];
        if (p && p.connected && p.axes.length >= 2) {
          pad = p;
          this.padIndex = i;
          break;
        }
      }
    }
    if (!pad) {
      this.padActive = false;
      this.padIdle += dt;
      return;
    }

    const steer = Input.axis(pad.axes.length > 0 ? pad.axes[0] : 0);
    const throttle = Input.trigger(pad, 7, 5);
    const brake = Input.trigger(pad, 6, 4);
    const btn = (i: number) => {
      const b = pad!.buttons[i];
      return !!b && (b.pressed || b.value > 0.5);
    };

    this.padSteer = steer;
    this.padThrottle = throttle;
    this.padBrake = brake;
    this.padHandbrake = btn(0) ? 1 : 0;
    this.padLookBack = btn(2);

    // Rising edges → latched actions.
    const edge = (i: number): boolean => {
      const down = btn(i);
      const was = this.padPrev[i] ?? false;
      this.padPrev[i] = down;
      return down && !was;
    };
    // Evaluate every edge — `||` must not short-circuit or the state table rots.
    const eRB = edge(5), eDU = edge(12), eLB = edge(4), eDD = edge(13);
    const eY = edge(3), eB = edge(1), eStart = edge(9), eBack = edge(8);
    if (eRB || eDU) this.lGearUp.press();
    if (eLB || eDD) this.lGearDown.press();
    if (eY) this.lCamera.press();
    if (eB) this.lHorn.press();
    if (eStart) this.lReset.press();
    if (eBack) this.lToggleUI.press();
    // Keep the previous-state table honest for the buttons read as holds.
    this.padPrev[0] = btn(0);
    this.padPrev[2] = btn(2);

    let any =
      Math.abs(steer) > 0.02 || throttle > 0.02 || brake > 0.02 || this.padHandbrake > 0 || this.padLookBack;
    if (!any) {
      for (let i = 0; i < pad.buttons.length && i < 20; i++) {
        if (btn(i)) { any = true; break; }
      }
    }
    if (any) this.padIdle = 0;
    else this.padIdle += PAD_POLL;
    this.padActive = this.padIdle < PAD_IDLE_TIMEOUT;
  }

  // ───────────────────────────────────────────────── touch

  private slotFor(id: number): TouchSlot | null {
    for (let i = 0; i < this.slots.length; i++) if (this.slots[i].id === id) return this.slots[i];
    return null;
  }

  private onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    let s: TouchSlot | null = null;
    for (let i = 0; i < this.slots.length; i++) if (this.slots[i].id < 0) { s = this.slots[i]; break; }
    if (!s) return;
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    s.id = e.pointerId;
    s.x0 = s.x = e.clientX;
    s.y0 = s.y = e.clientY;
    if (e.clientX < w * 0.48) {
      s.role = e.clientY > h * 0.86 && e.clientX < w * 0.14 ? 3 : 1;
      if (s.role === 3) this.touchHandbrake = true;
    } else {
      s.role = e.clientY < h * 0.55 ? 2 : 3;
      if (s.role === 2) this.touchThrottle = true;
      else this.touchBrake = true;
    }
    this.host.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };

  private onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    const s = this.slotFor(e.pointerId);
    if (!s) return;
    s.x = e.clientX;
    s.y = e.clientY;
    if (s.role === 1) {
      const span = Math.max(60, (window.innerWidth || 800) * 0.13);
      this.touchSteer = clamp((s.x - s.x0) / span, -1, 1);
    }
    e.preventDefault();
  };

  private onPointerUp = (e: PointerEvent) => {
    const s = this.slotFor(e.pointerId);
    if (!s) return;
    const role = s.role;
    s.id = -1;
    s.role = 0;
    if (role === 1) this.touchSteer = 0;
    if (role === 2) this.touchThrottle = false;
    if (role === 3) {
      this.touchBrake = false;
      this.touchHandbrake = false;
    }
  };

  // ───────────────────────────────────────────────── update

  update(dt: number): void {
    const d = clamp(dt, 0, 0.1);
    this.now += d;
    const now = this.now;
    const k = this.keys;

    // Speed + assist feed for the steering filter (read-only, never authoritative).
    this.probeTimer -= d;
    if (!this.probe && this.probeTimer <= 0) {
      this.probeTimer = 0.5;
      const g = (
        globalThis as unknown as {
          __game?: { physics?: { telemetry?: { speedAbs: number }; assistLevel?: unknown } };
        }
      ).__game;
      if (g && g.physics) this.probe = g;
    }
    const phys = this.probe?.physics;
    const tel = phys?.telemetry;
    this.speed = tel ? tel.speedAbs : 0;
    // String compare, no allocation, and unknown values keep the last good one.
    const lvl = phys?.assistLevel;
    if (lvl === 'novice' || lvl === 'casual' || lvl === 'sport' || lvl === 'simulation') {
      this.assist = lvl;
    }
    const prof = STEER_PROFILES[this.assist];

    this.pollPad(d);

    // ── raw demands ────────────────────────────────────────────────────
    const kThrottle = k.has('KeyW') || k.has('ArrowUp') ? 1 : 0;
    const kBrake = k.has('KeyS') || k.has('ArrowDown') ? 1 : 0;
    const kLeft = k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0;
    const kRight = k.has('KeyD') || k.has('ArrowRight') ? 1 : 0;
    const kHandbrake = k.has('Space') ? 1 : 0;
    const kLookBack = k.has('KeyB');

    const usingPad = this.padActive && this.padIdle < PAD_IDLE_TIMEOUT;

    // ── steering ───────────────────────────────────────────────────────
    // POSITIVE = the driver's right = cross(forward, up). See the header.
    const fast = smoothstep(prof.speedLo, prof.speedHi, this.speed);
    const travel = lerp(1, prof.maxHigh, fast);
    // Published for the physics side; see the field's own note.
    this.steerTravel = travel;
    let steerOut: number;

    if (usingPad || this.touchSteer !== 0) {
      // Already analogue: clamp the travel and lightly smooth.
      const raw = (usingPad ? this.padSteer : this.touchSteer) * travel;
      this.steerRamp = raw;
      steerOut = damp(this.steerOut, raw, STEER_SMOOTH_PAD, d);
    } else {
      const target = (kRight - kLeft) * travel;
      const rateIn = lerp(prof.rateLow, prof.rateHigh, fast);
      let rate: number;
      if (target === 0) rate = rateIn * prof.releaseMul;
      else if (target * this.steerRamp < -1e-4) rate = rateIn * prof.reverseMul;
      else rate = rateIn;
      const step = rate * d;
      const diff = target - this.steerRamp;
      this.steerRamp += diff > step ? step : diff < -step ? -step : diff;
      // Auto-centring: an exponential pull to zero on top of the linear release,
      // stronger with speed the way self-aligning torque is. Only with no key
      // held, so it can never fight the driver.
      if (target === 0 && prof.centre > 0) {
        this.steerRamp = damp(this.steerRamp, 0, prof.centre * (0.4 + 1.8 * fast), d);
      }
      this.steerRamp = clamp(this.steerRamp, -1, 1);
      steerOut = damp(this.steerOut, this.steerRamp, target === 0 ? prof.smoothOut : prof.smooth, d);
    }
    // `steerOut` stays the raw filter state — the dead band must not feed back
    // into the accumulator or the signal cannot climb out of the band.
    this.steerOut = Math.abs(steerOut) < 1e-4 ? 0 : clamp(steerOut, -1, 1);
    let steerPub = this.steerOut;
    if (prof.deadBand > 0) {
      const a = steerPub < 0 ? -steerPub : steerPub;
      steerPub *= smoothstep(prof.deadBand, prof.deadBand * DEAD_BAND_WIDTH, a);
      if (a < 1e-4) steerPub = 0;
    }

    // ── pedals ─────────────────────────────────────────────────────────
    let thrTarget = kThrottle;
    let brkTarget = kBrake;
    if (usingPad) {
      thrTarget = Math.max(thrTarget, this.padThrottle);
      brkTarget = Math.max(brkTarget, this.padBrake);
    }
    if (this.touchThrottle) thrTarget = 1;
    if (this.touchBrake) brkTarget = 1;

    this.throttleVal = damp(
      this.throttleVal, thrTarget, thrTarget > this.throttleVal ? PEDAL_RATE_ON : PEDAL_RATE_OFF, d,
    );
    this.brakeVal = damp(
      this.brakeVal, brkTarget, brkTarget > this.brakeVal ? PEDAL_RATE_ON * 1.3 : PEDAL_RATE_OFF, d,
    );
    if (this.throttleVal < 0.004) this.throttleVal = 0;
    if (this.brakeVal < 0.004) this.brakeVal = 0;
    if (this.throttleVal > 0.996) this.throttleVal = 1;
    if (this.brakeVal > 0.996) this.brakeVal = 1;

    let hbTarget = kHandbrake;
    if (usingPad) hbTarget = Math.max(hbTarget, this.padHandbrake);
    if (this.touchHandbrake) hbTarget = 1;
    this.handbrakeVal = damp(this.handbrakeVal, hbTarget, hbTarget > this.handbrakeVal ? 22 : 16, d);
    if (this.handbrakeVal < 0.004) this.handbrakeVal = 0;
    if (this.handbrakeVal > 0.996) this.handbrakeVal = 1;

    // ── latched momentaries ────────────────────────────────────────────
    const f = this.displayFrame;
    const gearUp = this.lGearUp.step(f, now, false);
    const gearDown = this.lGearDown.step(f, now, false);
    const resetCar = this.lReset.step(f, now, false);
    const changeCamera = this.lCamera.step(f, now, true);
    const toggleUI = this.lToggleUI.step(f, now, true);
    const horn = this.lHorn.step(f, now, true);

    this.hornHeld = k.has('KeyH');

    // ── touch view for the HUD ─────────────────────────────────────────
    if (this.touch.enabled) {
      let steerSlot: TouchSlot | null = null;
      for (let i = 0; i < this.slots.length; i++) {
        if (this.slots[i].id >= 0 && this.slots[i].role === 1) { steerSlot = this.slots[i]; break; }
      }
      this.touch.steerActive = steerSlot !== null;
      this.touch.originX = steerSlot ? steerSlot.x0 : 0;
      this.touch.originY = steerSlot ? steerSlot.y0 : 0;
      this.touch.x = steerSlot ? steerSlot.x : 0;
      this.touch.y = steerSlot ? steerSlot.y : 0;
      this.touch.steer = this.touchSteer;
      this.touch.throttle = this.touchThrottle;
      this.touch.brake = this.touchBrake;
      this.touch.handbrake = this.touchHandbrake;
    }

    // ── publish (the single write point) ───────────────────────────────
    const s = this.state;
    s.steer = steerPub;
    s.throttle = this.throttleVal;
    s.brake = this.brakeVal;
    s.handbrake = this.handbrakeVal;
    s.clutch = 0;
    s.gearUp = gearUp;
    s.gearDown = gearDown;
    s.resetCar = resetCar;
    s.changeCamera = changeCamera;
    s.toggleUI = toggleUI;
    s.lookBack = kLookBack || this.padLookBack;
    s.horn = horn;
    s.usingGamepad = usingPad;
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    removeEventListener('keydown', this.onKeyDown);
    removeEventListener('keyup', this.onKeyUp);
    removeEventListener('blur', this.onBlur);
    removeEventListener('gamepadconnected', this.onPadConnected);
    removeEventListener('gamepaddisconnected', this.onPadDisconnected);
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.touchCapable) {
      this.host.removeEventListener('pointerdown', this.onPointerDown);
      this.host.removeEventListener('pointermove', this.onPointerMove);
      this.host.removeEventListener('pointerup', this.onPointerUp);
      this.host.removeEventListener('pointercancel', this.onPointerUp);
    }
    this.keys.clear();
  }
}
