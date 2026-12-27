import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildPreAnimateImagePrompt,
  extractPrevClipLastFrame,
  parsePreAnimateImageReview,
} from '../server/clipReviewTools';
import { buildNonBlockingPreAnimateResult } from '../server/geminiProduction';

test('buildPreAnimateImagePrompt includes all 7 points, optional neighbor/narration, and strips @', () => {
  const full = buildPreAnimateImagePrompt({
    videoPrompt: 'Camera orbits @Mary_Read holding @Cutlass on a sloop deck.',
    imagePrompt: 'Fallback image prompt',
    narration: 'En 1720 la balandra se preparaba para el abordaje.',
    hasPrevFrame: true,
  });
  for (const n of ['1)', '2)', '3)', '4)', '5)', '6)', '7)']) {
    assert.ok(full.includes(n), `missing point ${n}`);
  }
  assert.ok(full.includes('2 = fotograma final del clip anterior'));
  assert.ok(full.includes('Voz del narrador: «En 1720 la balandra se preparaba para el abordaje.»'));
  assert.ok(!full.includes('@'));
  assert.ok(full.includes('RESUMEN:'));
  assert.ok(full.includes('VEREDICTO:'));

  const minimal = buildPreAnimateImagePrompt({
    imagePrompt: 'Fallback @Prop image',
    hasPrevFrame: false,
  });
  assert.ok(!minimal.includes('2 = fotograma final'));
  assert.ok(!minimal.includes('Voz del narrador:'));
  assert.ok(minimal.includes('Fallback Prop image'));
});

test('parsePreAnimateImageReview handles ✅, ⚠️, ⚠, ❌, markdown bold, and fallback to warn', () => {
  assert.deepEqual(
    parsePreAnimateImageReview('Análisis breve.\nRESUMEN: Escala y luz correctas.\nVEREDICTO: ✅'),
    { verdict: 'ok', summary: 'Escala y luz correctas.' }
  );
  assert.deepEqual(
    parsePreAnimateImageReview('**RESUMEN:** Duda menor en el borde.\n**VEREDICTO:** ⚠️'),
    { verdict: 'warn', summary: 'Duda menor en el borde.' }
  );
  assert.deepEqual(
    parsePreAnimateImageReview('RESUMEN: Leve desajuste.\nVEREDICTO: ⚠'),
    { verdict: 'warn', summary: 'Leve desajuste.' }
  );
  assert.deepEqual(
    parsePreAnimateImageReview('RESUMEN: La balandra es demasiado estrecha.\nVEREDICTO: ❌'),
    { verdict: 'bad', summary: 'La balandra es demasiado estrecha.' }
  );
  const fallback = parsePreAnimateImageReview('Respuesta libre sin veredicto explícito.');
  assert.equal(fallback.verdict, 'warn');
  assert.match(fallback.summary, /Respuesta libre/);
});

test('extractPrevClipLastFrame returns null safely when file is missing or unreadable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-frame-'));
  try {
    const out = path.join(dir, 'nb.jpg');
    assert.equal(await extractPrevClipLastFrame(path.join(dir, 'nope.mp4'), out), null);
    assert.equal(fs.existsSync(out), false);
    const badFile = path.join(dir, 'bad.mp4');
    fs.writeFileSync(badFile, 'not a real video');
    assert.equal(await extractPrevClipLastFrame(badFile, out), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildNonBlockingPreAnimateResult always keeps mode=warn-only and blocked=false even on bad verdict', () => {
  const res = buildNonBlockingPreAnimateResult(
    'RESUMEN: El barco parece un bote pequeño.\nVEREDICTO: ❌',
    { hasPrevFrame: true, file: 'Inicial_10.png', hash: 'abc123', at: 1700000000000, ms: 4200 }
  );
  assert.equal(res.verdict, 'bad');
  assert.equal(res.mode, 'warn-only');
  assert.equal(res.blocked, false);
  assert.equal(res.hasPrevFrame, true);
  assert.equal(res.summary, 'El barco parece un bote pequeño.');
});

test('pre-animate-check route enforces localhost/safe-path guards, HELIUM MEDIUM, and warning-only output', () => {
  const src = fs.readFileSync(path.resolve('server/geminiProduction.ts'), 'utf8');
  const start = src.indexOf("app.post('/api/gemini-prod/pre-animate-check'");
  assert.ok(start > 0, 'pre-animate-check route must exist');
  const end = src.indexOf('app.post(', start + 10);
  const block = src.slice(start, end > 0 ? end : start + 4500);
  assert.ok(block.includes('isDirectLocalRequest'));
  assert.ok(block.includes('validateAuditAttachPaths'));
  assert.ok(block.includes("preferredModel: 'HELIUM'"));
  assert.ok(block.includes("thinkingLevel: 'MEDIUM'"));
  assert.ok(block.includes('closeTabAfterAnswer: true'));
  assert.ok(block.includes('buildNonBlockingPreAnimateResult'));
  assert.ok(block.includes("mode: 'warn-only'"));
  assert.ok(block.includes('blocked: false'));
  assert.ok(!block.includes('unlinkSync(checkedImage'));
  assert.ok(!block.includes('keepCopyOut('));
});
