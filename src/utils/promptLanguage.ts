// Language of the Gemini orders built by buildStagePromptText (src/utils/cloudSync.ts).
//
// The Spanish orders are the reference and are never changed here, so older documentaries keep getting exactly
// the same text. Two adaptations are applied on top of a finished order:
//  1. neutralizeScreenTextInPrompt — documentaries created after the language selector (both languages): text
//     written on the thumbnail must read the same in every language.
//  2. localizeStagePromptToEnglish — documentaries whose primary language is English: the viewer-facing
//     deliverables are written directly in English. Section headers and field labels the app reads back stay in
//     Spanish on purpose.
// Only exact phrases of the templates are replaced (never a bare "Spanish"), so the documentary's own research,
// script or titles quoted inside an order are never touched.

import { CHANNEL_SLOGAN } from './docLanguage';

/** What "universal" on-screen text means (thumbnails, Clip 1 card, graphics). */
export const UNIVERSAL_SCREEN_TEXT_RULE =
  'it must read the same in every language: ONLY numbers, years, proper names (people, places, ships, empires), acronyms or symbols such as "?", "$0" or "×"; dates as a year or a month abbreviation plus year (e.g., "1513", "SEPT 2001"), thousands as "50 000" or "50K" (never with an ambiguous dot or comma); ZERO common words in any language';

export const BRAND_SAFETY_LEXICAL_RULE_ENGLISH_DOC = `
🛡️ UNBREAKABLE YOUTUBE MONETIZATION & BRAND-SAFETY LEXICAL RULE (ZERO "DEATH" / "MURDER" WORDS OR DERIVATIVES):
- You are STRICTLY FORBIDDEN from writing anywhere in the deliverable (English voiceover script, titles, thumbnail text, descriptions, chapters, hashtags, SEO tags, pinned comments, or visual prompts) the words **"death"**, **"dead"**, **"deadly"**, **"die"**, **"died"**, **"dying"**, **"corpse"**, **"cadaver"**, **"murder"**, **"murderer"**, **"murdered"**, **"killer"**, **"killing"**, **"kill"**, **"killed"**, **"assassin"**, **"assassination"**, **"homicide"**, **"suicide"**, **"massacre"**, **"slaughter"** or their direct derivatives.
- MANDATORY ELEGANT DOCUMENTARY SUBSTITUTION, keeping the full dramatic tension:
  • Instead of die / died / death / dead: "lost their life", "passed away", "perished", "succumbed", "breathed their last", "the fatal outcome", "the final breath", "casualties", "lethal", "fulminant", "capital punishment".
  • Instead of murderer / murder / kill: "the perpetrator", "the culprit", "the conspirator", "the shadow executioner", "the attacker", "took the life of", "struck down", "silenced", "the crime", "the attack", "the plot".`;

const ENGLISH_CTA_PARAGRAPH =
  'In the next few minutes [brief promise of what the documentary reveals]. If you want to keep crossing the threshold of time to live history from within, like this video, share it and subscribe. ' +
  CHANNEL_SLOGAN.en;

const AI_NOTE_ES_RE =
  /(verbatim )Spanish AI (Disclaimer|Note): \(Nota: Este (documental|video) inmersivo ha sido recreado utilizando herramientas de inteligencia artificial generativa basándonos estrictamente en registros históricos de la época\. Es posible que existan incongruencias o errores visuales\)/gi;

type Rule = [RegExp | string, string | ((...m: string[]) => string)];

const applyRules = (text: string, rules: Rule[]): string =>
  rules.reduce((acc, [from, to]) => {
    if (typeof from === 'string') return acc.split(from).join(to as string);
    return acc.replace(from, to as any);
  }, text);

// ---------------------------------------------------------------------------------------------------------------
// 1. Universal on-screen text (new documentaries, any language)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Universal text of a THUMBNAIL: letters and digits only. Arrows, crosses, ticks and question marks are left out:
 * the image model draws them thin and they do not read at thumbnail size (user decision, 12/16/2026).
 */
export const THUMBNAIL_UNIVERSAL_TEXT_RULE =
  'it must read the same in every language: ONLY proper names (people, places, ships, empires), years, numbers and acronyms, written with plain letters and digits; dates as a year or a month abbreviation plus year (e.g., "1513", "SEPT 2001"), thousands as "50 000" or "50K" (never with an ambiguous dot or comma); a currency sign is allowed only glued to its figure ("$14M"); ZERO common words in any language and ZERO symbols: NO arrows ("→"), NO crosses or ticks ("✗", "×", "✓"), NO question or exclamation marks, NO percent sign standing alone';

/** Etapa 3 order: what a thumbnail hook is when the option carries text (classic documentaries, in Spanish). */
export const THUMBNAIL_TEXT_HOOK_RULE =
  'a DISTINCT Curiosity-Gap hook in UPPERCASE SPANISH (a different one in each option; 2 to 4 words across 1 or 2 lines separated by " / ", specific to THIS documentary and NEVER repeating the video title).';
/** Placeholder of the TEXTO_PANTALLA field in the delivery format of the Etapa 3 order. */
export const THUMBNAIL_TEXT_PLACEHOLDER =
  '<2 TO 4 WORD UPPERCASE SPANISH HOOK (use " / " if 2 lines), or exactly NONE when this option carries no text>';

const NEUTRAL_THUMBNAIL_RULES: Rule[] = [
  [
    THUMBNAIL_TEXT_HOOK_RULE,
    `a DISTINCT UNIVERSAL hook in UPPERCASE (a different one in each option; 1 to 4 tokens across 1 or 2 lines separated by " / ", specific to THIS documentary and NEVER the video title). UNIVERSAL means ${THUMBNAIL_UNIVERSAL_TEXT_RULE}. It must be understood by a viewer of ANY language AND still raise a question by itself: NEVER a bare number or a bare percentage (a lone "2 500" tells nobody what it counts). Tie every figure to a proper name or a year that says what it is about (e.g., "FLORIDA 1715", "TITANIC / 1912", "HAVANA / 11 SHIPS" is FORBIDDEN because SHIPS is a common word, so write "HAVANA / JUL 1715"). If no universal text does that for an option, that option is NONE.`,
  ],
  ['MANDATORY to use these exact Spanish lines across all 6 options', 'MANDATORY to use these exact lines across all 6 options'],
  [
    'the ONLY Spanish words allowed inside "PROMPT:" are the quoted on-screen text overlay and the brand logo sub-text "Huellas de la Humanidad".',
    'the ONLY written text allowed inside "PROMPT:" is the quoted universal on-screen overlay (numbers, years, proper names or acronyms) and the brand logo sub-text "Huellas de la Humanidad".',
  ],
  ["Include that option's Spanish overlay text using verbatim:", "Include that option's universal overlay text using verbatim:"],
  [
    THUMBNAIL_TEXT_PLACEHOLDER,
    '<UNIVERSAL UPPERCASE TEXT: proper names, years and figures only, NO symbols or arrows or question marks, 1 to 4 tokens (use " / " if 2 lines), or exactly NONE when this option carries no text>',
  ],
];

const TRADE_ICON_LIST =
  'ruler, soldier, priest, scientist, doctor, engineer, worker, sailor, explorer, merchant, politician, writer, judge, farmer, aviator, scholar, artist, person';

/** On-screen graphics block of Stage 8 (Etapa 6): names with a trade icon, figure-only theses, symbol stamps. */
const NEUTRAL_GRAPHICS_RULES: Rule[] = [
  ["<the person's name as it should appear on screen>", "<the person's name as it should appear on screen, in its usual written form>"],
  [
    /<who they were as a short index-card label of at most 5 Spanish words: role first[^\n]*?add the age only when the narration states it and it matters>/,
    `<ONE trade icon id for what the person was, chosen ONLY from: ${TRADE_ICON_LIST} (write "person" when none fits). Never a written role: YouTube dubs this video into many languages and the tag must read the same in all of them>`,
  ],
  [
    '| <the old belief, at most 8 Spanish words> | <what really happened, at most 8 Spanish words>',
    '| <the old figure, year or proper name ONLY, written with digits or the name (e.g., "1 000", "1492")> | <the real figure, year or proper name, same format (e.g., "2 996", "1489")>',
  ],
  [
    '<1 or 2 Spanish words in capitals, e.g. DENEGADO, FRACASÓ, CONDENADO>',
    '<a UNIVERSAL stamp, never a word: a symbol or a figure such as "✓", "✗", "×", "?", "$0", "0%" or a year like "1929" (a tick or a cross may go beside a figure: "✗ 1929")>',
  ],
  [
    'at most 2 THESIS lines, only where the narration truly corrects a belief',
    'at most 2 THESIS lines, only where the narration corrects a figure, a year or a name (never a sentence)',
  ],
];

const neutralResearchQuoteRules = (narrationLanguage: string): Rule[] => [
  [
    'translated into Spanish when the original is in another language, one per line in exactly this format: 1. «<cita exacta>» — <autor>, <obra o documento>, <año> [n].',
    `kept in their ORIGINAL language (the quote is shown on screen as a document, never translated there), one per line in exactly this format: 1. «<cita exacta en su idioma original>» — <autor>, <año> [n] || <the same quote in ${narrationLanguage}, exactly as the narration will say it (repeat it when the original is already in ${narrationLanguage})>.`,
  ],
];

const NEUTRAL_SCRIPT_QUOTE_RULES: Rule[] = [
  [
    'When the narration quotes one of the "CITAS PARA PANTALLA", quote it word for word between quotation marks («...»)',
    'When the narration quotes one of the "CITAS PARA PANTALLA", say word for word the version written after "||" between quotation marks («...»)',
  ],
];

/**
 * On-screen text that reads the same in every language (documentaries created after the language selector):
 * thumbnail text, names with a trade icon, figure-only theses, symbol stamps, and quotes kept in their original
 * language with the narrated version apart.
 */
export function neutralizeScreenTextInPrompt(
  prompt: string,
  stageNumber: number,
  narrationLanguage: 'Spanish' | 'English' = 'Spanish',
  /** false = only the thumbnail is universal; graphics and quotes keep the classic format (docLanguage.ts) */
  screenGraphics = true
): string {
  if (!prompt) return prompt;
  if (stageNumber === 5) return applyRules(prompt, NEUTRAL_THUMBNAIL_RULES);
  if (!screenGraphics) return prompt;
  if (stageNumber === 8) return applyRules(prompt, NEUTRAL_GRAPHICS_RULES);
  if (stageNumber === 1 || stageNumber === 2 || stageNumber === 3) {
    return applyRules(prompt, neutralResearchQuoteRules(narrationLanguage));
  }
  if (stageNumber === 4) return applyRules(prompt, NEUTRAL_SCRIPT_QUOTE_RULES);
  return prompt;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. English documentaries
// ---------------------------------------------------------------------------------------------------------------

const ENGLISH_RULES: Rule[] = [
  // --- Roles -----------------------------------------------------------------------------------------------------
  ['for the Spanish-language documentary channel "Huellas de la Humanidad"', 'for the English-language documentary channel "Huellas de la Humanidad"'],
  ['for the Spanish-language channel "Huellas de la Humanidad"', 'for the English-language channel "Huellas de la Humanidad"'],

  // --- Etapa 1 · Paso 1 (stage 10) -------------------------------------------------------------------------------
  [
    'Deliver this structured report in Spanish, preserving the exact Spanish section headers and field labels below for parser compatibility.',
    'Deliver this structured report in English, but keep the section headers and field labels below exactly as written (in Spanish), for parser compatibility.',
  ],
  [
    'Deliver ONLY this short report in Spanish, preserving the exact Spanish headers and labels below for parser compatibility.',
    'Deliver ONLY this short report in English, but keep the headers and labels below exactly as written (in Spanish), for parser compatibility.',
  ],
  ['[short title in Spanish, 3 to 7 words]', '[short title in English, 3 to 7 words]'],
  ["[the documentary's topic in Spanish:", "[the documentary's topic in English:"],
  ['e.g., Año 1888 / Siglo XIX | Sevilla, España]', 'e.g., 1888 / 19th century | Seville, Spain]'],
  ['e.g., Año 1888 / Siglo XIX)', 'e.g., 1888 / 19th century)'],
  ['years in digits and centuries in Roman numerals', 'years in digits and centuries as ordinals (e.g., 18th century, never Roman numerals like "XVIII century")'],
  ['(years in digits, centuries in Roman numerals)', '(years in digits, centuries as ordinals, e.g., 18th century)'],
  ['years in digits or Century in Roman numerals', 'years in digits or century as an ordinal'],
  ['[one short sentence in Spanish saying why', '[one short sentence in English saying why'],
  ['- In Spanish, in at most 150 words:', '- In English, in at most 150 words:'],
  ['- In Spanish, in at most 250 words:', '- In English, in at most 250 words:'],
  ['- Detailed breakdown in Spanish of the exact patterns', '- Detailed breakdown in English of the exact patterns'],
  ['- In Spanish: why the proposed subjects', '- In English: why the proposed subjects'],
  [
    'Write all explanatory prose, summaries, and option texts in Spanish (Neutral Documentary Spanish for our producer UI), while keeping the exact structural section markers requested below.',
    'Write all explanatory prose, summaries, and option texts in clear documentary English (this documentary is researched, written and narrated in English), while keeping the exact structural section markers and labels requested below exactly as written.',
  ],

  // --- Etapa 1 · Paso 2 (Deep Research) --------------------------------------------------------------------------
  [
    'Deliver the entire research dossier in clear, rigorous Documentary Spanish: it feeds the narrative design (Step 3) and the Spanish Voiceover Script (Stage 2).',
    'Deliver the entire research dossier in clear, rigorous documentary English: it feeds the narrative design (Step 3) and the English Voiceover Script (Stage 2).',
  ],
  [
    'deliver the dossier in Spanish organized in exactly these 8 sections, with these exact headers:',
    'deliver the dossier in English organized in exactly these 8 sections, with these exact headers (keep the headers exactly as written, in Spanish: the app reads them):',
  ],
  [
    'Deliver the entire research expansion in clear, rigorous Documentary Spanish: it will be appended directly to the existing Step 2 dossier to feed Step 3 (Narrative Design) and Stage 2 (Voiceover Script).',
    'Deliver the entire research expansion in clear, rigorous documentary English: it will be appended directly to the existing Step 2 dossier to feed Step 3 (Narrative Design) and Stage 2 (Voiceover Script).',
  ],
  [
    'Deliver the expansion in Spanish organized in exactly these 4 sections, with these exact headers:',
    'Deliver the expansion in English organized in exactly these 4 sections, with these exact headers (keep the headers exactly as written, in Spanish: the app reads them):',
  ],
  ['translated into Spanish when the original is in another language', 'translated into English when the original is in another language'],

  // --- Etapa 1 · Paso 3 and Paso 4 -------------------------------------------------------------------------------
  [
    'Write everything in Spanish (Neutral Documentary Spanish for our producer UI), keeping the exact section headers and field labels requested below for parser compatibility.',
    'Write everything in clear documentary English (this documentary is narrated in English), keeping the exact section headers and field labels requested below exactly as written, for parser compatibility.',
  ],
  ['[In Spanish: why that duration fits', '[In English: why that duration fits'],
  [
    'Write everything in Spanish, except the image descriptions of section 5 (in English), keeping the exact section headers and labels below for parser compatibility.',
    'Write everything in English, keeping the exact section headers and labels below exactly as written (in Spanish), for parser compatibility.',
  ],
  ['— [one sentence in Spanish]', '— [one sentence in English]'],

  // --- Etapa 2 · voiceover script (stage 4) ----------------------------------------------------------------------
  [
    'Output the calibrated voiceover script EXCLUSIVELY in Neutral Latin American Documentary Spanish (Español Neutro Documental), containing ONLY the exact spoken words for the narrator plus [pausa: Xs] pause tags.',
    'Output the calibrated voiceover script EXCLUSIVELY in clear, natural documentary English (American English), written directly in English, containing ONLY the exact spoken words for the narrator plus [pausa: Xs] pause tags (keep the tag exactly as written).',
  ],
  ['Neutral Latin American Documentary Spanish (Español Neutro Documental)', 'clear, natural documentary English (American English, written directly in English)'],
  ['REWRITE AND CALIBRATE this Spanish historical script', 'REWRITE AND CALIBRATE this English historical script'],
  ['The complete delivered Spanish script MUST contain', 'The complete delivered English script MUST contain'],
  ['- Mandatorily preserve in Spanish:', '- Mandatorily preserve in English:'],
  [
    '1) The opening triad first sentence closed with a period: "Año [digits], [Place, City, Country]. [Intriguing premise]." (Never write "en el" after the year).',
    '1) The opening triad first sentence closed with a period: "[Year in digits], [City, Country]. [Intriguing premise]." (e.g., "1928, London, England. ..."; never open with "In the year").',
  ],
  [
    '- Open mandatorily with the triad in the very first sentence closed by a period: "Año [year in digits], [Place, City, Country]. [Intriguing premise]." (Never write "en el" after the year).',
    '- Open mandatorily with the triad in the very first sentence closed by a period: "[Year in digits], [City, Country]. [Intriguing premise]." (e.g., "1928, London, England. ..."; never open with "In the year").',
  ],
  [
    /"En los próximos minutos(?:\.\.\.| \[brief promise of what the documentary reveals\])\. Si quieres seguir cruzando el umbral del tiempo para vivir la historia desde dentro, dale like a este video, compártelo y suscríbete\. Cada historia deja una huella\. Aquí seguimos sus rastros\."/g,
    `"${ENGLISH_CTA_PARAGRAPH}"`,
  ],
  [
    '4) The final paragraph starting with "Déjanos saber en los comentarios..." and closing with',
    '4) The final paragraph starting with "Let us know in the comments..." and closing with',
  ],
  [
    '- Close in a standalone final paragraph starting with "Déjanos saber en los comentarios..." and ending with the exact slogan:',
    '- Close in a standalone final paragraph starting with "Let us know in the comments..." and ending with the exact slogan:',
  ],
  [
    /- Write (all )?years in digits, centuries and monarchs in Roman numerals \(e\.g\., siglo XIX, Felipe II\), thousands (?:using the Spanish word "mil"|with the word "mil") \(e\.g\., "70 mil"\), and ZERO exclamation marks \(!\)\./g,
    (_m: string, all: string) =>
      `- Write ${all || ''}years in digits, monarchs with Roman numerals (e.g., Philip II), centuries as ordinals (e.g., the 19th century), large numbers in digits with comma separators (e.g., "70,000"), and ZERO exclamation marks (!).`,
  ],
  [
    /- MANDATORY FIRST DAY OF THE MONTH PHONETIC RULE IN SPANISH NARRATION[^\n]*/g,
    '- Write dates in American style, e.g., "September 1, 1939" (the narrator reads "September first").',
  ],
  ['Output SOLELY the exact Spanish words the narrator will read aloud', 'Output SOLELY the exact English words the narrator will read aloud'],
  [
    'Start directly with "Año ..." and end directly with "...Aquí seguimos sus rastros.".',
    `Start directly with the year of the opening triad and end directly with "...${CHANNEL_SLOGAN.en.split('. ').pop()}".`,
  ],
  ['CURRENT SPANISH SCRIPT TO CALIBRATE', 'CURRENT ENGLISH SCRIPT TO CALIBRATE'],
  ['THE ENTIRE SPANISH SCRIPT MUST CONTAIN', 'THE ENTIRE ENGLISH SCRIPT MUST CONTAIN'],
  ['Output SOLELY the exact spoken Spanish prose read by the narrator', 'Output SOLELY the exact spoken English prose read by the narrator'],
  [
    'Begin directly with the first spoken Spanish word ("Año ...") and finish directly with "...Aquí seguimos sus rastros.".',
    `Begin directly with the first spoken word (the year of the opening triad) and finish directly with "...${CHANNEL_SLOGAN.en.split('. ').pop()}".`,
  ],
  ['narrate it with a hedge such as "según las crónicas" or "cerca de".', 'narrate it with a hedge such as "according to the chronicles" or "around".'],
  ['between quotation marks («...»)', 'between quotation marks ("...")'],

  // --- Etapa 6 · production (stage 8) ----------------------------------------------------------------------------
  [
    '(Spanish narration provided strictly so each English visual scene matches that exact spoken phrase in meaning and time — NEVER copy Spanish words or person proper names into Image N or Clip N)',
    '(English narration provided strictly so each visual scene matches that exact spoken phrase in meaning and time — NEVER copy narration sentences or person proper names into Image N or Clip N)',
  ],
  [
    '- STRICTLY ZERO SPANISH INSIDE PROMPTS: Never embed, quote, or append the Spanish voiceover sentence or Spanish UI labels inside Image N or Clip N.',
    '- STRICTLY ZERO NARRATION TEXT INSIDE PROMPTS: Never embed, quote, or append the voiceover sentence or UI labels inside Image N or Clip N.',
  ],
  [
    'the ONLY place in your answer where Spanish words and real person names are allowed',
    'the ONLY place in your answer where narration words and real person names are allowed',
  ],
  ['consecutive Spanish words copied exactly', 'consecutive English words copied exactly'],
  // Classic on-screen graphics written in English (name tag, thesis, stamp)
  [
    /<who they were as a short index-card label of at most 5 Spanish words: role first[^\n]*?add the age only when the narration states it and it matters>/,
    '<who they were as a short index-card label of at most 5 English words: role first, then place or team after a comma, with NO prepositions, articles or pronouns (write "Physician, Radcliffe Infirmary", "Chemical engineer, Pfizer", "Chief engineer, Port Authority"; never "Physician at the Radcliffe Infirmary"); it must say who the person really was, never a vague word alone such as "Physician" or "Engineer"; add the age only when the narration states it and it matters>',
  ],
  ['| <the old belief, at most 8 Spanish words> | <what really happened, at most 8 Spanish words>', '| <the old belief, at most 8 English words> | <what really happened, at most 8 English words>'],
  ['<1 or 2 Spanish words in capitals, e.g. DENEGADO, FRACASÓ, CONDENADO>', '<1 or 2 English words in capitals, e.g. DENIED, FAILED, CONDEMNED>'],
  ['copied word for word from the Spanish narration table above', 'copied word for word from the English narration table above'],

  // --- Etapa 9 · metadata (stages 11, 111-115) -------------------------------------------------------------------
  [
    'every title MUST end verbatim with the Spanish suffix " | Documental Completo".',
    'every title MUST end verbatim with the English suffix " | Full Documentary".',
  ],
  ['a short Spanish topic keyword', 'a short English topic keyword'],
  // Roman-numeral centuries are a Spanish convention: in English they are ordinals ("XVIII century" slipped into the
  // Video 35 pinned comment, 12/16/2026)
  [
    /centuries\/monarchs in Roman numerals/g,
    'monarchs in Roman numerals and centuries as ordinals (e.g., the 18th century, never "XVIII century")',
  ],
  ['UNBREAKABLE SPANISH VIDEO TITLE LAW', 'UNBREAKABLE ENGLISH VIDEO TITLE LAW'],
  [
    '(e.g., forbidden "El Precio del Destino", "Sombras entre Dos Orillas", "Crónicas de un Imperio")',
    '(e.g., forbidden "The Price of Destiny", "Shadows Between Two Shores", "Chronicles of an Empire")',
  ],
  ['Every Spanish title MUST', 'Every English title MUST'],
  ['" | Documental Completo"', '" | Full Documentary"'],
  ['"| Documental Completo"', '"| Full Documentary"'],
  ['MUST be written 100% in SPANISH for our Hispanic audience', 'MUST be written 100% in ENGLISH for our English-speaking audience'],
  ['SPANISH YOUTUBE METADATA', 'ENGLISH YOUTUBE METADATA'],
  ['SPANISH FACEBOOK METADATA', 'ENGLISH FACEBOOK METADATA'],
  ['SPANISH PINNED COMMENT', 'ENGLISH PINNED COMMENT'],
  ['SPANISH YOUTUBE SEO TAGS', 'ENGLISH YOUTUBE SEO TAGS'],
  [
    '(forbidden "Título:", "Descripción:", "Nota IA:", "Slogan:", "Hashtags:")',
    '(forbidden "Title:", "Description:", "AI Note:", "Slogan:", "Hashtags:")',
  ],
  [
    'start directly at Paragraph 1 of the Spanish description), with the SINGLE mandatory exception of the Spanish header "Capítulos:".',
    'start directly at Paragraph 1 of the English description), with the SINGLE mandatory exception of the header "Chapters:".',
  ],
  ['Spanish description divided into EXACTLY 3', 'English description divided into EXACTLY 3'],
  ['Mandatory Spanish section "Capítulos:" with 10 chronological Spanish chapters', 'Mandatory section "Chapters:" with 10 chronological English chapters'],
  ['Mandatory "Capítulos:" section with 10 chronological Spanish chapters', 'Mandatory "Chapters:" section with 10 chronological English chapters'],
  ['NEVER "Prólogo" or "Introducción"', 'NEVER "Prologue" or "Introduction"'],
  ['NEVER write "Prólogo" or "Introducción"', 'NEVER write "Prologue" or "Introduction"'],
  [
    AI_NOTE_ES_RE,
    (_m: string, v: string, kind: string, what: string) =>
      `${v}AI ${kind}: (Note: This immersive ${what === 'video' ? 'video' : 'documentary'} was recreated using generative artificial intelligence tools, based strictly on historical records of the period. Visual inconsistencies or errors may exist).`,
  ],
  [/(verbatim )Spanish Slogan:/gi, (_m: string, v: string) => `${v}Slogan:`],
  ['Exactly 3 Spanish hashtags in #CamelCase', 'Exactly 3 English hashtags in #CamelCase'],
  ['two-word #CamelCase Spanish hashtags', 'two-word #CamelCase English hashtags'],
  ['#DocumentalEnEspañol', '#HistoryDocumentary'],
  ['never generic like #DocumentalHistorico', 'never generic like #HistoryVideo'],
  ['Ultra-specific Spanish Title', 'Ultra-specific English Title'],
  ['EXACTLY 3 Spanish paragraphs', 'EXACTLY 3 English paragraphs'],
  ['EXACTLY 3 Spanish sentences', 'EXACTLY 3 English sentences'],
  ['EXACTLY 3 SPANISH SENTENCES', 'EXACTLY 3 ENGLISH SENTENCES'],
  ['warm direct question "¿...?"', 'warm direct question "...?"'],
  ['Warm direct question "¿...?"', 'Warm direct question "...?"'],
  [
    '"Cuéntanos tu historia o reflexión aquí abajo, te leemos en los comentarios."',
    '"Tell us your story or your thoughts below, we read every comment."',
  ],
  ['Forbidden "dale like" or "suscríbete"', 'Forbidden "like this video" or "subscribe"'],
  ['Official Selected Spanish Title', 'Official Selected English Title'],
  ['On Line 1 write EXACTLY this Spanish title', 'On Line 1 write EXACTLY this English title'],
  ['100% in SPANISH', '100% in ENGLISH'],
  ['1 single short paragraph in Spanish with ZERO labels or quotes', '1 single short paragraph in English with ZERO labels or quotes'],
  ['comma-separated Spanish tags', 'comma-separated English tags'],
  ['high-search-volume Spanish keywords', 'high-search-volume English keywords'],
  ['HIGH-CTR SPANISH VIDEO TITLE OPTIONS', 'HIGH-CTR ENGLISH VIDEO TITLE OPTIONS'],
  ['Output ONLY the 6 Spanish titles', 'Output ONLY the 6 English titles'],

  // --- Channel slogan, last: any remaining Spanish slogan in the template -----------------------------------------
  [CHANNEL_SLOGAN.es, CHANNEL_SLOGAN.en],
];

const ENGLISH_LANGUAGE_FOOTER = `

🌐 LANGUAGE OF THIS DOCUMENTARY: ENGLISH. Every viewer-facing text you write (research, narration, titles, descriptions, chapters, hashtags, tags and comments) must be written directly in natural American English — never write it in Spanish first and translate it. Keep every section header, field label and marker exactly as written in this order: some are in Spanish on purpose, because the app reads them.`;

/** English version of a finished stage order (documentaries whose primary language is English). */
export function localizeStagePromptToEnglish(prompt: string): string {
  if (!prompt) return prompt;
  return `${applyRules(prompt, ENGLISH_RULES)}${ENGLISH_LANGUAGE_FOOTER}`;
}
