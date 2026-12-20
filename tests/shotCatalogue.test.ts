// Shot catalogue rules, mandatory SCALE_MODEL for quota >= 2, continuation guidance, and audit checks (12/20/2026).
// Run: npx tsx --test tests/shotCatalogue.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  auditShotPlan,
  buildShotDirectionClause,
  buildShotDirectionContinuationClause,
  extractShotPlanTags,
  mergeShotPlanTags,
  type ShotPlanClipLike,
} from '../src/utils/shotCatalogue';

test('buildShotDirectionClause makes SCALE_MODEL mandatory for quota >= 2 and broadens its description', () => {
  const longDoc = buildShotDirectionClause({
    totalDocSec: 1380,
    expectedTotalClips: 139,
    brollSceneNumbers: [11, 24, 37],
  });
  assert.match(longDoc, /SCALE_MODEL \(a hand-built architectural, maritime or tactical scale model \(diorama\) of the building, ship, fleet, harbor, city or battlefield\)/);
  assert.match(longDoc, /MANDATORY SCALE MODEL: one of the support shots MUST be SCALE_MODEL/);

  const shortDoc = buildShotDirectionClause({
    totalDocSec: 210, // quota = 1
    expectedTotalClips: 21,
    brollSceneNumbers: [12],
  });
  assert.doesNotMatch(shortDoc, /MANDATORY SCALE MODEL/);
});

test('buildShotDirectionContinuationClause tracks used support shots and reminds mandatory SCALE_MODEL until delivered', () => {
  const pending = buildShotDirectionContinuationClause({
    totalDocSec: 1380,
    expectedTotalClips: 139,
    nextStartClip: 39,
    batchEndClip: 88,
    brollSceneNumbers: [11, 49, 61, 76],
    usedSupportTypes: ['ROUTE_MAP', 'DOCUMENT'],
    hasArchiveAlready: true,
    hasSelectiveColourAlready: false,
  });
  assert.match(pending, /KEEP THE FULL CINEMATOGRAPHY CATALOGUE & OPTICS IN THIS BATCH \(CLIPS 39\.\.88\)/);
  assert.match(pending, /HISTORICAL SUPPORT SHOTS STILL PENDING \(3 OF 5 LEFT\)/);
  assert.match(pending, /Already used before Clip 39: ROUTE_MAP, DOCUMENT/);
  assert.match(pending, /MANDATORY PENDING — SCALE_MODEL/);
  assert.doesNotMatch(pending, /ONE PERIOD ARCHIVAL IMAGE STILL PENDING/);
  assert.match(pending, /SELECTIVE COLOUR AT THE CLIMAX STILL PENDING/);
  assert.doesNotMatch(pending, /THIS IS THE LAST BATCH/);

  const lastBatchDone = buildShotDirectionContinuationClause({
    totalDocSec: 1380,
    expectedTotalClips: 139,
    nextStartClip: 89,
    batchEndClip: 139,
    brollSceneNumbers: [11, 49, 61, 76, 97, 124],
    usedSupportTypes: ['ROUTE_MAP', 'DOCUMENT', 'SCALE_MODEL', 'MUSEUM_OBJECT'],
    hasArchiveAlready: false,
    hasSelectiveColourAlready: true,
  });
  assert.match(lastBatchDone, /HISTORICAL SUPPORT SHOTS STILL PENDING \(1 OF 5 LEFT\)/);
  assert.doesNotMatch(lastBatchDone, /MANDATORY PENDING — SCALE_MODEL/);
  assert.match(lastBatchDone, /THIS IS THE LAST BATCH: you MUST place ALL 1 remaining support shot inside Clips 89\.\.138/);
  assert.match(lastBatchDone, /ONE PERIOD ARCHIVAL IMAGE STILL PENDING/);
  assert.doesNotMatch(lastBatchDone, /SELECTIVE COLOUR AT THE CLIMAX STILL PENDING/);
});

test('auditShotPlan flags missing SCALE_MODEL and Video-35-style optics catalogue drop-off', () => {
  const clips: ShotPlanClipLike[] = [];
  for (let n = 1; n <= 60; n++) {
    clips.push({
      clipNumber: n,
      isStaticBroll: n === 11 || n === 37,
      imagePrompt:
        n <= 30
          ? `Image ${n}: Create an image of a 1715 Spanish harbor, wide-angle lens, no text.`
          : `Image ${n}: Create a photorealistic image in 16-9 widescreen landscape format, deck scene, no text.`,
      videoPrompt:
        n === 11 || n === 37
          ? ''
          : `Clip ${n}: Create a cinematic 10-second video showing a wide shot with a slow pan. fix the name`,
    });
  }
  const rawBatch1 = [
    'Image 18: Antique map [Route: Veracruz > Havana] [Support: ROUTE_MAP] [Era: 1715] fix the name',
    'Clip 18 (02:48 - 02:58): Create a cinematic 10-second video showing a static locked-off tripod shot [Support: ROUTE_MAP] [Era: 1715] [Duration: 10s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name',
    'Image 32: Open cargo manifest [Support: DOCUMENT] [Era: 1715] fix the name',
    'Clip 32 (05:08 - 05:18): Create a cinematic 10-second video showing a slow dolly-in [Support: DOCUMENT] [Era: 1715] [Duration: 10s] [Model: Veo 3.1 - Lite [Lower Priority]] fix the name',
    'Image 37: 1715 copperplate engraving [Archive: COPPER_ENGRAVING] [Era: 1715] [Time: 05:58 - 06:08] fix the name',
  ].join('\n');

  const audit = auditShotPlan(clips, { totalDocSec: 600, rawText: rawBatch1 });
  assert.equal(audit.quota, 3);
  assert.equal(audit.hasScaleModel, false);
  assert.ok(audit.warnings.some((w) => w.includes('SCALE_MODEL')));
  assert.ok(audit.warnings.some((w) => w.includes('Catálogo de cinematografía')));
});

test('extractShotPlanTags + mergeShotPlanTags preserves batch 1 tags when batch 2 arrives', () => {
  const batch1Tags = extractShotPlanTags(
    [
      'Image 18: Map [Support: ROUTE_MAP] [Era: 1715] fix the name',
      'Image 37: Engraving [Archive: COPPER_ENGRAVING] [Era: 1715] fix the name',
    ].join('\n')
  );
  const batch2Tags = extractShotPlanTags(
    [
      'Image 65: Hand-built galleon diorama [Support: SCALE_MODEL] [Era: 1715] fix the name',
      'Image 90: Silver cob [Support: MUSEUM_OBJECT] [Era: 1715] fix the name',
    ].join('\n')
  );
  const merged = mergeShotPlanTags(batch1Tags, batch2Tags, new Set([39, 65, 90]));
  assert.deepEqual(
    merged.support.map((s) => `${s.num}:${s.type}`),
    ['18:ROUTE_MAP', '65:SCALE_MODEL', '90:MUSEUM_OBJECT']
  );
  assert.deepEqual(
    merged.archive.map((a) => `${a.num}:${a.key}`),
    ['37:COPPER_ENGRAVING']
  );

  const clips: ShotPlanClipLike[] = Array.from({ length: 95 }, (_, idx) => ({
    clipNumber: idx + 1,
    isStaticBroll: idx + 1 === 37,
    imagePrompt: `Image ${idx + 1}: 1715 historical scene, 35mm lens, no text.`,
    videoPrompt: idx + 1 === 37 ? '' : `Clip ${idx + 1}: Create a cinematic 10-second video showing slow pan. fix the name`,
  }));
  const audit = auditShotPlan(clips, {
    totalDocSec: 540, // quota = 3
    rawText: 'Image 65: Diorama [Support: SCALE_MODEL] [Era: 1715]\nImage 90: Artifact [Support: MUSEUM_OBJECT] [Era: 1715]',
    previousTags: merged,
  });
  assert.equal(audit.supportCount, 3);
  assert.equal(audit.archiveCount, 1);
  assert.equal(audit.hasScaleModel, true);
  assert.deepEqual(audit.warnings, []);
});
