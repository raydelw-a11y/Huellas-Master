/**
 * Scene headers of a documentary's prompt text (rawClipsText): «Image N: …», «Imagen N: …», «Clip N: …».
 *
 * 12/17/2026 (Video 35): /api/archive-images/use writes «Image N [B-Roll: STATIC_ZOOM_IN]: …». The server's scene
 * counter did not accept a bracket tag between the number and the colon, counted one scene less than the clips, and
 * the push-merge rebuilt the whole text from the clips; the Pages tab put its own format back: a format seesaw on every
 * use. A header may now carry any number of bracket tags after the number (and after an optional «(…)»).
 */

/** Optional «(…)» note, then any number of «[…]» tags (one line each), between the scene number and the colon. */
const AFTER_NUMBER = String.raw`(?:\s*\([^)]*\))?(?:\s*\[[^\]\n]*\])*`;

/** A scene header anywhere in a text (global; the scene number is group 1). Used to count the authored scenes. */
export function sceneHeaderRe(): RegExp {
  return new RegExp(String.raw`(?:^|\n)\s*(?:[#*\-\d.)\s]*)(?:Clip|Image|Imagen)\s*\[?0*(\d+)\]?` + AFTER_NUMBER + String.raw`\s*[:\-–]`, 'gi');
}

/** One trimmed line «Image N…: text» / «Imagen N…: text»: the scene number, else 0. */
export function imageLineSceneNumber(line: string): number {
  const m = line.match(new RegExp(String.raw`^(?:Image|Imagen)\s+\[?0*(\d+)\]?` + AFTER_NUMBER + String.raw`\s*:\s*(.+)$`, 'i'));
  return m ? parseInt(m[1], 10) || 0 : 0;
}

/** One trimmed line «Clip N…: text»: the scene number, else 0. */
export function clipLineSceneNumber(line: string): number {
  const m = line.match(new RegExp(String.raw`^Clip\s+\[?0*(\d+)\]?` + AFTER_NUMBER + String.raw`\s*:\s*(.+)$`, 'i'));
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
