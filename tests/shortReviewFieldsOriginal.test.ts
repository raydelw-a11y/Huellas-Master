import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { viralQuestionFields } from '../server/shortReviewFields';

test('viralQuestionFields uses 0-repetition original recipe title/script when reviewing mounted original video (never legacy 1:1 doc excerpt)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-sr-orig-'));
  try {
    const docId = 'doc-tsunami';
    const clipId = 'vc-1798055084881-3';
    fs.mkdirSync(path.join(dir, 'saved'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'originals', docId), { recursive: true });

    // Legacy 1:1 saved clip from documentary (40.3–142.0 s)
    fs.writeFileSync(
      path.join(dir, 'saved', `${docId}.json`),
      JSON.stringify({
        clips: [
          {
            id: clipId,
            lang: 'en',
            title: '7:58 AM: The Quake Equal to 23 Thousand Atomic Bombs',
            hookBannerText: '7:58 AM: THE QUAKE EQUAL TO 23 THOUSAND ATOMIC BOMBS',
            startSec: 40.3,
            endSec: 142.0,
            words: [
              { word: 'Old', start: 40.5, end: 41.0 },
              { word: 'documentary', start: 41.1, end: 41.8 },
              { word: 'narration', start: 41.9, end: 42.5 },
              { word: 'from', start: 42.6, end: 43.0 },
              { word: 'the', start: 43.1, end: 43.4 },
              { word: 'original', start: 43.5, end: 44.0 },
              { word: 'video', start: 44.1, end: 44.5 },
            ],
          },
        ],
      })
    );

    const origFileName = 'Ep_07_Viral_Clip_01_7_58_AM_in_Aceh_Nuevo_EN_2.mp4';
    fs.writeFileSync(
      path.join(dir, 'originals', docId, `${clipId}.json`),
      JSON.stringify({
        clipId,
        at: 1798664582190,
        recipe: {
          title: '7:58 AM en Aceh',
          lines: [
            { text: 'Línea uno en español.', en: { text: 'At seven fifty-eight in the morning, the seabed ruptured off Sumatra.' } },
            { text: 'Línea dos en español.', en: { text: 'No warning ever reached the shore.' } },
          ],
        },
        video: {
          fileName: origFileName,
          title: '7:58 AM in Aceh: 1200 km Rupture',
          lang: 'en',
          recipeAt: 1798664582190,
        },
      })
    );

    // 1) Reviewing the mounted original video -> MUST use original title & script, ZERO legacy START_SEC/END_SEC!
    const origQ = viralQuestionFields(
      { viralDir: dir, docTitleOf: () => 'Tsunami 2004' },
      { id: clipId, docId, lang: 'en', file: `/tmp/${origFileName}` }
    );
    assert.equal(origQ.title, '7:58 AM in Aceh: 1200 km Rupture');
    assert.equal(origQ.fields.HOOK_BANNER_TITLE, '7:58 AM in Aceh: 1200 km Rupture');
    assert.equal(
      origQ.fields.EXPECTED_TRANSCRIPT,
      'At seven fifty-eight in the morning, the seabed ruptured off Sumatra. No warning ever reached the shore.'
    );
    assert.equal(origQ.fields.LAST_WORDS, 'warning ever reached the shore.');
    assert.equal(origQ.fields.START_SEC, undefined);
    assert.equal(origQ.fields.END_SEC, undefined);

    // 2) Reviewing an older 1:1 file name -> keeps legacy saved clip behavior untouched!
    const legacyQ = viralQuestionFields(
      { viralDir: dir, docTitleOf: () => 'Tsunami 2004' },
      { id: clipId, docId, lang: 'en', file: '/tmp/Ep_07_Viral_Clip_01_Legacy.mp4' }
    );
    assert.equal(legacyQ.title, '7:58 AM: The Quake Equal to 23 Thousand Atomic Bombs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
