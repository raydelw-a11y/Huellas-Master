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
import { execFile } from 'node:child_process';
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

function tokenizeForParity(raw: string): string[] {
  // Preserve meaningful internal apostrophes (e.g. "we're" !== "were", "it's" !== "its"),
  // collapse thousands separators in digits ("46,000" / "2 000 000" -> "46000" / "2000000"),
  // and keep punctuation boundaries (`|` sentinel) so adjacent numbers across a comma ("diez, dos millones") never merge!
  const normalized = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/(\d)[.,\s](?=\d{3}(?:\b|[^\d]))/g, '$1')
    .replace(/[,.;:!?—–]+/g, ' | ')
    .replace(/[^a-z0-9'|]+/g, ' ')
    .replace(/(^|\s)'+|'+(\s|$)/g, ' ')
    .trim();
  if (!normalized) return [];
  return normalized.split(/\s+/).filter(Boolean);
}

/**
 * Parses a language-specific spoken or written number phrase starting at `tokens[start]`
 * into its exact numeric value (`#1910`, `#1000`, `#2000000`), handling:
 * - EN years ("nineteen ten" -> 1910, "seventeen sixteen" -> 1716, "eighteen oh five" -> 1805)
 * - EN "a thousand" / "a hundred" / "a million" -> 1000 / 100 / 1000000
 * - ES "mil setecientos quince" -> 1715, "dos millones de" -> 2000000 (optional trailing "de" before noun)
 */
function parseNumberSpan(tokens: string[], start: number, lang: 'es' | 'en'): { value: number; end: number; hadMillionOrBillion: boolean } | null {
  const first = tokens[start];
  if (!first) return null;

  // Already a numeric token (e.g. "1910", "46000")
  if (/^\d+$/.test(first)) {
    let val = Number(first);
    let idx = start + 1;
    let hadBig = val >= 1_000_000;
    const multMap = lang === 'en' ? EN_MULT : ES_MULT;
    if (tokens[idx] && multMap[tokens[idx]]) {
      const m = multMap[tokens[idx]];
      val *= m;
      if (m >= 1_000_000) hadBig = true;
      idx += 1;
    }
    return { value: val, end: idx, hadMillionOrBillion: hadBig };
  }

  const small = lang === 'en' ? EN_SMALL : ES_SMALL;
  const mult = lang === 'en' ? EN_MULT : ES_MULT;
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
      return { value: yr, end: endIdx, hadMillionOrBillion: false };
    }
    if (next === 'oh' && tokens[start + 2] && small[tokens[start + 2]] !== undefined && small[tokens[start + 2]] >= 1 && small[tokens[start + 2]] <= 9) {
      return { value: small[first] * 100 + small[tokens[start + 2]], end: start + 3, hadMillionOrBillion: false };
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
  return { value: total + current, end: i, hadMillionOrBillion: hadBig };
}

/**
 * Canonicalizes a sentence into an ordered sequence of words and exact numeric value tokens (`#1910`).
 * Strictly language-scoped so English "once" is never treated as Spanish 11, apostrophes are preserved,
 * and spoken numbers like "a thousand" or "dos millones de" normalize to `#1000` / `#2000000`.
 */
export function canonicalizeParityTokens(raw: string, lang: 'es' | 'en'): string[] {
  const tokens = tokenizeForParity(raw);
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
      out.push(`#${parsed.value}`);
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
      spokenToks.every((t, idx) => t === displayToks[idx]);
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

const OLDSTYLE_FIGURE_FONTS = new Set([
  'im_fell',
  'im_fell_english',
  'im_fell_dw_pica',
  'im fell',
  'eb_garamond',
  'eb garamond',
  'cormorant',
  'cormorant_garamond',
  'playfair',
  'playfair_display',
]);

export function checkCaptionFontOldstyle(captionFont: unknown): CaptionFontWarning {
  const font = String(captionFont || '').trim();
  const norm = font.toLowerCase().replace(/[\s-]+/g, '_');
  const isOldstyle = Boolean(
    norm &&
      (OLDSTYLE_FIGURE_FONTS.has(norm) ||
        OLDSTYLE_FIGURE_FONTS.has(font.toLowerCase()) ||
        norm.startsWith('im_fell'))
  );
  if (!isOldstyle) return { ok: true, font, warning: '' };
  return {
    ok: false,
    font,
    warning: `La fuente de subtítulos «${font}» usa cifras oldstyle diminutas (difíciles de leer en fechas y números): cambia a una fuente con cifras alineadas (p. ej. fjalla_one, bebas_neue o cinzel).`,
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
