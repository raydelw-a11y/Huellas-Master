// Portals and camera turns by the minute (asked by the user, 12/24/2026: one of each every 8 minutes), and the super
// close-ups that came later (their words and their audit are in objectCloseUps.test.ts): how many, where each one goes,
// the order of Etapa 6 and its next batches (the page's and the extension's) and the audit. What a documentary without
// the first two settings gets is compared with the code from before them.
// Run: npx tsx --test tests/quotasByMinutes.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  PORTAL_SHOT_TYPES,
  auditStage6Prompts,
  buildShotDirectionClause,
  buildShotDirectionContinuationClause,
  getPortalShotQuota,
  sceneQuotasOf,
} from '../src/utils/shotCatalogue';
import { CAMERA_TURN_KINDS, asksForCameraTurns, cameraTurnOf } from '../src/utils/cameraTurns';
import {
  SCENE_INTERVAL_DEFAULT_MIN,
  SCENE_INTERVAL_MINIMUM,
  SCENE_INTERVAL_OPTIONS,
  SCENES_APART_CLIPS,
  pendingScenes,
  planScenes,
  quotaByMinutes,
  sceneIntervalChoices,
  sceneIntervalMin,
  scenesForBatch,
  turnsByKind,
  turnsInWords,
  type PlannedScene,
  type SpecialSceneKind,
} from '../src/utils/sceneQuotas';
import { isObjectCloseUp } from '../src/utils/objectCloseUps';
import { parseClipsFromRawText } from '../src/utils/smartParsers';

register('./sync/assetStubHooks.mjs', import.meta.url);
const { buildStagePromptText } = await import('../src/utils/cloudSync');

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

// ---------------------------------------------------------------------------------------------- the code from before
/**
 * main right before the settings. When a text that every documentary gets changes on purpose, move it to the commit that
 * changes it (and copy sceneQuotas.ts here too: the catalogue imports it from then on).
 */
const BEFORE = 'a8e5d7b46b49e3f5b4317ac3d741facaf717030c';
const before = (file: string) => execFileSync('git', ['show', `${BEFORE}:${file}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-cupos-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** The words of the camera turns have their own history (and their own tests): the old catalogue is given today's. */
const turnWords = (source: string) => {
  const from = source.indexOf('// ---------------------------------------------------------------- camera turns (12/24/2026)');
  const to = source.indexOf('/** Historical support shot types');
  assert.ok(from > 0 && to > from);
  return source.slice(from, to);
};
// (the word that drew a tripod of today in the scene left the recipe afterwards: the old one is given without it;
// and DOCUMENT's lighting text was updated on purpose by velas-dia 12/27/2026)
const OLD_DOC_CANDLE = 'a period letter, decree, ledger or open book on a desk by candlelight';
const NEW_DOC_DAYLIGHT = 'a period letter, decree, ledger or open book on a desk in natural window daylight with no lit candles (or by candle/oil lamp only when the scene explicitly specifies nighttime or a windowless interior)';
const oldCatalogueRaw = before('src/utils/shotCatalogue.ts').replaceAll('locked-off tripod shot', 'locked-off shot');
assert.equal(oldCatalogueRaw.split(OLD_DOC_CANDLE).length, 2, 'expected old DOCUMENT candlelight description');
const oldCatalogue = oldCatalogueRaw.replace(OLD_DOC_CANDLE, () => NEW_DOC_DAYLIGHT);
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
fs.writeFileSync(path.join(tmp, 'cameraTurns.ts'), before('src/utils/cameraTurns.ts'));
fs.writeFileSync(path.join(tmp, 'shotCatalogue.ts'), oldCatalogue.replace(turnWords(oldCatalogue), () => turnWords(read('src/utils/shotCatalogue.ts'))));
const old = await import(pathToFileURL(path.join(tmp, 'shotCatalogue.ts')).href);

// ---------------------------------------------------------------------------------------------- a documentary
const two = (n: number) => String(n).padStart(2, '0');
const mm = (sec: number) => `${two(Math.floor(sec / 60))}:${two(sec % 60)}`;
const EIGHT = { PORTALES_INTERVALO_MIN: '8', GIROS_INTERVALO_MIN: '8' };
/** … and the super close-ups */
const THREE = { ...EIGHT, ACERCAMIENTOS_INTERVALO_MIN: '8' };
const V2 = { CINEMA_DIRECTION_V2: 'SI', BROLL_ESTATICO_INTERVALO_MIN: '2', BROLL_REGULAR: '1', ARCHIVO_REAL_INTERVALO_MIN: '4' };
const V1 = { ...V2, CINEMA_DIRECTION_V2: '' };
/** The row that ends the slogan: Clip 05. */
const SLOGAN = 5;
function makeDoc(clips: number, promptConfig: Record<string, string>, more: Record<string, any> = {}): any {
  return {
    id: 'doc-faro', title: 'El faro', topic: 'El faro del fin del mundo', createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:00:00.000Z',
    historicalTime: '1840', historicalLocation: 'Bretaña', clipDurationMode: '8_SEGUNDOS', clip1SyncMode: 'VOZ_EN_CLIP_2', clip1DurationSeconds: 6,
    promptConfig, references: [], clips: [], rawClipsText: '',
    timelineFormattedText: Array.from({ length: clips - 1 }, (_, i) => {
      const words = i + 2 === SLOGAN ? 'Aquí, en Huellas de la Humanidad, seguimos sus rastros.' : `Frase número ${i + 2} de la historia del faro.`;
      return `${mm(8 + i * 8)} - ${mm(16 + i * 8)} ${words}`;
    }).join('\n'),
    ...more,
  };
}
const order = (doc: any, stage8StartClip?: number): string => buildStagePromptText(8, doc, undefined, stage8StartClip ? { stage8StartClip } : undefined);
const rowsMarked = (text: string, mark: RegExp) =>
  [...text.matchAll(/^Clip (\d+) \([^\n]*$/gm)].filter((m) => mark.test(m[0]) && /\[Stage 1 Flow Duration:/.test(m[0])).map((m) => Number(m[1]));
/** The plan as it is written in an order. */
const planIn = (text: string): PlannedScene[] =>
  [...text.matchAll(/^  (turn|portal|close-up) (\d+) of (\d+):(?: (QUARTER|HALF|FULL),)? between Clip (\d+) and Clip (\d+)$/gm)].map((m) => {
    assert.equal(Boolean(m[4]), m[1] === 'turn', m[0]);
    const kind = (m[4] || (m[1] === 'portal' ? 'PORTAL' : 'CLOSE_UP')) as SpecialSceneKind;
    return { kind, n: Number(m[2]), of: Number(m[3]), from: Number(m[5]), to: Number(m[6]) };
  });
const kindsOf = (plan: Array<{ kind: SpecialSceneKind }>) => plan.map((s) => s.kind);

// ---------------------------------------------------------------------------------------------- what Gemini writes
const DEGREES = { QUARTER: 'a quarter of a circle, 90 degrees,', HALF: 'half a circle, 180 degrees,', FULL: 'a full circle, 360 degrees,' };
const at = (n: number) => `${mm(n * 8 - 8)} - ${mm(n * 8)}`;
const plain = (n: number) =>
  `Image ${two(n)}: Create an image in 16-9 horizontal aspect ratio of an old stone lighthouse, view number ${n}, 35mm lens, no text.\nClip ${two(n)} (${at(n)}): Create a cinematic 8-second video showing a wide shot, slow dolly-in toward the lighthouse, no speech, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`;
const plate = (n: number) =>
  `Image ${two(n)}: Create an image of an antique brass sextant on a table, no text. [Time: ${at(n)}] [Duration: 8s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] [B-Roll: STATIC_ZOOM_IN] fix the name`;
const portalScene = (n: number, type: string) =>
  [
    ...['A', 'B'].map(
      (side) =>
        `Image ${two(n)}${side} [Engine: LAB2_VFX] [Portal: ${type}] [Time: ${at(n)}] [Duration: 8s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio of a rain-streaked window, side ${side}, no text. fix the name to Placa${side}_${two(n)}_create_an_image_in_16_9`
    ),
    `VFX ${two(n)} (${at(n)}) [Engine: LAB2_VFX] [Portal: ${type}] [Duration: 8s]: Steady 3D camera push through the wet glass from PlacaA_${two(n)} into PlacaB_${two(n)}.`,
  ].join('\n');
const turnScene = (n: number, kind: keyof typeof DEGREES) =>
  [
    `Image ${two(n)}: Create an image in 16-9 horizontal aspect ratio of a lighthouse keeper seen from the front on a terrace, 35mm lens, no text.`,
    `Image ${two(n)}_END [Frames: START_END] [Turn: ${kind}]: Create an image in 16-9 horizontal aspect ratio of the same keeper seen from where the turn takes the camera, 35mm lens, no text. fix the name to Final_${two(n)}_create_an_image_in_16_9`,
    `Clip ${two(n)} (${at(n)}): Create a cinematic 8-second video showing a full shot, the camera orbits ${DEGREES[kind]} around the keeper to the camera's right, while he hauls a rope, no speech, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`,
  ].join('\n');
const closeUpScene = (n: number) =>
  [
    `Image ${two(n)}: Create an image in 16-9 horizontal aspect ratio of one single bronze ship's bell of the 18th century resting on a stone floor, seen whole from the front, 50mm lens, no text.`,
    `Image ${two(n)}_END [Frames: START_END] [CloseUp: OBJECT]: Create an image in 16-9 horizontal aspect ratio of an exact magnified crop of the first frame centred on the rim of the SAME bell, only extremely close, so that this detail fills the whole frame, 100mm macro lens, no text. fix the name to Final_${two(n)}_create_an_image_in_16_9`,
    `Clip ${two(n)} (${at(n)}): Create a cinematic 8-second video showing an extreme close-up, one slow and steady push-in, the camera travels straight toward the rim of the bell until that detail fills the whole frame, nothing moves except the camera, no speech, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`,
  ].join('\n');
/** clip → kind of turn, type of portal, or CLOSE_UP */
type Special = Record<number, string>;
const scene = (n: number, what?: string) =>
  !what ? plain(n) : what === 'CLOSE_UP' ? closeUpScene(n) : what in DEGREES ? turnScene(n, what as keyof typeof DEGREES) : portalScene(n, what);
/** Clips `from`..`to` of a documentary as Gemini writes them (`still`: the rows of image only). */
const written = (from: number, to: number, special: Special = {}, still: number[] = []) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i)
    .map((n) => (!special[n] && still.includes(n) ? plate(n) : scene(n, special[n])))
    .join('\n\n');
/** Only its special scenes, which is what a next order looks at. */
const onlySpecial = (special: Special) => Object.keys(special).map((n) => scene(Number(n), special[Number(n)])).join('\n\n');
const clipsOf = (raw: string) => parseClipsFromRawText(raw, [], 6, 8, []);

// ============================================================================================== how many
test('one scene every so many minutes, never under the minimum, none under two minutes', () => {
  const both = (min: number, every = 8) => [quotaByMinutes(min * 60, every, 1), quotaByMinutes(min * 60, every, 3)];
  assert.deepEqual([10, 20, 30, 51, 60].map((min) => both(min)), [[1, 3], [3, 3], [4, 4], [6, 6], [8, 8]]);
  assert.deepEqual([[119, 1], [119, 3], [NaN, 3], [0, 3]].map(([sec, least]) => quotaByMinutes(sec, 8, least)), [0, 0, 0, 0]);
  assert.deepEqual([quotaByMinutes(120, 8, 1), quotaByMinutes(120, 8, 3)], [1, 3]);
  assert.deepEqual([both(51, 5), both(51, 15), both(51, Infinity)], [[10, 10], [3, 3], [1, 3]]);
});

test('what the setting says: nothing, the minimum, minutes, or something that is neither', () => {
  const every = (value?: string) => sceneIntervalMin(value === undefined ? {} : { GIROS_INTERVALO_MIN: value }, 'GIROS_INTERVALO_MIN');
  assert.deepEqual([every(), every(''), every('  '), sceneIntervalMin(undefined, 'GIROS_INTERVALO_MIN')], [null, null, null, null]);
  assert.deepEqual([every('8'), every('12'), every(' 5 '), every('0.2'), every('mucho')], [8, 12, 5, 1, 8]);
  assert.deepEqual([every(SCENE_INTERVAL_MINIMUM), every('minimo'), every('OFF'), every('0')], [Infinity, Infinity, Infinity, Infinity]);
  for (const option of SCENE_INTERVAL_OPTIONS) assert.ok(every(option), option);
  assert.ok(SCENE_INTERVAL_OPTIONS.includes(SCENE_INTERVAL_DEFAULT_MIN) && SCENE_INTERVAL_OPTIONS.includes(SCENE_INTERVAL_MINIMUM));
});

test('the turns are shared equally among the three kinds; the odd ones go to the quarter and then to the half', () => {
  const share = (n: number) => CAMERA_TURN_KINDS.map((k) => turnsByKind(n)[k]);
  assert.deepEqual([0, 3, 4, 5, 6, 8].map(share), [[0, 0, 0], [1, 1, 1], [2, 1, 1], [2, 2, 1], [2, 2, 2], [3, 3, 2]]);
  assert.equal(turnsInWords(4), '2 cuartos de vuelta, 1 media vuelta, 1 vuelta completa');
});

test('a documentary without the settings keeps the quotas it had; each setting only changes its own', () => {
  const quotas = (promptConfig: any, min: number, createdAt = '2026-12-25T10:00:00.000Z', v2 = true) => {
    const q = sceneQuotasOf({ createdAt, promptConfig }, v2, min * 60);
    return [q.portals, q.turns, q.byMinutes];
  };
  const OLD = '2026-12-20T10:00:00.000Z';
  for (const min of [1, 2, 5, 6, 14, 15, 24, 25, 51, 90]) {
    assert.deepEqual(quotas({}, min), [getPortalShotQuota(min * 60), min >= 2 ? 3 : 0, false]);
    assert.deepEqual(quotas({}, min, OLD), [old.getPortalShotQuota(min * 60), 0, false]);
  }
  assert.deepEqual(quotas(EIGHT, 51), [6, 6, true]);
  assert.deepEqual(quotas(EIGHT, 1.9), [0, 0, true]);
  assert.deepEqual(quotas({ PORTALES_INTERVALO_MIN: '5' }, 51), [10, 3, true]);
  assert.deepEqual(quotas({ PORTALES_INTERVALO_MIN: '5' }, 51, OLD), [10, 0, true]);
  assert.deepEqual(quotas({ GIROS_INTERVALO_MIN: '8' }, 51, OLD), [4, 6, true]);
  assert.deepEqual(quotas({ PORTALES_INTERVALO_MIN: 'MINIMO', GIROS_INTERVALO_MIN: 'MINIMO' }, 51), [1, 3, true]);
  // without Dirección V2 there are neither portals nor turns, whatever the settings say
  assert.deepEqual(quotas(EIGHT, 51, OLD, false), [0, 0, false]);
});

test('zero minutes or fewer is the minimum, not one scene a minute', () => {
  for (const value of ['0.0', '-3', '-0.5', '0 min']) assert.equal(sceneIntervalMin({ GIROS_INTERVALO_MIN: value }, 'GIROS_INTERVALO_MIN'), Infinity, value);
  const quotas = sceneQuotasOf({ promptConfig: { PORTALES_INTERVALO_MIN: '-3', GIROS_INTERVALO_MIN: '0.0' } }, true, 3064);
  assert.deepEqual([quotas.portals, quotas.turns], [1, 3]);
});

test('the selector shows each value as it works, and an older documentary can always go back to «como hasta ahora»', () => {
  const OLD = '2026-12-20T10:00:00.000Z';
  const NEW = '2026-12-25T10:00:00.000Z';
  const shows = (value: string | undefined, createdAt?: string) =>
    sceneIntervalChoices({ createdAt, promptConfig: value === undefined ? {} : { PORTALES_INTERVALO_MIN: value } }, 'PORTALES_INTERVALO_MIN');
  for (const createdAt of [OLD, undefined, 'ayer']) {
    for (const value of [undefined, '', '8', SCENE_INTERVAL_MINIMUM]) {
      assert.deepEqual(shows(value, createdAt), { value: value || '', options: ['', ...SCENE_INTERVAL_OPTIONS] });
    }
  }
  // going back is having no setting: the quotas and the whole order are the ones of before
  const none = makeDoc(383, V2, { createdAt: OLD });
  const back = makeDoc(383, { ...V2, PORTALES_INTERVALO_MIN: '', GIROS_INTERVALO_MIN: '' }, { createdAt: OLD });
  const quotas = sceneQuotasOf(back, true, 3064);
  assert.deepEqual([quotas.portals, quotas.turns, quotas.byMinutes], [4, 0, false]);
  assert.equal(order(back), order(none));
  // one that was born with the settings has nothing to go back to
  assert.deepEqual(shows('8', NEW), { value: '8', options: SCENE_INTERVAL_OPTIONS });
  assert.deepEqual(shows(undefined, NEW), { value: '', options: ['', ...SCENE_INTERVAL_OPTIONS] });
  // values that only the docs command writes
  for (const value of ['OFF', '0', '-3', ' minimo ']) assert.deepEqual(shows(value, NEW), { value: SCENE_INTERVAL_MINIMUM, options: SCENE_INTERVAL_OPTIONS }, value);
  assert.deepEqual(shows('mucho', NEW), { value: SCENE_INTERVAL_DEFAULT_MIN, options: SCENE_INTERVAL_OPTIONS });
  assert.deepEqual(shows('7', NEW), { value: '7', options: ['7', ...SCENE_INTERVAL_OPTIONS] });
  assert.deepEqual(shows('7', OLD).options, ['', '7', ...SCENE_INTERVAL_OPTIONS]);
  // and the page draws these ones
  const page = read('src/App.tsx');
  const selector = page.slice(page.indexOf('sceneIntervalChoices(activeDoc, setting.key)'), page.indexOf('En este documental: {setting.result}'));
  assert.match(selector, /^sceneIntervalChoices\(activeDoc, setting\.key\);[\s\S]*<select\s+value=\{value\}[\s\S]*\{options\.map\(\(opt\) => \(\s+<option key=\{opt\} value=\{opt\}>\s+\{opt === ''\s+\? 'Como hasta ahora'/);
});

test('an older documentary has its turns looked after once the user picks how often they come', () => {
  const doc = { createdAt: '2026-12-20T10:00:00.000Z', promptConfig: { GIROS_INTERVALO_MIN: '8' } };
  assert.equal(asksForCameraTurns(doc, true), true);
  assert.equal(asksForCameraTurns(doc, false), false);
  assert.equal(asksForCameraTurns({ ...doc, promptConfig: { PORTALES_INTERVALO_MIN: '8' } }, true), false);
  assert.equal(asksForCameraTurns({ ...doc, promptConfig: { GIROS_INTERVALO_MIN: ' ' } }, true), false);
});

test('every new documentary is born with one portal, one turn and one super close-up every 8 minutes, made by the page or by the server', () => {
  const all = /\[PORTALS_INTERVAL_KEY\]: SCENE_INTERVAL_DEFAULT_MIN,\s+\[CAMERA_TURNS_INTERVAL_KEY\]: SCENE_INTERVAL_DEFAULT_MIN,\s+\[CLOSE_UPS_INTERVAL_KEY\]: SCENE_INTERVAL_DEFAULT_MIN,/;
  const page = read('src/App.tsx');
  const made = page.slice(page.indexOf('const buildNewDocumentaryObject ='), page.indexOf("title: 'Nuevo Documental", page.indexOf('const buildNewDocumentaryObject =')) + 2500);
  assert.match(made, all);
  const server = read('server.ts');
  const route = server.slice(server.indexOf("app.post('/api/documentaries', "), server.indexOf("app.post('/api/documentaries', ") + 2500);
  assert.match(route, all);
  assert.equal(SCENE_INTERVAL_DEFAULT_MIN, '8');
  // … and its two audits (after an answer, and the one always in view) go by the quotas
  assert.equal(page.match(/sceneQuotas: sceneQuotasOf\(/g)?.length, 2);
});

test('one made by the server has the options of one made by the page, and with them its order asks for the portals and the turns', async () => {
  const known: Record<string, any> = Object.assign({}, ...(await Promise.all(['types', 'utils/archiveImages', 'utils/cameraTurns', 'utils/sceneQuotas'].map((m) => import(`../src/${m}`)))));
  // the object as it is written in the source, with the constants it names
  const constants = new Proxy({}, { has: (_, name) => /^[A-Z][A-Z0-9_]+$/.test(String(name)), get: (_, name) => known[String(name)] ?? String(name) });
  const optionsIn = (file: string, after: string, opening: string) => {
    const source = read(file);
    const from = source.indexOf(opening, source.indexOf(after)) + opening.length - 1;
    const indent = source.slice(0, from).split('\n').pop()!.match(/^ */)![0];
    const text = source.slice(from, source.indexOf(`\n${indent}}`, from) + indent.length + 2);
    return new Function('constants', 'body', `with (constants) { return (${text}); }`)(constants, { productionType: 'DOCUMENTAL_16X9' });
  };
  const byPage = optionsIn('src/App.tsx', 'const buildNewDocumentaryObject =', 'promptConfig: {');
  const byServer = optionsIn('server.ts', "app.post('/api/documentaries', ", 'promptConfig: body.promptConfig || {');
  assert.deepEqual(byServer, byPage);
  const plan = planIn(order(makeDoc(383, byServer)));
  assert.deepEqual([plan.filter((s) => s.kind === 'PORTAL').length, plan.filter((s) => s.kind in DEGREES).length], [6, 6]);
});

// ============================================================================================== where
test('the plan: each scene in its own stretch, all of a length, with a clip between two of them, on clips that may be one', () => {
  for (const clips of [15, 16, 20, 38, 75, 113, 150, 225, 383, 450]) {
    for (const every of [5, 8, 12, Infinity]) {
      const barred = new Set([SLOGAN, ...Array.from({ length: 40 }, (_, i) => 16 + i * 15), ...Array.from({ length: 20 }, (_, i) => 10 + i * 31)]);
      const free = Array.from({ length: clips - 2 }, (_, i) => i + 2).filter((n) => !barred.has(n));
      const quotas = { portals: quotaByMinutes(clips * 8, every, 1), turns: quotaByMinutes(clips * 8, every, 3) };
      const plan = planScenes(quotas, free);
      const label = `${clips} clips, uno cada ${every}`;
      assert.equal(plan.length, quotas.portals + quotas.turns, label);
      const share = turnsByKind(quotas.turns);
      for (const k of CAMERA_TURN_KINDS) assert.equal(plan.filter((s) => s.kind === k).length, share[k], label);
      // in order, numbered one by one, the kinds of turn one after the other
      assert.deepEqual(plan.filter((s) => s.kind === 'PORTAL').map((s) => [s.n, s.of]), Array.from({ length: quotas.portals }, (_, i) => [i + 1, quotas.portals]));
      assert.deepEqual(plan.filter((s) => s.kind !== 'PORTAL').map((s) => [s.kind, s.n, s.of]), Array.from({ length: quotas.turns }, (_, i) => [CAMERA_TURN_KINDS[i % 3], i + 1, quotas.turns]));
      plan.forEach((s, i) => {
        assert.ok(s.from <= s.to && free.includes(s.from) && free.includes(s.to), label);
        if (i > 0) assert.ok(s.from - plan[i - 1].to >= 2, `${label}: ${plan[i - 1].to} y ${s.from}`);
        // … and a minute from the start of one to the start of the next, or half a stretch where they are shorter than two
        if (i > 0) assert.ok(s.from - plan[i - 1].to >= Math.min(SCENES_APART_CLIPS, Math.floor((s.from - plan[i - 1].from) / 2)), `${label}: ${plan[i - 1].from}-${plan[i - 1].to} y ${s.from}`);
      });
      // spread over the whole documentary: from its beginning to its end, and no stretch under half of another
      const room = plan.map((s) => free.filter((n) => n >= s.from && n <= s.to).length);
      assert.ok(plan[0].from <= 3 && plan[plan.length - 1].to >= clips - 3, label);
      assert.ok(Math.min(...room) * 2 >= Math.max(...room) - 2, `${label}: ${room}`);
      if (quotas.portals === quotas.turns) assert.ok(plan.every((s, i) => (s.kind === 'PORTAL') === (i % 2 === 1)), `${label}: alternan`);
    }
  }
});

test('with the super close-ups: the three kinds one after another, each scene in its own stretch, never two together', () => {
  for (const clips of [15, 16, 20, 38, 75, 113, 150, 225, 383, 450]) {
    const barred = new Set([SLOGAN, ...Array.from({ length: 40 }, (_, i) => 16 + i * 15), ...Array.from({ length: 20 }, (_, i) => 10 + i * 31)]);
    const free = Array.from({ length: clips - 2 }, (_, i) => i + 2).filter((n) => !barred.has(n));
    const quotas = { portals: quotaByMinutes(clips * 8, 8, 1), turns: quotaByMinutes(clips * 8, 8, 3), closeUps: quotaByMinutes(clips * 8, 8, 1) };
    const plan = planScenes(quotas, free);
    assert.equal(plan.length, quotas.portals + quotas.turns + quotas.closeUps, `${clips} clips`);
    assert.deepEqual(plan.filter((s) => s.kind === 'CLOSE_UP').map((s) => [s.n, s.of]), Array.from({ length: quotas.closeUps }, (_, i) => [i + 1, quotas.closeUps]));
    assert.equal(plan.filter((s) => s.kind === 'PORTAL').length, quotas.portals);
    plan.forEach((s, i) => {
      assert.ok(s.from <= s.to && free.includes(s.from) && free.includes(s.to));
      if (i > 0) assert.ok(s.from - plan[i - 1].to >= 2, `${clips}: ${plan[i - 1].to} y ${s.from}`);
      // (51 minutes, 18 scenes: stretches of 21 clips, and a minute is kept between two of them)
      if (i > 0 && clips >= 383) assert.ok(s.from - plan[i - 1].to >= SCENES_APART_CLIPS && s.to - s.from >= 8, `${clips}: ${plan[i - 1].to}, ${s.from}-${s.to}`);
      if (quotas.portals === quotas.turns) assert.equal(s.kind === 'CLOSE_UP' ? 2 : s.kind === 'PORTAL' ? 1 : 0, i % 3, `${clips}: por turnos`);
    });
  }
  const free = Array.from({ length: 381 }, (_, i) => i + 2);
  assert.deepEqual(planScenes({ portals: 6, turns: 6, closeUps: 0 }, free), planScenes({ portals: 6, turns: 6 }, free));
  // they are counted one by one, as the others
  const plan = planScenes({ portals: 2, turns: 2, closeUps: 2 }, free);
  assert.deepEqual(pendingScenes(plan, ['CLOSE_UP', 'QUARTER']).map((s) => `${s.kind} ${s.n}`), ['PORTAL 1', 'HALF 2', 'PORTAL 2', 'CLOSE_UP 2']);
});

test('more scenes than fit: only the ones with a clip between them, never two together', () => {
  const plan = planScenes({ portals: 3, turns: 3 }, [2, 3, 4, 5, 6]);
  assert.deepEqual(plan.map((s) => [s.from, s.to]), [[2, 2], [4, 4], [6, 6]]);
  assert.deepEqual(planScenes({ portals: 1, turns: 3 }, []), []);
  assert.deepEqual(planScenes({ portals: 0, turns: 0 }, [2, 3, 4]), []);
});

test('what is left of a plan is counted one by one, and goes in the batch that holds the middle of its stretch', () => {
  const free = Array.from({ length: 381 }, (_, i) => i + 2);
  const plan = planScenes({ portals: 6, turns: 6 }, free);
  const places = (scenes: PlannedScene[]) => scenes.map((s) => `${s.kind} ${s.n}: ${s.from}-${s.to}`);
  // two QUARTER are two: with a set the second one would not count
  assert.deepEqual(pendingScenes(plan, ['QUARTER', 'QUARTER', 'PORTAL', 'PORTAL']).map((s) => `${s.kind} ${s.n}`), [
    'HALF 2', 'FULL 3', 'PORTAL 3', 'PORTAL 4', 'HALF 5', 'PORTAL 5', 'FULL 6', 'PORTAL 6',
  ]);
  const inBatch = (from: number, to: number) => free.filter((n) => n >= from && n <= to);
  const left = pendingScenes(plan, ['QUARTER', 'PORTAL']);
  // (each stretch ends a minute, 8 clips, before the next one starts)
  assert.deepEqual(places(left).slice(0, 3), ['HALF 2: 64-88', 'PORTAL 2: 96-120', 'FULL 3: 128-152']);
  assert.deepEqual(places(scenesForBatch(left, inBatch(51, 100), 100)), ['HALF 2: 64-88']);
  assert.deepEqual(places(scenesForBatch(left, inBatch(66, 115), 115)), ['HALF 2: 66-88', 'PORTAL 2: 96-115']);
  // one that had to be there before and is not: the scenes of the batch are spread over it again
  const late = scenesForBatch(pendingScenes(plan, ['QUARTER']), inBatch(66, 115), 115);
  assert.deepEqual(places(late), ['PORTAL 1: 66-74', 'HALF 2: 82-90', 'PORTAL 2: 98-114']);
  // the last batch takes everything left
  assert.deepEqual(kindsOf(scenesForBatch(pendingScenes(plan, kindsOf(plan).slice(0, 8)), inBatch(351, 382), 383)), ['HALF', 'PORTAL', 'FULL', 'PORTAL']);
});

// ============================================================================================== the order of the page
test('without the settings the catalogue, its continuations and the audit are the ones of before, letter by letter', () => {
  const shapes = [
    { totalDocSec: 90, expectedTotalClips: 12, brollSceneNumbers: [] as number[] },
    { totalDocSec: 300, expectedTotalClips: 38, brollSceneNumbers: [16, 31] },
    { totalDocSec: 1200, expectedTotalClips: 150, brollSceneNumbers: [15, 30, 45, 120] },
    { totalDocSec: 3064, expectedTotalClips: 383, brollSceneNumbers: [16, 31, 46, 361] },
  ];
  let seen = 0;
  for (const shape of shapes) {
    for (const mode of [{}, { cinemaV2: true }, { cinemaV2: true, cameraTurns: true }]) {
      const now = { ...shape, ...mode };
      assert.equal(buildShotDirectionClause({ ...now, plan: null }), old.buildShotDirectionClause(now));
      for (const used of [
        {},
        { usedPortalTypes: ['GLASS_PASS'], usedCameraTurns: ['HALF'], usedSupportTypes: ['MAP', 'SCALE_MODEL'] },
        { usedPortalTypes: ['GLASS_PASS', 'EYE_PORTAL', 'WATER_BREACH', 'MIRROR_PASS'], usedCameraTurns: ['QUARTER', 'HALF', 'FULL'], hasArchiveAlready: true, hasSelectiveColourAlready: true },
      ]) {
        for (const [nextStartClip, batchEndClip] of [[Math.min(9, shape.expectedTotalClips), Math.min(58, shape.expectedTotalClips)], [shape.expectedTotalClips - 3, shape.expectedTotalClips]]) {
          const next = { ...now, ...used, nextStartClip, batchEndClip };
          assert.equal(buildShotDirectionContinuationClause({ ...next, plan: null, freeClips: [], placedScenes: [] }), old.buildShotDirectionContinuationClause(next));
          seen++;
        }
      }
    }
  }
  assert.equal(seen, 72);
});

test('without the settings the whole order of a documentary holds the clause of before, V1 and V2, first batch and next ones', () => {
  const TODAY = '2026-12-25T10:00:00.000Z';
  for (const [promptConfig, createdAt] of [[V1, TODAY], [V2, TODAY], [V2, '2026-12-20T10:00:00.000Z']] as const) {
    for (const clips of [38, 150, 383]) {
      const cinemaV2 = Boolean(promptConfig.CINEMA_DIRECTION_V2);
      const raw = written(1, 40, cinemaV2 ? { 12: 'GLASS_PASS', 20: 'HALF', 28: 'EYE_PORTAL' } : {});
      const doc = makeDoc(clips, promptConfig, { createdAt, clips: clipsOf(raw), rawClipsText: raw });
      const first = order(doc);
      const shape = {
        totalDocSec: 8 + (clips - 1) * 8, expectedTotalClips: clips, brollSceneNumbers: rowsMarked(first, /★/), cinemaV2, cameraTurns: cinemaV2 && createdAt === TODAY,
      };
      assert.ok(first.includes(old.buildShotDirectionClause(shape)), `${clips} ${createdAt}`);
      assert.doesNotMatch(first, /THE PLAN/);
      if (clips === 38) continue;
      const next = order(doc, 41);
      const clause = old.buildShotDirectionContinuationClause({
        ...shape, nextStartClip: 41, batchEndClip: clips, usedSupportTypes: [], usedPortalTypes: cinemaV2 ? ['GLASS_PASS', 'EYE_PORTAL'] : [], usedCameraTurns: cinemaV2 ? ['HALF'] : [],
      });
      assert.ok(next.includes(clause), `${clips} ${createdAt}, desde el 41`);
      assert.doesNotMatch(next, /THE PLAN/);
    }
  }
});

test('with the settings the order asks for the whole quota and gives each scene its place in the table', () => {
  const text = order(makeDoc(383, { ...V2, ...EIGHT }));
  assert.match(text, /EXACTLY 6 IN THIS DOCUMENTARY — ZERO FLOW VIDEO\): Choose exactly 6 high-impact scenes, each one inside its own range of THE PLAN below \(ideal/);
  assert.match(text, /Use the five portal types before repeating any of them, and never the same type in two portal scenes in a row, from: GLASS_PASS \(/);
  assert.match(text, /EXACTLY 6 SCENES IN THIS DOCUMENTARY: 2 QUARTER TURNS, 2 HALF TURNS, 2 FULL TURNS\): 6 different scenes, each one inside its own range of THE PLAN below, never two in consecutive scenes\. Choose/);
  const barred = [...rowsMarked(text, /[★◆]/), SLOGAN];
  assert.ok(barred.length > 30);
  const plan = planIn(text);
  assert.deepEqual(kindsOf(plan), ['QUARTER', 'PORTAL', 'HALF', 'PORTAL', 'FULL', 'PORTAL', 'QUARTER', 'PORTAL', 'HALF', 'PORTAL', 'FULL', 'PORTAL']);
  plan.forEach((s, i) => {
    assert.ok(![s.from, s.to].some((n) => barred.includes(n) || n < 2 || n > 382), `${s.from}-${s.to}`);
    if (i > 0) assert.ok(s.from - plan[i - 1].to >= 2);
  });
  // and nothing else in the whole order is different
  const shape = { totalDocSec: 383 * 8, expectedTotalClips: 383, brollSceneNumbers: rowsMarked(text, /★/), cinemaV2: true, cameraTurns: true };
  const mine = buildShotDirectionClause({ ...shape, plan });
  assert.ok(text.includes(mine));
  assert.equal(text.replace(mine, () => buildShotDirectionClause(shape)), order(makeDoc(383, V2)));

  // the row of the slogan is out of it too, wherever it is: said in the first clip of a stretch, the stretch moves
  const withSloganAt = (n: number) => {
    const doc = makeDoc(75, { ...V2, ...EIGHT });
    const rows = doc.timelineFormattedText.split('\n').map((l: string) => l.replace('seguimos sus rastros', 'seguimos adelante'));
    if (n) rows[n - 2] = `${rows[n - 2].slice(0, 13)} Aquí, en Huellas de la Humanidad, seguimos sus rastros.`;
    return planIn(order({ ...doc, timelineFormattedText: rows.join('\n') }));
  };
  const second = withSloganAt(0)[1].from;
  const moved = withSloganAt(second);
  assert.equal(moved.length, 4);
  assert.ok(moved.every((s) => s.from !== second && s.to !== second), `${second}: ${moved.map((s) => `${s.from}-${s.to}`)}`);
});

test('the settings do nothing in a documentary without Dirección V2, and little ones or the minimum get what they always had', () => {
  assert.equal(order(makeDoc(150, { ...V1, ...EIGHT })), order(makeDoc(150, V1)));
  const quota = (clips: number, cfg: any) => {
    const plan = planIn(order(makeDoc(clips, { ...V2, ...cfg })));
    return [plan.filter((s) => s.kind === 'PORTAL').length, plan.filter((s) => s.kind !== 'PORTAL').length];
  };
  assert.deepEqual(quota(14, EIGHT), [0, 0]);
  assert.doesNotMatch(order(makeDoc(14, { ...V2, ...EIGHT })), /SIGNATURE PORTAL|CAMERA TURNS AROUND|THE PLAN/);
  assert.deepEqual([quota(15, EIGHT), quota(75, EIGHT), quota(150, EIGHT), quota(225, EIGHT), quota(450, EIGHT)], [[1, 3], [1, 3], [3, 3], [4, 4], [8, 8]]);
  assert.deepEqual(quota(383, { PORTALES_INTERVALO_MIN: 'MINIMO', GIROS_INTERVALO_MIN: 'MINIMO' }), [1, 3]);
  assert.match(order(makeDoc(75, { ...V2, ...EIGHT })), /Use a DIFFERENT portal type on each chosen scene from:/);
  // only one of the two: the other one stays with its count of before, both in one plan
  const old24 = { createdAt: '2026-12-20T10:00:00.000Z' };
  const portals = order(makeDoc(383, { ...V2, PORTALES_INTERVALO_MIN: '8' }, old24));
  assert.deepEqual(kindsOf(planIn(portals)), Array(6).fill('PORTAL'));
  assert.match(portals, /- THE PLAN OF THE PORTAL SCENES \(/);
  assert.doesNotMatch(portals, /CAMERA TURNS AROUND/);
  assert.deepEqual(kindsOf(planIn(order(makeDoc(383, { ...V2, GIROS_INTERVALO_MIN: '15' }, old24)))).sort(), ['FULL', 'HALF', 'PORTAL', 'PORTAL', 'PORTAL', 'PORTAL', 'QUARTER']);
});

test('the super close-ups are asked for in the same plan, and nothing else in the order changes', () => {
  const text = order(makeDoc(383, { ...V2, ...THREE }));
  assert.match(text, /^- SUPER CLOSE-UPS OF ONE OBJECT \(MANDATORY, EXACTLY 6 SCENES IN THIS DOCUMENTARY\): 6 different scenes, each one inside its own range of THE PLAN below\. For each one choose a row whose narration NAMES one object/m);
  assert.match(text, /\n {2}Image NN: [^\n]*\n {2}Image NN_END \[Frames: START_END\] \[CloseUp: OBJECT\]: [^\n]*\n {2}Clip NN: [^\n]*\[Model: Veo 3\.1 - Lite \[Lower Priority\]\]/);
  assert.match(text, /^- THE PLAN OF THE CAMERA TURNS, PORTAL SCENES AND SUPER CLOSE-UPS \(MANDATORY:/m);
  assert.match(text, /Besides the camera turns and the super close-ups asked for below, for up to 3–5 demanding/);
  const plan = planIn(text);
  assert.deepEqual(kindsOf(plan), ['QUARTER', 'HALF', 'FULL', 'QUARTER', 'HALF', 'FULL'].flatMap((turn) => [turn, 'PORTAL', 'CLOSE_UP']));
  const barred = [...rowsMarked(text, /[★◆]/), SLOGAN, 1, 383];
  plan.forEach((s, i) => {
    assert.ok(![s.from, s.to].some((n) => barred.includes(n)), `${s.from}-${s.to}`);
    if (i > 0) assert.ok(s.from - plan[i - 1].to >= 2);
  });
  const shape = { totalDocSec: 383 * 8, expectedTotalClips: 383, brollSceneNumbers: rowsMarked(text, /★/), cinemaV2: true, cameraTurns: true };
  const mine = buildShotDirectionClause({ ...shape, plan });
  assert.ok(text.includes(mine));
  assert.equal(text.replace(mine, () => buildShotDirectionClause(shape)), order(makeDoc(383, V2)));

  // one alone in ten minutes, none under two, none without Dirección V2
  const short = order(makeDoc(75, { ...V2, ...THREE }));
  assert.match(short, /\(MANDATORY, EXACTLY 1 SCENE IN THIS DOCUMENTARY\): one scene, inside its range of THE PLAN below\. /);
  assert.equal(planIn(short).filter((s) => s.kind === 'CLOSE_UP').length, 1);
  assert.doesNotMatch(order(makeDoc(14, { ...V2, ...THREE })), /CLOSE-UPS OF ONE OBJECT|THE PLAN/);
  assert.equal(order(makeDoc(150, { ...V1, ...THREE })), order(makeDoc(150, V1)));
  // only their setting, in an older one: it keeps its portals, gets no turns, and all of them share one plan
  const only = order(makeDoc(383, { ...V2, ACERCAMIENTOS_INTERVALO_MIN: '8' }, { createdAt: '2026-12-20T10:00:00.000Z' }));
  assert.deepEqual(kindsOf(planIn(only)).sort(), [...Array(6).fill('CLOSE_UP'), ...Array(4).fill('PORTAL')]);
  assert.match(only, /- THE PLAN OF THE PORTAL SCENES AND SUPER CLOSE-UPS \(/);
  assert.match(only, /Besides the super close-ups asked for below, for up to 3–5/);
  assert.doesNotMatch(only, /CAMERA TURNS AROUND/);
});

// ============================================================================================== the next batches, the page's
test('the next batch of the page counts one by one what is there, and asks for the rest in its places', () => {
  const special = { 12: 'QUARTER', 40: 'GLASS_PASS', 70: 'HALF', 100: 'EYE_PORTAL', 140: 'FULL', 170: 'MIRROR_PASS', 200: 'QUARTER', 230: 'WATER_BREACH' };
  const raw = onlySpecial(special);
  const settings = { ...V2, ...EIGHT };
  const doc = makeDoc(383, settings, { clips: clipsOf(raw), rawClipsText: raw });
  const plan = planIn(order(makeDoc(383, settings)));
  const text = order(doc, 241);
  assert.match(text, /PORTAL SCENES STILL PENDING \(2 OF 6 LEFT\): Already used before Clip 241: GLASS_PASS, EYE_PORTAL, MIRROR_PASS, WATER_BREACH\. Place 2 more portal scenes in this batch/);
  assert.match(text, /STILL PENDING \(MANDATORY: ONE HALF TURN, ONE FULL TURN\): place these 2 scenes, each one inside its own range of THE PLAN below/);
  assert.match(text, /\[Turn: HALF \| FULL\]/);
  assert.deepEqual(planIn(text), plan.slice(8), 'los mismos sitios del primer pedido');
  // one type is left of the five and two portals are pending: that one first, then the five again
  assert.match(text, /with types from this list, none of them twice: KEYHOLE_PASS \([^)]*\); once they are used, the five start again/);

  // asked again from an earlier clip, the ones after it are going to be written again: they do not count
  assert.match(order(doc, 121), /PORTAL SCENES STILL PENDING \(4 OF 6 LEFT\): Already used before Clip 121: GLASS_PASS, EYE_PORTAL\. /);
  assert.deepEqual(planIn(order(doc, 121)), plan.slice(4));

  // the same with the tags alone (a tab that lost the fields of those clips), and never twice for being in both places
  const tags = JSON.stringify({ support: [], archive: [], lab2Portals: [40, 40, 100].map((num) => ({ num, type: 'GLASS_PASS' })) });
  const bare = clipsOf(raw).map(({ portalType: _type, vfxEngine: _engine, ...c }) => c);
  const tagged = { ...doc, clips: bare, promptConfig: { ...settings, SHOT_PLAN_TAGS_JSON: tags } };
  assert.match(order({ ...tagged, rawClipsText: '' }, 241), /PORTAL SCENES STILL PENDING \(4 OF 6 LEFT\)/);
  assert.match(order(tagged, 241), /PORTAL SCENES STILL PENDING \(2 OF 6 LEFT\)/);
  // … but not one that was written again as an ordinary scene
  const plainNow = clipsOf(onlySpecial({ ...special, 40: 'QUARTER', 100: '' }));
  assert.match(order({ ...tagged, clips: plainNow, rawClipsText: '' }, 241), /PORTAL SCENES STILL PENDING \(4 OF 6 LEFT\): Already used before Clip 241: MIRROR_PASS, WATER_BREACH\./);

  // everything there: nothing more is asked for
  const all = onlySpecial({ ...special, 260: 'HALF', 280: 'KEYHOLE_PASS', 290: 'FULL', 299: 'GLASS_PASS' });
  const done = order(makeDoc(383, settings, { clips: clipsOf(all), rawClipsText: all }), 301);
  assert.match(done, /- CAMERA TURNS AND PORTAL SCENES: all the ones of this documentary were already placed in earlier clips; do NOT add more\./);
  assert.deepEqual(planIn(done), []);
});

test('the next batch of the page asks for the super close-ups that are left, in their places', () => {
  const settings = { ...V2, ...THREE };
  const plan = planIn(order(makeDoc(383, settings)));
  const special = { 12: 'QUARTER', 33: 'GLASS_PASS', 54: 'CLOSE_UP', 75: 'HALF', 96: 'EYE_PORTAL', 117: 'CLOSE_UP' };
  const raw = onlySpecial(special);
  const doc = makeDoc(383, settings, { clips: clipsOf(raw), rawClipsText: raw });
  const from = plan[6].from;
  assert.ok(from > 118);
  const text = order(doc, from);
  assert.match(text, /^- SUPER CLOSE-UPS OF ONE OBJECT STILL PENDING \(MANDATORY, 4 OF 6 LEFT\): place 4 in this batch, each one inside its own range of THE PLAN below, of an object that no earlier one shows\. For each one choose a row/m);
  assert.match(text, /^- THE PLAN OF THE CAMERA TURNS, PORTAL SCENES AND SUPER CLOSE-UPS, WHAT IS LEFT OF IT \(/m);
  assert.deepEqual(planIn(text), plan.slice(6), 'los mismos sitios del primer pedido');
  // asked again from an earlier clip, the ones after it are going to be written again
  assert.match(order(doc, 60), /STILL PENDING \(MANDATORY, 5 OF 6 LEFT\): place 5 in this batch/);
  // one that is an ordinary scene now is asked for again, and the clip beside one is not a place for another
  const plainNow = onlySpecial({ ...special, 117: '' });
  assert.match(order({ ...doc, clips: clipsOf(plainNow), rawClipsText: plainNow }, from), /MANDATORY, 5 OF 6 LEFT\)/);
  const atTheEnd = onlySpecial({ ...special, 117: '', [from - 1]: 'CLOSE_UP' });
  assert.equal(planIn(order({ ...doc, clips: clipsOf(atTheEnd), rawClipsText: atTheEnd }, from))[0].from, from + 1);
  // all there
  const done = Object.fromEntries(plan.map((s, i) => [s.from, s.kind === 'PORTAL' ? PORTAL_SHOT_TYPES[Math.floor(i / 3) % 5] : s.kind]));
  const whole = onlySpecial(done);
  const last = order(makeDoc(383, settings, { clips: clipsOf(whole), rawClipsText: whole }), plan[17].from + 1);
  assert.match(last, /- CAMERA TURNS, PORTAL SCENES AND SUPER CLOSE-UPS: all the ones of this documentary were already placed in earlier clips; do NOT add more\./);
});

test('a scene that had to be there and is not is asked for in the next batch; one that ended the last batch leaves its neighbour free', () => {
  const settings = { ...V2, ...EIGHT };
  const next = (upTo: number, special: Special) => {
    const raw = onlySpecial(special);
    return order(makeDoc(383, settings, { clips: clipsOf(raw), rawClipsText: raw }), upTo + 1);
  };
  const late = planIn(next(100, { 12: 'QUARTER', 70: 'HALF' }));
  assert.deepEqual(late.slice(0, 3).map((s) => `${s.kind} ${s.n}`), ['PORTAL 1', 'PORTAL 2', 'FULL 3']);
  assert.equal(late.length, 10);
  assert.ok(late.every((s, i) => s.from >= 101 && s.to <= 382 && (i === 0 || s.from - late[i - 1].to >= 2)));
  // the portal of clip 128 ends the batch: clip 129 is not a place for the turn
  const beside = planIn(next(128, { 12: 'QUARTER', 40: 'GLASS_PASS', 70: 'HALF', 128: 'EYE_PORTAL' }));
  assert.deepEqual([beside[0].kind, beside[0].from], ['FULL', 130]);
  assert.equal(planIn(next(128, { 12: 'QUARTER', 40: 'GLASS_PASS', 70: 'HALF', 110: 'EYE_PORTAL' }))[0].from, 129);
  // at the very end only what fits: one clip is left before the final vista
  const end = planIn(next(381, { 12: 'QUARTER' }));
  assert.deepEqual(end.map((s) => [s.from, s.to]), [[382, 382]]);
  assert.deepEqual(planIn(next(382, { 12: 'QUARTER' })), []);
});

test('batch by batch: every scene of the plan is asked for once, in the batch of its place, and the last one takes the rest', () => {
  const free = Array.from({ length: 381 }, (_, i) => i + 2);
  const plan = planScenes({ portals: 6, turns: 6 }, free);
  const base = { totalDocSec: 3064, expectedTotalClips: 383, brollSceneNumbers: [], cinemaV2: true, cameraTurns: true, plan, freeClips: free };
  const placedScenes: any[] = [];
  const asked: string[] = [];
  for (let from = 1; from <= 383; from += 50) {
    const to = Math.min(383, from + 49);
    const text = buildShotDirectionContinuationClause({ ...base, nextStartClip: from, batchEndClip: to, placedScenes });
    const now = planIn(text);
    for (const s of now) {
      assert.ok(s.from >= from && s.to <= to);
      asked.push(`${s.kind} ${s.n}`);
      placedScenes.push({ num: s.to, kind: s.kind, portalType: s.kind === 'PORTAL' ? PORTAL_SHOT_TYPES[(s.n - 1) % 5] : undefined });
    }
    if (now.length === 0) assert.match(text, to === 383 ? /already placed/ : /none goes in this batch|already placed/);
  }
  assert.deepEqual(asked, plan.map((s) => `${s.kind} ${s.n}`));
  // the last batch with half of them missing asks for all that are left
  const last = planIn(buildShotDirectionContinuationClause({ ...base, nextStartClip: 334, batchEndClip: 383, placedScenes: placedScenes.slice(0, 6) }));
  assert.deepEqual(last.map((s) => `${s.kind} ${s.n}`), plan.slice(6).map((s) => `${s.kind} ${s.n}`));
});

test('no portal type comes back before the five are used, nor twice in a row', () => {
  const free = Array.from({ length: 448 }, (_, i) => i + 2);
  const base = { totalDocSec: 3600, expectedTotalClips: 450, brollSceneNumbers: [], cinemaV2: true, plan: planScenes({ portals: 8, turns: 0 }, free), freeClips: free, nextStartClip: 301, batchEndClip: 450 };
  const types = (used: string[]) => {
    const text = buildShotDirectionContinuationClause({ ...base, placedScenes: used.map((portalType, i) => ({ num: 20 + i * 30, kind: 'PORTAL' as const, portalType })) });
    const list = text.match(/with types from this list, none of them twice: ([\s\S]*?); (?:once they are used|and never the same)/)![1];
    return [PORTAL_SHOT_TYPES.filter((t) => list.includes(`${t} (`)).length, /the five start again/.test(text), (text.match(/the last one placed was ([A-Z_]+)/) || [])[1] || ''];
  };
  assert.deepEqual(types([]), [5, true, '']);
  assert.deepEqual(types(['GLASS_PASS', 'EYE_PORTAL', 'MIRROR_PASS']), [2, true, '']);
  assert.deepEqual(types(['GLASS_PASS', 'EYE_PORTAL', 'MIRROR_PASS', 'KEYHOLE_PASS', 'WATER_BREACH']), [5, false, 'WATER_BREACH']);
  assert.deepEqual(types(['GLASS_PASS', 'EYE_PORTAL', 'MIRROR_PASS', 'KEYHOLE_PASS', 'WATER_BREACH', 'GLASS_PASS', 'EYE_PORTAL']), [3, false, '']);
});

// ============================================================================================== the audit
test('the audit compares with the whole quota and says how many are missing of each kind', () => {
  // (sixty scenes are enough: the quota is the one of 51 minutes)
  const SEC = 383 * 8;
  const audit = (special: Special, promptConfig: Record<string, string> = { ...V2, ...EIGHT }, upTo = 60, createdAt = '2026-12-25T10:00:00.000Z') => {
    const raw = written(1, upTo, special);
    const clips = clipsOf(raw);
    while (clips.length < 60) clips.push({ id: `c${clips.length + 1}`, clipNumber: clips.length + 1, imagePrompt: '', videoPrompt: '' } as any);
    const cinemaV2 = promptConfig.CINEMA_DIRECTION_V2 === 'SI';
    const report = auditStage6Prompts(clips, {
      totalDocSec: SEC, rawText: raw, cinemaV2, cameraTurns: asksForCameraTurns({ createdAt, promptConfig }, cinemaV2), sceneQuotas: sceneQuotasOf({ createdAt, promptConfig }, cinemaV2, SEC),
    });
    return { missing: (report.warnings.find((w) => w.startsWith('Escenas obligatorias')) || '').split('. Si aún')[0], line: report.summaryLine };
  };
  const all: Special = { 2: 'QUARTER', 7: 'GLASS_PASS', 12: 'HALF', 17: 'EYE_PORTAL', 22: 'FULL', 27: 'MIRROR_PASS', 32: 'QUARTER', 37: 'WATER_BREACH', 42: 'HALF', 47: 'KEYHOLE_PASS', 52: 'FULL', 57: 'GLASS_PASS' };
  assert.equal(audit(all).missing, '');
  assert.match(audit(all).line, /🌀 portales: 6\/6 · 🎥 giros: 2\/2 cuartos de vuelta, 2\/2 medias vueltas, 2\/2 vueltas completas/);
  const { 17: _portal, 27: _portal2, 42: _half, 22: _full, 52: _full2, ...some } = all;
  assert.equal(audit(some).missing, 'Escenas obligatorias que faltan: 2 escenas portal (hay 4 de 6), 1 media vuelta (hay 1 de 2), 2 vueltas completas (hay 0 de 2)');
  assert.match(audit(some).line, /🌀 portales: 4\/6 · 🎥 giros: 2\/2 cuartos de vuelta, 1\/2 medias vueltas, 0\/2 vueltas completas/);
  // not while there are prompts to come, though the counts are there to see
  assert.equal(audit(some, undefined, 50).missing, '');
  assert.match(audit(some, undefined, 50).line, /portales: 3\/6/);
  // without the settings, «at least one» as always
  assert.equal(audit({ 40: 'GLASS_PASS' }, V2).missing, 'Escenas obligatorias que faltan: un cuarto de vuelta, una media vuelta, una vuelta completa');
  assert.equal(audit({ 40: 'GLASS_PASS', 45: 'QUARTER', 50: 'HALF', 55: 'FULL' }, V2).missing, '');
  assert.match(audit({ 40: 'GLASS_PASS', 50: 'QUARTER' }, V2).line, /🌀1 Lab2 VFX · 🎥 giros ¼✅ ½❌ 1❌/);
  // a portal written again as an ordinary scene is missing, though its old tag is still there
  const raw = written(1, 60, { ...all, 17: '' });
  const again = (sceneQuotas: any) =>
    auditStage6Prompts(clipsOf(raw), {
      totalDocSec: SEC, rawText: raw, cinemaV2: true, cameraTurns: true, sceneQuotas, previousTags: { support: [], archive: [], lab2Portals: [{ num: 17, type: 'EYE_PORTAL' }] } as any,
    });
  assert.match(again(sceneQuotasOf({ promptConfig: EIGHT }, true, SEC)).summaryLine, /portales: 5\/6/);
  assert.equal(again(null).lab2VfxCount, 6);
  // only its own setting, in one from before the turns
  assert.equal(audit({ 40: 'GLASS_PASS' }, { ...V2, PORTALES_INTERVALO_MIN: '15' }, 60, '2026-12-20T10:00:00.000Z').missing, 'Escenas obligatorias que faltan: 2 escenas portal (hay 1 de 3)');
  // and none without Dirección V2
  assert.equal(audit({}, { ...V1, ...EIGHT }).missing, '');
});

test('without the settings the audit is the one of before, word for word', () => {
  for (const special of [{}, { 12: 'QUARTER', 40: 'GLASS_PASS', 70: 'HALF' }] as Special[]) {
    const raw = written(1, 60, special);
    for (const mode of [{}, { cinemaV2: true }, { cinemaV2: true, cameraTurns: true }]) {
      const opts = { totalDocSec: 480, rawText: raw, ...mode };
      const quotas = sceneQuotasOf({ createdAt: mode.hasOwnProperty('cameraTurns') ? '2026-12-25T10:00:00.000Z' : '', promptConfig: {} }, Boolean((mode as any).cinemaV2), 480);
      assert.deepEqual(auditStage6Prompts(clipsOf(raw), { ...opts, sceneQuotas: quotas }), old.auditStage6Prompts(clipsOf(raw), opts));
    }
  }
});

// ============================================================================================== the next batches, the extension's
const EXTENSION = 'chrome-extension/gemini-content.js';
const helpersOf = (source: string) => {
  const from = source.indexOf('  // ---- Stage 8 asked in parts');
  return from < 0 ? '' : source.slice(from, source.indexOf('  function watchForNewResponse(', from));
};
/** The piece of the extension that writes the next order when an answer ends before the last clip. */
const continuationOf = (source: string) => {
  const from = source.indexOf('            // Stage 8 Auto-Continuation (when');
  const to = source.indexOf('            const prevStage8Text =', from);
  assert.ok(from > 0 && to > from);
  const run = new Function('stageNum', 'rawTurnText', 'meta', 'chrome', 'reportStatus', 'executeSinglePromptOrder', `${helpersOf(source)}\n${source.slice(from, to)}`);
  return (answer: string, meta: any): any => {
    const sent: any[] = [];
    run(8, answer, meta, { runtime: { sendMessage: () => Promise.resolve() } }, () => {}, (o: any) => sent.push(o));
    assert.ok(sent.length <= 1);
    return sent[0] || null;
  };
};
const nextOrder = continuationOf(read(EXTENSION));
const nextOrderBefore = continuationOf(before(EXTENSION));
/** An order of the page as the extension sends it: a long documentary is asked in parts, and the first one says so. */
const sentOf = (source: string) => {
  const from = source.indexOf("        const basePrompt = String(payload.prompt || '');");
  const to = source.indexOf('        const preserveStageNewlines =', from);
  assert.ok(from > 0 && to > from);
  const run = new Function('payload', `${source.slice(from, to)}\nreturn rawPrompt;`);
  return (prompt: string, clips: number): string => run({ prompt, stageNumber: 8, expectedClipCount: clips });
};
const sent = sentOf(read(EXTENSION));
const sentBefore = sentOf(before(EXTENSION));
const helpers = new Function(`${helpersOf(read(EXTENSION))}\nreturn { stage8PortalScenes, stage8PlacedScenes, stage8ScenesForBatch };`)() as {
  stage8PortalScenes: (text: string) => Array<{ num: number; line: number }>;
  stage8PlacedScenes: (text: string, withCloseUps?: boolean) => Array<{ num: number; kind: SpecialSceneKind; type: string }>;
  stage8ScenesForBatch: (master: string, placed: Array<{ num: number; kind: SpecialSceneKind }>, from: number, to: number, expected: number) => PlannedScene[];
};
const firstMeta = (master: string, clips: number) => ({ expectedClipCount: clips, rawPrompt: master, taskType: 'STAGE_GENERATION' });

/** Numbers that look like chance and are the same in every run. */
const chance = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};
/**
 * A whole documentary asked in parts, with a Gemini that puts one scene of each line of the plan in a clip of its range.
 * `skips` says which ones it forgets. Returns the scenes it placed and every order after the first one.
 */
function askedInParts(master: string, clips: number, opts: { seed: number; skips?: (label: string, round: number) => boolean; firstPart?: Special; start?: number }) {
  const rows = rowsMarked(master, /[★◆]/);
  const random = chance(opts.seed);
  const placed: Special = {};
  const types: string[] = [];
  const answer = (text: string, from: number, to: number, round: number): string => {
    const special: Special = round === 0 ? { ...opts.firstPart } : {};
    for (const s of planIn(text)) {
      if (round === 0 && (s.from + s.to) / 2 > to) continue;
      if (opts.skips?.(`${s.kind} ${s.n}`, round)) continue;
      const own = Array.from({ length: Math.min(s.to, to) - s.from + 1 }, (_, i) => s.from + i).filter((n) => n >= from && !rows.includes(n) && n !== SLOGAN);
      assert.ok(own.length > 0, `${s.kind} ${s.n} cabe entre ${s.from} y ${s.to}`);
      const n = own[Math.floor(random() * own.length)];
      const spare = PORTAL_SHOT_TYPES.filter((t) => types.filter((u) => u === t).length === Math.min(...PORTAL_SHOT_TYPES.map((x) => types.filter((u) => u === x).length)) && t !== types[types.length - 1]);
      special[n] = s.kind === 'PORTAL' ? spare[0] : s.kind;
      if (s.kind === 'PORTAL') types.push(special[n]);
    }
    Object.assign(placed, special);
    return written(from, to, special, rows);
  };
  const orders: any[] = [];
  const part = sent(master, clips).match(/ write ONLY (?:the operational header and )?Image (\d+) \/ Clip \d+ through Image (\d+) /)!;
  assert.equal(Number(part[1]), opts.start || 1);
  let next = nextOrder(answer(master, Number(part[1]), Number(part[2]), 0), firstMeta(master, clips));
  while (next) {
    orders.push(next);
    const m = next.prompt.match(/starting EXACTLY at Image (\d+) and Clip \d+ through Image (\d+)/);
    next = nextOrder(answer(next.prompt, Number(m[1]), Number(m[2]), orders.length), next);
  }
  return { placed, orders, last: orders[orders.length - 1] };
}
const neverTogether = (placed: Special) => {
  const at = Object.keys(placed).map(Number).sort((a, b) => a - b);
  return at.every((n, i) => i === 0 || n - at[i - 1] >= 2);
};

test('a documentary without Dirección V2 gets from the extension the next orders of before, letter by letter', () => {
  const support = (text: string) => text.replace(/^(Image (14|24|66): Create an image in 16-9 horizontal aspect ratio of )/gm, (_, head, n) => `${head}a [Support: ${n === '14' ? 'MAP' : 'SCALE_MODEL'}] [Era: 1840] `);
  const raw = support(written(1, 30));
  for (const clips of [75, 150, 383]) {
    const doc = makeDoc(clips, V1);
    for (const [master, start] of [[order(doc), 1], [order({ ...doc, clips: clipsOf(raw), rawClipsText: raw }, 31), 31]] as const) {
      assert.equal(sent(master, clips), sentBefore(master, clips));
      const rows = rowsMarked(master, /[★◆]/);
      let from: number = start;
      let meta: any = firstMeta(master, clips);
      let rounds = 0;
      for (;;) {
        const text = support(written(from, Math.min(clips, from + 49), {}, rows));
        const now = nextOrder(text, meta);
        assert.deepEqual(now, nextOrderBefore(text, meta), `${clips} clips, desde el ${from}`);
        if (!now) break;
        assert.match(now.prompt, /- KEEP THE FULL CINEMATOGRAPHY CATALOGUE & OPTICS IN THIS BATCH/);
        assert.match(now.prompt, /Already used before Clip \d+: MAP, SCALE_MODEL \(|All \d support shots/);
        assert.doesNotMatch(now.prompt, /portal|camera turn|THE PLAN/i);
        from = now.prevMaxClipNum + 1;
        meta = now;
        rounds++;
      }
      assert.equal(rounds, Math.ceil((clips - start + 1) / 50) - 1);
    }
  }
});

test('the next orders of the extension keep Dirección V2, the portals and the turns, and every scene of the plan ends in its place', () => {
  const master = order(makeDoc(383, { ...V2, ...EIGHT }));
  const plan = planIn(master);
  const barred = [...rowsMarked(master, /[★◆]/), SLOGAN, 1, 383];
  for (const seed of [11, 222, 3333]) {
    const { placed, orders, last } = askedInParts(master, 383, { seed });
    assert.equal(orders.length, 7);
    assert.deepEqual(Object.values(placed).map((v) => (v in DEGREES ? v : 'PORTAL')).sort(), kindsOf(plan).sort());
    assert.ok(neverTogether(placed));
    assert.ok(Object.keys(placed).every((n) => !barred.includes(Number(n))));
    // the five types, and then the first one again
    assert.equal(new Set(Object.values(placed).filter((v) => !(v in DEGREES))).size, 5);
    // the clips themselves count as read by the page: six portals and six turns
    const report = auditStage6Prompts(clipsOf(onlySpecial(placed)), { totalDocSec: 3064, cinemaV2: true, cameraTurns: true, sceneQuotas: { portals: 6, turns: 6, closeUps: 0, byMinutes: true } });
    assert.match(report.summaryLine, /portales: 6\/6 · 🎥 giros: 2\/2 cuartos de vuelta, 2\/2 medias vueltas, 2\/2 vueltas completas/);
    assert.equal(planIn(last.prompt).every((s) => s.to <= 382), true);
  }
  const { orders } = askedInParts(master, 383, { seed: 7 });
  for (const { prompt } of orders) {
    assert.match(prompt, /^- DYNAMIC CINEMATOGRAPHY CATALOGUE V2 \(/m);
    assert.match(prompt, /^- ONE OR TWO SHOTS PER CLIP \(/m);
    assert.doesNotMatch(prompt, /KEEP THE FULL CINEMATOGRAPHY CATALOGUE/);
    // the counts of the whole documentary stay in the first order: here only the ones of this batch
    assert.doesNotMatch(prompt, /EXACTLY 6|IN THIS DOCUMENTARY: 2 QUARTER/);
    const now = planIn(prompt);
    assert.equal(/^- HOW A CAMERA TURN IS WRITTEN: .*\n {2}Image NN: .*\n {2}Image NN_END .*\n {2}Clip NN: /m.test(prompt), now.some((s) => s.kind !== 'PORTAL'));
    assert.equal(/^- HOW A PORTAL SCENE IS WRITTEN: .*\n {2}Image NNA .*\n {2}Image NNB .*\n {2}VFX NN /m.test(prompt), now.some((s) => s.kind === 'PORTAL'));
  }
});

test('an answer cut right after a portal goes on in the next clip, with or without its last full stop', () => {
  const master = order(makeDoc(150, { ...V2, ...EIGHT }));
  const whole = written(1, 30, { 30: 'GLASS_PASS' }).trimEnd();
  assert.match(whole, /\nVFX 30 [^\n]*\.$/);
  for (const text of [whole, whole.replace(/\.$/, '')]) {
    const next = nextOrder(`${text}\n\nImage 31: Create an image of a pier at da`, firstMeta(master, 150));
    assert.match(next.prompt, /starting EXACTLY at Image 31 and Clip 31 /);
    assert.equal(next.prevMaxClipNum, 30);
  }
});

test('the next orders of the extension ask for the super close-ups too, each one once and in its place', () => {
  const master = order(makeDoc(383, { ...V2, ...THREE }));
  const plan = planIn(master);
  const barred = [...rowsMarked(master, /[★◆]/), SLOGAN, 1, 383];
  const kindOf = (v: string) => (v in DEGREES || v === 'CLOSE_UP' ? v : 'PORTAL');
  for (const seed of [11, 222, 3333]) {
    const { placed, orders } = askedInParts(master, 383, { seed });
    assert.equal(orders.length, 7);
    assert.deepEqual(Object.values(placed).map(kindOf).sort(), kindsOf(plan).sort());
    assert.ok(neverTogether(placed));
    assert.ok(Object.keys(placed).every((n) => !barred.includes(Number(n))));
    const report = auditStage6Prompts(clipsOf(onlySpecial(placed)), { totalDocSec: 3064, cinemaV2: true, cameraTurns: true, sceneQuotas: { portals: 6, turns: 6, closeUps: 6, byMinutes: true } });
    assert.match(report.summaryLine, /portales: 6\/6 · 🎥 giros: 2\/2 cuartos de vuelta, 2\/2 medias vueltas, 2\/2 vueltas completas · 🔎 super acercamientos: 6\/6/);
    for (const { prompt } of orders) {
      const now = planIn(prompt);
      const asked = now.some((s) => s.kind === 'CLOSE_UP');
      assert.equal(/^- HOW A SUPER CLOSE-UP IS WRITTEN: For each one choose a row .*\n {2}Image NN: .*\n {2}Image NN_END .*\[CloseUp: OBJECT\].*\n {2}Clip NN: /m.test(prompt), asked);
      assert.equal(/^- HOW A CAMERA TURN IS WRITTEN: /m.test(prompt), now.some((s) => s.kind in DEGREES));
      if (now.length > 0) assert.match(prompt, /THE PLAN OF THE CAMERA TURNS, PORTAL SCENES AND SUPER CLOSE-UPS IN THIS BATCH .*a camera turn and a super close-up have one line more, "Image NN_END"/);
      assert.doesNotMatch(prompt, /EXACTLY 6|SCENES IN THIS DOCUMENTARY/);
    }
  }
  // the ones it forgot come in the next parts, and all the ones left in the last one
  const forgetful = askedInParts(master, 383, { seed: 5, skips: (label, round) => round < 3 || (label.startsWith('CLOSE_UP') && round < 7) });
  assert.deepEqual(Object.values(forgetful.placed).map(kindOf).sort(), kindsOf(plan).sort());
  assert.ok(neverTogether(forgetful.placed));
  assert.match(forgetful.orders[1].prompt, /written in the earlier (?:batches|ones): none/);
  // an order that goes on from «Continuar desde Clip N» counts the ones from before too
  const special = { 12: 'QUARTER', 33: 'GLASS_PASS', 54: 'CLOSE_UP', 75: 'HALF', 96: 'EYE_PORTAL', 117: 'CLOSE_UP' };
  const raw = onlySpecial(special);
  const later = order(makeDoc(383, { ...V2, ...THREE }, { clips: clipsOf(raw), rawClipsText: raw }), 128);
  const rest = askedInParts(later, 383, { seed: 3, start: 128 });
  assert.equal(Object.values(rest.placed).filter((v) => v === 'CLOSE_UP').length, 4);
  assert.equal(Object.keys(rest.placed).length, 12);
  assert.ok(rest.orders.some((o) => /^- HOW A SUPER CLOSE-UP IS WRITTEN: For each one choose a row /m.test(o.prompt)));
  assert.match(rest.orders[0].prompt, /written in the earlier (?:batches|ones): (?!none)/);
});

test('the extension knows a super close-up by its words or by its tag, and only in a documentary that has them', () => {
  const kinds = (text: string, withCloseUps?: boolean) => helpers.stage8PlacedScenes(text, withCloseUps).map((s) => s.kind);
  const whole = closeUpScene(20);
  assert.deepEqual([kinds(whole, true), kinds(whole, false), kinds(whole)], [['CLOSE_UP'], [], []]);
  const untagged = whole.replace(' [CloseUp: OBJECT]', '');
  assert.deepEqual(kinds(untagged, true), ['CLOSE_UP']);
  // the words of an ordinary push-in, with two pictures: only the tag tells
  const ordinary = (text: string) => text.replace(/one slow and steady push-in.*?nothing moves except the camera/, 'slow push-in toward the bell');
  assert.deepEqual([kinds(ordinary(untagged), true), kinds(ordinary(whole), true)], [[], ['CLOSE_UP']]);
  // a turn and a portal are still what they were, and so is a scene without its ending picture
  assert.deepEqual(kinds([turnScene(12, 'HALF'), portalScene(16, 'EYE_PORTAL'), whole].join('\n\n'), true), ['HALF', 'PORTAL', 'CLOSE_UP']);
  assert.deepEqual(kinds(whole.split('\n').filter((l) => !/_END/.test(l)).join('\n'), true), []);
  // the same ones as the page
  const tagFirst = ordinary(untagged).replace('no text.\n', 'no text. [CloseUp: OBJECT] fix the name\n');
  assert.deepEqual(kinds(tagFirst, true), ['CLOSE_UP']);
  for (const text of [whole, untagged, ordinary(untagged), ordinary(whole), tagFirst]) {
    assert.equal(kinds(text, true).length === 1, isObjectCloseUp(clipsOf(text)[0]), text.slice(0, 400));
  }
  // … with its ending picture written after the clip
  const [image, ending, clip] = untagged.split('\n');
  const endingLast = [image, clip, ending].join('\n');
  assert.deepEqual([kinds(endingLast, true), isObjectCloseUp(clipsOf(endingLast)[0])], [['CLOSE_UP'], true]);
  // … also when the detail is round, which is not a turn
  for (const detail of ['the graduated arc of 90 degrees', 'the rotating dial of 360 degrees']) {
    const text = untagged.replaceAll('the rim', detail);
    assert.deepEqual([kinds(text, true), isObjectCloseUp(clipsOf(text)[0])], [['CLOSE_UP'], true], detail);
  }
  // … and when the ending picture is only said to be closer: of one thing alone, and not of a castle
  const closer = untagged.replace(/an exact magnified crop .*? frame, 100mm macro lens/, 'the rim of the SAME bell, now seen from extremely close');
  assert.deepEqual([kinds(closer, true), isObjectCloseUp(clipsOf(closer)[0])], [['CLOSE_UP'], true]);
  const castle = closer.replace(/one single bronze ship's bell .*? resting on a stone floor, seen whole/, 'a ruined stone castle on a hill, seen').replaceAll('bell', 'castle').replaceAll('rim', 'gate');
  assert.deepEqual([kinds(castle, true), isObjectCloseUp(clipsOf(castle)[0])], [[], false]);
});

test('what Gemini forgot in one part is asked for in the next ones, and in the last one everything left', () => {
  const master = order(makeDoc(383, { ...V2, ...EIGHT }));
  const forgetful = askedInParts(master, 383, { seed: 5, skips: (label, round) => round < 3 || (label === 'PORTAL 5' && round < 7) });
  assert.equal(Object.keys(forgetful.placed).length, 12);
  assert.ok(neverTogether(forgetful.placed));
  // nothing until the last one: the twelve go in it, one clip apart
  const never = askedInParts(master, 383, { seed: 5, skips: (_, round) => round < 7 });
  assert.equal(planIn(never.last.prompt).length, 12);
  assert.equal(Object.keys(never.placed).length, 12);
  assert.ok(neverTogether(never.placed));
});

test('a Dirección V2 documentary without the settings keeps its portals and turns from one part to the next', () => {
  const master = order(makeDoc(383, V2));
  assert.deepEqual(planIn(master), []);
  const { placed, orders } = askedInParts(master, 383, { seed: 9, firstPart: { 12: 'QUARTER', 33: 'GLASS_PASS' } });
  assert.deepEqual(Object.values(placed).map((v) => (v in DEGREES ? v : 'PORTAL')).sort(), ['FULL', 'HALF', 'PORTAL', 'PORTAL', 'PORTAL', 'PORTAL', 'QUARTER']);
  assert.ok(neverTogether(placed));
  assert.match(orders[0].prompt, /written in the earlier (?:batches|ones): turn QUARTER \(Clip 12\), portal GLASS_PASS \(Clip 33\)/);
  // one from before the turns only has its portals
  const older = askedInParts(order(makeDoc(383, V2, { createdAt: '2026-12-20T10:00:00.000Z' })), 383, { seed: 9 });
  assert.deepEqual(Object.values(older.placed).filter((v) => v in DEGREES), []);
  assert.equal(Object.keys(older.placed).length, 4);
  assert.ok(older.orders.every((o) => !/camera turn is written/i.test(o.prompt)));
});

test('an order from «Continuar desde Clip N» asks first for the fifty that follow, not for scenes 1 to 50 again', () => {
  for (const settings of [V2, { ...V2, ...EIGHT }]) {
    const added = (start?: number, clips = 383) => {
      const text = order(makeDoc(clips, settings), start);
      const whole = sent(text, clips);
      assert.ok(whole.startsWith(text));
      return whole.slice(text.length);
    };
    assert.match(added(101), /this documentary has 383 scenes .* In THIS answer write ONLY Image 101 \/ Clip 101 through Image 150 \/ Clip 150, .* STOP right after scene 150\. Do NOT write scene 151 or any later scene/);
    assert.match(added(5), / write ONLY Image 05 \/ Clip 05 through Image 54 \/ Clip 54, .* scene 54\. Do NOT write scene 55 /);
    assert.doesNotMatch(added(101) + added(5), /operational header|scene 5[01]\b/);
    // a hundred scenes fit in one answer, be they a whole documentary or what is left of a longer one
    assert.deepEqual([added(283) !== '', added(284), added(383), added(undefined, 101) !== '', added(undefined, 100)], [true, '', '', true, '']);
    // the first order of a documentary is the one of before
    assert.equal(added(), sentBefore('', 383));
  }
});

test('the parts go on until the last clip, however long the documentary is and wherever Gemini stops', () => {
  const reaches = (settings: any, clips: number, perPart: number, ask = nextOrder) => {
    const master = order(makeDoc(clips, settings));
    const rows = rowsMarked(master, /[★◆]/);
    let [from, to, meta] = [1, 0, firstMeta(master, clips) as any];
    while (meta) {
      to = Math.min(clips, from + perPart - 1);
      meta = ask(written(from, to, {}, rows), meta);
      from = to + 1;
    }
    return to;
  };
  const settings = { ...V2, ...EIGHT };
  assert.deepEqual([reaches(settings, 450, 46), reaches(settings, 975, 50), reaches(settings, 975, 40)], [450, 975, 975]);
  assert.equal(reaches(settings, 450, 46, nextOrderBefore), 414);
  // it still gives up when the answers hardly move on, and one without Dirección V2 stops where it always did
  assert.equal(reaches(settings, 450, 20), 280);
  assert.deepEqual([reaches(V1, 383, 40), reaches(V1, 383, 40, nextOrderBefore)], [360, 360]);
});

test('an order of the page from «Continuar desde Clip N» goes on in the extension without asking twice', () => {
  const special = { 12: 'QUARTER', 40: 'GLASS_PASS', 70: 'HALF', 100: 'EYE_PORTAL' };
  const raw = onlySpecial(special);
  const settings = { ...V2, ...EIGHT };
  const master = order(makeDoc(383, settings, { clips: clipsOf(raw), rawClipsText: raw }), 121);
  assert.equal(planIn(master).length, 8);
  const { placed, orders } = askedInParts(master, 383, { seed: 3, start: 121 });
  assert.deepEqual(Object.values(placed).map((v) => (v in DEGREES ? v : 'PORTAL')).sort(), ['FULL', 'FULL', 'HALF', 'PORTAL', 'PORTAL', 'PORTAL', 'PORTAL', 'QUARTER']);
  assert.ok(neverTogether(placed));
  assert.match(orders[0].prompt, /^- KEEP THE DYNAMIC CINEMATOGRAPHY CATALOGUE V2 [^\n]*\(CLIPS 171\.\.220\)/m);
  // the types of before the order count too, and are not taken for support shots
  assert.match(orders[0].prompt, /used so far, in this order: GLASS_PASS, EYE_PORTAL\)/);
  assert.doesNotMatch(orders[0].prompt, /SUPPORT SHOTS STILL PENDING[^\n]*Already used before Clip 171: [^\n]*GLASS_PASS/);
  // without its own settings the page's order says a range for the portals, which is not the one of the orders that follow
  const older = order(makeDoc(383, V2, { clips: clipsOf(written(1, 60)), rawClipsText: written(1, 60) }), 61);
  assert.match(older, /Place \d+ more distinct portal scenes across Clips 61\.\.382 /);
  const later = askedInParts(older, 383, { seed: 3, start: 61 }).orders.map((o) => o.prompt);
  assert.ok(later.some((p) => /: Place each portal scene using unused types from: /.test(p)));
  for (const p of later) assert.doesNotMatch(p, /Place each portal scene across/);
});

test('the next orders of the extension say again who each character is and when to write the @tag of the sheet', () => {
  const pilot = { id: 'p', category: 'persona', tag: '@Harbour_Pilot_1840', description: '', prompt: 'Create an image in 16:9 structured as a 6-view character reference sheet, depicting a 35-year-old white Breton-born male harbour pilot, tanned skin, against a clean neutral studio background.' };
  const master = order(makeDoc(150, { ...V2, ...EIGHT }, { references: [pilot] }));
  const line = master.split('\n').find((l) => l.startsWith('Mandatory visual references'))!;
  assert.match(line, /@Harbour_Pilot_1840 = the 35-year-old white Breton-born male harbour pilot \(.* EVERY TIME one of these people is in a picture .* In a camera turn too: .* \(there, the age of that year in words\)\.$/);
  const { orders } = askedInParts(master, 150, { seed: 4 });
  assert.equal(orders.length, 2);
  for (const o of orders) assert.ok(o.prompt.includes(line));
});

test('a portal scene is a written scene: the next order starts after it, and one cut by the half is asked for again', () => {
  const master = order(makeDoc(150, { ...V2, ...EIGHT }));
  const after = (answer: string) => {
    const next = nextOrder(answer, firstMeta(master, 150));
    return [next.prevMaxClipNum, (next.accumulatedStage8Text.match(/^VFX \d+/gm) || []).pop() || ''];
  };
  const whole = written(1, 30, { 20: 'HALF', 30: 'GLASS_PASS' });
  assert.deepEqual(after(whole), [30, 'VFX 30']);
  assert.deepEqual(after(`${whole}\n\nImage 31: Create an image of a pier at da`), [30, 'VFX 30']);
  // its last line cut, its second plate missing, or only the plates: the scene is not there yet
  assert.deepEqual(after(whole.slice(0, -40)), [29, '']);
  assert.deepEqual(after(whole.split('\n').filter((l) => !/^Image 30B/.test(l)).join('\n')), [29, '']);
  assert.deepEqual(after(whole.split('\n').filter((l) => !/^VFX 30/.test(l)).join('\n')), [29, '']);
  // the ending picture of a turn is no portal plate, however it is written
  for (const label of ['Image 20_END', 'Image 20-END', 'Image 20 END', 'Image [20]_END']) {
    const text = whole.replace('Image 20_END', label);
    assert.deepEqual(helpers.stage8PortalScenes(text).map((s) => s.num), [30], label);
    assert.deepEqual(helpers.stage8PlacedScenes(text), [{ num: 20, kind: 'HALF', type: '' }, { num: 30, kind: 'PORTAL', type: 'GLASS_PASS' }], label);
  }
  // … and the last clip of all is the end: nothing more is asked for
  assert.equal(nextOrder(written(101, 150), { ...firstMeta(master, 150), prevMaxClipNum: 100, accumulatedStage8Text: whole, continuationRound: 2 }), null);
});

test('wherever an answer is cut, the next order starts right after the last scene kept, and names no scene it asks for as written', () => {
  const master = order(makeDoc(150, { ...V2, ...EIGHT }));
  const answer = written(1, 32, { 20: 'HALF', 30: 'GLASS_PASS' });
  // (Gemini does not always close the VFX line with a full stop)
  for (const ending of ['.', '; ambient Foley: rain on glass', '. [Foley: rain on glass]', '. fix the name to VFX_30_create_a_video']) {
    const text = answer.replace(/^(VFX 30 [^\n]*)\.$/m, (_, line) => line + ending);
    const cuts = [text.length, text.indexOf('\n\nImage 31')];
    for (let cut = text.indexOf('Image 30A'); cut < text.length; cut += 83) cuts.push(cut);
    const starts = new Set<number>();
    for (const cut of cuts) {
      const next = nextOrder(text.slice(0, cut), firstMeta(master, 150));
      const start = Number(next.prompt.match(/starting EXACTLY at Image (\d+)/)[1]);
      const where = `«${ending}», cortada en «${text.slice(cut - 25, cut)}»`;
      assert.match(next.accumulatedStage8Text.split('\n').pop(), new RegExp(`^(?:Clip|VFX) ${start - 1} `), where);
      const already = next.prompt.match(/written in the earlier (?:batches|ones): ([^.]*)\./)[1];
      assert.equal(already, start > 30 ? 'turn HALF (Clip 20), portal GLASS_PASS (Clip 30)' : 'turn HALF (Clip 20)', where);
      starts.add(start);
    }
    assert.deepEqual([...starts].sort(), [30, 31, 32, 33], ending);
  }
});

test('the extension takes for a camera turn what the page takes for one, however Gemini writes it', () => {
  const asked = turnScene(20, 'HALF');
  const [image, ending, clip] = asked.split('\n');
  const says = (words: string, end = ending) => [image, end, clip.replace(`the camera orbits ${DEGREES.HALF} around the keeper to the camera's right`, words)].join('\n');
  // without its tag, only the words tell
  const only = (words: string) => says(words, ending.replace(' [Turn: HALF]', ''));
  const lens = 'slow push-in toward the tower, the lens of the lighthouse revolves 360 degrees';
  const cases: Array<[string, string]> = [
    [asked, 'HALF'],
    // the ending picture after the clip: found, but its tag comes too late
    [[image, clip, ending].join('\n'), 'HALF'],
    [[image, says('slow push-in').split('\n')[2], ending].join('\n'), ''],
    [[image, clip].join('\n'), ''],
    // the words before the tag, and the tag when they say nothing
    [says("the camera orbits a quarter of a circle, 90 degrees, around the keeper to the camera's right"), 'QUARTER'],
    [says('slow push-in'), 'HALF'],
    [only('slow push-in'), ''],
    [only('the camera orbits 180° around the keeper'), 'HALF'],
    [only('the camera orbits one hundred and eighty degrees around the keeper'), 'HALF'],
    [only('the camera slowly arcs ninety degrees around him'), 'QUARTER'],
    [only('the camera sweeps 180 degrees around the keeper'), 'HALF'],
    [only('the camera circles slowly over the pier. Then the camera orbits half a circle around him'), 'HALF'],
    [only('the camera orbits, as if on rails, a quarter of a full circle around him'), 'QUARTER'],
    [only('the camera makes a full turn around him'), 'FULL'],
    [only('the camera circles all the way around him'), 'FULL'],
    [only('a slow 180-degree arc around the keeper'), 'HALF'],
    [only('as he hauls a rope the camera, at chest height, orbits 90º around him'), 'QUARTER'],
    [only('the camera, at chest height, turns 90 degrees around him'), ''],
    // what goes round is something else
    [only(lens), ''],
    [only(`${lens}, the camera orbits a quarter of a circle around him`), 'QUARTER'],
    [only('the camera orbits a quarter of a circle around him, while the lens revolves 360 degrees'), 'QUARTER'],
    [only('the camera orbits slowly around him, as the key makes a half turn'), ''],
    [only('the camera pushes in over the circular terrace at 90 degrees'), ''],
    [only('the camera orbits around the 180 soldiers'), ''],
    // two shots never are one, whatever the tag says
    [says(`the camera orbits ${DEGREES.HALF} around the keeper, then a hard cut to a second shot of the sea`), ''],
    [says('slow push-in, then a hard cut to a second shot of the sea'), ''],
    // the very sentences of the order
    ...CAMERA_TURN_KINDS.map((kind): [string, string] => {
      const sentence = order(makeDoc(383, { ...V2, ...EIGHT })).match(new RegExp(`\\b${kind} = "(the camera orbits [^"]+)"`))![1];
      return [only(sentence), kind];
    }),
  ];
  for (const [text, kind] of cases) {
    assert.equal(cameraTurnOf(clipsOf(text)[0]), kind, `página: ${text.slice(-420)}`);
    assert.equal(helpers.stage8PlacedScenes(text).map((s) => s.kind).join(), kind, `extensión: ${text.slice(-420)}`);
  }
  // the next order does not ask again for the one whose ending picture came after its clip
  const answer = written(1, 29, { 20: 'HALF' }).replace(asked, cases[1][0]);
  const next = nextOrder(answer, firstMeta(order(makeDoc(150, { ...V2, ...EIGHT })), 150));
  assert.match(next.prompt, /written in the earlier (?:batches|ones): turn HALF \(Clip 20\)\./);
  assert.ok(planIn(next.prompt).every((s) => s.kind !== 'HALF'));
});

test('the pairs of pictures that are no turn are offered until there are three', () => {
  const master = order(makeDoc(150, { ...V2, ...EIGHT }));
  const pair = (n: number) => turnScene(n, 'HALF').replace(' [Turn: HALF]', '').replace(/the camera orbits [^,]*, 180 degrees, around the keeper to the camera's right/, 'slow push-in toward the keeper');
  const offered = (pairs: number[]) => {
    const text = [...pairs.map(pair), written(20, 30, { 20: 'HALF', 24: 'FULL' })].join('\n\n');
    // (Gemini may write the tags of a turn in its three lines)
    const tagged = text.replace(/^(Image 24|Clip 24)/gm, '$1 [Frames: START_END] [Turn: FULL]');
    return /^- OPTIONAL FLOW START→END FRAME PAIRS/m.test(nextOrder(tagged, firstMeta(master, 150)).prompt);
  };
  assert.deepEqual([offered([]), offered([2, 5]), offered([2, 5, 8])], [true, true, false]);
});

test('the extension and the page put the same scenes in the same batch', () => {
  const random = chance(2024);
  const pick = (n: number) => Math.floor(random() * n);
  for (let i = 0; i < 200; i++) {
    const clips = 60 + pick(390);
    const cfg: Record<string, string> = { ...V2, PORTALES_INTERVALO_MIN: SCENE_INTERVAL_OPTIONS[pick(6)], GIROS_INTERVALO_MIN: SCENE_INTERVAL_OPTIONS[pick(6)] };
    // (with the super close-ups in two of every three)
    if (i % 3 > 0) cfg.ACERCAMIENTOS_INTERVALO_MIN = SCENE_INTERVAL_OPTIONS[pick(6)];
    // the table of the first order, without the words around it
    const slogan = 2 + pick(clips - 3);
    const barred = new Set([slogan, ...Array.from({ length: 30 }, (_, k) => 16 + k * 15)]);
    const mark = (n: number) => (n === slogan || !barred.has(n) ? '' : n % 2 ? ' ◆ [REAL ARCHIVE PHOTO ROW]' : ' ★ [MANDATORY IMAGE-ONLY STATIC B-ROLL PLATE]');
    const table = Array.from({ length: clips }, (_, k) => k + 1).map(
      (n) => `Clip ${two(n)} (${at(n)}) [Stage 1 Flow Duration: 8s]: "${n === slogan ? 'Aquí seguimos sus rastros.' : 'Una frase.'}"${mark(n)}`
    );
    const free = Array.from({ length: clips - 2 }, (_, k) => k + 2).filter((n) => !barred.has(n));
    const plan = planScenes(sceneQuotasOf({ promptConfig: cfg }, true, clips * 8), free);
    const master = `${buildShotDirectionClause({ totalDocSec: clips * 8, expectedTotalClips: clips, brollSceneNumbers: [], cinemaV2: true, cameraTurns: true, plan })}\n${table.join('\n')}`;
    assert.deepEqual(planIn(master), plan);
    const from = 11 + pick(clips - 12);
    const to = Math.min(clips, from + 49);
    const placed = plan.filter(() => random() < from / clips).map((s) => ({ num: s.to < from ? s.to : from - 1 - pick(5), kind: s.kind }));
    const batch = free.filter((n) => n >= from && n <= to && !placed.some((s) => s.num === n - 1));
    assert.deepEqual(helpers.stage8ScenesForBatch(master, placed, from, to, clips), scenesForBatch(pendingScenes(plan, placed.map((s) => s.kind)), batch, to), `caso ${i}`);
  }
});
