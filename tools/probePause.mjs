#!/usr/bin/env node
/** Esc pause: is the audio context suspended, is the Change-circuit button there, does it reach the menu? */
import { chromium } from 'playwright';
const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/?circuit=ashcombe-gp', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game && window.__game.frame > 90', null, { timeout: 150000 });
// a real gesture so the AudioContext exists
await page.mouse.click(640, 360);
await page.waitForTimeout(1500);
const before = await page.evaluate(() => {
  const a = window.__game.audio;
  return { state: a && a.ac ? a.ac.state : 'none' };
}).catch(() => ({ state: 'unreadable' }));
await page.keyboard.press('Escape');
await page.waitForTimeout(800);
const paused = await page.evaluate(() => ({
  paused: window.__game.paused,
  acState: window.__game.audio && window.__game.audio.ac ? window.__game.audio.ac.state : 'none',
  btn: !!Array.from(document.querySelectorAll('button')).find((b) => /change circuit/i.test(b.textContent || '')),
}));
// click the button and see if the menu comes up
await page.evaluate(() => {
  const b = Array.from(document.querySelectorAll('button')).find((x) => /change circuit/i.test(x.textContent || ''));
  if (b) b.click();
});
let menu = false;
try {
  await page.waitForFunction('!!window.__menu', null, { timeout: 60000 });
  menu = true;
} catch { /* stays false */ }
console.log(JSON.stringify({ acBefore: before.state, afterEsc: paused, menuReached: menu }));
await browser.close();
