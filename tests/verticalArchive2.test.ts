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
  computeArchiveFileSha256,
  createHistorianArchiveRegistry,
  REQUIRED_VERTICAL_ARCHIVE_COUNT,
  resolveSafeArchiveFilePath,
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

function makeVerifiedArchivePair(tmpDir?: string): VerticalArchiveItem[] {
  const ffBin = String(ffmpegStatic || 'ffmpeg');
  let file1: string | undefined;
  let sha1: string | undefined;
  let file2: string | undefined;
  let sha2: string | undefined;
  if (tmpDir) {
    file1 = path.join(tmpDir, 'arch_1906_a.png');
    file2 = path.join(tmpDir, 'arch_1906_b.png');
    execFileSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1200x1600:d=1', '-frames:v', '1', file1], { stdio: 'ignore' });
    execFileSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'color=c=0x553311:s=1200x1600:d=1', '-frames:v', '1', file2], { stdio: 'ignore' });
    sha1 = computeArchiveFileSha256(file1);
    sha2 = computeArchiveFileSha256(file2);
  }
  return [
    {
      sceneNumber: 1,
      ...(file1 ? { filePath: file1, sha256: sha1 } : {}),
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
      ...(file2 ? { filePath: file2, sha256: sha2 } : {}),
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

test('verticalArchive + Skeptic #2 & R2 #3: strict origin, full license allowlist, real URL, mandatory allowedFileRoots, and independent Historian registry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vert-arch2-sk2-'));
  try {
    const pair = makeVerifiedArchivePair(tmp);
    const ok = validateVerticalArchiveRequirement({
      archiveImages: pair,
      enforce: true,
      requireFileVerification: true,
      allowedFileRoots: [tmp],
      kind: 'viral',
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.verifiedCount, REQUIRED_VERTICAL_ARCHIVE_COUNT);
    assert.equal(ok.issues.length, 0);

    // Skeptic R2 #3: without allowedFileRoots, resolveSafeArchiveFilePath rejects immediately without touching disk
    const noRoots = resolveSafeArchiveFilePath(pair[0].filePath!, []);
    assert.equal(noRoots.ok, false);
    const noRootsAudit = validateVerticalArchiveRequirement({
      archiveImages: pair,
      enforce: true,
      kind: 'viral',
    });
    assert.equal(noRootsAudit.ok, false);
    assert.ok(noRootsAudit.issues.some((i) => i.stops && /allowedFileRoots/i.test(i.text)));

    // Skeptic #2a: omitted origin is NOT defaulted to 'archive'
    const omittedOrigin = validateVerticalArchiveRequirement({
      archiveImages: [{ ...pair[0], origin: undefined as any }, pair[1]],
      enforce: true,
      allowedFileRoots: [tmp],
      kind: 'viral',
    });
    assert.equal(omittedOrigin.ok, false);

    // Skeptic #2b: "Not public domain" MUST be rejected
    const notPd = validateVerticalArchiveRequirement({
      archiveImages: [{ ...pair[0], license: 'Not public domain' }, pair[1]],
      enforce: true,
      allowedFileRoots: [tmp],
      kind: 'trailer',
    });
    assert.equal(notPd.ok, false);

    // Skeptic #2c: non-URL source like "abcdef" MUST be rejected
    const badUrl = validateVerticalArchiveRequirement({
      archiveImages: [
        { ...pair[0], sourceUrl: 'abcdef' },
        { ...pair[1], sourceUrl: 'ghijkl' },
      ],
      enforce: true,
      allowedFileRoots: [tmp],
      kind: 'dyk',
    });
    assert.equal(badUrl.ok, false);

    // Duplicate photo bytes rejected by SHA-256
    const dupCopy = path.join(tmp, 'arch_1906_dup.png');
    fs.copyFileSync(pair[0].filePath!, dupCopy);
    const dupSha = validateVerticalArchiveRequirement({
      archiveImages: [pair[0], { ...pair[1], filePath: dupCopy, sha256: pair[0].sha256 }],
      enforce: true,
      requireFileVerification: true,
      allowedFileRoots: [tmp],
      kind: 'viral',
    });
    assert.equal(dupSha.ok, false);

    // Independent server-side Historian registry
    const reg = createHistorianArchiveRegistry(path.join(tmp, 'historian-reg'));
    const regRes = reg.registerApproval({
      storyKey: 'doc-1906',
      items: pair as Array<VerticalArchiveItem & { filePath: string }>,
      allowedRoots: [tmp],
    });
    assert.equal(regRes.ok, true);
    const loaded = reg.readApproval('doc-1906');
    assert.equal(loaded?.storyKey, 'doc-1906');
    assert.equal(loaded?.items.length, 2);
    assert.equal(reg.readApproval('other-story'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shortOriginals + Skeptic R2 #3: viralOriginalIssues & trailerIssues enforce 2 archive images and reject filePath when allowedFileRoots is omitted', () => {
  const pair = makeVerifiedArchivePair();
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
    archiveImages: pair,
  };

  const norm = normalizeViralOriginal(rawViral);
  assert.equal(norm.archiveImages?.length, 2);

  const okIssues = viralOriginalIssues(norm, { narration: [], requireArchiveImages: true });
  assert.equal(okIssues.filter((i) => i.code === 'archivo' && i.stops).length, 0);

  // R2 #3: filePath without allowedFileRoots is rejected without reading disk
  const privateReadAttempt = viralOriginalIssues(
    {
      ...norm,
      archiveImages: [{ ...pair[0], filePath: '/etc/passwd.jpg' }, pair[1]],
    },
    { narration: [], requireArchiveImages: true }
  );
  assert.ok(privateReadAttempt.some((i) => i.code === 'archivo' && i.stops && /allowedFileRoots/i.test(i.text)));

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
    archiveImages: [{ ...pair[0], origin: 'gemini' as any }],
  };
  const trIssues = trailerIssues(trailer, { narration: [], minTotalSec: 20, requireArchiveImages: true });
  assert.ok(trIssues.some((i) => i.code === 'archivo' && i.stops && i.must));
});

test('viralTrailer + Skeptic R2 #1 & #4: rejects missing/empty historianApproval, confines src.file, uses -protocol_whitelist file, and takes credit from Historian record', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vert-arch2-tr-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vert-arch2-out-'));
  try {
    const pair = makeVerifiedArchivePair(tmp);
    const reg = createHistorianArchiveRegistry(path.join(tmp, 'reg'));
    const regRes = reg.registerApproval({
      storyKey: 'doc-1906',
      items: pair as Array<VerticalArchiveItem & { filePath: string }>,
      allowedRoots: [tmp],
    });
    assert.equal(regRes.ok, true);
    const approval = reg.readApproval('doc-1906')!;

    const outsideFile = path.join(outsideDir, 'privada.png');
    fs.copyFileSync(pair[0].filePath!, outsideFile);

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

    const baseInput = {
      outW: 1080,
      outH: 1920,
      timeline,
      assFile: '/tmp/sub.ass',
      fontsDir: '/tmp/fonts',
      endArt: [],
      voiceFile: '/tmp/voice.wav',
      sfxFile: '/tmp/sfx.wav',
      scoreFile: '/tmp/score.wav',
      scoreGain: 0.25,
      sfxGain: 0.5,
      mixGainDb: 0,
    };

    const sourcesValid: TrailerShotSource[] = [
      { file: pair[0].filePath!, fromSec: 0, srcDurSec: 3.5, hasAudio: false, natGain: 0, focusX: 0.5, focusY: 0.5, isArchiveImage: true, archiveCredit: 'SPOOFED', archiveMotion: 'zoom_in' },
      { file: '/tmp/clip_2.mp4', fromSec: 0, srcDurSec: 3.5, hasAudio: false, natGain: 0, focusX: 0.5, focusY: 0.5 },
    ];

    // Skeptic R2 #1: missing or empty historianApproval MUST throw even when file is inside allowedArchiveRoots
    assert.throws(() => buildTrailerFfmpeg({ ...baseInput, sources: sourcesValid, allowedArchiveRoots: [tmp] }, false), /registro independiente/);
    assert.throws(
      () =>
        buildTrailerFfmpeg(
          { ...baseInput, sources: sourcesValid, allowedArchiveRoots: [tmp], historianApproval: { ...approval, items: [] } },
          false
        ),
      /registro independiente/
    );

    // Rejects wrong storyKey
    assert.throws(
      () =>
        buildTrailerFfmpeg(
          { ...baseInput, sources: sourcesValid, allowedArchiveRoots: [tmp], historianApproval: approval, storyKey: 'doc-other' },
          false
        ),
      /otra historia/
    );

    // Rejects path outside allowedArchiveRoots
    const sourcesOutside: TrailerShotSource[] = [
      { file: outsideFile, fromSec: 0, srcDurSec: 3.5, hasAudio: false, natGain: 0, focusX: 0.5, focusY: 0.5, isArchiveImage: true },
      { file: '/tmp/clip_2.mp4', fromSec: 0, srcDurSec: 3.5, hasAudio: false, natGain: 0, focusX: 0.5, focusY: 0.5 },
    ];
    assert.throws(
      () =>
        buildTrailerFfmpeg(
          { ...baseInput, sources: sourcesOutside, allowedArchiveRoots: [tmp], historianApproval: approval, storyKey: 'doc-1906' },
          false
        ),
      /fuera de las carpetas permitidas/
    );

    // Valid Historian approval succeeds, uses -protocol_whitelist file, and keeps photo unaltered
    const built = buildTrailerFfmpeg(
      { ...baseInput, sources: sourcesValid, allowedArchiveRoots: [tmp], historianApproval: approval, storyKey: 'doc-1906' },
      false
    );
    assert.ok(built.args.includes('-protocol_whitelist'));
    assert.ok(built.args.includes('file'));
    assert.ok(built.args.includes('-loop'));
    const v0Chain = built.graph.split(';').find((p) => p.endsWith('[v0]')) || '';
    assert.match(v0Chain, /zoompan=/);
    assert.ok(!v0Chain.includes(TRAILER_CRUSH_BLACKS));
    assert.ok(!v0Chain.includes('eq='));
    assert.ok(!v0Chain.includes('vignette'));

    // Credit comes strictly from Historian record, NOT spoofed src.archiveCredit
    const ass = trailerArchiveCreditAss(timeline, sourcesValid, 1080, 1920, {
      allowedArchiveRoots: [tmp],
      historianApproval: approval,
      storyKey: 'doc-1906',
    });
    assert.match(ass, /Archivo: Library of Congress · 1906/);
    assert.ok(!ass.includes('SPOOFED'));
    assert.match(buildArchiveCreditAss([{ startSec: 1, endSec: 4, credit: 'Archivo: NARA · 1906' }]), /Archivo: NARA · 1906/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('formatSplitScreen + Skeptic R2 #2 & #3 + real FFmpeg E2E: rejects self-approved recipe without server Historian registry, binds storyKey, separates top/bottom credit Y, and renders 9:16 MP4', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vert-arch2-e2e-'));
  try {
    const pair = makeVerifiedArchivePair(tmp);
    const reg = createHistorianArchiveRegistry(path.join(tmp, 'reg'));
    assert.equal(
      reg.registerApproval({
        storyKey: 'FE-001',
        items: pair as Array<VerticalArchiveItem & { filePath: string }>,
        allowedRoots: [tmp],
      }).ok,
      true
    );
    const approval = reg.readApproval('FE-001')!;

    const fakeAiPhoto = path.join(tmp, 'generada.png');
    const outMp4 = path.join(tmp, 'archive_motion_test.mp4');
    const ffBin = String(ffmpegStatic || 'ffmpeg');
    execFileSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'color=c=0x112233:s=1200x1600:d=1', '-frames:v', '1', fakeAiPhoto], { stdio: 'ignore' });

    const goodSpec = {
      totalDurationSec: 2,
      allowShortForTest: true,
      topClips: [{ path: pair[0].filePath!, durationSec: 2, isArchivePhoto: true, archiveCredit: 'SPOOFED CREDIT' }],
      bottomClips: [{ path: pair[1].filePath!, durationSec: 2, isArchivePhoto: true, archiveCredit: 'ANOTHER SPOOF' }],
      dividerKeyframes: [{ atSec: 0, topRatio: 0.5 }],
      outputPath: outMp4,
      archiveImages: pair,
      requireArchiveImages: true,
    };

    // Skeptic R2 #2: recipe CANNOT self-approve — missing opts.historianApproval MUST fail!
    const selfApproved = validateSplitScreenSpec(goodSpec, { allowedInputRoots: [tmp], allowedOutputRoots: [tmp] });
    assert.equal(selfApproved.ok, false);

    // Wrong storyKey MUST fail!
    const wrongStory = validateSplitScreenSpec(goodSpec, {
      allowedInputRoots: [tmp],
      allowedOutputRoots: [tmp],
      historianApproval: approval,
      storyKey: 'FE-999',
    });
    assert.equal(wrongStory.ok, false);

    // Mounting generada.png even WITH a valid Historian approval for FE-001 MUST fail!
    const fakeRes = validateSplitScreenSpec(
      {
        ...goodSpec,
        topClips: [{ path: fakeAiPhoto, durationSec: 2, isArchivePhoto: true, archiveCredit: 'Museo 1906' }],
      },
      { allowedInputRoots: [tmp], allowedOutputRoots: [tmp], historianApproval: approval, storyKey: 'FE-001' }
    );
    assert.equal(fakeRes.ok, false);

    // Valid independent Historian approval for FE-001 succeeds, ignores spoofed credit, and separates top/bottom Y!
    const planRes = buildSplitScreenPlan(
      goodSpec,
      { allowedInputRoots: [tmp], allowedOutputRoots: [tmp], historianApproval: approval, storyKey: 'FE-001' },
      path.join(tmp, 'txt')
    );
    assert.equal(planRes.ok, true);
    const plan = (planRes as { ok: true; plan: ReturnType<typeof buildSplitScreenPlan> extends infer R ? R extends { ok: true; plan: infer P } ? P : never : never }).plan;
    assert.match(plan.filterComplex, /zoompan=/);
    assert.ok(plan.textFilesToWrite.some((f) => f.content === 'Archivo: Library of Congress · 1906'));
    assert.ok(plan.textFilesToWrite.some((f) => f.content === 'Archivo: National Archives (NARA) · 1906'));
    assert.ok(!plan.textFilesToWrite.some((f) => f.content.includes('SPOOFED')));
    const yMatches = [...plan.filterComplex.matchAll(/arch_credit_(top|bottom)_\d+\.txt[^[]*:y=(\d+)/g)];
    assert.equal(yMatches.length, 2);
    assert.notEqual(yMatches[0][2], yMatches[1][2]);

    // Real FFmpeg E2E render -> 1080x1920 MP4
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
        pair[0].filePath!,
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
