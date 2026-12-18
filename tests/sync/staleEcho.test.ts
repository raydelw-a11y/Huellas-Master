import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { diffLeaves } from '../../src/sync/core/leaves.ts';
import { checkStaleEcho, senderK, type EchoInput } from '../../src/sync/core/staleEcho.ts';
import { isOwnEntry, keffFor, knownLineages, parseStamp } from '../../src/sync/core/copyStamp.ts';
import { LeafIndex } from '../../server/docStore/index.ts';
import type { JournalLine, Origin } from '../../server/docStore/journal.ts';
import { appendFilterLog, filterLogLine, FILTER_LOG_MAX_PATHS } from '../../server/docStore/filterLog.ts';
import { echoMode } from '../../server/docStore/flags.ts';
import { fixture, requestCtx, tempDir } from './liveDocsKit.ts';

const T = Date.parse('2026-12-16T10:00:00.000Z');
const AGENT: Origin = { kind: 'agent', actor: 'agent', deviceKey: 'cli:local' };
const OTHER_TAB: Origin = { kind: 'tab', actor: 'tab', deviceKey: 'dev-2:tunnel' };

/** A journal line holding exactly the ops the store would journal for before → after (same path shapes). */
function lineFor(rev: number, before: any, after: any, origin: Origin = AGENT, extra: Partial<Origin> = {}): JournalLine {
  return {
    seq: rev,
    rev,
    docId: 'doc-a',
    at: T + rev * 1000,
    origin: { ...origin, ...extra },
    ops: diffLeaves(before, after).map((o) => ({ p: o.p, k: o.k, ph: hashValue(o.pv), nh: hashValue(o.nv) })),
  };
}

function indexOf(lines: JournalLine[]): LeafIndex {
  const index = new LeafIndex();
  for (const l of lines) index.addLine(l);
  index.ready = true;
  return index;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as any)[k]);
  }
  return v;
}

const S0 = {
  id: 'doc-a',
  topic: 'Roma',
  updatedAt: '2026-12-16T10:00:10.000Z',
  promptConfig: { X: 'a', TEMA_VIDEO: 'Roma', REMOTE_GEMINI_STAGE_STATUS: 'running' },
  clips: [
    { id: 'c1', clipNumber: 1, videoPrompt: 'Clip 1: puerto' },
    { id: 'c40', clipNumber: 40, videoPrompt: 'Clip 40: mercado' },
  ],
};
const K = 10;

function base(over: Partial<EchoInput>): EchoInput {
  return {
    docId: 'doc-a',
    current: S0,
    incoming: S0,
    currentRev: 30,
    firstBootSeq: 5,
    sender: 'tab',
    hasPutInfo: true,
    index: indexOf([]),
    ...over,
  };
}

const reasons = (r: { decisions: Array<{ path: unknown[]; reason: string }> }) =>
  r.decisions.map((d) => `${JSON.stringify(d.path)}:${d.reason}`).sort();

test('R1: an agent sets X after the tab\'s base; the tab\'s old-protocol body re-sends X: raw echo, its topic applies', () => {
  const S1 = { ...S0, promptConfig: { ...S0.promptConfig, X: 'b' } };
  const index = indexOf([lineFor(K + 1, S0, S1)]);
  const body = { ...S0, topic: 'Roma imperial' }; // the whole doc as the tab held it at K, topic edited
  const r = checkStaleEcho(base({ current: S1, incoming: body, index, rev: K, patchKeys: ['topic', 'promptConfig'] }));
  assert.equal(r.k, K);
  assert.equal(r.kSource, 'bodyRev');
  assert.deepEqual(reasons(r), ['["promptConfig","X"]:raw-echo']);
  assert.equal(r.decisions[0].matchedRev, K + 1);
  // The same body sent with the rev it really saw (after the agent's change) is not an echo.
  assert.deepEqual(checkStaleEcho(base({ current: S1, incoming: body, index, rev: K + 1 })).decisions, []);
});

test('patch keys restrict the check; a value nobody ever had is not an echo', () => {
  const S1 = { ...S0, topic: 'Roma 2', promptConfig: { ...S0.promptConfig, X: 'b' } };
  const index = indexOf([lineFor(K + 1, S0, S1)]);
  const body = { ...S0, promptConfig: { ...S0.promptConfig, X: 'z' } };
  const r = checkStaleEcho(base({ current: S1, incoming: body, index, rev: K, patchKeys: ['topic'] }));
  assert.deepEqual(reasons(r), ['["topic"]:raw-echo'], 'promptConfig is outside the patch keys');
  const all = checkStaleEcho(base({ current: S1, incoming: body, index, rev: K }));
  assert.deepEqual(reasons(all), ['["topic"]:raw-echo'], 'X = z was never a value: applied');
});

test('an intermediate value of a compacted burst is an echo too', () => {
  const index = new LeafIndex();
  index.addLine({
    seq: 20, rev: 20, docId: 'doc-a', at: T, origin: OTHER_TAB,
    ops: [{ p: ['topic'], k: 'set', ph: hashValue('A'), nh: hashValue('D'), mids: [{ rev: 18, ph: hashValue('A'), nh: hashValue('B') }, { rev: 19, ph: hashValue('B'), nh: hashValue('C') }] }],
  });
  index.ready = true;
  const current = { ...S0, topic: 'D' };
  const r = checkStaleEcho(base({ current, incoming: { ...current, topic: 'B' }, index, rev: K }));
  assert.deepEqual(reasons(r), ['["topic"]:raw-echo']);
});

test('K: rev above the current rev counts as missing; a rev-less tab full copy is fill-only; a rev-less tab patch uses the store start', () => {
  assert.deepEqual(senderK(base({ rev: 99 })), { k: null, kSource: 'no-rev-full', fillOnly: true, aboveCurrent: true });
  assert.deepEqual(senderK(base({ rev: undefined, hasPutInfo: false })), { k: null, kSource: 'no-rev-full', fillOnly: true, aboveCurrent: false });
  assert.deepEqual(senderK(base({ rev: undefined, patchKeys: ['topic'] })), { k: 5, kSource: 'store-start', fillOnly: false, aboveCurrent: false });
  assert.deepEqual(senderK(base({ sender: 'github-pages', rev: 12 })), { k: 12, kSource: 'remoteRev-unstamped', fillOnly: false, aboveCurrent: false });
  const stamp = { lin: 'tP.1', seq: 1, at: '2026-12-16T10:00:00.000Z' };
  assert.equal(senderK(base({ sender: 'github-pages', rev: 12, stamp })).kSource, 'remoteRev', 'a stamped Pages copy');
  assert.equal(senderK(base({ sender: 'github-pages' })).kSource, 'no-remote-rev');
});

test('K for a rev-less agent: the commit that set its updatedAt, else the newest one by then, else the first boot', () => {
  const U1 = '2026-12-16T10:00:12.000Z';
  const index = indexOf([lineFor(12, { updatedAt: 'x' }, { updatedAt: U1 }), lineFor(15, { updatedAt: U1 }, { updatedAt: 'y' })]);
  assert.deepEqual(senderK(base({ sender: 'agent', bodyUpdatedAt: U1, index })), { k: 12, kSource: 'updatedAt', fillOnly: false, aboveCurrent: false });
  // No exact value: the newest commit at or before that time (rev 12 is at T+12 s).
  const r = senderK(base({ sender: 'agent', bodyUpdatedAt: new Date(T + 13_000).toISOString(), index }));
  assert.deepEqual(r, { k: 12, kSource: 'updatedAt-time', fillOnly: false, aboveCurrent: false });
  assert.equal(senderK(base({ sender: 'agent', index })).kSource, 'first-boot');
  assert.equal(senderK(base({ sender: 'agent', index })).fillOnly, false, 'the store-start horizon never turns into fill-only');
});

test('fill-only: a rev-less full copy (the load-time upload) is listed for every non-empty leaf it changes', () => {
  const current = { ...S0, topic: 'Roma 2', notes: '' };
  const body = { ...S0, notes: 'nuevo' };
  const r = checkStaleEcho(base({ current, incoming: body, hasPutInfo: false, rev: undefined }));
  assert.equal(r.fillOnly, true);
  assert.deepEqual(reasons(r), ['["topic"]:fill-only'], 'an empty leaf it fills is not listed');
});

test('server-owned STATUS/ACK keys and lossy artifacts are listed whatever K is', () => {
  const current = { ...S0, compiledMasterPrompt: 'P'.repeat(500), cover: 'data:image/png;base64,AAAA' };
  const body = { ...current, compiledMasterPrompt: 'P'.repeat(200), cover: '', promptConfig: { ...S0.promptConfig, REMOTE_GEMINI_STAGE_STATUS: 'done' } };
  const r = checkStaleEcho(base({ current, incoming: body, rev: 29 }));
  assert.deepEqual(reasons(r), ['["compiledMasterPrompt"]:lossy', '["cover"]:lossy', '["promptConfig","REMOTE_GEMINI_STAGE_STATUS"]:server-owned']);
});

test('R1i membership: an element removed elsewhere after K comes back in a stale body: dropped, or «edited here» when changed', () => {
  const S1 = { ...S0, clips: [S0.clips[0]] }; // device B deletes clip 40 at K+1
  const index = indexOf([lineFor(K + 1, S0, S1, OTHER_TAB)]);
  const stale = checkStaleEcho(base({ current: S1, incoming: S0, index, rev: K }));
  assert.deepEqual(stale.decisions.map((d) => d.reason), ['membership-drop']);
  const edited = { ...S0, clips: [S0.clips[0], { ...S0.clips[1], videoPrompt: 'Clip 40: mercado al alba' }] };
  assert.deepEqual(checkStaleEcho(base({ current: S1, incoming: edited, index, rev: K })).decisions.map((d) => d.reason), ['removed-edited-here']);
});

test('membership: the version the sender held at K counts, even when fields were edited before the removal', () => {
  const S1 = { ...S0, clips: [S0.clips[0], { ...S0.clips[1], videoPrompt: 'Clip 40: editado' }] };
  const S2 = { ...S0, clips: [S0.clips[0]] };
  const index = indexOf([lineFor(K + 1, S0, S1, OTHER_TAB), lineFor(K + 2, S1, S2, OTHER_TAB)]);
  const atK = (p: any[]) => (p[0] === 'clips' ? S0.clips[1] : undefined);
  const r = checkStaleEcho(base({ current: S2, incoming: S0, index, rev: K, valueAt: atK }));
  assert.deepEqual(r.decisions.map((d) => d.reason), ['membership-drop']);
  const blind = checkStaleEcho(base({ current: S2, incoming: S0, index, rev: K }));
  assert.deepEqual(blind.decisions.map((d) => d.reason), ['removed-edited-here'], 'without valueAt it cannot tell');
});

test('membership: an element added elsewhere after K and missing from the body would be re-inserted', () => {
  const S1 = { ...S0, clips: [...S0.clips, { id: 'c41', clipNumber: 41, videoPrompt: 'Clip 41: nuevo' }] };
  const index = indexOf([lineFor(K + 1, S0, S1, OTHER_TAB)]);
  const r = checkStaleEcho(base({ current: S1, incoming: S0, index, rev: K }));
  assert.deepEqual(r.decisions.map((d) => d.reason), ['membership-reinsert']);
  // The sender's own deletion of an element it knew is not listed.
  const own = checkStaleEcho(base({ current: S1, incoming: S0, index, rev: K + 1 }));
  assert.deepEqual(own.decisions, []);
});

test('copy stamps: entries of a lineage the body knew are its own (toggle-back passes); others are unseen', () => {
  const on = { ...S0, promptConfig: { ...S0.promptConfig, X: 'on' } };
  const index = indexOf([lineFor(K + 1, S0, on, OTHER_TAB, { lin: 'L', lseq: 1 })]);
  const stamp = { lin: 'L', seq: 1, at: S0.updatedAt };
  const own = checkStaleEcho(base({ current: on, incoming: S0, index, rev: K, stamp }));
  assert.deepEqual(own.decisions, [], 'its own toggle back');
  const other = checkStaleEcho(base({ current: on, incoming: S0, index, rev: K, stamp: { lin: 'M', seq: 9, at: S0.updatedAt } }));
  assert.deepEqual(reasons(other), ['["promptConfig","X"]:raw-echo']);
  assert.deepEqual(checkStaleEcho(base({ current: on, incoming: S0, index, rev: K, stamp: 'junk' })).decisions.length, 1, 'a malformed stamp owns nothing');
});

test('copyStamp helpers: strict parsing, knowledge, ownership and container floors', () => {
  assert.equal(parseStamp({ lin: '', seq: 1, at: 'x' }), null);
  assert.equal(parseStamp([1]), null);
  const s = parseStamp({ lin: 'A', seq: 4, at: 't', known: { B: 2 }, c: { clips: 7, promptConfig: 'store-start', bad: 'x' }, u: ['topic', 3] });
  assert.deepEqual(s, { lin: 'A', seq: 4, at: 't', known: { B: 2 }, c: { clips: 7, promptConfig: 'store-start' }, u: ['topic'] });
  const kn = knownLineages(s);
  assert.equal(isOwnEntry(kn, { lin: 'B', lseq: 2 }), true);
  assert.equal(isOwnEntry(kn, { lin: 'B', lseq: 3 }), false);
  assert.equal(isOwnEntry(kn, {}), false);
  assert.equal(keffFor(20, s, 'clips', 5), 7);
  assert.equal(keffFor(20, s, 'promptConfig', 5), 5);
  assert.equal(keffFor(20, s, 'topic', 5), 20);
});

test('GitHub input: only leaves whose value came from the remote copy are checked', () => {
  const S1 = { ...S0, topic: 'Roma 2', promptConfig: { ...S0.promptConfig, X: 'b' } };
  const index = indexOf([lineFor(K + 1, S0, S1, OTHER_TAB)]);
  // The merge kept topic from the remote (stale) but built X itself.
  const merged = { ...S1, topic: 'Roma', promptConfig: { ...S1.promptConfig, X: 'a' } };
  const remote = { ...S0, promptConfig: { ...S0.promptConfig, X: 'remote-x' } };
  const r = checkStaleEcho(base({ sender: 'github-pages', current: S1, incoming: merged, index, rev: K, remote }));
  assert.deepEqual(reasons(r), ['["topic"]:raw-echo']);
});

test('normalizer paths changed after K with no normalizer id are counted, not listed as drops', () => {
  const S1 = { ...S0, clips: [{ ...S0.clips[0], videoPrompt: 'Clip 1: puerto [veo]' }, S0.clips[1]] };
  const index = indexOf([lineFor(K + 1, S0, S1, OTHER_TAB)]);
  const body = { ...S0, clips: [{ ...S0.clips[0], videoPrompt: 'Clip 1: puerto (normalizado)' }, S0.clips[1]] };
  const r = checkStaleEcho(base({ current: S1, incoming: body, index, rev: K }));
  assert.deepEqual(r.decisions.map((d) => d.reason), ['normalizer-mismatch']);
});

test('entries above currentRev (the write\'s own commit when checked after it) are never unseen', () => {
  const S1 = { ...S0, promptConfig: { ...S0.promptConfig, X: 'b' } };
  const index = indexOf([lineFor(31, S0, S1, OTHER_TAB)]);
  assert.deepEqual(checkStaleEcho(base({ current: S1, incoming: S0, index, rev: K, currentRev: 30 })).decisions, []);
});

test('the filter never changes what it is given (frozen inputs) and never throws on junk', () => {
  const S1 = deepFreeze({ ...S0, promptConfig: { ...S0.promptConfig, X: 'b' } });
  const index = indexOf([lineFor(K + 1, S0, S1)]);
  const body = deepFreeze({ ...S0, _k: { junk: true }, rev: 'x' });
  assert.doesNotThrow(() => checkStaleEcho(base({ current: S1, incoming: body, index, rev: 'x', stamp: { lin: 3 } })));
  assert.doesNotThrow(() => checkStaleEcho(base({ current: null, incoming: undefined, index })));
});

test('filter log: values never written, at most MAX_PATHS listed, counts kept; never throws', () => {
  const dir = tempDir('huellas-filterlog-');
  const decisions = Array.from({ length: FILTER_LOG_MAX_PATHS + 5 }, (_, i) => ({ path: ['topic', String(i)], reason: 'fill-only' as const, valueHash: 'h' + i }));
  const line = filterLogLine({ at: T, docId: 'doc-a', curRev: 30, mode: 'log', sender: { kind: 'tab' }, result: { k: null, kSource: 'no-rev-full', fillOnly: true, aboveCurrent: false, checked: 60, decisions }, ms: 1.234 });
  assert.equal(line.decisions.length, FILTER_LOG_MAX_PATHS);
  assert.equal(line.more, 5);
  assert.equal(line.counts['fill-only'], FILTER_LOG_MAX_PATHS + 5);
  assert.equal(appendFilterLog(dir, line), true);
  const text = fs.readFileSync(path.join(dir, 'filter-log', '2026-12-16.jsonl'), 'utf8');
  assert.equal(JSON.parse(text).ms, 1.2);
  const blocked = tempDir('huellas-filterlog-');
  fs.writeFileSync(path.join(blocked, 'filter-log'), 'not a folder');
  assert.equal(appendFilterLog(blocked, line), false);
});

test('flags: absent means log; off stops; enforce runs as log until P2.3', () => {
  assert.equal(echoMode(undefined, 'staleEcho'), 'log');
  assert.equal(echoMode({ docStore: 'on', storeWrites: 'on' }, 'staleEcho'), 'log');
  assert.equal(echoMode({ docStore: 'on', storeWrites: 'on', staleEcho: 'off' }, 'staleEcho'), 'off');
  assert.equal(echoMode({ docStore: 'on', storeWrites: 'on', staleEcho: 'enforce' }, 'staleEcho'), 'enforce');
});

function filterRows(storeDir: string): any[] {
  const dir = path.join(storeDir, 'filter-log');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
    .flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test('through liveDocs.write: a stale tab PUT after an agent change is applied as today and logged (log mode)', async () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  await live.store!.buildIndexAsync();
  const k = live.store!.getDoc('doc-a')!.rev;
  // The agent changes TEMA_VIDEO.
  f.ctx.current = requestCtx({ ua: 'agent', actor: 'agent', putInfo: { docId: 'doc-a', patchKeys: ['promptConfig'] } });
  const agentList = live.readClones();
  agentList.find((d) => d.id === 'doc-a').promptConfig.TEMA_VIDEO = 'Roma imperial';
  assert.ok(live.write(agentList));
  // A tab that read rev k re-sends the old value with a topic edit.
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: k, patchKeys: ['topic', 'promptConfig'] } });
  const tabList = live.readClones();
  const tabDoc = tabList.find((d) => d.id === 'doc-a');
  tabDoc.promptConfig.TEMA_VIDEO = 'Roma';
  tabDoc.topic = 'Roma antigua';
  assert.ok(live.write(tabList));
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.promptConfig.TEMA_VIDEO, 'Roma', 'log mode: nothing dropped');
  assert.equal(stored.topic, 'Roma antigua');
  const rows = filterRows(f.storeDir);
  const tabRow = rows.find((r) => r.sender.kind === 'tab');
  assert.ok(tabRow, 'the tab write has a line');
  assert.equal(tabRow.k, k);
  assert.deepEqual(tabRow.decisions.map((d: any) => [d.path, d.reason]), [['promptConfig/TEMA_VIDEO', 'raw-echo']]);
  assert.equal(JSON.stringify(rows).includes('Roma imperial'), false, 'values never go in the log');
  const st = (live.status() as any).counters.staleEcho;
  assert.equal(st.byReason['raw-echo'], 1);
  assert.ok(st.checked >= 2);
});

test('through liveDocs.write: a rev-less full-copy PUT runs fill-only; another route (server-computed) is not judged; flag off writes nothing', async () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  live.bootSync();
  await live.store!.buildIndexAsync();
  // 12/18/2026: a route other than the doc's PUT computes its change on the stored doc: not a copy, not judged
  f.ctx.current = requestCtx({ method: 'POST', route: '/api/flow/purge-discarded-clip' });
  const viaRoute = live.readClones();
  viaRoute.find((d) => d.id === 'doc-b').topic = 'Paris (ruta)';
  assert.ok(live.write(viaRoute));
  assert.equal(filterRows(f.storeDir).length, 0, 'a server-computed route write is not judged');
  // a tab PUT of the whole doc with no rev: fill-only
  f.ctx.current = requestCtx({ route: '/api/documentaries/doc-b', putInfo: { docId: 'doc-b' } });
  const list = live.readClones();
  list.find((d) => d.id === 'doc-b').topic = 'Paris viejo';
  assert.ok(live.write(list));
  const rows = filterRows(f.storeDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].docId, 'doc-b');
  assert.equal(rows[0].fillOnly, true);
  assert.deepEqual(rows[0].decisions.map((d: any) => d.reason), ['fill-only']);
  f.setConfig({ docStore: 'on', staleEcho: 'off' });
  const list2 = live.readClones();
  list2.find((d) => d.id === 'doc-b').topic = 'Paris otra vez';
  assert.ok(live.write(list2));
  assert.equal(filterRows(f.storeDir).length, 1, 'off: no new line');
});
test('through liveDocs.write: index not ready skips the check and counts it', () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  live.bootSync();
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: 1 } });
  const list = live.readClones();
  list[0].topic = 'cambio';
  assert.ok(live.write(list));
  assert.equal((live.status() as any).counters.staleEcho.skipped, 1);
  assert.equal(filterRows(f.storeDir).length, 0);
});

test('12/17: a rev-less agent with no known base putting back an older value is agent-no-base; with an updatedAt base it stays raw-echo', () => {
  const U1 = S0.updatedAt;
  const S1 = { ...S0, updatedAt: '2026-12-16T10:00:11.000Z', promptConfig: { ...S0.promptConfig, X: 'b' } };
  const index = indexOf([lineFor(K, { updatedAt: 'x' }, { updatedAt: U1 }), lineFor(K + 1, S0, S1)]);
  const body = { ...S1, promptConfig: { ...S1.promptConfig, X: 'a' } };
  const noBase = checkStaleEcho(base({ sender: 'agent', current: S1, incoming: body, index }));
  assert.equal(noBase.kSource, 'first-boot');
  assert.deepEqual(reasons(noBase), ['["promptConfig","X"]:agent-no-base']);
  const withBase = checkStaleEcho(base({ sender: 'agent', current: S1, incoming: { ...body, updatedAt: U1 }, bodyUpdatedAt: U1, index }));
  assert.equal(withBase.kSource, 'updatedAt');
  assert.deepEqual(reasons(withBase).filter((x) => x.includes('"X"')), ['["promptConfig","X"]:raw-echo']);
});

test('own-superseded: a keystroke PUT that arrives after a later save of the same lineage is dropped (12/18/2026)', () => {
  const TAB: Origin = { kind: 'tab', actor: 'tab', deviceKey: 'dev-1:local' };
  const A = { ...S0, thumbnailPrompt: 'prueba' };
  const B = { ...S0, thumbnailPrompt: 'prueba P5' };
  const C = { ...S0, thumbnailPrompt: 'prueba P5b' };
  // the tab's saves seq 9 and 10 already applied (they reached the server first)
  const index = indexOf([
    lineFor(K + 1, A, B, TAB, { lin: 'tA.446', lseq: 9 }),
    lineFor(K + 2, B, C, TAB, { lin: 'tA.446', lseq: 10 }),
  ]);
  const at = S0.updatedAt;
  const nowMs = T + (K + 5) * 1000; // the later saves are seconds old
  // seq 7 («prueba ») arrives late: older than seq 10 of the same lineage on that path
  const late = checkStaleEcho(
    base({ current: C, incoming: { ...S0, thumbnailPrompt: 'prueba ' }, index, rev: K, currentRev: K + 2,
      patchKeys: ['thumbnailPrompt'], stamp: { lin: 'tA.446', seq: 7, at }, bodyUpdatedAt: at, nowMs })
  );
  assert.deepEqual(reasons(late), ['["thumbnailPrompt"]:own-superseded']);
  // a stamp not written with the body's updatedAt (an old bundle carrying it along) is not trusted for this rule
  const untrusted = checkStaleEcho(
    base({ current: C, incoming: { ...S0, thumbnailPrompt: 'prueba ' }, index, rev: K, currentRev: K + 2,
      patchKeys: ['thumbnailPrompt'], stamp: { lin: 'tA.446', seq: 7, at }, bodyUpdatedAt: '2026-12-16T09:00:00.000Z', nowMs })
  );
  assert.ok(!reasons(untrusted).some((r) => r.endsWith(':own-superseded')));
  assert.ok([K + 1, K + 2].includes(late.decisions[0].matchedRev!), 'a later save of the same lineage');
  // a newer keystroke of the same lineage (seq 11) knows seq 9 and 10: nothing unseen, it applies
  const next = checkStaleEcho(
    base({ current: C, incoming: { ...S0, thumbnailPrompt: 'prueba P5b!' }, index, rev: K, currentRev: K + 2,
      patchKeys: ['thumbnailPrompt'], stamp: { lin: 'tA.446', seq: 11, at }, bodyUpdatedAt: at, nowMs })
  );
  assert.deepEqual(reasons(next), []);
  // another tab's lineage writing a new value is not «own-superseded» (and it is no echo either)
  const other = checkStaleEcho(
    base({ current: C, incoming: { ...S0, thumbnailPrompt: 'otra' }, index, rev: K, currentRev: K + 2,
      patchKeys: ['thumbnailPrompt'], stamp: { lin: 'tB.1', seq: 3, at }, bodyUpdatedAt: at, nowMs })
  );
  assert.deepEqual(reasons(other), []);
  // a retry of the same save (same seq 10) is no regression
  const retry = checkStaleEcho(
    base({ current: C, incoming: C, index, rev: K, currentRev: K + 2, patchKeys: ['thumbnailPrompt'], stamp: { lin: 'tA.446', seq: 10, at }, bodyUpdatedAt: at, nowMs })
  );
  assert.deepEqual(reasons(retry), []);
});

test('own-superseded: type then undo (the later save left the path as it was), only tabs, only recent', () => {
  const TAB: Origin = { kind: 'tab', actor: 'tab', deviceKey: 'dev-1:local' };
  const A = { ...S0, thumbnailPrompt: 'prueba', updatedAt: '2026-12-16T10:00:11.000Z' };
  // seq 8 (undo back to «prueba») arrived first: only updatedAt changed, no entry on thumbnailPrompt
  const A2 = { ...A, updatedAt: '2026-12-16T10:00:12.000Z' };
  const index = indexOf([lineFor(K + 1, A, A2, TAB, { lin: 'tA.9', lseq: 8 })]);
  const at = '2026-12-16T10:00:11.500Z';
  const body = { ...A, thumbnailPrompt: 'pruebax', updatedAt: at };
  const mk = (over: Partial<EchoInput>) =>
    checkStaleEcho(base({ current: A2, incoming: body, index, rev: K, currentRev: K + 1, patchKeys: ['thumbnailPrompt'],
      stamp: { lin: 'tA.9', seq: 7, at }, bodyUpdatedAt: at, nowMs: T + (K + 4) * 1000, ...over }));
  assert.deepEqual(
    reasons(mk({})),
    ['["thumbnailPrompt"]:own-superseded', '["updatedAt"]:own-superseded'],
    'the late «pruebax» never overwrites the undo, nor moves updatedAt back'
  );
  assert.ok(!reasons(mk({ sender: 'github-pages' })).some((r) => r.endsWith(':own-superseded')), 'tabs only');
  assert.ok(!reasons(mk({ sender: 'agent' })).some((r) => r.endsWith(':own-superseded')), 'tabs only');
  // a later save of the same lineage id made long ago (another page instance, 10 minutes before) does not count
  assert.ok(!reasons(mk({ nowMs: T + (K + 1) * 1000 + 10 * 60 * 1000 })).some((r) => r.endsWith(':own-superseded')), 'recent only');
});
