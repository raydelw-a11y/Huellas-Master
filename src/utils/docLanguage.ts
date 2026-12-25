// Primary language of a documentary (Etapa 1 · panel 0 selector).
// - Older documentaries have no `primaryLanguage`: they are Spanish, keep the old graphic and thumbnail
//   rules, and the selector shows them locked.
// - Documentaries created after the selector start with 'es' and can switch to 'en' until Etapa 1 is first
//   sent to Gemini. They also get the language-neutral graphics and thumbnails (numbers, years, proper names,
//   acronyms and icons, never common words), whatever their language.

export type DocPrimaryLanguage = 'es' | 'en';

type LanguageDocLike = {
  primaryLanguage?: string | null;
  primaryLanguageLocked?: boolean | null;
} | null | undefined;

export const DEFAULT_PRIMARY_LANGUAGE: DocPrimaryLanguage = 'es';

/** The channel's name. On screen and in the dubs it stays in Spanish; the English one is the name on its social pages. */
export const CHANNEL_NAME: Record<DocPrimaryLanguage, string> = {
  es: 'Huellas de la Humanidad',
  en: 'Traces of Humanity',
};

/** Channel slogan spoken after the opening triad, per language (the editor places the Intro after it). The official
 * one, word for word (12/25/2026): every other place reads it from here, and officialSlogan.ts puts right a free
 * version of it in a translation or on a card. */
export const CHANNEL_SLOGAN: Record<DocPrimaryLanguage, string> = {
  es: 'Cada historia deja una huella. Aquí seguimos sus rastros.',
  en: 'Every story leaves a trace. Here, we follow its trail.',
};

/** Last words of each slogan: the editor and the aligner look for them to find where the slogan ends. */
export const CHANNEL_SLOGAN_END_WORDS: Record<DocPrimaryLanguage, string[]> = {
  es: ['seguimos', 'sus', 'rastros'],
  en: ['we', 'follow', 'its', 'trail'],
};

/** First words of each slogan ("deja una huella" / "leaves a trace"). */
export const CHANNEL_SLOGAN_START_WORDS: Record<DocPrimaryLanguage, string[]> = {
  es: ['deja', 'una', 'huella'],
  en: ['leaves', 'a', 'trace'],
};

/** Voice (TTS accent) and speech-to-text language that go with each primary language. */
export const PRIMARY_LANGUAGE_VOICE: Record<DocPrimaryLanguage, string> = { es: 'es-la', en: 'en' };
export const PRIMARY_LANGUAGE_TRANSCRIPTION: Record<DocPrimaryLanguage, string> = { es: 'es', en: 'en' };

export const PRIMARY_LANGUAGE_LABEL: Record<DocPrimaryLanguage, string> = { es: 'Español', en: 'Inglés' };
/** Name used inside the Gemini orders. */
export const PRIMARY_LANGUAGE_PROMPT_NAME: Record<DocPrimaryLanguage, string> = { es: 'Spanish', en: 'English' };

/** True for documentaries created after the selector existed (they carry a primary language). */
export function isNewEraDoc(doc: LanguageDocLike): boolean {
  return doc?.primaryLanguage === 'es' || doc?.primaryLanguage === 'en';
}

export function docPrimaryLanguage(doc: LanguageDocLike): DocPrimaryLanguage {
  return doc?.primaryLanguage === 'en' ? 'en' : 'es';
}

export function isDocEnglish(doc: LanguageDocLike): boolean {
  return docPrimaryLanguage(doc) === 'en';
}

/** New documentaries use language-neutral thumbnails (and the universal Clip 1 card). */
export function usesNeutralGraphics(doc: LanguageDocLike): boolean {
  return isNewEraDoc(doc);
}

/**
 * The documentary's on-screen graphics (name tags, dates, quotes, theses, stamps). Since 12/11/2026 every
 * documentary, Spanish or English, uses the classic format again (user: «regresemos el mismo formato en español
 * a los gráficos de los documentales en inglés»): name with role and place, full dates, theses and stamps in
 * words, quotes in the narration's language — written in the documentary's own language. Return
 * `isNewEraDoc(doc)` here to bring the language-neutral graphics back.
 */
export function usesNeutralScreenGraphics(_doc: LanguageDocLike): boolean {
  return false;
}

/** Older documentaries are always locked; new ones lock when Etapa 1 is first sent to Gemini. */
export function isPrimaryLanguageLocked(doc: LanguageDocLike): boolean {
  return !isNewEraDoc(doc) || Boolean(doc?.primaryLanguageLocked);
}

export function docChannelSlogan(doc: LanguageDocLike & { slogan?: string | null }): string {
  const own = String(doc?.slogan || '').trim();
  const lang = docPrimaryLanguage(doc);
  // A Spanish default slogan left on an English documentary is replaced by the English one.
  if (own && !(lang === 'en' && own === CHANNEL_SLOGAN.es)) return own;
  return CHANNEL_SLOGAN[lang];
}

/**
 * Fields to write when the producer switches the primary language: the voice, the speech-to-text language
 * and the slogan follow it (a slogan the producer wrote by hand is kept).
 */
export function primaryLanguagePatch<S extends object>(
  doc: { slogan?: string; timelineSettings?: S },
  lang: DocPrimaryLanguage
): {
  primaryLanguage: DocPrimaryLanguage;
  selectedLanguage: string;
  slogan?: string;
  timelineSettings?: S;
} {
  const patch: {
    primaryLanguage: DocPrimaryLanguage;
    selectedLanguage: string;
    slogan?: string;
    timelineSettings?: S;
  } = {
    primaryLanguage: lang,
    selectedLanguage: PRIMARY_LANGUAGE_VOICE[lang],
  };
  const currentSlogan = String(doc.slogan || '').trim();
  if (!currentSlogan || currentSlogan === CHANNEL_SLOGAN.es || currentSlogan === CHANNEL_SLOGAN.en) {
    patch.slogan = CHANNEL_SLOGAN[lang];
  }
  if (doc.timelineSettings && typeof doc.timelineSettings === 'object') {
    patch.timelineSettings = { ...doc.timelineSettings, language: PRIMARY_LANGUAGE_TRANSCRIPTION[lang] } as S;
  }
  return patch;
}
