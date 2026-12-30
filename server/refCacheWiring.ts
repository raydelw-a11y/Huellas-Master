/**
 * Hoja 3 wiring helpers connecting already-published `server/refCache.ts` and
 * `server/continuityCheck.ts` to `server/geminiProduction.ts` and `server/reviewFile.ts`.
 *
 * Hot switch (no `:4200` restart required):
 * - OFF by default in production until `<storeRoot>/ref-cache-activo` is created.
 * - Immediately killed at any time if `<storeRoot>/ref-cache-apagado` exists (takes precedence).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auditDocumentContinuitySheets,
  normalizeRefTag,
  readRefCacheIndex,
  resolveRefFile,
  saveRefToCache,
  type ContinuitySheetAuditResult,
  type RefCacheCategory,
  type RefCacheSource,
  type SaveRefResult,
} from './refCache';
import {
  buildReferenceStrip,
  MAX_CONTINUITY_ATTACHMENTS,
  MAX_STRIP_REFS,
  type ContinuityRefItem,
} from './continuityCheck';

export const REF_CACHE_ACTIVE_FILE = 'ref-cache-activo';
export const REF_CACHE_DISABLED_FILE = 'ref-cache-apagado';

export function defaultRefCacheStoreRoot(): string {
  return path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster');
}

/**
 * Returns true ONLY when the opt-in flag `ref-cache-activo` exists AND the
 * immediate kill-switch `ref-cache-apagado` does NOT exist.
 * Defaults to `false` so publishing this wiring causes zero behavior change until flipped on.
 */
export function isRefCacheWiringEnabled(storeRoot: string = defaultRefCacheStoreRoot()): boolean {
  try {
    if (!storeRoot) return false;
    if (fs.existsSync(path.join(storeRoot, REF_CACHE_DISABLED_FILE))) return false;
    return fs.existsSync(path.join(storeRoot, REF_CACHE_ACTIVE_FILE));
  } catch {
    return false;
  }
}

export function inferRefCacheCategory(rawCategory?: string, tag?: string): RefCacheCategory {
  const c = String(rawCategory || '').toLowerCase();
  const t = String(tag || '').toLowerCase();
  if (/(barco|nave|buque|galeon|galeón|ship|vessel|boat|fragata|carabela)/.test(c) || /(barco|galeon|san_jose|titanic|ship|nave)/.test(t)) {
    return 'barco';
  }
  if (/(lugar|entorno|escenario|location|place|ambiente|palacio|ciudad|puerto)/.test(c)) {
    return 'lugar';
  }
  if (/(objeto|prop|arma|item|object|artefacto|documento|mapa|corona|espada)/.test(c)) {
    return 'objeto';
  }
  return 'persona';
}

const DATA_URL_RE = /^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i;

function findExistingManualCacheEntry(storeRoot: string, docId: string, tag: string) {
  const norm = normalizeRefTag(tag);
  if (!norm) return null;
  try {
    const idx = readRefCacheIndex(storeRoot, docId);
    const entry =
      idx.entries[norm] ||
      Object.values(idx.entries).find((e) => e && normalizeRefTag(e.tag).toLowerCase() === norm.toLowerCase());
    if (entry && entry.source === 'manual') return entry;
  } catch {
    // If index is corrupt/foreign, let saveRefToCache fail closed below.
  }
  return null;
}

export async function persistDataUrlRefToCache(opts: {
  storeRoot: string;
  docId: string;
  tag: string;
  category?: string;
  source: RefCacheSource;
  dataUrl: string;
  ffmpegBin?: string;
}): Promise<SaveRefResult & { skippedManual?: boolean }> {
  try {
    if (opts.source !== 'manual') {
      const manual = findExistingManualCacheEntry(opts.storeRoot, opts.docId, opts.tag);
      if (manual) {
        return {
          ok: false,
          skippedManual: true,
          entry: manual,
          error: 'Ficha manual protegida: no se sobrescribe automáticamente.',
        };
      }
    }
    const m = DATA_URL_RE.exec(String(opts.dataUrl || '').trim());
    if (!m) return { ok: false, error: 'Data URL de imagen inválido para ref-cache.' };
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length < 128) return { ok: false, error: 'Imagen demasiado pequeña para ref-cache.' };
    return await saveRefToCache({
      storeRoot: opts.storeRoot,
      docId: opts.docId,
      tag: opts.tag,
      category: inferRefCacheCategory(opts.category, opts.tag),
      source: opts.source,
      data: buf,
      ffmpegBin: opts.ffmpegBin,
    });
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export async function persistFileRefToCache(opts: {
  storeRoot: string;
  docId: string;
  tag: string;
  category?: string;
  source: RefCacheSource;
  sourcePath: string;
  ffmpegBin?: string;
}): Promise<SaveRefResult & { skippedManual?: boolean }> {
  try {
    if (opts.source !== 'manual') {
      const manual = findExistingManualCacheEntry(opts.storeRoot, opts.docId, opts.tag);
      if (manual) {
        return {
          ok: false,
          skippedManual: true,
          entry: manual,
          error: 'Ficha manual protegida: no se sobrescribe automáticamente.',
        };
      }
    }
    return await saveRefToCache({
      storeRoot: opts.storeRoot,
      docId: opts.docId,
      tag: opts.tag,
      category: inferRefCacheCategory(opts.category, opts.tag),
      source: opts.source,
      sourcePath: opts.sourcePath,
      ffmpegBin: opts.ffmpegBin,
    });
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

const AT_TAG_RE = /@([\p{L}\p{N}_-]{2,80})/gu;

export function extractClipRefTags(clip: any): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const fields = [clip?.imagePrompt, clip?.videoPrompt, clip?.endImagePrompt];
  for (const raw of fields) {
    const txt = String(raw || '');
    AT_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = AT_TAG_RE.exec(txt)) !== null) {
      const norm = normalizeRefTag(m[1]);
      if (!norm) continue;
      const key = norm.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(norm);
    }
  }
  return out;
}

export function resolveClipContinuityRefs(opts: {
  storeRoot: string;
  docId: string;
  docFolder?: string;
  docReferences?: Array<{ tag?: string; category?: string }>;
  clip: any;
  extraTags?: string[];
  preferCache?: boolean;
}): ContinuityRefItem[] {
  const refMeta = new Map<string, RefCacheCategory>();
  for (const r of opts.docReferences || []) {
    const norm = normalizeRefTag(r?.tag);
    if (norm) refMeta.set(norm.toLowerCase(), inferRefCacheCategory(r?.category, norm));
  }

  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(opts.extraTags || []), ...extractClipRefTags(opts.clip)]) {
    const norm = normalizeRefTag(raw);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(norm);
  }

  const resolved: ContinuityRefItem[] = [];
  for (const tag of tags) {
    if (resolved.length >= MAX_STRIP_REFS) break;
    const hit = resolveRefFile({
      storeRoot: opts.storeRoot,
      docId: opts.docId,
      tag,
      docFolder: opts.docFolder,
      preferCache: opts.preferCache,
    });
    if (hit.ok && hit.filePath) {
      resolved.push({
        tag,
        category: hit.entry?.category || refMeta.get(tag.toLowerCase()) || inferRefCacheCategory('', tag),
        filePath: hit.filePath,
      });
    }
  }
  return resolved;
}

export async function prepareClipRefStrip(opts: {
  storeRoot: string;
  docId: string;
  docFolder?: string;
  docReferences?: Array<{ tag?: string; category?: string }>;
  clip: any;
  outJpgPath: string;
  extraTags?: string[];
  preferCache?: boolean;
  ffmpegBin?: string;
  builder?: (validRefs: ContinuityRefItem[], outJpgPath: string) => Promise<boolean>;
}): Promise<{ stripPath: string; refs: ContinuityRefItem[]; error?: string }> {
  const refs = resolveClipContinuityRefs(opts);
  if (refs.length === 0) return { stripPath: '', refs: [] };
  const built = await buildReferenceStrip({
    refs,
    outJpgPath: opts.outJpgPath,
    ffmpegBin: opts.ffmpegBin,
    builder: opts.builder,
  });
  if (!built.ok || !built.outJpgPath) {
    return { stripPath: '', refs, error: built.error };
  }
  return { stripPath: built.outJpgPath, refs };
}

/**
 * Formats a concise continuity addendum injected into `reviewPromptFor` and `fileReviewPrompt`
 * right before the final `Termina con estas cuatro líneas exactas` block so `VEREDICTO:` and
 * `CAUSA:` stay strictly in their expected final positions.
 */
export function buildContinuityReviewAddendum(refs: Array<{ tag: string; category?: string }>): string {
  const list = (refs || []).filter((r) => r?.tag).slice(0, MAX_STRIP_REFS);
  if (list.length === 0) return '';
  const legend = list
    .map((r, i) => `panel ${i + 1}: ${r.tag.replace(/^@/, '')}${r.category ? ` (${r.category})` : ''}`)
    .join('; ');
  return [
    `4) CONTINUIDAD CONTRA TIRA DE FICHAS ADJUNTA (${legend}):`,
    '- PERSONAS: compara cara, edad aparente exacta, tono de piel, pelo/peluca/barba y complexión al principio, mitad y final del clip. Una ficha de 6 vistas = UNA sola persona. La ropa, el sombrero, el lugar y la luz mandan el prompt, NO la ficha. NO marques fallo si está de espaldas, lejos, a contraluz o solo salen sus manos.',
    '- BARCOS, LUGARES Y OBJETOS: si su ficha está en la tira, comprueba que tipo de barco, mástiles, velas, casco, bandera, arquitectura y piezas recurrentes no muten ni se deslicen.',
  ].join('\n');
}

export function appendContinuityAddendumToPrompt(
  prompt: string,
  refs: Array<{ tag: string; category?: string }>
): string {
  const addendum = buildContinuityReviewAddendum(refs);
  if (!addendum) return prompt;
  const marker = '\nTermina con estas cuatro líneas exactas';
  const idx = prompt.indexOf(marker);
  if (idx >= 0) {
    return `${prompt.slice(0, idx)}\n${addendum}${prompt.slice(idx)}`;
  }
  return `${prompt}\n${addendum}`;
}

export function evaluateDocContinuityGate(opts: {
  storeRoot: string;
  docId: string;
  docFolder?: string;
  references: Array<{ tag: string; category?: string; prompt?: string; description?: string }>;
  clipTags: Array<{ clipNumber: number; tags: string[] }>;
  hasExistingRenderedClips?: boolean;
}): ContinuitySheetAuditResult {
  let hasPopulatedCache = false;
  try {
    const idx = readRefCacheIndex(opts.storeRoot, opts.docId);
    if (idx && Object.keys(idx.entries || {}).length > 0) {
      hasPopulatedCache = true;
    }
  } catch {
    hasPopulatedCache = false;
  }
  // Legacy in-progress docs (like Doc 36) have existing rendered clips and empty ref-cache:
  // keep `legacy-warn` (0 blocks). New docs or docs already populated in ref-cache use progressive gate.
  const isLegacyInProgress = Boolean(opts.hasExistingRenderedClips) && !hasPopulatedCache;
  return auditDocumentContinuitySheets({
    docId: opts.docId,
    storeRoot: opts.storeRoot,
    docFolder: opts.docFolder,
    references: opts.references,
    clipTags: opts.clipTags,
    isLegacyInProgress,
  });
}

/**
 * Skeptic #4 guard: appends `stripPath` to video review attachments ONLY when doing so
 * preserves ALL original review frames (either a single true contact sheet, zero frames,
 * or all individual frames + strip fit within `maxAttachments`). Never drops individual frames!
 */
export function mergeStripIntoVideoReviewAttachments(opts: {
  baseFiles: string[];
  frames: Array<{ file: string; contactSheet?: boolean }>;
  stripPath?: string;
  enabled: boolean;
  maxAttachments?: number;
}): { files: string[]; stripAttached: boolean } {
  const maxAtt = Math.max(1, opts.maxAttachments ?? MAX_CONTINUITY_ATTACHMENTS);
  if (!opts.enabled || !opts.stripPath || !fs.existsSync(opts.stripPath)) {
    return { files: opts.baseFiles, stripAttached: false };
  }
  if (opts.baseFiles.length + 1 > maxAtt) {
    return { files: opts.baseFiles, stripAttached: false };
  }
  return { files: [...opts.baseFiles, opts.stripPath], stripAttached: true };
}

/**
 * Skeptic #1 & #3 guard: tracks temporary Flow sheet files separately from permanent
 * `04_Referencias` / `ref-cache` paths so cleanup ONLY ever deletes owned temp files,
 * and turning off the hot switch immediately invalidates all cached entries from the map.
 */
export function createSheetFileTracker() {
  const map = new Map<string, string>();
  const ownedTempFiles = new Set<string>();
  const cacheOriginTags = new Set<string>();

  return {
    has: (tag: string) => map.has(tag),
    get: (tag: string) => map.get(tag),
    setTemp(tag: string, tempFilePath: string) {
      cacheOriginTags.delete(tag);
      map.set(tag, tempFilePath);
      if (tempFilePath) ownedTempFiles.add(tempFilePath);
    },
    setCached(tag: string, permanentPath: string) {
      map.set(tag, permanentPath);
      cacheOriginTags.add(tag);
    },
    delete(tag: string) {
      map.delete(tag);
      cacheOriginTags.delete(tag);
    },
    /** Drops all entries sourced from ref-cache / 04_Referencias when the hot switch is OFF. */
    invalidateCachedEntries() {
      for (const tag of cacheOriginTags) map.delete(tag);
      cacheOriginTags.clear();
    },
    /** Deletes ONLY owned temp files created by Flow review; NEVER touches permanent sheets. */
    cleanupOwnedTempFiles() {
      for (const file of ownedTempFiles) {
        if (file) {
          try {
            fs.rmSync(file, { force: true });
          } catch {}
        }
      }
      ownedTempFiles.clear();
    },
    ownedTempCount: () => ownedTempFiles.size,
  };
}
