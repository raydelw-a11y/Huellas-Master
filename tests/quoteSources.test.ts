// The sources of the quotes on screen, with their links, at the end of the YouTube description (12/18/2026).
// Run: npx tsx --test tests/quoteSources.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQuoteSourcesBlock, researchReferenceLinks } from '../src/utils/quoteSources';
import { withArchiveCredits } from '../src/utils/archiveImages';

const research = `7. CITAS PARA PANTALLA:
1. «The sun disappeared and the wind increased in velocity.» — Captain of the Urca de Lima, Deposition, 1715 [1].
2. «La flota zarpó sin escolta.» — Juan de Ubilla, Carta al rey, 1715 [3][4].
8. REFERENCIAS:
[1] National Park Service, «The Spanish Treasure Fleets», 2006. https://www.nps.gov/a/fleet.pdf
[3] Archivo General de Indias, «Carta», 1715.
[4] PARES, «Carta de Ubilla», 1715. https://pares.mcu.es/x?id=9.`;

test('the reference list gives each [n] its link', () => {
  const links = researchReferenceLinks(research);
  assert.equal(links.get(1), 'https://www.nps.gov/a/fleet.pdf');
  assert.equal(links.get(3), undefined);
  assert.equal(links.get(4), 'https://pares.mcu.es/x?id=9');
});

test('one line per source of the quotes on screen, in order, with its link', () => {
  const graphics = [
    { kind: 'quote_card', quote: 'La flota zarpó sin escolta.', source: 'Juan de Ubilla, Carta al rey, 1715', startSec: 90 },
    { kind: 'date_card', line1: '1715', startSec: 10 },
    { kind: 'quote_card', quote: 'The sun disappeared and the wind increased in velocity.', source: 'Source: Captain of the Urca de Lima, Deposition, 1715', startSec: 40 },
    { kind: 'quote_card', quote: 'Otra cita sin referencia.', source: 'Autor, 1700', startSec: 120 },
  ];
  assert.equal(
    buildQuoteSourcesBlock(graphics, research, 'en'),
    'Quote sources:\n• Captain of the Urca de Lima, Deposition, 1715 — https://www.nps.gov/a/fleet.pdf\n• Juan de Ubilla, Carta al rey, 1715 — https://pares.mcu.es/x?id=9\n• Autor, 1700'
  );
  assert.equal(buildQuoteSourcesBlock([], research, 'es'), '');
});

test('the description keeps one copy of each block, refreshed', () => {
  const block = 'Imágenes de archivo:\n• Foto — https://a\n\nFuentes de las citas:\n• Autor — https://b';
  const once = withArchiveCredits('Descripción.\n\n#Hashtag', block);
  assert.equal(once, `Descripción.\n\n#Hashtag\n\n${block}`);
  assert.equal(withArchiveCredits(once, block), once);
  assert.equal(withArchiveCredits(once, 'Fuentes de las citas:\n• Otro — https://c'), 'Descripción.\n\n#Hashtag\n\nFuentes de las citas:\n• Otro — https://c');
});
