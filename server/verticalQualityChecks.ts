/**
 * Automatic quality checks for vertical videos (Shorts / Reels / TikTok / Rumble):
 * 1) Voice-to-caption parity (`checkVoiceCaptionParity`): blocks renders when `display` / `en.display`
 *    changes real words OR numeric values/positions relative to `text` / `en.text`.
 * 2) Oldstyle-figure caption font warning (`checkCaptionFontOldstyle`): warns when `captionFont` uses
 *    oldstyle/tiny numerals (e.g. `im_fell`).
 * 3) Rendered ASS coverage (`verifyAssSubtitlesCoverWords`): verifies every spoken word is actually
 *    painted visibly (`layer >= 2`, non-transparent, `end > start`) in order and multiplicity.
 * 4) Local Vision/OCR title check (`runVerticalTitleCheck`): runs `vertical_title_check` under
 *    `taskpolicy -c utility` (0 cr, advisory-only `AVISO` mode) to flag `titleOverFace` and `missingTopTitle`.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface VoiceCaptionMismatch {
  lineIndex: number;
  lang: 'es' | 'en';
  spoken: string;
  displayed: string;
  addedWords: string[];
  removedWords: string[];
  message: string;
}

export interface VoiceCaptionParityResult {
  ok: boolean;
  mismatches: VoiceCaptionMismatch[];
}

export interface CaptionFontWarning {
  ok: boolean;
  font: string;
  warning: string;
}

export interface VerticalTitleCheckResult {
  ok: boolean;
  skipped?: boolean;
  titleOverFace: boolean;
  missingTopTitle: boolean;
  warnings: string[];
  raw?: any;
  error?: string;
}

export interface VerticalCaptionCheckResult {
  ok: boolean;
  skipped?: boolean;
  smallCaptionDigits: boolean;
  medianInkRatio: number | null;
  mixedSampleCount: number;
  warnings: string[];
  raw?: any;
  error?: string;
}

export interface MusicBedCheckResult {
  ok: boolean;
  skipped?: boolean;
  noRealMusicBed: boolean;
  mode: 'stem' | 'mp4';
  reasons: string[];
  metrics?: Record<string, number>;
  warnings: string[];
  raw?: any;
  error?: string;
}

export interface VoiceMusicBalanceCheckResult {
  ok: boolean;
  skipped?: boolean;
  musicTooLoud: boolean;
  severity: 'alta' | 'media' | null;
  mode: 'stems' | 'mp4';
  estimatedVoiceOverMusicDb: number | null;
  minDb: number;
  method?: string;
  reason?: string;
  metrics?: Record<string, number | null>;
  warnings: string[];
  raw?: any;
  error?: string;
}

export interface TrailingBlackCheckResult {
  ok: boolean;
  skipped?: boolean;
  trailingBlack: boolean;
  severity: 'alta' | 'media' | null;
  trailingBlackSec: number | null;
  blackStartSec: number | null;
  maxAllowedSec: number;
  warnings: string[];
  raw?: any;
  error?: string;
}

export interface SplitCaptionIssue {
  kind: 'mid_cue_sentence_break' | 'leading_dash_fragment' | 'split_short_quote';
  t: string;
  text: string;
}

export interface SplitCaptionCheckResult {
  ok: boolean;
  flagged: boolean;
  cueCount: number;
  affectedCueCount: number;
  issueCount: number;
  issues: SplitCaptionIssue[];
  warnings: string[];
}

const EN_SMALL: Record<string, number> = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const EN_MULT: Record<string, number> = { hundred: 100, thousand: 1000, million: 1_000_000, billion: 1_000_000_000 };

const ES_SMALL: Record<string, number> = {
  cero: 0, un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, veintiun: 21, veintiuno: 21, veintiuna: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25,
  veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29,
  treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
  cien: 100, ciento: 100, doscientos: 200, doscientas: 200, trescientos: 300, trescientas: 300,
  cuatrocientos: 400, cuatrocientas: 400, quinientos: 500, quinientas: 500, seiscientos: 600, seiscientas: 600,
  setecientos: 700, setecientas: 700, ochocientos: 800, ochocientas: 800, novecientos: 900, novecientas: 900,
};
const ES_MULT: Record<string, number> = { mil: 1000, millon: 1_000_000, millones: 1_000_000, billon: 1_000_000_000_000, billones: 1_000_000_000_000 };

/**
 * Exact decimal-by-power-of-10 scaling using string arithmetic (Skeptic #3):
 * avoids IEEE-754 float drift such as `4.1 * 1_000_000 === 4099999.9999999995`.
 */
function canonicalDecimalString(raw: string): string {
  const s = String(raw || '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) return s;
  const [intRaw, fracRaw = ''] = s.split('.');
  const intPart = intRaw.replace(/^0+(?=\d)/, '') || '0';
  const fracPart = fracRaw.replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

function scaleDecimalByPowerOf10(raw: string, mult: number): string {
  const norm = canonicalDecimalString(raw);
  const exp = Math.round(Math.log10(mult));
  if (!Number.isInteger(exp) || exp <= 0 || Math.pow(10, exp) !== mult) {
    return canonicalDecimalString(String(Number(norm) * mult));
  }
  const [intPart, fracPart = ''] = norm.split('.');
  if (exp >= fracPart.length) {
    const digits = `${intPart}${fracPart}${'0'.repeat(exp - fracPart.length)}`.replace(/^0+(?=\d)/, '') || '0';
    return digits;
  }
  const splitAt = exp;
  const newInt = `${intPart}${fracPart.slice(0, splitAt)}`.replace(/^0+(?=\d)/, '') || '0';
  const newFrac = fracPart.slice(splitAt).replace(/0+$/, '');
  return newFrac ? `${newInt}.${newFrac}` : newInt;
}

function tokenizeForParity(raw: string, lang: 'es' | 'en'): string[] {
  // Preserve meaningful internal apostrophes (e.g. "we're" !== "were", "it's" !== "its"),
  // collapse language-appropriate thousands separators ("46,000" / "1,234.56" in EN; "46.000" / "1.234,56" in ES; "2 000 000"),
  // keep single-group Spanish `d{1,3},d{3}` (e.g. "46,000" vs "3,141") marked as `d~d` so parity can match
  // EITHER thousands (46000) OR explicit spoken decimal (3.141) without regressions (Skeptic #4),
  // preserve clear decimal numbers ("38,9" / "38.9" -> "38.9"),
  // and keep punctuation boundaries (`|` sentinel) so adjacent numbers across a comma ("diez, dos millones") never merge!
  let s = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’`]/g, "'");

  if (lang === 'en') {
    // In EN, comma groups thousands (46,000; 1,234.56; NEVER leading zero like 0,005) while dot is decimal (38.9; 3.141)
    s = s.replace(/\b[1-9]\d{0,2}(?:,\d{3})+(?=\.\d|\b|[^\d,])/g, (m) => m.replace(/,/g, ''));
  } else {
    // In ES, dot groups thousands (46.000; 1.234,56; NEVER leading zero like 0.005 — Skeptic R3 #4);
    // multi-group comma (1,000,000) or comma+dot (1,234.56) are thousands;
    // single-group `[1-9]\d{0,2},d{3}` (e.g. "46,000" or "3,141") is preserved as `A~B` for exact disambiguation.
    s = s
      .replace(/\b[1-9]\d{0,2}(?:\.\d{3})+(?=,\d|\b|[^\d.])/g, (m) => m.replace(/\./g, ''))
      .replace(/\b[1-9]\d{0,2}(?:,\d{3})+(?=\.\d)/g, (m) => m.replace(/,/g, ''))
      .replace(/\b[1-9]\d{0,2}(?:,\d{3}){2,}(?=\b|[^\d,])/g, (m) => m.replace(/,/g, ''))
      .replace(/\b([1-9]\d{0,2}),(\d{3})(?=\b|[^\d,])/g, '$1~$2');
  }

  const normalized = s
    .replace(/(\d) (?=\d{3}(?:\b|[^\d]))/g, '$1')
    // Normalize decimal comma between digits (e.g. "38,9" -> "38.9") while leaving "38, 9" as punctuation
    .replace(/(?<=\d),(?=\d)/g, '.')
    // Keep sentence/clause punctuation as boundary sentinels, without breaking decimal dots inside digits
    .replace(/(?<!\d)\.(?!\d)|(?<=\d)\.(?!\d)|(?<!\d)\.(?=\d)|[,;:!?—–]+/g, ' | ')
    .replace(/[^a-z0-9'.~|]+/g, ' ')
    .replace(/(^|\s)'+|'+(\s|$)/g, ' ')
    .trim();
  if (!normalized) return [];
  return normalized.split(/\s+/).filter(Boolean);
}

/**
 * Parses spoken fractional digits after a decimal word ("point" in EN, "coma"/"punto" in ES).
 * Supports both digit-by-digit ("three point one four" -> "14", "zero point zero five" -> "05")
 * and compound spoken decimals ("thirty-eight point nine" -> "9", "treinta y ocho coma veinticinco" -> "25").
 */
function parseSpokenDecimalFraction(
  tokens: string[],
  start: number,
  lang: 'es' | 'en'
): { fracStr: string; end: number } | null {
  const first = tokens[start];
  if (!first) return null;
  if (/^\d+$/.test(first)) {
    return { fracStr: first, end: start + 1 };
  }
  const small = lang === 'en' ? EN_SMALL : ES_SMALL;
  const joiner = lang === 'en' ? 'and' : 'y';
  const zeroWord = (w: string) => (lang === 'en' ? w === 'zero' || w === 'oh' : w === 'cero');

  let i = start;
  let leadingZeros = '';
  while (i < tokens.length && zeroWord(tokens[i])) {
    leadingZeros += '0';
    i += 1;
  }
  if (i >= tokens.length || small[tokens[i]] === undefined) {
    return leadingZeros ? { fracStr: leadingZeros, end: i } : null;
  }

  // If followed by consecutive single-digit words (0..9), e.g. "one four" -> "14"
  if (small[tokens[i]] >= 0 && small[tokens[i]] <= 9) {
    const nextTok = tokens[i + 1];
    if (nextTok && (zeroWord(nextTok) || (small[nextTok] !== undefined && small[nextTok] >= 0 && small[nextTok] <= 9))) {
      let digits = leadingZeros;
      while (i < tokens.length && small[tokens[i]] !== undefined && small[tokens[i]] >= 0 && small[tokens[i]] <= 9) {
        digits += String(small[tokens[i]]);
        i += 1;
      }
      return { fracStr: digits, end: i };
    }
  }

  // Otherwise parse a single compound number < 1000 (e.g. "veinticinco" -> "25", "ninety five" -> "95")
  let fracVal = 0;
  let lastSmall = -1;
  let consumed = false;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === joiner && consumed) {
      const nxt = tokens[i + 1];
      const nxtSmall = nxt ? small[nxt] : undefined;
      if (lang === 'es' && lastSmall >= 30 && lastSmall <= 90 && lastSmall % 10 === 0 && nxtSmall !== undefined && nxtSmall >= 1 && nxtSmall <= 9) {
        i += 1;
        continue;
      }
      break;
    }
    if (small[tok] !== undefined) {
      const v = small[tok];
      if (consumed && v >= 10 && lastSmall < 100) break;
      if (consumed && v < 10 && lastSmall < 20) break;
      fracVal += v;
      lastSmall = v;
      consumed = true;
      i += 1;
      continue;
    }
    break;
  }
  if (!consumed) return leadingZeros ? { fracStr: leadingZeros, end: i } : null;
  return { fracStr: `${leadingZeros}${fracVal}`, end: i };
}

/**
 * Parses a language-specific spoken or written number phrase starting at `tokens[start]`
 * into its exact numeric value (`#1910`, `#38.9`, `#1000`, `#2000000`), handling:
 * - EN years ("nineteen ten" -> 1910, "seventeen sixteen" -> 1716, "eighteen oh five" -> 1805)
 * - EN "a thousand" / "a hundred" / "a million" -> 1000 / 100 / 1000000
 * - ES "mil setecientos quince" -> 1715, "dos millones de" -> 2000000 (optional trailing "de" before noun)
 * - Decimals in EN ("thirty-eight point nine" -> 38.9) and ES ("treinta y ocho coma/punto nueve" -> 38.9)
 */
function parseNumberSpan(
  tokens: string[],
  start: number,
  lang: 'es' | 'en'
): { tok: string; end: number; hadMillionOrBillion: boolean } | null {
  const first = tokens[start];
  if (!first) return null;

  const multMap = lang === 'en' ? EN_MULT : ES_MULT;
  const isDecimalWord = (w: string | undefined) =>
    Boolean(w && (lang === 'en' ? w === 'point' : w === 'coma' || w === 'punto'));

  // Ambiguous ES single-group `A~BBB` (e.g. "46,000" -> thousands #46000; "1,234 millones" -> #1234000000 or decimal #1234000;
  // "0,005" -> strictly decimal #0.005, NEVER thousands #5! Skeptic R2 #3)
  const ambigMatch = /^(\d{1,3})~(\d{3})$/.exec(first);
  if (ambigMatch) {
    const intPart = ambigMatch[1];
    const fracPart = ambigMatch[2];
    const decRaw = canonicalDecimalString(`${intPart}.${fracPart}`);
    const hasOriginalFrac = decRaw.includes('.');
    let idx = start + 1;
    let decTok = decRaw;
    let hadBig = false;
    // Leading zero (`0,005`) can NEVER be a thousands group in Spanish
    if (/^0+$/.test(intPart)) {
      if (tokens[idx] && multMap[tokens[idx]]) {
        const m = multMap[tokens[idx]];
        decTok = scaleDecimalByPowerOf10(decTok, m);
        if (m >= 1_000_000) hadBig = true;
        idx += 1;
      }
      return { tok: `#${decTok}`, end: idx, hadMillionOrBillion: hadBig };
    }
    let thTok = canonicalDecimalString(`${intPart}${fracPart}`);
    hadBig = Number(thTok) >= 1_000_000;
    if (tokens[idx] && multMap[tokens[idx]]) {
      const m = multMap[tokens[idx]];
      thTok = scaleDecimalByPowerOf10(thTok, m);
      decTok = scaleDecimalByPowerOf10(decTok, m);
      if (m >= 1_000_000) hadBig = true;
      idx += 1;
    }
    // Preserve `hasOriginalFrac` (`d:` prefix) BEFORE scaling so "1,234 millones" -> decimal 1234000 still matches!
    const decBranch = hasOriginalFrac ? `d:${decTok}` : decTok;
    return { tok: `#?${thTok}|${decBranch}`, end: idx, hadMillionOrBillion: hadBig };
  }

  // Already a numeric token (e.g. "1910", "46000", "38.9")
  if (/^\d+(?:\.\d+)?$/.test(first)) {
    let valStr = canonicalDecimalString(first);
    let idx = start + 1;
    let hadBig = Number(valStr) >= 1_000_000;
    if (!first.includes('.') && isDecimalWord(tokens[idx])) {
      const frac = parseSpokenDecimalFraction(tokens, idx + 1, lang);
      if (frac) {
        valStr = canonicalDecimalString(`${valStr}.${frac.fracStr}`);
        idx = frac.end;
      }
    }
    if (tokens[idx] && multMap[tokens[idx]]) {
      const m = multMap[tokens[idx]];
      valStr = scaleDecimalByPowerOf10(valStr, m);
      if (m >= 1_000_000) hadBig = true;
      idx += 1;
    }
    return { tok: `#${valStr}`, end: idx, hadMillionOrBillion: hadBig };
  }

  const small = lang === 'en' ? EN_SMALL : ES_SMALL;
  const mult = multMap;
  const joiner = lang === 'en' ? 'and' : 'y';

  // EN "a hundred" / "a thousand" / "a million"
  let i = start;
  let total = 0;
  let current = 0;
  let consumed = false;
  let hadBig = false;

  if (lang === 'en' && first === 'a' && tokens[start + 1] && mult[tokens[start + 1]]) {
    current = 1;
    i = start + 1;
    consumed = true;
  }

  // EN two-part spoken years: "nineteen ten" (19, 10 -> 1910), "seventeen sixteen" (17, 16 -> 1716), "nineteen oh five" (19, 0, 5 -> 1905)
  if (lang === 'en' && !consumed && small[first] !== undefined && small[first] >= 11 && small[first] <= 29) {
    const next = tokens[start + 1];
    if (next && small[next] !== undefined && small[next] >= 10 && small[next] <= 99 && !(tokens[start + 2] && mult[tokens[start + 2]])) {
      let yr = small[first] * 100 + small[next];
      let endIdx = start + 2;
      if (small[next] >= 20 && tokens[endIdx] && small[tokens[endIdx]] !== undefined && small[tokens[endIdx]] >= 1 && small[tokens[endIdx]] <= 9) {
        yr += small[tokens[endIdx]];
        endIdx += 1;
      }
      return { tok: `#${yr}`, end: endIdx, hadMillionOrBillion: false };
    }
    if (next === 'oh' && tokens[start + 2] && small[tokens[start + 2]] !== undefined && small[tokens[start + 2]] >= 1 && small[tokens[start + 2]] <= 9) {
      return { tok: `#${small[first] * 100 + small[tokens[start + 2]]}`, end: start + 3, hadMillionOrBillion: false };
    }
  }

  let lastSmallVal = -1;
  let lastMultVal = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === joiner && consumed) {
      const nxt = tokens[i + 1];
      const nxtSmall = nxt ? small[nxt] : undefined;
      if (lang === 'es') {
        // Spanish "y" ONLY joins tens (30..90) with units (1..9), NEVER ranges like "entre dos y tres"
        if (lastSmallVal >= 30 && lastSmallVal <= 90 && lastSmallVal % 10 === 0 && nxtSmall !== undefined && nxtSmall >= 1 && nxtSmall <= 9) {
          i += 1;
          continue;
        }
      } else {
        // English "and" ONLY joins >= 100 ("one hundred and twenty") with < 100, NEVER "between two and three"
        if ((lastMultVal >= 100 || (total >= 100 && current === 0)) && nxtSmall !== undefined && nxtSmall > 0 && nxtSmall < 100) {
          i += 1;
          continue;
        }
      }
      break;
    }
    if (small[tok] !== undefined) {
      const v = small[tok];
      // Prevent merging two unrelated standalone small numbers (e.g. "dos tres")
      if (consumed && lastMultVal === 0 && v >= 10 && lastSmallVal < 100) break;
      if (consumed && lastMultVal === 0 && v < 10 && lastSmallVal < 20) break;
      current += v;
      lastSmallVal = v;
      lastMultVal = 0;
      consumed = true;
      i += 1;
      continue;
    }
    if (mult[tok] !== undefined) {
      const m = mult[tok];
      if (m === 100) {
        current = (current === 0 ? 1 : current) * 100;
      } else if (m >= 1_000_000 && total > 0 && total < m) {
        // Hierarchical multiplier: e.g. Spanish "mil millones" -> (1000 + 0) * 1_000_000 = 1_000_000_000
        total = (total + current) * m;
        current = 0;
        hadBig = true;
      } else {
        total += (current === 0 ? 1 : current) * m;
        current = 0;
        if (m >= 1_000_000) hadBig = true;
      }
      lastMultVal = m;
      lastSmallVal = -1;
      consumed = true;
      i += 1;
      continue;
    }
    break;
  }

  if (!consumed) return null;
  let valStr = String(total + current);
  // Handle spoken decimals like "treinta y ocho coma nueve" (38.9) or "four point one million" (4100000, exact!)
  if (isDecimalWord(tokens[i])) {
    const frac = parseSpokenDecimalFraction(tokens, i + 1, lang);
    if (frac) {
      valStr = canonicalDecimalString(`${valStr}.${frac.fracStr}`);
      i = frac.end;
      if (tokens[i] && mult[tokens[i]]) {
        const m = mult[tokens[i]];
        valStr = scaleDecimalByPowerOf10(valStr, m);
        if (m >= 1_000_000) hadBig = true;
        i += 1;
      }
    }
  }
  return { tok: `#${valStr}`, end: i, hadMillionOrBillion: hadBig };
}

/**
 * Canonicalizes a sentence into an ordered sequence of words and exact numeric value tokens (`#1910`).
 * Strictly language-scoped so English "once" is never treated as Spanish 11, apostrophes are preserved,
 * and spoken numbers like "a thousand" or "dos millones de" normalize to `#1000` / `#2000000`.
 */
export function canonicalizeParityTokens(raw: string, lang: 'es' | 'en'): string[] {
  const tokens = tokenizeForParity(raw, lang);
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i] === '|') {
      i += 1;
      continue;
    }
    // In English, "once" is an adverb, never a number; in Spanish "un/una" before a non-number noun can be an article.
    if (lang === 'es' && (tokens[i] === 'un' || tokens[i] === 'una')) {
      const nxt = tokens[i + 1];
      if (!nxt || (ES_MULT[nxt] === undefined && ES_SMALL[nxt] === undefined)) {
        out.push(tokens[i]);
        i += 1;
        continue;
      }
    }
    const parsed = parseNumberSpan(tokens, i, lang);
    if (parsed) {
      out.push(parsed.tok);
      i = parsed.end;
      // In Spanish, "dos millones de personas" -> "2,000,000 personas": skip optional "de" right after >= 1,000,000
      if (lang === 'es' && parsed.hadMillionOrBillion && tokens[i] === 'de') {
        i += 1;
      }
      continue;
    }
    out.push(tokens[i]);
    i += 1;
  }
  return out;
}

function multisetDiff(a: string[], b: string[]): { onlyInA: string[]; onlyInB: string[] } {
  const counts = new Map<string, number>();
  for (const w of a) counts.set(w, (counts.get(w) || 0) + 1);
  const onlyInB: string[] = [];
  for (const w of b) {
    const c = counts.get(w) || 0;
    if (c > 0) counts.set(w, c - 1);
    else onlyInB.push(w);
  }
  const onlyInA: string[] = [];
  for (const [w, c] of counts.entries()) {
    for (let i = 0; i < c; i += 1) onlyInA.push(w);
  }
  return { onlyInA, onlyInB };
}

function parityTokenMatches(a: string, b: string): boolean {
  if (a === b) return true;
  // Ambiguous ES single-group `A,BBB` token (`#?46000|46`, `#?3141|d:3.141`, or `#?1234000000|d:1234000`):
  // matches thousands (`#46000`) OR an originally non-integer decimal branch (`d:...`),
  // NEVER matching an integer `#46` against `"46,000"`.
  const matchAmbig = (ambig: string, concrete: string): boolean => {
    if (!ambig.startsWith('#?') || !concrete.startsWith('#') || concrete.startsWith('#?')) return false;
    const [thVal, decRaw] = ambig.slice(2).split('|');
    const cVal = concrete.slice(1);
    if (cVal === thVal) return true;
    if (decRaw && decRaw.startsWith('d:') && cVal === decRaw.slice(2)) return true;
    return false;
  };
  return matchAmbig(a, b) || matchAmbig(b, a);
}

/**
 * Checks that every line in a vertical recipe (`text` vs `display` and `en.text` vs `en.display`)
 * keeps the exact same words AND numeric values/positions between spoken narration and on-screen captions.
 */
export function checkVoiceCaptionParity(recipe: any): VoiceCaptionParityResult {
  const mismatches: VoiceCaptionMismatch[] = [];
  const lines: any[] = Array.isArray(recipe?.lines) ? recipe.lines : [];

  const checkPair = (lineIndex: number, lang: 'es' | 'en', spokenRaw: unknown, displayRaw: unknown) => {
    const spoken = String(spokenRaw || '').trim();
    const displayed = String(displayRaw || '').trim();
    if (!spoken || !displayed || spoken === displayed) return;
    const spokenToks = canonicalizeParityTokens(spoken, lang);
    const displayToks = canonicalizeParityTokens(displayed, lang);
    const sameExact =
      spokenToks.length === displayToks.length &&
      spokenToks.every((t, idx) => parityTokenMatches(t, displayToks[idx]));
    if (!sameExact) {
      const { onlyInA: removedWords, onlyInB: addedWords } = multisetDiff(spokenToks, displayToks);
      const detailParts: string[] = [];
      if (removedWords.length) detailParts.push(`quita: ${removedWords.slice(0, 6).join(', ')}`);
      if (addedWords.length) detailParts.push(`añade: ${addedWords.slice(0, 6).join(', ')}`);
      if (!detailParts.length) detailParts.push('cambia el orden de las palabras');
      mismatches.push({
        lineIndex,
        lang,
        spoken,
        displayed,
        addedWords,
        removedWords,
        message: `Línea ${lineIndex + 1} (${lang.toUpperCase()}): el subtítulo (display) difiere de la voz (${detailParts.join('; ')}).`,
      });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (!ln || typeof ln !== 'object') continue;
    checkPair(i, 'es', ln.text, ln.display);
    if (ln.en && typeof ln.en === 'object') {
      checkPair(i, 'en', ln.en.text, ln.en.display);
    }
  }

  return { ok: mismatches.length === 0, mismatches };
}

// CoreText audit of all 46 fonts in data/fonts/ (Video Auditor 12/30/2026):
// 9 TTF files use oldstyle/short digits (minR <= 0.84, with 3/4/5/7/9 hanging below baseline):
// IMFeENsc28P.ttf (0.56), CinzelDecorative-Bold.ttf (0.66), UncialAntiqua-Regular.ttf (0.72),
// PlayfairDisplay-Bold.ttf (0.74), Almendra-Bold.ttf (0.76), Georgia.ttf / Georgia-Bold.ttf (0.78),
// ZillaSlab-Bold.ttf (0.80), Metamorphous-Regular.ttf (0.84).
const OLDSTYLE_FIGURE_FONTS = new Set([
  'im_fell',
  'im_fell_english',
  'im_fell_english_sc',
  'im_fell_dw_pica',
  'imfeensc28p',
  'cinzel_decorative',
  'cinzeldecorative_bold',
  'uncial_antiqua',
  'uncialantiqua_regular',
  'playfair',
  'playfair_display',
  'playfairdisplay_bold',
  'almendra',
  'almendra_bold',
  'georgia',
  'georgia_bold',
  'zilla_slab',
  'zillaslab_bold',
  'metamorphous',
  'metamorphous_regular',
  'eb_garamond',
  'cormorant',
  'cormorant_garamond',
]);

export function checkCaptionFontOldstyle(captionFont: unknown): CaptionFontWarning {
  const font = String(captionFont || '').trim();
  const base = font.replace(/\.(?:ttf|otf|woff2?)$/i, '');
  const norm = base.toLowerCase().replace(/[\s-]+/g, '_');
  const isOldstyle = Boolean(
    norm &&
      (OLDSTYLE_FIGURE_FONTS.has(norm) ||
        norm.startsWith('im_fell'))
  );
  if (!isOldstyle) return { ok: true, font, warning: '' };
  return {
    ok: false,
    font,
    warning: `AVISO (cifras oldstyle): la fuente de subtítulos «${font}» usa cifras oldstyle/cortas (difíciles de leer en fechas y números); considera cambiar a una fuente con cifras alineadas (p. ej. fjalla_one, bebas_neue o cinzel).`,
  };
}

export interface AssCoverageResult {
  ok: boolean;
  missingWords: string[];
  message: string;
}

function parseAssTimeToSec(raw: string): number {
  const m = /^(\d+):(\d{2}):(\d{2})\.(\d{1,3})$/.exec(String(raw || '').trim());
  if (!m) return NaN;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(2, '0')) / 100;
}

function normCaptionToken(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z0-9']+/g, '')
    .replace(/^'+|'+$/g, '')
    .trim();
}

/**
 * Extracts ONLY visible text tokens from an ASS Dialogue text field by tracking cumulative
 * `\alpha&H..&` / `\1a&H..&` state across `{...}` override blocks (Skeptic R1 #5).
 */
export function extractVisibleAssTokens(rawText: string): string[] {
  let alphaHidden = false;
  let visibleBuf = '';
  let i = 0;
  const s = String(rawText || '');
  while (i < s.length) {
    if (s[i] === '{') {
      const end = s.indexOf('}', i + 1);
      if (end < 0) break;
      const tags = s.slice(i + 1, end);
      // Reset tag `\r` restores default visible alpha
      if (/\\r(?![a-z])/i.test(tags)) alphaHidden = false;
      const alphaMatches = tags.matchAll(/\\(?:alpha|1a)&H([0-9a-f]{2})&/gi);
      for (const m of alphaMatches) {
        alphaHidden = parseInt(m[1], 16) >= 0xf0;
      }
      i = end + 1;
      continue;
    }
    const nextBrace = s.indexOf('{', i);
    const chunk = nextBrace < 0 ? s.slice(i) : s.slice(i, nextBrace);
    if (!alphaHidden) visibleBuf += chunk;
    i = nextBrace < 0 ? s.length : nextBrace;
  }
  return visibleBuf
    .replace(/\\N/g, ' ')
    .split(/\s+/)
    .map(normCaptionToken)
    .filter(Boolean);
}

/**
 * Verifies that the actual rendered `.ass` subtitle events (`Dialogue:` on `OpusMain`, `layer >= 2`)
 * draw EVERY spoken word visibly (`end > start`, non-transparent) in exact order and multiplicity.
 */
export function verifyAssSubtitlesCoverWords(
  assContent: string,
  expectedWords: ReadonlyArray<{ word: string }>,
  opts: { maxDurSec?: number } = {}
): AssCoverageResult {
  const expected: string[] = [];
  for (const w of expectedWords || []) {
    const clean = normCaptionToken(w?.word || '');
    if (clean) expected.push(clean);
  }
  if (expected.length === 0) return { ok: true, missingWords: [], message: '' };

  const maxDurSec = typeof opts.maxDurSec === 'number' && Number.isFinite(opts.maxDurSec) && opts.maxDurSec > 0
    ? opts.maxDurSec
    : Number.POSITIVE_INFINITY;

  // Skeptic R2 #1, #2, #5:
  // - Reject any event whose start lies outside the actual video duration (`startSec >= maxDurSec - 0.01`).
  // - Track temporal contiguity (`startSec <= prevEndSec + 0.08`):
  //   * Two events separated in time (e.g. "NO" at 1 s and "NO" at 5 s) are distinct blocks -> both counted!
  //   * Contiguous events within one visual block where `lineToks` equals or extends `prevToks` (progressive reveal
  //     like `["never"]` -> `["never", "again"]`) contribute ONLY the newly revealed suffix (`lineToks.slice(prevToks.length)`),
  //     so words staying on screen are NEVER double-counted!
  const paintedStream: string[] = [];
  let prevToks: string[] = [];
  let prevEndSec = -1;
  for (const line of String(assContent || '').split(/\r?\n/)) {
    if (!line.startsWith('Dialogue:')) continue;
    const body = line.slice('Dialogue:'.length).trim();
    const parts = body.split(',');
    if (parts.length < 10) continue;
    const layer = Number(parts[0].trim());
    if (!Number.isFinite(layer) || layer < 2) continue;
    const style = parts[3].trim();
    if (style !== 'OpusMain') continue;
    const startSec = parseAssTimeToSec(parts[1]);
    const endSec = parseAssTimeToSec(parts[2]);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
    if (startSec >= maxDurSec - 0.01) continue;
    const rawText = parts.slice(9).join(',');
    const lineToks = extractVisibleAssTokens(rawText);
    if (lineToks.length === 0) continue;

    const isContiguous = prevEndSec >= 0 && startSec <= prevEndSec + 0.08;
    const isPrefixExtension =
      isContiguous &&
      prevToks.length > 0 &&
      lineToks.length >= prevToks.length &&
      prevToks.every((t, idx) => lineToks[idx] === t);

    if (isPrefixExtension) {
      // Only emit the newly revealed suffix words (0 if identical highlight transition of the same chunk)
      for (let k = prevToks.length; k < lineToks.length; k += 1) {
        paintedStream.push(lineToks[k]);
      }
    } else {
      for (const t of lineToks) paintedStream.push(t);
    }
    prevToks = lineToks;
    prevEndSec = endSec;
  }

  // Match `expected` as an ordered subsequence, consuming each newly painted occurrence strictly ONCE.
  const missingWords: string[] = [];
  let cursor = 0;
  for (const w of expected) {
    let foundAt = -1;
    for (let j = cursor; j < paintedStream.length; j += 1) {
      if (paintedStream[j] === w) {
        foundAt = j;
        break;
      }
    }
    if (foundAt >= 0) {
      cursor = foundAt + 1;
    } else {
      missingWords.push(w);
    }
  }

  if (missingWords.length === 0) return { ok: true, missingWords: [], message: '' };
  const sample = [...new Set(missingWords)].slice(0, 8).join(', ');
  return {
    ok: false,
    missingWords,
    message: `Faltan ${missingWords.length} palabra(s) de la voz en los subtítulos pintados (.ass): ${sample}.`,
  };
}

export const DEFAULT_VERTICAL_TITLE_CHECK_BIN = path.join(
  os.homedir(),
  'claude',
  'fallos-clips',
  'prototipos',
  'vertical_title_check'
);

/**
 * Advisory-only (`AVISO`) local Vision/OCR check for vertical videos (`vertical_title_check`).
 * Runs under `taskpolicy -c utility` (0 cr, <150 MB RAM). Never throws and never hard-blocks.
 */
export function runVerticalTitleCheck(
  videoPath: string,
  opts: { binPath?: string; timeoutMs?: number } = {}
): Promise<VerticalTitleCheckResult> {
  const bin = opts.binPath || DEFAULT_VERTICAL_TITLE_CHECK_BIN;
  if (!videoPath || !fs.existsSync(videoPath)) {
    return Promise.resolve({ ok: true, skipped: true, titleOverFace: false, missingTopTitle: false, warnings: [] });
  }
  if (!fs.existsSync(bin)) {
    return Promise.resolve({ ok: true, skipped: true, titleOverFace: false, missingTopTitle: false, warnings: [] });
  }
  const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
  const cmd = useTp ? '/usr/sbin/taskpolicy' : bin;
  const args = useTp ? ['-c', 'utility', bin, videoPath] : [videoPath];
  const timeoutMs = Math.max(5000, opts.timeoutMs ?? 90_000);

  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve({
          ok: true,
          skipped: true,
          titleOverFace: false,
          missingTopTitle: false,
          warnings: [],
          error: String(err?.message || err).slice(0, 200),
        });
        return;
      }
      try {
        const text = String(stdout || '').trim();
        const jsonStart = text.indexOf('{');
        const parsed = jsonStart >= 0 ? JSON.parse(text.slice(jsonStart)) : null;
        if (!parsed || typeof parsed !== 'object') {
          resolve({ ok: true, skipped: true, titleOverFace: false, missingTopTitle: false, warnings: [] });
          return;
        }
        const titleOverFace = Boolean(
          parsed.titleOverFace === true ||
            (Array.isArray(parsed.titleOverFace) && parsed.titleOverFace.length > 0) ||
            parsed.titleOverFace?.detected === true ||
            (Array.isArray(parsed.titleOverFace?.hits) && parsed.titleOverFace.hits.length > 0)
        );
        const missingTopTitle = Boolean(
          parsed.missingTopTitle === true ||
            (Array.isArray(parsed.missingTopTitle) && parsed.missingTopTitle.length > 0) ||
            parsed.missingTopTitle?.detected === true ||
            (Array.isArray(parsed.missingTopTitle?.segments) && parsed.missingTopTitle.segments.length > 0)
        );
        const warnings: string[] = [];
        if (titleOverFace) {
          warnings.push('AVISO (título sobre cara): el detector visual encontró el título inicial tapando un rostro en los primeros segundos.');
        }
        if (missingTopTitle) {
          warnings.push('AVISO (título superior ausente): el detector OCR encontró tramos (≥2 s) sin título superior persistente.');
        }
        resolve({
          ok: warnings.length === 0,
          titleOverFace,
          missingTopTitle,
          warnings,
          raw: parsed,
        });
      } catch (parseErr: any) {
        resolve({
          ok: true,
          skipped: true,
          titleOverFace: false,
          missingTopTitle: false,
          warnings: [],
          error: String(parseErr?.message || parseErr).slice(0, 200),
        });
      }
    });
  });
}

export const DEFAULT_VERTICAL_CAPTION_CHECK_SCRIPT = path.join(
  os.homedir(),
  'claude',
  'fallos-clips',
  'prototipos',
  'vertical_caption_check.py'
);

/**
 * Advisory-only (`AVISO`) local OCR check for small/oldstyle caption digits (`vertical_caption_check.py`).
 * Runs under `taskpolicy -c utility` (0 cr, <15 s). Never throws and never hard-blocks.
 */
export function runVerticalCaptionCheck(
  videoPath: string,
  opts: { scriptPath?: string; pythonBin?: string; timeoutMs?: number } = {}
): Promise<VerticalCaptionCheckResult> {
  const script = opts.scriptPath || DEFAULT_VERTICAL_CAPTION_CHECK_SCRIPT;
  const pythonBin = opts.pythonBin || 'python3';
  const emptySkip = (error?: string): VerticalCaptionCheckResult => ({
    ok: true,
    skipped: true,
    smallCaptionDigits: false,
    medianInkRatio: null,
    mixedSampleCount: 0,
    warnings: [],
    ...(error ? { error } : {}),
  });
  if (!videoPath || !fs.existsSync(videoPath) || !fs.existsSync(script)) {
    return Promise.resolve(emptySkip());
  }
  const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
  const cmd = useTp ? '/usr/sbin/taskpolicy' : pythonBin;
  const args = useTp ? ['-c', 'utility', pythonBin, script, videoPath] : [script, videoPath];
  const timeoutMs = Math.max(5000, opts.timeoutMs ?? 90_000);

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const finish = (res: VerticalCaptionCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(cmd, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const killGroup = () => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(emptySkip(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += String(chunk || '');
    });
    child.on('error', (err) => {
      killGroup();
      finish(emptySkip(String(err?.message || err).slice(0, 200)));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(emptySkip(`exit ${code}`));
        return;
      }
      try {
        const text = String(stdout || '').trim();
        const jsonStart = text.indexOf('{');
        const parsed = jsonStart >= 0 ? JSON.parse(text.slice(jsonStart)) : null;
        if (!parsed || typeof parsed !== 'object' || parsed.skipped) {
          finish(emptySkip());
          return;
        }
        const sd = parsed.smallCaptionDigits || {};
        const flagged = Boolean(sd.flagged === true);
        const medianInkRatio = typeof sd.medianInkRatio === 'number' && Number.isFinite(sd.medianInkRatio) ? sd.medianInkRatio : null;
        const mixedSampleCount = typeof sd.mixedSampleCount === 'number' && Number.isFinite(sd.mixedSampleCount) ? sd.mixedSampleCount : 0;
        const warnings: string[] = [];
        if (flagged) {
          const ratioStr = medianInkRatio !== null ? ` (relación mediana ${medianInkRatio.toFixed(3)} en ${mixedSampleCount} líneas mixtas)` : '';
          warnings.push(
            `AVISO (cifras pequeñas en subtítulos): los números quemados en pantalla se ven más bajos que las letras${ratioStr}; revisa la fuente de subtítulos.`
          );
        }
        finish({
          ok: warnings.length === 0,
          smallCaptionDigits: flagged,
          medianInkRatio,
          mixedSampleCount,
          warnings,
          raw: parsed,
        });
      } catch (parseErr: any) {
        finish(emptySkip(String(parseErr?.message || parseErr).slice(0, 200)));
      }
    });
  });
}

export const DEFAULT_MUSIC_BED_CHECK_SCRIPT = path.join(
  os.homedir(),
  'claude',
  'fallos-clips',
  'prototipos',
  'music_bed_check.mjs'
);

export const DEFAULT_VOICE_MUSIC_BALANCE_SCRIPT = path.join(
  os.homedir(),
  'claude',
  'fallos-clips',
  'prototipos',
  'voice_music_balance_check.mjs'
);

/**
 * Advisory-only (`AVISO`, 0 cr, < 1 s) local Mid/Side + stems check for music overpowering narration voice
 * (`voice_music_balance_check.mjs`, Video Auditor 12/30/2026 03:42 PM for FE-003 v4).
 * Supports `--mode mp4 <video>` (post-render) and `--mode stems <voice> <music>` (pre-render).
 * Runs under `taskpolicy -c utility` using `process.execPath` (node-arm64). Never throws and never hard-blocks.
 */
export function runVoiceMusicBalanceCheck(
  mediaPath: string,
  opts: {
    mode?: 'stems' | 'mp4';
    musicPath?: string;
    musicGain?: number;
    minDb?: number;
    scriptPath?: string;
    nodeBin?: string;
    timeoutMs?: number;
  } = {}
): Promise<VoiceMusicBalanceCheckResult> {
  const mode: 'stems' | 'mp4' = opts.mode || (opts.musicPath ? 'stems' : 'mp4');
  const minDb = Number.isFinite(Number(opts.minDb)) && Number(opts.minDb) > 0 ? Number(opts.minDb) : 14.0;
  const script = opts.scriptPath || DEFAULT_VOICE_MUSIC_BALANCE_SCRIPT;
  const nodeBin = opts.nodeBin || process.execPath;
  const emptySkip = (error: string): VoiceMusicBalanceCheckResult => ({
    ok: true,
    skipped: true,
    musicTooLoud: false,
    severity: null,
    mode,
    estimatedVoiceOverMusicDb: null,
    minDb,
    warnings: [],
    error,
  });
  if (!mediaPath || !fs.existsSync(mediaPath)) {
    return Promise.resolve(emptySkip('archivo multimedia no encontrado'));
  }
  if (mode === 'stems' && (!opts.musicPath || !fs.existsSync(opts.musicPath))) {
    return Promise.resolve(emptySkip('pista musical no encontrada para modo stems'));
  }
  if (!fs.existsSync(script)) {
    return Promise.resolve(emptySkip('comprobador voice_music_balance_check.mjs no encontrado'));
  }
  const resolvedMedia = path.resolve(mediaPath);
  const resolvedMusic = mode === 'stems' && opts.musicPath ? path.resolve(opts.musicPath) : '';
  const scriptArgs =
    mode === 'stems'
      ? [
          script,
          '--mode',
          'stems',
          resolvedMedia,
          resolvedMusic,
          ...(opts.musicGain !== undefined && Number.isFinite(Number(opts.musicGain)) && Number(opts.musicGain) >= 0
            ? ['--music-gain', String(Number(opts.musicGain))]
            : []),
          '--min-db',
          String(minDb),
        ]
      : [script, '--mode', 'mp4', resolvedMedia, '--min-db', String(minDb)];
  const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
  const cmd = useTp ? '/usr/sbin/taskpolicy' : nodeBin;
  const args = useTp ? ['-c', 'utility', nodeBin, ...scriptArgs] : scriptArgs;
  const timeoutMs = Math.max(3000, opts.timeoutMs ?? 30_000);

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const finish = (res: VoiceMusicBalanceCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(cmd, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const killGroup = () => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(emptySkip(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += String(chunk || '');
    });
    child.on('error', (err) => {
      killGroup();
      finish(emptySkip(String(err?.message || err).slice(0, 200)));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(emptySkip(`exit ${code}`));
        return;
      }
      try {
        const text = String(stdout || '').trim();
        const jsonStart = text.indexOf('{');
        const parsed = jsonStart >= 0 ? JSON.parse(text.slice(jsonStart)) : null;
        if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
          finish(emptySkip('respuesta sin ok:true del comprobador de balance voz-música'));
          return;
        }
        const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : undefined;
        if (reason === 'nearly_silent_audio' || reason === 'insufficient_speech_frames') {
          finish({
            ok: true,
            skipped: true,
            musicTooLoud: false,
            severity: null,
            mode,
            estimatedVoiceOverMusicDb: null,
            minDb,
            reason,
            warnings: [],
            raw: parsed,
            error: reason,
          });
          return;
        }
        // Skeptic R1 #3: require explicit boolean `flagged` and finite numeric `estimatedVoiceOverMusicDb`
        if (typeof parsed.flagged !== 'boolean' || typeof parsed.estimatedVoiceOverMusicDb !== 'number' || !Number.isFinite(parsed.estimatedVoiceOverMusicDb)) {
          finish(emptySkip('respuesta incompleta del comprobador de balance voz-música (faltan flagged o medición dB)'));
          return;
        }
        const estDb = parsed.estimatedVoiceOverMusicDb;
        // Skeptic R1 #1 + R2 #1: envelope-gap fallback cannot reliably separate voice from music (mono or <10 centered speech frames) -> indeterminate
        if (mode === 'mp4' && parsed.method === 'envelope_gap_fallback') {
          finish({
            ok: true,
            skipped: true,
            musicTooLoud: false,
            severity: null,
            mode,
            estimatedVoiceOverMusicDb: estDb,
            minDb,
            method: 'envelope_gap_fallback',
            reason: 'cannot_separate_voice_music',
            ...(parsed.metrics && typeof parsed.metrics === 'object' ? { metrics: parsed.metrics } : {}),
            warnings: [],
            raw: parsed,
            error: 'No se pudo separar con suficiente fiabilidad la voz de la música',
          });
          return;
        }
        const flagged = parsed.flagged;
        const severity: 'alta' | 'media' | null = !flagged
          ? null
          : parsed.severity === 'alta' || estDb < minDb - 4.0
            ? 'alta'
            : 'media';
        const warnings: string[] = [];
        if (flagged) {
          const dbText = `${estDb.toFixed(1)} dB`;
          const duckVal = parsed.metrics?.duckDb;
          const duckNote =
            typeof duckVal === 'number' && Number.isFinite(duckVal) && duckVal > 0.5
              ? ` (la música aumenta +${duckVal.toFixed(1)} dB durante la narración)`
              : '';
          warnings.push(
            severity === 'alta'
              ? `AVISO ALTA (música demasiado alta sobre la voz): separación voz-música de solo ${dbText} (objetivo >= ${minDb} dB)${duckNote}; baja la música o aplica sidechain ducking.`
              : `AVISO MEDIA (música algo alta sobre la voz): separación voz-música de ${dbText} (objetivo >= ${minDb} dB)${duckNote}; conviene revisar la mezcla.`
          );
        }
        finish({
          ok: warnings.length === 0,
          musicTooLoud: flagged,
          severity,
          mode,
          estimatedVoiceOverMusicDb: estDb,
          minDb,
          ...(typeof parsed.method === 'string' ? { method: parsed.method } : {}),
          ...(parsed.metrics && typeof parsed.metrics === 'object' ? { metrics: parsed.metrics } : {}),
          warnings,
          raw: parsed,
        });
      } catch (parseErr: any) {
        finish(emptySkip(String(parseErr?.message || parseErr).slice(0, 200)));
      }
    });
  });
}

/**
 * Advisory-only (`AVISO`, 0 cr, < 1 s) local FFT check for synthetic drone/hum vs real music (`music_bed_check.mjs`,
 * Video Auditor 12/30/2026 for FE-003 v3). Supports `--mode stem` (standalone music file) and `--mode mp4` (mixed video).
 * Runs under `taskpolicy -c utility` using `process.execPath` (node-arm64). Never throws and never hard-blocks.
 */
export function runMusicBedCheck(
  mediaPath: string,
  opts: { mode?: 'stem' | 'mp4'; scriptPath?: string; nodeBin?: string; timeoutMs?: number } = {}
): Promise<MusicBedCheckResult> {
  const mode: 'stem' | 'mp4' = opts.mode || (/\.(mp4|mov|mkv|webm)$/i.test(String(mediaPath || '')) ? 'mp4' : 'stem');
  const script = opts.scriptPath || DEFAULT_MUSIC_BED_CHECK_SCRIPT;
  const nodeBin = opts.nodeBin || process.execPath;
  const emptySkip = (error?: string): MusicBedCheckResult => ({
    ok: true,
    skipped: true,
    noRealMusicBed: false,
    mode,
    reasons: [],
    warnings: [],
    ...(error ? { error } : {}),
  });
  if (!mediaPath || !fs.existsSync(mediaPath)) {
    return Promise.resolve(emptySkip('archivo multimedia no encontrado'));
  }
  if (!fs.existsSync(script)) {
    return Promise.resolve(emptySkip('comprobador music_bed_check.mjs no encontrado'));
  }
  const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
  const cmd = useTp ? '/usr/sbin/taskpolicy' : nodeBin;
  const args = useTp ? ['-c', 'utility', nodeBin, script, '--mode', mode, mediaPath] : [script, '--mode', mode, mediaPath];
  const timeoutMs = Math.max(3000, opts.timeoutMs ?? 30_000);

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const finish = (res: MusicBedCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(cmd, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const killGroup = () => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(emptySkip(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += String(chunk || '');
    });
    child.on('error', (err) => {
      killGroup();
      finish(emptySkip(String(err?.message || err).slice(0, 200)));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(emptySkip(`exit ${code}`));
        return;
      }
      try {
        const text = String(stdout || '').trim();
        const jsonStart = text.indexOf('{');
        const parsed = jsonStart >= 0 ? JSON.parse(text.slice(jsonStart)) : null;
        if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
          finish(emptySkip('respuesta sin ok:true del comprobador musical'));
          return;
        }
        const flagged = Boolean(parsed.flagged === true);
        const reasons: string[] = Array.isArray(parsed.reasons)
          ? parsed.reasons.map((r: any) => String(r || '').trim()).filter(Boolean)
          : parsed.reason
            ? [String(parsed.reason)]
            : [];
        const warnings: string[] = [];
        if (flagged) {
          const detail = reasons.length ? ` (${reasons.join(', ')})` : '';
          if (reasons.includes('nearly_silent_audio')) {
            warnings.push(
              `AVISO (audio casi silencioso): el archivo casi no tiene audio audible${detail}; revisa la mezcla de voz y música.`
            );
          } else {
            warnings.push(
              `AVISO (sin música real / zumbido sintético): la cama musical parece un dron/zumbido estático sin melodía real${detail}; verifica que se usó una pista real (Suno).`
            );
          }
        }
        finish({
          ok: warnings.length === 0,
          noRealMusicBed: flagged,
          mode,
          reasons,
          ...(parsed.metrics && typeof parsed.metrics === 'object' ? { metrics: parsed.metrics } : {}),
          warnings,
          raw: parsed,
        });
      } catch (parseErr: any) {
        finish(emptySkip(String(parseErr?.message || parseErr).slice(0, 200)));
      }
    });
  });
}

export const DEFAULT_TRAILING_BLACK_CHECK_SCRIPT = path.join(
  os.homedir(),
  'claude',
  'fallos-clips',
  'prototipos',
  'trailing_black_check.mjs'
);

/**
 * Advisory-only (`AVISO`, 0 cr, 2–5 s/video) local check for trailing black frames (> 0.5 s) in vertical shorts
 * (Video Auditor 12/30/2026 for v16-vc3 v2 «final en negro 3,4 s»).
 * Runs `trailing_black_check.mjs` under `taskpolicy -c utility`, detached + process-group kill on timeout.
 */
export function runTrailingBlackCheck(
  videoPath: string,
  opts: {
    scriptPath?: string;
    maxSec?: number;
    windowSec?: number;
    darkLuma?: number;
    timeoutMs?: number;
  } = {}
): Promise<TrailingBlackCheckResult> {
  const scriptPath = opts.scriptPath || DEFAULT_TRAILING_BLACK_CHECK_SCRIPT;
  const maxSec = typeof opts.maxSec === 'number' && Number.isFinite(opts.maxSec) && opts.maxSec > 0 ? opts.maxSec : 0.5;
  const emptySkip = (error?: string): TrailingBlackCheckResult => ({
    ok: true,
    skipped: true,
    trailingBlack: false,
    severity: null,
    trailingBlackSec: null,
    blackStartSec: null,
    maxAllowedSec: maxSec,
    warnings: [],
    ...(error ? { error } : {}),
  });

  const absVideo = videoPath ? path.resolve(videoPath) : '';
  if (!absVideo || !fs.existsSync(absVideo)) {
    return Promise.resolve(emptySkip('archivo de video no encontrado'));
  }
  if (!fs.existsSync(scriptPath)) {
    return Promise.resolve(emptySkip('comprobador trailing_black_check.mjs no disponible'));
  }

  const nodeArgs = [scriptPath, absVideo, '--max-sec', String(maxSec), '--json'];
  if (typeof opts.windowSec === 'number' && Number.isFinite(opts.windowSec) && opts.windowSec > 0) {
    nodeArgs.push('--window', String(opts.windowSec));
  }
  if (typeof opts.darkLuma === 'number' && Number.isFinite(opts.darkLuma) && opts.darkLuma >= 0 && opts.darkLuma <= 255) {
    nodeArgs.push('--dark-luma', String(Math.round(opts.darkLuma)));
  }

  const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
  const cmd = useTp ? '/usr/sbin/taskpolicy' : process.execPath;
  const args = useTp ? ['-c', 'utility', process.execPath, ...nodeArgs] : nodeArgs;
  const timeoutMs = Math.max(5_000, opts.timeoutMs ?? 60_000);

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const finish = (res: TrailingBlackCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(cmd, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const killGroup = () => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(emptySkip(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += String(chunk || '');
    });
    child.on('error', (err) => {
      killGroup();
      finish(emptySkip(String(err?.message || err).slice(0, 200)));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(emptySkip(`exit ${code}`));
        return;
      }
      try {
        const text = String(stdout || '').trim();
        const jsonStart = text.indexOf('{');
        const parsed = jsonStart >= 0 ? JSON.parse(text.slice(jsonStart)) : null;
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          typeof parsed.flagged !== 'boolean' ||
          typeof parsed.trailingBlackSec !== 'number' ||
          !Number.isFinite(parsed.trailingBlackSec) ||
          parsed.trailingBlackSec < 0
        ) {
          finish(emptySkip('respuesta incompleta o inválida de trailing_black_check.mjs'));
          return;
        }
        const flagged = parsed.flagged === true;
        const trailingBlackSec = Number(parsed.trailingBlackSec.toFixed(2));
        const blackStartSec =
          typeof parsed.blackStartSec === 'number' && Number.isFinite(parsed.blackStartSec) && parsed.blackStartSec >= 0
            ? Number(parsed.blackStartSec.toFixed(2))
            : null;
        const effectiveMax =
          typeof parsed.maxAllowedSec === 'number' && Number.isFinite(parsed.maxAllowedSec) && parsed.maxAllowedSec > 0
            ? parsed.maxAllowedSec
            : maxSec;
        const severity: 'alta' | 'media' | null = flagged
          ? parsed.severity === 'alta' || trailingBlackSec >= 1.5
            ? 'alta'
            : 'media'
          : null;
        const warnings: string[] = [];
        if (flagged) {
          const fromTxt = blackStartSec !== null ? ` desde ~${blackStartSec.toFixed(1)} s` : '';
          warnings.push(
            `AVISO ${severity === 'alta' ? 'ALTA' : 'MEDIA'} (final en negro): el video termina con ${trailingBlackSec.toFixed(2)} s en negro${fromTxt} (máximo permitido ${effectiveMax.toFixed(2)} s).`
          );
        }
        finish({
          ok: !flagged,
          trailingBlack: flagged,
          severity,
          trailingBlackSec,
          blackStartSec,
          maxAllowedSec: effectiveMax,
          warnings,
          raw: parsed,
        });
      } catch (parseErr: any) {
        finish(emptySkip(String(parseErr?.message || parseErr).slice(0, 200)));
      }
    });
  });
}

const CAPTION_ABBREV_RE = /\b(St|Mr|Mrs|Dr|vs|c|ca|Apr|Oct|Nov|Dec|Jan|Feb|Mar|Aug|Sept|Fig|No)\.\s+/gi;
const MID_CUE_SENTENCE_BREAK_RE = /[.!?]["\u201d']?\s+[\p{L}"\u201c\u2018¿¡]/u;
const LEADING_DASH_RE = /^[—–]\s+\S/;
const DOUBLE_QUOTE_RE = /["\u201c\u201d]/g;

/**
 * Pure deterministic (`AVISO`, 0 cr, < 1 ms) port of Video Auditor's `caption_split_check.py` (12/30/2026 for FE-003 v3):
 * detects multi-word caption cards that split a sentence mid-cue (`alone." Graveley, England.`, `Terminó. Él volvió`),
 * start with a dangling em/en dash (`— and no`), or split a short double-quoted phrase (<= 6 words) across 1–2 adjacent cards.
 * Tracks real quote open/close state across cues so a closing quote followed by a new opening quote is never misflagged.
 */
export function checkSplitCaptionBreaks(
  rawCues: Array<string | { t?: string | number; start?: string | number; text?: string }>
): SplitCaptionCheckResult {
  const cues: Array<{ t: string; text: string }> = [];
  for (const item of Array.isArray(rawCues) ? rawCues : []) {
    if (typeof item === 'string') {
      const m = /^\[([^\]]+)\]\s*(.+)$/.exec(item.trim());
      cues.push({ t: m ? m[1] : '', text: (m ? m[2] : item).trim() });
    } else if (item && typeof item === 'object') {
      cues.push({ t: String(item.t ?? item.start ?? ''), text: String(item.text || '').trim() });
    }
  }
  const issues: SplitCaptionIssue[] = [];
  const affectedCueIndices = new Set<number>();
  const n = cues.length;
  // Skeptic R2 #3/#4: track exact quote open/close across every quote character (even when a cue closes one quote and opens another)
  let openQuote: { startCueIdx: number; startT: string; startText: string; words: number } | null = null;
  const countWords = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);
  for (let i = 0; i < n; i++) {
    const txt = cues[i].text;
    if (!txt) continue;
    const t = cues[i].t;

    if (MID_CUE_SENTENCE_BREAK_RE.test(txt)) {
      const cleaned = txt.replace(CAPTION_ABBREV_RE, '$1 ');
      if (MID_CUE_SENTENCE_BREAK_RE.test(cleaned)) {
        issues.push({ kind: 'mid_cue_sentence_break', t, text: txt });
        affectedCueIndices.add(i);
      }
    }

    if (LEADING_DASH_RE.test(txt)) {
      issues.push({ kind: 'leading_dash_fragment', t, text: txt });
      affectedCueIndices.add(i);
    }

    const segments = txt.split(DOUBLE_QUOTE_RE);
    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      if (openQuote) {
        openQuote.words += countWords(segments[sIdx]);
      }
      if (sIdx < segments.length - 1) {
        if (!openQuote) {
          openQuote = { startCueIdx: i, startT: t, startText: txt, words: 0 };
        } else {
          if (openQuote.startCueIdx !== i && i - openQuote.startCueIdx <= 2 && openQuote.words <= 6) {
            issues.push({ kind: 'split_short_quote', t: openQuote.startT, text: `${openQuote.startText}  |  ${txt}` });
            for (let k = openQuote.startCueIdx; k <= i; k++) affectedCueIndices.add(k);
          }
          openQuote = null;
        }
      }
    }
  }
  const warnings: string[] = [];
  if (issues.length > 0) {
    const sample = issues
      .slice(0, 3)
      .map((x) => `«${x.text.slice(0, 60)}»`)
      .join(', ');
    warnings.push(
      `AVISO (subtítulos partidos / puntuación mezclada): ${issues.length} hallazgo(s) en ${affectedCueIndices.size} tarjeta(s) (${sample}).`
    );
  }
  return {
    ok: issues.length === 0,
    flagged: issues.length > 0,
    cueCount: n,
    affectedCueCount: affectedCueIndices.size,
    issueCount: issues.length,
    issues,
    warnings,
  };
}

export interface MusicTailCheckResult {
  ok: boolean;
  skipped?: boolean;
  musicEndsEarly: boolean;
  severity: 'alta' | 'media' | null;
  durationSec: number | null;
  lastActiveSec: number | null;
  trailingSilenceSec: number | null;
  maxAllowedSec: number;
  /** True when early cutoff was detected via stereo side-channel (L - R) while mono voice continued. */
  detectedViaStereoSide?: boolean;
  warnings: string[];
  error?: string;
}

/**
 * Pure PCM analyzer verifying that audio/music reaches the end of a vertical video (allowing a 1.0 s final fade-out
 * plus 0.5 s tolerance = 1.5 s max trailing silence below -50 dBFS).
 * Skeptic R1 #2: compares against `videoDurationSec` so a truncated audio stream (e.g. 90s audio on a 115s video)
 * or missing audio stream is flagged as a grave failure instead of passing or skipping!
 */
export function analyzeAudioTailFromMonoPcm(
  samples: Float32Array,
  sampleRate: number,
  opts: { videoDurationSec?: number | null; maxTrailingSilenceSec?: number; silenceThresholdDb?: number; windowSec?: number } = {}
): MusicTailCheckResult {
  const sr = Math.max(1, Math.round(Number(sampleRate) || 8000));
  const maxAllowedSec =
    typeof opts.maxTrailingSilenceSec === 'number' && Number.isFinite(opts.maxTrailingSilenceSec) && opts.maxTrailingSilenceSec > 0
      ? opts.maxTrailingSilenceSec
      : 1.5;
  const silenceDb =
    typeof opts.silenceThresholdDb === 'number' && Number.isFinite(opts.silenceThresholdDb)
      ? opts.silenceThresholdDb
      : -50;
  const windowSec =
    typeof opts.windowSec === 'number' && Number.isFinite(opts.windowSec) && opts.windowSec > 0
      ? opts.windowSec
      : 0.25;
  const videoDur =
    typeof opts.videoDurationSec === 'number' && Number.isFinite(opts.videoDurationSec) && opts.videoDurationSec > 0
      ? opts.videoDurationSec
      : 0;
  if (!samples || samples.length < sr) {
    if (videoDur > maxAllowedSec) {
      return {
        ok: false,
        musicEndsEarly: true,
        severity: 'alta',
        durationSec: Number(videoDur.toFixed(2)),
        lastActiveSec: 0,
        trailingSilenceSec: Number(videoDur.toFixed(2)),
        maxAllowedSec,
        warnings: [
          `FALLO (sin audio en el video): el video dura ${videoDur.toFixed(1)} s pero no tiene pista de audio decodificable.`,
        ],
      };
    }
    return {
      ok: true,
      skipped: true,
      musicEndsEarly: false,
      severity: null,
      durationSec: samples ? Number((samples.length / sr).toFixed(2)) : null,
      lastActiveSec: null,
      trailingSilenceSec: null,
      maxAllowedSec,
      warnings: [],
      error: 'audio demasiado corto o vacío para analizar el final',
    };
  }
  const audioDurationSec = samples.length / sr;
  const effectiveDurationSec = Math.max(audioDurationSec, videoDur);
  const win = Math.max(1, Math.round(windowSec * sr));
  const thresh = Math.pow(10, silenceDb / 20);
  let lastActiveSample = 0;
  for (let end = samples.length; end > 0; end -= win) {
    const start = Math.max(0, end - win);
    let sumSq = 0;
    for (let j = start; j < end; j++) {
      const v = samples[j];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    if (rms >= thresh) {
      lastActiveSample = end;
      break;
    }
  }
  const lastActiveSec = Number((lastActiveSample / sr).toFixed(2));
  const trailingSilenceSec = Number(Math.max(0, effectiveDurationSec - lastActiveSample / sr).toFixed(2));
  const musicEndsEarly = trailingSilenceSec > maxAllowedSec;
  const severity: 'alta' | 'media' | null = musicEndsEarly
    ? trailingSilenceSec >= 3.0
      ? 'alta'
      : 'media'
    : null;
  const warnings: string[] = [];
  if (musicEndsEarly) {
    warnings.push(
      `FALLO (música termina antes del final): el audio cae en silencio desde ~${lastActiveSec.toFixed(1)} s (${trailingSilenceSec.toFixed(2)} s finales sin música; máximo permitido ${maxAllowedSec.toFixed(1)} s incluyendo el fundido del último segundo).`
    );
  }
  return {
    ok: !musicEndsEarly,
    musicEndsEarly,
    severity,
    durationSec: Number(effectiveDurationSec.toFixed(2)),
    lastActiveSec,
    trailingSilenceSec,
    maxAllowedSec,
    warnings,
  };
}

/**
 * Stereo-aware analyzer (Skeptic R1 #1): in addition to checking total mixed audio against `videoDurationSec`,
 * when stereo music is present in the body of the video (side channel `0.5*(L-R)` active in >= 8 windows),
 * also checks where stereo side-channel music drops below `-52 dBFS` so a centered mono narration voice continuing
 * to the end CANNOT hide a stereo music track that ended early!
 */
export function analyzeStereoAudioTail(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  opts: { videoDurationSec?: number | null; maxTrailingSilenceSec?: number; silenceThresholdDb?: number; sideThresholdDb?: number } = {}
): MusicTailCheckResult {
  const n = Math.min(left.length, right.length);
  const mix = new Float32Array(n);
  const side = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mix[i] = 0.5 * (left[i] + right[i]);
    side[i] = 0.5 * (left[i] - right[i]);
  }
  const mixRes = analyzeAudioTailFromMonoPcm(mix, sampleRate, opts);
  if (mixRes.musicEndsEarly || mixRes.skipped) return mixRes;

  const sr = Math.max(1, Math.round(Number(sampleRate) || 8000));
  const win = Math.max(1, Math.round(0.25 * sr));
  const sideDb = typeof opts.sideThresholdDb === 'number' && Number.isFinite(opts.sideThresholdDb) ? opts.sideThresholdDb : -52;
  const sideThresh = Math.pow(10, sideDb / 20);
  const bodyEnd = Math.floor(n * 0.65);
  let stereoActiveWindows = 0;
  for (let start = 0; start + win <= bodyEnd; start += win) {
    let sumSq = 0;
    for (let j = start; j < start + win; j++) sumSq += side[j] * side[j];
    if (Math.sqrt(sumSq / win) >= sideThresh) stereoActiveWindows += 1;
  }
  // Only apply side-channel music tail detection when the track demonstrably contains stereo music in its body
  if (stereoActiveWindows < 8) return mixRes;

  const sideRes = analyzeAudioTailFromMonoPcm(side, sr, {
    videoDurationSec: opts.videoDurationSec,
    maxTrailingSilenceSec: opts.maxTrailingSilenceSec,
    silenceThresholdDb: sideDb,
  });
  if (!sideRes.musicEndsEarly) return mixRes;
  return {
    ...sideRes,
    detectedViaStereoSide: true,
    warnings: [
      `FALLO (música termina antes del final aunque siga la voz): la cama musical estéreo cae desde ~${(sideRes.lastActiveSec ?? 0).toFixed(1)} s (${(sideRes.trailingSilenceSec ?? 0).toFixed(2)} s finales sin música; máximo permitido ${sideRes.maxAllowedSec.toFixed(1)} s).`,
    ],
  };
}

function probeMediaDurationSec(filePath: string, timeoutMs = 8000): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path.resolve(filePath)],
      { encoding: 'utf8', timeout: timeoutMs },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const sec = parseFloat(String(stdout || '').trim());
        resolve(Number.isFinite(sec) && sec > 0 ? sec : null);
      }
    );
  });
}

function probeHasAudioStream(filePath: string, timeoutMs = 8000): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'default=nw=1:nk=1', path.resolve(filePath)],
      { encoding: 'utf8', timeout: timeoutMs },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(String(stdout || '').trim().length > 0);
      }
    );
  });
}

function decodeStereoPcm8k(
  filePath: string,
  timeoutMs = 15000
): Promise<{ status: 'ok'; left: Float32Array; right: Float32Array } | { status: 'error'; error: string }> {
  const sr = 8000;
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-i', path.resolve(filePath), '-vn', '-ac', '2', '-ar', String(sr), '-f', 'f32le', 'pipe:1'];
    execFile(
      'ffmpeg',
      args,
      {
        encoding: 'buffer',
        timeout: Math.max(5_000, Math.min(30_000, timeoutMs)),
        maxBuffer: 96 * 1024 * 1024,
      },
      (err, stdout) => {
        if (err) {
          resolve({ status: 'error', error: String(err.message || err).slice(0, 180) });
          return;
        }
        if (!stdout || !(stdout instanceof Buffer) || stdout.byteLength < sr * 8) {
          resolve({ status: 'error', error: 'salida PCM demasiado corta o vacía' });
          return;
        }
        const frameCount = Math.floor(stdout.byteLength / 8);
        const interleaved = new Float32Array(stdout.buffer, stdout.byteOffset, frameCount * 2);
        const left = new Float32Array(frameCount);
        const right = new Float32Array(frameCount);
        for (let i = 0; i < frameCount; i++) {
          left[i] = interleaved[i * 2];
          right[i] = interleaved[i * 2 + 1];
        }
        resolve({ status: 'ok', left, right });
      }
    );
  });
}

/**
 * Local fast (< 0.5 s, 0 cr) pre-OK check verifying that a vertical MP4 (and optional standalone music stem)
 * has active music all the way to the real video duration (with only the final ~1.0 s fade-out allowed).
 */
export async function runMusicTailCheck(
  videoPath: string,
  opts: { musicStemPath?: string; maxTrailingSilenceSec?: number; silenceThresholdDb?: number; timeoutMs?: number } = {}
): Promise<MusicTailCheckResult> {
  const maxAllowedSec =
    typeof opts.maxTrailingSilenceSec === 'number' && Number.isFinite(opts.maxTrailingSilenceSec) && opts.maxTrailingSilenceSec > 0
      ? opts.maxTrailingSilenceSec
      : 1.5;
  const emptySkip = (error: string): MusicTailCheckResult => ({
    ok: true,
    skipped: true,
    musicEndsEarly: false,
    severity: null,
    durationSec: null,
    lastActiveSec: null,
    trailingSilenceSec: null,
    maxAllowedSec,
    warnings: [],
    error,
  });
  if (!videoPath || !fs.existsSync(videoPath)) {
    return emptySkip('video no encontrado en disco');
  }
  const sr = 8000;
  const timeoutMs = Number(opts.timeoutMs) || 15_000;
  const [videoDurationSec, hasAudioStream] = await Promise.all([
    probeMediaDurationSec(videoPath, Math.min(8_000, timeoutMs)),
    probeHasAudioStream(videoPath, Math.min(8_000, timeoutMs)),
  ]);
  // Skeptic R2 doubt: distinguish genuine missing audio stream (grave failure!) from ffmpeg timeout/error (skip)!
  if (hasAudioStream === false) {
    if (videoDurationSec && videoDurationSec > maxAllowedSec) {
      return {
        ok: false,
        musicEndsEarly: true,
        severity: 'alta',
        durationSec: Number(videoDurationSec.toFixed(2)),
        lastActiveSec: 0,
        trailingSilenceSec: Number(videoDurationSec.toFixed(2)),
        maxAllowedSec,
        warnings: [
          `FALLO (sin pista de audio en el video): el video dura ${videoDurationSec.toFixed(1)} s pero no tiene pista de audio.`,
        ],
      };
    }
    return emptySkip('video sin pista de audio');
  }

  // Skeptic R1 #1 + R2 #1 + R3 #2: when the standalone rendered music stem is available, verify it directly
  // against videoDurationSec FIRST. If the standalone stem passes, check the final MP4 mix in mono so a
  // mono/centered music ending never false-fails on stereo side-channel silence.
  let stemVerifiedOk = false;
  if (opts.musicStemPath && fs.existsSync(opts.musicStemPath)) {
    const decodedStem = await decodeStereoPcm8k(opts.musicStemPath, timeoutMs);
    if (decodedStem.status === 'ok') {
      const stemMix = new Float32Array(Math.min(decodedStem.left.length, decodedStem.right.length));
      for (let i = 0; i < stemMix.length; i++) stemMix[i] = 0.5 * (decodedStem.left[i] + decodedStem.right[i]);
      const stemRes = analyzeAudioTailFromMonoPcm(stemMix, sr, {
        videoDurationSec,
        maxTrailingSilenceSec: maxAllowedSec,
        silenceThresholdDb: opts.silenceThresholdDb,
      });
      if (stemRes.musicEndsEarly) return stemRes;
      stemVerifiedOk = true;
    }
  }

  const decodedVideo = await decodeStereoPcm8k(videoPath, timeoutMs);
  if (decodedVideo.status !== 'ok') {
    return emptySkip(`no se pudo decodificar el audio (${decodedVideo.error})`);
  }
  if (stemVerifiedOk) {
    const videoMix = new Float32Array(Math.min(decodedVideo.left.length, decodedVideo.right.length));
    for (let i = 0; i < videoMix.length; i++) videoMix[i] = 0.5 * (decodedVideo.left[i] + decodedVideo.right[i]);
    return analyzeAudioTailFromMonoPcm(videoMix, sr, {
      videoDurationSec,
      maxTrailingSilenceSec: maxAllowedSec,
      silenceThresholdDb: opts.silenceThresholdDb,
    });
  }
  return analyzeStereoAudioTail(decodedVideo.left, decodedVideo.right, sr, {
    videoDurationSec,
    maxTrailingSilenceSec: maxAllowedSec,
    silenceThresholdDb: opts.silenceThresholdDb,
  });
}

export interface VerticalSideSafeCheckResult {
  ok: boolean;
  skipped?: boolean;
  flagged: boolean;
  severity: 'alta' | 'media' | null;
  firstViolationSec: number | null;
  worstLeftPct: number | null;
  worstRightPct: number | null;
  worstLeftText: string | null;
  worstRightText: string | null;
  altaCount: number;
  mediaCount: number;
  warnings: string[];
  error?: string;
}

export const DEFAULT_VERTICAL_SIDE_SAFE_CHECK_BIN = path.join(
  os.homedir(),
  'claude',
  'fallos-clips',
  'prototipos',
  'vertical_side_safe_check'
);

export function parseVerticalSideSafeCheckJson(stdout: string): VerticalSideSafeCheckResult | null {
  try {
    const text = String(stdout || '').trim();
    const jsonStart = text.indexOf('{');
    const parsed = jsonStart >= 0 ? JSON.parse(text.slice(jsonStart)) : null;
    if (!parsed || typeof parsed !== 'object') return null;
    // Skeptic R1 #2: require explicit boolean `flagged` and `framesChecked > 0` so an unmeasured run never looks clean!
    const framesChecked = Number(parsed.framesChecked);
    if (typeof parsed.flagged !== 'boolean' || !Number.isFinite(framesChecked) || framesChecked <= 0) {
      return null;
    }
    const flagged = parsed.flagged;
    const altaCount = Number.isFinite(Number(parsed.altaCount)) ? Number(parsed.altaCount) : 0;
    const mediaCount = Number.isFinite(Number(parsed.mediaCount)) ? Number(parsed.mediaCount) : 0;
    const severity: 'alta' | 'media' | null =
      parsed.severity === 'alta' || altaCount > 0
        ? 'alta'
        : parsed.severity === 'media' || mediaCount > 0
          ? 'media'
          : null;
    const firstViolationRaw = Array.isArray(parsed.violations) && parsed.violations.length > 0 ? Number(parsed.violations[0]?.t) : NaN;
    const firstViolationSec = Number.isFinite(firstViolationRaw) && firstViolationRaw >= 0 ? firstViolationRaw : null;
    const worstLeftPct = Number.isFinite(Number(parsed.worstLeftPct)) ? Number(parsed.worstLeftPct) : null;
    const worstRightPct = Number.isFinite(Number(parsed.worstRightPct)) ? Number(parsed.worstRightPct) : null;
    const worstLeftText = typeof parsed.worstLeftText === 'string' && parsed.worstLeftText.trim() ? parsed.worstLeftText.trim().slice(0, 80) : null;
    const worstRightText = typeof parsed.worstRightText === 'string' && parsed.worstRightText.trim() ? parsed.worstRightText.trim().slice(0, 80) : null;
    const warnings: string[] = [];
    if (flagged) {
      const parts: string[] = [];
      if (worstLeftPct !== null && worstLeftPct < 6.0) {
        parts.push(`izquierda ${worstLeftPct.toFixed(1)} %${worstLeftText ? ` («${worstLeftText}»)` : ''}`);
      }
      if (worstRightPct !== null && worstRightPct < 10.0) {
        parts.push(`derecha ${worstRightPct.toFixed(1)} %${worstRightText ? ` («${worstRightText}»)` : ''}`);
      }
      const detail = parts.length > 0 ? parts.join(' · ') : `alta=${altaCount}, media=${mediaCount}`;
      warnings.push(
        `AVISO (márgenes laterales ${severity || 'media'}): texto/overlay demasiado cerca del borde lateral (${detail}).`
      );
    }
    return {
      ok: true,
      flagged,
      severity,
      firstViolationSec,
      worstLeftPct,
      worstRightPct,
      worstLeftText,
      worstRightText,
      altaCount,
      mediaCount,
      warnings,
    };
  } catch {
    return null;
  }
}

/**
 * Advisory-only (`AVISO`) local Vision/OCR check for left/right horizontal safe margins in 9:16 vertical videos
 * (`vertical_side_safe_check` by Video Auditor, Raydel 12/31 09:35 AM). Runs under `taskpolicy -c utility` (0 cr).
 */
export function runVerticalSideSafeCheck(
  videoPath: string,
  opts: { binPath?: string; timeoutMs?: number; leftMinPct?: number; rightMinPct?: number; rightRecPct?: number } = {}
): Promise<VerticalSideSafeCheckResult> {
  const emptySkip = (error?: string): VerticalSideSafeCheckResult => ({
    ok: true,
    skipped: true,
    flagged: false,
    severity: null,
    firstViolationSec: null,
    worstLeftPct: null,
    worstRightPct: null,
    worstLeftText: null,
    worstRightText: null,
    altaCount: 0,
    mediaCount: 0,
    warnings: [],
    ...(error ? { error } : {}),
  });
  const bin = opts.binPath || DEFAULT_VERTICAL_SIDE_SAFE_CHECK_BIN;
  if (!videoPath || !fs.existsSync(videoPath)) return Promise.resolve(emptySkip('video no encontrado'));
  if (!fs.existsSync(bin)) return Promise.resolve(emptySkip('binario vertical_side_safe_check no disponible'));

  const leftMin = Number.isFinite(Number(opts.leftMinPct)) ? String(opts.leftMinPct) : '6.0';
  const rightMin = Number.isFinite(Number(opts.rightMinPct)) ? String(opts.rightMinPct) : '6.0';
  const rightRec = Number.isFinite(Number(opts.rightRecPct)) ? String(opts.rightRecPct) : '10.0';
  const binArgs = [videoPath, '--left-min', leftMin, '--right-min', rightMin, '--right-rec', rightRec];
  const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
  const cmd = useTp ? '/usr/sbin/taskpolicy' : bin;
  const args = useTp ? ['-c', 'utility', bin, ...binArgs] : binArgs;
  const timeoutMs = Math.max(5000, opts.timeoutMs ?? 90_000);

  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve(emptySkip(String(err?.message || err).slice(0, 200)));
        return;
      }
      const parsed = parseVerticalSideSafeCheckJson(String(stdout || ''));
      if (!parsed) {
        resolve(emptySkip('salida JSON inválida de vertical_side_safe_check'));
        return;
      }
      resolve(parsed);
    });
  });
}

export interface CaptionVoiceDriftIssue {
  t: number;
  expectedVoiceSec: number;
  driftSec: number;
  text: string;
}

export interface CaptionVoiceDriftResult {
  ok: boolean;
  skipped?: boolean;
  flagged: boolean;
  maxAllowedDriftSec: number;
  maxObservedDriftSec: number;
  checkedCueCount: number;
  driftedCount: number;
  issues: CaptionVoiceDriftIssue[];
  warnings: string[];
}

export interface AlignedVoiceWordRecord {
  word?: string;
  text?: string;
  start?: number;
  startSec?: number;
  end?: number;
  endSec?: number;
}

/**
 * Shared loader for real voice word-alignment JSON used by BOTH Format Explorer subtitle generation
 * and shortReview pre-OK drift checks.
 * Skeptic R2 #2 + R3 #1: binds strictly to the exact audio/video version via `audioSha256` / `videoSha256`
 * (or exact `<stem>.align.json` with matching metadata). Never silently loads unversioned/stale alignments
 * when a hash is provided!
 */
export function loadAlignedVoiceWordsFromDir(
  dir: string,
  opts?: { expectedMediaBase?: string; expectedAudioFile?: string; expectedAudioSha256?: string; expectedVideoSha256?: string }
): AlignedVoiceWordRecord[] {
  if (!dir) return [];
  const resolved = path.resolve(dir);
  const runRoot = path.basename(resolved).toLowerCase() === 'output' ? path.dirname(resolved) : resolved;
  const mediaBase = opts?.expectedMediaBase ? path.basename(opts.expectedMediaBase) : '';
  const mediaStem = mediaBase ? path.basename(mediaBase, path.extname(mediaBase)) : '';
  const audioBase = opts?.expectedAudioFile ? path.basename(opts.expectedAudioFile) : '';
  const audioStem = audioBase ? path.basename(audioBase, path.extname(audioBase)) : '';
  const expectedAudioSha = String(opts?.expectedAudioSha256 || '').trim().toLowerCase();
  const expectedVideoSha = String(opts?.expectedVideoSha256 || '').trim().toLowerCase();

  const candidates: string[] = [];
  if (mediaStem) {
    candidates.push(path.join(resolved, `${mediaStem}.align.json`));
    if (runRoot !== resolved) candidates.push(path.join(runRoot, `${mediaStem}.align.json`));
  }
  if (audioStem) {
    candidates.push(path.join(runRoot, 'audio', `${audioStem}.align.json`));
    candidates.push(path.join(runRoot, `${audioStem}.align.json`));
  }
  candidates.push(
    path.join(runRoot, 'audio', 'voice_align.json'),
    path.join(runRoot, 'audio', 'words.json'),
    path.join(runRoot, 'voice_align.json'),
    path.join(runRoot, 'words.json')
  );

  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const isObj = Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
      const declaredVideo = isObj && typeof raw.videoFile === 'string' ? path.basename(raw.videoFile) : '';
      const declaredAudio = isObj && typeof raw.audioFile === 'string' ? path.basename(raw.audioFile) : '';
      const declaredAudioSha = isObj && typeof raw.audioSha256 === 'string' ? raw.audioSha256.trim().toLowerCase() : '';
      const declaredVideoSha = isObj && typeof raw.videoSha256 === 'string' ? raw.videoSha256.trim().toLowerCase() : '';

      // Reject explicit mismatches immediately
      if (mediaBase && declaredVideo && declaredVideo !== mediaBase) continue;
      if (audioBase && declaredAudio && declaredAudio !== audioBase) continue;
      if (expectedAudioSha && declaredAudioSha && declaredAudioSha !== expectedAudioSha) continue;
      if (expectedVideoSha && declaredVideoSha && declaredVideoSha !== expectedVideoSha) continue;

      // Skeptic R3 #1: when caller supplies a version hash, require EITHER a matching hash OR an exact `<stem>.align.json` match!
      const isExactStemFile =
        (mediaStem && path.basename(p) === `${mediaStem}.align.json`) ||
        (audioStem && path.basename(p) === `${audioStem}.align.json`);
      const hasMatchingHash =
        (expectedAudioSha && declaredAudioSha === expectedAudioSha) ||
        (expectedVideoSha && declaredVideoSha === expectedVideoSha);
      if ((expectedAudioSha || expectedVideoSha) && !hasMatchingHash && !isExactStemFile) {
        continue;
      }

      const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.words) ? raw.words : [];
      if (arr.length > 0) return arr;
    } catch {}
  }
  return [];
}

function normDriftWord(w: string): string {
  return String(w || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function parseCaptionCueEntry(cue: string | { text?: string; t?: number; startSec?: number }): { startSec: number; text: string } | null {
  if (typeof cue === 'string') {
    // Format produced by vertical_caption_check.py: "[0:12.5] The wedding dress" or "[12.5] Text"
    const m = /^\s*\[(?:(\d+):)?(\d+(?:\.\d+)?)\]\s*(.+?)\s*$/.exec(cue);
    if (!m) return null;
    const mins = m[1] ? Number(m[1]) : 0;
    const secs = Number(m[2]);
    const startSec = mins * 60 + secs;
    const text = String(m[3] || '').replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(startSec) || startSec < 0 || !text) return null;
    return { startSec, text };
  }
  if (cue && typeof cue === 'object') {
    const startSec = Number(cue.startSec ?? cue.t);
    const text = String(cue.text || '').replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(startSec) || startSec < 0 || !text) return null;
    return { startSec, text };
  }
  return null;
}

/**
 * Advisory pre-OK check (Raydel 12/31 10:22 AM): compares on-screen subtitle cue start times (both string format
 * `"[0:12.5] Text"` from `vertical_caption_check.py` and `{ startSec, text }` objects) against real spoken
 * word timestamps from voice alignment and flags any cue drifting > `maxDriftSec` (default 0.3 s).
 */
export function checkCaptionVoiceDrift(
  captionCues: ReadonlyArray<string | { text?: string; t?: number; startSec?: number }>,
  voiceWords: ReadonlyArray<AlignedVoiceWordRecord>,
  opts: { maxDriftSec?: number } = {}
): CaptionVoiceDriftResult {
  const maxAllowedDriftSec =
    typeof opts.maxDriftSec === 'number' && Number.isFinite(opts.maxDriftSec) && opts.maxDriftSec > 0
      ? opts.maxDriftSec
      : 0.3;

  const words = (voiceWords || [])
    .map((w) => ({
      norm: normDriftWord(String(w?.word ?? w?.text ?? '')),
      startSec: Number(w?.startSec ?? w?.start),
    }))
    .filter((w) => w.norm.length > 0 && Number.isFinite(w.startSec) && w.startSec >= 0)
    .sort((a, b) => a.startSec - b.startSec);

  const parsedCues = (Array.isArray(captionCues) ? captionCues : [])
    .map(parseCaptionCueEntry)
    .filter((x): x is { startSec: number; text: string } => Boolean(x));

  if (!words.length || !parsedCues.length) {
    return {
      ok: true,
      skipped: true,
      flagged: false,
      maxAllowedDriftSec,
      maxObservedDriftSec: 0,
      checkedCueCount: 0,
      driftedCount: 0,
      issues: [],
      warnings: [],
    };
  }

  let cursor = 0;
  let checkedCueCount = 0;
  let maxObservedDriftSec = 0;
  const issues: CaptionVoiceDriftIssue[] = [];

  for (const cue of parsedCues) {
    // Skeptic R1 #5: preserve 1-letter leading words like "I" or "a" (`t.length >= 1`)!
    const cueTokens = cue.text.split(/\s+/).map(normDriftWord).filter((t) => t.length >= 1);
    if (!cueTokens.length) continue;

    // Monotonic search forward within a bounded window of words for the best anchor match
    let matchedIdx = -1;
    const searchLimit = Math.min(words.length, cursor + 35);
    for (let i = cursor; i < searchLimit; i += 1) {
      if (words[i].norm === cueTokens[0]) {
        if (cueTokens.length === 1) {
          matchedIdx = i;
          break;
        }
        const secondMatch =
          (i + 1 < words.length && words[i + 1].norm === cueTokens[1]) ||
          (i + 2 < words.length && words[i + 2].norm === cueTokens[1]);
        if (secondMatch) {
          matchedIdx = i;
          break;
        }
      }
    }
    if (matchedIdx < 0) continue;

    checkedCueCount += 1;
    const expectedVoiceSec = words[matchedIdx].startSec;
    const driftSec = Number(Math.abs(cue.startSec - expectedVoiceSec).toFixed(3));
    if (driftSec > maxObservedDriftSec) maxObservedDriftSec = driftSec;
    cursor = Math.min(words.length, matchedIdx + Math.max(1, cueTokens.length - 1));

    if (driftSec > maxAllowedDriftSec) {
      issues.push({
        t: Number(cue.startSec.toFixed(2)),
        expectedVoiceSec: Number(expectedVoiceSec.toFixed(2)),
        driftSec,
        text: cue.text.slice(0, 90),
      });
    }
  }

  // Skeptic R1 #1: if cues & voice words existed but ZERO cues matched, never report clean pass — mark skipped with warning!
  if (checkedCueCount === 0) {
    return {
      ok: true,
      skipped: true,
      flagged: false,
      maxAllowedDriftSec,
      maxObservedDriftSec: 0,
      checkedCueCount: 0,
      driftedCount: 0,
      issues: [],
      warnings: [
        'AVISO (desfase voz-subtítulos sin comprobar): no se pudo emparejar ningún subtítulo en pantalla con las marcas de voz.',
      ],
    };
  }

  const warnings: string[] = [];
  if (issues.length > 0) {
    const worst = issues.reduce((a, b) => (b.driftSec > a.driftSec ? b : a), issues[0]);
    warnings.push(
      `AVISO (desfase voz-subtítulos): ${issues.length} subtítulo(s) se desvían más de ${maxAllowedDriftSec.toFixed(1)} s de la voz real (máx. ${worst.driftSec.toFixed(2)} s en «${worst.text}»: aparece en ${worst.t.toFixed(2)} s vs voz en ${worst.expectedVoiceSec.toFixed(2)} s).`
    );
  }

  return {
    ok: issues.length === 0,
    flagged: issues.length > 0,
    maxAllowedDriftSec,
    maxObservedDriftSec: Number(maxObservedDriftSec.toFixed(3)),
    checkedCueCount,
    driftedCount: issues.length,
    issues,
    warnings,
  };
}
