import path from 'path';

/**
 * Deterministic filename builder for exported Viral Clips (12/26/2026).
 *
 * Every Viral Clip export — Video_##, Reel_##, Ep_##, or unnumbered fallback — ALWAYS includes
 * `Viral_Clip_0N_<shortTitle>.mp4` and NEVER a timestamp suffix (`_${stamp}`), so re-rendering
 * the same clip cleanly overwrites both `data/viral-clips/exports/` and `07_Viral_Clips/`.
 */
const DOC_PREFIX_RE =
  /\b(video|reel|episodio|episode|ep)(?:\s*\.)?(?:[_\-\s.#]+|(?=\d))0*(\d+)(?!\d|[xX]\d)/i;

function normalizeDocKind(rawKind: string): 'Video' | 'Reel' | 'Ep' {
  const k = rawKind.toLowerCase();
  if (k === 'video') return 'Video';
  if (k === 'reel') return 'Reel';
  return 'Ep';
}

export function extractViralDocPrefix(candidates: Array<string | null | undefined>): string {
  for (const raw of candidates) {
    const text = String(raw || '').trim();
    if (!text) continue;
    const match = text.match(DOC_PREFIX_RE);
    if (!match) continue;
    const num = parseInt(match[2], 10);
    if (!Number.isFinite(num) || num <= 0) continue;
    return `${normalizeDocKind(match[1])}_${String(num).padStart(2, '0')}`;
  }
  return '';
}

export function buildViralClipShortTitle(hookBannerText?: string, clipTitle?: string): string {
  const safeTitle =
    String(String(hookBannerText || '').trim() || clipTitle || 'Viral_Clip')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'Viral_Clip';
  if (safeTitle.length <= 90) return safeTitle;
  const cut = safeTitle.slice(0, 90);
  const lastSep = cut.lastIndexOf('_');
  return lastSep > 40 ? cut.slice(0, lastSep) : cut;
}

export function buildViralClipExportFileName(input: {
  hookBannerText?: string;
  clipTitle?: string;
  docTitle?: string;
  downloadFolderName?: string;
  docRootFolder?: string;
  clipNumber?: number;
}): string {
  const shortTitle = buildViralClipShortTitle(input.hookBannerText, input.clipTitle);
  const rootFolder = String(input.docRootFolder || '').trim();
  const rootLeaf = rootFolder ? path.basename(rootFolder) : '';
  const docPrefix = extractViralDocPrefix([
    input.docTitle,
    input.downloadFolderName,
    rootLeaf,
    rootFolder,
  ]);
  const clipNum = Math.max(1, Math.round(Number(input.clipNumber) || 0));
  const vcTag = `Viral_Clip_${String(clipNum).padStart(2, '0')}`;
  return docPrefix ? `${docPrefix}_${vcTag}_${shortTitle}.mp4` : `${vcTag}_${shortTitle}.mp4`;
}
