/**
 * P2.1 L3 (log mode): remote orders (REMOTE_*_COMMAND_JSON) classified as new or as echoes of a known order, and the
 * normalized echo (R1c): a stale tab's copy that differs from the doc at its base only by the client normalizer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { checkStaleEcho, classifyCommand, parseCommand, type EchoInput } from '../../src/sync/core/staleEcho.ts';
import { normalizeDocumentaryVoiceoverAudio } from '../../src/sync/core/clientNormalize.ts';
import { LeafIndex } from '../../server/docStore/index.ts';
import type { JournalLine } from '../../server/docStore/journal.ts';
import { runtimeOf } from '../../server/docStore/origin.ts';
import { normalizerFiles, normalizerId, normalizerIdOfClientBuild } from '../../scripts/normalizerId.mjs';
import { fixture, requestCtx } from './liveDocsKit.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const cmd = (commandId: string, requestedAt: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ commandId, requestedAt, prompt: 'Haz la etapa 2', stageNumber: 2, ...extra });

test('remote orders: new only with a different commandId and a newer requestedAt; the derived status runs the enqueue\'s checks', () => {
  assert.equal(parseCommand('no json'), null);
  assert.equal(parseCommand(JSON.stringify({ requestedAt: 1 })), null, 'no commandId');
  assert.deepEqual(parseCommand(cmd('c1', 5))?.commandId, 'c1');
  const K = 'REMOTE_GEMINI_STAGE_COMMAND_JSON';
  const c1 = cmd('c1', NOW - 60_000);
  const c2 = cmd('c2', NOW - 30_000);
  assert.deepEqual(classifyCommand(K, c2, c1, { nowMs: NOW }), { kind: 'echo' }, 'an older order re-sent');
  assert.deepEqual(classifyCommand(K, c1, cmd('c1', NOW), { nowMs: NOW }), { kind: 'echo' }, 'same id, newer time');
  assert.deepEqual(classifyCommand(K, c2, cmd('c3', NOW - 40_000), { nowMs: NOW }), { kind: 'echo' }, 'new id, older time');
  assert.deepEqual(classifyCommand(K, c1, c2, { nowMs: NOW }), { kind: 'new', derived: 'running' });
  assert.deepEqual(classifyCommand(K, undefined, c2, { nowMs: NOW }), { kind: 'new', derived: 'running' });
  assert.deepEqual(classifyCommand(K, c1, c2, { nowMs: NOW, ackId: 'c2' }), { kind: 'new', derived: 'failed: ya procesada' });
  assert.equal(classifyCommand(K, undefined, cmd('c4', NOW - 3 * 3600_000), { nowMs: NOW })?.derived, 'failed: más de 2 h');
  assert.deepEqual(classifyCommand(K, c1, JSON.stringify({ commandId: 'c5', requestedAt: NOW }), { nowMs: NOW }), {
    kind: 'new',
    derived: 'failed: sin prompt',
  });
  assert.deepEqual(classifyCommand('REMOTE_RENAME_COMMAND_JSON', null, JSON.stringify({ commandId: 'r1', requestedAt: NOW, newName: 'X' }), { nowMs: NOW }), {
    kind: 'new',
    derived: 'running',
  });
  assert.equal(classifyCommand(K, c1, '', { nowMs: NOW }), null, 'a cleared order is judged by the ordinary rules');
});

// ---------------------------------------------------------------------------------------------------------------
// pure: the normalized echo
// ---------------------------------------------------------------------------------------------------------------

const AGENT = { kind: 'agent' as const, actor: 'agent', deviceKey: 'cli:local' };
function line(rev: number, p: any[], before: unknown, after: unknown): JournalLine {
  return {
    v: 1,
    docId: 'doc-x',
    rev,
    at: rev,
    origin: AGENT,
    ops: [{ p, k: before === undefined ? 'insert' : after === undefined ? 'remove' : 'set', ph: hashValue(before), nh: hashValue(after) }],
  } as unknown as JournalLine;
}

function base(over: Partial<EchoInput>): EchoInput {
  const index = new LeafIndex();
  index.build([line(11, ['operationalHeader'], 'HEADER corto', 'HEADER del agente')], 20);
  return {
    docId: 'doc-x',
    current: { id: 'doc-x', operationalHeader: 'HEADER del agente' },
    incoming: { id: 'doc-x', operationalHeader: 'HEADER normalizado' },
    currentRev: 11,
    firstBootSeq: 1,
    sender: 'tab',
    rev: 10,
    patchKeys: ['operationalHeader'],
    hasPutInfo: true,
    index,
    ...over,
  };
}

test('R1c (pure): with the server\'s normalizer id the normalized copy of the base is an echo; another build only counts', () => {
  const nv = () => ({ value: 'HEADER normalizado' });
  const reasons = (r: any) => r.decisions.map((d: any) => d.reason);
  assert.deepEqual(reasons(checkStaleEcho(base({}))), ['normalizer-mismatch'], 'no id in the body');
  assert.deepEqual(
    reasons(checkStaleEcho(base({ normalizerId: 'n1-a', serverNormalizerId: 'n1-b', normalizedValueAt: nv }))),
    ['normalizer-mismatch'],
    'another build'
  );
  const r = checkStaleEcho(base({ normalizerId: 'n1-a', serverNormalizerId: 'n1-a', normalizedValueAt: nv }));
  assert.deepEqual(reasons(r), ['normalized-echo']);
  assert.equal(r.decisions[0].matchedRev, 11);
  assert.deepEqual(
    reasons(checkStaleEcho(base({ normalizerId: 'n1-a', serverNormalizerId: 'n1-a', normalizedValueAt: () => 'not-exact' }))),
    ['not-exact-skip']
  );
  assert.deepEqual(
    reasons(checkStaleEcho(base({ normalizerId: 'n1-a', serverNormalizerId: 'n1-a', normalizedValueAt: () => ({ value: 'otro' }) }))),
    [],
    'a real edit on a normalizer path is applied without a verdict'
  );
  assert.deepEqual(
    reasons(checkStaleEcho(base({ normalizerId: 'n1-a', serverNormalizerId: 'n1-a', normalizedValueAt: () => { throw new Error('x'); } }))),
    [],
    'a throwing normalizer is unknown, never a verdict'
  );
});

test('R1i variant (pure): a removed clip that differs from the base only by the normalizer is a membership drop', () => {
  const clipSel = { n: 40, id: 'c40' };
  const p = ['clips', clipSel];
  const stored = { id: 'c40', clipNumber: 40, videoPrompt: 'Clip 40: a' };
  const tagged = { ...stored, videoPrompt: 'Clip 40: a [Omni]' };
  const index = new LeafIndex();
  index.build([line(11, p, stored, undefined)], 20);
  const input: EchoInput = {
    docId: 'doc-x',
    current: { id: 'doc-x', clips: [] },
    incoming: { id: 'doc-x', clips: [tagged] },
    currentRev: 11,
    firstBootSeq: 1,
    sender: 'tab',
    rev: 10,
    patchKeys: ['clips'],
    hasPutInfo: true,
    index,
    valueAt: () => stored,
  };
  const plain = checkStaleEcho(input);
  assert.deepEqual(plain.decisions.map((d) => d.reason), ['removed-edited-here'], 'without the normalizer: edited here');
  const norm = checkStaleEcho({ ...input, normalizerId: 'n1', serverNormalizerId: 'n1', normalizedValueAt: () => ({ value: tagged }) });
  assert.deepEqual(norm.decisions.map((d) => d.reason), ['membership-drop']);
});

test('normalizer id: the import graph of clientNormalize.ts, stable, changed by any of its files; the _clientBuild form', () => {
  const files = normalizerFiles(repoRoot)!;
  assert.ok(files.includes('src/sync/core/clientNormalize.ts'));
  assert.ok(files.includes('src/utils/smartParsers.ts'), files.join(' '));
  assert.ok(!files.some((f) => /\.(png|css)$/.test(f)));
  const id = normalizerId(repoRoot);
  assert.match(id, /^n1-[0-9a-f]{12}$/);
  assert.equal(normalizerId(repoRoot), id, 'stable');
  assert.equal(normalizerId(path.join(repoRoot, 'no-such-dir')), 'unknown');
  assert.equal(normalizerIdOfClientBuild(`b=06:21 AM;n=${id}`), id);
  assert.equal(normalizerIdOfClientBuild(`n=${id}`), id);
  assert.equal(normalizerIdOfClientBuild('b=x'), undefined);
  assert.equal(normalizerIdOfClientBuild(42), undefined);
});

test('runtime from the request: the Origin header first, then the transport', () => {
  assert.deepEqual(runtimeOf('http://localhost:4200', 'local'), { localOrigin: true, https: false });
  assert.deepEqual(runtimeOf('https://raydelw-a11y.github.io', 'lan'), { localOrigin: false, https: true });
  assert.deepEqual(runtimeOf('https://abc.trycloudflare.com', 'tunnel'), { localOrigin: false, https: true });
  assert.deepEqual(runtimeOf('http://mac-studio.local:4200', 'lan'), { localOrigin: true, https: false });
  assert.deepEqual(runtimeOf('', 'local'), { localOrigin: true, https: false });
  assert.deepEqual(runtimeOf('', 'tunnel'), { localOrigin: false, https: true });
  assert.deepEqual(runtimeOf('null', 'lan'), { localOrigin: false, https: false });
});

// ---------------------------------------------------------------------------------------------------------------
// through LiveDocs.write
// ---------------------------------------------------------------------------------------------------------------

function rows(storeDir: string): any[] {
  const dir = path.join(storeDir, 'filter-log');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
    .flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function booted(config: Record<string, unknown> = { docStore: 'on' }) {
  const f = fixture({ config });
  const live = f.make({ normalizerId: () => 'n1-test' });
  assert.equal(live.bootSync().outcome, 'on');
  await live.store!.buildIndexAsync();
  return { f, live };
}

function agentWrite(f: any, live: any, edit: (d: any) => void) {
  f.ctx.current = requestCtx({ ua: 'agent', actor: 'agent', putInfo: { docId: 'doc-a', patchKeys: ['promptConfig', 'operationalHeader'] } });
  const list = live.readClones();
  edit(list.find((d: any) => d.id === 'doc-a'));
  assert.ok(live.write(list));
  f.ctx.current = undefined;
}

test('R1c through liveDocs: the agent rewrites the header; a stale tab holding normalize(base) sends it back: a normalized echo (both runtimes), inputs untouched', async () => {
  for (const runtime of [
    { localOrigin: true, https: false },
    { localOrigin: false, https: true },
  ]) {
    const { f, live } = await booted();
    const k = live.store!.getDoc('doc-a')!.rev;
    const atK = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
    agentWrite(f, live, (d) => (d.operationalHeader = 'HEADER del agente'));
    const agentRev = live.store!.getDoc('doc-a')!.rev;
    const normalized = normalizeDocumentaryVoiceoverAudio(JSON.parse(JSON.stringify(atK)), { runtime }) as any;
    assert.notEqual(normalized.operationalHeader, atK.operationalHeader, 'the normalizer rewrites this header');
    f.ctx.current = requestCtx({
      clientBuild: 'b=x;n=n1-test',
      runtime,
      putInfo: { docId: 'doc-a', bodyRev: k, patchKeys: ['operationalHeader'] },
    });
    const tab = live.readClones();
    tab.find((d: any) => d.id === 'doc-a').operationalHeader = normalized.operationalHeader;
    const sent = JSON.stringify(tab);
    assert.ok(live.write(tab));
    assert.equal(JSON.stringify(tab), sent, 'the write never changes what it was given');
    assert.equal((live.store!.peek('doc-a') as any).operationalHeader, normalized.operationalHeader, 'log mode: applied as today');
    const row = rows(f.storeDir).find((r) => r.sender.kind === 'tab');
    assert.deepEqual(row.decisions.map((d: any) => [d.path, d.reason, d.matchedRev]), [['operationalHeader', 'normalized-echo', agentRev]]);
    assert.deepEqual((live.store!.docAtRev('doc-a', k).doc as any).operationalHeader, atK.operationalHeader, 'the doc at K is untouched');
    assert.equal((live.diagnostics(1) as any).normalizerId, 'n1-test');
  }
});

test('R1c through liveDocs: another normalizer build is only counted', async () => {
  const { f, live } = await booted();
  const k = live.store!.getDoc('doc-a')!.rev;
  const atK = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => (d.operationalHeader = 'HEADER del agente'));
  const normalized = normalizeDocumentaryVoiceoverAudio(atK, { runtime: { localOrigin: true, https: false } }) as any;
  f.ctx.current = requestCtx({ clientBuild: 'n=n1-otro', putInfo: { docId: 'doc-a', bodyRev: k, patchKeys: ['operationalHeader'] } });
  const tab = live.readClones();
  tab.find((d: any) => d.id === 'doc-a').operationalHeader = normalized.operationalHeader;
  assert.ok(live.write(tab));
  const row = rows(f.storeDir).find((r) => r.sender.kind === 'tab');
  assert.deepEqual(row.decisions.map((d: any) => d.reason), ['normalizer-mismatch']);
  assert.equal(live.conflicts({ days: 1 }).entries.length, 0, 'not a would-drop');
});

test('command echo: a stale tab re-sends the processed order cmd1 while cmd2 runs: listed as an echo with STATUS and ACK, nothing marked failed; a new order is logged with its derived status; serverOwned off hides them', async () => {
  const { f, live } = await booted();
  const t = Date.now();
  agentWrite(f, live, (d) => {
    d.promptConfig.REMOTE_GEMINI_STAGE_COMMAND_JSON = cmd('cmd1', t - 120_000);
    d.promptConfig.REMOTE_GEMINI_STAGE_ACK_ID = 'cmd1';
    d.promptConfig.REMOTE_GEMINI_STAGE_STATUS = 'completed';
  });
  const k = live.store!.getDoc('doc-a')!.rev;
  const atK = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => {
    d.promptConfig.REMOTE_GEMINI_STAGE_COMMAND_JSON = cmd('cmd2', t - 30_000);
    d.promptConfig.REMOTE_GEMINI_STAGE_STATUS = 'running';
  });
  // The stale tab re-sends its whole promptConfig as it was at k.
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: k, patchKeys: ['promptConfig'] } });
  const tab = live.readClones();
  tab.find((d: any) => d.id === 'doc-a').promptConfig = { ...atK.promptConfig };
  assert.ok(live.write(tab));
  let row = rows(f.storeDir).filter((r) => r.sender.kind === 'tab').at(-1);
  const byPath = Object.fromEntries(row.decisions.map((d: any) => [d.path, d.reason]));
  assert.equal(byPath['promptConfig/REMOTE_GEMINI_STAGE_COMMAND_JSON'], 'command-echo');
  assert.equal(byPath['promptConfig/REMOTE_GEMINI_STAGE_STATUS'], 'server-owned');
  assert.equal(row.decisions.some((d: any) => d.reason === 'command-new'), false, 'nothing would be marked failed or reset');
  const kept = live.conflicts({ days: 1 }).entries.find((e: any) => e.reason === 'command-echo');
  assert.ok(kept, 'the echo is kept with both orders');
  assert.match(String((kept as any).kept.v), /cmd2/);
  // A new order from a tab that saw cmd2: logged with what the server would derive.
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: live.store!.getDoc('doc-a')!.rev, patchKeys: ['promptConfig'] } });
  const tab2 = live.readClones();
  const pc2 = tab2.find((d: any) => d.id === 'doc-a').promptConfig;
  pc2.REMOTE_GEMINI_STAGE_COMMAND_JSON = cmd('cmd3', Date.now());
  pc2.REMOTE_GEMINI_STAGE_STATUS = 'running';
  assert.ok(live.write(tab2));
  row = rows(f.storeDir).filter((r) => r.sender.kind === 'tab').at(-1);
  const neu = row.decisions.find((d: any) => d.reason === 'command-new');
  assert.ok(neu, JSON.stringify(row.decisions));
  assert.equal(neu.note, 'running');
  // serverOwned off: neither verdict is logged.
  f.setConfig({ docStore: 'on', serverOwned: 'off' });
  const before = rows(f.storeDir).length;
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: k, patchKeys: ['promptConfig'] } });
  const tab3 = live.readClones();
  tab3.find((d: any) => d.id === 'doc-a').promptConfig = { ...atK.promptConfig };
  assert.ok(live.write(tab3));
  const after = rows(f.storeDir).slice(before);
  assert.equal(after.flatMap((r) => r.decisions).some((d: any) => /command|server-owned/.test(d.reason)), false);
});
