/**
 * Proper names in every translation Gemini is asked for (12/10/2026, the user's rule: «No podemos traducir los
 * nombres propios»). The name itself stays; a generic word around it and a descriptive nickname may be translated.
 * Used by the Viral Clips texts and graphics, the trailers and the other languages (Etapa 11).
 */
export function properNamesRule(langName: string): string {
  return (
    `PROPER NAMES: never translate a proper name. The name of a person, an institution, a camp, a ship, a building, ` +
    `a street or a small place stays exactly as in the original (e.g. "Triscornia", "Frank Menocal"); only countries ` +
    `and big cities with a well-established ${langName} name use it. A generic word that goes with a name may be ` +
    `translated ("Campamento de Triscornia" -> "Triscornia Camp"), and so may a descriptive nickname that is not a ` +
    `name ("la cárcel de rosales" -> "the rose-garden prison").`
  );
}

const EN_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const EN_SCALES: Array<[number, string]> = [
  [1e12, 'trillion'],
  [1e9, 'billion'],
  [1e6, 'million'],
  [1e3, 'thousand'],
];
function englishUnder1000(n: number): string {
  const parts: string[] = [];
  if (n >= 100) {
    parts.push(`${EN_ONES[Math.floor(n / 100)]} hundred`);
    n %= 100;
  }
  if (n >= 20) parts.push(EN_TENS[Math.floor(n / 10)] + (n % 10 ? `-${EN_ONES[n % 10]}` : ''));
  else if (n > 0 || parts.length === 0) parts.push(EN_ONES[n]);
  return parts.join(' ');
}
/** A whole number in English words ("500000" -> "five hundred thousand"). */
export function englishNumberWords(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n >= 1e15) return String(n);
  n = Math.floor(n);
  if (n === 0) return 'zero';
  const out: string[] = [];
  for (const [value, name] of EN_SCALES) {
    if (n >= value) {
      out.push(`${englishUnder1000(Math.floor(n / value))} ${name}`);
      n %= value;
    }
  }
  if (n > 0) out.push(englishUnder1000(n));
  return out.join(' ');
}
const EN_MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const EN_MONTH_END = new RegExp(`(?:${EN_MONTHS})\\s+$`, 'i');
const EN_MONTH_START = new RegExp(`^(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${EN_MONTHS})\\b`, 'i');
/**
 * English subtitles (12/11/2026, the user's choice): numbers read in words on screen ("500,000" -> "five hundred
 * thousand", "40%" -> "forty percent"); years and dates stay in digits (a 4-digit number from 1000 to 2099, a
 * time like "10:28"), and so do ordinals ("107th") and amounts with a currency sign. Only the text shown changes:
 * the voice already says the number.
 */
export function spellOutEnglishNumbers(text: string): string {
  return String(text || '').replace(
    /(^|[^\w$£€.,:\/-])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![\w:\/]|[.,]\d)(\s*(?:%|percent\b|°\s*[FC]\b|°))?/g,
    (whole, pre: string, intPart: string, dec: string | undefined, unit: string | undefined, offset: number, all: string) => {
      const plain = intPart.replace(/,/g, '');
      if (!dec && !intPart.includes(',') && /^(1\d{3}|20\d{2})$/.test(plain)) return whole;
      // a day of a date ("September 11", "11 September") stays in digits
      const before = all.slice(Math.max(0, offset - 12), offset + pre.length);
      const after = all.slice(offset + whole.length, offset + whole.length + 12);
      if (!dec && Number(plain) >= 1 && Number(plain) <= 31 && (EN_MONTH_END.test(before) || EN_MONTH_START.test(after))) return whole;
      const n = Number(plain);
      if (!Number.isFinite(n)) return whole;
      let words = englishNumberWords(n);
      if (dec) words += ` point ${dec.split('').map((d) => EN_ONES[Number(d)]).join(' ')}`;
      const u = String(unit || '').trim();
      const unitWords = !u ? '' : /^%|percent/i.test(u) ? ' percent' : /F$/i.test(u) ? ' degrees Fahrenheit' : /C$/i.test(u) ? ' degrees Celsius' : ' degrees';
      return `${pre}${words}${unitWords}`;
    }
  );
}

// ---------------------------------------------------------------------------------------------------
// Spanish numbers in words (12/12/2026, the user's rule: the captions of the Viral Clips show numbers as they
// are read, in Spanish too)
// ---------------------------------------------------------------------------------------------------
const ES_ONES = [
  'cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince',
  'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco',
  'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve',
];
const ES_TENS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const ES_HUNDREDS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];
/** How a number that ends in one is said: alone ("uno"), before a masculine noun ("un") or a feminine one ("una"). */
export type SpanishOneForm = 'uno' | 'un' | 'una';
function spanishUnder1000(n: number, feminine: boolean, one: SpanishOneForm): string {
  if (n === 100) return 'cien';
  const parts: string[] = [];
  if (n >= 100) {
    const h = ES_HUNDREDS[Math.floor(n / 100)];
    parts.push(feminine && n >= 200 ? h.replace(/os$/, 'as') : h);
    n %= 100;
  }
  if (n === 1) parts.push(one);
  else if (n === 21) parts.push(one === 'uno' ? 'veintiuno' : one === 'un' ? 'veintiún' : 'veintiuna');
  else if (n > 0 && n < 30) parts.push(ES_ONES[n]);
  else if (n >= 30) parts.push(ES_TENS[Math.floor(n / 10)] + (n % 10 ? ` y ${n % 10 === 1 ? one : ES_ONES[n % 10]}` : ''));
  return parts.join(' ');
}
/**
 * A whole number in Spanish words ("3400" -> "tres mil cuatrocientos"). `feminine`: the hundreds agree with a
 * feminine noun ("doscientas personas"); `one`: how a final one is said ("veintiún hombres", "una peseta").
 */
export function spanishNumberWords(n: number, opts: { feminine?: boolean; one?: SpanishOneForm } = {}): string {
  if (!Number.isFinite(n) || n < 0 || n >= 1e12) return String(n);
  n = Math.floor(n);
  if (n === 0) return 'cero';
  const feminine = Boolean(opts.feminine);
  const one: SpanishOneForm = opts.one || 'uno';
  const out: string[] = [];
  const millions = Math.floor(n / 1e6);
  const thousands = Math.floor((n % 1e6) / 1000);
  const rest = n % 1000;
  if (millions > 0) {
    out.push(millions === 1 ? 'un millón' : `${spanishNumberWords(millions, { one: 'un' })} millones`);
  }
  if (thousands > 0) {
    // (before «mil» a one is short: "veintiún mil", "veintiuna mil personas")
    out.push(thousands === 1 ? 'mil' : `${spanishUnder1000(thousands, feminine, feminine ? 'una' : 'un')} mil`);
  }
  if (rest > 0) out.push(spanishUnder1000(rest, feminine, one));
  return out.join(' ');
}

const ES_MONTH_WORD = /^(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/i;
/** Words after a number that are not what it counts: the number is then said alone ("uno de ellos", "veintiuno y…"). */
const ES_NOT_A_NOUN = /^(de|del|y|e|o|u|a|al|en|por|para|que|con|sin|como|se|es|son|fue|fueron|era|eran|más|menos|entre|hasta|desde|sobre|pero|ni|no|ya|cuando|donde)$/i;
/** Masculine nouns that end in -a(s) */
const ES_MASC_IN_A = /^(d[ií]as?|mapas?|problemas?|sistemas?|idiomas?|planetas?|programas?|temas?|climas?|dramas?|poemas?|telegramas?|diagramas?|esquemas?|emblemas?|dilemas?|fantasmas?|pijamas?|tranv[ií]as?|cometas?|papas?|\p{L}+istas?)$/iu;
/** Feminine nouns that do not end in -a(s) */
const ES_FEM_OTHER =
  /^(mujer(es)?|vez|veces|nave(s)?|torre(s)?|calle(s)?|parte(s)?|ley(es)?|noche(s)?|tarde(s)?|red(es)?|pared(es)?|fuente(s)?|flor(es)?|luz|luces|cruz|cruces|voz|voces|ra[ií]z|ra[ií]ces|madre(s)?|catedral(es)?|señal(es)?|capital(es)?|c[aá]rcel(es)?|imagen|im[aá]genes|orden|[oó]rdenes|clase(s)?|base(s)?|fase(s)?|frase(s)?|llave(s)?|muerte(s)?|piel(es)?|sede(s)?|pir[aá]mide(s)?|gente(s)?|nube(s)?|sangre|sal(es)?|miel|col(es)?|crisis|tesis|mano(s)?|foto(s)?|moto(s)?|radio(s)?|\p{L}+(?:ci[oó]n|si[oó]n|ciones|siones|dad|dades|tad|tades|tud|tudes|umbre|umbres))$/iu;
/** True when a Spanish noun is (most likely) feminine. Unknown words count as masculine. */
export function spanishNounIsFeminine(word: string): boolean {
  const w = String(word || '')
    .toLowerCase()
    .replace(/[^\p{L}]/gu, '');
  if (!w) return false;
  if (ES_MASC_IN_A.test(w)) return false;
  if (ES_FEM_OTHER.test(w)) return true;
  return /as?$/.test(w);
}

/**
 * One word of a Spanish sentence that is a number, in words ("3.400" before "hombres" -> "tres mil cuatrocientos";
 * "1" before "peseta" -> "una"; "80%" -> "ochenta por ciento"). `next` and `next2` are the words after it (they
 * give the gender and tell a date; `prev`, the word before it, tells a year: "en 1930"). Years (1000–2099 with no separator), the day of a date ("11 de julio"),
 * ordinals, times and amounts with a currency sign come back as they are.
 */
export function spellOutSpanishNumberWord(raw: string, next = '', next2 = '', prev = ''): string {
  const m = String(raw || '').match(/^([¿¡(«"“']*)(\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,](\d{1,2}))?(\s?%)?([.,;:!?)»"”'…]*)$/);
  if (!m) return raw;
  const [, lead, intPart, dec, pct, tail] = m;
  const plain = intPart.replace(/[.,]/g, '');
  const n = Number(plain);
  if (!Number.isFinite(n)) return raw;
  const nextWord = String(next || '').replace(/[^\p{L}]/gu, '');
  // A year stays in digits ("en 1930"), unless it counts things ("1046 pieles": a plural noun right after it)
  const afterYearWord = /^(en|hacia|desde|durante|año)$/i.test(String(prev || '').replace(/[^\p{L}]/gu, ''));
  const countsThings =
    !tail && !afterYearWord && nextWord.length >= 4 && /s$/.test(nextWord) && !/mos$/.test(nextWord) && nextWord === nextWord.toLowerCase() && !ES_NOT_A_NOUN.test(nextWord);
  if (!dec && !pct && intPart === plain && /^(1\d{3}|20\d{2})$/.test(plain) && !countsThings) return raw;
  if (!dec && !pct && n >= 1 && n <= 31 && /^de$/i.test(nextWord) && ES_MONTH_WORD.test(String(next2 || ''))) return raw;
  // Said alone when the sentence ends on it or what follows is not a noun
  const alone = Boolean(tail) || !nextWord || ES_NOT_A_NOUN.test(nextWord) || Boolean(dec) || Boolean(pct);
  // "200 mil personas": the noun is the word after «mil»; before «millones» it is always masculine
  const counted = /^mil$/i.test(nextWord) ? String(next2 || '') : nextWord;
  const feminine = !alone && !/^mill[oó]n(es)?$/i.test(nextWord) && spanishNounIsFeminine(counted);
  let words = spanishNumberWords(n, { feminine, one: alone ? 'uno' : feminine ? 'una' : 'un' });
  // ("15,40" is said "quince coma cuarenta"; "0,05", "cero coma cero cinco")
  if (dec) words += ` coma ${dec.length === 2 && dec[0] !== '0' ? spanishNumberWords(Number(dec)) : dec.split('').map((d) => ES_ONES[Number(d)]).join(' ')}`;
  if (pct) words += ' por ciento';
  // "2.000.000 personas" is said "dos millones de personas"
  if (!alone && n >= 1e6 && n % 1e6 === 0 && !/^mill/i.test(nextWord)) words += ' de';
  return `${lead}${words}${tail}`;
}
