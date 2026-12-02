// The machines threads run on (docs/ref-api.md "Multiple hosts"). One store: read when the app opens and again where it
// matters (a new chat, a thread's menu, Configuración → Máquinas). With one machine nothing about hosts shows anywhere.
import { useSyncExternalStore } from 'react';
import { api } from './api';
import type { Card, Host, HostsView } from './types';

const NONE: Host[] = [];
let view: HostsView = { hosts: NONE, default: 'local' };
let shown: Host[] = NONE;
let reading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** A read in flight is shared. A server without the route (404) or a cut connection keeps what is known. */
export function refreshHosts(): Promise<void> {
  reading ??= api
    .hosts()
    .then(
      (next) => {
        if (!Array.isArray(next?.hosts) || JSON.stringify(next) === JSON.stringify(view)) return;
        view = next;
        shown = next.hosts.length > 1 ? next.hosts : NONE;
        for (const fn of listeners) fn();
      },
      () => undefined,
    )
    .finally(() => {
      reading = null;
    });
  return reading;
}
/** Every machine, or none when there is only one to run on. */
export function useHosts(): Host[] {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => shown,
  );
}
export const hostOf = (c: Pick<Card, 'host'>) => c.host ?? 'local';
export const hostLabel = (id: string) => view.hosts.find((h) => h.id === id)?.label ?? id;
/** A new chat's machine: the last one used, or one that answers when that one does not. */
export function defaultHost(hosts: Host[]): string {
  const last = hosts.find((h) => h.id === view.default) ?? hosts[0];
  return (last?.online ? last : (hosts.find((h) => h.online) ?? last))?.id ?? 'local';
}
