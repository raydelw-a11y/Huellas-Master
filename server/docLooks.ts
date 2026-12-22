/**
 * Looking at the documentaries without copying them (12/22/2026).
 *
 * readDocumentaries() hands every caller its own deep copy of all the documentaries (13 MB with 25 of them). The
 * count in /api/status showed 61 such copies a minute with nobody saving anything, nearly all of them made by code
 * that only LOOKS: the list of a folder's files (asked by the page every few seconds), the 4K clips watcher (every
 * 3.5 s), and two small routes. In `on` those are now given the store's own frozen documentaries — the same ones, in
 * the same order, that readDocumentaries() would copy — and nothing is copied. Code that changes what it reads is
 * not touched.
 *
 * The net: a look that turns out to WRITE into the shared documentaries (they are frozen: the write throws) is run
 * again on private copies, counted (/api/status → docLooks) and logged once per site, so a mistake shows and stops
 * nothing. A look must therefore have no effect of its own before it can throw, or only effects that are the same
 * when repeated. Any other error of a look goes to its caller, as it did when it read copies.
 *
 * The net needs a write into a frozen object to throw: it does where the server runs (tsx, an ES module: strict mode).
 * In the bundled dist/server.cjs it would not — a write would be dropped in silence, the store untouched.
 */
import path from 'node:path';

export interface DocLookStatus {
  /** looks that had to be run again on private copies since the server started */
  total: number;
  by: Record<string, number>;
  lastSite: string;
  lastError: string;
  lastAt: number;
}

export interface DocLookerDeps {
  /** the store's own frozen documentaries (the available ones, projection order), or null when the store is not on */
  shared: () => ReadonlyArray<any> | null;
  /** readDocumentaries(): private deep copies, as before */
  copies: () => any[];
  warn?: (message: string) => void;
  now?: () => number;
}

/** What V8 says when something writes into a frozen object or array (assign, add, delete, redefine; push, sort, pop…). */
export function isFrozenWriteError(e: unknown): boolean {
  try {
    return e instanceof TypeError && /read only|read-only|not extensible|Cannot delete property|Cannot redefine property/i.test(String(e.message || ''));
  } catch {
    return false;
  }
}

export class DocLooker {
  private total = 0;
  private readonly by = new Map<string, number>();
  private lastSite = '';
  private lastError = '';
  private lastAt = 0;

  constructor(private readonly deps: DocLookerDeps) {}

  look<T>(site: string, fn: (docs: ReadonlyArray<any>) => T): T {
    let shared: ReadonlyArray<any> | null = null;
    try {
      shared = this.deps.shared();
    } catch {
      shared = null;
    }
    // the store is not on (or cannot say): private copies, exactly as before
    if (!shared) return fn(this.deps.copies());
    let first: unknown;
    try {
      return fn(shared);
    } catch (e) {
      // anything but a write into a frozen documentary would have failed on copies too: to the caller, as before
      if (!isFrozenWriteError(e)) throw e;
      first = e;
    }
    // Again on private copies, where the write is harmless (they are thrown away).
    const out = fn(this.deps.copies());
    this.note(site, first);
    return out;
  }

  private note(site: string, error: unknown): void {
    try {
      const name = String(site || 'sin nombre').slice(0, 80);
      const seen = this.by.get(name) || 0;
      const fresh = seen === 0 && this.by.size < 50;
      this.total++;
      if (seen > 0 || fresh) this.by.set(name, seen + 1);
      this.lastSite = name;
      // (the text of a frozen-write error names a property, never a file)
      this.lastError = String((error as any)?.message || error || '').slice(0, 200);
      this.lastAt = (this.deps.now || Date.now)();
      // once per site: the count says how often
      if (fresh) {
        this.deps.warn?.(
          `[DocLooks] «${name}» no pudo mirar los documentales compartidos (${this.lastError}); se repitió con copias y sigue así en cada vuelta. Hay que revisar ese sitio.`
        );
      }
    } catch {}
  }

  status(): DocLookStatus {
    return { total: this.total, by: Object.fromEntries(this.by), lastSite: this.lastSite, lastError: this.lastError, lastAt: this.lastAt };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The looks themselves: what each converted site reads, as it read it before. They take the documentaries and never
// write into them.
// ---------------------------------------------------------------------------------------------------------------------

export interface FolderHints {
  folderPath: string;
  folderName: string;
  docTitle: string;
}

/**
 * GET /api/flow/list-folder-media, when the request does not say where the documentary's folder is: the folder, its
 * name and the title, from the documentary itself (and, with no folder saved, from the path of one of its clips'
 * previews). It fills `hints` as it goes and only what is still empty (as the code it replaces did: what was found
 * before a failure stays), so it can be run again.
 */
export function fillFolderHints(
  docs: ReadonlyArray<any>,
  reqDocId: string,
  hints: FolderHints,
  deps: { icloudReady: boolean; isDirectory: (p: string) => boolean }
): void {
  const matched = Array.isArray(docs) ? docs.find((d: any) => d?.id === reqDocId) : null;
  if (matched) {
    if (!hints.folderPath && matched.downloadFolderPath) hints.folderPath = String(matched.downloadFolderPath);
    if (!hints.folderName && matched.downloadFolderName) hints.folderName = String(matched.downloadFolderName);
    if (!hints.docTitle && matched.title) hints.docTitle = String(matched.title);
    if (!hints.folderPath && Array.isArray(matched.clips)) {
      for (const mc of matched.clips) {
        const candidateUrls = [
          String(mc?.imagePreviewUrl || ''),
          ...(Array.isArray(mc?.videoFrames) ? mc.videoFrames.map((u: any) => String(u || '')) : []),
        ];
        for (const rawMediaUrl of candidateUrls) {
          const mFp = rawMediaUrl.match(/[?&]filePath=([^&]+)/i);
          if (!mFp?.[1]) continue;
          try {
            const decodedFp = decodeURIComponent(mFp[1]);
            const rootFromPreview = decodedFp.replace(
              /[\/\\](?:01_Guion|02_Imagenes|03_Miniaturas|04_Audio|05_Clips_Video|06_Exports)(?:[\/\\].*)?$/i,
              ''
            );
            if (
              rootFromPreview &&
              rootFromPreview !== decodedFp &&
              (rootFromPreview.includes('Mobile Documents') ? deps.icloudReady : deps.isDirectory(rootFromPreview))
            ) {
              hints.folderPath = rootFromPreview;
              break;
            }
          } catch {}
        }
        if (hints.folderPath) break;
      }
    }
  }
}

export interface TtsOwnership {
  /** voice files another documentary already uses */
  claimedByOthers: Set<string>;
  /** voice files this documentary already refers to */
  ownedByThis: Set<string>;
  thisDocVideoNum: string;
}

/**
 * GET /api/flow/list-folder-media: which voice files belong to this documentary and which to another. It fills `out`
 * as it goes (as the code it replaces did: what was gathered before an unreadable address stays), and adding the same
 * file twice changes nothing, so it can be run again.
 */
export function gatherTtsOwnership(
  docs: ReadonlyArray<any>,
  reqDocId: string,
  out: TtsOwnership,
  deps: { ttsBaseName: (url: any) => string; videoNumberOf: (text: string) => string }
): void {
  for (const od of docs || []) {
    if (od && od.id === reqDocId) {
      out.thisDocVideoNum = deps.videoNumberOf(`${od.title || ''} ${od.topic || ''}`);
      for (const u of [od.masterAudioUrl, ...(Array.isArray(od.audioTracks) ? od.audioTracks.flatMap((t: any) => [t?.audioUrl, t?.filename]) : [])]) {
        const own = deps.ttsBaseName(u) || (/\.(mp3|wav)$/i.test(String(u || '')) ? String(u).toLowerCase() : '');
        if (own) out.ownedByThis.add(own);
      }
    }
    if (!od || od.id === reqDocId) continue;
    for (const u of [od.masterAudioUrl, ...(Array.isArray(od.audioTracks) ? od.audioTracks.map((t: any) => t?.audioUrl) : [])]) {
      const base = deps.ttsBaseName(u);
      if (base) out.claimedByOthers.add(base);
    }
  }
}

export interface PipelineContext {
  /** the documentary itself: SHARED and frozen when it comes from the store — read it, never write into it */
  doc: any | null;
  aspectRatio: string;
  /** new objects with the clip's own values (text and numbers): these are the caller's */
  clips: any[];
}

/**
 * Which documentary a folder belongs to (its place in `docs`, -1 for none): by id, then by its resolved folder, then
 * by the video number in the title or the folder's name, then by name. Moved here from server.ts as it was; it only
 * reads. `resolveFolder` is the server's resolveLocalDocumentaryFolder.
 */
export function findDocIndexForFolder(
  docs: ReadonlyArray<any>,
  resolvedRoot: string,
  docId: string | undefined,
  docTitle: string | undefined,
  resolveFolder: (folderPath: string, folderName: string, titleHint: string) => string
): number {
  if (!Array.isArray(docs) || docs.length === 0) return -1;
  if (docId) {
    const byId = docs.findIndex((d) => d && d.id === docId);
    if (byId !== -1) return byId;
  }
  const normalizedRoot = resolvedRoot ? path.resolve(resolvedRoot) : '';
  const folderLeaf = resolvedRoot ? path.basename(resolvedRoot).trim().toLowerCase() : '';
  if (normalizedRoot) {
    const byResolved = docs.findIndex((d) => {
      if (!d) return false;
      const cand = resolveFolder(d.downloadFolderPath || '', d.downloadFolderName || '', `${d.title || ''} ${d.topic || ''}`.trim());
      return Boolean(cand && path.resolve(cand) === normalizedRoot);
    });
    if (byResolved !== -1) return byResolved;
  }
  const combinedHint = `${docTitle || ''} ${folderLeaf}`.trim();
  const numMatch = combinedHint.match(/\b(?:video|ep\.?|episodio|documental)\s*0*(\d+)\b/i);
  if (numMatch) {
    const numRx = new RegExp(`\\b(?:video|ep\\.?|episodio|documental)\\s*0*${numMatch[1]}\\b`, 'i');
    const byNum = docs.findIndex((d) => d && (numRx.test(d.title || '') || numRx.test(d.downloadFolderName || '')));
    if (byNum !== -1) return byNum;
  }
  if (folderLeaf) {
    const byName = docs.findIndex(
      (d) =>
        d &&
        ((d.downloadFolderName || '').trim().toLowerCase() === folderLeaf || (d.title || '').trim().toLowerCase() === folderLeaf)
    );
    if (byName !== -1) return byName;
  }
  return -1;
}

/** What the 4K pipeline, the watcher and the folder's list need from the documentary of a folder (found at `idx`). */
export function pipelineContextFromDocs(docs: ReadonlyArray<any>, idx: number): PipelineContext {
  if (idx === -1) return { doc: null, aspectRatio: '16:9', clips: [] };
  const doc = docs[idx];
  const isVertical = doc?.productionType === 'REEL_9X16' || doc?.promptConfig?.SUB_OPCION_REELS === '9X16';
  const aspectRatio = isVertical ? '9:16' : '16:9';
  const clip1Sec = Math.max(2, Math.min(30, parseInt(String(doc?.promptConfig?.DURACION_CLIP_1 || '6'), 10) || 6));
  const stdSec = Math.max(
    2,
    Math.min(30, parseInt(String(doc?.promptConfig?.DURACION_CLIPS_SEGUNDOS || doc?.promptConfig?.DURACION_CLIPS || '8'), 10) || 8)
  );
  const clips = Array.isArray(doc?.clips)
    ? doc.clips.map((c: any) => ({
        clipNumber: c.clipNumber,
        imagePrompt: c.imagePrompt,
        videoPrompt: c.videoPrompt,
        narrationSegment: c.narrationSegment,
        isStaticBroll: Boolean(c.isStaticBroll),
        brollCameraMotion: c.brollCameraMotion || 'zoom_in',
        durationSeconds: Number(c.clipNumber) === 1 ? clip1Sec : stdSec,
        videoSavedFileName: c.videoSavedFileName,
        videoSavedAt: c.videoSavedAt,
        discardedVideoFileName: c.discardedVideoFileName,
        videoDiscardedAt: c.videoDiscardedAt,
        videoDiscardOverriddenAt: c.videoDiscardOverriddenAt,
        videoAuditStatus: c.videoAuditStatus,
        auditStatus: c.auditStatus,
      }))
    : [];
  return { doc, aspectRatio, clips };
}

/** GET /api/hook-block: is there such a documentary? */
export function docExists(docs: ReadonlyArray<any>, docId: string): boolean {
  return (docs || []).some((d: any) => d && d.id === docId);
}

/** GET /api/viral-clips/published-summary: the documentaries' ids, in order (empty for one with none). */
export function docIdsOf(docs: ReadonlyArray<any>): string[] {
  return (docs || []).map((d: any) => String(d?.id || ''));
}
