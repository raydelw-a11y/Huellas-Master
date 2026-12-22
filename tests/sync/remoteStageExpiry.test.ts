// 12/22/2026: the look for a stale Stage 3 job (every 4.5 s) reads the 25 documentaries whole only when there is a
// job to mark as failed (server/remoteStageExpiry.ts). Video 36 carried a «running» with no order behind it for a day
// and a half, and every look cost a full read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REMOTE_STAGE3_TIMEOUT_MS, staleStage3Job } from '../../server/remoteStageExpiry';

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

test('remoteStage.theTickReadsEverythingOnlyWhenThereIsAJobToMark', () => {
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const fn = src.slice(src.indexOf('function expireStaleRunningStage3JobsServer(): void {'), src.indexOf('// ===== Remote Gemini Stage (Paso 1 / Paso 2'));
  assert.ok(fn.length > 500 && fn.length < 4000, String(fn.length));
  // the question is asked on the read-only list first, with the same rule the marking uses
  const guard = fn.indexOf('if (!liveDocs.peekAll().some((d: any) => Boolean(staleStage3Job(d, now)) && !liveDocs.store?.isUnavailable(d.id))) {');
  const fullRead = fn.indexOf('const list = readDocumentaries();');
  assert.ok(guard > 0 && fullRead > guard, 'the full read comes after the question, never before');
  assert.equal(fn.split('readDocumentaries()').length - 1, 1);
  assert.match(fn, /const stale = staleStage3Job\(d, now\);\s*if \(!stale\) continue;/);
  // no «running» alone decides any more
  assert.doesNotMatch(fn, /REMOTE_GEMINI_STAGE_STATUS === 'running'/);
  assert.doesNotMatch(fn, /REMOTE_GEMINI_STAGE_STATUS !== 'running'/);
  // still: nothing while the documentaries cannot be saved, and the result goes up at once
  assert.ok(fn.indexOf('if (!docsWritesAccepted()) return;') > guard && fn.indexOf('if (!docsWritesAccepted()) return;') < fullRead);
  assert.match(fn, /REMOTE_GEMINI_STAGE_STATUS: 'failed',/);
});
