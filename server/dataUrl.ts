/**
 * Parses a `data:<mime>;base64,<payload>` string WITHOUT running a regex over the base64 body.
 * Using a bounded header scan (`indexOf(';base64,')`) + `.slice()` avoids V8 regex engine overhead
 * and guarantees O(1) stack depth regardless of payload size (including >20 MB MP4/WAV files).
 */
export interface ParsedBase64DataUrl {
  /** Raw header between `data:` and `;base64,` (may include extra parameters such as `;charset=utf-8`). */
  header: string;
  /** Primary MIME type (before any `;`, trimmed and lowercased, e.g. `video/mp4`, or `''` if omitted). */
  mime: string;
  /** Raw base64 payload after `;base64,`. */
  base64: string;
}

const MAX_DATA_URL_HEADER_CHARS = 256;
const BASE64_MARKER = ';base64,';

export function parseBase64DataUrl(dataUrl: unknown): ParsedBase64DataUrl | null {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const headWindow = dataUrl.slice(0, MAX_DATA_URL_HEADER_CHARS);
  const idx = headWindow.indexOf(BASE64_MARKER, 5);
  if (idx < 0) return null;
  // A valid data URL header cannot contain a comma before `;base64,`.
  const commaBefore = headWindow.indexOf(',', 5);
  if (commaBefore >= 0 && commaBefore < idx) return null;
  const base64 = dataUrl.slice(idx + BASE64_MARKER.length);
  if (!base64.length) return null;
  const header = headWindow.slice(5, idx);
  const mime = header.split(';')[0].trim().toLowerCase();
  return { header, mime, base64 };
}
