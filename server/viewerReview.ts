/**
 * Revisión «como espectador» en Gemini web (orden literal de Raydel, 12/29/2026 5:54 PM).
 *
 * Totalmente aparte de la revisión técnica de errores (`docReviewGemini.ts` y `shortReview.ts`):
 * - Abre un **chat nuevo** en Gemini web sin guion, sin notas y sin opinión del agente.
 * - Pide actuar como una persona cualquiera que ve el video por primera vez en su teléfono.
 * - Pregunta exactamente las 7 preguntas pedidas:
 *   1. ¿De qué trata?
 *   2. ¿Dónde te aburriste o te habrías ido (segundo exacto)?
 *   3. ¿Lo verías completo?
 *   4. ¿Qué no entendiste?
 *   5. ¿Qué te habría gustado ver?
 *   6. ¿Lo compartirías?
 *   7. Nota del 1 al 10.
 * - Respeta un intervalo mínimo estricto de 5 s entre pedidos (además del `geminiSendSpacer` global).
 * - Guarda los resultados aislados por tipo y alcance, con resumen listo para `cola-videos`.
 * - Interruptor global y por documental (`viewer-review/config.json`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runLow, type RunPriority } from './docReview';
import { DOC_REVIEW_GEMINI_STAGE, isGeminiLimitText, isGeminiShortFailure } from './docReviewGemini';

export type ViewerReviewKind = 'documental' | 'viral' | 'trailer' | 'dyk' | 'format_explorer' | 'pov_contemplative';

export const VIEWER_REVIEW_KINDS: readonly ViewerReviewKind[] = [
  'documental',
  'viral',
  'trailer',
  'dyk',
  'format_explorer',
  'pov_contemplative',
] as const;

export const VIEWER_REVIEW_COMMAND_PREFIX = 'viewerrev-';
export const VIEWER_REVIEW_MIN_SPACING_MS = 5_000;
export const VIEWER_REVIEW_MAX_CHUNK_SEC = 295;
export const VIEWER_REVIEW_MAX_SINGLE_SEC = 300;
export const VIEWER_REVIEW_LIGHT_OVER_BYTES = 70 * 1024 * 1024;
export const VIEWER_REVIEW_QUEUE_MAX = 40;
export const VIEWER_REVIEW_ORDER_TIMEOUT_MS = 20 * 60 * 1000;
export const VIEWER_REVIEW_WAIT_MAX_MS = 3 * 60 * 60 * 1000;

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SAFE_CLIP_RE = /^[A-Za-z0-9_.:~-]{1,120}$/;
const SAFE_TRAILER_ID_RE = /^doc-[A-Za-z0-9_-]{1,116}$/;

export function isViewerReviewKind(v: unknown): v is ViewerReviewKind {
  return typeof v === 'string' && (VIEWER_REVIEW_KINDS as readonly string[]).includes(v);
}

const isSafeId = (v: unknown): v is string => typeof v === 'string' && SAFE_ID_RE.test(v.trim());
const isSafeClipId = (v: unknown): v is string => typeof v === 'string' && SAFE_CLIP_RE.test(v.trim()) && !v.includes('..');
const safeSlug = (v: string): string => {
  const clean = String(v || '').replace(/[^A-Za-z0-9_-]/g, '_');
  return clean === v ? clean : `${clean}.${crypto.createHash('sha1').update(v).digest('hex').slice(0, 8)}`;
};

const clock = (sec: number): string => {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
};

const parseClockToSec = (raw: string): number | null => {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(raw || '').trim());
  if (!m) return null;
  if (m[3] !== undefined) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number(m[1]) * 60 + Number(m[2]);
};

const shiftTimestampsInText = (text: string, offsetSec: number): string => {
  if (!text || offsetSec <= 0) return text;
  return text.replace(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g, (hit) => {
    const sec = parseClockToSec(hit);
    return sec === null ? hit : clock(sec + offsetSec);
  });
};

const nyDateText = (ms: number): string => {
  try {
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
    return `${get('month')}/${get('day')}/${get('year')} ${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()}`;
  } catch {
    return new Date(ms).toISOString();
  }
};

function readJsonSafe(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomicSync(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function isRegularFileInside(rootDir: string, candidate: string, requireMp4 = true): boolean {
  try {
    if (!rootDir || !candidate) return false;
    const absRoot = path.resolve(rootDir);
    const absCand = path.resolve(candidate);
    if (requireMp4 && !/\.mp4$/i.test(absCand)) return false;
    const rst = fs.lstatSync(absRoot);
    if (!rst.isDirectory() || rst.isSymbolicLink()) return false;
    const cst = fs.lstatSync(absCand);
    if (!cst.isFile() || cst.isSymbolicLink()) return false;
    const realRoot = fs.realpathSync(absRoot);
    const realCand = fs.realpathSync(absCand);
    const rel = path.relative(realRoot, realCand);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function isSafeDir(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function sha256OfFile(file: string): string {
  try {
    if (!file || !fs.statSync(file).isFile()) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Global & per-document switch config
// ---------------------------------------------------------------------------

export interface ViewerReviewConfig {
  enabled: boolean;
  docSwitches: Record<string, boolean>;
  updatedAt: number;
}

export const viewerReviewConfigFile = (storeDir: string): string =>
  path.join(storeDir, 'viewer-review', 'config.json');

export function readViewerReviewConfig(storeDir: string): ViewerReviewConfig {
  const file = viewerReviewConfigFile(storeDir);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return { enabled: true, docSwitches: {}, updatedAt: 0 };
  } catch {
    return { enabled: true, docSwitches: {}, updatedAt: 0 };
  }
  const raw = readJsonSafe(file);
  if (!raw || typeof raw !== 'object') return { enabled: true, docSwitches: {}, updatedAt: 0 };
  const docSwitches: Record<string, boolean> = {};
  if (raw.docSwitches && typeof raw.docSwitches === 'object' && !Array.isArray(raw.docSwitches)) {
    for (const [k, v] of Object.entries(raw.docSwitches)) {
      if (isSafeId(k) && typeof v === 'boolean') docSwitches[k] = v;
    }
  }
  return {
    enabled: raw.enabled !== false,
    docSwitches,
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

export function writeViewerReviewConfig(
  storeDir: string,
  patch: { enabled?: boolean; docId?: string; docEnabled?: boolean | null },
  nowFn: () => number = Date.now
): { ok: true; config: ViewerReviewConfig } | { ok: false; status: number; error: string } {
  const current = readViewerReviewConfig(storeDir);
  const next: ViewerReviewConfig = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    docSwitches: { ...current.docSwitches },
    updatedAt: nowFn(),
  };
  if (patch.docId !== undefined && patch.docId !== '') {
    const cleanDoc = String(patch.docId).trim();
    if (!isSafeId(cleanDoc)) {
      return { ok: false, status: 400, error: 'docId inválido.' };
    }
    if (patch.docEnabled === null) {
      delete next.docSwitches[cleanDoc];
    } else if (typeof patch.docEnabled === 'boolean') {
      next.docSwitches[cleanDoc] = patch.docEnabled;
    } else {
      return { ok: false, status: 400, error: 'docEnabled debe ser true, false o null.' };
    }
  }
  writeJsonAtomicSync(viewerReviewConfigFile(storeDir), next);
  return { ok: true, config: next };
}

export function isViewerReviewEnabledFor(config: ViewerReviewConfig, docId?: string): boolean {
  if (!config.enabled) return false;
  const cleanDoc = String(docId || '').trim();
  if (cleanDoc && typeof config.docSwitches[cleanDoc] === 'boolean') {
    return config.docSwitches[cleanDoc];
  }
  return true;
}

// ---------------------------------------------------------------------------
// Fresh-chat first-time viewer prompt & parser (ZERO context/agent opinion)
// ---------------------------------------------------------------------------

export function buildViewerReviewPrompt(opts: {
  kind: ViewerReviewKind;
  chunkIndex?: number;
  chunkCount?: number;
  chunkStartSec?: number;
  chunkEndSec?: number;
}): string {
  const deviceText =
    opts.kind === 'documental'
      ? 'en tu teléfono o en YouTube'
      : 'en tu teléfono';
  const lines: string[] = [
    `Imagina que eres una persona cualquiera que ve este video por primera vez ${deviceText}, sin saber nada de quién lo hizo ni qué busca.`,
    'No busques fallos técnicos ni hagas una auditoría: responde con honestidad como un espectador real.',
  ];
  if (
    typeof opts.chunkCount === 'number' &&
    opts.chunkCount > 1 &&
    typeof opts.chunkIndex === 'number'
  ) {
    const start = clock(opts.chunkStartSec ?? 0);
    const end = clock(opts.chunkEndSec ?? 0);
    lines.push(
      `Este archivo es el tramo ${opts.chunkIndex + 1} de ${opts.chunkCount} (del ${start} al ${end}); responde solo sobre lo que acabas de ver.`
    );
  }
  lines.push(
    '',
    'Responde en español natural y directo a estas 7 preguntas:',
    '1. ¿De qué trata?',
    '2. ¿Dónde te aburriste o te habrías ido (segundo exacto)?',
    '3. ¿Lo verías completo?',
    '4. ¿Qué no entendiste?',
    '5. ¿Qué te habría gustado ver?',
    '6. ¿Lo compartirías?',
    '7. Nota del 1 al 10.',
    '',
    'Después de tu opinión natural, termina EXACTAMENTE con estas 7 líneas (una por línea, sin nada más después):',
    'TEMA: <una frase clara>',
    'ABURRIMIENTO: <segundo exacto M:SS y por qué, o Ninguno>',
    'COMPLETO: <Sí o No — motivo breve>',
    'CONFUSO: <qué no se entendió, o Todo claro>',
    'FALTO: <qué te habría gustado ver>',
    'COMPARTIR: <Sí o No — motivo breve>',
    'NOTA_ESPECTADOR: <número del 1 al 10>/10'
  );
  return lines.join('\n');
}

export interface ViewerReviewParsed {
  about: string;
  boredAt: string;
  boredTimestamps: string[];
  wouldWatchFull: boolean | null;
  watchFullReason: string;
  unclear: string;
  wantedMore: string;
  wouldShare: boolean | null;
  shareReason: string;
  score: number | null;
  complete: boolean;
}

const stripDecorations = (raw: string): string =>
  String(raw || '')
    .replace(/^\s*[-*•>\d.)]+\s*/, '')
    .replace(/^\*\*|\*\*$/g, '')
    .trim();

const parseYesNo = (raw: string): { value: boolean | null; reason: string } => {
  const clean = String(raw || '').replace(/^[«"'\s]+|[»"'\s]+$/g, '').trim();
  if (!clean) return { value: null, reason: '' };
  const m = /^(s[ií]|yes|claro|totalmente|definitivamente|no|para nada|probablemente no)(?:\s*[—–\-:,.;]\s*(.*))?$/i.exec(clean);
  if (!m) {
    if (/^s[ií]\b/i.test(clean)) return { value: true, reason: clean.replace(/^s[ií]\b[\s—–\-:,.;]*/i, '').trim() };
    if (/^no\b/i.test(clean)) return { value: false, reason: clean.replace(/^no\b[\s—–\-:,.;]*/i, '').trim() };
    return { value: null, reason: clean };
  }
  const word = m[1].toLowerCase();
  const isNo = word === 'no' || word === 'para nada' || word === 'probablemente no';
  return { value: !isNo, reason: String(m[2] || '').trim() };
};

export function parseViewerReviewAnswer(rawText: string): ViewerReviewParsed {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const fields: Record<string, string> = {};
  for (const rawLine of lines) {
    const clean = stripDecorations(rawLine);
    const m = /^\*{0,2}(TEMA|ABURRIMIENTO|COMPLETO|CONFUSO|FALTO|FALT[ÓO]|COMPARTIR|NOTA_ESPECTADOR|NOTA)\*{0,2}\s*:\s*\*{0,2}\s*(.+)$/i.exec(clean);
    if (!m) continue;
    const rawKey = m[1].toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const key = rawKey === 'NOTA' ? 'NOTA_ESPECTADOR' : rawKey;
    fields[key] = m[2].replace(/\*{2}$/, '').trim();
  }

  const about = fields.TEMA || '';
  const boredAt = fields.ABURRIMIENTO || '';
  const boredTimestamps = [...new Set(boredAt.match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g) || [])];
  const full = parseYesNo(fields.COMPLETO || '');
  const share = parseYesNo(fields.COMPARTIR || '');
  const unclear = fields.CONFUSO || '';
  const wantedMore = fields.FALTO || '';

  let score: number | null = null;
  if (fields.NOTA_ESPECTADOR) {
    const rawScore = fields.NOTA_ESPECTADOR.trim();
    const isRangePhrase = /\bdel?\s+\d+(?:[.,]\d+)?\s+al\s+10\b/i.test(rawScore);
    const explicitMatch = !isRangePhrase
      ? /(?:^|[\s:(\[—–\-])(\d+(?:[.,]\d+)?)\s*(?:\/\s*10|de\s*10)\b/i.exec(rawScore)
      : null;
    const standaloneMatch = !explicitMatch && /^\s*(\d+(?:[.,]\d+)?)\s*$/.exec(rawScore);
    const sm = explicitMatch || standaloneMatch;
    if (sm) {
      const n = Number(sm[1].replace(',', '.'));
      if (Number.isFinite(n) && n >= 1 && n <= 10) {
        score = Math.round(n * 10) / 10;
      }
    }
  }

  const complete = Boolean(about && boredAt && full.value !== null && unclear && wantedMore && share.value !== null && score !== null);
  return {
    about,
    boredAt,
    boredTimestamps,
    wouldWatchFull: full.value,
    watchFullReason: full.reason,
    unclear,
    wantedMore,
    wouldShare: share.value,
    shareReason: share.reason,
    score,
    complete,
  };
}

// ---------------------------------------------------------------------------
// Result storage & `cola-videos` summary formatter
// ---------------------------------------------------------------------------

export interface ViewerReviewLastAttempt {
  at: number;
  atText: string;
  status: 'failed' | 'limit';
  error: string;
  fileSha256: string;
}

export interface ViewerReviewSnapshot {
  round: number;
  at: number;
  atText: string;
  file: string;
  fileSha256: string;
  score: number | null;
  about: string;
  boredAt: string;
  wouldWatchFull: boolean | null;
  watchFullReason: string;
  unclear: string;
  wantedMore: string;
  wouldShare: boolean | null;
  shareReason: string;
  colaSummary: string;
  /** Full literal response text preserved immutably in `.versions/`. */
  answer?: string;
}

export interface ViewerReviewComparison {
  prevRound: number;
  currRound: number;
  scoreDelta: number | null;
  sameVideo: boolean;
  watchFullChanged: 'improved' | 'regressed' | 'unchanged' | 'unknown';
  shareChanged: 'improved' | 'regressed' | 'unchanged' | 'unknown';
  boredChanged: boolean;
}

export interface ViewerReviewResult extends ViewerReviewParsed {
  kind: ViewerReviewKind;
  docId: string;
  pieceId: string;
  title: string;
  file: string;
  fileSha256: string;
  sent: 'original' | 'copia ligera' | 'tramos';
  chunksCount: number;
  via: 'Gemini web (espectador)';
  model: string;
  at: number;
  atText: string;
  tookMs: number;
  status: 'done' | 'failed' | 'limit';
  error: string;
  answer: string;
  colaSummary: string;
  /** 1-based completed spectator opinion round (incremented on each fresh-chat completed review). */
  round?: number;
  /** Immediately preceding completed opinion (from a prior round/version) for side-by-side comparison. */
  previousReview?: ViewerReviewSnapshot | null;
  lastAttempt?: ViewerReviewLastAttempt;
  history?: Array<{ at: number; atText: string; status: string; score: number | null; wouldWatchFull: boolean | null; round?: number; fileSha256?: string }>;
}

export function viewerReviewVersionsDir(resultFile: string): string {
  const dir = path.dirname(resultFile);
  const base = path.basename(resultFile, '.json');
  return path.join(dir, `${base}.versions`);
}

function toViewerReviewSnapshot(r: ViewerReviewResult): ViewerReviewSnapshot {
  return {
    round: Number(r.round) > 0 ? Number(r.round) : 1,
    at: r.at,
    atText: r.atText,
    file: r.file,
    fileSha256: r.fileSha256,
    score: r.score,
    about: r.about,
    boredAt: r.boredAt,
    wouldWatchFull: r.wouldWatchFull,
    watchFullReason: r.watchFullReason,
    unclear: r.unclear,
    wantedMore: r.wantedMore,
    wouldShare: r.wouldShare,
    shareReason: r.shareReason,
    colaSummary: r.colaSummary,
    answer: String(r.answer || ''),
  };
}

function trendChange(prev: boolean | null, curr: boolean | null): 'improved' | 'regressed' | 'unchanged' | 'unknown' {
  if (prev === null || curr === null) return 'unknown';
  if (prev === curr) return 'unchanged';
  return curr ? 'improved' : 'regressed';
}

/** Compares two completed spectator opinions (e.g. before vs after approved fixes). */
export function compareViewerReviews(
  prev: Pick<ViewerReviewSnapshot, 'round' | 'score' | 'fileSha256' | 'wouldWatchFull' | 'wouldShare' | 'boredAt'>,
  curr: Pick<ViewerReviewResult, 'round' | 'score' | 'fileSha256' | 'wouldWatchFull' | 'wouldShare' | 'boredAt'>
): ViewerReviewComparison {
  const hasPrevScore = typeof prev.score === 'number' && Number.isFinite(prev.score);
  const hasCurrScore = typeof curr.score === 'number' && Number.isFinite(curr.score);
  const scoreDelta =
    hasPrevScore && hasCurrScore
      ? Math.round(((curr.score as number) - (prev.score as number)) * 10) / 10
      : null;
  return {
    prevRound: Number(prev.round) > 0 ? Number(prev.round) : 1,
    currRound: Number(curr.round) > 0 ? Number(curr.round) : (Number(prev.round) || 1) + 1,
    scoreDelta,
    sameVideo: Boolean(prev.fileSha256 && curr.fileSha256 && prev.fileSha256 === curr.fileSha256),
    watchFullChanged: trendChange(prev.wouldWatchFull ?? null, curr.wouldWatchFull ?? null),
    shareChanged: trendChange(prev.wouldShare ?? null, curr.wouldShare ?? null),
    boredChanged: String(prev.boredAt || '').trim().toLowerCase() !== String(curr.boredAt || '').trim().toLowerCase(),
  };
}

/** Reads all immutably archived completed spectator opinions for a piece (newest round first), ignoring symlinks. */
export function readViewerReviewVersions(resultFile: string): ViewerReviewSnapshot[] {
  const vDir = viewerReviewVersionsDir(resultFile);
  if (!isSafeDir(vDir)) return [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(vDir).filter((n) => /^round_\d+_[a-f0-9]+\.json$/i.test(n));
  } catch {
    return [];
  }
  const out: ViewerReviewSnapshot[] = [];
  for (const name of names) {
    const full = path.join(vDir, name);
    if (!isRegularFileInside(vDir, full, false)) continue;
    const raw = readJsonSafe(full);
    if (!raw || typeof raw !== 'object' || typeof raw.round !== 'number') continue;
    out.push(raw as ViewerReviewSnapshot);
  }
  return out.sort((a, b) => b.round - a.round || b.at - a.at);
}

/**
 * Rejects symlinks or non-directory entries in the result path's parent chain before any mkdir/write.
 * When under `.../viewer-review/results/...`, verifies every component below `viewer-review` stays
 * strictly inside the real `viewer-review` root.
 */
function assertSafeResultAncestors(resultFile: string): void {
  const absFile = path.resolve(resultFile);
  const absParent = path.dirname(absFile);
  const parts = absParent.split(path.sep);
  const vrIdx = parts.lastIndexOf('viewer-review');

  // If the file itself exists as a symlink or directory, refuse to overwrite it.
  try {
    const fst = fs.lstatSync(absFile);
    if (fst.isSymbolicLink() || fst.isDirectory()) {
      throw new Error('El archivo de resultado no es un archivo regular seguro.');
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (vrIdx >= 0 && parts[vrIdx + 1] === 'results') {
    const rootDir = parts.slice(0, vrIdx + 1).join(path.sep) || path.sep;
    let cur = rootDir;
    let realRoot = '';
    try {
      const rst = fs.lstatSync(rootDir);
      if (rst.isSymbolicLink() || !rst.isDirectory()) {
        throw new Error('La carpeta viewer-review no es un directorio regular seguro.');
      }
      realRoot = fs.realpathSync(rootDir);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    for (let i = vrIdx + 1; i < parts.length; i += 1) {
      cur = path.join(cur, parts[i]);
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Ruta de resultado insegura (enlace simbólico o archivo): ${cur}`);
        }
        if (realRoot) {
          const rel = path.relative(realRoot, fs.realpathSync(cur));
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error(`Ruta de resultado fuera de viewer-review: ${cur}`);
          }
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
    return;
  }

  // Standalone paths (e.g. unit test temp dirs): still refuse a symlinked immediate parent directory.
  try {
    const pst = fs.lstatSync(absParent);
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      throw new Error(`La carpeta destino no es un directorio regular seguro: ${absParent}`);
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function archiveImmutableVersion(
  resultFile: string,
  snap: ViewerReviewSnapshot,
  opts: { allocateNextRound?: boolean } = {}
): number {
  assertSafeResultAncestors(resultFile);
  const vDir = viewerReviewVersionsDir(resultFile);
  const parentDir = path.dirname(path.resolve(resultFile));
  let dirExists = false;
  try {
    const dst = fs.lstatSync(vDir);
    if (dst.isSymbolicLink() || !dst.isDirectory()) {
      throw new Error('La carpeta de historial (.versions) no es un directorio regular seguro.');
    }
    dirExists = true;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!dirExists) fs.mkdirSync(vDir, { recursive: true });
  const realParent = fs.realpathSync(parentDir);
  const realVDir = fs.realpathSync(vDir);
  const rel = path.relative(realParent, realVDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('La carpeta de historial (.versions) sale del directorio permitido.');
  }

  const sha12 = String(snap.fileSha256 || 'nosha0000000').replace(/[^a-f0-9]/gi, '').slice(0, 12) || 'nosha0000000';
  const startRound = Math.max(1, Number(snap.round) || 1);
  const maxAttempts = opts.allocateNextRound ? 50 : 1;

  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const roundNum = startRound + offset;
    const payload = roundNum === snap.round ? snap : { ...snap, round: roundNum };
    const target = path.join(vDir, `round_${roundNum}_${sha12}.json`);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmp, target);
      return roundNum;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      if (!opts.allocateNextRound) return roundNum;
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
  throw new Error('No se pudo archivar la ronda en el historial inmutable.');
}

export function viewerReviewResultFile(
  storeDir: string,
  kind: ViewerReviewKind,
  scope: string,
  pieceId: string
): string {
  return path.join(storeDir, 'viewer-review', 'results', kind, safeSlug(scope), `${safeSlug(pieceId)}.json`);
}

export function formatViewerReviewForCola(r: Pick<
  ViewerReviewResult,
  'score' | 'wouldWatchFull' | 'wouldShare' | 'boredAt' | 'unclear' | 'wantedMore' | 'status' | 'error' | 'round' | 'previousReview'
>): string {
  if (r.status !== 'done') {
    return `Espectador: sin completar (${r.error || r.status})`;
  }
  const parts: string[] = [];
  if (r.score !== null) {
    const roundTag = Number(r.round) > 1 ? ` #${Number(r.round)}` : '';
    const prevScore = r.previousReview?.score;
    if (typeof prevScore === 'number' && Number.isFinite(prevScore)) {
      const delta = Math.round((r.score - prevScore) * 10) / 10;
      const deltaText = delta > 0 ? `+${delta}` : delta < 0 ? `${delta}` : '=';
      parts.push(`Espectador${roundTag} ${r.score}/10 (antes ${prevScore}/10, ${deltaText})`);
    } else {
      parts.push(`Espectador${roundTag} ${r.score}/10`);
    }
  }
  if (r.wouldWatchFull !== null) parts.push(`¿Completo?: ${r.wouldWatchFull ? 'Sí' : 'No'}`);
  if (r.wouldShare !== null) parts.push(`¿Comparte?: ${r.wouldShare ? 'Sí' : 'No'}`);
  if (r.boredAt) parts.push(`Aburrimiento: ${r.boredAt}`);
  if (r.unclear && !/^todo claro$/i.test(r.unclear.trim())) parts.push(`Confuso: ${r.unclear}`);
  if (r.wantedMore) parts.push(`Faltó: ${r.wantedMore}`);
  return parts.join(' · ');
}

export function readViewerReviewResult(file: string): ViewerReviewResult | null {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const raw = readJsonSafe(file);
  if (!raw || typeof raw !== 'object' || raw.via !== 'Gemini web (espectador)') return null;
  return raw as ViewerReviewResult;
}

export function writeViewerReviewResult(file: string, r: ViewerReviewResult): ViewerReviewResult {
  assertSafeResultAncestors(file);
  const prev = readViewerReviewResult(file);
  const prevDone = prev && prev.status === 'done' && prev.complete ? prev : null;
  const archivedVersions = readViewerReviewVersions(file);
  const maxRound = Math.max(prevDone ? (Number(prevDone.round) || 1) : 0, ...archivedVersions.map((v) => v.round));

  const history = prev
    ? [{
        at: prev.at,
        atText: prev.atText,
        status: prev.status,
        score: prev.score,
        wouldWatchFull: prev.wouldWatchFull,
        ...(prev.round ? { round: prev.round } : {}),
        ...(prev.fileSha256 ? { fileSha256: prev.fileSha256 } : {}),
      }, ...(prev.history || [])].slice(0, 10)
    : [];

  // When saving a new valid completed review, archive both any unarchived previous round AND the new round
  // BEFORE updating the main result file. If archiving fails, throw and leave the main file untouched.
  const { lastAttempt: _oldAttempt, ...cleanNext } = r;
  if (r.status === 'done' && r.complete) {
    const prevSnap = prevDone ? toViewerReviewSnapshot(prevDone) : null;
    if (prevSnap) {
      const alreadyArchived = archivedVersions.some(
        (v) => v.round === prevSnap.round && v.fileSha256 === prevSnap.fileSha256
      );
      if (!alreadyArchived) archiveImmutableVersion(file, prevSnap, { allocateNextRound: false });
    }
    // Always compare against the MOST RECENT valid round across both main file and `.versions/`.
    const latestArchived = archivedVersions[0] || null;
    let previousReview: ViewerReviewSnapshot | null = latestArchived;
    if (prevSnap) {
      if (
        !latestArchived ||
        prevSnap.round > latestArchived.round ||
        (prevSnap.round === latestArchived.round && prevSnap.at >= latestArchived.at)
      ) {
        previousReview = prevSnap;
      }
    }
    const baseRound = Math.max(maxRound, previousReview ? previousReview.round : 0) + 1;
    const enriched: ViewerReviewResult = {
      ...cleanNext,
      round: baseRound,
      previousReview,
      colaSummary: '',
      history,
    };
    enriched.colaSummary = formatViewerReviewForCola(enriched);
    const assignedRound = archiveImmutableVersion(file, toViewerReviewSnapshot(enriched), { allocateNextRound: true });
    if (assignedRound !== baseRound) {
      enriched.round = assignedRound;
      enriched.colaSummary = formatViewerReviewForCola(enriched);
    }
    assertSafeResultAncestors(file);
    writeJsonAtomicSync(file, enriched);
    return enriched;
  }

  const saved: ViewerReviewResult = {
    ...cleanNext,
    ...(r.lastAttempt ? { lastAttempt: r.lastAttempt } : {}),
    history,
  };
  writeJsonAtomicSync(file, saved);
  return saved;
}

/**
 * Records a failed/limit attempt WITHOUT overwriting an existing valid `status: 'done'` review.
 */
export function recordViewerReviewFailure(
  file: string,
  failureResult: ViewerReviewResult
): void {
  assertSafeResultAncestors(file);
  const prev = readViewerReviewResult(file);
  if (prev && prev.status === 'done' && prev.complete) {
    const attempt: ViewerReviewLastAttempt = {
      at: failureResult.at,
      atText: failureResult.atText,
      status: failureResult.status === 'limit' ? 'limit' : 'failed',
      error: failureResult.error,
      fileSha256: failureResult.fileSha256,
    };
    writeJsonAtomicSync(file, { ...prev, lastAttempt: attempt });
    return;
  }
  writeViewerReviewResult(file, failureResult);
}

function missingViewerFields(p: ViewerReviewParsed): string[] {
  const missing: string[] = [];
  if (!p.about) missing.push('TEMA');
  if (!p.boredAt) missing.push('ABURRIMIENTO');
  if (p.wouldWatchFull === null) missing.push('COMPLETO');
  if (!p.unclear) missing.push('CONFUSO');
  if (!p.wantedMore) missing.push('FALTO');
  if (p.wouldShare === null) missing.push('COMPARTIR');
  if (p.score === null) missing.push('NOTA_ESPECTADOR');
  return missing;
}

// ---------------------------------------------------------------------------
// Symlink-safe target resolver for all 5 video kinds
// ---------------------------------------------------------------------------

export interface ViewerReviewTarget {
  kind: ViewerReviewKind;
  docId: string;
  pieceId: string;
  scope: string;
  title: string;
  file: string;
  lightFile?: string;
  resultFile: string;
  fileSha256?: string;
}

export type ResolveViewerTargetResult =
  | { ok: true; target: ViewerReviewTarget }
  | { ok: false; status: number; error: string; resultFile?: string; docId?: string; pieceId?: string };

function findHighestOutputMp4(outputDir: string): string | null {
  if (!isSafeDir(outputDir)) return null;
  let files: string[] = [];
  try {
    files = fs.readdirSync(outputDir).filter((n) => /\.mp4$/i.test(n) && !n.startsWith('.') && isRegularFileInside(outputDir, path.join(outputDir, n)));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  files.sort((a, b) => {
    const va = /^v(\d+)\.mp4$/i.exec(a);
    const vb = /^v(\d+)\.mp4$/i.exec(b);
    if (va && vb) return Number(vb[1]) - Number(va[1]);
    if (va) return -1;
    if (vb) return 1;
    try {
      return fs.statSync(path.join(outputDir, b)).mtimeMs - fs.statSync(path.join(outputDir, a)).mtimeMs;
    } catch {
      return b.localeCompare(a);
    }
  });
  return path.join(outputDir, files[0]);
}

function findOriginalEntryInDocDir(
  viralDir: string,
  docId: string,
  pieceId: string,
  docFolderOf?: (docId: string) => string
): { found: boolean; file?: string; lightFile?: string; title?: string } {
  const originalsRoot = path.join(viralDir, 'originals');
  const docDir = path.join(originalsRoot, docId);
  if (!isSafeDir(originalsRoot) || !isSafeDir(docDir)) return { found: false };
  const exportsDir = path.join(viralDir, 'exports');
  const slug = safeSlug(pieceId);
  let names: string[] = [];
  try {
    names = fs.readdirSync(docDir).filter((n) => n.endsWith('.json') && /^[A-Za-z0-9_.-]+$/.test(n));
  } catch {
    return { found: false };
  }
  names.sort((a, b) => (a === `${slug}.json` ? 0 : 1) - (b === `${slug}.json` ? 0 : 1) || a.localeCompare(b));
  for (const name of names) {
    const jsonPath = path.join(docDir, name);
    if (!isRegularFileInside(originalsRoot, jsonPath, false)) continue;
    const saved = readJsonSafe(jsonPath);
    if (!saved || String(saved.clipId || '') !== pieceId) continue;
    const video = saved.video && typeof saved.video === 'object' ? saved.video : null;
    const docFolder = docFolderOf ? docFolderOf(docId) : '';
    const candidates: string[] = [];
    if (video?.fileName) {
      const base = path.basename(String(video.fileName));
      if (/\.mp4$/i.test(base)) candidates.push(path.join(exportsDir, base));
    }
    if (typeof video?.savedInDocFolder === 'string' && video.savedInDocFolder.trim() && docFolder && isSafeDir(docFolder)) {
      const raw = video.savedInDocFolder.trim();
      const cand = path.isAbsolute(raw) ? raw : path.join(docFolder, raw);
      if (isRegularFileInside(docFolder, cand)) candidates.push(cand);
    }
    const file = candidates.find(
      (f) => isRegularFileInside(exportsDir, f) || (docFolder && isRegularFileInside(docFolder, f))
    );
    if (!file) return { found: true };
    const realFile = fs.realpathSync(file);
    const lightCand = path.join(exportsDir, path.basename(realFile).replace(/\.mp4$/i, '_ligero.mp4'));
    const lightFile = isRegularFileInside(exportsDir, lightCand) ? fs.realpathSync(lightCand) : undefined;
    return { found: true, file: realFile, lightFile, title: String(video?.title || saved.recipe?.title || '').trim() };
  }
  return { found: false };
}

export function resolveViewerReviewTarget(opts: {
  storeDir: string;
  viralDir: string;
  kind: unknown;
  docId?: unknown;
  pieceId?: unknown;
  runId?: unknown;
  fileName?: unknown;
  title?: unknown;
  docFolderOf?: (docId: string) => string;
}): ResolveViewerTargetResult {
  if (!isViewerReviewKind(opts.kind)) {
    return { ok: false, status: 400, error: 'kind debe ser documental, viral, trailer, dyk, format_explorer o pov_contemplative.' };
  }
  const kind = opts.kind;
  const rawDocId = String(opts.docId ?? '').trim();
  const rawPieceId = String(opts.pieceId ?? '').trim();
  const rawRunId = String(opts.runId ?? '').trim();
  const rawFileName = String(opts.fileName ?? '').trim();
  const rawTitle = String(opts.title ?? '').trim().slice(0, 200);

  if (kind === 'documental') {
    if (!isSafeId(rawDocId)) return { ok: false, status: 400, error: 'docId inválido.' };
    const resultFile = viewerReviewResultFile(opts.storeDir, kind, rawDocId, rawDocId);
    const docReviewRoot = path.join(opts.storeDir, 'doc-review');
    const copyMetaPath = path.join(docReviewRoot, `${safeSlug(rawDocId)}.copia.json`);
    const copyInfo = isRegularFileInside(docReviewRoot, copyMetaPath, false) ? readJsonSafe(copyMetaPath) : null;
    if (
      copyInfo &&
      String(copyInfo.docId || '') === rawDocId &&
      copyInfo.copyFile &&
      isRegularFileInside(docReviewRoot, String(copyInfo.copyFile))
    ) {
      const realCopy = fs.realpathSync(path.resolve(String(copyInfo.copyFile)));
      // Verify light copy integrity if copySha256 is recorded.
      if (typeof copyInfo.copySha256 === 'string' && copyInfo.copySha256.trim()) {
        if (sha256OfFile(realCopy) !== copyInfo.copySha256.trim()) {
          return {
            ok: false,
            status: 409,
            error: 'La copia ligera registrada no coincide con su huella: vuelve a generarla antes de revisar.',
            resultFile,
            docId: rawDocId,
            pieceId: rawDocId,
          };
        }
      }
      const docFolder = opts.docFolderOf ? opts.docFolderOf(rawDocId) : '';
      // Verify source montage SHA if recorded.
      if (typeof copyInfo.sourceFile === 'string' && copyInfo.sourceFile.trim() && typeof copyInfo.sourceSha256 === 'string' && copyInfo.sourceSha256.trim()) {
        const srcCand = path.resolve(copyInfo.sourceFile.trim());
        const srcValid = (docFolder && isRegularFileInside(docFolder, srcCand)) || isRegularFileInside(docReviewRoot, srcCand);
        if (!srcValid || sha256OfFile(srcCand) !== copyInfo.sourceSha256.trim()) {
          return {
            ok: false,
            status: 409,
            error: 'El montaje original cambió desde que se creó la copia ligera: vuelve a generarla antes de revisar.',
            resultFile,
            docId: rawDocId,
            pieceId: rawDocId,
          };
        }
      }
      // Reject stale light copies when a newer export exists in 06_Video_Final/.
      const copyAt = Number(copyInfo.at) || 0;
      if (copyAt > 0 && docFolder) {
        const finalDir = path.join(docFolder, '06_Video_Final');
        if (isSafeDir(finalDir)) {
          try {
            const newer = fs.readdirSync(finalDir).some((n) => {
              if (!/\.mp4$/i.test(n) || n.startsWith('.')) return false;
              const fp = path.join(finalDir, n);
              if (!isRegularFileInside(finalDir, fp)) return false;
              return fs.statSync(fp).mtimeMs > copyAt + 1000;
            });
            if (newer) {
              return {
                ok: false,
                status: 409,
                error: 'Hay una exportación más reciente en 06_Video_Final: actualiza la copia ligera antes de revisar.',
                resultFile,
                docId: rawDocId,
                pieceId: rawDocId,
              };
            }
          } catch {}
        }
      }
      return {
        ok: true,
        target: {
          kind,
          docId: rawDocId,
          pieceId: rawDocId,
          scope: rawDocId,
          title: rawTitle || rawDocId,
          file: realCopy,
          lightFile: realCopy,
          resultFile,
        },
      };
    }
    return {
      ok: false,
      status: 409,
      error: 'Primero genera la copia ligera del documental para poder pedir la opinión como espectador.',
      resultFile,
      docId: rawDocId,
      pieceId: rawDocId,
    };
  }

  if (kind === 'viral') {
    if (!isSafeId(rawDocId)) return { ok: false, status: 400, error: 'docId inválido para el clip viral.' };
    if (!isSafeClipId(rawPieceId)) return { ok: false, status: 400, error: 'pieceId inválido para el clip viral.' };
    const resultFile = viewerReviewResultFile(opts.storeDir, kind, rawDocId, rawPieceId);
    const orig = findOriginalEntryInDocDir(opts.viralDir, rawDocId, rawPieceId, opts.docFolderOf);
    if (orig.found) {
      if (!orig.file) {
        return {
          ok: false,
          status: 409,
          error: 'Ese clip viral original todavía no tiene un video montado vigente.',
          resultFile,
          docId: rawDocId,
          pieceId: rawPieceId,
        };
      }
      return {
        ok: true,
        target: {
          kind,
          docId: rawDocId,
          pieceId: rawPieceId,
          scope: rawDocId,
          title: rawTitle || orig.title || rawPieceId,
          file: orig.file,
          ...(orig.lightFile ? { lightFile: orig.lightFile } : {}),
          resultFile,
        },
      };
    }
    const savedPath = path.join(opts.viralDir, 'saved', `${rawDocId}.json`);
    const savedDir = path.join(opts.viralDir, 'saved');
    if (isRegularFileInside(savedDir, savedPath, false)) {
      const saved = readJsonSafe(savedPath);
      const clip = Array.isArray(saved?.clips) ? saved.clips.find((c: any) => c && String(c.id) === rawPieceId) : null;
      if (clip) {
        const exportsDir = path.join(opts.viralDir, 'exports');
        const docFolder = opts.docFolderOf ? opts.docFolderOf(rawDocId) : '';
        const candidates: string[] = [];
        const url = String(clip.renderedReelUrl || '');
        const m = url.match(/^\/viral-clips-media\/exports\/([^/?#]+\.mp4)(?:[?#].*)?$/i);
        if (m) candidates.push(path.join(exportsDir, decodeURIComponent(m[1])));
        if (clip.savedDocFolderPath && docFolder) candidates.push(String(clip.savedDocFolderPath));
        const file = candidates.find(
          (f) => isRegularFileInside(exportsDir, f) || (docFolder && isRegularFileInside(docFolder, f))
        );
        if (!file) {
          return {
            ok: false,
            status: 409,
            error: 'Ese clip viral todavía no está montado.',
            resultFile,
            docId: rawDocId,
            pieceId: rawPieceId,
          };
        }
        return {
          ok: true,
          target: {
            kind,
            docId: rawDocId,
            pieceId: rawPieceId,
            scope: rawDocId,
            title: rawTitle || String(clip.title || '').trim() || rawPieceId,
            file: fs.realpathSync(file),
            resultFile,
          },
        };
      }
    }
    return { ok: false, status: 404, error: 'No se encontró ese clip viral.', resultFile, docId: rawDocId, pieceId: rawPieceId };
  }

  if (kind === 'trailer') {
    if (!SAFE_TRAILER_ID_RE.test(rawPieceId)) {
      return { ok: false, status: 400, error: 'pieceId de tráiler inválido (esperado doc-…).' };
    }
    const root = path.join(opts.viralDir, 'trailers');
    const dir = path.join(root, rawPieceId);
    if (!isSafeDir(root) || !isSafeDir(dir)) {
      const fallbackDocId = rawPieceId.replace(/_\d+$/, '');
      return { ok: false, status: 404, error: 'No se encontró ese tráiler.', resultFile: viewerReviewResultFile(opts.storeDir, kind, fallbackDocId, rawPieceId), docId: fallbackDocId, pieceId: rawPieceId };
    }
    const state = readJsonSafe(path.join(dir, 'trailer.json'));
    const ownerDocId = String(state?.docId || rawPieceId.replace(/_\d+$/, '')).trim();
    if (!isSafeId(ownerDocId)) {
      return { ok: false, status: 400, error: 'No se pudo determinar el documental propietario del tráiler.' };
    }
    if (rawDocId && rawDocId !== ownerDocId) {
      return { ok: false, status: 400, error: 'El tráiler solicitado no pertenece a ese documental.' };
    }
    const resultFile = viewerReviewResultFile(opts.storeDir, kind, ownerDocId, rawPieceId);
    const fileName = path.basename(String(state?.fileName || ''));
    const file = fileName ? path.join(dir, fileName) : '';
    if (!file || !isRegularFileInside(dir, file)) {
      return {
        ok: false,
        status: 409,
        error: 'Ese tráiler todavía no está montado.',
        resultFile,
        docId: ownerDocId,
        pieceId: rawPieceId,
      };
    }
    const realTrFile = fs.realpathSync(file);
    const lightCand = path.join(dir, fileName.replace(/\.mp4$/i, '_ligero.mp4'));
    const lightFile = isRegularFileInside(dir, lightCand) ? fs.realpathSync(lightCand) : undefined;
    return {
      ok: true,
      target: {
        kind,
        docId: ownerDocId,
        pieceId: rawPieceId,
        scope: ownerDocId,
        title: rawTitle || String(state?.mountedTitle || state?.recipe?.title || rawPieceId).trim(),
        file: realTrFile,
        ...(lightFile ? { lightFile } : {}),
        resultFile,
      },
    };
  }

  if (kind === 'dyk') {
    if (!isSafeId(rawDocId)) return { ok: false, status: 400, error: 'docId inválido para Did You Know.' };
    if (!isSafeClipId(rawPieceId)) return { ok: false, status: 400, error: 'pieceId inválido para Did You Know.' };
    const resultFile = viewerReviewResultFile(opts.storeDir, kind, rawDocId, rawPieceId);
    const slug = safeSlug(rawPieceId);
    const dykDocDir = path.join(opts.viralDir, 'dyk', rawDocId);
    // 1. Registered DYK record in the doc's own folder (`dyk/<docId>/<pieceId>.json`).
    // Once a metadata record exists, NEVER fall back to `<slug>.mp4` if its registered file is missing.
    const metaPath = path.join(dykDocDir, `${slug}.json`);
    let hasMeta = false;
    try {
      const mst = fs.lstatSync(metaPath);
      hasMeta = mst.isFile() || mst.isSymbolicLink();
    } catch {}
    if (hasMeta) {
      if (isSafeDir(dykDocDir) && isRegularFileInside(dykDocDir, metaPath, false)) {
        const meta = readJsonSafe(metaPath);
        if (meta && String(meta.docId || '') === rawDocId && String(meta.pieceId || '') === rawPieceId && meta.fileName) {
          const base = path.basename(String(meta.fileName));
          if (/\.mp4$/i.test(base)) {
            const exportsDir = path.join(opts.viralDir, 'exports');
            for (const root of [dykDocDir, exportsDir]) {
              const cand = path.join(root, base);
              if (isRegularFileInside(root, cand)) {
                return {
                  ok: true,
                  target: { kind, docId: rawDocId, pieceId: rawPieceId, scope: rawDocId, title: rawTitle || String(meta.title || rawPieceId).trim(), file: fs.realpathSync(cand), resultFile },
                };
              }
            }
          }
        }
      }
      return {
        ok: false,
        status: 409,
        error: 'El video registrado para este Did You Know no está disponible; vuelve a montarlo.',
        resultFile,
        docId: rawDocId,
        pieceId: rawPieceId,
      };
    }
    // 2. Doc-owned canonical file (`dyk/<docId>/<pieceId>.mp4`) — never scan shared exports/ by client fileName.
    const ownFile = path.join(dykDocDir, `${slug}.mp4`);
    if (isSafeDir(dykDocDir) && isRegularFileInside(dykDocDir, ownFile)) {
      return {
        ok: true,
        target: { kind, docId: rawDocId, pieceId: rawPieceId, scope: rawDocId, title: rawTitle || rawPieceId, file: fs.realpathSync(ownFile), resultFile },
      };
    }
    return { ok: false, status: 404, error: 'No se encontró un video Did You Know registrado para ese documental y pieza.', resultFile, docId: rawDocId, pieceId: rawPieceId };
  }

  if (kind === 'pov_contemplative') {
    if (!isSafeId(rawDocId)) return { ok: false, status: 400, error: 'docId inválido para POV Contemplativo.' };
    const pieceId = rawPieceId && isSafeId(rawPieceId) ? rawPieceId : 'pov';
    const resultFile = viewerReviewResultFile(opts.storeDir, kind, rawDocId, pieceId);
    const docFolder = opts.docFolderOf ? opts.docFolderOf(rawDocId) : '';
    if (!docFolder) {
      return {
        ok: false,
        status: 409,
        error: 'No se encontró la carpeta del documental en esta Mac.',
        resultFile,
        docId: rawDocId,
        pieceId,
      };
    }
    const outputDir = path.join(docFolder, '07_Viral_Clips', 'POV_Contemplativo', 'output');
    if (!isSafeDir(outputDir)) {
      return {
        ok: false,
        status: 409,
        error: 'Todavía no hay un video POV Contemplativo montado.',
        resultFile,
        docId: rawDocId,
        pieceId,
      };
    }
    let candidate = '';
    if (rawFileName) {
      if (!/^v\d+\.mp4$/i.test(rawFileName)) {
        return { ok: false, status: 400, error: 'fileName inválido para POV Contemplativo.' };
      }
      candidate = path.join(outputDir, rawFileName);
    } else {
      try {
        const versions = fs
          .readdirSync(outputDir)
          .filter((n) => /^v\d+\.mp4$/i.test(n))
          .sort((a, b) => Number(b.slice(1, -4)) - Number(a.slice(1, -4)));
        if (versions.length > 0) candidate = path.join(outputDir, versions[0]);
      } catch {}
    }
    if (!candidate || !isRegularFileInside(outputDir, candidate, true)) {
      return {
        ok: false,
        status: 409,
        error: 'No se encontró el archivo montado de POV Contemplativo.',
        resultFile,
        docId: rawDocId,
        pieceId,
      };
    }
    return {
      ok: true,
      target: {
        kind,
        docId: rawDocId,
        pieceId,
        scope: rawDocId,
        title: rawTitle || `POV Contemplativo ${rawDocId}`,
        file: fs.realpathSync(candidate),
        resultFile,
      },
    };
  }

  // format_explorer
  const runId = rawRunId || rawPieceId;
  if (!isSafeId(runId)) return { ok: false, status: 400, error: 'runId inválido para Format Explorer.' };
  const resultFile = viewerReviewResultFile(opts.storeDir, kind, runId, runId);
  const runsRoot = path.join(opts.storeDir, 'format-explorer', 'runs');
  const runDir = path.join(runsRoot, runId);
  const outDir = path.join(runDir, 'output');
  if (!isSafeDir(runsRoot) || !isSafeDir(runDir) || !isSafeDir(outDir)) {
    return { ok: false, status: 404, error: 'No se encontró la salida de Format Explorer para ese experimento.', resultFile, docId: rawDocId, pieceId: runId };
  }
  let file: string | null = null;
  if (rawFileName) {
    const base = path.basename(rawFileName);
    const cand = path.join(outDir, base);
    if (isRegularFileInside(outDir, cand)) file = fs.realpathSync(cand);
  } else {
    const found = findHighestOutputMp4(outDir);
    if (found) file = fs.realpathSync(found);
  }
  if (!file) {
    return {
      ok: false,
      status: 409,
      error: 'Todavía no hay un video montado en output/ para ese experimento.',
      resultFile,
      docId: rawDocId,
      pieceId: runId,
    };
  }
  const baseNameNoExt = path.basename(file, '.mp4');
  const perFileResult = viewerReviewResultFile(opts.storeDir, kind, runId, baseNameNoExt);
  return {
    ok: true,
    target: {
      kind,
      docId: isSafeId(rawDocId) ? rawDocId : '',
      pieceId: baseNameNoExt,
      scope: runId,
      title: rawTitle || `${runId} · ${path.basename(file)}`,
      file,
      resultFile: perFileResult,
    },
  };
}

// ---------------------------------------------------------------------------
// Queue & fresh-chat execution engine
// ---------------------------------------------------------------------------

export interface ViewerReviewDeps {
  storeDir: string;
  workDir: string;
  ffmpegPath: () => string;
  enqueueOrder: (cmd: Record<string, any>) => void;
  dropOrder: (commandId: string) => void;
  busyReason: () => string;
  utilityOk?: () => boolean;
  memoryPressure?: () => number;
  minSpacingMs?: number;
  pollMs?: number;
  orderTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  probeDuration?: (file: string, shouldStop: () => boolean) => Promise<number>;
  splitChunks?: (file: string, outDir: string, durationSec: number, shouldStop: () => boolean) => Promise<Array<{ file: string; startSec: number; endSec: number }>>;
  makeLightCopy?: (file: string, outFile: string, shouldStop: () => boolean) => Promise<boolean>;
  log?: (line: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); });

export async function probeVideoDurationSec(ffmpeg: string, file: string, shouldStop?: () => boolean): Promise<number> {
  const r = await runLow(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], 60_000, shouldStop);
  const m = r.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export function planViewerChunks(durationSec: number, maxChunkSec = VIEWER_REVIEW_MAX_CHUNK_SEC): Array<{ startSec: number; endSec: number }> {
  const total = Math.max(0, Number(durationSec) || 0);
  if (total <= 0) return [];
  if (total <= VIEWER_REVIEW_MAX_SINGLE_SEC) return [{ startSec: 0, endSec: total }];
  const count = Math.max(2, Math.ceil(total / maxChunkSec));
  const step = total / count;
  return Array.from({ length: count }, (_, i) => ({
    startSec: Math.round(i * step * 100) / 100,
    endSec: i === count - 1 ? Math.round(total * 100) / 100 : Math.round((i + 1) * step * 100) / 100,
  }));
}

export function aggregateViewerChunks(
  chunks: Array<{ parsed: ViewerReviewParsed; startSec: number; endSec: number; answer: string }>
): ViewerReviewParsed {
  if (chunks.length === 1) return chunks[0].parsed;
  const scores = chunks.map((c) => c.parsed.score).filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  const avgScore = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null;
  const boredParts = chunks
    .map((c, idx) => {
      const t = c.parsed.boredAt.trim();
      if (!t || /^ningun[oa]?$/i.test(t)) return '';
      return `Tramo ${idx + 1}: ${shiftTimestampsInText(t, c.startSec)}`;
    })
    .filter(Boolean);
  const boredTimestamps = [...new Set(boredParts.flatMap((p) => p.match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g) || []))];
  const fullVals = chunks.map((c) => c.parsed.wouldWatchFull).filter((v): v is boolean => v !== null);
  const shareVals = chunks.map((c) => c.parsed.wouldShare).filter((v): v is boolean => v !== null);
  const unclearParts = chunks
    .map((c) => c.parsed.unclear.trim())
    .filter((t) => t && !/^todo claro$/i.test(t));
  const wantedParts = chunks.map((c) => c.parsed.wantedMore.trim()).filter(Boolean);
  const aboutParts = chunks.map((c) => c.parsed.about.trim()).filter(Boolean);
  return {
    about: aboutParts[0] || '',
    boredAt: boredParts.length ? boredParts.join(' | ') : 'Ninguno',
    boredTimestamps,
    wouldWatchFull: fullVals.length ? fullVals.every(Boolean) : null,
    watchFullReason: chunks.map((c) => c.parsed.watchFullReason).filter(Boolean).join(' · '),
    unclear: unclearParts.length ? [...new Set(unclearParts)].join(' | ') : 'Todo claro',
    wantedMore: [...new Set(wantedParts)].join(' | '),
    wouldShare: shareVals.length ? shareVals.every(Boolean) : null,
    shareReason: chunks.map((c) => c.parsed.shareReason).filter(Boolean).join(' · '),
    score: avgScore,
    complete: chunks.every((c) => c.parsed.complete),
  };
}

export function createViewerReview(deps: ViewerReviewDeps) {
  const now = deps.now || Date.now;
  const sleep = deps.sleep || defaultSleep;
  const minSpacingMs = Math.max(0, Math.floor(deps.minSpacingMs ?? VIEWER_REVIEW_MIN_SPACING_MS));
  const pollMs = deps.pollMs ?? 15_000;
  const orderTimeoutMs = deps.orderTimeoutMs ?? VIEWER_REVIEW_ORDER_TIMEOUT_MS;
  const memoryPressure = deps.memoryPressure || (() => 1);
  const log = deps.log || ((line: string) => console.log(line));

  interface ActiveJob {
    target: ViewerReviewTarget;
    step: 'en-cola' | 'esperando' | 'preparando' | 'preguntando';
    waitingFor: string;
    since: number;
    cancelled: boolean;
    commandId: string;
  }

  const queue: ViewerReviewTarget[] = [];
  let active: ActiveJob | null = null;
  let lastDispatchAt = 0;
  let pumpTimer: ReturnType<typeof setTimeout> | null = null;
  const waiting = new Map<string, { resolve: (r: { ok: boolean; text?: string; error?: string; limit?: boolean }) => void; timer: ReturnType<typeof setTimeout> }>();

  const targetKey = (t: Pick<ViewerReviewTarget, 'kind' | 'scope' | 'pieceId'>) => `${t.kind}:${t.scope}:${t.pieceId}`;

  const waitSpacing = async (shouldStop: () => boolean): Promise<boolean> => {
    while (!shouldStop()) {
      const elapsed = now() - lastDispatchAt;
      if (lastDispatchAt === 0 || elapsed >= minSpacingMs) return true;
      await sleep(Math.min(minSpacingMs - elapsed, Math.max(20, pollMs)));
    }
    return false;
  };

  const askFreshChat = async (job: ActiveJob, prompt: string, file: string, expectedSha: string) => {
    const spaced = await waitSpacing(() => job.cancelled);
    if (!spaced) return { ok: false, error: 'Cancelado.' };
    if (!isEnabledNow(job.target.docId)) {
      return { ok: false, error: 'Revisión como espectador desactivada antes del envío.' };
    }
    if (!expectedSha || !fs.existsSync(job.target.file) || sha256OfFile(job.target.file) !== expectedSha) {
      return { ok: false, error: 'El video cambió antes de enviar el tramo; vuelve a pedir la revisión.' };
    }
    const commandId = `${VIEWER_REVIEW_COMMAND_PREFIX}${now()}-${crypto.randomBytes(3).toString('hex')}`;
    job.commandId = commandId;
    lastDispatchAt = now();
    return new Promise<{ ok: boolean; text?: string; error?: string; limit?: boolean }>((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(commandId);
        if (job.commandId === commandId) job.commandId = '';
        try { deps.dropOrder(commandId); } catch {}
        resolve({ ok: false, error: `Gemini no contestó en ${Math.round(orderTimeoutMs / 60000)} minutos.` });
      }, orderTimeoutMs);
      waiting.set(commandId, { resolve, timer });
      deps.enqueueOrder({
        commandId,
        remoteCommandId: commandId,
        docId: '',
        viewerReviewDocId: job.target.docId,
        action: 'SEND_PROMPT',
        prompt,
        stageNumber: DOC_REVIEW_GEMINI_STAGE,
        taskType: 'VIEWER_REVIEW',
        attachPaths: [file],
        enableHighModel: true,
        enableArgonLow: false,
        enableCarbonLow: false,
        preferredModel: 'HELIUM',
        thinkingLevel: 'HIGH',
        enableDeepResearch: false,
        enableCreateImage: false,
        skipModelSwitch: false,
        autoSubmit: true,
        focusTab: false,
        videoName: '',
        deepResearchVideoName: '',
        geminiChatUrl: '',
        geminiDeepResearchChatUrl: '',
        notebookName: '',
        standaloneNewChat: true,
        noNotebook: true,
        parallelNewTab: true,
        remoteStage: true,
        createdAt: now(),
      });
    });
  };

  const handleRemoteResult = (body: any): boolean => {
    const id = String(body?.remoteCommandId || '');
    if (!id.startsWith(VIEWER_REVIEW_COMMAND_PREFIX)) return false;
    const w = waiting.get(id);
    if (!w) return true;
    if (body?.isPartialContinuation) return true;
    waiting.delete(id);
    clearTimeout(w.timer);
    if (active && active.commandId === id) active.commandId = '';
    try { deps.dropOrder(id); } catch {}
    const text = String(body?.text || '');
    if (body?.failed === true) w.resolve({ ok: false, error: String(body?.error || 'La extensión no pudo terminar el pedido.').slice(0, 300) });
    else if (body?.rateLimited === true || isGeminiLimitText(text)) w.resolve({ ok: false, limit: true, error: 'Gemini dice que hay demasiadas solicitudes.' });
    else if (text.trim().length < 25 || isGeminiShortFailure(text)) w.resolve({ ok: false, error: `Gemini respondió vacío o incompleto.` });
    else w.resolve({ ok: true, text });
    return true;
  };

  const saveFailure = (t: ViewerReviewTarget, t0: number, status: 'failed' | 'limit', error: string, sent: ViewerReviewResult['sent'] = 'original') => {
    const res: ViewerReviewResult = {
      kind: t.kind,
      docId: t.docId,
      pieceId: t.pieceId,
      title: t.title,
      file: path.basename(t.file),
      fileSha256: t.fileSha256 || '',
      sent,
      chunksCount: 0,
      via: 'Gemini web (espectador)',
      model: 'Helium (High)',
      at: now(),
      atText: nyDateText(now()),
      tookMs: now() - t0,
      status,
      error,
      about: '',
      boredAt: '',
      boredTimestamps: [],
      wouldWatchFull: null,
      watchFullReason: '',
      unclear: '',
      wantedMore: '',
      wouldShare: null,
      shareReason: '',
      score: null,
      complete: false,
      answer: '',
      colaSummary: '',
    };
    res.colaSummary = formatViewerReviewForCola(res);
    try {
      recordViewerReviewFailure(t.resultFile, res);
    } catch (writeErr: any) {
      log(`[Espectador] ${targetKey(t)}: no se pudo registrar el fallo (${String(writeErr?.message || writeErr)})`);
    }
    log(`[Espectador] ${targetKey(t)}: ✗ ${error}`);
  };

  const isEnabledNow = (docId?: string): boolean =>
    isViewerReviewEnabledFor(readViewerReviewConfig(deps.storeDir), docId || undefined);

  const runJob = async (job: ActiveJob) => {
    const t = job.target;
    const t0 = now();
    const stopped = () => job.cancelled;
    const madeFiles: string[] = [];
    try {
      const waitUntil = now() + VIEWER_REVIEW_WAIT_MAX_MS;
      for (let why = deps.busyReason(); why && !stopped(); why = deps.busyReason()) {
        if (!isEnabledNow(t.docId)) {
          saveFailure(t, t0, 'failed', 'Revisión como espectador desactivada antes del envío.');
          return;
        }
        job.step = 'esperando';
        job.waitingFor = why;
        if (now() >= waitUntil) {
          saveFailure(t, t0, 'failed', `Gemini siguió ocupado (${why}) demasiado tiempo.`);
          return;
        }
        await sleep(pollMs);
      }
      job.waitingFor = '';
      if (stopped()) return;

      // Re-check global & per-document switches right after waiting for turn!
      if (!isEnabledNow(t.docId)) {
        saveFailure(t, t0, 'failed', 'Revisión como espectador desactivada antes del envío.');
        return;
      }

      if (!fs.existsSync(t.file)) {
        saveFailure(t, t0, 'failed', 'El video ya no está en la carpeta.');
        return;
      }
      const expectedSha = t.fileSha256 || '';
      if (!expectedSha || sha256OfFile(t.file) !== expectedSha) {
        saveFailure(t, t0, 'failed', 'El video cambió mientras esperaba revisión: pídela otra vez.');
        return;
      }

      // Take an immutable local snapshot in workDir so mid-flight replacements never affect this review.
      job.step = 'preparando';
      fs.mkdirSync(deps.workDir, { recursive: true });
      const snapshotFile = path.join(deps.workDir, `vr-snap-${safeSlug(t.pieceId)}-${now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
      fs.copyFileSync(t.file, snapshotFile);
      madeFiles.push(snapshotFile);
      if (sha256OfFile(snapshotFile) !== expectedSha) {
        saveFailure(t, t0, 'failed', 'El video cambió al crear la copia de trabajo: pídela otra vez.');
        return;
      }

      const ffmpeg = deps.ffmpegPath();
      const durationSec = deps.probeDuration
        ? await deps.probeDuration(snapshotFile, stopped)
        : await probeVideoDurationSec(ffmpeg, snapshotFile, stopped);
      if (stopped()) return;

      const size = fs.statSync(snapshotFile).size;
      let sendEntries: Array<{ file: string; startSec: number; endSec: number }> = [];
      let sentKind: ViewerReviewResult['sent'] = 'original';

      if (durationSec > VIEWER_REVIEW_MAX_SINGLE_SEC) {
        if (deps.splitChunks) {
          sendEntries = await deps.splitChunks(snapshotFile, deps.workDir, durationSec, stopped);
          for (const entry of sendEntries) {
            if (isRegularFileInside(deps.workDir, entry.file)) madeFiles.push(entry.file);
          }
        } else {
          const plan = planViewerChunks(durationSec, VIEWER_REVIEW_MAX_CHUNK_SEC);
          const priority: RunPriority = deps.utilityOk?.() ? 'utility' : 'background';
          for (let i = 0; i < plan.length; i += 1) {
            if (stopped()) return;
            const outChunk = path.join(deps.workDir, `vr-${safeSlug(t.pieceId)}-${now()}-${i}.mp4`);
            madeFiles.push(outChunk);
            const dur = Math.max(1, plan[i].endSec - plan[i].startSec);
            const r = await runLow(
              ffmpeg,
              ['-hide_banner', '-nostdin', '-y', '-ss', plan[i].startSec.toFixed(2), '-i', snapshotFile, '-t', dur.toFixed(2), '-vf', 'scale=-2:720', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', outChunk],
              20 * 60 * 1000,
              stopped,
              priority
            );
            if (r.code !== 0 || !fs.existsSync(outChunk)) {
              saveFailure(t, t0, 'failed', `No se pudo preparar el tramo ${i + 1} del video.`);
              return;
            }
            sendEntries.push({ file: outChunk, startSec: plan[i].startSec, endSec: plan[i].endSec });
          }
        }
        sentKind = 'tramos';
      } else if (size > VIEWER_REVIEW_LIGHT_OVER_BYTES) {
        // Always generate the light copy directly from the verified immutable snapshot in workDir
        // (eliminates stale pre-existing light-copy reuse bugs completely).
        const outLight = path.join(deps.workDir, `vr-light-${safeSlug(t.pieceId)}-${now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
        madeFiles.push(outLight);
        const ok = deps.makeLightCopy
          ? await deps.makeLightCopy(snapshotFile, outLight, stopped)
          : (await runLow(
              ffmpeg,
              ['-hide_banner', '-nostdin', '-y', '-i', snapshotFile, '-vf', 'scale=-2:720', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', outLight],
              30 * 60 * 1000,
              stopped,
              deps.utilityOk?.() ? 'utility' : 'background'
            )).code === 0 && fs.existsSync(outLight);
        if (!ok || stopped()) {
          if (!stopped()) saveFailure(t, t0, 'failed', 'No se pudo preparar la copia ligera para la revisión.');
          return;
        }
        sendEntries = [{ file: outLight, startSec: 0, endSec: durationSec }];
        sentKind = 'copia ligera';
      } else {
        sendEntries = [{ file: snapshotFile, startSec: 0, endSec: durationSec }];
      }

      const chunkResults: Array<{ parsed: ViewerReviewParsed; startSec: number; endSec: number; answer: string }> = [];
      for (let i = 0; i < sendEntries.length; i += 1) {
        if (stopped()) return;
        // Re-check global & per-doc switches AND live source file SHA before EVERY chunk dispatch!
        if (!isEnabledNow(t.docId)) {
          saveFailure(t, t0, 'failed', 'Revisión como espectador desactivada antes del envío.', sentKind);
          return;
        }
        if (!fs.existsSync(t.file) || sha256OfFile(t.file) !== expectedSha) {
          saveFailure(t, t0, 'failed', 'El video cambió antes de enviar el tramo; vuelve a pedir la revisión.', sentKind);
          return;
        }
        job.step = 'preguntando';
        const prompt = buildViewerReviewPrompt({
          kind: t.kind,
          chunkIndex: i,
          chunkCount: sendEntries.length,
          chunkStartSec: sendEntries[i].startSec,
          chunkEndSec: sendEntries[i].endSec,
        });
        const out = await askFreshChat(job, prompt, sendEntries[i].file, expectedSha);
        if (stopped()) return;
        if (!out.ok) {
          saveFailure(t, t0, out.limit ? 'limit' : 'failed', out.error || 'Gemini no respondió.', sentKind);
          return;
        }
        const parsed = parseViewerReviewAnswer(out.text || '');
        if (!parsed.complete) {
          const miss = missingViewerFields(parsed).join(', ');
          saveFailure(t, t0, 'failed', `Gemini no respondió las 7 preguntas completas (falta: ${miss}).`, sentKind);
          return;
        }
        chunkResults.push({ parsed, startSec: sendEntries[i].startSec, endSec: sendEntries[i].endSec, answer: out.text || '' });
      }

      const merged = aggregateViewerChunks(chunkResults);
      if (!merged.complete) {
        saveFailure(t, t0, 'failed', 'La respuesta combinada no contiene las 7 preguntas completas.', sentKind);
        return;
      }

      // Re-verify the live source file right before saving `status: 'done'`!
      if (!fs.existsSync(t.file) || sha256OfFile(t.file) !== expectedSha) {
        saveFailure(t, t0, 'failed', 'El video cambió mientras Gemini respondía; vuelve a pedir la revisión.', sentKind);
        return;
      }

      const combinedAnswer =
        chunkResults.length === 1
          ? chunkResults[0].answer
          : chunkResults.map((c, idx) => `--- Tramo ${idx + 1} (${clock(c.startSec)}–${clock(c.endSec)}) ---\n${c.answer}`).join('\n\n');
      const result: ViewerReviewResult = {
        kind: t.kind,
        docId: t.docId,
        pieceId: t.pieceId,
        title: t.title,
        file: path.basename(t.file),
        fileSha256: expectedSha,
        sent: sentKind,
        chunksCount: chunkResults.length,
        via: 'Gemini web (espectador)',
        model: 'Helium (High)',
        at: now(),
        atText: nyDateText(now()),
        tookMs: now() - t0,
        status: 'done',
        error: '',
        ...merged,
        answer: combinedAnswer,
        colaSummary: '',
      };
      result.colaSummary = formatViewerReviewForCola(result);
      writeViewerReviewResult(t.resultFile, result);
      log(`[Espectador] ${targetKey(t)}: ✓ ${result.score ?? '?'}/10`);
    } catch (e: any) {
      saveFailure(t, t0, 'failed', String(e?.message || e).slice(0, 300));
    } finally {
      for (const f of madeFiles) {
        try { fs.rmSync(f, { force: true }); } catch {}
      }
      active = null;
      pump();
    }
  };

  const pump = () => {
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    if (active || queue.length === 0) return;
    if (memoryPressure() >= 2) {
      pumpTimer = setTimeout(pump, Math.max(20, pollMs));
      pumpTimer.unref?.();
      return;
    }
    // Drop queued jobs whose global or per-document switch was turned off while waiting.
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (!isEnabledNow(next.docId)) {
        saveFailure(next, now(), 'failed', 'Revisión como espectador desactivada mientras esperaba turno.');
        continue;
      }
      active = { target: next, step: 'en-cola', waitingFor: '', since: now(), cancelled: false, commandId: '' };
      void runJob(active);
      return;
    }
  };

  return {
    handleRemoteResult,
    /** Checks global & per-document switch right before delivering a `viewerrev-` command to Chrome. */
    isCommandAllowed(cmd: any): boolean {
      const id = String(cmd?.commandId || cmd?.remoteCommandId || '');
      if (!id.startsWith(VIEWER_REVIEW_COMMAND_PREFIX)) return true;
      return isEnabledNow(String(cmd?.viewerReviewDocId || '').trim() || undefined);
    },
    /** Drops active & queued orders whenever global or per-document switch is turned off. */
    purgeDisabled(docId?: string): number {
      let dropped = 0;
      const cleanDoc = String(docId || '').trim();
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const item = queue[i];
        const affected = cleanDoc ? item.docId === cleanDoc && !isEnabledNow(item.docId) : !isEnabledNow(item.docId);
        if (affected) {
          queue.splice(i, 1);
          saveFailure(item, now(), 'failed', 'Revisión como espectador desactivada.');
          dropped += 1;
        }
      }
      if (active) {
        const affected = cleanDoc
          ? active.target.docId === cleanDoc && !isEnabledNow(active.target.docId)
          : !isEnabledNow(active.target.docId);
        if (affected) {
          active.cancelled = true;
          if (active.commandId) {
            const cmdId = active.commandId;
            active.commandId = '';
            const w = waiting.get(cmdId);
            if (w) {
              waiting.delete(cmdId);
              clearTimeout(w.timer);
              try { deps.dropOrder(cmdId); } catch {}
              w.resolve({ ok: false, error: 'Revisión como espectador desactivada.' });
            } else {
              try { deps.dropOrder(cmdId); } catch {}
            }
          }
          saveFailure(active.target, active.since, 'failed', 'Revisión como espectador desactivada.');
          dropped += 1;
        }
      }
      return dropped;
    },
    add(target: ViewerReviewTarget): { ok: true; position: number; already: boolean } | { ok: false; status: number; error: string } {
      const k = targetKey(target);
      if (active && !active.cancelled && targetKey(active.target) === k) return { ok: true, position: 0, already: true };
      const idx = queue.findIndex((q) => targetKey(q) === k);
      if (idx >= 0) return { ok: true, position: idx + 1, already: true };
      if (queue.length >= VIEWER_REVIEW_QUEUE_MAX) {
        return { ok: false, status: 429, error: `Ya hay ${VIEWER_REVIEW_QUEUE_MAX} revisiones esperando.` };
      }
      const sha = target.fileSha256 || sha256OfFile(target.file);
      if (!sha) return { ok: false, status: 409, error: 'No se pudo leer el video para comprobar su integridad.' };
      queue.push({ ...target, fileSha256: sha });
      const pos = queue.length;
      pump();
      return { ok: true, position: active && targetKey(active.target) === k ? 0 : pos, already: false };
    },
    where(kind: ViewerReviewKind, scope: string, pieceId: string) {
      const k = `${kind}:${scope}:${pieceId}`;
      if (active && targetKey(active.target) === k) {
        return { running: true, position: 0, step: active.step, waitingFor: active.waitingFor };
      }
      const idx = queue.findIndex((q) => targetKey(q) === k);
      return { running: false, position: idx >= 0 ? idx + 1 : 0, step: idx >= 0 ? 'en-cola' : '', waitingFor: '' };
    },
    cancel(kind: ViewerReviewKind, scope: string, pieceId: string): boolean {
      const k = `${kind}:${scope}:${pieceId}`;
      if (active && targetKey(active.target) === k) {
        active.cancelled = true;
        if (active.commandId) {
          const w = waiting.get(active.commandId);
          if (w) {
            waiting.delete(active.commandId);
            clearTimeout(w.timer);
            try { deps.dropOrder(active.commandId); } catch {}
            w.resolve({ ok: false, error: 'Cancelado.' });
          }
          active.commandId = '';
        }
        return true;
      }
      const idx = queue.findIndex((q) => targetKey(q) === k);
      if (idx >= 0) {
        queue.splice(idx, 1);
        return true;
      }
      return false;
    },
    list() {
      return {
        active: active ? { kind: active.target.kind, docId: active.target.docId, pieceId: active.target.pieceId, step: active.step, waitingFor: active.waitingFor, since: active.since } : null,
        queue: queue.map((q) => ({ kind: q.kind, docId: q.docId, pieceId: q.pieceId, title: q.title })),
      };
    },
    busy(): boolean {
      return Boolean(active && active.step === 'preguntando');
    },
  };
}

export type ViewerReview = ReturnType<typeof createViewerReview>;
