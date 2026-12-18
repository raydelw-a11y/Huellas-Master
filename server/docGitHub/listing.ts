/**
 * server/docGitHub/listing.ts: P4 listing of commits on main (design §3 steps 2-7, D7-D10).
 *
 * Planning only. This module never writes to the store, never downloads blobs and never schedules anything.
 * index.ts takes the plan, fetches the blobs, runs ingest.ts and moves the cursor.
 *
 * Local assumptions (not in types.ts):
 *  - StoreMeta field names follow the design: ownMainPushes, pulledMainHeads, ingestedMainCommits
 *    (arrays of {commit, blob, seq}), lastIngestedMainCommit, shadowLastCommit, canonicalSwitch.
 *    They are read defensively, so a missing field just means an empty ring.
 *  - Blob shas in UnitBlobs are `null` when the file is absent or cannot be known. The cause is logged
 *    in plan.anomalies (`blob-unknown:*`).
 *  - The number of `GET commits/<sha>` calls per plan is capped (MAX_COMMIT_FETCHES). Commits past the cap
 *    stay unlisted and are planned on a later tick, in order. Nothing is skipped.
 */
import type {
  BackoffEntry, BackoffMap, CanonicalSwitch, ClassifiedCommit, CommitClass, CommitInfo, CommitListEntry,
  FailureKind, GhFail, GhListedPath, GhResult, HeadRec, HeadsView, ListingCtx, ListingPlan, ListingResult,
  RevPResolution, StoreP4, Unit, UnitBlobs,
} from './types';

const DATA_PATH: GhListedPath = 'data/documentaries.json';
const DOCS_DATA_PATH = 'docs/data/documentaries.json';
const LISTED: readonly GhListedPath[] = ['data/documentaries.json', 'data/doc-tombstones.json', 'docs/data/doc-tombstones.json'];
const PAGES_FILES: ReadonlySet<string> = new Set([
  'data/documentaries.json', 'docs/data/documentaries.json', 'data/doc-tombstones.json', 'docs/data/doc-tombstones.json',
]);
// cloudSync.ts: «Sync documentaries.json (N documentales)[ — borrado en GitHub Pages (K)][ [tab X]]»
const PAGES_MESSAGE = /^Sync documentaries\.json \((\d+) documentales\)(?: — borrado en GitHub Pages \(\d+\))?(?: \[tab ([a-z0-9]+)\])?$/;
const OWN_MESSAGE_PREFIX = 'Huellas canon seq';
const PER_PAGE = 100;
const PAGE_CAP = 5;
const HOP_CAP = 3;
const MAX_COMMIT_FETCHES = 40;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60_000;

type WalkBlobs = Record<GhListedPath, string | null | undefined>;
type InfoGetter = (sha: string) => Promise<GhResult<CommitInfo>>;

function isListed(p: string | undefined): p is GhListedPath {
  return !!p && (LISTED as readonly string[]).includes(p);
}
function nullBlobs(): UnitBlobs {
  return { 'data/documentaries.json': null, 'data/doc-tombstones.json': null, 'docs/data/doc-tombstones.json': null };
}
function seqOf(r: HeadRec): number {
  return r.seq === null ? Number.NEGATIVE_INFINITY : r.seq;
}

// ───────────────────────── heads view ─────────────────────────

function readRecs(v: unknown): HeadRec[] {
  if (!Array.isArray(v)) return [];
  const out: HeadRec[] = [];
  for (const x of v) {
    if (!x || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    if (typeof o.commit !== 'string' || !o.commit) continue;
    out.push({
      commit: o.commit,
      blob: typeof o.blob === 'string' && o.blob ? o.blob : null,
      seq: typeof o.seq === 'number' && Number.isFinite(o.seq) ? o.seq : null,
    });
  }
  return out;
}

function indexBy(recs: HeadRec[], key: (r: HeadRec) => string | null): Map<string, HeadRec> {
  const m = new Map<string, HeadRec>();
  for (const r of recs) {
    const k = key(r);
    if (!k) continue;
    const prev = m.get(k);
    // Rings may be stored either way round; on a duplicate, keep the record with the higher seq.
    if (!prev || seqOf(r) >= seqOf(prev)) m.set(k, r);
  }
  return m;
}

function readSwitch(v: unknown): CanonicalSwitch | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.head !== 'string') return null;
  return {
    anchor: typeof o.anchor === 'string' && o.anchor ? o.anchor : null,
    anchorSeq: typeof o.anchorSeq === 'number' && Number.isFinite(o.anchorSeq) ? o.anchorSeq : null,
    head: o.head,
    at: typeof o.at === 'number' ? o.at : 0,
  };
}

export function buildHeadsView(store: StoreP4, dry: boolean): HeadsView {
  const meta = (store.getMeta() ?? {}) as unknown as Record<string, unknown>;
  const own = readRecs(meta.ownMainPushes);
  const pulled = readRecs(meta.pulledMainHeads);
  const ingested = readRecs(meta.ingestedMainCommits);
  const cursorRaw = dry ? meta.shadowLastCommit : meta.lastIngestedMainCommit;
  return {
    ownByCommit: indexBy(own, (r) => r.commit),
    ownBlobs: new Set(store.ownPushBlobs()),
    pulledByCommit: indexBy(pulled, (r) => r.commit),
    pulledByBlob: indexBy(pulled, (r) => r.blob),
    ingestedByCommit: indexBy(ingested, (r) => r.commit),
    knownBlobs: new Set(store.knownMainBlobs()),
    canonicalSwitch: readSwitch(meta.canonicalSwitch),
    cursor: typeof cursorRaw === 'string' && cursorRaw ? cursorRaw : null,
  };
}

/** D7: the newest head (highest seq) in pulledMainHeads ∪ ownMainPushes. On a tie, the own record wins. */
export function chooseAnchor(h: HeadsView): HeadRec | null {
  let best: HeadRec | null = null;
  for (const r of [...h.pulledByCommit.values(), ...h.ownByCommit.values()]) {
    if (!best || seqOf(r) >= seqOf(best)) best = r;
  }
  return best;
}

// ───────────────────────── classification ─────────────────────────

export function classifyCommit(
  info: CommitInfo, h: HeadsView,
): { class: CommitClass; tab: string | null; docCount: number | null; anomaly?: 'own-by-message' } {
  // Rule 1: the commit sha is a recorded own push.
  if (h.ownByCommit.has(info.sha)) return { class: 'own', tab: null, docCount: null };
  // Rule 2: data-path commits only. A tombstone-only commit never matches.
  const data = info.files.find((f) => f.path === DATA_PATH) ?? info.files.find((f) => f.path === DOCS_DATA_PATH);
  if (data && data.status !== 'removed' && data.blob && h.ownBlobs.has(data.blob)) return { class: 'own', tab: null, docCount: null };

  const msg = info.message.replace(/\s+$/, '');
  const m = PAGES_MESSAGE.exec(msg);
  const docCount = m ? Number(m[1]) : null;
  if (info.parents.length > 1) return { class: 'foreign-git', tab: null, docCount };
  if (m && !info.filesTruncated && info.files.every((f) =>
    PAGES_FILES.has(f.path) && (!f.previousPath || PAGES_FILES.has(f.previousPath)))) {
    return { class: 'pages-push', tab: m[2] ?? null, docCount };
  }
  // Rule 3: our message, but rules 1-2 failed.
  if (msg.startsWith(OWN_MESSAGE_PREFIX)) return { class: 'own-by-message', tab: null, docCount: null, anomaly: 'own-by-message' };
  return { class: 'foreign-git', tab: null, docCount };
}

// ───────────────────────── first-parent check (D8) ─────────────────────────

async function chainCheck(
  prevSha: string | null, info: CommitInfo, h: HeadsView, maxHops: number,
  get: InfoGetter, counter: { hops: number },
): Promise<boolean | GhFail> {
  if (info.parents.length > 1) return false;
  if (prevSha === null) return true; // nothing to compare against
  let cur: string | undefined = info.parents[0];
  if (!cur) return false;
  const limit = Math.max(0, Math.min(HOP_CAP, Math.floor(maxHops) || 0));
  let paid = 0;
  for (let guard = 0; guard < limit + 8; guard++) {
    if (cur === prevSha) return true;
    // Own voice-only commits are known not to touch the paths; they still need their parent but cost no hop.
    const own = h.ownByCommit.has(cur);
    if (!own && paid >= limit) return false;
    const r = await get(cur);
    if ((r.ok === false)) return r;
    counter.hops++;
    if (!own) paid++;
    const ci = r.data;
    if (ci.parents.length !== 1 || ci.filesTruncated) return false;
    if (ci.files.some((f) => isListed(f.path) || isListed(f.previousPath))) return false;
    cur = ci.parents[0];
  }
  return false;
}

export async function firstParentOnChain(prevSha: string | null, info: CommitInfo, ctx: ListingCtx): Promise<boolean | GhFail> {
  return chainCheck(prevSha, info, ctx.heads, ctx.limits.maxHops, (s) => ctx.api.getCommit(s), { hops: 0 });
}

// ───────────────────────── coalescing ─────────────────────────

/**
 * The list must be adjacent in history: each entry's predecessor on the chain is the previous list entry,
 * or only commits that miss the three paths lie between them. planListing splits it at skipped commits.
 */
export function coalesce(list: ClassifiedCommit[]): Omit<Unit, 'revP'>[] {
  const out: Omit<Unit, 'revP'>[] = [];
  let run: ClassifiedCommit[] = [];
  let start = 0;
  const effClass = (c: ClassifiedCommit): CommitClass =>
    !c.firstParentOk && c.class === 'pages-push' ? 'foreign-git' : c.class;
  const flush = () => {
    if (!run.length) return;
    const first = run[0];
    const last = run[run.length - 1];
    const parent = first.info.parents[0] ?? null;
    const prev = start > 0 ? list[start - 1] : undefined;
    const prevIsParent = !!prev && prev.info.sha === parent;
    const cls = effClass(first);
    out.push({
      first: first.info.sha, last: last.info.sha, commits: run.map((c) => c.info.sha), parent,
      class: cls, tab: cls === 'pages-push' ? first.tab : null, coalesced: run.length,
      blobs: { ...last.blobs },
      parentBlobs: prevIsParent && prev ? { ...prev.blobs } : nullBlobs(),
      parentCommitterDate: prevIsParent && prev ? prev.info.committerDate : null,
    });
    run = [];
  };
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c.class === 'own' || c.class === 'own-by-message') { flush(); start = i + 1; continue; }
    const head = run[0];
    const joins = !!head && effClass(head) === 'pages-push' && head.tab !== null
      && effClass(c) === 'pages-push' && c.firstParentOk && c.tab === head.tab;
    if (!joins) { flush(); start = i; }
    run.push(c);
  }
  flush();
  return out;
}

// ───────────────────────── rev(P) ─────────────────────────

export function resolveParentRev(
  parent: string | null, parentBlob: string | null, parentDate: string | null, h: HeadsView,
): RevPResolution {
  if (parent) {
    const own = h.ownByCommit.get(parent);
    if (own && own.seq !== null) return { source: 'own', rev: own.seq, approxAt: null };
    const ing = h.ingestedByCommit.get(parent);
    if (ing && ing.seq !== null) return { source: 'ingested', rev: ing.seq, approxAt: null };
    const pc = h.pulledByCommit.get(parent);
    if (pc && pc.seq !== null) return { source: 'pulled', rev: pc.seq, approxAt: null };
  }
  if (parentBlob) {
    const pb = h.pulledByBlob.get(parentBlob);
    if (pb && pb.seq !== null) return { source: 'pulled', rev: pb.seq, approxAt: null };
  }
  const sw = h.canonicalSwitch;
  if (parent && sw && sw.anchor === parent && sw.anchorSeq !== null) return { source: 'switch', rev: sw.anchorSeq, approxAt: null };
  const ms = parentDate ? Date.parse(parentDate) : NaN;
  if (Number.isFinite(ms)) return { source: 'approx', rev: null, approxAt: ms };
  return { source: 'none', rev: null, approxAt: null };
}

// ───────────────────────── backoff (D10) ─────────────────────────

export function noteFailure(m: BackoffMap, sha: string, kind: FailureKind, err: string, now: number): BackoffEntry | null {
  if (kind === 'permanent') { m.delete(sha); return null; }
  const prev = m.get(sha);
  const n = prev ? prev.n + 1 : 1;
  const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 20));
  const e: BackoffEntry = { n, nextAt: now + delay, firstAt: prev ? prev.firstAt : now, lastError: err };
  m.set(sha, e);
  return e;
}
export function isDue(m: BackoffMap, sha: string, now: number): boolean {
  const e = m.get(sha);
  return !e || now >= e.nextAt;
}
export function clearBackoff(m: BackoffMap, sha: string): void {
  m.delete(sha);
}

// ───────────────────────── listing plan ─────────────────────────

function orderOldestFirst(list: CommitListEntry[], rank?: ReadonlyMap<string, number>): CommitListEntry[] {
  const bySha = new Map(list.map((e) => [e.sha, e] as const));
  const pending = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const e of list) {
    let n = 0;
    for (const p of e.parents) {
      if (!bySha.has(p)) continue;
      n++;
      const arr = children.get(p) ?? [];
      arr.push(e.sha);
      children.set(p, arr);
    }
    pending.set(e.sha, n);
  }
  const cmp = (a: CommitListEntry, b: CommitListEntry) =>
    (Date.parse(a.committerDate) || 0) - (Date.parse(b.committerDate) || 0)
    // same second: the listing order (a higher position in GitHub's newest-first listing is older)
    || ((rank?.get(b.sha) ?? 0) - (rank?.get(a.sha) ?? 0))
    || (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0);
  const ready = list.filter((e) => pending.get(e.sha) === 0);
  const out: CommitListEntry[] = [];
  while (ready.length) {
    ready.sort(cmp);
    const e = ready.shift() as CommitListEntry;
    out.push(e);
    for (const c of children.get(e.sha) ?? []) {
      const n = (pending.get(c) ?? 1) - 1;
      pending.set(c, n);
      if (n === 0) ready.push(bySha.get(c) as CommitListEntry);
    }
  }
  if (out.length < list.length) { // cannot happen in git; fall back to listing dates
    const seen = new Set(out.map((e) => e.sha));
    out.push(...list.filter((e) => !seen.has(e.sha)).sort(cmp));
  }
  return out;
}

function applyFiles(cur: WalkBlobs, info: CommitInfo, touched: ReadonlySet<GhListedPath>, anomalies: string[]): void {
  for (const p of LISTED) {
    const f = info.files.find((x) => x.path === p);
    if (f) { cur[p] = f.status === 'removed' ? null : f.blob; continue; }
    if (info.files.some((x) => x.previousPath === p)) { cur[p] = null; continue; }
    if (touched.has(p)) { cur[p] = null; anomalies.push(`blob-unknown:${info.sha}:${p}`); }
  }
}

interface PathState { page1: CommitListEntry[]; entries: CommitListEntry[]; boundary: string | null; ended: boolean; truncated: boolean }

export async function planListing(ctx: ListingCtx): Promise<ListingResult> {
  const { api, heads: h, head, limits } = ctx;
  const plan: ListingPlan = {
    head, firstRun: false, anchor: null, anchorMissing: false, units: [], skipped: [], cursorAdvanceTo: null,
    ownBlobsToCache: [], pagesFetched: 0, hops: 0, anomalies: [],
  };
  const counter = { hops: 0 };
  const done = (): ListingResult => { plan.hops = counter.hops; return { ok: true, plan }; };
  const fail = (r: GhFail, sha?: string): ListingResult =>
    ({ ok: false, transient: r.transient, error: r.error, ...(sha ? { sha } : {}) });

  // Stop point: cursor, else the recorded switch anchor, else a fresh anchor (first run, D7).
  let stopAt: string | null;
  if (h.cursor) stopAt = h.cursor;
  else if (h.canonicalSwitch) { stopAt = h.canonicalSwitch.anchor; plan.anchor = stopAt; }
  else { plan.firstRun = true; stopAt = chooseAnchor(h)?.commit ?? null; plan.anchor = stopAt; }
  if (stopAt === head) return done();

  const infoCache = new Map<string, CommitInfo>();
  let fetches = 0;
  const getInfo: InfoGetter = async (sha) => {
    const hit = infoCache.get(sha);
    if (hit) return { ok: true, status: 200, data: hit };
    fetches++;
    const r = await api.getCommit(sha);
    if (r.ok === true) infoCache.set(sha, r.data);
    return r;
  };
  const listPage = (p: GhListedPath, page: number, perPage: number) => { plan.pagesFetched++; return api.listCommits(p, head, page, perPage); };

  // D7: the head as one approx unit (no anchor, or the anchor was not reached).
  const approxHead = async (firsts: Record<GhListedPath, string | null>): Promise<ListingResult> => {
    const rec = h.ownByCommit.get(head) ?? h.ingestedByCommit.get(head) ?? h.pulledByCommit.get(head);
    if (rec) {
      plan.skipped.push({ sha: head, why: h.ownByCommit.has(head) ? 'own' : 'ingested' }); // pulled = already seen
      plan.cursorAdvanceTo = head;
      return done();
    }
    const r = await getInfo(head);
    if ((r.ok === false)) return fail(r, head);
    const cls = classifyCommit(r.data, h);
    if (cls.class === 'own' || cls.class === 'own-by-message') {
      if (cls.anomaly) plan.anomalies.push(`own-by-message:${head}`);
      plan.skipped.push({ sha: head, why: cls.class });
      plan.cursorAdvanceTo = head;
      return done();
    }
    const blobs = nullBlobs();
    for (const p of LISTED) {
      const sha = firsts[p];
      if (!sha) continue;
      const ri = await getInfo(sha);
      if ((ri.ok === false)) { if (ri.transient) return fail(ri, sha); plan.anomalies.push(`blob-unknown:${sha}:${p}`); continue; }
      const f = ri.data.files.find((x) => x.path === p);
      blobs[p] = f && f.status !== 'removed' ? f.blob ?? null : null;
    }
    const touchesTombs = r.data.files.some((f) => isListed(f.path) && f.path !== DATA_PATH);
    if (blobs[DATA_PATH] && h.knownBlobs.has(blobs[DATA_PATH] as string) && !touchesTombs) {
      plan.skipped.push({ sha: head, why: 'ingested' });
      plan.cursorAdvanceTo = head;
      return done();
    }
    const ms = Date.parse(r.data.committerDate);
    plan.units.push({
      first: head, last: head, commits: [head], parent: r.data.parents[0] ?? null,
      class: cls.class, tab: cls.class === 'pages-push' ? cls.tab : null, coalesced: 1,
      blobs, parentBlobs: nullBlobs(), parentCommitterDate: null,
      // The parent is unknown; the head's own committer date bounds the approx base (conflicts only, never applies).
      revP: { source: 'approx', rev: null, approxAt: Number.isFinite(ms) ? ms : ctx.now },
      approxHead: true,
    });
    return done();
  };

  if (stopAt === null) {
    plan.anomalies.push('no-anchor');
    const firsts = nullBlobs();
    for (const p of LISTED) {
      const r = await listPage(p, 1, 1);
      if ((r.ok === false)) return fail(r);
      firsts[p] = r.data[0]?.sha ?? null;
    }
    return approxHead(firsts);
  }

  // ── List the three paths (D9), page 1 first.
  const st = new Map<GhListedPath, PathState>();
  for (const p of LISTED) {
    const r = await listPage(p, 1, PER_PAGE);
    if ((r.ok === false)) return fail(r);
    st.set(p, { page1: r.data, entries: [], boundary: null, ended: false, truncated: false });
  }
  let stopDate: string | null = null;
  let seenStop = false;
  let stopInfo: CommitInfo | null = null;
  let stopMissing = false;
  for (const s of st.values()) {
    const e = s.page1.find((x) => x.sha === stopAt);
    if (e) { stopDate = e.committerDate; seenStop = true; }
  }
  if (!stopDate) {
    const r = await getInfo(stopAt);
    if ((r.ok === false)) { if (r.transient) return fail(r, stopAt); stopMissing = true; }
    else { stopInfo = r.data; stopDate = r.data.committerDate; }
  }
  const stopMs = stopDate ? Date.parse(stopDate) : NaN;
  const pageCap = Math.max(1, Math.floor(limits.maxPagesPerPath) || PAGE_CAP);
  for (const [p, s] of st) {
    let page = 1;
    let batch = s.page1;
    for (;;) {
      let stopped = false;
      for (const e of batch) {
        if (e.sha === stopAt) { seenStop = true; s.boundary = e.sha; stopped = true; break; }
        const ms = Date.parse(e.committerDate);
        if (Number.isFinite(stopMs) && Number.isFinite(ms) && ms < stopMs) { s.boundary = e.sha; stopped = true; break; }
        s.entries.push(e);
      }
      if (stopped) break;
      if (batch.length < PER_PAGE) { s.ended = true; break; }
      if (stopMissing || page >= pageCap) { s.truncated = true; break; }
      page++;
      const r = await listPage(p, page, PER_PAGE);
      if ((r.ok === false)) return fail(r);
      batch = r.data;
    }
  }

  const missing = stopMissing || [...st.values()].some((s) => s.truncated)
    || (!seenStop && stopInfo !== null && stopInfo.files.some((f) => isListed(f.path)));
  if (missing) {
    plan.anchorMissing = true;
    plan.anomalies.push(`anchor-missing:${stopAt}`);
    ctx.log(`[github] ancla ${stopAt.slice(0, 7)} no encontrada; se reinicia en ${head.slice(0, 7)}`);
    const firsts = nullBlobs();
    for (const [p, s] of st) firsts[p] = s.page1[0]?.sha ?? null;
    return approxHead(firsts);
  }

  // ── Merge by sha, then order oldest-first by parent links.
  const pathsBySha = new Map<string, Set<GhListedPath>>();
  const entryBySha = new Map<string, CommitListEntry>();
  for (const [p, s] of st) {
    for (const e of s.entries) {
      entryBySha.set(e.sha, e);
      const set = pathsBySha.get(e.sha) ?? new Set<GhListedPath>();
      set.add(p);
      pathsBySha.set(e.sha, set);
    }
  }
  const listRank = new Map<string, number>();
  for (const s of st.values()) s.entries.forEach((e, i) => listRank.set(e.sha, Math.max(listRank.get(e.sha) ?? -1, i)));
  const ordered = orderOldestFirst([...entryBySha.values()], listRank);

  // ── Walk: skip, classify, check the chain, track the blobs of the three paths.
  const cur: WalkBlobs = { 'data/documentaries.json': undefined, 'data/doc-tombstones.json': undefined, 'docs/data/doc-tombstones.json': undefined };
  const stopRec = h.ownByCommit.get(stopAt) ?? h.ingestedByCommit.get(stopAt) ?? h.pulledByCommit.get(stopAt);
  if (stopInfo) applyFiles(cur, stopInfo, new Set(), plan.anomalies);
  if (stopRec?.blob) cur[DATA_PATH] = stopRec.blob;

  const segments: ClassifiedCommit[][] = [[]];
  const walkBlobs = new Map<string, WalkBlobs>();
  const before = new Map<string, { blobs: WalkBlobs; prevSha: string; prevDate: string | null }>();
  let prevSha = stopAt;
  let prevDate: string | null = stopDate;
  let leading = true;
  const markSkip = (sha: string, date: string, why: 'own' | 'own-by-message' | 'ingested', rec: HeadRec | null) => {
    plan.skipped.push({ sha, why });
    if (leading) plan.cursorAdvanceTo = sha;
    if (why === 'own' && rec && rec.blob && rec.seq !== null) plan.ownBlobsToCache.push({ blob: rec.blob, commit: sha, seq: rec.seq });
    if (segments[segments.length - 1].length) segments.push([]);
    prevSha = sha;
    prevDate = date;
  };

  for (const e of ordered) {
    const touched = pathsBySha.get(e.sha) ?? new Set<GhListedPath>();
    const ownRec = h.ownByCommit.get(e.sha) ?? null;
    const rec = ownRec ?? h.ingestedByCommit.get(e.sha) ?? null;
    if (rec) {
      const needsInfo = [...touched].some((p) => p !== DATA_PATH) || (touched.has(DATA_PATH) && !rec.blob);
      if (needsInfo) {
        if (fetches >= MAX_COMMIT_FETCHES) { plan.anomalies.push('commit-fetch-cap'); break; }
        const r = await getInfo(e.sha);
        if ((r.ok === false)) {
          if (r.transient) return fail(r, e.sha);
          for (const p of touched) cur[p] = null;
          plan.anomalies.push(`blob-unknown:${e.sha}`);
        } else applyFiles(cur, r.data, touched, plan.anomalies);
      } else if (touched.has(DATA_PATH)) cur[DATA_PATH] = rec.blob;
      markSkip(e.sha, e.committerDate, ownRec ? 'own' : 'ingested', rec);
      continue;
    }
    if (fetches >= MAX_COMMIT_FETCHES) { plan.anomalies.push('commit-fetch-cap'); break; }
    const r = await getInfo(e.sha);
    if ((r.ok === false)) return fail(r, e.sha);
    const info = r.data;
    const cls = classifyCommit(info, h);
    const snapshot: WalkBlobs = { ...cur };
    applyFiles(cur, info, touched, plan.anomalies);
    if (cls.class === 'own' || cls.class === 'own-by-message') {
      if (cls.anomaly) plan.anomalies.push(`own-by-message:${info.sha}`);
      markSkip(info.sha, info.committerDate, cls.class, null);
      continue;
    }
    const fp = await chainCheck(prevSha, info, h, limits.maxHops, getInfo, counter);
    if (typeof fp !== 'boolean' && fp.transient) return fail(fp, info.sha);
    const ok = fp === true;
    before.set(info.sha, { blobs: snapshot, prevSha, prevDate });
    walkBlobs.set(info.sha, { ...cur });
    segments[segments.length - 1].push({
      info, class: ok ? cls.class : 'foreign-git', tab: ok && cls.class === 'pages-push' ? cls.tab : null,
      docCount: cls.docCount, firstParentOk: ok, blobs: nullBlobs(),
    });
    leading = false;
    prevSha = info.sha;
    prevDate = info.committerDate;
  }

  // ── Fill blobs still equal to the stop point's (unresolved) from the newest listed commit at or before it.
  const boundaryCache = new Map<GhListedPath, string | null>();
  const resolveBoundary = async (p: GhListedPath): Promise<string | null | GhFail> => {
    if (boundaryCache.has(p)) return boundaryCache.get(p) as string | null;
    let v: string | null = null;
    const b = st.get(p)?.boundary ?? null;
    if (b) {
      const r = await getInfo(b);
      if ((r.ok === false)) { if (r.transient) return r; plan.anomalies.push(`blob-unknown:${b}:${p}`); }
      else { const f = r.data.files.find((x) => x.path === p); v = f && f.status !== 'removed' ? f.blob ?? null : null; }
    }
    boundaryCache.set(p, v);
    return v;
  };
  const fill = async (b: WalkBlobs): Promise<UnitBlobs | GhFail> => {
    const out = nullBlobs();
    for (const p of LISTED) {
      const v = b[p];
      if (v !== undefined) { out[p] = v; continue; }
      const r = await resolveBoundary(p);
      if (r !== null && typeof r === 'object') return r;
      out[p] = r as string;
    }
    return out;
  };

  for (const seg of segments) {
    for (const c of seg) {
      const fb = await fill(walkBlobs.get(c.info.sha) as WalkBlobs);
      if ('ok' in fb) return fail(fb, c.info.sha);
      c.blobs = fb;
    }
    for (const u of coalesce(seg)) {
      const b = before.get(u.first);
      if (!b) continue;
      const pb = await fill(b.blobs);
      if ('ok' in pb) return fail(pb, u.first);
      const parentCommitterDate = (u.parent ? infoCache.get(u.parent)?.committerDate : undefined) ?? b.prevDate;
      let revP = resolveParentRev(u.parent, pb[DATA_PATH], parentCommitterDate, h);
      const firstOk = seg.find((c) => c.info.sha === u.first)?.firstParentOk === true;
      if ((revP.source === 'approx' || revP.source === 'none') && firstOk && b.prevSha !== u.parent) {
        // Only commits that miss the three paths lie between: the listed predecessor carries the same data.
        const alt = resolveParentRev(b.prevSha, pb[DATA_PATH], b.prevDate, h);
        if (alt.source !== 'approx' && alt.source !== 'none') revP = alt;
      }
      plan.units.push({ ...u, parentBlobs: pb, parentCommitterDate, revP });
    }
  }
  // Nothing to ingest and every listed commit skipped: what lies between the last listed commit and the head
  // misses the three paths (an own voice-only commit, say), so the cursor moves to the head (§3 step 2).
  if (!plan.units.length && leading && !plan.anomalies.includes('commit-fetch-cap')) plan.cursorAdvanceTo = head;
  return done();
}
