#!/usr/bin/env node
/**
 * Diff the two cache keys of a doubled material. three keys each material's
 * program Map BY the cache key string, so printing both keys of a material that
 * holds two programs shows exactly which parameter differed between the boot
 * compile and steady state. No inference required.
 */
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal','--ignore-gpu-blocklist','--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game', null, { timeout: 120000, polling: 200 });
await page.waitForFunction('window.__game.frame > 120', null, { timeout: 90000 });

const out = await page.evaluate(() => {
  const ctx = window.__game;
  const r = ctx.renderer;
  const found = [];
  const seen = new Set();
  ctx.scene.traverse((o) => {
    if (found.length >= 4) return;
    const ms = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
    for (const m of ms) {
      if (!m || seen.has(m.uuid) || found.length >= 4) continue;
      seen.add(m.uuid);
      const props = r.properties.get(m);
      if (!props || !props.programs || props.programs.size < 2) continue;
      found.push({
        material: m.name || m.type,
        object: o.name || o.type,
        count: props.programs.size,
        keys: [...props.programs.keys()],
      });
    }
  });
  return found;
});

for (const f of out) {
  console.log(`\n=== ${f.object} / ${f.material} — ${f.count} programs ===`);
  const [a, b] = f.keys;
  if (!b) { console.log('  only one key?'); continue; }
  // Cache keys are comma/pipe-joined parameter lists. Diff them token-wise.
  const ta = String(a).split(','), tb = String(b).split(',');
  const maxLen = Math.max(ta.length, tb.length);
  const diffs = [];
  for (let i = 0; i < maxLen; i++) if (ta[i] !== tb[i]) diffs.push({ i, a: ta[i], b: tb[i] });
  console.log(`  key A length ${String(a).length}, key B length ${String(b).length}, ${ta.length} vs ${tb.length} tokens`);
  if (!diffs.length) { console.log('  IDENTICAL token lists (difference is not comma-separated)'); 
    console.log('  A tail: ...' + String(a).slice(-160));
    console.log('  B tail: ...' + String(b).slice(-160));
  } else {
    console.log(`  ${diffs.length} differing token(s):`);
    for (const d of diffs.slice(0, 12)) console.log(`    [${d.i}]  A="${d.a}"   B="${d.b}"`);
  }
}
await browser.close();
