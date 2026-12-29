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
import { registerShortReviewRoutes } from '../server/shortReviewRoutes';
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
    const resA = resolveViralPiece({ viralDir, id: 'vc-atocha-1', docId: 'doc-atocha' });
    assert.equal(resA.ok, true);
    if (resA.ok) {
      assert.equal(resA.piece.file, origMp4);
      assert.equal(resA.piece.lang, 'en');
      assert.equal(resA.piece.title, 'Atocha Original EN');
      assert.equal(resA.piece.resultFile, path.join(viralDir, 'revisiones', 'originals', 'doc-atocha', 'viral-vc-atocha-1.json'));
    }

    // Case B: clip ONLY in originals/ (not in saved/) -> requires docId
    fs.writeFileSync(
      path.join(origDocDir, 'vc-only-orig.json'),
      JSON.stringify({
        clipId: 'vc-only-orig',
        video: { fileName: 'Atocha_Nuevo_EN.mp4', title: 'Only Original', lang: 'es' },
      })
    );
    const resBMissingDoc = resolveViralPiece({ viralDir, id: 'vc-only-orig' });
    assert.equal(resBMissingDoc.ok, false);
    if (!resBMissingDoc.ok) assert.equal(resBMissingDoc.status, 400);

    const resB = resolveViralPiece({ viralDir, id: 'vc-only-orig', docId: 'doc-atocha' });
    assert.equal(resB.ok, true);
    if (resB.ok) {
      assert.equal(resB.piece.docId, 'doc-atocha');
      assert.equal(resB.piece.resultFile, path.join(viralDir, 'revisiones', 'originals', 'doc-atocha', 'viral-vc-only-orig.json'));
    }

    // Case C: clip in BOTH saved/ (legacy MP4) and originals/ (new MP4) -> prefers originals/ with docId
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
    const resCMissingDoc = resolveViralPiece({ viralDir, id: 'vc-both' });
    assert.equal(resCMissingDoc.ok, false);
    if (!resCMissingDoc.ok) assert.equal(resCMissingDoc.status, 400);

    const resC = resolveViralPiece({ viralDir, id: 'vc-both', docId: 'doc-atocha' });
    assert.equal(resC.ok, true);
    if (resC.ok) {
      assert.equal(resC.piece.file, origMp4);
      assert.equal(resC.piece.resultFile, path.join(viralDir, 'revisiones', 'originals', 'doc-atocha', 'viral-vc-both.json'));
    }

    // Case D: originals/ entry without mounted video -> 409
    fs.writeFileSync(path.join(origDocDir, 'vc-unmounted.json'), JSON.stringify({ clipId: 'vc-unmounted', recipe: sampleRecipe() }));
    const resD = resolveViralPiece({ viralDir, id: 'vc-unmounted', docId: 'doc-atocha' });
    assert.equal(resD.ok, false);
    if (!resD.ok) assert.equal(resD.status, 409);

    // Case E: savedInDocFolder outside docFolder -> rejected (409)
    const outsideMp4 = path.join(outside, 'secret.mp4');
    fs.writeFileSync(outsideMp4, 'secret');
    fs.writeFileSync(
      path.join(origDocDir, 'vc-escape.json'),
      JSON.stringify({ clipId: 'vc-escape', video: { savedInDocFolder: outsideMp4, title: 'Escape', lang: 'en' } })
    );
    const resE = resolveViralPiece({ viralDir, id: 'vc-escape', docId: 'doc-atocha', docFolderOf: () => docFolder });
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
  assert.deepEqual(findForbiddenEditorialWords('#100dead'), ['dead']);
  assert.deepEqual(findForbiddenEditorialWords('#10killed'), ['killed']);
  assert.deepEqual(findForbiddenEditorialWords('#KILLEDINACTION'), ['killed']);
  assert.deepEqual(findForbiddenEditorialWords('#SOLDIERSKILLED'), ['killed']);
  assert.deepEqual(findForbiddenEditorialWords('#WHODIED'), ['died']);
  assert.deepEqual(findForbiddenEditorialWords('#DEADORALIVE'), ['dead']);
  assert.deepEqual(findForbiddenEditorialWords('#10deadatsea'), ['dead']);
  assert.deepEqual(findForbiddenEditorialWords('_muerte_'), ['muerte']);
  assert.deepEqual(findForbiddenEditorialWords('#SkilledWorker #SKILLEDWORKER #UNSKILLED #RESKILLED #DEADLINE #DEADLOCK #DIETPLAN #StudiedHistory #EmbodiedArt'), []);
  assert.deepEqual(findForbiddenEditorialWords('The medieval studio studied a skilled diet before the deadline.'), []);

  // 2. Natural-phrase replacement: preserves case, never leaves forbidden words, uses equivalent phrases
  const enSamples = [
    'They died in the storm.',
    'He died of cold.',
    'Did not die that night.',
    'Would die high above Manhattan.',
    'A deadly mistake led to many deaths.',
    'DEADLY STORM: DEATH TOLL RISES #DeathToll #DEATHTOLL #LAMUERTE #100dead #10killed #KILLEDINACTION #SOLDIERSKILLED #WHODIED #DEADORALIVE #10deadatsea',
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
  assert.equal(sanitizeBrandSafeEnglishText('#100dead'), '#100fallen');
  assert.equal(sanitizeBrandSafeEnglishText('#10killed'), '#10fallen');
  assert.equal(sanitizeBrandSafeEnglishText('#KILLEDINACTION'), '#FALLENINACTION');
  assert.equal(sanitizeBrandSafeEnglishText('#SOLDIERSKILLED'), '#SOLDIERSFALLEN');
  assert.equal(sanitizeBrandSafeEnglishText('#WHODIED'), '#WHOFALLEN');
  assert.equal(sanitizeBrandSafeEnglishText('#DEADORALIVE'), '#FALLENORALIVE');
  assert.equal(sanitizeBrandSafeEnglishText('#10deadatsea'), '#10fallenatsea');
  assert.deepEqual(findForbiddenEditorialWords(suggestBrandSafeReplacement('_muerte_')), []);
  assert.match(suggestBrandSafeReplacement('_muerte_'), /_pérdida de vida_/i);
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

test('Skeptic #2: colliding clipId across two documentaries requires docId and separates revision files', () => {
  const viralDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-skeptic2-'));
  try {
    const exportsDir = path.join(viralDir, 'exports');
    const dirA = path.join(viralDir, 'originals', 'doc-a');
    const dirB = path.join(viralDir, 'originals', 'doc-b');
    for (const d of [exportsDir, dirA, dirB]) fs.mkdirSync(d, { recursive: true });
    const mp4A = path.join(exportsDir, 'DocA_vc001.mp4');
    const mp4B = path.join(exportsDir, 'DocB_vc001.mp4');
    fs.writeFileSync(mp4A, 'video-a');
    fs.writeFileSync(mp4B, 'video-b');
    fs.writeFileSync(path.join(dirA, 'vc-001.json'), JSON.stringify({ clipId: 'vc-001', video: { fileName: 'DocA_vc001.mp4', title: 'Doc A', lang: 'es' } }));
    fs.writeFileSync(path.join(dirB, 'vc-001.json'), JSON.stringify({ clipId: 'vc-001', video: { fileName: 'DocB_vc001.mp4', title: 'Doc B', lang: 'en' } }));

    // Ambiguous without docId -> 409
    const amb = resolveViralPiece({ viralDir, id: 'vc-001' });
    assert.equal(amb.ok, false);
    if (!amb.ok) assert.equal(amb.status, 409);

    // Invalid docId -> 400
    const bad = resolveViralPiece({ viralDir, id: 'vc-001', docId: '../evil' });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.status, 400);

    // Explicit docId resolves the exact documentary and isolates resultFile
    const resA = resolveViralPiece({ viralDir, id: 'vc-001', docId: 'doc-a' });
    const resB = resolveViralPiece({ viralDir, id: 'vc-001', docId: 'doc-b' });
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    if (resA.ok && resB.ok) {
      assert.equal(resA.piece.file, mp4A);
      assert.equal(resB.piece.file, mp4B);
      assert.equal(resA.piece.docId, 'doc-a');
      assert.equal(resB.piece.docId, 'doc-b');
      assert.notEqual(resA.piece.resultFile, resB.piece.resultFile);
      assert.equal(resA.piece.resultFile, path.join(viralDir, 'revisiones', 'originals', 'doc-a', 'viral-vc-001.json'));
      assert.equal(resB.piece.resultFile, path.join(viralDir, 'revisiones', 'originals', 'doc-b', 'viral-vc-001.json'));
    }

    // Skeptic r2: cross-folder ambiguity (`saved/` of doc-x vs `originals/` of doc-y) -> 409 without docId
    const savedDir = path.join(viralDir, 'saved');
    fs.mkdirSync(savedDir, { recursive: true });
    const mp4X = path.join(exportsDir, 'DocX_legacy.mp4');
    fs.writeFileSync(mp4X, 'video-x');
    fs.writeFileSync(
      path.join(savedDir, 'doc-x.json'),
      JSON.stringify({ docId: 'doc-x', clips: [{ id: 'vc-cross', renderedReelUrl: '/viral-clips-media/exports/DocX_legacy.mp4', title: 'Legacy X' }] })
    );
    const dirY = path.join(viralDir, 'originals', 'doc-y');
    fs.mkdirSync(dirY, { recursive: true });
    const mp4Y = path.join(exportsDir, 'DocY_orig.mp4');
    fs.writeFileSync(mp4Y, 'video-y');
    fs.writeFileSync(
      path.join(dirY, 'vc-cross.json'),
      JSON.stringify({ clipId: 'vc-cross', video: { fileName: 'DocY_orig.mp4', title: 'Orig Y', lang: 'en' } })
    );
    const crossAmb = resolveViralPiece({ viralDir, id: 'vc-cross' });
    assert.equal(crossAmb.ok, false);
    if (!crossAmb.ok) assert.equal(crossAmb.status, 409);

    // Skeptic r2: original recipe without mounted video must NOT fall back to legacy saved/ video -> 409
    const dirX = path.join(viralDir, 'originals', 'doc-x');
    fs.mkdirSync(dirX, { recursive: true });
    fs.writeFileSync(path.join(dirX, 'vc-cross.json'), JSON.stringify({ clipId: 'vc-cross', recipe: sampleRecipe() }));
    const unmountedOrig = resolveViralPiece({ viralDir, id: 'vc-cross', docId: 'doc-x' });
    assert.equal(unmountedOrig.ok, false);
    if (!unmountedOrig.ok) assert.equal(unmountedOrig.status, 409);

    // Skeptic r2: per-doc folder prevents collision between (doc-01, vc-vc-002) and (doc-01-vc, vc-002)
    for (const [d, c, f] of [
      ['doc-01', 'vc-vc-002', 'c1.mp4'],
      ['doc-01-vc', 'vc-002', 'c2.mp4'],
    ] as const) {
      const dd = path.join(viralDir, 'originals', d);
      fs.mkdirSync(dd, { recursive: true });
      fs.writeFileSync(path.join(exportsDir, f), f);
      fs.writeFileSync(path.join(dd, `${c}.json`), JSON.stringify({ clipId: c, video: { fileName: f, title: d, lang: 'es' } }));
    }
    const rCol1 = resolveViralPiece({ viralDir, id: 'vc-vc-002', docId: 'doc-01' });
    const rCol2 = resolveViralPiece({ viralDir, id: 'vc-002', docId: 'doc-01-vc' });
    assert.equal(rCol1.ok, true);
    assert.equal(rCol2.ok, true);
    if (rCol1.ok && rCol2.ok) {
      assert.notEqual(rCol1.piece.resultFile, rCol2.piece.resultFile);
      assert.equal(rCol1.piece.resultFile, path.join(viralDir, 'revisiones', 'originals', 'doc-01', 'viral-vc-vc-002.json'));
      assert.equal(rCol2.piece.resultFile, path.join(viralDir, 'revisiones', 'originals', 'doc-01-vc', 'viral-vc-002.json'));
    }

    // registerShortReviewRoutes forwards docId on POST and GET
    const routes = new Map<string, any>();
    const app = {
      post: (p: string, fn: any) => routes.set(`POST ${p}`, fn),
      get: (p: string, fn: any) => routes.set(`GET ${p}`, fn),
    };
    const fakeReview: any = {
      add: (piece: any) => ({ ok: true, position: 1, already: false, piece }),
      where: () => ({ running: false, position: 0 }),
      list: () => ({ active: [], queue: [] }),
      cancel: () => false,
    };
    registerShortReviewRoutes(app, { viralDir, review: fakeReview, isLocal: () => true });

    const invoke = (key: string, req: any) => {
      let status = 200;
      let body: any = null;
      const res = { status(s: number) { status = s; return res; }, json(b: any) { body = b; return res; } };
      routes.get(key)(req, res);
      return { status, body };
    };

    assert.equal(invoke('POST /api/short-review', { body: { kind: 'viral', id: 'vc-001' } }).status, 409);
    const postB = invoke('POST /api/short-review', { body: { kind: 'viral', id: 'vc-001', docId: 'doc-b' } });
    assert.equal(postB.status, 200);
    assert.equal(postB.body.piece.docId, 'doc-b');
    assert.equal(postB.body.piece.file, 'DocB_vc001.mp4');

    assert.equal(invoke('GET /api/short-review', { query: { kind: 'viral', id: 'vc-001' } }).status, 409);
    const getA = invoke('GET /api/short-review', { query: { kind: 'viral', id: 'vc-001', docId: 'doc-a' } });
    assert.equal(getA.status, 200);
  } finally {
    fs.rmSync(viralDir, { recursive: true, force: true });
  }
});

test('Skeptic #3: resetAssets:true archives previous.video into olderVideos and clears active video', () => {
  const viralDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-skeptic3-'));
  try {
    const originalsDir = path.join(viralDir, 'originals');
    const exportsDir = path.join(viralDir, 'exports');
    const docDir = path.join(originalsDir, 'doc-mohawk');
    fs.mkdirSync(exportsDir, { recursive: true });
    fs.mkdirSync(docDir, { recursive: true });

    const oldMp4 = path.join(exportsDir, 'Mohawk_Old.mp4');
    fs.writeFileSync(oldMp4, 'old-video');
    const seededAt = 1798500001000;
    const prevVideo = { fileName: 'Mohawk_Old.mp4', title: 'Old Mohawk', lang: 'en' };
    const earlierVideo = { fileName: 'Mohawk_Earlier.mp4', title: 'Earlier Mohawk', lang: 'es' };
    fs.writeFileSync(
      path.join(docDir, 'vc-1.json'),
      JSON.stringify({
        clipId: 'vc-1',
        at: seededAt,
        recipe: { ...sampleRecipe(), originalAt: seededAt, shotsFolder: `Viral_Escenas_${seededAt}` },
        video: prevVideo,
        olderVideos: [earlierVideo],
      })
    );

    const routes = new Map<string, any>();
    let clock = 1798500010000;
    registerViralOriginalRecipeRoute(
      { post: (p: string, fn: any) => routes.set(p, fn) },
      { originalsDir, docExists: () => true, authorize: () => true, now: () => (clock += 1000) }
    );
    const save = (body: any) => {
      let status = 200;
      let json: any = null;
      const res = { status(s: number) { status = s; return res; }, json(b: any) { json = b; return res; } };
      routes.get('/api/viral-clips/original/recipe')({ body }, res);
      return { status, body: json };
    };

    // resetAssets: false keeps active video intact
    const keptRes = save({ docId: 'doc-mohawk', clipId: 'vc-1', baseAt: seededAt, resetAssets: false, recipe: sampleRecipe({ title: 'Edited Title' }) });
    assert.equal(keptRes.status, 200);
    assert.deepEqual(keptRes.body.saved.video, prevVideo);
    assert.equal(keptRes.body.saved.olderVideos.length, 1);

    // resetAssets: true clears active video and moves prevVideo to olderVideos[0]
    const resetRes = save({ docId: 'doc-mohawk', clipId: 'vc-1', baseAt: keptRes.body.at, resetAssets: true, recipe: sampleRecipe({ title: 'Fresh Recipe' }) });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.body.saved.video, undefined);
    assert.deepEqual(resetRes.body.saved.olderVideos, [prevVideo, earlierVideo]);

    // Short review refuses to select the archived old video after resetAssets: true
    const rev = resolveViralPiece({ viralDir, id: 'vc-1', docId: 'doc-mohawk' });
    assert.equal(rev.ok, false);
    if (!rev.ok) assert.equal(rev.status, 409);
  } finally {
    fs.rmSync(viralDir, { recursive: true, force: true });
  }
});

test('Skeptic Doubt: documentary load/save/merge paths never call sanitizeBrandSafeEditorialText or sanitizeBrandSafeEnglishText', () => {
  const findCalls = (filePath: string): string[] => {
    const src = fs.readFileSync(filePath, 'utf8');
    return src
      .split('\n')
      .map((line, i) => ({ line, num: i + 1 }))
      .filter(({ line }) => {
        const t = line.trim();
        if (!t || t.startsWith('//') || t.startsWith('*')) return false;
        if (t === 'sanitizeBrandSafeEditorialText,' || t === 'sanitizeBrandSafeEnglishText,') return false;
        if (/^import\b/.test(t) || /^export\b.*\bfrom\b/.test(t)) return false;
        return /\bsanitizeBrandSafe(?:Editorial|English)Text\s*\(/.test(t);
      })
      .map(({ num, line }) => `${path.basename(filePath)}:${num}: ${line.trim()}`);
  };

  // cloudSync.ts imports the symbol but has ZERO call-sites (so load/merge/strip/save never rewrite text).
  assert.deepEqual(findCalls(path.resolve(process.cwd(), 'src/utils/cloudSync.ts')), []);

  // Confirm server/docStore/ and src/sync/ have zero references/call-sites.
  const scanDir = (dir: string): string[] => {
    const hits: string[] = [];
    if (!fs.existsSync(dir)) return hits;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) hits.push(...scanDir(full));
      else if (/\.(ts|tsx|mjs|js)$/.test(ent.name)) hits.push(...findCalls(full));
    }
    return hits;
  };
  assert.deepEqual(scanDir(path.resolve(process.cwd(), 'server/docStore')), []);
  assert.deepEqual(scanDir(path.resolve(process.cwd(), 'src/sync')), []);

  // App.tsx wraps the sanitizer in sanitizeEditorialForDoc, which leaves English docs untouched.
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /isDocEnglish\(doc\)\s*\?\s*text\s*:\s*sanitizeBrandSafeEditorialText\(text\)/);
  assert.deepEqual(
    findCalls(path.resolve(process.cwd(), 'src/App.tsx')).filter((h) => !h.includes('isDocEnglish(doc) ? text : sanitizeBrandSafeEditorialText(text)')),
    []
  );
});
