import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  FLOW_BATCH_MAX_SIZE,
  chunkFlowBatch,
  flowInitialImageName,
  flowVideoClipName,
  buildFlowRefsBatchPrompt,
  buildFlowInitialImagesBatchPrompt,
  buildFlowPortalPlatesBatchPrompt,
  buildFlowVideosBatchPrompt,
  buildFlowDeleteAndRedoPrompt,
  parseDevToolsActivePortFile,
} from '../server/flowCdpDriver';
import { resolveClipFlowVideoEngine } from '../src/utils/smartParsers';
import { sheetsRule } from '../src/utils/characterSheets';

test('chunkFlowBatch splits items cleanly into closed batches of at most 10', () => {
  const items = Array.from({ length: 25 }, (_, i) => i + 1);
  const batches = chunkFlowBatch(items);
  assert.equal(FLOW_BATCH_MAX_SIZE, 10);
  assert.deepEqual(
    batches.map((b) => b.length),
    [10, 10, 5]
  );
  assert.deepEqual(batches[0], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(batches[2], [21, 22, 23, 24, 25]);
});

test('flow media naming matches exact Flow conventions for 16:9 and 9:16', () => {
  assert.equal(flowInitialImageName(7, '16:9', false), 'Inicial_7_create_an_image_in_16_9');
  assert.equal(flowInitialImageName(12, '16:9', true), 'Broll_12_create_an_image_in_16_9');
  assert.equal(flowInitialImageName(3, '9:16', false), 'Inicial_3_create_an_image_in_9_16');
  assert.equal(flowVideoClipName(7, '16:9'), 'Clip_7_generate_a_video_in_16_9');
  assert.equal(flowVideoClipName(3, '9:16'), 'Clip_3_generate_a_video_in_9_16');
});

test('buildFlowInitialImagesBatchPrompt uses Nano Banana 3 (0 credits) and marks B-rolls image-only', () => {
  const prompt = buildFlowInitialImagesBatchPrompt(
    [
      { clipNumber: 1, imagePrompt: 'Create an image of @Nassau_Harbor_1718 at dawn.', isStaticBroll: false },
      { clipNumber: 2, imagePrompt: 'Create an image of an empty courtroom.', isStaticBroll: true },
    ],
    '16:9'
  );
  assert.match(prompt, /Nano Banana 3/i);
  assert.match(prompt, /0 credits/i);
  assert.match(prompt, /Inicial_1_create_an_image_in_16_9/);
  assert.match(prompt, /Broll_2_create_an_image_in_16_9/);
  assert.match(prompt, /\[IMAGE ONLY — DO NOT GENERATE VIDEO CLIP\]/);
  assert.match(prompt, /Do NOT generate any video clips in this turn/i);
});

test('buildFlowVideosBatchPrompt routes Lower Priority vs Omni 1.2 Flash cleanly and links @Inicial_N', () => {
  const lowerPrompt = buildFlowVideosBatchPrompt(
    [{ clipNumber: 4, videoPrompt: 'Slow aerial push over moonlit harbor, no people.', durationSec: 8 }],
    'VEO_3_1_LITE_LOWER_PRIORITY',
    '16:9'
  );
  assert.match(lowerPrompt, /Veo 3\.1 - Lite \[Lower Priority\]/);
  assert.match(lowerPrompt, /0 credits/);
  assert.match(lowerPrompt, /@Inicial_4_create_an_image_in_16_9/);
  assert.match(lowerPrompt, /Clip_4_generate_a_video_in_16_9/);

  const omniPrompt = buildFlowVideosBatchPrompt(
    [{ clipNumber: 5, videoPrompt: 'Two sailors brace on deck during storm.', durationSec: 8 }],
    'OMNI_1_1_FLASH',
    '16:9'
  );
  assert.match(omniPrompt, /Omni 1\.2 Flash/);
  assert.doesNotMatch(omniPrompt, /Lower Priority/);
  assert.match(omniPrompt, /@Inicial_5_create_an_image_in_16_9/);
  assert.match(omniPrompt, /Clip_5_generate_a_video_in_16_9/);
});

test('buildFlowDeleteAndRedoPrompt explicitly instructs Flow Agent to delete old defective copies first', () => {
  const redo = buildFlowDeleteAndRedoPrompt(
    [
      {
        oldName: 'Inicial_9_create_an_image_in_16_9',
        kind: 'image',
        fixReason: 'Apareció un castillo de piedra anacrónico en la costa',
        prompt: 'Wild undeveloped Jamaican limestone coast at night, zero castles.',
        modelLabel: 'Nano Banana 3',
      },
    ],
    '16:9'
  );
  assert.match(redo, /permanently delete \(move to trash\)/i);
  assert.match(redo, /Inicial_9_create_an_image_in_16_9/);
  assert.match(redo, /CRITICAL FIX REQUIRED/i);
  assert.match(redo, /Nano Banana 3/);
});

test('buildFlowRefsBatchPrompt includes 6-view 3x2 grid and exact @Tag identifiers', () => {
  const txt = buildFlowRefsBatchPrompt(
    [{ tag: '@Female_Pirate_Boarder_A_1720', prompt: 'Create a 6-view character sheet...' }],
    '16:9'
  );
  assert.match(txt, /Nano Banana 3/);
  assert.match(txt, /3x2 grid/);
  assert.match(txt, /@Female_Pirate_Boarder_A_1720/);
});

// The sheets of the characters (12/24/2026): said next to each picture of the order, and only there
const PRINTER = { tag: '@Kingston_Colonial_Printer_1721', who: 'the 42-year-old printer' };
const PIRATE = { tag: '@Female_Pirate_Boarder_A_1720', who: 'the 24-year-old female pirate' };
const PRINTER_LABEL = '[Reference images: @Kingston_Colonial_Printer_1721 = the 42-year-old printer] ';
/** The same order with the sheets said: one line more in its header, and a label in the pictures that have them. */
const withSheets = (plain: string, after: string, labels: Array<[string, string]>) => {
  let out = plain.replace(`${after}\n`, () => `${after}\n${sheetsRule([{ sheets: [PRINTER] }])[0]}\n`);
  for (const [before, label] of labels) out = out.replace(before, () => label + before);
  return out;
};
const CITES = 'Reuse the exact @Reference sheets already in this project whenever a prompt cites an @Tag.';

test('an order for pictures without character sheets is, letter by letter, the one of before; with them, each picture says its own', () => {
  const clips = [
    { clipNumber: 1, imagePrompt: 'a printer at his press. fix the name to Inicial_1', isStaticBroll: false },
    { clipNumber: 2, imagePrompt: 'an old map', isStaticBroll: true },
  ];
  const plain = [
    'Act as a historian and documentary director of photography.',
    'Use Nano Banana 3 (16:9 horizontal, 1 image per prompt, 0 credits) to generate ALL 2 of these starting-frame / B-roll images.',
    CITES,
    'Mandatory: rename every generated image strictly to its exact name (Inicial_1_create_an_image_in_16_9, Broll_2_create_an_image_in_16_9).',
    'Do NOT generate any video clips in this turn — ONLY generate the images.',
    '',
    'Image 1 [Image Name: Inicial_1_create_an_image_in_16_9]: a printer at his press. fix the name to Inicial_1_create_an_image_in_16_9',
    '',
    'Image 2 [Image Name: Broll_2_create_an_image_in_16_9]: an old map [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to Broll_2_create_an_image_in_16_9',
  ].join('\n');
  assert.equal(buildFlowInitialImagesBatchPrompt(clips, '16:9'), plain);
  assert.equal(buildFlowInitialImagesBatchPrompt(clips.map((c) => ({ ...c, sheets: [] })), '16:9'), plain);
  assert.equal(
    buildFlowInitialImagesBatchPrompt([{ ...clips[0], sheets: [PRINTER, PIRATE] }, clips[1]], '16:9'),
    withSheets(plain, CITES, [['[Image Name: Inicial_1', '[Reference images: @Kingston_Colonial_Printer_1721 = the 42-year-old printer; @Female_Pirate_Boarder_A_1720 = the 24-year-old female pirate] ']])
  );

  const plates = [
    { clipNumber: 12, plate: 'A' as const, prompt: 'a wet window' },
    { clipNumber: 12, plate: 'B' as const, prompt: 'the printer beyond it' },
  ];
  const twoPlates = [
    'Act as a historian and documentary director of photography.',
    'Use Nano Banana 3 (9:16 vertical, 1 image per prompt, 0 credits) to generate ALL 2 of these still plates.',
    'They are pairs: plate A is the near side of a glass, mirror, eye, water surface or opening, centred in the frame, and plate B is the scene just beyond it, with the same focal perspective and coherent lighting.',
    CITES,
    'Mandatory: rename every generated image strictly to its exact name (PlacaA_12_create_an_image_in_9_16, PlacaB_12_create_an_image_in_9_16).',
    'Do NOT generate any video clips in this turn — ONLY generate the images.',
    '',
    'Image 12A [Image Name: PlacaA_12_create_an_image_in_9_16]: a wet window [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to PlacaA_12_create_an_image_in_9_16',
    '',
    'Image 12B [Image Name: PlacaB_12_create_an_image_in_9_16]: the printer beyond it [IMAGE ONLY — DO NOT GENERATE VIDEO CLIP] fix the name to PlacaB_12_create_an_image_in_9_16',
  ].join('\n');
  assert.equal(buildFlowPortalPlatesBatchPrompt(plates, '9:16'), twoPlates);
  assert.equal(buildFlowPortalPlatesBatchPrompt([plates[0], { ...plates[1], sheets: [PRINTER] }], '9:16'), withSheets(twoPlates, CITES, [['[Image Name: PlacaB_12', PRINTER_LABEL]]));
});

test('a picture made again says its sheets too, and a video never does', () => {
  const image = { oldName: 'Inicial_9_x', kind: 'image' as const, fixReason: 'otra cara', prompt: 'the printer', modelLabel: 'Nano Banana 3' };
  const clip = { oldName: 'Clip_9_x', kind: 'video' as const, fixReason: '', prompt: 'he works', modelLabel: 'M', startingFrame: 'Inicial_9_x', durationSec: 8 };
  const last = 'Then immediately regenerate ALL 2 replacement item(s) in 16:9 with the fixes noted below, renaming each new item strictly to its exact original name.';
  const plain = [
    'First, permanently delete (move to trash) these defective/old items from this project so there are ZERO duplicates or confusion: Inicial_9_x, Clip_9_x.',
    last,
    '',
    'REDO Inicial_9_x [Model: Nano Banana 3] : CRITICAL FIX REQUIRED (failed previous visual check): otra cara. the printer fix the name to Inicial_9_x',
    '',
    'REDO Clip_9_x [Model: M] [Starting Frame: @Inicial_9_x] [Duration: 8s] : he works fix the name to Clip_9_x',
  ].join('\n');
  assert.equal(buildFlowDeleteAndRedoPrompt([image, clip], '16:9'), plain);
  assert.equal(buildFlowDeleteAndRedoPrompt([{ ...image, sheets: [PRINTER] }, clip], '16:9'), withSheets(plain, last, [[': CRITICAL FIX', PRINTER_LABEL]]));
  const videos = buildFlowVideosBatchPrompt([{ clipNumber: 5, videoPrompt: 'the 42-year-old printer works', durationSec: 8, sheets: [PRINTER] } as any], 'OMNI_1_1_FLASH', '16:9');
  assert.doesNotMatch(videos, /Reference images|@Kingston/);
});

test('resolveClipFlowVideoEngine routes people clips to Omni 1.2 Flash and empty scenes to Lower Priority', () => {
  const refs = [
    { id: '1', tag: '@Female_Pirate_Boarder_A_1720', category: 'persona' as const, description: '', prompt: '', isCreated: true },
    { id: '2', tag: '@Nassau_Harbor_1718', category: 'lugar' as const, description: '', prompt: '', isCreated: true },
  ];
  assert.equal(
    resolveClipFlowVideoEngine(
      { imagePrompt: 'Wide shot of @Nassau_Harbor_1718 at dawn, empty shoreline, zero people.', videoPrompt: 'Gentle waves lapping timber pilings, no people.' },
      'HYBRID_PEOPLE_OMNI_REST_LOWER',
      refs
    ),
    'VEO_3_1_LITE_LOWER_PRIORITY'
  );
  assert.equal(
    resolveClipFlowVideoEngine(
      { imagePrompt: 'Medium shot of @Female_Pirate_Boarder_A_1720 gripping the oak rail.', videoPrompt: 'She turns her gaze toward the dark sea.' },
      'HYBRID_PEOPLE_OMNI_REST_LOWER',
      refs
    ),
    'OMNI_1_1_FLASH'
  );
});

test('parseDevToolsActivePortFile parses valid Chrome DevToolsActivePort and rejects malformed files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-cdp-test-'));
  try {
    const valid = path.join(tmpDir, 'DevToolsActivePort');
    fs.writeFileSync(valid, '54321\n/devtools/browser/abc-123\n', 'utf8');
    assert.deepEqual(parseDevToolsActivePortFile(valid), { port: 54321, wsPath: '/devtools/browser/abc-123' });

    const invalid = path.join(tmpDir, 'bad');
    fs.writeFileSync(invalid, 'not-a-port\nfoo', 'utf8');
    assert.equal(parseDevToolsActivePortFile(invalid), null);
    assert.equal(parseDevToolsActivePortFile(path.join(tmpDir, 'missing')), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
