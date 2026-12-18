// The documentary's length follows the Stage 8 table when it belongs to the voice it has now (Video 35, 12/18/2026).
// Run: npx tsx --test tests/contentDuration.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contentDurationFromTimelineRows } from '../src/utils/smartParsers';

const intro = { text: '[SIN VOZ NARRATIVA — Intro Oficial de Marca (8s)]', start: 0, end: 8 };
const outro = (at: number) => ({ text: '[SIN VOZ NARRATIVA — Outro Oficial de Marca (8s)]', start: at, end: at + 8 });

test("Video 35: the table of the new voice gives 22:47 (the clips' old times said 22:53)", () => {
  const rows = [
    intro,
    { text: '[SIN VOZ NARRATIVA — Clip 1: Escena de apertura del Gancho (8s)]', start: 8, end: 8 },
    { text: '1715, Havana, Cuba.', start: 8, end: 18 },
    { text: 'the coins still washing ashore today. Every story leaves a trace.', start: 1368, end: 1375 },
    outro(1375),
  ];
  assert.equal(contentDurationFromTimelineRows(rows, 1366.95), '22:47');
});

test('a table made from another voice is not used (the clips decide, as before)', () => {
  const rows = [intro, { text: 'Año 1885.', start: 16, end: 26 }, { text: 'fin', start: 800, end: 810 }, outro(810)];
  assert.equal(contentDurationFromTimelineRows(rows, 785), null);
  assert.equal(contentDurationFromTimelineRows([], 785), null);
  assert.equal(contentDurationFromTimelineRows(rows, 0), null);
});

test('Opción A: from Clip 1 (after the Intro) to the end of the voice', () => {
  const rows = [
    intro,
    { text: '[SIN VOZ NARRATIVA — Clip 1: Hook Visual Inicial y Texto en Pantalla (8s)]', start: 8, end: 16 },
    { text: 'Año 1190, París.', start: 16, end: 26 },
    { text: 'fin de la historia', start: 616, end: 626 },
    outro(626),
  ];
  // 610 s of voice from second 16 to 626
  assert.equal(contentDurationFromTimelineRows(rows, 609.8), '10:18');
});

test('Opción B: the Intro after the slogan is inside the narration stretch, not in the voice', () => {
  const rows = [
    { text: '[SIN VOZ NARRATIVA — Clip 1: Hook Visual Inicial y Texto en Pantalla (8s)]', start: 0, end: 8 },
    { text: 'Año 1885. ... Aquí seguimos sus rastros.', start: 8, end: 60 },
    { text: '[SIN VOZ NARRATIVA — Intro Oficial de Marca (8s)]', start: 60, end: 68 },
    { text: 'La historia', start: 68, end: 708 },
    outro(708),
  ];
  // Voice: 52 + 640 = 692 s; the video's content from 0 to 708 holds the Intro too
  assert.equal(contentDurationFromTimelineRows(rows, 692), '11:48');
});
