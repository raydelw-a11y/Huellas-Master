import test from 'node:test';
import assert from 'node:assert/strict';
import { authoredSceneNumbers, clipLineSceneNumber, clipSceneLines, imageLineSceneNumber, specialSceneLine } from '../../server/sceneHeaders.ts';

test('12/17: «Image N [B-Roll: …]:» is a scene header (Video 35 format seesaw)', () => {
  const text = [
    'Image 47: Create an image of the harbour',
    'Clip 47: Generate a video of the harbour',
    '',
    'Image 48 [B-Roll: STATIC_ZOOM_IN]: Archive engraving of the fleet',
    '',
    'Image 49 (B-Roll): Create an image of the reef',
    'Clip 49: Generate a video of the reef',
    'Imagen 50 [B-Roll: STATIC_PAN_LEFT] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: mapa',
    'Clip [51]: Generate a video',
  ].join('\n');
  assert.deepEqual([...authoredSceneNumbers(text)].sort((a, b) => a - b), [47, 48, 49, 50, 51]);
  assert.equal(imageLineSceneNumber('Image 48 [B-Roll: STATIC_ZOOM_IN]: Archive engraving'), 48);
  assert.equal(imageLineSceneNumber('Imagen 50 [B-Roll: X] [IMAGE ONLY]: mapa'), 50);
  assert.equal(imageLineSceneNumber('Image 49 (B-Roll): reef'), 49);
  assert.equal(clipLineSceneNumber('Clip 47: Generate a video'), 47);
  assert.equal(clipLineSceneNumber('Clip [51]: Generate a video'), 51);
});

test('what is not a header stays out', () => {
  assert.equal(imageLineSceneNumber('Image 48 [B-Roll: STATIC_ZOOM_IN] without colon'), 0);
  assert.equal(imageLineSceneNumber('An Image 48: inside a sentence'), 0);
  assert.equal(clipLineSceneNumber('Clip 0: nothing'), 0);
  assert.equal(imageLineSceneNumber('Image 48 [B-Roll: open\n]: two lines'), 0);
  assert.deepEqual([...authoredSceneNumbers('Scene list without headers')], []);
});

// CINEMA_DIRECTION_V2 as Gemini is asked to write it (src/utils/shotCatalogue.ts) and as the page writes it again
const TAGS = '[Engine: LAB2_VFX] [Portal: GLASS_PASS] [Time: 01:28 - 01:36] [Duration: 8s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]';
const PORTAL = [
  `Image 12A ${TAGS}: Create an image of a cabin window`,
  `Image 12B ${TAGS}: Create an image of the boat deck`,
  'VFX 12 (01:28 - 01:36) [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Duration: 8s]: through the glass',
];

test('12/24: a portal («Image 12A», «Image 12B», «VFX 12») and an ending picture («Image 13_END») belong to their scene', () => {
  const pair = ['Image 13: the keeper', 'Image 13_END [Frames: START_END]: the keeper from behind', 'Clip 13: half a circle'];
  assert.deepEqual([...authoredSceneNumbers(['Image 11: a', 'Clip 11: b', ...PORTAL, ...pair].join('\n\n'))], [11, 12, 13]);
  // any one of its lines is enough
  for (const l of [...PORTAL, 'Image 12A: a', 'Image 12B: b', 'VFX 12: c', 'Image 12_END: d', 'Imagen 012B: e']) assert.deepEqual([...authoredSceneNumbers(`HEADER\n\n${l}`)], [12], l);
  // never read as the scene's first picture or as its Flow video: the second one would take its place
  for (const l of [...PORTAL, pair[1]]) {
    assert.equal(imageLineSceneNumber(l), 0, l);
    assert.equal(clipLineSceneNumber(l), 0, l);
  }
  assert.equal(imageLineSceneNumber(pair[0]), 13);
});

test('12/24: what each line of those scenes says of its clip, and the lines a clip gives back', () => {
  const portal = { vfxEngine: 'LAB2_BLENDER', motionEnergy: 'portal', portalType: 'GLASS_PASS' };
  assert.deepEqual(specialSceneLine(PORTAL[0]), { num: 12, fields: { ...portal, imagePrompt: PORTAL[0] } });
  assert.deepEqual(specialSceneLine(PORTAL[1]), { num: 12, fields: { ...portal, endImagePrompt: PORTAL[1] } });
  assert.deepEqual(specialSceneLine(PORTAL[2]), { num: 12, fields: { ...portal, vfxNote: 'through the glass' } });
  assert.deepEqual(specialSceneLine('Image 12A: a'), { num: 12, fields: { vfxEngine: 'LAB2_BLENDER', motionEnergy: 'portal', imagePrompt: 'Image 12A: a' } });
  assert.deepEqual(specialSceneLine('Image 13_END: behind'), { num: 13, fields: { endImagePrompt: 'Image 13_END: behind' } });
  for (const l of ['Image 13: a', 'Clip 13: b', 'Image 12A without colon', 'VFX of the storm: rain', 'Image 0A: x']) assert.equal(specialSceneLine(l), null, l);

  const clip = { clipNumber: 12, timeRange: '01:28 - 01:36', imagePrompt: 'Image 12A: a', endImagePrompt: 'Image 12B: b', videoPrompt: '', vfxNote: 'through the glass', ...portal };
  assert.deepEqual(clipSceneLines(clip), ['Image 12A: a', 'Image 12B: b', 'VFX 12 (01:28 - 01:36) [Engine: LAB2_VFX] [Portal: GLASS_PASS]: through the glass']);
  assert.deepEqual(clipSceneLines(clip).map((l) => specialSceneLine(l)!.num), [12, 12, 12]);
  assert.deepEqual(clipSceneLines({ clipNumber: 13, imagePrompt: 'Image 13: a', endImagePrompt: 'Image 13_END: b', videoPrompt: 'Clip 13: c' }), ['Image 13: a', 'Image 13_END: b', 'Clip 13: c']);
  // an ordinary scene and a still plate, as always
  assert.deepEqual(clipSceneLines({ clipNumber: 5, imagePrompt: 'Image 05: a', videoPrompt: 'Clip 05: b' }), ['Image 05: a', 'Clip 05: b']);
  assert.deepEqual(clipSceneLines({ clipNumber: 6, isStaticBroll: true, imagePrompt: 'Image 06: a', videoPrompt: 'Clip 06: old' }), ['Image 06: a']);
  assert.deepEqual(clipSceneLines({ clipNumber: 7, imagePrompt: '', videoPrompt: '', vfxNote: 'left over' }), []);
});
