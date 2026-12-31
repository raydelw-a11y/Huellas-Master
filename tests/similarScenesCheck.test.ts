import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkSimilarNeighborScenes,
  compareGeneratedNeighborImages,
  compareScenePair,
} from '../server/similarScenesCheck';

test('compareScenePair: flags ±5 oak archive desk cluster (#287 <-> #292) and ignores distance > 5', () => {
  const clip287 = {
    clipNumber: 287,
    imagePrompt:
      'Image 287: Create an image in 16-9 horizontal aspect ratio on a sunlit university archive oak table showing 2 cream manuscript boxes, an open printed reference book with blurred illegible lines, and a tarnished brass desk lamp, deep focus, empty hall, with zero people present.',
  };
  const clip292 = {
    clipNumber: 292,
    imagePrompt:
      'Image 292: Create an image in 16-9 horizontal aspect ratio on a sunlit oak research table showing a slim 1721 cream rag-paper pamphlet open beside a thick 1724 brown leather volume with a brass loupe between them, macro lens, empty desk, with zero people present.',
  };
  const clip293Far = { ...clip292, clipNumber: 293 };

  const warn = compareScenePair(clip287, clip292, { maxDistance: 5 });
  assert.ok(warn, 'Distance 5 oak archive desk pair MUST trigger AVISO');
  assert.equal(warn.distance, 5);
  assert.ok(warn.axes.includes('sujeto'));
  assert.ok(warn.axes.includes('lugar'));

  const tooFar = compareScenePair(clip287, clip293Far, { maxDistance: 5 });
  assert.equal(tooFar, null, 'Distance 6 MUST NOT trigger when windowSize is 5');
});

test('checkSimilarNeighborScenes: respects kill-switch file aviso-escenas-parecidas-apagado', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-similar-ks-'));
  try {
    const ksPath = path.join(tmp, 'aviso-escenas-parecidas-apagado');
    const clips = [
      {
        clipNumber: 10,
        imagePrompt: 'Oak archive desk with leather volume and brass lamp, macro lens, empty desk, zero people present.',
      },
      {
        clipNumber: 11,
        imagePrompt: 'Oak research table with open reference book and brass loupe, macro lens, empty table, zero people present.',
      },
    ];
    const onRes = checkSimilarNeighborScenes(clips, { killSwitchPath: ksPath });
    assert.equal(onRes.enabled, true);
    assert.equal(onRes.warnings.length, 1);

    fs.writeFileSync(ksPath, 'off\n', 'utf8');
    const offRes = checkSimilarNeighborScenes(clips, { killSwitchPath: ksPath });
    assert.equal(offRes.enabled, false);
    assert.equal(offRes.warnings.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('compareGeneratedNeighborImages: flags visually identical neighbor images and passes distinct images (0 cr)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-similar-img-'));
  try {
    const img1 = path.join(tmp, 'Inicial_10_a.png');
    const img2 = path.join(tmp, 'Inicial_11_b.png');
    const img3 = path.join(tmp, 'Inicial_12_c.png');
    execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#8b5a2b:s=160x90:d=1', '-frames:v', '1', img1], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#8d5c2d:s=160x90:d=1', '-frames:v', '1', img2], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#1e6091:s=160x90:d=1', '-frames:v', '1', img3], { stdio: 'ignore' });

    const res = await compareGeneratedNeighborImages([
      { clipNumber: 10, filePath: img1 },
      { clipNumber: 11, filePath: img2 },
      { clipNumber: 12, filePath: img3 },
    ]);
    assert.equal(res.enabled, true);
    assert.equal(res.warnings.length, 1, `Expected only #10<->#11 warning, got: ${JSON.stringify(res.warnings)}`);
    assert.equal(res.warnings[0].clipNumber, 10);
    assert.equal(res.warnings[0].neighborClipNumber, 11);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Real 24-pair benchmark (examen-escenas-parecidas.json): meets acceptance bar (7/7 V36 ANTES, 0/6 V36 DESPUÉS, >=10/12 TP, <=1/12 FP)', () => {
  const benchPath = path.join(os.homedir(), 'claude', 'autonomia', 'examen-escenas-parecidas.json');
  if (!fs.existsSync(benchPath)) return;
  const bench = JSON.parse(fs.readFileSync(benchPath, 'utf8'));
  let tp = 0;
  let fp = 0;
  let v36BeforeTp = 0;
  let v36AfterFp = 0;
  for (const c of bench.cases) {
    const pred = Boolean(compareScenePair(c.clipA, c.clipB, { maxDistance: bench.recommendedWindow || 5 }));
    if (c.shouldWarn) {
      if (pred) {
        tp += 1;
        if (c.category === 'v36-before-desk-cluster') v36BeforeTp += 1;
      }
    } else if (pred) {
      fp += 1;
      if (c.category === 'v36-after-varied') v36AfterFp += 1;
    }
  }
  assert.equal(v36BeforeTp, 7, `Mandatory 7/7 on V36 ANTES failed: got ${v36BeforeTp}/7`);
  assert.equal(v36AfterFp, 0, `Mandatory 0/6 FP on V36 DESPUÉS failed: got ${v36AfterFp}/6`);
  assert.ok(tp >= 10, `Expected >=10/12 TP, got ${tp}/12`);
  assert.ok(fp <= 1, `Expected <=1/12 FP, got ${fp}/12`);
});
