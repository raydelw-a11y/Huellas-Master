/**
 * Adapter for the shared video queue (`~/Library/Application Support/HuellasMaster/cola-videos/cola.json`)
 * used by `~/claude/tools/cola-videos` and the Antigravity sidecar panel (`huellas-cola`).
 *
 * Single source of truth:
 * - Reads directly from `cola.json` and merges live in-progress / queued jobs in memory.
 * - Computes & caches real MP4 SHA-256 by `(path, size, mtimeMs)` so approval is bound to exact content
 *   and automatically invalidated (`por_aprobar`) if the file or version changes.
 * - Writes (`approveColaVideoItem` / `requestChangesColaVideoItem`) acquire the exact same exclusive
 *   `fcntl.flock` on `.lock` as `~/claude/tools/cola-videos` and append to `cambios.jsonl`.
 * - Generates/reuses 720p faststart light copies under `taskpolicy -c utility` (1 ffmpeg at a time)
 *   for smooth playback on mobile phones.
 */
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

// Memoized SHA-256 cache keyed by (realPath, size, mtimeMs) to avoid re-hashing large videos on every 8 s poll
const shaCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

export function computeFileSha256Cached(realFilePath: string): string {
  try {
    const st = fs.statSync(realFilePath);
    if (!st.isFile()) return '';
    const cached = shaCache.get(realFilePath);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.sha256;
    }
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(realFilePath, 'r');
    try {
      const buf = Buffer.alloc(1024 * 1024);
      let pos = 0;
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (n <= 0) break;
        h.update(n === buf.length ? buf : buf.subarray(0, n));
        pos += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    const digest = h.digest('hex').toLowerCase();
    if (shaCache.size > 400) shaCache.clear();
    shaCache.set(realFilePath, { size: st.size, mtimeMs: st.mtimeMs, sha256: digest });
    return digest;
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

export function readColaVideosSnapshot(opts: {
  colaFile?: string;
  allowedRoots: readonly string[];
  liveJobs?: readonly LiveQueueJobHint[];
}): ColaVideosSnapshot {
  const filePath = opts.colaFile || resolveColaVideosFile();
  let sourceExists = false;
  let updatedAt = '';
  let updatedBy = '';
  const items: ColaViewItem[] = [];
  const seenIds = new Set<string>();

  if (fs.existsSync(filePath)) {
    sourceExists = true;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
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

          const targetNetworks: ColaNetworkKey[] = Array.isArray(it.targetNetworks)
            ? it.targetNetworks
                .map((x: any) => String(x || '').trim().toLowerCase())
                .filter((x: string): x is ColaNetworkKey => (COLA_NETWORK_KEYS as readonly string[]).includes(x))
            : [];

          const validMedia = resolveAllowedColaMediaFile(it.mp4Path, opts.allowedRoots);
          const hasVideo = Boolean(validMedia);
          const videoSha256 = validMedia ? computeFileSha256Cached(validMedia) : '';
          const version = String(it.version || '').trim();
          const filename = String(it.filename || '').trim();

          // Automatic approval invalidation if file sha256, version, or filename changed after approval
          let viewStatus = mapColaRawStatus(it.status);
          let approvalInvalidated = false;
          if (viewStatus === 'aprobado') {
            const approvedSha = String(it.approvedSha256 || '').trim().toLowerCase();
            const approvedVer = String(it.approvedVersion || '').trim();
            const approvedFile = String(it.approvedFilename || '').trim();
            const shaMismatch = Boolean(approvedSha && videoSha256 && approvedSha !== videoSha256);
            const verMismatch = Boolean(approvedVer && version && approvedVer !== version);
            const fileMismatch = Boolean(approvedFile && filename && approvedFile !== filename);
            if (shaMismatch || verMismatch || fileMismatch) {
              viewStatus = 'por_aprobar';
              approvalInvalidated = true;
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
            rawStatus: String(it.status || '').trim(),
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
            videoUrl: hasVideo ? `/api/cola-videos/media/${encId}` : '',
            lightVideoUrl: hasVideo ? `/api/cola-videos/media/${encId}?light=1` : '',
            videoSha256,
            filename,
            targetNetworks,
            networks: nets,
          });
        }
      }
    } catch {}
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

// Serialized 1-at-a-time light copy builder for smooth mobile streaming (720p, ~2 Mbps, +faststart)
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

export async function ensureColaLightVideo(opts: {
  sourcePath: string;
  cacheDir: string;
  ffmpegBin: string;
}): Promise<string> {
  const srcStat = fs.statSync(opts.sourcePath);
  // Small files (< 18 MB) already stream instantaneously on phones without re-encoding
  if (srcStat.size <= 18 * 1024 * 1024) return opts.sourcePath;

  // Reuse an existing sibling `*_ligero.mp4` if it is at least as new as the source
  const siblingLight = opts.sourcePath.replace(/\.mp4$/i, '_ligero.mp4');
  try {
    const lst = fs.lstatSync(siblingLight);
    if (lst.isFile() && !lst.isSymbolicLink() && lst.size >= 20_000 && lst.mtimeMs >= srcStat.mtimeMs) {
      return siblingLight;
    }
  } catch {}

  const key = crypto
    .createHash('sha1')
    .update(`${opts.sourcePath}|${srcStat.size}|${Math.round(srcStat.mtimeMs)}`)
    .digest('hex')
    .slice(0, 16);
  const cachedPath = path.join(opts.cacheDir, `cola-light-${key}.mp4`);
  try {
    const cst = fs.statSync(cachedPath);
    if (cst.isFile() && cst.size >= 20_000) return cachedPath;
  } catch {}

  return withLightBuildLock(async () => {
    try {
      const cst = fs.statSync(cachedPath);
      if (cst.isFile() && cst.size >= 20_000) return cachedPath;
    } catch {}
    fs.mkdirSync(opts.cacheDir, { recursive: true });
    const tmpOut = `${cachedPath}.${process.pid}.${Date.now()}.tmp.mp4`;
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
      opts.sourcePath,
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
      const proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'ignore'] });
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        resolve(false);
      }, 90_000);
      proc.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });

    if (ok && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size >= 20_000) {
      fs.renameSync(tmpOut, cachedPath);
      return cachedPath;
    }
    try {
      fs.rmSync(tmpOut, { force: true });
    } catch {}
    return opts.sourcePath;
  });
}

// Atomic locked mutation helper using the EXACT same `fcntl.flock` `.lock` + `cambios.jsonl` format as `~/claude/tools/cola-videos`
const PY_MUTATE_COLA = `
import datetime, fcntl, hashlib, json, os, sys
from zoneinfo import ZoneInfo

payload = json.loads(sys.stdin.read())
cola_dir = payload["colaDir"]
action = payload["action"]
item_id = payload["id"]
datos = os.path.join(cola_dir, "cola.json")
diario = os.path.join(cola_dir, "cambios.jsonl")
lock_file = os.path.join(cola_dir, ".lock")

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
            expected_ver = str(payload.get("expectedVersion") or "")
            expected_sha = str(payload.get("expectedSha256") or "").lower()
            valid_mp4 = str(payload.get("validatedMp4Path") or "")
            if not valid_mp4 or not os.path.isfile(valid_mp4):
                print(json.dumps({"ok": False, "status": 409, "error": "El archivo de video ya no está disponible para aprobar."}))
                sys.exit(0)
            if os.path.realpath(str(it.get("mp4Path") or "")) != os.path.realpath(valid_mp4):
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
            target_nets = it.get("targetNetworks")
            if not isinstance(target_nets, list) or not target_nets:
                target_nets = ["rumble", "facebook", "instagram", "tiktok", "youtube"]
            it["status"] = "aprobado"
            it["approvedAt"] = ts
            it["approvedVersion"] = cur_ver
            it["approvedFilename"] = str(it.get("filename") or os.path.basename(valid_mp4))
            it["approvedSha256"] = cur_sha
            it["mp4Sha256"] = cur_sha
            it["approvedBy"] = "Raydel (página)"
            it["approvedOrigin"] = "pagina"
            it["approvedQuote"] = "OK desde la página"
            it["approvedNetworks"] = list(target_nets)
            it["changesNote"] = ""
            it["updatedAt"] = ts
            it["updatedBy"] = "Raydel (página)"
            action_name = "pagina_aprobar"
            detail = f"aprobado ver={cur_ver} sha={cur_sha[:12]} redes={','.join(target_nets)}"
        elif action == "request_changes":
            note = str(payload.get("note") or "").strip()[:800]
            if len(note) < 3:
                print(json.dumps({"ok": False, "status": 400, "error": "Escribe qué arreglo necesitas (mínimo 3 caracteres)."}))
                sys.exit(0)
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
            detail = note[:120]
        else:
            print(json.dumps({"ok": False, "status": 400, "error": "Acción inválida."}))
            sys.exit(0)

        data["updatedAt"] = ts
        data["updatedBy"] = "Raydel (página)"
        tmp = f"{datos}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(data, fp, ensure_ascii=False, indent=2)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp, datos)
        with open(diario, "a", encoding="utf-8") as dfp:
            dfp.write(json.dumps({
                "at": ahora_iso(),
                "by": "Raydel (página)",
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

export async function approveColaVideoItem(opts: {
  colaDir?: string;
  allowedRoots: readonly string[];
  id: string;
  expectedVersion: string;
  expectedSha256: string;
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
  const colaDir = resolveColaVideosDir(opts.colaDir);
  const colaFile = path.join(colaDir, 'cola.json');
  const media = resolveColaVideoMediaById(id, { colaFile, allowedRoots: opts.allowedRoots });
  if (media.ok === false) {
    return { ok: false, status: media.status, error: media.error };
  }
  return runLockedColaMutation({
    colaDir,
    action: 'approve',
    id,
    expectedVersion: String(opts.expectedVersion || ''),
    expectedSha256: String(opts.expectedSha256 || '').trim().toLowerCase(),
    validatedMp4Path: media.filePath,
  });
}

export async function requestChangesColaVideoItem(opts: {
  colaDir?: string;
  id: string;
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
  return runLockedColaMutation({
    colaDir: resolveColaVideosDir(opts.colaDir),
    action: 'request_changes',
    id,
    note: note.slice(0, 800),
  });
}
