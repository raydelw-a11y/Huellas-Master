import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { setFsFaultInjector, enospcError } from '../../server/docStore/fsx.ts';
import { BASE } from '../../server/docStore/store.ts';
import { originKeyOf } from '../../server/docStore/index.ts';
import type { GuardStep, LiveDocs } from '../../server/docStore/liveDocs.ts';
import { canonicalizeCasing, fixture, requestCtx, sampleDocs, stripTransient, until } from './liveDocsKit.ts';

type F = ReturnType<typeof fixture>;

function onLive(f: F, extra: Parameters<F['make']>[0] = {}): LiveDocs {
  f.setConfig({ docStore: 'on' });
  const live = f.make(extra);
  assert.equal(live.bootSync().outcome, 'on');
  return live;
}

function notSavedLines(f: F): any[] {
  const dir = path.join(f.storeRoot, 'not-saved');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
    .flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

/** doc-c's journal gets an unreadable line before its last one: at the next boot doc-c is unavailable. */
function corruptDocC(f: F) {
  const dir = path.join(f.storeDir, 'journal', 'doc-c');
  const file = path.join(dir, fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()[0]);
  fs.writeFileSync(file, `not json at all\n${fs.readFileSync(file, 'utf8')}`);
}

test('guards share one snapshot per write: clones of every projected doc, never frozen store objects', () => {
  const f = fixture();
  const seen: any[][] = [];
  let live!: LiveDocs;
  const spy = (name: string): GuardStep => ({
    name,
    run: (list) => {
      seen.push(live.guardDiskDocs());
      return list;
    },
  });
  live = onLive(f, { guardSteps: [spy('g1'), spy('g2'), spy('g3')] });
  const list = live.readClones();
  list[0].topic = 'Roma 2';
  assert.ok(live.write(list));
  assert.equal(seen.length, 3);
  assert.equal(seen[0], seen[1]);
  assert.equal(seen[1], seen[2]);
  assert.equal(seen[0].find((d) => d.id === 'doc-a').topic, 'Roma', 'the snapshot is the state before the write');
  assert.equal(Object.isFrozen(seen[0][0]), false);
  seen[0][0].topic = 'cambiado por un guardia';
  assert.notEqual(live.store!.peek(seen[0][0].id)?.topic, 'cambiado por un guardia');
  assert.ok(live.write(live.readClones()));
  assert.notEqual(seen[3], seen[0], 'a new write, a new snapshot');
  assert.notEqual(live.guardDiskDocs(), live.guardDiskDocs(), 'outside a write: fresh clones each time');
});

test('canonicalizers run on incoming values only: stored data is never rewritten (R39, R100)', () => {
  const f = fixture();
  const calls: Array<{ id: string; baseFrozen: boolean }> = [];
  const live = onLive(f, {
    canonicalizeIncoming: (doc, base) => {
      calls.push({ id: doc.id, baseFrozen: Object.isFrozen(base) });
      canonicalizeCasing(doc, base);
    },
  });
  assert.equal(live.store!.peek('doc-b')?.operationalHeader, 'HEADER B use nano banana 3');
  let list = live.readClones();
  list.find((d) => d.id === 'doc-b').topic = 'Paris 2';
  let out = live.write(list)!;
  assert.equal(out.find((d) => d.id === 'doc-b').operationalHeader, 'HEADER B use nano banana 3', 'an unchanged header is left as stored');
  assert.ok(calls.length >= 3 && calls.every((c) => c.baseFrozen), 'base = the frozen stored doc the writer read');
  list = live.readClones();
  const b = list.find((d) => d.id === 'doc-b');
  b.operationalHeader = 'HEADER B2 use nano banana 2.1';
  b.rawClipsText = 'HEADER B2 use nano banana 3\n\nImage 01: x\n';
  out = live.write(list)!;
  const stored = out.find((d) => d.id === 'doc-b');
  assert.equal(stored.operationalHeader, 'HEADER B2 use Nano Banana 3');
  assert.equal(stored.rawClipsText, 'HEADER B2 use Nano Banana 3\n\nImage 01: x\n');
});

test('R0: a stale whole-list writer keeps a concurrent change (BASE survives the guards and canonicalizers)', () => {
  const f = fixture();
  const live = onLive(f);
  const a = live.readClones();
  const b = live.readClones();
  assert.ok(a[0][BASE], 'clones carry BASE');
  b.find((d) => d.id === 'doc-a').topic = 'tema de B';
  assert.ok(live.write(b));
  a.find((d) => d.id === 'doc-a').title = 'título de A';
  assert.ok(live.write(a));
  const doc = live.store!.peek('doc-a')!;
  assert.equal(doc.topic, 'tema de B', 'the stale writer did not set B back');
  assert.equal(doc.title, 'título de A');
});

test('fresh clones with the new revs (D2); a push only when something changed (J31); a new id is created', () => {
  const f = fixture();
  const live = onLive(f);
  const before = live.store!.getDoc('doc-a')!.rev;
  const list = live.readClones();
  list[0].topic = 'Roma 3';
  const out = live.write(list)!;
  const a = out.find((d) => d.id === 'doc-a');
  assert.ok(a.rev > before);
  assert.equal(Object.isFrozen(a), false);
  assert.equal(a[BASE], live.store!.peek('doc-a'), 'the returned clones are the next writer bases');
  assert.equal(f.pushes.n, 1);
  assert.ok(live.write(live.readClones()));
  assert.equal(f.pushes.n, 1, 'nothing changed: no push');
  const again = live.readClones();
  again[0].topic = 'Roma 4';
  assert.ok(live.write(again, { skipCloudPush: true }));
  assert.equal(f.pushes.n, 1);
  const withNew = live.readClones();
  withNew.unshift({ id: 'doc-new', title: 'Nuevo', updatedAt: new Date(f.clock.t).toISOString(), clips: [] });
  const created = live.write(withNew)!;
  assert.ok(created.find((d) => d.id === 'doc-new').rev > 0);
  const st = live.status() as any;
  assert.equal(st.counters.writes, 4);
  assert.equal(st.counters.commits, 3);
  assert.equal(st.counters.changedDocs, 3);
});

test('paused: null, nothing written, not-saved keeps only the changed keys with route and patch keys (J16)', () => {
  const f = fixture();
  const live = onLive(f);
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', patchKeys: ['topic'] } });
  const seqBefore = live.seq();
  const list = live.readClones();
  list[0].topic = 'editado en pausa';
  assert.equal(live.write(list), null);
  assert.equal(live.seq(), seqBefore);
  assert.equal(f.pushes.n, 0);
  assert.equal(live.docsCanWrite(), false);
  assert.equal(live.writesAccepted(), false);
  const lines = notSavedLines(f).filter((l) => l.reason === 'store-paused');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].docId, 'doc-a');
  assert.deepEqual(lines[0].changed, { topic: 'editado en pausa' });
  assert.deepEqual(lines[0].patchKeys, ['topic']);
  assert.equal(lines[0].route, 'PUT /api/documentaries/doc-a');
  assert.equal(lines[0].body, undefined, 'never the whole doc for a doc the store holds');
  assert.ok(live.notSaved().entries().some((e) => e.reason === 'store-paused' && e.docId === 'doc-a'));
  assert.equal(live.readClones().length, 3, 'reads keep working');
  f.ctx.current = undefined;
  f.setConfig({ docStore: 'on', storeWrites: 'on' });
  assert.ok(live.write(list), 'unpaused: the same write commits');
  assert.equal(live.store!.peek('doc-a')?.topic, 'editado en pausa');
});

test('a failed append makes the write null; full disk without ballast (J2); degraded is attempted and clears (J4, J10)', () => {
  const f = fixture();
  const live = onLive(f);
  const list = live.readClones();
  list.find((d) => d.id === 'doc-a').topic = 'A nuevo';
  list.find((d) => d.id === 'doc-b').topic = 'B nuevo';
  setFsFaultInjector((op, p) => {
    if (op === 'append' && p.includes(`${path.sep}journal${path.sep}`)) throw enospcError(p);
  });
  try {
    assert.equal(live.write(list), null);
    assert.equal(live.fullDiskNoBallast(), true, 'no ballast left: the PUT answers 500 «disco lleno»');
    assert.equal((live.status() as any).degraded, true);
    assert.equal(live.writesAccepted(), false, 'J10: jobs with side effects wait');
    assert.equal(live.docsCanWrite(), true, 'degraded never refuses up front');
  } finally {
    setFsFaultInjector(null);
  }
  const failed = notSavedLines(f).filter((l) => l.reason === 'store-write-failed');
  assert.deepEqual(failed.map((l) => l.docId).sort(), ['doc-a', 'doc-b']);
  const out = live.write(list);
  assert.ok(out, 'space is back: the next write is attempted and commits');
  assert.equal((live.status() as any).degraded, false);
  assert.equal(live.fullDiskNoBallast(), false);
  assert.equal(live.writesAccepted(), true);
  assert.equal(live.store!.peek('doc-b')?.topic, 'B nuevo');
});

test('a not-saved append that fails keeps the body in the shared ring (J2); status shows metadata only', () => {
  const f = fixture();
  const failing = () => ({ ok: false, file: null, offset: 0, bytes: 0, bodyOmitted: false, error: 'ENOSPC: no space left on device' });
  const live = onLive(f, { api: { appendNotSaved: failing } });
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  const list = live.readClones();
  list[0].topic = 'se queda en memoria';
  assert.equal(live.write(list), null);
  const entry = live.notSaved().entries().find((e) => e.reason === 'store-paused');
  assert.ok(entry?.body && entry.body.includes('se queda en memoria'), 'the ring keeps the body');
  live.recordNotSaved({ reason: 'store-unreadable', docId: 'doc-x', route: 'PUT /api/documentaries/doc-x', body: { a: 1 } });
  assert.equal(live.notSaved().entries().at(-1)?.body, '{"a":1}');
  const st = live.status() as any;
  assert.ok(st.notSaved.count >= 2);
  assert.ok(st.notSaved.last.every((e: any) => e.body === undefined && typeof e.bodyBytes === 'number'));
  // Legacy rows: an ENOSPC on not-saved within the last minute is the full-disk signal (§3.1).
  const g = fixture();
  const legacy = g.make({ api: { appendNotSaved: failing } });
  legacy.bootSync();
  assert.equal(legacy.fullDiskNoBallast(), false);
  legacy.recordNotSaved({ reason: 'store-unreadable', docId: 'doc-a' });
  assert.equal(legacy.fullDiskNoBallast(), true);
  g.advance(61_000);
  assert.equal(legacy.fullDiskNoBallast(), false);
});

test('J6: the GitHub merges drop an unavailable doc without null; any other caller gets null', () => {
  const f = fixture();
  const first = onLive(f);
  first.store!.flushSync();
  corruptDocC(f);
  f.advance(60_000);
  let snapshotHasC = false;
  let live!: LiveDocs;
  live = f.make({
    guardSteps: [
      {
        name: 'probe',
        run: (list) => {
          snapshotHasC = live.guardDiskDocs().some((d) => d.id === 'doc-c');
          return list.map(stripTransient);
        },
      },
    ],
  });
  assert.equal(live.bootSync().outcome, 'on');
  assert.ok(live.store!.isUnavailable('doc-c'));
  assert.ok(live.alerts().some((a) => a.kind === 'unavailable' && a.message.includes('doc-c')));
  const merged = live.readClones();
  assert.equal(merged.some((d) => d.id === 'doc-c'), false);
  merged.push({ ...sampleDocs()[2], topic: 'Lima desde main' });
  merged.find((d) => d.id === 'doc-a').topic = 'editado en Pages';
  const out = live.write(merged, { skipCloudPush: true, ctx: live.githubPullCtx('c1') });
  assert.ok(out, 'the pull is not stopped by the unavailable doc');
  assert.equal(snapshotHasC, true, 'the guards still see the unavailable doc (its last good bytes)');
  assert.equal(live.store!.peek('doc-a')?.topic, 'editado en Pages');
  assert.equal(notSavedLines(f).filter((l) => l.reason === 'unavailable').length, 0, 'nothing logged on each pull');
  assert.equal(f.logs.filter((m) => m.includes('doc-c no está disponible')).length, 1);
  assert.ok(live.write(merged, { skipCloudPush: true, ctx: live.githubPullCtx('c2') }));
  assert.equal(f.logs.filter((m) => m.includes('doc-c no está disponible')).length, 1, 'once per episode');
  // A PUT of the unavailable doc: not saved, null (the route answers 200 _notSaved).
  const put = live.readClones();
  put.push({ ...sampleDocs()[2], topic: 'PUT a un documental no disponible' });
  assert.equal(live.write(put), null);
  assert.equal(notSavedLines(f).filter((l) => l.reason === 'unavailable').length, 1);
});

test('pushListFor (J6, R101): main\'s copy when not older, else the last good bytes, else the push pauses', () => {
  const f = fixture();
  const first = onLive(f);
  first.store!.flushSync();
  corruptDocC(f);
  f.advance(60_000);
  const live = f.make();
  live.bootSync();
  const list = live.readClones();
  const newer = { ...sampleDocs()[2], topic: 'Lima en main (más nueva)', updatedAt: '2026-12-13T01:00:00.000Z' };
  const older = { ...sampleDocs()[2], topic: 'Lima en main (vieja)', updatedAt: '2026-12-01T01:00:00.000Z' };
  let r = live.pushListFor(list, [newer]);
  assert.equal(r.mustPause, false);
  assert.equal(r.list.find((d) => d.id === 'doc-c').topic, 'Lima en main (más nueva)');
  assert.deepEqual(
    r.list.map((d) => d.id),
    ['doc-c', 'doc-a', 'doc-b'],
    'projection order (updatedAt descending)'
  );
  r = live.pushListFor(list, [older]);
  assert.equal(r.list.find((d) => d.id === 'doc-c').topic, 'Lima', 'the last good bytes');
  r = live.pushListFor(list, null);
  assert.equal(r.list.find((d) => d.id === 'doc-c').topic, 'Lima');
  // No good bytes anywhere: data/live gone before the restart.
  const g = fixture();
  const gFirst = onLive(g);
  gFirst.store!.flushSync();
  corruptDocC(g);
  fs.unlinkSync(g.liveFile);
  g.advance(60_000);
  const gLive = g.make();
  gLive.bootSync();
  const p = gLive.pushListFor(gLive.readClones(), []);
  assert.equal(p.mustPause, true);
  gLive.pushListFor(gLive.readClones(), []);
  assert.equal(g.logs.filter((m) => m.includes('la subida a GitHub espera')).length, 1);
  assert.equal(gLive.pushListFor(gLive.readClones(), [newer]).mustPause, false, 'main has a copy: it is pushed back');
});

test('backups never block the save (no gzipSync); the boot backup holds the state before the first write (J29)', async () => {
  const f = fixture();
  const live = onLive(f);
  const orig = zlib.gzipSync;
  let syncGzips = 0;
  (zlib as any).gzipSync = (...args: any[]) => {
    syncGzips++;
    return (orig as any)(...args);
  };
  try {
    const list = live.readClones();
    list[0].topic = 'después del arranque';
    assert.ok(live.write(list));
    f.advance(31 * 60_000);
    const list2 = live.readClones();
    list2[0].topic = 'media hora después';
    assert.ok(live.write(list2));
  } finally {
    (zlib as any).gzipSync = orig;
  }
  assert.equal(syncGzips, 0);
  const backups = f.backups();
  await until(() => backups.list().some((b) => b.label === 'boot') && backups.list().some((b) => b.label === 'auto'));
  const boot = backups.list().find((b) => b.label === 'boot')!;
  assert.equal(JSON.parse(backups.readText(boot.file)).find((d: any) => d.id === 'doc-a').topic, 'Roma');
  const auto = backups.list().find((b) => b.label === 'auto')!;
  assert.equal(JSON.parse(backups.readText(auto.file)).find((d: any) => d.id === 'doc-a').topic, 'media hora después');
  const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(auto.file)).toString('utf8'));
  assert.ok(raw.tombstones, 'with the tombstones');
});

test('guard telemetry counts only value changes, per guard and doc (J35)', () => {
  const f = fixture();
  const steps: GuardStep[] = [
    { name: 'tombstones', run: (list) => list.map(stripTransient) },
    { name: 'churn', run: (list) => list.map((d) => ({ ...d, promptConfig: { ...d.promptConfig } })) },
    { name: 'rewrite', run: (list) => list.map((d) => (d.id === 'doc-a' ? { ...d, topic: 'forzado por el guardia' } : d)) },
  ];
  const live = onLive(f, { guardSteps: steps });
  const list = live.readClones();
  list[0]._patchKeys = ['topic'];
  list[1].title = 'B cambiado';
  assert.ok(live.write(list));
  assert.deepEqual((live.status() as any).counters.guardRewrites, { rewrite: 1 });
  assert.ok(f.logs.includes('[GuardRewrite] rewrite doc-a topic'));
  assert.equal(live.store!.peek('doc-a')?.topic, 'forzado por el guardia');
});

test('runGuardChain is the same chain in legacy rows: guards parse DOCS_FILE themselves, fresh each time', () => {
  const f = fixture();
  const reads: any[][] = [];
  let live!: LiveDocs;
  const read: GuardStep = {
    name: 'read',
    run: (list) => {
      reads.push(live.guardDiskDocs());
      return list;
    },
  };
  live = f.make({ guardSteps: [read, read] });
  assert.equal(live.bootSync().outcome, 'legacy');
  live.runGuardChain(live.readClones());
  assert.equal(reads.length, 2);
  assert.notEqual(reads[0], reads[1]);
  assert.equal(reads[0].length, 3);
  fs.writeFileSync(f.trackedFile, '{broken');
  assert.throws(() => live.guardDiskDocs(), /JSON/);
  fs.unlinkSync(f.trackedFile);
  assert.deepEqual(live.guardDiskDocs(), []);
});

test('cloudSyncBody, listAnswer and getDocAnswer: cached compact strings, byte-stable until a write (J31, J33)', () => {
  const f = fixture();
  const live = onLive(f);
  const head = { synced: true, total: 3, tombstones: [], undeleted: [] };
  const b1 = live.cloudSyncBody(head);
  assert.equal(live.cloudSyncBody(head), b1);
  assert.equal(b1.includes('\n'), false, 'compact');
  const parsed = JSON.parse(b1);
  assert.deepEqual(Object.keys(parsed), ['synced', 'total', 'tombstones', 'undeleted', 'documentaries']);
  assert.equal(parsed.documentaries.length, 3);
  const l1 = live.listAnswer();
  assert.match(l1.etag, /^"docs-\d+-\d+-\d+"$/);
  assert.equal(live.listAnswer().etag, l1.etag);
  assert.equal(l1.body, JSON.stringify(JSON.parse(l1.body)));
  const one = live.getDocAnswer('doc-a');
  assert.equal(one.status, 200);
  assert.equal(one.etag, `"rev-${live.store!.getDoc('doc-a')!.rev}"`);
  assert.equal(JSON.parse(one.body!).id, 'doc-a');
  assert.equal(live.getDocAnswer('doc-zzz').status, 404);
  const list = live.readClones();
  list[0].topic = 'Roma 5';
  assert.ok(live.write(list));
  assert.notEqual(live.cloudSyncBody(head), b1);
  assert.notEqual(live.listAnswer().etag, l1.etag);
  live.deleteDoc('doc-c', { by: 'mac' });
  assert.equal(live.getDocAnswer('doc-c').status, 404);
  assert.equal(JSON.parse(live.cloudSyncBody(head)).documentaries.length, 2);
});

test('DELETE in on never refuses (J13): tombstone first, a push when one was added; invalid ids answer 400', () => {
  const f = fixture();
  const live = onLive(f);
  const r = live.deleteDoc('doc-b', { by: 'mac', title: 'Video B' });
  assert.equal(r.httpStatus, 200);
  assert.equal(r.body.success, true);
  assert.ok((r.body.tombstones as any[]).some((t) => t.id === 'doc-b'));
  assert.equal(live.readClones().some((d) => d.id === 'doc-b'), false);
  assert.equal(f.pushes.n, 1);
  assert.ok(live.store!.history('doc-b').some((l) => l.mark === 'delete'));
  assert.equal(live.deleteDoc('doc-b', { by: 'mac' }).httpStatus, 200);
  assert.equal(f.pushes.n, 1, 'already deleted: no second push');
  assert.equal(live.deleteDoc('mal id!', { by: 'mac' }).httpStatus, 400);
  const pagesOnly = live.deleteDoc('doc-solo-en-pages', { by: 'tunnel' });
  assert.equal(pagesOnly.httpStatus, 200);
  assert.ok(live.store!.tombstones.has('doc-solo-en-pages'));
  // A failing journal: the tombstone is kept, the delete answers success and is journaled later.
  setFsFaultInjector((op, p) => {
    if (op === 'append' && p.includes(`${path.sep}journal${path.sep}`)) throw enospcError(p);
  });
  try {
    assert.equal(live.deleteDoc('doc-c', { by: 'mac' }).httpStatus, 200);
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(live.peekAll().some((d) => d.id === 'doc-c'), false);
  assert.equal(live.store!.history('doc-c').some((l) => l.mark === 'delete'), false);
  const list = live.readClones();
  list[0].topic = 'una escritura buena';
  assert.ok(live.write(list));
  assert.ok(live.store!.history('doc-c').some((l) => l.mark === 'delete'), 'journaled after the next good append');
});

test('undelete in on: applied → push; paused → 503; not deleted → 404 (§6, J9)', () => {
  const f = fixture();
  const live = onLive(f);
  live.deleteDoc('doc-b', { by: 'mac' });
  const pushes = f.pushes.n;
  const u = live.undeleteDoc('doc-b');
  assert.equal(u.httpStatus, 200);
  assert.equal(u.body.ok, true);
  assert.equal(u.body.title, 'Video B');
  assert.ok(Number(u.body.rev) > 0);
  assert.equal(f.pushes.n, pushes + 1);
  assert.ok(live.readClones().some((d) => d.id === 'doc-b'));
  assert.equal(live.undeleteDoc('doc-b').httpStatus, 404);
  live.deleteDoc('doc-a', { by: 'mac' });
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  const p = live.undeleteDoc('doc-a');
  assert.equal(p.httpStatus, 503);
  assert.equal(p.body.error, 'escrituras en pausa');
  assert.equal(live.readClones().some((d) => d.id === 'doc-a'), false, 'still deleted');
});

test('remote tombstones (§6): content from the store before the tombstone hides it; journaled with the GitHub origin', () => {
  const f = fixture();
  const live = onLive(f);
  const tombs = live.store!.tombstones;
  const added = tombs.ingestRemote({ tombstones: [{ id: 'doc-b', deletedAt: new Date(f.clock.t).toISOString(), title: 'Video B' }] }, (id) =>
    live.remoteTombstoneContent(id)
  );
  assert.deepEqual(added, ['doc-b']);
  assert.equal(tombs.newestKeptContent('doc-b').topic, 'Paris');
  live.recordRemoteTombstones(added, 'abc123');
  const del = live.store!.history('doc-b').find((l) => l.mark === 'delete')!;
  assert.equal(del.origin.kind, 'github-pages');
  assert.equal(del.origin.commit, 'abc123');
  assert.equal(f.pushes.n, 0, 'an ingestion schedules nothing by itself');
});

test('afterDirectCommit schedules a push for applied store-direct commits only, never for GitHub ingestions (J9)', () => {
  const f = fixture();
  const live = onLive(f);
  const tab = { origin: { kind: 'tab' as const, actor: 'tab' } };
  live.afterDirectCommit({ status: 'applied' }, tab);
  assert.equal(f.pushes.n, 1);
  live.afterDirectCommit({ status: 'noop' }, tab);
  live.afterDirectCommit(null, tab);
  live.afterDirectCommit({ status: 'applied' }, live.githubPullCtx('c1'));
  live.afterDirectCommit({ status: 'applied' }, live.githubTombstoneCtx(null));
  assert.equal(f.pushes.n, 1);
});

test('GitHub bookkeeping: explicit origins differ per head (J23); own pushes and known blobs are recorded and saved (J14, J31)', () => {
  const f = fixture();
  const live = onLive(f);
  const a = live.githubPullCtx('c1');
  const b = live.githubPullCtx('c2');
  const m = live.githubPushMergeCtx('c1');
  assert.equal(a.githubMerge, true);
  assert.notEqual(originKeyOf(a.origin), originKeyOf(b.origin));
  assert.notEqual(originKeyOf(a.origin), originKeyOf(m.origin));
  assert.equal(live.githubTombstoneCtx(null).githubMerge, undefined);
  const seq = live.seq();
  live.recordMainPush('commit-1', 'blob-1', seq);
  assert.equal(live.isOwnPushBlob('blob-1'), true);
  assert.equal(live.isKnownMainBlob('blob-1'), true);
  assert.equal(f.readMeta().ownMainPushes[0].seq, seq, 'saved at once, with the seq captured at build time');
  live.recordMainPull('commit-2', 'blob-2', seq);
  live.recordMainPull('commit-3', 'blob-2', seq);
  assert.equal(f.readMeta().pulledMainHeads.filter((h: any) => h.blob === 'blob-2').length, 1, 'pulls deduped by blob');
  assert.equal(live.isOwnPushBlob('blob-2'), false);
  assert.equal(live.isKnownMainBlob('blob-2'), true);
  live.addKnownBlob('blob-3');
  assert.ok(f.readMeta().knownMainBlobs.includes('blob-3'));
  // Legacy rows: nothing recorded, nothing known.
  const g = fixture();
  const legacy = g.make();
  legacy.bootSync();
  legacy.recordMainPush('c', 'b', 1);
  assert.equal(legacy.isOwnPushBlob('b'), false);
});

// ---------------------------------------------------------------------------------------------------------------
// Review 1 (P1.3a): F04, F18
// ---------------------------------------------------------------------------------------------------------------

test('F04: in on, peekAll shows every doc the projection shows: an unavailable doc keeps its last good bytes, frozen, in order', () => {
  const docs = sampleDocs();
  docs[2].capcutImport = { projectName: 'Video C (CapCut)' }; // doc-c: a CapCut import (its never-move lock reads peekAll)
  const f = fixture({ docs });
  const first = onLive(f);
  first.store!.flushSync();
  corruptDocC(f);
  f.advance(60_000);
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  assert.ok(live.store!.isUnavailable('doc-c'));
  const peek = live.peekAll();
  const projection = JSON.parse(fs.readFileSync(f.liveFile, 'utf8')).map((d: any) => d.id);
  assert.deepEqual(peek.map((d: any) => d.id), projection, 'the projection’s docs, in its order');
  const c = peek.find((d: any) => d.id === 'doc-c');
  assert.equal(c.topic, 'Lima');
  assert.deepEqual(c.capcutImport, { projectName: 'Video C (CapCut)' });
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.capcutImport), 'frozen like the store docs');
  assert.equal(live.peekAll().find((d: any) => d.id === 'doc-c'), c, 'parsed once, not on every call');
  // Lookups by id find it; writers never get it.
  assert.equal(live.peekAll().filter((d: any) => d.capcutImport).length, 1);
  assert.equal(live.readClones().some((d) => d.id === 'doc-c'), false);
  // A delete hides it from both.
  live.deleteDoc('doc-c', { by: 'mac' });
  assert.equal(live.peekAll().some((d: any) => d.id === 'doc-c'), false);
});

test('F18: remote tombstones ingested while writes are paused are journaled at the unpause with their GitHub origin and commit (J23)', () => {
  const f = fixture();
  const live = onLive(f);
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  live.applyWritesFlag();
  assert.ok(live.store!.writesPaused);
  const tombs = live.store!.tombstones;
  const added = tombs.ingestRemote({ tombstones: [{ id: 'doc-b', deletedAt: new Date(f.clock.t).toISOString(), title: 'Video B' }] }, (id) =>
    live.remoteTombstoneContent(id)
  );
  assert.deepEqual(added, ['doc-b']);
  live.recordRemoteTombstones(added, 'abc123');
  assert.equal(live.store!.history('doc-b').some((l) => l.mark === 'delete'), false, 'nothing journaled while paused');
  f.setConfig({ docStore: 'on' });
  live.applyWritesFlag();
  const del = live.store!.history('doc-b').find((l) => l.mark === 'delete');
  assert.ok(del, 'journaled at the unpause');
  assert.equal(del!.origin.kind, 'github-pages');
  assert.equal(del!.origin.commit, 'abc123');
});
