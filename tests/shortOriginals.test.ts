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
  repeatedRuns,
  buildOwnScenesOrder,
  markEditedShots,
  withOwnScenes,
  resolveViralOriginalTitle,
  trailerIssues,
  viralOriginalFolder,
  viralOriginalIssues,
  viralOriginalSec,
} from '../server/shortOriginals';
import { GeminiOrders } from '../server/geminiOrders';
import type { TrailerRecipe } from '../server/viralTrailer';
import { validateShortOnScreenTitle } from '../src/utils/viralTitle';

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
  assert.equal(phrase('AQUELLA madrugada el mar se retiro mas de un kilometro', narration), 'AQUELLA madrugada el mar se retiro mas de un kilometro');
  assert.equal(phrase('El mar se retiró más de un paso', narration), '', 'seven words in a row are not a sentence');
  const r = epic();
  r.lines[2].text = 'Entonces el mar se retiró más de un kilómetro y dejó todo a la vista';
  const found = trailerIssues(r, { ...quiet, narration });
  assert.deepEqual(found.map((i) => [i.code, i.stops]), [['frase', true]]);
  assert.match(found[0].text, /^La frase 3: repite la narración/);
  assert.match(trailerIssues(r, { ...quiet, otherShorts: narration })[0].text, /otro corto/);
});

test('sentences of different sources are never joined into one', () => {
  assert.equal(phrase('uno dos tres cuatro cinco seis siete ocho', ['uno dos tres cuatro', 'cinco seis siete ocho']), '');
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
  // (their days are in no source: told, never stopped)
  assert.deepEqual(trailerIssues(timeline, { ...quiet, voiceYears: [1883] }).map((x) => [x.code, x.stops]), [['fechas', false]]);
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

test('a date the narration does not name waits until it is checked, with its source; another date written there, again', () => {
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
  assert.deepEqual(trailerIssues(r, ctx).map((i) => [i.code, i.must, i.line]), [['fechas', true, 2]]);
  r.lines[1].dateOk = '1912';
  assert.equal(trailerIssues(r, ctx).length, 1, 'checked without a source is not checked');
  r.lines[1] = { ...r.lines[1], dateOk: undefined, dateSource: 'Archivo del Louvre, 1912' };
  assert.deepEqual(trailerIssues(r, ctx).map((i) => [i.code, i.stops, i.must]), [['fechas', true, true]]);
  r.lines[1].dateOk = r.lines[1].year;
  assert.deepEqual(trailerIssues(r, ctx), []);
  assert.equal(trailerIssues(r, { ...ctx, voiceYears: [] }).length, 3, 'a narration without years names none');
  r.lines[1].year = '1912-05';
  assert.equal(trailerIssues(r, ctx).length, 1);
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
  // (the scene that is not there is told, never stopped)
  assert.deepEqual(viralOriginalIssues(r, { narration: ['Otra cosa.'] }).map((i) => [i.code, i.stops]), [['escenas', false]]);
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
  assert.deepEqual(found.filter((i) => i.stops).map((i) => i.code).sort(), ['diseno', 'escenas', 'eslogan', 'frase']);
});

test('the viral order is one line, carries the clip, its subject and the rules, and its folder cannot be a path', () => {
  const order = buildViralOriginalOrder({
    clipId: 'viral-clip-1',
    token: 'V-abc123',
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

const phrase = (text: string, sources: string[]) => repeatedRuns([text], sources)[0]?.phrase || '';

test('a sentence of the documentary spread over two lines, or said in the closing one, is found', () => {
  const narration = ['Aquella madrugada el mar se retiró más de un kilómetro y nadie supo por qué.'];
  const runs = repeatedRuns(['Todo empezó cuando el mar se retiró', 'más de un kilómetro y nadie corrió'], narration);
  assert.deepEqual(runs.map((r) => [r.first, r.last]), [[0, 1]]);
  assert.equal(runs[0].phrase, 'el mar se retiró más de un kilómetro y nadie');
  assert.equal(repeatedRuns(['a', 'b', narration[0]], narration)[0].first, 2);
  assert.deepEqual(repeatedRuns(['el mar se retiró'], narration), []);
});

test('an edited scene has to be made again, unless the one there still serves', () => {
  const before = shots(3);
  const raw: any[] = JSON.parse(JSON.stringify(before));
  raw[0].image = 'A very different picture of the harbour';
  raw[1].motion = 'another movement';
  raw[1].sceneOk = true;
  const out = markEditedShots(normalizeOwnShots(raw), raw, before, 1798400000000);
  assert.deepEqual(out.map((s) => s.editedAt), [1798400000000, undefined, undefined]);
  // (saved again without touching it, it goes on being pending; and it cannot be taken away by leaving it out)
  const again = markEditedShots(normalizeOwnShots(out.map(({ editedAt, ...s }) => s)), [], out, 1798500000000);
  assert.equal(again[0].editedAt, 1798400000000);
});

test('new scenes for a script already written: its sentences stay and every line gets its own', () => {
  const recipe: any = { title: 'X', cards: [], lines: [{ text: 'uno', clips: [99], en: { text: 'one' } }, { text: 'dos', clips: [98] }, { text: 'cierre', clips: [] }] };
  const out = withOwnScenes(recipe, { shots: shots(5), lineClips: [[1, 2], [3]], burst: [4, 77], hero: [5] });
  assert.deepEqual(out.lines.map((l: any) => [l.text, l.clips]), [['uno', [1, 2]], ['dos', [3]], ['cierre', []]]);
  assert.deepEqual([out.burst, out.hero, out.lines[0].en], [[4], [5], { text: 'one' }]);
  assert.throws(() => withOwnScenes(recipe, { shots: shots(5), lineClips: [[1, 2]], hero: [5] }), /no casan/);
  const order = buildOwnScenesOrder({ token: 'S1-abc123', slot: 1, template: 'epic', docTitle: 'D', recipe: { ...recipe, lines: Array.from({ length: 9 }, (_, i) => ({ text: `frase ${i}`, clips: [] })) }, others: [], story: ['#1'] });
  assert.match(order, /exactly 45\)/);
  assert.match(order, /"order":"S1-abc123"/);
  assert.ok(!/\n/.test(order));
});

test('each answer goes to its order: late, repeated, replaced, without its mark or after a restart', () => {
  const g = new GeminiOrders();
  const t5 = g.ask('d', 'script', '5', 1000);
  const t1 = g.ask('d', 'script', '1', 2000);
  const late = g.match('d', t5.token, ['script'], () => true, 3000);
  assert.ok(late.is === 'waiting' && late.order.target === '5', 'the late one goes to its own trailer, not to the last asked');
  assert.equal(g.match('d', '', ['script'], () => true, 3000).is, 'ambiguous');
  const byKind = g.match('d', '', ['script'], (o) => o.target === '1', 3000);
  assert.ok(byKind.is === 'waiting' && byKind.order === t1);
  g.done(t5, 4000);
  assert.equal(g.match('d', t5.token, ['script']).is, 'answered');
  const newer = g.ask('d', 'scenes', '1', 5000);
  assert.equal(g.match('d', t1.token, ['script']).is, 'replaced');
  assert.equal(g.match('d', newer.token, ['scenes']).is, 'waiting');
  assert.notEqual(g.match('otro', newer.token, ['scenes']).is, 'waiting', 'never another documentary');
  const after = new GeminiOrders().match('d', t5.token, ['script']);
  assert.ok(after.is === 'restarted' && after.target === '5');
  assert.equal(new GeminiOrders().match('d', 'inventada', ['script']).is, 'unknown');
});

test('nothing copied and no slogan goes through, and a new script never falls back to the documentary', () => {
  const copied: TrailerRecipe = { ...epic(), originalAt: 5 };
  copied.lines[2].text = 'El mar se retiró más de un kilómetro y dejó los barcos';
  copied.title = 'Cada historia deja una huella';
  const found = trailerIssues(copied, { ...quiet, narration: ['El mar se retiró más de un kilómetro y dejó los barcos.'] }).filter((i) => i.stops);
  assert.deepEqual(found.map((i) => i.code).sort(), ['eslogan', 'frase']);
  assert.ok(found.every((i) => i.must));
  const emptied = trailerIssues({ ...epic(), shots: undefined, originalAt: 5 }, quiet);
  assert.deepEqual(emptied.map((i) => [i.code, i.must]), [['escenas', true]]);
});

test('a date, an hour or an amount said as the narration says it is not a copied sentence', () => {
  const said = ['El veintisiete de agosto de mil ochocientos ochenta y tres, a las diez cero dos de la mañana, la isla estalló. Más de treinta y seis mil personas no volvieron a casa.'];
  assert.equal(phrase('A las diez cero dos de la mañana, dos tercios del volcán se hundieron', said), '');
  assert.equal(phrase('El veintisiete de agosto de mil ochocientos ochenta y tres, un policía anotó un estruendo', said), '');
  assert.match(phrase('Aquella vez más de treinta y seis mil personas no volvieron a casa', said), /^más de treinta/);
  assert.match(phrase('a las diez cero dos de la mañana la isla estalló', said), /isla estalló$/);
  const en = ['On August twenty seventh, eighteen eighty three, at two minutes past ten in the morning, the island blew apart.'];
  assert.equal(phrase('On August twenty seventh, eighteen eighty three, a policeman logged a boom', en), '');
});

test('a mark of another order never goes in, and the scenes order says which script it was for', async () => {
  const { GeminiOrders } = await import('../server/geminiOrders');
  const orders = new GeminiOrders();
  const other = orders.ask('otro', 'script', '1');
  orders.ask('doc', 'script', '1');
  assert.equal(orders.match('doc', other.token, ['script']).is, 'elsewhere');
  const scenes = orders.ask('doc', 'scenes', '1', Date.now(), 'a1b2c3');
  assert.equal(orders.match('doc', scenes.token, ['script']).is, 'elsewhere');
  assert.match(scenes.token, /^S1-[a-f0-9]{4}a1b2c3$/);
  const restarted = new GeminiOrders().match('doc', scenes.token, ['scenes']);
  assert.deepEqual(restarted, { is: 'restarted', kind: 'scenes', target: '1', base: 'a1b2c3' });
  // after the server starts again, another documentary's mark still says it is not of this one
  for (const [token, kinds] of [[other.token, ['script']], [scenes.token, ['script']], [orders.ask('otro', 'viral', 'c1').token, ['viral']]] as const) {
    const fresh = new GeminiOrders();
    fresh.ask('doc', kinds[0], '1');
    assert.equal(fresh.match('doc', token, [...kinds]).is, 'elsewhere');
  }
});

test('a viral recipe tells the scenes it names and does not describe', async () => {
  const { normalizeViralOriginal, viralOriginalIssues } = await import('../server/shortOriginals');
  const raw = { title: 'T', hook: 'H', shots: [{ n: 1, image: 'a boat at dawn', motion: 'slow' }], lines: [{ text: 'Una frase nueva', clips: [1, 9] }] };
  const kept = normalizeViralOriginal(normalizeViralOriginal(raw as any, (x: string) => x) as any, (x: string) => x);
  assert.deepEqual(kept.lines[0].clips, [1]);
  assert.ok(viralOriginalIssues(kept, { narration: [] }).some((i) => !i.stops && /no describe: 9/.test(i.text)));
});

test('on-screen short titles strictly enforce <= 40 chars AND <= 2 lines at normal poster size (Raydel 01/01/2027 12:29 PM)', () => {
  // 1) Raydel's exact bad title (53 chars) MUST be rejected
  const badTsunami = validateShortOnScreenTitle('7:58 AM in Aceh: 1200 km Rupture Equal to 23000 Bombs');
  assert.equal(badTsunami.ok, false);
  assert.equal(badTsunami.reason, 'too_long');
  assert.match(badTsunami.error || '', /máximo es 40/);

  // 2) Clean short title (<= 40 chars, <= 2 lines) passes
  const goodShort = validateShortOnScreenTitle('7:58 AM in Aceh: 23,000 Bombs');
  assert.equal(goodShort.ok, true);
  assert.ok(goodShort.lines.length <= 2);

  // 3) Real wide poster fonts calibrated against FFmpeg renders (units * wf <= 29 -> >= ~80 px/line):
  // - "Tsunami 2004: 800 km/h" (archivo_black 2.308, 105 px) & "Mariel 1980: 100 millas" (stardos_stencil 1.991, 135 px) PASS
  // - Skeptic's 40-char "ALCATRAZ: THE ESCAPE THAT SHOCKED THE US" on archivo_black (65 px) & ruslan_display (57 px) REJECTED!
  const tsunamiArchivo = validateShortOnScreenTitle('Tsunami 2004: 800 km/h', { widthFactor: 2.308 });
  assert.equal(tsunamiArchivo.ok, true);
  assert.equal(tsunamiArchivo.lines.length, 2);
  const marielStencil = validateShortOnScreenTitle('Mariel 1980: 100 millas', { widthFactor: 1.991 });
  assert.equal(marielStencil.ok, true);
  assert.equal(marielStencil.lines.length, 2);
  const acehArchivo = validateShortOnScreenTitle('7:58 AM in Aceh: 23,000 Bombs', { widthFactor: 2.308 });
  assert.equal(acehArchivo.ok, true);
  const alcatrazTooSmall = validateShortOnScreenTitle('ALCATRAZ: THE ESCAPE THAT SHOCKED THE US', { widthFactor: 2.308 });
  assert.equal(alcatrazTooSmall.ok, false);
  assert.equal(alcatrazTooSmall.reason, 'line_too_wide');
  const alcatrazRuslan = validateShortOnScreenTitle('ALCATRAZ: THE ESCAPE THAT SHOCKED THE US', { widthFactor: 2.84 });
  assert.equal(alcatrazRuslan.ok, false);
  assert.equal(alcatrazRuslan.reason, 'line_too_wide');
  const alcatrazCondensed = validateShortOnScreenTitle('ALCATRAZ: THE ESCAPE THAT SHOCKED THE US', { widthFactor: 1.0 });
  assert.equal(alcatrazCondensed.ok, true);

  // 3b) Skeptic #1: indivisible wide single-line word / wide glyphs that overflow normal poster width are rejected
  const singleWideWord = validateShortOnScreenTitle('WWWWWWWWWWWWWWWWWWWWWWWWW');
  assert.equal(singleWideWord.ok, false);
  assert.equal(singleWideWord.reason, 'line_too_wide');
  const indivisibleLong = validateShortOnScreenTitle('SUPERLONGINDIVISIBLEWORD36CHARACTERS');
  assert.equal(indivisibleLong.ok, false);
  assert.equal(indivisibleLong.reason, 'line_too_wide');

  // 4) Prompt asks Gemini for <= 40 chars and <= 2 lines in BOTH Spanish and English
  const order = buildViralOriginalOrder({
    token: 't1',
    clipId: 'c1',
    docTitle: 'Tsunami 2004',
    topic: 'Aceh 2004',
    title: 'Aceh 2004',
    hook: 'The sea pulled back.',
    now: '',
    others: [],
    story: ['1: IMAGE: ocean | VOICE: wave'],
    wordRules: '',
  });
  assert.match(order, /at most 40 characters AND fitting on at most 2 lines/);

  // 5) viralOriginalIssues blocks on long Spanish OR English title (`stops: true, must: true`)
  const longViral = normalizeViralOriginal({
    title: '7:58 AM in Aceh: 1200 km Rupture Equal to 23000 Bombs',
    hook: 'A morning that changed the sea.',
    shots: shots(8),
    lines: Array.from({ length: 6 }, (_, i) => ({ text: words(`v${i}`, 32), clips: [i + 1] })),
    en: { title: '7:58 AM in Aceh: 1200 km Rupture Equal to 23000 Bombs', lines: Array.from({ length: 6 }, (_, i) => ({ text: words(`e${i}`, 32) })) },
  });
  const viralTitleErrs = viralOriginalIssues(longViral, { narration: [] }).filter((i) => i.code === 'titulo');
  assert.equal(viralTitleErrs.length, 2);
  assert.ok(viralTitleErrs.every((i) => i.stops && i.must));

  // 6) trailerIssues blocks new/original trailers with > 40-char title
  const longTrailer = epic();
  longTrailer.title = '7:58 AM IN ACEH: 1200 KM RUPTURE EQUAL TO 23000 BOMBS';
  const trailerTitleErrs = trailerIssues(longTrailer, { narration: [], minTotalSec: 60 }).filter((i) => i.code === 'titulo');
  assert.equal(trailerTitleErrs.length, 1);
  assert.equal(trailerTitleErrs[0].stops, true);
});

test('resolveViralOriginalTitle + viralOriginalIssues handle en.title, whitespace textsEn, missing EN, and >40 chars (Skeptic 0101-134552)', () => {
  // 1. Text-source recipe with title only in `en.title` (like #30 Mariel / #31 Alcatraz)
  assert.equal(
    resolveViralOriginalTitle({ title: 'Mariel 1980: 100 millas', en: { title: 'Mariel 1980: 100 Miles' } }, 'en'),
    'Mariel 1980: 100 Miles'
  );
  // 2. Whitespace-only textsEn.title falls back to trimmed en.title
  assert.equal(
    resolveViralOriginalTitle({ title: 'Alcatraz 1962', textsEn: { title: '   ' }, en: { title: '  Alcatraz 1962: Dummy Heads  ' } }, 'en'),
    'Alcatraz 1962: Dummy Heads'
  );
  // 3. Both EN titles empty/whitespace -> returns '' (NEVER falls back to Spanish in EN mode!)
  assert.equal(
    resolveViralOriginalTitle({ title: 'Solo en español', textsEn: { title: '   ' }, en: { title: '' } }, 'en'),
    ''
  );
  assert.equal(resolveViralOriginalTitle({ title: '  Solo en español  ' }, 'es'), 'Solo en español');

  // 4. 41-char title only in `en.title` is caught by viralOriginalIssues
  const fakeRecipe: any = {
    order: 1,
    clipId: 'c1',
    title: 'Mariel 1980',
    hook: 'Hook',
    shots: [{ n: 1, image: 'img', motion: 'mot' }],
    lines: [{ clips: [1], text: 'Una frase larga suficientemente extensa para durar bastante en pantalla y cumplir.' }],
    musicPrompt: 'cinematic',
    socialCaption: 'desc',
    hashtags: '#history',
    pinnedComment: 'comment',
    en: { title: 'A'.repeat(41) },
  };
  const issues = viralOriginalIssues(fakeRecipe, { narration: [] });
  assert.ok(issues.some((i) => i.code === 'titulo' && i.must === true));
});
