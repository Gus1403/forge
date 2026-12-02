// Regenerates Forge's brand files from the one anvil path (web/src/anvil.ts): the favicon (SVG that follows the
// system's light or dark mode, plus a 32 px PNG), the app icons (white anvil on the periwinkle tile: 192, 512, a
// maskable 512 with the anvil inside the safe zone, the 180 px Apple touch icon), the notification badge, the og image
// (anvil and wordmark on cream) and the 512 master. Run: node web/scripts/brand-icons.mjs
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANVIL_D, BRAND } from '../src/anvil.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pub = join(here, '..', 'public');

/** The anvil on a square canvas of `size`, its 24-unit box scaled to `scale` of the canvas and centred. */
const anvil = (size, fill, scale) => {
  const k = (size * scale) / 24;
  const off = (size - 24 * k) / 2;
  return `<path d="${ANVIL_D}" fill="${fill}" transform="translate(${off} ${off}) scale(${k})"/>`;
};
const svg = (size, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${body}</svg>`;

const files = {
  // the favicon: ink on a light tab, white on a dark one
  'favicon.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>path{fill:${BRAND.ink}}@media (prefers-color-scheme:dark){path{fill:#fff}}</style><path d="${ANVIL_D}"/></svg>`,
  // the app icon as SVG (the manifest's "any" size)
  'app-icon.svg': svg(512, `<rect width="512" height="512" rx="112" fill="${BRAND.tile}"/>${anvil(512, '#fff', 0.64)}`),
};
for (const [name, text] of Object.entries(files)) writeFileSync(join(pub, name), text + '\n');
writeFileSync(join(here, 'anvil-512.svg'), svg(512, anvil(512, BRAND.ink, 1)) + '\n');

const pngs = [
  { name: 'favicon-32.png', size: 32, body: anvil(32, BRAND.ink, 1), transparent: true },
  { name: 'icon-192.png', size: 192, body: `<rect width="192" height="192" rx="42" fill="${BRAND.tile}"/>${anvil(192, '#fff', 0.64)}`, transparent: true },
  { name: 'icon-512.png', size: 512, body: `<rect width="512" height="512" rx="112" fill="${BRAND.tile}"/>${anvil(512, '#fff', 0.64)}`, transparent: true },
  // maskable: full bleed, the anvil well inside the 80 % safe circle
  { name: 'icon-maskable-512.png', size: 512, body: `<rect width="512" height="512" fill="${BRAND.tile}"/>${anvil(512, '#fff', 0.5)}`, transparent: false },
  // iOS rounds it itself: full bleed
  { name: 'apple-touch-icon.png', size: 180, body: `<rect width="180" height="180" fill="${BRAND.tile}"/>${anvil(180, '#fff', 0.6)}`, transparent: false },
  // the Android notification badge is a white silhouette
  { name: 'badge-96.png', size: 96, body: anvil(96, '#fff', 0.92), transparent: true },
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const p of pngs) {
    await page.setViewportSize({ width: p.size, height: p.size });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg(p.size, p.body)}</body></html>`);
    await page.screenshot({ path: join(pub, p.name), omitBackground: p.transparent, clip: { x: 0, y: 0, width: p.size, height: p.size } });
  }
  // the og image: the anvil and the wordmark on cream
  await page.setViewportSize({ width: 1200, height: 630 });
  await page.setContent(`<html><head><link href="https://fonts.googleapis.com/css2?family=Geist:wght@600&display=block" rel="stylesheet"></head>
  <body style="margin:0;width:1200px;height:630px;background:${BRAND.cream};display:flex;align-items:center;justify-content:center;gap:44px">
  <svg viewBox="0 6 24 12" width="300" height="150"><path d="${ANVIL_D}" fill="${BRAND.ink}"/></svg>
  <span style="font:600 168px/1 Geist, 'Helvetica Neue', Arial, sans-serif;letter-spacing:-.03em;color:${BRAND.ink}">Forge</span></body></html>`);
  await page.evaluate(() => document.fonts.ready).catch(() => {});
  await page.screenshot({ path: join(pub, 'og.png') });
} finally {
  await browser.close();
}
console.log('brand files written to web/public and web/scripts/anvil-512.svg');
