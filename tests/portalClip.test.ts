// «Portal» scenes of CINEMA_DIRECTION_V2 in the automatic production (12/23/2026): what counts as one, the plates'
// names and orders for Flow, the files in the folder and the ffmpeg plan of the local montage.
// Run: npx tsx --test tests/portalClip.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPortalClip,
  planPortalClip,
  portalLocalClipOf,
  portalPlateFileOf,
  portalPlatePrompt,
  portalPlatesOf,
  portalTypeOf,
} from '../server/portalClip';
import {
  buildFlowInitialImagesBatchPrompt,
  buildFlowPortalPlatesBatchPrompt,
  buildFlowRefsBatchPrompt,
  flowInitialImageName,
  flowPortalPlateName,
} from '../server/flowCdpDriver';

const PLATE_A =
  'Image 12A: Create an image in 16-9 horizontal aspect ratio of a rain-streaked first-class cabin window at night, the glass centred in the frame, zero people present, no text. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to PlacaA_12_create_an_image_in_16_9';
const PLATE_B =
  'Image 12B: Create an image in 16-9 horizontal aspect ratio of the dark boat deck beyond the window under the same rain, matching focal perspective, zero people present, no text. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to PlacaB_12_create_an_image_in_16_9';

test('only a clip marked by the page as a portal is one', () => {
  assert.equal(isPortalClip({}), false);
  assert.equal(isPortalClip(null), false);
  assert.equal(isPortalClip({ clipNumber: 3, isStaticBroll: true, imagePrompt: 'x' }), false);
  // a Start → End pair of Flow has a second picture too, and is not a portal
  assert.equal(isPortalClip({ clipNumber: 5, endImagePrompt: 'Image 05_END: Create an image…', motionEnergy: 'action' }), false);
  assert.equal(isPortalClip({ portalType: '' }), false);
  assert.equal(isPortalClip({ vfxEngine: 'LAB2_BLENDER' }), true);
  assert.equal(isPortalClip({ portalType: 'GLASS_PASS' }), true);
  assert.equal(portalTypeOf({ portalType: 'eye_portal' }), 'EYE_PORTAL');
  assert.equal(portalTypeOf({ portalType: 'SOMETHING_ELSE' }), '');
});

test('a plate goes to Flow without its label, its [tags] or its «fix the name to …»', () => {
  const a = portalPlatePrompt(PLATE_A);
  assert.match(a, /^Create an image in 16-9 horizontal aspect ratio of a rain-streaked/);
  assert.doesNotMatch(a, /Image 12A|IMAGE ONLY|fix the name|PlacaA_12/);
  const both = portalPlatesOf({ imagePrompt: PLATE_A, endImagePrompt: PLATE_B });
  assert.match(both.b, /^Create an image in 16-9 horizontal aspect ratio of the dark boat deck/);
  assert.doesNotMatch(both.b, /Image 12B|PlacaB_12/);
  assert.deepEqual(portalPlatesOf({ imagePrompt: PLATE_A }), { a, b: '' });
});

test('the order for the plates names each one and never asks for a video', () => {
  assert.equal(flowPortalPlateName(12, '16:9', 'A'), 'PlacaA_12_create_an_image_in_16_9');
  assert.equal(flowPortalPlateName(7, '9:16', 'B'), 'PlacaB_7_create_an_image_in_9_16');
  const both = portalPlatesOf({ imagePrompt: PLATE_A, endImagePrompt: PLATE_B });
  const order = buildFlowPortalPlatesBatchPrompt(
    [
      { clipNumber: 12, plate: 'A', prompt: both.a },
      { clipNumber: 12, plate: 'B', prompt: both.b },
    ],
    '16:9'
  );
  assert.match(order, /generate ALL 2 of these still plates/);
  assert.match(order, /Do NOT generate any video clips in this turn/);
  assert.match(order, /Image 12A \[Image Name: PlacaA_12_create_an_image_in_16_9\]: Create an image in 16-9/);
  assert.match(order, /Image 12B \[Image Name: PlacaB_12_create_an_image_in_16_9\]: Create an image in 16-9/);
  assert.equal((order.match(/\[IMAGE ONLY — DO NOT GENERATE VIDEO CLIP\]/g) || []).length, 2);
  assert.match(order, /fix the name to PlacaB_12_create_an_image_in_16_9$/);
  assert.doesNotMatch(order, /Clip_12|generate_a_video|Inicial_12/);
});

test('the plates and the montage are found in the folder by their scene number, never by a neighbour’s', () => {
  const files = [
    '01_Clip_Flow_1080p_Harbour.mp4',
    '12_PlacaA_Flow_rain_streaked_cabin_window.png',
    '12_PlacaB_Flow_dark_boat_deck.jpg',
    'PlacaA_7_create_an_image_in_16_9.png',
    'PlacaB_07_create_an_image_in_16_9.jpeg',
    '12_Portal_Local_rain_streaked_cabin_window.mp4',
    '.9_Portal_Local_half_written.mp4.tmp',
    '112_PlacaA_Flow_other.png',
  ];
  assert.equal(portalPlateFileOf(files, 12, 'A'), '12_PlacaA_Flow_rain_streaked_cabin_window.png');
  assert.equal(portalPlateFileOf(files, 12, 'B'), '12_PlacaB_Flow_dark_boat_deck.jpg');
  // downloaded by hand from Flow, with or without the leading zero
  assert.equal(portalPlateFileOf(files, 7, 'A'), 'PlacaA_7_create_an_image_in_16_9.png');
  assert.equal(portalPlateFileOf(files, 7, 'B'), 'PlacaB_07_create_an_image_in_16_9.jpeg');
  assert.equal(portalPlateFileOf(files, 1, 'A'), '');
  assert.equal(portalPlateFileOf(files, 2, 'A'), '');
  assert.equal(portalPlateFileOf(files, 70, 'A'), '');
  assert.equal(portalLocalClipOf(files, 12), '12_Portal_Local_rain_streaked_cabin_window.mp4');
  assert.equal(portalLocalClipOf(files, 9), '');
  assert.equal(portalLocalClipOf(files, 1), '');
});

test('the montage plan covers the whole scene: push into A, the crossing, arrival in B', () => {
  const plan = planPortalClip({ plateA: '/t/a.png', plateB: '/t/b.png', out: '/t/out.mp4', portalType: 'GLASS_PASS', durationSec: 8 });
  assert.equal(plan.durationSec, 8);
  assert.equal(plan.fps, 60);
  assert.equal(plan.crossSec, 1.28);
  assert.equal(plan.crossAt, 3.36);
  // A ends when the crossing ends; B starts when it starts and reaches the end of the scene
  assert.ok(plan.framesA >= Math.round((plan.crossAt + plan.crossSec) * 60));
  assert.ok(plan.framesB >= Math.round((plan.durationSec - plan.crossAt) * 60));
  assert.equal(plan.transition, 'fade');
  assert.match(plan.filter, /xfade=transition=fade:duration=1\.28:offset=3\.36/);
  assert.match(plan.filter, /s=1920x1080:fps=60/);
  assert.match(plan.filter, /^\[0:v\]scale=3840:2160:/);
  const args = plan.args;
  assert.deepEqual(args.slice(0, 8), ['-nostdin', '-y', '-threads', '0', '-i', '/t/a.png', '-i', '/t/b.png']);
  assert.equal(args[args.indexOf('-t') + 1], '8.000');
  assert.equal(args[args.indexOf('-c:v') + 1], 'h264_videotoolbox');
  assert.equal(args[args.indexOf('-map') + 1], '[v]');
  assert.equal(args[args.length - 1], '/t/out.mp4');
});

test('each kind of portal has its own crossing, and odd inputs stay inside safe limits', () => {
  const of = (portalType: string, extra: Record<string, unknown> = {}) =>
    planPortalClip({ plateA: 'a', plateB: 'b', out: 'o.mp4', portalType, durationSec: 8, ...extra });
  assert.equal(of('EYE_PORTAL').transition, 'circleopen');
  assert.equal(of('KEYHOLE_PASS').transition, 'circleopen');
  assert.equal(of('WATER_BREACH').transition, 'smoothup');
  assert.equal(of('MIRROR_PASS').transition, 'fade');
  assert.equal(of('').transition, 'fade');
  assert.equal(of('NOT_A_TYPE').zoomA, of('').zoomA);
  assert.ok(of('EYE_PORTAL').zoomA > of('GLASS_PASS').zoomA);
  // zoompan takes a zoom of at most 10
  for (const t of ['GLASS_PASS', 'MIRROR_PASS', 'EYE_PORTAL', 'WATER_BREACH', 'KEYHOLE_PASS', '']) assert.ok(of(t).zoomA <= 10);
  assert.equal(of('GLASS_PASS', { durationSec: 1 }).durationSec, 3);
  assert.equal(of('GLASS_PASS', { durationSec: 99 }).durationSec, 30);
  assert.equal(of('GLASS_PASS', { durationSec: Number.NaN }).durationSec, 8);
  // the crossing never takes the whole of a short scene nor drags on in a long one
  assert.equal(of('GLASS_PASS', { durationSec: 3 }).crossSec, 0.6);
  assert.equal(of('GLASS_PASS', { durationSec: 30 }).crossSec, 1.4);
  const vertical = of('GLASS_PASS', { aspect: '9:16' });
  assert.match(vertical.filter, /scale=2160:3840:/);
  assert.match(vertical.filter, /s=1080x1920:fps=60/);
  const soft = of('GLASS_PASS', { encoder: 'x264' });
  assert.equal(soft.args[soft.args.indexOf('-c:v') + 1], 'libx264');
});

test('a documentary without portals or hero environments gets the same orders as before', () => {
  // the order for the initial images, as it was before this change
  const clips = [
    { clipNumber: 1, imagePrompt: 'Create an image of a harbour at dawn, no text. fix the name to Inicial_1', isStaticBroll: false },
    { clipNumber: 2, imagePrompt: 'Create an image of an old map on a desk, no text.', isStaticBroll: true },
  ];
  const images = buildFlowInitialImagesBatchPrompt(clips, '16:9');
  assert.match(images, /generate ALL 2 of these starting-frame \/ B-roll images/);
  assert.match(images, new RegExp(`fix the name to ${flowInitialImageName(1, '16:9', false)}`));
  assert.doesNotMatch(images, /Placa|still plates/);

  // the order for the references: byte for byte the text of before when no reference is a hero environment
  const refs = [
    { tag: '@Ship_Officer_1912', prompt: 'Create an image … 6-view character reference sheet …', category: 'persona' },
    { tag: '@Harbour_Quay_1912', prompt: 'Create an image … 6-view location reference sheet …', category: 'lugar' },
  ];
  const legacy = (list: Array<{ tag: string; prompt: string }>, aspect: '16:9' | '9:16') => {
    const tags = list.map((r) => r.tag).join(', ');
    const header = [
      'Act as a historian and documentary director of photography.',
      `Use Nano Banana 3 (${aspect === '9:16' ? '9:16 vertical' : '16:9 horizontal'}, 1 image per prompt, 0 credits) to generate ALL ${list.length} of these reference model images.`,
      `Every image MUST contain all 6 views inside a single ${aspect} image (6-view reference sheet in a 3x2 grid with 100% visual continuity).`,
      `Mandatory: rename every generated image strictly to the exact @identifier with underscores specified in each prompt (${tags}).`,
      `Generate ALL ${list.length} images in this turn without skipping any.`,
    ].join('\n');
    const body = list.map((r) => `Image ${r.tag} [Image Name: ${r.tag}]: ${r.prompt}`).join('\n\n');
    return `${header}\n\n${body}`;
  };
  assert.equal(buildFlowRefsBatchPrompt(refs, '16:9'), legacy(refs, '16:9'));
  assert.equal(buildFlowRefsBatchPrompt(refs, '9:16'), legacy(refs, '9:16'));
  assert.equal(buildFlowRefsBatchPrompt([{ tag: '@Old_Ref', prompt: 'p' }], '16:9'), legacy([{ tag: '@Old_Ref', prompt: 'p' }], '16:9'));

  // with a hero environment only that reference is asked as one frame
  const withHero = buildFlowRefsBatchPrompt(
    [...refs, { tag: '@Hero_Ocean_Liner_Hull_1912', prompt: 'Create an image … single-frame hero environment master plate …', category: 'entorno_hero' }],
    '16:9'
  );
  assert.match(withHero, /EXCEPT the ones marked \[SINGLE FRAME — NOT A GRID\]/);
  assert.match(withHero, /Image @Hero_Ocean_Liner_Hull_1912 \[Image Name: @Hero_Ocean_Liner_Hull_1912\] \[SINGLE FRAME — NOT A GRID\]: /);
  assert.match(withHero, /Image @Ship_Officer_1912 \[Image Name: @Ship_Officer_1912\]: /);
  assert.equal((withHero.match(/\[SINGLE FRAME — NOT A GRID\]/g) || []).length, 2);
});
