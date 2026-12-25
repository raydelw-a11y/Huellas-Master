// The rule of the camera turns on the page (12/24/2026): what Stage 8 asks Gemini in a V2 documentary, and what the
// Stage 6 audit says when a compulsory scene is missing.
// Run: npx tsx --test tests/cameraTurnsPage.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditStage6Prompts, buildShotDirectionClause, buildShotDirectionContinuationClause } from '../src/utils/shotCatalogue';
import {
  buildRawClipsTextWithHeader,
  parseClipsFromRawText,
  resolveClipFlowVideoEngine,
  sanitizeVideoClipPromptForFlowSafety,
  syncAndAuditProductionClips,
} from '../src/utils/smartParsers';
import { cleanFlowPrompt } from '../server/geminiProduction';
import { agreeOnPeople, pairPrompt, pairVideosOf } from '../server/turnScenes';
import { asksForCameraTurns, cameraGoesLeft, cameraTurnOf, cameraTurnOfText, turnOfSomebodyIdle } from '../src/utils/cameraTurns';

const base = { totalDocSec: 1200, expectedTotalClips: 120, brollSceneNumbers: [15, 30] };

test('only a V2 documentary of two minutes or more is asked for the turns', () => {
  const v2 = buildShotDirectionClause({ ...base, cinemaV2: true, cameraTurns: true });
  assert.match(v2, /CAMERA TURNS AROUND ONE SUBJECT \(MANDATORY, EXACTLY 3 SCENES IN THIS DOCUMENTARY: ONE QUARTER TURN, ONE HALF TURN, ONE FULL TURN\)/);
  assert.match(v2, /Image NN_END \[Frames: START_END\] \[Turn: QUARTER \| HALF \| FULL\]/);
  assert.doesNotMatch(buildShotDirectionClause(base), /CAMERA TURN|\[Turn:/);
  assert.doesNotMatch(buildShotDirectionClause({ ...base, totalDocSec: 90, cinemaV2: true, cameraTurns: true }), /MANDATORY, EXACTLY 3 SCENES/);
});

test('the rule is only for V2 documentaries begun since it exists: an older one does not hear of it in any place', () => {
  assert.equal(asksForCameraTurns({ createdAt: '2026-12-24T16:00:00.000Z' }, true), true);
  assert.equal(asksForCameraTurns({ createdAt: '2026-12-23T19:21:55.725Z' }, true), false);
  assert.equal(asksForCameraTurns({ createdAt: '2026-12-24T16:00:00.000Z' }, false), false);
  for (const doc of [{}, { createdAt: '' }, null, undefined]) assert.equal(asksForCameraTurns(doc as any, true), false);
  const v2 = { ...base, cinemaV2: true };
  for (const text of [buildShotDirectionClause(v2), buildShotDirectionContinuationClause({ ...v2, nextStartClip: 51, batchEndClip: 120 })]) {
    assert.doesNotMatch(text, /camera turn|\[Turn:|quarter of a circle/i);
  }
  assert.match(buildShotDirectionClause(v2), /controlled orbital shot around a witness/);
});

test('the sentences Gemini has to write are the ones the page and the production recognise', () => {
  const v2 = buildShotDirectionClause({ ...base, cinemaV2: true, cameraTurns: true });
  for (const kind of ['QUARTER', 'HALF', 'FULL'] as const) {
    const m = v2.match(new RegExp(`${kind} = "(the camera orbits[^"]+)"`));
    assert.ok(m, kind);
    assert.equal(cameraTurnOfText(m![1]), kind);
    // the side that came out right around somebody who walks (12/24/2026)
    assert.equal(cameraGoesLeft({ videoPrompt: m![1] }), true);
  }
});

test('around whom and where: a person who never stops doing something, who walks above all, with the open land on the right, in an open place', () => {
  const v2 = { ...base, cinemaV2: true, cameraTurns: true };
  const first = buildShotDirectionClause(v2);
  const onlyQuarter = buildShotDirectionContinuationClause({ ...v2, nextStartClip: 51, batchEndClip: 120, usedCameraTurns: ['HALF', 'FULL'] });
  const onlyFull = buildShotDirectionContinuationClause({ ...v2, nextStartClip: 51, batchEndClip: 120, usedCameraTurns: ['HALF', 'QUARTER'] });
  for (const text of [first, onlyQuarter, onlyFull]) {
    // (the user, 12/24/2026: «Veo que todos los giros están sentados?»; now that every turn is made of quarters, who walks
    // came out best in all three: a woman along the beach, all the way round)
    assert.match(text, /WALKING is the best of all, in every kind of turn, and MOST of them go round somebody who WALKS or marches: slowly, along the middle of ONE STRAIGHT, wide, flat path/);
    assert.match(text, /The TWO SIDES OF THE PATH ARE CLEARLY DIFFERENT[^.]*along the RIGHT side of the frame the WIDE OPEN LAND[^.]*along the LEFT side something LOW and well away from the person/);
    assert.match(text, /When nobody can walk in that scene, somebody who STANDS in the same spot[^.]*, with a thing HELD IN THE HANDS[^.]* repeats[^.]*\. NOTHING else fixed in front of the person or around/);
    assert.match(text, /ONE turn at the most in the whole documentary goes round somebody SEATED, on ONE low thing fixed on the ground[^.]*with both its ends showing/);
    // (the user, of a major who wrote: «se transforma el papel que está escribiendo»)
    assert.match(text, /WHAT THE HANDS HOLD never changes: ONE thing, or none, thick and of a plain shape[^.]*\. NEVER anything thin[^.]*nor paper/);
    assert.match(text, /EVERYTHING ELSE IS FAR, SMALL AND WHOLE: nothing big or near beside the person, and nothing near cut by an edge of the frame/);
    assert.match(text, /full body with free ground below the feet/);
    assert.match(text, /a raised river road with a low bank along its LEFT side/);
  }
  // where the open land ends up, and where the path goes, in the ending picture of each kind
  for (const [text, quarter, wide] of [[first, true, 'a HALF or a FULL'], [onlyQuarter, true, ''], [onlyFull, false, 'a FULL']] as const) {
    assert.equal(/which ends up as the whole background/.test(text), quarter);
    assert.equal(/in the Image NN_END of a QUARTER it crosses the whole frame, level, under the feet/.test(text), quarter);
    assert.equal(text.includes(`; in the one of ${wide || 'a'} `), Boolean(wide));
    assert.equal(/it passes along BOTH/.test(text), text !== onlyQuarter);
  }
  // the sea behind a fisherman in profile and again from behind: every take dissolved (12/24/2026)
  const onItsSide = /EVERY LONG THING ON ITS SIDE: whatever is long in the place \(the sea, a river, a road, a wall, the edge of a wood, a row of houses\)[^.]* runs along ONE side of Image NN, better the RIGHT one[^.]*NEVER told as behind the camera too/;
  const onlyLeft = /ran along the RIGHT side is in Image NN_END "now ONLY on the LEFT side of the frame", running away in perspective from the left edge toward the horizon, and NEVER straight across behind the subject[^.]*\. Straight ahead, beyond the subject, is what was behind the camera, which is ANOTHER thing/;
  const across = /ran along the RIGHT side runs in Image NN_END straight across behind the subject/;
  for (const [text, quarter, wide] of [[first, true, true], [onlyQuarter, true, false], [onlyFull, false, true]] as const) {
    assert.match(text, onItsSide);
    assert.equal(across.test(text), quarter);
    assert.equal(onlyLeft.test(text), wide);
    // what the recipe gives as an example says the same
    assert.doesNotMatch(text, /headland|open channel|ship at anchor/);
  }
  assert.match(onlyFull, /FULL = the exact REVERSE ANGLE, from BEHIND, no face visible, with LEFT and RIGHT swapped: what ran along the RIGHT side of Image NN now ONLY on the LEFT side of the frame/);
  for (const text of [first, onlyQuarter, onlyFull]) {
    // the user turned down the first turns: people like statues, and one who walked through a kerb
    assert.match(text, /NEVER A STILL PERSON: in every turn the person does ONE continuous action/);
    assert.match(text, /NOTHING IN THE WAY: no steps, thresholds, doorways, kerbs/);
    // the user, 12/24/2026: everyday activities, and more people in the scene when it needs them
    assert.match(text, /something of their EVERYDAY work or life/);
    assert.match(text, /OTHER PEOPLE belong in the scene when the place would have them[^.]*small groups, never a crowd/);
    // tiny and far away, they came out in jackets of today
    assert.match(text, /They are dressed like the main one, and every line that names them says "in the same period clothes"/);
    // (each part of a wider turn sees other people: they are in the pictures, and not in what the clip is asked)
    assert.equal(/"; far away, small, the porters, in the same period clothes, keep to their own task"/.test(text), text !== onlyFull);
    assert.equal(/neither the people far away nor the landmark/.test(text), text !== onlyQuarter);
    assert.doesNotMatch(text, /never more than 2 people|[^r] a crowd|the crowd/);
    assert.match(text, /keeps \[one continuous action\] from the first to the last instant/);
    assert.match(text, /the SAME action a moment later[^.]*NEVER "the same pose"/);
    assert.doesNotMatch(text, /only \[hair, clothes|stays standing|SAME instant with the same subject/);
    assert.match(text, /The subject is NEVER a ship, a vehicle, a building/);
    assert.match(text, /flat ground with a drawing of its own[^.]* far away ONE landmark behind the subject[^.]*\. The light, one of these two: a LOW SUN from one side[^.]*or a SOFT EVEN light/);
    // the ending picture came out as the starting one in a mirror when nothing said what was behind the camera
    // (in a quarter turn the camera never sees what was behind it: there it is what lies along the open side)
    if (text === onlyQuarter) assert.doesNotMatch(text, /BEHIND THE CAMERA|flipped as in a mirror/);
    else assert.match(text, /BEHIND THE CAMERA(?: \(only HALF and FULL\))?: Image NN itself says[\s\S]*exactly what Image NN_END shows, never the view of Image NN flipped as in a mirror/);
    assert.match(text, /no shadow of the camera, of its operator or of anybody who is not in the picture/);
    assert.match(text, /NEVER a furnished room, a street[^.]*NEVER a bare plain of snow/);
    assert.match(text, /a low sun from the RIGHT of the frame, a little behind the subject, whose long shadow falls to the LEFT/);
    // asked to end with a wall behind the one who walks, Google Flow dissolved the two pictures every time
    if (text !== onlyFull) assert.match(text, /QUARTER = only the open land that lay along the RIGHT side of Image NN, level from edge to edge;[^;]*what ran along the LEFT side is behind the camera/);
    if (text !== onlyQuarter) assert.match(text, /= what Image NN said is behind the camera, a clearly DIFFERENT view, with the two sides of the place swapped and WITHOUT the landmark of Image NN/);
    assert.doesNotMatch(text, /the wall of the other side|a round terrace over the sea|a rampart walk/);
    // the free model also with a person, and the words that tell who walks
    assert.match(text, /also when there is a person: it is the exception to the Omni rule/);
    assert.match(text, /the word "walking" goes in that action/);
    // Google Flow's filter takes that word for an insult and blocks the video (12/24/2026)
    assert.doesNotMatch(text, /\bd[iy]kes?\b/i);
  }
});

test('the following batches ask only for the turns still missing', () => {
  const next = (usedCameraTurns: string[], batchEndClip = 100) =>
    buildShotDirectionContinuationClause({ ...base, nextStartClip: 51, batchEndClip, cinemaV2: true, cameraTurns: true, usedCameraTurns });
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
  auditStage6Prompts(parseClipsFromRawText(raw, [], 6, 10, []), { totalDocSec: 600, rawText: raw, cinemaV2: true, cameraTurns: true, ...more });
const compulsory = (r: { warnings: string[] }) => r.warnings.find((w) => w.startsWith('Escenas obligatorias')) || '';

test('a turn survives the page: from Gemini’s answer to the clip, and back to text', () => {
  const clips = parseClipsFromRawText(TURNS.join('\n'), [], 6, 10, []);
  assert.deepEqual(clips.map((c) => cameraTurnOf(c)), ['QUARTER', 'HALF', 'FULL']);
  // the page shows and copies the free model for them, people or not, unless the user picked another for that clip
  assert.deepEqual(clips.map((c) => resolveClipFlowVideoEngine(c)), Array(3).fill('VEO_3_1_LITE_LOWER_PRIORITY'));
  assert.equal(resolveClipFlowVideoEngine({ ...clips[0], flowClipEngine: 'OMNI_1_1_FLASH' }), 'OMNI_1_1_FLASH');
  assert.equal(resolveClipFlowVideoEngine({ videoPrompt: 'a man walks', imagePrompt: 'a man' }), 'OMNI_1_1_FLASH');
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
  const parts = pairVideosOf(3, 'HALF', video, '16:9');
  assert.equal(parts.length, 2);
  for (const v of parts) {
    // (half a turn is made in two parts, a quarter of a circle each)
    assert.match(v.prompt, /across 4 seconds showing[\s\S]*orbits a quarter of a circle, 90 degrees, around the lighthouse keeper/);
    // (… and around somebody who stays in the spot it always goes to the camera's left, whatever the scene's words said)
    assert.match(v.prompt, /around the lighthouse keeper to the camera's left[\s\S]*the background slides steadily from right to left behind the subject/);
    assert.doesNotMatch(v.prompt, /to the camera's right|from left to right/);
    assert.doesNotMatch(v.prompt, /stays solid and still|gravity-locked/);
    assert.equal((v.prompt.match(/no spoken voice/g) || []).length, 1);
  }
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
  // a documentary of before V2, one of V2 begun before the rule, or a very short one: nothing is asked, nothing is said
  for (const r of [audit(TURNS[0], { cinemaV2: false }), audit(TURNS[0], { cameraTurns: false }), audit(TURNS[0], { totalDocSec: 60 })]) {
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

test('a turn around somebody who does nothing is pointed out: it has to be written again', () => {
  // (the first recipe asked for them, and the user turned them down: people like statues)
  const said = (raw: string) => audit(raw).warnings.find((w) => /alguien que no hace nada/.test(w)) || '';
  assert.match(said(TURNS.join('\n')), /clips 2, 3, 4\. Saldría como una estatua[\s\S]*pídele a Gemini/);
  assert.equal(said(TURNS.join('\n').replace(/he stays in place and only his coat moves/g, 'he stays in the same spot and keeps swinging the lantern from side to side')), '');
  const idle = (does: string, who = 'the stonemason') =>
    turnOfSomebodyIdle({
      imagePrompt: 'a stonemason on a wide flat hilltop at dawn',
      endImagePrompt: 'the same stonemason seen from behind at dawn',
      videoPrompt: `Clip 07: a full shot, the camera orbits a full circle, 360 degrees, around ${who} to the camera's left, while ${who} ${does}, fixed subject count from 0s to 8s, single continuous shot, the whole place stays solid and still.`,
    });
  for (const does of [
    'stays in place and only his coat and the lantern flame moves',
    'stays standing with the hammer in his hand',
    'stands perfectly still at his post',
    'remains motionless, her shawl in the wind',
    'stays standing, always facing the same way, holding her lantern, and looks at the sea',
    'stands still and holds his banner high, watching the valley',
    'stands motionless on the headland, his cloak stirring in the wind and his hair blowing over his brow',
    'stays standing, his hands resting on the parapet, his cloak and boots in the dust',
    'stands still, his arms hanging at his sides, and only the feathers of his hat sway',
  ])
    assert.equal(idle(does), true, does);
  for (const does of [
    'stays in the same spot, always facing the same way, and keeps beating the drum hung from his neck',
    'stays standing at his post and waves his hat',
    'stays seated and only his hands move, sewing the sail',
    'stays still on his feet and swings the lantern again and again',
    'stands still on the wall, beating the drum hung from his neck',
    'walks slowly along the rampart walk, her basket on her hip',
    // (told without «keeps» or without an object right behind the verb: they waited for ever for a new text)
    'stays standing in the same spot and sows with wide sweeps of his right arm',
    'stays standing, always facing the same way, and beats on his drum with both hands',
    'stays standing and fans herself with a straw hat',
    'stays standing by the river and wrings out her wet cloth',
    'stays standing in the same spot, hauling in the rope hand over hand',
    'stays standing in the same spot, his right arm sweeping the cane across the land',
    'remains standing and keeps on waving his hat',
    'stays still in his seat and whittles away at a stick',
    'stays standing at the wheel, his hands turning it slowly one way and the other',
    'stays standing and moves his arms up and down in a wide gesture',
    'stays standing in the line and hands the buckets on',
  ])
    assert.equal(idle(does), false, does);
  assert.equal(idle('stands still and only the smoke of the brazier moves', 'the old bronze statue'), false);
  assert.equal(turnOfSomebodyIdle({ videoPrompt: 'the camera does not move, while he stands still' }), false);
});

test('only what the camera does is a turn, and its own measure counts', () => {
  const turn = (words: string) => cameraTurnOfText(`Clip 07: Generate a video across 8 seconds showing a full shot, ${words}, single continuous shot, no text.`);
  for (const [kind, words] of [
    ['QUARTER', 'the camera orbits a quarter of a circle, 90 degrees, around the helmsman, while the helmsman gives the wheel a full turn and never turns toward the camera'],
    ['QUARTER', 'the camera orbits a quarter of a full circle around the smith'],
    ['QUARTER', 'the camera, always at the same distance, orbits ninety degrees around the smith'],
    ['QUARTER', 'slow 90\u2011degree arc around the smith'],
    ['HALF', 'the camera slowly travels along a semicircular path around the smith'],
    ['HALF', 'the camera sweeps one hundred and eighty degrees around the smith'],
    ['HALF', 'the camera orbits around the smith from exactly in front to exactly behind'],
    ['FULL', 'the camera makes a full 360 around the smith'],
    ['FULL', 'a 360-degree orbital shot around the smith'],
    ['', 'slow orbit around the witness at the table'],
    ['', 'static locked-off tripod shot, twelve monks standing in a full circle around the altar'],
    ['', 'static camera, the prisoner walks in a full circle around the courtyard'],
    ['', 'slow dolly-in toward a jury of eight men seated in a half circle'],
    // the figure of a group, and a turn that something else makes meanwhile
    ['', 'the camera glides slowly around the half circle of seated judges'],
    ['', 'the camera arcs slowly past the iron lock as the key makes a half turn'],
    ['', 'the camera makes a slow arc of a few degrees past the capstan as four sailors push it through a full turn'],
    ['', 'the camera arcs slowly past the iron lock as the key makes a 180-degree turn'],
    ['HALF', 'the camera circles the keeper as he stands still, half a circle, 180 degrees'],
    ['HALF', 'the camera orbiting, as slowly as possible, half a circle around the keeper'],
    ['FULL', 'the camera makes a full circle of the lighthouse'],
    ['', 'static shot, the radar antenna revolves 360 degrees above the bridge'],
    ['', 'the camera turns 180 degrees toward the harbour'],
    ['', 'slow pan, gulls circling above the mast as the ship turns 90 degrees into the wind'],
    ['', 'first shot, the camera orbits 90 degrees around the captain, then a hard cut to a second shot, the ledger'],
  ]) assert.equal(turn(words), kind, words);
  // and a fixed shot keeps the ending of a fixed shot
  const fixed = sanitizeVideoClipPromptForFlowSafety('Clip 07: Create a video showing a wide shot, static tripod shot, twelve monks standing in a full circle around the altar, no text.', [], undefined, { clipNumber: 7, durationSec: 8 });
  assert.match(fixed, /gravity-locked/);
  assert.doesNotMatch(fixed, /only the camera goes around/);
});

test('a turn whose words were left out is told by its tag', () => {
  const [first, last, video] = TURNS[1].split('\n');
  const clipOf = (v: string, end = last) => parseClipsFromRawText([first, end, v].join('\n'), [], 6, 10)[0];
  const bare = video.replace(/the camera orbits half a circle, 180 degrees,/, 'the camera moves slowly');
  assert.notEqual(bare, video);
  assert.equal(cameraTurnOf(clipOf(bare)), 'HALF');
  assert.match(clipOf(bare).videoPrompt, /180 degrees, around the subject,/);
  assert.equal(cameraTurnOf(clipOf(bare.replace('[Turn: HALF]', ''), last.replace('[Turn: HALF]', ''))), '');
});

test('with few scenes left, only the turns that fit are asked for', () => {
  const next = (nextStartClip: number) =>
    buildShotDirectionContinuationClause({ ...base, nextStartClip, batchEndClip: 120, cinemaV2: true, cameraTurns: true, usedPortalTypes: [] });
  assert.match(next(100), /these 3 scenes, never two in consecutive scenes, in Clips 100\.\.119/);
  assert.match(next(117), /MANDATORY: ONE QUARTER TURN, ONE HALF TURN\): place these 2 scenes/);
  assert.match(next(119), /MANDATORY: ONE QUARTER TURN\): place it in Clips 119\.\.119/);
  assert.doesNotMatch(next(120), /CAMERA TURNS|PORTAL SCENES STILL PENDING/);
  assert.doesNotMatch(next(100), /parallax, orbital/);
});

test('the ending picture written with a dash or a space is not taken for the starting one', () => {
  const ending = TURNS[1].split('\n').find((l) => /^Image 03_END/.test(l))!;
  assert.match(ending, /^Image 03_END \[/);
  const kept = parseClipsFromRawText(TURNS[1], []).find((c) => c.clipNumber === 3)!;
  for (const label of ['Image 03-END', 'Image 3 – END', 'Image 03 — END', 'Image 03 END', 'Image 03\\_END', 'Image [03]_END', 'Imagen 003-End']) {
    for (const line of [ending.replace('Image 03_END', label), ending.replace(/^Image 03_END(?:\s*\[[^\]]*\])*/, label)]) {
      const clip = parseClipsFromRawText(TURNS[1].replace(ending, line), []).find((c) => c.clipNumber === 3)!;
      assert.equal(clip.imagePrompt, kept.imagePrompt, line.slice(0, 60));
      assert.match(String(clip.endImagePrompt), /open sea beyond him/, line.slice(0, 60));
    }
  }
  // a starting picture whose own words begin with «End»
  const [plain] = parseClipsFromRawText('Image 12 - End of the pier at dawn, 35mm lens, no text.\nClip 12: Create a video showing the end of the pier, no text.', []);
  assert.match(plain.imagePrompt, /End of the pier/);
  assert.ok(!plain.endImagePrompt);
});

test('correcting only the starting picture and the clip of a turn does not lose its ending picture', () => {
  const read = (raw: string, before: any[]) =>
    syncAndAuditProductionClips({ rawVoiceoverWithPauses: '', timelineText: '', rawClipsText: raw, existingClips: before, clip1Duration: 6, clipDuration: 10, references: [] } as any);
  const one = read(TURNS[1], []);
  const ending = one.find((c) => c.clipNumber === 3)!.endImagePrompt;
  assert.ok(ending);
  const two = (video: (l: string) => string) => read(TURNS[1].split('\n').filter((l) => !/^Image 03_END/.test(l)).map((l) => (/^Clip/.test(l) ? video(l) : l)).join('\n'), one).find((c) => c.clipNumber === 3)!;
  assert.equal(two((l) => l).endImagePrompt, ending);
  assert.equal(cameraTurnOf(two((l) => l)), 'HALF');
  // another turn needs another ending picture, and an ordinary scene none
  assert.equal(two((l) => l.replace(/half a circle, 180 degrees/, 'a quarter of a circle, 90 degrees')).endImagePrompt, '');
  assert.equal(two(() => 'Clip 03: Create a video showing a wide shot, slow dolly-in toward the terrace, no text.').endImagePrompt, '');
  // the turn may be only in its tag, both times
  const tagged = 'Clip 03 [Turn: HALF]: Create a video showing the keeper on the terrace, no text.';
  assert.deepEqual([cameraTurnOf(two(() => tagged)), two(() => tagged).endImagePrompt], ['HALF', ending]);
  // … and without its ending picture it still says what it is, so that it is not made with one picture alone
  const alone = read(TURNS[1].split('\n').filter((l) => !/^Image 03_END/.test(l)).map((l) => (/^Clip/.test(l) ? tagged : l)).join('\n'), []).find((c) => c.clipNumber === 3)!;
  assert.deepEqual([cameraTurnOfText(alone.videoPrompt), alone.endImagePrompt || ''], ['HALF', '']);
});

test('a scene written again as an ordinary one loses its second picture and its portal, in every copy', async () => {
  const T = 'cinematic documentary realism, no text.';
  const ordinary = (n: string) => `Image ${n}: Create an image of a quiet chart room at dawn, 35mm lens, ${T}\nClip ${n} (00:22 - 00:32): Create a video showing a wide shot, slow dolly-in toward the chart room, ${T}`;
  const portal = `Image 05A [Engine: LAB2_VFX] [Portal: GLASS_PASS]: Create an image of a rainy window, ${T}\nImage 05B [Engine: LAB2_VFX] [Portal: GLASS_PASS]: Create an image of the harbour beyond, ${T}\nVFX 05 (00:32 - 00:42) [Engine: LAB2_VFX] [Portal: GLASS_PASS]: straight through the glass`;
  const turn = TURNS[1].replace(/\b40\b/g, '04').replace(/_40_/g, '_04_');
  const read = (raw: string, before: any[]) =>
    syncAndAuditProductionClips({ rawVoiceoverWithPauses: '', timelineText: '', rawClipsText: raw, existingClips: before, clip1Duration: 6, clipDuration: 10, references: [] } as any);
  const byNum = (list: any[], n: number) => list.find((c) => Number(c.clipNumber) === n);
  const num = Number(turn.match(/Image 0*(\d+)/)![1]);
  const nn = String(num).padStart(2, '0');
  const one = read(`${turn}\n${portal}`, []);
  assert.equal(cameraTurnOf(byNum(one, num)), 'HALF');
  assert.equal(byNum(one, 5).vfxEngine, 'LAB2_BLENDER');
  // half a scene (only one of its lines) leaves the rest as it was
  const half = read(ordinary(nn).split('\n')[1], one);
  assert.ok(byNum(half, num).endImagePrompt);
  const two = read(`${ordinary(nn)}\n${ordinary('05')}`, one);
  assert.equal(byNum(two, num).endImagePrompt, '');
  assert.deepEqual([byNum(two, 5).vfxEngine, byNum(two, 5).portalType, byNum(two, 5).endImagePrompt], ['FLOW', '', '']);
  assert.match(byNum(two, 5).videoPrompt, /chart room/);
  // a clip that never was special gets nothing new
  const plain = read(ordinary('07'), read(ordinary('07'), []));
  for (const k of ['endImagePrompt', 'portalType', 'vfxEngine', 'vfxNote']) assert.equal(k in byNum(plain, 7), false, k);
  // another copy that still has the old one does not bring it back
  const { register } = await import('node:module');
  register('./sync/assetStubHooks.mjs', import.meta.url);
  const { mergeDocumentariesLists } = await import('../src/utils/cloudSync');
  const doc = (clips: any[], at: string, promptUpdatedAt: number) => ({
    id: 'doc-1', title: 'Faro', topic: 'faro', status: 'planificacion', productionType: 'DOCUMENTAL_16X9', createdAt: '2026-12-24T16:00:00.000Z',
    updatedAt: at, promptConfig: { CINEMA_DIRECTION_V2: 'SI' }, references: [], clips: clips.map((c) => ({ ...c, promptUpdatedAt })),
  });
  const older = doc(one, '2026-12-24T17:00:00.000Z', 1000), newer = doc(two, '2026-12-24T18:00:00.000Z', 9000);
  for (const pair of [[newer, older], [older, newer]]) {
    const [m] = mergeDocumentariesLists([pair[0]] as any, [pair[1]] as any);
    assert.ok(!byNum(m.clips, num).endImagePrompt);
    assert.ok(!byNum(m.clips, 5).portalType && byNum(m.clips, 5).vfxEngine !== 'LAB2_BLENDER');
  }
});
