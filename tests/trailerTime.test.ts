// «Línea del tiempo» with months, days and times (12/23/2026): the dates are the place's own text, never a Date
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTrailerTime,
  parseTrailerTime,
  trailerTimeFromIndex,
  trailerTimeIndex,
  trailerTimeKey,
  trailerTimeLabels,
  trailerTimePoint,
  trailerTimesAreYears,
  trailerTimesProblem,
  trailerVoiceMoments,
} from '../src/utils/trailerTime';
import { planTimelineTrailer, type TrailerRecipe, type TrailerVoiceLine } from '../server/viralTrailer';

test('reads the five forms', () => {
  assert.deepEqual(trailerTimePoint('1912'), { precision: 'year', year: 1912, month: 1, day: 1, minute: 0 });
  assert.equal(trailerTimePoint('-480')?.year, -480);
  assert.equal(trailerTimePoint('480 A. C.')?.year, -480);
  assert.deepEqual(trailerTimePoint('1912-04'), { precision: 'month', year: 1912, month: 4, day: 1, minute: 0 });
  assert.deepEqual(trailerTimePoint('1912-04-14'), { precision: 'day', year: 1912, month: 4, day: 14, minute: 0 });
  assert.deepEqual(trailerTimePoint('1912-04-14 23:40'), { precision: 'minute', year: 1912, month: 4, day: 14, minute: 23 * 60 + 40 });
  assert.deepEqual(trailerTimePoint('1912-04-14T23:40'), trailerTimePoint('1912-04-14 23:40'));
  assert.equal(parseTrailerTime('HOY'), null);
  assert.equal(parseTrailerTime(''), null);
});

test('a badly written date is a clear warning, never a broken trailer', () => {
  for (const bad of ['1912-13', '1912-00', '1912-02-30', '1900-02-29', '1912-04-14 25:00', '1912-04-14 23:60', '25:00', '14/04/1912']) {
    const r = parseTrailerTime(bad);
    assert.ok(r && 'error' in r, `${bad} should be refused`);
    assert.match((r as { error: string }).error, new RegExp(bad.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')));
  }
  // 1912 and 2000 are leap years; 1900 is not
  assert.ok(trailerTimePoint('1912-02-29'));
  assert.ok(trailerTimePoint('2000-02-29'));
  assert.match(trailerTimesProblem(['1912', '1912-13']), /mes va del 01 al 12/);
  assert.match(trailerTimesProblem(['1912-04-14 23:40', '1912-04-14 23:40']), /no es posterior/);
  assert.match(trailerTimesProblem(['1912-04-15', '1912-04-14 23:40']), /no es posterior/);
  assert.equal(trailerTimesProblem(['1909', '1912-04-10', '1912-04-14 23:40', '1912-04-15 02:20']), '');
});

test('the time zone of the Mac never moves a date or a time', () => {
  const before = process.env.TZ;
  const seen: string[] = [];
  try {
    for (const tz of ['UTC', 'America/New_York', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kolkata']) {
      process.env.TZ = tz;
      const p = trailerTimePoint('1912-04-14 23:40')!;
      const back = trailerTimeFromIndex(trailerTimeIndex(p, 'minute'), 'minute');
      seen.push(
        JSON.stringify([
          back,
          trailerTimeKey(p),
          trailerTimeLabels(['1912-04-14 23:40'], 'es'),
          trailerTimeLabels(['1883-08-27 10:02'], 'en'),
        ])
      );
      assert.equal(back.day, 14);
      assert.equal(back.minute, 23 * 60 + 40);
    }
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
  assert.equal(new Set(seen).size, 1);
  assert.deepEqual(trailerTimeLabels(['1912-04-14 23:40'], 'es'), ['14 ABR · 23:40']);
});

test('crossing midnight: 23:40 then 02:20 of the next day', () => {
  const values = ['1909', '1912-04-10', '1912-04-14 23:40', '1912-04-15 02:20', 'HOY'];
  assert.deepEqual(trailerTimeLabels(values, 'es'), ['1909', '10 ABR 1912', '14 ABR · 23:40', '15 ABR · 02:20', 'HOY']);
  assert.deepEqual(trailerTimeLabels(values, 'en'), ['1909', 'APR 10, 1912', 'APR 14 · 11:40 PM', 'APR 15 · 2:20 AM', 'TODAY']);
  const a = trailerTimeIndex(trailerTimePoint('1912-04-14 23:40')!, 'minute');
  const b = trailerTimeIndex(trailerTimePoint('1912-04-15 02:20')!, 'minute');
  assert.equal(b - a, 160);
  assert.equal(formatTrailerTime(trailerTimeFromIndex(a + 20, 'minute'), 'es'), '00:00');
  assert.equal(formatTrailerTime(trailerTimeFromIndex(a + 20, 'minute'), 'en'), '12:00 AM');
  // Same day: a time says only the time
  assert.deepEqual(trailerTimeLabels(['1883-08-26 13:00', '1883-08-26 14:00', '1883-08-27 10:02'], 'es'), [
    '26 AGO · 13:00',
    '14:00',
    '27 AGO · 10:02',
  ]);
});

test('the narration\'s days and clock times, written in words', () => {
  const m = trailerVoiceMoments(
    'El veintiséis de agosto, a la una de la tarde, la ilusión se rompe. Todo es erradicado a las dos de la tarde. ' +
      'Hasta el amanecer del veintisiete de agosto los relojes marcan las nueve y cincuenta y cinco de la mañana. ' +
      'A las diez cero dos de la mañana, la realidad se fractura. El diez de abril de 1912 zarpa; la noche del catorce de abril. ' +
      'Las dos naves esperan. A las 23:40 todo cambia. A las doce de la noche no queda nadie.'
  );
  assert.deepEqual(m.days.sort(), ['10/4', '14/4', '26/8', '27/8']);
  assert.deepEqual(m.times.sort(), ['0:00', '10:02', '13:00', '14:00', '23:40', '9:55']);
});

test('the narration\'s months and the stretches told in words, each once', () => {
  const m = trailerVoiceMoments(
    'En agosto de 1911 desaparece el cuadro. Dos días después cierran el museo; al cabo de tres semanas detienen a un poeta. ' +
      'En diciembre, a los veintiocho meses, aparece en Florencia. En diciembre de 1913 vuelve. Pocos días después nadie habla de ello. ' +
      'El catorce de abril no cuenta como mes. Durante tres meses nadie dijo nada.'
  );
  assert.deepEqual(m.months.sort(), ['12/1913', '8/1911']);
  assert.deepEqual(m.spans.sort(), ['2 dias', '28 meses', '3 semanas']);
  assert.deepEqual(m.days, ['14/4']);
});

// A small script and voice, to lay a trailer out without the montage
const voiceOf = (n: number): TrailerVoiceLine[] => Array.from({ length: n }, () => ({ file: '', durSec: 3.2, words: [] }) as any);
const recipeOf = (years: Array<string | undefined>): TrailerRecipe =>
  ({
    template: 'timeline',
    title: 'PRUEBA',
    bpm: 100,
    lines: years.map((year, i) => ({ text: `Línea ${i + 1} de prueba con unas cuantas palabras.`, clips: [i * 3 + 1, i * 3 + 2, i * 3 + 3], ...(year ? { year } : {}) })),
    cards: [],
    burst: [40, 41, 42, 43],
    hero: [50],
    rush: [60, 61, 62, 63, 64, 65, 66, 67, 68, 69],
  }) as any;

test('a trailer told in days and hours: its marks, its counter in minutes across midnight and its English', () => {
  const tl = planTimelineTrailer(recipeOf(['1909', '1912-04-10', '1912-04-14 23:40', '1912-04-15 02:20', 'HOY', undefined]), voiceOf(6), {
    minTotalSec: 62,
  });
  const marks = (tl.years || []).filter((y) => y.kind !== 'step');
  assert.deepEqual(
    marks.map((y) => y.text),
    ['1909', '10 ABR 1912', '14 ABR · 23:40', '15 ABR · 02:20', 'HOY']
  );
  assert.deepEqual(
    marks.map((y) => y.textEn),
    ['1909', 'APR 10, 1912', 'APR 14 · 11:40 PM', 'APR 15 · 2:20 AM', 'TODAY']
  );
  const steps = (tl.years || []).filter((y) => y.kind === 'step');
  assert.ok(steps.length >= 2);
  // Every step a clock time between 23:40 and 02:20, always later than the one before (through midnight)
  const toMin = (s: string) => {
    const [h, m] = s.split(':').map(Number);
    return (h < 12 ? h + 24 : h) * 60 + m;
  };
  let last = toMin('23:40');
  for (const s of steps) {
    assert.match(s.text, /^\d\d:\d\d$/);
    assert.match(String(s.textEn), /^\d{1,2}:\d\d (AM|PM)$/);
    const v = toMin(s.text);
    assert.ok(v > last && v < toMin('02:20'), `${s.text} out of order`);
    last = v;
  }
  assert.ok(steps.some((s) => s.text.startsWith('00:') || s.text.startsWith('01:')));
});

test('a wrong date stops the montage with the reason, not a broken trailer', () => {
  assert.throws(() => planTimelineTrailer(recipeOf(['1909', '1912-13', '1912-04-14 23:40', '1912-04-15 02:20', 'HOY', undefined]), voiceOf(6)), /Fecha 2 del tráiler: «1912-13»/);
});

test('a classic trailer (plain years) gets no English labels and its counter counts years', () => {
  const values = ['1545', '1561', '1622', '1628', '1657', '1708', 'HOY'];
  assert.ok(trailerTimesAreYears(values));
  const tl = planTimelineTrailer(recipeOf([...values, undefined]), voiceOf(8), { minTotalSec: 62 });
  assert.ok((tl.years || []).every((y) => y.textEn === undefined));
  assert.ok((tl.years || []).filter((y) => y.kind === 'step').every((y) => /^\d{4}$/.test(y.text)));
});
