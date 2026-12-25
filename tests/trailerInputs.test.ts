// What a trailer's montage leaves written (trabajo/orden.json) and what the change of its cover reads back from it.
// Run: npx tsx --test tests/trailerInputs.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TRAILER_INPUT_THREADS, trailerInputsOf } from '../server/viralTrailer';

const before = [
  '-y', '-progress', 'pipe:1',
  '-ss', '3.250', '-t', '1.850', '-i', '/clips/12.mp4',
  '-ss', '0.000', '-t', '2.250', '-i', '/clips/-t.mp4',
  '-loop', '1', '-framerate', '60', '-t', '62.200', '-i', '/trabajo/logo.png',
  '-i', '/trabajo/voz.wav', '-i', '/trabajo/musica.wav',
  '-filter_complex_script', '/trabajo/grafo.txt', '-map', '[vout]', '-t', '62', '/salida.mp4',
];
const withThreads = before.flatMap((a) => (a === '-i' ? ['-threads', String(TRAILER_INPUT_THREADS), a] : a === 'pipe:1' ? [a, '-filter_complex_threads', '2'] : [a]));

test('the inputs of a trailer are read the same with its threads written and without them', () => {
  const inputs = [
    { file: '/clips/12.mp4', ss: 3.25, t: 1.85 },
    { file: '/clips/-t.mp4', ss: 0, t: 2.25 },
    { file: '/trabajo/logo.png', ss: NaN, t: 62.2 },
    { file: '/trabajo/voz.wav', ss: NaN, t: NaN },
    { file: '/trabajo/musica.wav', ss: NaN, t: NaN },
  ];
  assert.deepEqual(trailerInputsOf(before), inputs);
  assert.deepEqual(trailerInputsOf(withThreads), inputs);
  assert.deepEqual(trailerInputsOf([]), []);
});
