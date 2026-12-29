// Gemini on a short's script before its voice, and on its finished video (12/28/2026).
// Run: npx tsx --test tests/shortChecks.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileContentSha256, parseScriptCheck, pieceConfirmationHash, reviewOfThisVideo, scriptCheckPrompt, scriptMark } from '../server/shortChecks';

const script = { title: 'La isla', titleEn: 'The island', lines: [{ text: 'Una isla  estalla en 1883.', en: { text: 'An island explodes in 1883.' } }, { text: 'Nadie lo creyó.' }] };

test('the verdict belongs to the words: spaces do not count, any word in either language does', () => {
  const m = scriptMark(script);
  assert.equal(scriptMark({ ...script, lines: [{ ...script.lines[0], text: 'Una isla estalla en 1883. ' }, script.lines[1]] }), m);
  assert.notEqual(scriptMark({ ...script, lines: [{ ...script.lines[0], text: 'Una isla estalla en 1884.' }, script.lines[1]] }), m);
  assert.notEqual(scriptMark({ ...script, lines: [{ ...script.lines[0], en: { text: 'An island explodes in 1884.' } }, script.lines[1]] }), m);
  assert.notEqual(scriptMark({ ...script, title: 'Otra' }), m);
});

test('the question carries every sentence and what the documentary says', () => {
  const q = scriptCheckPrompt(script, { docTitle: 'Krakatoa', narration: 'El 27 de agosto de 1883…' });
  assert.match(q, /Frase 1: Una isla estalla en 1883\. \/ EN: An island explodes/);
  assert.match(q, /Frase 2: Nadie lo creyó\.\n/);
  assert.match(q, /El 27 de agosto de 1883/);
  assert.doesNotMatch(scriptCheckPrompt({ lines: [{ text: 'Hola.' }] }, { docTitle: 'x', narration: '' }), /inglés/);
});

test('the answer: its last verdict line must be a single unambiguous symbol (echoed instructions rejected)', () => {
  const r = parseScriptCheck('Frase 1: fue en 1883, no en 1893.\n**RESUMEN:** Un año equivocado.\n**VEREDICTO:** ❌');
  assert.deepEqual(r, { verdict: 'bad', summary: 'Un año equivocado.', notes: ['Frase 1: fue en 1883, no en 1893.'] });
  assert.equal(parseScriptCheck('RESUMEN: bien\nVEREDICTO: ⚠️')?.verdict, 'warn');
  assert.equal(parseScriptCheck('RESUMEN: bien\nVEREDICTO: ⚠')?.verdict, 'warn');
  assert.equal(parseScriptCheck('RESUMEN: bien\nVEREDICTO: ✅')?.verdict, 'ok');
  assert.equal(parseScriptCheck('Todo correcto ✅'), null);
  // Skeptic D1: echoed instructions, trailing text, or multiple symbols must NEVER pass as a verdict
  assert.equal(parseScriptCheck('VEREDICTO: pendiente'), null);
  assert.equal(parseScriptCheck('VEREDICTO: ✅ si se puede grabar, ⚠️ si hay detalles menores, ❌ si hay un dato falso o una frase que no se entiende.'), null);
  assert.equal(parseScriptCheck('RESUMEN: ok\nVEREDICTO: ✅ se puede grabar'), null);
  assert.equal(parseScriptCheck('RESUMEN: ok\nVEREDICTO: ✅ ⚠️'), null);
  assert.equal(parseScriptCheck('VEREDICTO: ✅\nTexto extra después del veredicto'), null);
});

test('the review of the video matches content SHA-256 and fails closed without it (Skeptic C2)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-video-visto-'));
  const file = path.join(dir, 'a.mp4');
  fs.writeFileSync(file, 'video-bytes-A');
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(file, oldTime, oldTime);
  const shaA = fileContentSha256(file);
  const r: any = { file: 'a.mp4', fileSha256: shaA, at: Date.now(), tookMs: 30_000 };
  assert.equal(reviewOfThisVideo(r, file), r);
  assert.equal(reviewOfThisVideo({ ...r, file: 'b.mp4' }, file), null);
  // Missing hash fails closed
  assert.equal(reviewOfThisVideo({ file: 'a.mp4', at: Date.now(), tookMs: 30_000 } as any, file), null);
  // Same file name, same size, older preserved mtime, different bytes -> MUST NOT match
  fs.writeFileSync(file, 'video-bytes-B');
  fs.utimesSync(file, oldTime, oldTime);
  assert.equal(reviewOfThisVideo(r, file), null);
  assert.equal(reviewOfThisVideo(r, path.join(dir, 'no.mp4')), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('POST /api/viral-clips/checks/script requests strict Helium High review (never CARBON_LOW / Neon)', () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const m = serverSrc.match(/app\.post\('\/api\/viral-clips\/checks\/script',[\s\S]{0,1200}/);
  assert.ok(m, 'checks/script route must exist');
  const block = m[0];
  assert.doesNotMatch(block, /runInternalSilentGeminiCarbonLow|CARBON_LOW/);
  assert.match(block, /askGeminiInDocChat\(/);
  assert.match(block, /'HELIUM'/);
  assert.match(block, /thinkingLevel:\s*'HIGH'/);
  assert.match(block, /newChat:\s*true/);
  assert.match(block, /probe:\s*true/);
  assert.match(block, /taskType:\s*'SHORT_SCRIPT_REVIEW'/);
  // Matches ext 2.9.123 isStrictReviewOrderObj (/REVIEW/i.test(taskType))
  assert.match('SHORT_SCRIPT_REVIEW', /REVIEW/i);
});

test('pieceConfirmationHash binds confirmedReasons to exact snapshot (script, scenes, song) and server + UI enforce it', () => {
  const baseSnap = {
    at: 1798500000000,
    recipe: 'abc123',
    scenes: new Map<number, { size: number; sec: number } | null>([
      [2, { size: 500, sec: 100 }],
      [1, { size: 400, sec: 99 }],
    ]),
    song: { size: 900, sec: 105 },
  };
  const h1 = pieceConfirmationHash(baseSnap);
  assert.equal(h1.length, 24);
  // Order of map insertion does not change hash
  const reordered = {
    ...baseSnap,
    scenes: new Map<number, { size: number; sec: number } | null>([
      [1, { size: 400, sec: 99 }],
      [2, { size: 500, sec: 100 }],
    ]),
  };
  assert.equal(pieceConfirmationHash(reordered), h1);
  // Any change to script, scene file, or song changes the hash
  assert.notEqual(pieceConfirmationHash({ ...baseSnap, recipe: 'abc124' }), h1);
  assert.notEqual(
    pieceConfirmationHash({
      ...baseSnap,
      scenes: new Map<number, { size: number; sec: number } | null>([
        [1, { size: 401, sec: 99 }],
        [2, { size: 500, sec: 100 }],
      ]),
    }),
    h1
  );
  assert.notEqual(pieceConfirmationHash({ ...baseSnap, song: { size: 901, sec: 105 } }), h1);
  assert.equal(pieceConfirmationHash(null), '');

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const origSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralOriginalPanel.tsx'), 'utf8');
  const trailerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralTrailerPanel.tsx'), 'utf8');
  assert.equal((serverSrc.match(/const hashConfirmed = Boolean\(confirmedPieceHash && confirmedPieceHash === currentPieceHash\)/g) || []).length >= 2, true);
  assert.match(origSrc, /confirmedPieceHash/);
  assert.match(trailerSrc, /confirmedPieceHash/);
});
