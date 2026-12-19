// The music rises to -16 dB under the closing call to the audience ("Let us know in the comments…"), in the
// editor and in the export alike (user request 12/18/2026).
// Run: npx tsx --test tests/closingMusic.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOSING_CALL_MAX_BEFORE_END_SEC,
  CLOSING_CALL_PHRASES,
  CLOSING_MUSIC_RAMP_SEC,
  CLOSING_MUSIC_VOLUME_PCT,
  DEFAULT_MUSIC_VOLUME_PCT,
  closingMusicPct,
  musicBlockVolumeFilter,
  volumePctToDb,
} from '../src/utils/audioMix';
import { findClosingCallSec } from '../src/utils/docGraphics';

/** Evaluates an FFmpeg `volume='…':eval=frame` expression at block second t (if / lt and arithmetic only). */
function evalVolume(filter: string, t: number): number {
  const m = /^volume='(.+)':eval=frame$/.exec(filter);
  const expr = m ? m[1] : filter.replace(/^volume=/, '');
  const js = expr.replace(/\bif\(/g, 'iff(').replace(/\blt\(/g, 'ltf(').replace(/\bmax\(/g, 'Math.max(');
  // eslint-disable-next-line no-new-func
  return Function('t', 'iff', 'ltf', `return ${js};`)(t, (c: number, a: number, b: number) => (c ? a : b), (a: number, b: number) => (a < b ? 1 : 0));
}

test('the closing level is -16 dB', () => {
  assert.ok(Math.abs(volumePctToDb(CLOSING_MUSIC_VOLUME_PCT) - -16) < 0.01);
});

test('editor: the music fades up from the first word of the call and stays at -16 dB', () => {
  const base = DEFAULT_MUSIC_VOLUME_PCT;
  const s = 1354.8;
  assert.equal(closingMusicPct(base, s - 5, s), base);
  assert.equal(closingMusicPct(base, s, s), base);
  const mid = closingMusicPct(base, s + CLOSING_MUSIC_RAMP_SEC / 2, s);
  assert.ok(mid > base && mid < CLOSING_MUSIC_VOLUME_PCT);
  assert.ok(Math.abs(closingMusicPct(base, s + CLOSING_MUSIC_RAMP_SEC, s) - CLOSING_MUSIC_VOLUME_PCT) < 1e-9);
  assert.ok(Math.abs(closingMusicPct(base, s + 60, s) - CLOSING_MUSIC_VOLUME_PCT) < 1e-9);
  // Without a call, with the song set louder by hand, or muted: as it was
  assert.equal(closingMusicPct(base, s + 10, null), base);
  assert.equal(closingMusicPct(30, s + 10, s), 30);
  assert.equal(closingMusicPct(0, s + 10, s), 0);
});

test('export: the same curve, on the song block clock', () => {
  const B = DEFAULT_MUSIC_VOLUME_PCT / 100;
  const C = CLOSING_MUSIC_VOLUME_PCT / 100;
  const blockStart = 1200;
  const s = 1354.8;
  const f = musicBlockVolumeFilter(B, null, { volume: C, rampStartSec: s - blockStart, rampEndSec: s + CLOSING_MUSIC_RAMP_SEC - blockStart });
  for (const tl of [1250, s, s + 1, s + 2, s + 3, s + 30]) {
    const expected = closingMusicPct(DEFAULT_MUSIC_VOLUME_PCT, tl, s) / 100;
    assert.ok(Math.abs(evalVolume(f, tl - blockStart) - expected) < 2e-4, `t=${tl}`);
  }
  // A song that starts after the call is already at -16 dB, from its very first moment
  const late = musicBlockVolumeFilter(B, null, { volume: C, rampStartSec: -20, rampEndSec: -17 });
  for (const t of [0, 0.05, 5]) assert.ok(Math.abs(evalVolume(late, t) - C) < 1e-4, `t=${t}`);
  // A song that starts in the middle of the fade takes the curve from where it is (same as the editor)
  const midStart = s + 1.5;
  const mid = musicBlockVolumeFilter(B, null, { volume: C, rampStartSec: s - midStart, rampEndSec: s + CLOSING_MUSIC_RAMP_SEC - midStart });
  for (const tl of [midStart, midStart + 0.5, midStart + 1.4, midStart + 10]) {
    const expected = closingMusicPct(DEFAULT_MUSIC_VOLUME_PCT, tl, s) / 100;
    assert.ok(Math.abs(evalVolume(mid, tl - midStart) - expected) < 2e-4, `t=${tl}`);
  }
  // A song silenced by hand stays silent
  assert.equal(musicBlockVolumeFilter(0, { volume: 0.5, rampStartSec: 1, rampEndSec: 4 }, { volume: C, rampStartSec: 10, rampEndSec: 13 }), 'volume=0.0000');
  // No ramps: a plain level, as before
  assert.equal(musicBlockVolumeFilter(B, null, null), `volume=${B.toFixed(4)}`);
});

test('export: the Clip 1 rise is written exactly as before, and both rises live together', () => {
  const B = 0.12589;
  const P = 0.5;
  const a = 6.2;
  const b = 9.2;
  const x = `((t-${a.toFixed(3)})/${(b - a).toFixed(3)})`;
  const before = `volume='if(lt(t,${a.toFixed(3)}),${P.toFixed(4)},if(lt(t,${b.toFixed(3)}),${P.toFixed(4)}+(${B.toFixed(4)}-${P.toFixed(4)})*${x}*${x}*(3-2*${x}),${B.toFixed(4)}))':eval=frame`;
  assert.equal(musicBlockVolumeFilter(B, { volume: P, rampStartSec: a, rampEndSec: b }, null), before);
  const both = musicBlockVolumeFilter(B, { volume: P, rampStartSec: a, rampEndSec: b }, { volume: 0.15849, rampStartSec: 100, rampEndSec: 103 });
  assert.ok(Math.abs(evalVolume(both, 1) - P) < 1e-4);
  assert.ok(Math.abs(evalVolume(both, 50) - B) < 1e-4);
  assert.ok(Math.abs(evalVolume(both, 200) - 0.15849) < 1e-4);
  // A very short documentary where the two rises meet: never a drop, the louder one wins
  const overlap = musicBlockVolumeFilter(B, { volume: P, rampStartSec: a, rampEndSec: b }, { volume: 0.15849, rampStartSec: 7, rampEndSec: 10 });
  assert.ok(evalVolume(overlap, 7.01) > 0.4);
  assert.ok(Math.abs(evalVolume(overlap, 20) - 0.15849) < 1e-4);
});

const cap = (start: number, text: string) => {
  const words = text.split(' ');
  const step = 0.35;
  return { start, end: start + words.length * step, text, wordStarts: words.map((_, i) => Number((start + i * step).toFixed(3))) };
};

test('the call is found near the end of the narration, in English and in Spanish', () => {
  const en = [
    cap(10, 'In 1715 a fleet left Havana.'),
    cap(1354.8, 'Let us know in the comments which part'),
    cap(1358, 'of the story surprised you most.'),
    cap(1370, 'Every story leaves a trace. Here, we follow its trail.'),
  ];
  assert.equal(findClosingCallSec(en, CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), 1354.8);
  const es = [cap(10, 'En 1715 una flota salió de La Habana.'), cap(800, 'Déjanos saber en los comentarios qué parte'), cap(812, 'Cada historia deja una huella.')];
  assert.equal(findClosingCallSec(es, CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), 800);
});

test('Spanish without accents, other wordings, and a call split across two subtitles', () => {
  const noAccents = [cap(10, 'Hola.'), cap(500, 'Dejanos saber en los comentarios que te parecio.'), cap(510, 'Cada historia deja una huella.')];
  assert.equal(findClosingCallSec(noAccents, CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), 500);
  const dinos = [cap(10, 'Hola.'), cap(500, 'Dinos en los comentarios qué te pareció.'), cap(510, 'Cada historia deja una huella.')];
  assert.equal(findClosingCallSec(dinos, CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), 500);
  const split = [cap(10, 'In 1715.'), cap(900, 'So, let us know'), cap(901.05, 'in the comments what you think.'), cap(905, 'Every story leaves a trace.')];
  assert.equal(findClosingCallSec(split, CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), 900.35);
});

test('a call in the middle of the documentary, or none at all, moves nothing', () => {
  const mid = [cap(300, 'Let us know in the comments if you knew this.'), cap(1000, 'The story goes on.'), cap(1300, 'Every story leaves a trace.')];
  assert.equal(findClosingCallSec(mid, CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), null);
  assert.equal(findClosingCallSec([cap(5, 'Nothing to see here at all.')], CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), null);
  assert.equal(findClosingCallSec([], CLOSING_CALL_PHRASES, CLOSING_CALL_MAX_BEFORE_END_SEC), null);
});
