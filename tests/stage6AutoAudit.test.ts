import assert from 'node:assert/strict';
import test from 'node:test';
import { auditStage6Prompts, detectRedundantPromptScenes } from '../src/utils/shotCatalogue';
import { parseResearchScreenQuotes } from '../src/utils/docGraphics';
import {
  detectPromptSceneHasHumanSubjects,
  sanitizeImagePromptForFlowSafety,
} from '../src/utils/smartParsers';

test('auditStage6Prompts reports total clips, people vs no-people, B-Rolls, scale model (maqueta), real archive status, and contradictions', () => {
  const clips = [
    {
      clipNumber: 1,
      imagePrompt:
        'Image 01: Create an image in 16-9 horizontal aspect ratio showing a 36-year-old captain and 3 sailors standing on a sunlit wooden sloop deck, portrayed by anonymous mature adult historical reenactment actors in authentic period costume, cinematic documentary realism. fix the name to Inicial_01_create_an_image_in_16_9',
      videoPrompt:
        'Clip 01: Generate a video in 16-9 horizontal aspect ratio across 6 seconds showing the captain and sailors standing on deck.',
    },
    {
      clipNumber: 2,
      imagePrompt:
        'Image 02: Create an image in 16-9 horizontal aspect ratio showing a quiet limestone coastline under moonlight with zero people present, cinematic documentary realism. fix the name to Inicial_02_create_an_image_in_16_9',
      videoPrompt:
        'Clip 02: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing moonlit waves with zero people present.',
    },
    {
      clipNumber: 3,
      isStaticBroll: true,
      brollOrigin: 'archive',
      archiveStatus: 'found',
      archiveSearchTerms: ['Treaty of Utrecht 1713 engraving'],
      archiveImage: { title: 'Treaty of Utrecht 1713' },
      imagePrompt:
        'Image 03: Create an image in 16-9 horizontal aspect ratio structured as a completely still archival documentary B-roll plate showing parchment treaties with crimson seals, zero live people. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to Broll_03_create_an_image_in_16_9',
      videoPrompt: '',
    },
    {
      clipNumber: 4,
      isStaticBroll: true,
      archiveStatus: 'error',
      archiveSearchTerms: ['Nassau Bahamas harbor map 1720'],
      imagePrompt:
        'Image 04: Create an image in 16-9 horizontal aspect ratio structured as a completely still archival documentary B-roll plate showing an antique coastal map of Nassau, empty desk, zero live people. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to Broll_04_create_an_image_in_16_9',
      videoPrompt: '',
    },
    {
      clipNumber: 5,
      isStaticBroll: true,
      archiveStatus: 'pending',
      archiveSearchTerms: ['Havana harbor 1718 map'],
      imagePrompt:
        'Image 05: Create an image in 16-9 horizontal aspect ratio structured as a completely still archival documentary B-roll plate showing an antique brass sextant over a chart, empty room, zero live people. [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to Broll_05_create_an_image_in_16_9',
      videoPrompt: '',
    },
    {
      clipNumber: 6,
      imagePrompt:
        'Image 06: Create an image in 16-9 horizontal aspect ratio a hand-built museum-grade 1718 maritime scale model diorama on oiled walnut depicting a turquoise Bahamian harbor and miniature wooden ships, empty diorama, portrayed by anonymous mature adult historical reenactment actors in authentic period costume, cinematic documentary realism. fix the name to Inicial_06_create_an_image_in_16_9',
      videoPrompt:
        'Clip 06: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in over the static maritime scale model diorama with zero people present.',
    },
    {
      clipNumber: 7,
      imagePrompt:
        'Image 07: Create an image in 16-9 horizontal aspect ratio on a barren sandy harbor spit showing coiled hemp ropes beneath empty timber gallows crossbeams, empty shore, with no people present. fix the name to Inicial_07_create_an_image_in_16_9',
      videoPrompt:
        'Clip 07: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing coiled ropes on the barren harbor spit with zero people present.',
    },
  ];

  const report = auditStage6Prompts(clips, {
    totalDocSec: 600,
    previousTags: {
      support: [{ num: 6, type: 'SCALE_MODEL', era: 1718 }],
      archive: [{ num: 3, key: 'COPPER_ENGRAVING', era: 1713 }],
    },
    classifyVideoClipHasPeople: (c) => c.clipNumber === 1,
  });

  assert.equal(report.totalClips, 7);
  assert.equal(report.authoredClips, 7);
  assert.equal(report.isComplete, true);
  assert.equal(report.videoClipsCount, 4);
  assert.equal(report.withPeopleCount, 1);
  assert.equal(report.withoutPeopleVideoCount, 3);
  assert.equal(report.brollCount, 3);
  assert.equal(report.brollArchiveActiveCount, 1);
  assert.equal(report.brollAiCount, 2);
  assert.equal(report.totalWithoutPeopleCount, 6);
  assert.equal(report.hasScaleModel, true);
  assert.deepEqual(report.scaleModelClips, [6]);
  assert.equal(report.realArchive.total, 3);
  assert.deepEqual(report.realArchive.found, [3]);
  assert.deepEqual(report.realArchive.error, [4]);
  assert.deepEqual(report.realArchive.pending, [5]);
  assert.deepEqual(report.emptyWithActorsClips, [6]);
  assert.equal(report.policyRiskClips.length, 1);
  assert.equal(report.policyRiskClips[0].num, 7);
  assert.ok(report.policyRiskClips[0].terms.includes('gallows'));
  assert.match(report.summaryLine, /7\/7 clips/);
  assert.match(report.summaryLine, /Maqueta ✅/);
});

test('detectRedundantPromptScenes flags adjacent & global duplicate visual setups without false positives from Flow boilerplate', () => {
  const filler = [
    'Image 01: Create an image in 16-9 horizontal aspect ratio showing a brass astrolabe beside candlewax on oak, cinematic documentary realism, 8k resolution, sharp focus, no text.',
    'Image 02: Create an image in 16-9 horizontal aspect ratio showing red terracotta rooftops in Seville under midday heat, cinematic documentary realism, 8k resolution, sharp focus, no text.',
    'Image 03: Create an image in 16-9 horizontal aspect ratio showing iron cannonballs stacked in a mossy fortress bastion, cinematic documentary realism, 8k resolution, sharp focus, no text.',
    'Image 04: Create an image in 16-9 horizontal aspect ratio showing a foggy London printing press with lead type trays, cinematic documentary realism, 8k resolution, sharp focus, no text.',
    'Image 05: Create an image in 16-9 horizontal aspect ratio showing coral limestone cliffs along western Jamaica shoreline at twilight with palm silhouettes, cinematic documentary realism, 8k resolution, sharp focus, no text.',
    'Image 06: Create an image in 16-9 horizontal aspect ratio showing coral limestone cliffs along western Jamaica shoreline at twilight with palm silhouettes and dark swells, cinematic documentary realism, 8k resolution, sharp focus, no text.',
    'Image 07: Create an image in 16-9 horizontal aspect ratio showing cured tobacco bundles, burlap pimento sacks, and six captives seated on a schooner cargo deck, cinematic documentary realism, 8k resolution, sharp focus, no text.',
    'Image 25: Create an image in 16-9 horizontal aspect ratio showing rolled cured tobacco bundles, burlap pimento sacks, and six captives seated on a coastal schooner deck, cinematic documentary realism, 8k resolution, sharp focus, no text.',
  ];
  const clips = filler.map((imagePrompt) => {
    const num = Number((imagePrompt.match(/Image\s+(\d+)/) || [])[1]);
    return { clipNumber: num, imagePrompt };
  });

  const pairs = detectRedundantPromptScenes(clips);
  const near56 = pairs.find((p) => p.clipA === 5 && p.clipB === 6);
  const global725 = pairs.find((p) => p.clipA === 7 && p.clipB === 25);
  const false12 = pairs.find((p) => p.clipA === 1 && p.clipB === 2);

  assert.ok(near56, 'Expected adjacent duplicate pair 5<->6');
  assert.equal(near56.kind, 'near');
  assert.ok(global725, 'Expected global duplicate pair 7<->25');
  assert.equal(global725.kind, 'global');
  assert.equal(false12, undefined, 'Unrelated clips sharing only Flow boilerplate must not be flagged');
});

test('smartParsers no longer injects actor clauses on empty dioramas, merchant vessels, or clerk desks', () => {
  const dioramaRaw =
    'Image 117: Create an image of a hand-built museum-grade 1718 maritime scale model diorama depicting miniature crumbling fort walls and 4 merchant vessels entering a harbor, deep focus, empty diorama, no text.';
  const cleanedDiorama = sanitizeImagePromptForFlowSafety(dioramaRaw, undefined, undefined, {
    clipNumber: 117,
  });
  assert.doesNotMatch(cleanedDiorama, /portrayed by anonymous mature adult/i);
  assert.match(cleanedDiorama, /with zero people present/i);

  const clerkDeskRaw =
    "Image 39: Create an image showing the clerk's oak writing surface holding a folded parchment indictment and goose-quill pen, strictly empty archival documentary plate with zero live people and zero readable text.";
  const cleanedDesk = sanitizeImagePromptForFlowSafety(clerkDeskRaw, undefined, undefined, {
    clipNumber: 39,
    isStaticBroll: true,
  });
  assert.doesNotMatch(cleanedDesk, /portrayed by anonymous mature adult/i);

  assert.equal(
    detectPromptSceneHasHumanSubjects(
      'a dramatic 1720 sea engagement where a larger wooden merchant sloop fires toward a coastal sloop, empty decks with zero visible people'
    ),
    false
  );
  assert.equal(
    detectPromptSceneHasHumanSubjects(
      'a 36-year-old pirate captain standing beside 3 male sailors on a wooden sloop deck'
    ),
    true
  );
});

test('parseResearchScreenQuotes collects both primary CITAS PARA PANTALLA and expansion NUEVAS CITAS PARA PANTALLA blocks without duplicates', () => {
  const research = `
7. CITAS PARA PANTALLA
1. «wore men's jackets, and long trousers» — Dorothy Thomas, The Tryals, 1721 [12].
2. «quick with Child» — Court transcript, 1721 [13].

8. REFERENCIAS
[12] Example ref.

3. NUEVAS CITAS PARA PANTALLA:
1. «embraced this trip of privateering round the world» — Woodes Rogers, 1712 [32].
2. «wore men's jackets, and long trousers» — Dorothy Thomas, The Tryals, 1721 [12].
3. «Three hundred Pounds, of Current Money of Jamaica» — Indictment, 1721 [46].

4. REFERENCIAS ADICIONALES:
[32] Example ref.
`;
  const quotes = parseResearchScreenQuotes(research);
  assert.equal(quotes.length, 4);
  assert.deepEqual(
    quotes.map((q) => q.quote),
    [
      "wore men's jackets, and long trousers",
      'quick with Child',
      'embraced this trip of privateering round the world',
      'Three hundred Pounds, of Current Money of Jamaica',
    ]
  );
});
