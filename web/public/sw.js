// Service worker for notifications only. There is no fetch handler and no cache on purpose:
// a stale build is worse than no cache.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// The server pushes {title, body, cardId, tag} (docs/ref-api.md). Always shown, also with the app
// in front: every platform requires a visible notification per push, and one rule is predictable.
function showPush(data) {
  let payload = {};
  try {
    payload = (data && data.json()) || {};
  } catch {
    /* not JSON: show a bare notification rather than break the user-visible promise */
  }
  const options = { body: payload.body || '', data: { cardId: payload.cardId || null }, icon: '/icon-192.png', badge: '/badge-96.png' };
  const tag = payload.tag || payload.cardId;
  if (tag) options.tag = String(tag);
  return self.registration.showNotification(payload.title || self.location.hostname, options);
}
self.addEventListener('push', (event) => event.waitUntil(showPush(event.data)));

// Brings the app to the front on the card that asked for attention.
async function openCard(cardId) {
  const hash = cardId ? `#/card/${encodeURIComponent(cardId)}` : '';
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const client = windows.find((w) => w.focused) || windows[0];
  if (!client) return self.clients.openWindow(`/${hash}`);
  if (cardId) client.postMessage({ type: 'open-card', cardId });
  // focus() is only allowed right after a real notification click; the message already navigated.
  return client.focus().catch(() => undefined);
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openCard(event.notification.data && event.notification.data.cardId));
});

// The browser replaced or dropped this device's subscription: give the server the new one.
const post = (path, body) =>
  fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
function keyBytes(key) {
  const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
}
async function resubscribe(event) {
  let sub = event.newSubscription;
  if (!sub) {
    const res = await fetch('/api/push/key', { credentials: 'same-origin', cache: 'no-store' });
    const { publicKey } = await res.json();
    sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  }
  await post('/api/push/subscribe', sub.toJSON());
  const old = event.oldSubscription;
  if (old && old.endpoint !== sub.endpoint) await post('/api/push/unsubscribe', { endpoint: old.endpoint });
}
self.addEventListener('pushsubscriptionchange', (event) => event.waitUntil(resubscribe(event)));
