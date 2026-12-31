/**
 * Real archive images used as B-Roll (shared by the page and the Mac server).
 *
 * New documentaries get, on top of the AI static B-Roll (one every 2 minutes, regular), a few REAL period
 * images: one every ~4 minutes (one inside the first 2 minutes, the rest at chapter changes, one at the close).
 * Stage 8 marks those rows; Gemini writes a fallback AI still plate for them plus 3 search phrases
 * ("[Real Archive Search: a | b | c]"); the Mac searches free public archives with licence metadata
 * (Wikimedia Commons, Library of Congress) and only accepts public domain / clearly free licences.
 * An accepted image becomes a normal static B-Roll (camera motion, 4K 60fps, 9:16, review); when nothing
 * suitable is found, or the user discards it, the row stays an AI B-Roll.
 */
import type { ArchiveImageCredit } from '../types';

/** promptConfig key: minutes between real archive images ("OFF" or missing = off: only new documentaries get it). */
export const ARCHIVE_REAL_INTERVAL_KEY = 'ARCHIVO_REAL_INTERVALO_MIN';
export const ARCHIVE_REAL_INTERVAL_DEFAULT_MIN = 4;
/** promptConfig key: '1' = the AI B-Roll goes ONLY on the planned rows, one every interval, never extra ones. */
export const BROLL_REGULAR_KEY = 'BROLL_REGULAR';

/** Minimum distance, in scenes, between a real archive image and any AI B-Roll (so they never come back to back). */
export const ARCHIVE_MIN_GAP_FROM_BROLL = 3;

type PromptConfigLike = Record<string, any> | null | undefined;

export function realArchiveIntervalMin(promptConfig: PromptConfigLike): number {
  const raw = String(promptConfig?.[ARCHIVE_REAL_INTERVAL_KEY] ?? '').trim();
  if (!raw || raw.toUpperCase() === 'OFF' || raw === '0') return 0;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(2, n) : 0;
}

export function isBrollRegularDoc(promptConfig: PromptConfigLike): boolean {
  return String(promptConfig?.[BROLL_REGULAR_KEY] ?? '').trim() === '1';
}

export interface ArchiveSlotRow {
  clipNum: number;
  startSec: number;
  endSec: number;
  text: string;
}

const ARCHIVE_FRIENDLY_RE =
  /\b(ciudad|calle|avenida|puerto|muelle|barco|buque|nav[ií]o|flota|tren|estaci[oó]n|f[aá]brica|obreros?|trabajadores|multitud|edificio|torre|rascacielos|puente|catedral|iglesia|palacio|castillo|plaza|mercado|mapa|plano|peri[oó]dico|diario|carta|documento|fotograf[ií]a|retrato|grabado|construcci[oó]n|obra|t[uú]nel|metro|aeropuerto|hospital|laboratorio|ej[eé]rcito|soldados|guerra|desfile|inauguraci[oó]n|city|street|harbou?r|port|ship|fleet|train|station|factory|workers|crowd|building|tower|skyscraper|bridge|cathedral|church|palace|castle|square|market|map|newspaper|letter|document|photograph|portrait|engraving|construction|tunnel|subway|hospital|laboratory|army|soldiers|war|parade|opening)\b/gi;

/**
 * Picks the rows that get a real archive image: about one every `intervalMin` minutes (rounded), the first
 * inside the first two minutes, the last near the close, the rest spread between them and pulled to the nearest
 * chapter change. Never on an AI B-Roll row, never within ARCHIVE_MIN_GAP_FROM_BROLL scenes of one.
 */
export function pickRealArchiveSlots(
  rows: ArchiveSlotRow[],
  opts: { intervalMin: number; brollNums?: Iterable<number>; chapterStartSecs?: number[] }
): number[] {
  const intervalMin = Number(opts.intervalMin) || 0;
  if (!rows.length || intervalMin <= 0) return [];
  const sorted = [...rows].sort((a, b) => a.startSec - b.startSec);
  const totalEnd = sorted[sorted.length - 1].endSec || 0;
  if (totalEnd < 90) return [];
  const brollNums = Array.from(opts.brollNums || []);
  const chapters = (opts.chapterStartSecs || []).filter((s) => Number.isFinite(s)).sort((a, b) => a - b);
  const count = Math.max(1, Math.round(totalEnd / (intervalMin * 60)));

  const openingTarget = Math.min(75, totalEnd * 0.25);
  const closingTarget = Math.max(openingTarget + 60, totalEnd - 50);
  const targets: Array<{ t: number; win: number; chapterPull: boolean }> = [{ t: openingTarget, win: 45, chapterPull: false }];
  if (count >= 2) {
    for (let k = 1; k <= count - 2; k++) {
      targets.push({
        t: openingTarget + (k * (closingTarget - openingTarget)) / (count - 1),
        win: 60,
        chapterPull: true,
      });
    }
    targets.push({ t: closingTarget, win: 50, chapterPull: false });
  }

  const chosen: ArchiveSlotRow[] = [];
  for (const target of targets) {
    let t = target.t;
    if (target.chapterPull && chapters.length) {
      const near = chapters.reduce((best, c) => (Math.abs(c - t) < Math.abs(best - t) ? c : best), chapters[0]);
      if (Math.abs(near - t) <= target.win) t = near;
    }
    let best: ArchiveSlotRow | null = null;
    let bestScore = -Infinity;
    for (const r of sorted) {
      if (r.clipNum < 3) continue;
      if (r.endSec > totalEnd - 12) continue;
      if (Math.abs(r.startSec - t) > target.win) continue;
      if (brollNums.some((b) => Math.abs(b - r.clipNum) < ARCHIVE_MIN_GAP_FROM_BROLL)) continue;
      if (chosen.some((c) => Math.abs(c.startSec - r.startSec) < 45 || Math.abs(c.clipNum - r.clipNum) < 4)) continue;
      let score = -Math.abs(r.startSec - t) * 0.5;
      const hits = String(r.text || '').match(ARCHIVE_FRIENDLY_RE);
      if (hits) score += Math.min(4, hits.length) * 8;
      if (/\b1[5-9]\d\d\b|\b20[0-2]\d\b/.test(r.text || '')) score += 6;
      if (target.chapterPull && chapters.some((c) => Math.abs(c - r.startSec) < 1.5)) score += 10;
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    if (best) chosen.push(best);
  }
  return chosen.map((r) => r.clipNum).sort((a, b) => a - b);
}

/** Chapter changes guessed from the timeline: a row that follows a pause marker or a silence of 1 s or more. */
export function guessChapterStartSecs(rows: ArchiveSlotRow[]): number[] {
  const out: number[] = [];
  const sorted = [...rows].sort((a, b) => a.startSec - b.startSec);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const gap = sorted[i].startSec - prev.endSec;
    if (gap >= 1 || /\[pausa|\[pause|\n\s*\n/i.test(prev.text || '')) out.push(sorted[i].startSec);
  }
  return out;
}

/** "[Real Archive Search: a | b | c]" written by Gemini in the Image line of an archive row. */
export const REAL_ARCHIVE_SEARCH_TAG_RE = /\[\s*Real\s+Archive\s+Search\s*:\s*([^\]]+)\]/i;

/** Splits the search phrases of one tag (at most 3, each short). */
export function parseArchiveSearchTerms(tagBody: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of String(tagBody || '').split(/\s*[|;]\s*/)) {
    const t = raw.replace(/["“”*_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const k = t.toLowerCase();
    if (t.length < 3 || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= 3) break;
  }
  return out;
}

/** Search phrases per scene number, read from Gemini's raw Stage 8 answer (the page parser drops unknown tags). */
export function extractArchiveSearchTermsByScene(rawText: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const re = /^\s*(?:\*\*)?(?:Image|Clip)\s+0*(\d{1,3})\b/gim;
  const marks: Array<{ num: number; idx: number }> = [];
  const text = String(rawText || '');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) marks.push({ num: Number(m[1]), idx: m.index });
  marks.forEach((mk, i) => {
    const chunk = text.slice(mk.idx, i + 1 < marks.length ? marks[i + 1].idx : text.length);
    const tag = chunk.match(REAL_ARCHIVE_SEARCH_TAG_RE);
    if (!tag) return;
    const terms = parseArchiveSearchTerms(tag[1]);
    if (terms.length && !out.has(mk.num)) out.set(mk.num, terms);
  });
  return out;
}

/** Removes the search tag from a prompt line (it must never reach Google Flow). */
export function stripArchiveSearchTag(text: string): string {
  return String(text || '')
    .replace(new RegExp(REAL_ARCHIVE_SEARCH_TAG_RE.source, 'gi'), '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Normalises the licence of a candidate and says whether it may be used: public domain, CC0, CC BY, CC BY-SA
 * and "No known restrictions" only. Anything non-commercial, no-derivatives, GFDL-only, fair use or unknown is
 * refused (returns null).
 */
export function acceptableArchiveLicense(raw: {
  shortName?: string;
  code?: string;
  usageTerms?: string;
  rightsAdvisory?: string;
}): string | null {
  const all = [raw.shortName, raw.code, raw.usageTerms, raw.rightsAdvisory]
    .map((s) => String(s || '').replace(/<[^>]+>/g, ' ').trim())
    .filter(Boolean)
    .join(' | ');
  if (!all) return null;
  if (/\bnc\b|non[- ]?commercial|\bnd\b|no[- ]?deriv|fair use|non-free|all rights reserved|permission (?:is )?required|rights status not evaluated|restricted/i.test(all.replace(/no known restrictions?|no restrictions/gi, ''))) {
    return null;
  }
  const short = String(raw.shortName || '').trim();
  const code = String(raw.code || '').trim().toLowerCase();
  if (/^cc0\b|cc-zero|cc0 1\.0/i.test(short) || code === 'cc0') return 'CC0';
  const ccm = (short.match(/\bcc[- ]by(?:[- ]sa)?(?:[- ]\d(?:\.\d)?)?\b/i) || code.match(/^cc-by(?:-sa)?(?:-\d(?:\.\d)?)?/))?.[0];
  if (ccm) {
    const norm = ccm.toUpperCase().replace(/[- ]+/g, ' ').replace(/^CC BY SA/, 'CC BY-SA');
    return norm.replace(/^CC BY-SA (\d)/, 'CC BY-SA $1').replace(/^CC BY (\d)/, 'CC BY $1');
  }
  if (/public domain|^pd\b|\bpd-|^pd$/i.test(short) || code === 'pd' || /public domain/i.test(all)) return 'Public domain';
  if (/no known (?:copyright )?restrictions|no restrictions/i.test(all)) return 'No known restrictions';
  if (/^gfdl/i.test(short)) return null;
  return null;
}

const PROVIDER_LABEL: Record<ArchiveImageCredit['provider'], string> = {
  wikimedia_commons: 'Wikimedia Commons',
  library_of_congress: 'Library of Congress',
  openverse: 'Openverse',
};

/**
 * Year to show for an image. Wikimedia Commons sometimes gives the upload date instead of the date of the
 * original (years like 2011): a Commons year from 2005 on is not shown.
 */
export function archiveDisplayYear(img: ArchiveImageCredit | null | undefined): string {
  const year = String(img?.year || '').trim();
  if (!year) return '';
  const n = Number((year.match(/\d{4}/) || [])[0]);
  if (img?.provider === 'wikimedia_commons' && Number.isFinite(n) && n >= 2005) return '';
  // A modern photo found through Openverse often carries the year of its subject, taken from its own title
  // ("1715 Treasure fleet" photographed today showed as "1715"): that year is not the image's date
  if (img?.provider === 'openverse' && Number.isFinite(n) && String(img?.title || '').includes(String(n))) return '';
  return year;
}

/** Short neutral on-screen credit: source and year only ("Library of Congress · 1931"). */
export function archiveOnScreenCredit(img: ArchiveImageCredit | null | undefined): string {
  if (!img) return '';
  const author = String(img.author || '').trim();
  const who =
    String(img.institution || '').trim() ||
    ((img.provider === 'wikimedia_commons' || img.provider === 'openverse') && author && author.length <= 36 && !/unknown|desconocido|anonymous/i.test(author)
      ? author
      : '') ||
    PROVIDER_LABEL[img.provider] ||
    'Archive';
  const year = archiveDisplayYear(img);
  return year ? `${who} · ${year}` : who;
}

/** Parses the first plausible year (1000–2029) out of a free-form date text; keeps "c." when it says circa. */
export function archiveYearFromText(text: string | undefined | null): string {
  const t = String(text || '').replace(/<[^>]+>/g, ' ');
  const m = t.match(/\b(1\d{3}|20[0-2]\d)\b/);
  if (!m) return '';
  return /\b(?:ca?\.|circa|approx|about|aprox)\s*\[?\s*$/i.test(t.slice(0, m.index)) ? `c. ${m[1]}` : m[1];
}

export interface ArchiveCreditClipLike {
  clipNumber: number;
  timeRange?: string;
  brollOrigin?: 'ai' | 'archive';
  archiveImage?: ArchiveImageCredit;
  archiveStatus?: string;
  videoSavedFileName?: string;
}

/** The real archive images that are really in the documentary (accepted file, origin archive). */
export function usedArchiveImages(clips: ArchiveCreditClipLike[] | null | undefined): ArchiveCreditClipLike[] {
  return (clips || [])
    .filter(
      (c) =>
        c &&
        c.brollOrigin === 'archive' &&
        c.archiveImage &&
        c.archiveImage.sourceUrl &&
        c.archiveStatus !== 'rejected' &&
        String(c.videoSavedFileName || '').trim()
    )
    .sort((a, b) => a.clipNumber - b.clipNumber);
}

/**
 * Full credits for the YouTube description (Stage 9): one line per image with title, author, holder, licence
 * and the source page (what CC BY / BY-SA require; harmless for public domain).
 */
export function buildArchiveCreditsBlock(
  clips: ArchiveCreditClipLike[] | null | undefined,
  lang: 'es' | 'en' = 'es'
): string {
  const used = usedArchiveImages(clips);
  if (!used.length) return '';
  const head = lang === 'en' ? 'Archival images:' : 'Imágenes de archivo:';
  const lines = used.map((c) => {
    const img = c.archiveImage as ArchiveImageCredit;
    const parts = [
      img.title ? `"${img.title.replace(/\s+/g, ' ').trim().slice(0, 120)}"` : '',
      img.author && !/unknown|desconocido|anonymous/i.test(img.author) ? img.author : '',
      archiveDisplayYear(img),
      img.institution || PROVIDER_LABEL[img.provider] || '',
      img.license ? (img.licenseUrl && /^CC /.test(img.license) ? `${img.license} (${img.licenseUrl})` : img.license) : '',
      img.sourceUrl,
    ].filter(Boolean);
    return `• ${parts.join(' — ')}`;
  });
  return `${head}\n${lines.join('\n')}`;
}

/**
 * Appends (or refreshes) the credits block at the end of a description. The block may hold several parts (the
 * archive images and the sources of the quotes on screen): every one of them already there is replaced.
 */
export function withArchiveCredits(description: string, block: string): string {
  let base = String(description || '');
  for (let i = 0; i < 4; i++) {
    const next = base.replace(
      /\n*(?:Imágenes de archivo|Archival images|Fuentes de las citas|Quote sources):\n(?:•[^\n]*\n?)+\s*$/i,
      ''
    );
    if (next === base) break;
    base = next;
  }
  base = base.trimEnd();
  if (!block) return base;
  return base ? `${base}\n\n${block}` : block;
}

/** Clip fields that belong to the real archive image of a row. */
export const ARCHIVE_CLIP_FIELDS = [
  'brollOrigin',
  'archiveImage',
  'archiveCandidates',
  'archiveSearchTerms',
  'archiveStatus',
  'archiveUpdatedAt',
] as const;

function isValidHttpUrl(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** True only when `archiveImage` carries a valid http(s) `imageUrl` or `sourceUrl` (never accepts `{}` or `'error'`). */
export function hasValidArchiveImage(img: any): boolean {
  if (!img || typeof img !== 'object') return false;
  return isValidHttpUrl(img.imageUrl) || isValidHttpUrl(img.sourceUrl);
}

/** Pure helper for `purge-discarded-clip`: cleaning old discarded files alone NEVER revokes a valid approval; only an active discard or an actual video replacement does. */
export function shouldResetReviewOnClipPurge(o: {
  hadDiscard: boolean;
  prevFileName?: string;
  nextFileName?: string;
  prevSavedAt?: number;
  savedAt?: number;
  isSameFile: (a: string, b: string) => boolean;
}): boolean {
  if (o.hadDiscard) return true;
  if (o.nextFileName && o.prevFileName && !o.isSameFile(o.prevFileName, o.nextFileName)) return true;
  const prevAt = Number(o.prevSavedAt || 0);
  const nextAt = Number(o.savedAt || 0);
  if (o.nextFileName && nextAt > 0 && (prevAt <= 0 || nextAt > prevAt)) return true;
  return false;
}

/** Returns `base` with the archive fields of `other` when `other` changed them later (merge of two copies). */
export function withNewerArchiveFields<T extends Record<string, any>>(base: T, other: Record<string, any> | null | undefined): T {
  const normalizeArchiveStatus = <U extends Record<string, any>>(row: U): U => {
    if (row?.brollOrigin === 'archive' && hasValidArchiveImage(row?.archiveImage) && !row?.archiveStatus) {
      return { ...row, archiveStatus: 'found' };
    }
    return row;
  };
  if (!other) return normalizeArchiveStatus(base);
  const bAt = Number(base?.archiveUpdatedAt || 0);
  const oAt = Number(other?.archiveUpdatedAt || 0);
  if (oAt < bAt) return normalizeArchiveStatus(base);
  if (oAt === bAt) {
    // Explicit rejection ALWAYS wins a timestamp tie in BOTH directions (never resurrect a rejected archive image).
    if (base?.archiveStatus === 'rejected') return normalizeArchiveStatus(base);
    if (other.archiveStatus === 'rejected') {
      const out: Record<string, any> = { ...base };
      for (const k of ARCHIVE_CLIP_FIELDS) {
        if (other[k] === undefined) delete out[k];
        else out[k] = other[k];
      }
      return normalizeArchiveStatus(out) as T;
    }
    const otherHasRealArchive = other.brollOrigin === 'archive' && hasValidArchiveImage(other.archiveImage);
    const baseHasRealArchive = base?.brollOrigin === 'archive' && hasValidArchiveImage(base?.archiveImage);
    if (!(otherHasRealArchive && !baseHasRealArchive)) return normalizeArchiveStatus(base);
  }
  const out: Record<string, any> = { ...base };
  for (const k of ARCHIVE_CLIP_FIELDS) {
    if (other[k] === undefined) delete out[k];
    else out[k] = other[k];
  }
  return normalizeArchiveStatus(out) as T;
}

export interface IncompleteArchiveClipIssue {
  clipNumber: number;
  reason: 'missing_archive_image' | 'missing_broll_origin' | 'missing_archive_status';
}

/** Detects archive clips whose metadata is incomplete (missing `brollOrigin: 'archive'`, `archiveImage`, or `archiveStatus: 'found'`). */
export function findIncompleteArchiveClips(
  clips: Array<{ clipNumber: number; brollOrigin?: string; archiveImage?: any; archiveStatus?: string }> | null | undefined
): IncompleteArchiveClipIssue[] {
  const issues: IncompleteArchiveClipIssue[] = [];
  for (const c of clips || []) {
    if (!c) continue;
    const clipNumber = Number(c.clipNumber || 0);
    const hasImg = hasValidArchiveImage(c.archiveImage);
    if (c.brollOrigin === 'archive' && !hasImg) {
      issues.push({ clipNumber, reason: 'missing_archive_image' });
    } else if (c.archiveStatus === 'found' && !hasImg) {
      issues.push({ clipNumber, reason: 'missing_archive_image' });
    } else if (c.brollOrigin === 'archive' && hasImg && c.archiveStatus !== 'found') {
      issues.push({ clipNumber, reason: 'missing_archive_status' });
    } else if (hasImg && c.archiveStatus !== 'rejected' && c.brollOrigin !== 'archive') {
      issues.push({ clipNumber, reason: 'missing_broll_origin' });
    } else if (c.archiveStatus === 'found' && c.brollOrigin !== 'archive') {
      issues.push({ clipNumber, reason: 'missing_broll_origin' });
    }
  }
  return issues;
}

/**
 * Rows that keep their still plate whatever the interval says: real archive rows (with search phrases or a real
 * image) and rows whose B-roll video is already rendered.
 */
export function brollKeepClipNums(
  clips: Array<{ clipNumber: number; archiveSearchTerms?: string[]; brollOrigin?: string; archiveStatus?: string; videoSavedFileName?: string; isStaticBroll?: boolean }> | null | undefined
): Set<number> {
  const out = new Set<number>();
  for (const c of clips || []) {
    if (!c) continue;
    const isArchiveRow =
      (Array.isArray(c.archiveSearchTerms) && c.archiveSearchTerms.length > 0) || c.brollOrigin === 'archive';
    const rendered = c.isStaticBroll && /_Broll_4K\.(?:mp4|mov|webm)$/i.test(String(c.videoSavedFileName || ''));
    if (isArchiveRow || rendered) out.add(Number(c.clipNumber));
  }
  return out;
}
