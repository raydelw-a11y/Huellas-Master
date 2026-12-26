import assert from 'node:assert/strict';
import test from 'node:test';
import { isAnotherClipVideo } from '../src/utils/clipVideoChange';

const at = (s: string) => Date.parse(`${s}-05:00`);
const file = '71_Gemini_Create_photorealistic_image_Broll_4K.mp4';

test('the same file back from iCloud with today\'s date is the same video', () => {
  assert.equal(isAnotherClipVideo({ prevFile: file, freshFile: file, freshTs: at('2026-12-26T07:18:43'), savedAt: at('2026-12-16T21:10:05') }), false);
});

test('a clip made again under the same name is another video', () => {
  assert.equal(isAnotherClipVideo({ prevFile: file, freshFile: file, freshTs: at('2026-12-18T23:40:10'), savedAt: at('2026-12-18T23:40:11') }), true);
});

test('saved a little before the file got its last date (its 4K was still being finished) is another video', () => {
  assert.equal(isAnotherClipVideo({ prevFile: file, freshFile: file, freshTs: at('2026-12-18T23:48:00'), savedAt: at('2026-12-18T23:40:11') }), true);
});

test('another file name is another video, whatever the dates say', () => {
  assert.equal(isAnotherClipVideo({ prevFile: '7_viejo.mp4', freshFile: '7_nuevo.mp4', freshTs: at('2026-12-26T07:18:43'), savedAt: 0 }), true);
});

test('the same name written with its accents in two ways is the same name', () => {
  const n = '69,_esa_misma_fractura_histórica.mp4';
  assert.equal(isAnotherClipVideo({ prevFile: n.normalize('NFC'), freshFile: n.normalize('NFD'), freshTs: at('2026-12-26T07:18:43'), savedAt: 0 }), false);
});

test('no note of when it was saved: the date alone does not throw the cuts away', () => {
  assert.equal(isAnotherClipVideo({ prevFile: file, freshFile: file, freshTs: at('2026-12-26T07:18:43') }), false);
});
