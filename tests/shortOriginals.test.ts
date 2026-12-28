// 12/28/2026: trailers are made only with new material (their own scenes, sentences and song), each kind keeping its
// design. What is asked, how the scenes arrive and what is said before mounting (server/shortOriginals.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPIC_MIN_CUTS,
  buildViralOriginalOrder,
  estimateTrailerPlan,
  hasSlogan,
  isOwnShotsFolder,
  isViralOriginalFolder,
  normalizeOwnShots,
  normalizeViralOriginal,
  otherShortsRule,
  ownShotsFolder,
  ownShotsRule,
  recipeSceneNumbers,
  repeatedPhrase,
  trailerIssues,
  viralOriginalFolder,
  viralOriginalIssues,
  viralOriginalSec,
} from '../server/shortOriginals';
import type { TrailerRecipe } from '../server/viralTrailer';

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const shots = (count: number) => range(1, count).map((n) => ({ n, image: `A cooper bends an oak stave over a small fire, scene ${n}`, motion: 'He leans on it; slow push-in', hasPeople: true }));
const words = (seed: string, n: number) => range(1, n).map((i) => `${seed}${String.fromCharCode(96 + i)}`).join(' ');

/** An epic as the order asks for it: 8 lines (3 3 4 4 4 5 5 2), a burst of 14 and its end card, plus the closing line. */
function epic(): TrailerRecipe {
  let next = 1;
  const take = (n: number) => {
    const out = range(next, n);
    next += n;
    return out;
  };
  const lines = [3, 3, 4, 4, 4, 5, 5, 2].map((n, i) => ({ text: words(`linea${i}`, 15), clips: take(n) }));
  const burst = take(14);
  const hero = take(1);
  return {
    template: 'epic',
    title: 'KRAKATOA: LA ISLA QUE DESAPARECIÓ',
    lines: [...lines, { text: 'Mira el documental completo.', clips: [] }],
    cards: [
      { afterLine: 1, text: 'JAVA · 1883' },
      { afterLine: 4, text: 'SIN AVISO' },
      { afterLine: 7, text: 'Y AÚN HOY' },
    ],
    burst,
    hero,
    shots: shots(next - 1),
    originalAt: 1,
  };
}

const quiet = { narration: ['Nada que ver con esto.'], minTotalSec: 62 };
const codes = (r: TrailerRecipe, ctx: any = quiet) => trailerIssues(r, ctx).map((i) => i.code);

test('an epic as the order asks for it has nothing wrong and passes the forty cuts', () => {
  const plan = estimateTrailerPlan(epic(), 62);
  assert.equal(plan.error, undefined);
  assert.ok(plan.cuts >= EPIC_MIN_CUTS, `${plan.cuts} cortes`);
  assert.ok(plan.totalSec >= 61.9, `${plan.totalSec} s`);
  assert.deepEqual(trailerIssues(epic(), quiet), []);
});

test('an epic without its burst, with few cuts or naming a scene it does not describe stops before mounting', () => {
  const noBurst = { ...epic(), burst: [] };
  assert.ok(codes(noBurst).includes('diseno'));
  const few = epic();
  few.lines = few.lines.map((l) => ({ ...l, clips: l.clips.slice(0, 1) }));
  few.burst = few.burst.slice(0, 10);
  assert.ok(codes(few).includes('cortes'), JSON.stringify(trailerIssues(few, quiet)));
  const lost = epic();
  lost.burst = [...lost.burst, 180];
  assert.ok(codes(lost).includes('escenas'));
});

test('a sentence of the documentary, or of another short, is found also with other accents, commas and capitals', () => {
  const narration = ['Aquella madrugada, el mar se retiró más de un kilómetro y dejó los barcos en seco. Nadie corrió.'];
  assert.equal(repeatedPhrase('AQUELLA madrugada el mar se retiro mas de un kilometro', narration), 'AQUELLA madrugada el mar se retiro mas de un kilometro');
  assert.equal(repeatedPhrase('El mar se retiró más de un paso', narration), '', 'seven words in a row are not a sentence');
  const r = epic();
  r.lines[2].text = 'Entonces el mar se retiró más de un kilómetro y dejó todo a la vista';
  const found = trailerIssues(r, { ...quiet, narration });
  assert.deepEqual(found.map((i) => [i.code, i.stops]), [['frase', true]]);
  assert.match(found[0].text, /^La frase 3 repite la narración/);
  assert.match(trailerIssues(r, { ...quiet, otherShorts: narration })[0].text, /otro corto/);
});

test('sentences of different sources are never joined into one', () => {
  assert.equal(repeatedPhrase('uno dos tres cuatro cinco seis siete ocho', ['uno dos tres cuatro', 'cinco seis siete ocho']), '');
});

test('the slogan is found in both languages, in the voice and in the texts, and nothing else is taken for it', () => {
  for (const t of ['Cada historia deja una huella.', 'Every story leaves a trace.', 'Here, we follow its trail.', 'En los próximos minutos sabrás…', 'Aquí, seguimos su rastro']) assert.ok(hasSlogan(t), t);
  for (const t of ['La huella de aquella noche sigue en la isla', 'The trail led to the harbour', 'Mira el documental completo.']) assert.equal(hasSlogan(t), false, t);
  const r = { ...epic(), socialCaption: 'Java, 1883. Cada historia deja una huella.' };
  assert.deepEqual(codes(r), ['eslogan']);
});

test('a script from before is only told that it uses the documentary: it is never stopped', () => {
  const { shots: _s, originalAt: _o, ...old } = epic();
  old.lines = old.lines.map((l, i) => (i === 0 ? { ...l, text: 'Cada historia deja una huella y el mar se retiró más de un kilómetro' } : l));
  const found = trailerIssues(old as TrailerRecipe, { ...quiet, narration: ['el mar se retiró más de un kilómetro'] });
  assert.ok(found.some((i) => i.code === 'documental'));
  assert.equal(found.some((i) => i.stops), false);
});

test('the timeline needs its run of years and its short burst; the mystery its black cards', () => {
  const lines = [
    { text: words('a', 12), clips: [1, 2, 3], year: '1883-05' },
    { text: words('b', 12), clips: [4, 5, 6], year: '1883-08-26' },
    { text: words('c', 12), clips: [7, 8, 9], year: '1883-08-27' },
    { text: words('d', 10), clips: [10, 11, 12], year: '1883-08-27 10:02' },
    { text: words('e', 12), clips: [13, 14, 15], year: 'HOY' },
    { text: 'Mira el documental completo.', clips: [] },
  ];
  const timeline: TrailerRecipe = { template: 'timeline', title: 'KRAKATOA: LA CUENTA', lines, cards: [], rush: range(16, 10), burst: range(26, 6), hero: [32], shots: shots(32), originalAt: 1 };
  assert.deepEqual(trailerIssues(timeline, quiet), []);
  assert.ok(codes({ ...timeline, rush: [] }).includes('diseno'));
  assert.ok(codes({ ...timeline, burst: [26, 27] }).includes('diseno'));
  const mystery: TrailerRecipe = {
    template: 'mystery',
    title: 'KRAKATOA: EL SONIDO',
    lines: [...range(0, 6).map((i) => ({ text: words(`m${i}`, i === 0 ? 14 : 8), clips: range(1 + i * 3, 3) })), { text: 'Mira el documental completo.', clips: [] }],
    cards: range(1, 4).map((n) => ({ afterLine: n, text: `PISTA ${n}` })),
    burst: [],
    hero: [19],
    shots: shots(19),
    originalAt: 1,
  };
  assert.deepEqual(trailerIssues(mystery, quiet), []);
  assert.deepEqual(codes({ ...mystery, cards: [] }), ['diseno']);
});

test('a date with its source waits for the user, whatever else is asked; one without a source is only told', () => {
  const lines = ['1911', '1912', '1913', '1914'].map((year, i) => ({ text: words(`f${i}`, 12), clips: range(1 + i * 3, 3), year }));
  const r: TrailerRecipe = {
    template: 'timeline',
    title: 'LOUVRE: EL VACÍO',
    lines: [...lines, { text: words('h', 12), clips: [13, 14, 15], year: 'HOY' }, { text: 'Mira el documental completo.', clips: [] }],
    cards: [],
    rush: range(16, 10),
    burst: range(26, 6),
    hero: [32],
    shots: shots(32),
    originalAt: 1,
  };
  const ctx = { ...quiet, voiceYears: [1911, 1913, 1914] };
  assert.deepEqual(trailerIssues(r, ctx).map((i) => [i.code, i.stops]), [['fechas', false]]);
  r.lines[1] = { ...r.lines[1], dateSource: 'Archivo del Louvre, 1912' };
  assert.deepEqual(trailerIssues(r, ctx).map((i) => [i.code, i.stops, i.must]), [['fechas', true, true]]);
  r.lines[1].dateOk = true;
  assert.deepEqual(trailerIssues(r, ctx), []);
});

test('the scenes arrive cleaned: one per number, in order, and a scene without its picture is not one', () => {
  const got = normalizeOwnShots([
    { n: 2, image: '  A lighthouse   keeper climbs\nthe iron stairs ', motion: 'up', hasPeople: 'true' },
    { n: 1, image: 'An empty pier under heavy ash, ropes swaying' },
    { n: 2, image: 'Another picture with a number already taken' },
    { n: 3, image: '' },
    { n: 0, image: 'A picture with no number of its own' },
    null,
  ]);
  assert.deepEqual(got, [
    { n: 1, image: 'An empty pier under heavy ash, ropes swaying', motion: '', hasPeople: false },
    { n: 2, image: 'A lighthouse keeper climbs the iron stairs', motion: 'up', hasPeople: true },
  ]);
  assert.deepEqual(normalizeOwnShots(undefined), []);
});

test('the folder of the scenes is only ever one of ours: no path can be put in its place', () => {
  assert.equal(ownShotsFolder(1, 1798400000000), 'Trailer1_Escenas_1798400000000');
  assert.ok(isOwnShotsFolder(ownShotsFolder(5, 1798400000000)));
  for (const bad of ['../05_Clips_Video', 'Trailer1_Escenas_1/../..', 'Trailer3_POV', '', null]) assert.equal(isOwnShotsFolder(bad), false, String(bad));
});

test('the numbers a script needs are all of its lists, once each', () => {
  assert.deepEqual(recipeSceneNumbers({ lines: [{ text: '', clips: [3, 1] }], burst: [5, 3], rush: [4], hero: [2] }), [1, 2, 3, 4, 5]);
});

test('the order: every kind asks for its own scenes in one line, and the other shorts are named', () => {
  for (const t of ['epic', 'timeline', 'mystery'] as const) {
    const rule = ownShotsRule(t);
    assert.match(rule, /"shots"/);
    assert.match(rule, /9:16/);
    assert.ok(!/[\n|]/.test(rule), t);
  }
  assert.match(ownShotsRule('mystery'), /dark/);
  const others = otherShortsRule([{ name: 'Trailer 4 (mystery)', title: 'EL "SONIDO" | IMPOSIBLE', hook: 'Un ruido\ndio la vuelta', shots: ['A barometer needle jumps'] }]);
  assert.match(others, /EL 'SONIDO' ' IMPOSIBLE/);
  assert.match(others, /barometer/);
  assert.ok(!/[\n|]/.test(others));
  assert.equal(otherShortsRule([]), '');
});

/** A viral recipe as Gemini sends it: 14 sentences of 13 words, 28 scenes, and the English apart. */
const viralRaw = () => ({
  clipId: 'c1',
  title: 'El faro que siguió encendido',
  hook: 'Nadie quedó para apagarlo',
  shots: shots(28),
  lines: range(0, 14).map((i) => ({ text: words(`v${i}`, 13), clips: [i * 2 + 1, i * 2 + 2, 99] })),
  musicPrompt: 'Sparse gamelan',
  socialCaption: 'Java, 1883.',
  hashtags: '#FaroPerdido',
  pinnedComment: '🌊 ¿Te habrías quedado?',
  en: { title: 'The light that stayed on', lines: range(0, 14).map((i) => ({ text: words(`w${i}`, 13) })), socialCaption: 'Java, 1883.' },
});

test('a viral recipe: its English joins each sentence, unknown scenes fall out and it lasts more than a minute', () => {
  const r = normalizeViralOriginal(viralRaw());
  assert.equal(r.lines.length, 14);
  assert.deepEqual(r.lines[0].clips, [1, 2]);
  assert.equal(r.lines[13].en?.text, words('w13', 13));
  assert.equal(r.textsEn?.title, 'The light that stayed on');
  assert.ok(viralOriginalSec(r) >= 62, `${viralOriginalSec(r)} s`);
  assert.deepEqual(viralOriginalIssues(r, { narration: ['Otra cosa.'] }), []);
  // (saved and read again, it is the same)
  const saved = JSON.parse(JSON.stringify(r));
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeViralOriginal(saved))), saved);
});

test('a viral recipe that is short, repeats the documentary, carries the slogan or leaves a sentence bare is told', () => {
  const raw = viralRaw();
  raw.lines = raw.lines.slice(0, 6);
  raw.lines[1].text = 'Y entonces el mar se retiró más de un kilómetro sin hacer ruido';
  raw.lines[2].clips = [];
  raw.socialCaption = 'Cada historia deja una huella.';
  const found = viralOriginalIssues(normalizeViralOriginal(raw), { narration: ['El mar se retiró más de un kilómetro.'] });
  assert.deepEqual(found.map((i) => i.code).sort(), ['diseno', 'escenas', 'eslogan', 'frase']);
});

test('the viral order is one line, carries the clip, its subject and the rules, and its folder cannot be a path', () => {
  const order = buildViralOriginalOrder({
    clipId: 'viral-clip-1',
    docTitle: 'Krakatoa',
    topic: '',
    title: 'El "faro" | encendido',
    hook: 'Nadie\nquedó',
    now: 'El farero subió.',
    story: ['#1 IMAGE: x // VOICE: y'],
    others: [],
    wordRules: 'Regla\nde | palabras',
  });
  assert.ok(!/\n/.test(order));
  assert.match(order, /"clipId":"viral-clip-1"/);
  assert.match(order, /El 'faro' ' encendido/);
  assert.match(order, /NEW MATERIAL ONLY/);
  assert.match(order, /9:16/);
  assert.ok(isViralOriginalFolder(viralOriginalFolder(1798400000000)));
  assert.equal(isViralOriginalFolder('../05_Clips_Video'), false);
});
