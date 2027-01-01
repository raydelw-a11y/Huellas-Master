/**
 * P6.2 (Lado de la página): builds and sends checked, idempotent field-level transactions
 * (`POST /api/docs/:id/tx`) from a client patch + provenance tags, keeping legacy containers
 * on `legacySet` so server-side per-container merges match PUT semantics identically.
 *
 * Pure and unit-testable: no DOM/React/server.ts imports.
 */
import { hashValue } from './core/canonical';
import { collectionSlots } from './core/leaves';
import { CLIPS_FIELD, KEYED_FIELDS, segmentKey, type Path } from './core/paths';
import { inferOps, UNKNOWN, type InferContext, type InferredOp } from './inferOps';
import { PUT_RETRY_DELAYS_MS, isRetryableStatus } from './putRetry';

/** Mirrors `LEGACY_SET_CONTAINERS` in `server/docStore/p61Ops.ts`. */
export const CLIENT_LEGACY_SET_CONTAINERS: ReadonlySet<string> = new Set([
  'clips',
  'docGraphics',
  'docGraphicsAuto',
  'clipFaces',
  'docGraphicsDesign',
  'timelineSettings',
  'references',
  'sunoTracks',
  'audioTracks',
]);

/** P7.2: keyed & clip array collections eligible for granular `set`/`del`/`insert`/`remove`/`order` ops when `granularCollections: true`. */
export const CLIENT_GRANULAR_COLLECTION_FIELDS: ReadonlySet<string> = new Set([
  CLIPS_FIELD,
  ...KEYED_FIELDS,
]);

export interface ClientTxOp {
  op: 'set' | 'del' | 'insert' | 'remove' | 'order' | 'legacySet';
  path: Path;
  value?: unknown;
  prevHash?: string;
  prevAbsent?: boolean;
  /** P7.2 `insert`: predecessor segment key (`null` = first) */
  after?: string | null;
  srcRev?: number;
  stamp?: unknown;
}

export interface ClientTxGroup {
  g: string;
  src: string;
  intent?: { clear?: string[] };
  ops: ClientTxOp[];
}

export interface ClientTxBody {
  txId: string;
  clientId: string;
  clientSeq: number;
  baseRev?: number;
  groups: ClientTxGroup[];
}

export type BuildClientTxResult =
  | {
      action: 'send';
      body: ClientTxBody;
      opCount: number;
      legacyContainers: string[];
      /** Exact top-level documentary keys included in `groups` (only these may be cleared from owedKeys on commit). */
      sentTopKeys: string[];
    }
  | { action: 'noop' }
  | { action: 'drop'; reason: 'stand-in' | 'cross-doc' | 'cross-doc-closure' };

export interface BuildClientTxInput {
  docId: string;
  baseRev?: number | null;
  /** Optional when caller defers sequence reservation until action === 'send' (recommended!). */
  clientId?: string;
  clientSeq?: number;
  txId?: string;
  /** Deferred sequencer: invoked ONLY when ops are non-empty and not dropped (prevents 409 gaps on noop/drop). */
  allocateMeta?: () => { clientId: string; clientSeq: number; txId: string };
  patch: Record<string, unknown>;
  updatedDoc: Record<string, unknown>;
  inferCtx: InferContext;
  stamp?: unknown;
  /** P7.2 opt-in: emit granular `set`/`del`/`insert`/`remove`/`order` ops for tagged `clips` and `KEYED_FIELDS` instead of `legacySet`. */
  granularCollections?: boolean;
}

function sanitizeSrc(raw: string): string {
  const clean = String(raw || '').trim();
  return /^[\w:.-]{1,60}$/.test(clean) ? clean : 'user';
}

function translateScalarOp(op: InferredOp): ClientTxOp | null {
  if (op.op !== 'set' && op.op !== 'del') return null;
  const out: ClientTxOp = {
    op: op.op,
    path: op.path,
  };
  if (op.op === 'set') out.value = op.value;
  if (op.prev !== UNKNOWN) {
    if (op.prev === undefined) {
      out.prevAbsent = true;
    } else {
      out.prevHash = hashValue(op.prev);
    }
  }
  return out;
}

function predecessorKeyForInsert(updatedDoc: Record<string, unknown>, field: string, targetSegKey: string): string | null {
  const arr = updatedDoc[field];
  if (!Array.isArray(arr)) return null;
  const slots = collectionSlots(field, arr);
  if (!slots) return null;
  const idx = slots.findIndex((s) => s.key === targetSegKey);
  if (idx <= 0) return null;
  return slots[idx - 1].key;
}

function translateGranularCollectionOp(op: InferredOp, updatedDoc: Record<string, unknown>): ClientTxOp | null {
  if (op.op === 'set' || op.op === 'del') return translateScalarOp(op);
  if (op.op === 'insert') {
    const field = typeof op.path[0] === 'string' ? op.path[0] : '';
    const seg = op.path[1];
    if (!field || !seg) return null;
    const after = predecessorKeyForInsert(updatedDoc, field, segmentKey(seg));
    return {
      op: 'insert',
      path: op.path,
      value: op.value,
      prevAbsent: true,
      after,
    };
  }
  if (op.op === 'remove') {
    const out: ClientTxOp = { op: 'remove', path: op.path };
    if (op.prev !== UNKNOWN && op.prev !== undefined) {
      out.prevHash = hashValue(op.prev);
    }
    return out;
  }
  if (op.op === 'order') {
    const out: ClientTxOp = { op: 'order', path: op.path, value: op.value };
    if (op.prev !== UNKNOWN) {
      if (op.prev === undefined) out.prevAbsent = true;
      else out.prevHash = hashValue(op.prev);
    }
    return out;
  }
  return null;
}

/**
 * Infers minimal ops from `patch` and translates them into a `POST /api/docs/:id/tx` payload.
 * Complex/collection containers in `CLIENT_LEGACY_SET_CONTAINERS` are coalesced into a single
 * `legacySet` op per container (carrying `srcRev` and copy `stamp`) so the server runs the exact
 * same per-container merges and stale-echo checks as PUT.
 */
export function buildClientTxRequest(input: BuildClientTxInput): BuildClientTxResult {
  const { groups: inferredGroups, diag } = inferOps(input.patch, input.inferCtx);
  if (diag.drop) {
    return { action: 'drop', reason: diag.drop };
  }
  if (!inferredGroups.length) {
    return { action: 'noop' };
  }
  const allowClearSet = new Set<string>(
    Array.isArray(input.inferCtx.options?.allowClearFields) ? input.inferCtx.options!.allowClearFields : []
  );
  const untaggedArrays = new Set<string>(Array.isArray(diag.untaggedArrays) ? diag.untaggedArrays : []);
  const useGranularCollections = input.granularCollections === true;
  const baseRev =
    typeof input.baseRev === 'number' && Number.isSafeInteger(input.baseRev) && input.baseRev >= 0
      ? input.baseRev
      : undefined;

  const txGroups: ClientTxGroup[] = [];
  const legacyContainersSeen = new Set<string>();
  const sentTopKeysSet = new Set<string>();
  let totalOps = 0;

  for (let gi = 0; gi < inferredGroups.length; gi += 1) {
    const ig = inferredGroups[gi];
    const ops: ClientTxOp[] = [];
    const legacyAddedInGroup = new Set<string>();
    const clearFieldsInGroup = new Set<string>();

    for (const op of ig.ops) {
      const top = typeof op.path[0] === 'string' ? op.path[0] : '';
      if (!top) continue;

      const canBeGranularCollection =
        useGranularCollections &&
        CLIENT_GRANULAR_COLLECTION_FIELDS.has(top) &&
        !untaggedArrays.has(top) &&
        op.path.length >= 2;

      if (canBeGranularCollection) {
        const translated = translateGranularCollectionOp(op, input.updatedDoc);
        if (!translated) continue;
        sentTopKeysSet.add(top);
        if (allowClearSet.has(top)) clearFieldsInGroup.add(top);
        ops.push(translated);
        continue;
      }

      if (CLIENT_LEGACY_SET_CONTAINERS.has(top)) {
        if (!legacyAddedInGroup.has(top)) {
          legacyAddedInGroup.add(top);
          legacyContainersSeen.add(top);
          sentTopKeysSet.add(top);
          const srcRev =
            typeof op.srcRev === 'number' && Number.isSafeInteger(op.srcRev) && op.srcRev >= 0
              ? op.srcRev
              : baseRev;
          ops.push({
            op: 'legacySet',
            path: [top],
            value: input.updatedDoc[top],
            ...(srcRev !== undefined ? { srcRev } : {}),
            ...(input.stamp !== undefined ? { stamp: input.stamp } : {}),
          });
          if (allowClearSet.has(top)) clearFieldsInGroup.add(top);
        }
        continue;
      }

      const translated = translateScalarOp(op);
      if (!translated) continue;
      sentTopKeysSet.add(top);
      if (allowClearSet.has(top)) clearFieldsInGroup.add(top);
      ops.push(translated);
    }

    if (!ops.length) continue;
    totalOps += ops.length;
    txGroups.push({
      g: `g${txGroups.length + 1}`,
      src: sanitizeSrc(ig.src),
      ...(clearFieldsInGroup.size > 0 ? { intent: { clear: [...clearFieldsInGroup] } } : {}),
      ops,
    });
  }

  if (!txGroups.length) {
    return { action: 'noop' };
  }

  // Skeptic R1 #3: allocate monotonic clientSeq/txId ONLY after confirming non-empty, non-dropped ops!
  const meta = input.allocateMeta
    ? input.allocateMeta()
    : {
        clientId: String(input.clientId || ''),
        clientSeq: Number(input.clientSeq || 0),
        txId: String(input.txId || ''),
      };

  return {
    action: 'send',
    opCount: totalOps,
    legacyContainers: [...legacyContainersSeen],
    sentTopKeys: [...sentTopKeysSet],
    body: {
      txId: meta.txId,
      clientId: meta.clientId,
      clientSeq: meta.clientSeq,
      ...(baseRev !== undefined ? { baseRev } : {}),
      groups: txGroups,
    },
  };
}

/** Monotonic per-tab sequence and idempotent txId generator for `POST /api/docs/:id/tx`. */
export class ClientTxSequencer {
  private seq = 0;
  readonly clientId: string;

  constructor(rawClientId: string) {
    const clean = String(rawClientId || '').replace(/[^\w.:-]/g, '').slice(0, 60);
    this.clientId = clean.length >= 2 ? clean : `tab_${Date.now().toString(36)}`;
  }

  next(): { clientId: string; clientSeq: number; txId: string } {
    this.seq += 1;
    const rand = Math.random().toString(36).slice(2, 7);
    const txId = `tx_${this.clientId}_${this.seq}_${rand}`.slice(0, 118);
    return { clientId: this.clientId, clientSeq: this.seq, txId };
  }

  syncExpected(expectedSeq: number): void {
    if (Number.isSafeInteger(expectedSeq) && expectedSeq >= 1) {
      this.seq = Math.max(0, expectedSeq - 1);
    }
  }
}

/**
 * Sends a `POST /api/docs/:id/tx` request, retrying transient restart errors (502/503/504 or network failure)
 * with the EXACT SAME `txId` and `clientSeq` so server-side idempotency (`txResults`) guarantees at-most-once commit.
 */
export async function postTxWithRetry(
  url: string,
  body: ClientTxBody,
  stillWanted: () => boolean,
  opts: {
    delays?: readonly number[];
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<Response | null> {
  const delays = opts.delays ?? PUT_RETRY_DELAYS_MS;
  const doFetch = opts.fetchImpl ?? ((u: string, init?: RequestInit) => fetch(u, init));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const serialized = JSON.stringify(body);
  for (let attempt = 0; ; attempt += 1) {
    let res: Response | null = null;
    let error: unknown = null;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: serialized,
      });
    } catch (err) {
      error = err;
    }
    if (res && !isRetryableStatus(res.status)) return res;
    if (attempt >= delays.length) {
      if (res) return res;
      throw error;
    }
    if (!stillWanted()) return null;
    await sleep(delays[attempt]);
    if (!stillWanted()) return null;
  }
}

export interface TxGroupResultSummary {
  g: string;
  status: string;
  reasons?: string[];
  conflicts?: Array<{ path: string; currentHash?: string }>;
}

export type ClassifiedTxResponse =
  | {
      kind: 'ok';
      rev: number | null;
      applied: boolean;
      replayed: boolean;
      refetch: boolean;
      hasStoredDiffs: boolean;
      rejectedGroups: TxGroupResultSummary[];
    }
  | { kind: 'gap'; expected: number }
  | { kind: 'fallback_put'; reason: string }
  | { kind: 'error'; status: number; code: string; message: string };

export function classifyTxResponse(status: number, data: Record<string, unknown> | null): ClassifiedTxResponse {
  if (status === 404 || status === 405) {
    return { kind: 'fallback_put', reason: `status_${status}` };
  }
  if (status === 503 && (data?.code === 'unavailable' || data?.code === 'store-off')) {
    return { kind: 'fallback_put', reason: String(data.code) };
  }
  if (status === 409 && data?.code === 'gap') {
    const gapObj = data.gap as { expected?: unknown } | undefined;
    const expected = Number(gapObj?.expected);
    if (Number.isSafeInteger(expected) && expected >= 1) {
      return { kind: 'gap', expected };
    }
  }
  if (status >= 200 && status < 300 && data && data.ok === true) {
    const results = Array.isArray(data.results) ? (data.results as TxGroupResultSummary[]) : [];
    const rejectedGroups = results.filter((r) => r && r.status === 'rejected');
    const rev = typeof data.rev === 'number' && Number.isFinite(data.rev) ? data.rev : null;
    return {
      kind: 'ok',
      rev,
      applied: Boolean(data.applied),
      replayed: Boolean(data.replayed),
      refetch: Boolean(data.refetch),
      hasStoredDiffs: Array.isArray(data.stored) && data.stored.length > 0,
      rejectedGroups,
    };
  }
  return {
    kind: 'error',
    status,
    code: String(data?.code || 'tx_failed'),
    message: String(data?.error || data?.message || `HTTP ${status}`),
  };
}
