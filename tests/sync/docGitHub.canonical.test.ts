import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { createDocGitHub } from '../../server/docGitHub/index.ts';
import { MainBlobs, OwnPushLog } from '../../server/docStore/mainBlobs.ts';
import { fixture, sampleDocs } from './liveDocsKit.ts';
import { createFakeGithub } from './fakeGithubMem.ts';

function setup(opts: { mode?: 'canonical' | 'shadow' } = {}) {
  const mode = opts.mode ?? 'canonical';
  const fx = fixture({ docs: sampleDocs(), config: { docStore: 'on', githubPush: true } });
  const docTombstones = fx.tombstones();
  const live = fx.make({ docTombstones });
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'on');

  const initialJson = JSON.stringify(live.peekAll());
  const fake = createFakeGithub({
    owner: 'o',
    repo: 'r',
    branch: 'main',
    seed: { 'data/documentaries.json': initialJson },
  });

  const mainBlobs = new MainBlobs(fx.storeDir);
  const ownPushLog = new OwnPushLog(fx.storeDir);
  const anchorHead = fake.head();
  const anchorBlob = fake.blobOf('data/documentaries.json')!;
  live.recordPushedHead(anchorHead, anchorBlob, live.seq());
  mainBlobs.putOwn(anchorBlob, anchorHead, live.seq(), Buffer.from(initialJson, 'utf8'));

  const scheduledPushes: unknown[] = [];
  const foreignCopies: Array<{ data: unknown; label: string }> = [];

  const gh = createDocGitHub({
    token: () => 'test-token',
    fetch: fake.fetch,
    api: { repoApi: 'https://api.github.com/repos/o/r', branch: 'main' },
    live: {
      get store() { return live.store as any; },
      peekAll: () => live.peekAll(),
      seq: () => live.seq(),
      docsAvailable: () => live.docsAvailable(),
      githubPushEnabled: () => live.githubPushEnabled(),
      pushListFor: (list, remoteList) => live.pushListFor(list, remoteList),
      retryMainCopies: () => live.retryMainCopies(),
      recordMainCopies: (copies, commit, blob) => live.recordMainCopies(copies, commit, blob),
      recordPushedHead: (commit, blob, seqAtBuild) => live.recordPushedHead(commit, blob, seqAtBuild),
      forgetRefusedPush: (commit) => live.forgetRefusedPush(commit),
      noteOwnMainHead: (blob) => live.noteOwnMainHead(blob),
      addKnownBlob: (blob) => live.addKnownBlob(blob),
      isOwnPushBlob: (blob) => live.isOwnPushBlob(blob),
      isKnownMainBlob: (blob) => live.isKnownMainBlob(blob),
      noteGithubHead: (args) => live.noteGithubHead(args as any),
      ownerAlert: (kind, message) => live.ownerAlert(kind, message),
    },
    mainBlobs,
    ownPushLog,
    docTombstones: {
      has: (id) => docTombstones.has(id),
      add: (id) => {
        const doc = live.peekAll().find((d: any) => d?.id === id);
        docTombstones.add({ id, title: doc?.title || '', by: 'github-pages' }, doc);
      },
    },
    docsCanWrite: () => live.docsCanWrite(),
    ready: () => live.docsAvailable() && Boolean(live.store?.isReady()),
    mainCopies: { entries: () => live.mainCopyEntries() },
    mainCopyToDoc: (_id, entry: any) => entry?.record?.doc ?? null,
    schedulePush: (o) => { scheduledPushes.push(o); },
    pushPendingAtBoot: () => false,
    dataPushDueWithin: () => false,
    storeDir: fx.storeDir,
    mode: () => mode,
    pushEnabled: () => live.githubPushEnabled(),
    buildPublicDocsJson: (list) => JSON.stringify(list),
    buildTombstonesTreeEntries: async () => [],
    onTombstonesPushed: () => {},
    voice: {
      dirs: [],
      maxFile: 1024 * 1024,
      maxBatch: 4 * 1024 * 1024,
      reupload: new Set<string>(),
      saveReupload: () => {},
      blobShaCache: new Map<string, string>(),
    },
    clientView: (d) => structuredClone(d),
    staleEcho: {
      mode: () => live.githubEchoMode(),
      check: (a) => live.githubEchoCheck(a),
    },
    pagesCtx: (o) => ({ origin: { kind: o.kind, actor: o.actor, src: o.src, commit: o.commit } as any }),
    writeConflict: (c) => live.recordGithubConflict(c),
    writeForeignCopy: (data, label) => { foreignCopies.push({ data, label }); return `foreign/${label}`; },
    now: () => Date.now(),
    log: (msg) => { fx.logs.push(msg); },
  });

  return { fx, live, fake, gh, docTombstones, scheduledPushes, foreignCopies };
}

test('1. canonical tick ingests a Pages commit that changes doc A topic', async (t) => {
  const { live, fake, gh } = setup({ mode: 'canonical' });
  t.after(() => gh.stop());

  const nextDocs = JSON.parse(fake.read('data/documentaries.json')!);
  const docA = nextDocs.find((d: any) => d.id === 'doc-a');
  docA.topic = 'Atenas';
  docA.updatedAt = '2026-12-18T12:00:00.000Z';

  fake.commit(
    { 'data/documentaries.json': JSON.stringify(nextDocs) },
    `Sync documentaries.json (${nextDocs.length} documentales) [tab tabc123]`,
  );

  const res = await gh.tick('watcher');
  assert.equal(res.ok, true);
  assert.equal(live.peekAll().find((d: any) => d.id === 'doc-a')?.topic, 'Atenas');
});

test('2. canonical push publishes a local change to main with Huellas canon seq message', async (t) => {
  const { live, fake, gh } = setup({ mode: 'canonical' });
  t.after(() => gh.stop());

  const list = live.readClones();
  list.find((d: any) => d.id === 'doc-b').topic = 'Lyon';
  assert.ok(live.write(list));
  live.store!.flushSync();

  const res = await gh.push();
  assert.equal(res.synced, true);

  const remoteDocs = JSON.parse(fake.read('data/documentaries.json')!);
  assert.equal(remoteDocs.find((d: any) => d.id === 'doc-b')?.topic, 'Lyon');

  const headInfo = fake.commitInfo(fake.head());
  assert.ok(headInfo?.message.startsWith('Huellas canon seq'), `unexpected commit message: ${headInfo?.message}`);
});

test('3. conflict on doc A summary keeps local value and records github-conflict entry', async (t) => {
  const { live, fake, gh } = setup({ mode: 'canonical' });
  t.after(() => gh.stop());

  const list = live.readClones();
  list.find((d: any) => d.id === 'doc-a').summary = 'Resumen local';
  assert.ok(live.write(list));
  live.store!.flushSync();

  const nextDocs = JSON.parse(fake.read('data/documentaries.json')!);
  const docA = nextDocs.find((d: any) => d.id === 'doc-a');
  docA.summary = 'Resumen remoto Pages';
  docA.updatedAt = '2026-12-18T12:05:00.000Z';

  fake.commit(
    { 'data/documentaries.json': JSON.stringify(nextDocs) },
    `Sync documentaries.json (${nextDocs.length} documentales) [tab tabc123]`,
    { parent: fake.head() },
  );

  const res = await gh.tick('watcher');
  assert.equal(res.ok, true);
  assert.equal(live.peekAll().find((d: any) => d.id === 'doc-a')?.summary, 'Resumen local');

  const { entries } = live.conflicts({ days: 1, limit: 100 });
  const hit = entries.find((e: any) => e.docId === 'doc-a' && e.reason === 'github-conflict');
  assert.ok(hit, `expected github-conflict entry for doc-a, got: ${JSON.stringify(entries)}`);
  assert.equal(hit.applied, false);
  assert.deepEqual(hit.value, { v: 'Resumen remoto Pages' });
});

test('4. shadow mode does not mutate store and logs d:apply for topic in github-shadow-<day>.jsonl', async (t) => {
  const { fx, live, fake, gh } = setup({ mode: 'shadow' });
  t.after(() => gh.stop());

  const nextDocs = JSON.parse(fake.read('data/documentaries.json')!);
  const docA = nextDocs.find((d: any) => d.id === 'doc-a');
  docA.topic = 'Atenas';
  docA.updatedAt = '2026-12-18T12:00:00.000Z';

  fake.commit(
    { 'data/documentaries.json': JSON.stringify(nextDocs) },
    `Sync documentaries.json (${nextDocs.length} documentales) [tab tabc123]`,
  );

  const res = await gh.tick('watcher');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'shadow');
  assert.equal(live.peekAll().find((d: any) => d.id === 'doc-a')?.topic, 'Roma');

  const filterDir = path.join(fx.storeDir, 'filter-log');
  const files = fs.readdirSync(filterDir).filter((f) => /^github-shadow-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  assert.ok(files.length >= 1, `expected github-shadow-<day>.jsonl in ${filterDir}`);

  const lines = fs
    .readFileSync(path.join(filterDir, files[0]), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const hasTopicApply = lines.some((entry: any) =>
    (entry.docs ?? []).some(
      (d: any) =>
        (d.id === 'doc-a' || d.docId === 'doc-a') &&
        (d.leaves ?? []).some((leaf: any) => {
          // the shadow log keys a leaf by its path key (JSON segments: "topic")
          const p = Array.isArray(leaf.p) ? leaf.p.join('.') : String(leaf.path ?? leaf.p ?? '');
          return leaf.d === 'apply' && /(^|\.)"?topic"?$/.test(p);
        }),
    ),
  );
  assert.equal(hasTopicApply, true, `expected d:'apply' for topic in shadow log: ${JSON.stringify(lines)}`);
});

test('5. Pages commit adding doc A to data/doc-tombstones.json records tombstone locally', async (t) => {
  const { fake, gh, docTombstones } = setup({ mode: 'canonical' });
  t.after(() => gh.stop());

  const tombstonesJson = JSON.stringify(
    {
      tombstones: [{ id: 'doc-a', deletedAt: '2026-12-18T12:10:00.000Z', title: 'Video A' }],
      undeleted: [],
    },
    null,
    2,
  ) + '\n';

  // as Pages does it (cloudSync.ts): the doc leaves the list and both tombstone files gain it, in one commit
  const remaining = JSON.parse(fake.read('data/documentaries.json')!).filter((d: any) => d.id !== 'doc-a');
  fake.commit(
    {
      'data/documentaries.json': JSON.stringify(remaining),
      'data/doc-tombstones.json': tombstonesJson,
      'docs/data/doc-tombstones.json': tombstonesJson,
    },
    `Sync documentaries.json (${remaining.length} documentales) — borrado en GitHub Pages (1) [tab tabc123]`,
  );

  const res = await gh.tick('watcher');
  assert.equal(res.ok, true);
  assert.equal(docTombstones.has('doc-a'), true);
});

// 12/18: an own push skipped before a Pages unit must not pull the cursor back behind that unit once it is processed
for (const mode of ['canonical', 'shadow'] as const) {
  test(`6. ${mode}: own push then a Pages push → the cursor ends on the Pages push, not on the own push`, async (t) => {
    const { live, fake, gh } = setup({ mode });
    t.after(() => gh.stop());
    const dry = mode === 'shadow';
    const cursor = () => {
      const m: any = live.store!.getMeta();
      return dry ? m.shadowLastCommit : m.lastIngestedMainCommit;
    };
    // a first tick with nothing new puts the cursor on the anchor head
    await gh.tick('watcher', dry ? { dry: true } : {});
    // an own push on the data path (canonical push, or a legacy push recorded the way the server records it)
    const list = live.readClones();
    list.find((d: any) => d.id === 'doc-b').topic = 'Lyon';
    assert.ok(live.write(list));
    live.store!.flushSync();
    if (dry) {
      const own = JSON.parse(fake.read('data/documentaries.json')!);
      own.find((d: any) => d.id === 'doc-b').topic = 'Lyon';
      const text = JSON.stringify(own);
      const c = fake.commit({ 'data/documentaries.json': text }, `Sync documentaries.json (${own.length} documentales)`);
      live.recordPushedHead(c, fake.blobOf('data/documentaries.json')!, live.seq());
    } else {
      const r = await gh.push();
      assert.equal(r.synced, true);
    }
    const ownHead = fake.head();
    // then a Pages push on top
    const next = JSON.parse(fake.read('data/documentaries.json')!);
    const a = next.find((d: any) => d.id === 'doc-a');
    a.topic = 'Sevilla';
    a.updatedAt = '2026-12-18T15:00:00.000Z';
    const pages = fake.commit({ 'data/documentaries.json': JSON.stringify(next) }, `Sync documentaries.json (${next.length} documentales) [tab tabc123]`);
    const res = await gh.tick('watcher', dry ? { dry: true } : {});
    assert.equal(res.ok, true);
    assert.notEqual(cursor(), ownHead);
    assert.equal(cursor(), pages);
  });
}
