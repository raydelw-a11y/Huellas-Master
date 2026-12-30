/**
 * Automatic quality checks for vertical videos (Shorts / Reels / TikTok / Rumble):
 * 1) Voice-to-caption parity (`checkVoiceCaptionParity`): blocks renders when `display` / `en.display`
 *    changes real words relative to `text` / `en.text` beyond converting spoken numbers to digits.
 * 2) Oldstyle-figure caption font warning (`checkCaptionFontOldstyle`): warns when `captionFont` uses
 *    oldstyle/tiny numerals (e.g. `im_fell`).
 * 3) Local Vision/OCR title check (`runVerticalTitleCheck`): runs `vertical_title_check` under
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

const NUMBER_WORDS = new Set([
  // English cardinals, ordinals, multipliers, connectors
  'zero', 'oh', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
  'hundred', 'hundreds', 'thousand', 'thousands', 'million', 'millions', 'billion', 'billions',
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth',
  'twentieth', 'thirtieth', 'fortieth', 'fiftieth', 'percent', 'per', 'cent', 'half', 'quarter', 'point', 'dollar', 'dollars',
  // Spanish cardinals, ordinals, multipliers
  'cero', 'un', 'uno', 'una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve',
  'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciseis', 'diecisiete', 'dieciocho', 'diecinueve',
  'veinte', 'veintiun', 'veintiuno', 'veintiuna', 'veintidos', 'veintitres', 'veinticuatro', 'veinticinco',
  'veintiseis', 'veintisiete', 'veintiocho', 'veintinueve',
  'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa',
  'cien', 'ciento', 'cientos', 'doscientos', 'doscientas', 'trescientos', 'trescientas', 'cuatrocientos', 'cuatrocientas',
  'quinientos', 'quinientas', 'seiscientos', 'seiscientas', 'setecientos', 'setecientas', 'ochocientos', 'ochocientas',
  'novecientos', 'novecientas', 'mil', 'miles', 'millon', 'millones', 'billon', 'billones',
  'primero', 'primera', 'segundo', 'segunda', 'tercero', 'tercera', 'cuarto', 'cuarta', 'quinto', 'quinta',
  'por', 'ciento', 'medio', 'media', 'coma', 'punto', 'dolar', 'dolares',
]);

const CONNECTOR_WORDS = new Set(['and', 'y', 'a', 'of', 'de', 'the']);

function normalizeWordTokens(raw: string): string[] {
  const clean = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/(\d)[.,](\d)/g, '$1$2')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!clean) return [];
  return clean.split(/\s+/).filter(Boolean);
}

/**
 * Strips pure digits and number-words (plus connectors directly bridging two number tokens,
 * such as "and" in "one hundred and twenty" or "y" in "treinta y dos") so converting
 * spoken numbers to digits NEVER triggers a false positive, while any real word substitution,
 * addition, or omission IS caught.
 */
export function extractNonNumericWords(raw: string): string[] {
  const tokens = normalizeWordTokens(raw);
  const isNum = (t: string | undefined) => Boolean(t && (/^\d+(?:st|nd|rd|th|s)?$/.test(t) || NUMBER_WORDS.has(t)));
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (isNum(t)) continue;
    // Skip connector words like "and"/"y" ONLY when directly between two numeric tokens
    if (CONNECTOR_WORDS.has(t) && isNum(tokens[i - 1]) && isNum(tokens[i + 1])) continue;
    out.push(t);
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
 * keeps the exact same non-numeric words between spoken narration and on-screen captions.
 */
export function checkVoiceCaptionParity(recipe: any): VoiceCaptionParityResult {
  const mismatches: VoiceCaptionMismatch[] = [];
  const lines: any[] = Array.isArray(recipe?.lines) ? recipe.lines : [];

  const checkPair = (lineIndex: number, lang: 'es' | 'en', spokenRaw: unknown, displayRaw: unknown) => {
    const spoken = String(spokenRaw || '').trim();
    const displayed = String(displayRaw || '').trim();
    if (!spoken || !displayed || spoken === displayed) return;
    const spokenWords = extractNonNumericWords(spoken);
    const displayWords = extractNonNumericWords(displayed);
    const { onlyInA: removedWords, onlyInB: addedWords } = multisetDiff(spokenWords, displayWords);
    // Also detect word-order swaps when the multiset matches but the sequence changed
    const sameOrder =
      removedWords.length === 0 &&
      addedWords.length === 0 &&
      spokenWords.length === displayWords.length &&
      spokenWords.every((w, idx) => w === displayWords[idx]);
    if (!sameOrder) {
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
        message: `Línea ${lineIndex + 1} (${lang.toUpperCase()}): el subtítulo (display) cambia palabras reales respecto a la voz (${detailParts.join('; ')}).`,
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
