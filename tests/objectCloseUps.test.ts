// Super close-ups of one object (asked by the user, 12/24/2026: «mejor que sea uno cada 8 minutos»): the words Gemini is
// given, the ones the page, the audit and the server know them by, and that a documentary without their setting changes in
// nothing. How many, where each one goes and the next batches are in quotasByMinutes.test.ts, with the other two kinds.
// Run: npx tsx --test tests/objectCloseUps.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { auditStage6Prompts, buildShotDirectionClause, detectRedundantPromptScenes, sceneQuotasOf } from '../src/utils/shotCatalogue';
import {
  buildRawClipsTextWithHeader,
  detectPromptSceneHasHumanSubjects,
  parseClipsFromRawText,
  resolveClipFlowVideoEngine,
  syncAndAuditProductionClips,
} from '../src/utils/smartParsers';
import { cameraTurnOf, isFramePairClip } from '../src/utils/cameraTurns';
import { CLOSE_UPS_INTERVAL_KEY, closeUpOfText, isObjectCloseUp } from '../src/utils/objectCloseUps';
import { planScenes } from '../src/utils/sceneQuotas';
import { cleanFlowPrompt } from '../server/geminiProduction';
import { agreeOnPeople, goesStraightIn, pairPrompt, pairVideosOf } from '../server/turnScenes';

register('./sync/assetStubHooks.mjs', import.meta.url);
const { buildStagePromptText } = await import('../src/utils/cloudSync');

// ---------------------------------------------------------------------------------------------- the code from before
const git = (...args: string[]) => execFileSync('git', args, { maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
/**
 * The commit before the one that brought them (the last one, until that one is made). When a text that every documentary
 * gets changes on purpose, write here the commit that changes it.
 */
const brought = git('log', '--diff-filter=A', '--format=%H', '-1', '--', 'src/utils/objectCloseUps.ts').toString().trim();
const BEFORE = brought ? `${brought}^` : 'HEAD';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-acercamientos-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
fs.writeFileSync(path.join(tmp, 'before.tar'), git('archive', BEFORE, 'src', 'chrome-extension/gemini-content.js'));
execFileSync('tar', ['-xf', path.join(tmp, 'before.tar'), '-C', tmp]);
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
// The words of the camera turns have their own history (and their own tests): the old catalogue is given today's
const CATALOGUE = 'src/utils/shotCatalogue.ts';
const turnWords = (source: string) => {
  const from = source.indexOf('// ---------------------------------------------------------------- camera turns (12/24/2026)');
  const to = source.indexOf('/** Historical support shot types');
  assert.ok(from > 0 && to > from);
  return source.slice(from, to);
};
// (and so has the word that drew a tripod of today in the scene, plus DOCUMENT's daytime lighting from velas-dia 12/27/2026)
const OLD_DOC_CANDLE = 'a period letter, decree, ledger or open book on a desk by candlelight';
const NEW_DOC_DAYLIGHT = 'a period letter, decree, ledger or open book on a desk in natural window daylight with no lit candles (or by candle/oil lamp only when the scene explicitly specifies nighttime or a windowless interior)';
const catalogueRaw = fs.readFileSync(path.join(tmp, CATALOGUE), 'utf8').replaceAll('locked-off tripod shot', 'locked-off shot');
assert.equal(catalogueRaw.split(OLD_DOC_CANDLE).length, 2, 'expected old DOCUMENT candlelight description');
const catalogueBefore = catalogueRaw.replace(OLD_DOC_CANDLE, () => NEW_DOC_DAYLIGHT);
fs.writeFileSync(path.join(tmp, CATALOGUE), catalogueBefore.replace(turnWords(catalogueBefore), () => turnWords(fs.readFileSync(path.join(process.cwd(), CATALOGUE), 'utf8'))));
// So has where each stretch of the plan ends (12/25/2026: a minute before the next one starts, tested in
// quotasByMinutes.test.ts): the old page and the old extension are given today's way of spreading the scenes
const here = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const piece = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from > 0 && to > from, start);
  return source.slice(from, to);
};
const QUOTAS = 'src/utils/sceneQuotas.ts';
const PLAN_START = '/**\n * The plan of a whole documentary';
const quotasBefore = fs.readFileSync(path.join(tmp, QUOTAS), 'utf8');
fs.writeFileSync(
  path.join(tmp, QUOTAS),
  quotasBefore.replace(piece(quotasBefore, 'function spreadScenes(', '/** The plan of a whole documentary'), () => piece(here(QUOTAS), 'export const SCENES_APART_CLIPS', PLAN_START))
);
const EXTENSION = 'chrome-extension/gemini-content.js';
const extensionBefore = fs.readFileSync(path.join(tmp, EXTENSION), 'utf8');
let extensionGiven = extensionBefore.replace(piece(extensionBefore, '    const spread = (scenes, clips', '    let plan = ['), () => piece(here(EXTENSION), '    const spread = (scenes, clips', '    let plan = ['));
// (and told, as today's, in which documentaries the minute is kept: the ones with their own settings)
for (const [was, is] of [
  ['    if (plan.length === 0) {\n      // A documentary without its own settings', '    const apartClips = plan.length > 0 ? 8 : 0;\n    if (plan.length === 0) {\n      // A documentary without its own settings'],
  ['        free\n      );', '        free,\n        apartClips\n      );'],
  ['spread(due, batch)', 'spread(due, batch, apartClips)'],
]) {
  assert.equal(extensionGiven.split(was).length, 2, was);
  extensionGiven = extensionGiven.replace(was, () => is);
}
fs.writeFileSync(path.join(tmp, EXTENSION), extensionGiven);
// Apply the intentional universal Stage 8 lighting wording from velas-dia (12/27/2026) to the old cloudSync baseline
const CLOUD_SYNC = 'src/utils/cloudSync.ts';
let syncGiven = fs.readFileSync(path.join(tmp, CLOUD_SYNC), 'utf8');
const LIGHTING_ANCHOR = '- Apply Anti-"Prominent People" Filter Shield';
assert.equal(syncGiven.split(LIGHTING_ANCHOR).length, 2, 'expected Stage 8 anti-filter anchor in old cloudSync');
const lightingBlock = piece(here(CLOUD_SYNC), '- MANDATORY INTERIOR LIGHTING & TIME-OF-DAY RULE', LIGHTING_ANCHOR);
syncGiven = syncGiven.replace(LIGHTING_ANCHOR, () => `${lightingBlock}${LIGHTING_ANCHOR}`);
const OLD_CLIP1_LIGHT = 'cinematic lighting, historical accuracy, no text.';
const NEW_CLIP1_LIGHT = 'explicit lighting state matching the DAY/NIGHT/WINDOWLESS rule above, historical accuracy, no text.';
assert.equal(syncGiven.split(OLD_CLIP1_LIGHT).length, 2, 'expected Clip 01 lighting phrase in old cloudSync');
syncGiven = syncGiven.replace(OLD_CLIP1_LIGHT, () => NEW_CLIP1_LIGHT);
fs.writeFileSync(path.join(tmp, CLOUD_SYNC), syncGiven);
const old = async (file: string) => import(pathToFileURL(path.join(tmp, file)).href);
const oldSync = await old('src/utils/cloudSync.ts');
const oldCatalogue = await old(CATALOGUE);
const oldParsers = await old('src/utils/smartParsers.ts');

// ---------------------------------------------------------------------------------------------- a documentary
const two = (n: number) => String(n).padStart(2, '0');
const mm = (sec: number) => `${two(Math.floor(sec / 60))}:${two(sec % 60)}`;
const at = (n: number) => `${mm(n * 8 - 8)} - ${mm(n * 8)}`;
const V2 = { CINEMA_DIRECTION_V2: 'SI', BROLL_ESTATICO_INTERVALO_MIN: '2', BROLL_REGULAR: '1', ARCHIVO_REAL_INTERVALO_MIN: '4' };
const CLOSE_UPS = { [CLOSE_UPS_INTERVAL_KEY]: '8' };
const TODAY = '2026-12-25T10:00:00.000Z';
/** begun before the camera turns were compulsory */
const OLDER = '2026-12-20T10:00:00.000Z';
const makeDoc = (clips: number, promptConfig: Record<string, string>, more: Record<string, any> = {}): any => ({
  id: 'doc-faro', title: 'El faro', topic: 'El faro del fin del mundo', createdAt: TODAY, updatedAt: TODAY, historicalTime: '1840',
  historicalLocation: 'Bretaña', clipDurationMode: '8_SEGUNDOS', clip1SyncMode: 'VOZ_EN_CLIP_2', clip1DurationSeconds: 6, promptConfig, references: [], clips: [], rawClipsText: '',
  timelineFormattedText: Array.from({ length: clips - 1 }, (_, i) => `${mm(8 + i * 8)} - ${mm(16 + i * 8)} Frase número ${i + 2} de la historia del faro.`).join('\n'),
  ...more,
});
const clipsOf = (raw: string, parse: typeof parseClipsFromRawText = parseClipsFromRawText) => parse(raw, [], 6, 8, []);

// ---------------------------------------------------------------------------------------------- the recipe, filled in
const PLAN = planScenes({ portals: 0, turns: 0, closeUps: 6 }, Array.from({ length: 381 }, (_, i) => i + 2));
const ORDER = buildShotDirectionClause({ totalDocSec: 3064, expectedTotalClips: 383, brollSceneNumbers: [], cinemaV2: true, plan: PLAN });
/** The sentence in quotes of one of its three lines. */
const inQuotes = (line: string, opening: string) => {
  const row = ORDER.split('\n').find((l) => l.startsWith(`  ${line}`) && l.includes(`"${opening}`));
  assert.ok(row, line);
  return row!.split(`"${opening}`)[1].split('"')[0].replace(/^/, opening);
};
interface Thing {
  whole: string;
  name: string;
  on: string;
  detail: string;
  grain: string;
}
const THINGS: Record<number, Thing> = {
  12: { whole: 'old brass marine sextant from the 18th century', name: 'old brass marine sextant', on: "a weathered dark oak ship's plank", detail: 'the small engraved arc', grain: 'every scratch and spot of tarnish on the brass' },
  45: { whole: 'worn 18th-century flintlock sea pistol with a walnut stock', name: 'flintlock sea pistol', on: 'dark weathered ship planks', detail: 'the chipped grey flint', grain: 'the nicks of the flint and the soot on the steel' },
  90: { whole: 'pair of heavy hand-forged 18th-century iron leg shackles', name: 'pair of iron leg shackles', on: 'a dry stone floor', detail: 'the rounded head of the thick iron bolt', grain: 'every flake of rust and every hammer mark' },
  140: { whole: 'heavy iron key of a medieval fortress gate', name: 'iron key', on: 'a worn stone step', detail: 'the teeth of the bit', grain: 'the pitted black iron' },
  200: { whole: "bronze ship's bell cast in 1715", name: "bronze ship's bell", on: 'dry pale sand', detail: 'the chipped rim', grain: 'the green stains and fine cracks of the bronze' },
  260: { whole: 'hand-struck silver coin of 1714', name: 'silver coin', on: 'dark weathered ship planks', detail: 'the raised cross in its centre', grain: 'the worn edges and black stains of the silver' },
};
const fill = (sentence: string, words: Array<[RegExp, string]>) => {
  const text = words.reduce((s, [re, word]) => s.replace(re, word), sentence);
  assert.doesNotMatch(text, /[[\]]/, text);
  return text;
};
const wholeOf = (t: Thing) =>
  fill(inQuotes('Image NN:', 'one single '), [[/\[object[^\]]*\]/, t.whole], [/\[the surface\]/, t.on], [/\[the light[^\]]*\]/, 'the low warm light of a window']]);
const endingOf = (t: Thing) =>
  fill(inQuotes('Image NN_END', 'an exact magnified crop'), [[/\[the detail\]/, t.detail], [/\[object\]/, t.name], [/\[the scratches[^\]]*\]/, t.grain]]);
const moveOf = (t: Thing) => fill(inQuotes('Clip NN:', 'a full shot, one slow and steady push-in'), [[/\[the detail\]/, t.detail], [/\[the object\]/, `the ${t.name}`]]);
/** The two sentences about motion that the format of the stage puts in every clip (the recipe only quotes their beginning). */
const WHOLE_ORDER = buildStagePromptText(8, makeDoc(383, { ...V2, ...CLOSE_UPS }));
const MOTION = [/Coherent 3D spatial perspective (?!\.)[^.]*\./, /Environmental elements (?!\.)[^.]*\./].map((re) => (WHOLE_ORDER.match(re) || [''])[0].replace(/\{D\}|\[[^\]]*\]/g, '8'));
/** As Gemini writes it, those two sentences included (it copies them in every clip). */
const closeUp = (n: number, t: Thing, tag = ' [CloseUp: OBJECT]', motion = MOTION.join(' ')) =>
  [
    `Image ${two(n)}: Create an image in 16-9 horizontal aspect ratio of ${wholeOf(t)}, cinematic documentary realism, no text. fix the name to Inicial_${two(n)}_create_an_image_in_16_9`,
    `Image ${two(n)}_END [Frames: START_END]${tag}: Create an image in 16-9 horizontal aspect ratio of ${endingOf(t)}, cinematic documentary realism, no text. fix the name to Final_${two(n)}_create_an_image_in_16_9`,
    `Clip ${two(n)} (${at(n)}): Create a cinematic 8-second video showing ${moveOf(t)}. ${motion} With subtle ambient foley of creaking timbers. No spoken voice, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name to Clip_${two(n)}_generate_a_video_in_16_9`,
  ].join('\n');
const ALL = Object.entries(THINGS).map(([n, t]) => closeUp(Number(n), t));
/** The page's cleaner writes «,» where there was a «:», and says at the end that there is nobody. */
const flat = (s: string | undefined) => String(s || '').replace(/[:;]/g, ',').replace(/, with zero people present/g, '').replace(/\s+/g, ' ');

const plain = (n: number, more = '') =>
  `Image ${two(n)}: Create an image in 16-9 horizontal aspect ratio of an old stone lighthouse, view number ${n}${more}, 35mm lens, no text.\nClip ${two(n)} (${at(n)}): Create a cinematic 8-second video showing a wide shot, slow dolly-in toward the lighthouse, no speech, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`;
const TURN = (n: number) =>
  [
    `Image ${two(n)}: Create an image in 16-9 horizontal aspect ratio of a lighthouse keeper seen from the front on a terrace, 35mm lens, no text.`,
    `Image ${two(n)}_END [Frames: START_END] [Turn: HALF]: Create an image in 16-9 horizontal aspect ratio of the same keeper seen from behind, 35mm lens, no text. fix the name to Final_${two(n)}_create_an_image_in_16_9`,
    `Clip ${two(n)} (${at(n)}): Create a cinematic 8-second video showing a full shot, the camera orbits half a circle, 180 degrees, around the keeper to the camera's right, while he hauls a rope, no speech, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`,
  ].join('\n');
/** Two pictures and a push-in, as any other pair: the lighthouse moves in the wind and nothing says that it does not. */
const PAIR = (n: number) =>
  [
    `Image ${two(n)}: Create an image in 16-9 horizontal aspect ratio of a stone lighthouse far away over a grey sea, 35mm lens, no text.`,
    `Image ${two(n)}_END [Frames: START_END]: Create an image in 16-9 horizontal aspect ratio of the lamp room of the same lighthouse seen from extremely close, macro lens, no text. fix the name to Final_${two(n)}_create_an_image_in_16_9`,
    `Clip ${two(n)} (${at(n)}): Create a cinematic 8-second video showing a wide shot, slow push-in toward the lighthouse until its lamp room fills the whole frame while the waves break, no speech, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`,
  ].join('\n');
const PORTAL = (n: number) =>
  [
    ...['A', 'B'].map(
      (side) =>
        `Image ${two(n)}${side} [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Time: ${at(n)}] [Duration: 8s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio of a rain-streaked window, side ${side}, no text. fix the name to Placa${side}_${two(n)}_create_an_image_in_16_9`
    ),
    `VFX ${two(n)} (${at(n)}) [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Duration: 8s]: Steady 3D camera push through the wet glass from PlacaA_${two(n)} into PlacaB_${two(n)}.`,
  ].join('\n');

// ============================================================================================== how many
test('one every 8 minutes: 10 min 1, 20 min 3, 30 min 4, 51 min 6, 60 min 8, and none under two minutes', () => {
  const many = (sec: number, promptConfig: any = CLOSE_UPS, v2 = true) => sceneQuotasOf({ createdAt: TODAY, promptConfig }, v2, sec).closeUps;
  assert.deepEqual([10, 20, 30, 51, 60].map((min) => many(min * 60)), [1, 3, 4, 6, 8]);
  assert.deepEqual([many(119), many(120), many(NaN)], [0, 1, 0]);
  assert.deepEqual([many(3060, { [CLOSE_UPS_INTERVAL_KEY]: '5' }), many(3060, { [CLOSE_UPS_INTERVAL_KEY]: 'MINIMO' })], [10, 1]);
  // without their setting there are none, nor without Dirección V2
  assert.deepEqual([many(3060, {}), many(3060, { [CLOSE_UPS_INTERVAL_KEY]: ' ' }), many(3060, CLOSE_UPS, false)], [0, 0, 0]);
  // and the setting changes neither the portals nor the turns that documentary had
  for (const createdAt of [TODAY, OLDER]) {
    const { closeUps, byMinutes, ...others } = sceneQuotasOf({ createdAt, promptConfig: CLOSE_UPS }, true, 3060);
    const { closeUps: _none, byMinutes: _no, ...asBefore } = sceneQuotasOf({ createdAt, promptConfig: {} }, true, 3060);
    assert.deepEqual([others, closeUps, byMinutes], [asBefore, 6, true]);
  }
});

test('the selector is beside the other two, only with Dirección V2, and starting the text again from Etapa 1 keeps it', () => {
  const page = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  const selectors = page.slice(page.indexOf('{stage6SceneQuotas &&'), page.indexOf('{!isCinemaDirectionV2Doc(activeDoc.promptConfig) && (', page.indexOf('{stage6SceneQuotas &&')));
  assert.deepEqual([...selectors.matchAll(/key: ([A-Z_]+),/g)].map((m) => m[1]), ['PORTALS_INTERVAL_KEY', 'CAMERA_TURNS_INTERVAL_KEY', 'CLOSE_UPS_INTERVAL_KEY']);
  assert.match(selectors, /🔎 Super acercamientos a objetos/);
  assert.match(page, /const stage6SceneQuotas = useMemo\(\(\) => \{\s+if \([^)]*!isCinemaDirectionV2Doc\(/);
  for (const key of ['PORTALS_INTERVAL_KEY', 'CAMERA_TURNS_INTERVAL_KEY', 'CLOSE_UPS_INTERVAL_KEY']) {
    assert.match(page, new RegExp(`\\.\\.\\.\\(prevCfg\\[${key}\\]\\s+\\? \\{ \\[${key}\\]: prevCfg\\[${key}\\] \\}`), key);
  }
});

// ============================================================================================== the recipe
test('the recipe: one object that the voice names, whole and alone, and never people, tables, papers nor text', () => {
  const recipe = ORDER.slice(ORDER.indexOf('- SUPER CLOSE-UPS OF ONE OBJECT'), ORDER.indexOf('- THE PLAN OF THE'));
  assert.match(recipe, /a row whose narration NAMES one object that matters in the story/);
  // (in a documentary of two minutes its range may be a single clip, and the scene is compulsory)
  assert.match(recipe, /when no row of its range names one, the row of that range where an object of that moment of the story fits best/);
  // the stage asks every picture for «~25-40 words», and this sentence has some sixty
  assert.match(WHOLE_ORDER, /~25-40 word English visual scene/);
  assert.match(recipe, /Image NN: \([^)]*the ~25-40 words do not count here\) the object WHOLE: "one single /);
  // the page changes these words before Flow reads them: «a powder horn» came out as «a crystalline granules horn», and
  // «an execution axe» as «a dramatic chiaroscuro shadow axe» in two of its lines and not in the third one
  const barred = (recipe.match(/Never write in the three lines the words ([a-z, ]+?) or ([a-z]+): /) || ['', '', '']).slice(1).join(', ').split(', ');
  assert.equal(barred.length, 17, barred.join());
  for (const word of barred) {
    const [c] = clipsOf(closeUp(12, { ...THINGS[12], whole: `old ${word} box of the 18th century`, name: `${word} box` }));
    for (const text of [c.imagePrompt, c.videoPrompt]) assert.doesNotMatch(text, new RegExp(`\\b${word}\\b`, 'i'), word);
  }
  assert.match(recipe, /ONLY that object, whole and by itself, on ONE simple surface that is not a table or a desk/);
  assert.match(recipe, /NEVER people, hands or animals; NEVER a table, papers, books, documents or maps; no readable text/);
  assert.match(recipe, /NEVER on Clip 01, a ★ row, a ◆ row, a \[Support: \.\.\.\] scene, an \[Engine: LAB2_VFX\] scene, a two-shot clip, the one scene in selective colour, the opening slogan desk or the final vista, nor right before or after a portal or a camera turn/);
  // (that one is black and white with one thing in colour, and its order does not know of these scenes)
  assert.match(WHOLE_ORDER, /SELECTIVE COLOUR AT THE CLIMAX \(EXACTLY ONE SCENE\)/);
  // the words that came out perfect in Flow
  assert.match(recipe, /"an exact magnified crop of the first frame centred on \[the detail\] of the SAME \[object\]: the same line of sight, the same angle and the same light, every edge running in the same direction as in the first frame, only extremely close, so that this detail fills the whole frame, /);
  assert.match(recipe, /"a full shot, one slow and steady push-in, the camera travels straight toward \[the detail\] of \[the object\] until that detail fills the whole frame, nothing moves except the camera; every part of the object keeps exactly the position it has in the first frame, like a photograph, /);
  assert.match(recipe, /Leave out of this clip the two general sentences about motion \("Coherent 3D spatial perspective/);
  // (the page writes «the Prop Old Brass Sextant» where there was a tag, and the sentence of the recipe would not read)
  assert.match(recipe, /never by its owner nor by its @Tag \(when it has a reference, say in words the object that the reference shows\)/);
  assert.ok(MOTION.every((s) => s.length > 60), MOTION.join(' | '));
});

test('from Gemini’s answer to the clip: the words stay, the ones about motion go, and it is the free model without people', () => {
  const clips = clipsOf(ALL.join('\n\n'));
  assert.equal(clips.length, 6);
  for (const c of clips) {
    const t = THINGS[c.clipNumber];
    assert.ok(flat(c.imagePrompt).includes(flat(wholeOf(t))), c.imagePrompt);
    assert.ok(flat(c.endImagePrompt).includes(flat(endingOf(t))), c.endImagePrompt);
    assert.ok(flat(c.videoPrompt).includes(flat(moveOf(t))), c.videoPrompt);
    assert.doesNotMatch(c.videoPrompt, /Coherent 3D|natural physical motion|Environmental elements|move naturally|\[CloseUp/);
    assert.match(c.videoPrompt, /creaking timbers/);
    for (const text of [c.imagePrompt, c.endImagePrompt, c.videoPrompt]) assert.match(text || '', /with zero people present/);
    assert.deepEqual([isObjectCloseUp(c), isFramePairClip(c), cameraTurnOf(c)], [true, true, '']);
    assert.equal(resolveClipFlowVideoEngine(c), 'VEO_3_1_LITE_LOWER_PRIORITY');
    assert.equal(detectPromptSceneHasHumanSubjects(`${c.imagePrompt} ${c.videoPrompt}`), false, t.whole);
    assert.equal(goesStraightIn(c.videoPrompt, c.endImagePrompt || ''), true, 'el servidor mide su imagen final');
  }
  // written to text and read again, it is the same
  const again = clipsOf(buildRawClipsTextWithHeader(clips, undefined, 'HYBRID_PEOPLE_OMNI_REST_LOWER', 6, 8, []));
  assert.deepEqual(
    again.map((c) => [c.clipNumber, c.imagePrompt, c.endImagePrompt, c.videoPrompt]),
    clips.map((c) => [c.clipNumber, c.imagePrompt, c.endImagePrompt, c.videoPrompt])
  );
  // written with the tag of its reference all the same, it is still one of these and still free
  const [tagged] = clipsOf(closeUp(12, THINGS[12]).replaceAll('old brass marine sextant', '@Prop_Old_Brass_Sextant'));
  assert.deepEqual([isObjectCloseUp(tagged), resolveClipFlowVideoEngine(tagged)], [true, 'VEO_3_1_LITE_LOWER_PRIORITY']);
  assert.equal(detectPromptSceneHasHumanSubjects(`${tagged.imagePrompt} ${tagged.videoPrompt}`), false);
  // with every sentence of the general format copied by habit (actors, walls, lamps that sway), the same words are left
  const general = (re: RegExp) => (WHOLE_ORDER.match(re) || [''])[0];
  const [ofPictures, ofClips] = [general(/, clean uncluttered composition [^\n]*/), general(/Coherent 3D spatial perspective (?!\.)[\s\S]*?(?= Ambient Foley:)/)];
  assert.ok(/reenactment actors/.test(ofPictures) && /theatre actors/.test(ofClips) && /hanging lamps/.test(ofClips));
  const [copied] = clipsOf(closeUp(12, THINGS[12], undefined, ofClips).replaceAll(', cinematic documentary realism, no text.', ofPictures));
  assert.deepEqual([copied.videoPrompt, isObjectCloseUp(copied)], [clips[0].videoPrompt, true]);
  for (const [text, words] of [[copied.imagePrompt, wholeOf(THINGS[12])], [copied.endImagePrompt, endingOf(THINGS[12])]] as const) {
    assert.ok(flat(text).includes(flat(words)), text);
    assert.doesNotMatch(text || '', /actors|architectural|period props|anatomical/);
  }
});

test('from the clip to what Flow gets: one video with its own words, and the server still knows what it is', () => {
  for (const c of clipsOf(ALL.join('\n\n'))) {
    const three = [c.imagePrompt, c.endImagePrompt || '', c.videoPrompt].map((t) => pairPrompt(t, cleanFlowPrompt));
    const [, last, video] = agreeOnPeople(three);
    assert.deepEqual([last, video], three.slice(1));
    const videos = pairVideosOf(c.clipNumber, cameraTurnOf(c), video, '16:9');
    assert.equal(videos.length, 1);
    assert.ok(flat(videos[0].prompt).includes(flat(moveOf(THINGS[c.clipNumber]))), videos[0].prompt);
    assert.ok(flat(last).includes(flat(endingOf(THINGS[c.clipNumber]))), last);
    assert.equal(goesStraightIn(videos[0].prompt, last), true);
    for (const t of [last, videos[0].prompt]) assert.doesNotMatch(t, /\[|_create_an_image_|^Image|^Clip/);
    // the page says of every still scene that its furniture does not move: here there is none, and naming it could bring it in
    assert.match(video, /all background furniture, architectural fixtures, and tabletop props/);
    assert.doesNotMatch(videos[0].prompt, /furniture|fixtures|tabletop/);
    assert.match(videos[0].prompt, /like a photograph, with zero people present and zero human figures, fixed subject count from 0s to 8s, single continuous shot, strictly no shot changes, with subtle ambient foley of /);
  }
  // any other pair of pictures goes as it is written
  const [pair] = clipsOf(PAIR(6));
  const asWritten = pairPrompt(pair.videoPrompt, cleanFlowPrompt);
  assert.match(asWritten, /all background furniture/);
  assert.equal(pairVideosOf(6, '', asWritten, '16:9')[0].prompt, asWritten);
});

// ============================================================================================== what is one and what is not
const CLEAN = 'with no people present, cinematic documentary realism, no text.';
/** Written by hand for the tests in Flow (12/24/2026): the sextant and the pistol that came out, and the shackles. */
const BY_HAND = [
  {
    imagePrompt: `Image 968: one single old brass marine sextant from the 18th century resting on a weathered dark oak ship's plank, seen whole from the front, 50mm lens, ${CLEAN}`,
    endImagePrompt: `Image 968_END: an exact magnified crop of the first frame centred on the small engraved arc of the SAME brass sextant and the brass arm that rests on it: the same line of sight, the same angle and the same light from the LEFT, every edge and joint running in the same direction as in the first frame, only extremely close, so that this detail fills the whole frame, 100mm macro lens, ${CLEAN}`,
    videoPrompt: `Clip 968: one slow and steady push-in, the camera travels straight toward the engraved arc of one single old brass marine sextant until that detail fills the whole frame, nothing moves except the camera; every part of the sextant keeps exactly the position it has in the first frame, like a photograph, ${CLEAN}`,
  },
  {
    imagePrompt: `Image 45: one single 18th-century flintlock sea pistol lying on its side on dark weathered ship planks, seen from close by, ${CLEAN}`,
    endImagePrompt: `Image 45_END: the SAME flintlock pistol in the SAME light at the same instant, an exact magnified crop of the first frame centred on the flint: the same line of sight and the same camera angle, now seen from extremely close along the same line of sight, ${CLEAN}`,
    videoPrompt: `Clip 45: an extreme close-up, eye-level, one slow continuous push-in straight forward along the camera's own line of sight toward the flint of the pistol, the camera never changing its angle, from the whole weapon until the flint and the steel fill the entire frame, while the pistol stays nailed in place, every part of the lock is rusted solid and keeps exactly the position it has in the first frame, like a photograph; nothing opens, closes, tilts, snaps or moves, and nothing moves except fine dust drifting through the light, ${CLEAN}`,
  },
  {
    imagePrompt: `Image 48: one single pair of heavy forged 18th-century iron shackles joined by a short chain, lying on a dark wet stone floor, ${CLEAN}`,
    endImagePrompt: `Image 48_END: the SAME iron shackles in the SAME light at the same instant, now seen from extremely close, the camera only a few centimetres away, extreme macro lens, ${CLEAN}`,
    videoPrompt: `Clip 48: an extreme close-up, low angle, one slow continuous push-in, the camera travels straight toward the iron bolt of the nearest shackle, from the whole pair of shackles until the bolt fills the entire frame, while nothing moves except one drop of water, ${CLEAN}`,
  },
];

test('a super close-up is told by its words, and whatever is one has its enlargement measured by the server', () => {
  for (const c of BY_HAND) {
    assert.equal(isObjectCloseUp(c), true, c.imagePrompt);
    assert.equal(goesStraightIn(c.videoPrompt, c.endImagePrompt), true);
  }
  const [sextant] = BY_HAND;
  const not = (more: Partial<typeof sextant>, why: string) => assert.equal(isObjectCloseUp({ ...sextant, ...more }), false, why);
  not({ endImagePrompt: '' }, 'sin su imagen final');
  not({ endImagePrompt: 'Image 968_END: the same sextant with the lamp lit, 50mm lens' }, 'su imagen final no es un detalle');
  not({ videoPrompt: 'Clip 968: slow push-in toward the sextant until it fills the frame while the lamp sways' }, 'nada dice que esté quieto');
  not({ videoPrompt: 'Clip 968: a static, locked-off scene in which nothing moves except the smoke' }, 'la cámara no va hacia él');
  not({ videoPrompt: `${sextant.videoPrompt} the camera orbits half a circle, 180 degrees, around the sextant` }, 'es un giro');
  not({ imagePrompt: 'Image 968: a captain, portrayed by anonymous mature adult historical reenactment actors' }, 'hay alguien');
  not({ vfxEngine: 'LAB2_BLENDER' } as any, 'es un portal');
  for (const nothing of [null, undefined, {}]) assert.equal(isObjectCloseUp(nothing as any), false);
  const others = clipsOf([plain(2), TURN(4), PAIR(6), PORTAL(8)].join('\n\n'));
  assert.deepEqual(others.map((c) => [c.clipNumber, isObjectCloseUp(c), closeUpOfText(c.videoPrompt)]), [2, 4, 6, 8].map((n) => [n, false, false]));
});

test('a detail in the shape of an arc or of a circle is a thing, and not a turn of the camera', () => {
  for (const [name, detail] of [
    ['brass navigation quadrant', 'the engraved 90-degree arc'],
    ['brass surveying graphometer', 'the semicircular scale'],
    ['wooden compass', 'the full circle of the painted rose'],
    ['silver pocket watch', 'the half circle of scratches around its winding crown'],
  ]) {
    const [c] = clipsOf(closeUp(12, { ...THINGS[12], whole: `old ${name}`, name, detail }));
    assert.deepEqual([isObjectCloseUp(c), cameraTurnOf(c)], [true, ''], detail);
    // … so neither the page nor the server says that the place slides behind it, nor makes it in two halves
    const [, last, video] = agreeOnPeople([c.imagePrompt, c.endImagePrompt || '', c.videoPrompt].map((t) => pairPrompt(t, cleanFlowPrompt)));
    const videos = pairVideosOf(12, cameraTurnOf(c), video, '16:9');
    assert.deepEqual([videos.length, goesStraightIn(videos[0].prompt, last)], [1, true], detail);
    assert.doesNotMatch(`${c.videoPrompt} ${videos[0].prompt}`, /goes around|slides steadily/, detail);
  }
});

test('coming up to a castle, a ship, a mountain or somebody is not one of these, however still they are', () => {
  const STILL = 'until it fills the whole frame, nothing moves except the camera';
  const [CAPTAIN, HIS_CLOTHES] = ['a weathered 50-year-old ship captain', 'portrayed by an anonymous adult actor in authentic 1715 attire'];
  const others: Array<[string, string, string]> = [
    ['a ruined stone castle on a hill at dawn, wide-angle lens', 'the gate of the same castle, extremely close', 'the gate of the castle'],
    ['a three-masted galleon at anchor in a calm bay, wide-angle lens', 'the stern lantern of the same galleon, extremely close', 'the stern lantern'],
    ['a snow-covered mountain range at dawn, telephoto lens', 'the highest peak of the same range, extremely close', 'the highest peak'],
    [`${CAPTAIN}, 85mm portrait lens`, 'the grey eyes of the same captain, extremely close', 'the eyes of the captain'],
    [`one single ${CAPTAIN}, ${HIS_CLOTHES}`, `an exact magnified crop of the first frame centred on the grey eyes of the SAME captain, ${HIS_CLOTHES}`, 'the eyes of the captain'],
  ];
  for (const [image, ending, goal] of others) {
    const text = [
      `Image 12: Create an image in 16-9 horizontal aspect ratio of ${image}, no text.`,
      `Image 12_END [Frames: START_END]: Create an image in 16-9 horizontal aspect ratio of ${ending}, no text. fix the name to Final_12_create_an_image_in_16_9`,
      `Clip 12 (${at(12)}): Create a cinematic 8-second video showing a wide shot, one slow push-in, the camera travels straight toward ${goal} ${STILL}, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`,
    ].join('\n');
    const [c] = clipsOf(text);
    assert.deepEqual([isFramePairClip(c), closeUpOfText(c.videoPrompt), isObjectCloseUp(c)], [true, true, false], image);
  }
});

test('a scene of action that becomes one of these stays still: what it had saved does not bring wind and smoke into it', () => {
  const read = (raw: string, before: any[]) =>
    syncAndAuditProductionClips({ rawVoiceoverWithPauses: '', timelineText: '', rawClipsText: raw, existingClips: before, clip1Duration: 6, clipDuration: 8, references: [] } as any).find((c) => c.clipNumber === 12)!;
  const storm = read(plain(12).replace('[Duration', '[Motion: ACTION] [Duration'), []);
  assert.match(storm.videoPrompt, /while water, wind, smoke, debris, and environmental motion move naturally/);
  const alone = read(closeUp(12, THINGS[12]), []);
  for (const [text, before] of [
    [closeUp(12, THINGS[12]), [storm]],
    [closeUp(12, THINGS[12]).replace('[Duration', '[Motion: ACTION] [Duration'), []],
  ] as const) {
    const c = read(text, [...before]);
    assert.deepEqual([c.motionEnergy, c.videoPrompt, isObjectCloseUp(c)], ['action', alone.videoPrompt, true]);
  }
});

test('the tag alone is enough: the page puts the words that are missing', () => {
  const lines = [
    `Image 12: Create an image in 16-9 horizontal aspect ratio of one single bronze ship's bell on a stone floor, seen whole, 50mm lens, no text.`,
    `Image 12_END [Frames: START_END] [CloseUp: OBJECT]: Create an image in 16-9 horizontal aspect ratio of the worn rim of the same bell, macro lens, no text. fix the name to Final_12_create_an_image_in_16_9`,
    `Clip 12 (${at(12)}): Create a cinematic 8-second video showing a close-up, the camera moves slowly toward the rim of the bell. ${MOTION.join(' ')} No speech, no text. [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name`,
  ];
  const [c] = clipsOf(lines.join('\n'));
  assert.equal(isObjectCloseUp(c), true);
  assert.match(c.endImagePrompt || '', /an exact magnified crop of the first frame centred on one detail of the SAME object, the same line of sight[^.]*the worn rim of the same bell/);
  assert.match(c.videoPrompt, /showing one slow and steady push-in, the camera travels straight toward one detail of the object until that detail fills the whole frame, nothing moves except the camera[^.]*the camera moves slowly toward the rim of the bell/);
  assert.doesNotMatch(c.videoPrompt, /natural physical motion|move naturally/);
  assert.equal(goesStraightIn(c.videoPrompt, c.endImagePrompt || ''), true);
  assert.equal(detectPromptSceneHasHumanSubjects(`${c.imagePrompt} ${c.videoPrompt}`), false);
  // read again it is the same, without its tag in the saved text
  const saved = buildRawClipsTextWithHeader([c], undefined, 'HYBRID_PEOPLE_OMNI_REST_LOWER', 6, 8, []);
  const [again] = clipsOf(saved);
  assert.deepEqual([again.imagePrompt, again.endImagePrompt, again.videoPrompt], [c.imagePrompt, c.endImagePrompt, c.videoPrompt]);
  // an ending picture that does not even begin as one
  const short = clipsOf(lines.join('\n').replace(/: Create an image in 16-9 horizontal aspect ratio of the worn rim/, ': The worn rim'))[0];
  assert.match(short.endImagePrompt || '', /^Image 12_END: Create an image in 16-9 horizontal aspect ratio an exact magnified crop of the first frame[^.]*The worn rim of the same bell/);
  assert.equal(isObjectCloseUp(short), true);
  // «extremely close» does not ask for an enlargement: that is how the pistol came from another angle and moved by itself
  const near = clipsOf(lines.join('\n').replace('the worn rim of the same bell, macro lens', 'the worn rim of the same bell, seen from extremely close, extreme macro lens'))[0];
  assert.match(near.endImagePrompt || '', /an exact magnified crop of the first frame[^.]*the worn rim of the same bell, seen from extremely close/);
  assert.equal(isObjectCloseUp(near), true);
  // however Gemini writes it, or in the line of the clip
  for (const tag of ['[CloseUp: BELL]', '[Close-Up: OBJECT]', '[Close up: object]', '[CLOSEUP:OBJECT]']) {
    assert.equal(isObjectCloseUp(clipsOf(lines.join('\n').replace('[CloseUp: OBJECT]', tag))[0]), true, tag);
  }
  assert.equal(closeUpOfText(clipsOf([lines[0], lines[1].replace(' [CloseUp: OBJECT]', ''), lines[2].replace('[Duration', '[CloseUp: OBJECT] [Duration')].join('\n'))[0].videoPrompt), true);
  // … or only in the line of its first picture, from which nothing of it goes to Flow
  for (const image of [`${lines[0]} [CloseUp: OBJECT] fix the name`, lines[0].replace('Image 12:', 'Image 12 [CloseUp: OBJECT]:')]) {
    const [first] = clipsOf([image, lines[1].replace(' [CloseUp: OBJECT]', ''), lines[2]].join('\n'));
    assert.deepEqual([first.imagePrompt, first.endImagePrompt, first.videoPrompt], [c.imagePrompt, c.endImagePrompt, c.videoPrompt], image);
  }
  // without it, it is a pair of pictures like any other
  assert.equal(isObjectCloseUp(clipsOf(lines.join('\n').replace(' [CloseUp: OBJECT]', ''))[0]), false);
  // a turn with both tags is a turn
  assert.equal(cameraTurnOf(clipsOf(TURN(14).replace('[Turn: HALF]', '[Turn: HALF] [CloseUp: OBJECT]'))[0]), 'HALF');
});

test('its tags may come before the colon in the other two lines as well, with or without the time', () => {
  const [first, last, video] = closeUp(12, THINGS[12]).split('\n');
  const [asAlways] = clipsOf([first, last, video].join('\n'));
  const tags = '[Frames: START_END] [CloseUp: OBJECT]';
  for (const [image, clip] of [
    [`Image 12 ${tags}:`, `Clip 12 (${at(12)}) ${tags} [Model: Veo 3.1 - Lite [Lower Priority]]:`],
    ['Image 12 [CloseUp: OBJECT]:', `Clip 12 [CloseUp: OBJECT] [Time: ${at(12)}]:`],
  ]) {
    const [c] = clipsOf([first.replace(/^Image 12:/, image), last, video.replace(/^Clip 12 \([^)]*\):/, clip)].join('\n'));
    assert.deepEqual([c.imagePrompt, c.endImagePrompt, c.videoPrompt, c.timeRange], [asAlways.imagePrompt, asAlways.endImagePrompt, asAlways.videoPrompt, at(12)]);
  }
});

test('correcting its picture and its clip keeps the ending picture; an ordinary scene in its place takes it away', () => {
  const read = (raw: string, before: any[]) =>
    syncAndAuditProductionClips({ rawVoiceoverWithPauses: '', timelineText: '', rawClipsText: raw, existingClips: before, clip1Duration: 6, clipDuration: 8, references: [] } as any).find((c) => c.clipNumber === 12)!;
  const [first, last, video] = closeUp(12, THINGS[12]).split('\n');
  const one = read([first, last, video].join('\n'), []);
  assert.equal(isObjectCloseUp(one), true);
  const corrected = read([first.replace('low warm light', 'cold grey light'), video.replace('creaking timbers', 'distant wind')].join('\n'), [one]);
  assert.match(corrected.imagePrompt, /cold grey light/);
  assert.equal(corrected.endImagePrompt, one.endImagePrompt);
  assert.equal(isObjectCloseUp(corrected), true);
  assert.equal(read(plain(12), [one]).endImagePrompt, '');
  // another object in the same clip needs an ending picture of its own, and the audit says so
  const [bell, , toTheBell] = closeUp(12, THINGS[200]).split('\n');
  const another = read([bell, toTheBell].join('\n'), [one]);
  assert.deepEqual([another.endImagePrompt, isObjectCloseUp(another), closeUpOfText(another.videoPrompt)], ['', false, true]);
  // also when its words do not say it as the recipe does, or when only its tag says what it is and the page put the rest
  const byHand = (name: string, detail: string) =>
    closeUp(12, { ...THINGS[12], whole: `old ${name}`, name, detail }, '', '')
      .replace(/showing .*? nothing moves/, `showing one slow continuous push-in straight forward toward ${detail} of the ${name}, the camera never changing its angle, until it fills the entire frame, nothing moves`)
      .split('\n');
  const onlyTag = (name: string) => [
    `Image 12: Create an image of an old ${name} on a stone floor, 50mm lens, no text.`,
    `Image 12_END [Frames: START_END] [CloseUp: OBJECT]: Create an image of the lock of the ${name}, no text.`,
    `Clip 12 (${at(12)}): Create a cinematic 8-second video showing a slow approach to the ${name}, no text. [CloseUp: OBJECT] [Duration: 8s] fix the name`,
  ];
  for (const [mine, other] of [
    [byHand('flintlock pistol', 'the grey flint'), byHand('iron key', 'the teeth')],
    [onlyTag('musket'), onlyTag('iron chest')],
  ]) {
    const was = read(mine.join('\n'), []);
    assert.equal(isObjectCloseUp(was), true, was.videoPrompt);
    assert.equal(read([mine[0].replace('no text', 'cold light, no text'), mine[2]].join('\n'), [was]).endImagePrompt, was.endImagePrompt);
    assert.equal(read([other[0], other[2]].join('\n'), [was]).endImagePrompt, '', other[2]);
  }
  // and any other pair of pictures goes on as before: written again as a scene like this one, it needs its own
  const pair = read(PAIR(12), []);
  assert.equal(read([first, video].join('\n'), [pair]).endImagePrompt, '');
});

// ============================================================================================== the audit
const auditOf = (scenes: Record<number, string>, promptConfig: Record<string, string>, opts: { min?: number; upTo?: number; createdAt?: string } = {}) => {
  const sec = (opts.min ?? 20) * 60;
  const raw = Array.from({ length: opts.upTo ?? 30 }, (_, i) => scenes[i + 1] || plain(i + 1)).join('\n\n');
  const clips = clipsOf(raw);
  while (clips.length < 30) clips.push({ id: `c${clips.length + 1}`, clipNumber: clips.length + 1, imagePrompt: '', videoPrompt: '' } as any);
  return auditStage6Prompts(clips, { totalDocSec: sec, rawText: raw, cinemaV2: true, cameraTurns: false, sceneQuotas: sceneQuotasOf({ createdAt: opts.createdAt || OLDER, promptConfig }, true, sec) });
};
const lacking = (r: { warnings: string[] }) => (r.warnings.find((w) => w.startsWith('Escenas obligatorias que faltan')) || '').split('. Si aún')[0];

test('the audit says how many are missing, and how many there are in its line', () => {
  const { 12: sextant, 45: pistol, 90: shackles } = THINGS;
  const portals = { 3: PORTAL(3), 7: PORTAL(7), 11: PORTAL(11) };
  const none = auditOf(portals, CLOSE_UPS);
  assert.equal(lacking(none), 'Escenas obligatorias que faltan: 3 super acercamientos a objetos (hay 0 de 3)');
  assert.match(none.summaryLine, /🔎 super acercamientos: 0\/3\) · /);
  const some = auditOf({ ...portals, 14: closeUp(14, sextant), 19: closeUp(19, pistol) }, CLOSE_UPS);
  assert.equal(lacking(some), 'Escenas obligatorias que faltan: 1 super acercamiento a un objeto (hay 2 de 3)');
  assert.match(some.summaryLine, /🔎 super acercamientos: 2\/3/);
  assert.deepEqual(some.closeUpClips, [14, 19]);
  assert.match(some.warnings.join('\n'), /En un giro o un super acercamiento que salga de una escena que ya lo tenía, pulsa después/);
  const all = auditOf({ ...portals, 14: closeUp(14, sextant), 19: closeUp(19, pistol), 24: closeUp(24, shackles) }, CLOSE_UPS);
  assert.equal(lacking(all), '');
  assert.match(all.summaryLine, /🔎 super acercamientos: 3\/3/);
  // any other pair of pictures does not count, and with prompts still to come nothing is missing yet
  assert.equal(lacking(auditOf({ ...portals, 14: PAIR(14), 19: closeUp(19, pistol) }, CLOSE_UPS)), 'Escenas obligatorias que faltan: 2 super acercamientos a objetos (hay 1 de 3)');
  assert.equal(lacking(auditOf(portals, CLOSE_UPS, { upTo: 20 })), '');
  // … beside the other two kinds
  const three = auditOf({ 14: closeUp(14, sextant) }, { ...CLOSE_UPS, PORTALES_INTERVALO_MIN: '8', GIROS_INTERVALO_MIN: '8' });
  assert.equal(
    lacking(three),
    'Escenas obligatorias que faltan: 3 escenas portal (hay 0 de 3), 1 cuarto de vuelta (hay 0 de 1), 1 media vuelta (hay 0 de 1), 1 vuelta completa (hay 0 de 1), 2 super acercamientos a objetos (hay 1 de 3)'
  );
  assert.match(three.summaryLine, /🌀 portales: 0\/3 · 🎥 giros: [^·]* · 🔎 super acercamientos: 1\/3/);
  // a very short documentary has none, and none is asked for
  const short = auditOf({ 14: closeUp(14, sextant) }, CLOSE_UPS, { min: 1.5 });
  assert.doesNotMatch(`${short.summaryLine} ${short.warnings.join(' ')}`, /super acercamiento/i);
});

test('one without its ending picture is pointed out, and does not count', () => {
  const bare = closeUp(14, THINGS[12]).split('\n').filter((l) => !/_END/.test(l)).join('\n');
  const r = auditOf({ 14: bare, 19: closeUp(19, THINGS[45]) }, CLOSE_UPS);
  assert.ok(r.warnings.some((w) => /^Super acercamientos sin su imagen final \(«Image NN_END»\): clips 14\. /.test(w)), r.warnings.join('\n'));
  assert.deepEqual(r.closeUpClips, [19]);
  assert.doesNotMatch(auditOf({ 14: bare }, {}).warnings.join('\n'), /Super acercamientos/);
});

test('six of them in the words of the recipe are not repeated scenes; the same object twice is', () => {
  const things = Object.values(THINGS);
  const spots = [2, 8, 13, 18, 23, 28];
  // (every other scene shows something of its own)
  const others = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 1, plain(i + 1).replace('an old stone lighthouse', `quay${i} with cranes${i}, barrels${i} and gulls${i}`)]));
  const scenes = (list: Thing[]): Record<number, string> => ({ ...others, ...Object.fromEntries(list.map((t, i) => [spots[i], closeUp(spots[i], t)])) });
  const doc = (list: Thing[]) => auditOf(scenes(list), CLOSE_UPS, { min: 51 });
  const repeated = (r: Pick<ReturnType<typeof auditStage6Prompts>, 'redundantPairs'>) =>
    r.redundantPairs.filter((p) => spots.includes(p.clipA) && spots.includes(p.clipB)).map((p) => [p.clipA, p.clipB]);
  assert.deepEqual(repeated(doc(things)), []);
  // the same surface under all of them, and compared with the words of the recipe around the object they would be
  const samePlanks = things.map((t) => ({ ...t, on: 'dark weathered ship planks' }));
  assert.deepEqual(repeated(doc(samePlanks)), []);
  assert.ok(repeated({ redundantPairs: detectRedundantPromptScenes(clipsOf(Object.values(scenes(samePlanks)).join('\n\n'))) }).length > 0);
  assert.deepEqual(repeated(doc([things[0], things[1], { ...things[0], on: 'dark weathered ship planks' }])), [[2, 13]]);
});

// ============================================================================================== without the setting
const byHand = (n: number, t: Thing) => closeUp(n, t, '', '');
/**
 * Special scenes of every kind in the clips a documentary already has, also two super close-ups written by hand: right
 * before the clip a next batch starts from, where they would take a place from another scene if they counted.
 */
const MIXED: Record<number, string> = { 4: PAIR(4), 9: TURN(9), 14: PORTAL(14), 20: byHand(20, THINGS[12]), 40: byHand(40, THINGS[45]) };
const mixed = (from: number, to: number, scenes = MIXED) => Array.from({ length: to - from + 1 }, (_, i) => from + i).map((n) => scenes[n] || plain(n)).join('\n\n');
const WITHOUT: Array<[string, Record<string, string>, string]> = [
  ['sin Dirección V2', { ...V2, CINEMA_DIRECTION_V2: '' }, TODAY],
  ['V2 de antes de los giros', V2, OLDER],
  ['V2 sin ajustes', V2, TODAY],
  ['solo portales', { ...V2, PORTALES_INTERVALO_MIN: '8' }, OLDER],
  ['solo giros', { ...V2, GIROS_INTERVALO_MIN: '12' }, TODAY],
  ['portales y giros', { ...V2, PORTALES_INTERVALO_MIN: '8', GIROS_INTERVALO_MIN: '8' }, TODAY],
];

test('without the setting the whole order of Etapa 6 and its next batches are the ones of before, letter by letter', () => {
  const raw = mixed(1, 40);
  for (const [name, promptConfig, createdAt] of WITHOUT) {
    for (const clips of [14, 75, 383]) {
      const fresh = makeDoc(clips, promptConfig, { createdAt });
      const text = buildStagePromptText(8, fresh);
      assert.equal(text, oldSync.buildStagePromptText(8, fresh), `${name}, ${clips} clips`);
      assert.doesNotMatch(text, /super close-up|CloseUp|SUPER CLOSE/i);
      if (clips < 75) continue;
      const doc = { ...fresh, clips: clipsOf(raw), rawClipsText: raw };
      for (const stage8StartClip of [21, 41]) {
        const next = buildStagePromptText(8, doc, undefined, { stage8StartClip });
        assert.equal(next, oldSync.buildStagePromptText(8, doc, undefined, { stage8StartClip }), `${name}, ${clips} clips, desde el ${stage8StartClip}`);
      }
    }
  }
});

test('without the setting the audit is the one of before, word for word, and what Gemini writes is read the same', () => {
  const raw = mixed(1, 40);
  const clips = clipsOf(raw);
  const withoutId = (list: any[]) => list.map(({ id: _id, ...c }) => c);
  assert.deepEqual(withoutId(clips), withoutId(clipsOf(raw, oldParsers.parseClipsFromRawText)));
  assert.equal(clips.filter(isObjectCloseUp).length, 2);
  for (const [name, promptConfig, createdAt] of WITHOUT) {
    for (const sec of [90, 1200, 3060]) {
      const cinemaV2 = Boolean(promptConfig.CINEMA_DIRECTION_V2);
      const opts = { totalDocSec: sec, rawText: raw, cinemaV2, cameraTurns: cinemaV2 && createdAt === TODAY };
      const quotas = sceneQuotasOf({ createdAt, promptConfig }, cinemaV2, sec);
      const { closeUps, ...before } = quotas;
      assert.deepEqual([before, closeUps], [oldCatalogue.sceneQuotasOf({ createdAt, promptConfig }, cinemaV2, sec), 0], name);
      const report = auditStage6Prompts(clips, { ...opts, sceneQuotas: quotas });
      assert.deepEqual(report, oldCatalogue.auditStage6Prompts(clips, { ...opts, sceneQuotas: before }), `${name}, ${sec} s`);
      assert.equal('closeUpClips' in report, false);
    }
  }
});

test('without the setting the next orders of the extension are the ones of before, letter by letter', () => {
  const nextOrderOf = (source: string) => {
    const helpers = source.slice(source.indexOf('  // ---- Stage 8 asked in parts'), source.indexOf('  function watchForNewResponse('));
    const from = source.indexOf('            // Stage 8 Auto-Continuation (when');
    const to = source.indexOf('            const prevStage8Text =', from);
    assert.ok(helpers.length > 1000 && from > 0 && to > from);
    const run = new Function('stageNum', 'rawTurnText', 'meta', 'chrome', 'reportStatus', 'executeSinglePromptOrder', `${helpers}\n${source.slice(from, to)}`);
    return (answer: string, meta: any): any => {
      const sent: any[] = [];
      run(8, answer, meta, { runtime: { sendMessage: () => Promise.resolve() } }, () => {}, (o: any) => sent.push(o));
      return sent[0] || null;
    };
  };
  const now = nextOrderOf(fs.readFileSync(path.join(process.cwd(), 'chrome-extension/gemini-content.js'), 'utf8'));
  const before = nextOrderOf(fs.readFileSync(path.join(tmp, 'chrome-extension/gemini-content.js'), 'utf8'));
  for (const [name, promptConfig, createdAt] of WITHOUT) {
    for (const clips of [75, 383]) {
      const master = buildStagePromptText(8, makeDoc(clips, promptConfig, { createdAt }));
      let meta: any = { expectedClipCount: clips, rawPrompt: master, taskType: 'STAGE_GENERATION' };
      let from = 1;
      for (let part = 1; ; part++) {
        const scenes = Object.fromEntries([PAIR, TURN, PORTAL].map((make, i) => [from + 5 + i * 9, make(from + 5 + i * 9)]).concat([[from + 32, byHand(from + 32, THINGS[12])]]));
        const answer = mixed(from, Math.min(clips, from + 49), scenes as Record<number, string>);
        const next = now(answer, meta);
        assert.deepEqual(next, before(answer, meta), `${name}, ${clips} clips, parte ${part}`);
        if (!next) break;
        assert.doesNotMatch(next.prompt, /super close-up/i);
        from = next.prevMaxClipNum + 1;
        meta = next;
      }
      assert.ok(from > clips - 50, `${name}: llega hasta el final`);
    }
  }
});
