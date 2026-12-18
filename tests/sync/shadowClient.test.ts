import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { tagUntagged } from '../../src/sync/provenance.ts';
import {
  createShadowClient,
  noteRawServerDoc,
  rawServerDoc,
  noteDocReplaced,
  docReplacedAt,
  runTagProbe,
  type ShadowCall,
  type ShadowPost,
} from '../../src/sync/shadow.ts';

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeScheduler(startMs = 10_000) {
  let current = startMs;
  let nextId = 1;
  const timers: ScheduledTimer[] = [];

  const now = (): number => current;

  const setTimeoutFake = (fn: () => void, ms = 0): unknown => {
    const id = nextId++;
    timers.push({ id, at: current + Math.max(0, ms), fn, cleared: false });
    return id;
  };

  const clearTimeoutFake = (handle: unknown): void => {
    const id = handle as number;
    const found = timers.find((t) => t.id === id);
    if (found) found.cleared = true;
  };

  async function advance(ms: number): Promise<void> {
    const target = current + ms;
    while (true) {
      const due = timers
        .filter((t) => !t.cleared && t.at <= target)
        .sort((a, b) => a.at - b.at);
      if (due.length === 0) break;
      const next = due[0];
      next.cleared = true;
      current = next.at;
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    current = target;
    await Promise.resolve();
    await Promise.resolve();
  }

  return { now, setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, advance };
}

interface CapturedRequest {
  url: string;
  body: ShadowPost;
}

interface MockResponseShape {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function createMockFetch(
  handler?: (req: CapturedRequest, index: number) => Promise<MockResponseShape> | MockResponseShape,
) {
  const calls: CapturedRequest[] = [];

  const fetchMock = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    const rawBody = typeof init?.body === 'string' ? init.body : '{}';
    const body = JSON.parse(rawBody) as ShadowPost;
    const req: CapturedRequest = { url, body };
    const idx = calls.length;
    calls.push(req);

    if (handler) {
      return (await handler(req, idx)) as unknown as Response;
    }
    const reportsCount = Array.isArray(body.reports) ? body.reports.length : 0;
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, clientOps: 'shadow', accepted: reportsCount }),
    } as unknown as Response;
  };

  return { fetch: fetchMock as typeof globalThis.fetch, calls };
}

function makeCall(ver: number, value: string, docId = 'doc-1'): ShadowCall {
  const doc = {
    id: docId,
    rev: ver,
    promptConfig: { TEMA_VIDEO: 'initial' },
    clips: [],
  };
  tagUntagged(doc, { ver, now: 1_000, raw: { rev: ver, doc } });

  return {
    targetDocId: docId,
    workingDoc: doc,
    closureDoc: doc,
    patch: { promptConfig: { ...doc.promptConfig, TEMA_VIDEO: value } },
  };
}

describe('createShadowClient', () => {
  it('1. queues synchronously without calling inferOps or fetch; enforces 200-item queue cap', async () => {
    const sched = createFakeScheduler(10_000);
    const mock = createMockFetch();
    const client = createShadowClient({
      fetch: mock.fetch,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
      now: sched.now,
      canPost: () => true,
      build: 'test-build',
      tab: 'tab-1',
      lin: 'lin-1',
      userAgent: 'test-ua',
    });

    // Getter verifies inferOps does not read the patch synchronously during observe().
    let patchAccessed = 0;
    const lazyDoc = { id: 'doc-lazy', rev: 1, promptConfig: { TEMA_VIDEO: 'a' }, clips: [] };
    tagUntagged(lazyDoc, { ver: 1, now: 1_000, raw: { rev: 1, doc: lazyDoc } });
    const lazyPatch: Record<string, unknown> = {};
    Object.defineProperty(lazyPatch, 'promptConfig', {
      enumerable: true,
      get() {
        patchAccessed += 1;
        return { ...lazyDoc.promptConfig, TEMA_VIDEO: 'b' };
      },
    });

    client.observe({
      targetDocId: 'doc-lazy',
      workingDoc: lazyDoc,
      closureDoc: lazyDoc,
      patch: lazyPatch,
    });

    assert.equal(patchAccessed, 0, 'observe must not run inferOps synchronously');
    assert.equal(mock.calls.length, 0, 'observe must not call fetch synchronously');

    // Fill well past the 200-item queue cap synchronously before any flush.
    for (let i = 0; i < 219; i++) {
      client.observe(makeCall(1, `val-${i}`));
    }
    assert.equal(mock.calls.length, 0, 'still no synchronous fetch calls');

    await client.flush();
    assert.ok(patchAccessed > 0, 'flush drains queue and runs inferOps');

    const totalReports = mock.calls.reduce(
      (sum, c) => sum + (Array.isArray(c.body.reports) ? c.body.reports.length : 0),
      0,
    );
    const totalDropped = mock.calls.reduce((sum, c) => sum + (c.body.dropped ?? 0), 0);

    assert.equal(totalReports, 200);
    assert.equal(totalDropped, 20);
  });

  it('2. batches automatically on 5s timer OR at 50 reports (max 50 per post)', async () => {
    const sched = createFakeScheduler(10_000);
    const mock = createMockFetch();
    const client = createShadowClient({
      fetch: mock.fetch,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
      now: sched.now,
      canPost: () => true,
      build: 'test-build',
      tab: 'tab-2',
      lin: 'lin-2',
      userAgent: 'test-ua',
    });

    // Timer flush: 3 items flush after 5000 ms.
    client.observe(makeCall(1, 't1'));
    client.observe(makeCall(1, 't2'));
    client.observe(makeCall(1, 't3'));
    await sched.advance(4_999);
    assert.equal(mock.calls.length, 0);
    await sched.advance(1);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].body.reports.length, 3);

    // Count threshold: 120 items split into batches of <= 50 (50 + 50 + 20).
    for (let i = 0; i < 120; i++) {
      client.observe(makeCall(2, `b-${i}`));
    }
    await client.flush();

    const batchSizes = mock.calls.slice(1).map((c) => c.body.reports.length);
    assert.ok(batchSizes.every((n) => n <= 50), `all batches must be <= 50, got ${batchSizes}`);
    assert.equal(
      batchSizes.reduce((a, b) => a + b, 0),
      120,
    );
    assert.ok(batchSizes.length >= 3);
  });

  it('3. enforces 300 reports/minute cap and counts the remaining 50 as dropped', async () => {
    const sched = createFakeScheduler(10_000);
    const mock = createMockFetch();
    const client = createShadowClient({
      fetch: mock.fetch,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
      now: sched.now,
      canPost: () => true,
      build: 'test-build',
      tab: 'tab-3',
      lin: 'lin-3',
      userAgent: 'test-ua',
    });

    // Observe 350 updates in 7 chunks of 50 within <1 minute (avoids 200 queue cap).
    for (let batch = 0; batch < 7; batch++) {
      for (let i = 0; i < 50; i++) {
        client.observe(makeCall(1, `m0-${batch}-${i}`));
      }
      await client.flush();
      await sched.advance(1_000);
    }

    const postedInMinute0 = mock.calls.reduce((sum, c) => sum + c.body.reports.length, 0);
    assert.equal(postedInMinute0, 300);

    // Advance past the 1-minute window and send 1 more report to observe carried dropped count.
    await sched.advance(61_000);
    client.observe(makeCall(1, 'm1-after'));
    await client.flush();

    const totalDropped = mock.calls.reduce((sum, c) => sum + (c.body.dropped ?? 0), 0);
    assert.equal(totalDropped, 50);
  });

  it('4. stops permanently when server replies clientOps: "off"', async () => {
    const sched = createFakeScheduler(10_000);
    const mock = createMockFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, clientOps: 'off', accepted: 1 }),
    }));
    const client = createShadowClient({
      fetch: mock.fetch,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
      now: sched.now,
      canPost: () => true,
      build: 'test-build',
      tab: 'tab-4',
      lin: 'lin-4',
      userAgent: 'test-ua',
    });

    assert.equal(client.isStopped(), false);
    client.observe(makeCall(1, 'first'));
    await client.flush();

    assert.equal(mock.calls.length, 1);
    assert.equal(client.isStopped(), true);

    // Subsequent observations and flushes must not invoke fetch again.
    client.observe(makeCall(1, 'second'));
    await sched.advance(10_000);
    await client.flush();
    assert.equal(mock.calls.length, 1);
  });

  it('5. posts nothing when canPost returns false', async () => {
    const sched = createFakeScheduler(10_000);
    const mock = createMockFetch();
    const client = createShadowClient({
      fetch: mock.fetch,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
      now: sched.now,
      canPost: () => false,
      build: 'test-build',
      tab: 'tab-5',
      lin: 'lin-5',
      userAgent: 'test-ua',
    });

    client.observe(makeCall(1, 'blocked-1'));
    client.observe(makeCall(1, 'blocked-2'));
    await sched.advance(10_000);
    await client.flush();

    assert.equal(mock.calls.length, 0);
  });

  it('6. swallows network errors, HTTP 500 responses, and corrupt patches without throwing or retrying', async () => {
    const sched = createFakeScheduler(10_000);
    let mode: 'reject' | '500' | 'ok' = 'reject';
    const mock = createMockFetch(async () => {
      if (mode === 'reject') {
        throw new Error('network down');
      }
      if (mode === '500') {
        return {
          ok: false,
          status: 500,
          json: async () => ({ ok: false, error: 'boom' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, clientOps: 'shadow', accepted: 1 }),
      };
    });

    const client = createShadowClient({
      fetch: mock.fetch,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
      now: sched.now,
      canPost: () => true,
      build: 'test-build',
      tab: 'tab-6',
      lin: 'lin-6',
      userAgent: 'test-ua',
    });

    // Network rejection is swallowed and not retried.
    client.observe(makeCall(1, 'net-fail'));
    await assert.doesNotReject(() => client.flush());
    assert.equal(mock.calls.length, 1);
    await sched.advance(10_000);
    await client.flush();
    assert.equal(mock.calls.length, 1, 'failed batch must not be retried');

    // HTTP 500 is swallowed and not retried.
    mode = '500';
    client.observe(makeCall(1, 'http-500'));
    await assert.doesNotReject(() => client.flush());
    assert.equal(mock.calls.length, 2);
    await sched.advance(10_000);
    await client.flush();
    assert.equal(mock.calls.length, 2, 'HTTP 500 batch must not be retried');

    // Corrupt patch (throwing getter) never throws on observe or flush.
    mode = 'ok';
    const corruptPatch: Record<string, unknown> = {};
    Object.defineProperty(corruptPatch, 'promptConfig', {
      enumerable: true,
      get() {
        throw new Error('corrupt patch');
      },
    });
    assert.doesNotThrow(() => {
      client.observe({
        targetDocId: 'doc-1',
        workingDoc: { id: 'doc-1', rev: 1, promptConfig: {}, clips: [] },
        closureDoc: { id: 'doc-1', rev: 1, promptConfig: {}, clips: [] },
        patch: corruptPatch,
      });
    });
    await assert.doesNotReject(() => client.flush());
  });

  it('7. attaches tag probe on the first post only', async () => {
    const directProbe = runTagProbe();
    assert.ok(directProbe && typeof directProbe === 'object');
    for (const val of Object.values(directProbe)) {
      assert.equal(typeof val, 'boolean');
    }

    const sched = createFakeScheduler(10_000);
    const mock = createMockFetch();
    const client = createShadowClient({
      fetch: mock.fetch,
      setTimeout: sched.setTimeout,
      clearTimeout: sched.clearTimeout,
      now: sched.now,
      canPost: () => true,
      build: 'test-build',
      tab: 'tab-7',
      lin: 'lin-7',
      userAgent: 'test-ua',
    });

    client.observe(makeCall(1, 'post-1'));
    await client.flush();
    assert.equal(mock.calls.length, 1);

    const post1 = mock.calls[0].body;
    assert.ok(post1.probe && typeof post1.probe === 'object');
    const probeValues = Object.values(post1.probe);
    assert.ok(probeValues.length > 0);
    for (const val of probeValues) {
      assert.equal(typeof val, 'boolean');
    }

    client.observe(makeCall(1, 'post-2'));
    await client.flush();
    assert.equal(mock.calls.length, 2);

    const post2 = mock.calls[1].body;
    assert.equal(post2.probe, undefined);
  });

  it('8. noteRawServerDoc/rawServerDoc keeps highest rev without cloning, and noteDocReplaced/docReplacedAt tracks timestamps', () => {
    const raw5 = Object.freeze({ id: 'doc-raw-test', rev: 5, promptConfig: { a: 1 } });
    const raw5Dup = { id: 'doc-raw-test', rev: 5, promptConfig: { a: 999 } };
    const raw3 = { id: 'doc-raw-test', rev: 3, promptConfig: { a: 0 } };
    const raw7 = Object.freeze({ id: 'doc-raw-test', rev: 7, promptConfig: { a: 2 } });

    noteRawServerDoc(raw5);
    const first = rawServerDoc('doc-raw-test');
    assert.ok(first);
    assert.equal(first.rev, 5);
    assert.equal(first.doc, raw5, 'must store exact reference without cloning or mutating');

    // Same or lower rev is ignored.
    noteRawServerDoc(raw5Dup);
    assert.equal(rawServerDoc('doc-raw-test')?.doc, raw5);
    noteRawServerDoc(raw3);
    assert.equal(rawServerDoc('doc-raw-test')?.doc, raw5);

    // Higher rev replaces stored entry.
    noteRawServerDoc(raw7);
    const updated = rawServerDoc('doc-raw-test');
    assert.ok(updated);
    assert.equal(updated.rev, 7);
    assert.equal(updated.doc, raw7);

    // noteDocReplaced / docReplacedAt tracks per-object replacement timestamp.
    const docObj = { id: 'doc-replaced-test' };
    assert.equal(docReplacedAt(docObj), undefined);
    noteDocReplaced(docObj, 123_456);
    assert.equal(docReplacedAt(docObj), 123_456);
  });
});
