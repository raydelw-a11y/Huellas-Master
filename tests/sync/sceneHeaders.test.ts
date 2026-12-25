import test from 'node:test';
import assert from 'node:assert/strict';
import { authoredSceneNumbers, clipLineSceneNumber, clipSceneLines, imageLineSceneNumber, sceneLine, specialSceneLine } from '../../server/sceneHeaders.ts';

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

test('12/24: a line as it was pasted (bullet, bold, a time after the tags, another name for the ending picture) says the same', () => {
  for (const [pasted, line] of [
    ['Image 13_END [Frames: START_END] (01:36 - 01:44): b', 'Image 13_END [Frames: START_END] (01:36 - 01:44): b'],
    ['Image 13-END [Frames: START_END] [Turn: HALF]: b', 'Image 13_END [Frames: START_END] [Turn: HALF]: b'],
    ['Image 13 END [Turn: HALF]: b', 'Image 13_END [Turn: HALF]: b'],
    ['Imagen [013]_END: b', 'Image 013_END: b'],
    ['Image [13_END]: b', 'Image 13_END: b'],
    ['- Image 13_END: b', 'Image 13_END: b'],
    ['3. **Image 13_END** [Model: Veo 3.1 - Lite [Lower Priority]]: b', 'Image 13_END [Model: Veo 3.1 - Lite [Lower Priority]]: b'],
    ['Final 13 [Frames: START_END]: b', 'Image 13_END [Frames: START_END]: b'],
    ['Final 13: Create an image of b', 'Image 13_END: Create an image of b'],
    ['Image 13-END - Create an image of b', 'Image 13_END: Create an image of b'],
  ]) {
    assert.equal(sceneLine(pasted), line, pasted);
    assert.deepEqual(specialSceneLine(line), { num: 13, fields: { endImagePrompt: line } }, pasted);
    assert.equal(imageLineSceneNumber(line), 0, pasted);
  }
  assert.deepEqual(specialSceneLine(sceneLine(`• **Image 12A** ${TAGS}: a`)), specialSceneLine(`Image 12A ${TAGS}: a`));
  for (const l of ['Image 12-B', 'Image 12 B', 'Image [12]-B', '**Image 12-B**']) assert.deepEqual(specialSceneLine(sceneLine(`${l} ${TAGS}: b`)), specialSceneLine(`Image 12B ${TAGS}: b`), l);
  assert.equal(specialSceneLine(sceneLine('**VFX 12** [Engine: LAB2_VFX] (01:28 - 01:36): c'))!.fields.vfxNote, 'c');
  for (const l of ['- Image 13: a', '**Image 13**: a', '**Image 13:** a', 'Image13: a', 'Image 13 - a']) assert.equal(imageLineSceneNumber(sceneLine(l)), 13, l);
  for (const l of ['* Clip 13: a', '**Clip 13** (01:36 - 01:44): a', 'Clip 13 [Turn: HALF] [Model: Veo 3.1 - Lite [Lower Priority]]: a']) assert.equal(clipLineSceneNumber(sceneLine(l)), 13, l);
  assert.deepEqual([...authoredSceneNumbers('**Image 13**: a\n\n• **Clip 14** (01:44 - 01:52): b\n\nImage 15 END [Frames: START_END] (01:52 - 02:00): c\n\nImage [16]_END: d')], [13, 14, 15, 16]);
  // a normal line stays byte for byte; and what is not a picture is not one
  for (const l of ['Image 13: Create an image of a - b', 'Clip 13 (01:36 - 01:44): b [Duration: 8s] fix the name', 'Image 13 - A wide shot: b', 'Image 13 - End of the day: b']) assert.equal(sceneLine(`  ${l}`), l);
  for (const l of ['Final 13: the last note', 'Final cut: Create an image', 'Image 13 ENDS here: b', '- The end of Image 13: b']) assert.equal(specialSceneLine(sceneLine(l)), null, l);
});

test('12/25: a tag that lost its last bracket is still read and counted', () => {
  const open = '[Model: Veo 3.1 - Lite [Lower Priority]';
  assert.equal(clipLineSceneNumber(sceneLine(`Clip 13 (01:36 - 01:44) ${open} [Duration: 8s]: a`)), 13);
  assert.equal(imageLineSceneNumber(sceneLine(`Image 13 ${open}: a`)), 13);
  assert.equal(specialSceneLine(sceneLine(`VFX 13 [Engine: LAB2_VFX] ${open}: a`))!.fields.vfxNote, 'a');
  assert.deepEqual([...authoredSceneNumbers(`Image 13 ${open}: a\n\nClip 14 ${open} [Duration: 8s]: b\n\nImage 15_END [Frames: START_END] ${open}: c`)], [13, 14, 15]);
});

test('12/25: a header with many odd tags and no separator is given up at once (the server reads it at every merge)', () => {
  // (processor time, not the clock: the Mac may be busy with something else)
  const spent = (run: () => void) => {
    const from = process.cpuUsage();
    run();
    const used = process.cpuUsage(from);
    return (used.user + used.system) / 1000;
  };
  // the two ways of reading «a tag with another inside» fit each of these groups: with no limit, twice the time for each one more
  for (const group of ['[a [b] [c [d]] ', '[a [b] (x] (y) ']) {
    const bad = `Image 13 ${group.repeat(24)}x`;
    const ms = spent(() => {
      assert.equal(imageLineSceneNumber(bad), 0);
      assert.equal(clipLineSceneNumber(bad.replace('Image', 'Clip')), 0);
      assert.deepEqual([...authoredSceneNumbers(`Image 12: a\n${bad}\nImage 14: b`)], [12, 14]);
    });
    assert.ok(ms < 1000, `${group}: ${Math.round(ms)} ms`);
  }
  // twelve notes and tags are still a header (a portal plate has seven); thirteen are not
  const tags = (n: number) => Array.from({ length: n }, (_, i) => `[T${i}: x]`).join(' ');
  assert.equal(imageLineSceneNumber(`Image 13 ${tags(12)}: a`), 13);
  assert.equal(imageLineSceneNumber(`Image 13 ${tags(13)}: a`), 0);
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
