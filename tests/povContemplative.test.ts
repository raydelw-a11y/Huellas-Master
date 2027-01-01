import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  buildClipAudioVisualReviewPrompt,
  buildContemplativeFfmpegPlan,
  buildContemplativeMotionPrompt,
  buildContemplativeRecipePrompt,
  buildGroupImagesReviewPrompt,
  contemplativeScenePromptMark,
  isClipReviewValidFor,
  isGroupReviewValidFor,
  isSafeMediaFileName,
  normalizeContemplativeRecipe,
  orderScenesRiskyFirst,
  parseClipAudioVisualReviewAnswer,
  parseContemplativeRecipeAnswer,
  parseGroupImagesReviewAnswer,
  probeContemplativeClip,
  registerPovContemplativeRoutes,
  renderContemplativeVideo,
  resolveContemplativeFfmpegBin,
  sceneImageFileName,
  sceneVideoFileName,
  sha256File,
  validateContemplativeClip,
  type PovContemplativeRecipe,
} from '../server/povContemplative';
import { fillQuestion, POV_CONTEMPLATIVE_PROMPT } from '../server/shortReviewPrompts';
import { shortPrompt } from '../server/shortReview';
import { registerGeminiProductionRoutes, sceneFileMark } from '../server/geminiProduction';
import { reconcileContemplativeLoad, reconcileContemplativeSave } from '../src/utils/povContemplativeState';

function sampleScenes() {
  return [
    { n: 1, image: 'Wide dawn view of Havana bay filled with Spanish wooden galleons, calm sea, golden mist, eye level.', motion: 'Very slow forward drift across the quiet harbor water at sunrise.', interaction: 'No', hasPeople: false, sound: 'Gaviotas y agua contra la madera' },
    { n: 2, image: 'Walking onto the cobblestone Havana wharf between wooden barrels and linen-clad dockworkers in morning light.', motion: 'Slow eye-level walk along the dock as barrels roll past.', interaction: 'Un estibador te hace señas para que te apartes', hasPeople: true, sound: 'Bullicio del muelle' },
    { n: 3, image: 'Close eye-level view of a rustic 1715 wooden fruit stall in Havana with tropical mangoes and plantains.', motion: 'Vendor offers a ripe fruit and a single hand enters frame to take it gently.', interaction: 'La vendedora ofrece una fruta y tu mano la toma', hasPeople: true, sound: 'Mercado y murmullo suave', risky: true },
    { n: 4, image: 'Heavy iron-bound wooden silver chests lifted by rope pulleys onto a waiting rowboat in warm noon sun.', motion: 'Steady gaze watching chests sway down onto the boat planks.', interaction: 'No', hasPeople: true, sound: 'Madera y cuerdas tensas' },
    { n: 5, image: 'Seated in a wooden rowboat heading toward a towering galleon hull, hand resting on the weathered gunwale.', motion: 'Gentle boat bobbing over afternoon ripples toward the dark ship.', interaction: 'El remero te mira y asiente en silencio', hasPeople: true, sound: 'Remos entrando en el agua' },
    { n: 6, image: 'Eye-level on the wooden galleon deck looking up at furled hemp sails and rigging, a sailor kneeling in prayer.', motion: 'Subtle rolling sway of the deck beneath golden late-afternoon light.', interaction: 'No', hasPeople: true, sound: 'Madera que cruje y velas' },
    { n: 7, image: 'Looking back from the galleon railing toward golden stone Havana fortress walls glowing at quiet sunset.', motion: 'Completely still contemplative view as orange clouds drift slowly.', interaction: 'No', hasPeople: false, sound: 'Casi solo viento marino' },
  ];
}

function makeRawRecipe(over: Record<string, unknown> = {}) {
  return {
    place: 'La Habana, julio 1715',
    dayArc: 'Del amanecer al atardecer',
    openingText: 'Havana, July 1715. Tomorrow, this fleet sails home. Eleven of these ships will never arrive.',
    openingTextSec: 4,
    riskyFirst: 3,
    scenes: sampleScenes(),
    ...over,
  };
}

test('recipe normalization validates 7 scenes, clamps openingTextSec, rejects slogan/forbidden words, and tracks editedAt', () => {
  const prompt = buildContemplativeRecipePrompt({
    docTitle: 'La Flota de 1715',
    narrationSummary: 'En julio de 1715 salieron once barcos españoles desde La Habana.',
    placeHint: 'La Habana, julio 1715',
  });
  assert.match(prompt, /NO voice narration/);
  assert.match(prompt, /ZERO intelligible spoken words/);
  assert.match(prompt, /riskyFirst/);

  const rawJson = `\`\`\`json\n${JSON.stringify({ povContemplative: makeRawRecipe({ openingTextSec: 12 }) })}\n\`\`\``;
  const r1 = parseContemplativeRecipeAnswer(rawJson, null, 1000);
  assert.equal(r1.scenes.length, 7);
  assert.equal(r1.openingTextSec, 8, 'openingTextSec clamped to max 8 s');
  assert.equal(r1.riskyFirst, 3);
  assert.equal(r1.version, 1);

  // Editing scene 3 image bumps editedAt and version
  const scenes2 = r1.scenes.map((s) =>
    s.n === 3 ? { ...s, image: 'Updated close view of a 1715 Havana wooden fruit stall in bright warm morning light.' } : s
  );
  const r2 = normalizeContemplativeRecipe({ ...r1, scenes: scenes2 }, r1, 2000);
  assert.equal(r2.version, 2);
  assert.equal(r2.scenes.find((s) => s.n === 3)?.editedAt, 2000);
  assert.equal(r2.scenes.find((s) => s.n === 1)?.editedAt, undefined);

  // Reject wrong scene count (< 7 or > 16)
  assert.throws(() => normalizeContemplativeRecipe(makeRawRecipe({ scenes: sampleScenes().slice(0, 6) })), /entre 7 y 16/);
  // Reject channel slogan / CTA
  assert.throws(() => normalizeContemplativeRecipe(makeRawRecipe({ openingText: 'Every story leaves a trace in Havana' })), /eslogan/);
  // Reject brand-unsafe words
  assert.throws(() => normalizeContemplativeRecipe(makeRawRecipe({ openingText: 'All soldiers were killed in Havana 1715.' })), /no seguras/);
});

test('orderScenesRiskyFirst moves the riskiest scene (3) to index 0 while preserving order of the rest', () => {
  const ordered = orderScenesRiskyFirst(sampleScenes(), 3);
  assert.deepEqual(ordered.map((s) => s.n), [3, 1, 2, 4, 5, 6, 7]);
  const unchanged = orderScenesRiskyFirst(sampleScenes(), null);
  assert.deepEqual(unchanged.map((s) => s.n), [1, 2, 3, 4, 5, 6, 7]);
});

test('validateContemplativeClip enforces vertical 9:16 and >= 9.5 s duration', () => {
  assert.equal(validateContemplativeClip({ exists: true, seconds: 10.0, width: 1080, height: 1920, hasAudio: true }).ok, true);

  const landscape = validateContemplativeClip({ exists: true, seconds: 10.0, width: 1920, height: 1080, hasAudio: true });
  assert.equal(landscape.ok, false);
  assert.match(landscape.errors.join(' '), /vertical 9:16/);

  const tooShort = validateContemplativeClip({ exists: true, seconds: 7.2, width: 1080, height: 1920, hasAudio: true });
  assert.equal(tooShort.ok, false);
  assert.match(tooShort.errors.join(' '), /7\.2 s/);

  const silent = validateContemplativeClip({ exists: true, seconds: 10.0, width: 1080, height: 1920, hasAudio: false });
  assert.equal(silent.ok, true);
  assert.ok(silent.warnings.length >= 1);
});

test('buildContemplativeFfmpegPlan uses only 7 scene clips, ZERO voice/music/CTA, ONE opening drawtext, and acrossfade audio', () => {
  const plan = buildContemplativeFfmpegPlan({
    clips: Array.from({ length: 7 }, (_, i) => ({
      filePath: `/tmp/Escena_0${i + 1}.mp4`,
      hasAudio: i !== 4, // scene 5 lacks audio -> must inject anullsrc
      durationSec: 10,
    })),
    openingText: 'Havana, July 1715.',
    openingTextFilePath: '/tmp/opening.txt',
    openingTextSec: 4,
    fontFilePath: '/tmp/font.ttf',
  });
  // Exactly 7 -i inputs (no music, no voice, no logo, no CTA)
  const inputFlags = plan.args.filter((a) => a === '-i').length;
  assert.equal(inputFlags, 7);
  assert.equal(plan.drawtextCount, 1);
  assert.equal((plan.filterComplex.match(/drawtext=/g) || []).length, 1, 'exactly ONE drawtext overlay');
  // Raydel 12/31 + Video Auditor #18 v1: >= 4.0 s solid NOT counting fade-in (0.4 s) and fade-out (0.6 s),
  // centered lines (`text_align=C`) and symmetric horizontal/vertical padding (`boxborderw=28|45`).
  assert.match(plan.filterComplex, /if\(lt\(t,0\.400\),t\/0\.400,if\(lt\(t,4\.400\),1,if\(lt\(t,5\.000\),\(5\.000-t\)\/0\.600,0\)\)\)/);
  assert.match(plan.filterComplex, /enable='between\(t,0,5\.000\)'/);
  assert.match(plan.filterComplex, /text_align=C/);
  assert.match(plan.filterComplex, /boxborderw=28\|45/);
  // Default openingTextSec (omitted) uses 4.6 s solid -> 0..5.600 s total
  const planDef = buildContemplativeFfmpegPlan({
    clips: Array.from({ length: 7 }, (_, i) => ({ filePath: `/tmp/Escena_0${i + 1}.mp4`, hasAudio: true, durationSec: 10 })),
    openingText: 'Havana, July 1715.',
    openingTextFilePath: '/tmp/opening.txt',
    fontFilePath: '/tmp/font.ttf',
  });
  assert.match(planDef.filterComplex, /if\(lt\(t,0\.400\),t\/0\.400,if\(lt\(t,5\.000\),1,if\(lt\(t,5\.600\),\(5\.600-t\)\/0\.600,0\)\)\)/);
  assert.match(planDef.filterComplex, /enable='between\(t,0,5\.600\)'/);
  assert.equal((plan.filterComplex.match(/acrossfade=/g) || []).length, 6, '6 audio crossfades across 7 scenes');
  assert.match(plan.filterComplex, /anullsrc=/, 'injects silence when a clip lacks audio');
  assert.doesNotMatch(plan.filterComplex, /\b(?:subtitles|ass)=/);
  assert.doesNotMatch(plan.filterComplex, /loudnorm=/, 'must NOT apply global loudnorm across merged scenes');
  assert.doesNotMatch(plan.filterComplex, /OUT NOW|DOCUMENTAL COMPLETO/i);
});

test('real ffmpeg-static render produces valid vertical v1.mp4 and exclusive v2.mp4 with ambient audio', async (t) => {
  const ffmpeg = resolveContemplativeFfmpegBin();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-render-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outputDir = path.join(dir, 'output');
  fs.mkdirSync(outputDir, { recursive: true });

  const clips: Array<{ filePath: string; hasAudio: boolean; durationSec: number }> = [];
  for (let i = 0; i < 7; i++) {
    const f = path.join(dir, sceneVideoFileName(i + 1));
    const freq = 220 + i * 35;
    // Generate tiny 9:16 (180x320) 1.4 s clips with sine ambient tones (leave scene 3 silent to test anullsrc path)
    const args =
      i === 2
        ? ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=navy:s=180x320:d=1.4:r=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f]
        : [
            '-hide_banner',
            '-y',
            '-f',
            'lavfi',
            '-i',
            `color=c=0x${(20 + i * 20).toString(16)}3050:s=180x320:d=1.4:r=30`,
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=${freq}:duration=1.4`,
            '-shortest',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '64k',
            f,
          ];
    execFileSync(ffmpeg, args, { stdio: 'ignore' });
    clips.push({ filePath: f, hasAudio: i !== 2, durationSec: 1.4 });
  }

  const r1 = await renderContemplativeVideo({
    outputDir,
    clips,
    openingText: 'Havana, July 1715.',
    openingTextSec: 2,
    ffmpegBin: ffmpeg,
    sceneSec: 1.4,
    crossfadeSec: 0.2,
    width: 360,
    height: 640,
    fps: 30,
    recipeVersion: 1,
  });
  assert.equal(r1.fileName, 'v1.mp4');
  assert.equal(fs.existsSync(r1.filePath), true);
  assert.ok(r1.height > r1.width, 'rendered video is vertical');
  assert.equal(r1.audioStream, true, 'rendered video includes continuous audio stream');

  const r2 = await renderContemplativeVideo({
    outputDir,
    clips,
    openingText: 'Havana, July 1715.',
    openingTextSec: 2,
    ffmpegBin: ffmpeg,
    sceneSec: 1.4,
    crossfadeSec: 0.2,
    width: 360,
    height: 640,
    fps: 30,
    recipeVersion: 1,
  });
  assert.equal(r2.fileName, 'v2.mp4');
  assert.equal(fs.existsSync(r1.filePath), true, 'v1.mp4 preserved without overwrite');
  assert.equal(fs.existsSync(r2.filePath), true);
  const p = await probeContemplativeClip(ffmpeg, r2.filePath);
  assert.equal(p.height, 640);
  assert.equal(p.width, 360);
});

test('POV_CONTEMPLATIVE_PROMPT forbids penalizing missing voice/music/subtitles and leaves zero placeholders', () => {
  const prompt = shortPrompt('pov_contemplative', {
    DURATION_SEC: '70',
    CHANNEL_NAME: 'Huellas de la Humanidad',
    DOC_TITLE: 'La Flota de 1715',
    PLACE: 'La Habana, julio 1715',
    OPENING_TEXT: 'Havana, July 1715.',
    EXPECTED_SCENES_LIST: '- Escena 1: bahía\n- Escena 2: muelle',
  });
  assert.match(prompt, /SIN voz narrativa, SIN música y SIN subtítulos/i);
  assert.match(prompt, /NO bajes la nota/i);
  assert.match(prompt, /NO se cuele música/i);
  assert.match(prompt, /NO haya palabras habladas entendibles/i);
  assert.match(prompt, /manos/i);
  assert.equal(/\{[A-Z_]+\}/.test(fillQuestion(POV_CONTEMPLATIVE_PROMPT, {
    DURATION_SEC: '70',
    CHANNEL_NAME: 'Huellas',
    DOC_TITLE: 'Doc 35',
    PLACE: 'La Habana',
    OPENING_TEXT: 'Havana, July 1715.',
    EXPECTED_SCENES_LIST: '- Escena 1',
  })), false, 'no unresolved placeholders left');
});

test('HTTP routes enforce fail-closed auth, recipe conflict, group review hard gate, riskyFirst ordering, and review enqueue', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-http-'));
  const storeDir = path.join(root, 'store');
  const docFolder = path.join(root, 'doc-35');
  const povDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo');
  const outDir = path.join(povDir, 'output');
  fs.mkdirSync(outDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let authorized = false;
  let runCalls: any[] = [];
  let techEnqueued: any[] = [];
  let viewerEnqueued: any[] = [];
  let geminiReply = '';

  const app = express();
  app.use(express.json());
  registerPovContemplativeRoutes(app, {
    storeDir,
    authorize: () => authorized,
    getDoc: (id) => (id === 'doc-35' ? { id: 'doc-35', title: 'Flota 1715', publishTitle: 'Flota 1715' } : null),
    docFolderOf: (id) => (id === 'doc-35' ? docFolder : ''),
    askGemini: async () => ({ ok: true, response: geminiReply }),
    runPovShots: async (spec) => {
      runCalls.push(spec);
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: {
      add: (piece) => {
        techEnqueued.push(piece);
        return { ok: true, position: 1, already: false };
      },
    },
    viewerReview: {
      add: (target) => {
        viewerEnqueued.push(target);
        return { ok: true, position: 1, already: false };
      },
    },
  });

  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const { port } = srv.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  const req = async (method: string, urlPath: string, body?: unknown) => {
    const r = await fetch(`${base}${urlPath}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };

  // 1. Fail-closed 401 when unauthorized
  assert.equal((await req('GET', '/api/pov-contemplative/doc-35')).status, 401);
  authorized = true;

  // 2. Generate recipe from Gemini
  geminiReply = JSON.stringify({ povContemplative: makeRawRecipe() });
  const gen = await req('POST', '/api/pov-contemplative/doc-35/recipe/generate', {});
  assert.equal(gen.status, 200);
  assert.equal(gen.json.recipe.version, 1);

  // 3. Stale baseVersion returns 409
  const stale = await req('PUT', '/api/pov-contemplative/doc-35/recipe', { baseVersion: 99, recipe: makeRawRecipe() });
  assert.equal(stale.status, 409);

  // 4. Images generate uses imageOnly:true and puts riskyFirst (scene 3) first
  const imgGen = await req('POST', '/api/pov-contemplative/doc-35/images/generate', { engine: 'VIDS' });
  assert.equal(imgGen.status, 200);
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].shots[0].n, 3);
  assert.equal(runCalls[0].shots[0].imageOnly, true);

  // 5. Hard gate: scenes/generate MUST return 409 before all 7 images exist
  assert.equal((await req('POST', '/api/pov-contemplative/doc-35/scenes/generate', { engine: 'VIDS' })).status, 409);

  // Create 7 opening images on disk
  for (let n = 1; n <= 7; n++) {
    fs.writeFileSync(path.join(povDir, sceneImageFileName(n)), Buffer.from(`img-${n}-v1`));
  }

  // Still 409 because group review has not run yet
  assert.equal((await req('POST', '/api/pov-contemplative/doc-35/scenes/generate', { engine: 'VIDS' })).status, 409);

  // Group review returning MAL still blocks scenes/generate
  geminiReply = 'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | MAL\nINCONSISTENTES | 3, 6\nRESUMEN | Luz distinta en escena 3 y 6.\nNOTAS | Corregir';
  const badRev = await req('POST', '/api/pov-contemplative/doc-35/images/review-group', {});
  assert.equal(badRev.status, 200);
  assert.equal(badRev.json.groupReview.verdict, 'bad');
  assert.equal((await req('POST', '/api/pov-contemplative/doc-35/scenes/generate', { engine: 'VIDS' })).status, 409);

  // Group review returning OK unlocks scenes/generate
  geminiReply = 'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Todo coherente.\nNOTAS | ninguna';
  const okRev = await req('POST', '/api/pov-contemplative/doc-35/images/review-group', {});
  assert.equal(okRev.status, 200);
  assert.equal(okRev.json.groupReviewValid, true);

  // Changing a single image byte invalidates group review -> back to 409!
  fs.writeFileSync(path.join(povDir, sceneImageFileName(3)), Buffer.from('img-3-v2-changed'));
  assert.equal((await req('POST', '/api/pov-contemplative/doc-35/scenes/generate', { engine: 'VIDS' })).status, 409);

  // Re-run group review -> passes and launches scenes with riskyFirst (3) first & imageOnly:false
  const okRev2 = await req('POST', '/api/pov-contemplative/doc-35/images/review-group', {});
  assert.equal(okRev2.json.groupReviewValid, true);
  const vidGen = await req('POST', '/api/pov-contemplative/doc-35/scenes/generate', { engine: 'VIDS' });
  assert.equal(vidGen.status, 200);
  assert.deepEqual(vidGen.json.order, [3, 1, 2, 4, 5, 6, 7]);
  assert.equal(runCalls[1].shots[0].imageOnly, false);
  assert.equal(runCalls[1].shots[0].seconds, 10);

  // 6. Media traversal rejected (400)
  assert.equal((await req('GET', '/api/pov-contemplative/doc-35/media/..%2Fsecret.mp4')).status, 400);

  // 7. Review enqueue routes work once a rendered v1.mp4 is registered
  const v1 = path.join(outDir, 'v1.mp4');
  const v1Bytes = Buffer.from('fake-mp4-bytes');
  fs.writeFileSync(v1, v1Bytes);
  const v1Sha = crypto.createHash('sha256').update(v1Bytes).digest('hex');
  const stPath = path.join(storeDir, 'pov-contemplative', 'doc-35', 'state.json');
  const stJson = JSON.parse(fs.readFileSync(stPath, 'utf8'));
  stJson.renders = [
    { version: 1, fileName: 'v1.mp4', filePath: v1, fileSha256: v1Sha, durationSec: 70, width: 1080, height: 1920, audioStream: true, renderedAt: Date.now(), recipeVersion: 1 },
  ];
  fs.writeFileSync(stPath, JSON.stringify(stJson, null, 2));

  assert.equal((await req('POST', '/api/pov-contemplative/doc-35/review/technical', {})).status, 200);
  assert.equal(techEnqueued[0].kind, 'pov_contemplative');
  assert.equal(techEnqueued[0].questionFields.PLACE, 'La Habana, julio 1715');

  assert.equal((await req('POST', '/api/pov-contemplative/doc-35/review/viewer', {})).status, 200);
  assert.equal(viewerEnqueued[0].kind, 'pov_contemplative');

  // Verify group review helpers directly
  const gPrompt = buildGroupImagesReviewPrompt(gen.json.recipe as PovContemplativeRecipe);
  assert.match(gPrompt, /7 imágenes iniciales JUNTAS/);
  const parsedWarn = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | AVISOS\nINCONSISTENTES | 2\nRESUMEN | Revisar 2\nNOTAS | luz',
    { '1': 'a' },
    1
  );
  assert.equal(parsedWarn.verdict, 'warn');
  assert.deepEqual(parsedWarn.inconsistentScenes, [2]);
  assert.equal(isGroupReviewValidFor(parsedWarn, gen.json.recipe as PovContemplativeRecipe, { '1': 'a' }), false, 'incomplete marks invalid');
});

// ───────────────────────────────────────────────────────────────────────────
// Skeptic R1 regression tests (4/4 findings + v1/v2 review SHA binding)
// ───────────────────────────────────────────────────────────────────────────

test('Skeptic #1: runPovShots rejects imageOnly without spec.own and refuses animating mismatched approvedImageMark', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-imgonly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outDir = path.join(root, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const imgFile = path.join(outDir, 'Escena_01_Imagen.jpg');
  fs.writeFileSync(imgFile, Buffer.alloc(1024, 0x22));

  let videoOrdersSent = 0;
  const app = { get: () => {}, post: () => {} };
  const handlers = registerGeminiProductionRoutes(app, {
    dataDir: root,
    port: 4200,
    ffmpegPath: () => '/usr/bin/true',
    readDocumentaries: () => [{ id: 'doc-35', title: 'Flota 1715', downloadFolderPath: root, clips: [] }],
    resolveDocFolder: () => root,
    extensionSeenAgoMs: () => 500,
    enqueueGeminiOrder: (cmd: any) => {
      if (cmd.prodKind === 'VIDEO' || cmd.vidsOrder || cmd.prodKind === 'VIDS') videoOrdersSent += 1;
    },
    dropGeminiOrder: () => {},
  });

  // Case A: imageOnly: true without spec.own must FAIL immediately without sending any video order
  const noOwnRes = await handlers.runPovShots({
    tid: 'povc-no-own',
    docId: 'doc-35',
    engine: 'GEMINI',
    outDir,
    stateFile: path.join(outDir, 'state-no-own.json'),
    refPrompt: 'hands',
    person: 'sailor',
    shots: [{ n: 1, imagePrompt: 'harbor', videoPrompt: 'pan', seconds: 10, imageOnly: true }],
    progress: () => {},
    cancelled: () => false,
  });
  assert.equal(noOwnRes.ok, false);
  assert.match((noOwnRes as any).error, /imageOnly/);
  assert.equal(videoOrdersSent, 0);

  // Case B: wrong approvedImageMark must STOP before generating any video or regenerating the image
  const staleRes = await handlers.runPovShots({
    tid: 'povc-stale-mark',
    docId: 'doc-35',
    engine: 'VIDS',
    own: { label: 'POV Contemplativo', about: 'La Habana' },
    outDir,
    stateFile: path.join(outDir, 'state-stale.json'),
    refPrompt: '',
    person: '',
    shots: [
      {
        n: 1,
        imagePrompt: 'harbor',
        videoPrompt: 'pan',
        seconds: 10,
        hasPeople: false,
        imageOnly: false,
        approvedImageMark: 'sha256:000000000000000000000000:999',
      },
    ],
    progress: () => {},
    cancelled: () => false,
  });
  assert.equal(staleRes.ok, false);
  assert.match((staleRes as any).error, /revisión conjunta/i);
  assert.equal(videoOrdersSent, 0);
});

test('Skeptic #2: scenes/generate passes exact sceneFileMark approvedImageMark for all 7 images', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-marks-'));
  const storeDir = path.join(root, 'store');
  const docFolder = path.join(root, 'doc-35');
  const povDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(path.join(povDir, 'output'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const expectedMarks = new Map<number, string>();
  for (let n = 1; n <= 7; n++) {
    const f = path.join(povDir, sceneImageFileName(n));
    fs.writeFileSync(f, Buffer.from(`approved-image-${n}`));
    expectedMarks.set(n, sceneFileMark(f));
  }

  let capturedShots: any[] = [];
  const app = express();
  app.use(express.json());
  registerPovContemplativeRoutes(app, {
    storeDir,
    authorize: () => true,
    getDoc: (id) => (id === 'doc-35' ? { id: 'doc-35', title: 'Flota 1715' } : null),
    docFolderOf: () => docFolder,
    askGemini: async (_id, prompt) =>
      prompt.includes('7 imágenes iniciales JUNTAS')
        ? { ok: true, response: 'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Ok.\nNOTAS | ninguna' }
        : { ok: true, response: JSON.stringify({ povContemplative: makeRawRecipe() }) },
    runPovShots: async (spec) => {
      capturedShots = spec.shots;
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: { add: () => ({ ok: true, position: 1, already: false }) },
    viewerReview: { add: () => ({ ok: true, position: 1, already: false }) },
  });

  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  await fetch(`${base}/api/pov-contemplative/doc-35/recipe/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  await fetch(`${base}/api/pov-contemplative/doc-35/images/review-group`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const r = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine: 'VIDS' }) });
  assert.equal(r.status, 200);
  assert.equal(capturedShots.length, 7);
  for (const sh of capturedShots) {
    assert.equal(sh.approvedImageMark, expectedMarks.get(sh.n), `scene ${sh.n} carries exact approved image mark`);
  }
});

test('Skeptic #3: panel state helpers discard cross-doc responses, preserve draft baseVersion on poll, and keep edits typed during save', () => {
  const recA = { version: 2, place: 'Doc A' };
  const recB = { version: 5, place: 'Doc B' };

  // 1. Late response from Doc A while Doc B is active must be discarded
  const late = reconcileContemplativeLoad({
    activeDocId: 'doc-b',
    reqDocId: 'doc-a',
    responseDocId: 'doc-a',
    reqSeq: 1,
    latestSeq: 1,
    current: { draft: recB, draftDocId: 'doc-b', draftBaseVersion: 5, dirty: false },
    incomingRecipe: recA,
  });
  assert.equal(late.accept, false);

  // 2. Background poll arriving while draft is dirty preserves original baseVersion (3, NOT 4!)
  const poll = reconcileContemplativeLoad({
    activeDocId: 'doc-a',
    reqDocId: 'doc-a',
    responseDocId: 'doc-a',
    reqSeq: 2,
    latestSeq: 2,
    current: { draft: { version: 3, place: 'Edited v3' }, draftDocId: 'doc-a', draftBaseVersion: 3, dirty: true },
    incomingRecipe: { version: 4, place: 'Other tab v4' },
  });
  assert.equal(poll.accept, true);
  assert.equal(poll.next?.draftBaseVersion, 3, 'original baseVersion preserved so stale save hits 409');
  assert.equal(poll.next?.draft?.place, 'Edited v3');

  // 3. Edit made while save is in flight is preserved and stays dirty (draftBaseVersion advances to saved v4)
  const newerDraft = { version: 3, place: 'Edited during save' };
  const saved = reconcileContemplativeSave({
    activeDocId: 'doc-a',
    reqDocId: 'doc-a',
    responseDocId: 'doc-a',
    sentEpoch: 10,
    currentEpoch: 11,
    sentBaseVersion: 3,
    currentDraft: newerDraft,
    savedRecipe: { version: 4, place: 'Saved earlier' },
  });
  assert.equal(saved.accept, true);
  assert.equal(saved.preservedNewerEdits, true);
  assert.equal(saved.next?.dirty, true);
  assert.equal(saved.next?.draft?.place, 'Edited during save');
  assert.equal(saved.next?.draftBaseVersion, 4);
});

test('Skeptic #4: v1.mp4 technical & viewer reviews do NOT show as current once v2.mp4 is rendered', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-v1v2-'));
  const storeDir = path.join(root, 'store');
  const docFolder = path.join(root, 'doc-35');
  const outDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo', 'output');
  fs.mkdirSync(outDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const v1 = path.join(outDir, 'v1.mp4');
  const v2 = path.join(outDir, 'v2.mp4');
  fs.writeFileSync(v1, Buffer.from('video-bytes-v1'));
  fs.writeFileSync(v2, Buffer.from('video-bytes-v2-different'));
  const sha1 = crypto.createHash('sha256').update('video-bytes-v1').digest('hex');
  const sha2 = crypto.createHash('sha256').update('video-bytes-v2-different').digest('hex');

  const stDir = path.join(storeDir, 'pov-contemplative', 'doc-35');
  fs.mkdirSync(stDir, { recursive: true });
  const viewerDir = path.join(storeDir, 'viewer-review', 'results', 'pov_contemplative', 'doc-35');
  fs.mkdirSync(viewerDir, { recursive: true });

  // Write reviews tied to v1.mp4 (sha1)
  fs.writeFileSync(
    path.join(stDir, 'review_technical.json'),
    JSON.stringify({ status: 'done', score: 9, verdict: 'publicar', summary: 'Bien v1', fileSha256: sha1, at: 1000 })
  );
  fs.writeFileSync(
    path.join(viewerDir, 'pov.json'),
    JSON.stringify({ status: 'done', score: 8, about: 'Havana v1', fileSha256: sha1, at: 1000 })
  );

  // State currently at v1
  const stFile = path.join(stDir, 'state.json');
  const baseState = {
    docId: 'doc-35',
    recipe: normalizeContemplativeRecipe(makeRawRecipe(), null, 1000),
    groupReview: null,
    renders: [{ version: 1, fileName: 'v1.mp4', filePath: v1, fileSha256: sha1, durationSec: 70, width: 1080, height: 1920, audioStream: true, renderedAt: 1000, recipeVersion: 1 }],
    updatedAt: 1000,
  };
  fs.writeFileSync(stFile, JSON.stringify(baseState));

  const app = express();
  registerPovContemplativeRoutes(app, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: 'doc-35', title: 'Flota 1715' }),
    docFolderOf: () => docFolder,
    askGemini: async () => ({ ok: false, error: 'unused' }),
    runPovShots: async () => ({ ok: true, files: {} }),
    stopPovShots: () => {},
    shortReview: { add: () => ({ ok: true, position: 1, already: false }) },
    viewerReview: { add: () => ({ ok: true, position: 1, already: false }) },
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  // For v1: both reviews match current video
  const r1 = await (await fetch(`${base}/api/pov-contemplative/doc-35`)).json() as any;
  assert.equal(r1.reviews.technical.matchesCurrentVideo, true);
  assert.equal(r1.reviews.technical.result.score, 9);
  assert.equal(r1.reviews.viewer.matchesCurrentVideo, true);
  assert.match(r1.colaSummary, /9\/10/);

  // Now v2.mp4 is rendered (sha2): v1 reviews MUST NOT count as current!
  baseState.renders.push({ version: 2, fileName: 'v2.mp4', filePath: v2, fileSha256: sha2, durationSec: 70, width: 1080, height: 1920, audioStream: true, renderedAt: 2000, recipeVersion: 1 });
  fs.writeFileSync(stFile, JSON.stringify(baseState));

  const r2 = await (await fetch(`${base}/api/pov-contemplative/doc-35`)).json() as any;
  assert.equal(r2.reviews.technical.matchesCurrentVideo, false);
  assert.equal(r2.reviews.technical.result, null);
  assert.equal(r2.reviews.technical.staleResult.score, 9);
  assert.equal(r2.reviews.viewer.matchesCurrentVideo, false);
  assert.equal(r2.reviews.viewer.result, null);
  assert.match(r2.colaSummary, /pendiente para esta versión/);
});

// ───────────────────────────────────────────────────────────────────────────
// Skeptic Server R2 regression tests (6/6 points — 1 dedicated test each)
// ───────────────────────────────────────────────────────────────────────────

test('Server #1: VEREDICTO OK with INCONSISTENTES 3, 6 becomes warn/ok:false and blocks animation', () => {
  const recipe = normalizeContemplativeRecipe(makeRawRecipe(), null, 1000);
  const marks = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [String(n), `sha256:${n}:100`]));
  const parsed = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | OK\nINCONSISTENTES | 3, 6\nRESUMEN | 3 y 6 no casan.\nNOTAS | revisar luz',
    marks,
    recipe.version
  );
  assert.equal(parsed.verdict, 'warn');
  assert.equal(parsed.ok, false, 'inconsistent scenes must NEVER be marked ok:true');
  assert.deepEqual(parsed.inconsistentScenes, [3, 6]);
  assert.equal(isGroupReviewValidFor(parsed, recipe, marks), false);

  // Even a manually forged verdict:'ok' with inconsistentScenes must be rejected
  assert.equal(isGroupReviewValidFor({ ...parsed, ok: true, verdict: 'ok' }, recipe, marks), false);
});

test('Server #2: truncated or ambiguous group-review answers fail closed (must confirm all 7 images)', () => {
  const recipe = normalizeContemplativeRecipe(makeRawRecipe(), null, 1000);
  const marks = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [String(n), `sha256:${n}:100`]));

  // Truncated after VEREDICTO | OK
  const truncated = parseGroupImagesReviewAnswer('VEREDICTO | OK', marks, recipe.version);
  assert.equal(truncated.ok, false);
  assert.equal(truncated.verdict, 'bad');
  assert.equal(isGroupReviewValidFor(truncated, recipe, marks), false);

  // Missing image 7 in IMAGENES_VISTAS
  const missing7 = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Bien.\nNOTAS | ninguna',
    marks,
    recipe.version
  );
  assert.equal(missing7.ok, false);
  assert.equal(missing7.verdict, 'bad');

  // Duplicate/ambiguous verdicts
  const dupVerdict = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | OK\nVEREDICTO | MAL\nINCONSISTENTES | ninguno\nRESUMEN | Bien.\nNOTAS | ninguna',
    marks,
    recipe.version
  );
  assert.equal(dupVerdict.ok, false);
  assert.equal(dupVerdict.verdict, 'bad');
});

test('Server #3: scenes/generate sends the SAVED groupReview imageMarks directly (never recomputes changed file)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-s3-'));
  const storeDir = path.join(root, 'store');
  const docFolder = path.join(root, 'doc-35');
  const povDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(path.join(povDir, 'output'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (let n = 1; n <= 7; n++) {
    fs.writeFileSync(path.join(povDir, sceneImageFileName(n)), Buffer.from(`saved-img-${n}`));
  }
  const savedRecipe = normalizeContemplativeRecipe(makeRawRecipe(), null, 1000);
  let capturedShots: any[] = [];

  const app = express();
  app.use(express.json());
  registerPovContemplativeRoutes(app, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: 'doc-35', title: 'Flota 1715' }),
    docFolderOf: () => docFolder,
    askGemini: async () => ({
      ok: true,
      response: 'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Todo bien.\nNOTAS | ninguna',
    }),
    runPovShots: async (spec) => {
      capturedShots = spec.shots;
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: { add: () => ({ ok: true, position: 1, already: false }) },
    viewerReview: { add: () => ({ ok: true, position: 1, already: false }) },
  });

  const stDir = path.join(storeDir, 'pov-contemplative', 'doc-35');
  fs.mkdirSync(stDir, { recursive: true });
  fs.writeFileSync(path.join(stDir, 'state.json'), JSON.stringify({ docId: 'doc-35', recipe: savedRecipe, groupReview: null, clipReviews: {}, renders: [], updatedAt: 1000 }));

  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  const rev = await (await fetch(`${base}/api/pov-contemplative/doc-35/images/review-group`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json() as any;
  const savedMarks = rev.groupReview.imageMarks;
  assert.match(savedMarks['3'], /^sha256:/, 'groupReview stores unified sceneFileMark format');

  const gen = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine: 'VIDS' }) });
  assert.equal(gen.status, 200);
  for (const sh of capturedShots) {
    assert.equal(sh.approvedImageMark, savedMarks[String(sh.n)]);
  }
});

test('Server #4 & #6: /render rejects clips without current groupReview, recipe match, or clean ambient-only audio review; motion prompt includes s.sound', async (t) => {
  // Motion prompt MUST embed s.sound and explicit no-speech/no-music/no-text rules
  const s3 = sampleScenes()[2];
  const motionPrompt = buildContemplativeMotionPrompt(s3);
  assert.match(motionPrompt, /Mercado y murmullo suave/);
  assert.match(motionPrompt, /NO spoken words/);
  assert.match(motionPrompt, /NO music/);
  assert.match(motionPrompt, /NO subtitles/);

  // Clip review parser MUST fail closed if voice, music, extra text, or missing line
  const clipPrompt = buildClipAudioVisualReviewPrompt(s3);
  assert.match(clipPrompt, /VOZ \| NO/);
  const baseMeta = { n: 3, videoMark: 'sha256:v:1', imageMark: 'sha256:i:1', promptMark: contemplativeScenePromptMark(s3), recipeVersion: 1 };
  assert.equal(parseClipAudioVisualReviewAnswer('VEREDICTO | OK\nVOZ | SI\nMUSICA | NO\nTEXTO_EXTRA | NO\nRESUMEN | Se oye voz.', baseMeta).ok, false);
  assert.equal(parseClipAudioVisualReviewAnswer('VEREDICTO | OK\nVOZ | NO\nMUSICA | SI\nTEXTO_EXTRA | NO\nRESUMEN | Se oye música.', baseMeta).ok, false);
  assert.equal(parseClipAudioVisualReviewAnswer('VEREDICTO | OK\nVOZ | NO\nMUSICA | NO\nTEXTO_EXTRA | SI\nRESUMEN | Hay texto.', baseMeta).ok, false);
  assert.equal(parseClipAudioVisualReviewAnswer('VEREDICTO | OK', baseMeta).ok, false);
  const goodClip = parseClipAudioVisualReviewAnswer('VEREDICTO | OK\nVOZ | NO\nMUSICA | NO\nTEXTO_EXTRA | NO\nRESUMEN | Solo ambiente limpio.', baseMeta);
  assert.equal(goodClip.ok, true);
  assert.equal(isClipReviewValidFor(goodClip, baseMeta), true);
  assert.equal(isClipReviewValidFor(goodClip, { ...baseMeta, recipeVersion: 2 }), false, 'older recipe rejected');

  // HTTP /render blocks old/unreviewed MP4s even when vertical & long enough
  const ffmpeg = resolveContemplativeFfmpegBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-s46-'));
  const storeDir = path.join(root, 'store');
  const docFolder = path.join(root, 'doc-35');
  const povDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(path.join(povDir, 'output'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (let n = 1; n <= 7; n++) {
    fs.writeFileSync(path.join(povDir, sceneImageFileName(n)), Buffer.from(`img-${n}`));
    execFileSync(
      ffmpeg,
      ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=navy:s=180x320:d=1.2:r=30', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=1.2', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(povDir, sceneVideoFileName(n))],
      { stdio: 'ignore' }
    );
  }
  const app = express();
  app.use(express.json());
  registerPovContemplativeRoutes(app, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: 'doc-35', title: 'Flota 1715' }),
    docFolderOf: () => docFolder,
    askGemini: async (_id, prompt) =>
      prompt.includes('7 imágenes iniciales JUNTAS')
        ? { ok: true, response: 'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Ok.\nNOTAS | ninguna' }
        : prompt.includes('VOZ | NO')
        ? { ok: true, response: 'VEREDICTO | OK\nVOZ | NO\nMUSICA | NO\nTEXTO_EXTRA | NO\nRESUMEN | Ambiente limpio.' }
        : { ok: true, response: JSON.stringify({ povContemplative: makeRawRecipe() }) },
    runPovShots: async () => ({ ok: true, files: {} }),
    stopPovShots: () => {},
    shortReview: { add: () => ({ ok: true, position: 1, already: false }) },
    viewerReview: { add: () => ({ ok: true, position: 1, already: false }) },
    ffmpegBin: () => ffmpeg,
    minSceneSec: 1.0,
    sceneSec: 1.2,
    crossfadeSec: 0.2,
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  await fetch(`${base}/api/pov-contemplative/doc-35/recipe/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  // Without group review: /render MUST fail 409
  assert.equal((await fetch(`${base}/api/pov-contemplative/doc-35/render`, { method: 'POST' })).status, 409);

  // With group review OK but WITHOUT audio/content clip reviews: /render MUST fail 409
  await fetch(`${base}/api/pov-contemplative/doc-35/images/review-group`, { method: 'POST' });
  assert.equal((await fetch(`${base}/api/pov-contemplative/doc-35/render`, { method: 'POST' })).status, 409);

  // Run /scenes/review -> all 7 clips approved -> /render succeeds!
  const crev = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(crev.status, 200);
  const okRender = await fetch(`${base}/api/pov-contemplative/doc-35/render`, { method: 'POST' });
  assert.equal(okRender.status, 200);

  // Now edit recipe scene 3 -> invalidates groupReview & clipReviews -> /render MUST fail 409!
  const edited = makeRawRecipe();
  edited.scenes[2].motion = 'Slow different gesture of vendor offering fruit without speech.';
  await fetch(`${base}/api/pov-contemplative/doc-35/recipe`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipe: edited }) });
  assert.equal((await fetch(`${base}/api/pov-contemplative/doc-35/render`, { method: 'POST' })).status, 409);
});

test('Server #5: concurrent group reviews reject the 2nd with 409 so an older OK can never overwrite a rejection', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-s5-'));
  const storeDir = path.join(root, 'store');
  const docFolder = path.join(root, 'doc-35');
  const povDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(path.join(povDir, 'output'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (let n = 1; n <= 7; n++) {
    fs.writeFileSync(path.join(povDir, sceneImageFileName(n)), Buffer.from(`s5-img-${n}`));
  }
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((res) => { releaseFirst = res; });
  let firstStarted!: () => void;
  const startedGate = new Promise<void>((res) => { firstStarted = res; });

  const stDir = path.join(storeDir, 'pov-contemplative', 'doc-35');
  fs.mkdirSync(stDir, { recursive: true });
  fs.writeFileSync(
    path.join(stDir, 'state.json'),
    JSON.stringify({ docId: 'doc-35', recipe: normalizeContemplativeRecipe(makeRawRecipe(), null, 1000), groupReview: null, clipReviews: {}, renders: [], updatedAt: 1000 })
  );

  const app = express();
  registerPovContemplativeRoutes(app, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: 'doc-35', title: 'Flota 1715' }),
    docFolderOf: () => docFolder,
    askGemini: async () => {
      firstStarted();
      await firstGate;
      return { ok: true, response: 'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | MAL\nINCONSISTENTES | 2\nRESUMEN | Rechazada.\nNOTAS | corregir' };
    },
    runPovShots: async () => ({ ok: true, files: {} }),
    stopPovShots: () => {},
    shortReview: { add: () => ({ ok: true, position: 1, already: false }) },
    viewerReview: { add: () => ({ ok: true, position: 1, already: false }) },
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  const firstPromise = fetch(`${base}/api/pov-contemplative/doc-35/images/review-group`, { method: 'POST' });
  await startedGate;
  const secondResp = await fetch(`${base}/api/pov-contemplative/doc-35/images/review-group`, { method: 'POST' });
  assert.equal(secondResp.status, 409, '2nd concurrent group review must be rejected with 409');
  releaseFirst();
  const firstResp = await firstPromise;
  assert.equal(firstResp.status, 200);
});

test('POV Contemplativo groupReview warn override: requires anyway+confirmedBy+confirmedReason+confirmedReviewAt, records override, and NEVER bypasses bad or inconsistentScenes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pov-warn-'));
  const storeDir = path.join(root, 'store');
  const docFolder = path.join(root, 'doc');
  const povDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo');
  fs.mkdirSync(path.join(povDir, 'output'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const marks: Record<string, string> = {};
  for (let n = 1; n <= 7; n++) {
    const f = path.join(povDir, sceneImageFileName(n));
    fs.writeFileSync(f, Buffer.from(`warn-img-${n}`));
    marks[String(n)] = sceneFileMark(f);
  }
  const recipe = normalizeContemplativeRecipe(makeRawRecipe(), null, 1000);
  const stDir = path.join(storeDir, 'pov-contemplative', 'doc-35');
  fs.mkdirSync(stDir, { recursive: true });
  const writeState = (verdict: 'warn' | 'bad', inconsistentScenes: number[]) => {
    fs.writeFileSync(
      path.join(stDir, 'state.json'),
      JSON.stringify({
        docId: 'doc-35',
        recipe,
        groupReview: {
          ok: false,
          verdict,
          summary: 'Muy coherente, ligero brillo en manga.',
          imagesSeen: [1, 2, 3, 4, 5, 6, 7],
          inconsistentScenes,
          notes: '',
          imageMarks: marks,
          recipeVersion: recipe.version,
          at: 20261230,
        },
        clipReviews: {},
        renders: [],
        updatedAt: 20261230,
      })
    );
  };

  let startedCount = 0;
  const app = express();
  app.use(express.json());
  registerPovContemplativeRoutes(app, {
    storeDir,
    authorize: () => true,
    getDoc: () => ({ id: 'doc-35', title: 'Flota 1715' }),
    docFolderOf: () => docFolder,
    askGemini: async () => ({ ok: true, response: '' }),
    runPovShots: async () => {
      startedCount += 1;
      return { ok: true, files: {} };
    },
    stopPovShots: () => {},
    shortReview: { add: () => ({ ok: true, position: 1, already: false }) },
    viewerReview: { add: () => ({ ok: true, position: 1, already: false }) },
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  // 1) bad verdict with anyway: true MUST STILL return 409
  writeState('bad', []);
  const rBad = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anyway: true, confirmedBy: 'Viral Clips', confirmedReason: 'Revisadas las 7 imágenes manualmente.', confirmedReviewAt: 20261230 }),
  });
  assert.equal(rBad.status, 409);

  // 2) warn with inconsistentScenes: [3] MUST STILL return 409
  writeState('warn', [3]);
  const rInc = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anyway: true, confirmedBy: 'Viral Clips', confirmedReason: 'Revisadas las 7 imágenes manualmente.', confirmedReviewAt: 20261230 }),
  });
  assert.equal(rInc.status, 409);

  // 3) warn with 0 inconsistentScenes without anyway -> 409 with warnEligible: true
  writeState('warn', []);
  const rNoAnyway = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(rNoAnyway.status, 409);
  assert.equal((await rNoAnyway.json()).warnEligible, true);

  // 4) warn with anyway: true but missing reason -> 400
  const rNoReason = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anyway: true, confirmedBy: 'Viral Clips', confirmedReason: 'ok', confirmedReviewAt: 20261230 }),
  });
  assert.equal(rNoReason.status, 400);

  // 4b) Skeptic #2: non-string objects `{}` MUST be rejected with 400 (never coerced to "[object Object]")
  const rObjReason = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anyway: true, confirmedBy: {}, confirmedReason: {}, confirmedReviewAt: 20261230 }),
  });
  assert.equal(rObjReason.status, 400);

  // 5) warn with stale confirmedReviewAt -> 409
  const rStale = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anyway: true, confirmedBy: 'Viral Clips', confirmedReason: 'Revisadas las 7 imágenes manualmente.', confirmedReviewAt: 999 }),
  });
  assert.equal(rStale.status, 409);

  // 6) warn with complete confirmation -> 200 and persisted groupWarnOverride!
  const rOk = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anyway: true, confirmedBy: 'Viral Clips', confirmedReason: 'OK histórico 7/7 e imágenes revisadas visualmente sin fallos reales.', confirmedReviewAt: 20261230 }),
  });
  assert.equal(rOk.status, 200);
  const saved = JSON.parse(fs.readFileSync(path.join(stDir, 'state.json'), 'utf8'));
  assert.equal(saved.groupWarnOverride?.by, 'Viral Clips');
  assert.equal(saved.groupWarnOverride?.reviewAt, 20261230);
  assert.equal(startedCount, 1);

  // 7) Skeptic #1 & loadState: GET state reloads groupWarnOverride -> groupReviewValid === true,
  //    AND a subsequent scenes/generate call without anyway MUST STILL require explicit confirmation (409)!
  await new Promise((r) => setTimeout(r, 20));
  const rGet = await fetch(`${base}/api/pov-contemplative/doc-35`);
  assert.equal(rGet.status, 200);
  assert.equal((await rGet.json()).groupReviewValid, true);

  const rSecondNoAnyway = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ only: [2] }),
  });
  assert.equal(rSecondNoAnyway.status, 409);

  // 8) Audited override for minor inconsistentScenes in `warn` (NEVER `bad`):
  // 8a) `bad` with inconsistentScenes [3, 6] and full independent override MUST STILL return 409
  writeState('bad', [3, 6]);
  const rBadInc = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anyway: true,
      reviewedBy: 'Continuity Director',
      approvedInconsistentScenes: [3, 6],
      reason: 'Intento de override en bad debe fallar siempre.',
      confirmedReviewAt: 20261230,
    }),
  });
  assert.equal(rBadInc.status, 409);

  // 8b) `warn` with inconsistentScenes [3, 6] + non-independent or invented reviewedBy ("Viral Clips", "Viral Clips 2", "123") -> 400
  writeState('warn', [3, 6]);
  for (const badReviewer of ['Viral Clips', 'Viral Clips 2', '123', 'Generador principal']) {
    const rBadRev = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anyway: true,
        reviewedBy: badReviewer,
        approvedInconsistentScenes: [3, 6],
        reason: 'El generador o un revisor no reconocido no puede aprobar escenas inconsistentes.',
        confirmedReviewAt: 20261230,
      }),
    });
    assert.equal(rBadRev.status, 400, `reviewedBy="${badReviewer}" must be rejected`);
  }

  // 8c) `warn` with partial [3] OR duplicate [3, 3, 6] approvedInconsistentScenes -> 409
  for (const badScenes of [[3], [3, 3, 6], [1, 2, 3, 4, 5, 6, 7]]) {
    const rBadList = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anyway: true,
        reviewedBy: 'Video Auditor',
        approvedInconsistentScenes: badScenes,
        reason: 'Lista parcial, duplicada o sobredimensionada debe fallar.',
        confirmedReviewAt: 20261230,
      }),
    });
    assert.equal(rBadList.status, 409, `approvedInconsistentScenes=${JSON.stringify(badScenes)} must be rejected`);
  }

  // 8d) `warn` with full audited override (independent reviewedBy + exact [3, 6] + reason + confirmedReviewAt) -> 200 & persisted in state.json
  const rMinorOk = await fetch(`${base}/api/pov-contemplative/doc-35/scenes/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anyway: true,
      reviewedBy: 'Continuity Director',
      approvedInconsistentScenes: [6, 3],
      reason: 'Diferencia menor de reflejo en S3 y S6 verificada fotograma a fotograma; continuidad histórica intacta.',
      confirmedReviewAt: 20261230,
    }),
  });
  assert.equal(rMinorOk.status, 200);
  const savedMinor = JSON.parse(fs.readFileSync(path.join(stDir, 'state.json'), 'utf8'));
  assert.equal(savedMinor.groupWarnOverride?.reviewedBy, 'Continuity Director');
  assert.deepEqual(savedMinor.groupWarnOverride?.approvedInconsistentScenes, [3, 6]);
  assert.equal(savedMinor.groupWarnOverride?.reviewAt, 20261230);
  assert.equal(startedCount, 2);

  await new Promise((r) => setTimeout(r, 20));
  const rGetMinor = await fetch(`${base}/api/pov-contemplative/doc-35`);
  assert.equal(rGetMinor.status, 200);
  assert.equal((await rGetMinor.json()).groupReviewValid, true);
});

test('POV Contemplativo v2: 14 scenes x 5 s (~67.7 s >= 62 s) recipe, interactions in motion prompt, per-scene diegetic audio without global loudnorm, and real FFmpeg render', async (t) => {
  // 1) Recipe prompt asks for 14 scenes x 5 s (~68 s >= 62 s), rich interactions, and distinct per-scene diegetic audio
  const recipePrompt = buildContemplativeRecipePrompt({
    docTitle: 'The 1715 Treasure Fleet',
    narrationSummary: 'Havana harbor in July 1715 before the fleet sailed.',
    placeHint: 'La Habana, julio 1715',
  });
  assert.match(recipePrompt, /Exactly 14 brisk, varied contemplative scenes of ~5 seconds/);
  assert.match(recipePrompt, />= 62 s/);
  assert.match(recipePrompt, /RICH INTERACTIONS/i);
  assert.match(recipePrompt, /DISTINCT PER-SCENE DIEGETIC AUDIO/i);

  // 2) Safe media filenames allow scenes 01..16 and reject 00 / 17
  assert.equal(isSafeMediaFileName('Escena_14_Imagen.jpg'), true);
  assert.equal(isSafeMediaFileName('Escena_14.mp4'), true);
  assert.equal(isSafeMediaFileName('Escena_16.mp4'), true);
  assert.equal(isSafeMediaFileName('Escena_00.mp4'), false);
  assert.equal(isSafeMediaFileName('Escena_17.mp4'), false);

  // 3) 14-scene recipe normalizes cleanly with default sceneSec = 5 (~67.7 s >= 62 s); 12x5 s (~58 s < 62 s) is rejected
  const makeV2Scenes = (count: number) =>
    Array.from({ length: count }, (_, idx) => {
      const n = idx + 1;
      return {
        n,
        image: `Vertical 9:16 eye-level POV shot ${n} in July 1715 Havana harbor with weathered limestone walls and period detail.`,
        motion: `Natural eye-level POV step forward in scene ${n} with concrete physical detail and zero speech.`,
        interaction: n % 2 === 1 ? `Mano empuja el pestillo de madera en escena ${n}` : 'No',
        hasPeople: n % 3 === 0,
        sound: `Sonido diegético concreto ${n}: golpes de madera, pasos sobre piedra húmeda`,
        ...(n === 5 ? { risky: true } : {}),
      };
    });
  assert.throws(
    () =>
      normalizeContemplativeRecipe({
        place: 'La Habana, julio 1715',
        dayArc: 'Amanecer a atardecer',
        openingText: 'Havana, July 1715. Days before the fleet sailed.',
        openingTextSec: 4.6,
        scenes: makeV2Scenes(12),
      }),
    /mínimo de 62 s/
  );
  const fourteenScenes = makeV2Scenes(14);
  const recipe14 = normalizeContemplativeRecipe({
    place: 'La Habana, julio 1715',
    dayArc: 'Amanecer a atardecer',
    openingText: 'Havana, July 1715. Days before the fleet sailed.',
    openingTextSec: 4.6,
    scenes: fourteenScenes,
  });
  assert.equal(recipe14.scenes.length, 14);
  assert.equal(recipe14.sceneSec, 5);
  assert.equal(recipe14.riskyFirst, 5);

  // 4) Motion prompt includes physical/gesture interaction when non-'No', omits when 'No', and demands distinct foley
  const motionWithInt = buildContemplativeMotionPrompt(recipe14.scenes[0]);
  assert.match(motionWithInt, /Visible wordless physical\/gesture interaction: Mano empuja el pestillo/);
  assert.match(motionWithInt, /Distinct action-synced diegetic foley for this scene only/);
  const motionNoInt = buildContemplativeMotionPrompt(recipe14.scenes[1]);
  assert.doesNotMatch(motionNoInt, /Visible wordless physical\/gesture interaction:/);

  // 5) Clip audio/visual review prompt reflects 5 s duration and checks against flat white-noise wall
  const clipRevPrompt = buildClipAudioVisualReviewPrompt(recipe14.scenes[0], recipe14.sceneSec);
  assert.match(clipRevPrompt, /~5 s/);
  assert.match(clipRevPrompt, /ruido blanco/i);

  // 6) Group review prompt & parser validate all 14 images (and reject missing #14)
  const grpPrompt = buildGroupImagesReviewPrompt(recipe14);
  assert.match(grpPrompt, /14 imágenes iniciales JUNTAS/);
  assert.match(grpPrompt, /IMAGENES_VISTAS \| 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14/);
  const marks14: Record<string, string> = {};
  for (let n = 1; n <= 14; n++) marks14[String(n)] = `mark-${n}`;
  const revMissing14 = parseGroupImagesReviewAnswer(
    [
      'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13',
      'VEREDICTO | OK',
      'INCONSISTENTES | ninguno',
      'RESUMEN | Faltó la 14.',
      'NOTAS | ninguna',
    ].join('\n'),
    marks14,
    recipe14.version,
    1000,
    14
  );
  assert.equal(revMissing14.ok, false);
  const revOk14 = parseGroupImagesReviewAnswer(
    [
      'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14',
      'VEREDICTO | OK',
      'INCONSISTENTES | ninguno',
      'RESUMEN | Las 14 imágenes mantienen continuidad perfecta.',
      'NOTAS | ninguna',
    ].join('\n'),
    marks14,
    recipe14.version,
    1000,
    14
  );
  assert.equal(revOk14.ok, true);
  assert.equal(isGroupReviewValidFor(revOk14, recipe14, marks14), true);

  // 7) 14-scene FFmpeg plan uses 5 s target, 0.18 s acrossfade (~67.7 s >= 62 s), per-scene highpass+afftdn+alimiter, and NO global loudnorm
  const plan14 = buildContemplativeFfmpegPlan({
    clips: Array.from({ length: 14 }, (_, i) => ({
      filePath: `/tmp/Escena_${String(i + 1).padStart(2, '0')}.mp4`,
      hasAudio: true,
      durationSec: 5,
    })),
    openingText: recipe14.openingText,
    openingTextFilePath: '/tmp/opening.txt',
    openingTextSec: 4.6,
    fontFilePath: '/tmp/font.ttf',
  });
  assert.equal(plan14.args.filter((a) => a === '-i').length, 14);
  assert.equal((plan14.filterComplex.match(/acrossfade=d=0\.180:/g) || []).length, 13);
  assert.equal((plan14.filterComplex.match(/highpass=f=65,afftdn=nr=10:nf=-32,alimiter=limit=0\.89/g) || []).length, 14);
  assert.doesNotMatch(plan14.filterComplex, /loudnorm=/);
  assert.ok(plan14.totalDurationSec >= 62, `expected >= 62 s, got ${plan14.totalDurationSec}`);

  // 8) Real FFmpeg render with 14 short vertical clips produces valid v1.mp4 with audio
  const ffmpeg = resolveContemplativeFfmpegBin();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-povc-v2-render-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outputDir = path.join(dir, 'output');
  fs.mkdirSync(outputDir, { recursive: true });
  const clips14: Array<{ filePath: string; hasAudio: boolean; durationSec: number }> = [];
  for (let i = 1; i <= 14; i++) {
    const f = path.join(dir, sceneVideoFileName(i));
    execFileSync(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=0x223344:s=180x320:d=1.2:r=24`,
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=${200 + i * 35}:duration=1.2`,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        f,
      ],
      { stdio: 'pipe' }
    );
    clips14.push({ filePath: f, hasAudio: true, durationSec: 1.2 });
  }
  const rendered = await renderContemplativeVideo({
    outputDir,
    clips: clips14,
    openingText: recipe14.openingText,
    openingTextSec: 4.0,
    ffmpegBin: ffmpeg,
    sceneSec: 1.2,
    crossfadeSec: 0.18,
    width: 180,
    height: 320,
    fps: 24,
    recipeVersion: recipe14.version,
  });
  assert.equal(rendered.fileName, 'v1.mp4');
  assert.equal(rendered.width, 180);
  assert.equal(rendered.height, 320);
  assert.equal(rendered.audioStream, true);
  assert.ok(rendered.durationSec > 13 && rendered.durationSec < 17, `expected ~14.5 s, got ${rendered.durationSec}`);

  // 9) Skeptic #1 & #2 fixes:
  // 9a) v2 requireAudio rejects silent clips (while legacy requireAudio=false keeps warning only)
  const silentV2 = validateContemplativeClip({ exists: true, seconds: 5.0, width: 1080, height: 1920, hasAudio: false }, 4.5, { requireAudio: true });
  assert.equal(silentV2.ok, false);
  assert.match(silentV2.errors.join(' '), /sonido propio/i);
  const silentLegacy = validateContemplativeClip({ exists: true, seconds: 10.0, width: 1080, height: 1920, hasAudio: false }, 9.5);
  assert.equal(silentLegacy.ok, true);

  // 9b) v2 rejects identical consecutive scene sound descriptions
  const dupSoundScenes = fourteenScenes.map((s) =>
    s.n === 2 ? { ...s, sound: fourteenScenes[0].sound } : s
  );
  assert.throws(
    () =>
      normalizeContemplativeRecipe({
        place: 'La Habana, julio 1715',
        dayArc: 'Amanecer a atardecer',
        openingText: 'Havana, July 1715. Days before the fleet sailed.',
        openingTextSec: 4.6,
        scenes: dupSoundScenes,
      }),
    /repiten exactamente el mismo sonido/
  );

  // 9c) Group review expands numeric ranges `8-14` into [8..14] and rejects reversed/out-of-range specs fail-closed
  const revRange = parseGroupImagesReviewAnswer(
    [
      'IMAGENES_VISTAS | 1-14',
      'VEREDICTO | AVISOS',
      'INCONSISTENTES | 8-14',
      'RESUMEN | Diferencias menores entre las escenas 8 y 14.',
      'NOTAS | Revisar luz.',
    ].join('\n'),
    marks14,
    recipe14.version,
    1000,
    14
  );
  assert.equal(revRange.verdict, 'warn');
  assert.deepEqual(revRange.inconsistentScenes, [8, 9, 10, 11, 12, 13, 14]);
  const revBadRange = parseGroupImagesReviewAnswer(
    [
      'IMAGENES_VISTAS | 1-14',
      'VEREDICTO | AVISOS',
      'INCONSISTENTES | 14-8',
      'RESUMEN | Rango invertido.',
      'NOTAS | ninguna',
    ].join('\n'),
    marks14,
    recipe14.version,
    1000,
    14
  );
  assert.equal(revBadRange.ok, false);
  assert.equal(revBadRange.verdict, 'bad');
});
