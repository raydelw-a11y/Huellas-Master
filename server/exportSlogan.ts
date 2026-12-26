// The channel's official slogan in what an export carries (12/25/2026): said to whoever asked for the export, in its
// state and in its answer. Never a block, and nothing is changed: the Titanic in English was exported from outside the
// editor with a voice and subtitles that said «leaves a mark», and nobody was told.
import { hasSlogan, isCustomSlogan, sloganWarning, type SloganLang } from '../src/utils/officialSlogan';
import { parseSrtCues } from './langVersions';
import { guessLang } from './shortReviewFields';

export function exportSloganNote(o: {
  /** the subtitles the export received ('' = none) */
  srt: string;
  /** the documentary's own language, slogan and script */
  docLang: SloganLang;
  docSlogan?: string;
  docScript?: string;
  /** the voice is a file named in the request, not the documentary's own */
  otherVoice?: boolean;
  /** what the saved track of a language says of itself (langVersions.ts, savedTrackSloganWarning) */
  savedTrack?: (lang: SloganLang) => string;
}): string {
  if (isCustomSlogan(o.docSlogan)) return '';
  const text = parseSrtCues(String(o.srt || '')).map((c) => c.text).join(' ');
  if (!text.trim()) {
    if (!o.otherVoice) return '';
    const track = o.savedTrack?.(o.docLang === 'en' ? 'es' : 'en') || '';
    return track
      ? `Esta exportación lleva otra pista de voz y llegó sin subtítulos. En la pista guardada del documental: ${track}`
      : 'Esta exportación lleva otra pista de voz y llegó sin sus subtítulos: no se pudo comprobar que diga el eslogan oficial palabra por palabra.';
  }
  // (a Spanish documentary can be exported with its English track: the subtitles tell which one it is)
  const lang = guessLang(text.split(/\s+/)) || o.docLang;
  const inSubtitles = sloganWarning({ lang, subtitles: text, expected: hasSlogan(String(o.docScript || '')) });
  return inSubtitles || (lang !== o.docLang ? o.savedTrack?.(lang) || '' : '');
}
