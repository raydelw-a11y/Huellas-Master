// The channel's official slogan in what an export carries (12/25/2026; extended 12/31/2026 with plaques, description
// and structured pre-ready verification): checks voice, plaques/cards, subtitles and description per language so no
// documentary is marked ready with a free translation («Every story leaves a mark…»).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { checkSloganText, hasSlogan, isCustomSlogan, sloganWarning, type SloganLang } from '../src/utils/officialSlogan';
import { CHANNEL_SLOGAN } from '../src/utils/docLanguage';
import { parseSrtCues } from './langVersions';
import { guessLang } from './shortReviewFields';

export function fileSha256Hex(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/** Verifies that the voice file on disk matches the requested path AND has not been replaced since the cached verification. */
export function verifySavedVoiceFileFingerprint(o: {
  savedVoicePath: string;
  expectedVoiceFilePath?: string;
  cachedSha256?: string;
  cachedAtMs?: number;
}): { ok: boolean; reason?: string } {
  if (!o.savedVoicePath || !fs.existsSync(o.savedVoicePath)) {
    return { ok: false, reason: 'No existe el archivo de voz guardado en disco.' };
  }
  if (o.expectedVoiceFilePath && path.resolve(String(o.expectedVoiceFilePath)) !== path.resolve(o.savedVoicePath)) {
    return {
      ok: false,
      reason:
        'El archivo de voz seleccionado no coincide con la pista guardada comprobada de ese idioma: no se pudo verificar que diga el eslogan oficial palabra por palabra.',
    };
  }
  try {
    const st = fs.statSync(o.savedVoicePath);
    if (!st.isFile() || st.size <= 0) return { ok: false, reason: 'El archivo de voz guardado está vacío.' };
    if (o.cachedSha256) {
      const actual = fileSha256Hex(o.savedVoicePath);
      if (actual !== o.cachedSha256) {
        return {
          ok: false,
          reason:
            'El archivo de voz en disco cambió después de su última verificación (huella distinta): vuelve a verificar o regenerar la pista antes de exportar.',
        };
      }
    } else if (Number(o.cachedAtMs || 0) > 0 && st.mtimeMs > Number(o.cachedAtMs) + 15000) {
      return {
        ok: false,
        reason:
          'El archivo de voz en disco fue modificado después de generarse en la página: vuelve a verificar o regenerar la pista antes de exportar.',
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'No se pudo leer el archivo de voz guardado para comprobar su huella.' };
  }
}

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

export interface SavedTrackSloganStatus {
  state: 'ok' | 'warning' | 'missing';
  warning: string;
  checked: { voice: boolean; subtitles: boolean; description: boolean };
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
  /** structured status of the saved track of a language (langVersions.ts, savedTrackSloganStatus) */
  savedTrackStatus?: (lang: SloganLang) => SavedTrackSloganStatus;
  /** legacy string warning fallback (langVersions.ts, savedTrackSloganWarning) */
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
  // Skeptic R2 #2 & R3 #3: determine voice language independently from subtitle language, and ONLY check the voice
  // actually carried by this export (never an unused saved track!).
  const voiceLang: SloganLang = o.otherVoice ? (o.docLang === 'en' ? 'es' : 'en') : o.docLang;
  const detectSloganLang = (s: string): SloganLang | null => {
    const enChk = checkSloganText(s, 'en');
    const esChk = checkSloganText(s, 'es');
    const hasEn = !enChk.missing || enChk.says.length > 0;
    const hasEs = !esChk.missing || esChk.says.length > 0;
    if (hasEn && !hasEs) return 'en';
    if (hasEs && !hasEn) return 'es';
    return null;
  };
  const subLang: SloganLang = text.trim()
    ? (guessLang(text.split(/\s+/)) || detectSloganLang(text) || voiceLang)
    : voiceLang;
  const checked = { voice: false, plaque: false, subtitles: false, description: false };

  // 1a. Subtitles (when present)
  if (text.trim()) {
    checked.subtitles = true;
    const inSubtitles = sloganWarning({ lang: subLang, subtitles: text, expected: hasSlogan(String(o.docScript || '')) });
    if (inSubtitles) issues.push({ where: 'subtitles', detail: inSubtitles });
  }

  // 1b. Voice — ALWAYS checked ONLY for the voice actually used (`voiceLang`).
  // Skeptic R4 #1: if `otherVoice` is used and the voice track cannot be verified (`!st.checked?.voice`),
  // ALWAYS fail closed (`ok: false`), even when subtitles are present!
  if (o.otherVoice) {
    if (o.savedTrackStatus) {
      const st = o.savedTrackStatus(voiceLang);
      checked.voice = Boolean(st.checked?.voice);
      if (st.warning) {
        issues.push({ where: 'voice', detail: st.warning });
      } else if (!st.checked?.voice) {
        issues.push({
          where: 'voice',
          detail: 'Esta exportación lleva otra pista de voz que no tiene verificación guardada: no se pudo comprobar que diga el eslogan oficial palabra por palabra.',
        });
      }
    } else {
      const track = o.savedTrack?.(voiceLang) || '';
      if (track) {
        checked.voice = true;
        issues.push({ where: 'voice', detail: track });
      } else {
        issues.push({
          where: 'voice',
          detail: 'Esta exportación lleva otra pista de voz sin estado de pista verificada: no se pudo comprobar que diga el eslogan oficial palabra por palabra.',
        });
      }
    }
  } else if (o.docScript?.trim()) {
    checked.voice = true;
    const inScript = sloganWarning({ lang: o.docLang, voice: o.docScript, expected: false });
    if (inScript) issues.push({ where: 'voice', detail: inScript });
  } else {
    issues.push({
      where: 'voice',
      detail: 'No hay guion de narración guardado para comprobar que la voz principal diga el eslogan oficial palabra por palabra.',
    });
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
