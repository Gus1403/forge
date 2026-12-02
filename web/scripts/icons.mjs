// Regenerates the PNG icons in public/ from the letter mark. Run: node scripts/icons.mjs
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const mark = 'M186 136h156v48H238v62h88v46h-88v84h-52z';
const svg = (rx, scale) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="100%" height="100%"><rect width="512" height="512" rx="${rx}" fill="#0f172a"/><g transform="translate(256 256) scale(${scale}) translate(-256 -256)"><path d="${mark}" fill="#fff"/></g></svg>`;
const icons = [
  ['icon-192.png', 192, 112, 1, true],
  ['icon-512.png', 512, 112, 1, true],
  ['icon-maskable-512.png', 512, 0, 0.72, false],
  ['apple-touch-icon.png', 180, 0, 0.9, false],
];
// Android draws the notification badge from the alpha channel only: the bare mark, no tile.
const badge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="150 120 228 272" width="100%" height="100%"><path d="${mark}" fill="#fff"/></svg>`;
icons.push(['badge-96.png', 96, badge, 0, true]);
const browser = await chromium.launch();
for (const [name, size, rx, scale, transparent] of icons) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block}</style>${typeof rx === 'string' ? rx : svg(rx, scale)}`);
  await page.screenshot({ path: path.join(pub, name), omitBackground: transparent });
  await page.close();
}
await browser.close();
console.log('icons written');
