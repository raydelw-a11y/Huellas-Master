// Tests for Stage 3 (internal Stage 5 / 115) zero-weapons thumbnail rule and 3 A/B test pairs.
// Run: /usr/sbin/taskpolicy -b npx tsx --test tests/thumbnailNoWeaponsAndAbPairs.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  load: (url, context, next) =>
    url.endsWith('.png') ? { format: 'module', source: 'export default ""', shortCircuit: true } : next(url, context),
});

const {
  THUMBNAIL_NO_WEAPONS_SENTENCE,
  cleanAndNormalizeStage5ThumbnailPrompt,
  findThumbnailWeaponMentions,
  proposeWeaponFreeThumbnailPrompt,
  normalizeAbTestPairs,
  proposeThreeAbTestPairs,
} = await import('../src/utils/smartParsers');
const { buildStagePromptText } = await import('../src/utils/cloudSync');

test('cleanAndNormalizeStage5ThumbnailPrompt appends zero-weapons rule exactly once and is idempotent', () => {
  const base =
    'Thumbnail: Create an image in 16:9 horizontal aspect ratio of a historical harbor map on a wooden table lit by daylight.';
  const once16x9 = cleanAndNormalizeStage5ThumbnailPrompt(base, 'HORIZONTAL_16X9', 'EL MAPA PERDIDO', true);
  const twice16x9 = cleanAndNormalizeStage5ThumbnailPrompt(once16x9, 'HORIZONTAL_16X9', 'EL MAPA PERDIDO', true);
  assert.equal(twice16x9.split(THUMBNAIL_NO_WEAPONS_SENTENCE).length - 1, 1);
  assert.equal(once16x9, twice16x9);

  const once9x16 = cleanAndNormalizeStage5ThumbnailPrompt(base, 'VERTICAL_9X16', '', false);
  const twice9x16 = cleanAndNormalizeStage5ThumbnailPrompt(once9x16, 'VERTICAL_9X16', '', false);
  assert.equal(twice9x16.split(THUMBNAIL_NO_WEAPONS_SENTENCE).length - 1, 1);
  assert.equal(once9x16, twice9x16);
});

test('findThumbnailWeaponMentions catches EN/ES weapons and ignores negated bans', () => {
  const clean = cleanAndNormalizeStage5ThumbnailPrompt(
    'Thumbnail: Create an image in 16:9 horizontal aspect ratio of a sailor holding a torn ledger beside a stormy port.',
    'HORIZONTAL_16X9',
    'SIN RASTRO',
    false
  );
  assert.deepEqual(findThumbnailWeaponMentions(clean), []);
  assert.deepEqual(findThumbnailWeaponMentions('Dramatic scene with no weapons, sin armas ni pistolas.'), []);

  const dirtyEn = findThumbnailWeaponMentions(
    `Pirate captain clutching a flintlock pistol and a cutlass on deck. ${THUMBNAIL_NO_WEAPONS_SENTENCE}`
  );
  assert.ok(dirtyEn.includes('flintlock'));
  assert.ok(dirtyEn.includes('pistol'));
  assert.ok(dirtyEn.includes('cutlass'));

  const dirtyEs = findThumbnailWeaponMentions('Retrato con una espada, una pistola y un cañón en el fondo.');
  assert.ok(dirtyEs.includes('espada'));
  assert.ok(dirtyEs.includes('pistola'));
  assert.ok(dirtyEs.includes('cañón'));

  const dirtyBow = findThumbnailWeaponMentions('An archer drawing a longbow at dawn.');
  assert.ok(dirtyBow.includes('longbow'));

  const cleaned = proposeWeaponFreeThumbnailPrompt('A soldier holding a rifle beside a stone gate.');
  assert.deepEqual(findThumbnailWeaponMentions(cleaned), []);
  assert.ok(cleaned.includes(THUMBNAIL_NO_WEAPONS_SENTENCE));

  const cleanedBow = proposeWeaponFreeThumbnailPrompt('An archer drawing a longbow on a cliff.');
  assert.deepEqual(findThumbnailWeaponMentions(cleanedBow), []);

  // Skeptic regressions: quoted titles ignored, positive clause after comma caught, Carcano rifle cleaned cleanly
  assert.deepEqual(
    findThumbnailWeaponMentions('The ship\'s deck at dawn. Overlay: "EL GRAN CAÑÓN"'),
    []
  );
  const keptQuotes = proposeWeaponFreeThumbnailPrompt('A ship at dawn. Overlay: "EL GRAN CAÑÓN"');
  assert.ok(keptQuotes.includes('"EL GRAN CAÑÓN"'));

  const carcano = proposeWeaponFreeThumbnailPrompt('An antique Italian Carcano rifle on a table.');
  assert.deepEqual(findThumbnailWeaponMentions(carcano), []);

  const sneakyPositive = findThumbnailWeaponMentions('No guns, rifles are prominently displayed.');
  assert.ok(sneakyPositive.includes('rifles'));

  // Round 2 Skeptic regressions: unlabelled quotes are NOT exempt; full negative lists stay clean
  const quotedWeapon = findThumbnailWeaponMentions('Show a soldier holding a "rifle"');
  assert.ok(quotedWeapon.includes('rifle'));
  assert.deepEqual(findThumbnailWeaponMentions('No guns, swords, or knives.'), []);
});

test('buildStagePromptText(5) enforces zero weapons without cannon blast and Stage 115 enforces script-proven facts', () => {
  const doc: any = {
    id: 'doc-thumb-test',
    title: 'La ruta perdida',
    topic: 'Expedición marítima de 1720',
    historicalTime: '1720',
    historicalLocation: 'Jamaica',
    voiceoverScript: 'En 1720 un registro desapareció del puerto de Port Royal.',
    promptConfig: { STAGE9_TITLE_THUMBNAIL_OPTIONS: 'A,B,C' },
    thumbnailPsychTriggers: [
      { id: 'A', title: 'Opción A: El registro', description: 'desc', prompt: 'p' },
      { id: 'B', title: 'Opción B: El puerto', description: 'desc', prompt: 'p' },
      { id: 'C', title: 'Opción C: La carta', description: 'desc', prompt: 'p' },
    ],
  };

  const p5 = buildStagePromptText(5, doc);
  assert.match(p5, /ZERO WEAPONS IN THUMBNAILS/i);
  assert.ok(p5.includes(THUMBNAIL_NO_WEAPONS_SENTENCE));
  assert.equal(/cannon blast/i.test(p5), false);
  assert.match(p5, /3 distinct thumbnail \+ title pairs/i);

  const p115 = buildStagePromptText(115, doc);
  assert.match(p115, /ONLY assert facts directly proven by the script/i);
  assert.match(p115, /3 clearly distinct thumbnail \+ title pairs/i);
});

test('normalizeAbTestPairs preserves legacy pairs (including shared titles), ignores malformed & caps at 3', () => {
  const legacyTwo = [
    { option: 'C', title: 'Título C' },
    { option: 'A', title: 'Título A' },
  ];
  assert.deepEqual(normalizeAbTestPairs(legacyTwo, 3), [
    { option: 'A', title: 'Título A' },
    { option: 'C', title: 'Título C' },
  ]);

  const sharedTitleLegacy = [
    { option: 'A', title: 'Mismo título histórico' },
    { option: 'B', title: 'Mismo título histórico' },
  ];
  assert.deepEqual(normalizeAbTestPairs(sharedTitleLegacy, 3), sharedTitleLegacy);

  const messy = [
    { option: 'Z', title: 'Invalido' },
    { option: 'A', title: 'Dos' },
    { option: 'C', title: 'Tres' },
    { option: 'B', title: 'Uno' },
    { option: 'E', title: 'Cuatro' },
  ];
  assert.deepEqual(normalizeAbTestPairs(messy, 3), [
    { option: 'A', title: 'Dos' },
    { option: 'B', title: 'Uno' },
    { option: 'C', title: 'Tres' },
  ]);
  assert.deepEqual(normalizeAbTestPairs(undefined, 3), []);
});

test('proposeThreeAbTestPairs reserves titleByThumb matches FIRST and never swaps titles or drops legacy pairs', () => {
  // B and C have known titles in titleByThumb; A has none.
  // Even though titleOptions lists B's and C's titles first, A must NOT steal B's or C's title!
  const reserved = proposeThreeAbTestPairs({
    capturedOptions: ['A', 'B', 'C'],
    existingPairs: [],
    titleByThumb: {
      B: 'Título para B',
      C: 'Título para C',
    },
    titleOptions: ['Título para B', 'Título para C', 'Título libre para A'],
    maxPairs: 3,
  });
  assert.deepEqual(reserved, [
    { option: 'A', title: 'Título libre para A' },
    { option: 'B', title: 'Título para B' },
    { option: 'C', title: 'Título para C' },
  ]);

  // Existing legacy pairs sharing a title stay untouched while completing the 3rd slot
  const withLegacyDup = proposeThreeAbTestPairs({
    capturedOptions: ['A', 'B', 'C'],
    existingPairs: [
      { option: 'A', title: 'Mismo' },
      { option: 'B', title: 'Mismo' },
    ],
    titleByThumb: { C: 'Título C' },
    titleOptions: ['Extra'],
    maxPairs: 3,
  });
  assert.deepEqual(withLegacyDup, [
    { option: 'A', title: 'Mismo' },
    { option: 'B', title: 'Mismo' },
    { option: 'C', title: 'Título C' },
  ]);
});
