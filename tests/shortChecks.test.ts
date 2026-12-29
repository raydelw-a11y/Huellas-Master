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

test('pieceConfirmationHash binds confirmedReasons to content SHA-256 (detects same-size/same-mtime swaps) and server + UI enforce it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-piece-hash-'));
  try {
    const s1 = path.join(dir, 'Escena_01.mp4');
    const s2 = path.join(dir, 'Escena_02.mp4');
    const song = path.join(dir, 'song.mp3');
    const fixedTime = new Date(1700000000000);
    fs.writeFileSync(s1, 'scene-one-AAA');
    fs.writeFileSync(s2, 'scene-two-AAA');
    fs.writeFileSync(song, 'song-bytes-AAA');
    fs.utimesSync(s1, fixedTime, fixedTime);
    fs.utimesSync(s2, fixedTime, fixedTime);
    fs.utimesSync(song, fixedTime, fixedTime);

    const baseInput = {
      at: 1798500000000,
      recipe: { title: 'T1', lines: [{ text: 'Hola' }] },
      scenes: new Map<number, string>([
        [2, s2],
        [1, s1],
      ]),
      song,
    };
    const h1 = pieceConfirmationHash(baseInput);
    assert.equal(h1.length, 24);
    // Map insertion order does not change hash
    const reordered = {
      ...baseInput,
      scenes: new Map<number, string>([
        [1, s1],
        [2, s2],
      ]),
    };
    assert.equal(pieceConfirmationHash(reordered), h1);
    // Recipe change changes hash
    assert.notEqual(pieceConfirmationHash({ ...baseInput, recipe: { title: 'T2', lines: [{ text: 'Hola' }] } }), h1);
    // Same-size, same-mtime scene content swap MUST change hash (Skeptic #4)
    fs.writeFileSync(s1, 'scene-one-BBB');
    fs.utimesSync(s1, fixedTime, fixedTime);
    const hAfterSceneSwap = pieceConfirmationHash(baseInput);
    assert.notEqual(hAfterSceneSwap, h1);
    // Same-size, same-mtime song content swap MUST change hash (Skeptic #4)
    fs.writeFileSync(song, 'song-bytes-BBB');
    fs.utimesSync(song, fixedTime, fixedTime);
    assert.notEqual(pieceConfirmationHash(baseInput), hAfterSceneSwap);
    assert.equal(pieceConfirmationHash(null), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const origSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralOriginalPanel.tsx'), 'utf8');
  const trailerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ViralTrailerPanel.tsx'), 'utf8');
  assert.equal((serverSrc.match(/const hashConfirmed = Boolean\(confirmedPieceHash && confirmedPieceHash === currentPieceHash\)/g) || []).length >= 2, true);
  assert.equal((serverSrc.match(/if \(afterHash !== pieceHash\)/g) || []).length >= 2, true);
  assert.match(serverSrc, /if \(!currentPieceHash \|\| currentPieceHash !== beforePieceHash\)/);
  assert.match(origSrc, /confirmedPieceHash/);
  assert.match(origSrc, /La pieza cambió mientras se creaba la canción/);
  assert.match(trailerSrc, /confirmedPieceHash/);
});
