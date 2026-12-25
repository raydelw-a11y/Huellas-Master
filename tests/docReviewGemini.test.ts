import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planChunks,
  locateOnCopy,
  chunkPrompt,
  chunkContext,
  chunkFingerprint,
  parseChunkAnswer,
  isGeminiLimitText,
  isGeminiShortFailure,
  copyInfoFromExport,
  parseSrt,
  graphicScreenText,
  wholeTextPrompt,
  findingCopySec,
  pieceCopyArgs,
  pieceChipArgs,
  copiedPieceStart,
  KEY_FRAME_SLACK_SEC,
  CHUNK_MAX_SEC,
  type CopySegment,
} from '../server/docReviewGemini';
import { clipAsksOf, openGraveCount } from '../server/docReviewRoutes';

const seg = (n: number, a: number, b: number, docStart = a): CopySegment => ({ copyStart: a, copyEnd: b, docStart, clipNumber: n, kind: 'clip', sig: `f${n}` });

test('revisión Gemini: trozos de 5 minutos como mucho, cortados entre clips', () => {
  const segs: CopySegment[] = [];
  for (let i = 0; i < 70; i++) segs.push(seg(i + 1, i * 10, i * 10 + 10));
  const chunks = planChunks(segs);
  assert.equal(chunks.length, 3);
  for (const c of chunks) assert.ok(c.copyEnd - c.copyStart <= CHUNK_MAX_SEC);
  // cada corte cae donde acaba un clip, y no falta ninguno
  assert.deepEqual(chunks.flatMap((c) => c.segments.map((s) => s.clipNumber)), segs.map((s) => s.clipNumber));
  // parejos: 230, 240 y 230 s (antes 300, 300 y 100)
  assert.deepEqual(chunks.map((c) => c.copyEnd - c.copyStart), [230, 240, 230]);
});

test('revisión Gemini: nunca un último trozo de pocos segundos (primeros 10 min del Video 33)', () => {
  // gancho de 53,4 s y 68 clips de 8 s: llenando cada trozo hasta 5 min salían 293 s, 296 s y 8 s
  const segs: CopySegment[] = [{ copyStart: 0, copyEnd: 53.4, docStart: null, clipNumber: null, kind: 'gancho', sig: 'gancho' }];
  for (let i = 0; i < 68; i++) segs.push(seg(i + 2, 53.4 + i * 8, 53.4 + i * 8 + 8));
  const chunks = planChunks(segs);
  assert.equal(chunks.length, 3);
  const lens = chunks.map((c) => Math.round((c.copyEnd - c.copyStart) * 10) / 10);
  assert.deepEqual(lens, [197.4, 200, 200]);
  assert.deepEqual(chunks.flatMap((c) => c.segments), segs);
});

test('revisión Gemini: dos trozos parejos cuando no cabe en uno', () => {
  const segs = [seg(1, 0, 100), seg(2, 100, 200), seg(3, 200, 290), seg(4, 290, 310)];
  const chunks = planChunks(segs);
  // 310 s no caben en 5 min: 0–200 y 200–310 (antes 0–290 y un trozo de 20 s)
  assert.deepEqual(chunks.map((c) => [c.copyStart, c.copyEnd]), [[0, 200], [200, 310]]);
  const segs2 = [seg(1, 0, 200), seg(2, 200, 280), seg(3, 280, 320)];
  const c2 = planChunks(segs2, 300);
  assert.equal(c2.length, 2);
  // un clip de más de 5 min va solo
  assert.equal(planChunks([seg(1, 0, 400)]).length, 1);
});

test('revisión Gemini: el minuto de Gemini se pasa a clip y segundo del editor', () => {
  const segs: CopySegment[] = [
    { copyStart: 0, copyEnd: 60, docStart: null, clipNumber: null, kind: 'gancho' },
    { copyStart: 60, copyEnd: 70, docStart: 8, clipNumber: 2, kind: 'clip' },
    { copyStart: 70, copyEnd: 80, docStart: 18, clipNumber: 3, kind: 'clip' },
  ];
  assert.deepEqual(locateOnCopy(segs, 30), { clipNumber: null, docSec: null, gancho: true });
  assert.deepEqual(locateOnCopy(segs, 74.5), { clipNumber: 3, docSec: 22.5, gancho: false });
});

test('revisión Gemini: lee su informe (descripción, hallazgos, ninguno, final)', () => {
  const answer = [
    '**DESCRIPCIÓN**',
    '0:00 — Un galeón entra en el puerto; la voz habla de 1715.',
    '0:20 – Marineros cargan cofres.',
    '**HALLAZGOS**',
    '- HALLAZGO | 0:42 | personaje | grave | El capitán tiene barba y en el clip anterior no | La misma cara en los dos clips',
    'HALLAZGO | 1:05,5 | texto | aviso | El rótulo dice 1716 | 1715',
    'HALLAZGO | x:yy | otro | nota | sin tiempo |',
    'FIN DEL INFORME',
  ].join('\n');
  const p = parseChunkAnswer(answer);
  assert.equal(p.complete, true);
  assert.equal(p.description.length, 2);
  assert.equal(p.findings.length, 2);
  assert.deepEqual(p.findings[0], { t: 42, type: 'personaje', severity: 'grave', sees: 'El capitán tiene barba y en el clip anterior no', should: 'La misma cara en los dos clips' });
  assert.equal(p.findings[1].t, 65.5);
  assert.equal(p.findings[1].severity, 'aviso');
  const none = parseChunkAnswer('DESCRIPCIÓN\n0:00 — algo\nHALLAZGOS\nHALLAZGO | ninguno\nFIN DEL INFORME');
  assert.equal(none.none, true);
  assert.equal(none.findings.length, 0);
  assert.equal(parseChunkAnswer('DESCRIPCIÓN\n0:00 — a medias').complete, false);
  // negritas dentro de la línea y un tramo en vez de un segundo
  const bold = parseChunkAnswer('DESCRIPCIÓN\n**0:15** — un puerto\nHALLAZGOS\n**HALLAZGO** | 0:40–0:45 | corte | grave | negro | sin negro\nFIN DEL INFORME');
  assert.deepEqual(bold.description, [{ t: 15, text: 'un puerto' }]);
  assert.equal(bold.findings[0].t, 40);
});

test('revisión Gemini: límite de solicitudes y respuestas de fallo', () => {
  assert.equal(isGeminiLimitText('Has enviado demasiadas solicitudes. Inténtalo más tarde.'), true);
  assert.equal(isGeminiLimitText('Too many requests (1155)'), true);
  assert.equal(isGeminiLimitText('DESCRIPCIÓN\n0:00 — un barco con demasiadas solicitudes de carga'.padEnd(2000, ' x')), false);
  assert.equal(isGeminiShortFailure("I'm having a hard time fulfilling your request. Can I help you with something else instead?"), true);
  assert.equal(isGeminiShortFailure('DESCRIPCIÓN 0:00 — Un galeón'), false);
});

test('revisión Gemini: la pregunta lleva voz, clips y textos con tiempos del trozo', () => {
  const input = {
    docId: 'd',
    title: 'La Flota',
    copyFile: '/x.mp4',
    segments: [seg(5, 300, 310, 240), seg(6, 310, 330, 250)],
    voice: [{ t0: 298, t1: 305, text: 'En julio de 1715' }, { t0: 305, t1: 320, text: 'once barcos zarparon' }],
    clipAsks: { '5': 'A galleon at sea', '6': 'Sailors loading chests' },
    screenTexts: [{ t0: 312, t1: 318, text: '24 DE JULIO DE 1715 · LA HABANA' }],
  };
  const chunks = planChunks(input.segments);
  const ctx = chunkContext(input, chunks[0], 1);
  assert.deepEqual(ctx.voice.map((v) => [v.t0, v.t1]), [[0, 5], [5, 20]]);
  assert.deepEqual(ctx.clips.map((c) => [c.t0, c.t1, c.label]), [[0, 10, 'Clip 5'], [10, 30, 'Clip 6']]);
  const q = chunkPrompt(ctx);
  assert.match(q, /trozo 1 de 1/);
  assert.match(q, /0:10–0:30 Clip 6: Sailors loading chests/);
  assert.match(q, /«24 DE JULIO DE 1715 · LA HABANA»/);
  assert.match(q, /HALLAZGO \| m:ss \| tipo \| gravedad/);
  assert.match(q, /FIN DEL INFORME/);
  // la huella cambia si cambia el archivo de un clip, no si el trozo se mueve
  const moved = { ...input, segments: input.segments.map((s) => ({ ...s, copyStart: s.copyStart + 50, copyEnd: s.copyEnd + 50 })), voice: input.voice.map((v) => ({ ...v, t0: v.t0 + 50, t1: v.t1 + 50 })), screenTexts: input.screenTexts.map((v) => ({ ...v, t0: v.t0 + 50, t1: v.t1 + 50 })) };
  const cm = planChunks(moved.segments);
  assert.equal(chunkFingerprint(chunkContext(moved, cm[0], 1), cm[0].segments), chunkFingerprint(ctx, chunks[0].segments));
  const other = chunks[0].segments.map((s, i) => (i === 0 ? { ...s, sig: 'nuevo' } : s));
  assert.notEqual(chunkFingerprint(ctx, other), chunkFingerprint(ctx, chunks[0].segments));
});

test('revisión Gemini: el mapa de la copia salta la Intro apagada y pone el gancho delante', () => {
  const body = {
    clips: [
      { id: 'fixed-doc-intro', clipNumber: 0, start: 0, end: 8, durationSec: 8, fileName: 'intro_huellas.mp4' },
      { clipNumber: 1, start: 8, end: 18, durationSec: 10, fileName: '01_a.mp4' },
      { clipNumber: 2, start: 18, end: 30, durationSec: 12, fileName: '02_b.mp4', trimStart: 1, trimEnd: 13 },
    ],
    hiddenBrandRanges: [{ start: 0, end: 8 }],
    overlays: { docGraphics: [{ kind: 'date_card', startSec: 20, durationSec: 6, line1: '1715', line2: 'LA HABANA' }, { kind: 'name_tag', startSec: 2, durationSec: 4, name: 'Nadie' }] },
  };
  const srt = '1\n00:01:00,000 --> 00:01:03,500\nEn julio de 1715\n\n2\n00:01:04,000 --> 00:01:06,000\nonce barcos\n';
  const info = copyInfoFromExport({ docId: 'd', body, hookSec: 60, finalSrt: srt, copyFile: '/c.mp4', copySec: 82, at: 1 });
  assert.deepEqual(info.segments.map((s) => [s.kind, s.clipNumber, s.copyStart, s.copyEnd, s.docStart]), [
    ['gancho', null, 0, 60, null],
    ['clip', 1, 60, 70, 8],
    ['clip', 2, 70, 82, 18],
  ]);
  // el rótulo del segundo 20 del editor cae en el 72 de la copia; el de la Intro apagada no sale
  assert.deepEqual(info.screenTexts, [{ t0: 72, t1: 78, text: '1715 · LA HABANA' }]);
  assert.deepEqual(info.voice.map((v) => [v.t0, v.t1, v.text]), [[60, 63.5, 'En julio de 1715'], [64, 66, 'once barcos']]);
  assert.equal(parseSrt('').length, 0);
  assert.equal(graphicScreenText({ kind: 'route_map', label: 'Ruta', places: ['La Habana', 'Florida'] }), 'Ruta · La Habana · Florida');
});

test('revisión: lo que pedía cada escena y los graves sin «dejar así»', () => {
  assert.deepEqual(clipAsksOf({ clips: [{ clipNumber: 3, videoPrompt: ' A ship ' }, { clipNumber: 4, imagePrompt: 'A port' }, { clipNumber: 3, videoPrompt: 'otro' }] }), { '3': 'A ship', '4': 'A port' });
  const f = [
    { id: 'a', severity: 'grave' as const, kind: 'x', title: '', detail: '' },
    { id: 'b', severity: 'grave' as const, kind: 'x', title: '', detail: '' },
    { id: 'c', severity: 'aviso' as const, kind: 'x', title: '', detail: '' },
  ];
  assert.equal(openGraveCount(f, { a: { mark: 'dejar' } }), 1);
  assert.equal(openGraveCount(f, { a: { mark: 'arreglar' } }), 2);
});

test('revisión Gemini: la pasada por el documental entero lleva lo visto por trozos con tiempos del video', () => {
  const q = wholeTextPrompt({
    title: 'La Flota',
    pieces: [
      { copyStart: 0, description: [{ t: 0, text: 'Un galeón' }] },
      { copyStart: 300, description: [{ t: 20, text: 'El capitán sin barba' }] },
    ],
    voice: [{ t0: 301, t1: 305, text: 'En 1715' }],
  });
  assert.match(q, /Trozo 2:\n5:20 — El capitán sin barba/);
  assert.match(q, /5:01 En 1715/);
  assert.match(q, /HALLAZGO \| ninguno/);
});

test('revisión Gemini: un segundo entero justo antes de un corte es el clip que empieza ahí (Video 33, 12/24)', () => {
  // the Video 33 test: the gancho, then 8-second clips that start at x.4 s of the copy
  const segs: CopySegment[] = [{ copyStart: 0, copyEnd: 53.433, docStart: null, clipNumber: null, kind: 'gancho' }];
  for (let n = 2; n <= 31; n++) segs.push(seg(n, 53.433 + (n - 2) * 7.99, 53.433 + (n - 1) * 7.99, 8 + (n - 2) * 7.99));
  const at = (t: number) => locateOnCopy(segs, findingCopySec(segs, 0, t, 293.143)).clipNumber;
  // «4:05 maqueta (Clip 26)», «2:37 las manos (Clip 15)», «3:25 los mineros (Clip 21)»: Gemini names the clip after the cut
  assert.equal(at(245), 26);
  assert.equal(at(157), 15);
  assert.equal(at(205), 21);
  // a moment well inside a clip, or given with its tenths, stays where it is
  assert.equal(at(190), 19);
  assert.equal(at(244.6), 25);
  assert.equal(locateOnCopy(segs, findingCopySec(segs, 0, 52, 293.143)).gancho, true);
  // the picture is taken just after the cut, inside the piece, never past its end
  assert.ok(Math.abs(findingCopySec(segs, 0, 245, 293.143) - (53.433 + 24 * 7.99 + 0.3)) < 1e-6);
  assert.equal(findingCopySec(segs, 0, 293, 293.143), 293);
  assert.ok(findingCopySec(segs, 0, 400, 293.143) < 293.143);
  // in a later piece the time is the piece's own; a whole second that falls on the cut itself is the new clip too
  assert.equal(locateOnCopy(segs, findingCopySec(segs, 197.233, 48, 293.143)).clipNumber, 26);
  assert.equal(locateOnCopy(segs, findingCopySec(segs, 197.253, 8, 293.143)).clipNumber, 21);
  // the pass over the whole documentary has no piece end
  assert.equal(locateOnCopy(segs, findingCopySec(segs, 0, 277, Infinity)).clipNumber, 30);
});

test('revisión Gemini: la pregunta avisa de que los bordes del trozo son solo su corte', () => {
  const ctx = (index: number, count: number) => chunkPrompt({ index, count, title: 'La Flota', copyStart: 0, copyEnd: 200, voice: [], clips: [], screenTexts: [] });
  assert.doesNotMatch(ctx(0, 1), /solo el corte del trozo/);
  assert.match(ctx(0, 3), /sigue después de este trozo.*justo al final del trozo es solo el corte del trozo/);
  assert.match(ctx(1, 3), /empieza y termina a mitad del documental/);
  assert.match(ctx(2, 3), /llega hasta su final.*justo al principio del trozo es solo el corte del trozo/);
});

test('revisión Gemini: los trozos se cortan sin recodificar y se mide dónde empiezan de verdad', () => {
  const a = pieceCopyArgs('/copia.mp4', '/t.mp4', 197.253, 200);
  // a bit after the clip's start, so ffmpeg lands on that clip's own key frame and not the one before it
  assert.equal(a[a.indexOf('-ss') + 1], (197.253 + KEY_FRAME_SLACK_SEC).toFixed(3));
  assert.equal(a[a.indexOf('-t') + 1], '200.000');
  assert.equal(a[a.indexOf('-c') + 1], 'copy');
  assert.ok(!a.includes('libx264') && !a.includes('h264_videotoolbox'));
  // it starts at the key frame at or before the second asked and comes out longer by that much. Cuts of 2 s measured
  // on Video 33's Rumble export (12/24/2026; its key frames listed by ffmpeg): asked at the map's 53.433 it lasted
  // 2.35 s and its key frame is at 53.200; asked at 61.423, 2.42 s and 61.133 (each clip's own key frame was 0.10 s
  // after the map's second, past the slack, so the cut took the one before it)
  const near = (got: number | null, want: number) => assert.ok(got !== null && Math.abs(got - want) <= 0.035, `${got} ≈ ${want}`);
  near(copiedPieceStart(53.433, 2, 2.35), 53.2);
  near(copiedPieceStart(61.423, 2, 2.42), 61.133);
  // on the clip's own key frame (up to the slack late) it lasts what was asked, plus the last frame
  near(copiedPieceStart(77.403, 2, 2.02), 77.5);
  // never before the copy's start
  assert.equal(copiedPieceStart(0, 200, 200.1), 0);
  // the last piece ends with the copy, not where it was asked: the real light copy of the test of 12/24/2026 (3:20,
  // one piece) cut from 0 lasted 200.02 s, the whole copy, and starts at 0 (not 0.08)
  near(copiedPieceStart(0, 200, 200.02, 200.02), 0);
  // its clips started where the map says (no gancho, slots of whole frames): asked at 10 s, 3.11 s from 9.99
  near(copiedPieceStart(10, 3, 3.11, 200.02), 10);
  // a piece shorter than asked, empty, or starting farther back than any key frame of the exporter's video: re-encoded
  assert.equal(copiedPieceStart(197.253, 200, 199.5), null);
  assert.equal(copiedPieceStart(197.253, 200, 0), null);
  assert.equal(copiedPieceStart(197.253, 200, 200.8), null);
  const c = pieceChipArgs('/copia.mp4', '/t.mp4', 197.253, 200);
  assert.equal(c[c.indexOf('-c:v') + 1], 'h264_videotoolbox');
  assert.equal(c[c.indexOf('-ss') + 1], '197.253');
});
