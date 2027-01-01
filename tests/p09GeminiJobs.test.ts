import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  GeminiJobIdConflictError,
  GeminiJobStore,
  isValidGeminiJobId,
  normalizeTargetPath,
} from '../server/docStore/geminiJobs';
import { DocStore } from '../server/docStore/store';
import { registerDocRoutes } from '../server/docRoutes';
import { classifyGeminiJobForUi, GeminiJobClient, type ClientGeminiJobRecord } from '../src/sync/geminiJobClient';

function makeMiniApp() {
  const routes: Array<{ method: string; pattern: string; handler: any }> = [];
  const app: any = {
    get: (pattern: string, handler: any) => routes.push({ method: 'GET', pattern, handler }),
    post: (pattern: string, handler: any) => routes.push({ method: 'POST', pattern, handler }),
    put: (pattern: string, handler: any) => routes.push({ method: 'PUT', pattern, handler }),
    delete: (pattern: string, handler: any) => routes.push({ method: 'DELETE', pattern, handler }),
  };

  function matchRoute(method: string, urlPath: string) {
    const clean = urlPath.split('?')[0];
    for (const r of routes) {
      if (r.method !== method) continue;
      const rParts = r.pattern.split('/').filter(Boolean);
      const uParts = clean.split('/').filter(Boolean);
      if (rParts.length !== uParts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < rParts.length; i++) {
        if (rParts[i].startsWith(':')) params[rParts[i].slice(1)] = decodeURIComponent(uParts[i]);
        else if (rParts[i] !== uParts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: r.handler, params };
    }
    return null;
  }

  async function call(method: string, urlPath: string, opts: { body?: unknown; local?: boolean } = {}) {
    const hit = matchRoute(method, urlPath);
    if (!hit) throw new Error(`No route for ${method} ${urlPath}`);
    const query: Record<string, string> = {};
    const qIdx = urlPath.indexOf('?');
    if (qIdx >= 0) {
      for (const [k, v] of new URLSearchParams(urlPath.slice(qIdx + 1))) query[k] = v;
    }
    const req: any = {
      method,
      path: urlPath.split('?')[0],
      params: hit.params,
      query,
      headers: {},
      body: opts.body,
      _isLocal: opts.local !== false,
    };
    let statusCode = 200;
    let body: any = undefined;
    const res: any = {
      headersSent: false,
      status(code: number) {
        statusCode = code;
        return res;
      },
      set() {
        return res;
      },
      type() {
        return res;
      },
      json(data: any) {
        body = data;
        res.headersSent = true;
        return res;
      },
      send(data: any) {
        body = data;
        res.headersSent = true;
        return res;
      },
    };
    await hit.handler(req, res);
    return { status: statusCode, body };
  }

  return { app, call };
}

describe('P9-1 & P9-3: GeminiJobStore (durable Gemini request records + conflict detection)', () => {
  it('validates jobIds and targetPaths against path traversal and prototype pollution', () => {
    assert.equal(isValidGeminiJobId('gj-abc123_test.1'), true);
    assert.equal(isValidGeminiJobId('../escape'), false);
    assert.equal(isValidGeminiJobId('a/b'), false);
    assert.equal(isValidGeminiJobId(''), false);

    assert.deepEqual(normalizeTargetPath(['promptConfig', 'scriptText']), ['promptConfig', 'scriptText']);
    assert.equal(normalizeTargetPath([]), null);
    assert.equal(normalizeTargetPath(['__proto__', 'x']), null);
    assert.equal(normalizeTargetPath(['constructor']), null);
  });

  it('rejects duplicate jobId across different docId/targetPath while keeping identical retry idempotent (Skeptic 0101-132935)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p09-dup-'));
    try {
      const store = new GeminiJobStore({ jobsDir: tmp });
      const first = store.create({
        jobId: 'gj-fixed-1',
        docId: 'doc-A',
        stageKey: 'script',
        targetPath: ['topic'],
        baseRev: 1,
        baseValue: 'A',
      });
      // Exact same docId + stageKey + targetPath -> idempotent
      const same = store.create({
        jobId: 'gj-fixed-1',
        docId: 'doc-A',
        stageKey: 'script',
        targetPath: ['topic'],
        baseRev: 1,
        baseValue: 'A',
      });
      assert.equal(same.jobId, first.jobId);

      // Different docId -> GeminiJobIdConflictError
      assert.throws(
        () =>
          store.create({
            jobId: 'gj-fixed-1',
            docId: 'doc-B',
            stageKey: 'script',
            targetPath: ['topic'],
            baseRev: 1,
            baseValue: 'B',
          }),
        GeminiJobIdConflictError
      );

      // Different targetPath -> GeminiJobIdConflictError
      assert.throws(
        () =>
          store.create({
            jobId: 'gj-fixed-1',
            docId: 'doc-A',
            stageKey: 'script',
            targetPath: ['title'],
            baseRev: 1,
            baseValue: 'A',
          }),
        GeminiJobIdConflictError
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects null/undefined resultValue on complete and flags conflict when targetPath changed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p09-conflict-'));
    try {
      const store = new GeminiJobStore({ jobsDir: tmp });
      const created = store.create({
        docId: 'doc-36',
        stageKey: 'script',
        targetPath: ['promptConfig', 'scriptText'],
        baseRev: 200,
        baseValue: 'Original draft',
      });

      assert.throws(() => store.complete(created.jobId, { resultValue: null, currentValue: 'Original draft', currentRev: 200 }));
      assert.throws(() => store.complete(created.jobId, { resultValue: undefined, currentValue: 'Original draft', currentRev: 200 }));

      const conflicted = store.complete(created.jobId, {
        resultValue: 'Gemini version',
        currentValue: 'Raydel manual edit',
        currentRev: 201,
      });
      assert.equal(conflicted.status, 'conflict');
      assert.equal(conflicted.conflictCurrentRev, 201);
      assert.ok(conflicted.conflictCurrentHash);

      const keptUser = store.markDiscarded(created.jobId, 'user');
      assert.equal(keptUser.status, 'discarded');
      assert.equal(keptUser.resolution, 'user');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('P9-1 & P9-3 HTTP routes: field-hash CAS, unrelated-field preservation, and local-only complete', () => {
  it('blocks overwriting post-complete edit on same field (409), preserves unrelated field edit, and enforces local-only complete', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p09-http-'));
    try {
      const store = new DocStore({
        storeDir: path.join(tmp, 'doc-store'),
        projectionPath: path.join(tmp, 'live.json'),
        foreignDir: path.join(tmp, 'foreign'),
        timers: false,
      });
      store.boot({
        readTrackedText: () =>
          JSON.stringify([{ id: 'doc-36', title: 'Original Title', topic: 'Original Topic' }]),
      });

      const mini = makeMiniApp();
      registerDocRoutes(mini.app, {
        live: {
          storeOn: true,
          outcome: 'on',
          store,
          applyWritesFlag: () => {},
          undeleteDoc: () => ({ httpStatus: 200, body: { ok: true } }),
          afterDirectCommit: () => {},
          docsHealth: () => ({ ok: true }),
          notSaved: () => ({ entries: () => [] }),
          alerts: () => [],
          status: () => ({ ok: true }),
        },
        isLocal: (req: any) => req._isLocal === true,
        storeRoot: tmp,
        docBackups: { createAsync: async () => 'b.json' },
        namedBackupLabel: (x) => String(x || 'b'),
        tombstonesText: () => '[]',
        legacyBackup: () => ({ file: 'b.json', docs: 1, health: {} }),
        legacyUndelete: () => ({ httpStatus: 200, body: { ok: true } }),
      });

      // 1. Create job targeting 'topic'
      const c1 = await mini.call('POST', '/api/docs/doc-36/gemini-jobs', {
        body: { jobId: 'gj-topic-1', stageKey: 'topic', targetPath: ['topic'] },
      });
      assert.equal(c1.status, 201);

      // Duplicate jobId for different targetPath -> 409
      const dup = await mini.call('POST', '/api/docs/doc-36/gemini-jobs', {
        body: { jobId: 'gj-topic-1', stageKey: 'topic', targetPath: ['title'] },
      });
      assert.equal(dup.status, 409);
      assert.equal(dup.body.error, 'job-id-conflict');

      // Non-local /complete -> 403
      const remoteComplete = await mini.call('POST', '/api/docs/gemini-jobs/gj-topic-1/complete', {
        local: false,
        body: { resultValue: 'Gemini Topic' },
      });
      assert.equal(remoteComplete.status, 403);

      // Local /complete while untouched -> ready
      const comp = await mini.call('POST', '/api/docs/gemini-jobs/gj-topic-1/complete', {
        body: { resultValue: 'Gemini Topic' },
      });
      assert.equal(comp.status, 200);
      assert.equal(comp.body.job.status, 'ready');

      // 2. Edit UNRELATED field ('title') after complete -> resolve 'gemini' MUST SUCCEED and preserve BOTH edits!
      store.commitDocOps('doc-36', [{ p: ['title'], k: 'set', nv: 'Raydel Title' }], { origin: { kind: 'tab' } }, { mode: 'force' });
      const resOk = await mini.call('POST', '/api/docs/gemini-jobs/gj-topic-1/resolve', {
        body: { choice: 'gemini' },
      });
      assert.equal(resOk.status, 200);
      assert.equal(resOk.body.job.status, 'applied');
      const docAfter = store.getDoc('doc-36')!.doc as any;
      assert.equal(docAfter.title, 'Raydel Title');
      assert.equal(docAfter.topic, 'Gemini Topic');

      // 3. New job on 'topic': complete, then user edits 'topic' AFTER complete -> resolve MUST return 409 conflict!
      await mini.call('POST', '/api/docs/doc-36/gemini-jobs', {
        body: { jobId: 'gj-topic-2', stageKey: 'topic', targetPath: ['topic'] },
      });
      await mini.call('POST', '/api/docs/gemini-jobs/gj-topic-2/complete', {
        body: { resultValue: 'Gemini Topic v2' },
      });
      store.commitDocOps('doc-36', [{ p: ['topic'], k: 'set', nv: 'Raydel Manual Edit' }], { origin: { kind: 'tab' } }, { mode: 'force' });
      const resConflict = await mini.call('POST', '/api/docs/gemini-jobs/gj-topic-2/resolve', {
        body: { choice: 'gemini' },
      });
      assert.equal(resConflict.status, 409);
      assert.equal(resConflict.body.error, 'conflict');
      assert.equal((store.getDoc('doc-36')!.doc as any).topic, 'Raydel Manual Edit');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('P9-2 & P9-3: GeminiJobClient + UI conflict classification', () => {
  it('classifies ready, server-conflict, and local-dirty jobs accurately', () => {
    const base: ClientGeminiJobRecord = {
      jobId: 'gj-1',
      docId: 'doc-36',
      stageKey: 'script',
      targetPath: ['promptConfig', 'scriptText'],
      baseRev: 10,
      baseValueHash: 'h0',
      status: 'ready',
      createdAt: 1,
      updatedAt: 2,
      resultValue: 'Gemini text',
    };

    assert.equal(classifyGeminiJobForUi(base).action, 'auto-apply');

    const localDirty = classifyGeminiJobForUi(base, { localDirtyPaths: new Set(['promptConfig.scriptText']) });
    assert.equal(localDirty.action, 'choose-conflict');
    if (localDirty.action === 'choose-conflict') {
      assert.equal(localDirty.reason, 'local-dirty');
    }

    const serverConflict = classifyGeminiJobForUi({ ...base, status: 'conflict' });
    assert.equal(serverConflict.action, 'choose-conflict');
    if (serverConflict.action === 'choose-conflict') {
      assert.equal(serverConflict.reason, 'server-changed');
    }
  });

  it('stays dormant when enabled=false', async () => {
    let called = 0;
    const client = new GeminiJobClient({
      enabled: false,
      fetchImpl: (async () => {
        called++;
        throw new Error('should not fetch');
      }) as any,
    });
    assert.deepEqual(await client.listForDoc('doc-36'), []);
    assert.equal((await client.createJob({ docId: 'doc-36', stageKey: 's', targetPath: ['topic'] })).error, 'disabled');
    assert.equal((await client.resolveJob('gj-1', 'gemini')).error, 'disabled');
    assert.equal(called, 0);
  });
});
