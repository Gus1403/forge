import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium, webkit, devices } = require('../e2e/node_modules/playwright');
const NodeWebSocket = require('../server/node_modules/ws');

const base = process.env.FORJA_URL?.replace(/\/$/, '');
const out = process.env.FORJA_VERIFY_OUT;
const id = process.env.CF_ACCESS_CLIENT_ID;
const secret = process.env.CF_ACCESS_CLIENT_SECRET;
if (!base || !out || !id || !secret) { console.error('Required: FORJA_URL, FORJA_VERIFY_OUT, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET'); process.exit(1); }
await mkdir(out, { recursive: true });
const headers = { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret };
if (process.env.FORJA_VERIFY_JWT) headers['Cf-Access-Jwt-Assertion'] = process.env.FORJA_VERIFY_JWT;
const rows = [];
let failed = false;
for (const [name, type] of [['chromium', chromium], ['webkit', webkit]]) {
  let browser;
  try { browser = await type.launch({ headless: true }); }
  catch (error) {
    const message = String(error.message);
    const libraries = [...new Set([...message.matchAll(/lib[\w.+-]+\.so[\w.]*/g)].map(match => match[0]))];
    const missingDeps = name === 'webkit' && /Host system is missing dependencies/.test(message);
    rows.push([name, '-', missingDeps ? `SKIP: missing ${libraries.join(', ')}` : `FAIL: ${message.split('\n')[0]}`]);
    if (!missingDeps) failed = true;
    continue;
  }
  try {
    for (const [mode, options] of [
      ['desktop', { viewport: { width: 1440, height: 900 } }],
      ['iphone14', { ...devices['iPhone 14'] }],
    ]) {
      const context = await browser.newContext({ ...options, extraHTTPHeaders: headers, serviceWorkers: 'block' });
      let activeFeed;
      const feeds = new Set();
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
        const filtered = route.request().headers();
        for (const key of Object.keys(filtered)) if (key.toLowerCase().startsWith('cf-access-')) delete filtered[key];
        return route.continue({ headers: filtered });
      });
      await context.routeWebSocket(/\/ws\/term/, route => {
        if (!activeFeed || new URL(route.url()).searchParams.get('card') !== activeFeed.card) { void route.close(); return; }
        activeFeed.route = route;
        for (const frame of activeFeed.frames) route.send(frame);
        route.onMessage(() => {}); // Read-only: never forward browser input to a card.
      });
      const page = await context.newPage();
      const errors = []; const csp = [];
      // serviceWorkers:'block' (line above) makes Playwright touch navigator.serviceWorker in every frame; inside a
      // decision page's sandboxed iframe (opaque origin) that throws. It is this script's own probe, not the board.
      page.on('pageerror', error => { if (!/serviceWorker.*sandboxed and lacks the 'allow-same-origin' flag/.test(error.message)) errors.push(error.message); });
      // a service token may not read a session's conversation (docs/ref-api.md: 403 by design); every Claude card asks it
      // The list requests recoverable threads on load. A service identity
      // must be refused, even on an empty board.
      const deleted = base + '/api/deleted';
      const ownerOnly = message => /status of 403/.test(message.text()) && (message.location()?.url === deleted || /\/api\/(events\?conversation=|cards\/[^/?]+\/conversation)/.test(message.location()?.url || ''));
      page.on('console', message => { if (message.type() === 'error' && !ownerOnly(message)) errors.push(message.text()); if (/content security policy|violates the following/i.test(message.text())) { const at = message.location(); csp.push(`${message.text()} [source: ${at?.url || 'unknown'}:${at?.lineNumber ?? '?'}]`); } });
      page.on('requestfailed', request => { if (!request.failure()?.errorText?.includes('ERR_ABORTED')) errors.push(`${request.url()} ${request.failure()?.errorText}`); });
      try {
        const stateResponse = await context.request.get(base + '/api/state');
        if (stateResponse.status() !== 200) throw new Error(`state HTTP ${stateResponse.status()}`);
        const state = await stateResponse.json();
        const deletedResponse = await context.request.get(deleted, { maxRedirects: 0 });
        if (deletedResponse.status() !== 403 || (await deletedResponse.json()).error !== 'forbidden') {
          throw new Error(`expected forbidden for deleted threads, got HTTP ${deletedResponse.status()}`);
        }
        // a terminal session: a protocol one (Texto en vivo) has a Registro tab, not a Terminal to draw
        const sessions = state.cards.filter(card => card.kind === 'session' && card.session && card.transport !== 'protocol');
        if (!sessions.length) throw new Error('no live session card');
        // Forge: the list of threads (the phone's home) and Para ti
        for (const [tab, hash] of [['lista', '#/'], ['para-ti', '#/inbox']]) {
          await page.goto(`${base}/${hash}`);
          await page.locator('.app').waitFor();
          await page.locator('[aria-busy="true"]').waitFor({ state: 'hidden', timeout: 15000 });
          await page.screenshot({ path: join(resolve(out), `${name}-${mode}-${tab}.png`) });
          if (mode === 'iphone14' && !await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)) throw new Error(`${tab}: horizontal overflow`);
        }
        let rendered = false;
        for (const session of sessions) {
          activeFeed = await new Promise((resolve, reject) => {
            const ws = new NodeWebSocket(`${base.replace(/^http/, 'ws')}/ws/term?card=${encodeURIComponent(session.id)}`, { headers: { ...headers, Origin: base }, handshakeTimeout: 10000 });
            const feed = { card: session.id, ws, frames: [], route: null };
            feeds.add(ws);
            ws.on('open', () => resolve(feed));
            ws.on('message', (data, binary) => {
              const frame = binary ? data : data.toString();
              feed.frames.push(frame); if (feed.frames.length > 50) feed.frames.shift();
              try { feed.route?.send(frame); } catch { /* Browser navigated away. */ }
            });
            ws.on('unexpected-response', (_request, response) => { response.resume(); reject(new Error(`WS HTTP ${response.statusCode}`)); });
            ws.on('error', error => reject(new Error(`WS ${error.code || error.name}`)));
          });
          await page.goto(`${base}/#/card/${encodeURIComponent(session.id)}`);
          // a Claude session card opens on Conversación: this check is about the terminal, so it moves to that tab
          await page.locator('.xterm-screen, .thead .tabs').first().waitFor();
          if (await page.locator('.thead .tabs').count()) await page.locator('.thead .tabs [role="tab"]', { hasText: 'Terminal' }).click();
          await page.locator('.xterm-screen').waitFor();
          try {
            await page.waitForFunction(() => !!document.querySelector('.xterm-screen')?.innerText.trim(), null, { timeout: 8000 });
            rendered = true; break;
          } catch { activeFeed.ws.close(); activeFeed = null; }
        }
        if (!rendered) {
          await page.waitForTimeout(500);
          if (!((await page.locator('.xterm-screen').innerText()).trim())) throw new Error('no session rendered visible terminal text');
        }
        await page.waitForTimeout(500);
        await page.screenshot({ path: join(resolve(out), `${name}-${mode}-terminal.png`) });
        if (mode === 'iphone14' && !await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)) throw new Error('terminal: horizontal overflow');
        await page.goto(`${base}/#/new`);
        await page.locator('.newv .ccb textarea').waitFor();
        await page.screenshot({ path: join(resolve(out), `${name}-${mode}-new.png`) });
        if (mode === 'iphone14' && !await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)) throw new Error('new: horizontal overflow');
        if (errors.length || csp.length) throw new Error(`${errors.length} console/page/network errors, ${csp.length} CSP violations: ${[...errors, ...csp].slice(0, 2).join('; ')}`);
        rows.push([name, mode, 'PASS']);
      } catch (error) { rows.push([name, mode, `FAIL: ${error.message}`]); failed = true; }
      for (const upstream of feeds) upstream.terminate();
      await context.close();
    }
  } finally { await browser.close(); }
}
console.log('BROWSER | MODE | RESULT');
for (const row of rows) console.log(row.join(' | '));
console.log(`Screenshots: ${resolve(out)}`);
if (failed) process.exitCode = 1;
