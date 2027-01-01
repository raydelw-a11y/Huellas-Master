import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveCreditGraphics, type ArchiveCreditSpec } from '../src/utils/viralGraphics';

test('archiveCreditGraphics delays source_credit on mixed AI + archive clip (V36 #181: archive starts at 4.0s)', () => {
  const credits = new Map<number, ArchiveCreditSpec>([
    [181, { text: 'Patrick Browne 1755 · Library of Congress', startOffsetSec: 4.0 }],
  ]);
  // Unsplit 8s clip at timeline 1438s..1446s (0..4s is AI, 4..8s is real archive map)
  const out = archiveCreditGraphics(
    [{ clipNumber: 181, start: 1438.0, end: 1446.0, trimStart: 0 }],
    credits
  );
  assert.equal(out.length, 1);
  // MUST NOT appear during the 0..4s AI portion!
  assert.ok(out[0].startSec >= 1442.0, `Expected startSec >= 1442.0, got ${out[0].startSec}`);
  assert.equal(out[0].startSec, 1442.25);
  assert.ok(out[0].startSec + out[0].durationSec <= 1446.0);
});

test('archiveCreditGraphics suppresses credit on AI-only split piece and shows it only on the archive split piece', () => {
  const credits = new Map<number, ArchiveCreditSpec>([
    [181, { text: 'Patrick Browne 1755 · Library of Congress', startOffsetSec: 4.0 }],
  ]);
  // Split into Part A (0..4s AI, trimStart=0) and Part B (4..8s archive, trimStart=4.0)
  const out = archiveCreditGraphics(
    [
      { clipNumber: 181, start: 100.0, end: 104.0, trimStart: 0 },
      { clipNumber: 181, start: 104.0, end: 108.0, trimStart: 4.0 },
    ],
    credits
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].startSec, 104.25);
  assert.ok(out[0].startSec + out[0].durationSec <= 108.0);
});

test('archiveCreditGraphics respects endOffsetSec (archive first, AI second) and preserves legacy string behavior', () => {
  const credits = new Map<number, ArchiveCreditSpec>([
    [50, { text: 'Archive First', endOffsetSec: 3.5 }],
    [60, 'Classic Pure Archive'],
  ]);
  const out = archiveCreditGraphics(
    [
      { clipNumber: 50, start: 10.0, end: 18.0, trimStart: 0 },
      { clipNumber: 60, start: 20.0, end: 28.0, trimStart: 0 },
    ],
    credits
  );
  assert.equal(out.length, 2);
  const c50 = out.find((g) => g.kind === 'source_credit' && g.clipNumber === 50)!;
  assert.equal(c50.startSec, 10.25);
  assert.ok(c50.startSec + c50.durationSec <= 13.5);
  const c60 = out.find((g) => g.kind === 'source_credit' && g.clipNumber === 60)!;
  assert.equal(c60.startSec, 20.4);
  assert.equal(c60.durationSec, 7.2);
});
