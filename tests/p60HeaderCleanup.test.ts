// P6.0: Unified operational header cleanup tests.
// Covers engine selection/inference, legacy/corrupted headers, idempotency,
// portal/VFX first-scene preservation, client vs server mode semantics,
// cross-compatibility with existing src/types.ts and server.ts sanitizers,
// bounded memoization cache, and static hygiene checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { transformSync } from 'esbuild';

import {
  DEFAULT_OPERATIONAL_HEADER_CORE,
  FLOW_BATCH_CREATE_LINE,
  FLOW_BATCH_DIVIDE_LINE,
  applyFlowBatchOrder,
  applyFlowVideoEngineToDirectiveTextCore,
  clearOperationalHeaderCacheForTest,
  ensureOperationalHeaderInText,
  getCleanOperationalHeaderCached,
  inferOperationalHeaderEngine,
  isKnownOperationalHeaderLine,
  isOperationalHeaderIncompleteOrLegacy,
  sanitizeOperationalHeaderCore,
  stripLeadingKnownHeaderLines,
  type FlowOperationalEngine,
} from '../src/utils/operationalHeader';
import { DEFAULT_OPERATIONAL_HEADER, sanitizeOperationalHeader } from '../src/types';

register('./sync/assetStubHooks.mjs', import.meta.url);
const { ensureOperationalHeaderInRawClips } = await import('../src/utils/smartParsers');

const ROOT = path.resolve(process.cwd());
const ENGINES: FlowOperationalEngine[] = [
  'HYBRID_PEOPLE_OMNI_REST_LOWER',
  'VEO_3_1_LITE_LOWER_PRIORITY',
  'OMNI_1_1_FLASH',
];

function loadServerHeaderFns() {
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8');
  const start = serverSrc.indexOf('const FLOW_BATCH_CREATE_LINE =');
  const end = serverSrc.indexOf('/**\n * §3 step 4', start);
  assert.ok(start >= 0 && end > start, 'Expected header block in server.ts');
  const block = serverSrc.slice(start, end);
  const { code } = transformSync(
    `(function () { ${block}\nreturn { DEFAULT_OPERATIONAL_HEADER_SERVER, sanitizeOperationalHeaderServer, ensureOperationalHeaderText }; })()`,
    { loader: 'ts' }
  );
  return (0, eval)(code) as {
    DEFAULT_OPERATIONAL_HEADER_SERVER: string;
    sanitizeOperationalHeaderServer: (h?: string, e?: FlowOperationalEngine) => string;
    ensureOperationalHeaderText: (raw: string, h?: string, e?: FlowOperationalEngine) => string;
  };
}

const S = loadServerHeaderFns();

test('unified canonical header contains both newer historical wording resolutions', () => {
  // 2fd79da9b (2026-11-15, Video 77): no @Reference tag in the opening phrase
  assert.ok(
    DEFAULT_OPERATIONAL_HEADER_CORE.includes(
      'Use the reference images of locations and anonymous role sheets'
    )
  );
  assert.ok(!DEFAULT_OPERATIONAL_HEADER_CORE.includes('Use the @Reference images'));

  // 67bfdce23 (2026-11-21): explicit two-shot hard-cut rule
  assert.ok(
    DEFAULT_OPERATIONAL_HEADER_CORE.includes(
      "two shots joined by one hard cut — because that row's narration moves to another place, subject or moment; Static B-Roll plates, historical support shots and Clip 1 are always a single shot"
    )
  );
  assert.ok(!DEFAULT_OPERATIONAL_HEADER_CORE.includes('two 5-second shots each'));
  assert.equal(isOperationalHeaderIncompleteOrLegacy(DEFAULT_OPERATIONAL_HEADER_CORE), false);
});

test('zero ping-pong: both legacy src/types.ts and server.ts preserve unified header byte-for-byte', () => {
  for (const engine of ENGINES) {
    const unified = sanitizeOperationalHeaderCore(DEFAULT_OPERATIONAL_HEADER_CORE, engine);
    assert.equal(
      sanitizeOperationalHeader(unified, engine),
      unified,
      `src/types.ts drifted for ${engine}`
    );
    assert.equal(
      S.sanitizeOperationalHeaderServer(unified, engine),
      unified,
      `server.ts drifted for ${engine}`
    );
    assert.equal(
      sanitizeOperationalHeader(unified),
      unified,
      `src/types.ts auto-engine drifted for ${engine}`
    );
    assert.equal(
      S.sanitizeOperationalHeaderServer(unified),
      unified,
      `server.ts auto-engine drifted for ${engine}`
    );
  }
});

test('all 3 engines produce distinct report, engine, and starting-frame lines and infer cleanly', () => {
  const hybrid = sanitizeOperationalHeaderCore('', 'HYBRID_PEOPLE_OMNI_REST_LOWER');
  const lower = sanitizeOperationalHeaderCore('', 'VEO_3_1_LITE_LOWER_PRIORITY');
  const omni = sanitizeOperationalHeaderCore('', 'OMNI_1_1_FLASH');

  assert.match(hybrid, /Use Omni 1\.2 Flash exclusively for video clips featuring people/i);
  assert.match(hybrid, /Veo 3\.1 - Lite \[Lower Priority\] for all remaining video clips/i);
  assert.match(hybrid, /especially with Omni 1\.2 Flash/i);

  assert.match(lower, /Use Veo 3\.1 - Lite \[Lower Priority\] exclusively for 100% of all video clips/i);
  assert.doesNotMatch(lower, /Omni 1\.2 Flash/i);
  assert.match(lower, /with Veo 3\.1 - Lite \[Lower Priority\], use ONLY/i);

  assert.match(omni, /Use Omni 1\.2 Flash exclusively for 100% of all video clips/i);
  assert.doesNotMatch(omni, /Veo 3\.1 - Lite \[Lower Priority\]/i);
  assert.match(omni, /with Omni 1\.2 Flash, use ONLY/i);

  // Auto-inference when engine is omitted
  assert.equal(inferOperationalHeaderEngine(hybrid), 'HYBRID_PEOPLE_OMNI_REST_LOWER');
  assert.equal(inferOperationalHeaderEngine(lower), 'VEO_3_1_LITE_LOWER_PRIORITY');
  assert.equal(inferOperationalHeaderEngine(omni), 'OMNI_1_1_FLASH');
  assert.equal(inferOperationalHeaderEngine(''), 'HYBRID_PEOPLE_OMNI_REST_LOWER');
  assert.equal(sanitizeOperationalHeaderCore(lower), lower);
  assert.equal(sanitizeOperationalHeaderCore(omni), omni);
  assert.equal(sanitizeOperationalHeaderCore(hybrid), hybrid);
});

test('legacy Spanish headers, corrupted headers, Nano Banana 2.1 casing, and old batch wording normalize cleanly', () => {
  const legacyEs = 'Actúa como un historiador profesional. Cambia los nombres del 1 al 10.';
  assert.equal(isOperationalHeaderIncompleteOrLegacy(legacyEs), true);
  assert.equal(sanitizeOperationalHeaderCore(legacyEs), DEFAULT_OPERATIONAL_HEADER_CORE);

  const corrupted = 'Act as a historian. Just do whatever.';
  assert.equal(sanitizeOperationalHeaderCore(corrupted, 'OMNI_1_1_FLASH'), sanitizeOperationalHeaderCore('', 'OMNI_1_1_FLASH'));

  const oldBatchAndNb21 = DEFAULT_OPERATIONAL_HEADER_CORE
    .replace(FLOW_BATCH_CREATE_LINE, 'Create the images first and then create video clips ONLY for scenes that include a "Clip XX:" prompt (using each corresponding image as the starting frame).')
    .replace(FLOW_BATCH_DIVIDE_LINE, 'Divide the generation into batches of 5 and ask me before continuing.')
    .replace(/Nano Banana 3/g, 'Nano Banana 2.1');

  const fixed = sanitizeOperationalHeaderCore(oldBatchAndNb21);
  assert.ok(fixed.includes(FLOW_BATCH_CREATE_LINE));
  assert.ok(fixed.includes(FLOW_BATCH_DIVIDE_LINE));
  assert.doesNotMatch(fixed, /Nano Banana 2\.1/i);
  assert.match(fixed, /Nano Banana 3/);
  assert.equal(applyFlowBatchOrder(fixed), fixed);
});

test('strict idempotency across synthetic, incomplete, complete, portal, and VFX inputs', () => {
  const samples = [
    '',
    '   ',
    'Actúa como un historiador y haz todo.',
    'Random plain note without scene 1',
    DEFAULT_OPERATIONAL_HEADER,
    DEFAULT_OPERATIONAL_HEADER_CORE,
    S.DEFAULT_OPERATIONAL_HEADER_SERVER,
    'Image 01: Create an image of a ship at dawn.\n\nClip 01: Generate a video of waves.',
    'Image 01A [Engine: LAB2_VFX] [Portal: EYE_PORTAL]: window.\n\nImage 01B: sea.\n\nVFX 01 (00:00 - 00:06): zoom.',
    'VFX 01 (00:00 - 00:06) [Engine: LAB2_VFX]: pass through glass.\n\nImage 01A: glass.',
    'Old junk header\n\nImage 01: harbor.\n\nClip 01: slow pan.',
  ];

  const modePairs = [
    { emptyResult: 'header' as const, unknownBodyMode: 'prepend' as const },
    { emptyResult: 'empty' as const, unknownBodyMode: 'sanitize' as const },
  ];

  for (const engine of ENGINES) {
    for (const sample of samples) {
      const s1 = sanitizeOperationalHeaderCore(sample, engine);
      const s2 = sanitizeOperationalHeaderCore(s1, engine);
      assert.equal(s2, s1, `sanitize not idempotent for engine=${engine} sample=${sample.slice(0, 40)}`);

      const d1 = applyFlowVideoEngineToDirectiveTextCore(sample, engine);
      const d2 = applyFlowVideoEngineToDirectiveTextCore(d1, engine);
      assert.equal(d2, d1, `directive not idempotent for engine=${engine} sample=${sample.slice(0, 40)}`);

      for (const opts of modePairs) {
        const e1 = ensureOperationalHeaderInText(sample, DEFAULT_OPERATIONAL_HEADER_CORE, engine, opts);
        const e2 = ensureOperationalHeaderInText(e1, DEFAULT_OPERATIONAL_HEADER_CORE, engine, opts);
        assert.equal(
          e2,
          e1,
          `ensure not idempotent for engine=${engine} mode=${opts.emptyResult}/${opts.unknownBodyMode} sample=${sample.slice(0, 40)}`
        );
      }
    }
  }
});

test('portal and VFX first scenes are preserved across ensure, smartParsers, and applyFlowVideoEngineToDirectiveTextCore', () => {
  const portalBody =
    'Image 01A [Engine: LAB2_VFX] [Portal: EYE_PORTAL]: Create an image of a glass window.\n\nImage 01B: sea.\n\nVFX 01 (00:00 - 00:06) [Engine: LAB2_VFX]: camera passes through.';
  const vfxFirstBody =
    'VFX 01 (00:00 - 00:06) [Engine: LAB2_VFX]: camera passes through.\n\nImage 01A: glass.\n\nImage 01B: sea.';

  for (const body of [portalBody, vfxFirstBody]) {
    const withOldHeader = `Act as a historian, an old header.\n\n${body}`;
    const expectedHeader = sanitizeOperationalHeaderCore(DEFAULT_OPERATIONAL_HEADER_CORE, 'OMNI_1_1_FLASH');
    const expected = `${expectedHeader}\n\n${body}`;

    assert.equal(
      ensureOperationalHeaderInText(withOldHeader, DEFAULT_OPERATIONAL_HEADER_CORE, 'OMNI_1_1_FLASH'),
      expected
    );
    assert.equal(
      ensureOperationalHeaderInRawClips(withOldHeader, DEFAULT_OPERATIONAL_HEADER_CORE, 'OMNI_1_1_FLASH'),
      expected
    );
    assert.equal(
      applyFlowVideoEngineToDirectiveTextCore(withOldHeader, 'OMNI_1_1_FLASH'),
      expected
    );
    assert.equal(
      ensureOperationalHeaderInText(withOldHeader, DEFAULT_OPERATIONAL_HEADER_CORE, 'OMNI_1_1_FLASH', {
        emptyResult: 'empty',
        unknownBodyMode: 'sanitize',
      }),
      expected
    );
  }
});

test('client vs server option modes preserve exact emptyResult and unknownBodyMode semantics', () => {
  const cleanHybrid = sanitizeOperationalHeaderCore(DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER');

  // Empty input
  assert.equal(
    ensureOperationalHeaderInText('', DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    cleanHybrid
  );
  assert.equal(
    ensureOperationalHeaderInText('', DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER', {
      emptyResult: 'empty',
      unknownBodyMode: 'sanitize',
    }),
    ''
  );
  assert.equal(S.ensureOperationalHeaderText('', DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'), '');

  // Unknown body without scene 1 is preserved verbatim (never dropped to prevent data loss)
  const unknownNote = 'Notes about upcoming documentary scenes.';
  assert.equal(
    ensureOperationalHeaderInText(unknownNote, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    `${cleanHybrid}\n\n${unknownNote}`
  );
  assert.equal(
    ensureOperationalHeaderInText(unknownNote, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER', {
      emptyResult: 'empty',
      unknownBodyMode: 'sanitize',
    }),
    `${cleanHybrid}\n\n${unknownNote}`
  );

  // Header-only input with a different engine
  assert.equal(
    ensureOperationalHeaderInText(
      DEFAULT_OPERATIONAL_HEADER_CORE,
      DEFAULT_OPERATIONAL_HEADER_CORE,
      'VEO_3_1_LITE_LOWER_PRIORITY'
    ),
    sanitizeOperationalHeaderCore('', 'VEO_3_1_LITE_LOWER_PRIORITY')
  );
});

test('Skeptic blockers: never drops scenes starting after 01, sentences with "del 1 al 10", or scenes before 01', () => {
  const cleanHybrid = sanitizeOperationalHeaderCore(DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER');

  // 1. Every canonical header line for all 3 engines is explicitly recognized
  for (const engine of ENGINES) {
    const h = sanitizeOperationalHeaderCore(DEFAULT_OPERATIONAL_HEADER_CORE, engine);
    for (const line of h.split('\n')) {
      assert.equal(
        isKnownOperationalHeaderLine(line),
        true,
        `expected header line recognized for ${engine}: ${line.slice(0, 60)}`
      );
    }
  }

  // 2. Blocker 1: list starting at Image 02 (never wiped to header-only, client OR server options)
  const startsAt02 = 'Image 02: Puerto\nClip 02: Barco navegando';
  for (const opts of [
    undefined,
    { emptyResult: 'empty' as const, unknownBodyMode: 'sanitize' as const },
  ]) {
    assert.equal(
      ensureOperationalHeaderInText(startsAt02, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER', opts),
      `${cleanHybrid}\n\n${startsAt02}`
    );
  }
  assert.equal(ensureOperationalHeaderInRawClips(startsAt02), `${cleanHybrid}\n\n${startsAt02}`);
  assert.equal(applyFlowVideoEngineToDirectiveTextCore(startsAt02), `${cleanHybrid}\n\n${startsAt02}`);

  // 3. Blocker 2: documentary sentence containing "del 1 al 10" (never treated as legacy header)
  const withDel1Al10 = 'Image 12: Los pasajeros del 1 al 10 esperan en el muelle';
  assert.equal(isKnownOperationalHeaderLine(withDel1Al10), false);
  assert.equal(stripLeadingKnownHeaderLines(withDel1Al10), withDel1Al10);
  for (const opts of [
    undefined,
    { emptyResult: 'empty' as const, unknownBodyMode: 'sanitize' as const },
  ]) {
    assert.equal(
      ensureOperationalHeaderInText(withDel1Al10, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER', opts),
      `${cleanHybrid}\n\n${withDel1Al10}`
    );
  }
  assert.equal(ensureOperationalHeaderInRawClips(withDel1Al10), `${cleanHybrid}\n\n${withDel1Al10}`);
  assert.equal(applyFlowVideoEngineToDirectiveTextCore(withDel1Al10), `${cleanHybrid}\n\n${withDel1Al10}`);
  // Even a standalone unknown line containing "del 1 al 10" is kept verbatim
  const proseDel1Al10 = 'Los pasajeros del 1 al 10 suben al bote antes del amanecer.';
  assert.equal(isKnownOperationalHeaderLine(proseDel1Al10), false);
  assert.equal(
    ensureOperationalHeaderInText(proseDel1Al10, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    `${cleanHybrid}\n\n${proseDel1Al10}`
  );

  // 4. Blocker 3: scene before Image 01 is never sliced off
  const before01 = 'Image 02: Puerto\nImage 01: Estación';
  for (const opts of [
    undefined,
    { emptyResult: 'empty' as const, unknownBodyMode: 'sanitize' as const },
  ]) {
    assert.equal(
      ensureOperationalHeaderInText(before01, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER', opts),
      `${cleanHybrid}\n\n${before01}`
    );
  }
  assert.equal(ensureOperationalHeaderInRawClips(before01), `${cleanHybrid}\n\n${before01}`);
  assert.equal(applyFlowVideoEngineToDirectiveTextCore(before01), `${cleanHybrid}\n\n${before01}`);

  // 5. Unknown line before scenes is preserved verbatim (never dropped)
  const unknownThenScene = 'Custom director note before scenes\n\nImage 01: harbor.';
  assert.equal(
    ensureOperationalHeaderInText(unknownThenScene, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    `${cleanHybrid}\n\n${unknownThenScene}`
  );
  // Real legacy Spanish header-only lines ARE still recognized and replaced
  const legacyEsOnly = 'Actúa como un historiador profesional.\nCambia los nombres de los clips del 1 al 10.';
  assert.equal(stripLeadingKnownHeaderLines(legacyEsOnly), '');
  assert.equal(
    ensureOperationalHeaderInText(legacyEsOnly, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    cleanHybrid
  );
});

test('Skeptic R2: exact full-line header match and classic CR (\\r) line separators never lose text', () => {
  const cleanHybrid = sanitizeOperationalHeaderCore(DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER');

  // 1. Narrative sentence starting like an instruction must be preserved verbatim
  const narrativePrefix = 'Actúa como un historiador, pero en realidad falsifica documentos.\nImage 12: El archivo secreto';
  assert.equal(
    isKnownOperationalHeaderLine('Actúa como un historiador, pero en realidad falsifica documentos.'),
    false
  );
  assert.equal(stripLeadingKnownHeaderLines(narrativePrefix), narrativePrefix);
  assert.equal(
    ensureOperationalHeaderInText(narrativePrefix, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    `${cleanHybrid}\n\n${narrativePrefix}`
  );
  assert.equal(
    ensureOperationalHeaderInText(narrativePrefix, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER', {
      emptyResult: 'empty',
      unknownBodyMode: 'sanitize',
    }),
    `${cleanHybrid}\n\n${narrativePrefix}`
  );
  assert.equal(applyFlowVideoEngineToDirectiveTextCore(narrativePrefix), `${cleanHybrid}\n\n${narrativePrefix}`);

  // 2. Classic CR (\r) line breaks must split lines so scenes are never swallowed into the header line
  const crWithLegacy = 'Actúa como un historiador\rImage 02: Puerto\rClip 02: Barco navegando';
  assert.equal(stripLeadingKnownHeaderLines(crWithLegacy), 'Image 02: Puerto\nClip 02: Barco navegando');
  assert.equal(
    ensureOperationalHeaderInText(crWithLegacy, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    `${cleanHybrid}\n\nImage 02: Puerto\nClip 02: Barco navegando`
  );
  assert.equal(
    applyFlowVideoEngineToDirectiveTextCore(crWithLegacy),
    `${cleanHybrid}\n\nImage 02: Puerto\nClip 02: Barco navegando`
  );

  // 3. Combination: CR separator + narrative line starting like an instruction
  const crNarrative = 'Actúa como un historiador, pero en realidad falsifica documentos.\rImage 12: El archivo secreto';
  assert.equal(
    stripLeadingKnownHeaderLines(crNarrative),
    'Actúa como un historiador, pero en realidad falsifica documentos.\nImage 12: El archivo secreto'
  );
  assert.equal(
    ensureOperationalHeaderInText(crNarrative, DEFAULT_OPERATIONAL_HEADER_CORE, 'HYBRID_PEOPLE_OMNI_REST_LOWER'),
    `${cleanHybrid}\n\nActúa como un historiador, pero en realidad falsifica documentos.\nImage 12: El archivo secreto`
  );
});

test('bounded cache matches pure sanitizer across engines, eviction (>40 keys), and oversized (>16KB) inputs', () => {
  clearOperationalHeaderCacheForTest();
  for (let i = 0; i < 45; i++) {
    const engine = ENGINES[i % ENGINES.length];
    const header = `${DEFAULT_OPERATIONAL_HEADER_CORE}\n#variant-${i}`;
    assert.equal(
      getCleanOperationalHeaderCached(header, engine),
      sanitizeOperationalHeaderCore(header, engine),
      `mismatch for variant ${i}`
    );
  }
  const bigInput = `${DEFAULT_OPERATIONAL_HEADER_CORE}\n${'x'.repeat(17000)}`;
  assert.equal(
    getCleanOperationalHeaderCached(bigInput, 'OMNI_1_1_FLASH'),
    sanitizeOperationalHeaderCore(bigInput, 'OMNI_1_1_FLASH')
  );
  // Cached repeat returns exact value
  const small = sanitizeOperationalHeaderCore('', 'VEO_3_1_LITE_LOWER_PRIORITY');
  assert.equal(getCleanOperationalHeaderCached(small, 'VEO_3_1_LITE_LOWER_PRIORITY'), small);
  assert.equal(getCleanOperationalHeaderCached(small, 'VEO_3_1_LITE_LOWER_PRIORITY'), small);
  clearOperationalHeaderCacheForTest();
});

test('static hygiene: operationalHeader.ts has zero external/runtime imports and App.tsx has no duplicate direct calls', () => {
  const helperSrc = fs.readFileSync(path.join(ROOT, 'src/utils/operationalHeader.ts'), 'utf8');
  assert.doesNotMatch(
    helperSrc,
    /^\s*import\s+/m,
    'src/utils/operationalHeader.ts must remain dependency-free (zero imports)'
  );
  assert.doesNotMatch(helperSrc, /\b(?:window|document|localStorage|process|fs|Buffer)\b/);

  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(
    appSrc,
    /\bsanitizeOperationalHeader\s*\(/,
    'src/App.tsx must route cleanup through operationalHeader.ts, not call sanitizeOperationalHeader directly'
  );
  assert.doesNotMatch(
    appSrc,
    /applyFlowVideoEngineToDirectiveText\s*\(\s*ensureOperationalHeaderInRawClips\s*\(/,
    'src/App.tsx must not double-run applyFlowVideoEngineToDirectiveText(ensureOperationalHeaderInRawClips(...))'
  );
  assert.match(appSrc, /from '\.\/utils\/operationalHeader'/);
  assert.match(appSrc, /const applyFlowVideoEngineToDirectiveText = applyFlowVideoEngineToDirectiveTextCore;/);
});
