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
  buildFlowVideosBatchPrompt,
  buildFlowDeleteAndRedoPrompt,
  parseDevToolsActivePortFile,
} from '../server/flowCdpDriver';
import { resolveClipFlowVideoEngine } from '../src/utils/smartParsers';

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
