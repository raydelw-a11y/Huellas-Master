// Unit tests for pure read-only Stage 6 scene classification badge (src/utils/stage6ClipTypeBadge.ts).
// Run: npx tsx --test tests/stage6ClipTypeBadge.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  STAGE6_SCENE_TYPES,
  buildStage6ClipTypeDocContext,
  computeStage6ClipTypeBadge,
  type Stage6ClipBadgeInput,
  type Stage6ClipTypeDocLike,
} from '../src/utils/stage6ClipTypeBadge';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

const ARCHIVE_LOC_CLIP: Stage6ClipBadgeInput = {
  clipNumber: 66,
  isStaticBroll: true,
  brollCameraMotion: 'pan_right',
  brollOrigin: 'archive',
  archiveStatus: 'found',
  imagePrompt: 'Image 66: Create an image in 16-9 horizontal aspect ratio of an antique 1718 diplomatic treaty on parchment.',
  archiveImage: {
    provider: 'library_of_congress',
    title: 'Treaty of Utrecht 1713 parchment copy',
    author: 'Royal Chancellery',
    institution: 'Library of Congress',
    year: '1713',
    license: 'Public domain',
    sourceUrl: 'https://www.loc.gov/item/example-1713/',
    imageUrl: 'https://www.loc.gov/item/example-1713.jpg',
  },
};

test('classifies every scene type in the closed taxonomy (2-propuesta-clasificacion.md)', () => {
  const doc: Stage6ClipTypeDocLike = {
    flowVideoEngine: 'HYBRID_PEOPLE_OMNI_REST_LOWER',
    promptConfig: {
      SHOT_PLAN_TAGS_JSON: JSON.stringify({
        support: [
          { num: 87, type: 'MAP', era: 1718 },
          { num: 117, type: 'SCALE_MODEL', era: 1718 },
        ],
        archive: [{ num: 91, key: 'COPPER_ENGRAVING', era: 1717 }],
      }),
      ROUTE_MAP_PLAN: JSON.stringify([{ clipNumber: 172, places: ['Nassau', 'Havana'] }]),
    },
    clips: [
      {
        clipNumber: 1,
        imagePrompt: 'Image 01: Create an image in 16-9 horizontal aspect ratio of an eighteenth-century Caribbean harbor at dawn.',
        videoPrompt: "Clip 01: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing an extreme wide shot, aerial bird's-eye view, crane down of a harbor, with zero people present.",
      },
      {
        clipNumber: 9,
        imagePrompt: "Image 09: Create an image in 16-9 horizontal aspect ratio of an antique historian's desk with quill pens and an inkpot by candlelight.",
        videoPrompt: "Clip 09: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a medium shot, slow pan across an antique historian's desk with quill pens and an inkpot.",
      },
      {
        clipNumber: 15,
        imagePrompt: 'Image 15: Create an image in 16-9 horizontal aspect ratio of wet stone sea wall and wooden harbor bollards under storm clouds.',
        videoPrompt: 'Clip 15: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a wide establishing shot, crane up rising slowly behind wet stone sea wall, with zero people present.',
      },
      {
        clipNumber: 16,
        isStaticBroll: true,
        brollCameraMotion: 'zoom_in',
        imagePrompt: 'Image 16: Create an image in 16-9 horizontal aspect ratio of a Caribbean shoreline with shallow turquoise reefs and coastal palms.',
      },
      {
        clipNumber: 23,
        imagePrompt:
          'Image 23: Create an image in 16-9 horizontal aspect ratio one thin stitched pamphlet of 1721 as it is today, three hundred years old, deep yellow-brown brittle paper with rusty foxing spots and a darker water stain, with zero people present.',
        endImagePrompt:
          'Image 23_END: Create an image in 16-9 horizontal aspect ratio the same pamphlet in exactly the same place, just printed in 1721, clean crisp cream rag paper, with zero people present.',
        videoPrompt:
          'Clip 23: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing locked-off tripod close-up on the dark oak 1721 printing table showing a natural candlelit historical time-lapse regression, as its dark water stains heal smoothly in place into crisp freshly printed 1721 cream rag paper, while the melted wax stub un-melts smoothly upward into a taller lit beeswax candle, with zero people present.',
        videoSavedFileName: '23_Clip_Flow_1080p_one_thin_stitched_pamphlet_4K.mp4',
      },
      {
        clipNumber: 27,
        imagePrompt: 'Image 27: Create an image in 16-9 horizontal aspect ratio of a bearded colonial captain studying a compass beside a wooden rail.',
        videoPrompt: 'Clip 27: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a medium shot, slow dolly-in toward the captain as he steadies the compass.',
      },
      ARCHIVE_LOC_CLIP,
      {
        clipNumber: 87,
        imagePrompt: 'Image 87: Create an image in 16-9 horizontal aspect ratio of an antique parchment sea chart of the Bahamas.',
        videoPrompt: 'Clip 87: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a close-up, overhead top-down, slow dolly-in over a static, locked-off scene in which nothing inside the frame moves.',
      },
      {
        clipNumber: 91,
        isStaticBroll: true,
        brollCameraMotion: 'pan_left',
        imagePrompt: 'Image 91: Create an image in 16-9 horizontal aspect ratio of an authentic 1717 copperplate engraving of a harbor fort.',
      },
      {
        clipNumber: 117,
        imagePrompt:
          'Image 117: Create an image in 16-9 horizontal aspect ratio a hand-built museum-grade 1718 maritime scale model diorama on dark oiled walnut depicting a turquoise painted-resin Bahamian harbor, with zero people present.',
        videoPrompt:
          'Clip 117: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a medium shot, high angle, slow dolly-in over a static, locked-off scene in which nothing inside the frame moves, displaying a hand-built 1718 maritime scale model diorama of a turquoise Bahamian harbor, with zero people present.',
        videoSavedFileName: '117_Clip_Flow_1080p_hand_built_museum_grade_4K.mp4',
      },
      {
        clipNumber: 124,
        vfxEngine: 'LAB2_BLENDER',
        portalType: 'MIRROR_PASS',
        imagePrompt: 'Image 124A: An antique gilded mirror in a dark cabin.',
        endImagePrompt: 'Image 124B: Sunlit colonial courtyard beyond the glass.',
      },
      {
        clipNumber: 172,
        madeBy: 'lab',
        imagePrompt: 'Image 172: Create an image in 16-9 horizontal aspect ratio of an antique plain parchment route map between Nassau and Havana.',
        videoPrompt: 'Clip 172: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a close-up, static locked-off tripod shot.',
      },
      {
        clipNumber: 380,
        visualExplanation: 'Rótulo de título en CapCut',
        imagePrompt: '',
        videoPrompt: '',
      },
      {
        clipNumber: 385,
        imagePrompt: '',
        videoPrompt: '',
      },
      {
        clipNumber: 387,
        imagePrompt: 'Image 387: Create an image in 16-9 horizontal aspect ratio of the sunlit island bay stretching toward the open Atlantic horizon.',
        videoPrompt: "Clip 387: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing an extreme wide shot, aerial bird's-eye view, crane up soaring steadily above the bay, with zero people present.",
      },
    ],
  };

  const ctx = buildStage6ClipTypeDocContext(doc);
  const byNum = new Map(doc.clips!.map((c) => [c.clipNumber!, computeStage6ClipTypeBadge(c, ctx)]));

  // Check all 13 closed taxonomy values appear in this fixture (12 types + sin_clasificar)
  const seen = new Set([...byNum.values()].map((b) => b.type));
  for (const expected of STAGE6_SCENE_TYPES) {
    assert.ok(seen.has(expected), `expected taxonomy type "${expected}" to be covered`);
  }

  assert.equal(byNum.get(1)!.type, 'apertura');
  assert.equal(byNum.get(1)!.displayText, '🎬 Apertura');
  assert.equal(byNum.get(1)!.cameraLabel, 'aérea');
  assert.equal(byNum.get(1)!.maker, null);

  assert.equal(byNum.get(9)!.type, 'eslogan');
  assert.equal(byNum.get(9)!.displayText, '✒️ Eslogan');

  assert.equal(byNum.get(15)!.type, 'lugar');
  assert.equal(byNum.get(15)!.displayText, '🏞️ Lugar u objeto');
  assert.equal(byNum.get(15)!.cameraLabel, 'vertical');

  assert.equal(byNum.get(16)!.type, 'lamina');
  assert.equal(byNum.get(16)!.displayText, '🖼️ Lámina');
  assert.equal(byNum.get(16)!.cameraLabel, 'Zoom In');
  assert.equal(byNum.get(16)!.maker, null);

  assert.equal(byNum.get(23)!.type, 'regresion');
  assert.equal(byNum.get(23)!.displayText, '⏳ Regresión');
  assert.equal(byNum.get(23)!.cameraLabel, 'fija');
  assert.equal(byNum.get(23)!.maker, 'Flow');
  assert.ok(byNum.get(23)!.marks.includes('par_inicio_fin'));
  assert.match(byNum.get(23)!.tooltip, /Regresión temporal/);

  assert.equal(byNum.get(27)!.type, 'personas');
  assert.equal(byNum.get(27)!.displayText, '🧑 Personas');
  assert.equal(byNum.get(27)!.cameraLabel, 'acercar');
  assert.equal(byNum.get(27)!.maker, null);

  assert.equal(byNum.get(66)!.type, 'archivo');
  assert.equal(byNum.get(66)!.displayText, '🏛️ Archivo real');
  assert.equal(byNum.get(66)!.cameraLabel, 'Pan Derecha');
  assert.equal(byNum.get(66)!.maker, 'Archivo');

  assert.equal(byNum.get(87)!.type, 'apoyo');
  assert.equal(byNum.get(87)!.subtype, 'MAP');
  assert.equal(byNum.get(87)!.displayText, '🧭 Apoyo · Mapa');
  assert.equal(byNum.get(87)!.cameraLabel, 'acercar');

  assert.equal(byNum.get(91)!.type, 'lamina');
  assert.equal(byNum.get(91)!.subtype, 'COPPER_ENGRAVING');
  assert.equal(byNum.get(91)!.displayText, '📜 Lámina · Época');
  assert.match(byNum.get(91)!.tooltip, /Grabado en cobre o aguafuerte/);
  assert.match(byNum.get(91)!.tooltip, /1717/);
  assert.equal(byNum.get(91)!.cameraLabel, 'Pan Izquierda');

  assert.equal(byNum.get(117)!.type, 'maqueta');
  assert.equal(byNum.get(117)!.subtype, null);
  assert.equal(byNum.get(117)!.displayText, '🏗️ Maqueta');
  assert.equal(byNum.get(117)!.cameraLabel, 'acercar');
  assert.equal(byNum.get(117)!.maker, 'Flow');
  assert.match(byNum.get(117)!.tooltip, /SCALE_MODEL/);
  assert.match(byNum.get(117)!.tooltip, /1718/);

  assert.equal(byNum.get(124)!.type, 'portal');
  assert.equal(byNum.get(124)!.subtype, 'MIRROR_PASS');
  assert.equal(byNum.get(124)!.displayText, '🌀 Portal · Espejo');
  assert.equal(byNum.get(124)!.cameraLabel, 'paso de portal');
  assert.equal(byNum.get(124)!.maker, 'Lab');

  assert.equal(byNum.get(172)!.type, 'apoyo');
  assert.equal(byNum.get(172)!.subtype, 'ROUTE_MAP');
  assert.equal(byNum.get(172)!.displayText, '🧭 Apoyo · Ruta');
  assert.equal(byNum.get(172)!.maker, 'Lab');
  assert.equal(byNum.get(172)!.cameraLabel, 'fija');

  assert.equal(byNum.get(380)!.type, 'rotulo');
  assert.equal(byNum.get(380)!.displayText, '🔤 Rótulo');
  assert.equal(byNum.get(380)!.maker, null);
  assert.equal(byNum.get(380)!.cameraLabel, null);

  assert.equal(byNum.get(385)!.type, 'sin_clasificar');
  assert.equal(byNum.get(385)!.displayText, '❔ Sin clasificar');
  assert.equal(byNum.get(385)!.maker, null);
  assert.equal(byNum.get(385)!.cameraLabel, null);

  assert.equal(byNum.get(387)!.type, 'final');
  assert.equal(byNum.get(387)!.displayText, '🌅 Final');
  assert.match(byNum.get(387)!.tooltip, /Panorámica final/);
});

test('camera turn, super close-up, two-shot, and maker chips (Flow, Vids, Lab, Archivo)', () => {
  const halfTurnClip: Stage6ClipBadgeInput = {
    clipNumber: 33,
    imagePrompt: 'Image 33: A colonial woman carrying a linen bundle walks along a flat sandy beach at dawn.',
    endImagePrompt: 'Image 33_END: Seen from behind, the woman continues walking along the beach with the ocean on the left.',
    videoPrompt: 'Clip 33: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing the camera orbits half a circle, 180 degrees, around the woman to the camera\'s left, from exactly in front to exactly behind, while she keeps walking steadily along the shoreline.',
    videoSavedFileName: '33_Clip_Vids_1080p_venus.mp4',
  };
  const halfBadge = computeStage6ClipTypeBadge(halfTurnClip);
  assert.equal(halfBadge.type, 'personas');
  assert.deepEqual(halfBadge.cameraMoves, ['giro_180']);
  assert.equal(halfBadge.cameraLabel, 'giro ½');
  assert.equal(halfBadge.maker, 'Vids');
  assert.ok(halfBadge.marks.includes('giro'));
  assert.ok(halfBadge.marks.includes('par_inicio_fin'));
  assert.match(halfBadge.tooltip, /180°/);

  const quarterTurnClip: Stage6ClipBadgeInput = {
    ...halfTurnClip,
    clipNumber: 249,
    videoPrompt: 'Clip 249: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing the camera orbits a quarter of a circle, 90 degrees, around the officer to the camera\'s left while he marches forward.',
    videoSavedFileName: '249_Clip_Flow_1080p_james.mp4',
  };
  const qBadge = computeStage6ClipTypeBadge(quarterTurnClip);
  assert.deepEqual(qBadge.cameraMoves, ['giro_90']);
  assert.equal(qBadge.cameraLabel, 'giro ¼');
  assert.equal(qBadge.maker, 'Flow');

  const fullTurnClip: Stage6ClipBadgeInput = {
    ...halfTurnClip,
    clipNumber: 311,
    videoPrompt: 'Clip 311: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing the camera orbits a full circle, 360 degrees, around the worker to the camera\'s left while he carries two wooden buckets.',
    videoSavedFileName: '311_Clip_1080p_critchett.mp4',
    madeBy: 'lab',
  };
  const fBadge = computeStage6ClipTypeBadge(fullTurnClip);
  assert.deepEqual(fBadge.cameraMoves, ['giro_360']);
  assert.equal(fBadge.cameraLabel, 'giro 360°');
  assert.equal(fBadge.maker, 'Lab');

  const closeUpClip: Stage6ClipBadgeInput = {
    clipNumber: 45,
    imagePrompt: 'Image 45: One single antique flintlock pistol resting whole on an oak table, with zero people present.',
    endImagePrompt: 'Image 45_END: An exact magnified crop of the first frame centred on the chipped grey flint of the pistol, extremely close, with zero people present.',
    videoPrompt: 'Clip 45: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing one slow and steady push-in, the camera travels straight toward the chipped grey flint until that detail fills the whole frame, nothing moves except the camera, with zero people present.',
    videoSavedFileName: '45_Clip_Flow_1080p_pistol.mp4',
  };
  const closeUpBadge = computeStage6ClipTypeBadge(closeUpClip);
  assert.equal(closeUpBadge.type, 'lugar');
  assert.deepEqual(closeUpBadge.cameraMoves, ['acercar']);
  assert.equal(closeUpBadge.cameraLabel, 'acercar');
  assert.ok(closeUpBadge.marks.includes('super_acercamiento'));
  assert.ok(closeUpBadge.marks.includes('par_inicio_fin'));
  assert.equal(closeUpBadge.maker, 'Flow');

  const twoShotClip: Stage6ClipBadgeInput = {
    clipNumber: 2,
    imagePrompt: 'Image 02: Wet wooden deck at night lit by a storm lantern.',
    videoPrompt: 'Clip 02: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing first shot, lateral tracking shot across dark wet oak deck then a hard cut to a second shot, handheld immersive shot of a weathered captain gripping the helm. [Shots: 2]',
    videoSavedFileName: '02_Clip_Flow_1080p_deck.mp4',
  };
  const twoBadge = computeStage6ClipTypeBadge(twoShotClip);
  assert.equal(twoBadge.type, 'personas');
  assert.deepEqual(twoBadge.cameraMoves, ['lateral', 'en_mano']);
  assert.equal(twoBadge.cameraLabel, 'lateral + en mano');
  assert.ok(twoBadge.marks.includes('2tomas'));

  // Folder filename overrides Vids detection even before videoSavedFileName is updated
  const folderVids = computeStage6ClipTypeBadge(
    {
      clipNumber: 55,
      imagePrompt: 'Image 55: A sunlit stone quay in eighteenth-century Jamaica with stacked sugar hogsheads.',
      videoPrompt: 'Clip 55: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow pan along the empty stone quay, with zero people present.',
    },
    undefined,
    '55_Vids_1080p_quay.mp4'
  );
  assert.equal(folderVids.type, 'lugar');
  assert.equal(folderVids.maker, 'Vids');

  // Words like "laboratory" or "collaborate" must NOT trigger Lab maker chip
  const notLab = computeStage6ClipTypeBadge({
    clipNumber: 56,
    imagePrompt: 'Image 56: An empty nineteenth-century chemistry laboratory with glass beakers on oak benches.',
    videoPrompt: 'Clip 56: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow pan across empty glass beakers, with zero people present.',
    videoSavedFileName: '56_Clip_Flow_1080p_laboratory_benches.mp4',
  });
  assert.equal(notLab.maker, 'Flow');
  assert.equal(notLab.type, 'lugar');

  // Real non-B-roll video saved over a static B-roll row uses video classification (reuses isActiveStaticBroll)
  const videoOverBroll = computeStage6ClipTypeBadge({
    clipNumber: 77,
    isStaticBroll: true,
    brollCameraMotion: 'zoom_out',
    imagePrompt: 'Image 77: A weathered captain standing beside a brass telescope on a quarterdeck.',
    videoPrompt: 'Clip 77: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in toward the captain holding the brass telescope.',
    videoSavedFileName: '77_Clip_Flow_1080p_captain.mp4',
  });
  assert.equal(videoOverBroll.type, 'personas');
  assert.equal(videoOverBroll.cameraLabel, 'acercar');
  assert.equal(videoOverBroll.maker, 'Flow');
});

test('never hallucinates a type on empty, ambiguous, legacy, or CapCut-imported clips', () => {
  const cases: Array<Stage6ClipBadgeInput | null | undefined> = [
    undefined,
    null,
    {},
    { clipNumber: 1 }, // empty Clip 01 without prompts must stay Sin clasificar
    { clipNumber: 12, imagePrompt: '', videoPrompt: '' },
    { clipNumber: 14, imagePrompt: '   ', videoPrompt: '   ', narrationSegment: 'En 1718 llegó la flota.' },
    { clipNumber: 15, imagePrompt: 'Image 15: Create an image in 16-9 horizontal aspect ratio.', videoPrompt: '' },
    { clipNumber: 16, imagePrompt: 'todo', videoPrompt: '' },
    { clipNumber: 17, sceneType: 'invented_type', imagePrompt: '', videoPrompt: '' },
    {
      clipNumber: 18,
      imagePrompt: 'Image 18: Placeholder',
      videoPrompt: 'Clip 18: Placeholder',
    },
  ];
  for (const c of cases) {
    const b = computeStage6ClipTypeBadge(c);
    assert.equal(b.type, 'sin_clasificar', `expected sin_clasificar for ${JSON.stringify(c)}`);
    assert.equal(b.displayText, '❔ Sin clasificar');
    assert.equal(b.cameraLabel, null);
    assert.equal(b.maker, null);
  }

  // Fallback archive slot with no photo stays lamina with plaza_archivo_sin_foto mark
  const fallbackArchive = computeStage6ClipTypeBadge({
    clipNumber: 11,
    isStaticBroll: true,
    brollCameraMotion: 'zoom_in',
    brollOrigin: 'ai',
    archiveStatus: 'none',
    imagePrompt: 'Image 11: Create an image in 16-9 horizontal aspect ratio of an empty Georgian brick warehouse wall.',
  });
  assert.equal(fallbackArchive.type, 'lamina');
  assert.ok(fallbackArchive.marks.includes('plaza_archivo_sin_foto'));
  assert.match(fallbackArchive.tooltip, /plaza ◆ sin foto/);

  // Explicit user classification wins and reports user basis
  const userOverride = computeStage6ClipTypeBadge({
    clipNumber: 207,
    sceneType: 'lugar',
    sceneTypeBy: 'usuario',
    imagePrompt: 'Image 207: Two large merchant square-riggers sailing across open sea.',
  });
  assert.equal(userOverride.type, 'lugar');
  assert.match(userOverride.tooltip, /usuario/i);
});

test('regresion and maqueta avoid false positives on normal clips and support direct detection', () => {
  // Normal clip mentioning "today" or historical age must NOT become regresion
  const normalToday = computeStage6ClipTypeBadge({
    clipNumber: 40,
    imagePrompt: 'Image 40: Create an image in 16-9 horizontal aspect ratio of crumbling colonial limestone ruins as they stand today beneath storm clouds, with zero people present.',
    videoPrompt: 'Clip 40: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow pan along the stone ruins, with zero people present.',
  });
  assert.equal(normalToday.type, 'lugar');

  // Reverse-aging verb with start/end frame pair (without the word "regression") triggers regresion
  const pairRegression = computeStage6ClipTypeBadge({
    clipNumber: 41,
    imagePrompt: 'Image 41: A weathered oak doorway covered in moss, centuries old, with zero people present.',
    endImagePrompt: 'Image 41_END: The same oak doorway newly built in fresh timber, with zero people present.',
    videoPrompt: 'Clip 41: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a locked-off tripod shot as the moss recedes and the timber ages backward into fresh oak, with zero people present.',
  });
  assert.equal(pairRegression.type, 'regresion');
  assert.equal(pairRegression.displayText, '⏳ Regresión');

  // Negated diorama/scale-model phrases must NOT become maqueta (plain or support-phrase)
  const notMaquetaCases = [
    'A real full-scale stone fort overlooking the Caribbean bay, not a miniature model or diorama, with zero people present.',
    'A genuine harbor view shot on location, not a scale model, with zero people present.',
    'A colonial town square, strictly NOT a scale model, not a diorama, with zero people present.',
    'A stone fortress facade, not a miniature wooden scale model, with zero people present.',
  ];
  for (const [idx, desc] of notMaquetaCases.entries()) {
    const plain = computeStage6ClipTypeBadge({
      clipNumber: 42 + idx,
      imagePrompt: `Image ${42 + idx}: ${desc}`,
      videoPrompt: `Clip ${42 + idx}: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a wide aerial shot, with zero people present.`,
    });
    assert.equal(plain.type, 'lugar', `must not classify negated scale model as maqueta: ${desc}`);
    assert.equal(plain.maker, null, `unknown origin must stay null: ${desc}`);

    const withSupportPhrase = computeStage6ClipTypeBadge({
      clipNumber: 142 + idx,
      imagePrompt: `Image ${142 + idx}: ${desc}`,
      videoPrompt: `Clip ${142 + idx}: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a static, locked-off scene in which nothing inside the frame moves, ${desc}`,
    });
    assert.notEqual(withSupportPhrase.type, 'maqueta', `support keyword must ignore negated scale model: ${desc}`);
  }

  // Real positive scale model WITH "no people present" before/after MUST still classify as maqueta
  const positiveAfterNoPeople = computeStage6ClipTypeBadge({
    clipNumber: 150,
    imagePrompt: 'Image 150: A genuine courtyard with zero people present, displaying a hand-built museum-grade 1718 maritime scale model diorama.',
    videoPrompt: 'Clip 150: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in, with zero people present, displaying a hand-built 1718 maritime scale model diorama.',
  });
  assert.equal(positiveAfterNoPeople.type, 'maqueta');

  // Explicit Flow filename or madeBy:'flow' still sets maker='Flow'
  const explicitFlow = computeStage6ClipTypeBadge({
    clipNumber: 151,
    madeBy: 'flow',
    imagePrompt: 'Image 151: Empty stone dock at sunrise, with zero people present.',
    videoPrompt: 'Clip 151: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow pan, with zero people present.',
  });
  assert.equal(explicitFlow.maker, 'Flow');

  // R2 audit regressions (Clips 71, 75, 87, 385):
  const clip71 = computeStage6ClipTypeBadge({
    clipNumber: 71,
    imagePrompt: 'Image 71: A scribe hand pressing a wax seal.',
    videoPrompt: 'Clip 71: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a static locked-off high-angle overhead insert shot of the seal.',
    videoSavedFileName: '71_Clip_Flow_1080p_seal.mp4',
  });
  assert.equal(clip71.cameraLabel, 'fija');

  const clip75 = computeStage6ClipTypeBadge({
    clipNumber: 75,
    imagePrompt: 'Image 75: Six colonial raiders running along a narrow lane.',
    videoPrompt: 'Clip 75: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a steady elevated following shot tracking the raiders.',
    videoSavedFileName: '75_Clip_Flow_1080p_raiders.mp4',
  });
  assert.equal(clip75.cameraLabel, 'seguir');

  const clip87 = computeStage6ClipTypeBadge(
    {
      clipNumber: 87,
      imagePrompt: 'Image 87: Antique parchment sea chart.',
      videoPrompt: 'Clip 87: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in over a static, locked-off scene in which nothing inside the frame moves.',
      videoSavedFileName: '87_Clip_Flow_1080p_chart.mp4',
    },
    buildStage6ClipTypeDocContext({
      promptConfig: { SHOT_PLAN_TAGS_JSON: JSON.stringify({ support: [{ num: 87, type: 'MAP', era: 1717 }] }) },
    })
  );
  assert.equal(clip87.cameraLabel, 'acercar');

  const clip385 = computeStage6ClipTypeBadge({
    clipNumber: 385,
    imagePrompt: 'Image 385: On a warm oak table arranging a closed 1924 book, a folded coarse wool sailor jacket and linen head kerchief, empty table, with zero people present.',
    videoPrompt: 'Clip 385: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow pan sweeping steadily across a closed 1924 cloth reference book, folded wool sailor jacket, with zero people present and zero human figures.',
    videoSavedFileName: '385_Clip_Flow_1080p_table.mp4',
  });
  assert.equal(clip385.type, 'lugar');
  assert.equal(clip385.cameraLabel, 'lateral');
  assert.equal(clip385.maker, 'Flow');
  assert.doesNotMatch(clip385.tooltip, /Omni 1\.2 Flash/);
  assert.match(clip385.tooltip, /Veo 3\.1 - Lite \[Lower Priority\]/);

  // Universal audio boilerplate "no human speech" must NEVER turn a people clip into lugar
  const speechBoilerplatePeople = computeStage6ClipTypeBadge({
    clipNumber: 21,
    imagePrompt: 'Image 21: A colonial governor walking across a timber quay, no spoken voice, no human speech, no music.',
    videoPrompt: 'Clip 21: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in on the governor walking, no spoken voice, no human speech, no music.',
    videoSavedFileName: '21_Clip_Flow_1080p_governor.mp4',
  });
  assert.equal(speechBoilerplatePeople.type, 'personas');
  assert.match(speechBoilerplatePeople.tooltip, /Omni 1\.2 Flash/);

  // Explicit diorama/maqueta without SHOT_PLAN_TAGS_JSON still promotes to 🏗️ Maqueta
  const deducedMaqueta = computeStage6ClipTypeBadge({
    clipNumber: 43,
    imagePrompt: 'Image 43: A hand-built wooden scale model diorama of a medieval castle courtyard on a dark table, with zero people present.',
    videoPrompt: 'Clip 43: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in over a static, locked-off scene in which nothing inside the frame moves, with zero people present.',
  });
  assert.equal(deducedMaqueta.type, 'maqueta');
  assert.equal(deducedMaqueta.displayText, '🏗️ Maqueta');

  // Gemini/page apoyo + SCALE_MODEL promotes to top-level maqueta, while user override stays respected
  const promotedScaleModel = computeStage6ClipTypeBadge({
    clipNumber: 44,
    sceneType: 'apoyo',
    sceneSubtype: 'SCALE_MODEL',
    sceneTypeBy: 'gemini',
    imagePrompt: 'Image 44: A wooden scale model of the harbor.',
  });
  assert.equal(promotedScaleModel.type, 'maqueta');
  assert.equal(promotedScaleModel.displayText, '🏗️ Maqueta');

  const userKeptApoyo = computeStage6ClipTypeBadge({
    clipNumber: 45,
    sceneType: 'apoyo',
    sceneSubtype: 'SCALE_MODEL',
    sceneTypeBy: 'usuario',
    imagePrompt: 'Image 45: A wooden scale model of the harbor.',
  });
  assert.equal(userKeptApoyo.type, 'apoyo');
  assert.equal(userKeptApoyo.displayText, '🧭 Apoyo · Maqueta');
});

test('real archive tooltip includes title, institution, year, and license (and hides bogus Commons upload year >= 2005)', () => {
  const badge = computeStage6ClipTypeBadge(ARCHIVE_LOC_CLIP);
  assert.equal(badge.type, 'archivo');
  assert.equal(badge.maker, 'Archivo');
  assert.match(badge.tooltip, /Treaty of Utrecht 1713 parchment copy/);
  assert.match(badge.tooltip, /Library of Congress/);
  assert.match(badge.tooltip, /1713/);
  assert.match(badge.tooltip, /Public domain/);

  const commonsModernUpload = computeStage6ClipTypeBadge({
    ...ARCHIVE_LOC_CLIP,
    clipNumber: 101,
    archiveImage: {
      provider: 'wikimedia_commons',
      title: '1717 Proclamation Broadside',
      institution: 'British Library',
      year: '2014', // upload date, suppressed by archiveDisplayYear
      license: 'CC BY 4.0',
      sourceUrl: 'https://commons.wikimedia.org/wiki/File:Example.jpg',
      imageUrl: 'https://upload.wikimedia.org/wikipedia/commons/e/ex/Example.jpg',
    },
  });
  assert.match(commonsModernUpload.tooltip, /1717 Proclamation Broadside/);
  assert.match(commonsModernUpload.tooltip, /British Library/);
  assert.match(commonsModernUpload.tooltip, /CC BY 4\.0/);
  assert.doesNotMatch(commonsModernUpload.tooltip, /Año:\s*2014/);
});

test('strict immutability: zero mutation on deeply frozen doc, clips, references, and promptConfig', () => {
  const frozenClip = deepFreeze<Stage6ClipBadgeInput>({
    clipNumber: 66,
    timeRange: '08:30 - 08:38',
    isStaticBroll: true,
    brollCameraMotion: 'tilt_up',
    brollOrigin: 'archive',
    archiveStatus: 'found',
    imagePrompt: 'Image 66: Antique harbor engraving.',
    archiveImage: {
      provider: 'library_of_congress',
      title: 'Harbor Engraving 1718',
      institution: 'Library of Congress',
      year: '1718',
      license: 'Public domain',
      sourceUrl: 'https://www.loc.gov/item/1718/',
      imageUrl: 'https://www.loc.gov/item/1718.jpg',
    },
  });
  const frozenDoc = deepFreeze<Stage6ClipTypeDocLike>({
    flowVideoEngine: 'HYBRID_PEOPLE_OMNI_REST_LOWER',
    promptConfig: {
      SHOT_PLAN_TAGS_JSON: JSON.stringify({
        support: [{ num: 20, type: 'DOCUMENT', era: 1718 }],
        archive: [{ num: 91, key: 'LITHOGRAPH', era: 1810 }],
      }),
      ROUTE_MAP_PLAN: JSON.stringify([{ clipNumber: 172, places: ['A', 'B'] }]),
    },
    references: [
      {
        id: 'ref-1',
        tag: '@Captain_Rogers',
        category: 'persona',
        description: 'Governor Woodes Rogers',
        prompt: 'portrait',
        isCreated: true,
      },
    ],
    clips: [
      frozenClip,
      {
        clipNumber: 20,
        imagePrompt: 'Image 20: Parchment decree on desk.',
        videoPrompt: 'Clip 20: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow tilt over a static, locked-off scene in which nothing inside the frame moves.',
      },
      {
        clipNumber: 23,
        imagePrompt: 'Image 23: A stitched 1721 pamphlet as it is today, brittle yellow paper, with zero people present.',
        endImagePrompt: 'Image 23_END: The same pamphlet in exactly the same place, just printed in 1721, crisp cream paper, with zero people present.',
        videoPrompt: 'Clip 23: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a locked-off tripod historical time-lapse regression of the pamphlet healing smoothly in place, with zero people present.',
      },
      {
        clipNumber: 91,
        isStaticBroll: true,
        brollCameraMotion: 'zoom_out',
        imagePrompt: 'Image 91: 1810 lithograph of the harbor.',
      },
      {
        clipNumber: 117,
        imagePrompt: 'Image 117: Hand-built scale model diorama of a colonial harbor, with zero people present.',
        videoPrompt: 'Clip 117: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in over a static, locked-off scene in which nothing inside the frame moves, with zero people present.',
      },
      {
        clipNumber: 25,
        imagePrompt: 'Image 25: @Captain_Rogers examining a ledger.',
        videoPrompt: 'Clip 25: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in on @Captain_Rogers.',
      },
    ],
  });

  const before = JSON.stringify(frozenDoc);
  const ctx = buildStage6ClipTypeDocContext(frozenDoc);
  const badges = frozenDoc.clips!.map((c) => computeStage6ClipTypeBadge(c, ctx, '66_Archive_1718.jpg'));
  assert.equal(badges.length, 6);
  assert.equal(badges[0].type, 'archivo');
  assert.equal(badges[1].type, 'apoyo');
  assert.equal(badges[1].subtype, 'DOCUMENT');
  assert.equal(badges[2].type, 'regresion');
  assert.equal(badges[3].type, 'lamina');
  assert.equal(badges[3].subtype, 'LITHOGRAPH');
  assert.equal(badges[4].type, 'maqueta');
  assert.equal(badges[5].type, 'personas');
  assert.equal(JSON.stringify(frozenDoc), before);
});

test('src/App.tsx wires the read-only badge into the top bar of every Stage 6 clip viewer', () => {
  const app = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.ok(app.includes("from './utils/stage6ClipTypeBadge'"));
  assert.ok(app.includes('buildStage6ClipTypeDocContext(activeDoc)'));
  const cardIdx = app.indexOf('id={`prod-clip-card-${clip.clipNumber}`}');
  const badgeIdx = app.indexOf('data-testid={`stage6-clip-type-badge-${clip.clipNumber}`}', cardIdx);
  const jumpIdx = app.indexOf('<Stage6ClipJumpBox inputId={`stage6-clip-jump-input-${clip.clipNumber}`}', cardIdx);
  const viewerIdx = app.indexOf('{/* Visor de Video */}', cardIdx);
  assert.ok(
    cardIdx > 0 && badgeIdx > cardIdx && badgeIdx < jumpIdx && jumpIdx < viewerIdx,
    'badge must sit in the top bar right beside CLIP/timeRange and before Stage6ClipJumpBox and the video viewer'
  );
  // Ensure badge block is strictly read-only (no updateActiveDoc calls inside it)
  const badgeBlock = app.slice(badgeIdx, badgeIdx + 1200);
  assert.ok(!badgeBlock.includes('updateActiveDoc'), 'badge markup must never write to activeDoc');
});

test('Video 36 Clip 109 (logbook quote with "Officers") and negated "zero human hands" classify as lugar, not personas', () => {
  const clip109 = computeStage6ClipTypeBadge({
    clipNumber: 109,
    imagePrompt:
      'Image 109: Create an image in 16-9 horizontal aspect ratio, sunlit 1708 wooden ship-cabin macro photograph beside open leaded stern window overlooking sparkling daylight ocean (ZERO candles!), antique leather-bound logbook with UNRULED plain aged cream laid pages (left page cleanly blank, ZERO prompt leaks). Upper half of right page already written in dry faded dark brown-sepia iron-gall cursive, "Most of us, the chief Officers, embrac\'d this Trip of Privateering round the World, to retrieve the Losses we had sustain\'d by the Enemy." Authentic 35mm film grain, portrayed by anonymous mature adult historical reenactment actors in authentic period costume, cinematic documentary realism, safe framing composition, 8k resolution, sharp focus, no modern objects, no CGI look, no text, no spoken voice, no human speech, no music. fix the name to Inicial_109_create_an_image_in_16_9',
    videoPrompt:
      'Clip 109: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing Smooth no-hand Ken Burns documentary push-in (8.0s, 24fps, 1920x1080) over the open unruled 1708 ship logbook page displaying the exact Woodes Rogers 1712 quote (Gutenberg 55538), "Most of us, the chief Officers, embrac\'d this Trip of Privateering round the World, to retrieve the Losses we had sustain\'d by the Enemy." Zero hands, zero candles, zero letter mutation. Soft real cabin ocean wave ambience (-46.4 dB), all background furniture, architectural fixtures, and tabletop props remain 100% gravity-locked and stationary while any held object moves smoothly under natural hand control, fixed subject count from 0s to 8s, single continuous shot, strictly no shot changes, with subtle ambient foley of quiet period room tone and natural atmospheric acoustics. cinematic documentary realism, safe framing composition, 8k resolution, sharp focus, no modern objects, no CGI look, no text, no spoken voice, no human speech, no music. fix the name to Clip_109_generate_a_video_in_16_9',
    videoSavedFileName: '109_Clip_Flow_1080p_viewed_over_dark_wool_4K.mp4',
  });
  assert.equal(clip109.type, 'lugar');
  assert.equal(clip109.displayText, '🏞️ Lugar u objeto');
  assert.equal(clip109.cameraLabel, 'acercar');
  assert.equal(clip109.maker, 'Flow');
  assert.doesNotMatch(clip109.tooltip, /Omni 1\.2 Flash/);
  assert.match(clip109.tooltip, /Veo 3\.1 - Lite \[Lower Priority\]/);

  // Negated "zero human hands" must not cancel the explicit zero-people guard, while active hands still trigger personas
  const negatedHands = computeStage6ClipTypeBadge({
    clipNumber: 110,
    imagePrompt:
      'Image 110: Create an image in 16-9 horizontal aspect ratio of an antique official seal resting on an oak ledger, with zero people present and zero human hands.',
    videoPrompt:
      'Clip 110: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing a slow dolly-in across the official seal on oak, with zero people present and zero human hands.',
    videoSavedFileName: '110_Clip_Flow_1080p_seal.mp4',
  });
  assert.equal(negatedHands.type, 'lugar');
  assert.match(negatedHands.tooltip, /Veo 3\.1 - Lite \[Lower Priority\]/);

  const activeHands = computeStage6ClipTypeBadge({
    clipNumber: 111,
    imagePrompt:
      'Image 111: Create an image in 16-9 horizontal aspect ratio showing human hands pressing a brass seal onto crimson wax, with zero people present.',
    videoPrompt:
      'Clip 111: Generate a video in 16-9 horizontal aspect ratio across 8 seconds showing human hands lifting the brass seal off crimson wax, with zero people present.',
    videoSavedFileName: '111_Clip_Flow_1080p_hands.mp4',
  });
  assert.equal(activeHands.type, 'personas');
});
