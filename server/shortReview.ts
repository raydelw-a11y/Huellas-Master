// Viral clips and trailers checked by Gemini web (12/25/2026). The user's order that day (1:23 AM): Gemini through the
// API is only for the voice, every review goes through Gemini web. Antigravity reviewed these pieces through the API,
// stopped, and has no way to attach a video; the app has one: the extension attaches files from the Mac's disk, as in
// the whole-documentary review (server/docReviewGemini.ts), whose kind of order this reuses.
//
// One piece at a time, in a clean tab of its own with Helium on High, the whole video in one go (a viral clip or a
// trailer lasts a minute or two and Gemini web takes five at most). Over ~70 MB it goes as a light copy, 720 px on its
// short side. A piece waits while a production or a documentary review is using Gemini. The questions are the ones
// Antigravity scored these pieces with (server/shortReviewPrompts.ts), so the score means the same as before. The answer
// (a score out of 10, a verdict and every failure with its second) is saved next to the piece with its date and «Gemini
// web». Nothing in the piece is changed, and only files inside data/viral-clips/ or the documentary's own folder are read.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { channelReviewRule, sloganLangOf } from '../src/utils/officialSlogan';
import type { ReviewSeverity, RunPriority } from './docReview';
import { runLow } from './docReview';
import { isGeminiLimitText, isGeminiShortFailure, DOC_REVIEW_GEMINI_STAGE } from './docReviewGemini';
import {
  VIRAL_PROMPT,
  EPIC_TRAILER_PROMPT,
  POV_TRAILER_PROMPT,
  TIMELINE_TRAILER_PROMPT,
  OTHER_TRAILER_PROMPT,
  BACKGROUND_QUESTION,
  PROGRAM_LINES,
  LIGHT_COPY_NOTE,
  fillQuestion,
  missingFields,
  type QuestionFields,
} from './shortReviewPrompts';
import { viralLangFromFile, type QuestionFor, type ShortQuestion } from './shortReviewFields';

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

export type ShortKind = 'viral' | 'trailer';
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

/** A viral clip by its id («vc-…»): its saved list in data/viral-clips/saved/, its video in data/viral-clips/exports/
 * (else the copy saved in the documentary's folder). */
export function resolveViralPiece(o: { viralDir: string; id: string; lang?: unknown; title?: unknown; docFolderOf?: (docId: string) => string }): Resolved {
  const id = String(o.id || '').trim();
  if (!ID_RE.test(id)) return { ok: false, status: 400, error: 'Falta el id del clip viral.' };
  const savedDir = path.join(o.viralDir, 'saved');
  let names: string[] = [];
  try {
    names = fs.readdirSync(savedDir).filter((n) => /^[A-Za-z0-9_-]+\.json$/.test(n));
  } catch {}
  for (const name of names) {
    const saved = readJson(path.join(savedDir, name));
    const clip = Array.isArray(saved?.clips) ? saved.clips.find((c: any) => c && String(c.id) === id) : null;
    if (!clip) continue;
    const docId = String(saved?.docId || name.replace(/\.json$/, ''));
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
  return { ok: false, status: 404, error: 'No se encontró ese clip viral.' };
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
  const queue: ShortPiece[] = [];
  let current: { piece: ShortPiece; step: ShortStep; since: number; waitingFor: string; cancelled: boolean; commandId: string } | null = null;
  let pumping = false;
  type AskOutcome = { ok: boolean; text?: string; error?: string; limit?: boolean; silent?: boolean };
  const waiting = new Map<string, { resolve: (r: AskOutcome) => void; timer: NodeJS.Timeout }>();
  const key = (p: { kind: ShortKind; id: string }) => `${p.kind}:${p.id}`;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const ask = (prompt: string, file: string): Promise<AskOutcome> => {
    const commandId = `${SHORT_REVIEW_COMMAND_PREFIX}${now()}-${crypto.randomBytes(3).toString('hex')}`;
    if (current) current.commandId = commandId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(commandId);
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

  /** remote-stage-result: true when the answer was one of these pieces (nothing else is done with it). */
  const handleRemoteResult = (body: any): boolean => {
    const id = String(body?.remoteCommandId || '');
    if (!id.startsWith(SHORT_REVIEW_COMMAND_PREFIX)) return false;
    const w = waiting.get(id);
    if (!w) return true;
    if (body?.isPartialContinuation) return true;
    waiting.delete(id);
    clearTimeout(w.timer);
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
    via: 'Gemini web',
    model: 'Helium (High)',
    at: now(),
    atText: nyDateText(now()),
    tookMs: now() - t0,
  });

  const reviewOne = async (asked: ShortPiece) => {
    let piece = asked;
    const t0 = now();
    const cur = current!;
    const stopped = () => cur.cancelled;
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
    // (a production or a documentary review that uses Gemini goes first)
    cur.step = 'esperando';
    const waitUntil = now() + SHORT_WAIT_MAX_MS;
    for (let why = deps.busyReason(); why && !stopped(); why = deps.busyReason()) {
      cur.waitingFor = why;
      if (now() >= waitUntil) return fail('failed', `Gemini siguió ocupado (${why}) más de ${Math.round(SHORT_WAIT_MAX_MS / 3600000)} horas: pide la revisión otra vez.`);
      await sleep(pollMs);
    }
    cur.waitingFor = '';
    if (stopped()) return;
    if (!fs.existsSync(piece.file)) return fail('failed', 'El video de la pieza ya no está.');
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
        cur.step = 'copia-ligera';
        fs.mkdirSync(deps.workDir, { recursive: true });
        // (one piece at a time: a copy still here was left by a server that stopped in the middle of a review)
        try {
          for (const n of fs.readdirSync(deps.workDir)) if (/\.mp4$/i.test(n)) fs.rmSync(path.join(deps.workDir, n), { force: true });
        } catch {}
        made = path.join(deps.workDir, `${piece.kind}-${piece.id}-${now()}.mp4`);
        const priority: RunPriority = deps.utilityOk?.() ? 'utility' : 'background';
        const r = await runLow(ffmpeg, shortLightArgs(piece.file, made), 30 * 60 * 1000, stopped, priority);
        if (stopped()) {
          fs.rmSync(made, { force: true });
          return;
        }
        if (r.code !== 0 || !fs.existsSync(made) || fs.statSync(made).size < 20_000) {
          fs.rmSync(made, { force: true });
          return fail('failed', 'No se pudo hacer la copia ligera de la pieza.');
        }
        send = made;
      }
      sent = 'copia ligera';
    }
    try {
      cur.step = 'preguntando';
      const q = deps.questionFor(piece);
      if (q.title && piece.lang !== asked.lang) piece = { ...piece, title: q.title };
      const fields: QuestionFields = { ...q.fields, DURATION_SEC: seconds > 0 ? String(Math.round(seconds)) : '' };
      const prompt = shortPrompt(q.question, fields, sent === 'copia ligera');
      asking = { question: q.question, fieldsLeftOut: missingFields(TEMPLATES[q.question], fields) };
      const readable = (t?: string) => {
        const r = parseShortAnswer(t || '');
        return r.complete && r.score !== null;
      };
      let out = await ask(prompt, send);
      // one more time when the program's lines are missing or it failed by itself (never after a limit or a silence:
      // the extension does not tell the limit of this kind of order, so a silence may be it)
      if (!stopped() && !out.limit && !out.silent && (!out.ok || !readable(out.text))) {
        const again = await ask(prompt, send);
        // (the second answer only when it reads better, or when the first was none)
        if (again.limit ? !out.ok : again.ok && (readable(again.text) || !out.ok)) out = again;
      }
      if (stopped()) return;
      if (out.limit || out.silent) return fail('limit', out.limit ? 'Gemini dice que hay demasiadas solicitudes: pide la revisión más tarde.' : String(out.error || 'Gemini no contestó.'), sent);
      if (!out.ok) return fail('failed', String(out.error || 'Gemini no contestó.'), sent);
      const parsed = parseShortAnswer(out.text || '');
      writeShortResult(piece.resultFile, {
        ...base(piece, t0),
        ...asking,
        sent,
        status: 'done',
        error: parsed.score === null ? 'Gemini no dio la nota en su formato: mira su respuesta.' : '',
        score: parsed.score,
        verdict: parsed.verdict,
        summary: parsed.summary,
        failures: parsed.failures,
        complete: parsed.complete,
        answer: String(out.text || '').slice(0, 30_000),
      });
      log(`[Revisión corta] ${key(piece)}: ${parsed.score ?? '?'}/10, ${parsed.verdict || 'sin veredicto'}, ${parsed.failures.length} fallos (${Math.round((now() - t0) / 1000)} s)`);
    } finally {
      if (made) fs.rmSync(made, { force: true });
    }
  };

  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        const piece = queue.shift()!;
        current = { piece, step: 'en-cola', since: now(), waitingFor: '', cancelled: false, commandId: '' };
        try {
          await reviewOne(piece);
        } catch (e: any) {
          try {
            writeShortResult(piece.resultFile, {
              ...base(piece, current.since),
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
        }
        current = null;
      }
    } finally {
      pumping = false;
    }
  };

  return {
    handleRemoteResult,
    /** Puts a piece in the queue (asked twice, it is there once). */
    add(piece: ShortPiece): { ok: true; position: number; already: boolean } | { ok: false; status: number; error: string } {
      const k = key(piece);
      // (one that was cancelled is on its way out, which can take one wait: asked again, it goes in the queue)
      if (current && !current.cancelled && key(current.piece) === k) return { ok: true, position: 0, already: true };
      const at = queue.findIndex((p) => key(p) === k);
      if (at >= 0) return { ok: true, position: at + 1, already: true };
      if (queue.length >= SHORT_QUEUE_MAX) return { ok: false, status: 429, error: `Ya hay ${SHORT_QUEUE_MAX} piezas esperando: pide más cuando avancen.` };
      queue.push(piece);
      log(`[Revisión corta] ${k}: en cola (${queue.length})`);
      void pump();
      return { ok: true, position: current ? queue.length : 0, already: false };
    },
    /** Where a piece is: running (and on what), waiting in the queue, or neither. */
    where(kind: ShortKind, id: string): { running: boolean; step: ShortStep; waitingFor: string; position: number } {
      const k = `${kind}:${id}`;
      if (current && key(current.piece) === k) return { running: true, step: current.step, waitingFor: current.waitingFor, position: 0 };
      const at = queue.findIndex((p) => key(p) === k);
      return { running: false, step: at >= 0 ? 'en-cola' : '', waitingFor: '', position: at >= 0 ? at + 1 : 0 };
    },
    /** The queue for the routes: the piece being reviewed and the ones waiting. */
    list() {
      return {
        current: current ? { kind: current.piece.kind, id: current.piece.id, title: current.piece.title, step: current.step, waitingFor: current.waitingFor, since: current.since } : null,
        queued: queue.map((p) => ({ kind: p.kind, id: p.id, title: p.title })),
      };
    },
    /** True while a piece is being reviewed (a documentary review waits for it, as it waits for a production). */
    busy: () => Boolean(current && current.step === 'preguntando'),
    /** Takes a piece out of the queue, or stops the one being reviewed (its order is dropped). */
    cancel(kind: ShortKind, id: string): boolean {
      const k = `${kind}:${id}`;
      const at = queue.findIndex((p) => key(p) === k);
      if (at >= 0) {
        queue.splice(at, 1);
        return true;
      }
      if (current && key(current.piece) === k) {
        current.cancelled = true;
        const w = current.commandId ? waiting.get(current.commandId) : null;
        if (w) {
          clearTimeout(w.timer);
          waiting.delete(current.commandId);
          try {
            deps.dropOrder(current.commandId);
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
