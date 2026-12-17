/**
 * P2.1 L2: the stale-echo filter on GitHub input (log mode), the conflict store, the diagnostics, and the lineage of a
 * stamped copy in the commit origin. Through LiveDocs.write with the pull's ctx, as server.ts calls it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hashValue } from '../../src/sync/core/canonical.ts';
import {
  appendConflicts,
  conflictEntry,
  CONFLICT_PER_WRITE_MAX,
  CONFLICT_VALUE_MAX,
  keepValue,
  pruneConflicts,
  readConflicts,
} from '../../server/docStore/conflictStore.ts';
import { githubCopyOrigin, originFromCtx } from '../../server/docStore/origin.ts';
import { summarizeGithubHeads } from '../../server/docStore/filterLog.ts';
import { fixture, requestCtx, tempDir } from './liveDocsKit.ts';

function rows(storeDir: string, prefix = ''): any[] {
  const dir = path.join(storeDir, 'filter-log');
  if (!fs.existsSync(dir)) return [];
  const re = prefix ? new RegExp(`^${prefix}\\d{4}-\\d{2}-\\d{2}\\.jsonl$`) : /^\d{4}-\d{2}-\d{2}\.jsonl$/;
  return fs
    .readdirSync(dir)
    .filter((n) => re.test(n))
    .flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

const ghRows = (storeDir: string) => rows(storeDir).filter((r) => r.sender.kind === 'github-pages');
const decided = (r: any) => r.decisions.map((d: any) => `${d.path}:${d.reason}`);

async function booted(config: Record<string, unknown> = { docStore: 'on' }) {
  const f = fixture({ config });
  const live = f.make();
  assert.equal(live.bootSync().outcome, 'on');
  await live.store!.buildIndexAsync();
  return { f, live };
}

/** A Mac-side change (an agent PUT) after the page's base. */
function agentChange(f: any, live: any, edit: (d: any) => void) {
  f.ctx.current = requestCtx({ ua: 'agent', actor: 'agent', putInfo: { docId: 'doc-a', patchKeys: ['promptConfig', 'topic', 'clips'] } });
  const list = live.readClones();
  edit(list.find((d: any) => d.id === 'doc-a'));
  assert.ok(live.write(list));
  f.ctx.current = undefined;
}

/** The copy a Pages tab holds at rev `rev` (the published copy carries rev), as plain JSON. */
function pagesCopy(doc: any, rev: number, edit: (d: any) => void = () => {}): any {
  const copy = JSON.parse(JSON.stringify(doc));
  copy.rev = rev;
  edit(copy);
  return copy;
}

/** The pull's commit of a remote-won doc (LWW on updatedAt took the remote copy whole). */
function pull(live: any, remote: any[], commit = 'c-pages') {
  return live.write(remote, { ctx: live.githubPullCtx(commit, remote) });
}

test('R1d: a GitHub copy newer by updatedAt with one real Pages edit and a stale leaf: the edit is not listed, the stale leaf is a raw echo, updatedAt untouched (log mode)', async () => {
  const { f, live } = await booted();
  const r0 = live.store!.getDoc('doc-a')!.rev;
  const s0 = live.store!.peek('doc-a');
  agentChange(f, live, (d) => {
    d.promptConfig.TEMA_VIDEO = 'Roma imperial';
    d.updatedAt = new Date(Date.now()).toISOString();
  });
  const agentRev = live.store!.getDoc('doc-a')!.rev;
  // The page loaded rev r0, edits the title and pushes its whole copy (TEMA_VIDEO still 'Roma').
  const remote = pagesCopy(s0, r0, (d) => {
    d.title = 'Video A (Pages)';
    d.updatedAt = new Date(Date.now() + 60_000).toISOString();
  });
  assert.ok(pull(live, [remote]));
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.title, 'Video A (Pages)', 'the Pages edit applies');
  assert.equal(stored.promptConfig.TEMA_VIDEO, 'Roma', 'log mode: the stale value is still applied as today');
  assert.equal(stored.updatedAt, remote.updatedAt, 'the filter never touches updatedAt');
  const [row] = ghRows(f.storeDir);
  assert.ok(row, 'one line for the GitHub merge');
  assert.equal(row.k, r0);
  assert.equal(row.kSource, 'remoteRev-unstamped');
  assert.equal(row.sender.actor, 'server:github-pull');
  assert.equal(row.sender.commit, 'c-pages');
  assert.deepEqual(decided(row), ['promptConfig/TEMA_VIDEO:raw-echo']);
  assert.equal(row.decisions[0].matchedRev, agentRev);
  // The second base (K at the copy's updatedAt, later than every commit) sees nothing: the gap is measured.
  assert.equal(row.alt.k, agentRev);
  assert.deepEqual(row.alt.counts, {});
  // The would-drop is kept with both values.
  const got = live.conflicts({ docId: 'doc-a', days: 1, limit: 10 });
  assert.equal(got.entries.length, 1);
  const e = got.entries[0];
  assert.equal(e.path, 'promptConfig/TEMA_VIDEO');
  assert.equal(e.reason, 'raw-echo');
  assert.deepEqual(e.value, { v: 'Roma' });
  assert.deepEqual(e.kept, { v: 'Roma imperial' });
  assert.equal(e.sender.kind, 'github-pages');
  assert.equal(row.kept, 1);
  assert.equal(JSON.stringify(rows(f.storeDir)).includes('Roma imperial'), false, 'values never go in the filter log');
  const st = (live.status() as any).counters.staleEcho;
  assert.equal(st.bySender['github-pages'], 1);
  assert.equal(st.kept, 1);
});

test('a GitHub copy whose leaves are all unseen: every changed leaf is listed, nothing in the write changes', async () => {
  const { f, live } = await booted();
  const r0 = live.store!.getDoc('doc-a')!.rev;
  const s0 = live.store!.peek('doc-a');
  agentChange(f, live, (d) => {
    d.topic = 'Roma nueva';
    d.promptConfig.TEMA_VIDEO = 'Roma imperial';
    d.clips[0].videoPrompt = 'Clip 1: nuevo';
  });
  const remote = pagesCopy(s0, r0, (d) => (d.updatedAt = new Date(Date.now() + 60_000).toISOString()));
  assert.ok(pull(live, [remote]));
  const stored = live.store!.peek('doc-a') as any;
  assert.equal(stored.topic, 'Roma');
  assert.equal(stored.clips[0].videoPrompt, 'Clip 1: a');
  const [row] = ghRows(f.storeDir);
  assert.deepEqual(row.decisions.map((d: any) => d.reason), ['raw-echo', 'raw-echo', 'raw-echo']);
  const paths = row.decisions.map((d: any) => d.path);
  assert.ok(paths.includes('topic') && paths.includes('promptConfig/TEMA_VIDEO'));
  assert.ok(paths.some((p: string) => p.includes('videoPrompt')), paths.join(' '));
  assert.equal(row.decisions.length, 3);
  assert.equal(live.conflicts({ days: 1 }).entries.length, 3);
});

test('a GitHub copy without rev runs fill-only; a remote rev above the current one counts as missing', async () => {
  const { f, live } = await booted();
  const s0 = live.store!.peek('doc-b');
  const remote = pagesCopy(s0, 0, (d) => {
    delete d.rev;
    d.topic = 'Paris viejo';
    d.updatedAt = new Date(Date.now() + 60_000).toISOString();
  });
  assert.ok(live.write([remote], { ctx: live.githubPullCtx('c1', [remote]) }));
  const [row] = ghRows(f.storeDir);
  assert.equal(row.fillOnly, true);
  assert.equal(row.kSource, 'no-remote-rev');
  // updatedAt is an ordinary leaf: a rev-less copy may only fill it, like any other
  assert.deepEqual(decided(row), ['topic:fill-only', 'updatedAt:fill-only']);
  const remote2 = pagesCopy(live.store!.peek('doc-b'), Number.MAX_SAFE_INTEGER, (d) => {
    d.topic = 'Paris otra';
    d.updatedAt = new Date(Date.now() + 120_000).toISOString();
  });
  assert.ok(live.write([remote2], { ctx: live.githubPullCtx('c2', [remote2]) }));
  const second = ghRows(f.storeDir)[1];
  assert.equal(second.aboveCurrent, true);
  assert.equal(second.fillOnly, true);
});

test('R5b (P2 part): a stamped Pages lineage toggles a switch on and off with its K unchanged: its own first push is not an echo', async () => {
  const { f, live } = await booted();
  const r0 = live.store!.getDoc('doc-a')!.rev;
  const s0 = live.store!.peek('doc-a');
  const t1 = new Date(Date.now() + 60_000).toISOString();
  const push1 = pagesCopy(s0, r0, (d) => {
    d.promptConfig.MOSTRAR_INTRO = 'true';
    d.updatedAt = t1;
    d._k = { lin: 'tP.1', seq: 1, at: t1 };
  });
  assert.ok(pull(live, [push1], 'c-1'));
  // The commit took the copy's lineage.
  const entries = live.store!.index.entries('doc-a', ['promptConfig', 'MOSTRAR_INTRO']);
  assert.equal(entries.at(-1)!.lin, 'tP.1');
  assert.equal(entries.at(-1)!.lseq, 1);
  assert.equal('_k' in (live.store!.peek('doc-a') as any), false, 'the stamp is never stored');
  const t2 = new Date(Date.now() + 90_000).toISOString();
  const push2 = pagesCopy(push1, r0, (d) => {
    d.promptConfig.MOSTRAR_INTRO = 'false';
    d.updatedAt = t2;
    d._k = { lin: 'tP.1', seq: 2, at: t2 };
  });
  assert.ok(pull(live, [push2], 'c-2'));
  assert.equal((live.store!.peek('doc-a') as any).promptConfig.MOSTRAR_INTRO, 'false');
  assert.equal(ghRows(f.storeDir).filter((r) => r.decisions.length).length, 0, 'no would-drop for the own toggle back');
});

test('R5b (P2 part): another lineage echoing the field stale is listed; an unstamped toggle back is listed too (false positive 3)', async () => {
  const { f, live } = await booted();
  const r0 = live.store!.getDoc('doc-a')!.rev;
  const s0 = live.store!.peek('doc-a');
  const t1 = new Date(Date.now() + 60_000).toISOString();
  const fromA = pagesCopy(s0, r0, (d) => {
    d.topic = 'Roma A';
    d.updatedAt = t1;
    d._k = { lin: 'tA.1', seq: 1, at: t1 };
  });
  assert.ok(pull(live, [fromA], 'c-a'));
  const t2 = new Date(Date.now() + 90_000).toISOString();
  const fromB = pagesCopy(s0, r0, (d) => {
    d.title = 'Titulo B';
    d.updatedAt = t2;
    d._k = { lin: 'tB.1', seq: 1, at: t2 };
  });
  assert.ok(pull(live, [fromB], 'c-b'));
  const rowB = ghRows(f.storeDir).find((r) => r.sender.commit === 'c-b');
  assert.equal(rowB.kSource, 'remoteRev');
  assert.deepEqual(decided(rowB), ['topic:raw-echo']);

  // An old bundle (no _k) toggles a switch on and back off with the same rev.
  const { f: g, live: l2 } = await booted();
  const q0 = l2.store!.getDoc('doc-a')!.rev;
  const base = l2.store!.peek('doc-a');
  const on = pagesCopy(base, q0, (d) => {
    d.promptConfig.MOSTRAR_INTRO = 'true';
    d.updatedAt = new Date(Date.now() + 60_000).toISOString();
  });
  assert.ok(pull(l2, [on], 'c-on'));
  const off = pagesCopy(on, q0, (d) => {
    delete d.promptConfig.MOSTRAR_INTRO;
    d.updatedAt = new Date(Date.now() + 90_000).toISOString();
  });
  assert.ok(pull(l2, [off], 'c-off'));
  const rowOff = ghRows(g.storeDir).find((r) => r.sender.commit === 'c-off');
  assert.ok(rowOff, 'the unstamped toggle back is listed');
  assert.equal(rowOff.kSource, 'remoteRev-unstamped');
  assert.deepEqual(rowOff.decisions.map((d: any) => d.reason), ['raw-echo']);
});

test('GitHub heads: the Mac\'s own push is skipped and never counted as a Pages push; a foreign head is logged once with its stamped docs and the deleted docs it still carries', async () => {
  const { f, live } = await booted();
  const seq = live.store!.seq;
  live.recordMainPush('c-own', 'blob-own', seq);
  const list = live.readClones().map((d: any) => JSON.parse(JSON.stringify(d)));
  live.noteGithubHead({ commit: 'c-own', blob: 'blob-own', remoteList: list, actor: 'server:github-pull' });
  live.noteGithubHead({ commit: 'c-own2', blob: 'blob-own', remoteList: list, actor: 'server:github-push-merge' });
  let gh = (live.status() as any).counters.staleEcho.github;
  assert.equal(gh.ownHeadsSkipped, 1, 'counted once per blob');
  assert.equal(gh.foreignHeads, 0);
  assert.equal(rows(f.storeDir, 'github-').length, 0);

  assert.equal(live.deleteDoc('doc-c', { by: 'test' }).httpStatus, 200);
  const stamped = { ...list[0], _k: { lin: 'tP.1', seq: 3, at: list[0].updatedAt } };
  const foreign = [stamped, list[1], list[2]];
  live.noteGithubHead({ commit: 'c-pages', blob: 'blob-pages', remoteList: foreign, actor: 'server:github-pull' });
  live.noteGithubHead({ commit: 'c-pages', blob: 'blob-pages', remoteList: foreign, actor: 'server:github-push-merge' });
  gh = (live.status() as any).counters.staleEcho.github;
  assert.equal(gh.foreignHeads, 1);
  assert.equal(gh.foreignStamped, 1);
  assert.equal(gh.foreignUnstamped, 2);
  assert.equal(gh.unstampedHeads, 0);
  assert.equal(gh.tombstonedDocs, 1);
  const heads = rows(f.storeDir, 'github-');
  assert.equal(heads.length, 1);
  assert.deepEqual(
    { docs: heads[0].docs, stamped: heads[0].stamped, unstamped: heads[0].unstamped, tombstoned: heads[0].tombstoned },
    { docs: 3, stamped: 1, unstamped: 2, tombstoned: ['doc-c'] }
  );
  const docLine = rows(f.storeDir).find((r) => r.docId === 'doc-c');
  assert.deepEqual(decided(docLine), [':membership-drop']);
  // An unstamped foreign head counts toward P2.3 step 2's number.
  live.noteGithubHead({ commit: 'c-old', blob: 'blob-old', remoteList: [list[1]], actor: 'server:github-pull' });
  assert.equal((live.status() as any).counters.staleEcho.github.unstampedHeads, 1);
  const [today] = summarizeGithubHeads(f.storeDir, 1, Date.now());
  assert.equal(today.foreign, 2);
  assert.equal(today.unstampedHeads, 1);
});

test('staleEchoPages off: GitHub merges and heads are not checked, PUTs still are', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEchoPages: 'off' });
  const r0 = live.store!.getDoc('doc-a')!.rev;
  const s0 = live.store!.peek('doc-a');
  agentChange(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma imperial'));
  assert.ok(pull(live, [pagesCopy(s0, r0, (d) => (d.updatedAt = new Date(Date.now() + 60_000).toISOString()))]));
  assert.equal(ghRows(f.storeDir).length, 0);
  live.noteGithubHead({ commit: 'c', blob: 'blob-x', remoteList: [s0], actor: 'server:github-pull' });
  assert.equal(rows(f.storeDir, 'github-').length, 0);
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: r0, patchKeys: ['promptConfig'] } });
  const tab = live.readClones();
  tab.find((d: any) => d.id === 'doc-a').promptConfig.TEMA_VIDEO = 'Roma imperial';
  assert.ok(live.write(tab));
  assert.equal(rows(f.storeDir).filter((r) => r.sender.kind === 'tab').length, 1);
});

test('diagnostics: flags as configured and effective, counters since boot, the last days of both logs', async () => {
  const { f, live } = await booted({ docStore: 'on', staleEcho: 'enforce' });
  const r0 = live.store!.getDoc('doc-a')!.rev;
  const s0 = live.store!.peek('doc-a');
  agentChange(f, live, (d) => (d.promptConfig.TEMA_VIDEO = 'Roma imperial'));
  assert.ok(pull(live, [pagesCopy(s0, r0, (d) => (d.updatedAt = new Date(Date.now() + 60_000).toISOString()))]));
  live.noteGithubHead({ commit: 'c', blob: 'blob-y', remoteList: [s0], actor: 'server:github-pull' });
  const d = live.diagnostics(3) as any;
  assert.equal(d.storeOn, true);
  assert.equal(d.indexReady, true);
  assert.deepEqual(d.flags.staleEcho, { configured: 'enforce', effective: 'enforce' });
  assert.deepEqual(d.flags.staleEchoPages, { configured: null, effective: 'log' });
  assert.equal(d.sinceBoot.staleEcho.bySender['github-pages'], 1);
  assert.equal(d.sinceBoot.staleEcho.github.foreignHeads, 1);
  assert.equal(d.days.length, 3);
  assert.equal(d.days[0].lines, 1);
  assert.equal(d.days[0].dropsBySender['github-pages'], 1);
  assert.equal(d.githubDays[0].foreign, 1);
  assert.equal(d.conflictFiles.length, 1);
});

test('rev-less agent PUTs are counted per actor', async () => {
  const { f, live } = await booted();
  f.ctx.current = requestCtx({ ua: 'agent', actor: 'agent:gemini', putInfo: { docId: 'doc-a', patchKeys: ['topic'] } });
  const list = live.readClones();
  list.find((d: any) => d.id === 'doc-a').topic = 'otro';
  assert.ok(live.write(list));
  assert.equal((live.status() as any).counters.staleEcho.revLessAgents['agent:gemini'], 1);
});

test('conflict store: values inline up to the cap, else size and hash; newest first; doc filter; per-write cap; 30-day retention', () => {
  const dir = tempDir('conflicts-');
  assert.deepEqual(keepValue(undefined), { absent: true });
  assert.deepEqual(keepValue('x'), { v: 'x' });
  const big = 'y'.repeat(CONFLICT_VALUE_MAX + 10);
  const kb = keepValue(big) as any;
  assert.equal(kb.v, undefined);
  assert.equal(kb.hash, hashValue(big));
  const now = Date.parse('2026-12-17T12:00:00.000Z');
  const mk = (docId: string, i: number, atMs = now) =>
    conflictEntry({
      atMs,
      docId,
      p: ['promptConfig', `K${i}`],
      reason: 'raw-echo',
      mode: 'log',
      sender: { kind: 'tab' },
      curRev: 5,
      k: 3,
      kSource: 'bodyRev',
      value: `v${i}`,
      kept: `k${i}`,
    });
  assert.equal(appendConflicts(dir, [mk('doc-a', 1), mk('doc-b', 2)], now), 2);
  assert.equal(appendConflicts(dir, [mk('doc-a', 3)], now), 1);
  const all = readConflicts(dir, { nowMs: now, days: 1 });
  assert.deepEqual(all.entries.map((e) => e.path), ['promptConfig/K3', 'promptConfig/K2', 'promptConfig/K1']);
  assert.deepEqual(readConflicts(dir, { nowMs: now, docId: 'doc-a' }).entries.map((e) => e.path), ['promptConfig/K3', 'promptConfig/K1']);
  assert.equal(readConflicts(dir, { nowMs: now, limit: 1 }).truncated, true);
  const many = Array.from({ length: CONFLICT_PER_WRITE_MAX + 5 }, (_, i) => mk('doc-c', i));
  assert.equal(appendConflicts(dir, many, now), CONFLICT_PER_WRITE_MAX);
  // Retention: a day file older than 30 days goes at the next day's first append.
  const old = path.join(dir, 'conflicts', '2026-11-01.jsonl');
  fs.writeFileSync(old, `${JSON.stringify(mk('doc-z', 9, Date.parse('2026-11-01T00:00:00.000Z')))}\n`);
  const later = now + 24 * 3600 * 1000;
  assert.equal(pruneConflicts(dir, later), 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(pruneConflicts(dir, later), 0, 'once per day');
});

test('lineage: a trustworthy copy stamp (written with the body\'s updatedAt) names the origin\'s lineage; any other stamp does not', () => {
  const at = '2026-12-17T10:00:00.000Z';
  const tab = requestCtx({ stamp: { lin: 'tX.2', seq: 7, at }, putInfo: { docId: 'doc-a', bodyUpdatedAt: at } });
  const o = originFromCtx(tab);
  assert.equal(o.kind, 'tab');
  assert.equal(o.lin, 'tX.2');
  assert.equal(o.lseq, 7);
  const carried = originFromCtx(requestCtx({ stamp: { lin: 'tX.2', seq: 7, at }, putInfo: { docId: 'doc-a', bodyUpdatedAt: '2026-12-17T10:00:05.000Z' } }));
  assert.equal(carried.lin, undefined, 'an old bundle carrying the stamp along');
  assert.equal(originFromCtx(requestCtx({ stamp: { lin: 'tX.2' } })).lin, undefined, 'malformed');
  const base = { kind: 'github-pages' as const, actor: 'server:github-pull', commit: 'c' };
  assert.deepEqual(githubCopyOrigin(base, { updatedAt: at, _k: { lin: 'tP.1', seq: 2, at } }), { ...base, lin: 'tP.1', lseq: 2 });
  assert.equal(githubCopyOrigin(base, { updatedAt: at }), undefined);
  assert.equal(githubCopyOrigin(base, { updatedAt: 'x', _k: { lin: 'tP.1', seq: 2, at } }), undefined);
});

test('a rev-less agent that sends a new updatedAt: K never comes from the checked write\'s own commit', async () => {
  const { f, live } = await booted();
  // A tab changes the topic first.
  f.ctx.current = requestCtx({ putInfo: { docId: 'doc-a', bodyRev: live.store!.getDoc('doc-a')!.rev, patchKeys: ['topic'] } });
  const tab = live.readClones();
  const before = JSON.parse(JSON.stringify(tab.find((d: any) => d.id === 'doc-a')));
  tab.find((d: any) => d.id === 'doc-a').topic = 'Roma nueva';
  assert.ok(live.write(tab));
  // A rev-less agent re-sends the old topic with an updatedAt of its own (a new value).
  const newU = new Date(Date.now() + 5_000).toISOString();
  f.ctx.current = requestCtx({ ua: 'agent', actor: 'agent', putInfo: { docId: 'doc-a', bodyUpdatedAt: newU, patchKeys: ['topic', 'updatedAt'] } });
  const ag = live.readClones();
  const d = ag.find((x: any) => x.id === 'doc-a');
  d.topic = before.topic;
  d.updatedAt = newU;
  assert.ok(live.write(ag));
  const row = rows(f.storeDir).find((r) => r.sender.kind === 'agent');
  assert.ok(row, 'the agent write is listed');
  assert.notEqual(row.kSource, 'updatedAt', 'its own commit set that updatedAt: never its base');
  // 12/17: with no base (first-boot) a value the doc held before may be a deliberate revert: logged only
  assert.equal(row.kSource, 'first-boot');
  assert.ok(decided(row).includes('topic:agent-no-base'));
});
