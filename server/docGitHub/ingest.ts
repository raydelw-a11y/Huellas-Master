/**
 * server/docGitHub/ingest.ts: pure ingestion of one listed unit (design §3 steps 8, 9, 11, 12).
 *
 * No I/O and no GithubApi: index.ts reads the blobs, the store (M and base) and view(P), then applies the plan
 * returned here (one planGroup + one commitDocOps per PlannedLeaf, D24), the creates, the main copies, the
 * tombstone adds and the updatedAt bumps. `dry` does not change the plan: index.ts decides not to commit.
 *
 * Local assumptions (not in types.ts):
 * - LeafOp (src/sync/core/leaves.ts) carries its path in `.p` (Path) and its kind in `.k` (OpKind). Membership ops
 *   ('insert'/'remove') are mapped to a `set` with prevAbsent (the ifAbsent insert) or a `del` checked against
 *   base. 'order' ops cannot be expressed as a TxOpIn: they become a needs-intent conflict.
 * - Tombstone files are accepted as an array of ids / {id} objects, {ids|tombstones|deleted: [...]}, or an
 *   object keyed by id.
 */
import { ABSENT_HASH, hashText, hashValue } from '../../src/sync/core/canonical';
import { diffLeaves, getLeafValue, isPlainObject, type LeafOp } from '../../src/sync/core/leaves';
import { isLineSelector, pathKey, SERVER_OWNED_TOP, type Path } from '../../src/sync/core/paths';
import { DROP_REASONS } from '../../src/sync/core/staleEcho';
import type { Doc } from '../docStore/store';
import type { TxOpIn } from '../docStore/tx';
import type {
  ConflictWrite,
  HealReason,
  IngestUnitFn,
  IngestUnitInput,
  IngestUnitOutput,
  LeafDecision,
  PagesOriginSpec,
  PlannedLeaf,
  ShadowDoc,
  ShadowLeaf,
} from './types';

type AnyObj = Record<string, unknown>;

const TRUNCATION_MIN_BYTES = 1024;
const MSG_CONFLICT = 'Cambio desde GitHub Pages no aplicado';
const MSG_NEEDS_INTENT = 'Cambio desde GitHub Pages no aplicado: falta confirmar la intención';
const MSG_APPROX = ' (sin versión base exacta)';
const MSG_ORDER = 'Cambio de orden desde GitHub Pages no aplicado: revísalo a mano';
const MSG_MISSING = 'Cambio desde GitHub Pages no aplicado: el documental no existe en el Mac';
const MSG_DIFF = 'Cambio desde GitHub Pages no aplicado: no se pudo comparar el documental';
const MSG_UNPARSEABLE = 'Edición externa ignorada (git)';
const AUTHORED_KEYS = ['videoPrompt', 'imagePrompt', 'prompt'];

// ───────────────────────── helpers ─────────────────────────

function hashOf(v: unknown): string {
  if (v === undefined) return ABSENT_HASH;
  try {
    return hashValue(v);
  } catch {
    try {
      return 'json:' + hashText(JSON.stringify(v) ?? '');
    } catch {
      return '?';
    }
  }
}

function same(a: unknown, b: unknown): boolean {
  return hashOf(a) === hashOf(b);
}

function leaf(doc: unknown, path: Path): unknown {
  if (!isPlainObject(doc)) return undefined;
  try {
    return getLeafValue(doc as AnyObj, path);
  } catch {
    return undefined;
  }
}

/** LeafOp.p is the op's path (leaves.ts). */
function opPath(o: LeafOp): Path | null {
  const p = (o as any)?.p;
  return Array.isArray(p) && p.length ? (p as Path) : null;
}

/** LeafOp.k is the op's kind (leaves.ts OpKind). */
function opKind(o: LeafOp): string {
  return String((o as any)?.k ?? 'set');
}

function safeDiff(a: unknown, b: unknown): LeafOp[] | null {
  try {
    return diffLeaves(a as AnyObj, b as AnyObj);
  } catch {
    return null;
  }
}

/** id, rev, createdAt, updatedAt and the `_k`-style private keys are never ingested as leaves. */
function isIgnoredPath(p: Path): boolean {
  const top = p[0];
  return typeof top === 'string' && (SERVER_OWNED_TOP.has(top) || top.startsWith('_'));
}

function lastSegment(p: Path): unknown {
  return p[p.length - 1];
}

function maxIso(a: unknown, b: unknown): string | null {
  const ta = typeof a === 'string' ? Date.parse(a) : NaN;
  const tb = typeof b === 'string' ? Date.parse(b) : NaN;
  if (Number.isNaN(ta) && Number.isNaN(tb)) return null;
  if (Number.isNaN(tb)) return a as string;
  if (Number.isNaN(ta)) return b as string;
  return tb > ta ? (b as string) : (a as string);
}

function authoredClipCount(doc: unknown): number {
  if (!isPlainObject(doc) || !Array.isArray((doc as AnyObj).clips)) return 0;
  let n = 0;
  for (const c of (doc as AnyObj).clips as unknown[]) {
    if (!isPlainObject(c)) continue;
    if (AUTHORED_KEYS.some((k) => typeof (c as AnyObj)[k] === 'string' && ((c as AnyObj)[k] as string).trim())) n++;
  }
  return n;
}

function userContainers(d: AnyObj): Set<string> {
  const k = d._k;
  if (isPlainObject(k) && Array.isArray((k as AnyObj).u)) {
    return new Set(((k as AnyObj).u as unknown[]).filter((x): x is string => typeof x === 'string'));
  }
  return new Set();
}

/** The single TxOpIn for one leaf or membership op, with `prev` = base value (C1). */
function txOpFor(kind: string, path: Path, dv: unknown, bv: unknown): TxOpIn {
  const prevPart: Partial<TxOpIn> = bv === undefined ? { prevAbsent: true } : { prev: bv };
  if (kind === 'insert') return { op: 'set', path, value: dv, prevAbsent: true };
  if (kind === 'remove' || dv === undefined) return { op: 'del', path, ...prevPart };
  const isLine = path.length === 2 && isLineSelector(path[1]);
  return { op: isLine ? 'line' : 'set', path, value: dv, ...prevPart };
}

// ───────────────────────── exported parsers ─────────────────────────

/** The documentaries list of a data blob, or null when it cannot be read. Entries without an id are dropped. */
export function parseDocsText(t: string): any[] | null {
  if (typeof t !== 'string') return null;
  let v: unknown;
  try {
    v = JSON.parse(t.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (isPlainObject(v) && Array.isArray((v as AnyObj).documentaries)) v = (v as AnyObj).documentaries;
  if (!Array.isArray(v)) return null;
  return v.filter((d) => isPlainObject(d) && typeof (d as AnyObj).id === 'string' && (d as AnyObj).id);
}

function collectIds(v: unknown, out: Set<string>): boolean {
  if (Array.isArray(v)) {
    for (const e of v) {
      if (typeof e === 'string') out.add(e);
      else if (isPlainObject(e)) {
        const id = (e as AnyObj).id ?? (e as AnyObj).docId;
        if (typeof id === 'string' && id) out.add(id);
      }
    }
    return true;
  }
  if (isPlainObject(v)) {
    const o = v as AnyObj;
    for (const k of ['ids', 'tombstones', 'deleted']) if (Array.isArray(o[k])) return collectIds(o[k], out);
    if (isPlainObject(o.tombstones)) {
      for (const k of Object.keys(o.tombstones as AnyObj)) out.add(k);
      return true;
    }
    for (const k of Object.keys(o)) if (k !== 'v' && k !== 'version' && k !== 'updatedAt') out.add(k);
    return true;
  }
  return false;
}

/** Union of the ids in the tombstone files (both paths); null when any file cannot be read. */
export function parseTombstoneIds(texts: string[]): Set<string> | null {
  const out = new Set<string>();
  for (const t of texts || []) {
    if (typeof t !== 'string') return null;
    if (!t.trim()) continue;
    let v: unknown;
    try {
      v = JSON.parse(t.replace(/^\uFEFF/, ''));
    } catch {
      return null;
    }
    if (!collectIds(v, out)) return null;
  }
  return out;
}

/**
 * D15: `promptConfig.compiledMasterPrompt` (always a client-derived value), or D[p] a strict prefix of M[p] that is
 * at least 1 KB shorter (a truncated client copy).
 */
export function isTruncationArtifact(path: Path, d: unknown, m: unknown): boolean {
  if (lastSegment(path) === 'compiledMasterPrompt') return true;
  if (typeof d !== 'string' || typeof m !== 'string') return false;
  if (d === m || !m.startsWith(d)) return false;
  return Buffer.byteLength(m, 'utf8') - Buffer.byteLength(d, 'utf8') >= TRUNCATION_MIN_BYTES;
}

// ───────────────────────── ingestUnit ─────────────────────────

export const ingestUnit: IngestUnitFn = (input: IngestUnitInput): IngestUnitOutput => {
  const { unit } = input;
  const origin: PagesOriginSpec = {
    kind: 'github-pages',
    actor: 'server:github-ingest',
    src: `pages:${unit.tab || 'untokened'}`,
    commit: unit.last,
  };
  const out: IngestUnitOutput = {
    status: 'ok',
    origin,
    docs: [],
    leaves: [],
    creates: [],
    mainCopies: [],
    updatedAt: [],
    tombstoneAdds: [],
    tombstoneRemovedIgnored: [],
    conflicts: [],
    heal: [],
    groupedStaleEcho: 0,
  };
  const at = new Date(input.now).toISOString();
  const heal = (r: HealReason) => {
    if (!out.heal.includes(r)) out.heal.push(r);
  };

  // own units never reach here in practice; nothing to do
  if (unit.class === 'own' || unit.class === 'own-by-message') return out;

  // step 12: foreign-git is never applied; index.ts quarantines the blob and schedules a canonical push
  if (unit.class !== 'pages-push') {
    out.status = 'quarantine';
    out.quarantineReason = 'foreign-git';
    heal('foreign-git');
    return out;
  }

  // step 8: unparseable D → permanent failure (quarantine + heal push)
  const D = parseDocsText(input.deviceDataText);
  if (!D) {
    out.status = 'quarantine';
    out.quarantineReason = 'unparseable';
    heal('unparseable');
    out.conflicts.push({
      at,
      docId: '',
      path: '',
      source: 'github-pages',
      reason: 'unparseable',
      message: MSG_UNPARSEABLE,
      commit: unit.last,
      incomingHash: hashText(String(input.deviceDataText ?? '')),
      currentHash: ABSENT_HASH,
      baseHash: null,
    });
    return out;
  }

  // step 11: tombstones only grow; removed ids are never applied (undelete is owner-only)
  const devT = parseTombstoneIds(input.deviceTombTexts);
  const parT = parseTombstoneIds(input.parentTombTexts);
  if (devT) {
    for (const id of devT) if (!parT?.has(id) && !input.isTombstoned(id)) out.tombstoneAdds.push(id);
    if (parT) for (const id of parT) if (!devT.has(id)) out.tombstoneRemovedIgnored.push(id);
    out.tombstoneAdds.sort();
    out.tombstoneRemovedIgnored.sort();
  }
  const addedNow = new Set(out.tombstoneAdds);

  const Plist = input.parentDataText == null ? null : parseDocsText(input.parentDataText);
  const Pmap = new Map<string, AnyObj>();
  for (const p of Plist || []) if (!Pmap.has(p.id)) Pmap.set(p.id, p);

  // 'none' is not approx: only §2.10 runs, and a leaf is a conflict only when both sides changed (§3 step 7)
  const approxUnit = !!unit.approxHead || unit.revP.source === 'approx';

  const seen = new Set<string>();
  for (const raw of D) {
    const d = raw as AnyObj;
    const id = d.id as string;
    if (seen.has(id)) continue;
    seen.add(id);

    // tombstoned id still present in D → ignored, heal push (D11)
    if (input.isTombstoned(id) || addedNow.has(id)) {
      heal('tombstoned-id');
      continue;
    }
    const p = Pmap.get(id);

    // unavailable doc → kept apart as main's copy (G02)
    if (input.unavailable.has(id)) {
      if (!p || !same(d, p)) out.mainCopies.push(d);
      continue;
    }

    const cur = input.readCurrent(id);
    const conflict = (
      path: string,
      reason: LeafDecision,
      message: string,
      dv: unknown,
      mv: unknown,
      bv: unknown,
      hasBase: boolean,
      extra?: Partial<ConflictWrite>
    ) => {
      const title =
        typeof cur?.doc?.title === 'string' ? (cur.doc.title as string) : typeof d.title === 'string' ? (d.title as string) : undefined;
      const c: ConflictWrite = {
        at,
        docId: id,
        path,
        source: 'github-pages',
        reason,
        message,
        commit: unit.last,
        incomingHash: hashOf(dv),
        currentHash: hashOf(mv),
        baseHash: hasBase ? hashOf(bv) : null,
      };
      if (title !== undefined) c.title = title;
      if (extra) Object.assign(c, extra);
      out.conflicts.push(c);
    };

    // not edited by the device (D.updatedAt === P.updatedAt, both set) → no leaf decisions (§3 step 9)
    const sameUpdatedAt = !!p && d.updatedAt != null && d.updatedAt === p.updatedAt;

    if (!cur) {
      if (sameUpdatedAt) continue;
      if (!p && Plist !== null && !unit.approxHead) {
        out.creates.push({ docId: id, doc: d as Doc });
        out.docs.push({ id, edited: true, sameUpdatedAt, leaves: [{ p: '@create', d: 'apply', h: hashOf(d) }] });
      } else {
        // known to the parent and gone from the store without a tombstone, or the parent is unknown
        // (approx head, unreadable parent): never created silently
        conflict('@create', 'conflict', MSG_MISSING, d, undefined, p, false);
        out.docs.push({ id, edited: true, sameUpdatedAt, leaves: [{ p: '@create', d: 'conflict', h: hashOf(d) }] });
      }
      continue;
    }

    const M = cur.doc as AnyObj;
    // D11: an old device copy with fewer authored clips → heal push, also when the device did not edit this doc
    if (authoredClipCount(d) < authoredClipCount(M)) heal('lost-authored-clips');
    if (sameUpdatedAt) continue;

    // leaf diff D vs P; a known id absent from P is diffed against M with approx semantics
    const ops = safeDiff(p ?? M, d);
    if (!ops) {
      conflict('', 'conflict', MSG_DIFF, d, M, undefined, false);
      out.docs.push({ id, edited: true, sameUpdatedAt, leaves: [{ p: '', d: 'conflict', h: hashOf(d) }] });
      continue;
    }
    const items: Array<{ path: Path; kind: string }> = [];
    for (const o of ops) {
      const path = opPath(o);
      if (path && !isIgnoredPath(path)) items.push({ path, kind: opKind(o) });
    }
    if (!items.length) continue;

    // rev(P) 'none': the parent copy is the base, so a leaf the store left as it was in P applies
    const base = unit.revP.source === 'none'
      ? (p ? { doc: p as unknown, rev: -1, exact: true } : null)
      : safeBase(input, id, items.map((i) => i.path));
    const docApprox = approxUnit || !p || !base || !base.exact;
    const view = p ? input.viewOfParent(id) : undefined;

    // §2.10 stale-echo filter (enforced mode drops; log mode only logs upstream)
    const drops = new Set<string>();
    const port = input.staleEcho;
    if (port) {
      try {
        if (port.mode() === 'enforce') {
          const r = port.check({
            docId: id,
            current: M,
            incoming: d,
            currentRev: cur.rev,
            rev: d.rev,
            stamp: d._k,
            remote: d,
            bodyUpdatedAt: d.updatedAt,
          });
          for (const dec of r?.decisions || []) if (DROP_REASONS.has(dec.reason)) drops.add(pathKey(dec.path));
        }
      } catch {
        // a failing evaluator never blocks ingestion: the three-way still guards every leaf
      }
    }
    const stamped = d._k != null;
    const users = userContainers(d);

    const shadowLeaves: ShadowLeaf[] = [];
    let applied = 0;
    for (const { path, kind } of items) {
      const key = pathKey(path);
      const dv = leaf(d, path);
      const pv = p ? leaf(p, path) : undefined;
      const mv = leaf(M, path);
      const bv = base ? leaf(base.doc, path) : undefined;
      const record = (dec: LeafDecision) => shadowLeaves.push({ p: key, d: dec, h: hashOf(dv) });
      const leafExtra = (): Partial<ConflictWrite> => ({ p: path, value: dv, kept: mv, curRev: cur.rev, k: base ? base.rev : null });

      if (p && same(dv, pv)) {
        record('skip-parent');
        continue;
      }
      if (p && view !== undefined && same(dv, leaf(view, path))) {
        // normalizer artifact; a derived blank of an authored videoPrompt needs the owner's intent
        if (lastSegment(path) === 'videoPrompt' && typeof pv === 'string' && pv.trim() && (dv === undefined || dv === '' || dv === null)) {
          record('needs-intent');
          conflict(key, 'needs-intent', MSG_NEEDS_INTENT, dv, mv, bv, !!base, leafExtra());
        } else record('skip-artifact');
        continue;
      }
      if (isTruncationArtifact(path, dv, mv)) {
        record('skip-artifact-truncated');
        continue;
      }
      if (drops.has(key)) {
        record('stale-echo');
        if (!stamped) out.groupedStaleEcho++;
        continue;
      }
      if (same(mv, dv)) {
        record('skip-already-applied');
        continue;
      }
      if (kind === 'order') {
        record('needs-intent');
        conflict(key, 'needs-intent', MSG_ORDER, dv, mv, bv, !!base, leafExtra());
        continue;
      }
      if (base && same(mv, bv) && !docApprox) {
        const src: 'user' | 'pages' = users.has(String(path[0])) ? 'user' : 'pages';
        const leafPlan: PlannedLeaf = {
          docId: id,
          path,
          pathKey: key,
          group: {
            src,
            label: 'GitHub Pages',
            ops: [txOpFor(kind, path, dv, bv)],
          },
          valueAtBase: bv,
          src,
          incomingHash: hashOf(dv),
          incoming: dv,
        };
        out.leaves.push(leafPlan);
        record('apply');
        applied++;
        continue;
      }
      record('conflict');
      conflict(key, 'conflict', MSG_CONFLICT + (docApprox ? MSG_APPROX : ''), dv, mv, bv, !!base, leafExtra());
    }

    if (applied > 0) {
      const u = maxIso(M.updatedAt, d.updatedAt);
      if (u) out.updatedAt.push({ docId: id, updatedAt: u });
    }
    if (shadowLeaves.length) {
      const sd: ShadowDoc = { id, edited: true, sameUpdatedAt, leaves: shadowLeaves };
      out.docs.push(sd);
    }
  }
  return out;
};

function safeBase(input: IngestUnitInput, id: string, paths: Path[]): { doc: unknown; rev: number; exact: boolean } | null {
  try {
    return input.readBase(id, paths);
  } catch {
    return null;
  }
}
