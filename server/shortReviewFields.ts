// What the server keeps about a finished viral clip or trailer, as the fields of its question
// (server/shortReviewPrompts.ts, 12/25/2026). Only what describes the piece as it was mounted is given: the saved list
// of a viral clip can be edited after its video was made, and nothing records what it was mounted with, so every field
// is checked against the video's own name, language and length, and one that cannot be told for sure is left out (its
// line goes with it; nothing is invented). Left out for now, always: the list of graphics of a viral clip, which is
// worked out by the page when it mounts and saved nowhere.
import fs from 'node:fs';
import path from 'node:path';
import { CHANNEL_NAME as CHANNEL_NAMES } from '../src/utils/docLanguage';
import { resolveViralOriginalTitle } from './shortOriginals';
import type { QuestionFields } from './shortReviewPrompts';

/** Antigravity's four questions, and «trailer»: the epic one adapted to a template with no question of its own (mystery). */
export type ShortQuestion = 'viral' | 'epic' | 'pov' | 'timeline' | 'trailer' | 'pov_contemplative';
type Lang = 'es' | 'en';

/** The channel's name on screen: the same in every language (server/langVersions.ts never translates it). */
export const CHANNEL_NAME = CHANNEL_NAMES.es;
const LANG_NAME: Record<Lang, string> = { es: 'Spanish', en: 'English' };

export interface QuestionFor {
  question: ShortQuestion;
  fields: QuestionFields;
  /** the piece's title in the language it was mounted in ('' = unknown) */
  title: string;
}

export interface ShortFieldsDeps {
  /** data/viral-clips */
  viralDir: string;
  /** the documentary's title ('' when unknown) */
  docTitleOf?: (docId: string) => string;
  /** a title as it is drawn on screen (numbers in words): viralOnScreenNumbers in server.ts */
  onScreenTitle?: (text: string, lang: Lang) => string;
}

const readJson = (file: string): any => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const clean = (v: unknown, max = 400) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : NaN);
/** «0:07» for a list of what is seen and heard, from the piece's own 0:00. */
const at = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The way the exporter turns a title into a file name (server.ts, «File name: Video_##_Viral_Clip_##_…»). */
export function fileSlug(text: unknown): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** The language a viral clip's video was mounted in, told by the on-screen title its file is named after ('' = it
 * cannot be told: both titles or neither are in the name). `clip.lang` alone is not enough: it is the language chosen
 * now, and a clip mounted before can be in the other one. */
export function viralLangFromFile(clip: any, fileName: string): Lang | '' {
  const name = fileSlug(String(fileName || '').replace(/\.mp4$/i, '')).toLowerCase();
  const hit = (lang: Lang) => {
    const slug = fileSlug(clip?.textsByLang?.[lang]?.hookBannerText).toLowerCase();
    return slug.length >= 8 && name.includes(slug.slice(0, 40));
  };
  const es = hit('es');
  const en = hit('en');
  return es === en ? '' : es ? 'es' : 'en';
}

const WORDS_EN = new Set('the and of to in was with that for on as by at from were his their this had not but they'.split(' '));
const WORDS_ES = new Set('el la los las de del y en que con por para un una se su al fue como sus pero no'.split(' '));
/** The language of a text, by its commonest small words ('' = not clear). */
export function guessLang(words: string[]): Lang | '' {
  let en = 0;
  let es = 0;
  for (const w of words) {
    const t = String(w || '').toLowerCase().replace(/[^a-záéíóúñü]/g, '');
    if (WORDS_EN.has(t)) en++;
    if (WORDS_ES.has(t)) es++;
  }
  if (en + es < 4) return '';
  return en > es * 1.5 ? 'en' : es > en * 1.5 ? 'es' : '';
}

/** The fields of a viral clip («vc-…»). `lang` is the language its video is in. */
export function viralQuestionFields(deps: ShortFieldsDeps, piece: { id: string; docId: string; lang: Lang; file: string }): QuestionFor {
  const lang = piece.lang;
  const fields: QuestionFields = { CHANNEL_NAME, LANG_NAME: LANG_NAME[lang], LANG_CODE: lang.toUpperCase() };
  const saved = readJson(path.join(deps.viralDir, 'saved', `${piece.docId}.json`));
  const clip = Array.isArray(saved?.clips) ? saved.clips.find((c: any) => c && String(c.id) === piece.id) : null;
  const master = readJson(path.join(deps.viralDir, 'masters', `${piece.docId}_9x16_receta.json`))?.body;
  const docTitle = clean(deps.docTitleOf?.(piece.docId) || master?.docTitle, 160);
  if (docTitle) fields.DOC_TITLE = docTitle;
  const fileName = path.basename(piece.file);
  const n = fileName.match(/(?:^|_)Viral_Clip_0*(\d+)_/i);
  if (n) fields.CLIP_NUMBER = n[1];

  // 0-repetition original viral recipe (`data/viral-clips/originals/<docId>/<clipId>.json`):
  // when the video being reviewed is the mounted original video built from this recipe version,
  // use the original recipe's title + script (never the legacy 1:1 documentary excerpt/title!).
  const original = readJson(path.join(deps.viralDir, 'originals', piece.docId, `${piece.id}.json`));
  const origVideoFile = original?.video?.fileName ? path.basename(String(original.video.fileName)) : '';
  const origMatchesFile = Boolean(origVideoFile && origVideoFile === fileName);
  const origRecipeAt = Number(original?.video?.recipeAt || 0);
  const origSavedAt = Number(original?.at || 0);
  const origMatchesVersion = !origRecipeAt || !origSavedAt || origRecipeAt === origSavedAt;
  if (origMatchesFile && origMatchesVersion && original?.recipe && typeof original.recipe === 'object') {
    const rec = original.recipe;
    const origTitle = clean(
      original.video?.title || resolveViralOriginalTitle(rec as any, lang),
      200
    );
    if (origTitle) {
      fields.HOOK_BANNER_TITLE = deps.onScreenTitle ? clean(deps.onScreenTitle(origTitle, lang), 200) || origTitle : origTitle;
    }
    const lines = Array.isArray(rec.lines) ? rec.lines : [];
    const said = lines
      .map((l: any) => String(lang === 'en' ? l?.en?.text || '' : l?.text || '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (said && said.length <= 4000) {
      fields.EXPECTED_TRANSCRIPT = said;
      fields.LAST_WORDS = said.split(/\s+/).slice(-5).join(' ');
    }
    return { question: 'viral', fields, title: origTitle };
  }

  if (!clip) return { question: 'viral', fields, title: '' };

  const texts = clip.textsByLang?.[lang] || {};
  const savedLang: Lang = clip.lang === 'en' ? 'en' : 'es';
  const banner = clean(texts.hookBannerText || (savedLang === lang ? clip.hookBannerText : ''), 200);
  if (banner) fields.HOOK_BANNER_TITLE = deps.onScreenTitle ? clean(deps.onScreenTitle(banner, lang), 200) || banner : banner;
  const title = clean(texts.title || (savedLang === lang ? clip.title : ''), 200);

  // What the voice says: the saved words inside the stretches that are played, and only when they are in the video's
  // language (a clip mounted in one language and chosen later in the other keeps the other's words)
  const words: Array<{ word: string; start: number; end: number }> = Array.isArray(clip.words)
    ? clip.words.filter((w: any) => w && String(w.word || '').trim() && Number.isFinite(Number(w.start)) && Number.isFinite(Number(w.end)))
    : [];
  const start = num(clip.startSec);
  const end = num(clip.endSec);
  const stretches: Array<[number, number]> =
    Array.isArray(clip.segments) && clip.segments.length
      ? clip.segments.map((g: any) => [num(g?.startSec), num(g?.endSec)] as [number, number]).filter(([a, b]: [number, number]) => b > a)
      : end > start
        ? [[start, end]]
        : [];
  const heard = words.filter((w) => stretches.some(([a, b]) => Number(w.start) >= a - 0.05 && Number(w.end) <= b + 0.05));
  if (heard.length >= 5 && guessLang(heard.map((w) => w.word)) === lang) {
    const text = heard.map((w) => String(w.word).trim()).join(' ');
    if (text.length <= 4000) {
      fields.EXPECTED_TRANSCRIPT = text;
      fields.LAST_WORDS = heard.slice(-5).map((w) => String(w.word).trim()).join(' ');
    }
    // The documentary's own clock, only for one stretch whose words begin and end where it does
    const one = stretches.length === 1;
    if (one && Math.abs(Number(heard[0].start) - stretches[0][0]) <= 3 && Math.abs(Number(heard[heard.length - 1].end) - stretches[0][1]) <= 3) {
      fields.START_SEC = stretches[0][0].toFixed(1);
      fields.END_SEC = stretches[0][1].toFixed(1);
      // Its music: the documentary's songs that sound in that stretch (none when the stretch falls between two songs:
      // the montage may fill that gap, and nothing says with what)
      const songs = (Array.isArray(master?.musicTracks) ? master.musicTracks : [])
        .map((t: any) => ({ n: num(t?.trackNumber), title: clean(t?.title, 80), a: num(t?.startSec), b: num(t?.startSec) + num(t?.durationSec) }))
        .filter((t: any) => t.b > t.a && Math.min(t.b, stretches[0][1]) - Math.max(t.a, stretches[0][0]) >= 1);
      const covered = songs.reduce((sum: number, t: any) => sum + Math.min(t.b, stretches[0][1]) - Math.max(t.a, stretches[0][0]), 0);
      if (songs.length && covered >= (stretches[0][1] - stretches[0][0]) * 0.9) {
        fields.MUSIC_TRACK_INFO = songs.map((t: any) => `pista ${Number.isFinite(t.n) ? t.n : '?'} del documental${t.title ? ` «${t.title}»` : ''}`).join(' y ');
      }
    }
  }
  return { question: 'viral', fields, title };
}

/** The fields of a trailer (its folder in data/viral-clips/trailers/): everything comes from trailer.json, which is
 * written when it is mounted and carries the recipe it was mounted with (receta.json is the next montage's). */
export function trailerQuestionFields(deps: ShortFieldsDeps, piece: { id: string; docId: string; lang: Lang; file: string }): QuestionFor {
  const lang = piece.lang;
  const fields: QuestionFields = { CHANNEL_NAME, LANG_NAME: LANG_NAME[lang], LANG_CODE: lang.toUpperCase() };
  const dir = path.join(deps.viralDir, 'trailers', piece.id);
  const state = readJson(path.join(dir, 'trailer.json')) || {};
  const recipe = state.recipe && typeof state.recipe === 'object' ? state.recipe : {};
  const template = String(state.template || recipe.template || 'epic').toLowerCase();
  const question: ShortQuestion = template === 'pov' ? 'pov' : template === 'epic' ? 'epic' : template === 'timeline' ? 'timeline' : 'trailer';
  const master = readJson(path.join(deps.viralDir, 'masters', `${piece.docId}_9x16_receta.json`))?.body;
  const docTitle = clean(deps.docTitleOf?.(piece.docId) || master?.docTitle, 160);
  if (docTitle) fields.DOC_TITLE = docTitle;
  const slot = Number(state.slot) || Number((piece.id.match(/_(\d+)$/) || [])[1]) || 1;
  fields.SLOT = String(slot);
  const mountedLang: Lang = state.lang === 'en' ? 'en' : 'es';
  // (the mounted title is in the mounted language; in the other one only the recipe's own title is known)
  const title = clean((mountedLang === lang ? state.mountedTitle : '') || (lang === 'en' ? recipe.titleEn : recipe.title), 200);
  if (title) fields.TRAILER_TITLE = title;
  const song = clean(state.music, 160);
  if (/\.(mp3|m4a|wav|aac|flac)$/i.test(song)) fields.SONG_FILENAME = song;
  if (mountedLang !== lang) return { question, fields, title };

  const timeline = state.timeline && typeof state.timeline === 'object' ? state.timeline : {};
  const segments: any[] = Array.isArray(timeline.segments) ? timeline.segments : [];
  const voice: any[] = Array.isArray(timeline.voice) ? timeline.voice : [];
  const lines: any[] = Array.isArray(recipe.lines) ? recipe.lines : [];
  const lineText = (i: number) => clean(lang === 'en' ? lines[i]?.en?.text : lines[i]?.text, 400);
  // (since 12/20/2026 the closing line is shown, not said: its place in the voice is a silence of exactly 2.6 s)
  const spoken = voice
    .map((v) => ({ i: Number(v?.line), t: num(v?.startSec), d: num(v?.durSec) }))
    .filter((v, k, all) => Number.isInteger(v.i) && Number.isFinite(v.t) && lineText(v.i) && !(k === all.length - 1 && v.d === 2.6));
  const cards = segments
    .filter((g) => g && g.type === 'black' && clean(g.text))
    .map((g) => ({ t: num(g.startSec), text: clean(g.text, 120) }))
    .filter((c) => Number.isFinite(c.t));
  if (cards.length) fields.EXPECTED_CARDS_INLINE = cards.map((c) => `«${c.text}»`).join(', ');

  if (question === 'pov') {
    const shots: any[] = Array.isArray(recipe.pov?.shots) ? recipe.pov.shots : [];
    const scenes = segments
      .filter((g) => g && g.type === 'shot' && Number.isFinite(num(g.startSec)))
      .map((g) => ({ n: Number(g.clip), a: num(g.startSec), b: num(g.startSec) + (num(g.durSec) || 0) }));
    const rows = scenes.map((sc) => {
      const seen = clean(shots.find((x) => Number(x?.n) === sc.n)?.image, 230);
      const said = spoken.filter((v) => v.t >= sc.a - 0.01 && v.t < sc.b - 0.01).map((v) => `*"${lineText(v.i)}"*`);
      return `- **[${at(sc.a)}–${at(sc.b)}] Toma ${sc.n}**${seen ? `: ${seen}` : ''}${said.length ? ` — Voz: ${said.join(' ')}` : ''}`;
    });
    const who = clean(lang === 'en' ? recipe.pov?.personEn || recipe.pov?.person : recipe.pov?.person, 120);
    const head = [who ? `Personaje: ${who}` : '', clean(recipe.pov?.place, 80) ? `lugar: ${clean(recipe.pov?.place, 80)}` : '', clean(recipe.pov?.year, 20) ? `año: ${clean(recipe.pov?.year, 20)}` : '']
      .filter(Boolean)
      .join('; ');
    if (rows.length) fields.EXPECTED_POV_SCENES_AND_LINES = [head ? `- ${head}.` : '', ...rows].filter(Boolean).join('\n');
  } else if (question === 'timeline') {
    // The years as they are drawn: the dated lines, the quick run up to the climax's year and today or the epilogue.
    // They are kept in Spanish; an English trailer draws each one's English label when it has one (dates with
    // months, days or times), and otherwise «TODAY» for «HOY» and «480 BC» for «480 a. C.», as the montage does.
    const years: any[] = Array.isArray(timeline.years) ? timeline.years : [];
    const isToday = (text: unknown) => /^hoy$/i.test(clean(text, 20));
    const shown = (text: unknown, textEn?: unknown) => {
      const es = clean(text, 20);
      if (lang !== 'en') return es;
      return clean(textEn, 20) || es.replace(/^HOY$/i, 'TODAY').replace(/\s*A\.\s*C\.$/i, ' BC');
    };
    const big = years.filter((y) => y && (y.kind === 'mark' || y.kind === 'freeze') && clean(y.text, 20));
    const run = years.some((y) => y && y.kind === 'step');
    if (big.length) {
      const items = big.map((y) => `${y.kind === 'freeze' && run ? 'contador rápido hasta ' : ''}\`${shown(y.text, y.textEn)}\``);
      fields.EXPECTED_YEARS_INLINE = items.length > 2 ? `${items.slice(0, -1).join(', ')}, y ${items[items.length - 1]}` : items.join(' y ');
      const climax = big.find((y) => y.kind === 'freeze');
      if (climax) fields.CLIMAX_YEAR = shown(climax.text, climax.textEn);
      if (big.some((y) => isToday(y.text))) {
        fields.TODAY_WORD = lang === 'en' ? 'TODAY' : 'HOY';
        fields.OTHER_TODAY_WORD = lang === 'en' ? 'HOY' : 'TODAY';
      }
    }
    // Each spoken line under its year, written as it is drawn: the dated lines and the big years go in the same order
    // (a closing line that is still said, in a trailer mounted before 12/20, has no year)
    const dated = lines.map((l, i) => ({ i, year: clean(l?.year, 20) })).filter((x) => x.year);
    const label = new Map<number, string>();
    dated.forEach((x, k) => label.set(x.i, dated.length === big.length ? shown(big[k].text, big[k].textEn) : shown(x.year)));
    if (spoken.length) fields.EXPECTED_TIMELINE_LINES = spoken.map((v, k) => `${k + 1}. **[${label.get(v.i) || 'cierre'}]**: *"${lineText(v.i)}"*`).join('\n');
  } else {
    const rows = [
      ...spoken.map((v) => ({ t: v.t, row: `- **[${at(v.t)}] Voz**: *"${lineText(v.i)}"*` })),
      ...cards.map((c) => ({ t: c.t, row: `- **[${at(c.t)}] Tarjeta negra**: \`${c.text}\`` })),
    ].sort((x, y) => x.t - y.t);
    if (spoken.length) fields.EXPECTED_LINES_AND_CARDS_LIST = rows.map((r) => r.row).join('\n');
  }
  return { question, fields, title };
}

/** The question of a piece and its fields. */
export function questionFieldsFor(deps: ShortFieldsDeps, piece: { kind: 'viral' | 'trailer'; id: string; docId: string; lang: Lang; file: string }): QuestionFor {
  return piece.kind === 'viral' ? viralQuestionFields(deps, piece) : trailerQuestionFields(deps, piece);
}
