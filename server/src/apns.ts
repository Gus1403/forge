import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { connect } from 'node:http2';
import { expand, type Config } from './config.js';
import type { Store } from './store.js';
import type { DeviceRecord } from './devices.js';

const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64url');
export class ApnsSender {
  private key!: KeyObject;
  private jwt = '';
  private jwtAt = 0;
  counters = { sent: 0, failed: 0, cleared: 0 };
  constructor(private config: NonNullable<Config['apns']>, private store: Store) {}
  async init() {
    const file = expand(this.config.keyFile), info = await stat(file);
    if ((info.mode & 0o777) !== 0o600) throw new Error('APNs key file must be 0600');
    this.key = createPrivateKey(await readFile(file));
    if (this.key.asymmetricKeyType !== 'ec' || this.key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('APNs key must be P-256');
    return this;
  }
  token() {
    if (Date.now() - this.jwtAt < 50 * 60_000) return this.jwt;
    const now = Math.floor(Date.now() / 1000);
    const data = `${b64(JSON.stringify({ alg: 'ES256', kid: this.config.keyId }))}.${b64(JSON.stringify({ iss: this.config.teamId, iat: now }))}`;
    this.jwt = `${data}.${sign('sha256', Buffer.from(data), { key: this.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    this.jwtAt = Date.now(); return this.jwt;
  }
  async send(device: DeviceRecord, message: { title: string; body: string; cardId?: string; tag?: string }, urgent: boolean) {
    if (!device.apnsToken || !device.apnsEnv) return;
    const token = device.apnsToken;
    const origin = this.config.endpoints?.[device.apnsEnv] || `https://api.${device.apnsEnv === 'sandbox' ? 'sandbox.' : ''}push.apple.com`;
    const session = connect(origin);
    session.on('error', () => {});
    const data = JSON.stringify({ aps: { alert: { title: message.title, body: message.body }, sound: 'default', 'thread-id': message.cardId || message.tag || 'forge' }, url: message.cardId ? `#/card/${encodeURIComponent(message.cardId)}` : '#/' });
    try {
      const result = await new Promise<{ status: number; reason: string }>((resolve, reject) => {
        const request = session.request({ ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${this.token()}`, 'apns-topic': this.config.bundleId, 'apns-push-type': 'alert', 'apns-priority': urgent ? '10' : '5', 'content-type': 'application/json' });
        let status = 0, response = '';
        request.setEncoding('utf8'); request.setTimeout(10_000, () => request.destroy(new Error('APNs timeout')));
        request.on('response', headers => { status = Number(headers[':status'] || 0); });
        request.on('data', chunk => { if (response.length < 4096) response += chunk; });
        request.on('end', () => { let reason = ''; try { reason = JSON.parse(response).reason || ''; } catch {} resolve({ status, reason }); });
        request.on('error', reject); request.end(data);
      });
      if (result.status === 200) this.counters.sent++;
      else {
        this.counters.failed++;
        if (result.status === 410 || result.reason === 'BadDeviceToken') {
          if (device.apnsToken === token) { delete device.apnsToken; delete device.apnsEnv; await this.store.save(); this.counters.cleared++; }
        }
        console.error(`APNs delivery failed (${result.status})`);
      }
    } catch { this.counters.failed++; console.error('APNs delivery failed'); }
    finally { session.close(); console.log(`APNs sent=${this.counters.sent} failed=${this.counters.failed} cleared=${this.counters.cleared}`); }
  }
}
