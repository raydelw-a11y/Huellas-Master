import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  shortPrompt,
  parseShortAnswer,
  resolveViralPiece,
  resolveTrailerPiece,
  readShortResult,
  writeShortResult,
  createShortReview,
  nyDateText,
  isInside,
  SHORT_LIGHT_OVER_BYTES,
  SHORT_REVIEW_COMMAND_PREFIX,
  SHORT_REVIEW_MAX_PARALLEL,
  SHORT_RATE_LIMIT_RECOVERY_OKS,
  SHORT_DISPATCH_CAP_MS,
  readMacMemoryPressure,
  type ShortPiece,
} from '../server/shortReview';
import { DOC_REVIEW_GEMINI_STAGE } from '../server/docReviewGemini';
import {
  VIRAL_PROMPT,
  EPIC_TRAILER_PROMPT,
  POV_TRAILER_PROMPT,
  TIMELINE_TRAILER_PROMPT,
  OTHER_TRAILER_PROMPT,
  OTHER_TRAILER_CHANGES,
  FIELD_WORDS,
  fillQuestion,
  missingFields,
} from '../server/shortReviewPrompts';
import { viralQuestionFields, trailerQuestionFields, viralLangFromFile, guessLang, fileSlug } from '../server/shortReviewFields';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'revision-corta-'));

const REPORT = [
  '## Informe de auditoría',
  '1. **Gancho inicial (0:00–0:08)**: el galeón se parte a los 0:01; engancha.',
  '| Capa | Nota |',
  '|---|---|',
  '| Voz | 9/10 |',
  '| Música | 8/10 |',
  '7. **Veredicto final**: 7,5/10.',
  '',
].join('\n');
const LINES = [
  'NOTA | 7,5/10',
  'VEREDICTO | arreglar',
  'RESUMEN | Engancha bien, pero un texto sale en español.',
  'FALLO | 0:12 | idioma | grave | El rótulo dice «Tormenta» | «Hurricane», en inglés',
  'FALLO | 0:41.5 | corte | aviso | Salto brusco entre dos barcos | Un fundido corto',
  'FIN DEL INFORME',
].join('\n');
const GOOD = `${REPORT}\n${LINES}`;

const VIRAL_FIELDS = {
  DURATION_SEC: '82',
  CHANNEL_NAME: 'Huellas de la Humanidad',
  DOC_TITLE: 'Video 35',
  CLIP_NUMBER: '1',
  LANG_NAME: 'English',
  LANG_CODE: 'EN',
  HOOK_BANNER_TITLE: 'JULY 31, 1715',
  START_SEC: '719.3',
  END_SEC: '801.3',
  EXPECTED_TRANSCRIPT: 'By midday on July 30…',
  EXPECTED_GRAPHICS_LIST: '  - 0:12 date_card: «JULY 30, 1715»\n  - 0:40 stamp: «ELEVEN SHIPS»',
  MUSIC_TRACK_INFO: 'la música del documental',
  LAST_WORDS: 'before dawn.',
};

test('revisión corta: la pregunta es la de Antigravity con sus campos, la del fondo y las líneas del programa', () => {
  const p = shortPrompt('viral', VIRAL_FIELDS);
  assert.match(p, /^You are a senior broadcast QA director & viral short-form video editor auditing a finished 9:16 vertical Viral Clip \(`~82s`, 1440x2560, 30 fps\)/);
  assert.match(p, /\(Video 35 — Viral Clip #1 in English: "JULY 31, 1715"\)/);
  assert.match(p, /date_card: «JULY 30, 1715»\n {2}- 0:40 stamp/);
  assert.match(p, /limpieza del remate en \*"before dawn\."\*/);
  // ningún campo sin rellenar, y las reglas de diseño siguen ahí
  assert.doesNotMatch(p, /\{[A-Z_]+\}/);
  assert.match(p, /NO REPORTAR COMO ERRORES/);
  // lo añadido: el fondo y las líneas que lee el programa, al final
  assert.match(p, /PREGUNTA APARTE — EL FONDO/);
  assert.match(p, /aunque salga pequeño, lejano o desenfocado/);
  assert.match(p, /«FALLO \| m:ss \| tipo \| gravedad \| lo que se ve o se oye \| lo que debería ser»/);
  assert.match(p, /«FIN DEL INFORME»\.$/);
  // el aviso de la copia ligera, solo cuando va la copia
  assert.doesNotMatch(p, /copia ligera/);
  assert.match(shortPrompt('viral', VIRAL_FIELDS, true), /copia ligera de la pieza \(720x1280\)/);
  // cada pieza, su pregunta
  assert.match(shortPrompt('epic', {}), /Plantilla oficial «Épico»/);
  assert.match(shortPrompt('pov', {}), /cámara en primera persona/);
});

test('revisión corta: un campo que falta se lleva su línea, y nunca se inventa', () => {
  const { CLIP_NUMBER, EXPECTED_GRAPHICS_LIST, MUSIC_TRACK_INFO, ...rest } = VIRAL_FIELDS;
  const p = fillQuestion(VIRAL_PROMPT, rest);
  assert.match(p, /\(Video 35 — Viral Clip in English: "JULY 31, 1715"\)/);
  assert.doesNotMatch(p, /Gráficos editoriales esperados/);
  assert.match(p, /- \*\*Narración \(EN, `719\.3–801\.3 s` del documental\)/);
  // (la pregunta sobre la música sigue ahí, solo sin el nombre de la pista)
  assert.match(p, /Capa 2 — Música instrumental de fondo\*\*: confirma/);
  // sin guion ni gráficos, tampoco queda su encabezado suelto
  const { EXPECTED_TRANSCRIPT, ...noScript } = rest;
  assert.doesNotMatch(fillQuestion(VIRAL_PROMPT, noScript), /GUION Y GRÁFICOS ESPERADOS/);
  // las tres preguntas, sin ningún campo: nunca queda uno a medio rellenar ni una línea de encabezado vacía
  for (const q of [VIRAL_PROMPT, EPIC_TRAILER_PROMPT, POV_TRAILER_PROMPT]) {
    const bare = fillQuestion(q, {});
    assert.doesNotMatch(bare, /\{[A-Z_]+\}/);
    assert.match(bare, /^You are a senior broadcast QA director/);
    assert.match(bare, /puntuación real \(`\/10`\)/);
    assert.doesNotMatch(bare, /:[ \t]*\n(?:\s*\n|###)/);
    // las reglas de diseño y los 7 criterios (6 en el POV más el veredicto) no se pierden por un dato que falta
    assert.match(bare, /NO REPORTAR COMO ERRORES\):\n1\. \*\*/);
    assert.match(bare, /Evalúa honestamente los 7 criterios:\n1\. /);
    assert.deepEqual([...bare.split('los 7 criterios:')[1].matchAll(/^(\d)\. /gm)].map((m) => m[1]), ['1', '2', '3', '4', '5', '6', '7']);
    for (const capa of ['Capa 1', 'Capa 2', 'Capa 3']) assert.match(bare, new RegExp(`\\*\\*${capa} — `));
  }
  // cada trozo que se puede quitar existe tal cual en alguna de las tres preguntas
  for (const [f, words] of FIELD_WORDS) {
    assert.ok([VIRAL_PROMPT, EPIC_TRAILER_PROMPT, POV_TRAILER_PROMPT, TIMELINE_TRAILER_PROMPT].some((q) => q.includes(words)), `${f}: «${words}»`);
  }
  assert.deepEqual(missingFields(VIRAL_PROMPT, rest), ['CLIP_NUMBER', 'EXPECTED_GRAPHICS_LIST', 'MUSIC_TRACK_INFO']);
});

test('revisión corta: un tráiler de otra plantilla lleva la pregunta del épico sin lo que solo vale para el épico', () => {
  // cada cambio existe tal cual en el texto de Antigravity (si su texto cambia, esta prueba avisa)
  for (const [from] of OTHER_TRAILER_CHANGES) assert.equal(EPIC_TRAILER_PROMPT.split(from).length, 2, from);
  assert.doesNotMatch(OTHER_TRAILER_PROMPT, /Épico|\bEpic\b|burst|\b3 tarjetas/);
  assert.match(OTHER_TRAILER_PROMPT, /Plantilla oficial del tráiler/);
  assert.equal(OTHER_TRAILER_PROMPT.split('\n').length, EPIC_TRAILER_PROMPT.split('\n').length);
  const p = shortPrompt('trailer', { SLOT: '4', LANG_NAME: 'English', TRAILER_TITLE: '1715 FLEET', EXPECTED_CARDS_INLINE: '«96% SAFE», «SILENT ROT»' });
  assert.match(p, /9:16 vertical trailer \(1440x2560, 30 fps\) \(Tráiler Slot 4 in English: "1715 FLEET"\)/);
  assert.match(p, /tarjetas negras breves de impacto: «96% SAFE», «SILENT ROT»\)/);
});

test('revisión corta: la nota, el veredicto y los fallos salen de las líneas del final, no del informe', () => {
  const r = parseShortAnswer(GOOD);
  assert.equal(r.complete, true);
  assert.equal(r.score, 7.5);
  assert.equal(r.verdict, 'arreglar');
  assert.equal(r.summary, 'Engancha bien, pero un texto sale en español.');
  assert.deepEqual(
    r.failures.map((f) => [f.t, f.at, f.type, f.severity]),
    [
      [12, '0:12', 'idioma', 'grave'],
      [41.5, '0:42', 'corte', 'aviso'],
    ]
  );
  assert.equal(r.failures[0].sees, 'El rótulo dice «Tormenta»');
  assert.equal(r.failures[0].should, '«Hurricane», en inglés');
  // una línea NOTA dentro del informe no cuenta: vale la última
  assert.equal(parseShortAnswer(`NOTA | 3/10\n${GOOD}`).score, 7.5);
});

test('revisión corta: las líneas se leen también en negrita, entre comillas, en tabla o pegadas', () => {
  const variants = [
    LINES.replace(/^(NOTA|VEREDICTO|RESUMEN|FALLO)/gm, '**$1**'),
    LINES.split('\n').map((l) => `- «${l}»`).join('\n'),
    LINES.split('\n').map((l) => `| ${l} |`).join('\n'),
    LINES.replace(/\n/g, ' '),
  ];
  for (const v of variants) {
    const r = parseShortAnswer(`${REPORT}\n${v}`);
    assert.equal(r.complete, true, v);
    assert.equal(r.score, 7.5, v);
    assert.equal(r.verdict, 'arreglar', v);
    assert.equal(r.failures.length, 2, v);
    assert.equal(r.failures[1].should, 'Un fundido corto', v);
  }
});

test('revisión corta: sin fallos, sin veredicto, sin segundo o sin nota', () => {
  const none = parseShortAnswer('NOTA | 9/10\nVEREDICTO | publicar\nFALLO | ninguno\nFIN DEL INFORME');
  assert.equal(none.none, true);
  assert.equal(none.failures.length, 0);
  assert.equal(none.verdict, 'publicar');
  // un fallo de toda la pieza no tiene segundo, y no se pierde
  const whole = parseShortAnswer('NOTA | 6/10\nVEREDICTO | arreglar\nFALLO | todo el clip | logo | grave | Salen dos logos | Uno solo\nFALLO | 12.5 s | voz | nota | Un clic | Sin clic\nFIN DEL INFORME');
  assert.deepEqual(
    whole.failures.map((f) => [f.t, f.at, f.type, f.severity]),
    [
      [0, 'todo el clip', 'logo', 'grave'],
      [12.5, '0:13', 'voz', 'info'],
    ]
  );
  // la nota sin veredicto (o con uno que no es de los tres) da el de su franja; nunca se inventa una nota
  assert.equal(parseShortAnswer('NOTA | 6 de 10').verdict, 'arreglar');
  assert.equal(parseShortAnswer('NOTA | 3/10').verdict, 'rehacer');
  // «no publicar» nunca se lee como «publicar», lo escriba Gemini como lo escriba: mandan sus otras palabras o la franja de la nota
  for (const [score, said, verdict] of [
    ['8/10', 'no publicar', 'arreglar'],
    ['8/10', 'no publicar hasta arreglar el subtítulo', 'arreglar'],
    ['8/10', 'No publicar. Rehacer.', 'arreglar'],
    ['3/10', 'todavía no publicar', 'rehacer'],
    ['6/10', 'aún no se puede publicar', 'arreglar'],
    ['8/10', '¡No publicar!', 'arreglar'],
    ['8/10', '«no publicar»', 'arreglar'],
    ['7/10', 'arreglar; no publicar todavía', 'arreglar'],
    // … y lo que sí dice publicar se sigue leyendo igual
    ['8/10', 'publicar (no requiere arreglos)', 'publicar'],
    ['8/10', 'publicar: no hay fallos', 'publicar'],
    ['8/10', 'se puede publicar; no hace falta arreglar', 'publicar'],
    ['8/10', 'publicar; no rehacer', 'publicar'],
    ['6/10', 'arreglar antes de publicar', 'arreglar'],
  ] as const) assert.equal(parseShortAnswer(`NOTA | ${score}\nVEREDICTO | ${said}`).verdict, verdict, `${score} · ${said}`);
  assert.equal(parseShortAnswer('NOTA | 8/10\nVEREDICTO | publicar, sin arreglos').verdict, 'publicar');
  const bare = parseShortAnswer('Me parece un buen clip, un 8/10.');
  assert.equal(bare.score, null);
  assert.equal(bare.verdict, '');
  assert.equal(bare.complete, false);
  assert.equal(parseShortAnswer('NOTA | 75/100').score, null);
});

test('revisión corta: la fecha se escribe con la hora de Nueva York', () => {
  // 12/25/2026 15:05 UTC = 10:05 AM en Nueva York
  assert.equal(nyDateText(Date.UTC(2026, 11, 25, 15, 5)), '12/25/2026 10:05 AM');
  assert.equal(nyDateText(Date.UTC(2026, 11, 25, 5, 30)), '12/25/2026 12:30 AM');
});

function viralFixture() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'saved'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'exports'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'exports', 'Video_35_Viral_Clip_01_JULY.mp4'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(dir, 'exports', 'Video_35_Viral_Clip_02_1715_THE_ONE_CAPTAIN.mp4'), 'x'.repeat(1000));
  fs.writeFileSync(
    path.join(dir, 'saved', 'doc-1797317860301-2lxy.json'),
    JSON.stringify({
      docId: 'doc-1797317860301-2lxy',
      clips: [
        {
          id: 'vc-1797744365733-0',
          lang: 'en',
          title: 'July 31, 1715: The Night 11 Spanish Galleons Shattered on Reefs',
          textsByLang: { es: { title: '31 de julio de 1715: la noche en que 11 galeones se partieron' }, en: { title: 'July 31, 1715: The Night 11 Treasure Ships Shattered' } },
          renderedReelUrl: '/viral-clips-media/exports/Video_35_Viral_Clip_01_JULY.mp4',
        },
        { id: 'vc-1797744365734-2', lang: 'en', title: 'Sin montar' },
        {
          // montado en inglés (su archivo lleva el título inglés) y cambiado después a español
          id: 'vc-cambiado',
          title: 'El único capitán',
          textsByLang: { es: { title: 'El único capitán', hookBannerText: '1715: EL ÚNICO CAPITÁN' }, en: { title: 'The one captain', hookBannerText: '1715: THE ONE CAPTAIN' } },
          renderedReelUrl: '/viral-clips-media/exports/Video_35_Viral_Clip_02_1715_THE_ONE_CAPTAIN.mp4',
        },
        { id: 'vc-escapa', lang: 'en', title: 'Fuera', renderedReelUrl: '/viral-clips-media/exports/../../secreto.mp4' },
      ],
    })
  );
  fs.writeFileSync(path.join(dir, 'secreto.mp4'), 'x');
  return dir;
}

test('revisión corta: un viral se encuentra por su id y su video está en exports', () => {
  const dir = viralFixture();
  const r = resolveViralPiece({ viralDir: dir, id: 'vc-1797744365733-0' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.piece.kind, 'viral');
  assert.equal(r.piece.docId, 'doc-1797317860301-2lxy');
  assert.equal(r.piece.lang, 'en');
  // el título de su idioma, el que se publica
  assert.equal(r.piece.title, 'July 31, 1715: The Night 11 Treasure Ships Shattered');
  assert.equal(path.basename(r.piece.file), 'Video_35_Viral_Clip_01_JULY.mp4');
  assert.equal(r.piece.resultFile, path.join(dir, 'revisiones', 'viral-vc-1797744365733-0.json'));
  // idioma y título pedidos
  const es = resolveViralPiece({ viralDir: dir, id: 'vc-1797744365733-0', lang: 'es' });
  assert.equal(es.ok && es.piece.title, '31 de julio de 1715: la noche en que 11 galeones se partieron');
  const t = resolveViralPiece({ viralDir: dir, id: 'vc-1797744365733-0', title: 'Otro título' });
  assert.equal(t.ok && t.piece.title, 'Otro título');
});

test('revisión corta: un viral sin montar, desconocido o con un video fuera de su carpeta no se revisa', () => {
  const dir = viralFixture();
  const sin = resolveViralPiece({ viralDir: dir, id: 'vc-1797744365734-2' });
  assert.equal(sin.ok, false);
  assert.equal(sin.ok === false && sin.status, 409);
  const nada = resolveViralPiece({ viralDir: dir, id: 'vc-0000' });
  assert.equal(nada.ok === false && nada.status, 404);
  // (la ruta no deja salir de exports: «../../secreto.mp4» no casa con el nombre de un archivo)
  const fuera = resolveViralPiece({ viralDir: dir, id: 'vc-escapa' });
  assert.equal(fuera.ok, false);
  assert.equal(!resolveViralPiece({ viralDir: dir, id: '../saved' }).ok, true);
});

test('revisión corta: un viral guardado en la carpeta del documental se lee de ahí, y de ninguna otra', () => {
  const dir = viralFixture();
  const docFolder = tmp();
  fs.mkdirSync(path.join(docFolder, '07_Viral_Clips'));
  const inDoc = path.join(docFolder, '07_Viral_Clips', 'Video_35_Viral_Clip_02.mp4');
  fs.writeFileSync(inDoc, 'x'.repeat(500));
  const other = path.join(tmp(), 'otro.mp4');
  fs.writeFileSync(other, 'x');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'saved', 'doc-1797317860301-2lxy.json'), 'utf8'));
  saved.clips.push({ id: 'vc-doc', lang: 'es', title: 'En su carpeta', savedDocFolderPath: inDoc });
  saved.clips.push({ id: 'vc-otro', lang: 'es', title: 'Fuera de su carpeta', savedDocFolderPath: other });
  fs.writeFileSync(path.join(dir, 'saved', 'doc-1797317860301-2lxy.json'), JSON.stringify(saved));
  const ok = resolveViralPiece({ viralDir: dir, id: 'vc-doc', docFolderOf: () => docFolder });
  assert.equal(ok.ok && ok.piece.file, inDoc);
  assert.equal(resolveViralPiece({ viralDir: dir, id: 'vc-otro', docFolderOf: () => docFolder }).ok, false);
  assert.equal(resolveViralPiece({ viralDir: dir, id: 'vc-doc' }).ok, false);
});

function trailerFixture() {
  const dir = tmp();
  const t = path.join(dir, 'trailers', 'doc-1797317860301-2lxy_3');
  fs.mkdirSync(t, { recursive: true });
  fs.writeFileSync(path.join(t, 'trailer_1797715853975.mp4'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(t, 'trailer_1797715853975_ligero.mp4'), 'x'.repeat(300));
  fs.writeFileSync(
    path.join(t, 'trailer.json'),
    JSON.stringify({
      fileName: 'trailer_1797715853975.mp4',
      slot: 3,
      template: 'mystery',
      mountedTitle: 'FLOTA DE 1715: LA SEÑAL IGNORADA',
      music: 'Canción_Tráiler_4_Video_35.mp3',
      recipe: {
        template: 'mystery',
        title: 'FLOTA DE 1715: LA SEÑAL IGNORADA',
        titleEn: '1715 FLEET: THE IGNORED WARNING',
        lines: [
          { text: 'En julio de mil setecientos quince, doce barcos salieron de La Habana.', en: { text: 'In July seventeen fifteen, twelve ships sailed out of Havana.' } },
          { text: 'Durante más de un siglo, casi todos llegaron.', en: { text: 'For over a century, nearly all of them arrived.' } },
          { text: 'La respuesta, en el documental completo.', en: { text: 'The answer, in the full documentary.' } },
        ],
      },
      timeline: {
        segments: [
          { type: 'shot', clip: 36, startSec: 0, durSec: 4 },
          { type: 'black', startSec: 10.7, durSec: 2, text: '96% A SALVO' },
          { type: 'black', startSec: 15, durSec: 1, text: '' },
          { type: 'shot', clip: 9, startSec: 12.7, durSec: 4 },
        ],
        voice: [
          { line: 0, startSec: 0.7, durSec: 8.64 },
          { line: 1, startSec: 13.1, durSec: 5.92 },
          { line: 2, startSec: 68.7, durSec: 2.6 },
        ],
      },
    })
  );
  // (lo del próximo montaje no cuenta)
  fs.writeFileSync(path.join(t, 'receta.json'), JSON.stringify({ recipe: { title: 'OTRO TÍTULO' } }));
  fs.writeFileSync(path.join(t, 'ajustes.json'), JSON.stringify({ lang: 'en' }));
  return { dir, t };
}

test('revisión corta: un tráiler se encuentra por el nombre de su carpeta, con su copia ligera', () => {
  const { dir, t } = trailerFixture();
  const r = resolveTrailerPiece({ viralDir: dir, id: 'doc-1797317860301-2lxy_3' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.piece.kind, 'trailer');
  assert.equal(r.piece.docId, 'doc-1797317860301-2lxy');
  // el idioma y el título son los del montaje (trailer.json), no los del próximo (ajustes.json, receta.json)
  assert.equal(r.piece.lang, 'es');
  assert.equal(r.piece.title, 'FLOTA DE 1715: LA SEÑAL IGNORADA');
  const en = resolveTrailerPiece({ viralDir: dir, id: 'doc-1797317860301-2lxy_3', lang: 'en' });
  assert.equal(en.ok && en.piece.title, '1715 FLEET: THE IGNORED WARNING');
  assert.equal(en.ok && en.piece.langAsked, true);
  assert.equal(r.piece.file, path.join(t, 'trailer_1797715853975.mp4'));
  assert.equal(r.piece.lightFile, path.join(t, 'trailer_1797715853975_ligero.mp4'));
  assert.equal(r.piece.resultFile, path.join(t, 'revision_gemini.json'));
  assert.equal(resolveTrailerPiece({ viralDir: dir, id: '../saved' }).ok, false);
  assert.equal(resolveTrailerPiece({ viralDir: dir, id: 'doc-no-existe' }).ok, false);
  fs.writeFileSync(path.join(t, 'trailer.json'), JSON.stringify({ fileName: '../../fuera.mp4' }));
  assert.equal(resolveTrailerPiece({ viralDir: dir, id: 'doc-1797317860301-2lxy_3' }).ok, false);
});

test('revisión corta: isInside sigue los enlaces y no deja salir de la carpeta', () => {
  const root = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'a.mp4'), 'x');
  fs.symlinkSync(path.join(outside, 'a.mp4'), path.join(root, 'enlace.mp4'));
  fs.writeFileSync(path.join(root, 'b.mp4'), 'x');
  assert.equal(isInside(root, path.join(root, 'b.mp4')), true);
  assert.equal(isInside(root, path.join(root, 'enlace.mp4')), false);
  assert.equal(isInside(root, root), false);
});

test('revisión corta: el resultado se guarda junto a la pieza y guarda las revisiones anteriores', () => {
  const dir = tmp();
  const f = path.join(dir, 'sub', 'revision_gemini.json');
  const base = {
    kind: 'trailer' as const, id: 'doc-x', docId: 'doc-x', lang: 'en' as const, title: 'T', file: 'a.mp4', sent: 'original' as const,
    via: 'Gemini web' as const, model: 'Helium (High)', error: '', summary: '', failures: [], complete: true, answer: '', tookMs: 1,
  };
  writeShortResult(f, { ...base, at: 1, atText: 'uno', status: 'done', score: 5, verdict: 'arreglar' });
  writeShortResult(f, { ...base, at: 2, atText: 'dos', status: 'done', score: 8, verdict: 'publicar' });
  const r = readShortResult(f);
  assert.equal(r?.score, 8);
  assert.equal(r?.via, 'Gemini web');
  assert.deepEqual(r?.history?.map((h) => [h.at, h.score, h.verdict]), [[1, 5, 'arreglar']]);
  assert.equal(readShortResult(path.join(dir, 'no.json')), null);
});

/** A stand-in for ffmpeg: «-i file» alone prints a duration; with an output it writes a small file there. */
function fakeFfmpeg(dir: string, seconds = 70): string {
  const f = path.join(dir, 'ffmpeg-falso.sh');
  fs.writeFileSync(
    f,
    `#!/bin/bash\nlast="\${@: -1}"\nif [[ "$last" == *.mp4 && "$*" == *" -map "* ]]; then head -c 40000 /dev/zero > "$last"; exit 0; fi\necho "  Duration: 00:01:${String(seconds % 60).padStart(2, '0')}.00, start: 0.000000" >&2\nexit 1\n`
  );
  fs.chmodSync(f, 0o755);
  return f;
}

function harness(
  o: {
    busy?: () => string;
    ffmpegSeconds?: number;
    ffmpegPath?: string;
    maxParallel?: number;
    memoryPressure?: () => number;
    rateLimitCooldownMs?: number;
    dispatchCapMs?: number;
    pollMs?: number;
  } = {}
) {
  const dir = tmp();
  const orders: any[] = [];
  const dropped: string[] = [];
  const ff = o.ffmpegPath || fakeFfmpeg(dir, o.ffmpegSeconds);
  const review = createShortReview({
    workDir: path.join(dir, 'trabajo'),
    ffmpegPath: () => ff,
    enqueueOrder: (cmd) => orders.push(cmd),
    dropOrder: (id) => dropped.push(id),
    busyReason: o.busy || (() => ''),
    questionFor: (p) => ({
      question: p.kind === 'viral' ? 'viral' : 'pov',
      fields: { LANG_NAME: p.lang === 'en' ? 'English' : 'Spanish', HOOK_BANNER_TITLE: p.title, TRAILER_TITLE: p.title },
      title: p.lang === 'es' ? 'Título en español' : '',
    }),
    // (these cases are told with three at once; the page's own number is checked apart)
    maxParallel: o.maxParallel ?? 3,
    ...(o.memoryPressure ? { memoryPressure: o.memoryPressure } : {}),
    ...(o.rateLimitCooldownMs !== undefined ? { rateLimitCooldownMs: o.rateLimitCooldownMs } : {}),
    ...(o.dispatchCapMs !== undefined ? { dispatchCapMs: o.dispatchCapMs } : {}),
    pollMs: o.pollMs ?? 20,
    orderTimeoutMs: 5000,
    log: () => {},
  });
  return { dir, orders, dropped, review };
}

const waitFor = async (cond: () => boolean, ms = 8000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('tiempo agotado');
    await new Promise((r) => setTimeout(r, 20));
  }
};

function pieceIn(dir: string, size = 2000, extra: Partial<ShortPiece> = {}): ShortPiece {
  const file = path.join(dir, 'clip.mp4');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, size);
  return { kind: 'viral', id: 'vc-1', docId: 'doc-1', lang: 'en', title: 'Título', file, resultFile: path.join(dir, 'revisiones', 'viral-vc-1.json'), ...extra };
}

test('revisión corta: un pedido de Gemini web en pestaña limpia con Helium alto, y el resultado junto a la pieza', async () => {
  const h = harness();
  const piece = pieceIn(h.dir);
  const added = h.review.add(piece);
  assert.equal(added.ok, true);
  await waitFor(() => h.orders.length === 1);
  const o = h.orders[0];
  assert.ok(String(o.commandId).startsWith(SHORT_REVIEW_COMMAND_PREFIX));
  assert.equal(o.stageNumber, DOC_REVIEW_GEMINI_STAGE);
  assert.equal(o.preferredModel, 'HELIUM');
  assert.equal(o.thinkingLevel, 'HIGH');
  assert.equal(o.parallelNewTab, true);
  assert.equal(o.standaloneNewChat, true);
  assert.equal(o.noNotebook, true);
  assert.deepEqual(o.attachPaths, [piece.file]);
  // (la duración es la medida en el propio video)
  assert.match(o.prompt, /Viral Clip \(`~70s`, 1440x2560/);
  assert.match(o.prompt, /Viral Clip in English: "Título"/);
  // pedido dos veces, está una sola vez
  const again = h.review.add(piece);
  assert.equal(again.ok && again.already, true);
  assert.equal(h.review.where('viral', 'vc-1').step, 'preguntando');
  // una respuesta que no es suya no se toca
  assert.equal(h.review.handleRemoteResult({ remoteCommandId: 'docrev-1', text: GOOD }), false);
  assert.equal(h.review.handleRemoteResult({ remoteCommandId: o.commandId, text: GOOD }), true);
  await waitFor(() => fs.existsSync(piece.resultFile));
  const r = readShortResult(piece.resultFile)!;
  assert.equal(r.status, 'done');
  assert.equal(r.via, 'Gemini web');
  assert.equal(r.model, 'Helium (High)');
  assert.equal(r.sent, 'original');
  assert.equal(r.score, 7.5);
  assert.equal(r.verdict, 'arreglar');
  assert.equal(r.failures.length, 2);
  assert.match(r.atText, /^\d{2}\/\d{2}\/\d{4} \d{1,2}:\d{2} (AM|PM)$/);
  assert.equal(r.file, 'clip.mp4');
  assert.equal(r.question, 'viral');
  assert.ok(r.fieldsLeftOut?.includes('EXPECTED_TRANSCRIPT'));
  assert.ok(!r.fieldsLeftOut?.includes('DURATION_SEC'));
  assert.ok(h.dropped.includes(o.commandId));
  await waitFor(() => !h.review.list().current);
});

test('revisión corta: espera a que Gemini quede libre (producción o revisión de documental)', async () => {
  let busy = 10;
  const h = harness({ busy: () => (busy-- > 0 ? 'producción del Video 36' : '') });
  const piece = pieceIn(h.dir);
  h.review.add(piece);
  await waitFor(() => h.review.where('viral', 'vc-1').waitingFor === 'producción del Video 36');
  assert.equal(h.orders.length, 0);
  await waitFor(() => h.orders.length === 1);
  assert.ok(busy <= 0);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(piece.resultFile));
});

test('revisión corta: con maxParallel=1 van de una en una, y la segunda sale cuando acaba la primera', async () => {
  const h = harness({ maxParallel: 1 });
  const a = pieceIn(h.dir);
  const bDir = tmp();
  const b = pieceIn(bDir, 2000, { id: 'vc-2', resultFile: path.join(bDir, 'r.json') });
  h.review.add(a);
  const second = h.review.add(b);
  assert.equal(second.ok && second.position, 1);
  await waitFor(() => h.orders.length === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(h.orders.length, 1);
  assert.deepEqual(h.review.list().queued.map((p) => p.id), ['vc-2']);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD });
  await waitFor(() => h.orders.length === 2);
  assert.deepEqual(h.orders[1].attachPaths, [b.file]);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[1].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(b.resultFile));
});

test('revisión corta: en modo secuencial (1 a la vez), con el límite de Gemini se guarda «limit» y no se insiste', async () => {
  const h = harness({ maxParallel: 1 });
  const piece = pieceIn(h.dir);
  h.review.add(piece);
  await waitFor(() => h.orders.length === 1);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: 'Has alcanzado el límite. Demasiadas solicitudes (1155).' });
  await waitFor(() => fs.existsSync(piece.resultFile));
  const r = readShortResult(piece.resultFile)!;
  assert.equal(r.status, 'limit');
  assert.equal(h.orders.length, 1);
});

test('revisión corta: una respuesta sin cierre se pregunta otra vez una sola vez', async () => {
  const h = harness();
  const piece = pieceIn(h.dir);
  h.review.add(piece);
  await waitFor(() => h.orders.length === 1);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD.replace('FIN DEL INFORME', '') });
  await waitFor(() => h.orders.length === 2);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[1].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(piece.resultFile));
  assert.equal(readShortResult(piece.resultFile)!.complete, true);
});

test('revisión corta: más de ~70 MB va como copia ligera, que se borra al acabar', async () => {
  const h = harness();
  const piece = pieceIn(h.dir, SHORT_LIGHT_OVER_BYTES + 1);
  // (la copia que dejó a medias un servidor que se paró en mitad de una revisión se va al hacer la siguiente)
  const orphan = path.join(h.dir, 'trabajo', 'viral-vc-9-1.mp4');
  fs.mkdirSync(path.dirname(orphan), { recursive: true });
  fs.writeFileSync(orphan, 'x');
  h.review.add(piece);
  await waitFor(() => h.orders.length === 1);
  assert.equal(fs.existsSync(orphan), false);
  const sent = h.orders[0].attachPaths[0];
  assert.notEqual(sent, piece.file);
  assert.ok(sent.startsWith(path.join(h.dir, 'trabajo')));
  assert.ok(fs.existsSync(sent));
  assert.match(h.orders[0].prompt, /copia ligera de la pieza \(720x1280\)/);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(piece.resultFile));
  assert.equal(readShortResult(piece.resultFile)!.sent, 'copia ligera');
  await waitFor(() => !fs.existsSync(sent));
});

test('revisión corta: un tráiler grande usa su propia copia ligera si es más nueva que él', async () => {
  const h = harness();
  const piece = pieceIn(h.dir, SHORT_LIGHT_OVER_BYTES + 1, { kind: 'trailer', id: 'doc-1_3' });
  const light = path.join(h.dir, 'clip_ligero.mp4');
  fs.writeFileSync(light, 'x'.repeat(30_000));
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(light, later, later);
  h.review.add({ ...piece, lightFile: light });
  await waitFor(() => h.orders.length === 1);
  assert.deepEqual(h.orders[0].attachPaths, [light]);
  assert.match(h.orders[0].prompt, /vertical POV Trailer/);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(piece.resultFile));
  // (la copia del tráiler es de la app: no se borra)
  assert.ok(fs.existsSync(light));
});

test('revisión corta: una pieza de más de 5 minutos no se pide', async () => {
  const h = harness({ ffmpegSeconds: 0 });
  // el ffmpeg falso dice 1:00; uno que dice 6 minutos:
  const ff = path.join(h.dir, 'ffmpeg-largo.sh');
  fs.writeFileSync(ff, '#!/bin/bash\necho "  Duration: 00:06:10.00, start: 0.000000" >&2\nexit 1\n');
  fs.chmodSync(ff, 0o755);
  const orders: any[] = [];
  const review = createShortReview({ workDir: path.join(h.dir, 't'), ffmpegPath: () => ff, enqueueOrder: (c) => orders.push(c), dropOrder: () => {}, busyReason: () => '', questionFor: () => ({ question: 'viral', fields: {}, title: '' }), pollMs: 20, log: () => {} });
  const piece = pieceIn(h.dir);
  review.add(piece);
  await waitFor(() => fs.existsSync(piece.resultFile));
  assert.equal(orders.length, 0);
  const r = readShortResult(piece.resultFile)!;
  assert.equal(r.status, 'failed');
  assert.match(r.error, /5 minutos/);
});

test('revisión corta: cancelada mientras esperaba y pedida otra vez enseguida, no se pierde', async () => {
  let busy = true;
  const h = harness({ busy: () => (busy ? 'revisión de un documental' : '') });
  const piece = pieceIn(h.dir);
  h.review.add(piece);
  await waitFor(() => h.review.where('viral', 'vc-1').waitingFor === 'revisión de un documental');
  assert.equal(h.review.cancel('viral', 'vc-1'), true);
  // (la cancelada tarda hasta una espera en irse: la nueva no es «la que ya está», va a la cola)
  const again = h.review.add(piece);
  assert.deepEqual([again.ok, again.ok && again.already], [true, false]);
  busy = false;
  await waitFor(() => h.orders.length === 1);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(piece.resultFile));
  assert.equal(readShortResult(piece.resultFile)!.status, 'done');
});

test('revisión corta: cancelar quita de la cola o para la que se está preguntando', async () => {
  const h = harness({ maxParallel: 1 });
  const a = pieceIn(h.dir);
  const bDir = tmp();
  const b = pieceIn(bDir, 2000, { id: 'vc-2', resultFile: path.join(bDir, 'r.json') });
  h.review.add(a);
  h.review.add(b);
  await waitFor(() => h.orders.length === 1);
  assert.equal(h.review.cancel('viral', 'vc-2'), true);
  assert.equal(h.review.list().queued.length, 0);
  assert.equal(h.review.cancel('viral', 'vc-1'), true);
  assert.ok(h.dropped.includes(h.orders[0].commandId));
  await waitFor(() => !h.review.list().current);
  assert.equal(h.review.cancel('viral', 'vc-1'), false);
  // (cancelada, no deja resultado: la anterior, si había, sigue siendo la buena)
  assert.equal(fs.existsSync(a.resultFile), false);
});

// ---- paralelo de tres en tres (12/26/2026)

function makePieces(count: number, size = 2000): ShortPiece[] {
  return Array.from({ length: count }, (_, idx) => {
    const d = tmp();
    const n = idx + 1;
    return pieceIn(d, size, {
      id: `vc-p${n}`,
      title: `Pieza ${n}`,
      resultFile: path.join(d, `r-${n}.json`),
    });
  });
}

test('revisión corta paralelo: corren 3 a la vez, la cuarta espera y sale al acabar una; list() conserva current y expone active', async () => {
  assert.equal(SHORT_REVIEW_MAX_PARALLEL, 5);
  const h = harness();
  const [p1, p2, p3, p4] = makePieces(4);
  assert.equal(h.review.add(p1).ok, true);
  assert.equal(h.review.add(p2).ok, true);
  assert.equal(h.review.add(p3).ok, true);
  const fourth = h.review.add(p4);
  assert.deepEqual(fourth, { ok: true, position: 1, already: false });
  // La misma pieza pedida otra vez mientras está activa o en cola nunca se duplica
  assert.deepEqual(h.review.add(p2), { ok: true, position: 0, already: true });
  assert.deepEqual(h.review.add(p4), { ok: true, position: 1, already: true });

  await waitFor(() => h.orders.length === 3);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.orders.length, 3);
  const snap = h.review.list();
  assert.equal(snap.maxParallel, 3);
  assert.equal(snap.effectiveLimit, 3);
  assert.equal(snap.active.length, 3);
  assert.equal(snap.current?.id, snap.active[0].id);
  assert.deepEqual(
    snap.queued.map((x) => x.id),
    ['vc-p4']
  );
  assert.equal(h.review.busy(), true);

  // Acaba la segunda: sale la cuarta enseguida mientras las otras dos siguen activas
  const ord2 = h.orders.find((o) => o.attachPaths[0] === p2.file)!;
  h.review.handleRemoteResult({ remoteCommandId: ord2.commandId, text: GOOD });
  await waitFor(() => fs.existsSync(p2.resultFile) && h.orders.length === 4);
  assert.equal(h.orders[3].attachPaths[0], p4.file);

  // Acaban las tres restantes
  for (const o of h.orders.filter((x) => x.commandId !== ord2.commandId)) {
    h.review.handleRemoteResult({ remoteCommandId: o.commandId, text: GOOD });
  }
  await waitFor(() => [p1, p2, p3, p4].every((p) => fs.existsSync(p.resultFile)));
  await waitFor(() => h.review.list().active.length === 0 && h.review.list().current === null);
  assert.equal(h.review.busy(), false);
  for (const p of [p1, p2, p3, p4]) assert.equal(readShortResult(p.resultFile)?.status, 'done');
});

test('revisión corta paralelo: cancelar una pieza activa no toca las otras dos ni pierde la cuarta en cola', async () => {
  const h = harness();
  const [p1, p2, p3, p4] = makePieces(4);
  for (const p of [p1, p2, p3, p4]) h.review.add(p);
  await waitFor(() => h.orders.length === 3);

  const ord2 = h.orders.find((o) => o.attachPaths[0] === p2.file)!;
  assert.equal(h.review.cancel('viral', p2.id), true);
  assert.ok(h.dropped.includes(ord2.commandId));
  // Al liberarse ese hueco entra la cuarta
  await waitFor(() => h.orders.length === 4);
  assert.equal(h.orders[3].attachPaths[0], p4.file);

  // Las otras dos originales + la cuarta terminan limpiamente; p2 no escribe resultado
  for (const p of [p1, p3, p4]) {
    const ord = h.orders.find((o) => o.attachPaths[0] === p.file)!;
    h.review.handleRemoteResult({ remoteCommandId: ord.commandId, text: GOOD });
  }
  await waitFor(() => [p1, p3, p4].every((p) => fs.existsSync(p.resultFile)));
  await waitFor(() => h.review.list().active.length === 0);
  assert.equal(fs.existsSync(p2.resultFile), false);
  for (const p of [p1, p3, p4]) assert.equal(readShortResult(p.resultFile)?.status, 'done');
});

test('revisión corta paralelo: con límite de Gemini baja a 1 a la vez, espera enfriamiento y devuelve la pieza a la cola sin perderla', async () => {
  const cooldownMs = 220;
  const h = harness({ rateLimitCooldownMs: cooldownMs, pollMs: 20 });
  const [p1, p2, p3, p4] = makePieces(4);
  for (const p of [p1, p2, p3, p4]) h.review.add(p);
  await waitFor(() => h.orders.length === 3);

  const ord1 = h.orders.find((o) => o.attachPaths[0] === p1.file)!;
  const ord2 = h.orders.find((o) => o.attachPaths[0] === p2.file)!;
  const ord3 = h.orders.find((o) => o.attachPaths[0] === p3.file)!;

  const limitAt = Date.now();
  h.review.handleRemoteResult({
    remoteCommandId: ord1.commandId,
    text: 'Has alcanzado el límite. Demasiadas solicitudes (1155).',
  });
  await waitFor(() => h.review.list().effectiveLimit === 1);
  // No se escribe «limit» todavía ni se reintenta en ráfaga: p1 vuelve al frente de la cola
  assert.equal(fs.existsSync(p1.resultFile), false);
  assert.equal(h.orders.length, 3);
  assert.deepEqual(
    h.review.list().queued.map((x) => x.id),
    [p1.id, p4.id]
  );

  // Acaban p2 y p3 que ya estaban en marcha; durante el enfriamiento NO sale ninguna orden nueva
  h.review.handleRemoteResult({ remoteCommandId: ord2.commandId, text: GOOD });
  h.review.handleRemoteResult({ remoteCommandId: ord3.commandId, text: GOOD });
  await waitFor(() => fs.existsSync(p2.resultFile) && fs.existsSync(p3.resultFile));
  assert.equal(h.orders.length, 3);

  // Pasado el enfriamiento, p1 sale SOLA (de una en una) y nunca en paralelo con p4
  await waitFor(() => h.orders.length === 4);
  assert.ok(Date.now() - limitAt >= cooldownMs - 30, 'debe respetar el enfriamiento antes de reintentar');
  assert.equal(h.orders[3].attachPaths[0], p1.file);
  assert.equal(h.review.list().active.length, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.orders.length, 4, 'en modo 1 a la vez no debe abrir p4 mientras p1 corre');

  h.review.handleRemoteResult({ remoteCommandId: h.orders[3].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(p1.resultFile) && h.orders.length === 5);
  assert.equal(readShortResult(p1.resultFile)?.status, 'done');
  assert.equal(h.orders[4].attachPaths[0], p4.file);

  // Si en modo 1 a la vez vuelve a dar límite, ya guarda «limit» y no insiste más
  h.review.handleRemoteResult({
    remoteCommandId: h.orders[4].commandId,
    text: 'Demasiadas solicitudes',
  });
  await waitFor(() => fs.existsSync(p4.resultFile));
  assert.equal(readShortResult(p4.resultFile)?.status, 'limit');
  await new Promise((r) => setTimeout(r, cooldownMs + 60));
  assert.equal(h.orders.length, 5);
});

test('revisión corta paralelo: tras 3 respuestas limpias en secuencial vuelve a 3 a la vez', async () => {
  assert.equal(SHORT_RATE_LIMIT_RECOVERY_OKS, 3);
  const h = harness({ rateLimitCooldownMs: 60, pollMs: 15 });
  const pieces = makePieces(6);
  // Disparar límite en paralelo con p1 y p2
  h.review.add(pieces[0]);
  h.review.add(pieces[1]);
  await waitFor(() => h.orders.length === 2);
  const ord0 = h.orders.find((o) => o.attachPaths[0] === pieces[0].file)!;
  const ord1 = h.orders.find((o) => o.attachPaths[0] === pieces[1].file)!;
  h.review.handleRemoteResult({ remoteCommandId: ord0.commandId, rateLimited: true, text: '' });
  h.review.handleRemoteResult({ remoteCommandId: ord1.commandId, text: GOOD });
  await waitFor(() => fs.existsSync(pieces[1].resultFile));
  assert.equal(h.review.list().effectiveLimit, 1);

  // 3 respuestas limpias secuenciales (pieces[0] reencolada + pieces[2] + pieces[3])
  await waitFor(() => h.orders.length === 3);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[2].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(pieces[0].resultFile));
  assert.equal(h.review.list().effectiveLimit, 1);

  h.review.add(pieces[2]);
  await waitFor(() => h.orders.length === 4);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[3].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(pieces[2].resultFile));
  assert.equal(h.review.list().effectiveLimit, 1);

  h.review.add(pieces[3]);
  await waitFor(() => h.orders.length === 5);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[4].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(pieces[3].resultFile));
  assert.equal(h.review.list().effectiveLimit, 3);
});

test('revisión corta paralelo: documental o producción esperando — busy() sigue true hasta que acaben las 3 y no se cuela la cuarta', async () => {
  let busyText = '';
  const h = harness({ busy: () => busyText, pollMs: 20 });
  const [p1, p2, p3, p4] = makePieces(4);
  for (const p of [p1, p2, p3, p4]) h.review.add(p);
  await waitFor(() => h.orders.length === 3);
  assert.equal(h.review.busy(), true);

  // Entra una revisión de documental (o producción) a esperar: busyReason() ya devuelve motivo
  busyText = 'revisión de un documental';

  // Acaba p1 y luego p2: busy() sigue true porque aún quedan activas preguntando, y p4 NO se cuela
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD });
  await waitFor(() => h.review.list().active.length === 2);
  assert.equal(h.review.busy(), true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.orders.length, 3, 'p4 no puede colarse delante del documental');

  h.review.handleRemoteResult({ remoteCommandId: h.orders[1].commandId, text: GOOD });
  await waitFor(() => h.review.list().active.length === 1);
  assert.equal(h.review.busy(), true);
  assert.equal(h.orders.length, 3);

  // Acaba p3: ahora busy() pasa a false para que corra el documental; p4 espera sin abrir orden
  h.review.handleRemoteResult({ remoteCommandId: h.orders[2].commandId, text: GOOD });
  await waitFor(() => !h.review.busy());
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.orders.length, 3, 'p4 debe esperar hasta que acabe el documental');
  assert.equal(h.review.busy(), false);

  // Termina el documental → p4 ya corre
  busyText = '';
  await waitFor(() => h.orders.length === 4);
  assert.equal(h.orders[3].attachPaths[0], p4.file);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[3].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(p4.resultFile));
  assert.equal(readShortResult(p4.resultFile)?.status, 'done');
});

test('revisión corta paralelo: copias ligeras (>70 MB) corren 1 ffmpeg a la vez y nunca borran la copia de otra pieza en marcha', async () => {
  const dir = tmp();
  const lockFile = path.join(dir, 'ffmpeg-active.lock');
  const overlapFile = path.join(dir, 'ffmpeg-overlap.flag');
  const ff = path.join(dir, 'ffmpeg-serial-check.sh');
  fs.writeFileSync(
    ff,
    [
      '#!/bin/bash',
      'last="${@: -1}"',
      'if [[ "$last" == *.mp4 && "$*" == *" -map "* ]]; then',
      `  if ! mkdir "${lockFile}" 2>/dev/null; then echo overlap >> "${overlapFile}"; fi`,
      '  sleep 0.12',
      '  head -c 40000 /dev/zero > "$last"',
      `  rmdir "${lockFile}" 2>/dev/null || true`,
      '  exit 0',
      'fi',
      'echo "  Duration: 00:01:10.00, start: 0.000000" >&2',
      'exit 1',
    ].join('\n')
  );
  fs.chmodSync(ff, 0o755);

  const h = harness({ ffmpegPath: ff, pollMs: 20 });
  const workDir = path.join(h.dir, 'trabajo');
  fs.mkdirSync(workDir, { recursive: true });
  const orphan = path.join(workDir, 'viral-old-crash-1.mp4');
  fs.writeFileSync(orphan, 'x');

  const [p1, p2, p3] = makePieces(3, SHORT_LIGHT_OVER_BYTES + 10);
  for (const p of [p1, p2, p3]) h.review.add(p);

  await waitFor(() => h.orders.length === 3, 12_000);
  // 1) Nunca corrieron dos ffmpeg de copia ligera a la vez
  assert.equal(fs.existsSync(overlapFile), false, 'solo debe correr un ffmpeg de copia ligera a la vez');
  // 2) La copia huérfana de un servidor caído sí se limpió
  assert.equal(fs.existsSync(orphan), false);
  // 3) Las 3 copias ligeras activas siguen TODAS en disco a la vez (ninguna borró la de otra)
  const lightPaths = h.orders.map((o) => o.attachPaths[0]);
  assert.equal(new Set(lightPaths).size, 3);
  for (const lp of lightPaths) assert.equal(fs.existsSync(lp), true, `falta copia ligera activa: ${lp}`);

  // Responder a las 3 y verificar limpieza al acabar
  for (const o of h.orders) h.review.handleRemoteResult({ remoteCommandId: o.commandId, text: GOOD });
  await waitFor(() => [p1, p2, p3].every((p) => fs.existsSync(p.resultFile)));
  await waitFor(() => lightPaths.every((lp) => !fs.existsSync(lp)));
});

test('revisión corta paralelo: con pressure >= 2 no se abre otra pieza, siguen las activas y al volver a 1 sale la cola', async () => {
  assert.equal(readMacMemoryPressure({ platform: 'darwin', readSysctl: () => '1\n' }), 1);
  assert.equal(readMacMemoryPressure({ platform: 'darwin', readSysctl: () => '2\n' }), 2);
  assert.equal(readMacMemoryPressure({ platform: 'darwin', readSysctl: () => '4\n' }), 4);
  assert.equal(
    readMacMemoryPressure({
      platform: 'darwin',
      readSysctl: () => {
        throw new Error('fail');
      },
    }),
    1
  );
  assert.equal(readMacMemoryPressure({ platform: 'linux', readSysctl: () => '4\n' }), 1);

  let pressure = 1;
  const h = harness({ memoryPressure: () => pressure, pollMs: 20 });
  const [p1, p2, p3] = makePieces(3);
  h.review.add(p1);
  h.review.add(p2);
  await waitFor(() => h.orders.length === 2);

  // Sube pressure a 2: p3 no se abre mientras tanto, p1 y p2 siguen normales
  pressure = 2;
  const third = h.review.add(p3);
  assert.deepEqual(third, { ok: true, position: 1, already: false });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(h.orders.length, 2);
  assert.deepEqual(
    h.review.list().queued.map((x) => x.id),
    [p3.id]
  );

  // p1 y p2 terminan sin problema bajo pressure 2; p3 sigue sin abrirse
  h.review.handleRemoteResult({ remoteCommandId: h.orders[0].commandId, text: GOOD });
  h.review.handleRemoteResult({ remoteCommandId: h.orders[1].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(p1.resultFile) && fs.existsSync(p2.resultFile));
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(h.orders.length, 2);

  // Baja pressure a 1: p3 se abre enseguida y termina
  pressure = 1;
  await waitFor(() => h.orders.length === 3);
  assert.equal(h.orders[2].attachPaths[0], p3.file);
  h.review.handleRemoteResult({ remoteCommandId: h.orders[2].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(p3.resultFile));
  assert.equal(readShortResult(p3.resultFile)?.status, 'done');
});

test('revisión corta paralelo: la segunda pestaña espera a que la primera adjunte y envíe (con tope de 40 s por si falta señal)', async () => {
  assert.equal(SHORT_DISPATCH_CAP_MS, 40_000);
  const h = harness({ dispatchCapMs: 5000, pollMs: 20 });
  const [p1, p2, p3] = makePieces(3).map((p, idx) => {
    const renamed = path.join(path.dirname(p.file), `pieza_${idx + 1}.mp4`);
    fs.renameSync(p.file, renamed);
    return { ...p, file: renamed };
  });
  for (const p of [p1, p2, p3]) h.review.add(p);

  // Solo sale la primera mientras adjunta y envía su video
  await waitFor(() => h.orders.length === 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.orders.length, 1);
  const firstFile = path.basename(h.orders[0].attachPaths[0]);

  // Un send-check ajeno sin haber visto attach de esta pieza NO suelta la compuerta
  assert.equal(h.review.noteExtensionEvent({ event: 'gemini:send-check', data: { stage: DOC_REVIEW_GEMINI_STAGE, confirmed: true } }), false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.orders.length, 1);

  // Llega la secuencia real de la extensión: bg:attach-paths → gemini:attach-paths (done: true) → gemini:send-check
  h.review.noteExtensionEvent({ event: 'bg:attach-paths', data: { names: [firstFile] } });
  h.review.noteExtensionEvent({ event: 'gemini:attach-paths', data: { stage: DOC_REVIEW_GEMINI_STAGE, ok: true, uploaded: { done: true } } });
  assert.equal(h.review.noteExtensionEvent({ event: 'gemini:send-check', data: { stage: DOC_REVIEW_GEMINI_STAGE, confirmed: true } }), true);

  // La segunda orden sale enseguida (sin esperar los 5 s del tope)
  await waitFor(() => h.orders.length === 2);
  // El evento gemini:after-submit-loop que llega milisegundos después de la primera NO debe soltar a la tercera antes de tiempo
  assert.equal(h.review.noteExtensionEvent({ event: 'gemini:after-submit-loop', data: { stage: DOC_REVIEW_GEMINI_STAGE } }), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.orders.length, 2);

  // Al subir y enviar la segunda, sale la tercera
  const secondFile = path.basename(h.orders[1].attachPaths[0]);
  h.review.noteExtensionEvent({ event: 'bg:attach-paths', data: { names: [secondFile] } });
  h.review.noteExtensionEvent({ event: 'gemini:attach-paths', data: { stage: DOC_REVIEW_GEMINI_STAGE, ok: true, uploaded: { done: true } } });
  assert.equal(h.review.noteExtensionEvent({ event: 'gemini:send-check', data: { stage: DOC_REVIEW_GEMINI_STAGE, confirmed: true } }), true);
  await waitFor(() => h.orders.length === 3);

  for (const o of h.orders) h.review.handleRemoteResult({ remoteCommandId: o.commandId, text: GOOD });
  await waitFor(() => [p1, p2, p3].every((p) => fs.existsSync(p.resultFile)));
});

test('revisión corta paralelo: si no llega señal de la extensión, la compuerta se abre al tope (dispatchCapMs) y al cancelar libera al instante', async () => {
  const h = harness({ dispatchCapMs: 550, pollMs: 20 });
  const [p1, p2, p3] = makePieces(3);
  h.review.add(p1);
  h.review.add(p2);
  await waitFor(() => h.orders.length === 1);
  const t0 = Date.now();
  await waitFor(() => h.orders.length === 2);
  assert.ok(Date.now() - t0 >= 450, 'debe esperar el tope si no llega señal');

  // Cancelar p2 mientras retiene la compuerta suelta a p3 antes del tope de 550 ms
  const id2 = [p1, p2].find((p) => p.file === h.orders[1].attachPaths[0])!.id;
  h.review.add(p3);
  await new Promise((r) => setTimeout(r, 120));
  const tCancel = Date.now();
  assert.equal(h.review.cancel('viral', id2), true);
  await waitFor(() => h.orders.length === 3);
  assert.ok(Date.now() - tCancel < 300, 'cancelar debe liberar la compuerta antes del tope');

  for (const o of h.orders) h.review.handleRemoteResult({ remoteCommandId: o.commandId, text: GOOD });
  await waitFor(() => fs.existsSync(p3.resultFile));
});

// ---- los campos de la pregunta, con lo que se guarda de la pieza

test('revisión corta: el idioma de un viral es el del título con que se llama su archivo', () => {
  const dir = viralFixture();
  const r = resolveViralPiece({ viralDir: dir, id: 'vc-cambiado' });
  assert.equal(r.ok && r.piece.lang, 'en');
  assert.equal(r.ok && r.piece.title, 'The one captain');
  assert.equal(r.ok && r.piece.langAsked, false);
  assert.equal(fileSlug('31 DE JULIO: LA NOCHE QUE DESTRUYÓ 11 BARCOS'), '31_DE_JULIO_LA_NOCHE_QUE_DESTRUYO_11_BARCOS');
  const clip = { textsByLang: { es: { hookBannerText: 'LA NOCHE QUE DESTRUYÓ 11 BARCOS' }, en: { hookBannerText: 'THE NIGHT 11 SHIPS SHATTERED' } } };
  assert.equal(viralLangFromFile(clip, 'Video_35_Viral_Clip_01_LA_NOCHE_QUE_DESTRUYO_11_BARCOS.mp4'), 'es');
  assert.equal(viralLangFromFile(clip, 'THE_NIGHT_11_SHIPS_SHATTERED_Reel_9x16_1797.mp4'), 'en');
  assert.equal(viralLangFromFile(clip, 'Otro_nombre.mp4'), '');
  assert.equal(viralLangFromFile({}, 'Video_35_Viral_Clip_01_X.mp4'), '');
  // sin idioma guardado ni pista en el nombre: español, como en todo Viral Clips
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'saved', 'doc-1797317860301-2lxy.json'), 'utf8'));
  saved.clips.push({ id: 'vc-viejo', title: 'Viejo', renderedReelUrl: '/viral-clips-media/exports/Video_35_Viral_Clip_01_JULY.mp4' });
  fs.writeFileSync(path.join(dir, 'saved', 'doc-1797317860301-2lxy.json'), JSON.stringify(saved));
  const old = resolveViralPiece({ viralDir: dir, id: 'vc-viejo' });
  assert.equal(old.ok && old.piece.lang, 'es');
  assert.equal(guessLang('the ship was lost and the crew of it were in the sea'.split(' ')), 'en');
  assert.equal(guessLang('el barco se perdió y la tripulación de la nave en el mar'.split(' ')), 'es');
  assert.equal(guessLang(['Havana', 'Florida']), '');
});

function viralFieldsFixture(clip: Record<string, any>) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'saved'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'masters'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'saved', 'doc-1.json'), JSON.stringify({ docId: 'doc-1', clips: [{ id: 'vc-1', ...clip }] }));
  fs.writeFileSync(
    path.join(dir, 'masters', 'doc-1_9x16_receta.json'),
    JSON.stringify({
      body: {
        docTitle: 'Video 35 1715 Treasure Fleet',
        musicTracks: [
          { trackNumber: 3, title: 'Three Worlds Below Deck', startSec: 438, durationSec: 180 },
          { trackNumber: 4, title: 'The Night of the Florida Reefs', startSec: 658, durationSec: 180 },
        ],
      },
    })
  );
  return dir;
}
const wordsOf = (text: string, from: number, step = 0.4) => text.split(' ').map((word, i) => ({ word, start: from + i * step, end: from + i * step + 0.3 }));
const EN_TEXT = 'By midday on July 30 the storm clouds turned noon into night and the officers lit the stern lanterns as the wind drove rain across the decks of the fleet';

test('revisión corta: los campos de un viral salen de lo guardado, comprobados contra su video', () => {
  const words = wordsOf(EN_TEXT, 720);
  const dir = viralFieldsFixture({
    lang: 'en',
    startSec: 719.5,
    endSec: 720 + words.length * 0.4 + 0.5,
    words,
    textsByLang: { en: { title: 'The night 11 ships shattered', hookBannerText: 'THE NIGHT 11 SHIPS SHATTERED' }, es: { title: 'La noche', hookBannerText: 'LA NOCHE' } },
  });
  const q = viralQuestionFields(
    { viralDir: dir, onScreenTitle: (t) => t.replace('11', 'Eleven') },
    { id: 'vc-1', docId: 'doc-1', lang: 'en', file: '/x/Video_35_Viral_Clip_02_THE_NIGHT_11_SHIPS_SHATTERED.mp4' }
  );
  assert.equal(q.question, 'viral');
  assert.equal(q.title, 'The night 11 ships shattered');
  const f = q.fields;
  assert.equal(f.CHANNEL_NAME, 'Huellas de la Humanidad');
  assert.equal(f.DOC_TITLE, 'Video 35 1715 Treasure Fleet');
  assert.equal(f.CLIP_NUMBER, '2');
  assert.equal(f.LANG_NAME, 'English');
  assert.equal(f.LANG_CODE, 'EN');
  // el título, como se dibuja en pantalla
  assert.equal(f.HOOK_BANNER_TITLE, 'THE NIGHT Eleven SHIPS SHATTERED');
  assert.equal(f.EXPECTED_TRANSCRIPT, EN_TEXT);
  assert.equal(f.LAST_WORDS, 'the decks of the fleet');
  assert.equal(f.START_SEC, '719.5');
  assert.equal(f.MUSIC_TRACK_INFO, 'pista 4 del documental «The Night of the Florida Reefs»');
  // la lista de gráficos no se guarda en ningún sitio: nunca se da
  assert.equal(f.EXPECTED_GRAPHICS_LIST, undefined);
  const p = shortPrompt('viral', { ...f, DURATION_SEC: '14' });
  assert.match(p, /\(Video 35 1715 Treasure Fleet — Viral Clip #2 in English: "THE NIGHT Eleven SHIPS SHATTERED"\)/);
  assert.match(p, /Capa 2 — Música instrumental de fondo \(pista 4 del documental «The Night of the Florida Reefs»\)/);
  assert.doesNotMatch(p, /Gráficos editoriales esperados/);
  assert.doesNotMatch(p, /\{[A-Z_]+\}/);
});

test('revisión corta: lo que no se puede asegurar de un viral se queda fuera', () => {
  const words = wordsOf(EN_TEXT, 720);
  // montado en español, con las palabras guardadas en inglés: ni guion, ni tiempos, ni música
  const dir = viralFieldsFixture({ lang: 'en', startSec: 719.5, endSec: 735, words, textsByLang: { es: { title: 'La noche', hookBannerText: 'LA NOCHE' } } });
  const es = viralQuestionFields({ viralDir: dir }, { id: 'vc-1', docId: 'doc-1', lang: 'es', file: '/x/LA_NOCHE_Reel_9x16_1.mp4' }).fields;
  assert.equal(es.HOOK_BANNER_TITLE, 'LA NOCHE');
  assert.equal(es.LANG_NAME, 'Spanish');
  for (const k of ['EXPECTED_TRANSCRIPT', 'LAST_WORDS', 'START_SEC', 'END_SEC', 'MUSIC_TRACK_INFO', 'CLIP_NUMBER']) assert.equal(es[k], undefined, k);
  // a trozos: se dicen solo las palabras de los trozos, y no se dan los tiempos del documental ni la música
  const dir2 = viralFieldsFixture({ lang: 'en', startSec: 720, endSec: 740, words, segments: [{ startSec: 720, endSec: 722.5 }, { startSec: 728, endSec: 740 }] });
  const cut = viralQuestionFields({ viralDir: dir2 }, { id: 'vc-1', docId: 'doc-1', lang: 'en', file: '/x/a.mp4' }).fields;
  assert.equal(cut.EXPECTED_TRANSCRIPT, 'By midday on July 30 the the wind drove rain across the decks of the fleet');
  assert.equal(cut.START_SEC, undefined);
  assert.equal(cut.MUSIC_TRACK_INFO, undefined);
  // entre dos canciones: la música no se nombra
  // (la pista 3 acaba en 618 y la 4 empieza en 658)
  const gap = wordsOf(EN_TEXT, 625);
  const dir3 = viralFieldsFixture({ lang: 'en', startSec: 625, endSec: 625 + gap.length * 0.4, words: gap });
  const g = viralQuestionFields({ viralDir: dir3 }, { id: 'vc-1', docId: 'doc-1', lang: 'en', file: '/x/a.mp4' }).fields;
  assert.equal(g.START_SEC, '625.0');
  assert.equal(g.MUSIC_TRACK_INFO, undefined);
  // media canción y medio silencio: tampoco (no se sabe con qué se llenó el hueco)
  const half = wordsOf(EN_TEXT, 612);
  const dir4 = viralFieldsFixture({ lang: 'en', startSec: 612, endSec: 612 + half.length * 0.4, words: half });
  assert.equal(viralQuestionFields({ viralDir: dir4 }, { id: 'vc-1', docId: 'doc-1', lang: 'en', file: '/x/a.mp4' }).fields.MUSIC_TRACK_INFO, undefined);
  // dentro de una canción: sí
  const inside = wordsOf(EN_TEXT, 600);
  const dir5 = viralFieldsFixture({ lang: 'en', startSec: 600, endSec: 600 + inside.length * 0.4, words: inside });
  assert.equal(viralQuestionFields({ viralDir: dir5 }, { id: 'vc-1', docId: 'doc-1', lang: 'en', file: '/x/a.mp4' }).fields.MUSIC_TRACK_INFO, 'pista 3 del documental «Three Worlds Below Deck»');
  // un clip que ya no está guardado: solo lo que dice su archivo
  const none = viralQuestionFields({ viralDir: dir3 }, { id: 'vc-otro', docId: 'doc-1', lang: 'en', file: '/x/Video_35_Viral_Clip_07_X.mp4' });
  assert.equal(none.fields.CLIP_NUMBER, '7');
  assert.equal(none.fields.HOOK_BANNER_TITLE, undefined);
});

test('revisión corta: los campos de un tráiler salen de su montaje (trailer.json)', () => {
  const { dir } = trailerFixture();
  const piece = { id: 'doc-1797317860301-2lxy_3', docId: 'doc-1797317860301-2lxy', lang: 'es' as const, file: '/x/t.mp4' };
  const q = trailerQuestionFields({ viralDir: dir, docTitleOf: () => 'Video 35' }, piece);
  // plantilla «mystery»: la pregunta del épico adaptada
  assert.equal(q.question, 'trailer');
  assert.equal(q.title, 'FLOTA DE 1715: LA SEÑAL IGNORADA');
  const f = q.fields;
  assert.equal(f.SLOT, '3');
  assert.equal(f.DOC_TITLE, 'Video 35');
  assert.equal(f.TRAILER_TITLE, 'FLOTA DE 1715: LA SEÑAL IGNORADA');
  assert.equal(f.SONG_FILENAME, 'Canción_Tráiler_4_Video_35.mp3');
  // las tarjetas negras con texto (una pausa en negro no es una tarjeta)
  assert.equal(f.EXPECTED_CARDS_INLINE, '«96% A SALVO»');
  // la voz y las tarjetas, en su orden; la última línea, muda desde el 12/20 (2,6 s justos), no se da como dicha
  assert.equal(
    f.EXPECTED_LINES_AND_CARDS_LIST,
    [
      '- **[0:01] Voz**: *"En julio de mil setecientos quince, doce barcos salieron de La Habana."*',
      '- **[0:11] Tarjeta negra**: `96% A SALVO`',
      '- **[0:13] Voz**: *"Durante más de un siglo, casi todos llegaron."*',
    ].join('\n')
  );
  const p = shortPrompt('trailer', { ...f, DURATION_SEC: '73' });
  assert.match(p, /\(Video 35 — Tráiler Slot 3 in Spanish: "FLOTA DE 1715: LA SEÑAL IGNORADA"\)/);
  assert.match(p, /Capa 2 — Música instrumental \(`Canción_Tráiler_4_Video_35\.mp3`\)/);
  assert.doesNotMatch(p, /\{[A-Z_]+\}/);
  // pedido en el otro idioma: el título de la receta en ese idioma, y nada de lo que se montó en el otro
  const en = trailerQuestionFields({ viralDir: dir }, { ...piece, lang: 'en' });
  assert.equal(en.fields.TRAILER_TITLE, '1715 FLEET: THE IGNORED WARNING');
  assert.equal(en.fields.EXPECTED_LINES_AND_CARDS_LIST, undefined);
  assert.equal(en.fields.EXPECTED_CARDS_INLINE, undefined);
});

test('revisión corta: un tráiler en primera persona lleva sus tomas con lo que se ve y lo que se dice', () => {
  const dir = tmp();
  const t = path.join(dir, 'trailers', 'doc-9_3');
  fs.mkdirSync(t, { recursive: true });
  fs.writeFileSync(
    path.join(t, 'trailer.json'),
    JSON.stringify({
      fileName: 't.mp4',
      lang: 'en',
      template: 'pov',
      mountedTitle: 'POV: 1715 TREASURE FLEET',
      music: 'provisional',
      recipe: {
        template: 'pov',
        lines: [
          { text: 'Es mil setecientos quince.', en: { text: 'It is seventeen fifteen. You open your eyes on damp planks in Havana.' } },
          { text: 'El documental completo, ya en YouTube.', en: { text: 'The full documentary, now on YouTube.' } },
        ],
        pov: { person: 'Marinero, 28 años', personEn: 'Spanish sailor, 28 years old', place: 'La Habana', year: '1715', shots: [{ n: 1, image: 'First-person POV opening eyes low on damp bare oak planks.' }, { n: 3, image: 'Looking up the mast.' }] },
      },
      timeline: {
        segments: [
          { type: 'shot', clip: 1, startSec: 0, durSec: 10.2 },
          { type: 'shot', clip: 3, startSec: 10.2, durSec: 8.4 },
        ],
        voice: [
          { line: 0, startSec: 1.6, durSec: 5.664 },
          { line: 1, startSec: 12, durSec: 2.613 },
        ],
      },
    })
  );
  const q = trailerQuestionFields({ viralDir: dir }, { id: 'doc-9_3', docId: 'doc-9', lang: 'en', file: '/x/t.mp4' });
  assert.equal(q.question, 'pov');
  // una canción provisional no es un archivo: no se nombra
  assert.equal(q.fields.SONG_FILENAME, undefined);
  assert.equal(
    q.fields.EXPECTED_POV_SCENES_AND_LINES,
    [
      '- Personaje: Spanish sailor, 28 years old; lugar: La Habana; año: 1715.',
      '- **[0:00–0:10] Toma 1**: First-person POV opening eyes low on damp bare oak planks. — Voz: *"It is seventeen fifteen. You open your eyes on damp planks in Havana."*',
      // (montado antes del 12/20: su última línea sí se dice, 2,613 s)
      '- **[0:10–0:19] Toma 3**: Looking up the mast. — Voz: *"The full documentary, now on YouTube."*',
    ].join('\n')
  );
  // sin plantilla guardada (los primeros tráileres): épico
  fs.writeFileSync(path.join(t, 'trailer.json'), JSON.stringify({ fileName: 't.mp4' }));
  const old = trailerQuestionFields({ viralDir: dir }, { id: 'doc-9_3', docId: 'doc-9', lang: 'es', file: '/x/t.mp4' });
  assert.equal(old.question, 'epic');
  assert.equal(old.fields.TRAILER_TITLE, undefined);
});

test('revisión corta: la etiqueta de idioma del sonido corrige el idioma, salvo que se pidiera uno', async () => {
  const dir = tmp();
  const ff = path.join(dir, 'ffmpeg-ingles.sh');
  fs.writeFileSync(ff, '#!/bin/bash\necho "  Duration: 00:01:05.50, start: 0.000000" >&2\necho "  Stream #0:0[0x1](und): Video: h264" >&2\necho "  Stream #0:1[0x2](eng): Audio: aac (LC)" >&2\nexit 1\n');
  fs.chmodSync(ff, 0o755);
  const orders: any[] = [];
  const review = createShortReview({
    workDir: path.join(dir, 't'),
    ffmpegPath: () => ff,
    enqueueOrder: (c) => orders.push(c),
    dropOrder: () => {},
    busyReason: () => '',
    questionFor: (p) => ({ question: 'viral', fields: { LANG_NAME: p.lang === 'en' ? 'English' : 'Spanish' }, title: p.lang === 'en' ? 'English title' : '' }),
    pollMs: 20,
    log: () => {},
  });
  const a = pieceIn(dir, 2000, { lang: 'es', title: 'Título guardado' });
  review.add(a);
  await waitFor(() => orders.length === 1);
  assert.match(orders[0].prompt, /Viral Clip in English/);
  assert.match(orders[0].prompt, /`~66s`/);
  review.handleRemoteResult({ remoteCommandId: orders[0].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(a.resultFile));
  const r = readShortResult(a.resultFile)!;
  assert.equal(r.lang, 'en');
  assert.equal(r.title, 'English title');
  // pedido expresamente en español: se respeta
  const bDir = tmp();
  const b = pieceIn(bDir, 2000, { id: 'vc-2', lang: 'es', langAsked: true, resultFile: path.join(bDir, 'r.json') });
  review.add(b);
  await waitFor(() => orders.length === 2);
  assert.match(orders[1].prompt, /Viral Clip in Spanish/);
  review.handleRemoteResult({ remoteCommandId: orders[1].commandId, text: GOOD });
  await waitFor(() => fs.existsSync(b.resultFile));
});

// ---- el tráiler «línea del tiempo»: el texto de Antigravity (escrito para el Video 33) con sus datos como campos

function timelineFixture(lang: 'en' | 'es' = 'en') {
  const dir = tmp();
  const t = path.join(dir, 'trailers', 'doc-33');
  fs.mkdirSync(t, { recursive: true });
  const line = (year: string | undefined, es: string, en: string) => ({ text: es, ...(year ? { year } : {}), en: { text: en } });
  fs.writeFileSync(
    path.join(t, 'trailer.json'),
    JSON.stringify({
      fileName: 't.mp4',
      slot: 1,
      ...(lang === 'en' ? { lang: 'en' } : {}),
      template: 'timeline',
      mountedTitle: lang === 'en' ? 'INDIES FLEET: THE ARMORED TREASURE' : 'FLOTA DE INDIAS: EL TESORO BLINDADO',
      music: 'Canción_Tráiler_Video_33.mp3',
      recipe: {
        template: 'timeline',
        title: 'FLOTA DE INDIAS: EL TESORO BLINDADO',
        titleEn: 'INDIES FLEET: THE ARMORED TREASURE',
        lines: [
          line('1545', 'En los Andes, un pastor arranca un arbusto y descubre una montaña de plata.', 'In the Andes, a shepherd pulls up a shrub and uncovers a mountain of silver.'),
          line('1561', 'España prohíbe navegar en solitario.', 'Spain bans sailing alone and locks down the Atlantic with massive armed convoys.'),
          line('1708', 'Una explosión parte al galeón San José y lo hunde a seiscientos metros.', 'An explosion splits the galleon San José and sends it six hundred meters down.'),
          line('HOY', 'Su tesoro reaparece bajo el Caribe, pero ¿quién tiene derecho a reclamarlo?', 'Its treasure resurfaces beneath the Caribbean, but who has the right to claim it?'),
          line(undefined, 'El documental completo ya está disponible.', 'The full documentary is out now.'),
        ],
      },
      timeline: {
        segments: [{ type: 'black', startSec: 0, durSec: 1.8 }, { type: 'shot', clip: 15, startSec: 1.8, durSec: 3 }],
        years: [
          { text: '1545', startSec: 0.25, endSec: 10.8, cornerAtSec: 1.9, kind: 'mark' },
          { text: '1561', startSec: 10.8, endSec: 20.4, cornerAtSec: 12.1, kind: 'mark' },
          { text: '1659', startSec: 46.8, endSec: 47.4, kind: 'step' },
          { text: '1706', startSec: 58.35, endSec: 58.8, kind: 'step' },
          { text: '1708', startSec: 58.8, endSec: 71.4, cornerAtSec: 60, kind: 'freeze' },
          { text: 'HOY', startSec: 71.4, endSec: 78.6, cornerAtSec: 72.7, kind: 'mark' },
        ],
        climaxSec: 60,
        voice: [
          { line: 0, startSec: 2.05, durSec: 7.07 },
          { line: 1, startSec: 11.7, durSec: 7.28 },
          { line: 2, startSec: 60, durSec: 7.66 },
          { line: 3, startSec: 71.4, durSec: 5.91 },
          { line: 4, startSec: 80.2, durSec: 2.6 },
        ],
      },
    })
  );
  return dir;
}

test('revisión corta: el tráiler «línea del tiempo» lleva el texto de Antigravity con los años y las líneas de la pieza', () => {
  const dir = timelineFixture('en');
  const q = trailerQuestionFields({ viralDir: dir, docTitleOf: () => 'Video 33: La Flota de Indias' }, { id: 'doc-33', docId: 'doc-33', lang: 'en', file: '/x/t.mp4' });
  assert.equal(q.question, 'timeline');
  const f = q.fields;
  // los años como se dibujan: las fechas, la carrera hasta el año del clímax y «HOY», que en inglés se dibuja «TODAY»
  assert.equal(f.EXPECTED_YEARS_INLINE, '`1545`, `1561`, contador rápido hasta `1708`, y `TODAY`');
  assert.equal(f.CLIMAX_YEAR, '1708');
  assert.equal(f.TODAY_WORD, 'TODAY');
  assert.equal(f.OTHER_TODAY_WORD, 'HOY');
  // cada línea hablada bajo su año; la última, muda (2,6 s justos), no se da
  assert.deepEqual(String(f.EXPECTED_TIMELINE_LINES).split('\n'), [
    '1. **[1545]**: *"In the Andes, a shepherd pulls up a shrub and uncovers a mountain of silver."*',
    '2. **[1561]**: *"Spain bans sailing alone and locks down the Atlantic with massive armed convoys."*',
    '3. **[1708]**: *"An explosion splits the galleon San José and sends it six hundred meters down."*',
    '4. **[TODAY]**: *"Its treasure resurfaces beneath the Caribbean, but who has the right to claim it?"*',
  ]);
  const p = shortPrompt('timeline', { ...f, CHANNEL_NAME: 'Traces of Humanity', DURATION_SEC: '85' });
  // lo que queda igual que en el texto de Antigravity para el Video 33, palabra por palabra
  for (const literal of [
    'for the channel "Traces of Humanity" (Video 33: La Flota de Indias — Tráiler Slot 1 Timeline in English: "INDIES FLEET: THE ARMORED TREASURE").',
    'y un solo logo dorado transparente arriba a la izquierda. El título `INDIES FLEET: THE ARMORED TREASURE` entra al cierre con una **animación deslizante suave intencional (`0.0–0.7 s`)** al aparecer la tarjeta final, y luego aparece fijo en la portada HD final (último fotograma exacto). NO reportes la ausencia de banner superior en `0:00` ni la animación deslizante de `0.7 s` del título como fallo.',
    '1. **Gancho inicial (`0:00–0:05`), ritmo y coherencia visual `9:16`**: encuadre vertical de los clips históricos del documental, continuidad del montaje `rush`/`burst` hacia el clímax de `1708` y calidad visual sin artefactos ni cortes bruscos molestos.',
    '   - **Capa 3 — Efectos de sonido y acentos (`efectos.wav` / `acentos.wav`)**: balance frente a la voz y la música sin saturación.',
    '5. **Política universal sin YouTube + zonas seguras `9:16` + 1 solo logo transparente**: confirma `0` menciones a YouTube en audio y pantalla, textos en zona segura y exactamente **1 solo logo dorado transparente** arriba a la izquierda.',
    '7. **Veredicto final y puntuación real (`/10`)**: da una calificación honesta (`/10`) y señala cualquier detalle mejorable o fallo real con marca de tiempo exacta.',
  ]) {
    assert.ok(p.includes(literal), literal.slice(0, 70));
  }
  assert.match(p, /esquina superior derecha \(`1545`, `1561`, contador rápido hasta `1708`, y `TODAY`\) y un solo logo/);
  assert.match(p, /aparezcan en English \(`TODAY`, NUNCA `HOY`\), sincronizados/);
  assert.match(p, /Capa 2 — Música instrumental \(`Canción_Tráiler_Video_33\.mp3`\)/);
  assert.match(p, /\(último fotograma exacto, `~85 s`\)/);
  assert.doesNotMatch(p, /\{[A-Z_]+\}/);
  // con la pregunta del fondo y las líneas del programa, como las demás
  assert.match(p, /PREGUNTA APARTE — EL FONDO/);
  assert.match(p, /FIN DEL INFORME/);

  // montado en español: «HOY» se queda, y lo que nunca debe salir es «TODAY»
  const es = trailerQuestionFields({ viralDir: timelineFixture('es') }, { id: 'doc-33', docId: 'doc-33', lang: 'es', file: '/x/t.mp4' });
  assert.equal(es.fields.EXPECTED_YEARS_INLINE, '`1545`, `1561`, contador rápido hasta `1708`, y `HOY`');
  assert.match(shortPrompt('timeline', es.fields), /aparezcan en Spanish \(`HOY`, NUNCA `TODAY`\)/);
  assert.match(String(es.fields.EXPECTED_TIMELINE_LINES), /^1\. \*\*\[1545\]\*\*: \*"En los Andes/);
  // pedido en el idioma en que no se montó: ni años ni líneas (no se sabe cómo quedarían)
  const other = trailerQuestionFields({ viralDir: dir }, { id: 'doc-33', docId: 'doc-33', lang: 'es', file: '/x/t.mp4' });
  assert.equal(other.fields.EXPECTED_YEARS_INLINE, undefined);
  assert.equal(other.fields.EXPECTED_TIMELINE_LINES, undefined);
  assert.equal(other.fields.TRAILER_TITLE, 'FLOTA DE INDIAS: EL TESORO BLINDADO');
});

test('revisión corta: los años de la línea del tiempo se dan como los dibuja el montaje en cada idioma', () => {
  const dir = tmp();
  const t = path.join(dir, 'trailers', 'doc-7');
  fs.mkdirSync(t, { recursive: true });
  fs.writeFileSync(
    path.join(t, 'trailer.json'),
    JSON.stringify({
      lang: 'en',
      template: 'timeline',
      recipe: {
        lines: [
          { text: 'Uno.', year: '480 a. C.', en: { text: 'One.' } },
          { text: 'Dos.', year: '14 de abril', en: { text: 'Two.' } },
          { text: 'Tres.', year: '1912', en: { text: 'Three.' } },
          { text: 'El documental completo ya está disponible.', en: { text: 'The full documentary is out now.' } },
        ],
      },
      timeline: {
        years: [
          { text: '480 a. C.', startSec: 0.25, endSec: 8, kind: 'mark' },
          { text: '14 de abril', textEn: 'APRIL 14', startSec: 8, endSec: 16, kind: 'freeze' },
          { text: '1912', startSec: 16, endSec: 24, kind: 'mark' },
        ],
        voice: [
          { line: 0, startSec: 2, durSec: 4 },
          { line: 1, startSec: 9, durSec: 4 },
          { line: 2, startSec: 17, durSec: 4 },
          { line: 3, startSec: 25, durSec: 3.1 },
        ],
      },
    })
  );
  const f = trailerQuestionFields({ viralDir: dir }, { id: 'doc-7', docId: 'doc-7', lang: 'en', file: '/x/t.mp4' }).fields;
  // «480 BC» y la etiqueta inglesa de la fecha; sin carrera de años no se anuncia un contador; sin «HOY», ni «TODAY»
  assert.equal(f.EXPECTED_YEARS_INLINE, '`480 BC`, `APRIL 14`, y `1912`');
  assert.equal(f.CLIMAX_YEAR, 'APRIL 14');
  assert.equal(f.TODAY_WORD, undefined);
  // la línea de cierre aún dicha (3,1 s, no los 2,6 s del silencio) va sin año
  assert.deepEqual(String(f.EXPECTED_TIMELINE_LINES).split('\n'), [
    '1. **[480 BC]**: *"One."*',
    '2. **[APRIL 14]**: *"Two."*',
    '3. **[1912]**: *"Three."*',
    '4. **[cierre]**: *"The full documentary is out now."*',
  ]);
  assert.match(shortPrompt('timeline', f), /aparezcan en English, sincronizados con cada frase/);
});

test('revisión corta: sin datos, la pregunta de la línea del tiempo pierde solo sus líneas y las palabras de cada campo', () => {
  const p = fillQuestion(TIMELINE_TRAILER_PROMPT, {});
  assert.doesNotMatch(p, /\{[A-Z_]+\}/);
  assert.equal(p.split('\n').length, TIMELINE_TRAILER_PROMPT.split('\n').length - 1);
  assert.match(p, /auditing a finished 9:16 vertical Timeline trailer \(1440x2560, 30 fps\) \(Tráiler Timeline\)\./);
  assert.match(p, /esquina superior derecha y un solo logo/);
  assert.match(p, /hacia el clímax y calidad visual/);
  assert.match(p, /verifica que todos los años aparezcan, sincronizados/);
  assert.match(p, /\*\*Sincronización de subtítulos vs voz y ortografía\*\*/);
  assert.match(p, /Portada final HD \(último fotograma exacto\)\*\*/);
  assert.deepEqual(missingFields(TIMELINE_TRAILER_PROMPT, { LANG_NAME: 'English', LANG_CODE: 'EN', SLOT: '1', CHANNEL_NAME: 'x', DURATION_SEC: '60' }).sort(), [
    'CLIMAX_YEAR',
    'DOC_TITLE',
    'EXPECTED_TIMELINE_LINES',
    'EXPECTED_YEARS_INLINE',
    'OTHER_TODAY_WORD',
    'SONG_FILENAME',
    'TODAY_WORD',
    'TRAILER_TITLE',
  ]);
});
