import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGroupImagesReviewPrompt,
  mergePovGroupReviewBatches,
  parseGroupImagesReviewAnswer,
  planPovGroupReviewBatches,
  POV_GROUP_REVIEW_MAX_ATTACHMENTS,
  type PovContemplativeRecipe,
} from '../server/povContemplative';

test('planPovGroupReviewBatches covers 7, 10, 11, 14, and 16 scenes with <= 10 attachments and boundary continuity anchors', () => {
  for (const n of [7, 10]) {
    const b = planPovGroupReviewBatches(n);
    assert.equal(b.length, 1);
    assert.equal(b[0].attachScenes.length, n);
    assert.deepEqual(b[0].anchorScenes, []);
  }

  const b11 = planPovGroupReviewBatches(11);
  assert.equal(b11.length, 2);
  assert.deepEqual(b11[1].anchorScenes, [1, 7]);
  assert.deepEqual(b11[1].attachScenes, [1, 7, 8, 9, 10, 11]);

  const b14 = planPovGroupReviewBatches(14);
  assert.equal(b14.length, 2);
  assert.deepEqual(b14[0].attachScenes, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(b14[1].anchorScenes, [1, 7]);
  assert.deepEqual(b14[1].attachScenes, [1, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.equal(b14[1].attachScenes.length, 9);

  const b16 = planPovGroupReviewBatches(16);
  assert.equal(b16.length, 3);
  assert.deepEqual(b16[2].anchorScenes, [1, 14]);
  assert.deepEqual(b16[2].attachScenes, [1, 14, 15, 16]);

  for (const plan of [b11, b14, b16]) {
    for (const b of plan) {
      assert.ok(b.attachScenes.length <= POV_GROUP_REVIEW_MAX_ATTACHMENTS);
    }
  }
});

test('14-scene POV v2 group review enforces exact attached-scene match, rejects hallucinated/out-of-batch numbers, and merges verdicts', () => {
  const marks: Record<string, string> = {};
  for (let n = 1; n <= 14; n++) marks[String(n)] = `sha-${n}`;
  const recipe = {
    version: 1,
    place: 'Portobelo, 1637',
    dayArc: 'amanecer a noche',
    scenes: Array.from({ length: 14 }, (_, i) => ({
      n: i + 1,
      image: `Scene ${i + 1} historical view`,
      motion: 'Slow drift',
      hasPeople: false,
    })),
  } as unknown as PovContemplativeRecipe;

  const batches = planPovGroupReviewBatches(14);
  const p2 = buildGroupImagesReviewPrompt(recipe, batches[1]);
  assert.match(p2, /TANDA 2 de 2/);
  assert.match(p2, /IMAGENES_VISTAS \| 1, 7, 8, 9, 10, 11, 12, 13, 14/);
  assert.match(p2, /entre las escenas adjuntas/);

  // Skeptic #1: claiming to see all 14 images in batch 1 (when only 1..7 were attached) MUST fail closed!
  const hallucinated = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Todo bien.\nNOTAS | ninguna',
    marks,
    1,
    1000,
    14,
    batches[0].attachScenes
  );
  assert.equal(hallucinated.ok, false);
  assert.equal(hallucinated.verdict, 'bad');

  // Skeptic #1: flagging inconsistent scene 12 in batch 1 (not attached!) MUST fail closed!
  const outOfBatchInconsistent = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | AVISOS\nINCONSISTENTES | 12\nRESUMEN | Problema en 12.\nNOTAS | revisar',
    marks,
    1,
    1000,
    14,
    batches[0].attachScenes
  );
  assert.equal(outOfBatchInconsistent.ok, false);
  assert.equal(outOfBatchInconsistent.verdict, 'bad');

  // Clean 2-batch merge -> OK with all 14 scenes confirmed
  const r1 = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Primera mitad coherente.\nNOTAS | ninguna',
    marks,
    1,
    1000,
    14,
    batches[0].attachScenes
  );
  const r2 = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 7, 8, 9, 10, 11, 12, 13, 14\nVEREDICTO | OK\nINCONSISTENTES | ninguno\nRESUMEN | Segunda mitad coherente con 1 y 7.\nNOTAS | ninguna',
    marks,
    1,
    1001,
    14,
    batches[1].attachScenes
  );
  const mergedOk = mergePovGroupReviewBatches([r1, r2], marks, 1, 1002, 14);
  assert.equal(mergedOk.ok, true);
  assert.equal(mergedOk.verdict, 'ok');
  assert.deepEqual(mergedOk.imagesSeen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

  // Bad in batch 1 + OK in batch 2 -> merged verdict MUST stay bad!
  const r1Bad = parseGroupImagesReviewAnswer(
    'IMAGENES_VISTAS | 1, 2, 3, 4, 5, 6, 7\nVEREDICTO | MAL\nINCONSISTENTES | 4\nRESUMEN | Error grave en escena 4.\nNOTAS | rehacer 4',
    marks,
    1,
    1003,
    14,
    batches[0].attachScenes
  );
  const mergedBad = mergePovGroupReviewBatches([r1Bad, r2], marks, 1, 1004, 14);
  assert.equal(mergedBad.ok, false);
  assert.equal(mergedBad.verdict, 'bad');
  assert.deepEqual(mergedBad.inconsistentScenes, [4]);
});
