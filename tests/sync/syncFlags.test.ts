import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBootMode, SyncFlagsReader } from '../../server/docStore/flags';
import { fixture } from './liveDocsKit.ts';

function tmpConfig(content?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-flags-'));
  const file = path.join(dir, 'config.json');
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
}

test('boot mode: today\'s defaults when the store was never on', () => {
  assert.deepEqual(readBootMode(tmpConfig(), false), { mode: 'off', flags: { docStore: 'off', storeWrites: 'on' } });
  assert.equal(readBootMode(tmpConfig('{"sync":{"docStore":"compare"}}'), false).mode, 'compare');
  assert.equal(readBootMode(tmpConfig('{"sync":{"docStore":"on"}}'), false).mode, 'on');
  assert.equal(readBootMode(tmpConfig('{"sync":{"docStore":"bogus"}}'), false).mode, 'off');
  const torn = readBootMode(tmpConfig('{"sync":{"docSt'), false, { delayMs: 1 });
  assert.equal(torn.mode, 'off');
  assert.ok(torn.unreadable, 'a torn file is reported');
});

test('boot mode: once the store has been on, an unreadable config never turns it off silently', () => {
  const torn = readBootMode(tmpConfig('{"geminiKey":"x", "sync":{"docStore":"o'), true, { delayMs: 1 });
  assert.equal(torn.mode, 'on');
  assert.match(String(torn.unreadable), /JSON/);
  const missing = readBootMode(tmpConfig(), true);
  assert.equal(missing.mode, 'on');
  assert.match(String(missing.unreadable), /no existe/);
  // A readable config is obeyed, including an explicit rollback to off or compare.
  assert.equal(readBootMode(tmpConfig('{"sync":{"docStore":"off"}}'), true).mode, 'off');
  assert.equal(readBootMode(tmpConfig('{"sync":{"docStore":"compare"}}'), true).mode, 'compare');
  assert.equal(readBootMode(tmpConfig('{"sync":{"docStore":"on"}}'), true).unreadable, undefined);
  // A config that lost the key (rewritten from scratch, a copied default) keeps the store on and is reported.
  for (const lost of ['{"sync":{}}', '{"geminiKey":"x"}', '{"sync":{"docStore":"bogus"}}']) {
    const r = readBootMode(tmpConfig(lost), true);
    assert.equal(r.mode, 'on', lost);
    assert.match(String(r.unreadable), /sync\.docStore/, lost);
  }
});

test('per-request reader: pause takes effect without a restart; a torn file keeps the last good flags', () => {
  const file = tmpConfig('{"sync":{"docStore":"on","storeWrites":"on"}}');
  const reader = new SyncFlagsReader(file);
  assert.equal(reader.read().storeWrites, 'on');
  fs.writeFileSync(file, '{"sync":{"docStore":"on","storeWrites":"paused"}}');
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(file, t, t);
  assert.equal(reader.read().storeWrites, 'paused');
  fs.writeFileSync(file, '{"sync":{"docStore":"on","storeWr');
  const t2 = new Date(Date.now() + 10000);
  fs.utimesSync(file, t2, t2);
  assert.equal(reader.read().storeWrites, 'paused', 'half-written file: last good flags');
  assert.equal(reader.errors, 1);
  reader.read();
  assert.equal(reader.errors, 1, 'the same bad file is counted once');
  fs.unlinkSync(file);
  assert.equal(reader.read().storeWrites, 'paused', 'missing file: last good flags');
});

test('githubPush is read only when it is a boolean', () => {
  assert.equal(readBootMode(tmpConfig('{"sync":{"githubPush":false}}'), false).flags.githubPush, false);
  assert.equal(readBootMode(tmpConfig('{"sync":{"githubPush":"no"}}'), false).flags.githubPush, undefined);
});

test('a config that does not parse is reported without quoting it (it holds API keys)', () => {
  const r = readBootMode(tmpConfig('{"geminiKey":"AIzaSyFAKE-NOT-A-KEY","sync":{"docStore":"o'), true, { delayMs: 1 });
  assert.equal(r.mode, 'on');
  assert.match(String(r.unreadable), /JSON no válido/);
  assert.doesNotMatch(String(r.unreadable), /AIza|geminiKey/);
});

test('applyWritesFlag: pause and unpause without a restart; the unpause journals the deletes that waited (§9.14)', () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  live.applyWritesFlag();
  assert.ok(live.store!.writesPaused);
  assert.equal(live.syncFlags().storeWrites, 'paused');
  assert.equal(live.syncStatus().flags.storeWrites, 'paused');
  assert.ok(f.logs.includes('[DocStore] escrituras en pausa (sync.storeWrites = paused)'));
  // A delete while paused: hidden at once, journaled later.
  assert.equal(live.deleteDoc('doc-b', { by: 'mac' }).httpStatus, 200);
  assert.equal(live.peekAll().some((d) => d.id === 'doc-b'), false);
  assert.equal(live.store!.history('doc-b').some((l) => l.mark === 'delete'), false);
  f.setConfig({ docStore: 'on', storeWrites: 'on' });
  live.applyWritesFlag();
  assert.equal(live.store!.writesPaused, '');
  assert.ok(live.store!.history('doc-b').some((l) => l.mark === 'delete'), 'journaled at the unpause');
  assert.ok(f.logs.includes('[DocStore] escrituras reanudadas'));
  // A push refused while paused left its marker: the unpause schedules it again (no marker, no push).
  const pending = path.join(f.storeDir, 'github-push-pending.json');
  const n0 = f.pushes.n;
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  live.applyWritesFlag();
  fs.writeFileSync(pending, JSON.stringify({ since: new Date(f.clock.t).toISOString() }));
  f.setConfig({ docStore: 'on', storeWrites: 'on' });
  live.applyWritesFlag();
  assert.equal(f.pushes.n, n0 + 1, 'the pending push is scheduled at the unpause');
  live.applyWritesFlag();
  assert.equal(f.pushes.n, n0 + 1, 'once, at the transition');
  fs.rmSync(pending);
  f.setConfig({ docStore: 'on', storeWrites: 'paused' });
  live.applyWritesFlag();
  f.setConfig({ docStore: 'on', storeWrites: 'on' });
  live.applyWritesFlag();
  assert.equal(f.pushes.n, n0 + 1, 'no pending marker: nothing scheduled');
  // A runtime change of sync.docStore only says a restart is needed (once per value).
  f.setConfig({ docStore: 'off', storeWrites: 'on' });
  live.applyWritesFlag();
  live.applyWritesFlag();
  assert.equal(f.logs.filter((m) => m.includes('sync.docStore cambió: hace falta reiniciar')).length, 1);
  assert.equal(live.storeOn, true, 'still on until the restart');
  // A file caught mid-write keeps the last good flags, counted in the status without quoting the file.
  f.setConfig('{"geminiKey":"AIzaSyFAKE","sync":{"storeWrites":"pa');
  live.applyWritesFlag();
  const st = live.status() as any;
  assert.equal(st.flagsReadErrors, 1);
  assert.match(st.flagsLastError, /JSON no válido/);
  assert.doesNotMatch(JSON.stringify(st), /AIza/);
  assert.equal(live.syncFlags().storeWrites, 'on');
  assert.equal(live.store!.writesPaused, '');
});
