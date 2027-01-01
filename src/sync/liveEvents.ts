/**
 * P8-2 & P8-3 (sync plan — «Cambios visibles en unos 2 segundos»):
 * Browser/client live event subscriber for `/api/docs/events`.
 *
 * - Keeps a local revision baseline (`lastSeq`, `serverEpoch`, `syncGeneration`, and per-doc `rev` map).
 * - Connects via EventSource to the active Mac API base (works both on same-origin Mac and from GitHub Pages
 *   talking directly to the Mac through the configured tunnel base URL — P8-3).
 * - Tracks server boot `epoch` and monotonic `syncGeneration` so a server restart or resync immediately clears
 *   stale pending updates and lets callers discard late pre-resync HTTP responses (Skeptic 0101-132320).
 * - Handles delete + recreate cleanly: `delete` clears `docRevs` immediately so a recreated doc with the same id
 *   is never dropped by an older higher revision.
 * - Dormant by default (`enabled: false`) until controlled activation in P8-4.
 */

export interface ClientDocChangeEvent {
  seq: number;
  docId: string;
  rev: number;
  at: number;
  kind: 'upsert' | 'delete';
  changedPaths: string[];
  originKind?: string;
  epoch?: string;
  /** Monotonic generation of the client sync session; callers discard async fetches from older generations. */
  syncGeneration: number;
}

export interface EventSourceLike {
  readyState: number;
  close(): void;
  addEventListener(type: string, listener: (ev: { data?: string; lastEventId?: string }) => void): void;
  onerror: ((ev: unknown) => void) | null;
  onopen: ((ev: unknown) => void) | null;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export interface DocLiveSyncOptions {
  /** Base URL of the Mac server ('' for same-origin Mac, or the active HTTPS tunnel base for Pages). */
  apiBaseUrl?: string;
  /** Feature gate: stays completely dormant when false (default false until P8-4). */
  enabled?: boolean;
  /** Coalesce window per docId in ms (default 250 ms). */
  coalesceMs?: number;
  /** Optional filter for a single documentary. */
  docIdFilter?: string;
  /** Called when one or more commits landed for a docId newer than the local rev. */
  onDocChanged: (ev: ClientDocChangeEvent) => void | Promise<void>;
  /** Called when the server signals a ring gap / epoch change (`event: resync`) and a full refresh is needed. */
  onResyncRequired: (info: {
    reason: string;
    sinceSeq?: number;
    latestSeq?: number;
    epoch?: string;
    syncGeneration: number;
  }) => void | Promise<void>;
  /** Optional connection state observer. */
  onStateChange?: (state: 'idle' | 'connecting' | 'open' | 'error' | 'closed') => void;
  /** Injectable EventSource constructor for tests. */
  eventSourceFactory?: EventSourceFactory;
}

export function buildDocEventsUrl(opts: {
  apiBaseUrl?: string;
  sinceSeq?: number;
  sinceEpoch?: string | null;
  docIdFilter?: string;
}): string {
  const base = String(opts.apiBaseUrl || '').trim().replace(/\/+$/, '');
  const params: string[] = [];
  if (typeof opts.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq) && opts.sinceSeq > 0) {
    params.push(`sinceSeq=${Math.floor(opts.sinceSeq)}`);
  }
  if (opts.sinceEpoch && opts.sinceEpoch.trim()) {
    params.push(`sinceEpoch=${encodeURIComponent(opts.sinceEpoch.trim())}`);
  }
  if (opts.docIdFilter && opts.docIdFilter.trim()) {
    params.push(`docId=${encodeURIComponent(opts.docIdFilter.trim())}`);
  }
  const qs = params.length ? `?${params.join('&')}` : '';
  return `${base}/api/docs/events${qs}`;
}

export class DocLiveSyncClient {
  private readonly apiBaseUrl: string;
  private readonly enabled: boolean;
  private readonly coalesceMs: number;
  private readonly docIdFilter?: string;
  private readonly onDocChanged: DocLiveSyncOptions['onDocChanged'];
  private readonly onResyncRequired: DocLiveSyncOptions['onResyncRequired'];
  private readonly onStateChange?: DocLiveSyncOptions['onStateChange'];
  private readonly eventSourceFactory?: EventSourceFactory;

  private es: EventSourceLike | null = null;
  private state: 'idle' | 'connecting' | 'open' | 'error' | 'closed' = 'idle';
  private lastSeqValue = 0;
  private serverEpochValue: string | null = null;
  private syncGenerationValue = 1;
  private docRevs = new Map<string, number>();
  private pendingByDoc = new Map<string, { event: ClientDocChangeEvent; timer: ReturnType<typeof setTimeout> }>();

  constructor(opts: DocLiveSyncOptions) {
    this.apiBaseUrl = String(opts.apiBaseUrl || '').trim();
    this.enabled = opts.enabled === true;
    this.coalesceMs = Math.max(0, Math.min(2000, Math.floor(opts.coalesceMs ?? 250)));
    this.docIdFilter = opts.docIdFilter?.trim() || undefined;
    this.onDocChanged = opts.onDocChanged;
    this.onResyncRequired = opts.onResyncRequired;
    this.onStateChange = opts.onStateChange;
    this.eventSourceFactory = opts.eventSourceFactory;
  }

  get lastSeq(): number {
    return this.lastSeqValue;
  }

  get serverEpoch(): string | null {
    return this.serverEpochValue;
  }

  get syncGeneration(): number {
    return this.syncGenerationValue;
  }

  get connectionState(): 'idle' | 'connecting' | 'open' | 'error' | 'closed' {
    return this.state;
  }

  /** Callers use this before applying an async GET /api/docs/:id response to drop pre-resync responses. */
  isCurrentGeneration(gen: number): boolean {
    return gen === this.syncGenerationValue;
  }

  /** Seed local baseline from an initial `GET /api/docs` or resync snapshot. */
  seedBaseline(
    seq: number,
    docs: ReadonlyArray<{ id: string; rev?: number }>,
    opts?: { reset?: boolean; epoch?: string }
  ): void {
    if (opts?.reset) {
      this.docRevs.clear();
      this.lastSeqValue = Number.isFinite(seq) && seq >= 0 ? Math.floor(seq) : 0;
    } else if (Number.isFinite(seq) && seq > this.lastSeqValue) {
      this.lastSeqValue = Math.floor(seq);
    }
    if (opts?.epoch && opts.epoch.trim()) {
      this.serverEpochValue = opts.epoch.trim();
    }
    for (const d of docs) {
      if (!d || typeof d.id !== 'string' || !d.id) continue;
      const rev = typeof d.rev === 'number' && Number.isFinite(d.rev) ? Math.floor(d.rev) : 0;
      const prev = this.docRevs.get(d.id) ?? 0;
      if (opts?.reset || rev >= prev) this.docRevs.set(d.id, rev);
    }
  }

  /** Record a revision applied locally (e.g. after our own POST /api/docs/:id/tx) so self-echoes are skipped. */
  noteLocalRev(docId: string, rev: number): void {
    if (!docId || !Number.isFinite(rev)) return;
    const next = Math.floor(rev);
    const prev = this.docRevs.get(docId) ?? 0;
    if (next > prev) this.docRevs.set(docId, next);
    if (next > this.lastSeqValue) this.lastSeqValue = next;
  }

  getKnownRev(docId: string): number {
    return this.docRevs.get(docId) ?? 0;
  }

  start(): boolean {
    if (!this.enabled) return false;
    if (this.es) return true;

    const factory =
      this.eventSourceFactory ||
      (typeof (globalThis as any).EventSource === 'function'
        ? (url: string) => new (globalThis as any).EventSource(url) as EventSourceLike
        : null);
    if (!factory) return false;

    const url = buildDocEventsUrl({
      apiBaseUrl: this.apiBaseUrl,
      sinceSeq: this.lastSeqValue > 0 ? this.lastSeqValue : undefined,
      sinceEpoch: this.serverEpochValue,
      docIdFilter: this.docIdFilter,
    });
    this.setState('connecting');
    const es = factory(url);
    this.es = es;

    es.onopen = () => {
      if (this.es !== es) return;
      this.setState('open');
    };
    es.onerror = () => {
      if (this.es !== es) return;
      this.setState('error');
    };

    es.addEventListener('hello', (msg) => {
      if (this.es !== es) return;
      try {
        const payload = JSON.parse(String(msg?.data || '{}'));
        const nextEpoch = typeof payload?.epoch === 'string' && payload.epoch.trim() ? payload.epoch.trim() : null;
        const seq = Number(payload?.seq || 0);
        if (nextEpoch && this.serverEpochValue && nextEpoch !== this.serverEpochValue) {
          // Server restarted with a new boot epoch -> force full resync & bump generation.
          this.triggerResync({
            reason: 'epoch-changed',
            sinceSeq: this.lastSeqValue,
            latestSeq: Number.isFinite(seq) && seq >= 0 ? Math.floor(seq) : undefined,
            epoch: nextEpoch,
          });
          return;
        }
        if (nextEpoch && !this.serverEpochValue) {
          this.serverEpochValue = nextEpoch;
        }
        if (Number.isFinite(seq) && seq > this.lastSeqValue) {
          this.lastSeqValue = Math.floor(seq);
        }
      } catch {}
    });

    es.addEventListener('doc-change', (msg) => {
      if (this.es !== es) return;
      this.handleRawDocChange(msg?.data);
    });

    es.addEventListener('resync', (msg) => {
      if (this.es !== es) return;
      try {
        const payload = JSON.parse(String(msg?.data || '{}'));
        const latestSeq = Number(payload?.latestSeq || 0);
        const epoch = typeof payload?.epoch === 'string' && payload.epoch.trim() ? payload.epoch.trim() : undefined;
        this.triggerResync({
          reason: String(payload?.reason || 'gap'),
          sinceSeq: typeof payload?.sinceSeq === 'number' ? payload.sinceSeq : undefined,
          latestSeq: Number.isFinite(latestSeq) && latestSeq >= 0 ? Math.floor(latestSeq) : undefined,
          epoch,
        });
      } catch {
        this.triggerResync({ reason: 'parse' });
      }
    });

    return true;
  }

  stop(): void {
    this.clearPendingTimers();
    if (this.es) {
      const es = this.es;
      this.es = null;
      try {
        es.close();
      } catch {}
    }
    this.setState('closed');
  }

  private clearPendingTimers(): void {
    for (const pending of this.pendingByDoc.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingByDoc.clear();
  }

  private triggerResync(info: { reason: string; sinceSeq?: number; latestSeq?: number; epoch?: string }): void {
    this.clearPendingTimers();
    this.docRevs.clear();
    this.syncGenerationValue += 1;
    if (info.epoch) this.serverEpochValue = info.epoch;
    if (typeof info.latestSeq === 'number' && Number.isFinite(info.latestSeq) && info.latestSeq >= 0) {
      this.lastSeqValue = Math.floor(info.latestSeq);
    }
    try {
      void this.onResyncRequired({
        ...info,
        syncGeneration: this.syncGenerationValue,
      });
    } catch {}
  }

  private handleRawDocChange(rawData: string | undefined): void {
    let ev: ClientDocChangeEvent;
    try {
      const p = JSON.parse(String(rawData || '{}'));
      if (!p || typeof p.docId !== 'string' || !p.docId) return;
      const evEpoch = typeof p.epoch === 'string' && p.epoch.trim() ? p.epoch.trim() : undefined;
      if (evEpoch && this.serverEpochValue && evEpoch !== this.serverEpochValue) {
        this.triggerResync({
          reason: 'epoch-changed',
          sinceSeq: this.lastSeqValue,
          latestSeq: Math.floor(Number(p.seq) || 0),
          epoch: evEpoch,
        });
        return;
      }
      ev = {
        seq: Math.floor(Number(p.seq) || 0),
        docId: p.docId,
        rev: Math.floor(Number(p.rev) || 0),
        at: Number(p.at) || Date.now(),
        kind: p.kind === 'delete' ? 'delete' : 'upsert',
        changedPaths: Array.isArray(p.changedPaths) ? p.changedPaths.map(String) : [],
        ...(p.originKind ? { originKind: String(p.originKind) } : {}),
        ...(evEpoch ? { epoch: evEpoch } : {}),
        syncGeneration: this.syncGenerationValue,
      };
    } catch {
      return;
    }

    if (ev.seq > this.lastSeqValue) this.lastSeqValue = ev.seq;

    // On delete, clear known rev IMMEDIATELY (even before debounce fires) so any subsequent recreate with
    // the same docId is never mistakenly skipped as <= oldRev (Skeptic 0101-132320).
    if (ev.kind === 'delete') {
      this.docRevs.delete(ev.docId);
      const prevPending = this.pendingByDoc.get(ev.docId);
      if (prevPending) {
        clearTimeout(prevPending.timer);
        this.pendingByDoc.delete(ev.docId);
      }
      this.flushDocEvent(ev);
      return;
    }

    // Skip events for revisions we already have locally (e.g. our own tx response arrived first).
    const knownRev = this.docRevs.get(ev.docId) ?? 0;
    if (ev.rev > 0 && ev.rev <= knownRev) {
      return;
    }

    const prevPending = this.pendingByDoc.get(ev.docId);
    if (prevPending) {
      clearTimeout(prevPending.timer);
      const mergedPaths = Array.from(new Set([...prevPending.event.changedPaths, ...ev.changedPaths]));
      ev = { ...ev, changedPaths: mergedPaths, syncGeneration: this.syncGenerationValue };
    }

    if (this.coalesceMs === 0) {
      this.flushDocEvent(ev);
      return;
    }

    const timer = setTimeout(() => {
      this.pendingByDoc.delete(ev.docId);
      this.flushDocEvent(ev);
    }, this.coalesceMs);
    this.pendingByDoc.set(ev.docId, { event: ev, timer });
  }

  private flushDocEvent(ev: ClientDocChangeEvent): void {
    if (ev.syncGeneration !== this.syncGenerationValue) return;
    if (ev.kind === 'delete') {
      this.docRevs.delete(ev.docId);
    } else if (ev.rev > (this.docRevs.get(ev.docId) ?? 0)) {
      this.docRevs.set(ev.docId, ev.rev);
    }
    try {
      void this.onDocChanged(ev);
    } catch {}
  }

  private setState(next: 'idle' | 'connecting' | 'open' | 'error' | 'closed'): void {
    if (this.state === next) return;
    this.state = next;
    try {
      this.onStateChange?.(next);
    } catch {}
  }
}
