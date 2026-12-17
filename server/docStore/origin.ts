/**
 * Who wrote what (sync plan §3.7). One AsyncLocalStorage context per request, set right AFTER the body parsers
 * (express.json calls next() from the stream's 'end' callback, outside any earlier als.run), so the journal
 * records the writer of every leaf without touching the 29 legacy call sites. Timers and jobs run under
 * `runAsActor('server:<name>', …)`. A timer armed inside a request inherits its context; once the reply is sent,
 * what runs there is a background job (`server:after-reply`), never the request's writer. Pure helpers plus the
 * middleware; no imports from server.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import type { Origin, OriginKind } from './journal';
import type { PutInfo } from './agentEcho';
import { isTrustworthy, parseStamp } from '../../src/sync/core/copyStamp';

export type Transport = 'local' | 'tunnel' | 'lan';
export type UaKind = 'browser' | 'agent';

export interface RequestCtx {
  route?: string;
  method?: string;
  transport?: Transport;
  ua?: UaKind;
  deviceKey?: string;
  /** the body's copy stamp `_k` (provenance only, §2.10) */
  stamp?: unknown;
  /** P2.2a: containers a new bundle's save carried from another documentary's closure (logged, counted) */
  crossDoc?: string[];
  /** where the sending page runs (from its Origin, else the transport): the normalized echo's runtime (P2.1 L3) */
  runtime?: { localOrigin: boolean; https: boolean };
  src?: string;
  clientBuild?: string;
  actor: string;
  /** a body may say it is an agent, never a tab */
  agentName?: string;
  extension?: boolean;
  /** set when the reply was sent (or the connection closed): later work in this context is a background job */
  replied?: boolean;
  /** compare mode: the shadow's docs as this request first read them (the writer's base, P1.2) */
  shadowBases?: Map<string, unknown>;
  /** PUT /api/documentaries/:id: the body's rev, updatedAt and patch keys as sent (agent half of §2.10, J35) */
  putInfo?: PutInfo;
  /** set by the store write when an agent PUT carries values that look stale; the PUT reply adds it as `_warning` */
  staleEchoWarning?: { staleEchoDropped: string[]; conflictIds?: string[]; hint: string; mode: 'log' | 'enforce' };
}

const als = new AsyncLocalStorage<RequestCtx>();

const SCRIPT_UA_RE = /(curl|wget|python|httpie|node|undici|axios|got\/|okhttp|go-http|postman|insomnia|deno|bun\/|java\/|libwww|ruby|php)/i;

/** 'browser' only for a Mozilla/ User-Agent that is not a known script client; anything else is an agent. */
export function classifyUserAgent(ua: unknown): UaKind {
  const s = typeof ua === 'string' ? ua.trim() : '';
  if (!s) return 'agent';
  if (!/^Mozilla\//.test(s)) return 'agent';
  return SCRIPT_UA_RE.test(s) ? 'agent' : 'browser';
}

function headerOf(headers: Record<string, unknown> | undefined, name: string): string {
  const v = headers?.[name];
  return Array.isArray(v) ? String(v[0] ?? '') : typeof v === 'string' ? v : '';
}

/** 'tunnel' with Cloudflare headers or a *.trycloudflare.com Host; 'local' from loopback; 'lan' otherwise. */
export function transportOf(req: { headers?: Record<string, unknown>; socket?: { remoteAddress?: string }; ip?: string }): Transport {
  const headers = req.headers || {};
  const host = headerOf(headers, 'host').toLowerCase();
  if (headerOf(headers, 'cf-ray') || headerOf(headers, 'cf-connecting-ip') || /\.trycloudflare\.com(:\d+)?$/.test(host)) {
    return 'tunnel';
  }
  const addr = String(req.socket?.remoteAddress || req.ip || '');
  if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') return 'local';
  return 'lan';
}

/**
 * §2.10 (B7): the sending page's runtime from its Origin header (`.local` hosts and loopback count as local); without
 * one, from the transport (a local request is the Mac's own page, the tunnel an https page).
 */
export function runtimeOf(originHeader: string, transport: Transport): { localOrigin: boolean; https: boolean } {
  try {
    if (originHeader && originHeader !== 'null') {
      const u = new URL(originHeader);
      const h = u.hostname.replace(/^\[|\]$/g, '');
      const localOrigin = h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1' || h.endsWith('.local');
      return { localOrigin, https: u.protocol === 'https:' };
    }
  } catch {}
  return transport === 'local' ? { localOrigin: true, https: false } : { localOrigin: false, https: transport === 'tunnel' };
}

/** sha1(User-Agent) + ':' + transport (logging and the P2.3 disagreement log; never identity, §2.10). */
export function deviceKeyOf(ua: unknown, transport: Transport): string {
  const s = typeof ua === 'string' ? ua : '';
  return `${crypto.createHash('sha1').update(s).digest('hex').slice(0, 16)}:${transport}`;
}

export function buildRequestCtx(req: {
  method?: string;
  path?: string;
  originalUrl?: string;
  route?: { path?: string };
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string };
  ip?: string;
  body?: unknown;
}): RequestCtx {
  const transport = transportOf(req);
  const uaHeader = headerOf(req.headers, 'user-agent');
  const ua = classifyUserAgent(uaHeader);
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, any>;
  const originHeader = headerOf(req.headers, 'origin');
  const agentName =
    body._origin && typeof body._origin === 'object' && body._origin.kind === 'agent' ? String(body._origin.name || 'agent') : undefined;
  return {
    method: req.method,
    route: String(req.originalUrl || req.path || '').split('?')[0],
    transport,
    ua,
    deviceKey: deviceKeyOf(uaHeader, transport),
    stamp: body._k,
    runtime: runtimeOf(originHeader, transport),
    ...(Array.isArray(body._crossDoc) && body._crossDoc.length
      ? { crossDoc: body._crossDoc.filter((x: unknown) => typeof x === 'string').slice(0, 20).map((x: string) => x.slice(0, 60)) }
      : {}),
    src: typeof body._src === 'string' ? body._src : undefined,
    clientBuild: typeof body._clientBuild === 'string' ? body._clientBuild : undefined,
    actor: agentName ? `agent:${agentName}` : ua === 'browser' ? 'tab' : 'agent',
    agentName,
    extension: originHeader.startsWith('chrome-extension://'),
  };
}

/** Express middleware: register right after the body parsers. */
export function originMiddleware(req: any, res: any, next: () => void) {
  const ctx = buildRequestCtx(req);
  if (res && typeof res.once === 'function') {
    const done = () => {
      ctx.replied = true;
      ctx.shadowBases = undefined;
    };
    res.once('finish', done);
    res.once('close', done);
  }
  als.run(ctx, next);
}

export function currentRequestCtx(): RequestCtx | undefined {
  return als.getStore();
}

export function runAsActor<T>(actor: string, fn: () => T): T {
  return als.run({ actor }, fn);
}

export function runWithCtx<T>(ctx: RequestCtx, fn: () => T): T {
  return als.run(ctx, fn);
}

/** The journal origin for a context (or for code running outside any request: the server itself). */
export function originFromCtx(ctx: RequestCtx | undefined, fallbackKind: OriginKind = 'server'): Origin {
  if (!ctx) return { kind: fallbackKind, actor: 'server' };
  if (ctx.replied) {
    // A timer or job armed by a request, running after its reply (e.g. the GitHub push timer re-armed by a PUT).
    const origin: Origin = { kind: 'job', actor: 'server:after-reply' };
    if (ctx.route) origin.route = `${ctx.method || ''} ${ctx.route}`.trim();
    return origin;
  }
  let kind: OriginKind;
  if (ctx.actor.startsWith('server:')) kind = 'job';
  else if (ctx.extension) kind = 'extension';
  else if (ctx.ua === 'browser' && !ctx.agentName) kind = 'tab';
  else if (ctx.ua) kind = 'agent';
  else kind = fallbackKind;
  const origin: Origin = { kind, actor: ctx.actor };
  if (ctx.route) origin.route = `${ctx.method || ''} ${ctx.route}`.trim();
  if (ctx.deviceKey) origin.deviceKey = ctx.deviceKey;
  if (ctx.ua) origin.ua = ctx.ua;
  if (ctx.transport) origin.transport = ctx.transport;
  if (ctx.clientBuild) origin.clientBuild = ctx.clientBuild;
  if (ctx.src) origin.src = ctx.src;
  // §2.10: a PUT body's copy stamp names the lineage that wrote it, but only when it was written together with the
  // body's updatedAt (an old bundle may carry a stamp along unchanged). No body carries `_k` before P2.2a.
  const stamp = ctx.stamp === undefined ? null : parseStamp(ctx.stamp);
  if (stamp && isTrustworthy(stamp, ctx.putInfo?.bodyUpdatedAt)) {
    origin.lin = stamp.lin;
    origin.lseq = stamp.seq;
  }
  return origin;
}

/** A GitHub copy's own origin (P2.1 L2): the merge's origin plus the lineage of a trustworthy copy stamp. */
export function githubCopyOrigin(base: Origin, remoteDoc: unknown): Origin | undefined {
  const d = remoteDoc && typeof remoteDoc === 'object' ? (remoteDoc as Record<string, unknown>) : null;
  if (!d) return undefined;
  const stamp = parseStamp(d._k);
  if (!stamp || !isTrustworthy(stamp, d.updatedAt)) return undefined;
  return { ...base, lin: stamp.lin, lseq: stamp.seq };
}
