import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDocGitHubWith, writeShadowLine, sameUpdatedAtViolations } from '../../server/docGitHub/index.ts';
import { gitBlobSha } from './fakeGithubMem.ts';

const DATA_TEXT = JSON.stringify([{ id: 'a', title: 'A', updatedAt: '2026-12-17T10:00:00.000Z' }]);
const PARENT_TEXT = JSON.stringify([{ id: 'a', title: 'a', updatedAt: '2026-12-17T09:00:00.000Z' }]);
const DB = gitBlobSha(DATA_TEXT);
const PB = gitBlobSha(PARENT_TEXT);
const NOB = { 'data/documentaries.json': null, 'data/doc-tombstones.json': null, 'docs/data/doc-tombstones.json': null };

function unit(last = 'c2'): any {
  return {
    first: last, last, commits: [last], parent: 'c1', class: 'pages-push', tab: 't1', coalesced: 1,
    blobs: { ...NOB, 'data/documentaries.json': DB }, parentBlobs: { ...NOB, 'data/documentaries.json': PB },
    parentCommitterDate: null, revP: { source: 'pulled', rev: 5, approxAt: null },
  };
}
function planOf(units: any[]): any {
  return { head: 'c2', firstRun: false, anchor: null, anchorMissing: false, units, skipped: [], cursorAdvanceTo: null,
    ownBlobsToCache: [], pagesFetched: 0, hops: 0, anomalies: [] };
}
function out(): any {
  return {
    status: 'ok', origin: { kind: 'github-pages', actor: 'server:github-ingest', src: 'pages:t1', commit: 'c2' },
    docs: [{ id: 'a', edited: true, sameUpdatedAt: false, leaves: [{ p: 'title', d: 'apply', h: 'x' }] }],
    leaves: [{ docId: 'a', path: ['title'], pathKey: 'title', valueAtBase: 'a', src: 'pages', incomingHash: 'x',
      group: { ops: [{ op: 'set', path: ['title'], value: 'A', prev: 'a' }], src: 'pages' } }],
    creates: [], mainCopies: [], updatedAt: [], tombstoneAdds: ['z'], tombstoneRemovedIgnored: [], conflicts: [],
    heal: [], groupedStaleEcho: 0,
  };
}
const ok200 = (sha: string) => ({ ok: true, status: 200, data: { notModified: false, sha, etag: 'e1' } });
const ok304 = { ok: true, status: 304, data: { notModified: true, etag: 'e1' } };

function harness(o: { mode?: string; token?: string | null; refs?: any[]; pending?: boolean; listFail?: boolean } = {}) {
  const ev: string[] = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dgh-'));
  const ctl: any = { mode: o.mode ?? 'canonical', pushRes: { synced: true, total: 1 }, cursor: null, shadow: null };
  const refs = o.refs ?? [ok200('c2'), ok304];
  let refI = 0;
  const blobs = new Map([[DB, Buffer.from(DATA_TEXT)], [PB, Buffer.from(PARENT_TEXT)]]);
  const api: any = {
    checkRef: async () => { ev.push('checkRef'); return refs[Math.min(refI++, refs.length - 1)]; },
    getBlob: async (sha: string) => {
      ev.push('getBlob');
      const b = blobs.get(sha);
      return b ? { ok: true, status: 200, data: { sha, bytes: b } } : { ok: false, status: 404, transient: false, error: 'nf' };
    },
    getCommit: async (sha: string) => ({ ok: true, status: 200, data: { sha, tree: 'T', parents: [], message: '', committerDate: '', files: [], filesTruncated: false } }),
    stats: () => ({ total: 3, notModified: 1, failures: 0, byRoute: {}, lastStatus: 200, lastCallAt: null }),
  };
  const store: any = {
    seq: 42,
    getMeta: () => ({ lastIngestedMainCommit: ctl.cursor, shadowLastCommit: ctl.shadow }),
    peek: (id: string) => (id === 'a' ? { id: 'a', title: 'a', rev: 7 } : null),
    getDoc: () => null, unavailableDocs: () => [], docAtRev: () => ({ id: 'a', title: 'a' }), revAtTime: () => null,
    historyScan: () => null, ownPushBlobs: () => [], knownMainBlobs: () => [], ingestedSeqOf: () => null,
    commitDocOps: (id: string, ops: any[], ctx: any, opt: any) => {
      ev.push(`commit:${id}:${ops.length}:${opt?.mode}:${ctx?.origin?.commit}`);
      return { ok: true };
    },
    createDoc: () => ev.push('create'),
    saveMeta: () => ev.push('saveMeta'),
    recordIngestedMain: (c: string, _b: string, s: number) => ev.push(`recordIngested:${c}:${s}`),
    setIngestCursor: (c: string) => { ctl.cursor = c; ev.push(`cursor:${c}`); },
    setShadowCursor: (c: string) => { ctl.shadow = c; ev.push(`shadow:${c}`); },
    setCanonicalSwitch: () => ev.push('switch'),
  };
  const live: any = {
    store, peekAll: () => [], seq: () => 42,
    noteGithubHead: () => ev.push('noteGithubHead'), addKnownBlob: () => ev.push('addKnownBlob'),
    noteOwnMainHead: (b: string) => ev.push(`ownHead:${b}`),
    recordMainCopies: () => ({ written: [], failed: [] }),
    ownerAlert: (k: string) => ev.push(`alert:${k}`),
  };
  const deps: any = {
    token: () => (o.token === undefined ? 'tok' : o.token),
    fetch: async () => { throw new Error('sin red en tests'); },
    api: { repoApi: 'https://api.invalid/repos/x/y', branch: 'main' },
    live,
    mainBlobs: { putOwn() {}, putForeign: () => ev.push('putForeign'), get: () => null, has: () => false },
    ownPushLog: { has: () => false, append() {} },
    docTombstones: { has: () => false, add: (id: string) => ev.push(`tomb:${id}`) },
    docsCanWrite: () => true, ready: () => true, mainCopies: { entries: () => [] }, mainCopyToDoc: () => null,
    schedulePush: (op?: any) => ev.push(`schedule:${JSON.stringify(op ?? {})}`),
    pushPendingAtBoot: () => !!o.pending, storeDir: tmp, mode: () => ctl.mode, pushEnabled: () => false,
    buildPublicDocsJson: () => '[]', buildTombstonesTreeEntries: async () => [], onTombstonesPushed() {},
    voice: { dirs: [], maxFile: 1, maxBatch: 1, reupload: new Set(), saveReupload() {}, blobShaCache: new Map() },
    clientView: (d: any) => d, staleEcho: { mode: () => 'log', check: () => ({}) },
    pagesCtx: (origin: any) => ({ origin }),
    writeConflict: () => ev.push('conflict'),
    writeForeignCopy: () => { ev.push('quarantine'); return 'f'; },
    now: () => 1_800_000_000_000, log: () => {},
  };
  const mods: any = {
    createGithubApi: () => api,
    createTokenBucket: () => ({ capacity: 60, refillPerHour: 600, take: () => true, available: () => 57 }),
    gitBlobSha,
    buildHeadsView: () => ({ ownByCommit: new Map(), ownBlobs: new Set(), pulledByCommit: new Map(), pulledByBlob: new Map(),
      ingestedByCommit: new Map(), knownBlobs: new Set(), canonicalSwitch: null, cursor: null }),
    chooseAnchor: () => null,
    planListing: async () => {
      ev.push('plan');
      return o.listFail ? { ok: false, transient: true, error: 'boom' } : { ok: true, plan: planOf([unit()]) };
    },
    noteFailure: (m: Map<string, any>, sha: string, _k: string, err: string, now: number) => {
      const e = { n: (m.get(sha)?.n ?? 0) + 1, nextAt: now - 1, firstAt: now, lastError: err };
      m.set(sha, e);
      return e;
    },
    isDue: (m: Map<string, any>, sha: string, now: number) => !m.has(sha) || m.get(sha).nextAt <= now,
    clearBackoff: (m: Map<string, any>, sha: string) => { m.delete(sha); },
    ingestUnit: (inp: any) => { ev.push(`ingest:${inp.unit.last}:${inp.dry}`); return out(); },
    parseDocsText: (t: string) => { try { const v = JSON.parse(t); return Array.isArray(v) ? v : null; } catch { return null; } },
    planGroup: ((_cur: any, g: any) => ({ status: 'ops', ops: g.ops })) as any,
    canonicalPush: async (ctx: any, opts: any) => { ev.push(`push:${!!opts.result}:${ctx.canIngest()}`); return ctl.pushRes; },
  };
  return { gh: createDocGitHubWith(deps, mods), ev, tmp, ctl, deps };
}

function line(docs: any[]): any {
  return { v: 1, at: '2026-12-17T15:00:00.000Z', commit: 'c', first: 'c', parent: null, class: 'pages-push', tab: null,
    coalesced: 1, revP: 1, revPSource: 'own', docs, tombstones: { added: [], removedIgnored: [] }, blobsFetched: 0, ms: 1 };
}

test('sameUpdatedAtViolations flags apply/conflict only in sameUpdatedAt docs', () => {
  const l = line([
    { id: 'a', edited: false, sameUpdatedAt: true, leaves: [{ p: 'x', d: 'apply', h: '1' }, { p: 'y', d: 'skip-parent', h: '2' }, { p: 'z', d: 'conflict', h: '3' }] },
    { id: 'b', edited: true, sameUpdatedAt: false, leaves: [{ p: 'x', d: 'apply', h: '1' }] },
  ]);
  assert.deepEqual(sameUpdatedAtViolations(l), ['a:x', 'a:z']);
});

test('writeShadowLine appends under storeDir/filter-log and through appendJsonl', () => {
  const { deps, tmp } = harness();
  const l = line([{ id: 'a', edited: false, sameUpdatedAt: true, leaves: [{ p: 'x', d: 'apply', h: '1' }] }]);
  writeShadowLine(deps, l);
  const dir = path.join(tmp, 'filter-log');
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^github-shadow-\d{4}-\d{2}-\d{2}\.jsonl$/);
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8').trim());
  assert.deepEqual(parsed.sameUpdatedAtViolations, ['a:x']);
  const got: any[] = [];
  writeShadowLine({ ...deps, appendJsonl: (rel: string, o: object) => got.push([rel, o]) }, line([]));
  assert.equal(got.length, 1);
  assert.match(got[0][0], /^filter-log\/github-shadow-/);
});

test('legacy mode and missing token hold without calling GitHub', async () => {
  const a = harness({ mode: 'legacy' });
  const r1 = await a.gh.tick('watcher');
  assert.equal(r1.hold, true);
  assert.equal(r1.holdReason, 'mode-legacy');
  const b = harness({ token: null });
  const r2 = await b.gh.tick('watcher');
  assert.equal(r2.holdReason, 'no-token');
  assert.ok(!a.ev.includes('checkRef') && !b.ev.includes('checkRef'));
});

test('shadow tick is dry: logs a line, moves only the shadow cursor, commits nothing', async () => {
  const { gh, ev, tmp, ctl } = harness({ mode: 'shadow' });
  const r = await gh.tick('watcher');
  assert.equal(r.ok, true);
  assert.equal(r.dry, true);
  assert.ok(ev.includes('ingest:c2:true'));
  assert.equal(ctl.shadow, 'c2');
  assert.equal(ctl.cursor, null);
  for (const bad of ['tomb:z', 'noteGithubHead', 'putForeign', 'alert:github-anchor-missing']) assert.ok(!ev.includes(bad), bad);
  assert.ok(!ev.some((e) => e.startsWith('commit:') || e.startsWith('schedule:')));
  const dir = path.join(tmp, 'filter-log');
  const l = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').trim());
  assert.equal(l.commit, 'c2');
  assert.equal(l.dry, true);
  assert.equal(l.revPSource, 'pulled');
  assert.equal(l.docs[0].leaves[0].d, 'apply');
  assert.equal(r.ingest?.shadowLines.length, 1);
});

test('canonical tick applies, records in D18 order, and the pending marker schedules a push once (D16)', async () => {
  const { gh, ev, ctl } = harness({ pending: true });
  const r = await gh.tick('boot');
  assert.equal(r.ok, true);
  assert.equal(r.dry, false);
  assert.equal(r.ingest?.applied, 1);
  assert.ok(ev.includes('commit:a:1:checked:c2'));
  assert.ok(ev.includes('tomb:z'));
  const order = ['noteGithubHead', 'addKnownBlob', 'putForeign', 'recordIngested:c2:42', 'cursor:c2'].map((e) => ev.indexOf(e));
  assert.ok(order.every((i) => i >= 0), JSON.stringify(ev));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
  assert.equal(ctl.cursor, 'c2');
  const r2 = await gh.tick('watcher');
  assert.equal(r2.notModified, true);
  assert.equal(ev.filter((e) => e.startsWith('schedule:')).length, 1);
  assert.equal(ev.filter((e) => e === 'plan').length, 1);
  assert.equal(gh.diagnostics().firstTickDone, true);
});

test('304 with no backlog and no due backoff does not list', async () => {
  const { gh, ev } = harness({ refs: [ok304] });
  const r = await gh.tick('watcher');
  assert.equal(r.notModified, true);
  assert.equal(r.ingest, null);
  assert.ok(!ev.includes('plan'));
});

test('five consecutive listing failures raise one owner alert; diagnostics report them', async () => {
  const { gh, ev } = harness({ listFail: true, refs: [ok200('c2')] });
  for (let i = 0; i < 6; i++) {
    const r = await gh.tick('watcher');
    assert.equal(r.ok, false);
  }
  assert.equal(ev.filter((e) => e === 'alert:github-ingest-failing').length, 1);
  const d = gh.diagnostics();
  assert.equal(d.failures.consecutive, 6);
  assert.equal(d.failures.lastError, 'boom');
  assert.equal(d.backoff[0].sha, 'c2');
  assert.equal(d.bucket.tokens, 57);
  assert.equal(d.calls.total, 3);
  assert.equal(d.mode, 'canonical');
});

test('push holds outside canonical; pushResultNow uses its single ingestion run and reschedules a failure', async () => {
  const { gh, ev, ctl } = harness({ mode: 'shadow' });
  const held = await gh.push();
  assert.equal(held.hold, true);
  ctl.mode = 'canonical';
  ctl.pushRes = { synced: false, total: 0, error: 'x' };
  const r = await gh.pushResultNow();
  assert.equal(r.synced, false);
  assert.ok(ev.includes('push:true:false'), JSON.stringify(ev));
  assert.ok(ev.includes('schedule:{"now":true,"result":true}'));
  assert.equal(typeof gh.diagnostics().lastPushLatencyMs, 'number');
  ctl.pushRes = { synced: true, total: 1 };
  const r2 = await gh.push();
  assert.equal(r2.synced, true);
  assert.ok(ev.includes('push:false:true'));
  assert.ok(gh.diagnostics().lastPushAt);
});

test('stop() makes later ticks fail without touching GitHub', async () => {
  const { gh, ev } = harness();
  gh.stop();
  const r = await gh.tick('watcher');
  assert.equal(r.ok, false);
  assert.ok(!ev.includes('checkRef'));
});

// ── P4 review fixes (tests drafted by Neon, checked by Claude) ──
test('new head sha clears state.headTree instead of keeping the previous head tree', async () => {
  const { deps } = harness({ mode: 'canonical' });
  const refs = [ok200('c2'), ok200('c3')];
  let refI = 0;
  let seenHead: string | null = null;
  let seenTree: string | null = 'unset';
  let seedTree = true;
  const gh = createDocGitHubWith(deps, {
    createGithubApi: () => ({
      checkRef: async () => refs[Math.min(refI++, refs.length - 1)],
      getBlob: async () => ({ ok: false, status: 404, transient: false, error: 'nf' }),
      getCommit: async (sha: string) => ({ ok: true, status: 200, data: { sha, tree: 'T', parents: [], message: '', committerDate: '', files: [], filesTruncated: false } }),
      stats: () => ({ total: 0, notModified: 0, failures: 0, byRoute: {}, lastStatus: null, lastCallAt: null }),
    }) as any,
    createTokenBucket: () => ({ capacity: 60, refillPerHour: 600, take: () => true, available: () => 60 }),
    gitBlobSha,
    buildHeadsView: () => ({ ownByCommit: new Map(), ownBlobs: new Set(), pulledByCommit: new Map(), pulledByBlob: new Map(),
      ingestedByCommit: new Map(), knownBlobs: new Set(), canonicalSwitch: null, cursor: null }),
    chooseAnchor: () => null,
    planListing: async () => ({ ok: true, plan: planOf([]) }),
    noteFailure: () => null,
    isDue: () => true,
    clearBackoff: () => {},
    ingestUnit: () => out(),
    parseDocsText: () => [],
    planGroup: ((_cur: any, g: any) => ({ status: 'ops', ops: g.ops })) as any,
    canonicalPush: async (ctx: any) => {
      if (seedTree) {
        ctx.state.headTree = 'tree-of-c2';
        seedTree = false;
      } else {
        seenHead = ctx.state.head;
        seenTree = ctx.state.headTree;
      }
      return { synced: true, total: 1 };
    },
  });

  await gh.tick('watcher');
  await gh.push();
  await gh.tick('watcher');
  await gh.push();
  assert.equal(seenHead, 'c3');
  assert.equal(seenTree, null);
});

test('shadow tick followed by canonical tick calls checkRef with etag null', async () => {
  const { deps, ctl } = harness({ mode: 'shadow' });
  const etags: Array<string | null> = [];
  const gh = createDocGitHubWith(deps, {
    createGithubApi: () => ({
      checkRef: async (etag: string | null) => { etags.push(etag); return ok200('c2'); },
      getBlob: async () => ({ ok: false, status: 404, transient: false, error: 'nf' }),
      getCommit: async (sha: string) => ({ ok: true, status: 200, data: { sha, tree: 'T', parents: [], message: '', committerDate: '', files: [], filesTruncated: false } }),
      stats: () => ({ total: 0, notModified: 0, failures: 0, byRoute: {}, lastStatus: null, lastCallAt: null }),
    }) as any,
    createTokenBucket: () => ({ capacity: 60, refillPerHour: 600, take: () => true, available: () => 60 }),
    gitBlobSha,
    buildHeadsView: () => ({ ownByCommit: new Map(), ownBlobs: new Set(), pulledByCommit: new Map(), pulledByBlob: new Map(),
      ingestedByCommit: new Map(), knownBlobs: new Set(), canonicalSwitch: null, cursor: null }),
    chooseAnchor: () => null,
    planListing: async () => ({ ok: true, plan: planOf([]) }),
    noteFailure: () => null,
    isDue: () => true,
    clearBackoff: () => {},
    ingestUnit: () => out(),
    parseDocsText: () => [],
    planGroup: ((_cur: any, g: any) => ({ status: 'ops', ops: g.ops })) as any,
    canonicalPush: async () => ({ synced: true, total: 1 }),
  });

  await gh.tick('watcher');
  ctl.mode = 'canonical';
  await gh.tick('watcher');
  assert.deepEqual(etags, [null, null]);
});

test('backlog planned by a dry run is not reused by a canonical run', async () => {
  const { deps, ctl } = harness({ mode: 'shadow' });
  const blobs = new Map([[DB, Buffer.from(DATA_TEXT)], [PB, Buffer.from(PARENT_TEXT)]]);
  let failBlob = true;
  let planCalls = 0;
  const gh = createDocGitHubWith(deps, {
    createGithubApi: () => ({
      checkRef: async () => ok200('c2'),
      getBlob: async (sha: string) => {
        if (failBlob) return { ok: false, status: 503, transient: true, error: 'tmp' };
        const b = blobs.get(sha);
        return b ? { ok: true, status: 200, data: { sha, bytes: b } } : { ok: false, status: 404, transient: false, error: 'nf' };
      },
      getCommit: async (sha: string) => ({ ok: true, status: 200, data: { sha, tree: 'T', parents: [], message: '', committerDate: '', files: [], filesTruncated: false } }),
      stats: () => ({ total: 0, notModified: 0, failures: 0, byRoute: {}, lastStatus: null, lastCallAt: null }),
    }) as any,
    createTokenBucket: () => ({ capacity: 60, refillPerHour: 600, take: () => true, available: () => 60 }),
    gitBlobSha,
    buildHeadsView: () => ({ ownByCommit: new Map(), ownBlobs: new Set(), pulledByCommit: new Map(), pulledByBlob: new Map(),
      ingestedByCommit: new Map(), knownBlobs: new Set(), canonicalSwitch: null, cursor: null }),
    chooseAnchor: () => null,
    planListing: async () => { planCalls++; return { ok: true, plan: planOf([unit('c2')]) }; },
    noteFailure: (m: Map<string, any>, sha: string, _k: string, err: string, now: number) => {
      const e = { n: (m.get(sha)?.n ?? 0) + 1, nextAt: now - 1, firstAt: now, lastError: err };
      m.set(sha, e);
      return e;
    },
    isDue: (m: Map<string, any>, sha: string, now: number) => !m.has(sha) || m.get(sha).nextAt <= now,
    clearBackoff: (m: Map<string, any>, sha: string) => { m.delete(sha); },
    ingestUnit: () => out(),
    parseDocsText: (t: string) => { try { const v = JSON.parse(t); return Array.isArray(v) ? v : null; } catch { return null; } },
    planGroup: ((_cur: any, g: any) => ({ status: 'ops', ops: g.ops })) as any,
    canonicalPush: async () => ({ synced: true, total: 1 }),
  });

  const r1 = await gh.tick('watcher');
  assert.equal(r1.dry, true);
  assert.equal(r1.ingest?.backlog, 1);
  assert.equal(planCalls, 1);

  ctl.mode = 'canonical';
  failBlob = false;
  const r2 = await gh.tick('watcher');
  assert.equal(r2.dry, false);
  assert.equal(r2.ok, true);
  assert.equal(planCalls, 2);
});
