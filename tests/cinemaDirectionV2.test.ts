// CINEMA_DIRECTION_V2 tests: portal plate parser, round-trip build/parse, @Prop_/@Hero_ references,
// dynamic action physics gating, and strict V1 parity when the opt-in flag is off (12/23/2026).
// Run: npx tsx --test tests/cinemaDirectionV2.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import {
  buildRawClipsTextWithHeader,
  detectPromptSceneHasHumanSubjects,
  ensureAntiMutationPhysicsInPrompt,
  isAnonymousRoleReferenceTag,
  isImageOnlyBrollPrompt,
  isLab2PortalPlatePrompt,
  parseClipsFromRawText,
  parseReferencesFromRawText,
  sanitizeVideoClipPromptForFlowSafety,
} from '../src/utils/smartParsers';
import {
  auditStage6Prompts,
  buildShotDirectionClause,
  buildShotDirectionContinuationClause,
  extractShotPlanTags,
  mergeShotPlanTags,
} from '../src/utils/shotCatalogue';
import {
  CINEMA_DIRECTION_V2_KEY,
  isCinemaDirectionV2Doc,
  type DocumentaryProject,
} from '../src/types';

register('./sync/assetStubHooks.mjs', import.meta.url);
const { buildStagePromptText } = await import('../src/utils/cloudSync');

test('parseClipsFromRawText reads Lab 2.0 portal scenes (Image NNA + Image NNB + VFX NN) and round-trips via buildRawClipsTextWithHeader', () => {
  const rawStage8 = [
    'Image 12A [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Time: 01:28 - 01:36] [Duration: 8s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio of a rain-streaked bridge window of an ocean liner at night, cold lantern reflections on wet glass centered in frame, wide-angle lens, zero people present, no text. fix the name to PlacaA_12_create_an_image_in_16_9',
    'Image 12B [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Time: 01:28 - 01:36] [Duration: 8s] [Model: Nano Banana 3] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image in 16-9 horizontal aspect ratio of the dark wooden wheelhouse interior immediately behind the glass with brass compass and glowing binnacle, wide-angle lens, zero people present, no text. fix the name to PlacaB_12_create_an_image_in_16_9',
    'VFX 12 (01:28 - 01:36) [Engine: LAB2_VFX] [Portal: GLASS_PASS] [Duration: 8s]: Steady 3D camera push straight through the rain-streaked glass from PlacaA_12 into PlacaB_12 with physical refraction and subtle raindrop bokeh pull.',
  ].join('\n');

  const parsed = parseClipsFromRawText(rawStage8, [], 6, 8, []);
  assert.equal(parsed.length, 1);
  const clip = parsed[0];
  assert.equal(clip.clipNumber, 12);
  assert.equal(clip.timeRange, '01:28 - 01:36');
  assert.equal(clip.vfxEngine, 'LAB2_BLENDER');
  assert.equal(clip.portalType, 'GLASS_PASS');
  assert.equal(clip.motionEnergy, 'portal');
  assert.equal(clip.isStaticBroll, false);
  assert.equal(clip.videoPrompt, '');
  assert.match(clip.imagePrompt, /^Image 12A:/);
  assert.match(clip.imagePrompt, /\[IMAGE ONLY — DO NOT GENERATE VIDEO CLIP\]/);
  assert.match(clip.imagePrompt, /fix the name to PlacaA_12_create_an_image_in_16_9$/);
  assert.ok(clip.endImagePrompt);
  assert.match(clip.endImagePrompt!, /^Image 12B:/);
  assert.match(clip.endImagePrompt!, /\[IMAGE ONLY — DO NOT GENERATE VIDEO CLIP\]/);
  assert.match(clip.endImagePrompt!, /fix the name to PlacaB_12_create_an_image_in_16_9$/);
  assert.match(clip.vfxNote || '', /physical refraction/);
  assert.equal(isLab2PortalPlatePrompt(clip.imagePrompt), true);
  assert.equal(isImageOnlyBrollPrompt(clip.imagePrompt), false);

  // Full round-trip: buildRawClipsTextWithHeader -> parseClipsFromRawText
  const rebuilt = buildRawClipsTextWithHeader(parsed, undefined, 'HYBRID_PEOPLE_OMNI_REST_LOWER', 6, 8, []);
  assert.match(rebuilt, /Image 12A:/);
  assert.match(rebuilt, /Image 12B:/);
  assert.match(rebuilt, /VFX 12 \(01:28 - 01:36\) \[Engine: LAB2_VFX\] \[Portal: GLASS_PASS\] \[Duration: 8s\]:/);
  assert.doesNotMatch(rebuilt, /\nClip 12:/);

  const reparsed = parseClipsFromRawText(rebuilt, [], 6, 8, []);
  assert.equal(reparsed.length, 1);
  assert.equal(reparsed[0].vfxEngine, 'LAB2_BLENDER');
  assert.equal(reparsed[0].portalType, 'GLASS_PASS');
  assert.equal(reparsed[0].videoPrompt, '');
  assert.equal(reparsed[0].imagePrompt, clip.imagePrompt);
  assert.equal(reparsed[0].endImagePrompt, clip.endImagePrompt);
  assert.equal(reparsed[0].vfxNote, clip.vfxNote);
});

test('parseClipsFromRawText supports Flow Start->End frame pairs and ignores bare non-image "Final NN:" lines', () => {
  const raw = [
    'Image 05: Create an image in 16-9 horizontal aspect ratio of an empty misty Atlantic ship bow at dusk, wide-angle lens, zero people present, no text.',
    'Image 05_END [Frames: START_END]: Create an image in 16-9 horizontal aspect ratio of the same ship bow emerging from thick fog toward dark towering ice ahead, wide-angle lens, zero people present, no text. fix the name to Final_05_create_an_image_in_16_9',
    'Clip 05 (00:30 - 00:38): Create a cinematic 8-second video showing wide establishing shot, aggressive push-in along the misty deck toward the dark horizon with waves crashing [Motion: ACTION] [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name',
    'Image 06: Create an image in 16-9 horizontal aspect ratio of an antique brass compass on oak wood, macro lens, zero people present, no text.',
    'Final 06: This plain prose line has no image directive and must not become an endImagePrompt.',
    'Clip 06 (00:38 - 00:46): Create a cinematic 8-second video showing macro close-up, slow dolly-in over the brass compass with zero people present [Duration: 8s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name',
  ].join('\n');

  const parsed = parseClipsFromRawText(raw, [], 6, 8, []);
  assert.equal(parsed.length, 2);
  const c5 = parsed[0];
  assert.equal(c5.vfxEngine, undefined);
  assert.equal(c5.motionEnergy, 'action');
  assert.ok(c5.endImagePrompt);
  assert.match(c5.endImagePrompt!, /^Image 05_END:/);
  assert.match(c5.endImagePrompt!, /fix the name to Final_05_create_an_image_in_16_9$/);
  assert.match(c5.videoPrompt, /solid non-deforming architectural walls while water, wind, smoke/);

  const c6 = parsed[1];
  assert.equal(c6.endImagePrompt, undefined);
  assert.match(c6.videoPrompt, /100% gravity-locked and stationary/);

  const rebuilt = buildRawClipsTextWithHeader(parsed, undefined, 'HYBRID_PEOPLE_OMNI_REST_LOWER', 6, 8, []);
  assert.match(rebuilt, /Image 05_END:/);
  assert.match(rebuilt, /fix the name to Final_05_create_an_image_in_16_9/);
  const reparsed = parseClipsFromRawText(rebuilt, [], 6, 8, []);
  assert.equal(reparsed[0].endImagePrompt, c5.endImagePrompt);
});

test('parseReferencesFromRawText classifies @Prop_ as objeto and @Hero_ as entorno_hero without triggering human detection', () => {
  const rawRefs = [
    'Image @Ship_Officer_1912 [Image Name: @Ship_Officer_1912]: Create an image in 16:9 horizontal aspect ratio structured as a 6-view character reference sheet depicting a 38-year-old British maritime officer in dark navy wool coat. fix the name to @Ship_Officer_1912',
    'Image @Prop_Brass_Engine_Telegraph_1912 [Image Name: @Prop_Brass_Engine_Telegraph_1912]: Create an image in 16:9 horizontal aspect ratio structured as a 6-view historical object reference sheet depicting an aged brass ship engine room telegraph, strictly zero people. fix the name to @Prop_Brass_Engine_Telegraph_1912',
    'Image @Hero_Ocean_Liner_Hull_1912 [Image Name: @Hero_Ocean_Liner_Hull_1912]: Create an image in 16:9 horizontal aspect ratio structured as a single-frame hero environment master plate depicting a towering black-and-white four-funnel ocean liner at dusk, strictly empty environment with zero people. fix the name to @Hero_Ocean_Liner_Hull_1912',
  ].join('\n');

  const refs = parseReferencesFromRawText(rawRefs);
  assert.equal(refs.length, 3);
  assert.equal(refs[0].category, 'persona');
  assert.equal(refs[1].category, 'objeto');
  assert.equal(refs[2].category, 'entorno_hero');
  assert.doesNotMatch(refs[1].prompt, /reenactment actor/i);
  assert.doesNotMatch(refs[2].prompt, /reenactment actor/i);

  assert.equal(isAnonymousRoleReferenceTag('@Prop_Brass_Engine_Telegraph_1912', refs[1]), false);
  assert.equal(isAnonymousRoleReferenceTag('@Hero_Ocean_Liner_Hull_1912', refs[2]), false);
  assert.equal(
    detectPromptSceneHasHumanSubjects(
      'Close-up on @Prop_Brass_Engine_Telegraph_1912 inside @Hero_Ocean_Liner_Hull_1912 at night',
      refs
    ),
    false
  );
  assert.equal(
    detectPromptSceneHasHumanSubjects(
      'Medium shot of @Ship_Officer_1912 beside @Prop_Brass_Engine_Telegraph_1912',
      refs
    ),
    true
  );
});

test('strict V1 parity when CINEMA_DIRECTION_V2 is off: classic physics, classic catalogue, no @Prop_/@Hero_ or LAB2_VFX in Stage 8', () => {
  assert.equal(isCinemaDirectionV2Doc({}), false);
  assert.equal(isCinemaDirectionV2Doc({ [CINEMA_DIRECTION_V2_KEY]: 'NO' }), false);
  assert.equal(isCinemaDirectionV2Doc({ [CINEMA_DIRECTION_V2_KEY]: 'SI' }), true);

  // V1 prompt with stormy wording ("waves crashing", "ship heeling") MUST stay on classic physics clause
  const v1Storm =
    'Clip 07: Create a cinematic 8-second video showing wide establishing shot, slow pan across the deck with waves crashing and ship heeling in the dark storm with zero people present. fix the name';
  const cleanedV1 = sanitizeVideoClipPromptForFlowSafety(v1Storm, [], undefined, {
    clipNumber: 7,
    durationSec: 8,
  });
  const shieldedV1 = ensureAntiMutationPhysicsInPrompt(v1Storm, false, 8, []);
  assert.match(cleanedV1, /100% gravity-locked and stationary/);
  assert.match(shieldedV1, /100% gravity-locked and stationary/);
  assert.doesNotMatch(cleanedV1, /solid non-deforming architectural walls while water/);

  // Explicit V2 [Motion: ACTION] activates dynamic action physics clause
  const v2Storm =
    'Clip 07: Create a cinematic 8-second video showing wide establishing shot, fast lateral tracking across the deck with waves crashing and ship heeling [Motion: ACTION] with zero people present. fix the name';
  const cleanedV2 = sanitizeVideoClipPromptForFlowSafety(v2Storm, [], undefined, {
    clipNumber: 7,
    durationSec: 8,
  });
  assert.match(cleanedV2, /solid non-deforming architectural walls while water, wind, smoke/);

  // Shot catalogue V1 vs V2
  const v1Clause = buildShotDirectionClause({ totalDocSec: 1200, expectedTotalClips: 120, brollSceneNumbers: [15, 30] });
  assert.doesNotMatch(v1Clause, /LAB2_VFX|\[Portal:|START_END|\[Motion: ACTION\]/);
  const v1Cont = buildShotDirectionContinuationClause({
    totalDocSec: 1200,
    expectedTotalClips: 120,
    nextStartClip: 51,
    batchEndClip: 120,
    brollSceneNumbers: [15, 30, 60],
  });
  assert.doesNotMatch(v1Cont, /LAB2_VFX|\[Portal:|START_END|\[Motion: ACTION\]/);

  const v2Clause = buildShotDirectionClause({
    totalDocSec: 1200,
    expectedTotalClips: 120,
    brollSceneNumbers: [15, 30],
    cinemaV2: true,
  });
  assert.match(v2Clause, /\[Engine: LAB2_VFX\]/);
  assert.match(v2Clause, /GLASS_PASS/);
  assert.match(v2Clause, /\[Frames: START_END\]/);
  assert.match(v2Clause, /\[Motion: ACTION\]/);

  // Stage 8 prompt builder V1 vs V2
  const baseDoc = {
    id: 'doc-test',
    title: 'Test Doc',
    subtitle: '',
    productionType: 'DOCUMENTAL_16X9',
    status: 'planificacion',
    createdAt: '',
    updatedAt: '',
    promptConfig: { DURACION_CLIP_1: '6', DURACION_CLIPS: '8_SEGUNDOS', SINCRONIZACION_CLIP_1: 'VOZ_EN_CLIP_2' },
    compiledMasterPrompt: '',
    topic: 'Ocean Liner 1912',
    typology: 'Un suceso histórico',
    historicalTime: '1912',
    historicalLocation: 'North Atlantic',
    targetDurationSeconds: 1200,
    clipDurationMode: '8_SEGUNDOS',
    clip1SyncMode: 'VOZ_EN_CLIP_2',
    clip1DurationSeconds: 6,
    sectionsStructure: '',
    deepResearchPrompt: '',
    deepResearchResult: '',
    voiceoverScript: '',
    selectedVoice: 'Charon',
    selectedStyle: 'dramatic',
    selectedSpeed: 'medium',
    selectedLanguage: 'es-la',
    audioTracks: [],
    masterAudioUrl: '',
    timelineSentences: [],
    timelineFormattedText: '00:06 - 00:14 First sentence.\n00:14 - 00:22 Second sentence.',
    timelineSettings: {
      language: 'es',
      customLanguage: '',
      quality: 'high',
      outputStyle: 'timeline',
      timestampFormat: 'MM:SS',
      sentenceMode: 'split-8-seconds',
      noBlankLines: true,
      strictNarration: false,
      removeFiller: false,
      mergeShort: false,
      preservePunctuation: true,
      includeLineNumbers: false,
    },
    references: [],
    rawReferencePrompts: '',
    clips: [],
    rawClipsText: '',
    operationalHeader: '',
    correctedSrt: '',
    sunoTracks: [],
    rawSunoText: '',
    thumbnailPrompt: '',
    youtubeTitle: '',
    youtubeDescription: '',
    youtubeChapters: '',
    youtubeTags: '',
    pinnedComment: '',
    rawYoutubeMetadata: '',
    rawFacebookMetadata: '',
    audienceReplies: [],
  } as unknown as DocumentaryProject;

  const stage8V1 = buildStagePromptText(8, baseDoc);
  assert.doesNotMatch(stage8V1, /@Prop_|@Hero_|LAB2_VFX/);

  const stage8V2 = buildStagePromptText(8, {
    ...baseDoc,
    promptConfig: { ...baseDoc.promptConfig, [CINEMA_DIRECTION_V2_KEY]: 'SI' },
  });
  assert.match(stage8V2, /@Prop_/);
  assert.match(stage8V2, /@Hero_/);
  assert.match(stage8V2, /LAB2_VFX/);
});

test('extractShotPlanTags, mergeShotPlanTags and auditStage6Prompts track LAB2_VFX portals cleanly without counting them as B-Roll', () => {
  const rawBatch = [
    'Image 12A [Engine: LAB2_VFX] [Portal: EYE_PORTAL] [Time: 01:28 - 01:36] [Duration: 8s] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image of an extreme close-up eye iris, macro lens. fix the name to PlacaA_12_create_an_image_in_16_9',
    'Image 12B [Engine: LAB2_VFX] [Portal: EYE_PORTAL] [Time: 01:28 - 01:36] [Duration: 8s] [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]: Create an image of the 1912 harbour quay emerging from memory, wide-angle lens. fix the name to PlacaB_12_create_an_image_in_16_9',
    'VFX 12 (01:28 - 01:36) [Engine: LAB2_VFX] [Portal: EYE_PORTAL] [Duration: 8s]: Push into pupil to harbour.',
  ].join('\n');

  const extracted = extractShotPlanTags(rawBatch);
  assert.deepEqual(extracted.lab2Portals, [{ num: 12, type: 'EYE_PORTAL' }]);

  const merged = mergeShotPlanTags(
    { support: [], archive: [], lab2Portals: [{ num: 4, type: 'GLASS_PASS' }] },
    extracted,
    new Set([12])
  );
  assert.deepEqual(merged.lab2Portals, [
    { num: 4, type: 'GLASS_PASS' },
    { num: 12, type: 'EYE_PORTAL' },
  ]);

  const parsedPortal = parseClipsFromRawText(rawBatch, [], 6, 8, []);
  const auditComplete = auditStage6Prompts(parsedPortal, {
    totalDocSec: 600,
    rawText: rawBatch,
    previousTags: extracted,
    cinemaV2: true,
  });
  assert.equal(auditComplete.lab2VfxCount, 1);
  assert.deepEqual(auditComplete.lab2VfxClips, [12]);
  assert.equal(auditComplete.brollCount, 0);
  assert.match(auditComplete.summaryLine, /🌀1 Lab2 VFX/);
  assert.equal(
    auditComplete.warnings.some((w) => w.includes('sin Placa B')),
    false
  );

  // Missing Placa B triggers explicit warning
  const incompletePortal = [{ ...parsedPortal[0], endImagePrompt: '' }];
  const auditMissingB = auditStage6Prompts(incompletePortal, {
    totalDocSec: 600,
    previousTags: extracted,
    cinemaV2: true,
  });
  assert.equal(auditMissingB.lab2VfxCount, 1);
  assert.ok(auditMissingB.warnings.some((w) => w.includes('sin Placa B')));
});
