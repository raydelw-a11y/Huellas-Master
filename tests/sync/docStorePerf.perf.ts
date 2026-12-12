import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { DocStore, type CommitCtx } from '../../server/docStore/store.ts';
import { Journal, type JournalLine } from '../../server/docStore/journal.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const ctx: CommitCtx = { origin: { kind: 'tab', actor: 'tab' } };

function text(seed: number, len: number) {
  const words = ['castle', 'dawn', 'stone', 'river', 'market', 'camera', 'slow', 'push', 'golden', 'crowd', 'Roma', 'Nano Banana 3'];
  let s = '';
  let i = seed;
  while (s.length < len) {
    s += `${words[i % words.length]} `;
    i = (i * 31 + 7) % 9973;
  }
  return s.slice(0, len);
}

/** About 8.8 MB of JSON: 16 docs × 150 clips, like the live file (data-shape §1.1). */
function syntheticDocs() {
  return Array.from({ length: 16 }, (_, d) => {
    const clips = Array.from({ length: 150 }, (_, k) => ({
      id: `clip-${k + 1}-${d}`,
      clipNumber: k + 1,
      timeRange: '00:00 - 00:08',
      videoPrompt: `Clip ${k + 1}: ${text(d * 1000 + k, 1500)}`,
      imagePrompt: `Image ${k + 1}: ${text(d * 2000 + k, 1200)}`,
      narrationSegment: text(d * 3000 + k, 300),
      reviewedForEditor: k % 2 === 0,
      videoAuditIssues: [],
    }));
    const raw = ['HEADER', ''];
    for (const c of clips) raw.push(c.imagePrompt, '', c.videoPrompt, '');
    return {
      id: `doc-perf-${d}`,
      title: `Video ${d}`,
      topic: `Tema ${d}`,
      updatedAt: new Date(T0 - d * 60_000).toISOString(),
      promptConfig: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`KEY_${i}`, text(i, 40)])),
      clips,
      rawClipsText: raw.join('\n').slice(0, 60_000),
    };
  });
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

test('performance on an ~8.8 MB store: op commit < 50 ms, legacy list commit < 400 ms, boot < 3 s', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docstore-perf-'));
  const storeDir = path.join(root, 'doc-store');
  const projectionPath = path.join(root, 'data', 'live', 'documentaries.json');
  const tracked = path.join(root, 'data', 'documentaries.json');
  fs.mkdirSync(path.dirname(tracked), { recursive: true });
  const docs = syntheticDocs();
  const trackedText = JSON.stringify(docs, null, 2);
  fs.writeFileSync(tracked, trackedText);
  t.diagnostic(`synthetic store: ${(trackedText.length / 1e6).toFixed(1)} MB`);
  const clock = { t: T0 };
  const opts = { storeDir, projectionPath, foreignDir: path.join(root, 'foreign'), now: () => clock.t, log: () => {}, timers: false };
  const store = new DocStore(opts);
  store.boot({ readTrackedText: () => trackedText, legacyRevision: 0 });

  // A commit of ops (the CLI, the mailbox, new tabs): set one leaf with its prev.
  const opTimes: number[] = [];
  for (let i = 0; i < 9; i++) {
    const cur = store.peek('doc-perf-3')!.topic;
    const t0 = performance.now();
    const r = store.commitDocOps('doc-perf-3', [{ k: 'set', p: ['topic'], pv: cur, nv: `Tema ${i}` }], ctx, { mode: 'checked' });
    opTimes.push(performance.now() - t0);
    assert.equal(r.status, 'applied');
  }
  // The suite runs files in parallel and they compete for fsync: the budget applies to the cost of the work (the
  // fastest run); the median only guards against a real regression.
  t.diagnostic(`op commit min ${Math.min(...opTimes).toFixed(1)} ms, median ${median(opTimes).toFixed(1)} ms`);
  assert.ok(Math.min(...opTimes) < 50, `op commit ${Math.min(...opTimes).toFixed(1)} ms ≥ 50 ms`);
  assert.ok(median(opTimes) < 100, `op commit median ${median(opTimes).toFixed(1)} ms ≥ 100 ms`);

  // A legacy whole-list write: a deep-cloned 16-doc list where one doc changed.
  const listTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    const list = store.readClones();
    const d = list[5] as any;
    d.clips[10] = { ...d.clips[10], videoPrompt: `Clip 11: edited ${i}` };
    const t0 = performance.now();
    const r = store.commitLegacyList(list, ctx);
    listTimes.push(performance.now() - t0);
    assert.equal(r.changed.length, 1);
  }
  t.diagnostic(`legacy list commit min ${Math.min(...listTimes).toFixed(1)} ms, median ${median(listTimes).toFixed(1)} ms`);
  assert.ok(Math.min(...listTimes) < 400, `legacy list commit ${Math.min(...listTimes).toFixed(1)} ms ≥ 400 ms`);
  assert.ok(median(listTimes) < 800, `legacy list commit median ${median(listTimes).toFixed(1)} ms ≥ 800 ms`);
  store.flushSync();

  // A 30-day journal at keystroke volume (lines below the checkpoints' revs, as after normal checkpointing).
  const journal = new Journal(path.join(storeDir, 'journal'));
  const minRev = Math.min(...store.peekAll().map((d) => d.rev as number));
  const N = 20_000;
  const byFile = new Map<string, string[]>();
  for (let i = 0; i < N; i++) {
    const docId = `doc-perf-${i % 16}`;
    const at = T0 - 30 * 24 * 3600 * 1000 + Math.floor((i / N) * 30 * 24 * 3600 * 1000);
    const rev = minRev - N + i;
    const line: JournalLine = {
      seq: rev,
      rev,
      docId,
      at,
      origin: { kind: 'tab', actor: 'tab', deviceKey: 'k' },
      ops: [{ p: ['voiceoverScript'], k: 'set', ph: 'a'.repeat(32), nh: 'b'.repeat(32), pv: text(i, 300), nv: text(i + 1, 300) }],
    };
    const file = journal.fileFor(docId, at);
    const list = byFile.get(file) || [];
    list.push(JSON.stringify(line));
    byFile.set(file, list);
  }
  for (const [file, lines] of byFile) {
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    fs.writeFileSync(file, `${lines.join('\n')}\n${prev}`);
  }
  const t0 = performance.now();
  const s2 = new DocStore(opts);
  const rep = s2.boot({ readTrackedText: () => trackedText, legacyRevision: 0 });
  const bootMs = performance.now() - t0;
  assert.equal(rep.docs, 16);
  t.diagnostic(`boot with ${N} journal lines: ${bootMs.toFixed(0)} ms`);
  assert.ok(bootMs < 3000, `boot ${bootMs.toFixed(0)} ms ≥ 3 s`);
  const t1 = performance.now();
  s2.buildIndex();
  t.diagnostic(`leaf index after listen: ${(performance.now() - t1).toFixed(0)} ms, ${JSON.stringify(s2.index.stats())}`);
});

test('performance: a stale whole-list write that rewrites every line of a 366 KB rawClipsText, and its restore', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docstore-perf-raw-'));
  const lines: string[] = ['HEADER', ''];
  for (let k = 1; k <= 300; k++) lines.push(`Image ${k}: ${text(k, 560)}`, '', `Clip ${k}: ${text(k + 7, 560)}`, '');
  const raw = lines.join('\n');
  const docs = [{ id: 'doc-raw', title: 'R', updatedAt: new Date(T0).toISOString(), rawClipsText: raw, topic: 't' }];
  const clock = { t: T0 };
  const store = new DocStore({
    storeDir: path.join(root, 'doc-store'),
    projectionPath: path.join(root, 'live.json'),
    foreignDir: path.join(root, 'foreign'),
    now: () => clock.t,
    log: () => {},
    timers: false,
  });
  store.boot({ readTrackedText: () => JSON.stringify(docs), legacyRevision: 0 });
  t.diagnostic(`rawClipsText ${(raw.length / 1024).toFixed(0)} KB`);
  const rev0 = store.peek('doc-raw')!.rev as number;
  const stale = store.readClones();
  // Another writer moves current on (so the stale copy takes the diff branch).
  const l = store.readClones();
  l[0].topic = 'moved on';
  store.commitLegacyList(l, ctx);
  (stale[0] as any).rawClipsText = raw.replace(/^(Image|Clip) (\d+): /gm, '$1 $2: edited ');
  const t0 = performance.now();
  const r = store.commitLegacyList(stale, ctx);
  const ms = performance.now() - t0;
  assert.equal(r.changed.length, 1);
  assert.equal(store.peek('doc-raw')!.topic, 'moved on');
  t.diagnostic(`diff-branch write of 600 line edits: ${ms.toFixed(0)} ms`);
  assert.ok(ms < 400, `${ms.toFixed(0)} ms ≥ 400 ms`);
  const t1 = performance.now();
  const res = store.restore('doc-raw', rev0, { paths: [['rawClipsText']] }, ctx);
  const ms2 = performance.now() - t1;
  assert.equal(res.result!.status, 'applied');
  assert.equal(store.peek('doc-raw')!.rawClipsText, raw);
  t.diagnostic(`restore of ${res.ops.length} line ops: ${ms2.toFixed(0)} ms`);
  assert.ok(ms2 < 400, `${ms2.toFixed(0)} ms ≥ 400 ms`);
});
