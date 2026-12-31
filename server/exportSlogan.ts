// The channel's official slogan in what an export carries (12/25/2026; extended 12/31/2026 with plaques, description
// and structured pre-ready verification): checks voice, plaques/cards, subtitles and description per language so no
// documentary is marked ready with a free translation («Every story leaves a mark…»).
import { checkSloganText, hasSlogan, isCustomSlogan, sloganWarning, type SloganLang } from '../src/utils/officialSlogan';
import { CHANNEL_SLOGAN } from '../src/utils/docLanguage';
import { parseSrtCues } from './langVersions';
import { guessLang } from './shortReviewFields';

export interface SloganCheckIssue {
  where: 'voice' | 'plaque' | 'subtitles' | 'description';
  detail: string;
}

export interface ExportSloganCheckResult {
  ok: boolean;
  lang: SloganLang;
  warning: string;
  issues: SloganCheckIssue[];
}

/** Extracts all human-readable strings from documentary graphic plaques (closing cards, quotes, date cards, stamps). */
export function extractPlaqueTexts(docGraphics: unknown): string[] {
  if (!Array.isArray(docGraphics)) return [];
  const out: string[] = [];
  for (const g of docGraphics) {
    if (!g || typeof g !== 'object') continue;
    const rec = g as Record<string, unknown>;
    for (const k of ['line1', 'line2', 'quote', 'oldText', 'newText', 'text', 'title', 'subtitle', 'label']) {
      const v = rec[k];
      if (typeof v === 'string' && v.trim()) out.push(v.trim());
    }
  }
  return out;
}

export function verifyExportOfficialSlogan(o: {
  /** the subtitles the export received ('' = none) */
  srt: string;
  /** the documentary's own language, slogan, script and description */
  docLang: SloganLang;
  docSlogan?: string;
  docScript?: string;
  docDescription?: string;
  /** plaque/card objects (`overlays.docGraphics`) or raw plaque strings */
  docGraphics?: unknown;
  plaqueTexts?: string[];
  /** the voice is a file named in the request, not the documentary's own */
  otherVoice?: boolean;
  /** what the saved track of a language says of itself (langVersions.ts, savedTrackSloganWarning) */
  savedTrack?: (lang: SloganLang) => string;
}): ExportSloganCheckResult {
  if (isCustomSlogan(o.docSlogan)) {
    return { ok: true, lang: o.docLang, warning: '', issues: [] };
  }
  const issues: SloganCheckIssue[] = [];
  const text = parseSrtCues(String(o.srt || '')).map((c) => c.text).join(' ');
  const fallbackLang: SloganLang = o.otherVoice ? (o.docLang === 'en' ? 'es' : 'en') : o.docLang;
  const lang: SloganLang = text.trim() ? (guessLang(text.split(/\s+/)) || fallbackLang) : fallbackLang;
  const official = `«${CHANNEL_SLOGAN[lang]}»`;

  // 1. Subtitles + voice (and saved track when exporting another language)
  if (!text.trim()) {
    if (o.otherVoice) {
      const track = o.savedTrack?.(lang) || '';
      const detail = track
        ? `Esta exportación lleva otra pista de voz y llegó sin subtítulos. En la pista guardada del documental: ${track}`
        : 'Esta exportación lleva otra pista de voz y llegó sin sus subtítulos: no se pudo comprobar que diga el eslogan oficial palabra por palabra.';
      issues.push({ where: 'voice', detail });
    } else if (o.docScript?.trim()) {
      const inScript = sloganWarning({ lang, voice: o.docScript, expected: false });
      if (inScript) issues.push({ where: 'voice', detail: inScript });
    }
  } else {
    const inSubtitles = sloganWarning({ lang, subtitles: text, expected: hasSlogan(String(o.docScript || '')) });
    if (inSubtitles) issues.push({ where: 'subtitles', detail: inSubtitles });
    if (lang !== o.docLang) {
      const track = o.savedTrack?.(lang) || '';
      if (track) issues.push({ where: 'voice', detail: track });
    }
  }

  // 2. Plaques / closing cards (docGraphics)
  const plaques = [...extractPlaqueTexts(o.docGraphics), ...(Array.isArray(o.plaqueTexts) ? o.plaqueTexts : [])];
  if (plaques.length > 0) {
    const badSays: string[] = [];
    for (const p of plaques) {
      const chk = checkSloganText(p, lang);
      for (const s of chk.says) if (!badSays.includes(s)) badSays.push(s);
    }
    if (badSays.length > 0) {
      issues.push({
        where: 'plaque',
        detail: `El eslogan oficial está cambiado en la placa en pantalla: dice ${badSays.map((s) => `«${s}»`).join(' y ')} y debe decir ${official}.`,
      });
    }
  }

  // 3. Primary description (when exporting primary language)
  if (lang === o.docLang && o.docDescription?.trim()) {
    const inDesc = sloganWarning({ lang, description: o.docDescription, expected: false });
    if (inDesc) issues.push({ where: 'description', detail: inDesc });
  }

  const warning = issues.map((i) => i.detail).join(' ');
  return { ok: issues.length === 0, lang, warning, issues };
}

export function exportSloganNote(o: Parameters<typeof verifyExportOfficialSlogan>[0]): string {
  return verifyExportOfficialSlogan(o).warning;
}
