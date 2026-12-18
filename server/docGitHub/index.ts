/**
 * server/docGitHub/index.ts: P4 "GitHub without merges" orchestrator.
 *
 * Wires api.ts (REST + token bucket), listing.ts (what to ingest), ingest.ts (pure per-unit decisions),
 * voice.ts (voice uploader) and push.ts (canonical push). It never takes a lock: server.ts runs every entry point
 * inside its single exclusive chain (D4). No top-level side effects.
 *
 * Assumptions not covered by the shared types (flagged for the integrator):
 * - HistoryBudget's field names are not in the excerpt; HISTORY_BUDGET below is cast.
 * - store.peek(id) returns the doc (with a numeric `rev`) or null; store.docAtRev(id, rev, {paths, budget}) returns a
 *   doc or {doc, rev}; both are read through tolerant adapters.
 * - store.createDoc(doc, ctx) and store.saveMeta() signatures are assumed; they are called through `any`.
 * - planGroup's result is read as {status, ops}: 'ops' commits, 'noop'/'already-applied' maps to skip-already-applied,
 *   a status containing "reject"/"invalid" maps to reject-validator, anything else to conflict.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { HistoryBudget } from '../docStore/store';
import type { TxGroupIn } from '../docStore/tx';
import type { Path } from '../../src/sync/core/paths';
import { planGroup } from '../docStore/tx';
import { createTokenBucket, createGithubApi, gitBlobSha } from './api';
import { buildHeadsView, chooseAnchor, planListing, noteFailure, isDue, clearBackoff } from './listing';
import { ingestUnit, parseDocsText } from './ingest';
import { wantedVoiceNames, listRemoteTts, collectMissingVoice, uploadVoiceBlobs, pushVoiceOnly } from './voice';
import { canonicalPush } from './push';
import type {
  CreateDocGitHubFn, DocGitHub, DocGitHubDeps, DocGitHubState, GhListedPath, GhTombPath, GithubApi, GithubDiag,
  IngestLimits, IngestRunResult, IngestUnitInput, IngestUnitOutput, LeafDecision, PushCtx, PushOpts, PushResult,
  ShadowDoc, ShadowLine, StoreP4, TickReason, TickResult, Unit, VoiceCommitResult, VoiceUploadResult,
  CurrentReaderFn, BaseReaderFn,
} from './types';

/** Module functions, injectable for tests (defaults = the real modules). */
export interface DocGitHubModules {
  createTokenBucket: typeof createTokenBucket; createGithubApi: typeof createGithubApi; gitBlobSha: typeof gitBlobSha;
  buildHeadsView: typeof buildHeadsView; chooseAnchor: typeof chooseAnchor; planListing: typeof planListing;
  noteFailure: typeof noteFailure; isDue: typeof isDue; clearBackoff: typeof clearBackoff;
  ingestUnit: typeof ingestUnit; parseDocsText: typeof parseDocsText;
  wantedVoiceNames: typeof wantedVoiceNames; listRemoteTts: typeof listRemoteTts;
  collectMissingVoice: typeof collectMissingVoice; uploadVoiceBlobs: typeof uploadVoiceBlobs;
  pushVoiceOnly: typeof pushVoiceOnly; canonicalPush: typeof canonicalPush; planGroup: typeof planGroup;
}

const DATA: GhListedPath = 'data/documentaries.json';
const TOMBS: GhTombPath[] = ['data/doc-tombstones.json', 'docs/data/doc-tombstones.json'];
const ACTOR = 'server:github-ingest';
export const GITHUB_INGEST_LIMITS = { maxBlobs: 10, maxPagesPerPath: 5, maxHops: 3 } as const;
const VOICE_CHECK_MS = 60_000;
const FAILURE_NOTICE_AFTER = 5;
// Shape not in the excerpt: assumed field names, cast (see header).
const HISTORY_BUDGET = { maxLines: 5000, maxMs: 250 } as unknown as HistoryBudget;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
function safe<T>(fn: () => T, fb: T): T {
  try {
    return fn();
  } catch {
    return fb;
  }
}
function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
function dayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function shortHash(v: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(v) ?? 'undefined';
  } catch {
    s = String(v);
  }
  return createHash('sha1').update(s).digest('hex').slice(0, 16);
}
function valueAt(doc: unknown, p: Path): unknown {
  let cur: any = doc;
  for (const k of p as unknown as Array<string | number>) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k as any];
  }
  return cur;
}
function idSet(v: unknown): Set<string> {
  const out = new Set<string>();
  if (!v || typeof (v as any)[Symbol.iterator] !== 'function') return out;
  for (const x of v as Iterable<unknown>) {
    if (typeof x === 'string') out.add(x);
    else if (Array.isArray(x) && typeof x[0] === 'string') out.add(x[0]);
    else if (x && typeof (x as any).id === 'string') out.add((x as any).id);
  }
  return out;
}
function unwrapDoc(r: any, fallbackRev: number | null): { doc: any; rev: number } | null {
  if (!r || typeof r !== 'object' || typeof r.then === 'function') return null;
  if ('doc' in r && r.doc && typeof r.doc === 'object') {
    const rev = typeof r.rev === 'number' ? r.rev : typeof r.doc.rev === 'number' ? r.doc.rev : fallbackRev ?? 0;
    return { doc: r.doc, rev };
  }
  return { doc: r, rev: typeof r.rev === 'number' ? r.rev : fallbackRev ?? 0 };
}
function saveMeta(store: StoreP4): void {
  (store as any).saveMeta();
}

/** D14 writer check: an apply/conflict decision inside a doc whose raw D and P share updatedAt. */
export function sameUpdatedAtViolations(line: ShadowLine): string[] {
  const out: string[] = [];
  for (const d of line.docs || []) {
    if (!d.sameUpdatedAt) continue;
    for (const l of d.leaves || []) if (l.d === 'apply' || l.d === 'conflict') out.push(`${d.id}:${l.p}`);
  }
  return out;
}

/** §6: one line per unit in filter-log/github-shadow-<day>.jsonl. Never throws. */
export function writeShadowLine(deps: DocGitHubDeps, line: ShadowLine): void {
  try {
    const v = line.sameUpdatedAtViolations ?? sameUpdatedAtViolations(line);
    const out: ShadowLine = v.length ? { ...line, sameUpdatedAtViolations: v } : line;
    const t = Date.parse(line.at);
    const rel = `filter-log/github-shadow-${dayOf(Number.isFinite(t) ? t : deps.now())}.jsonl`;
    if (deps.appendJsonl) {
      deps.appendJsonl(rel, out);
      return;
    }
    const abs = path.join(deps.storeDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.appendFileSync(abs, JSON.stringify(out) + '\n');
  } catch (e) {
    try {
      deps.log(`[GitHub] no se pudo escribir el registro sombra: ${errMsg(e)}`);
    } catch {}
  }
}

function defaultModules(): DocGitHubModules {
  return {
    createTokenBucket, createGithubApi, gitBlobSha, buildHeadsView, chooseAnchor, planListing, noteFailure, isDue,
    clearBackoff, ingestUnit, parseDocsText, wantedVoiceNames, listRemoteTts, collectMissingVoice, uploadVoiceBlobs,
    pushVoiceOnly, canonicalPush, planGroup,
  };
}

/** createDocGitHub with injectable module functions (tests). */
export function createDocGitHubWith(deps: DocGitHubDeps, overrides: Partial<DocGitHubModules> = {}): DocGitHub {
  const m: DocGitHubModules = { ...defaultModules(), ...overrides };
  const bucket = m.createTokenBucket({ capacity: 60, perHour: 600, now: deps.now });
  const api: GithubApi = m.createGithubApi({
    fetch: deps.fetch, token: deps.token, repoApi: deps.api.repoApi, branch: deps.api.branch,
    bucket, now: deps.now, log: deps.log,
  });
  const state: DocGitHubState = {
    etag: null, head: null, headTree: null, backlog: [], backlogSince: null, backoff: new Map(), bucket,
    ttsListing: null, voiceQueued: new Set(), lastVoiceCheckAt: 0, viewCache: new Map(), firstTickDone: false,
    failures: { consecutive: 0, total: 0, lastError: null, noticeSent: false },
    lastPushLatencyMs: null, lastTickAt: null, lastPush: null, lastPushAt: null,
  };
  let stopped = false;
  let backlogHead: string | null = null;
  /** the backlog was planned in this mode (shadow plans never feed a canonical run) */
  let backlogDry: boolean | null = null;
  /** state.etag was taken in this mode: a canonical tick never trusts a 304 earned by shadow ticks */
  let etagDry: boolean | null = null;
  let pendingAdvance: string | null = null;
  let headTreeCommit: string | null = null;
  // D4: a result push gets at most one ingestion run (the tick's, or the 422 rebuild's)
  let resultMode = false;
  let resultRunUsed = false;

  const log = (msg: string) => safe(() => deps.log(msg), undefined);

  function noteRunFailure(err: string, dry: boolean): void {
    const f = state.failures;
    f.consecutive++;
    f.total++;
    f.lastError = err;
    if (!dry && f.consecutive >= FAILURE_NOTICE_AFTER && !f.noticeSent) {
      f.noticeSent = true;
      safe(() => deps.live.ownerAlert('github-ingest-failing',
        `No se pueden traer los cambios de GitHub Pages (${f.consecutive} intentos fallidos seguidos). Se siguen reintentando solos.`), undefined);
    }
  }
  function noteRunSuccess(): void {
    state.failures.consecutive = 0;
    state.failures.noticeSent = false;
  }
  function anyDue(now: number): boolean {
    for (const sha of state.backoff.keys()) if (m.isDue(state.backoff, sha, now)) return true;
    return false;
  }
  function writeConflictSafe(c: Parameters<DocGitHubDeps['writeConflict']>[0]): void {
    try {
      deps.writeConflict(c);
    } catch (e) {
      log(`[GitHub] no se pudo guardar el conflicto de ${c.docId}: ${errMsg(e)}`);
    }
  }

  /** view(P)[id], lazily computed per id, LRU of 2 parent blobs. */
  function viewOf(parentBlob: string | null, parentText: string | null): (id: string) => unknown {
    if (!parentBlob || parentText == null) return () => undefined;
    let cache = state.viewCache.get(parentBlob);
    if (cache) state.viewCache.delete(parentBlob);
    else cache = new Map();
    state.viewCache.set(parentBlob, cache);
    while (state.viewCache.size > 2) state.viewCache.delete(state.viewCache.keys().next().value as string);
    const raw = new Map<string, unknown>();
    for (const d of m.parseDocsText(parentText) ?? []) if (d && typeof d.id === 'string') raw.set(d.id, d);
    const map = cache;
    return (id) => {
      if (map.has(id)) return map.get(id);
      const d = raw.get(id);
      if (d === undefined) return undefined;
      const v = safe(() => deps.clientView(JSON.parse(JSON.stringify(d))), undefined);
      map.set(id, v);
      return v;
    };
  }

  function setDecision(docs: ShadowDoc[], docId: string, p: string, d: LeafDecision, h: string): void {
    let doc = docs.find((x) => x.id === docId);
    if (!doc) docs.push((doc = { id: docId, edited: true, sameUpdatedAt: false, leaves: [] }));
    const leaf = doc.leaves.find((l) => l.p === p);
    if (leaf) leaf.d = d;
    else doc.leaves.push({ p, d, h });
  }

  async function applyOutput(unit: Unit, out: IngestUnitOutput, docs: ShadowDoc[], remote: Map<string, any>,
    deviceBytes: Buffer | null, store: StoreP4, readCurrent: CurrentReaderFn, res: IngestRunResult): Promise<void> {
    const at = new Date(deps.now()).toISOString();
    if (out.status === 'quarantine') {
      try {
        deps.writeForeignCopy(deviceBytes ?? Buffer.alloc(0), `github-${unit.class}-${unit.last.slice(0, 12)}`);
      } catch (e) {
        log(`[GitHub] no se pudo poner en cuarentena ${unit.last}: ${errMsg(e)}`);
      }
      res.quarantined++;
    } else {
      for (const c of out.creates) {
        try {
          await (store as any).createDoc(c.doc, deps.pagesCtx(out.origin, remote.get(c.docId)));
          res.applied++;
        } catch (e) {
          writeConflictSafe({ at, docId: c.docId, path: '', source: 'github-pages', reason: 'conflict',
            message: `Documental nuevo desde GitHub Pages no creado: ${errMsg(e)}`, commit: unit.last,
            incomingHash: shortHash(c.doc), currentHash: '', baseHash: null });
          res.conflicts++;
        }
      }
      const appliedDocs = new Set<string>();
      for (const leaf of out.leaves) {
        let decision: LeafDecision = 'apply';
        let detail = '';
        const cur = readCurrent(leaf.docId);
        if (!cur) decision = 'conflict';
        else {
          try {
            const plan: any = m.planGroup(cur.doc as any, leaf.group, () => ({ value: leaf.valueAtBase }));
            const status = String(plan?.status ?? '');
            if (status === 'ops') {
              const ctx = deps.pagesCtx(out.origin, remote.get(leaf.docId));
              const r: any = await (store as any).commitDocOps(leaf.docId, plan.ops, ctx, { mode: 'checked' });
              if (r && r.ok === false) {
                decision = 'reject-validator';
                detail = String(r.error ?? r.reason ?? '');
              } else appliedDocs.add(leaf.docId);
            } else if (status === 'noop' || status === 'already-applied') decision = 'skip-already-applied';
            else decision = /reject|invalid/i.test(status) ? 'reject-validator' : 'conflict';
          } catch (e) {
            decision = 'reject-validator';
            detail = errMsg(e);
          }
        }
        setDecision(docs, leaf.docId, leaf.pathKey, decision, leaf.incomingHash);
        if (decision === 'apply') res.applied++;
        else if (decision === 'conflict' || decision === 'reject-validator') {
          writeConflictSafe({
            at, docId: leaf.docId, title: remote.get(leaf.docId)?.title, path: leaf.pathKey, source: 'github-pages',
            reason: decision,
            message: decision === 'reject-validator'
              ? `Cambio desde GitHub Pages rechazado por el validador${detail ? `: ${detail}` : ''}`
              : 'Cambio desde GitHub Pages no aplicado',
            commit: unit.last, incomingHash: leaf.incomingHash,
            currentHash: shortHash(cur ? valueAt(cur.doc, leaf.path) : undefined), baseHash: shortHash(leaf.valueAtBase),
            p: leaf.path, value: leaf.incoming, kept: cur ? valueAt(cur.doc, leaf.path) : undefined,
            ...(cur ? { curRev: cur.rev } : {}),
          });
          res.conflicts++;
        }
      }
      // updatedAt = max(M, D), only for docs with ≥1 applied leaf, never now
      for (const u of out.updatedAt) {
        if (!appliedDocs.has(u.docId)) continue;
        const cur = readCurrent(u.docId);
        const prev = cur?.doc ? (cur.doc as any).updatedAt : undefined;
        if (!cur || String(prev ?? '') >= u.updatedAt) continue;
        try {
          const group = { ops: [{ op: 'set', path: ['updatedAt'], value: u.updatedAt, prev }], src: 'pages' } as unknown as TxGroupIn;
          const plan: any = m.planGroup(cur.doc as any, group, () => null);
          if (plan?.status === 'ops') {
            await (store as any).commitDocOps(u.docId, plan.ops, deps.pagesCtx(out.origin, remote.get(u.docId)), { mode: 'checked' });
          }
        } catch (e) {
          log(`[GitHub] updatedAt de ${u.docId}: ${errMsg(e)}`);
        }
      }
      if (out.mainCopies.length) {
        const r = deps.live.recordMainCopies(out.mainCopies, unit.last, unit.blobs[DATA]);
        for (const id of r.failed) {
          writeConflictSafe({ at, docId: id, path: '', source: 'github-pages', reason: 'main-copy-failed',
            message: 'No se pudo guardar la copia de GitHub Pages de un documental no disponible', commit: unit.last,
            incomingHash: shortHash(remote.get(id)), currentHash: '', baseHash: null });
          res.conflicts++;
        }
      }
      for (const id of out.tombstoneAdds) deps.docTombstones.add(id, unit.last);
    }
    for (const c of out.conflicts) {
      writeConflictSafe(c);
      res.conflicts++;
    }
    if (out.groupedStaleEcho > 0) {
      writeConflictSafe({ at, docId: '*', path: '', source: 'github-pages', reason: 'stale-echo',
        message: `Una versión antigua de la página envió ${out.groupedStaleEcho} cambios que no se aplicaron`,
        commit: unit.last, incomingHash: '', currentHash: '', baseHash: null });
    }
  }

  async function processUnit(u0: Unit, dry: boolean, store: StoreP4, res: IngestRunResult,
    chainSeq: Map<string, number>): Promise<'done' | 'stop'> {
    const t0 = deps.now();
    let unit = u0;
    if (!m.isDue(state.backoff, unit.last, t0)) return 'stop'; // order matters: a waiting unit blocks the later ones
    // A parent ingested earlier in this run (or before) gives an exact rev(P), better than approx/none.
    if (unit.parent && (unit.revP.source === 'approx' || unit.revP.source === 'none')) {
      const s = chainSeq.get(unit.parent) ?? safe(() => store.ingestedSeqOf(unit.parent as string), null);
      if (s != null) unit = { ...unit, revP: { source: 'ingested', rev: s, approxAt: null } };
    }
    const fail = (err: string) => {
      m.noteFailure(state.backoff, unit.last, 'transient', err, deps.now());
      res.ok = false;
      res.transient = { sha: unit.last, error: err };
      noteRunFailure(err, dry);
      log(`[GitHub] ${unit.last.slice(0, 7)}: ${err} (se reintenta)`);
    };
    const want = [unit.blobs[DATA], unit.parentBlobs[DATA], ...TOMBS.map((p) => unit.blobs[p]), ...TOMBS.map((p) => unit.parentBlobs[p])];
    const uniq = [...new Set(want.filter((s): s is string => !!s))];
    const need = uniq.filter((s) => !safe(() => deps.mainBlobs.has(s), false)).length;
    if (need > 0 && res.blobsFetched > 0 && res.blobsFetched + need > GITHUB_INGEST_LIMITS.maxBlobs) return 'stop';
    const before = res.blobsFetched;
    const bytes = new Map<string, Buffer>();
    for (const sha of uniq) {
      const cached = safe(() => deps.mainBlobs.get(sha), null);
      if (cached) {
        bytes.set(sha, cached);
        continue;
      }
      const r = await api.getBlob(sha);
      res.blobsFetched++;
      if (r.ok && m.gitBlobSha(r.data.bytes) === sha) {
        bytes.set(sha, r.data.bytes);
        continue;
      }
      const transient = r.ok === true ? true : r.transient;
      const error = r.ok === true ? 'blob-sha-mismatch' : r.error;
      if (transient) {
        fail(error);
        return 'stop';
      }
      bytes.set(sha, Buffer.alloc(0)); // permanent: empty → unparseable → quarantined by ingestUnit, never blocks
    }
    const text = (sha: string | null) => (sha && bytes.has(sha) ? (bytes.get(sha) as Buffer).toString('utf8') : null);
    const dataBlob = unit.blobs[DATA];
    const parentBlob = unit.parentBlobs[DATA];
    const deviceText = text(dataBlob) ?? text(parentBlob) ?? '[]';
    const parentText = text(parentBlob);
    const deviceList = m.parseDocsText(deviceText);
    const remote = new Map<string, any>();
    for (const d of deviceList ?? []) if (d && typeof d.id === 'string') remote.set(d.id, d);

    const readCurrent: CurrentReaderFn = (id) => safe(() => unwrapDoc((store as any).peek(id), null), null);
    const readBase: BaseReaderFn = (id, paths) => {
      const rp = unit.revP;
      if (rp.source === 'none') return null;
      let rev = rp.rev;
      let exact = true;
      if (rp.source === 'approx') {
        exact = false;
        rev = rp.approxAt != null ? safe(() => store.revAtTime(id, rp.approxAt as number), null) : null;
      }
      if (rev == null) return null;
      const r = safe(() => unwrapDoc((store as any).docAtRev(id, rev, { paths, budget: HISTORY_BUDGET }), rev), null);
      return r ? { doc: r.doc, rev: r.rev, exact } : null;
    };
    const input: IngestUnitInput = {
      unit, deviceDataText: deviceText, parentDataText: parentText,
      deviceTombTexts: TOMBS.map((p) => text(unit.blobs[p])).filter((t): t is string => t != null),
      parentTombTexts: TOMBS.map((p) => text(unit.parentBlobs[p])).filter((t): t is string => t != null),
      readCurrent, readBase,
      isTombstoned: (id) => safe(() => deps.docTombstones.has(id), false),
      unavailable: idSet(safe(() => (store as any).unavailableDocs(), [])),
      viewOfParent: viewOf(parentBlob, parentText),
      staleEcho: deps.staleEcho ?? null, dry, now: t0,
    };
    let out: IngestUnitOutput;
    try {
      out = m.ingestUnit(input);
    } catch (e) {
      fail(`ingest: ${errMsg(e)}`);
      return 'stop';
    }
    const docs: ShadowDoc[] = (out.docs || []).map((d) => ({ ...d, leaves: (d.leaves || []).map((l) => ({ ...l })) }));
    try {
      if (!dry) {
        await applyOutput(unit, out, docs, remote, dataBlob ? bytes.get(dataBlob) ?? null : null, store, readCurrent, res);
        // D18: after success only, in this order
        const seq = store.seq;
        if (dataBlob) {
          deps.live.noteGithubHead({ commit: unit.last, blob: dataBlob, remoteList: deviceList, actor: ACTOR });
          deps.live.addKnownBlob(dataBlob);
          const b = bytes.get(dataBlob);
          if (b && b.length) deps.mainBlobs.putForeign(dataBlob, unit.last, seq, b);
        }
        store.recordIngestedMain(unit.last, dataBlob ?? '', seq);
        store.setIngestCursor(unit.last);
        saveMeta(store);
        chainSeq.set(unit.last, seq);
      } else {
        store.setShadowCursor(unit.last);
        saveMeta(store);
        chainSeq.set(unit.last, store.seq);
      }
    } catch (e) {
      fail(`aplicar: ${errMsg(e)}`);
      return 'stop';
    }
    if (out.heal.length) res.heal = true;
    m.clearBackoff(state.backoff, unit.last);
    res.units++;
    const line: ShadowLine = {
      v: 1, at: new Date(t0).toISOString(), commit: unit.last, first: unit.first, parent: unit.parent,
      class: unit.class, tab: unit.tab, coalesced: unit.coalesced, revP: unit.revP.rev, revPSource: unit.revP.source,
      docs, tombstones: { added: out.tombstoneAdds, removedIgnored: out.tombstoneRemovedIgnored },
      blobsFetched: res.blobsFetched - before, ms: Math.max(0, deps.now() - t0),
      ...(dry ? { dry: true } : {}),
      ...(unit.approxHead ? { anomaly: 'approx-head' } : out.quarantineReason ? { anomaly: out.quarantineReason } : {}),
    };
    const v = sameUpdatedAtViolations(line);
    if (v.length) line.sameUpdatedAtViolations = v;
    writeShadowLine(deps, line);
    res.shadowLines.push(line);
    return 'done';
  }

  /** Internal ingest(): shared by tick() and push.ts's 422 rebuild. fresh = re-plan instead of draining the backlog. */
  async function runIngest(dry: boolean, fresh: boolean): Promise<IngestRunResult> {
    const now = deps.now();
    const store = deps.live.store;
    const res: IngestRunResult = {
      ok: true, dry, units: 0, applied: 0, conflicts: 0, quarantined: 0, blobsFetched: 0,
      backlog: state.backlog.length, anchorMissing: false, heal: false, shadowLines: [],
    };
    if (!store) return { ...res, ok: false };
    if (!state.head) return res;
    if (resultMode) resultRunUsed = true;
    let units: Unit[];
    if (!fresh && state.backlog.length > 0 && backlogHead === state.head && backlogDry === dry) units = state.backlog.slice();
    else {
      const heads = m.buildHeadsView(store, dry);
      const limits: IngestLimits = { ...GITHUB_INGEST_LIMITS, dry, budget: HISTORY_BUDGET };
      let lr: Awaited<ReturnType<typeof planListing>>;
      try {
        lr = await m.planListing({ api, heads, head: state.head, limits, now, log });
      } catch (e) {
        lr = { ok: false, transient: true, error: errMsg(e) };
      }
      if ((lr.ok === false)) {
        const key = lr.sha ?? state.head;
        m.noteFailure(state.backoff, key, lr.transient ? 'transient' : 'permanent', lr.error, now);
        noteRunFailure(lr.error, dry);
        return { ...res, ok: false, transient: { sha: key, error: lr.error } };
      }
      const plan = lr.plan;
      m.clearBackoff(state.backoff, state.head);
      // a key that is neither the head nor a planned unit is never retried: drop it, or anyDue() re-plans every tick
      const planned = new Set(plan.units.map((u) => u.last));
      for (const k of [...state.backoff.keys()]) if (k !== state.head && !planned.has(k)) state.backoff.delete(k);
      res.anchorMissing = plan.anchorMissing;
      if (!dry) {
        if (plan.anchorMissing) {
          safe(() => deps.live.ownerAlert('github-anchor-missing',
            'No se encontró en GitHub el último punto sincronizado (¿historial reescrito?). Se reinicia desde la versión actual.'), undefined);
        }
        if (plan.firstRun && !heads.canonicalSwitch) {
          const a = m.chooseAnchor(heads);
          store.setCanonicalSwitch({ anchor: plan.anchor, anchorSeq: a?.seq ?? null, head: plan.head, at: now });
          saveMeta(store);
        }
      }
      for (const a of plan.anomalies) log(`[GitHub] anomalía: ${a}`);
      // ownBlobsToCache is not acted on here: putOwn needs the bytes, which only push.ts holds.
      units = plan.units;
      pendingAdvance = plan.cursorAdvanceTo;
      backlogHead = state.head;
      backlogDry = dry;
    }
    // listing's cursorAdvanceTo: the own/ingested commits skipped BEFORE the first planned unit (or the head when
    // nothing is planned). It never lies past a unit, so it is applied before the units: applied after them it moved
    // the cursor back past a unit just processed (12/18: shadow re-read a Pages push and logged a false conflict).
    if (pendingAdvance) {
      try {
        if (dry) store.setShadowCursor(pendingAdvance);
        else store.setIngestCursor(pendingAdvance);
        saveMeta(store);
      } catch (e) {
        log(`[GitHub] cursor: ${errMsg(e)}`);
      }
      pendingAdvance = null;
    }
    const chainSeq = new Map<string, number>();
    let i = 0;
    for (; i < units.length; i++) if ((await processUnit(units[i], dry, store, res, chainSeq)) !== 'done') break;
    state.backlog = units.slice(i);
    state.backlogSince = state.backlog.length ? state.backlogSince ?? now : null;
    res.backlog = state.backlog.length;
    // a run stopped by a waiting unit is not a success: D10's consecutive-failure alert must still be able to fire
    if (res.ok === true && (res.units > 0 || state.backlog.length === 0)) noteRunSuccess();
    if (res.heal && !dry) deps.schedulePush();
    return res;
  }

  async function headTree(): Promise<string | null> {
    if (!state.head) return null;
    if (state.headTree && headTreeCommit === state.head) return state.headTree;
    const r = await api.getCommit(state.head);
    if ((r.ok === false)) return null;
    state.headTree = r.data.tree;
    headTreeCommit = state.head;
    return state.headTree;
  }

  async function voiceEntries(): Promise<VoiceUploadResult | null> {
    try {
      if (!deps.pushEnabled() || !state.ttsListing) return null;
      const files = m.collectMissingVoice(deps.voice, m.wantedVoiceNames(deps.live.peekAll()), state.ttsListing, state.voiceQueued);
      return files.length ? await m.uploadVoiceBlobs(api, deps.voice, files) : null;
    } catch (e) {
      log(`[GitHub] voz: ${errMsg(e)}`);
      return null;
    }
  }

  function pushCtx(): PushCtx {
    return {
      deps, api, state,
      ingest: () => runIngest(deps.mode() !== 'canonical', true),
      canIngest: () => !(resultMode && resultRunUsed),
      voiceEntries,
    };
  }

  /** D17: every 60 s, missing voice files go up as a voice-only commit; never blocks data. */
  async function voiceCheck(now: number): Promise<VoiceCommitResult | null> {
    if (!state.head || now - state.lastVoiceCheckAt < VOICE_CHECK_MS) return null;
    if (!safe(() => deps.pushEnabled(), false)) return null;
    state.lastVoiceCheckAt = now;
    try {
      const tree = await headTree();
      if (!tree) return null;
      const l = await m.listRemoteTts(api, state.head, tree, state.ttsListing);
      if ((l.ok === false)) return { ok: false, files: 0, attempts: 0, error: l.error };
      state.ttsListing = l.data;
      const files = m.collectMissingVoice(deps.voice, m.wantedVoiceNames(deps.live.peekAll()), l.data, state.voiceQueued);
      if (!files.length) return { ok: true, files: 0, attempts: 0, skipped: 'none-missing' };
      // §5: missing voice rides with a data push due within 60 s that is not held or deferred
      if (resultMode || safe(() => deps.dataPushDueWithin?.(VOICE_CHECK_MS) === true, false)) {
        return { ok: true, files: 0, attempts: 0, skipped: 'rides-with-data' };
      }
      return await m.pushVoiceOnly(pushCtx(), files);
    } catch (e) {
      return { ok: false, files: 0, attempts: 0, error: errMsg(e) };
    }
  }

  async function tick(reason: TickReason, opts: { dry?: boolean } = {}): Promise<TickResult> {
    const mode = deps.mode();
    const dry = mode !== 'canonical' || opts.dry === true;
    const now = deps.now();
    const base: TickResult = { ok: true, mode, dry, notModified: false, head: state.head, ingest: null, voice: null };
    if (stopped) return { ...base, ok: false, error: 'sincronización con GitHub detenida' };
    if (mode === 'legacy') return { ...base, hold: true, holdReason: 'mode-legacy' };
    if (!deps.token()) return { ...base, hold: true, holdReason: 'no-token' };
    if (!deps.docsCanWrite()) return { ...base, hold: true, holdReason: 'docs-cannot-write' };
    state.lastTickAt = now;
    if (!deps.ready() || !deps.live.store) return { ...base, ok: false, error: 'el almacén de documentales no está listo' };
    const ref = await api.checkRef(etagDry === dry ? state.etag : null);
    if ((ref.ok === false)) {
      noteRunFailure(ref.error, dry);
      log(`[GitHub] tick ${reason}: ${ref.error}`);
      return { ...base, ok: false, error: ref.error };
    }
    let notModified = false;
    if (ref.data.notModified === true) {
      notModified = true;
      if (ref.data.etag) state.etag = ref.data.etag;
    } else {
      state.etag = ref.data.etag;
      etagDry = dry;
      const changed = state.head !== ref.data.sha;
      state.head = ref.data.sha;
      // push.ts trusts state.headTree for state.head: a new head never keeps the old head's tree
      if (changed) { state.headTree = null; headTreeCommit = null; }
      if (changed && !dry) {
        // D19: the ref gives a commit; the ring matches on blob
        const store = deps.live.store;
        const rec = safe(() => m.buildHeadsView(store, false).ownByCommit.get((ref.data as { sha?: string }).sha as string), undefined);
        if (rec?.blob) safe(() => deps.live.noteOwnMainHead(rec.blob), undefined);
      }
    }
    let ingest: IngestRunResult | null = null;
    if (!notModified || state.backlog.length > 0 || anyDue(now)) ingest = await runIngest(dry, !notModified);
    const ok = !ingest || ingest.ok;
    if (ok && mode === 'canonical' && !opts.dry && !state.firstTickDone) {
      state.firstTickDone = true;
      if (safe(() => deps.pushPendingAtBoot(), false)) deps.schedulePush(); // D16
    }
    // shadow never commits voice on its own: the legacy push still uploads it
    const voice = dry ? null : await voiceCheck(now);
    return {
      ...base, ok, notModified, head: state.head, ingest, voice,
      ...(ingest?.transient ? { error: ingest.transient.error } : {}),
    };
  }

  async function push(opts: PushOpts = {}): Promise<PushResult> {
    if (stopped) return { synced: false, total: 0, error: 'sincronización con GitHub detenida' };
    if (deps.mode() !== 'canonical') return { synced: false, total: 0, hold: true, reason: 'mode' };
    if (!deps.token()) return { synced: false, total: 0, hold: true, reason: 'no-token' };
    if (!deps.docsCanWrite()) return { synced: false, total: 0, hold: true, reason: 'docs-cannot-write' };
    let r: PushResult;
    try {
      r = await m.canonicalPush(pushCtx(), opts);
    } catch (e) {
      r = { synced: false, total: 0, error: errMsg(e) };
    }
    state.lastPush = r;
    if (r.synced) state.lastPushAt = deps.now();
    return r;
  }

  async function pushResultNow(): Promise<PushResult> {
    const t0 = deps.now();
    resultMode = true;
    resultRunUsed = false;
    try {
      const t = await tick('relay');
      if (t.hold) return { synced: false, total: 0, hold: true, reason: t.holdReason };
      const r = await push({ result: true });
      state.lastPushLatencyMs = deps.now() - t0;
      if (!stopped && !r.synced && !r.hold && !r.deferred) deps.schedulePush({ now: true, result: true });
      return r;
    } finally {
      resultMode = false;
    }
  }

  function diagnostics(): GithubDiag {
    const meta: any = safe(() => (deps.live.store as any)?.getMeta(), null);
    const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
    return {
      mode: safe(() => deps.mode(), 'legacy' as const), head: state.head,
      cursor: meta?.lastIngestedMainCommit ?? null, shadowCursor: meta?.shadowLastCommit ?? null,
      backlog: { count: state.backlog.length, since: iso(state.backlogSince) },
      backoff: [...state.backoff].map(([sha, e]) => ({ sha, ...e })),
      failures: { ...state.failures },
      lastPushLatencyMs: state.lastPushLatencyMs, lastTickAt: iso(state.lastTickAt), lastPushAt: iso(state.lastPushAt),
      bucket: { tokens: state.bucket.available(), capacity: state.bucket.capacity },
      calls: api.stats(), firstTickDone: state.firstTickDone,
    };
  }

  return { tick, push, pushResultNow, diagnostics, stop: () => { stopped = true; } };
}

export const createDocGitHub: CreateDocGitHubFn = (deps) => createDocGitHubWith(deps);
