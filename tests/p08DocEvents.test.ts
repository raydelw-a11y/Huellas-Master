import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DocEventBus,
  formatSseFrame,
  parseEventCursor,
  parseSinceSeq,
  type DocChangeEvent,
} from '../server/docStore/events';
import { DocStore } from '../server/docStore/store';
import { pathKey } from '../src/sync/core/paths';
import {
  buildDocEventsUrl,
  DocLiveSyncClient,
  type ClientDocChangeEvent,
  type EventSourceLike,
} from '../src/sync/liveEvents';

function makeMockReqRes(opts: { headers?: Record<string, string>; query?: Record<string, string> } = {}) {
  const req = new EventEmitter() as any;
  req.headers = opts.headers || {};
  req.query = opts.query || {};

  const res = new EventEmitter() as any;
  res.statusCode = 200;
  res.headers = {} as Record<string, string>;
  res.chunks = [] as string[];
  res.jsonBody = undefined as unknown;
  res.writableEnded = false;
  res.destroyed = false;
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.setHeader = (k: string, v: string) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.flushHeaders = () => {};
  res.write = (chunk: string) => {
    res.chunks.push(String(chunk));
    return true;
  };
  res.json = (body: unknown) => {
    res.jsonBody = body;
    res.writableEnded = true;
    return res;
  };
  res.end = () => {
    res.writableEnded = true;
  };
  return { req, res };
}

class FakeEventSource implements EventSourceLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  private handlers = new Map<string, Array<(ev: { data?: string; lastEventId?: string }) => void>>();

  constructor(public readonly url: string) {}

  addEventListener(type: string, listener: (ev: { data?: string; lastEventId?: string }) => void): void {
    const list = this.handlers.get(type) || [];
    list.push(listener);
    this.handlers.set(type, list);
  }

  emit(type: string, data: unknown, lastEventId?: string): void {
    const list = this.handlers.get(type) || [];
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    for (const fn of list) fn({ data: payload, lastEventId });
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

describe('P8-1: DocEventBus (server SSE change feed)', () => {
  it('parses sinceSeq and epoch:seq cursors safely', () => {
    assert.equal(parseSinceSeq('42'), 42);
    assert.equal(parseSinceSeq(' 0 '), 0);
    assert.equal(parseSinceSeq(['17']), 17);
    assert.equal(parseSinceSeq('-1'), null);
    assert.equal(parseSinceSeq('abc'), null);
    assert.equal(parseSinceSeq(undefined), null);
    assert.deepEqual(parseEventCursor('boot-1:55'), { epoch: 'boot-1', seq: 55 });
    assert.deepEqual(parseEventCursor('55'), { epoch: null, seq: 55 });
    assert.equal(parseEventCursor('boot-1:bad'), null);
  });

  it('formats SSE frames with id, event, and JSON data', () => {
    const frame = formatSseFrame('doc-change', { seq: 5, docId: 'd1' }, 'boot-1:5');
    assert.equal(frame, 'id: boot-1:5\nevent: doc-change\ndata: {"seq":5,"docId":"d1"}\n\n');
  });

  it('broadcasts published commits to matching SSE clients and respects docId filter', () => {
    const bus = new DocEventBus({ heartbeatMs: 0, maxHistory: 16, maxClients: 4, epoch: 'e1' });
    const allClient = makeMockReqRes();
    const filteredClient = makeMockReqRes();

    assert.equal(bus.attachSse(allClient.req, allClient.res, { currentStoreSeq: 10 }), true);
    assert.equal(bus.attachSse(filteredClient.req, filteredClient.res, { currentStoreSeq: 10, docIdFilter: 'doc-A' }), true);
    assert.equal(bus.clientCount, 2);
    assert.equal(allClient.res.headers['content-type'], 'text/event-stream; charset=utf-8');
    assert.ok(allClient.res.chunks[0].includes('event: hello'));
    assert.ok(allClient.res.chunks[0].includes('"epoch":"e1"'));

    bus.publish({ seq: 11, docId: 'doc-B', rev: 11, at: 1000, kind: 'upsert', changedPaths: ['title'] });
    bus.publish({ seq: 12, docId: 'doc-A', rev: 12, at: 1001, kind: 'upsert', changedPaths: ['topic'] });

    assert.equal(allClient.res.chunks.length, 3);
    assert.equal(filteredClient.res.chunks.length, 2);
    assert.ok(filteredClient.res.chunks[1].includes('"docId":"doc-A"'));

    allClient.req.emit('close');
    assert.equal(bus.clientCount, 1);
    bus.closeAll();
    assert.equal(bus.clientCount, 0);
  });

  it('enforces exact ring boundaries (101..612), ahead seq (613), and epoch changes (Skeptic 0101-132320)', () => {
    const bus = new DocEventBus({ heartbeatMs: 0, maxHistory: 512, epoch: 'boot-A' });
    for (let s = 1; s <= 612; s++) {
      bus.publish({ seq: s, docId: `doc-${s % 3}`, rev: s, at: 1000 + s, kind: 'upsert', changedPaths: ['title'] });
    }
    // Ring holds exact seq 101..612 (512 events)
    assert.equal(bus.status(612).oldestSeq, 101);
    assert.equal(bus.status(612).historySize, 512);

    // sinceSeq=100 (same epoch) -> replays all 512 events
    const ok100 = bus.replaySince(100, 612, { sinceEpoch: 'boot-A' });
    assert.equal(ok100.resyncRequired, false);
    assert.equal(ok100.events.length, 512);
    assert.equal(ok100.events[0].seq, 101);
    assert.equal(ok100.events[511].seq, 612);

    // sinceSeq=99 -> gap resync
    const gap99 = bus.replaySince(99, 612, { sinceEpoch: 'boot-A' });
    assert.equal(gap99.resyncRequired, true);
    assert.equal(gap99.reason, 'gap');

    // sinceSeq=613 -> ahead resync (future cursor or counter reset)
    const ahead613 = bus.replaySince(613, 612, { sinceEpoch: 'boot-A' });
    assert.equal(ahead613.resyncRequired, true);
    assert.equal(ahead613.reason, 'ahead');

    // Restarted server (new epoch 'boot-B') with client presenting old 'boot-A:100' when new server is at seq 120 -> resync!
    const busAfterRestart = new DocEventBus({ heartbeatMs: 0, maxHistory: 512, epoch: 'boot-B' });
    for (let s = 1; s <= 120; s++) {
      busAfterRestart.publish({ seq: s, docId: 'doc-1', rev: s, at: 5000 + s, kind: 'upsert', changedPaths: ['title'] });
    }
    const clientFromOldBoot = makeMockReqRes({ headers: { 'last-event-id': 'boot-A:100' } });
    busAfterRestart.attachSse(clientFromOldBoot.req, clientFromOldBoot.res, { currentStoreSeq: 120 });
    const text = clientFromOldBoot.res.chunks.join('');
    assert.ok(text.includes('event: resync'));
    assert.ok(text.includes('"reason":"epoch-changed"'));
    busAfterRestart.closeAll();
  });

  it('enforces maxClients=32 cap (33rd gets 429) and frees slots & heartbeat timer on disconnect', () => {
    const bus = new DocEventBus({ heartbeatMs: 5000, maxClients: 32, epoch: 'cap-test' });
    const sockets = Array.from({ length: 32 }, () => makeMockReqRes());
    for (const sock of sockets) {
      assert.equal(bus.attachSse(sock.req, sock.res, { currentStoreSeq: 1 }), true);
    }
    assert.equal(bus.clientCount, 32);
    assert.equal(bus.status(1).heartbeatActive, true);

    const extra33 = makeMockReqRes();
    assert.equal(bus.attachSse(extra33.req, extra33.res, { currentStoreSeq: 1 }), false);
    assert.equal(extra33.res.statusCode, 429);
    assert.equal((extra33.res.jsonBody as any).error, 'too-many-event-clients');
    assert.equal(bus.status(1).rejectedMaxClientsTotal, 1);

    // Disconnect one -> 33rd can now connect; disconnect all -> heartbeat stops cleanly
    sockets[0].req.emit('close');
    assert.equal(bus.clientCount, 31);
    const retry = makeMockReqRes();
    assert.equal(bus.attachSse(retry.req, retry.res, { currentStoreSeq: 1 }), true);
    assert.equal(bus.clientCount, 32);

    for (let i = 1; i < sockets.length; i++) sockets[i].req.emit('close');
    retry.req.emit('close');
    assert.equal(bus.clientCount, 0);
    assert.equal(bus.status(1).heartbeatActive, false);
  });

  it('emits real DocStore commits (create, tx update, delete) and isolates listener errors', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p08-events-'));
    try {
      const bus = new DocEventBus({ heartbeatMs: 0 });
      const received: DocChangeEvent[] = [];
      bus.subscribe((ev) => received.push(ev));
      bus.subscribe(() => {
        throw new Error('observer boom');
      });

      const store = new DocStore({
        storeDir: path.join(tmp, 'doc-store'),
        projectionPath: path.join(tmp, 'live.json'),
        foreignDir: path.join(tmp, 'foreign'),
        timers: false,
        onCommit: (ev) => bus.publish(ev),
      });
      store.boot({ readTrackedText: () => JSON.stringify([{ id: 'doc-seed', title: 'Seed' }]) });

      const cRes = store.createDoc({ id: 'doc-p08', title: 'Initial' } as any, {
        txId: 'tx-c1',
        origin: { kind: 'agent', actor: 'test' },
      });
      assert.equal(cRes.status, 'applied');

      const uRes = store.commitDocOps(
        'doc-p08',
        [{ p: ['title'], k: 'set', nv: 'Updated Title' }],
        { origin: { kind: 'tab', actor: 'tab-1' } },
        { mode: 'force' }
      );
      assert.equal(uRes.status, 'applied');

      const dRes = store.deleteDoc('doc-p08', { origin: { kind: 'agent', actor: 'test' } });
      assert.equal(dRes.status, 'deleted');

      assert.equal(received.length, 3);
      assert.equal(received[0].docId, 'doc-p08');
      assert.equal(received[0].kind, 'upsert');
      assert.equal(received[1].kind, 'upsert');
      assert.ok(received[1].changedPaths.includes(pathKey(['title'])));
      assert.equal(received[2].kind, 'delete');
      assert.ok(received[2].seq > received[1].seq && received[1].seq > received[0].seq);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('P8-2 & P8-3: DocLiveSyncClient (client live subscriber + direct Mac URL)', () => {
  it('builds direct Mac / tunnel SSE URLs cleanly with epoch', () => {
    assert.equal(buildDocEventsUrl({}), '/api/docs/events');
    assert.equal(
      buildDocEventsUrl({
        apiBaseUrl: 'https://mac-bridge.example/',
        sinceSeq: 42,
        sinceEpoch: 'boot-1',
        docIdFilter: 'doc-1',
      }),
      'https://mac-bridge.example/api/docs/events?sinceSeq=42&sinceEpoch=boot-1&docId=doc-1'
    );
  });

  it('stays dormant when enabled=false', () => {
    let created = 0;
    const client = new DocLiveSyncClient({
      enabled: false,
      onDocChanged: () => {},
      onResyncRequired: () => {},
      eventSourceFactory: (url) => {
        created++;
        return new FakeEventSource(url);
      },
    });
    assert.equal(client.start(), false);
    assert.equal(created, 0);
    assert.equal(client.connectionState, 'idle');
  });

  it('skips self-echo revisions, coalesces bursts, handles delete+recreate, and bumps generation on resync', async () => {
    let fakeEs: FakeEventSource | null = null;
    const applied: ClientDocChangeEvent[] = [];
    const resyncs: Array<{ reason: string; latestSeq?: number; syncGeneration: number }> = [];

    const client = new DocLiveSyncClient({
      apiBaseUrl: 'https://mac-tunnel.example',
      enabled: true,
      coalesceMs: 15,
      onDocChanged: (ev) => {
        applied.push(ev);
      },
      onResyncRequired: (info) => {
        resyncs.push(info);
      },
      eventSourceFactory: (url) => {
        fakeEs = new FakeEventSource(url);
        return fakeEs;
      },
    });

    client.seedBaseline(10, [{ id: 'doc-1', rev: 10 }], { epoch: 'boot-1' });
    assert.equal(client.start(), true);
    assert.ok(fakeEs);
    assert.equal(fakeEs!.url, 'https://mac-tunnel.example/api/docs/events?sinceSeq=10&sinceEpoch=boot-1');

    fakeEs!.open();
    assert.equal(client.connectionState, 'open');
    const genBefore = client.syncGeneration;

    // Self-echo rev 11 skipped
    client.noteLocalRev('doc-1', 11);
    fakeEs!.emit('doc-change', { seq: 11, docId: 'doc-1', rev: 11, at: 100, kind: 'upsert', changedPaths: ['title'], epoch: 'boot-1' });

    // Coalesce rapid remote commits 12 + 13
    fakeEs!.emit('doc-change', { seq: 12, docId: 'doc-1', rev: 12, at: 101, kind: 'upsert', changedPaths: ['title'], epoch: 'boot-1' });
    fakeEs!.emit('doc-change', { seq: 13, docId: 'doc-1', rev: 13, at: 102, kind: 'upsert', changedPaths: ['topic'], epoch: 'boot-1' });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(applied.length, 1);
    assert.equal(applied[0].rev, 13);
    assert.deepEqual(applied[0].changedPaths, ['title', 'topic']);
    assert.equal(client.getKnownRev('doc-1'), 13);

    // Delete + immediate recreate with LOWER rev (e.g. rev 5): recreate MUST NOT be skipped!
    fakeEs!.emit('doc-change', { seq: 14, docId: 'doc-1', rev: 14, at: 103, kind: 'delete', changedPaths: ['id'], epoch: 'boot-1' });
    fakeEs!.emit('doc-change', { seq: 15, docId: 'doc-1', rev: 5, at: 104, kind: 'upsert', changedPaths: ['id'], epoch: 'boot-1' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(applied.length, 3);
    assert.equal(applied[1].kind, 'delete');
    assert.equal(applied[2].kind, 'upsert');
    assert.equal(applied[2].rev, 5);
    assert.equal(client.getKnownRev('doc-1'), 5);

    // Server restart (hello with new epoch 'boot-2') triggers resync and invalidates genBefore
    fakeEs!.emit('hello', { epoch: 'boot-2', seq: 20, at: 200 });
    assert.equal(resyncs.length, 1);
    assert.equal(resyncs[0].reason, 'epoch-changed');
    assert.equal(client.isCurrentGeneration(genBefore), false);
    assert.equal(client.isCurrentGeneration(resyncs[0].syncGeneration), true);
    assert.equal(client.getKnownRev('doc-1'), 0);

    client.stop();
    assert.equal(fakeEs!.closed, true);
    assert.equal(client.connectionState, 'closed');
  });
});
