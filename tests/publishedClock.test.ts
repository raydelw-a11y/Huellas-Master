// The YouTube chapters and length of a documentary with a gancho (Etapa 9): the times of the published video.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { formatPublishedTime, publishedClockOf } from '../src/utils/publishedClock';
import { INTRO_PLACEMENT_HOOK } from '../src/utils/hookBlock';

// (the page's module brings its pictures with it)
register('./sync/assetStubHooks.mjs', import.meta.url);
const { buildStagePromptText } = await import('../src/utils/cloudSync');

const clip = (n: number, timeRange: string, narrationSegment: string) => ({ id: `c${n}`, clipNumber: n, timeRange, narrationSegment, imagePrompt: '', videoPrompt: '' });
const doc = (cfg: Record<string, unknown>): any => ({
  id: 'd', title: 'Piratas', topic: 'Piratas', targetDurationSeconds: 3085, confirmedFinalDuration: '51:25', voiceoverScript: 'x',
  references: [], sunoTracks: [], audioTracks: [{ duration: 3085.45 }],
  clips: [clip(1, '00:08 - 00:08', '(00:08 - 00:08 Sin Voz Narrativa)'), clip(2, '00:08 - 00:16', '1720, Negril Point'), clip(3, '51:26 - 51:33', 'Every story leaves a trace')],
  promptConfig: { UBICACION_INTRO_MARCA: INTRO_PLACEMENT_HOOK, MOSTRAR_INTRO: false, MOSTRAR_OUTRO: false, ...cfg },
});
const guide = (d: any) => {
  const p = String(buildStagePromptText(111, d));
  return { p, lines: p.split('\n').filter((l) => /^\d+:\d\d(:\d\d)? -> /.test(l)), final: /Confirmed Final Duration: (\S+)/.exec(p)?.[1] };
};

test('the chapters and the length are those of the published video: with its gancho, without the hidden Intro', () => {
  const g = guide(doc({ GANCHO_DURACION_SEG: '50' }));
  assert.equal(g.final, '52:15');
  assert.deepEqual(g.lines.map((l) => l.slice(0, 5)), ['00:00', '00:50', '52:08']);
  assert.match(g.lines[0], /opening hook trailer/);
  assert.match(g.lines[1], /Negril Point/);
  // nothing is left for Gemini to add up
  assert.doesNotMatch(g.p, /\bADD \d+ seconds|SUBTRACT 8 seconds|about 45 seconds/);
});

test('with the Intro and the Outro on air, their seconds count', () => {
  const g = guide(doc({ GANCHO_DURACION_SEG: '50', MOSTRAR_INTRO: true, MOSTRAR_OUTRO: true }));
  assert.equal(g.final, '52:31');
  assert.deepEqual(g.lines.map((l) => l.slice(0, 5)), ['00:00', '00:58', '52:16']);
});

test('a gancho that is switched off adds nothing', () => {
  const g = guide(doc({ GANCHO_DURACION_SEG: '50', MOSTRAR_GANCHO: false }));
  assert.equal(g.final, '51:25');
  assert.deepEqual(g.lines.map((l) => l.slice(0, 5)), ['00:00', '51:18']);
});

test('a documentary changed to Opción C that keeps its Clip 1 in the table starts at its Clip 2', () => {
  const d = doc({ GANCHO_DURACION_SEG: '50' });
  d.clips[0].timeRange = '00:08 - 00:16';
  d.clips[1].timeRange = '00:16 - 00:24';
  const g = guide(d);
  assert.equal(g.lines[1].slice(0, 5), '00:50');
  assert.equal(g.final, '52:07');
});

test('the gancho counts for the rule of the videos of more than 8 minutes', () => {
  const d = doc({ GANCHO_DURACION_SEG: '50' });
  d.confirmedFinalDuration = '07:40';
  assert.match(String(buildStagePromptText(115, d)), /exceeds 8 minutes/);
});

test('while the length of the gancho is not known, the order still explains it', () => {
  assert.equal(publishedClockOf(doc({})), null);
  const g = guide(doc({}));
  assert.match(g.p, /about 45 seconds/);
  assert.match(g.p, /SUBTRACT 8 seconds/);
});

test('a documentary without a gancho keeps its own times', () => {
  const d = doc({ UBICACION_INTRO_MARCA: 'INTRO_INICIO_00', MOSTRAR_INTRO: true, GANCHO_DURACION_SEG: '50' });
  assert.equal(publishedClockOf(d), null);
  const g = guide(d);
  assert.equal(g.final, '51:25');
  assert.deepEqual(g.lines.map((l) => l.slice(0, 5)), ['00:08', '00:08', '51:26']);
});

test('from an hour on, the times carry the hour', () => {
  assert.equal(formatPublishedTime(3599.6), '1:00:00');
  assert.equal(formatPublishedTime(3725), '1:02:05');
  assert.equal(formatPublishedTime(49.6), '00:50');
});
