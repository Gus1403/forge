import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Store } from './store.js';

export interface DeviceRecord {
  id: string; name: string; platform: 'ios' | 'macos'; tokenHash: string;
  createdAt: string; lastSeenAt: string; apnsToken?: string; apnsEnv?: 'sandbox' | 'production';
}
export interface PairCode { hash: string; expiresAt: string }
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const base32 = (bytes: Buffer) => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, acc = 0, result = '';
  for (const byte of bytes) { acc = (acc << 8) | byte; bits += 8; while (bits >= 5) { bits -= 5; result += alphabet[(acc >>> bits) & 31]; } }
  if (bits) result += alphabet[(acc << (5 - bits)) & 31];
  return result;
};
const validApns = (token: unknown, env: unknown) => token === undefined && env === undefined || typeof token === 'string' && /^[a-fA-F0-9]{64}$/.test(token) && (env === 'sandbox' || env === 'production');

export class Devices {
  private attempts = new Map<string, number[]>();
  constructor(private store: Store, private host: string) {}
  pair() {
    const code = base32(randomBytes(16));
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    this.store.pairCodes = this.store.pairCodes.filter(item => Date.parse(item.expiresAt) > Date.now()).slice(-99);
    this.store.pairCodes.push({ hash: digest(code), expiresAt });
    return this.store.save().then(() => ({ code, expiresAt, url: `forge://pair?host=${encodeURIComponent(this.host)}&code=${code}` }));
  }
  limit(req: IncomingMessage) {
    // The listener has no authenticated proxy boundary: loopback callers can supply
    // Cloudflare-looking headers. Count the actual peer, even if a tunnel makes this
    // a shared budget for all clients behind cloudflared.
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now(), attempts = (this.attempts.get(ip) || []).filter(at => now - at < 60_000);
    if (this.attempts.size > 10000) for (const [key, timestamps] of this.attempts) if (timestamps.at(-1)! < now - 60_000) this.attempts.delete(key);
    attempts.push(now); this.attempts.set(ip, attempts);
    return attempts.length <= 10;
  }
  async claim(input: unknown) {
    const item = input as Record<string, unknown> | null;
    if (!item || typeof item.code !== 'string' || !/^[A-Z2-7]{26}$/.test(item.code) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 80 || /[\u0000-\u001f\u007f]/.test(item.name) || !['ios', 'macos'].includes(String(item.platform)) || !validApns(item.apnsToken, item.apnsEnv)) return null;
    const hash = Buffer.from(digest(item.code), 'hex');
    let index = -1;
    for (let i = 0; i < this.store.pairCodes.length; i++) {
      const saved = this.store.pairCodes[i].hash;
      if (/^[a-f0-9]{64}$/.test(saved) && timingSafeEqual(hash, Buffer.from(saved, 'hex'))) index = i;
    }
    if (index < 0) return null;
    const [code] = this.store.pairCodes.splice(index, 1);
    // Persist consumption before issuing a cookie. A failed write must never produce a usable device.
    await this.store.save();
    if (Date.parse(code.expiresAt) <= Date.now()) return null;
    const token = randomBytes(32).toString('hex'), now = new Date().toISOString();
    const device: DeviceRecord = { id: randomUUID(), name: item.name.trim(), platform: item.platform as DeviceRecord['platform'], tokenHash: digest(token), createdAt: now, lastSeenAt: now,
      ...(item.apnsToken ? { apnsToken: item.apnsToken as string, apnsEnv: item.apnsEnv as DeviceRecord['apnsEnv'] } : {}) };
    this.store.devices.push(device);
    await this.store.save();
    return { deviceId: device.id, token };
  }
  authenticate(req: IncomingMessage) {
    const raw = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('forge_device='))?.slice(13);
    if (!raw || !/^[a-f0-9]{64}$/.test(raw)) return null;
    const device = this.store.devices.find(item => item.tokenHash === digest(raw) && Date.now() - Date.parse(item.createdAt) < 400 * 86400_000);
    if (device && Date.now() - Date.parse(device.lastSeenAt) > 60_000) { device.lastSeenAt = new Date().toISOString(); void this.store.save(); }
    return device || null;
  }
  list() { return this.store.devices.map(({ tokenHash: _, apnsToken, ...device }) => ({ ...device, push: !!apnsToken })); }
  async revoke(id: string) { const before = this.store.devices.length; this.store.devices = this.store.devices.filter(device => device.id !== id); if (before === this.store.devices.length) return false; await this.store.save(); return true; }
  async apns(device: DeviceRecord, input: unknown) {
    const item = input as Record<string, unknown> | null;
    if (!item || !validApns(item.apnsToken, item.apnsEnv) || item.apnsToken === undefined) return false;
    device.apnsToken = item.apnsToken as string; device.apnsEnv = item.apnsEnv as DeviceRecord['apnsEnv'];
    await this.store.save(); return true;
  }
}
