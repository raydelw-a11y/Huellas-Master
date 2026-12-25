// The channel's official slogan, word for word (12/25/2026): the English Titanic went out with «Every story leaves a
// mark… its traces» in the voice (twice) and on the closing card, while its Spanish script was right.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { CHANNEL_NAME, CHANNEL_SLOGAN } from '../src/utils/docLanguage';
import {
  channelReviewRule,
  checkSloganText,
  hasSlogan,
  heardSloganProblem,
  isCustomSlogan,
  isOnlySlogan,
  officialSloganOnCard,
  officialSloganTranslation,
  sloganWarning,
} from '../src/utils/officialSlogan';

register('./sync/assetStubHooks.mjs', import.meta.url);

const EN = 'Every story leaves a trace. Here, we follow its trail.';
const ES = 'Cada historia deja una huella. Aquí seguimos sus rastros.';
const toEn = (source: string, translated: string) => officialSloganTranslation(source, translated, 'en').text;
const TWISTED = /leaves (?:a|its) (?:mark|footprint)|its (?:traces|tracks)|their (?:traces|tracks)/i;

test('eslogan: las dos frases oficiales, literales, en una sola constante', () => {
  assert.equal(CHANNEL_SLOGAN.en, EN);
  assert.equal(CHANNEL_SLOGAN.es, ES);
  assert.equal(CHANNEL_NAME.es, 'Huellas de la Humanidad');
  assert.equal(CHANNEL_NAME.en, 'Traces of Humanity');
});

test('eslogan: lo que Gemini tradujo de verdad en los doblajes al inglés queda en el oficial', () => {
  for (const bad of [
    'Every story leaves a mark. Here, we follow its traces.', // Titanic, Video 32, 77, Reel 65, 71
    'Every story leaves a mark; here, we follow its trail.', // Titanic, la otra vez
    'Every story leaves a mark, and here we follow its tracks.', // Video Cubano 1910
    'Every story leaves its mark. Here we follow its footsteps.',
    'Every story leaves a trace. Here we follow their tracks.', // Neandertales
    'Each story leaves a mark. Here, we trace its trail.',
    'Every story leaves a footprint. Here, we follow its trail.', // Tsunami 2004
    'EVERY STORY LEAVES A MARK. HERE, WE FOLLOW ITS TRACES.',
    'Una traducción que no se parece en nada.',
  ]) {
    assert.equal(toEn(ES, bad), EN, bad);
  }
  // cada mitad en su propia frase del montaje: cada una con su parte, sin juntar ni perder ninguna
  assert.equal(toEn('Cada historia deja una huella.', 'Every story leaves a mark,'), 'Every story leaves a trace.');
  assert.equal(toEn('Aquí seguimos sus rastros.', 'and here we follow its traces.'), 'Here, we follow its trail.');
  // un original que tampoco lo lleva literal
  assert.equal(toEn('Cada historia deja una marca y aquí seguimos sus rastros.', 'Every story leaves a mark, and here we follow its tracks.'), EN);
});

test('eslogan: con más texto en la misma frase solo cambia el eslogan', () => {
  assert.equal(
    toEn(
      'Dale like, compártelo y suscríbete. Cada historia deja una huella. Aquí seguimos sus rastros.',
      'Like it, share it and subscribe. Every story leaves a mark. Here, we follow its tracks.'
    ),
    `Like it, share it and subscribe. ${EN}`
  );
  assert.equal(
    toEn(
      'Cada historia deja una huella. Aquí seguimos sus rastros. En los próximos veinte minutos…',
      'Every story leaves a footprint. Here, we follow its trail. Over the next twenty minutes…'
    ),
    `${EN} Over the next twenty minutes…`
  );
  assert.equal(toEn('Porque cada historia deja una huella.', 'Because every story leaves a mark.'), 'Because every story leaves a trace.');
  // un emoji o unas comillas alrededor, en una descripción, se quedan
  assert.equal(toEn(`📜 «${ES}»`, '📜 «Every story leaves a mark. Here, we follow its traces.»'), `📜 «${EN}»`);
  // si la traducción se lo comió, se avisa para pedirla otra vez, sin inventar nada
  assert.deepEqual(officialSloganTranslation(`Suscríbete. ${ES}`, 'Subscribe now.', 'en'), { text: 'Subscribe now.', placed: false });
  assert.equal(officialSloganTranslation(`Suscríbete. ${ES}`, 'Subscribe. Every story leaves a mark.', 'en').placed, false);
});

test('eslogan: al revés, un original en inglés lleva el español literal', () => {
  const toEs = (s: string, t: string) => officialSloganTranslation(s, t, 'es').text;
  assert.equal(toEs(EN, 'Cada historia deja una huella. Aquí, seguimos su rastro.'), ES); // Video 35
  assert.equal(toEs('Here, we follow its trail.', 'Aquí le seguimos el rastro.'), 'Aquí seguimos sus rastros.');
  assert.equal(toEs('Every story leaves a trace.', 'Todas las historias dejan huella.'), 'Cada historia deja una huella.');
  assert.equal(toEs(`Subscribe. ${EN}`, 'Suscríbete. Cada historia deja su marca; aquí seguimos sus huellas.'), `Suscríbete. ${ES}`);
});

test('eslogan: lo que no es el eslogan no se toca', () => {
  for (const [s, t] of [
    ['El iceberg dejó una marca en el casco.', 'The iceberg left a mark on the hull.'],
    ['La guerra deja una marca en cada familia.', 'The war leaves a mark on every family.'],
    ['Aquí seguimos sus pasos hasta Londres.', 'Here we follow his footsteps to London.'],
    ['Aquí seguimos sus huellas.', 'Here we follow its footprints.'],
    ['Cada historia deja una huella en quien la escucha.', 'Every story leaves a mark on those who hear it.'],
  ]) {
    assert.equal(toEn(s, t), t);
  }
  assert.ok(!hasSlogan('Every story leaves a mark on the people who live it.'));
  assert.ok(isOnlySlogan(ES) && isOnlySlogan('Every story leaves a mark, and here we follow its tracks.'));
  assert.ok(!isOnlySlogan(`Suscríbete. ${ES}`));
  assert.ok(isCustomSlogan('El mar no olvida.') && !isCustomSlogan('') && !isCustomSlogan(ES) && !isCustomSlogan(EN));
});

// ---- the real job of Etapa 11, with a Gemini that translates the slogan freely
const cue = (n: number, a: number, b: number, text: string) => {
  const c = (s: number) => new Date(s * 1000).toISOString().slice(11, 23).replace('.', ',');
  return `${n}\n${c(a)} --> ${c(b)}\n${text}\n`;
};
test('eslogan: el doblaje al inglés sale con el oficial aunque Gemini lo traduzca libre, y a los demás idiomas no se les cambia nada', async () => {
  const { registerLangVersionRoutes, parseSrtCues } = await import('../server/langVersions');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-eslogan-'));
  try {
    const root = path.join(dir, 'Documental');
    fs.mkdirSync(path.join(root, '01_Guion_y_SEO'), { recursive: true });
    const spanish = [
      '1912, Southampton, Inglaterra. Un barco zarpa con más de dos mil personas.',
      'Cada historia deja una huella.',
      'Aquí seguimos sus rastros.',
      'El iceberg dejó una marca en el casco.',
      'Suscríbete. Cada historia deja una huella. Aquí seguimos sus rastros.',
    ];
    fs.writeFileSync(path.join(root, '01_Guion_y_SEO', 'Subtitulos.srt'), spanish.map((t, i) => cue(i + 1, i * 6, i * 6 + 5, t)).join('\n'));
    const free: Record<string, string> = {
      [spanish[0]]: '1912, Southampton, England. A ship sets sail with more than two thousand people.',
      'Cada historia deja una huella.': 'Every story leaves a mark,',
      'Aquí seguimos sus rastros.': 'and here we follow its traces.',
      [spanish[3]]: 'The iceberg left a mark on the hull.',
      'Suscríbete.': 'Subscribe.',
      [ES]: 'Every story leaves a mark; here, we follow its trail.',
      [spanish[4]]: 'Subscribe. Every story leaves a mark; here, we follow its trail.',
    };
    const prompts: string[] = [];
    const spoken: string[] = [];
    const routes = new Map<string, (req: any, res: any) => any>();
    const app = Object.fromEntries(['get', 'post', 'delete', 'put', 'use'].map((m) => [m, (p: string, ...h: any[]) => routes.set(`${m} ${p}`, h[h.length - 1])]));
    const doc = {
      id: 'doc-prueba-eslogan',
      title: 'Titanic',
      publishTitle: 'El Titanic',
      rawYoutubeMetadata: `Una noche de abril.\n\n${ES}`,
      voiceoverScript: spanish.join(' '),
    };
    const handlers = registerLangVersionRoutes(app, {
      dataDir: path.join(dir, 'data'),
      readDocumentaries: () => [doc],
      resolveDocFolder: () => root,
      askGemini: async (prompt: string) => {
        prompts.push(prompt);
        const lines = Array.from(prompt.split('LINES:')[1].matchAll(/\[\[(\d+)\]\]\s*(.*?)(?=\s*\|\s*\[\[|$)/g));
        return { ok: true, response: lines.map((m) => `[[${m[1]}]] ${free[m[2].trim()] || `FREE ${m[2].trim()}`}`).join('\n') };
      },
      // the words the voice is asked to say are all this test needs
      synthesize: async (o: { text: string }) => {
        spoken.push(o.text);
        throw new Error('sin voz en la prueba');
      },
      ffmpegPath: () => 'ffmpeg',
      stampThumbnail: async (b: Buffer) => b,
      enqueueGeminiOrder: () => {},
      extensionSeenAgoMs: () => null,
    } as any);
    const call = async (key: string, req: any): Promise<any> => {
      let out: any = null;
      const res: any = { status: () => res, json: (v: any) => ((out = v), res), end: () => res, setHeader: () => {} };
      await routes.get(key)!({ query: {}, body: {}, headers: {}, ...req }, res);
      return out;
    };
    const row = async (code: string) => (await call('get /api/lang-versions', { query: { docId: doc.id } })).languages.find((l: any) => l.code === code);
    const run = async (lang: string, kind: string) => {
      const started = await call('post /api/lang-versions/start', { body: { docId: doc.id, lang, kind } });
      assert.equal(started.ok, true, JSON.stringify(started));
      for (let i = 0; i < 200; i++) {
        const job = (await row(lang)).jobs?.[kind];
        if (job && job.status !== 'running') return job;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('no terminó');
    };

    const job = await run('en', 'srt');
    assert.equal(job.status, 'done', JSON.stringify(job));
    const findSrt = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? findSrt(path.join(d, e.name)) : e.name.endsWith('_en.srt') ? [path.join(d, e.name)] : []));
    const srtFile = findSrt(path.join(root, '08_Idiomas'))[0];
    const cues = parseSrtCues(fs.readFileSync(srtFile, 'utf8'));
    const text = cues.map((c) => c.text).join(' ');
    assert.doesNotMatch(text, TWISTED);
    assert.equal(text.split(EN).length - 1, 2, text);
    assert.match(text, /The iceberg left a mark on the hull\./);
    // the clock is the montage's: from the first second to the last one, always forward
    assert.ok(cues.every((c, i) => c.end > c.start && (i === 0 || c.start >= cues[i - 1].start)));
    // the translations the voice is recorded from: the same number of sentences, none of them twisted
    const cacheFile = path.join(dir, 'data', 'lang-versions', doc.id, 'en.json');
    const kept = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const sentences: string[] = Object.values(kept.sentences);
    assert.ok(sentences.includes('Every story leaves a trace.') && sentences.includes('Here, we follow its trail.'));
    for (const s of sentences) assert.doesNotMatch(s, TWISTED);
    // asked for it word for word, too
    assert.ok(prompts[0].includes(`write exactly "${EN}"`));

    await run('en', 'voice');
    assert.ok(spoken.length > 0);
    for (const s of spoken) assert.doesNotMatch(s, TWISTED);
    assert.match(spoken.join(' ').replace(/\s+/g, ' '), /Every story leaves a trace\. Here, we follow its trail\./);

    await run('en', 'seo');
    const seo = (await row('en')).seo;
    assert.ok(String(seo.description).includes('FREE Una noche de abril.'));
    assert.ok(String(seo.description).includes(EN));
    assert.equal((await row('en')).sloganWarning, '');

    // Another language: what Gemini is asked says nothing of the slogan, and what it answers stays as it comes
    const before = prompts.length;
    await run('fr', 'srt');
    assert.ok(prompts.length > before);
    for (const p of prompts.slice(before)) assert.doesNotMatch(p, /slogan/i);
    const french: string[] = Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'lang-versions', doc.id, 'fr.json'), 'utf8')).sentences);
    assert.ok(french.includes('Every story leaves a mark,'));
    assert.equal((await row('fr')).sloganWarning, '');

    // A track already made with the free version: told, with the words it says, and no file is touched
    const twisted = fs.readFileSync(srtFile, 'utf8').split('leaves a trace').join('leaves a mark').split('its trail').join('its traces');
    fs.writeFileSync(srtFile, twisted);
    const cacheBefore = fs.readFileSync(cacheFile, 'utf8');
    const warned = (await row('en')).sloganWarning;
    assert.match(warned, /los subtítulos en inglés/);
    assert.match(warned, /«Every story leaves a mark\. Here, we follow its traces»/);
    assert.ok(warned.includes(EN));
    assert.equal(handlers.savedTrackSloganWarning(doc, 'en'), warned);
    assert.equal(fs.readFileSync(srtFile, 'utf8'), twisted);
    assert.equal(fs.readFileSync(cacheFile, 'utf8'), cacheBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('eslogan: el aviso de una pista guardada dice qué frase lleva, y un eslogan bien dicho no avisa', () => {
  const w = sloganWarning({ lang: 'en', voice: 'Every story leaves a mark; here, we follow its trail. The end. Every story leaves a mark, and here we follow its traces.' });
  assert.match(w, /la voz en inglés/);
  assert.match(w, /«Every story leaves a mark; here, we follow its trail» y «Every story leaves a mark, and here we follow its traces»/);
  assert.equal(sloganWarning({ lang: 'en', voice: `The ship sails. ${EN} The end.`, subtitles: 'Every story leaves a trace.\nHere we follow its trail.' }), '');
  assert.equal(sloganWarning({ lang: 'es', voice: ES, subtitles: ES }), '');
  assert.match(sloganWarning({ lang: 'es', subtitles: 'Cada historia deja una huella. Aquí, seguimos su rastro.' }), /«Cada historia deja una huella\. Aquí, seguimos su rastro»/);
  // half of it, or none at all
  assert.match(sloganWarning({ lang: 'en', subtitles: 'The ship sails. Every story leaves a trace. The end.' }), /no aparece entero/);
  assert.match(sloganWarning({ lang: 'en', subtitles: 'The ship sails. The end.' }), /no aparece entero/);
  assert.equal(sloganWarning({ lang: 'en', subtitles: 'The ship sails. The end.', expected: false }), '');
  assert.equal(sloganWarning({ lang: 'en' }), '');
  assert.deepEqual(checkSloganText(EN, 'en'), { ok: true, says: [], missing: false });
});

test('eslogan: lo que el reconocedor oye mal no es un aviso; un «mark» claro sí', () => {
  const heard = (s: string, lang: 'en' | 'es' = 'en') => heardSloganProblem(s.split(' '), lang);
  // said right, written wrong by the recogniser
  for (const ok of [
    'every story leaves a trace here we follow its trail',
    'every story leaves a trail so here we follow its trail',
    "every story leaves a trace here we follow it's true",
    'every story leaves a trace here are we follow its trail',
    "every story leaves a trace here we trace it's trail",
    '',
  ]) {
    assert.equal(heard(ok), '', ok);
  }
  assert.equal(heard('cada historia deja una huella aquí seguimos su rastros', 'es'), '');
  assert.equal(heard('and every story leaves a mark huh here we follow its trail'), 'every story leaves a mark');
  assert.equal(heard("every story leaves a trail so here we follow it's tracks"), 'here we follow its tracks');
  assert.equal(heard('cada historia deja una marca aquí seguimos sus rastros', 'es'), 'cada historia deja una marca');
  const w = sloganWarning({ lang: 'en', voice: EN, heard: 'every story leaves a mark here we follow its trail'.split(' ') });
  assert.match(w, /se oye «every story leaves a mark»/);
});

test('eslogan: al exportar se avisa de lo que llevan los subtítulos, sin parar nada', async () => {
  const { exportSloganNote } = await import('../server/exportSlogan');
  const srtOf = (...t: string[]) => t.map((x, i) => cue(i + 1, i * 5, i * 5 + 4, x)).join('\n');
  const story = 'The ship was in the harbour with all of the people that had come to see it on the day of the trip.';
  const base = { docLang: 'es' as const, docSlogan: ES, docScript: `Un barco. ${ES}` };
  // the English track of a Spanish documentary (the Titanic's 4K)
  assert.match(exportSloganNote({ ...base, srt: srtOf(story, 'Every story leaves a mark.', 'Here, we follow its traces.') }), /en inglés: dice «Every story leaves a mark/);
  assert.equal(exportSloganNote({ ...base, srt: srtOf(story, 'Every story leaves a trace.', 'Here, we follow its trail.') }), '');
  // another voice and no subtitles: what the saved track says, or that it could not be checked
  assert.match(exportSloganNote({ ...base, srt: '', otherVoice: true }), /no se pudo comprobar/);
  assert.match(exportSloganNote({ ...base, srt: '', otherVoice: true, savedTrack: (l) => `pista ${l}` }), /pista en$/);
  assert.equal(exportSloganNote({ ...base, srt: '' }), '');
  // a slogan the producer wrote for this one documentary, or a script without it
  assert.equal(exportSloganNote({ ...base, docSlogan: 'El mar no olvida.', srt: srtOf(story) }), '');
  assert.equal(exportSloganNote({ ...base, docScript: 'Un barco.', srt: srtOf(story) }), '');
});

test('eslogan: la placa sale del oficial de su idioma, no de lo que traiga el gráfico', async () => {
  assert.equal(officialSloganOnCard('Every story leaves a mark. Here, we follow its traces.'), EN);
  assert.equal(officialSloganOnCard('EVERY STORY LEAVES A MARK. HERE, WE FOLLOW ITS TRACES'), 'EVERY STORY LEAVES A TRACE. HERE, WE FOLLOW ITS TRAIL');
  assert.equal(officialSloganOnCard('Cada historia deja una marca. Aquí seguimos su rastro.'), ES);
  assert.equal(officialSloganOnCard('TRACES OF HUMANITY'), 'TRACES OF HUMANITY');
  assert.equal(officialSloganOnCard('Aquí seguimos sus pasos'), 'Aquí seguimos sus pasos');

  const { layoutDateCard, layoutThesisCard, layoutQuoteCard, layoutStamp } = await import('../src/utils/docGraphics');
  const measure: any = (t: string, _f: string, px: number) => t.length * px * 0.5;
  const said = (rows: Array<{ text: string }>) => rows.map((r) => r.text).join(' ');
  const card: any = { id: 'tit_en_outro_01', kind: 'date_card', startSec: 100, durationSec: 6, line1: 'TRACES OF HUMANITY', line2: 'Every story leaves a mark. Here, we follow its traces.' };
  for (const [w, h] of [[924, 520], [292, 520]]) {
    assert.equal(said(layoutDateCard(card, w, h, measure).rows), `TRACES OF HUMANITY ${EN.toUpperCase()}`);
    assert.ok(said(layoutThesisCard({ ...card, kind: 'thesis_card', oldText: 'x', newText: 'Every story leaves a mark' } as any, w, h, measure).newRows).includes('LEAVES A TRACE'));
    assert.ok(said(layoutQuoteCard({ ...card, kind: 'quote_card', quote: 'Every story leaves a mark. Here, we follow its traces.' } as any, w, h, measure).quoteRows).includes(EN));
    assert.equal(layoutStamp({ ...card, kind: 'stamp', text: 'Every story leaves a mark' } as any, w, h, measure).text, 'EVERY STORY LEAVES A TRACE');
  }
  // the graphic itself is not rewritten
  assert.match(card.line2, /leaves a mark/);

  // and the exporter's painter, which draws the same layout
  const { buildDocGraphicsAssEvents } = await import('../server/docGraphicsAss');
  const events = buildDocGraphicsAssEvents({ graphics: [card], aspect: '16:9', outW: 1920, outH: 1080, fontsDir: path.resolve('data/fonts') } as any);
  const drawn = JSON.stringify(events).replace(/\{[^{}]*\}/g, '').toUpperCase();
  assert.ok(events.length > 0);
  assert.match(drawn, /LEAVES A TRACE/);
  assert.doesNotMatch(drawn, /MARK|ITS TRACES/);
});

test('eslogan: las revisiones con Gemini llevan el nombre del canal y el eslogan del idioma', async () => {
  const { chunkPrompt, wholeTextPrompt, chunkContext, graphicScreenText } = await import('../server/docReviewGemini');
  const { shortPrompt } = await import('../server/shortReview');
  const segments: any[] = [{ copyStart: 0, copyEnd: 60, docStart: 0, clipNumber: 1, kind: 'clip' }];
  const chunk: any = { index: 0, copyStart: 0, copyEnd: 60, segments };
  const input = (text: string): any => ({ docId: 'd', title: 'Titanic', copyFile: '', segments, voice: [{ t0: 1, t1: 9, text }], clipAsks: {}, screenTexts: [], copySec: 60 });
  const en = chunkPrompt(chunkContext(input(`The ship was in the harbour with all of the people that had come to see it. ${EN}`), chunk, 1));
  assert.ok(en.includes(channelReviewRule('en')));
  assert.ok(en.includes('Huellas de la Humanidad') && en.includes('Traces of Humanity') && en.includes(EN));
  assert.ok(!en.split('LO QUE DICE LA VOZ')[0].includes(ES));
  const es = chunkPrompt(chunkContext(input('El barco estaba en el puerto con toda la gente que había venido a ver la salida de la nave.'), chunk, 1));
  assert.ok(es.includes(ES) && !es.includes(EN));
  assert.ok(/fallo grave/.test(es));
  // the answer's format is the same
  for (const line of ['DESCRIPCIÓN', 'HALLAZGOS', 'Termina con la línea: FIN DEL INFORME']) assert.ok(es.includes(line));
  const whole = wholeTextPrompt({ title: 'Titanic', pieces: [], voice: [{ t0: 0, t1: 5, text: 'x' }] });
  assert.ok(whole.includes(EN) && whole.includes(ES));
  // the card Gemini is told to read is the one that is painted
  assert.equal(graphicScreenText({ kind: 'date_card', line1: 'TRACES OF HUMANITY', line2: 'Every story leaves a mark. Here, we follow its traces.' }).includes(EN), true);
  const viral = shortPrompt('viral', { CHANNEL_NAME: 'Huellas de la Humanidad', LANG_NAME: 'English', LANG_CODE: 'EN' } as any);
  assert.ok(viral.includes(channelReviewRule('en')) && !viral.includes(ES));
  assert.ok(shortPrompt('epic', { LANG_CODE: 'ES' } as any).includes(channelReviewRule('es')));
});

test('eslogan: los textos de los pedidos a Gemini son los de siempre', async () => {
  const { buildStagePromptText } = await import('../src/utils/cloudSync');
  const { MASTER_TEMPLATE_EN } = await import('../src/utils/masterTemplateEn');
  const doc = (over: any = {}): any => ({ id: 'doc-1797000000000-aaaa', title: 'Prueba', topic: 'Tema', targetDurationSeconds: 600, clips: [], promptConfig: {}, voiceoverScript: '', ...over });
  const script = 'Año 1885, Santander. Una premisa. [pausa: 2s] '.repeat(30);
  const stage4 = buildStagePromptText(4 as any, doc());
  assert.ok(stage4.includes('dale like a este video, compártelo y suscríbete. Cada historia deja una huella. Aquí seguimos sus rastros."'));
  assert.ok(stage4.includes('ending with the exact slogan: "Cada historia deja una huella. Aquí seguimos sus rastros."'));
  assert.ok(buildStagePromptText(11 as any, doc()).includes('Verbatim Spanish Slogan: Cada historia deja una huella. Aquí seguimos sus rastros.'));
  // the English documentary's order is made from that same text (promptLanguage.ts looks for it word for word)
  const english = buildStagePromptText(4 as any, doc({ primaryLanguage: 'en' }));
  assert.ok(english.includes(EN) && !english.includes('Cada historia deja una huella'));
  assert.equal(MASTER_TEMPLATE_EN.split(ES).length - 1, 2);
  for (const t of [stage4, english, MASTER_TEMPLATE_EN, buildStagePromptText(4 as any, doc({ voiceoverScript: script })), buildStagePromptText(11 as any, doc())]) {
    assert.ok(!t.includes('CHANNEL_SLOGAN') && !t.includes('undefined.'));
  }
});
