/**
 * P10.1 & P10.3 (sync plan — «Guardar desde el iPhone con la Mac dormida»):
 * Durable Mac-side offline mailbox ingester and pending-changes store.
 *
 * - Accepts offline change envelopes from another device (e.g. iPhone while Mac slept).
 * - Validates envelope IDs, device IDs, and target paths (no traversal, no prototype keys, max 64 ops).
 * - Enforces field-level value hash CAS:
 *    - If every touched field's current hash matches `op.pvHash` (even if unrelated fields changed on the Mac),
 *      applies the envelope atomically via `commitDocOps(..., { mode: 'checked' })` with `origin.kind = 'mailbox'`.
 *    - If ANY touched field diverged on the Mac, NEVER overwrites it: parks the envelope in `'conflict'` status
 *      with per-path live hashes so the user can inspect and choose (`'mailbox'` vs `'mac'`) in P10.3.
 * - Rejects duplicate `envelopeId` reuse across different devices/docs/ops with HTTP 409.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical';
import { getLeafValue, type LeafOp } from '../../src/sync/core/leaves';
import { pathKey } from '../../src/sync/core/paths';
import { writeAtomicDurable } from './fsx';
import { normalizeTargetPath } from './geminiJobs';
import type { CommitCtx, Doc, OpsCommitResult } from './store';

export type MailboxEnvelopeStatus = 'pending' | 'applied' | 'conflict' | 'discarded';

export interface MailboxOpInput {
  p: string[];
  k: 'set' | 'del';
  /** SHA-256 hash of the value the offline device saw before editing. */
  pvHash: string;
  nv?: unknown;
}

export interface MailboxEnvelopeInput {
  envelopeId: string;
  deviceId: string;
  deviceLabel?: string;
  docId: string;
  baseRev: number;
  createdAt?: number;
  ops: MailboxOpInput[];
}

export interface MailboxEnvelopeRecord extends MailboxEnvelopeInput {
  createdAt: number;
  receivedAt: number;
  updatedAt: number;
  opsHash: string;
  status: MailboxEnvelopeStatus;
  appliedRev?: number;
  appliedAt?: number;
  conflictingPaths?: string[];
  conflictCurrentHashes?: Record<string, string>;
  conflictCurrentRev?: number;
  resolution?: 'mailbox' | 'mac';
}

export interface MailboxStoreLike {
  getDoc(id: string): { rev: number; doc: Readonly<Doc>; docHash: string } | null;
  commitDocOps?(
    id: string,
    ops: ReadonlyArray<LeafOp>,
    ctx: CommitCtx,
    opts: { mode: 'checked' | 'force' }
  ): OpsCommitResult;
}

export class MailboxEnvelopeConflictError extends Error {
  readonly code = 'envelope-id-conflict';
  constructor(message: string) {
    super(message);
    this.name = 'MailboxEnvelopeConflictError';
  }
}

const SAFE_ENVELOPE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,95}$/;
const MAX_OPS_PER_ENVELOPE = 64;
const TERMINAL_STATUSES = new Set<MailboxEnvelopeStatus>(['applied', 'discarded']);

export function isValidEnvelopeId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ENVELOPE_ID_RE.test(id);
}

export function normalizeMailboxOps(raw: unknown): MailboxOpInput[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OPS_PER_ENVELOPE) return null;
  const out: MailboxOpInput[] = [];
  const seenPaths = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const op = item as any;
    const p = normalizeTargetPath(op.p);
    if (!p) return null;
    const pk = pathKey(p);
    if (seenPaths.has(pk)) return null; // each envelope must already coalesce duplicate paths
    seenPaths.add(pk);
    const k = op.k === 'del' ? 'del' : op.k === 'set' ? 'set' : null;
    if (!k) return null;
    if (typeof op.pvHash !== 'string' || !op.pvHash.trim() || op.pvHash.length > 128) return null;
    if (k === 'set' && op.nv === undefined) return null;
    out.push({
      p,
      k,
      pvHash: op.pvHash.trim(),
      ...(k === 'set' ? { nv: op.nv } : {}),
    });
  }
  return out;
}

export interface OfflineMailboxStoreOptions {
  mailboxDir: string;
  now?: () => number;
  maxRecords?: number;
}

export class OfflineMailboxStore {
  private readonly mailboxDir: string;
  private readonly now: () => number;
  private readonly maxRecords: number;

  constructor(opts: OfflineMailboxStoreOptions) {
    this.mailboxDir = opts.mailboxDir;
    this.now = opts.now ?? (() => Date.now());
    this.maxRecords = Math.max(20, Math.min(1000, Math.floor(opts.maxRecords ?? 200)));
  }

  private filePathFor(envelopeId: string): string {
    if (!isValidEnvelopeId(envelopeId)) {
      throw new Error(`envelopeId inválido: ${String(envelopeId).slice(0, 40)}`);
    }
    return path.join(this.mailboxDir, `${envelopeId}.json`);
  }

  private save(rec: MailboxEnvelopeRecord): void {
    fs.mkdirSync(this.mailboxDir, { recursive: true });
    writeAtomicDurable(this.filePathFor(rec.envelopeId), JSON.stringify(rec, null, 2));
  }

  get(envelopeId: string): MailboxEnvelopeRecord | null {
    if (!isValidEnvelopeId(envelopeId)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePathFor(envelopeId), 'utf8'));
      if (!raw || typeof raw !== 'object' || typeof raw.envelopeId !== 'string') return null;
      return raw as MailboxEnvelopeRecord;
    } catch {
      return null;
    }
  }

  listPending(opts?: { docId?: string; includeTerminal?: boolean; limit?: number }): MailboxEnvelopeRecord[] {
    if (!fs.existsSync(this.mailboxDir)) return [];
    let files: string[];
    try {
      files = fs.readdirSync(this.mailboxDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const items: MailboxEnvelopeRecord[] = [];
    for (const file of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.mailboxDir, file), 'utf8')) as MailboxEnvelopeRecord;
        if (!rec || typeof rec.envelopeId !== 'string') continue;
        if (opts?.docId && rec.docId !== opts.docId) continue;
        if (!opts?.includeTerminal && TERMINAL_STATUSES.has(rec.status)) continue;
        items.push(rec);
      } catch {}
    }
    items.sort((a, b) => (b.receivedAt - a.receivedAt) || b.envelopeId.localeCompare(a.envelopeId));
    const limit = typeof opts?.limit === 'number' && opts.limit > 0 ? Math.min(200, Math.floor(opts.limit)) : 50;
    return items.slice(0, limit);
  }

  ingest(
    input: MailboxEnvelopeInput,
    store: MailboxStoreLike,
    afterCommit?: (res: OpsCommitResult, ctx: CommitCtx) => void
  ): { ok: true; record: MailboxEnvelopeRecord; rev?: number } | { ok: false; code: string; statusCode: number; message: string; record?: MailboxEnvelopeRecord } {
    if (!isValidEnvelopeId(input.envelopeId)) {
      return { ok: false, code: 'bad-envelope-id', statusCode: 400, message: 'envelopeId no válido.' };
    }
    const deviceId = String(input.deviceId || '').trim().slice(0, 64);
    const docId = String(input.docId || '').trim();
    if (!deviceId || !docId) {
      return { ok: false, code: 'bad-request', statusCode: 400, message: 'deviceId y docId son obligatorios.' };
    }
    const ops = normalizeMailboxOps(input.ops);
    if (!ops) {
      return { ok: false, code: 'bad-ops', statusCode: 400, message: 'ops inválidas o vacías en el sobre del buzón.' };
    }

    const opsHash = hashValue(ops);
    const existing = this.get(input.envelopeId);
    if (existing) {
      if (existing.deviceId === deviceId && existing.docId === docId && existing.opsHash === opsHash) {
        return { ok: true, record: existing, rev: existing.appliedRev };
      }
      throw new MailboxEnvelopeConflictError(
        `El sobre ${input.envelopeId} ya existe para otro dispositivo, documental o contenido.`
      );
    }

    const cur = store.getDoc(docId);
    if (!cur) {
      return { ok: false, code: 'doc-not-found', statusCode: 404, message: 'Documental no encontrado.' };
    }

    const at = this.now();
    const record: MailboxEnvelopeRecord = {
      envelopeId: input.envelopeId,
      deviceId,
      deviceLabel: String(input.deviceLabel || deviceId).trim().slice(0, 80),
      docId,
      baseRev: Math.max(0, Math.floor(Number(input.baseRev) || 0)),
      createdAt: Number.isFinite(input.createdAt) ? Number(input.createdAt) : at,
      receivedAt: at,
      updatedAt: at,
      ops,
      opsHash,
      status: 'pending',
    };

    // Inspect every touched field's live value hash against op.pvHash.
    const conflictingPaths: string[] = [];
    const conflictCurrentHashes: Record<string, string> = {};
    const leafOps: LeafOp[] = [];
    let allAlreadyEqual = true;

    for (const op of ops) {
      const pk = pathKey(op.p);
      const liveVal = getLeafValue(cur.doc, op.p);
      const liveHash = hashValue(liveVal);
      const targetHash = op.k === 'del' ? hashValue(undefined) : hashValue(op.nv);
      conflictCurrentHashes[pk] = liveHash;
      if (liveHash !== targetHash) allAlreadyEqual = false;
      if (liveHash !== op.pvHash && liveHash !== targetHash) {
        conflictingPaths.push(pk);
      }
      leafOps.push(
        op.k === 'del'
          ? { p: op.p, k: 'del', pv: liveVal }
          : { p: op.p, k: 'set', pv: liveVal, nv: op.nv }
      );
    }

    if (conflictingPaths.length > 0) {
      record.status = 'conflict';
      record.conflictingPaths = conflictingPaths;
      record.conflictCurrentHashes = conflictCurrentHashes;
      record.conflictCurrentRev = cur.rev;
      this.save(record);
      this.pruneOldTerminal();
      return { ok: true, record };
    }

    if (allAlreadyEqual) {
      record.status = 'applied';
      record.appliedRev = cur.rev;
      record.appliedAt = at;
      record.resolution = 'mailbox';
      this.save(record);
      this.pruneOldTerminal();
      return { ok: true, record, rev: cur.rev };
    }

    if (typeof store.commitDocOps !== 'function') {
      return { ok: false, code: 'unavailable', statusCode: 503, message: 'El almacén no admite aplicar cambios del buzón.' };
    }
    const ctx: CommitCtx = { origin: { kind: 'mailbox', actor: deviceId } };
    const commitRes = store.commitDocOps(docId, leafOps, ctx, { mode: 'checked' });
    afterCommit?.(commitRes, ctx);
    if (commitRes.status !== 'applied') {
      record.status = 'conflict';
      record.conflictingPaths = ops.map((o) => pathKey(o.p));
      record.conflictCurrentHashes = conflictCurrentHashes;
      record.conflictCurrentRev = cur.rev;
      this.save(record);
      return { ok: true, record };
    }

    record.status = 'applied';
    record.appliedRev = commitRes.rev;
    record.appliedAt = at;
    record.resolution = 'mailbox';
    this.save(record);
    this.pruneOldTerminal();
    return { ok: true, record, rev: commitRes.rev };
  }

  resolve(
    envelopeId: string,
    choice: 'mailbox' | 'mac',
    store: MailboxStoreLike,
    opts?: {
      expectedCurrentHashes?: Record<string, string>;
      actor?: string;
      afterCommit?: (res: OpsCommitResult, ctx: CommitCtx) => void;
    }
  ): { ok: true; record: MailboxEnvelopeRecord; rev?: number } | { ok: false; code: string; statusCode: number; message: string; record?: MailboxEnvelopeRecord } {
    const rec = this.get(envelopeId);
    if (!rec) {
      return { ok: false, code: 'not-found', statusCode: 404, message: 'Sobre del buzón no encontrado.' };
    }
    if (rec.status !== 'conflict' && rec.status !== 'pending') {
      return {
        ok: false,
        code: 'not-resolvable',
        statusCode: 409,
        message: `El sobre está en estado «${rec.status}» y no se puede resolver.`,
        record: rec,
      };
    }

    const at = this.now();
    if (choice === 'mac') {
      rec.status = 'discarded';
      rec.resolution = 'mac';
      rec.updatedAt = at;
      this.save(rec);
      return { ok: true, record: rec };
    }

    const cur = store.getDoc(rec.docId);
    if (!cur) {
      return { ok: false, code: 'doc-not-found', statusCode: 404, message: 'El documental del sobre ya no existe.' };
    }

    // Field-hash CAS on every op so a newer Mac edit after conflict inspection is never silently overwritten.
    const expectedMap = opts?.expectedCurrentHashes || rec.conflictCurrentHashes || {};
    const liveHashes: Record<string, string> = {};
    const diverged: string[] = [];
    const leafOps: LeafOp[] = [];
    for (const op of rec.ops) {
      const pk = pathKey(op.p);
      const liveVal = getLeafValue(cur.doc, op.p);
      const liveHash = hashValue(liveVal);
      liveHashes[pk] = liveHash;
      const expectedHash = expectedMap[pk] ?? op.pvHash;
      if (liveHash !== expectedHash) {
        diverged.push(pk);
      }
      leafOps.push(
        op.k === 'del'
          ? { p: op.p, k: 'del', pv: liveVal }
          : { p: op.p, k: 'set', pv: liveVal, nv: op.nv }
      );
    }

    if (diverged.length > 0) {
      rec.status = 'conflict';
      rec.conflictingPaths = diverged;
      rec.conflictCurrentHashes = liveHashes;
      rec.conflictCurrentRev = cur.rev;
      rec.updatedAt = at;
      this.save(rec);
      return {
        ok: false,
        code: 'conflict',
        statusCode: 409,
        message: 'Alguno de estos campos volvió a cambiar en la Mac; revisa el estado actual antes de elegir.',
        record: rec,
      };
    }

    if (typeof store.commitDocOps !== 'function') {
      return { ok: false, code: 'unavailable', statusCode: 503, message: 'El almacén no admite aplicar cambios del buzón.' };
    }
    const ctx: CommitCtx = { origin: { kind: 'mailbox', actor: opts?.actor || rec.deviceId } };
    const commitRes = store.commitDocOps(rec.docId, leafOps, ctx, { mode: 'checked' });
    opts?.afterCommit?.(commitRes, ctx);
    if (commitRes.status !== 'applied') {
      return {
        ok: false,
        code: 'apply-refused',
        statusCode: 409,
        message: `No se pudo aplicar el sobre (${commitRes.status}).`,
        record: rec,
      };
    }

    rec.status = 'applied';
    rec.appliedRev = commitRes.rev;
    rec.appliedAt = at;
    rec.updatedAt = at;
    rec.resolution = 'mailbox';
    this.save(rec);
    return { ok: true, record: rec, rev: commitRes.rev };
  }

  private pruneOldTerminal(): void {
    const all = this.listPending({ includeTerminal: true, limit: 500 });
    if (all.length <= this.maxRecords) return;
    const terminal = all.filter((r) => TERMINAL_STATUSES.has(r.status));
    const excess = all.length - this.maxRecords;
    for (let i = terminal.length - 1; i >= Math.max(0, terminal.length - excess); i--) {
      try {
        fs.unlinkSync(this.filePathFor(terminal[i].envelopeId));
      } catch {}
    }
  }
}
