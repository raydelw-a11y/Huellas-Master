/**
 * P2.2a: the client side of the copy stamp (§2.10, §4.2): tags, floors, stamps written by saves, merges and the
 * clip-review overlay, src labels, the PUT retry. The scenario tests (R1b, R1f, R1g, R1h) feed the stamps these helpers
 * write into the server's filter (checkStaleEcho) over a hand-built leaf index, as the server would see them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { hashValue } from '../../src/sync/core/canonical.ts';
import { checkStaleEcho } from '../../src/sync/core/staleEcho.ts';
import { lowerClipsFloor, minFloor, nextStamp, parseStamp, stampAfterMerge, KNOWN_MAX } from '../../src/sync/core/copyStamp.ts';
import {
  clientBuild,
  isMyLineage,
  newLineage,
  patchFloors,
  retagLikeServer,
  setMinTag,
  srcFor,
  SRC,
  stampDoc,
  stampForSave,
  tabId,
  tagOf,
  tagUntagged,
  userIntent,
} from '../../src/sync/provenance.ts';
import { putWithRetry, isRetryableStatus } from '../../src/sync/putRetry.ts';
import { LeafIndex } from '../../server/docStore/index.ts';
import type { JournalLine, Origin } from '../../server/docStore/journal.ts';

// ---------------------------------------------------------------------------------------------------------------
// pure stamp writers
// ---------------------------------------------------------------------------------------------------------------

test('minFloor: store-start is below every rev; undefined is no floor', () => {
  assert.equal(minFloor(5, 3), 3);
  assert.equal(minFloor(undefined, 3), 3);
  assert.equal(minFloor(5, undefined), 5);
  assert.equal(minFloor('store-start', 3), 'store-start');
  assert.equal(minFloor(undefined, undefined), undefined);
});

test('nextStamp: the same lineage while the copy is this page\'s own unedited copy; otherwise a new lineage that knows the old one', () => {
  let n = 0;
  const opts = (at: string) => ({ tabId: 'tA', newLineage: () => `tA.${++n}`, updatedAt: at });
  const s1 = nextStamp({ rev: 10, updatedAt: 'u0' }, opts('u1'));
  assert.deepEqual(s1, { lin: 'tA.1', seq: 1, at: 'u1' });
  const s2 = nextStamp({ rev: 10, updatedAt: 'u1', _k: s1 }, opts('u2'));
  assert.deepEqual([s2.lin, s2.seq, s2.at], ['tA.1', 2, 'u2']);
  // Edited since by an old bundle (updatedAt moved, stamp not): a new lineage that knows tA.1:2.
  const s3 = nextStamp({ rev: 10, updatedAt: 'other', _k: s2 }, opts('u3'));
  assert.deepEqual([s3.lin, s3.seq, s3.known], ['tA.2', 1, { 'tA.1': 2 }]);
  // Another tab's copy: never continued.
  const s4 = nextStamp({ rev: 10, updatedAt: 'u9', _k: { lin: 'tB.4', seq: 7, at: 'u9', known: { 'tC.1': 2 } } }, opts('u10'));
  assert.deepEqual([s4.lin, s4.seq, s4.known], ['tA.3', 1, { 'tC.1': 2, 'tB.4': 7 }]);
  // isOwnLineage decides over the tab-id prefix (a duplicated tab shares the id).
  const s5 = nextStamp({ rev: 10, updatedAt: 'u1', _k: s1 }, { ...opts('u2'), isOwnLineage: () => false });
  assert.notEqual(s5.lin, 'tA.1');
  // known is capped (the oldest goes).
  const many: Record<string, number> = {};
  for (let i = 0; i < KNOWN_MAX; i++) many[`tX.${i}`] = i;
  const s6 = nextStamp({ rev: 1, updatedAt: 'z', _k: { lin: 'tY.1', seq: 3, at: 'other', known: many } }, opts('u'));
  assert.equal(Object.keys(s6.known!).length, KNOWN_MAX);
  assert.equal(s6.known!['tY.1'], 3);
  assert.equal('tX.0' in s6.known!, false);
});

test('nextStamp: floors only go down while the copy lives; u follows user and automatic saves', () => {
  const o = { tabId: 'tA', newLineage: () => 'tA.1', updatedAt: 'u1' };
  const a = nextStamp({ rev: 20, updatedAt: 'u0' }, { ...o, floors: { promptConfig: 15, clips: undefined }, userKeys: ['topic'] });
  assert.deepEqual(a.c, { promptConfig: 15 });
  assert.deepEqual(a.u, ['topic']);
  const b = nextStamp({ rev: 20, updatedAt: 'u1', _k: a }, { ...o, updatedAt: 'u2', floors: { promptConfig: 18, clips: 12 }, autoKeys: ['topic'] });
  assert.deepEqual(b.c, { promptConfig: 15, clips: 12 }, '18 never raises 15');
  assert.equal(b.u, undefined);
  const c = nextStamp({ rev: 20, updatedAt: 'u2', _k: b }, { ...o, updatedAt: 'u3', floors: { promptConfig: 'store-start' } });
  assert.equal(c.c!.promptConfig, 'store-start');
});

test('stampAfterMerge: a merge equal to a stampless winner has no stamp; imported values lower the floors and bring the other lineage', () => {
  const remote = { id: 'd', rev: 50, updatedAt: 'r', topic: 'T', promptConfig: { A: '1' }, clips: [{ n: 1 }] };
  const local = { id: 'd', rev: 40, updatedAt: 'l', topic: 'T', rawSunoText: 'old', promptConfig: { A: '1' }, clips: [{ n: 1 }], _k: { lin: 'tL.1', seq: 4, at: 'l' } };
  assert.equal(stampAfterMerge(remote, local, { ...remote }), undefined);
  const merged = { ...remote, rawSunoText: 'old', promptConfig: { A: '1', B: 'x' } };
  const s = stampAfterMerge(remote, local, merged)!;
  assert.deepEqual(s.c, { '@top': 40, promptConfig: 40 });
  assert.equal(s.known!['tL.1'], 4);
  assert.equal(s.at, '', 'knowledge only, never identity');
  assert.equal(parseStamp(s)!.lin.length > 0, true);
  // The local copy won (newer) and imported a remote value: its own lineage stays trustworthy, floor at min(own rev, remote rev).
  const lwin = { ...local, updatedAt: 'l2', _k: { lin: 'tL.1', seq: 5, at: 'l2' } };
  const m2 = { ...lwin, promptConfig: { A: '1', R: 'from remote' } };
  const s2 = stampAfterMerge(lwin, remote, m2)!;
  assert.equal(s2.at, 'l2');
  assert.deepEqual(s2.c, { promptConfig: 40 });
});

test('lowerClipsFloor: the overlay lowers c.clips (store-start for entries saved before P2.2a)', () => {
  assert.deepEqual(lowerClipsFloor({ rev: 30 }, 25)!.c, { clips: 25 });
  const st = { lin: 'tA.1', seq: 2, at: 'u', c: { clips: 20 } };
  assert.deepEqual(lowerClipsFloor({ rev: 30, updatedAt: 'u', _k: st }, 25)!.c, { clips: 20 });
  assert.equal(lowerClipsFloor({ rev: 30, updatedAt: 'u', _k: st }, 'store-start')!.c!.clips, 'store-start');
  assert.equal(lowerClipsFloor({ rev: 30, updatedAt: 'u', _k: st }, 'store-start')!.at, 'u', 'a trustworthy stamp stays so');
});

// ---------------------------------------------------------------------------------------------------------------
// tags
// ---------------------------------------------------------------------------------------------------------------

test('tags: only untagged containers, the doc\'s rev; spread copies a tag; frozen objects and rev-less docs are left alone; JSON never sees them', () => {
  const doc: any = { id: 'd', rev: 7, promptConfig: { A: 1 }, clips: [{ n: 1 }, { n: 2 }], references: [{ id: 'r1' }], topic: 'x' };
  tagUntagged(doc);
  assert.deepEqual(tagOf(doc.promptConfig), { docId: 'd', rev: 7 });
  assert.deepEqual(tagOf(doc.clips[1]), { docId: 'd', rev: 7 });
  assert.deepEqual(tagOf(doc.references[0]), { docId: 'd', rev: 7 });
  assert.equal(JSON.stringify(doc).includes('rev":7,"promptConfig'), true);
  assert.equal(Object.keys(doc.promptConfig).join(), 'A');
  // A newer copy keeps an old container's tag (never raised).
  const newer: any = { ...doc, rev: 9, promptConfig: doc.promptConfig };
  tagUntagged(newer);
  assert.equal(tagOf(newer.promptConfig)!.rev, 7);
  // Spread copies the tag.
  assert.equal(tagOf({ ...doc.promptConfig, B: 2 })!.rev, 7);
  const frozen = Object.freeze({ A: 1 });
  tagUntagged({ id: 'f', rev: 1, promptConfig: frozen });
  assert.equal(tagOf(frozen), undefined);
  const revless: any = { id: 'n', promptConfig: {} };
  tagUntagged(revless);
  assert.equal(tagOf(revless.promptConfig), undefined);
});

test('patchFloors: the lowest tag of each shipped container; untagged lowers nothing; another doc\'s tag is cross-doc; a doc-tagged patch lowers @top', () => {
  const a: any = tagUntagged({ id: 'a', rev: 10, promptConfig: { X: 1 }, clips: [{ n: 1 }] });
  const old: any = tagUntagged({ id: 'a', rev: 6, promptConfig: { X: 0 }, clips: [{ n: 1 }] });
  const other: any = tagUntagged({ id: 'b', rev: 3, promptConfig: { Y: 1 } });
  const updated: any = { id: 'a', topic: 't', promptConfig: { ...old.promptConfig, X: 2 }, clips: [a.clips[0], old.clips[0], { n: 3 }], references: [{ id: 'fresh' }] };
  const r = patchFloors(updated, ['promptConfig', 'clips', 'references', 'topic']);
  assert.deepEqual(r.floors, { promptConfig: 6, clips: 6 });
  assert.deepEqual(r.crossDoc, []);
  const r2 = patchFloors({ id: 'a', promptConfig: { ...other.promptConfig } }, ['promptConfig']);
  assert.deepEqual(r2.crossDoc, ['promptConfig']);
  const r3 = patchFloors({ id: 'a', topic: 'z' }, ['topic'], { ...old, topic: 'z' });
  assert.deepEqual(r3.floors, { '@top': 6 });
});

test('setMinTag gives a merged container the lowest tag of its sources', () => {
  const base: any = tagUntagged({ id: 'a', rev: 12, promptConfig: { X: 1 } });
  const stale: any = tagUntagged({ id: 'a', rev: 8, promptConfig: { X: 0 } });
  const merged: any = { ...base.promptConfig, ...stale.promptConfig, T: 1 };
  merged[SRC] = { docId: 'a', rev: 12 };
  setMinTag(merged, [base.promptConfig, stale.promptConfig], 'a');
  assert.equal(tagOf(merged)!.rev, 8);
  // Another doc's tag never wins.
  const foreign: any = tagUntagged({ id: 'z', rev: 1, promptConfig: { Q: 1 } });
  const m2: any = { ...foreign.promptConfig, ...base.promptConfig };
  setMinTag(m2, [foreign.promptConfig, base.promptConfig], 'a');
  assert.deepEqual(tagOf(m2), { docId: 'a', rev: 12 });
});

test('retagLikeServer: containers and elements equal to the server copy take its rev; the rest keep their tag', () => {
  const local: any = tagUntagged({ id: 'a', rev: 10, promptConfig: { X: 1 }, timelineSettings: { z: 1 }, clips: [{ id: 'c1', v: 1 }, { id: 'c2', v: 2 }] });
  const server: any = { id: 'a', rev: 50, promptConfig: { X: 1 }, timelineSettings: { z: 2 }, clips: [{ id: 'c2', v: 2 }, { id: 'c1', v: 9 }] };
  const merged: any = { ...local, rev: 50, promptConfig: { ...local.promptConfig }, clips: [...local.clips] };
  retagLikeServer(merged, server);
  assert.equal(tagOf(merged.promptConfig)!.rev, 50, 'equal to the server: raised');
  assert.equal(tagOf(merged.timelineSettings)!.rev, 10, 'different: kept');
  assert.equal(tagOf(merged.clips[1])!.rev, 50, 'c2 equals the server\'s c2 (matched by id)');
  assert.equal(tagOf(merged.clips[0])!.rev, 10, 'c1 differs');
  retagLikeServer(merged, { ...server, id: 'other' });
  retagLikeServer(merged, { ...server, rev: undefined });
});

test('src labels: user only for src user or inside userIntent; source is only a label', () => {
  assert.equal(srcFor({ source: 'user-textarea' }), 'auto:user-textarea');
  assert.equal(srcFor({ source: 'user-textarea', src: 'user' }), 'user');
  assert.equal(srcFor(), 'auto:update');
  assert.equal(userIntent(() => srcFor({ source: 'x' })), 'user');
  assert.equal(srcFor({ source: 'x' }), 'auto:x', 'the bracket ended');
  assert.throws(() => userIntent(() => { throw new Error('boom'); }));
  assert.equal(srcFor(), 'auto:update', 'ended after a throw too');
  assert.equal(clientBuild(), 'b=dev;n=unknown');
});

test('lineages: this page\'s own, named after the tab id; stampForSave continues them, stampDoc stamps a copy', () => {
  const id = tabId();
  assert.match(id, /^t[0-9a-f]{6}$/);
  const lin = newLineage();
  assert.ok(lin.startsWith(`${id}.`));
  assert.ok(isMyLineage(lin));
  assert.equal(isMyLineage(`${id}.999999`), false);
  const d0: any = tagUntagged({ id: 'd', rev: 5, updatedAt: 'u0', promptConfig: { A: 1 } });
  const d1: any = { ...d0, promptConfig: { ...d0.promptConfig, A: 2 }, updatedAt: 'u1' };
  const s1 = stampForSave(d0, d1, ['promptConfig'], { src: 'user' }).stamp;
  assert.equal(s1.seq, 1);
  assert.deepEqual(s1.c, { promptConfig: 5 });
  assert.deepEqual(s1.u, ['promptConfig']);
  const d2 = stampDoc({ ...d1, _k: s1 }, { ...d1, _k: s1, topic: 'z', updatedAt: 'u2' } as any, undefined, 'auto:x') as any;
  assert.deepEqual([d2._k.lin, d2._k.seq, d2._k.at], [s1.lin, 2, 'u2']);
});

// ---------------------------------------------------------------------------------------------------------------
// the PUT retry
// ---------------------------------------------------------------------------------------------------------------

function resp(status: number): Response {
  return new Response(status === 204 ? null : '{}', { status, headers: { 'content-type': 'application/json' } });
}

test('putWithRetry: retries a refused connection or a tunnel 502/530 while still wanted; returns 2xx/4xx at once; null when superseded', async () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new TypeError('Failed to fetch');
    if (calls === 2) return resp(502);
    return resp(200);
  };
  const r = await putWithRetry('/x', '{}', () => true, { fetchImpl: flaky as any, sleep });
  assert.equal(r!.status, 200);
  assert.deepEqual(sleeps, [2000, 4000]);
  assert.equal((await putWithRetry('/x', '{}', () => true, { fetchImpl: (async () => resp(409)) as any, sleep }))!.status, 409);
  assert.equal((await putWithRetry('/x', '{}', () => true, { fetchImpl: (async () => resp(500)) as any, sleep }))!.status, 500, '500 is not a restart');
  let wanted = true;
  const superseded = await putWithRetry('/x', '{}', () => wanted, {
    fetchImpl: (async () => {
      wanted = false;
      throw new TypeError('Failed to fetch');
    }) as any,
    sleep,
  });
  assert.equal(superseded, null);
  // Exhausted: the last 503 is returned, a network error thrown (the caller then falls back to GitHub).
  assert.equal((await putWithRetry('/x', '{}', () => true, { fetchImpl: (async () => resp(503)) as any, sleep, delays: [1, 1] }))!.status, 503);
  await assert.rejects(putWithRetry('/x', '{}', () => true, { fetchImpl: (async () => { throw new TypeError('down'); }) as any, sleep, delays: [1] }));
  assert.equal(isRetryableStatus(502), true);
  assert.equal(isRetryableStatus(404), false);
  assert.equal(isRetryableStatus(530), false, 'the tunnel cannot reach the Mac (asleep): fall back at once');
  assert.equal((await putWithRetry('/x', '{}', () => true, { fetchImpl: (async () => resp(530)) as any, sleep }))!.status, 530);
});

// ---------------------------------------------------------------------------------------------------------------
// scenarios through the server's filter
// ---------------------------------------------------------------------------------------------------------------

const AGENT: Origin = { kind: 'agent', actor: 'agent', deviceKey: 'cli:local' };
function entry(docId: string, rev: number, p: any[], before: unknown, after: unknown, origin: Origin = AGENT): JournalLine {
  return {
    v: 1,
    docId,
    rev,
    at: rev,
    origin,
    ops: [{ p, k: before === undefined ? 'insert' : after === undefined ? 'remove' : 'set', ph: hashValue(before), nh: hashValue(after) }],
  } as unknown as JournalLine;
}
function idx(lines: JournalLine[]): LeafIndex {
  const i = new LeafIndex();
  // nowMs just after the newest line: every line is inside the 30-day horizon
  i.build(lines, Math.max(...lines.map((l) => l.at)) + 1);
  return i;
}
const reasonsOf = (r: any) => r.decisions.map((d: any) => `${(d.path as any[]).map((s) => (typeof s === 'string' ? s : JSON.stringify(s))).join('.')}:${d.reason}`);

test('R1b (laundering): a handler closed over the copy at rev r saves its result after the working copy merged an agent\'s X at r+1; a keystroke saves before the reply: X survives both bodies (floor r)', () => {
  const r = 100;
  const atR: any = tagUntagged({ id: 'd', rev: r, updatedAt: 'u0', promptConfig: { X: 'a', TEMA: 't0' } });
  // The working copy adopted the server copy at r+1 (the agent set X to 'b').
  const work: any = tagUntagged({ id: 'd', rev: r + 1, updatedAt: 'u1', promptConfig: { X: 'b', TEMA: 't0' } });
  const index = idx([entry('d', r + 1, ['promptConfig', 'X'], 'a', 'b')]);
  // 1. The handler's save: {promptConfig: {...pcR, RESULT}} merged into the working copy, as updateActiveDoc does.
  const patch1 = { promptConfig: { ...atR.promptConfig, RESULT: 'ok' } };
  const pc1: any = { ...work.promptConfig, ...patch1.promptConfig };
  setMinTag(pc1, [work.promptConfig, patch1.promptConfig], 'd');
  const body1: any = { ...work, promptConfig: pc1, updatedAt: 'u2' };
  body1._k = stampForSave(work, body1, ['promptConfig'], { src: 'auto:h', patch: patch1, extra: { promptConfig: [work.promptConfig, patch1.promptConfig] } }).stamp;
  assert.equal(body1._k.c.promptConfig, r);
  const v1 = checkStaleEcho({ docId: 'd', current: work, incoming: body1, currentRev: r + 1, firstBootSeq: 1, sender: 'tab', rev: r + 1, patchKeys: ['promptConfig'], hasPutInfo: true, stamp: body1._k, index });
  assert.deepEqual(reasonsOf(v1), ['promptConfig.X:raw-echo']);
  // 2. A keystroke before the reply: {...activeDoc.promptConfig, TEMA} from the first save's copy.
  const patch2 = { promptConfig: { ...body1.promptConfig, TEMA: 't1' } };
  const pc2: any = { ...body1.promptConfig, ...patch2.promptConfig };
  setMinTag(pc2, [body1.promptConfig, patch2.promptConfig], 'd');
  const body2: any = { ...body1, promptConfig: pc2, updatedAt: 'u3' };
  body2._k = stampForSave(body1, body2, ['promptConfig'], { src: 'user', patch: patch2, extra: { promptConfig: [body1.promptConfig, patch2.promptConfig] } }).stamp;
  assert.equal(body2._k.c.promptConfig, r, 'still r on the second body');
  assert.equal(body2._k.lin, body1._k.lin);
  const v2 = checkStaleEcho({ docId: 'd', current: work, incoming: body2, currentRev: r + 1, firstBootSeq: 1, sender: 'tab', rev: r + 1, patchKeys: ['promptConfig'], hasPutInfo: true, stamp: body2._k, index });
  assert.ok(reasonsOf(v2).includes('promptConfig.X:raw-echo'));
});

test('R1f: a field cleared on the Mac, re-imported by a Pages merge\'s fill-if-empty: the merged copy\'s @top floor makes its next push a raw echo', () => {
  const r = 200;
  const remote = { id: 'd', rev: r + 1, updatedAt: 'R', topic: 'T', rawSunoText: '' };
  const local = { id: 'd', rev: r, updatedAt: 'L', topic: 'T', rawSunoText: 'old songs' };
  const merged: any = { ...remote, rawSunoText: 'old songs' };
  merged._k = stampAfterMerge(remote, local, merged);
  assert.equal(merged._k.c['@top'], r);
  // B edits the topic and pushes (its rev is the remote's).
  const pushed: any = { ...merged, topic: 'T2', updatedAt: 'B1' };
  pushed._k = nextStamp(merged, { tabId: 'tB', newLineage: () => 'tB.1', updatedAt: 'B1' });
  const index = idx([entry('d', r + 1, ['rawSunoText'], 'old songs', '')]);
  const v = checkStaleEcho({ docId: 'd', current: remote, incoming: pushed, currentRev: r + 1, firstBootSeq: 1, sender: 'github-pages', rev: r + 1, hasPutInfo: false, stamp: pushed._k, remote: pushed, index });
  assert.deepEqual(reasonsOf(v), ['rawSunoText:raw-echo']);
});

test('R1g: the clip-review overlay brings back a file the Mac cleared: the overlay floor makes it a raw echo (and store-start entries never trigger fill-only)', () => {
  const r = 300;
  const clipPath = ['clips', { n: 12, id: 'c12' }, 'videoSavedFileName'];
  const index = idx([entry('d', r + 1, clipPath, 'Clip_12.mp4', '')]);
  const current = { id: 'd', rev: r + 1, updatedAt: 'M', clips: [{ id: 'c12', clipNumber: 12, videoSavedFileName: '' }] };
  for (const floor of [r, 'store-start'] as const) {
    const withOverlay: any = { ...current, clips: [{ id: 'c12', clipNumber: 12, videoSavedFileName: 'Clip_12.mp4' }] };
    withOverlay._k = lowerClipsFloor(current, floor);
    const pushed: any = { ...withOverlay, topic: 'x', updatedAt: 'P1' };
    pushed._k = nextStamp(withOverlay, { tabId: 'tP', newLineage: () => 'tP.1', updatedAt: 'P1' });
    const v = checkStaleEcho({ docId: 'd', current, incoming: pushed, currentRev: r + 1, firstBootSeq: 1, sender: 'github-pages', rev: r + 1, hasPutInfo: false, stamp: pushed._k, remote: pushed, index });
    assert.equal(v.fillOnly, false);
    assert.ok(reasonsOf(v).some((x: string) => x.endsWith('videoSavedFileName:raw-echo')), `${floor}: ${reasonsOf(v)}`);
  }
});

test('R1h: one tab locks and unlocks before any merge: the unlock is its own lineage, not a stale echo; another tab\'s stale unlock is', () => {
  const r = 400;
  const d0: any = { id: 'd', rev: r, updatedAt: 'u0', promptConfig: { PRODUCTION_LOCKED: 'NO' } };
  const locked: any = stampDoc(d0, { ...d0, promptConfig: { PRODUCTION_LOCKED: 'YES' }, updatedAt: 'u1' }, ['promptConfig'], 'user');
  const lockOrigin: Origin = { kind: 'tab', actor: 'tab', lin: locked._k.lin, lseq: locked._k.seq };
  const index = idx([entry('d', r + 1, ['promptConfig', 'PRODUCTION_LOCKED'], 'NO', 'YES', lockOrigin)]);
  const unlocked: any = stampDoc(locked, { ...locked, promptConfig: { PRODUCTION_LOCKED: 'NO' }, updatedAt: 'u2' }, ['promptConfig'], 'user');
  assert.equal(unlocked._k.lin, locked._k.lin);
  const own = checkStaleEcho({ docId: 'd', current: { ...locked, rev: r + 1 }, incoming: unlocked, currentRev: r + 1, firstBootSeq: 1, sender: 'tab', rev: r, patchKeys: ['promptConfig'], hasPutInfo: true, stamp: unlocked._k, index });
  assert.deepEqual(reasonsOf(own), []);
  const stale: any = { ...d0, promptConfig: { PRODUCTION_LOCKED: 'NO' }, topic: 'x', updatedAt: 'v1' };
  stale._k = nextStamp(d0, { tabId: 'tOther', newLineage: () => 'tOther.1', updatedAt: 'v1' });
  const other = checkStaleEcho({ docId: 'd', current: { ...locked, rev: r + 1 }, incoming: stale, currentRev: r + 1, firstBootSeq: 1, sender: 'tab', rev: r, patchKeys: ['promptConfig'], hasPutInfo: true, stamp: stale._k, index });
  assert.deepEqual(reasonsOf(other), ['promptConfig.PRODUCTION_LOCKED:raw-echo']);
});

// P5: the full tags also tag whole arrays (for inference). The save floors must stay exactly as in P2: elements only.
test('P5: a whole-array tag never changes the save floors', () => {
  const emptyDoc: Record<string, unknown> = { id: 'd1', rev: 3, clips: [], promptConfig: {} };
  tagUntagged(emptyDoc, { ver: 1, now: 0, raw: null });
  assert.ok(tagOf(emptyDoc.clips), 'P5 tags the array itself');
  const a = patchFloors({ id: 'd1', clips: emptyDoc.clips } as Record<string, unknown>, ['clips']);
  assert.equal(a.floors.clips, undefined, 'an empty tagged array lowers nothing (as in P2)');

  const el = { clipNumber: 1, id: 'c1' };
  Object.defineProperty(el, SRC, { value: { docId: 'd1', rev: 9 }, enumerable: true, writable: true, configurable: true });
  const arr = [el];
  Object.defineProperty(arr, SRC, { value: { docId: 'd1', rev: 2 }, enumerable: true, writable: true, configurable: true });
  const b = patchFloors({ id: 'd1', clips: arr } as Record<string, unknown>, ['clips']);
  assert.equal(b.floors.clips, 9, 'the floor comes from the elements, never from the array tag');
});
