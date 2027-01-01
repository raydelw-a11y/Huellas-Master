/**
 * P9-1 & P9-3 (sync plan — «Pedidos a Gemini guardados como registros»):
 * Durable per-job record store for Gemini requests tied to a documentary field.
 *
 * - Captures `baseRev` and `baseValueHash` when a Gemini request is created so when Gemini finishes
 *   we know with cryptographic certainty whether the user edited the target field in the meantime.
 * - If untouched -> `status: 'ready'`. If edited -> `status: 'conflict'` (P9-3), never silently overwriting
 *   the user's edits.
 * - `resolve` lets the user explicitly choose `'gemini'` (CAS-checked against `expectedCurrentRev`) or
 *   `'user'` (keep user's current value and mark the job `'discarded'`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical';
import { writeAtomicDurable } from './fsx';

export type GeminiJobStatus =
  | 'queued'
  | 'running'
  | 'ready'
  | 'applied'
  | 'conflict'
  | 'failed'
  | 'cancelled'
  | 'discarded';

export type GeminiJobResolution = 'gemini' | 'user';

export interface GeminiJobRecord {
  jobId: string;
  docId: string;
  stageKey: string;
  /** Canonical path segments in DocStore, e.g. ['promptConfig', 'scriptText'] or ['topic']. */
  targetPath: string[];
  baseRev: number;
  baseValueHash: string;
  status: GeminiJobStatus;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  appliedAt?: number;
  appliedRev?: number;
  actor?: string;
  promptSummary?: string;
  resultValue?: unknown;
  resultHash?: string;
  /** Snapshot of the live value hash observed when a conflict was detected. */
  conflictCurrentHash?: string;
  conflictCurrentRev?: number;
  error?: string;
  resolution?: GeminiJobResolution;
}

export interface CreateGeminiJobInput {
  jobId?: string;
  docId: string;
  stageKey: string;
  targetPath: string[];
  baseRev: number;
  baseValue: unknown;
  actor?: string;
  promptSummary?: string;
}

export interface CompleteGeminiJobInput {
  resultValue?: unknown;
  error?: string;
  /** Current live value and rev at targetPath when Gemini finishes (for P9-3 conflict detection). */
  currentValue: unknown;
  currentRev: number;
}

export interface GeminiJobStoreOptions {
  /** Directory where per-job JSON files are persisted (e.g. HUELLAS_STORE_ROOT/gemini-jobs). */
  jobsDir: string;
  now?: () => number;
  /** Maximum records kept per documentary before pruning oldest terminal jobs (default 100). */
  maxPerDoc?: number;
}

const SAFE_JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,95}$/;
const TERMINAL_STATUSES = new Set<GeminiJobStatus>(['applied', 'failed', 'cancelled', 'discarded']);

export class GeminiJobIdConflictError extends Error {
  readonly code = 'job-id-conflict';
  constructor(message: string) {
    super(message);
    this.name = 'GeminiJobIdConflictError';
  }
}

export function isValidGeminiJobId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_JOB_ID_RE.test(id);
}

export function normalizeTargetPath(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) return null;
  const out: string[] = [];
  for (const seg of raw) {
    if (typeof seg !== 'string' || !seg.trim() || seg.length > 120) return null;
    if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') return null;
    out.push(seg.trim());
  }
  return out;
}

export class GeminiJobStore {
  private readonly jobsDir: string;
  private readonly now: () => number;
  private readonly maxPerDoc: number;

  constructor(opts: GeminiJobStoreOptions) {
    this.jobsDir = opts.jobsDir;
    this.now = opts.now ?? (() => Date.now());
    this.maxPerDoc = Math.max(10, Math.min(500, Math.floor(opts.maxPerDoc ?? 100)));
  }

  private filePathFor(jobId: string): string {
    if (!isValidGeminiJobId(jobId)) {
      throw new Error(`jobId inválido: ${String(jobId).slice(0, 40)}`);
    }
    return path.join(this.jobsDir, `${jobId}.json`);
  }

  private save(record: GeminiJobRecord): void {
    fs.mkdirSync(this.jobsDir, { recursive: true });
    writeAtomicDurable(this.filePathFor(record.jobId), JSON.stringify(record, null, 2));
  }

  get(jobId: string): GeminiJobRecord | null {
    if (!isValidGeminiJobId(jobId)) return null;
    const fp = this.filePathFor(jobId);
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (!raw || typeof raw !== 'object' || typeof raw.jobId !== 'string') return null;
      return raw as GeminiJobRecord;
    } catch {
      return null;
    }
  }

  listByDoc(docId: string, opts?: { status?: GeminiJobStatus; limit?: number }): GeminiJobRecord[] {
    if (!docId || !fs.existsSync(this.jobsDir)) return [];
    let files: string[];
    try {
      files = fs.readdirSync(this.jobsDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const items: GeminiJobRecord[] = [];
    for (const file of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.jobsDir, file), 'utf8')) as GeminiJobRecord;
        if (!rec || rec.docId !== docId) continue;
        if (opts?.status && rec.status !== opts.status) continue;
        items.push(rec);
      } catch {
        // Ignore corrupt/partial files outside atomic commits.
      }
    }
    items.sort((a, b) => (b.createdAt - a.createdAt) || b.jobId.localeCompare(a.jobId));
    const limit = typeof opts?.limit === 'number' && opts.limit > 0 ? Math.min(200, Math.floor(opts.limit)) : 50;
    return items.slice(0, limit);
  }

  create(input: CreateGeminiJobInput): GeminiJobRecord {
    const targetPath = normalizeTargetPath(input.targetPath);
    if (!targetPath) throw new Error('targetPath inválido para registro de Gemini.');
    const docId = String(input.docId || '').trim();
    const stageKey = String(input.stageKey || '').trim().slice(0, 64);
    if (!docId || !stageKey) throw new Error('docId y stageKey son obligatorios.');

    const at = this.now();
    const jobId =
      input.jobId && isValidGeminiJobId(input.jobId)
        ? input.jobId
        : `gj-${at.toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

    const existing = this.get(jobId);
    if (existing) {
      const sameDoc = existing.docId === docId;
      const sameStage = existing.stageKey === stageKey;
      const sameTarget = JSON.stringify(existing.targetPath) === JSON.stringify(targetPath);
      if (sameDoc && sameStage && sameTarget) return existing;
      throw new GeminiJobIdConflictError(
        `El identificador ${jobId} ya pertenece a otro pedido (${existing.docId}/${existing.stageKey}).`
      );
    }

    const record: GeminiJobRecord = {
      jobId,
      docId,
      stageKey,
      targetPath,
      baseRev: Math.max(0, Math.floor(Number(input.baseRev) || 0)),
      baseValueHash: hashValue(input.baseValue),
      status: 'running',
      createdAt: at,
      updatedAt: at,
      ...(input.actor ? { actor: String(input.actor).trim().slice(0, 64) } : {}),
      ...(input.promptSummary ? { promptSummary: String(input.promptSummary).trim().slice(0, 300) } : {}),
    };
    this.save(record);
    this.pruneOldTerminal(docId);
    return record;
  }

  complete(jobId: string, input: CompleteGeminiJobInput): GeminiJobRecord {
    const rec = this.get(jobId);
    if (!rec) throw new Error(`Registro de Gemini no encontrado: ${jobId}`);
    if (TERMINAL_STATUSES.has(rec.status)) {
      throw new Error(`El registro ${jobId} ya está en estado terminal (${rec.status}).`);
    }

    const at = this.now();
    if (input.error) {
      rec.status = 'failed';
      rec.error = String(input.error).slice(0, 500);
      rec.finishedAt = at;
      rec.updatedAt = at;
      this.save(rec);
      return rec;
    }

    if (input.resultValue === undefined || input.resultValue === null) {
      throw new Error('resultValue no puede ser nulo ni indefinido al completar un pedido de Gemini.');
    }

    const currentHash = hashValue(input.currentValue);
    const resultHash = hashValue(input.resultValue);
    rec.resultValue = input.resultValue;
    rec.resultHash = resultHash;
    rec.finishedAt = at;
    rec.updatedAt = at;

    // P9-3: If the user modified targetPath since baseRev (and their current value differs from Gemini's result),
    // flag explicit conflict so the UI lets the user choose between Gemini's result and their own edits.
    if (currentHash !== rec.baseValueHash && currentHash !== resultHash) {
      rec.status = 'conflict';
      rec.conflictCurrentHash = currentHash;
      rec.conflictCurrentRev = Math.max(0, Math.floor(Number(input.currentRev) || 0));
    } else {
      rec.status = 'ready';
      delete rec.conflictCurrentHash;
      delete rec.conflictCurrentRev;
    }

    this.save(rec);
    return rec;
  }

  markApplied(jobId: string, appliedRev: number, resolution: GeminiJobResolution = 'gemini'): GeminiJobRecord {
    const rec = this.get(jobId);
    if (!rec) throw new Error(`Registro de Gemini no encontrado: ${jobId}`);
    const at = this.now();
    rec.status = 'applied';
    rec.resolution = resolution;
    rec.appliedRev = Math.max(0, Math.floor(Number(appliedRev) || 0));
    rec.appliedAt = at;
    rec.updatedAt = at;
    this.save(rec);
    return rec;
  }

  markDiscarded(jobId: string, resolution: GeminiJobResolution = 'user'): GeminiJobRecord {
    const rec = this.get(jobId);
    if (!rec) throw new Error(`Registro de Gemini no encontrado: ${jobId}`);
    const at = this.now();
    rec.status = 'discarded';
    rec.resolution = resolution;
    rec.updatedAt = at;
    this.save(rec);
    return rec;
  }

  /** Updates the recorded conflict snapshot when a post-complete edit is detected at resolve time. */
  recordResolveConflict(jobId: string, currentValue: unknown, currentRev: number): GeminiJobRecord {
    const rec = this.get(jobId);
    if (!rec) throw new Error(`Registro de Gemini no encontrado: ${jobId}`);
    const at = this.now();
    rec.status = 'conflict';
    rec.conflictCurrentHash = hashValue(currentValue);
    rec.conflictCurrentRev = Math.max(0, Math.floor(Number(currentRev) || 0));
    rec.updatedAt = at;
    this.save(rec);
    return rec;
  }

  cancel(jobId: string): GeminiJobRecord {
    const rec = this.get(jobId);
    if (!rec) throw new Error(`Registro de Gemini no encontrado: ${jobId}`);
    if (TERMINAL_STATUSES.has(rec.status)) return rec;
    const at = this.now();
    rec.status = 'cancelled';
    rec.finishedAt = at;
    rec.updatedAt = at;
    this.save(rec);
    return rec;
  }

  private pruneOldTerminal(docId: string): void {
    const all = this.listByDoc(docId, { limit: 500 });
    if (all.length <= this.maxPerDoc) return;
    const terminal = all.filter((r) => TERMINAL_STATUSES.has(r.status));
    const excess = all.length - this.maxPerDoc;
    for (let i = terminal.length - 1; i >= Math.max(0, terminal.length - excess); i--) {
      try {
        fs.unlinkSync(this.filePathFor(terminal[i].jobId));
      } catch {}
    }
  }
}
