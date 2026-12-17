import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { LeafIndex } from '../../server/docStore/index.ts';
import type { JournalLine, Origin } from '../../server/docStore/journal.ts';
import { AGENT_ECHO_HINT, appendAgentEchoLog, checkAgentEcho } from '../../server/docStore/agentEcho.ts';
import { fixture, requestCtx, tempDir } from './liveDocsKit.ts';

const T = Date.parse('2026-12-13T10:00:00.000Z');
const TAB: Origin = { kind: 'tab', actor: 'tab', deviceKey: 'dev-1:local' };

function line(rev: number, ops: Array<{ p: any[]; pv?: unknown; nv?: unknown; mids?: any[] }>, origin: Origin = TAB): JournalLine {
  return {
    seq: rev,
    rev,
    docId: 'doc-a',
    at: T + rev * 1000,
    origin,
    ops: ops.map((o) => ({ p: o.p, k: 'set' as const, ph: hashValue(o.pv), nh: hashValue(o.nv), ...(o.mids ? { mids: o.mids } : {}) })),
  };
}

function indexOf(lines: JournalLine[]): LeafIndex {
  const index = new LeafIndex();
  for (const l of lines) index.addLine(l);
  index.ready = true;
  return index;
}

const CURRENT = {
  id: 'doc-a',
  rev: 30,
  topic: 'Roma',
  updatedAt: '2026-12-13T10:00:30.000Z',
  promptConfig: { TEMA_VIDEO: 'Roma 2', ESTILO: 'cine', REMOTE_GEMINI_STAGE_STATUS: 'done' },
};

test('a rev-less agent PUT: its stale promptConfig keys are listed as would-drops (R38, R102)', () => {
  const index = indexOf([line(10, [{ p: ['promptConfig', 'TEMA_VIDEO'], pv: 'Roma', nv: 'Roma 2' }])]);
  const incoming = { ...CURRENT, promptConfig: { ...CURRENT.promptConfig, TEMA_VIDEO: 'Roma' } };
  const r = checkAgentEcho({ current: CURRENT, incoming, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a' }, index });
  assert.deepEqual(r.wouldDrop, [['promptConfig', 'TEMA_VIDEO']]);
  assert.equal(r.k, 5);
  assert.equal(r.kSource, 'first-boot');
  // A value nobody ever had is not an echo.
  const fresh = { ...CURRENT, promptConfig: { ...CURRENT.promptConfig, TEMA_VIDEO: 'Lima' } };
  assert.deepEqual(checkAgentEcho({ current: CURRENT, incoming: fresh, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a' }, index }).wouldDrop, []);
});

test('K: the body rev when not above the current rev; a future rev counts as rev-less', () => {
  const index = indexOf([line(10, [{ p: ['promptConfig', 'TEMA_VIDEO'], pv: 'Roma', nv: 'Roma 2' }])]);
  const incoming = { ...CURRENT, promptConfig: { ...CURRENT.promptConfig, TEMA_VIDEO: 'Roma' } };
  const seen = checkAgentEcho({ current: CURRENT, incoming, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a', bodyRev: 10 }, index });
  assert.deepEqual(seen.wouldDrop, [], 'the agent read rev 10: that change is its own base');
  assert.equal(seen.kSource, 'bodyRev');
  const future = checkAgentEcho({ current: CURRENT, incoming, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a', bodyRev: 99 }, index });
  assert.equal(future.kSource, 'first-boot');
  assert.equal(future.wouldDrop.length, 1);
});

test('K is raised to the commit that set the body\'s updatedAt (J35)', () => {
  const U1 = '2026-12-13T10:00:12.000Z';
  const index = indexOf([
    line(10, [{ p: ['promptConfig', 'TEMA_VIDEO'], pv: 'Roma', nv: 'Roma 2' }]),
    line(12, [{ p: ['updatedAt'], pv: '2026-12-13T10:00:10.000Z', nv: U1 }]),
    line(15, [{ p: ['promptConfig', 'ESTILO'], pv: 'documental', nv: 'cine' }]),
  ]);
  const incoming = { ...CURRENT, promptConfig: { ...CURRENT.promptConfig, TEMA_VIDEO: 'Roma', ESTILO: 'documental' } };
  const r = checkAgentEcho({ current: CURRENT, incoming, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a', bodyUpdatedAt: U1 }, index });
  assert.equal(r.k, 12);
  assert.equal(r.kSource, 'updatedAt');
  assert.deepEqual(r.wouldDrop, [['promptConfig', 'ESTILO']], 'rev 10 was seen; rev 15 was not');
});

test('server-owned keys (rev, REMOTE_* status/ACK) are ignored; id, createdAt and updatedAt are ordinary leaves', () => {
  const index = indexOf([
    line(10, [{ p: ['promptConfig', 'REMOTE_GEMINI_STAGE_STATUS'], pv: 'running', nv: 'done' }]),
    line(11, [{ p: ['topic'], pv: 'Roma vieja', nv: 'Roma' }]),
  ]);
  const incoming = { ...CURRENT, rev: 3, topic: 'Roma vieja', promptConfig: { ...CURRENT.promptConfig, REMOTE_GEMINI_STAGE_STATUS: 'running' } };
  const r = checkAgentEcho({ current: CURRENT, incoming, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a' }, index });
  assert.deepEqual(r.wouldDrop, [['topic']]);
});

test('patch keys restrict the check to their containers', () => {
  const index = indexOf([
    line(10, [{ p: ['promptConfig', 'TEMA_VIDEO'], pv: 'Roma', nv: 'Roma 2' }]),
    line(11, [{ p: ['topic'], pv: 'Roma vieja', nv: 'Roma' }]),
  ]);
  const incoming = { ...CURRENT, topic: 'Roma vieja', promptConfig: { ...CURRENT.promptConfig, TEMA_VIDEO: 'Roma' } };
  const r = checkAgentEcho({ current: CURRENT, incoming, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a', patchKeys: ['topic'] }, index });
  assert.deepEqual(r.wouldDrop, [['topic']]);
});

test('an intermediate value of a compacted burst is an echo too', () => {
  const mids = [
    { rev: 18, ph: hashValue('A'), nh: hashValue('B') },
    { rev: 19, ph: hashValue('B'), nh: hashValue('C') },
  ];
  const index = indexOf([line(20, [{ p: ['topic'], pv: 'A', nv: 'D', mids }])]);
  const current = { ...CURRENT, topic: 'D' };
  const r = checkAgentEcho({ current, incoming: { ...current, topic: 'B' }, currentRev: 30, firstBootSeq: 5, put: { docId: 'doc-a' }, index });
  assert.deepEqual(r.wouldDrop, [['topic']]);
});

test('appendAgentEchoLog: one line per check in filter-log/agent-<day>.jsonl; never throws', () => {
  const dir = tempDir('huellas-agentlog-');
  appendAgentEchoLog(dir, { at: T, docId: 'doc-a', route: 'PUT /api/documentaries/doc-a', actor: 'agent', k: 5, kSource: 'first-boot', wouldDrop: ['topic'] });
  const file = path.join(dir, 'filter-log', 'agent-2026-12-13.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows[0].wouldDrop, ['topic']);
  const blocked = tempDir('huellas-agentlog-');
  fs.writeFileSync(path.join(blocked, 'filter-log'), 'not a folder');
  assert.doesNotThrow(() => appendAgentEchoLog(blocked, { at: T, docId: 'x', route: 'r', k: 0, kSource: 'first-boot', wouldDrop: [] }));
});

test('through liveDocs.write: an agent PUT with a stale value is applied, logged and warned (log mode)', async () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  await live.store!.buildIndexAsync();
  assert.equal(live.store!.index.ready, true);
  f.ctx.current = requestCtx();
  const tabList = live.readClones();
  tabList.find((d) => d.id === 'doc-a').promptConfig.TEMA_VIDEO = 'Roma imperial';
  assert.ok(live.write(tabList));
  const agentCtx = requestCtx({ ua: 'agent', actor: 'agent', putInfo: { docId: 'doc-a', patchKeys: ['promptConfig'] } });
  f.ctx.current = agentCtx;
  const agentList = live.readClones();
  agentList.find((d) => d.id === 'doc-a').promptConfig.TEMA_VIDEO = 'Roma';
  assert.ok(live.write(agentList));
  assert.equal(live.store!.peek('doc-a')?.promptConfig && (live.store!.peek('doc-a')!.promptConfig as any).TEMA_VIDEO, 'Roma', 'nothing dropped');
  assert.deepEqual(agentCtx.staleEchoWarning, { staleEchoDropped: ['promptConfig/TEMA_VIDEO'], hint: AGENT_ECHO_HINT, mode: 'log' });
  const logDir = path.join(f.storeDir, 'filter-log');
  const rows = fs
    .readdirSync(logDir)
    .filter((n) => n.startsWith('agent-')) // P2.1's filter log (YYYY-MM-DD.jsonl) shares the folder
    .flatMap((n) => fs.readFileSync(path.join(logDir, n), 'utf8').trim().split('\n'))
    .map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].route, 'PUT /api/documentaries/doc-a');
  assert.deepEqual(rows[0].wouldDrop, ['promptConfig/TEMA_VIDEO']);
  assert.equal((live.status() as any).counters.agentEchoLogged, 1);
  // A tab PUT is never checked.
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a' } });
  const tab2 = live.readClones();
  tab2.find((d) => d.id === 'doc-a').promptConfig.TEMA_VIDEO = 'Roma imperial';
  assert.ok(live.write(tab2));
  assert.equal((live.status() as any).counters.agentEchoLogged, 1);
});

test('index not ready: the agent check is skipped and counted', () => {
  const f = fixture({ config: { docStore: 'on' } });
  const live = f.make();
  live.bootSync();
  const ctx = requestCtx({ ua: 'agent', actor: 'agent', putInfo: { docId: 'doc-a' } });
  f.ctx.current = ctx;
  const list = live.readClones();
  list[0].topic = 'cambio de agente';
  assert.ok(live.write(list));
  const st = live.status() as any;
  assert.equal(st.counters.agentEchoSkipped, 1);
  assert.equal(st.counters.agentEchoLogged, 0);
  assert.equal(ctx.staleEchoWarning, undefined);
});
