/**
 * G02 option 2 (P1.3 review 3, github-1 and github-2): while a doc is unavailable the Mac's pushes stay its own (I6 holds
 * for the whole episode), main's newer copy of that doc is kept apart in doc-store/main-copies/, and the first boot that
 * finds the doc again merges it in with a pull's rules for one doc before anything can write it. A copy that boot cannot
 * merge (writes paused, a refused write) goes in before the first write or push that can take it, and the pushes carry
 * main's copy of that doc meanwhile; a copy kept by a retired store is never merged (§21).
 *
 * server.ts is never imported (§19): its push and pull branches are reduced here to what decides these cases (I6, the
 * J6 drop, the records), and the pull merge of one doc to LWW on updatedAt plus mergeServerDocObjects' fill-if-empty of
 * two text fields. The real merge runs in the E2E harness.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { type LiveDocs } from '../../server/docStore/liveDocs.ts';
import { MAIN_COPIES_DIR, MainCopies } from '../../server/docStore/mainCopies.ts';
import { enospcError, setFsFaultInjector, setNoSyncRoot } from '../../server/docStore/fsx.ts';
import { fixture, sampleDocs, tempDir } from './liveDocsKit.ts';

type F = ReturnType<typeof fixture>;
interface Head {
  commit: string;
  blob: string;
  list: any[];
}

const MIN = 60_000;
const PAGES_AT = '2026-12-14T20:00:00.000Z';

function msOf(iso: unknown): number {
  const n = Date.parse(String(iso || ''));
  return Number.isFinite(n) ? n : 0;
}

/** server.ts mergeServerDocumentariesLists for one doc, reduced: LWW on updatedAt (the local doc wins a tie), then the
 *  loser fills the winner's empty publishTitle and pinnedComment (mergeServerDocObjects' fill-if-empty, no stamps). */
function pullMerge(local: any, main: any): any {
  if (!local) return main;
  const localWins = msOf(local.updatedAt) >= msOf(main.updatedAt);
  const winner = localWins ? local : main;
  const other = localWins ? main : local;
  const out = { ...winner };
  for (const k of ['publishTitle', 'pinnedComment']) if (!out[k] && other[k]) out[k] = other[k];
  return out;
}

/** mergeServerDocumentariesLists, reduced the same way. */
function mergeLists(local: any[], remote: any[]): any[] {
  const byId = new Map<string, any>();
  for (const r of remote) byId.set(r.id, r);
  for (const l of local) byId.set(l.id, byId.has(l.id) ? pullMerge(l, byId.get(l.id)) : l);
  return [...byId.values()];
}

/** server.ts's push branch as far as these cases go: the kept copies' retry, I6, the CAS merge (J6 drop), the records,
 *  the pushed head. */
function macPush(live: LiveDocs, main: Head, n: number): Head {
  live.retryMainCopies(); // each attempt, before the list is read
  const ownHead = live.isOwnPushBlob(main.blob);
  if (ownHead) live.noteOwnMainHead(main.blob);
  let merged = live.readClones();
  if (!ownHead) {
    const stored = live.write(mergeLists(merged, main.list), { skipCloudPush: true, ctx: live.githubPushMergeCtx(main.commit) });
    assert.ok(stored, 'the push branch merge write');
    merged = stored!;
  }
  assert.deepEqual(live.recordMainCopies(main.list, main.commit, main.blob).failed, [], 'server.ts stops before the PATCH otherwise');
  if (!ownHead) live.recordMainPull(main.commit, main.blob, live.seq());
  const plan = live.pushListFor(merged, main.list);
  assert.equal(plan.mustPause, false);
  const head: Head = { commit: `C${n}`, blob: `blob-C${n}`, list: JSON.parse(JSON.stringify(plan.list)) };
  live.recordPushedHead(head.commit, head.blob, live.seq());
  return head; // the ref PATCH lands: main is on this push now
}

/** server.ts's pull branch (the 4.5 s tick, the ntfy relays): I6, the merge write (J6 drop), the records. */
function macPull(live: LiveDocs, main: Head): boolean {
  if (live.isOwnPushBlob(main.blob)) return false;
  const local = live.readClones();
  assert.ok(live.write(mergeLists(local, main.list), { skipCloudPush: true, ctx: live.githubPullCtx(main.commit) }), 'the pull merge write');
  // A copy that could not be kept leaves the head unrecorded: the next tick pulls it again (server.ts)
  if (!live.recordMainCopies(main.list, main.commit, main.blob).failed.length) live.recordMainPull(main.commit, main.blob, live.seq());
  return true;
}

/** A Mac write of one doc as a PUT does it: updatedAt stamped now. */
function macWrite(f: F, live: LiveDocs, id: string, patch: Record<string, unknown>) {
  const list = live.readClones();
  const d = list.find((x) => x.id === id);
  assert.ok(d, `${id} in the store`);
  Object.assign(d, patch, { updatedAt: new Date(f.clock.t).toISOString() });
  assert.ok(live.write(list), `the write of ${id}`);
}

function docsWithPublishTitle(): any[] {
  return sampleDocs().map((d) => (d.id === 'doc-b' ? { ...d, publishTitle: 'Título de B' } : d));
}

/** An `on` store whose doc-c boots unavailable (an unreadable first journal line); `repair` puts the line back. */
function unavailableDocC(docs = docsWithPublishTitle()): { f: F; live: LiveDocs; repair: () => void } {
  const f = fixture({ docs });
  f.setConfig({ docStore: 'on' });
  const first = f.make();
  assert.equal(first.bootSync().outcome, 'on');
  first.store!.flushSync();
  const dir = path.join(f.storeDir, 'journal', 'doc-c');
  const file = path.join(dir, fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()[0]);
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, `not json at all\n${original}`);
  f.advance(MIN);
  const live = f.make();
  live.bootSync();
  assert.deepEqual(live.store!.unavailableDocs().map((u) => u.docId), ['doc-c']);
  return { f, live, repair: () => fs.writeFileSync(file, original) };
}

/** A Pages head: the list the Mac would push (doc-c's last good bytes included) with doc-c edited on the iPhone. */
function pagesHead(live: LiveDocs, commit = 'P1'): Head {
  const list = JSON.parse(JSON.stringify(live.pushListFor(live.readClones(), null).list));
  const c = list.find((d: any) => d.id === 'doc-c');
  Object.assign(c, { topic: 'Lima EDITADA EN PAGES', pinnedComment: 'Comentario desde Pages', updatedAt: PAGES_AT });
  return { commit, blob: `blob-${commit}`, list };
}

/** An I/O error on a journal append (the store degrades; no ballast involved). */
function eio(file: string): NodeJS.ErrnoException {
  const err = new Error(`EIO: i/o error, write '${file}'`) as NodeJS.ErrnoException;
  err.code = 'EIO';
  return err;
}

/** The episode up to the repair: main's copy of doc-c kept from the Pages head P1, and the Mac's own push C1 on main. */
function episodeThenRepair(): { f: F; c1: Head } {
  const { f, live, repair } = unavailableDocC();
  const p1 = pagesHead(live);
  assert.equal(macPull(live, p1), true);
  f.advance(MIN);
  const c1 = macPush(live, p1, 1);
  assert.equal(c1.list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES');
  repair();
  return { f, c1 };
}

/** The repair boot with writes paused: the kept copy cannot be merged yet. */
function pausedRepairBoot(): { f: F; c1: Head; live: LiveDocs } {
  const { f, c1 } = episodeThenRepair();
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  f.advance(MIN);
  const live = f.make();
  live.bootSync();
  assert.deepEqual(live.store!.unavailableDocs(), []);
  assert.deepEqual(live.applyMainCopies(pullMerge), { applied: [], kept: [], dropped: [], failed: ['doc-c'] });
  assert.equal(live.store!.peek('doc-c')?.topic, 'Lima', 'not merged while paused');
  assert.ok(fs.existsSync(recordFile(f)));
  return { f, c1, live };
}

function recordFile(f: F, id = 'doc-c') {
  return path.join(f.storeDir, MAIN_COPIES_DIR, `${encodeURIComponent(id)}.json`);
}

function readRecord(f: F, id = 'doc-c') {
  return JSON.parse(fs.readFileSync(recordFile(f, id), 'utf8'));
}

test('G02 (github-2): during an episode every Mac push is its own, so an unstamped clear of another doc made between two pushes is never refilled', () => {
  const { f, live } = unavailableDocC();
  const p1 = pagesHead(live);
  // The first push after the Pages edit merges that Pages head (J6 drops doc-c) and carries main's newer doc-c.
  const c1 = macPush(live, p1, 1);
  assert.equal(c1.list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES');
  // An agent clears doc-b's publishTitle with no FIELD_CLEARED_AT stamp (scI6's case) between two pushes.
  f.advance(MIN);
  macWrite(f, live, 'doc-b', { publishTitle: '' });
  const c2 = macPush(live, c1, 2);
  assert.equal(live.store!.peek('doc-b')?.publishTitle, '', 'the push merged nothing of the Mac\'s own head back');
  assert.equal(c2.list.find((d) => d.id === 'doc-b').publishTitle, '', 'the clear goes up');
  assert.equal(c2.list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES', 'main\'s copy of doc-c still goes up (J6)');
  assert.equal(live.isOwnPushBlob('blob-C1'), true, 'a push carrying main\'s copy is still the Mac\'s own (I6)');
  // A second push and a relay pull of the Mac's own head leave it empty too.
  f.advance(MIN);
  macWrite(f, live, 'doc-a', { title: 'Otro cambio de la Mac' });
  const c3 = macPush(live, c2, 3);
  assert.equal(c3.list.find((d) => d.id === 'doc-b').publishTitle, '');
  assert.equal(macPull(live, c3), false, 'the relay pull skips the Mac\'s own head (I6)');
  assert.equal(live.store!.peek('doc-b')?.publishTitle, '');
  // Main's copy of doc-c is kept apart, from the Pages head it was first read from.
  const rec = readRecord(f);
  assert.equal(rec.commit, 'P1');
  assert.equal(rec.doc.topic, 'Lima EDITADA EN PAGES');
});

test('G02 (github-1): main\'s copy kept during the episode is merged at the boot that finds the doc again; the first write to that doc keeps the Pages values', () => {
  const { f, live, repair } = unavailableDocC();
  const p1 = pagesHead(live);
  // The tick pulls the Pages head: the J6 drop leaves doc-c out and main's copy is kept apart.
  assert.equal(macPull(live, p1), true);
  assert.equal(live.store!.peek('doc-c'), undefined, 'doc-c is not in the store while it is unavailable');
  const rec = readRecord(f);
  assert.deepEqual(Object.keys(rec).sort(), ['blob', 'commit', 'doc', 'docId', 'savedAt']);
  assert.equal(rec.docId, 'doc-c');
  assert.equal(rec.commit, 'P1');
  assert.equal(rec.blob, 'blob-P1');
  assert.equal(rec.savedAt, new Date(f.clock.t).toISOString());
  assert.deepEqual(rec.doc, p1.list.find((d) => d.id === 'doc-c'));
  assert.deepEqual(live.status().mainCopies, ['doc-c']);
  // The Mac's push carries main's copy and stays its own; the kept copy is the same, so it is not rewritten.
  f.advance(MIN);
  const c1 = macPush(live, p1, 1);
  assert.equal(readRecord(f).savedAt, rec.savedAt);

  // The damaged line is repaired and the server restarts: before anything can write, main's copy is merged in.
  repair();
  f.advance(MIN);
  const pushesBefore = f.pushes.n;
  const repaired = f.make();
  repaired.bootSync();
  assert.deepEqual(repaired.store!.unavailableDocs(), []);
  assert.equal(repaired.store!.peek('doc-c')?.topic, 'Lima', 'the repaired doc boots with its old copy');
  const r = repaired.applyMainCopies(pullMerge);
  const line = repaired.store!.history('doc-c', { limit: 1 })[0];
  const pushesAfterBoot = f.pushes.n;

  // The first write after the restart is to doc-c itself (a tab or an agent): it starts from the merged doc, and the
  // next push (main is on the Mac's own C1: nothing merged) carries the Pages values (github-1).
  f.advance(MIN);
  macWrite(f, repaired, 'doc-c', { title: 'Primera escritura tras reparar' });
  const c2 = macPush(repaired, c1, 2);
  const pushedC = c2.list.find((d) => d.id === 'doc-c');
  assert.equal(pushedC.topic, 'Lima EDITADA EN PAGES', 'the push after the first write keeps the Pages topic');
  assert.equal(pushedC.pinnedComment, 'Comentario desde Pages');
  assert.equal(pushedC.title, 'Primera escritura tras reparar');
  const c = repaired.store!.peek('doc-c')!;
  assert.equal(c.topic, 'Lima EDITADA EN PAGES');
  assert.equal(c.title, 'Primera escritura tras reparar');
  // How: before anything could write, the boot merged main's copy (LWW against the old copy: main's newer copy wins)
  // as one GitHub write naming the kept commit, scheduled no push (like a pull) and deleted the copy.
  assert.deepEqual(r, { applied: ['doc-c'], kept: [], dropped: [], failed: [] });
  assert.deepEqual(line.origin, { kind: 'github-pages', actor: 'server:github-pull', commit: 'P1' });
  assert.equal(pushesAfterBoot, pushesBefore, 'like a pull, the merge schedules no push');
  assert.equal(fs.existsSync(recordFile(f)), false, 'the kept copy is gone once merged');
  assert.equal(repaired.status().mainCopies, undefined);
  assert.ok(f.logs.some((m) => m.includes('doc-c vuelve a estar disponible: se fusionó su copia de main guardada (commit P1')));
  // A later boot finds nothing left to apply.
  f.advance(MIN);
  const later = f.make();
  later.bootSync();
  assert.deepEqual(later.applyMainCopies(pullMerge), { applied: [], kept: [], dropped: [], failed: [] });
});

test('G02: a doc still unavailable at boot keeps its copy (and the pushes keep carrying main\'s); a deleted doc\'s copy is dropped and logged', () => {
  const { f, live } = unavailableDocC();
  const p1 = pagesHead(live);
  macPull(live, p1);
  assert.ok(fs.existsSync(recordFile(f)));

  // Restarted without a repair: the copy stays for the next boot.
  f.advance(MIN);
  const again = f.make();
  again.bootSync();
  assert.deepEqual(again.applyMainCopies(pullMerge), { applied: [], kept: ['doc-c'], dropped: [], failed: [] });
  assert.ok(fs.existsSync(recordFile(f)), 'kept');
  assert.deepEqual(again.status().mainCopies, ['doc-c']);
  assert.ok(f.logs.some((m) => m.includes('doc-c sigue sin estar disponible: su copia de main guardada espera al próximo arranque')));
  const c1 = macPush(again, p1, 1);
  assert.equal(c1.list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES', 'the push still carries main\'s copy (J6)');

  // Deleted meanwhile (a Pages tombstone): the copy is dropped at the next boot.
  f.tombstones().add({ id: 'doc-c', by: 'GitHub Pages' });
  f.advance(MIN);
  const deleted = f.make();
  deleted.bootSync();
  assert.deepEqual(deleted.applyMainCopies(pullMerge), { applied: [], kept: [], dropped: ['doc-c'], failed: [] });
  assert.equal(fs.existsSync(recordFile(f)), false);
  assert.ok(f.logs.some((m) => m.includes('doc-c está borrado: se descarta su copia de main guardada (commit P1)')));
  assert.equal(deleted.store!.peek('doc-c'), undefined, 'nothing was written for the deleted doc');
});

test('G02: which copies are kept: only an unavailable doc\'s copy newer than its last good bytes; a newer one replaces it, an older one never; only in `on`', () => {
  const { f, live } = unavailableDocC();
  const good = live.store!.unavailableLastGood('doc-c')!;
  const copy = (over: Record<string, unknown>) => ({ ...sampleDocs()[2], ...over });
  // Equal to the last good bytes (the version the store has) or older: not kept. Available docs never are.
  assert.deepEqual(live.recordMainCopies([copy({ topic: 'igual', updatedAt: good.updatedAt })], 'H1', 'b1').written, []);
  assert.deepEqual(live.recordMainCopies([copy({ topic: 'vieja', updatedAt: '2026-12-01T00:00:00.000Z' })], 'H1', 'b1').written, []);
  assert.deepEqual(live.recordMainCopies([{ ...sampleDocs()[0], topic: 'Roma desde Pages', updatedAt: PAGES_AT }], 'H1', 'b1').written, []);
  assert.equal(fs.existsSync(path.join(f.storeDir, MAIN_COPIES_DIR)), false);
  // Newer: kept.
  assert.deepEqual(live.recordMainCopies([copy({ topic: 'primera', updatedAt: '2026-12-13T00:00:00.000Z' })], 'H2', 'b2').written, ['doc-c']);
  // A newer copy replaces it; an equally new or older one does not.
  f.advance(MIN);
  assert.deepEqual(live.recordMainCopies([copy({ topic: 'segunda', updatedAt: PAGES_AT })], 'H3', 'b3').written, ['doc-c']);
  assert.deepEqual(live.recordMainCopies([copy({ topic: 'otra con la misma fecha', updatedAt: PAGES_AT })], 'H4', 'b4').written, []);
  assert.deepEqual(live.recordMainCopies([copy({ topic: 'primera', updatedAt: '2026-12-13T00:00:00.000Z' })], 'H5', 'b5').written, []);
  const rec = readRecord(f);
  assert.equal(rec.doc.topic, 'segunda');
  assert.equal(rec.commit, 'H3');
  assert.equal(rec.blob, 'b3');
  // No head, no copy.
  assert.deepEqual(live.recordMainCopies([copy({ topic: 'tercera', updatedAt: '2026-12-15T00:00:00.000Z' })], '', 'b6').written, []);
  // A deleted doc's copy is not kept.
  f.tombstones().add({ id: 'doc-c', by: 'GitHub Pages' });
  const withTomb = f.make();
  withTomb.bootSync();
  assert.deepEqual(withTomb.recordMainCopies([copy({ topic: 'tras el borrado', updatedAt: '2026-12-15T01:00:00.000Z' })], 'H7', 'b7').written, []);

  // Legacy and compare rows: nothing is kept, nothing is applied.
  for (const mode of ['off', 'compare'] as const) {
    const g = fixture();
    g.setConfig({ docStore: mode });
    const legacy = g.make();
    legacy.bootSync();
    assert.deepEqual(legacy.recordMainCopies([copy({ topic: 'x', updatedAt: PAGES_AT })], 'H8', 'b8').written, []);
    assert.deepEqual(legacy.applyMainCopies(pullMerge), { applied: [], kept: [], dropped: [], failed: [] });
    assert.equal(fs.existsSync(path.join(g.storeDir, MAIN_COPIES_DIR)), false);
    assert.equal(legacy.status().mainCopies, undefined);
  }
});

test('G02: a copy is written atomically (a failed write leaves nothing); an unreadable copy stays and is logged; paused writes keep the copy; the boot sweeps its stale temps', () => {
  const { f, live, repair } = unavailableDocC();
  const p1 = pagesHead(live);
  const dir = path.join(f.storeDir, MAIN_COPIES_DIR);
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p.startsWith(dir)) throw enospcError(p);
  });
  try {
    // The failure is reported (github-1, review of the final fix): server.ts then leaves P1 unrecorded and stops a push
    assert.deepEqual(live.recordMainCopies(p1.list, p1.commit, p1.blob), { written: [], failed: ['doc-c'] });
    assert.equal(macPull(live, p1), true);
    assert.equal(live.isKnownMainBlob(p1.blob), false, 'the pull of P1 is not recorded: the next tick pulls it again');
  } finally {
    setFsFaultInjector(null);
  }
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [], 'no copy and no temp left behind');
  assert.ok(f.logs.some((m) => m.includes('doc-c: no se pudo guardar aparte su copia más nueva de main')));
  // The disk is back: the next tick pulls P1 again, keeps the copy and only then records the head
  assert.equal(macPull(live, p1), true);
  assert.equal(fs.existsSync(recordFile(f)), true);
  assert.equal(live.isKnownMainBlob(p1.blob), true);
  assert.deepEqual(live.recordMainCopies(p1.list, p1.commit, p1.blob), { written: [], failed: [] }, 'an equal copy is already kept');

  // Writes paused at the repair boot: the copy is not applied (nothing goes to not-saved) and stays for the next boot.
  repair();
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  f.advance(MIN);
  const paused = f.make();
  paused.bootSync();
  const notSavedBefore = paused.notSaved().entries().length;
  assert.deepEqual(paused.applyMainCopies(pullMerge), { applied: [], kept: [], dropped: [], failed: ['doc-c'] });
  assert.equal(paused.notSaved().entries().length, notSavedBefore);
  assert.ok(fs.existsSync(recordFile(f)));
  assert.equal(paused.store!.peek('doc-c')?.topic, 'Lima');

  // An unreadable copy (and a merge that throws) stays and is logged; the other copies are still applied.
  fs.writeFileSync(path.join(dir, `${encodeURIComponent('doc-a')}.json`), '{ copia dañada');
  // A temp a killed write left (another process, before this one started) is swept at the next boot (G11).
  const temp = path.join(dir, 'doc-c.json.tmp.4194300.1.1');
  fs.writeFileSync(temp, 'temp');
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(temp, old, old);
  f.setConfig({ docStore: 'on' });
  f.advance(MIN);
  const next = f.make();
  next.bootSync();
  assert.equal(fs.existsSync(temp), false, 'the stale temp of a copy is swept at boot');
  assert.deepEqual(next.applyMainCopies(() => {
    throw new Error('fusión rota');
  }), { applied: [], kept: [], dropped: [], failed: ['doc-a', 'doc-c'] });
  assert.ok(fs.existsSync(recordFile(f)));
  assert.ok(f.logs.some((m) => m.includes('doc-a: la copia de main guardada no se puede leer')));
  assert.ok(f.logs.some((m) => m.includes('doc-c: no se pudo aplicar su copia de main guardada (fusión rota)')));
  assert.deepEqual(next.applyMainCopies(pullMerge), { applied: ['doc-c'], kept: [], dropped: [], failed: ['doc-a'] });
  assert.equal(next.store!.peek('doc-c')?.topic, 'Lima EDITADA EN PAGES');
  assert.ok(fs.existsSync(path.join(dir, `${encodeURIComponent('doc-a')}.json`)), 'the unreadable copy stays');
});

test('G02 (review 3): a copy the repair boot could not merge (writes paused) goes in when writes resume, before the first write; until then a push carries main\'s copy', () => {
  const { f, c1, live } = pausedRepairBoot();
  assert.ok(f.logs.some((m) => m.includes('doc-c: escrituras en pausa: su copia de main guardada se fusionará al reanudarlas')));
  // While it waits, a push (none runs while paused) would carry main's copy of doc-c, never the store's older one.
  const held = live.pushListFor(live.readClones(), c1.list).list.find((d) => d.id === 'doc-c');
  assert.equal(held.topic, 'Lima EDITADA EN PAGES');
  // The owner resumes writes and an agent saves another doc: the kept copy goes in first, as a pull of P1.
  f.setConfig({ docStore: 'on' });
  f.advance(MIN);
  macWrite(f, live, 'doc-a', { title: 'Escritura tras reanudar' });
  const c = live.store!.peek('doc-c')!;
  assert.equal(c.topic, 'Lima EDITADA EN PAGES', 'merged before the first write after the unpause');
  assert.equal(c.pinnedComment, 'Comentario desde Pages');
  assert.equal(fs.existsSync(recordFile(f)), false, 'the kept copy is gone once merged');
  assert.deepEqual(live.store!.history('doc-c', { limit: 1 })[0].origin, { kind: 'github-pages', actor: 'server:github-pull', commit: 'P1' });
  // The push that write schedules starts from the Mac's own head (I6: nothing merged back) and carries the Pages values.
  const c2 = macPush(live, c1, 2);
  const pushedC = c2.list.find((d) => d.id === 'doc-c');
  assert.equal(pushedC.topic, 'Lima EDITADA EN PAGES');
  assert.equal(pushedC.pinnedComment, 'Comentario desde Pages');
  assert.equal(c2.list.find((d) => d.id === 'doc-a').title, 'Escritura tras reanudar');
});

test('G02 (review 3): after a paused repair boot, the first write once writes resume can be to the repaired doc itself: it lands on main\'s merged copy', () => {
  const { f, c1, live } = pausedRepairBoot();
  f.setConfig({ docStore: 'on' });
  f.advance(MIN);
  macWrite(f, live, 'doc-c', { title: 'Primera escritura tras reanudar' });
  const c = live.store!.peek('doc-c')!;
  assert.equal(c.topic, 'Lima EDITADA EN PAGES', 'the Pages topic survives the first write (the old copy never wins by LWW)');
  assert.equal(c.pinnedComment, 'Comentario desde Pages');
  assert.equal(c.title, 'Primera escritura tras reanudar');
  assert.equal(fs.existsSync(recordFile(f)), false);
  const pushedC = macPush(live, c1, 2).list.find((d) => d.id === 'doc-c');
  assert.equal(pushedC.topic, 'Lima EDITADA EN PAGES');
  assert.equal(pushedC.title, 'Primera escritura tras reanudar');
});

test('G02 (review of the final fix): a read never merges a kept copy; while degraded only a write retries it, so polls and gates add nothing to not-saved', () => {
  const { f, live } = pausedRepairBoot();
  f.setConfig({ docStore: 'on' });
  f.advance(MIN);
  const seq0 = live.seq();
  live.status(); // GET /api/status
  assert.equal(live.store!.peek('doc-c')?.topic, 'Lima', 'a read merges nothing');
  assert.equal(live.seq(), seq0);
  assert.ok(fs.existsSync(recordFile(f)));
  const journal = `${path.sep}journal${path.sep}`;
  setFsFaultInjector((op, p) => {
    if (op === 'append' && p.includes(journal)) throw eio(p);
  });
  try {
    // A write retries the copy first (its own commit is attempted the same way): both fail and the store degrades.
    const list = live.readClones();
    list.find((d) => d.id === 'doc-a').title = 'Escritura con el disco fallando';
    assert.equal(live.write(list), null);
    assert.ok(live.store!.degraded, 'the store is degraded');
    const ring0 = live.notSaved().entries().length;
    // Polls and gates while degraded: no retry, so nothing more in not-saved and no merge.
    for (let i = 0; i < 3; i++) {
      live.status();
      live.writesAccepted();
      live.docsCanWrite();
    }
    assert.equal(live.notSaved().entries().length, ring0, 'no not-saved entry per poll or gate');
    assert.equal(live.store!.peek('doc-c')?.topic, 'Lima');
    // A restore (docRoutes) or any write still retries first while degraded, so it never lands before main's copy.
    // The retry is attempted: its refused merge write lands in not-saved (the log line is only written once).
    live.applyWritesFlag({ mainCopies: 'write' });
    assert.ok(live.notSaved().entries().length > ring0, 'a write retries the kept copy while degraded');
    assert.equal(live.notSaved().entries().at(-1)?.docId, 'doc-c', "the new not-saved entry is the kept copy's merge");
    assert.equal(live.store!.peek('doc-c')?.topic, 'Lima', 'a refused retry changes nothing in the store');
    assert.ok(fs.existsSync(recordFile(f)), 'the copy stays while it cannot be saved');
  } finally {
    setFsFaultInjector(null);
  }
  // The disk is back: the next write merges main's copy first.
  f.advance(MIN);
  macWrite(f, live, 'doc-c', { title: 'Primera escritura con el disco bien' });
  const c = live.store!.peek('doc-c')!;
  assert.equal(c.topic, 'Lima EDITADA EN PAGES', 'the Pages topic survives the first write after the disk is back');
  assert.equal(c.title, 'Primera escritura con el disco bien');
  assert.equal(fs.existsSync(recordFile(f)), false);
});

test('G02 (review 3): a copy whose merge write the repair boot could not save is merged by the next push attempt; until then the pushes carry main\'s copy, never the store\'s', () => {
  const { f, c1 } = episodeThenRepair();
  f.advance(MIN);
  const live = f.make();
  live.bootSync();
  // The journal refuses appends during the boot's merge (the store degrades): the copy stays.
  const journal = `${path.sep}journal${path.sep}`;
  setFsFaultInjector((op, p) => {
    if (op === 'append' && p.includes(journal)) throw eio(p);
  });
  let c2: Head;
  try {
    assert.deepEqual(live.applyMainCopies(pullMerge), { applied: [], kept: [], dropped: [], failed: ['doc-c'] });
    assert.ok(f.logs.some((m) => m.includes('doc-c: no se pudo guardar su copia de main guardada (commit P1)')));
    // A push while it still cannot be saved: its retry fails again (logged once), and the push holds main's copy.
    f.advance(MIN);
    c2 = macPush(live, c1, 2);
    assert.equal(c2.list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES', 'main keeps the Pages edit');
    assert.equal(c2.list.find((d) => d.id === 'doc-c').pinnedComment, 'Comentario desde Pages');
    assert.equal(f.logs.filter((m) => m.includes('doc-c: no se pudo guardar su copia de main guardada')).length, 1);
    assert.equal(f.logs.filter((m) => m.includes('doc-c: su copia de main guardada aún no se ha fusionado')).length, 1);
    // The held copy is the newer of main's current one and the kept one.
    const newer = { ...c1.list.find((d) => d.id === 'doc-c'), topic: 'Lima otra vez en Pages', updatedAt: '2026-12-14T21:00:00.000Z' };
    const others = c1.list.filter((d) => d.id !== 'doc-c');
    assert.equal(live.pushListFor(live.readClones(), [...others, newer]).list.find((d) => d.id === 'doc-c').topic, 'Lima otra vez en Pages');
    const older = { ...newer, topic: 'Lima vieja en main', updatedAt: '2026-12-11T00:00:00.000Z' };
    assert.equal(live.pushListFor(live.readClones(), [...others, older]).list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES');
    assert.equal(live.pushListFor(live.readClones(), null).list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES');
    assert.equal(live.store!.peek('doc-c')?.topic, 'Lima');
  } finally {
    setFsFaultInjector(null);
  }
  // The disk is back: the next push attempt merges the copy before it reads the list.
  f.advance(MIN);
  const c3 = macPush(live, c2!, 3);
  assert.equal(live.store!.peek('doc-c')?.topic, 'Lima EDITADA EN PAGES');
  assert.equal(fs.existsSync(recordFile(f)), false);
  assert.equal(c3.list.find((d) => d.id === 'doc-c').topic, 'Lima EDITADA EN PAGES');
  assert.deepEqual(live.store!.history('doc-c', { limit: 1 })[0].origin, { kind: 'github-pages', actor: 'server:github-pull', commit: 'P1' });
  assert.ok(f.logs.some((m) => m.includes('doc-c vuelve a estar disponible: se fusionó su copia de main guardada (commit P1')));
});

test('G02 (review 3): a copy kept by a store retired since (§21 step 7 without main-copies/) is dropped at the new store\'s first boot, never merged or pushed', () => {
  const { f, live } = unavailableDocC();
  assert.equal(macPull(live, pagesHead(live)), true);
  assert.ok(fs.existsSync(recordFile(f)));
  // The retire step moves meta.json, meta.json.bak, docs/, journal/ and blobs/ (and data/live to foreign/), not the copy.
  f.advance(MIN);
  const retired = path.join(f.storeDir, `retired-${f.clock.t}`);
  fs.mkdirSync(retired);
  for (const name of ['meta.json', 'meta.json.bak', 'docs', 'journal', 'blobs']) {
    const p = path.join(f.storeDir, name);
    if (fs.existsSync(p)) fs.renameSync(p, path.join(retired, name));
  }
  fs.mkdirSync(path.join(f.storeRoot, 'foreign'), { recursive: true });
  fs.renameSync(path.dirname(f.liveFile), path.join(f.storeRoot, 'foreign', `live-${f.clock.t}`));
  // Re-landing: a real first boot from the tracked file.
  f.advance(MIN);
  const relanded = f.make();
  assert.equal(relanded.bootSync().outcome, 'on');
  assert.equal(relanded.store!.getMeta()!.firstBootAt, f.clock.t);
  assert.ok(fs.existsSync(recordFile(f)), 'the retired store\'s copy is still on disk');
  // Never held by a push, never merged: dropped and logged.
  assert.equal(relanded.pushListFor(relanded.readClones(), null).list.find((d) => d.id === 'doc-c').topic, 'Lima');
  assert.deepEqual(relanded.applyMainCopies(pullMerge), { applied: [], kept: [], dropped: ['doc-c'], failed: [] });
  assert.equal(fs.existsSync(recordFile(f)), false);
  assert.equal(relanded.store!.peek('doc-c')?.topic, 'Lima');
  assert.ok(f.logs.some((m) => m.includes('doc-c: se descarta su copia de main guardada el') && m.includes('almacén retirado')));
});

test('MainCopies: file names round-trip any doc id; temps of record files are sweep targets, nothing else is', () => {
  const t = MainCopies.tempSweepTarget('/x/doc-store');
  assert.equal(t.dir, path.join('/x/doc-store', MAIN_COPIES_DIR));
  assert.equal(t.writerPid('doc-c.json.tmp.4242.1702.3'), 4242);
  assert.equal(t.writerPid('doc-c.json.tmp.4242'), 4242);
  assert.equal(t.writerPid('doc-c.json'), null);
  assert.equal(t.writerPid('notes.txt.tmp.4242'), null);
  const root = tempDir('huellas-main-copies-');
  setNoSyncRoot(root);
  const mc = new MainCopies(root, { now: () => Date.parse(PAGES_AT) });
  const odd = 'raro/../%20 ü.tmp.1';
  assert.equal(mc.save(odd, { id: odd, updatedAt: PAGES_AT }, { commit: 'c', blob: 'b' }), 'saved');
  assert.deepEqual(mc.ids(), [odd]);
  assert.equal(mc.entries()[0].record?.docId, odd);
  mc.remove(odd);
  assert.deepEqual(mc.ids(), []);
});
