// The JSON inside an answer of Gemini web (12/25/2026).
// Run: npx tsx --test tests/geminiJson.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { jsonInAnswer } from '../src/utils/geminiJson';
import { readCommentReplies } from '../server/commentReplies';
import { parseHookConceptAnswer } from '../src/utils/hookConcept';
import { parseDocGraphicsDesignAnswer } from '../src/utils/docGraphicsDesign';

const REAL = fs.readFileSync(new URL('./fixtures/gemini-json-viewer-answer.md', import.meta.url), 'utf8');

/** A JSON as Gemini web's viewer leaves it: its tree (as in the real answer) and then the JSON twice. */
function viewer(value: unknown): string {
  const tree = (v: any): string => {
    if (Array.isArray(v)) return `[\n${v.map((x, i) => `${i}: ${tree(x)}`).join('\n')}`;
    if (v && typeof v === 'object') return `{\n${Object.entries(v).map(([k, x]) => `${k}: ${tree(x)}`).join('\n')}`;
    return JSON.stringify(v);
  };
  const json = JSON.stringify(value, null, 2);
  return `JSON\n${tree(value)}\n${json}\n${json}\n`;
}

test('the real answer of 12/25 (the tree and the JSON twice) gives its reply', () => {
  assert.match(REAL, /^JSON\n\{\nreplies: \[\n0: \{\nauthor: /);
  const replies = readCommentReplies(REAL);
  assert.equal(replies?.length, 1);
  assert.equal(replies![0].author, '@prueba_interna');
  assert.match(replies![0].replyConcise, /^Navegar por separado .* llegara a puerto\.$/);
  assert.match(replies![0].replyAlternative, /\?$/);
  assert.match(replies![0].historicalContextNote, /^Referencia al asalto/);
});

test('the made-up viewer is the real one', () => {
  const said = jsonInAnswer(REAL, (v) => Array.isArray(v.replies));
  assert.equal(viewer(said).trim(), REAL.trim());
});

test('every reader of a JSON answer takes it out of the viewer, fenced, bare or with a sentence around it', () => {
  const concept = { conceptoGancho: { title: 'La marea', hookType: 'Cuenta atrás', beats: [{ timeRange: '0-5', visual: 'El {muelle} [vacío]', clips: [1, 2] }] } };
  const design = { design: { posterFont: 'Anton', textFont: 'Georgia', accent: '#AA2211', paper: '#F0E6D2', reason: 'Dice "sal" y } suelta' } };
  const trailer = { trailer: { slot: 2, template: 'timeline', lines: [{ year: '1325', text: 'Un islote.', clips: [3, 4] }] } };
  const gancho = { gancho: { lines: [{ text: 'Una noche.', display: 'UNA NOCHE', clips: [1, 2, 3] }] } };
  const clips = { clips: [{ title: 'UNO', segments: [{ start: 1, end: 20 }] }, { title: 'DOS', segments: [] }], graphicsText: { a: 'b' } };
  const route = { points: [{ x: 120, y: 340 }, { x: 800, y: 410 }], travel: 'sea' };
  const wraps: Array<[string, (v: unknown) => string]> = [
    ['viewer', viewer],
    ['bare', (v) => JSON.stringify(v)],
    ['fenced', (v) => '```json\n' + JSON.stringify(v, null, 2) + '\n```'],
    ['a sentence around it', (v) => `Aquí está:\n${JSON.stringify(v)}\nDime si quieres otra.`],
    ['a sentence with braces after it', (v) => `${JSON.stringify(v)}\nUsa {title} como quieras.`],
    ['a comma left behind', (v) => JSON.stringify(v).replace(/\]\}$/, ',]}').replace(/\}$/, ',}')],
  ];
  for (const [how, wrap] of wraps) {
    assert.equal(parseHookConceptAnswer(wrap(concept))?.title, 'La marea', how);
    assert.equal(parseHookConceptAnswer(wrap(concept))?.beats[0].visual, 'El {muelle} [vacío]', how);
    assert.equal(parseDocGraphicsDesignAnswer(wrap(design))?.accent, '#AA2211', how);
    assert.equal(parseDocGraphicsDesignAnswer(wrap(design))?.reason, 'Dice "sal" y } suelta', how);
    assert.deepEqual(jsonInAnswer(wrap(trailer), (v) => Boolean(v.trailer)), trailer, how);
    assert.deepEqual(jsonInAnswer(wrap(gancho), (v) => Boolean(v.gancho)), gancho, how);
    assert.deepEqual(jsonInAnswer(wrap(clips), (v) => Array.isArray(v.clips)), clips, how);
    assert.deepEqual(jsonInAnswer(wrap(route), (v) => Array.isArray(v.points)), route, how);
  }
});

test('a cut answer is not taken for a whole one, and one without JSON gives nothing', () => {
  const clips = JSON.stringify({ clips: [{ title: 'UNO', style: { a: 1 }, segments: [{ start: 1 }] }, { title: 'DOS' }] });
  assert.equal(jsonInAnswer(clips.slice(0, -14), (v) => Array.isArray(v.clips)), null);
  const concept = JSON.stringify({ conceptoGancho: { title: 'La marea', beats: [{ timeRange: '0-5', visual: 'El muelle' }], closingWord: 'SAL' } });
  assert.throws(() => parseHookConceptAnswer(concept.slice(0, -12)), /no se pudo leer/);
  assert.equal(parseHookConceptAnswer('No puedo ayudarte con eso.'), null);
  assert.equal(jsonInAnswer('', () => true), null);
  assert.equal(readCommentReplies('Lo siento, [no] {puedo}.'), null);
  // cut, with a «[]» somebody wrote in a comment: it is not «no comments»
  assert.equal(readCommentReplies('{"replies":[{"commentText":"¿y esto []?","replyConcise":"Sí'), null);
  assert.deepEqual(readCommentReplies('{"replies": []}'), []);
});

test('straight quotes only when the answer cannot be read as it came', () => {
  assert.deepEqual(jsonInAnswer('{"a":"dijo “sal” y se fue"}', () => true), { a: 'dijo “sal” y se fue' });
  assert.deepEqual(jsonInAnswer('{“a”:“sal”}', () => true), { a: 'sal' });
});

test('a long list in the viewer is read at once', () => {
  const many = { clips: Array.from({ length: 60 }, (_, i) => ({ title: `CLIP ${i}`, text: 'x'.repeat(2000), segments: [{ start: i, end: i + 20 }] })) };
  const t0 = Date.now();
  assert.equal(jsonInAnswer(viewer(many), (v) => Array.isArray(v.clips)).clips.length, 60);
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  // … and braces that never close are given up
  const t1 = Date.now();
  assert.equal(jsonInAnswer('[1 '.repeat(130_000), () => true), null);
  assert.ok(Date.now() - t1 < 10_000, `${Date.now() - t1} ms`);
});
