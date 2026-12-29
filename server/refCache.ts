/**
 * Persistent local cache of canonical `@Reference` sheets (`ref-cache/<docId>/`),
 * outside iCloud and git (plan 12/29/2026, `etapa6-diagnostico-ref-cache.md` Bloque A).
 *
 * - Never touches `server/geminiProduction.ts` directly.
 * - Coexists safely with manual Doc 36 subdirectories (`Canon_*`, `crops_origen/`, `fichas_individuales/`).
 * - Never writes empty/corrupt files or reads iCloud dataless stubs (`st.blocks === 0`).
 * - Honors hot kill switch `continuidad-freno-apagado` in `storeRoot`.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const REF_CACHE_INDEX_FILE = 'refs-canon.json';
export const CONTINUITY_HOLD_KILL_SWITCH_FILE = 'continuidad-freno-apagado';
export const REF_CACHE_MAX_BYTES = 25 * 1024 * 1024;
export const VALID_REF_CATEGORIES = ['persona', 'barco', 'lugar', 'objeto'] as const;
export type RefCacheCategory = (typeof VALID_REF_CATEGORIES)[number];
export type RefCacheSource = 'flow' | 'gemini' | 'vids' | 'manual';

export interface RefCacheEntry {
  tag: string;
  safeTag: string;
  category: RefCacheCategory;
  file: string;
  sha256: string;
  sizeBytes: number;
  source: RefCacheSource;
  updatedAt: string;
}

export interface RefCacheIndex {
  schemaVersion: 1;
  docId: string;
  updatedAt: string;
  entries: Record<string, RefCacheEntry>;
}

export interface SaveRefOptions {
  storeRoot: string;
  docId: string;
  tag: string;
  category: RefCacheCategory;
  source: RefCacheSource;
  sourcePath?: string;
  data?: Buffer;
  ffmpegBin?: string;
  convertWebpToJpg?: (srcPath: string, outJpgPath: string) => Promise<boolean>;
}

export interface SaveRefResult {
  ok: boolean;
  entry?: RefCacheEntry;
  filePath?: string;
  error?: string;
}

export interface ResolveRefOptions {
  storeRoot: string;
  docId: string;
  tag: string;
  docFolder?: string;
  /** Default false: checks `04_Referencias/` first, then `ref-cache/`. Set true for cache-first (FLOW_AUTO). */
  preferCache?: boolean;
}

export interface ResolvedRefFile {
  ok: boolean;
  filePath?: string;
  origin?: 'docFolder' | 'refCache' | 'manualIndividual';
  entry?: RefCacheEntry;
  statSig?: string;
}

/** Normalizes a tag to canonical `@Name_With_Underscores` form. */
export function normalizeRefTag(raw: unknown): string {
  const clean = String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean ? `@${clean}` : '';
}

/** Legacy unhashed slug used before 12/29/2026 (only for exact-case checked migration/reads). */
export function legacySafeDocKey(docId: string): string {
  const raw = String(docId || '').trim();
  if (!raw || raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
    throw new Error('docId inválido para ref-cache.');
  }
  const slug = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 72);
  if (slug === raw) return slug;
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
  return `${slug}_${hash}`;
}

/**
 * Collision-safe filename slug for a docId (never allows path traversal).
 * Always appends a SHA-1 hash of the original docId so case-insensitive filesystems
 * (e.g. macOS APFS) never merge `Video36` and `video36` into the same directory.
 */
export function safeDocKey(docId: string): string {
  const raw = String(docId || '').trim();
  if (!raw || raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
    throw new Error('docId inválido para ref-cache.');
  }
  const slug = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
  return `${slug}_${hash}`;
}

/** Collision-safe filename slug for an `@Tag` (keeps readable prefix + short hash when chars were rewritten). */
export function safeTagKey(tag: string): string {
  const norm = normalizeRefTag(tag);
  if (!norm) throw new Error('Tag vacío o inválido para ref-cache.');
  const bare = norm.slice(1);
  const slug = bare.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  if (slug === bare) return slug;
  const hash = crypto.createHash('sha1').update(bare).digest('hex').slice(0, 8);
  return `${slug}_${hash}`;
}

const docLocks = new Map<string, Promise<unknown>>();

async function withDocLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = docLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  docLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (docLocks.get(key) === next) docLocks.delete(key);
  }
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isSupportedImageBytes(buf: Buffer): boolean {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
  if (looksLikeWebp(buf)) return true; // WebP
  return false;
}

function resolveRealAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

export function refCacheDirFor(storeRoot: string, docId: string): string {
  const base = resolveRealAncestor(path.join(storeRoot, 'ref-cache'));
  const dir = resolveRealAncestor(path.join(base, safeDocKey(docId)));
  const rel = path.relative(base, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Ruta de ref-cache fuera del directorio permitido.');
  }
  return dir;
}

/**
 * Returns the exact-case legacy unhashed ref-cache directory if it exists on disk.
 * Checks `readdirSync` for an exact filename match so APFS case-folding never confuses
 * `Video36` with `video36`.
 */
export function legacyRefCacheDirFor(storeRoot: string, docId: string): string | null {
  const base = resolveRealAncestor(path.join(storeRoot, 'ref-cache'));
  if (!fs.existsSync(base)) return null;
  const legacyKey = legacySafeDocKey(docId);
  try {
    const names = fs.readdirSync(base);
    if (!names.includes(legacyKey)) return null;
  } catch {
    return null;
  }
  const dir = resolveRealAncestor(path.join(base, legacyKey));
  const rel = path.relative(base, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return dir;
}

export function isContinuityHoldDisabled(storeRoot: string): boolean {
  if (!storeRoot) return false;
  return fs.existsSync(path.join(storeRoot, CONTINUITY_HOLD_KILL_SWITCH_FILE));
}

function isReadableLocalFile(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) return null;
    if (typeof (st as any).blocks === 'number' && (st as any).blocks === 0) return null;
    return st;
  } catch {
    return null;
  }
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const realRoot = resolveRealAncestor(rootDir);
  const realTarget = resolveRealAncestor(targetPath);
  const rel = path.relative(realRoot, realTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function looksLikeWebp(buf: Buffer): boolean {
  return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
}

function writeBytesAtomic(targetPath: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function defaultConvertWebpToJpg(ffmpegBin: string) {
  return (srcPath: string, outJpgPath: string): Promise<boolean> =>
    new Promise((resolve) => {
      const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
      const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-threads', '1', '-i', srcPath, '-frames:v', '1', '-q:v', '2', outJpgPath];
      execFile(
        useTp ? '/usr/sbin/taskpolicy' : ffmpegBin,
        useTp ? ['-b', ffmpegBin, ...args] : args,
        { timeout: 30_000 },
        (err) => {
          resolve(!err && Boolean(isReadableLocalFile(outJpgPath)));
        }
      );
    });
}

function emptyIndex(docId: string): RefCacheIndex {
  return { schemaVersion: 1, docId, updatedAt: new Date().toISOString(), entries: {} };
}

type StrictIndexResult =
  | { ok: true; exists: boolean; index: RefCacheIndex }
  | { ok: false; reason: 'unreadable' | 'invalid' | 'owner-mismatch'; error: string };

function readIndexFromDirStrict(dir: string, expectedDocId: string): StrictIndexResult {
  const file = path.join(dir, REF_CACHE_INDEX_FILE);
  let hasEntry = false;
  try {
    fs.lstatSync(file);
    hasEntry = true;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return { ok: true, exists: false, index: emptyIndex(expectedDocId) };
    }
    return {
      ok: false,
      reason: 'unreadable',
      error: 'No se pudo comprobar refs-canon.json; lectura y escritura bloqueadas.',
    };
  }
  if (!hasEntry || !isReadableLocalFile(file)) {
    return {
      ok: false,
      reason: 'unreadable',
      error: 'El índice refs-canon.json no es legible localmente (stub o enlace).',
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.entries)) {
      return {
        ok: false,
        reason: 'invalid',
        error: 'El índice refs-canon.json tiene formato inválido; no se sobrescribirá.',
      };
    }
    if (typeof parsed.docId !== 'string' || parsed.docId !== expectedDocId) {
      return {
        ok: false,
        reason: 'owner-mismatch',
        error: 'El índice refs-canon.json pertenece a otro documental o no declara docId; lectura y escritura bloqueadas.',
      };
    }
    return {
      ok: true,
      exists: true,
      index: {
        schemaVersion: 1,
        docId: parsed.docId,
        updatedAt: String(parsed.updatedAt || ''),
        entries: parsed.entries,
      },
    };
  } catch {
    return {
      ok: false,
      reason: 'invalid',
      error: 'No se pudo leer refs-canon.json; se conserva intacto para no perder entradas.',
    };
  }
}

function readRefCacheIndexStrict(storeRoot: string, docId: string): StrictIndexResult {
  return readIndexFromDirStrict(refCacheDirFor(storeRoot, docId), docId);
}

/** Reads `refs-canon.json` safely; returns an empty index if missing or unreadable. */
export function readRefCacheIndex(storeRoot: string, docId: string): RefCacheIndex {
  try {
    const res = readRefCacheIndexStrict(storeRoot, docId);
    return res.ok ? res.index : emptyIndex(docId);
  } catch {
    return emptyIndex(docId);
  }
}

/**
 * Atomically saves (or replaces on `redo`) a canonical `@Reference` sheet as `<safeTag>.jpg`
 * inside `<storeRoot>/ref-cache/<docKey>/` and updates `refs-canon.json` under a per-doc mutex.
 * Rejects non-image payloads, enforces size limits, and preserves APFS case-insensitive uniqueness.
 */
export async function saveRefToCache(opts: SaveRefOptions): Promise<SaveRefResult> {
  let dir = '';
  try {
    const tag = normalizeRefTag(opts.tag);
    if (!tag) return { ok: false, error: 'Tag de referencia inválido.' };
    if (!VALID_REF_CATEGORIES.includes(opts.category)) {
      return { ok: false, error: `Categoría inválida: ${opts.category}` };
    }
    dir = refCacheDirFor(opts.storeRoot, opts.docId);
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Ruta de ref-cache inválida.' };
  }

  return withDocLock(dir, async () => {
    try {
      const tag = normalizeRefTag(opts.tag);
      const safeTag = safeTagKey(tag);
      const fileName = `${safeTag}.jpg`;
      const outPath = path.join(dir, fileName);
      if (!isInsideDir(outPath, dir)) {
        return { ok: false, error: 'Ruta de destino de ficha fuera de ref-cache.' };
      }

      const idxRes = readRefCacheIndexStrict(opts.storeRoot, opts.docId);
      if (idxRes.ok === false) {
        return { ok: false, error: idxRes.error };
      }
      const idx = idxRes.index;

      let inputBytes: Buffer | null = null;
      if (opts.data && opts.data.length > 0) {
        if (opts.data.length > REF_CACHE_MAX_BYTES) {
          return { ok: false, error: 'La ficha supera el tamaño máximo permitido (25 MB).' };
        }
        inputBytes = opts.data;
      } else if (opts.sourcePath) {
        const st = isReadableLocalFile(opts.sourcePath);
        if (!st) return { ok: false, error: 'El archivo fuente de la ficha no existe, está vacío, es enlace o es stub de iCloud.' };
        if (st.size > REF_CACHE_MAX_BYTES) {
          return { ok: false, error: 'El archivo fuente supera el tamaño máximo permitido (25 MB).' };
        }
        inputBytes = fs.readFileSync(opts.sourcePath);
      }
      if (!inputBytes || inputBytes.length <= 0) {
        return { ok: false, error: 'La ficha llegó vacía (0 bytes).' };
      }
      if (!isSupportedImageBytes(inputBytes)) {
        return { ok: false, error: 'El contenido no es una imagen válida (JPEG, PNG o WebP); no se guarda en ref-cache.' };
      }

      fs.mkdirSync(dir, { recursive: true });

      // Convert WebP inputs to JPG cleanly so all downstream tools see standard JPEGs.
      if (looksLikeWebp(inputBytes)) {
        const tmpIn = path.join(dir, `.${safeTag}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.webp`);
        const tmpOut = path.join(dir, `.${safeTag}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.jpg`);
        try {
          writeBytesAtomic(tmpIn, inputBytes);
          const convert = opts.convertWebpToJpg || defaultConvertWebpToJpg(opts.ffmpegBin || 'ffmpeg');
          const converted = await convert(tmpIn, tmpOut);
          if (!converted || !isReadableLocalFile(tmpOut)) {
            return { ok: false, error: 'No se pudo convertir la ficha WebP a JPG.' };
          }
          inputBytes = fs.readFileSync(tmpOut);
        } finally {
          try {
            if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
          } catch {}
          try {
            if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
          } catch {}
        }
      }

      const sha256 = crypto.createHash('sha256').update(inputBytes).digest('hex');
      writeBytesAtomic(outPath, inputBytes);

      const verified = isReadableLocalFile(outPath);
      if (!verified || verified.size !== inputBytes.length) {
        return { ok: false, error: 'No se pudo verificar la ficha escrita en ref-cache.' };
      }

      // Remove any colliding APFS case-insensitive key pointing to the same filename.
      for (const existingKey of Object.keys(idx.entries)) {
        const existing = idx.entries[existingKey];
        if (existingKey !== tag && existing && String(existing.file || '').toLowerCase() === fileName.toLowerCase()) {
          delete idx.entries[existingKey];
        }
      }

      const entry: RefCacheEntry = {
        tag,
        safeTag,
        category: opts.category,
        file: fileName,
        sha256,
        sizeBytes: inputBytes.length,
        source: opts.source,
        updatedAt: new Date().toISOString(),
      };
      idx.entries[tag] = entry;
      idx.updatedAt = entry.updatedAt;
      writeBytesAtomic(path.join(dir, REF_CACHE_INDEX_FILE), Buffer.from(JSON.stringify(idx, null, 2) + '\n', 'utf8'));

      return { ok: true, entry, filePath: outPath };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Error guardando ficha en ref-cache.' };
    }
  });
}

function statSigOf(st: fs.Stats): string {
  return `${st.size}:${Math.floor(st.mtimeMs)}`;
}

function findInDocRefsFolder(docFolder: string | undefined, tag: string): string | null {
  if (!docFolder) return null;
  const refsDir = path.join(docFolder, '04_Referencias');
  if (!fs.existsSync(refsDir) || !isInsideDir(refsDir, docFolder)) return null;
  const norm = normalizeRefTag(tag);
  if (!norm) return null;
  const bareLow = norm.slice(1).toLowerCase();
  const candidates = [norm, norm.slice(1), safeTagKey(norm)].map((x) => x.toLowerCase());
  try {
    for (const name of fs.readdirSync(refsDir)) {
      if (name.startsWith('._') || !/\.(jpe?g|png|webp)$/i.test(name)) continue;
      const stem = name.replace(/\.(jpe?g|png|webp)$/i, '').replace(/^@+/, '').toLowerCase();
      if (stem !== bareLow && !candidates.includes(stem)) continue;
      const full = path.join(refsDir, name);
      if (!isInsideDir(full, docFolder)) continue;
      if (isReadableLocalFile(full)) return full;
    }
  } catch {}
  return null;
}

function findInCacheDir(storeRoot: string, docId: string, tag: string): { filePath: string; entry?: RefCacheEntry } | null {
  let dir = '';
  try {
    dir = refCacheDirFor(storeRoot, docId);
  } catch {
    return null;
  }
  if (!fs.existsSync(dir)) return null;
  const norm = normalizeRefTag(tag);
  if (!norm) return null;
  const idxRes = readIndexFromDirStrict(dir, docId);
  if (idxRes.ok === false) {
    // Refuse all lookups (including direct filename fallback) when index is corrupt,
    // unreadable, or owned by a different docId.
    return null;
  }
  const idx = idxRes.index;
  const entry =
    idx.entries[norm] ||
    Object.values(idx.entries).find((e) => e && normalizeRefTag(e.tag).toLowerCase() === norm.toLowerCase());
  if (entry) {
    const candidate = path.join(dir, path.basename(entry.file));
    if (isInsideDir(candidate, dir) && isReadableLocalFile(candidate)) {
      return { filePath: candidate, entry };
    }
  }
  // Fallback direct lookup by `<safeTag>.jpg` or `<@Tag>.jpg` only within the verified doc dir.
  const directNames = [`${safeTagKey(norm)}.jpg`, `${norm}.jpg`, `${norm.slice(1)}.jpg`];
  for (const fn of directNames) {
    const candidate = path.join(dir, fn);
    if (isInsideDir(candidate, dir) && isReadableLocalFile(candidate)) {
      return { filePath: candidate, entry };
    }
  }
  return null;
}

/**
 * Resolves a reference sheet file on disk.
 * - Default (`preferCache: false`): checks `<docFolder>/04_Referencias/` first (skipping iCloud stubs), then `ref-cache/`.
 * - Cache-first (`preferCache: true`, e.g. `FLOW_AUTO`): checks `ref-cache/` first, then `04_Referencias/`.
 */
export function resolveRefFile(opts: ResolveRefOptions): ResolvedRefFile {
  const fromDoc = () => {
    const found = findInDocRefsFolder(opts.docFolder, opts.tag);
    if (!found) return null;
    const st = isReadableLocalFile(found);
    if (!st) return null;
    return { ok: true, filePath: found, origin: 'docFolder' as const, statSig: statSigOf(st) };
  };
  const fromCache = () => {
    const found = findInCacheDir(opts.storeRoot, opts.docId, opts.tag);
    if (!found) return null;
    const st = isReadableLocalFile(found.filePath);
    if (!st) return null;
    return { ok: true, filePath: found.filePath, origin: 'refCache' as const, entry: found.entry, statSig: statSigOf(st) };
  };
  const res = opts.preferCache ? fromCache() || fromDoc() : fromDoc() || fromCache();
  return res || { ok: false };
}

function listIndivSheetsInDir(docDir: string, docId: string): string[] {
  const idxRes = readIndexFromDirStrict(docDir, docId);
  if (idxRes.ok === false) return [];
  const indivDir = path.join(docDir, 'fichas_individuales');
  if (!fs.existsSync(indivDir) || !isInsideDir(indivDir, docDir)) return [];
  return fs
    .readdirSync(indivDir)
    .filter((n) => !n.startsWith('._') && /\.(jpe?g|png|webp)$/i.test(n))
    .map((n) => path.join(indivDir, n))
    .filter((p) => isInsideDir(p, docDir) && Boolean(isReadableLocalFile(p)))
    .sort();
}

/**
 * Lists readable manual sheets inside `fichas_individuales/` without touching them.
 * Checks the hashed doc directory first, and falls back to an exact-case legacy unhashed
 * directory only when its `refs-canon.json` (if present) strictly matches `docId`.
 */
export function listManualIndividualSheets(storeRoot: string, docId: string): string[] {
  try {
    const docDir = refCacheDirFor(storeRoot, docId);
    const hashed = listIndivSheetsInDir(docDir, docId);
    if (hashed.length > 0) return hashed;
    const legacyDir = legacyRefCacheDirFor(storeRoot, docId);
    if (!legacyDir || legacyDir === docDir) return [];
    return listIndivSheetsInDir(legacyDir, docId);
  } catch {
    return [];
  }
}

export interface MigrateLegacyRefCacheOptions {
  storeRoot: string;
  docId: string;
  dryRun?: boolean;
  /** Default true: also copies readable manual subdirs (`fichas_individuales/`, `crops_origen/`). */
  copySubdirs?: boolean;
}

export interface MigrateLegacyRefCacheResult {
  ok: boolean;
  status: 'migrated' | 'dry-run' | 'no-legacy' | 'refused';
  legacyDir?: string;
  targetDir?: string;
  copiedFiles: string[];
  skippedFiles: string[];
  conflicts: string[];
  error?: string;
}

function sha256OfBuffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function copyVerifiedFile(
  srcPath: string,
  dstPath: string,
  dryRun: boolean
): { status: 'copied' | 'skipped' | 'conflict' } {
  const st = isReadableLocalFile(srcPath);
  if (!st || st.size > REF_CACHE_MAX_BYTES) return { status: 'skipped' };
  const srcBytes = fs.readFileSync(srcPath);
  if (!isSupportedImageBytes(srcBytes)) return { status: 'skipped' };
  const srcHash = sha256OfBuffer(srcBytes);

  if (fs.existsSync(dstPath)) {
    const dstSt = isReadableLocalFile(dstPath);
    if (!dstSt) return { status: 'conflict' };
    const dstHash = sha256OfBuffer(fs.readFileSync(dstPath));
    return dstHash === srcHash ? { status: 'skipped' } : { status: 'conflict' };
  }
  if (dryRun) return { status: 'copied' };

  writeBytesAtomic(dstPath, srcBytes);
  const writtenSt = isReadableLocalFile(dstPath);
  if (!writtenSt || writtenSt.size !== srcBytes.length) {
    throw new Error(`No se pudo verificar el tamaño copiado de ${path.basename(srcPath)}.`);
  }
  const writtenHash = sha256OfBuffer(fs.readFileSync(dstPath));
  if (writtenHash !== srcHash) {
    throw new Error(`Verificación SHA-256 falló al migrar ${path.basename(srcPath)}.`);
  }
  return { status: 'copied' };
}

/**
 * Safely migrates a pre-hash legacy ref-cache folder (`ref-cache/<legacySlug>/`) into the
 * collision-safe hashed folder (`ref-cache/<slug>_<hash12>/`) with exact-case matching,
 * strict `docId` ownership verification, and SHA-256 copy verification.
 * Never deletes the legacy folder.
 */
export async function migrateLegacyRefCacheDir(opts: MigrateLegacyRefCacheOptions): Promise<MigrateLegacyRefCacheResult> {
  const empty = (
    status: MigrateLegacyRefCacheResult['status'],
    extra: Partial<MigrateLegacyRefCacheResult> = {}
  ): MigrateLegacyRefCacheResult => ({
    ok: status !== 'refused',
    status,
    copiedFiles: [],
    skippedFiles: [],
    conflicts: [],
    ...extra,
  });

  let targetDir = '';
  let legacyDir: string | null = null;
  try {
    targetDir = refCacheDirFor(opts.storeRoot, opts.docId);
    legacyDir = legacyRefCacheDirFor(opts.storeRoot, opts.docId);
  } catch (err: any) {
    return empty('refused', { error: err?.message || 'docId inválido para migración.' });
  }
  if (!legacyDir || legacyDir === targetDir) {
    return empty('no-legacy', { targetDir });
  }

  return withDocLock(targetDir, async () => {
    const legacyIdxRes = readIndexFromDirStrict(legacyDir as string, opts.docId);
    if (legacyIdxRes.ok === false) {
      return empty('refused', { legacyDir: legacyDir as string, targetDir, error: legacyIdxRes.error });
    }
    const targetIdxRes = readIndexFromDirStrict(targetDir, opts.docId);
    if (targetIdxRes.ok === false) {
      return empty('refused', { legacyDir: legacyDir as string, targetDir, error: targetIdxRes.error });
    }

    const dryRun = Boolean(opts.dryRun);
    const copySubdirs = opts.copySubdirs !== false;
    const copiedFiles: string[] = [];
    const skippedFiles: string[] = [];
    const conflicts: string[] = [];

    try {
      const topEntries = fs.readdirSync(legacyDir as string, { withFileTypes: true });
      for (const ent of topEntries) {
        if (ent.name.startsWith('._') || ent.name === REF_CACHE_INDEX_FILE) continue;
        const srcFull = path.join(legacyDir as string, ent.name);
        if (!isInsideDir(srcFull, legacyDir as string)) continue;
        if (ent.isFile() && /\.(jpe?g|png|webp)$/i.test(ent.name)) {
          const dstFull = path.join(targetDir, ent.name);
          if (!isInsideDir(dstFull, targetDir)) continue;
          const r = copyVerifiedFile(srcFull, dstFull, dryRun);
          if (r.status === 'copied') copiedFiles.push(ent.name);
          else if (r.status === 'skipped') skippedFiles.push(ent.name);
          else conflicts.push(ent.name);
        } else if (copySubdirs && ent.isDirectory() && (ent.name === 'fichas_individuales' || ent.name === 'crops_origen')) {
          const subEntries = fs.readdirSync(srcFull, { withFileTypes: true });
          for (const sub of subEntries) {
            if (!sub.isFile() || sub.name.startsWith('._') || !/\.(jpe?g|png|webp)$/i.test(sub.name)) continue;
            const subSrc = path.join(srcFull, sub.name);
            const subDst = path.join(targetDir, ent.name, sub.name);
            if (!isInsideDir(subSrc, legacyDir as string) || !isInsideDir(subDst, targetDir)) continue;
            const relLabel = path.join(ent.name, sub.name);
            const r = copyVerifiedFile(subSrc, subDst, dryRun);
            if (r.status === 'copied') copiedFiles.push(relLabel);
            else if (r.status === 'skipped') skippedFiles.push(relLabel);
            else conflicts.push(relLabel);
          }
        }
      }

      if (!dryRun && (legacyIdxRes.exists || copiedFiles.length > 0 || targetIdxRes.exists)) {
        const mergedEntries: Record<string, RefCacheEntry> = { ...targetIdxRes.index.entries };
        for (const [k, v] of Object.entries(legacyIdxRes.index.entries)) {
          if (mergedEntries[k]) continue;
          if (!v || typeof v !== 'object') continue;
          const fileName = path.basename(String(v.file || ''));
          const dstFile = path.join(targetDir, fileName);
          if (!fileName || !isInsideDir(dstFile, targetDir) || !isReadableLocalFile(dstFile)) continue;
          if (conflicts.includes(fileName)) continue;
          mergedEntries[k] = v;
        }
        const mergedIndex: RefCacheIndex = {
          schemaVersion: 1,
          docId: opts.docId,
          updatedAt: new Date().toISOString(),
          entries: mergedEntries,
        };
        writeBytesAtomic(
          path.join(targetDir, REF_CACHE_INDEX_FILE),
          Buffer.from(JSON.stringify(mergedIndex, null, 2) + '\n', 'utf8')
        );
      }

      return {
        ok: true,
        status: dryRun ? 'dry-run' : 'migrated',
        legacyDir: legacyDir as string,
        targetDir,
        copiedFiles,
        skippedFiles,
        conflicts,
      };
    } catch (err: any) {
      return empty('refused', {
        legacyDir: legacyDir as string,
        targetDir,
        copiedFiles,
        skippedFiles,
        conflicts,
        error: err?.message || 'Error migrando carpeta legacy de ref-cache.',
      });
    }
  });
}

export interface ContinuitySheetAuditInput {
  docId: string;
  storeRoot: string;
  docFolder?: string;
  references: Array<{ tag: string; category?: string; prompt?: string; description?: string }>;
  /** Clip-to-tags map for clips that actually require sheets. */
  clipTags: Array<{ clipNumber: number; tags: string[] }>;
  /** True when the documentary already has clips rendered/in progress without mapped ref-cache (e.g. Doc 36). */
  isLegacyInProgress?: boolean;
  /** True when caller explicitly opts into strict-hold on a legacy doc after migration. */
  forceStrict?: boolean;
  /** Optional ship validator injected from `src/utils/characterSheets.ts` to keep imports clean. */
  validateShip?: (ref: { tag: string; category?: string; prompt?: string; description?: string }) => {
    ok: boolean;
    issues: string[];
  };
}

export interface ContinuitySheetAuditResult {
  mode: 'legacy-warn' | 'strict-hold';
  killSwitchActive: boolean;
  wantedTags: string[];
  presentTags: string[];
  missingTags: string[];
  shipIssues: Array<{ tag: string; issues: string[] }>;
  blockedClips: number[];
  warningBanner: string;
  indexError?: string;
}

/**
 * Audits whether a documentary's required continuity sheets exist in `ref-cache/` or `04_Referencias/`.
 * Respects `etapa6-diagnostico-ref-cache.md` Bloque B:
 * - Legacy in-progress docs without populated `ref-cache/` return `mode: 'legacy-warn'` (do NOT block Doc 36).
 * - Kill switch `continuidad-freno-apagado` forces `legacy-warn` safely.
 * - Clean or migrated docs return `mode: 'strict-hold'` with exact `blockedClips` and `warningBanner`.
 */
export function auditDocumentContinuitySheets(input: ContinuitySheetAuditInput): ContinuitySheetAuditResult {
  const killSwitchActive = isContinuityHoldDisabled(input.storeRoot);
  let idxRes: StrictIndexResult;
  try {
    idxRes = readRefCacheIndexStrict(input.storeRoot, input.docId);
  } catch (err: any) {
    idxRes = { ok: false, reason: 'invalid', error: err?.message || 'Ruta de ref-cache inválida.' };
  }
  const indexError = idxRes.ok === false ? idxRes.error : undefined;

  const wantedSet = new Set<string>();
  for (const row of input.clipTags || []) {
    for (const raw of row.tags || []) {
      const t = normalizeRefTag(raw);
      if (t) wantedSet.add(t);
    }
  }
  const wantedTags = [...wantedSet].sort();
  const presentTags: string[] = [];
  const missingTags: string[] = [];
  const missingSet = new Set<string>();

  for (const tag of wantedTags) {
    const resolved = resolveRefFile({
      storeRoot: input.storeRoot,
      docId: input.docId,
      tag,
      docFolder: input.docFolder,
    });
    if (resolved.ok) {
      presentTags.push(tag);
    } else {
      missingTags.push(tag);
      missingSet.add(tag.toLowerCase());
    }
  }

  const shipIssues: Array<{ tag: string; issues: string[] }> = [];
  if (input.validateShip) {
    for (const ref of input.references || []) {
      const cat = String(ref?.category || '').toLowerCase();
      if (!/^(barco|nave|vehiculo|ship|vessel)$/.test(cat)) continue;
      const v = input.validateShip(ref);
      if (!v.ok) {
        shipIssues.push({ tag: normalizeRefTag(ref.tag), issues: v.issues });
      }
    }
  }

  // Legacy in-progress docs (like Doc 36) stay in `legacy-warn` until explicitly migrated
  // (`forceStrict: true` or zero missing sheets), so saving a single sheet never blocks the rest!
  const strictMode =
    !killSwitchActive && (!input.isLegacyInProgress || Boolean(input.forceStrict) || missingTags.length === 0);
  const mode: 'legacy-warn' | 'strict-hold' = strictMode ? 'strict-hold' : 'legacy-warn';
  const blockedClips =
    mode === 'strict-hold' && missingSet.size > 0
      ? [...new Set(
          (input.clipTags || [])
            .filter((row) => (row.tags || []).some((t) => missingSet.has(normalizeRefTag(t).toLowerCase())))
            .map((row) => row.clipNumber)
        )].sort((a, b) => a - b)
      : [];

  const warningBanner = indexError
    ? indexError
    : missingTags.length > 0
      ? `Faltan ${missingTags.length} ficha${missingTags.length === 1 ? '' : 's'} de continuidad (${missingTags.slice(0, 5).join(', ')}${missingTags.length > 5 ? '…' : ''}).`
      : shipIssues.length > 0
        ? `Hay ${shipIssues.length} ficha${shipIssues.length === 1 ? '' : 's'} de barco incompleta${shipIssues.length === 1 ? '' : 's'}.`
        : '';

  return {
    mode,
    killSwitchActive,
    wantedTags,
    presentTags,
    missingTags,
    shipIssues,
    blockedClips,
    warningBanner,
    ...(indexError ? { indexError } : {}),
  };
}
