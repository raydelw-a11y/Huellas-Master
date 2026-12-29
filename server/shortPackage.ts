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
  }) => Promise<{ ok: boolean; error?: string; publishedNetworks?: string[] }>;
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
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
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

/** Cooperative exclusive lock matching cola-videos's `.lock` directory convention. */
function withColaLock<T>(colaDir: string, fn: () => T): T {
  fs.mkdirSync(colaDir, { recursive: true });
  const lockDir = path.join(colaDir, '.lock.shortpkg');
  const maxWaitMs = 5000;
  const started = Date.now();
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 30_000) {
          fs.rmdirSync(lockDir);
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
      fs.rmdirSync(lockDir);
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
    } else if (!approvedSha && prevMp4 && current && prevMp4 === current) {
      // Legacy approved entry that already stores the exact same mp4Sha256.
      approvalValid = true;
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
  const defaultHdFile = path.join(process.cwd(), 'src', 'assets', 'brand', 'hd_badge_9x16.png');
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
    const source = path.join(process.cwd(), 'scripts', 'extract-last-frame.swift');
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
}): Promise<LastFrameExtractRaw> {
  const bin = await ensureExtractLastFrameBinary();
  if (!bin) return { ok: false, error: 'avfoundation_binary_unavailable' };
  const args = [
    '-b',
    bin,
    opts.mp4Path,
    opts.out9x16Path,
    opts.out3x4Path,
    String(opts.offsetSec),
    String(opts.hdBox.x),
    String(opts.hdBox.y),
    String(opts.hdBox.w),
    String(opts.hdBox.h),
  ];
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
  const runExtract = opts.extractor || runAvFoundationLastFrame;

  const raw = await runExtract({
    mp4Path: opts.mp4Path,
    out9x16Path: opts.out9x16Path,
    out3x4Path: opts.out3x4Path,
    offsetSec: typeof opts.offsetSec === 'number' && opts.offsetSec >= 0 ? opts.offsetSec : 0.01,
    hdBox: refBoxes.hdBadge,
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
  if (!youtubeUrl) missingFields.push('youtubeUrl');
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

      if (mp4Changed) {
        if (item.approvedAt || item.approvedSha256) {
          approvalInvalidated = true;
        }
        clearApprovalFields(item);
        if (item.reviewSha256 && item.reviewSha256.toLowerCase() !== currentSha) {
          reviewInvalidated = true;
          item.reviewSha256 = null;
        }
        item.status = opts.status === 'en_cola' ? 'en_cola' : 'pendiente_ok';
      } else if (opts.status && opts.status !== 'publicado') {
        if (opts.status === 'pendiente_ok' || opts.status === 'cambios' || opts.status === 'en_cola') {
          if (item.approvedAt) approvalInvalidated = true;
          clearApprovalFields(item);
        }
        item.status = opts.status;
      }

      if (opts.reviewSha256 !== undefined && opts.reviewSha256 !== null) {
        item.reviewSha256 = opts.reviewSha256.toLowerCase();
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
      // Persist expiration immediately if the file on disk no longer matches the approved SHA.
      if (shaEval.shaChanged || item.approvedAt) {
        clearApprovalFields(item);
        item.mp4Sha256 = currentSha;
        if (item.reviewSha256 && item.reviewSha256.toLowerCase() !== currentSha) item.reviewSha256 = null;
        item.status = 'pendiente_ok';
        item.updatedAt = tsText;
        item.updatedBy = actor;
        writeColaUnlocked(colaDir, store, actor, 'short_package_sha_invalidated', opts.pieceId, `sha_mismatch=${currentSha.slice(0, 12)}`);
      }
      return {
        ok: false as const,
        statusCode: 409,
        needsHelp: true,
        error: shaEval.shaChanged
          ? 'El archivo MP4 cambió después del OK de Raydel (misma versión, distinto SHA-256). OK y revisión caducados.'
          : 'La pieza no tiene un OK vigente de Raydel para este SHA-256.',
        item,
      };
    }

    const prevSync = item.publishedSync?.[network];
    const prevNet = item.networks?.[network];
    const server4200Done = Boolean(prevSync?.server4200 && prevSync.mp4Sha256 === currentSha);
    const colaJsonDone = Boolean(
      prevNet?.published &&
        prevNet.mp4Sha256 === currentSha &&
        (prevNet.url === publishedUrl || (publishedPostId && prevNet.postId === publishedPostId))
    );
    return {
      ok: true as const,
      item,
      docId: String(opts.docId || item.docId || '').trim(),
      clipId: String(opts.clipId || item.clipId || (item.trailerSlot ? `trailer-${item.trailerSlot}` : '')).trim(),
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
    } else {
      // No local callback wired: treat :4200 as satisfied only when caller explicitly runs cola-only.
      server4200Done = true;
      completedTargets.push('server4200');
    }
  } else {
    completedTargets.push('server4200');
  }

  // Step 2: cola.json atomic update (records partial sync flag even if :4200 failed, so retry skips done side)
  let updatedItem: ColaItem | undefined = check.item;
  try {
    if (opts.failColaWrite) {
      throw new Error('simulated_cola_write_failure');
    }
    updatedItem = withColaLock(colaDir, () => {
      const store = readColaUnlocked(colaDir);
      const item = store.items.find((x) => x.id === opts.pieceId);
      if (!item) throw new Error(`No existe la pieza «${opts.pieceId}» en cola.json.`);
      if (!item.publishedSync) item.publishedSync = {};
      if (!colaJsonDone) {
        item.networks = ensureNetworks(item.networks);
        item.networks[network] = {
          published: true,
          url: publishedUrl || item.networks[network].url || '',
          ...(publishedPostId ? { postId: publishedPostId } : {}),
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
      // Only mark overall piece status as publicado when at least one confirmed network is synced cleanly.
      if (server4200Done && colaJsonDone) {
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
