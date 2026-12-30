import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { register } from 'node:module';
import { createDocGitHub } from '../../server/docGitHub/index.ts';
import { MainBlobs, OwnPushLog } from '../../server/docStore/mainBlobs.ts';
import { fixture, sampleDocs } from './liveDocsKit.ts';
import { createFakeGithub } from './fakeGithubMem.ts';

register('./assetStubHooks.mjs', import.meta.url);
const { mergeDocumentariesLists } = await import('../../src/utils/cloudSync.ts');

function setupR5(opts: { mode?: 'canonical' | 'shadow'; clientView?: (d: any) => any; seedDocs?: any[] } = {}) {
  const mode = opts.mode ?? 'canonical';
  const fx = fixture({ docs: opts.seedDocs ?? sampleDocs(), config: { docStore: 'on', githubPush: true } });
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

  const conflicts: any[] = [];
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
    schedulePush: () => {},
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
    clientView: opts.clientView ?? ((d) => structuredClone(d)),
    staleEcho: {
      mode: () => live.githubEchoMode(),
      check: (a) => live.githubEchoCheck(a),
    },
    pagesCtx: (o) => ({ origin: { kind: o.kind, actor: o.actor, src: o.src, commit: o.commit } as any }),
    writeConflict: (c) => {
      conflicts.push(c);
      live.recordGithubConflict(c);
    },
    writeForeignCopy: (_data, label) => `foreign/${label}`,
    now: () => Date.now(),
    log: (msg) => { fx.logs.push(msg); },
  });

  return { fx, live, fake, gh, mainBlobs, ownPushLog, conflicts };
}

test('P4-06 ingest.R5b.withCanonicalPushBetween: same-lineage 2nd Pages edit applies cleanly after an intervening Mac canonical push to another field', async (t) => {
  const { live, fake, gh } = setupR5({ mode: 'canonical' });
  t.after(() => gh.stop());

  // 1) Pages tab t7f3a9 edits doc-a.topic -> "Atenas"
  const list1 = JSON.parse(fake.read('data/documentaries.json')!);
  const d1 = list1.find((x: any) => x.id === 'doc-a');
  d1.topic = 'Atenas';
  d1.updatedAt = Date.now() + 10_000;
  fake.commit(
    { 'data/documentaries.json': JSON.stringify(list1) },
    'Sync documentaries.json (2 documentales) [tab t7f3a9]'
  );
  const t1 = await gh.tick('watcher');
  assert.equal(t1.ok, true);
  assert.equal(live.peekAll().find((x: any) => x.id === 'doc-a')?.topic, 'Atenas');

  // 2) Mac edits ANOTHER field on doc-a (summary) and executes a canonical push
  const macList = live.readClones();
  macList.find((x: any) => x.id === 'doc-a').summary = 'Resumen actualizado desde Mac';
  assert.ok(live.write(macList));
  live.store!.flushSync();
  const p = await gh.push();
  assert.equal(p.synced, true);

  // 3) Same Pages tab t7f3a9 edits doc-a.topic a 2nd time ("Esparta") on top of the canonical push
  const list2 = JSON.parse(fake.read('data/documentaries.json')!);
  const d2 = list2.find((x: any) => x.id === 'doc-a');
  d2.topic = 'Esparta';
  d2.updatedAt = Date.now() + 20_000;
  fake.commit(
    { 'data/documentaries.json': JSON.stringify(list2) },
    'Sync documentaries.json (2 documentales) [tab t7f3a9]'
  );
  const t2 = await gh.tick('watcher');
  assert.equal(t2.ok, true);

  const finalA = live.peekAll().find((x: any) => x.id === 'doc-a')!;
  assert.equal(finalA.topic, 'Esparta', '2nd Pages edit in same lineage must apply');
  assert.equal(finalA.summary, 'Resumen actualizado desde Mac', 'intervening Mac canonical push field must be preserved');
});

test('P4-06 ingest.R5c.clientRewritesOfUntouchedDocs: real mergeDocumentariesLists rewrites of untouched docs produce zero spurious changes', async (t) => {
  const { live, fake, gh, conflicts } = setupR5({ mode: 'canonical' });
  t.after(() => gh.stop());

  const remoteBefore = JSON.parse(fake.read('data/documentaries.json')!);
  const docB_before = structuredClone(live.peekAll().find((x: any) => x.id === 'doc-b'));
  const revB_before = docB_before.rev;

  // Simulate Pages client editing ONLY doc-a, then building the pushed list via the REAL imported mergeDocumentariesLists
  const localClient = structuredClone(remoteBefore);
  const aLocal = localClient.find((x: any) => x.id === 'doc-a');
  aLocal.topic = 'Cartago';
  aLocal.updatedAt = Date.now() + 15_000;

  const mergedByClient = mergeDocumentariesLists(localClient, remoteBefore);
  fake.commit(
    { 'data/documentaries.json': JSON.stringify(mergedByClient) },
    'Sync documentaries.json (2 documentales) [tab tr5c01]'
  );

  const res = await gh.tick('watcher');
  assert.equal(res.ok, true);
  const afterA = live.peekAll().find((x: any) => x.id === 'doc-a')!;
  const afterB = live.peekAll().find((x: any) => x.id === 'doc-b')!;
  assert.equal(afterA.topic, 'Cartago');
  assert.equal(afterB.rev, revB_before, 'untouched doc-b must not be mutated by client mergeDocumentariesLists rewrite');
  assert.equal(conflicts.filter((c) => c.docId === 'doc-b').length, 0);
});

test('P4-06 ingest.R5c.lockedDocRealEditAppliedHeaderSkipped (D23): real metadata/thumbnail edit applies while clientView operationalHeader rewrite artifact is skipped', async (t) => {
  const docs = sampleDocs();
  const docA = docs.find((x: any) => x.id === 'doc-a')!;
  docA.operationalHeader = 'LEGACY_REEL66_HEADER_LINE';
  docA.thumbnailPrompt = 'Old thumbnail prompt';

  const { live, fake, gh } = setupR5({
    mode: 'canonical',
    seedDocs: docs,
    // clientView models the client normalizer rewriting the legacy header
    clientView: (d) => {
      const copy = structuredClone(d);
      if (copy.id === 'doc-a' && copy.operationalHeader === 'LEGACY_REEL66_HEADER_LINE') {
        copy.operationalHeader = 'NORMALIZED_BY_CLIENT_VIEW_HEADER';
      }
      return copy;
    },
  });
  t.after(() => gh.stop());

  const pushedList = JSON.parse(fake.read('data/documentaries.json')!);
  const dA = pushedList.find((x: any) => x.id === 'doc-a')!;
  // Client rewrites operationalHeader (matching clientView artifact) AND user makes a real thumbnailPrompt edit
  dA.operationalHeader = 'NORMALIZED_BY_CLIENT_VIEW_HEADER';
  dA.thumbnailPrompt = 'New dramatic Reel 66 thumbnail prompt';
  dA.updatedAt = Date.now() + 15_000;

  fake.commit(
    { 'data/documentaries.json': JSON.stringify(pushedList) },
    'Sync documentaries.json (2 documentales) [tab tr5c02]'
  );

  const res = await gh.tick('watcher');
  assert.equal(res.ok, true);
  const afterA = live.peekAll().find((x: any) => x.id === 'doc-a')!;
  assert.equal(afterA.thumbnailPrompt, 'New dramatic Reel 66 thumbnail prompt', 'real thumbnail edit must be applied');
  assert.equal(afterA.operationalHeader, 'LEGACY_REEL66_HEADER_LINE', 'clientView operationalHeader artifact must be skipped');
});

test('P4-06 ingest.R5d.legacyParentSeq & shadow.R5d.noOwnAsForeign: legacy own pushes are never classified as foreign and resolve parent seq cleanly', async (t) => {
  const { fx, live, fake, gh, mainBlobs, ownPushLog } = setupR5({ mode: 'shadow' });
  t.after(() => gh.stop());

  // 1) Simulate a legacy Mac push recorded in ownPushLog + recordPushedHead
  const legacyList = JSON.parse(fake.read('data/documentaries.json')!);
  legacyList.find((x: any) => x.id === 'doc-a').topic = 'Legacy Mac Topic';
  const legacyJson = JSON.stringify(legacyList);
  const legacySha = fake.commit(
    { 'data/documentaries.json': legacyJson },
    'Sync documentaries.json (2 documentales)'
  );
  const legacyBlob = fake.blobOf('data/documentaries.json')!;
  const legacySeq = live.seq();
  live.recordPushedHead(legacySha, legacyBlob, legacySeq);
  mainBlobs.putOwn(legacyBlob, legacySha, legacySeq, Buffer.from(legacyJson, 'utf8'));
  ownPushLog.append({ commit: legacySha, blob: legacyBlob, seq: legacySeq, at: Date.now(), by: 'legacy' });

  // 2) Followed by a real Pages push whose parent is the legacy Mac commit
  const pagesList = JSON.parse(legacyJson);
  const pDoc = pagesList.find((x: any) => x.id === 'doc-a');
  pDoc.topic = 'Pages After Legacy';
  pDoc.updatedAt = Date.now() + 25_000;
  const pagesSha = fake.commit(
    { 'data/documentaries.json': JSON.stringify(pagesList) },
    'Sync documentaries.json (2 documentales) [tab tr5d01]'
  );

  const res = await gh.tick('watcher', { dry: true });
  assert.equal(res.ok, true);

  // Inspect github-shadow-<day>.jsonl: legacy own commit MUST NOT appear as pages-push/foreign-git,
  // and the Pages commit MUST resolve parent via revPSource 'own' (NEVER 'none')!
  const filterDir = path.join(fx.storeDir, 'filter-log');
  const shadowFiles = fs.readdirSync(filterDir).filter((f) => f.startsWith('github-shadow-') && f.endsWith('.jsonl'));
  assert.ok(shadowFiles.length >= 1, 'shadow log file must be written');
  const entries = shadowFiles.flatMap((f) =>
    fs
      .readFileSync(path.join(filterDir, f), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  );
  assert.equal(
    entries.some((e) => e.commit === legacySha && (e.class === 'pages-push' || e.class === 'foreign-git')),
    false,
    'logged legacy own push MUST NEVER be classified as foreign'
  );
  const pagesEntry = entries.find((e) => e.commit === pagesSha);
  assert.ok(pagesEntry, 'Pages commit must be logged in shadow');
  assert.equal(pagesEntry.class, 'pages-push');
  assert.notEqual(pagesEntry.revPSource, 'none', 'legacy parent commit must resolve seq (not none)');
  assert.equal(pagesEntry.revPSource, 'own');
});
