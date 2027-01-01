import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClientTxRequest,
  ClientTxSequencer,
  classifyTxResponse,
  postTxWithRetry,
} from '../src/sync/clientTx';
import { tagUntagged } from '../src/sync/provenance';
import { planGroup } from '../server/docStore/tx';
import { hashValue } from '../src/sync/core/canonical';
import { getLeafValue } from '../src/sync/core/leaves';

test('buildClientTxRequest emits minimal set/del ops with prevHash/prevAbsent and integrates directly with server planGroup', () => {
  const baseDoc: Record<string, unknown> = {
    id: 'doc-p62-1',
    rev: 12,
    topic: 'Old Topic',
    promptConfig: {
      TEMA_VIDEO: 'Old Topic',
      LUGAR_HISTORICO: 'London',
      OBSOLETE_KEY: 'remove-me',
    },
    clips: [{ clipNumber: 1, videoPrompt: 'unchanged' }],
  };
  tagUntagged(baseDoc, { ver: 1, now: Date.now() });

  const patch = {
    promptConfig: {
      ...(baseDoc.promptConfig as Record<string, unknown>),
      LUGAR_HISTORICO: 'Paris',
      OBSOLETE_KEY: undefined,
    },
  };
  const updatedDoc = { ...baseDoc, promptConfig: { TEMA_VIDEO: 'Old Topic', LUGAR_HISTORICO: 'Paris' } };

  const built = buildClientTxRequest({
    docId: 'doc-p62-1',
    baseRev: 12,
    clientId: 'tab_p62_test',
    clientSeq: 1,
    txId: 'tx_tab_p62_test_1_abc',
    patch,
    updatedDoc,
    inferCtx: {
      options: { src: 'user' },
      closureDoc: baseDoc,
      workingDoc: baseDoc,
      targetDocId: 'doc-p62-1',
      now: Date.now(),
    },
  });

  assert.equal(built.action, 'send');
  assert.equal(built.legacyContainers.length, 0);
  assert.equal(built.body.groups.length, 1);
  const ops = built.body.groups[0].ops;
  assert.ok(ops.some((o) => o.op === 'set' && o.path.join('.') === 'promptConfig.LUGAR_HISTORICO' && o.value === 'Paris'));
  assert.ok(ops.some((o) => o.op === 'del' && o.path.join('.') === 'promptConfig.OBSOLETE_KEY'));
  // Untouched fields (clips, TEMA_VIDEO) MUST NOT be sent
  assert.equal(ops.some((o) => o.path[0] === 'clips'), false);
  assert.equal(ops.some((o) => o.path.join('.') === 'promptConfig.TEMA_VIDEO'), false);

  // End-to-end compatibility with server planGroup (passing valueAtBase just like server/docRoutes.ts):
  const valueAtBase = (p: any) => ({ value: getLeafValue(baseDoc, p) });
  const planOk = planGroup(baseDoc, built.body.groups[0], valueAtBase, { docId: 'doc-p62-1', now: Date.now() });
  assert.equal(planOk.status, 'ops', `server planGroup MUST accept clientTx ops cleanly: ${JSON.stringify(planOk)}`);

  // If server concurrently changed LUGAR_HISTORICO to 'Rome', planGroup MUST detect conflict via prevHash/baseRev!
  const concurrentServerDoc = {
    ...baseDoc,
    promptConfig: { ...(baseDoc.promptConfig as Record<string, unknown>), LUGAR_HISTORICO: 'Rome' },
  };
  const planConflict = planGroup(concurrentServerDoc, built.body.groups[0], valueAtBase, {
    docId: 'doc-p62-1',
    now: Date.now(),
  });
  assert.equal(planConflict.status, 'rejected');
  if (planConflict.status === 'rejected') {
    assert.ok(planConflict.reasons.includes('prev'));
    assert.equal(planConflict.conflicts[0].currentHash, hashValue('Rome'));
  }
});

test('buildClientTxRequest coalesces legacy containers into one legacySet op with srcRev and stamp', () => {
  const baseDoc: Record<string, unknown> = {
    id: 'doc-p62-2',
    rev: 7,
    clips: [
      { clipNumber: 1, videoPrompt: 'A' },
      { clipNumber: 2, videoPrompt: 'B' },
    ],
  };
  tagUntagged(baseDoc, { ver: 1, now: Date.now() });
  const nextClips = [
    { clipNumber: 1, videoPrompt: 'A2' },
    { clipNumber: 2, videoPrompt: 'B2' },
  ];
  const updatedDoc = { ...baseDoc, clips: nextClips };
  const built = buildClientTxRequest({
    docId: 'doc-p62-2',
    baseRev: 7,
    clientId: 'tab_p62_test',
    clientSeq: 2,
    txId: 'tx_tab_p62_test_2_xyz',
    patch: { clips: nextClips },
    updatedDoc,
    stamp: { lin: 'tab_p62_test', seq: 2 },
    inferCtx: {
      options: { src: 'user' },
      closureDoc: baseDoc,
      workingDoc: baseDoc,
      targetDocId: 'doc-p62-2',
      now: Date.now(),
    },
  });

  assert.equal(built.action, 'send');
  assert.deepEqual(built.legacyContainers, ['clips']);
  assert.equal(built.body.groups.length, 1);
  assert.equal(built.body.groups[0].ops.length, 1);
  assert.equal(built.body.groups[0].ops[0].op, 'legacySet');
  assert.deepEqual(built.body.groups[0].ops[0].path, ['clips']);
  assert.equal(built.body.groups[0].ops[0].srcRev, 7);
});

test('postTxWithRetry retries 502/503 with identical txId/clientSeq and classifyTxResponse handles ok/gap/fallback', async () => {
  const seq = new ClientTxSequencer('tab-abc');
  const first = seq.next();
  assert.equal(first.clientSeq, 1);
  seq.syncExpected(5);
  assert.equal(seq.next().clientSeq, 5);

  const seenBodies: string[] = [];
  let calls = 0;
  const res = await postTxWithRetry(
    '/api/docs/doc-1/tx',
    { txId: 'tx_same_id', clientId: 'tab-abc', clientSeq: 5, baseRev: 3, groups: [] },
    () => true,
    {
      delays: [1, 1],
      sleep: async () => {},
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        calls += 1;
        seenBodies.push(String(init?.body || ''));
        if (calls < 3) return new Response('restarting', { status: 503 });
        return new Response(JSON.stringify({ ok: true, rev: 4, applied: true, replayed: false, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    }
  );
  assert.equal(calls, 3);
  assert.equal(seenBodies[0], seenBodies[1]);
  assert.equal(seenBodies[1], seenBodies[2]);
  assert.equal(res?.status, 200);

  assert.deepEqual(classifyTxResponse(404, null), { kind: 'fallback_put', reason: 'status_404' });
  assert.deepEqual(classifyTxResponse(409, { code: 'gap', gap: { expected: 9 } }), { kind: 'gap', expected: 9 });
  const okClass = classifyTxResponse(200, { ok: true, rev: 10, applied: true, results: [{ g: 'g1', status: 'applied' }] });
  assert.equal(okClass.kind, 'ok');
  if (okClass.kind === 'ok') {
    assert.equal(okClass.rev, 10);
    assert.equal(okClass.rejectedGroups.length, 0);
  }
});

test('Skeptic R1: deferred allocateMeta does NOT consume clientSeq on noop, and sentTopKeys lists ONLY keys in tx', () => {
  const baseDoc: Record<string, unknown> = { id: 'doc-p62-3', rev: 3, topic: 'Same', description: 'Desc' };
  tagUntagged(baseDoc, { ver: 1, now: Date.now() });
  const seq = new ClientTxSequencer('tab-s1');
  let allocated = 0;

  // 1) Pure noop patch -> allocateMeta MUST NOT be called!
  const noopRes = buildClientTxRequest({
    docId: 'doc-p62-3',
    baseRev: 3,
    allocateMeta: () => {
      allocated += 1;
      return seq.next();
    },
    patch: { topic: 'Same' },
    updatedDoc: baseDoc,
    inferCtx: {
      options: { src: 'user' },
      closureDoc: baseDoc,
      workingDoc: baseDoc,
      targetDocId: 'doc-p62-3',
      now: Date.now(),
    },
  });
  assert.equal(noopRes.action, 'noop');
  assert.equal(allocated, 0, 'noop MUST NOT consume clientSeq');

  // 2) Real change on description only -> consumes clientSeq=1 and sentTopKeys contains ONLY ["description"]
  const sendRes = buildClientTxRequest({
    docId: 'doc-p62-3',
    baseRev: 3,
    allocateMeta: () => {
      allocated += 1;
      return seq.next();
    },
    patch: { description: 'New Desc' },
    updatedDoc: { ...baseDoc, description: 'New Desc' },
    inferCtx: {
      options: { src: 'user' },
      closureDoc: baseDoc,
      workingDoc: baseDoc,
      targetDocId: 'doc-p62-3',
      now: Date.now(),
    },
  });
  assert.equal(sendRes.action, 'send');
  assert.equal(allocated, 1);
  if (sendRes.action === 'send') {
    assert.equal(sendRes.body.clientSeq, 1);
    assert.deepEqual(sendRes.sentTopKeys, ['description']);
  }
});
