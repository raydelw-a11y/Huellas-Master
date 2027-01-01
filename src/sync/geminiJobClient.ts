/**
 * P9-2 & P9-3 (sync plan — «Pedidos a Gemini guardados como registros»):
 * Client helper for server-backed Gemini job records and explicit Gemini-vs-User conflict resolution.
 *
 * - Dormant by default (`enabled: false`) until controlled activation.
 * - Classifies each finished job into:
 *    - `'auto-apply'`: target field was not edited locally or on server since `baseRev`.
 *    - `'choose-conflict'`: either the server flagged `status: 'conflict'` OR the local tab has unsaved
 *      edits on `targetPath` -> UI must present explicit choice («Usar respuesta de Gemini» vs «Conservar lo tuyo»).
 *    - `'pending'` / `'terminal'`: no user action required.
 */

export type ClientGeminiJobStatus =
  | 'queued'
  | 'running'
  | 'ready'
  | 'applied'
  | 'conflict'
  | 'failed'
  | 'cancelled'
  | 'discarded';

export interface ClientGeminiJobRecord {
  jobId: string;
  docId: string;
  stageKey: string;
  targetPath: string[];
  baseRev: number;
  baseValueHash: string;
  status: ClientGeminiJobStatus;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  appliedAt?: number;
  appliedRev?: number;
  promptSummary?: string;
  resultValue?: unknown;
  resultHash?: string;
  conflictCurrentHash?: string;
  conflictCurrentRev?: number;
  error?: string;
  resolution?: 'gemini' | 'user';
}

export type GeminiJobActionPlan =
  | { action: 'auto-apply'; job: ClientGeminiJobRecord }
  | { action: 'choose-conflict'; job: ClientGeminiJobRecord; reason: 'server-changed' | 'local-dirty' }
  | { action: 'pending'; job: ClientGeminiJobRecord }
  | { action: 'terminal'; job: ClientGeminiJobRecord };

export function classifyGeminiJobForUi(
  job: ClientGeminiJobRecord,
  opts: { localDirtyPaths?: ReadonlySet<string> } = {}
): GeminiJobActionPlan {
  if (job.status === 'queued' || job.status === 'running') {
    return { action: 'pending', job };
  }
  if (job.status === 'applied' || job.status === 'failed' || job.status === 'cancelled' || job.status === 'discarded') {
    return { action: 'terminal', job };
  }
  if (job.status === 'conflict') {
    return { action: 'choose-conflict', job, reason: 'server-changed' };
  }
  // status === 'ready': check whether the local tab has unsaved edits on the same targetPath.
  const pathJoined = job.targetPath.join('.');
  if (opts.localDirtyPaths && (opts.localDirtyPaths.has(pathJoined) || opts.localDirtyPaths.has(JSON.stringify(job.targetPath)))) {
    return { action: 'choose-conflict', job, reason: 'local-dirty' };
  }
  return { action: 'auto-apply', job };
}

export interface GeminiJobClientOptions {
  apiBaseUrl?: string;
  /** Feature gate: stays dormant when false (default false). */
  enabled?: boolean;
  fetchImpl?: typeof fetch;
}

export class GeminiJobClient {
  private readonly apiBaseUrl: string;
  readonly enabled: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: GeminiJobClientOptions = {}) {
    this.apiBaseUrl = String(opts.apiBaseUrl || '').trim().replace(/\/+$/, '');
    this.enabled = opts.enabled === true;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch.bind(globalThis);
  }

  async listForDoc(docId: string, status?: ClientGeminiJobStatus): Promise<ClientGeminiJobRecord[]> {
    if (!this.enabled) return [];
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    const res = await this.fetchImpl(`${this.apiBaseUrl}/api/docs/${encodeURIComponent(docId)}/gemini-jobs${qs}`);
    const data = (await res.json()) as { ok?: boolean; jobs?: ClientGeminiJobRecord[] };
    if (!res.ok || !data?.ok || !Array.isArray(data.jobs)) return [];
    return data.jobs;
  }

  async createJob(input: {
    docId: string;
    stageKey: string;
    targetPath: string[];
    promptSummary?: string;
    actor?: string;
  }): Promise<{ ok: boolean; job?: ClientGeminiJobRecord; error?: string }> {
    if (!this.enabled) return { ok: false, error: 'disabled' };
    const res = await this.fetchImpl(`${this.apiBaseUrl}/api/docs/${encodeURIComponent(input.docId)}/gemini-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stageKey: input.stageKey,
        targetPath: input.targetPath,
        ...(input.promptSummary ? { promptSummary: input.promptSummary } : {}),
        ...(input.actor ? { actor: input.actor } : {}),
      }),
    });
    const data = (await res.json()) as any;
    if (!res.ok || !data?.ok) return { ok: false, error: String(data?.error || `HTTP ${res.status}`) };
    return { ok: true, job: data.job as ClientGeminiJobRecord };
  }

  async resolveJob(
    jobId: string,
    choice: 'gemini' | 'user',
    opts?: { expectedCurrentValueHash?: string }
  ): Promise<{ ok: boolean; conflict?: boolean; job?: ClientGeminiJobRecord; rev?: number; error?: string }> {
    if (!this.enabled) return { ok: false, error: 'disabled' };
    const res = await this.fetchImpl(`${this.apiBaseUrl}/api/docs/gemini-jobs/${encodeURIComponent(jobId)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        choice,
        ...(opts?.expectedCurrentValueHash ? { expectedCurrentValueHash: opts.expectedCurrentValueHash } : {}),
      }),
    });
    const data = (await res.json()) as any;
    if (res.status === 409) {
      return { ok: false, conflict: true, job: data?.job, error: String(data?.error || 'conflict') };
    }
    if (!res.ok || !data?.ok) {
      return { ok: false, error: String(data?.error || `HTTP ${res.status}`) };
    }
    return { ok: true, job: data.job as ClientGeminiJobRecord, rev: typeof data.rev === 'number' ? data.rev : undefined };
  }
}
