// Usage: node e2e/staging-shots.mjs <tag>  -> e2e/verify/review/<tag>-{desk,phone}-*.png
// Read-only screenshots of the staging Para ti (no clicks; terminals in original size, never fit).
import { chromium } from 'playwright';
const [tag] = process.argv.slice(2);
const out = new URL('./verify/review/', import.meta.url).pathname;
const browser = await chromium.launch({ headless: true });
for (const [mode, opts] of [['desk', { viewport: { width: 1440, height: 900 } }], ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]) {
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript(() => localStorage.setItem('forja.term.fit', '0'));
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:4782/#/inbox');
  await page.locator('.inbox .ig').first().waitFor({ timeout: 20000 });
  await page.screenshot({ path: `${out}${tag}-${mode}-para-ti.png` });
  await page.locator('.scroll').evaluate((el) => el.scrollBy(0, 700));
  await page.screenshot({ path: `${out}${tag}-${mode}-para-ti-2.png` });
  await page.goto('http://127.0.0.1:4782/#/card/routine-tratos');
  await page.waitForTimeout(2500);
  if (mode === 'phone') { await page.locator('.osum').first().click().catch(() => {}); await page.locator('.oi.rich').evaluate((el) => el.scrollIntoView({ block: 'start' })).catch(() => {}); }
  await page.screenshot({ path: `${out}${tag}-${mode}-rutina.png` });
  await ctx.close();
}
await browser.close();
