import assert from 'node:assert/strict';
import test from 'node:test';
import { planViralOriginal } from '../server/viralOriginalCut';
import { buildTrailerFfmpeg, TRAILER_FPS } from '../server/viralTrailer';

const lines = (n: number, durSec: number) => [...Array(n)].map((_, i) => ({ clips: i % 3 === 2 ? [2 * i + 1] : [2 * i + 1, 2 * i + 2], durSec }));
const near = (a: number, b: number, d = 1e-6) => assert.ok(Math.abs(a - b) <= d, `${a} ≠ ${b}`);

test('every sentence is heard whole over its own scenes, one after another and with no hole in the picture', () => {
  const given = lines(14, 4.87);
  const { timeline, voice } = planViralOriginal(given, 62);
  assert.deepEqual(timeline.segments.map((s) => (s.type === 'shot' ? s.clip : 0)), given.flatMap((l) => l.clips));
  let at = 0;
  for (const seg of timeline.segments) {
    near(seg.startSec, at);
    near(seg.durSec * TRAILER_FPS, Math.round(seg.durSec * TRAILER_FPS));
    at += seg.durSec;
  }
  near(at, timeline.totalSec);
  voice.forEach((v, i) => {
    const mine = timeline.segments.filter((s) => s.type === 'shot' && given[i].clips.includes(s.clip));
    assert.ok(v.startSec >= mine[0].startSec - 1e-6 && v.startSec + v.durSec <= mine[mine.length - 1].startSec + mine[mine.length - 1].durSec + 1e-6);
  });
  assert.ok(voice[0].startSec <= 0.1);
});

test('a short voice gets longer breaths, never past what sounds natural', () => {
  assert.ok(planViralOriginal(lines(14, 3.9), 62).timeline.totalSec >= 62);
  const { voice } = planViralOriginal(lines(14, 2), 62);
  assert.ok(voice[1].startSec - (voice[0].startSec + 2) < 0.8);
});

test('a sentence without a scene goes on over the one before; the first one needs its own', () => {
  const { timeline } = planViralOriginal([{ clips: [1], durSec: 3 }, { clips: [], durSec: 3 }], 0);
  assert.equal(timeline.segments.length, 1);
  near(timeline.segments[0].durSec, timeline.totalSec);
  assert.throws(() => planViralOriginal([{ clips: [], durSec: 3 }], 0), /primera frase/);
});

test('the scenes of a viral clip keep their own colours and it does not end in black', () => {
  const { timeline } = planViralOriginal(lines(3, 3), 0);
  const sources = timeline.segments.map(() => ({ file: 'a.mp4', fromSec: 0, srcDurSec: 2, hasAudio: false, natGain: 0, focusX: 0.5, focusY: 0.5 }));
  const input = { outW: 1440, outH: 2560, timeline, sources, assFile: 'a.ass', fontsDir: 'f', endArt: [], voiceFile: 'v', sfxFile: 's', scoreFile: 'm', scoreGain: 1, sfxGain: 0, mixGainDb: 0 };
  assert.doesNotMatch(buildTrailerFfmpeg(input, false).graph, /lutyuv|eq=contrast|fade=t=out:st=[\d.]+:d=0\.45,format/);
  assert.match(buildTrailerFfmpeg({ ...input, timeline: { ...timeline, look: undefined } }, false).graph, /lutyuv.*eq=contrast.*fade=t=out:st=[\d.]+:d=0\.45,format/);
});
