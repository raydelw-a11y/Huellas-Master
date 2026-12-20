// Bespoke per-documentary hook concept order, parser and brief formatter (12/20/2026).
// Run: npx tsx --test tests/hookConcept.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHookConceptOrder,
  formatHookConceptBrief,
  parseHookConceptAnswer,
} from '../src/utils/hookConcept';

test('buildHookConceptOrder produces a single-line prompt with prior anti-repetition and works without clips', () => {
  const prompt = buildHookConceptOrder({
    title: 'Video 36 Anne Bonny and Mary Read',
    era: '1720',
    place: 'Port Royal, Jamaica',
    topic: 'Two women pirates put on trial in Jamaica in 1720 who pleaded their bellies.',
    storyExcerpt: 'On November 28, 1720, the Admiralty Court in Spanish Town tried Anne Bonny and Mary Read.',
    isEnglishDoc: true,
    priorHooks: [
      {
        docTitle: 'Video 35 1715 Treasure Fleet',
        title: 'Recorrido rápido clásico',
        hookType: 'Recorrido cronológico con progresión de años y ráfaga final',
        openingLine: 'In seventeen fifteen, eleven Spanish treasure ships left Havana.',
      },
    ],
  });
  assert.equal(prompt.includes('\n'), false, 'Prompt must stay on one line for Gemini Web input');
  assert.match(prompt, /Anne Bonny and Mary Read/);
  assert.match(prompt, /ALREADY USED IN PREVIOUS DOCUMENTARIES/);
  assert.match(prompt, /Video 35 1715 Treasure Fleet/);
  assert.match(prompt, /natural American English/);
  assert.match(prompt, /"conceptoGancho"/);
  assert.doesNotMatch(prompt, /SCENES OF THE DOCUMENTARY:/);
});

test('buildHookConceptOrder includes scenes catalog when clips exist', () => {
  const prompt = buildHookConceptOrder({
    title: 'Video 36 Anne Bonny and Mary Read',
    isEnglishDoc: false,
    scenes: [
      { clip: 1, image: 'Courtroom in Jamaica 1720', voice: 'En noviembre de 1720.' },
      { clip: 2, still: true, image: 'Old parchment', voice: 'El acta del juicio.' },
    ],
  });
  assert.match(prompt, /SCENES OF THE DOCUMENTARY: #1 IMAGE: Courtroom in Jamaica 1720/);
  assert.match(prompt, /#2 \[STILL\] IMAGE: Old parchment/);
  assert.match(prompt, /neutral Latin American Spanish/);
});

test('parseHookConceptAnswer parses fenced JSON and formatHookConceptBrief renders readable Markdown', () => {
  const raw = [
    '```json',
    JSON.stringify({
      conceptoGancho: {
        title: 'Veredicto en Spanish Town',
        hookType: 'Juicio interrumpido por ráfagas en alta mar',
        whyThisDoc: 'El juicio real de 1720 y la frase de ambas acusadas solo existen en esta historia.',
        visualDevice: 'Cuadro 2.39:1 con acta judicial sobre negro y cortes secos a cubiertas en tormenta.',
        soundAndMusic: 'Silencio casi total con pluma sobre pergamino, golpe seco en el veredicto y cuerdas tensas.',
        customNotes: 'Encabezado de acta del Tribunal del Almirantazgo de 1720 con sello rojo.',
        closingWord: 'PORT ROYAL 1720',
        estimatedSec: 48,
        beats: [
          {
            timeRange: '00:00 - 00:05',
            visual: 'Corte seco a la sala del tribunal en silencio.',
            textOnScreen: 'NOVEMBER 28, 1720 — JAMAICA',
            voiceLine: 'Two prisoners stood before an English Admiralty court.',
            sound: 'Pluma rasgando papel, sin música.',
            clips: [1, 4],
          },
        ],
      },
    }),
    '```',
  ].join('\n');

  const concept = parseHookConceptAnswer(raw);
  assert.ok(concept);
  assert.equal(concept.title, 'Veredicto en Spanish Town');
  assert.equal(concept.estimatedSec, 48);
  assert.equal(concept.beats.length, 1);
  assert.deepEqual(concept.beats[0].clips, [1, 4]);

  const brief = formatHookConceptBrief(concept, 'Video 36 Anne Bonny and Mary Read', 'doc-1797699974934-35rs');
  assert.match(brief, /# Concepto único de gancho — Video 36 Anne Bonny and Mary Read/);
  assert.match(brief, /Veredicto en Spanish Town/);
  assert.match(brief, /\[Clips: 1, 4\]/);
  assert.match(brief, /Two prisoners stood before an English Admiralty court/);
});
