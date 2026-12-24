// The rule of the camera turns on the page (12/24/2026): what Stage 8 asks Gemini in a V2 documentary, and what the
// Stage 6 audit says when a compulsory scene is missing.
// Run: npx tsx --test tests/cameraTurnsPage.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditStage6Prompts, buildShotDirectionClause, buildShotDirectionContinuationClause } from '../src/utils/shotCatalogue';
import { parseClipsFromRawText, buildRawClipsTextWithHeader, sanitizeVideoClipPromptForFlowSafety } from '../src/utils/smartParsers';
import { cleanFlowPrompt } from '../server/geminiProduction';
import { agreeOnPeople, pairPrompt, pairVideosOf } from '../server/turnScenes';
import { cameraTurnOf, cameraTurnOfText } from '../src/utils/cameraTurns';

const base = { totalDocSec: 1200, expectedTotalClips: 120, brollSceneNumbers: [15, 30] };

test('only a V2 documentary of two minutes or more is asked for the turns', () => {
  const v2 = buildShotDirectionClause({ ...base, cinemaV2: true });
  assert.match(v2, /CAMERA TURNS AROUND ONE SUBJECT \(MANDATORY, EXACTLY 3 SCENES IN THIS DOCUMENTARY: ONE QUARTER TURN, ONE HALF TURN, ONE FULL TURN\)/);
  assert.match(v2, /Image NN_END \[Frames: START_END\] \[Turn: QUARTER \| HALF \| FULL\]/);
  assert.doesNotMatch(buildShotDirectionClause(base), /CAMERA TURN|\[Turn:/);
  assert.doesNotMatch(buildShotDirectionClause({ ...base, totalDocSec: 90, cinemaV2: true }), /MANDATORY, EXACTLY 3 SCENES/);
});

test('the sentences Gemini has to write are the ones the page and the production recognise', () => {
  const v2 = buildShotDirectionClause({ ...base, cinemaV2: true });
  for (const kind of ['QUARTER', 'HALF', 'FULL'] as const) {
    const m = v2.match(new RegExp(`${kind} = "(the camera orbits[^"]+)"`));
    assert.ok(m, kind);
    assert.equal(cameraTurnOfText(m![1]), kind);
  }
});

test('the following batches ask only for the turns still missing', () => {
  const next = (usedCameraTurns: string[], batchEndClip = 100) =>
    buildShotDirectionContinuationClause({ ...base, nextStartClip: 51, batchEndClip, cinemaV2: true, usedCameraTurns });
  const pending = next(['QUARTER']);
  assert.match(pending, /STILL PENDING \(MANDATORY: ONE HALF TURN, ONE FULL TURN\)/);
  assert.match(pending, /\[Turn: HALF \| FULL\]/);
  assert.doesNotMatch(pending, /QUARTER = /);
  assert.doesNotMatch(pending, /THIS IS THE LAST BATCH: none may be left out/);
  assert.match(next(['QUARTER', 'HALF'], 120), /THIS IS THE LAST BATCH: none may be left out/);
  assert.match(next(['QUARTER', 'HALF', 'FULL']), /were already placed in earlier clips/);
  assert.doesNotMatch(buildShotDirectionContinuationClause({ ...base, nextStartClip: 51, batchEndClip: 100 }), /CAMERA TURN/);
});

const TAIL = 'cinematic documentary realism, no text, no spoken voice, no human speech, no music.';
const turn = (n: string, kind: string, how: string, range: string) =>
  [
    `Image ${n}: Create an image in 16-9 horizontal aspect ratio of a lighthouse keeper seen exactly from the FRONT in the centre of the frame, 35mm lens, ${TAIL} fix the name to Inicial_${n}_create_an_image_in_16_9`,
    `Image ${n}_END [Frames: START_END] [Turn: ${kind}]: Create an image in 16-9 horizontal aspect ratio of the same instant seen from where the turn takes the camera, the open sea beyond him, 35mm lens, ${TAIL} fix the name to Final_${n}_create_an_image_in_16_9`,
    `Clip ${n} (${range}): Generate a video in 16-9 horizontal aspect ratio across 10 seconds showing a full shot, the camera orbits ${how} around the lighthouse keeper to the camera's right, while he stays in place and only his coat moves [Frames: START_END] [Turn: ${kind}] [Duration: 10s] [Model: Veo 3.1 - Lite [Lower Priority]], ${TAIL} fix the name to Clip_${n}_generate_a_video_in_16_9`,
  ].join('\n');
const TURNS = [
  turn('02', 'QUARTER', 'a quarter of a circle, 90 degrees,', '00:06 - 00:16'),
  turn('03', 'HALF', 'half a circle, 180 degrees,', '00:16 - 00:26'),
  turn('04', 'FULL', 'a full circle, 360 degrees,', '00:26 - 00:36'),
];
const audit = (raw: string, more: object = {}) =>
  auditStage6Prompts(parseClipsFromRawText(raw, [], 6, 10, []), { totalDocSec: 600, rawText: raw, cinemaV2: true, ...more });
const compulsory = (r: { warnings: string[] }) => r.warnings.find((w) => w.startsWith('Escenas obligatorias')) || '';

test('a turn survives the page: from Gemini’s answer to the clip, and back to text', () => {
  const clips = parseClipsFromRawText(TURNS.join('\n'), [], 6, 10, []);
  assert.deepEqual(clips.map((c) => cameraTurnOf(c)), ['QUARTER', 'HALF', 'FULL']);
  const again = parseClipsFromRawText(buildRawClipsTextWithHeader(clips, undefined, 'HYBRID_PEOPLE_OMNI_REST_LOWER', 6, 10, []), [], 6, 10, []);
  assert.deepEqual(again.map((c) => cameraTurnOf(c)), ['QUARTER', 'HALF', 'FULL']);
});

test('the tags of a turn may come before the colon in the other two lines as well, with or without the time', () => {
  const plain = TURNS[1].split('\n');
  const tags = '[Frames: START_END] [Turn: HALF]';
  const first = plain[0].replace(/^Image 03:/, `Image 03 ${tags}:`);
  const clip = (head: string) => plain[2].replace(/^Clip 03 \(00:16 - 00:26\):/, head);
  for (const last of [
    clip(`Clip 03 (00:16 - 00:26) ${tags} [Model: Veo 3.1 - Lite [Lower Priority]]:`),
    clip(`Clip 03 ${tags} [Time: 00:16 - 00:26]:`),
  ]) {
    const [c] = parseClipsFromRawText([first, plain[1], last].join('\n'), [], 6, 10, []);
    assert.match(c.imagePrompt, /lighthouse keeper/);
    assert.equal(cameraTurnOf(c), 'HALF');
    assert.equal(c.timeRange, '00:16 - 00:26');
  }
  // any other line keeps being read as always
  const broll = 'Image 15 [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio of a brass sextant on a table. fix the name to Broll_15_create_an_image_in_16_9';
  assert.equal(parseClipsFromRawText(broll, [], 6, 10, []).some((c) => /Frames|Turn/.test(c.imagePrompt)), false);
});

test('a turn is not told that its background stays still, and cleaning it twice changes nothing', () => {
  const [c] = parseClipsFromRawText(TURNS[2], [], 6, 10, []);
  assert.match(c.videoPrompt, /the background slides steadily across the frame/);
  assert.doesNotMatch(c.videoPrompt, /gravity-locked/);
  const again = sanitizeVideoClipPromptForFlowSafety(c.videoPrompt, [], undefined, { clipNumber: 4, durationSec: 10 });
  assert.equal(again, c.videoPrompt);
  assert.equal((again.match(/the whole place stays solid/g) || []).length, 1);
  const still = sanitizeVideoClipPromptForFlowSafety('Clip 07: Generate a video in 16-9 horizontal aspect ratio across 10 seconds showing a wide shot, slow push-in toward a brass sextant. fix the name to Clip_07_generate_a_video_in_16_9', [], undefined, { clipNumber: 7, durationSec: 10 });
  assert.match(still, /gravity-locked/);
  assert.doesNotMatch(still, /slides steadily/);
});

test('from Gemini’s answer to what Flow gets: the scene’s own words, a turn’s ending, and people in all three or in none', () => {
  const [c] = parseClipsFromRawText(TURNS[1], [], 6, 10, []);
  const three = [c.imagePrompt, c.endImagePrompt || '', c.videoPrompt].map((t) => pairPrompt(t, cleanFlowPrompt));
  for (const t of three) assert.doesNotMatch(t, /_create_an_image_|_generate_a_video_|\[|^Image|^Clip/);
  const [first, last, video] = agreeOnPeople(three);
  for (const t of [first, last, video]) assert.doesNotMatch(t, /no people present|zero human figures/);
  const [v] = pairVideosOf(3, 'HALF', video, '16:9');
  assert.match(v.prompt, /orbits half a circle, 180 degrees, around the lighthouse keeper/);
  assert.match(v.prompt, /the background slides steadily from left to right behind the subject/);
  assert.doesNotMatch(v.prompt, /stays solid and still|gravity-locked/);
  assert.equal((v.prompt.match(/no spoken voice/g) || []).length, 1);
  // a scene without anybody keeps saying so
  const ship = ['a ship at anchor, with no people present, 8k', 'the same ship from astern, with no people present', 'the camera orbits half a circle, 180 degrees, around the ship, with no people present and zero human figures'];
  assert.deepEqual(agreeOnPeople(ship), ship);
});

test('the audit counts the turns and names the compulsory scenes that are missing', () => {
  const portal = [
    'Image 05A [Engine: LAB2_VFX] [Portal: GLASS_PASS] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio of a rain-streaked window in the centre of the frame. fix the name to PlacaA_05_create_an_image_in_16_9',
    'Image 05B [Engine: LAB2_VFX] [Portal: GLASS_PASS] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio of the harbour beyond it. fix the name to PlacaB_05_create_an_image_in_16_9',
    'VFX 05 (00:36 - 00:46) [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Duration: 10s]: Steady push through the glass.',
  ].join('\n');
  const whole = audit([...TURNS, portal].join('\n'));
  assert.deepEqual(whole.cameraTurnClips, { QUARTER: [2], HALF: [3], FULL: [4] });
  assert.equal(compulsory(whole), '');
  assert.match(whole.summaryLine, /🎥 giros ¼✅ ½✅ 1✅/);
  const some = audit([TURNS[0], TURNS[2]].join('\n'));
  assert.match(compulsory(some), /una escena portal, una media vuelta\./);
  assert.match(some.summaryLine, /¼✅ ½❌ 1✅/);
  // a documentary of before V2, or a very short one: nothing is asked and nothing is said
  for (const r of [audit(TURNS[0], { cinemaV2: false }), audit(TURNS[0], { totalDocSec: 60 })]) {
    assert.equal(compulsory(r), '');
    assert.doesNotMatch(r.summaryLine, /giros/);
  }
});

test('a turn written without its ending picture is pointed out', () => {
  const lines = TURNS[1].split('\n');
  const r = audit([lines[0], lines[2]].join('\n'));
  assert.ok(r.warnings.some((w) => /sin su imagen final[^:]*: clips 3\./.test(w)));
  assert.deepEqual(r.cameraTurnClips.HALF, []);
});
