// Iteration-6 web flows against e2e/mock-server.mjs (docs/ref-api.md, "Iteration 6", point 9).
// Builds nothing: run `npm --prefix web run build` first. Usage: node e2e/it6-ui.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';

const PORT = 4795;
const base = `http://127.0.0.1:${PORT}`;
const out = join(import.meta.dirname, 'verify', 'it6');
const rows = [];
const shots = [];
let mock;

const until = async (fn, ms = 5000) => {
  const stop = Date.now() + ms;
  let last;
  while (Date.now() < stop) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw last || new Error('timed out');
};
const log = async () => (await fetch(`${base}/__mock/log`)).json();
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const findLog = async (pred) => until(async () => (await log()).find(pred));

async function startMock() {
  mock = spawn(process.execPath, [join(import.meta.dirname, 'mock-server.mjs')], { env: { ...process.env, MOCK_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await until(async () => (await fetch(`${base}/api/state`)).ok, 8000);
}

async function run(mode) {
  const phone = mode.startsWith('phone');
  const dark = mode.endsWith('dark');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    colorScheme: dark ? 'dark' : 'light',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  const errors = [];
  // the one failure the flow provokes on purpose (Archivar answered 500)
  let deliberate = 0;
  page.on('pageerror', (e) => errors.push(`page: ${e.message}`));
  page.on('console', (e) => {
    if (e.type() !== 'error') return;
    if (deliberate && /status of 500/.test(e.text())) return void deliberate--;
    errors.push(`console: ${e.text()}`);
  });
  page.on('requestfailed', (r) => !r.failure()?.errorText?.includes('ERR_ABORTED') && errors.push(`request: ${r.url()} ${r.failure()?.errorText}`));
  let n = 0;
  const snap = async (label, always = false) => {
    if (dark && !always) return;
    const name = `${mode}-${String(++n).padStart(2, '0')}-${label}.png`;
    await page.screenshot({ path: join(out, name) });
    shots.push(name);
    if (phone) assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${label}: phone page overflows sideways`);
  };
  const step = async (label, fn) => {
    try {
      await fn();
      rows.push([mode, label, 'PASS']);
    } catch (err) {
      rows.push([mode, label, 'FAIL']);
      await page.screenshot({ path: join(out, `${mode}-FAIL-${label.replace(/\W+/g, '-')}.png`) }).catch(() => {});
      throw new Error(`${mode} · ${label}: ${err.stack || err}`);
    }
  };
  const row = (id) => page.locator(`.ir[data-id="${id}"]`);
  const toast = (text) => page.locator('.toast.show', { hasText: text }).waitFor({ timeout: 4000 });

  await post('/__mock/reset');
  try {
    await step('Para ti is the default view, groups in order with counts', async () => {
      await page.goto(base + '/');
      await page.locator('.inbox .ig').first().waitFor();
      const heads = await page.locator('.inbox .ig h3').allInnerTexts();
      assert.deepEqual(heads.map((h) => h.replace(/\s+/g, ' ').trim()), ['Te preguntan 7', 'Para revisar 2', 'Decisiones de rutinas 1', 'Quietas sin decir qué sigue 2']);
      assert.match(await page.locator('.g-old .tg').innerText(), /Viejas \(1\)/);
      assert.equal(await page.locator('.tabs a').first().innerText().then((t) => t.replace(/\s+/g, ' ').trim()), 'Para ti 10');
      assert.equal(await page.locator('.bell b').innerText(), '10');
      assert.equal(await row('x:e4').count(), 0, 'old items folded');
      // the one waiting longest first
      const asks = await page.locator('.g-asks .ir').evaluateAll((els) => els.map((e) => e.dataset.id));
      assert.deepEqual(asks, ['x:e3', 'x:e2', 'q:prog-theme', 'x:e1', 'q:prog-build', 'x:e5', 'q:prog-navigation']);
      assert.match(await row('q:prog-theme').innerText(), /Sugiere: Hoy/);
      // a page to answer: Abrir página, no Sí/No, no raw link, and who asks
      const pageRow = row('x:e5');
      assert.equal(await pageRow.getByRole('link', { name: /Abrir página/ }).getAttribute('href'), 'https://docs.example.test/pages/Xb12-temas_otono');
      assert.equal(await pageRow.getByRole('link', { name: /Abrir página/ }).getAttribute('target'), '_blank');
      assert.equal(await pageRow.getByRole('button', { name: /^(Sí|No)$/ }).count(), 0);
      assert.deepEqual(await pageRow.locator('.ia .btn').allInnerTexts(), ['Abrir página', 'Responder', 'Descartar']);
      assert.doesNotMatch(await pageRow.innerText(), /https?:|walk-theme:/);
      assert.equal(await pageRow.locator('.from').innerText(), 'de prog-theme');
      assert.equal(await row('x:e1').locator('.from').count(), 0, 'no "de" line when the title already says who');
      // a long recommendation: two lines, then all of it on a click
      const rec = row('q:prog-theme').locator('.irc');
      assert.ok(await rec.evaluate((el) => el.scrollHeight > el.clientHeight + 1), 'clamped');
      assert.equal(await row('q:prog-theme').locator('.mm').innerText(), 'Ver todo');
      await row('q:prog-theme').locator('.ixs').click();
      assert.ok(await rec.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), 'expanded');
      assert.match(await rec.innerText(), /capturas\.$/);
      assert.ok(!page.url().includes('#/card'), 'expanding does not open the card');
      await row('q:prog-theme').locator('.ixs').click();
      assert.equal(await page.locator('.g-review .ir[data-id="v:prog-docs"] a.btn').getAttribute('href'), `/api/cards/prog-docs/file?path=${encodeURIComponent('/srv/forja/files/catalogo/entrega.html')}`);
      await snap('para-ti', true);
    });

    await step('Programas: three visible columns, quiet and delivery lines, no green', async () => {
      await page.locator('.tabs a', { hasText: 'Programas' }).click();
      await page.locator('.card[data-id="prog-calendario"]').waitFor();
      if (!phone) {
        const cols = await page.locator('.col h4').allInnerTexts();
        assert.deepEqual(cols.map((c) => c.replace(/\d+/g, '').trim()), ['Por hacer', 'Trabajando', 'Lista para revisar']);
      }
      assert.match(await page.locator('.card[data-id="prog-calendario"] .why.soft').innerText(), /^Quieta desde hace 2 h$/);
      assert.equal(await page.locator('.card[data-id="prog-queue"] .why.soft').innerText(), 'El programa se cerró');
      assert.match(await page.locator('.card[data-id="prog-reporte"] .dl').innerText(), /Reporte semanal de pruebas listo/);
      assert.equal(await page.locator('.card[data-id="prog-correos"]').count(), 0, 'closed cards hidden');
      const green = await page.evaluate(() => [...document.querySelectorAll('.boardview *')].filter((el) => getComputedStyle(el).backgroundColor === 'rgb(5, 150, 105)').length);
      assert.equal(green, 0);
      await snap('programas');
    });

    await step('Card view: terminal left, Entrega and Archivos y enlaces right, Detalles folded', async () => {
      await page.locator('.tabs a').first().click();
      await row('v:prog-docs').locator('a.ih').click();
      await page.waitForURL('**/#/card/prog-docs');
      await page.locator('.xterm-screen').waitFor();
      await until(async () => (await page.locator('.xterm-screen').innerText()).includes('Entregué'));
      assert.equal(await page.locator('textarea[aria-label^="Escríbele"]').count(), 0, 'no composer');
      assert.equal(await page.getByRole('button', { name: 'Dictar' }).count(), 0, 'no microphone');
      if (phone) {
        assert.match(await page.locator('.osum.dl').innerText(), /Entrega\s+Catálogo importado/i);
        await snap('tarjeta-entrega-plegada');
        await page.locator('.osum.dl .more').click();
      }
      const panel = page.locator('.oi.rich');
      assert.match(await panel.locator('.sec.dlv .lab').innerText(), /Entrega/i);
      assert.match(await panel.locator('.sec.dlv').innerText(), /Catálogo importado/);
      const links = panel.locator('.sec.links li a');
      assert.equal(await links.count(), 4);
      const hrefs = await links.evaluateAll((els) => els.map((e) => [e.getAttribute('href'), e.getAttribute('target')]));
      assert.deepEqual(hrefs[0], ['https://app.example.test/tasks', '_blank']);
      assert.ok(hrefs.slice(1).every(([h]) => h.startsWith('/api/cards/prog-docs/file?path=%2Fsrv%2Fforja%2Ffiles%2F')));
      const file = await page.request.get(base + hrefs[2][0]);
      assert.equal(file.headers()['content-type'], 'application/pdf');
      if (!phone) {
        assert.equal(await panel.locator('.sec.fold .tg').getAttribute('aria-expanded'), 'false');
        assert.equal(await panel.getByLabel('Etapa').count(), 0, 'Detalles folded');
        await panel.locator('.sec.fold .tg').click();
        await panel.getByLabel('Etapa').waitFor();
        await panel.locator('.sec.fold .tg').click();
      }
      if (phone) await page.locator('.oi.rich').evaluate((el) => el.scrollIntoView({ block: 'end' }));
      await snap('tarjeta-entrega', true);
    });

    await step('Drop two files on the terminal: overlay, both uploaded in order', async () => {
      if (phone) await page.locator('.open').evaluate((el) => el.scrollTo(0, 0));
      const before = (await log()).length;
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['PNG-BYTES-1'], 'foto.png', { type: 'image/png' }));
        dt.items.add(new File(['%PDF-1.4 informe'], 'informe de octubre.pdf', { type: 'application/pdf' }));
        window.__dt = dt;
        const target = document.querySelector('.term');
        target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await page.locator('.tdrop', { hasText: 'Suelta para enviar a la sesión' }).waitFor();
      await snap('soltar-archivo');
      await page.evaluate(() => document.querySelector('.term').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__dt })));
      await toast('Listo: la ruta quedó escrita en la terminal');
      assert.equal(await page.locator('.tdrop').count(), 0);
      const ups = await until(async () => {
        const l = (await log()).slice(before).filter((e) => e.filename);
        return l.length === 2 && l;
      });
      assert.deepEqual(ups.map((u) => [u.path, u.filename, u.contentType, Buffer.from(u.bytes, 'base64').toString(), u.session]), [
        ['/api/cards/prog-docs/upload', 'foto.png', 'image/png', 'PNG-BYTES-1', '$13'],
        ['/api/cards/prog-docs/upload', 'informe de octubre.pdf', 'application/pdf', '%PDF-1.4 informe', '$13'],
      ]);
      await until(async () => (await page.locator('.xterm-screen').innerText()).replace(/\s+/g, '').includes('0000-informe-de-octubre.pdf'));
      await snap('subido');
    });

    await step('Paste: an image uploads as pegado-…png, text still goes to the terminal', async () => {
      const before = (await log()).length;
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['SCREENSHOT'], 'image.png', { type: 'image/png' }));
        document.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      });
      const up = await until(async () => (await log()).slice(before).find((e) => e.filename));
      assert.match(up.filename, /^pegado-\d{8}-\d{6}\.png$/);
      assert.equal(Buffer.from(up.bytes, 'base64').toString(), 'SCREENSHOT');
      if (!phone) {
        await page.evaluate(() => {
          const dt = new DataTransfer();
          dt.setData('text/plain', 'texto pegado');
          document.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        });
        await findLog((e) => e.ws === 'prog-docs' && e.input.includes('texto pegado'));
        assert.equal((await log()).slice(before).filter((e) => e.filename).length, 1, 'text paste uploads nothing');
      }
    });

    await step('Paperclip opens a file picker and uploads', async () => {
      const before = (await log()).length;
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.tclip').click()]);
      assert.ok(chooser.isMultiple());
      await chooser.setFiles([
        { name: 'notas.txt', mimeType: 'text/plain', buffer: Buffer.from('uno') },
        { name: 'plano.dwg', mimeType: 'application/octet-stream', buffer: Buffer.from('dos') },
      ]);
      const ups = await until(async () => {
        const l = (await log()).slice(before).filter((e) => e.filename);
        return l.length === 2 && l;
      });
      assert.deepEqual(ups.map((u) => u.filename), ['notas.txt', 'plano.dwg']);
      await toast('Listo');
    });

    if (!phone) {
      await step('Copy out: OSC 52 from tmux lands in the clipboard', async () => {
        await page.evaluate(() => navigator.clipboard.writeText(''));
        const text = 'tema final: 799 MXN ñ';
        await post('/__mock/scenario', { term: { card: 'prog-docs', data: `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07` } });
        await until(async () => (await page.evaluate(() => navigator.clipboard.readText())) === text);
        await toast('Copiado');
        // a request to read the clipboard is ignored
        await post('/__mock/scenario', { term: { card: 'prog-docs', data: '\x1b]52;c;?\x07' } });
        await page.waitForTimeout(200);
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
      });
      await step('Ctrl+C copies a native selection and sends nothing; without one it sends ^C', async () => {
        await page.evaluate(() => navigator.clipboard.writeText(''));
        const box = await page.locator('.xterm-screen').boundingBox();
        await page.mouse.move(box.x + 4, box.y + 6);
        await page.mouse.down();
        await page.mouse.move(box.x + 300, box.y + 6, { steps: 8 });
        await page.mouse.up();
        const before = (await log()).length;
        await page.keyboard.press('Control+c');
        const copied = await until(async () => page.evaluate(() => navigator.clipboard.readText()));
        assert.match(copied, /❯/);
        await page.waitForTimeout(200);
        assert.equal((await log()).slice(before).filter((e) => e.ws).length, 0, 'nothing sent with a selection');
        await page.locator('.xterm-screen').click({ position: { x: 20, y: box.height - 20 } });
        await page.keyboard.press('Control+c');
        await findLog((e) => e.ws === 'prog-docs' && e.input === '\x03');
      });
    }

    await step('Para ti actions: Sí, Responder, external Sí and Descartar', async () => {
      await page.goto(base + '/#/inbox');
      await row('q:prog-theme').locator('button', { hasText: /^Sí$/ }).click();
      await row('q:prog-theme').waitFor({ state: 'detached' });
      const ans = await findLog((e) => e.path === '/api/cards/prog-theme/answer');
      assert.deepEqual(ans.body, { questionId: 'q1', text: 'Sí', affirm: true });
      assert.equal(ans.session, '$12');

      await row('q:prog-build').locator('button', { hasText: 'Responder' }).click();
      await row('q:prog-build').locator('textarea').fill('Usa el de pruebas');
      await snap('responder');
      if (phone) await row('q:prog-build').locator('button', { hasText: 'Enviar' }).click();
      else await row('q:prog-build').locator('textarea').press('Enter');
      await row('q:prog-build').waitFor({ state: 'detached' });
      assert.deepEqual((await findLog((e) => e.path === '/api/cards/prog-build/answer')).body, { questionId: 'q2', text: 'Usa el de pruebas', affirm: false });

      await row('x:e1').locator('button', { hasText: /^Sí$/ }).click();
      await row('x:e1').waitFor({ state: 'detached' });
      assert.deepEqual((await findLog((e) => e.path === '/api/inbox/x:e1/answer')).body, { text: 'Sí' });
      await row('x:e3').locator('button', { hasText: 'Descartar' }).click();
      await row('x:e3').waitFor({ state: 'detached' });
      await findLog((e) => e.path === '/api/inbox/x:e3/dismiss');
      assert.equal(await page.locator('.tabs a').first().innerText().then((t) => t.replace(/\s+/g, ' ').trim()), 'Para ti 6');
    });

    await step('Viejas: folded, then Descartar todas', async () => {
      await page.locator('.g-old .tg').click();
      await row('x:e4').waitFor();
      await snap('viejas');
      await page.locator('.g-old button', { hasText: 'Descartar todas' }).click();
      await page.locator('.g-old').waitFor({ state: 'detached' });
      assert.deepEqual((await findLog((e) => e.path === '/api/inbox/dismiss')).body, { ids: ['x:e4'] });
    });

    await step('Review: Falta algo inline, then Cerrar', async () => {
      await row('v:prog-reporte').locator('button', { hasText: 'Falta algo…' }).click();
      await row('v:prog-reporte').locator('textarea').fill('Falta la comparación por sucursal');
      await row('v:prog-reporte').locator('button', { hasText: 'Enviar' }).click();
      await row('v:prog-reporte').waitFor({ state: 'detached' });
      assert.deepEqual((await findLog((e) => e.path === '/api/cards/prog-reporte/missing')).body, { text: 'Falta la comparación por sucursal' });
      await row('v:prog-docs').locator('button', { hasText: 'Cerrar' }).click();
      await row('v:prog-docs').waitFor({ state: 'detached' });
      await findLog((e) => e.path === '/api/cards/prog-docs/close');
    });

    await step('Quiet: a failed Archivar comes back with an error; Preguntarle', async () => {
      await post('/__mock/scenario', { failNext: '/api/cards/prog-queue/close' });
      deliberate = 1;
      await row('z:prog-queue').locator('button', { hasText: 'Archivar' }).click();
      await toast('No se pudo. Intenta de nuevo.');
      await row('z:prog-queue').waitFor();
      assert.equal(deliberate, 0, 'the provoked 500 was seen');
      await row('z:prog-calendario').locator('button', { hasText: 'Preguntarle' }).click();
      await row('z:prog-calendario').waitFor({ state: 'detached' });
      await findLog((e) => e.path === '/api/cards/prog-calendario/nudge');
      await snap('para-ti-despues');
    });

    await step('Closed card shows Cerrada with Reabrir; a card sent back shows Entrega anterior', async () => {
      await page.goto(base + '/#/card/prog-docs');
      if (phone) await page.locator('.osum .more, .osum[aria-expanded]').first().click();
      const dlv = page.locator('.oi.rich .sec.dlv');
      await dlv.waitFor();
      assert.match(await dlv.innerText(), /Cerrada · \d+ \w+/);
      if (phone) await page.locator('.oi.rich').evaluate((el) => el.scrollIntoView({ block: 'end' }));
      await snap('tarjeta-cerrada');
      await dlv.locator('button', { hasText: 'Reabrir' }).click();
      await findLog((e) => e.path === '/api/cards/prog-docs/reopen');
      await page.goto(base + '/#/card/prog-reporte');
      if (phone) await page.locator('.osum').first().click();
      assert.match(await page.locator('.oi.rich .sec.dlv .lab').innerText(), /Entrega anterior/i);
    });

    await step('Programas: Cerradas toggle and Reabrir', async () => {
      await page.goto(base + '/#/b/programas');
      const tg = page.locator('.cerradas .tg');
      assert.match(await tg.innerText(), /Cerradas \(2\)/);
      await tg.click();
      await page.locator('.cerradas li[data-id="prog-correos"]').waitFor();
      await snap('cerradas');
      await page.locator('.cerradas li[data-id="prog-correos"] button', { hasText: 'Reabrir' }).click();
      await findLog((e) => e.path === '/api/cards/prog-correos/reopen');
      await page.locator('.cerradas li[data-id="prog-correos"]').waitFor({ state: 'detached' });
    });

    await step('Clientes: four derived columns, last message lines, no drag', async () => {
      await page.locator('.tabs a', { hasText: 'Clientes' }).click();
      await page.locator('.card[data-id="customer-022"]').waitFor();
      await page.locator('.card[data-id="customer-019"]').waitFor();
      if (!phone) {
        const cols = await page.locator('.col h4').allInnerTexts();
        assert.deepEqual(cols.map((c) => c.replace(/\d+/g, '').trim()), ['Te necesita', 'Por contestar', 'Esperando al cliente', 'Dormida']);
        assert.equal(await page.locator('.col[data-col="1"] .card[data-id="customer-022"]').count(), 1);
        assert.equal(await page.locator('.col[data-col="3"] .card[data-id="customer-019"]').count(), 1);
      }
      const lines = await page.locator('.card.cust .chat').allInnerTexts();
      assert.equal(lines.length, 6);
      for (const l of lines) assert.match(l, /^(Cliente|Nosotros) · (\d{2}:\d{2}|ayer \d{2}:\d{2}|\d{1,2} \w+) · «.+»$/);
      assert.match(await page.locator('.card[data-id="customer-034"] .chat').innerText(), /^Nosotros · ayer \d{2}:\d{2} · «/);
      assert.equal(await page.locator('.card[draggable="true"]').count(), 0);
      assert.match(await page.locator('.card[data-id="customer-022"] .nm2').innerText(), /Mira Example · Search/);
      await snap('clientes');
    });

    await step('Rutinas: open routine shows Historial', async () => {
      await page.locator('.tabs a', { hasText: 'Rutinas' }).click();
      await page.locator('.card[data-id="routine-seo"]').click();
      await page.waitForURL('**/#/card/routine-seo');
      if (phone) await page.locator('.osum').first().click();
      const hist = page.locator('.oi.rich .sec.hist');
      await hist.waitFor();
      assert.match(await hist.locator('.lab').innerText(), /Historial/i);
      assert.equal(await hist.locator('li').count(), 5);
      const first = await hist.locator('li').first().innerText();
      assert.match(first, /Hoy/);
      assert.match(await hist.locator('li').nth(3).innerText(), /No corrió/);
      assert.equal(await hist.locator('li a').count(), 2);
      if (phone) await page.locator('.oi.rich').evaluate((el) => el.scrollIntoView({ block: 'end' }));
      await snap('rutina-historial', true);
    });

    await step('Empty Para ti says "Nada te espera."', async () => {
      await page.goto(base + '/#/inbox');
      // act on everything left
      for (const id of await page.locator('.ir').evaluateAll((els) => els.map((e) => e.dataset.id))) {
        if (id.startsWith('x:')) await row(id).locator('button', { hasText: 'Descartar' }).click();
        else if (id.startsWith('q:')) await row(id).locator('button', { hasText: /^No$/ }).click();
        else if (id.startsWith('z:')) await row(id).locator('button', { hasText: 'Archivar' }).click();
        else if (id.startsWith('v:')) await row(id).locator('button', { hasText: 'Cerrar' }).click();
        else continue;
        await row(id).waitFor({ state: 'detached' });
      }
      // the routine decision only opens its result; it leaves when the routine runs again
      assert.deepEqual(await page.locator('.ir').evaluateAll((els) => els.map((e) => e.dataset.id)), ['r:routine-changes']);
      await post('/__mock/scenario', { routineOk: 'routine-changes' });
      await page.getByText('Nada te espera.').waitFor();
      assert.equal(await page.locator('.tabs a').first().innerText(), 'Para ti');
      await snap('nada-te-espera');
    });

    await step('zero console errors', async () => assert.deepEqual(errors, []));
  } finally {
    await browser.close();
  }
}

let failed = null;
try {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await startMock();
  for (const mode of ['desk-light', 'phone-light', 'desk-dark', 'phone-dark']) await run(mode);
} catch (err) {
  failed = err;
} finally {
  mock?.kill();
}
console.log('\nMODE | STEP | RESULT');
for (const r of rows) console.log(r.join(' | '));
console.log(`\nScreenshots (${shots.length}): ${shots.join(', ')}`);
if (failed) {
  console.error(String(failed.stack || failed));
  process.exitCode = 1;
} else console.log(`ALL PASS (${rows.length})`);
