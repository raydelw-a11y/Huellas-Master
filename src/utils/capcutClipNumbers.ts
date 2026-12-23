/**
 * Clip numbers for a documentary imported from CapCut (scripts/import-capcut-doc.ts).
 *
 * The importer takes a clip's number from the start of its file name ("01_…", "78._…", "Clip_01_…"). A folder whose
 * files are named after what they show ("Banda_Aceh_under_mud_2026….mp4"), or whose numbers start again in every
 * chapter (four "01_…"), has no such number (12/23/2026, Ep. 07 Tsunami 2004: 84 of its 106 files without one and
 * the numbers of the other 22 repeated). With --auto-number the importer numbers the clips itself:
 *  - while it compares pictures, by name: a number that only has to be the same on every run (`workingClipNumbers`);
 *  - in the documentary, by the order in which each clip first appears in the video, like the clips of a
 *    documentary made in the app; the files the video never uses come after them (`finalClipNumbers`). A
 *    documentary imported before keeps the numbers it has: its montage and clip-sound edits point to them.
 * Which file a scene uses is decided by the picture alone. The number is a label.
 */

export interface ClipAlias {
  text: string;
  num: number;
}

/** The same name whatever form the disk gives it in (iCloud hands some accented names decomposed). */
const sameForm = (file: string) => String(file || '').normalize('NFC');

/**
 * The clip number a file name starts with: "01_…", "78._…", "Clip_01_…". A file whose name has an alias's text
 * takes that alias's number. NaN when the name has none.
 */
export function clipNumberFromName(file: string, aliases: ClipAlias[] = []): number {
  const alias = aliases.find((a) => a.text && file.includes(a.text));
  if (alias) return alias.num;
  const m = file.match(/^(?:clip[_\-\s]*)?(\d+)/i);
  return m ? Number(m[1]) : NaN;
}

/** What the names of a folder say: who has a number of its own, who has none, and which numbers are shared. */
export function readNamedClipNumbers(
  files: string[],
  aliases: ClipAlias[] = []
): { numbered: number; unnumbered: string[]; repeated: Array<{ num: number; files: string[] }> } {
  const byNumber = new Map<number, string[]>();
  const unnumbered: string[] = [];
  for (const f of sortClipFilesByName(files)) {
    const n = clipNumberFromName(f, aliases);
    if (!Number.isFinite(n)) unnumbered.push(f);
    else byNumber.set(n, [...(byNumber.get(n) || []), f]);
  }
  const repeated = [...byNumber]
    .filter(([, group]) => group.length > 1)
    .sort((a, b) => a[0] - b[0])
    .map(([num, group]) => ({ num, files: group }));
  return { numbered: files.length - unnumbered.length, unnumbered, repeated };
}

/** By name, the same on every run and on every Mac: no locale, no reading order of the disk. */
export function sortClipFilesByName(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const x = sameForm(a);
    const y = sameForm(b);
    return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
}

/** Working numbers 1…N by name: what the comparison (and its saved results) call each file. */
export function workingClipNumbers(files: string[]): Map<string, number> {
  const out = new Map<string, number>();
  sortClipFilesByName([...new Set(files)]).forEach((f, k) => out.set(f, k + 1));
  return out;
}

/**
 * The number each file gets in the documentary.
 *  - `appearance`: the file of every scene, in the video's order (a file used twice is there twice).
 *  - `known`: the numbers of a documentary imported before (file name → clip number). They are kept, and no new
 *    file ever takes a number that documentary used, even for a file that is no longer in the folder.
 *  - `reserved`: every clip number that documentary has, also the ones of clips without a file name: new numbers
 *    start after the highest of them too.
 * New files: first the ones the video uses, as they first appear; then the rest, by name.
 */
export function finalClipNumbers(opts: {
  files: string[];
  appearance: string[];
  known?: Map<string, number>;
  reserved?: Iterable<number>;
}): Map<string, number> {
  const files = sortClipFilesByName([...new Set(opts.files)]);
  const inFolder = new Map(files.map((f) => [sameForm(f), f] as const));
  const out = new Map<string, number>();
  const taken = new Set<number>();
  let highestKnown = 0;
  for (const raw of opts.reserved || []) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1) highestKnown = Math.max(highestKnown, n);
  }
  for (const [name, raw] of opts.known || []) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) continue;
    highestKnown = Math.max(highestKnown, n);
    const f = inFolder.get(sameForm(name));
    // (two files with one number in the old documentary: the first keeps it, the other is numbered as new)
    if (!f || out.has(f) || taken.has(n)) continue;
    out.set(f, n);
    taken.add(n);
  }
  let next = highestKnown + 1;
  const give = (f: string) => {
    if (out.has(f)) return;
    out.set(f, next);
    taken.add(next);
    next++;
  };
  for (const name of opts.appearance) {
    const f = inFolder.get(sameForm(name));
    if (f) give(f);
  }
  for (const f of files) give(f);
  return out;
}

/**
 * The ffmpeg filter that leaves of a clip the band a WIDER final shows of it (the whole width, from the middle),
 * ending in a comma so it goes before the next filter; '' when the final is not wider than the clips (12/23/2026:
 * Ep. 07's final is 2.35:1 over 16:9 clips; compared whole against that band stretched, a slow zoom matched late).
 *  - 3 % of margin: 1920x1080 against 1920x1088, or 16:9 measured as 1.78, is the same picture;
 *  - the band's height is even and never more than the clip's own (a clip wider than the final is left whole).
 */
export function wideFinalBandFilter(finalAspect: number, clipAspect = 16 / 9): string {
  if (!Number.isFinite(finalAspect) || !(finalAspect > 0) || finalAspect <= clipAspect * 1.03) return '';
  return `crop=iw:min(ih\\,trunc(iw/${finalAspect.toFixed(4)}/2)*2),`;
}

/**
 * The second from which a final shows its end card, as asked with `--outro-from` (0: not asked). It must be a
 * moment of the video, after its first ten seconds: anything else stops the import instead of being guessed
 * («8:35», a negative number, a second past the end).
 */
export function outroFromSecond(asked: string | undefined, lastFrameAt: number): number {
  const text = String(asked ?? '').trim();
  if (!text) return 0;
  const sec = /^\d+(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(sec) || sec < 10 || !(sec < lastFrameAt)) {
    throw new Error(`--outro-from "${text}": escribe el segundo del video donde empieza el cierre (por ejemplo 835.4); el video llega a ${lastFrameAt.toFixed(1)} s.`);
  }
  return sec;
}
