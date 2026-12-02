import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import webpush from 'web-push';
import { request as httpRequest } from 'node:http';
import { expand } from './config.js';
import type { BoardService } from './cards.js';
import type { State } from './types.js';
import { ApnsSender } from './apns.js';

export interface PushSubscriptionRecord extends webpush.PushSubscription { owner: string; createdAt: string }

function validEndpoint(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return false;
  if (process.env.FORJA_PUSH_ALLOW_LOCAL === '1' && url.protocol === 'http:' && url.hostname === '127.0.0.1') return true;
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  return ['push.apple.com', 'fcm.googleapis.com', 'mozilla.com', 'windows.com'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

function payload(item: State['inbox'][number], question?: State['inbox'][number]['questions'][number]) {
  return JSON.stringify({ title: item.title, body: question?.text || item.line, cardId: item.cardId, tag: question?.id || item.id });
}

export class PushService {
  private keys!: webpush.VapidKeys;
  private previous: State;
  private pushedQuestions: Set<string>;
  private primed: boolean;
  private unsubscribe: (() => void) | undefined;
  private apns?: ApnsSender;
  constructor(private board: BoardService) { this.previous = board.state; this.primed = board.state.cards.length > 0; this.pushedQuestions = new Set(board.state.inbox.flatMap(item => item.questions.map(q => q.id))); }
  async init() {
    if (this.board.config.apns) this.apns = await new ApnsSender(this.board.config.apns, this.board.store).init();
    if (this.board.config.push) {
    const file = expand(this.board.config.push?.vapidFile || '~/.config/forja/vapid.json');
    await mkdir(dirname(file), { recursive: true });
    try {
      const handle = await open(file, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(webpush.generateVAPIDKeys())); } finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await chmod(file, 0o600);
    this.keys = JSON.parse(await readFile(file, 'utf8')) as webpush.VapidKeys;
    if (!this.keys.publicKey || !this.keys.privateKey) throw new Error('Invalid VAPID key file');
    }
    this.unsubscribe = this.board.subscribe(next => this.onSnapshot(next));
    return this;
  }
  close() { this.unsubscribe?.(); }
  publicKey() { return this.keys.publicKey; }
  async subscribe(owner: string, input: unknown) {
    if (!input || typeof input !== 'object') throw new Error('invalid subscription');
    const value = input as Record<string, unknown>;
    const keys = value.keys as Record<string, unknown> | undefined;
    if (typeof value.endpoint !== 'string' || !validEndpoint(value.endpoint) || !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' || !/^[A-Za-z0-9_-]{60,120}$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]{12,40}$/.test(keys.auth)) throw new Error('invalid subscription');
    const current = this.board.store.subscriptions;
    const found = current.find(item => item.endpoint === value.endpoint);
    if (found) { found.owner = owner; found.keys = { p256dh: keys.p256dh, auth: keys.auth }; }
    else current.push({ endpoint: value.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, owner, createdAt: new Date().toISOString() });
    this.board.store.subscriptions = current.slice(-20);
    await this.board.store.save();
  }
  async unsubscribeEndpoint(owner: string, endpoint: unknown) {
    if (typeof endpoint !== 'string') throw new Error('invalid endpoint');
    this.board.store.subscriptions = this.board.store.subscriptions.filter(item => item.endpoint !== endpoint || item.owner !== owner);
    await this.board.store.save();
  }
  async test(owner: string) {
    await Promise.all(this.board.store.subscriptions.filter(item => item.owner === owner).map(item => this.deliver(item, JSON.stringify({ title: 'Avisos activados', body: '', tag: 'forja-test' }), false)));
  }
  private onSnapshot(next: State) {
    if (!this.primed) { this.previous = next; this.primed = true; for (const item of next.inbox) for (const q of item.questions) this.pushedQuestions.add(q.id); return; }
    // The phone rings for what the owner must decide or look at; a session that merely stopped waits on the board.
    const pushed = (item: State['inbox'][number]) => !!item.cardId && !item.old && ['question', 'finished', 'failed', 'missed', 'done'].includes(String(item.why));
    const old = new Set(this.previous.inbox.filter(pushed).map(item => item.id));
    this.previous = next;
    for (const item of next.inbox) {
      const freshQuestions = item.questions.filter(q => !q.old && !this.pushedQuestions.has(q.id));
      for (const q of freshQuestions) {
        this.pushedQuestions.add(q.id);
        // The owner already got a notice for an imported outside ask or a silently moved question.
        if (this.board.quietQuestion(q.id)) continue;
        if (this.board.config.push) for (const subscription of [...this.board.store.subscriptions]) void this.deliver(subscription, payload(item, q), true);
        for (const device of [...this.board.store.devices]) if (device.apnsToken) void this.apns?.send(device, JSON.parse(payload(item, q)), true);
      }
      if (!pushed(item) || old.has(item.id) || freshQuestions.length) continue;
      if (this.board.config.push) for (const subscription of [...this.board.store.subscriptions]) void this.deliver(subscription, payload(item), false);
      for (const device of [...this.board.store.devices]) if (device.apnsToken) void this.apns?.send(device, JSON.parse(payload(item)), false);
    }
  }
  private async deliver(item: PushSubscriptionRecord, message: string, urgent: boolean) {
    try {
      const options: webpush.RequestOptions = { TTL: 3600, urgency: urgent ? 'high' : 'normal', vapidDetails: { subject: this.board.config.push?.subject || 'mailto:admin@localhost', ...this.keys }, timeout: 10000 };
      if (process.env.FORJA_PUSH_ALLOW_LOCAL === '1' && item.endpoint.startsWith('http://127.0.0.1:')) {
        // web-push generates the encrypted payload and VAPID headers; its sender uses https.request exclusively.
        const details = webpush.generateRequestDetails(item, message, options);
        await new Promise<void>((resolve, reject) => {
          const req = httpRequest(details.endpoint, { method: details.method, headers: details.headers, timeout: 10000 }, res => {
            res.resume(); res.on('end', () => res.statusCode && res.statusCode >= 200 && res.statusCode < 300 ? resolve() : reject({ statusCode: res.statusCode }));
          });
          req.on('error', reject); req.on('timeout', () => req.destroy(new Error('push timeout')));
          req.end(details.body);
        });
      } else await webpush.sendNotification(item, message, options);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      console.error(`push delivery failed${status ? ` (${status})` : ''}`);
      if (status === 404 || status === 410) {
        this.board.store.subscriptions = this.board.store.subscriptions.filter(saved => saved.endpoint !== item.endpoint);
        try { await this.board.store.save(); } catch { console.error('push subscription removal failed'); }
      }
    }
  }
}
