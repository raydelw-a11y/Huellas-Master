/**
 * Simplified transactional staging, approval, clip-only backup history, SIGKILL WAL recovery,
 * and rollback engine for remade documentary clips ("Aprobar un clip rehecho desde la app").
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileText, unhideFileLater } from './childPriority';
import { computeFileSha256 } from './clipFreshness';
import { diskNameOf, isPlainFileName } from './docFolderWrites';
import { joinRawClipsText, parseRawClipsText, splitRawLineLabel } from '../src/sync/core/rawLines';
import { ARCHIVE_CLIP_FIELDS } from '../src/utils/archiveImages';

export type ClipRemakeOrigin = 'flow' | 'vids' | 'gemini' | 'lab' | 'archivo' | 'manual';
export type ClipRemakeReviewStatus = 'approved' | 'warning' | 'rejected' | 'pending' | 'unreviewed';
export interface ClipRemakeReviewResult {
  status: ClipRemakeReviewStatus; summary?: string; visualOk?: boolean; audioOk?: boolean;
  soundScore?: number; checkedBy?: string; checkedAt?: number; issues?: string[];
}
export interface ClipRemakeTextPatch {
  imagePrompt?: string; videoPrompt?: string; visualExplanation?: string;
  narrationSegment?: string; auditReason?: string; isStaticBroll?: boolean; brollCameraMotion?: string;
}
export interface ClipRemakeMediaInfo {
  width?: number; height?: number; durationSec?: number; fps?: number; hasAudio?: boolean; sizeBytes: number;
}
export interface ClipRemakeArchiveCredit {
  author: string; year: string; institution: string; license: string; sourceUrl: string;
  title?: string; provider?: 'wikimedia_commons' | 'library_of_congress' | 'openverse';
  licenseUrl?: string; imageUrl?: string;
}
export interface ClipRemakeCandidateSummary {
  candidateId: string; docId: string; clipNumber: number; clipId?: string; stagedAt: number;
  installedBy: string; origin: ClipRemakeOrigin; reviewResult: ClipRemakeReviewResult; note?: string;
  originalFileName: string; proposedFileName: string; sha256: string; mediaInfo: ClipRemakeMediaInfo;
  videoUrl: string; posterUrl: string; textPatch?: ClipRemakeTextPatch; archiveCredit?: Partial<ClipRemakeArchiveCredit>;
}
export interface ClipRemakeVersionSummary {
  backupId: string; createdAt: number; reason: 'replaced_by_approve' | 'replaced_by_rollback';
  docId: string; clipNumber: number; clipId?: string; videoFileName: string; videoSha256: string;
  hasVideo: boolean; frameFileNames: string[]; hasPoster: boolean; videoUrl: string; posterUrl: string;
  installedBy: string; origin: ClipRemakeOrigin; reviewResult: ClipRemakeReviewResult; note?: string;
  replacedByCandidateId?: string; textSnapshot: ClipRemakeTextPatch; archiveCredit?: ClipRemakeArchiveCredit;
}
export interface ClipRemakeCurrentMeta {
  appliedAt: number; action: 'approve' | 'rollback'; installedBy: string; origin: ClipRemakeOrigin;
  reviewResult: ClipRemakeReviewResult; note?: string; videoFileName: string; videoSha256: string;
  frameFileName?: string; backupId?: string; archiveCredit?: ClipRemakeArchiveCredit;
}
export interface ClipRemakeSlotSummary {
  clipNumber: number; candidate: ClipRemakeCandidateSummary | null;
  current: ClipRemakeCurrentMeta | null; backups: ClipRemakeVersionSummary[];
}

interface DocTargetRef { docId?: string; folderPath?: string; folderName?: string; docTitle?: string; }
type ResolveDocRes = { ok: true; docId: string; docRoot: string; clipsDir: string; doc: any } | { ok: false; status: number; error: string };
type ProbeRes = { ok: true; mediaInfo: ClipRemakeMediaInfo } | { ok: false; error: string };
type PosterRes = { ok: true } | { ok: false; error: string };
interface PendingMoved { originalPath: string; tempPath: string; backupCopyPath: string; expectedSha: string; }

export interface ClipRemakeDeps {
  storeDir: string; allowedSourceRoots: string[]; ffmpegPath: () => string;
  resolveDocContext: (args: DocTargetRef) => Promise<ResolveDocRes>;
  /** Returns txId if committed, null if loaded & uncommitted, or undefined if doc/clip is unavailable. */
  peekDocClipTxId?: (docId: string, clipNumber: number) => string | null | undefined;
  withClipLock: <T>(docRoot: string, clipNumber: number, fn: () => Promise<T>) => Promise<T>;
  matchVideoClipNumber: (entry: string) => number;
  matchFrameClipNumber: (entry: string) => { clipNumber: number; tier: number };
  isDatalessStub?: (entry: string, st: fs.Stats) => boolean;
  clearHiddenFlag?: (p: string) => void; touchNow?: (p: string) => void;
  cleanupDerivedCaches?: (clipsDir: string, clipNumber: number) => void;
  invalidateDirCache?: (dir: string) => void;
  applyDocClipUpdate: (args: {
    docId: string; docRoot: string; clipNumber: number; clipPatch: Record<string, any>; rawClipsText?: string; syncPromptsTxt?: boolean;
  }) => Promise<{ ok: true; updatedClip: any } | { ok: false; error: string }>;
  minVideoBytes?: number; maxVideoBytes?: number;
  probeVideo?: (filePath: string) => Promise<ProbeRes>;
  extractPoster?: (videoPath: string, outPosterPath: string) => Promise<PosterRes>;
  beforeBackupCommit?: (ctx: { docId: string; clipNumber: number; backupId: string; backupTmpDir: string }) => void | Promise<void>;
  beforeCommitRename?: (ctx: { docId: string; clipNumber: number; finalVideoPath: string; finalFramePath: string; partVideoPath: string; partFramePath: string; movedPrev: PendingMoved[] }) => void | Promise<void>;
  afterCommitRename?: (ctx: { docId: string; clipNumber: number; finalVideoPath: string; finalFramePath: string }) => void | Promise<void>;
  verifyFinalVideoSha?: (finalVideoPath: string, expectedSha: string) => Promise<boolean>;
}

type ApproveRes =
  | { ok: true; status: 200; clipNumber: number; fileName: string; url: string; frameFileName: string; frameUrl: string; sha256: string; backupId: string; appliedAt: number; updatedClip: any; slot: ClipRemakeSlotSummary }
  | { ok: false; status: number; error: string; rolledBack: boolean; backupId?: string };

type StageRes =
  | { ok: true; status: 200; autoApproved: false; candidate: ClipRemakeCandidateSummary; slot: ClipRemakeSlotSummary }
  | { ok: true; status: 200; autoApproved: true; candidate: ClipRemakeCandidateSummary; applied: Extract<ApproveRes, { ok: true }>; slot: ClipRemakeSlotSummary }
  | { ok: false; status: number; error: string; autoApproved?: false; rolledBack?: boolean; backupId?: string; candidate?: ClipRemakeCandidateSummary };

type RollbackRes =
  | { ok: true; status: 200; clipNumber: number; fileName: string; url: string; frameFileName: string; frameUrl: string; sha256: string; restoredBackupId: string; savedCurrentAsBackupId: string; appliedAt: number; updatedClip: any; slot: ClipRemakeSlotSummary }
  | { ok: false; status: number; error: string; rolledBack: boolean; backupId?: string };

type DiscardRes =
  | { ok: true; status: 200; clipNumber: number; discardedCandidateId: string; archivedDir: string; slot: ClipRemakeSlotSummary }
  | { ok: false; status: number; error: string };

type ListRes =
  | { ok: true; status: 200; docId: string; slots: ClipRemakeSlotSummary[]; byClip: Record<number, ClipRemakeSlotSummary>; slot?: ClipRemakeSlotSummary | null }
  | { ok: false; status: number; error: string };

type MediaRes =
  | { ok: true; filePath: string; contentType: string; sizeBytes: number; mtimeMs: number; isVideo: boolean }
  | { ok: false; status: number; error: string };

export interface ClipRemakeManager {
  stageCandidate(input: DocTargetRef & {
    clipNumber: number; filePath?: string; uploadedTempPath?: string; originalFileName?: string;
    proposedFileName?: string; initialFramePath?: string; installedBy?: string; origin?: unknown;
    reviewResult?: unknown; note?: string; textPatch?: ClipRemakeTextPatch; archiveCredit?: unknown; autoApprove?: boolean;
  }): Promise<StageRes>;
  approveCandidate(input: DocTargetRef & {
    clipNumber: number; candidateId?: string; approvedBy?: string; note?: string;
    textPatch?: ClipRemakeTextPatch; archiveCredit?: unknown; reviewResult?: Partial<ClipRemakeReviewResult>;
  }): Promise<ApproveRes>;
  rollbackToPrevious(input: DocTargetRef & {
    clipNumber: number; backupId?: string; rolledBackBy?: string; note?: string;
  }): Promise<RollbackRes>;
  discardCandidate(input: DocTargetRef & {
    clipNumber: number; candidateId?: string; discardedBy?: string; reason?: string;
  }): Promise<DiscardRes>;
  listSlots(input: DocTargetRef & { clipNumber?: number }): Promise<ListRes>;
  resolveMediaFile(input: { docId: unknown; clipNumber: unknown; kind: unknown; asset: unknown; id: unknown }): MediaRes;
}

// --- Internal Types & Constants ---
interface StoredCandidate extends Omit<ClipRemakeCandidateSummary, 'videoUrl' | 'posterUrl'> {
  hasExplicitProposedName: boolean; videoFileName: string; posterFileName: string; posterIsCustom: boolean;
}
interface StoredFileEntry { originalName: string; backupName: string; sha256: string; }
interface StoredRawLines { image?: string; video?: string; }
interface StoredBackup extends Omit<ClipRemakeVersionSummary, 'videoUrl' | 'posterUrl'> {
  videoBackupFileName: string; extraVideos: StoredFileEntry[]; frames: StoredFileEntry[];
  posterBackupFileName: string; clipRawLines?: StoredRawLines; previousClipSnapshot: Record<string, any>;
}
interface StoredState { docId: string; clipNumber: number; updatedAt: number; current: ClipRemakeCurrentMeta | null; }
interface PendingPlaced { path: string; expectedSha: string; }
interface PendingPostCommit {
  rawLinePatch?: { imageLine?: string; videoLine?: string };
  currentMeta?: ClipRemakeCurrentMeta;
  appliedAt?: number;
  archiveStagingPrefix?: string;
}
interface PendingTx {
  txId: string; docId: string; docRoot: string; clipsDir: string; clipNumber: number;
  action: 'approve' | 'rollback'; backupId: string; backupDir: string; stagingDir?: string;
  stage: 'moving' | 'doc_committed'; promptsPatched?: boolean; movedPrev: PendingMoved[]; partPaths: string[]; placedFiles: PendingPlaced[];
  clipRawLines?: StoredRawLines; textSnapshot: ClipRemakeTextPatch; postCommit?: PendingPostCommit;
}
interface ActiveScan { ok: true; videos: Array<{ entry: string; fullPath: string }>; frames: Array<{ entry: string; fullPath: string; tier: number }>; }
interface SwapFile { kind: 'primary_video' | 'extra_video' | 'frame'; srcPath: string; targetName: string; expectedSha?: string; minSizeBytes?: number; }

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]+$/;
const HTML_TAG_RE = /<\s*\/?\s*[a-zA-Z!][^>]*>|<!--|-->|<\s*[a-zA-Z]+(?:\s|>|$)/;
const PROMPTS_DIRS = ['01_Guion_y_SEO', '04_Prompts_Flow'] as const;
const TEXT_STR_KEYS = ['imagePrompt', 'videoPrompt', 'visualExplanation', 'narrationSegment', 'auditReason', 'brollCameraMotion'] as const;
const SNAPSHOT_FIELDS = [
  'id', 'clipNumber', 'imagePrompt', 'videoPrompt', 'visualExplanation', 'narrationSegment', 'auditReason',
  'isStaticBroll', 'brollCameraMotion', 'videoSavedFileName', 'videoReady', 'imageReady', 'videoFrames',
  'recreated', 'discardedVideoFileName', 'rejectedGeminiVideo', ...ARCHIVE_CLIP_FIELDS,
] as const;
const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
};

// --- Normalizers & Validators ---
const isErr = <T extends { ok: boolean }>(v: T | null | undefined): v is Extract<T, { ok: false }> => !v || v.ok === false;
const padClip = (n: number) => String(n).padStart(2, '0');
const hasTraversal = (v: unknown) => { const s = String(v ?? ''); return !s || s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0'); };
const cleanToken = (v: unknown, max = 120) => { const s = String(v ?? '').trim(); return !s || s.length > max || hasTraversal(s) || !SAFE_TOKEN_RE.test(s) ? '' : s; };
const slugify = (s: string, max = 40) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, max);
const isHttpUrl = (raw: string) => { try { const u = new URL(raw); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } };
const isKnownProvider = (v: unknown): v is NonNullable<ClipRemakeArchiveCredit['provider']> =>
  v === 'wikimedia_commons' || v === 'library_of_congress' || v === 'openverse';
const inferProvider = (url: string): ClipRemakeArchiveCredit['provider'] => {
  const l = url.toLowerCase();
  if (/wikimedia\.org|wikipedia\.org/.test(l)) return 'wikimedia_commons';
  if (/loc\.gov/.test(l)) return 'library_of_congress';
  if (/openverse\.org/.test(l)) return 'openverse';
  return undefined;
};

export const containsHtmlTags = (raw: unknown): boolean => typeof raw === 'string' && HTML_TAG_RE.test(raw);
export function parseClipNumber(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? '').trim(), 10);
  return Number.isInteger(n) && n > 0 && n < 100000 ? n : 0;
}

export function normalizeClipRemakeOrigin(raw: unknown): ClipRemakeOrigin {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s.includes('flow')) return 'flow';
  if (s.includes('vids')) return 'vids';
  if (s.includes('gemini') || s.includes('veo')) return 'gemini';
  if (s.includes('lab') || s.includes('blender') || s.includes('3d')) return 'lab';
  if (s.includes('archiv') || s.includes('dominio')) return 'archivo';
  return 'manual';
}

export function normalizeClipRemakeReviewResult(raw: unknown): ClipRemakeReviewResult {
  if (!raw || typeof raw !== 'object') return { status: 'unreviewed' };
  const r = raw as Record<string, any>;
  const map: Record<string, ClipRemakeReviewStatus> = {
    approved: 'approved', ok: 'approved', pass: 'approved', passed: 'approved', bien: 'approved', '✅': 'approved',
    warning: 'warning', warn: 'warning', aviso: 'warning', duda: 'warning', '⚠️': 'warning', '⚠': 'warning',
    rejected: 'rejected', fail: 'rejected', failed: 'rejected', bad: 'rejected', mal: 'rejected', '❌': 'rejected',
    pending: 'pending', pendiente: 'pending', '⏳': 'pending',
  };
  const status = map[String(r.status || '').trim().toLowerCase()] || 'unreviewed';
  const out: ClipRemakeReviewResult = { status };
  if (typeof r.summary === 'string' && r.summary.trim()) out.summary = r.summary.trim().slice(0, 600);
  if (typeof r.visualOk === 'boolean') out.visualOk = r.visualOk;
  if (typeof r.audioOk === 'boolean') out.audioOk = r.audioOk;
  if (Number.isFinite(Number(r.soundScore))) out.soundScore = Number(r.soundScore);
  if (typeof r.checkedBy === 'string' && r.checkedBy.trim()) out.checkedBy = r.checkedBy.trim().slice(0, 80);
  if (Number.isFinite(Number(r.checkedAt))) out.checkedAt = Number(r.checkedAt);
  if (Array.isArray(r.issues)) {
    const issues = r.issues.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20);
    if (issues.length) out.issues = issues;
  }
  return out;
}

const CREDIT_KEYS: Array<keyof ClipRemakeArchiveCredit> = ['author', 'year', 'institution', 'license', 'sourceUrl', 'title', 'licenseUrl', 'imageUrl'];
const REQ_CREDIT: Array<[keyof ClipRemakeArchiveCredit, string]> = [
  ['author', 'autor'], ['year', 'año'], ['institution', 'institución'], ['license', 'licencia'], ['sourceUrl', 'enlace fuente'],
];

function sanitizePartialCredit(raw: unknown): { ok: true; credit?: Partial<ClipRemakeArchiveCredit> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'El crédito de archivo debe ser un objeto válido.' };
  const s = raw as Record<string, any>;
  const src: Record<string, any> = { ...s, institution: s.institution ?? s.collection, sourceUrl: s.sourceUrl ?? s.url };
  const out: Partial<ClipRemakeArchiveCredit> = {};
  for (const k of CREDIT_KEYS) {
    if (src[k] === undefined || src[k] === null) continue;
    const v = String(src[k]).replace(/\s+/g, ' ').trim();
    if (!v) continue;
    if (containsHtmlTags(v)) return { ok: false, error: `El campo de crédito "${k}" no puede contener etiquetas HTML.` };
    if ((k === 'sourceUrl' || k === 'licenseUrl' || k === 'imageUrl') && !isHttpUrl(v)) {
      return { ok: false, error: `El enlace "${k}" debe ser una URL http/https válida.` };
    }
    (out as any)[k] = v.slice(0, 500);
  }
  if (isKnownProvider(src.provider)) out.provider = src.provider;
  else if (out.sourceUrl) { const p = inferProvider(out.sourceUrl); if (p) out.provider = p; }
  return { ok: true, credit: Object.keys(out).length ? out : undefined };
}

export function validateCompleteArchiveCredit(raw: unknown): { ok: true; credit: ClipRemakeArchiveCredit } | { ok: false; error: string } {
  const partial = sanitizePartialCredit(raw);
  if (isErr(partial)) return partial;
  const c = partial.credit;
  if (!c) return { ok: false, error: 'Faltan los datos de crédito obligatorios para material de archivo.' };
  const missing = REQ_CREDIT.filter(([k]) => !c[k]).map(([, label]) => label);
  if (missing.length) return { ok: false, error: `Falta completar crédito de archivo: ${missing.join(', ')}.` };
  if (!isHttpUrl(c.sourceUrl!)) return { ok: false, error: 'El enlace fuente del archivo debe ser http o https válido.' };
  return {
    ok: true,
    credit: {
      author: c.author!, year: c.year!, institution: c.institution!, license: c.license!, sourceUrl: c.sourceUrl!,
      ...(c.title ? { title: c.title } : {}),
      ...(c.licenseUrl ? { licenseUrl: c.licenseUrl } : {}),
      ...(c.imageUrl ? { imageUrl: c.imageUrl } : {}),
      provider: c.provider || inferProvider(c.sourceUrl!) || 'wikimedia_commons',
    },
  };
}

function extractArchiveCredit(clip: any): ClipRemakeArchiveCredit | undefined {
  const img = clip?.archiveImage;
  if (!img || typeof img !== 'object') return undefined;
  const res = validateCompleteArchiveCredit({
    author: img.author, year: img.year, institution: img.institution, license: img.license,
    sourceUrl: img.sourceUrl || img.url, title: img.title, provider: img.provider, licenseUrl: img.licenseUrl, imageUrl: img.imageUrl,
  });
  return res.ok ? res.credit : undefined;
}

const toArchiveImage = (c: ClipRemakeArchiveCredit) => ({
  provider: c.provider || inferProvider(c.sourceUrl) || 'wikimedia_commons',
  title: c.title || `${c.author} (${c.year})`,
  author: c.author, year: c.year, institution: c.institution, license: c.license,
  sourceUrl: c.sourceUrl, ...(c.licenseUrl ? { licenseUrl: c.licenseUrl } : {}), ...(c.imageUrl ? { imageUrl: c.imageUrl } : {}),
});

function sanitizeTextPatch(raw: unknown): ClipRemakeTextPatch | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: ClipRemakeTextPatch = {};
  for (const k of TEXT_STR_KEYS) {
    if (typeof (raw as any)[k] === 'string') out[k] = (raw as any)[k];
  }
  if (typeof (raw as any).isStaticBroll === 'boolean') out.isStaticBroll = (raw as any).isStaticBroll;
  return Object.keys(out).length ? out : undefined;
}

function snapshotClip(clip: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of SNAPSHOT_FIELDS) {
    if (clip && clip[k] !== undefined) out[k] = structuredClone(clip[k]);
  }
  return out;
}

// --- Filesystem, Locking, Hashing & Atomic I/O ---
function createKeyLock() {
  const queues = new Map<string, Promise<unknown>>();
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(key) || Promise.resolve();
    let release!: () => void;
    const next = prev.then(() => new Promise<void>((r) => { release = r; }));
    queues.set(key, next);
    await prev;
    try { return await fn(); } finally { release(); if (queues.get(key) === next) queues.delete(key); }
  };
}

const tryUnlink = (p: string) => { try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch {} };
const tryRmDir = (p: string) => { try { if (p && fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); } catch {} };
const readJson = <T>(p: string): T | null => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) as T; } catch { return null; } };
const isInsideDir = (child: string, parent: string) => { const r = path.relative(path.resolve(parent), path.resolve(child)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

function writeUtf8Atomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, filePath);
  } catch (err) { tryUnlink(tmp); throw err; }
}
const writeJsonAtomic = (p: string, v: unknown) => writeUtf8Atomic(p, JSON.stringify(v, null, 2) + '\n');

/** Streaming SHA-256 for videos up to 2 GB (flat memory footprint). */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sha256Sync(filePath: string, isSmall = false): string {
  if (isSmall) {
    const h = computeFileSha256(filePath);
    if (h) return h;
  }
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

function verifyShaSync(filePath: string, expectedSha: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    return sha256Sync(filePath, fs.statSync(filePath).size <= 10 * 1024 * 1024) === expectedSha;
  } catch { return false; }
}

function copyFsyncSha(src: string, dst: string, expectedSha?: string): string {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.copyFileSync(src, tmp);
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const sha = sha256Sync(tmp);
    if (expectedSha && sha !== expectedSha) throw new Error(`SHA mismatch copiando ${path.basename(src)}`);
    fs.renameSync(tmp, dst);
    return sha;
  } catch (err) { tryUnlink(tmp); throw err; }
}

const slotDirPath = (storeDir: string, docId: string, n: number) => path.join(storeDir, 'clip-remakes', docId, `clip-${padClip(n)}`);
const mediaUrl = (docId: string, n: number, kind: string, id?: string, asset?: string) => {
  const qs = new URLSearchParams({ docId, clipNumber: String(n), kind });
  if (id) qs.set('id', id);
  if (asset) qs.set('asset', asset);
  return `/api/clip-remakes/media?${qs.toString()}`;
};
const serveFolderUrl = (absPath: string) => `/api/serve-folder-file?path=${encodeURIComponent(absPath)}`;
const isTempEntry = (name: string) => /(?:^\.hm_remake_|\.hm_remake_tmp|\.part$|\.tmp$)/i.test(name);

function archiveDir(slotDir: string, name: string, srcDir: string): string {
  const archRoot = path.join(slotDir, 'archived');
  fs.mkdirSync(archRoot, { recursive: true });
  let dst = path.join(archRoot, name);
  while (fs.existsSync(dst)) dst = path.join(archRoot, `${name}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`);
  fs.renameSync(srcDir, dst);
  return dst;
}

// --- Media Probing & Poster Extraction (reuses childPriority.ts) ---
function parseFps(raw: unknown): number | undefined {
  const s = String(raw || '').trim();
  const frac = s.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (frac) { const d = Number(frac[2]); return d > 0 ? Math.round((Number(frac[1]) / d) * 100) / 100 : undefined; }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : undefined;
}

async function defaultProbeVideo(ffmpegBin: string, filePath: string): Promise<ProbeRes> {
  let sizeBytes = 0;
  try { sizeBytes = fs.statSync(filePath).size; } catch { return { ok: false, error: 'No se pudo leer el video.' }; }
  const ffprobeBin = path.join(path.dirname(ffmpegBin), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const probeCmd = fs.existsSync(ffprobeBin) ? ffprobeBin : 'ffprobe';
  try {
    const out = await execFileText(
      probeCmd,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 20_000 }
    );
    if (!out.ok) throw new Error(out.stderr || 'ffprobe failed');
    const data = JSON.parse(out.stdout || '{}');
    const streams = Array.isArray(data.streams) ? data.streams : [];
    const vs = streams.find((s: any) => s?.codec_type === 'video');
    if (!vs || !Number(vs.width) || !Number(vs.height)) return { ok: false, error: 'El archivo no contiene una pista de video válida.' };
    const dur = Number(data.format?.duration ?? vs.duration);
    return {
      ok: true,
      mediaInfo: {
        width: Number(vs.width), height: Number(vs.height),
        durationSec: Number.isFinite(dur) && dur > 0 ? Math.round(dur * 100) / 100 : undefined,
        fps: parseFps(vs.avg_frame_rate || vs.r_frame_rate),
        hasAudio: streams.some((s: any) => s?.codec_type === 'audio'),
        sizeBytes,
      },
    };
  } catch {
    // Fallback when ffprobe is absent (e.g. ffmpeg-static): inspect `ffmpeg -i` stderr.
    try {
      const stderr = await new Promise<string>((r) => {
        execFile(ffmpegBin, ['-hide_banner', '-nostdin', '-i', filePath], { timeout: 20_000 }, (_e, _o, err) => r(String(err || '')));
      });
      const vm = stderr.match(/Stream\s+#\d+:\d+.*Video:.*?,\s*(\d{2,5})x(\d{2,5})/i);
      if (!vm) return { ok: false, error: 'El archivo no parece ser un video válido.' };
      const dm = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
      const fm = stderr.match(/(\d+(?:\.\d+)?)\s*fps/i);
      const dur = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : undefined;
      return {
        ok: true,
        mediaInfo: {
          width: Number(vm[1]), height: Number(vm[2]), hasAudio: /Stream\s+#\d+:\d+.*Audio:/i.test(stderr), sizeBytes,
          durationSec: dur && dur > 0 ? Math.round(dur * 100) / 100 : undefined, fps: fm ? Number(fm[1]) : undefined,
        },
      };
    } catch { return { ok: false, error: 'No se pudo inspeccionar el video.' }; }
  }
}

async function defaultExtractPoster(ffmpegBin: string, videoPath: string, outPath: string): Promise<PosterRes> {
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmp = `${outPath}.${process.pid}.tmp.jpg`;
    const res = await execFileText(ffmpegBin, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-threads', '1', '-i', videoPath, '-frames:v', '1', '-q:v', '2', tmp], { timeout: 30_000 });
    if (!res.ok) { tryUnlink(tmp); return { ok: false, error: res.stderr || 'Error al extraer la portada.' }; }
    const st = fs.existsSync(tmp) ? fs.statSync(tmp) : null;
    if (!st || st.size < 500) { tryUnlink(tmp); return { ok: false, error: 'No se pudo extraer una portada válida del video.' }; }
    fs.renameSync(tmp, outPath);
    return { ok: true };
  } catch (err: any) { return { ok: false, error: err?.message || 'Error al extraer la portada.' }; }
}

// --- Per-Clip Prompt Line Patching (never touches other clips) ---
function applyReplacementEntry(existing: string, replacement: string): string {
  const nl = existing.endsWith('\n') ? '\n' : '';
  const body = replacement.replace(/\r?\n$/, '');
  const hasLabel = Boolean(splitRawLineLabel(body));
  if (hasLabel) return `${body}${nl}`;
  const lbl = splitRawLineLabel(existing);
  return lbl ? `${lbl.label} ${body.trim()}${nl}` : `${body}${nl}`;
}

function updateRawClipLines(rawText: string | undefined, clipNumber: number, patch: { imageLine?: string; videoLine?: string }): string | undefined {
  if (typeof rawText !== 'string' || (!patch.imageLine && !patch.videoLine)) return undefined;
  const entries = parseRawClipsText(rawText);
  const imgKey = `Image ${clipNumber}`;
  const vidKey = `Clip ${clipNumber}`;
  if (entries) {
    let changed = false;
    const next = entries.map((e) => {
      if (e.key === imgKey && patch.imageLine) { changed = true; return { key: e.key, text: applyReplacementEntry(e.text, patch.imageLine) }; }
      if (e.key === vidKey && patch.videoLine) { changed = true; return { key: e.key, text: applyReplacementEntry(e.text, patch.videoLine) }; }
      return e;
    });
    return changed ? joinRawClipsText(next) : rawText;
  }
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  let changed = false;
  const lines = rawText.split(/\r?\n/).map((line) => {
    const lbl = splitRawLineLabel(line);
    if (!lbl) return line;
    if (lbl.key === imgKey && patch.imageLine) { changed = true; return applyReplacementEntry(line, patch.imageLine); }
    if (lbl.key === vidKey && patch.videoLine) { changed = true; return applyReplacementEntry(line, patch.videoLine); }
    return line;
  });
  return changed ? lines.join(eol) : rawText;
}

function extractClipRawLines(rawText: string | undefined, clipNumber: number): StoredRawLines | undefined {
  if (typeof rawText !== 'string') return undefined;
  const imgKey = `Image ${clipNumber}`;
  const vidKey = `Clip ${clipNumber}`;
  const out: StoredRawLines = {};
  const entries = parseRawClipsText(rawText);
  if (entries) {
    for (const e of entries) {
      if (e.key === imgKey && !out.image) out.image = e.text.replace(/\r?\n$/, '');
      if (e.key === vidKey && !out.video) out.video = e.text.replace(/\r?\n$/, '');
    }
    return out.image || out.video ? out : undefined;
  }
  for (const line of rawText.split(/\r?\n/)) {
    const lbl = splitRawLineLabel(line);
    if (!lbl) continue;
    if (lbl.key === imgKey && !out.image) out.image = line;
    if (lbl.key === vidKey && !out.video) out.video = line;
  }
  return out.image || out.video ? out : undefined;
}

function patchPromptsTxt(docRoot: string, clipNumber: number, patch: { imageLine?: string; videoLine?: string }): { ok: true } | { ok: false; error: string } {
  if (!patch.imageLine && !patch.videoLine) return { ok: true };
  for (const sub of PROMPTS_DIRS) {
    const dir = path.join(docRoot, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of ['Prompts_Clips_Flow.txt', 'prompts_clips_flow.txt']) {
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) continue;
      try {
        const cur = fs.readFileSync(p, 'utf8');
        const next = updateRawClipLines(cur, clipNumber, patch);
        if (next && next !== cur) writeUtf8Atomic(p, next);
      } catch (err: any) {
        return { ok: false, error: `No se pudo actualizar ${name}: ${err?.message || err}` };
      }
    }
  }
  return { ok: true };
}

const buildRestorePatch = (lines: StoredRawLines | undefined, snap: ClipRemakeTextPatch) => ({
  imageLine: lines?.image || (typeof snap.imagePrompt === 'string' && snap.imagePrompt.trim() ? snap.imagePrompt : undefined),
  videoLine: lines?.video || (typeof snap.videoPrompt === 'string' && snap.videoPrompt.trim() ? snap.videoPrompt : undefined),
});

// --- Read-Only State & Slot Helpers ---
export function readClipRemakeState(storeDir: string, docId: string, clipNumber: number): ClipRemakeCurrentMeta | null {
  const safe = cleanToken(docId);
  if (!safe || !parseClipNumber(clipNumber)) return null;
  return readJson<StoredState>(path.join(slotDirPath(storeDir, safe, clipNumber), 'state.json'))?.current ?? null;
}

export function readDocRemakeOrigins(storeDir: string, docId: string): Record<number, ClipRemakeCurrentMeta> {
  const safe = cleanToken(docId);
  const out: Record<number, ClipRemakeCurrentMeta> = {};
  if (!safe) return out;
  const docDir = path.join(storeDir, 'clip-remakes', safe);
  if (!fs.existsSync(docDir)) return out;
  for (const name of fs.readdirSync(docDir)) {
    const m = name.match(/^clip-0*(\d+)$/);
    if (!m) continue;
    const n = Number.parseInt(m[1], 10);
    const cur = readJson<StoredState>(path.join(docDir, name, 'state.json'))?.current;
    if (cur) out[n] = cur;
  }
  return out;
}

function validateSourceFile(
  rawPath: unknown,
  allowedRoots: string[],
  allowedExts: Set<string>,
  minBytes: number,
  maxBytes: number,
  isDataless?: (entry: string, st: fs.Stats) => boolean,
  skipRootCheck = false
): { ok: true; realPath: string; originalName: string; ext: string; sizeBytes: number } | { ok: false; status: number; error: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { ok: false, status: 400, error: 'Ruta de archivo vacía.' };
  if (rawPath.includes('\0')) return { ok: false, status: 400, error: 'Ruta inválida.' };
  if (!skipRootCheck && !path.isAbsolute(rawPath)) return { ok: false, status: 400, error: 'La ruta debe ser absoluta.' };
  const abs = path.resolve(rawPath);
  const base = path.basename(abs);
  if (!skipRootCheck && base.startsWith('.')) return { ok: false, status: 400, error: 'No se permiten archivos ocultos.' };
  const ext = path.extname(base).toLowerCase();
  if (!allowedExts.has(ext)) return { ok: false, status: 400, error: `Extensión no permitida (${ext || 'sin extensión'}).` };

  let realRoots: string[] = [];
  if (!skipRootCheck) {
    realRoots = allowedRoots.map((r) => { try { return fs.realpathSync(r); } catch { return path.resolve(r); } });
    if (!realRoots.some((r) => isInsideDir(abs, r))) {
      return { ok: false, status: 403, error: 'El archivo está fuera de las carpetas permitidas.' };
    }
  }
  let realPath = abs;
  try { realPath = fs.realpathSync(abs); } catch { return { ok: false, status: 404, error: 'El archivo fuente no existe.' }; }
  if (!skipRootCheck && !realRoots.some((r) => isInsideDir(realPath, r))) {
    return { ok: false, status: 403, error: 'El enlace apunta fuera de las carpetas permitidas.' };
  }
  const realBase = path.basename(realPath);
  if (!skipRootCheck && realBase.startsWith('.')) return { ok: false, status: 400, error: 'No se permiten archivos ocultos.' };
  const realExt = path.extname(realBase).toLowerCase();
  if (!allowedExts.has(realExt)) return { ok: false, status: 400, error: 'Extensión real no permitida.' };

  let st: fs.Stats;
  try { st = fs.statSync(realPath); } catch { return { ok: false, status: 404, error: 'No se pudo acceder al archivo.' }; }
  if (!st.isFile()) return { ok: false, status: 400, error: 'La ruta no corresponde a un archivo regular.' };
  if (isDataless?.(realBase, st)) return { ok: false, status: 503, error: 'El archivo está en iCloud sin descargar todavía.' };
  if (st.size < minBytes) return { ok: false, status: 400, error: 'El archivo está vacío o incompleto.' };
  if (st.size > maxBytes) return { ok: false, status: 400, error: 'El archivo supera el tamaño máximo permitido.' };
  return { ok: true, realPath, originalName: diskNameOf(base) || base, ext: realExt, sizeBytes: st.size };
}

function buildProposedName(clipNumber: number, explicit: string | undefined, orig: string, origin: ClipRemakeOrigin, ext: string): { name: string; explicit: boolean } {
  const safeExt = VIDEO_EXTS.has(ext) ? ext : '.mp4';
  if (explicit && explicit.trim()) {
    const base = path.basename(explicit.trim());
    if (!hasTraversal(base) && isPlainFileName(base) && VIDEO_EXTS.has(path.extname(base).toLowerCase())) {
      return { name: base, explicit: true };
    }
  }
  const stem = slugify(orig.replace(/\.[^.]+$/, ''), 32) || origin;
  return { name: `${padClip(clipNumber)}_${stem}${safeExt}`, explicit: false };
}

const toCandSummary = (c: StoredCandidate): ClipRemakeCandidateSummary => ({
  candidateId: c.candidateId, docId: c.docId, clipNumber: c.clipNumber, ...(c.clipId ? { clipId: c.clipId } : {}),
  stagedAt: c.stagedAt, installedBy: c.installedBy, origin: c.origin, reviewResult: c.reviewResult,
  ...(c.note ? { note: c.note } : {}), originalFileName: c.originalFileName, proposedFileName: c.proposedFileName,
  sha256: c.sha256, mediaInfo: c.mediaInfo, textPatch: c.textPatch, archiveCredit: c.archiveCredit,
  videoUrl: mediaUrl(c.docId, c.clipNumber, 'staging', c.candidateId, 'video'),
  posterUrl: mediaUrl(c.docId, c.clipNumber, 'staging', c.candidateId, 'poster'),
});

const toBkpSummary = (b: StoredBackup): ClipRemakeVersionSummary => ({
  backupId: b.backupId, createdAt: b.createdAt, reason: b.reason, docId: b.docId, clipNumber: b.clipNumber,
  ...(b.clipId ? { clipId: b.clipId } : {}), videoFileName: b.videoFileName, videoSha256: b.videoSha256,
  hasVideo: b.hasVideo, frameFileNames: b.frameFileNames, hasPoster: b.hasPoster,
  videoUrl: mediaUrl(b.docId, b.clipNumber, 'backup', b.backupId, 'video'),
  posterUrl: mediaUrl(b.docId, b.clipNumber, 'backup', b.backupId, 'poster'),
  installedBy: b.installedBy, origin: b.origin, reviewResult: b.reviewResult,
  ...(b.note ? { note: b.note } : {}), ...(b.replacedByCandidateId ? { replacedByCandidateId: b.replacedByCandidateId } : {}),
  textSnapshot: b.textSnapshot, ...(b.archiveCredit ? { archiveCredit: b.archiveCredit } : {}),
});

const readCand = (slotDir: string, expectedDocId?: string) => {
  const c = readJson<StoredCandidate>(path.join(slotDir, 'staging', 'meta.json'));
  return c && (!expectedDocId || c.docId === expectedDocId) ? c : null;
};
function readBackups(slotDir: string, expectedDocId?: string): StoredBackup[] {
  const root = path.join(slotDir, 'backups');
  if (!fs.existsSync(root)) return [];
  const list: StoredBackup[] = [];
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith('.') || name.startsWith('_')) continue;
    const rec = readJson<StoredBackup>(path.join(root, name, 'meta.json'));
    if (rec && rec.backupId === name && (!expectedDocId || rec.docId === expectedDocId)) list.push(rec);
  }
  return list.sort((a, b) => b.createdAt - a.createdAt || b.backupId.localeCompare(a.backupId));
}

function readSlot(storeDir: string, docId: string, clipNumber: number): ClipRemakeSlotSummary {
  const dir = slotDirPath(storeDir, docId, clipNumber);
  const cand = readCand(dir, docId);
  const state = readJson<StoredState>(path.join(dir, 'state.json'));
  const current = state?.current && (!state.docId || state.docId === docId) ? state.current : null;
  return { clipNumber, candidate: cand ? toCandSummary(cand) : null, current, backups: readBackups(dir, docId).map(toBkpSummary) };
}

function nextMonotonicTs(slotDir: string, docId?: string): number {
  const now = Date.now();
  const prev = Math.max(
    readJson<StoredState>(path.join(slotDir, 'state.json'))?.current?.appliedAt || 0,
    readBackups(slotDir, docId)[0]?.createdAt || 0
  );
  return Math.max(now, prev + 1);
}

// --- Manager Factory ---
export function createClipRemakeManager(deps: ClipRemakeDeps): ClipRemakeManager {
  const minVideoBytes = deps.minVideoBytes ?? 1024;
  const maxVideoBytes = deps.maxVideoBytes ?? 2 * 1024 * 1024 * 1024;
  const clearHidden = deps.clearHiddenFlag ?? unhideFileLater;
  const touchNow = deps.touchNow ?? ((p: string) => { const n = new Date(); try { fs.utimesSync(p, n, n); } catch {} });
  const probe = deps.probeVideo ?? ((f: string) => defaultProbeVideo(deps.ffmpegPath(), f));
  const extractPoster = deps.extractPoster ?? ((v: string, o: string) => defaultExtractPoster(deps.ffmpegPath(), v, o));
  const withDocLock = createKeyLock();
  const withSlotMemLock = createKeyLock();

  const withSafeSlotLock = async <T>(docRoot: string, docId: string, clipNumber: number, fn: () => Promise<T>): Promise<T> =>
    deps.withClipLock(docRoot, clipNumber, () => withSlotMemLock(`${docId}::${clipNumber}`, fn));
  const resolveValidDoc = async (input: DocTargetRef): Promise<ResolveDocRes> => {
    const ctx = await deps.resolveDocContext(input);
    if (isErr(ctx)) return ctx;
    const safeId = cleanToken(ctx.docId);
    return safeId ? { ...ctx, docId: safeId } : { ok: false, status: 400, error: 'Identificador de documental inválido.' };
  };

  const scanActive = (clipsDir: string, clipNumber: number): ActiveScan | { ok: false; status: number; error: string } => {
    if (!fs.existsSync(clipsDir)) return { ok: true, videos: [], frames: [] };
    const videos: Array<{ entry: string; fullPath: string }> = [];
    const frames: Array<{ entry: string; fullPath: string; tier: number }> = [];
    for (const entry of fs.readdirSync(clipsDir)) {
      if (entry === '.DS_Store' || isTempEntry(entry)) continue;
      if (entry.startsWith('.') && entry.endsWith('.icloud')) {
        const inner = entry.slice(1, -'.icloud'.length);
        const extInner = path.extname(inner).toLowerCase();
        if (
          (VIDEO_EXTS.has(extInner) && deps.matchVideoClipNumber(inner) === clipNumber) ||
          (IMAGE_EXTS.has(extInner) && deps.matchFrameClipNumber(inner).clipNumber === clipNumber)
        ) {
          return { ok: false, status: 503, error: `Hay un archivo de iCloud sin descargar para el clip ${clipNumber} (${entry}).` };
        }
        continue;
      }
      if (entry.startsWith('._')) continue;
      const fullPath = path.join(clipsDir, entry);
      let st: fs.Stats;
      try { st = fs.lstatSync(fullPath); } catch { continue; }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const ext = path.extname(entry).toLowerCase();
      if (VIDEO_EXTS.has(ext) && deps.matchVideoClipNumber(entry) === clipNumber) {
        if (deps.isDatalessStub?.(entry, st)) return { ok: false, status: 503, error: `El video actual del clip ${clipNumber} está en iCloud sin descargar (${entry}).` };
        videos.push({ entry, fullPath });
      } else if (IMAGE_EXTS.has(ext)) {
        const fm = deps.matchFrameClipNumber(entry);
        if (fm.clipNumber === clipNumber) {
          if (deps.isDatalessStub?.(entry, st)) return { ok: false, status: 503, error: `La imagen actual del clip ${clipNumber} está en iCloud sin descargar (${entry}).` };
          frames.push({ entry, fullPath, tier: fm.tier });
        }
      }
    }
    videos.sort((a, b) => a.entry.localeCompare(b.entry));
    frames.sort((a, b) => b.tier - a.tier || a.entry.localeCompare(b.entry));
    return { ok: true, videos, frames };
  };

  const restoreMovedPrev = (movedPrev: PendingMoved[], placedFiles: PendingPlaced[], partPaths: string[]): string[] => {
    const failed: string[] = [];
    const placedShaByLower = new Map<string, string>();
    const movedShaByLower = new Map<string, string>();
    for (const pl of placedFiles) placedShaByLower.set(path.resolve(pl.path).toLowerCase(), pl.expectedSha);
    for (const m of movedPrev) movedShaByLower.set(path.resolve(m.originalPath).toLowerCase(), m.expectedSha);

    // First verify NO foreign file was installed at any target/original path before touching disk.
    for (const pl of placedFiles) {
      if (!fs.existsSync(pl.path)) continue;
      if (verifyShaSync(pl.path, pl.expectedSha)) continue;
      const origSha = movedShaByLower.get(path.resolve(pl.path).toLowerCase());
      if (origSha && verifyShaSync(pl.path, origSha)) continue;
      failed.push(`${path.basename(pl.path)} (versión distinta en disco)`);
    }
    for (const m of movedPrev) {
      if (!fs.existsSync(m.originalPath)) continue;
      if (verifyShaSync(m.originalPath, m.expectedSha)) continue;
      const ownPlacedSha = placedShaByLower.get(path.resolve(m.originalPath).toLowerCase());
      if (ownPlacedSha && verifyShaSync(m.originalPath, ownPlacedSha)) continue;
      failed.push(`${path.basename(m.originalPath)} (versión ajena en disco)`);
    }
    if (failed.length > 0) return [...new Set(failed)];

    for (const p of partPaths) tryUnlink(p);
    for (const pl of placedFiles) {
      if (!fs.existsSync(pl.path)) continue;
      const origSha = movedShaByLower.get(path.resolve(pl.path).toLowerCase());
      if (verifyShaSync(pl.path, pl.expectedSha) && pl.expectedSha !== origSha) tryUnlink(pl.path);
    }
    for (const m of movedPrev) {
      if (fs.existsSync(m.originalPath) && verifyShaSync(m.originalPath, m.expectedSha)) continue;
      let restored = false;
      if (fs.existsSync(m.tempPath) && verifyShaSync(m.tempPath, m.expectedSha)) {
        try { fs.renameSync(m.tempPath, m.originalPath); restored = verifyShaSync(m.originalPath, m.expectedSha); } catch {}
      }
      if (!restored && fs.existsSync(m.backupCopyPath) && verifyShaSync(m.backupCopyPath, m.expectedSha)) {
        try { copyFsyncSha(m.backupCopyPath, m.originalPath, m.expectedSha); restored = verifyShaSync(m.originalPath, m.expectedSha); } catch {}
      }
      if (!restored) failed.push(path.basename(m.originalPath));
    }
    return failed;
  };

  const finalizeRecovery = (slotDir: string, txPath: string, tx: PendingTx, docCommittedMatch: boolean): void => {
    if (docCommittedMatch && tx.stage !== 'doc_committed') {
      tx.stage = 'doc_committed';
      writeJsonAtomic(txPath, tx);
    }
    if (tx.stage === 'doc_committed') {
      if (tx.postCommit?.rawLinePatch) {
        const pr = patchPromptsTxt(tx.docRoot, tx.clipNumber, tx.postCommit.rawLinePatch);
        if (isErr(pr)) throw new Error(`${pr.error}; tx-pending.json se conservó para reintentar los textos.`);
      }
      if (tx.postCommit?.currentMeta) {
        const statePath = path.join(slotDir, 'state.json');
        const curState = readJson<StoredState>(statePath);
        const appliedAt = Number(tx.postCommit.appliedAt || tx.postCommit.currentMeta.appliedAt || Date.now());
        if (!curState || (curState.updatedAt || 0) < appliedAt) {
          writeJsonAtomic(statePath, { docId: tx.docId, clipNumber: tx.clipNumber, updatedAt: appliedAt, current: tx.postCommit.currentMeta } satisfies StoredState);
        }
      }
      if (tx.stagingDir && tx.postCommit?.archiveStagingPrefix && fs.existsSync(tx.stagingDir)) {
        archiveDir(slotDir, tx.postCommit.archiveStagingPrefix, tx.stagingDir);
      }
      for (const p of tx.partPaths || []) tryUnlink(p);
      for (const m of tx.movedPrev || []) tryUnlink(m.tempPath);
      tryUnlink(txPath);
      return;
    }
    const failed = restoreMovedPrev(tx.movedPrev || [], tx.placedFiles || [], tx.partPaths || []);
    if (failed.length > 0) {
      throw new Error(`No se pudo recuperar automáticamente (${failed.join(', ')}); la copia de respaldo y tx-pending.json se conservaron en ${tx.backupDir}.`);
    }
    for (const m of tx.movedPrev || []) tryUnlink(m.tempPath);
    if (tx.promptsPatched && (tx.clipRawLines || Object.keys(tx.textSnapshot || {}).length > 0)) {
      const pr = patchPromptsTxt(tx.docRoot, tx.clipNumber, buildRestorePatch(tx.clipRawLines, tx.textSnapshot || {}));
      if (isErr(pr)) {
        throw new Error(`${pr.error}; tx-pending.json y respaldo se conservaron para reintentar la recuperación.`);
      }
    }
    if (tx.backupDir && fs.existsSync(tx.backupDir)) {
      try { archiveDir(slotDir, `recovered_${tx.backupId}`, tx.backupDir); } catch {}
    }
    tryUnlink(txPath);
    try { deps.invalidateDirCache?.(tx.clipsDir); } catch {}
  };

  /** Single WAL recovery handler for both `approve` and `rollback` (never rolls back committed or unreadable docs). */
  const recoverPendingTxSync = (slotDir: string): void => {
    const txPath = path.join(slotDir, 'tx-pending.json');
    if (!fs.existsSync(txPath)) return;
    const tx = readJson<PendingTx>(txPath);
    if (!tx) throw new Error('tx-pending.json corrupto; se conserva para revisión manual.');
    let matched = false;
    if (tx.stage === 'moving' && tx.txId && deps.peekDocClipTxId) {
      const docTxId = deps.peekDocClipTxId(tx.docId, tx.clipNumber);
      if (docTxId === undefined) return; // doc/clip not yet accessible — keep tx-pending.json and retry later!
      matched = docTxId === tx.txId;
    }
    finalizeRecovery(slotDir, txPath, tx, matched);
  };

  const recoverPendingTx = async (slotDir: string): Promise<void> => {
    const txPath = path.join(slotDir, 'tx-pending.json');
    if (!fs.existsSync(txPath)) return;
    const tx = readJson<PendingTx>(txPath);
    if (!tx) throw new Error('tx-pending.json corrupto; se conserva para revisión manual.');
    let matched = false;
    if (tx.stage === 'moving' && tx.txId) {
      const peek = deps.peekDocClipTxId ? deps.peekDocClipTxId(tx.docId, tx.clipNumber) : undefined;
      if (peek === tx.txId) {
        matched = true;
      } else if (peek === null) {
        matched = false;
      } else {
        const ctx = await deps.resolveDocContext({ docId: tx.docId, folderPath: tx.docRoot });
        if (isErr(ctx)) {
          throw new Error(`No se pudo comprobar el estado del documental (${ctx.error}); tx-pending.json se conservó intacto.`);
        }
        const clip = Array.isArray(ctx.doc?.clips) ? ctx.doc.clips.find((c: any) => Number(c?.clipNumber) === tx.clipNumber) : null;
        if (!clip) {
          throw new Error(`No se pudo comprobar el clip ${tx.clipNumber} en el documental; tx-pending.json se conservó intacto.`);
        }
        matched = String(clip.remakeTxId || '') === tx.txId;
      }
    }
    finalizeRecovery(slotDir, txPath, tx, matched);
  };

  const recoverAllPendingTxs = (): void => {
    const base = path.join(deps.storeDir, 'clip-remakes');
    if (!fs.existsSync(base)) return;
    for (const docName of fs.readdirSync(base)) {
      const docDir = path.join(base, docName);
      if (!fs.statSync(docDir).isDirectory()) continue;
      for (const slotName of fs.readdirSync(docDir)) {
        if (!/^clip-\d+$/.test(slotName)) continue;
        try { recoverPendingTxSync(path.join(docDir, slotName)); } catch {}
      }
    }
  };
  recoverAllPendingTxs();

  const createClipBackup = async (args: {
    slotDir: string; docId: string; clipNumber: number; existingClip: any; rawClipsText?: string;
    active: ActiveScan; reason: 'replaced_by_approve' | 'replaced_by_rollback'; replacedByCandidateId?: string; note?: string;
  }): Promise<{ ok: true; record: StoredBackup; dir: string } | { ok: false; error: string }> => {
    const createdAt = nextMonotonicTs(args.slotDir);
    const backupId = `bkp_${createdAt}_${crypto.randomBytes(3).toString('hex')}`;
    const backupsRoot = path.join(args.slotDir, 'backups');
    const tmpDir = path.join(backupsRoot, `_tmp_${backupId}`);
    const finalDir = path.join(backupsRoot, backupId);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      const prevState = readJson<StoredState>(path.join(args.slotDir, 'state.json'))?.current;
      const primaryVid = args.active.videos[0];
      const videoBackupFileName = primaryVid ? `previous${path.extname(primaryVid.entry).toLowerCase() || '.mp4'}` : '';
      const videoSha256 = primaryVid ? copyFsyncSha(primaryVid.fullPath, path.join(tmpDir, videoBackupFileName)) : '';
      const extraVideos: StoredFileEntry[] = args.active.videos.slice(1).map((v, i) => {
        const bName = `extra_${i}_${diskNameOf(v.entry) || v.entry}`;
        return { originalName: v.entry, backupName: bName, sha256: copyFsyncSha(v.fullPath, path.join(tmpDir, bName)) };
      });
      const frames: StoredFileEntry[] = args.active.frames.map((f, i) => {
        const bName = `frame_${i}${path.extname(f.entry).toLowerCase() || '.jpg'}`;
        return { originalName: f.entry, backupName: bName, sha256: copyFsyncSha(f.fullPath, path.join(tmpDir, bName)) };
      });
      let posterBackupFileName = '';
      if (frames.length > 0) {
        posterBackupFileName = frames[0].backupName;
      } else if (primaryVid) {
        const pr = await extractPoster(path.join(tmpDir, videoBackupFileName), path.join(tmpDir, 'poster.jpg'));
        if (pr.ok) posterBackupFileName = 'poster.jpg';
      }
      const clipRawLines = extractClipRawLines(args.rawClipsText, args.clipNumber);
      const textSnapshot: ClipRemakeTextPatch = {};
      for (const k of TEXT_STR_KEYS) if (typeof args.existingClip?.[k] === 'string') textSnapshot[k] = args.existingClip[k];
      if (typeof args.existingClip?.isStaticBroll === 'boolean') textSnapshot.isStaticBroll = args.existingClip.isStaticBroll;
      const archiveCredit = extractArchiveCredit(args.existingClip);
      const record: StoredBackup = {
        backupId, createdAt, reason: args.reason, docId: args.docId, clipNumber: args.clipNumber,
        ...(args.existingClip?.id ? { clipId: String(args.existingClip.id) } : {}),
        videoFileName: primaryVid?.entry || '', videoBackupFileName, videoSha256, hasVideo: Boolean(primaryVid),
        extraVideos, frames, frameFileNames: frames.map((f) => f.originalName),
        posterBackupFileName, hasPoster: Boolean(posterBackupFileName),
        installedBy: prevState?.installedBy || 'Original', origin: prevState?.origin || 'manual',
        reviewResult: prevState?.reviewResult || { status: 'unreviewed' },
        ...(args.note ? { note: args.note } : prevState?.note ? { note: prevState.note } : {}),
        ...(args.replacedByCandidateId ? { replacedByCandidateId: args.replacedByCandidateId } : {}),
        ...(clipRawLines ? { clipRawLines } : {}), textSnapshot,
        ...(archiveCredit ? { archiveCredit } : {}), previousClipSnapshot: snapshotClip(args.existingClip),
      };
      if (deps.beforeBackupCommit) await deps.beforeBackupCommit({ docId: args.docId, clipNumber: args.clipNumber, backupId, backupTmpDir: tmpDir });
      writeJsonAtomic(path.join(tmpDir, 'meta.json'), record);
      fs.renameSync(tmpDir, finalDir);
      return { ok: true, record, dir: finalDir };
    } catch (err: any) {
      tryRmDir(tmpDir);
      return { ok: false, error: err?.message || 'No se pudo crear la copia de respaldo del clip.' };
    }
  };

  /** Single WAL transaction used by BOTH approveCandidate and rollbackToPrevious. */
  const executeClipSwap = async (args: {
    ctx: Extract<ResolveDocRes, { ok: true }>; slotDir: string; clipNumber: number; existingClip: any;
    expectedClipId?: string;
    active: ActiveScan; backupReason: 'replaced_by_approve' | 'replaced_by_rollback';
    replacedByCandidateId?: string; backupNote?: string; incoming: SwapFile[];
    runHooks: boolean; stagingDir?: string; archiveStagingPrefix?: string; rawLinePatch?: { imageLine?: string; videoLine?: string };
    buildUpdate: (p: { appliedAt: number; primaryFramePath: string }) => { clipPatch: Record<string, any>; syncPromptsTxt: boolean };
    buildFinalize: (p: { appliedAt: number; backupId: string; primaryFrameName: string }) => { currentMeta: ClipRemakeCurrentMeta; afterSuccess?: () => void };
  }): Promise<{ ok: true; backupId: string; appliedAt: number; fileName: string; url: string; frameFileName: string; frameUrl: string; sha256: string; updatedClip: any; slot: ClipRemakeSlotSummary } | { ok: false; status: number; error: string; rolledBack: boolean; backupId?: string }> => {
    const { docId, docRoot, clipsDir, doc } = args.ctx;
    fs.mkdirSync(clipsDir, { recursive: true });
    // Guard against overwriting any occupied file in clipsDir that was NOT backed up for this clip.
    const backedUpLower = new Set([
      ...args.active.videos.map((v) => path.resolve(v.fullPath).toLowerCase()),
      ...args.active.frames.map((f) => path.resolve(f.fullPath).toLowerCase()),
    ]);
    for (const spec of args.incoming) {
      const finalPath = path.join(clipsDir, spec.targetName);
      if (!isInsideDir(finalPath, clipsDir)) return { ok: false, status: 400, error: `Ruta destino inválida (${spec.targetName}).`, rolledBack: false };
      if (fs.existsSync(finalPath) && !backedUpLower.has(path.resolve(finalPath).toLowerCase())) {
        return { ok: false, status: 409, error: `El destino ${spec.targetName} ya existe y no pertenece al respaldo del clip ${args.clipNumber}.`, rolledBack: false };
      }
    }
    const bkp = await createClipBackup({
      slotDir: args.slotDir, docId, clipNumber: args.clipNumber, existingClip: args.existingClip,
      rawClipsText: typeof doc?.rawClipsText === 'string' ? doc.rawClipsText : undefined,
      active: args.active, reason: args.backupReason, replacedByCandidateId: args.replacedByCandidateId, note: args.backupNote,
    });
    if (isErr(bkp)) return { ok: false, status: 500, error: bkp.error, rolledBack: false };

    const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const txPath = path.join(args.slotDir, 'tx-pending.json');
    const staged: Array<SwapFile & { partPath: string; finalPath: string; sha: string }> = [];
    const partPaths: string[] = [];
    let placedFiles: PendingPlaced[] = [];
    const movedPrev: PendingMoved[] = [];
    let backupArchived = false;
    let docCommitted = false;

    const failAndRollback = (errMsg: string, status = 500) => {
      if (docCommitted) {
        return { ok: false as const, status, error: errMsg, rolledBack: false, backupId: bkp.record.backupId };
      }
      const failedFiles = restoreMovedPrev(movedPrev, placedFiles, partPaths);
      for (const m of movedPrev) tryUnlink(m.tempPath);
      if (failedFiles.length > 0) {
        return {
          ok: false as const, status: 500, rolledBack: false, backupId: bkp.record.backupId,
          error: `${errMsg}. Además tampoco se pudo restaurar (${failedFiles.join(', ')}); la copia de respaldo y tx-pending.json se conservaron.`,
        };
      }
      if (!backupArchived && fs.existsSync(bkp.dir)) {
        try { archiveDir(args.slotDir, `failed_${bkp.record.backupId}`, bkp.dir); backupArchived = true; } catch {}
      }
      tryUnlink(txPath);
      try { deps.invalidateDirCache?.(clipsDir); } catch {}
      return { ok: false as const, status, error: errMsg, rolledBack: true, backupId: bkp.record.backupId };
    };

    try {
      // Phase 1: Stage incoming files as `.hm_remake_tmp` inside clipsDir & verify SHA-256
      for (let i = 0; i < args.incoming.length; i++) {
        const spec = args.incoming[i];
        const finalPath = path.join(clipsDir, spec.targetName);
        if (!isInsideDir(finalPath, clipsDir)) throw new Error(`Ruta destino inválida (${spec.targetName}).`);
        const partPath = path.join(clipsDir, `.hm_remake_${txId}_${i}_${spec.targetName}.part`);
        const sha = copyFsyncSha(spec.srcPath, partPath, spec.expectedSha);
        if (spec.minSizeBytes && fs.statSync(partPath).size < spec.minSizeBytes) {
          throw new Error(`El archivo preparado es demasiado pequeño (${spec.targetName}).`);
        }
        partPaths.push(partPath);
        staged.push({ ...spec, partPath, finalPath, sha });
      }
      const primaryVidSpec = staged.find((s) => s.kind === 'primary_video')!;
      const primaryFrmSpec = staged.find((s) => s.kind === 'frame');

      // Phase 2: Pre-register all target paths & expected SHAs in WAL BEFORE moving/renaming!
      placedFiles = staged.map((s) => ({ path: s.finalPath, expectedSha: s.sha }));
      const oldEntries = [
        ...args.active.videos.map((v, i) => ({ full: v.fullPath, bkpCopy: path.join(bkp.dir, i === 0 ? bkp.record.videoBackupFileName : bkp.record.extraVideos[i - 1]?.backupName || ''), sha: i === 0 ? bkp.record.videoSha256 : bkp.record.extraVideos[i - 1]?.sha256 || '' })),
        ...args.active.frames.map((f, i) => ({ full: f.fullPath, bkpCopy: path.join(bkp.dir, bkp.record.frames[i]?.backupName || ''), sha: bkp.record.frames[i]?.sha256 || '' })),
      ];
      const tx: PendingTx = {
        txId, docId, docRoot, clipsDir, clipNumber: args.clipNumber,
        action: args.backupReason === 'replaced_by_approve' ? 'approve' : 'rollback',
        backupId: bkp.record.backupId, backupDir: bkp.dir, stagingDir: args.stagingDir,
        stage: 'moving', movedPrev, partPaths, placedFiles,
        clipRawLines: bkp.record.clipRawLines, textSnapshot: bkp.record.textSnapshot,
      };
      for (let i = 0; i < oldEntries.length; i++) {
        const o = oldEntries[i];
        const tempPath = path.join(clipsDir, `.hm_remake_prev_${txId}_${i}_${path.basename(o.full)}.tmp`);
        movedPrev.push({ originalPath: o.full, tempPath, backupCopyPath: o.bkpCopy, expectedSha: o.sha });
      }
      // R4 #1: verify EVERY original file still matches the backed-up SHA-256 right before moving anything or writing WAL!
      for (const m of movedPrev) {
        if (fs.existsSync(m.originalPath) && !verifyShaSync(m.originalPath, m.expectedSha)) {
          for (const p of partPaths) tryUnlink(p);
          if (!backupArchived && fs.existsSync(bkp.dir)) {
            try { archiveDir(args.slotDir, `failed_${bkp.record.backupId}`, bkp.dir); backupArchived = true; } catch {}
          }
          return {
            ok: false, status: 409, rolledBack: false, backupId: bkp.record.backupId,
            error: `El archivo actual (${path.basename(m.originalPath)}) cambió mientras se preparaba el respaldo; se conservó intacto.`,
          };
        }
      }
      writeJsonAtomic(txPath, tx);
      for (const m of movedPrev) if (fs.existsSync(m.originalPath)) fs.renameSync(m.originalPath, m.tempPath);
      if (args.runHooks && deps.beforeCommitRename) {
        await deps.beforeCommitRename({
          docId, clipNumber: args.clipNumber, finalVideoPath: primaryVidSpec.finalPath,
          finalFramePath: primaryFrmSpec?.finalPath || '', partVideoPath: primaryVidSpec.partPath,
          partFramePath: primaryFrmSpec?.partPath || '', movedPrev,
        });
      }

      // Phase 3: Atomic commit renames + SHA verification (all targets already in tx.placedFiles!)
      for (const s of staged) {
        fs.renameSync(s.partPath, s.finalPath);
        clearHidden(s.finalPath);
        touchNow(s.finalPath);
      }
      if (args.runHooks && deps.afterCommitRename) {
        await deps.afterCommitRename({
          docId, clipNumber: args.clipNumber, finalVideoPath: primaryVidSpec.finalPath, finalFramePath: primaryFrmSpec?.finalPath || '',
        });
      }
      const shaOk = deps.verifyFinalVideoSha && args.runHooks
        ? await deps.verifyFinalVideoSha(primaryVidSpec.finalPath, primaryVidSpec.sha)
        : verifyShaSync(primaryVidSpec.finalPath, primaryVidSpec.sha);
      if (!shaOk) return failAndRollback('La verificación SHA-256 del video final falló; se restauró el anterior.');

      // Phase 4: Re-validate clipId & patch documentary JSON WITH `remakeTxId: txId` under doc lock
      const appliedAt = nextMonotonicTs(args.slotDir, docId);
      const upd = args.buildUpdate({ appliedAt, primaryFramePath: primaryFrmSpec?.finalPath || '' });
      const docRes = await withDocLock(docId, async (): Promise<{ ok: true; updatedClip: any } | { ok: false; status?: number; error: string }> => {
        const freshCtx = await deps.resolveDocContext({ docId, folderPath: docRoot });
        if (isErr(freshCtx)) return { ok: false, status: freshCtx.status, error: freshCtx.error };
        const freshClip = Array.isArray(freshCtx.doc?.clips) ? freshCtx.doc.clips.find((c: any) => Number(c?.clipNumber) === args.clipNumber) : null;
        if (!freshClip) return { ok: false, status: 404, error: `No se encontró el clip ${args.clipNumber} al confirmar.` };
        if (args.expectedClipId && freshClip.id && String(freshClip.id) !== args.expectedClipId) {
          return { ok: false, status: 409, error: 'El clip cambió de identificador mientras se preparaba el cambio (posible renumeración); operación abortada.' };
        }
        const curRaw = typeof freshCtx.doc?.rawClipsText === 'string' ? freshCtx.doc.rawClipsText : (typeof doc?.rawClipsText === 'string' ? doc.rawClipsText : undefined);
        const nextRaw = args.rawLinePatch ? updateRawClipLines(curRaw, args.clipNumber, args.rawLinePatch) : undefined;
        return deps.applyDocClipUpdate({
          docId, docRoot, clipNumber: args.clipNumber, clipPatch: { ...upd.clipPatch, remakeTxId: txId },
          ...(nextRaw !== undefined ? { rawClipsText: nextRaw } : {}), syncPromptsTxt: upd.syncPromptsTxt,
        });
      });
      if (isErr(docRes)) {
        return failAndRollback(docRes.error || 'No se pudo actualizar el documental; se restauró el clip anterior.', docRes.status || 500);
      }

      // Phase 5: Persist `doc_committed` + postCommit payload so crash recovery can finish texts, state.json & staging archive!
      docCommitted = true;
      const fin = args.buildFinalize({ appliedAt, backupId: bkp.record.backupId, primaryFrameName: primaryFrmSpec?.targetName || '' });
      tx.stage = 'doc_committed';
      tx.postCommit = {
        ...(upd.syncPromptsTxt && args.rawLinePatch ? { rawLinePatch: args.rawLinePatch } : {}),
        currentMeta: fin.currentMeta,
        appliedAt,
        ...(args.archiveStagingPrefix ? { archiveStagingPrefix: args.archiveStagingPrefix } : {}),
      };
      writeJsonAtomic(txPath, tx);
      let postOk = true;
      if (upd.syncPromptsTxt && args.rawLinePatch) {
        tx.promptsPatched = true;
        try { writeJsonAtomic(txPath, tx); } catch {}
        const pr = patchPromptsTxt(docRoot, args.clipNumber, args.rawLinePatch);
        if (isErr(pr)) postOk = false;
      }
      for (const m of movedPrev) tryUnlink(m.tempPath);
      try { writeJsonAtomic(path.join(args.slotDir, 'state.json'), { docId, clipNumber: args.clipNumber, updatedAt: appliedAt, current: fin.currentMeta } satisfies StoredState); } catch { postOk = false; }
      try { fin.afterSuccess?.(); } catch { postOk = false; }
      try { deps.cleanupDerivedCaches?.(clipsDir, args.clipNumber); } catch {}
      try { deps.invalidateDirCache?.(clipsDir); } catch {}
      if (postOk) tryUnlink(txPath);

      return {
        ok: true, backupId: bkp.record.backupId, appliedAt,
        fileName: primaryVidSpec.targetName, url: serveFolderUrl(primaryVidSpec.finalPath),
        frameFileName: primaryFrmSpec?.targetName || '', frameUrl: primaryFrmSpec ? serveFolderUrl(primaryFrmSpec.finalPath) : '',
        sha256: primaryVidSpec.sha, updatedClip: docRes.updatedClip,
        slot: readSlot(deps.storeDir, docId, args.clipNumber),
      };
    } catch (err: any) {
      return failAndRollback(err?.message || 'Error inesperado reemplazando el clip.');
    }
  };

  // --- Public Methods ---
  const stageCandidate: ClipRemakeManager['stageCandidate'] = async (input) => {
    const n = parseClipNumber(input.clipNumber);
    if (!n) return { ok: false, status: 400, error: 'Número de clip inválido.' };
    const ctx = await resolveValidDoc(input);
    if (isErr(ctx)) return { ok: false, status: ctx.status, error: ctx.error };
    const isUpload = Boolean(input.uploadedTempPath);
    const vSrc = validateSourceFile(
      isUpload ? input.uploadedTempPath : input.filePath, deps.allowedSourceRoots, VIDEO_EXTS,
      minVideoBytes, maxVideoBytes, deps.isDatalessStub, isUpload
    );
    if (isErr(vSrc)) return { ok: false, status: vSrc.status, error: vSrc.error };
    const probed = await probe(vSrc.realPath);
    if (isErr(probed)) return { ok: false, status: 400, error: probed.error };

    let vFrame: ReturnType<typeof validateSourceFile> | null = null;
    if (input.initialFramePath) {
      vFrame = validateSourceFile(input.initialFramePath, deps.allowedSourceRoots, IMAGE_EXTS, 100, 30 * 1024 * 1024, deps.isDatalessStub, false);
      if (isErr(vFrame)) return { ok: false, status: vFrame.status, error: vFrame.error };
    }
    const creditRes = sanitizePartialCredit(input.archiveCredit);
    if (isErr(creditRes)) return { ok: false, status: 400, error: creditRes.error };

    const stagedOut = await withSafeSlotLock(ctx.docRoot, ctx.docId, n, async (): Promise<StageRes> => {
      const slotDir = slotDirPath(deps.storeDir, ctx.docId, n);
      await recoverPendingTx(slotDir);
      const existingClip = Array.isArray(ctx.doc?.clips) ? ctx.doc.clips.find((c: any) => Number(c?.clipNumber) === n) : null;
      if (!existingClip) return { ok: false, status: 404, error: `No se encontró el clip ${n} en el documental.` };

      const stagingDir = path.join(slotDir, 'staging');
      const tmpDir = path.join(slotDir, `_staging_tmp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        const origName = input.originalFileName && !hasTraversal(path.basename(input.originalFileName)) ? path.basename(input.originalFileName) : vSrc.originalName;
        const origin = normalizeClipRemakeOrigin(input.origin ?? origName);
        const videoFileName = `candidate${VIDEO_EXTS.has(vSrc.ext) ? vSrc.ext : '.mp4'}`;
        const sha = copyFsyncSha(vSrc.realPath, path.join(tmpDir, videoFileName));
        let posterFileName = 'candidate_poster.jpg';
        if (vFrame?.ok) {
          posterFileName = `candidate_poster${vFrame.ext === '.jpeg' ? '.jpg' : vFrame.ext}`;
          copyFsyncSha(vFrame.realPath, path.join(tmpDir, posterFileName));
        } else {
          const pr = await extractPoster(path.join(tmpDir, videoFileName), path.join(tmpDir, posterFileName));
          if (isErr(pr)) return { ok: false, status: 400, error: pr.error };
        }
        const prop = buildProposedName(n, input.proposedFileName, origName, origin, vSrc.ext);
        const rec: StoredCandidate = {
          candidateId: `cand_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          docId: ctx.docId, clipNumber: n, ...(existingClip.id ? { clipId: String(existingClip.id) } : {}),
          stagedAt: nextMonotonicTs(slotDir, ctx.docId), installedBy: String(input.installedBy || 'Usuario').trim().slice(0, 80) || 'Usuario',
          origin, reviewResult: normalizeClipRemakeReviewResult(input.reviewResult),
          ...(input.note ? { note: String(input.note).trim().slice(0, 600) } : {}),
          originalFileName: origName, proposedFileName: prop.name, hasExplicitProposedName: prop.explicit,
          sha256: sha, mediaInfo: probed.mediaInfo, videoFileName, posterFileName, posterIsCustom: Boolean(vFrame?.ok),
          ...(sanitizeTextPatch(input.textPatch) ? { textPatch: sanitizeTextPatch(input.textPatch) } : {}),
          ...(creditRes.credit ? { archiveCredit: creditRes.credit } : {}),
        };
        writeJsonAtomic(path.join(tmpDir, 'meta.json'), rec);
        if (fs.existsSync(stagingDir)) {
          const prevCand = readCand(slotDir, ctx.docId);
          archiveDir(slotDir, prevCand?.candidateId || `superseded_${Date.now()}`, stagingDir);
        }
        fs.renameSync(tmpDir, stagingDir);
        return { ok: true, status: 200, autoApproved: false, candidate: toCandSummary(rec), slot: readSlot(deps.storeDir, ctx.docId, n) };
      } catch (err: any) {
        tryRmDir(tmpDir);
        return { ok: false, status: 500, error: err?.message || 'Error preparando el clip de prueba.' };
      }
    });
    if (isErr(stagedOut) || !input.autoApprove) return stagedOut;
    if (stagedOut.autoApproved) return stagedOut;
    const app = await approveCandidate({
      docId: ctx.docId, folderPath: ctx.docRoot, clipNumber: n,
      candidateId: stagedOut.candidate.candidateId, approvedBy: input.installedBy, note: input.note,
      textPatch: input.textPatch, archiveCredit: input.archiveCredit, reviewResult: input.reviewResult as any,
    });
    if (isErr(app)) return { ok: false, status: app.status, error: app.error, autoApproved: false, rolledBack: app.rolledBack, backupId: app.backupId, candidate: stagedOut.candidate };
    return { ok: true, status: 200, autoApproved: true, candidate: stagedOut.candidate, applied: app, slot: app.slot };
  };

  const approveCandidate: ClipRemakeManager['approveCandidate'] = async (input) => {
    const n = parseClipNumber(input.clipNumber);
    if (!n) return { ok: false, status: 400, error: 'Número de clip inválido.', rolledBack: false };
    const reqCandId = cleanToken(input.candidateId);
    if (!reqCandId) return { ok: false, status: 400, error: 'Debes indicar candidateId para aprobar.', rolledBack: false };
    const ctx = await resolveValidDoc(input);
    if (isErr(ctx)) return { ok: false, status: ctx.status, error: ctx.error, rolledBack: false };

    return withSafeSlotLock(ctx.docRoot, ctx.docId, n, async () => {
      const slotDir = slotDirPath(deps.storeDir, ctx.docId, n);
      await recoverPendingTx(slotDir);
      const cand = readCand(slotDir, ctx.docId);
      if (!cand) return { ok: false, status: 404, error: 'No hay prueba pendiente para aprobar.', rolledBack: false };
      if (cand.candidateId !== reqCandId) return { ok: false, status: 409, error: 'La prueba indicada ya no es la activa (posible reemplazo); recarga y vuelve a revisar.', rolledBack: false };
      const existingClip = Array.isArray(ctx.doc?.clips) ? ctx.doc.clips.find((c: any) => Number(c?.clipNumber) === n) : null;
      if (!existingClip) return { ok: false, status: 404, error: `No se encontró el clip ${n} en el documental.`, rolledBack: false };
      if (cand.clipId && existingClip.id && String(existingClip.id) !== cand.clipId) {
        return { ok: false, status: 409, error: 'El clip cambió de identificador desde que se preparó la prueba (posible renumeración); descártala y vuelve a subirla.', rolledBack: false };
      }
      const stagingDir = path.join(slotDir, 'staging');
      const candVid = path.join(stagingDir, cand.videoFileName);
      const candPoster = path.join(stagingDir, cand.posterFileName);
      if (!fs.existsSync(candVid) || !verifyShaSync(candVid, cand.sha256)) {
        return { ok: false, status: 409, error: 'El video de prueba cambió o no está disponible; vuelve a subirlo.', rolledBack: false };
      }
      const inCredit = sanitizePartialCredit(input.archiveCredit);
      if (isErr(inCredit)) return { ok: false, status: 400, error: inCredit.error, rolledBack: false };
      const hasAnyCredit = Boolean(cand.archiveCredit && Object.keys(cand.archiveCredit).length) || Boolean(inCredit.credit && Object.keys(inCredit.credit).length);
      let archiveCredit: ClipRemakeArchiveCredit | undefined;
      if (cand.origin === 'archivo' || hasAnyCredit) {
        const merged = { ...(cand.archiveCredit || {}), ...(inCredit.credit || {}) };
        const validated = validateCompleteArchiveCredit(merged);
        if (isErr(validated)) return { ok: false, status: 400, error: validated.error, rolledBack: false };
        archiveCredit = validated.credit;
      }

      const active = scanActive(ctx.clipsDir, n);
      if (isErr(active)) return { ok: false, status: active.status, error: active.error, rolledBack: false };

      const targetVidName = cand.hasExplicitProposedName ? cand.proposedFileName : (active.videos[0]?.entry || cand.proposedFileName);
      if (deps.matchVideoClipNumber(targetVidName) !== n) {
        return { ok: false, status: 400, error: `El nombre propuesto "${targetVidName}" no corresponde al clip ${n}.`, rolledBack: false };
      }
      const targetFrmName = active.frames[0]?.entry || `${padClip(n)}_Imagen_Inicial_${slugify(targetVidName.replace(/\.[^.]+$/, ''), 32)}.jpg`;
      const mergedPatch: ClipRemakeTextPatch = { ...(cand.textPatch || {}), ...(sanitizeTextPatch(input.textPatch) || {}) };
      if (!fs.existsSync(candPoster)) {
        const pr = await extractPoster(candVid, candPoster);
        if (isErr(pr)) return { ok: false, status: 500, error: pr.error || 'No se pudo generar la portada del video de prueba.', rolledBack: false };
      }
      const incoming: SwapFile[] = [{ kind: 'primary_video', srcPath: candVid, targetName: targetVidName, expectedSha: cand.sha256, minSizeBytes: minVideoBytes }];
      if (fs.existsSync(candPoster)) incoming.push({ kind: 'frame', srcPath: candPoster, targetName: targetFrmName, minSizeBytes: 100 });

      const rawLinePatch = {
        imageLine: typeof mergedPatch.imagePrompt === 'string' && mergedPatch.imagePrompt.trim() ? mergedPatch.imagePrompt : undefined,
        videoLine: typeof mergedPatch.videoPrompt === 'string' && mergedPatch.videoPrompt.trim() ? mergedPatch.videoPrompt : undefined,
      };
      const installedBy = String(cand.installedBy || input.approvedBy || 'Usuario').trim().slice(0, 80);
      const reviewResult = input.reviewResult ? normalizeClipRemakeReviewResult({ ...cand.reviewResult, ...input.reviewResult }) : cand.reviewResult;

      const swap = await executeClipSwap({
        ctx, slotDir, clipNumber: n, existingClip, expectedClipId: cand.clipId || (existingClip.id ? String(existingClip.id) : undefined), active,
        backupReason: 'replaced_by_approve', replacedByCandidateId: cand.candidateId, backupNote: input.note ?? cand.note,
        incoming, runHooks: true, stagingDir, archiveStagingPrefix: `approved_${cand.candidateId}`, rawLinePatch,
        buildUpdate: ({ appliedAt, primaryFramePath }) => {
          const clipPatch: Record<string, any> = {
            ...mergedPatch, videoSavedFileName: targetVidName, videoReady: true, recreated: true,
            discardedVideoFileName: undefined, rejectedGeminiVideo: undefined,
            ...(primaryFramePath ? { imageReady: true, videoFrames: [serveFolderUrl(primaryFramePath)] } : {}),
            ...(cand.origin === 'archivo' && archiveCredit
              ? { brollOrigin: 'archive', archiveStatus: 'found', archiveImage: toArchiveImage(archiveCredit) }
              : archiveCredit
                ? { brollOrigin: 'archive', archiveStatus: 'found', archiveImage: toArchiveImage(archiveCredit) }
                : { brollOrigin: undefined, archiveStatus: undefined, archiveImage: undefined }),
            remakeAppliedAt: appliedAt,
          };
          return { clipPatch, syncPromptsTxt: Boolean(rawLinePatch.imageLine || rawLinePatch.videoLine) };
        },
        buildFinalize: ({ appliedAt, backupId, primaryFrameName }) => ({
          currentMeta: {
            appliedAt, action: 'approve', installedBy, origin: cand.origin, reviewResult,
            ...(input.note || cand.note ? { note: String(input.note || cand.note).trim() } : {}),
            videoFileName: targetVidName, videoSha256: cand.sha256,
            ...(primaryFrameName ? { frameFileName: primaryFrameName } : {}), backupId,
            ...(archiveCredit ? { archiveCredit } : {}),
          },
          afterSuccess: () => { if (fs.existsSync(stagingDir)) archiveDir(slotDir, `approved_${cand.candidateId}`, stagingDir); },
        }),
      });
      if (isErr(swap)) return swap;
      return { ok: true, status: 200, clipNumber: n, ...swap };
    });
  };

  const rollbackToPrevious: ClipRemakeManager['rollbackToPrevious'] = async (input) => {
    const n = parseClipNumber(input.clipNumber);
    if (!n) return { ok: false, status: 400, error: 'Número de clip inválido.', rolledBack: false };
    const reqBkpId = cleanToken(input.backupId);
    if (!reqBkpId) return { ok: false, status: 400, error: 'Debes indicar backupId para volver al anterior.', rolledBack: false };
    const ctx = await resolveValidDoc(input);
    if (isErr(ctx)) return { ok: false, status: ctx.status, error: ctx.error, rolledBack: false };

    return withSafeSlotLock(ctx.docRoot, ctx.docId, n, async () => {
      const slotDir = slotDirPath(deps.storeDir, ctx.docId, n);
      await recoverPendingTx(slotDir);
      const target = readBackups(slotDir, ctx.docId).find((b) => b.backupId === reqBkpId);
      if (!target) return { ok: false, status: 404, error: 'No se encontró la copia de respaldo solicitada.', rolledBack: false };
      const existingClip = Array.isArray(ctx.doc?.clips) ? ctx.doc.clips.find((c: any) => Number(c?.clipNumber) === n) : null;
      if (!existingClip) return { ok: false, status: 404, error: `No se encontró el clip ${n} en el documental.`, rolledBack: false };
      if (target.clipId && existingClip.id && String(existingClip.id) !== target.clipId) {
        return { ok: false, status: 409, error: 'El clip cambió de identificador respecto al respaldo (posible renumeración); restauración bloqueada.', rolledBack: false };
      }
      const bkpDir = path.join(slotDir, 'backups', target.backupId);
      const vidPath = path.join(bkpDir, target.videoBackupFileName);
      if (!target.hasVideo || !fs.existsSync(vidPath)) return { ok: false, status: 404, error: 'El archivo de video del respaldo no está disponible.', rolledBack: false };
      try {
        const st = fs.statSync(vidPath);
        if (deps.isDatalessStub?.(target.videoBackupFileName, st)) return { ok: false, status: 503, error: 'La copia de respaldo está en iCloud sin descargar.', rolledBack: false };
      } catch { return { ok: false, status: 404, error: 'No se pudo leer el respaldo.', rolledBack: false }; }
      if (!verifyShaSync(vidPath, target.videoSha256)) return { ok: false, status: 409, error: 'La copia de respaldo no coincide con su huella SHA-256.', rolledBack: false };

      const active = scanActive(ctx.clipsDir, n);
      if (isErr(active)) return { ok: false, status: active.status, error: active.error, rolledBack: false };

      const incoming: SwapFile[] = [{ kind: 'primary_video', srcPath: vidPath, targetName: target.videoFileName, expectedSha: target.videoSha256, minSizeBytes: minVideoBytes }];
      // Skeptic #5: verify EVERY backed-up extra video and frame exists, is local, and matches its SHA-256 BEFORE moving active files!
      for (const ev of target.extraVideos || []) {
        const p = path.join(bkpDir, ev.backupName);
        if (!fs.existsSync(p)) return { ok: false, status: 409, error: `Falta el video adicional del respaldo (${ev.originalName}); restauración abortada.`, rolledBack: false };
        if (deps.isDatalessStub?.(ev.backupName, fs.statSync(p))) return { ok: false, status: 503, error: `El respaldo (${ev.originalName}) está en iCloud sin descargar.`, rolledBack: false };
        if (!verifyShaSync(p, ev.sha256)) return { ok: false, status: 409, error: `La huella del respaldo (${ev.originalName}) no coincide; restauración abortada.`, rolledBack: false };
        incoming.push({ kind: 'extra_video', srcPath: p, targetName: ev.originalName, expectedSha: ev.sha256 });
      }
      for (const fr of target.frames || []) {
        const p = path.join(bkpDir, fr.backupName);
        if (!fs.existsSync(p)) return { ok: false, status: 409, error: `Falta la imagen del respaldo (${fr.originalName}); restauración abortada.`, rolledBack: false };
        if (deps.isDatalessStub?.(fr.backupName, fs.statSync(p))) return { ok: false, status: 503, error: `La imagen del respaldo (${fr.originalName}) está en iCloud sin descargar.`, rolledBack: false };
        if (!verifyShaSync(p, fr.sha256)) return { ok: false, status: 409, error: `La huella de la imagen del respaldo (${fr.originalName}) no coincide; restauración abortada.`, rolledBack: false };
        incoming.push({ kind: 'frame', srcPath: p, targetName: fr.originalName, expectedSha: fr.sha256, minSizeBytes: 100 });
      }
      const rawLinePatch = buildRestorePatch(target.clipRawLines, target.textSnapshot);

      const swap = await executeClipSwap({
        ctx, slotDir, clipNumber: n, existingClip, expectedClipId: target.clipId || (existingClip.id ? String(existingClip.id) : undefined), active,
        backupReason: 'replaced_by_rollback', backupNote: input.note,
        incoming, runHooks: false, rawLinePatch,
        buildUpdate: ({ appliedAt }) => {
          const snap = target.previousClipSnapshot || {};
          const clipPatch: Record<string, any> = {
            imagePrompt: snap.imagePrompt, videoPrompt: snap.videoPrompt, visualExplanation: snap.visualExplanation,
            narrationSegment: snap.narrationSegment, auditReason: snap.auditReason, isStaticBroll: snap.isStaticBroll,
            brollCameraMotion: snap.brollCameraMotion, videoSavedFileName: target.videoFileName,
            videoReady: snap.videoReady ?? true, imageReady: snap.imageReady ?? Boolean(target.frames.length),
            videoFrames: snap.videoFrames, recreated: snap.recreated ?? false,
            discardedVideoFileName: snap.discardedVideoFileName, rejectedGeminiVideo: snap.rejectedGeminiVideo,
            brollOrigin: target.archiveCredit ? 'archive' : snap.brollOrigin,
            archiveStatus: target.archiveCredit ? 'found' : snap.archiveStatus,
            archiveImage: target.archiveCredit ? toArchiveImage(target.archiveCredit) : snap.archiveImage,
            remakeAppliedAt: appliedAt,
          };
          return { clipPatch, syncPromptsTxt: Boolean(rawLinePatch.imageLine || rawLinePatch.videoLine) };
        },
        buildFinalize: ({ appliedAt, backupId, primaryFrameName }) => ({
          currentMeta: {
            appliedAt, action: 'rollback', installedBy: String(input.rolledBackBy || target.installedBy || 'Usuario').trim().slice(0, 80),
            origin: target.origin, reviewResult: target.reviewResult,
            ...(input.note ? { note: String(input.note).trim() } : {}),
            videoFileName: target.videoFileName, videoSha256: target.videoSha256,
            ...(primaryFrameName ? { frameFileName: primaryFrameName } : {}), backupId: target.backupId,
            ...(target.archiveCredit ? { archiveCredit: target.archiveCredit } : {}),
          },
        }),
      });
      if (isErr(swap)) return swap;
      return {
        ok: true, status: 200, clipNumber: n, fileName: swap.fileName, url: swap.url,
        frameFileName: swap.frameFileName, frameUrl: swap.frameUrl, sha256: swap.sha256,
        restoredBackupId: target.backupId, savedCurrentAsBackupId: swap.backupId,
        appliedAt: swap.appliedAt, updatedClip: swap.updatedClip, slot: swap.slot,
      };
    });
  };

  const discardCandidate: ClipRemakeManager['discardCandidate'] = async (input) => {
    const n = parseClipNumber(input.clipNumber);
    if (!n) return { ok: false, status: 400, error: 'Número de clip inválido.' };
    const ctx = await resolveValidDoc(input);
    if (isErr(ctx)) return { ok: false, status: ctx.status, error: ctx.error };
    return withSafeSlotLock(ctx.docRoot, ctx.docId, n, async () => {
      const slotDir = slotDirPath(deps.storeDir, ctx.docId, n);
      await recoverPendingTx(slotDir);
      const cand = readCand(slotDir, ctx.docId);
      if (!cand) return { ok: false, status: 404, error: 'No hay prueba pendiente para descartar.' };
      if (input.candidateId && cand.candidateId !== cleanToken(input.candidateId)) {
        return { ok: false, status: 404, error: 'La prueba indicada ya no coincide con la activa.' };
      }
      const archivedDir = archiveDir(slotDir, `discarded_${cand.candidateId}`, path.join(slotDir, 'staging'));
      try {
        writeJsonAtomic(path.join(archivedDir, 'discard.json'), {
          discardedAt: Date.now(), discardedBy: String(input.discardedBy || 'Usuario').trim(),
          reason: String(input.reason || '').trim(),
        });
      } catch {}
      return { ok: true, status: 200, clipNumber: n, discardedCandidateId: cand.candidateId, archivedDir, slot: readSlot(deps.storeDir, ctx.docId, n) };
    });
  };

  const listSlots: ClipRemakeManager['listSlots'] = async (input) => {
    const ctx = await resolveValidDoc(input);
    if (isErr(ctx)) return { ok: false, status: ctx.status, error: ctx.error };
    if (input.clipNumber !== undefined) {
      const n = parseClipNumber(input.clipNumber);
      if (!n) return { ok: false, status: 400, error: 'Número de clip inválido.' };
      const slot = readSlot(deps.storeDir, ctx.docId, n);
      return { ok: true, status: 200, docId: ctx.docId, slots: [slot], byClip: { [n]: slot }, slot };
    }
    const docDir = path.join(deps.storeDir, 'clip-remakes', ctx.docId);
    const nums = fs.existsSync(docDir)
      ? fs.readdirSync(docDir).map((x) => x.match(/^clip-0*(\d+)$/)).filter(Boolean).map((m) => Number.parseInt(m![1], 10)).sort((a, b) => a - b)
      : [];
    const slots: ClipRemakeSlotSummary[] = [];
    const byClip: Record<number, ClipRemakeSlotSummary> = {};
    for (const n of nums) {
      const s = readSlot(deps.storeDir, ctx.docId, n);
      if (s.candidate || s.current || s.backups.length > 0) { slots.push(s); byClip[n] = s; }
    }
    return { ok: true, status: 200, docId: ctx.docId, slots, byClip };
  };

  const resolveMediaFile: ClipRemakeManager['resolveMediaFile'] = (input) => {
    const docId = cleanToken(input.docId);
    if (!docId) return { ok: false, status: 403, error: 'docId inválido.' };
    const n = parseClipNumber(input.clipNumber);
    if (!n) return { ok: false, status: 400, error: 'clipNumber inválido.' };
    const kind = String(input.kind || '').trim().toLowerCase();
    const asset = String(input.asset || '').trim().toLowerCase();
    const slotDir = slotDirPath(deps.storeDir, docId, n);
    let filePath = '';
    if (kind === 'staging' || kind === 'candidate' || kind === 'candidate_poster') {
      const cand = readCand(slotDir, docId);
      if (!cand) return { ok: false, status: 404, error: 'No hay prueba activa.' };
      if (input.id !== undefined && String(input.id) !== '') {
        if (hasTraversal(input.id)) return { ok: false, status: 403, error: 'Identificador inválido.' };
        const cid = cleanToken(input.id);
        if (!cid) return { ok: false, status: 400, error: 'Identificador de prueba inválido.' };
        if (cid !== cand.candidateId) return { ok: false, status: 404, error: 'Prueba no encontrada.' };
      }
      const isPoster = kind === 'candidate_poster' || asset === 'poster';
      filePath = path.join(slotDir, 'staging', isPoster ? cand.posterFileName : cand.videoFileName);
    } else if (kind === 'backup' || kind === 'backup_poster') {
      if (hasTraversal(input.id)) return { ok: false, status: 403, error: 'Identificador inválido.' };
      const bkpId = cleanToken(input.id);
      if (!bkpId) return { ok: false, status: 400, error: 'Falta id de respaldo válido.' };
      const bkp = readJson<StoredBackup>(path.join(slotDir, 'backups', bkpId, 'meta.json'));
      if (!bkp || bkp.docId !== docId) return { ok: false, status: 404, error: 'Respaldo no encontrado.' };
      const isPoster = kind === 'backup_poster' || asset === 'poster';
      const relName = isPoster ? bkp.posterBackupFileName : bkp.videoBackupFileName;
      if (!relName) return { ok: false, status: 404, error: 'Archivo no disponible en el respaldo.' };
      filePath = path.join(slotDir, 'backups', bkpId, relName);
    } else {
      return { ok: false, status: 400, error: 'Tipo de media inválido.' };
    }
    if (!isInsideDir(filePath, slotDir)) return { ok: false, status: 403, error: 'Ruta fuera del directorio permitido.' };
    let st: fs.Stats;
    try { st = fs.statSync(filePath); } catch { return { ok: false, status: 404, error: 'Archivo no encontrado.' }; }
    if (!st.isFile()) return { ok: false, status: 404, error: 'Archivo no disponible.' };
    const ext = path.extname(filePath).toLowerCase();
    return {
      ok: true, filePath, contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
      sizeBytes: st.size, mtimeMs: st.mtimeMs, isVideo: VIDEO_EXTS.has(ext),
    };
  };

  return { stageCandidate, approveCandidate, rollbackToPrevious, discardCandidate, listSlots, resolveMediaFile };
}
