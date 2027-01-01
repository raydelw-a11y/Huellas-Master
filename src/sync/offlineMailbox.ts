/**
 * P10.2 & P10.3 (sync plan — «Guardar desde el iPhone con la Mac dormida»):
 * Browser/iPhone offline outbox that queues per-field edits while the Mac is asleep/unreachable,
 * coalesces repeated edits to the same `(docId, path)` preserving the original `pvHash`,
 * seals each envelope before its first send (Skeptic 0101-133430) so concurrent edits while
 * flushing go into a fresh envelope and retries after a lost ACK stay 100% idempotent,
 * and flushes envelopes sequentially to `POST /api/docs/mailbox/ingest` when the Mac wakes up.
 *
 * - Dormant by default (`enabled: false`) until controlled activation after P10.0.
 */

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface QueuedMailboxOp {
  p: string[];
  k: 'set' | 'del';
  pvHash: string;
  nv?: unknown;
}

export interface QueuedMailboxEnvelope {
  envelopeId: string;
  deviceId: string;
  deviceLabel: string;
  docId: string;
  baseRev: number;
  createdAt: number;
  ops: QueuedMailboxOp[];
  status: 'queued' | 'sending' | 'conflict';
  /** Once sealed for its first send attempt, an envelope is NEVER mutated (subsequent edits open a new envelope). */
  sealed?: boolean;
  conflictingPaths?: string[];
  lastError?: string;
}

export interface OfflineMailboxOutboxOptions {
  deviceId: string;
  deviceLabel?: string;
  apiBaseUrl?: string;
  storageKey?: string;
  /** Feature gate: stays dormant when false (default false). */
  enabled?: boolean;
  storage?: StorageLike;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const DEFAULT_STORAGE_KEY = 'huellas_p10_offline_mailbox_v1';

export class OfflineMailboxOutbox {
  private readonly deviceId: string;
  private readonly deviceLabel: string;
  private readonly apiBaseUrl: string;
  private readonly storageKey: string;
  readonly enabled: boolean;
  private readonly storage: StorageLike | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private flushing = false;
  private seqCounter = 0;

  constructor(opts: OfflineMailboxOutboxOptions) {
    this.deviceId = String(opts.deviceId || 'device').trim().slice(0, 64);
    this.deviceLabel = String(opts.deviceLabel || this.deviceId).trim().slice(0, 80);
    this.apiBaseUrl = String(opts.apiBaseUrl || '').trim().replace(/\/+$/, '');
    this.storageKey = opts.storageKey || DEFAULT_STORAGE_KEY;
    this.enabled = opts.enabled === true;
    this.storage =
      opts.storage ??
      (typeof (globalThis as any).localStorage !== 'undefined' ? ((globalThis as any).localStorage as StorageLike) : null);
    this.fetchImpl = opts.fetchImpl || globalThis.fetch.bind(globalThis);
    this.now = opts.now ?? (() => Date.now());
  }

  list(): QueuedMailboxEnvelope[] {
    if (!this.storage) return [];
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as QueuedMailboxEnvelope[]) : [];
    } catch {
      return [];
    }
  }

  private persist(list: QueuedMailboxEnvelope[]): void {
    if (!this.storage) return;
    if (list.length === 0) {
      this.storage.removeItem(this.storageKey);
      return;
    }
    this.storage.setItem(this.storageKey, JSON.stringify(list));
  }

  /**
   * Queues a per-field edit while offline.
   * Only coalesces into an UNSEALED `'queued'` envelope for the same `docId` (preserving its original `pvHash`).
   * If the previous envelope is already sealed/sending, opens a brand-new envelope so in-flight sends are never
   * mutated and concurrent user edits are never lost (Skeptic 0101-133430).
   */
  enqueueOp(input: {
    docId: string;
    baseRev: number;
    op: QueuedMailboxOp;
  }): QueuedMailboxEnvelope | null {
    if (!this.enabled) return null;
    const list = this.list();
    const pathId = JSON.stringify(input.op.p);
    let env = list.find((e) => e.docId === input.docId && e.status === 'queued' && e.sealed !== true);

    if (!env) {
      const at = this.now();
      this.seqCounter += 1;
      env = {
        envelopeId: `mb-${this.deviceId.replace(/[^a-zA-Z0-9_-]/g, '')}-${at.toString(36)}-${this.seqCounter.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        deviceId: this.deviceId,
        deviceLabel: this.deviceLabel,
        docId: input.docId,
        baseRev: Math.max(0, Math.floor(Number(input.baseRev) || 0)),
        createdAt: at,
        ops: [{ ...input.op }],
        status: 'queued',
        sealed: false,
      };
      list.push(env);
    } else {
      const existingIdx = env.ops.findIndex((o) => JSON.stringify(o.p) === pathId);
      if (existingIdx >= 0) {
        const origPvHash = env.ops[existingIdx].pvHash;
        env.ops[existingIdx] = {
          p: input.op.p,
          k: input.op.k,
          pvHash: origPvHash,
          ...(input.op.k === 'set' ? { nv: input.op.nv } : {}),
        };
      } else {
        env.ops.push({ ...input.op });
      }
    }

    this.persist(list);
    return env;
  }

  /**
   * Flushes queued envelopes sequentially to the Mac server when reachable.
   * Seals each envelope before sending and re-reads storage after each await so edits queued
   * while an envelope is in flight are always preserved and flushed next.
   */
  async flush(): Promise<{ applied: number; conflicts: number; remaining: number; unreachable: boolean }> {
    if (!this.enabled) return { applied: 0, conflicts: 0, remaining: this.list().length, unreachable: false };
    if (this.flushing) return { applied: 0, conflicts: 0, remaining: this.list().length, unreachable: false };
    this.flushing = true;
    let applied = 0;
    let conflicts = 0;
    let unreachable = false;

    try {
      while (true) {
        const current = this.list();
        const idx = current.findIndex((e) => e.status === 'queued' || e.status === 'sending');
        if (idx < 0) break;

        // Seal & mark 'sending' BEFORE network I/O so concurrent enqueueOp() opens a fresh envelope.
        const env: QueuedMailboxEnvelope = {
          ...current[idx],
          status: 'sending',
          sealed: true,
        };
        current[idx] = env;
        this.persist(current);

        try {
          const res = await this.fetchImpl(`${this.apiBaseUrl}/api/docs/mailbox/ingest`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              envelopeId: env.envelopeId,
              deviceId: env.deviceId,
              deviceLabel: env.deviceLabel,
              docId: env.docId,
              baseRev: env.baseRev,
              createdAt: env.createdAt,
              ops: env.ops,
            }),
          });
          const data = (await res.json()) as any;
          // Re-read storage to preserve any new envelopes queued while this request was in flight!
          const latest = this.list();
          const pos = latest.findIndex((e) => e.envelopeId === env.envelopeId);

          if (res.ok && data?.ok && data?.record?.status === 'applied') {
            applied += 1;
            if (pos >= 0) latest.splice(pos, 1);
            this.persist(latest);
            continue;
          }
          if (res.ok && data?.ok && data?.record?.status === 'conflict') {
            conflicts += 1;
            if (pos >= 0) {
              latest[pos] = {
                ...latest[pos],
                status: 'conflict',
                sealed: true,
                conflictingPaths: Array.isArray(data.record.conflictingPaths) ? data.record.conflictingPaths : [],
              };
            }
            this.persist(latest);
            continue;
          }
          if (pos >= 0) {
            latest[pos] = {
              ...latest[pos],
              status: 'queued',
              sealed: true,
              lastError: String(data?.message || data?.error || `HTTP ${res.status}`),
            };
          }
          this.persist(latest);
          break;
        } catch {
          unreachable = true;
          const latest = this.list();
          const pos = latest.findIndex((e) => e.envelopeId === env.envelopeId);
          if (pos >= 0) {
            latest[pos] = { ...latest[pos], status: 'queued', sealed: true };
          }
          this.persist(latest);
          break;
        }
      }
    } finally {
      this.flushing = false;
    }

    return { applied, conflicts, remaining: this.list().length, unreachable };
  }

  removeEnvelope(envelopeId: string): void {
    const next = this.list().filter((e) => e.envelopeId !== envelopeId);
    this.persist(next);
  }
}
