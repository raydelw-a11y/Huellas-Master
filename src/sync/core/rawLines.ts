/**
 * rawClipsText line model (sync plan §2.8). Pure; shared by the server and the browser.
 *
 * The text is parsed into ordered entries {key, text}; joining the texts gives back the exact original bytes.
 * - '@header': everything before the first label (may be '');
 * - 'Image N' / 'Clip N': a label line, normalized to an unpadded number ('Image 07' → 'Image 7'). Padding, the
 *   '[B-Roll: …]' tag and the '(MM:SS - MM:SS)' suffix stay inside the text;
 * - 'Image 12A' / 'Image 12B' / 'VFX 12' (a portal) and 'Image 13_END' (an ending picture): the same, with their letter;
 * - '@graphics': the '=== ON-SCREEN GRAPHICS ===' block (labels are not detected inside it until its END marker);
 * - any other text belongs to the preceding entry.
 * Duplicated keys mean the doc uses whole-field mode (parse returns null).
 */
export type RawLineEntry = { key: string; text: string };

export const HEADER_KEY = '@header';
export const GRAPHICS_KEY = '@graphics';

// A label is the number, then optionally a [tag] and a (MM:SS - MM:SS) suffix, then ':' — "Image 01:",
// "Image 2 [B-Roll: STATIC_PAN_LEFT]:", "Clip 01 (00:00 - 00:08):". Prose such as "Clip 2 shows…:" is not a label.
const LABEL_RE = /^(Image|Clip)[ \t]+0*(\d+)[ \t]*(?:\[[^\]\n]*\][ \t]*)?(?:\([^)\n]*\)[ \t]*)?:/;
// CINEMA_DIRECTION_V2, any mix of tags and time. They used to be part of the entry above: replacing «Clip 11» dropped the
// portal after it, and two copies that changed one line each clashed.
const SPECIAL_LABEL_RE = /^(?:(Image)[ \t]+0*(\d+)(A|B|_END)|(VFX)[ \t]+0*(\d+))[ \t]*(?:(?:\[[^\]\n]*\]|\([^)\n]*\))[ \t]*)*:/;
const GRAPHICS_START_RE = /^\s*=== ON-SCREEN GRAPHICS ===\s*$/;
const GRAPHICS_END_RE = /^\s*=== END ON-SCREEN GRAPHICS ===\s*$/;

/** The entry key a line starts, or null when the line continues the current entry. */
export function rawLineLabelKey(line: string): string | null {
  const m = LABEL_RE.exec(line);
  if (m) return `${m[1]} ${Number(m[2])}`;
  const s = SPECIAL_LABEL_RE.exec(line);
  if (s) return s[1] ? `Image ${Number(s[2])}${s[3]}` : `VFX ${Number(s[5])}`;
  if (GRAPHICS_START_RE.test(line)) return GRAPHICS_KEY;
  return null;
}

/**
 * The label of a line as it is written, up to its ':' ("Image 129 [B-Roll: STATIC_ZOOM_OUT]:", "Image 12A [Portal: EYE]:"),
 * and the text after it. Null when the text does not start with a label this model knows.
 */
export function splitRawLineLabel(text: string): { key: string; label: string; body: string } | null {
  const m = LABEL_RE.exec(text) || SPECIAL_LABEL_RE.exec(text);
  const key = m && rawLineLabelKey(m[0]);
  return m && key ? { key, label: m[0], body: text.slice(m[0].length) } : null;
}

/** Ordered entries, or null when a key repeats (whole-field mode). Non-string input gives null. */
export function parseRawClipsText(text: unknown): RawLineEntry[] | null {
  if (typeof text !== 'string') return null;
  const entries: RawLineEntry[] = [{ key: HEADER_KEY, text: '' }];
  const seen = new Set<string>([HEADER_KEY]);
  let insideGraphics = false;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl + 1;
    const physical = text.slice(pos, end);
    const line = nl === -1 ? physical : physical.slice(0, -1);
    let key: string | null = null;
    if (insideGraphics) {
      if (GRAPHICS_END_RE.test(line)) insideGraphics = false;
    } else {
      key = rawLineLabelKey(line);
      if (key === GRAPHICS_KEY) insideGraphics = true;
    }
    if (key) {
      if (seen.has(key)) return null;
      seen.add(key);
      entries.push({ key, text: physical });
    } else {
      entries[entries.length - 1].text += physical;
    }
    pos = end;
  }
  return entries;
}

export function joinRawClipsText(entries: ReadonlyArray<RawLineEntry>): string {
  let out = '';
  for (const e of entries) out += e.text;
  return out;
}

/** Map key → text (for diffs); order is kept separately. */
export function rawEntriesMap(entries: ReadonlyArray<RawLineEntry>): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of entries) m.set(e.key, e.text);
  return m;
}
