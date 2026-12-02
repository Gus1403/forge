// Screenshots of the maqueta build (dist-maqueta/, served under /maqueta/ like the live board does) at
// desktop and phone size, light and dark. Usage: node scripts/maqueta-shots.mjs <output dir>
// Fails on any console error. Build first: MAQUETA_DATA=<file> npx vite build --mode maqueta
import { chromium } from 'playwright';
import http from 'node:http';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist-maqueta');
const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/maqueta-shots.mjs <output dir>');
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/maqueta/')) return res.writeHead(404).end();
  let file = path.join(root, decodeURIComponent(url.pathname.slice('/maqueta/'.length)) || 'index.html');
  if (!file.startsWith(root)) return res.writeHead(403).end();
  try {
    if (statSync(file).isDirectory()) file = path.join(file, 'index.html');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(readFileSync(file));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/maqueta/`;

const browser = await chromium.launch();
const errors = [];
const shots = [];
const VIEWS = {
  desk: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

async function run(view, scheme) {
  const context = await browser.newContext({ ...VIEWS[view], colorScheme: scheme, locale: 'es-MX', timezoneId: 'America/Mexico_City' });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && errors.push(`[${view} ${scheme}] ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`[${view} ${scheme}] ${e.message}`));
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(350);
    const file = path.join(out, `${view}-${scheme}-${name}.png`);
    await page.screenshot({ path: file });
    shots.push(file);
    const o = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (o > 0) errors.push(`[${view} ${scheme}] horizontal overflow ${o}px at ${name}`);
  };
  const desk = view === 'desk';
  const state = async () => page.evaluate(async () => (await (await fetch('maqueta-seed.json')).json()));
  await page.goto(`${BASE}${desk ? '#/inbox' : '#/'}`);
  await page.waitForSelector('.side .row[data-id]');
  const seed = await state();
  await shot(desk ? '01-lista-y-para-ti' : '01-lista');
  if (!desk) {
    await page.goto(`${BASE}#/inbox`);
    await page.waitForSelector('.ptv');
    await shot('01b-para-ti');
  }

  // a thread with an open question pinned above its composer
  const asking = seed.cards.find((c) => c.board === 'programas' && c.session && c.questions?.some((q) => !q.page && Date.now() - Date.parse(q.askedAt) < 6 * 864e5));
  if (asking) {
    await page.goto(`${BASE}#/card/${encodeURIComponent(asking.id)}`);
    await page.waitForSelector('.qp');
    await shot('02-hilo-pregunta');
  }

  // the stored page in the document panel
  const stored = seed.cards.find((c) => c.questions?.some((q) => q.page?.state === 'tablero'));
  if (stored) {
    const q = stored.questions.find((x) => x.page?.state === 'tablero');
    await page.goto(`${BASE}#/inbox/${encodeURIComponent(`c:${stored.id}`)}`);
    await page.locator('.ptv .tabs [role="tab"]', { hasText: 'Todas' }).click();
    await page.locator(`.ptl .it[data-q="${q.id}"]`).click();
    await page.locator('.dec [data-page]').click();
    await page.waitForSelector('.dp .pg iframe');
    await shot('03-pagina-en-panel');
  }

  // an expired page
  const expired = seed.cards.find((c) => c.id !== stored?.id && c.questions?.some((q) => q.page?.state === 'expired' && Date.now() - Date.parse(q.askedAt) < 6 * 864e5));
  if (expired) {
    const q = expired.questions.find((x) => x.page?.state === 'expired');
    await page.goto(`${BASE}#/inbox/${encodeURIComponent(`c:${expired.id}`)}`);
    await page.locator('.ptv .tabs [role="tab"]', { hasText: 'Todas' }).click();
    await page.locator(`.ptl .it[data-q="${q.id}"]`).click();
    await page.locator('.dec [data-page]').click();
    await page.waitForSelector('.dp .pgx');
    await shot('04-pagina-expirada');
  }

  // a thread that stopped (round 4: its header is its name)
  const stopped = seed.cards.find((c) => c.board === 'programas' && c.why === 'stopped' && c.session);
  if (stopped) {
    await page.goto(`${BASE}#/card/${encodeURIComponent(stopped.id)}`);
    await page.waitForSelector('.thead h1');
    await shot('05-hilo-se-detuvo');
  }

  // Antiguas open (Para ti, Todas)
  await page.goto(`${BASE}#/inbox`);
  if (await page.locator('.ptv .tabs [role="tab"]', { hasText: 'Todas' }).count()) {
    await page.locator('.ptv .tabs [role="tab"]', { hasText: 'Todas' }).click();
    if (await page.locator('.g-old .tg').count()) {
      await page.locator('.g-old .tg').click();
      await page.locator('.g-old').scrollIntoViewIfNeeded();
      await shot('06-antiguas');
    }
  }
  await context.close();
}

let failed = false;
try {
  for (const view of ['desk', 'phone']) for (const scheme of ['light', 'dark']) await run(view, scheme);
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await browser.close();
  server.close();
}
console.log(shots.join('\n'));
console.log(`console errors: ${errors.length}`);
for (const e of errors) console.log(`  ${e}`);
if (failed || errors.length) process.exit(1);
console.log('maqueta shots: OK');
