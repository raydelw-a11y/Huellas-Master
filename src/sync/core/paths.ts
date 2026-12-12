/**
 * Paths and field families (sync plan §2.2). A path is an array of segments, never a dotted string: clipFaces keys
 * are file names that contain dots. Pure; shared by the server and the browser.
 *
 * Segments:
 * - string               an object key (the first segment is always a top-level field)
 * - {n, id?, occ?}       a clip slot: clipNumber n, its occurrence among equal numbers (array order, 0-based).
 *                        The clip `id` is an ordinary leaf (a regenerated clip is not a removal plus an insertion);
 *                        a selector may carry it for the checked path (clip-replaced), but it is not part of the key.
 * - {id}                 an element of a keyed collection (references, sunoTracks, audioTracks, docGraphics, …)
 * - {line}               a labelled entry of rawClipsText ('@header', 'Image 7', 'Clip 7', '@graphics')
 * - '@order'             the key order of a collection
 */
export type ClipSelector = { n: number; id?: string; occ?: number };
export type IdSelector = { id: string };
export type LineSelector = { line: string };
export type PathSegment = string | ClipSelector | IdSelector | LineSelector;
export type Path = PathSegment[];

export const ORDER_SEGMENT = '@order';

/** Top-level maps whose keys are leaves (each value whole). promptConfig is flat (data-shape §1.6). */
export const MAP_FIELDS: ReadonlySet<string> = new Set(['promptConfig', 'timelineSettings', 'capcutImport', 'clipFaces']);

/** Top-level arrays of objects with a unique `id`: one leaf per element field. */
export const KEYED_FIELDS: ReadonlySet<string> = new Set([
  'references',
  'sunoTracks',
  'audioTracks',
  'docGraphics',
  'thumbnailPsychTriggers',
]);

export const CLIPS_FIELD = 'clips';
export const RAW_CLIPS_FIELD = 'rawClipsText';

/**
 * Server-owned paths (§2.2): a client value is ignored on the checked path. In the legacy stale-echo filter only
 * `rev` and the REMOTE_* status/ACK keys count (id, createdAt and updatedAt pass through, §2.2).
 */
export const SERVER_OWNED_TOP: ReadonlySet<string> = new Set(['id', 'rev', 'createdAt', 'updatedAt']);
export const SERVER_OWNED_PROMPT_KEYS: ReadonlySet<string> = new Set([
  'REMOTE_GEMINI_STAGE_ACK_ID',
  'REMOTE_GEMINI_STAGE_STATUS',
  'REMOTE_GEMINI_STAGE_ERROR',
]);
export function isServerOwnedPromptKey(key: string): boolean {
  return SERVER_OWNED_PROMPT_KEYS.has(key) || key.startsWith('REMOTE_RENAME_ACK_');
}

export type FieldFamily = 'map' | 'keyed' | 'clips' | 'lines' | 'whole';

export function fieldFamily(field: string): FieldFamily {
  if (field === CLIPS_FIELD) return 'clips';
  if (field === RAW_CLIPS_FIELD) return 'lines';
  if (MAP_FIELDS.has(field)) return 'map';
  if (KEYED_FIELDS.has(field)) return 'keyed';
  return 'whole';
}

export function isClipSelector(s: PathSegment): s is ClipSelector {
  return typeof s === 'object' && s !== null && typeof (s as ClipSelector).n === 'number';
}
export function isIdSelector(s: PathSegment): s is IdSelector {
  return typeof s === 'object' && s !== null && typeof (s as IdSelector).id === 'string' && !('n' in (s as object));
}
export function isLineSelector(s: PathSegment): s is LineSelector {
  return typeof s === 'object' && s !== null && typeof (s as LineSelector).line === 'string';
}

/** Stable key of one segment (the clip id is not part of a slot's identity). */
export function segmentKey(s: PathSegment): string {
  if (typeof s === 'string') return JSON.stringify(s);
  if (isClipSelector(s)) return `#${s.n}.${s.occ ?? 0}`;
  if (isLineSelector(s)) return `L${JSON.stringify(s.line)}`;
  if (isIdSelector(s)) return `@${JSON.stringify(s.id)}`;
  return JSON.stringify(s);
}

/** Stable string key of a path, for maps and the leaf index. */
export function pathKey(path: ReadonlyArray<PathSegment>): string {
  return path.map(segmentKey).join('/');
}

/** Human-readable path for logs: clips[#12]/videoPrompt, promptConfig/TEMA_VIDEO, rawClipsText[Image 7]. */
export function pathLabel(path: ReadonlyArray<PathSegment>): string {
  return path
    .map((s) => {
      if (typeof s === 'string') return s;
      if (isClipSelector(s)) return `[#${s.n}${s.occ ? `·${s.occ}` : ''}]`;
      if (isLineSelector(s)) return `[${s.line}]`;
      if (isIdSelector(s)) return `[${s.id}]`;
      return JSON.stringify(s);
    })
    .join('/')
    .replace(/\/\[/g, '[');
}
