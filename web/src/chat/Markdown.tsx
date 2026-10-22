// Markdown as the agent wrote it: GFM tables, lists, headings, quotes, inline and fenced code (colored,
// with a copy button), links. Raw HTML in the text is shown as text, never run.
import { memo, useMemo } from 'react';
import { Marked } from 'marked';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { m } from '../messages';
import { boardRoute } from '../links';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);
const ALIAS: Record<string, string> = { sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', py: 'python', ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', html: 'xml', svg: 'xml', yml: 'yaml', md: 'markdown', jsonl: 'json', patch: 'diff' };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const safeHref = (href: string) => (/^(https?:|mailto:)/i.test(href) ? href : null);

const EXT: Record<string, string> = { py: 'python', ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', json: 'json', sh: 'bash', bash: 'bash', sql: 'sql', yml: 'yaml', yaml: 'yaml', css: 'css', html: 'xml', xml: 'xml', svg: 'xml', md: 'markdown' };

/** Colored HTML for code in a named language; anything else as plain text. */
export function highlight(text: string, lang?: string): string {
  const name = (lang || '').trim().split(/\s+/)[0].toLowerCase();
  const id = ALIAS[name] ?? name;
  if (id && hljs.getLanguage(id)) return hljs.highlight(text, { language: id, ignoreIllegals: true }).value;
  // no guessing: an untagged block is often a text mock-up, and a guess colors prose words as keywords
  return esc(text);
}

/** The language of a file by its extension, for diffs. */
export const langOfFile = (file: string) => EXT[/\.([a-z0-9]+)$/i.exec(file)?.[1]?.toLowerCase() ?? ''] ?? '';

/** One fenced block: its language (colored when known) and a copy button. */
export function codeBlock(text: string, lang?: string) {
  const name = (lang || '').trim().split(/\s+/)[0].toLowerCase();
  const body = highlight(text, name);
  return `<div class="cb"><div class="cbh"><span>${esc(name || '')}</span><button type="button" class="cpy" data-copy aria-label="${esc(m.chat.copyCode)}">${esc(m.chat.copy)}</button></div><pre><code class="hljs">${body}</code></pre></div>`;
}

const md = new Marked({ gfm: true, breaks: false });
md.use({
  renderer: {
    html({ text }) {
      return esc(text);
    },
    code({ text, lang }) {
      return codeBlock(text, lang);
    },
    link({ href, tokens }) {
      const inner = this.parser.parseInline(tokens);
      // a board page (links/boardRoute): `/#/pagina/<id>` in this tab, `/pages/<id>` in a new one
      const route = boardRoute(href);
      if (route) return route.newTab ? `<a href="${esc(route.href)}" target="_blank" rel="noreferrer">${inner}</a>` : `<a href="${esc(route.href)}">${inner}</a>`;
      const h = safeHref(href);
      return h ? `<a href="${esc(h)}" target="_blank" rel="noreferrer">${inner}</a>` : inner;
    },
    image({ text }) {
      return esc(text);
    },
  },
});

export function renderMarkdown(src: string): string {
  const html = md.parse(src, { async: false }) as string;
  return html.replace(/<table>/g, '<div class="tblw"><table>').replace(/<\/table>/g, '</table></div>');
}

/** Copy buttons inside rendered markdown: one listener on the container. */
export function onCopyClick(e: React.MouseEvent, toast?: (t: string) => void) {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-copy]');
  if (!btn) return;
  const code = btn.closest('.cb')?.querySelector('code')?.textContent ?? '';
  void navigator.clipboard?.writeText(code).then(
    () => {
      btn.textContent = m.chat.copied;
      setTimeout(() => (btn.textContent = m.chat.copy), 1400);
      toast?.(m.copied);
    },
    () => undefined,
  );
}

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div className={className ?? 'md'} onClick={(e) => onCopyClick(e)} dangerouslySetInnerHTML={{ __html: html }} />;
});
