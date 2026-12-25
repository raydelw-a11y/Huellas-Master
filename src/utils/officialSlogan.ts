// The channel's official slogan, word for word, wherever it is said or shown (12/25/2026). The Titanic in English went
// out with «Every story leaves a mark… its traces» in the voice (twice) and in its closing card: the Spanish script was
// right and Gemini translated the slogan freely. The text itself lives in docLanguage.ts (CHANNEL_SLOGAN); here, how a
// free version of it is recognised and put right, and how a voice or subtitles already made are checked.
// Shared by the page and the server; only Spanish and English have an official slogan.
import { CHANNEL_NAME, CHANNEL_SLOGAN, type DocPrimaryLanguage } from './docLanguage';

export type SloganLang = DocPrimaryLanguage;

/** 'es' / 'en' for a language with an official slogan, null for any other. */
export function sloganLangOf(code: unknown): SloganLang | null {
  const c = String(code || '').trim().toLowerCase();
  return c === 'es' || c === 'en' ? c : null;
}

/** A slogan the producer wrote by hand for one documentary (not the channel's): it is kept as it is. */
export function isCustomSlogan(slogan: unknown): boolean {
  const own = String(slogan || '').trim();
  return own !== '' && !hasSlogan(own);
}

/** The slogan's two sentences, each with its full stop. */
export function sloganHalves(lang: SloganLang): [string, string] {
  const whole = CHANNEL_SLOGAN[lang];
  const cut = whole.indexOf('. ') + 1;
  return [whole.slice(0, cut), whole.slice(cut + 1)];
}

// What free versions really say (the 22 English dubs made until 12/25/2026): «leaves a mark / a footprint», «each story»,
// «follow its tracks / traces / footsteps», «follow their tracks», «trace its trail», the two halves joined by «;», «,»
// or «and», and each half as a sentence of its own.
const FIRST: Record<SloganLang, string> = {
  en:
    '(?:(?:every|each)\\s+(?:single\\s+)?story\\s+(?:always\\s+)?leaves|(?:all|the)\\s+stories\\s+leave)\\s+(?:behind\\s+)?' +
    '(?:(?:an?|its|their|the)\\s+)?(?:own\\s+)?(?:traces?|marks?|footprints?|trails?|tracks?|imprints?|prints?|footmarks?|impressions?)(?:\\s+behind)?',
  es:
    '(?:(?:cada|toda)\\s+historia\\s+(?:siempre\\s+)?deja|todas\\s+las\\s+historias\\s+dejan)\\s+' +
    '(?:(?:una|un|su|sus|la)\\s+)?(?:propia\\s+)?(?:huellas?|marcas?|rastros?|estelas?)',
};
const SECOND: Record<SloganLang, string> = {
  en:
    "(?:(?:and|so)\\s+)?here\\s*,?\\s+we(?:\\s+will|['’]ll)?\\s+(?:follow|trace|track|retrace|pursue)\\s+(?:(?:its|it['’]s|their|the|those|these)\\s+)?" +
    '(?:traces?|marks?|footprints?|footsteps?|steps?|trails?|tracks?|prints?|paths?)',
  es:
    '(?:y\\s+)?aqu[ií]\\s*,?\\s+(?:les?\\s+)?(?:seguimos|seguiremos|rastreamos)\\s+(?:(?:su|sus|el|los|la|las)\\s+)?' +
    '(?:rastros?|huellas?|pasos|pistas?|marcas?)',
};
// By itself, the second half is only the slogan with a noun of its own family: «Aquí seguimos sus pasos» is a sentence
const SECOND_ALONE: Record<SloganLang, RegExp> = { en: /(?:trace|track|trail|footprint)s?$/i, es: /(?:rastro|huella)s?$/i };
const BETWEEN = '(?:\\s*[.,;:!?…—–-]+)*\\s+';
// «Every story leaves a mark» followed by more words of its own sentence is not the slogan
const FIRST_END = '(?=\\s*(?:[.!?…"»”’)\\]]|\\n|$)|\\s*[,;:—–-]\\s*(?:\\n|$))';
const SECOND_END = '(?=\\s*(?:[.,;:!?…—–"»”’)\\]]|\\n|$))';

/** 1 = what goes before, 2 + 3 = both halves together, 4 = the first alone, 5 = the second alone. */
const sloganRegExp = (lang: SloganLang) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])(?:(${FIRST[lang]})${BETWEEN}(${SECOND[lang]})${SECOND_END}|(${FIRST[lang]})${FIRST_END}|(${SECOND[lang]})${SECOND_END})`, 'giu');
// (made once: the cards are laid out again and again while the video plays)
const SLOGAN_RE: Record<SloganLang, RegExp> = { es: sloganRegExp('es'), en: sloganRegExp('en') };

type SloganPart = 'whole' | 'first' | 'second';
const partOf = (m: RegExpExecArray): SloganPart => (m[2] ? 'whole' : m[4] ? 'first' : 'second');
const officialPart = (part: SloganPart, lang: SloganLang): string =>
  part === 'whole' ? CHANNEL_SLOGAN[lang] : sloganHalves(lang)[part === 'first' ? 0 : 1];

/** Lower case, no accents, no punctuation: the words alone. */
const plainWords = (text: string): string =>
  String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();

interface SloganHit {
  part: SloganPart;
  /** the words as they are written */
  text: string;
  start: number;
  end: number;
  lang: SloganLang;
}

function sloganHits(text: string, langs: readonly SloganLang[] = ['en', 'es']): SloganHit[] {
  const out: SloganHit[] = [];
  for (const lang of langs) {
    const re = SLOGAN_RE[lang];
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const start = m.index + m[1].length;
      const end = m.index + m[0].length;
      const words = text.slice(start, end);
      if (partOf(m) !== 'second' || SECOND_ALONE[lang].test(words)) out.push({ part: partOf(m), text: words, start, end, lang });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Each slogan of the text (free version or not) replaced by the official one of `to` (its own language by default). */
function replaceSlogans(text: string, langs: readonly SloganLang[], to?: SloganLang, card = false): string {
  let out = '';
  let from = 0;
  for (const h of sloganHits(text, langs)) {
    if (h.start < from) continue;
    const before = out + text.slice(from, h.start);
    let official = officialPart(h.part, to || h.lang).replace(/\.$/, '');
    if (h.text === h.text.toLocaleUpperCase() && h.text !== h.text.toLocaleLowerCase()) official = official.toLocaleUpperCase('es-ES');
    // (in the middle of a sentence, «…that every story leaves a trace», the words are the same and the capital goes)
    else if (/[\p{L}\p{N},%]\s*$/u.test(before)) official = official[0].toLocaleLowerCase('es-ES') + official.slice(1);
    // Its full stop, except on a card written without one, or when the sentence goes on after it
    const after = /^\s*([.!?…]+|[,;:—–-](?=\s*(?:\n|$)))/.exec(text.slice(h.end));
    const goesOn = /^\s*[,;:—–]/.test(text.slice(h.end)) && !after;
    out = before + official + (goesOn || (card && !after) ? '' : '.');
    from = h.end + (after ? after[0].length : 0);
  }
  return out + text.slice(from);
}

/**
 * A text of the screen (a closing card, a date card, a stamp): a line that is the slogan, however it was written, is
 * painted with the official words of its own language. Any other text comes back as it is.
 */
export function officialSloganOnCard(text: string): string {
  const t = String(text || '');
  return t ? replaceSlogans(t, ['en', 'es'], undefined, true) : t;
}

/** The text has the slogan, or one half of it, in either language and in any of its versions. */
export const hasSlogan = (text: string): boolean => sloganHits(String(text || '')).length > 0;

const nothingElse = (text: string, hits: SloganHit[]): boolean => {
  let rest = '';
  let from = 0;
  for (const h of hits) {
    rest += `${text.slice(from, h.start)} `;
    from = h.end;
  }
  return hits.length > 0 && /^(?:\s|y|and)*$/.test(plainWords(rest + text.slice(from)));
};
/** The text says the slogan (or one half of it) and nothing else. */
export const isOnlySlogan = (text: string): boolean => nothingElse(String(text || ''), sloganHits(String(text || '')));

/**
 * The translation of one line with the official slogan of its language where the original has the slogan.
 * `placed` is false when the original has it and the translation has nothing that looks like it (nothing is changed).
 */
export function officialSloganTranslation(source: string, translated: string, lang: SloganLang): { text: string; placed: boolean } {
  const src = String(source || '');
  const text = String(translated || '');
  // (an original line is taken for the slogan's second half only with its own noun: a story may follow real footprints)
  const inSource = sloganHits(src).filter((h) => h.part !== 'second' || !/(?:huella|footprint)s?$/i.test(h.text));
  if (inSource.length === 0 || !text.trim()) return { text, placed: true };
  // The original says only the slogan (or one half of it): there is nothing else to translate. What goes round it (an
  // emoji or a quotation mark in a description) stays.
  if (nothingElse(src, inSource)) {
    const around = [src.slice(0, inSource[0].start), src.slice(inSource[inSource.length - 1].end).replace(/^\s*[.!?…]+/, '')];
    const [before, after] = around.map((s) => (plainWords(s) ? '' : s));
    return { text: `${before}${inSource.map((h) => officialPart(h.part, lang)).join(' ')}${after}`.trim(), placed: true };
  }
  const fixed = replaceSlogans(text, ['en', 'es'], lang);
  const has = (hits: SloganHit[], half: SloganPart) => hits.some((h) => h.part === 'whole' || h.part === half);
  const now = sloganHits(fixed, [lang]);
  return { text: fixed, placed: (['first', 'second'] as const).every((half) => !has(inSource, half) || has(now, half)) };
}

export interface SloganCheck {
  /** the slogan is there, whole, and every time with its official words */
  ok: boolean;
  /** what it says instead, as it is written (each different version once) */
  says: string[];
  /** no slogan at all, or one half of it never appears */
  missing: boolean;
}

/** A text already made (a translated script, subtitles joined in one text) against the official slogan. */
export function checkSloganText(text: string, lang: SloganLang): SloganCheck {
  const oneLine = String(text || '').replace(/\s+/g, ' ').trim();
  const hits = sloganHits(oneLine, [lang]);
  const says: string[] = [];
  let first = false;
  let second = false;
  for (const h of hits) {
    first = first || h.part !== 'second';
    second = second || h.part !== 'first';
    if (plainWords(h.text) !== plainWords(officialPart(h.part, lang)) && !says.some((s) => plainWords(s) === plainWords(h.text))) says.push(h.text);
  }
  const missing = !first || !second;
  return { ok: says.length === 0 && !missing, says, missing };
}

// What the recogniser writes for a slogan that is well said is not always the slogan («leaves a trail so here we follow
// it's tracks» for «trace», «follow it's true» for «trail», «seguimos su rastros»; takes already made): only a noun that
// sounds nothing like the official one counts.
const HEARD: Record<SloganLang, Array<{ start: RegExp; wrong: string[] }>> = {
  en: [
    { start: /^(?:every|each) story leaves$/, wrong: ['mark', 'marks', 'footprint', 'footprints', 'footmark', 'imprint', 'impression'] },
    { start: /^here we (?:follow|trace|track)$/, wrong: ['tracks', 'traces', 'marks', 'footprint', 'footprints', 'footsteps', 'steps', 'path', 'paths'] },
  ],
  es: [
    { start: /^(?:cada|toda) historia deja$/, wrong: ['marca', 'marcas', 'rastro', 'rastros', 'estela'] },
    { start: /^aqui (?:seguimos|seguiremos|rastreamos)$/, wrong: ['huella', 'huellas', 'pasos', 'pista', 'pistas', 'marca', 'marcas'] },
  ],
};
const HEARD_SMALL_WORDS = new Set('a an its their the own behind una un su sus el los la las'.split(' '));

/** What the recogniser clearly heard instead of the official slogan ('' = nothing wrong, or it cannot be told). */
export function heardSloganProblem(words: string[], lang: SloganLang): string {
  const list = (Array.isArray(words) ? words : []).map((w) => plainWords(String(w || '').replace(/['’]/g, ''))).filter(Boolean);
  for (let i = 0; i < list.length; i++) {
    for (const { start, wrong } of HEARD[lang]) {
      const n = [2, 3, 4].find((k) => i + k <= list.length && start.test(list.slice(i, i + k).join(' ')));
      if (!n) continue;
      // Its noun: the first word after it that is not «a», «its», «their»…
      let at = i + n;
      while (at < list.length && at < i + n + 3 && HEARD_SMALL_WORDS.has(list[at])) at++;
      if (wrong.includes(list[at])) return list.slice(i, at + 1).join(' ');
    }
  }
  return '';
}

const IN_LANG: Record<SloganLang, string> = { es: 'español', en: 'inglés' };

/**
 * The warning for the user (never a block) when a voice or subtitles already made do not carry the official slogan;
 * '' = nothing to say. `voice` / `subtitles` are their texts (absent = not checked), `heard` what the recogniser wrote.
 */
export function sloganWarning(o: {
  lang: SloganLang;
  voice?: string;
  subtitles?: string;
  /** a description may go without the slogan: only a changed one counts */
  description?: string;
  heard?: string[];
  /** false when the original does not say it either: only a changed one counts */
  expected?: boolean;
}): string {
  const official = `«${CHANNEL_SLOGAN[o.lang]}»`;
  const says: string[] = [];
  const wrongIn = (text: string | undefined, name: string, expected: boolean): string => {
    if (!text?.trim()) return '';
    const c = checkSloganText(text, o.lang);
    for (const s of c.says) if (!says.some((x) => plainWords(x) === plainWords(s))) says.push(s);
    return c.says.length > 0 || (c.missing && expected) ? name : '';
  };
  const bad = [
    wrongIn(o.voice, 'la voz', o.expected !== false),
    wrongIn(o.subtitles, 'los subtítulos', o.expected !== false),
    wrongIn(o.description, 'la descripción', false),
  ].filter(Boolean);
  if (bad.length > 0) {
    const where = `${bad.join(', ').replace(/, ([^,]*)$/, ' y $1')} en ${IN_LANG[o.lang]}`;
    return says.length > 0
      ? `El eslogan oficial está cambiado en ${where}: dice ${says.map((s) => `«${s}»`).join(' y ')} y debe decir ${official}.`
      : `El eslogan oficial no aparece entero en ${where}: debe decir ${official}.`;
  }
  const heard = o.heard && o.heard.length > 0 ? heardSloganProblem(o.heard, o.lang) : '';
  return heard ? `En la grabación en ${IN_LANG[o.lang]} se oye «${heard}» donde el eslogan oficial es ${official}: escúchala.` : '';
}

/** The channel's name and slogan for a Gemini review ('' = the language of the video is not known: both are given). */
export function channelReviewRule(lang: SloganLang | ''): string {
  const slogans = lang
    ? `Este video está en ${IN_LANG[lang]} y su eslogan oficial es, palabra por palabra: «${CHANNEL_SLOGAN[lang]}».`
    : `Su eslogan oficial es, palabra por palabra: en español «${CHANNEL_SLOGAN.es}» y en inglés «${CHANNEL_SLOGAN.en}».`;
  return (
    `EL CANAL Y SU ESLOGAN: el canal se llama «${CHANNEL_NAME.es}» (en inglés, «${CHANNEL_NAME.en}»). ${slogans} ` +
    'Si la voz o un texto en pantalla dice el eslogan con cualquier variación (una palabra cambiada, de más o de menos, una traducción libre), es un fallo grave: ' +
    'señálalo con su minuto y con la frase exacta que se oye o se lee. Que el eslogan no salga no es un fallo.'
  );
}
