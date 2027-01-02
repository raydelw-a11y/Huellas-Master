/**
 * Adapter for the shared video queue (`~/Library/Application Support/HuellasMaster/cola-videos/cola.json`)
 * used by `~/claude/tools/cola-videos` and the Antigravity sidecar panel (`huellas-cola`).
 *
 * Security & correctness invariants (Skeptic R1 hardened):
 * - Single source of truth: reads directly from `cola.json`, NEVER copies it.
 * - Async streaming SHA-256 (`fs.createReadStream`), cached by `(realPath, size, mtimeMs)` — never blocks event loop.
 * - Automatic persistent approval invalidation: if an `aprobado` piece has missing/changed MP4, missing/changed
 *   `approvedSha256`, or version/filename drift, clears approval in `cola.json` under `fcntl.flock` so neither
 *   the page nor SMM can treat a stale approval as valid.
 * - Light copies for mobile playback are keyed strictly by source `sha256` (never stale `mtime/size` siblings),
 *   with bounded queue (max 2 waiting) and abort-on-disconnect support.
 * - Both `approve` and `request_changes` enforce exact version + sha256 + state + explicit non-empty networks.
 */
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeColaCreditsFingerprint,
  normalizeArchiveAssets,
  resolveColaDescriptionText,
  validateColaDescriptionAndCredits,
  type ColaArchiveAsset,
  type ColaCreditsCheck,
} from './colaArchiveCredits';

export type ColaViewStatus =
  | 'en_produccion'
  | 'en_cola'
  | 'en_arreglo'
  | 'por_aprobar'
  | 'aprobado'
  | 'publicado';

export type ColaNetworkKey = 'rumble' | 'youtube' | 'facebook' | 'instagram' | 'tiktok';
export const COLA_NETWORK_KEYS: readonly ColaNetworkKey[] = [
  'rumble',
  'facebook',
  'instagram',
  'tiktok',
  'youtube',
] as const;

export interface ColaNetworkEntry {
  published: boolean;
  url: string;
  at: string;
}

export interface ColaViewItem {
  id: string;
  source: 'cola_json' | 'live_queue';
  order: number;
  slotLabel: string;
  docLabel: string;
  docId: string;
  pieceType: 'viral' | 'trailer' | 'documental';
  lang: string;
  title: string;
  version: string;
  viewStatus: ColaViewStatus;
  rawStatus: string;
  approvalInvalidated?: boolean;
  durationSec: number | null;
  geminiScore: string;
  geminiNote: string;
  changesNote: string;
  notes: string;
  approvedAt: string;
  approvedBy: string;
  approvedOrigin: string;
  updatedAt: string;
  updatedBy: string;
  lane: string;
  step: string;
  hasVideo: boolean;
  videoUrl: string;
  lightVideoUrl: string;
  videoSha256: string;
  filename: string;
  description: string;
  descriptionPath: string;
  archiveAssets: ColaArchiveAsset[];
  noArchiveAssets: boolean;
  creditsCheck: ColaCreditsCheck;
  creditsFingerprint: string;
  targetNetworks: ColaNetworkKey[];
  networks: Record<ColaNetworkKey, ColaNetworkEntry>;
}

export interface LiveQueueJobHint {
  id: string;
  docId: string;
  docLabel?: string;
  title: string;
  pieceType: 'viral' | 'trailer' | 'documental';
  status: 'running' | 'queued';
  lane?: string;
  step?: string;
  startedAt?: number;
  enqueuedAt?: number;
}

export interface ColaVideosSnapshot {
  ok: true;
  sourceExists: boolean;
  updatedAt: string;
  updatedBy: string;
  invalidationErrors?: string[];
  counts: Record<'all' | ColaViewStatus, number>;
  items: ColaViewItem[];
}

export const COLA_ITEM_ID_RE = /^[A-Za-z0-9_.-]{1,120}$/;

export function resolveColaVideosDir(customDir?: string): string {
  return (
    (customDir && customDir.trim()) ||
    (process.env.COLA_VIDEOS_DIR && process.env.COLA_VIDEOS_DIR.trim()) ||
    path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'cola-videos')
  );
}

export function resolveColaVideosFile(customDir?: string): string {
  return path.join(resolveColaVideosDir(customDir), 'cola.json');
}

export function sanitizeHttpUrl(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function normalizeColaNetworks(raw: unknown): ColaNetworkKey[] {
  if (!Array.isArray(raw)) return [];
  const out: ColaNetworkKey[] = [];
  const seen = new Set<string>();
  for (const x of raw) {
    const k = String(x || '').trim().toLowerCase();
    if ((COLA_NETWORK_KEYS as readonly string[]).includes(k) && !seen.has(k)) {
      seen.add(k);
      out.push(k as ColaNetworkKey);
    }
  }
  return out;
}

export function mapColaRawStatus(rawStatus: unknown): ColaViewStatus {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'pendiente_ok') return 'por_aprobar';
  if (s === 'cambios') return 'en_arreglo';
  if (s === 'aprobado') return 'aprobado';
  if (s === 'publicado') return 'publicado';
  if (s === 'en_produccion' || s === 'running') return 'en_produccion';
  return 'en_cola';
}

function normalizePieceType(raw: unknown): 'viral' | 'trailer' | 'documental' {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'trailer' || s === 'tráiler') return 'trailer';
  if (s === 'documental' || s === 'doc') return 'documental';
  return 'viral';
}

function isRealPathInside(rootReal: string, fileReal: string): boolean {
  const rel = path.relative(rootReal, fileReal);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Validates that `mp4Path` points to an existing regular `.mp4` file (no symlinks, valid `ftyp` header)
 * strictly inside one of the allowed roots. Returns the real path or `null`.
 */
export function resolveAllowedColaMediaFile(mp4Path: unknown, allowedRoots: readonly string[]): string | null {
  const raw = String(mp4Path || '').trim();
  if (!raw || !path.isAbsolute(raw) || raw.includes('\0') || !/\.mp4$/i.test(raw)) return null;
  if (raw.split(path.sep).some((part) => part === '..' || part === '.')) return null;

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(raw);
  } catch {
    return null;
  }
  if (!lst.isFile() || lst.isSymbolicLink() || lst.size < 1024) return null;

  let realFile = '';
  try {
    realFile = fs.realpathSync.native(raw);
  } catch {
    return null;
  }
  if (!/\.mp4$/i.test(realFile)) return null;

  let insideAllowed = false;
  for (const root of allowedRoots) {
    if (!root) continue;
    try {
      const realRoot = fs.realpathSync.native(root);
      if (isRealPathInside(realRoot, realFile)) {
        insideAllowed = true;
        break;
      }
    } catch {}
  }
  if (!insideAllowed) return null;

  try {
    const head = Buffer.alloc(12);
    const fd = fs.openSync(realFile, 'r');
    try {
      const n = fs.readSync(fd, head, 0, 12, 0);
      if (n < 8 || head.toString('latin1', 4, 8) !== 'ftyp') return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  return realFile;
}

// Async streaming SHA-256 memoized by (realPath, size, mtimeMs) — never blocks Node's event loop!
const shaCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();
const shaInFlight = new Map<string, Promise<string>>();

export async function computeFileSha256Async(
  realFilePath: string,
  opts?: { bypassCache?: boolean }
): Promise<string> {
  try {
    const st = await fs.promises.stat(realFilePath);
    if (!st.isFile()) return '';
    if (!opts?.bypassCache) {
      const cached = shaCache.get(realFilePath);
      if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
        return cached.sha256;
      }
    }
    const key = `${realFilePath}|${st.size}|${st.mtimeMs}|${opts?.bypassCache ? 'fresh' : 'cached'}`;
    const existing = shaInFlight.get(key);
    if (existing) return existing;

    const p = new Promise<string>((resolve) => {
      const h = crypto.createHash('sha256');
      const stream = fs.createReadStream(realFilePath, { highWaterMark: 1024 * 1024 });
      stream.on('data', (chunk) => h.update(chunk));
      stream.on('error', () => resolve(''));
      stream.on('end', () => {
        const digest = h.digest('hex').toLowerCase();
        if (shaCache.size > 400) shaCache.clear();
        shaCache.set(realFilePath, { size: st.size, mtimeMs: st.mtimeMs, sha256: digest });
        resolve(digest);
      });
    }).finally(() => {
      shaInFlight.delete(key);
    });
    shaInFlight.set(key, p);
    return p;
  } catch {
    return '';
  }
}

export function parseByteRange(
  rangeHeader: string | undefined,
  fileSize: number
): { ok: true; start: number; end: number; partial: boolean } | { ok: false } {
  if (!rangeHeader || !rangeHeader.trim()) {
    return { ok: true, start: 0, end: Math.max(0, fileSize - 1), partial: false };
  }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return { ok: false };
  const startRaw = m[1];
  const endRaw = m[2];
  if (!startRaw && !endRaw) return { ok: false };

  let start: number;
  let end: number;
  if (!startRaw && endRaw) {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw ? Math.min(fileSize - 1, Number(endRaw)) : fileSize - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || end < start) {
    return { ok: false };
  }
  return { ok: true, start, end, partial: true };
}

function emptyNetworks(): Record<ColaNetworkKey, ColaNetworkEntry> {
  return {
    rumble: { published: false, url: '', at: '' },
    facebook: { published: false, url: '', at: '' },
    instagram: { published: false, url: '', at: '' },
    tiktok: { published: false, url: '', at: '' },
    youtube: { published: false, url: '', at: '' },
  };
}

function formatNyShortTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      month: '2-digit',
      day: '2-digit',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

export async function readColaVideosSnapshot(opts: {
  colaFile?: string;
  allowedRoots: readonly string[];
  liveJobs?: readonly LiveQueueJobHint[];
  persistInvalidations?: boolean;
}): Promise<ColaVideosSnapshot> {
  const filePath = opts.colaFile || resolveColaVideosFile();
  const colaDir = path.dirname(filePath);
  let sourceExists = false;
  let updatedAt = '';
  let updatedBy = '';
  const items: ColaViewItem[] = [];
  const seenIds = new Set<string>();
  const toInvalidate: Array<{
    id: string;
    reason: string;
    expectedApprovedAt: string;
    expectedApprovedSha: string;
    expectedApprovedId: string;
  }> = [];

  if (fs.existsSync(filePath)) {
    sourceExists = true;
    try {
      const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        updatedAt = String(raw.updatedAt || '');
        updatedBy = String(raw.updatedBy || '');
        const rawItems = Array.isArray(raw.items) ? raw.items : [];
        for (const it of rawItems) {
          if (!it || typeof it !== 'object') continue;
          const id = String(it.id || '').trim();
          if (!id || !COLA_ITEM_ID_RE.test(id) || seenIds.has(id)) continue;
          seenIds.add(id);

          const nets = emptyNetworks();
          const rawNets = it.networks && typeof it.networks === 'object' ? it.networks : {};
          for (const k of COLA_NETWORK_KEYS) {
            const entry = rawNets[k];
            if (entry && typeof entry === 'object') {
              nets[k] = {
                published: Boolean(entry.published),
                url: sanitizeHttpUrl(entry.url),
                at: String(entry.at || '').trim(),
              };
            }
          }

          const targetNetworks = normalizeColaNetworks(it.targetNetworks);
          const validMedia = resolveAllowedColaMediaFile(it.mp4Path, opts.allowedRoots);
          const hasVideo = Boolean(validMedia);
          const rawMappedStatus = mapColaRawStatus(it.status);
          // Skeptic R5 #1: ALWAYS recompute real file SHA-256 (bypassCache: true) when validating an active approval!
          const videoSha256 = validMedia
            ? await computeFileSha256Async(validMedia, { bypassCache: rawMappedStatus === 'aprobado' })
            : '';
          const version = String(it.version || '').trim();
          const filename = String(it.filename || (validMedia ? path.basename(validMedia) : '')).trim();
          const { description, descriptionPath } = resolveColaDescriptionText(it, validMedia, opts.allowedRoots);
          const archiveAssets = normalizeArchiveAssets(it.archiveAssets ?? it.archiveCredits);
          const noArchiveAssets = Boolean(it.noArchiveAssets);
          const creditsCheck = validateColaDescriptionAndCredits({
            description,
            archiveAssets,
            noArchiveAssets,
            version,
            descriptionVersion: String(it.descriptionVersion || '').trim(),
            archiveAssetsVersion: String(it.archiveAssetsVersion || '').trim(),
          });
          const creditsFingerprint = computeColaCreditsFingerprint(
            description,
            archiveAssets,
            version,
            noArchiveAssets
          );

          // Skeptic R1 #2 + R2 #3 + R5 #1 + 0101-220123: strict full-equality check on sha256, version, filename,
          // networks, AND description/archive credits fingerprint.
          let viewStatus = rawMappedStatus;
          let approvalInvalidated = false;
          if (viewStatus === 'aprobado') {
            const approvedSha = String(it.approvedSha256 || '').trim().toLowerCase();
            const approvedVer = String(it.approvedVersion ?? '').trim();
            const approvedFile = String(it.approvedFilename ?? '').trim();
            const approvedDescSha = String(it.approvedDescriptionSha256 || '').trim().toLowerCase();
            const approvedNets = normalizeColaNetworks(it.approvedNetworks);
            const approvedNetsKey = [...approvedNets].sort().join(',');
            const targetNetsKey = [...targetNetworks].sort().join(',');
            let invReason = '';
            if (!hasVideo || !videoSha256) invReason = 'archivo ausente o ilegible';
            else if (!approvedSha) invReason = 'aprobación sin huella sha256 verificada';
            else if (approvedSha !== videoSha256) invReason = 'sha256 del video cambió tras aprobar';
            else if (approvedVer !== version) invReason = `versión cambió (${approvedVer || 'vacía'} -> ${version || 'vacía'})`;
            else if (approvedFile !== filename) invReason = 'nombre de archivo cambió tras aprobar';
            else if (approvedNets.length === 0) invReason = 'aprobación sin redes autorizadas';
            else if (targetNetworks.length === 0 || approvedNetsKey !== targetNetsKey) invReason = 'redes destino cambiaron o quedaron vacías tras aprobar';
            else if (!creditsCheck.ok) invReason = 'descripción o créditos de archivo incompletos';
            else if (!approvedDescSha) invReason = 'aprobación sin huella verificada de descripción y créditos';
            else if (approvedDescSha !== creditsFingerprint) invReason = 'descripción o créditos de archivo cambiaron tras aprobar';
            if (invReason) {
              viewStatus = 'por_aprobar';
              approvalInvalidated = true;
              toInvalidate.push({
                id,
                reason: invReason,
                expectedApprovedAt: String(it.approvedAt || ''),
                expectedApprovedSha: approvedSha,
                expectedApprovedId: String(it.approvedId || ''),
              });
            }
          }

          const dur = Number(it.durationSec);
          const encId = encodeURIComponent(id);

          items.push({
            id,
            source: 'cola_json',
            order: Number.isFinite(Number(it.order)) ? Number(it.order) : 9999,
            slotLabel: String(it.slotLabel || '').trim(),
            docLabel: String(it.docLabel || '').trim(),
            docId: String(it.docId || '').trim(),
            pieceType: normalizePieceType(it.pieceType),
            lang: String(it.lang || '').trim().toLowerCase(),
            title: String(it.title || filename || id).trim(),
            version,
            viewStatus,
            rawStatus: approvalInvalidated ? 'pendiente_ok' : String(it.status || '').trim(),
            ...(approvalInvalidated ? { approvalInvalidated: true } : {}),
            durationSec: Number.isFinite(dur) && dur > 0 ? Math.round(dur * 10) / 10 : null,
            geminiScore: String(it.geminiScore || '').trim(),
            geminiNote: String(it.geminiNote || '').trim(),
            changesNote: String(it.changesNote || '').trim(),
            notes: String(it.notes || '').trim(),
            approvedAt: approvalInvalidated ? '' : String(it.approvedAt || '').trim(),
            approvedBy: approvalInvalidated ? '' : String(it.approvedBy || '').trim(),
            approvedOrigin: approvalInvalidated ? '' : String(it.approvedOrigin || '').trim(),
            updatedAt: String(it.updatedAt || '').trim(),
            updatedBy: String(it.updatedBy || '').trim(),
            lane: '',
            step: '',
            hasVideo,
            videoUrl: hasVideo && videoSha256 ? `/api/cola-videos/media/${encId}?sha=${videoSha256.slice(0, 16)}` : '',
            lightVideoUrl: hasVideo && videoSha256 ? `/api/cola-videos/media/${encId}?light=1&sha=${videoSha256.slice(0, 16)}` : '',
            videoSha256,
            filename,
            description,
            descriptionPath,
            archiveAssets,
            noArchiveAssets,
            creditsCheck,
            creditsFingerprint,
            targetNetworks,
            networks: nets,
          });
        }
      }
    } catch {}
  }

  // Skeptic R3 #3: NEVER swallow invalidation failures — log and surface explicit invalidationErrors
  const invalidationErrors: string[] = [];
  if (toInvalidate.length > 0 && opts.persistInvalidations !== false) {
    for (const inv of toInvalidate) {
      try {
        const res = await invalidateStaleApprovalInStore({
          colaDir,
          id: inv.id,
          reason: inv.reason,
          expectedApprovedAt: inv.expectedApprovedAt,
          expectedApprovedSha: inv.expectedApprovedSha,
          expectedApprovedId: inv.expectedApprovedId,
        });
        if (!res || !res.ok) {
          const msg = `No se pudo persistir la anulación del OK de ${inv.id}: ${res?.error || 'error desconocido'}`;
          console.warn(`[ColaVideos] ${msg}`);
          invalidationErrors.push(msg);
        }
      } catch (e: any) {
        const msg = `Error anulando OK de ${inv.id}: ${String(e?.message || e)}`;
        console.warn(`[ColaVideos] ${msg}`);
        invalidationErrors.push(msg);
      }
    }
  }

  if (Array.isArray(opts.liveJobs)) {
    let liveIdx = 0;
    for (const job of opts.liveJobs) {
      if (!job || !job.id) continue;
      const safeId = `live-${String(job.id).replace(/[^A-Za-z0-9_.-]/g, '_')}`;
      if (seenIds.has(safeId)) continue;
      seenIds.add(safeId);
      liveIdx += 1;
      items.push({
        id: safeId,
        source: 'live_queue',
        order: job.status === 'running' ? -1000 + liveIdx : -500 + liveIdx,
        slotLabel: job.lane ? `Vía ${job.lane}` : 'En vivo',
        docLabel: String(job.docLabel || job.docId || '').trim(),
        docId: String(job.docId || '').trim(),
        pieceType: job.pieceType,
        lang: '',
        title: String(job.title || job.id).trim(),
        version: '',
        viewStatus: job.status === 'running' ? 'en_produccion' : 'en_cola',
        rawStatus: job.status,
        durationSec: null,
        geminiScore: '',
        geminiNote: '',
        changesNote: '',
        notes: job.step ? String(job.step).trim() : '',
        approvedAt: '',
        approvedBy: '',
        approvedOrigin: '',
        updatedAt: formatNyShortTime(job.startedAt || job.enqueuedAt),
        updatedBy: 'Servidor local',
        lane: String(job.lane || '').trim(),
        step: String(job.step || '').trim(),
        hasVideo: false,
        videoUrl: '',
        lightVideoUrl: '',
        videoSha256: '',
        filename: '',
        description: '',
        descriptionPath: '',
        archiveAssets: [],
        noArchiveAssets: false,
        creditsCheck: {
          ok: false,
          hasDescription: false,
          descriptionLength: 0,
          archiveDeclared: false,
          noArchiveAssets: false,
          archiveCount: 0,
          verifiedCount: 0,
          missing: ['En producción; falta descripción final.'],
        },
        creditsFingerprint: '',
        targetNetworks: [],
        networks: emptyNetworks(),
      });
    }
  }

  const STATUS_SORT: Record<ColaViewStatus, number> = {
    en_produccion: 0,
    por_aprobar: 1,
    en_arreglo: 2,
    aprobado: 3,
    en_cola: 4,
    publicado: 5,
  };
  items.sort((a, b) => {
    const sa = STATUS_SORT[a.viewStatus] ?? 9;
    const sb = STATUS_SORT[b.viewStatus] ?? 9;
    if (sa !== sb) return sa - sb;
    if (a.order !== b.order) return a.order - b.order;
    return a.title.localeCompare(b.title);
  });

  const counts: Record<'all' | ColaViewStatus, number> = {
    all: items.length,
    en_produccion: 0,
    en_cola: 0,
    en_arreglo: 0,
    por_aprobar: 0,
    aprobado: 0,
    publicado: 0,
  };
  for (const it of items) {
    counts[it.viewStatus] += 1;
  }

  return {
    ok: true,
    sourceExists,
    updatedAt,
    updatedBy,
    ...(invalidationErrors.length ? { invalidationErrors } : {}),
    counts,
    items,
  };
}

export function resolveColaVideoMediaById(
  idRaw: string,
  opts: { colaFile?: string; allowedRoots: readonly string[] }
): { ok: true; filePath: string; filename: string } | { ok: false; status: number; error: string } {
  const id = String(idRaw || '').trim();
  if (!id || !COLA_ITEM_ID_RE.test(id)) {
    return { ok: false, status: 400, error: 'ID de pieza inválido.' };
  }
  const filePath = opts.colaFile || resolveColaVideosFile();
  if (!fs.existsSync(filePath)) {
    return { ok: false, status: 404, error: 'No se encontró cola.json.' };
  }
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { ok: false, status: 500, error: 'No se pudo leer cola.json.' };
  }
  const items = Array.isArray(raw?.items) ? raw.items : [];
  const found = items.find((x: any) => x && String(x.id || '').trim() === id);
  if (!found) {
    return { ok: false, status: 404, error: 'Pieza no encontrada en la cola.' };
  }
  const valid = resolveAllowedColaMediaFile(found.mp4Path, opts.allowedRoots);
  if (!valid) {
    return { ok: false, status: 404, error: 'El archivo de video no está disponible localmente.' };
  }
  return { ok: true, filePath: valid, filename: path.basename(valid) };
}

// Skeptic R1 #3 & #6: Light copy strictly keyed by source SHA-256 (never unverified sibling by mtime/size),
// bounded queue (max 2 pending), and cancellable when the client disconnects!
const MAX_PENDING_LIGHT_BUILDS = 2;
let pendingLightBuilds = 0;
let lightBuildChain: Promise<void> = Promise.resolve();
const withLightBuildLock = async <T>(fn: () => Promise<T>): Promise<T> => {
  const prev = lightBuildChain;
  let release!: () => void;
  lightBuildChain = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
};

const MAX_CACHE_FILES = 20;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;
const ACTIVE_GRACE_MS = 15 * 60 * 1000;
const activeCacheStreams = new Map<string, number>();
const lastCacheAccessMs = new Map<string, number>();

interface VerifiedCacheEntry {
  id: string;
  sourcePath: string;
  fullSha256: string;
  kind: 'light' | 'orig';
  cachePath: string;
}
// Skeptic R7 #1: in-memory registry binding `(id, sourcePath, fullSha256, kind)` to its verified cachePath
const verifiedCacheIndex = new Map<string, VerifiedCacheEntry>();

function registerVerifiedCacheEntry(entry: VerifiedCacheEntry): void {
  const key = `${entry.id}|${entry.kind}|${entry.fullSha256.slice(0, 16)}`;
  if (verifiedCacheIndex.size > 200) verifiedCacheIndex.clear();
  verifiedCacheIndex.set(key, { ...entry, cachePath: path.resolve(entry.cachePath) });
}

export function acquireColaCacheStream(filePath: string): () => void {
  const key = path.resolve(filePath);
  activeCacheStreams.set(key, (activeCacheStreams.get(key) || 0) + 1);
  lastCacheAccessMs.set(key, Date.now());
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = (activeCacheStreams.get(key) || 1) - 1;
    if (cur <= 0) activeCacheStreams.delete(key);
    else activeCacheStreams.set(key, cur);
    lastCacheAccessMs.set(key, Date.now());
  };
}

/**
 * Fast lookup of an already-verified immutable cached copy strictly bound to `(id, sourcePath, kind, shaPrefix)`
 * in `verifiedCacheIndex` (Skeptic R6 #1 + R7 #1).
 */
export async function findVerifiedColaCacheCopy(opts: {
  id: string;
  sourcePath: string;
  kind: 'light' | 'orig';
  shaPrefix: string;
}): Promise<string | null> {
  const prefix = String(opts.shaPrefix || '').trim().toLowerCase();
  if (!/^[0-9a-f]{16,64}$/.test(prefix)) return null;
  const key = `${opts.id}|${opts.kind}|${prefix.slice(0, 16)}`;
  const entry = verifiedCacheIndex.get(key);
  if (!entry) return null;
  if (entry.sourcePath !== opts.sourcePath || !entry.fullSha256.startsWith(prefix)) return null;
  try {
    const st = await fs.promises.stat(entry.cachePath);
    if (!st.isFile() || st.size < 1024) {
      verifiedCacheIndex.delete(key);
      return null;
    }
    lastCacheAccessMs.set(entry.cachePath, Date.now());
    return entry.cachePath;
  } catch {
    verifiedCacheIndex.delete(key);
    return null;
  }
}

async function pruneColaMediaCache(cacheDir: string, keepPath?: string): Promise<void> {
  try {
    const names = await fs.promises.readdir(cacheDir);
    const keepAbs = keepPath ? path.resolve(keepPath) : '';
    const allEntries: Array<{ full: string; lastUsed: number; inUse: boolean }> = [];
    const nowMs = Date.now();
    const safeRemoveIfIdle = (fullPath: string) => {
      // Skeptic R7 #2: atomic single-tick check + unlinkSync so no stream can acquire between check and delete
      if (fullPath === keepAbs || (activeCacheStreams.get(fullPath) || 0) > 0) return;
      const lu = lastCacheAccessMs.get(fullPath) || 0;
      if (Date.now() - lu < ACTIVE_GRACE_MS) return;
      try {
        fs.unlinkSync(fullPath);
        lastCacheAccessMs.delete(fullPath);
        for (const [k, v] of verifiedCacheIndex.entries()) {
          if (v.cachePath === fullPath) verifiedCacheIndex.delete(k);
        }
      } catch {}
    };
    for (const n of names) {
      if (!/^cola-(?:orig|light)-[0-9a-f]+\.mp4$/.test(n)) continue;
      const full = path.resolve(path.join(cacheDir, n));
      try {
        const st = await fs.promises.stat(full);
        if (!st.isFile()) continue;
        const lastUsed = Math.max(st.mtimeMs, lastCacheAccessMs.get(full) || 0);
        const inUse = full === keepAbs || (activeCacheStreams.get(full) || 0) > 0 || nowMs - lastUsed < ACTIVE_GRACE_MS;
        allEntries.push({ full, lastUsed, inUse });
      } catch {}
    }
    const remaining: typeof allEntries = [];
    for (const e of allEntries) {
      if (!e.inUse && nowMs - e.lastUsed > MAX_CACHE_AGE_MS) {
        safeRemoveIfIdle(e.full);
      } else {
        remaining.push(e);
      }
    }
    if (remaining.length > MAX_CACHE_FILES) {
      const evictable = remaining.filter((e) => !e.inUse).sort((a, b) => a.lastUsed - b.lastUsed);
      const excess = remaining.length - MAX_CACHE_FILES;
      for (const old of evictable.slice(0, excess)) {
        safeRemoveIfIdle(old.full);
      }
    }
  } catch {}
}

/**
 * Skeptic R4 #1: serves the original MP4 from a sha256-verified immutable cache copy (`cola-orig-<sha24>.mp4`)
 * so concurrent file replacements on disk can NEVER mix chunks across Range requests.
 */
export async function ensureColaImmutableOriginal(opts: {
  id: string;
  sourcePath: string;
  sourceSha256: string;
  cacheDir: string;
  isAborted?: () => boolean;
}): Promise<{ ok: true; filePath: string } | { ok: false; status: number; error: string }> {
  const fullSha = String(opts.sourceSha256 || '').trim().toLowerCase();
  const shaKey = fullSha.slice(0, 24);
  if (!/^[0-9a-f]{24}$/.test(shaKey)) {
    return { ok: false, status: 409, error: 'No se pudo verificar la huella del video.' };
  }
  const cachedPath = path.join(opts.cacheDir, `cola-orig-${shaKey}.mp4`);
  const fastKey = `${opts.id}|orig|${fullSha.slice(0, 16)}`;
  if (verifiedCacheIndex.get(fastKey)?.cachePath === path.resolve(cachedPath)) {
    try {
      const cst = await fs.promises.stat(cachedPath);
      if (cst.isFile() && cst.size >= 1024) return { ok: true, filePath: cachedPath };
    } catch {}
  }

  if (pendingLightBuilds >= MAX_PENDING_LIGHT_BUILDS) {
    return { ok: false, status: 503, error: 'Preparando otro video; reintenta en unos segundos.' };
  }
  pendingLightBuilds += 1;
  try {
    return await withLightBuildLock(async () => {
      if (opts.isAborted?.()) return { ok: false, status: 499, error: 'Cancelado.' };
      // Skeptic R8 #1: if an unindexed copy exists on disk (e.g. after server restart), verify its FULL SHA-256
      // inside the lock before registering it; delete & regenerate if corrupted/mismatched!
      try {
        const cst = await fs.promises.stat(cachedPath);
        if (cst.isFile() && cst.size >= 1024) {
          const existingSha = await computeFileSha256Async(cachedPath, { bypassCache: true });
          if (existingSha === fullSha) {
            registerVerifiedCacheEntry({ id: opts.id, sourcePath: opts.sourcePath, fullSha256: fullSha, kind: 'orig', cachePath: cachedPath });
            return { ok: true, filePath: cachedPath };
          }
          await fs.promises.rm(cachedPath, { force: true }).catch(() => {});
        }
      } catch {}
      await fs.promises.mkdir(opts.cacheDir, { recursive: true });
      const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      const tmpCopy = path.join(opts.cacheDir, `.orig-${shaKey}-${unique}.mp4`);
      try {
        const actualSha = await new Promise<string>((resolve) => {
          const h = crypto.createHash('sha256');
          const rs = fs.createReadStream(opts.sourcePath, { highWaterMark: 1024 * 1024 });
          const ws = fs.createWriteStream(tmpCopy, { mode: 0o600 });
          let done = false;
          const fail = () => {
            if (done) return;
            done = true;
            rs.destroy();
            ws.destroy();
            resolve('');
          };
          rs.on('data', (chunk) => {
            if (opts.isAborted?.()) return fail();
            h.update(chunk);
          });
          rs.on('error', fail);
          ws.on('error', fail);
          ws.on('finish', () => {
            if (done) return;
            done = true;
            resolve(h.digest('hex').toLowerCase());
          });
          rs.pipe(ws);
        });
        if (opts.isAborted?.()) return { ok: false, status: 499, error: 'Cancelado.' };
        if (!actualSha || actualSha !== opts.sourceSha256.trim().toLowerCase()) {
          return { ok: false, status: 409, error: 'El video cambió mientras se preparaba; recarga la lista.' };
        }
        await fs.promises.rename(tmpCopy, cachedPath);
        registerVerifiedCacheEntry({ id: opts.id, sourcePath: opts.sourcePath, fullSha256: fullSha, kind: 'orig', cachePath: cachedPath });
        void pruneColaMediaCache(opts.cacheDir, cachedPath);
        return { ok: true, filePath: cachedPath };
      } finally {
        try {
          await fs.promises.rm(tmpCopy, { force: true });
        } catch {}
      }
    });
  } finally {
    pendingLightBuilds = Math.max(0, pendingLightBuilds - 1);
  }
}

export async function ensureColaLightVideo(opts: {
  id: string;
  sourcePath: string;
  sourceSha256: string;
  cacheDir: string;
  ffmpegBin: string;
  isAborted?: () => boolean;
}): Promise<
  | { ok: true; filePath: string }
  | { ok: false; status: number; error: string }
> {
  const fullSha = String(opts.sourceSha256 || '').trim().toLowerCase();
  const shaKey = fullSha.slice(0, 24);
  if (!/^[0-9a-f]{24}$/.test(shaKey)) {
    return { ok: false, status: 409, error: 'No se pudo verificar la huella del video.' };
  }

  const cachedPath = path.join(opts.cacheDir, `cola-light-${shaKey}.mp4`);
  const fastKey = `${opts.id}|light|${fullSha.slice(0, 16)}`;
  if (verifiedCacheIndex.get(fastKey)?.cachePath === path.resolve(cachedPath)) {
    try {
      const cst = await fs.promises.stat(cachedPath);
      if (cst.isFile() && cst.size >= 20_000) return { ok: true, filePath: cachedPath };
    } catch {}
  }

  if (pendingLightBuilds >= MAX_PENDING_LIGHT_BUILDS) {
    return { ok: false, status: 503, error: 'Preparando otra copia ligera; reintenta en unos segundos.' };
  }
  pendingLightBuilds += 1;
  try {
    return await withLightBuildLock(async () => {
      if (opts.isAborted?.()) return { ok: false, status: 499, error: 'Cancelado.' };
      // Skeptic R8 #1: NEVER trust an unindexed light copy on disk after restart — only reuse if already verified
      // in `verifiedCacheIndex` during this process lifetime; otherwise regenerate cleanly from the verified original!
      if (verifiedCacheIndex.get(fastKey)?.cachePath === path.resolve(cachedPath)) {
        try {
          const cst = await fs.promises.stat(cachedPath);
          if (cst.isFile() && cst.size >= 20_000) return { ok: true, filePath: cachedPath };
        } catch {}
      }

      await fs.promises.mkdir(opts.cacheDir, { recursive: true });
      const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      const immutableSrc = path.join(opts.cacheDir, `.src-${shaKey}-${unique}.mp4`);
      const tmpOut = path.join(opts.cacheDir, `.out-${shaKey}-${unique}.mp4`);

      try {
        // Skeptic R2 #4: copy source to an immutable local snapshot while computing its SHA-256 in streaming mode;
        // abort with 409 if the content changed before/during copy!
        const actualSha = await new Promise<string>((resolve) => {
          const h = crypto.createHash('sha256');
          const rs = fs.createReadStream(opts.sourcePath, { highWaterMark: 1024 * 1024 });
          const ws = fs.createWriteStream(immutableSrc, { mode: 0o600 });
          let done = false;
          const fail = () => {
            if (done) return;
            done = true;
            rs.destroy();
            ws.destroy();
            resolve('');
          };
          rs.on('data', (chunk) => {
            if (opts.isAborted?.()) return fail();
            h.update(chunk);
          });
          rs.on('error', fail);
          ws.on('error', fail);
          ws.on('finish', () => {
            if (done) return;
            done = true;
            resolve(h.digest('hex').toLowerCase());
          });
          rs.pipe(ws);
        });

        if (opts.isAborted?.()) return { ok: false, status: 499, error: 'Cancelado.' };
        if (!actualSha || actualSha !== opts.sourceSha256.trim().toLowerCase()) {
          return { ok: false, status: 409, error: 'El archivo del video cambió mientras se preparaba la copia ligera; recarga la lista.' };
        }

        // Small files (< 18 MB): persist immutable copy directly under the sha-keyed light cache path so Range requests stay consistent
        const snapStat = await fs.promises.stat(immutableSrc);
        if (snapStat.size <= 18 * 1024 * 1024) {
          await fs.promises.rename(immutableSrc, cachedPath);
          registerVerifiedCacheEntry({ id: opts.id, sourcePath: opts.sourcePath, fullSha256: fullSha, kind: 'light', cachePath: cachedPath });
          void pruneColaMediaCache(opts.cacheDir, cachedPath);
          return { ok: true, filePath: cachedPath };
        }

        const ffArgs = [
          '-hide_banner',
          '-nostdin',
          '-y',
          '-threads',
          '2',
          '-protocol_whitelist',
          'file',
          '-f',
          'mov',
          '-i',
          immutableSrc,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-vf',
          "scale='if(gt(iw,ih),-2,720)':'if(gt(iw,ih),720,-2)',scale=trunc(iw/2)*2:trunc(ih/2)*2",
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-profile:v',
          'main',
          '-crf',
          '25',
          '-maxrate',
          '2200k',
          '-bufsize',
          '4400k',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          tmpOut,
        ];
        const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
        const cmd = useTp ? '/usr/sbin/taskpolicy' : opts.ffmpegBin;
        const args = useTp ? ['-c', 'utility', opts.ffmpegBin, ...ffArgs] : ffArgs;

        const ok = await new Promise<boolean>((resolve) => {
          const proc = spawn(cmd, args, {
            stdio: ['ignore', 'ignore', 'ignore'],
            detached: process.platform !== 'win32',
          });
          const killGroup = () => {
            try {
              if (proc.pid && process.platform !== 'win32') process.kill(-proc.pid, 'SIGKILL');
              else proc.kill('SIGKILL');
            } catch {}
          };
          const timer = setTimeout(() => {
            killGroup();
            resolve(false);
          }, 90_000);
          const abortPoll = setInterval(() => {
            if (!opts.isAborted?.()) return;
            killGroup();
            clearTimeout(timer);
            clearInterval(abortPoll);
            resolve(false);
          }, 400);
          proc.on('error', () => {
            clearTimeout(timer);
            clearInterval(abortPoll);
            resolve(false);
          });
          proc.on('close', (code) => {
            clearTimeout(timer);
            clearInterval(abortPoll);
            resolve(code === 0 && !opts.isAborted?.());
          });
        });

        if (ok && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size >= 20_000) {
          await fs.promises.rename(tmpOut, cachedPath);
          registerVerifiedCacheEntry({ id: opts.id, sourcePath: opts.sourcePath, fullSha256: fullSha, kind: 'light', cachePath: cachedPath });
          void pruneColaMediaCache(opts.cacheDir, cachedPath);
          return { ok: true, filePath: cachedPath };
        }
        return { ok: false, status: 500, error: 'No se pudo generar la copia ligera para el teléfono.' };
      } finally {
        try {
          await fs.promises.rm(immutableSrc, { force: true });
        } catch {}
        try {
          await fs.promises.rm(tmpOut, { force: true });
        } catch {}
      }
    });
  } finally {
    pendingLightBuilds = Math.max(0, pendingLightBuilds - 1);
  }
}

// Atomic locked mutation helper using the EXACT same `fcntl.flock` `.lock` + `cambios.jsonl` format as `~/claude/tools/cola-videos`
const PY_MUTATE_COLA = `
import datetime, fcntl, hashlib, json, os, secrets, sys, unicodedata
from zoneinfo import ZoneInfo

payload = json.loads(sys.stdin.read())
cola_dir = payload["colaDir"]
action = payload["action"]
item_id = payload["id"]
datos = os.path.join(cola_dir, "cola.json")
diario = os.path.join(cola_dir, "cambios.jsonl")
lock_file = os.path.join(cola_dir, ".lock")
VALID_NETS = {"rumble", "facebook", "instagram", "tiktok", "youtube"}

def ahora():
    d = datetime.datetime.now(ZoneInfo("America/New_York"))
    return d.strftime("%m/%d/%Y ") + d.strftime("%I:%M %p").lstrip("0")

def ahora_iso():
    return datetime.datetime.now(ZoneInfo("America/New_York")).isoformat(timespec="seconds")

def sha256_file(p):
    h = hashlib.sha256()
    with open(p, "rb") as fp:
        while True:
            chunk = fp.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest().lower()

def same_real_file(a, b):
    if not a or not b:
        return False
    ra = os.path.realpath(str(a))
    rb = os.path.realpath(str(b))
    try:
        if not os.path.samefile(ra, rb):
            return False
    except OSError:
        return False
    return unicodedata.normalize("NFC", ra) == unicodedata.normalize("NFC", rb)

def norm_nets(raw):
    if not isinstance(raw, list):
        return []
    out = []
    for x in raw:
        k = str(x or "").strip().lower()
        if k in VALID_NETS and k not in out:
            out.append(k)
    return out

os.makedirs(cola_dir, exist_ok=True)
with open(lock_file, "a+") as lfp:
    fcntl.flock(lfp.fileno(), fcntl.LOCK_EX)
    try:
        if not os.path.isfile(datos):
            print(json.dumps({"ok": False, "status": 404, "error": "No existe cola.json."}))
            sys.exit(0)
        with open(datos, "r", encoding="utf-8") as fp:
            data = json.load(fp)
        items = data.get("items") or []
        it = next((x for x in items if x.get("id") == item_id), None)
        if not it:
            print(json.dumps({"ok": False, "status": 404, "error": "No existe esa pieza en la cola."}))
            sys.exit(0)

        ts = ahora()
        if action == "approve":
            if str(it.get("status") or "") not in ("pendiente_ok", "cambios"):
                print(json.dumps({"ok": False, "status": 409, "error": f"Estado actual ({it.get('status')}) no admite aprobación."}))
                sys.exit(0)
            expected_ver = str(payload.get("expectedVersion") or "")
            expected_sha = str(payload.get("expectedSha256") or "").lower()
            expected_nets = norm_nets(payload.get("expectedNetworks"))
            if not expected_nets:
                print(json.dumps({"ok": False, "status": 400, "error": "Debes confirmar al menos una red destino autorizada."}))
                sys.exit(0)
            stored_nets = norm_nets(it.get("targetNetworks"))
            if stored_nets and set(expected_nets) != set(stored_nets):
                print(json.dumps({"ok": False, "status": 409, "error": "Las redes destino de la pieza cambiaron; recarga antes de aprobar."}))
                sys.exit(0)
            valid_mp4 = str(payload.get("validatedMp4Path") or "")
            if not valid_mp4 or not os.path.isfile(valid_mp4):
                print(json.dumps({"ok": False, "status": 409, "error": "El archivo de video ya no está disponible para aprobar."}))
                sys.exit(0)
            if not same_real_file(it.get("mp4Path"), valid_mp4):
                print(json.dumps({"ok": False, "status": 409, "error": "El archivo de la pieza cambió en la cola; recarga antes de aprobar."}))
                sys.exit(0)
            cur_ver = str(it.get("version") or "")
            if expected_ver != cur_ver:
                print(json.dumps({"ok": False, "status": 409, "error": f"La versión cambió ({expected_ver} -> {cur_ver}); recarga antes de aprobar."}))
                sys.exit(0)
            cur_sha = sha256_file(valid_mp4)
            if not expected_sha or cur_sha != expected_sha:
                print(json.dumps({"ok": False, "status": 409, "error": "El archivo del video cambió desde que lo viste; recarga y revísalo antes de aprobar."}))
                sys.exit(0)
            resolved_desc = str(payload.get("resolvedDescription") or "").strip()
            expected_desc_sha = str(payload.get("expectedDescriptionSha256") or "").strip().lower()
            if len(resolved_desc) < 10 or not expected_desc_sha:
                print(json.dumps({"ok": False, "status": 400, "error": "No se puede aprobar: falta la descripción final verificada para esta versión."}))
                sys.exit(0)
            stored_desc = str(it.get("description") or "").strip()
            if stored_desc and stored_desc != resolved_desc:
                print(json.dumps({"ok": False, "status": 409, "error": "La descripción cambió desde que la viste; recarga y revísala antes de aprobar."}))
                sys.exit(0)
            raw_assets = it.get("archiveAssets") if isinstance(it.get("archiveAssets"), list) else (it.get("archiveCredits") if isinstance(it.get("archiveCredits"), list) else [])
            norm_assets = []
            for entry in raw_assets:
                if not isinstance(entry, dict):
                    continue
                t = str(entry.get("title") or entry.get("titulo") or "").strip()
                au = str(entry.get("author") or entry.get("autor") or "").strip()
                so = str(entry.get("source") or entry.get("fuente") or "").strip()
                li = str(entry.get("license") or entry.get("licencia") or "").strip()
                fi = str(entry.get("file") or entry.get("archivo") or "").strip()
                if not (t or au or so or li or fi):
                    continue
                norm_assets.append({"title": t, "author": au, "source": so, "license": li, "file": fi})
            fp_obj = {
                "version": cur_ver.strip(),
                "description": resolved_desc,
                "noArchiveAssets": bool(it.get("noArchiveAssets")),
                "archiveAssets": norm_assets,
            }
            cur_desc_sha = hashlib.sha256(json.dumps(fp_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest().lower()
            if cur_desc_sha != expected_desc_sha:
                print(json.dumps({"ok": False, "status": 409, "error": "La descripción o los créditos de archivo cambiaron desde que los viste; recarga y revísalos antes de aprobar."}))
                sys.exit(0)
            it["description"] = resolved_desc
            it["descriptionVersion"] = cur_ver
            it["approvedDescriptionSha256"] = cur_desc_sha
            it["status"] = "aprobado"
            it["approvedId"] = secrets.token_hex(12)
            it["approvedAt"] = ts
            it["approvedVersion"] = cur_ver
            it["approvedFilename"] = str(it.get("filename") or os.path.basename(valid_mp4))
            it["approvedSha256"] = cur_sha
            it["mp4Sha256"] = cur_sha
            it["approvedBy"] = "Raydel (página)"
            it["approvedOrigin"] = "pagina"
            it["approvedQuote"] = "OK desde la página"
            it["approvedNetworks"] = list(expected_nets)
            it["targetNetworks"] = list(expected_nets)
            it["changesNote"] = ""
            it["updatedAt"] = ts
            it["updatedBy"] = "Raydel (página)"
            action_name = "pagina_aprobar"
            detail = f"aprobado ver={cur_ver} sha={cur_sha[:12]} redes={','.join(expected_nets)}"
        elif action == "request_changes":
            cur_status = str(it.get("status") or "")
            if cur_status == "publicado":
                print(json.dumps({"ok": False, "status": 409, "error": "Una pieza ya publicada no se puede devolver a arreglo desde aquí."}))
                sys.exit(0)
            expected_ver = str(payload.get("expectedVersion") or "")
            cur_ver = str(it.get("version") or "")
            if expected_ver != cur_ver:
                print(json.dumps({"ok": False, "status": 409, "error": f"La versión cambió ({expected_ver} -> {cur_ver}); recarga antes de pedir arreglo."}))
                sys.exit(0)
            expected_sha = str(payload.get("expectedSha256") or "").lower()
            valid_mp4 = str(payload.get("validatedMp4Path") or "")
            if valid_mp4 and not same_real_file(it.get("mp4Path"), valid_mp4):
                print(json.dumps({"ok": False, "status": 409, "error": "El archivo de la pieza cambió en la cola; recarga antes de pedir arreglo."}))
                sys.exit(0)
            if expected_sha and valid_mp4 and os.path.isfile(valid_mp4):
                cur_sha = sha256_file(valid_mp4)
                if cur_sha != expected_sha:
                    print(json.dumps({"ok": False, "status": 409, "error": "El archivo del video cambió; recarga antes de pedir arreglo."}))
                    sys.exit(0)
            note = str(payload.get("note") or "").strip()[:800]
            if len(note) < 3:
                print(json.dumps({"ok": False, "status": 400, "error": "Escribe qué arreglo necesitas (mínimo 3 caracteres)."}))
                sys.exit(0)
            if cur_status == "cambios" and str(it.get("changesNote") or "").strip() == note:
                print(json.dumps({"ok": False, "status": 409, "error": "Esa misma nota de arreglo ya estaba registrada."}))
                sys.exit(0)
            it["approvedId"] = None
            it["approvedAt"] = None
            it["approvedVersion"] = None
            it["approvedFilename"] = None
            it["approvedSha256"] = None
            it["approvedBy"] = None
            it["approvedOrigin"] = None
            it["approvedQuote"] = ""
            it["approvedNetworks"] = None
            it["status"] = "cambios"
            it["changesNote"] = note
            it["updatedAt"] = ts
            it["updatedBy"] = "Raydel (página)"
            action_name = "pagina_cambios"
            detail = f"ver={cur_ver} {note[:100]}"
        elif action == "invalidate_approval":
            if str(it.get("status") or "") != "aprobado":
                print(json.dumps({"ok": True, "noop": True}))
                sys.exit(0)
            exp_id = str(payload.get("expectedApprovedId") or "")
            exp_at = str(payload.get("expectedApprovedAt") or "")
            exp_sha = str(payload.get("expectedApprovedSha") or "").lower()
            cur_id = str(it.get("approvedId") or "")
            cur_at = str(it.get("approvedAt") or "")
            cur_app_sha = str(it.get("approvedSha256") or "").lower()
            # Skeptic R3 #2: match unique approvedId + timestamp + sha so a stale read NEVER clobbers a newer approval!
            if (exp_id != cur_id) or (exp_at and cur_at != exp_at) or (exp_sha and cur_app_sha != exp_sha):
                print(json.dumps({"ok": True, "noop": True, "reason": "newer_approval_preserved"}))
                sys.exit(0)
            reason = str(payload.get("reason") or "archivo cambió tras aprobar")[:200]
            it["approvedId"] = None
            it["approvedAt"] = None
            it["approvedVersion"] = None
            it["approvedFilename"] = None
            it["approvedSha256"] = None
            it["approvedBy"] = None
            it["approvedOrigin"] = None
            it["approvedQuote"] = ""
            it["approvedNetworks"] = None
            it["status"] = "pendiente_ok"
            it["updatedAt"] = ts
            it["updatedBy"] = "Verificación automática (página)"
            action_name = "pagina_anular_ok"
            detail = reason
        else:
            print(json.dumps({"ok": False, "status": 400, "error": "Acción inválida."}))
            sys.exit(0)

        data["updatedAt"] = ts
        data["updatedBy"] = it["updatedBy"]
        tmp = f"{datos}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(data, fp, ensure_ascii=False, indent=2)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp, datos)
        with open(diario, "a", encoding="utf-8") as dfp:
            dfp.write(json.dumps({
                "at": ahora_iso(),
                "by": it["updatedBy"],
                "action": action_name,
                "id": item_id,
                "detail": detail,
            }, ensure_ascii=False) + "\\n")
        print(json.dumps({
            "ok": True,
            "id": item_id,
            "title": str(it.get("title") or item_id),
            "docLabel": str(it.get("docLabel") or ""),
            "version": str(it.get("version") or ""),
            "approvedAt": str(it.get("approvedAt") or ""),
            "approvedSha256": str(it.get("approvedSha256") or ""),
            "approvedNetworks": it.get("approvedNetworks") or [],
            "changesNote": str(it.get("changesNote") or ""),
            "status": str(it.get("status") or ""),
        }, ensure_ascii=False))
    finally:
        fcntl.flock(lfp.fileno(), fcntl.LOCK_UN)
`;

function runLockedColaMutation(payload: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    const child = execFile(
      'python3',
      ['-c', PY_MUTATE_COLA],
      { timeout: 25_000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, status: 500, error: 'Error al guardar el cambio en la cola de videos.' });
          return;
        }
        try {
          resolve(JSON.parse(String(stdout || '').trim()));
        } catch {
          resolve({ ok: false, status: 500, error: 'Respuesta inválida al actualizar cola.json.' });
        }
      }
    );
    child.stdin?.end(JSON.stringify(payload));
  });
}

export async function invalidateStaleApprovalInStore(opts: {
  colaDir?: string;
  id: string;
  reason: string;
  expectedApprovedAt?: string;
  expectedApprovedSha?: string;
  expectedApprovedId?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const id = String(opts.id || '').trim();
  if (!id || !COLA_ITEM_ID_RE.test(id)) return { ok: false, error: 'ID inválido' };
  return runLockedColaMutation({
    colaDir: resolveColaVideosDir(opts.colaDir),
    action: 'invalidate_approval',
    id,
    reason: opts.reason,
    expectedApprovedAt: String(opts.expectedApprovedAt || ''),
    expectedApprovedSha: String(opts.expectedApprovedSha || ''),
    expectedApprovedId: String(opts.expectedApprovedId || ''),
  });
}

export function checkColaItemCreditsById(
  idRaw: string,
  opts: { colaDir?: string; allowedRoots: readonly string[] }
):
  | {
      ok: true;
      description: string;
      descriptionPath: string;
      archiveAssets: ColaArchiveAsset[];
      creditsCheck: ColaCreditsCheck;
      creditsFingerprint: string;
    }
  | { ok: false; status: number; error: string; missing?: string[] } {
  const id = String(idRaw || '').trim();
  if (!id || !COLA_ITEM_ID_RE.test(id)) {
    return { ok: false, status: 400, error: 'ID de pieza inválido.' };
  }
  const colaFile = path.join(resolveColaVideosDir(opts.colaDir), 'cola.json');
  if (!fs.existsSync(colaFile)) {
    return { ok: false, status: 404, error: 'No se encontró cola.json.' };
  }
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(colaFile, 'utf8'));
  } catch {
    return { ok: false, status: 500, error: 'No se pudo leer cola.json.' };
  }
  const items = Array.isArray(raw?.items) ? raw.items : [];
  const found = items.find((x: any) => x && String(x.id || '').trim() === id);
  if (!found) {
    return { ok: false, status: 404, error: 'Pieza no encontrada en la cola.' };
  }
  const validMedia = resolveAllowedColaMediaFile(found.mp4Path, opts.allowedRoots);
  const version = String(found.version || '').trim();
  const { description, descriptionPath } = resolveColaDescriptionText(found, validMedia, opts.allowedRoots);
  const archiveAssets = normalizeArchiveAssets(found.archiveAssets ?? found.archiveCredits);
  const noArchiveAssets = Boolean(found.noArchiveAssets);
  const creditsCheck = validateColaDescriptionAndCredits({
    description,
    archiveAssets,
    noArchiveAssets,
    version,
    descriptionVersion: String(found.descriptionVersion || '').trim(),
    archiveAssetsVersion: String(found.archiveAssetsVersion || '').trim(),
  });
  if (!creditsCheck.ok) {
    return {
      ok: false,
      status: 400,
      error: `No se puede aprobar: ${creditsCheck.missing.join(' ')}`,
      missing: creditsCheck.missing,
    };
  }
  return {
    ok: true,
    description,
    descriptionPath,
    archiveAssets,
    creditsCheck,
    creditsFingerprint: computeColaCreditsFingerprint(description, archiveAssets, version, noArchiveAssets),
  };
}

export async function approveColaVideoItem(opts: {
  colaDir?: string;
  allowedRoots: readonly string[];
  id: string;
  expectedVersion: string;
  expectedSha256: string;
  expectedCreditsSha256: string;
  expectedNetworks: readonly string[];
}): Promise<
  | {
      ok: true;
      id: string;
      title: string;
      docLabel: string;
      version: string;
      approvedAt: string;
      approvedSha256: string;
      approvedNetworks: string[];
    }
  | { ok: false; status: number; error: string }
> {
  const id = String(opts.id || '').trim();
  if (!id || !COLA_ITEM_ID_RE.test(id)) {
    return { ok: false, status: 400, error: 'ID de pieza inválido.' };
  }
  const expectedNetworks = normalizeColaNetworks(opts.expectedNetworks);
  if (expectedNetworks.length === 0) {
    return { ok: false, status: 400, error: 'Debes confirmar al menos una red destino autorizada.' };
  }
  const expectedCreditsSha = String(opts.expectedCreditsSha256 || '').trim().toLowerCase();
  if (!expectedCreditsSha) {
    return { ok: false, status: 400, error: 'Falta la huella verificada de descripción y créditos.' };
  }
  const colaDir = resolveColaVideosDir(opts.colaDir);
  const colaFile = path.join(colaDir, 'cola.json');
  const media = resolveColaVideoMediaById(id, { colaFile, allowedRoots: opts.allowedRoots });
  if (media.ok === false) {
    return { ok: false, status: media.status, error: media.error };
  }
  const credits = checkColaItemCreditsById(id, { colaDir, allowedRoots: opts.allowedRoots });
  if (credits.ok === false) {
    return { ok: false, status: credits.status, error: credits.error };
  }
  if (credits.creditsFingerprint !== expectedCreditsSha) {
    return {
      ok: false,
      status: 409,
      error: 'La descripción o los créditos de archivo cambiaron desde que los viste; recarga y revísalos antes de aprobar.',
    };
  }
  return runLockedColaMutation({
    colaDir,
    action: 'approve',
    id,
    expectedVersion: String(opts.expectedVersion || ''),
    expectedSha256: String(opts.expectedSha256 || '').trim().toLowerCase(),
    expectedNetworks,
    validatedMp4Path: media.filePath,
    resolvedDescription: credits.description,
    expectedDescriptionSha256: expectedCreditsSha,
  });
}

export async function requestChangesColaVideoItem(opts: {
  colaDir?: string;
  allowedRoots: readonly string[];
  id: string;
  expectedVersion: string;
  expectedSha256?: string;
  note: string;
}): Promise<
  | { ok: true; id: string; title: string; docLabel: string; changesNote: string; status: string }
  | { ok: false; status: number; error: string }
> {
  const id = String(opts.id || '').trim();
  if (!id || !COLA_ITEM_ID_RE.test(id)) {
    return { ok: false, status: 400, error: 'ID de pieza inválido.' };
  }
  const note = String(opts.note || '').trim();
  if (note.length < 3) {
    return { ok: false, status: 400, error: 'Escribe qué arreglo necesitas (mínimo 3 caracteres).' };
  }
  const colaDir = resolveColaVideosDir(opts.colaDir);
  const colaFile = path.join(colaDir, 'cola.json');
  const media = resolveColaVideoMediaById(id, { colaFile, allowedRoots: opts.allowedRoots });
  return runLockedColaMutation({
    colaDir,
    action: 'request_changes',
    id,
    expectedVersion: String(opts.expectedVersion || ''),
    expectedSha256: String(opts.expectedSha256 || '').trim().toLowerCase(),
    validatedMp4Path: media.ok ? media.filePath : '',
    note: note.slice(0, 800),
  });
}
