import type { IncomingMessage } from 'node:http';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Config } from './config.js';
import { readFile, stat } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { expand } from './config.js';

export class Auth {
  private key: JWTVerifyGetKey | null;
  constructor(private config: Config, key?: JWTVerifyGetKey) {
    const auth = config.auth;
    this.key = auth.mode === 'cloudflare-access' ? key || createRemoteJWKSet(new URL(auth.certsUrl || `https://${auth.teamDomain}/cdn-cgi/access/certs`)) : null;
  }
  async identity(req: IncomingMessage): Promise<{ email: string; owner: string; exp: number } | null> {
    if (this.config.hostMode) {
      const file = expand(this.config.hostMode.tokenFile);
      const info = await stat(file).catch(() => null);
      if (!info || (info.mode & 0o777) !== 0o600) return null;
      const expected = (await readFile(file, 'utf8')).trim();
      const given = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (!/^[a-f0-9]{64}$/i.test(expected) || given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return null;
      return { email: 'host-primary', owner: 'host-primary', exp: Number.POSITIVE_INFINITY };
    }
    if (this.config.auth.mode === 'none') {
      // Unauthenticated mode is for a loopback-only instance: refuse any request that was not addressed to loopback by
      // name (DNS rebinding from a web page sends the attacker's host) or that comes from another origin.
      const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return null;
      const origin = req.headers.origin;
      if (origin) { try { if (new URL(origin).host !== req.headers.host) return null; } catch { return null; } }
      return { email: 'local', owner: 'local', exp: Number.POSITIVE_INFINITY };
    }
    const header = req.headers['cf-access-jwt-assertion'];
    const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('CF_Authorization='))?.slice('CF_Authorization='.length);
    const token = (Array.isArray(header) ? header[0] : header) || cookie;
    if (!token || !this.key) return null;
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: `https://${this.config.auth.teamDomain}`, audience: this.config.auth.audience, algorithms: ['RS256'] });
      if (typeof payload.exp !== 'number') return null;
      const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
      if (email && this.config.auth.allowEmails?.some(allowed => allowed.toLowerCase() === email)) return { email, owner: email, exp: payload.exp };
      if (!email && typeof payload.common_name === 'string' && this.config.auth.allowServiceTokens?.includes(payload.common_name)) return { email: `service:${payload.common_name.slice(0, 8)}`, owner: `service:${payload.common_name}`, exp: payload.exp };
      return null;
    } catch { return null; }
  }
}
