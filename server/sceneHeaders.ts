/**
 * Scene headers of a documentary's prompt text (rawClipsText): «Image N: …», «Imagen N: …», «Clip N: …».
 *
 * 12/17/2026 (Video 35): /api/archive-images/use writes «Image N [B-Roll: STATIC_ZOOM_IN]: …». The server's scene
 * counter did not accept a bracket tag between the number and the colon, counted one scene less than the clips, and
 * the push-merge rebuilt the whole text from the clips; the Pages tab put its own format back: a format seesaw on every
 * use. A header may now carry any number of bracket tags after the number (and after an optional «(…)»).
 *
 * 12/24/2026 (CINEMA_DIRECTION_V2): a portal has no «Image 12» nor «Clip 12»: it has two plates and a move, «Image 12A»,
 * «Image 12B» and «VFX 12». A scene with an ending picture adds «Image 13_END». None was known here: a portal counted as
 * a missing scene, and the text rebuilt because of it came out without the second picture of both.
 *
 * A text kept as it was pasted may write them in other ways («- Image 13-END [Frames: START_END] (01:36 - 01:44): …»):
 * the ones the page reads (src/utils/smartParsers.ts parseClipsFromRawText) are read here too.
 */
import { isPortalClip, portalTypeOf } from './portalClip';

/**
 * Any «(…)» notes and «[…]» tags (one line each; a tag may have another one inside, also with its last bracket missing) between
 * the scene number and the colon. Twelve at most (a portal plate has seven): the two ways of reading a tag with another
 * inside may fit the same text, and with no limit a header with twenty odd tags and no colon took the server seconds.
 */
const AFTER_NUMBER = String.raw`(?:\s*(?:\([^)]*\)|\[[^\[\]\n]*\[[^\]\n]*\]|\[(?:[^\[\]\n]|\[[^\]\n]*\])*\])){0,12}`;

/** A scene header anywhere in a text (global; the scene number is group 1). Used to count the authored scenes. */
export function sceneHeaderRe(): RegExp {
  return new RegExp(String.raw`(?:^|\n)\s*(?:[#*•\-\d.)\s]*)(?:Clip|Image|Imagen|VFX)\s*\[?0*(\d+)\]?(?:[AB]|[-–—_ \t\\]+END)?\]?\**` + AFTER_NUMBER + String.raw`\**\s*[:\-–]`, 'gi');
}

/**
 * A line of the text as the page reads it: without its bullet, its bold marks nor anything else before «Image 13», and with
 * one name for the ending picture («Image 13-END», «Image 13 END», «Image [13]_END», «Final 13») and for the plates of a
 * portal («Image 12-A [Engine: …»): read as «Image 12», the second one would take the place of the first.
 */
export function sceneLine(raw: string): string {
  const line = raw.replace(/\*\*/g, '').replace(/^[#*•\-\d.)\s]*(?=(?:Image|Imagen|Clip|VFX|Final)\s*\[?\d)/i, '').trim();
  // («Final 13» may be any other note: only when it is said to be a picture)
  const isPicture = /\[Frames\s*:\s*START_END\s*\]|:\s*Create\s+an\s+image\b|\bfix\s+the\s+name\s+to\s+Final_\d/i.test(line);
  const end =
    line.match(/^(?:Image|Imagen)\s*\[?(\d+)\]?[-–—_\s\\]+END\b\]?(?:(?=\s*[:[(])|\s*[-–—](?=\s*Create\s+an\s+image\b))/i) ||
    (isPicture && line.match(/^Final\s*\[?(\d+)\]?(?=\s*[:[(])/i));
  if (end) return `Image ${end[1]}_END${/[-–—]$/.test(end[0]) ? ':' : ''}${line.slice(end[0].length)}`;
  const plate = line.match(/^(?:Image|Imagen)\s*\[?(\d+)\]?[-–—_\s\\]*([AB])\]?(?=\s*(?:\([^)]*\)\s*)?\[(?:Engine|Portal)\s*:)/i);
  return plate ? `Image ${plate[1]}${plate[2].toUpperCase()}${line.slice(plate[0].length)}` : line;
}

/** One line (sceneLine) «Image N…: text» / «Imagen N…: text»: the scene number, else 0. */
export function imageLineSceneNumber(line: string): number {
  const m = line.match(new RegExp(String.raw`^(?:Image|Imagen)\s*\[?0*(\d+)\]?` + AFTER_NUMBER + String.raw`\s*[:\-–]\s*(.+)$`, 'i'));
  return m ? parseInt(m[1], 10) || 0 : 0;
}

/** One line (sceneLine) «Clip N…: text»: the scene number, else 0. */
export function clipLineSceneNumber(line: string): number {
  const m = line.match(new RegExp(String.raw`^Clip\s*\[?0*(\d+)\]?` + AFTER_NUMBER + String.raw`\s*[:\-–]\s*(.+)$`, 'i'));
  return m ? parseInt(m[1], 10) || 0 : 0;
}

/** The distinct scene numbers whose header appears in the text. */
export function authoredSceneNumbers(body: string): Set<number> {
  const out = new Set<number>();
  const re = sceneHeaderRe();
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const n = parseInt(m[1], 10);
    if (n > 0) out.add(n);
  }
  return out;
}

const SPECIAL_LINE_RE = new RegExp(String.raw`^(?:(?:Image|Imagen)\s*\[?0*(\d+)([AB]|_END)\]?|VFX\s*\[?0*(\d+)\]?)` + AFTER_NUMBER + String.raw`\s*:\s*(.+)$`, 'i');

/** One line (sceneLine) of a portal or of an ending picture: its scene and what it says of the clip, as the page reads it (parseClipsFromRawText). Null for any other line. */
export function specialSceneLine(line: string): { num: number; fields: Record<string, any> } | null {
  const m = line.match(SPECIAL_LINE_RE);
  const num = m ? parseInt(m[1] || m[3], 10) || 0 : 0;
  if (!m || !num) return null;
  if (m[2]?.toUpperCase() === '_END') return { num, fields: { endImagePrompt: line } };
  const portalType = portalTypeOf({ portalType: line.match(/\[Portal\s*:\s*([A-Z_]+)\s*\]/i)?.[1] });
  const portal = { vfxEngine: 'LAB2_BLENDER', motionEnergy: 'portal', ...(portalType ? { portalType } : {}) };
  if (m[3]) return { num, fields: { ...portal, vfxNote: m[4].trim() } };
  return { num, fields: { ...portal, [m[2].toUpperCase() === 'A' ? 'imagePrompt' : 'endImagePrompt']: line } };
}

/** The lines a clip has in the text: its picture, the second one if it has it, and its video or the move of its portal. */
export function clipSceneLines(clip: any): string[] {
  const text = (v: unknown) => String(v || '').trim();
  const image = text(clip?.imagePrompt);
  const video = clip?.isStaticBroll ? '' : text(clip?.videoPrompt);
  if (!image && !video) return [];
  if (clip.isStaticBroll) return [image];
  if (!isPortalClip(clip)) return [image, text(clip.endImagePrompt), video].filter(Boolean);
  const range = text(clip.timeRange);
  const type = portalTypeOf(clip);
  const note = text(clip.vfxNote);
  const move = note && `VFX ${String(clip.clipNumber).padStart(2, '0')}${range ? ` (${range})` : ''} [Engine: LAB2_VFX]${type ? ` [Portal: ${type}]` : ''}: ${note}`;
  return [image, text(clip.endImagePrompt), move].filter(Boolean);
}

/** What makes a scene special, and the notes of its characters' sheets. `''` says it no longer has it, on purpose (src/utils/smartParsers.ts specialSceneFields). */
const SPECIAL_CLIP_FIELDS = ['vfxEngine', 'portalType', 'motionEnergy', 'endImagePrompt', 'vfxNote', 'imageSheets', 'endImageSheets'] as const;

/** Those fields for two copies of a clip, as the page's merge joins them: the ones of the copy whose prompts win and, where it says nothing, the other's. */
export function mergeSpecialSceneFields(winner: any, other: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of SPECIAL_CLIP_FIELDS) {
    const v = winner?.[k] ?? other?.[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
