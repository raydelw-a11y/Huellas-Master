/**
 * FOREIGN CLIPS GUARD (every list write: PUT, bulk save, GitHub merge, the clips pipeline). A documentary must never
 * store clips that belong to another documentary: a clip whose id or saved video file is owned by a different
 * documentary on disk (and not by this one) is foreign. A few foreign clips are swapped back for the clips on disk; a
 * mostly-foreign list is rejected whole, together with its rawClipsText.
 *
 * Positional names (12/22/2026). The file of a static B-Roll is named after its clip number and the first words of its
 * image prompt, which are the same formula in every documentary: `46_Create_an_image_in_16_Broll_4K.mp4` is clip 46's
 * B-Roll in nine documentaries, and the still the production job saves first is
 * `46_Broll_Flow_structured_as_completely_still.jpg` everywhere. Such a name says which clip number it is, not which
 * documentary: when only one other documentary happened to have a B-Roll at that number, this guard took Video 36's own
 * clip 46 for a clip of Video 31 and put the old link back on every save, about 1 000 revisions an hour. So a positional
 * name is no evidence by itself: it counts only together with real evidence in the same write (a foreign clip id, or a
 * foreign file with a name of its own). With that evidence present, everything is counted exactly as before.
 *
 * What this leaves open: a write whose only foreign names are positional (a wrong folder that holds nothing but
 * B-Rolls) is stored. The names are only names; the files are looked up in the documentary's own folder.
 *
 * Pure: the caller passes the docs on disk.
 */

/** A static B-Roll's file name: its clip number plus the opening formula of its prompt (see above). */
export function isPositionalBrollFileName(name: unknown): boolean {
  const n = String(name || '').trim();
  return /^\d+_(?:.*_)?Broll_4K\.(?:mp4|mov|webm)$/i.test(n) || /^\d+_Broll_Flow_.*\.(?:jpe?g|png|webp)$/i.test(n);
}

export function guardForeignClips(
  list: any[],
  disk: any[],
  warn: (message: string) => void = (m) => console.warn(m)
): any[] {
  if (!Array.isArray(disk) || disk.length < 2) return list;
  const AMBIGUOUS = '*';
  const idOwner = new Map<string, string>();
  const fileOwner = new Map<string, string>();
  const claim = (m: Map<string, string>, key: string, docId: string) => {
    if (!key) return;
    const prev = m.get(key);
    m.set(key, prev && prev !== docId ? AMBIGUOUS : docId);
  };
  const idOf = (c: any) => String(c?.id || '').trim();
  const fileOf = (c: any) => String(c?.videoSavedFileName || '').trim();
  const diskById = new Map<string, any>();
  for (const d of disk) {
    if (!d?.id) continue;
    diskById.set(d.id, d);
    for (const c of Array.isArray(d.clips) ? d.clips : []) {
      claim(idOwner, idOf(c), d.id);
      claim(fileOwner, fileOf(c), d.id);
    }
  }
  const ownedByOther = (m: Map<string, string>, key: string, docId: string) => {
    const owner = key ? m.get(key) : undefined;
    return Boolean(owner && owner !== AMBIGUOUS && owner !== docId);
  };
  return list.map((doc: any) => {
    const diskDoc = doc?.id ? diskById.get(doc.id) : null;
    if (!diskDoc || !Array.isArray(doc.clips) || doc.clips.length === 0) return doc;
    const diskClips: any[] = Array.isArray(diskDoc.clips) ? diskDoc.clips : [];
    const fileIsForeign = (c: any) => ownedByOther(fileOwner, fileOf(c), doc.id);
    // Real evidence: a foreign id, or a foreign file whose name is its own (not a positional B-Roll name)
    const hardForeign = (c: any) =>
      ownedByOther(idOwner, idOf(c), doc.id) || (fileIsForeign(c) && !isPositionalBrollFileName(fileOf(c)));
    // Without real evidence in this write, positional names are not counted
    const corroborated = doc.clips.some(hardForeign);
    if (diskClips.length === 0) {
      // First clips of a documentary: they may be brand new, but they can never arrive already tied to
      // video files that belong to another documentary (a wrong folder was scanned for it).
      const foreignFiles = corroborated ? doc.clips.filter(fileIsForeign).length : 0;
      if (foreignFiles >= 3 || (foreignFiles > 0 && foreignFiles / doc.clips.length >= 0.25)) {
        warn(
          `[ForeignClipsGuard] Rejected the first clips of ${doc.id}: ${foreignFiles}/${doc.clips.length} point to video files of another documentary`
        );
        return { ...doc, clips: diskClips, rawClipsText: diskDoc.rawClipsText };
      }
      return doc;
    }
    if (!corroborated) return doc;
    const isForeign = (c: any) => hardForeign(c) || fileIsForeign(c);
    const foreign = doc.clips.filter(isForeign);
    const foreignCount = foreign.length;
    if (foreignCount >= 5 || foreignCount / doc.clips.length >= 0.25) {
      warn(`[ForeignClipsGuard] Rejected clips of ${doc.id}: ${foreignCount}/${doc.clips.length} belong to another documentary`);
      return {
        ...doc,
        clips: diskClips,
        ...(typeof diskDoc.rawClipsText === 'string' ? { rawClipsText: diskDoc.rawClipsText } : {}),
      };
    }
    const which = foreign
      .slice(0, 5)
      .map((c: any) => `#${c?.clipNumber} ${fileOf(c) || idOf(c)}`)
      .join(', ');
    warn(`[ForeignClipsGuard] Swapped ${foreignCount} foreign clip(s) of ${doc.id} for the clips on disk (${which})`);
    const diskByNum = new Map<number, any>(diskClips.map((c: any) => [Number(c?.clipNumber), c]));
    return {
      ...doc,
      clips: doc.clips.map((c: any) => (isForeign(c) ? diskByNum.get(Number(c?.clipNumber)) || null : c)).filter(Boolean),
    };
  });
}
