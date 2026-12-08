#!/usr/bin/env node
/** Boot the LIVE GitHub Pages build and prove the game runs there. */
import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'] });
const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await p.goto('https://ramonlinares.github.io/horizon-drive/?circuit=ashcombe-gp', { waitUntil: 'domcontentloaded' });
await p.waitForFunction('!!window.__game && window.__game.frame > 90', null, { timeout: 180000 });
const info = await p.evaluate(() => ({
  frame: window.__game.frame,
  draws: window.__game.renderer.info.render.calls,
  assist: window.__game.physics.assistLevel,
}));
console.log(JSON.stringify({ boots: true, ...info, consoleErrors: errors.length }));
await b.close();
