// Hashtags: 3 everywhere since 12/18/2026 (YouTube and Facebook descriptions, Viral Clips, trailers), with the
// channel hashtag first in the YouTube and Facebook descriptions, and nothing already saved cut down.
// Run: npx tsx --test tests/hashtags.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HASHTAG_COUNT, SAVED_HASHTAG_MAX, channelHashtagFirst, limitHashtags } from '../src/utils/hashtags';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
const tagsOf = (line: string) => line.match(/#[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+/g) || [];
const lastLine = (t: string) => t.split('\n').pop() || '';

test('3 hashtags, 5 only for what was already saved', () => {
  assert.equal(HASHTAG_COUNT, 3);
  assert.equal(SAVED_HASHTAG_MAX, 5);
});

test('YouTube/Facebook: #DocumentalEnEspañol first and exactly 3', () => {
  const out = channelHashtagFirst('Texto\n⠀\n#HistoriaReal #NuevaYork #DocumentalEnEspañol #Rascacielos #GranDepresion');
  assert.deepEqual(tagsOf(lastLine(out)), ['#DocumentalEnEspañol', '#HistoriaReal', '#NuevaYork']);
  assert.ok(out.startsWith('Texto\n⠀\n'), 'the rest of the description is untouched');
});

test('YouTube/Facebook: the channel hashtag is added when Gemini left it out, generic ones and repeats dropped', () => {
  const out = channelHashtagFirst('Texto\n#DocumentalHistorico #NuevaYork #NuevaYork #Obreros1930');
  assert.deepEqual(tagsOf(lastLine(out)), ['#DocumentalEnEspañol', '#NuevaYork', '#Obreros1930']);
  assert.deepEqual(tagsOf(lastLine(channelHashtagFirst('Texto\n#DocumentalEnEspanol #A #B'))), ['#DocumentalEnEspañol', '#A', '#B']);
});

test('English documentaries: #HistoryDocumentary first and exactly 3', () => {
  const out = channelHashtagFirst('Body\n#WorldHistory #NewYork #HistoryDocumentary #Skyscrapers', true);
  assert.deepEqual(tagsOf(lastLine(out)), ['#HistoryDocumentary', '#WorldHistory', '#NewYork']);
});

test('a description without a line of hashtags comes back unchanged', () => {
  assert.equal(channelHashtagFirst('Sin hashtags'), 'Sin hashtags');
  assert.equal(channelHashtagFirst(''), '');
});

test('Viral Clips and trailers: new ones keep 3, saved ones keep their 5', () => {
  const five = '#Uno #Dos #Tres #Cuatro #Cinco';
  assert.equal(limitHashtags(five), '#Uno #Dos #Tres');
  assert.equal(limitHashtags(five, SAVED_HASHTAG_MAX), five);
  assert.equal(limitHashtags('Uno, #Dos #dos #Tres'), '#Uno #Dos #Tres');
  const studio = read('src/components/ViralClipsStudio.tsx');
  // Lists loaded from what is saved are never cut below 5
  assert.equal(studio.split("limitHashtags(c?.hashtags || '', VIRAL_HASHTAG_SAVED_MAX)").length - 1, 2);
  assert.match(studio, /limitHashtags\(hashtags, VIRAL_HASHTAG_SAVED_MAX\)/);
});

test('every prompt asks for 3 hashtags, never 5', () => {
  const files = [
    'src/utils/cloudSync.ts',
    'src/utils/promptLanguage.ts',
    'src/utils/masterTemplateEn.ts',
    'src/components/ViralClipsStudio.tsx',
    'src/components/PromptGenerator.jsx',
    'server.ts',
  ];
  for (const f of files) {
    const src = read(f);
    assert.doesNotMatch(src, /\b(?:Exactly|EXACTLY|exactly|Exactamente) 5 (?:Spanish |English |two-word )?(?:#CamelCase )?hashtags/, f);
    assert.doesNotMatch(src, /"hashtags" \(EXACTLY 5|#Cuatro #Cinco|#WordFour #WordFive|\b5 (?:hashtags|HASHTAGS|Hashtags)\b/, f);
  }
  const stage9 = read('src/utils/cloudSync.ts');
  assert.equal(stage9.split('The FIRST one MUST be exactly #DocumentalEnEspañol').length - 1, 3, 'YouTube and Facebook prompts');
  assert.match(read('src/utils/promptLanguage.ts'), /'Exactly 3 Spanish hashtags in #CamelCase', 'Exactly 3 English hashtags in #CamelCase'/);
  assert.match(read('server.ts'), /"hashtags" holds EXACTLY 3 hashtags about this documentary/);
  assert.match(read('src/components/ViralClipsStudio.tsx'), /"hashtags" holds EXACTLY 3 hashtags specific to that clip/);
});
