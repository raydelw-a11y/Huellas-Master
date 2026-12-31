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
  checked: {
    voice: boolean;
    plaque: boolean;
    subtitles: boolean;
    description: boolean;
  };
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
    return {
      ok: true,
      lang: o.docLang,
      warning: '',
      issues: [],
      checked: { voice: false, plaque: false, subtitles: false, description: false },
    };
  }
  const issues: SloganCheckIssue[] = [];
  const text = parseSrtCues(String(o.srt || '')).map((c) => c.text).join(' ');
  // Skeptic R2 #2: determine voice language independently from subtitle language so cross-language subtitles
  // (e.g. EN subtitles on an ES doc with primary ES voice) NEVER mask an altered primary script or description!
  const voiceLang: SloganLang = o.otherVoice ? (o.docLang === 'en' ? 'es' : 'en') : o.docLang;
  const subLang: SloganLang = text.trim() ? (guessLang(text.split(/\s+/)) || voiceLang) : voiceLang;
  const checked = { voice: false, plaque: false, subtitles: false, description: false };

  // 1a. Subtitles (when present)
  if (text.trim()) {
    checked.subtitles = true;
    const inSubtitles = sloganWarning({ lang: subLang, subtitles: text, expected: hasSlogan(String(o.docScript || '')) });
    if (inSubtitles) issues.push({ where: 'subtitles', detail: inSubtitles });
  }

  // 1b. Voice — ALWAYS checked in `voiceLang` independently of `subLang`
  if (o.otherVoice) {
    const track = o.savedTrack?.(voiceLang) || '';
    if (track) {
      checked.voice = true;
      issues.push({ where: 'voice', detail: track });
    } else if (!text.trim()) {
      issues.push({
        where: 'voice',
        detail: 'Esta exportación lleva otra pista de voz y llegó sin sus subtítulos: no se pudo comprobar que diga el eslogan oficial palabra por palabra.',
      });
    } else if (o.savedTrack) {
      checked.voice = true;
    }
  } else {
    if (o.docScript?.trim()) {
      checked.voice = true;
      const inScript = sloganWarning({ lang: o.docLang, voice: o.docScript, expected: false });
      if (inScript) issues.push({ where: 'voice', detail: inScript });
    }
    if (subLang !== o.docLang && o.savedTrack) {
      const track = o.savedTrack(subLang) || '';
      if (track) issues.push({ where: 'voice', detail: track });
    }
  }

  // 2. Plaques / closing cards (docGraphics) — check in voiceLang (and subLang if different)
  const plaques = [...extractPlaqueTexts(o.docGraphics), ...(Array.isArray(o.plaqueTexts) ? o.plaqueTexts : [])];
  if (plaques.length > 0) {
    checked.plaque = true;
    const langsToCheck: SloganLang[] = subLang !== voiceLang ? [voiceLang, subLang] : [voiceLang];
    for (const pl of langsToCheck) {
      const badSays: string[] = [];
      for (const p of plaques) {
        const chk = checkSloganText(p, pl);
        for (const s of chk.says) if (!badSays.includes(s)) badSays.push(s);
      }
      if (badSays.length > 0) {
        issues.push({
          where: 'plaque',
          detail: `El eslogan oficial está cambiado en la placa en pantalla: dice ${badSays.map((s) => `«${s}»`).join(' y ')} y debe decir «${CHANNEL_SLOGAN[pl]}».`,
        });
      }
    }
  }

  // 3. Primary description (when exporting primary voice)
  if (!o.otherVoice && o.docDescription?.trim()) {
    checked.description = true;
    const inDesc = sloganWarning({ lang: o.docLang, description: o.docDescription, expected: false });
    if (inDesc) issues.push({ where: 'description', detail: inDesc });
  }

  const warning = issues.map((i) => i.detail).join(' ');
  return { ok: issues.length === 0, lang: subLang, warning, issues, checked };
}

export function exportSloganNote(o: Parameters<typeof verifyExportOfficialSlogan>[0]): string {
  return verifyExportOfficialSlogan(o).warning;
}
