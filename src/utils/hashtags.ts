// Hashtags of the channel's publication texts (user decision 12/18/2026: 3 everywhere, it was 5).
// YouTube and Facebook descriptions start with the channel hashtag (#DocumentalEnEspañol, or #HistoryDocumentary for
// English documentaries); Viral Clips and trailers carry 3 of their own. Only new texts are trimmed: what is already
// saved or published keeps the hashtags it had.

/** Hashtags in a new YouTube/Facebook description, a new viral clip or a new trailer */
export const HASHTAG_COUNT = 3;
/** Clips saved before 12/18/2026 carry up to 5: they are shown and copied as they are */
export const SAVED_HASHTAG_MAX = 5;

const TAG_RE = /#[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+/g;

/** At most `max` hashtags, in order, repeats dropped, each starting with #. */
export function limitHashtags(raw: string, max: number = HASHTAG_COUNT): string {
  const tags = String(raw || '')
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (t.startsWith('#') ? t : `#${t}`));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= max) break;
  }
  return out.join(' ');
}

/**
 * The hashtag line of a description Gemini has just written: the channel hashtag first, then the documentary's own
 * ones, HASHTAG_COUNT in all (repeats and other generic "documentary" hashtags dropped). Text without a hashtag
 * line comes back unchanged.
 */
export function channelHashtagFirst(text: string, english = false): string {
  const raw = String(text || '');
  if (!raw.trim()) return raw;
  const required = english ? '#HistoryDocumentary' : '#DocumentalEnEspañol';
  const isChannelTag = (t: string) => (english ? /^#HistoryDocumentary$/i : /^#DocumentalEnEspa(?:ñ|n)ol$/i).test(t);
  const isGenericTag = (t: string) => (english ? /^#(?:History)?Documentar/i : /^#Documental/i).test(t);
  const lines = raw.split(/\r?\n/);
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if ((lines[i].match(TAG_RE) || []).length >= 2) {
      idx = i;
      break;
    }
  }
  if (idx === -1) return raw;
  const seen = new Set<string>();
  const own: string[] = [];
  for (const t of lines[idx].match(TAG_RE) || []) {
    if (isChannelTag(t) || isGenericTag(t)) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    own.push(t);
  }
  lines[idx] = [required, ...own].slice(0, HASHTAG_COUNT).join(' ');
  return lines.join('\n');
}
