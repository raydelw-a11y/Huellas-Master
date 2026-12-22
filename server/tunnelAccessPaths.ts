/**
 * The filter that asks for the Acceso Privado key when a request does not come from this Mac itself (the Cloudflare
 * tunnel, the local network), and which paths it covers.
 *
 * 12/22/2026: the decision was made on the path as written (`/api/…`), while Express finds its routes ignoring
 * upper and lower case. A request from outside to `/API/status` was not «protected», went through with no key, and
 * the route `/api/status` answered it all the same — every route under these prefixes, to read and to write. The
 * decision is now made on the path in lower case, as the router reads it. The filter moved here from server.ts so
 * that it can be tested with real requests (tests/sync/tunnelAccessPaths.test.ts).
 */
import crypto from 'crypto';
import type { Request, RequestHandler } from 'express';

export const TUNNEL_PROTECTED_PATH_PREFIXES = ['/api/', '/viral-clips-media/', '/flow-cap/'];
/**
 * Under a protected prefix, yet open, as before: the Flow PC link has its own session, and Instagram's webhook is the
 * address Meta calls (its POST checks no signature: noted on 12/22/2026 as a step of its own).
 */
export const TUNNEL_PUBLIC_PATH_PREFIXES = ['/api/flow-pc/', '/api/instagram/webhook'];

export function tunnelPathNeedsKey(rawPath: unknown): boolean {
  const p = String(rawPath || '').toLowerCase();
  if (!TUNNEL_PROTECTED_PATH_PREFIXES.some((pre) => p.startsWith(pre))) return false;
  return !TUNNEL_PUBLIC_PATH_PREFIXES.some((pre) => p.startsWith(pre));
}

export function readCookieValue(req: { headers: { cookie?: string | string[] } }, name: string): string {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join('='));
    } catch {
      // a cookie that cannot be read is no cookie (it used to end the request with an error)
      return '';
    }
  }
  return '';
}

/** Same length and same bytes, compared in constant time. A key that is not set never matches. */
export function tunnelKeyMatches(provided: string, expected: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface TunnelAccessDeps {
  /** the key a remote caller must present; '' while no password is set (then nobody from outside gets in) */
  expectedToken: () => string;
  /** a request from this Mac itself (localhost, no Cloudflare or proxy headers): never asked for the key */
  isDirectLocal: (req: Request) => boolean;
}

export function makeTunnelAccessFilter(deps: TunnelAccessDeps): RequestHandler {
  return (req, res, next) => {
    if (!tunnelPathNeedsKey(req.path)) return next();
    if (deps.isDirectLocal(req)) return next();
    const expected = deps.expectedToken();
    const provided = String(req.headers['x-huellas-access'] || req.query.hk || readCookieValue(req, 'huellas_hk') || '').trim();
    if (!tunnelKeyMatches(provided, expected)) {
      res.status(401).json({ ok: false, error: 'Acceso remoto no autorizado.' });
      return;
    }
    // Cookie de primera parte para medios cuando la app se abre desde el propio túnel
    if (!readCookieValue(req, 'huellas_hk')) {
      res.append('Set-Cookie', `huellas_hk=${expected}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`);
    }
    next();
  };
}
