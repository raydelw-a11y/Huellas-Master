// 12/22/2026: the look for a stale Stage 3 job (every 4.5 s) reads the 25 documentaries whole only when there is a
// job to mark as failed (server/remoteStageExpiry.ts). Video 36 carried a «running» with no order behind it for a day
// and a half, and every look cost a full read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REMOTE_STAGE3_TIMEOUT_MS, anyStaleStage3Job, staleStage3Job } from '../../server/remoteStageExpiry';

const NOW = 1_800_000_000_000;
const doc = (status: any, cmd?: any) => ({
  id: 'doc-1',
  promptConfig: { REMOTE_GEMINI_STAGE_STATUS: status, ...(cmd === undefined ? {} : { REMOTE_GEMINI_STAGE_COMMAND_JSON: typeof cmd === 'string' ? cmd : JSON.stringify(cmd) }) },
});
const old = NOW - REMOTE_STAGE3_TIMEOUT_MS - 1000;

test('remoteStage.onlyAStage3JobPastItsTimeIsStale', () => {
  assert.equal(REMOTE_STAGE3_TIMEOUT_MS, 210000);
  // the thumbnails and images launched from the phone, asked for more than 3,5 minutes ago
  for (const cmd of [
    { stageNumber: 5, requestedAt: old },
    { stageNumber: 101, requestedAt: old },
    { stageNumber: 505, requestedAt: old },
    { stageNumber: 2, enableCreateImage: true, requestedAt: old },
    { stageNumber: 0, mediaType: 'THUMBNAILS', requestedAt: old },
  ]) {
    const stale = staleStage3Job(doc('running', cmd), NOW);
    assert.ok(stale, JSON.stringify(cmd));
    assert.equal(stale!.stageNumber, cmd.stageNumber);
    assert.equal(stale!.cmd.requestedAt, old);
  }
  // as the function it came from read them: numbers written as text count, and a picture order with no stage number
  assert.equal(staleStage3Job(doc('running', { stageNumber: '505', requestedAt: String(old) }), NOW)!.stageNumber, 505);
  assert.equal(staleStage3Job(doc('running', { enableCreateImage: true, requestedAt: old }), NOW)!.stageNumber, 0);
  // still within its time
  assert.equal(staleStage3Job(doc('running', { stageNumber: 5, requestedAt: NOW - 200_000 }), NOW), null);
  assert.equal(staleStage3Job(doc('running', { stageNumber: 5, requestedAt: NOW - 210_000 }), NOW), null);
  assert.ok(staleStage3Job(doc('running', { stageNumber: 5, requestedAt: NOW - 210_001 }), NOW));
});

test('remoteStage.aRunningThatCanNeverBeMarkedIsNotStale', () => {
  // Video 36 since 12/21/2026: «running» with no order behind it
  assert.equal(staleStage3Job(doc('running'), NOW), null);
  assert.equal(staleStage3Job(doc('running', ''), NOW), null);
  // a job that is not a Stage 3 one (Deep Research, a stage of the script), however old
  assert.equal(staleStage3Job(doc('running', { stageNumber: 1, requestedAt: old }), NOW), null);
  assert.equal(staleStage3Job(doc('running', { stageNumber: 6, requestedAt: 1 }), NOW), null);
  // no time of asking, or an order that cannot be read
  assert.equal(staleStage3Job(doc('running', { stageNumber: 5 }), NOW), null);
  assert.equal(staleStage3Job(doc('running', { stageNumber: 5, requestedAt: 0 }), NOW), null);
  assert.equal(staleStage3Job(doc('running', '{not json'), NOW), null);
  // not running
  for (const status of ['completed', 'failed', '', undefined, null]) {
    assert.equal(staleStage3Job(doc(status, { stageNumber: 5, requestedAt: old }), NOW), null, String(status));
  }
  assert.equal(staleStage3Job(null, NOW), null);
  assert.equal(staleStage3Job({ id: 'x' }, NOW), null);
  // it only reads: a frozen documentary (what the read-only list holds) is fine
  const frozen = Object.freeze({ id: 'f', promptConfig: Object.freeze({ REMOTE_GEMINI_STAGE_STATUS: 'running', REMOTE_GEMINI_STAGE_COMMAND_JSON: JSON.stringify({ stageNumber: 5, requestedAt: old }) }) });
  assert.ok(staleStage3Job(frozen, NOW));
});

test('remoteStage.theQuestionOfEveryTick', () => {
  const none = () => false;
  const staleCmd = { stageNumber: 5, requestedAt: old };
  // Video 36: «running» with no order — nothing to mark, so no full read
  assert.equal(anyStaleStage3Job([doc('completed'), doc('running'), doc('failed')], NOW, none), false);
  // 16 documentaries with some remote state, none of them a Stage 3 job past its time
  const others = [doc('completed', staleCmd), doc('failed', staleCmd), doc('', staleCmd), doc('running', { stageNumber: 6, requestedAt: old }), doc('running', { stageNumber: 5, requestedAt: NOW - 1000 })];
  assert.equal(anyStaleStage3Job(others, NOW, none), false);
  assert.equal(anyStaleStage3Job([], NOW, none), false);
  // one job past its time: yes, wherever it is in the list
  assert.equal(anyStaleStage3Job([...others, doc('running', staleCmd)], NOW, none), true);
  assert.equal(anyStaleStage3Job([doc('running', staleCmd), ...others], NOW, none), true);
  // …unless its documentary cannot be read: it can be neither saved nor expired, so it never costs a full read
  const a = { ...doc('running', staleCmd), id: 'doc-a' };
  const b = { ...doc('running', staleCmd), id: 'doc-b' };
  assert.equal(anyStaleStage3Job([a], NOW, (id) => id === 'doc-a'), false);
  assert.equal(anyStaleStage3Job([a, b], NOW, (id) => id === 'doc-a'), true);
  assert.equal(anyStaleStage3Job([a, b], NOW, () => true), false);
  // the same job a moment before its time is up: not yet
  assert.equal(anyStaleStage3Job([doc('running', { stageNumber: 5, requestedAt: NOW - 210_000 })], NOW, none), false);
  // holes in the list do not break it
  assert.equal(anyStaleStage3Job([null, undefined, {}, doc('running', staleCmd)], NOW, none), true);
});

test('remoteStage.theTickReadsEverythingOnlyWhenThereIsAJobToMark', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const fn = src.slice(src.indexOf('function expireStaleRunningStage3JobsServer(): void {'), src.indexOf('// ===== Remote Gemini Stage (Paso 1 / Paso 2'));
  assert.ok(fn.length > 500 && fn.length < 4000, String(fn.length));
  // the question is asked on the read-only list first, and a «no» LEAVES: the full read is never reached
  const guardLine = 'if (!anyStaleStage3Job(liveDocs.peekAll(), now, (id) => Boolean(liveDocs.store?.isUnavailable(id)))) return;';
  const guard = fn.indexOf(guardLine);
  const fullRead = fn.indexOf('const list = readDocumentaries();');
  assert.ok(guard > 0 && fullRead > guard, 'the full read comes after the question, never before');
  assert.equal(fn.split('readDocumentaries()').length - 1, 1);
  // …and the marking uses the same rule, with the same moment
  assert.match(fn, /const now = Date\.now\(\);\s*if \(!anyStaleStage3Job\(/);
  assert.match(fn, /const stale = staleStage3Job\(d, now\);\s*if \(!stale\) continue;/);
  assert.equal(fn.split('Date.now()').length - 1, 1, 'one moment for the question and for the marking');
  // no «running» alone decides any more
  assert.doesNotMatch(fn, /REMOTE_GEMINI_STAGE_STATUS === 'running'/);
  assert.doesNotMatch(fn, /REMOTE_GEMINI_STAGE_STATUS !== 'running'/);
  // still: nothing while the documentaries cannot be saved, and the result goes up at once
  assert.ok(fn.indexOf('if (!docsWritesAccepted()) return;') > guard && fn.indexOf('if (!docsWritesAccepted()) return;') < fullRead);
  assert.match(fn, /REMOTE_GEMINI_STAGE_STATUS: 'failed',/);
});
