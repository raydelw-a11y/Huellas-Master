/**
 * Tests for server/docGitHub/push.ts. No network, no real store: a GithubApi adapter over
 * createFakeGithub (api.ts is written in parallel) and stubbed deps/live ports.
 * Assumption: the fake answers GitHub REST shapes under https://api.github.com/repos/<owner>/<repo>
 * (git/ref, commits/:sha with files[].filename/sha, git/blobs, git/trees, git/commits, PATCH git/refs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalPush, commitMessage } from '../../server/docGitHub/push.ts';
import { createFakeGithub, gitBlobSha } from './fakeGithubMem.ts';
import type {
  GithubApi, GhResult, GhFail, LiveDocsPort, DocGitHubDeps, DocGitHubState, PushCtx, IngestRunResult, Unit,
} from '../../server/docGitHub/types.ts';

const OWNER = 'o', REPO = 'r', BRANCH = 'main';
const BASE = `https://api.github.com/repos/${OWNER}/${REPO}`;
const SEED = { 'README.md': 'hola\n', 'data/documentaries.json': '[]\n', 'docs/data/documentaries.json': '[]\n' };

function fail(status: number, error: string): GhFail {
  return { ok: false, status, transient: status === 0 || status >= 500, error };
}

function makeApi(fake: any) {
  const counts = { getRef: 0, getCommit: 0, postBlob: 0, postTree: 0, postCommit: 0, patch: 0 };
  const hooks: { beforePatch?: (sha: string) => void } = {};
  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    let res: Response;
    try {
      res = await fake.fetch(BASE + path, {
        method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { return { status: 0, json: null }; }
    let json: any = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, json };
  }
  function wrap<T>(r: { status: number; json: any }, map: (j: any) => T): GhResult<T> {
    if (r.status >= 200 && r.status < 300) return { ok: true, status: r.status, data: map(r.json) };
    return fail(r.status, `HTTP ${r.status}`);
  }
  const unused = async (): Promise<any> => fail(0, 'no usado en push');
  const api: GithubApi = {
    checkRef: unused, listCommits: unused, getBlob: unused, getTree: unused,
    async getRefSha() { counts.getRef++; return wrap(await call('GET', `/git/ref/heads/${BRANCH}`), (j) => j?.object?.sha ?? j?.sha); },
    async getCommit(sha) {
      counts.getCommit++;
      return wrap(await call('GET', `/commits/${sha}`), (j) => ({
        sha: j.sha, message: j.commit?.message ?? j.message ?? '',
        parents: (j.parents || []).map((p: any) => p?.sha ?? p),
        tree: j.commit?.tree?.sha ?? j.tree?.sha, committerDate: j.commit?.committer?.date ?? '',
        files: (j.files || []).map((f: any) => ({ path: f.filename ?? f.path, status: f.status ?? 'modified', blob: f.sha ?? null, previousPath: f.previous_filename })),
        filesTruncated: false,
      }));
    },
    async postBlob(bytes) { counts.postBlob++; return wrap(await call('POST', '/git/blobs', { content: bytes.toString('utf8'), encoding: 'utf-8' }), (j) => ({ sha: j.sha })); },
    async postTree(base, entries) {
      counts.postTree++;
      const tree = entries.map((e) => ({ path: e.path, mode: e.mode, type: e.type, sha: e.sha }));
      return wrap(await call('POST', '/git/trees', base ? { base_tree: base, tree } : { tree }), (j) => ({ sha: j.sha }));
    },
    async postCommit(message, tree, parents) { counts.postCommit++; return wrap(await call('POST', '/git/commits', { message, tree, parents }), (j) => ({ sha: j.sha })); },
    async patchRef(sha) {
      counts.patch++; hooks.beforePatch?.(sha);
      return wrap(await call('PATCH', `/git/refs/heads/${BRANCH}`, { sha, force: false }), (j) => ({ sha: j?.object?.sha ?? sha }));
    },
    stats() { return { total: 0, notModified: 0, failures: 0, byRoute: {}, lastStatus: null, lastCallAt: null }; },
  };
  return { api, counts, hooks };
}

function doc(id: string) {
  return {
    id, title: `Doc ${id}`, updatedAt: '2026-12-17T00:00:00.000Z',
    thumbnailDataUrl: 'data:image/png;base64,AAAA', clips: [{ text: 'hola', audioBase64: 'UklGRg==' }],
  };
}
/** Injected J4 stripper (stands in for publicDocs.buildPublicDocsJson) */
const stripJson = (list: any[]) =>
  JSON.stringify(list, (k, v) => (/(?:DataUrl|Base64)$/.test(k) ? undefined : v), 2) + '\n';

function harness(o: { docs?: any[]; mainCopies?: Array<[string, unknown]> } = {}) {
  const fake: any = createFakeGithub({ owner: OWNER, repo: REPO, branch: BRANCH, seed: SEED });
  const { api, counts, hooks } = makeApi(fake);
  const cfg = { token: 't' as string | null, canWrite: true, ready: true, mustPause: false, clock: 10_000_000, seq: 10 };
  const events: string[] = [];
  const own = new Map<string, string>();
  const known = new Set<string>();
  const alerts: Array<{ k: string; m: string }> = [];
  const pushListCalls: Array<{ list: any[]; remote: any[] | null }> = [];
  const appended: any[] = [];
  let docs = o.docs ?? [doc('a')];
  const live: LiveDocsPort = {
    store: null,
    peekAll: () => docs, seq: () => cfg.seq, docsAvailable: () => true, githubPushEnabled: () => true,
    pushListFor: (list, remote) => { pushListCalls.push({ list, remote }); return { list, mustPause: cfg.mustPause, fromMain: [] }; },
    retryMainCopies: () => { events.push('retryMainCopies'); },
    recordMainCopies: () => ({ written: [], failed: [] }),
    recordPushedHead: (c) => { events.push(`record:${c}`); },
    forgetRefusedPush: (c) => { events.push(`forget:${c}`); own.delete(c); },
    noteOwnMainHead() {}, addKnownBlob: (b) => { known.add(b); },
    isOwnPushBlob: (b) => !!b && [...own.values()].includes(b),
    isKnownMainBlob: (b) => !!b && known.has(b),
    noteGithubHead() {}, ownerAlert: (k, m) => { alerts.push({ k, m }); },
  };
  // own blobs become known when recorded (as the real store does)
  const rec = live.recordPushedHead;
  live.recordPushedHead = (c, b, s) => { own.set(c, b); rec(c, b, s); };
  const state: DocGitHubState = {
    etag: null, head: null, headTree: null, backlog: [], backlogSince: null, backoff: new Map(),
    bucket: { capacity: 60, refillPerHour: 600, take: () => true, available: () => 60 },
    ttsListing: null, voiceQueued: new Set(), lastVoiceCheckAt: 0, viewCache: new Map(), firstTickDone: true,
    failures: { consecutive: 0, total: 0, lastError: null, noticeSent: false },
    lastPushLatencyMs: null, lastTickAt: null, lastPushAt: null, lastPush: null,
  };
  const deps = {
    token: () => cfg.token, fetch: fake.fetch, api: { repoApi: BASE, branch: BRANCH }, live,
    mainBlobs: { putOwn: (_b: string, c: string) => { events.push(`putOwn:${c}`); }, putForeign() {}, get: () => null, has: () => false },
    ownPushLog: { has: () => false, append: (e: any) => { appended.push(e); events.push(`log:${e.commit}`); } },
    docTombstones: { has: () => false, add() {} },
    docsCanWrite: () => cfg.canWrite, ready: () => cfg.ready,
    mainCopies: { entries: () => (o.mainCopies ?? [])[Symbol.iterator]() },
    mainCopyToDoc: (_id: string, e: any) => e?.doc ?? null,
    schedulePush() {}, pushPendingAtBoot: () => false, storeDir: '/nonexistent',
    mode: () => 'canonical', pushEnabled: () => true,
    buildPublicDocsJson: stripJson, buildTombstonesTreeEntries: async () => [], onTombstonesPushed() {},
    voice: { dirs: [], maxFile: 0, maxBatch: 0, reupload: new Set<string>(), saveReupload() {}, blobShaCache: new Map() },
    clientView: (d: any) => d, staleEcho: { mode: () => 'off', check: () => ({}) },
    pagesCtx: () => ({}), writeConflict() {}, writeForeignCopy: () => '',
    now: () => cfg.clock, log: () => {},
  } as unknown as DocGitHubDeps;
  let ingestCalls = 0;
  const ing = { limit: Infinity, after: () => {} };
  const ctx: PushCtx = {
    deps, api, state,
    ingest: async (): Promise<IngestRunResult> => {
      ingestCalls++; events.push('ingest'); ing.after();
      return { ok: true, dry: false, units: 1, applied: 0, conflicts: 0, quarantined: 0, blobsFetched: 1,
        backlog: state.backlog.length, anchorMissing: false, heal: false, shadowLines: [] };
    },
    canIngest: () => ingestCalls < ing.limit,
    voiceEntries: async () => null,
  };
  hooks.beforePatch = (sha) => events.push(`patch:${sha}`);
  const networkCalls = () => Object.values(counts).reduce((a, b) => a + b, 0);
  return { fake, api, counts, cfg, events, alerts, pushListCalls, appended, state, ctx, ing, live,
    ingestCalls: () => ingestCalls, networkCalls, setDocs: (d: any[]) => { docs = d; } };
}

test('commitMessage', () => {
  assert.equal(commitMessage(42), 'Huellas canon seq 42');
});

test('push: sube la lista, registra antes del PATCH, D6 y J4 (bytes sin medios pesados)', async () => {
  const h = harness({ mainCopies: [['b', { doc: { id: 'b', title: 'B' } }]] });
  const r = await canonicalPush(h.ctx, {});
  assert.equal(r.synced, true, r.error);
  assert.equal(r.attempts, 1);
  assert.equal(r.commit, h.fake.head());
  // D6: MainCopies mapped to the doc shape
  assert.deepEqual(h.pushListCalls[0].remote, [{ id: 'b', title: 'B' }]);
  // record before PATCH
  const iRec = h.events.indexOf(`record:${r.commit}`);
  const iLog = h.events.indexOf(`log:${r.commit}`);
  const iOwn = h.events.indexOf(`putOwn:${r.commit}`);
  const iPatch = h.events.indexOf(`patch:${r.commit}`);
  assert.ok(iRec >= 0 && iLog >= 0 && iOwn >= 0 && iPatch >= 0, h.events.join(','));
  assert.ok(iRec < iPatch && iLog < iPatch && iOwn < iPatch);
  assert.equal(h.appended[0].by, 'canonical');
  assert.equal(h.appended[0].seq, 10);
  assert.equal(typeof h.appended[0].at, 'number');
  // J4: pushed bytes
  const expected = stripJson([doc('a')]);
  const pushed = h.fake.read('data/documentaries.json');
  assert.equal(pushed, expected);
  assert.ok(!pushed.includes('thumbnailDataUrl') && !pushed.includes('audioBase64'));
  assert.equal(h.fake.read('docs/data/documentaries.json'), expected);
  assert.equal(h.fake.blobOf('data/documentaries.json'), gitBlobSha(expected));
  assert.equal(h.fake.read('README.md'), 'hola\n');
  const info = await h.api.getCommit(h.fake.head());
  assert.ok(info.ok && info.data.message === 'Huellas canon seq 10');
  assert.equal(h.state.lastPush, r);
});

test('push: no-op por sha del árbol', async () => {
  const h = harness();
  const first = await canonicalPush(h.ctx, {});
  assert.equal(first.synced, true, first.error);
  const head = h.fake.head();
  const commits = h.counts.postCommit, patches = h.counts.patch;
  const r = await canonicalPush(h.ctx, {});
  assert.equal(r.synced, true);
  assert.equal(r.noop, true);
  assert.equal(h.counts.postCommit, commits);
  assert.equal(h.counts.patch, patches);
  assert.equal(h.fake.head(), head);
});

test('push: commit ajeno no relacionado → reconstruye sin ingerir', async () => {
  const h = harness();
  let n = 0;
  h.fake.interleave(() => { if (n++ === 0) h.fake.commit({ 'README.md': 'otro\n' }, 'Editar README'); });
  const r = await canonicalPush(h.ctx, {});
  assert.equal(r.synced, true, r.error);
  assert.equal(r.attempts, 2);
  assert.equal(h.ingestCalls(), 0);
  assert.ok(h.events.some((e) => e.startsWith('forget:')));
  assert.equal(h.fake.read('README.md'), 'otro\n');
  assert.equal(h.fake.read('data/documentaries.json'), stripJson([doc('a')]));
});

test('push: 5 intentos y luego falla', async () => {
  const h = harness();
  const head0 = h.fake.head();
  h.fake.failNext(/\/git\/refs\/heads\//, 422, 5);
  const r = await canonicalPush(h.ctx, {});
  assert.equal(r.synced, false);
  assert.equal(r.attempts, 5);
  assert.equal(h.counts.patch, 5);
  assert.ok(r.error && /5 intentos/.test(r.error));
  assert.equal(h.fake.head(), head0);
});

test('push: esperas (sin token, escritura pausada, lista vacía, no listo, mustPause) sin red', async () => {
  const cases: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
    ['no-token', (h) => { h.cfg.token = null; }],
    ['docs-cannot-write', (h) => { h.cfg.canWrite = false; }],
    ['empty-list', (h) => { h.setDocs([]); }],
    ['not-ready', (h) => { h.cfg.ready = false; }],
    ['must-pause', (h) => { h.cfg.mustPause = true; }],
  ];
  for (const [reason, setup] of cases) {
    const h = harness();
    setup(h);
    const r = await canonicalPush(h.ctx, { result: true });
    assert.equal(r.synced, false, reason);
    assert.equal(r.hold, true, reason);
    assert.equal(r.reason, reason);
    assert.equal(h.networkCalls(), 0, reason);
    assert.equal(h.counts.patch, 0, reason);
  }
});

test('push: diferido con backlog; pasados 5 min sube y avisa', async () => {
  const h = harness();
  h.state.backlog = [{} as Unit];
  h.state.backlogSince = h.cfg.clock - 1_000;
  const r = await canonicalPush(h.ctx, {});
  assert.equal(r.deferred, true);
  assert.equal(r.synced, false);
  assert.equal(h.networkCalls(), 0);
  h.cfg.clock += 5 * 60_000;
  const r2 = await canonicalPush(h.ctx, {});
  assert.equal(r2.synced, true, r2.error);
  assert.equal(h.alerts.filter((a) => a.k === 'github-push-over-backlog').length, 1);
});

function foreignOnce(h: ReturnType<typeof harness>) {
  let n = 0;
  h.fake.interleave(() => {
    if (n++ === 0) h.fake.commit({ 'data/documentaries.json': '[{"id":"z"}]\n' }, 'Sync documentaries.json (1 documentales) [tab t1]');
  });
}

test('push de resultado: salta el backlog, ≤1 ingesta a través del 422', async () => {
  const h = harness();
  h.state.backlog = [{} as Unit];
  h.state.backlogSince = h.cfg.clock;
  h.ing.limit = 1;
  foreignOnce(h);
  const r = await canonicalPush(h.ctx, { result: true });
  assert.equal(r.synced, true, r.error);
  assert.equal(r.attempts, 2);
  assert.equal(h.ingestCalls(), 1);
  assert.equal(h.fake.read('data/documentaries.json'), stripJson([doc('a')]));
});

test('push de resultado con la ingesta ya usada: reconstruye sin ingerir', async () => {
  const h = harness();
  h.ing.limit = 0;
  foreignOnce(h);
  const r = await canonicalPush(h.ctx, { result: true });
  assert.equal(r.synced, true, r.error);
  assert.equal(h.ingestCalls(), 0);
});

test('push normal: commit ajeno ingerido deja backlog → diferido', async () => {
  const h = harness();
  h.ing.after = () => { h.state.backlog = [{} as Unit]; h.state.backlogSince = h.cfg.clock; };
  foreignOnce(h);
  const r = await canonicalPush(h.ctx, {});
  assert.equal(r.deferred, true);
  assert.equal(r.synced, false);
  assert.equal(h.ingestCalls(), 1);
});

// ── P4 review fixes (tests drafted by Neon, checked by Claude) ──
test('push: 422 con commits ajenos mueve state.head antes de ingerir y reconstruye los borrados', async () => {
  const h = harness();
  let tombBuilds = 0;
  (h.ctx.deps as any).buildTombstonesTreeEntries = async () => { tombBuilds++; return []; };

  let foreignHead = '';
  let n = 0;
  h.fake.interleave(() => {
    if (n++ === 0) {
      h.fake.commit({ 'data/documentaries.json': '[{"id":"z"}]\n' }, 'Sync documentaries.json (1 documentales) [tab t1]');
      foreignHead = h.fake.head();
    }
  });

  let headDuringIngest: string | null = null;
  let headTreeDuringIngest: string | null = 'sentinel';
  h.ing.after = () => {
    headDuringIngest = h.state.head;
    headTreeDuringIngest = h.state.headTree;
  };

  const r = await canonicalPush(h.ctx, {});
  assert.equal(r.synced, true, r.error);
  assert.equal(r.attempts, 2);
  assert.equal(h.ingestCalls(), 1);
  assert.ok(foreignHead);
  assert.equal(headDuringIngest, foreignHead);
  assert.equal(headTreeDuringIngest, null);
  assert.equal(tombBuilds, 2);
});

test('push: no-op por sha del árbol llama a onTombstonesPushed si había borrados', async () => {
  const h = harness();
  const tb = await h.api.postBlob(Buffer.from('["x"]\n'));
  assert.ok(tb.ok);
  const tombEntries = [{ path: 'data/doc-tombstones.json', mode: '100644' as const, type: 'blob' as const, sha: tb.data.sha }];
  const pushedTombs: any[] = [];
  (h.ctx.deps as any).buildTombstonesTreeEntries = async () => tombEntries;
  (h.ctx.deps as any).onTombstonesPushed = (entries: any) => { pushedTombs.push(entries); };

  const first = await canonicalPush(h.ctx, {});
  assert.equal(first.synced, true, first.error);
  pushedTombs.length = 0;

  const second = await canonicalPush(h.ctx, {});
  assert.equal(second.synced, true, second.error);
  assert.equal(second.noop, true);
  assert.equal(pushedTombs.length, 1);
  assert.deepEqual(pushedTombs[0], tombEntries);
});
