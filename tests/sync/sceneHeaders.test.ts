import test from 'node:test';
import assert from 'node:assert/strict';
import { authoredSceneNumbers, clipLineSceneNumber, imageLineSceneNumber } from '../../server/sceneHeaders.ts';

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
