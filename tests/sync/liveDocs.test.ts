import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setFsFaultInjector, enospcError } from '../../server/docStore/fsx.ts';
import { DocStore, installShutdownFlush, trackedFilesLookReverted } from '../../server/docStore/store.ts';
import type { OwnerProbes } from '../../server/docStore/owner.ts';
import { shadowBootAfter } from '../../server/docStore/liveDocs.ts';
import { fixture, sampleDocs, until } from './liveDocsKit.ts';

function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function foreignFiles(f: { storeRoot: string }) {
  try {
    return fs.readdirSync(path.join(f.storeRoot, 'foreign'));
  } catch {
    return [];
  }
}

function alertKinds(live: { alerts(): ReadonlyArray<{ kind: string }> }) {
  return live.alerts().map((a) => a.kind);
}

/** An `on` period: first boot, one change of doc-a, flush; returns the meta after it. */
function onPeriod(f: ReturnType<typeof fixture>) {
  f.setConfig({ docStore: 'on' });
  const live = f.make();
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'on');
  const list = live.readClones();
  list.find((d) => d.id === 'doc-a').topic = 'Roma antigua';
  assert.ok(live.write(list));
  live.store!.flushSync();
  return { live, meta: f.readMeta() };
}

test('legacy: the store was never on and the mode is off → the tracked file, exactly as today', () => {
  const f = fixture();
  const live = f.make();
  assert.equal(live.initialDocsFile(), f.trackedFile);
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'legacy');
  assert.equal(boot.docsFile, f.trackedFile);
  assert.equal(boot.exit, undefined);
  assert.equal(live.legacyWritesTrackedFiles(), true);
  assert.equal(live.storeOn, false);
  assert.equal(fs.existsSync(path.join(f.storeDir, 'meta.json')), false);
  assert.equal(fs.existsSync(f.liveFile), false);
  const st = live.status() as any;
  assert.equal(st.outcome, 'legacy');
  assert.equal(st.mode, 'off');
  assert.equal(st.codePhase, 'p1.3');
  assert.equal(st.storeEverOn, false);
  // Legacy writers keep working on the tracked file.
  assert.equal(live.docsCanWrite(), true);
  assert.equal(live.writesAccepted(), true);
  assert.equal(live.readClones().length, 3);
});

test('compare: never on → the tracked file; nothing is written into doc-store at boot', () => {
  const f = fixture({ config: { docStore: 'compare' } });
  const live = f.make();
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'compare');
  assert.equal(boot.docsFile, f.trackedFile);
  assert.equal(live.legacyWritesTrackedFiles(), true);
  assert.deepEqual(fs.readdirSync(f.storeDir), [], 'no meta.json, no OWNER.json: compare takes its lock after listen');
});

test('first boot in on: seeded from the tracked file; data/live and meta.json created; the tracked files never written', async () => {
  const f = fixture({ config: { docStore: 'on' } });
  const trackedBefore = fs.readFileSync(f.trackedFile, 'utf8');
  const mirrorBefore = fs.readFileSync(f.mirrorFile, 'utf8');
  const live = f.make();
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'on');
  assert.equal(boot.docsFile, f.liveFile);
  assert.equal(boot.report?.firstBoot, true);
  assert.equal(live.storeOn, true);
  assert.equal(live.legacyWritesTrackedFiles(), false);
  assert.ok(fs.existsSync(path.join(f.storeDir, 'meta.json')));
  assert.equal(readJson(f.liveFile).length, 3);
  assert.deepEqual(
    live.readClones().map((d) => d.id),
    ['doc-a', 'doc-b', 'doc-c']
  );
  // The named first-boot backup (sync), then the boot backup (async, the state before any write).
  const backups = f.backups();
  assert.ok(backups.list().some((b) => b.label === 'primer-arranque-almacen'));
  await until(() => backups.list().some((b) => b.label === 'boot'));
  // A write in `on` never touches the tracked file or its mirror (R50).
  const list = live.readClones();
  list[0].topic = 'Roma 2';
  assert.ok(live.write(list));
  live.store!.flushSync();
  assert.equal(fs.readFileSync(f.trackedFile, 'utf8'), trackedBefore);
  assert.equal(fs.readFileSync(f.mirrorFile, 'utf8'), mirrorBefore);
  assert.equal(readJson(f.liveFile).find((d: any) => d.id === 'doc-a').topic, 'Roma 2');
});

test('R96: a first boot with P0/P1.2 leftovers in doc-store (tombstones, processed commands, OWNER.json, shadow/) imports the legacy file', () => {
  const f = fixture({ config: { docStore: 'on' }, isMainCheckout: true });
  const tombs = f.tombstones();
  assert.ok(tombs.add({ id: 'doc-c', title: 'Video C', by: 'mac' }));
  fs.writeFileSync(path.join(f.storeDir, 'processed-commands.json'), JSON.stringify(['cmd-1']));
  fs.writeFileSync(
    path.join(f.storeDir, 'OWNER.json'),
    JSON.stringify({ checkoutPath: f.checkout, pid: 999_999, procStartTime: 'x', bootSessionUuid: 'y', startedAt: f.clock.t - 1000, storeVersion: 1 })
  );
  fs.mkdirSync(path.join(f.storeDir, 'shadow'), { recursive: true });
  fs.writeFileSync(path.join(f.storeDir, 'shadow', 'compare-2026-12-12.jsonl'), `${JSON.stringify({ at: '2026-12-12T10:00:00.000Z', event: 'boot', docs: 3 })}\n`);
  const probes: OwnerProbes = { pidAlive: () => false, procStartTime: () => 'T', bootSessionUuid: () => 'B', commandLine: () => 'node server.ts' };
  const live = f.make({ ownerProbes: probes });
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'on');
  assert.deepEqual(
    live.readClones().map((d) => d.id),
    ['doc-a', 'doc-b'],
    'the tombstoned doc stays deleted'
  );
  const owner = readJson(path.join(f.storeDir, 'OWNER.json'));
  assert.equal(owner.pid, process.pid, 'the dead owner was taken over');
  assert.equal(owner.codePhase, 'p1.3');
});

test('seed refused: nothing is written, legacy stays on the tracked file, the owner is told', () => {
  const docs = sampleDocs();
  docs.push({ ...docs[0] }); // a repeated id
  const f = fixture({ docs, config: { docStore: 'on' } });
  const live = f.make();
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'legacy-seed-refused');
  assert.equal(boot.docsFile, f.trackedFile);
  assert.equal(live.legacyWritesTrackedFiles(), true);
  assert.ok(alertKinds(live).includes('seed-refused'));
  assert.match(live.alerts()[0].message, /id repetido: doc-a/);
  assert.equal(fs.existsSync(path.join(f.storeDir, 'meta.json')), false);
  assert.equal(fs.existsSync(f.liveFile), false);
  assert.equal(f.backups().list().length, 0, 'a refused seed writes no backup');
});

test('J5: a first boot failing before meta.json moves its data/live aside; legacy writes the tracked file; the next first boot seeds it', () => {
  const f = fixture({ config: { docStore: 'on' } });
  setFsFaultInjector((op, p) => {
    if (op === 'append' && p.includes(`${path.sep}journal${path.sep}`)) throw enospcError(p);
  });
  let boot;
  let live;
  try {
    live = f.make();
    boot = live.bootSync();
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(boot.outcome, 'legacy-boot-failed');
  assert.equal(boot.docsFile, f.trackedFile);
  assert.ok(alertKinds(live).includes('boot-failed'));
  assert.doesNotMatch(live.alerts()[0].message, /almacén: falló el primer arranque/, 'the prefix is not repeated');
  assert.equal(fs.existsSync(path.join(f.storeDir, 'meta.json')), false);
  assert.equal(fs.existsSync(path.join(f.storeDir, 'meta.json.bak')), false);
  assert.equal(fs.existsSync(f.liveFile), false, 'no data/live is left behind as a seed');
  // Legacy writes the tracked file meanwhile (a newer topic).
  const docs = sampleDocs();
  docs[0].topic = 'Roma (escrito en modo antiguo)';
  docs[0].updatedAt = '2026-12-13T09:00:00.000Z';
  f.writeTracked(docs);
  f.advance(60_000);
  const live2 = f.make();
  const boot2 = live2.bootSync();
  assert.equal(boot2.outcome, 'on');
  assert.equal(live2.readClones().find((d) => d.id === 'doc-a').topic, 'Roma (escrito en modo antiguo)');
});

test('J1: a throw after store.boot() returned is fallback (meta.json exists), with data/live rebuilt; bootSync never throws', () => {
  const f = fixture({ config: { docStore: 'on' } });
  class BrokenAfterBoot extends DocStore {
    projectionText(): string {
      if (this.isReady()) throw new Error('fallo después del arranque');
      return super.projectionText();
    }
  }
  const live = f.make({ storeFactory: (o) => new BrokenAfterBoot({ ...o, checkpointOptions: { sleep: () => {}, retryDelayMs: 0 } }) });
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'fallback');
  assert.equal(boot.docsFile, f.liveFile);
  assert.equal(live.storeOn, false);
  assert.equal(live.readOnly, false, 'exportLive worked: a recorded legacy base');
  assert.ok(alertKinds(live).includes('fallback'));
  const meta = f.readMeta();
  assert.equal(meta.lastWriter, 'legacy');
  assert.ok(meta.legacyBase);
  assert.ok(boot.legacyRevisionFloor! > meta.seq);
  assert.equal(live.legacyWritesTrackedFiles(), false);
});

test('J25/R96 boot wrapper: a throwing store.boot() on an existing store gives fallback; bootSync never throws', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  class Throwing extends DocStore {
    boot(): never {
      throw new Error('boom at boot');
    }
  }
  const live = f.make({ storeFactory: (o) => new Throwing(o) });
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'fallback');
  assert.equal(boot.docsFile, f.liveFile);
  assert.match(String((live.status() as any).error), /boom at boot/);
  // The legacy reader serves the rebuilt data/live, with the on-period edit.
  assert.equal(readJson(f.liveFile).find((d: any) => d.id === 'doc-a').topic, 'Roma antigua');
  assert.equal(live.docsCanWrite(), true);
});

test('normal boot in on: the store reopens (no first boot) and the status says so', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  const live = f.make();
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'on');
  assert.equal(boot.report?.firstBoot, false);
  assert.equal(live.readClones().find((d) => d.id === 'doc-a').topic, 'Roma antigua');
  const st = live.status() as any;
  assert.equal(st.outcome, 'on');
  assert.equal(st.mode, 'on');
  assert.equal(st.storeEverOn, true);
  assert.equal(st.firstBoot, false);
  assert.equal(st.readOnly, false);
  assert.equal(typeof st.seq, 'number');
  assert.deepEqual(st.unavailable, []);
  assert.ok(st.counters && st.github && st.notSaved);
  assert.deepEqual(live.syncStatus(), { protocol: 1, flags: { docStore: 'on', storeWrites: 'on', githubPush: true } });
});

test('J17: once the store has been on, an absent key, an absent sync object or a torn config keeps on and alerts', () => {
  const f = fixture();
  onPeriod(f);
  for (const cfg of ['{"sync":{}}', '{"geminiKey":"x"}', '{"sync":{"docStore":"o']) {
    f.advance(60_000);
    f.setConfig(cfg);
    const live = f.make();
    const boot = live.bootSync();
    assert.equal(boot.outcome, 'on', cfg);
    assert.ok(alertKinds(live).includes('config-unreadable'), cfg);
    assert.match(live.alerts()[0].message, /el almacén sigue encendido/);
    assert.ok(!live.alerts()[0].message.includes('geminiKey'), 'the config text is never quoted');
  }
});

test('compare after on is off: data/live rebuilt by exportLive, the tracked file untouched, the revision floor above seq', () => {
  const f = fixture();
  const { meta: before } = onPeriod(f);
  f.advance(60_000);
  f.setConfig({ docStore: 'compare' });
  const tracked = fs.readFileSync(f.trackedFile, 'utf8');
  const live = f.make();
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'off');
  assert.equal(boot.docsFile, f.liveFile);
  assert.ok(f.logs.some((m) => m.includes('compare después de on se trata como off')));
  assert.equal(live.legacyWritesTrackedFiles(), false);
  assert.equal(fs.readFileSync(f.trackedFile, 'utf8'), tracked);
  const meta = f.readMeta();
  assert.equal(meta.lastWriter, 'legacy');
  assert.deepEqual(meta.legacyBase.hash, meta.projectionHashes[0].hash);
  assert.ok(boot.legacyRevisionFloor! >= before.seq + 1);
  assert.ok(boot.legacyRevisionFloor! >= f.clock.t);
});

test('off: legacy writes on data/live are marked, and the next on boot imports them three-way', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  f.setConfig({ docStore: 'off' });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'off');
  assert.equal(live.legacyWriteRefusal(), null);
  // What legacyWriteDocumentaries does in off: write DOCS_FILE (= data/live), then noteLegacyWrite.
  const list = readJson(f.liveFile);
  list.find((d: any) => d.id === 'doc-b').topic = 'Paris (modo antiguo)';
  fs.writeFileSync(f.liveFile, JSON.stringify(list, null, 2));
  f.advance(1000);
  live.noteLegacyWrite();
  assert.equal(f.readMeta().lastWriteAt, f.clock.t);
  f.advance(60_000);
  f.setConfig({ docStore: 'on' });
  const live2 = f.make();
  const boot2 = live2.bootSync();
  assert.equal(boot2.outcome, 'on');
  assert.equal(boot2.report?.projection, 'imported');
  assert.equal(live2.readClones().find((d) => d.id === 'doc-b').topic, 'Paris (modo antiguo)');
  assert.equal(live2.readClones().find((d) => d.id === 'doc-a').topic, 'Roma antigua');
});

test('an off boot never overwrites edits without a foreign/ copy: legacy edits are kept, a hand edit is copied first', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  f.setConfig({ docStore: 'off' });
  const a = f.make();
  assert.equal(a.bootSync().outcome, 'off');
  const edited = readJson(f.liveFile);
  edited[0].topic = 'editado en modo antiguo';
  fs.writeFileSync(f.liveFile, JSON.stringify(edited, null, 2));
  a.noteLegacyWrite();
  f.advance(60_000);
  const b = f.make();
  assert.equal(b.bootSync().outcome, 'off');
  assert.equal(readJson(f.liveFile)[0].topic, 'editado en modo antiguo', 'a second off boot keeps the legacy edits');
  // A store period, then a hand edit with no legacy base: the off boot keeps a copy before rebuilding.
  f.advance(60_000);
  f.setConfig({ docStore: 'on' });
  const c = f.make();
  assert.equal(c.bootSync().outcome, 'on');
  c.store!.flushSync();
  fs.writeFileSync(f.liveFile, '[{"id":"doc-a","title":"a mano"}]');
  f.advance(60_000);
  f.setConfig({ docStore: 'off' });
  const d = f.make();
  assert.equal(d.bootSync().outcome, 'off');
  assert.ok(foreignFiles(f).some((n) => n.startsWith('antes-de-exportar')), foreignFiles(f).join(','));
  assert.equal(readJson(f.liveFile).length, 3);
});

test('J3: meta.json unreadable → the .bak is used (alert); both unreadable → read-only fallback that still boots', () => {
  for (const mode of ['on', 'off'] as const) {
    const f = fixture();
    onPeriod(f);
    f.advance(60_000);
    f.setConfig({ docStore: mode });
    fs.writeFileSync(path.join(f.storeDir, 'meta.json'), '{"seq": 12, "torn');
    const live = f.make();
    const boot = live.bootSync();
    assert.equal(boot.outcome, mode, `${mode}: the .bak opens the store`);
    assert.ok(alertKinds(live).includes('meta-bak'), mode);
    assert.equal(f.readMeta().seq > 0, true, 'meta.json was rewritten from the .bak');
    // Both unreadable.
    f.advance(60_000);
    fs.writeFileSync(path.join(f.storeDir, 'meta.json'), 'x');
    fs.writeFileSync(path.join(f.storeDir, 'meta.json.bak'), 'y');
    const ro = f.make();
    const roBoot = ro.bootSync();
    assert.equal(roBoot.outcome, 'fallback', mode);
    assert.equal(roBoot.docsFile, f.liveFile);
    assert.equal(ro.readOnly, true);
    assert.deepEqual(ro.legacyWriteRefusal(), { reason: 'store-unreadable' });
    assert.equal(ro.docsCanWrite(), false);
    assert.equal(ro.writesAccepted(), false);
    assert.ok(alertKinds(ro).includes('store-read-only'));
    assert.ok(ro.readClones().length > 0, 'reads still work');
  }
});

test('J3: in the fallback row a corrupt meta.json is read from the .bak too', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  fs.writeFileSync(path.join(f.storeDir, 'meta.json'), '{not json');
  class Throwing extends DocStore {
    boot(): never {
      throw new Error('boom');
    }
  }
  const live = f.make({ storeFactory: (o) => new Throwing(o) });
  const boot = live.bootSync();
  assert.equal(boot.outcome, 'fallback');
  assert.equal(live.readOnly, false);
  assert.ok(alertKinds(live).includes('meta-bak'));
  assert.equal(f.readMeta().lastWriter, 'legacy');
});

test('J3: exportLive ENOSPC with data/live in the ring → legacy base adopted; the next on boot imports three-way', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  f.setConfig({ docStore: 'off' });
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p === f.liveFile) throw enospcError(p);
  });
  let live;
  let boot;
  try {
    live = f.make();
    boot = live.bootSync();
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(boot.outcome, 'off');
  assert.equal(live.readOnly, false);
  const meta = f.readMeta();
  assert.equal(meta.lastWriter, 'legacy');
  assert.ok(meta.legacyBase, 'data/live was a ring projection: it became the base');
  const list = readJson(f.liveFile);
  list.find((d: any) => d.id === 'doc-c').topic = 'Lima (modo antiguo)';
  fs.writeFileSync(f.liveFile, JSON.stringify(list, null, 2));
  live.noteLegacyWrite();
  f.advance(60_000);
  f.setConfig({ docStore: 'on' });
  const live2 = f.make();
  const boot2 = live2.bootSync();
  assert.equal(boot2.outcome, 'on');
  assert.equal(boot2.report?.projection, 'imported');
  assert.equal(live2.readClones().find((d) => d.id === 'doc-c').topic, 'Lima (modo antiguo)');
});

test('J3: exportLive ENOSPC with a data/live the store never wrote → read-only; writes refused; retried every minute', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  fs.writeFileSync(f.liveFile, JSON.stringify(sampleDocs(), null, 2)); // not a ring projection (no revs)
  f.setConfig({ docStore: 'off' });
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p === f.liveFile) throw enospcError(p);
  });
  let live;
  let boot;
  try {
    live = f.make();
    boot = live.bootSync();
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(boot.outcome, 'fallback');
  assert.equal(live.readOnly, true);
  assert.deepEqual(live.legacyWriteRefusal(), { reason: 'store-unreadable' });
  assert.ok(alertKinds(live).includes('store-read-only'));
  // noteLegacyWrite never marks anything while read-only.
  live.noteLegacyWrite();
  assert.equal(f.readMeta().lastWriter, 'store');
  // Space is back: the minute check exports and the process becomes a normal off.
  live.runMinuteChecks();
  assert.equal(live.readOnly, false);
  assert.equal(live.outcome, 'off');
  assert.equal(f.readMeta().lastWriter, 'legacy');
  assert.ok(foreignFiles(f).some((n) => n.startsWith('antes-de-exportar')), 'the unknown data/live was kept first');
});

test('J1: tracked file and mirror rewritten by reverted code → legacy-reverted in on, off and compare, serving the tracked file', () => {
  for (const mode of ['on', 'off', 'compare'] as const) {
    const f = fixture();
    const { meta } = onPeriod(f);
    // What pre-P1.3 code leaves: both tracked files written after the store's last write, with a new blob.
    const docs = sampleDocs();
    docs[0].topic = `escrito por el código revertido (${mode})`;
    f.writeTracked(docs, { mtimeMs: meta.lastWriteAt + 120_000 });
    f.advance(300_000);
    f.setConfig({ docStore: mode });
    const live = f.make();
    const boot = live.bootSync();
    assert.equal(boot.outcome, 'legacy-reverted', mode);
    assert.equal(boot.docsFile, f.trackedFile);
    assert.equal(live.legacyWritesTrackedFiles(), true);
    assert.equal(live.storeOn, false);
    assert.ok(alertKinds(live).includes('code-reverted'), mode);
    const copies = foreignFiles(f);
    assert.ok(copies.some((n) => n.startsWith('live-codigo-revertido')), copies.join(','));
    assert.ok(copies.some((n) => n.startsWith('archivo-repo-codigo-revertido')), copies.join(','));
    assert.equal(f.readMeta().lastWriter, 'store', 'no exportLive, no markLegacyWrite');
    live.noteLegacyWrite();
    assert.equal(f.readMeta().lastWriter, 'store');
    // A second boot copies nothing new (sha-deduped).
    f.advance(60_000);
    const again = f.make();
    assert.equal(again.bootSync().outcome, 'legacy-reverted');
    assert.equal(foreignFiles(f).length, copies.length);
  }
});

test('J1 (b): a later compare-shadow boot line, or a P1.2-style OWNER.json, also means reverted code', () => {
  {
    const f = fixture();
    const { meta } = onPeriod(f);
    fs.mkdirSync(path.join(f.storeDir, 'shadow'), { recursive: true });
    const at = new Date(meta.lastWriteAt + 60_000);
    fs.writeFileSync(
      path.join(f.storeDir, 'shadow', `compare-${at.toISOString().slice(0, 10)}.jsonl`),
      `${JSON.stringify({ at: at.toISOString(), event: 'boot', docs: 3 })}\n`
    );
    assert.equal(shadowBootAfter(f.storeDir, meta.lastWriteAt), true);
    assert.equal(shadowBootAfter(f.storeDir, meta.lastWriteAt + 120_000), false);
    f.advance(300_000);
    const live = f.make();
    assert.equal(live.bootSync().outcome, 'legacy-reverted');
  }
  {
    const f = fixture({ isMainCheckout: true });
    const probes: OwnerProbes = { pidAlive: () => false, procStartTime: () => 'T', bootSessionUuid: () => 'B', commandLine: () => null };
    f.setConfig({ docStore: 'on' });
    const first = f.make({ ownerProbes: probes });
    assert.equal(first.bootSync().outcome, 'on');
    first.store!.flushSync();
    const meta = f.readMeta();
    // A P1.2 server booted later and died without releasing OWNER.json: no codePhase.
    fs.writeFileSync(
      path.join(f.storeDir, 'OWNER.json'),
      JSON.stringify({ checkoutPath: f.checkout, pid: 999_998, procStartTime: 'x', bootSessionUuid: 'y', startedAt: meta.lastWriteAt + 60_000, storeVersion: 1 })
    );
    f.advance(300_000);
    const live = f.make({ ownerProbes: probes });
    assert.equal(live.bootSync().outcome, 'legacy-reverted');
  }
});

test('J1: a lone edit of one tracked file is not a revert: the store opens and quarantines it once', () => {
  const f = fixture();
  const { meta } = onPeriod(f);
  fs.writeFileSync(f.mirrorFile, '[{"id":"doc-a","title":"editado por un agente"}]');
  const t = new Date(meta.lastWriteAt + 120_000);
  fs.utimesSync(f.mirrorFile, t, t);
  f.advance(300_000);
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  live.afterListen();
  for (let i = 0; i < 3; i++) {
    live.runTwoSecondChecks();
    f.advance(11_000);
    live.runTwoSecondChecks();
  }
  assert.equal(live.alerts().filter((a) => a.kind === 'tracked-file-quarantined').length, 1);
  assert.equal(foreignFiles(f).filter((n) => n.startsWith('repo-docs-data-documentaries-json')).length, 1, foreignFiles(f).join(','));
  assert.equal(live.readClones().find((d) => d.id === 'doc-a').title, 'Video A', 'never made live');
});

test('J27/J28: afterListen builds the index off the boot; an index still not ready after 5 minutes is an alert', async () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  assert.equal(live.store!.index.ready, false, 'never built before listen');
  live.afterListen();
  await until(() => live.store!.index.ready);
  live.runIndexCheck();
  assert.deepEqual(alertKinds(live), []);
  assert.equal((live.status() as any).indexReady, true);
  // A build that fails (e.g. a RangeError on a huge journal) leaves the index not ready: alert and indexError.
  const g = fixture({ config: { docStore: 'on' } });
  class NoIndex extends DocStore {
    buildIndexAsync(): Promise<void> {
      this.index.error = 'Maximum call stack size exceeded';
      return Promise.resolve();
    }
  }
  const broken = g.make({ storeFactory: (o) => new NoIndex({ ...o, checkpointOptions: { sleep: () => {}, retryDelayMs: 0 } }) });
  assert.equal(broken.bootSync().outcome, 'on');
  broken.afterListen();
  broken.runIndexCheck();
  assert.ok(alertKinds(broken).includes('index-unavailable'));
  assert.equal(broken.alerts().at(-1)!.message, 'índice del diario no disponible');
  assert.equal((broken.status() as any).indexError, 'Maximum call stack size exceeded');
  assert.ok(g.logs.some((m) => m.includes('índice del diario: Maximum call stack size exceeded')));
});

test('J4: while degraded, the minute check probes the journal and clears degraded without waiting for a save', () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  const list = live.readClones();
  list[0].topic = 'escrito con el disco con fallos';
  setFsFaultInjector((op, p) => {
    if (op === 'append' && p.includes(`${path.sep}journal${path.sep}`)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  });
  try {
    assert.equal(live.write(list), null);
    live.runMinuteChecks();
    assert.ok(live.store!.degraded, 'still failing: still degraded');
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(live.writesAccepted(), false);
  live.runMinuteChecks();
  assert.equal(live.store!.degraded, '');
  assert.equal(live.writesAccepted(), true);
});

test('afterListen asks the store to journal pending deletes only while writes are accepted (§10)', () => {
  for (const paused of [false, true]) {
    const f = fixture({ config: paused ? { docStore: 'on', storeWrites: 'paused' } : { docStore: 'on' } });
    let calls = 0;
    class Spy extends DocStore {
      journalPendingDeletes(ctx?: Parameters<DocStore['journalPendingDeletes']>[0]): number {
        calls++;
        return super.journalPendingDeletes(ctx);
      }
    }
    const live = f.make({ storeFactory: (o) => new Spy({ ...o, checkpointOptions: { sleep: () => {}, retryDelayMs: 0 } }) });
    assert.equal(live.bootSync().outcome, 'on');
    const before = calls;
    live.afterListen();
    assert.equal(calls - before, paused ? 0 : 1, paused ? 'paused' : 'accepted');
  }
  // A delete made while paused is hidden at once and survives a restart (its content is kept for an undelete).
  const g = fixture({ config: { docStore: 'on', storeWrites: 'paused' } });
  const a = g.make();
  assert.equal(a.bootSync().outcome, 'on');
  assert.equal(a.deleteDoc('doc-c', { by: 'mac' }).httpStatus, 200);
  a.store!.flushSync();
  g.advance(60_000);
  g.setConfig({ docStore: 'on' });
  const b = g.make();
  assert.equal(b.bootSync().outcome, 'on');
  b.afterListen();
  assert.equal(b.peekAll().some((d) => d.id === 'doc-c'), false, 'still hidden by its tombstone');
  const u = b.undeleteDoc('doc-c');
  assert.equal(u.httpStatus, 200);
  assert.equal(b.readClones().find((d) => d.id === 'doc-c').topic, 'Lima');
});

test('J32: a live owner → exit after the 30 s sleep (alert); a busy mutex is retried, and exits without alert when it stays busy', () => {
  const f = fixture({ config: { docStore: 'on' }, isMainCheckout: true });
  fs.writeFileSync(
    path.join(f.storeDir, 'OWNER.json'),
    JSON.stringify({ checkoutPath: f.checkout, pid: 4242, procStartTime: 'T', bootSessionUuid: 'B', startedAt: 0, storeVersion: 1, codePhase: 'p1.3', commandLine: 'node server.ts' })
  );
  const alive: OwnerProbes = { pidAlive: (pid) => pid === 4242, procStartTime: () => 'T', bootSessionUuid: () => 'B', commandLine: () => 'node server.ts' };
  const live = f.make({ ownerProbes: alive });
  const boot = live.bootSync();
  assert.deepEqual(boot.exit?.code, 1);
  assert.deepEqual(f.sleeps, [30_000]);
  assert.ok(alertKinds(live).includes('owner-lock'));
  assert.match(live.alerts()[0].message, /pid 4242/);
  assert.equal(fs.existsSync(path.join(f.storeDir, 'meta.json')), false, 'nothing opened');
  assert.equal(f.notified.length, 1, 'main checkout: one macOS notification');

  // Busy twice, then free.
  f.sleeps.length = 0;
  let calls = 0;
  const b = f.make({
    ownerProbes: alive,
    api: {
      acquireOwnerLock: () => (++calls <= 2 ? { ok: false, reason: 'busy' } : { ok: true, info: { pid: process.pid } as any }),
    },
  });
  assert.equal(b.bootSync().outcome, 'on');
  assert.deepEqual(f.sleeps, [1000, 1000]);

  // Busy for good: exit(1) after ~35 s of retries, no alert.
  f.sleeps.length = 0;
  const c = f.make({ api: { acquireOwnerLock: () => ({ ok: false, reason: 'busy' }) } });
  const cBoot = c.bootSync();
  assert.equal(cBoot.exit?.code, 1);
  assert.equal(f.sleeps.length, 35);
  assert.deepEqual(alertKinds(c), []);
});

test('owner alerts: throttled across processes for 10 minutes (persisted), always logged', () => {
  const f = fixture({ isMainCheckout: true });
  const a = f.make();
  a.ownerAlert('github-unreadable', 'no se puede leer GitHub desde hace 10 min (HTTP 401)');
  const b = f.make();
  b.ownerAlert('github-unreadable', 'no se puede leer GitHub desde hace 10 min (HTTP 403)');
  assert.equal(f.notified.length, 1, 'same kind and message without digits: one notification');
  assert.equal(b.alerts().length, 1, 'the ring of the second process still shows it');
  assert.equal(f.logs.filter((m) => m.startsWith('[OwnerAlert] github-unreadable')).length, 2);
  f.advance(11 * 60_000);
  f.make().ownerAlert('github-unreadable', 'no se puede leer GitHub desde hace 10 min (HTTP 401)');
  assert.equal(f.notified.length, 2);
  const throttle = readJson(path.join(f.storeDir, 'alerts-throttle.json'));
  assert.equal(Object.keys(throttle).length, 1);
  // A worktree never notifies.
  const w = fixture({ isMainCheckout: false });
  w.make().ownerAlert('fallback', 'el almacén falló al arrancar: modo antiguo sobre data/live');
  assert.equal(w.notified.length, 0);
});

test('legacy peekAll: a cached raw parse keyed by mtime and size, tombstone-filtered, frozen in tests, kept on a parse error', () => {
  const f = fixture();
  const live = f.make();
  live.bootSync();
  const first = live.peekAll();
  assert.equal(first.length, 3);
  assert.equal(live.peekAll()[0], first[0], 'cached: same objects');
  assert.ok(Object.isFrozen(first[0]));
  assert.throws(() => {
    (first[0] as any).topic = 'x';
  });
  assert.equal(first.find((d) => d.id === 'doc-b').operationalHeader, 'HEADER B use nano banana 3', 'no header repair');
  const tombs = f.tombstones();
  tombs.add({ id: 'doc-b' });
  const live2 = f.make({ docTombstones: tombs });
  live2.bootSync();
  assert.deepEqual(
    live2.peekAll().map((d) => d.id),
    ['doc-a', 'doc-c']
  );
  fs.writeFileSync(f.trackedFile, '[{"id": "half');
  assert.equal(live2.peekAll().length, 2, 'a torn file keeps the previous list');
});

test('GitHub health (J20): failing pushes and an unreadable sha alert once per episode, in every mode', () => {
  const f = fixture();
  const live = f.make();
  live.bootSync();
  assert.equal(live.githubPushEnabled(), true);
  live.noteGitHubPushResult({ synced: false, error: 'HTTP 401 Bad credentials' });
  live.noteGitHubPushResult({ synced: false, error: 'HTTP 401 Bad credentials' });
  live.runMinuteChecks();
  assert.deepEqual(alertKinds(live), []);
  live.noteGitHubPushResult({ synced: false, error: 'HTTP 401 Bad credentials' });
  live.runMinuteChecks();
  live.runMinuteChecks();
  assert.deepEqual(alertKinds(live), ['github-push-failing']);
  assert.match(live.alerts()[0].message, /Bad credentials/);
  assert.equal(f.logs.filter((m) => m.includes('GitHub no recibió los cambios')).length, 1, 'logged once per kind of error');
  live.noteGitHubPushResult({ synced: true });
  live.runMinuteChecks();
  assert.equal(alertKinds(live).length, 1, 'the episode ended at the next check, without a new alert');
  // The push-pending marker older than 15 minutes: a new episode.
  fs.writeFileSync(path.join(f.storeDir, 'github-push-pending.json'), JSON.stringify({ since: new Date(f.clock.t - 16 * 60_000).toISOString() }));
  live.runMinuteChecks();
  assert.equal(alertKinds(live).filter((k) => k === 'github-push-failing').length, 2);
  // Contents-API reads failing for 10 minutes with a token (the minute check runs every minute meanwhile: a longer gap
  // between two checks is a sleep, which never counts, G09).
  live.noteGitHubShaRead(null, true, 403);
  for (let i = 0; i < 9; i++) {
    f.advance(60_000);
    live.noteGitHubShaRead(null, true, 403);
    live.runMinuteChecks();
  }
  assert.equal(alertKinds(live).includes('github-unreadable'), false);
  for (let i = 0; i < 2; i++) {
    f.advance(60_000);
    live.runMinuteChecks();
  }
  assert.ok(alertKinds(live).includes('github-unreadable'));
  assert.match(live.alerts().at(-1)!.message, /HTTP 403/);
  const gh = (live.status() as any).github;
  assert.ok(gh.pushPendingSince && gh.shaNullSince);
  // Without a token nothing is unreadable.
  live.noteGitHubShaRead(null, false);
  assert.equal((live.status() as any).github.shaNullSince, null);
});

test('GitHub health (ensayo §20): a retry of a failed push is not one more failure in a row; the marker age still alerts', () => {
  const f = fixture();
  const live = f.make();
  live.bootSync();
  const marker = path.join(f.storeDir, 'github-push-pending.json');
  fs.writeFileSync(marker, JSON.stringify({ since: new Date(f.clock.t).toISOString() }));
  // A save's push fails, then server.ts's own retries fail too (30 s, 60 s, 2 min …): a short outage never alerts.
  live.noteGitHubPushResult({ synced: false, error: 'fetch failed' });
  for (let i = 0; i < 5; i++) {
    f.advance(60_000);
    live.noteGitHubPushResult({ synced: false, error: 'fetch failed' }, { retry: true });
    live.runMinuteChecks();
  }
  assert.deepEqual(alertKinds(live), [], 'five failed retries in five minutes: no alert');
  assert.equal((live.status() as any).github.consecutivePushFailures, 1, 'only the save’s own push counts');
  assert.equal((live.status() as any).github.lastPushError, 'fetch failed');
  assert.equal(f.logs.filter((m) => m.includes('GitHub no recibió los cambios: fetch failed')).length, 1, 'logged once per kind');
  // A retry's new kind of error is logged and kept for the alert's text.
  live.noteGitHubPushResult({ synced: false, error: 'Blob create failed (502)' }, { retry: true });
  assert.equal(f.logs.filter((m) => m.includes('GitHub no recibió los cambios: Blob create failed')).length, 1);
  // The outage lasts: the marker passes 15 minutes (the checks run every minute, so it is no sleep) → one alert.
  for (let i = 0; i < 11; i++) {
    f.advance(60_000);
    live.noteGitHubPushResult({ synced: false, error: 'fetch failed' }, { retry: true });
    live.runMinuteChecks();
  }
  assert.deepEqual(alertKinds(live), ['github-push-failing']);
  assert.match(live.alerts()[0].message, /desde hace 1[56] min: fetch failed/);
  // Saves still count: three saves' pushes failing in a row alert at once (here a new episode after a success).
  fs.unlinkSync(marker);
  live.noteGitHubPushResult({ synced: true });
  live.runMinuteChecks();
  assert.ok(f.logs.some((m) => m.includes('GitHub vuelve a recibir los cambios')));
  for (let i = 0; i < 3; i++) live.noteGitHubPushResult({ synced: false, error: 'HTTP 401 Bad credentials' });
  live.runMinuteChecks();
  assert.deepEqual(alertKinds(live), ['github-push-failing', 'github-push-failing']);
  assert.match(live.alerts().at(-1)!.message, /3 subidas seguidas fallaron/);
});

test('githubPush flag: absent → the deps default; explicit false wins; test mode needs the fake API base', () => {
  const f = fixture({ config: { githubPush: false } });
  const live = f.make({ githubPushDefault: true });
  live.bootSync();
  assert.equal(live.githubPushEnabled(), false);
  f.setConfig({});
  const wt = f.make({ githubPushDefault: false });
  wt.bootSync();
  assert.equal(wt.githubPushEnabled(), false);
  f.setConfig({ githubPush: true });
  const tm = f.make({ testMode: true, githubPushDefault: false });
  tm.bootSync();
  assert.equal(tm.githubPushEnabled(), false, 'test mode without the fake GitHub never pushes');
});

// ---------------------------------------------------------------------------------------------------------------
// Review 1 (P1.3a): F01, F08, F20, F34
// ---------------------------------------------------------------------------------------------------------------

/** An off period after onPeriod: legacy edits of doc-b and doc-c on data/live, marked. Returns the legacy text. */
function offPeriodWithEdits(f: ReturnType<typeof fixture>): string {
  f.setConfig({ docStore: 'off' });
  const off = f.make();
  assert.equal(off.bootSync().outcome, 'off');
  const list = readJson(f.liveFile);
  list.find((d: any) => d.id === 'doc-b').topic = 'Paris (modo antiguo)';
  list.find((d: any) => d.id === 'doc-c').topic = 'Lima (modo antiguo)';
  fs.writeFileSync(f.liveFile, JSON.stringify(list, null, 2));
  f.advance(1000);
  off.noteLegacyWrite();
  return fs.readFileSync(f.liveFile, 'utf8');
}

test('F01: a store discarded after a failed boot is stopped: its armed flush never rewrites data/live or meta.json behind the fallback', async () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  const legacyText = offPeriodWithEdits(f);
  // The recovery boot in on: the three-way import commits one doc, then the next journal append fails (EIO).
  f.advance(60_000);
  f.setConfig({ docStore: 'on' });
  const made: DocStore[] = [];
  const live = f.make({
    storeFactory: (o) => {
      const s = new DocStore({ ...o, timers: true, projectionDebounceMs: 5, checkpointDebounceMs: 5, checkpointOptions: { sleep: () => {}, retryDelayMs: 0 } });
      made.push(s);
      return s;
    },
  });
  let appends = 0;
  setFsFaultInjector((op, p) => {
    if (op === 'append' && p.includes(`${path.sep}journal${path.sep}`) && ++appends === 2) {
      throw Object.assign(new Error(`EIO: i/o error, write '${p}'`), { code: 'EIO' });
    }
  });
  let boot;
  try {
    boot = live.bootSync();
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(appends, 2, 'one doc imported, the second append failed');
  assert.equal(boot.outcome, 'fallback');
  assert.equal(live.readOnly, false, 'the legacy base is still recorded: the off-period file stays live');
  assert.equal(made.length, 1);
  // The import's commit armed the discarded store's timers: they never fire, and a direct flush is a no-op too.
  await new Promise((r) => setTimeout(r, 50));
  made[0].flushSync();
  assert.equal(fs.readFileSync(f.liveFile, 'utf8'), legacyText, 'data/live is still the legacy writer’s file');
  let meta = f.readMeta();
  assert.equal(meta.lastWriter, 'legacy');
  assert.ok(meta.legacyBase, 'the legacy base survives');
  // The fallback's legacy writes are accepted and marked as before.
  f.advance(1000);
  live.noteLegacyWrite();
  assert.equal(live.readOnly, false);
  meta = f.readMeta();
  assert.equal(meta.lastWriteAt, f.clock.t);
  assert.ok(meta.legacyBase);
  // The next on boot imports both off-period edits.
  f.advance(60_000);
  const next = f.make();
  assert.equal(next.bootSync().outcome, 'on');
  const docs = next.readClones();
  assert.equal(docs.find((d) => d.id === 'doc-b').topic, 'Paris (modo antiguo)');
  assert.equal(docs.find((d) => d.id === 'doc-c').topic, 'Lima (modo antiguo)');
});

test('F01: a legacy write whose meta.json lost its legacy base turns the process read-only (J3), once alerted', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  f.setConfig({ docStore: 'off' });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'off');
  assert.equal(live.legacyWriteRefusal(), null);
  // Something rewrote meta.json without the legacy base (what a discarded store's flush did before F01).
  const meta = f.readMeta();
  delete meta.legacyBase;
  meta.lastWriter = 'store';
  for (const name of ['meta.json.bak', 'meta.json']) fs.writeFileSync(path.join(f.storeDir, name), JSON.stringify(meta));
  f.advance(1000);
  live.noteLegacyWrite();
  assert.deepEqual(live.legacyWriteRefusal(), { reason: 'legacy-base-missing' });
  assert.equal(live.readOnly, true);
  assert.equal(f.readMeta().lastWriter, 'store', 'nothing marked');
  live.noteLegacyWrite();
  assert.equal(alertKinds(live).filter((k) => k === 'legacy-base-missing').length, 1);
});

test('F08: the read-only retry keeps an unknown data/live once in foreign/, not once per failed minute', () => {
  const f = fixture();
  onPeriod(f);
  f.advance(60_000);
  fs.writeFileSync(f.liveFile, JSON.stringify(sampleDocs(), null, 2)); // not a ring projection
  f.setConfig({ docStore: 'off' });
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p === f.liveFile) throw enospcError(p);
  });
  let live;
  try {
    live = f.make();
    assert.equal(live.bootSync().outcome, 'fallback');
    assert.equal(live.readOnly, true);
    for (let i = 0; i < 3; i++) {
      f.advance(60_000);
      live.runMinuteChecks();
    }
    assert.equal(live.readOnly, true);
  } finally {
    setFsFaultInjector(null);
  }
  assert.equal(foreignFiles(f).filter((n) => n.startsWith('antes-de-exportar')).length, 1, foreignFiles(f).join(','));
  // Room again: the retry exports, and the copy is still the only one.
  f.advance(60_000);
  live.runMinuteChecks();
  assert.equal(live.readOnly, false);
  assert.equal(foreignFiles(f).filter((n) => n.startsWith('antes-de-exportar')).length, 1);
});

test('F20: a read-only boot that never ran R21 runs it before the minute retry exports; a reverted code is never exported over', () => {
  const lockError = {
    acquireOwnerLock: () => {
      throw enospcError('OWNER.json');
    },
  };
  {
    const f = fixture();
    const { meta } = onPeriod(f);
    // Reverted pre-P1.3 code wrote both tracked files after the store's last write (R21 signal a).
    const docs = sampleDocs();
    docs[0].topic = 'escrito por el código revertido';
    f.writeTracked(docs, { mtimeMs: meta.lastWriteAt + 120_000 });
    f.advance(300_000);
    // The owner lock throws at boot: read-only before R21 ever ran.
    const live = f.make({ api: lockError as any });
    assert.equal(live.bootSync().outcome, 'fallback');
    assert.equal(live.readOnly, true);
    const before = f.readMeta();
    live.runMinuteChecks();
    assert.equal(live.readOnly, true, 'nothing exported over the reverted period');
    assert.deepEqual(f.readMeta(), before, 'lastWriteAt (the R21 evidence) untouched');
    assert.ok(alertKinds(live).includes('code-reverted'));
    assert.ok(f.logs.some((m) => m.includes('código revertido sin retirar el almacén') && m.includes('no se exporta')));
    f.advance(60_000);
    live.runMinuteChecks();
    assert.deepEqual(f.readMeta(), before);
    assert.equal(alertKinds(live).filter((k) => k === 'code-reverted').length, 1);
    // The next boot (the lock works again) takes the legacy-reverted row: the evidence survived.
    f.advance(60_000);
    assert.equal(f.make().bootSync().outcome, 'legacy-reverted');
  }
  {
    // No revert: R21 runs once, at the first retry; the export goes ahead as before and later retries skip R21.
    const f = fixture();
    onPeriod(f);
    f.advance(60_000);
    let checks = 0;
    const live = f.make({
      api: {
        ...lockError,
        trackedFilesLookReverted: (m: any, s: any, o: any) => {
          checks++;
          return trackedFilesLookReverted(m, s, o);
        },
      } as any,
    });
    assert.equal(live.bootSync().outcome, 'fallback');
    assert.equal(checks, 0, 'the boot never got to R21');
    setFsFaultInjector((op, p) => {
      if (op === 'write' && p === f.liveFile) throw enospcError(p);
    });
    try {
      live.runMinuteChecks();
      f.advance(60_000);
      live.runMinuteChecks();
    } finally {
      setFsFaultInjector(null);
    }
    assert.equal(live.readOnly, true);
    assert.equal(checks, 1, 'R21 once, not every minute');
    f.advance(60_000);
    live.runMinuteChecks();
    assert.equal(live.readOnly, false);
    assert.equal(checks, 1);
    assert.equal(f.readMeta().lastWriter, 'legacy');
  }
});

test('F34 (J5): three first boots failing after the backup write one primer-arranque-almacen backup (the real DocBackups)', () => {
  const f = fixture({ config: { docStore: 'on' } });
  for (let i = 0; i < 3; i++) {
    f.advance(1000);
    setFsFaultInjector((op, p) => {
      if (op === 'write' && p === path.join(f.storeDir, 'meta.json.bak')) throw enospcError(p);
    });
    let boot;
    try {
      boot = f.make().bootSync();
    } finally {
      setFsFaultInjector(null);
    }
    assert.equal(boot.outcome, 'legacy-boot-failed', `attempt ${i}`);
  }
  const named = fs.readdirSync(path.join(f.storeRoot, 'doc-backups')).filter((n) => n.endsWith('-primer-arranque-almacen.json.gz'));
  assert.equal(named.length, 1, named.join(','));
  // Without the fault: the first boot goes through, and its identical backup is not written again either.
  f.advance(1000);
  assert.equal(f.make().bootSync().outcome, 'on');
  assert.equal(fs.readdirSync(path.join(f.storeRoot, 'doc-backups')).filter((n) => n.endsWith('-primer-arranque-almacen.json.gz')).length, 1);
});

/** Owner probes where only this process (and `alsoAlive`) is alive, without running ps or sysctl. */
function onlyAlive(...alsoAlive: number[]): OwnerProbes {
  return {
    pidAlive: (pid) => pid === process.pid || alsoAlive.includes(pid),
    procStartTime: () => 'T',
    bootSessionUuid: () => 'B',
    commandLine: () => 'node server.ts',
  };
}

test('F33: the shutdown flush LiveDocs installs in `on` writes data/live, the checkpoint and meta at exit, and only then releases the owner lock', () => {
  const f = fixture({ config: { docStore: 'on' }, isMainCheckout: true });
  // A stand-in process: the REAL installShutdownFlush registers its listeners on it; the release, wherever LiveDocs
  // wires it, ends up on the same exit event.
  const proc: any = new EventEmitter();
  const exits: number[] = [];
  proc.exit = (code: number) => exits.push(code);
  const live = f.make({
    ownerProbes: onlyAlive(),
    api: {
      installShutdownFlush: (store, extra) => installShutdownFlush(store, proc, extra),
      onProcessExit: (fn) => {
        proc.on('exit', fn);
      },
    },
  });
  assert.equal(live.bootSync().outcome, 'on');
  const ownerPath = path.join(f.storeDir, 'OWNER.json');
  assert.equal(readJson(ownerPath).pid, process.pid, 'this boot holds the owner lock');
  assert.ok(proc.listenerCount('exit') >= 1, 'something waits for the exit');

  // A save right before the stop: with no timers, nothing but the exit listener writes it out (as when launchd stops
  // the server within the 1 s / 2 s debounces).
  const list = live.readClones();
  list.find((d) => d.id === 'doc-a').topic = 'Antes de apagar';
  assert.ok(live.write(list));
  const store = live.store!;
  const rev = store.getDoc('doc-a')!.rev;
  assert.notEqual(readJson(f.liveFile).find((d: any) => d.id === 'doc-a').topic, 'Antes de apagar', 'not flushed yet');
  const cpBefore = store.checkpoints.read('doc-a');
  assert.ok(cpBefore.ok && cpBefore.cp.rev < rev, 'the checkpoint is behind before the exit');

  let ownerDuringFlush: boolean | null = null;
  setFsFaultInjector((op, p) => {
    if (op === 'write' && p === f.liveFile) ownerDuringFlush = fs.existsSync(ownerPath);
  });
  const printed: string[] = [];
  const consoleLog = console.log;
  console.log = (...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  };
  try {
    proc.emit('exit', 0);
  } finally {
    console.log = consoleLog;
    setFsFaultInjector(null);
  }

  const liveText = fs.readFileSync(f.liveFile, 'utf8');
  assert.equal(JSON.parse(liveText).find((d: any) => d.id === 'doc-a').topic, 'Antes de apagar', 'data/live written at exit');
  const cp = store.checkpoints.read('doc-a');
  assert.ok(cp.ok && cp.cp.rev === rev && (cp.cp.doc as any).topic === 'Antes de apagar', 'the checkpoint written at exit');
  assert.equal(f.readMeta().projectionHashes[0].hash, crypto.createHash('sha256').update(liveText, 'utf8').digest('hex'), 'meta names data/live as the ring head');
  assert.equal(ownerDuringFlush, true, 'the lock is still held while the flush writes data/live');
  assert.equal(fs.existsSync(ownerPath), false, 'the owner lock is released after the flush');
  assert.ok(
    printed.some((l) => /\[DocStore\] guardado al apagar \(código 0, \d+ ms\)/.test(l)),
    `the store's own exit listener ran: ${printed.join(' | ')}`
  );
  assert.deepEqual(exits, [], 'the exit event alone ends nothing else');
});

test('G11: a boot that takes the store sweeps the temps that killed writes of earlier processes left; never a live writer’s, this process’s, a newer one or another name', () => {
  const DEAD = 999_011;
  const LIVE = 999_012;
  // Just before this test process started, so after the system's boot whatever the uptime: only the pid decides (a fixed
  // hour back would predate a boot less than an hour old, and fsx's boot rule would then sweep the live writer's temp).
  // Whole ms: the temp names carry it.
  const old = Math.floor(performance.timeOrigin) - 1000;
  const plant = (file: string, bytes = 16, mtimeMs = old) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes, 120));
    const t = new Date(mtimeMs);
    fs.utimesSync(file, t, t);
    return file;
  };
  const f = fixture({ config: { docStore: 'on' }, isMainCheckout: true });
  const liveDir = path.dirname(f.liveFile);
  const stale = [
    plant(path.join(liveDir, `documentaries.json.tmp.${DEAD}.${old}.7`), 64 * 1024),
    plant(path.join(f.storeDir, `meta.json.tmp.${DEAD}.${old}.8`)),
    plant(path.join(f.storeDir, `alerts-throttle.json.tmp.${DEAD}.${old}.9`)),
    plant(path.join(f.storeRoot, 'not-saved', 'latest', `doc-a.json.tmp.${DEAD}.${old}.10`)),
  ];
  const kept = [
    plant(path.join(liveDir, `documentaries.json.tmp.${LIVE}.${old}.11`)), // a live writer
    plant(path.join(liveDir, `documentaries.json.tmp.${process.pid}.${old}.12`)), // this process
    plant(path.join(liveDir, `documentaries.json.tmp.${DEAD}.${old}.13`), 16, Date.now() + 1000), // newer than this process
    plant(path.join(f.storeDir, `processed-commands.json.tmp.${DEAD}.${old}.14`)), // server.ts's file, not the store's
  ];
  const a = f.make({ ownerProbes: onlyAlive(LIVE) });
  assert.equal(a.bootSync().outcome, 'on');
  for (const file of stale) assert.equal(fs.existsSync(file), false, `${path.basename(file)} swept`);
  for (const file of kept) assert.equal(fs.existsSync(file), true, `${path.basename(file)} kept`);
  assert.ok(
    f.logs.some((m) => /^\[DocStore\] temporales de escrituras interrumpidas borrados: 4 \(0\.1 MB\): documentaries\.json\.tmp\./.test(m)),
    f.logs.join('\n')
  );

  // The `off` row after `on` (it rebuilds data/live) sweeps first too.
  const later = plant(path.join(liveDir, `documentaries.json.tmp.${DEAD}.${old}.15`), 4096);
  f.setConfig({ docStore: 'off' });
  assert.equal(f.make({ ownerProbes: onlyAlive(LIVE) }).bootSync().outcome, 'off');
  assert.equal(fs.existsSync(later), false);

  // A boot that never opens the store (compare, never on) takes no lock and sweeps nothing.
  const g = fixture({ config: { docStore: 'compare' }, isMainCheckout: true });
  const untouched = plant(path.join(g.storeDir, `meta.json.tmp.${DEAD}.${old}.16`));
  assert.equal(g.make({ ownerProbes: onlyAlive() }).bootSync().outcome, 'compare');
  assert.equal(fs.existsSync(untouched), true);
});
