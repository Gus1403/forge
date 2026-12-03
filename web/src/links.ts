// Links a session made (card links, results, deliveries, chat): which ones are the board's own pages.
// Shared by api.ts and the maqueta's api.ts so every place a link renders decides the same way.

/** Where a link goes and whether it leaves the board for a new tab. */
export interface Link {
  href: string;
  newTab: boolean;
  /** A linked file that cannot be opened (gone, a folder, too large…): why, in words. The link is then disabled. */
  problem?: string;
}

/** The board's public address (`tool.publicUrl` in the state, when the server sends it): its links count as the board's. */
let publicOrigin: string | null = null;
export function setPublicUrl(url: string | null | undefined) {
  try {
    publicOrigin = url ? new URL(url).origin : null;
  } catch {
    publicOrigin = null;
  }
}

/**
 * A board route, relative or absolute on the board's own origin or its public address:
 * `/#/pagina/<questionId>` opens the board's page screen in this tab; `/pages/<id>` (a stored page, e.g. a migrated
 * card or routine page `/pages/walk-…`) opens as a page in a new tab. Anything else is not the board's: null.
 */
export function boardRoute(url: string): Link | null {
  let u: URL;
  try {
    u = new URL(url, window.location.origin);
  } catch {
    return null;
  }
  const absolute = /^[a-z][a-z\d+.-]*:/i.test(url);
  if (!absolute && !url.startsWith('/')) return null;
  if (u.origin !== window.location.origin && u.origin !== publicOrigin) return null;
  const page = /^#\/pagina\/([^/?#]+)$/.exec(u.hash);
  if (page && u.pathname === '/' && !u.search) return { href: `#/pagina/${page[1]}`, newTab: false };
  const stored = /^\/pages\/([\w-]+)$/.exec(u.pathname);
  if (stored && !u.hash) return { href: `/pages/${stored[1]}${u.search}`, newTab: true };
  return null;
}

/** The anchor attributes of a link: a new tab without the opener, or this tab for a board route. */
export function linkAttrs(link: Link): { href?: string; target?: '_blank'; rel?: 'noreferrer'; 'aria-disabled'?: true; title?: string; 'data-problem'?: '' } {
  if (link.problem) return { 'aria-disabled': true, title: link.problem, 'data-problem': '' };
  return link.newTab ? { href: link.href, target: '_blank', rel: 'noreferrer' } : { href: link.href };
}

/** A link's words: its own label, or why it cannot open. */
export function linkLabel(link: Link, label: string) {
  return link.problem ?? label;
}
