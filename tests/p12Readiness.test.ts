import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  countForeignQuarantineFiles,
  countRecentConflictFiles,
  evaluateP12Readiness,
  P12_STAGE_A_SOAK_DAYS,
  P12_STAGE_B_SOAK_DAYS,
  readConflictFilesStrict,
  type P12ReadinessInput,
} from '../server/docStore/p12Readiness';
import type { SyncFlags } from '../server/docStore/flags';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2027, 0, 20, 12, 0, 0);

const ALL_FLAGS_ON: SyncFlags = {
  docStore: 'on',
  storeWrites: 'on',
  clientOps: 'on',
  githubMode: 'canonical',
  agentFullPut: 'enforce',
};

function cleanInput(overrides: Partial<P12ReadinessInput> = {}): P12ReadinessInput {
  return {
    nowMs: NOW,
    storeOn: true,
    outcome: 'on',
    flags: ALL_FLAGS_ON,
    p7Active: true,
    p8Active: true,
    p9Active: true,
    p10Active: true,
    stageASoakStartedAtMs: NOW - 15 * DAY_MS,
    stageBSoakStartedAtMs: NOW - 15 * DAY_MS,
    lastLegacyPutAtMs: null,
    legacyPutCountInWindow: 0,
    recentConflictFilesStageA: 0,
    recentConflictFilesStageB: 0,
    foreignQuarantineCount: 0,
    ...overrides,
  };
}

test('evaluateP12Readiness fails closed when soak has not started or P07-P10 remain dormant', () => {
  const report = evaluateP12Readiness(
    cleanInput({
      p7Active: false,
      p8Active: false,
      p9Active: false,
      p10Active: false,
      stageASoakStartedAtMs: null,
      stageBSoakStartedAtMs: null,
    })
  );
  assert.equal(report.dormant, true);
  assert.equal(report.overallReady, false);
  assert.equal(report.stageA.ready, false);
  assert.equal(report.stageB.ready, false);
  assert.equal(report.stageA.soakDaysRequired, P12_STAGE_A_SOAK_DAYS);
  assert.equal(report.stageB.soakDaysRequired, P12_STAGE_B_SOAK_DAYS);
  assert.ok(report.stageB.blockers.some((b) => b.includes('P07')));
  assert.ok(report.stageB.blockers.some((b) => b.includes('P10')));
});

test('evaluateP12Readiness enforces independent 7-day Stage A and 14-day Stage B soak windows', () => {
  // 6.9 days on both: both blocked
  const at69 = evaluateP12Readiness(
    cleanInput({ stageASoakStartedAtMs: NOW - 6.9 * DAY_MS, stageBSoakStartedAtMs: NOW - 6.9 * DAY_MS })
  );
  assert.equal(at69.stageA.ready, false);
  assert.equal(at69.stageB.ready, false);

  // Stage A at 15 days, P07–P10 activated only 1 day ago (Skeptic #2): Stage A ready, Stage B still waits 13 days!
  const recentP7P10 = evaluateP12Readiness(
    cleanInput({ stageASoakStartedAtMs: NOW - 15 * DAY_MS, stageBSoakStartedAtMs: NOW - 1 * DAY_MS })
  );
  assert.equal(recentP7P10.stageA.ready, true);
  assert.equal(recentP7P10.stageB.ready, false);
  assert.equal(recentP7P10.stageB.remainingDays, 13);
  assert.equal(recentP7P10.overallReady, false);

  // Both at >=14 days clean with all phases active: both ready
  const at14 = evaluateP12Readiness(
    cleanInput({ stageASoakStartedAtMs: NOW - 14 * DAY_MS, stageBSoakStartedAtMs: NOW - 14 * DAY_MS })
  );
  assert.equal(at14.stageA.ready, true);
  assert.equal(at14.stageB.ready, true);
  assert.equal(at14.overallReady, true);
});

test('evaluateP12Readiness blocks on paused writes, unreadable conflicts, legacy PUT, quarantine, or future clock', () => {
  // Paused storeWrites (Skeptic #2): blocks both stages
  const paused = evaluateP12Readiness(cleanInput({ flags: { ...ALL_FLAGS_ON, storeWrites: 'paused' } }));
  assert.equal(paused.stageA.ready, false);
  assert.equal(paused.stageB.ready, false);
  assert.ok(paused.stageA.blockers.some((b) => b.includes('storeWrites')));

  // Unreadable conflict directory (-1 from countRecentConflictFiles(null, ...), Skeptic #1): blocks both stages
  const unreadableConflicts = evaluateP12Readiness(
    cleanInput({
      recentConflictFilesStageA: countRecentConflictFiles(null, NOW, 7),
      recentConflictFilesStageB: countRecentConflictFiles(null, NOW, 14),
    })
  );
  assert.equal(unreadableConflicts.stageA.ready, false);
  assert.equal(unreadableConflicts.stageB.ready, false);

  // Legacy PUT 2 days ago resets effective soak window
  const withLegacyPut = evaluateP12Readiness(cleanInput({ lastLegacyPutAtMs: NOW - 2 * DAY_MS }));
  assert.equal(withLegacyPut.stageA.ready, false);
  assert.equal(withLegacyPut.stageB.ready, false);

  // Foreign quarantine file blocks both
  const withForeign = evaluateP12Readiness(cleanInput({ foreignQuarantineCount: 1 }));
  assert.equal(withForeign.stageA.ready, false);
  assert.equal(withForeign.stageB.ready, false);

  // Future-skewed soak start fails closed
  const futureClock = evaluateP12Readiness(
    cleanInput({ stageASoakStartedAtMs: NOW + DAY_MS, stageBSoakStartedAtMs: NOW + DAY_MS })
  );
  assert.equal(futureClock.stageA.ready, false);
  assert.equal(futureClock.stageB.ready, false);
});

test('readConflictFilesStrict, countRecentConflictFiles and countForeignQuarantineFiles fail closed accurately', () => {
  const files = [
    { day: '2027-01-19', bytes: 120 }, // 1 day ago (inside 7d and 14d)
    { day: '2027-01-10', bytes: 50 },  // 10 days ago (outside 7d, inside 14d)
    { day: '2027-01-01', bytes: 99 },  // 19 days ago (outside 14d)
    { day: '2027-01-18', bytes: 0 },   // empty file ignored
  ];
  assert.equal(countRecentConflictFiles(files, NOW, 7), 1);
  assert.equal(countRecentConflictFiles(files, NOW, 14), 2);
  assert.equal(countRecentConflictFiles(null, NOW, 7), -1);
  assert.equal(countRecentConflictFiles([{ day: 'bad-date', bytes: 10 }], NOW, 7), 1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-p12-'));
  try {
    // Missing dirs -> empty/0
    assert.deepEqual(readConflictFilesStrict(tmpDir), []);
    assert.equal(countForeignQuarantineFiles(tmpDir), 0);

    // Conflicts dir replaced by regular file (non-ENOENT error) -> null (fail-closed)
    fs.writeFileSync(path.join(tmpDir, 'conflicts'), 'not-a-dir');
    assert.equal(readConflictFilesStrict(tmpDir), null);

    // Foreign dir with hidden file vs real file
    fs.mkdirSync(path.join(tmpDir, 'foreign'));
    fs.writeFileSync(path.join(tmpDir, 'foreign', '.DS_Store'), '');
    assert.equal(countForeignQuarantineFiles(tmpDir), 0);
    fs.writeFileSync(path.join(tmpDir, 'foreign', 'rogue.json'), '{}');
    assert.equal(countForeignQuarantineFiles(tmpDir), 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
