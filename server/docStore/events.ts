/**
 * P8-1 (sync plan — «Cambios visibles en unos 2 segundos»):
 * Read-only in-memory change event bus + SSE broadcaster for DocStore commits.
 *
 * - Every server boot gets a unique `epoch` id so a counter reset or restart always triggers `event: resync`
 *   instead of silently skipping events when a reconnecting tab presents an old cursor (Skeptic 0101-132320).
 * - Keeps a bounded ring buffer (`maxHistory`) so reconnecting tabs passing `Last-Event-ID` (`epoch:seq` or `seq`)
 *   or `?sinceSeq=N&sinceEpoch=...` catch up cleanly, or receive `event: resync` on gap, epoch change, or ahead seq.
 * - Caps concurrent SSE clients (`maxClients`) and auto-cleans closed/errored sockets and heartbeat timers.
 */
import crypto from 'node:crypto';
import type { Request, Response } from 'express';

export type DocChangeKind = 'upsert' | 'delete';
export type ResyncReason = 'gap' | 'epoch-changed' | 'ahead';

export interface DocChangeEvent {
  seq: number;
  docId: string;
  rev: number;
  at: number;
  kind: DocChangeKind;
  changedPaths: string[];
  originKind?: string;
  epoch?: string;
}

export interface DocEventBusOptions {
  /** Maximum number of recent events kept in the replay ring (default 512). */
  maxHistory?: number;
  /** Maximum concurrent SSE clients allowed (default 32). */
  maxClients?: number;
  /** Heartbeat ping interval in ms (default 25_000; 0 disables timers for tests). */
  heartbeatMs?: number;
  /** Maximum path keys included per event (default 32). */
  maxPathsPerEvent?: number;
  /** Unique server boot identifier (auto-generated if omitted). */
  epoch?: string;
  now?: () => number;
}

interface SseClient {
  id: number;
  res: Response;
  docIdFilter?: string;
  connectedAt: number;
}

export interface DocEventBusStatus {
  epoch: string;
  clients: number;
  maxClients: number;
  historySize: number;
  maxHistory: number;
  oldestSeq: number | null;
  latestSeq: number;
  publishedTotal: number;
  rejectedMaxClientsTotal: number;
  heartbeatActive: boolean;
}

export function formatSseFrame(eventName: string, data: unknown, id?: string | number): string {
  const lines: string[] = [];
  if (typeof id === 'string' && id.trim()) {
    lines.push(`id: ${id.trim()}`);
  } else if (typeof id === 'number' && Number.isFinite(id) && id > 0) {
    lines.push(`id: ${Math.floor(id)}`);
  }
  if (eventName) {
    lines.push(`event: ${eventName}`);
  }
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

export function parseSinceSeq(raw: unknown): number | null {
  if (raw == null) return null;
  const text = Array.isArray(raw) ? String(raw[0] ?? '') : String(raw);
  const trimmed = text.trim();
  if (!/^\d{1,16}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function parseEventCursor(raw: unknown): { epoch: string | null; seq: number } | null {
  if (raw == null) return null;
  const text = (Array.isArray(raw) ? String(raw[0] ?? '') : String(raw)).trim();
  if (!text) return null;
  const colonIdx = text.lastIndexOf(':');
  if (colonIdx > 0) {
    const epochPart = text.slice(0, colonIdx).trim();
    const seqPart = parseSinceSeq(text.slice(colonIdx + 1));
    if (epochPart && seqPart !== null) return { epoch: epochPart, seq: seqPart };
    return null;
  }
  const seqOnly = parseSinceSeq(text);
  return seqOnly !== null ? { epoch: null, seq: seqOnly } : null;
}

export class DocEventBus {
  readonly epoch: string;
  private readonly maxHistory: number;
  private readonly maxClients: number;
  private readonly heartbeatMs: number;
  private readonly maxPathsPerEvent: number;
  private readonly now: () => number;

  private history: DocChangeEvent[] = [];
  private clients = new Map<number, SseClient>();
  private listeners = new Set<(ev: DocChangeEvent) => void>();
  private nextClientId = 1;
  private latestSeqValue = 0;
  private publishedTotal = 0;
  private rejectedMaxClientsTotal = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: DocEventBusOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.epoch =
      typeof opts.epoch === 'string' && opts.epoch.trim()
        ? opts.epoch.trim()
        : `b${this.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    this.maxHistory = Math.max(8, Math.min(4096, Math.floor(opts.maxHistory ?? 512)));
    this.maxClients = Math.max(1, Math.min(256, Math.floor(opts.maxClients ?? 32)));
    this.heartbeatMs = opts.heartbeatMs === 0 ? 0 : Math.max(1000, Math.floor(opts.heartbeatMs ?? 25_000));
    this.maxPathsPerEvent = Math.max(1, Math.min(128, Math.floor(opts.maxPathsPerEvent ?? 32)));
  }

  get latestSeq(): number {
    return this.latestSeqValue;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  status(currentStoreSeq?: number): DocEventBusStatus {
    const latestSeq = Math.max(
      this.latestSeqValue,
      typeof currentStoreSeq === 'number' && Number.isFinite(currentStoreSeq) ? currentStoreSeq : 0
    );
    return {
      epoch: this.epoch,
      clients: this.clients.size,
      maxClients: this.maxClients,
      historySize: this.history.length,
      maxHistory: this.maxHistory,
      oldestSeq: this.history.length ? this.history[0].seq : null,
      latestSeq,
      publishedTotal: this.publishedTotal,
      rejectedMaxClientsTotal: this.rejectedMaxClientsTotal,
      heartbeatActive: this.heartbeatTimer !== null,
    };
  }

  subscribe(fn: (ev: DocChangeEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  publish(input: DocChangeEvent): DocChangeEvent {
    const changedPaths = Array.isArray(input.changedPaths)
      ? input.changedPaths.slice(0, this.maxPathsPerEvent).map((p) => String(p))
      : [];
    const ev: DocChangeEvent = {
      seq: Math.max(0, Math.floor(Number(input.seq) || 0)),
      docId: String(input.docId || ''),
      rev: Math.max(0, Math.floor(Number(input.rev) || 0)),
      at: Number.isFinite(input.at) ? input.at : this.now(),
      kind: input.kind === 'delete' ? 'delete' : 'upsert',
      changedPaths,
      epoch: this.epoch,
      ...(input.originKind ? { originKind: String(input.originKind) } : {}),
    };
    if (!ev.docId || ev.seq <= 0) return ev;

    if (ev.seq > this.latestSeqValue) this.latestSeqValue = ev.seq;
    this.publishedTotal += 1;
    this.history.push(ev);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }

    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // An observer error must never affect other observers or commits.
      }
    }

    if (this.clients.size > 0) {
      const frame = formatSseFrame('doc-change', ev, `${this.epoch}:${ev.seq}`);
      for (const client of [...this.clients.values()]) {
        if (client.docIdFilter && client.docIdFilter !== ev.docId) continue;
        this.safeWrite(client, frame);
      }
    }

    return ev;
  }

  /**
   * Computes catch-up events for a client reconnecting from `(sinceSeq, sinceEpoch)`.
   * Signals `resyncRequired: true` when:
   *  - `sinceEpoch` is present and differs from `this.epoch` (`epoch-changed`),
   *  - `sinceSeq > latestSeq` (`ahead`, e.g. server counter reset or stale client from future), or
   *  - `sinceSeq < oldestSeq - 1` or history is empty while `sinceSeq < latestSeq` (`gap`).
   */
  replaySince(
    sinceSeq: number,
    currentStoreSeq: number,
    opts?: { docIdFilter?: string; sinceEpoch?: string | null }
  ): {
    events: DocChangeEvent[];
    resyncRequired: boolean;
    reason?: ResyncReason;
    oldestSeq: number | null;
    latestSeq: number;
  } {
    const latestSeq = Math.max(this.latestSeqValue, Math.max(0, Math.floor(currentStoreSeq || 0)));
    const oldestSeq = this.history.length ? this.history[0].seq : null;

    if (opts?.sinceEpoch && opts.sinceEpoch !== this.epoch) {
      return { events: [], resyncRequired: true, reason: 'epoch-changed', oldestSeq, latestSeq };
    }

    if (sinceSeq > latestSeq) {
      return { events: [], resyncRequired: true, reason: 'ahead', oldestSeq, latestSeq };
    }

    if (sinceSeq === latestSeq) {
      return { events: [], resyncRequired: false, oldestSeq, latestSeq };
    }

    if (oldestSeq === null || sinceSeq < oldestSeq - 1) {
      return { events: [], resyncRequired: true, reason: 'gap', oldestSeq, latestSeq };
    }

    const filter = opts?.docIdFilter;
    const events = this.history.filter(
      (ev) => ev.seq > sinceSeq && (!filter || ev.docId === filter)
    );
    return { events, resyncRequired: false, oldestSeq, latestSeq };
  }

  /**
   * Attaches an Express SSE response for `GET /api/docs/events`.
   */
  attachSse(
    req: Request,
    res: Response,
    opts: { currentStoreSeq: number; docIdFilter?: string }
  ): boolean {
    if (this.clients.size >= this.maxClients) {
      this.rejectedMaxClientsTotal += 1;
      res.status(429).json({
        ok: false,
        error: 'too-many-event-clients',
        message: 'Demasiadas pestañas conectadas al canal en vivo; reintenta en unos segundos.',
        maxClients: this.maxClients,
      });
      return false;
    }

    const headerCursor = parseEventCursor(req.headers['last-event-id']);
    const querySeq = parseSinceSeq(req.query?.sinceSeq);
    const queryEpoch =
      typeof req.query?.sinceEpoch === 'string' && req.query.sinceEpoch.trim()
        ? req.query.sinceEpoch.trim()
        : null;
    const sinceSeq = headerCursor ? headerCursor.seq : querySeq;
    const sinceEpoch = headerCursor?.epoch ?? queryEpoch;
    const docIdFilter = opts.docIdFilter ? String(opts.docIdFilter).trim() || undefined : undefined;
    const currentStoreSeq = Math.max(this.latestSeqValue, Math.max(0, Math.floor(opts.currentStoreSeq || 0)));

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    const id = this.nextClientId++;
    const client: SseClient = { id, res, docIdFilter, connectedAt: this.now() };
    this.clients.set(id, client);
    this.ensureHeartbeat();

    const cleanup = () => {
      if (this.clients.delete(id) && this.clients.size === 0) {
        this.stopHeartbeat();
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    // Initial hello frame with server epoch + seq so the client immediately knows its live baseline.
    this.safeWrite(
      client,
      `retry: 2000\n` +
        formatSseFrame(
          'hello',
          {
            epoch: this.epoch,
            seq: currentStoreSeq,
            at: this.now(),
            ...(docIdFilter ? { docId: docIdFilter } : {}),
          },
          currentStoreSeq > 0 ? `${this.epoch}:${currentStoreSeq}` : undefined
        )
    );

    // Optional catch-up when Last-Event-ID or ?sinceSeq= was supplied.
    if (sinceSeq !== null && this.clients.has(id)) {
      const replay = this.replaySince(sinceSeq, currentStoreSeq, { docIdFilter, sinceEpoch });
      if (replay.resyncRequired) {
        this.safeWrite(
          client,
          formatSseFrame('resync', {
            reason: replay.reason || 'gap',
            epoch: this.epoch,
            sinceSeq,
            ...(sinceEpoch ? { sinceEpoch } : {}),
            oldestSeq: replay.oldestSeq,
            latestSeq: replay.latestSeq,
          })
        );
      } else {
        for (const ev of replay.events) {
          if (!this.clients.has(id)) break;
          this.safeWrite(client, formatSseFrame('doc-change', ev, `${this.epoch}:${ev.seq}`));
        }
      }
    }

    return true;
  }

  closeAll(): void {
    this.stopHeartbeat();
    for (const client of [...this.clients.values()]) {
      this.clients.delete(client.id);
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end();
        }
      } catch {}
    }
  }

  private safeWrite(client: SseClient, chunk: string): boolean {
    if (client.res.writableEnded || client.res.destroyed) {
      this.clients.delete(client.id);
      if (this.clients.size === 0) this.stopHeartbeat();
      return false;
    }
    try {
      client.res.write(chunk);
      return true;
    } catch {
      this.clients.delete(client.id);
      if (this.clients.size === 0) this.stopHeartbeat();
      return false;
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatMs <= 0 || this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) {
        this.stopHeartbeat();
        return;
      }
      const ping = `: ping ${this.now()}\n\n`;
      for (const client of [...this.clients.values()]) {
        this.safeWrite(client, ping);
      }
    }, this.heartbeatMs);
    if (typeof (this.heartbeatTimer as any).unref === 'function') {
      (this.heartbeatTimer as any).unref();
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
