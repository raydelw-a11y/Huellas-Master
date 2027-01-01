// Viral Clips — on-screen title ("poster" style) shared by the page's preview and the Mac's render, so
// both split the title into the same lines and show each piece at the same moments and sizes.

export const SHORT_TITLE_MAX_CHARS = 40;
export const SHORT_TITLE_MAX_LINES = 2;
/** Maximum glyph-weighted effective length of any single title line at normal poster size. */
export const SHORT_TITLE_MAX_LINE_EFF_CHARS = 25;

export interface ShortTitleValidationResult {
  ok: boolean;
  clean: string;
  length: number;
  lines: string[];
  maxChars: number;
  maxLines: number;
  reason?: 'too_long' | 'too_many_lines' | 'line_too_wide';
  error?: string;
}

function titleLineEffectiveWidth(line: string, widthFactor: number): number {
  const wf = Math.max(1, Math.min(2.85, Number(widthFactor) || 1));
  // Damped scale: wide poster faces (e.g. archivo_black 2.31, stardos_stencil 1.99) are wider than
  // ultra-condensed League Gothic (1.0), so penalize gently (~25% of excess widthFactor) without
  // falsely rejecting crisp 22-30 char 2-line titles like "Tsunami 2004: 800 km/h".
  const dampedScale = 1 + (wf - 1) * 0.25;
  let units = 0;
  for (const ch of String(line || '').toUpperCase()) {
    if (ch === ' ') units += 0.45;
    else if (/[MWÑ@#%&]/.test(ch)) units += 1.35;
    else if (/[IJL1.,:;!¡'’|]/.test(ch)) units += 0.55;
    else units += 1.0;
  }
  return units * dampedScale;
}

/**
 * Raydel (01/01/2027 12:29 PM): on-screen titles for verticals & trailers must be at most
 * 40 characters AND fit in at most 2 lines at normal poster size (no single line overflowing
 * the normal poster width) — shorten the text instead of shrinking the font.
 */
export function validateShortOnScreenTitle(
  rawText: string,
  opts: {
    widthFactor?: number;
    maxChars?: number;
    maxLines?: number;
    maxLineEffChars?: number;
    where?: string;
    splitLines?: (clean: string) => string[];
  } = {}
): ShortTitleValidationResult {
  const maxChars = opts.maxChars ?? SHORT_TITLE_MAX_CHARS;
  const maxLines = opts.maxLines ?? SHORT_TITLE_MAX_LINES;
  const maxLineEffChars = opts.maxLineEffChars ?? SHORT_TITLE_MAX_LINE_EFF_CHARS;
  const wf = Math.max(1, Math.min(2.6, Number(opts.widthFactor) || 1));
  const where = opts.where || 'El título en pantalla';
  const clean = String(rawText || '')
    .replace(/[{}\\|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) {
    return { ok: true, clean: '', length: 0, lines: [], maxChars, maxLines };
  }
  const lines = opts.splitLines ? opts.splitLines(clean) : splitViralTitleLines(clean, wf);
  if (clean.length > maxChars) {
    return {
      ok: false,
      clean,
      length: clean.length,
      lines,
      maxChars,
      maxLines,
      reason: 'too_long',
      error: `${where} («${clean}») tiene ${clean.length} caracteres y el máximo es ${maxChars}: acorta el texto, no achiques la letra.`,
    };
  }
  if (lines.length > maxLines) {
    return {
      ok: false,
      clean,
      length: clean.length,
      lines,
      maxChars,
      maxLines,
      reason: 'too_many_lines',
      error: `${where} («${clean}») ocupa ${lines.length} líneas a tamaño normal y el máximo es ${maxLines}: acorta el texto, no achiques la letra.`,
    };
  }
  const widest = lines.reduce((m, l) => Math.max(m, titleLineEffectiveWidth(l, wf)), 0);
  if (widest > maxLineEffChars) {
    return {
      ok: false,
      clean,
      length: clean.length,
      lines,
      maxChars,
      maxLines,
      reason: 'line_too_wide',
      error: `${where} («${clean}») tiene una línea demasiado ancha para el tamaño normal de letra: acorta el texto, no achiques la letra.`,
    };
  }
  return { ok: true, clean, length: clean.length, lines, maxChars, maxLines };
}

export const VIRAL_TITLE_LOOK = {
  /** Widest line of the big title, as a fraction of the frame width.
   *  Centered at 50%, 0.66 leaves 17% nominal margin on each side so outline/shadow (~2–2.5%)
   *  still keeps >= 14% right safe margin for TikTok/Reels/Shorts UI buttons (and >= 6% left). */
  bigTextWFrac: 0.66,
  /** Largest ASS font size of the big title, as a fraction of the frame height */
  bigFontHFrac: 0.14,
  /** The title that stays on screen after the first seconds: one line as wide as the big title
   *  (two lines for a very long title), never taller than this share of the big title's letters */
  smallTextWFrac: 0.66,
  smallFontScale: 0.6,
  /** "DOCUMENTAL COMPLETO | YA DISPONIBLE" / "FULL DOCUMENTARY | OUT NOW": one wide line */
  noticeTextWFrac: 0.66,
  noticeFontHFrac: 0.075,
  /** Gap between the small title and the YouTube notice, fraction of the frame height */
  noticeGapHFrac: 0.022,
  /** Distance between lines, in ASS font sizes (tight, like a film poster) */
  lineStep: 0.76,
  /** Letter spacing and the "a little bolder" outline, in ASS font sizes */
  spacing: 0.012,
  inkBord: 0.009,
  /** League Gothic: ASS font size (full line height) ÷ CSS em size */
  assHeightRatio: 1.3015,
  boneWhite: '#EFE7D6',
  gold: '#E3AA3C',
  /** A "|" inside a line: what comes before it is bone white, what comes after is gold */
  noticeLines: ['DOCUMENTAL COMPLETO|YA DISPONIBLE'],
  fontFamily: 'League Gothic',
} as const;

/**
 * Title in capitals, split into balanced lines: 1 line for a couple of words, up to 4 for a long title.
 * `widthFactor` is how wide the title's font is next to League Gothic (1): a wide font gets more, shorter
 * lines (up to 5), so its letters do not end up tiny.
 */
export function splitViralTitleLines(rawText: string, widthFactor = 1): string[] {
  const clean = String(rawText || '')
    .replace(/[{}\\|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .slice(0, 90);
  if (!clean) return [];
  const words = clean.split(' ');
  const effLen = clean.length * Math.max(1, Math.min(2.6, Number(widthFactor) || 1));
  // Short titles (<= 40 chars, Raydel 01/01/2027) always wrap cleanly into at most 2 balanced lines
  // regardless of wide poster font widthFactor (e.g. archivo_black / stardos_stencil).
  const wanted =
    clean.length <= SHORT_TITLE_MAX_CHARS
      ? effLen <= 12 || words.length === 1
        ? 1
        : 2
      : effLen <= 9 || words.length === 1
        ? 1
        : effLen <= 44
          ? 2
          : effLen <= 72
            ? 3
            : effLen <= 100
              ? 4
              : 5;
  const lineCount = Math.min(wanted, words.length);
  if (lineCount <= 1) return [clean];
  // Choose the break points that keep the longest line as short as possible (titles are short: try them all)
  let best: string[] = [clean];
  let bestScore = Infinity;
  const walk = (startIdx: number, linesLeft: number, acc: string[]) => {
    if (linesLeft === 1) {
      const lines = [...acc, words.slice(startIdx).join(' ')];
      const lens = lines.map((l) => l.length);
      const score = Math.max(...lens) * 100 + (Math.max(...lens) - Math.min(...lens));
      if (score < bestScore) {
        bestScore = score;
        best = lines;
      }
      return;
    }
    for (let end = startIdx + 1; end <= words.length - (linesLeft - 1); end++) {
      walk(end, linesLeft - 1, [...acc, words.slice(startIdx, end).join(' ')]);
    }
  };
  walk(0, lineCount, []);
  return best;
}

/**
 * Lines of the small title that stays on screen: the whole title on ONE line, as wide as the big title, with
 * the big title's last line still in gold (the "|" marks where the gold starts). A very long title would be
 * unreadable on one line, so it goes on two.
 */
export function buildViralSmallTitleLines(bigLines: string[], widthFactor = 1): string[] {
  const lines = bigLines.map((l) => String(l || '').trim()).filter(Boolean);
  if (lines.length <= 1) return lines;
  const whitePart = lines.slice(0, -1).join(' ');
  const goldPart = lines[lines.length - 1];
  const oneLineMax = 52 / Math.max(1, Math.min(2.6, Number(widthFactor) || 1));
  if (whitePart.length + 1 + goldPart.length <= oneLineMax) return [`${whitePart}|${goldPart}`];
  const words = lines.join(' ').split(' ');
  let best = Math.ceil(words.length / 2);
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const diff = Math.abs(words.slice(0, i).join(' ').length - words.slice(i).join(' ').length);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return [words.slice(0, best).join(' '), words.slice(best).join(' ')];
}

export interface ViralTitleSpan {
  startSec: number;
  endSec: number;
}

/**
 * When each piece is on screen: the big title for the first 8 seconds, then every word shrinks and glides to
 * the small line that stays until the end (`morph`), and the YouTube notice only for the last 5 seconds.
 */
export function computeViralTitleTimeline(
  totalDurSec: number,
  opts: {
    hasTitle: boolean;
    showNotice: boolean;
    /** How long one word takes to go from big to small and the delay between words (the design's transition) */
    shrink?: { durSec: number; staggerSec: number } | null;
    /**
     * The clip is played this much faster (normalizeViralClipSpeed). Times stay on the clip's own timeline (the
     * one of its words), but are chosen so that once sped up the title is still big for 8 seconds, shrinks in
     * the design's time and the notice still shows for the last 5 seconds.
     */
    speed?: number;
  }
): {
  big: ViralTitleSpan | null;
  small: ViralTitleSpan | null;
  /** Big → small: each word starts `staggerSec` after the previous one and takes `durSec` */
  morph: { startSec: number; durSec: number; staggerSec: number } | null;
  notices: ViralTitleSpan[];
} {
  const speed = Number(opts.speed) > 1 ? Number(opts.speed) : 1;
  if (speed !== 1) {
    // Worked out on the seconds seen on screen, then carried back onto the clip's own timeline
    const seen = computeViralTitleTimeline((Number(totalDurSec) || 0) / speed, { ...opts, speed: 1 });
    const back = (sp: ViralTitleSpan): ViralTitleSpan => ({ startSec: sp.startSec * speed, endSec: sp.endSec * speed });
    return {
      big: seen.big ? back(seen.big) : null,
      small: seen.small ? back(seen.small) : null,
      morph: seen.morph
        ? { startSec: seen.morph.startSec * speed, durSec: seen.morph.durSec * speed, staggerSec: seen.morph.staggerSec * speed }
        : null,
      notices: seen.notices.map(back),
    };
  }
  const total = Math.max(0, Number(totalDurSec) || 0);
  const bigEnd = opts.hasTitle ? Math.min(total, 8) : 0;
  const big = opts.hasTitle && total > 0 ? { startSec: 0, endSec: bigEnd } : null;
  const small = opts.hasTitle && total > bigEnd + 1 ? { startSec: bigEnd - 0.05, endSec: total } : null;
  const shrinkDur = opts.shrink && opts.shrink.durSec > 0 ? opts.shrink.durSec : 0.6;
  const shrinkStagger = opts.shrink && opts.shrink.staggerSec >= 0 ? opts.shrink.staggerSec : 0.04;
  const morph = small ? { startSec: bigEnd - 0.4, durSec: shrinkDur, staggerSec: shrinkStagger } : null;
  const notices: ViralTitleSpan[] = [];
  if (opts.showNotice) {
    // Only at the end: the last 5 seconds of the clip (never on top of the big title of a very short clip)
    const NOTICE_SEC = 5;
    const endStart = Math.max(bigEnd, total - NOTICE_SEC);
    if (total - endStart >= 3) notices.push({ startSec: endStart, endSec: total });
  }
  return { big, small, morph, notices };
}

// ---------------------------------------------------------------------------
// Big title vs. faces: when the opening title would sit on someone's face, it starts below the face
// instead (and still glides up to its usual small line afterwards).
// ---------------------------------------------------------------------------

/** A face found in the picture: fractions of the frame, measured from its top-left corner. */
export interface ViralFaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Clip seconds where faces are looked for: spread over the time the big title is on screen. */
export function viralTitleFaceSampleTimes(totalDurSec: number): number[] {
  const end = Math.max(0.4, Math.min(8, Number(totalDurSec) || 0) - 0.3);
  return [0.06, 0.25, 0.5, 0.75, 0.97].map((f) => Number((end * f).toFixed(2)));
}

/** Clip seconds where faces are looked for while a YouTube notice is on screen. */
export function viralNoticeFaceSampleTimes(span: ViralTitleSpan): number[] {
  const start = span.startSec + 0.3;
  const end = Math.max(start, span.endSec - 0.3);
  return [start, (start + end) / 2, end].map((t) => Number(t.toFixed(2)));
}

/** Lowest point the big title may reach: it never comes down onto the captions. */
export function viralTitleMaxBottomFrac(captionYPercent: number): number {
  const captionBottom = Math.max(20, Math.min(88, Number(captionYPercent) || 75)) / 100;
  return captionBottom - 0.09;
}

/**
 * Top of the big title (fraction of the frame height). It stays at `defaultTopFrac` unless a face is under
 * it; then it goes just below that face, and below the next one if it lands on another. When there is no
 * room left above the captions, it stays where it always is.
 */
export function computeViralBigTitleTopFrac(opts: {
  defaultTopFrac: number;
  textHeightFrac: number;
  faces: ViralFaceBox[];
  maxBottomFrac: number;
}): number {
  const { defaultTopFrac, textHeightFrac, maxBottomFrac } = opts;
  const GAP = 0.025;
  // Small faces in a crowd are not worth moving the title for; the title spans the middle 66% of the width
  const faces = (opts.faces || []).filter(
    (f) => f && f.h >= 0.05 && f.w > 0 && f.x < 0.83 && f.x + f.w > 0.17
  );
  if (faces.length === 0 || !(textHeightFrac > 0)) return defaultTopFrac;
  let top = defaultTopFrac;
  for (let i = 0; i < 8; i++) {
    const under = faces.filter((f) => f.y < top + textHeightFrac && f.y + f.h > top);
    if (under.length === 0) break;
    top = Math.max(...under.map((f) => f.y + f.h)) + GAP;
    if (top + textHeightFrac > maxBottomFrac) return defaultTopFrac;
  }
  return top;
}

// ---------------------------------------------------------------------------
// Cover: the clip's very last frame is a still from the clip with the big title on it (no captions, no
// notice), so it can be picked as the cover on any network. The page chooses the frame; it can be changed.
// ---------------------------------------------------------------------------


/** Clip seconds offered as cover frames: twelve, spread over the clip (never its very first or last instant). */
export function viralCoverCandidateTimes(totalDurSec: number): number[] {
  const total = Math.max(0, Number(totalDurSec) || 0);
  if (total < 1) return [];
  const count = 12;
  return Array.from({ length: count }, (_v, i) => Number((total * (0.04 + (0.92 * i) / (count - 1))).toFixed(2)));
}

/**
 * Rough height of the big title (fraction of the frame height), from its lines alone. `font` is the title's
 * font when it is not League Gothic: how wide its capitals are next to League Gothic's and how tall they are
 * next to its ASS font size (both from the fonts list).
 */
export function estimateViralBigTitleHeightFrac(
  lines: string[],
  font?: { widthFactor: number; capAss: number; lineStepFactor?: number }
): number {
  if (lines.length === 0) return 0;
  const widest = Math.max(...lines.map((l) => l.replace('|', ' ').length));
  const REF_CAP = 0.5675;
  const capAss = font && font.capAss > 0 ? font.capAss : REF_CAP;
  const capRatio = capAss / REF_CAP;
  // League Gothic capitals: about 0.235 font sizes wide each (measured on real titles); the frame is 9:16
  const charW = 0.235 * (font ? font.widthFactor * capRatio : 1);
  const fontFrac = Math.min(
    VIRAL_TITLE_LOOK.bigFontHFrac / capRatio,
    (VIRAL_TITLE_LOOK.bigTextWFrac * 0.5625) / Math.max(1, widest * charW)
  );
  const lineStep = VIRAL_TITLE_LOOK.lineStep * (font?.lineStepFactor && font.lineStepFactor > 0 ? font.lineStepFactor : 1);
  return ((lines.length - 1) * lineStep + 0.62) * capRatio * fontFrac;
}

/** A face (big enough to count) whose centre is in the upper half of the frame. */
export function viralFaceInUpperHalf(faces: ViralFaceBox[]): boolean {
  return (faces || []).some((f) => f && f.h >= 0.05 && f.y + f.h / 2 < 0.5);
}
/** The top of a title of this height (fraction of the frame) centred in the frame. */
export function viralTitleMiddleTopFrac(textHeightFrac: number): number {
  return Math.max(0, (1 - Math.max(0, textHeightFrac)) / 2);
}

/**
 * Where the title goes on the cover: its usual place under the logo, at full size; a face in the upper half
 * of the frame sends it to the middle, so the face stays clear (trailers first, Viral Clips too since
 * 12/10/2026, the user's choice). `covered` tells whether it still lands on a face, so the page can prefer
 * frames where it does not.
 */
export function computeViralCoverTitlePlacement(opts: {
  defaultTopFrac: number;
  textHeightFrac: number;
  faces: ViralFaceBox[];
  /** A face in the upper half sends the title to the middle of the frame (default: yes; false keeps it at the top) */
  middleWhenFaceAbove?: boolean;
}): { topFrac: number; scale: number; covered: boolean } {
  const faces = (opts.faces || []).filter((f) => f && f.h >= 0.05);
  const topFrac =
    opts.middleWhenFaceAbove !== false && viralFaceInUpperHalf(faces)
      ? viralTitleMiddleTopFrac(opts.textHeightFrac)
      : opts.defaultTopFrac;
  const covered = faces.some((f) => f.y < topFrac + opts.textHeightFrac && f.y + f.h > topFrac);
  return { topFrac, scale: 1, covered };
}

/**
 * How good a frame is as a cover: a big, centred face; a sharp picture (`sharpNorm` is its sharpness
 * relative to the sharpest candidate, 0–1); neither too dark nor burnt; and, as a small extra, a title
 * that does not land on a face.
 */
export function scoreViralCoverFrame(opts: {
  faces: ViralFaceBox[];
  sharpNorm: number;
  luma: number;
  defaultTopFrac: number;
  textHeightFrac: number;
}): number {
  const faces = (opts.faces || []).filter((f) => f && f.h >= 0.05);
  let score = 0.7 * Math.max(0, Math.min(1, opts.sharpNorm));
  if (faces.length > 0) {
    const main = faces.reduce((a, b) => (b.h > a.h ? b : a));
    score += Math.min(1, main.h / 0.28);
    score += 0.3 * Math.max(0, 1 - Math.abs(main.x + main.w / 2 - 0.5) * 2.4);
  }
  if (opts.luma < 0.16) score -= 0.6;
  else if (opts.luma < 0.25) score -= 0.25;
  else if (opts.luma > 0.88) score -= 0.3;
  if (opts.textHeightFrac > 0) {
    const place = computeViralCoverTitlePlacement({
      defaultTopFrac: opts.defaultTopFrac,
      textHeightFrac: opts.textHeightFrac,
      faces: opts.faces,
    });
    // Between two similar frames, the one where the title does not land on a face is preferred
    if (place.covered) score -= 0.3;
  }
  return Number(score.toFixed(3));
}
