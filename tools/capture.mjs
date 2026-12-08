#!/usr/bin/env node
/**
 * Headless capture harness.
 *
 * Boots the game in a real GPU-backed Chromium, drives it to a set of scripted
 * "beauty shot" states, and writes PNGs. This is what the art-critic agents look
 * at, so it must reflect what a player actually sees: correct resolution,
 * post-processing on, real frame pacing (no 1fps throttled tab).
 *
 *   node tools/capture.mjs --out shots/pass01 --shots all
 *   node tools/capture.mjs --out shots/x --shots chase,cockpit --width 1920
 *
 * Exits non-zero if the game failed to boot, logged a console error, or produced
 * a frame that does not show what that shot exists to show — every shot declares
 * `expect: 'moving' | 'static'` and the car is checked against the road at the
 * moment of capture. `report.ok` is true only when EVERY requested frame is
 * usable; `report.invalid` names the ones that are not. Always writes
 * <out>/report.json with console output, WebGL info and timings.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

const OUT = resolve(arg('out', 'shots/latest'));
const URL_ = arg('url', 'http://127.0.0.1:5199/');
const W = parseInt(arg('width', '1920'), 10);
const H = parseInt(arg('height', '1080'), 10);
const WANT = arg('shots', 'all').split(',').map((s) => s.trim());
const BOOT_TIMEOUT = parseInt(arg('bootTimeout', '90000'), 10);
/**
 * Circuit id to capture, e.g. `--circuit ashcombe-club`. Empty leaves the
 * stored selection alone, which for a fresh context is the default layout —
 * i.e. exactly the behaviour this harness had before there was a choice.
 * Valid ids come from CIRCUITS in src/world/circuits.ts.
 */
const CIRCUIT = arg('circuit', '');
/**
 * Skip the circuit-select screen and boot straight into the world, which is
 * what this harness did before the menu existed. Only for debugging the world
 * in isolation — the default path goes through the real screen, because the
 * shipped boot sequence deserves to be in the reviewed frame set.
 */
const SKIP_MENU = flag('skip-menu');
/**
 * How many times a shot that FAILS ITS VALIDITY GATE is re-run before the run
 * is failed. A gate failure is usually transient — a low frame rate on a
 * contended machine let the car run wide once — so retrying is what turns a
 * flaky run into a usable capture. It is not a way to make a broken build pass:
 * the retries are recorded per shot and the run still fails if the last attempt
 * is invalid.
 */
const RETRIES = parseInt(arg('retries', '2'), 10);
/**
 * `--selftest-gate` INVERTS every shot's declared intent, so a moving shot is
 * judged as though it should be parked and vice versa. Every gate must then
 * fail and the run must exit non-zero.
 *
 * This exists because an assertion nobody has watched fail is not an assertion.
 * The gate this flag tests is the one thing standing between an art-critic pass
 * and another six frames of a parked car in a field; if it silently stopped
 * matching — a renamed field in roadInfo(), an `expect` typo'd in a shot — the
 * harness would go back to reporting ok on junk and nothing would say so. One
 * run of `--selftest-gate --shots 01-hero,08-car-detail` proves it still bites.
 */
const SELFTEST_GATE = flag('selftest-gate');
/**
 * Hold `renderer.setPixelRatio` at 1.0 for the whole run.
 *
 * MEASURED: every frame of the round-1 review set was rendered at 1632x918 and
 * stretched to 1920x1080. PerfGovernor drops the render scale 0.1 every 2.5 s
 * below 48 fps and Renderer's floor for a 1x display is 0.85, so at the 21-27
 * fps this harness actually achieves the ratio pinned at 0.85 one second in and
 * never recovered. That is 72 % of the advertised pixel count on every edge in
 * the set, and it is why a chase-locked hero car with near-zero relative
 * velocity had no hard edge anywhere. Critics were scoring an upscaler.
 *
 * Default ON for captures: a beauty shot is not a frame-rate measurement, and
 * `fps` in the report still records what the frame really costs at that
 * resolution. `--no-pin-dpr` restores the governed behaviour.
 */
const PIN_DPR = !flag('no-pin-dpr');

// ── WHAT MAKES A CAPTURED FRAME VALID ────────────────────────────────────────
//
// pass09 on the Club shipped SIX OF TEN frames of a STATIONARY car 8.7 m off
// the road, and `report.ok` was true throughout, because `ok` was
// `shots.some(s => !s.error)` — one shot that did not throw made the whole run
// a success — and nothing anywhere compared the car against the road. Six art
// critiques were then written about frames that show a parked car in a field.
//
// So every shot now declares what it is FOR, and the run fails if the frame
// does not show it. The two properties below are the ones that were violated;
// they are deliberately loose, because a gate that fires on a good frame is
// worse than no gate at all.
/** A shot that exists to show motion must be doing at least this. */
const MIN_MOVING_KMH = 40;
/** A shot that exists to be sharp and still must be under this. */
const MAX_STATIC_KMH = 2;
/**
 * A shot that exists to show a slide must show one, in DEGREES OF DRIFT MEASURED
 * IN THE CAPTURED FRAME.
 *
 * This is a soft gate: it is retried like a hard one, but if the retries are
 * exhausted it downgrades to a warning rather than failing the run, because
 * whether the physics will hold a slide at all is not the harness's to decide.
 * It exists because the report used to print `drift LIVE` from a flag set by
 * `attemptDrift` several seconds earlier — a full ten-shot GP run passed with
 * that flag true and `driftDeg: 0` in the very same record, i.e. the harness
 * asserted a slide and photographed a car driving straight.
 */
const MIN_DRIFT_DEG = 12;

/**
 * Judge one captured frame. Returns a list of human-readable problems; empty
 * means the frame is usable.
 *
 * `before` is the car's state at the end of the shot script, `at` is its state
 * read back immediately AFTER the screenshot. Both are checked, because the two
 * are not the same instant and the frame lies between them: the old harness
 * only had `before`, which is why it recorded a car on the road for a frame in
 * which it had already left it.
 */
function gateShot(shot, before, at) {
  const problems = [];
  const want = SELFTEST_GATE
    ? (shot.expect === 'moving' ? 'static' : shot.expect === 'static' ? 'moving' : null)
    : (shot.expect || null);

  // ── on the tarmac. `isOnRoad` is |lateral| <= halfWidth at that station, so
  //    this is the road's own definition and not a second opinion about it.
  for (const [when, st] of [['at the end of the script', before], ['at the moment of capture', at]]) {
    if (!st.onRoad) {
      problems.push(
        `off the tarmac ${when}: lateral ${st.lateral} m against a ${st.halfWidth} m ` +
        `half-width (${st.latN}× the carriageway)`);
    }
  }

  if (want === 'moving') {
    // Judged at the moment of capture: a car that was doing 180 km/h when the
    // script ended and 0 when the shutter opened has hit something, and the
    // frame is of the wreck.
    if (at.kmh < MIN_MOVING_KMH) {
      problems.push(
        `stationary at the moment of capture: ${at.kmh} km/h, and this shot exists ` +
        `to show motion (needs >= ${MIN_MOVING_KMH})` +
        (at.fps !== null && at.fps !== undefined ? ` — measured ${at.fps} fps during the shot` : ''));
    }
  } else if (want === 'drifting') {
    if (at.kmh < MIN_MOVING_KMH) {
      problems.push(
        `stationary at the moment of capture: ${at.kmh} km/h, and this shot exists ` +
        `to show motion (needs >= ${MIN_MOVING_KMH})`);
    }
  } else if (want === 'static') {
    // The opposite failure, and just as damaging: these are the texel-density
    // and paint-detail frames, and motion blur over them is what they must not
    // have.
    if (at.kmh > MAX_STATIC_KMH) {
      problems.push(
        `still rolling at ${at.kmh} km/h, and this shot exists to be sharp and ` +
        `still (needs <= ${MAX_STATIC_KMH})`);
    }
  }
  return problems;
}

/**
 * Rank one attempt against another so a retry can never make the capture worse.
 *
 * The retry loop originally kept whatever the LAST attempt produced. Measured on
 * the Club: attempt 1 of the drift shot was a perfectly good on-road frame at
 * 107 km/h that failed only the soft "no visible slide" test, attempt 2 was
 * 73 km/h, and attempt 3 — the one that was kept, and the one that failed the
 * run — was 26 km/h. Retrying for a soft problem threw away a valid frame and
 * replaced it with an invalid one. Higher is better; hard validity dominates.
 */
function scoreAttempt(problems, soft, at) {
  return (problems.length === 0 ? 1e9 : 0)
       + (soft.length === 0 ? 1e6 : 0)
       + (at.driftDeg || 0) * 1000
       + (at.kmh || 0);
}

/**
 * Retryable-but-not-fatal problems, judged the same way: from the frame.
 * Returns [] when there is nothing to say.
 */
function softGateShot(shot, before, at) {
  if ((shot.expect || null) !== 'drifting') return [];
  const deg = Math.max(before.driftDeg || 0, at.driftDeg || 0);
  if (deg >= MIN_DRIFT_DEG) return [];
  return [
    `no slide in the captured frame: ${deg}° of drift (wants >= ${MIN_DRIFT_DEG}°)` +
    (before.drift && before.drift.drifting
      ? ` — a sustained slide WAS produced during the entry, and then decayed before ` +
        `the shutter; the frame shows a car under power, not a drift`
      : ` — the entry never produced a slide in ${before.drift ? before.drift.attempts : '?'} attempt(s)`),
  ];
}

/**
 * KNOWN CIRCUIT IDS, READ OUT OF THE SOURCE OF TRUTH.
 *
 * This flag used to accept any string at all. `getCircuitId()` falls back to
 * `CIRCUITS[0].id` for an id it does not recognise, and it does so SILENTLY —
 * the `console.warn` lives in `setCircuitId`, which this harness bypasses by
 * writing localStorage directly. Measured: `--circuit ashcombe-clb` (one
 * character short) booted the Grand Prix at 10 037 m with zero console output
 * while report.json recorded `"circuit": "ashcombe-clb"`. Every art-critic pass
 * in this project reads report.json, and there are two circuits to run passes
 * against, so that produces a full ten-frame GP capture filed as a Club review.
 *
 * Two independent guards, because either alone can be fooled:
 *   1. this pre-flight, which costs nothing and fails on a typo BEFORE 90 s of
 *      boot is spent on a shared dev server;
 *   2. the post-boot assertion further down, which compares against
 *      `window.__game.road.circuitId` — the id the world was ACTUALLY built
 *      from — and is authoritative.
 * The parse is best-effort: if it finds no ids (the file moved, the literal
 * changed shape) it stays quiet and leaves the decision to guard 2, rather than
 * blocking a valid run on a regex.
 */
const CIRCUIT_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src/world/circuits.ts');
const knownCircuitIds = (() => {
  try {
    const src = readFileSync(CIRCUIT_SRC, 'utf8');
    const arr = src.match(/export const CIRCUITS[\s\S]*?\n\];/);
    if (!arr) return [];
    return [...arr[0].matchAll(/\bid:\s*'([^']+)'/g)].map((m) => m[1]);
  } catch {
    return [];
  }
})();
if (CIRCUIT && knownCircuitIds.length && !knownCircuitIds.includes(CIRCUIT)) {
  process.stdout.write(
    `FAILED: unknown circuit id "${CIRCUIT}".\n` +
    `  known ids: ${knownCircuitIds.join(', ')}\n` +
    `  (an unknown id does not error at runtime — it silently boots ${knownCircuitIds[0]})\n`,
  );
  process.exit(2);
}

/**
 * Did we lose the page, or did the build fail? Playwright reports a context
 * destroyed under an `evaluate` with a message that has nothing to do with the
 * game; treating it as a boot failure is how three GP runs were filed as
 * circuit defects.
 */
const isNavigationLoss = (msg) =>
  /Execution context was destroyed|Target (page|browser|context) closed|Target closed|frame was detached|Navigation to|because of a navigation/i
    .test(String(msg));

mkdirSync(OUT, { recursive: true });

/**
 * A shot = a deterministic world/camera/vehicle state plus a settle time.
 * `setup` runs in the page. It receives the live game context.
 *
 * ── STATIONS ARE FRACTIONS OF THE LAP, NEVER METRES ──────────────────────────
 *
 * These used to be absolute arc-lengths — spawn(5200), spawn(6800), spawn(8200),
 * spawn(9200) — authored against the 10 037 m Grand Prix. There is a second
 * circuit now: `sampleAt` wraps, so on the 4 771 m Club those four became 429,
 * 2 029, 3 429 and 4 429 m. Nothing errored and nothing warned; the shots simply
 * stopped being the ten places on the lap they were chosen to be, three of them
 * landed inside a hundred metres of another shot, and the frame set that six art
 * critics scored had no relationship to the layout it claimed to review.
 *
 * A fraction is the same place on any circuit, and it degrades gracefully when a
 * third one is added. The values below are the old GP metres divided by that
 * circuit's length, so the Grand Prix frame set is unchanged to within 0.5 %.
 *
 * `expect` is the frame's REASON TO EXIST, and it is enforced — see the gate
 * above MIN_MOVING_KMH.
 */
const SHOTS = [
  {
    name: '01-hero-chase-golden',
    caption: 'Chase cam, golden hour, car mid-corner at speed — the money shot.',
    expect: 'moving',
    setup: `
      hud(true);
      // The money shot stays at golden hour on a daylight venue - that is the
      // lens it exists for - but a floodlit circuit photographed in sunlight is
      // simply a lie about the product, so there it takes its own declared hour.
      // A STREET venue also keeps its authored conditions: it declares 17.6 h
      // itself, and the 0.35-cloud override below was measured to collapse its
      // clear-sky golden key into a milky neutral (the warm-key dial gates on
      // clear sky).
      const streetV = !!(window.__circuitVenue && window.__circuitVenue.street);
      if (!((circuitFloodlit() || streetV) && venue())) { env.setTimeOfDay(17.6); env.setWeather(0.35, 0); }
      await spawnAt(0.15);
      cam(0);
      await autopilot({ seconds: 26, kmh: 185, offset: -1.5 });`,
  },
  {
    name: '02-cockpit-interior',
    caption: 'Cockpit / driver view — interior modelling, dash, wheel, mirror.',
    expect: 'moving',
    setup: `
      hud(true);
      env.setTimeOfDay(15.0); env.setWeather(0.3, 0);
      await spawnAt(0.31);
      cam(2);
      await autopilot({ seconds: 14, kmh: 150 });`,
  },
  {
    name: '03-noon-hard-light',
    caption: 'Midday sun — the harshest test of material response and shadowing.',
    expect: 'moving',
    setup: `
      hud(true);
      env.setTimeOfDay(12.4); env.setWeather(0.15, 0);
      // Street venue: 0.52 lands in the Portier complex, which a 9 fps
      // harness autopilot cannot take at 200 km/h — it stalls against the
      // armco and fails the motion gate. The quai straight shows the same
      // noon light with a straight-line drive.
      if (window.__circuitVenue && window.__circuitVenue.street) {
        await spawnAt(0.72);
        cam(0);
        await autopilot({ seconds: 12, kmh: 140 });
      } else {
        await spawnAt(0.52);
        cam(0);
        await autopilot({ seconds: 16, kmh: 200 });
      }`,
  },
  {
    name: '04-night-headlights',
    caption: 'Night — headlights, tail lights, emissive falloff, exposure.',
    expect: 'moving',
    setup: `
      hud(true);
      // A floodlit venue keeps its own hour here; every other circuit gets the
      // harness's night. venue() returns null on a build without the hook.
      if (!(circuitFloodlit() && venue())) { env.setTimeOfDay(21.9); env.setWeather(0.4, 0); }
      await spawnAt(0.68);
      cam(0);
      await autopilot({ seconds: 16, kmh: 150 });`,
  },
  {
    name: '05-rain-wet-road',
    caption: 'Rain — wet tarmac reflections, spray, road sheen.',
    // pass09 read as a snow white-out. Rain WAS active (setWeather(0.95, 1)),
    // so the whiteness is the fog/exposure response to near-max cloud cover,
    // not a wrong preset. Back cloudCover off max so the rain-lighting test is
    // not drowned in fog scatter, and report env state so critics can tell
    // "wrong preset" from "rain renders wrong" (the shot info now carries
    // rain/fog/cloud).
    expect: 'moving',
    setup: `
      hud(true);
      env.setTimeOfDay(14.0); env.setWeather(0.8, 1);
      await spawnAt(0.82);
      cam(0);
      await autopilot({ seconds: 30, kmh: 150 });`,
  },
  {
    name: '06-drift-smoke',
    caption: 'Handbrake drift — tyre smoke, skid marks, weight transfer, body roll.',
    // pass09 captured DRIFT 0° at 44 km/h — the burst fired on a timer and the
    // frame landed after the slide (or after it never started). driftShot()
    // finds a suitable corner, retries entry with escalating aggression, and
    // only returns once a sustained measured slide is live; a detached loop
    // then holds the drift through the screenshot itself.
    // NOTE (slide-license pass): an arm that switched this shot to Sport was
    // tried and measured WORSE — the full-aggression scripted entry spins a
    // Sport car outright at harness frame rates (17 fps of control), while
    // Novice with the handbrake slide license now passes the LIVE gate in 1–2
    // attempts. The stored default is the better stunt driver; leave it.
    setup: `
      hud(true);
      env.setTimeOfDay(16.8); env.setWeather(0.3, 0);
      cam(0);
      await driftShot({ entryKmh: 95 });`,
    // A frame of a parked car proves nothing about drift FX either. Being on the
    // tarmac and moving is not optional; the slide itself is a SOFT gate (it is
    // retried, then warned about) because whether the physics will hold one is
    // not this harness's call to make.
    expect: 'drifting',
    settle: 10,
  },
  {
    name: '07-dawn-vista',
    caption: 'Elevated wide vista at dawn — terrain silhouette, aerial perspective, sky.',
    setup: `
      hud(false);
      env.setTimeOfDay(6.4); env.setWeather(0.5, 0);
      if (window.__circuitVenue && window.__circuitVenue.street) {
        // A street venue's buildings stand where the alpine vista camera did:
        // the incumbent station framed 90 % mansard roof. Shoot from the climb
        // instead, high and half-outward, so town, harbour and sea layer up.
        await spawnAt(0.28);
        cam(0);
        await autopilot({ seconds: 6, kmh: 110 });
        await halt();
        cam(5); orbit({ distance: 34, height: 17, azimuth: 0.7, pitch: 0.10 });
      } else {
        await spawnAt(0.24);
        cam(0);
        await autopilot({ seconds: 22, kmh: 150 });
        await halt();
        // pitch slightly UP: at -0.16 the frame was all ground and contained no
        // sky, which defeats the entire point of a vista shot.
        cam(5); orbit({ distance: 30, height: 11, azimuth: 2.3, pitch: 0.07 });
      }`,
    expect: 'static',
    settle: 40,
  },
  {
    name: '11-tunnel-run',
    caption: 'Inside the tunnel bore at speed — luminaire wash, exposure adaptation, the exit mouth.',
    street: true,
    expect: 'moving',
    setup: `
      hud(true);
      venue();
      // Approach from OUTSIDE the portal and drive in — this exact station is
      // the drive-through regression test for the covered-span physics margin.
      await spawnAt(0.535);
      cam(0);
      await autopilot({ seconds: 9, kmh: 100 });`,
  },
  {
    name: '12-harbour-vista',
    caption: 'The harbour front — quay, yachts, basin and town rising behind.',
    street: true,
    expect: 'static',
    settle: 40,
    setup: `
      hud(false);
      venue();
      await spawnAt(0.74);
      cam(0);
      await autopilot({ seconds: 6, kmh: 100 });
      await halt();
      cam(5); orbit({ distance: 14, height: 7, azimuth: 2.9, pitch: 0.02 });`,
  },
  {
    name: '13-casino-square',
    caption: 'The casino landmark from the plateau approach.',
    street: true,
    expect: 'static',
    settle: 40,
    setup: `
      hud(false);
      venue();
      // The casino stands at lap fraction 0.336 (Props.casinoS, measured).
      await spawnAt(0.325);
      cam(0);
      await autopilot({ seconds: 4, kmh: 80 });
      await halt();
      cam(5); orbit({ distance: 14, height: 6.5, azimuth: 3.5, pitch: 0.10 });`,
  },
  {
    name: '08-car-detail-3q',
    caption: 'Static 3/4 hero framing, close — paint, panel gaps, glass, wheels, badges.',
    setup: `
      hud(false);
      venue();
      await spawnAt(0.43);
      cam(0);
      await autopilot({ seconds: 15, kmh: 120 });
      await halt();
      cam(5); orbit({ distance: 7.2, height: 1.7, azimuth: 2.5, pitch: -0.06 });`,
    expect: 'static',
    settle: 40,
  },
  {
    name: '09-roadside-detail',
    caption: 'Low camera at the verge — road surface, markings, kerb, grass, props.',
    setup: `
      hud(false);
      env.setTimeOfDay(10.5); env.setWeather(0.35, 0);
      await spawnAt(0.71);
      cam(0);
      await autopilot({ seconds: 15, kmh: 120 });
      await halt();
      cam(5); orbit({ distance: 5.4, height: 0.55, azimuth: 1.1, pitch: 0.02 });`,
    expect: 'static',
    settle: 40,
  },
  {
    name: '10-hud-race',
    caption: 'Gameplay frame with full HUD — the actual playing experience.',
    setup: `
      hud(true);
      venue();
      await spawnAt(0.92);
      cam(0);
      await autopilot({ seconds: 22, kmh: 210 });`,
    expect: 'moving',
  },
];

/** Injected into the page: a tiny scripting API over the game context. */
const HARNESS = `
// The authored circuit conditions, for circuitFloodlit(). Fire-and-forget: it
// resolves during boot, long before the first shot's setup evaluates.
import('/src/world/circuits.ts')
  .then((m) => {
    window.__circuitConditions = m.getCircuitConditions();
    window.__circuitVenue = m.getCircuitVenue();
  })
  .catch(() => {});
window.__harness = (() => {
  const ctx = window.__game;
  if (!ctx) throw new Error('window.__game missing');

  // Count every physics.reset() from ANY caller. If Race re-seats the car during
  // a shot, that is indistinguishable from an autopilot failure from the outside.
  window.__trace = window.__trace || [];
  window.__resetCount = 0;
  if (!ctx.physics.__resetPatched) {
    const origReset = ctx.physics.reset.bind(ctx.physics);
    ctx.physics.reset = (...a) => { window.__resetCount++; return origReset(...a); };
    ctx.physics.__resetPatched = true;
  }

  // Deterministic input override: we bypass the keyboard entirely.
  const ov = { steer: 0, throttle: 0, brake: 0, handbrake: 0 };
  /** The pace the last autopilot() call was asked for, so holdLine can continue it. */
  const lastPace = { kmh: 140, offset: 0 };
  const inp = ctx.input;
  if (!inp.__patched) {
    const origUpdate = inp.update.bind(inp);
    inp.update = (dt) => {
      origUpdate(dt);
      if (window.__harnessDriving) {
        inp.state.steer = ov.steer;
        inp.state.throttle = ov.throttle;
        inp.state.brake = ov.brake;
        inp.state.handbrake = ov.handbrake;
      }
    };
    inp.__patched = true;
  }

  // ── A RESET FROM OUTSIDE THE FIXED STEP IS SILENTLY UNDONE ─────────────────
  //
  // main.ts keeps the last authoritative transform for its render interpolation
  // and restores it at the top of every fixed step:
  //
  //     if (haveAuth) { physics.position.copy(authPos); ... }
  //     prevPos.copy(physics.position);
  //     input.update(dt); physics.step(dt, input.state);
  //     authPos.copy(physics.position);
  //
  // so a physics.reset() called between two steps — which is every reset this
  // harness has ever made — is overwritten by authPos before the next step ever
  // sees it. Measured (tools/probe89.mjs): reset to s = 1506 m lands EXACTLY
  // (0.5 m from target on the frame it happens) and the car is back at
  // s = 10 007 m, the starting grid, on the very next frame, with no second
  // reset() call from anyone. Same at 2409 m and 5219 m.
  //
  // The consequence is larger than the bug this harness was sent to fix. It is
  // not that the stations wrapped on the shorter circuit; it is that NO station
  // was ever honoured on EITHER circuit, and every beauty shot in every pass has
  // been taken in the first kilometre after the starting grid whatever the shot
  // asked for. The GP report from this run had shots 07/08/09 at lap fractions
  // 0.982 / 0.016 / 0.050 against the 0.24 / 0.43 / 0.71 they requested.
  //
  // THE ROOT CAUSE IS IN main.ts, WHICH THIS AGENT DOES NOT OWN (AGENT_BRIEF
  // rule 1, HANDOFF §6.9). The integrator's fix is to refresh authPos/prevPos
  // when the physics transform is set externally — most simply by having
  // reset() bump a counter that main.ts watches, or by main.ts reading the
  // authoritative transform from physics rather than caching it.
  //
  // What the harness can do from its own side is put the teleport INSIDE the
  // step, where it survives: queue it, and apply it at the top of physics.step,
  // after main.ts has restored authPos and before it re-reads it. Same technique
  // as the input override above, and spawnVerified() below proves it took rather
  // than assuming it.
  if (!ctx.physics.__spawnPatched) {
    const origStep = ctx.physics.step.bind(ctx.physics);
    ctx.physics.step = (dt, state) => {
      const q = window.__pendingSpawn;
      if (q) {
        window.__pendingSpawn = null;
        ctx.physics.reset(q.pos, q.heading);
      }
      return origStep(dt, state);
    };
    ctx.physics.__spawnPatched = true;
  }

  const waitFrames = (n) => new Promise((res) => {
    let i = 0;
    const f = () => (++i >= n ? res() : requestAnimationFrame(f));
    requestAnimationFrame(f);
  });

  /** Run the sim for N seconds of sim time with fixed inputs. */
  const drive = async ({ seconds = 1, throttle = 0, brake = 0, steer = 0, handbrake = 0 }) => {
    Object.assign(ov, { throttle, brake, steer, handbrake });
    window.__harnessDriving = true;
    const t0 = ctx.time;
    while (ctx.time - t0 < seconds) await waitFrames(1);
  };

  // THREE is not exported to the page, so borrow Vector3 instances by cloning.
  const v3 = () => ctx.physics.position.clone();
  const mkRoadSample = () => ({
    position: v3(), tangent: v3(), right: v3(),
    halfWidth: 6, banking: 0, curvature: 0, distance: 0,
  });

  /**
   * Spline-following autopilot. A fixed steer value cannot keep a real
   * physics-driven car on the road, and every beauty shot needs the car ON the
   * tarmac, so we close the loop: project onto the centreline, aim at a
   * speed-scaled lookahead point, and modulate throttle by upcoming curvature.
   */
  const autopilot = async ({ seconds = 1, kmh = 160, offset = 0, handbrake = 0, untilS = -1,
                            token = null }) => {
    // Conservative fractions of what the car can actually do (measured: 1.33 g
    // lateral, 1.36 g braking) — the autopilot must be boringly reliable, not
    // fast. At 8.0 the profile permitted exactly the corner's theoretical limit,
    // which left nothing for the controller's own tracking error, and the car
    // ran wide out of every long radius. 5.0 keeps a real margin.
    const A_LAT = 5.0;
    const A_BRAKE = 7.0;
    /** Wheelbase, for the curvature feed-forward. Matches VehiclePhysics. */
    const WHEELBASE = 2.75;
    /**
     * ── THE CONTROL LOOP RUNS ONCE PER RENDERED FRAME ────────────────────────
     *
     * That is the single fact that broke the Club capture. This loop reads the
     * car's pose, solves a steering angle and awaits ONE frame; at 60 fps that
     * is a 16 ms control period and the car covers 0.9 m at 200 km/h, which a
     * pure-pursuit controller has no trouble with. On a contended machine the
     * same loop runs at 5-17 fps: the period becomes 60-200 ms, the car covers
     * 3.4-11 m of a road whose half-width is 3.55 m between two steering
     * updates, and the controller is steering where the car WAS. It leaves the
     * road, hits something, stops, and the harness photographs a parked car in
     * a field — which is exactly what six of ten Club frames were.
     *
     * No gain tuning fixes that; it is a sampling limit. So the requested pace
     * is capped at the speed this frame rate can actually be driven at:
     * distance covered per control update stays under CTL_LANE of the local
     * half-width. At 60 fps the cap is ~340 km/h and never binds. At 15 fps it
     * is ~90 km/h. A slower valid frame beats a fast invalid one, and the
     * achieved speed is reported so the difference is never silent.
     */
    const CTL_LANE = 0.45;
    /**
     * Steering filter rate, per SECOND rather than per frame. The old
     * 'steerSmooth += (raw - steerSmooth) * 0.45' is a per-frame constant, so
     * the filter's real time constant stretched with the frame time — at 10 fps
     * it took 0.3 s to reach a commanded angle instead of 0.05 s, on top of the
     * period problem above. 36 s⁻¹ reproduces 0.45 exactly at 60 fps.
     */
    const STEER_RATE = 36;
    const smp = mkRoadSample();
    const fwd = v3();
    const aim = v3();
    window.__harnessDriving = true;
    lastPace.kmh = kmh; lastPace.offset = offset;
    const t0 = ctx.time;
    let steerSmooth = 0;

    while (ctx.time - t0 < seconds) {
      // A detached continuation (holdLine/holdSlide) is cancelled by bumping
      // __driftToken, so an old one cannot fight the next shot for the controls.
      if (token !== null && window.__driftToken !== token) return;
      const p = ctx.physics.position;
      const spd = ctx.physics.telemetry.speedAbs;
      const proj = ctx.road.projectPoint(p.x, p.z);

      // Optional arc-length stop: exit once we reach untilS (used to hand over
      // to the drift entry at a precise point on the approach to a corner).
      if (untilS >= 0) {
        const L = ctx.road.length;
        const remaining = ((untilS - proj.s) % L + L) % L;
        if (remaining < 18 || remaining > L * 0.85) break;
      }

      // Everything scales off the ACTUAL half-width at our position, because the
      // circuit was re-authored from a ~9 m half-width apron down to a realistic
      // 3.55-4.6 m carriageway. Tuning against a fixed width silently drove the
      // car off a road half the size it used to be.
      ctx.road.sampleAt(proj.s, smp);
      const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
      const latN = Math.abs(proj.lateral) / hw;   // 1.0 == at the white line
      const offRoad = latN > 1;

      // Lookahead grows with speed so fast sections are taken smoothly, but
      // collapses when we are off-line so the car turns back hard.
      const off = Math.min(1, latN);
      const look = (7 + spd * 0.72) * (1 - off * 0.55);
      ctx.road.sampleAt(proj.s + look, smp);
      // Aim for a lane offset from the centreline, clamped so a caller's offset
      // can never sit outside the tarmac on a narrow section.
      const offClamped = Math.max(-hw * 0.45, Math.min(hw * 0.45, offset));
      aim.copy(smp.position).addScaledVector(smp.right, offRoad ? 0 : offClamped);
      // Curvature at the aim point, for feed-forward below.
      const kAim = smp.curvature;

      // Heading error, expressed WITHOUT a sign convention to get wrong.
      //
      // The project's handedness was corrected: right = cross(forward, up), which
      // for forward (fx,0,fz) and up (0,1,0) is (-fz, 0, fx). A POSITIVE steer
      // input yaws the car toward that vector. So instead of an atan2 of a cross
      // product whose sign I have to reason about, project the direction-to-aim
      // straight onto the car's own right vector: if the aim point is to the
      // car's right, we steer right. There is nothing left to invert.
      fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
      const rgtX = -fwd.z, rgtZ = fwd.x;                 // cross(forward, up)
      const dx = aim.x - p.x, dz = aim.z - p.z;
      const len = Math.hypot(dx, dz) || 1;
      const alongRight = (dx / len) * rgtX + (dz / len) * rgtZ;
      const alongFwd = (dx / len) * fwd.x + (dz / len) * fwd.z;
      /** Positive when the aim point lies to the car's visual right. */
      const err = Math.atan2(alongRight, alongFwd);

      // Pure pursuit only. proj.lateral is SIGNED, so an explicit centring
      // term is easy to get backwards; aiming at a point on the centreline
      // already pulls us back, and shortening the lookahead when we are wide
      // makes that recovery much more aggressive.
      // Pure pursuit alone has a steady-state error through a constant radius:
      // it only reacts to the error it has already accumulated, so the car
      // spirals outward. Feed the corner forward — the Ackermann steer angle for
      // the upcoming radius, delta = wheelbase * curvature — and let pursuit
      // correct around it. steerScale converts a road-wheel angle to the
      // normalised input range, and shrinks with speed the way the steering
      // filter in Input does.
      // Both terms are now in the same sign space: positive = steer right.
      // err is positive when the aim point is to the right (above), and
      // RoadNetwork's positive curvature is a right-hander, so both add.
      const steerScale = Math.max(0.12, 0.60 - spd * 0.0042);
      const ffwd = Math.max(-0.6, Math.min(0.6, (WHEELBASE * kAim) / steerScale));
      const gain = 2.4 + Math.min(1.5, latN) * 2.4;
      const raw = Math.max(-1, Math.min(1, ffwd + err * gain));
      // Control period, clamped: ctx.dt is already the clamped render delta,
      // but a boot hitch or a tab stall can still hand us a second.
      const dt = Math.min(0.25, Math.max(1 / 240, ctx.dt || 1 / 60));
      steerSmooth += (raw - steerSmooth) * (1 - Math.exp(-STEER_RATE * dt));

      // Speed profile, solved BACKWARDS from every corner within braking range.
      // A heading-difference heuristic reacts far too late: it was still asking
      // for 184 km/h two seconds before the car left the road at a corner it
      // could never have made. For each point ahead, the corner's own limit is
      // v = sqrt(a_lat / curvature); the speed we may carry *now* and still slow
      // to that in d metres is sqrt(v^2 + 2*a_brake*d). The lowest such value
      // over the scan is the real limit.
      let target = kmh / 3.6;
      for (let d = 8; d < 260; d += 10) {
        ctx.road.sampleAt(proj.s + d, smp);
        const k = Math.abs(smp.curvature);
        if (k > 1e-5) {
          const vCorner = Math.sqrt(A_LAT / k);
          target = Math.min(target, Math.sqrt(vCorner * vCorner + 2 * A_BRAKE * d));
        }
      }
      // Off the tarmac, forget the requested pace and concentrate on getting back.
      if (offRoad) target = Math.min(target, 18);
      // …and never ask for more than this frame rate can be steered at. See
      // CTL_LANE above: this is the whole reason the Club frames were invalid.
      target = Math.min(target, (hw * CTL_LANE) / dt);
      if (window.__harnessTrace) {
        window.__ctlCap = Math.min(window.__ctlCap ?? Infinity, (hw * CTL_LANE) / dt);
      }

      ov.steer = steerSmooth;
      ov.handbrake = handbrake;
      if (spd < target * 0.97) { ov.throttle = 1; ov.brake = 0; }
      else if (spd > target * 1.06) { ov.throttle = 0; ov.brake = 0.55; }
      else { ov.throttle = 0.35; ov.brake = 0; }

      if (window.__harnessTrace) {
        const el = ctx.time - t0;
        if (Math.floor(el / 2) > (window.__traceLast ?? -1)) {
          window.__traceLast = Math.floor(el / 2);
          window.__trace.push({
            t: +el.toFixed(1), kmh: Math.round(spd * 3.6), tgt: Math.round(target * 3.6),
            // Arc-length, because a trace that cannot show WHERE the car is
            // cannot distinguish "drove badly" from "projectPoint answered from
            // the wrong branch of the circuit".
            s: Math.round(proj.s), lap: +(proj.s / ctx.road.length).toFixed(3),
            wantThr: ov.throttle, gotThr: +inp.state.throttle.toFixed(2),
            gotSteer: +inp.state.steer.toFixed(2), wantSteer: +steerSmooth.toFixed(2),
            lat: +proj.lateral.toFixed(1), hw: +hw.toFixed(2),
            gear: ctx.physics.telemetry.gear, phase: ctx.race.state.phase,
            resets: window.__resetCount ?? 0,
          });
        }
      }

      await waitFrames(1);
    }
  };

  /**
   * Place the car on the road at arc-length s, at rest, facing along the
   * spline. Every shot starts with this so shots are independent and
   * deterministic — otherwise shot N inherits wherever shot N-1 crashed.
   */
  const spawn = async (s = 0, offset = 0) => {
    const smp = mkRoadSample();
    const L = ctx.road.length;
    const sWant = ((s % L) + L) % L;
    ctx.road.sampleAt(sWant, smp);
    const pos = smp.position.clone().addScaledVector(smp.right, offset);
    const heading = Math.atan2(smp.tangent.x, smp.tangent.z);
    Object.assign(ov, { steer: 0, throttle: 0, brake: 0, handbrake: 0 });
    window.__harnessDriving = true;      // hold the controls at zero while seating
    // Queue it into the fixed step (see the note above waitFrames) and wait for
    // the car to actually BE there. A spawn that quietly does nothing is the bug
    // this whole harness pass exists to stop shipping, so it is not assumed.
    window.__pendingSpawn = { pos, heading };
    for (let i = 0; i < 90; i++) {
      await waitFrames(1);
      if (!window.__pendingSpawn && ctx.physics.position.distanceTo(pos) < 3) break;
    }
    await waitFrames(2);
    const got = ctx.road.projectPoint(ctx.physics.position.x, ctx.physics.position.z);
    const err = ctx.physics.position.distanceTo(pos);
    if (err > 5) {
      throw new Error(
        'spawn did not take: asked for s=' + Math.round(sWant) + ' m, the car is at s=' +
        Math.round(got.s) + ' m (' + err.toFixed(1) + ' m away). Something is overwriting ' +
        'the physics transform outside the fixed step — see the note above waitFrames.');
    }
    return { s: sWant, gotS: got.s, errM: err };
  };

  /**
   * Place the car at a FRACTION of the lap. Every shot uses this rather than
   * spawn(metres) — see the note above SHOTS for what absolute stations did to
   * the Club capture. Fractions outside [0,1) wrap, same as arc-length.
   */
  const spawnAt = async (frac, offset = 0) => spawn(((frac % 1) + 1) % 1 * ctx.road.length, offset);

  /**
   * DETACHED CONTINUATION FOR A MOVING SHOT — the other half of the invalid-frame
   * bug, and the half that was invisible.
   *
   * The runner used to end a shot with 'window.__harnessDriving = false', which
   * hands the controls back to a keyboard nobody is touching: throttle 0, brake
   * 0, STEER 0. The car then coasts in a dead straight line through the settle
   * frames and the screenshot. That is fine at 60 fps, where 14 settle frames is
   * 0.23 s and 12 m of straight; at 8 fps it is 1.75 s and ninety metres, which
   * is off the outside of any corner on either circuit. The car was therefore
   * released ON the road and photographed OFF it, and the report — which sampled
   * roadInfo() BEFORE the screenshot — recorded the moment it was still fine.
   *
   * So a moving shot keeps driving. This is autopilot() again, not awaited,
   * cancelled by the token bump at the start of the next shot; roadInfo() is now
   * also re-read AFTER the screenshot so the frame and the assertion are about
   * the same instant.
   */
  const holdLine = (seconds = 12) => {
    window.__keepInputs = true;
    const token = (window.__driftToken = (window.__driftToken || 0) + 1);
    void autopilot({ seconds, kmh: lastPace.kmh, offset: lastPace.offset, token });
    return token;
  };

  /**
   * One frame of held-slide control: steer where we want to GO (a near point on
   * the centreline — a short lookahead is what makes the steering read as
   * countersteer once the rear steps out) and modulate throttle on the measured
   * drift angle to keep it in a photogenic band. Writes into ov, returns state
   * for the caller's success/bail decisions. The st object carries steerSmooth
   * between frames so the caller owns the filter state.
   */
  const slideControl = (smp, fwd, aim, st, target) => {
    const p = ctx.physics.position;
    const t = ctx.physics.telemetry;
    const proj = ctx.road.projectPoint(p.x, p.z);
    ctx.road.sampleAt(proj.s, smp);
    const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
    ctx.road.sampleAt(proj.s + 14, smp);
    aim.copy(smp.position);
    fwd.set(0, 0, 1).applyQuaternion(ctx.physics.quaternion);
    // Same sign-free formulation as autopilot(): project onto cross(forward, up).
    const rgtX = -fwd.z, rgtZ = fwd.x;
    const dx = aim.x - p.x, dz = aim.z - p.z;
    const len = Math.hypot(dx, dz) || 1;
    const err = Math.atan2((dx / len) * rgtX + (dz / len) * rgtZ,
                           (dx / len) * fwd.x + (dz / len) * fwd.z);
    const raw = Math.max(-1, Math.min(1, err * 3.2));
    st.v += (raw - st.v) * 0.5;

    const slide = Math.abs(t.driftAngle);
    let slipMax = 0;
    for (let i = 0; i < t.wheels.length; i++) {
      if (t.wheels[i].slipMagnitude > slipMax) slipMax = t.wheels[i].slipMagnitude;
    }
    ov.steer = st.v;
    ov.brake = 0;
    // LEVER TAPS hold the slip the smoke and the gate both key on. With the
    // handbrake declutching, a PARTIAL lever is a torque fight (half clutch
    // against half handbrake) and re-grips the rears — measured on
    // tools/driftprobe.mjs — so the hold is bang-bang: full lever for ~0.12 s
    // whenever the slide is live but rear slip has decayed, released otherwise
    // so the clutch-kick keeps feeding the angle.
    let rearSlip = 0;
    for (let i = 2; i < t.wheels.length; i++) {
      if (t.wheels[i].slipMagnitude > rearSlip) rearSlip = t.wheels[i].slipMagnitude;
    }
    if (st.tap === undefined) st.tap = 0;
    if (st.tap > 0) st.tap -= 1 / 60;
    else if (slide > 0.14 && rearSlip < 0.5) st.tap = 0.12;
    ov.handbrake = st.tap > 0 ? 1 : 0;
    // Throttle holds the angle: more to extend the slide, less to catch it.
    ov.throttle = slide < target ? 1 : slide > target * 1.5 ? 0.15 : 0.6;
    return { slide, slipMax, lateral: Math.abs(proj.lateral), hw, kmh: t.speedAbs * 3.6 };
  };

  /**
   * One drift attempt: break traction steering INTO the corner (dir = sign of
   * the corner's curvature, positive = right-hander), then hold the slide and
   * watch the telemetry. Succeeds only when the slide is REAL and SUSTAINED:
   * drift angle above ~17 deg with live wheel slip, 40-125 km/h, on tarmac, for
   * 10 consecutive frames — the same conditions under which the smoke/skid
   * systems emit. pass09 shipped a frame with DRIFT 0 deg at 44 km/h because
   * the old burst fired on a timer with no such gate.
   * The level option escalates entry aggression across retries; level 2 adds a
   * Scandinavian-flick weight transfer before the pull.
   */
  const attemptDrift = async ({ dir = 1, level = 0, target = 0.55 }) => {
    const smp = mkRoadSample();
    const fwd = v3();
    const aim = v3();
    const st = { v: 0 };
    window.__harnessDriving = true;
    const hbTime = [0.8, 1.1, 1.3][level] || 1.3;
    const hbSteer = [0.55, 0.75, 0.9][level] || 0.9;
    const hbThr = [0.5, 0.7, 1.0][level] || 1.0;

    if (level >= 2) {
      const tf = ctx.time;
      while (ctx.time - tf < 0.35) {
        ov.steer = -dir * 0.5; ov.throttle = 1; ov.brake = 0; ov.handbrake = 0;
        await waitFrames(1);
      }
    }
    // Pull until the SPEED comes down, not for a fixed time. The handbrake now
    // declutches (VehiclePhysics), so the pull is a clean locked-rear scrub —
    // and a locked-rear car is stable at speed: rotation only develops below
    // ~65 km/h, and the release below that speed lands as a clutch-kick that
    // breaks the tail loose. Measured on tools/driftprobe.mjs: a fixed-time
    // pull released at 75+ km/h yields ~0.5 deg; released at 64 km/h it yields
    // a 15-30 deg slide. hbTime survives as the CAP so a downhill entry that
    // never slows still releases.
    const relKmh = [68, 64, 60][level] || 60;
    const t0 = ctx.time;
    while (ctx.time - t0 < hbTime + 1.2) {
      if (ctx.physics.telemetry.speedAbs * 3.6 <= relKmh) break;
      ov.steer = dir * hbSteer; ov.throttle = hbThr; ov.brake = 0; ov.handbrake = 1;
      await waitFrames(1);
    }

    st.v = dir * hbSteer;
    let okSince = -1;
    const tHold = ctx.time;
    while (ctx.time - tHold < 5) {
      const s = slideControl(smp, fwd, aim, st, target);
      if (s.lateral > s.hw * 1.25) return false;          // leaving the tarmac
      if (s.kmh < 25) return false;                        // scrubbed off, no slide came
      const live = s.slide > 0.30 && s.slide < 1.2 &&
                   s.kmh >= 40 && s.kmh <= 125 &&
                   s.slipMax > 0.4 && s.lateral <= s.hw;
      // SUSTAINED means seconds, not frames. 'okFrames >= 10' is a sixth of a
      // second at 60 fps and two full seconds at 5 fps — the same code demanded
      // a twelve-times longer slide on the machine least able to produce one,
      // which is how the drift shot failed all three attempts and fell through
      // to its "at least it is moving" branch.
      if (live) { if (okSince < 0) okSince = ctx.time; if (ctx.time - okSince >= 0.17) return true; }
      else okSince = -1;
      await waitFrames(1);
    }
    return false;
  };

  /** Detached continuation: keeps the slide alive through the screenshot. */
  const holdSlide = async (token, seconds) => {
    const smp = mkRoadSample();
    const fwd = v3();
    const aim = v3();
    const st = { v: ov.steer };
    const t0 = ctx.time;
    while (ctx.time - t0 < seconds && window.__driftToken === token) {
      const s = slideControl(smp, fwd, aim, st, 0.55);
      if (s.lateral > s.hw * 1.4) break;
      await waitFrames(1);
    }
    // Do NOT hand back a straight-line coast. Whether the slide was held for
    // the full duration or broke early, the car is mid-corner at speed and the
    // screenshot has probably not been taken yet; zeroing the steer here is the
    // same defect holdLine() exists to remove. Keep driving the line, under the
    // same token so the next shot still cancels it.
    if (window.__driftToken === token) {
      void autopilot({ seconds: 20, kmh: 85, token });
    }
  };

  /** Pick a corner worth sliding through: sustained curvature in the 45-140 m
   *  radius band on tarmac wide enough to hold an angle. */
  const findDriftCorner = () => {
    const L = ctx.road.length;
    const smp = mkRoadSample();
    // ── the width test has to be RELATIVE to the circuit ──────────────────────
    // 'hwMin < 4.0' was authored against the Grand Prix, whose carriageway runs
    // 3.7-4.2 m. The Club is 3.45-4.25 m, so an absolute 4.0 m floor rejected
    // most of it and left the search picking from a handful of candidates — the
    // same class of bug as the hard-coded shot stations. Take the circuit's own
    // median half-width and ask for a corner at least as wide as that.
    const widths = [];
    for (let s = 0; s < L; s += 25) { ctx.road.sampleAt(s, smp); widths.push(smp.halfWidth); }
    widths.sort((a, b) => a - b);
    const hwFloor = Math.min(4.0, widths[widths.length >> 1] * 0.98);
    let best = null;
    for (let s = 200; s < L - 100; s += 20) {
      let kSum = 0, kMin = Infinity, hwMin = Infinity;
      for (let d = 0; d <= 60; d += 15) {
        ctx.road.sampleAt(s + d, smp);
        const k = Math.abs(smp.curvature);
        kSum += k;
        if (k < kMin) kMin = k;
        if (smp.halfWidth < hwMin) hwMin = smp.halfWidth;
      }
      const kAvg = kSum / 5;
      if (kAvg < 0.007 || kAvg > 0.025 || kMin < 0.004 || hwMin < hwFloor) continue;
      const score = hwMin + 200 * Math.min(kAvg, 0.02);
      if (!best || score > best.score) best = { s, score };
    }
    return best ? best.s : 400;
  };

  /**
   * The full drift shot: approach a chosen corner at speed, attempt the slide
   * with escalating aggression, and only RETURN — which is what releases the
   * screenshot — while a verified slide is live (holdSlide keeps driving it,
   * detached, for the settle frames and the capture itself). Result is stashed
   * in window.__driftResult so report.json records whether the manoeuvre the
   * shot exists to judge actually happened.
   */
  const driftShot = async ({ entryKmh = 95 } = {}) => {
    const L = ctx.road.length;
    const cornerS = findDriftCorner();
    const smp = mkRoadSample();
    ctx.road.sampleAt(cornerS + 25, smp);
    const dir = smp.curvature >= 0 ? 1 : -1;
    const result = { cornerS: Math.round(cornerS), dir, attempts: 0, drifting: false };
    window.__driftResult = result;

    for (let attempt = 0; attempt < 3; attempt++) {
      result.attempts = attempt + 1;
      await spawn(((cornerS - 220) % L + L) % L);
      await autopilot({ seconds: 20, kmh: entryKmh, untilS: ((cornerS - 35) % L + L) % L });
      if (await attemptDrift({ dir, level: attempt })) {
        result.drifting = true;
        const token = (window.__driftToken = (window.__driftToken || 0) + 1);
        window.__keepInputs = true;
        holdSlide(token, 6.0);        // deliberately NOT awaited
        return result;
      }
    }
    // Every attempt failed (physics would not hold a slide). Leave the car
    // mid-corner under power so the frame is at least dynamic, and let
    // drifting:false in the report say the manoeuvre could not be produced.
    //
    // This used to set __keepInputs and stop there, which FROZE ov at whatever
    // the autopilot last wrote and started no continuation — so the car held one
    // steering angle and one throttle value through the settle frames and coasted
    // to a halt. Measured on the Club: attempt 3 of this shot captured 0 km/h.
    // A shot whose failure mode is "photograph a stationary car" is the exact
    // thing this harness now exists to prevent, so the fallback drives too.
    // 300 m of run-up, not 120: spawn() leaves the car AT REST, and 120 m from a
    // standing start into a corner the speed profile is already braking for is
    // 34 km/h by the time the shutter opens — which is a stationary-looking frame
    // by any standard the rest of this harness applies.
    await spawn(((cornerS - 300) % L + L) % L);
    await autopilot({ seconds: 22, kmh: 110, untilS: ((cornerS + 25) % L + L) % L });
    holdLine(20);
    return result;
  };

  /**
   * Bring the car to a GENUINE standstill, then hold it there. The old
   * fixed-duration version left the static detail shots rolling at 12-18 km/h,
   * so the one frame meant to showcase texel density was smeared by motion
   * blur. Condition-based: brake until stopped (with a hard time cap), then
   * keep brake+handbrake held through the screenshot via __keepInputs.
   */
  const halt = async (maxSeconds = 6) => {
    const t0 = ctx.time;
    window.__harnessDriving = true;
    Object.assign(ov, { throttle: 0, brake: 1, steer: 0, handbrake: 0 });
    while (ctx.time - t0 < maxSeconds && ctx.physics.telemetry.speedAbs > 0.3) await waitFrames(1);
    Object.assign(ov, { throttle: 0, brake: 1, steer: 0, handbrake: 1 });
    window.__keepInputs = true;
    await waitFrames(4);
  };

  /**
   * Put the light back to what the CIRCUIT declares, and report what that was.
   *
   * Every one of the ten stations below used to open with an unconditional
   * env.setTimeOfDay() / env.setWeather(), so a circuit's own conditions never
   * reached a single reviewed frame. The consequence was structural, not
   * cosmetic: thornbury-night declares 21.6 h floodlit and was photographed at
   * 17.6 / 15.0 / 12.4 / 21.9 / 14.0 / 16.8 / 6.4 / 17.2 / 10.5 / 16.2, so nine
   * of its ten frames showed 104 unlit masts standing in a sunlit field, and
   * marchbank-autodrome never once appeared at its declared 11.4 h / 0.5 cloud.
   * Four venues were reviewed as one.
   *
   * Stations that carry venue:true call this INSTEAD of overriding, so the
   * beauty set contains the venue as authored. The rest keep their fixed hours,
   * because a lighting lens still needs a noon and a dawn frame on every
   * circuit to compare against.
   */
  const circuitFloodlit = () => {
    // The AUTHORED declaration decides, when the module is reachable. The
    // props-emitter fallback below predates venues whose lamps are not stadium
    // floodlights: monte-carlo publishes its TUNNEL luminaires through the
    // same seam (conditions.floodAlwaysOn) while declaring floodlit: false —
    // it is a daylight venue, and treating any published emitter as "night
    // venue" photographed its night shot at golden hour.
    if (window.__circuitConditions) return !!window.__circuitConditions.floodlit;
    const e = ctx.env;
    return !!(e && e.state && e.state.floodlit) ||
      !!(ctx.props && ctx.props.floodlights && ctx.props.floodlights.length);
  };

  const venue = () => {
    const e = ctx.env;
    if (e && typeof e.restoreVenueConditions === 'function') return e.restoreVenueConditions();
    return null;
  };

  const cam = (mode) => { ctx.cameraRig.mode = mode; };
  const orbit = (o) => { ctx.cameraRig.orbitParams = o; };
  /**
   * Photo mode. A press still must not carry the race HUD — the pure beauty
   * shots are judged as compositions, and a lap timer stamped across them is a
   * defect the art panel correctly flagged.
   */
  const hud = (on) => {
    const el = document.getElementById('ui');
    if (el) el.style.display = on ? '' : 'none';
  };
  /**
   * Where is the car relative to the road, and what is it doing? Used to
   * assert shot validity. driftDeg/slip prove (or disprove) a live slide at
   * capture time; the env block proves which weather state was actually
   * captured — pass09's "rain or snow?" ambiguity was undecidable without it.
   */
  const roadInfo = () => {
    const p = ctx.physics.position;
    const pr = ctx.road.projectPoint(p.x, p.z);
    const t = ctx.physics.telemetry;
    let slipMax = 0;
    for (let i = 0; i < t.wheels.length; i++) {
      if (t.wheels[i].slipMagnitude > slipMax) slipMax = t.wheels[i].slipMagnitude;
    }
    const e = ctx.env.state;
    const smp = mkRoadSample();
    ctx.road.sampleAt(pr.s, smp);
    const hw = smp.halfWidth > 0.5 ? smp.halfWidth : 4;
    return {
      lateral: Number(pr.lateral.toFixed(2)),
      // The half-width the lateral offset has to be judged against, and their
      // ratio. 'onRoad' alone told a critic the car was off the road but not by
      // how much, and 0.9 m over a 3.55 m carriageway is a different defect from
      // 8.7 m over one.
      halfWidth: Number(hw.toFixed(2)),
      latN: Number((Math.abs(pr.lateral) / hw).toFixed(2)),
      s: Math.round(pr.s),
      lapFrac: Number((pr.s / ctx.road.length).toFixed(3)),
      onRoad: ctx.road.isOnRoad(p.x, p.z),
      // WHAT RESOLUTION THIS FRAME WAS ACTUALLY RENDERED AT.
      //
      // Recorded per shot so a soft pass can never again be mistaken for a soft
      // render. The whole of round 1 was scored on 1632x918 frames presented as
      // 1920x1080 and nothing in report.json said so.
      pixelRatio: Number(ctx.renderer.getPixelRatio().toFixed(3)),
      drawingBuffer: ctx.renderer.getContext().drawingBufferWidth + 'x'
        + ctx.renderer.getContext().drawingBufferHeight,
      kmh: Math.round(t.speedAbs * 3.6),
      // Measured over the shot, because the frame rate is what decides whether
      // the autopilot could hold the road at all.
      fps: window.__shotFps ?? null,
      driftDeg: Math.round(Math.abs(t.driftAngle) * 180 / Math.PI),
      slip: Number(slipMax.toFixed(2)),
      env: {
        rain: Number(e.rain.toFixed(2)),
        fog: Number(e.fogDensity.toFixed(3)),
        cloud: Number(e.cloudCover.toFixed(2)),
        timeOfDay: Number(e.timeOfDay.toFixed(1)),
      },
    };
  };

  /** Measure the achieved frame rate over 'frames' rendered frames. */
  const measureFps = async (frames = 20) => {
    const t0 = performance.now();
    await waitFrames(frames);
    window.__shotFps = Math.round((frames / (performance.now() - t0)) * 1000);
    return window.__shotFps;
  };

  return { ctx, drive, autopilot, driftShot, halt, spawn, spawnAt, holdLine, cam, orbit, hud,
           waitFrames, roadInfo, measureFps, env: ctx.env, venue, circuitFloodlit };
})();
`;

async function run() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-angle=metal',
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--enable-gpu-rasterization',
      '--disable-features=CalculateNativeWinOcclusion',
      '--force-color-profile=srgb',
      '--hide-scrollbars',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const page = await browser.newPage({
    viewport: { width: W, height: H },
    deviceScaleFactor: 1,
  });

  // ── which circuit to capture.
  //
  // There is more than one now, and the choice is made BEFORE the world builds
  // (Terrain grading, Scatter and Props are all shaped around the road
  // corridor, so it cannot be changed at runtime) — the start screen persists
  // it to localStorage under 'horizondrive.circuit' and RoadNetwork reads it
  // through src/world/circuits.ts. A fresh Playwright context has empty
  // storage, so without this the harness can only ever capture the default
  // layout, whatever else is added.
  //
  // Seeding the same key the menu writes means `--circuit` exercises the real
  // path rather than a back channel. Omitting the flag leaves storage untouched
  // and the behaviour is exactly what it was.
  if (CIRCUIT) {
    await page.addInitScript((cid) => {
      try { localStorage.setItem('horizondrive.circuit', cid); } catch { /* private mode */ }
    }, CIRCUIT);
  }

  // ── kill vite's HMR socket for this page.
  //
  // This harness shares one dev server with every other agent working the tree,
  // and a full ten-shot run is minutes long, so it reliably straddles somebody
  // else's save. Vite answers a save with a full page reload, which destroys
  // the execution context mid-shot; the run then dies with "Execution context
  // was destroyed, most likely because of a navigation" and — before this — was
  // reported as though the game had failed to boot, which is a lie about the
  // circuit. Two of five runs died this way while reviewing the second circuit,
  // and with two circuits to capture, every review pass costs twice the harness
  // time and the flake rate doubles with it.
  //
  // `location.reload` cannot be redefined (Chrome makes it non-configurable)
  // and stubbing `/@vite/client` means reimplementing a version-specific
  // module. Blocking the socket is neither: with no socket the client never
  // receives an update message, so the page keeps running the build it loaded
  // at boot. That is also what SHOULD be captured — one coherent snapshot of
  // the tree, not whatever it drifted into halfway through the run.
  //
  // Lifted verbatim from tools/probe71.mjs, where it was already doing this job.
  await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => { /* never connect */ });

  const logs = [];
  page.on('console', (m) => logs.push({ type: m.type(), text: m.text() }));
  page.on('pageerror', (e) => logs.push({ type: 'pageerror', text: String(e && e.stack || e) }));

  // Shadow setPixelRatio the moment the renderer exists, before the governor's
  // first cooldown expires. Shadowing the METHOD (rather than calling it once)
  // is what makes it stick: PerfGovernor calls it again every 2.5 s.
  if (PIN_DPR) {
    await page.addInitScript(() => {
      const install = () => {
        const g = window.__game;
        if (!g || !g.renderer) return false;
        const r = g.renderer;
        if (r.__dprPinned) return true;
        r.__dprPinned = true;
        const orig = r.setPixelRatio.bind(r);
        r.setPixelRatio = () => orig(1);
        orig(1);
        return true;
      };
      const t = setInterval(() => { if (install()) clearInterval(t); }, 50);
    });
  }

  const report = {
    url: URL_, width: W, height: H,
    pinnedPixelRatio: PIN_DPR,
    /** What was ASKED for. `circuitBuilt` below is what the world was made of. */
    circuit: CIRCUIT || '(stored default)',
    circuitRequested: CIRCUIT || null,
    circuitBuilt: null,
    /**
     * Frames that were produced but are not fit to be reviewed, with the reason.
     * A critic pass should refuse to score a run where this is non-empty; `ok`
     * is false whenever it is.
     */
    invalid: [],
    /** Things that are wrong but do not invalidate the frame (e.g. no live drift). */
    warnings: [],
    shots: [], logs, ok: false,
  };

  try {
    // ── THE MAIN SCREEN IS PART OF THE CAPTURE, AND SO IS THE HANDOVER.
    //
    // The circuit menu skips itself under `navigator.webdriver`, which is the
    // right call — it keeps this harness and the other fifty probes working —
    // but the consequence was that everything except one hand-run probe
    // exercised a code path NO PLAYER EVER TAKES, and no art-critic pass could
    // ever see the first screen of the game. `--circuit` and `?circuit=` route
    // around the menu too, so even the per-circuit captures skipped it.
    //
    // So the run now goes THROUGH it: `?menu=1` forces the real screen, the
    // circuit is picked with real key events, and Enter hands over. That also
    // puts the sequence that actually ships — menu → onExit cross-fade →
    // hadUserGesture() → audio.resume() at boot — under the standing gate.
    // `--skip-menu` restores the old straight-to-world path.
    const menuURL = SKIP_MENU
      ? URL_
      : URL_ + (URL_.includes('?') ? '&' : '?') + 'menu=1';
    await page.goto(menuURL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (!SKIP_MENU) {
      await page.waitForFunction('!!window.__menu', null, { timeout: 30000, polling: 100 });
      // entry stagger (max 690ms) + the open trace (430 + 1100ms) + settle
      await page.waitForTimeout(2400);
      const ids = await page.evaluate(() => window.__menu.ids);
      const want = CIRCUIT && ids.includes(CIRCUIT)
        ? CIRCUIT
        : await page.evaluate(() => window.__menu.selected);
      const target = Math.max(0, ids.indexOf(want));
      await page.keyboard.press('Home');
      for (let i = 0; i < target; i++) {
        await page.keyboard.press('ArrowRight');
        await page.waitForTimeout(140);
      }
      // let the newly selected card finish tracing before the frame is taken
      await page.waitForTimeout(1500);
      const menuFile = join(OUT, '00-main-menu.png');
      await page.screenshot({ path: menuFile, type: 'png' });
      report.shots.push({
        name: '00-main-menu',
        caption:
          'Circuit select — the first screen of the game, driven with real key ' +
          'events and handed over with Enter.',
        file: menuFile,
        selected: await page.evaluate(() => window.__menu.selected),
      });
      await page.keyboard.press('Enter');
    }

    // Wait for boot to publish the context.
    await page.waitForFunction('!!window.__game', null, { timeout: BOOT_TIMEOUT, polling: 250 });
    // Let shaders finish compiling and the first frames settle.
    await page.waitForFunction('window.__game.frame > 40', null, { timeout: 60000, polling: 100 });

    // ── WHICH CIRCUIT DID WE ACTUALLY BUILD?
    //
    // The authoritative answer, read off the built road rather than inferred
    // from what was requested. Nothing else in this report recorded it:
    // `roadInfo()` returns lateral/onRoad/kmh/drift/env and no circuit
    // identity, so a stale or typo'd id produced a full ten-frame capture of
    // the wrong layout under the right label. Both numbers go into report.json
    // so a critic reading the file can see them agree.
    report.circuitBuilt = await page.evaluate(() => ({
      id: window.__game.road.circuitId,
      lengthM: Math.round(window.__game.road.length),
    }));
    if (CIRCUIT && report.circuitBuilt.id !== CIRCUIT) {
      throw new Error(
        `CIRCUIT MISMATCH: asked for "${CIRCUIT}", the world was built from ` +
        `"${report.circuitBuilt.id}" (${report.circuitBuilt.lengthM} m). ` +
        `An unrecognised id falls back to the default layout without a word — ` +
        `known ids: ${knownCircuitIds.join(', ') || '(could not read circuits.ts)'}.`,
      );
    }
    process.stdout.write(
      `  circuit: ${report.circuitBuilt.id}  ${(report.circuitBuilt.lengthM / 1000).toFixed(3)} km` +
      `${CIRCUIT ? ' (requested, and confirmed against the built road)' : ' (stored default)'}\n`,
    );

    report.gl = await page.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      const d = gl && gl.getExtension('WEBGL_debug_renderer_info');
      const r = window.__game.renderer;
      return {
        renderer: d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'unknown',
        vendor: d ? gl.getParameter(d.UNMASKED_VENDOR_WEBGL) : 'unknown',
        tier: window.__game.quality.tier,
        pixelRatio: r.getPixelRatio(),
        drawCalls: r.info.render.calls,
        triangles: r.info.render.triangles,
        programs: r.info.programs ? r.info.programs.length : -1,
        textures: r.info.memory.textures,
        geometries: r.info.memory.geometries,
      };
    });

    await page.addScriptTag({ content: HARNESS });
    if (flag('trace')) await page.evaluate('window.__harnessTrace = true');

    // Measure SUSTAINED fps. This must warm up first: the scene compiles ~430
    // shader programs, and measuring immediately after boot reports the compile
    // cost as if it were the frame rate. That produced a "12 fps" reading whose
    // own ablation then showed 60 fps a few seconds later — a pure artefact.
    report.fps = await page.evaluate(async () => {
      const ctx = window.__game;
      await new Promise((r) => setTimeout(r, 4000));          // let compilation settle
      const f0 = ctx.frame, t0 = performance.now();
      await new Promise((r) => setTimeout(r, 3000));
      return Math.round(((ctx.frame - f0) / (performance.now() - t0)) * 1000);
    });
    report.programs = await page.evaluate(() => window.__game.renderer.info.programs.length);

    const preselect = WANT.includes('all')
      ? SHOTS
      : SHOTS.filter((s) => WANT.some((w) => s.name.includes(w)));
    // Street-venue signature stations (tunnel, harbour, casino) exist only
    // where the venue builds those things; on every other circuit they are
    // dropped from 'all' silently rather than failing their gates.
    const isStreet = await page.evaluate(
      () => !!(window.__circuitVenue && window.__circuitVenue.street));
    const shots = preselect.filter((s) => !s.street || isStreet);

    for (const shot of shots) {
      // Retry loop. A shot is attempted, its frame is written, the frame is
      // JUDGED, and only a frame that passes ends the loop.
      let attempt = 0;
      /** The best attempt so far: {score, rec, png}. Written to disk at the end. */
      let best = null;
      for (;;) {
        attempt++;
        const t0 = Date.now();
        try {
          const before = await page.evaluate(
            `(async () => {
               const { drive, autopilot, driftShot, halt, spawn, spawnAt, holdLine, cam, orbit,
                       hud, env, waitFrames, roadInfo, measureFps,
                       venue, circuitFloodlit } = window.__harness;
               window.__trace = []; window.__traceLast = -1; window.__resetCount = 0;
               // Cancel any detached continuation from the previous shot and
               // start this one with clean input ownership.
               window.__driftToken = (window.__driftToken || 0) + 1;
               window.__keepInputs = false;
               window.__driftResult = null;
               window.__shotFps = null;
               ${shot.setup}
               // A MOVING shot keeps driving through the settle frames and the
               // screenshot. Releasing the controls hands the car a dead-straight
               // coast with zero steering, which at a low frame rate is tens of
               // metres of it — see holdLine(). A drift shot has already started
               // its own continuation, and a static shot is holding the brake.
               if (['moving', 'drifting'].indexOf(${JSON.stringify(shot.expect || null)}) >= 0
                   && !window.__keepInputs) holdLine(20);
               if (!window.__keepInputs) window.__harnessDriving = false;
               // The frame rate is measured OVER the settle frames, not before
               // them. Measuring first added a second wait of the same length to
               // every shot, which doubled the delay between "the state this shot
               // wanted is now true" and the shutter — measured on the Club, that
               // let a verified drift decay from a live slide to 1 degree before
               // the frame was taken. Same settle as always, now instrumented.
               await measureFps(${shot.settle ?? 14});
               return { ...roadInfo(), drift: window.__driftResult,
                        trace: window.__trace.slice(), resets: window.__resetCount };
             })()`,
          );
          const file = join(OUT, `${shot.name}.png`);
          // To a BUFFER, not to disk: an attempt only earns the filename by
          // beating every attempt before it (see scoreAttempt).
          const png = await page.screenshot({ type: 'png' });
          // ── ASSERT AGAINST THE FRAME, NOT AGAINST A MOMENT BEFORE IT ────────
          // roadInfo() used to be sampled inside the evaluate above and the
          // screenshot taken afterwards, so the report described the car up to a
          // few hundred milliseconds before the pixels were read. Read it again
          // now and gate on BOTH: whatever the car did between the two, one of
          // them saw it.
          const after = await page.evaluate('window.__harness.roadInfo()');
          const problems = gateShot(shot, before, after);
          // Soft problems are retried exactly like hard ones, and only downgrade
          // to a warning once the retries are gone.
          const soft = softGateShot(shot, before, after);
          const rec = {
            name: shot.name, caption: shot.caption, expect: shot.expect || null, file,
            ms: Date.now() - t0, attempt, ...before,
            atCapture: {
              kmh: after.kmh, lateral: after.lateral, latN: after.latN,
              halfWidth: after.halfWidth, onRoad: after.onRoad, lapFrac: after.lapFrac,
            },
            valid: problems.length === 0,
            problems,
            warnings: soft,
          };
          if (flag('trace') && before.trace) { for (const r of before.trace) process.stdout.write('      ' + JSON.stringify(r) + '\n'); }
          process.stdout.write(
            `  ${problems.length ? '✗' : '✓'} ${shot.name}` +
            `${attempt > 1 ? ` (attempt ${attempt})` : ''}` +
            `  ${after.kmh} km/h  lat=${after.lateral}m/${after.halfWidth}m` +
            `  ${after.onRoad ? 'ON ROAD' : 'OFF ROAD'}  ${after.fps ?? '?'} fps` +
            `  drift=${before.driftDeg}°/slip=${before.slip}` +
            (before.drift ? `  [drift ${before.drift.drifting ? 'LIVE' : 'FAILED'} after ${before.drift.attempts} attempt(s)]` : '') +
            (before.env.rain > 0 ? `  rain=${before.env.rain} fog=${before.env.fog}` : '') + `\n`,
          );
          for (const pr of problems) process.stdout.write(`      INVALID: ${pr}\n`);
          const score = scoreAttempt(problems, soft, after);
          if (best === null || score > best.score) best = { score, rec, png };
          const lastChance = attempt > RETRIES;
          if (problems.length === 0 && soft.length === 0) break;
          if (lastChance) break;
          for (const w of soft) process.stdout.write(`      SOFT: ${w}\n`);
          process.stdout.write(`      retrying (${attempt}/${RETRIES})\n`);
        } catch (e) {
          const msg = String(e && e.message || e);
          const lost = isNavigationLoss(msg);
          // Losing the page is not something a retry can fix, and re-running the
          // shot would just burn the timeout again.
          if (lost || attempt > RETRIES) {
            // Only record the throw if no earlier attempt produced a frame —
            // otherwise the commit below files the good one and this would file
            // a second, duplicate record for the same shot.
            if (best === null) {
              report.shots.push({ name: shot.name, expect: shot.expect || null, error: msg,
                                  attempt, valid: false, lostToNavigation: lost });
            }
            process.stdout.write(`  ${lost ? '↻' : '✗'} ${shot.name}: ${msg}\n`);
            break;
          }
          process.stdout.write(`  ✗ ${shot.name}: ${msg}\n      retrying (${attempt}/${RETRIES})\n`);
        }
      }
      // Commit the best attempt, and say so when it was not the last one.
      if (best !== null) {
        writeFileSync(best.rec.file, best.png);
        if (best.rec.attempt !== attempt) {
          process.stdout.write(`      kept attempt ${best.rec.attempt} of ${attempt} (the best one)\n`);
        }
        for (const w of best.rec.warnings || []) {
          const line = `${shot.name}: ${w}`;
          if (!report.warnings.includes(line)) report.warnings.push(line);
          process.stdout.write(`      WARNING: ${line}\n`);
        }
        report.shots.push(best.rec);
      }
    }
    // ── `ok` MEANS EVERY REQUESTED FRAME IS USABLE ────────────────────────────
    //
    // It used to mean `shots.some(s => !s.error)`: one shot that did not throw
    // made a run of ten frames a success, and six frames of a parked car in a
    // field were reported ok. It now means every shot that was asked for was
    // produced, and every one of them passed its gate.
    const captured = report.shots.filter((s) => s.name !== '00-main-menu');
    report.invalid = captured.filter((s) => !s.valid).map((s) => ({
      name: s.name, problems: s.problems || [s.error || 'no frame produced'],
    }));
    report.ok = captured.length === shots.length && report.invalid.length === 0;
  } catch (e) {
    const msg = String(e && e.message || e);
    report.fatal = String(e && e.stack || e);
    // ── "the page went away under us" is not "the game is broken".
    //
    // These two used to print the same word. A vite reload triggered by another
    // agent's save kills the execution context mid-run, and the harness said
    // FATAL and exited non-zero exactly as it does for a genuinely broken
    // build — so a lost run was indistinguishable from a circuit defect, and
    // was filed as one. The HMR socket is blocked above, which should stop this
    // happening at all; this branch is what says so honestly if it still does.
    report.lostToNavigation = isNavigationLoss(msg);
    process.stdout.write(
      report.lostToNavigation
        ? `LOST: the page navigated out from under the harness (${msg}).\n` +
          `      This is the harness losing its page, NOT the game failing to boot ` +
          `and NOT a defect in the circuit. Re-run.\n`
        : `FATAL: ${msg}\n`,
    );
  } finally {
    await browser.close();
    writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  }

  const errs = logs.filter((l) => l.type === 'error' || l.type === 'pageerror');
  const valid = report.shots.filter((s) => s.name !== '00-main-menu' && s.valid).length;
  const total = report.shots.filter((s) => s.name !== '00-main-menu').length;
  process.stdout.write(
    `\n${report.ok ? 'OK' : (report.lostToNavigation ? 'LOST (re-run)' : 'FAILED')}  ` +
    `circuit=${(report.circuitBuilt && report.circuitBuilt.id) || 'unknown'}  ` +
    `gl=${report.gl && report.gl.renderer}  fps=${report.fps}  ` +
    `draws=${report.gl && report.gl.drawCalls}  tris=${report.gl && report.gl.triangles}  ` +
    `errors=${errs.length}  frames ${valid}/${total} valid\n`,
  );
  // ── SAY WHICH FRAMES ARE NOT WORTH LOOKING AT, LOUDLY ─────────────────────
  // The whole point of the gate is that a critic pass must not be run against
  // frames like these, and a critic pass is started by a human reading this line.
  for (const bad of report.invalid) {
    process.stdout.write(`  UNUSABLE  ${bad.name}\n`);
    for (const pr of bad.problems) process.stdout.write(`              ${pr}\n`);
  }
  if (report.invalid.length) {
    process.stdout.write(
      `  → DO NOT SCORE THIS RUN. ${report.invalid.length} of ${total} frames do not show ` +
      `what they exist to show.\n`);
  }
  for (const w of report.warnings) process.stdout.write(`  WARNING   ${w}\n`);
  for (const e of errs.slice(0, 12)) process.stdout.write(`  [${e.type}] ${e.text.slice(0, 300)}\n`);
  // 3 = "we lost the page", distinct from 1 = "the build is bad" and 2 = "bad
  // arguments", so a CI step or a wrapper script can retry the one that is
  // worth retrying without treating a real failure as flake.
  process.exit(report.ok && errs.length === 0 ? 0 : (report.lostToNavigation ? 3 : 1));
}

run();
