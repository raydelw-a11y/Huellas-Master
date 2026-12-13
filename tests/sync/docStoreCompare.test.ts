import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { setSha256Hex } from '../../src/sync/core/canonical.ts';
import { ShadowComparer, splitPrettyList } from '../../server/docStore/shadow.ts';
import { readDocStoreMode, runBootstrap, startCompareMode } from '../../server/docStore/wiring.ts';
import { currentRequestCtx, originFromCtx, originMiddleware } from '../../server/docStore/origin.ts';
import type { OwnerProbes } from '../../server/docStore/owner.ts';

setSha256Hex((t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex'));

function docs() {
  return [
    { id: 'doc-a', title: 'A', topic: 'Roma', updatedAt: '2026-12-10T10:00:00.000Z', clips: [{ id: 'c1', clipNumber: 1, videoPrompt: 'v' }] },
    { id: 'doc-b', title: 'B', topic: 'Paris', updatedAt: '2026-12-09T10:00:00.000Z', clips: [] },
  ];
}

function tmp(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('readDocStoreMode: default off; compare and on from data/config.json sync.docStore', () => {
  const dir = tmp('cfg-');
  const file = path.join(dir, 'config.json');
  assert.equal(readDocStoreMode(file), 'off');
  fs.writeFileSync(file, JSON.stringify({ other: 1, sync: { docStore: 'compare' } }));
  assert.equal(readDocStoreMode(file), 'compare');
  fs.writeFileSync(file, JSON.stringify({ sync: { docStore: 'weird' } }));
  assert.equal(readDocStoreMode(file), 'off');
  fs.writeFileSync(file, '{broken');
  assert.equal(readDocStoreMode(file), 'off');
});

test('compare mode leaves no meta.json, checkpoint or journal in doc-store; it logs differences and realigns', () => {
  const storeDir = path.join(tmp('cmp-'), 'doc-store');
  const tombs = new Set<string>();
  const start = startCompareMode({
    mode: 'compare',
    isMainCheckout: false,
    checkoutPath: '/x',
    storeDir,
    realTombstones: { has: (id) => tombs.has(String(id)) },
    readLegacyList: () => docs(),
    legacyRevision: 0,
    log: () => {},
    tmpRoot: undefined as any,
    onExit: () => {},
  } as any);
  const shadow = start.shadow!;
  assert.ok(shadow);
  const origin = { kind: 'tab' as const, actor: 'tab' };
  // Identical write: no difference.
  assert.deepEqual(shadow.afterLegacyWrite(docs(), origin), []);
  // A normal edit: the store would keep the same bytes.
  const edited = docs();
  edited[0].topic = 'Roma antigua';
  assert.deepEqual(shadow.afterLegacyWrite(edited, origin), []);
  // A writer with no updatedAt: the store would stamp now → unexplained updatedAt difference.
  const noDate = JSON.parse(JSON.stringify(edited));
  delete noDate[1].updatedAt;
  noDate[1].topic = 'Paris 2';
  const d1 = shadow.afterLegacyWrite(noDate, origin);
  assert.equal(d1.length, 1);
  assert.equal(d1[0].kind, 'updatedAt');
  // A writer that drops a doc: the store never deletes.
  const dropped = [noDate[0]];
  const d2 = shadow.afterLegacyWrite(dropped, origin);
  assert.deepEqual(d2.map((d) => `${d.docId}:${d.kind}`), ['doc-b:legacy-dropped-doc']);
  // Realigned: the same list again compares clean.
  assert.deepEqual(shadow.afterLegacyWrite(dropped, origin), []);
  // A doc deleted through the legacy route (real tombstone) is not a difference.
  tombs.add('doc-a');
  assert.deepEqual(shadow.afterLegacyWrite([], origin), []);
  const st = shadow.status();
  assert.equal(st.writes, 6);
  assert.equal(st.differences, 2);
  assert.equal(st.unexplainedUpdatedAt, 1);
  // Nothing but the compare log in doc-store.
  assert.deepEqual(fs.readdirSync(storeDir), ['shadow']);
  assert.ok(fs.readdirSync(path.join(storeDir, 'shadow')).every((f) => /^compare-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)));
  const log = fs.readFileSync(path.join(storeDir, 'shadow', fs.readdirSync(path.join(storeDir, 'shadow'))[0]), 'utf8');
  assert.ok(log.includes('legacy-dropped-doc'));
  shadow.dispose();
});

test('splitPrettyList: one JSON text per doc of JSON.stringify(list, null, 2), null for any other shape', () => {
  const list = [
    { id: 'a', s: 'line\n  },\n  {\nnot a boundary', n: [1, { x: {} }], e: {} },
    { id: 'b', clips: [] },
    { id: 'c' },
  ];
  const slices = splitPrettyList(JSON.stringify(list, null, 2))!;
  assert.deepEqual(slices.map((s) => JSON.parse(s)), list);
  assert.deepEqual(splitPrettyList('[]'), []);
  assert.equal(splitPrettyList(JSON.stringify(list)), null);
  assert.equal(splitPrettyList('[\n  1\n]'), null);
});

test('compare mode: only changed docs are compared; a doc dropped and put back by the legacy writer comes back', () => {
  const storeDir = path.join(tmp('cmp2-'), 'doc-store');
  const shadow = new ShadowComparer({ storeDir, realTombstones: { has: () => false }, log: () => {} });
  shadow.boot(docs(), 0);
  const origin = { kind: 'tab' as const, actor: 'tab' };
  const one = docs();
  one[1].topic = 'Paris 2';
  assert.deepEqual(shadow.afterLegacyWrite(one, origin), []);
  assert.equal(shadow.status().docsCompared, 1, 'the unchanged doc was skipped');
  assert.deepEqual(shadow.afterLegacyWrite([one[0]], origin).map((d) => d.kind), ['legacy-dropped-doc']);
  assert.deepEqual(shadow.afterLegacyWrite(one, origin), [], 'back without a shadow-missing-doc');
  assert.deepEqual(shadow.afterLegacyWrite(one, origin), []);
  shadow.dispose();
});

test('owner lock in the main checkout: a live owner of the same checkout refuses, loudly', () => {
  const storeDir = path.join(tmp('own-'), 'doc-store');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(
    path.join(storeDir, 'OWNER.json'),
    JSON.stringify({ checkoutPath: '/c', pid: 4242, procStartTime: 'T', bootSessionUuid: 'B', startedAt: 0, storeVersion: 1 })
  );
  const probes: OwnerProbes = {
    pidAlive: (pid) => pid === 4242,
    procStartTime: () => 'T',
    bootSessionUuid: () => 'B',
    commandLine: () => 'node tsx /c/server.ts',
  };
  const alerts: string[] = [];
  const r = startCompareMode({
    mode: 'compare',
    isMainCheckout: true,
    checkoutPath: '/c',
    storeDir,
    realTombstones: { has: () => false },
    readLegacyList: () => docs(),
    legacyRevision: 0,
    log: () => {},
    alert: (m) => alerts.push(m),
    probes,
    onExit: () => {},
  });
  assert.equal(r.shadow, null);
  assert.equal(r.ownerLock, 'refused');
  assert.equal(alerts.length, 1);
});

async function listen(app: express.Express) {
  return await new Promise<{ url: string; close: () => void }>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as any).port;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => srv.close() });
    });
  });
}

test('attribution through express.json with real JSON bodies, also after an await in the handler', async () => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(originMiddleware); // right after the body parsers (§3.7)
  app.put('/api/documentaries/:id', async (_req, res) => {
    await new Promise((r) => setTimeout(r, 20));
    await Promise.resolve();
    res.json(originFromCtx(currentRequestCtx()));
  });
  const { url, close } = await listen(app);
  try {
    const big = { id: 'doc-a', topic: 'x'.repeat(200_000) };
    const tab = await (
      await fetch(`${url}/api/documentaries/doc-a`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Macintosh) Chrome/131' },
        body: JSON.stringify(big),
      })
    ).json();
    assert.equal(tab.kind, 'tab');
    assert.equal(tab.route, 'PUT /api/documentaries/doc-a');
    assert.equal(tab.transport, 'local');
    const agent = await (
      await fetch(`${url}/api/documentaries/doc-a`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'curl/8.4.0' },
        body: JSON.stringify(big),
      })
    ).json();
    assert.equal(agent.kind, 'agent');
  } finally {
    close();
  }
});

test('a throwing store boot still serves GET /api/documentaries; a rejected bootstrap exits', async () => {
  class ThrowingShadow extends ShadowComparer {
    boot(): void {
      throw new Error('boom at boot');
    }
  }
  const app = express();
  app.get('/api/documentaries', (_req, res) => res.json(docs()));
  let served: { url: string; close: () => void } | null = null;
  let start: ReturnType<typeof startCompareMode> | null = null;
  await runBootstrap(async () => {
    start = startCompareMode({
      mode: 'compare',
      isMainCheckout: false,
      checkoutPath: '/x',
      storeDir: path.join(tmp('thr-'), 'doc-store'),
      realTombstones: { has: () => false },
      readLegacyList: () => docs(),
      legacyRevision: 0,
      log: () => {},
      makeShadow: () => new ThrowingShadow({ storeDir: tmp('thr2-'), realTombstones: { has: () => false }, log: () => {} }),
      onExit: () => {},
    });
    served = await listen(app);
  });
  try {
    assert.equal(start!.shadow, null);
    assert.match(start!.error!, /boom at boot/);
    const list = await (await fetch(`${served!.url}/api/documentaries`)).json();
    assert.equal(list.length, 2);
  } finally {
    served?.close();
  }
  const codes: number[] = [];
  const origError = console.error;
  console.error = () => {};
  try {
    await runBootstrap(() => Promise.reject(new Error('listen failed')), (c) => codes.push(c));
  } finally {
    console.error = origError;
  }
  assert.deepEqual(codes, [1]);
});

test('P1.3: compare mode writes codePhase into OWNER.json (R21 signal b2)', () => {
  const storeDir = path.join(tmp('own-p13-'), 'doc-store');
  const probes: OwnerProbes = { pidAlive: () => false, procStartTime: () => 'T', bootSessionUuid: () => 'B', commandLine: () => null };
  const r = startCompareMode({
    mode: 'compare',
    isMainCheckout: true,
    checkoutPath: '/c',
    storeDir,
    realTombstones: { has: () => false },
    readLegacyList: () => docs(),
    legacyRevision: 0,
    log: () => {},
    probes,
    onExit: () => {},
  });
  try {
    assert.equal(r.ownerLock, 'taken');
    const owner = JSON.parse(fs.readFileSync(path.join(storeDir, 'OWNER.json'), 'utf8'));
    assert.equal(owner.codePhase, 'p1.3');
  } finally {
    r.shadow?.dispose();
  }
});

test('P1.3: a busy owner-lock mutex only logs, like any lock error: no shadow, no alert, the server keeps serving', () => {
  const storeDir = path.join(tmp('own-busy-'), 'doc-store');
  fs.mkdirSync(path.join(storeDir, 'OWNER.lock.d'), { recursive: true });
  const alerts: string[] = [];
  const logs: string[] = [];
  const r = startCompareMode({
    mode: 'compare',
    isMainCheckout: true,
    checkoutPath: '/c',
    storeDir,
    realTombstones: { has: () => false },
    readLegacyList: () => docs(),
    legacyRevision: 0,
    log: (m) => logs.push(m),
    alert: (m) => alerts.push(m),
    probes: { pidAlive: () => false, procStartTime: () => 'T', bootSessionUuid: () => 'B', commandLine: () => null },
    onExit: () => {},
  });
  assert.equal(r.shadow, null);
  assert.equal(r.mode, 'compare');
  assert.match(String(r.error), /ocupado/);
  assert.deepEqual(alerts, []);
  assert.ok(logs.some((m) => m.includes('no pudo arrancar')));
  assert.equal(fs.existsSync(path.join(storeDir, 'OWNER.json')), false);
});
