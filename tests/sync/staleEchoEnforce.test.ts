/**
 * P2.3 (design/p2.3-design.md): the stale-echo filter in enforce mode. `keepCurrentAt` alone, then through
 * LiveDocs.write with a real store: the dropped values keep the current ones before the commit, the log says
 * `enforce`, the conflict store holds them with `applied: false`, and the PUT reply lists them. In log mode nothing
 * changes (staleEcho.test.ts and staleEchoGithub.test.ts keep covering it).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { diffLeaves } from '../../src/sync/core/leaves.ts';
import { keepCurrentAt, decisionFlag, isEnforced } from '../../src/sync/core/staleEcho.ts';
import { readConflicts } from '../../server/docStore/conflictStore.ts';
import { fixture, requestCtx } from './liveDocsKit.ts';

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

// ---------------------------------------------------------------------------------------------------------------
// pure
// ---------------------------------------------------------------------------------------------------------------

test('keepCurrentAt: a map key and a top-level field keep the current value; every other change applies', () => {
  const current = { id: 'd', topic: 'A', title: 'T', promptConfig: { X: 'b', Y: '1' }, updatedAt: '1' };
  const incoming = { id: 'd', topic: 'B', title: 'T', promptConfig: { X: 'a', Y: '2', Z: 'n' }, updatedAt: '2' };
  const r = keepCurrentAt(current, incoming, [['promptConfig', 'X']]);
  assert.deepEqual(r.doc, { id: 'd', topic: 'B', title: 'T', promptConfig: { X: 'b', Y: '2', Z: 'n' }, updatedAt: '2' });
  assert.equal(r.dropped, 1);
  assert.equal(r.skipped, 0);
  assert.deepEqual(Object.keys(r.doc), Object.keys(incoming), "incoming's key order");
  const r2 = keepCurrentAt(current, incoming, [['topic'], ['promptConfig', 'Z']]);
  assert.equal(r2.doc.topic, 'A');
  assert.equal('Z' in r2.doc.promptConfig, false, 'a key the current doc lacks stays absent');
  assert.equal(keepCurrentAt(current, incoming, []).doc, incoming, 'nothing to keep: the same object');
});

test('keepCurrentAt: clip fields and whole clips (membership) by the paths diffLeaves gives', () => {
  const current: any = {
    id: 'd',
    clips: [
      { id: 'c1', clipNumber: 1, videoPrompt: 'uno' },
      { id: 'c3', clipNumber: 3, videoPrompt: 'tres' },
    ],
  };
  // The stale copy edits clip 1, still has clip 2 (removed elsewhere) and lacks clip 3 (added elsewhere).
  const incoming: any = {
    id: 'd',
    clips: [
      { id: 'c1', clipNumber: 1, videoPrompt: 'uno editado' },
      { id: 'c2', clipNumber: 2, videoPrompt: 'dos' },
    ],
  };
  const ops = diffLeaves(current, incoming);
  const insert = ops.find((o) => o.k === 'insert')!;
  const remove = ops.find((o) => o.k === 'remove')!;
  assert.ok(insert && remove, 'an insert (clip 2) and a removal (clip 3)');
  const r = keepCurrentAt(current, incoming, [insert.p, remove.p]);
  assert.deepEqual(
    r.doc.clips.map((c: any) => [c.id, c.videoPrompt]),
    [
      ['c1', 'uno editado'],
      ['c3', 'tres'],
    ],
    'the edit applies; clip 2 stays removed, clip 3 stays'
  );
  const field = ops.find((o) => o.k === 'set')!;
  const r2 = keepCurrentAt(current, incoming, [field.p]);
  assert.equal(r2.doc.clips.find((c: any) => c.id === 'c1').videoPrompt, 'uno', 'a clip field keeps its value');
  assert.ok(r2.doc.clips.some((c: any) => c.id === 'c2'), 'the other changes apply');
});

test('keepCurrentAt: a rawClipsText line keeps its text, the other lines change', () => {
  const current = { id: 'd', rawClipsText: 'Clip 1: alfa\nClip 2: beta\nClip 3: gamma' };
  const incoming = { id: 'd', rawClipsText: 'Clip 1: alfa viejo\nClip 2: beta\nClip 3: gamma nuevo' };
  const ops = diffLeaves(current, incoming);
  const line1 = ops.find((o) => o.k === 'line' && String(o.nv).includes('alfa viejo'))!;
  assert.ok(line1, 'a line op for clip 1');
  const r = keepCurrentAt(current, incoming, [line1.p]);
  assert.equal(r.doc.rawClipsText, 'Clip 1: alfa\nClip 2: beta\nClip 3: gamma nuevo');
});

test('which flag a decision follows, and when it is enforced', () => {
  assert.equal(decisionFlag('raw-echo', 'tab'), 'staleEcho');
  assert.equal(decisionFlag('raw-echo', 'agent'), 'staleEcho');
  assert.equal(decisionFlag('raw-echo', 'github-pages'), 'staleEchoPages');
  assert.equal(decisionFlag('command-echo', 'github-pages'), 'serverOwned');
  assert.equal(decisionFlag('server-owned', 'tab'), 'serverOwned');
  const only = (f: string) => (x: string) => (x === f ? 'enforce' : 'log') as any;
  assert.equal(isEnforced({ reason: 'raw-echo' }, 'tab', only('staleEcho')), true);
  assert.equal(isEnforced({ reason: 'raw-echo' }, 'github-pages', only('staleEcho')), false, 'Pages input has its own flag');
  assert.equal(isEnforced({ reason: 'command-new' }, 'tab', only('serverOwned')), false, 'a new order is never dropped');
  assert.equal(isEnforced({ reason: 'normalizer-mismatch' }, 'tab', only('staleEcho')), false, 'only counted');
  assert.equal(isEnforced({ reason: 'command-echo' }, 'tab', only('serverOwned')), true);
});

// ---------------------------------------------------------------------------------------------------------------
// through LiveDocs.write
// ---------------------------------------------------------------------------------------------------------------

async function booted(config: Record<string, unknown>) {
  const f = fixture({ config });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  await live.store!.buildIndexAsync();
  return { f, live };
}

function agentWrite(f: any, live: any, edit: (d: any) => void, docId = 'doc-a', patchKeys = ['promptConfig', 'topic', 'clips']) {
  f.ctx.current = requestCtx({ ua: 'agent', actor: 'agent', putInfo: { docId, patchKeys } });
  const list = live.readClones();
  edit(list.find((d: any) => d.id === docId));
  assert.ok(live.write(list));
  f.ctx.current = undefined;
}

/** A tab PUT whose body is the doc as it stood at `bodyRev`, edited. Returns the request ctx (its reply warning). */
function tabPut(f: any, live: any, bodyDoc: any, bodyRev: number, patchKeys: string[]) {
  const ctx = requestCtx({ putInfo: { docId: bodyDoc.id, bodyRev, patchKeys } });
  f.ctx.current = ctx;
  const list = live.readClones();
  const i = list.findIndex((d: any) => d.id === bodyDoc.id);
  const merged = { ...list[i] };
  for (const k of patchKeys) merged[k] = bodyDoc[k];
  list[i] = merged;
  const out = live.write(list);
  f.ctx.current = undefined;
  return { ctx, out };
}

test('R1 enforce: a stale tab re-sends TEMA_VIDEO after an agent changed it: the agent value stays, the topic applies, the reply and the conflict store list the drop', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma imperial'));
  const body = { ...s0, topic: 'Roma antigua' };
  const { ctx, out } = tabPut(f, live, body, k, ['topic', 'promptConfig']);
  assert.ok(out, 'the write is saved');
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.promptConfig.TEMA_VIDEO, 'Roma imperial', 'the stale value is dropped');
  assert.equal(stored.topic, 'Roma antigua', 'the real edit applies');
  assert.equal(stored.promptConfig.PRODUCTION_LOCKED, 'NO');
  const row = rows(f.storeDir).find((r) => r.sender.kind === 'tab');
  assert.equal(row.mode, 'enforce');
  assert.deepEqual(row.decisions.map((d: any) => [d.path, d.reason, d.enforced]), [['promptConfig/TEMA_VIDEO', 'raw-echo', true]]);
  const w = ctx.staleEchoWarning!;
  assert.equal(w.mode, 'enforce');
  assert.deepEqual(w.staleEchoDropped, ['promptConfig/TEMA_VIDEO']);
  assert.equal(w.conflictIds?.length, 1);
  const { entries } = readConflicts(f.storeDir, { docId: 'doc-a', nowMs: Date.now() });
  const e = entries.find((x) => x.id === w.conflictIds![0])!;
  assert.equal(e.applied, false);
  assert.equal(e.mode, 'enforce');
  assert.deepEqual(e.value, { v: 'Roma' });
  assert.deepEqual(e.kept, { v: 'Roma imperial' });
  assert.equal((live.status() as any).counters.staleEcho.enforced, 1);
});

test('enforce: a write whose only change is dropped leaves the doc as it was and is still recorded', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma imperial'));
  const revAfterAgent = live.store!.getDoc('doc-a')!.rev;
  const { ctx } = tabPut(f, live, s0, k, ['promptConfig']);
  assert.equal(live.store!.getDoc('doc-a')!.rev, revAfterAgent, 'nothing committed');
  assert.equal((live.store!.peek('doc-a') as any).promptConfig.TEMA_VIDEO, 'Roma imperial');
  assert.equal(ctx.staleEchoWarning?.mode, 'enforce');
  assert.equal(rows(f.storeDir).filter((r) => r.mode === 'enforce').length, 1);
});

test('12/24: going back to «como hasta ahora» after a mistaken tap is stored, and a tab that still has the value does not undo it', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce', staleEchoPages: 'enforce' });
  const stored = () => (live.store!.peek('doc-a') as any).promptConfig.PORTALES_INTERVALO_MIN;
  const rev = () => live.store!.getDoc('doc-a')!.rev;
  const tab = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  const pick = (value: string) => {
    tab.promptConfig.PORTALES_INTERVALO_MIN = value;
    tabPut(f, live, tab, rev(), ['promptConfig']);
    assert.equal(stored(), value);
  };
  pick('8');
  pick('');
  pick('12');
  const late = { ...JSON.parse(JSON.stringify(tab)), topic: 'Roma' };
  const lateRev = rev();
  pick('');
  tabPut(f, live, late, lateRev, ['topic', 'promptConfig']);
  assert.equal((live.store!.peek('doc-a') as any).topic, 'Roma');
  assert.equal(stored(), '');
});

test('flags are independent: serverOwned in enforce does not drop a raw echo; the same write in log mode applies it', async () => {
  const { f, live } = await booted({ docStore: 'on', serverOwned: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma imperial'));
  const { ctx } = tabPut(f, live, { ...s0, topic: 'Otra' }, k, ['topic', 'promptConfig']);
  assert.equal((live.store!.peek('doc-a') as any).promptConfig.TEMA_VIDEO, 'Roma', 'staleEcho is log: applied as today');
  assert.notEqual(ctx.staleEchoWarning?.mode, 'enforce');
  const row = rows(f.storeDir).find((r) => r.sender.kind === 'tab');
  assert.equal(row.mode, 'log');
  assert.equal(row.decisions[0].enforced, undefined);
});

test('enforce, membership: a clip removed by the agent after K comes back in the stale tab body: it stays removed; a clip the tab edited applies', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => (d.clips = d.clips.filter((c: any) => c.id !== 'clip-2-a')));
  const body = JSON.parse(JSON.stringify(s0));
  body.clips[0].videoPrompt = 'Clip 1: a, editado en la pestaña';
  tabPut(f, live, body, k, ['clips']);
  const stored = live.store!.peek('doc-a') as any;
  assert.deepEqual(stored.clips.map((c: any) => c.id), ['clip-1-a'], 'clip 2 stays removed');
  assert.equal(stored.clips[0].videoPrompt, 'Clip 1: a, editado en la pestaña');
  const row = rows(f.storeDir).find((r) => r.sender.kind === 'tab');
  assert.ok(row.decisions.some((d: any) => d.reason === 'membership-drop' && d.enforced));
});

test('enforce, fill-only: a rev-less full-copy PUT cannot overwrite a value, it may only fill an empty one; a server-computed route applies whole', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce' });
  f.ctx.current = requestCtx({ route: '/api/documentaries/doc-b', putInfo: { docId: 'doc-b' } });
  const list = live.readClones();
  const b = list.find((d: any) => d.id === 'doc-b');
  b.topic = 'Paris viejo';
  b.subtitle = 'Subtitulo nuevo';
  assert.ok(live.write(list));
  f.ctx.current = undefined;
  assert.equal((live.store!.peek('doc-b') as any).topic, 'Paris', 'a value is not overwritten');
  assert.equal((live.store!.peek('doc-b') as any).subtitle, 'Subtitulo nuevo', 'an empty field is filled');
  // 12/18/2026: a clip discard (purge-discarded-clip) from a tab is the server's own change: applied whole
  f.ctx.current = requestCtx({ method: 'POST', route: '/api/flow/purge-discarded-clip' });
  const list2 = live.readClones();
  list2.find((d: any) => d.id === 'doc-b').topic = 'Paris (descarte)';
  assert.ok(live.write(list2));
  f.ctx.current = undefined;
  assert.equal((live.store!.peek('doc-b') as any).topic, 'Paris (descarte)');
});
test('enforce on GitHub input: staleEchoPages drops a stale leaf of a Pages copy, the Pages edit and updatedAt apply; staleEcho alone does not touch GitHub input', async () => {
  for (const [config, dropped] of [
    [{ docStore: 'on', staleEchoPages: 'enforce' }, true],
    [{ docStore: 'on', staleEcho: 'enforce' }, false],
  ] as const) {
    const { f, live } = await booted(config);
    const r0 = live.store!.getDoc('doc-a')!.rev;
    const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
    agentWrite(f, live, (d) => {
      d.promptConfig.TEMA_VIDEO = 'Roma imperial';
      d.updatedAt = new Date(Date.now()).toISOString();
    });
    const remote = JSON.parse(JSON.stringify(s0));
    remote.rev = r0;
    remote.title = 'Video A (Pages)';
    remote.updatedAt = new Date(Date.now() + 60_000).toISOString();
    assert.ok(live.write([remote], { ctx: live.githubPullCtx('c-pages', [remote]) }));
    const stored = live.store!.peek('doc-a') as any;
    assert.equal(stored.title, 'Video A (Pages)', 'the Pages edit applies');
    assert.equal(stored.updatedAt, remote.updatedAt, 'updatedAt is never judged');
    assert.equal(stored.promptConfig.TEMA_VIDEO, dropped ? 'Roma imperial' : 'Roma', JSON.stringify(config));
  }
});

test('12/24: a tab, or a Pages copy, from before the user picked how often portals, turns and super close-ups come cannot take those settings away', async () => {
  const settings = (live: any) => {
    const pc = (live.store!.peek('doc-a') as any).promptConfig;
    return [pc.PORTALES_INTERVALO_MIN, pc.GIROS_INTERVALO_MIN, pc.ACERCAMIENTOS_INTERVALO_MIN];
  };
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce', staleEchoPages: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => Object.assign(d.promptConfig, { PORTALES_INTERVALO_MIN: '5', GIROS_INTERVALO_MIN: 'MINIMO', ACERCAMIENTOS_INTERVALO_MIN: '8' }));
  // the whole promptConfig of the old tab, which does not have them (the route adds the stored ones before this)
  tabPut(f, live, { ...s0, topic: 'Roma antigua' }, k, ['topic', 'promptConfig']);
  assert.equal((live.store!.peek('doc-a') as any).topic, 'Roma antigua');
  assert.deepEqual(settings(live), ['5', 'MINIMO', '8']);
  const remote = { ...JSON.parse(JSON.stringify(s0)), rev: k, title: 'Video A (Pages)', updatedAt: new Date(Date.now() + 60_000).toISOString() };
  assert.ok(live.write([remote], { ctx: live.githubPullCtx('c-pages', [remote]) }));
  assert.equal((live.store!.peek('doc-a') as any).title, 'Video A (Pages)');
  assert.deepEqual(settings(live), ['5', 'MINIMO', '8']);
  // and an old value of one of them does not come back either
  const r1 = live.store!.getDoc('doc-a')!.rev;
  const s1 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => (d.promptConfig.PORTALES_INTERVALO_MIN = '12'));
  tabPut(f, live, { ...s1, topic: 'Roma' }, r1, ['topic', 'promptConfig']);
  assert.deepEqual(settings(live), ['12', 'MINIMO', '8']);
});

test('12/24: a tab, or a Pages copy, from before the characters’ sheets cannot take their notes out of the clips', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce', staleEchoPages: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  const imageSheets = { tags: ['@Colonial_Governor_1720'], of: '0123456789ab' };
  agentWrite(f, live, (d) => Object.assign(d.clips[0], { imageSheets, endImageSheets: imageSheets }));
  const notes = () => (({ imageSheets: a, endImageSheets: b }) => [a, b])((live.store!.peek('doc-a') as any).clips[0]);
  // all the clips of the old tab, which edited another one and does not know the two fields
  const body = JSON.parse(JSON.stringify(s0));
  body.clips[1].videoPrompt = 'Clip 2: b, editado en la pestaña';
  tabPut(f, live, body, k, ['clips']);
  assert.equal((live.store!.peek('doc-a') as any).clips[1].videoPrompt, 'Clip 2: b, editado en la pestaña');
  assert.deepEqual(notes(), [imageSheets, imageSheets]);
  const remote = { ...JSON.parse(JSON.stringify(s0)), rev: k, title: 'Video A (Pages)', updatedAt: new Date(Date.now() + 60_000).toISOString() };
  assert.ok(live.write([remote], { ctx: live.githubPullCtx('c-pages', [remote]) }));
  assert.equal((live.store!.peek('doc-a') as any).title, 'Video A (Pages)');
  assert.deepEqual(notes(), [imageSheets, imageSheets]);
});

test('enforce: the frozen-cache copy of 12/17 (rev-less GitHub copy with blanked fields) cannot blank the stored doc', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEchoPages: 'enforce' });
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  const remote = { ...s0, topic: '', promptConfig: { PRODUCTION_LOCKED: 'NO' }, updatedAt: new Date(Date.now() + 60_000).toISOString() };
  delete remote.rev;
  assert.ok(live.write([remote], { ctx: live.githubPullCtx('c-frozen', [remote]) }));
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.topic, 'Roma');
  assert.equal(stored.promptConfig.TEMA_VIDEO, 'Roma');
  const row = rows(f.storeDir).find((r) => r.sender.kind === 'github-pages');
  assert.equal(row.fillOnly, true);
  assert.equal(row.mode, 'enforce');
});

test('enforce, command echo (serverOwned): a stale tab re-sends the processed order cmd1 while cmd2 runs: the stored order, STATUS and ACK stay; a new order still applies', async () => {
  // The setup writes STATUS/ACK as an agent, which serverOwned in enforce would drop (only the server writes them):
  // it runs in log mode, and enforce starts before the stale tab's write.
  const { f, live } = await booted({ docStore: 'on' });
  const t = Date.now();
  const cmd = (commandId: string, requestedAt: number) =>
    JSON.stringify({ commandId, requestedAt, prompt: 'Haz la etapa 2', stageNumber: 2 });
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
  f.setConfig({ docStore: 'on', serverOwned: 'enforce' });
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: k, patchKeys: ['promptConfig'] } });
  const tab = live.readClones();
  tab.find((d: any) => d.id === 'doc-a').promptConfig = { ...atK.promptConfig, TEMA_VIDEO: 'Roma (pestaña)' };
  assert.ok(live.write(tab));
  let pc = (live.store!.peek('doc-a') as any).promptConfig;
  assert.match(pc.REMOTE_GEMINI_STAGE_COMMAND_JSON, /cmd2/, 'the running order stays');
  assert.equal(pc.REMOTE_GEMINI_STAGE_STATUS, 'running');
  assert.equal(pc.REMOTE_GEMINI_STAGE_ACK_ID, 'cmd1');
  assert.equal(pc.TEMA_VIDEO, 'Roma (pestaña)', 'staleEcho is log: an ordinary key applies');
  // A tab that saw cmd2 sends a new order: applied (command-new is never dropped).
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: live.store!.getDoc('doc-a')!.rev, patchKeys: ['promptConfig'] } });
  const tab2 = live.readClones();
  tab2.find((d: any) => d.id === 'doc-a').promptConfig.REMOTE_GEMINI_STAGE_COMMAND_JSON = cmd('cmd3', Date.now());
  assert.ok(live.write(tab2));
  f.ctx.current = undefined;
  pc = (live.store!.peek('doc-a') as any).promptConfig;
  assert.match(pc.REMOTE_GEMINI_STAGE_COMMAND_JSON, /cmd3/);
});


test('enforce, serverOwned: an agent PUT cannot write STATUS or ACK (only the server does); its other keys apply', async () => {
  const { f, live } = await booted({ docStore: 'on', serverOwned: 'enforce' });
  agentWrite(f, live, (d) => {
    d.promptConfig.REMOTE_GEMINI_STAGE_STATUS = 'completed';
    d.promptConfig.TEMA_VIDEO = 'Roma (agente)';
  });
  const pc = (live.store!.peek('doc-a') as any).promptConfig;
  assert.equal(pc.REMOTE_GEMINI_STAGE_STATUS, undefined);
  assert.equal(pc.TEMA_VIDEO, 'Roma (agente)');
});


test('enforce: a dropped value that cannot be kept in the conflict store is not dropped (the write applies as in log mode)', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  const s0 = JSON.parse(JSON.stringify(live.store!.peek('doc-a')));
  agentWrite(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma imperial'));
  // A file where the conflicts folder should be: nothing can be appended
  fs.rmSync(path.join(f.storeDir, 'conflicts'), { recursive: true, force: true });
  fs.writeFileSync(path.join(f.storeDir, 'conflicts'), 'no es una carpeta');
  const { ctx } = tabPut(f, live, { ...s0, topic: 'Roma antigua' }, k, ['topic', 'promptConfig']);
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.promptConfig.TEMA_VIDEO, 'Roma', 'not dropped: its value could not be kept');
  assert.equal(stored.topic, 'Roma antigua');
  assert.notEqual(ctx.staleEchoWarning?.mode, 'enforce');
  const row = rows(f.storeDir).find((r) => r.sender.kind === 'tab');
  assert.equal(row.mode, 'log');
});

test('12/17: a rev-less agent (no base) that puts back an older value is applied in enforce; logged as agent-no-base, never dropped', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce', serverOwned: 'log' });
  agentWrite(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma imperial'));
  // The same agent goes back on purpose (back to clip 48, thumbnail B): no rev, no updatedAt, so its base is the store start
  agentWrite(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma'));
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.promptConfig.TEMA_VIDEO, 'Roma', 'the deliberate revert applies');
  const row = rows(f.storeDir).filter((r) => r.sender.kind === 'agent').pop();
  assert.equal(row.mode, 'log');
  assert.equal(row.kSource, 'first-boot');
  assert.deepEqual(row.decisions.map((d: any) => [d.path, d.reason, !!d.enforced]), [['promptConfig/TEMA_VIDEO', 'agent-no-base', false]]);
  assert.equal(isEnforced({ reason: 'agent-no-base' }, 'agent', () => 'enforce'), false, 'only counted, in every flag');
  assert.equal((live.status() as any).counters.staleEcho.enforced, 0);
});

test('12/18: keystroke PUTs of one tab that reach the server out of order: an older one never overwrites a newer one (own-superseded)', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce' });
  const k = live.store!.getDoc('doc-a')!.rev;
  /** one keystroke save of lineage tA.446: the whole doc as the tab held it, topic typed so far */
  const put = (topic: string, seq: number) => {
    const at = `2026-12-18T19:24:${String(30 + seq).padStart(2, '0')}.000Z`;
    const ctx = requestCtx({
      src: 'user',
      stamp: { lin: 'tA.446', seq, at },
      putInfo: { docId: 'doc-a', bodyRev: k, bodyUpdatedAt: at, patchKeys: ['topic'] },
    });
    f.ctx.current = ctx;
    const list = live.readClones();
    const i = list.findIndex((d: any) => d.id === 'doc-a');
    list[i] = { ...list[i], topic, updatedAt: at };
    const out = live.write(list);
    f.ctx.current = undefined;
    return { ctx, out };
  };
  put('prueba', 6);
  put('prueba P5', 9);
  put('prueba P5b', 10);
  // seq 7 and 8 were sent before 9 and 10 but arrive after them
  put('prueba ', 7);
  put('prueba P', 8);
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.topic, 'prueba P5b', 'the newest keystroke stays');
  assert.equal(stored.updatedAt, '2026-12-18T19:24:40.000Z', 'updatedAt does not go back to a late save');
  const dropped = rows(f.storeDir)
    .flatMap((r) => r.decisions || [])
    .filter((d: any) => d.reason === 'own-superseded' && d.enforced && d.path === 'topic');
  assert.equal(dropped.length, 2, 'both late keystrokes were dropped and logged');
  // the next keystroke of the same tab still applies
  put('prueba P5b!', 11);
  assert.equal((live.store!.peek('doc-a') as any).topic, 'prueba P5b!');
});
