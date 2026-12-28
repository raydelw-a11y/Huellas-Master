// Gemini on a short's script before its voice, and on its finished video (12/28/2026).
// Run: npx tsx --test tests/shortChecks.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScriptCheck, reviewOfThisVideo, scriptCheckPrompt, scriptMark } from '../server/shortChecks';

const script = { title: 'La isla', titleEn: 'The island', lines: [{ text: 'Una isla  estalla en 1883.', en: { text: 'An island explodes in 1883.' } }, { text: 'Nadie lo creyó.' }] };

test('the verdict belongs to the words: spaces do not count, any word in either language does', () => {
  const m = scriptMark(script);
  assert.equal(scriptMark({ ...script, lines: [{ ...script.lines[0], text: 'Una isla estalla en 1883. ' }, script.lines[1]] }), m);
  assert.notEqual(scriptMark({ ...script, lines: [{ ...script.lines[0], text: 'Una isla estalla en 1884.' }, script.lines[1]] }), m);
  assert.notEqual(scriptMark({ ...script, lines: [{ ...script.lines[0], en: { text: 'An island explodes in 1884.' } }, script.lines[1]] }), m);
  assert.notEqual(scriptMark({ ...script, title: 'Otra' }), m);
});

test('the question carries every sentence and what the documentary says', () => {
  const q = scriptCheckPrompt(script, { docTitle: 'Krakatoa', narration: 'El 27 de agosto de 1883…' });
  assert.match(q, /Frase 1: Una isla estalla en 1883\. \/ EN: An island explodes/);
  assert.match(q, /Frase 2: Nadie lo creyó\.\n/);
  assert.match(q, /El 27 de agosto de 1883/);
  assert.doesNotMatch(scriptCheckPrompt({ lines: [{ text: 'Hola.' }] }, { docTitle: 'x', narration: '' }), /inglés/);
});

test('the answer: its last verdict, its notes, and nothing when it gives none', () => {
  const r = parseScriptCheck('Frase 1: fue en 1883, no en 1893.\n**RESUMEN:** Un año equivocado.\n**VEREDICTO:** ❌');
  assert.deepEqual(r, { verdict: 'bad', summary: 'Un año equivocado.', notes: ['Frase 1: fue en 1883, no en 1893.'] });
  assert.equal(parseScriptCheck('RESUMEN: bien\nVEREDICTO: ⚠️')?.verdict, 'warn');
  assert.equal(parseScriptCheck('RESUMEN: bien\nVEREDICTO: ✅')?.verdict, 'ok');
  assert.equal(parseScriptCheck('Todo correcto ✅'), null);
  // (the instructions read back are not an answer)
  assert.equal(parseScriptCheck('VEREDICTO: pendiente'), null);
});

test('the review of the video is only of the file it saw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-video-visto-'));
  const file = path.join(dir, 'a.mp4');
  fs.writeFileSync(file, 'x');
  const now = Date.now();
  fs.utimesSync(file, new Date(now - 60_000), new Date(now - 60_000));
  const r: any = { file: 'a.mp4', at: now, tookMs: 30_000 };
  assert.equal(reviewOfThisVideo(r, file), r);
  assert.equal(reviewOfThisVideo({ ...r, file: 'b.mp4' }, file), null);
  // mounted again while Gemini was looking at the one before
  assert.equal(reviewOfThisVideo({ ...r, tookMs: 90_000 }, file), null);
  assert.equal(reviewOfThisVideo(r, path.join(dir, 'no.mp4')), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
