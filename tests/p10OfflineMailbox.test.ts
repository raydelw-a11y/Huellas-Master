import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { hashValue } from '../src/sync/core/canonical';
import { DocStore } from '../server/docStore/store';
import {
  isValidEnvelopeId,
  MailboxEnvelopeConflictError,
  normalizeMailboxOps,
  OfflineMailboxStore,
} from '../server/docStore/mailbox';
import { OfflineMailboxOutbox, type StorageLike } from '../src/sync/offlineMailbox';

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
}

function makeBootedStore(tmp: string) {
  const store = new DocStore({
    storeDir: path.join(tmp, 'doc-store'),
    projectionPath: path.join(tmp, 'live.json'),
    foreignDir: path.join(tmp, 'foreign'),
    timers: false,
  });
  store.boot({
    readTrackedText: () =>
      JSON.stringify([
        { id: 'doc-36', title: 'Video 36', topic: 'Original Topic', notes: 'Original Notes' },
      ]),
  });
  return store;
}

describe('P10.1 & P10.3: OfflineMailboxStore (Mac ingester + pending conflict resolution)', () => {
  it('validates envelopeId and ops (rejects traversal, duplicate paths, undefined nv)', () => {
    assert.equal(isValidEnvelopeId('mb-iphone-1'), true);
    assert.equal(isValidEnvelopeId('../evil'), false);
    assert.equal(normalizeMailboxOps([]), null);
    assert.equal(
      normalizeMailboxOps([
        { p: ['topic'], k: 'set', pvHash: 'h1', nv: 'A' },
        { p: ['topic'], k: 'set', pvHash: 'h1', nv: 'B' },
      ]),
      null
    );
    assert.equal(normalizeMailboxOps([{ p: ['topic'], k: 'set', pvHash: 'h1' }]), null);
  });

  it('applies non-conflicting offline envelope even when an UNRELATED field changed on Mac', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10-apply-'));
    try {
      const store = makeBootedStore(tmp);
      const mailbox = new OfflineMailboxStore({ mailboxDir: path.join(tmp, 'mailbox') });

      // Mac edits 'title' while iPhone is offline editing 'topic'
      store.commitDocOps('doc-36', [{ p: ['title'], k: 'set', nv: 'Mac Edited Title' }], { origin: { kind: 'tab' } }, { mode: 'force' });

      const res = mailbox.ingest(
        {
          envelopeId: 'mb-iphone-001',
          deviceId: 'iphone-raydel',
          deviceLabel: 'iPhone de Raydel',
          docId: 'doc-36',
          baseRev: 1,
          ops: [{ p: ['topic'], k: 'set', pvHash: hashValue('Original Topic'), nv: 'iPhone Topic' }],
        },
        store
      );

      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.record.status, 'applied');
        assert.ok(typeof res.rev === 'number');
      }
      const doc = store.getDoc('doc-36')!.doc as any;
      assert.equal(doc.title, 'Mac Edited Title');
      assert.equal(doc.topic, 'iPhone Topic');
      assert.equal(mailbox.listPending().length, 0);

      // Idempotent retry succeeds; reuse for different doc/content throws MailboxEnvelopeConflictError
      const retry = mailbox.ingest(
        {
          envelopeId: 'mb-iphone-001',
          deviceId: 'iphone-raydel',
          docId: 'doc-36',
          baseRev: 1,
          ops: [{ p: ['topic'], k: 'set', pvHash: hashValue('Original Topic'), nv: 'iPhone Topic' }],
        },
        store
      );
      assert.equal(retry.ok, true);

      assert.throws(
        () =>
          mailbox.ingest(
            {
              envelopeId: 'mb-iphone-001',
              deviceId: 'iphone-raydel',
              docId: 'doc-36',
              baseRev: 1,
              ops: [{ p: ['topic'], k: 'set', pvHash: hashValue('Original Topic'), nv: 'DIFFERENT' }],
            },
            store
          ),
        MailboxEnvelopeConflictError
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parks conflicting offline edits without overwriting Mac, then resolves with field-hash CAS (P10.3)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10-conflict-'));
    try {
      const store = makeBootedStore(tmp);
      const mailbox = new OfflineMailboxStore({ mailboxDir: path.join(tmp, 'mailbox') });

      // Mac edits 'topic' while iPhone ALSO edited 'topic' offline
      store.commitDocOps('doc-36', [{ p: ['topic'], k: 'set', nv: 'Mac Topic' }], { origin: { kind: 'tab' } }, { mode: 'force' });

      const res = mailbox.ingest(
        {
          envelopeId: 'mb-iphone-002',
          deviceId: 'iphone-raydel',
          docId: 'doc-36',
          baseRev: 1,
          ops: [{ p: ['topic'], k: 'set', pvHash: hashValue('Original Topic'), nv: 'iPhone Topic' }],
        },
        store
      );

      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.record.status, 'conflict');
        assert.equal(res.record.conflictingPaths?.length, 1);
      }
      // Mac value MUST remain untouched!
      assert.equal((store.getDoc('doc-36')!.doc as any).topic, 'Mac Topic');
      assert.equal(mailbox.listPending({ docId: 'doc-36' }).length, 1);

      // If Mac edits 'topic' AGAIN before user confirms -> resolve 'mailbox' MUST return 409 conflict!
      store.commitDocOps('doc-36', [{ p: ['topic'], k: 'set', nv: 'Mac Topic v2' }], { origin: { kind: 'tab' } }, { mode: 'force' });
      const staleResolve = mailbox.resolve('mb-iphone-002', 'mailbox', store);
      assert.equal(staleResolve.ok, false);
      if (!staleResolve.ok) assert.equal(staleResolve.statusCode, 409);

      // Now user confirms seeing the latest conflictCurrentHashes -> applies cleanly!
      const freshResolve = mailbox.resolve('mb-iphone-002', 'mailbox', store);
      assert.equal(freshResolve.ok, true);
      assert.equal((store.getDoc('doc-36')!.doc as any).topic, 'iPhone Topic');
      assert.equal(mailbox.listPending().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('applies 0 of 2 ops when 1 conflicts and re-checks the other field at resolve time (Skeptic 0101-133430)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10-multi-'));
    try {
      const store = makeBootedStore(tmp);
      const mailbox = new OfflineMailboxStore({ mailboxDir: path.join(tmp, 'mailbox') });

      // Mac edits ONLY 'topic'; 'notes' is untouched
      store.commitDocOps('doc-36', [{ p: ['topic'], k: 'set', nv: 'Mac Topic' }], { origin: { kind: 'tab' } }, { mode: 'force' });

      const res = mailbox.ingest(
        {
          envelopeId: 'mb-multi-1',
          deviceId: 'iphone-raydel',
          docId: 'doc-36',
          baseRev: 1,
          ops: [
            { p: ['topic'], k: 'set', pvHash: hashValue('Original Topic'), nv: 'iPhone Topic' },
            { p: ['notes'], k: 'set', pvHash: hashValue('Original Notes'), nv: 'iPhone Notes' },
          ],
        },
        store
      );
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.record.status, 'conflict');

      // NEITHER field may be applied when 1 of 2 conflicts!
      const docAfterIngest = store.getDoc('doc-36')!.doc as any;
      assert.equal(docAfterIngest.topic, 'Mac Topic');
      assert.equal(docAfterIngest.notes, 'Original Notes');

      // Now Mac edits 'notes' (the OTHER field) before resolve -> resolve MUST return 409!
      store.commitDocOps('doc-36', [{ p: ['notes'], k: 'set', nv: 'Mac Notes v2' }], { origin: { kind: 'tab' } }, { mode: 'force' });
      const r1 = mailbox.resolve('mb-multi-1', 'mailbox', store);
      assert.equal(r1.ok, false);
      if (!r1.ok) assert.equal(r1.statusCode, 409);

      // Fresh confirmation applies both atomically
      const r2 = mailbox.resolve('mb-multi-1', 'mailbox', store);
      assert.equal(r2.ok, true);
      const docFinal = store.getDoc('doc-36')!.doc as any;
      assert.equal(docFinal.topic, 'iPhone Topic');
      assert.equal(docFinal.notes, 'iPhone Notes');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('P10.2: OfflineMailboxOutbox (iPhone/client dormant offline queue)', () => {
  it('stays dormant when enabled=false', async () => {
    const outbox = new OfflineMailboxOutbox({
      deviceId: 'iphone-1',
      enabled: false,
      storage: makeMemoryStorage(),
    });
    assert.equal(
      outbox.enqueueOp({ docId: 'doc-36', baseRev: 1, op: { p: ['topic'], k: 'set', pvHash: 'h0', nv: 'X' } }),
      null
    );
    const flushed = await outbox.flush();
    assert.equal(flushed.applied, 0);
  });

  it('coalesces repeated offline edits preserving original pvHash, survives Mac asleep, and flushes on wake', async () => {
    const storage = makeMemoryStorage();
    let macAwake = false;
    const sent: any[] = [];

    const outbox = new OfflineMailboxOutbox({
      deviceId: 'iphone-1',
      deviceLabel: 'iPhone',
      apiBaseUrl: 'https://mac-tunnel.example',
      enabled: true,
      storage,
      fetchImpl: (async (_url: any, init: any) => {
        if (!macAwake) throw new Error('network down');
        const body = JSON.parse(String(init.body));
        sent.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, record: { ...body, status: 'applied' }, rev: 99 }),
        } as any;
      }) as any,
    });

    // User edits 'topic' twice offline -> must coalesce to 1 op keeping original pvHash 'h-orig'
    outbox.enqueueOp({ docId: 'doc-36', baseRev: 10, op: { p: ['topic'], k: 'set', pvHash: 'h-orig', nv: 'Draft 1' } });
    outbox.enqueueOp({ docId: 'doc-36', baseRev: 10, op: { p: ['topic'], k: 'set', pvHash: 'h-draft1', nv: 'Draft 2' } });
    assert.equal(outbox.list().length, 1);
    assert.equal(outbox.list()[0].ops.length, 1);
    assert.equal(outbox.list()[0].ops[0].pvHash, 'h-orig');
    assert.equal(outbox.list()[0].ops[0].nv, 'Draft 2');

    // Flush while Mac is asleep -> stays safely queued
    const r1 = await outbox.flush();
    assert.equal(r1.unreachable, true);
    assert.equal(r1.remaining, 1);

    // Mac wakes up -> flush succeeds and empties outbox
    macAwake = true;
    const r2 = await outbox.flush();
    assert.equal(r2.applied, 1);
    assert.equal(r2.remaining, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].ops[0].nv, 'Draft 2');
  });

  it('seals in-flight envelope so concurrent edit + lost-ACK retry never lose data (Skeptic 0101-133430)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p10-race-'));
    try {
      const store = makeBootedStore(tmp);
      const mailbox = new OfflineMailboxStore({ mailboxDir: path.join(tmp, 'mailbox') });
      const storage = makeMemoryStorage();

      let callNum = 0;
      let releaseFirstResponse!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        releaseFirstResponse = resolve;
      });
      let allowFirstFinish!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        allowFirstFinish = resolve;
      });

      const outbox = new OfflineMailboxOutbox({
        deviceId: 'iphone-race',
        apiBaseUrl: 'https://mac-tunnel.example',
        enabled: true,
        storage,
        fetchImpl: (async (_url: any, init: any) => {
          callNum += 1;
          const body = JSON.parse(String(init.body));
          // Mac ingests the envelope
          const ing = mailbox.ingest(body, store);
          if (callNum === 1) {
            releaseFirstResponse();
            await firstGate;
            // Simulate lost ACK after Mac already applied envelope #1!
            throw new Error('connection dropped before ACK');
          }
          if (ing.ok === false) {
            return {
              ok: false,
              status: ing.statusCode,
              json: async () => ({ ok: false, error: ing.code }),
            } as any;
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, record: ing.record, rev: ing.rev }),
          } as any;
        }) as any,
      });

      // Queue edit A ('Draft A')
      const envA = outbox.enqueueOp({
        docId: 'doc-36',
        baseRev: 1,
        op: { p: ['topic'], k: 'set', pvHash: hashValue('Original Topic'), nv: 'Draft A' },
      })!;

      // Start flushing A; while A is in flight, user deletes & rewrites topic -> Draft B
      const flush1Promise = outbox.flush();
      await firstStarted;
      outbox.enqueueOp({
        docId: 'doc-36',
        baseRev: 1,
        op: { p: ['topic'], k: 'del', pvHash: hashValue('Draft A') },
      });
      const envB = outbox.enqueueOp({
        docId: 'doc-36',
        baseRev: 1,
        op: { p: ['topic'], k: 'set', pvHash: hashValue(undefined), nv: 'Draft B' },
      })!;
      // Sealed A was NOT mutated; B got a brand-new envelopeId and preserved pvHash=hash('Draft A')!
      assert.notEqual(envB.envelopeId, envA.envelopeId);
      assert.equal(envB.ops[0].pvHash, hashValue('Draft A'));

      allowFirstFinish();
      const f1 = await flush1Promise;
      assert.equal(f1.unreachable, true);
      assert.equal(f1.remaining, 2); // sealed A + new B

      // Second flush retries A idempotently (Mac already applied A -> returns applied) and then applies B!
      const f2 = await outbox.flush();
      assert.equal(f2.applied, 2);
      assert.equal(f2.remaining, 0);
      assert.equal((store.getDoc('doc-36')!.doc as any).topic, 'Draft B');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
