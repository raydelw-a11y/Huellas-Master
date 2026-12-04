// Intro y Outro oficiales: se ponen o se quitan por documental, cada uno por separado, desde el editor de video.
//
// Quitarlos NO mueve el reloj del documental. El Intro y el Outro siguen ocupando su sitio en la línea de tiempo
// (la voz, los subtítulos, las canciones, los gráficos y los Viral Clips conservan sus tiempos); lo que cambia
// es que la vista previa salta por encima de ellos y la exportación no los codifica ni deja su hueco en el
// audio. Así poner o quitar uno es inmediato y reversible, y nada de lo ya montado se desplaza.
//
// Este archivo es lo que comparten la página y el servidor.

/** `promptConfig` keys (true = shown, false = left out; missing = the documentary's default, see below). */
export const SHOW_INTRO_KEY = 'MOSTRAR_INTRO';
export const SHOW_OUTRO_KEY = 'MOSTRAR_OUTRO';

/**
 * 12/03/2026 00:00 in New York. Documentaries created before it were made with Intro and Outro, so they keep
 * both until someone unticks them; the ones created from then on start without them.
 */
export const BRAND_CLIPS_OFF_BY_DEFAULT_SINCE_MS = Date.parse('2026-12-03T05:00:00.000Z');

/** When the documentary was created (ms), from `createdAt` or from the time carried by its id; 0 = unknown. */
function docCreatedAtMs(doc: any): number {
  const fromField = Date.parse(String(doc?.createdAt || ''));
  if (Number.isFinite(fromField) && fromField > 0) return fromField;
  const idMatch = /^doc-(\d{12,14})-/.exec(String(doc?.id || ''));
  const fromId = idMatch ? Number(idMatch[1]) : 0;
  return Number.isFinite(fromId) && fromId > 0 ? fromId : 0;
}

/** Default for a documentary that has never been asked: older ones show them, new ones do not. */
function brandClipsShownByDefault(doc: any): boolean {
  const createdMs = docCreatedAtMs(doc);
  // Unknown age: treated as an existing documentary (nothing disappears from a montage already made)
  return createdMs <= 0 || createdMs < BRAND_CLIPS_OFF_BY_DEFAULT_SINCE_MS;
}

/** true when the documentary's videos carry the Official Intro. */
export function isOfficialIntroShown(doc: any): boolean {
  const v = doc?.promptConfig?.[SHOW_INTRO_KEY];
  return typeof v === 'boolean' ? v : brandClipsShownByDefault(doc);
}

/** true when the documentary's videos carry the Official Outro. */
export function isOfficialOutroShown(doc: any): boolean {
  const v = doc?.promptConfig?.[SHOW_OUTRO_KEY];
  return typeof v === 'boolean' ? v : brandClipsShownByDefault(doc);
}

/** Length of the Official Intro and of the Official Outro. */
export const OFFICIAL_INTRO_SEC = 8;
export const OFFICIAL_OUTRO_SEC = 8;

/**
 * Seconds the Intro and the Outro take of the PUBLISHED video (8 each, or 0 for the one this documentary does
 * not carry). The script stages take them out of the target duration to know how much narration fits; the
 * documentary's clock is another matter: there the Intro keeps its place whether it is shown or not.
 */
export function officialBrandSeconds(doc: any): { introSec: number; outroSec: number } {
  return {
    introSec: isOfficialIntroShown(doc) ? OFFICIAL_INTRO_SEC : 0,
    outroSec: isOfficialOutroShown(doc) ? OFFICIAL_OUTRO_SEC : 0,
  };
}

/**
 * The same, for the guard that shortens a script that came out too long. The switches can be ticked and
 * unticked at any time, also after the script exists, and doing so must never shorten a script already written:
 * once a documentary's switch has been used (or the documentary was born without Intro and Outro), the guard
 * counts that one as off, which is the roomier of the two budgets. A documentary whose switches were never
 * touched keeps the guard it always had.
 */
export function officialBrandSecondsForTrimGuard(doc: any): { introSec: number; outroSec: number } {
  const introTouched = typeof doc?.promptConfig?.[SHOW_INTRO_KEY] === 'boolean';
  const outroTouched = typeof doc?.promptConfig?.[SHOW_OUTRO_KEY] === 'boolean';
  const byDefault = brandClipsShownByDefault(doc);
  return {
    introSec: !introTouched && byDefault ? OFFICIAL_INTRO_SEC : 0,
    outroSec: !outroTouched && byDefault ? OFFICIAL_OUTRO_SEC : 0,
  };
}

export interface BrandTimeRange {
  start: number;
  end: number;
}

export function isOfficialIntroClip(clip: { id?: string; clipNumber?: number } | null | undefined): boolean {
  return Boolean(clip) && (clip!.id === 'fixed-doc-intro' || Number(clip!.clipNumber) === 0);
}

export function isOfficialOutroClip(clip: { id?: string; clipNumber?: number } | null | undefined): boolean {
  return Boolean(clip) && (clip!.id === 'fixed-doc-outro' || Number(clip!.clipNumber) === 999);
}

/** Timeline ranges of the Intro and/or the Outro that are left out, in order. */
export function hiddenBrandClipRanges(
  clips: ReadonlyArray<{ id?: string; clipNumber?: number; start: number; end: number }>,
  hideIntro: boolean,
  hideOutro: boolean
): BrandTimeRange[] {
  if (!hideIntro && !hideOutro) return [];
  return clips
    .filter((c) => (hideIntro && isOfficialIntroClip(c)) || (hideOutro && isOfficialOutroClip(c)))
    .map((c) => ({ start: c.start, end: c.end }))
    .filter((r) => r.end > r.start + 0.05)
    .sort((x, y) => x.start - y.start);
}

/** true when [start, end] lies inside one of the ranges (a clip that is left out whole). */
export function isRangeHidden(start: number, end: number, ranges: ReadonlyArray<BrandTimeRange>): boolean {
  return ranges.some((r) => Number(r.start) <= start + 0.05 && Number(r.end) >= end - 0.05);
}

/** Seconds of left-out ranges that end at or before `timelineSec` (a second inside one counts up to itself). */
export function hiddenSecBefore(timelineSec: number, ranges: ReadonlyArray<BrandTimeRange>): number {
  let hidden = 0;
  for (const r of ranges) {
    if (!(r.end > r.start)) continue;
    if (timelineSec >= r.end) hidden += r.end - r.start;
    else if (timelineSec > r.start) hidden += timelineSec - r.start;
  }
  return hidden;
}

/**
 * Subtitles of the documentary's clock moved to the clock of the finished video: every left-out range before a
 * cue is taken away and `leadSec` (a gancho in front) is added. A cue that falls whole inside a left-out range is
 * dropped and the rest are numbered again.
 */
export function remapSrtToFinalVideo(
  srt: string,
  ranges: ReadonlyArray<BrandTimeRange>,
  leadSec = 0
): string {
  const toMs = (h: string, m: string, s: string, ms: string) =>
    (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number(ms);
  const fmt = (ms: number) => {
    const t = Math.max(0, Math.round(ms));
    const h = Math.floor(t / 3600000);
    const m = Math.floor((t % 3600000) / 60000);
    const s = Math.floor((t % 60000) / 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(t % 1000).padStart(3, '0')}`;
  };
  const sorted = [...ranges].filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
  const mapSec = (sec: number) => sec - hiddenSecBefore(sec, sorted) + Math.max(0, leadSec);
  const timeLine = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})/;
  const out: string[] = [];
  let n = 0;
  for (const block of String(srt || '').replace(/\r/g, '').trim().split(/\n\s*\n+/)) {
    const lines = block.split('\n');
    const tIdx = lines.findIndex((l) => timeLine.test(l));
    if (tIdx < 0) continue;
    const m = timeLine.exec(lines[tIdx])!;
    const startSec = toMs(m[1], m[2], m[3], m[4]) / 1000;
    const endSec = toMs(m[5], m[6], m[7], m[8]) / 1000;
    if (isRangeHidden(startSec, endSec, sorted)) continue;
    const text = lines.slice(tIdx + 1).join('\n').trim();
    if (!text) continue;
    const newStart = mapSec(startSec);
    const newEnd = Math.max(newStart + 0.05, mapSec(endSec));
    n += 1;
    out.push(`${n}\n${fmt(newStart * 1000)} --> ${fmt(newEnd * 1000)}\n${text}`);
  }
  return out.length > 0 ? `${out.join('\n\n')}\n` : '';
}
