import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTechFindings,
  editorShownFile,
  exportSourceFor,
  parsePictureScan,
  reviewTimeline,
  servedFilePath,
  type ClipProbe,
  type DirLister,
  type ReviewClipIn,
} from '../server/docReview';

const ROOT = '/Docs/Video 99';
const CLIPS = `${ROOT}/05_Clips_Video`;

const fakeFs = (files: Record<string, number>): DirLister => ({
  exists: (p) => p in files || Object.keys(files).some((f) => f.startsWith(p + '/')),
  list: (dir) => Object.keys(files).filter((f) => f.startsWith(dir + '/') && !f.slice(dir.length + 1).includes('/')).map((f) => f.slice(dir.length + 1)),
  mtimeMs: (p) => files[p] || 0,
});

test('revisión: la dirección servida da el archivo, nunca una copia de vista previa', () => {
  const f = `${CLIPS}/12_gemini_4K.mp4`;
  assert.equal(servedFilePath(`https://algo.example/api/flow/serve-folder-file?filePath=${encodeURIComponent(f)}&token=x`), f);
  assert.equal(servedFilePath(`/api/flow/serve-folder-file?filePath=${encodeURIComponent('/tmp/huellas-preview-cache/a.mp4')}`), '');
  assert.equal(servedFilePath('blob:http://localhost/abc'), '');
  assert.equal(servedFilePath(''), '');
});

test('revisión: el archivo de la exportación sigue el orden del exportador', () => {
  const fsl = fakeFs({
    [`${CLIPS}/07_gemini_4K.mp4`]: 100,
    [`${CLIPS}/13_gemini_4K.mp4`]: 100,
    [`${CLIPS}/13_gemini_v2_4K.mp4`]: 200,
    [`${CLIPS}/14_clip.mp4`]: 300,
    [`${CLIPS}/14_clip_4K.mp4`]: 100,
  });
  // el nombre guardado manda
  assert.equal(exportSourceFor({ clipNumber: 7, fileName: '07_gemini_4K.mp4' }, 0, ROOT, fsl), `${CLIPS}/07_gemini_4K.mp4`);
  // nombre viejo que ya no existe: el más nuevo con su número
  assert.equal(exportSourceFor({ clipNumber: 13, fileName: '13_viejo.mp4' }, 0, ROOT, fsl), `${CLIPS}/13_gemini_v2_4K.mp4`);
  // «_4K» antes que el más nuevo
  assert.equal(exportSourceFor({ clipNumber: 14, fileName: 'nada.mp4' }, 0, ROOT, fsl), `${CLIPS}/14_clip_4K.mp4`);
  // ninguno
  assert.equal(exportSourceFor({ clipNumber: 15, fileName: 'nada.mp4' }, 0, ROOT, fsl), '');
});

test('revisión: tiempos del editor o sumados', () => {
  const tl = reviewTimeline([{ durationSec: 8 }, { durationSec: 10, start: 8, end: 18 }, { duration: 5 }]);
  assert.deepEqual(tl.map((t) => [t.start, t.end]), [[0, 8], [8, 18], [18, 23]]);
});

test('revisión: lee congelados y negros del registro de ffmpeg', () => {
  const log = [
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 9.5',
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 0.5',
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 10',
    '[blackdetect @ 0x2] black_start:0 black_end:0.375 black_duration:0.375',
    '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 2',
  ].join('\n');
  const s = parsePictureScan(log, 10);
  assert.deepEqual(s.freezes, [{ start: 9.5, end: 10 }, { start: 2, end: 10 }]);
  assert.deepEqual(s.blacks, [{ start: 0, end: 0.375 }]);
});

const probe = (o: Partial<ClipProbe> & { index: number; clipNumber: number }): ClipProbe => ({
  exportFile: `${CLIPS}/${String(o.clipNumber).padStart(2, '0')}_x.mp4`,
  editorFile: '',
  onlyInIcloud: false,
  fileSec: 10,
  usedFrom: 0,
  usedTo: 10,
  scan: { freezes: [], blacks: [] },
  ...o,
});

test('revisión: avisos de archivos, congelados, voz e interruptores', () => {
  const clips: ReviewClipIn[] = [
    { id: 'fixed-doc-intro', clipNumber: 0, durationSec: 8 },
    { clipNumber: 2, durationSec: 10, trimEnd: 10 },
    { clipNumber: 3, durationSec: 10, trimEnd: 10 },
    { clipNumber: 4, durationSec: 10, trimEnd: 10.6 },
    { clipNumber: 5, durationSec: 10, trimEnd: 10 },
  ];
  const f = buildTechFindings({
    clips,
    probes: [
      // el clip 128 del Video 35: medio segundo quieto al final
      probe({ index: 1, clipNumber: 2, scan: { freezes: [{ start: 9.5, end: 10 }], blacks: [] } }),
      // el editor muestra un archivo y la exportación tomaría otro
      probe({ index: 2, clipNumber: 3, editorFile: `${CLIPS}/03_nuevo.mp4` }),
      // el tramo pasa del final del archivo
      probe({ index: 3, clipNumber: 4, usedTo: 10.6 }),
      probe({ index: 4, clipNumber: 5, exportFile: '' }),
    ],
    voice: { file: `${ROOT}/02_Audio/Voz_Narrativa_Master.mp3`, seconds: 37.5 },
    voiceStartSec: 8,
    captionsOn: true,
    introShown: false,
    outroShown: false,
  });
  const ids = f.map((x) => x.id);
  assert.ok(ids.includes('captions-on'));
  assert.ok(ids.some((id) => id.startsWith('freeze-2-02_x.mp4-')), 'congelado al final del clip 2');
  assert.ok(ids.includes('other-file-3-03_x.mp4'));
  assert.ok(ids.includes('past-end-4-04_x.mp4'));
  assert.ok(ids.includes('missing-5-'));
  // la voz acaba en 45,5 y el último clip en 48: 2,5 s, bien
  assert.ok(!ids.includes('voice-tail'));
  const fz = f.find((x) => x.id.startsWith('freeze-2-'))!;
  assert.equal(fz.clipNumber, 2);
  assert.equal(fz.severity, 'aviso');
  assert.equal(Math.round(fz.atSec! * 10) / 10, 17.5);
});

test('revisión: imagen fija todo el clip es una nota, la voz corta y el mismo video seguido avisan', () => {
  const clips: ReviewClipIn[] = [
    { clipNumber: 2, durationSec: 10, trimEnd: 10 },
    { clipNumber: 3, durationSec: 10, trimEnd: 10 },
  ];
  const same = `${CLIPS}/02_x.mp4`;
  const f = buildTechFindings({
    clips,
    probes: [
      probe({ index: 0, clipNumber: 2, exportFile: same, scan: { freezes: [{ start: 0, end: 10 }], blacks: [] } }),
      probe({ index: 1, clipNumber: 3, exportFile: same }),
    ],
    voice: { file: `${ROOT}/02_Audio/Canción_Tráiler_3.mp3`, seconds: 19.5 },
    voiceStartSec: 0,
    captionsOn: false,
    introShown: true,
    outroShown: false,
  });
  const by = (id: string) => f.find((x) => x.id === id);
  assert.equal(by('still-2-02_x.mp4')?.severity, 'info');
  assert.equal(by('same-file-3-02_x.mp4')?.severity, 'aviso');
  assert.equal(by('voice-name')?.severity, 'grave');
  assert.equal(by('voice-tail')?.severity, 'aviso');
  assert.equal(by('intro-on')?.severity, 'aviso');
});

test('revisión: lo que el editor dice que falta para exportar es grave', () => {
  const f = buildTechFindings({ missing: ['Música (Pista 3)'], clips: [], probes: [], voice: { file: '/x/02_Audio/Voz_Narrativa.mp3', seconds: 10 }, voiceStartSec: null, captionsOn: false, introShown: false, outroShown: false });
  assert.equal(f[0].severity, 'grave');
  assert.match(f[0].title, /Música/);
});

test('revisión: el archivo de la cámara lenta no cuenta como «otro archivo»; las copias de sonido no son del clip', async () => {
  const { editorFileOf, opticalFlowFileOf } = await import('../server/docReview');
  const own = `${CLIPS}/12_gemini_4K.mp4`;
  const sep = `${CLIPS}/.vocals_cache/12_gemini_4K_voz.mp4`;
  const enc = (f: string) => `/api/flow/serve-folder-file?filePath=${encodeURIComponent(f)}`;
  assert.equal(editorFileOf({ videoUrl: enc(sep), originalVideoUrlBeforeSeparation: enc(own) }), own);
  assert.equal(editorFileOf({ videoUrl: enc(sep) }), '');
  const of3 = `${CLIPS}/.optical_flow_cache/12_of3.mp4`;
  const of2 = `${CLIPS}/.optical_flow_cache/12_of2.mp4`;
  assert.equal(opticalFlowFileOf({ opticalFlowUrl: enc(of3) }, () => true), of3);
  assert.equal(opticalFlowFileOf({ opticalFlowUrl: enc(of2) }, () => true), '');
});

test('revisión: sin números en los archivos (importado de CapCut) no se busca por número', () => {
  const fsl = fakeFs({ [`${CLIPS}/13_gemini_4K.mp4`]: 100 });
  assert.equal(exportSourceFor({ clipNumber: 13, fileName: 'nada.mp4' }, 0, ROOT, fsl, false), '');
  assert.equal(exportSourceFor({ clipNumber: 13, fileName: 'nada.mp4' }, 0, ROOT, fsl, true), `${CLIPS}/13_gemini_4K.mp4`);
});

test('revisión: un clip regenerado con otro nombre es el mismo archivo para el editor y la exportación (Video 33)', () => {
  // el montaje guarda 08_…_3bfa4c26_4K.mp4; el 12/06 se regeneró como 08_…_fe3313d8_4K.mp4
  const fsl = fakeFs({
    [`${CLIPS}/_08_tmp_4K.mp4`]: 3,
    [`${CLIPS}/08_Imagen_Inicial_fe3313d8.jpg`]: 1,
    [`${CLIPS}/08_generate_fe3313d8_4K.mp4`]: 2,
    [`${CLIPS}/12_gemini.mp4`]: 1,
    [`${CLIPS}/12_gemini_4K.mp4`]: 1,
  });
  assert.equal(editorShownFile(`${CLIPS}/08_generate_3bfa4c26_4K.mp4`, fsl), `${CLIPS}/08_generate_fe3313d8_4K.mp4`);
  assert.equal(editorShownFile(`${CLIPS}/08_generate_fe3313d8_4K.mp4`, fsl), `${CLIPS}/08_generate_fe3313d8_4K.mp4`);
  // «<nombre>_4K» antes que buscar por número
  assert.equal(editorShownFile(`${CLIPS}/12_gemini_1080p.mp4`, fsl), `${CLIPS}/12_gemini_4K.mp4`);
  assert.equal(editorShownFile(`${CLIPS}/09_otro_4K.mp4`, fsl), '');
  const clips: ReviewClipIn[] = [
    { clipNumber: 8, durationSec: 8, trimEnd: 8 },
    { clipNumber: 9, durationSec: 8, trimEnd: 8 },
  ];
  const f = buildTechFindings({
    clips,
    probes: [
      probe({ index: 0, clipNumber: 8, exportFile: `${CLIPS}/08_generate_fe3313d8_4K.mp4`, editorFile: `${CLIPS}/08_generate_fe3313d8_4K.mp4`, editorFileGone: `${CLIPS}/08_generate_3bfa4c26_4K.mp4` }),
      // el editor no encuentra nada con ese número terminado en _4K, la exportación sí encuentra algo
      probe({ index: 1, clipNumber: 9, exportFile: `${CLIPS}/09_otro.mp4`, editorFile: '', editorFileGone: `${CLIPS}/09_otro_4K.mp4` }),
    ],
    voice: { file: `${ROOT}/02_Audio/Voz_Narrativa_Master.mp3`, seconds: 12 },
    voiceStartSec: 0,
    captionsOn: false,
    introShown: false,
    outroShown: false,
  });
  const by = (id: string) => f.find((x) => x.id === id);
  assert.equal(by('replaced-8-08_generate_fe3313d8_4K.mp4')?.severity, 'info');
  assert.ok(!f.some((x) => x.id.startsWith('other-file-8-')), 'no es «otro archivo»');
  assert.equal(by('editor-missing-9-09_otro.mp4')?.severity, 'grave');
});

test('revisión: un tramo en negro se cuenta una vez, como negro', () => {
  const f = buildTechFindings({
    clips: [{ clipNumber: 2, durationSec: 8, trimEnd: 8 }],
    // ffmpeg da el negro de 5 a 6 también como imagen quieta
    probes: [probe({ index: 0, clipNumber: 2, fileSec: 8, usedTo: 8, scan: { freezes: [{ start: 3, end: 5 }, { start: 5, end: 6 }], blacks: [{ start: 5, end: 6 }] } })],
    voice: { file: `${ROOT}/02_Audio/Voz_Narrativa_Master.mp3`, seconds: 4 },
    voiceStartSec: 0,
    captionsOn: false,
    introShown: false,
    outroShown: false,
  });
  const ids = f.map((x) => x.id);
  assert.ok(ids.includes('freeze-2-02_x.mp4-30'), 'el congelado de 3 a 5');
  assert.ok(!ids.includes('freeze-2-02_x.mp4-50'), 'el negro no sale además como congelado');
  assert.ok(ids.includes('black-2-02_x.mp4-50'));
});
