// Viral clips and trailers checked by Gemini web (12/25/2026; up to 3 at a time since 12/26/2026). The user's order
// on 12/25 (1:23 AM): Gemini through the API is only for the voice, every review goes through Gemini web. Antigravity
// reviewed these pieces through the API, stopped, and has no way to attach a video; the app has one: the extension
// attaches files from the Mac's disk, as in the whole-documentary review (server/docReviewGemini.ts), whose kind of
// order this reuses.
//
// Up to SHORT_REVIEW_MAX_PARALLEL (5) pieces at a time, each in a clean tab of its own with Helium on High, the whole
// video in one go (a viral clip or a trailer lasts a minute or two and Gemini web takes five at most). Over ~70 MB it
// goes as a light copy, 720 px on its short side (one ffmpeg at a time). Pieces wait while a production or a
// documentary review is using Gemini, and no new piece starts under memory pressure >= 2. If Gemini reports too many
// requests, concurrency drops to 1 at a time with a cooldown and the piece returns to the queue without being lost. The
// questions are the ones Antigravity scored these pieces with (server/shortReviewPrompts.ts), so the score means the
// same as before. The answer (a score out of 10, a verdict and every failure with its second) is saved next to the
// piece with its date and «Gemini web». Nothing in the piece is changed, and only files inside data/viral-clips/ or the
// documentary's own folder are read.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { channelReviewRule, sloganLangOf } from '../src/utils/officialSlogan';
import { resolveViralOriginalTitle } from './shortOriginals';
import type { ReviewSeverity, RunPriority } from './docReview';
import { runLow } from './docReview';
import { isGeminiLimitText, isGeminiShortFailure, DOC_REVIEW_GEMINI_STAGE } from './docReviewGemini';
import {
  VIRAL_PROMPT,
  EPIC_TRAILER_PROMPT,
  POV_TRAILER_PROMPT,
  TIMELINE_TRAILER_PROMPT,
  OTHER_TRAILER_PROMPT,
  POV_CONTEMPLATIVE_PROMPT,
  BACKGROUND_QUESTION,
  PROGRAM_LINES,
  LIGHT_COPY_NOTE,
  fillQuestion,
  missingFields,
  type QuestionFields,
} from './shortReviewPrompts';
import { viralLangFromFile, type QuestionFor, type ShortQuestion } from './shortReviewFields';
import {
  checkCaptionVoiceDrift,
  checkSplitCaptionBreaks,
  loadAlignedVoiceWordsFromDir,
  runMusicBedCheck,
  runMusicTailCheck,
  runTrailingBlackCheck,
  runVerticalCaptionCheck,
  runVerticalSideSafeCheck,
  runVerticalTitleCheck,
  runVoiceMusicBalanceCheck,
} from './verticalQualityChecks';

const sha256OfFile = (file: string): string => {
  try {
    if (!file || !fs.statSync(file).isFile()) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
};

export const SHORT_REVIEW_COMMAND_PREFIX = 'shortrev-';
/** Over this the piece goes as a light copy: the same review, a much shorter upload. */
export const SHORT_LIGHT_OVER_BYTES = 70 * 1024 * 1024;
/** Gemini web takes videos of 5 minutes at most on an account without a subscription. */
export const SHORT_MAX_SEC = 300;
/** The extension gives a video order 24 minutes (stage 975); a piece of a minute or two is answered far sooner. */
export const SHORT_ORDER_TIMEOUT_MS = 20 * 60 * 1000;
/** How long a piece waits for a production or a documentary review to leave Gemini free. */
export const SHORT_WAIT_MAX_MS = 3 * 60 * 60 * 1000;
/** Pieces waiting at once (each one is a whole order to Gemini). */
export const SHORT_QUEUE_MAX = 40;
/** Pieces reviewed at the same time in Gemini web, each in its own clean tab. */
export const SHORT_REVIEW_MAX_PARALLEL = 5;
/** Cooldown after Gemini reports «demasiadas solicitudes» before retrying sequentially (1 at a time). */
export const SHORT_RATE_LIMIT_COOLDOWN_MS = 60_000;
/** Consecutive clean sequential reviews before restoring parallel concurrency after a rate limit. */
export const SHORT_RATE_LIMIT_RECOVERY_OKS = 3;
/** Max wait for the previous Gemini tab to attach its video and send the prompt before launching the next tab. */
export const SHORT_DISPATCH_CAP_MS = 40_000;

const PRESSURE_CACHE_MS = 5_000;
let macPressureCache: { at: number; level: number } | null = null;

/** macOS VM memory pressure level (1 = normal, 2 = warn, 4 = critical); cached briefly, 1 elsewhere or on error. */
export function readMacMemoryPressure(opts?: {
  platform?: string;
  now?: () => number;
  readSysctl?: () => string;
}): number {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'darwin') return 1;
  const parse = (raw: string): number => {
    const n = Number(String(raw || '').trim());
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  };
  if (opts?.readSysctl) {
    try {
      return parse(opts.readSysctl());
    } catch {
      return 1;
    }
  }
  const t = (opts?.now || Date.now)();
  if (macPressureCache && t - macPressureCache.at < PRESSURE_CACHE_MS) return macPressureCache.level;
  let level = 1;
  try {
    const out = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    level = parse(out);
  } catch {
    level = 1;
  }
  macPressureCache = { at: t, level };
  return level;
}

export type ShortKind = 'viral' | 'trailer' | 'pov_contemplative';
export type ShortLang = 'es' | 'en';
export type ShortVerdict = 'publicar' | 'arreglar' | 'rehacer' | '';

export interface ShortPiece {
  kind: ShortKind;
  id: string;
  docId: string;
  lang: ShortLang;
  title: string;
  /** the piece's video: inside data/viral-clips/ or the documentary's own folder */
  file: string;
  /** a light copy the app already keeps next to it (a trailer's «_ligero.mp4»): used when it is newer than the piece */
  lightFile?: string;
  /** where the result is written, next to the piece */
  resultFile: string;
  /** the language was asked for with the piece: the video's own audio label does not change it */
  langAsked?: boolean;
  /** content SHA-256 frozen when the piece was enqueued (verifies the exact video reviewed) */
  fileSha256?: string;
  /** question fields (e.g. EXPECTED_TRANSCRIPT, LAST_WORDS) frozen at enqueue time so a newer render never swaps them */
  questionFields?: Record<string, string>;
  /** Optional standalone music stem / song file path used to verify music covers the full video duration before OK. */
  musicStemFile?: string;
  /** Optional real voice word timestamps (e.g. from Whisper/TTS align) to detect >0.3 s caption-voice drift before OK. */
  voiceWords?: Array<{ word?: string; text?: string; start?: number; startSec?: number; end?: number; endSec?: number }>;
}

export interface ShortFailure {
  t: number;
  at: string;
  type: string;
  severity: ReviewSeverity;
  sees: string;
  should: string;
}

export interface ShortReviewResult {
  kind: ShortKind;
  id: string;
  docId: string;
  lang: ShortLang;
  title: string;
  /** the piece's file name (the folder is the piece's own) */
  file: string;
  /** content SHA-256 of the exact file sent to Gemini */
  fileSha256?: string;
  /** what went to Gemini: the piece itself or a light copy of it */
  sent: 'original' | 'copia ligera';
  /** the question asked: Antigravity's for a viral clip or an epic, first-person or timeline trailer; «trailer» is the
   * epic one adapted to a template with no question of its own, mystery (its score is not calibrated) */
  question?: ShortQuestion;
  /** the fields of the question that were not known: their lines were left out */
  fieldsLeftOut?: string[];
  via: 'Gemini web';
  model: string;
  at: number;
  /** the date as the user reads it (New York) */
  atText: string;
  status: 'done' | 'failed' | 'limit';
  error: string;
  score: number | null;
  verdict: ShortVerdict;
  summary: string;
  failures: ShortFailure[];
  complete: boolean;
  answer: string;
  tookMs: number;
  /** the earlier reviews of the same piece, newest first (date, score, verdict) */
  history?: Array<{ at: number; atText: string; status: string; score: number | null; verdict: ShortVerdict }>;
}

const oneLine = (v: unknown, max = 300) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const clock = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The date of a review as the user reads it: «12/25/2026 10:05 AM», New York time. */
export function nyDateText(ms: number): string {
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
}

export type { ShortQuestion } from './shortReviewFields';
const TEMPLATES: Record<ShortQuestion, string> = {
  viral: VIRAL_PROMPT,
  epic: EPIC_TRAILER_PROMPT,
  pov: POV_TRAILER_PROMPT,
  timeline: TIMELINE_TRAILER_PROMPT,
  trailer: OTHER_TRAILER_PROMPT,
  pov_contemplative: POV_CONTEMPLATIVE_PROMPT,
};

/** The question for one piece: Antigravity's, word for word, with its fields filled in; then the one about the
 * background, the channel's name and official slogan, and the lines the program reads. */
export function shortPrompt(question: ShortQuestion, fields: QuestionFields, light = false): string {
  const channel = `### ${channelReviewRule(sloganLangOf(fields.LANG_CODE) || '')}`;
  return [fillQuestion(TEMPLATES[question], fields), '', ...(light ? [LIGHT_COPY_NOTE, ''] : []), BACKGROUND_QUESTION, '', channel, '', PROGRAM_LINES].join('\n');
}

/** What `ffmpeg -i` says of a piece: its length and the language label of its sound ('' = none, or «und»). */
export async function probeShort(ffmpeg: string, file: string, shouldStop?: () => boolean): Promise<{ seconds: number; audioLang: ShortLang | '' }> {
  const r = await runLow(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], 60_000, shouldStop);
  const d = r.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const a = r.stderr.match(/Stream #\d+:\d+(?:\[[^\]]*\])?\((\w{2,3})\): Audio/);
  const tag = (a?.[1] || '').toLowerCase();
  return {
    seconds: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    audioLang: tag === 'eng' || tag === 'en' ? 'en' : tag === 'spa' || tag === 'es' ? 'es' : '',
  };
}

export interface ParsedShortAnswer {
  complete: boolean;
  none: boolean;
  score: number | null;
  verdict: ShortVerdict;
  summary: string;
  failures: ShortFailure[];
}

/** The first «m:ss» of a field (Gemini sometimes writes a range or tenths), or its bare seconds («12.5 s»), in seconds. */
const toSec = (v: string): number => {
  const s = String(v).trim();
  const m = s.match(/^\D{0,3}(\d{1,2}):(\d{2})(?:[.,](\d+))?/);
  if (m) return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(`0.${m[3]}`) : 0);
  const sec = s.match(/^\D{0,3}(\d{1,3}(?:[.,]\d+)?)\s*(?:s|seg|segundos?)\b/i);
  return sec ? Number(sec[1].replace(',', '.')) : NaN;
};

/** Gemini's answer read back: its report is free text, and the program's lines (score, verdict, summary, failures) come
 * after it. Only those last lines count, so a table inside the report is never taken for them. A score without a verdict
 * gets the verdict of its band; a score is never invented. */
export function parseShortAnswer(text: string): ParsedShortAnswer {
  const out: ParsedShortAnswer = { complete: /FIN DEL INFORME/i.test(text || ''), none: false, score: null, verdict: '', summary: '', failures: [] };
  const lines = String(text || '')
    .replace(/[*`]+/g, '')
    // (lines Gemini ran together are taken apart at each keyword)
    .replace(/[ \t]+(?=«?(?:NOTA|VEREDICTO|RESUMEN|FALLO)\s*\|)/g, '\n')
    .replace(/[ \t]+(?=«?FIN DEL INFORME)/g, '\n')
    .split(/\r?\n/)
    .map((l) => {
      const t = l.replace(/^[\s_>|\-•·]+/, '').replace(/[\s_|]+$/, '');
      return /^«.*»\.?$/.test(t) ? t.replace(/^«|»\.?$/g, '').trim() : t;
    });
  const field = (l: string) => {
    const m = l.match(/^(NOTA|VEREDICTO|RESUMEN|FALLO)\s*\|\s*(.*)$/);
    return m ? { key: m[1], value: m[2].trim() } : null;
  };
  let from = lines.length - 1;
  while (from > 0 && field(lines[from])?.key !== 'NOTA') from--;
  const last = lines.slice(from).map(field);
  const fails = last.some((f) => f?.key === 'FALLO') ? last : lines.map(field);
  let notPublish = false;
  for (const f of last) {
    if (f?.key === 'NOTA') {
      const n = f.value.match(/^(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:\/\s*10\b|de\s*10\b|sobre\s*10\b|$)/i);
      const v = n ? Number(n[1].replace(',', '.')) : NaN;
      if (v >= 0 && v <= 10) out.score = v;
    } else if (f?.key === 'VEREDICTO') {
      const v = f.value.toLowerCase();
      // («no publicar», «todavía no se puede publicar»: never read as «publicar»; the other words or the score say which)
      const startsNo = /^\W*no\b/.test(v);
      notPublish = startsNo || /\bno\b[^.;:|]*public/.test(v);
      const word = startsNo ? '' : (notPublish ? v.replace(/public\w*/g, '') : v).match(/rehac|arregl|public/)?.[0] || '';
      out.verdict = word === 'rehac' ? 'rehacer' : word === 'arregl' ? 'arreglar' : word === 'public' ? 'publicar' : '';
    } else if (f?.key === 'RESUMEN') {
      out.summary = oneLine(f.value, 500);
    }
  }
  for (const f of fails) {
    if (f?.key !== 'FALLO') continue;
    const parts = f.value.split('|').map((p) => p.trim());
    if (/^ningun[oa]?\b/i.test(parts[0] || '')) {
      out.none = true;
      continue;
    }
    if (/^m:ss$/i.test(parts[0] || '')) continue;
    // (a failure of the whole piece, «todo el clip», has no second: it is kept with Gemini's own words)
    const sec = toSec(parts[0]);
    const t = Number.isFinite(sec) ? sec : 0;
    const sevRaw = (parts[2] || '').toLowerCase();
    const severity: ReviewSeverity = /grave/.test(sevRaw) ? 'grave' : /nota|info/.test(sevRaw) ? 'info' : 'aviso';
    out.failures.push({
      t,
      at: Number.isFinite(sec) ? clock(sec) : oneLine(parts[0], 40),
      type: (parts[1] || 'otro').toLowerCase().slice(0, 30),
      severity,
      sees: oneLine(parts[3], 400),
      should: oneLine(parts.slice(4).join(' | '), 400),
    });
  }
  if (!out.verdict && out.score !== null) out.verdict = out.score >= 7 && !notPublish ? 'publicar' : out.score >= 5 ? 'arreglar' : 'rehacer';
  return out;
}

/** The light copy: the short side at 720 px, ~2.5 Mbps, few threads (the app's own light copy, server/lightVideo.ts). */
export function shortLightArgs(src: string, out: string): string[] {
  return [
    '-y', '-v', 'error', '-threads', '4', '-i', src,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', "scale='if(gt(iw,ih),-2,720)':'if(gt(iw,ih),720,-2)'",
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-crf', '25', '-maxrate', '2500k', '-bufsize', '5000k', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-threads', '4', out,
  ];
}

// ---- finding the piece (only inside data/viral-clips/ or the documentary's own folder)

/** True when `file` (followed through links) is inside `root`. */
export function isInside(root: string, file: string): boolean {
  if (!root || !file) return false;
  let r: string;
  let f: string;
  try {
    r = fs.realpathSync(root);
    f = fs.realpathSync(file);
  } catch {
    return false;
  }
  const rel = path.relative(r, f);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const readJson = (file: string): any => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const langOf = (v: unknown): ShortLang | '' => (v === 'es' || v === 'en' ? v : '');
const ID_RE = /^[A-Za-z0-9_-]{3,100}$/;
type Resolved = { ok: true; piece: ShortPiece } | { ok: false; status: number; error: string };

/** True when `file` exists as a regular non-symlink file inside `root` (verified via realpath). */
function isRegularFileInside(root: string, file: string): boolean {
  if (!root || !file) return false;
  try {
    const lst = fs.lstatSync(file);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    return isInside(root, file);
  } catch {
    return false;
  }
}

interface OriginalLookupHit {
  docId: string;
  foundWithoutVideo?: boolean;
  file?: string;
  lightFile?: string;
  lang?: ShortLang;
  title?: string;
}

const originalResultFile = (viralDir: string, docId: string, id: string): string =>
  path.join(viralDir, 'revisiones', 'originals', docId, `viral-${id}.json`);

/** Finds all matching viral originals in `data/viral-clips/originals/<docId>/*.json` without following symlinks. */
function findViralOriginalMatches(
  viralDir: string,
  id: string,
  docIdHint?: string,
  docFolderOf?: (docId: string) => string
): OriginalLookupHit[] {
  const originalsRoot = path.join(viralDir, 'originals');
  try {
    const st = fs.lstatSync(originalsRoot);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
  } catch {
    return [];
  }

  let docDirs: string[] = [];
  if (docIdHint && /^[A-Za-z0-9_-]+$/.test(docIdHint)) {
    docDirs = [docIdHint];
  } else {
    try {
      docDirs = fs
        .readdirSync(originalsRoot)
        .filter((d) => /^[A-Za-z0-9_-]+$/.test(d) && d !== 'anteriores' && d !== 'trabajo');
    } catch {
      return [];
    }
  }

  const exportsDir = path.join(viralDir, 'exports');
  const safeMark = id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const hashedMark = safeMark === id ? safeMark : `${safeMark}.${crypto.createHash('sha1').update(id).digest('hex').slice(0, 8)}`;
  const hits: OriginalLookupHit[] = [];

  for (const docDirName of docDirs) {
    const docDir = path.join(originalsRoot, docDirName);
    try {
      const dst = fs.lstatSync(docDir);
      if (!dst.isDirectory() || dst.isSymbolicLink() || !isInside(originalsRoot, docDir)) continue;
    } catch {
      continue;
    }

    let jsonNames: string[] = [];
    try {
      jsonNames = fs.readdirSync(docDir).filter((n) => n.endsWith('.json') && /^[A-Za-z0-9_.-]+$/.test(n));
    } catch {
      continue;
    }
    // Check exact expected filename first, then scan fallback names inside the same confined doc dir.
    jsonNames.sort((a, b) => {
      const aHit = a === `${hashedMark}.json` || a === `${safeMark}.json` ? 0 : 1;
      const bHit = b === `${hashedMark}.json` || b === `${safeMark}.json` ? 0 : 1;
      return aHit - bHit || a.localeCompare(b);
    });

    for (const jn of jsonNames) {
      const jsonPath = path.join(docDir, jn);
      if (!isRegularFileInside(originalsRoot, jsonPath)) continue;
      const saved = readJson(jsonPath);
      if (!saved || String(saved.clipId || '') !== id) continue;

      const video = saved.video && typeof saved.video === 'object' ? saved.video : null;
      const docFolder = docFolderOf ? docFolderOf(docDirName) : '';
      const candidates: string[] = [];
      if (video?.fileName) {
        const baseName = path.basename(String(video.fileName));
        if (/\.mp4$/i.test(baseName)) candidates.push(path.join(exportsDir, baseName));
      }
      if (typeof video?.savedInDocFolder === 'string' && video.savedInDocFolder.trim() && docFolder) {
        const absDoc = path.resolve(docFolder);
        try {
          const dfSt = fs.lstatSync(absDoc);
          if (dfSt.isDirectory() && !dfSt.isSymbolicLink()) {
            const rawSaved = video.savedInDocFolder.trim();
            const cand = path.isAbsolute(rawSaved) ? rawSaved : path.join(absDoc, rawSaved);
            if (/\.mp4$/i.test(cand) && isRegularFileInside(absDoc, cand)) {
              candidates.push(cand);
            }
          }
        } catch {}
      }
      const file = candidates.find(
        (f) => /\.mp4$/i.test(f) && (isRegularFileInside(exportsDir, f) || (docFolder && isRegularFileInside(docFolder, f)))
      );
      if (!file) {
        hits.push({ docId: docDirName, foundWithoutVideo: true });
        break;
      }
      const lightName = path.basename(file).replace(/\.mp4$/i, '_ligero.mp4');
      const lightCand = path.join(exportsDir, lightName);
      const lightFile = isRegularFileInside(exportsDir, lightCand) ? lightCand : undefined;
      const lang: ShortLang = video?.lang === 'en' ? 'en' : video?.lang === 'es' ? 'es' : viralLangFromFile(saved, path.basename(file)) || 'es';
      const title = oneLine(video?.title, 200) || oneLine(resolveViralOriginalTitle(saved.recipe as any, lang), 200);
      hits.push({ docId: docDirName, file, lightFile, lang, title });
      break;
    }
  }
  return hits;
}

/** A viral clip by its id («vc-…»): its saved list in data/viral-clips/saved/, or its original montage in
 * data/viral-clips/originals/<docId>/ (requires `docId` to avoid cross-document collisions), with video in
 * data/viral-clips/exports/ (else the documentary's folder). */
export function resolveViralPiece(o: {
  viralDir: string;
  id: string;
  docId?: unknown;
  lang?: unknown;
  title?: unknown;
  docFolderOf?: (docId: string) => string;
}): Resolved {
  const id = String(o.id || '').trim();
  if (!ID_RE.test(id)) return { ok: false, status: 400, error: 'Falta el id del clip viral.' };
  const reqDocId = String(o.docId ?? '').trim();
  if (reqDocId && !/^[A-Za-z0-9_-]+$/.test(reqDocId)) {
    return { ok: false, status: 400, error: 'docId inválido.' };
  }
  const savedDir = path.join(o.viralDir, 'saved');
  let names: string[] = [];
  if (reqDocId) {
    if (fs.existsSync(path.join(savedDir, `${reqDocId}.json`))) names = [`${reqDocId}.json`];
  } else {
    try {
      names = fs.readdirSync(savedDir).filter((n) => /^[A-Za-z0-9_-]+\.json$/.test(n));
    } catch {}
  }

  const savedMatches: Array<{ docId: string; clip: any }> = [];
  for (const name of names) {
    const saved = readJson(path.join(savedDir, name));
    const clip = Array.isArray(saved?.clips) ? saved.clips.find((c: any) => c && String(c.id) === id) : null;
    if (!clip) continue;
    const docId = String(saved?.docId || name.replace(/\.json$/, ''));
    savedMatches.push({ docId, clip });
  }
  if (!reqDocId) {
    const allOrigMatches = findViralOriginalMatches(o.viralDir, id, undefined, o.docFolderOf);
    const matchedDocIds = new Set<string>([
      ...savedMatches.map((m) => m.docId),
      ...allOrigMatches.map((m) => m.docId),
    ]);
    if (matchedDocIds.size > 1) {
      return { ok: false, status: 409, error: 'Ese clip viral existe en varios documentales: indica docId.' };
    }
    if (allOrigMatches.length > 0) {
      return { ok: false, status: 400, error: 'Para revisar un viral original hace falta indicar docId.' };
    }
  }

  if (savedMatches.length === 1) {
    const { docId, clip } = savedMatches[0];
    if (reqDocId) {
      const origHits = findViralOriginalMatches(o.viralDir, id, docId, o.docFolderOf);
      if (origHits.length > 0) {
        const orig = origHits[0];
        if (!orig.file) {
          return { ok: false, status: 409, error: 'Ese clip viral todavía no está montado (no hay video que revisar).' };
        }
        const lang: ShortLang = langOf(o.lang) || orig.lang || 'es';
        const title = oneLine(o.title, 200) || orig.title || oneLine(clip.textsByLang?.[lang]?.title, 200) || oneLine(clip.title, 200);
        return {
          ok: true,
          piece: {
            kind: 'viral',
            id,
            docId,
            lang,
            title,
            file: orig.file,
            ...(orig.lightFile ? { lightFile: orig.lightFile } : {}),
            resultFile: originalResultFile(o.viralDir, docId, id),
            langAsked: Boolean(langOf(o.lang)),
          },
        };
      }
    }

    const candidates: string[] = [];
    const url = String(clip.renderedReelUrl || '');
    const m = url.match(/^\/viral-clips-media\/exports\/([^/?#]+\.mp4)(?:[?#].*)?$/i);
    if (m) candidates.push(path.join(o.viralDir, 'exports', decodeURIComponent(m[1])));
    const inDoc = String(clip.savedDocFolderPath || '');
    const docFolder = o.docFolderOf ? o.docFolderOf(docId) : '';
    if (inDoc && docFolder) candidates.push(inDoc);
    const file = candidates.find(
      (f) => /\.mp4$/i.test(f) && fs.existsSync(f) && (isInside(path.join(o.viralDir, 'exports'), f) || (docFolder && isInside(docFolder, f)))
    );
    if (!file) return { ok: false, status: 409, error: 'Ese clip viral todavía no está montado (no hay video que revisar).' };
    // The language the video is in: the one asked for, else the one its file is named in, else the clip's own (a clip
    // with no language is in Spanish, as everywhere in Viral Clips)
    const lang: ShortLang = langOf(o.lang) || viralLangFromFile(clip, path.basename(file)) || (clip.lang === 'en' ? 'en' : 'es');
    const title = oneLine(o.title, 200) || oneLine(clip.textsByLang?.[lang]?.title, 200) || oneLine(clip.title, 200);
    return {
      ok: true,
      piece: { kind: 'viral', id, docId, lang, title, file, resultFile: path.join(o.viralDir, 'revisiones', `viral-${id}.json`), langAsked: Boolean(langOf(o.lang)) },
    };
  }

  // Fallback: piece exists ONLY in data/viral-clips/originals/<docId>/<clip>.json
  const origMatches = findViralOriginalMatches(o.viralDir, id, reqDocId || undefined, o.docFolderOf);
  if (!reqDocId) {
    if (origMatches.length > 1) {
      return { ok: false, status: 409, error: 'Ese clip original existe en varios documentales: indica docId.' };
    }
    if (origMatches.length === 1) {
      return { ok: false, status: 400, error: 'Para revisar un viral original hace falta indicar docId.' };
    }
    return { ok: false, status: 404, error: 'No se encontró ese clip viral.' };
  }
  if (origMatches.length === 0) {
    return { ok: false, status: 404, error: 'No se encontró ese clip viral.' };
  }
  const origOnly = origMatches[0];
  if (!origOnly.file) {
    return { ok: false, status: 409, error: 'Ese clip viral todavía no está montado (no hay video que revisar).' };
  }
  const lang: ShortLang = langOf(o.lang) || origOnly.lang || 'es';
  const title = oneLine(o.title, 200) || origOnly.title || '';
  return {
    ok: true,
    piece: {
      kind: 'viral',
      id,
      docId: origOnly.docId,
      lang,
      title,
      file: origOnly.file,
      ...(origOnly.lightFile ? { lightFile: origOnly.lightFile } : {}),
      resultFile: originalResultFile(o.viralDir, origOnly.docId, id),
      langAsked: Boolean(langOf(o.lang)),
    },
  };
}

/** A trailer by its id, the name of its folder in data/viral-clips/trailers/ («doc-…», «doc-…_3»). */
export function resolveTrailerPiece(o: { viralDir: string; id: string; lang?: unknown; title?: unknown }): Resolved {
  const id = String(o.id || '').trim();
  if (!ID_RE.test(id) || !/^doc-/i.test(id)) return { ok: false, status: 400, error: 'Falta el id del tráiler (el nombre de su carpeta).' };
  const root = path.join(o.viralDir, 'trailers');
  const dir = path.join(root, id);
  if (!isInside(root, dir)) return { ok: false, status: 404, error: 'No se encontró ese tráiler.' };
  const state = readJson(path.join(dir, 'trailer.json'));
  const fileName = path.basename(String(state?.fileName || ''));
  const file = fileName ? path.join(dir, fileName) : '';
  if (!file || !/\.mp4$/i.test(file) || !fs.existsSync(file) || !isInside(dir, file)) return { ok: false, status: 409, error: 'Ese tráiler todavía no está montado (no hay video que revisar).' };
  const light = path.join(dir, fileName.replace(/\.mp4$/i, '_ligero.mp4'));
  // (trailer.json is the trailer as it was mounted; ajustes.json and receta.json are the next montage's. A trailer with
  // no language is in Spanish.)
  const mounted: ShortLang = state?.lang === 'en' ? 'en' : 'es';
  const lang: ShortLang = langOf(o.lang) || mounted;
  const title =
    oneLine(o.title, 200) || oneLine(lang === mounted ? state?.mountedTitle : '', 200) || oneLine(lang === 'en' ? state?.recipe?.titleEn : state?.recipe?.title, 200);
  return {
    ok: true,
    piece: {
      kind: 'trailer',
      id,
      docId: id.replace(/_\d+$/, ''),
      lang,
      title,
      file,
      lightFile: fs.existsSync(light) ? light : undefined,
      resultFile: path.join(dir, 'revision_gemini.json'),
      langAsked: Boolean(langOf(o.lang)),
    },
  };
}

export function readShortResult(file: string): ShortReviewResult | null {
  const r = readJson(file);
  return r && typeof r === 'object' && r.via === 'Gemini web' ? (r as ShortReviewResult) : null;
}

/** Writes the result next to the piece (atomically), keeping the earlier ones as a short history. */
export function writeShortResult(file: string, r: ShortReviewResult): void {
  const before = readShortResult(file);
  const history = before
    ? [{ at: before.at, atText: before.atText, status: before.status, score: before.score, verdict: before.verdict }, ...(before.history || [])].slice(0, 10)
    : [];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...r, history }, null, 2));
  fs.renameSync(tmp, file);
}

// ---- the queue

export interface ShortReviewDeps {
  /** a folder of its own for the light copies (removed when each piece ends) */
  workDir: string;
  ffmpegPath: () => string;
  /** puts an order in the extension's queue (pendingGeminiCommands in server.ts) */
  enqueueOrder: (cmd: Record<string, any>) => void;
  dropOrder: (commandId: string) => void;
  /** why Gemini web cannot take a piece now ('' = free): a production, a documentary review */
  busyReason: () => string;
  /** which question a piece is asked and its fields, with what the server keeps about it now (server/shortReviewFields.ts) */
  questionFor: (piece: ShortPiece) => QuestionFor;
  /** true while the Mac has nothing else heavy: the light copy is then made at utility priority */
  utilityOk?: () => boolean;
  /** macOS memory pressure level (1 = normal, >= 2 = do not open another piece until it drops back to 1) */
  memoryPressure?: () => number;
  /** max pieces reviewed at once (defaults to SHORT_REVIEW_MAX_PARALLEL = 5) */
  maxParallel?: number;
  /** cooldown after Gemini «demasiadas solicitudes» before retrying sequentially (tests make it short) */
  rateLimitCooldownMs?: number;
  /** max wait for the previous tab's attach+submit signal before launching the next tab (0 in fast tests unless set) */
  dispatchCapMs?: number;
  log?: (line: string) => void;
  now?: () => number;
  /** the wait between two looks at whether Gemini is free (tests make it short) */
  pollMs?: number;
  /** the wait for one answer (tests make it short) */
  orderTimeoutMs?: number;
}

export type ShortStep = 'en-cola' | 'esperando' | 'copia-ligera' | 'preguntando' | '';

export function createShortReview(deps: ShortReviewDeps) {
  const now = deps.now || Date.now;
  const log = deps.log || ((l: string) => console.log(l));
  const pollMs = deps.pollMs ?? 30_000;
  const orderTimeoutMs = deps.orderTimeoutMs ?? SHORT_ORDER_TIMEOUT_MS;
  const maxParallel = Math.max(1, Math.floor(deps.maxParallel ?? SHORT_REVIEW_MAX_PARALLEL));
  const memoryPressure = deps.memoryPressure || (() => 1);
  const rateLimitCooldownMs = deps.rateLimitCooldownMs ?? (pollMs < 1000 ? 120 : SHORT_RATE_LIMIT_COOLDOWN_MS);
  const dispatchCapMs = deps.dispatchCapMs ?? (pollMs < 1000 ? 0 : SHORT_DISPATCH_CAP_MS);

  interface QueuedPiece {
    piece: ShortPiece;
    requeuedAfterLimit: boolean;
  }
  interface ActiveJob {
    piece: ShortPiece;
    step: ShortStep;
    since: number;
    waitingFor: string;
    cancelled: boolean;
    commandId: string;
    requeuedAfterLimit: boolean;
    sawParallel: boolean;
  }

  const queue: QueuedPiece[] = [];
  const active: ActiveJob[] = [];
  let effectiveLimit = maxParallel;
  let rateLimitUntil = 0;
  let cleanAfterLimit = 0;
  let pumpTimer: NodeJS.Timeout | null = null;

  // Event-driven front-tab gate: only one Gemini tab opens/attaches/submits at a time. The next piece launches as soon
  // as the extension reports attach+send via /api/extension/debug-log (or after dispatchCapMs = 40 s at most).
  interface ActiveDispatch {
    commandId: string;
    fileBase: string;
    since: number;
    seenAttach: boolean;
    uploadDone: boolean;
    timer: NodeJS.Timeout;
  }
  let activeDispatch: ActiveDispatch | null = null;
  const dispatchWaiters: Array<{ job: ActiveJob; wake: () => void }> = [];

  const wakeNextDispatcher = () => {
    while (dispatchWaiters.length > 0 && !activeDispatch) {
      const next = dispatchWaiters.shift()!;
      if (!next.job.cancelled) {
        next.wake();
        return;
      }
    }
  };

  const releaseDispatch = (commandId?: string) => {
    if (!activeDispatch) return;
    if (commandId && activeDispatch.commandId !== commandId) return;
    const cur = activeDispatch;
    activeDispatch = null;
    clearTimeout(cur.timer);
    wakeNextDispatcher();
  };

  const acquireDispatchTurn = async (job: ActiveJob): Promise<boolean> => {
    if (dispatchCapMs <= 0) return !job.cancelled;
    while (!job.cancelled && activeDispatch) {
      await new Promise<void>((resolve) => {
        dispatchWaiters.push({ job, wake: resolve });
      });
    }
    return !job.cancelled;
  };

  // One ffmpeg light-copy encode at a time, and never delete another active piece's light copy.
  const activeLightFiles = new Set<string>();
  let lightCopyChain: Promise<void> = Promise.resolve();
  const withLightCopyLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = lightCopyChain;
    let release!: () => void;
    lightCopyChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  type AskOutcome = { ok: boolean; text?: string; error?: string; limit?: boolean; silent?: boolean };
  const waiting = new Map<string, { resolve: (r: AskOutcome) => void; timer: NodeJS.Timeout }>();
  const key = (p: { kind: ShortKind; id: string }) => `${p.kind}:${p.id}`;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const ask = (job: ActiveJob, prompt: string, file: string): Promise<AskOutcome> => {
    const commandId = `${SHORT_REVIEW_COMMAND_PREFIX}${now()}-${crypto.randomBytes(3).toString('hex')}`;
    job.commandId = commandId;
    if (dispatchCapMs > 0) {
      if (activeDispatch) releaseDispatch();
      const capTimer = setTimeout(() => {
        releaseDispatch(commandId);
      }, dispatchCapMs);
      capTimer.unref?.();
      activeDispatch = {
        commandId,
        fileBase: path.basename(file),
        since: now(),
        seenAttach: false,
        uploadDone: false,
        timer: capTimer,
      };
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(commandId);
        if (job.commandId === commandId) job.commandId = '';
        releaseDispatch(commandId);
        try {
          deps.dropOrder(commandId);
        } catch {}
        resolve({ ok: false, silent: true, error: `Gemini no contestó en ${Math.round(orderTimeoutMs / 60000)} minutos.` });
      }, orderTimeoutMs);
      waiting.set(commandId, { resolve, timer });
      deps.enqueueOrder({
        commandId,
        remoteCommandId: commandId,
        docId: '',
        action: 'SEND_PROMPT',
        prompt,
        // (Etapa 1's video analyses: a new tab, Gemini's whole time for a video, the tab closed after the answer)
        stageNumber: DOC_REVIEW_GEMINI_STAGE,
        taskType: 'SHORT_REVIEW',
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

  /**
   * Extension debug events (/api/extension/debug-log): releases the front-tab dispatch gate as soon as the current
   * piece finishes attaching its video and sending its prompt (no changes to chrome-extension/ required).
   */
  const noteExtensionEvent = (body: any): boolean => {
    if (!activeDispatch || !body || typeof body !== 'object') return false;
    const ev = String(body.event || '');
    const data = body.data && typeof body.data === 'object' ? body.data : {};
    const stage = Number(data.stage ?? data.stageNumber ?? 0);
    const elapsedMs = now() - activeDispatch.since;

    if (ev === 'bg:attach-paths' && Array.isArray(data.names)) {
      if (data.names.some((n: any) => String(n || '') === activeDispatch?.fileBase)) {
        activeDispatch.seenAttach = true;
      }
      return false;
    }
    if (ev === 'gemini:attach-paths' && stage === DOC_REVIEW_GEMINI_STAGE) {
      if (!activeDispatch.seenAttach && elapsedMs < 1000) return false;
      activeDispatch.seenAttach = true;
      if (!data.ok || !data.uploaded?.done) {
        releaseDispatch(activeDispatch.commandId);
        return true;
      }
      activeDispatch.uploadDone = true;
      return false;
    }
    if ((ev === 'gemini:send-check' || ev === 'gemini:after-submit-loop') && stage === DOC_REVIEW_GEMINI_STAGE) {
      if (!activeDispatch.uploadDone && !activeDispatch.seenAttach) return false;
      releaseDispatch(activeDispatch.commandId);
      return true;
    }
    if (ev === 'gemini:status' && stage === DOC_REVIEW_GEMINI_STAGE) {
      const st = String(data.status || '');
      const tt = String(data.taskType || '');
      if (st === 'ERROR' && (!tt || tt === 'SHORT_REVIEW') && (activeDispatch.seenAttach || elapsedMs >= 1000)) {
        releaseDispatch(activeDispatch.commandId);
        return true;
      }
      if (st === 'STREAMING' && tt === 'SHORT_REVIEW' && activeDispatch.uploadDone) {
        releaseDispatch(activeDispatch.commandId);
        return true;
      }
    }
    return false;
  };

  /** remote-stage-result: true when the answer was one of these pieces (nothing else is done with it). */
  const handleRemoteResult = (body: any): boolean => {
    const id = String(body?.remoteCommandId || '');
    if (!id.startsWith(SHORT_REVIEW_COMMAND_PREFIX)) return false;
    const w = waiting.get(id);
    if (!w) return true;
    if (body?.isPartialContinuation) return true;
    waiting.delete(id);
    clearTimeout(w.timer);
    releaseDispatch(id);
    for (const j of active) {
      if (j.commandId === id) j.commandId = '';
    }
    try {
      deps.dropOrder(id);
    } catch {}
    const text = String(body?.text || '');
    if (body?.failed === true) w.resolve({ ok: false, error: String(body?.error || 'La extensión no pudo terminar el pedido.').slice(0, 300) });
    else if (body?.rateLimited === true || isGeminiLimitText(text)) w.resolve({ ok: false, limit: true, error: 'Gemini dice que hay demasiadas solicitudes.' });
    else if (text.trim().length < 40 || isGeminiShortFailure(text)) w.resolve({ ok: false, error: `Gemini contestó sin informe${text.trim() ? `: «${text.trim().slice(0, 120)}»` : '.'}` });
    else w.resolve({ ok: true, text });
    return true;
  };

  const base = (piece: ShortPiece, t0: number): Omit<ShortReviewResult, 'status' | 'error' | 'complete' | 'answer' | 'score' | 'verdict' | 'summary' | 'failures' | 'sent'> => ({
    kind: piece.kind,
    id: piece.id,
    docId: piece.docId,
    lang: piece.lang,
    title: piece.title,
    file: path.basename(piece.file),
    ...(piece.fileSha256 ? { fileSha256: piece.fileSha256 } : {}),
    via: 'Gemini web',
    model: 'Helium (High)',
    at: now(),
    atText: nyDateText(now()),
    tookMs: now() - t0,
  });

  const requeuePieceFront = (job: ActiveJob, piece: ShortPiece, requeuedAfterLimit: boolean) => {
    const k = key(piece);
    if (queue.some((q) => key(q.piece) === k)) return;
    if (active.some((j) => j !== job && !j.cancelled && key(j.piece) === k)) return;
    queue.unshift({ piece, requeuedAfterLimit });
  };

  const schedulePump = (delayMs: number) => {
    if (queue.length === 0) return;
    const ms = Math.max(10, Math.min(delayMs, pollMs));
    if (pumpTimer) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      pump();
    }, ms);
    pumpTimer.unref?.();
  };

  const reviewOne = async (job: ActiveJob) => {
    const asked = job.piece;
    let piece = asked;
    const t0 = now();
    const stopped = () => job.cancelled;
    let asking: { question?: ShortQuestion; fieldsLeftOut?: string[] } = {};
    const fail = (status: 'failed' | 'limit', error: string, sent: ShortReviewResult['sent'] = 'original') => {
      writeShortResult(piece.resultFile, {
        ...base(piece, t0),
        ...asking,
        sent,
        status,
        error,
        score: null,
        verdict: '',
        summary: '',
        failures: [],
        complete: false,
        answer: '',
      });
      log(`[Revisión corta] ${key(piece)}: ✗ ${error}`);
    };
    const waitWhileBusy = async (waitUntil: number): Promise<'ok' | 'stopped' | 'timeout'> => {
      let waited = false;
      for (let why = deps.busyReason(); why && !stopped(); why = deps.busyReason()) {
        waited = true;
        job.step = 'esperando';
        job.waitingFor = why;
        if (now() >= waitUntil) {
          fail('failed', `Gemini siguió ocupado (${why}) más de ${Math.round(SHORT_WAIT_MAX_MS / 3600000)} horas: pide la revisión otra vez.`);
          return 'timeout';
        }
        await sleep(pollMs);
      }
      job.waitingFor = '';
      if (stopped()) return 'stopped';
      // Once a documentary review or production finishes, let other queued pieces start in parallel too.
      if (waited) pump();
      return 'ok';
    };

    // (a production or a documentary review that uses Gemini goes first)
    job.step = 'esperando';
    const waitUntil = now() + SHORT_WAIT_MAX_MS;
    if ((await waitWhileBusy(waitUntil)) !== 'ok') return;
    if (!fs.existsSync(piece.file)) return fail('failed', 'El video de la pieza ya no está.');
    const expectedSha = piece.fileSha256 || '';
    if (!expectedSha) {
      return fail('failed', 'Falta la huella del video encolado: pide otra revisión.');
    }
    if (sha256OfFile(piece.file) !== expectedSha) {
      return fail('failed', 'El video cambió mientras esperaba revisión: pide otra revisión.');
    }
    const ffmpeg = deps.ffmpegPath();
    const probe = await probeShort(ffmpeg, piece.file, stopped);
    // (cancelled while its length was being read: nothing is asked)
    if (stopped()) return;
    const seconds = probe.seconds;
    // (the video's own sound label says its language, when nobody asked for one)
    if (probe.audioLang && probe.audioLang !== piece.lang && !piece.langAsked) piece = { ...piece, lang: probe.audioLang };
    if (seconds > SHORT_MAX_SEC + 1) return fail('failed', `La pieza dura ${clock(seconds)}: Gemini web solo acepta videos de 5 minutos como mucho.`);
    // the piece itself, or a light copy when it is big (the trailer's own when it is newer than the trailer)
    let send = piece.file;
    let sent: ShortReviewResult['sent'] = 'original';
    let made = '';
    const size = fs.statSync(piece.file).size;
    if (size > SHORT_LIGHT_OVER_BYTES) {
      const own = piece.lightFile && fs.existsSync(piece.lightFile) && fs.statSync(piece.lightFile).mtimeMs >= fs.statSync(piece.file).mtimeMs ? piece.lightFile : '';
      if (own) send = own;
      else {
        job.step = 'copia-ligera';
        const copyRes = await withLightCopyLock(async (): Promise<{ ok: boolean; file?: string; stopped?: boolean }> => {
          if (stopped()) return { ok: false, stopped: true };
          fs.mkdirSync(deps.workDir, { recursive: true });
          // Remove orphaned copies left by a previous crashed server, never touching copies held by active reviews.
          try {
            for (const n of fs.readdirSync(deps.workDir)) {
              if (!/\.mp4$/i.test(n)) continue;
              const full = path.join(deps.workDir, n);
              if (activeLightFiles.has(full)) continue;
              fs.rmSync(full, { force: true });
            }
          } catch {}
          const outFile = path.join(deps.workDir, `${piece.kind}-${piece.id}-${now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
          activeLightFiles.add(outFile);
          made = outFile;
          const priority: RunPriority = deps.utilityOk?.() ? 'utility' : 'background';
          const r = await runLow(ffmpeg, shortLightArgs(piece.file, outFile), 30 * 60 * 1000, stopped, priority);
          if (stopped()) {
            try {
              fs.rmSync(outFile, { force: true });
            } catch {}
            activeLightFiles.delete(outFile);
            made = '';
            return { ok: false, stopped: true };
          }
          if (r.code !== 0 || !fs.existsSync(outFile) || fs.statSync(outFile).size < 20_000) {
            try {
              fs.rmSync(outFile, { force: true });
            } catch {}
            activeLightFiles.delete(outFile);
            made = '';
            return { ok: false };
          }
          return { ok: true, file: outFile };
        });
        if (!copyRes.ok || !copyRes.file) {
          if (copyRes.stopped) return;
          return fail('failed', 'No se pudo hacer la copia ligera de la pieza.');
        }
        send = copyRes.file;
      }
      sent = 'copia ligera';
    }
    try {
      const waitDispatchReady = async (): Promise<'ok' | 'requeue' | 'stop'> => {
        while (true) {
          // Re-check before entering «preguntando» so a documentary review or production that started during probe/light-copy
          // never gets jumped by this piece (no deadlock because busy() is false while step !== 'preguntando').
          if ((await waitWhileBusy(waitUntil)) !== 'ok') return 'stop';
          if (!(await acquireDispatchTurn(job))) return 'stop';
          if (deps.busyReason()) continue;
          // If a peer tab already hit Gemini's rate limit while this piece was preparing, step aside cleanly without bursting.
          if (now() < rateLimitUntil && active.filter((j) => !j.cancelled).length > 1) return 'requeue';
          return 'ok';
        }
      };
      const gate1 = await waitDispatchReady();
      if (gate1 === 'stop') return;
      if (gate1 === 'requeue') {
        requeuePieceFront(job, asked, job.requeuedAfterLimit);
        log(`[Revisión corta] ${key(piece)}: otra pestaña tocó el límite de Gemini; vuelve a la cola sin insistir.`);
        return;
      }
      job.step = 'preguntando';
      if (expectedSha && sha256OfFile(piece.file) !== expectedSha) {
        return fail('failed', 'El video cambió antes de enviarse a Gemini: pide otra revisión.', sent);
      }
      const q = deps.questionFor(piece);
      if (q.title && piece.lang !== asked.lang) piece = { ...piece, title: q.title };
      // Frozen transcript fields (including explicit empty strings) NEVER fall back to a newer recipe read later.
      const baseFields: QuestionFields = piece.questionFields
        ? { ...q.fields, EXPECTED_TRANSCRIPT: '', LAST_WORDS: '', ...piece.questionFields }
        : { ...q.fields };
      const fields: QuestionFields = { ...baseFields, DURATION_SEC: seconds > 0 ? String(Math.round(seconds)) : '' };
      const prompt = shortPrompt(q.question, fields, sent === 'copia ligera');
      asking = { question: q.question, fieldsLeftOut: missingFields(TEMPLATES[q.question], fields) };
      const readable = (t?: string) => {
        const r = parseShortAnswer(t || '');
        return r.complete && r.score !== null;
      };
      let out = await ask(job, prompt, send);
      // one more time when the program's lines are missing or it failed by itself (never after a limit or a silence:
      // the extension does not tell the limit of this kind of order, so a silence may be it)
      if (!stopped() && !out.limit && !out.silent && (!out.ok || !readable(out.text))) {
        const gate2 = await waitDispatchReady();
        if (gate2 === 'stop') return;
        if (gate2 === 'requeue' || now() < rateLimitUntil) {
          if (!out.ok) {
            requeuePieceFront(job, asked, job.requeuedAfterLimit);
            return;
          }
        } else {
          job.step = 'preguntando';
          const again = await ask(job, prompt, send);
          // (the second answer only when it reads better, or when the first was none)
          if (again.limit ? !out.ok : again.ok && (readable(again.text) || !out.ok)) out = again;
        }
      }
      if (stopped()) return;
      if (out.limit) {
        const wasParallelMode = effectiveLimit > 1 || job.sawParallel;
        effectiveLimit = 1;
        cleanAfterLimit = 0;
        rateLimitUntil = Math.max(rateLimitUntil, now() + rateLimitCooldownMs);
        if (wasParallelMode && !job.requeuedAfterLimit) {
          requeuePieceFront(job, asked, true);
          log(
            `[Revisión corta] ${key(piece)}: límite de Gemini en paralelo → bajando a 1 a la vez, esperando ${Math.max(
              1,
              Math.round(rateLimitCooldownMs / 1000)
            )} s y devolviendo la pieza a la cola.`
          );
          return;
        }
        return fail('limit', 'Gemini dice que hay demasiadas solicitudes: pide la revisión más tarde.', sent);
      }
      if (out.silent) {
        if (effectiveLimit > 1) {
          effectiveLimit = 1;
          cleanAfterLimit = 0;
        }
        return fail('limit', String(out.error || 'Gemini no contestó.'), sent);
      }
      if (!out.ok) return fail('failed', String(out.error || 'Gemini no contestó.'), sent);
      if (expectedSha && sha256OfFile(piece.file) !== expectedSha) {
        return fail('failed', 'El video cambió mientras Gemini lo revisaba: el resultado se descarta para no aprobar otro archivo.', sent);
      }
      const parsed = parseShortAnswer(out.text || '');
      // Advisory-only (AVISO, 0 cr) local Vision/OCR checks for vertical title-over-face, missing top title, and small caption digits
      const titleCheck = await runVerticalTitleCheck(piece.file).catch(() => ({
        ok: true,
        skipped: true,
        titleOverFace: false,
        missingTopTitle: false,
        warnings: [] as string[],
      }));
      const captionCheck = await runVerticalCaptionCheck(piece.file).catch(() => ({
        ok: true,
        skipped: true,
        smallCaptionDigits: false,
        medianInkRatio: null as number | null,
        mixedSampleCount: 0,
        warnings: [] as string[],
        raw: null as any,
      }));
      const musicBedCheck = await runMusicBedCheck(piece.file, { mode: 'mp4' }).catch((err: any) => ({
        ok: true,
        skipped: true,
        noRealMusicBed: false,
        mode: 'mp4' as const,
        reasons: [] as string[],
        warnings: [] as string[],
        error: String(err?.message || err || 'error inesperado').slice(0, 160),
      }));
      const musicBedWarnings = [
        ...musicBedCheck.warnings,
        ...(musicBedCheck.skipped
          ? [`AVISO (música sin comprobar): no se pudo analizar la cama musical (${musicBedCheck.error || 'comprobador no disponible'}).`]
          : []),
      ];
      const musicIsSilent = Array.isArray(musicBedCheck.reasons) && musicBedCheck.reasons.includes('nearly_silent_audio');
      const voiceMusicBalanceCheck = await runVoiceMusicBalanceCheck(piece.file, { mode: 'mp4' }).catch((err: any) => ({
        ok: true,
        skipped: true,
        musicTooLoud: false,
        severity: null as 'alta' | 'media' | null,
        mode: 'mp4' as const,
        estimatedVoiceOverMusicDb: null as number | null,
        minDb: 14,
        warnings: [] as string[],
        error: String(err?.message || err || 'error inesperado').slice(0, 160),
      }));
      const voiceMusicBalanceWarnings = [
        ...voiceMusicBalanceCheck.warnings,
        ...(voiceMusicBalanceCheck.skipped && !(musicIsSilent && (voiceMusicBalanceCheck as any).reason === 'nearly_silent_audio')
          ? [
              `AVISO (balance voz-música sin comprobar): no se pudo medir la separación voz-música (${voiceMusicBalanceCheck.error || 'comprobador no disponible'}).`,
            ]
          : []),
      ];
      const trailingBlackCheck = await runTrailingBlackCheck(piece.file).catch((err: any) => ({
        ok: true,
        skipped: true,
        trailingBlack: false,
        severity: null as 'alta' | 'media' | null,
        trailingBlackSec: null as number | null,
        blackStartSec: null as number | null,
        maxAllowedSec: 0.5,
        warnings: [] as string[],
        error: String(err?.message || err || 'error inesperado').slice(0, 160),
      }));
      const trailingBlackWarnings = [
        ...trailingBlackCheck.warnings,
        ...(trailingBlackCheck.skipped
          ? [
              `AVISO (final en negro sin comprobar): no se pudo analizar el tramo final del video (${trailingBlackCheck.error || 'comprobador no disponible'}).`,
            ]
          : []),
      ];
      const musicTailCheck = await runMusicTailCheck(piece.file, {
        ...(piece.musicStemFile ? { musicStemPath: piece.musicStemFile } : {}),
      }).catch((err: any) => ({
        ok: true,
        skipped: true,
        musicEndsEarly: false,
        severity: null as 'alta' | 'media' | null,
        durationSec: null as number | null,
        lastActiveSec: null as number | null,
        trailingSilenceSec: null as number | null,
        maxAllowedSec: 1.5,
        warnings: [] as string[],
        error: String(err?.message || err || 'error inesperado').slice(0, 160),
      }));
      const musicTailWarnings = [
        ...musicTailCheck.warnings,
        ...(musicTailCheck.skipped
          ? [
              `AVISO (música hasta el final sin comprobar): no se pudo medir el final del audio (${musicTailCheck.error || 'comprobador no disponible'}).`,
            ]
          : []),
      ];
      const sideSafeCheck = await runVerticalSideSafeCheck(piece.file).catch((err: any) => ({
        ok: true,
        skipped: true,
        flagged: false,
        severity: null as 'alta' | 'media' | null,
        firstViolationSec: null as number | null,
        worstLeftPct: null as number | null,
        worstRightPct: null as number | null,
        worstLeftText: null as string | null,
        worstRightText: null as string | null,
        altaCount: 0,
        mediaCount: 0,
        warnings: [] as string[],
        error: String(err?.message || err || 'error inesperado').slice(0, 160),
      }));
      const captionSplitCheck = Array.isArray(captionCheck.raw?.captionCues)
        ? checkSplitCaptionBreaks(captionCheck.raw.captionCues)
        : { ok: true, flagged: false, cueCount: 0, affectedCueCount: 0, issueCount: 0, issues: [], warnings: [] as string[] };
      // Raydel 12/31 10:22 AM + Skeptic R1 #3 + R2 #2/#4: shared voice word-alignment loader bound to the active video/run dir;
      // when subtitles exist on screen but no word alignment is available, emit an explicit advisory "sin comprobar" instead of silent pass!
      const voiceWordsForDrift =
        Array.isArray(piece.voiceWords) && piece.voiceWords.length > 0
          ? piece.voiceWords
          : piece.file
            ? loadAlignedVoiceWordsFromDir(path.dirname(piece.file), {
                expectedMediaBase: path.basename(piece.file),
                ...(expectedSha ? { expectedVideoSha256: expectedSha } : {}),
              })
            : [];
      const hasScreenCaptions = Array.isArray(captionCheck.raw?.captionCues) && captionCheck.raw.captionCues.length > 0;
      const captionDriftCheck =
        hasScreenCaptions && voiceWordsForDrift.length > 0
          ? checkCaptionVoiceDrift(captionCheck.raw.captionCues, voiceWordsForDrift, { maxDriftSec: 0.3 })
          : {
              ok: true,
              skipped: true,
              flagged: false,
              maxAllowedDriftSec: 0.3,
              maxObservedDriftSec: 0,
              checkedCueCount: 0,
              driftedCount: 0,
              issues: [],
              warnings: hasScreenCaptions
                ? ['AVISO (desfase voz-subtítulos sin comprobar): faltan marcas de voz alineadas para verificar la sincronización de subtítulos.']
                : ([] as string[]),
            };
      if (expectedSha && sha256OfFile(piece.file) !== expectedSha) {
        return fail('failed', 'El video cambió mientras se comprobaban títulos, subtítulos y música: el resultado se descarta para no aprobar otro archivo.', sent);
      }
      const captionSplitFailures = captionSplitCheck.issues.map((iss) => {
        const sec = toSec(iss.t);
        const validSec = Number.isFinite(sec) && sec >= 0 ? sec : 0;
        return {
          t: validSec,
          at: clock(validSec),
          type: 'subtitulo_partido',
          severity: 'aviso' as ReviewSeverity,
          sees: `AVISO (${iss.kind}): «${iss.text.slice(0, 90)}»`,
          should: 'Respetar signos de puntuación, comillas cortas y guiones al partir las tarjetas de subtítulos (comprobación local en modo AVISO).',
        };
      });
      const combinedFailures = [
        ...parsed.failures,
        ...titleCheck.warnings.map((w) => ({
          t: 0,
          at: '0:00',
          type: 'titulo_vertical',
          severity: 'aviso' as ReviewSeverity,
          sees: w,
          should: 'Revisar el título inicial y el título superior persistente antes de publicar (comprobación local en modo AVISO).',
        })),
        ...captionCheck.warnings.map((w) => ({
          t: 0,
          at: '0:00',
          type: 'cifras_subtitulo',
          severity: 'aviso' as ReviewSeverity,
          sees: w,
          should: 'Usar una fuente con cifras alineadas si los números de subtítulos se ven demasiado pequeños (comprobación local en modo AVISO).',
        })),
        ...sideSafeCheck.warnings.map((w) => {
          const sec =
            typeof sideSafeCheck.firstViolationSec === 'number' && Number.isFinite(sideSafeCheck.firstViolationSec) && sideSafeCheck.firstViolationSec >= 0
              ? sideSafeCheck.firstViolationSec
              : 0;
          return {
            t: sec,
            at: clock(sec),
            type: 'margenes_laterales',
            severity: 'aviso' as ReviewSeverity,
            sees: w,
            should: 'Corregir hacia los márgenes laterales canónicos (≥6 % izquierda, ≥14 % derecha para botones de TikTok/Reels/Shorts; comprobación local en modo AVISO).',
          };
        }),
        ...captionDriftCheck.warnings.map((w) => {
          const sec = captionDriftCheck.issues[0]?.t ?? 0;
          return {
            t: sec,
            at: clock(sec),
            type: 'desfase_voz_subtitulos',
            severity: 'aviso' as ReviewSeverity,
            sees: w,
            should: 'Alinear los subtítulos con las marcas reales de la voz (sin interpolar por cantidad de letras; comprobación local en modo AVISO).',
          };
        }),
        ...musicBedWarnings.map((w) => ({
          t: 0,
          at: '0:00',
          type: musicBedCheck.skipped
            ? 'musica_sin_comprobar'
            : musicIsSilent
              ? 'audio_casi_silencioso'
              : 'musica_sintetica',
          severity: 'aviso' as ReviewSeverity,
          sees: w,
          should: musicBedCheck.skipped
            ? 'Verificar por qué falló el comprobador local de cama musical (comprobación local en modo AVISO).'
            : musicIsSilent
              ? 'Revisar la mezcla de audio (voz y música) porque el video casi no tiene señal audible (comprobación local en modo AVISO).'
              : 'Usar una pista musical real (p. ej. Suno) en lugar de un dron o zumbido sintético (comprobación local en modo AVISO).',
        })),
        ...voiceMusicBalanceWarnings.map((w) => ({
          t: 0,
          at: '0:00',
          type: voiceMusicBalanceCheck.skipped
            ? 'balance_voz_musica_sin_comprobar'
            : voiceMusicBalanceCheck.severity === 'alta'
              ? 'musica_demasiado_alta'
              : 'musica_algo_alta',
          severity: 'aviso' as ReviewSeverity,
          sees: w,
          should: voiceMusicBalanceCheck.skipped
            ? 'Verificar por qué no se pudo medir la separación voz-música (comprobación local en modo AVISO).'
            : 'Bajar la música de fondo o aplicar sidechain ducking para mantener al menos ~14 dB bajo la voz narrativa (comprobación local en modo AVISO).',
        })),
        ...trailingBlackWarnings.map((w) => {
          const hasStart =
            !trailingBlackCheck.skipped &&
            typeof trailingBlackCheck.blackStartSec === 'number' &&
            Number.isFinite(trailingBlackCheck.blackStartSec) &&
            trailingBlackCheck.blackStartSec >= 0;
          const tSec = hasStart ? trailingBlackCheck.blackStartSec! : 0;
          return {
            t: tSec,
            at: hasStart ? clock(tSec) : trailingBlackCheck.skipped ? '0:00' : 'final',
            type: trailingBlackCheck.skipped ? 'final_en_negro_sin_comprobar' : 'final_en_negro',
            severity: 'aviso' as ReviewSeverity,
            sees: w,
            should: trailingBlackCheck.skipped
              ? 'Verificar por qué no se pudo analizar si el video termina en negro (comprobación local en modo AVISO).'
              : 'Evitar que el corto termine en negro más de 0,5 s: recortar el fundido a negro o cerrar sobre una escena iluminada (comprobación local en modo AVISO).',
          };
        }),
        ...musicTailWarnings.map((w) => {
          const hasStart =
            !musicTailCheck.skipped &&
            typeof musicTailCheck.lastActiveSec === 'number' &&
            Number.isFinite(musicTailCheck.lastActiveSec) &&
            musicTailCheck.lastActiveSec >= 0;
          const tSec = hasStart ? musicTailCheck.lastActiveSec! : 0;
          return {
            t: tSec,
            at: hasStart ? clock(tSec) : musicTailCheck.skipped ? '0:00' : 'final',
            type: musicTailCheck.skipped ? 'musica_final_sin_comprobar' : 'musica_corta_al_final',
            severity: (musicTailCheck.musicEndsEarly ? 'grave' : 'aviso') as ReviewSeverity,
            sees: w,
            should: musicTailCheck.skipped
              ? 'Verificar por qué no se pudo comprobar si la música llega hasta el final del video.'
              : 'La música debe cubrir todo el video vertical con fundido en el último segundo: remontar extendiendo la pista musical hasta el final.',
          };
        }),
        ...captionSplitFailures,
      ];
      const effectiveVerdict = musicTailCheck.musicEndsEarly ? 'arreglar' : parsed.verdict;
      writeShortResult(piece.resultFile, {
        ...base(piece, t0),
        ...asking,
        sent,
        status: 'done',
        error: parsed.score === null ? 'Gemini no dio la nota en su formato: mira su respuesta.' : '',
        score: parsed.score,
        verdict: effectiveVerdict,
        summary: parsed.summary,
        failures: combinedFailures,
        ...(titleCheck.warnings.length ? { localTitleWarnings: titleCheck.warnings } : {}),
        ...(captionCheck.warnings.length ? { localCaptionWarnings: captionCheck.warnings } : {}),
        ...(musicBedWarnings.length ? { localMusicBedWarnings: musicBedWarnings } : {}),
        ...(voiceMusicBalanceWarnings.length ? { localVoiceMusicWarnings: voiceMusicBalanceWarnings } : {}),
        ...(trailingBlackWarnings.length ? { localTrailingBlackWarnings: trailingBlackWarnings } : {}),
        ...(captionSplitCheck.warnings.length ? { localCaptionSplitWarnings: captionSplitCheck.warnings } : {}),
        complete: parsed.complete,
        answer: String(out.text || '').slice(0, 30_000),
      });
      // Recover concurrency only after clean sequential reviews (never from peers that started before the rate limit).
      if (effectiveLimit < maxParallel && !job.sawParallel) {
        cleanAfterLimit += 1;
        if (cleanAfterLimit >= SHORT_RATE_LIMIT_RECOVERY_OKS) {
          effectiveLimit = maxParallel;
          cleanAfterLimit = 0;
          log(`[Revisión corta] ${SHORT_RATE_LIMIT_RECOVERY_OKS} respuestas limpias seguidas → volviendo a ${effectiveLimit} a la vez.`);
        }
      }
      log(`[Revisión corta] ${key(piece)}: ${parsed.score ?? '?'}/10, ${parsed.verdict || 'sin veredicto'}, ${parsed.failures.length} fallos (${Math.round((now() - t0) / 1000)} s)`);
    } finally {
      if (made) {
        try {
          fs.rmSync(made, { force: true });
        } catch {}
        activeLightFiles.delete(made);
      }
    }
  };

  const runJob = async (job: ActiveJob) => {
    try {
      await reviewOne(job);
    } catch (e: any) {
      try {
        writeShortResult(job.piece.resultFile, {
          ...base(job.piece, job.since),
          sent: 'original',
          status: 'failed',
          error: String(e?.message || e).slice(0, 300),
          score: null,
          verdict: '',
          summary: '',
          failures: [],
          complete: false,
          answer: '',
        });
      } catch {}
    } finally {
      const at = active.indexOf(job);
      if (at >= 0) active.splice(at, 1);
      pump();
    }
  };

  const pump = () => {
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    while (queue.length > 0 && active.length < effectiveLimit) {
      const waitLimitMs = rateLimitUntil - now();
      if (waitLimitMs > 0) {
        schedulePump(waitLimitMs);
        break;
      }
      if (memoryPressure() >= 2) {
        schedulePump(pollMs);
        break;
      }
      const busyWhy = deps.busyReason();
      if (busyWhy && active.length > 0) {
        schedulePump(pollMs);
        break;
      }
      // Never start the same piece while a cancelled run of it is still winding down.
      const idx = queue.findIndex((q) => !active.some((j) => key(j.piece) === key(q.piece)));
      if (idx < 0) {
        schedulePump(pollMs);
        break;
      }
      const item = queue.splice(idx, 1)[0];
      const job: ActiveJob = {
        piece: item.piece,
        step: 'en-cola',
        since: now(),
        waitingFor: '',
        cancelled: false,
        commandId: '',
        requeuedAfterLimit: item.requeuedAfterLimit,
        sawParallel: false,
      };
      active.push(job);
      const live = active.filter((j) => !j.cancelled);
      if (live.length > 1) {
        for (const j of live) j.sawParallel = true;
      }
      void runJob(job);
      if (busyWhy) break;
    }
  };

  const toPublicJob = (j: ActiveJob) => ({
    kind: j.piece.kind,
    id: j.piece.id,
    title: j.piece.title,
    step: j.step,
    waitingFor: j.waitingFor,
    since: j.since,
  });

  return {
    handleRemoteResult,
    noteExtensionEvent,
    /** Puts a piece in the queue (asked twice, it is there once). */
    add(piece: ShortPiece): { ok: true; position: number; already: boolean } | { ok: false; status: number; error: string } {
      const k = key(piece);
      // (one that was cancelled is on its way out, which can take one wait: asked again, it goes in the queue)
      if (active.some((j) => !j.cancelled && key(j.piece) === k)) return { ok: true, position: 0, already: true };
      const existingAt = queue.findIndex((q) => key(q.piece) === k);
      if (existingAt >= 0) return { ok: true, position: existingAt + 1, already: true };
      if (queue.length >= SHORT_QUEUE_MAX) return { ok: false, status: 429, error: `Ya hay ${SHORT_QUEUE_MAX} piezas esperando: pide más cuando avancen.` };
      const sha = piece.fileSha256 || sha256OfFile(piece.file);
      if (!sha) {
        return { ok: false, status: 400, error: 'No se pudo leer la huella del video para encolarlo: inténtalo de nuevo.' };
      }
      const frozen: ShortPiece = {
        ...piece,
        fileSha256: sha,
        ...(piece.questionFields ? { questionFields: { ...piece.questionFields } } : {}),
      };
      queue.push({ piece: frozen, requeuedAfterLimit: false });
      log(`[Revisión corta] ${k}: en cola (${queue.length})`);
      pump();
      const queuedAt = queue.findIndex((q) => key(q.piece) === k);
      return { ok: true, position: queuedAt >= 0 ? queuedAt + 1 : 0, already: false };
    },
    /** Where a piece is: running (and on what), waiting in the queue, or neither. */
    where(kind: ShortKind, id: string): { running: boolean; step: ShortStep; waitingFor: string; position: number } {
      const k = `${kind}:${id}`;
      const liveJob = active.find((j) => !j.cancelled && key(j.piece) === k);
      if (liveJob) return { running: true, step: liveJob.step, waitingFor: liveJob.waitingFor, position: 0 };
      const at = queue.findIndex((q) => key(q.piece) === k);
      if (at >= 0) return { running: false, step: 'en-cola', waitingFor: '', position: at + 1 };
      const closingJob = active.find((j) => key(j.piece) === k);
      if (closingJob) return { running: true, step: closingJob.step, waitingFor: closingJob.waitingFor, position: 0 };
      return { running: false, step: '', waitingFor: '', position: 0 };
    },
    /** The queue for the routes: active pieces (plus `current` for backwards compatibility) and the ones waiting. */
    list() {
      const activeList = active.map(toPublicJob);
      return {
        current: activeList[0] || null,
        active: activeList,
        queued: queue.map((q) => ({ kind: q.piece.kind, id: q.piece.id, title: q.piece.title })),
        maxParallel,
        effectiveLimit,
      };
    },
    /** True while any piece is being asked in Gemini (a documentary review waits for all active pieces to finish). */
    busy: () => active.some((j) => j.step === 'preguntando'),
    /** Full resolved paths of rendered music stems currently referenced by queued or active reviews (must never be pruned). */
    referencedMusicStemPaths(): Set<string> {
      const out = new Set<string>();
      for (const q of queue) {
        if (q.piece.musicStemFile) out.add(path.resolve(q.piece.musicStemFile));
      }
      for (const j of active) {
        if (!j.cancelled && j.piece.musicStemFile) out.add(path.resolve(j.piece.musicStemFile));
      }
      return out;
    },
    /** Takes a piece out of the queue, or stops only that active piece (leaving sibling active pieces untouched). */
    cancel(kind: ShortKind, id: string): boolean {
      const k = `${kind}:${id}`;
      const at = queue.findIndex((q) => key(q.piece) === k);
      if (at >= 0) {
        queue.splice(at, 1);
        return true;
      }
      const job = active.find((j) => !j.cancelled && key(j.piece) === k);
      if (job) {
        job.cancelled = true;
        for (let i = dispatchWaiters.length - 1; i >= 0; i--) {
          if (dispatchWaiters[i].job === job) {
            const [dw] = dispatchWaiters.splice(i, 1);
            dw.wake();
          }
        }
        const cmdId = job.commandId;
        if (cmdId) releaseDispatch(cmdId);
        const w = cmdId ? waiting.get(cmdId) : null;
        if (w) {
          clearTimeout(w.timer);
          waiting.delete(cmdId);
          job.commandId = '';
          try {
            deps.dropOrder(cmdId);
          } catch {}
          w.resolve({ ok: false, error: 'Cancelada.' });
        }
        return true;
      }
      return false;
    },
  };
}

export type ShortReview = ReturnType<typeof createShortReview>;
