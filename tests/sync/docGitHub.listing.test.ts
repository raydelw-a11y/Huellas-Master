import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHeadsView, chooseAnchor, planListing, classifyCommit, firstParentOnChain, coalesce, resolveParentRev,
  noteFailure, isDue, clearBackoff,
} from '../../server/docGitHub/listing.ts';
import type {
  BackoffEntry, ClassifiedCommit, CommitFile, CommitInfo, GithubApi, HeadRec, HeadsView, ListingCtx, StoreP4, UnitBlobs,
} from '../../server/docGitHub/types.ts';

const D = 'data/documentaries.json';
const DD = 'docs/data/documentaries.json';
const T1 = 'data/doc-tombstones.json';
const T2 = 'docs/data/doc-tombstones.json';
const pm = (n: number, tab?: string) =>
  tab ? `Sync documentaries.json (${n} documentales) [tab ${tab}]` : `Sync documentaries.json (${n} documentales)`;
const data = (b: string) => ({ [D]: b, [DD]: b });

// ── In-memory git model behind a stubbed GithubApi (no network, no fakeGithub URL coupling).
interface MC { sha: string; parents: string[]; message: string; date: string; files: CommitFile[] }
function makeRepo() {
  const commits = new Map<string, MC>();
  const calls = { list: 0, get: 0 };
  let n = 0;
  function commit(changes: Record<string, string | null>, message: string, parents: string[] = []): string {
    n++;
    const sha = 'c' + String(n).padStart(5, '0');
    const files: CommitFile[] = Object.entries(changes).map(([path, blob]) =>
      ({ path, status: blob === null ? 'removed' : 'modified', blob }));
    commits.set(sha, { sha, parents, message, date: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(), files });
    return sha;
  }
  function log(sha: string): MC[] {
    const seen = new Set<string>();
    const stack = [sha];
    const out: MC[] = [];
    while (stack.length) {
      const s = stack.pop() as string;
      if (seen.has(s)) continue;
      seen.add(s);
      const c = commits.get(s);
      if (!c) continue;
      out.push(c);
      stack.push(...c.parents);
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }
  const nope = async (): Promise<never> => { throw new Error('no usado en estas pruebas'); };
  const api: GithubApi = {
    checkRef: nope, getRefSha: nope, getBlob: nope, postBlob: nope, getTree: nope, postTree: nope, postCommit: nope, patchRef: nope,
    async listCommits(path, sha, page, perPage = 30) {
      calls.list++;
      if (!commits.has(sha)) return { ok: false, status: 404, transient: false, error: 'not found' };
      const all = log(sha).filter((c) => c.files.some((f) => f.path === path));
      const slice = all.slice((page - 1) * perPage, page * perPage);
      return { ok: true, status: 200, data: slice.map((c) => ({ sha: c.sha, parents: c.parents, message: c.message, committerDate: c.date })) };
    },
    async getCommit(sha) {
      calls.get++;
      const c = commits.get(sha);
      if (!c) return { ok: false, status: 404, transient: false, error: 'not found' };
      return { ok: true, status: 200, data: { sha, message: c.message, parents: c.parents, tree: 't' + sha, committerDate: c.date, files: c.files, filesTruncated: false } };
    },
    stats: () => ({ total: 0, notModified: 0, failures: 0, byRoute: {}, lastStatus: null, lastCallAt: null }),
  };
  return { commit, api, calls };
}

const recMap = (recs: HeadRec[]) => new Map(recs.map((r) => [r.commit, r] as const));
function heads(o: { own?: HeadRec[]; pulled?: HeadRec[]; ingested?: HeadRec[]; ownBlobs?: string[]; known?: string[];
  cursor?: string | null; sw?: HeadsView['canonicalSwitch'] } = {}): HeadsView {
  const pulled = o.pulled ?? [];
  return {
    ownByCommit: recMap(o.own ?? []), ownBlobs: new Set(o.ownBlobs ?? []), pulledByCommit: recMap(pulled),
    pulledByBlob: new Map(pulled.filter((r) => r.blob).map((r) => [r.blob as string, r] as const)),
    ingestedByCommit: recMap(o.ingested ?? []), knownBlobs: new Set(o.known ?? []),
    canonicalSwitch: o.sw ?? null, cursor: o.cursor ?? null,
  };
}
function ctxOf(api: GithubApi, h: HeadsView, head: string, over: Partial<ListingCtx['limits']> = {}): ListingCtx {
  return {
    api, heads: h, head, now: Date.UTC(2026, 5, 1), log: () => {},
    limits: { maxBlobs: 10, maxPagesPerPath: 5, maxHops: 3, dry: false, budget: { maxLines: 1000, maxBlobBytes: 1_000_000 } as any, ...over },
  };
}
function info(o: Partial<CommitInfo>): CommitInfo {
  return { sha: 'x1', message: '', parents: ['p0'], tree: 't', committerDate: '2026-01-01T00:00:00Z', files: [], filesTruncated: false, ...o };
}
const f = (path: string, blob: string | null = 'b'): CommitFile => ({ path, status: 'modified', blob });

test('listing.classifyCommit: pages, own by sha/blob/message, foreign', () => {
  const h0 = heads();
  assert.deepEqual(classifyCommit(info({ message: pm(3, 't7f3a9'), files: [f(D, 'b1'), f(DD, 'b1')] }), h0),
    { class: 'pages-push', tab: 't7f3a9', docCount: 3 });
  assert.equal(classifyCommit(info({ message: pm(3), files: [f(T1)] }), h0).tab, null);
  assert.equal(classifyCommit(info({ message: pm(3), files: [f(T1)] }), h0).class, 'pages-push');
  assert.equal(classifyCommit(info({ message: 'x' }), heads({ own: [{ commit: 'x1', blob: 'b', seq: 1 }] })).class, 'own');
  const hb = heads({ ownBlobs: ['b9'] });
  assert.equal(classifyCommit(info({ message: pm(3), files: [f(D, 'b9'), f(DD, 'b9')] }), hb).class, 'own');
  // the blob rule never applies to a tombstone-only commit
  assert.equal(classifyCommit(info({ message: pm(3), files: [f(T1, 'b9')] }), hb).class, 'pages-push');
  const om = classifyCommit(info({ message: 'Huellas canon seq 12', files: [f(D, 'zz')] }), h0);
  assert.equal(om.class, 'own-by-message');
  assert.equal(om.anomaly, 'own-by-message');
  assert.equal(classifyCommit(info({ message: pm(3), files: [f(D), f('src/x.ts')] }), h0).class, 'foreign-git');
  assert.equal(classifyCommit(info({ message: 'Fix typo', files: [f(D)] }), h0).class, 'foreign-git');
  assert.equal(classifyCommit(info({ message: pm(3), files: [f(D)], filesTruncated: true }), h0).class, 'foreign-git');
  assert.equal(classifyCommit(info({ message: pm(3), files: [f(D)], parents: ['a', 'b'] }), h0).class, 'foreign-git');
});

function cc(sha: string, parent: string, cls: ClassifiedCommit['class'], tab: string | null, fp = true): ClassifiedCommit {
  const blobs: UnitBlobs = { [D]: 'b-' + sha, [T1]: null, [T2]: null } as UnitBlobs;
  return { info: info({ sha, parents: [parent], committerDate: `2026-01-01T00:00:0${sha.length}Z` }), class: cls, tab, docCount: 1, firstParentOk: fp, blobs };
}

test('listing.coalesce: tab runs, untokened alone, merge/first-parent break', () => {
  const list = [
    cc('a1', 'c0', 'pages-push', 't1'), cc('a2', 'a1', 'pages-push', 't1'), cc('a3', 'a2', 'pages-push', 't1'),
    cc('b1', 'a3', 'pages-push', 't2'), cc('u1', 'b1', 'pages-push', null), cc('u2', 'u1', 'pages-push', null),
    cc('m1', 'u2', 'foreign-git', null, false), cc('a4', 'm1', 'pages-push', 't1'),
    cc('a5', 'a4', 'pages-push', 't1', false),
  ];
  const units = coalesce(list);
  assert.deepEqual(units.map((u) => u.commits), [['a1', 'a2', 'a3'], ['b1'], ['u1'], ['u2'], ['m1'], ['a4'], ['a5']]);
  assert.equal(units[0].coalesced, 3);
  assert.equal(units[0].parent, 'c0');
  assert.equal(units[0].blobs[D], 'b-a3');
  assert.equal(units[0].parentBlobs[D], null);
  assert.equal(units[1].parentBlobs[D], 'b-a3');
  assert.equal(units[1].parentCommitterDate, list[2].info.committerDate);
  assert.equal(units[6].class, 'foreign-git');
});

test('listing.resolveParentRev: own > ingested > pulled > switch > approx > none', () => {
  const h = heads({
    own: [{ commit: 'o', blob: 'bo', seq: 1 }], ingested: [{ commit: 'i', blob: 'bi', seq: 2 }],
    pulled: [{ commit: 'p', blob: 'bp', seq: 3 }], sw: { anchor: 's', anchorSeq: 4, head: 'h', at: 0 },
  });
  assert.deepEqual(resolveParentRev('o', null, null, h), { source: 'own', rev: 1, approxAt: null });
  assert.deepEqual(resolveParentRev('i', null, null, h), { source: 'ingested', rev: 2, approxAt: null });
  assert.deepEqual(resolveParentRev('p', null, null, h), { source: 'pulled', rev: 3, approxAt: null });
  assert.deepEqual(resolveParentRev('q', 'bp', null, h), { source: 'pulled', rev: 3, approxAt: null });
  assert.deepEqual(resolveParentRev('s', null, null, h), { source: 'switch', rev: 4, approxAt: null });
  assert.deepEqual(resolveParentRev('z', null, '2026-01-01T00:00:00Z', h), { source: 'approx', rev: null, approxAt: Date.UTC(2026, 0, 1) });
  assert.deepEqual(resolveParentRev(null, null, null, h), { source: 'none', rev: null, approxAt: null });
});

test('listing.backoff: doubling from 30 s, cap 15 min, permanent clears', () => {
  const m = new Map<string, BackoffEntry>();
  const e1 = noteFailure(m, 's', 'transient', 'x', 1000) as BackoffEntry;
  assert.deepEqual(e1, { n: 1, nextAt: 31_000, firstAt: 1000, lastError: 'x' });
  const e2 = noteFailure(m, 's', 'transient', 'y', 2000) as BackoffEntry;
  assert.equal(e2.nextAt, 62_000);
  assert.equal(e2.firstAt, 1000);
  let e = e2;
  for (let i = 0; i < 10; i++) e = noteFailure(m, 's', 'transient', 'z', 5000) as BackoffEntry;
  assert.equal(e.nextAt - 5000, 15 * 60_000);
  assert.equal(isDue(m, 's', e.nextAt - 1), false);
  assert.equal(isDue(m, 's', e.nextAt), true);
  assert.equal(isDue(m, 'other', 0), true);
  assert.equal(noteFailure(m, 's', 'permanent', 'bad', 0), null);
  assert.equal(m.has('s'), false);
  noteFailure(m, 't', 'transient', 'x', 0);
  clearBackoff(m, 't');
  assert.equal(m.size, 0);
});

test('listing.buildHeadsView and chooseAnchor', () => {
  const meta = {
    ownMainPushes: [{ commit: 'o1', blob: 'b1', seq: 10 }], pulledMainHeads: [{ commit: 'p1', blob: 'b2', seq: 12 }],
    ingestedMainCommits: [{ commit: 'i1', blob: 'b3', seq: 15 }], lastIngestedMainCommit: 'i1', shadowLastCommit: 's1',
    canonicalSwitch: { anchor: 'p1', anchorSeq: 12, head: 'h', at: 5 },
  };
  const store = { getMeta: () => meta, ownPushBlobs: () => new Set(['b1']), knownMainBlobs: () => new Set(['b2', 'b3']) } as unknown as StoreP4;
  const v = buildHeadsView(store, false);
  assert.equal(v.cursor, 'i1');
  assert.equal(buildHeadsView(store, true).cursor, 's1');
  assert.equal(v.pulledByBlob.get('b2')?.commit, 'p1');
  assert.equal(v.ingestedByCommit.get('i1')?.seq, 15);
  assert.ok(v.ownBlobs.has('b1'));
  assert.ok(v.knownBlobs.has('b3'));
  assert.equal(v.canonicalSwitch?.anchorSeq, 12);
  assert.equal(chooseAnchor(v)?.commit, 'p1');
  assert.equal(chooseAnchor(heads()), null);
});

test('listing.planListing: coalesced tab run after own cursor, parent blobs resolved', async () => {
  const r = makeRepo();
  const c0 = r.commit({ ...data('b0'), [T1]: 't0' }, 'Huellas canon seq 5');
  const a1 = r.commit(data('b1'), pm(2, 't1'), [c0]);
  const a2 = r.commit(data('b2'), pm(2, 't1'), [a1]);
  const res = await planListing(ctxOf(r.api, heads({ own: [{ commit: c0, blob: 'b0', seq: 5 }], cursor: c0 }), a2));
  assert.ok(res.ok);
  const p = res.plan;
  assert.equal(p.anchorMissing, false);
  assert.equal(p.units.length, 1);
  const u = p.units[0];
  assert.deepEqual([u.first, u.last, u.coalesced, u.parent, u.tab, u.class], [a1, a2, 2, c0, 't1', 'pages-push']);
  assert.deepEqual(u.revP, { source: 'own', rev: 5, approxAt: null });
  assert.equal(u.parentBlobs[D], 'b0');
  assert.equal(u.parentBlobs[T1], 't0');
  assert.equal(u.parentBlobs[T2], null);
  assert.equal(u.blobs[D], 'b2');
  assert.equal(u.blobs[T1], 't0');
  assert.equal(p.cursorAdvanceTo, null);
});

test('listing.planListing: cursor advances past own commits without fetching them', async () => {
  const r = makeRepo();
  const c0 = r.commit(data('b0'), 'Huellas canon seq 5');
  const o1 = r.commit(data('b1'), 'Huellas canon seq 6', [c0]);
  const o2 = r.commit(data('b2'), 'Huellas canon seq 7', [o1]);
  const h = heads({ own: [{ commit: c0, blob: 'b0', seq: 5 }, { commit: o1, blob: 'b1', seq: 6 }, { commit: o2, blob: 'b2', seq: 7 }], cursor: c0 });
  const res = await planListing(ctxOf(r.api, h, o2));
  assert.ok(res.ok);
  assert.equal(res.plan.units.length, 0);
  assert.deepEqual(res.plan.skipped.map((s) => s.why), ['own', 'own']);
  assert.equal(res.plan.cursorAdvanceTo, o2);
  assert.equal(res.plan.ownBlobsToCache.length, 2);
  assert.equal(r.calls.get, 0);
});

test('listing.planListing: merge commit is foreign-git and breaks coalescing', async () => {
  const r = makeRepo();
  const c0 = r.commit(data('b0'), 'Huellas canon seq 5');
  const a1 = r.commit(data('b1'), pm(2, 't1'), [c0]);
  const side = r.commit({ 'src/a.ts': 's' }, 'side', [c0]);
  const m = r.commit(data('bm'), pm(2, 't1'), [a1, side]);
  const a2 = r.commit(data('b2'), pm(2, 't1'), [m]);
  const res = await planListing(ctxOf(r.api, heads({ own: [{ commit: c0, blob: 'b0', seq: 5 }], cursor: c0 }), a2));
  assert.ok(res.ok);
  assert.deepEqual(res.plan.units.map((u) => [u.first, u.class]), [[a1, 'pages-push'], [m, 'foreign-git'], [a2, 'pages-push']]);
  assert.equal(res.plan.units[2].parent, m);
});

test('listing.planListing: own voice-only commit is hopped and the run still coalesces', async () => {
  const r = makeRepo();
  const c0 = r.commit(data('b0'), 'Huellas canon seq 5');
  const a1 = r.commit(data('b1'), pm(2, 't1'), [c0]);
  const v = r.commit({ 'docs/tts-files/x.mp3': 'v1' }, 'Sync audio de voz (1 archivo(s))', [a1]);
  const a2 = r.commit(data('b2'), pm(2, 't1'), [v]);
  const h = heads({ own: [{ commit: c0, blob: 'b0', seq: 5 }, { commit: v, blob: 'b1', seq: 6 }], cursor: c0 });
  const res = await planListing(ctxOf(r.api, h, a2));
  assert.ok(res.ok);
  assert.equal(res.plan.units.length, 1);
  assert.deepEqual(res.plan.units[0].commits, [a1, a2]);
  assert.equal(res.plan.hops, 1);
});

test('listing.planListing: missing anchor → one approx unit at the head', async () => {
  const r = makeRepo();
  const c0 = r.commit(data('b0'), 'x');
  const a1 = r.commit(data('b1'), pm(2, 't1'), [c0]);
  const res = await planListing(ctxOf(r.api, heads({ cursor: 'gone' }), a1));
  assert.ok(res.ok);
  assert.equal(res.plan.anchorMissing, true);
  assert.ok(res.plan.anomalies.includes('anchor-missing:gone'));
  assert.equal(res.plan.units.length, 1);
  const u = res.plan.units[0];
  assert.equal(u.approxHead, true);
  assert.equal(u.revP.source, 'approx');
  assert.ok(Number.isFinite(u.revP.approxAt));
  assert.equal(u.blobs[D], 'b1');
});

test('listing.planListing: first run starts from the pulled anchor', async () => {
  const r = makeRepo();
  const c0 = r.commit(data('b0'), pm(1));
  const a1 = r.commit(data('b1'), pm(1), [c0]);
  const res = await planListing(ctxOf(r.api, heads({ pulled: [{ commit: c0, blob: 'b0', seq: 7 }] }), a1));
  assert.ok(res.ok);
  assert.equal(res.plan.firstRun, true);
  assert.equal(res.plan.anchor, c0);
  assert.equal(res.plan.units.length, 1);
  assert.deepEqual(res.plan.units[0].revP, { source: 'pulled', rev: 7, approxAt: null });
});

test('listing.planListing: paging capped per path → anchor missing', async () => {
  const r = makeRepo();
  const c0 = r.commit({ ...data('b0'), [T1]: 't0' }, 'Huellas canon seq 5');
  let last = c0;
  for (let i = 0; i < 230; i++) last = r.commit(data('b' + (i + 1)), pm(1), [last]);
  const res = await planListing(ctxOf(r.api, heads({ own: [{ commit: c0, blob: 'b0', seq: 5 }], cursor: c0 }), last, { maxPagesPerPath: 2 }));
  assert.ok(res.ok);
  assert.equal(res.plan.anchorMissing, true);
  assert.equal(res.plan.pagesFetched, 4);
  assert.equal(res.plan.units.length, 1);
  assert.equal(res.plan.units[0].approxHead, true);
});

test('listing.planListing: tombstone-only Pages commit is listed', async () => {
  const r = makeRepo();
  const c0 = r.commit({ ...data('b0'), [T1]: 't0' }, 'Huellas canon seq 5');
  const k1 = r.commit({ [T1]: 't1', [T2]: 't1' }, pm(2), [c0]);
  const res = await planListing(ctxOf(r.api, heads({ own: [{ commit: c0, blob: 'b0', seq: 5 }], cursor: c0 }), k1));
  assert.ok(res.ok);
  const u = res.plan.units[0];
  assert.equal(u.class, 'pages-push');
  assert.equal(u.tab, null);
  assert.deepEqual([u.blobs[D], u.blobs[T1], u.blobs[T2]], ['b0', 't1', 't1']);
  assert.deepEqual([u.parentBlobs[T1], u.parentBlobs[T2]], ['t0', null]);
});

test('listing.firstParentOnChain: parents, hops and hop limit', async () => {
  const r = makeRepo();
  const c0 = r.commit(data('b0'), 'x');
  const x = r.commit({ 'src/a.ts': 's' }, 'unrelated', [c0]);
  const a = r.commit(data('b1'), pm(1), [x]);
  const ia = (await r.api.getCommit(a));
  assert.ok(ia.ok);
  const ctx = ctxOf(r.api, heads(), a);
  assert.equal(await firstParentOnChain(c0, ia.data, ctx), true);
  assert.equal(await firstParentOnChain(c0, ia.data, ctxOf(r.api, heads(), a, { maxHops: 0 })), false);
  assert.equal(await firstParentOnChain(x, ia.data, ctx), true);
  assert.equal(await firstParentOnChain(c0, info({ parents: [c0, x] }), ctx), false);
  const y = r.commit(data('b2'), 'touches data', [c0]);
  const b = r.commit(data('b3'), pm(1), [y]);
  const ib = await r.api.getCommit(b);
  assert.ok(ib.ok);
  assert.equal(await firstParentOnChain(c0, ib.data, ctx), false);
});

// ── P4 review fixes (tests drafted by Neon, checked by Claude) ──
test('listing.classifyCommit: a Pages delete («— borrado en GitHub Pages (K)») is a pages-push with its tab', () => {
  const h = heads();
  const info = {
    sha: 'del1', message: 'Sync documentaries.json (18 documentales) — borrado en GitHub Pages (1) [tab t2f1c1f]',
    parents: ['p0'], committerDate: '2026-12-18T10:00:00Z', filesTruncated: false,
    files: [
      { path: 'data/documentaries.json', status: 'modified', blob: 'bD' },
      { path: 'data/doc-tombstones.json', status: 'modified', blob: 'bT' },
      { path: 'docs/data/doc-tombstones.json', status: 'modified', blob: 'bT' },
    ],
  } as any;
  const c = classifyCommit(info, h);
  assert.equal(c.class, 'pages-push');
  assert.equal(c.tab, 't2f1c1f');
  assert.equal(c.docCount, 18);
});

test('listing.classifyCommit: removed data/documentaries.json with own blob sha is not own', () => {
  const hb = heads({ ownBlobs: ['b9'] });
  const removed: CommitFile = { path: D, status: 'removed', blob: 'b9' };
  const res = classifyCommit(info({ message: pm(3), files: [removed] }), hb);
  assert.notEqual(res.class, 'own');
  assert.equal(res.class, 'pages-push');
});

test('listing.planListing: all listed commits skipped and later head outside listed paths advances cursor to head', async () => {
  const r = makeRepo();
  const c0 = r.commit(data('b0'), 'Huellas canon seq 5');
  const o1 = r.commit(data('b1'), 'Huellas canon seq 6', [c0]);
  const v1 = r.commit({ 'docs/tts-files/x.mp3': 'v1' }, 'Sync audio de voz (1 archivo(s))', [o1]);
  const h = heads({
    own: [{ commit: c0, blob: 'b0', seq: 5 }, { commit: o1, blob: 'b1', seq: 6 }],
    cursor: c0,
  });
  const res = await planListing(ctxOf(r.api, h, v1));
  assert.ok(res.ok);
  assert.equal(res.plan.units.length, 0);
  assert.deepEqual(res.plan.skipped.map((s) => s.why), ['own']);
  assert.equal(res.plan.cursorAdvanceTo, v1);
});
