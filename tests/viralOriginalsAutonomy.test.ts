import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseOriginalSceneAudioOptions,
  registerViralOriginalRecipeRoute,
  resolveOriginalSceneNatGain,
} from '../server/viralOriginalRecipe';
import { normalizeViralOriginal, trailerIssues, viralOriginalIssues } from '../server/shortOriginals';
import { resolveViralPiece } from '../server/shortReview';
import { makeTunnelAccessFilter, readCookieValue, tunnelKeyMatches } from '../server/tunnelAccessPaths';
import { isOwnPageOrLocalTool } from '../server/ownPageOnly';
import {
  findForbiddenEditorialWords,
  sanitizeBrandSafeEnglishText,
  suggestBrandSafeReplacement,
} from '../src/utils/brandSafeWords';
import { sanitizeBrandSafeEditorialText } from '../src/utils/smartParsers';
import { validateSplitScreenSpec } from '../server/formatSplitScreen';
import { renderMultiAudio } from '../server/formatMultiAudio';

const sampleRecipe = (extra: Record<string, any> = {}) => ({
  title: 'Empire State Mohawk Test',
  hook: 'High above Manhattan in nineteen thirty.',
  lines: [
    { text: 'High above Manhattan in nineteen thirty.', clips: [1, 2] },
    { text: 'Steel beams swung over open streets.', clips: [3, 4] },
    { text: 'Mohawk crews walked narrow iron girders.', clips: [5, 6] },
    { text: 'Cold wind rattled rivets into place.', clips: [7] },
    { text: 'Would you take that step?', clips: [8] },
  ],
  shots: Array.from({ length: 8 }, (_, i) => ({
    n: i + 1,
    image: `Vertical photorealistic 1930 steelworker scene number ${i + 1} with crisp daylight.`,
    motion: `Slow push toward iron girder ${i + 1}.`,
    hasPeople: i % 2 === 0,
  })),
  musicPrompt: 'Tense minimalist steel percussion underscore',
  socialCaption: 'Mohawk steelworkers in 1930',
  hashtags: '#history #newyork',
  pinnedComment: 'Would you walk that beam?',
  ...extra,
});

test('Point 1: POST /api/viral-clips/original/recipe auth, validation, CAS baseAt & asset preservation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-orig-recipe-'));
  try {
    const originalsDir = path.join(tmp, 'originals');
    const secret = 'orig-tunnel-key-123';
    const isDirectLocal = (req: any) => {
      if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
      const ra = String(req.socket?.remoteAddress || '');
      return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    };
    const authorize = (req: any) => {
      if (isDirectLocal(req)) return isOwnPageOrLocalTool(req, true);
      const provided = String(req.headers['x-huellas-access'] || req.query?.hk || readCookieValue(req, 'huellas_hk') || '').trim();
      return tunnelKeyMatches(provided, secret);
    };
    const globalFilter = makeTunnelAccessFilter({ expectedToken: () => secret, isDirectLocal });

    let clock = 1798500000000;
    const routes = new Map<string, any>();
    const app = { post: (p: string, fn: any) => routes.set(`POST ${p}`, fn) };
    registerViralOriginalRecipeRoute(app, {
      originalsDir,
      docExists: (docId) => docId === 'doc-mohawk',
      authorize,
      now: () => (clock += 1000),
    });

    const call = async (req: any, useGlobal = false) => {
      let status = 200;
      let body: any = null;
      const res: any = {
        status(s: number) { status = s; return res; },
        json(b: any) { body = b; return res; },
        append() {},
      };
      const fullReq = {
        path: '/api/viral-clips/original/recipe',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'localhost:4200' },
        query: {},
        body: {},
        ...req,
      };
      let nexted = !useGlobal;
      if (useGlobal) globalFilter(fullReq, res, () => { nexted = true; });
      if (nexted) await routes.get('POST /api/viral-clips/original/recipe')(fullReq, res);
      return { status, body };
    };

    // 3-env auth fail-closed (with and without global middleware)
    for (const useGlobal of [true, false]) {
      assert.equal((await call({ socket: { remoteAddress: '203.0.113.5' }, headers: {}, body: { docId: 'doc-mohawk', clipId: 'vc-1', recipe: sampleRecipe() } }, useGlobal)).status, 401);
      assert.equal((await call({ socket: { remoteAddress: '203.0.113.5' }, headers: { 'x-huellas-access': 'wrong' }, body: { docId: 'doc-mohawk', clipId: 'vc-1', recipe: sampleRecipe() } }, useGlobal)).status, 401);
      assert.equal((await call({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:4200', origin: 'https://evil.example' }, body: { docId: 'doc-mohawk', clipId: 'vc-1', recipe: sampleRecipe() } }, useGlobal)).status, 401);
    }

    // Validation guards
    assert.equal((await call({ body: { docId: '../escape', clipId: 'vc-1', recipe: sampleRecipe() } })).status, 400);
    assert.equal((await call({ body: { docId: 'doc-mohawk', clipId: '../evil', recipe: sampleRecipe() } })).status, 400);
    assert.equal((await call({ body: { docId: 'doc-missing', clipId: 'vc-1', recipe: sampleRecipe() } })).status, 404);
    assert.equal((await call({ body: { docId: 'doc-mohawk', clipId: 'vc-1', recipe: { title: 'Short', lines: [], shots: [] } } })).status, 400);

    // Create initial recipe (valid remote key)
    const createRes = await call({
      socket: { remoteAddress: '203.0.113.5' },
      headers: { 'x-huellas-access': secret },
      body: { docId: 'doc-mohawk', clipId: 'vc-1', recipe: sampleRecipe() },
    });
    assert.equal(createRes.status, 200);
    const firstAt = createRes.body.at;
    const origFolder = createRes.body.saved.recipe.shotsFolder;
    const origAssetAt = createRes.body.saved.recipe.originalAt;

    // Missing or stale baseAt -> 409 conflict
    assert.equal((await call({ body: { docId: 'doc-mohawk', clipId: 'vc-1', recipe: sampleRecipe({ title: 'No BaseAt' }) } })).status, 409);
    assert.equal((await call({ body: { docId: 'doc-mohawk', clipId: 'vc-1', baseAt: firstAt - 1, recipe: sampleRecipe({ title: 'Stale' }) } })).status, 409);

    // Edit with exact baseAt preserves originalAt & shotsFolder, marks edited shot, archives previous!
    const edited = sampleRecipe({ title: 'Updated Mohawk Title' });
    edited.shots[0].motion = 'Camera holds steady in crisp winter wind.';
    const updRes = await call({
      body: { docId: 'doc-mohawk', clipId: 'vc-1', baseAt: firstAt, resetAssets: 'false', recipe: edited },
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.saved.recipe.title, 'Updated Mohawk Title');
    assert.equal(updRes.body.saved.recipe.originalAt, origAssetAt);
    assert.equal(updRes.body.saved.recipe.shotsFolder, origFolder);
    assert.ok(updRes.body.saved.recipe.shots[0].editedAt > 0);
    assert.equal(updRes.body.saved.recipe.shots[1].editedAt, undefined);
    const backupFile = path.join(originalsDir, 'doc-mohawk', 'anteriores', `vc-1_${firstAt}.json`);
    assert.ok(fs.existsSync(backupFile));

    // Explicit resetAssets: true creates fresh asset folder & originalAt
    const resetRes = await call({
      body: { docId: 'doc-mohawk', clipId: 'vc-1', baseAt: updRes.body.at, resetAssets: true, recipe: edited },
    });
    assert.equal(resetRes.status, 200);
    assert.notEqual(resetRes.body.saved.recipe.originalAt, origAssetAt);
    assert.notEqual(resetRes.body.saved.recipe.shotsFolder, origFolder);

    // Symlink escape in originals/ rejected with 403
    const symDir = path.join(tmp, 'sym-orig');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, symDir);
    const symApp = { post: (p: string, fn: any) => routes.set(`SYM ${p}`, fn) };
    registerViralOriginalRecipeRoute(symApp, { originalsDir: symDir, docExists: () => true, authorize: () => true });
    let sStatus = 200;
    await routes.get('SYM /api/viral-clips/original/recipe')(
      { body: { docId: 'doc-mohawk', clipId: 'vc-2', recipe: sampleRecipe() } },
      { status(s: number) { sStatus = s; return this; }, json() { return this; } }
    );
    assert.equal(sStatus, 403);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Point 2: resolveViralPiece finds mounted videos in originals/ (with/without saved/ entry) and rejects escapes', () => {
  const viralDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-orig-review-'));
  try {
    const savedDir = path.join(viralDir, 'saved');
    const exportsDir = path.join(viralDir, 'exports');
    const origDocDir = path.join(viralDir, 'originals', 'doc-atocha');
    const docFolder = path.join(viralDir, 'doc-folder');
    const outside = path.join(viralDir, 'outside');
    for (const d of [savedDir, exportsDir, origDocDir, docFolder, outside]) fs.mkdirSync(d, { recursive: true });

    const origMp4 = path.join(exportsDir, 'Atocha_Nuevo_EN.mp4');
    const legacyMp4 = path.join(exportsDir, 'Atocha_Legacy_EN.mp4');
    fs.writeFileSync(origMp4, 'orig-video');
    fs.writeFileSync(legacyMp4, 'legacy-video');

    // Case A: clip in saved/ WITHOUT renderedReelUrl, mounted video in originals/
    fs.writeFileSync(
      path.join(savedDir, 'doc-atocha.json'),
      JSON.stringify({ docId: 'doc-atocha', clips: [{ id: 'vc-atocha-1', title: 'Legacy' }] })
    );
    fs.writeFileSync(
      path.join(origDocDir, 'vc-atocha-1.json'),
      JSON.stringify({
        clipId: 'vc-atocha-1',
        video: { fileName: 'Atocha_Nuevo_EN.mp4', title: 'Atocha Original EN', lang: 'en' },
      })
    );
    const resA = resolveViralPiece({ viralDir, id: 'vc-atocha-1' });
    assert.equal(resA.ok, true);
    if (resA.ok) {
      assert.equal(resA.piece.file, origMp4);
      assert.equal(resA.piece.lang, 'en');
      assert.equal(resA.piece.title, 'Atocha Original EN');
    }

    // Case B: clip ONLY in originals/ (not in saved/)
    fs.writeFileSync(
      path.join(origDocDir, 'vc-only-orig.json'),
      JSON.stringify({
        clipId: 'vc-only-orig',
        video: { fileName: 'Atocha_Nuevo_EN.mp4', title: 'Only Original', lang: 'es' },
      })
    );
    const resB = resolveViralPiece({ viralDir, id: 'vc-only-orig' });
    assert.equal(resB.ok, true);
    if (resB.ok) assert.equal(resB.piece.docId, 'doc-atocha');

    // Case C: clip in BOTH saved/ (legacy MP4) and originals/ (new MP4) -> prefers originals/
    fs.writeFileSync(
      path.join(savedDir, 'doc-atocha.json'),
      JSON.stringify({
        docId: 'doc-atocha',
        clips: [{ id: 'vc-both', renderedReelUrl: '/viral-clips-media/exports/Atocha_Legacy_EN.mp4', title: 'Legacy' }],
      })
    );
    fs.writeFileSync(
      path.join(origDocDir, 'vc-both.json'),
      JSON.stringify({
        clipId: 'vc-both',
        video: { fileName: 'Atocha_Nuevo_EN.mp4', title: 'Mounted Original', lang: 'en' },
      })
    );
    const resC = resolveViralPiece({ viralDir, id: 'vc-both' });
    assert.equal(resC.ok, true);
    if (resC.ok) assert.equal(resC.piece.file, origMp4);

    // Case D: originals/ entry without mounted video -> 409
    fs.writeFileSync(path.join(origDocDir, 'vc-unmounted.json'), JSON.stringify({ clipId: 'vc-unmounted', recipe: sampleRecipe() }));
    const resD = resolveViralPiece({ viralDir, id: 'vc-unmounted' });
    assert.equal(resD.ok, false);
    if (!resD.ok) assert.equal(resD.status, 409);

    // Case E: savedInDocFolder outside docFolder -> rejected (409)
    const outsideMp4 = path.join(outside, 'secret.mp4');
    fs.writeFileSync(outsideMp4, 'secret');
    fs.writeFileSync(
      path.join(origDocDir, 'vc-escape.json'),
      JSON.stringify({ clipId: 'vc-escape', video: { savedInDocFolder: outsideMp4, title: 'Escape', lang: 'en' } })
    );
    const resE = resolveViralPiece({ viralDir, id: 'vc-escape', docFolderOf: () => docFolder });
    assert.equal(resE.ok, false);
    if (!resE.ok) assert.equal(resE.status, 409);
  } finally {
    fs.rmSync(viralDir, { recursive: true, force: true });
  }
});

test('Point 3: Vids base scene audio defaults to 0 (muted) and respects strict per-scene opt-in & mute overrides', () => {
  const recipe = normalizeViralOriginal(
    sampleRecipe({
      shots: Array.from({ length: 8 }, (_, i) => ({
        n: i + 1,
        image: `Vertical photorealistic 1930 steelworker scene number ${i + 1} with crisp daylight.`,
        motion: `Slow push ${i + 1}.`,
        hasPeople: i === 0,
        ...(i === 1 ? { keepAudio: true, natGain: 0.22 } : {}),
        ...(i === 2 ? { keepAudio: 'true' as any, natGain: 0.9 } : {}),
        ...(i === 3 ? { keepAudio: true, natGain: 0.9 } : {}),
      })),
    })
  );

  // Default: Escena 1 (Mohawk screams case) is strictly muted (0)
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 1, recipe }), 0);
  // Shot 2 opted in via strict keepAudio: true -> 0.22
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 2, recipe }), 0.22);
  // Shot 3 passed string "true" -> ignored, stays muted (0)
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 3, recipe }), 0);
  // Shot 4 clamped to MAX 0.35
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 4, recipe }), 0.35);

  // Request sceneAudio overrides
  const saKeepOne = parseOriginalSceneAudioOptions({ keepScenes: [5], natGain: 0.12 });
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 5, recipe, sceneAudio: saKeepOne }), 0.12);
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 1, recipe, sceneAudio: saKeepOne }), 0);

  const saMuteOverride = parseOriginalSceneAudioOptions({ keepAll: true, muteScenes: [1, 2], natGain: 0.8 });
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 1, recipe, sceneAudio: saMuteOverride }), 0);
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 2, recipe, sceneAudio: saMuteOverride }), 0);
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 6, recipe, sceneAudio: saMuteOverride }), 0.35);

  // Explicit shot keepAudio: false overrides recipe keepSceneAudio: true
  const globalRecipe = normalizeViralOriginal(
    sampleRecipe({
      keepSceneAudio: true,
      shots: Array.from({ length: 8 }, (_, i) => ({
        n: i + 1,
        image: `Vertical photorealistic 1930 steelworker scene number ${i + 1} with crisp daylight.`,
        motion: `Slow push ${i + 1}.`,
        hasPeople: i === 0,
        ...(i === 0 ? { keepAudio: false } : {}),
      })),
    })
  );
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 1, recipe: globalRecipe }), 0);
  assert.equal(resolveOriginalSceneNatGain({ shotNum: 2, recipe: globalRecipe }), 0.18);
});

test('Point 4: EN+ES forbidden death/kill words detection, natural-phrase replacement & hard render blockers', async () => {
  // 1. Detection: catches every forbidden EN/ES word + hashtags, never matches false positives
  const allForbidden = [
    'die', 'dies', 'died', 'dying', 'dead', 'death', 'deaths', 'deadly',
    'kill', 'kills', 'killed', 'killing',
    'muerte', 'muertes', 'muerto', 'muerta', 'muertos', 'muertas',
  ];
  for (const w of allForbidden) {
    assert.deepEqual(findForbiddenEditorialWords(`In 1930, ${w}.`), [w], `should detect ${w}`);
    assert.deepEqual(findForbiddenEditorialWords(`#${w}`), [w], `should detect #${w}`);
  }
  assert.deepEqual(findForbiddenEditorialWords('#DeathToll #DeadlyStorm #MuerteEnElMar'), ['death', 'deadly', 'muerte']);
  assert.deepEqual(findForbiddenEditorialWords('#DEATHTOLL #LAMUERTE #DEADLYWAVE'), ['death', 'muerte', 'deadly']);
  assert.deepEqual(findForbiddenEditorialWords('#SkilledWorker #DEADLINE #DIETPLAN #StudiedHistory'), []);
  assert.deepEqual(findForbiddenEditorialWords('The medieval studio studied a skilled diet before the deadline.'), []);

  // 2. Natural-phrase replacement: preserves case, never leaves forbidden words, uses equivalent phrases
  const enSamples = [
    'They died in the storm.',
    'He died of cold.',
    'Did not die that night.',
    'Would die high above Manhattan.',
    'A deadly mistake led to many deaths.',
    'DEADLY STORM: DEATH TOLL RISES #DeathToll #DEATHTOLL #LAMUERTE',
    'He was killed on the beam. It killed him in dead silence.',
    'Three workers were killed on the beam.',
    'The empire kills anyone who dares.',
    'To die for steel.',
  ];
  for (const s of enSamples) {
    const out = sanitizeBrandSafeEnglishText(s);
    assert.deepEqual(findForbiddenEditorialWords(out), [], `residual forbidden word in: ${out}`);
    assert.ok(out.length > 5 && out !== s, `should rewrite with equivalent phrase: ${s} -> ${out}`);
  }
  assert.equal(sanitizeBrandSafeEnglishText('They died in the storm.'), 'They lost their lives in the storm.');
  assert.equal(sanitizeBrandSafeEnglishText('He died of cold.'), 'He passed away from cold.');
  assert.equal(sanitizeBrandSafeEnglishText('He was killed.'), 'He lost his life.');
  assert.equal(sanitizeBrandSafeEnglishText('It killed him in dead silence.'), 'It took his life in complete silence.');
  assert.equal(sanitizeBrandSafeEnglishText('Did not die.'), 'Survived.');
  assert.equal(sanitizeBrandSafeEnglishText('A deadly fall.'), 'A fatal fall.');
  assert.equal(sanitizeBrandSafeEnglishText('DEAD'), 'LIFELESS');
  assert.equal(sanitizeBrandSafeEnglishText('Death'), 'Fatal loss');
  assert.equal(sanitizeBrandSafeEnglishText('#DeathToll'), '#LivesLostToll');
  assert.equal(sanitizeBrandSafeEnglishText('#DEATHTOLL'), '#LIVESLOSTTOLL');
  assert.equal(sanitizeBrandSafeEnglishText('#LAMUERTE'), '#LAPERDIDAFATAL');

  // smartParsers.sanitizeBrandSafeEditorialText covers both ES and EN
  const mixed = sanitizeBrandSafeEditorialText('Fue una muerte trágica: they died in 1930.');
  assert.deepEqual(findForbiddenEditorialWords(mixed), []);
  assert.match(mixed, /lost their lives/i);

  // suggestBrandSafeReplacement handles standalone ES + EN without circular imports
  const esSug = suggestBrandSafeReplacement('La muerte de tres obreros. Dos muertos.');
  assert.deepEqual(findForbiddenEditorialWords(esSug), []);
  assert.match(esSug, /fallecimiento/i);
  assert.match(esSug, /fallecidos/i);
  assert.equal(suggestBrandSafeReplacement('Pena de muerte.'), 'Pena capital.');

  // 3. Hard blocker (`stops: true, must: true`) + proposed replacement in viralOriginalIssues
  const badViral = normalizeViralOriginal(
    sampleRecipe({
      title: 'Workers above steel',
      lines: Array.from({ length: 12 }, (_, i) => ({
        text: `Una línea original número ${i + 1} sobre el trabajo en acero.`,
        clips: [i + 1],
        en: {
          text: i === 0 ? 'They died above Manhattan in nineteen thirty.' : `Line number ${i + 1} over the steel beams.`,
          display: i === 1 ? 'A deadly wind shook the frame.' : undefined,
        },
      })),
      shots: Array.from({ length: 12 }, (_, i) => ({
        n: i + 1,
        image: `Vertical photorealistic 1930 steelworker scene number ${i + 1} with crisp daylight.`,
        motion: `Slow push ${i + 1}.`,
        hasPeople: true,
      })),
      hashtags: '#historia #MuerteEnElAire #acero',
      textsEn: {
        title: 'Death Above Manhattan',
        socialCaption: 'They risked everything every morning.',
        hashtags: '#History #DeathToll',
        pinnedComment: 'Would you climb knowing you could die?',
      },
    })
  );
  const vIssues = viralOriginalIssues(badViral, { narration: [] }).filter((i) => i.code === 'palabras');
  assert.ok(vIssues.length >= 5, `expected >= 5 forbidden-word issues, got ${vIssues.length}`);
  assert.ok(vIssues.every((i) => i.stops === true && i.must === true), 'every forbidden word issue must hard-block');
  assert.ok(vIssues.every((i) => i.text.includes('Propuesta equivalente:')), 'every issue must propose an equivalent phrase');
  assert.ok(vIssues.some((i) => i.text.includes('la frase 1 en inglés') && i.text.includes('lost their lives')));
  assert.ok(vIssues.some((i) => i.text.includes('el subtítulo en inglés de la frase 2') && i.text.includes('fatal')));
  assert.ok(vIssues.some((i) => i.text.includes('los hashtags')));

  // 4. Hard blocker (`stops: true, must: true`) in trailerIssues (even legacy trailer without shots)
  const badTrailer: any = {
    template: 'epic',
    title: 'La muerte del imperio',
    titleEn: 'Death of an Empire',
    lines: [
      { text: 'Todo comenzó en el puerto.', en: { text: 'It began when men died in the dark.' }, clips: [1] },
      { text: '¿Qué pasó después?', clips: [2] },
    ],
    cards: [{ afterLine: 1, text: 'EL FINAL', textEn: 'DEADLY TURN' }],
    burst: [],
    hero: [3],
    socialCaption: 'Historia real.',
    hashtags: '#historia #muerte',
    pinnedComment: '¿Lo sabías?',
  };
  const tIssues = trailerIssues(badTrailer, { narration: [], minTotalSec: 60 }).filter((i) => i.code === 'palabras');
  assert.ok(tIssues.length >= 4);
  assert.ok(tIssues.every((i) => i.stops === true && i.must === true && i.text.includes('Propuesta equivalente:')));

  // 5. Format Explorer: validateSplitScreenSpec rejects textCues & subtitleCues; renderMultiAudio rejects before TTS spend
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-brandsafe-fe-'));
  try {
    const clip = path.join(tmp, 'clip.mp4');
    fs.writeFileSync(clip, 'stub');
    const out = path.join(tmp, 'out.mp4');

    const badCueRes = validateSplitScreenSpec(
      {
        totalDurationSec: 5,
        allowShortForTest: true,
        topClips: [{ path: clip, durationSec: 5 }],
        bottomClips: [{ path: clip, durationSec: 5 }],
        dividerKeyframes: [{ atSec: 0, topRatio: 0.5 }],
        textCues: [{ text: 'DEADLY FALL 1930', startSec: 0, endSec: 2, zone: 'top_telemetry' }],
        outputPath: out,
      },
      { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] }
    );
    assert.equal(badCueRes.ok, false);
    if (!badCueRes.ok) {
      assert.match(badCueRes.error, /palabras prohibidas/i);
      assert.match(badCueRes.error, /FATAL FALL 1930/);
    }

    const badSubSpec: any = {
      totalDurationSec: 5,
      allowShortForTest: true,
      topClips: [{ path: clip, durationSec: 5 }],
      bottomClips: [{ path: clip, durationSec: 5 }],
      dividerKeyframes: [{ atSec: 0, topRatio: 0.5 }],
      subtitleCues: [{ text: 'They died in the cold.', startSec: 0, endSec: 2 }],
      outputPath: out,
    };
    const badSubRes = validateSplitScreenSpec(badSubSpec, { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] });
    assert.equal(badSubRes.ok, false);
    if (!badSubRes.ok) {
      assert.match(badSubRes.error, /subtitleCues\[0\]/);
      assert.match(badSubRes.error, /lost their lives/i);
    }

    let paidCalls = 0;
    const badAudioRes = await renderMultiAudio(
      {
        totalDurationSec: 5,
        allowShortForTest: true,
        allowTtsSpend: true,
        voiceSegments: [{ id: 'v1', voiceId: 'Charon', startSec: 0, text: 'He died before dawn.' }],
        outputPath: path.join(tmp, 'audio.wav'),
      },
      {
        allowedInputRoots: [tmp],
        allowedOutputRoots: [tmp],
        synthesizeTts: async () => { paidCalls += 1; },
      }
    );
    assert.equal(badAudioRes.ok, false);
    assert.equal(paidCalls, 0, 'must reject forbidden words before calling synthesizeTts');
    if (!badAudioRes.ok) {
      assert.match(badAudioRes.error, /palabras prohibidas/i);
      assert.match(badAudioRes.error, /lost his life/i);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
