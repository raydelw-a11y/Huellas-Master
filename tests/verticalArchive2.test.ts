import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';
import {
  buildArchiveCreditAss,
  buildArchivePhotoMotionFilter,
  REQUIRED_VERTICAL_ARCHIVE_COUNT,
  validateVerticalArchiveRequirement,
  type VerticalArchiveItem,
} from '../server/verticalArchive';
import {
  buildTrailerFfmpeg,
  trailerArchiveCreditAss,
  TRAILER_CRUSH_BLACKS,
  type TrailerRecipe,
  type TrailerShotSource,
  type TrailerTimeline,
} from '../server/viralTrailer';
import { normalizeViralOriginal, trailerIssues, viralOriginalIssues } from '../server/shortOriginals';
import { buildSplitScreenPlan, validateSplitScreenSpec } from '../server/formatSplitScreen';

function validArchivePair(): VerticalArchiveItem[] {
  return [
    {
      sceneNumber: 1,
      credit: 'Library of Congress · 1906',
      license: 'Public Domain',
      sourceUrl: 'https://www.loc.gov/item/2001704352/',
      origin: 'archive',
      historianVerified: true,
      historianNote: 'Fotografía original del puerto de San Francisco, abril 1906.',
      motion: 'zoom_in',
    },
    {
      sceneNumber: 2,
      credit: 'National Archives (NARA) · 1906',
      license: 'Dominio público',
      sourceUrl: 'https://catalog.archives.gov/id/524381',
      origin: 'archive',
      historianVerified: true,
      historianNote: 'Campamento de refugiados en Golden Gate Park, 1906.',
      motion: 'pan_right',
    },
  ];
}

test('verticalArchive: accepts 2 distinct Historian-verified real archive images and rejects AI fakes, duplicates, or unverified licenses', () => {
  const ok = validateVerticalArchiveRequirement({
    archiveImages: validArchivePair(),
    enforce: true,
    kind: 'viral',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.verifiedCount, REQUIRED_VERTICAL_ARCHIVE_COUNT);
  assert.equal(ok.issues.length, 0);

  // Reject AI-generated image posing as archive
  const fakeAi = validateVerticalArchiveRequirement({
    archiveImages: [
      validArchivePair()[0],
      { ...validArchivePair()[1], origin: 'ai_generated' as any },
    ],
    enforce: true,
    kind: 'trailer',
  });
  assert.equal(fakeAi.ok, false);
  assert.ok(fakeAi.issues.some((i) => i.stops && i.must && /generada|archivo real/i.test(i.text)));

  // Reject duplicate sourceUrl
  const dup = validateVerticalArchiveRequirement({
    archiveImages: [validArchivePair()[0], { ...validArchivePair()[0], sceneNumber: 2 }],
    enforce: true,
    kind: 'dyk',
  });
  assert.equal(dup.ok, false);
  assert.ok(dup.issues.some((i) => i.stops && /repite la misma fuente/i.test(i.text)));

  // Reject copyrighted / unverified license & missing Historian confirmation
  const badLic = validateVerticalArchiveRequirement({
    archiveImages: [
      { ...validArchivePair()[0], license: 'Getty Images · All Rights Reserved', historianVerified: false },
      validArchivePair()[1],
    ],
    enforce: true,
    kind: 'format_explorer',
  });
  assert.equal(badLic.ok, false);
  assert.ok(badLic.issues.some((i) => i.stops && /licencia/i.test(i.text)));
  assert.ok(badLic.issues.some((i) => i.stops && /Historiador/i.test(i.text)));

  // < 2 without disclosure blocks when enforce: true
  const missing = validateVerticalArchiveRequirement({
    archiveImages: [validArchivePair()[0]],
    enforce: true,
    kind: 'viral',
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.issues.some((i) => i.stops && /2 imágenes de archivo reales/i.test(i.text)));

  // < 2 WITH Historian-confirmed disclosure passes with explicit non-blocking notice (no fake substitute)
  const disclosed = validateVerticalArchiveRequirement({
    archiveImages: [validArchivePair()[0]],
    archiveDisclosure: {
      unavailableReason: 'Solo existe 1 fotografía conservada de este episodio de 1854 en archivos públicos.',
      historianConfirmed: true,
    },
    enforce: true,
    kind: 'viral',
  });
  assert.equal(disclosed.ok, true);
  assert.equal(disclosed.issues.length, 1);
  assert.equal(disclosed.issues[0].stops, false);
  assert.match(disclosed.issues[0].text, /1\/2/);
});

test('shortOriginals: viralOriginalIssues & trailerIssues enforce 2 verified archive images (or Historian disclosure) and preserve fields in normalizeViralOriginal', () => {
  const rawViral = {
    title: 'La ciudad que ardió en 1906',
    hook: 'A las cinco de la mañana todo cambió.',
    lines: Array.from({ length: 12 }, (_, i) => ({
      text: `Frase narrativa original número ${i + 1} sobre el temblor de mil novecientos seis en la bahía.`,
      clips: [i + 1],
      en: { text: `Original narrative sentence number ${i + 1} about the nineteen oh six harbor quake.` },
    })),
    shots: Array.from({ length: 12 }, (_, i) => ({
      n: i + 1,
      image: `Historical street scene number ${i + 1} at dawn in 1906 San Francisco`,
      motion: 'Slow camera drift',
      hasPeople: false,
    })),
    musicPrompt: 'Tense period strings',
    socialCaption: 'Historia real de 1906',
    hashtags: '#historia #1906',
    pinnedComment: '¿Conocías esta historia?',
    archiveImages: validArchivePair(),
  };

  const norm = normalizeViralOriginal(rawViral);
  assert.equal(norm.archiveImages?.length, 2);

  const okIssues = viralOriginalIssues(norm, { narration: [], requireArchiveImages: true });
  assert.equal(okIssues.filter((i) => i.code === 'archivo' && i.stops).length, 0);

  const missingIssues = viralOriginalIssues(
    { ...norm, archiveImages: [] },
    { narration: [], requireArchiveImages: true }
  );
  assert.ok(missingIssues.some((i) => i.code === 'archivo' && i.stops && i.must));

  // Trailer recipe check
  const trailer: TrailerRecipe = {
    title: 'Terremoto 1906',
    lines: [
      { text: 'Una madrugada silenciosa en la costa del Pacífico.', clips: [1, 2] },
      { text: 'El suelo se abrió en segundos.', clips: [3, 4] },
      { text: '¿Cómo sobrevivió la ciudad?', clips: [5] },
      { text: 'Terremoto 1906.', clips: [6] },
    ],
    cards: [{ afterLine: 0, text: '1906' }, { afterLine: 1, text: '5:12 AM' }, { afterLine: 2, text: 'EL FUEGO' }],
    burst: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    hero: [6],
    shots: Array.from({ length: 12 }, (_, i) => ({
      n: i + 1,
      image: `Historical harbor scene ${i + 1} in 1906`,
      motion: 'Slow push',
      hasPeople: false,
    })),
    originalAt: Date.now(),
    archiveImages: [{ ...validArchivePair()[0], origin: 'gemini' as any }],
  };
  const trIssues = trailerIssues(trailer, { narration: [], minTotalSec: 20, requireArchiveImages: true });
  assert.ok(trIssues.some((i) => i.code === 'archivo' && i.stops && i.must));
});

test('viralTrailer: buildTrailerFfmpeg renders isArchiveImage unaltered (no crush/eq/vignette) with gentle motion + trailerArchiveCreditAss', () => {
  const timeline: TrailerTimeline = {
    totalSec: 7.0,
    look: 'cinema',
    segments: [
      { type: 'shot', role: 'body', startSec: 0, durSec: 3.5, clipNumber: 1, zoom: 1.05 },
      { type: 'shot', role: 'end', startSec: 3.5, durSec: 3.5, clipNumber: 2, zoom: 1.05 },
    ],
    cards: [],
    endCardAtSec: 3.5,
  } as unknown as TrailerTimeline;
  const sources: TrailerShotSource[] = timeline.segments
    .filter((s) => s.type !== 'black')
    .map((s, idx) => ({
      file: idx === 0 ? '/tmp/archive_1906.jpg' : '/tmp/clip_2.mp4',
      fromSec: 0,
      srcDurSec: s.durSec,
      hasAudio: false,
      natGain: 0,
      focusX: 0.5,
      focusY: 0.5,
      ...(idx === 0
        ? { isArchiveImage: true, archiveCredit: 'Library of Congress · 1906', archiveMotion: 'zoom_in' as const }
        : {}),
    }));

  const built = buildTrailerFfmpeg(
    {
      outW: 1080,
      outH: 1920,
      timeline,
      sources,
      assFile: '/tmp/sub.ass',
      fontsDir: '/tmp/fonts',
      endArt: [],
      voiceFile: '/tmp/voice.wav',
      sfxFile: '/tmp/sfx.wav',
      scoreFile: '/tmp/score.wav',
      scoreGain: 0.25,
      sfxGain: 0.5,
      mixGainDb: 0,
    },
    false
  );

  // First input must be looped still image and its filter segment [v0] must use zoompan WITHOUT TRAILER_CRUSH_BLACKS/eq/vignette
  assert.ok(built.args.includes('-loop'));
  const v0Chain = built.graph.split(';').find((p) => p.endsWith('[v0]')) || '';
  assert.match(v0Chain, /zoompan=/);
  assert.ok(!v0Chain.includes(TRAILER_CRUSH_BLACKS), 'archive photo must NEVER receive color/luma crush');
  assert.ok(!v0Chain.includes('eq='), 'archive photo must NEVER receive eq alteration');
  assert.ok(!v0Chain.includes('vignette'), 'archive photo must NEVER receive vignette alteration');

  const ass = trailerArchiveCreditAss(timeline, sources, 1080, 1920);
  assert.match(ass, /Archivo: Library of Congress · 1906/);
  assert.match(buildArchiveCreditAss([{ startSec: 1, endSec: 4, credit: 'Archivo: NARA · 1906' }]), /Archivo: NARA · 1906/);
});

test('formatSplitScreen + real FFmpeg E2E: enforces 2 verified archive images, emits credit textfile, and renders unaltered 9:16 gentle-motion MP4', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vert-arch2-e2e-'));
  try {
    const photo1 = path.join(tmp, 'arch_1906_a.png');
    const photo2 = path.join(tmp, 'arch_1906_b.png');
    const outMp4 = path.join(tmp, 'archive_motion_test.mp4');
    const ffBin = String(ffmpegStatic || 'ffmpeg');

    execFileSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1200x1600:d=1', '-frames:v', '1', photo1], { stdio: 'ignore' });
    execFileSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1200x1600:d=1', '-frames:v', '1', photo2], { stdio: 'ignore' });

    // Validate Format Explorer spec with 2 verified archive images + isArchivePhoto clips
    const badSpec = validateSplitScreenSpec(
      {
        totalDurationSec: 2,
        allowShortForTest: true,
        topClips: [{ path: photo1, durationSec: 2, isArchivePhoto: true }], // missing archiveCredit!
        bottomClips: [{ path: photo2, durationSec: 2, isImage: true }],
        dividerKeyframes: [{ atSec: 0, topRatio: 1 }],
        outputPath: outMp4,
      },
      { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] }
    );
    assert.equal(badSpec.ok, false);

    const goodSpec = {
      totalDurationSec: 2,
      allowShortForTest: true,
      topClips: [{ path: photo1, durationSec: 2, isArchivePhoto: true, archiveCredit: 'Library of Congress · 1906', archiveMotion: 'zoom_in' as const }],
      bottomClips: [{ path: photo2, durationSec: 2, isArchivePhoto: true, archiveCredit: 'NARA · 1906', archiveMotion: 'pan_left' as const }],
      dividerKeyframes: [{ atSec: 0, topRatio: 1 }],
      outputPath: outMp4,
      archiveImages: validArchivePair(),
      requireArchiveImages: true,
    };
    const planRes = buildSplitScreenPlan(goodSpec, { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] }, path.join(tmp, 'txt'));
    assert.equal(planRes.ok, true);
    const plan = (planRes as { ok: true; plan: ReturnType<typeof buildSplitScreenPlan> extends infer R ? R extends { ok: true; plan: infer P } ? P : never : never }).plan;
    assert.match(plan.filterComplex, /zoompan=/);
    assert.ok(plan.textFilesToWrite.some((f) => f.content === 'Archivo: Library of Congress · 1906'));
    assert.ok(plan.textFilesToWrite.some((f) => f.content === 'Archivo: NARA · 1906'));

    // Real FFmpeg E2E render using buildArchivePhotoMotionFilter -> 1080x1920 MP4
    const filter = buildArchivePhotoMotionFilter({
      inputIdx: 0,
      outW: 1080,
      outH: 1920,
      fps: 24,
      durSec: 1.0,
      motion: 'zoom_in',
      outLabel: 'vout',
    });
    execFileSync(
      ffBin,
      [
        '-y',
        '-protocol_whitelist',
        'file',
        '-loop',
        '1',
        '-framerate',
        '24',
        '-t',
        '1.0',
        '-i',
        photo1,
        '-filter_complex',
        filter,
        '-map',
        '[vout]',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'ultrafast',
        outMp4,
      ],
      { stdio: 'ignore' }
    );
    assert.ok(fs.existsSync(outMp4));
    assert.ok(fs.statSync(outMp4).size > 5000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
