// A card file that cannot be shown: a person who opened it sees one plain sentence, an API caller the JSON error.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FileProblem } from './kept-files.js';

const words: Record<'es' | 'en', Record<FileProblem | 'missing', [string, string]>> = {
  es: {
    gone: ['Este archivo ya no existe', 'Se borró o se movió antes de que Forge guardara una copia.'],
    folder: ['Esto es una carpeta', 'Forge muestra archivos, no carpetas.'],
    'too large': ['El archivo es demasiado grande', 'Forge muestra archivos de hasta 20 MB.'],
    'not viewable': ['Este archivo no se puede mostrar', 'Forge muestra páginas, PDF, imágenes y texto.'],
    secret: ['Este archivo no se muestra', 'Parece una llave o una credencial.'],
    missing: ['Este archivo no está en esta tarjeta', 'Ábrelo desde la tarjeta que lo entregó.'],
  },
  en: {
    gone: ['This file no longer exists', 'It was deleted or moved before Forge kept a copy.'],
    folder: ['This is a folder', 'Forge shows files, not folders.'],
    'too large': ['This file is too large', 'Forge shows files up to 20 MB.'],
    'not viewable': ['This file cannot be shown', 'Forge shows pages, PDFs, images and text.'],
    secret: ['This file is not shown', 'It looks like a key or a credential.'],
    missing: ['This file is not on this card', 'Open it from the card that delivered it.'],
  },
};
const status: Record<FileProblem | 'missing', number> = { gone: 404, missing: 404, folder: 415, 'not viewable': 415, 'too large': 413, secret: 403 };

export function fileUnavailable(req: IncomingMessage, res: ServerResponse, problem: FileProblem | undefined) {
  const key = problem || 'missing';
  if (!/\btext\/html\b/.test(String(req.headers.accept || ''))) {
    res.writeHead(status[key], { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: problem || 'not found' })); return;
  }
  const lang = /^\s*es\b/i.test(String(req.headers['accept-language'] || '')) ? 'es' : 'en';
  const [title, line] = words[lang][key];
  res.writeHead(status[key], { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
  res.end(`<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
    '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e7e9ee;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#9aa0ab}@media (prefers-color-scheme:light){body{background:#fff;color:#16181d}p{color:#5c6370}}</style>' +
    `<main><h1>${title}</h1><p>${line}</p></main></html>`);
}
