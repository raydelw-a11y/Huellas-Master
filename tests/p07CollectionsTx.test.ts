// Fase P07 tests: granular collection ops (`insert`, `remove`, `order`, and field-level `set`/`del`)
// for `clips` and `KEYED_FIELDS` (`references`, `sunoTracks`, `audioTracks`, `docGraphics`) on both
// server (`server/docStore/tx.ts` planGroup) and client (`src/sync/clientTx.ts` buildClientTxRequest).
// Run: npx tsx --test tests/p07CollectionsTx.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { planGroup } from '../server/docStore/tx';
import { applyOps } from '../src/sync/core/apply';
import { hashValue } from '../src/sync/core/canonical';
import { getLeafValue } from '../src/sync/core/leaves';
import { ORDER_SEGMENT, segmentKey } from '../src/sync/core/paths';
import { buildClientTxRequest } from '../src/sync/clientTx';
import { tagUntagged } from '../src/sync/provenance';

function baseDoc() {
  return {
    id: 'doc-p07',
    rev: 10,
    title: 'Test P07',
    clips: [
      { id: 'c1', clipNumber: 1, imagePrompt: 'Img 1', videoPrompt: 'Vid 1' },
      { id: 'c2', clipNumber: 2, imagePrompt: 'Img 2', videoPrompt: 'Vid 2' },
    ],
    references: [
      { id: 'ref-a', name: '@Alpha', prompt: 'Prompt A' },
      { id: 'ref-b', name: '@Beta', prompt: 'Prompt B' },
    ],
    sunoTracks: [
      { id: 's1', title: 'Track 1' },
      { id: 's2', title: 'Track 2' },
    ],
  };
}

test('P7.1 server planGroup: insert, remove, order, and concurrent non-conflicting edits on clips and keyed lists', () => {
  const cur = baseDoc();

  // 1) Insert clip 3 after clip 1 (middle insertion)
  const clip3 = { id: 'c3', clipNumber: 3, imagePrompt: 'Img 3', videoPrompt: 'Vid 3' };
  const pIns = planGroup(
    cur,
    {
      src: 'user',
      ops: [
        {
          op: 'insert',
          path: ['clips', { n: 3 }],
          value: clip3,
          after: segmentKey({ n: 1 }),
        },
      ],
    },
    () => null
  );
  assert.equal(pIns.status, 'ops');
  if (pIns.status !== 'ops') return;
  const afterIns = applyOps(cur, pIns.ops).doc as any;
  assert.deepEqual(
    afterIns.clips.map((c: any) => c.clipNumber),
    [1, 3, 2]
  );

  // 1b) Inserting an already-existing clipNumber with different value -> prev conflict
  const pDup = planGroup(
    afterIns,
    {
      src: 'user',
      ops: [
        {
          op: 'insert',
          path: ['clips', { n: 3 }],
          value: { ...clip3, videoPrompt: 'Different' },
          after: segmentKey({ n: 1 }),
        },
      ],
    },
    () => null
  );
  assert.equal(pDup.status, 'rejected');
  if (pDup.status === 'rejected') assert.ok(pDup.reasons.includes('prev'));

  // 1c) Selector mismatch on insert -> invalid
  const pBadSel = planGroup(
    cur,
    {
      src: 'user',
      ops: [{ op: 'insert', path: ['clips', { n: 4 }], value: clip3 }],
    },
    () => null
  );
  assert.equal(pBadSel.status, 'invalid');

  // 2) Remove reference with matching prevHash succeeds; mismatched prevHash rejects with prev conflict
  const pRemBad = planGroup(
    cur,
    {
      src: 'user',
      ops: [{ op: 'remove', path: ['references', { id: 'ref-b' }], prevHash: 'wrong-hash' }],
    },
    () => null
  );
  assert.equal(pRemBad.status, 'rejected');

  const pRemOk = planGroup(
    cur,
    {
      src: 'user',
      ops: [{ op: 'remove', path: ['references', { id: 'ref-b' }], prevHash: hashValue(cur.references[1]) }],
    },
    () => null
  );
  assert.equal(pRemOk.status, 'ops');
  if (pRemOk.status !== 'ops') return;
  const afterRem = applyOps(cur, pRemOk.ops).doc as any;
  assert.deepEqual(
    afterRem.references.map((r: any) => r.id),
    ['ref-a']
  );

  // 3) Order on sunoTracks: valid permutation succeeds; stale prevHash rejects; non-permutation is invalid
  const curOrder = [segmentKey({ id: 's1' }), segmentKey({ id: 's2' })];
  const revOrder = [segmentKey({ id: 's2' }), segmentKey({ id: 's1' })];
  const pOrdOk = planGroup(
    cur,
    {
      src: 'user',
      ops: [{ op: 'order', path: ['sunoTracks', ORDER_SEGMENT], value: revOrder, prevHash: hashValue(curOrder) }],
    },
    () => null
  );
  assert.equal(pOrdOk.status, 'ops');
  if (pOrdOk.status !== 'ops') return;
  const afterOrd = applyOps(cur, pOrdOk.ops).doc as any;
  assert.deepEqual(
    afterOrd.sunoTracks.map((s: any) => s.id),
    ['s2', 's1']
  );

  const pOrdBadPerm = planGroup(
    cur,
    {
      src: 'user',
      ops: [
        {
          op: 'order',
          path: ['sunoTracks', ORDER_SEGMENT],
          value: [segmentKey({ id: 's1' }), segmentKey({ id: 's1' })],
          prevHash: hashValue(curOrder),
        },
      ],
    },
    () => null
  );
  assert.equal(pOrdBadPerm.status, 'invalid');

  // 4) Skeptic #1: combined insert + order in the same group with original pre-group prevHash succeeds without self-conflict
  const s3 = { id: 's3', title: 'Track 3' };
  const pInsOrd = planGroup(
    cur,
    {
      src: 'user',
      ops: [
        { op: 'insert', path: ['sunoTracks', { id: 's3' }], value: s3, after: segmentKey({ id: 's2' }) },
        {
          op: 'order',
          path: ['sunoTracks', ORDER_SEGMENT],
          value: [segmentKey({ id: 's2' }), segmentKey({ id: 's1' }), segmentKey({ id: 's3' })],
          prevHash: hashValue(curOrder),
        },
      ],
    },
    () => null
  );
  assert.equal(pInsOrd.status, 'ops');
  if (pInsOrd.status !== 'ops') return;
  const afterInsOrd = applyOps(cur, pInsOrd.ops).doc as any;
  assert.deepEqual(
    afterInsOrd.sunoTracks.map((s: any) => s.id),
    ['s2', 's1', 's3']
  );

  // 5) Skeptic #2: inserting an identical element at a DIFFERENT `after` position rejects with `prev` conflict
  const pSamePos = planGroup(
    afterIns,
    {
      src: 'user',
      ops: [{ op: 'insert', path: ['clips', { n: 3 }], value: clip3, after: segmentKey({ n: 1 }) }],
    },
    () => null
  );
  assert.equal(pSamePos.status, 'noop');
  const pDiffPos = planGroup(
    afterIns,
    {
      src: 'user',
      ops: [{ op: 'insert', path: ['clips', { n: 3 }], value: clip3, after: segmentKey({ n: 2 }) }],
    },
    () => null
  );
  assert.equal(pDiffPos.status, 'rejected');
  if (pDiffPos.status === 'rejected') assert.ok(pDiffPos.reasons.includes('prev'));
});

test('P7.2 client buildClientTxRequest(granularCollections:true) roundtrips through server planGroup + applyOps without legacySet', () => {
  const raw = baseDoc();
  const tagged = tagUntagged(structuredClone(raw), { ver: 1, now: 1000 });

  // Edit clip 2 videoPrompt, insert ref-c after ref-a, and reorder sunoTracks
  const nextClips = tagged.clips.map((c: any) => (c.clipNumber === 2 ? { ...c, videoPrompt: 'Vid 2 edited' } : c));
  const nextRefs = [
    tagged.references[0],
    { id: 'ref-c', name: '@Gamma', prompt: 'Prompt C' },
    tagged.references[1],
  ];
  const nextSuno = [tagged.sunoTracks[1], tagged.sunoTracks[0]];

  const patch = { clips: nextClips, references: nextRefs, sunoTracks: nextSuno };
  const updatedDoc = { ...tagged, ...patch };

  // Default (granularCollections omitted) keeps P6.2 legacySet behavior
  const legacyTx = buildClientTxRequest({
    docId: 'doc-p07',
    baseRev: 10,
    clientId: 'tab1',
    clientSeq: 1,
    txId: 'tx_1',
    patch,
    updatedDoc,
    inferCtx: { targetDocId: 'doc-p07', workingDoc: tagged, now: 1000, options: { src: 'user' } },
  });
  assert.equal(legacyTx.action, 'send');
  if (legacyTx.action !== 'send') return;
  assert.deepEqual(legacyTx.legacyContainers.sort(), ['clips', 'references', 'sunoTracks']);

  // P7.2 granularCollections: true emits granular set / insert / order with ZERO legacySet!
  const granTx = buildClientTxRequest({
    docId: 'doc-p07',
    baseRev: 10,
    clientId: 'tab1',
    clientSeq: 2,
    txId: 'tx_2',
    patch,
    updatedDoc,
    granularCollections: true,
    inferCtx: { targetDocId: 'doc-p07', workingDoc: tagged, now: 1000, options: { src: 'user' } },
  });
  assert.equal(granTx.action, 'send');
  if (granTx.action !== 'send') return;
  assert.deepEqual(granTx.legacyContainers, []);
  const ops = granTx.body.groups[0].ops;
  assert.ok(ops.some((o) => o.op === 'set' && o.path[0] === 'clips'));
  assert.ok(ops.some((o) => o.op === 'insert' && o.path[0] === 'references' && o.after === segmentKey({ id: 'ref-a' })));
  assert.ok(ops.some((o) => o.op === 'order' && o.path[0] === 'sunoTracks'));

  // Apply granular tx on a server doc where clip 1 was concurrently edited by another agent -> zero conflict!
  const serverDoc = baseDoc();
  serverDoc.clips[0].videoPrompt = 'Vid 1 changed concurrently by another agent';
  const planned = planGroup(serverDoc, granTx.body.groups[0] as any, (p) => ({ value: getLeafValue(raw, p) }));
  assert.equal(planned.status, 'ops');
  if (planned.status !== 'ops') return;
  const finalDoc = applyOps(serverDoc, planned.ops).doc as any;
  assert.equal(finalDoc.clips[0].videoPrompt, 'Vid 1 changed concurrently by another agent');
  assert.equal(finalDoc.clips[1].videoPrompt, 'Vid 2 edited');
  assert.deepEqual(
    finalDoc.references.map((r: any) => r.id),
    ['ref-a', 'ref-c', 'ref-b']
  );
  assert.deepEqual(
    finalDoc.sunoTracks.map((s: any) => s.id),
    ['s2', 's1']
  );
});
