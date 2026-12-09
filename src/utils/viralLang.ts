/**
 * Viral Clips and trailers in Spanish or English (12/09/2026, the user's rule): every documentary can make each of
 * its clips and trailers in either language. The documentary's own language uses its original voice; the other
 * one uses the track Etapa 11 makes (08_Idiomas/<Idioma> (<code>)), whose sentences start where the original's do
 * (or a little later) and can run longer. Shared by the page and the Mac.
 */

export type ViralLang = 'es' | 'en';

export const VIRAL_LANGS: ViralLang[] = ['es', 'en'];

export const VIRAL_LANG_LABEL: Record<ViralLang, string> = { es: 'Español', en: 'Inglés' };
export const VIRAL_LANG_FLAG: Record<ViralLang, string> = { es: '🇪🇸', en: '🇺🇸' };

/** A clip or trailer without a language is in Spanish (every one made before 12/09/2026). */
export function viralLangOf(raw: unknown): ViralLang {
  return String(raw || '').trim().toLowerCase() === 'en' ? 'en' : 'es';
}

/** "VIDEO COMPLETO EN YOUTUBE" in each language ("|" splits the white part from the gold one). */
export const VIRAL_NOTICE_LINES: Record<ViralLang, string[]> = {
  es: ['VIDEO COMPLETO|EN YOUTUBE'],
  en: ['FULL VIDEO|ON YOUTUBE'],
};

/** The trailer's end card notice when its script does not bring one. */
export const VIRAL_TRAILER_NOTICE: Record<ViralLang, string> = {
  es: 'DOCUMENTAL COMPLETO|EN YOUTUBE',
  en: 'FULL DOCUMENTARY|ON YOUTUBE',
};

/** The texts of a clip that change with its language. */
export interface ViralClipLangTexts {
  title?: string;
  hookBannerText?: string;
  socialCaption?: string;
  hashtags?: string;
  pinnedComment?: string;
}

export const VIRAL_CLIP_LANG_TEXT_KEYS: Array<keyof ViralClipLangTexts> = [
  'title',
  'hookBannerText',
  'socialCaption',
  'hashtags',
  'pinnedComment',
];

/** The texts of one language as Gemini (or a saved clip) brings them; null when there are none. */
export function cleanViralClipLangTexts(raw: any): ViralClipLangTexts | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: ViralClipLangTexts = {};
  for (const k of VIRAL_CLIP_LANG_TEXT_KEYS) {
    const v = raw[k];
    const text = Array.isArray(v) ? v.join(' ') : String(v ?? '').trim();
    if (text) out[k] = text;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Closing paragraph of every description, by where the link is (TikTok/Instagram: bio; Facebook: comments). */
export const VIRAL_DESCRIPTION_CTA_BY_LANG: Record<ViralLang, { bio: string; comments: string }> = {
  es: {
    bio: '¡Para ver el documental completo, visita nuestro canal de YouTube, el enlace está en la biografía!',
    comments: '¡Para ver el documental completo, visita nuestro canal de YouTube, el enlace está en los comentarios!',
  },
  en: {
    bio: 'Watch the full documentary on our YouTube channel. The link is in our bio!',
    comments: 'Watch the full documentary on our YouTube channel. The link is in the comments!',
  },
};

export const VIRAL_FACEBOOK_COMMENT_CLOSING_BY_LANG: Record<ViralLang, string> = {
  es: '¡Para ver el documental completo, visita nuestro canal de YouTube!',
  en: 'Watch the full documentary on our YouTube channel!',
};

export const VIRAL_WEBSITE_COMMENT_BY_LANG: Record<ViralLang, string> = {
  es: 'Explora nuestro archivo independiente, participa en el muro de la comunidad y vota por el tema del próximo documental en nuestro sitio web oficial 👇\nhttps://huellasdelahumanidad.com',
  en: 'Explore our independent archive, join the community wall and vote for the topic of our next documentary on our official website 👇\nhttps://huellasdelahumanidad.com',
};

export const VIRAL_TAP_HERE_TEXTS_EN = [
  'TAP HERE TO WATCH THE FULL DOCUMENTARY!',
  'WATCH THE FULL DOCUMENTARY HERE!',
  'THE FULL STORY IS HERE!',
  'TAP HERE AND DISCOVER THE WHOLE STORY!',
  'WANT TO KNOW HOW IT ENDS? TAP HERE!',
  'THE FULL DOCUMENTARY IS WAITING HERE!',
  'TAP HERE TO SEE EVERYTHING ELSE!',
  'THIS IS JUST ONE PART: WATCH IT ALL HERE!',
  'FOLLOW THE FULL STORY HERE!',
  'TAP HERE AND WATCH IT FROM START TO FINISH!',
  'TAP HERE: FULL DOCUMENTARY!',
  'WATCH THE FULL DOCUMENTARY!',
  'THE FULL STORY, RIGHT HERE!',
  'TAP AND WATCH THE DOCUMENTARY!',
  'FULL DOCUMENTARY HERE!',
  'TAP HERE!',
  'FULL VIDEO HERE!',
  'WATCH THE DOCUMENTARY!',
  'FULL STORY HERE!',
  'SEE THE FULL DOCUMENTARY!',
];

export interface ViralLangSentence {
  start: number;
  end: number;
}

/** One piece of a clip moved onto the sentences of the other language's track. */
function adaptRange(a: number, b: number, sentences: ViralLangSentence[]): { start: number; end: number } {
  // The sentence that matches the piece's first one starts where it does or a little later (a translated sentence
  // is never placed earlier); one that started before and runs into the piece belongs to the clip before
  const first = sentences.find((s) => s.start >= a - 0.3 && s.start < b - 0.3);
  if (!first) return { start: a, end: b };
  const start = Math.max(a, first.start - 0.08);
  // The piece ends with the last sentence that begins inside it, whole (a translation can run a few seconds longer)
  let last: ViralLangSentence | null = null;
  for (const s of sentences) {
    if (s.start >= first.start - 0.001 && s.start < b - 0.3) last = s;
  }
  const end = last ? Math.min(b + 8, Math.max(start + 1, last.end + 0.15)) : b;
  return { start: Number(start.toFixed(3)), end: Number(end.toFixed(3)) };
}

/**
 * A clip's times (chosen on the documentary's own narration) moved onto the other language's sentences: each piece
 * starts with its first sentence in that language and ends when its last one finishes. Gives the same times back
 * when they already fit (so it can be applied twice).
 */
export function adaptViralClipTimesToLang(
  clip: { startSec: number; endSec: number; segments?: unknown },
  sentences: ViralLangSentence[]
): { startSec: number; endSec: number; segments?: Array<{ startSec: number; endSec: number }> } {
  const sorted = (Array.isArray(sentences) ? sentences : [])
    .filter((s) => s && Number(s.end) > Number(s.start))
    .map((s) => ({ start: Number(s.start), end: Number(s.end) }))
    .sort((x, y) => x.start - y.start);
  const st = Number(clip.startSec) || 0;
  const en = Number(clip.endSec) || st;
  if (sorted.length === 0) return { startSec: st, endSec: en, ...(Array.isArray(clip.segments) ? { segments: clip.segments as any } : {}) };
  const raw = Array.isArray(clip.segments) ? (clip.segments as any[]) : [];
  const pieces = raw
    .map((r) => ({
      a: Number(Array.isArray(r) ? r[0] : r?.startSec ?? r?.start),
      b: Number(Array.isArray(r) ? r[1] : r?.endSec ?? r?.end),
    }))
    .filter((p) => Number.isFinite(p.a) && Number.isFinite(p.b) && p.b > p.a);
  if (pieces.length === 0) {
    const r = adaptRange(st, en, sorted);
    return { startSec: r.start, endSec: r.end };
  }
  const moved = pieces.map((p) => adaptRange(p.a, p.b, sorted)).sort((x, y) => x.start - y.start);
  // Pieces that now touch or overlap become one
  const merged: Array<{ startSec: number; endSec: number }> = [];
  for (const m of moved) {
    const last = merged[merged.length - 1];
    if (last && m.start <= last.endSec + 0.05) last.endSec = Math.max(last.endSec, m.end);
    else merged.push({ startSec: m.start, endSec: m.end });
  }
  return { startSec: merged[0].startSec, endSec: merged[merged.length - 1].endSec, segments: merged };
}
