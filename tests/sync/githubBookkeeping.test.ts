/**
 * GitHub bookkeeping of LiveDocs (P1.3 wave 4): the record of the heads the Mac pushes (G02, G08) and the GitHub health
 * alerts around a sleep of the Mac (G09).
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

test('G02: a push carrying main\'s newer copy of an unavailable doc is recorded as pulled, never own; still so after the repair', () => {
  const { f, live, repair } = unavailableDocC();
  // A Pages device edits doc-c from main's copy; the Mac's next push carries it (J6).
  const mainC = { ...sampleDocs()[2], topic: 'Lima EDITADA EN PAGES', updatedAt: '2026-12-14T20:00:00.000Z' };
  const plan = live.pushListFor(live.readClones(), [...live.readClones(), mainC]);
  assert.deepEqual(plan.fromMain, ['doc-c']);
  live.recordPushedHead('C3', 'blob-C3', live.seq(), plan.fromMain);
  assert.equal(live.isOwnPushBlob('blob-C3'), false, 'not the Mac\'s own: I6 must not skip that head');
  assert.equal(live.isKnownMainBlob('blob-C3'), true, 'known: the tick does not pull it again (J31)');
  // An ordinary push stays the Mac's own (G08 records it before the ref PATCH is awaited).
  live.recordPushedHead('C4', 'blob-C4', live.seq());
  assert.equal(live.isOwnPushBlob('blob-C4'), true);

  // The damaged line is repaired and the server restarts: doc-c is back, and the head that carries main's copy is
  // still not own, so the next push merges it (LWW then applies main's newer doc-c).
  repair();
  f.advance(MIN);
  const repaired = f.make();
  repaired.bootSync();
  assert.deepEqual(repaired.store!.unavailableDocs(), []);
  assert.equal(repaired.store!.peek('doc-c')?.topic, 'Lima', 'the store itself never took main\'s copy in');
  assert.equal(repaired.isOwnPushBlob('blob-C3'), false);
  assert.equal(repaired.isKnownMainBlob('blob-C3'), true);
  assert.equal(repaired.isOwnPushBlob('blob-C4'), true);
  const meta = f.readMeta();
  assert.ok(meta.pulledMainHeads.some((r: any) => r.blob === 'blob-C3' && r.commit === 'C3'));
  assert.ok(!meta.ownMainPushes.some((r: any) => r.blob === 'blob-C3'));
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
