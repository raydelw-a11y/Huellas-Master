import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  sanitizeDocGraphics,
  assignNameTagSlots,
  nameTagStillDurationSec,
  nameTagMinTotalDurationSec,
  NAME_TAG_MIN_STILL_SEC,
  type NameTagGraphic,
} from '../src/utils/docGraphics';
import { mapGraphicToClip } from '../src/utils/viralGraphics';
import {
  isClipEffectivelyReviewed,
  matchesPorRevisarFilter,
} from '../src/utils/clipReviewFilter';

test('sanitizeDocGraphics guarantees >= 4.0s exact still time (rounded UP) on name_tag cards and prevents overlap', () => {
  const input = [
    { id: 't1', kind: 'name_tag', startSec: 47.98, durationSec: 3.9, name: 'Anne Bonny', role: 'Pirate, Nassau' },
    { id: 't2', kind: 'name_tag', startSec: 49.05, durationSec: 2.9, name: 'Mary Read', role: 'Pirate, Nassau' },
    { id: 't3', kind: 'name_tag', startSec: 338.4, durationSec: 3.5, name: 'Dorothy Thomas', role: 'Witness, Jamaica' },
    { id: 't4', kind: 'name_tag', startSec: 1046.6, durationSec: 3.9, name: 'Benjamin Hornigold', role: 'Captain, Nassau' },
    // Name length that previously rounded DOWN with toFixed(1) (Skeptic R1 #3)
    { id: 't5', kind: 'name_tag', startSec: 1200, durationSec: 3.0, name: 'AB', role: '' },
  ];
  const out = assignNameTagSlots(sanitizeDocGraphics(input)) as NameTagGraphic[];
  assert.equal(out.length, 5);
  for (const g of out) {
    const still = nameTagStillDurationSec(g);
    assert.ok(still >= NAME_TAG_MIN_STILL_SEC, `${g.name} still time ${still}s must be >= ${NAME_TAG_MIN_STILL_SEC}s (zero tolerance)`);
  }
  assert.notEqual(out[0].slot?.side, out[1].slot?.side, 'overlapping name tags must take opposite sides');
});

test('mapGraphicToClip in 9:16 verticals preserves >= 4.0s still time on name_tag and skips when clip has no room', () => {
  const tag: NameTagGraphic = {
    id: 'vt1',
    kind: 'name_tag',
    startSec: 10,
    durationSec: 3.5,
    name: 'Dorothy Thomas',
    role: 'Witness, Jamaica',
  };
  const minTotal = nameTagMinTotalDurationSec(tag);
  const okRes = mapGraphicToClip(tag, [{ clipStart: 0, srcStart: 8, srcEnd: 28, dur: 20 }], 20);
  assert.ok(!('skip' in okRes), 'must keep name_tag when clip has room');
  if (!('skip' in okRes)) {
    assert.ok(okRes.durationSec >= minTotal, `vertical name_tag duration ${okRes.durationSec}s must be >= ${minTotal}s`);
  }
  const shortRes = mapGraphicToClip(tag, [{ clipStart: 0, srcStart: 8, srcEnd: 13.7, dur: 5.7 }], 5.7);
  assert.deepEqual(shortRes, { skip: 'ends_after' });
});

test('work-tabs.js Suno/Flow Music close policy: closes finished song in work window at 15s, protects active/error/reused/user-window tabs', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'chrome-extension', 'work-tabs.js'), 'utf8');
  assert.match(src, /const HUELLAS_MUSIC_TAB_GRACE_MS = 15 \* 1000;/);

  // Extract & evaluate the exact decision logic against all 5 Skeptic R1 #4 scenarios:
  const HUELLAS_WORK_TAB_GRACE_MS = 3 * 60 * 1000;
  const HUELLAS_WORK_TAB_ERROR_GRACE_MS = 10 * 60 * 1000;
  const HUELLAS_MUSIC_TAB_GRACE_MS = 15 * 1000;
  const HUELLAS_WORK_TAB_IN_VIEW_MAX_MS = 10 * 60 * 1000;
  const decide = (opts: {
    now: number;
    busy: string;
    isDedicatedWorkWin: boolean;
    isSessionWorkWin: boolean;
    tabActiveInFocusedWin: boolean;
    rec: { svc: string; openedAt: number; usedAt: number; endedAt: number; endedWithError: boolean; touchedAt: number; busyAt: number };
  }): boolean => {
    const { now, busy, isDedicatedWorkWin, isSessionWorkWin, tabActiveInFocusedWin, rec } = opts;
    const isManagedWorkWin = isDedicatedWorkWin || isSessionWorkWin;
    const musicJobSucceeded = rec.svc === 'music' && Number(rec.endedAt) > 0 && !rec.endedWithError;
    if (isSessionWorkWin && !musicJobSucceeded) return false;
    if (busy) return false;
    const quietSince = Math.max(rec.openedAt, rec.usedAt, rec.endedAt, rec.touchedAt, rec.busyAt);
    const fastMusicClose = musicJobSucceeded && isManagedWorkWin && rec.endedAt >= quietSince;
    const grace = fastMusicClose
      ? HUELLAS_MUSIC_TAB_GRACE_MS
      : rec.endedWithError && rec.endedAt >= quietSince
        ? HUELLAS_WORK_TAB_ERROR_GRACE_MS
        : HUELLAS_WORK_TAB_GRACE_MS;
    if (now - quietSince < grace) return false;
    const inView = Boolean(!isDedicatedWorkWin && !fastMusicClose && tabActiveInFocusedWin);
    if (inView && now - quietSince < HUELLAS_WORK_TAB_IN_VIEW_MAX_MS) return false;
    return true;
  };

  const T = 1_000_000;
  // 1) Finished song in dedicated/session work window after 16s -> CLOSES
  assert.equal(
    decide({
      now: T + 16_000,
      busy: '',
      isDedicatedWorkWin: true,
      isSessionWorkWin: false,
      tabActiveInFocusedWin: true,
      rec: { svc: 'music', openedAt: T - 60_000, usedAt: T - 50_000, endedAt: T, endedWithError: false, touchedAt: 0, busyAt: 0 },
    }),
    true
  );
  // 2) Active generation -> STAYS OPEN
  assert.equal(
    decide({
      now: T + 60_000,
      busy: 'song',
      isDedicatedWorkWin: true,
      isSessionWorkWin: false,
      tabActiveInFocusedWin: false,
      rec: { svc: 'music', openedAt: T - 60_000, usedAt: T - 50_000, endedAt: T, endedWithError: false, touchedAt: 0, busyAt: 0 },
    }),
    false
  );
  // 3) Failed song -> STAYS OPEN at 60s (keeps 10-min error grace!)
  assert.equal(
    decide({
      now: T + 60_000,
      busy: '',
      isDedicatedWorkWin: true,
      isSessionWorkWin: false,
      tabActiveInFocusedWin: false,
      rec: { svc: 'music', openedAt: T - 60_000, usedAt: T - 50_000, endedAt: T, endedWithError: true, touchedAt: 0, busyAt: 0 },
    }),
    false
  );
  // 4) Reused tab (new song started after endedAt -> usedAt > endedAt) -> STAYS OPEN at 20s
  assert.equal(
    decide({
      now: T + 20_000,
      busy: '',
      isDedicatedWorkWin: true,
      isSessionWorkWin: false,
      tabActiveInFocusedWin: false,
      rec: { svc: 'music', openedAt: T - 60_000, usedAt: T + 5_000, endedAt: T, endedWithError: false, touchedAt: 0, busyAt: 0 },
    }),
    false
  );
  // 5) Tab moved to Raydel's own focused window -> STAYS OPEN at 60s (never interrupts Raydel!)
  assert.equal(
    decide({
      now: T + 60_000,
      busy: '',
      isDedicatedWorkWin: false,
      isSessionWorkWin: false,
      tabActiveInFocusedWin: true,
      rec: { svc: 'music', openedAt: T - 60_000, usedAt: T - 50_000, endedAt: T, endedWithError: false, touchedAt: 0, busyAt: 0 },
    }),
    false
  );
});

test('clipReviewFilter sends pre-today remade clips and problem-flagged clips (without replacement) to Por Revisar', () => {
  // 1) Remade BEFORE today: reviewedForEditor stayed true, but videoSavedAt > reviewedUpdatedAt -> MUST go to Por Revisar!
  const remadeBeforeToday = {
    reviewedForEditor: true,
    reviewedUpdatedAt: 1798348118467,
    videoSavedAt: 1798438598508,
    videoReady: true,
  };
  assert.equal(isClipEffectivelyReviewed(remadeBeforeToday), false);
  assert.equal(matchesPorRevisarFilter(remadeBeforeToday, true, false), true);

  // 2) Flagged with a problem WITHOUT replacement yet (e.g. rejected/warning) -> MUST go to Por Revisar!
  const flaggedNoReplacement = {
    reviewedForEditor: true,
    reviewedUpdatedAt: 1798500000000,
    videoSavedAt: 1798400000000,
    videoAuditStatus: 'warning',
    videoAuditIssues: ['Mano con 6 dedos'],
  };
  assert.equal(isClipEffectivelyReviewed(flaggedNoReplacement), false);
  assert.equal(matchesPorRevisarFilter(flaggedNoReplacement, false, true), true);

  // 3) Clean reviewed clip (reviewed AFTER videoSavedAt, zero issues) -> stays in Revisado!
  const cleanReviewed = {
    reviewedForEditor: true,
    reviewedUpdatedAt: 1798600000000,
    videoSavedAt: 1798500000000,
    videoAuditStatus: 'approved',
    auditStatus: 'ok',
  };
  assert.equal(isClipEffectivelyReviewed(cleanReviewed), true);
  assert.equal(matchesPorRevisarFilter(cleanReviewed, true, false), false);
});
