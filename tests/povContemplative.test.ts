import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  buildContemplativeFfmpegPlan,
  buildContemplativeRecipePrompt,
  buildGroupImagesReviewPrompt,
  isGroupReviewValidFor,
  normalizeContemplativeRecipe,
  orderScenesRiskyFirst,
  parseContemplativeRecipeAnswer,
  parseGroupImagesReviewAnswer,
  probeContemplativeClip,
  registerPovContemplativeRoutes,
  renderContemplativeVideo,
  resolveContemplativeFfmpegBin,
  sceneImageFileName,
  sceneVideoFileName,
  validateContemplativeClip,
  type PovContemplativeRecipe,
} from '../server/povContemplative';
import { fillQuestion, POV_CONTEMPLATIVE_PROMPT } from '../server/shortReviewPrompts';
import { shortPrompt } from '../server/shortReview';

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

  // Reject wrong scene count
  assert.throws(() => normalizeContemplativeRecipe(makeRawRecipe({ scenes: sampleScenes().slice(0, 6) })), /exactamente 7/);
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
  assert.match(plan.filterComplex, /enable='between\(t,0,4\.000\)'/);
  assert.equal((plan.filterComplex.match(/acrossfade=/g) || []).length, 6, '6 audio crossfades across 7 scenes');
  assert.match(plan.filterComplex, /anullsrc=/, 'injects silence when a clip lacks audio');
  assert.doesNotMatch(plan.filterComplex, /subtitles=|ass=/);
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
  geminiReply = 'VEREDICTO | MAL\nINCONSISTENTES | 3, 6\nRESUMEN | Luz distinta en escena 3 y 6.\nNOTAS | Corregir';
  const badRev = await req('POST', '/api/pov-contemplative/doc-35/images/review-group', {});
  assert.equal(badRev.status, 200);
  assert.equal(badRev.json.groupReview.verdict, 'bad');
  assert.equal((await req('POST', '/api/pov-contemplative/doc-35/scenes/generate', { engine: 'VIDS' })).status, 409);

  // Group review returning OK unlocks scenes/generate
  geminiReply = 'VEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Todo coherente.\nNOTAS | ninguna';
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
  fs.writeFileSync(v1, Buffer.from('fake-mp4-bytes'));
  const stPath = path.join(storeDir, 'pov-contemplative', 'doc-35', 'state.json');
  const stJson = JSON.parse(fs.readFileSync(stPath, 'utf8'));
  stJson.renders = [
    { version: 1, fileName: 'v1.mp4', filePath: v1, fileSha256: 'abc', durationSec: 70, width: 1080, height: 1920, audioStream: true, renderedAt: Date.now(), recipeVersion: 1 },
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
  const parsedWarn = parseGroupImagesReviewAnswer('VEREDICTO | AVISOS\nINCONSISTENTES | 2\nRESUMEN | Revisar 2\nNOTAS | luz', { '1': 'a' }, 1);
  assert.equal(parsedWarn.verdict, 'warn');
  assert.deepEqual(parsedWarn.inconsistentScenes, [2]);
  assert.equal(isGroupReviewValidFor(parsedWarn, gen.json.recipe as PovContemplativeRecipe, { '1': 'a' }), false, 'incomplete marks invalid');
});
