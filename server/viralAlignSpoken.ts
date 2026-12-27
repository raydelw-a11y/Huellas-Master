/**
 * Spoken-length estimation for forced-alignment word guards (12/26/2026).
 *
 * Why this exists:
 * `makeTrackCueWordAligner` clamps words whose recognizer span looks abnormally long (e.g. a word the recognizer
 * missed that swallowed a neighbouring 3-second pause). Counting raw alphanumeric characters (`norm(word).length`)
 * worked for ordinary words, but broke numeric tokens whose spoken form is 4-8× longer than their digits:
 *   - "1897" (4 chars) is spoken "eighteen ninety-seven" (19 letters, ~1.10 s) -> was chopped to 0.36 s!
 *   - "1921." / "1941," / "1929" (~1.01-1.20 s) -> all chopped to 0.36 s, opening fake >1 s gaps so
 *     `tightenPauses` amputated the final syllable ("189-", "1920", "January 1940", "since 1920-").
 *   - "42%", "$16", "1,046", "3,439", "400,000", "1.50" suffered the exact same truncation (168 hits across docs).
 *
 * Expanding numeric tokens to their approximate spoken letters keeps non-digit words 100% identical while
 * preserving full spoken durations for years, percentages, currencies, ordinals and large numbers in EN & ES.
 */
import { englishNumberWords, spanishNumberWords } from '../src/utils/translationRules';

export type AlignSpokenLang = 'es' | 'en';
export type AlignWordLike = readonly [string, number, number, ...unknown[]];

const EN_DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const ES_DIGITS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve'];

function normAlphaNum(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ]/g, '');
}

function speakEnglishYear(n: number): string {
  // 2000..2009 -> "two thousand [four]"; 1900 -> "nineteen hundred"; 1905 -> "nineteen oh five"; 1897 -> "eighteen ninety-seven"
  if (n >= 2000 && n <= 2009) return englishNumberWords(n);
  const hi = Math.floor(n / 100);
  const lo = n % 100;
  if (lo === 0) return `${englishNumberWords(hi)} hundred`;
  if (lo < 10) return `${englishNumberWords(hi)} oh ${englishNumberWords(lo)}`;
  return `${englishNumberWords(hi)} ${englishNumberWords(lo)}`;
}

function expandNumericPiece(piece: string, lang: AlignSpokenLang): string {
  const m = piece.match(/^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(st|nd|rd|th)?$/i);
  if (!m) return piece;
  const [, intRaw, decRaw, ordSuffix] = m;
  const hasComma = intRaw.includes(',');
  const plain = intRaw.replace(/,/g, '');
  const n = Number(plain);
  if (!Number.isFinite(n) || n < 0 || n >= 1e12) return piece;

  let spoken = '';
  const isFourDigitYear = !decRaw && !ordSuffix && !hasComma && /^(1\d{3}|20\d{2})$/.test(plain);
  if (isFourDigitYear) {
    spoken = lang === 'es' ? spanishNumberWords(n) : speakEnglishYear(n);
  } else {
    spoken = lang === 'es' ? spanishNumberWords(n) : englishNumberWords(n);
  }
  if (decRaw) {
    const digWords = (lang === 'es' ? ES_DIGITS : EN_DIGITS);
    const sep = lang === 'es' ? ' coma ' : ' point ';
    spoken += sep + decRaw.split('').map((d) => digWords[Number(d)] || d).join(' ');
  }
  if (ordSuffix) {
    spoken += lang === 'es' ? 'imo' : 'eth';
  }
  return spoken;
}

/**
 * Estimated number of spoken letters for a forced-alignment token.
 * Non-digit tokens return exact `normAlphaNum(rawWord).length` (zero change for ordinary words).
 */
export function spokenLetterCountForAlignToken(rawWord: string, lang: AlignSpokenLang = 'en'): number {
  const raw = String(rawWord || '');
  const baseLen = normAlphaNum(raw).length;
  if (!/\d/.test(raw)) return baseLen;

  let expanded = raw;
  // Currency & unit symbols spoken aloud even though normAlphaNum strips punctuation
  expanded = expanded.replace(/\$/g, lang === 'es' ? ' dolares ' : ' dollars ');
  expanded = expanded.replace(/£/g, lang === 'es' ? ' libras ' : ' pounds ');
  expanded = expanded.replace(/€/g, ' euros ');
  expanded = expanded.replace(/%/g, lang === 'es' ? ' por ciento ' : ' percent ');
  expanded = expanded.replace(/°\s*[FC]\b|°/gi, lang === 'es' ? ' grados ' : ' degrees ');
  // Expand every numeric chunk (handles standalone years, comma-separated counts, decimals, ordinals, hyphenated compounds)
  expanded = expanded.replace(
    /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(st|nd|rd|th)?/gi,
    (whole) => ` ${expandNumericPiece(whole, lang)} `
  );

  return Math.max(baseLen, normAlphaNum(expanded).length);
}

/**
 * Clamps only genuinely stretched recognizer words (e.g. a word missed by alignment that absorbed a neighbouring
 * pause) using spoken letter length so years and numeric tokens are never truncated mid-syllable.
 */
export function resolveAlignedWordTimes(
  alignWords: ReadonlyArray<AlignWordLike>,
  lang: AlignSpokenLang = 'en'
): Array<[number, number]> {
  const nominalSec = (letters: number, hasDigit: boolean) =>
    Math.max(0.15, Math.min(hasDigit ? 2.2 : 0.9, 0.1 + 0.065 * letters));

  return alignWords.map((w, i) => {
    let s = Number(w[1]);
    let e = Number(w[2]);
    const raw = String(w[0] ?? '');
    const hasDigit = /\d/.test(raw);
    const letters = spokenLetterCountForAlignToken(raw, lang);
    if (e - s > Math.max(1, 0.25 + 0.11 * letters)) {
      const afterPause = i === 0 || Number(alignWords[i - 1][3]) > 0;
      const beforePause = Number(w[3]) > 0;
      const cap = nominalSec(letters, hasDigit);
      if (afterPause && !beforePause) s = e - cap;
      else e = s + cap;
    }
    return [s, e];
  });
}
