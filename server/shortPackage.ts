/**
 * Automated post-render package for vertical shorts (Hoja 2, 12/28/2026).
 *
 * Isolated module: never touches geminiProduction.ts, flowCdpDriver.ts, or viral/trailer recipes,
 * never spends credits, and NEVER publishes or auto-approves anything.
 *
 * Commit 1 scope:
 * - Kill switch (`paquete-cortos-apagado` inside storeRoot).
 * - Content-identity by exact MP4 SHA-256 (replacing a file under the same `vN` expires OK & review).
 * - `look-916` box math with fallback for `hdBadge` matching server.ts:32886–32888.
 * - HD cover extraction (`9:16` + top `3:4` TikTok crop) via AVFoundation (`scripts/extract-last-frame.swift`).
 * - Complete `cola.json` metadata validation + atomic, flock-compatible upsert.
 * - Provenance-based anti-repeat check (`origin: 'new' | 'doc' | 'short'`, voice text, `musicTrackId`).
 * - Idempotent per-network `mark-published` (`rumble`, `facebook`, `instagram`, `tiktok`; never `youtube`).
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasSlogan, repeatedRuns, REPEATED_WORDS } from './shortOriginals';

// ---------------------------------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------------------------------

export const SHORT_PACKAGE_KILL_SWITCH_FILE = 'paquete-cortos-apagado';
export const SHORT_MIN_DURATION_SEC = 62;
export const ALLOWED_PUBLISH_NETWORKS = ['rumble', 'facebook', 'instagram', 'tiktok'] as const;
export const ALL_COLA_NETWORKS = ['rumble', 'youtube', 'facebook', 'instagram', 'tiktok'] as const;
export const CANONICAL_TARGET_ORDER = ['rumble', 'facebook', 'instagram', 'tiktok', 'youtube'] as const;

export type PublishableNetwork = (typeof ALLOWED_PUBLISH_NETWORKS)[number];
export type ColaNetwork = (typeof ALL_COLA_NETWORKS)[number];
export type ShortPieceType = 'viral' | 'trailer' | 'dyk';

/** Minimum cap heights as a fraction of frame height (Raydel, 12/28/2026 11:21 AM). */
export const CAP_H_MIN_FRAC = {
  general: 0.022, // >= 42.2 px @1920, >= 56.3 px @2560
  dykLabel: 0.026, // >= 49.9 px @1920, >= 66.6 px @2560
  coverPoster: 0.042, // >= 80.6 px @1920, >= 107.5 px @2560
} as const;

/** Hard rejection threshold for micro-text (Raydel: "prohibido texto ilegible de 18–30 px"). */
export const MICRO_TEXT_MAX_PX = 30;

export interface PixelBox {
  x: number;
  y: number;
  w: number;
  h: number;
  right: number;
  bottom: number;
}

export interface Look916HdBadge {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Look916Config {
  logoWPct: number;
  logoXPct: number;
  logoYPct: number;
  logoBottomPct?: number;
  hookBannerTopPct?: number;
  logoOpacity?: number;
  captionBottomPct: number;
  captionFontSize?: number;
  captionEmOfHeight?: number;
  /** Optional explicit HD badge geometry if `/api/viral-clips/look-916` starts returning it. */
  hdBadge?: Partial<Look916HdBadge> & { widthPct?: number; xPct?: number; yPct?: number; aspectHW?: number };
  /** Official logo height/width aspect ratio (defaults to 1.0 square globe). */
  logoAspectHW?: number;
  /** Official HD badge height/width aspect ratio (defaults to 103/152 from published 1080×1920). */
  hdBadgeAspectHW?: number;
}

export interface ComputedLook916Boxes {
  outW: number;
  outH: number;
  crop3x4H: number;
  globe: PixelBox;
  hdBadge: PixelBox & { source: 'look-916' | 'fallback' };
  subtitles: {
    marginV: number;
    bottomY: number;
    expectedFontSize: number;
    expectedOutline: number;
    expectedShadow: number;
    expectedCenterY: number;
    expectedTopY: number;
  };
}

export interface ShaValidityResult {
  shaChanged: boolean;
  approvalValid: boolean;
  reviewValid: boolean;
  invalidatedReasons: string[];
}

export interface LastFrameExtractRaw {
  ok: boolean;
  error?: string;
  durationSec?: number;
  extractedAtSec?: number;
  offsetUsedSec?: number;
  width?: number;
  height?: number;
  crop3x4Width?: number;
  crop3x4Height?: number;
  hdRoiHasSignal?: boolean;
  hdRoiGoldFrac?: number;
  hdRoiLumaStd?: number;
}

export type LastFrameExtractorFn = (opts: {
  mp4Path: string;
  out9x16Path: string;
  out3x4Path: string;
  offsetSec: number;
  hdBox: PixelBox;
  /** Normalized fractions of the real frame size so Swift never uses a hardcoded 1080×1920 box. */
  hdBoxNorm: { xFrac: number; yFrac: number; wFrac: number; hFrac: number };
}) => Promise<LastFrameExtractRaw>;

export interface ExtractCoversResult {
  ok: boolean;
  needsHelp: boolean;
  error?: string;
  code?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  crop3x4Width?: number;
  crop3x4Height?: number;
  cover9x16Path?: string;
  cover3x4Path?: string;
  size9x16Bytes?: number;
  size3x4Bytes?: number;
  boxes?: ComputedLook916Boxes;
  hdBadgePresent?: boolean;
}

export interface ShortProvenanceClip {
  clipIndex?: number;
  origin: 'new' | 'doc' | 'short';
  originDocId?: string;
  originClipId?: string;
  sourcePieceId?: string;
  clipAssetId?: string;
  label?: string;
}

export interface ShortProvenanceRecord {
  pieceId: string;
  docId: string;
  clips: ShortProvenanceClip[];
  voiceText: string;
  musicTrackId: string;
  /** Optional documentary references used to check against the source documentary itself. */
  docNarrationTexts?: string[];
  docMusicTrackId?: string;
  docClipIds?: string[];
}

export interface ProvenanceIssue {
  code:
    | 'repeated_doc_clip'
    | 'repeated_short_clip'
    | 'repeated_doc_voice'
    | 'repeated_short_voice'
    | 'forbidden_slogan'
    | 'repeated_doc_music'
    | 'repeated_short_music'
    | 'missing_provenance';
  message: string;
  detail?: string;
}

export interface ProvenanceCheckResult {
  ok: boolean;
  blocked: boolean;
  needsHelp: boolean;
  issues: ProvenanceIssue[];
}

export interface ShortColaMetadataInput {
  docId: string;
  clipId?: string;
  trailerSlot?: number | string;
  mp4Sha256: string;
  rumbleLongVideoId: string;
  youtubeUrl: string;
  copyEn: string;
  hashtags: string[] | string;
  commentEn: string;
  title?: string;
}

export interface ShortColaMetadataValidation {
  ok: boolean;
  missingFields: string[];
  issues: string[];
  normalized: {
    docId: string;
    clipId: string;
    trailerSlot: number | null;
    mp4Sha256: string;
    rumbleLongVideoId: string;
    youtubeUrl: string;
    copyEn: string;
    hashtags: string[];
    commentEn: string;
  };
}

export interface ColaNetworkEntry {
  published: boolean;
  url: string;
  postId?: string;
  at: string;
  mp4Sha256?: string;
}

export interface ColaSyncStatusEntry {
  server4200: boolean;
  colaJson: boolean;
  url: string;
  postId: string;
  mp4Sha256: string;
  updatedAt: string;
}

export interface ColaItem {
  id: string;
  order?: number;
  slotLabel?: string;
  docLabel?: string;
  docId?: string;
  clipId?: string;
  trailerSlot?: number | null;
  pieceType?: string;
  lang?: string;
  title?: string;
  version?: string;
  status: string;
  durationSec?: number | null;
  geminiScore?: string;
  geminiNote?: string;
  mp4Path?: string;
  filename?: string;
  mp4Sha256?: string;
  cover9x16Path?: string;
  cover3x4Path?: string;
  comparisonSheetPath?: string;
  rumbleLongVideoId?: string;
  youtubeUrl?: string;
  copyEn?: string;
  hashtags?: string[];
  commentEn?: string;
  provenance?: {
    clips: ShortProvenanceClip[];
    voiceText: string;
    musicTrackId: string;
  };
  approvedAt?: string | null;
  approvedVersion?: string | null;
  approvedFilename?: string | null;
  approvedSha256?: string | null;
  approvedBy?: string | null;
  approvedQuote?: string;
  approvedNetworks?: string[] | null;
  reviewSha256?: string | null;
  reviewEnqueuedSha256?: string | null;
  targetNetworks?: string[];
  changesNote?: string;
  networks: Record<string, ColaNetworkEntry>;
  publishedSync?: Record<string, ColaSyncStatusEntry>;
  notes?: string;
  updatedAt?: string;
  updatedBy?: string;
  [key: string]: any;
}

export interface ColaStore {
  schemaVersion: number;
  updatedAt: string;
  updatedBy: string;
  items: ColaItem[];
}

export interface UpsertColaInput {
  colaDir?: string;
  id: string;
  actor: string;
  docId: string;
  docLabel?: string;
  slotLabel?: string;
  order?: number;
  pieceType?: ShortPieceType;
  lang?: 'en' | 'es';
  title?: string;
  version?: string;
  status?: 'pendiente_ok' | 'cambios' | 'publicado' | 'en_cola';
  durationSec?: number;
  mp4Path: string;
  mp4Sha256: string;
  cover9x16Path?: string;
  cover3x4Path?: string;
  comparisonSheetPath?: string;
  metadata: ShortColaMetadataInput;
  provenance?: Pick<ShortProvenanceRecord, 'clips' | 'voiceText' | 'musicTrackId'>;
  reviewSha256?: string | null;
  reviewEnqueuedSha256?: string | null;
  targetNetworks?: string[];
  notes?: string;
}

export interface UpsertColaResult {
  ok: boolean;
  created: boolean;
  approvalInvalidated: boolean;
  reviewInvalidated: boolean;
  invalidatedReasons: string[];
  item?: ColaItem;
  error?: string;
  statusCode?: number;
}

export interface MarkPublishedInput {
  colaDir?: string;
  pieceId: string;
  docId?: string;
  clipId?: string;
  network: string;
  publishedUrl?: string;
  publishedPostId?: string;
  mp4Path?: string;
  mp4Sha256?: string;
  actor?: string;
  atMs?: number;
  applyLocalPublishedMark?: (payload: {
    docId: string;
    clipId: string;
    network: PublishableNetwork;
    publishedAt: string;
    atMs: number;
    publishedUrl: string;
    publishedPostId: string;
  }) => Promise<{ ok: boolean; error?: string; publishedNetworks?: string[]; rollback?: () => Promise<void> }>;
  /** Optional explicit flag to allow updating only cola.json without calling :4200. */
  colaOnly?: boolean;
  /** Optional hook to simulate write failure into cola.json in tests. */
  failColaWrite?: boolean;
}

export interface MarkPublishedResult {
  ok: boolean;
  statusCode: number;
  partial?: boolean;
  alreadyComplete?: boolean;
  needsHelp?: boolean;
  error?: string;
  pendingTargets?: Array<'server4200' | 'colaJson'>;
  completedTargets?: Array<'server4200' | 'colaJson'>;
  network?: PublishableNetwork;
  mp4Sha256?: string;
  item?: ColaItem;
}

// ---------------------------------------------------------------------------------------------------
// Small Helpers
// ---------------------------------------------------------------------------------------------------

const SECRET_RE = /ghp_|github_pat_|AIza[0-9A-Za-z_-]{20}|sk-[A-Za-z0-9_-]{16}|trycloudflare\.com|-----BEGIN|(?:bearer\s+\S{12})/i;
const YOUTUBE_MENTION_RE = /(?:youtube\.com|youtu\.be|\byoutube\b|\byt\s+channel\b)/i;
const VALID_SHA256_RE = /^[a-f0-9]{64}$/i;
const RUNTIME_DIR = path.join(os.homedir(), '.huellas-runtime');

function nowNyText(ms = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  const hour = get('hour').replace(/^0/, '') || get('hour');
  return `${get('month')}/${get('day')}/${get('year')} ${hour}:${get('minute')} ${get('dayPeriod').toUpperCase()}`;
}

function nowNyIso(ms = Date.now()): string {
  return new Date(ms).toISOString();
}

function containsSecret(vals: Array<unknown>): boolean {
  return vals.some((v) => v != null && SECRET_RE.test(String(v)));
}

function writeFileAtomic(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, targetPath);
}

function sleepSyncMs(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

/** Exclusive lock with unique token + atomic stale-lock steal (prevents TOCTOU deleting a new owner's lock).
 * NOTE: Python `cola-videos` uses fcntl.flock on `.lock`; this lock coordinates Node callers safely without TOCTOU. */
function withColaLock<T>(colaDir: string, fn: () => T): T {
  fs.mkdirSync(colaDir, { recursive: true });
  const lockDir = path.join(colaDir, '.lock.shortpkg');
  const ownerFile = path.join(lockDir, 'owner');
  const myToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const maxWaitMs = 5000;
  const started = Date.now();
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      try {
        fs.writeFileSync(ownerFile, myToken, 'utf8');
      } catch (writeErr) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {}
        throw writeErr;
      }
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 30_000) {
          // Move stale lock atomically to a unique graveyard name instead of blind rmdirSync
          const staleDir = `${lockDir}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
          fs.renameSync(lockDir, staleDir);
          fs.rmSync(staleDir, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() - started > maxWaitMs) {
        throw new Error('No se pudo tomar el turno de cola.json (ocupado).');
      }
      sleepSyncMs(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const currentOwner = fs.existsSync(ownerFile) ? fs.readFileSync(ownerFile, 'utf8').trim() : '';
      if (currentOwner === myToken) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

export function resolveColaDir(override?: string): string {
  if (override && override.trim()) return override.trim();
  if (process.env.COLA_VIDEOS_DIR && process.env.COLA_VIDEOS_DIR.trim()) {
    return process.env.COLA_VIDEOS_DIR.trim();
  }
  return path.join(os.homedir(), 'Library', 'Application Support', 'HuellasMaster', 'cola-videos');
}

function ensureNetworks(raw: any): Record<string, ColaNetworkEntry> {
  const out: Record<string, ColaNetworkEntry> = {};
  for (const net of ALL_COLA_NETWORKS) {
    const v = raw && typeof raw === 'object' ? raw[net] : null;
    if (v && typeof v === 'object') {
      out[net] = {
        published: Boolean(v.published),
        url: String(v.url || '').trim(),
        ...(v.postId ? { postId: String(v.postId).trim() } : {}),
        at: String(v.at || '').trim(),
        ...(v.mp4Sha256 ? { mp4Sha256: String(v.mp4Sha256).trim().toLowerCase() } : {}),
      };
    } else if (typeof v === 'boolean') {
      out[net] = { published: v, url: '', at: '' };
    } else {
      out[net] = { published: false, url: '', at: '' };
    }
  }
  return out;
}

function readColaUnlocked(colaDir: string): ColaStore {
  const file = path.join(colaDir, 'cola.json');
  if (!fs.existsSync(file)) {
    return { schemaVersion: 1, updatedAt: nowNyText(), updatedBy: 'init', items: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const items = Array.isArray(parsed?.items) ? parsed.items : [];
  for (const it of items) {
    it.networks = ensureNetworks(it.networks);
    if (!Array.isArray(it.targetNetworks) || it.targetNetworks.length === 0) {
      it.targetNetworks = ['rumble'];
    }
  }
  return {
    schemaVersion: Number(parsed?.schemaVersion) || 1,
    updatedAt: String(parsed?.updatedAt || ''),
    updatedBy: String(parsed?.updatedBy || ''),
    items,
  };
}

function writeColaUnlocked(colaDir: string, store: ColaStore, actor: string, action: string, itemId: string, summary: string): void {
  const ts = nowNyText();
  store.updatedAt = ts;
  store.updatedBy = actor;
  const datos = path.join(colaDir, 'cola.json');
  const diario = path.join(colaDir, 'cambios.jsonl');
  writeFileAtomic(datos, JSON.stringify(store, null, 2) + '\n');
  fs.mkdirSync(colaDir, { recursive: true });
  const entry = { at: ts, iso: nowNyIso(), by: actor, action, id: itemId, summary };
  fs.appendFileSync(diario, JSON.stringify(entry) + '\n', 'utf8');
}

function clearApprovalFields(it: ColaItem): void {
  it.approvedAt = null;
  it.approvedVersion = null;
  it.approvedFilename = null;
  it.approvedSha256 = null;
  it.approvedBy = null;
  it.approvedQuote = '';
  it.approvedNetworks = null;
}

function readPngAspectHW(filePath: string, fallback: number): number {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(24);
    try {
      const read = fs.readSync(fd, buf, 0, 24, 0);
      if (read >= 24 && buf.toString('ascii', 1, 4) === 'PNG') {
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        if (w > 0 && h > 0) return h / w;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return fallback;
}

function isBoxInsideFrame(box: PixelBox, frameW: number, frameH: number): boolean {
  return box.x >= 0 && box.y >= 0 && box.w > 0 && box.h > 0 && box.right <= frameW && box.bottom <= frameH;
}

function normalizeHttpUrl(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  } catch {}
  return '';
}

function resolveRepoAsset(...parts: string[]): string {
  const candidates = [path.join(process.cwd(), ...parts)];
  let baseDir = '';
  try {
    baseDir = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
  } catch {}
  if (baseDir) {
    candidates.push(path.resolve(baseDir, '..', ...parts), path.resolve(baseDir, ...parts));
  }
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

function isYoutubeUrl(raw: string): boolean {
  const normalized = normalizeHttpUrl(raw);
  if (!normalized) return false;
  try {
    const host = new URL(normalized).hostname.toLowerCase();
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  } catch {
    return false;
  }
}

function isValidPublishNetwork(raw: string): raw is PublishableNetwork {
  return (ALLOWED_PUBLISH_NETWORKS as readonly string[]).includes(raw);
}

// ---------------------------------------------------------------------------------------------------
// 1. Kill switch & Content-Identity (SHA-256)
// ---------------------------------------------------------------------------------------------------

/** Kill switch: creating `paquete-cortos-apagado` in storeRoot stops post-render packaging safely. */
export function isShortPackageDisabled(storeRoot: string): boolean {
  if (!storeRoot) return false;
  return fs.existsSync(path.join(storeRoot, SHORT_PACKAGE_KILL_SWITCH_FILE));
}

/** Exact SHA-256 hex digest of an MP4 file (streamed so large 4K files stay low-memory). */
export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Evaluates whether prior approval and Gemini review are still valid for `currentSha256`.
 * Replacing the MP4 while keeping the same `vN` or filename invalidates both immediately.
 */
export function evaluateShaValidity(
  record: {
    mp4Sha256?: string | null;
    approvedSha256?: string | null;
    approvedAt?: string | null;
    reviewSha256?: string | null;
  reviewEnqueuedSha256?: string | null;
  },
  currentSha256: string
): ShaValidityResult {
  const current = String(currentSha256 || '').trim().toLowerCase();
  const prevMp4 = String(record.mp4Sha256 || '').trim().toLowerCase();
  const approvedSha = String(record.approvedSha256 || '').trim().toLowerCase();
  const reviewSha = String(record.reviewSha256 || '').trim().toLowerCase();

  const shaChanged = Boolean(prevMp4 && current && prevMp4 !== current);
  const invalidatedReasons: string[] = [];

  let approvalValid = false;
  if (record.approvedAt) {
    if (approvedSha && current && approvedSha === current) {
      approvalValid = true;
    } else if (approvedSha && current && approvedSha !== current) {
      approvalValid = false;
      invalidatedReasons.push('approval_sha_mismatch');
    } else if (!approvedSha && shaChanged) {
      approvalValid = false;
      invalidatedReasons.push('approval_invalidated_by_sha_change');
    } else {
      approvalValid = false;
      invalidatedReasons.push('approval_missing_sha');
    }
  }

  let reviewValid = false;
  if (reviewSha && current) {
    if (reviewSha === current) {
      reviewValid = true;
    } else {
      reviewValid = false;
      invalidatedReasons.push('review_sha_mismatch');
    }
  }

  return { shaChanged, approvalValid, reviewValid, invalidatedReasons };
}

// ---------------------------------------------------------------------------------------------------
// 2. look-916 geometry (globe, HD badge with server.ts:32886–32888 fallback, subtitles)
// ---------------------------------------------------------------------------------------------------

/**
 * Computes exact pixel coordinates for the golden globe, HD badge, and subtitle zone
 * using live `/api/viral-clips/look-916` settings, with the fallback math from
 * `server.ts:32886–32888` when `look.hdBadge` is not yet returned by the endpoint.
 */
export function computeLook916Boxes(look: Look916Config, outW: number, outH: number): ComputedLook916Boxes {
  const safeW = Math.max(1, Math.round(outW));
  const safeH = Math.max(1, Math.round(outH));
  const crop3x4H = Math.min(safeH, Math.max(1, Math.round((safeW * 4) / 3)));

  // Globe (top-left)
  const logoAspectHW = look.logoAspectHW && look.logoAspectHW > 0 ? look.logoAspectHW : 1.0;
  const globeW = Math.max(16, Math.round((safeW * look.logoWPct) / 100));
  const globeH = Math.max(16, Math.round(globeW * logoAspectHW));
  const globeX = Math.max(0, Math.round((safeW * look.logoXPct) / 100));
  const globeY = Math.max(0, Math.round((safeH * look.logoYPct) / 100));

  // HD badge (top-right): prefer explicit look.hdBadge, fallback to server.ts:32886–32888
  const defaultHdFile = resolveRepoAsset('src', 'assets', 'brand', 'hd_badge_9x16.png');
  const hdAspectHW =
    look.hdBadge?.aspectHW && look.hdBadge.aspectHW > 0
      ? look.hdBadge.aspectHW
      : look.hdBadgeAspectHW && look.hdBadgeAspectHW > 0
        ? look.hdBadgeAspectHW
        : readPngAspectHW(defaultHdFile, 103 / 152);

  let hdW: number;
  let hdH: number;
  let hdX: number;
  let hdY: number;
  let hdSource: 'look-916' | 'fallback' = 'fallback';

  if (
    look.hdBadge &&
    Number.isFinite(look.hdBadge.w) &&
    Number(look.hdBadge.w) > 0 &&
    Number.isFinite(look.hdBadge.h) &&
    Number(look.hdBadge.h) > 0 &&
    Number.isFinite(look.hdBadge.x) &&
    Number.isFinite(look.hdBadge.y)
  ) {
    hdW = Math.round(Number(look.hdBadge.w));
    hdH = Math.round(Number(look.hdBadge.h));
    hdX = Math.round(Number(look.hdBadge.x));
    hdY = Math.round(Number(look.hdBadge.y));
    hdSource = 'look-916';
  } else {
    hdW = Math.max(24, 2 * Math.round((safeW * 430) / 3072 / 2));
    hdH = Math.max(16, Math.round(hdW * hdAspectHW));
    hdX = Math.max(0, safeW - Math.round((safeW * look.logoXPct) / 100) - hdW);
    hdY = Math.round((safeH * (look.logoYPct + 1)) / 100);
  }

  // Subtitles baseline from videos-verticales/SKILL.md §2
  const captionBottomPct = Number.isFinite(look.captionBottomPct) ? look.captionBottomPct : 20;
  const marginV = Math.round(safeH * (captionBottomPct / 100));
  const bottomY = safeH - marginV;
  const scaleFrom1080 = safeH / 1920;
  const expectedFontSize = Math.round(122 * scaleFrom1080);
  const expectedOutline = Math.round(11 * scaleFrom1080);
  const expectedShadow = Math.round(6 * scaleFrom1080);
  // Visual cap band measured in VC4/VC9: y=1440..1508 (center 1474) @1080x1920; y=1920..2011 (center 1965) @1440x2560
  const capBandH = Math.round(68 * scaleFrom1080);
  const expectedBottomOffsetFromMarginV = Math.round(28 * scaleFrom1080);
  const visualBottomY = bottomY - expectedBottomOffsetFromMarginV;
  const expectedTopY = visualBottomY - capBandH;
  const expectedCenterY = Math.round((expectedTopY + visualBottomY) / 2);

  return {
    outW: safeW,
    outH: safeH,
    crop3x4H,
    globe: { x: globeX, y: globeY, w: globeW, h: globeH, right: globeX + globeW, bottom: globeY + globeH },
    hdBadge: { x: hdX, y: hdY, w: hdW, h: hdH, right: hdX + hdW, bottom: hdY + hdH, source: hdSource },
    subtitles: {
      marginV,
      bottomY,
      expectedFontSize,
      expectedOutline,
      expectedShadow,
      expectedCenterY,
      expectedTopY,
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// 3. AVFoundation Cover Extraction (`9:16` + top `3:4` TikTok crop)
// ---------------------------------------------------------------------------------------------------

const swiftBinCache = new Map<string, Promise<string | null>>();

/** Lazily compiles `scripts/extract-last-frame.swift` into `~/.huellas-runtime/` with `taskpolicy -b`. */
export function ensureExtractLastFrameBinary(): Promise<string | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  const cached = swiftBinCache.get('extract-last-frame');
  if (cached) return cached;
  const buildPromise = (async () => {
    const source = resolveRepoAsset('scripts', 'extract-last-frame.swift');
    if (!fs.existsSync(source)) return null;
    const src = fs.readFileSync(source, 'utf8');
    const tag = crypto.createHash('sha1').update(src).digest('hex').slice(0, 10);
    const bin = path.join(RUNTIME_DIR, `extract-last-frame-${tag}`);
    if (fs.existsSync(bin)) return bin;
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const tmp = `${bin}.${process.pid}.tmp`;
    const ok = await new Promise<boolean>((resolve) => {
      execFile('/usr/sbin/taskpolicy', ['-b', '/usr/bin/swiftc', '-O', source, '-o', tmp], { timeout: 5 * 60 * 1000 }, (err) => {
        resolve(!err && fs.existsSync(tmp));
      });
    });
    if (!ok) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
      return null;
    }
    fs.renameSync(tmp, bin);
    return bin;
  })();
  swiftBinCache.set('extract-last-frame', buildPromise);
  return buildPromise;
}

export async function runAvFoundationLastFrame(opts: {
  mp4Path: string;
  out9x16Path: string;
  out3x4Path: string;
  offsetSec: number;
  hdBox: PixelBox;
  hdBoxNorm?: { xFrac: number; yFrac: number; wFrac: number; hFrac: number };
}): Promise<LastFrameExtractRaw> {
  const bin = await ensureExtractLastFrameBinary();
  if (!bin) return { ok: false, error: 'avfoundation_binary_unavailable' };
  const boxArgs = opts.hdBoxNorm
    ? [
        `norm:${opts.hdBoxNorm.xFrac.toFixed(6)}`,
        opts.hdBoxNorm.yFrac.toFixed(6),
        opts.hdBoxNorm.wFrac.toFixed(6),
        opts.hdBoxNorm.hFrac.toFixed(6),
      ]
    : [String(opts.hdBox.x), String(opts.hdBox.y), String(opts.hdBox.w), String(opts.hdBox.h)];
  const args = ['-b', bin, opts.mp4Path, opts.out9x16Path, opts.out3x4Path, String(opts.offsetSec), ...boxArgs];
  return new Promise<LastFrameExtractRaw>((resolve) => {
    execFile('/usr/sbin/taskpolicy', args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, error: err.message || 'avfoundation_exec_failed' });
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout || '').trim());
        resolve(parsed as LastFrameExtractRaw);
      } catch {
        resolve({ ok: false, error: 'avfoundation_invalid_json' });
      }
    });
  });
}

/**
 * Extracts `9:16` and top `3:4` covers from `dur - 0.01 s` using AVFoundation (never ffmpeg -ss),
 * checks file sizes > 0, exact dimensions, globe + HD badge containment in both crops, and HD presence.
 */
export async function extractShortCovers(opts: {
  mp4Path: string;
  out9x16Path: string;
  out3x4Path: string;
  look916: Look916Config;
  expectedW?: number;
  expectedH?: number;
  offsetSec?: number;
  /** Optional explicit flag from a caller/test overriding the ROI check. */
  hdBadgePresent?: boolean;
  extractor?: LastFrameExtractorFn;
}): Promise<ExtractCoversResult> {
  if (!opts.mp4Path || !fs.existsSync(opts.mp4Path)) {
    return { ok: false, needsHelp: true, code: 'mp4_not_found', error: 'No existe el video MP4 para extraer portadas.' };
  }
  const refW = opts.expectedW && opts.expectedW > 0 ? opts.expectedW : 1080;
  const refH = opts.expectedH && opts.expectedH > 0 ? opts.expectedH : 1920;
  const refBoxes = computeLook916Boxes(opts.look916, refW, refH);
  const hdBoxNorm = {
    xFrac: refBoxes.hdBadge.x / refW,
    yFrac: refBoxes.hdBadge.y / refH,
    wFrac: refBoxes.hdBadge.w / refW,
    hFrac: refBoxes.hdBadge.h / refH,
  };
  const runExtract = opts.extractor || runAvFoundationLastFrame;

  const raw = await runExtract({
    mp4Path: opts.mp4Path,
    out9x16Path: opts.out9x16Path,
    out3x4Path: opts.out3x4Path,
    offsetSec: typeof opts.offsetSec === 'number' && opts.offsetSec >= 0 ? opts.offsetSec : 0.01,
    hdBox: refBoxes.hdBadge,
    hdBoxNorm,
  });

  if (!raw || raw.ok !== true) {
    return {
      ok: false,
      needsHelp: true,
      code: 'avfoundation_failed',
      error: `Falló la extracción de portada con AVFoundation: ${raw?.error || 'error desconocido'}.`,
    };
  }

  const width = Math.round(Number(raw.width) || 0);
  const height = Math.round(Number(raw.height) || 0);
  const crop3x4Width = Math.round(Number(raw.crop3x4Width) || 0);
  const crop3x4Height = Math.round(Number(raw.crop3x4Height) || 0);
  const expectedCrop3x4H = Math.min(height, Math.round((width * 4) / 3));

  if (width <= 0 || height <= 0 || crop3x4Width !== width || crop3x4Height !== expectedCrop3x4H) {
    return {
      ok: false,
      needsHelp: true,
      code: 'invalid_cover_dimensions',
      error: `Dimensiones de portada inválidas (${width}x${height}, 3:4=${crop3x4Width}x${crop3x4Height}, esperado ${width}x${expectedCrop3x4H}).`,
    };
  }

  if (!fs.existsSync(opts.out9x16Path) || !fs.existsSync(opts.out3x4Path)) {
    return { ok: false, needsHelp: true, code: 'cover_file_missing', error: 'No se escribieron los archivos de portada 9:16 o 3:4.' };
  }

  const size9x16Bytes = fs.statSync(opts.out9x16Path).size;
  const size3x4Bytes = fs.statSync(opts.out3x4Path).size;
  if (size9x16Bytes <= 0 || size3x4Bytes <= 0) {
    return { ok: false, needsHelp: true, code: 'cover_file_empty', error: 'Una de las portadas quedó vacía (0 bytes).' };
  }

  const boxes = computeLook916Boxes(opts.look916, width, height);
  if (!isBoxInsideFrame(boxes.globe, width, height) || !isBoxInsideFrame(boxes.globe, crop3x4Width, crop3x4Height)) {
    return {
      ok: false,
      needsHelp: true,
      code: 'globe_cropped',
      error: 'El globo dorado queda recortado en la portada 9:16 o 3:4.',
      boxes,
    };
  }
  if (!isBoxInsideFrame(boxes.hdBadge, width, height) || !isBoxInsideFrame(boxes.hdBadge, crop3x4Width, crop3x4Height)) {
    return {
      ok: false,
      needsHelp: true,
      code: 'hd_badge_cropped',
      error: 'El sello HD queda recortado en la portada 9:16 o 3:4.',
      boxes,
    };
  }

  const hdBadgePresent =
    typeof opts.hdBadgePresent === 'boolean'
      ? opts.hdBadgePresent
      : typeof raw.hdRoiHasSignal === 'boolean'
        ? raw.hdRoiHasSignal
        : true;
  if (!hdBadgePresent) {
    return {
      ok: false,
      needsHelp: false,
      code: 'missing_hd_badge',
      error: 'La portada final no tiene el sello HD visible arriba a la derecha.',
      durationSec: raw.durationSec,
      width,
      height,
      crop3x4Width,
      crop3x4Height,
      boxes,
      hdBadgePresent: false,
    };
  }

  return {
    ok: true,
    needsHelp: false,
    durationSec: raw.durationSec,
    width,
    height,
    crop3x4Width,
    crop3x4Height,
    cover9x16Path: opts.out9x16Path,
    cover3x4Path: opts.out3x4Path,
    size9x16Bytes,
    size3x4Bytes,
    boxes,
    hdBadgePresent: true,
  };
}

// ---------------------------------------------------------------------------------------------------
// 4. Complete `cola.json` metadata validation & atomic upsert
// ---------------------------------------------------------------------------------------------------

function parseHashtags(raw: string[] | string): string[] {
  const parts = Array.isArray(raw)
    ? raw.map((x) => String(x || '').trim())
    : String(raw || '')
        .split(/[\s,]+/)
        .map((x) => x.trim());
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (!p) continue;
    const tag = p.startsWith('#') ? p : `#${p}`;
    if (!/^#[A-Za-z0-9_]{2,}$/.test(tag)) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/**
 * Validates required `cola.json` metadata fields for every short:
 * `docId`, `clipId`/`trailerSlot`, `mp4Sha256`, `rumbleLongVideoId`, `youtubeUrl`,
 * `copyEn`, exactly 3 hashtags, and `commentEn <= 150` chars with zero YouTube mentions in public copy.
 */
export function validateShortColaMetadata(meta: ShortColaMetadataInput): ShortColaMetadataValidation {
  const docId = String(meta?.docId || '').trim();
  const clipId = String(meta?.clipId || '').trim();
  const trailerSlotNum = meta?.trailerSlot != null && String(meta.trailerSlot).trim() !== '' ? Number(meta.trailerSlot) : NaN;
  const trailerSlot = Number.isInteger(trailerSlotNum) && trailerSlotNum >= 1 && trailerSlotNum <= 9 ? trailerSlotNum : null;
  const mp4Sha256 = String(meta?.mp4Sha256 || '').trim().toLowerCase();
  const rumbleLongVideoId = String(meta?.rumbleLongVideoId || '').trim();
  const youtubeUrl = String(meta?.youtubeUrl || '').trim();
  const copyEn = String(meta?.copyEn || '').trim();
  const hashtags = parseHashtags(meta?.hashtags || []);
  const commentEn = String(meta?.commentEn || '').trim();
  const title = String(meta?.title || '').trim();

  const missingFields: string[] = [];
  const issues: string[] = [];

  if (!docId) missingFields.push('docId');
  if (!clipId && trailerSlot === null) missingFields.push('clipId/trailerSlot');
  if (!VALID_SHA256_RE.test(mp4Sha256)) missingFields.push('mp4Sha256');
  if (!rumbleLongVideoId) missingFields.push('rumbleLongVideoId');
  if (!youtubeUrl) {
    missingFields.push('youtubeUrl');
  } else if (!isYoutubeUrl(youtubeUrl)) {
    issues.push('youtubeUrl debe ser una URL http/https válida de youtube.com o youtu.be.');
  }
  if (!copyEn) missingFields.push('copyEn');
  if (hashtags.length === 0) missingFields.push('hashtags');
  if (!commentEn) missingFields.push('commentEn');

  if (hashtags.length > 0 && hashtags.length !== 3) {
    issues.push(`Se requieren exactamente 3 hashtags (llegaron ${hashtags.length}).`);
  }
  if (commentEn.length > 150) {
    issues.push(`El comentario en inglés supera 150 caracteres (${commentEn.length}).`);
  }
  if (copyEn && YOUTUBE_MENTION_RE.test(copyEn)) {
    issues.push('El texto público (copyEn) menciona YouTube.');
  }
  if (commentEn && YOUTUBE_MENTION_RE.test(commentEn)) {
    issues.push('El comentario en inglés menciona YouTube.');
  }
  if (title && YOUTUBE_MENTION_RE.test(title)) {
    issues.push('El título menciona YouTube.');
  }
  if (containsSecret([docId, clipId, rumbleLongVideoId, youtubeUrl, copyEn, commentEn, title])) {
    issues.push('Se detectó un posible secreto o URL prohibida en los metadatos.');
  }

  return {
    ok: missingFields.length === 0 && issues.length === 0,
    missingFields,
    issues,
    normalized: {
      docId,
      clipId,
      trailerSlot,
      mp4Sha256,
      rumbleLongVideoId,
      youtubeUrl,
      copyEn,
      hashtags,
      commentEn,
    },
  };
}

function normalizeTargetNetworks(raw?: string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return ['rumble', 'facebook', 'instagram', 'tiktok'];
  const lowered = raw.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  const ordered = CANONICAL_TARGET_ORDER.filter((n) => lowered.includes(n));
  return ordered.length > 0 ? ordered : ['rumble'];
}

/**
 * Upserts a short piece in `cola.json` with exact SHA-256 content identity.
 * NEVER sets status to `aprobado`. If `mp4Sha256` changed (even under the same `v3` and filename),
 * any previous approval and review SHA are invalidated immediately and status returns to `pendiente_ok`.
 */
export function upsertColaWithContentIdentity(opts: UpsertColaInput): UpsertColaResult {
  if ((opts as any).status === 'aprobado') {
    return {
      ok: false,
      created: false,
      approvalInvalidated: false,
      reviewInvalidated: false,
      invalidatedReasons: [],
      statusCode: 403,
      error: 'BLOQUEADO (Regla §3): el paquete automático nunca puede marcar una pieza como «aprobado».',
    };
  }
  if (containsSecret([opts.id, opts.title, opts.docLabel, opts.mp4Path, opts.cover9x16Path, opts.cover3x4Path, opts.notes, opts.actor])) {
    return {
      ok: false,
      created: false,
      approvalInvalidated: false,
      reviewInvalidated: false,
      invalidatedReasons: [],
      statusCode: 400,
      error: 'Se detectó un posible secreto o URL prohibida; operación cancelada.',
    };
  }

  const metaCheck = validateShortColaMetadata({ ...opts.metadata, mp4Sha256: opts.mp4Sha256, title: opts.title });
  if (!metaCheck.ok) {
    const details = [
      ...(metaCheck.missingFields.length ? [`faltan: ${metaCheck.missingFields.join(', ')}`] : []),
      ...metaCheck.issues,
    ].join('; ');
    return {
      ok: false,
      created: false,
      approvalInvalidated: false,
      reviewInvalidated: false,
      invalidatedReasons: [],
      statusCode: 400,
      error: `Metadatos incompletos para cola.json (${details}).`,
    };
  }

  const colaDir = resolveColaDir(opts.colaDir);
  const currentSha = opts.mp4Sha256.trim().toLowerCase();
  const filename = path.basename(opts.mp4Path || '');

  return withColaLock(colaDir, () => {
    const store = readColaUnlocked(colaDir);
    let item = store.items.find((x) => x.id === opts.id);
    const created = !item;
    let approvalInvalidated = false;
    let reviewInvalidated = false;
    let invalidatedReasons: string[] = [];

    if (!item) {
      item = {
        id: opts.id,
        order: opts.order != null ? opts.order : store.items.length + 1,
        slotLabel: opts.slotLabel || '',
        docLabel: opts.docLabel || '',
        docId: metaCheck.normalized.docId,
        clipId: metaCheck.normalized.clipId,
        trailerSlot: metaCheck.normalized.trailerSlot,
        pieceType: opts.pieceType || 'viral',
        lang: opts.lang || 'en',
        title: opts.title || opts.id,
        version: opts.version || 'v1',
        status: opts.status || 'pendiente_ok',
        durationSec: opts.durationSec ?? null,
        geminiScore: '',
        geminiNote: '',
        mp4Path: opts.mp4Path,
        filename,
        mp4Sha256: currentSha,
        cover9x16Path: opts.cover9x16Path || '',
        cover3x4Path: opts.cover3x4Path || '',
        ...(opts.comparisonSheetPath ? { comparisonSheetPath: opts.comparisonSheetPath } : {}),
        rumbleLongVideoId: metaCheck.normalized.rumbleLongVideoId,
        youtubeUrl: metaCheck.normalized.youtubeUrl,
        copyEn: metaCheck.normalized.copyEn,
        hashtags: metaCheck.normalized.hashtags,
        commentEn: metaCheck.normalized.commentEn,
        ...(opts.provenance ? { provenance: opts.provenance } : {}),
        approvedAt: null,
        approvedVersion: null,
        approvedFilename: null,
        approvedSha256: null,
        approvedBy: null,
        approvedQuote: '',
        approvedNetworks: null,
        reviewSha256: opts.reviewSha256 ?? null,
        reviewEnqueuedSha256: opts.reviewEnqueuedSha256 ?? null,
        targetNetworks: normalizeTargetNetworks(opts.targetNetworks),
        changesNote: '',
        networks: ensureNetworks(null),
        notes: opts.notes || '',
        updatedAt: nowNyText(),
        updatedBy: opts.actor,
      };
      store.items.push(item);
    } else {
      const shaEval = evaluateShaValidity(item, currentSha);
      invalidatedReasons = shaEval.invalidatedReasons;
      const versionChanged = Boolean(opts.version && item.version && opts.version !== item.version);
      const mp4Changed = shaEval.shaChanged || versionChanged;

      if (opts.order != null) item.order = opts.order;
      if (opts.slotLabel !== undefined) item.slotLabel = opts.slotLabel;
      if (opts.docLabel !== undefined) item.docLabel = opts.docLabel;
      item.docId = metaCheck.normalized.docId;
      item.clipId = metaCheck.normalized.clipId;
      item.trailerSlot = metaCheck.normalized.trailerSlot;
      if (opts.pieceType) item.pieceType = opts.pieceType;
      if (opts.lang) item.lang = opts.lang;
      if (opts.title !== undefined) item.title = opts.title;
      if (opts.version !== undefined) item.version = opts.version;
      if (opts.durationSec !== undefined) item.durationSec = opts.durationSec;
      item.mp4Path = opts.mp4Path;
      item.filename = filename;
      item.mp4Sha256 = currentSha;
      if (opts.cover9x16Path !== undefined) item.cover9x16Path = opts.cover9x16Path;
      if (opts.cover3x4Path !== undefined) item.cover3x4Path = opts.cover3x4Path;
      if (opts.comparisonSheetPath !== undefined) item.comparisonSheetPath = opts.comparisonSheetPath;
      item.rumbleLongVideoId = metaCheck.normalized.rumbleLongVideoId;
      item.youtubeUrl = metaCheck.normalized.youtubeUrl;
      item.copyEn = metaCheck.normalized.copyEn;
      item.hashtags = metaCheck.normalized.hashtags;
      item.commentEn = metaCheck.normalized.commentEn;
      if (opts.provenance) item.provenance = opts.provenance;
      if (opts.targetNetworks) item.targetNetworks = normalizeTargetNetworks(opts.targetNetworks);
      if (opts.notes !== undefined) item.notes = opts.notes;

      // Only clear approval when MP4/version changed or caller explicitly asks for 'cambios' / 'en_cola'.
      // Re-packaging the EXACT same MP4 SHA-256 preserves Raydel's existing OK!
      if (mp4Changed) {
        if (item.approvedAt || item.approvedSha256) {
          approvalInvalidated = true;
        }
        clearApprovalFields(item);
        if (item.reviewSha256 && item.reviewSha256.toLowerCase() !== currentSha) {
          reviewInvalidated = true;
          item.reviewSha256 = null;
        }
        if (item.reviewEnqueuedSha256 && item.reviewEnqueuedSha256.toLowerCase() !== currentSha) {
          item.reviewEnqueuedSha256 = null;
        }
        item.status = opts.status === 'en_cola' ? 'en_cola' : 'pendiente_ok';
      } else if (opts.status === 'cambios' || opts.status === 'en_cola') {
        if (item.approvedAt) approvalInvalidated = true;
        clearApprovalFields(item);
        item.status = opts.status;
      } else if (opts.status === 'pendiente_ok' && item.status !== 'aprobado' && item.status !== 'publicado') {
        item.status = opts.status;
      }

      if (opts.reviewSha256 !== undefined && opts.reviewSha256 !== null) {
        item.reviewSha256 = opts.reviewSha256.toLowerCase();
      }
      if (opts.reviewEnqueuedSha256 !== undefined && opts.reviewEnqueuedSha256 !== null) {
        item.reviewEnqueuedSha256 = opts.reviewEnqueuedSha256.toLowerCase();
      }

      item.updatedAt = nowNyText();
      item.updatedBy = opts.actor;
    }

    const summary =
      `${created ? 'create' : 'update'} sha=${currentSha.slice(0, 12)} status=${item.status}` +
      (approvalInvalidated ? ' [approval_invalidated_sha]' : '') +
      (reviewInvalidated ? ' [review_invalidated_sha]' : '');
    writeColaUnlocked(colaDir, store, opts.actor, 'short_package_upsert', opts.id, summary);

    return {
      ok: true,
      created,
      approvalInvalidated,
      reviewInvalidated,
      invalidatedReasons,
      item,
    };
  });
}

// ---------------------------------------------------------------------------------------------------
// 5. Provenance-based anti-repeat check (independent of file SHA-256)
// ---------------------------------------------------------------------------------------------------

function normId(raw: unknown): string {
  return String(raw || '').trim().toLowerCase();
}

/**
 * Checks clip provenance, voice narration overlap (8+ consecutive words via `shortOriginals.repeatedRuns`),
 * forbidden slogan, and `musicTrackId` against the source documentary and other shorts.
 * Allows a 100% NEW short from the same `docId`.
 */
export function checkShortProvenance(
  input: ShortProvenanceRecord,
  existingRecords: ShortProvenanceRecord[]
): ProvenanceCheckResult {
  const issues: ProvenanceIssue[] = [];
  const docClipSet = new Set((input.docClipIds || []).map(normId).filter(Boolean));
  const ownPieceId = normId(input.pieceId);
  const docMusicId = normId(input.docMusicTrackId);
  const ownMusicId = normId(input.musicTrackId);

  const otherShorts = existingRecords.filter((r) => normId(r.pieceId) !== ownPieceId);
  const priorShortClipIds = new Set<string>();
  const priorShortMusicMap = new Map<string, string>();
  const priorShortVoices: string[] = [];

  for (const other of otherShorts) {
    const om = normId(other.musicTrackId);
    if (om) priorShortMusicMap.set(om, other.pieceId);
    if (other.voiceText && other.voiceText.trim()) priorShortVoices.push(other.voiceText);
    for (const c of other.clips || []) {
      const assetKey = normId(c.clipAssetId);
      if (assetKey) priorShortClipIds.add(assetKey);
    }
  }

  // 5a. Clips provenance
  if (!Array.isArray(input.clips) || input.clips.length === 0) {
    issues.push({
      code: 'missing_provenance',
      message: 'Falta la procedencia de los clips (no se puede comprobar que sean 100 % nuevos).',
    });
  } else {
    input.clips.forEach((clip, idx) => {
      const tag = clip.label || `clip #${clip.clipIndex ?? idx + 1}`;
      if (clip.origin === 'doc' || (clip.originDocId && clip.origin !== 'new') || (clip.originClipId && docClipSet.has(normId(clip.originClipId)))) {
        issues.push({
          code: 'repeated_doc_clip',
          message: `El ${tag} proviene del documental (aunque se haya recortado o recomprimido).`,
          detail: clip.originClipId || clip.originDocId || '',
        });
      } else if (clip.origin === 'short' || (clip.sourcePieceId && normId(clip.sourcePieceId) !== ownPieceId)) {
        issues.push({
          code: 'repeated_short_clip',
          message: `El ${tag} proviene de otro video corto (${clip.sourcePieceId || 'sin id'}).`,
          detail: clip.sourcePieceId || '',
        });
      } else if (clip.clipAssetId && priorShortClipIds.has(normId(clip.clipAssetId))) {
        issues.push({
          code: 'repeated_short_clip',
          message: `El ${tag} reutiliza un clip ya usado en otro corto.`,
          detail: clip.clipAssetId,
        });
      } else if (clip.origin !== 'new') {
        issues.push({
          code: 'missing_provenance',
          message: `El ${tag} no declara procedencia válida ('new' | 'doc' | 'short').`,
        });
      }
    });
  }

  // 5b. Voice text: slogan + 8+ consecutive words against documentary and other shorts
  const voiceText = String(input.voiceText || '').trim();
  if (voiceText) {
    if (hasSlogan(voiceText)) {
      issues.push({
        code: 'forbidden_slogan',
        message: 'La voz narrativa incluye el eslogan del canal o el gancho largo, prohibido en cortos.',
      });
    }
    const docNarrations = (input.docNarrationTexts || []).filter((t) => String(t || '').trim().length > 0);
    if (docNarrations.length > 0) {
      const docHits = repeatedRuns([voiceText], docNarrations, REPEATED_WORDS);
      for (const hit of docHits) {
        issues.push({
          code: 'repeated_doc_voice',
          message: `La voz repite ${REPEATED_WORDS}+ palabras seguidas del documental: «${hit.phrase}».`,
          detail: hit.phrase,
        });
      }
    }
    if (priorShortVoices.length > 0) {
      const shortHits = repeatedRuns([voiceText], priorShortVoices, REPEATED_WORDS);
      for (const hit of shortHits) {
        issues.push({
          code: 'repeated_short_voice',
          message: `La voz repite ${REPEATED_WORDS}+ palabras seguidas de otro corto: «${hit.phrase}».`,
          detail: hit.phrase,
        });
      }
    }
  }

  // 5c. Music track provenance
  if (!ownMusicId) {
    issues.push({
      code: 'missing_provenance',
      message: 'Falta musicTrackId para comprobar que la música es nueva.',
    });
  } else {
    if (docMusicId && ownMusicId === docMusicId) {
      issues.push({
        code: 'repeated_doc_music',
        message: 'La pista de música es la misma del documental.',
        detail: input.musicTrackId,
      });
    }
    const reusedBy = priorShortMusicMap.get(ownMusicId);
    if (reusedBy) {
      issues.push({
        code: 'repeated_short_music',
        message: `La pista de música ya fue usada en otro corto (${reusedBy}).`,
        detail: `${input.musicTrackId} -> ${reusedBy}`,
      });
    }
  }

  const blocked = issues.length > 0;
  return {
    ok: !blocked,
    blocked,
    needsHelp: blocked,
    issues,
  };
}

// ---------------------------------------------------------------------------------------------------
// 6. Idempotent per-network `mark-published` (`rumble`, `facebook`, `instagram`, `tiktok`)
// ---------------------------------------------------------------------------------------------------

/**
 * Resolves a verifiable clipId for a `cola.json` entry without trusting arbitrary caller input:
 * 1) Root `item.clipId`
 * 2) Root `item.trailerSlot` -> `trailer-<N>`
 * 3) `clipId=<id>` embedded in `item.geminiNote` or `item.notes` (legacy entries created before root `clipId`)
 * 4) For `pieceType === 'trailer'`, `trailerSlot=<N>` in notes or `slotLabel` (`T#N`, `Tráiler N`, or pure `N`).
 */
export function resolveColaItemClipId(item: Partial<ColaItem> | null | undefined): string {
  if (!item || typeof item !== 'object') return '';
  const pieceType = String(item.pieceType || '').trim().toLowerCase();
  const isTrailerId = (id: string) => /^trailer-\d+$/.test(id);
  const validClipIdRe = /^[A-Za-z0-9_-]+(?:[.:][A-Za-z0-9_-]+)*$/;
  const compatibleWithType = (id: string): boolean => {
    if (!id || !validClipIdRe.test(id)) return false;
    if (pieceType === 'viral') return !isTrailerId(id);
    if (pieceType === 'trailer') return isTrailerId(id);
    return true;
  };

  const direct = String(item.clipId || '').trim();
  const rootTrailerId =
    item.trailerSlot !== undefined && item.trailerSlot !== null && Number.isInteger(Number(item.trailerSlot)) && Number(item.trailerSlot) >= 1
      ? `trailer-${Number(item.trailerSlot)}`
      : '';
  if (direct && rootTrailerId && direct !== rootTrailerId) return '';
  if (direct) return compatibleWithType(direct) ? direct : '';
  if (rootTrailerId) return compatibleWithType(rootTrailerId) ? rootTrailerId : '';

  // Skeptic R2 #1 & #2: gather ALL legacy identifiers (notes `clipId=`, `trailerSlot=`, and trailer `slotLabel`),
  // strip trailing sentence punctuation (e.g. `clipId=vc-nuevo.`), reject malformed/empty tokens,
  // and require strictly ONE unique compatible identifier across every source.
  const combinedNotes = `${String(item.geminiNote || '')}\n${String(item.notes || '')}`;
  const legacyIds = new Set<string>();
  for (const m of combinedNotes.matchAll(/(?:^|[\s|,;(\[])clipId=([^\s|,;)\]]*)/g)) {
    const cleaned = String(m[1] || '').trim().replace(/[.:!?]+$/, '');
    if (!cleaned || !validClipIdRe.test(cleaned)) return '';
    legacyIds.add(cleaned);
  }

  if (pieceType === 'trailer') {
    for (const m of combinedNotes.matchAll(/(?:^|[\s|,;(\[])trailerSlot=([^\s|,;)\]]*)/g)) {
      const cleaned = String(m[1] || '').trim().replace(/[.:!?]+$/, '');
      if (!/^\d{1,2}$/.test(cleaned)) return '';
      const n = Number(cleaned);
      if (n < 1 || n > 20) return '';
      legacyIds.add(`trailer-${n}`);
    }
    const slotLabel = String(item.slotLabel || '').trim();
    const labelMatch =
      /^T#?(\d{1,2})\b/i.exec(slotLabel) ||
      /\btr[aá]iler\s*#?(\d{1,2})\b/i.exec(slotLabel) ||
      /^(\d{1,2})$/.exec(slotLabel);
    if (labelMatch) {
      const n = Number(labelMatch[1]);
      if (n >= 1 && n <= 20) legacyIds.add(`trailer-${n}`);
    }
  }

  if (legacyIds.size !== 1) return '';
  const only = [...legacyIds][0];
  return compatibleWithType(only) ? only : '';
}

/**
 * Marks a single confirmed network as published across both `:4200` and `cola.json`.
 * - Rejects `youtube` (400) and any unknown network (400).
 * - Requires confirmation proof (`publishedUrl` or `publishedPostId`, 400).
 * - Enforces content-identity: current `mp4Sha256` must match Raydel's approved SHA (409 otherwise).
 * - Idempotent: if interrupted between `:4200` and `cola.json`, retrying completes only what is pending
 *   with zero duplicate network entries.
 */
export async function markShortPublishedIdempotent(opts: MarkPublishedInput): Promise<MarkPublishedResult> {
  const networkRaw = String(opts.network || '').trim().toLowerCase();
  if (networkRaw === 'youtube') {
    return {
      ok: false,
      statusCode: 400,
      error: 'YouTube nunca se marca en /api/short-package/mark-published (solo rumble, facebook, instagram o tiktok).',
    };
  }
  if (!isValidPublishNetwork(networkRaw)) {
    return {
      ok: false,
      statusCode: 400,
      error: `Red no válida «${networkRaw}». Permitidas: ${ALLOWED_PUBLISH_NETWORKS.join(', ')}.`,
    };
  }
  const network: PublishableNetwork = networkRaw;
  const publishedUrl = normalizeHttpUrl(opts.publishedUrl);
  const publishedPostId = String(opts.publishedPostId || '').trim();
  if (!publishedUrl && !publishedPostId) {
    return {
      ok: false,
      statusCode: 400,
      needsHelp: true,
      error: 'Falta confirmación real de publicación: se requiere publishedUrl (http/https) o publishedPostId.',
    };
  }

  let currentSha = String(opts.mp4Sha256 || '').trim().toLowerCase();
  if (!currentSha && opts.mp4Path && fs.existsSync(opts.mp4Path)) {
    currentSha = await computeFileSha256(opts.mp4Path);
  } else if (currentSha && opts.mp4Path && fs.existsSync(opts.mp4Path)) {
    const diskSha = await computeFileSha256(opts.mp4Path);
    if (diskSha !== currentSha) {
      return {
        ok: false,
        statusCode: 409,
        needsHelp: true,
        mp4Sha256: diskSha,
        error: 'El archivo MP4 en disco cambió respecto al SHA-256 enviado; la aprobación previa caduca.',
      };
    }
  }
  if (!VALID_SHA256_RE.test(currentSha)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Falta un mp4Sha256 válido (o un mp4Path existente) para verificar el OK de Raydel.',
    };
  }

  const colaDir = resolveColaDir(opts.colaDir);
  const atMs = Number.isFinite(Number(opts.atMs)) && Number(opts.atMs) > 0 ? Number(opts.atMs) : Date.now();
  const tsText = nowNyText(atMs);
  const actor = opts.actor || 'short-package';

  // Read piece state & verify active approval against exact SHA-256
  const check = withColaLock(colaDir, () => {
    const store = readColaUnlocked(colaDir);
    const item = store.items.find((x) => x.id === opts.pieceId);
    if (!item) return { ok: false as const, statusCode: 404, error: `No existe la pieza «${opts.pieceId}» en cola.json.` };
    const shaEval = evaluateShaValidity(item, currentSha);
    if (shaEval.shaChanged || !shaEval.approvalValid) {
      // NEVER mutate or erase an existing approval/status in cola.json when returning 409 (read-only rejection).
      return {
        ok: false as const,
        statusCode: 409,
        needsHelp: true,
        error: shaEval.shaChanged
          ? 'El archivo MP4 cambió después del OK de Raydel (misma versión, distinto SHA-256). OK y revisión no coinciden.'
          : 'La pieza no tiene un OK vigente de Raydel para este SHA-256.',
        item,
      };
    }

    const expectedDocId = String(item.docId || '').trim();
    const expectedClipId = resolveColaItemClipId(item);
    if (!expectedDocId || !expectedClipId) {
      return {
        ok: false as const,
        statusCode: 409,
        needsHelp: true,
        error: 'La pieza en cola.json no tiene docId/clipId verificables; no se puede marcar como publicada.',
        item,
      };
    }
    const reqDocId = String(opts.docId || '').trim();
    const reqClipId = String(opts.clipId || '').trim();
    if (reqDocId && reqDocId !== expectedDocId) {
      return {
        ok: false as const,
        statusCode: 409,
        needsHelp: true,
        error: 'El docId enviado no coincide con la pieza guardada en cola.json.',
        item,
      };
    }
    if (reqClipId && reqClipId !== expectedClipId) {
      return {
        ok: false as const,
        statusCode: 409,
        needsHelp: true,
        error: 'El clipId enviado no coincide con la pieza guardada en cola.json.',
        item,
      };
    }

    const prevSync = item.publishedSync?.[network];
    const prevNet = item.networks?.[network];
    if (prevNet?.published && prevNet.mp4Sha256 === currentSha) {
      const prevUrl = String(prevNet.url || '').trim();
      const prevPostId = String(prevNet.postId || '').trim();
      const sameUrl = Boolean(prevUrl && publishedUrl && prevUrl === publishedUrl);
      const samePostId = Boolean(prevPostId && publishedPostId && prevPostId === publishedPostId);
      const urlConflict = Boolean(prevUrl && publishedUrl && prevUrl !== publishedUrl);
      const postIdConflict = Boolean(prevPostId && publishedPostId && prevPostId !== publishedPostId);
      // Require at least one matching reference before merging onto an existing published record
      // (blocks e.g. stored {url: A, postId: ''} + incoming {url: '', postId: B}).
      const noMatchingReference = (prevUrl || prevPostId) && !sameUrl && !samePostId;
      if (urlConflict || postIdConflict || noMatchingReference) {
        return {
          ok: false as const,
          statusCode: 409,
          needsHelp: true,
          error: 'Confirmación contradictoria o sin referencia coincidente con la publicación ya registrada para esta red.',
          item,
        };
      }
    }
    const server4200Done = Boolean(
      prevSync?.server4200 &&
        prevSync.mp4Sha256 === currentSha &&
        String(prevSync.url || '') === publishedUrl &&
        String(prevSync.postId || '') === publishedPostId
    );
    const urlMatches = !publishedUrl || prevNet?.url === publishedUrl;
    const postIdMatches = !publishedPostId || prevNet?.postId === publishedPostId;
    const colaJsonDone = Boolean(
      prevNet?.published && prevNet.mp4Sha256 === currentSha && urlMatches && postIdMatches
    );
    return {
      ok: true as const,
      item,
      docId: expectedDocId,
      clipId: expectedClipId,
      server4200Done,
      colaJsonDone,
    };
  });

  if (check.ok === false) {
    return {
      ok: false,
      statusCode: check.statusCode,
      needsHelp: check.needsHelp,
      error: check.error,
      mp4Sha256: currentSha,
      ...(check.item ? { item: check.item } : {}),
    };
  }

  let server4200Done = check.server4200Done;
  let colaJsonDone = check.colaJsonDone;
  const completedTargets: Array<'server4200' | 'colaJson'> = [];
  const pendingTargets: Array<'server4200' | 'colaJson'> = [];
  let serverError = '';
  let colaError = '';

  if (server4200Done && colaJsonDone) {
    return {
      ok: true,
      statusCode: 200,
      alreadyComplete: true,
      network,
      mp4Sha256: currentSha,
      completedTargets: ['server4200', 'colaJson'],
      pendingTargets: [],
      item: check.item,
    };
  }

  // Step 1: :4200 mark (only if not yet synced for this network & SHA)
  let rollbackServer4200: (() => Promise<void>) | undefined;
  if (!server4200Done) {
    if (opts.applyLocalPublishedMark) {
      if (!check.docId || !check.clipId) {
        serverError = 'Faltan docId o clipId para marcar en :4200.';
        pendingTargets.push('server4200');
      } else {
        try {
          const res = await opts.applyLocalPublishedMark({
            docId: check.docId,
            clipId: check.clipId,
            network,
            publishedAt: tsText,
            atMs,
            publishedUrl,
            publishedPostId,
          });
          if (res && res.ok) {
            server4200Done = true;
            rollbackServer4200 = res.rollback;
            completedTargets.push('server4200');
          } else {
            serverError = res?.error || 'Falló el marcado en :4200.';
            pendingTargets.push('server4200');
          }
        } catch (err: any) {
          serverError = err?.message || 'Excepción marcando en :4200.';
          pendingTargets.push('server4200');
        }
      }
    } else if (opts.colaOnly) {
      // Explicit cola-only mode: do NOT persist server4200=true so a later full sync still updates :4200.
      completedTargets.push('server4200');
    } else {
      serverError = 'Falta applyLocalPublishedMark (o colaOnly: true explícito).';
      pendingTargets.push('server4200');
    }
  } else {
    completedTargets.push('server4200');
  }

  // Re-verify MP4 presence AND SHA-256 right before committing cola.json; if it changed or vanished, roll back :4200!
  if (opts.mp4Path) {
    if (!fs.existsSync(opts.mp4Path)) {
      if (rollbackServer4200) await rollbackServer4200().catch(() => {});
      return {
        ok: false,
        statusCode: 409,
        needsHelp: true,
        mp4Sha256: currentSha,
        error: 'El archivo MP4 desapareció durante el marcado; se revirtió la marca local y no se marcó como publicado.',
        item: check.item,
      };
    }
    const postSha = await computeFileSha256(opts.mp4Path);
    if (postSha !== currentSha) {
      if (rollbackServer4200) await rollbackServer4200().catch(() => {});
      return {
        ok: false,
        statusCode: 409,
        needsHelp: true,
        mp4Sha256: postSha,
        error: 'El archivo MP4 cambió durante el marcado; se revirtió la marca local y no se marcó la pieza como publicada.',
        item: check.item,
      };
    }
  }

  // Step 2: cola.json atomic update (re-checks SHA & approval INSIDE the lock; rolls back :4200 if stale)
  let updatedItem: ColaItem | undefined = check.item;
  let staleInLock = false;
  try {
    if (opts.failColaWrite) {
      throw new Error('simulated_cola_write_failure');
    }
    updatedItem = withColaLock(colaDir, () => {
      const store = readColaUnlocked(colaDir);
      const item = store.items.find((x) => x.id === opts.pieceId);
      if (!item) throw new Error(`No existe la pieza «${opts.pieceId}» en cola.json.`);
      const lockShaEval = evaluateShaValidity(item, currentSha);
      if (lockShaEval.shaChanged || !lockShaEval.approvalValid) {
        staleInLock = true;
        throw new Error('La pieza o su aprobación cambió en cola.json durante el marcado.');
      }
      // Skeptic #2: re-resolve and verify docId + clipId INSIDE the write lock so a concurrent note/clipId fix
      // never backfills or marks a stale clipId.
      const lockDocId = String(item.docId || '').trim();
      const lockClipId = resolveColaItemClipId(item);
      if (!lockDocId || !lockClipId || lockDocId !== check.docId || lockClipId !== check.clipId) {
        staleInLock = true;
        throw new Error('El docId o clipId de la pieza cambió en cola.json durante el marcado.');
      }
      // Repeat reference-conflict check INSIDE the lock so two concurrent confirmations (e.g. url A vs postId B)
      // can never silently merge into one record.
      const lockPrevNet = item.networks?.[network];
      if (lockPrevNet?.published && lockPrevNet.mp4Sha256 === currentSha) {
        const lPrevUrl = String(lockPrevNet.url || '').trim();
        const lPrevPostId = String(lockPrevNet.postId || '').trim();
        const lSameUrl = Boolean(lPrevUrl && publishedUrl && lPrevUrl === publishedUrl);
        const lSamePostId = Boolean(lPrevPostId && publishedPostId && lPrevPostId === publishedPostId);
        const lUrlConflict = Boolean(lPrevUrl && publishedUrl && lPrevUrl !== publishedUrl);
        const lPostIdConflict = Boolean(lPrevPostId && publishedPostId && lPrevPostId !== publishedPostId);
        const lNoMatch = (lPrevUrl || lPrevPostId) && !lSameUrl && !lSamePostId;
        if (lUrlConflict || lPostIdConflict || lNoMatch) {
          staleInLock = true;
          throw new Error('Confirmación simultánea contradictoria o sin referencia coincidente para esta red.');
        }
      }
      // Backfill root clipId / trailerSlot only once :4200 has verified & marked that clipId
      if (server4200Done && !item.clipId && check.clipId) {
        const trailerMatch = /^trailer-(\d+)$/.exec(check.clipId);
        if (trailerMatch) {
          if (!item.trailerSlot) item.trailerSlot = Number(trailerMatch[1]);
        } else {
          item.clipId = check.clipId;
        }
      }
      if (!item.publishedSync) item.publishedSync = {};
      const shouldCommitNetworkPublished = server4200Done || Boolean(opts.colaOnly);
      if (!colaJsonDone && shouldCommitNetworkPublished) {
        item.networks = ensureNetworks(item.networks);
        item.networks[network] = {
          published: true,
          url: publishedUrl || item.networks[network].url || '',
          ...(publishedPostId ? { postId: publishedPostId } : item.networks[network].postId ? { postId: item.networks[network].postId } : {}),
          at: tsText,
          mp4Sha256: currentSha,
        };
        colaJsonDone = true;
      }
      item.publishedSync[network] = {
        server4200: server4200Done,
        colaJson: colaJsonDone,
        url: publishedUrl,
        postId: publishedPostId,
        mp4Sha256: currentSha,
        updatedAt: tsText,
      };
      // Only mark overall piece status as publicado when BOTH sides succeeded (or explicit colaOnly completed).
      if (colaJsonDone && (server4200Done || opts.colaOnly)) {
        item.status = 'publicado';
      }
      item.updatedAt = tsText;
      item.updatedBy = actor;
      writeColaUnlocked(
        colaDir,
        store,
        actor,
        'short_package_mark_published',
        opts.pieceId,
        `${network} s4200=${server4200Done ? 'ok' : 'pending'} cola=${colaJsonDone ? 'ok' : 'pending'} sha=${currentSha.slice(0, 12)}`
      );
      return item;
    });
    completedTargets.push('colaJson');
  } catch (err: any) {
    if (staleInLock && rollbackServer4200) {
      await rollbackServer4200().catch(() => {});
      return {
        ok: false,
        statusCode: 409,
        needsHelp: true,
        mp4Sha256: currentSha,
        error: err?.message || 'La pieza cambió en cola.json durante el marcado; se revirtió la marca local.',
        item: check.item,
      };
    }
    colaError = err?.message || 'Falló la escritura en cola.json.';
    pendingTargets.push('colaJson');
  }

  const partial = pendingTargets.length > 0 && completedTargets.length > 0;
  const allOk = pendingTargets.length === 0;
  return {
    ok: allOk,
    statusCode: allOk ? 200 : 500,
    partial,
    needsHelp: !allOk,
    ...(allOk ? {} : { error: [serverError, colaError].filter(Boolean).join(' | ') || 'Guardado parcial.' }),
    completedTargets,
    pendingTargets,
    network,
    mp4Sha256: currentSha,
    item: updatedItem,
  };
}

// ---------------------------------------------------------------------------------------------------
// 7. Measurements, capH minimum rule, and 1-sheet visual comparison against 2 published videos
// ---------------------------------------------------------------------------------------------------

export interface ShortTextBoxSpec {
  kind: 'general' | 'dyk_label' | 'cover_poster';
  text?: string;
  capHPx: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  onCover?: boolean;
}

export interface ShortSubtitleSpec {
  alignment?: number; // Expected: 2 (bottom-center via MarginV), NEVER 5 (\an5\pos)
  assTag?: string; // e.g. "\\an5\\pos(540,1536)"
  fontSize?: number;
  outline?: number;
  shadow?: number;
  centerY?: number;
  marginV?: number;
}

export interface ShortMeasurementInput {
  durationSec: number;
  outW: number;
  outH: number;
  hdBadgePresent?: boolean;
  subtitles?: ShortSubtitleSpec;
  textBoxes?: ShortTextBoxSpec[];
  faceBoxes?: Array<{ x: number; y: number; w: number; h: number; label?: string }>;
  hasStraightShadowEdgeOnLightSky?: boolean;
}

export interface MeasurementIssue {
  code:
    | 'duration_under_62s'
    | 'missing_hd_badge'
    | 'globe_cropped'
    | 'hd_badge_cropped'
    | 'subtitle_alignment_an5'
    | 'subtitle_shifted_down'
    | 'subtitle_too_small'
    | 'subtitle_outline_thin'
    | 'micro_text'
    | 'text_below_cap_h_min'
    | 'text_over_face'
    | 'text_over_globe'
    | 'text_over_hd_badge'
    | 'straight_shadow_edge_light_sky';
  message: string;
  detail?: string;
}

export interface ShortMeasurementResult {
  ok: boolean;
  boxes: ComputedLook916Boxes;
  issues: MeasurementIssue[];
  summary: {
    durationSec: number;
    resolution: string;
    globe: string;
    hdBadge: string;
    subtitles: string;
    minCapHRequiredPx: {
      general: number;
      dykLabel: number;
      coverPoster: number;
    };
  };
}

function boxesOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): boolean {
  if (a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return false;
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * Evaluates the key measurements from Hoja 2 §2 + `videos-verticales/SKILL.md` §2/§3:
 * - Duration >= 62 s.
 * - Globe and HD badge contained cleanly inside `9:16` and top `3:4` crop, HD present.
 * - Subtitles size/border/vertical alignment (rejects `\an5` and dropped centerY).
 * - Minimum `capH` rule (2.2% general, 2.6% DYK body label, 4.2% cover poster title).
 * - Rejects micro-text (<= 30 px), text over faces / globe / HD badge, and straight shadow edge on light sky.
 */
export function evaluateShortMeasurements(spec: ShortMeasurementInput, look916: Look916Config): ShortMeasurementResult {
  const outW = Math.max(1, Math.round(Number(spec.outW) || 1080));
  const outH = Math.max(1, Math.round(Number(spec.outH) || 1920));
  const boxes = computeLook916Boxes(look916, outW, outH);
  const issues: MeasurementIssue[] = [];

  // Duration >= 62 s (TikTok monetization rule)
  if (!Number.isFinite(spec.durationSec) || spec.durationSec < SHORT_MIN_DURATION_SEC) {
    issues.push({
      code: 'duration_under_62s',
      message: `La duración (${Number(spec.durationSec || 0).toFixed(2)} s) es menor al mínimo obligatorio de ${SHORT_MIN_DURATION_SEC} s.`,
    });
  }

  // Globe and HD badge containment in both 9:16 and top 3:4
  if (!isBoxInsideFrame(boxes.globe, outW, outH) || !isBoxInsideFrame(boxes.globe, outW, boxes.crop3x4H)) {
    issues.push({
      code: 'globe_cropped',
      message: 'El globo dorado queda fuera o recortado en 9:16 o en el recorte 3:4.',
    });
  }
  if (!isBoxInsideFrame(boxes.hdBadge, outW, outH) || !isBoxInsideFrame(boxes.hdBadge, outW, boxes.crop3x4H)) {
    issues.push({
      code: 'hd_badge_cropped',
      message: 'El sello HD queda fuera o recortado en 9:16 o en el recorte 3:4.',
    });
  }
  if (spec.hdBadgePresent === false) {
    issues.push({
      code: 'missing_hd_badge',
      message: 'Falta el sello HD arriba a la derecha en la portada final.',
    });
  }

  // Subtitles check (Alignment=2 / MarginV, never \an5 shifted down)
  const subs = spec.subtitles;
  const subTolerancePx = Math.max(24, Math.round(outH * 0.018)); // ~35 px @1920
  if (subs) {
    const tagStr = String(subs.assTag || '');
    if (subs.alignment === 5 || /\\an5\b/i.test(tagStr)) {
      issues.push({
        code: 'subtitle_alignment_an5',
        message: 'Los subtítulos usan alineación \\an5 (los baja y los tapa el texto de TikTok). Usar Alignment=2 y MarginV.',
        detail: tagStr || 'alignment=5',
      });
    }
    if (Number.isFinite(subs.centerY)) {
      const cy = Number(subs.centerY);
      if (cy > boxes.subtitles.expectedCenterY + subTolerancePx) {
        issues.push({
          code: 'subtitle_shifted_down',
          message: `Los subtítulos están demasiado bajos (centro y=${cy}, esperado ~${boxes.subtitles.expectedCenterY} en ${outW}x${outH}).`,
        });
      }
    }
    if (Number.isFinite(subs.fontSize)) {
      const fsPx = Number(subs.fontSize);
      // Allow down to 78% of XL reference so scale=1.0 (93-95 @1080) warns cleanly if far below target
      const minFontSize = Math.round(boxes.subtitles.expectedFontSize * 0.85);
      if (fsPx < minFontSize) {
        issues.push({
          code: 'subtitle_too_small',
          message: `Subtítulos muy pequeños (Fontsize=${fsPx}, referencia ~${boxes.subtitles.expectedFontSize} en ${outW}x${outH}).`,
        });
      }
    }
    if (Number.isFinite(subs.outline)) {
      const olPx = Number(subs.outline);
      const minOutline = Math.max(6, Math.round(boxes.subtitles.expectedOutline * 0.8));
      if (olPx < minOutline) {
        issues.push({
          code: 'subtitle_outline_thin',
          message: `Borde de subtítulos demasiado fino (Outline=${olPx}, referencia ${boxes.subtitles.expectedOutline} en ${outW}x${outH}).`,
        });
      }
    }
  }

  // Minimum capH rules & micro-text / overlap rejection
  const minCapH = {
    general: Math.ceil(outH * CAP_H_MIN_FRAC.general),
    dykLabel: Math.ceil(outH * CAP_H_MIN_FRAC.dykLabel),
    coverPoster: Math.ceil(outH * CAP_H_MIN_FRAC.coverPoster),
  };

  const faceBoxes = Array.isArray(spec.faceBoxes) ? spec.faceBoxes : [];
  for (const tb of spec.textBoxes || []) {
    const capHPx = Number(tb.capHPx);
    const label = tb.text ? `«${tb.text.slice(0, 40)}»` : tb.kind;
    if (Number.isFinite(capHPx) && capHPx > 0 && capHPx <= MICRO_TEXT_MAX_PX) {
      issues.push({
        code: 'micro_text',
        message: `Micro-texto ilegible (${capHPx} px <= ${MICRO_TEXT_MAX_PX} px) en ${label}.`,
        detail: `${capHPx}px`,
      });
    } else if (Number.isFinite(capHPx) && capHPx > 0) {
      const required =
        tb.kind === 'cover_poster' ? minCapH.coverPoster : tb.kind === 'dyk_label' ? minCapH.dykLabel : minCapH.general;
      if (capHPx < required) {
        issues.push({
          code: 'text_below_cap_h_min',
          message: `Texto bajo el mínimo de lectura en ${label}: capH=${capHPx} px (mínimo ${required} px en ${outW}x${outH}).`,
          detail: `${capHPx}<${required}`,
        });
      }
    }

    if (
      Number.isFinite(tb.x) &&
      Number.isFinite(tb.y) &&
      Number.isFinite(tb.w) &&
      Number.isFinite(tb.h) &&
      Number(tb.w) > 0 &&
      Number(tb.h) > 0
    ) {
      const rect = { x: Number(tb.x), y: Number(tb.y), w: Number(tb.w), h: Number(tb.h) };
      if (boxesOverlap(rect, boxes.globe)) {
        issues.push({
          code: 'text_over_globe',
          message: `El texto ${label} tapa o invade el globo dorado.`,
        });
      }
      if (tb.onCover && boxesOverlap(rect, boxes.hdBadge)) {
        issues.push({
          code: 'text_over_hd_badge',
          message: `El texto ${label} tapa o invade el sello HD en la portada.`,
        });
      }
      for (const face of faceBoxes) {
        if (boxesOverlap(rect, face)) {
          issues.push({
            code: 'text_over_face',
            message: `El texto ${label} tapa un rostro${face.label ? ` (${face.label})` : ''}.`,
          });
          break;
        }
      }
    }
  }

  if (spec.hasStraightShadowEdgeOnLightSky) {
    issues.push({
      code: 'straight_shadow_edge_light_sky',
      message: 'Se detectó un borde recto de sombra sobre cielo claro; usar degradado continuo hasta alpha 0.',
    });
  }

  return {
    ok: issues.length === 0,
    boxes,
    issues,
    summary: {
      durationSec: Number(spec.durationSec) || 0,
      resolution: `${outW}x${outH}`,
      globe: `${boxes.globe.w}x${boxes.globe.h} @ (${boxes.globe.x},${boxes.globe.y})`,
      hdBadge: `${boxes.hdBadge.w}x${boxes.hdBadge.h} @ (${boxes.hdBadge.x},${boxes.hdBadge.y}) [${boxes.hdBadge.source}]`,
      subtitles: `Fontsize~${boxes.subtitles.expectedFontSize}, Outline~${boxes.subtitles.expectedOutline}, MarginV=${boxes.subtitles.marginV}, centerY~${boxes.subtitles.expectedCenterY}`,
      minCapHRequiredPx: minCapH,
    },
  };
}

export interface PublishedReference {
  label: string;
  mp4Path: string;
}

export interface ResolveReferencesResult {
  ok: boolean;
  needsHelp: boolean;
  references: PublishedReference[];
  error?: string;
}

const DEFAULT_PUBLISHED_REF_CANDIDATES: Array<{ label: string; folderRe: RegExp; fileRe: RegExp }> = [
  { label: 'Penicilina VC4', folderRe: /penicil/i, fileRe: /(viral.*clip.*0?4|vc\s*0?4)/i },
  { label: 'Louvre VC9', folderRe: /louvre/i, fileRe: /(viral.*clip.*0?9|vc\s*0?9)/i },
  { label: 'Tsunami VC2', folderRe: /tsunami.*2004/i, fileRe: /(viral.*clip.*0?2|vc\s*0?2)/i },
];

/**
 * Finds 2 published reference videos among Penicilina VC4, Louvre VC9, and Tsunami VC2
 * (or uses explicit `referenceVideos` passed by caller/tests).
 */
export function resolvePublishedReferences(opts: {
  videosRoot?: string;
  referenceVideos?: PublishedReference[];
}): ResolveReferencesResult {
  if (Array.isArray(opts.referenceVideos) && opts.referenceVideos.length > 0) {
    const valid = opts.referenceVideos.filter((r) => r && r.mp4Path && fs.existsSync(r.mp4Path));
    if (valid.length < 2) {
      return {
        ok: false,
        needsHelp: true,
        references: valid,
        error: `Faltan los 2 videos publicados de referencia para comparar (solo se encontraron ${valid.length}).`,
      };
    }
    return { ok: true, needsHelp: false, references: valid.slice(0, 2) };
  }

  const root = opts.videosRoot || '';
  if (!root || !fs.existsSync(root)) {
    return {
      ok: false,
      needsHelp: true,
      references: [],
      error: 'No se encontró la carpeta de videos para buscar los 2 publicados de referencia.',
    };
  }

  let folders: string[] = [];
  try {
    folders = fs.readdirSync(root);
  } catch {
    folders = [];
  }

  const found: PublishedReference[] = [];
  for (const cand of DEFAULT_PUBLISHED_REF_CANDIDATES) {
    if (found.length >= 2) break;
    const matchFolder = folders.find((f) => cand.folderRe.test(f));
    if (!matchFolder) continue;
    const vcDir = path.join(root, matchFolder, '07_Viral_Clips');
    if (!fs.existsSync(vcDir)) continue;
    let files: string[] = [];
    try {
      files = fs.readdirSync(vcDir).filter((n) => /\.mp4$/i.test(n) && cand.fileRe.test(n));
    } catch {
      files = [];
    }
    if (files.length === 0) continue;
    // Prefer English master if multiple exist
    files.sort((a, b) => {
      const aEn = /_en_/i.test(a) || /\b(why|the|how|hawaii|drinkable|nobody)\b/i.test(a) ? 0 : 1;
      const bEn = /_en_/i.test(b) || /\b(why|the|how|hawaii|drinkable|nobody)\b/i.test(b) ? 0 : 1;
      return aEn - bEn || a.localeCompare(b);
    });
    found.push({ label: cand.label, mp4Path: path.join(vcDir, files[0]) });
  }

  if (found.length < 2) {
    return {
      ok: false,
      needsHelp: true,
      references: found,
      error: `Faltan los 2 videos publicados de referencia (Penicilina VC4, Louvre VC9 o Tsunami VC2); encontrados: ${found.length}.`,
    };
  }
  return { ok: true, needsHelp: false, references: found.slice(0, 2) };
}

export type ComparisonSheetBuilderFn = (opts: {
  pieceMp4Path: string;
  pieceCoverPath: string;
  references: PublishedReference[];
  outPath: string;
}) => Promise<{ ok: boolean; outPath?: string; sizeBytes?: number; error?: string }>;

/**
 * Builds a single 3×3 comparison sheet (new piece vs 2 published references, at 360 px mobile width
 * per cell: opening ~0.3 s, body ~50%, and final cover) with `taskpolicy -b` and `-threads 2`.
 */
export async function buildComparisonSheet(opts: {
  pieceMp4Path: string;
  pieceCoverPath: string;
  references: PublishedReference[];
  outPath: string;
  ffmpegPath?: string;
  builder?: ComparisonSheetBuilderFn;
}): Promise<{ ok: boolean; needsHelp: boolean; outPath?: string; sizeBytes?: number; error?: string }> {
  if (opts.references.length < 2) {
    return { ok: false, needsHelp: true, error: 'Se necesitan 2 videos publicados de referencia para la lámina comparativa.' };
  }
  if (opts.builder) {
    const res = await opts.builder({
      pieceMp4Path: opts.pieceMp4Path,
      pieceCoverPath: opts.pieceCoverPath,
      references: opts.references.slice(0, 2),
      outPath: opts.outPath,
    });
    if (!res.ok) return { ok: false, needsHelp: true, error: res.error || 'No se pudo generar la lámina comparativa.' };
    return { ok: true, needsHelp: false, outPath: res.outPath || opts.outPath, sizeBytes: res.sizeBytes };
  }

  const ffmpegBin = opts.ffmpegPath || 'ffmpeg';
  const cellW = 360;
  const cellH = 640;
  const dir = path.dirname(opts.outPath);
  const tmpDir = path.join(dir, `.cmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const extractAt = (src: string, outImg: string, atArgs: string[]) =>
    new Promise<boolean>((resolve) => {
      execFile(
        '/usr/sbin/taskpolicy',
        [
          '-b',
          ffmpegBin,
          '-y',
          '-threads',
          '2',
          ...atArgs,
          '-i',
          src,
          '-frames:v',
          '1',
          '-vf',
          `scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2`,
          '-q:v',
          '3',
          outImg,
        ],
        { timeout: 60_000 },
        (err) => resolve(!err && fs.existsSync(outImg) && fs.statSync(outImg).size > 0)
      );
    });

  try {
    const sources = [opts.pieceMp4Path, opts.references[0].mp4Path, opts.references[1].mp4Path];
    const cells: string[] = [];
    for (let r = 0; r < sources.length; r++) {
      const s = sources[r];
      const fOpen = path.join(tmpDir, `r${r}_open.jpg`);
      const fMid = path.join(tmpDir, `r${r}_mid.jpg`);
      const fEnd = path.join(tmpDir, `r${r}_end.jpg`);
      const durSec = await new Promise<number>((resolve) => {
        execFile(
          '/usr/sbin/taskpolicy',
          ['-b', 'ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', s],
          { timeout: 15_000 },
          (err, stdout) => {
            const d = Number(String(stdout || '').trim());
            resolve(!err && Number.isFinite(d) && d > 0 ? d : 0);
          }
        );
      });
      const midSec = durSec > 0.6 ? (durSec * 0.5).toFixed(2) : '0.3';
      const okOpen = await extractAt(s, fOpen, ['-ss', '0.3']);
      const okMid = await extractAt(s, fMid, ['-ss', midSec]);
      const okEnd =
        r === 0 && opts.pieceCoverPath && fs.existsSync(opts.pieceCoverPath)
          ? await extractAt(opts.pieceCoverPath, fEnd, [])
          : await extractAt(s, fEnd, ['-sseof', '-0.15', '-update', '1']);
      if (!okOpen || !okMid || !okEnd) {
        return { ok: false, needsHelp: true, error: `No se pudieron extraer fotogramas de comparación (fila ${r + 1}).` };
      }
      cells.push(fOpen, fMid, fEnd);
    }

    fs.mkdirSync(dir, { recursive: true });
    const inputs = cells.flatMap((c) => ['-i', c]);
    const filter =
      `[0:v][1:v][2:v]hstack=inputs=3[row0];` +
      `[3:v][4:v][5:v]hstack=inputs=3[row1];` +
      `[6:v][7:v][8:v]hstack=inputs=3[row2];` +
      `[row0][row1][row2]vstack=inputs=3[sheet]`;

    const built = await new Promise<boolean>((resolve) => {
      execFile(
        '/usr/sbin/taskpolicy',
        ['-b', ffmpegBin, '-y', '-threads', '2', ...inputs, '-filter_complex', filter, '-map', '[sheet]', '-frames:v', '1', '-q:v', '3', opts.outPath],
        { timeout: 60_000 },
        (err) => resolve(!err && fs.existsSync(opts.outPath) && fs.statSync(opts.outPath).size > 0)
      );
    });
    if (!built) {
      return { ok: false, needsHelp: true, error: 'Falló el armado de la lámina comparativa 3x3.' };
    }
    return { ok: true, needsHelp: false, outPath: opts.outPath, sizeBytes: fs.statSync(opts.outPath).size };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

// ---------------------------------------------------------------------------------------------------
// 8. Automatic `shortReview` enqueue with `reviewSha256` saved in `short-review/`
// ---------------------------------------------------------------------------------------------------

export interface ShortReviewShaRecord {
  pieceId: string;
  kind: 'viral' | 'trailer';
  docId: string;
  /** SHA-256 of the MP4 that was enqueued for review (NOT yet proof of a completed review). */
  reviewEnqueuedSha256: string;
  /** SHA-256 of the MP4 only once Gemini web actually finishes reviewing it. */
  reviewSha256: string | null;
  file: string;
  enqueuedAt: string;
  completedAt?: string;
  position: number;
  already: boolean;
  status: 'enqueued' | 'done' | 'error';
  error?: string;
}

function safePieceSlug(pieceId: string): string {
  return String(pieceId || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96);
}

export function shortReviewShaFile(storeRoot: string, pieceId: string): string {
  return path.join(storeRoot, 'short-review', 'packages', `${safePieceSlug(pieceId)}.json`);
}

export function readShortReviewShaRecord(storeRoot: string, pieceId: string): ShortReviewShaRecord | null {
  try {
    const file = shortReviewShaFile(storeRoot, pieceId);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as ShortReviewShaRecord) : null;
  } catch {
    return null;
  }
}

export function writeShortReviewShaRecord(storeRoot: string, record: ShortReviewShaRecord): string {
  const file = shortReviewShaFile(storeRoot, record.pieceId);
  writeFileAtomic(file, JSON.stringify(record, null, 2) + '\n');
  return file;
}

export interface ShortReviewEnqueuer {
  add: (piece: {
    kind: 'viral' | 'trailer';
    id: string;
    docId: string;
    lang: 'es' | 'en';
    title: string;
    file: string;
    resultFile: string;
    langAsked?: boolean;
  }) => { ok: true; position: number; already: boolean } | { ok: false; status: number; error: string };
}

/**
 * Enqueues the piece into `server/shortReview.ts` (720p automatic light copy, Gemini web only)
 * and persists `reviewSha256` inside `<storeRoot>/short-review/packages/<id>.json`.
 */
export function enqueueShortPackageReview(opts: {
  storeRoot: string;
  pieceId: string;
  kind: 'viral' | 'trailer';
  docId: string;
  lang: 'en' | 'es';
  title: string;
  mp4Path: string;
  mp4Sha256: string;
  resultFile: string;
  shortReview: ShortReviewEnqueuer;
}): { ok: boolean; needsHelp: boolean; record?: ShortReviewShaRecord; recordFile?: string; error?: string } {
  const added = opts.shortReview.add({
    kind: opts.kind,
    id: opts.pieceId,
    docId: opts.docId,
    lang: opts.lang,
    title: opts.title,
    file: opts.mp4Path,
    resultFile: opts.resultFile,
    langAsked: true,
  });

  if (added.ok === false) {
    const errText = added.error || 'No se pudo encolar la revisión en Gemini web.';
    const record: ShortReviewShaRecord = {
      pieceId: opts.pieceId,
      kind: opts.kind,
      docId: opts.docId,
      reviewEnqueuedSha256: opts.mp4Sha256.toLowerCase(),
      reviewSha256: null,
      file: opts.mp4Path,
      enqueuedAt: nowNyText(),
      position: -1,
      already: false,
      status: 'error',
      error: errText,
    };
    const recordFile = writeShortReviewShaRecord(opts.storeRoot, record);
    return { ok: false, needsHelp: true, record, recordFile, error: errText };
  }

  const record: ShortReviewShaRecord = {
    pieceId: opts.pieceId,
    kind: opts.kind,
    docId: opts.docId,
    reviewEnqueuedSha256: opts.mp4Sha256.toLowerCase(),
    reviewSha256: null,
    file: opts.mp4Path,
    enqueuedAt: nowNyText(),
    position: added.position,
    already: added.already,
    status: 'enqueued',
  };
  const recordFile = writeShortReviewShaRecord(opts.storeRoot, record);
  return { ok: true, needsHelp: false, record, recordFile };
}

/** Records `reviewSha256` ONLY after Gemini web actually completes reviewing the exact MP4. */
export function recordShortReviewCompletedSha(opts: {
  storeRoot: string;
  colaDir?: string;
  pieceId: string;
  mp4Sha256: string;
  actor?: string;
}): { ok: boolean; record?: ShortReviewShaRecord } {
  const sha = opts.mp4Sha256.trim().toLowerCase();
  const prev = readShortReviewShaRecord(opts.storeRoot, opts.pieceId);
  if (!prev) return { ok: false };
  if (prev.reviewEnqueuedSha256 && prev.reviewEnqueuedSha256 !== sha) return { ok: false };
  const updated: ShortReviewShaRecord = {
    ...prev,
    reviewSha256: sha,
    completedAt: nowNyText(),
    status: 'done',
  };
  writeShortReviewShaRecord(opts.storeRoot, updated);
  const colaDir = resolveColaDir(opts.colaDir);
  if (fs.existsSync(path.join(colaDir, 'cola.json'))) {
    withColaLock(colaDir, () => {
      const store = readColaUnlocked(colaDir);
      const item = store.items.find((x) => x.id === opts.pieceId);
      if (item && String(item.mp4Sha256 || '').toLowerCase() === sha) {
        item.reviewSha256 = sha;
        item.updatedAt = nowNyText();
        item.updatedBy = opts.actor || 'short-review';
        writeColaUnlocked(colaDir, store, item.updatedBy, 'short_package_review_done', opts.pieceId, `reviewSha=${sha.slice(0, 12)}`);
      }
    });
  }
  return { ok: true, record: updated };
}

// ---------------------------------------------------------------------------------------------------
// 9. Full Package Orchestrator & Status Reader
// ---------------------------------------------------------------------------------------------------

export interface ShortPackageRunInput {
  storeRoot: string;
  colaDir?: string;
  viralDir?: string;
  videosRoot?: string;
  actor: string;
  pieceId: string;
  kind?: 'viral' | 'trailer';
  pieceType?: ShortPieceType;
  lang?: 'en' | 'es';
  title: string;
  version?: string;
  docLabel?: string;
  slotLabel?: string;
  order?: number;
  mp4Path: string;
  coversDir: string;
  look916: Look916Config;
  metadata: Omit<ShortColaMetadataInput, 'mp4Sha256'>;
  provenance: ShortProvenanceRecord;
  existingProvenanceRecords?: ShortProvenanceRecord[];
  measurements?: Omit<ShortMeasurementInput, 'durationSec' | 'outW' | 'outH' | 'hdBadgePresent'>;
  expectedW?: number;
  expectedH?: number;
  hdBadgePresent?: boolean;
  referenceVideos?: PublishedReference[];
  ffmpegPath?: string;
  shortReview?: ShortReviewEnqueuer;
  resultFile?: string;
  extractor?: LastFrameExtractorFn;
  comparisonBuilder?: ComparisonSheetBuilderFn;
  notes?: string;
  targetNetworks?: string[];
}

export interface ShortPackageRunResult {
  ok: boolean;
  statusCode: number;
  skipped?: boolean;
  reason?: string;
  needsHelp: boolean;
  helpReasons: string[];
  mp4Sha256?: string;
  provenance?: ProvenanceCheckResult;
  covers?: ExtractCoversResult;
  measurements?: ShortMeasurementResult;
  cola?: UpsertColaResult;
  comparison?: { ok: boolean; needsHelp: boolean; outPath?: string; sizeBytes?: number; references?: PublishedReference[]; error?: string };
  review?: { ok: boolean; needsHelp: boolean; record?: ShortReviewShaRecord; recordFile?: string; error?: string };
  error?: string;
}

/**
 * Orchestrates the complete Hoja 2 post-render package:
 * 1. Honors hot kill switch (`paquete-cortos-apagado`).
 * 2. Computes exact `mp4Sha256`.
 * 3. Runs provenance anti-repeat check (independent of file SHA).
 * 4. Extracts `9:16` + top `3:4` covers via AVFoundation (`dur - 0.01 s`) and checks HD badge.
 * 5. Evaluates key measurements (`>= 62 s`, globe, HD, subtitles, `capH` minimums, overlaps).
 * 6. Upserts `cola.json` with complete metadata & content identity (never auto-approves).
 * 7. Builds 1 comparison sheet against 2 published videos.
 * 8. Enqueues automatic `shortReview` (`720p`) and saves `reviewSha256`.
 */
export async function runShortPackage(opts: ShortPackageRunInput): Promise<ShortPackageRunResult> {
  if (isShortPackageDisabled(opts.storeRoot)) {
    return {
      ok: true,
      statusCode: 200,
      skipped: true,
      reason: 'interruptor_apagado',
      needsHelp: false,
      helpReasons: [],
    };
  }

  if (!opts.mp4Path || !fs.existsSync(opts.mp4Path)) {
    return {
      ok: false,
      statusCode: 400,
      needsHelp: true,
      helpReasons: ['mp4_not_found'],
      error: 'No existe el archivo MP4 para empaquetar.',
    };
  }

  const helpReasons: string[] = [];
  const mp4Sha256 = await computeFileSha256(opts.mp4Path);

  // Step 3: Provenance anti-repeat check (independent of file SHA)
  const prov = checkShortProvenance(opts.provenance, opts.existingProvenanceRecords || []);
  if (prov.blocked) {
    return {
      ok: false,
      statusCode: 409,
      needsHelp: true,
      helpReasons: prov.issues.map((i) => i.code),
      mp4Sha256,
      provenance: prov,
      error: prov.issues.map((i) => i.message).join(' | '),
    };
  }

  // Step 4: Covers via AVFoundation (`dur - 0.01 s`)
  fs.mkdirSync(opts.coversDir, { recursive: true });
  const slug = safePieceSlug(opts.pieceId);
  const out9x16Path = path.join(opts.coversDir, `${slug}_portada_9x16_hd.jpg`);
  const out3x4Path = path.join(opts.coversDir, `${slug}_portada_3x4_tiktok_hd.jpg`);
  const covers = await extractShortCovers({
    mp4Path: opts.mp4Path,
    out9x16Path,
    out3x4Path,
    look916: opts.look916,
    expectedW: opts.expectedW,
    expectedH: opts.expectedH,
    hdBadgePresent: opts.hdBadgePresent,
    extractor: opts.extractor,
  });
  if (!covers.ok) {
    if (covers.needsHelp) helpReasons.push(covers.code || 'covers_failed');
    return {
      ok: false,
      statusCode: covers.code === 'missing_hd_badge' ? 400 : 500,
      needsHelp: covers.needsHelp,
      helpReasons,
      mp4Sha256,
      provenance: prov,
      covers,
      error: covers.error || 'No se pudieron extraer las portadas HD.',
    };
  }

  // Step 5: Key measurements (`>= 62 s`, globe, HD, subtitles, `capH` minimums, overlaps)
  const durationSec = Number(covers.durationSec) || 0;
  const measurements = evaluateShortMeasurements(
    {
      durationSec,
      outW: covers.width || opts.expectedW || 1080,
      outH: covers.height || opts.expectedH || 1920,
      hdBadgePresent: covers.hdBadgePresent,
      ...(opts.measurements || {}),
    },
    opts.look916
  );
  if (!measurements.ok) {
    return {
      ok: false,
      statusCode: 400,
      needsHelp: false,
      helpReasons: measurements.issues.map((i) => i.code),
      mp4Sha256,
      provenance: prov,
      covers,
      measurements,
      error: measurements.issues.map((i) => i.message).join(' | '),
    };
  }

  // Step 6: Comparison sheet against 2 published videos
  const refs = resolvePublishedReferences({ videosRoot: opts.videosRoot, referenceVideos: opts.referenceVideos });
  let comparison: ShortPackageRunResult['comparison'];
  if (!refs.ok) {
    helpReasons.push('missing_published_references');
    comparison = { ok: false, needsHelp: true, references: refs.references, error: refs.error };
  } else {
    const sheetPath = path.join(opts.coversDir, `${slug}_comparacion_2pub.jpg`);
    const built = await buildComparisonSheet({
      pieceMp4Path: opts.mp4Path,
      pieceCoverPath: out9x16Path,
      references: refs.references,
      outPath: sheetPath,
      ffmpegPath: opts.ffmpegPath,
      builder: opts.comparisonBuilder,
    });
    if (!built.ok) helpReasons.push('comparison_sheet_failed');
    comparison = { ...built, references: refs.references };
  }

  // Step 7: Enqueue automatic shortReview & save reviewSha256
  let review: ShortPackageRunResult['review'];
  if (opts.shortReview) {
    const defaultResultFile =
      opts.resultFile ||
      path.join(opts.viralDir || opts.storeRoot, 'revisiones', `${opts.kind || 'viral'}-${safePieceSlug(opts.pieceId)}.json`);
    review = enqueueShortPackageReview({
      storeRoot: opts.storeRoot,
      pieceId: opts.pieceId,
      kind: opts.kind || 'viral',
      docId: opts.metadata.docId,
      lang: opts.lang || 'en',
      title: opts.title,
      mp4Path: opts.mp4Path,
      mp4Sha256,
      resultFile: defaultResultFile,
      shortReview: opts.shortReview,
    });
    if (!review.ok) helpReasons.push('short_review_enqueue_failed');
  }

  // Step 8: Upsert cola.json with complete metadata & content identity (never auto-approves!)
  const cola = upsertColaWithContentIdentity({
    colaDir: opts.colaDir,
    id: opts.pieceId,
    actor: opts.actor,
    docId: opts.metadata.docId,
    docLabel: opts.docLabel,
    slotLabel: opts.slotLabel,
    order: opts.order,
    pieceType: opts.pieceType || (opts.kind === 'trailer' ? 'trailer' : 'viral'),
    lang: opts.lang || 'en',
    title: opts.title,
    version: opts.version || 'v1',
    status: 'pendiente_ok',
    durationSec,
    mp4Path: opts.mp4Path,
    mp4Sha256,
    cover9x16Path: out9x16Path,
    cover3x4Path: out3x4Path,
    comparisonSheetPath: comparison?.ok ? comparison.outPath : undefined,
    metadata: { ...opts.metadata, mp4Sha256, title: opts.title },
    provenance: {
      clips: opts.provenance.clips,
      voiceText: opts.provenance.voiceText,
      musicTrackId: opts.provenance.musicTrackId,
    },
    // Do NOT set reviewSha256 yet: shortReview only enqueued the job. reviewSha256 is written upon completion.
    reviewSha256: null,
    reviewEnqueuedSha256: review?.ok ? mp4Sha256 : null,
    targetNetworks: opts.targetNetworks,
    notes: opts.notes,
  });

  if (!cola.ok) {
    return {
      ok: false,
      statusCode: cola.statusCode || 400,
      needsHelp: true,
      helpReasons: [...helpReasons, 'cola_upsert_failed'],
      mp4Sha256,
      provenance: prov,
      covers,
      measurements,
      comparison,
      review,
      cola,
      error: cola.error,
    };
  }

  const needsHelp = helpReasons.length > 0;
  return {
    ok: !needsHelp,
    statusCode: needsHelp ? 207 : 200,
    needsHelp,
    helpReasons,
    mp4Sha256,
    provenance: prov,
    covers,
    measurements,
    cola,
    comparison,
    review,
  };
}

export function getShortPackageStatus(opts: { storeRoot: string; colaDir?: string; pieceId?: string }) {
  const disabled = isShortPackageDisabled(opts.storeRoot);
  if (!opts.pieceId) {
    return { ok: true, disabled, killSwitchFile: path.join(opts.storeRoot, SHORT_PACKAGE_KILL_SWITCH_FILE) };
  }
  const colaDir = resolveColaDir(opts.colaDir);
  const item = withColaLock(colaDir, () => readColaUnlocked(colaDir).items.find((x) => x.id === opts.pieceId) || null);
  const reviewRecord = readShortReviewShaRecord(opts.storeRoot, opts.pieceId);
  const shaValidity = item && item.mp4Sha256 ? evaluateShaValidity(item, item.mp4Sha256) : null;
  return {
    ok: true,
    disabled,
    killSwitchFile: path.join(opts.storeRoot, SHORT_PACKAGE_KILL_SWITCH_FILE),
    pieceId: opts.pieceId,
    item,
    reviewRecord,
    shaValidity,
  };
}
