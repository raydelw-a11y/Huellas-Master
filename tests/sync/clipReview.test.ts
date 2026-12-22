// P6 F7 (12/22/2026): the review of a clip's video when two copies are merged (src/sync/core/clipReview.ts), the
// page's merge that uses it (src/utils/cloudSync.ts) and the server's (server.ts, by its source).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { approvalStands, carriesRejection, clipMediaStamp, mergeClipVideoReview } from '../../src/sync/core/clipReview';

register('./assetStubHooks.mjs', import.meta.url);

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
  clear: () => store.clear(),
};
const { mergeDocumentariesLists } = await import('../../src/utils/cloudSync');

const WITH_FILE = { hasWinningFile: true, rejectionSuperseded: true };

test('clipReview.mediaStampAndRejection', () => {
  assert.equal(clipMediaStamp({ videoSavedAt: 100, videoDiscardOverriddenAt: 250 }), 250);
  assert.equal(clipMediaStamp({ videoSavedAt: '300' }), 300);
  assert.equal(clipMediaStamp(undefined), 0);
  assert.equal(carriesRejection({ videoAuditStatus: 'rejected' }), true);
  assert.equal(carriesRejection({ auditStatus: 'mismatch' }), true);
  assert.equal(carriesRejection({ videoAuditStatus: 'idle', auditStatus: 'ok' }), false);
});

test('clipReview.aClipNobodyRejectedIsNotApprovedByTheMerge', () => {
  // what the automatic production leaves after linking a regenerated video: 'idle', with the discard overridden
  const job = { videoAuditStatus: 'idle', auditStatus: 'ok', videoSavedAt: 500, videoDiscardOverriddenAt: 500 };
  const r = mergeClipVideoReview(job, { ...job }, WITH_FILE);
  assert.deepEqual(r, { status: 'idle', approved: false, rejectionCleared: false });
  // a clip with a file and no review at all keeps none
  const bare = { auditStatus: 'ok', videoSavedAt: 500 };
  assert.equal(mergeClipVideoReview(bare, { ...bare }, WITH_FILE).status, undefined);
});

test('clipReview.anApprovedEchoDoesNotStandAgainstIdle', () => {
  const idle = { videoAuditStatus: 'idle', videoSavedAt: 500, videoDiscardOverriddenAt: 500 };
  const echo = { ...idle, videoAuditStatus: 'approved' }; // same video, the flag alone flipped
  const older = { videoAuditStatus: 'approved', videoSavedAt: 300 }; // the approval of an earlier video
  assert.equal(approvalStands(echo, idle), false);
  assert.equal(approvalStands(older, idle), false);
  for (const stale of [echo, older]) {
    assert.equal(mergeClipVideoReview(stale, idle, WITH_FILE).status, 'idle', 'the page copy leads');
    assert.equal(mergeClipVideoReview(idle, stale, WITH_FILE).status, 'idle', 'the stored copy leads');
  }
});

test('clipReview.aRealApprovalStands', () => {
  const idle = { videoAuditStatus: 'idle', videoSavedAt: 500 };
  // every real approval moves the media time: a captured video, a regenerated clip, a discard overridden by hand
  const captured = { videoAuditStatus: 'approved', videoSavedAt: 900, videoDiscardOverriddenAt: 900 };
  const overridden = { videoAuditStatus: 'approved', videoSavedAt: 500, videoDiscardOverriddenAt: 700 };
  for (const real of [captured, overridden]) {
    assert.equal(approvalStands(real, idle), true);
    assert.equal(mergeClipVideoReview(real, idle, WITH_FILE).status, 'approved');
    assert.equal(mergeClipVideoReview(idle, real, WITH_FILE).status, 'approved');
  }
  // against a copy with no review (older documentaries) an approval stands whatever the times
  const legacy = { videoSavedAt: 950 };
  assert.equal(mergeClipVideoReview({ videoAuditStatus: 'approved', videoSavedAt: 100 }, legacy, WITH_FILE).status, 'approved');
  assert.equal(mergeClipVideoReview(legacy, { videoAuditStatus: 'approved', videoSavedAt: 100 }, WITH_FILE).status, 'approved');
  // two approved copies stay approved
  assert.equal(mergeClipVideoReview(captured, { ...captured }, WITH_FILE).approved, true);
});

test('clipReview.aRejectionOvercomeIsStillCleared', () => {
  // the stale copy still says «rejected»; the other one has the new video in place
  const stale = { videoAuditStatus: 'rejected', auditStatus: 'mismatch', videoSavedAt: 100 };
  const fresh = { videoAuditStatus: 'idle', auditStatus: 'ok', videoSavedAt: 600, videoDiscardOverriddenAt: 600 };
  const r = mergeClipVideoReview(fresh, stale, WITH_FILE);
  assert.deepEqual(r, { status: 'approved', approved: true, rejectionCleared: true });
  assert.equal(mergeClipVideoReview(stale, fresh, WITH_FILE).status, 'approved');
  // not overcome (the discard is the newest thing), or no video in place: the rejection stays
  assert.equal(mergeClipVideoReview(stale, fresh, { hasWinningFile: true, rejectionSuperseded: false }).status, 'rejected');
  assert.equal(mergeClipVideoReview(stale, { auditStatus: 'ok' }, { hasWinningFile: false, rejectionSuperseded: false }).status, 'rejected');
  // a picture that does not match its prompt blocks an approval that is not a cleared rejection
  const mismatch = { videoAuditStatus: 'approved', auditStatus: 'mismatch', videoSavedAt: 100 };
  assert.equal(mergeClipVideoReview(mismatch, { auditStatus: 'ok' }, { hasWinningFile: true, rejectionSuperseded: false }).approved, false);
});

function makeDoc(clips: any[], updatedAt: string): any {
  return {
    id: 'doc-test-review',
    title: 'Video de prueba',
    subtitle: '',
    productionType: 'DOCUMENTAL_16X9',
    status: 'planificacion',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt,
    topic: 'Tema',
    duration: '10 minutos',
    voiceoverScript: 'Narración',
    timelineSentences: [],
    audioTracks: [],
    references: [],
    rawClipsText: '',
    clips,
    sunoTracks: [],
    commentReplies: [],
    promptConfig: {},
  };
}
const clip = (n: number, extra: Record<string, unknown>) => ({
  id: `clip-${n}`,
  clipNumber: n,
  timeRange: `0:0${n} - 0:1${n}`,
  imagePrompt: `Wide shot of a harbour at dawn, clip ${n}, calm water and moored ships`,
  videoPrompt: `Slow push in over the harbour, clip ${n}`,
  narrationSegment: `Segmento ${n}`,
  imageReady: true,
  videoReady: true,
  reviewedForEditor: false,
  auditStatus: 'ok',
  auditReason: 'Sincronizado con el tramo de voz narrativa.',
  videoSavedFileName: `0${n}_Clip_Flow_1080p_harbour_4K.mp4`,
  ...extra,
});
const statusOf = (doc: any, n: number) => doc.clips.find((c: any) => c.clipNumber === n)?.videoAuditStatus;

test('clipReview.thePageMergeKeepsTheIdleOfTheAutomaticProduction', () => {
  // clip 1: regenerated by the production (discard overridden); clip 2: saved once; both left in 'idle'
  const stored = makeDoc(
    [
      clip(1, { videoAuditStatus: 'idle', videoAuditReason: '', videoAuditIssues: [], videoSavedAt: 500, videoDiscardOverriddenAt: 500 }),
      clip(2, { videoAuditStatus: 'idle', videoAuditReason: '', videoAuditIssues: [], videoSavedAt: 600 }),
    ],
    '2026-12-22T15:00:00.000Z'
  );
  // the page holds the very same copy: nothing may change (it used to come back «approved» for clip 1)
  const same = JSON.parse(JSON.stringify(stored));
  const [m1] = mergeDocumentariesLists([same], [stored]);
  assert.equal(statusOf(m1, 1), 'idle');
  assert.equal(statusOf(m1, 2), 'idle');
  // the page holds a copy where the flags alone were flipped: the echo does not win, in either order
  const echo = JSON.parse(JSON.stringify(stored));
  for (const c of echo.clips) c.videoAuditStatus = 'approved';
  const [m2] = mergeDocumentariesLists([echo], [stored]);
  assert.deepEqual([statusOf(m2, 1), statusOf(m2, 2)], ['idle', 'idle']);
  const [m3] = mergeDocumentariesLists([JSON.parse(JSON.stringify(stored))], [echo]);
  assert.deepEqual([statusOf(m3, 1), statusOf(m3, 2)], ['idle', 'idle']);
});

test('clipReview.thePageMergeKeepsRealApprovalsAndClearsStaleRejections', () => {
  const stored = makeDoc(
    [
      clip(1, { videoAuditStatus: 'idle', videoSavedAt: 500 }),
      clip(2, { videoAuditStatus: 'rejected', videoAuditReason: 'Mutación', auditStatus: 'mismatch', videoSavedAt: 100, videoSavedFileName: '' , videoReady: false, videoDiscardedAt: 150, discardedVideoFileName: '02_Clip_Flow_1080p_harbour_4K.mp4' }),
      clip(3, { videoAuditStatus: 'approved', videoSavedAt: 300 }),
    ],
    '2026-12-22T15:00:00.000Z'
  );
  const page = makeDoc(
    [
      // a video captured later on the page, approved by its own check
      clip(1, { videoAuditStatus: 'approved', videoSavedAt: 900, videoDiscardOverriddenAt: 900 }),
      // the regenerated video of a clip the other copy still shows as rejected
      clip(2, { videoAuditStatus: 'approved', videoSavedAt: 950, videoDiscardOverriddenAt: 950, recreated: true }),
      clip(3, { videoAuditStatus: 'approved', videoSavedAt: 300 }),
    ],
    '2026-12-22T15:05:00.000Z'
  );
  const [m] = mergeDocumentariesLists([page], [stored]);
  assert.deepEqual([statusOf(m, 1), statusOf(m, 2), statusOf(m, 3)], ['approved', 'approved', 'approved']);
});

test('clipReview.bothMergesUseTheSharedRule', () => {
  const root = path.resolve(process.cwd());
  for (const file of ['src/utils/cloudSync.ts', 'server.ts']) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(src, /const mergedVideoAuditStatus = mergeClipVideoReview\(c, o, \{\s*hasWinningFile: Boolean\(winningFile\),\s*rejectionSuperseded: isRejectionSuperseded,\s*\}\)\.status;/, `${file} must take the merged review from clipReview.ts`);
    assert.doesNotMatch(src, /const mergedVideoAuditStatus = isApprovedWithValidFile/, `${file} must not approve by itself`);
  }
});
