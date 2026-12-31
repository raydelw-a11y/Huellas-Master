import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveSubtitleCuesFromBeats } from '../server/formatSplitScreen';
import { checkCaptionVoiceDrift, loadAlignedVoiceWordsFromDir } from '../server/verticalQualityChecks';

test('deriveSubtitleCuesFromBeats: uses real aligned word timestamps instead of character-count interpolation', () => {
  // Beat spans 0..10s, but speaker pauses 3 seconds between chunk 1 (0.2..2.1s) and chunk 2 (5.4..9.6s).
  // Character-count division would put chunk 2 around ~4.5s (0.9s drift!); real alignment puts it at 5.4s!
  const cues = deriveSubtitleCuesFromBeats(
    [
      {
        beat: 1,
        line: 'Three thousand workers built the hull without harnesses or nets',
        startSec: 0,
        endSec: 10,
        voice: 'VOICE_A',
        words: [
          { word: 'Three', start: 0.2, end: 0.5 },
          { word: 'thousand', start: 0.5, end: 0.9 },
          { word: 'workers', start: 0.9, end: 1.3 },
          { word: 'built', start: 1.3, end: 1.6 },
          { word: 'the', start: 1.6, end: 1.8 },
          { word: 'hull', start: 1.8, end: 2.1 },
          { word: 'without', start: 5.4, end: 6.2 },
          { word: 'harnesses', start: 6.2, end: 7.4 },
          { word: 'or', start: 7.4, end: 8.0 },
          { word: 'nets', start: 8.0, end: 9.6 },
        ],
      },
    ],
    { maxWordsPerCue: 6 }
  );
  assert.equal(cues.length, 2);
  assert.equal(cues[0].startSec, 0.2);
  assert.equal(cues[0].endSec, 2.1);
  assert.equal(cues[1].startSec, 5.4, 'Chunk 2 MUST start at exact real voice start (5.4s), NOT character-interpolated ~5s');
  assert.equal(cues[1].endSec, 9.6);
});

test('checkCaptionVoiceDrift: flags >0.3s drift and passes tightly aligned subtitles (Raydel 12/31 10:22 AM)', () => {
  const voiceWords = [
    { word: 'She', start: 0.1, end: 0.3 },
    { word: 'wore', start: 0.3, end: 0.6 },
    { word: 'her', start: 0.6, end: 0.8 },
    { word: 'wedding', start: 0.8, end: 1.2 },
    { word: 'dress', start: 1.2, end: 1.6 },
    { word: 'into', start: 3.5, end: 3.9 },
    { word: 'the', start: 3.9, end: 4.1 },
    { word: 'freezing', start: 4.1, end: 4.6 },
    { word: 'water', start: 4.6, end: 5.1 },
  ];

  // Tightly aligned (drift <= 0.1s) -> clean pass!
  const good = checkCaptionVoiceDrift(
    [
      { text: 'She wore her wedding dress', t: 0.15 },
      { text: 'into the freezing water', t: 3.45 },
    ],
    voiceWords,
    { maxDriftSec: 0.3 }
  );
  assert.equal(good.ok, true);
  assert.equal(good.flagged, false);
  assert.equal(good.checkedCueCount, 2);
  assert.equal(good.warnings.length, 0);

  // Drifted by 0.8s (cue appears at 2.7s while voice says "into" at 3.5s) -> flagged!
  const bad = checkCaptionVoiceDrift(
    [
      { text: 'She wore her wedding dress', t: 0.15 },
      { text: 'into the freezing water', t: 2.7 },
    ],
    voiceWords,
    { maxDriftSec: 0.3 }
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.flagged, true);
  assert.equal(bad.driftedCount, 1);
  assert.ok(bad.maxObservedDriftSec >= 0.79);
  assert.equal(bad.warnings.length, 1);
  assert.match(bad.warnings[0], /desfase voz-subtítulos/i);

  // Skeptic R1 #1 & #5: string format "[0:12.5] Text" from vertical_caption_check.py + 1-letter leading word "I"
  const strWords = [
    { word: 'I', start: 12.1, end: 12.3 },
    { word: 'saw', start: 12.3, end: 12.6 },
    { word: 'the', start: 12.6, end: 12.8 },
    { word: 'ship', start: 12.8, end: 13.2 },
  ];
  const strDrift = checkCaptionVoiceDrift(['[0:12.9] I saw the ship'], strWords, { maxDriftSec: 0.3 });
  assert.equal(strDrift.checkedCueCount, 1);
  assert.equal(strDrift.flagged, true);
  assert.ok(strDrift.maxObservedDriftSec >= 0.79);

  // Skeptic R1 #1: zero matched cues MUST return skipped: true with explicit warning (never clean pass)
  const unmatched = checkCaptionVoiceDrift(['[0:02.0] Completely different words'], strWords, { maxDriftSec: 0.3 });
  assert.equal(unmatched.skipped, true);
  assert.equal(unmatched.checkedCueCount, 0);
  assert.equal(unmatched.warnings.length, 1);
  assert.match(unmatched.warnings[0], /sin comprobar/i);
});

test('Skeptic R3 #1 & #2: relative beat.words at t0=30 map to 30..34s, and loadAlignedVoiceWordsFromDir rejects stale/mismatched audioSha256', () => {
  const relCues = deriveSubtitleCuesFromBeats([
    {
      beat: 5,
      line: 'The icy water rose fast',
      startSec: 30,
      endSec: 35,
      voice: 'VOICE_A',
      words: [
        { word: 'The', start: 0.1, end: 0.4 },
        { word: 'icy', start: 0.4, end: 1.0 },
        { word: 'water', start: 1.0, end: 1.8 },
        { word: 'rose', start: 1.8, end: 2.5 },
        { word: 'fast', start: 2.5, end: 3.8 },
      ],
    },
  ]);
  assert.equal(relCues.length, 1);
  assert.equal(relCues[0].startSec, 30.1, 'Relative beat words MUST be shifted by t0=30');
  assert.equal(relCues[0].endSec, 33.8);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-align-sha-'));
  try {
    fs.mkdirSync(path.join(tmp, 'audio'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'audio', 'voice_align.json'),
      JSON.stringify({ audioSha256: 'aaaa1111', words: [{ word: 'old', start: 0.1, end: 0.5 }] }),
      'utf8'
    );
    // Different audioSha256 -> MUST reject old alignment!
    assert.equal(loadAlignedVoiceWordsFromDir(tmp, { expectedAudioSha256: 'bbbb2222' }).length, 0);
    // Matching audioSha256 -> accepted!
    assert.equal(loadAlignedVoiceWordsFromDir(tmp, { expectedAudioSha256: 'aaaa1111' }).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
