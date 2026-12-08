#!/usr/bin/env node
/**
 * probe91 — does the start screen still work now that the registry has four
 * circuits instead of two?
 *
 * NOT A TEST OF THE MENU'S DESIGN. `src/ui/MainScreen.ts` belongs to another
 * agent and has its own probes (72, 76). This checks only the thing THIS change
 * put at risk: the screen was built, laid out and measured against a registry
 * of two, and adding two more is a change to its input that nobody who owns it
 * has seen. A four-card row that overflows its container, or a card whose plan
 * canvas never draws, would ship as a broken first screen.
 *
 * So it asserts four narrow, structural facts and nothing about taste:
 *
 *   1. one selectable card per registered circuit, with the right ids;
 *   2. every card is inside the viewport and none overlaps another;
 *   3. every card's plan canvas has actually drawn something (a circuit whose
 *      outline threw would render an empty box and still pass a DOM check);
 *   4. selecting the new night circuit and starting actually boots THAT layout.
 *
 * `?menu=1` is the documented way to force the screen under automation.
 *
 *   node tools/probe91.mjs
 */
import { chromium } from 'playwright';

const arg = (k, d) => {
  const eq = process.argv.find((v) => v.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return d;
};
const ORIGIN = new URL(arg('url', 'http://127.0.0.1:5199')).origin;
const num = (v, d = 1) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v));
const pad = (s, n) => String(s).padEnd(n);

let fail = 0;
const check = (name, ok, detail) => {
  if (!ok) fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${pad(name, 46)} ${detail}`);
};

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});

// Two viewports: the one the menu was designed against and a laptop, because
// the risk this probe exists for is a row that fitted two cards and does not
// fit four.
for (const vp of [{ width: 1920, height: 1080 }, { width: 1280, height: 800 }]) {
  console.log(`\n████ ${vp.width}×${vp.height}\n`);
  const ctxP = await browser.newContext({ viewport: vp });
  const page = await ctxP.newPage();
  await page.routeWebSocket(/vite-hmr|ws:\/\/|wss:\/\//, () => { /* never connect */ });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  await page.goto(`${ORIGIN}/?menu=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[role="radio"]', { timeout: 120000 });
  await page.waitForTimeout(1400);

  const seen = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[role="radio"]')];
    const vw = window.innerWidth, vh = window.innerHeight;
    return cards.map((c) => {
      const r = c.getBoundingClientRect();
      const cv = c.querySelector('canvas');
      let drawn = 0;
      if (cv && cv.width > 0 && cv.height > 0) {
        try {
          const g = cv.getContext('2d');
          const px = g.getImageData(0, 0, cv.width, cv.height).data;
          for (let i = 3; i < px.length; i += 4 * 5) if (px[i] > 8) drawn++;
        } catch { drawn = -1; }
      }
      return {
        id: c.dataset.id || null,
        label: (c.querySelector('.ms-name') || {}).textContent || '',
        rect: { x: r.x, y: r.y, w: r.width, h: r.height },
        inView: r.x >= -1 && r.y >= -1 && r.right <= vw + 1 && r.bottom <= vh + 1,
        canvasPx: cv ? cv.width * cv.height : 0,
        drawnSamples: drawn,
      };
    });
  });

  const ids = await page.evaluate(async () => {
    const M = await import('/src/world/circuits.ts');
    return M.CIRCUITS.map((c) => c.id);
  });

  check('one card per registered circuit', seen.length === ids.length,
    `${seen.length} cards, ${ids.length} circuits`);
  check('card ids match the registry',
    seen.every((s, i) => s.id === ids[i]),
    seen.map((s) => s.id).join(', '));
  check('every card is inside the viewport', seen.every((s) => s.inView),
    seen.filter((s) => !s.inView).map((s) => s.id).join(', ') || 'all in');

  let overlap = '';
  for (let i = 0; i < seen.length && !overlap; i++) {
    for (let j = i + 1; j < seen.length; j++) {
      const a = seen[i].rect, b = seen[j].rect;
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
        overlap = `${seen[i].id} ∩ ${seen[j].id}`;
        break;
      }
    }
  }
  check('no two cards overlap', !overlap, overlap || 'none');
  // A plan that threw would leave an empty canvas, which no DOM assertion sees.
  check('every plan canvas drew something', seen.every((s) => s.drawnSamples > 20),
    seen.map((s) => `${s.id}:${s.drawnSamples}`).join('  '));
  check('no console errors on the menu', errors.length === 0, `${errors.length}`);
  for (const e of errors.slice(0, 4)) console.log(`        ERROR ${e.slice(0, 150)}`);
  console.log('        card widths: ' + seen.map((s) => `${s.id} ${num(s.rect.w, 0)}×${num(s.rect.h, 0)}`).join('  '));

  // ── the seam: pick the night circuit and start.
  if (vp.width === 1280) {
    const night = seen.findIndex((s) => s.id === 'thornbury-night');
    if (night >= 0) {
      await page.locator('[role="radio"]').nth(night).click();
      await page.keyboard.press('Enter');
      const built = await page.evaluate(() => new Promise((r) => {
        const t = setTimeout(() => r(null), 200000);
        const i = setInterval(() => {
          if (window.__game && window.__game.road) {
            clearInterval(i); clearTimeout(t);
            r({ id: window.__game.road.layoutStats().circuitId,
              hours: window.__game.env.state.timeOfDay,
              masts: window.__game.props ? window.__game.props.floodlights.length : -1 });
          }
        }, 250);
      }));
      check('choosing the night circuit boots the night circuit',
        !!built && built.id === 'thornbury-night', built ? built.id : 'never booted');
      check('and it is actually night, with the rigs up',
        !!built && Math.abs(built.hours - 21.6) < 0.1 && built.masts > 80,
        built ? `${num(built.hours, 2)} h, ${built.masts} masts` : '—');
    }
  }
  await ctxP.close();
}

await browser.close();
console.log(`\n  ${fail === 0 ? 'THE START SCREEN SURVIVES A FOUR-CIRCUIT REGISTRY' : `${fail} CHECK(S) FAILED`}\n`);
process.exit(fail === 0 ? 0 : 1);
