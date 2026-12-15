/**
 * GitHub bookkeeping of LiveDocs (P1.3 wave 4, review 3): the record of the heads the Mac pushes (G02 option 2: always
 * its own; G08: recorded before the PATCH, taken back on a refusal, main's own head kept at the front of the ring) and
 * the GitHub health alerts around a sleep of the Mac (G09). Main's kept copies of unavailable docs: fromMain.test.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GitHubHealth, type LiveDocs } from '../../server/docStore/liveDocs.ts';
import { fixture, sampleDocs, tempDir } from './liveDocsKit.ts';

type F = ReturnType<typeof fixture>;

const MIN = 60_000;

function onLive(f: F): LiveDocs {
  f.setConfig({ docStore: 'on' });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  return live;
}

/** doc-c's journal gets an unreadable first line, so the next boot finds doc-c unavailable; the result repairs it. */
function corruptDocC(f: F): () => void {
  const dir = path.join(f.storeDir, 'journal', 'doc-c');
  const file = path.join(dir, fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()[0]);
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, `not json at all\n${original}`);
  return () => fs.writeFileSync(file, original);
}

/** A boot where doc-c is unavailable (its last good bytes kept). */
function unavailableDocC(): { f: F; live: LiveDocs; repair: () => void } {
  const f = fixture();
  onLive(f).store!.flushSync();
  const repair = corruptDocC(f);
  f.advance(MIN);
  const live = f.make();
  live.bootSync();
  assert.deepEqual(
    live.store!.unavailableDocs().map((u) => u.docId),
    ['doc-c']
  );
  return { f, live, repair };
}

test('G02: pushListFor names the unavailable docs whose pushed copy is main\'s newer one (fromMain), logged once per episode', () => {
  const { f, live } = unavailableDocC();
  const list = live.readClones();
  const goodAt = live.store!.unavailableLastGood('doc-c')!.updatedAt;
  const newer = { ...sampleDocs()[2], topic: 'Lima editada en Pages', updatedAt: '2026-12-13T01:00:00.000Z' };
  const same = { ...sampleDocs()[2], topic: 'Lima (la misma versión)', updatedAt: goodAt };
  const older = { ...sampleDocs()[2], topic: 'Lima vieja', updatedAt: '2026-12-01T01:00:00.000Z' };

  let r = live.pushListFor(list, [newer]);
  assert.deepEqual(r.fromMain, ['doc-c']);
  assert.equal(r.list.find((d) => d.id === 'doc-c').topic, 'Lima editada en Pages');
  live.pushListFor(list, [newer]);
  assert.equal(f.logs.filter((m) => m.includes('su copia más nueva de main')).length, 1, 'logged once per episode');

  // An equally old copy still goes up (J6: not older), but it is the version the store has: not from main.
  r = live.pushListFor(list, [same]);
  assert.equal(r.list.find((d) => d.id === 'doc-c').topic, 'Lima (la misma versión)');
  assert.deepEqual(r.fromMain, []);
  r = live.pushListFor(list, [older]);
  assert.equal(r.list.find((d) => d.id === 'doc-c').topic, 'Lima', 'the last good bytes');
  assert.deepEqual(r.fromMain, []);
  r = live.pushListFor(list, null);
  assert.deepEqual(r.fromMain, []);
  // A new episode logs again.
  live.pushListFor(list, [newer]);
  assert.equal(f.logs.filter((m) => m.includes('su copia más nueva de main')).length, 2);

  // No good bytes at all: main's copy is all there is, so it is from main.
  const g = fixture();
  onLive(g).store!.flushSync();
  corruptDocC(g);
  fs.unlinkSync(g.liveFile);
  g.advance(MIN);
  const gLive = g.make();
  gLive.bootSync();
  const p = gLive.pushListFor(gLive.readClones(), [newer]);
  assert.equal(p.mustPause, false);
  assert.deepEqual(p.fromMain, ['doc-c']);

  // Outside `on` nothing is from main.
  const legacy = fixture().make();
  legacy.bootSync();
  assert.deepEqual(legacy.pushListFor(legacy.readClones(), [newer]).fromMain, []);
});

test('G02 (option 2): a push carrying main\'s newer copy of an unavailable doc is the Mac\'s own, still after the repair; the copy itself is kept apart', () => {
  const { f, live, repair } = unavailableDocC();
  // A Pages device edits doc-c from main's copy; the Mac's next push carries it (J6).
  const mainC = { ...sampleDocs()[2], topic: 'Lima EDITADA EN PAGES', updatedAt: '2026-12-14T20:00:00.000Z' };
  const remote = [...live.readClones(), mainC];
  const plan = live.pushListFor(live.readClones(), remote);
  assert.deepEqual(plan.fromMain, ['doc-c']);
  assert.deepEqual(live.recordMainCopies(remote, 'C2', 'blob-C2').written, ['doc-c'], 'main\'s copy is kept apart, from the head it was read from');
  live.recordPushedHead('C3', 'blob-C3', live.seq());
  assert.equal(live.isOwnPushBlob('blob-C3'), true, 'the Mac\'s own: I6 holds for the whole episode (github-2)');
  assert.equal(live.isKnownMainBlob('blob-C3'), true);
  live.recordPushedHead('C4', 'blob-C4', live.seq());
  assert.equal(live.isOwnPushBlob('blob-C4'), true);

  // The damaged line is repaired and the server restarts: the pushes stay own and nothing of them is recorded as
  // pulled; main's copy waits on disk for the boot's merge (fromMain.test.ts).
  repair();
  f.advance(MIN);
  const repaired = f.make();
  repaired.bootSync();
  assert.deepEqual(repaired.store!.unavailableDocs(), []);
  assert.equal(repaired.isOwnPushBlob('blob-C3'), true);
  assert.equal(repaired.isOwnPushBlob('blob-C4'), true);
  const meta = f.readMeta();
  assert.ok(meta.ownMainPushes.some((r: any) => r.blob === 'blob-C3' && r.commit === 'C3'));
  assert.ok(!meta.pulledMainHeads.some((r: any) => r.blob === 'blob-C3'));
  assert.deepEqual(repaired.status().mainCopies, ['doc-c']);
});

test('G08: refused PATCH attempts (4xx) take their own-push entries back, by commit: 600 of them never evict the head main is on', () => {
  const f = fixture();
  const live = onLive(f);
  live.recordPushedHead('C0', 'B0', live.seq()); // the push that landed: main is on it
  const seq0 = f.readMeta().ownMainPushes[0].seq;
  // 595 refused attempts on the ring itself, without a durable meta save each (thousands of small writes slow every
  // test run that shares the Mac): each recorded before its PATCH, taken back after the 4xx ...
  const store = live.store!;
  for (let i = 1; i <= 595; i++) {
    store.recordMainPush(`C${i}`, `B${i}`, live.seq());
    assert.equal(store.forgetMainPush(`C${i}`), true);
  }
  // ... and the last five as server.ts makes them, through LiveDocs (each saved at once)
  for (let i = 596; i <= 600; i++) {
    live.recordPushedHead(`C${i}`, `B${i}`, live.seq()); // recorded before the PATCH is awaited
    live.forgetRefusedPush(`C${i}`); // 422, 409, 403 or 404: the ref did not move
  }
  assert.equal(live.isOwnPushBlob('B0'), true, 'the head main is on is still the Mac\'s own');
  assert.equal(live.isOwnPushBlob('B600'), false);
  assert.deepEqual(f.readMeta().ownMainPushes, [{ commit: 'C0', blob: 'B0', seq: seq0 }], 'saved at once');
  // By commit, never by blob: a refused voice-only commit records main's own data blob B0 again; forgetting it keeps
  // the landed entry.
  live.recordPushedHead('C601', 'B0', live.seq());
  live.forgetRefusedPush('C601');
  assert.equal(live.isOwnPushBlob('B0'), true);
  assert.deepEqual(f.readMeta().ownMainPushes.map((r: any) => r.commit), ['C0']);
  // An unknown commit changes nothing; outside `on` nothing is recorded or forgotten.
  live.forgetRefusedPush('nope');
  assert.deepEqual(f.readMeta().ownMainPushes.map((r: any) => r.commit), ['C0']);
  const legacy = fixture().make();
  legacy.bootSync();
  legacy.recordPushedHead('L1', 'LB1', 0);
  legacy.forgetRefusedPush('L1');
  legacy.noteOwnMainHead('LB1');
  assert.equal(legacy.isOwnPushBlob('LB1'), false);
});

test('G08: a 5xx or a thrown fetch keeps the entry; the own head main is on moves to the front of the ring (seq kept), so a 5xx storm never evicts it', () => {
  const f = fixture();
  const live = onLive(f);
  live.recordPushedHead('C0', 'B0', live.seq());
  const seq0 = f.readMeta().ownMainPushes[0].seq;
  f.advance(MIN);
  live.write(live.readClones().map((d) => (d.id === 'doc-a' ? { ...d, title: 'Otro seq' } : d)));
  // A 5xx (or a lost answer): the attempt's entry stays, GitHub may have applied the PATCH.
  live.recordPushedHead('C1', 'B1', live.seq());
  assert.equal(live.isOwnPushBlob('B1'), true);
  assert.deepEqual(f.readMeta().ownMainPushes.map((r: any) => r.commit), ['C1', 'C0']);
  // The next attempt finds main still on B0 (own): that entry moves to the front with its commit and seq.
  live.noteOwnMainHead('B0');
  assert.deepEqual(f.readMeta().ownMainPushes[0], { commit: 'C0', blob: 'B0', seq: seq0 }, 'saved at once');
  assert.deepEqual(f.readMeta().ownMainPushes.map((r: any) => r.commit), ['C0', 'C1']);
  assert.equal(live.isOwnPushBlob('B1'), true, 'the kept entry is still own');
  // A long 5xx storm: every attempt finds main on B0 first, then records its own entry, which stays. On the ring itself
  // without a meta save each (as above) ...
  const store = live.store!;
  for (let i = 2; i <= 595; i++) {
    store.moveMainPushToFront('B0');
    store.recordMainPush(`C${i}`, `B${i}`, live.seq());
  }
  // ... and the last five through LiveDocs, as server.ts calls it (each saved at once)
  for (let i = 596; i <= 600; i++) {
    live.noteOwnMainHead('B0');
    live.recordPushedHead(`C${i}`, `B${i}`, live.seq());
  }
  assert.equal(live.isOwnPushBlob('B0'), true, 'never evicted');
  assert.equal(live.isOwnPushBlob('B600'), true);
  assert.equal(f.readMeta().ownMainPushes.length, 500);
  assert.deepEqual(f.readMeta().ownMainPushes[1], { commit: 'C0', blob: 'B0', seq: seq0 }, 'right behind the last attempt');
  // Kept across a restart; moving a head that is already first writes nothing.
  f.advance(MIN);
  const again = f.make();
  again.bootSync();
  assert.equal(again.isOwnPushBlob('B0'), true);
  const before = fs.readFileSync(path.join(f.storeDir, 'meta.json'), 'utf8');
  again.noteOwnMainHead('B600');
  assert.equal(fs.readFileSync(path.join(f.storeDir, 'meta.json'), 'utf8'), before, 'already first: nothing saved');
  again.noteOwnMainHead('B0');
  assert.deepEqual(f.readMeta().ownMainPushes[0], { commit: 'C0', blob: 'B0', seq: seq0 });
});

function health(t: { now: number }) {
  const dir = tempDir('huellas-github-health-');
  const pending = path.join(dir, 'github-push-pending.json');
  const alerts: Array<{ kind: string; message: string }> = [];
  const logs: string[] = [];
  const h = new GitHubHealth({
    pendingFile: pending,
    now: () => t.now,
    alert: (kind, message) => alerts.push({ kind, message }),
    log: (m) => logs.push(m),
  });
  const markPending = (sinceMs: number) => fs.writeFileSync(pending, JSON.stringify({ since: new Date(sinceMs).toISOString() }));
  return { h, alerts, logs, pending, markPending };
}

test('G09: a push still pending at a wake is no alert (the time asleep never counts); 15 awake minutes still are', () => {
  const t = { now: Date.parse('2026-12-14T22:00:00.000Z') };
  const { h, alerts, logs, pending, markPending } = health(t);
  // A push scheduled at 22:00; the Mac sleeps before its timer fires.
  markPending(t.now);
  h.check();
  t.now += MIN;
  h.check();
  // 8 h later the push timer and the minute check fire together at the wake, before the push could land.
  t.now += 8 * 3600_000;
  h.check();
  assert.deepEqual(alerts, [], 'no alert at the wake');
  assert.equal(logs.filter((m) => m.includes('ese tiempo no cuenta')).length, 1);
  fs.unlinkSync(pending);
  h.notePushResult({ synced: true });
  t.now += MIN;
  h.check();
  assert.deepEqual(alerts, []);

  // Pending again across another sleep, and the retry never lands: an alert after more than 15 awake minutes.
  markPending(t.now);
  t.now += 8 * 3600_000;
  h.check();
  for (let i = 0; i < 15; i++) {
    t.now += MIN;
    h.check();
  }
  assert.deepEqual(alerts, [], 'exactly 15 awake minutes: not yet');
  t.now += MIN;
  h.check();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'github-push-failing');
  assert.equal(alerts[0].message, 'GitHub no recibe los cambios desde hace 16 min: sin respuesta');
});

test('G09: three failed pushes in a row are worded as such; a restart is not a wake (the downtime counts)', () => {
  const t = { now: Date.parse('2026-12-14T10:00:00.000Z') };
  const a = health(t);
  for (let i = 0; i < 3; i++) {
    a.h.notePushResult({ synced: false, error: 'fetch failed' });
    t.now += MIN;
    a.h.check();
  }
  assert.equal(a.alerts.length, 1);
  assert.equal(a.alerts[0].message, 'GitHub no recibe los cambios: 3 subidas seguidas fallaron (fetch failed)');

  // A new process (restart) with a marker from 40 minutes ago alerts at its first check: a server that keeps restarting
  // with a failing push must still be reported.
  const b = health(t);
  b.markPending(t.now - 40 * MIN);
  b.h.check();
  assert.equal(b.alerts.length, 1);
  assert.equal(b.alerts[0].message, 'GitHub no recibe los cambios desde hace 40 min: sin respuesta');
});

test('G09: sha reads that failed before a sleep do not alert at the wake; ten awake minutes of failures do', () => {
  const t = { now: Date.parse('2026-12-14T22:00:00.000Z') };
  const { h, alerts } = health(t);
  h.noteShaRead(null, true, 503);
  h.check();
  t.now += 8 * 3600_000;
  // The first read after the wake fails too (the network is not up yet).
  h.noteShaRead(null, true, 503);
  h.check();
  assert.deepEqual(alerts, []);
  for (let i = 0; i < 9; i++) {
    t.now += MIN;
    h.noteShaRead(null, true, 503);
    h.check();
  }
  assert.deepEqual(alerts, [], '9 awake minutes');
  t.now += MIN;
  h.check();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'github-unreadable');
  assert.equal(alerts[0].message, 'no se puede leer GitHub desde hace 10 min (HTTP 503)');
});
