import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { LeafIndex, originKeyOf } from '../../server/docStore/index.ts';
import type { JournalLine, JournalMark, Origin } from '../../server/docStore/journal.ts';
import { RevertDetector, detectReverts } from '../../server/docStore/revertDetector.ts';
import { fixture, requestCtx, tempDir } from './liveDocsKit.ts';

const T = Date.parse('2026-12-13T10:00:00.000Z');
const HOUR = 3600 * 1000;
const TAB: Origin = { kind: 'tab', actor: 'tab', deviceKey: 'dev-1:local' };
const AGENT: Origin = { kind: 'agent', actor: 'agent', deviceKey: 'cli:local' };
const pages = (commit: string): Origin => ({ kind: 'github-pages', actor: 'server:github-pull', commit });

function line(rev: number, at: number, origin: Origin, pv: unknown, nv: unknown, mark?: JournalMark): JournalLine {
  return {
    seq: rev,
    rev,
    docId: 'doc-a',
    at,
    origin,
    ops: [{ p: ['topic'], k: 'set', ph: hashValue(pv), nh: hashValue(nv) }],
    ...(mark ? { mark } : {}),
  };
}

function indexWith(...lines: JournalLine[]): LeafIndex {
  const index = new LeafIndex();
  for (const l of lines) index.addLine(l);
  index.ready = true;
  return index;
}

test('fires when another origin sets a leaf back within 24 h (R36)', () => {
  const index = indexWith(line(10, T, TAB, 'Roma', 'Roma imperial'));
  const hits = detectReverts(line(11, T + HOUR, AGENT, 'Roma imperial', 'Roma'), index, { bootAt: T - HOUR });
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0], {
    at: T + HOUR,
    docId: 'doc-a',
    path: ['topic'],
    rev: 11,
    prevRev: 10,
    originKey: originKeyOf(AGENT),
    prevOriginKey: originKeyOf(TAB),
    restartWindow: false,
  });
});

test('not for the same origin, not after 24 h, not for a value other than the previous one, not for structural lines', () => {
  const index = indexWith(line(10, T, TAB, 'Roma', 'Roma imperial'));
  assert.deepEqual(detectReverts(line(11, T + HOUR, TAB, 'Roma imperial', 'Roma'), index, { bootAt: 0 }), []);
  assert.deepEqual(detectReverts(line(11, T + 25 * HOUR, AGENT, 'Roma imperial', 'Roma'), index, { bootAt: 0 }), []);
  assert.deepEqual(detectReverts(line(11, T + HOUR, AGENT, 'Roma imperial', 'Lima'), index, { bootAt: 0 }), []);
  assert.deepEqual(detectReverts(line(11, T + HOUR, AGENT, 'Roma imperial', 'Roma', 'delete'), index, { bootAt: 0 }), []);
});

test('two Pages heads with different commits: the second setting a leaf back is logged (J23)', () => {
  const dir = tempDir('huellas-revert-');
  const index = indexWith(line(10, T, pages('c1'), 'Roma', 'Roma imperial'));
  const det = new RevertDetector({ storeDir: dir, bootAt: T - HOUR, log: () => {} });
  det.onJournaled(line(11, T + 60_000, pages('c2'), 'Roma imperial', 'Roma'), index);
  assert.equal(det.detected, 1);
  const rows = fs.readFileSync(path.join(dir, 'revert-detector.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].prevOriginKey, originKeyOf(pages('c1')));
  assert.equal(rows[0].originKey, originKeyOf(pages('c2')));
  // The same head twice is one origin: no revert.
  det.onJournaled(line(12, T + 120_000, pages('c2'), 'Roma', 'Roma imperial'), indexWith(line(11, T + 60_000, pages('c2'), 'Roma imperial', 'Roma')));
  assert.equal(det.detected, 1);
});

test('restartWindow: a Pages head ingested within 60 s of this boot (R37)', () => {
  const index = indexWith(line(10, T, TAB, 'Roma', 'Roma imperial'));
  const bootAt = T + HOUR;
  assert.equal(detectReverts(line(11, bootAt + 30_000, pages('c1'), 'Roma imperial', 'Roma'), index, { bootAt })[0].restartWindow, true);
  assert.equal(detectReverts(line(11, bootAt + 90_000, pages('c1'), 'Roma imperial', 'Roma'), index, { bootAt })[0].restartWindow, false);
  assert.equal(detectReverts(line(11, bootAt + 30_000, AGENT, 'Roma imperial', 'Roma'), index, { bootAt })[0].restartWindow, false);
});

test('index not ready: skipped and counted, never waited for', () => {
  const dir = tempDir('huellas-revert-');
  const index = new LeafIndex();
  const det = new RevertDetector({ storeDir: dir, bootAt: T, log: () => {} });
  det.onJournaled(line(11, T, AGENT, 'a', 'b'), index);
  assert.equal(det.skipped, 1);
  assert.equal(det.detected, 0);
  assert.equal(fs.existsSync(path.join(dir, 'revert-detector.jsonl')), false);
});

test('the file holds one month: an earlier month is kept as revert-detector-YYYY-MM.jsonl first', () => {
  const dir = tempDir('huellas-revert-');
  const file = path.join(dir, 'revert-detector.jsonl');
  fs.writeFileSync(file, '{"old":true}\n');
  const nov = new Date('2026-11-20T10:00:00.000Z');
  fs.utimesSync(file, nov, nov);
  const det = new RevertDetector({ storeDir: dir, bootAt: T, log: () => {} });
  det.onJournaled(line(11, T + HOUR, AGENT, 'Roma imperial', 'Roma'), indexWith(line(10, T, TAB, 'Roma', 'Roma imperial')));
  assert.equal(fs.readFileSync(path.join(dir, 'revert-detector-2026-11.jsonl'), 'utf8'), '{"old":true}\n');
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
});

test('wired through LiveDocs: a GitHub pull that sets back a tab edit is counted in the status', async () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  await live.store!.buildIndexAsync();
  f.ctx.current = requestCtx();
  const tab = live.readClones();
  tab.find((d) => d.id === 'doc-a').topic = 'Roma imperial';
  assert.ok(live.write(tab));
  f.ctx.current = undefined;
  const pulled = live.readClones();
  pulled.find((d) => d.id === 'doc-a').topic = 'Roma';
  assert.ok(live.write(pulled, { skipCloudPush: true, ctx: live.githubPullCtx('c7') }));
  const st = live.status() as any;
  assert.equal(st.counters.revertsDetected, 1);
  const rows = fs.readFileSync(path.join(f.storeDir, 'revert-detector.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].path, ['topic']);
  assert.match(rows[0].originKey, /^github-pages\|server:github-pull\|\|c7$/);
  assert.equal(rows[0].restartWindow, true, 'within 60 s of the boot');
});
