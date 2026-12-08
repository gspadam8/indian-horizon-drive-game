#!/usr/bin/env node
/** What material is the /guidePost/.test(n) post actually drawn with, and what else stands at the verge? */
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto('http://127.0.0.1:5199/?circuit=ashcombe-gp', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('!!window.__game && !!window.__game.road', null, { timeout: 150000 });
await page.waitForFunction('window.__game.frame > 90', null, { timeout: 120000 });

const out = await page.evaluate(() => {
  const g = window.__game;
  const found = [];
  g.scene.traverse((o) => {
    if (!o.isMesh && !o.isInstancedMesh) return;
    const n = o.name || '';
    if (/post|guide|delin|bollard|marker/i.test(n)) {
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      found.push({
        name: n, type: o.type, count: o.count ?? 1, visible: o.visible,
        mat: m && {
          type: m.type, metalness: m.metalness, roughness: m.roughness,
          color: m.color && m.color.getHexString(), hasMetalMap: !!m.metalnessMap,
          emissive: m.emissive && m.emissive.getHexString(), emissiveIntensity: m.emissiveIntensity,
          envMapIntensity: m.envMapIntensity,
        },
      });
    }
  });
  return found;
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
