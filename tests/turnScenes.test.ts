// The camera turns (12/24/2026): which scenes they are, what Flow and Gemini are asked, and the production step with a
// Flow and a Gemini made of paper. Nothing here touches the network, Chrome or a documentary.
// Run: npx tsx --test tests/turnScenes.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cameraGoesLeft, cameraTurnOf, cameraTurnOfText, getCameraTurnQuota, isFramePairClip } from '../src/utils/cameraTurns';
import { sheetsRule } from '../src/utils/characterSheets';
import { buildFlowDeleteAndRedoPrompt } from '../server/flowCdpDriver';
import { fileReviewPrompt, sceneRequestOf } from '../server/reviewFile';
import {
  NO_SHEET_NOTE,
  noteWithSheet,
  buildFlowFinalImagesPrompt,
  buildFlowPairVideosPrompt,
  clipReviewPrompt,
  closeLookPrompt,
  dressOthers,
  endingsOf,
  endingViewOf,
  goesAlong,
  noSameInstant,
  ofItsTime,
  pairPrompt,
  pairVideosOf,
  picturesAnswer,
  picturesReviewPrompt,
  roundAThing,
  runPairScenes,
  yearSaidMost,
  type PairLook,
  type PairRun,
  type PairState,
  type TurnMeasure,
} from '../server/turnScenes';

const IMG = 'Create an image in 16-9 horizontal aspect ratio of a lighthouse keeper seen exactly from the FRONT';
const END = 'Image 21_END: Create an image in 16-9 horizontal aspect ratio of the same instant seen from his left side. fix the name to Final_21_create_an_image_in_16_9';
const video = (how: string, does = 'hauls a rope') => `Clip 21: Generate a video in 16-9 horizontal aspect ratio across 10 seconds showing a full shot, the camera orbits ${how} around the lighthouse keeper to the camera's right while he ${does}, fixed subject count from 0s to 10s. fix the name to Clip_21_generate_a_video_in_16_9`;
const clipOf = (n: number, how: string, more: object = {}) => ({ clipNumber: n, imagePrompt: IMG, endImagePrompt: END, videoPrompt: video(how), ...more });
const QUARTER = 'a quarter of a circle, 90 degrees,';
const HALF = 'half a circle, 180 degrees,';
const FULL = 'a full circle, 360 degrees,';

test('the kind of turn is read from the words of the video prompt', () => {
  assert.equal(cameraTurnOf(clipOf(1, QUARTER)), 'QUARTER');
  assert.equal(cameraTurnOf(clipOf(1, HALF)), 'HALF');
  assert.equal(cameraTurnOf(clipOf(1, FULL)), 'FULL');
  assert.equal(cameraTurnOfText('the camera travels around her in a semicircle'), 'HALF');
  assert.equal(cameraTurnOfText('the camera circles the statue in one complete turn'), 'FULL');
  // a measure without a camera that goes round, or a camera that goes round without saying how much
  assert.equal(cameraTurnOfText('a door opens at 90 degrees while the camera stays still'), '');
  assert.equal(cameraTurnOfText('controlled orbital shot of the map'), '');
  // what the camera goes straight in to may be round, and that is no turn; one that goes near somebody first still is
  for (const thing of ['the full circle of the compass rose', 'the 90-degree arc around the edge of the quadrant', 'the semicircular scale']) {
    assert.equal(cameraTurnOfText(`one slow push-in, the camera travels straight toward ${thing} until that detail fills the whole frame, nothing moves except the camera`), '', thing);
  }
  assert.equal(cameraTurnOfText('the camera travels straight toward him in a half circle around the mast until it is behind him'), 'HALF');
  assert.equal(cameraTurnOfText('the camera orbits half a circle, 180 degrees, around him, straight toward the sea, until the open sea fills the whole frame'), 'HALF');
  assert.equal(cameraTurnOfText(''), '');
});

test('a turn needs both pictures and a video: portals, B-Roll and one-picture scenes are not one', () => {
  assert.equal(isFramePairClip(clipOf(1, QUARTER)), true);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { endImagePrompt: '' })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { videoPrompt: '' })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { isStaticBroll: true })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { vfxEngine: 'LAB2_BLENDER' })), false);
  assert.equal(isFramePairClip(clipOf(1, QUARTER, { portalType: 'GLASS_PASS' })), false);
  assert.equal(isFramePairClip(null), false);
  assert.equal(cameraTurnOf(clipOf(1, FULL, { endImagePrompt: '' })), '');
  assert.equal(getCameraTurnQuota(119), 0);
  assert.equal(getCameraTurnQuota(120), 3);
  assert.equal(getCameraTurnQuota(NaN), 0);
});

const clean = (s: string) => s.replace(/\[[^\]]*\]/g, ' ').replace(/^\s*clip\s*0*\d+\s*:\s*/i, '').replace(/\s+/g, ' ').trim();

test('one clip for a quarter turn, four quarters in the same direction for a full one', () => {
  assert.equal(pairPrompt(END, clean), 'Create an image in 16-9 horizontal aspect ratio of the same instant seen from his left side.');
  const text = pairPrompt(video(QUARTER), clean);
  const one = pairVideosOf(21, 'QUARTER', text, '16:9');
  assert.equal(one.length, 1);
  assert.equal(one[0].name, 'Clip_21_generate_a_video_in_16_9');
  assert.equal(one[0].from, 'Inicial_21_create_an_image_in_16_9');
  assert.equal(one[0].to, 'Final_21_create_an_image_in_16_9');
  assert.match(one[0].prompt, /across 8 seconds/);
  assert.match(one[0].prompt, /from 0s to 8s/);
  assert.match(one[0].prompt, /It is the camera that goes around/);
  assert.doesNotMatch(one[0].prompt, /fix the name/);

  const four = pairVideosOf(21, 'FULL', pairPrompt(video(FULL), clean), '16:9');
  const at = (what: string) => `${what}_21_create_an_image_in_16_9`;
  // through both profiles and the view from behind, each one from where the one before ends, and back to the start
  assert.deepEqual(four.map((v) => [v.name, v.from, v.to, v.degrees, v.seconds]), [
    ['Clip_21_generate_a_video_in_16_9', at('Inicial'), at('Perfil'), 90, 4],
    ['ClipB_21_generate_a_video_in_16_9', at('Perfil'), at('Final'), 90, 4],
    ['ClipC_21_generate_a_video_in_16_9', at('Final'), at('PerfilB'), 90, 4],
    ['ClipD_21_generate_a_video_in_16_9', at('PerfilB'), at('Inicial'), 90, 4],
  ]);
  for (const v of four) {
    assert.doesNotMatch(v.prompt, /360|180|full circle/i);
    assert.match(v.prompt, /a quarter of a circle, 90 degrees,/);
    // (its words say «to the camera's right», and a full turn goes to the left all the same)
    assert.match(v.prompt, /from right to left/);
    assert.match(v.prompt, /slides[^.]* toward the LEFT while[^.]* from the RIGHT/);
  }
  assert.match(four[0].prompt, /^FIRST PART of a full turn/);
  for (const [i, nth] of ['SECOND', 'THIRD', 'LAST'].entries()) assert.match(four[i + 1].prompt, new RegExp(`^${nth} PART of the same full turn, in the SAME direction`));
  // a pair that is not a turn gets no rules of a turn
  assert.doesNotMatch(pairVideosOf(5, '', 'a ship leaves the fog', '9:16')[0].prompt, /goes around/);
  assert.equal(pairVideosOf(5, '', 'a ship leaves the fog', '9:16')[0].name, 'Clip_5_generate_a_video_in_9_16');
});

test('what Flow is asked: the ending picture from the starting one, both frames named, the free model or nothing', () => {
  const images = buildFlowFinalImagesPrompt([{ n: 21, kind: 'QUARTER', prompt: 'the same man' }, { n: 40, kind: 'FULL', prompt: 'the same tower' }], '16:9');
  assert.match(images, /Image 21_END \[Same scene as: @Inicial_21_create_an_image_in_16_9\] \[Image Name: Final_21_create_an_image_in_16_9\]: the same man .*clean profile.* fix the name to Final_21_create_an_image_in_16_9/);
  assert.match(images, /Image 40_END .*REVERSE ANGLE.* fix the name to Final_40_create_an_image_in_16_9/);
  assert.match(images, /Do NOT generate any video/);
  const videos = buildFlowPairVideosPrompt(pairVideosOf(40, 'FULL', 'the tower', '16:9'), '16:9');
  assert.match(videos, /Generate ALL 4 of these 16:9 video clips using Veo 3\.1 - Lite \[Lower Priority\] \(0 credits\)\. Do NOT use any other model/);
  assert.match(videos, /Clip 40 \[First Frame: @Inicial_40_create_an_image_in_16_9\] \[Last Frame: @Perfil_40_create_an_image_in_16_9\]/);
  assert.match(videos, /Clip 40D \[First Frame: @PerfilB_40_create_an_image_in_16_9\] \[Last Frame: @Inicial_40_create_an_image_in_16_9\]/);
  assert.match(videos, /\[Duration: 4s\]/);
  // asked again: both frames too; without an ending one, the order of always
  const redo = (more: object) => buildFlowDeleteAndRedoPrompt([{ oldName: 'Clip_3_x', kind: 'video', fixReason: '', prompt: 'p', modelLabel: 'M', startingFrame: 'Inicial_3_x', ...more }], '16:9');
  assert.match(redo({ endingFrame: 'Final_3_x' }), /\[First Frame: @Inicial_3_x\] \[Last Frame: @Final_3_x\]/);
  assert.match(redo({}), /REDO Clip_3_x \[Model: M\] \[Starting Frame: @Inicial_3_x\] : p fix the name to Clip_3_x$/);
});

const KEEPER = [{ tag: '@Lighthouse_Keeper_1880', who: 'the 60-year-old keeper' }];
const KEEPER_LABEL = '[Reference images: @Lighthouse_Keeper_1880 = the 60-year-old keeper] ';

test('an ending picture says the sheets of its characters, and without them its order is letter by letter the one of before', () => {
  const items = [{ n: 21, kind: 'QUARTER' as const, prompt: 'the same man' }, { n: 5, kind: '' as const, prompt: 'the ship is gone' }];
  const plain = buildFlowFinalImagesPrompt(items, '16:9');
  const cites = 'Reuse the exact @Reference sheets already in this project whenever a prompt cites an @Tag.\n';
  assert.ok(
    plain.startsWith(
      [
        'Act as a historian and documentary director of photography.',
        'Use Nano Banana 3 (16:9 horizontal, 1 image per prompt, 0 credits) to generate ALL 2 of these ENDING frames.',
        'Each one belongs to the same scene as the starting frame named in it: use that picture as the visual reference for the subject, the clothes, the place and the light.',
        'In the ones marked [Camera turn] only the point of view changes, and the action goes on; in the others change only what its own text says.',
        `${cites}Mandatory: rename every generated image strictly to its exact name (Final_21_create_an_image_in_16_9, Final_5_create_an_image_in_16_9).`,
        'Do NOT generate any video clips in this turn — ONLY generate the images.',
        '',
        'Image 21_END [Camera turn] [Same scene as: @Inicial_21_create_an_image_in_16_9] [Image Name: Final_21_create_an_image_in_16_9]: the same man ',
      ].join('\n')
    )
  );
  assert.ok(plain.endsWith('Image 5_END [Same scene as: @Inicial_5_create_an_image_in_16_9] [Image Name: Final_5_create_an_image_in_16_9]: the ship is gone fix the name to Final_5_create_an_image_in_16_9'));
  assert.equal(buildFlowFinalImagesPrompt(items.map((c) => ({ ...c, sheets: undefined })), '16:9'), plain);
  assert.equal(
    buildFlowFinalImagesPrompt([{ ...items[0], sheets: KEEPER }, items[1]], '16:9'),
    plain.replace(cites, () => `${cites}${sheetsRule([{ sheets: KEEPER }])[0]}\n`).replace('[Image Name: Final_21', () => `${KEEPER_LABEL}[Image Name: Final_21`)
  );
});

test('nobody is asked to keep a pose: who walks goes on walking, and who works goes on with it', () => {
  for (const t of ['while the man keeps walking slowly forward', 'as the sentry marches along the wall', 'the woman strides along the beach']) assert.equal(goesAlong(t), true, t);
  for (const t of [
    'while the smith keeps hammering on the anvil',
    'the man, never walking away, hauls the rope',
    'leaning on his walking cane, he fans the fire',
    'he hoists the flag with subtle ambient foley of somebody walking on gravel. Sharp focus',
    'a rampart walk under a low sun',
    '',
    // what somebody else does, or a gesture in the same spot
    'while the man keeps waving his hat over his head while two women walk far away along the shore',
    'while the drummer keeps beating the drum hung from his neck, in step with a march',
    'while the watchman keeps swinging the lantern as he walks in place',
    'while the fisherman stays in the same spot and keeps hauling up the net hand over hand',
    'while the fisherman keeps hauling up the heavy net over the side',
    'along the wall that runs beside the road, while the friar keeps pointing at the sea with his staff',
    'while he keeps waving his hat over his head, with no other people walking on the wharf',
    'while the man stays in the same spot instead of walking on, and keeps swinging a lit lantern',
    'while the drummer stays in the same spot and keeps beating the drum; as the camera comes round, a column of soldiers marching away along the road',
    'at a calm walking pace, around one smith, while the smith keeps sharpening a long knife',
    'around one tall stone statue of a striding warrior, a red flag stirring in the wind beside it',
    'while the drummer keeps beating the drum hung from his neck in a steady marching rhythm',
    'while the man keeps waving his hat a few paces from the edge of the headland',
    'while the guard, ten paces away from the gate, keeps ringing the bell',
    'while the sailor keeps coiling the rope from the first to the last instant, two porters carrying sacks along the wharf',
    'while the sailor keeps coiling the rope, two porters carrying sacks along the wharf beyond him',
    'while the smith keeps sharpening the blade, far behind him a woman walking to the well',
    'while the sailor keeps coiling the rope; beyond him a cart goes along the road',
    'while the watchman keeps swinging a lit lantern from side to side, and small porters go on carrying sacks along the wharf far away',
    'while the watchman keeps swinging a lit lantern from side to side, the porters carrying sacks along the wharf',
    'while the watchman keeps swinging a lit lantern from side to side, with small porters carrying sacks along the wharf in the distance',
    'while the woman, in the same spot, keeps shaking out a wet sheet, two women walking along the shore far behind her',
    'while the buccaneer stays seated on the low driftwood log, knees apart, never turning his body, and keeps sharpening his knife from the first to the last instant; as the camera comes round, two men walk along the beach',
  ])
    assert.equal(goesAlong(t), false, t);
  // the same walk in the other words Gemini uses
  for (const t of [
    'keeps pacing slowly along the terrace',
    'keeps pushing a handcart along the straight road, step after step',
    'keeps hauling a loaded sledge along the beach',
    'keeps leading the way along the path',
    'keeps following the plough along the straight furrow',
    'keeps going along the path at a slow walk',
    'keeps patrolling the rampart',
    'keeps advancing down the wide dirt road',
    'keeps swinging the lantern as he walks along the quay',
    'keeps stepping forward along the avenue',
    'keeps making his way along the straight road with his staff',
    'keeps shuffling along the jetty',
    'keeps running along the straight road',
    'keeps sowing the field, throwing seed with one wide sweep of the arm, one step at a time',
    'keeps climbing the broad stone steps',
    'keeps walking slowly along the jetty, two fishermen mending nets far beyond him',
    'keeps hauling a loaded sledge, with both hands, along the beach',
    'keeps pushing the heavy cart, its wheels creaking, along the road',
  ])
    assert.equal(goesAlong(`the camera orbits half a circle, 180 degrees, around the man, while the man ${t} from the first to the last instant`), true, t);
  // who it is may be told between commas before the verb
  for (const t of [
    'the water carrier, with two full buckets on her yoke, keeps walking slowly along the cart road',
    'the water carrier, two full buckets on her yoke, keeps walking slowly along the cart road',
    'from the first to the last instant the water carrier keeps walking slowly along the cart road',
    'the pilgrim, walking along the shore, keeps swinging his staff',
  ])
    assert.equal(goesAlong(`the camera orbits half a circle, 180 degrees, around the carrier, while ${t}`), true, t);
  for (const kind of ['QUARTER', 'HALF', 'FULL'] as const) {
    assert.match(endingViewOf(kind, 'Inicial_1', true), /a moment later in the same walk, at mid-stride with the other foot forward/);
    assert.match(endingViewOf(kind, 'Inicial_1'), /at the OTHER END of the same gesture, in full movement and not posing/);
    for (const goes of [true, false]) assert.doesNotMatch(endingViewOf(kind, 'Inicial_1', goes), /same pose|same instant/);
  }
  assert.deepEqual([goesAlong(video(QUARTER, 'keeps walking straight on')), goesAlong(video(QUARTER))], [true, false]);
  assert.match(buildFlowFinalImagesPrompt([{ n: 33, kind: 'QUARTER', prompt: 'x', goes: true }], '16:9'), /with the other foot forward/);
  for (const v of [...pairVideosOf(21, 'HALF', 'a man scythes', '16:9'), ...pairVideosOf(21, 'FULL', 'a man scythes', '16:9')]) {
    assert.match(v.prompt, /A person is never still like a statue/);
    assert.match(v.prompt, /sets off in the very first second/);
    assert.match(v.prompt, /Nobody and nothing goes through a wall/);
  }
  // Gemini looks for the same three things
  assert.match(clipReviewPrompt({ kind: 'HALF', video: 'v', seconds: 8, frameTimes: [] }), /quieta como una estatua[\s\S]*atraviesa un muro, un escalón o un objeto/);
  assert.match(picturesReviewPrompt({ kind: 'HALF', first: 'a', last: 'b', video: 'c' }), /vayan más adelante en la segunda, y hasta en el extremo contrario[^.]*es lo correcto[\s\S]*nada atraviesa a la persona ni le corta el paso/);
  assert.doesNotMatch(picturesReviewPrompt({ kind: '', first: 'a', last: 'b', video: 'c' }), /corta el paso/);
});

test('the people in the background of a turn are no fault: they come and go at the sides as the camera goes round', () => {
  const clip = clipReviewPrompt({ kind: 'HALF', video: 'v', seconds: 8, frameTimes: [] });
  assert.match(clip, /la gente del fondo entre o salga por los lados del cuadro es lo correcto/);
  assert.match(clip, /si aparece alguien junto al sujeto, o entre él y la cámara, que no está en la imagen del primer fotograma ni en la del último/);
  assert.doesNotMatch(clip, /si aparece otra persona|en ninguna de las imágenes adjuntas/);
  // what the page says of a still background is not shown with the prompt of a turn
  const counted = 'the drummer beats his drum, fixed subject count from 0s to 8s, single continuous shot';
  assert.doesNotMatch(clipReviewPrompt({ kind: 'HALF', video: counted, seconds: 8, frameTimes: [] }), /fixed subject count/);
  assert.match(clipReviewPrompt({ kind: '', video: counted, seconds: 8, frameTimes: [] }), /fixed subject count/);
  assert.match(picturesReviewPrompt({ kind: 'QUARTER', first: 'a', last: 'b', video: 'c', left: true }), /en la segunda sale la que estaba a la derecha de la primera/);
  const pictures = picturesReviewPrompt({ kind: 'HALF', first: 'a', last: 'b', video: 'c' });
  assert.match(pictures, /en la segunda sale la que estaba detrás de la cámara/);
  assert.match(picturesReviewPrompt({ kind: '', first: 'a', last: 'b', video: 'c' }), /El número de personas que piden los prompts, y nadie más en ninguna/);
});

test('every review of a turn knows that its background changes, also the one of a file made by hand', () => {
  const clean = (s: string) => s;
  assert.match(sceneRequestOf(clipOf(40, FULL), clean), /vuelta completa \(360°\)[\s\S]*NO es un fallo[\s\S]*Prompt de la escena/);
  assert.doesNotMatch(sceneRequestOf(clipOf(40, FULL, { endImagePrompt: '' }), clean), /NO es un fallo/);
  const byHand = (turn: boolean) => fileReviewPrompt({ request: 'x', portal: false, turn, seconds: 8, frameTimes: [] });
  assert.match(byHand(true), /solo en el sujeto, su ropa y lo que lleva[\s\S]*si alguien aparece junto al sujeto/);
  assert.doesNotMatch(byHand(true), /lista de objetos y personas del PRIMER/);
  assert.match(byHand(false), /lista de objetos y personas del PRIMER[\s\S]*si alguien desaparece o aparece sin que la escena lo pida/);
  // the page wrote «no people present» in the video prompt of a trade it does not know
  const nobody = clipOf(12, QUARTER, {
    imagePrompt: 'Image 12: Create an image in 16-9 of one anonymous man, the harbour pilot, seen from the front.',
    videoPrompt: `${video(QUARTER, 'keeps walking').replace(/\bman\b/g, 'pilot')}, with no people present and zero human figures`,
  });
  assert.doesNotMatch(sceneRequestOf(nobody, clean), /no people present/);
});

test('a full turn always goes to the left of the camera, which is the way Flow goes', () => {
  const right = "the camera orbits a full circle, 360 degrees, around the major to the camera's right, past the major's left side, while the major keeps waving his hat";
  const ways = ['exactly in front', 'the right side in clean profile', 'exactly behind', 'the left side in clean profile', 'exactly in front'];
  // however the page tells the whole way, each part only has its own
  const long = "the camera orbits a full circle, 360 degrees, around the major to the camera's left, from exactly in front, past the right side, to exactly behind and on past the left side to the front again, while the major keeps waving his hat";
  for (const text of [right, long]) {
    for (const [i, v] of pairVideosOf(21, 'FULL', text, '16:9').entries()) {
      assert.equal(v.left, true);
      assert.ok(v.prompt.includes(`around the major to the camera's left, from ${ways[i]} to ${ways[i + 1]}, while the major keeps`), v.prompt);
      assert.match(v.prompt, /slides steadily from right to left/);
      assert.doesNotMatch(v.prompt, /camera's right|front again/);
    }
  }
  // the way back goes along the other side of the subject, with the picture from behind at hand
  assert.deepEqual(endingsOf(21, 'FULL', 'from behind', right).map((e) => [e.kind, e.left, Boolean(e.middle), Boolean(e.back)]), [['QUARTER', true, true, false], ['FULL', true, false, false], ['QUARTER', false, true, true]]);
  const back = buildFlowFinalImagesPrompt(endingsOf(21, 'FULL', 'from behind', right), '16:9').split('\n\n').find((l) => l.startsWith('Image 21_MIDB'))!;
  assert.match(back, /\[Same person as: @Inicial_21[^\]]*\] \[Same place as: @Final_21[^\]]*\] \[Image Name: PerfilB_21[^\]]*\]: [\s\S]*from its left side, in clean profile, facing the LEFT of the frame[\s\S]*what lies along the LEFT side of @Inicial_21[^ ,]*, the same that runs along the RIGHT side of @Final_21/);
  // the other two go where their words say
  const quarter = "the camera orbits a quarter of a circle, 90 degrees, around the major to the camera's right, while the major walks on";
  assert.equal(pairVideosOf(21, 'QUARTER', quarter, '16:9')[0].left, false);
});

test('the ending picture of a turn: never the same instant, never a wall behind the one who walks, and a statue stays a statue', () => {
  const old = 'Image 12_END: Create an image, the SAME instant of the same gesture with the same one anonymous man, in the same pose, the blade at the same point of its stroke, his elbows out';
  assert.equal(noSameInstant(old), 'Image 12_END: Create an image, a moment later in the same action with the same one anonymous man, his elbows out');
  const order = buildFlowFinalImagesPrompt([{ n: 12, kind: 'HALF', prompt: old, left: true }], '16:9');
  assert.doesNotMatch(order, /same instant|same pose|same point/i);
  // without a turn, the words of the scene are left alone
  assert.match(buildFlowFinalImagesPrompt([{ n: 12, kind: '', prompt: old }], '16:9'), /the SAME instant of the same gesture/);
  for (const [left, open, shut] of [[true, 'RIGHT', 'LEFT'], [false, 'LEFT', 'RIGHT']] as const) {
    const view = endingViewOf('QUARTER', 'Inicial_1', true, left);
    assert.match(view, new RegExp(`What lay along the ${open} side of @Inicial_1 now runs straight across the whole frame beyond the subject`));
    assert.match(view, new RegExp(`what ran along the ${shut} side is behind the camera and not seen`));
    assert.match(view, /the long shadow falling toward the camera/);
    assert.doesNotMatch(view, /\bwall\b/);
  }
  const around = (what: string) => `the camera orbits half a circle, 180 degrees, around ${what} to the camera's left, while the smoke of the brazier keeps rising`;
  for (const [what, thing] of [
    ['the old bronze statue of a king', true],
    ['one weathered marble column', true],
    ['a tall stone cross with a torn banner', true],
    ['the anonymous man by the stone cross', false],
    ['the sculptor of the statue', false],
    ['one anonymous stonemason', false],
  ] as const)
    assert.equal(roundAThing(around(what)), thing, what);
  const [statue] = pairVideosOf(9, 'HALF', around('the old bronze statue of a king'), '16:9');
  assert.match(statue.prompt, /The thing itself never moves nor turns/);
  assert.doesNotMatch(statue.prompt, /A person is never still/);
  assert.match(buildFlowFinalImagesPrompt(endingsOf(9, 'HALF', 'the statue from behind', around('the old bronze statue of a king')), '16:9'), /the thing itself exactly as it was/);
  // a full turn is not asked «in calm and slow movements» and «at least once every second» at the same time
  // (its four parts last longer than the scene, so they are played faster and asked for slow; in a long one they fit)
  const drums = 'the camera orbits a full circle around the drummer while the drummer beats his drum';
  for (const v of pairVideosOf(21, 'FULL', drums, '16:9')) {
    assert.match(v.prompt, /calm and slow, the whole gesture[^.]*about once every two seconds/);
    assert.doesNotMatch(v.prompt, /at least once every second/);
  }
  for (const v of [...pairVideosOf(21, 'HALF', drums, '16:9'), ...pairVideosOf(21, 'FULL', drums, '16:9', true, 15)]) assert.match(v.prompt, /at least once every second/);
  // the length of the shot is the one of the video that is asked for
  assert.match(pairVideosOf(21, 'QUARTER', 'spatial perspective throughout the 10-second shot', '16:9')[0].prompt, /the 8-second shot/);
});

test('Gemini is told that the background of a turn changes on purpose', () => {
  assert.match(picturesReviewPrompt({ kind: 'HALF', first: 'a', last: 'b', video: 'c' }), /de espaldas/);
  assert.match(picturesReviewPrompt({ kind: 'QUARTER', first: 'a', last: 'b', video: 'c' }), /de perfil/);
  const r = clipReviewPrompt({ kind: 'FULL', video: 'v @Tag', seconds: 10, frameTimes: [0.1, 5] });
  assert.match(r, /vuelta completa \(360°\)/);
  assert.match(r, /NO es un fallo/);
  assert.match(r, /9-10 s/);
  assert.doesNotMatch(r, /@/);
  for (const p of [r, picturesReviewPrompt({ kind: '', first: 'a', last: 'b', video: 'c' })]) assert.match(p, /RESUMEN:[\s\S]*VEREDICTO:[\s\S]*CAUSA:/);
});

// ------------------------------------------------------------------------------------------- the step, with a paper Flow

function paper(clips: any[], o: { looks?: Array<PairLook | null | 'stop'>; never?: RegExp; inFlow?: string[]; badDownload?: RegExp; joinError?: string; slowRounds?: number; notSentAt?: number; creditsAt?: number; stopWhileMeasuring?: boolean; asksCredits?: boolean; turned?: () => number | null | Partial<TurnMeasure>; sameGround?: () => number | null | { same: number; mirrored: number }; closer?: () => number | null; onDisk?: number[]; blockAt?: number; stopAt?: number; states?: Record<number, Partial<PairState>>; reviews?: boolean; closeUps?: (file: string) => number; year?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'giros-'));
  const dirs = { down: path.join(root, 'down'), temp: path.join(root, 'temp'), clips: path.join(root, 'clips') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  const flow = new Set(o.inFlow || []);
  /** how many times each thing was made: another take of a video is another file */
  const takes = new Map<string, number>();
  const orders: string[] = [];
  const log: string[] = [];
  const looks = [...(o.looks || [])];
  const asked: Array<{ what: string; n: number; files: string[] }> = [];
  const questions: string[] = [];
  const enlarged: Array<{ file: string; seconds?: number; feet?: boolean }> = [];
  const joins: any[] = [];
  const states = new Map<number, PairState>();
  let halted = '';
  let stopped = false;
  let creditsDuring: boolean | undefined;
  const okLook: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  let waits = 0;
  const driver: any = {
    refuseCredits: false,
    creditsRefused: false,
    async findExistingMediaNames(names: string[]) {
      return { found: new Set(names.filter((n) => flow.has(n))) };
    },
    async sendPromptAndWait(prompt: string) {
      creditsDuring = driver.refuseCredits;
      orders.push(prompt);
      if (o.blockAt === orders.length) return { ok: false, blocked: true, blockedReason: 'CAPTCHA' };
      if (o.stopAt === orders.length) stopped = true;
      if (o.notSentAt === orders.length) return { ok: false, error: 'Botón Start generation no disponible o deshabilitado.' };
      if (o.creditsAt === orders.length) {
        driver.creditsRefused = true;
        return { ok: true, projectUrl: 'https://flow/p' };
      }
      const wanted = Array.from(prompt.matchAll(/fix the name to (\S+)/g)).map((m) => m[1]);
      for (const w of wanted) if (!o.never || !o.never.test(w)) flow.add(w), takes.set(w, (takes.get(w) || 0) + 1);
      if (o.asksCredits && wanted.some((w) => o.never?.test(w))) driver.creditsRefused = true;
      waits = 0;
      return { ok: true, projectUrl: 'https://flow/p' };
    },
    async waitForMediaItemsReady(names: string[]) {
      if (waits++ < (o.slowRounds || 0)) return { missing: names };
      return { missing: names.filter((n) => !flow.has(n)) };
    },
    async downloadVideo1080p(name: string, dir: string) {
      if (o.badDownload?.test(name)) return { ok: false, error: 'La descarga no terminó.' };
      const f = path.join(dir, `${name}.mp4`);
      fs.writeFileSync(f, (takes.get(name) || 0) > 1 ? `${name} toma ${takes.get(name)}` : name);
      return { ok: true, filePath: f };
    },
  };
  const run: PairRun = {
    aspect: '16:9',
    clips,
    driver,
    stateOf(c) {
      const n = Number(c.clipNumber);
      if (!states.has(n)) states.set(n, { image: 'pending', video: 'pending', imageAttempts: 0, videoAttempts: 0, updatedAt: 0, ...(o.states?.[n] || {}) });
      return states.get(n)!;
    },
    secondsOf: () => 10,
    cleanPrompt: clean,
    projectUrl: () => 'https://flow/p',
    keepUrls: () => {},
    stopNow: () => stopped || Boolean(halted),
    block: (r) => (halted = r),
    say: (l) => log.push(l),
    save: () => {},
    working: () => {},
    downloadDir: dirs.down,
    tempDir: dirs.temp,
    async pictureFile(name, stem) {
      if (!flow.has(name)) return '';
      const f = path.join(dirs.temp, `${stem}.jpg`);
      fs.writeFileSync(f, name);
      return f;
    },
    reviews: o.reviews !== false,
    async look(what, n, question, files) {
      questions.push(question);
      for (const f of files) assert.ok(fs.existsSync(f), `falta ${f}`);
      asked.push({ what, n, files: files.map((f) => path.basename(f)) });
      const l = looks.length ? looks.shift()! : okLook;
      if (l === 'stop') stopped = true;
      return l;
    },
    frames: async () => [],
    ...(o.closeUps
      ? {
          async closeUps(file: string, stem: string, how: { seconds?: number; feet?: boolean }) {
            enlarged.push({ file: path.basename(file), ...how });
            const piece = (name: string) => {
              const f = path.join(dirs.temp, `${stem}_${name}.jpg`);
              fs.writeFileSync(f, name);
              return f;
            };
            return {
              // (of a clip, the two halves of each moment)
              far: Array.from({ length: o.closeUps!(path.basename(file)) }, (_, i) => ({ t: i >> 1, file: piece(`lejos${i}`) })),
              feet: how.feet ? [piece('pies1'), piece('pies2')] : [],
            };
          },
        }
      : {}),
    ...(o.year ? { yearOf: () => o.year! } : {}),
    clipOnDisk(c) {
      const n = Number(c.clipNumber);
      const st = states.get(n);
      if (!o.onDisk?.includes(n) || st?.review || st?.replaceVideo) return '';
      const f = path.join(dirs.clips, `${n}_ya.mp4`);
      fs.writeFileSync(f, 'ya');
      return f;
    },
    async saveClip(c, file) {
      const f = path.join(dirs.clips, `${c.clipNumber}_Clip.mp4`);
      fs.copyFileSync(file, f);
      return f;
    },
    reject(c) {
      states.get(Number(c.clipNumber))!.replaceVideo = { file: 'x', mtimeMs: 1 };
    },
    async join(j) {
      joins.push(j);
      if (o.joinError) return { ok: false, error: o.joinError };
      // each part is its own video, whatever the file is called by now (the best take of a part is kept apart under another name)
      j.parts.forEach((f: string, i: number) => assert.match(fs.readFileSync(f, 'utf8'), new RegExp(`^Clip${['', 'B', 'C', 'D'][i]}_\\d+_`), `la parte ${i + 1} no es la suya`));
      fs.writeFileSync(j.out, 'unido');
      return { ok: true };
    },
    ...(o.turned
      ? {
          turned: async () => {
            if (o.stopWhileMeasuring) stopped = true;
            const m = o.turned!();
            // a clean clip that slides that much, unless the test says more
            return m === null ? null : { widths: 1, keeps: 0.9, keepsAt: 4, mixed: 0.03, mixedAt: 1, ...(typeof m === 'number' ? { widths: m } : m) };
          },
        }
      : {}),
    ...(o.closer
      ? {
          closer: async () => {
            const fits = o.closer!();
            return fits === null ? null : { fits, closer: 2.2 };
          },
        }
      : {}),
    ...(o.sameGround
      ? {
          sameGround: async () => {
            const m = o.sameGround!();
            return typeof m === 'number' ? { same: m, mirrored: 0 } : m;
          },
        }
      : {}),
    maxPictureLooks: 2,
    maxVideoTries: 3,
  };
  const left = () => [...fs.readdirSync(dirs.down), ...fs.readdirSync(dirs.temp)];
  return { run, orders, log, asked, questions, enlarged, joins, states, flow, dirs, left, halted: () => halted, creditsDuring: () => creditsDuring };
}
const kinds = (orders: string[]) =>
  orders.map((p) => (/REDO /.test(p) ? 'rehacer ' : '') + (/REDO Clip|video clips using/.test(p) ? 'videos' : /ENDING frames|REDO (?:Final|Perfil)/.test(p) ? 'finales' : 'iniciales'));

test('a quarter and a full turn: pictures, their look, the videos, the join, the clip saved and reviewed', async () => {
  const p = paper([clipOf(21, QUARTER), clipOf(40, FULL)]);
  await runPairScenes(p.run);
  // (the profile of the way back is drawn once the picture from behind is there)
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'finales', 'videos']);
  assert.deepEqual(p.orders.slice(1, 3).map((o) => [...o.matchAll(/fix the name to (\w+?_\d+)_/g)].map((m) => m[1])), [['Final_21', 'Perfil_40', 'Final_40'], ['PerfilB_40']]);
  assert.equal((p.orders[3].match(/^Clip \d+[B-D]? \[First Frame/gm) || []).length, 5);
  assert.deepEqual(p.asked.map((a) => `${a.what} ${a.n}`), ['pictures 21', 'pictures 40', 'clip 21', 'clip 40']);
  assert.deepEqual(p.asked.map((a) => a.files.filter((f) => /^giro_/.test(f)).length), [2, 4, 2, 4]);
  assert.equal(p.joins.length, 1);
  assert.deepEqual(p.joins[0].parts.map((f: string) => path.basename(f)), ['Clip_40', 'ClipB_40', 'ClipC_40', 'ClipD_40'].map((n) => `${n}_generate_a_video_in_16_9.mp4`));
  assert.equal(p.joins[0].durationSec, 10);
  assert.equal(fs.readFileSync(path.join(p.dirs.clips, '40_Clip.mp4'), 'utf8'), 'unido');
  assert.equal(fs.readFileSync(path.join(p.dirs.clips, '21_Clip.mp4'), 'utf8'), 'Clip_21_generate_a_video_in_16_9');
  for (const n of [21, 40]) {
    const st = p.states.get(n)!;
    assert.deepEqual([st.image, st.video, st.videoAttempts, st.note, st.review.verdict, st.review.videoFile], ['done', 'done', 1, '', 'ok', `${n}_Clip.mp4`]);
  }
  assert.deepEqual(p.left(), []);
  assert.equal(p.creditsDuring(), true); // nothing here may spend credits…
  assert.equal((p.run.driver as any).refuseCredits, false); // …and the driver is given back as it was
});

test('what Flow already has is not asked for again; a scene in the folder only gets its review', async () => {
  const names = ['Inicial_21', 'Final_21'].map((x) => `${x}_create_an_image_in_16_9`);
  const p = paper([clipOf(21, QUARTER), clipOf(30, HALF), clipOf(31, HALF)], { inFlow: [...names, 'Final_30_create_an_image_in_16_9', 'Clip_30_generate_a_video_in_16_9'], onDisk: [31] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['videos']);
  assert.doesNotMatch(p.orders[0], /Clip_30|Clip_31/);
  assert.deepEqual(p.asked.map((a) => `${a.what} ${a.n}`), ['pictures 21', 'clip 21', 'clip 30', 'clip 31']);
  assert.equal(p.states.get(31)!.videoAttempts, 0);
  // a video from when the scene was an ordinary one, without an ending picture, is not this turn
  const q = paper([clipOf(30, HALF)], { inFlow: ['Inicial_30_create_an_image_in_16_9', 'Clip_30_generate_a_video_in_16_9'] });
  await runPairScenes(q.run);
  assert.deepEqual(kinds(q.orders), ['finales', 'rehacer videos']);
  assert.match(q.orders[1], /made without the ending picture/);
  // … unless its two pictures were looked at: the ending one is only not seen this time
  const looked = { imageCheck: { verdict: 'ok', file: 'Inicial_30_create_an_image_in_16_9 + Final_30_create_an_image_in_16_9' } };
  const r = paper([clipOf(30, HALF)], { inFlow: ['Inicial_30_create_an_image_in_16_9', 'Clip_30_generate_a_video_in_16_9'], states: { 30: looked } });
  await runPairScenes(r.run);
  assert.deepEqual([r.orders, r.states.get(30)!.video], [[], 'done']);
});

test('a rejected ending picture is made again from the same start; a rejected start takes the ending one with it', async () => {
  const bad = (cause: string): PairLook => ({ verdict: 'bad', summary: 'lleva otra ropa', cause });
  const second = paper([clipOf(21, QUARTER)], { looks: [bad('segunda')] });
  await runPairScenes(second.run);
  assert.deepEqual(kinds(second.orders), ['iniciales', 'finales', 'rehacer finales', 'videos']);
  assert.match(second.orders[2], /lleva otra ropa/);
  const first = paper([clipOf(21, QUARTER)], { looks: [bad('primera')] });
  await runPairScenes(first.run);
  assert.deepEqual(kinds(first.orders), ['iniciales', 'finales', 'rehacer iniciales', 'rehacer finales', 'videos']);
  // still wrong at the second look: the clip is made and marked, never a third picture
  const twice = paper([clipOf(21, QUARTER)], { looks: [bad('segunda'), bad('segunda')] });
  await runPairScenes(twice.run);
  assert.deepEqual(kinds(twice.orders), ['iniciales', 'finales', 'rehacer finales', 'videos']);
  assert.equal(twice.states.get(21)!.imageCheck.gaveUp, true);
  assert.match(twice.states.get(21)!.note!, /mira el clip/);
});

test('a rejected clip is deleted and made again, the four parts of a full turn, and never more than three times', async () => {
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const bad: PairLook = { verdict: 'bad', summary: 'se gira él', cause: 'video' };
  const p = paper([clipOf(40, FULL)], { looks: [ok, bad] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'finales', 'videos', 'rehacer videos']);
  assert.match(p.orders[4], /REDO Clip_40_[\s\S]*REDO ClipB_40_[\s\S]*REDO ClipC_40_[\s\S]*REDO ClipD_40_/);
  assert.match(p.orders[4], /\[First Frame: @PerfilB_40_create_an_image_in_16_9\] \[Last Frame: @Inicial_40_create_an_image_in_16_9\]/);
  assert.equal(p.states.get(40)!.video, 'done');
  assert.equal(p.states.get(40)!.replaceVideo, undefined);
  assert.equal(p.states.get(40)!.reviews!.length, 2);

  const never = paper([clipOf(21, QUARTER)], { looks: [ok, bad, bad, bad, bad] });
  await runPairScenes(never.run);
  assert.equal(kinds(never.orders).filter((k) => k.endsWith('videos')).length, 3);
  assert.match(never.states.get(21)!.note!, /sigue mal tras 3 intentos/);
  assert.equal(never.states.get(21)!.video, 'done'); // the last one stays in the folder, to be looked at by hand
});

test('stopped and started again: pictures already looked at are not looked at twice, and a redone clip is only brought', async () => {
  const names = ['Inicial_21_create_an_image_in_16_9', 'Final_21_create_an_image_in_16_9'];
  const seen = { verdict: 'ok', file: names.join(' + ') };
  const p = paper([clipOf(21, QUARTER)], { inFlow: names, states: { 21: { imageCheck: seen } } });
  await runPairScenes(p.run);
  assert.deepEqual(p.asked.map((a) => a.what), ['clip']);
  assert.equal(p.asked[0].files.length, 3); // the clip and both pictures all the same
  // a check of the starting picture alone (from before it had an ending one) does not count for the two
  const other = paper([clipOf(21, QUARTER)], { inFlow: names, states: { 21: { imageCheck: { verdict: 'ok', file: names[0] } } } });
  await runPairScenes(other.run);
  assert.deepEqual(other.asked.map((a) => a.what), ['pictures', 'clip']);

  // ❌, made again in Flow, and stopped before the new one was saved
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const s = paper([clipOf(21, QUARTER)], { looks: [ok, { verdict: 'bad', summary: 'salta', cause: 'video' }] });
  const download = s.run.driver.downloadVideo1080p;
  let brought = 0;
  s.run.driver.downloadVideo1080p = async (...a) => (++brought === 2 ? { ok: false, error: 'corte' } : download(...a));
  await runPairScenes(s.run);
  assert.equal(s.orders.length, 4);
  await runPairScenes(s.run);
  assert.equal(s.orders.length, 4); // nothing asked again
  assert.equal(s.states.get(21)!.review.verdict, 'ok');
  assert.equal(s.states.get(21)!.replaceVideo, undefined);
});

test('«Rehacer» by hand makes another one, with its pictures too when asked, instead of bringing the same', async () => {
  const pictures = ['Inicial', 'Perfil', 'Final', 'PerfilB'].map((x) => `${x}_40_create_an_image_in_16_9`);
  const inFlow = [...pictures, ...['Clip', 'ClipB', 'ClipC', 'ClipD'].map((x) => `${x}_40_generate_a_video_in_16_9`)];
  const marker = { file: '40_Clip.mp4', mtimeMs: 1 };
  const video = paper([clipOf(40, FULL)], { inFlow, states: { 40: { replaceVideo: marker, redoAsked: true, imageCheck: { verdict: 'ok', file: pictures.join(' + ') } } } });
  await runPairScenes(video.run);
  assert.deepEqual(kinds(video.orders), ['rehacer videos']);
  assert.match(video.orders[0], /otra versión/);
  assert.deepEqual(video.asked.map((a) => a.what), ['clip']);
  assert.equal(video.states.get(40)!.redoAsked, undefined);
  // with a clip in the folder or without one (its download had failed)
  for (const more of [{ replaceVideo: marker }, {}]) {
    const both = paper([clipOf(40, FULL)], { inFlow, states: { 40: { ...more, redoAsked: true, redoPictures: true } } });
    await runPairScenes(both.run);
    assert.deepEqual(kinds(both.orders), ['rehacer iniciales', 'rehacer finales', 'rehacer finales', 'rehacer videos']);
    assert.equal(both.states.get(40)!.redoPictures, undefined);
  }
});

test('a new version that nobody has seen yet is brought when the run is taken up again, never deleted', async () => {
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const o: Parameters<typeof paper>[1] = { looks: [ok, { verdict: 'bad', summary: 'se gira él', cause: 'video' }] };
  const p = paper([clipOf(21, QUARTER)], o);
  const look = p.run.look;
  // rejected, made again, and then its download fails
  p.run.look = async (...a) => {
    const l = await look(...a);
    if (l && l !== 'stop' && l.verdict === 'bad') o.badDownload = /^Clip_21_/;
    return l;
  };
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer videos']);
  assert.match(p.states.get(21)!.note!, /descarga no terminó/);
  // «Retomar» gives every unfinished scene its tries back
  p.states.get(21)!.videoAttempts = 0;
  o.badDownload = undefined;
  await runPairScenes(p.run);
  assert.equal(p.orders.length, 4);
  assert.equal(p.states.get(21)!.video, 'done');
  assert.equal(p.states.get(21)!.review.verdict, 'ok');
});

test('what only takes long is waited for, and what Flow says it will not do for free is told as that', async () => {
  const slow = paper([clipOf(21, QUARTER), clipOf(30, HALF)], { slowRounds: 5 });
  await runPairScenes(slow.run);
  for (const n of [21, 30]) assert.equal(slow.states.get(n)!.video, 'done');
  assert.ok(slow.log.some((l) => /Flow va lento/.test(l)));
  const paid = paper([clipOf(21, QUARTER)], { never: /^Clip_21_/, asksCredits: true });
  await runPairScenes(paid.run);
  assert.match(paid.states.get(21)!.note!, /Pedía créditos y no se aceptaron: no se gastó nada/);
});

test('a clip in which the camera does not go round is made again on its own, and Gemini is not asked about it', async () => {
  const widths = [-1.1, -0.2, 1.1, -0.95, -1, -1];
  const p = paper([clipOf(40, FULL)], { turned: () => widths.shift()! });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'finales', 'videos', 'rehacer videos', 'rehacer videos']);
  for (const o of p.orders.slice(4)) assert.deepEqual(Array.from(o.matchAll(/REDO (\S+)/g)).map((m) => m[1]), ['ClipB_40_generate_a_video_in_16_9']);
  assert.match(p.orders[4], /has to slide steadily from right to left/);
  assert.ok(p.log.some((l) => /la cámara no da la vuelta en el cuarto 2: el fondo corre 0,20/.test(l)) && p.log.some((l) => /descarga 1080p del cuarto 3 de 4…/.test(l)));
  assert.deepEqual(p.asked.map((a) => a.what), ['pictures', 'clip']);
  assert.equal(p.states.get(40)!.review.verdict, 'ok');
  assert.ok(p.log.some((l) => /corre -1,10 veces/.test(l)) && p.log.some((l) => /corre 0,95 veces/.test(l)));
  assert.deepEqual(p.left(), []);
  // never: a few tries, then it is saved and marked with what was measured
  const n = paper([clipOf(21, QUARTER)], { turned: () => 0.1 });
  await runPairScenes(n.run);
  assert.equal(n.orders.filter((x) => /REDO Clip_21/.test(x)).length, 4);
  assert.deepEqual(n.asked.map((a) => a.what), ['pictures']);
  assert.equal(n.states.get(21)!.review.verdict, 'bad');
  assert.match(n.states.get(21)!.note!, /La cámara no da la vuelta\. Son 5 intentos/);
  assert.ok(fs.existsSync(path.join(n.dirs.clips, '21_Clip.mp4')));
  // not measured (it could not be read) or not a turn: nothing changes
  const u = paper([clipOf(21, QUARTER), { ...clipOf(22, QUARTER), videoPrompt: 'Clip 22: a door slowly opens' }], { turned: () => null });
  await runPairScenes(u.run);
  assert.deepEqual(kinds(u.orders), ['iniciales', 'finales', 'videos']);
});

test('a clip in which the person turns, and not the camera, is made again; if they all do, the least bad one is saved as ❌', async () => {
  // the place slides as in the good ones: only the person tells them apart (12/24/2026: Gemini took one of these for good)
  const leads = [104, 30];
  const p = paper([clipOf(41, QUARTER)], { turned: () => ({ widths: 1.3, lead: leads.shift()!, leadAt: 3.75 }) });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer videos']);
  assert.match(p.orders[3], /it was the subject who turned round, not the camera/);
  assert.ok(p.log.some((l) => /se adelanta a la cámara 104° como mucho/.test(l)) && p.log.some((l) => /es la persona quien se gira, y no la cámara: va 104° por delante/.test(l)));
  assert.deepEqual([p.states.get(41)!.video, p.states.get(41)!.review.verdict, p.states.get(41)!.note], ['done', 'ok', '']);
  assert.deepEqual(p.left(), []);

  const all = [100, 82, 99, 120, 104];
  const n = numbered(paper([clipOf(41, QUARTER)], { turned: () => ({ lead: all.shift()!, leadAt: 4 }) }));
  await runPairScenes(n.run);
  assert.equal(savedText(n, 41), 'toma 2');
  assert.deepEqual(n.asked.map((a) => a.what), ['pictures']); // measured, not a matter of opinion
  assert.equal(n.states.get(41)!.review.verdict, 'bad');
  assert.match(n.states.get(41)!.review.summary, /va 82° por delante del fondo/);
  assert.match(n.states.get(41)!.note!, /Se gira la persona, y no la cámara\. Son 5 intentos[\s\S]*cambia su acción/);
  assert.deepEqual(n.left(), []);

  // one that dissolves is worth more than one in which the person turns, whichever comes first
  const mix: Array<Partial<TurnMeasure>> = [{ lead: 90 }, { keeps: 0.5 }, { lead: 80 }, { widths: 0.1 }, { lead: 71 }];
  const m = numbered(paper([clipOf(41, QUARTER)], { turned: () => mix.shift()! as any }));
  await runPairScenes(m.run);
  assert.equal(savedText(m, 41), 'toma 2');
  assert.match(m.states.get(41)!.note!, /se ven dos imágenes a la vez/);
  // the next one could not be measured: it may be good, and Gemini looks at it
  const after: Array<Partial<TurnMeasure> | null> = [{ lead: 90 }, null];
  const u = numbered(paper([clipOf(41, QUARTER)], { turned: () => after.shift()! as any }));
  await runPairScenes(u.run);
  assert.equal(savedText(u, 41), 'toma 2');
  assert.deepEqual(u.asked.map((a) => a.what), ['pictures', 'clip']);
  assert.deepEqual(u.left(), []);
  // around a statue there is nobody to look at, and just under the limit nothing is said; a quarter is stricter
  for (const [how, lead, again] of [[FULL, undefined, false], [FULL, 49, false], [FULL, 51, true], [HALF, 49, false], [HALF, 51, true], [QUARTER, 49, false], [QUARTER, 51, true]] as const) {
    let first = true;
    const s = paper([clipOf(41, how)], { turned: () => ({ widths: how === QUARTER ? 1.1 : -1.1, lead: first ? ((first = false), lead) : 0 }) });
    await runPairScenes(s.run);
    assert.deepEqual(kinds(s.orders), ['iniciales', 'finales', ...(how === FULL ? ['finales'] : []), 'videos', ...(again ? ['rehacer videos'] : [])], `${how} ${lead}`);
  }
});

test('each video is measured for the degrees it has to turn: 90 in a quarter and in each part of a half turn or a full one', async () => {
  const slid = [1, -1, -1, -1, -1, -1, -1];
  const p = paper([clipOf(21, QUARTER), clipOf(30, HALF), clipOf(40, FULL)], { turned: () => slid.shift()! });
  const measured: number[] = [];
  const turned = p.run.turned!;
  p.run.turned = (f, degrees) => (measured.push(degrees), turned(f, degrees));
  await runPairScenes(p.run);
  assert.deepEqual(measured, Array(7).fill(90));
});

/** What an earlier version left in Flow of a half turn around somebody who stays in the spot: one take, and no profile. */
const oneTake = (n: number) => [`Inicial_${n}_create_an_image_in_16_9`, `Final_${n}_create_an_image_in_16_9`, `Clip_${n}_generate_a_video_in_16_9`];
const walking = (n: number) => clipOf(n, HALF, { videoPrompt: video('half a circle, 180 degrees,', 'keeps walking slowly along the terrace').replace("to the camera's right", "to the camera's right, from exactly in front, past the left side, to exactly behind,") });
const MIDDLE = (n: number) => `Perfil_${n}_create_an_image_in_16_9`;

test('a half turn around somebody who walks goes through a third picture, in profile, in two videos that are joined', async () => {
  const p = paper([walking(50)], { turned: () => 0.9 });
  const measured: number[] = [];
  const turned = p.run.turned!;
  p.run.turned = (f, degrees) => (measured.push(degrees), turned(f, degrees));
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos']);
  // both are made from the starting picture; the one half way needs no words of the page
  assert.match(p.orders[1], /ALL 2 of these ENDING frames/);
  assert.match(p.orders[1], /Image 50_MID \[Same scene as: @Inicial_50[^\]]*\] \[Image Name: Perfil_50[^\]]*\]: [\s\S]*clean profile, facing the LEFT of the frame, a moment later in the same walk[\s\S]*The background is now what lies along the LEFT side of @Inicial_50/);
  assert.match(p.orders[1], /Image 50_END [\s\S]*exact REVERSE ANGLE/);
  assert.match(p.orders[2], /Clip 50 \[First Frame: @Inicial_50[^\]]*\] \[Last Frame: @Perfil_50[^\]]*\][^\n]*FIRST PART of a half turn[^\n]*a quarter of a circle, 90 degrees,[^\n]*from exactly in front to the left side in clean profile,/);
  assert.match(p.orders[2], /Clip 50B \[First Frame: @Perfil_50[^\]]*\] \[Last Frame: @Final_50[^\]]*\][^\n]*SECOND PART of the same half turn[^\n]*from the left side in clean profile to exactly behind,/);
  assert.doesNotMatch(p.orders[2], /180|half a circle/);
  assert.deepEqual(measured, [90, 90]);
  assert.equal(p.joins.length, 1);
  assert.equal(p.joins[0].durationSec, 10);
  // Gemini sees the three pictures, before and after
  assert.deepEqual(p.asked.map((a) => [a.what, a.files.filter((f) => /^giro_/.test(f)).length]), [['pictures', 3], ['clip', 3]]);
  assert.deepEqual([p.states.get(50)!.video, p.states.get(50)!.review.verdict, p.states.get(50)!.note], ['done', 'ok', '']);
  assert.deepEqual(p.left(), []);
  // each part has only one way to go: the other way ends on the other profile
  const wrong = paper([walking(50)], { turned: () => -0.9 });
  await runPairScenes(wrong.run);
  assert.equal(wrong.states.get(50)!.review.verdict, 'bad');
});

test('a half turn around somebody who stays in the spot is made in two parts too, each one as long as it takes at its own speed', async () => {
  const seated = "Generate a video in 16-9 horizontal aspect ratio across 10 seconds showing a full shot, the camera orbits half a circle, 180 degrees, around the fisherman to the camera's left, from exactly in front, past his right side, to exactly behind, while the fisherman stays seated on the log and keeps mending the net from the first to the last instant; as the camera comes round behind him, the long beach comes into view beyond him; the others keep to their own tasks, fixed subject count from 0s to 10s, single continuous shot, strictly no shot changes, with subtle ambient foley of small waves.";
  // what was tried in Flow: 4 seconds each in the scenes of up to 9; a longer one needs more
  for (const [scene, seconds] of [[8, 4], [9, 4], [10, 6], [13, 6], [16, 8]] as const) {
    const parts = pairVideosOf(48, 'HALF', seated, '16:9', true, scene);
    assert.deepEqual(parts.map((v) => [v.name, v.from, v.to, v.degrees, v.seconds]), [
      ['Clip_48_generate_a_video_in_16_9', 'Inicial_48_create_an_image_in_16_9', MIDDLE(48), 90, seconds],
      ['ClipB_48_generate_a_video_in_16_9', MIDDLE(48), 'Final_48_create_an_image_in_16_9', 90, seconds],
    ]);
    for (const v of parts) {
      assert.match(v.prompt, new RegExp(`across ${seconds} seconds[\\s\\S]*from 0s to ${seconds}s`));
      // at their own speed, the action is asked for like in a quarter; and nobody walks
      assert.match(v.prompt, /at least once every second/);
      assert.doesNotMatch(v.prompt, /calm and slow|walk|180|half a circle/);
    }
  }
  assert.deepEqual([...pairVideosOf(1, 'QUARTER', seated, '16:9', true, 10), ...pairVideosOf(1, 'FULL', seated, '16:9', true, 10), ...pairVideosOf(1, '', seated, '16:9', true, 10)].map((v) => v.seconds), [8, 4, 4, 4, 4, 8]);
  const [a, b] = pairVideosOf(48, 'HALF', seated, '16:9');
  assert.match(a.prompt, /^FIRST PART of a half turn: [^.]*, in front of the person, goes[^.]*, beside the person\. What is far away behind the person slides out of the frame toward the LEFT[^.]*\. Generate a video [^.]*to the camera's left, from exactly in front to the right side in clean profile, while/);
  assert.match(b.prompt, /^SECOND PART of the same half turn, in the SAME direction: [^.]*, beside the person, goes on[^.]*, right behind the person\. What lies behind the person slides toward the LEFT[^.]*\. Generate a video [^.]*to the camera's left, from the right side in clean profile to exactly behind, while/);
  // what comes into view behind him belongs to the part that ends there
  assert.doesNotMatch(a.prompt, /comes into view/);
  assert.match(a.prompt, /from the first to the last instant; the others keep to their own tasks[\s\S]*With subtle ambient foley of small waves\./);
  assert.match(b.prompt, /as the camera comes round behind him, the long beach comes into view beyond him;/);
  // … also when it is the last thing said, with only a comma before what the page adds, and told in other words
  for (const said of [
    '; as the camera comes round behind him, the long beach comes into view beyond him',
    '; the long beach comes into view beyond him as the camera swings round behind him',
    '; once the camera is right behind the fisherman, the long beach appears far beyond him',
  ]) {
    const [early, late] = pairVideosOf(48, 'HALF', seated.replace(/; as the camera comes[^.]*tasks/, said), '16:9');
    assert.match(early.prompt, /keeps mending the net from the first to the last instant[.,]/, said);
    assert.doesNotMatch(early.prompt, /beach|(?:comes round|swings round|is right) behind/, said);
    assert.ok(late.prompt.includes(said), said);
  }
  // (and what the page adds is not lost with it)
  const [styled] = pairVideosOf(48, 'HALF', seated.replace(/; the others[\s\S]*$/, ', cinematic documentary realism, 8k resolution, no modern objects.'), '16:9');
  assert.match(styled.prompt, /from the first to the last instant, cinematic documentary realism, 8k resolution, no modern objects\./);
  // Flow is told that each one has its own length, and a scene with only videos of 8 seconds has the order of before
  assert.match(buildFlowPairVideosPrompt([a, b], '16:9'), /\[Duration: 4s\][\s\S]*\[Duration: 4s\][\s\S]*\n\nEvery clip has exactly the length written in its own \[Duration\]\.$/);
  assert.match(buildFlowPairVideosPrompt(pairVideosOf(21, 'QUARTER', seated, '16:9'), '16:9'), / fix the name to Clip_21_generate_a_video_in_16_9$/);

  const p = paper([clipOf(48, HALF)], { turned: () => -0.9 });
  const texts: string[] = [];
  const look = p.run.look;
  p.run.look = (what, n, prompt, files) => (texts.push(prompt), look(what, n, prompt, files));
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos']);
  // in profile he is where he was, on the same thing, now seen from its end: nothing of a walk or of a path
  const profile = p.orders[1].split('\n\n').find((i) => /^Image 48_MID/.test(i))!;
  assert.match(profile, /the same person as in @Inicial_48[^.]* still in the same spot and in the same posture as there, and still doing the same work with the same things in the hands; what the person sits on there, if anything, is the same one, now seen from its end, pointing straight away from the camera\./);
  assert.match(profile, /from its right side, in clean profile, facing the RIGHT[\s\S]*what lies along the RIGHT side of @Inicial_48_\S+, beyond the person and straight across the whole frame from one edge to the other, LEVEL; /);
  assert.doesNotMatch(profile, /walk|path|stride/);
  assert.match(p.orders[2], /\[Last Frame: @Perfil_48_[\s\S]*\[First Frame: @Perfil_48_/);
  assert.deepEqual([p.joins.length, p.states.get(48)!.video, p.states.get(48)!.review.verdict], [1, 'done', 'ok']);
  assert.match(texts[0], /en la segunda se ve de perfil, desde su lado derecho, mirando hacia la derecha del cuadro/);
  assert.match(texts[1], /un solo clip de 10 segundos[\s\S]*la imagen de su primer fotograma, la de la mitad del giro, la imagen de su último fotograma/);
  assert.deepEqual(p.left(), []);
  // one that has to be made again is asked for with its own length too
  const worse = [-0.1, -0.9, -0.9];
  const again = paper([clipOf(48, HALF)], { turned: () => worse.shift()! });
  await runPairScenes(again.run);
  assert.match(again.orders[3], /REDO Clip_48_[^\n]*\[Duration: 6s\][\s\S]*Every clip has exactly the length written in its own \[Duration\]\.$/);
  // around a statue nobody walks nor sits
  const statue = "the camera orbits half a circle, 180 degrees, around the old bronze statue to the camera's left, while the smoke of the brazier keeps rising";
  assert.match(pairVideosOf(9, 'HALF', statue, '16:9')[1].prompt, /beside the subject, goes on[^.]*right behind the subject\./);
  const side = buildFlowFinalImagesPrompt(endingsOf(9, 'HALF', 'from behind', statue), '16:9').split('\n\n')[1];
  assert.match(side, /of the same subject as in @Inicial_9_\S+ with nothing in it changed[\s\S]*the thing itself exactly as it was/);
  assert.doesNotMatch(side, /the same person|posture|sits/);
});

test('half a turn around somebody who stays in the spot goes to the left whatever its words say; around one who walks, they rule', async () => {
  // (it ends behind either way, and the good ones of the night of 12/24/2026 went to the left: these are the words of one)
  const right = video(HALF, 'stays seated on the keel and keeps feeding the rope').replace("to the camera's right", "to the camera\u2019s right, from exactly in front, past the left side, to exactly behind,");
  const p = paper([{ ...clipOf(48, HALF), videoPrompt: right }], { turned: () => -0.9 });
  const texts: string[] = [];
  const look = p.run.look;
  p.run.look = (what, n, prompt, files) => (texts.push(prompt), look(what, n, prompt, files));
  await runPairScenes(p.run);
  assert.equal(p.states.get(48)!.review.verdict, 'ok');
  assert.match(p.orders[2], /to the camera's left, from exactly in front to the right side in clean profile,[\s\S]*to the camera's left, from the right side in clean profile to exactly behind,/);
  // Gemini reads the way it does go
  assert.match(texts[1], /to the camera's left, from exactly in front, past the right side, to exactly behind,/);
  for (const t of [p.orders[1], p.orders[2], ...texts]) assert.doesNotMatch(t, /camera['’]s right|(?:past|to|from) the left side|its left side/);
  const [a, b] = pairVideosOf(50, 'HALF', walking(50).videoPrompt, '16:9');
  for (const v of [a, b]) assert.match(v.prompt, /to the camera's right,[\s\S]*the left side in clean profile/);
});

test('half a turn is told as two quarters, and to the left, in whatever words the scene says it', () => {
  const said = (camera: string) => `a full shot, the camera ${camera}, while the sailor stays in place and gives the capstan a half turn to its right, single continuous shot`;
  const QUARTERS = [/a quarter of a circle/, /from exactly in front to the right side in clean profile/, /from the right side in clean profile to exactly behind/];
  for (const camera of [
    // (a real one: what lay on the side it does not go to is not told either)
    "orbits half a circle, 180 degrees, around the sailor, to the camera's right, toward the open side of the bastion and away from the watchtower, from exactly in front, past his left side, to exactly behind",
    "makes a half turn of 180 degrees around the sailor to camera right, from exactly in front, past his left profile, to exactly behind",
    'orbits half of a circle around the sailor to its right, from the front, passing his left flank, to the back view',
    'orbits in a slow semicircular path around the sailor, starting in front of him, along his left side, and ending behind him',
    'arcs half a full circle around the sailor, the background sliding from left to right, from his front, past his left side, to his back',
    // (the degrees spelled out, which the reader takes too)
    "orbits half a circle, one hundred eighty degrees, around the sailor to the camera's right, from exactly in front, past his left side, to exactly behind",
  ]) {
    assert.equal(cameraTurnOfText(said(camera)), 'HALF', camera);
    const parts = pairVideosOf(1, 'HALF', said(camera), '16:9');
    parts.forEach((v, i) => {
      const told = v.prompt.slice(v.prompt.indexOf('a full shot'), v.prompt.indexOf(', while'));
      assert.match(told, QUARTERS[0], told);
      assert.match(told, QUARTERS[1 + i], told);
      assert.doesNotMatch(told, /half|semi|180|hundred|\bright\b(?! side in clean profile| to left)|left (?:side|profile|flank)|from left to right|toward the open side|to (?:his|the) back/, told);
      // what he does is his own
      assert.match(v.prompt, /gives the capstan a half turn to its right/);
    });
  }
  // … and so is the way his action goes: a pot stirred round and round in front of her is not the camera's way back
  // (it came out as «keeps stirring the pot round of her» and «keeps swinging his bell up of him»)
  const camera = "a full shot, the camera orbits half a circle, 180 degrees, around the cook, to the camera's left, from exactly in front, past the right side, to exactly behind";
  for (const does of ['the cook keeps stirring the pot round and round in front of her', 'the cook keeps swinging a bell up and then back down in front of her']) {
    const parts = pairVideosOf(1, 'HALF', `${camera}, while ${does}, single continuous shot`, '16:9');
    assert.equal(parts.length, 2);
    for (const v of parts) assert.ok(v.prompt.includes(`, while ${does}`), v.prompt);
  }
  // the way back of a full turn, which is the camera's, still goes, and the action stays whole
  const whole = "a full shot, the camera orbits a full circle, 360 degrees, around the cook to the camera's left, from exactly in front, past the right side, to exactly behind and on past the left side to the front again";
  const four = pairVideosOf(1, 'FULL', `${whole}, while the cook keeps stirring the pot round and round in front of her, single continuous shot`, '16:9');
  assert.equal(four.length, 4);
  for (const v of four) {
    assert.ok(v.prompt.includes(', while the cook keeps stirring the pot round and round in front of her'), v.prompt);
    assert.doesNotMatch(v.prompt.slice(0, v.prompt.indexOf(', while')), /front again|360|full circle/, v.prompt);
  }
  // … also when the scene tells the way after its «while», or the page opened it with the camera («the camera orbits a full circle, 360 degrees, around the subject, …»)
  for (const body of [
    "a full shot, the camera orbits a full circle, 360 degrees, around the cook to the camera's left while the cook keeps stirring the pot round and round in front of her, from exactly in front, past the right side, to exactly behind and on past the left side to the front again, single continuous shot",
    "the camera orbits a full circle, 360 degrees, around the subject, a full shot, while the cook keeps stirring the pot round and round in front of her, the camera glides round her from exactly in front, past her right side, to exactly behind and on past her left side to the front again, single continuous shot",
  ]) {
    const parts = pairVideosOf(1, 'FULL', body, '16:9');
    assert.equal(parts.length, 4);
    for (const v of parts) {
      assert.ok(v.prompt.includes('keeps stirring the pot round and round in front of her'), v.prompt);
      assert.doesNotMatch(v.prompt, /front again|to exactly behind and on/, v.prompt);
    }
    assert.match(parts[0].prompt, /from exactly in front to the right side in clean profile/);
    assert.match(parts[3].prompt, /from the left side in clean profile to exactly in front/);
  }
  // … and a full one that spells its degrees out: each quarter says its own
  for (const v of pairVideosOf(1, 'FULL', said("orbits a full circle, three hundred and sixty degrees, around the sailor to the camera's left, from exactly in front, past his right side, to exactly behind and on past his left side to the front again"), '16:9'))
    assert.match(v.prompt, /the camera orbits a quarter of a circle, 90 degrees, around the sailor/);
});

test('a half turn that an earlier version made in one take is not made again: only one that is no good, and then in two parts', async () => {
  const seen = (p: ReturnType<typeof paper>) => {
    const texts: string[] = [];
    const look = p.run.look;
    p.run.look = (what, n, prompt, files) => (texts.push(prompt), look(what, n, prompt, files));
    return texts;
  };
  // left in Flow and never brought, or saved and waiting for its review: the question is about the two pictures and the 8 seconds it has
  const inFlow = paper([clipOf(48, HALF)], { inFlow: oneTake(48), turned: () => 1.1 });
  const onDisk = paper([clipOf(48, HALF)], { inFlow: oneTake(48), onDisk: [48] });
  for (const p of [inFlow, onDisk]) {
    const texts = seen(p);
    await runPairScenes(p.run);
    assert.deepEqual([p.orders, p.joins, p.states.get(48)!.review.verdict], [[], [], 'ok']);
    assert.match(texts[0], /un solo clip de 8 segundos[\s\S]*la imagen de su primer fotograma, la imagen de su último fotograma/);
    assert.equal(p.asked[0].files.length, 3);
    assert.deepEqual(p.left(), []);
  }
  // it dissolves: what is missing is made (the picture in profile, and nothing else), looked at, and then the two parts
  const takes: Array<Partial<TurnMeasure>> = [{ keeps: 0.4, keepsAt: 5 }];
  const faded = paper([clipOf(48, HALF)], { inFlow: oneTake(48), turned: () => takes.shift() ?? { widths: -1 } });
  await runPairScenes(faded.run);
  assert.deepEqual(kinds(faded.orders), ['finales', 'rehacer videos']);
  assert.match(faded.orders[0], /ALL 1 of these ENDING frames[\s\S]*Image 48_MID/);
  assert.match(faded.orders[1], /REDO Clip_48_[^\n]*the whole half turn in one take[^\n]*FIRST PART[\s\S]*REDO ClipB_48_[^\n]*SECOND PART/);
  assert.match(faded.log.join('\n'), /hacia el segundo 5 se ven dos imágenes a la vez[^\n]*ahora se hace en dos cuartos de vuelta/);
  assert.deepEqual(faded.asked.map((a) => [a.what, a.files.length]), [['pictures', 3], ['clip', 4]]);
  const st = faded.states.get(48)!;
  assert.deepEqual([st.video, st.review.verdict, st.note, st.redoAsked, st.inQuarters, faded.joins.length, faded.left()], ['done', 'ok', '', undefined, true, 1, []]);
  // stopped in the middle, the next run does not take that one for the first part
  for (const stopAt of [1, 2]) {
    const once: Array<Partial<TurnMeasure>> = [{ widths: 0.1 }];
    const half = paper([clipOf(48, HALF)], { inFlow: oneTake(48), turned: () => once.shift() ?? { widths: -1 }, stopAt });
    await runPairScenes(half.run);
    assert.deepEqual([half.orders.length, half.states.get(48)!.video, half.joins.length], [stopAt, 'pending', 0]);
    const next = paper([clipOf(48, HALF)], { inFlow: [...half.flow], states: { 48: { ...half.states.get(48)! } }, turned: () => -1 });
    await runPairScenes(next.run);
    // (stopped with the order of the videos already in Flow, there is only to bring them)
    assert.deepEqual([kinds(next.orders), next.joins.length, next.states.get(48)!.review.verdict], [stopAt === 1 ? ['rehacer videos'] : [], 1, 'ok']);
  }
  // Gemini turns it down, in Flow or already saved; with the fault in the pictures, all of them are made again
  // (the one in profile only once, from the new starting picture)
  for (const [cause, orders] of [['video', ['finales', 'rehacer videos']], ['imagen', ['rehacer iniciales', 'finales', 'rehacer finales', 'rehacer videos']]] as const)
    for (const how of [{}, { onDisk: [48] }]) {
      const p = paper([clipOf(48, HALF)], { inFlow: oneTake(48), looks: [{ verdict: 'bad', summary: 'dos hombres de más', cause }], ...how });
      await runPairScenes(p.run);
      assert.deepEqual([kinds(p.orders), p.states.get(48)!.review.verdict, p.states.get(48)!.replaceVideo], [[...orders], 'ok', undefined], `${cause} ${JSON.stringify(how)}`);
      assert.match(p.orders.at(-1)!, /REDO Clip_48_[^\n]*dos hombres de más[\s\S]*REDO ClipB_48_/);
    }
  // «Rehacer video» on one of them: first the picture that it lacks
  const looked = { verdict: 'ok', file: oneTake(48).slice(0, 2).join(' + ') };
  const byHand = paper([clipOf(48, HALF)], { inFlow: oneTake(48), states: { 48: { redoAsked: true, imageCheck: looked, replaceVideo: { file: '48_Clip.mp4', mtimeMs: 1 } } } });
  await runPairScenes(byHand.run);
  assert.deepEqual([kinds(byHand.orders), byHand.joins.length, byHand.states.get(48)!.review.verdict], [['finales', 'rehacer videos'], 1, 'ok']);
  assert.match(byHand.orders[1], /the whole half turn in one take/);
  // … and on one that was already made in two parts (the button forgets the rest of its state): both again, and nothing else
  const inTwo = [oneTake(48)[0], MIDDLE(48), oneTake(48)[1], oneTake(48)[2], 'ClipB_48_generate_a_video_in_16_9'];
  const twice = paper([clipOf(48, HALF)], { inFlow: inTwo, states: { 48: { redoAsked: true, imageCheck: { verdict: 'ok', file: inTwo.slice(0, 3).join(' + ') } } } });
  await runPairScenes(twice.run);
  assert.deepEqual([kinds(twice.orders), twice.joins.length], [['rehacer videos'], 1]);
  assert.match(twice.orders[0], /REDO Clip_48_[^\n]*El usuario pidió otra versión/);
  // its two pictures were ready and its video had not been made: the same, with nothing to delete
  const ready = paper([clipOf(48, HALF)], { inFlow: oneTake(48).slice(0, 2), states: { 48: { imageCheck: looked } } });
  await runPairScenes(ready.run);
  assert.deepEqual([kinds(ready.orders), ready.states.get(48)!.review.verdict], [['finales', 'videos'], 'ok']);
  // only the first part of a new one is seen in Flow: it was asked for in two, and it is not the whole turn
  const part = paper([clipOf(48, HALF)], { inFlow: oneTake(48), states: { 48: { inQuarters: true, imageCheck: { verdict: 'ok', file: [oneTake(48)[0], MIDDLE(48), oneTake(48)[1]].join(' + ') } } } });
  await runPairScenes(part.run);
  assert.equal(part.joins.length, 1);
});

test('a half turn of somebody who walks, saved when it had only two pictures: looked at with what there is, and made again whole', async () => {
  const [first, last, clip] = ['Inicial_50_create_an_image_in_16_9', 'Final_50_create_an_image_in_16_9', 'Clip_50_generate_a_video_in_16_9'];
  const st: Partial<PairState> = { video: 'done', videoAttempts: 1, videoFile: '50_ya.mp4', image: 'done', imageCheck: { verdict: 'ok', file: `${first} + ${last}` } };
  const p = paper([walking(50)], { inFlow: [first, last, clip], onDisk: [50], states: { 50: st }, looks: [{ verdict: 'bad', summary: 'el fondo no cuadra', cause: 'video' }], turned: () => 0.9 });
  const told: string[] = [];
  const look = p.run.look;
  p.run.look = (what, n, prompt, files) => (told.push(prompt), look(what, n, prompt, files));
  await runPairScenes(p.run);
  assert.deepEqual([p.asked[0].what, p.asked[0].files.length], ['clip', 3]);
  // one take of 8 seconds with two pictures; then, two joined into the 10 of the scene, with three
  assert.deepEqual(told.filter((t) => /Revisa el video/.test(t)).map((t) => [t.match(/clip de (\d+) segundos/)![1], /la de la mitad del giro/.test(t)]), [['8', false], ['10', true]]);
  // the picture of half way was never made: no video is asked for with it before it exists, and the other two were good
  assert.deepEqual(kinds(p.orders), ['finales', 'rehacer videos']);
  assert.match(p.orders[0], /ALL 1 of these ENDING frames[\s\S]*Perfil_50/);
  assert.match(p.orders[1], /First Frame: @Inicial_50_\S+\] \[Last Frame: @Perfil_50_[\s\S]*el fondo no cuadra/);
  assert.deepEqual([p.states.get(50)!.video, p.states.get(50)!.review.verdict], ['done', 'ok']);
});

test('«Rehacer imagen y video» on a half turn without its profile picture asks for that one only once', async () => {
  const p = paper([clipOf(48, HALF)], { inFlow: oneTake(48), states: { 48: { redoAsked: true, redoPictures: true, replaceVideo: { file: '48_Clip.mp4', mtimeMs: 1 } } } });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['rehacer iniciales', 'finales', 'rehacer finales', 'rehacer videos']);
  assert.deepEqual(p.orders.map((o) => (o.match(/fix the name to Perfil_48/g) || []).length), [0, 1, 0, 0]);
  // it is not in Flow: nobody is told to delete it
  assert.doesNotMatch(p.orders.join('\n'), /permanently delete[^.]*Perfil_48/);
  assert.equal(p.states.get(48)!.redoPictures, undefined);
});

test('pictures drawn for one side are looked at again when the camera goes to the other', async () => {
  const [first, last] = oneTake(21);
  // (the clip goes to the camera's right; what was saved before says nothing of the side)
  for (const [left, looked] of [[true, true], [false, false], [undefined, false]] as const) {
    const p = paper([clipOf(21, QUARTER)], { inFlow: [first, last], states: { 21: { imageCheck: { verdict: 'ok', file: `${first} + ${last}`, left } } } });
    await runPairScenes(p.run);
    assert.deepEqual(p.asked.map((a) => a.what), [...(looked ? ['pictures'] : []), 'clip'], String(left));
    if (looked) assert.equal(p.states.get(21)!.imageCheck.left, false);
  }
});

test('the camera goes round to the side that its words say, and to its left when nothing is said', async () => {
  const said = (videoPrompt: string, endImagePrompt = '') => cameraGoesLeft({ videoPrompt, endImagePrompt });
  assert.equal(said("the camera orbits half a circle around the friar to the camera's left, while he walks"), true);
  assert.equal(said("the camera orbits half a circle around the friar to the camera\u2019s right, while he walks"), false);
  // past his right side it goes to its own left; the horse that turns to its left is nobody's camera
  assert.equal(said('the camera orbits from exactly in front, past his left side, to exactly behind, while a horse turns to its right'), false);
  assert.equal(said('the camera orbits from exactly in front to the right side in clean profile'), true);
  assert.equal(said('the camera orbits half a circle, 180 degrees, around the friar', 'in clean profile, facing the LEFT of the frame'), false);
  assert.equal(said('the camera orbits half a circle, 180 degrees, around the friar', 'walking toward the RIGHT of the frame'), true);
  assert.equal(said('the camera orbits half a circle, 180 degrees, around the friar', 'facing and walking toward the LEFT of the frame'), false);
  assert.equal(said('the camera orbits half a circle, 180 degrees, around the friar to its right, while he walks'), false);
  assert.equal(said('the camera orbits half a circle, 180 degrees, around the friar, while his horse turns to its right'), true);
  // the same side in the other words Gemini uses
  const around = (rest: string) => `the camera orbits a quarter of a circle, 90 degrees, around the friar${rest}, while the friar keeps walking`;
  for (const [rest, left] of [
    [" to the camera's own right", false],
    [' to camera right', false],
    [", keeping the low wall to the camera's right, to the camera's left", true],
    [', from exactly in front of him to his left side in clean profile', false],
    [', from the front, passing his left profile', false],
    [', the background sliding from left to right', false],
  ] as const)
    assert.equal(said(around(rest)), left, rest);
  assert.equal(said(around(''), 'the friar now seen from his left side, in clean profile'), false);
  assert.equal(said("While the friar walks, the camera orbits a quarter of a circle, 90 degrees, around him to the camera's right"), false);
  // a shadow that falls to one side is not the person
  assert.equal(said('the camera orbits a full circle, 360 degrees, around the friar', 'the low sun from the right, his long shadow falling toward the left of the frame'), true);
  assert.equal(said('the camera orbits half a circle, 180 degrees, around the friar'), true);

  // somebody who walks, with the open land on the right of the starting picture: the two parts go to the left
  const toTheLeft = (n: number) => clipOf(n, HALF, { videoPrompt: video('half a circle, 180 degrees,', 'keeps walking slowly along the road').replace("to the camera's right", "to the camera's left, from exactly in front, past the right side, to exactly behind,") });
  const p = paper([toTheLeft(50)], { turned: () => -0.75 });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos']);
  assert.match(p.orders[1], /Image 50_MID [\s\S]*to the camera's left: the subject is now seen from its right side, in clean profile, facing the RIGHT of the frame[\s\S]*The background is now what lies along the RIGHT side of @Inicial_50[\s\S]*beyond its LEFT edge/);
  assert.match(p.orders[2], /FIRST PART of a half turn[^\n]*to the camera's left while[^\n]*from exactly in front to the right side in clean profile,[^\n]*slides steadily from right to left/);
  assert.match(p.orders[2], /SECOND PART of the same half turn[^\n]*from the right side in clean profile to exactly behind,[^\n]*slides steadily from right to left/);
  assert.doesNotMatch(p.orders.slice(1).join('\n'), /camera's right|from left to right/);
  // however the whole way is told, neither part keeps it: each one ends on its own last frame
  for (const way of [
    'from exactly in front of him, past his right side, to exactly behind him',
    "from exactly in front, past the man's right side, to exactly behind",
    'from exactly in front, past the right side in clean profile, to exactly behind',
    'from exactly in front, passing his right side, to exactly behind the friar',
    'from the front, around his right side, to directly behind him',
  ]) {
    const [a, b] = pairVideosOf(7, 'HALF', `the camera orbits half a circle, 180 degrees, around the friar to the camera's left, ${way}, while the friar keeps walking along the road, always facing the same way`, '16:9');
    assert.match(a.prompt, /around the friar to the camera's left, from exactly in front to the right side in clean profile, while the friar/, way);
    assert.match(b.prompt, /around the friar to the camera's left, from the right side in clean profile to exactly behind, while the friar/, way);
  }
  assert.deepEqual([p.states.get(50)!.video, p.states.get(50)!.review.verdict, p.states.get(50)!.note], ['done', 'ok', '']);
  // the other way is a mistake there, and Flow is told which one it is
  const takes = [0.9, -0.9, -0.9];
  const wrong = paper([toTheLeft(50)], { turned: () => takes.shift()! });
  await runPairScenes(wrong.run);
  const again = wrong.orders.filter((o) => /REDO/.test(o));
  assert.equal(again.length, 1);
  assert.match(again[0], /slide steadily from right to left during the whole clip/);
  assert.match(wrong.log.join('\n'), /el fondo corre -0,90 veces el ancho de la imagen \(hacia el lado contrario\)/);
  assert.equal(wrong.states.get(50)!.review.verdict, 'ok');
  // what Gemini is asked about the pictures says the same side
  assert.match(picturesReviewPrompt({ kind: 'QUARTER', first: 'a', last: 'b', video: 'c', left: true }), /desde su lado derecho, mirando hacia la derecha del cuadro/);
  assert.match(picturesReviewPrompt({ kind: 'QUARTER', first: 'a', last: 'b', video: 'c' }), /desde su lado izquierdo, mirando hacia la izquierda del cuadro/);
});

test('the sheets of the characters go in every picture where their face is seen, also when it is made again, and never in a video', async () => {
  const bad: PairLook = { verdict: 'bad', summary: 'es otro hombre', cause: 'primera' };
  const p = paper([walking(50), clipOf(21, QUARTER), clipOf(40, FULL)], { looks: [bad] });
  const asked: string[] = [];
  p.run.sheetsOf = (c, side) => (asked.push(`${c.clipNumber} ${side}`), KEEPER);
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'finales', 'rehacer iniciales', 'rehacer finales', 'videos']);
  /** the pictures of an order that carry the label, by their name */
  const labelled = (order: string) => order.split('\n').filter((l) => /^(?:Image|REDO) /.test(l) && l.includes(KEEPER_LABEL)).map((l) => l.match(/fix the name to (\w+?_\d+)_/)![1]);
  assert.deepEqual(p.orders.map(labelled), [['Inicial_50', 'Inicial_21', 'Inicial_40'], ['Perfil_50', 'Final_21', 'Perfil_40'], ['PerfilB_40'], ['Inicial_50'], ['Perfil_50'], []]);
  // half way it is the person of the starting picture; from behind nobody asks
  assert.ok(!asked.includes('50 end') && !asked.includes('40 end') && asked.includes('21 end'));
  assert.doesNotMatch(p.orders[5], /Reference images|@Lighthouse/);
  for (const o of p.orders.slice(0, 5)) assert.equal((o.match(/^\[Reference images: @Sheet = person\] means/gm) || []).length, 1);
});

test('a picture that Flow does not make with its sheets is asked for once more without them, and its scene says so', async () => {
  const refusing = (clips: any[], refuses: (item: string, orders: string[]) => boolean, looks: PairLook[] = []) => {
    const p = paper(clips, { turned: () => 0.9, looks });
    p.run.sheetsOf = (c) => (p.run.stateOf(c).noSheet ? [] : KEEPER);
    const send = p.run.driver.sendPromptAndWait;
    p.run.driver.sendPromptAndWait = async (prompt, o) => {
      const r = await send(prompt, o);
      for (const i of prompt.split('\n\n')) if (refuses(i, p.orders) && i.includes(KEEPER_LABEL)) p.flow.delete(/fix the name to (\S+)/.exec(i)![1]);
      return r;
    };
    return p;
  };
  const names = (order: string) => [...order.matchAll(/fix the name to (\w+?_\d+)_/g)].map((m) => m[1]);
  // the ones made from the starting picture: half way, and the end of a quarter
  const p = refusing([walking(50), clipOf(21, QUARTER)], (i) => /^Image \d+_(?:MID|END)/.test(i));
  await runPairScenes(p.run);
  assert.deepEqual(p.orders.map(names).slice(0, 3), [['Inicial_50', 'Inicial_21'], ['Perfil_50', 'Final_50', 'Final_21'], ['Perfil_50', 'Final_21']]);
  assert.doesNotMatch(p.orders[2], /Reference images/);
  assert.deepEqual([50, 21].map((n) => [p.states.get(n)!.video, p.states.get(n)!.note]), Array(2).fill(['done', NO_SHEET_NOTE]));
  // a starting one made again: nothing of its order came, so it is asked for as it was before going without the sheet
  const bad: PairLook = { verdict: 'bad', summary: 'otra cara', cause: 'primera' };
  const q = refusing([clipOf(21, QUARTER)], (i, orders) => /^(?:REDO Inicial|Image 21 )/.test(i) && orders.some((o) => o.startsWith('First, permanently delete')), [bad]);
  await runPairScenes(q.run);
  assert.deepEqual(q.orders.map(names).slice(0, 6), [['Inicial_21'], ['Final_21'], ['Inicial_21'], ['Inicial_21'], ['Inicial_21'], ['Final_21']]);
  assert.match(q.orders[2], /^First, permanently delete[\s\S]*Reference images: @Lighthouse/);
  assert.match(q.orders[3], /Reference images: @Lighthouse/);
  assert.doesNotMatch(q.orders.slice(4).join('\n'), /Reference images/);
  assert.equal(q.states.get(21)!.note, NO_SHEET_NOTE);
  // there is no fourth try, and then it fails as always
  const never = paper([clipOf(21, QUARTER)], { never: /^Inicial_21/ });
  never.run.sheetsOf = () => KEEPER;
  await runPairScenes(never.run);
  assert.deepEqual([never.orders.length, never.states.get(21)!.note], [3, 'Flow no hizo la imagen inicial.']);
  // another note does not take its place, and neither is said twice
  assert.equal(noteWithSheet({ noSheet: true }, `Mira el clip. ${NO_SHEET_NOTE}`), `Mira el clip. ${NO_SHEET_NOTE}`);
  assert.deepEqual([noteWithSheet({}, 'Mira el clip.'), noteWithSheet({})], ['Mira el clip.', '']);
});

test('Gemini compares the pictures of a scene with the sheets of whoever is seen in them', async () => {
  const PILOT = [{ tag: '@Harbour_Pilot_1880', who: 'the 35-year-old pilot' }];
  const door = { clipNumber: 5, imagePrompt: IMG, endImagePrompt: 'Image 05_END: the pilot at the open door', videoPrompt: 'Clip 05: a door slowly opens' };
  const p = paper([walking(50), clipOf(21, QUARTER), clipOf(40, FULL), door]);
  p.run.sheetsOf = (c, side) => (c.clipNumber === 5 && side === 'end' ? PILOT : KEEPER);
  p.run.sheetFiles = async (list) =>
    list.map(({ tag, who }) => {
      const file = path.join(p.dirs.clips, `ficha_${tag.slice(1)}.jpg`);
      fs.writeFileSync(file, tag);
      return { who, file };
    });
  const texts: string[] = [];
  const look = p.run.look;
  p.run.look = (what, n, prompt, files) => (what === 'pictures' && texts.push(prompt), look(what, n, prompt, files));
  await runPairScenes(p.run);
  const files = Object.fromEntries(p.asked.filter((a) => a.what === 'pictures').map((a) => [a.n, [a.files.length, ...a.files.filter((f) => f.startsWith('ficha_'))]]));
  const keeper = 'ficha_Lighthouse_Keeper_1880.jpg';
  assert.deepEqual(files, { 50: [4, keeper], 21: [3, keeper], 40: [5, keeper], 5: [4, keeper, 'ficha_Harbour_Pilot_1880.jpg'] });
  assert.match(texts[0], /1 = el primer fotograma; 2 = la mitad del camino; 3 = el último; 4 = la ficha de the 60-year-old keeper\.\n/);
  assert.match(texts[1], /1 = el primer fotograma; 2 = el último; 3 = la ficha de the 60-year-old keeper\.\n/);
  assert.match(texts[2], /1 = el primer fotograma, que es también el último; 2 = el primer cuarto del giro; 3 = la mitad; 4 = los tres cuartos; 5 = la ficha de the 60-year-old keeper\.\n/);
  assert.match(texts[3], /2 = el último; 3 = la ficha de the 60-year-old keeper; 4 = la ficha de the 35-year-old pilot\.\n/);
  // from behind there is no face to compare, and what they wear is what the prompts say
  for (const t of texts) assert.match(t, /\nCada persona que tiene ficha es ESA misma persona en todas las imágenes en las que se le ve la cara: .* Si parece otra, es un ❌\. La ropa y lo que lleva son los de los prompts/);
  // without sheets, or when they did not come, the text is the one of before
  const o = { kind: 'HALF' as const, first: 'a', last: 'b', video: 'c' };
  const plain = picturesReviewPrompt(o);
  assert.equal(picturesReviewPrompt({ ...o, sheets: [] }), plain);
  assert.match(plain, /\nAdjuntos, en este orden: 1 = el primer fotograma; 2 = el último\.\nPrompt de la primera: «a»\n/);
  assert.doesNotMatch(plain, /ficha/);
});

test('of three pictures, only the one that is wrong is made again', async () => {
  const bad = (cause: string): PairLook => ({ verdict: 'bad', summary: 'lleva otra ropa', cause });
  const redone = (o: string) => Array.from(o.matchAll(/REDO (\w+?)_50/g)).map((m) => m[1]);
  for (const [cause, first, ends] of [['segunda', [], ['Perfil']], ['tercera', [], ['Final']], ['segunda y tercera', [], ['Perfil', 'Final']], ['las dos', ['Inicial'], ['Perfil', 'Final']], ['primera', ['Inicial'], ['Perfil', 'Final']], ['', [], ['Perfil', 'Final']]] as const) {
    const p = paper([walking(50)], { looks: [bad(cause)] });
    await runPairScenes(p.run);
    const again = p.orders.filter((o) => /REDO/.test(o)).map(redone);
    assert.deepEqual(again, [...(first.length ? [[...first]] : []), [...ends]], cause || 'no lo dice');
  }
  // «tercera» of two pictures: the ending one is made again, and not looked at once more as it is
  const two = paper([clipOf(21, QUARTER)], { looks: [bad('tercera')] });
  await runPairScenes(two.run);
  assert.deepEqual(kinds(two.orders), ['iniciales', 'finales', 'rehacer finales', 'videos']);
  // the ground of the profile one is copied, and the ending one is good
  const same = [0.9, 0.05, 0.05, 0.05];
  const c = paper([walking(50)], { sameGround: () => same.shift()! });
  await runPairScenes(c.run);
  assert.deepEqual(c.orders.filter((o) => /REDO/.test(o)).map(redone), [['Perfil']]);
  assert.match(c.orders.find((o) => /REDO/.test(o))!, /the path crosses the frame under the feet, what lay along that side runs level beyond the subject/);
  assert.ok(c.log.some((l) => /la imagen de perfil calca el suelo/.test(l)));
  // both copied: both again, each with its own words, and looked at once
  const both = [0.9, 0.9, 0.05, 0.05];
  const d = paper([walking(50)], { sameGround: () => both.shift()! });
  await runPairScenes(d.run);
  assert.deepEqual(d.orders.filter((o) => /REDO/.test(o)).map(redone), [['Perfil', 'Final']]);
  assert.deepEqual(d.asked.map((a) => a.what), ['pictures', 'clip']);
});

test('what is long in the place goes only to the other side, and never straight across again: told to Flow and asked to Gemini', async () => {
  // (the sea straight across behind a fisherman in profile, and again from behind: three takes of three dissolved)
  for (const [left, open, shut] of [[true, 'RIGHT', 'LEFT'], [false, 'LEFT', 'RIGHT']] as const) {
    for (const kind of ['HALF', 'FULL'] as const) {
      const view = endingViewOf(kind, 'Inicial_1', false, left);
      assert.match(view, new RegExp(`and lay along the ${open} side of @Inicial_1 is now ONLY on the ${shut} side of the frame, running away in perspective from the ${shut.toLowerCase()} edge`));
      assert.match(view, new RegExp(`along its ${shut} side is now ONLY on the ${open}\\. Whatever else is said here, neither of them runs straight across behind the subject`));
    }
    assert.doesNotMatch(endingViewOf('QUARTER', 'Inicial_1', true, left), /ONLY on the/);
  }
  const ask = (kind: '' | 'QUARTER' | 'HALF' | 'FULL', more: object = {}) => picturesReviewPrompt({ kind, first: 'a', last: 'b', video: 'c', left: true, ...more });
  const half = ask('HALF', { middle: true });
  assert.match(half, /va a lo largo del borde derecho de la primera, y no del otro, y dónde está en la tercera\. Tiene que estar SOLO a la izquierda[^.]*\. Es un ❌, aunque su prompt lo pida, si cruza el cuadro detrás del sujeto/);
  // (an open field is on every side of somebody seated in it)
  assert.doesNotMatch(half + ask('FULL'), /el campo abierto/);
  assert.match(half, /si la tercera es la misma vista que la segunda con el sujeto vuelto de espaldas[^.]*\. Si solo falla eso, la CAUSA es tercera\./);
  assert.match(ask('HALF', { middle: true, left: false }), /del borde izquierdo de la primera[^.]*\. Tiene que estar SOLO a la derecha/);
  assert.match(ask('FULL'), /dónde está en la segunda\. Tiene que estar SOLO a la izquierda[\s\S]*la CAUSA es segunda\./);
  // a full turn has four: the other profile shows the other side of the place
  const round = ask('FULL', { middle: true, goes: true });
  assert.match(round, /Revisa las cuatro imágenes[\s\S]*da una vuelta completa[^.]* y termina donde empezó/);
  assert.match(round, /en la cuarta se ve otra vez de perfil, pero desde su lado izquierdo, andando hacia la izquierda del cuadro, y lo que había a la izquierda de la primera queda detrás/);
  assert.match(round, /la CAUSA es tercera\. En la cuarta cruza el cuadro detrás del sujeto lo que en la primera estaba a la izquierda: [^.]*la CAUSA es cuarta\./);
  assert.match(round, /CAUSA: primera si hay que rehacer la primera imagen, segunda, tercera o cuarta si basta con rehacer esa/);
  assert.doesNotMatch(half, /cuarta/);
  assert.match(ask('QUARTER'), /dónde está en la segunda\. Tiene que cruzar el cuadro detrás del sujeto, de lado a lado/);
  // its name comes in a line of its own, before the three of always
  for (const q of [half, ask('FULL'), ask('QUARTER')]) assert.match(q, /empiece por «LADO:»[\s\S]*al final de todo:\nRESUMEN:[^\n]*\nVEREDICTO:[^\n]*\nCAUSA:/);
  assert.doesNotMatch(ask(''), /LADO|Cada cosa larga/);
  const answer = (line: string) => picturesAnswer(`1) Es el mismo.\n${line}\nRESUMEN: El mar cruza el fondo.\nVEREDICTO: ❌\nCAUSA: **tercera**`);
  for (const [line, side] of [
    ['LADO: the sea', 'the sea'],
    ['**LADO:** «the calm sea».', 'the calm sea'],
    ['- LADO: a row of houses (a la derecha)', 'a row of houses'],
    ['LADO: the dyke', 'the raised road'],
    // numbered like the points above it, between quotes, or with where it is: only its name goes in the order
    ['7) LADO: the sea', 'the sea'],
    ['7. **LADO:** `the sea`', 'the sea'],
    ["«LADO: 'the sea'»", 'the sea'],
    ['LADO: the sea on the right side', 'the sea'],
    ['LADO: the river along the far right edge of the frame', 'the river'],
    ['LADO: the sea - runs along the right edge in the first picture', 'the sea'],
    ['LADO: the long stone wall with the wooden gate and the climbing roses near the barn', 'the long stone wall with the wooden gate and the climbing roses'],
    ['LADO: nada', ''],
    ['LADO: Ninguna.', ''],
    ['LADO: —', ''],
    ['', ''],
  ])
    assert.deepEqual(answer(line), { cause: 'tercera', side }, line);
  // more than one picture may be wrong
  const cause = (line: string) => picturesAnswer(`RESUMEN: x.\nVEREDICTO: ❌\n${line}`).cause;
  for (const [line, said] of [
    ['CAUSA: segunda y tercera', 'segunda y tercera'],
    ['CAUSA: la segunda, la tercera.', 'segunda, la tercera'],
    ['**CAUSA:** tercera (la última)', 'tercera'],
    ['CAUSA: primera si hay que rehacer la primera imagen, ninguna si sirven.\nCAUSA: Ninguna', 'ninguna'],
    ['CAUSA: las tres', 'las tres'],
    ['CAUSA: «tercera»', 'tercera'],
    ['CAUSA: la imagen tercera', 'tercera'],
    ['CAUSA: segunda imagen y tercera imagen', 'segunda imagen y tercera'],
    ['CAUSA: no lo sé', ''],
  ])
    assert.equal(cause(line), said, line);
  // the picture that is wrong is made again, and its new order names the thing
  const toLeft = { ...clipOf(48, HALF), videoPrompt: video(HALF).replace("camera's right", "camera's left") };
  const wrong = (cause: string): PairLook => ({ verdict: 'bad', summary: 'el mar cruza el fondo', cause, side: 'the sea' });
  for (const [cause, redone, words] of [
    ['tercera', /^REDO Final_48/m, /REDO Final_48[\s\S]*el mar cruza el fondo[\s\S]*The sea must be ONLY on the LEFT side of the frame, running away in perspective from the left edge toward the horizon, and never straight across behind the subject/],
    ['segunda', /^REDO Perfil_48/m, /REDO Perfil_48[\s\S]*The sea must run straight across the whole frame behind the subject, LEVEL/],
  ] as const) {
    const p = paper([toLeft], { looks: [wrong(cause)] });
    await runPairScenes(p.run);
    assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'rehacer finales', 'videos']);
    assert.equal((p.orders[2].match(/^REDO /gm) || []).length, 1);
    assert.match(p.orders[2], redone);
    assert.match(p.orders[2], words);
    assert.doesNotMatch(p.orders[1] + p.orders[3], /The sea must/);
  }
  // in a new starting picture it may be somewhere else
  const all = paper([toLeft], { looks: [wrong('primera')] });
  await runPairScenes(all.run);
  assert.deepEqual(kinds(all.orders), ['iniciales', 'finales', 'rehacer iniciales', 'rehacer finales', 'videos']);
  assert.doesNotMatch(all.orders.join('\n'), /The sea must/);
});

test('the other people of a turn are dressed like its own one, in the pictures where they are and in every video', async () => {
  // (tiny and far away, they came out in blue and red jackets of today)
  const dressed = 'Everybody far away wears the same period clothes as the rest of the scene.';
  const says = (t: string) => t.split(dressed).length - 1;
  for (const t of [
    'on it, far away and small, two fishermen in a flat boat',
    'a small group of porters unloads a sloop',
    'far away, small, the reapers keep to their own task',
    'everyone else stays far away',
    'three washerwomen by the river',
    'a wharf with several mounted soldiers',
    'some villagers, a cart',
    'two pirates by a fire at the far end of the beach',
    'a line of emigrants on the quay',
  ])
    assert.deepEqual(dressOthers([t, 'b', 'c']).map(says), [1, 0, 1], t);
  for (const t of [
    'one anonymous man, a fisherman, who carries two buckets past several towers, flowers and rivers',
    'nobody else on the road, no other people near, without women or children',
    'an omen in the sky, a specimen',
    'portrayed by anonymous mature adult historical reenactment actors in authentic period costume (no real public figures or prominent people)',
  ])
    assert.deepEqual(dressOthers([t, 'b', 'c']), [t, 'b', 'c'], t);
  // not in the picture where nobody sees them yet
  assert.deepEqual(dressOthers(['behind the camera, not seen in this frame: two men pulling a boat', 'beyond him two men pull a boat', 'he sews a sail']).map(says), [0, 1, 1]);
  const withThem = (n: number, how: string) => ({ ...clipOf(n, how), imagePrompt: `${IMG}, two women far away gathering seaweed, no music.`, endImagePrompt: `${END.split('. fix')[0]}, two men by a boat beyond him, no music. fix the name to x` });
  const p = paper([withThem(48, HALF)]);
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos']);
  // the profile too, where the ones at the side are seen
  assert.deepEqual(p.orders.map(says), [1, 2, 2]);
  const alone = paper([clipOf(48, HALF)]);
  await runPairScenes(alone.run);
  assert.deepEqual(alone.orders.map(says), [0, 0, 0]);
  // two pictures without a turn are none of its business
  const still = paper([{ ...withThem(48, HALF), videoPrompt: 'Clip 48 [Frames: START_END]: a slow dolly along the beach where two women gather seaweed. fix the name to x' }]);
  await runPairScenes(still.run);
  assert.deepEqual([still.orders.length, still.orders.map(says)], [3, [0, 0, 0]]);
});

test('a place that looks from behind like its own mirror is right: a house along the path, or the boat somebody sits on', async () => {
  for (const [clip, slid] of [[clipOf(21, QUARTER), 1], [walking(50), 1], [clipOf(30, HALF), -1], [clipOf(31, FULL), -1]] as const) {
    const q = paper([clip], { sameGround: () => ({ same: 0.02, mirrored: 0.99 }), turned: () => slid });
    await runPairScenes(q.run);
    assert.deepEqual(kinds(q.orders).filter((k) => /rehacer/.test(k)), []);
    assert.equal(q.states.get(clip.clipNumber)!.review.verdict, 'ok');
  }
});

test('taken up again: the pictures already looked at are three, and a clip made without the profile one is made again', async () => {
  const [first, last, clip, clipB] = ['Inicial_50_create_an_image_in_16_9', 'Final_50_create_an_image_in_16_9', 'Clip_50_generate_a_video_in_16_9', 'ClipB_50_generate_a_video_in_16_9'];
  const looked = { imageCheck: { verdict: 'ok', file: [first, MIDDLE(50), last].join(' + ') } };
  const p = paper([walking(50)], { inFlow: [first, MIDDLE(50), last], states: { 50: looked } });
  await runPairScenes(p.run);
  assert.deepEqual([kinds(p.orders), p.asked.map((a) => a.what)], [['videos'], ['clip']]);
  // the one in Flow goes from the first picture to the last in one go: it does not match the second part
  const old = paper([walking(50)], { inFlow: [first, last, clip] });
  await runPairScenes(old.run);
  assert.deepEqual(kinds(old.orders), ['finales', 'rehacer videos']);
  assert.match(old.orders[0], /ALL 1 of these ENDING frames[\s\S]*Perfil_50/);
  assert.match(old.orders[1], /REDO Clip_50[\s\S]*REDO ClipB_50/);
  // everything was there: only brought and joined
  const all = paper([walking(50)], { inFlow: [first, MIDDLE(50), last, clip, clipB], states: { 50: looked } });
  await runPairScenes(all.run);
  assert.deepEqual([all.orders, all.joins.length, all.states.get(50)!.video], [[], 1, 'done']);
  // only one of its two videos, from when they were of 8 seconds: with one of 6 the walk would change its pace where they meet
  const half = paper([walking(50)], { inFlow: [first, MIDDLE(50), last, clip], states: { 50: looked } });
  await runPairScenes(half.run);
  assert.deepEqual([kinds(half.orders), half.joins.length], [['rehacer videos'], 1]);
  assert.match(half.orders[0], /REDO Clip_50[^\n]*\[Duration: 6s\][^\n]*have to be of the same length[\s\S]*REDO ClipB_50[^\n]*\[Duration: 6s\]/);
  // (nor when Flow does not take that order: in the next run both are still to be made)
  const refused = paper([walking(50)], { inFlow: [first, MIDDLE(50), last, clip], states: { 50: looked }, notSentAt: 1 });
  await runPairScenes(refused.run);
  assert.equal(refused.states.get(50)!.video, 'error');
  await runPairScenes(refused.run);
  assert.deepEqual([kinds(refused.orders), refused.joins.length, refused.states.get(50)!.video], [['rehacer videos', 'rehacer videos'], 1, 'done']);
  // … and when only one of the two is bad, the other one is not kept either
  const slides = [0.9, 0.1, 0.9, 0.9];
  const bad = paper([walking(50)], { inFlow: [first, MIDDLE(50), last, clip, clipB], states: { 50: looked }, turned: () => slides.shift()! });
  await runPairScenes(bad.run);
  assert.deepEqual([kinds(bad.orders), bad.joins.length, slides.length, bad.states.get(50)!.review.verdict, bad.left()], [['rehacer videos'], 1, 0, 'ok', []]);
  assert.deepEqual(bad.orders[0].match(/^REDO \w+?_/gm), ['REDO Clip_', 'REDO ClipB_']);
  // (one asked for in two videos has them of the same length: only the one that did not come is asked for)
  const own = paper([walking(50)], { inFlow: [first, MIDDLE(50), last, clip], states: { 50: { ...looked, inQuarters: true } } });
  await runPairScenes(own.run);
  assert.deepEqual([kinds(own.orders), own.orders[0].match(/^Clip \S+/gm)], [['videos'], ['Clip 50B']]);
});

test('straight in to a detail: the ending picture has to be a piece of the starting one, or it is made again', async () => {
  const pistol = { ...clipOf(22, QUARTER), endImagePrompt: 'Image 22_END: Create an image in 16-9 of the SAME pistol, an exact magnified crop of the first frame centred on the flint', videoPrompt: 'Clip 22: one slow push-in, the camera travels straight toward the flint of the pistol' };
  const fits = [0.51, 0.87];
  const p = paper([pistol], { closer: () => fits.shift()!, sameGround: () => assert.fail('no es un giro') });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'rehacer finales', 'videos']);
  assert.match(p.orders[2], /EXACT MAGNIFIED CROP of @Inicial_22/);
  assert.ok(p.log.some((l) => /encaja 0,87 de 1 dentro de la inicial, 2,20 veces más cerca/.test(l)));
  // it never comes out: three more times, and it goes on with a word
  const always = paper([pistol], { closer: () => 0.4 });
  await runPairScenes(always.run);
  assert.equal(always.orders.filter((o) => /REDO Final_22/.test(o)).length, 3);
  assert.ok(always.log.some((l) => /Mira si el objeto se mueve solo/.test(l)));
  assert.equal(always.states.get(22)!.video, 'done');
  // nothing of it for a turn, for another pair, or when it could not be measured
  for (const clip of [clipOf(21, QUARTER), { ...pistol, videoPrompt: 'Clip 22: a door slowly opens' }]) {
    const other = paper([clip], { closer: () => assert.fail('no se mide'), turned: () => 1 });
    await runPairScenes(other.run);
    assert.equal(other.orders.length, 3);
  }
  const unknown = paper([pistol], { closer: () => null });
  await runPairScenes(unknown.run);
  assert.equal(unknown.orders.length, 3);
});

test('the list of the production does not call a super close-up a camera turn', async () => {
  const bell = {
    clipNumber: 45,
    imagePrompt: `Image 45: one single bronze ship's bell resting on a stone floor, seen whole from the front, with zero people present`,
    endImagePrompt: `Image 45_END: an exact magnified crop of the first frame centred on the rim of the SAME bell, only extremely close, with zero people present`,
    videoPrompt: `Clip 45: one slow and steady push-in, the camera travels straight toward the rim of the bell until that detail fills the whole frame, nothing moves except the camera, with zero people present`,
  };
  const names = async (clips: any[]) => {
    const p = paper(clips);
    await runPairScenes(p.run);
    return [...new Set(p.log.flatMap((l) => l.match(/^\S+ (.*?) \(clips /)?.[1] || []))];
  };
  assert.deepEqual(await names([bell]), ['Super acercamientos']);
  assert.deepEqual(await names([clipOf(21, QUARTER)]), ['Giros de cámara']);
  assert.deepEqual(await names([bell, clipOf(21, QUARTER)]), ['Escenas con imagen inicial y final']);
  const p = paper([bell]);
  await runPairScenes(p.run);
  assert.ok(p.log.some((l) => l.includes('Clip 45 (super acercamiento)')), p.log.join('\n'));
  assert.doesNotMatch(p.log.join('\n'), /giro/i);
});

test('the camera goes round somebody who should walk and stands like a statue: made again twice at most, and the liveliest one stays', async () => {
  const run = async (busy: Array<Partial<TurnMeasure>>, does = 'keeps walking straight on') => {
    const takes = [...busy];
    const p = paper([clipOf(21, QUARTER, { videoPrompt: video(QUARTER, does) })], { turned: () => takes.shift()!, reviews: false });
    await runPairScenes(p.run);
    return { ...p, asked: p.orders.filter((o) => /REDO/.test(o)) };
  };
  const twice = await run([{ busy: 0.03 }, { busy: 0.9 }]);
  assert.equal(twice.asked.length, 1);
  assert.match(twice.asked[0], /stood almost still, like a statue[\s\S]*the whole gesture, with the arms and the body, from one end to the other and back/);
  assert.ok(twice.log.some((l) => /suben y bajan 0,03 troncos por segundo \(quien camina: 0,20 o más\)/.test(l)));
  assert.equal(twice.states.get(21)!.note || '', '');
  // it never moves: two more, the best of the three stays, and the user is told
  const never = await run([{ busy: 0.02 }, { busy: 0.15 }, { busy: 0.1 }]);
  assert.equal(never.asked.length, 2);
  assert.match(never.states.get(21)!.review?.summary || never.states.get(21)!.note, /casi quieta, como una estatua/);
  assert.equal(never.states.get(21)!.video, 'done');
  // a still one is better than one in which the person turns round, and no more are asked for after it
  const worse = await run([{ busy: 0.05 }, { busy: 0.9, lead: 80 }, { busy: 0.9, lead: 80 }, {}]);
  assert.equal(worse.asked.length, 2);
  assert.match(worse.states.get(21)!.review?.summary || worse.states.get(21)!.note, /casi quieta/);
  // nobody to look at (a statue, a column), or feet that are not seen: nothing is asked
  assert.equal((await run([{}])).asked.length, 0);
  assert.equal((await run([{ busy: 0.05, feet: false }])).asked.length, 0);
  // the hands of who sharpens a knife go from side to side and hardly up and down (0.06): that is for Gemini to say
  const knife = await run([{ busy: 0.06 }], 'keeps sharpening a long knife on the stone held in his other hand');
  assert.equal(knife.asked.length, 0);
  assert.equal(knife.states.get(21)!.note || '', '');
  assert.ok(knife.log.some((l) => /el trabajo de las manos lo juzga Gemini/.test(l)));
});

test('the seat goes on turning with the ground already still: made again as with any other fault, and the steadiest one stays with its note', async () => {
  const run = async (takes: Array<Partial<TurnMeasure>>, clip = clipOf(21, QUARTER)) => {
    const p = paper([clip], { turned: () => takes.shift()! });
    await runPairScenes(p.run);
    return { ...p, again: p.orders.filter((o) => /REDO/.test(o)), st: p.states.get(clip.clipNumber)!, said: p.log.join('\n') };
  };
  const twice = await run([{ seat: 27, seatAt: 5.8 }, { seat: 2, seatAt: 5 }]);
  assert.equal(twice.again.length, 1);
  assert.match(twice.again[0], /turned by itself over the ground at a moment when the ground beside it was still[\s\S]*come to rest at the same instant/);
  // (what is named may come out in the scene: nothing is, that is not in it)
  assert.doesNotMatch(twice.again[0], /\b(?:boat|log|bench|seat)\b/);
  assert.match(twice.said, /📐 Clip 21: [^\n]* Lo que hay bajo la persona gira por su cuenta 27° como mucho \(es un fallo desde 10°\)\./);
  assert.match(twice.said, /🔁 Clip 21[^\n]*: hacia el final el asiento, o lo que hay bajo la persona, sigue girando con el suelo ya quieto \(27° por su cuenta, hacia el segundo 6\)\. Flow hace otro/);
  assert.deepEqual([twice.st.review.verdict, twice.st.note], ['ok', '']);
  // it insists: four more, the least bad of the five stays, Gemini looks at it and the user is told
  const always = await run([{ seat: -30, seatAt: 1 }, { seat: 14, seatAt: 6 }, { seat: 12, seatAt: 7 }, { seat: 20 }, { seat: 16 }]);
  assert.equal(always.again.length, 4);
  assert.match(always.said, /al principio el asiento, o lo que hay bajo la persona, ya gira con el suelo todavía quieto \(30° por su cuenta, hacia el segundo 1\)/);
  assert.match(always.st.note!, /^Medido en la Mac: hacia el final el asiento[^.]*\(12° por su cuenta, hacia el segundo 7\)\. Mira el clip\.$/);
  assert.deepEqual([always.st.video, always.st.review.verdict, always.asked.map((a) => a.what)], ['done', 'ok', ['pictures', 'clip']]);
  // it is better than two pictures at once, and than a person who turns round
  const worse = await run([{ seat: 40 }, { keeps: 0.5 }, { lead: 80 }, { mixed: 0.3 }, { lead: 90 }]);
  assert.match(worse.st.note!, /el asiento[^.]*\(40° por su cuenta/);
  // in a turn made of parts, it is said in which one: the two quarters of a half turn, the four of a full one
  const half = await run([{ widths: -1 }, { widths: -1, seat: 20, seatAt: 3 }, { widths: -1 }], clipOf(40, HALF));
  assert.match(half.said, /hacia el final de la mitad 2 de 2 el asiento/);
  assert.deepEqual([half.again.length, half.st.note], [1, '']);
  const full = await run([{ widths: -1 }, { widths: -1, seat: 20, seatAt: 3 }, ...Array(3).fill({ widths: -1 })], clipOf(40, FULL));
  assert.match(full.said, /hacia el final del cuarto 2 de 4 el asiento/);
  assert.deepEqual([full.again.length, full.st.note], [1, '']);
  // a little is not a fault, nor is it one when it could not be measured
  for (const seat of [9, -9, undefined]) assert.equal((await run([{ seat }])).again.length, 0);
  assert.doesNotMatch((await run([{}])).said, /por su cuenta/);
  // who walks has no seat, and two pictures that are not a turn have nothing that should turn
  for (const videoPrompt of [video(QUARTER, 'keeps walking straight on'), 'Clip 21: a door slowly opens']) {
    const other = await run([{ seat: 40 }], clipOf(21, QUARTER, { videoPrompt }));
    assert.deepEqual([other.again.length, /por su cuenta/.test(other.said)], [0, false]);
  }
  // Gemini is asked for it too
  const asked = (kind: 'HALF' | '') => clipReviewPrompt({ kind, video: 'v', seconds: 8, frameTimes: [] });
  assert.match(asked('HALF'), /si su asiento, o lo que tiene debajo[^;]*, gira o se desliza sobre el suelo[^;]*con el suelo de al lado ya quieto;/);
  assert.doesNotMatch(asked(''), /asiento/);
});

test('two pictures without a turn: only a cross-fade is looked for, and made again twice at most', async () => {
  const door = (n: number) => ({ ...clipOf(n, QUARTER), videoPrompt: `Clip ${n}: the camera travels straight toward the iron bolt` });
  const asked: number[] = [];
  const run = async (all: Array<Partial<TurnMeasure> | null>) => {
    const p = paper([door(22)], { turned: () => all.shift()! as any });
    const turned = p.run.turned!;
    p.run.turned = (f, degrees) => (asked.push(degrees), turned(f, degrees));
    await runPairScenes(p.run);
    return p;
  };
  // nothing slides, and somebody who turns round is no fault here
  const good = await run([{ widths: -0.1, lead: 120 }]);
  assert.deepEqual([kinds(good.orders), asked], [['iniciales', 'finales', 'videos'], [0]]);
  assert.ok(!good.log.some((l) => /el fondo corre|se adelanta/.test(l)));
  const twice = await run([{ keeps: 0.5 }, { keeps: 0.96 }]);
  assert.deepEqual(kinds(twice.orders), ['iniciales', 'finales', 'videos', 'rehacer videos']);
  assert.match(twice.orders[3], /no double exposure/);
  assert.doesNotMatch(twice.orders[3], /The subject must not turn/);
  const always = await run([{ keeps: 0.5 }, { keeps: 0.6 }, { keeps: 0.4 }]);
  assert.equal(always.orders.length, 5);
  assert.match(always.states.get(22)!.note!, /un fundido\) en vez de un solo movimiento de cámara\. Mira el clip/);
  // not known: it goes on without a word, because it is no turn
  const unknown = await run([null]);
  assert.ok(!unknown.log.some((l) => /no se pudo medir/.test(l)));
});

test('a half turn left in one take may go the other way, and a quarter, a part of a half one or a full one never does', async () => {
  const p = paper([clipOf(31, HALF)], { inFlow: oneTake(31), turned: () => 1.1 });
  await runPairScenes(p.run);
  assert.deepEqual(p.orders, []);
  assert.deepEqual([p.states.get(31)!.review.verdict, p.states.get(31)!.note], ['ok', '']);
  assert.match(p.log.join('\n'), /📐 Clip 31[\s\S]*Gira hacia el otro lado/);
  // a quarter ends at one side, and the halves of a full turn have to go on one after the other (with the first one
  // given up, the second is not made again and again)
  for (const [n, words, slid] of [[32, QUARTER, -1.1], [33, FULL, 1.1], [34, HALF, 1.1]] as const) {
    const q = paper([clipOf(n, words)], { turned: () => slid });
    await runPairScenes(q.run);
    assert.equal(kinds(q.orders).filter((k) => k === 'rehacer videos').length, 4);
    assert.equal(q.states.get(n)!.review.verdict, 'bad');
    assert.match(q.states.get(n)!.note, /La cámara no da la vuelta[\s\S]*Son 5 intentos/);
  }
});

test('a turn with two pictures seen at once is made again, and in the end kept with a note for Gemini and the user', async () => {
  // a quick one (it loses edges) and a slow one (a picture that is the sum of two), then a clean one
  const seen = [{ keeps: 0.52, keepsAt: 5.3 }, { mixed: 0.4, mixedAt: 2.2 }, {}];
  const p = paper([clipOf(41, QUARTER)], { turned: () => seen.shift() ?? {} });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer videos', 'rehacer videos']);
  assert.match(p.orders[3], /dissolved into the last one half way[\s\S]*no double exposure/);
  assert.match(p.log.join('\n'), /hacia el segundo 5 se ven dos imágenes a la vez[\s\S]*repetición 1 de 4[\s\S]*hacia el segundo 2 se ven/);
  assert.deepEqual([p.states.get(41)!.review.verdict, p.states.get(41)!.note], ['ok', '']);
  // it insists: four more tries, and then it is a turn all the same — Gemini looks at it and the note stays
  const q = paper([clipOf(42, QUARTER)], { turned: () => ({ keeps: 0.6, keepsAt: 5.3 }) });
  await runPairScenes(q.run);
  assert.equal(kinds(q.orders).filter((k) => k === 'rehacer videos').length, 4);
  assert.deepEqual([q.states.get(42)!.video, q.states.get(42)!.review.verdict], ['done', 'ok']);
  assert.match(q.states.get(42)!.note, /se ven dos imágenes a la vez[\s\S]*Mira el clip/);
  // each half of a full turn has its own tries
  const halves = [{ keeps: 0.6 }, { keeps: 0.6 }, { keeps: 0.6 }, {}, { mixed: 0.3 }, { mixed: 0.3 }, {}];
  const f = paper([clipOf(43, FULL)], { turned: () => ({ widths: -1, ...halves.shift() }) });
  await runPairScenes(f.run);
  assert.equal(kinds(f.orders).filter((k) => k === 'rehacer videos').length, 5);
  assert.deepEqual([f.joins.length, f.states.get(43)!.note], [1, '']);
});

test('a turn nobody could measure is said, and «Parar» while measuring leaves it to be brought again', async () => {
  const p = paper([clipOf(34, QUARTER)], { turned: () => null });
  await runPairScenes(p.run);
  const st = p.states.get(34)!;
  assert.deepEqual([st.video, st.review.verdict], ['done', 'ok']);
  assert.match(st.note, /No se pudo medir/);
  assert.match(p.log.join('\n'), /⚠️ Clip 34: no se pudo medir/);
  const q = paper([clipOf(35, QUARTER)], { turned: () => null, stopWhileMeasuring: true });
  await runPairScenes(q.run);
  assert.deepEqual([q.states.get(35)!.video, q.states.get(35)!.videoFile], ['pending', undefined]);
  assert.deepEqual(fs.readdirSync(q.dirs.clips), []);
  assert.deepEqual(q.left(), []);
});

test('a clip that was already in Flow counts as made, so a run stopped before its review has it reviewed later', async () => {
  const p = paper([clipOf(36, HALF)], { inFlow: ['Inicial_36_create_an_image_in_16_9', 'Final_36_create_an_image_in_16_9', 'Clip_36_generate_a_video_in_16_9'], looks: ['stop'] });
  await runPairScenes(p.run);
  assert.equal(p.orders.length, 0);
  const st = p.states.get(36)!;
  assert.deepEqual([st.video, st.videoAttempts, st.review], ['done', 1, undefined]);
});

test('an order to make something again that never got to Flow does not take the old one for the new one', async () => {
  // the first look says ❌: the order to make it again finds no button, and the old video is still there
  const p = paper([clipOf(37, QUARTER)], { looks: [{ verdict: 'ok', summary: 'bien', cause: '' }, { verdict: 'bad', summary: 'se deforma', cause: 'video' }], notSentAt: 4 });
  await runPairScenes(p.run);
  const st = p.states.get(37)!;
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer videos']);
  assert.equal(st.video, 'error');
  assert.match(st.note, /Flow no hizo el video[\s\S]*Start generation/);
  // still marked as rejected: the next run makes it again instead of bringing it
  assert.deepEqual([st.review.verdict, Boolean(st.replaceVideo)], ['bad', true]);
  assert.equal(p.asked.filter((a) => a.what === 'clip').length, 1);
  // the same when Flow asks for credits before deleting the old one
  const q = paper([clipOf(38, QUARTER)], { looks: [{ verdict: 'ok', summary: 'bien', cause: '' }, { verdict: 'bad', summary: 'se deforma', cause: 'video' }], creditsAt: 4 });
  await runPairScenes(q.run);
  assert.equal(q.states.get(38)!.video, 'error');
  assert.match(q.states.get(38)!.note, /Pedía créditos/);
  assert.equal(q.asked.filter((a) => a.what === 'clip').length, 1);
  assert.deepEqual([q.states.get(38)!.review.summary, Boolean(q.states.get(38)!.replaceVideo)], ['se deforma', true]);
  await runPairScenes(q.run);
  assert.deepEqual(kinds(q.orders).slice(3), ['rehacer videos', 'rehacer videos']);
  assert.match(q.orders[4], /se deforma/);
  assert.equal(q.states.get(38)!.review.verdict, 'ok');
});

test('credits asked for while the new version was being waited for: the old one does not pass for it either', async () => {
  const inFlow = ['Inicial_38_create_an_image_in_16_9', 'Final_38_create_an_image_in_16_9', 'Clip_38_generate_a_video_in_16_9'];
  const seen = { verdict: 'ok', file: `${inFlow[0]} + ${inFlow[1]}` };
  const p = paper([clipOf(38, QUARTER)], { inFlow, states: { 38: { redoAsked: true, imageCheck: seen } } });
  const wait = p.run.driver.waitForMediaItemsReady;
  let late = true;
  p.run.driver.waitForMediaItemsReady = async (...a) => {
    if (late) p.run.driver.creditsRefused = true;
    late = false;
    return wait(...a);
  };
  await runPairScenes(p.run);
  assert.deepEqual([p.states.get(38)!.video, p.states.get(38)!.redoAsked], ['error', true]);
  assert.deepEqual(fs.readdirSync(p.dirs.clips), []);
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['rehacer videos', 'rehacer videos']);
  assert.deepEqual([p.states.get(38)!.video, p.states.get(38)!.redoAsked], ['done', undefined]);
});

test('stopped between the new pictures and the new video: the next run does not bring the video of the old ones', async () => {
  const inFlow = ['Inicial_38_create_an_image_in_16_9', 'Final_38_create_an_image_in_16_9', 'Clip_38_generate_a_video_in_16_9'];
  // «Rehacer imagen y video», stopped with the starting picture made and the ending one not
  const o: Parameters<typeof paper>[1] = { inFlow, states: { 38: { redoAsked: true, redoPictures: true } }, stopAt: 1 };
  const p = paper([clipOf(38, QUARTER)], o);
  await runPairScenes(p.run);
  assert.deepEqual([kinds(p.orders), p.states.get(38)!.redoPictures], [['rehacer iniciales'], true]);
  const q = paper([clipOf(38, QUARTER)], { inFlow, states: { 38: { ...p.states.get(38)! } } });
  await runPairScenes(q.run);
  assert.deepEqual(kinds(q.orders), ['rehacer iniciales', 'rehacer finales', 'rehacer videos']);
  assert.equal(q.states.get(38)!.redoPictures, undefined);
  // the same when it was Gemini that turned the starting picture down: the two in Flow would be of different people
  const r = paper([clipOf(38, QUARTER)], { looks: [{ verdict: 'bad', summary: 'dos faroles', cause: 'primera' }], stopAt: 3 });
  await runPairScenes(r.run);
  assert.deepEqual([kinds(r.orders), r.states.get(38)!.redoPictures], [['iniciales', 'finales', 'rehacer iniciales'], true]);
  // only one half was in Flow, its ending picture is made again, and it stops there
  const half = paper([clipOf(40, FULL)], { inFlow: ['Inicial_40_create_an_image_in_16_9', 'Clip_40_generate_a_video_in_16_9'], looks: ['stop'] });
  await runPairScenes(half.run);
  assert.deepEqual([kinds(half.orders), half.states.get(40)!.redoAsked], [['finales', 'finales'], true]);
});

test('new pictures that no longer copy the ground leave no trace of the earlier ones', async () => {
  // four copies in a row (the last one stays), Gemini turns the pair down, and the new pair is a good one
  const same = [0.9, 0.9, 0.9, 0.9, 0.05];
  const widths = [0.1, 0.95];
  const p = paper([clipOf(39, QUARTER)], {
    sameGround: () => same.shift() ?? 0.05,
    turned: () => widths.shift() ?? 0.95,
    looks: [{ verdict: 'bad', summary: 'la segunda no es el mismo sitio', cause: 'segunda' }],
  });
  await runPairScenes(p.run);
  const st = p.states.get(39)!;
  // the false turn is made again, which with a copied ground would be given up
  assert.equal(kinds(p.orders).filter((k) => k === 'rehacer videos').length, 1);
  assert.equal(st.review.verdict, 'ok');
  assert.doesNotMatch(st.note, /calca/);
});

test('an ending picture that copies the ground is made again before any video, and Gemini only sees a good one', async () => {
  const same = [0.99, 0.95, 0.3];
  const p = paper([clipOf(30, QUARTER)], { sameGround: () => same.shift()!, turned: () => 1 });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'rehacer finales', 'rehacer finales', 'videos']);
  assert.match(p.orders[2], /copied the ground and the walls of @Inicial_30_[\s\S]*only turned the subject round[\s\S]*the light comes from beyond the subject/);
  assert.deepEqual(p.asked.map((a) => a.what), ['pictures', 'clip']);
  assert.equal(p.states.get(30)!.review.verdict, 'ok');
  assert.deepEqual(p.left(), []);
  // it insists: a few tries, then its video is made once, and the note says what to change
  const n = paper([clipOf(30, FULL)], { sameGround: () => 0.99, turned: () => 0.05, reviews: false });
  await runPairScenes(n.run);
  // (each time, the two that are made from the starting picture and then the one of the way back, made from the last one)
  assert.deepEqual(kinds(n.orders), ['iniciales', 'finales', 'finales', ...Array(6).fill('rehacer finales'), 'videos']);
  assert.match(n.orders[3], /REDO [\s\S]*the long shadow on the OTHER side/);
  assert.match(n.states.get(30)!.note!, /calca el suelo y los muros de la inicial/);
  assert.equal(n.states.get(30)!.review.verdict, 'bad');
  // … also in another run, that does not measure them again (what was saved before only said that there was something)
  for (const copiedGround of [n.states.get(30)!.copiedGround, true]) {
    const looked = { redoAsked: true, inQuarters: true, copiedGround, imageCheck: { ...n.states.get(30)!.imageCheck, verdict: 'ok', file: ['Inicial', 'Perfil', 'Final', 'PerfilB'].map((w) => [...n.flow].find((f) => f.startsWith(`${w}_30`))).join(' + ') } };
    const next = paper([clipOf(30, FULL)], { inFlow: [...n.flow], states: { 30: looked }, turned: () => 0.05 });
    await runPairScenes(next.run);
    assert.match(next.states.get(30)!.note!, /calca el suelo/);
  }
  // a pair that is not a turn may keep its ground: it is not even measured
  const d = paper([{ ...clipOf(22, QUARTER), videoPrompt: 'Clip 22: a door slowly opens' }], { sameGround: () => assert.fail('no se mide') });
  await runPairScenes(d.run);
  assert.deepEqual(kinds(d.orders), ['iniciales', 'finales', 'videos']);
});

test('a part left in Flow from other pictures is not joined with new ones', async () => {
  const p = paper([clipOf(40, FULL)], { inFlow: ['Inicial_40_create_an_image_in_16_9', 'Clip_40_generate_a_video_in_16_9'] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['finales', 'finales', 'rehacer videos']);
  assert.equal((p.orders[2].match(/REDO Clip[B-D]?_40_/g) || []).length, 4);
  // stopped while Flow makes that ending picture: it is remembered, and the next run does the same
  const q = paper([clipOf(40, FULL)], { inFlow: ['Inicial_40_create_an_image_in_16_9', 'Clip_40_generate_a_video_in_16_9'], stopAt: 1 });
  await runPairScenes(q.run);
  assert.deepEqual([kinds(q.orders), q.states.get(40)!.redoAsked], [['finales'], true]);
  const r = paper([clipOf(40, FULL)], { inFlow: [...q.flow], states: { 40: q.states.get(40)! } });
  await runPairScenes(r.run);
  assert.deepEqual(kinds(r.orders), ['finales', 'rehacer videos']);
  assert.equal((r.orders[1].match(/REDO Clip[B-D]?_40_/g) || []).length, 4);
  // the full turns of the night of 12/24/2026 were two halves of 8 seconds: a quarter must not be joined with one of them
  const names = (l: string[]) => l.map((x) => `${x}_${x.startsWith('Clip') ? 'generate_a_video' : 'create_an_image'}_in_16_9`);
  const inFlow = names(['Inicial_40', 'Final_40', 'Clip_40', 'ClipB_40']);
  const old = paper([clipOf(40, FULL)], { inFlow, states: { 40: { imageCheck: { verdict: 'ok', file: `${inFlow[0]} + ${inFlow[1]}` } } } });
  await runPairScenes(old.run);
  assert.deepEqual(kinds(old.orders), ['finales', 'finales', 'rehacer videos']);
  assert.match(old.orders[2], /was half of the full turn in one take: now it is made in four parts/);
  assert.equal(old.joins[0].parts.length, 4);
});

test('a pair that is not a turn is not told that it is the same instant seen from elsewhere', async () => {
  const door = { clipNumber: 22, imagePrompt: IMG, endImagePrompt: 'Image 22_END: the same door, open now, at dawn. fix the name to Final_22_create_an_image_in_16_9', videoPrompt: 'Clip 22: Generate a video across 8 seconds showing a door that slowly opens' };
  const alone = paper([door], {});
  await runPairScenes(alone.run);
  assert.doesNotMatch(alone.orders[1], /same instant|point of view|Camera turn/i);
  assert.match(alone.orders[1], /change only what its own text says/);
  const mixed = paper([door, clipOf(21, QUARTER)], {});
  await runPairScenes(mixed.run);
  assert.match(mixed.orders[1], /Image 21_END \[Camera turn\] \[Same scene as/);
  assert.match(mixed.orders[1], /Image 22_END \[Same scene as/);
  const look = picturesReviewPrompt({ kind: '', first: 'a', last: 'b', video: 'c' });
  assert.doesNotMatch(look, /la misma hora|cuando la cámara gira|altura de cámara/);
  assert.match(look, /salvo lo que el prompt de la segunda diga que ha cambiado/);
});

test('a fault that is in the pictures: they are made again once, and then the clip', async () => {
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const p = paper([clipOf(21, QUARTER)], { looks: [ok, { verdict: 'bad', summary: 'dos faroles', cause: 'imagen' }] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer iniciales', 'rehacer finales', 'rehacer videos']);
  assert.equal(p.states.get(21)!.review.verdict, 'ok');
  // the new ones are measured and looked at like the first ones, before their video
  const same = [0.05, 0.9, 0.05];
  const q = paper([clipOf(21, QUARTER)], { looks: [ok, { verdict: 'bad', summary: 'dos faroles', cause: 'imagen' }], sameGround: () => same.shift()! });
  await runPairScenes(q.run);
  assert.deepEqual(kinds(q.orders), ['iniciales', 'finales', 'videos', 'rehacer iniciales', 'rehacer finales', 'rehacer finales', 'rehacer videos']);
  assert.deepEqual(q.asked.map((a) => a.what), ['pictures', 'clip', 'pictures', 'clip']);
  assert.deepEqual([p.states.get(21)!.redoPictures, q.states.get(21)!.redoPictures], [undefined, undefined]);
  assert.equal(q.states.get(21)!.imageCheck.verdict, 'ok');
  assert.deepEqual(q.left(), []);
});

/** Each download gives another file, told apart by its number. */
const numbered = (p: ReturnType<typeof paper>) => {
  const download = p.run.driver.downloadVideo1080p;
  let n = 0;
  p.run.driver.downloadVideo1080p = async (...a) => {
    const d = await download(...a);
    if (d.filePath) fs.writeFileSync(d.filePath, `toma ${++n}`);
    return d;
  };
  return p;
};
const savedText = (p: ReturnType<typeof paper>, n: number) => fs.readFileSync(path.join(p.dirs.clips, `${n}_Clip.mp4`), 'utf8');

test('of several takes that go round but dissolve, the best one is kept, not the last one', async () => {
  // the second one is the least dissolved, and the three that follow do not even go round
  const takes: Array<Partial<TurnMeasure>> = [{ keeps: 0.5 }, { keeps: 0.66 }, { keeps: 0.6 }, { widths: 0.1 }, { widths: 0.2, mixed: 0.5 }];
  const p = numbered(paper([clipOf(41, QUARTER)], { turned: () => takes.shift()! as any }));
  await runPairScenes(p.run);
  const st = p.states.get(41)!;
  assert.equal(savedText(p, 41), 'toma 2');
  assert.deepEqual([st.video, st.review.verdict], ['done', 'ok']);
  assert.match(st.note!, /se ven dos imágenes a la vez[\s\S]*Mira el clip/);
  assert.equal(kinds(p.orders).filter((k) => k === 'rehacer videos').length, 4);
  assert.deepEqual(p.left(), []);
  // Flow makes no other, does not give it, or asks for credits: what there was is used
  for (const how of ['no la hace', 'no la entrega', 'pide créditos', 'se corta al pedirla', 'se corta al bajarla', 'no se puede medir']) {
    const q = numbered(paper([clipOf(41, QUARTER)], { turned: () => ({ keeps: 0.6 }), ...(how === 'pide créditos' ? { creditsAt: 4 } : {}) }));
    const { sendPromptAndWait: send, downloadVideo1080p: download } = q.run.driver;
    if (how === 'no la hace') q.run.driver.sendPromptAndWait = async (...a) => (/REDO Clip_41/.test(a[0]) ? (q.orders.push(a[0]), q.flow.delete('Clip_41_generate_a_video_in_16_9'), { ok: true }) : send(...a));
    if (how === 'no la entrega') q.run.driver.downloadVideo1080p = async (...a) => (kinds(q.orders).includes('rehacer videos') ? { ok: false, error: 'corte' } : download(...a));
    if (how === 'se corta al pedirla') q.run.driver.sendPromptAndWait = async (...a) => (/REDO Clip_41/.test(a[0]) ? Promise.reject(new Error('CDP timeout')) : send(...a));
    if (how === 'se corta al bajarla') q.run.driver.downloadVideo1080p = async (...a) => (kinds(q.orders).includes('rehacer videos') ? Promise.reject(new Error('CDP timeout')) : download(...a));
    if (how === 'no se puede medir') {
      const measured = q.run.turned!;
      q.run.turned = async (f, d) => (kinds(q.orders).includes('rehacer videos') ? null : measured(f, d));
    }
    await runPairScenes(q.run);
    assert.equal(savedText(q, 41), 'toma 1', how);
    assert.deepEqual([q.states.get(41)!.video, q.states.get(41)!.review.verdict], ['done', 'ok'], how);
    assert.match(q.states.get(41)!.note!, /se ven dos imágenes a la vez/, how);
    assert.deepEqual(q.left(), [], how);
  }
  // «Parar» with one kept apart leaves nothing behind
  let measured = 0;
  const halt = numbered(paper([clipOf(41, QUARTER)], { turned: () => ({ keeps: 0.6 }) }));
  const turned = halt.run.turned!;
  halt.run.turned = async (f, d) => (++measured === 2 ? (halt.run.block('CAPTCHA'), null) : turned(f, d));
  await runPairScenes(halt.run);
  assert.deepEqual([halt.states.get(41)!.video, fs.readdirSync(halt.dirs.clips), halt.left()], ['pending', [], []]);
});

test('«Rehacer» on a good clip: when no new one goes round, the clip that was there stays, for the user to decide', async () => {
  const inFlow = ['Inicial_31_create_an_image_in_16_9', 'Final_31_create_an_image_in_16_9', 'Clip_31_generate_a_video_in_16_9'];
  const begun = { replaceVideo: { file: '31_Clip.mp4', mtimeMs: 1 }, redoAsked: true, imageCheck: { verdict: 'ok', file: `${inFlow[0]} + ${inFlow[1]}` } };
  const old = { verdict: 'ok', summary: 'un detalle' };
  const p = paper([clipOf(31, QUARTER)], { inFlow, states: { 31: { ...begun, stays: { review: old } } }, turned: () => 0.1 });
  await runPairScenes(p.run);
  const st = p.states.get(31)!;
  assert.equal(p.orders.length, 5);
  assert.deepEqual(fs.readdirSync(p.dirs.clips), []);
  assert.deepEqual([st.video, st.videoFile, st.videoAttempts, st.replaceVideo, st.stays, st.redoAsked], ['done', '31_Clip.mp4', 0, undefined, undefined, undefined]);
  assert.match(st.note!, /se queda el clip que había/);
  // it may be from before the scene was a turn: it is not given as good, and what its review said is not lost
  assert.deepEqual([st.review.verdict, st.review.videoFile], ['warn', '31_Clip.mp4']);
  assert.match(st.review.summary, /se queda el clip que había\. Su última revisión decía: un detalle$/);
  assert.deepEqual([p.asked, p.left()], [[], []]);
  // one that was rejected does not stay: the new one takes its place, marked
  const q = paper([clipOf(31, QUARTER)], { inFlow, states: { 31: { ...begun } }, turned: () => 0.1 });
  await runPairScenes(q.run);
  assert.deepEqual([q.states.get(31)!.review.verdict, fs.readdirSync(q.dirs.clips)], ['bad', ['31_Clip.mp4']]);
  // nor is it lost for one that goes round but dissolves, or that shows whoever walks like a statue
  const onFoot = { ...clipOf(31, QUARTER), videoPrompt: video(QUARTER, 'keeps walking along the road') };
  for (const [m, said, tries] of [[{ keeps: 0.5, keepsAt: 5 }, /hacia el segundo 5 se ven dos imágenes a la vez/, 5], [{ busy: 0.03 }, /la persona está casi quieta/, 3]] as const) {
    const s = paper([onFoot], { inFlow, states: { 31: { ...begun, stays: { review: old } } }, turned: () => ({ ...m }) });
    await runPairScenes(s.run);
    const kept = s.states.get(31)!;
    assert.deepEqual([kept.video, kept.videoFile, kept.review.verdict, s.orders.length, fs.readdirSync(s.dirs.clips), s.asked, s.left()], ['done', '31_Clip.mp4', 'warn', tries, [], [], []]);
    assert.match(kept.note!, new RegExp(`^Flow no logró otra versión mejor \\(${tries} intentos\\): se queda el clip que había\\. La nueva, medida en la Mac: .*${said.source}`));
  }
  // and when Gemini turns down every new one, the note says where it is
  const bad: PairLook = { verdict: 'bad', summary: 'pierde el sombrero', cause: 'video' };
  const g = paper([clipOf(31, QUARTER)], { inFlow, states: { 31: { ...begun, stays: { review: old } } }, looks: [bad, bad, bad], turned: () => 1 });
  await runPairScenes(g.run);
  assert.match(g.states.get(31)!.note!, /^❌ sigue mal tras 3 intentos: revísalo a mano\. El clip que había antes está guardado en la carpeta «rechazados»/);
  // a new one that does go round takes its place, and from then on it is the one that counts
  const r = paper([clipOf(31, QUARTER)], { inFlow, states: { 31: { ...begun, stays: { review: old } } }, turned: () => 1 });
  await runPairScenes(r.run);
  assert.deepEqual([r.states.get(31)!.review.verdict, r.states.get(31)!.stays, r.states.get(31)!.replaceVideo], ['ok', undefined, undefined]);
});

test('what this Mac could not see is said: grounds that cannot be compared, and a clip with nothing to follow', async () => {
  const p = paper([clipOf(34, QUARTER)], { sameGround: () => null, turned: () => ({ widths: 0, blind: 0.8 }) });
  await runPairScenes(p.run);
  assert.match(p.log.join('\n'), /⚠️ Clip 34: no se pudo comparar en la Mac el suelo[\s\S]*⚠️ Clip 34: el fondo es demasiado liso/);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos']);
  assert.match(p.states.get(34)!.note!, /No se pudo medir/);
  // a few plain moments are only that
  const q = paper([clipOf(34, QUARTER)], { turned: () => ({ widths: 0.1, blind: 0.3 }) });
  await runPairScenes(q.run);
  assert.equal(q.states.get(34)!.review.verdict, 'bad');
  // … but one that is a turn only if the rest goes on like what is seen of it is kept with its warning
  for (const [turned, said] of [[{ widths: 0.63, blind: 0.37 }, true], [{ widths: 1, blind: 0.3 }, false]] as const) {
    const w = paper([clipOf(34, QUARTER)], { turned: () => ({ ...turned }) });
    await runPairScenes(w.run);
    assert.deepEqual([w.states.get(34)!.review.verdict, /No se pudo medir/.test(w.states.get(34)!.note!), kinds(w.orders).length], ['ok', said, 3], JSON.stringify(turned));
  }
  // «Parar» while the grounds are compared is not a failure to say
  const h = paper([clipOf(34, HALF)], {});
  h.run.sameGround = async () => (h.run.block('CAPTCHA'), null);
  await runPairScenes(h.run);
  assert.doesNotMatch(h.log.join('\n'), /no se pudo comparar/);
});

test('a ground that insists on being copied is remembered: its video is not made again and again in the next run', async () => {
  const p = paper([clipOf(30, QUARTER)], { sameGround: () => 0.99, turned: () => 0.05 });
  await runPairScenes(p.run);
  assert.match(String(p.states.get(30)!.copiedGround), /calca el suelo/);
  const again = { ...p.states.get(30)!, replaceVideo: { file: 'x', mtimeMs: 1 }, review: undefined, redoAsked: true };
  const inFlow = [...p.flow];
  const q = paper([clipOf(30, QUARTER)], { inFlow, states: { 30: again }, sameGround: () => 0.99, turned: () => 0.05 });
  await runPairScenes(q.run);
  assert.deepEqual(kinds(q.orders), ['rehacer videos']);
  assert.match(q.states.get(30)!.note!, /calca el suelo/);
  // with other pictures it is measured again, and forgotten
  const r = paper([clipOf(30, QUARTER)], { inFlow, states: { 30: { ...again, redoPictures: true } }, sameGround: () => 0.05, turned: () => 1 });
  await runPairScenes(r.run);
  assert.deepEqual([r.states.get(30)!.copiedGround, r.states.get(30)!.review.verdict], [undefined, 'ok']);
});

test('a clip that goes round is made again like any other, although its ending picture copies the starting one', async () => {
  for (const [m, tries] of [[{ keeps: 0.5 }, 4], [{ widths: 0.05 }, 0]] as const) {
    const p = paper([clipOf(30, QUARTER)], { sameGround: () => 0.99, turned: () => ({ ...m }) });
    await runPairScenes(p.run);
    assert.equal(kinds(p.orders).filter((k) => k === 'rehacer videos').length, tries, JSON.stringify(m));
  }
});

test('what is wrong with one half does not hide what is wrong with the other', async () => {
  const still = { widths: 0.1 };
  const itself = { lead: 90, leadAt: 3 };
  const faded = { keeps: 0.5, keepsAt: 2 };
  const frozen = { busy: 0.03 };
  for (const [takes, verdict, note, said] of [
    [[...Array(5).fill(faded), ...Array(3).fill(frozen)], 'ok', /^Medido en la Mac: hacia el segundo 2 en la mitad 1 se ven dos imágenes[^.]*; la cámara gira bien, pero la persona está casi quieta en la mitad 2[^.]*\. Mira el clip\.$/, null],
    [[...Array(5).fill(still), itself], 'bad', /La cámara no da la vuelta\. Son 5 intentos/, /la cámara no da la vuelta en la mitad 1[\s\S]*; hacia el segundo 3 en la mitad 2 es la persona quien se gira/],
    [[...Array(5).fill(itself), still], 'bad', /Se gira la persona, y no la cámara\. Son 5 intentos/, /en la mitad 1 es la persona quien se gira[\s\S]*; la cámara no da la vuelta en la mitad 2/],
    [[...Array(5).fill(faded), ...Array(5).fill(still)], 'bad', /La cámara no da la vuelta\. Son 5 intentos/, /la cámara no da la vuelta en la mitad 2[\s\S]*; hacia el segundo 2 en la mitad 1 se ven dos imágenes/],
  ] as const) {
    const list: any[] = [...takes];
    const p = paper([walking(50)], { turned: () => list.shift() });
    await runPairScenes(p.run);
    const st = p.states.get(50)!;
    assert.deepEqual([list.length, st.review.verdict], [0, verdict], String(note));
    assert.match(st.note!, note);
    if (said) assert.match(st.review.summary, said);
    assert.deepEqual(p.left(), []);
  }
});

test('nobody is looked at in a turn around a thing', async () => {
  const statue = { ...clipOf(33, HALF), videoPrompt: video(HALF).replace('the lighthouse keeper', 'the old bronze statue') };
  for (const [clip, person] of [[statue, false], [clipOf(33, HALF), true]] as const) {
    const p = paper([clip], { turned: () => -1 });
    const turned = p.run.turned!;
    const looked: boolean[] = [];
    p.run.turned = (f, degrees, who) => (looked.push(who), turned(f, degrees, who));
    await runPairScenes(p.run);
    assert.deepEqual(looked, [person, person]);
  }
});

test('what a run cut short left in the temporary folder goes when its scene is begun again', async () => {
  const p = paper([clipOf(21, QUARTER)]);
  const others = ['ficha_Governor.jpg', 'giro_210_a_0.jpg'];
  for (const f of ['giro_21_a_0.jpg', 'giro_21_c_v.jpg', 'giro_21_1_mejor.mp4', 'vuelta_21.mp4', '.vuelta_21.mp4.tmp', ...others]) fs.writeFileSync(path.join(p.dirs.temp, f), 'x');
  await runPairScenes(p.run);
  assert.deepEqual(p.left().sort(), others);
});

test('the note of a review that never came goes when another one comes', async () => {
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const p = paper([clipOf(21, QUARTER)], { looks: [ok, null], onDisk: [21], states: { 21: { video: 'done' } } });
  await runPairScenes(p.run);
  assert.equal(p.asked.length > 0, true);
  const q = paper([clipOf(21, QUARTER)], { onDisk: [21], states: { 21: { video: 'done', note: 'El clip se guardó, pero Gemini no contestó a su revisión.' } } });
  q.run.stateOf(q.run.clips[0]);
  await runPairScenes(q.run);
  assert.deepEqual([q.states.get(21)!.review.verdict, q.states.get(21)!.note], ['ok', '']);
});

test('a turn Gemini never accepts stays marked, and the scenes behind it are made just the same', async () => {
  const ok: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const bad: PairLook = { verdict: 'bad', summary: 'se gira él', cause: 'video' };
  // pictures of 21 (twice ❌) and 30 (✅), then the clip of 21 (three times ❌) and the one of 30
  const p = paper([clipOf(21, QUARTER), clipOf(30, HALF)], { looks: [bad, ok, bad, bad, bad, bad, ok] });
  await runPairScenes(p.run);
  assert.deepEqual(p.asked.map((x) => `${x.what} ${x.n}`), ['pictures 21', 'pictures 30', 'pictures 21', 'clip 21', 'clip 21', 'clip 21', 'clip 30']);
  assert.match(p.states.get(21)!.note!, /sigue mal tras 3 intentos/);
  assert.equal(p.states.get(21)!.review.verdict, 'bad');
  assert.equal(p.states.get(30)!.review.verdict, 'ok');
  assert.equal(p.states.get(30)!.note, '');
  assert.ok(fs.existsSync(path.join(p.dirs.clips, '21_Clip.mp4')) && fs.existsSync(path.join(p.dirs.clips, '30_Clip.mp4')));
});

test('one scene that fails does not hold the others, and says why', async () => {
  const p = paper([clipOf(21, QUARTER), clipOf(30, HALF), clipOf(40, FULL), clipOf(41, HALF)], { never: /^Final_21_|^ClipB_40_/, badDownload: /^Clip_30_/ });
  await runPairScenes(p.run);
  assert.match(p.states.get(21)!.note!, /no hizo la imagen final/);
  assert.equal(p.states.get(21)!.image, 'error');
  assert.match(p.states.get(30)!.note!, /descarga no terminó/);
  assert.match(p.states.get(40)!.note!, /1 de las 4 partes/);
  assert.equal(p.states.get(41)!.video, 'done');
  assert.deepEqual(p.left(), []);
});

test('the parts that cannot be joined: one of them is never kept as the whole turn, and only the join is left to do', async () => {
  const o: Parameters<typeof paper>[1] = { joinError: 'no se pudo leer' };
  const p = paper([clipOf(40, FULL)], o);
  await runPairScenes(p.run);
  assert.deepEqual(fs.readdirSync(p.dirs.clips), []);
  assert.match(p.states.get(40)!.note!, /No se pudieron unir los cuatro cuartos de vuelta \(no se pudo leer\)/);
  assert.equal(p.states.get(40)!.video, 'error');
  assert.deepEqual(p.left(), []);
  o.joinError = undefined;
  const before = p.orders.length;
  await runPairScenes(p.run);
  assert.equal(p.orders.length, before);
  assert.equal(p.states.get(40)!.review.verdict, 'ok');
  // one of them going the opposite way is said
  const w = paper([clipOf(40, FULL)], { reviews: false });
  w.run.join = async (j) => {
    fs.writeFileSync(j.out, 'unido');
    return { ok: true, info: { durationSec: 10, meetAt: [2.5, 5, 7.5], difference: 2, sameWay: false, tookMs: 1 } };
  };
  await runPairScenes(w.run);
  assert.match(w.states.get(40)!.note!, /va al revés que las otras/);
});

test('a CAPTCHA or «Parar» ends it at once, without errors and without files left', async () => {
  const c = paper([clipOf(21, QUARTER), clipOf(30, HALF)], { blockAt: 2 });
  await runPairScenes(c.run);
  assert.equal(c.halted(), 'CAPTCHA');
  assert.equal(c.orders.length, 2);
  for (const n of [21, 30]) assert.deepEqual([c.states.get(n)!.image, c.states.get(n)!.video], ['pending', 'pending']);
  const s = paper([clipOf(21, QUARTER)], { stopAt: 3 });
  await runPairScenes(s.run);
  assert.equal(s.orders.length, 3);
  assert.equal(s.states.get(21)!.video, 'pending');
  assert.deepEqual(s.left(), []);
  const l = paper([clipOf(21, QUARTER)], { looks: ['stop'] });
  await runPairScenes(l.run);
  assert.equal(l.orders.length, 2);
  assert.deepEqual(l.left(), []);
});

test('with the reviews off nothing goes to Gemini', async () => {
  const p = paper([clipOf(21, QUARTER), clipOf(40, FULL)], { reviews: false });
  await runPairScenes(p.run);
  assert.equal(p.asked.length, 0);
  assert.equal(p.states.get(40)!.video, 'done');
  assert.deepEqual(p.left(), []);
});

test('what is far away in a turn is of its time, in its pictures and in its videos', async () => {
  const far = /Everything far away, down to the horizon, is of the same years as the rest of the scene/g;
  // a boat is told as it is made only where there is one, and the sea, empty where nobody spoke of boats
  const [front, back, clip] = ofItsTime(['a woman on the beach, the sea on the right, the houses of the village behind her', 'the same woman from behind, the sea on the left', 'the camera goes round the woman'], 1720);
  assert.match(front, /: the water is open and empty all the way out, and every house, wall and fence is of old timber, rough stone or thatch\.$/);
  assert.match(back, /: the water is open and empty all the way out\.$/);
  assert.match(clip, /; between the two views there is only more of the same place\.$/);
  const [boats] = ofItsTime(['two sloops at anchor in the bay', 'a', 'b'], 1720);
  assert.match(boats, /every boat and ship is of dark weathered wood, with patched brown sails\.$/);
  assert.doesNotMatch(boats, /empty/);
  // in the time of the steamers, or when nobody knows the year, nothing is said of how they are made; nor of what is not there
  assert.match(ofItsTime(['two sloops at anchor in the bay', 'a', 'b'], 1940)[0], /rest of the scene\.$/);
  assert.match(ofItsTime(['two sloops at anchor in the bay', 'a', 'b'])[0], /rest of the scene\.$/);
  assert.match(ofItsTime(['a man in Port Royal, on a field with no houses', 'a', 'b'], 1720)[0], /rest of the scene\.$/);

  const words = (t: string) => (t.match(far) || []).length;
  const p = paper([clipOf(48, HALF)], { year: 1720 });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos']);
  // the starting one, the two that follow, and the two parts of the way: once in each
  assert.deepEqual(p.orders.map(words), [1, 2, 2]);
  const still = paper([{ ...clipOf(48, HALF), videoPrompt: 'Clip 48 [Frames: START_END]: a slow dolly along the beach. fix the name to x' }], { year: 1720 });
  await runPairScenes(still.run);
  assert.deepEqual(still.orders.map(words), [0, 0, 0]);
});

test('the year of a scene is the one its texts say the most, and none when they speak of far apart times', () => {
  assert.equal(yearSaidMost(['Port Royal, Jamaica, in 1720', 'the 1720s, one of 1718', '']), 1720);
  assert.equal(yearSaidMost(['an eighteenth-century wharf', '18th century clothes']), 1750);
  assert.equal(yearSaidMost(['Paris around the year 1200']), 1200);
  // founded, conquered and dug up; a measure is not a year; and nothing said
  assert.equal(yearSaidMost(['in 1325', 'in 1521', 'today, 2026', 'in 2026']), 0);
  assert.equal(yearSaidMost(['a picture of 1920x1080 pixels', 'a cargo of 1500 tons', undefined, null]), 0);
  assert.equal(yearSaidMost([]), 0);
});

test('a turn that passed its review is looked at from closer: what is far away and, of who walks, the feet', async () => {
  const pieces = (f: string) => (/\.mp4$/.test(f) ? 8 : 1);
  const p = paper([walking(51)], { closeUps: pieces, year: 1720 });
  await runPairScenes(p.run);
  assert.deepEqual(p.asked.map((a) => a.what), ['pictures', 'clip', 'clip']);
  // the three pictures, each one enlarged; then the clip with them; then the halves of four moments and the steps: ten files at the most
  assert.deepEqual(p.asked.map((a) => a.files.length), [6, 4, 10]);
  assert.match(p.questions[0], /y las 3 siguientes = lo que hay lejos en cada una de las tres primeras, AMPLIADO/);
  assert.match(p.questions[0], /«FONDO:» con TODO lo que se ve lejos en cada ampliación[\s\S]*no existía hacia el año 1720[\s\S]*un velero o una lancha de casco blanco/);
  assert.match(p.questions[2], /1 a 8 = lo que hay lejos[\s\S]*en los segundos 0\.0, 1\.0, 2\.0 y 3\.0, dos imágenes por momento[\s\S]*9 a 10 = los pies de quien camina en todo el clip[\s\S]*«FONDO:»[\s\S]*«PIES:»[\s\S]*No juzgues nada más/);
  // (the two quarters joined last what the scene lasts)
  assert.deepEqual(p.enlarged[3], { file: '51_Clip.mp4', seconds: 10, feet: true });
  assert.equal(p.states.get(51)!.review.verdict, 'ok');
  assert.deepEqual(p.left(), []);

  // who stays in the spot has no steps to look at
  const spot = paper([clipOf(52, HALF)], { closeUps: pieces });
  await runPairScenes(spot.run);
  assert.deepEqual(spot.asked.map((a) => a.files.length), [6, 4, 8]);
  assert.doesNotMatch(spot.questions[2], /PIES|los pies/);
  assert.match(spot.questions[2], /no existía en la época de la escena\. Di qué es/);
});

test('what the closer look finds counts as the review: made again, and without an answer the first one stands', async () => {
  const pieces = (f: string) => (/\.mp4$/.test(f) ? 8 : 1);
  const good: PairLook = { verdict: 'ok', summary: 'bien', cause: '' };
  const wrong: PairLook = { verdict: 'bad', summary: 'dos veleros blancos al fondo', cause: 'video' };
  const p = paper([clipOf(53, QUARTER)], { closeUps: pieces, looks: [good, good, wrong, good, good] });
  await runPairScenes(p.run);
  assert.deepEqual(kinds(p.orders), ['iniciales', 'finales', 'videos', 'rehacer videos']);
  assert.match(p.orders[3], /dos veleros blancos al fondo/);
  assert.equal(p.states.get(53)!.review.verdict, 'ok');
  // … once in a run: a blot enlarged so much can be taken for a boat, so the second time the user decides
  const again = paper([clipOf(58, QUARTER)], { closeUps: pieces, looks: [good, good, wrong, good, wrong] });
  await runPairScenes(again.run);
  assert.deepEqual(kinds(again.orders), ['iniciales', 'finales', 'videos', 'rehacer videos']);
  assert.deepEqual([again.states.get(58)!.review.verdict, again.states.get(58)!.review.summary], ['warn', 'En las ampliaciones se ve todavía: dos veleros blancos al fondo']);
  // a detail for the user to decide goes with what the first look said
  const detail = paper([clipOf(54, QUARTER)], { closeUps: pieces, looks: [good, { verdict: 'warn', summary: 'la luz cambia', cause: '' }, { verdict: 'warn', summary: 'un poste dudoso', cause: '' }] });
  await runPairScenes(detail.run);
  assert.deepEqual([detail.states.get(54)!.review.verdict, detail.states.get(54)!.review.summary], ['warn', 'la luz cambia un poste dudoso']);
  // Gemini says nothing about them: the first review stands, and it is told
  const mute = paper([clipOf(55, QUARTER)], { closeUps: pieces, looks: [good, good, null] });
  await runPairScenes(mute.run);
  assert.equal(mute.states.get(55)!.review.verdict, 'ok');
  assert.match(mute.log.join('\n'), /Gemini no contestó sobre las ampliaciones/);
  // «Parar» while it looks: not reviewed yet
  const stop = paper([clipOf(56, QUARTER)], { closeUps: pieces, looks: [good, good, 'stop'] });
  await runPairScenes(stop.run);
  assert.equal(stop.states.get(56)!.review, undefined);
  assert.deepEqual(stop.left(), []);
  // they could not be made, or this look is switched off: nothing else is asked
  const off = paper([clipOf(57, QUARTER)], { closeUps: () => 0 });
  await runPairScenes(off.run);
  assert.deepEqual(off.asked.map((a) => [a.what, a.files.length]), [['pictures', 2], ['clip', 3]]);
  assert.doesNotMatch(off.questions[0], /AMPLIADO/);
});

test('two pictures that follow one another have something far away in common: what is ahead, and what was behind', () => {
  const beach = `${IMG}, walking along a beach, the calm sea ONLY along the RIGHT side, behind the camera, not seen in this frame: the same beach going on toward ONE long dugout canoe pulled up on the sand, no modern objects, no text.`;
  const goes = video('half a circle, 180 degrees,', 'keeps walking along the beach').replace("camera's right", "camera's left");
  const lines = (kind: 'HALF' | 'FULL', first: string) =>
    buildFlowFinalImagesPrompt(endingsOf(9, kind, 'the same man from behind', goes, first), '16:9')
      .split('\n\n')
      .slice(1);
  const [profile, last] = lines('HALF', beach);
  assert.match(profile, /At the RIGHT edge of the frame, far away and small, begins what is straight ahead of the person: the same beach going on toward ONE long dugout canoe pulled up on the sand\. /);
  assert.doesNotMatch(last, /begins what is/);
  // on the way back the person faces the other way, and what comes next is what was behind in the starting picture
  const full = lines('FULL', beach);
  assert.match(full[0], /At the RIGHT edge of the frame, far away and small, begins what is straight ahead/);
  assert.match(full[2], /^Image 9_MIDB [\s\S]*At the RIGHT edge of the frame, far away and small, begins what is far behind the person in @Inicial_9_create_an_image_in_16_9\. /);
  // nothing said of what is ahead: nothing is made up
  assert.doesNotMatch(lines('HALF', `${IMG}, seen from the sea, nothing behind the camera`)[0], /begins what is/);
});

test('what the independent review of 12/25 found: the prompts as the page keeps them, the soft light and the other profile', async () => {
  // --- the page keeps every picture prompt with its colons turned into commas: what is behind the camera is read all the same
  const kept = `${IMG}, walking along a beach, the calm sea ONLY along the RIGHT side, behind the camera, not seen in this frame, the same beach going on toward ONE long dugout canoe pulled up on the sand, no modern objects, no text.`;
  const goes = video('half a circle, 180 degrees,', 'keeps walking along the beach').replace("camera's right", "camera's left");
  const lines = (first: string, last = 'the same man from behind') =>
    buildFlowFinalImagesPrompt(endingsOf(9, 'HALF', last, goes, first), '16:9')
      .split('\n\n')
      .slice(1);
  assert.match(lines(kept)[0], /begins what is straight ahead of the person: the same beach going on toward ONE long dugout canoe pulled up on the sand\. /);
  assert.match(lines(kept.replace('behind the camera, not seen in this frame,', 'behind the camera and never seen in this picture,'))[0], /begins what is straight ahead of the person: the same beach going on/);
  // nothing after it but the style or what there is not, or a bare comma: nothing is made up
  for (const none of [
    `${IMG}, the sea ONLY along the RIGHT side, behind the camera, not seen in this frame, cinematic documentary realism, 8k resolution`,
    `${IMG}, the sea ONLY along the RIGHT side, behind the camera, not seen in this frame, no modern objects at all on the sand`,
    `${IMG}, behind the camera, the same beach going on toward the dunes`,
  ])
    assert.doesNotMatch(lines(none)[0], /begins what is/, none);
  // … and it is not in the starting picture: nobody to dress there, and no boat on its water
  const dressed = 'Everybody far away wears the same period clothes as the rest of the scene.';
  const says = (t: string) => t.split(dressed).length - 1;
  assert.deepEqual(dressOthers(['behind the camera, not seen in this frame, two men pulling a boat', 'beyond him two men pull a boat', 'he sews a sail']).map(says), [0, 1, 1]);
  const [front] = ofItsTime(
    ['a man on a beach, the calm sea ONLY along the RIGHT side, behind the camera, not seen in this frame, the same beach going on toward ONE long dugout canoe pulled up on the sand, no modern objects', 'the same man from behind, the open sea beyond him', 'the camera goes round the man'],
    1720
  );
  assert.match(front, /: the water is open and empty all the way out\.$/);
  assert.doesNotMatch(front, /every boat and ship/);
  // … and a picture that says it twice: each one ends where the next begins, and neither is in the starting picture
  const twice = `${IMG}, walking along a cart road, behind the camera, not seen in this frame, the same cart road going on toward ONE small far barn, and also behind the camera, not seen in this frame, four field workers loading a cart beside two moored fishing boats, cinematic documentary realism`;
  assert.match(lines(twice)[0], /begins what is straight ahead of the person: the same cart road going on toward ONE small far barn\. /);
  assert.deepEqual(dressOthers([twice, 'the same man from behind', 'he walks']).map(says), [0, 0, 0]);
  assert.doesNotMatch(ofItsTime([twice, 'the same man from behind', 'he walks'], 1720)[0], /every boat and ship/);
  // (said bare the second time, it is no clause of its own: it stays inside the first one, and out of the starting picture too)
  const bare = twice.replace('and also behind the camera, not seen in this frame,', 'and also behind the camera,');
  assert.deepEqual(dressOthers([bare, 'the same man from behind', 'he walks']).map(says), [0, 0, 0]);
  assert.doesNotMatch(ofItsTime([bare, 'the same man from behind', 'he walks'], 1720)[0], /every boat and ship/);
  const beside = `${IMG}, walking along a cart road, behind the camera, not seen in this frame, the long cane field that runs beside and behind the camera position, and four porters, cinematic documentary realism`;
  assert.match(lines(beside)[0], /straight ahead of the person: the long cane field that runs beside and behind the camera position, and four porters\. /);
  assert.deepEqual(dressOthers([beside, 'the same man from behind', 'he walks']).map(says), [0, 0, 0]);

  // --- the last of the scene's own words, with what the page puts after it (the words of now and the two of before)
  const turn =
    "Generate a video in 16-9 horizontal aspect ratio across 10 seconds showing a full shot, the camera orbits half a circle, 180 degrees, around the fisherman to the camera's left, from exactly in front, past his right side, to exactly behind, while the fisherman stays seated on the log and keeps mending the net from the first to the last instant";
  // (the endings as the page writes them, src/utils/smartParsers.ts: the one of a turn and the three that older prompts carry)
  const counted = 'fixed subject count from 0s to 10s, single continuous shot, strictly no shot changes, with subtle ambient foley of small waves.';
  for (const page of [
    `, the whole place stays solid and still while only the camera goes around the subject, so the background slides steadily across the frame, ${counted}`,
    `, all background furniture, architectural fixtures, and tabletop props remain 100% gravity-locked and stationary while any held object moves smoothly under natural hand control, ${counted}`,
    `, solid non-deforming architectural walls and locked human anatomy while water, wind, smoke, debris, hanging fixtures, and physical action move naturally across the shot, ${counted}`,
    `, with no people present and zero human figures, all background furniture, architectural fixtures, and tabletop props remain 100% gravity-locked and stationary, ${counted}`,
  ]) {
    const far = pairVideosOf(48, 'HALF', `${turn}; far away, small, the porters, in the same period clothes, keep to their own task${page}`, '16:9');
    const [early, late] = pairVideosOf(48, 'HALF', `${turn}; as the camera comes round behind him, the long warehouse comes into view${page}`, '16:9');
    for (const v of [...far, early, late]) {
      // the page's words leave whole with the scene's last ones: the sound is said once, and the count of a still shot not at all
      assert.equal(v.prompt.match(/ambient foley/gi)?.length, 1, page);
      assert.doesNotMatch(v.prompt, /fixed subject count/, page);
    }
    for (const v of far) assert.doesNotMatch(v.prompt, /porters/, page);
    assert.doesNotMatch(early.prompt, /warehouse/, page);
    assert.match(late.prompt, /the long warehouse comes into view/, page);
  }

  // --- the page ends every turn with «…while only the camera goes around the subject»: that «while» is not the person's
  const pageEnd = ', the whole place stays solid and still while only the camera goes around the subject, with subtle ambient foley of surf.';
  for (const t of [
    'the camera orbits half a circle, 180 degrees, around the subject, a full shot of the water carrier walking slowly along the cart road',
    'the camera orbits half a circle around her as she walks along the cart road',
    'as the sentry marches along the wall',
    'the woman strides along the beach',
  ])
    assert.equal(goesAlong(`${t}${pageEnd}`), true, t);
  assert.equal(goesAlong(`${video(QUARTER)}${pageEnd}`), false);

  // --- a scene told in a soft even light has no long shadow to move from one picture to the next; one with a low sun keeps its words
  const soft = `${IMG}, walking along a path, in a soft even light under a high overcast sky, only a faint soft shadow right under him`;
  const [softProfile] = lines(soft, 'the same man from behind, in the same soft even light');
  assert.match(softProfile, /The light is the same soft even light as in @Inicial_9_create_an_image_in_16_9, from no side, with only the same faint shadow right under the subject\./);
  assert.doesNotMatch(softProfile, /long shadow falling toward the camera/);
  for (const sun of [`${IMG}, walking along a path under a low sun`, `${soft}, a low sun behind the hills`]) {
    assert.match(lines(sun)[0], /with the long shadow falling toward the camera/, sun);
    assert.doesNotMatch(lines(sun)[0], /The light is the same soft even light/, sun);
  }
  assert.match(endingViewOf('QUARTER', 'Inicial_9', false, true, false, true), /The light is the same soft even light as in @Inicial_9, from no side/);
  assert.match(endingViewOf('QUARTER', 'Inicial_9'), /with the long shadow falling toward the camera/);

  // --- «a wall of sugarcane» is not a building
  assert.match(ofItsTime(['a man on a path, a wall of sugarcane ONLY along the RIGHT side of the frame, a low ditch along the LEFT side', 'a', 'b'], 1720)[0], /rest of the scene\.$/);
  assert.match(ofItsTime(['a man on a path, a wall of tall green sugarcane along the right and a low stone wall on the left', 'a', 'b'], 1720)[0], /every house, wall and fence is of old timber/);
  assert.match(ofItsTime(['a man on a path, a wall of ripe sugar-cane ONLY along the RIGHT side of the frame, a low ditch along the LEFT side', 'a', 'b'], 1720)[0], /rest of the scene\.$/);
  // (a real wall still is one, with a plant named after a comma)
  for (const wall of ['a wall of whitewashed adobe, palms beyond it', 'a low wall of stone, tall palms beyond it', 'a wall of adobe, green sugarcane beyond it'])
    assert.match(ofItsTime([`a man on a path, ${wall}`, 'a', 'b'], 1720)[0], /every house, wall and fence is of old timber/, wall);

  // --- a full turn whose picture from behind and whose other profile copy the ground in the same pass: each is asked for once
  const redos = (orders: string[]) => orders.map((o) => Array.from(o.matchAll(/(?:^|\n)REDO ([A-Za-z]+)_\d+/g)).map((m) => m[1]).join('+')).filter(Boolean);
  const both = [0.1, 0.9, 0.9];
  const p = paper([clipOf(40, FULL)], { sameGround: () => both.shift() ?? 0.1, turned: () => -1 });
  await runPairScenes(p.run);
  assert.deepEqual(redos(p.orders), ['Final', 'PerfilB']);
  // (only the one from behind: the other profile, which is drawn with it, still goes after it)
  const only = [0.1, 0.9];
  const q = paper([clipOf(41, FULL)], { sameGround: () => only.shift() ?? 0.1, turned: () => -1 });
  await runPairScenes(q.run);
  assert.deepEqual(redos(q.orders), ['Final', 'PerfilB']);
});
