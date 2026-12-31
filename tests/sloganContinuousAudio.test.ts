import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trimMusicSilencesExcludingRanges } from '../server/hookBlock';
import { buildMultiAudioPlan, excludeSloganRangesFromSilenceWindows } from '../server/formatMultiAudio';

test('hookBlock: trimMusicSilencesExcludingRanges never cuts or drops music over a slogan voice line', () => {
  const silences = [
    { id: 's1', fromSec: 10, toSec: 20, fadeSec: 1.8, dropDb: 20 },
    { id: 's2', fromSec: 30, toSec: 35, fadeSec: 1.8, dropDb: 20 },
  ];
  // Slogan spans 14..17 (middle of s1) and 29..36 (covers all of s2)
  const out = trimMusicSilencesExcludingRanges(silences, [
    { startSec: 14, endSec: 17 },
    { startSec: 29, endSec: 36 },
  ]);
  assert.equal(out.length, 2, 's1 splits around slogan (10..14 and 17..20), s2 is dropped completely');
  assert.equal(out[0].fromSec, 10);
  assert.equal(out[0].toSec, 14);
  assert.equal(out[1].fromSec, 17);
  assert.equal(out[1].toSec, 20);
});

test('formatMultiAudio: preserves muteVoice across original window while keeping music and SFX continuous during slogan', (t) => {
  const windows = [
    { startSec: 5, endSec: 15, muteMusic: true, muteSfx: true, muteVoice: true },
    { startSec: 20, endSec: 24, muteMusic: true, muteSfx: false, muteVoice: false },
  ];
  const out = excludeSloganRangesFromSilenceWindows(windows, [
    { startSec: 8, endSec: 12 },
    { startSec: 19.5, endSec: 24.5 },
  ]);
  const voiceOnly = out.filter((w) => w.muteVoice);
  const musicSfx = out.filter((w) => w.muteMusic || w.muteSfx);
  assert.equal(voiceOnly.length, 1, 'original muteVoice window must stay intact');
  assert.deepEqual([voiceOnly[0].startSec, voiceOnly[0].endSec], [5, 15]);
  assert.deepEqual(
    musicSfx.map((w) => [w.startSec, w.endSec]),
    [
      [5, 8],
      [12, 15],
    ]
  );

  // Integrated FFmpeg graph test via buildMultiAudioPlan (explicit sloganRanges takes priority over broader voice text)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-slogan-audio-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const voiceWav = path.join(tmpDir, 'voice.wav');
  const musicWav = path.join(tmpDir, 'music.wav');
  const sfxWav = path.join(tmpDir, 'sfx.wav');
  const outWav = path.join(tmpDir, 'out.wav');
  for (const f of [voiceWav, musicWav, sfxWav]) fs.writeFileSync(f, Buffer.alloc(64));

  const built = buildMultiAudioPlan(
    {
      totalDurationSec: 25,
      voiceSegments: [
        {
          id: 'v1',
          voiceId: 'narrator',
          startSec: 2,
          endSec: 18,
          audioPath: voiceWav,
          text: 'Historia completa. Cada historia deja una huella. Aquí seguimos su rastro.',
          gainDb: 0,
        },
      ],
      musicTracks: [{ id: 'm1', audioPath: musicWav, startSec: 0, endSec: 25, gainDb: -16 }],
      sfxEvents: [{ id: 'fx1', audioPath: sfxWav, atSec: 9, maxDurationSec: 2, gainDb: -8 }],
      silenceWindows: [{ startSec: 5, endSec: 15, muteMusic: true, muteSfx: true, muteVoice: true }],
      sloganRanges: [{ startSec: 8, endSec: 12 }],
      outputPath: outWav,
      allowShortForTest: true,
    },
    { allowedInputRoots: [tmpDir], allowedOutputRoots: [tmpDir] }
  );
  assert.equal(built.ok, true);
  if (built.ok) {
    const fc = built.plan.filterComplex;
    // voiceBus keeps the full 5..15 silence; musicBus & sfxBus carve out 8..12 so music & SFX keep playing under the slogan!
    assert.match(fc, /between\(t,5,15\)'\[voiceBus\]/);
    assert.match(fc, /between\(t,5,8\)\+between\(t,12,15\)'\[musicBus\]/);
    assert.match(fc, /between\(t,5,8\)\+between\(t,12,15\)'\[sfxBus\]/);
  }
});
