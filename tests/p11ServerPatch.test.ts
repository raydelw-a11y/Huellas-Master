import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DocStore } from '../server/docStore/store';
import { diffLeaves } from '../src/sync/core/leaves';
import { patchDocClipsDiffExact, patchDocDiffExact, patchDocFieldsExact } from '../server/docStore/serverPatch';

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

  it('patchDocClipsDiffExact updates ONLY changed leaves of the targeted clip without touching sibling clips or title', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-clips-'));
    try {
      const store = new DocStore({
        storeDir: path.join(tmp, 'doc-store'),
        projectionPath: path.join(tmp, 'live.json'),
        foreignDir: path.join(tmp, 'foreign'),
        timers: false,
      });
      const initialClips = [
        { clipNumber: 1, videoReady: true, archiveStatus: 'pending' },
        { clipNumber: 2, videoReady: false, archiveStatus: 'pending' },
      ];
      store.boot({
        readTrackedText: () =>
          JSON.stringify([{ id: 'doc-36', title: 'Raydel Title', clips: initialClips }]),
      });

      const liveDocs = {
        storeOn: true,
        store,
        applyWritesFlag: () => {},
        afterDirectCommit: () => {},
      };

      // Concurrent edit to clip 1 AND title happens in store BEFORE clip 2 archive patch commits
      const clip1Edited = structuredClone(initialClips);
      clip1Edited[0].videoReady = false;
      store.commitDocOps(
        'doc-36',
        [
          { p: ['title'], k: 'set', nv: 'Raydel New Title' },
          ...diffLeaves({ clips: initialClips }, { clips: clip1Edited }),
        ],
        { origin: { kind: 'tab' } },
        { mode: 'force' }
      );

      // Clip 2 archive patch only diffs initialClips -> mutated clip 2
      const afterClips = structuredClone(initialClips);
      afterClips[1].archiveStatus = 'rejected';
      const res = patchDocClipsDiffExact(
        liveDocs,
        'doc-36',
        initialClips,
        afterClips,
        { origin: { kind: 'server', actor: 'archive-image-discard' } },
        () => false
      );
      assert.equal(res.ok, true);
      assert.equal(res.mode, 'exact');

      const doc = store.getDoc('doc-36')!.doc as any;
      assert.equal(doc.title, 'Raydel New Title');
      assert.equal(doc.clips[0].videoReady, false); // concurrent clip 1 edit PRESERVED!
      assert.equal(doc.clips[1].archiveStatus, 'rejected'); // clip 2 edit APPLIED!
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles duplicate clipNumber entries without colliding and creates missing clipFaces cleanly across reload (Skeptic 0101-135038)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-dup-faces-'));
    try {
      const storeOpts = {
        storeDir: path.join(tmp, 'doc-store'),
        projectionPath: path.join(tmp, 'live.json'),
        foreignDir: path.join(tmp, 'foreign'),
        timers: false,
      };
      const store1 = new DocStore(storeOpts);
      const dupClips = [
        { clipNumber: 7, videoSavedFileName: 'clip_07_a.mp4', archiveStatus: 'approved' },
        { clipNumber: 7, videoSavedFileName: 'clip_07_b.mp4', archiveStatus: 'pending' },
      ];
      store1.boot({
        readTrackedText: () => JSON.stringify([{ id: 'doc-dup', title: 'Dup Clips', clips: dupClips }]),
      });

      const liveDocs = {
        storeOn: true,
        store: store1,
        applyWritesFlag: () => {},
        afterDirectCommit: () => {},
      };

      // Mutate ONLY the 2nd clip with clipNumber=7 -> 1st must remain untouched!
      const afterClips = structuredClone(dupClips);
      afterClips[1].archiveStatus = 'rejected';
      const cRes = patchDocClipsDiffExact(
        liveDocs,
        'doc-dup',
        dupClips,
        afterClips,
        { origin: { kind: 'server', actor: 'archive-image-discard' } },
        () => false
      );
      assert.equal(cRes.ok, true);

      // Write clipFaces on a doc with NO clipFaces object yet, in two separate flushes
      const f1 = patchDocFieldsExact(
        liveDocs,
        'doc-dup',
        [{ p: ['clipFaces', 'clip_07_a.mp4'], k: 'set', nv: { w: 1920, h: 1080, boxes: [], at: 1 } }],
        { origin: { kind: 'server', actor: 'clip-face-scan' } },
        () => false
      );
      const f2 = patchDocFieldsExact(
        liveDocs,
        'doc-dup',
        [{ p: ['clipFaces', 'clip_07_b.mp4'], k: 'set', nv: { w: 1920, h: 1080, boxes: [[0.1, 0.2, 0.3, 0.4]], at: 2 } }],
        { origin: { kind: 'server', actor: 'clip-face-scan' } },
        () => false
      );
      assert.equal(f1.ok, true);
      assert.equal(f2.ok, true);

      store1.flushSync();
      const store2 = new DocStore(storeOpts);
      store2.boot();
      const reloaded = store2.getDoc('doc-dup')!.doc as any;
      assert.equal(reloaded.clips[0].archiveStatus, 'approved');
      assert.equal(reloaded.clips[1].archiveStatus, 'rejected');
      assert.equal(reloaded.clipFaces['clip_07_a.mp4'].w, 1920);
      assert.equal(reloaded.clipFaces['clip_07_b.mp4'].boxes.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('patchDocDiffExact commits ONLY stage-changed fields and preserves concurrent edits to unrelated fields', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-diff-'));
    try {
      const store = new DocStore({
        storeDir: path.join(tmp, 'doc-store'),
        projectionPath: path.join(tmp, 'live.json'),
        foreignDir: path.join(tmp, 'foreign'),
        timers: false,
      });
      const baseDoc = {
        id: 'doc-36',
        title: 'Title v1',
        voiceoverScript: 'Old script',
        promptConfig: { REMOTE_GEMINI_STAGE_STATUS: 'running' },
      };
      store.boot({ readTrackedText: () => JSON.stringify([baseDoc]) });

      // Concurrent user edit to title while remote-stage-result computes nextDoc from baseDoc
      store.commitDocOps('doc-36', [{ p: ['title'], k: 'set', nv: 'Raydel Live Title' }], { origin: { kind: 'tab' } }, { mode: 'force' });

      const nextDoc = {
        ...structuredClone(baseDoc),
        voiceoverScript: 'New Gemini Script',
        thumbnailPsychTriggers: [{ id: 'A', title: 'Hook A', description: 'Desc', prompt: 'Prompt A' }],
        promptConfig: { ...baseDoc.promptConfig, REMOTE_GEMINI_STAGE_STATUS: 'completed' },
        updatedAt: new Date().toISOString(),
      };
      const res = patchDocDiffExact(
        { storeOn: true, store, applyWritesFlag: () => {}, afterDirectCommit: () => {} },
        'doc-36',
        baseDoc,
        nextDoc,
        { origin: { kind: 'server', actor: 'remote-stage-4' } },
        () => false
      );
      assert.equal(res.ok, true);
      const live = store.getDoc('doc-36')!.doc as any;
      assert.equal(live.title, 'Raydel Live Title'); // concurrent edit PRESERVED!
      assert.equal(live.voiceoverScript, 'New Gemini Script');
      assert.equal(live.thumbnailPsychTriggers.length, 1);
      assert.equal(live.promptConfig.REMOTE_GEMINI_STAGE_STATUS, 'completed');
      // baseDoc must remain completely unmutated
      assert.equal(baseDoc.voiceoverScript, 'Old script');
      assert.equal(baseDoc.promptConfig.REMOTE_GEMINI_STAGE_STATUS, 'running');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
