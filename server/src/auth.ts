import type { IncomingMessage } from 'node:http';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Config } from './config.js';

export class Auth {
  private key: JWTVerifyGetKey | null;
  constructor(private config: Config, key?: JWTVerifyGetKey) {
    const auth = config.auth;
    this.key = auth.mode === 'cloudflare-access' ? key || createRemoteJWKSet(new URL(auth.certsUrl || `https://${auth.teamDomain}/cdn-cgi/access/certs`)) : null;
  }
  async identity(req: IncomingMessage): Promise<{ email: string; exp: number } | null> {
    if (this.config.auth.mode === 'none') {
      // Unauthenticated mode is for a loopback-only instance: refuse any request that was not addressed to loopback by
      // name (DNS rebinding from a web page sends the attacker's host) or that comes from another origin.
      const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return null;
      const origin = req.headers.origin;
      if (origin) { try { if (new URL(origin).host !== req.headers.host) return null; } catch { return null; } }
      return { email: 'local', exp: Number.POSITIVE_INFINITY };
    }
    const header = req.headers['cf-access-jwt-assertion'];
    const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('CF_Authorization='))?.slice('CF_Authorization='.length);
    const token = (Array.isArray(header) ? header[0] : header) || cookie;
    if (!token || !this.key) return null;
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: `https://${this.config.auth.teamDomain}`, audience: this.config.auth.audience, algorithms: ['RS256'] });
      if (typeof payload.exp !== 'number') return null;
      const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
      return email && this.config.auth.allowEmails?.some(allowed => allowed.toLowerCase() === email) ? { email, exp: payload.exp } : null;
    } catch { return null; }
  }
}
