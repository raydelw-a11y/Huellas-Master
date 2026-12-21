import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import type { DocumentaryProject } from '../src/types';

register('./sync/assetStubHooks.mjs', import.meta.url);
const { mergeDocumentariesLists } = await import('../src/utils/cloudSync');

function makeBaseDoc(clips: any[], updatedAt: string): DocumentaryProject {
  return {
    id: 'doc-test-tail',
    title: 'Video 36 Test',
    subtitle: '',
    productionType: 'DOCUMENTAL_16X9',
    status: 'planificacion',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt,
    topic: 'Test topic',
    historicalTime: '1720',
    historicalLocation: 'Jamaica',
    duration: '51 minutos',
    clip1DurationSeconds: 6,
    clipDurationMode: '8_SEGUNDOS',
    clip1SyncMode: 'VOZ_EN_CLIP_2',
    deepResearchPrompt: '',
    deepResearchResult: '',
    sectionsStructure: '',
    voiceoverScript: 'Test narration',
    timelineSentences: [],
    timelineFormattedText: '',
    correctedSrt: '',
    audioTracks: [],
    masterAudioUrl: '',
    thumbnailPrompt: '',
    thumbnailTextOverlay: '',
    thumbnailTextOptions: [],
    thumbnailImageUrl: '',
    thumbnailReady: false,
    references: [],
    rawReferencePrompts: '',
    clip1Line1LocationTime: '',
    clip1Line2Hook: '',
    clip1OptionsRaw: '',
    operationalHeader: '',
    rawClipsText: '',
    clips,
    sunoTracks: [],
    rawSunoText: '',
    publishTitle: '',
    publishDescription: '',
    publishChapters: '',
    publishHashtags: '',
    publishTags: '',
    rawMetadataText: '',
    commentReplies: [],
    promptConfig: {},
  } as unknown as DocumentaryProject;
}

test('cloudSync.ts and server.ts both guard tailFromOther with hasRealTailWork', () => {
  const root = path.resolve(process.cwd());
  const cloudSync = fs.readFileSync(path.join(root, 'src/utils/cloudSync.ts'), 'utf8');
  const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');

  const csMatch = cloudSync.match(/const tailFromOther = oClipsInit[\s\S]{0,1400}return hasRealTailWork;/);
  assert.ok(csMatch, 'cloudSync.ts tailFromOther must require hasRealTailWork');
  assert.match(csMatch[0], /isClipRealAuthored\(oc\)/);
  assert.match(csMatch[0], /videoSavedFileName/);
  assert.match(csMatch[0], /archiveStatus === 'found'/);

  const srvMatch = server.match(/const tailFromOther = oClips[\s\S]{0,1400}return hasRealTailWork;/);
  assert.ok(srvMatch, 'server.ts tailFromOther must require hasRealTailWork');
  assert.match(srvMatch[0], /isServerClipRealAuthored\(oc\)/);
  assert.match(srvMatch[0], /videoSavedFileName/);
  assert.match(srvMatch[0], /archiveStatus === 'found'/);
});

test('mergeDocumentariesLists does NOT resurrect empty trailing placeholder clips (Video 35 & 36 bug)', () => {
  const mkEmpty = (n: number) => ({
    id: `clip-${n}`,
    clipNumber: n,
    timeRange: `${n}:00 - ${n}:08`,
    imagePrompt: '',
    videoPrompt: '',
    narrationSegment: `Draft segment ${n}`,
    imageReady: false,
    videoReady: false,
    reviewedForEditor: false,
    auditStatus: 'warning',
    auditReason: 'Pendiente de generar prompts de Imagen Inicial y Video en Gemini.',
  });

  const newerShorter = makeBaseDoc([mkEmpty(1), mkEmpty(2), mkEmpty(3)], '2026-12-21T12:00:00.000Z');
  const olderLonger = makeBaseDoc([mkEmpty(1), mkEmpty(2), mkEmpty(3), mkEmpty(4), mkEmpty(5)], '2026-12-21T11:00:00.000Z');

  const [merged] = mergeDocumentariesLists([newerShorter], [olderLonger]);
  assert.equal(merged.clips.length, 3, 'Empty placeholder tail clips 4 and 5 must NOT be resurrected');
  assert.deepEqual(merged.clips.map((c) => c.clipNumber), [1, 2, 3]);
});

test('mergeDocumentariesLists DOES preserve real saved, authored, or archive trailing clips (e.g. Video 35 clip 139)', () => {
  const mkEmpty = (n: number) => ({
    id: `clip-${n}`,
    clipNumber: n,
    timeRange: `${n}:00 - ${n}:08`,
    imagePrompt: '',
    videoPrompt: '',
    narrationSegment: `Segment ${n}`,
    imageReady: false,
    videoReady: false,
    reviewedForEditor: false,
  });

  const newerShorter = makeBaseDoc([mkEmpty(1), mkEmpty(2)], '2026-12-21T12:00:00.000Z');
  const olderWithRealTail = makeBaseDoc(
    [
      mkEmpty(1),
      mkEmpty(2),
      // Clip 3: empty placeholder -> dropped
      mkEmpty(3),
      // Clip 4: real saved video file -> preserved
      {
        ...mkEmpty(4),
        videoReady: true,
        videoSavedFileName: '04_Clip_Flow_1080p_harbor.mp4',
      },
      // Clip 5: real archive image (like Video 35 clip 139) -> preserved
      {
        ...mkEmpty(5),
        brollOrigin: 'archive',
        archiveStatus: 'found',
      },
    ],
    '2026-12-21T11:00:00.000Z'
  );

  const [merged] = mergeDocumentariesLists([newerShorter], [olderWithRealTail]);
  assert.deepEqual(merged.clips.map((c) => c.clipNumber), [1, 2, 4, 5]);
});
