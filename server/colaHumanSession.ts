/**
 * Human-only approval session for the shared Video Queue (`cola-videos`).
 *
 * Security invariants (Raydel 12/30/2026 04:26 PM + Skeptic R1):
 * - NEVER bypassed by `isDirectLocalRequest` (agents/scripts on localhost CANNOT approve or request changes).
 * - NEVER accepts static tunnel tokens (`huellas_hk` / `X-Huellas-Access`) for approval writes.
 * - Requires entering the Acceso Privado password (`STUDIO_ACCESS_PASSWORD`) into `POST /api/cola-videos/session/unlock`,
 *   rate-limited per IP (5 / 15 min) and globally (20 / 15 min).
 * - Short-lived 15-minute session (`HttpOnly; SameSite=Strict` cookie signed with an ephemeral in-memory 256-bit HMAC key,
 *   never persisted to disk) paired with per-session `csrfToken` in `X-Cola-Csrf`.
 * - Every «OK, subir» requires a single-use transaction challenge bound to `(sid, id, version, sha256, networks)`
 *   (2-minute TTL, consumed immediately upon use so replays or tampered approvals fail).
 * - Enforces same-origin `Origin` / `Sec-Fetch-Site` checks (rejects GitHub Pages and cross-site requests).
 */
import crypto from 'node:crypto';
import type express from 'express';

export const COLA_HUMAN_COOKIE_NAME = 'huellas_cola_human';
const SESSION_TTL_MS = 15 * 60 * 1000;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 16;
const MAX_ACTIVE_CHALLENGES = 64;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP = 5;
const MAX_FAILS_GLOBAL = 20;

interface HumanSessionRecord {
  sid: string;
  csrfToken: string;
  createdAt: number;
  expiresAt: number;
}

interface ApprovalChallengeRecord {
  nonce: string;
  sid: string;
  id: string;
  version: string;
  sha256: string;
  networksKey: string;
  expiresAt: number;
}

export interface ColaHumanSessionDeps {
  getExpectedPassword: () => string;
  now?: () => number;
}

function sha256Buf(s: string): Buffer {
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function parseCookie(req: express.Request, name: string): string {
  const raw = String(req.headers.cookie || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

function isRequestHttps(req: express.Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  if (req.secure) return true;
  return false;
}

function clientIpKey(req: express.Request): string {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff;
  return String(req.socket?.remoteAddress || 'unknown');
}

export function canonicalNetworksKey(networks: readonly string[]): string {
  return Array.from(new Set(networks.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean)))
    .sort()
    .join(',');
}

/**
 * Verifies same-origin browser request headers so cross-site / GitHub Pages origins can never unlock or write.
 */
export function verifySameOriginRequest(req: express.Request): { ok: true } | { ok: false; error: string } {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, error: 'Solicitud cross-site bloqueada.' };
  }
  const origin = String(req.headers.origin || '').trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.hostname.toLowerCase().endsWith('.github.io')) {
        return { ok: false, error: 'No permitido desde GitHub Pages.' };
      }
      if (host && u.host.toLowerCase() !== host) {
        return { ok: false, error: 'Origen no coincide con el servidor.' };
      }
    } catch {
      return { ok: false, error: 'Cabecera Origin inválida.' };
    }
  }
  return { ok: true };
}

export function createColaHumanSessionManager(deps: ColaHumanSessionDeps) {
  const now = deps.now || (() => Date.now());
  // Ephemeral 256-bit key in RAM only — NEVER persisted to disk or exposed anywhere
  const hmacKey = crypto.randomBytes(32);
  const sessions = new Map<string, HumanSessionRecord>();
  const challenges = new Map<string, ApprovalChallengeRecord>();
  const failByIp = new Map<string, number[]>();
  let globalFails: number[] = [];

  const signSid = (sid: string): string =>
    crypto.createHmac('sha256', hmacKey).update(sid, 'utf8').digest('base64url');

  const prune = () => {
    const t = now();
    for (const [sid, rec] of sessions.entries()) {
      if (rec.expiresAt <= t) sessions.delete(sid);
    }
    for (const [nonce, ch] of challenges.entries()) {
      if (ch.expiresAt <= t || !sessions.has(ch.sid)) challenges.delete(nonce);
    }
    globalFails = globalFails.filter((ts) => t - ts < RATE_WINDOW_MS);
    for (const [ip, list] of failByIp.entries()) {
      const kept = list.filter((ts) => t - ts < RATE_WINDOW_MS);
      if (kept.length) failByIp.set(ip, kept);
      else failByIp.delete(ip);
    }
  };

  const getValidSession = (req: express.Request): HumanSessionRecord | null => {
    prune();
    const rawCookie = parseCookie(req, COLA_HUMAN_COOKIE_NAME);
    if (!rawCookie) return null;
    const dot = rawCookie.indexOf('.');
    if (dot <= 0) return null;
    const sid = rawCookie.slice(0, dot);
    const sig = rawCookie.slice(dot + 1);
    if (!sid || !sig) return null;
    const expectedSig = signSid(sid);
    if (!timingSafeEqualStr(sig, expectedSig)) return null;
    const rec = sessions.get(sid);
    if (!rec || rec.expiresAt <= now()) {
      sessions.delete(sid);
      return null;
    }
    return rec;
  };

  const buildCookieHeader = (req: express.Request, value: string, maxAgeSec: number): string => {
    const parts = [
      `${COLA_HUMAN_COOKIE_NAME}=${value}`,
      'Path=/api/cola-videos',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAgeSec}`,
    ];
    if (isRequestHttps(req)) parts.push('Secure');
    return parts.join('; ');
  };

  const unlock = (
    req: express.Request,
    res: express.Response,
    passwordRaw: unknown
  ): { ok: true; csrfToken: string; expiresAt: number } | { ok: false; status: number; error: string } => {
    const originChk = verifySameOriginRequest(req);
    if (originChk.ok === false) return { ok: false, status: 403, error: originChk.error };

    prune();
    const ip = clientIpKey(req);
    const ipFails = failByIp.get(ip) || [];
    if (ipFails.length >= MAX_FAILS_PER_IP || globalFails.length >= MAX_FAILS_GLOBAL) {
      return {
        ok: false,
        status: 429,
        error: 'Demasiados intentos fallidos de contraseña. Espera 15 minutos antes de volver a intentar.',
      };
    }

    const expectedPw = String(deps.getExpectedPassword() || '');
    const providedPw = String(passwordRaw || '');
    if (!expectedPw) {
      return {
        ok: false,
        status: 503,
        error: 'La contraseña de Acceso Privado no está configurada en el servidor.',
      };
    }
    if (!providedPw || !timingSafeEqualStr(providedPw, expectedPw)) {
      const t = now();
      failByIp.set(ip, [...ipFails, t]);
      globalFails.push(t);
      return { ok: false, status: 401, error: 'Contraseña de Acceso Privado incorrecta.' };
    }

    if (sessions.size >= MAX_ACTIVE_SESSIONS) {
      let oldestSid = '';
      let oldestAt = Infinity;
      for (const [k, v] of sessions.entries()) {
        if (v.createdAt < oldestAt) {
          oldestAt = v.createdAt;
          oldestSid = k;
        }
      }
      if (oldestSid) sessions.delete(oldestSid);
    }

    const sid = crypto.randomBytes(24).toString('base64url');
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    const t = now();
    const rec: HumanSessionRecord = {
      sid,
      csrfToken,
      createdAt: t,
      expiresAt: t + SESSION_TTL_MS,
    };
    sessions.set(sid, rec);

    const cookieVal = `${sid}.${signSid(sid)}`;
    res.setHeader('Set-Cookie', buildCookieHeader(req, cookieVal, Math.floor(SESSION_TTL_MS / 1000)));
    return { ok: true, csrfToken, expiresAt: rec.expiresAt };
  };

  const logout = (req: express.Request, res: express.Response): void => {
    const rec = getValidSession(req);
    if (rec) {
      sessions.delete(rec.sid);
      for (const [nonce, ch] of challenges.entries()) {
        if (ch.sid === rec.sid) challenges.delete(nonce);
      }
    }
    res.setHeader('Set-Cookie', buildCookieHeader(req, '', 0));
  };

  const requireWriteSession = (
    req: express.Request
  ): { ok: true; session: HumanSessionRecord } | { ok: false; status: number; error: string } => {
    const originChk = verifySameOriginRequest(req);
    if (originChk.ok === false) return { ok: false, status: 403, error: originChk.error };

    const rec = getValidSession(req);
    if (!rec) {
      return {
        ok: false,
        status: 401,
        error: 'Se requiere desbloquear tu sesión humana de Acceso Privado para aprobar o pedir cambios.',
      };
    }
    const csrfHeader = String(req.headers['x-cola-csrf'] || '').trim();
    if (!csrfHeader || !timingSafeEqualStr(csrfHeader, rec.csrfToken)) {
      return { ok: false, status: 403, error: 'Token CSRF inválido o ausente.' };
    }
    return { ok: true, session: rec };
  };

  /**
   * Issues a short-lived (2 min) single-use confirmation challenge bound to `(sid, id, version, sha256, networks)`.
   */
  const issueApprovalChallenge = (
    sid: string,
    binding: { id: string; version: string; sha256: string; networks: readonly string[] }
  ): { nonce: string; expiresAt: number } => {
    prune();
    if (challenges.size >= MAX_ACTIVE_CHALLENGES) {
      const firstKey = challenges.keys().next().value;
      if (firstKey) challenges.delete(firstKey);
    }
    const nonce = crypto.randomBytes(24).toString('base64url');
    const expiresAt = now() + CHALLENGE_TTL_MS;
    challenges.set(nonce, {
      nonce,
      sid,
      id: String(binding.id || '').trim(),
      version: String(binding.version || ''),
      sha256: String(binding.sha256 || '').trim().toLowerCase(),
      networksKey: canonicalNetworksKey(binding.networks),
      expiresAt,
    });
    return { nonce, expiresAt };
  };

  /**
   * Consumes and verifies a single-use approval challenge against the exact video/version/sha256/networks being approved.
   */
  const consumeApprovalChallenge = (
    sid: string,
    nonceRaw: unknown,
    binding: { id: string; version: string; sha256: string; networks: readonly string[] }
  ): { ok: true } | { ok: false; status: number; error: string } => {
    prune();
    const nonce = String(nonceRaw || '').trim();
    if (!nonce) {
      return { ok: false, status: 400, error: 'Falta la confirmación de transacción (approvalNonce).' };
    }
    const ch = challenges.get(nonce);
    if (!ch || ch.expiresAt <= now()) {
      challenges.delete(nonce);
      return { ok: false, status: 409, error: 'La confirmación expiró; vuelve a abrir el diálogo de «OK, subir».' };
    }
    // Always consume immediately (single-use)
    challenges.delete(nonce);
    if (ch.sid !== sid) {
      return { ok: false, status: 403, error: 'La confirmación no pertenece a esta sesión.' };
    }
    if (
      ch.id !== String(binding.id || '').trim() ||
      ch.version !== String(binding.version || '') ||
      ch.sha256 !== String(binding.sha256 || '').trim().toLowerCase() ||
      ch.networksKey !== canonicalNetworksKey(binding.networks)
    ) {
      return {
        ok: false,
        status: 409,
        error: 'Los datos del video o redes cambiaron respecto a la confirmación; recarga antes de aprobar.',
      };
    }
    return { ok: true };
  };

  return {
    getValidSession,
    unlock,
    logout,
    requireWriteSession,
    issueApprovalChallenge,
    consumeApprovalChallenge,
  };
}
