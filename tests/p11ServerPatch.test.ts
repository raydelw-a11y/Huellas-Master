import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DocStore } from '../server/docStore/store';
import { patchDocFieldsExact } from '../server/docStore/serverPatch';

describe('P11: patchDocFieldsExact (exact field commits for server routes)', () => {
  it('commits ONLY the specified leaf paths without touching concurrent edits to other fields', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-patch-'));
    try {
      const store = new DocStore({
        storeDir: path.join(tmp, 'doc-store'),
        projectionPath: path.join(tmp, 'live.json'),
        foreignDir: path.join(tmp, 'foreign'),
        timers: false,
      });
      store.boot({
        readTrackedText: () =>
          JSON.stringify([
            {
              id: 'doc-36',
              title: 'Original Title',
              promptConfig: { SCRIPT_TEXT: 'Raydel Script', GEMINI_CHAT_URL: '' },
            },
          ]),
      });

      let afterCalled = 0;
      let legacyCalled = 0;
      const liveDocs = {
        storeOn: true,
        store,
        applyWritesFlag: () => {},
        afterDirectCommit: () => {
          afterCalled += 1;
        },
      };

      // Link chat writes ONLY geminiChatUrl + promptConfig.GEMINI_CHAT_URL
      const res = patchDocFieldsExact(
        liveDocs,
        'doc-36',
        [
          { p: ['geminiChatUrl'], k: 'set', nv: 'https://gemini.google.com/app/abc123456' },
          { p: ['promptConfig', 'GEMINI_CHAT_URL'], k: 'set', nv: 'https://gemini.google.com/app/abc123456' },
        ],
        { origin: { kind: 'server', actor: 'link-chat' } },
        () => {
          legacyCalled += 1;
          return true;
        }
      );

      assert.equal(res.ok, true);
      assert.equal(res.mode, 'exact');
      assert.equal(res.notSaved, false);
      assert.equal(typeof res.rev, 'number');
      assert.equal(afterCalled, 1);
      assert.equal(legacyCalled, 0);

      const doc = store.getDoc('doc-36')!.doc as any;
      assert.equal(doc.geminiChatUrl, 'https://gemini.google.com/app/abc123456');
      assert.equal(doc.promptConfig.GEMINI_CHAT_URL, 'https://gemini.google.com/app/abc123456');
      assert.equal(doc.promptConfig.SCRIPT_TEXT, 'Raydel Script');
      assert.equal(doc.title, 'Original Title');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('creates missing promptConfig cleanly, persists across store reload, and skips duplicate sync on noop (Skeptic 0101-133832)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-missing-pc-'));
    try {
      const storeOpts = {
        storeDir: path.join(tmp, 'doc-store'),
        projectionPath: path.join(tmp, 'live.json'),
        foreignDir: path.join(tmp, 'foreign'),
        timers: false,
      };
      const store1 = new DocStore(storeOpts);
      // Doc has NO promptConfig at all initially!
      store1.boot({
        readTrackedText: () => JSON.stringify([{ id: 'doc-no-pc', title: 'Fresh Doc' }]),
      });

      let afterDirectCommits = 0;
      const liveDocs = {
        storeOn: true,
        store: store1,
        applyWritesFlag: () => {},
        afterDirectCommit: () => {
          afterDirectCommits += 1;
        },
      };

      // Link both main and deep research chats on a doc with NO promptConfig
      const rMain = patchDocFieldsExact(
        liveDocs,
        'doc-no-pc',
        [
          { p: ['geminiChatUrl'], k: 'set', nv: 'https://gemini.google.com/app/main123456' },
          { p: ['promptConfig', 'GEMINI_CHAT_URL'], k: 'set', nv: 'https://gemini.google.com/app/main123456' },
        ],
        { origin: { kind: 'server', actor: 'link-chat-main' } },
        () => false
      );
      assert.equal(rMain.ok, true);
      assert.equal(rMain.noop, false);

      const rDeep = patchDocFieldsExact(
        liveDocs,
        'doc-no-pc',
        [
          { p: ['geminiDeepResearchChatUrl'], k: 'set', nv: 'https://gemini.google.com/app/deep123456' },
          { p: ['promptConfig', 'GEMINI_DEEP_RESEARCH_CHAT_URL'], k: 'set', nv: 'https://gemini.google.com/app/deep123456' },
        ],
        { origin: { kind: 'server', actor: 'link-chat-deep' } },
        () => false
      );
      assert.equal(rDeep.ok, true);
      assert.equal(afterDirectCommits, 2);

      // Same thumbnail failure sent TWICE -> 1st applies (+1 sync), 2nd is noop (ok:true for ACK, 0 extra sync!)
      const failOps = [
        { p: ['promptConfig', 'REMOTE_GEMINI_STAGE_STATUS'], k: 'set' as const, nv: 'failed' },
        { p: ['promptConfig', 'REMOTE_GEMINI_STAGE_ERROR'], k: 'set' as const, nv: 'timeout' },
      ];
      const f1 = patchDocFieldsExact(liveDocs, 'doc-no-pc', failOps, { origin: { kind: 'server', actor: 'fail-thumb' } }, () => false);
      const f2 = patchDocFieldsExact(liveDocs, 'doc-no-pc', failOps, { origin: { kind: 'server', actor: 'fail-thumb' } }, () => false);
      assert.equal(f1.ok, true);
      assert.equal(f1.noop, false);
      assert.equal(f2.ok, true);
      assert.equal(f2.noop, true);
      assert.equal(afterDirectCommits, 3); // NOT 4!

      // Flush and reboot a brand-new DocStore instance from disk -> both copies of both chats survive!
      store1.flushSync();
      const store2 = new DocStore(storeOpts);
      store2.boot();
      const reloaded = store2.getDoc('doc-no-pc')!.doc as any;
      assert.equal(reloaded.geminiChatUrl, 'https://gemini.google.com/app/main123456');
      assert.equal(reloaded.promptConfig.GEMINI_CHAT_URL, 'https://gemini.google.com/app/main123456');
      assert.equal(reloaded.geminiDeepResearchChatUrl, 'https://gemini.google.com/app/deep123456');
      assert.equal(reloaded.promptConfig.GEMINI_DEEP_RESEARCH_CHAT_URL, 'https://gemini.google.com/app/deep123456');
      assert.equal(reloaded.promptConfig.REMOTE_GEMINI_STAGE_STATUS, 'failed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses writes cleanly when store.writesPaused is active', () => {
    const res = patchDocFieldsExact(
      {
        storeOn: true,
        store: {
          writesPaused: 'manual-pause',
          commitDocOps: () => {
            throw new Error('should not commit when paused');
          },
        },
        applyWritesFlag: () => {},
        afterDirectCommit: () => {},
      },
      'doc-36',
      [{ p: ['geminiChatUrl'], k: 'set', nv: 'https://gemini.google.com/app/abc123456' }],
      { origin: { kind: 'server', actor: 'link-chat' } },
      () => true
    );
    assert.equal(res.ok, false);
    assert.equal(res.notSaved, true);
    assert.equal(res.reason, 'writes-paused');
  });

  it('delegates to legacyFallback when storeOn is false', () => {
    let legacyCalls = 0;
    const res = patchDocFieldsExact(
      {
        storeOn: false,
        store: null,
        applyWritesFlag: () => {},
        afterDirectCommit: () => {},
      },
      'doc-36',
      [{ p: ['geminiChatUrl'], k: 'set', nv: 'https://gemini.google.com/app/abc123456' }],
      { origin: { kind: 'server', actor: 'link-chat' } },
      () => {
        legacyCalls += 1;
        return true;
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'legacy');
    assert.equal(legacyCalls, 1);
  });
});
